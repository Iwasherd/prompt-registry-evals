import { describe, expect, test } from 'bun:test';
import { SUMMARIZE_TICKET } from '../examples/demo-prompts';
import {
  PromptConflictError,
  PromptEvalRequiredError,
  PromptEvalStaleError,
  PromptInvalidError,
  createCodeTextCatalog,
  createPromptRegistryService,
  syncCodeDefaults,
} from '../src';
import { ADMIN, createHarness, validAnswers } from './harness';

/** A candidate whose text contains this marker makes the mock model answer badly. */
const BROKEN = 'BROKEN-MARKER';

const respond: NonNullable<Parameters<typeof createHarness>[0]>['model'] = {
  respond: (request, callNo) =>
    request.prompt.text.includes(BROKEN)
      ? { kind: 'answer', output: 'not json at all' }
      : (validAnswers as NonNullable<typeof validAnswers>)(request, callNo),
};

const KEY = SUMMARIZE_TICKET;

function share(h: Awaited<ReturnType<typeof createHarness>>, n: number) {
  let candidate = 0;
  for (let i = 0; i < n; i += 1) {
    const prompt = h.resolver.resolve(KEY, h.catalog.codeText(KEY)?.text ?? '', {
      subjectId: `subject-${i}`,
    });
    if (prompt.arm === 'candidate') candidate += 1;
  }
  return candidate / n;
}

