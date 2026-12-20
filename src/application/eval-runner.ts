import { EVAL_GATE_DEFAULTS, type EvalGateThresholds, decideEvalGate } from '../domain/eval-gate';
import {
  type EvalArm,
  type EvalCallRecord,
  aggregateEvalCalls,
  armsWithTooFewAnswers,
  interleavedCalls,
} from '../domain/eval-metrics';
import { sha12 } from '../domain/hash';
import { evalOperationOf, operationOfPromptKey } from '../domain/prompt-key';
import type {
  EvalInputs,
  EvalRun,
  PromptVersion,
  ResolvedPromptText,
} from '../domain/prompt-types';
import type { SmokeInputSet } from '../domain/smoke-inputs';
import { staleCutoffs } from './eval-run-service';
import type {
  CallMode,
  Clock,
  EvalOutcome,
  EvalRunStore,
  EvalSampleStore,
  Logger,
  ModelClient,
  OutputSchemaCompiler,
  OutputValidator,
  PromptStore,
  SamplingParams,
} from './ports';

export const EVAL_RUN_LIMITS = {
  /** Newest samples per run. */
  maxSamples: 20,
  /** Calls per input and arm. */
  reps: 2,
  /** No new call after this; stays below `EVAL_STALE_RUNNING_MS`. */
  budgetMs: 3 * 60 * 60 * 1000,
};

/** Smoke inputs have no recorded schema: the answer must be a JSON object. */
const SMOKE_SCHEMA: Record<string, unknown> = { type: 'object' };

interface EvalInput {
  message: string;
  mode: CallMode;
}

/** An outcome that ends the run before (or instead of) the gate. */
class RunStop {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> = {},
  ) {}
}

function promptOf(version: PromptVersion, arm: EvalArm): ResolvedPromptText {
  return {
    key: version.key,
    text: version.body,
    versionId: version.id,
    versionNo: version.versionNo,
    sha12: sha12(version.sha256),
    source: version.source,
    arm: arm === 'baseline' ? 'stable' : 'candidate',
  };
}

const failed = (
  reason: string,
  inputs: EvalInputs | null,
  summary: Record<string, unknown> = {},
): EvalOutcome => ({ status: 'failed', gate: null, inputs, failureReason: reason, summary });

/**
 * The offline eval runner, one run per job. Every input runs `reps` times on
 * both arms (baseline = what the stable arm served when the run was queued,
 * candidate = the draft), interleaved so neither arm always goes first. Calls
 * use the `eval_<operation>` name, so they never reach the traffic stats.
 *
 * The run counts only when both arms were answered often enough (answered
 * share minimum), then the gate compares format (and optional validator) pass
 * rates. Timeouts and provider errors say nothing about a prompt, so they stay
 * out of the rates, but too many of them fail the run instead of passing it on
 * thin data.
 */
