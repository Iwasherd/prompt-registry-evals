import { describe, expect, test } from 'bun:test';
import type { EvalRun, RolloutState } from './prompt-types';
import { evalGatePassed, evalGateVerdict, planRollback, planRollout } from './rollout-policy';

const followCode: RolloutState = {
  followCode: true,
  stableVersionId: null,
  candidateVersionId: null,
  candidatePercent: 0,
};
const pinned: RolloutState = { ...followCode, followCode: false, stableVersionId: 'v3' };

describe('planRollout', () => {
  test('10 % keeps the stable arm and leaves the candidate a draft', () => {
    const outcome = planRollout({
      key: 'k',
      state: followCode,
      candidate: { id: 'v4', key: 'k' },
      percent: 10,
      liveCodeVersionId: 'v1',
    });
    expect(outcome).toEqual({
      ok: true,
      transition: {
        next: { ...followCode, candidateVersionId: 'v4', candidatePercent: 10 },
        statusChanges: [{ versionId: 'v4', status: 'draft' }],
      },
    });
  });

  test('100 % promotes: pinned stable, candidate cleared, old stable retired', () => {
    const outcome = planRollout({
      key: 'k',
      state: { ...followCode, candidateVersionId: 'v4', candidatePercent: 50 },
      candidate: { id: 'v4', key: 'k' },
      percent: 100,
      liveCodeVersionId: 'v1',
    });
    expect(outcome.ok && outcome.transition).toEqual({
      next: {
        followCode: false,
        stableVersionId: 'v4',
        candidateVersionId: null,
        candidatePercent: 0,
      },
      statusChanges: [
        { versionId: 'v4', status: 'live' },
        { versionId: 'v1', status: 'retired' },
      ],
    });
  });

  test('refuses a version of another key or the current stable', () => {
    const other = planRollout({
      key: 'k',
      state: pinned,
      candidate: { id: 'v9', key: 'other' },
      percent: 10,
      liveCodeVersionId: null,
    });
    expect(!other.ok && other.issues[0]?.field).toBe('candidateVersionId');
    const same = planRollout({
      key: 'k',
      state: pinned,
      candidate: { id: 'v3', key: 'k' },
      percent: 100,
      liveCodeVersionId: null,
    });
    expect(same.ok).toBe(false);
  });
});

describe('planRollback', () => {
  test('to code follows the code text again and retires the pinned stable', () => {
    const outcome = planRollback({
      state: { ...pinned, candidateVersionId: 'v5', candidatePercent: 10 },
      to: 'code',
      liveCodeVersionId: 'v1',
      previousStableId: null,
    });
    expect(outcome.ok && outcome.transition).toEqual({
      next: followCode,
      statusChanges: [
        { versionId: 'v3', status: 'retired' },
        { versionId: 'v1', status: 'live' },
      ],
    });
  });

  test('to code is refused when the key already follows code with no candidate', () => {
    const outcome = planRollback({
      state: followCode,
      to: 'code',
      liveCodeVersionId: 'v1',
      previousStableId: null,
    });
    expect(!outcome.ok && outcome.issues[0]?.field).toBe('to');
  });

  test('previous_stable with a candidate drops only the candidate', () => {
    const outcome = planRollback({
      state: { ...pinned, candidateVersionId: 'v5', candidatePercent: 50 },
      to: 'previous_stable',
      liveCodeVersionId: 'v1',
      previousStableId: null,
    });
    expect(outcome.ok && outcome.transition).toEqual({ next: pinned, statusChanges: [] });
  });

  test('previous_stable pins the last retired stable and retires the current one', () => {
    const outcome = planRollback({
      state: pinned,
      to: 'previous_stable',
      liveCodeVersionId: 'v1',
      previousStableId: 'v2',
    });
    expect(outcome.ok && outcome.transition).toEqual({
      next: { ...pinned, stableVersionId: 'v2' },
      statusChanges: [
        { versionId: 'v2', status: 'live' },
        { versionId: 'v3', status: 'retired' },
      ],
    });
  });

  test('previous_stable is refused without an earlier stable', () => {
    const outcome = planRollback({
      state: pinned,
      to: 'previous_stable',
      liveCodeVersionId: 'v1',
      previousStableId: null,
    });
    expect(!outcome.ok && outcome.issues).toEqual([
      { field: 'to', message: 'There is no earlier stable version to return to.' },
    ]);
  });
});

describe('evalGatePassed', () => {
  const run = (status: EvalRun['status'], gate: EvalRun['gate']): EvalRun => ({
    id: 'e',
    key: 'k',
    candidateVersionId: 'v4',
    baselineVersionId: 'v1',
    status,
    gate,
    inputs: 'samples',
    failureReason: null,
    summary: null,
    createdBy: 'admin-1',
    createdAt: new Date(),
    startedAt: null,
    finishedAt: null,
  });

  test('needs the latest run done and passed', () => {
    expect(evalGatePassed(null)).toBe(false);
    expect(evalGatePassed(run('running', null))).toBe(false);
    expect(evalGatePassed(run('done', 'fail'))).toBe(false);
    expect(evalGatePassed(run('done', 'pass'))).toBe(true);
  });

  test('a passing run must still compare against the current stable', () => {
    expect(evalGateVerdict(null, 'v1')).toBe('required');
    expect(evalGateVerdict(run('done', 'fail'), 'v1')).toBe('required');
    expect(evalGateVerdict(run('failed', null), 'v1')).toBe('required');
    expect(evalGateVerdict(run('done', 'pass'), 'v1')).toBe('ok');
    expect(evalGateVerdict(run('done', 'pass'), 'v2')).toBe('stale');
    expect(evalGateVerdict(run('done', 'pass'), null)).toBe('stale');
  });
});
