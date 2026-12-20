import { describe, expect, test } from 'bun:test';
import {
  CLASSIFY_TICKET,
  SUMMARIZE_TICKET,
  SUMMARIZE_TICKET_SHORT,
} from '../examples/demo-prompts';
import {
  EVAL_STALE_QUEUED_MS,
  EVAL_STALE_RUNNING_MS,
  type EvalSample,
  type ModelRequest,
  PromptEvalRunningError,
} from '../src';
import { ADMIN, type Harness, createHarness, validAnswers } from './harness';

const KEY = SUMMARIZE_TICKET;
// biome-ignore lint/suspicious/noExplicitAny: test helper reading the untyped run summary
const summaryOf = (run: { summary: unknown }) => run.summary as Record<string, any>;

async function addSamples(
  h: Harness,
  key: string,
  count: number,
  overrides: Partial<EvalSample> = {},
) {
  await h.store.add(
    Array.from({ length: count }, (_, i) => ({
      sample: {
        promptKey: key,
        input: `ticket number ${i}`,
        responseSchema: {
          type: 'object',
          required: ['summary', 'sentiment'],
          properties: {
            summary: { type: 'string' },
            sentiment: { enum: ['positive', 'neutral', 'negative'] },
          },
        },
        ...overrides,
      },
      at: new Date(h.clock.now().getTime() + i),
    })),
    50,
  );
}

