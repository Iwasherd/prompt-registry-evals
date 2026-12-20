import { minFailuresForTail } from './stats-math';

/**
 * Failure p-chart and alarm rules. For every day d of a
 * group: p = failures / n, the centre line p-bar is the pooled failure rate of
 * the 14 days before d, sigma = sqrt(p-bar (1 - p-bar) / n_d).
 *
 * Alarm on a day when
 *   rule 1: p > UCL = p-bar + 3 sigma, or
 *   rule 2: p > p-bar + 2 sigma on this day and on the day before.
 * A day with fewer than MIN_DAY_N calls, or a baseline with fewer than
 * MIN_BASELINE_N calls on fewer than MIN_BASELINE_DAYS days, is drawn but
 * never alarms.
 *
 * The sigma limits assume a normal approximation of the daily failure count,
 * which is poor for a small sample against a small baseline rate (2 failures in
 * 10 calls over a clean baseline is 6 sigma on paper but happens by chance about
 * once in 230 such days). So when n * p-bar * (1 - p-bar) is below
 * NORMAL_APPROX_MIN_VARIANCE a day alarms only if its failure count is also
 * unlikely under the exact binomial law of the baseline rate: the upper tail
 * must be at most 0.135 % for rule 1 and 2.275 % for rule 2 (the one-sided
 * tails of 3 and 2 sigma). The check only ever raises a limit, and above that
 * variance the chart is the plain sigma rule, unchanged. Later days of a run
 * of consecutive small high days keep the baseline from before the run, so a
 * step change on a quiet operation still alarms on its second day.
 *
 * Known limits: the baseline keeps days that were themselves alarms (a long
 * incident lifts p-bar and mutes its own alarm), and daily counts are treated
 * as independent although events about one subject cluster (overdispersion),
 * so the limits are somewhat too tight for clustered traffic.
 */
export const BASELINE_DAYS = 14;
export const MIN_BASELINE_N = 30;
export const MIN_DAY_N = 10;
/**
 * Days a baseline needs: one busy day is not a baseline. This also covers the
 * start of validation events (see `dayCountsOf`): the first days after they
 * begin never alarm.
 */
export const MIN_BASELINE_DAYS = 3;
/** A baseline of zero failures would make one failed call an alarm. */
export const P_BAR_FLOOR = 0.01;
/** One-sided tail of 3 sigma (rule 1) and of 2 sigma (rule 2) under a normal law. */
export const TAIL_3_SIGMA = 0.00135;
export const TAIL_2_SIGMA = 0.02275;
/** Above this n * p-bar * (1 - p-bar) the normal approximation is trusted and no exact check is made. */
export const NORMAL_APPROX_MIN_VARIANCE = 9;

export interface DayCount {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  n: number;
  failures: number;
}

export interface ControlPoint {
  day: string;
  n: number;
  p: number;
  ucl: number;
  alarm: boolean;
}

export interface ControlChart {
  /** Centre line of the latest day that has calls; 0 when there is none. */
  pBar: number;
  points: ControlPoint[];
}

const DAY_MS = 86_400_000;

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: string, delta: number): string {
  return new Date(dayMs(day) + delta * DAY_MS).toISOString().slice(0, 10);
}

interface Baseline {
  pBar: number;
}

function baselineOf(byDay: ReadonlyMap<string, DayCount>, day: string): Baseline | null {
  let n = 0;
  let failures = 0;
  let days = 0;
  for (let back = 1; back <= BASELINE_DAYS; back += 1) {
    const row = byDay.get(addDays(day, -back));
    if (!row) continue;
    if (row.n === 0) continue;
    days += 1;
    n += row.n;
    failures += row.failures;
  }
  if (n < MIN_BASELINE_N || days < MIN_BASELINE_DAYS) return null;
  return { pBar: Math.min(Math.max(failures / n, P_BAR_FLOOR), 1) };
}

/**
 * The chart for the days of `rows` that are on or after `from` (the rows
 * before it only feed the baseline). `rows` hold at most one entry per day.
 */
export function failureControlChart(rows: readonly DayCount[], from: string): ControlChart {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const points: ControlPoint[] = [];
  // Days above the 2 sigma line, with the baseline each was judged against.
  const high2Sigma = new Map<string, Baseline>();
  let pBar = 0;
  for (const row of [...rows].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    if (row.n === 0) continue;
    const p = row.failures / row.n;
    const own = baselineOf(byDay, row.day);
    let point: ControlPoint = { day: row.day, n: row.n, p, ucl: 1, alarm: false };
    if (own && row.n >= MIN_DAY_N) {
      // A small-sample run of high days is judged against the baseline from before its first day:
      // the high days themselves must not raise the bar for the next one (a step change on a
      // quiet operation would otherwise lift its own limit out of reach).
      const carried = high2Sigma.get(addDays(row.day, -1));
      const baseline = carried && isSmallSample(row.n, carried.pBar) ? carried : own;
      const sigma = Math.sqrt((baseline.pBar * (1 - baseline.pBar)) / row.n);
      let ucl = Math.min(baseline.pBar + 3 * sigma, 1);
      let highLine = baseline.pBar + 2 * sigma;
      if (isSmallSample(row.n, baseline.pBar)) {
        // Small sample: lift both limits to the last count the exact binomial tail still allows.
        const above = (alpha: number) =>
          (minFailuresForTail(row.n, baseline.pBar, alpha) - 1) / row.n;
        ucl = Math.max(ucl, above(TAIL_3_SIGMA));
        highLine = Math.max(highLine, above(TAIL_2_SIGMA));
      }
      const high = p > highLine;
      if (high) high2Sigma.set(row.day, baseline);
      const alarm = p > ucl || (high && carried !== undefined);
      point = { day: row.day, n: row.n, p, ucl, alarm };
      if (row.day >= from) pBar = baseline.pBar;
    }
    // Days before `from` only feed the baseline and the two-day rule.
    if (row.day >= from) points.push(point);
  }
  return { pBar, points };
}

/** Whether a day of `n` calls against rate `pBar` is too small for the normal limits. */
function isSmallSample(n: number, pBar: number): boolean {
  return n * pBar * (1 - pBar) < NORMAL_APPROX_MIN_VARIANCE - 1e-9;
}
