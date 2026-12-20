import { describe, expect, test } from 'bun:test';
import { SUMMARIZE_TICKET } from '../examples/demo-prompts';
import {
  type QualityAlarm,
  type QualityEvent,
  createBufferedQualityEventSink,
  createCallObserver,
  createEvalSampleRecorder,
  createPromptExecutor,
  createQualityAlarmService,
  createQualityStatsService,
  validationRecorder,
} from '../src';
import { ADMIN, createHarness, validAnswers } from './harness';

const KEY = SUMMARIZE_TICKET;
const DAY_MS = 86_400_000;

/** `n` call events on a day, the first `failures` of them invalid. */
function callDay(day: string, n: number, failures: number, extra: Partial<QualityEvent> = {}) {
  return Array.from({ length: n }, (_, i) => ({
    at: new Date(`${day}T12:00:${String(i % 60).padStart(2, '0')}Z`),
    event: {
      operation: KEY,
      stage: 'call' as const,
      outcome: i < failures ? ('invalid_output' as const) : ('ok' as const),
      model: 'mock-1',
      attempt: 1,
      latencyMs: 100 + i,
      ...extra,
    },
  }));
}

function dayBefore(now: Date, back: number) {
  return new Date(now.getTime() - back * DAY_MS).toISOString().slice(0, 10);
}

