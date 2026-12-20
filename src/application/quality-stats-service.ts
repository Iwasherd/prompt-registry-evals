import { BASELINE_DAYS } from '../domain/control-chart';
import {
  type CodeRow,
  type ControlLimits,
  type OperationRow,
  STATS_WINDOWS,
  type Series,
  type StatsGroupBy,
  type StatsWindow,
  addDays,
  alarmDays,
  buildSeries,
  controlLimits,
  invalidBasisOf,
  operationRow,
} from '../domain/quality-stats';
import type { Clock, CodeCount, QualityStatsReader, StageTotal } from './ports';

const DAY_MS = 86_400_000;
const CODE_ROWS_LIMIT = 50;

export interface QualityStatsServiceDeps {
  reader: QualityStatsReader;
  clock: Clock;
}

export interface Overview {
  window: StatsWindow;
  operations: OperationRow[];
}

export interface OperationSeries {
  operation: string;
  groupBy: StatsGroupBy;
  series: Series[];
  codes: CodeRow[];
  control: ControlLimits;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function startOfDay(date: Date): Date {
  return new Date(`${utcDay(date)}T00:00:00.000Z`);
}

/** `window` days ending today (UTC), with the 14 days before them for the p-chart baseline. */
function bounds(now: Date, window: StatsWindow) {
  const today = startOfDay(now);
  const since = new Date(today.getTime() - (STATS_WINDOWS[window] - 1) * DAY_MS);
  return {
    since,
    until: new Date(today.getTime() + DAY_MS),
    baselineSince: new Date(since.getTime() - BASELINE_DAYS * DAY_MS),
    today: utcDay(today),
  };
}

function byOperation<T extends { operation: string }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) grouped.set(row.operation, [...(grouped.get(row.operation) ?? []), row]);
  return grouped;
}

function codeRows(counts: readonly CodeCount[], totals: readonly StageTotal[]): CodeRow[] {
  const total = (stage: string, period: string) =>
    totals.find((row) => row.stage === stage && row.period === period)?.count ?? 0;
  const merged = new Map<string, CodeRow>();
  for (const row of counts) {
    const key = `${row.stage}:${row.code}`;
    const entry = merged.get(key) ?? {
      code: row.code,
      stage: row.stage,
      rate: 0,
      previousRate: 0,
    };
    const share = total(row.stage, row.period) > 0 ? row.count / total(row.stage, row.period) : 0;
    const value = Math.round(Math.min(share, 1) * 10_000) / 10_000;
    merged.set(key, {
      ...entry,
      ...(row.period === 'current' ? { rate: value } : { previousRate: value }),
    });
  }
  return [...merged.values()]
    .sort((a, b) => b.rate - a.rate || b.previousRate - a.previousRate)
    .slice(0, CODE_ROWS_LIMIT);
}

export function createQualityStatsService(deps: QualityStatsServiceDeps) {
  const { reader, clock } = deps;

  async function overview(window: StatsWindow): Promise<Overview> {
    const range = bounds(clock.now(), window);
    const [daily, scores, latency, versions] = await Promise.all([
      reader.daily({ since: range.baselineSince, until: range.until, groupBy: 'none' }),
      reader.scores({ since: range.since, until: range.until, groupBy: 'none' }),
      reader.windowLatency({ since: range.since, until: range.until }),
      reader.liveVersions({ since: new Date(range.until.getTime() - 7 * DAY_MS) }),
    ]);
    const firstDay = utcDay(range.since);
    const recent = new Set([range.today, addDays(range.today, -1)]);
    const scoresOf = byOperation(scores);
    const operations = [...byOperation(daily)]
      .map(([operation, rows]) => {
        const inWindow = rows.filter((row) => row.day >= firstDay);
        if (inWindow.length === 0) return null;
        const basis = invalidBasisOf(inWindow);
        const alarming = alarmDays(rows, basis, firstDay);
        return operationRow({
          operation,
          rows: inWindow,
          scores: scoresOf.get(operation) ?? [],
          latency: latency.find((row) => row.operation === operation),
          alarm: [...alarming].some((day) => recent.has(day)),
          liveVersion: versions.find((row) => row.operation === operation)?.version ?? null,
        });
      })
      .filter((row): row is OperationRow => row !== null)
      .sort((a, b) => b.calls - a.calls || (a.operation < b.operation ? -1 : 1));
    return { window, operations };
  }

  async function series(
    operation: string,
    window: StatsWindow,
    groupBy: StatsGroupBy,
  ): Promise<OperationSeries> {
    const range = bounds(clock.now(), window);
    const days = STATS_WINDOWS[window];
    const previousSince = new Date(range.since.getTime() - days * DAY_MS);
    const firstDay = utcDay(range.since);
    const [grouped, pooled, scores, codes] = await Promise.all([
      // Per group the p-chart needs the baseline days too.
      groupBy === 'none'
        ? null
        : reader.daily({ since: range.baselineSince, until: range.until, groupBy, operation }),
      // The whole-operation p-chart pools the groups.
      reader.daily({ since: range.baselineSince, until: range.until, groupBy: 'none', operation }),
      reader.scores({ since: range.since, until: range.until, groupBy, operation }),
      reader.codes({ operation, previousSince, since: range.since, until: range.until }),
    ]);
    const inWindow = pooled.filter((row) => row.day >= firstDay);
    const basis = invalidBasisOf(inWindow);
    return {
      operation,
      groupBy,
      series: buildSeries(grouped ?? pooled, scores, basis, {
        from: firstDay,
        withControl: groupBy !== 'none',
      }),
      codes: codeRows(codes.counts, codes.totals),
      control: controlLimits(pooled, basis, firstDay),
    };
  }

  return { overview, series };
}

export type QualityStatsService = ReturnType<typeof createQualityStatsService>;
