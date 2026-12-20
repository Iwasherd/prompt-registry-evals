import { describe, expect, test } from 'bun:test';
import type { QualityEvent } from './quality-event';
import { normalizeCodes, normalizeQualityEvent } from './quality-event-validation';

const base: QualityEvent = { operation: 'summarize_ticket', stage: 'validation', outcome: 'ok' };

describe('normalizeQualityEvent', () => {
  test('keeps a well formed event', () => {
    const event = normalizeQualityEvent({
      ...base,
      promptKey: 'summarize_ticket:short',
      promptVersionId: '0b0f4a5e-52f2-4b6f-8f4b-0d6b3f0a9c11',
      promptSha12: 'ABCDEF012345',
      model: 'mock-model',
      attempt: 2,
      latencyMs: 1234.6,
      codes: ['not_an_object'],
      score: 62.505,
      scoreMin: 40,
      subjectRef: 'job:0b0f4a5e-52f2-4b6f-8f4b-0d6b3f0a9c11',
    });
    expect(event).toMatchObject({
      promptSha12: 'abcdef012345',
      attempt: 2,
      latencyMs: 1235,
      score: 62.51,
      scoreMin: 40,
      codes: ['not_an_object'],
    });
  });

  test('rejects an event without an operation or with an unknown stage or outcome', () => {
    expect(normalizeQualityEvent({ ...base, operation: '  ' })).toBeNull();
    expect(normalizeQualityEvent({ ...base, operation: 'x'.repeat(81) })).toBeNull();
    expect(normalizeQualityEvent({ ...base, stage: 'other' as never })).toBeNull();
    expect(normalizeQualityEvent({ ...base, outcome: 'maybe' as never })).toBeNull();
  });

  test('nulls an out-of-range optional field and keeps the event', () => {
    const event = normalizeQualityEvent({
      ...base,
      attempt: 21,
      latencyMs: -1,
      score: 101,
      scoreMin: Number.NaN,
      promptSha12: 'short',
      promptVersionId: 'not-a-uuid',
      subjectRef: 'Anna Smith',
      model: 'm'.repeat(81),
    });
    expect(event).toMatchObject({
      attempt: null,
      latencyMs: null,
      score: null,
      scoreMin: null,
      promptSha12: null,
      promptVersionId: null,
      subjectRef: null,
      model: null,
    });
  });

  test('accepts the bounds of the columns', () => {
    const event = normalizeQualityEvent({
      ...base,
      operation: 'x'.repeat(80),
      attempt: 20,
      score: 0,
      latencyMs: 0,
      model: 'm'.repeat(80),
    });
    expect(event).toMatchObject({ attempt: 20, score: 0, latencyMs: 0 });
  });
});

describe('normalizeCodes', () => {
  test('keeps at most 40 distinct codes', () => {
    const codes = Array.from({ length: 60 }, (_, index) => `code_${index}`);
    expect(normalizeCodes([...codes, 'code_0'])).toHaveLength(40);
    expect(normalizeCodes(['a', 'a', 'b'])).toEqual(['a', 'b']);
  });

  test('drops codes that look like text or are too long', () => {
    expect(normalizeCodes(['too_many_sets', 'Squat is great', 'x'.repeat(65), 'ok:1.2-3'])).toEqual(
      ['too_many_sets', 'ok:1.2-3'],
    );
  });

  test('is empty for no codes', () => {
    expect(normalizeCodes(undefined)).toEqual([]);
  });
});
