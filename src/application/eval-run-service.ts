import { PromptEvalRunningError, PromptInvalidError, PromptNotFoundError } from '../domain/errors';
import { sha12 } from '../domain/hash';
import type { EvalRun } from '../domain/prompt-types';
import type { CodeTextCatalog } from './code-texts';
import { currentStableVersionId, defaultRollout } from './key-summary';
import type { Clock, EvalJobQueue, EvalRunStore, Logger, PromptStore, StaleCutoffs } from './ports';

/** A running run older than this is a crash leftover; the runner's own budget is shorter. */
export const EVAL_STALE_RUNNING_MS = 4 * 60 * 60 * 1000;
/** A queued run older than this lost its job. */
export const EVAL_STALE_QUEUED_MS = 24 * 60 * 60 * 1000;

export function staleCutoffs(nowMs: number): StaleCutoffs {
  return {
    runningStartedBefore: new Date(nowMs - EVAL_STALE_RUNNING_MS),
    queuedCreatedBefore: new Date(nowMs - EVAL_STALE_QUEUED_MS),
  };
}

const invalid = (message: string) =>
  new PromptInvalidError([{ field: 'candidateVersionId', message }]);

/** Use cases "start an eval of a candidate" and "read an eval run". */
export function createEvalRunService(deps: {
  store: Pick<PromptStore, 'rollout' | 'versionMetas' | 'version'>;
  catalog: CodeTextCatalog;
  runs: EvalRunStore;
  queue: EvalJobQueue;
  clock: Clock;
  logger: Logger;
}) {
  const { store, catalog, runs } = deps;

  return {
    /**
     * Queues an offline eval of a candidate against the version the stable arm
     * serves now. The run row and `eval.started` commit together; the job is
     * enqueued after the commit. A failed enqueue fails the run
     * (`enqueue_failed`) so the key is not blocked.
     */
    async start(
      actorId: string,
      key: string,
      input: { candidateVersionId: string },
    ): Promise<EvalRun> {
      if (!catalog.get(key)) throw new PromptNotFoundError(`Unknown prompt key: ${key}`);
      const candidate = await store.version(input.candidateVersionId);
      if (!candidate || candidate.key !== key) {
        throw invalid('The candidate is not a version of this key.');
      }
      const [rollout, versions] = await Promise.all([store.rollout(key), store.versionMetas(key)]);
      // A draft, or the version the rollout holds as its candidate (which stays
      // a draft while it runs at 10/50 %). A live or retired version is not
      // something an admin can still decide on.
      if (candidate.status !== 'draft' && rollout?.candidateVersionId !== candidate.id) {
        throw invalid('Only a draft or the current candidate can be evaluated.');
      }
      const baselineId = currentStableVersionId(
        key,
        rollout ?? defaultRollout(key),
        versions,
        catalog,
      );
      const baseline = versions.find((version) => version.id === baselineId);
      if (!baselineId || !baseline) {
        throw invalid('The key has no stable version to compare with yet.');
      }
      if (candidate.id === baselineId) {
        throw invalid('The candidate already serves as the stable version.');
      }
      const run = await runs.insertQueued({
        key,
        candidateVersionId: candidate.id,
        baselineVersionId: baselineId,
        actorId,
        stale: staleCutoffs(deps.clock.now().getTime()),
        audit: (runId) => ({
          action: 'eval.started',
          targetType: 'prompt_key',
          targetId: key,
          reason: null,
          metadata: {
            key,
            eval_run_id: runId,
            candidate_version_id: candidate.id,
            candidate_version_no: candidate.versionNo,
            candidate_sha12: sha12(candidate.sha256),
            baseline_version_id: baseline.id,
            baseline_version_no: baseline.versionNo,
            baseline_sha12: sha12(baseline.sha256),
          },
        }),
      });
      if (!run) throw new PromptEvalRunningError();
      try {
        await deps.queue.enqueue(run.id);
        return run;
      } catch (error) {
        deps.logger.error('Eval could not be enqueued', {
          event: 'evals.enqueue_failed',
          eval_run_id: run.id,
          error: error instanceof Error ? error.message : String(error),
        });
        await runs.fail(run.id, 'enqueue_failed');
        return (await runs.get(run.id)) ?? run;
      }
    },

    async get(id: string): Promise<EvalRun> {
      const run = await runs.get(id);
      if (!run) throw new PromptNotFoundError('Eval run not found');
      return run;
    },
  };
}

export type EvalRunService = ReturnType<typeof createEvalRunService>;
