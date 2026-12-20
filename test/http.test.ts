import { describe, expect, test } from 'bun:test';
import { composeRegistry } from '../examples/compose';
import { createApp } from '../examples/http/app';
import { InMemoryStore, createDeferredQueue, createMockModelClient } from '../src';
import { validAnswers } from './harness';

const TOKEN = 'test-admin-token-123';

async function setup() {
  const store = new InMemoryStore();
  const queue = createDeferredQueue();
  const model = createMockModelClient({ respond: validAnswers });
  const registry = await composeRegistry({ store, model, queue, random: () => 0 });
  queue.bind((id) => registry.runner.run(id));
  const app = createApp(registry, { adminToken: TOKEN });
  const call = async (method: string, path: string, body?: unknown, actor = 'admin-1') => {
    const response = await app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        ...(actor ? { 'x-actor': actor } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test helper reading untyped JSON bodies
    return { status: response.status, body: (await response.json()) as any };
  };
  return { call, queue, registry };
}

describe('HTTP example', () => {
  test('draft -> eval -> canary -> promote -> audit, end to end', async () => {
    const { call, queue } = await setup();
    const key = 'summarize_ticket';

    const listed = await call('GET', '/keys');
    expect(listed.body.keys.map((k: { key: string }) => k.key)).toContain(key);
    const current = (await call('GET', `/keys/${key}`)).body.summary;

    const draftBody = `${(await call('GET', `/versions/${current.stable.id}`)).body.body}\nBe concise.`;
    const draft = await call('POST', `/keys/${key}/drafts`, { body: draftBody, note: 'shorter' });
    expect(draft.status).toBe(201);

    // The rollout is refused until an eval passed.
    const early = await call('POST', `/keys/${key}/rollout`, {
      candidateVersionId: draft.body.id,
      percent: 10,
      expectedVersion: current.version,
      reason: 'canary',
    });
    expect(early).toMatchObject({ status: 409, body: { error: { code: 'PROMPT_EVAL_REQUIRED' } } });

    const started = await call('POST', `/keys/${key}/evals`, { candidateVersionId: draft.body.id });
    expect(started.status).toBe(202);
    const second = await call('POST', `/keys/${key}/evals`, { candidateVersionId: draft.body.id });
    expect(second.body.error.code).toBe('PROMPT_EVAL_RUNNING');
    await queue.drain();
    expect((await call('GET', `/evals/${started.body.id}`)).body).toMatchObject({ gate: 'pass' });

    const canary = await call('POST', `/keys/${key}/rollout`, {
      candidateVersionId: draft.body.id,
      percent: 10,
      expectedVersion: current.version,
      reason: 'canary',
    });
    expect(canary.status).toBe(200);
    expect(canary.body.candidate.percent).toBe(10);

    const stale = await call('POST', `/keys/${key}/rollout`, {
      candidateVersionId: draft.body.id,
      percent: 50,
      expectedVersion: current.version,
      reason: 'canary',
    });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'PROMPT_CONFLICT' } } });

    const bad = await call('POST', `/keys/${key}/rollout`, {
      candidateVersionId: draft.body.id,
      percent: 30,
      expectedVersion: canary.body.version,
      reason: '',
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.issues.map((i: { field: string }) => i.field)).toEqual([
      'reason',
      'percent',
    ]);

    const audit = await call('GET', `/audit?targetId=${key}`);
    expect(audit.body.events.map((e: { action: string }) => e.action)).toEqual([
      'prompt.rollout_changed',
      'eval.finished',
      'eval.started',
      'prompt.draft_created',
    ]);
  });

  test('every route needs the bearer token', async () => {
    const { registry } = await setup();
    const app = createApp(registry, { adminToken: TOKEN });
    expect((await app.request('/keys')).status).toBe(401);
    expect((await app.request('/keys', { headers: { authorization: 'Bearer nope' } })).status).toBe(
      401,
    );
    expect(
      (await app.request('/keys', { headers: { authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(200);
    expect(() => createApp(registry, { adminToken: 'short' })).toThrow();
  });

  test('transport errors: missing actor, bad JSON, unknown key', async () => {
    const { call } = await setup();
    expect((await call('POST', '/keys/summarize_ticket/drafts', { body: 'x' }, '')).status).toBe(
      401,
    );
    expect((await call('GET', '/keys/nope')).status).toBe(404);
    const response = await (await import('../examples/http/app'))
      .createApp((await setup()).registry, { adminToken: TOKEN })
      .request('/keys/summarize_ticket/drafts', {
        method: 'POST',
        headers: { 'x-actor': 'a', authorization: `Bearer ${TOKEN}` },
        body: '[1]',
      });
    expect(response.status).toBe(400);
  });

  test('traffic goes through the resolver and shows up in the stats', async () => {
    const { call, registry } = await setup();
    for (let i = 0; i < 12; i += 1) {
      const run = await call('POST', '/run/summarize_ticket', {
        input: `ticket ${i}`,
        subjectId: `u${i}`,
      });
      expect(run.body.prompt).toMatchObject({ versionNo: 1, arm: 'stable' });
    }
    await registry.events.flush();
    await registry.samples.flush();
    const overview = await call('GET', '/stats/overview?window=7d');
    expect(overview.body.operations[0]).toMatchObject({ operation: 'summarize_ticket', calls: 12 });
    await registry.close();
  });
});
