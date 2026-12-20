import { describe, expect, test } from 'bun:test';
import { InMemoryStore } from '../infrastructure/memory/memory-store';
import { createCodeTextCatalog } from './code-texts';
import { silentLogger } from './ports';
import { syncCodeDefaults } from './sync-code-defaults';

describe('syncCodeDefaults', () => {
  test('stores each code text once; a rerun with the same texts inserts nothing', async () => {
    const store = new InMemoryStore();
    const catalog = createCodeTextCatalog([
      { key: 'a_key', text: () => 'text a' },
      { key: 'b_key:short', text: () => 'text b' },
    ]);
    const deps = { catalog, store, logger: silentLogger };
    expect((await syncCodeDefaults(deps)).inserted).toEqual(['a_key', 'b_key:short']);
    expect((await syncCodeDefaults(deps)).inserted).toEqual([]);
    expect(await store.versionMetas()).toHaveLength(2);
  });

  test('a bad key or an unreadable text is skipped; the others still sync', async () => {
    const store = new InMemoryStore();
    const catalog = createCodeTextCatalog([
      { key: 'Bad Key', text: () => 'x' },
      {
        key: 'broken_loader',
        text: () => {
          throw new Error('file missing');
        },
      },
      { key: 'empty_text', text: () => '' },
      { key: 'good_key', text: () => 'fine' },
    ]);
    const result = await syncCodeDefaults({ catalog, store, logger: silentLogger });
    expect(result.inserted).toEqual(['good_key']);
    expect(result.failed).toEqual(['Bad Key', 'broken_loader', 'empty_text']);
  });

  test('a store failure on one key is reported and does not stop the rest', async () => {
    const real = new InMemoryStore();
    const store = {
      syncCodeVersion: async (key: string, body: string, sha: string) => {
        if (key === 'flaky_key') throw new Error('deadlock');
        return real.syncCodeVersion(key, body, sha);
      },
    };
    const catalog = createCodeTextCatalog([
      { key: 'flaky_key', text: () => 'one' },
      { key: 'other_key', text: () => 'two' },
    ]);
    const result = await syncCodeDefaults({ catalog, store, logger: silentLogger });
    expect(result).toEqual({ inserted: ['other_key'], failed: ['flaky_key'] });
  });
});
