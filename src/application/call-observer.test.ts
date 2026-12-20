import { describe, expect, test } from 'bun:test';
import type { QualityEvent } from '../domain/quality-event';
import { createCallObserver } from './call-observer';

describe('call observer', () => {
  test('records one bounded call event per attempt', () => {
    const events: QualityEvent[] = [];
    const observe = createCallObserver({ record: (event) => events.push(event) });
    observe({
      operation: 'summarize_ticket',
      promptKey: 'summarize_ticket',
      promptVersionId: 'v1',
      promptSha12: 'abcdefabcdef',
      outcome: 'invalid_output',
      model: 'm'.repeat(100),
      attempt: 30,
      latencyMs: 12.6,
    });
    observe({
      operation: 'x',
      promptKey: null,
      promptVersionId: null,
      promptSha12: '',
      outcome: 'timeout',
      model: null,
      attempt: null,
      latencyMs: null,
    });
    expect(events[0]).toEqual({
      operation: 'summarize_ticket',
      promptKey: 'summarize_ticket',
      promptVersionId: 'v1',
      promptSha12: 'abcdefabcdef',
      stage: 'call',
      outcome: 'invalid_output',
      model: 'm'.repeat(80),
      attempt: 20,
      latencyMs: 13,
      subjectRef: null,
    });
    expect(events[1]).toMatchObject({ promptSha12: null, outcome: 'timeout', attempt: null });
  });

  test('offline eval calls (eval_*) record nothing', () => {
    const events: QualityEvent[] = [];
    const observe = createCallObserver({ record: (event) => events.push(event) });
    observe({
      operation: 'eval_summarize_ticket',
      promptKey: 'summarize_ticket',
      promptVersionId: 'v2',
      promptSha12: 'abcdefabcdef',
      outcome: 'ok',
      model: 'm',
      attempt: 1,
      latencyMs: 5,
    });
    expect(events).toHaveLength(0);
  });
});