describe('prompt lifecycle: draft, eval, canary, promote, rollback', () => {
  test('serves the code text first, labelled with its synced version', async () => {
    const h = await createHarness({ model: respond });
    const prompt = h.resolver.resolve(KEY, h.catalog.codeText(KEY)?.text ?? '');
    expect(prompt).toMatchObject({ arm: 'stable', source: 'code', versionNo: 1 });
    const summary = await h.registry.getKey(KEY);
    expect(summary.summary).toMatchObject({ followCode: true, candidate: null });
    expect(summary.summary.stable?.status).toBe('live');
  });

  test('a rollout needs a passing eval of the candidate', async () => {
    const h = await createHarness({ model: respond });
    const draft = await h.draft(KEY);
    const base = {
      candidateVersionId: draft.id,
      percent: 10,
      expectedVersion: 1,
      reason: 'try it',
    };
    await expect(h.registry.changeRollout(ADMIN, KEY, base)).rejects.toBeInstanceOf(
      PromptEvalRequiredError,
    );
    const failing = await h.draft(KEY, `\n${BROKEN}`);
    const run = await h.evaluate(KEY, failing.id);
    expect(run).toMatchObject({ status: 'done', gate: 'fail' });
    await expect(
      h.registry.changeRollout(ADMIN, KEY, { ...base, candidateVersionId: failing.id }),
    ).rejects.toBeInstanceOf(PromptEvalRequiredError);
  });

  test('10 % -> 50 % -> 100 %, then rollback, with an audit row per step', async () => {
    const h = await createHarness({ model: respond });
    const draft = await h.draft(KEY, '\nBe concise.', 'shorter');
    const run = await h.evaluate(KEY, draft.id);
    expect(run).toMatchObject({ status: 'done', gate: 'pass', inputs: 'smoke' });

    let state = (await h.registry.getKey(KEY)).summary;
    state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 10,
      expectedVersion: state.version,
      reason: 'canary 10',
    });
    expect(state.candidate).toMatchObject({ percent: 10, status: 'draft' });
    const tenShare = share(h, 4000);
    expect(tenShare).toBeGreaterThan(0.08);
    expect(tenShare).toBeLessThan(0.12);

    state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 50,
      expectedVersion: state.version,
      reason: 'canary 50',
    });
    const fiftyShare = share(h, 4000);
    expect(fiftyShare).toBeGreaterThan(0.46);
    expect(fiftyShare).toBeLessThan(0.54);

    // The same subject always lands in the same arm.
    const seed = { subjectId: 'subject-42' };
    const first = h.resolver.resolve(KEY, 'unused', seed).arm;
    for (let i = 0; i < 20; i += 1) expect(h.resolver.resolve(KEY, 'unused', seed).arm).toBe(first);

    state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 100,
      expectedVersion: state.version,
      reason: 'promote',
    });
    expect(state).toMatchObject({ followCode: false, candidate: null });
    expect(state.stable).toMatchObject({ id: draft.id, status: 'live' });
    const promoted = h.resolver.resolve(KEY, 'unused', { subjectId: 'anyone' });
    expect(promoted).toMatchObject({ versionId: draft.id, arm: 'stable', source: 'admin' });

    // Rollback to the code text: the key follows code again, the pinned stable retires.
    state = await h.registry.rollback(ADMIN, KEY, {
      to: 'code',
      expectedVersion: state.version,
      reason: 'back to code',
    });
    expect(state.followCode).toBe(true);
    expect(h.resolver.resolve(KEY, h.catalog.codeText(KEY)?.text ?? '').source).toBe('code');
    const versions = await h.store.versionMetas(KEY);
    expect(versions.find((v) => v.id === draft.id)?.status).toBe('retired');

    const actions = (await h.store.list({ targetId: KEY })).map((r) => r.action).reverse();
    expect(actions).toEqual([
      'prompt.draft_created',
      'eval.started',
      'eval.finished',
      'prompt.rollout_changed',
      'prompt.rollout_changed',
      'prompt.rollout_changed',
      'prompt.rolled_back',
    ]);
    // Audit metadata carries ids, hashes and counts, never the prompt text.
    const blob = JSON.stringify(await h.store.list({ targetId: KEY }));
    expect(blob).not.toContain('You summarize customer support tickets');
  });

  test('rollback drops a running candidate; previous_stable re-pins the last retired stable', async () => {
    const h = await createHarness({ model: respond });
    const a = await h.draft(KEY, '\nVariant A.');
    await h.evaluate(KEY, a.id);
    let state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: a.id,
      percent: 100,
      expectedVersion: 1,
      reason: 'ship A',
    });
    const b = await h.draft(KEY, '\nVariant B.');
    await h.evaluate(KEY, b.id);
    state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: b.id,
      percent: 10,
      expectedVersion: state.version,
      reason: 'canary B',
    });
    // With a candidate, previous_stable only drops the candidate.
    state = await h.registry.rollback(ADMIN, KEY, {
      to: 'previous_stable',
      expectedVersion: state.version,
      reason: 'B looks bad',
    });
    expect(state.candidate).toBeNull();
    expect(state.stable?.id).toBe(a.id);
    // Without a candidate it re-pins the former stable (the code version).
    state = await h.registry.rollback(ADMIN, KEY, {
      to: 'previous_stable',
      expectedVersion: state.version,
      reason: 'A looks bad too',
    });
    expect(state.stable?.source).toBe('code');
    expect(state.followCode).toBe(false);
    expect(h.resolver.resolve(KEY, 'unused').source).toBe('code');
  });

  test('stale-eval guard: a pass against an older stable no longer counts', async () => {
    const h = await createHarness({ model: respond });
    const a = await h.draft(KEY, '\nVariant A.');
    const b = await h.draft(KEY, '\nVariant B.');
    await h.evaluate(KEY, a.id);
    await h.evaluate(KEY, b.id); // both compared with code v1
    let state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: a.id,
      percent: 100,
      expectedVersion: 1,
      reason: 'ship A',
    });
    // The stable arm is now A; B's pass compared it with v1.
    await expect(
      h.registry.changeRollout(ADMIN, KEY, {
        candidateVersionId: b.id,
        percent: 10,
        expectedVersion: state.version,
        reason: 'try B',
      }),
    ).rejects.toBeInstanceOf(PromptEvalStaleError);
    // Running the eval again against the new stable unblocks it.
    await h.evaluate(KEY, b.id);
    state = await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: b.id,
      percent: 10,
      expectedVersion: state.version,
      reason: 'try B again',
    });
    expect(state.candidate?.id).toBe(b.id);
  });

  test('optimistic lock: a stale expectedVersion writes nothing', async () => {
    const h = await createHarness({ model: respond });
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    const input = { candidateVersionId: draft.id, percent: 10, reason: 'canary' };
    await h.registry.changeRollout(ADMIN, KEY, { ...input, expectedVersion: 1 });
    const before = (await h.store.list({ targetId: KEY })).length;
    await expect(
      h.registry.changeRollout(ADMIN, KEY, { ...input, percent: 50, expectedVersion: 1 }),
    ).rejects.toBeInstanceOf(PromptConflictError);
    expect((await h.store.list({ targetId: KEY })).length).toBe(before);
    expect((await h.store.rollout(KEY))?.candidatePercent).toBe(10);
  });

  test('drafts must keep the required phrases and differ from the base', async () => {
    const h = await createHarness({ model: respond });
    await expect(
      h.registry.createDraft(ADMIN, KEY, {
        body: 'Summarize it.',
        note: null,
        baseVersionId: null,
      }),
    ).rejects.toMatchObject({
      issues: [{ field: 'body', message: expect.stringContaining('Required phrases') }],
    });
    const same = h.catalog.codeText(KEY)?.text ?? '';
    await expect(
      h.registry.createDraft(ADMIN, KEY, { body: same, note: null, baseVersionId: null }),
    ).rejects.toBeInstanceOf(PromptInvalidError);
    await expect(
      h.registry.changeRollout(ADMIN, KEY, {
        candidateVersionId: 'x',
        percent: 30,
        expectedVersion: 1,
        reason: 'x',
      }),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([{ field: 'percent', message: expect.any(String) }]),
    });
  });

  test('a code change while pinned is flagged and does not move the pinned stable', async () => {
    const h = await createHarness({ model: respond });
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 100,
      expectedVersion: 1,
      reason: 'ship',
    });
    // A new deploy ships a different code text for the key; the sync stores it as a version.
    h.clock.advance(60_000);
    const redeployed = createCodeTextCatalog([
      { key: KEY, text: () => 'Redeployed text with summary and sentiment.' },
    ]);
    const synced = await syncCodeDefaults({
      catalog: redeployed,
      store: h.store,
      logger: h.logger,
    });
    expect(synced.inserted).toEqual([KEY]);
    // Running it again is a no-op: same text, same hash.
    expect(
      (await syncCodeDefaults({ catalog: redeployed, store: h.store, logger: h.logger })).inserted,
    ).toEqual([]);
    await h.resolver.refresh();
    // Traffic still gets the pinned version...
    expect(h.resolver.resolve(KEY, 'unused').versionId).toBe(draft.id);
    // ...and the admin view says the code moved on since the stable was pinned.
    const view = createPromptRegistryService({
      store: h.store,
      evals: h.store,
      catalog: redeployed,
      invalidate: () => {},
    });
    expect((await view.getKey(KEY)).summary.codeChangedSinceStable).toBe(true);
  });
});
