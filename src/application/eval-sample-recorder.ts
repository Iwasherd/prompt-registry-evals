import { type EvalSample, checkEvalSample, isSelectedForSampling } from '../domain/eval-sample';
import { EVAL_SAMPLES_PER_KEY } from '../domain/eval-sample';
import { type BatchDropReason, createBatchBuffer, intervalScheduler } from './batch-buffer';
import type { Clock, EvalSampleStore } from './ports';

export type EvalSampleDropReason = BatchDropReason | 'invalid' | 'too_large';

export interface EvalSampleRecorderDeps {
  store: EvalSampleStore;
  clock: Clock;
  /** Random number in [0, 1); injected so tests are deterministic. */
  random: () => number;
  onDrop?(reason: EvalSampleDropReason, count: number): void;
  warn?(message: string, data?: Record<string, unknown>): void;
  every?(ms: number, task: () => void): { stop(): void };
  /** Share of calls kept; default 1 in 10. */
  rate?: number;
  keepPerKey?: number;
  capacity?: number;
  batchSize?: number;
  flushIntervalMs?: number;
}

export interface EvalSampleRecorder {
  /**
   * Step 1: the random draw for one call, asked before the sample is built, so
   * the calls that are forgotten cost one random number. Never throws.
   */
  shouldSample(): boolean;
  /** Step 2: takes a sample that passed the draw. Never throws, never waits for the store. */
  record(sample: EvalSample): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  size(): number;
}

/**
 * Keeps about 1 in 10 calls per key as an eval input. Selected samples are
 * checked (shape, size, storage-safe characters) and buffered; the store trims
 * each key to its newest samples, so the corpus stays small and fresh.
 */
export function createEvalSampleRecorder(deps: EvalSampleRecorderDeps): EvalSampleRecorder {
  const onDrop = deps.onDrop ?? (() => {});
  let closed = false;
  const buffer = createBatchBuffer<{ sample: EvalSample; at: Date }>({
    write: (batch) => deps.store.add(batch, deps.keepPerKey ?? EVAL_SAMPLES_PER_KEY),
    onDrop,
    warn: deps.warn ?? (() => {}),
    every: deps.every ?? intervalScheduler,
    capacity: deps.capacity ?? 100,
    batchSize: deps.batchSize ?? 20,
    flushIntervalMs: deps.flushIntervalMs ?? 5000,
  });
  return {
    shouldSample() {
      try {
        return !closed && isSelectedForSampling(deps.random, deps.rate);
      } catch {
        return false;
      }
    },
    record(sample) {
      try {
        const checked = checkEvalSample(sample);
        if (!checked.ok) return onDrop(checked.reason, 1);
        buffer.push({ sample, at: deps.clock.now() });
      } catch {
        // Never throws into the caller.
      }
    },
    flush: buffer.flush,
    async close() {
      closed = true;
      await buffer.close();
    },
    size: buffer.size,
  };
}
