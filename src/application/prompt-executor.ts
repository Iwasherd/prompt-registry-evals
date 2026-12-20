import type { EvalSample } from '../domain/eval-sample';
import type { ResolveContext, ResolvedPromptText } from '../domain/prompt-types';
import type { CallReport } from './call-observer';
import type { CallMode, Clock, ModelClient, ModelResult } from './ports';

export interface ExecutorDeps {
  resolver: {
    resolve(key: string, codeText: string, ctx?: ResolveContext): ResolvedPromptText;
  };
  model: ModelClient;
  observe: (report: CallReport) => void;
  /** Optional: keeps about 1 in 10 inputs as offline eval samples. */
  samples?: { shouldSample(): boolean; record(sample: EvalSample): void };
  clock: Clock;
  /** Total model attempts per execution (default 1: no retry). */
  maxAttempts?: number;
}

export interface ExecuteInput {
  /** Registry key, e.g. `summarize_ticket`. */
  key: string;
  /** The text in the code; served when no admin version is rolled out. */
  codeText: string;
  /** The user-side message. */
  input: string;
  mode: CallMode;
  /** Rollout bucket seed: a user, tenant or session id. Same subject, same arm. */
  subjectId?: string | null;
  requestKey: string;
  /** e.g. `job:<id>`; never a name or text. */
  subjectRef?: string | null;
}

export interface ExecuteResult {
  result: ModelResult;
  prompt: ResolvedPromptText;
}

/**
 * The traffic path: resolve the prompt (in memory, canary-aware), call the
 * model, report every attempt as a `call` quality event carrying the exact
 * version and hash that answered, and maybe keep the input as an eval sample.
 * Observation never changes the result and never throws into the caller.
 */
export function createPromptExecutor(deps: ExecutorDeps) {
  const attempts = Math.max(1, deps.maxAttempts ?? 1);
  return {
    async execute(input: ExecuteInput): Promise<ExecuteResult> {
      const prompt = deps.resolver.resolve(input.key, input.codeText, {
        subjectId: input.subjectId,
        requestKey: input.requestKey,
      });
      const operation = input.key.split(':')[0] ?? input.key;
      let result: ModelResult = { kind: 'unavailable', code: 'not_called' };
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const started = deps.clock.now().getTime();
        result = await deps.model.call({
          operation,
          promptKey: input.key,
          prompt,
          input: input.input,
          mode: input.mode,
          requestKey: `${input.requestKey}:${attempt}`,
        });
        try {
          deps.observe({
            operation,
            promptKey: input.key,
            promptVersionId: prompt.versionId,
            promptSha12: prompt.sha12,
            outcome: outcomeOf(result),
            model: result.kind === 'answer' ? (result.model ?? null) : null,
            attempt,
            latencyMs:
              'durationMs' in result ? result.durationMs : deps.clock.now().getTime() - started,
            subjectRef: input.subjectRef ?? null,
          });
        } catch {
          // Observation is best effort.
        }
        if (result.kind === 'answer' || result.kind === 'unavailable') break;
      }
      if (result.kind === 'answer' && deps.samples?.shouldSample()) {
        deps.samples.record({
          promptKey: input.key,
          input: input.input,
          responseSchema: input.mode.kind === 'json' ? input.mode.schema : null,
        });
      }
      return { result, prompt };
    },
  };
}

function outcomeOf(result: ModelResult): CallReport['outcome'] {
  switch (result.kind) {
    case 'answer':
      return 'ok';
    case 'invalid_output':
      return 'invalid_output';
    case 'error':
      return result.code === 'timeout' ? 'timeout' : 'error';
    case 'unavailable':
      return 'error';
  }
}

export type PromptExecutor = ReturnType<typeof createPromptExecutor>;
