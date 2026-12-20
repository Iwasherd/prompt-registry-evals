import { describe, expect, test } from 'bun:test';
import { pickArm, rolloutBucket } from './rollout-bucket';

describe('rolloutBucket', () => {
  test('is stable for the same key and seed', () => {
    const seed = '6f1c2a5e-8b1d-4c3e-9f00-1a2b3c4d5e6f';
    expect(rolloutBucket('summarize_ticket', seed)).toBe(rolloutBucket('summarize_ticket', seed));
  });

  test('stays in 0..99 and spreads evenly over many subjects', () => {
    const buckets = new Array(10).fill(0);
    const n = 20_000;
    for (let i = 0; i < n; i++) {
      const bucket = rolloutBucket('summarize_ticket', `subject-${i}`);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100);
      buckets[Math.floor(bucket / 10)]++;
    }
    // Each decile holds about 10 %; allow 1 point of noise.
    for (const count of buckets) {
      expect(count / n).toBeGreaterThan(0.09);
      expect(count / n).toBeLessThan(0.11);
    }
  });

  test('depends on the key, so a subject is not always in the first 10 % everywhere', () => {
    const differing = Array.from({ length: 200 }, (_, i) => `s${i}`).filter(
      (seed) => rolloutBucket('key_a', seed) !== rolloutBucket('key_b', seed),
    );
    expect(differing.length).toBeGreaterThan(150);
  });
});

describe('pickArm', () => {
  const candidate = { candidateVersionId: 'v2', candidatePercent: 10 as const };

  test('is stable without a candidate or a seed', () => {
    expect(pickArm('k', { candidateVersionId: null, candidatePercent: 0 }, 'seed')).toBe('stable');
    expect(pickArm('k', candidate, null)).toBe('stable');
    expect(pickArm('k', candidate, '')).toBe('stable');
  });

  test('serves the candidate to about the configured share', () => {
    let served = 0;
    for (let i = 0; i < 10_000; i++) {
      if (
        pickArm('k', { candidateVersionId: 'v2', candidatePercent: 50 }, `u${i}`) === 'candidate'
      ) {
        served++;
      }
    }
    expect(served / 10_000).toBeGreaterThan(0.47);
    expect(served / 10_000).toBeLessThan(0.53);
  });

  test('a subject in the 10 % arm stays in it at 50 %', () => {
    const seeds = Array.from({ length: 500 }, (_, i) => `u${i}`);
    const at10 = seeds.filter((seed) => pickArm('k', candidate, seed) === 'candidate');
    for (const seed of at10) {
      expect(pickArm('k', { candidateVersionId: 'v2', candidatePercent: 50 }, seed)).toBe(
        'candidate',
      );
    }
  });
});