describe('quality events -> stats -> control chart', () => {
  async function history(lastDayFailures: number) {
    const h = await createHarness();
    const now = new Date('2026-12-20T06:00:00Z');
    // 17 calm days (5 % invalid) and then yesterday.
    for (let back = 17; back >= 2; back -= 1) {
      await h.store.write(callDay(dayBefore(now, back), 100, 5));
    }
    await h.store.write(callDay(dayBefore(now, 1), 100, lastDayFailures));
    return { h, now };
  }

  test('an operation that jumps above its UCL alarms once, and is quiet on a calm day', async () => {
    const { h, now } = await history(30);
    const sent: QualityAlarm[] = [];
    const alarms = createQualityAlarmService({
      reader: h.store,
      notifier: { configured: () => true, send: async (a) => void sent.push(a) },
      clock: { now: () => now },
      logger: h.logger,
    });
    expect(await alarms.run()).toBe(1);
    expect(sent[0]).toMatchObject({ operation: KEY, day: '2026-12-19', n: 100, failureRate: 0.3 });
    expect(sent[0]?.baselineRate).toBeCloseTo(0.05, 5);
    // p-bar 0.05 over 100 calls is a small sample (variance 4.75): the limit is the exact binomial one,
    // 13/100, a little above the sigma limit 0.115.
    expect(sent[0]?.ucl).toBeCloseTo(0.13, 5);

    const calm = await history(6);
    const calmAlarms = createQualityAlarmService({
      reader: calm.h.store,
      notifier: { configured: () => true, send: async () => {} },
      clock: { now: () => calm.now },
      logger: calm.h.logger,
    });
    expect(await calmAlarms.newAlarms()).toEqual([]);
  });

  test('the overview marks the alarming operation and the series carries the p-chart', async () => {
    const { h, now } = await history(30);
    const stats = createQualityStatsService({ reader: h.store, clock: { now: () => now } });
    const overview = await stats.overview('7d');
    const row = overview.operations.find((o) => o.operation === KEY);
    expect(row).toMatchObject({ alarm: true, calls: 600 });
    const series = await stats.series(KEY, '30d', 'none');
    const last = series.control.points.at(-1);
    expect(last).toMatchObject({ day: '2026-12-19', alarm: true });
    expect(series.control.pBar).toBeCloseTo(0.05, 3);
    expect(series.codes).toEqual([]);
  });

  test('a baseline that is too short never alarms', async () => {
    const h = await createHarness();
    const now = new Date('2026-12-20T06:00:00Z');
    await h.store.write(callDay(dayBefore(now, 2), 100, 5));
    await h.store.write(callDay(dayBefore(now, 1), 100, 60));
    const alarms = createQualityAlarmService({
      reader: h.store,
      notifier: { configured: () => true, send: async () => {} },
      clock: { now: () => now },
      logger: h.logger,
    });
    expect(await alarms.newAlarms()).toEqual([]);
  });

  test('traffic is recorded per prompt version, eval calls are not traffic', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const sink = createBufferedQualityEventSink({
      writer: h.store,
      clock: h.clock,
      every: () => ({ stop() {} }),
    });
    const executor = createPromptExecutor({
      resolver: h.resolver,
      model: h.model,
      observe: createCallObserver(sink),
      clock: h.clock,
    });
    const code = h.catalog.codeText(KEY)?.text ?? '';
    const call = (subjectId: string) =>
      executor.execute({
        key: KEY,
        codeText: code,
        input: 'ticket',
        mode: { kind: 'json', schema: { type: 'object' } },
        subjectId,
        requestKey: `req-${subjectId}`,
      });
    for (let i = 0; i < 30; i += 1) await call(`s${i}`);

    // Promote a candidate to 50 %: from now on two prompt versions answer.
    const draft = await h.draft(KEY);
    await h.evaluate(KEY, draft.id);
    await h.registry.changeRollout(ADMIN, KEY, {
      candidateVersionId: draft.id,
      percent: 50,
      expectedVersion: 1,
      reason: 'canary',
    });
    h.model.calls.length = 0;
    for (let i = 0; i < 200; i += 1) await call(`t${i}`);
    await sink.close();

    const stats = createQualityStatsService({ reader: h.store, clock: h.clock });
    const series = await stats.series(KEY, '7d', 'prompt_version');
    const groups = series.series.map((s) => s.group);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatch(/^v1:[0-9a-f]{12}$/);
    expect(groups[1]).toMatch(/^v2:[0-9a-f]{12}$/);
    const totals = Object.fromEntries(series.series.map((s) => [s.group, s.points[0]?.n]));
    expect(Object.values(totals).reduce((a, b) => (a ?? 0) + (b ?? 0), 0)).toBe(230);

    const overview = await stats.overview('7d');
    expect(overview.operations.map((o) => o.operation)).toEqual([KEY]); // no eval_summarize_ticket
    expect(overview.operations[0]?.liveVersion).toMatch(/^v[12]:/);
  });

  test('validation events: ok / retry / fallback per attempt feed the invalid rate', async () => {
    const h = await createHarness();
    const sink = createBufferedQualityEventSink({
      writer: h.store,
      clock: h.clock,
      every: () => ({ stop() {} }),
    });
    const loop = (subjectRef: string, failingAttempts: number, attempts = 3) => {
      const record = validationRecorder(sink, { operation: KEY, subjectRef, attempts });
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const failing = attempt < failingAttempts;
        record(attempt, failing ? ['too_long'] : []);
        if (!failing) break;
      }
    };
    loop('job:1', 0);
    loop('job:2', 1);
    loop('job:3', 3);
    await sink.close();
    const stats = createQualityStatsService({ reader: h.store, clock: h.clock });
    const series = await stats.series(KEY, '7d', 'none');
    const point = series.series[0]?.points[0];
    // 1 + 2 + 3 = 6 validation events: 2 ok, 4 rejected (3 retry + 1 fallback).
    expect(point?.n).toBe(6);
    expect(point?.invalidRate).toBeCloseTo(4 / 6, 3);
    expect(series.codes[0]).toMatchObject({ code: 'too_long', stage: 'validation' });
    expect(series.codes[0]?.rate).toBeCloseTo(4 / 6, 3);
  });

  test('the sink never throws into the call path and drops what it cannot store', async () => {
    const drops: string[] = [];
    const sink = createBufferedQualityEventSink({
      writer: {
        async write() {
          throw new Error('db down');
        },
      },
      clock: { now: () => new Date() },
      every: () => ({ stop() {} }),
      onDrop: (reason, count) => drops.push(`${reason}:${count}`),
    });
    sink.record({ operation: '', stage: 'call', outcome: 'ok' });
    sink.record({ operation: 'x', stage: 'call', outcome: 'ok', codes: ['has spaces in it'] });
    await sink.close();
    expect(drops).toEqual(['invalid:1', 'write_failed:1']);
  });
});

describe('eval sample recorder', () => {
  test('keeps about 1 in 10 calls, validates, and trims the key to the newest N', async () => {
    const h = await createHarness();
    let draw = 0;
    const recorder = createEvalSampleRecorder({
      store: h.store,
      clock: h.clock,
      random: () => (draw++ % 10) / 10, // exactly one draw in ten is under 0.1
      every: () => ({ stop() {} }),
      keepPerKey: 5,
      batchSize: 4,
    });
    let kept = 0;
    for (let i = 0; i < 100; i += 1) {
      if (!recorder.shouldSample()) continue;
      kept += 1;
      h.clock.advance(1000);
      recorder.record({ promptKey: KEY, input: `ticket ${i}`, responseSchema: null });
    }
    recorder.record({ promptKey: KEY, input: '   ', responseSchema: null }); // invalid: dropped
    await recorder.close();
    expect(kept).toBe(10);
    const newest = await h.store.newest(KEY, 50);
    expect(newest.map((s) => s.input)).toEqual([
      'ticket 90',
      'ticket 80',
      'ticket 70',
      'ticket 60',
      'ticket 50',
    ]);
    expect(recorder.shouldSample()).toBe(false); // closed
  });
});