export function createEvalRunner(deps: {
  runs: EvalRunStore;
  samples: Pick<EvalSampleStore, 'newest'>;
  versions: Pick<PromptStore, 'version'>;
  model: ModelClient;
  formats: OutputSchemaCompiler;
  smokeInputs: (key: string) => SmokeInputSet | null;
  /** Optional domain check per key, applied to answers that passed the format check. */
  validators?: (key: string) => OutputValidator | null;
  clock: Clock;
  logger: Logger;
  limits?: Partial<typeof EVAL_RUN_LIMITS>;
  /** Gate thresholds; the defaults unless overridden (tests and demos with tiny inputs lower the minimum sample). */
  gate?: Partial<EvalGateThresholds>;
  /**
   * Sampling controls sent with every eval call and recorded in the summary,
   * so a run can be repeated. Default: temperature 0 and a fixed seed; a
   * provider that ignores them still reports them as requested, and the
   * summary says so by naming what was asked, not what was honoured.
   */
  sampling?: SamplingParams;
  /** Aborted on shutdown: no new call starts after it, and the run ends `failed` / `shutdown`. */
  signal?: AbortSignal;
}) {
  const limits = { ...EVAL_RUN_LIMITS, ...deps.limits };
  const now = () => deps.clock.now().getTime();
  const thresholds = { ...EVAL_GATE_DEFAULTS, ...deps.gate };
  const sampling: SamplingParams = deps.sampling ?? { temperature: 0, seed: 1 };

  async function inputsOf(run: EvalRun): Promise<{ kind: EvalInputs; items: EvalInput[] } | null> {
    const samples = await deps.samples.newest(run.key, limits.maxSamples);
    if (samples.length > 0) {
      return {
        kind: 'samples',
        items: samples.map((sample) => ({
          message: sample.input,
          mode: sample.responseSchema
            ? { kind: 'json', schema: sample.responseSchema }
            : { kind: 'text' },
        })),
      };
    }
    const smoke = deps.smokeInputs(run.key);
    if (!smoke || smoke.inputs.length === 0) return null;
    return {
      kind: 'smoke',
      items: smoke.inputs.map((message) => ({
        message,
        mode: smoke.mode === 'text' ? { kind: 'text' } : { kind: 'json', schema: SMOKE_SCHEMA },
      })),
    };
  }

  async function evaluate(run: EvalRun): Promise<EvalOutcome> {
    const startedAt = now();
    const [baseline, candidate] = await Promise.all([
      deps.versions.version(run.baselineVersionId),
      deps.versions.version(run.candidateVersionId),
    ]);
    if (!baseline || !candidate) return failed('version_missing', null);
    const evalOperation = evalOperationOf(operationOfPromptKey(run.key));

    const inputs = await inputsOf(run);
    if (!inputs) return failed('no_inputs', null);

    // Hard guard: never a call unless the provider is usable for the eval operation now.
    const availability = await deps.model.availability(evalOperation);
    if (!availability.ready) {
      return failed('model_unavailable', inputs.kind, { reason: availability.reason });
    }

    const prompts = {
      baseline: promptOf(baseline, 'baseline'),
      candidate: promptOf(candidate, 'candidate'),
    };
    const validator = deps.validators?.(run.key) ?? null;
    const records: EvalCallRecord[] = [];
    let schemaFallbacks = 0;

    try {
      for (const [index, item] of inputs.items.entries()) {
        const format = item.mode.kind === 'json' ? deps.formats.compile(item.mode.schema) : null;
        if (format && !format.exact) schemaFallbacks += 1;
        for (const { arm, rep } of interleavedCalls(index, limits.reps)) {
          if (deps.signal?.aborted) throw new RunStop('shutdown');
          if (now() - startedAt > limits.budgetMs) throw new RunStop('deadline');
          const result = await deps.model.call({
            operation: evalOperation,
            promptKey: run.key,
            prompt: prompts[arm],
            input: item.message,
            mode: item.mode,
            requestKey: `eval:${run.id}:${index}:${arm}:${rep}`,
            sampling,
          });
          if (result.kind === 'unavailable') {
            throw new RunStop('model_unavailable', { code: result.code });
          }
          if (result.kind === 'answer') {
            const passed = format
              ? format.check(result.output)
              : typeof result.output === 'string' && result.output.trim().length > 0;
            records.push({
              input: index,
              arm,
              rep,
              passed,
              answered: true,
              valid: validator ? passed && validator(result.output, item.message) : null,
              durationMs: result.durationMs,
              code: passed ? null : format ? 'format' : 'empty_text',
            });
            continue;
          }
          records.push({
            input: index,
            arm,
            rep,
            passed: false,
            answered: result.kind === 'invalid_output',
            valid: validator ? false : null,
            durationMs: result.durationMs,
            code: result.code,
          });
        }
      }
    } catch (error) {
      if (!(error instanceof RunStop)) throw error;
      return failed(error.reason, inputs.kind, {
        ...error.detail,
        ...aggregateEvalCalls(records, limits.reps),
        wallMs: now() - startedAt,
      });
    }

    const aggregates = aggregateEvalCalls(records, limits.reps);
    const summary = {
      ...aggregates,
      inputCount: inputs.items.length,
      sampling,
      minAnsweredPerArm: thresholds.minAnsweredPerArm,
      schemaFallbacks,
      wallMs: now() - startedAt,
    };
    // Rates are over answered calls, so a run counts only when each arm got an
    // answer to at least EVAL_MIN_ANSWERED_SHARE of its calls. No answer at all
    // is `all_calls_failed`; an arm below the share is `too_few_answers`.
    if (!records.some((record) => record.answered)) {
      return failed('all_calls_failed', inputs.kind, summary);
    }
    const lacking = armsWithTooFewAnswers(records);
    if (lacking.length > 0) {
      return failed('too_few_answers', inputs.kind, {
        ...summary,
        armsBelowAnsweredShare: lacking,
      });
    }
    const decision = decideEvalGate(
      {
        format: aggregates.formatPassRate,
        validator: aggregates.validatorPassRate,
        answered: {
          baseline: aggregates.arms.baseline.answered,
          candidate: aggregates.arms.candidate.answered,
        },
      },
      thresholds,
    );
    return {
      status: 'done',
      gate: decision.gate,
      inputs: inputs.kind,
      failureReason: null,
      summary: { ...summary, gateReasons: decision.reasons },
    };
  }

  return {
    /**
     * Runs one queued eval. Null when the run is not queued any more (a
     * duplicate job, or a run already failed as stale).
     */
    async run(runId: string): Promise<EvalOutcome | null> {
      // A sweep that cannot run must not fail this run or any other key's run.
      try {
        await deps.runs.failStale(staleCutoffs(now()));
      } catch (error) {
        deps.logger.warn('Eval stale sweep failed', {
          event: 'evals.stale_sweep_failed',
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      const run = await deps.runs.claim(runId);
      if (!run) return null;
      let outcome: EvalOutcome;
      try {
        outcome = await evaluate(run);
      } catch (error) {
        deps.logger.error('Eval run failed', {
          event: 'evals.run_failed',
          eval_run_id: run.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
        outcome = failed('runner_error', null);
      }
      const written = await deps.runs.finish(run.id, outcome);
      deps.logger.info('Eval run finished', {
        event: 'evals.run_finished',
        eval_run_id: run.id,
        key: run.key,
        status: outcome.status,
        gate: outcome.gate,
        inputs: outcome.inputs,
        failure_reason: outcome.failureReason,
        written,
      });
      return outcome;
    },
  };
}

export type EvalRunner = ReturnType<typeof createEvalRunner>;
