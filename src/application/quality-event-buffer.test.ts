import { describe, expect, test } from 'bun:test';
import type { StoredQualityEvent } from '../domain/quality-event';
import {
  type QualityEventDropReason,
  createBufferedQualityEventSink,
} from './quality-event-buffer';

function setup(options: { capacity?: number; batchSize?: number; failWrites?: boolean } = {}) {
  const batches: StoredQualityEvent[][] = [];
  const drops: Array<[QualityEventDropReason, number]> = [];
  const timers: Array<{ ms: number; task: () => void; stopped: boolean }> = [];
  let writes = 0;
  const sink = createBufferedQualityEventSink({
    writer: {
      async write(batch) {
        writes += 1;
        if (options.failWrites) throw new Error('db down');
        batches.push([...batch]);
      },
    },
    clock: { now: () => new Date('2026-12-20T10:00:00Z') },
    onDrop: (reason, count) => drops.push([reason, count]),
    warn: () => {},
    every(ms, task) {
      const timer = { ms, task, stopped: false };
      timers.push(timer);
      return {
        stop() {
          timer.stopped = true;
        },
      };
    },
    capacity: options.capacity,
    batchSize: options.batchSize,
  });
  return { sink, batches, drops, timers, writes: () => writes };
}

const event = (n = 0) => ({
  operation: 'summarize_ticket',
  stage: 'validation' as const,
  outcome: 'ok' as const,
  codes: [`c${n}`],
});

describe('buffered quality event sink', () => {
  test('buffers without writing until the timer fires, every 2 seconds', async () => {
    const { sink, batches, timers } = setup();
    sink.record(event());
    sink.record(event(1));
    expect(sink.size()).toBe(2);
    expect(batches).toHaveLength(0);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(2000);
    timers[0]?.task();
    await sink.flush();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    expect(batches[0]?.[0]?.at.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(sink.size()).toBe(0);
  });

  test('starts one timer, however many events', () => {
    const { sink, timers } = setup();
    for (let i = 0; i < 5; i += 1) sink.record(event(i));
    expect(timers).toHaveLength(1);
  });

  test('writes in batches of the batch size', async () => {
    const { sink, batches } = setup({ batchSize: 3 });
    for (let i = 0; i < 7; i += 1) sink.record(event(i));
    await sink.flush();
    expect(batches.map((batch) => batch.length)).toEqual([3, 3, 1]);
  });

  test('drops and counts an event when the buffer of 1000 is full', () => {
    const { sink, drops } = setup();
    for (let i = 0; i < 1003; i += 1) sink.record(event(i));
    expect(sink.size()).toBe(1000);
    expect(drops).toEqual([
      ['overflow', 1],
      ['overflow', 1],
      ['overflow', 1],
    ]);
  });

  test('drops an event that cannot be stored', () => {
    const { sink, drops } = setup();
    sink.record({ operation: '', stage: 'validation', outcome: 'ok' });
    expect(sink.size()).toBe(0);
    expect(drops).toEqual([['invalid', 1]]);
  });

  test('a failed write drops the batch, counts it and never throws', async () => {
    const { sink, drops } = setup({ failWrites: true });
    sink.record(event());
    sink.record(event(1));
    await sink.flush();
    expect(drops).toEqual([['write_failed', 2]]);
    expect(sink.size()).toBe(0);
  });

  test('close flushes what is left, stops the timer and ignores later events', async () => {
    const { sink, batches, timers } = setup();
    sink.record(event());
    await sink.close();
    expect(batches).toHaveLength(1);
    expect(timers[0]?.stopped).toBe(true);
    sink.record(event(1));
    expect(sink.size()).toBe(0);
  });

  test('record never throws, even when the metric or the clock does', () => {
    const sink = createBufferedQualityEventSink({
      writer: { write: async () => {} },
      clock: {
        now: () => {
          throw new Error('clock');
        },
      },
      onDrop: () => {
        throw new Error('metric');
      },
      warn: () => {},
      every: () => ({ stop() {} }),
    });
    expect(() => sink.record(event())).not.toThrow();
    expect(() => sink.record({ operation: '', stage: 'call', outcome: 'ok' })).not.toThrow();
  });
});
