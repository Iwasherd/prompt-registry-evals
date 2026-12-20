import { operationOfPromptKey } from '../domain/prompt-key';
import type {
  CandidatePercent,
  EvalRun,
  PromptRollout,
  PromptVersionMeta,
} from '../domain/prompt-types';
import type { CodeTextCatalog } from './code-texts';

export interface KeySummary {
  key: string;
  operation: string;
  followCode: boolean;
  /** Null only before the first code sync of a key. */
  stable: PromptVersionMeta | null;
  candidate: (PromptVersionMeta & { percent: CandidatePercent }) | null;
  codeChangedSinceStable: boolean;
  lastEval: EvalRun | null;
  version: number;
  updatedAt: Date;
}

/** A key with no rollout row yet: follows code, version 1 (the row the sync inserts). */
export function defaultRollout(key: string): PromptRollout {
  return {
    key,
    followCode: true,
    stableVersionId: null,
    candidateVersionId: null,
    candidatePercent: 0,
    version: 1,
    updatedBy: null,
    updatedAt: new Date(0),
  };
}

/** The code version this process serves for the key: the one with the code text's sha. */
export function liveCodeVersion(
  key: string,
  versions: readonly PromptVersionMeta[],
  catalog: CodeTextCatalog,
): PromptVersionMeta | null {
  const code = versions.filter((version) => version.key === key && version.source === 'code');
  const own = catalog.codeText(key);
  return own ? (code.find((version) => version.sha256 === own.sha256) ?? null) : null;
}

export function buildKeySummary(input: {
  key: string;
  rollout: PromptRollout;
  versions: readonly PromptVersionMeta[];
  lastEval: EvalRun | null;
  catalog: CodeTextCatalog;
}): KeySummary {
  const { key, rollout, versions } = input;
  const byId = new Map(versions.map((version) => [version.id, version]));
  const code = liveCodeVersion(key, versions, input.catalog);
  const stable = rollout.followCode
    ? code
    : rollout.stableVersionId
      ? (byId.get(rollout.stableVersionId) ?? null)
      : null;
  const candidateMeta = rollout.candidateVersionId ? byId.get(rollout.candidateVersionId) : null;
  const candidate =
    candidateMeta && rollout.candidatePercent > 0
      ? { ...candidateMeta, percent: rollout.candidatePercent as CandidatePercent }
      : null;
  const codeChangedSinceStable =
    !rollout.followCode &&
    code !== null &&
    stable !== null &&
    code.id !== stable.id &&
    code.createdAt.getTime() > stable.createdAt.getTime();
  return {
    key,
    operation: operationOfPromptKey(key),
    followCode: rollout.followCode,
    stable,
    candidate,
    codeChangedSinceStable,
    lastEval: input.lastEval,
    version: rollout.version,
    updatedAt: rollout.updatedAt,
  };
}

/** The version the stable arm serves now: the pinned stable, else the live code version. */
export function currentStableVersionId(
  key: string,
  rollout: PromptRollout,
  versions: readonly PromptVersionMeta[],
  catalog: CodeTextCatalog,
): string | null {
  if (!rollout.followCode) return rollout.stableVersionId;
  return liveCodeVersion(key, versions, catalog)?.id ?? null;
}
