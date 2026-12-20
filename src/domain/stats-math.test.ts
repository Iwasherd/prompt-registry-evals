import { describe, expect, test } from 'bun:test';
import { clusteredMean, minFailuresForTail, percentile, wilsonInterval } from './stats-math';

describe('percentile', () => {
  test('interpolates like percentile_cont', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50], 0.95)).toBe(48);
    expect(percentile([5, 1, 3], 0)).toBe(1);
    expect(percentile([5, 1, 3], 1)).toBe(5);
    expect(percentile([7], 0.95)).toBe(7);
  });

  test('is null for no values and does not reorder the input', () => {
    expect(percentile([], 0.5)).toBeNull();
    const values = [3, 1, 2];
    percentile(values, 0.5);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe('clusteredMean', () => {
  test('is the plain mean with independent samples and a known interval', () => {
    const samples = [10, 20, 30, 40].map((value, index) => ({ value, cluster: `s${index}` }));
    const result = clusteredMean(samples);
    expect(result.mean).toBe(25);
    // G = 4, residuals -15 -5 5 15: sum of squares 500, SE = sqrt(4/3 * 500) / 4.
    const se = Math.sqrt((4 / 3) * 500) / 4;
    expect(result.ci95?.[0]).toBeCloseTo(25 - 1.96 * se, 6);
    expect(result.ci95?.[1]).toBeCloseTo(25 + 1.96 * se, 6);
  });

  test('samples of one subject are one cluster: the interval is wider than the naive one', () => {
    const independent = [80, 80, 60, 60].map((value, index) => ({ value, cluster: `s${index}` }));
    const clustered = [80, 80, 60, 60].map((value, index) => ({
      value,
      cluster: index < 2 ? 'a' : 'b',
    }));
    const width = (r: ReturnType<typeof clusteredMean>) => (r.ci95 ? r.ci95[1] - r.ci95[0] : 0);
    expect(width(clusteredMean(clustered))).toBeGreaterThan(width(clusteredMean(independent)));
  });

  test('has no interval with fewer than 2 clusters, and none for no samples', () => {
    expect(
      clusteredMean([
        { value: 50, cluster: 'a' },
        { value: 70, cluster: 'a' },
      ]).ci95,
    ).toBeNull();
    expect(clusteredMean([])).toEqual({ n: 0, mean: null, ci95: null });
  });

  test('a constant score has a zero width interval', () => {
    const result = clusteredMean([
      { value: 90, cluster: 'a' },
      { value: 90, cluster: 'b' },
      { value: 90, cluster: 'c' },
    ]);
    expect(result.ci95).toEqual([90, 90]);
  });
});

describe('minFailuresForTail', () => {
  test('matches the exact binomial tail for a tiny rate', () => {
    // P(X >= 2 | 10, 0.01) = 0.00427 (> 0.00135), P(X >= 3 | 10, 0.01) = 0.000113.
    expect(minFailuresForTail(10, 0.01, 0.00135)).toBe(3);
    // P(X >= 2) = 0.00427 <= 0.02275 but P(X >= 1) = 0.0956 is not.
    expect(minFailuresForTail(10, 0.01, 0.02275)).toBe(2);
  });

  test('is n + 1 when no count is unlikely enough, and handles the extremes', () => {
    expect(minFailuresForTail(1, 0.5, 0.00135)).toBe(2);
    expect(minFailuresForTail(10, 1, 0.5)).toBe(11);
    expect(minFailuresForTail(0, 0.1, 0.5)).toBe(1);
  });

  test('approaches the normal limit for a large sample', () => {
    // 10 % over 1000 calls: mean 100, sd 9.49; 3 sigma is about 128.5, the exact count is a little higher.
    const k = minFailuresForTail(1000, 0.1, 0.00135);
    expect(k).toBeGreaterThanOrEqual(129);
    expect(k).toBeLessThanOrEqual(133);
  });
});

describe('wilsonInterval', () => {
  test('is null without trials and stays inside 0..1', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    const all = wilsonInterval(10, 10) as [number, number];
    expect(all[1]).toBe(1);
    expect(all[0]).toBeCloseTo(0.722, 2);
    const none = wilsonInterval(0, 10) as [number, number];
    expect(none[0]).toBe(0);
    expect(none[1]).toBeCloseTo(0.278, 2);
  });

  test('narrows as the sample grows', () => {
    const small = wilsonInterval(19, 20) as [number, number];
    const large = wilsonInterval(190, 200) as [number, number];
    expect(large[1] - large[0]).toBeLessThan(small[1] - small[0]);
  });
});
