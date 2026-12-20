/**
 * The offline eval gate. Pure:
 * rates are fractions 0..1 of the calls of one arm that passed a check.
 */

export interface RatePair {
  baseline: number;
  candidate: number;
}

export interface EvalGateThresholds {
  /** The candidate's format pass rate must reach this. */
  minCandidateFormat: number;
  /** ... and may be at most this far below the baseline's. */
  maxFormatDrop: number;
  /** The candidate's validator pass rate may be at most this far below the baseline's. */
  maxValidatorDrop: number;
}

/** Defaults: format >= 95 % and >= baseline - 5 pp; validator >= baseline - 5 pp. Tune per deployment. */
export const EVAL_GATE_DEFAULTS: EvalGateThresholds = {
  minCandidateFormat: 0.95,
  maxFormatDrop: 0.05,
  maxValidatorDrop: 0.05,
};

export type EvalGateReason =
  | 'candidate_format_below_min'
  | 'candidate_format_below_baseline'
  | 'candidate_validator_below_baseline';

export interface EvalGateDecision {
  gate: 'pass' | 'fail';
  reasons: EvalGateReason[];
}

// Rates are ratios of small counts: 0.95 computed as 19/20 must not read as below 0.95.
const EPSILON = 1e-9;

const below = (value: number, floor: number) => value < floor - EPSILON;

/**
 * Pass when every rule holds. The validator rule applies only when both arms
 * have a validator rate (a key without a domain validator has none).
 */
export function decideEvalGate(
  rates: { format: RatePair; validator: RatePair | null },
  thresholds: EvalGateThresholds = EVAL_GATE_DEFAULTS,
): EvalGateDecision {
  const reasons: EvalGateReason[] = [];
  const { format, validator } = rates;
  if (below(format.candidate, thresholds.minCandidateFormat)) {
    reasons.push('candidate_format_below_min');
  }
  if (below(format.candidate, format.baseline - thresholds.maxFormatDrop)) {
    reasons.push('candidate_format_below_baseline');
  }
  if (validator && below(validator.candidate, validator.baseline - thresholds.maxValidatorDrop)) {
    reasons.push('candidate_validator_below_baseline');
  }
  return { gate: reasons.length === 0 ? 'pass' : 'fail', reasons };
}
