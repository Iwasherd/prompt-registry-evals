import { describe, expect, test } from 'bun:test';
import {
  MIN_BASELINE_DAYS,
  MIN_BASELINE_N,
  MIN_DAY_N,
  NORMAL_APPROX_MIN_VARIANCE,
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

describe('failureControlChart on small samples', () => {
  const smallBaseline = (failures: number[], n: number) =>
    failures.map((count, index) => ({ day: addDays(START, index), n, failures: count }));

  test('2 failures in 10 calls over a clean 3 x 10 baseline do not alarm, 3 do', () => {
    // Floored p-bar 0.01: the plain UCL is 0.104, but 2/10 happens by chance about once in 230 days.
    const quiet = [...smallBaseline([0, 0, 0], 10), { day: addDays(START, 3), n: 10, failures: 2 }];
    const point = failureControlChart(quiet, addDays(START, 3)).points[0];
    expect(point).toMatchObject({ p: 0.2, alarm: false });
    // The drawn limit is the exact one, not the optimistic sigma limit.
    expect(point?.ucl).toBeCloseTo(0.2, 10);
    const burst = [...smallBaseline([0, 0, 0], 10), { day: addDays(START, 3), n: 10, failures: 3 }];
    expect(failureControlChart(burst, addDays(START, 3)).points[0]?.alarm).toBe(true);
  });

  test('rule 2 also needs an exactly unlikely count on both days', () => {
    // 1/10 is above the 2 sigma line (0.073) but is 9.6 % likely under p-bar 0.01.
    const oneEach = [
      ...smallBaseline([0, 0, 0], 10),
      { day: addDays(START, 3), n: 10, failures: 1 },
      { day: addDays(START, 4), n: 10, failures: 1 },
    ];
    expect(failureControlChart(oneEach, addDays(START, 3)).points.map((x) => x.alarm)).toEqual([
      false,
      false,
    ]);
    // 2/10 then 3/10: both are exactly unlikely (the baseline has absorbed day one, so day two needs 3).
    const twoEach = [
      ...smallBaseline([0, 0, 0], 10),
      { day: addDays(START, 3), n: 10, failures: 2 },
      { day: addDays(START, 4), n: 10, failures: 3 },
    ];
    expect(failureControlChart(twoEach, addDays(START, 3)).points.map((x) => x.alarm)).toEqual([
      false,
      true,
    ]);
  });

  test('a sustained step change on a quiet operation alarms on its second day and keeps alarming', () => {
    // 2/10 every day over a clean 3 x 10 baseline. Day one only crosses the 2 sigma line; day two
    // must be judged against the baseline from before day one, not one that already contains it.
    const rows = [
      ...smallBaseline([0, 0, 0], 10),
      ...[3, 4, 5, 6].map((index) => ({ day: addDays(START, index), n: 10, failures: 2 })),
    ];
    const chart = failureControlChart(rows, addDays(START, 3));
    expect(chart.points.map((x) => x.alarm)).toEqual([false, true, true, true]);
    expect(chart.points.map((x) => x.ucl)).toEqual([0.2, 0.2, 0.2, 0.2]);
    expect(chart.pBar).toBe(P_BAR_FLOOR);
  });

  test('a single 2/10 day does not alarm, and a calm day ends the run', () => {
    const single = [
      ...smallBaseline([0, 0, 0], 10),
      { day: addDays(START, 3), n: 10, failures: 2 },
    ];
    expect(failureControlChart(single, addDays(START, 3)).points.map((x) => x.alarm)).toEqual([
      false,
    ]);
    const gap = [
      ...smallBaseline([0, 0, 0], 10),
      { day: addDays(START, 3), n: 10, failures: 2 },
      { day: addDays(START, 4), n: 10, failures: 0 },
      { day: addDays(START, 5), n: 10, failures: 2 },
    ];
    expect(failureControlChart(gap, addDays(START, 3)).points.map((x) => x.alarm)).toEqual([
      false,
      false,
      false,
    ]);
  });

  test('10 of 10 failing over a clean small baseline alarms at once', () => {
    const rows = [...smallBaseline([0, 0, 0], 10), { day: addDays(START, 3), n: 10, failures: 10 }];
    expect(failureControlChart(rows, addDays(START, 3)).points[0]?.alarm).toBe(true);
  });

  test('a moderate sample is covered by the exact tail too', () => {
    // p-bar 0.05, n 100: variance 4.75 < 9. UCL by sigma is 0.05 + 3 * 0.0218 = 0.115, but
    // P(X >= 12) is 0.0045 under Binomial(100, 0.05); 14 is the first count with a tail <= 0.00135.
    const rows = (failures: number) => [
      ...smallBaseline([5, 5, 5, 5], 100),
      { day: addDays(START, 4), n: 100, failures },
    ];
    expect(failureControlChart(rows(12), addDays(START, 4)).points[0]?.alarm).toBe(false);
    expect(failureControlChart(rows(14), addDays(START, 4)).points[0]?.alarm).toBe(true);
  });

  test('a clearly large sample matches the plain sigma formula exactly', () => {
    // 1000 calls a day at p-bar 0.05: variance 47.5, far above the cutoff.
    const sigma = Math.sqrt((0.05 * 0.95) / 1000);
    expect(1000 * 0.05 * 0.95).toBeGreaterThan(NORMAL_APPROX_MIN_VARIANCE * 5);
    const at = (failures: number) =>
      failureControlChart(days([...Array(14).fill(50), failures], 1000), addDays(START, 14))
        .points[0];
    expect(at(50)?.ucl).toBe(Math.min(0.05 + 3 * sigma, 1));
    // UCL 0.0707: 70 of 1000 is under it, 71 is over it.
    expect(at(70)?.alarm).toBe(false);
    expect(at(71)?.alarm).toBe(true);
  });

  test('a large sample keeps the plain sigma limits', () => {
    expect(100 * 0.1 * 0.9).toBeGreaterThanOrEqual(NORMAL_APPROX_MIN_VARIANCE);
    // 20/100 over p-bar 0.1 is above the sigma UCL (0.19) even though the exact tail is about 0.2 %.
    const rows = days([...Array(14).fill(10), 20]);
    const point = failureControlChart(rows, addDays(START, 14)).points[0];
    expect(point?.ucl).toBeCloseTo(0.19, 10);
    expect(point?.alarm).toBe(true);
  });
});

describe('addDays', () => {
  test('crosses month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
