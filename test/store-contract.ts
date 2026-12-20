import { beforeEach, describe, expect, test } from 'bun:test';
import type {
  AuditEvent,
  AuditLog,
  EvalRunStore,
  EvalSampleStore,
  PromptStore,
  QualityEventWriter,
  QualityStatsReader,
  StoredQualityEvent,
} from '../src';
import { promptSha256 } from '../src';

export type AllPorts = PromptStore &
  EvalRunStore &
  EvalSampleStore &
  QualityEventWriter &
  QualityStatsReader &
  AuditLog;

const audit = (action: AuditEvent['action'], targetId: string, metadata = {}): AuditEvent => ({
  action,
  targetType: 'prompt_key',
  targetId,
  reason: null,
  metadata,
});

const FAR_FUTURE = new Date(Date.now() + 365 * 86_400_000);
const FAR_PAST = new Date(Date.now() - 365 * 86_400_000);

async function seedCode(store: AllPorts, key: string, text: string) {
  await store.syncCodeVersion(key, text, promptSha256(text));
  const versions = await store.versionMetas(key);
  return versions.find((v) => v.sha256 === promptSha256(text)) as NonNullable<(typeof versions)[0]>;
}

async function seedDraft(store: AllPorts, key: string, body: string, actorId = 'admin-1') {
  return store.createDraft({
    key,
    body,
    sha256: promptSha256(body),
    note: null,
    baseVersionId: null,
    actorId,
    audit: (versionNo, versionId) => audit('prompt.draft_created', key, { versionNo, versionId }),
  });
}

const event = (overrides: Partial<StoredQualityEvent['event']> & { at?: string }) => {
  const { at = '2026-12-10T12:00:00Z', ...rest } = overrides;
  return {
    at: new Date(at),
    event: {
      operation: 'op_a',
      stage: 'call',
      outcome: 'ok',
      ...rest,
    } as StoredQualityEvent['event'],
  };
};

/**
 * The behaviour every store adapter must have. Run against the in-memory store
 * on every `bun test`, and against Postgres when `DATABASE_URL` is set.
 */
