import type {
  ModelAvailability,
  ModelClient,
  ModelRequest,
  ModelResult,
} from '../application/ports';

export interface HttpModelClientOptions {
  /** Full URL of a chat-completions style endpoint (`POST`, JSON in, JSON out). */
  endpoint: string;
  /** Sent as `Authorization: Bearer <apiKey>`. Never logged and never put in an error code. */
  apiKey: string;
  /** Model name sent in the request body. */
  model: string;
  /** Per-call timeout; a call that exceeds it is an `error` with code `timeout`. */
  timeoutMs?: number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A `ModelClient` over plain `fetch` for any endpoint that speaks the common
 * chat-completions shape:
 *
 *   request  { model, messages: [{ role: 'system' | 'user', content }], temperature?, seed?,
 *              response_format?: { type: 'json_object' } }
 *   response { choices: [{ message: { content: string } }] }
 *
 * The prompt text is the system message and the input the user message.
 * Sampling controls from an eval request (`temperature`, `seed`) are forwarded
 * when set; a provider that ignores them is still recorded as asked, which the
 * run summary documents. Failure mapping, which the runner relies on:
 *
 * - network failure, timeout or a non-2xx status: `error` (it says nothing
 *   about the prompt, so the runner keeps it out of the pass rates);
 * - a 2xx answer that is not usable (not JSON for a structured call):
 *   `invalid_output` (it counts against the prompt).
 */
export function createHttpModelClient(options: HttpModelClientOptions): ModelClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async availability(): Promise<ModelAvailability> {
      return options.apiKey.trim().length > 0
        ? { ready: true }
        : { ready: false, reason: 'missing_api_key' };
    },

    async call(request: ModelRequest): Promise<ModelResult> {
      const started = Date.now();
      const elapsed = () => Date.now() - started;
      let response: Response;
      try {
        response = await doFetch(options.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.apiKey}`,
            'idempotency-key': request.requestKey,
          },
          body: JSON.stringify(bodyOf(options.model, request)),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        return {
          kind: 'error',
          code: timedOut ? 'timeout' : 'network_error',
          durationMs: elapsed(),
        };
      }
      if (!response.ok) {
        return { kind: 'error', code: `http_${response.status}`, durationMs: elapsed() };
      }
      let content: unknown;
      try {
        const payload = (await response.json()) as {
          choices?: Array<{ message?: { content?: unknown } }>;
        };
        content = payload.choices?.[0]?.message?.content;
      } catch {
        return { kind: 'error', code: 'bad_response', durationMs: elapsed() };
      }
      if (typeof content !== 'string') {
        return { kind: 'error', code: 'bad_response', durationMs: elapsed() };
      }
      if (request.mode.kind === 'text') {
        return { kind: 'answer', output: content, durationMs: elapsed(), model: options.model };
      }
      try {
        return {
          kind: 'answer',
          output: JSON.parse(content),
          durationMs: elapsed(),
          model: options.model,
        };
      } catch {
        return { kind: 'invalid_output', code: 'invalid_json', durationMs: elapsed() };
      }
    },
  };
}

function bodyOf(model: string, request: ModelRequest): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: 'system', content: request.prompt.text },
      { role: 'user', content: request.input },
    ],
    ...(request.sampling?.temperature != null ? { temperature: request.sampling.temperature } : {}),
    ...(request.sampling?.seed != null ? { seed: request.sampling.seed } : {}),
    ...(request.mode.kind === 'json' ? { response_format: { type: 'json_object' } } : {}),
  };
}
