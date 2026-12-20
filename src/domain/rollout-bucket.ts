import { createHash } from 'node:crypto';
import type { RolloutState } from './prompt-types';

/**
 * Stable 0..99 bucket of a subject for one key: `uint32(sha256(key:seed)[0..4]) % 100`.
 * The key is part of the hash, so one subject lands in independent buckets for
 * different keys (being in the first 10 % of one canary says nothing about another).
 */
export function rolloutBucket(key: string, seed: string): number {
  const digest = createHash('sha256').update(`${key}:${seed}`, 'utf8').digest();
  return digest.readUInt32BE(0) % 100;
}

/** Candidate arm when the bucket is under the percent; no seed or no candidate: stable. */
export function pickArm(
  key: string,
  state: Pick<RolloutState, 'candidateVersionId' | 'candidatePercent'>,
  seed: string | null | undefined,
): 'stable' | 'candidate' {
  if (!state.candidateVersionId || state.candidatePercent <= 0 || !seed) return 'stable';
  return rolloutBucket(key, seed) < state.candidatePercent ? 'candidate' : 'stable';
}
