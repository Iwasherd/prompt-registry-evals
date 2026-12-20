import type { QualityEvent, QualityOutcome, QualityStage } from './quality-event';

/** Bounds of the event columns. */
export const QUALITY_EVENT_LIMITS = {
  operation: 80,
  promptKey: 120,
  model: 80,
  subjectRef: 80,
  codes: 40,
  code: 64,
  attemptMax: 20,
} as const;

const STAGES: ReadonlySet<string> = new Set<QualityStage>(['call', 'validation', 'judge']);
const OUTCOMES: ReadonlySet<string> = new Set<QualityOutcome>([
  'ok',
  'invalid_output',
  'error',
  'timeout',
  'retry',
  'fallback',
  'rejected',
]);

// Codes are machine identifiers. A code with spaces or other punctuation is a
// sentence in disguise (model or user text), so it is dropped, not stored.
const CODE_PATTERN = /^[A-Za-z0-9_.:+-]+$/;
const SUBJECT_REF_PATTERN = /^[a-z][a-z0-9_]*:[A-Za-z0-9_.-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA12_PATTERN = /^[0-9a-f]{12}$/i;

function text(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function percent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 100) / 100;
}

/** At most 40 distinct, identifier-shaped codes of at most 64 characters. */
export function normalizeCodes(codes: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const code of codes ?? []) {
    if (typeof code !== 'string' || code.length > QUALITY_EVENT_LIMITS.code) continue;
    if (!CODE_PATTERN.test(code)) continue;
    seen.add(code);
    if (seen.size === QUALITY_EVENT_LIMITS.codes) break;
  }
  return [...seen];
}

/**
 * The event as the store will take it, or null when it cannot be stored (no
 * operation, unknown stage or outcome). Optional fields that are out of range
 * become null instead of failing the whole event: losing a latency is better
 * than losing the validation outcome next to it.
 */
export function normalizeQualityEvent(event: QualityEvent): QualityEvent | null {
  const operation = text(event.operation, QUALITY_EVENT_LIMITS.operation);
  if (!operation) return null;
  if (!STAGES.has(event.stage) || !OUTCOMES.has(event.outcome)) return null;
  const attempt = event.attempt;
  const latency = event.latencyMs;
  const subjectRef = text(event.subjectRef, QUALITY_EVENT_LIMITS.subjectRef);
  const versionId = text(event.promptVersionId, 36);
  const sha12 = text(event.promptSha12, 12);
  return {
    operation,
    promptKey: text(event.promptKey, QUALITY_EVENT_LIMITS.promptKey),
    promptVersionId: versionId && UUID_PATTERN.test(versionId) ? versionId : null,
    promptSha12: sha12 && SHA12_PATTERN.test(sha12) ? sha12.toLowerCase() : null,
    stage: event.stage,
    outcome: event.outcome,
    model: text(event.model, QUALITY_EVENT_LIMITS.model),
    attempt:
      typeof attempt === 'number' &&
      Number.isInteger(attempt) &&
      attempt >= 1 &&
      attempt <= QUALITY_EVENT_LIMITS.attemptMax
        ? attempt
        : null,
    latencyMs:
      typeof latency === 'number' && Number.isFinite(latency) && latency >= 0
        ? Math.min(Math.round(latency), 2_147_483_647)
        : null,
    codes: normalizeCodes(event.codes),
    score: percent(event.score),
    scoreMin: percent(event.scoreMin),
    subjectRef: subjectRef && SUBJECT_REF_PATTERN.test(subjectRef) ? subjectRef : null,
  };
}