describe('eval runner', () => {
  test('replays smoke inputs on both arms, interleaved, under an eval_ operation', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    const run = await h.evaluate(KEY, draft.id);

    expect(run).toMatchObject({
      status: 'done',
      gate: 'pass',
      inputs: 'smoke',
      failureReason: null,
    });
    // 2 inputs x 2 reps x 2 arms
    expect(h.model.calls).toHaveLength(8);
    expect(new Set(h.model.calls.map((c) => c.operation))).toEqual(
      new Set(['eval_summarize_ticket']),
    );
    expect(new Set(h.model.calls.map((c) => c.requestKey)).size).toBe(8);
    // The first call of input 0 / rep 0 is the baseline arm, of input 1 / rep 0 the candidate.
    expect(h.model.calls[0]?.prompt.arm).toBe('stable');
    expect(h.model.calls[4]?.prompt.arm).toBe('candidate');
    // Each arm sends the text of its own version.
    const candidateCall = h.model.calls.find((c) => c.prompt.arm === 'candidate');
    expect(candidateCall?.prompt.versionId).toBe(draft.id);
    expect(candidateCall?.prompt.text.endsWith('Be concise.')).toBe(true);

    const summary = summaryOf(run);
    expect(summary.formatPassRate).toEqual({ baseline: 1, candidate: 1 });
    expect(summary.validatorPassRate).toEqual({ baseline: 1, candidate: 1 });
    expect(summary.gateReasons).toEqual([]);
    // The summary is aggregates only: no input or model text.
    expect(JSON.stringify(run.summary)).not.toContain('Export fails');
    expect(JSON.stringify(run.summary)).not.toContain('Short summary');
  });

  test('records the sampling controls and the format intervals in the summary', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(
      h.model.calls.every((c) => c.sampling?.temperature === 0 && c.sampling?.seed === 1),
    ).toBe(true);
    const summary = summaryOf(run);
    expect(summary.sampling).toEqual({ temperature: 0, seed: 1 });
    expect(summary.minAnsweredPerArm).toBe(1);
    // 4 of 4 answered calls passed: a perfect rate, but the lower bound shows how little that proves.
    expect(summary.formatPassCi95.candidate[0]).toBeCloseTo(0.5101, 3);
    expect(summary.formatPassCi95.candidate[1]).toBe(1);
  });

  test('a perfect pass rate on too few answered calls fails the gate (default minimum)', async () => {
    const h = await createHarness({
      model: { respond: validAnswers },
      gate: { minAnsweredPerArm: 10 },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    // 2 smoke inputs x 2 reps = 4 answered calls per arm.
    expect(run).toMatchObject({ status: 'done', gate: 'fail' });
    expect(summaryOf(run).gateReasons).toEqual(['sample_too_small']);
  });

  test('prefers recorded samples over smoke inputs, newest first, capped', async () => {
    const h = await createHarness({
      model: { respond: validAnswers },
      limits: { maxSamples: 3, reps: 1 },
    });
    await addSamples(h, KEY, 6);
    const draft = await h.draft(KEY);
    const run = await h.evaluate(KEY, draft.id);
    expect(run.inputs).toBe('samples');
    expect(h.model.calls).toHaveLength(6);
    const inputs = new Set(h.model.calls.map((c) => c.input));
    expect(inputs).toEqual(new Set(['ticket number 5', 'ticket number 4', 'ticket number 3']));
  });

  test('a worse candidate fails the gate and says why', async () => {
    const h = await createHarness({
      model: {
        respond: (request, n) =>
          request.prompt.arm === 'candidate'
            ? { kind: 'answer', output: { summary: 'only a summary' } } // `sentiment` missing
            : (validAnswers as NonNullable<typeof validAnswers>)(request, n),
      },
    });
    // Recorded samples carry the response schema; smoke inputs only check "a JSON object".
    await addSamples(h, KEY, 2);
    const draft = await h.draft(KEY);
    const run = await h.evaluate(KEY, draft.id);
    expect(run).toMatchObject({ status: 'done', gate: 'fail', inputs: 'samples' });
    expect(summaryOf(run).gateReasons).toEqual([
      'candidate_format_below_min',
      'candidate_format_below_baseline',
      'candidate_validator_below_baseline',
    ]);
    expect(summaryOf(run).arms.candidate.failureCodes).toEqual({ format: 4 });
  });

  test('a domain validator can fail an answer that passes the format check', async () => {
    const longSummary = Array.from({ length: 60 }, () => 'word').join(' ');
    const h = await createHarness({
      model: {
        respond: (request, n) =>
          request.prompt.arm === 'candidate'
            ? { kind: 'answer', output: { summary: longSummary, sentiment: 'neutral' } }
            : (validAnswers as NonNullable<typeof validAnswers>)(request, n),
      },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    const summary = summaryOf(run);
    expect(summary.formatPassRate.candidate).toBe(1);
    expect(summary.validatorPassRate).toEqual({ baseline: 1, candidate: 0 });
    expect(summary).toMatchObject({ gateReasons: ['candidate_validator_below_baseline'] });
    expect(run.gate).toBe('fail');
  });

  test('timeouts stay out of the rates, but too many fail the run on thin data', async () => {
    // 5 inputs x 2 reps = 10 calls per arm.
    const flaky = (errors: number) => {
      let failedSoFar = 0;
      return (request: ModelRequest, n: number) => {
        if (request.prompt.arm === 'candidate' && failedSoFar < errors) {
          failedSoFar += 1;
          return { kind: 'error' as const, code: 'timeout' };
        }
        return (validAnswers as NonNullable<typeof validAnswers>)(request, n);
      };
    };
    const ok = await createHarness({ model: { respond: flaky(1) }, limits: { reps: 2 } });
    await addSamples(ok, KEY, 5);
    const passed = await ok.evaluate(KEY, (await ok.draft(KEY)).id);
    // 9 of 10 answered (0.9 >= 0.8), the timeout is not a format failure.
    expect(passed).toMatchObject({ status: 'done', gate: 'pass' });
    expect(summaryOf(passed).arms.candidate).toMatchObject({ calls: 10, answered: 9, passed: 9 });

    const bad = await createHarness({ model: { respond: flaky(3) }, limits: { reps: 2 } });
    await addSamples(bad, KEY, 5);
    const failed = await bad.evaluate(KEY, (await bad.draft(KEY)).id);
    // 7 of 10 answered: below the 80 % minimum, so no verdict at all.
    expect(failed).toMatchObject({
      status: 'failed',
      gate: null,
      failureReason: 'too_few_answers',
    });
    expect(summaryOf(failed).armsBelowAnsweredShare).toEqual(['candidate']);
  });

  test('exactly the answered-share minimum still counts', async () => {
    let failures = 0;
    const h = await createHarness({
      limits: { reps: 1 },
      model: {
        respond: (request, n) => {
          if (request.prompt.arm === 'candidate' && failures < 1) {
            failures += 1;
            return { kind: 'error', code: 'timeout' };
          }
          return (validAnswers as NonNullable<typeof validAnswers>)(request, n);
        },
      },
    });
    await addSamples(h, KEY, 5); // 4 of 5 answered = exactly 0.8
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run.status).toBe('done');
  });

  test('every call failing is all_calls_failed', async () => {
    const h = await createHarness({
      model: { respond: () => ({ kind: 'error', code: 'provider_error' }) },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'all_calls_failed' });
  });

  test('no samples and no smoke inputs: no_inputs, no model call', async () => {
    const h = await createHarness({ model: { respond: validAnswers }, smokeInputs: () => null });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'no_inputs', inputs: null });
    expect(h.model.calls).toHaveLength(0);
  });

  test('an unavailable provider fails the run before the first call', async () => {
    const h = await createHarness({
      model: { respond: validAnswers, availability: { ready: false, reason: 'kill_switch' } },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'model_unavailable' });
    expect(summaryOf(run).reason).toBe('kill_switch');
    expect(h.model.calls).toHaveLength(0);
  });

  test('a provider that becomes unavailable mid-run stops the run', async () => {
    const h = await createHarness({
      model: {
        respond: (request, n) =>
          n > 3
            ? { kind: 'unavailable', code: 'quota' }
            : (validAnswers as NonNullable<typeof validAnswers>)(request, n),
      },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'model_unavailable' });
    expect(h.model.calls).toHaveLength(4);
  });

  test('the time budget ends the run with a deadline and the partial counts', async () => {
    const clockRef: { advance?: (ms: number) => void } = {};
    const h = await createHarness({
      limits: { budgetMs: 1000 },
      model: {
        respond: (request, n) => {
          clockRef.advance?.(400);
          return (validAnswers as NonNullable<typeof validAnswers>)(request, n);
        },
      },
    });
    clockRef.advance = (ms) => h.clock.advance(ms);
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'deadline' });
    expect(h.model.calls).toHaveLength(3);
    expect(summaryOf(run).arms.baseline.calls).toBeGreaterThan(0);
  });

  test('an aborted signal (worker shutdown) ends the run before the next call', async () => {
    const controller = new AbortController();
    const h = await createHarness({
      signal: controller.signal,
      model: {
        respond: (request, n) => {
          controller.abort();
          return (validAnswers as NonNullable<typeof validAnswers>)(request, n);
        },
      },
    });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run).toMatchObject({ status: 'failed', failureReason: 'shutdown' });
    expect(h.model.calls).toHaveLength(1);
  });

  test('a schema the checker cannot compile falls back to "a JSON object" and is counted', async () => {
    const h = await createHarness({ model: { respond: validAnswers }, limits: { reps: 1 } });
    await addSamples(h, KEY, 2, { responseSchema: { oneOf: [{ type: 'object' }] } });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(run.status).toBe('done');
    expect(summaryOf(run).schemaFallbacks).toBe(2);
  });

  test('plain text keys pass on non-empty text', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const run = await h.evaluate(
      SUMMARIZE_TICKET_SHORT,
      (await h.draft(SUMMARIZE_TICKET_SHORT)).id,
    );
    expect(run).toMatchObject({ status: 'done', gate: 'pass' });
    expect(h.model.calls[0]?.mode).toEqual({ kind: 'text' });
  });

  test('a duplicate job is a no-op', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const run = await h.evaluate(KEY, (await h.draft(KEY)).id);
    expect(await h.runner.run(run.id)).toBeNull();
    expect(h.model.calls).toHaveLength(8);
  });
});