export function storeContract(label: string, make: () => Promise<AllPorts>) {
  describe(`store contract: ${label}`, () => {
    let store: AllPorts;
    beforeEach(async () => {
      store = await make();
    });

    test('code sync is idempotent and keeps exactly one live code version while following code', async () => {
      expect(await store.syncCodeVersion('k', 'text one', promptSha256('text one'))).toBe(
        'inserted',
      );
      expect(await store.syncCodeVersion('k', 'text one', promptSha256('text one'))).toBe('exists');
      expect(await store.syncCodeVersion('k', 'text two', promptSha256('text two'))).toBe(
        'inserted',
      );
      const versions = await store.versionMetas('k');
      expect(versions.map((v) => [v.versionNo, v.status, v.source])).toEqual([
        [2, 'live', 'code'],
        [1, 'retired', 'code'],
      ]);
      expect(await store.rollout('k')).toMatchObject({ followCode: true, version: 1 });
    });

    test('drafts get consecutive version numbers, even when created concurrently', async () => {
      await seedCode(store, 'k', 'code');
      const drafts = await Promise.all(
        Array.from({ length: 6 }, (_, i) => seedDraft(store, 'k', `draft ${i}`)),
      );
      expect(drafts.map((d) => d.versionNo).sort((x, y) => x - y)).toEqual([2, 3, 4, 5, 6, 7]);
      expect(new Set(drafts.map((d) => d.id)).size).toBe(6);
      const body = await store.version(drafts[0]?.id ?? '');
      expect(body?.body).toMatch(/^draft \d$/);
      expect(body).toMatchObject({ status: 'draft', source: 'admin', createdBy: 'admin-1' });
      expect(await store.version('not-a-uuid')).toBeNull();
      expect(await store.version('00000000-0000-0000-0000-000000000000')).toBeNull();
    });

    test('a draft and its audit row are written together', async () => {
      const code = await seedCode(store, 'k', 'code');
      const draft = await seedDraft(store, 'k', 'draft body');
      expect(draft.baseVersionId).toBeNull();
      const rows = await store.list({ targetId: 'k' });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'prompt.draft_created',
        actorId: 'admin-1',
        metadata: { versionNo: 2, versionId: draft.id },
      });
      expect(code.versionNo).toBe(1);
    });

    test('writeRollout checks the optimistic version, bumps it, applies statuses and audits', async () => {
      const code = await seedCode(store, 'k', 'code');
      const draft = await seedDraft(store, 'k', 'draft');
      const command = (expectedVersion: number) => ({
        expectedVersion,
        actorId: 'admin-2',
        next: {
          followCode: false,
          stableVersionId: draft.id,
          candidateVersionId: null,
          candidatePercent: 0 as const,
        },
        statusChanges: [
          { versionId: draft.id, status: 'live' as const },
          { versionId: code.id, status: 'retired' as const },
        ],
        audit: audit('prompt.rollout_changed', 'k', { percent: 100 }),
      });
      expect(await store.writeRollout('k', command(7))).toBe(false);
      expect(await store.list({ action: 'prompt.rollout_changed' })).toHaveLength(0);
      expect((await store.rollout('k'))?.followCode).toBe(true);

      expect(await store.writeRollout('k', command(1))).toBe(true);
      expect(await store.rollout('k')).toMatchObject({
        followCode: false,
        stableVersionId: draft.id,
        version: 2,
        updatedBy: 'admin-2',
      });
      const statuses = Object.fromEntries(
        (await store.versionMetas('k')).map((v) => [v.id, v.status]),
      );
      expect(statuses[draft.id]).toBe('live');
      expect(statuses[code.id]).toBe('retired');
      expect(await store.list({ action: 'prompt.rollout_changed' })).toHaveLength(1);
      // The old version number no longer works.
      expect(await store.writeRollout('k', command(1))).toBe(false);
    });

    test('two writers racing on the same version: exactly one wins', async () => {
      await seedCode(store, 'k', 'code');
      const draft = await seedDraft(store, 'k', 'draft');
      const write = (actor: string) =>
        store.writeRollout('k', {
          expectedVersion: 1,
          actorId: actor,
          next: {
            followCode: true,
            stableVersionId: null,
            candidateVersionId: draft.id,
            candidatePercent: 10,
          },
          statusChanges: [],
          audit: audit('prompt.rollout_changed', 'k'),
        });
      const results = await Promise.all([write('a'), write('b'), write('c')]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.list({ action: 'prompt.rollout_changed' })).toHaveLength(1);
    });

    test('previousStableId returns the most recently retired version, not the one excluded', async () => {
      const v1 = await seedCode(store, 'k', 'code');
      const a = await seedDraft(store, 'k', 'a');
      const b = await seedDraft(store, 'k', 'b');
      const pin = (id: string, retire: string, expectedVersion: number) =>
        store.writeRollout('k', {
          expectedVersion,
          actorId: 'admin',
          next: {
            followCode: false,
            stableVersionId: id,
            candidateVersionId: null,
            candidatePercent: 0,
          },
          statusChanges: [
            { versionId: id, status: 'live' },
            { versionId: retire, status: 'retired' },
          ],
          audit: audit('prompt.rollout_changed', 'k'),
        });
      expect(await pin(a.id, v1.id, 1)).toBe(true);
      await new Promise((r) => setTimeout(r, 5));
      expect(await pin(b.id, a.id, 2)).toBe(true);
      expect(await store.previousStableId('k', b.id)).toBe(a.id);
      expect(await store.previousStableId('k', a.id)).toBe(v1.id);
      expect(await store.previousStableId('other', null)).toBeNull();
    });

    test('resolverSnapshot holds bodies of served versions only, and every code version without body', async () => {
      const code1 = await seedCode(store, 'k', 'code one');
      await seedCode(store, 'k', 'code two');
      const draft = await seedDraft(store, 'k', 'draft');
      await seedDraft(store, 'k', 'unused draft');
      await store.writeRollout('k', {
        expectedVersion: 1,
        actorId: 'admin',
        next: {
          followCode: true,
          stableVersionId: null,
          candidateVersionId: draft.id,
          candidatePercent: 10,
        },
        statusChanges: [],
        audit: audit('prompt.rollout_changed', 'k'),
      });
      const snapshot = await store.resolverSnapshot();
      expect(snapshot.rollouts).toHaveLength(1);
      expect(snapshot.servedVersions.map((v) => [v.id, v.body])).toEqual([[draft.id, 'draft']]);
      expect(snapshot.codeVersions.map((v) => v.versionNo).sort()).toEqual([1, 2]);
      expect(snapshot.codeVersions.find((v) => v.id === code1.id)).not.toHaveProperty('body');
    });

    test('eval runs: one active per key, claim once, finish writes the audit row', async () => {
      const code = await seedCode(store, 'k', 'code');
      const draft = await seedDraft(store, 'k', 'draft');
      const start = (key = 'k') =>
        store.insertQueued({
          key,
          candidateVersionId: draft.id,
          baselineVersionId: code.id,
          actorId: 'admin-1',
          stale: { runningStartedBefore: FAR_PAST, queuedCreatedBefore: FAR_PAST },
          audit: (runId) => audit('eval.started', key, { runId }),
        });
      const first = await start();
      expect(first).toMatchObject({ status: 'queued', createdBy: 'admin-1', key: 'k' });
      expect(await start()).toBeNull();

      expect((await store.claim(first?.id ?? ''))?.status).toBe('running');
      expect(await store.claim(first?.id ?? '')).toBeNull();
      const ok = await store.finish(first?.id ?? '', {
        status: 'done',
        gate: 'pass',
        inputs: 'smoke',
        failureReason: null,
        summary: { cases: 2, arms: { baseline: { calls: 4, passed: 4, answered: 4 } } },
      });
      expect(ok).toBe(true);
      expect(
        await store.finish(first?.id ?? '', {
          status: 'done',
          gate: 'pass',
          inputs: 'smoke',
          failureReason: null,
          summary: {},
        }),
      ).toBe(false);

      const finished = await store.get(first?.id ?? '');
      expect(finished).toMatchObject({ status: 'done', gate: 'pass', inputs: 'smoke' });
      expect(finished?.finishedAt).toBeInstanceOf(Date);
      expect((finished?.summary as { cases: number }).cases).toBe(2);
      const rows = await store.list({ action: 'eval.finished' });
      expect(rows[0]?.metadata).toMatchObject({
        eval_run_id: first?.id,
        status: 'done',
        gate: 'pass',
        counts: { cases: 2 },
      });

      // The key is free again, and the latest run is the new one.
      const second = await start();
      expect(second?.status).toBe('queued');
      expect((await store.latestRuns()).map((r) => r.id)).toEqual([second?.id ?? '']);
      expect((await store.latestRunOfCandidate(draft.id))?.id).toBe(second?.id);
      expect(await store.latestRunOfCandidate('00000000-0000-0000-0000-000000000000')).toBeNull();
    });

    test('fail and failStale end active runs with an audit row; finished runs are untouched', async () => {
      const code = await seedCode(store, 'k', 'code');
      const draft = await seedDraft(store, 'k', 'draft');
      const run = await store.insertQueued({
        key: 'k',
        candidateVersionId: draft.id,
        baselineVersionId: code.id,
        actorId: 'admin-1',
        stale: { runningStartedBefore: FAR_PAST, queuedCreatedBefore: FAR_PAST },
        audit: (runId) => audit('eval.started', 'k', { runId }),
      });
      // Nothing is stale yet.
      expect(
        await store.failStale({ runningStartedBefore: FAR_PAST, queuedCreatedBefore: FAR_PAST }),
      ).toBe(0);
      // A cutoff in the future makes every queued run stale.
      expect(
        await store.failStale({
          runningStartedBefore: FAR_FUTURE,
          queuedCreatedBefore: FAR_FUTURE,
        }),
      ).toBe(1);
      expect(await store.get(run?.id ?? '')).toMatchObject({
        status: 'failed',
        failureReason: 'stale',
      });
      expect(
        await store.failStale({
          runningStartedBefore: FAR_FUTURE,
          queuedCreatedBefore: FAR_FUTURE,
        }),
      ).toBe(0);
      expect(await store.fail(run?.id ?? '', 'x')).toBe(false);
      expect(await store.list({ action: 'eval.finished' })).toHaveLength(1);
    });

    test('samples keep the newest N per key, newest first, and round-trip the schema', async () => {
      const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i));
      await store.add(
        Array.from({ length: 7 }, (_, i) => ({
          sample: {
            promptKey: 'k',
            input: `in ${i}`,
            responseSchema: i % 2 ? { type: 'object' } : null,
          },
          at: at(i),
        })),
        5,
      );
      await store.add(
        [{ sample: { promptKey: 'other', input: 'x', responseSchema: null }, at: at(0) }],
        5,
      );
      const newest = await store.newest('k', 10);
      expect(newest.map((s) => s.input)).toEqual(['in 6', 'in 5', 'in 4', 'in 3', 'in 2']);
      expect(newest[1]?.responseSchema).toEqual({ type: 'object' });
      expect(newest[0]?.responseSchema).toBeNull();
      expect((await store.newest('k', 2)).map((s) => s.input)).toEqual(['in 6', 'in 5']);
      expect(await store.newest('other', 10)).toHaveLength(1);
    });

    describe('quality stats', () => {
      const range = {
        since: new Date('2026-12-01T00:00:00Z'),
        until: new Date('2026-12-20T00:00:00Z'),
      };

      test('daily rows count calls and validations per day, excluding eval operations', async () => {
        await store.write([
          event({ outcome: 'ok', latencyMs: 100, attempt: 1 }),
          event({ outcome: 'error', latencyMs: 300, attempt: 2 }),
          event({ outcome: 'timeout', latencyMs: 500, attempt: 1 }),
          event({ outcome: 'invalid_output', latencyMs: 200 }),
          event({ stage: 'validation', outcome: 'ok' }),
          event({ stage: 'validation', outcome: 'retry', codes: ['too_long'] }),
          event({ stage: 'validation', outcome: 'fallback', codes: ['too_long', 'empty'] }),
          event({ stage: 'judge', outcome: 'ok', score: 80 }),
          event({ operation: 'eval_op_a', outcome: 'ok' }),
          event({ at: '2026-12-11T01:00:00Z', operation: 'op_b', outcome: 'ok', latencyMs: 10 }),
          event({ at: '2026-12-25T01:00:00Z', outcome: 'ok' }), // outside the range
        ]);
        const rows = await store.daily({ ...range, groupBy: 'none' });
        const a = rows.find((r) => r.operation === 'op_a');
        expect(rows.map((r) => r.operation).sort()).toEqual(['op_a', 'op_b']);
        expect(a).toMatchObject({
          day: '2026-12-10',
          group: 'all',
          calls: 4,
          errors: 2,
          retries: 1,
          withAttempt: 3,
          validations: 3,
          validationInvalid: 2,
          validationRetries: 1,
          callInvalid: 1,
        });
        // Linear-interpolated percentile of 100, 200, 300, 500: p50 = 250.
        expect(a?.latencyP50Ms).toBeCloseTo(250, 5);
        expect(a?.latencyP95Ms).toBeCloseTo(470, 5);
        const only = await store.daily({ ...range, groupBy: 'none', operation: 'op_b' });
        expect(only.map((r) => r.operation)).toEqual(['op_b']);
      });

      test('groups by model and by prompt version', async () => {
        const code = await seedCode(store, 'op_a', 'code');
        await store.write([
          event({ model: 'm1', promptVersionId: code.id, promptSha12: code.sha256.slice(0, 12) }),
          event({ model: 'm1', promptVersionId: code.id, promptSha12: code.sha256.slice(0, 12) }),
          event({ model: 'm2', promptSha12: 'abcdef012345' }),
          event({ model: null }),
        ]);
        const byModel = await store.daily({ ...range, groupBy: 'model' });
        expect(Object.fromEntries(byModel.map((r) => [r.group, r.calls]))).toEqual({
          m1: 2,
          m2: 1,
          unknown: 1,
        });
        const byVersion = await store.daily({ ...range, groupBy: 'prompt_version' });
        expect(Object.fromEntries(byVersion.map((r) => [r.group, r.calls]))).toEqual({
          [`v1:${code.sha256.slice(0, 12)}`]: 2,
          abcdef012345: 1,
          unversioned: 1,
        });
      });

      test('scores, window latency, codes and live versions', async () => {
        await store.write([
          event({ stage: 'validation', outcome: 'ok', score: 90, subjectRef: 'job:1' }),
          event({ stage: 'validation', outcome: 'ok', score: 70, subjectRef: 'job:1' }),
          event({ stage: 'judge', outcome: 'ok', score: 50 }),
          event({ stage: 'call', outcome: 'ok', score: 10 }), // calls carry no score rows
          event({ latencyMs: 100 }),
          event({ latencyMs: 300 }),
          event({ stage: 'validation', outcome: 'retry', codes: ['too_long'] }),
          event({ stage: 'validation', outcome: 'retry', codes: ['too_long', 'empty'] }),
          event({
            at: '2026-12-02T10:00:00Z',
            stage: 'validation',
            outcome: 'retry',
            codes: ['too_long'],
          }),
          event({ at: '2026-12-09T10:00:00Z', promptSha12: '111111111111' }),
          event({ at: '2026-12-10T13:00:00Z', promptSha12: '222222222222' }),
        ]);
        const scores = await store.scores({ ...range, groupBy: 'none' });
        expect(scores.map((s) => s.value).sort((x, y) => x - y)).toEqual([50, 70, 90]);
        expect(scores.filter((s) => s.cluster === 'job:1')).toHaveLength(2);
        expect(scores.every((s) => s.day === '2026-12-10' && s.group === 'all')).toBe(true);

        const latency = await store.windowLatency(range);
        expect(latency.find((l) => l.operation === 'op_a')?.p50).toBeGreaterThan(0);

        const codes = await store.codes({
          operation: 'op_a',
          previousSince: new Date('2026-12-01T00:00:00Z'),
          since: new Date('2026-12-05T00:00:00Z'),
          until: range.until,
        });
        const find = (code: string, period: string) =>
          codes.counts.find(
            (c) => c.code === code && c.period === period && c.stage === 'validation',
          )?.count;
        expect(find('too_long', 'current')).toBe(2);
        expect(find('empty', 'current')).toBe(1);
        expect(find('too_long', 'previous')).toBe(1);
        expect(
          codes.totals.find((t) => t.stage === 'validation' && t.period === 'current')?.count,
        ).toBe(4);

        const live = await store.liveVersions({ since: new Date('2026-12-05T00:00:00Z') });
        expect(live).toEqual([{ operation: 'op_a', version: '222222222222' }]);
      });
    });
  });
}
