import type { RatePair } from './eval-gate';
import { wilsonInterval } from './stats-math';

/**
 * Aggregates of one eval run. Pure. The summary holds counts,
 * rates, durations and failure codes only: never model text or
 * input text.
 */

export type EvalArm = 'baseline' | 'candidate';
export const EVAL_ARMS: readonly EvalArm[] = ['baseline', 'candidate'];

/** One model call of a run. */
export interface EvalCallRecord {
  /** Index of the input in the run. */
  input: number;
  arm: EvalArm;
  rep: number;
  /** The answer passed the format check. */
  passed: boolean;
  /** The model answered (valid or not); false for transport errors and timeouts: those stay out of the rates. */
  answered: boolean;
  /** Domain validator verdict on the answer; null when the key has no validator. */
  valid: boolean | null;
  durationMs: number;
  /** Why the call failed: `format`, `invalid_json`, `timeout`, `remote_error`, ...; null when it passed. */
  code: string | null;
}

/** The calls of the arm the model answered; timeouts and provider errors are not among them. */
function answeredCalls(records: readonly EvalCallRecord[], arm: EvalArm): EvalCallRecord[] {
  return records.filter((record) => record.arm === arm && record.answered);
}

/**
 * A run counts only when each arm got an answer to at least this share of its
 * calls. Below it the pass rates stand on too few
 * calls to compare the arms.
 */
export const EVAL_MIN_ANSWERED_SHARE = 0.8;

// 4 of 5 is 0.8 exactly, but shares are ratios of small counts.
const SHARE_EPSILON = 1e-9;

/** Share of the arm's calls the model answered (valid or not); 0 with no calls. */
export function answeredShare(records: readonly EvalCallRecord[], arm: EvalArm): number {
  const calls = records.filter((record) => record.arm === arm).length;
  return calls === 0 ? 0 : answeredCalls(records, arm).length / calls;
}

/** The arms whose answered share is under `EVAL_MIN_ANSWERED_SHARE` (exactly the minimum passes). */
export function armsWithTooFewAnswers(records: readonly EvalCallRecord[]): EvalArm[] {
  return EVAL_ARMS.filter(
    (arm) => answeredShare(records, arm) < EVAL_MIN_ANSWERED_SHARE - SHARE_EPSILON,
  );
}

/**
 * Share of the arm's answered calls that passed the format check; 0 with no
 * answered calls. A timeout, a provider error or a cancelled call says nothing
 * about the prompt, so it is not in the denominator (an unusable answer is).
 */
export function passRate(records: readonly EvalCallRecord[], arm: EvalArm): number {
  const own = answeredCalls(records, arm);
  return own.length === 0 ? 0 : own.filter((record) => record.passed).length / own.length;
}

/**
 * pass^k: share of inputs where every answered rep of the arm passed; inputs
 * with no answered rep of the arm are not counted; 0 with no inputs.
 */
export function passK(records: readonly EvalCallRecord[], arm: EvalArm): number {
  const byInput = new Map<number, boolean>();
  for (const record of answeredCalls(records, arm)) {
    byInput.set(record.input, (byInput.get(record.input) ?? true) && record.passed);
  }
  if (byInput.size === 0) return 0;
  return [...byInput.values()].filter(Boolean).length / byInput.size;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], share: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

function armStats(records: readonly EvalCallRecord[], arm: EvalArm) {
  const own = records.filter((record) => record.arm === arm);
  const durations = own.map((record) => record.durationMs).sort((a, b) => a - b);
  const codes: Record<string, number> = {};
  for (const record of own) {
    if (record.code) codes[record.code] = (codes[record.code] ?? 0) + 1;
  }
  return {
    calls: own.length,
    passed: own.filter((record) => record.passed).length,
    answered: own.filter((record) => record.answered).length,
    durationMs: {
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      max: durations.at(-1) ?? 0,
      total: durations.reduce((sum, value) => sum + value, 0),
    },
    failureCodes: codes,
  };
}

/**
 * Share of the arm's answered calls whose answer the domain validator accepted
 * (a format failure counts as a failure). Null unless the run has validator verdicts.
 */
function validatorRates(records: readonly EvalCallRecord[]): RatePair | null {
  if (!records.some((record) => record.valid !== null)) return null;
  const rate = (arm: EvalArm) => {
    const own = answeredCalls(records, arm);
    return own.length === 0 ? 0 : own.filter((record) => record.valid === true).length / own.length;
  };
  return { baseline: round(rate('baseline')), candidate: round(rate('candidate')) };
}

/** Wilson 95 % interval of the arm's format pass rate (over answered calls); null with none. */
function formatInterval(records: readonly EvalCallRecord[], arm: EvalArm): [number, number] | null {
  const own = answeredCalls(records, arm);
  const interval = wilsonInterval(own.filter((record) => record.passed).length, own.length);
  return interval ? [round(interval[0]), round(interval[1])] : null;
}

export interface EvalRunAggregates {
  /** Inputs that were evaluated (every arm and rep ran). */
  cases: number;
  reps: number;
  formatPassRate: RatePair;
  /** Wilson 95 % intervals of the format pass rates: how much the point estimates can be trusted. */
  formatPassCi95: Record<EvalArm, [number, number] | null>;
  /** Null when the key has no domain validator. */
  validatorPassRate: RatePair | null;
  passK: RatePair;
  arms: Record<EvalArm, ReturnType<typeof armStats>>;
}

export function aggregateEvalCalls(
  records: readonly EvalCallRecord[],
  reps: number,
): EvalRunAggregates {
  return {
    cases: new Set(records.map((record) => record.input)).size,
    reps,
    formatPassRate: {
      baseline: round(passRate(records, 'baseline')),
      candidate: round(passRate(records, 'candidate')),
    },
    formatPassCi95: {
      baseline: formatInterval(records, 'baseline'),
      candidate: formatInterval(records, 'candidate'),
    },
    validatorPassRate: validatorRates(records),
    passK: {
      baseline: round(passK(records, 'baseline')),
      candidate: round(passK(records, 'candidate')),
    },
    arms: { baseline: armStats(records, 'baseline'), candidate: armStats(records, 'candidate') },
  };
}

/**
 * The call order of one input: both arms per rep, the arm that goes first
 * alternating, so neither arm always sees a warm (or a cold) provider.
 */
export function interleavedCalls(
  input: number,
  reps: number,
): Array<{ arm: EvalArm; rep: number }> {
  const calls: Array<{ arm: EvalArm; rep: number }> = [];
  for (let rep = 0; rep < reps; rep++) {
    const first: EvalArm = (input + rep) % 2 === 0 ? 'baseline' : 'candidate';
    const second: EvalArm = first === 'baseline' ? 'candidate' : 'baseline';
    calls.push({ arm: first, rep }, { arm: second, rep });
  }
  return calls;
}
