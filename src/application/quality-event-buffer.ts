import type { QualityEvent, StoredQualityEvent } from '../domain/quality-event';
import { normalizeQualityEvent } from '../domain/quality-event-validation';
import { type BatchDropReason, createBatchBuffer, intervalScheduler } from './batch-buffer';
import type { Clock, QualityEventWriter } from './ports';

/**
 * Port for recording quality events. Implementations must never throw into
 * the caller and never block the model call (buffer + batch insert).
 */
export interface QualityEventSink {
  record(event: QualityEvent): void;
}

export const noopQualityEventSink: QualityEventSink = { record() {} };

export type QualityEventDropReason = BatchDropReason | 'invalid';

export interface QualityEventBufferDeps {
  writer: QualityEventWriter;
  clock: Clock;
  /** Counted drops, e.g. a metrics counter. Must not throw. */
  onDrop?(reason: QualityEventDropReason, count: number): void;
  warn?(message: string, data?: Record<string, unknown>): void;
  every?(ms: number, task: () => void): { stop(): void };
  capacity?: number;
  batchSize?: number;
  flushIntervalMs?: number;
}

export interface BufferedQualityEventSink extends QualityEventSink {
  flush(): Promise<void>;
  close(): Promise<void>;
  /** Events waiting for the next flush. */
  size(): number;
}

export const QUALITY_BUFFER_CAPACITY = 1000;
export const QUALITY_BATCH_SIZE = 250;
export const QUALITY_FLUSH_INTERVAL_MS = 2000;

/**
 * The quality event sink: normalizes each event (bounded fields, identifier-shaped
 * codes, no free text), stamps it with the time it happened, and buffers it for
 * a batched write every 2 seconds and on shutdown.
 */
export function createBufferedQualityEventSink(
  deps: QualityEventBufferDeps,
): BufferedQualityEventSink {
  const onDrop = deps.onDrop ?? (() => {});
  const buffer = createBatchBuffer<StoredQualityEvent>({
    write: (batch) => deps.writer.write(batch),
    onDrop,
    warn: deps.warn ?? (() => {}),
    every: deps.every ?? intervalScheduler,
    capacity: deps.capacity ?? QUALITY_BUFFER_CAPACITY,
    batchSize: deps.batchSize ?? QUALITY_BATCH_SIZE,
    flushIntervalMs: deps.flushIntervalMs ?? QUALITY_FLUSH_INTERVAL_MS,
  });
  return {
    record(event) {
      try {
        const normalized = normalizeQualityEvent(event);
        if (!normalized) return onDrop('invalid', 1);
        buffer.push({ event: normalized, at: deps.clock.now() });
      } catch {
        // Never throws into the caller.
      }
    },
    flush: buffer.flush,
    close: buffer.close,
    size: buffer.size,
  };
}
