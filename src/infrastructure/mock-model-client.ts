import type {
  EvalJobQueue,
  ModelAvailability,
  ModelClient,
  ModelRequest,
  ModelResult,
} from '../application/ports';

export type MockReply =
  | { kind: 'answer'; output: unknown; durationMs?: number; model?: string }
  | { kind: 'invalid_output'; code?: string; durationMs?: number }
  | { kind: 'error'; code?: string; durationMs?: number }
  | { kind: 'unavailable'; code?: string };

export interface MockModelOptions {
  /** Decides the reply from the request (prompt text, input, arm...). Default: echoes a JSON object. */
  respond?: (request: ModelRequest, callNo: number) => MockReply | Promise<MockReply>;
  availability?: ModelAvailability;
  /** Latency reported for replies that do not set their own. */
  durationMs?: number;
}

export interface MockModelClient extends ModelClient {
  /** Every request, in order. */
  readonly calls: ModelRequest[];
  setAvailability(next: ModelAvailability): void;
}

/**
 * A deterministic `ModelClient` for tests and demos: no network, the reply is a
 * function of the request, so a test can make "the candidate prompt" better or
 * worse than "the baseline prompt" by looking at `request.prompt.text`.
 */
export function createMockModelClient(options: MockModelOptions = {}): MockModelClient {
  const calls: ModelRequest[] = [];
  let availability: ModelAvailability = options.availability ?? { ready: true };
  const respond: NonNullable<MockModelOptions['respond']> =
    options.respond ?? (() => ({ kind: 'answer', output: { ok: true } }));
  const defaultDuration = options.durationMs ?? 5;
  return {
    calls,
    setAvailability(next) {
      availability = next;
    },
    async availability() {
      return availability;
    },
    async call(request): Promise<ModelResult> {
      calls.push(request);
      const reply = await respond(request, calls.length);
      const durationMs = ('durationMs' in reply ? reply.durationMs : undefined) ?? defaultDuration;
      switch (reply.kind) {
        case 'answer':
          return {
            kind: 'answer',
            output: reply.output,
            durationMs,
            model: reply.model ?? 'mock-1',
          };
        case 'invalid_output':
          return { kind: 'invalid_output', code: reply.code ?? 'invalid_json', durationMs };
        case 'error':
          return { kind: 'error', code: reply.code ?? 'provider_error', durationMs };
        case 'unavailable':
          return { kind: 'unavailable', code: reply.code ?? 'unavailable' };
      }
    },
  };
}

/**
 * An `EvalJobQueue` that holds job ids until `drain()` hands them to the
 * handler. Production would be a durable queue (BullMQ, SQS, pg-boss); the
 * runner only needs "run this id once, later".
 */
export function createDeferredQueue(): EvalJobQueue & {
  bind(handler: (runId: string) => Promise<unknown>): void;
  pending(): string[];
  drain(): Promise<void>;
} {
  const pending: string[] = [];
  let handler: ((runId: string) => Promise<unknown>) | null = null;
  return {
    async enqueue(runId) {
      pending.push(runId);
    },
    bind(next) {
      handler = next;
    },
    pending: () => [...pending],
    async drain() {
      while (pending.length > 0) {
        const id = pending.shift() as string;
        await handler?.(id);
      }
    },
  };
}
