import type { QualityEventSink } from './quality-event-buffer';

export type ValidationRecorder = (attempt: number, codes: readonly string[]) => void;

/**
 * The recorder of one validation loop (generate, validate, retry with the
 * violations): one event per model attempt, with the validator codes that
 * rejected the draft (none: the draft was taken).
 *
 * - no codes: `ok`
 * - codes and an attempt left: `retry` (the next attempt is told the violations)
 * - codes and no attempt left: `fallback` (or `rejected`, see `exhausted`)
 *
 * `attempt` is the 0-based loop index; the event stores it 1-based. `attempts`
 * is how many attempts the loop may make. A sink that is absent or throws never
 * affects the loop.
 */
export function validationRecorder(
  sink: QualityEventSink | undefined,
  input: {
    operation: string;
    subjectRef: string;
    attempts: number;
    /** The outcome of a rejected last attempt (default `fallback`). */
    exhausted?: 'fallback' | 'rejected';
  },
): ValidationRecorder {
  return (attempt, codes) => {
    try {
      sink?.record({
        operation: input.operation,
        stage: 'validation',
        outcome:
          codes.length === 0
            ? 'ok'
            : attempt + 1 < input.attempts
              ? 'retry'
              : (input.exhausted ?? 'fallback'),
        attempt: attempt + 1,
        codes,
        subjectRef: input.subjectRef,
      });
    } catch {
      // The sink contract is "never throws"; a broken one still must not stop the draft loop.
    }
  };
}
