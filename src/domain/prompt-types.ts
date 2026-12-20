/** Registry entities. Instruction text only, never end-user data. */
export type PromptSource = 'code' | 'admin';

/**
 * Informational lifecycle (the rollout row decides what actually serves): a
 * candidate at 10/50 % stays `draft`; the stable version and the current code
 * version of a key that follows code are `live`; a former stable is `retired`.
 */
export type PromptStatus = 'draft' | 'live' | 'retired';
export type CandidatePercent = 10 | 50;
export type RolloutPercent = CandidatePercent | 100;
export type RollbackTarget = 'code' | 'previous_stable';

export interface PromptVersionMeta {
  id: string;
  key: string;
  versionNo: number;
  source: PromptSource;
  status: PromptStatus;
  sha256: string;
  chars: number;
  note: string | null;
  baseVersionId: string | null;
  createdBy: string | null;
  createdAt: Date;
}

export interface PromptVersion extends PromptVersionMeta {
  body: string;
}

/** What serves traffic for one key. */
export interface RolloutState {
  /** True: the stable arm is the text in the code (the default). False: a pinned version. */
  followCode: boolean;
  stableVersionId: string | null;
  candidateVersionId: string | null;
  candidatePercent: 0 | CandidatePercent;
}

export interface PromptRollout extends RolloutState {
  key: string;
  /** Optimistic lock of admin writes. */
  version: number;
  updatedBy: string | null;
  updatedAt: Date;
}

export type EvalStatus = 'queued' | 'running' | 'done' | 'failed';
/** Where the eval inputs came from: sampled real inputs, or the key's smoke inputs. */
export type EvalInputs = 'samples' | 'smoke';

export interface EvalRun {
  id: string;
  key: string;
  candidateVersionId: string;
  /** The version the stable arm served when the run was started. */
  baselineVersionId: string;
  status: EvalStatus;
  gate: 'pass' | 'fail' | null;
  inputs: EvalInputs | null;
  /** Code of a `failed` run (`no_inputs`, `model_unavailable`, `stale`, ...). */
  failureReason: string | null;
  /** Aggregates only: counts, rates, durations, failure codes. Never model text. */
  summary: unknown;
  createdBy: string;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** A status change applied together with a rollout write. */
export interface StatusChange {
  versionId: string;
  status: PromptStatus;
}

/** One resolution of a key. */
export interface ResolvedPromptText {
  key: string;
  text: string;
  versionId: string | null;
  versionNo: number | null;
  sha12: string;
  source: PromptSource;
  arm: 'stable' | 'candidate';
}

export interface ResolveContext {
  /** Stable subject of the rollout bucket (a user, tenant or session id). */
  subjectId?: string | null;
  /** Fallback bucket seed when there is no subject. */
  requestKey?: string | null;
  /** Eval runner only: serve exactly this version. */
  forceVersionId?: string | null;
}

/** One key as the code defines it. The list of these is the only list of keys. */
export interface PromptCodeDefault {
  key: string;
  /** The full instruction text, as the call site sends it. */
  text: () => string;
  /** Phrases every admin draft must keep (output field names the schema needs). */
  requiredPhrases?: readonly string[];
}
