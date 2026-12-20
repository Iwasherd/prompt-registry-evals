import { describe, expect, test } from 'bun:test';
import {
  EVAL_MIN_ANSWERED_SHARE,
  type EvalCallRecord,
  aggregateEvalCalls,
  answeredShare,
  armsWithTooFewAnswers,
  interleavedCalls,
  passK,
  passRate,
} from './eval-metrics';

function call(
  input: number,
  arm: EvalCallRecord['arm'],
  rep: number,
  passed: boolean,
  extra: Partial<EvalCallRecord> = {},
): EvalCallRecord {
  return {
    input,
    arm,
    rep,
    passed,
    answered: true,
    valid: null,
    durationMs: 100,
    code: passed ? null : 'format',
    ...extra,
  };
}

describe('pass rates', () => {
  const records = [
    call(0, 'baseline', 0, true),
    call(0, 'baseline', 1, true),
    call(1, 'baseline', 0, true),
    call(1, 'baseline', 1, false),
    call(0, 'candidate', 0, true),
    call(0, 'candidate', 1, true),
    call(1, 'candidate', 0, true),
    call(1, 'candidate', 1, true),
  ];

  test('format pass rate is the share of calls', () => {
    expect(passRate(records, 'baseline')).toBe(0.75);
    expect(passRate(records, 'candidate')).toBe(1);
    expect(passRate([], 'candidate')).toBe(0);
  });

  test('pass^k is the share of inputs where every rep passed', () => {
    expect(passK(records, 'baseline')).toBe(0.5);
    expect(passK(records, 'candidate')).toBe(1);
    expect(passK([], 'baseline')).toBe(0);
  });

  const unanswered = (input: number, arm: EvalCallRecord['arm'], rep: number, code: string) =>
    call(input, arm, rep, false, { answered: false, code });

  test('timeouts, provider errors and cancelled calls are not in the denominators', () => {
    const mixed = [
      call(0, 'baseline', 0, true),
      unanswered(0, 'baseline', 1, 'timeout'),
      call(1, 'baseline', 0, true),
      unanswered(1, 'baseline', 1, 'remote_error'),
      unanswered(2, 'baseline', 0, 'cancelled'),
      unanswered(2, 'baseline', 1, 'timeout'),
      call(0, 'candidate', 0, true),
      call(0, 'candidate', 1, false),
    ];
    // Baseline: 2 answered, both passed; the 4 failed calls do not count.
    expect(passRate(mixed, 'baseline')).toBe(1);
    expect(passRate(mixed, 'candidate')).toBe(0.5);
    // Input 2 never got an answer: it is out of pass^k, not a failure.
    expect(passK(mixed, 'baseline')).toBe(1);
    expect(passK(mixed, 'candidate')).toBe(0);
  });

  test('an unusable answer (invalid_output) still counts as a format failure', () => {
    const records = [
      call(0, 'baseline', 0, true),
      call(0, 'baseline', 1, false, { code: 'invalid_json' }),
    ];
    expect(passRate(records, 'baseline')).toBe(0.5);
  });

  test('an arm with no answered call has rate 0', () => {
    const records = [unanswered(0, 'baseline', 0, 'timeout'), call(0, 'candidate', 0, true)];
    expect(passRate(records, 'baseline')).toBe(0);
    expect(answeredShare(records, 'baseline')).toBe(0);
    expect(answeredShare(records, 'candidate')).toBe(1);
  });
});

