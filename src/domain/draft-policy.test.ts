import { describe, expect, test } from 'bun:test';
import {
  PROMPT_BODY_MAX_CHARS,
  draftIssues,
  isRollbackTarget,
  isRolloutPercent,
  lineDiffCounts,
  reasonIssues,
} from './draft-policy';
import { promptSha256, sha12 } from './hash';
import { isValidPromptKey, operationOfPromptKey } from './prompt-key';

const base = { note: null, baseBody: 'Old text. Return `reply`.', requiredPhrases: ['`reply`'] };

describe('draftIssues', () => {
  test('accepts a changed text that keeps the required phrases', () => {
    expect(draftIssues({ ...base, body: 'New text. Return `reply`.' })).toEqual([]);
  });

  test('refuses an empty text, the base text and template syntax', () => {
    expect(draftIssues({ ...base, requiredPhrases: [], body: '   ' })[0]?.field).toBe('body');
    expect(draftIssues({ ...base, body: base.baseBody }).map((i) => i.message)).toContain(
      'The text is the same as its base version.',
    );
    expect(draftIssues({ ...base, body: 'Hi {{name}} `reply`' })).toHaveLength(1);
    // JSON examples of the base keep their braces.
    expect(
      draftIssues({ ...base, baseBody: '{"a": {}} `reply`', body: '{"b": {}} `reply`' }),
    ).toEqual([]);
  });

  test('refuses NUL, an oversized text and a missing required phrase', () => {
    expect(draftIssues({ ...base, body: 'a\u0000 `reply`' })).toHaveLength(1);
    expect(
      draftIssues({ ...base, body: `${'x'.repeat(PROMPT_BODY_MAX_CHARS)} \`reply\`` }),
    ).toHaveLength(1);
    const missing = draftIssues({ ...base, body: 'New text without the field.' });
    expect(missing).toEqual([{ field: 'body', message: 'Required phrases are missing: `reply`' }]);
  });

  test('refuses a note over 500 characters on the note field', () => {
    const issues = draftIssues({ ...base, body: 'New `reply`', note: 'n'.repeat(501) });
    expect(issues.map((issue) => issue.field)).toEqual(['note']);
  });
});

describe('reasons, percents, targets', () => {
  test('a reason needs 3..500 characters', () => {
    expect(reasonIssues('ok')).toHaveLength(1);
    expect(reasonIssues('fine')).toEqual([]);
    expect(reasonIssues('r'.repeat(501))[0]?.field).toBe('reason');
  });

  test('only 10, 50 and 100 percent, only code and previous_stable', () => {
    expect([10, 50, 100, 0, 25].map(isRolloutPercent)).toEqual([true, true, true, false, false]);
    expect(['code', 'previous_stable', 'stable'].map(isRollbackTarget)).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('lineDiffCounts', () => {
  test('counts added and removed lines', () => {
    expect(lineDiffCounts('a\nb\nc', 'a\nc\nd\ne')).toEqual({ added: 2, removed: 1 });
    expect(lineDiffCounts('a', 'a')).toEqual({ added: 0, removed: 0 });
  });
});

describe('keys and hashes', () => {
  test('validates keys like the migration CHECK', () => {
    expect(isValidPromptKey('extract_entities:strict')).toBe(true);
    expect(isValidPromptKey('summarize_ticket:short-form')).toBe(true);
    expect(isValidPromptKey('Bad Key')).toBe(false);
    expect(isValidPromptKey('a:')).toBe(false);
    expect(isValidPromptKey('x'.repeat(121))).toBe(false);
    expect(operationOfPromptKey('classify_ticket:priority')).toBe('classify_ticket');
  });

  test('hashes UTF-8 like Postgres sha256(convert_to(text, UTF8))', () => {
    expect(promptSha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha12(promptSha256('abc'))).toBe('ba7816bf8f01');
    expect(promptSha256('Привіт')).toHaveLength(64);
  });
});
