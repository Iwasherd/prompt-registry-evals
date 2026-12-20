import { isEvalOperation } from '../domain/prompt-key';
import type { QualityEventSink } from './quality-event-buffer';

/** What the call path reports after each model attempt. */
export interface CallReport {
  operation: string;
  promptKey: string | null;
  promptVersionId: string | null;
  promptSha12: string | null;
  outcome: 'ok' | 'invalid_output' | 'error' | 'timeout';
  model: string | null;
  attempt: number | null;
  latencyMs: number | null;
  subjectRef?: string | null;
}

const clip = (value: string | null | undefined, max: number) =>
  value ? value.slice(0, max) : null;

/** Turns each attempt into a `call` quality event; the sink never blocks. Skips `eval_*` operations. */
export function createCallObserver(sink: QualityEventSink) {
  return (report: CallReport): void => {
    // Offline eval calls are not traffic: no quality events.
    if (isEvalOperation(report.operation)) return;
    sink.record({
      operation: report.operation.slice(0, 80),
      promptKey: clip(report.promptKey, 120),
      promptVersionId: report.promptVersionId,
      promptSha12:
        report.promptSha12 && /^[0-9a-f]{12}$/.test(report.promptSha12) ? report.promptSha12 : null,
      stage: 'call',
      outcome: report.outcome,
      model: clip(report.model, 80),
      attempt:
        report.attempt && report.attempt >= 1 ? Math.min(20, Math.round(report.attempt)) : null,
      latencyMs:
        report.latencyMs !== null && report.latencyMs >= 0 ? Math.round(report.latencyMs) : null,
      subjectRef: clip(report.subjectRef, 80),
    });
  };
}
