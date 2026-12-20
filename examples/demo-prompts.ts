import type { OutputValidator, PromptCodeDefault, SmokeInputSet } from '../src';

/**
 * Fake demo prompts. The registry never looks inside the text: it versions,
 * hashes, rolls out and evaluates it, whatever the text says.
 */
export const SUMMARIZE_TICKET = 'summarize_ticket';
export const CLASSIFY_TICKET = 'classify_ticket';
export const SUMMARIZE_TICKET_SHORT = 'summarize_ticket:short';

export const DEMO_DEFAULTS: readonly PromptCodeDefault[] = [
  {
    key: SUMMARIZE_TICKET,
    text: () =>
      [
        'You summarize customer support tickets.',
        'Reply with one JSON object: {"summary": string, "sentiment": "positive" | "neutral" | "negative"}.',
        'Keep the summary under 40 words.',
      ].join('\n'),
    // Every admin draft must keep the output field names the schema needs.
    requiredPhrases: ['summary', 'sentiment'],
  },
  {
    key: CLASSIFY_TICKET,
    text: () =>
      [
        'You classify customer support tickets.',
        'Reply with one JSON object: {"category": "billing" | "bug" | "question", "urgent": boolean}.',
      ].join('\n'),
    requiredPhrases: ['category', 'urgent'],
  },
  {
    key: SUMMARIZE_TICKET_SHORT,
    text: () => 'Summarize the ticket in one plain sentence. Reply with text only.',
  },
];

const SMOKE: Record<string, SmokeInputSet> = {
  [SUMMARIZE_TICKET]: {
    mode: 'json',
    inputs: [
      'Subject: Export fails\nBody: The CSV export button does nothing since yesterday.',
      'Subject: Great support\nBody: Thanks for the quick answer, all works now.',
    ],
  },
  [CLASSIFY_TICKET]: {
    mode: 'json',
    inputs: ['I was charged twice this month.', 'How do I rename a workspace?'],
  },
  [SUMMARIZE_TICKET_SHORT]: {
    mode: 'text',
    inputs: ['Subject: Slow dashboard\nBody: Charts take a minute to load.'],
  },
};

export function demoSmokeInputs(key: string): SmokeInputSet | null {
  return SMOKE[key] ?? null;
}

const VALIDATORS: Record<string, OutputValidator> = {
  // Domain check on top of the format check: the summary must respect the length rule.
  [SUMMARIZE_TICKET]: (output) => {
    const summary = (output as { summary?: unknown } | null)?.summary;
    return typeof summary === 'string' && summary.split(/\s+/).length <= 40;
  },
};

export function demoValidators(key: string): OutputValidator | null {
  return VALIDATORS[key] ?? null;
}
