import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SQL } from 'bun';

export const DEFAULT_MIGRATIONS_DIR = join(import.meta.dir, '..', '..', '..', 'migrations');

/**
 * Applies `NNN_name.sql` files in order, each in its own transaction, and
 * records them in `schema_migrations`. A transaction-level advisory lock makes
 * two processes starting at once apply each file exactly once. Returns the
 * names applied by this call.
 */
export async function migrate(db: SQL, dir: string = DEFAULT_MIGRATIONS_DIR): Promise<string[]> {
  await db`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;
  const files = (await readdir(dir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
  const applied: string[] = [];
  for (const file of files) {
    const body = await readFile(join(dir, file), 'utf8');
    await db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('schema_migrations'))`;
      const [done] = await tx`SELECT 1 AS ok FROM schema_migrations WHERE name = ${file}`;
      if (done) return;
      await tx.unsafe(body);
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
      applied.push(file);
    });
  }
  return applied;
}
