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
  const above2Sigma = new Set<string>();
  let pBar = 0;
  for (const row of [...rows].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    if (row.n === 0) continue;
    const p = row.failures / row.n;
    const baseline = baselineOf(byDay, row.day);
    let point: ControlPoint = { day: row.day, n: row.n, p, ucl: 1, alarm: false };
    if (baseline && row.n >= MIN_DAY_N) {
      const sigma = Math.sqrt((baseline.pBar * (1 - baseline.pBar)) / row.n);
      const ucl = Math.min(baseline.pBar + 3 * sigma, 1);
      const high = p > baseline.pBar + 2 * sigma;
      if (high) above2Sigma.add(row.day);
      const alarm = p > ucl || (high && above2Sigma.has(addDays(row.day, -1)));
      point = { day: row.day, n: row.n, p, ucl, alarm };
      if (row.day >= from) pBar = baseline.pBar;
    }
    // Days before `from` only feed the baseline and the two-day rule.
    if (row.day >= from) points.push(point);
  }
  return { pBar, points };
}
