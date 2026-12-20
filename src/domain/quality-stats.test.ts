import { describe, expect, test } from 'bun:test';
import {
  type DailyStatsRow,
  alarmDays,
  buildSeries,
  controlLimits,
  dayCountsOf,
  invalidBasisOf,
  operationRow,
} from './quality-stats';

function row(overrides: Partial<DailyStatsRow>): DailyStatsRow {
  return {
    operation: 'op',
    day: '2026-12-01',
    group: 'all',
    calls: 0,
    errors: 0,
    retries: 0,
    withAttempt: 0,
    latencyP50Ms: null,
    latencyP95Ms: null,
    validations: 0,
    validationInvalid: 0,
    validationRetries: 0,
    callInvalid: 0,
    ...overrides,
  };
}

const noExtras = { latency: undefined, alarm: false, liveVersion: null };

describe('operationRow', () => {
  test('rates are fractions of the attempts', () => {
    const result = operationRow({
      operation: 'op',
      rows: [
        row({
          calls: 100,
          errors: 5,
          validations: 100,
          validationInvalid: 10,
          validationRetries: 8,
        }),
      ],
      scores: [],
      ...noExtras,
    });
    expect(result.calls).toBe(100);
    expect(result.errorRate).toBe(0.05);
    expect(result.invalidRate).toBe(0.1);
    expect(result.okRate).toBe(0.85);
    expect(result.retryRate).toBe(0.08);
  });

  test('without validations the call events decide what is invalid', () => {
    const rows = [row({ calls: 50, callInvalid: 5 })];
    expect(invalidBasisOf(rows)).toBe('call');
    expect(operationRow({ operation: 'op', rows, scores: [], ...noExtras }).invalidRate).toBe(0.1);
  });

  test('failures never exceed the attempts when an invalid output was also logged as an error', () => {
    const result = operationRow({
      operation: 'op',
      rows: [row({ calls: 10, errors: 8, callInvalid: 8 })],
      scores: [],
      ...noExtras,
    });
    expect(result.okRate).toBe(0);
  });

  test('the retry rate needs the columns that carry it', () => {
    const without = operationRow({
      operation: 'op',
      rows: [row({ calls: 20 })],
      scores: [],
      ...noExtras,
    });
    expect(without.retryRate).toBeNull();
    const result = operationRow({
      operation: 'op',
      rows: [row({ calls: 20, retries: 5, withAttempt: 20 })],
      scores: [],
      ...noExtras,
    });
    expect(result.retryRate).toBe(0.25);
  });

  test('latencies are rounded; the alarm and the live version pass through', () => {
    const result = operationRow({
      operation: 'op',
      rows: [row({ calls: 10 })],
      scores: [],
      latency: { p50: 120.4, p95: 999.6 },
      alarm: true,
      liveVersion: 'v2:abc',
    });
    expect(result).toMatchObject({
      latencyP50Ms: 120,
      latencyP95Ms: 1000,
      alarm: true,
      liveVersion: 'v2:abc',
    });
  });

  test('score mean and a clustered interval on the 0..100 scale', () => {
    const scores = [90, 70, 80, 100].map((value, index) => ({
      operation: 'op',
      day: '2026-12-01',
      group: 'all',
      value,
      cluster: `reply:${index}`,
    }));
    const result = operationRow({
      operation: 'op',
      rows: [row({ calls: 4 })],
      scores,
      ...noExtras,
    });
    expect(result.scoreMean).toBe(85);
    expect(result.scoreCi95?.[0]).toBeLessThan(85);
    expect(result.scoreCi95?.[1]).toBeLessThanOrEqual(100);
  });
});

describe('buildSeries', () => {
  const rows = [
    row({ day: '2026-11-30', group: 'v1', calls: 40 }),
    row({ day: '2026-12-01', group: 'v1', calls: 10, validations: 10, validationInvalid: 1 }),
    row({ day: '2026-12-02', group: 'v2', calls: 5, validations: 5, validationInvalid: 5 }),
  ];

  test('one series per group with only the days from `from`', () => {
    const series = buildSeries(rows, [], 'validation', { from: '2026-12-01', withControl: false });
    expect(series.map((s) => [s.group, s.points.map((p) => p.day)])).toEqual([
      ['v1', ['2026-12-01']],
      ['v2', ['2026-12-02']],
    ]);
    expect(series[1]?.points[0]).toMatchObject({ n: 5, invalidRate: 1, okRate: 0 });
    expect(series[0]?.control).toBeUndefined();
  });

  test('adds a control chart per group when asked, from the baseline rows', () => {
    const series = buildSeries(rows, [], 'validation', { from: '2026-12-01', withControl: true });
    expect(series[0]?.control?.metric).toBe('failure_rate');
    expect(series[0]?.control?.points.map((p) => p.day)).toEqual(['2026-12-01']);
  });
});

describe('control limits and alarms', () => {
  const baseline = Array.from({ length: 14 }, (_, index) =>
    row({ day: `2026-11-${String(index + 1).padStart(2, '0')}`, calls: 100, errors: 10 }),
  );
  const rows = [...baseline, row({ day: '2026-11-15', calls: 100, errors: 40 })];

  test('flags the day over the UCL', () => {
    const control = controlLimits(rows, 'call', '2026-11-15');
    expect(control.pBar).toBe(0.1);
    expect(control.points).toEqual([{ day: '2026-11-15', n: 100, p: 0.4, ucl: 0.19, alarm: true }]);
    expect([...alarmDays(rows, 'call', '2026-11-15')]).toEqual(['2026-11-15']);
  });
});

describe('mixed baselines at the start of validation events', () => {
  // Ledger-only days before the deploy: 10 percent errors. From 12-15 on the
  // operation also has validation events, and 20 of 100 outputs are invalid.
  const ledgerDays = Array.from({ length: 14 }, (_, index) =>
    row({ day: `2026-12-${String(index + 1).padStart(2, '0')}`, calls: 100, errors: 10 }),
  );
  const validated = (day: string, invalid: number) =>
    row({ day, calls: 100, errors: 10, validations: 100, validationInvalid: invalid });

  test('days before the first validation day are not part of the chart', () => {
    const rows = [...ledgerDays, validated('2026-12-15', 20)];
    expect(dayCountsOf(rows, 'validation').map((count) => count.day)).toEqual(['2026-12-15']);
    // The call basis never had validation events to wait for: every day stays.
    expect(dayCountsOf(rows, 'call')).toHaveLength(15);
  });

  test('the first validated day does not alarm against a ledger-only baseline', () => {
    const rows = [...ledgerDays, validated('2026-12-15', 20)];
    expect(controlLimits(rows, 'validation', '2026-12-15').points[0]).toMatchObject({
      alarm: false,
      ucl: 1,
    });
    expect(alarmDays(rows, 'validation', '2026-12-15').size).toBe(0);
  });

  test('the baseline is homogeneous once enough validated days exist', () => {
    const rows = [
      ...ledgerDays,
      validated('2026-12-15', 20),
      validated('2026-12-16', 20),
      validated('2026-12-17', 20),
      validated('2026-12-18', 20),
    ];
    // 20 percent is the new normal: no alarm, and the centre line is 0.3.
    const control = controlLimits(rows, 'validation', '2026-12-18');
    expect(control.points[0]?.alarm).toBe(false);
    expect(control.pBar).toBeCloseTo(0.3, 5);
    // A real burst on top of the homogeneous baseline does alarm.
    const burst = [...rows, validated('2026-12-19', 80)];
    expect([...alarmDays(burst, 'validation', '2026-12-19')]).toEqual(['2026-12-19']);
  });
});
