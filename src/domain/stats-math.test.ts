import { describe, expect, test } from 'bun:test';
import { clusteredMean, percentile } from './stats-math';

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
