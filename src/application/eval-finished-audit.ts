import type { EvalRun } from '../domain/prompt-types';
import type { AuditEvent } from './ports';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The numbers of an object (`{ code: count }`), nothing else. */
function numbersOf(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, count]) => {
      const number = numberOf(count);
      return number === undefined ? [] : [[name, number]];
    }),
  );
}

/**
 * Counts of a run summary for the audit log: how many inputs and calls, how
 * many answered. Numbers only; the summary's failure codes, rates and every
 * text stay out.
 */
export function evalAuditCounts(summary: unknown): Record<string, unknown> {
  if (!isRecord(summary)) return {};
  const arms = isRecord(summary.arms) ? summary.arms : {};
  const armCounts = (arm: unknown) => {
    const stats = isRecord(arm) ? arm : {};
    return {
      calls: numberOf(stats.calls) ?? 0,
      passed: numberOf(stats.passed) ?? 0,
      answered: numberOf(stats.answered) ?? 0,
    };
  };
  return {
    input_count: numberOf(summary.inputCount),
    cases: numberOf(summary.cases),
    schema_fallbacks: numberOf(summary.schemaFallbacks),
    wall_ms: numberOf(summary.wallMs),
    baseline: armCounts(arms.baseline),
    candidate: armCounts(arms.candidate),
  };
}

/**
 * `eval.finished` of a run that reached a terminal state (done, or failed for
 * any reason: runner, stale sweep, worker crash, shutdown, enqueue). The actor
 * is whoever started the run; the target is the prompt key, the candidate
 * version is in the metadata. No sample or model text.
 */
export function evalFinishedAudit(run: EvalRun): AuditEvent {
  return {
    action: 'eval.finished',
    targetType: 'prompt_key',
    targetId: run.key,
    reason: null,
    metadata: {
      key: run.key,
      eval_run_id: run.id,
      started_by: run.createdBy,
      candidate_version_id: run.candidateVersionId,
      baseline_version_id: run.baselineVersionId,
      status: run.status,
      gate: run.gate,
      inputs: run.inputs,
      failure_reason: run.failureReason,
      counts: evalAuditCounts(run.summary),
    },
  };
}
