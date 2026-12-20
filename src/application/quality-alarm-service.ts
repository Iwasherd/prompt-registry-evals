import { BASELINE_DAYS, MIN_DAY_N, failureControlChart } from '../domain/control-chart';
import { addDays, dayCountsOf, invalidBasisOf } from '../domain/quality-stats';
import type {
  Clock,
  Logger,
  QualityAlarm,
  QualityAlarmNotifier,
  QualityStatsReader,
} from './ports';

const DAY_MS = 86_400_000;

export interface QualityAlarmServiceDeps {
  reader: QualityStatsReader;
  notifier: QualityAlarmNotifier;
  clock: Clock;
  logger: Pick<Logger, 'info' | 'error'>;
}

/**
 * The daily alarm check. It looks at yesterday, the last complete UTC day, and
 * reports an operation only when its failure rate alarmed yesterday and did not
 * the day before: a new alarm, so a long incident is one message, not one a day.
 * It keeps no state of its own.
 */
export function createQualityAlarmService(deps: QualityAlarmServiceDeps) {
  async function newAlarms(): Promise<QualityAlarm[]> {
    const today = new Date(`${deps.clock.now().toISOString().slice(0, 10)}T00:00:00.000Z`);
    const yesterday = addDays(today.toISOString().slice(0, 10), -1);
    const before = addDays(yesterday, -1);
    const since = new Date(today.getTime() - (BASELINE_DAYS + 3) * DAY_MS);
    const rows = await deps.reader.daily({ since, until: today, groupBy: 'none' });
    const grouped = new Map<string, typeof rows>();
    for (const row of rows)
      grouped.set(row.operation, [...(grouped.get(row.operation) ?? []), row]);
    const alarms: QualityAlarm[] = [];
    for (const [operation, operationRows] of grouped) {
      const counts = dayCountsOf(operationRows, invalidBasisOf(operationRows));
      const chart = failureControlChart(counts, before);
      const last = chart.points.find((point) => point.day === yesterday);
      const previous = chart.points.find((point) => point.day === before);
      if (!last?.alarm || previous?.alarm || last.n < MIN_DAY_N) continue;
      alarms.push({
        operation,
        day: yesterday,
        n: last.n,
        failureRate: last.p,
        ucl: last.ucl,
        baselineRate: chart.pBar,
      });
    }
    return alarms;
  }

  /**
   * Sends the new alarms; returns how many were sent. Without a notifier
   * nothing is sent. Every send is independent: a failed one is logged and the
   * rest still go out (a scheduled job does not retry).
   */
  async function run(): Promise<number> {
    const alarms = await newAlarms();
    if (alarms.length === 0) return 0;
    if (!deps.notifier.configured()) {
      deps.logger.info('Quality alarms found, no notifier is configured', {
        count: alarms.length,
      });
      return 0;
    }
    let sent = 0;
    for (const alarm of alarms) {
      try {
        await deps.notifier.send(alarm);
        sent += 1;
      } catch (error) {
        deps.logger.error('Quality alarm send failed', {
          operation: alarm.operation,
          day: alarm.day,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return sent;
  }

  return { newAlarms, run };
}

export type QualityAlarmService = ReturnType<typeof createQualityAlarmService>;
