import { describe, expect, test } from 'bun:test';
import { createJsonSchemaLiteCompiler } from './json-schema-lite';

const compile = (schema: Record<string, unknown>, strict = false) =>
  createJsonSchemaLiteCompiler({ strictObjects: strict }).compile(schema);

describe('json schema lite', () => {
  const schema = {
    type: 'object',
    required: ['summary', 'tags'],
    properties: {
      summary: { type: 'string', minLength: 3, maxLength: 10 },
      score: { type: 'integer', minimum: 0, maximum: 5 },
      tags: { type: 'array', items: { enum: ['a', 'b'] }, maxItems: 2 },
      note: { type: ['string', 'null'] },
    },
  };

  test('accepts a conforming answer', () => {
    const check = compile(schema);
    expect(check.exact).toBe(true);
    expect(check.check({ summary: 'hello', score: 3, tags: ['a'], note: null })).toBe(true);
  });

  test('rejects each kind of violation', () => {
    const { check } = compile(schema);
    expect(check('text')).toBe(false);
    expect(check({ tags: [] })).toBe(false); // missing required
    expect(check({ summary: 'hi', tags: [] })).toBe(false); // too short
    expect(check({ summary: 'hello', score: 9, tags: [] })).toBe(false); // above maximum
    expect(check({ summary: 'hello', score: 1.5, tags: [] })).toBe(false); // not an integer
    expect(check({ summary: 'hello', tags: ['c'] })).toBe(false); // enum
    expect(check({ summary: 'hello', tags: ['a', 'a', 'b'] })).toBe(false); // maxItems
    expect(check({ summary: 'hello', tags: [], note: 5 })).toBe(false); // union type
  });

  test('extra keys are tolerated unless strictObjects is on', () => {
    const closed = {
      type: 'object',
      additionalProperties: false,
      properties: { a: { type: 'string' } },
    };
    expect(compile(closed).check({ a: 'x', b: 1 })).toBe(true);
    expect(compile(closed, true).check({ a: 'x', b: 1 })).toBe(false);
  });

  test('an unsupported keyword falls back to "a JSON object" and says so', () => {
    const fallback = compile({ oneOf: [{ type: 'string' }] });
    expect(fallback.exact).toBe(false);
    expect(fallback.check({ anything: true })).toBe(true);
    expect(fallback.check('a string')).toBe(false);
    expect(fallback.check([1])).toBe(false);
  });
});
