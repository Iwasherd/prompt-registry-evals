import { describe, expect, test } from 'bun:test';
import {
  EVAL_SAMPLE_MAX_INPUT_CHARS,
  EVAL_SAMPLE_MAX_SCHEMA_CHARS,
  type EvalSample,
  checkEvalSample,
  isSelectedForSampling,
} from './eval-sample';

const valid: EvalSample = {
  promptKey: 'summarize_ticket',
  input: 'Ticket: the export button does nothing.',
  responseSchema: { type: 'object', required: ['summary'] },
};

describe('isSelectedForSampling', () => {
  test('keeps the calls whose draw is under the rate', () => {
    expect(isSelectedForSampling(() => 0.09)).toBe(true);
    expect(isSelectedForSampling(() => 0.1)).toBe(false);
    expect(isSelectedForSampling(() => 0.4, 0.5)).toBe(true);
  });
});

describe('checkEvalSample', () => {
  test('accepts a structured sample and a plain text sample', () => {
    expect(checkEvalSample(valid)).toEqual({ ok: true });
    expect(checkEvalSample({ ...valid, responseSchema: null })).toEqual({ ok: true });
  });

  test('refuses an empty input, a NUL character and a bad schema', () => {
    for (const bad of [
      { ...valid, input: '   ' },
      { ...valid, input: 'a\u0000b' },
      { ...valid, promptKey: '' },
      { ...valid, responseSchema: [] as unknown as Record<string, unknown> },
    ]) {
      expect(checkEvalSample(bad)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  test('refuses an oversized input or schema as too_large', () => {
    expect(
      checkEvalSample({ ...valid, input: 'x'.repeat(EVAL_SAMPLE_MAX_INPUT_CHARS + 1) }),
    ).toEqual({ ok: false, reason: 'too_large' });
    const schema = { description: 'y'.repeat(EVAL_SAMPLE_MAX_SCHEMA_CHARS) };
    expect(checkEvalSample({ ...valid, responseSchema: schema })).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });
});
