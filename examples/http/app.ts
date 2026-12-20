import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { type AuditAction, RegistryError, type StatsGroupBy, type StatsWindow } from '../../src';
import type { Registry } from '../compose';

const STATUS: Record<string, 400 | 404 | 409 | 422> = {
  PROMPT_INVALID: 422,
  PROMPT_CONFLICT: 409,
  PROMPT_EVAL_REQUIRED: 409,
  PROMPT_EVAL_STALE: 409,
  PROMPT_EVAL_RUNNING: 409,
  NOT_FOUND: 404,
};

/**
 * A thin HTTP layer: validate transport data, call ONE use case, map the
 * result. No business rule lives here.
 *
 * Every route needs `Authorization: Bearer <adminToken>` (a shared secret
 * compared in constant time), so the example is not an open admin API. The
 * acting admin is still named in `x-actor` for the audit trail; a real
 * deployment would replace both with its own identity provider and take the
 * actor from the verified session instead of a header.
 */
export function createApp(registry: Registry, options: { adminToken: string }) {
  if (options.adminToken.length < 16) {
    throw new Error('adminToken must be at least 16 characters');
  }
  const expected = Buffer.from(options.adminToken);
  const app = new Hono();

  app.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return c.json(
        { error: { code: 'UNAUTHORIZED', message: 'Missing or wrong bearer token' } },
        401,
      );
    }
    await next();
  });

  app.onError((error, c) => {
    if (error instanceof HttpProblem) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status);
    }
    if (error instanceof RegistryError) {
      const issues = 'issues' in error ? error.issues : undefined;
      return c.json(
        { error: { code: error.code, message: error.message, issues } },
        STATUS[error.code] ?? 400,
      );
    }
    return c.json({ error: { code: 'INTERNAL', message: 'Unexpected error' } }, 500);
  });

  const actorOf = (header: string | undefined) => {
    const actor = header?.trim();
    if (!actor) throw new HttpProblem(401, 'MISSING_ACTOR', 'Send the acting admin in x-actor');
    return actor;
  };

  app.get('/keys', async (c) => c.json({ keys: await registry.registry.listKeys() }));
  app.get('/keys/:key', async (c) => c.json(await registry.registry.getKey(c.req.param('key'))));
  app.get('/versions/:id', async (c) =>
    c.json(await registry.registry.getVersion(c.req.param('id'))),
  );

  app.post('/keys/:key/drafts', async (c) => {
    const body = await json(c.req.raw);
    const created = await registry.registry.createDraft(
      actorOf(c.req.header('x-actor')),
      c.req.param('key'),
      {
        body: str(body.body),
        note: typeof body.note === 'string' ? body.note : null,
        baseVersionId: typeof body.baseVersionId === 'string' ? body.baseVersionId : null,
      },
    );
    return c.json(created, 201);
  });

  app.post('/keys/:key/evals', async (c) => {
    const body = await json(c.req.raw);
    const run = await registry.evals.start(actorOf(c.req.header('x-actor')), c.req.param('key'), {
      candidateVersionId: str(body.candidateVersionId),
    });
    return c.json(run, 202);
  });
  app.get('/evals/:id', async (c) => c.json(await registry.evals.get(c.req.param('id'))));

  app.post('/keys/:key/rollout', async (c) => {
    const body = await json(c.req.raw);
    const summary = await registry.registry.changeRollout(
      actorOf(c.req.header('x-actor')),
      c.req.param('key'),
      {
        candidateVersionId: str(body.candidateVersionId),
        percent: Number(body.percent),
        expectedVersion: Number(body.expectedVersion),
        reason: str(body.reason),
      },
    );
    return c.json(summary);
  });

  app.post('/keys/:key/rollback', async (c) => {
    const body = await json(c.req.raw);
    const summary = await registry.registry.rollback(
      actorOf(c.req.header('x-actor')),
      c.req.param('key'),
      {
        to: str(body.to),
        expectedVersion: Number(body.expectedVersion),
        reason: str(body.reason),
      },
    );
    return c.json(summary);
  });

  app.get('/audit', async (c) =>
    c.json({
      events: await registry.audit.list({
        targetId: c.req.query('targetId') || undefined,
        action: (c.req.query('action') || undefined) as AuditAction | undefined,
        limit: Number(c.req.query('limit') ?? 50),
      }),
    }),
  );

  app.get('/stats/overview', async (c) =>
    c.json(await registry.stats.overview(windowOf(c.req.query('window')))),
  );
  app.get('/stats/operations/:operation', async (c) =>
    c.json(
      await registry.stats.series(
        c.req.param('operation'),
        windowOf(c.req.query('window')),
        groupOf(c.req.query('groupBy')),
      ),
    ),
  );
  app.get('/stats/alarms', async (c) => c.json({ alarms: await registry.alarms.newAlarms() }));

  // Demo traffic: one call through the resolver, the model and the quality events.
  app.post('/run/:key', async (c) => {
    const key = c.req.param('key');
    const entry = registry.catalog.get(key);
    if (!entry) return c.json({ error: { code: 'NOT_FOUND', message: 'Unknown key' } }, 404);
    const body = await json(c.req.raw);
    const { result, prompt } = await registry.executor.execute({
      key,
      codeText: entry.text(),
      input: str(body.input),
      mode: { kind: 'json', schema: { type: 'object' } },
      subjectId: typeof body.subjectId === 'string' ? body.subjectId : null,
      requestKey: crypto.randomUUID(),
    });
    return c.json({
      result: result.kind === 'answer' ? result.output : { error: result.kind },
      prompt: { versionNo: prompt.versionNo, sha12: prompt.sha12, arm: prompt.arm },
    });
  });

  return app;
}

class HttpProblem extends Error {
  constructor(
    readonly status: 400 | 401,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function json(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  throw new HttpProblem(400, 'BAD_JSON', 'The body must be a JSON object');
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const windowOf = (value: string | undefined): StatsWindow =>
  value === '30d' || value === '90d' ? value : '7d';

const groupOf = (value: string | undefined): StatsGroupBy =>
  value === 'prompt_version' || value === 'model' ? value : 'none';