describe('eval run service and stale runs', () => {
  test('one active eval per key; another key is independent', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const a = await h.draft(KEY);
    const b = await h.draft(KEY, '\nOther.');
    await h.evalService.start(ADMIN, KEY, { candidateVersionId: a.id });
    await expect(
      h.evalService.start(ADMIN, KEY, { candidateVersionId: b.id }),
    ).rejects.toBeInstanceOf(PromptEvalRunningError);
    const other = await h.draft(CLASSIFY_TICKET);
    await h.evalService.start(ADMIN, CLASSIFY_TICKET, { candidateVersionId: other.id });
  });

  test('only a draft or the current candidate can be evaluated, never the stable', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const stable = (await h.store.versionMetas(KEY))[0];
    await expect(
      h.evalService.start(ADMIN, KEY, { candidateVersionId: stable?.id ?? '' }),
    ).rejects.toMatchObject({ issues: [{ field: 'candidateVersionId' }] });
  });

  test('a queued run that lost its job is failed as stale when the next eval starts', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    const lost = await h.evalService.start(ADMIN, KEY, { candidateVersionId: draft.id });
    h.clock.advance(EVAL_STALE_QUEUED_MS + 1000);
    // A real clock moves the DB's own `now()`; the memory store reads the same fake clock.
    const again = await h.evalService.start(ADMIN, KEY, { candidateVersionId: draft.id });
    expect(again.id).not.toBe(lost.id);
    const old = await h.store.get(lost.id);
    expect(old).toMatchObject({ status: 'failed', failureReason: 'stale' });
    const finished = (await h.store.list({ action: 'eval.finished' }))[0];
    expect(finished?.metadata).toMatchObject({
      eval_run_id: lost.id,
      failure_reason: 'stale',
      status: 'failed',
    });
  });

  test('a crashed running run is failed by the sweep', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    const run = await h.evalService.start(ADMIN, KEY, { candidateVersionId: draft.id });
    await h.store.claim(run.id); // a worker took the job and died
    h.clock.advance(EVAL_STALE_RUNNING_MS + 1000);
    expect(
      await h.store.failStale({
        runningStartedBefore: new Date(h.clock.now().getTime() - EVAL_STALE_RUNNING_MS),
        queuedCreatedBefore: new Date(h.clock.now().getTime() - EVAL_STALE_QUEUED_MS),
      }),
    ).toBe(1);
    expect((await h.store.get(run.id))?.failureReason).toBe('stale');
  });

  test('a failed enqueue fails the run so the key is not blocked', async () => {
    const h = await createHarness({ model: { respond: validAnswers } });
    const draft = await h.draft(KEY);
    const enqueue = h.queue.enqueue;
    h.queue.enqueue = async () => {
      throw new Error('queue down');
    };
    const run = await h.evalService.start(ADMIN, KEY, { candidateVersionId: draft.id });
    expect(run).toMatchObject({ status: 'failed', failureReason: 'enqueue_failed' });
    h.queue.enqueue = enqueue;
    const retry = await h.evalService.start(ADMIN, KEY, { candidateVersionId: draft.id });
    expect(retry.status).toBe('queued');
  });
});
