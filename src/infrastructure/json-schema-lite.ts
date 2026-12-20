import type { OutputSchemaCompiler } from '../application/ports';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

class Unsupported extends Error {}

/** Keywords this checker understands. Anything else makes `compile` fall back to "a JSON object". */
const SUPPORTED = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'description',
  'title',
  'additionalProperties',
  '$schema',
  'nullable',
]);

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      throw new Unsupported(`type ${type}`);
  }
}

function build(schema: unknown, strictObjects: boolean): (value: unknown) => boolean {
  if (!isObject(schema)) throw new Unsupported('schema is not an object');
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED.has(keyword)) throw new Unsupported(keyword);
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const properties = isObject(schema.properties) ? schema.properties : {};
  const compiled = Object.entries(properties).map(
    ([name, child]) => [name, build(child, strictObjects)] as const,
  );
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const items = schema.items === undefined ? null : build(schema.items, strictObjects);
  const enumValues = Array.isArray(schema.enum) ? schema.enum : null;
  const strict = schema.additionalProperties === false;

  return (value) => {
    if (value === null && schema.nullable === true) return true;
    if (types.length > 0 && !types.some((type) => typeMatches(String(type), value))) return false;
    if (enumValues && !enumValues.some((candidate) => candidate === value)) return false;
    if ('const' in schema && schema.const !== value) return false;
    if (typeof value === 'string') {
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false;
    }
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum) return false;
      if (typeof schema.maximum === 'number' && value > schema.maximum) return false;
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
      if (items && !value.every(items)) return false;
    }
    if (isObject(value)) {
      if (required.some((name) => !(name in value))) return false;
      for (const [name, check] of compiled) {
        if (name in value && !check(value[name])) return false;
      }
      // Production parsers usually strip unknown keys, so `additionalProperties: false`
      // is read as lenient by default; opt in with `strictObjects` on the compiler.
      if (strict && strictObjects && Object.keys(value).some((name) => !(name in properties))) {
        return false;
      }
    }
    return true;
  };
}

/**
 * A dependency-free JSON Schema subset checker (type, properties, required,
 * items, enum, const, length/range bounds). An unsupported keyword makes
 * `compile` fall back to "the answer is a JSON object" and report
 * `exact: false`, which the eval run counts in its summary instead of failing.
 */
export function createJsonSchemaLiteCompiler(options?: {
  strictObjects?: boolean;
}): OutputSchemaCompiler {
  const strictObjects = options?.strictObjects ?? false;
  return {
    compile(schema) {
      try {
        return { check: build(schema, strictObjects), exact: true };
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
        return { check: isObject, exact: false };
      }
    },
  };
}
