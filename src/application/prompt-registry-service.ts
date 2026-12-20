import {
  draftIssues,
  isRollbackTarget,
  isRolloutPercent,
  lineDiffCounts,
  reasonIssues,
} from '../domain/draft-policy';
import {
  PromptConflictError,
  PromptEvalRequiredError,
  PromptEvalStaleError,
  PromptInvalidError,
  PromptNotFoundError,
} from '../domain/errors';
import { promptSha256, sha12 } from '../domain/hash';
import type {
  PromptRollout,
  PromptVersion,
  PromptVersionMeta,
  RollbackTarget,
  RolloutPercent,
  RolloutState,
} from '../domain/prompt-types';
import {
  evalGateVerdict,
  planRollback,
  planRollout,
  stableVersionIdOf,
} from '../domain/rollout-policy';
import type { CodeTextCatalog } from './code-texts';
import { type KeySummary, buildKeySummary, defaultRollout, liveCodeVersion } from './key-summary';
import type { AuditEvent, EvalRunStore, PromptStore } from './ports';

function stateOf(rollout: PromptRollout): RolloutState {
  return {
    followCode: rollout.followCode,
    stableVersionId: rollout.stableVersionId,
    candidateVersionId: rollout.candidateVersionId,
    candidatePercent: rollout.candidatePercent,
  };
}

function auditState(state: RolloutState) {
  return {
    follow_code: state.followCode,
    stable_version_id: state.stableVersionId,
    candidate_version_id: state.candidateVersionId,
    candidate_percent: state.candidatePercent,
  };
}

/**
 * Admin use cases of the registry: list, draft, change the rollout, roll back.
 * Every write goes through a policy in the domain, then one atomic store call
 * that also appends the audit row.
 */
