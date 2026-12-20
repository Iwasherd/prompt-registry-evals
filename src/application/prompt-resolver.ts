import { promptSha256, sha12 } from '../domain/hash';
import type { PromptRollout, ResolveContext, ResolvedPromptText } from '../domain/prompt-types';
import { pickArm } from '../domain/rollout-bucket';
import type { CachedVersion, Logger, PromptStore, ResolverSnapshot } from './ports';

export const PROMPT_CACHE_REFRESH_MS = 30_000;
const SHA_MEMO_LIMIT = 2_000;

interface Cache {
  rollouts: Map<string, PromptRollout>;
  bodies: Map<string, CachedVersion & { body: string }>;
  codeBySha: Map<string, CachedVersion>;
}

const EMPTY: Cache = { rollouts: new Map(), bodies: new Map(), codeBySha: new Map() };

function cacheOf(snapshot: ResolverSnapshot): Cache {
  return {
    rollouts: new Map(snapshot.rollouts.map((rollout) => [rollout.key, rollout])),
    bodies: new Map(snapshot.servedVersions.map((version) => [version.id, version])),
    codeBySha: new Map(
      snapshot.codeVersions.map((version) => [`${version.key}\n${version.sha256}`, version]),
    ),
  };
}

/**
 * The hot-path resolver: synchronous and in memory. The cache of rollouts and
 * served bodies refreshes in the background every 30 s and after an admin
 * write in this process; a failed refresh keeps the last good cache, an empty
 * cache serves the code text. `resolve` never throws and never waits for the
 * store.
 */
export function createPromptResolver(deps: {
  store: Pick<PromptStore, 'resolverSnapshot' | 'version'>;
  logger: Logger;
  refreshMs?: number;
}) {
  let cache = EMPTY;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inflight: Promise<void> | null = null;
  // True once a snapshot has loaded: until then every key serves its code text.
  let ready = false;
  // Eval runner versions (`preload`), kept across refreshes.
  const forced = new Map<string, CachedVersion & { body: string }>();
  // Code texts are constants, so the same strings come back on every call.
  const shaMemo = new Map<string, string>();

  function shaOf(text: string): string {
    const known = shaMemo.get(text);
    if (known) return known;
    const value = promptSha256(text);
    if (shaMemo.size >= SHA_MEMO_LIMIT) shaMemo.clear();
    shaMemo.set(text, value);
    return value;
  }

  function codeResult(key: string, codeText: string): ResolvedPromptText {
    const sha = shaOf(codeText);
    const version = cache.codeBySha.get(`${key}\n${sha}`);
    return {
      key,
      text: codeText,
      versionId: version?.id ?? null,
      versionNo: version?.versionNo ?? null,
      sha12: sha12(sha),
      source: 'code',
      arm: 'stable',
    };
  }

  function versionResult(
    version: CachedVersion & { body: string },
    arm: 'stable' | 'candidate',
  ): ResolvedPromptText {
    return {
      key: version.key,
      text: version.body,
      versionId: version.id,
      versionNo: version.versionNo,
      sha12: sha12(version.sha256),
      source: version.source,
      arm,
    };
  }

  function forcedVersion(key: string, id: string | null | undefined) {
    if (!id) return null;
    const version = forced.get(id) ?? cache.bodies.get(id);
    return version && version.key === key ? version : null;
  }

  /** The served version of a key with a rollout row, or null for the code text. */
  function servedVersion(rollout: PromptRollout, seed: string | null) {
    const arm = pickArm(rollout.key, rollout, seed);
    const candidate =
      arm === 'candidate' && rollout.candidateVersionId
        ? cache.bodies.get(rollout.candidateVersionId)
        : undefined;
    if (candidate) return versionResult(candidate, 'candidate');
    const stable =
      !rollout.followCode && rollout.stableVersionId
        ? cache.bodies.get(rollout.stableVersionId)
        : undefined;
    return stable ? versionResult(stable, 'stable') : null;
  }

  function resolveUnsafe(key: string, codeText: string, ctx: ResolveContext): ResolvedPromptText {
    const force = forcedVersion(key, ctx.forceVersionId);
    if (force) return versionResult(force, 'candidate');
    const rollout = cache.rollouts.get(key);
    const served = rollout ? servedVersion(rollout, ctx.subjectId ?? ctx.requestKey ?? null) : null;
    return served ?? codeResult(key, codeText);
  }

  async function refresh(): Promise<void> {
    inflight ??= (async () => {
      try {
        const snapshot = await deps.store.resolverSnapshot();
        cache = cacheOf(snapshot);
        ready = true;
      } catch (error) {
        deps.logger.warn('Prompt registry cache refresh failed; keeping the last cache', {
          event: 'prompts.refresh_failed',
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    resolve(key: string, codeText: string, ctx: ResolveContext = {}): ResolvedPromptText {
      try {
        return resolveUnsafe(key, codeText, ctx);
      } catch {
        return {
          key,
          text: codeText,
          versionId: null,
          versionNo: null,
          sha12: '',
          source: 'code',
          arm: 'stable',
        };
      }
    },
    refresh,
    /**
     * After a write: a refresh already in flight may have read before the
     * write committed, so wait for it and read once more.
     */
    async invalidate(): Promise<void> {
      if (inflight) await inflight;
      await refresh();
    },
    /** False until the first snapshot loaded (code texts are served meanwhile). */
    isReady(): boolean {
      return ready;
    },
    /** Eval runner only: makes `forceVersionId` servable for this version. */
    async preload(versionId: string): Promise<boolean> {
      const version = await deps.store.version(versionId);
      if (!version) return false;
      if (forced.size >= 50) forced.clear();
      forced.set(version.id, {
        id: version.id,
        key: version.key,
        versionNo: version.versionNo,
        source: version.source,
        sha256: version.sha256,
        body: version.body,
      });
      return true;
    },
    start(): void {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), deps.refreshMs ?? PROMPT_CACHE_REFRESH_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export type PromptResolverCache = ReturnType<typeof createPromptResolver>;
