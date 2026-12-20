/**
 * A quality event: one per model call ('call'), per domain validation
 * ('validation') or per judge verdict ('judge'). Codes and scores only, never
 * model or user text.
 */
export type QualityStage = 'call' | 'validation' | 'judge';

export type QualityOutcome =
  | 'ok'
  | 'invalid_output'
  | 'error'
  | 'timeout'
  | 'retry'
  | 'fallback'
  | 'rejected';

export interface QualityEvent {
  operation: string;
  promptKey?: string | null;
  promptVersionId?: string | null;
  promptSha12?: string | null;
  stage: QualityStage;
  outcome: QualityOutcome;
  model?: string | null;
  attempt?: number | null;
  latencyMs?: number | null;
  /** Violation or check codes; at most 40. */
  codes?: readonly string[];
  /** 0..100 */
  score?: number | null;
  /** 0..100, e.g. the worst sub-score of an output. */
  scoreMin?: number | null;
  /** e.g. 'job:<uuid>', 'reply:<uuid>'; never a name or text. */
  subjectRef?: string | null;
}

/** A normalized event with the time it happened (not the time it was flushed). */
export interface StoredQualityEvent {
  event: QualityEvent;
  at: Date;
}
