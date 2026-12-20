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
  /** Samples of one subject (a job run, a reply) move together: they are one cluster. */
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
 * of one job run) are not independent, so they must not shrink the interval.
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

/**
 * The smallest failure count `k` (0..n+1) whose upper tail `P(X >= k)` is at
 * most `alpha` for `X ~ Binomial(n, p)`; `n + 1` when even `k = n` is likelier
 * than `alpha`. So "k or more failures out of n" is unlikely under rate `p`
 * exactly when the count reaches this value. Exact, summed in log space from the
 * far tail down, so it holds for the small `n` where a normal limit does not.
 */
export function minFailuresForTail(n: number, p: number, alpha: number): number {
  if (n <= 0) return 1;
  if (p >= 1) return n + 1;
  if (p <= 0) return 1;
  const logFactorial: number[] = [0];
  for (let i = 1; i <= n; i += 1) logFactorial.push((logFactorial[i - 1] as number) + Math.log(i));
  const logP = Math.log(p);
  const logQ = Math.log1p(-p);
  let tail = 0;
  for (let k = n; k >= 0; k -= 1) {
    const logPmf =
      (logFactorial[n] as number) -
      (logFactorial[k] as number) -
      (logFactorial[n - k] as number) +
      k * logP +
      (n - k) * logQ;
    tail += Math.exp(logPmf);
    if (tail > alpha) return k + 1;
  }
  return 0;
}

/** Wilson score interval for `successes` out of `n` (95 % by default); null for `n = 0`. */
export function wilsonInterval(successes: number, n: number, z = Z_95): [number, number] | null {
  if (n <= 0) return null;
  const phat = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (phat + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((phat * (1 - phat)) / n + z2 / (4 * n * n))) / denominator;
  return [Math.max(centre - half, 0), Math.min(centre + half, 1)];
}
