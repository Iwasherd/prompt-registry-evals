/**
 * Eval samples: the model input of about 1 in 10 calls per prompt key, kept
 * short-lived so offline evals replay realistic inputs. Pure rules only: what a
 * valid sample is, which calls are selected.
 */

/** Share of the calls of a key that is kept. */
export const EVAL_SAMPLE_RATE = 0.1;
/** Newest samples kept per prompt key. */
export const EVAL_SAMPLES_PER_KEY = 50;
export const EVAL_SAMPLE_MAX_INPUT_CHARS = 100_000;
export const EVAL_SAMPLE_MAX_SCHEMA_CHARS = 20_000;

export interface EvalSample {
  promptKey: string;
  /** The exact user-side message the model got (never the instructions). */
  input: string;
  /** JSON Schema (an object) of the structured output the call asked for; null for plain text. */
  responseSchema: Record<string, unknown> | null;
}

export type EvalSampleRejection = 'invalid' | 'too_large';

export type EvalSampleCheck = { ok: true } | { ok: false; reason: EvalSampleRejection };

/**
 * One call in `1 / rate` is kept. `random` returns a number in [0, 1); it is
 * injected so tests do not depend on luck.
 */
export function isSelectedForSampling(random: () => number, rate = EVAL_SAMPLE_RATE): boolean {
  return random() < rate;
}

/** Shape, size and storage-safety checks of a sample that was selected. */
export function checkEvalSample(sample: EvalSample): EvalSampleCheck {
  if (
    !sample ||
    typeof sample.promptKey !== 'string' ||
    sample.promptKey.length === 0 ||
    typeof sample.input !== 'string' ||
    sample.input.trim().length === 0 ||
    sample.input.includes('\u0000') ||
    (sample.responseSchema !== null &&
      (typeof sample.responseSchema !== 'object' || Array.isArray(sample.responseSchema)))
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const schemaChars = sample.responseSchema ? JSON.stringify(sample.responseSchema).length : 0;
  if (
    sample.input.length > EVAL_SAMPLE_MAX_INPUT_CHARS ||
    schemaChars > EVAL_SAMPLE_MAX_SCHEMA_CHARS
  ) {
    return { ok: false, reason: 'too_large' };
  }
  return { ok: true };
}
