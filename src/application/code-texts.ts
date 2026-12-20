import { promptSha256 } from '../domain/hash';
import type { PromptCodeDefault } from '../domain/prompt-types';

export interface CodeText {
  text: string;
  sha256: string;
}

/**
 * The registry keys and this process's code texts, hashed once. A text that
 * cannot be read (a loader that throws) reads as null and is retried on the
 * next call.
 */
export function createCodeTextCatalog(defaults: readonly PromptCodeDefault[]) {
  const byKey = new Map(defaults.map((entry) => [entry.key, entry]));
  const memo = new Map<string, CodeText>();
  return {
    all(): readonly PromptCodeDefault[] {
      return defaults;
    },
    get(key: string): PromptCodeDefault | undefined {
      return byKey.get(key);
    },
    codeText(key: string): CodeText | null {
      const cached = memo.get(key);
      if (cached) return cached;
      const entry = byKey.get(key);
      if (!entry) return null;
      try {
        const text = entry.text();
        const value = { text, sha256: promptSha256(text) };
        memo.set(key, value);
        return value;
      } catch {
        return null;
      }
    },
  };
}

export type CodeTextCatalog = ReturnType<typeof createCodeTextCatalog>;
