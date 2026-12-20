import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Glob } from 'bun';

/** Imports must point inward: infrastructure -> application -> domain. */
const LAYERS = ['domain', 'application', 'infrastructure'] as const;
const FORBIDDEN: Record<string, string[]> = {
  domain: ['application', 'infrastructure'],
  application: ['infrastructure'],
};
const NODE_ALLOWED_IN_DOMAIN = new Set(['node:crypto']);

function importsOf(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  return [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1] as string);
}

describe('architecture boundaries', () => {
  for (const layer of LAYERS) {
    test(`${layer} does not import from an outer layer`, () => {
      const offenders: string[] = [];
      for (const file of new Glob(`src/${layer}/**/*.ts`).scanSync('.')) {
        // Tests may wire adapters together; the rule is about production code.
        if (file.endsWith('.test.ts')) continue;
        for (const target of importsOf(file)) {
          if (
            FORBIDDEN[layer]?.some(
              (outer) => target.includes(`/${outer}/`) || target.endsWith(`/${outer}`),
            )
          ) {
            offenders.push(`${file} -> ${target}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    });
  }

  test('the domain imports no framework, database or filesystem module', () => {
    const offenders: string[] = [];
    for (const file of new Glob('src/domain/**/*.ts').scanSync('.')) {
      if (file.endsWith('.test.ts')) continue;
      for (const target of importsOf(file)) {
        const external = !target.startsWith('.');
        if (external && !NODE_ALLOWED_IN_DOMAIN.has(target)) offenders.push(`${file} -> ${target}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the application layer imports no third-party or runtime module', () => {
    const offenders: string[] = [];
    for (const file of new Glob('src/application/**/*.ts').scanSync('.')) {
      if (file.endsWith('.test.ts')) continue;
      for (const target of importsOf(file)) {
        if (!target.startsWith('.')) offenders.push(`${file} -> ${target}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
