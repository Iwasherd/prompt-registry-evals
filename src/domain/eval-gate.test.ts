import { describe, expect, test } from 'bun:test';
import { EVAL_GATE_DEFAULTS, decideEvalGate } from './eval-gate';

describe('decideEvalGate', () => {
  test('passes a candidate at or above 95 % and within 5 pp of the baseline', () => {
    expect(decideEvalGate({ format: { baseline: 1, candidate: 0.95 }, validator: null })).toEqual({
      gate: 'pass',
      reasons: [],
    });
    // 19 of 20 calls: exactly the floor, computed as a ratio.
    expect(
      decideEvalGate({ format: { baseline: 0.975, candidate: 19 / 20 }, validator: null }).gate,
    ).toBe('pass');
  });

  test('fails below the absolute floor', () => {
    expect(decideEvalGate({ format: { baseline: 0.9, candidate: 0.94 }, validator: null })).toEqual(
      { gate: 'fail', reasons: ['candidate_format_below_min'] },
    );
  });

  test('fails more than 5 pp below the baseline', () => {
    // With the default 5 pp, 0.96 against 1.0 passes; a tighter drop limit fails it.
    expect(decideEvalGate({ format: { baseline: 1, candidate: 0.96 }, validator: null }).gate).toBe(
      'pass',
    );
    expect(
      decideEvalGate(
        { format: { baseline: 1, candidate: 0.96 }, validator: null },
        { ...EVAL_GATE_DEFAULTS, maxFormatDrop: 0.03 },
      ),
    ).toEqual({ gate: 'fail', reasons: ['candidate_format_below_baseline'] });
  });

  test('the validator rule applies only when both validator rates exist', () => {
    const format = { baseline: 1, candidate: 1 };
    expect(decideEvalGate({ format, validator: null }).gate).toBe('pass');
    expect(decideEvalGate({ format, validator: { baseline: 0.9, candidate: 0.86 } }).gate).toBe(
      'pass',
    );
    expect(decideEvalGate({ format, validator: { baseline: 0.9, candidate: 0.8 } })).toEqual({
      gate: 'fail',
      reasons: ['candidate_validator_below_baseline'],
    });
  });

  test('lists every broken rule', () => {
    expect(
      decideEvalGate({
        format: { baseline: 1, candidate: 0.5 },
        validator: { baseline: 1, candidate: 0 },
      }).reasons,
    ).toEqual([
      'candidate_format_below_min',
      'candidate_format_below_baseline',
      'candidate_validator_below_baseline',
    ]);
  });

  test('fails on too few answered calls in either arm, however good the rates look', () => {
    const format = { baseline: 1, candidate: 1 };
    const decide = (baseline: number, candidate: number) =>
      decideEvalGate({ format, validator: null, answered: { baseline, candidate } });
    expect(EVAL_GATE_DEFAULTS.minAnsweredPerArm).toBe(10);
    expect(decide(10, 10)).toEqual({ gate: 'pass', reasons: [] });
    expect(decide(9, 10)).toEqual({ gate: 'fail', reasons: ['sample_too_small'] });
    expect(decide(10, 3)).toEqual({ gate: 'fail', reasons: ['sample_too_small'] });
  });

  test('the minimum sample is a threshold and only applies when counts are given', () => {
    const format = { baseline: 1, candidate: 1 };
    expect(decideEvalGate({ format, validator: null }).gate).toBe('pass');
    expect(
      decideEvalGate(
        { format, validator: null, answered: { baseline: 4, candidate: 4 } },
        { ...EVAL_GATE_DEFAULTS, minAnsweredPerArm: 4 },
      ).gate,
    ).toBe('pass');
  });
});
