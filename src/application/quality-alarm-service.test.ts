import { describe, expect, test } from 'bun:test';
import type { DailyStatsRow } from '../domain/quality-stats';
import type { QualityAlarm, QualityStatsReader } from './ports';
import { createQualityAlarmService } from './quality-alarm-service';

// "Today" is 2026-12-20, so yesterday is 12-19 and the day before is 12-18.
const NOW = new Date('2026-12-20T06:20:00Z');

function rows(operation: string, failuresByDay: Record<string, number>): DailyStatsRow[] {
  const result: DailyStatsRow[] = [];
  for (let back = 17; back >= 1; back -= 1) {
    const day = new Date(NOW.getTime() - back * 86_400_000).toISOString().slice(0, 10);
    result.push({
      operation,
      day,
      group: 'all',
      calls: 100,
      errors: failuresByDay[day] ?? 10,
      retries: 0,
      withAttempt: 0,
      latencyP50Ms: null,
      latencyP95Ms: null,
      validations: 0,
      validationInvalid: 0,
      validationRetries: 0,
      callInvalid: 0,
    });
  }
  return result;
}

function service(data: DailyStatsRow[], configured = true, failOn: readonly string[] = []) {
  const sent: QualityAlarm[] = [];
  const errors: string[] = [];
  const reader = { daily: async () => data } as unknown as QualityStatsReader;
  const alarms = createQualityAlarmService({
    reader,
    notifier: {
      configured: () => configured,
      send: async (alarm) => {
        if (failOn.includes(alarm.operation)) throw new Error('notifier down');
        sent.push(alarm);
      },
    },
    clock: { now: () => NOW },
    logger: { info() {}, error: (message) => void errors.push(message) },
  });
  return { alarms, sent, errors };
}

describe('quality alarm service', () => {
  test('reports an operation whose failure rate alarmed yesterday', async () => {
    const { alarms, sent } = service(rows('summarize_ticket', { '2026-12-19': 45 }));
    expect(await alarms.run()).toBe(1);
    expect(sent[0]).toMatchObject({
      operation: 'summarize_ticket',
      day: '2026-12-19',
      n: 100,
      failureRate: 0.45,
    });
  });

  test('stays quiet on a calm operation', async () => {
    const { alarms, sent } = service(rows('op', {}));
    expect(await alarms.run()).toBe(0);
    expect(sent).toEqual([]);
  });

  test('an alarm that already fired the day before is not new', async () => {
    const { alarms } = service(rows('op', { '2026-12-18': 45, '2026-12-19': 50 }));
    expect(await alarms.newAlarms()).toEqual([]);
  });

  test('only the last complete day counts, not a spike two days ago', async () => {
    const { alarms } = service(rows('op', { '2026-12-18': 45 }));
    expect(await alarms.newAlarms()).toEqual([]);
  });

  test('sends nothing without a configured notifier', async () => {
    const { alarms, sent } = service(rows('op', { '2026-12-19': 45 }), false);
    expect(await alarms.run()).toBe(0);
    expect(sent).toEqual([]);
  });

  test('a failed send does not stop the other alarms', async () => {
    const data = [...rows('op_a', { '2026-12-19': 45 }), ...rows('op_b', { '2026-12-19': 45 })];
    const { alarms, sent, errors } = service(data, true, ['op_a']);
    expect(await alarms.run()).toBe(1);
    expect(sent.map((alarm) => alarm.operation)).toEqual(['op_b']);
    expect(errors).toEqual(['Quality alarm send failed']);
  });

  test('does not alarm on the first day after validation events start', async () => {
    // Ledger errors were 10 percent; yesterday is the first day with validation
    // events and 45 of 100 outputs are invalid.
    const data = rows('op', {}).map((row) =>
      row.day === '2026-12-19'
        ? { ...row, errors: 10, validations: 100, validationInvalid: 45 }
        : row,
    );
    const { alarms } = service(data);
    expect(await alarms.newAlarms()).toEqual([]);
  });
});
