import type { EvalSample } from '../domain/eval-sample';
import type {
  EvalInputs,
  EvalRun,
  PromptRollout,
  PromptSource,
  PromptVersion,
  PromptVersionMeta,
  ResolvedPromptText,
  RolloutState,
  StatusChange,
} from '../domain/prompt-types';
import type { StoredQualityEvent } from '../domain/quality-event';
import type { DailyStatsRow, ScoreRow, StatsGroupBy } from '../domain/quality-stats';

// ---------------------------------------------------------------------------
// Cross-cutting
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export interface Logger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
export const systemClock: Clock = { now: () => new Date() };

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

export type AuditAction =
  | 'prompt.draft_created'
  | 'prompt.rollout_changed'
  | 'prompt.rolled_back'
  | 'eval.started'
  | 'eval.finished';

/** What a use case wants on the audit trail. The store adds actor, id and time. */
export interface AuditEvent {
  action: AuditAction;
  targetType: 'prompt_key';
  targetId: string;
  reason: string | null;
  /** Bounded operational data: ids, version numbers, hashes, counts. Never the prompt text. */
  metadata: Record<string, unknown>;
}

export interface AuditRecord extends AuditEvent {
  id: string;
  actorId: string;
  createdAt: Date;
}

/**
 * Every state-changing write of a store appends its audit row in the same
 * transaction as the change, so there is no change without an audit row and no
 * audit row for a change that rolled back.
 */
export interface AuditLog {
  /** Newest first. */
  list(filter?: { targetId?: string; action?: AuditAction; limit?: number }): Promise<
    AuditRecord[]
  >;
}

// ---------------------------------------------------------------------------
// Prompt registry
// ---------------------------------------------------------------------------

/** A version as the resolver cache holds it. */
export interface CachedVersion {
  id: string;
  key: string;
  versionNo: number;
  source: PromptSource;
  sha256: string;
}

export interface ResolverSnapshot {
  rollouts: PromptRollout[];
  /** Bodies of every stable and candidate version a rollout references. */
  servedVersions: Array<CachedVersion & { body: string }>;
  /** Every code version without its body, to label the code text a key follows. */
  codeVersions: CachedVersion[];
}

export interface PromptStore {
  rollouts(): Promise<PromptRollout[]>;
  rollout(key: string): Promise<PromptRollout | null>;
  /** Version metadata without bodies, newest first; all keys when `key` is omitted. */
  versionMetas(key?: string): Promise<PromptVersionMeta[]>;
  version(id: string): Promise<PromptVersion | null>;
  /** The most recently retired stable of the key other than `excludeId`. */
  previousStableId(key: string, excludeId: string | null): Promise<string | null>;
  /** A consistent read of everything the hot-path resolver needs. */
  resolverSnapshot(): Promise<ResolverSnapshot>;

  /** Inserts an admin draft as `version_no = max + 1`, serialized per key. */
  createDraft(command: {
    key: string;
    body: string;
    sha256: string;
    note: string | null;
    baseVersionId: string | null;
    actorId: string;
    audit: (versionNo: number, versionId: string) => AuditEvent;
  }): Promise<PromptVersionMeta>;

  /** False (nothing written) when the rollout row is not at `expectedVersion`. */
  writeRollout(
    key: string,
    command: {
      expectedVersion: number;
      actorId: string;
      next: RolloutState;
      statusChanges: readonly StatusChange[];
      audit: AuditEvent;
    },
  ): Promise<boolean>;

  /**
   * Stores the code text as a `code` version when its sha is new for the key
   * and makes sure the rollout row exists (`follow_code = true`). When the key
   * follows code, the new version is `live` and older code versions `retired`.
   */
  syncCodeVersion(key: string, body: string, sha256: string): Promise<'inserted' | 'exists'>;
}

// ---------------------------------------------------------------------------
// Offline evals
// ---------------------------------------------------------------------------

/** Runs older than these are failed as `stale` (crash leftovers). */
export interface StaleCutoffs {
  runningStartedBefore: Date;
  queuedCreatedBefore: Date;
}

export interface EvalOutcome {
  status: 'done' | 'failed';
  gate: 'pass' | 'fail' | null;
  inputs: EvalInputs | null;
  failureReason: string | null;
  /** Aggregates only: counts, rates, durations, failure codes. */
  summary: Record<string, unknown>;
}

