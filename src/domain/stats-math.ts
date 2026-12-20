/** Linear-interpolation percentile (same rule as SQL `percentile_cont`); null for no values. */
export function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(Math.max(fraction, 0), 1) * (sorted.length - 1);
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const lower = sorted[low] as number;
  const upper = sorted[high] as number;
  return lower + (upper - lower) * (position - low);
}

export interface ScoreSample {
  value: number;
  /** Samples of one subject (a plan run, a reply) move together: they are one cluster. */
  cluster: string;
}

export interface MeanEstimate {
  n: number;
  mean: number | null;
  /** mean +- 1.96 * SE, SE clustered by subject; null with fewer than 2 clusters. */
  ci95: [number, number] | null;
}

const Z_95 = 1.96;

/**
 * Mean with a cluster-robust standard error:
 * SE = sqrt( G/(G-1) * sum_g (sum_{i in g} (y_i - mean))^2 ) / N
 * for G clusters and N samples. Several events about one subject (the attempts
 * of one plan run) are not independent, so they must not shrink the interval.
 */
export function clusteredMean(samples: readonly ScoreSample[]): MeanEstimate {
  const n = samples.length;
  if (n === 0) return { n, mean: null, ci95: null };
  const mean = samples.reduce((sum, sample) => sum + sample.value, 0) / n;
  const residuals = new Map<string, number>();
  for (const sample of samples) {
    residuals.set(sample.cluster, (residuals.get(sample.cluster) ?? 0) + (sample.value - mean));
  }
  const clusters = residuals.size;
  if (clusters < 2) return { n, mean, ci95: null };
  let squares = 0;
  for (const total of residuals.values()) squares += total * total;
  const se = Math.sqrt((clusters / (clusters - 1)) * squares) / n;
  return { n, mean, ci95: [mean - Z_95 * se, mean + Z_95 * se] };
}
