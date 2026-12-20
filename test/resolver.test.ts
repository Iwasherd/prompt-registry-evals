import { describe, expect, test } from 'bun:test';
import { SUMMARIZE_TICKET } from '../examples/demo-prompts';
import { InMemoryStore, createPromptResolver, promptSha256, sha12 } from '../src';
import { ADMIN, createHarness, recordingLogger, validAnswers } from './harness';

const KEY = SUMMARIZE_TICKET;

describe('prompt resolver', () => {
  test('serves the code text and never waits for the store before the first snapshot', () => {
    const { logger } = recordingLogger();
    const resolver = createPromptResolver({ store: new InMemoryStore(), logger });
    expect(resolver.isReady()).toBe(false);
    const prompt = resolver.resolve(KEY, 'code text');
    expect(prompt).toMatchObject({
      text: 'code text',
      versionId: null,
      source: 'code',
      arm: 'stable',
      sha12: sha12(promptSha256('code text')),
    });
  });

  test('labels the code text with the synced version once a snapshot is loaded', async () => {
    const h = await createHarness();
    expect(h.resolver.isReady()).toBe(true);
    const code = h.catalog.codeText(KEY)?.text ?? '';
    const prompt = h.resolver.resolve(KEY, code);
    expect(prompt.versionNo).toBe(1);
    expect(prompt.versionId).not.toBeNull();
  });

  test('a canary needs a seed: no subject and no request key means stable', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 50,
      expectedVersion: 1,
      reason: 'half',
    });
    expect(h.resolver.resolve(KEY, 'code').arm).toBe('stable');
    // The request key is the fallback seed.
    const arms = new Set(
      Array.from(
        { length: 200 },
        (_, i) => h.resolver.resolve(KEY, 'code', { requestKey: `r${i}` }).arm,
      ),
    );
    expect(arms).toEqual(new Set(['stable', 'candidate']));
  });

  test('forceVersionId serves exactly that version after preload (eval runner only)', async () => {
    const h = await createHarness();
    const draft = await h.draft(KEY);
    expect(h.resolver.resolve(KEY, 'code', { forceVersionId: draft.id }).source).toBe('code');
    expect(await h.resolver.preload(draft.id)).toBe(true);
    const forced = h.resolver.resolve(KEY, 'code', { forceVersionId: draft.id });
    expect(forced).toMatchObject({ versionId: draft.id, arm: 'candidate', source: 'admin' });
    // A version of another key is never served for this key.
    const other = await h.draft('classify_ticket');
    await h.resolver.preload(other.id);
    expect(h.resolver.resolve(KEY, 'code', { forceVersionId: other.id }).source).toBe('code');
    expect(await h.resolver.preload('00000000-0000-0000-0000-000000000000')).toBe(false);
  });

  test('a failed refresh keeps the last good cache and logs once', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 100,
      expectedVersion: 1,
      reason: 'ship',
    });
    expect(h.resolver.resolve(KEY, 'code').versionId).toBe(draft.id);

    const { lines, logger } = recordingLogger();
    let down = false;
    const resolver = createPromptResolver({
      store: {
        resolverSnapshot: async () => {
          if (down) throw new Error('db down');
          return h.store.resolverSnapshot();
        },
        version: (id) => h.store.version(id),
      },
      logger,
    });
    await resolver.refresh();
    expect(resolver.resolve(KEY, 'code').versionId).toBe(draft.id);
    down = true;
    await resolver.refresh();
    expect(resolver.isReady()).toBe(true);
    expect(resolver.resolve(KEY, 'code').versionId).toBe(draft.id);
    expect(lines.filter((l) => l.level === 'warn')).toHaveLength(1);

    // A resolver that never loaded keeps serving the code text.
    const never = createPromptResolver({
      store: {
        resolverSnapshot: async () => {
          throw new Error('db down');
        },
        version: async () => null,
      },
      logger,
    });
    await never.refresh();
    expect(never.isReady()).toBe(false);
    expect(never.resolve(KEY, 'code text').text).toBe('code text');
  });

  test('an admin write refreshes the cache of this process at once', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 100,
      expectedVersion: 1,
      reason: 'ship',
    });
    // No timer ran: `invalidate` after the write did the refresh.
    expect(h.resolver.resolve(KEY, 'code').versionId).toBe(draft.id);
    await h.registry.rollback(ADMIN, KEY, { to: 'code', expectedVersion: 2, reason: 'undo' });
    expect(h.resolver.resolve(KEY, h.catalog.codeText(KEY)?.text ?? '').source).toBe('code');
  });
});