export interface EvalRunStore {
  /**
   * Fails stale runs of the key, then inserts a `queued` run and its audit row
   * in one transaction. Null (nothing written) when a run of the key is already
   * queued or running (unique partial index in SQL).
   */
  insertQueued(command: {
    key: string;
    candidateVersionId: string;
    baselineVersionId: string;
    actorId: string;
    stale: StaleCutoffs;
    audit: (runId: string) => AuditEvent;
  }): Promise<EvalRun | null>;
  get(id: string): Promise<EvalRun | null>;
  /** `queued` -> `running`; null when the run is not queued. */
  claim(id: string): Promise<EvalRun | null>;
  /** Writes the outcome of a `running` run and its `eval.finished` audit row; false when it is no longer running. */
  finish(id: string, outcome: EvalOutcome): Promise<boolean>;
  /** Fails a queued or running run with a reason; false when it already ended. */
  fail(id: string, reason: string): Promise<boolean>;
  /** Fails every stale queued or running run; returns how many. */
  failStale(cutoffs: StaleCutoffs): Promise<number>;
  /** The latest eval run per key. */
  latestRuns(): Promise<EvalRun[]>;
  latestRunOfCandidate(versionId: string): Promise<EvalRun | null>;
}

export interface EvalSampleStore {
  /** Appends samples and trims each key to its newest `keepPerKey`. */
  add(batch: ReadonlyArray<{ sample: EvalSample; at: Date }>, keepPerKey: number): Promise<void>;
  /** Newest first. */
  newest(key: string, limit: number): Promise<EvalSample[]>;
}

export interface EvalJobQueue {
  enqueue(runId: string): Promise<void>;
}

export type CallMode = { kind: 'json'; schema: Record<string, unknown> } | { kind: 'text' };

export interface ModelRequest {
  /** `eval_<operation>` for offline evals, the plain operation for traffic. */
  operation: string;
  promptKey: string;
  /** The text sent as the instructions (an arm's version or the resolved prompt). */
  prompt: ResolvedPromptText;
  input: string;
  mode: CallMode;
  /** Unique per call; also usable as an idempotency key. */
  requestKey: string;
  /** Sampling controls an eval asks for; an adapter applies what its provider supports. */
  sampling?: SamplingParams;
}

/** `null` means "provider default" (not controlled). */
export interface SamplingParams {
  temperature: number | null;
  seed: number | null;
}

export type ModelResult =
  | { kind: 'answer'; output: unknown; durationMs: number; model?: string }
  /** The model answered but the answer is unusable (not JSON, empty text). */
  | { kind: 'invalid_output'; code: string; durationMs: number }
  /** No answer: transport failure, timeout, provider error. */
  | { kind: 'error'; code: string; durationMs: number }
  /** Nothing ran: the provider cannot be used right now. */
  | { kind: 'unavailable'; code: string };

export type ModelAvailability = { ready: true } | { ready: false; reason: string };

/** The only door to a model provider. A real adapter wraps an SDK; tests use the mock. */
export interface ModelClient {
  availability(operation: string): Promise<ModelAvailability>;
  call(request: ModelRequest): Promise<ModelResult>;
}

/** Compiles a sample's JSON Schema into a format check. */
export interface OutputSchemaCompiler {
  compile(schema: Record<string, unknown>): {
    check(output: unknown): boolean;
    /** False when the schema could not be compiled and only "a JSON object" is checked. */
    exact: boolean;
  };
}

/** A domain check of an answer that already passed the format check. */
export type OutputValidator = (output: unknown, input: string) => boolean;

// ---------------------------------------------------------------------------
// Quality events and stats
// ---------------------------------------------------------------------------

export interface QualityEventWriter {
  write(batch: readonly StoredQualityEvent[]): Promise<void>;
}

export interface StatsQuery {
  /** Inclusive start (a UTC midnight). */
  since: Date;
  until: Date;
  groupBy: StatsGroupBy;
  /** One operation, or all of them. */
  operation?: string;
}

export interface CodeCount {
  code: string;
  stage: 'call' | 'validation';
  period: 'current' | 'previous';
  /** Events that carried the code. */
  count: number;
}

export interface StageTotal {
  stage: 'call' | 'validation';
  period: 'current' | 'previous';
  count: number;
}

/** Read side of the stats. Eval traffic (`eval_*` operations) is never included. */
export interface QualityStatsReader {
  daily(query: StatsQuery): Promise<DailyStatsRow[]>;
  scores(query: StatsQuery): Promise<ScoreRow[]>;
  /** Percentiles of the call latency over the whole window, per operation. */
  windowLatency(query: {
    since: Date;
    until: Date;
  }): Promise<Array<{ operation: string; p50: number | null; p95: number | null }>>;
  /** Violation and failure codes of an operation: the window and the one before it. */
  codes(query: {
    operation: string;
    previousSince: Date;
    since: Date;
    until: Date;
  }): Promise<{ counts: CodeCount[]; totals: StageTotal[] }>;
  /** The prompt version label the latest call event of each operation carried. */
  liveVersions(query: { since: Date }): Promise<Array<{ operation: string; version: string }>>;
}

export interface QualityAlarmNotifier {
  configured(): boolean;
  send(alarm: QualityAlarm): Promise<void>;
}

/** A failure-rate alarm that is new: it fired on `day` and did not the day before. */
export interface QualityAlarm {
  operation: string;
  day: string;
  n: number;
  failureRate: number;
  ucl: number;
  baselineRate: number;
}
