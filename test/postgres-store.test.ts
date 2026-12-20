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
      ]);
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
