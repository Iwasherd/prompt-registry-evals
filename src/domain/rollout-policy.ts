import type { PromptIssue } from './errors';
import type {
  EvalRun,
  RollbackTarget,
  RolloutPercent,
  RolloutState,
  StatusChange,
} from './prompt-types';

export interface Transition {
  next: RolloutState;
  statusChanges: StatusChange[];
}

export type TransitionOutcome =
  | { ok: true; transition: Transition }
  | { ok: false; issues: PromptIssue[] };

const fail = (field: string, message: string): TransitionOutcome => ({
  ok: false,
  issues: [{ field, message }],
});

/** The version serving the stable arm: the admin stable, or the live code version. */
function currentStableId(state: RolloutState, liveCodeVersionId: string | null): string | null {
  return state.followCode ? liveCodeVersionId : state.stableVersionId;
}

/** the latest eval run of the candidate finished and passed. */
export function evalGatePassed(latest: EvalRun | null): boolean {
  return latest?.status === 'done' && latest.gate === 'pass';
}

/**
 * Rollout gate: the latest eval run of the candidate
 * passed (`required` otherwise) and its baseline is still the version the
 * stable arm serves (`stale` otherwise), so the comparison still holds.
 */
export function evalGateVerdict(
  latest: EvalRun | null,
  currentStableVersionId: string | null,
): 'ok' | 'required' | 'stale' {
  if (!latest || !evalGatePassed(latest)) return 'required';
  return latest.baselineVersionId === currentStableVersionId ? 'ok' : 'stale';
}

/** The version serving the stable arm: the admin stable, or the live code version. */
export function stableVersionIdOf(
  state: RolloutState,
  liveCodeVersionId: string | null,
): string | null {
  return currentStableId(state, liveCodeVersionId);
}

/**
 * Rollout to 10 or 50 % keeps the stable arm and serves the candidate to that
 * share of subjects; the candidate stays `draft`. 100 % promotes: the
 * candidate becomes the pinned stable (`follow_code = false`, `live`) and the
 * old stable is `retired`.
 */
export function planRollout(input: {
  key: string;
  state: RolloutState;
  candidate: { id: string; key: string };
  percent: RolloutPercent;
  liveCodeVersionId: string | null;
}): TransitionOutcome {
  const { state, candidate, percent } = input;
  if (candidate.key !== input.key) {
    return fail('candidateVersionId', 'The version belongs to another prompt key.');
  }
  const stableId = currentStableId(state, input.liveCodeVersionId);
  if (candidate.id === stableId) {
    return fail('candidateVersionId', 'The version already serves as the stable version.');
  }
  if (percent === 100) {
    const statusChanges: StatusChange[] = [{ versionId: candidate.id, status: 'live' }];
    if (stableId) statusChanges.push({ versionId: stableId, status: 'retired' });
    return {
      ok: true,
      transition: {
        next: {
          followCode: false,
          stableVersionId: candidate.id,
          candidateVersionId: null,
          candidatePercent: 0,
        },
        statusChanges,
      },
    };
  }
  return {
    ok: true,
    transition: {
      next: { ...state, candidateVersionId: candidate.id, candidatePercent: percent },
      statusChanges: [{ versionId: candidate.id, status: 'draft' }],
    },
  };
}

/**
 * Rollback, never gated. `code`: the key follows the process's code text
 * again, the candidate is dropped. `previous_stable`: with a candidate, drops
 * the candidate (the stable keeps serving); without one, pins the most
 * recently retired stable, refused when there is none.
 */
export function planRollback(input: {
  state: RolloutState;
  to: RollbackTarget;
  liveCodeVersionId: string | null;
  previousStableId: string | null;
}): TransitionOutcome {
  const { state, to } = input;
  const hasCandidate = state.candidateVersionId !== null;
  const stableId = currentStableId(state, input.liveCodeVersionId);
  if (to === 'code') {
    if (state.followCode && !hasCandidate) {
      return fail('to', 'The key already follows the code text.');
    }
    const statusChanges: StatusChange[] = [];
    if (!state.followCode && state.stableVersionId) {
      statusChanges.push({ versionId: state.stableVersionId, status: 'retired' });
    }
    if (input.liveCodeVersionId) {
      statusChanges.push({ versionId: input.liveCodeVersionId, status: 'live' });
    }
    return {
      ok: true,
      transition: {
        next: {
          followCode: true,
          stableVersionId: null,
          candidateVersionId: null,
          candidatePercent: 0,
        },
        statusChanges,
      },
    };
  }
  if (hasCandidate) {
    return {
      ok: true,
      transition: {
        next: { ...state, candidateVersionId: null, candidatePercent: 0 },
        statusChanges: [],
      },
    };
  }
  const previous = input.previousStableId;
  if (!previous || previous === stableId) {
    return fail('to', 'There is no earlier stable version to return to.');
  }
  const statusChanges: StatusChange[] = [{ versionId: previous, status: 'live' }];
  if (stableId) statusChanges.push({ versionId: stableId, status: 'retired' });
  return {
    ok: true,
    transition: {
      next: {
        followCode: false,
        stableVersionId: previous,
        candidateVersionId: null,
        candidatePercent: 0,
      },
      statusChanges,
    },
  };
}
