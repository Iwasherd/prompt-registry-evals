import { type DayCount, addDays, failureControlChart } from './control-chart';
import { type MeanEstimate, type ScoreSample, clusteredMean } from './stats-math';

/** Windows the stats API accepts; every query is bounded by the longest one. */
export const STATS_WINDOWS = { '7d': 7, '30d': 30, '90d': 90 } as const;
export type StatsWindow = keyof typeof STATS_WINDOWS;
export type StatsGroupBy = 'none' | 'prompt_version' | 'model';

/**
 * One operation, one UTC day, one group (the whole operation, a prompt
 * version or a model), counted from the quality events of both stages: `call`
 * events (every model attempt) and `validation` events (domain checks).
 */
export interface DailyStatsRow {
  operation: string;
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  group: string;
  /** Call attempts. */
  calls: number;
  /** Call attempts that ended in an error or a timeout. */
  errors: number;
  /** Call attempts that were a retry (attempt above 1). */
  retries: number;
  /** Call events that know their attempt number: without them there is no retry rate. */
  withAttempt: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  /** Domain validations (quality events of stage `validation`). */
  validations: number;
  validationInvalid: number;
  validationRetries: number;
  /** Call attempts whose output was invalid (quality events of stage `call`). */
  callInvalid: number;
}

export interface ScoreRow {
  operation: string;
  day: string;
  group: string;
  value: number;
  /** The subject of the event (`job:<uuid>`); events about one subject are one cluster. */
  cluster: string;
}

export interface OperationRow {
  operation: string;
  calls: number;
  okRate: number;
  invalidRate: number;
  errorRate: number;
  retryRate: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  scoreMean: number | null;
  scoreCi95: [number, number] | null;
  alarm: boolean;
  liveVersion: string | null;
}

export interface SeriesPoint {
  day: string;
  n: number;
  okRate: number;
  invalidRate: number;
  retryRate: number | null;
  latencyP50Ms: number | null;
  scoreMean: number | null;
  scoreCi95: [number, number] | null;
}

export interface Series {
  group: string;
  points: SeriesPoint[];
  /** The failure p-chart of this group alone; set when the series is grouped. */
  control?: ControlLimits;
}

export interface CodeRow {
  code: string;
  stage: 'call' | 'validation';
  rate: number;
  previousRate: number;
}

export interface ControlLimits {
  metric: 'failure_rate';
  pBar: number;
  points: Array<{ day: string; n: number; p: number; ucl: number; alarm: boolean }>;
}

const ratio = (part: number, whole: number): number => (whole > 0 ? part / whole : 0);
const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const rate = (value: number): number => round(Math.min(Math.max(value, 0), 1), 4);

/**
 * Which stage tells whether the output was invalid: the domain validation
 * events when the operation has any (they are exact), else the call events.
 */
export type InvalidBasis = 'validation' | 'call';

export function invalidBasisOf(rows: readonly DailyStatsRow[]): InvalidBasis {
  return rows.some((row) => row.validations > 0) ? 'validation' : 'call';
}

interface Tally {
  calls: number;
  errors: number;
  retries: number;
  withAttempt: number;
  validations: number;
  validationInvalid: number;
  validationRetries: number;
  callInvalid: number;
}

function tallyOf(rows: readonly DailyStatsRow[]): Tally {
  const tally: Tally = {
    calls: 0,
    errors: 0,
    retries: 0,
    withAttempt: 0,
    validations: 0,
    validationInvalid: 0,
    validationRetries: 0,
    callInvalid: 0,
  };
  for (const row of rows) {
    for (const key of Object.keys(tally) as Array<keyof Tally>) tally[key] += row[key];
  }
  return tally;
}

/** Attempts the rates are counted over: the calls, else the validations. */
function attemptsOf(tally: Tally, basis: InvalidBasis): number {
  return tally.calls > 0 ? tally.calls : basis === 'validation' ? tally.validations : 0;
}

/**
 * A failed attempt is a call that errored or an output that was invalid. An
 * invalid output may also have been logged as an error by the call ledger, so
 * the sum is capped at the attempts instead of counted twice.
 */
function failuresOf(tally: Tally, basis: InvalidBasis): number {
  const invalid = basis === 'validation' ? tally.validationInvalid : tally.callInvalid;
  const errors = tally.calls > 0 ? tally.errors : 0;
  return Math.min(attemptsOf(tally, basis), errors + invalid);
}

function rates(tally: Tally, basis: InvalidBasis) {
  const n = attemptsOf(tally, basis);
  const invalidBase = basis === 'validation' ? tally.validations : n;
  const invalid = basis === 'validation' ? tally.validationInvalid : tally.callInvalid;
  const hasRetryInfo = tally.withAttempt > 0 || tally.validationRetries > 0;
  return {
    n,
    okRate: n > 0 ? rate(1 - failuresOf(tally, basis) / n) : 0,
    invalidRate: rate(ratio(invalid, invalidBase)),
    errorRate: rate(ratio(tally.calls > 0 ? tally.errors : 0, n)),
    retryRate: hasRetryInfo ? rate(ratio(tally.retries + tally.validationRetries, n)) : null,
  };
}

