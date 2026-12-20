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
  /**
   * Each arm needs at least this many answered calls, else the rates stand on
   * too little evidence to pass or fail anything (a 100 % pass rate on 3 calls
   * is compatible with a true rate of 60 %).
   */
  minAnsweredPerArm: number;
}

/** Defaults: format >= 95 % and >= baseline - 5 pp; validator >= baseline - 5 pp. Tune per deployment. */
export const EVAL_GATE_DEFAULTS: EvalGateThresholds = {
  minCandidateFormat: 0.95,
  maxFormatDrop: 0.05,
  maxValidatorDrop: 0.05,
  minAnsweredPerArm: 10,
};

export type EvalGateReason =
  | 'candidate_format_below_min'
  | 'candidate_format_below_baseline'
  | 'candidate_validator_below_baseline'
  | 'sample_too_small';

export interface EvalGateDecision {
  gate: 'pass' | 'fail';
  reasons: EvalGateReason[];
}

// Rates are ratios of small counts: 0.95 computed as 19/20 must not read as below 0.95.
const EPSILON = 1e-9;

const below = (value: number, floor: number) => value < floor - EPSILON;

/**
 * Pass when every rule holds. The rate rules compare point estimates, so the
 * sample size rule keeps them from deciding on a handful of calls; the run
 * summary also carries Wilson intervals (`formatPassCi95`) for the reviewer. The validator rule applies only when both arms
 * have a validator rate (a key without a domain validator has none).
 */
export function decideEvalGate(
  rates: {
    format: RatePair;
    validator: RatePair | null;
    /** Answered calls per arm; when given, the minimum sample rule applies. */
    answered?: RatePair;
  },
  thresholds: EvalGateThresholds = EVAL_GATE_DEFAULTS,
): EvalGateDecision {
  const reasons: EvalGateReason[] = [];
  const { format, validator, answered } = rates;
  if (
    answered &&
    (answered.baseline < thresholds.minAnsweredPerArm ||
      answered.candidate < thresholds.minAnsweredPerArm)
  ) {
    reasons.push('sample_too_small');
  }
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
