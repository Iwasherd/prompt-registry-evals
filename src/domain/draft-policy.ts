import type { PromptIssue } from './errors';

export const PROMPT_BODY_MAX_CHARS = 120_000;
export const PROMPT_NOTE_MAX_CHARS = 500;
export const REASON_MIN_CHARS = 3;
export const REASON_MAX_CHARS = 500;

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * Rules of an admin draft: non-empty, bounded length, differs from its base,
 * no new template syntax (`{{`, `}}`; the code text may hold them in JSON
 * examples, so only more than the base has counts), no NUL, and every required
 * phrase of the key still present. Returns every broken rule, not just the first.
 */
export function draftIssues(input: {
  body: string;
  note: string | null;
  baseBody: string;
  requiredPhrases: readonly string[];
}): PromptIssue[] {
  const issues: PromptIssue[] = [];
  const { body } = input;
  if (body.trim().length === 0) issues.push({ field: 'body', message: 'The text is empty.' });
  if (body.length > PROMPT_BODY_MAX_CHARS) {
    issues.push({
      field: 'body',
      message: `The text is longer than ${PROMPT_BODY_MAX_CHARS} characters.`,
    });
  }
  if (body === input.baseBody) {
    issues.push({ field: 'body', message: 'The text is the same as its base version.' });
  }
  if (
    occurrences(body, '{{') > occurrences(input.baseBody, '{{') ||
    occurrences(body, '}}') > occurrences(input.baseBody, '}}')
  ) {
    issues.push({ field: 'body', message: 'Template syntax ({{ or }}) is not supported.' });
  }
  if (body.includes('\u0000')) {
    issues.push({ field: 'body', message: 'The text contains a NUL character.' });
  }
  const missing = input.requiredPhrases.filter((phrase) => !body.includes(phrase));
  if (missing.length > 0) {
    issues.push({ field: 'body', message: `Required phrases are missing: ${missing.join(', ')}` });
  }
  if (input.note !== null && input.note.length > PROMPT_NOTE_MAX_CHARS) {
    issues.push({
      field: 'note',
      message: `The note is longer than ${PROMPT_NOTE_MAX_CHARS} characters.`,
    });
  }
  return issues;
}

/** Rollout and rollback need a reason of 3..500 characters. */
export function reasonIssues(reason: string): PromptIssue[] {
  const length = reason.trim().length;
  if (length < REASON_MIN_CHARS || reason.length > REASON_MAX_CHARS) {
    return [
      {
        field: 'reason',
        message: `The reason must be ${REASON_MIN_CHARS} to ${REASON_MAX_CHARS} characters.`,
      },
    ];
  }
  return [];
}

/**
 * Added and removed line counts of `next` against `base` (multiset of lines,
 * linear time), for the audit row. Not a positional diff.
 */
export function lineDiffCounts(base: string, next: string): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const line of base.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of next.split('\n')) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    else added++;
  }
  let removed = 0;
  for (const left of counts.values()) removed += left;
  return { added, removed };
}

const PERCENTS = [10, 50, 100] as const;

export function isRolloutPercent(value: number): value is 10 | 50 | 100 {
  return (PERCENTS as readonly number[]).includes(value);
}

export function isRollbackTarget(value: string): value is 'code' | 'previous_stable' {
  return value === 'code' || value === 'previous_stable';
}
