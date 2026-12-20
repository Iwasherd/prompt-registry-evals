import { describe, expect, test } from 'bun:test';
import type { ModelRequest } from '../application/ports';
import { createHttpModelClient } from './http-model-client';

const request = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  operation: 'eval_summarize',
  promptKey: 'summarize',
  prompt: {
    key: 'summarize',
    text: 'Summarize.',
    versionId: 'v1',
    versionNo: 1,
    sha12: 'aaaaaaaaaaaa',
    source: 'code',
    arm: 'stable',
  },
  input: 'hello',
  mode: { kind: 'json', schema: { type: 'object' } },
  requestKey: 'req-1',
  sampling: { temperature: 0, seed: 7 },
  ...overrides,
});

function clientWith(respond: (init: RequestInit) => Response | Promise<Response>, apiKey = 'k') {
  const seen: RequestInit[] = [];
  const client = createHttpModelClient({
    endpoint: 'https://models.example.com/v1/chat',
    apiKey,
    model: 'm-1',
    fetch: (async (_url: unknown, init: RequestInit) => {
      seen.push(init);
      return respond(init);
    }) as unknown as typeof fetch,
  });
  return { client, seen };
}

const completion = (content: unknown) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe('createHttpModelClient', () => {
  test('sends the prompt as system, the input as user, auth, sampling and an idempotency key', async () => {
    const { client, seen } = clientWith(() => completion('{"ok":true}'));
    const result = await client.call(request());
    expect(result).toMatchObject({ kind: 'answer', output: { ok: true }, model: 'm-1' });
    const init = seen[0] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer k');
    expect(headers['idempotency-key']).toBe('req-1');
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'm-1',
      messages: [
        { role: 'system', content: 'Summarize.' },
        { role: 'user', content: 'hello' },
      ],
      temperature: 0,
      seed: 7,
      response_format: { type: 'json_object' },
    });
  });

  test('a text call returns the content as is, with no response format', async () => {
    const { client, seen } = clientWith(() => completion('plain words'));
    const result = await client.call(request({ mode: { kind: 'text' }, sampling: undefined }));
    expect(result).toMatchObject({ kind: 'answer', output: 'plain words' });
    const body = JSON.parse((seen[0] as RequestInit).body as string);
    expect(body.response_format).toBeUndefined();
    expect(body.temperature).toBeUndefined();
  });

  test('a structured answer that is not JSON counts against the prompt', async () => {
    const { client } = clientWith(() => completion('not json'));
    expect(await client.call(request())).toMatchObject({
      kind: 'invalid_output',
      code: 'invalid_json',
    });
  });

  test('transport and provider failures are errors, not verdicts on the prompt', async () => {
    expect(
      await clientWith(() => new Response('nope', { status: 503 })).client.call(request()),
    ).toMatchObject({ kind: 'error', code: 'http_503' });
    expect(
      await clientWith(() => {
        throw new TypeError('socket closed');
      }).client.call(request()),
    ).toMatchObject({ kind: 'error', code: 'network_error' });
    expect(
      await clientWith(() => new Response('<html>', { status: 200 })).client.call(request()),
    ).toMatchObject({ kind: 'error', code: 'bad_response' });
    expect(await clientWith(() => completion(42)).client.call(request())).toMatchObject({
      kind: 'error',
      code: 'bad_response',
    });
  });

  test('a timeout is reported as such, and the key never reaches an error', async () => {
    const { client } = clientWith(() => {
      const error = new Error('too slow');
      error.name = 'TimeoutError';
      throw error;
    }, 'secret-key-123');
    const result = await client.call(request());
    expect(result).toMatchObject({ kind: 'error', code: 'timeout' });
    expect(JSON.stringify(result)).not.toContain('secret-key-123');
  });

  test('is unavailable without an API key', async () => {
    expect(await clientWith(() => completion('x'), '  ').client.availability('eval_x')).toEqual({
      ready: false,
      reason: 'missing_api_key',
    });
    expect(await clientWith(() => completion('x')).client.availability('eval_x')).toEqual({
      ready: true,
    });
  });
});
