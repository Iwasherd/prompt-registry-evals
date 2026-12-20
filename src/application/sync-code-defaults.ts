import { isValidPromptKey } from '../domain/prompt-key';
import type { CodeTextCatalog } from './code-texts';
import type { Logger, PromptStore } from './ports';

/**
 * Process start: stores a `code` version for every code key whose text is new
 * and makes sure its rollout row exists. One bad key is logged and skipped;
 * the rest still sync. Idempotent: a restart with unchanged texts inserts nothing.
 */
export async function syncCodeDefaults(deps: {
  catalog: CodeTextCatalog;
  store: Pick<PromptStore, 'syncCodeVersion'>;
  logger: Logger;
}): Promise<{ inserted: string[]; failed: string[] }> {
  const inserted: string[] = [];
  const failed: string[] = [];
  for (const entry of deps.catalog.all()) {
    const code = deps.catalog.codeText(entry.key);
    if (!isValidPromptKey(entry.key) || !code || code.text.length === 0) {
      failed.push(entry.key);
      continue;
    }
    try {
      const outcome = await deps.store.syncCodeVersion(entry.key, code.text, code.sha256);
      if (outcome === 'inserted') inserted.push(entry.key);
    } catch (error) {
      failed.push(entry.key);
      deps.logger.warn('Prompt code default sync failed', {
        event: 'prompts.sync_failed',
        key: entry.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (failed.length > 0) {
    deps.logger.warn('Prompt code defaults skipped', {
      event: 'prompts.sync_skipped',
      keys: failed,
    });
  }
  deps.logger.info('Prompt code defaults synced', {
    event: 'prompts.synced',
    inserted: inserted.length,
  });
  return { inserted, failed };
}
