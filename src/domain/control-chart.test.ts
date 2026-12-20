import { describe, expect, test } from 'bun:test';
import {
  MIN_BASELINE_DAYS,
  MIN_BASELINE_N,
  MIN_DAY_N,
  P_BAR_FLOOR,
  addDays,
  failureControlChart,
} from './control-chart';

const START = '2026-12-01';

/** `days` days from START with n calls each and the failure counts given in order. */
function days(failures: number[], n = 100) {
  return failures.map((count, index) => ({ day: addDays(START, index), n, failures: count }));
}

describe('failureControlChart', () => {
  test('computes p-bar over the 14 days before and UCL = p-bar + 3 sigma', () => {
    const rows = days([...Array(14).fill(10), 10]);
    const chart = failureControlChart(rows, addDays(START, 14));
    const point = chart.points[0];
    expect(chart.pBar).toBeCloseTo(0.1, 10);
    expect(point?.p).toBe(0.1);
    expect(point?.ucl).toBeCloseTo(0.1 + 3 * Math.sqrt((0.1 * 0.9) / 100), 10);
    expect(point?.alarm).toBe(false);
  });

  test('alarms when p is above the UCL', () => {
    const rows = days([...Array(14).fill(10), 25]);
    const point = failureControlChart(rows, addDays(START, 14)).points[0];
    expect(point?.p).toBe(0.25);
    expect(point?.alarm).toBe(true);
  });

  test('the nearest value just under the UCL does not alarm', () => {
    // UCL = 0.1 + 3 * 0.03 = 0.19: 19 of 100 equals it and is not above it.
    const rows = days([...Array(14).fill(10), 19]);
    expect(failureControlChart(rows, addDays(START, 14)).points[0]?.alarm).toBe(false);
  });

  test('two days above p-bar + 2 sigma alarm on the second day, one day does not', () => {
    // 2 sigma line = 0.1 + 0.06 = 0.16; UCL = 0.19. 17 is above 2 sigma and below the UCL.
    const rows = days([...Array(14).fill(10), 17, 17]);
    const chart = failureControlChart(rows, addDays(START, 14));
    expect(chart.points.map((point) => point.alarm)).toEqual([false, true]);
  });

  test('two days apart with a calm day between do not count as consecutive', () => {
    const rows = days([...Array(14).fill(10), 17, 10, 17]);
    const chart = failureControlChart(rows, addDays(START, 14));
    expect(chart.points.map((point) => point.alarm)).toEqual([false, false, false]);
  });

  test('the first drawn day uses the day before the chart for the two day rule', () => {
    const rows = days([...Array(14).fill(10), 17, 17]);
    const chart = failureControlChart(rows, addDays(START, 15));
    expect(chart.points).toHaveLength(1);
    expect(chart.points[0]?.alarm).toBe(true);
  });

  test('a baseline with too few calls never alarms', () => {
    const rows = days([0, 0, 0, 90], 5);
    const chart = failureControlChart(rows, addDays(START, 3));
    expect(5 * 3).toBeLessThan(MIN_BASELINE_N);
    expect(chart.points[0]).toMatchObject({ p: 18, alarm: false, ucl: 1 });
  });

  test('a baseline of too few days never alarms even with enough calls', () => {
    const rows = days([5, 5, 90], 100);
    expect(MIN_BASELINE_DAYS).toBe(3);
    // Two baseline days of 100 calls pass MIN_BASELINE_N but not MIN_BASELINE_DAYS.
    expect(failureControlChart(rows, addDays(START, 2)).points[0]).toMatchObject({
      alarm: false,
      ucl: 1,
    });
    // With one more baseline day the same burst alarms.
    const enough = days([5, 5, 5, 90], 100);
    expect(failureControlChart(enough, addDays(START, 3)).points[0]?.alarm).toBe(true);
  });

  test('a day with too few calls never alarms', () => {
    const rows = [
      ...days(Array(14).fill(10)),
      { day: addDays(START, 14), n: MIN_DAY_N - 1, failures: MIN_DAY_N - 1 },
    ];
    expect(failureControlChart(rows, addDays(START, 14)).points[0]?.alarm).toBe(false);
  });

  test('a clean baseline is floored, so one failure among few calls is not an alarm', () => {
    const rows = days([...Array(14).fill(0), 1], 100);
    const point = failureControlChart(rows, addDays(START, 14)).points[0];
    expect(failureControlChart(rows, addDays(START, 14)).pBar).toBe(P_BAR_FLOOR);
    expect(point?.alarm).toBe(false);
    // The nearest counterexample: a burst of failures over a clean baseline does alarm.
    const burst = days([...Array(14).fill(0), 12], 100);
    expect(failureControlChart(burst, addDays(START, 14)).points[0]?.alarm).toBe(true);
  });

  test('skips days without calls', () => {
    const rows = [...days(Array(14).fill(10)), { day: addDays(START, 14), n: 0, failures: 0 }];
    expect(failureControlChart(rows, addDays(START, 14)).points).toEqual([]);
  });
});

describe('addDays', () => {
  test('crosses month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
