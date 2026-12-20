import { describe, expect, test } from 'bun:test';
import type { QualityEvent } from '../domain/quality-event';
import { validationRecorder } from './validation-recorder';

function collect() {
  const events: QualityEvent[] = [];
  return { events, sink: { record: (event: QualityEvent) => void events.push(event) } };
}

describe('validationRecorder', () => {
  test('ok, retry and fallback per attempt', () => {
    const { events, sink } = collect();
    const record = validationRecorder(sink, {
      operation: 'extract_entities',
      subjectRef: 'job:abc',
      attempts: 3,
    });
    record(0, ['too_many_sets']);
    record(1, ['not_an_object']);
    record(2, ['too_many_sets']);
    record(0, []);
    expect(events.map((event) => [event.attempt, event.outcome, event.codes])).toEqual([
      [1, 'retry', ['too_many_sets']],
      [2, 'retry', ['not_an_object']],
      [3, 'fallback', ['too_many_sets']],
      [1, 'ok', []],
    ]);
    expect(events[0]).toMatchObject({
      operation: 'extract_entities',
      stage: 'validation',
      subjectRef: 'job:abc',
    });
  });

  test('the exhausted outcome can be rejected', () => {
    const { events, sink } = collect();
    validationRecorder(sink, {
      operation: 'extract_entities',
      subjectRef: 'job:1',
      attempts: 1,
      exhausted: 'rejected',
    })(0, ['x']);
    expect(events[0]?.outcome).toBe('rejected');
  });

  test('works without a sink and survives a throwing one', () => {
    const input = { operation: 'op', subjectRef: 'job:1', attempts: 2 };
    expect(() => validationRecorder(undefined, input)(0, ['x'])).not.toThrow();
    const broken = {
      record() {
        throw new Error('boom');
      },
    };
    expect(() => validationRecorder(broken, input)(0, ['x'])).not.toThrow();
  });
});
