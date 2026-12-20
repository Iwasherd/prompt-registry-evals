import { describe, expect, test } from 'bun:test';
import { type BatchBuffer, createBatchBuffer } from './batch-buffer';

function make(options: { capacity?: number; batchSize?: number; failWith?: Error } = {}) {
  const written: number[][] = [];
  const drops: Array<[string, number]> = [];
  const timers: Array<() => void> = [];
  let stopped = 0;
  const buffer: BatchBuffer<number> = createBatchBuffer<number>({
    write: async (batch) => {
      if (options.failWith) throw options.failWith;
      written.push([...batch]);
    },
    onDrop: (reason, count) => drops.push([reason, count]),
    warn: () => {},
    every: (_ms, task) => {
      timers.push(task);
      return {
        stop: () => {
          stopped += 1;
        },
      };
    },
    capacity: options.capacity ?? 10,
    batchSize: options.batchSize ?? 4,
    flushIntervalMs: 1000,
  });
  return { buffer, written, drops, timers, stopped: () => stopped };
}

describe('batch buffer', () => {
  test('writes in batches and starts one timer', async () => {
    const { buffer, written, timers } = make();
    for (let i = 0; i < 9; i += 1) buffer.push(i);
    expect(timers).toHaveLength(1);
    await buffer.flush();
    expect(written).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8]]);
    expect(buffer.size()).toBe(0);
  });

  test('drops what does not fit and counts it', () => {
    const { buffer, drops } = make({ capacity: 3 });
    expect([1, 2, 3, 4, 5].map((i) => buffer.push(i))).toEqual([true, true, true, false, false]);
    expect(drops).toEqual([
      ['overflow', 1],
      ['overflow', 1],
    ]);
  });

  test('a failing write drops that batch only, and never throws', async () => {
    const { buffer, drops } = make({ failWith: new Error('db down'), batchSize: 2 });
    for (let i = 0; i < 5; i += 1) buffer.push(i);
    await buffer.flush();
    expect(drops).toEqual([
      ['write_failed', 2],
      ['write_failed', 2],
      ['write_failed', 1],
    ]);
  });

  test('close stops the timer, writes the rest and refuses new items', async () => {
    const { buffer, written, stopped } = make();
    buffer.push(1);
    buffer.push(2);
    await buffer.close();
    expect(written).toEqual([[1, 2]]);
    expect(stopped()).toBe(1);
    expect(buffer.push(3)).toBe(false);
  });

  test('a throwing metric hook never reaches the caller', () => {
    const buffer = createBatchBuffer<number>({
      write: async () => {},
      onDrop: () => {
        throw new Error('metric broke');
      },
      warn: () => {},
      every: () => ({ stop() {} }),
      capacity: 1,
      batchSize: 1,
      flushIntervalMs: 10,
    });
    buffer.push(1);
    expect(() => buffer.push(2)).not.toThrow();
  });
});