export function createPromptRegistryService(deps: {
  store: PromptStore;
  evals: Pick<EvalRunStore, 'latestRuns' | 'latestRunOfCandidate'>;
  catalog: CodeTextCatalog;
  /** Refreshes this process's resolver cache after a write. */
  invalidate: () => Promise<void> | void;
}) {
  const { store: repository, evals: evalStore, catalog } = deps;

  function requireKey(key: string) {
    const entry = catalog.get(key);
    if (!entry) throw new PromptNotFoundError(`Unknown prompt key: ${key}`);
    return entry;
  }

  async function summaryOf(
    key: string,
  ): Promise<{ summary: KeySummary; versions: PromptVersionMeta[] }> {
    const [rollout, versions, evals] = await Promise.all([
      repository.rollout(key),
      repository.versionMetas(key),
      evalStore.latestRuns(),
    ]);
    const summary = buildKeySummary({
      key,
      rollout: rollout ?? defaultRollout(key),
      versions,
      lastEval: evals.find((run) => run.key === key) ?? null,
      catalog,
    });
    return { summary, versions };
  }

  /** The text the stable arm serves now: the pinned version, else the code text. */
  async function stableBody(key: string, rollout: PromptRollout, versions: PromptVersionMeta[]) {
    if (!rollout.followCode && rollout.stableVersionId) {
      return (await repository.version(rollout.stableVersionId))?.body ?? null;
    }
    const own = catalog.codeText(key);
    if (own) return own.text;
    const code = liveCodeVersion(key, versions, catalog);
    return code ? ((await repository.version(code.id))?.body ?? null) : null;
  }

  async function write(
    key: string,
    actorId: string,
    expectedVersion: number,
    current: RolloutState,
    transition: {
      next: RolloutState;
      statusChanges: { versionId: string; status: PromptVersion['status'] }[];
    },
    audit: AuditEvent,
  ): Promise<KeySummary> {
    const retired = transition.statusChanges.find((change) => change.status === 'retired');
    const written = await repository.writeRollout(key, {
      expectedVersion,
      actorId,
      next: transition.next,
      statusChanges: transition.statusChanges,
      audit: {
        ...audit,
        metadata: {
          ...audit.metadata,
          key,
          before: auditState(current),
          after: auditState(transition.next),
          retired_version_id: retired?.versionId ?? null,
          version_from: expectedVersion,
          version_to: expectedVersion + 1,
        },
      },
    });
    if (!written) throw new PromptConflictError();
    await deps.invalidate();
    return (await summaryOf(key)).summary;
  }

  return {
    async listKeys(): Promise<KeySummary[]> {
      const [rollouts, versions, evals] = await Promise.all([
        repository.rollouts(),
        repository.versionMetas(),
        evalStore.latestRuns(),
      ]);
      const byKey = new Map(rollouts.map((rollout) => [rollout.key, rollout]));
      return catalog.all().map((entry) =>
        buildKeySummary({
          key: entry.key,
          rollout: byKey.get(entry.key) ?? defaultRollout(entry.key),
          versions: versions.filter((version) => version.key === entry.key),
          lastEval: evals.find((run) => run.key === entry.key) ?? null,
          catalog,
        }),
      );
    },

    async getKey(key: string) {
      requireKey(key);
      return summaryOf(key);
    },

    async getVersion(id: string): Promise<PromptVersion> {
      const version = await repository.version(id);
      if (!version) throw new PromptNotFoundError('Prompt version not found');
      return version;
    },

    async createDraft(
      actorId: string,
      key: string,
      input: { body: string; note: string | null; baseVersionId: string | null },
    ): Promise<PromptVersionMeta> {
      const entry = requireKey(key);
      const [rollout, versions] = await Promise.all([
        repository.rollout(key),
        repository.versionMetas(key),
      ]);
      let baseBody: string | null;
      if (input.baseVersionId) {
        const base = await repository.version(input.baseVersionId);
        if (!base || base.key !== key) {
          throw new PromptInvalidError([
            { field: 'baseVersionId', message: 'The base version is not a version of this key.' },
          ]);
        }
        baseBody = base.body;
      } else {
        baseBody = await stableBody(key, rollout ?? defaultRollout(key), versions);
      }
      const issues = draftIssues({
        body: input.body,
        note: input.note,
        baseBody: baseBody ?? '',
        requiredPhrases: entry.requiredPhrases ?? [],
      });
      if (issues.length > 0) throw new PromptInvalidError(issues);
      const sha256 = promptSha256(input.body);
      const diff = lineDiffCounts(baseBody ?? '', input.body);
      const created = await repository.createDraft({
        key,
        body: input.body,
        sha256,
        note: input.note,
        baseVersionId: input.baseVersionId,
        actorId,
        audit: (versionNo, versionId) => ({
          action: 'prompt.draft_created',
          targetType: 'prompt_key',
          targetId: key,
          reason: null,
          metadata: {
            key,
            version_id: versionId,
            version_no: versionNo,
            sha12: sha12(sha256),
            chars: input.body.length,
            base_version_id: input.baseVersionId,
            lines_added: diff.added,
            lines_removed: diff.removed,
          },
        }),
      });
      await deps.invalidate();
      return created;
    },

    async changeRollout(
      actorId: string,
      key: string,
      input: {
        candidateVersionId: string;
        percent: number;
        expectedVersion: number;
        reason: string;
      },
    ): Promise<KeySummary> {
      requireKey(key);
      const problems = reasonIssues(input.reason);
      if (!isRolloutPercent(input.percent)) {
        problems.push({ field: 'percent', message: 'The percent must be 10, 50 or 100.' });
      }
      if (problems.length > 0) throw new PromptInvalidError(problems);
      const percent: RolloutPercent = input.percent as RolloutPercent;
      const candidate = await repository.version(input.candidateVersionId);
      if (!candidate) {
        throw new PromptInvalidError([
          { field: 'candidateVersionId', message: 'The candidate version does not exist.' },
        ]);
      }
      const [rollout, versions] = await Promise.all([
        repository.rollout(key),
        repository.versionMetas(key),
      ]);
      const current = rollout ?? defaultRollout(key);
      const liveCodeVersionId = liveCodeVersion(key, versions, catalog)?.id ?? null;
      const outcome = planRollout({
        key,
        state: stateOf(current),
        candidate,
        percent,
        liveCodeVersionId,
      });
      if (!outcome.ok) throw new PromptInvalidError(outcome.issues);
      const evalRun = await evalStore.latestRunOfCandidate(candidate.id);
      const verdict = evalGateVerdict(
        evalRun,
        stableVersionIdOf(stateOf(current), liveCodeVersionId),
      );
      if (verdict === 'required') throw new PromptEvalRequiredError();
      if (verdict === 'stale') throw new PromptEvalStaleError();
      return write(key, actorId, input.expectedVersion, stateOf(current), outcome.transition, {
        action: 'prompt.rollout_changed',
        targetType: 'prompt_key',
        targetId: key,
        reason: input.reason.trim(),
        metadata: {
          percent,
          candidate_version_id: candidate.id,
          candidate_version_no: candidate.versionNo,
          candidate_sha12: sha12(candidate.sha256),
          eval_run_id: evalRun?.id ?? null,
        },
      });
    },

    async rollback(
      actorId: string,
      key: string,
      input: { to: string; expectedVersion: number; reason: string },
    ): Promise<KeySummary> {
      requireKey(key);
      const problems = reasonIssues(input.reason);
      if (!isRollbackTarget(input.to)) {
        problems.push({ field: 'to', message: 'The target must be code or previous_stable.' });
      }
      if (problems.length > 0) throw new PromptInvalidError(problems);
      const to: RollbackTarget = input.to as RollbackTarget;
      const [rollout, versions] = await Promise.all([
        repository.rollout(key),
        repository.versionMetas(key),
      ]);
      const current = rollout ?? defaultRollout(key);
      const liveCodeVersionId = liveCodeVersion(key, versions, catalog)?.id ?? null;
      const stableId = current.followCode ? liveCodeVersionId : current.stableVersionId;
      const previousStableId =
        to === 'previous_stable' && !current.candidateVersionId
          ? await repository.previousStableId(key, stableId)
          : null;
      const outcome = planRollback({
        state: stateOf(current),
        to,
        liveCodeVersionId,
        previousStableId,
      });
      if (!outcome.ok) throw new PromptInvalidError(outcome.issues);
      return write(key, actorId, input.expectedVersion, stateOf(current), outcome.transition, {
        action: 'prompt.rolled_back',
        targetType: 'prompt_key',
        targetId: key,
        reason: input.reason.trim(),
        metadata: { to, restored_version_id: previousStableId },
      });
    },
  };
}

export type PromptRegistryService = ReturnType<typeof createPromptRegistryService>;