describe('answered share', () => {
  /** An arm with `answered` answered and `unanswered` timed out calls, one input each. */
  function arm(armName: EvalCallRecord['arm'], answered: number, unanswered: number) {
    return [
      ...Array.from({ length: answered }, (_, index) => call(index, armName, 0, true)),
      ...Array.from({ length: unanswered }, (_, index) =>
        call(answered + index, armName, 0, false, {
          answered: false,
          code: 'timeout',
        }),
      ),
    ];
  }

  test('the minimum is 80 %', () => {
    expect(EVAL_MIN_ANSWERED_SHARE).toBe(0.8);
  });

  test('exactly 80 % answered passes, just below fails', () => {
    // 8 of 10 and 4 of 5 are exactly 0.8; 7 of 10 and 3 of 4 are below.
    expect(armsWithTooFewAnswers([...arm('baseline', 8, 2), ...arm('candidate', 8, 2)])).toEqual(
      [],
    );
    expect(armsWithTooFewAnswers([...arm('baseline', 4, 1), ...arm('candidate', 4, 1)])).toEqual(
      [],
    );
    expect(armsWithTooFewAnswers([...arm('baseline', 10, 0), ...arm('candidate', 7, 3)])).toEqual([
      'candidate',
    ]);
    expect(armsWithTooFewAnswers([...arm('baseline', 3, 1), ...arm('candidate', 10, 0)])).toEqual([
      'baseline',
    ]);
  });

  test('each arm is judged on its own; an unusable answer still counts as answered', () => {
    const records = [
      ...arm('baseline', 1, 4),
      ...arm('candidate', 2, 3),
      call(9, 'candidate', 0, false, { code: 'invalid_json' }),
      call(10, 'candidate', 0, false, { code: 'invalid_json' }),
      call(11, 'candidate', 0, false, { code: 'invalid_json' }),
    ];
    // Candidate: 5 answered of 8 calls (62.5 %), baseline 1 of 5 (20 %).
    expect(armsWithTooFewAnswers(records)).toEqual(['baseline', 'candidate']);
    expect(armsWithTooFewAnswers([])).toEqual(['baseline', 'candidate']);
  });
});

describe('aggregateEvalCalls', () => {
  test('counts, rates, durations and failure codes; no text', () => {
    const summary = aggregateEvalCalls(
      [
        call(0, 'baseline', 0, true, { durationMs: 200 }),
        call(0, 'candidate', 0, false, { durationMs: 400 }),
        call(0, 'baseline', 1, false, {
          answered: false,
          code: 'timeout',
          durationMs: 900,
        }),
        call(0, 'candidate', 1, true, { durationMs: 300 }),
      ],
      2,
    );
    expect(summary).toMatchObject({
      cases: 1,
      reps: 2,
      // The baseline timeout is not a format failure: 1 of 1 answered calls passed.
      formatPassRate: { baseline: 1, candidate: 0.5 },
      validatorPassRate: null,
      passK: { baseline: 1, candidate: 0 },
    });
    expect(summary.arms.baseline).toMatchObject({
      calls: 2,
      passed: 1,
      answered: 1,
      durationMs: { p50: 200, max: 900, total: 1100 },
      failureCodes: { timeout: 1 },
    });
    expect(summary.arms.candidate.failureCodes).toEqual({ format: 1 });
  });
});

describe('interleavedCalls', () => {
  test('both arms per rep, the first arm alternating', () => {
    expect(interleavedCalls(0, 2)).toEqual([
      { arm: 'baseline', rep: 0 },
      { arm: 'candidate', rep: 0 },
      { arm: 'candidate', rep: 1 },
      { arm: 'baseline', rep: 1 },
    ]);
    expect(interleavedCalls(1, 1)).toEqual([
      { arm: 'candidate', rep: 0 },
      { arm: 'baseline', rep: 0 },
    ]);
  });
});

describe('validator pass rate', () => {
  test('is null without validator verdicts and counts format failures as failures with them', () => {
    const none = aggregateEvalCalls(
      [call(0, 'baseline', 0, true), call(0, 'candidate', 0, true)],
      1,
    );
    expect(none.validatorPassRate).toBeNull();
    const verdicts = aggregateEvalCalls(
      [
        call(0, 'baseline', 0, true, { valid: true }),
        call(1, 'baseline', 0, true, { valid: true }),
        call(0, 'candidate', 0, true, { valid: true }),
        call(1, 'candidate', 0, true, { valid: false }),
        call(2, 'candidate', 0, false, { valid: false }),
        call(2, 'baseline', 0, true, { answered: false, valid: false }),
      ],
      1,
    );
    // Unanswered calls stay out: baseline 2 of 2, candidate 1 of 3.
    expect(verdicts.validatorPassRate).toEqual({ baseline: 1, candidate: 0.3333 });
  });
});
