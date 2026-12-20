/**
 * Smoke inputs: what a key is evaluated on when it has no recorded samples.
 * Format only. Short, generic, no personal data. A key with neither samples nor
 * smoke inputs gets a `failed` run with `no_inputs`.
 */
export interface SmokeInputSet {
  /** `json`: a structured call checked as a JSON object; `text`: a plain text call, pass = non-empty text. */
  mode: 'json' | 'text';
  inputs: readonly string[];
}