/**
 * The failure counts per day for the p-chart. With the `validation` basis a
 * day counts invalid outputs, which only exist from the first day an operation
 * has validation events; earlier days hold ledger errors alone, so mixing them
 * into the baseline would make the first validated day look like a burst. The
 * chart therefore starts at the first day with validation events (the days
 * before it are dropped), and the chart's minimum baseline days keep it quiet
 * until enough homogeneous days exist.
 */
export function dayCountsOf(rows: readonly DailyStatsRow[], basis: InvalidBasis): DayCount[] {
  const firstValidated =
    basis === 'validation'
      ? rows.reduce<string | null>(
          (first, row) =>
            row.validations > 0 && (first === null || row.day < first) ? row.day : first,
          null,
        )
      : null;
  const byDay = new Map<string, DailyStatsRow[]>();
  for (const row of rows) {
    if (firstValidated !== null && row.day < firstValidated) continue;
    byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);
  }
  return [...byDay].map(([day, group]) => {
    const tally = tallyOf(group);
    return { day, n: attemptsOf(tally, basis), failures: failuresOf(tally, basis) };
  });
}

function scoreOf(samples: readonly ScoreSample[]): {
  mean: number | null;
  ci95: [number, number] | null;
} {
  const estimate: MeanEstimate = clusteredMean(samples);
  return {
    mean: estimate.mean === null ? null : round(estimate.mean, 2),
    ci95: estimate.ci95
      ? [round(Math.max(estimate.ci95[0], 0), 2), round(Math.min(estimate.ci95[1], 100), 2)]
      : null,
  };
}

export interface WindowLatency {
  p50: number | null;
  p95: number | null;
}

/** The row of one operation over the window. `rows` are the days inside the window only. */
export function operationRow(input: {
  operation: string;
  rows: readonly DailyStatsRow[];
  scores: readonly ScoreRow[];
  latency: WindowLatency | undefined;
  alarm: boolean;
  liveVersion: string | null;
}): OperationRow {
  const basis = invalidBasisOf(input.rows);
  const tally = tallyOf(input.rows);
  const found = rates(tally, basis);
  const score = scoreOf(input.scores.map((s) => ({ value: s.value, cluster: s.cluster })));
  return {
    operation: input.operation,
    calls: found.n,
    okRate: found.okRate,
    invalidRate: found.invalidRate,
    errorRate: found.errorRate,
    retryRate: found.retryRate,
    latencyP50Ms: input.latency?.p50 == null ? null : Math.round(input.latency.p50),
    latencyP95Ms: input.latency?.p95 == null ? null : Math.round(input.latency.p95),
    scoreMean: score.mean,
    scoreCi95: score.ci95,
    alarm: input.alarm,
    liveVersion: input.liveVersion,
  };
}

/**
 * One series per group, a point per day that has data. `rows` may start before
 * `from` (the baseline days of the p-chart); only days from `from` on are
 * drawn. With `withControl` every group also gets its own p-chart.
 */
export function buildSeries(
  rows: readonly DailyStatsRow[],
  scores: readonly ScoreRow[],
  basis: InvalidBasis,
  options: { from: string; withControl: boolean },
): Series[] {
  const groups = new Map<string, DailyStatsRow[]>();
  for (const row of rows) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  return [...groups]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([group, groupRows]) => ({
      group,
      points: groupRows
        .filter((row) => row.day >= options.from && attemptsOf(tallyOf([row]), basis) > 0)
        .sort((a, b) => (a.day < b.day ? -1 : 1))
        .map((row) => {
          const found = rates(tallyOf([row]), basis);
          const day = scoreOf(
            scores
              .filter((s) => s.group === group && s.day === row.day)
              .map((s) => ({ value: s.value, cluster: s.cluster })),
          );
          return {
            day: row.day,
            n: found.n,
            okRate: found.okRate,
            invalidRate: found.invalidRate,
            retryRate: found.retryRate,
            latencyP50Ms: row.latencyP50Ms === null ? null : Math.round(row.latencyP50Ms),
            scoreMean: day.mean,
            scoreCi95: day.ci95,
          };
        }),
      ...(options.withControl ? { control: controlLimits(groupRows, basis, options.from) } : {}),
    }));
}

/** The failure p-chart of the whole operation (all groups pooled), from `from` on. */
export function controlLimits(
  rows: readonly DailyStatsRow[],
  basis: InvalidBasis,
  from: string,
): ControlLimits {
  const chart = failureControlChart(dayCountsOf(rows, basis), from);
  return {
    metric: 'failure_rate',
    pBar: round(chart.pBar, 4),
    points: chart.points.map((point) => ({
      day: point.day,
      n: point.n,
      p: round(point.p, 4),
      ucl: round(point.ucl, 4),
      alarm: point.alarm,
    })),
  };
}

/** Days with an alarm, whole operation, from `from` on. */
export function alarmDays(
  rows: readonly DailyStatsRow[],
  basis: InvalidBasis,
  from: string,
): Set<string> {
  const chart = failureControlChart(dayCountsOf(rows, basis), from);
  return new Set(chart.points.filter((point) => point.alarm).map((point) => point.day));
}

export { addDays };
