/**
 * A bounded in-memory buffer flushed in batches. The building block of the
 * quality event sink and the eval sample recorder: `push` never throws and never
 * waits for the store; what does not fit, or whose batch failed to write, is
 * dropped and counted instead of slowing the model call path down.
 */
export type BatchDropReason = 'overflow' | 'write_failed';

export interface BatchBufferDeps<T> {
  /** Writes one batch. May throw: the batch is then dropped and counted. */
  write(batch: readonly T[]): Promise<void>;
  /** Counted drops, e.g. a metrics counter. Must not throw (a throw is swallowed). */
  onDrop(reason: BatchDropReason, count: number): void;
  /** A warning for the logs; a throw is swallowed. */
  warn(message: string, data?: Record<string, unknown>): void;
  /** Schedules the periodic flush; started on the first item. */
  every(ms: number, task: () => void): { stop(): void };
  capacity: number;
  batchSize: number;
  flushIntervalMs: number;
}

export interface BatchBuffer<T> {
  /** False when the item was not accepted (closed or full). */
  push(item: T): boolean;
  /** Writes what is buffered now, batch by batch; resolves when it is done. */
  flush(): Promise<void>;
  /** Stops the timer and writes everything that is left (shutdown). */
  close(): Promise<void>;
  size(): number;
}

export function createBatchBuffer<T>(deps: BatchBufferDeps<T>): BatchBuffer<T> {
  const queue: T[] = [];
  let timer: { stop(): void } | null = null;
  let flushing: Promise<void> | null = null;
  let closed = false;

  function safely(action: () => void) {
    try {
      action();
    } catch {
      // A broken metric or logger must not reach the caller.
    }
  }

  async function writeBatch(): Promise<void> {
    const batch = queue.splice(0, deps.batchSize);
    if (batch.length === 0) return;
    try {
      await deps.write(batch);
    } catch (error) {
      safely(() => deps.onDrop('write_failed', batch.length));
      safely(() =>
        deps.warn('A batch was not written', {
          count: batch.length,
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
  }

  /** Batches until the buffer is empty, at most one buffer's worth per flush. */
  async function drain(): Promise<void> {
    const passes = Math.ceil(deps.capacity / deps.batchSize) + 1;
    for (let pass = 0; pass < passes && queue.length > 0; pass += 1) await writeBatch();
  }

  function flush(): Promise<void> {
    // One flush at a time: a slow insert is not overtaken by the next tick.
    if (flushing) return flushing;
    flushing = drain().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  return {
    push(item) {
      if (closed) return false;
      if (queue.length >= deps.capacity) {
        safely(() => deps.onDrop('overflow', 1));
        return false;
      }
      queue.push(item);
      try {
        timer ??= deps.every(deps.flushIntervalMs, () => void flush());
      } catch {
        // Without a timer the buffer still flushes on demand and on close.
      }
      return true;
    },
    flush,
    async close() {
      closed = true;
      timer?.stop();
      timer = null;
      // Bounded: each pass removes a batch or fails and drops it.
      while (queue.length > 0 || flushing) await flush();
    },
    size: () => queue.length,
  };
}

/** `setInterval` that does not keep the process alive. */
export function intervalScheduler(ms: number, task: () => void): { stop(): void } {
  const handle = setInterval(task, ms);
  handle.unref?.();
  return { stop: () => clearInterval(handle) };
}
