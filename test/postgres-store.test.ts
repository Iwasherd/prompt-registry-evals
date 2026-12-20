import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { PostgresStore, migrate } from '../src';
import { storeContract } from './store-contract';

const url = process.env.DATABASE_URL;

if (!url) {
  describe('store contract: postgres', () => {
    test.skip('set DATABASE_URL to run the Postgres adapter against the shared contract', () => {});
  });
} else {
  const db = new SQL(url);
  let ready: Promise<string[]> | null = null;
  const migrated = () => {
    ready ??= migrate(db);
    return ready;
  };

  afterAll(async () => {
    await db.close();
  });

  storeContract('postgres', async () => {
    await migrated();
    await db.unsafe(
      'TRUNCATE audit_log, eval_samples, eval_runs, prompt_rollouts, prompt_versions, quality_events RESTART IDENTITY CASCADE',
    );
    return new PostgresStore(db);
  });

  describe('migrations', () => {
    test('are idempotent: a second run applies nothing', async () => {
      await migrated();
      expect(await migrate(db)).toEqual([]);
      const rows = await db`SELECT name FROM schema_migrations ORDER BY name`;
      expect(rows.map((r: { name: string }) => r.name)).toEqual([
        '001_registry.sql',
        '002_evals.sql',
        '003_quality_events.sql',
        '004_version_immutable.sql',
      ]);
    });

    test('a version body is immutable in the database, its status is not', async () => {
      await migrated();
      await db.unsafe('TRUNCATE audit_log, eval_runs, prompt_rollouts, prompt_versions CASCADE');
      const sha = 'b'.repeat(64);
      await db.unsafe(
        `INSERT INTO prompt_versions (prompt_key, version_no, source, status, body, sha256)
         VALUES ('immutable_key', 1, 'admin', 'draft', 'original', '${sha}')`,
      );
      const attempt = async (statement: string) => {
        try {
          await db.unsafe(statement);
          return 'accepted';
        } catch (error) {
          return (error as { errno?: string }).errno ?? 'error';
        }
      };
      // 23001 = restrict_violation.
      expect(
        await attempt(
          "UPDATE prompt_versions SET body = 'edited' WHERE prompt_key = 'immutable_key'",
        ),
      ).toBe('23001');
      expect(
        await attempt(
          "UPDATE prompt_versions SET sha256 = repeat('c', 64) WHERE prompt_key = 'immutable_key'",
        ),
      ).toBe('23001');
      expect(await attempt("DELETE FROM prompt_versions WHERE prompt_key = 'immutable_key'")).toBe(
        '23001',
      );
      expect(
        await attempt(
          "UPDATE prompt_versions SET status = 'retired', retired_at = now() WHERE prompt_key = 'immutable_key'",
        ),
      ).toBe('accepted');
      const [row] =
        await db`SELECT body, status FROM prompt_versions WHERE prompt_key = 'immutable_key'`;
      expect(row).toMatchObject({ body: 'original', status: 'retired' });
    });

    test('the schema itself refuses what the domain forbids', async () => {
      await migrated();
      const refused = async (statement: string) => {
        try {
          await db.unsafe(statement);
        } catch {
          return true;
        }
        return false;
      };
      const sha = 'a'.repeat(64);
      expect(
        await refused(
          `INSERT INTO prompt_versions (prompt_key, version_no, source, status, body, sha256)
           VALUES ('Bad Key', 1, 'code', 'live', 'x', '${sha}')`,
        ),
      ).toBe(true);
      expect(
        await refused(
          "INSERT INTO prompt_rollouts (prompt_key, candidate_percent) VALUES ('k', 30)",
        ),
      ).toBe(true);
      // A candidate percent without a candidate is inconsistent.
      expect(
        await refused(
          "INSERT INTO prompt_rollouts (prompt_key, candidate_percent) VALUES ('k2', 10)",
        ),
      ).toBe(true);
    });
  });
}
