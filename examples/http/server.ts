import { InMemoryStore, createMockModelClient } from '../../src';
import { composeRegistry } from '../compose';
import { createApp } from './app';

/**
 * Runs the example API on the in-memory store with a mock model:
 *   bun run serve
 *   ADMIN_TOKEN=<at least 16 characters> bun run serve
 *   curl localhost:3000/keys -H "Authorization: Bearer $ADMIN_TOKEN"
 * Point DATABASE_URL at Postgres to use the SQL adapter instead.
 */
const url = process.env.DATABASE_URL;
let store: InMemoryStore | import('../../src').PostgresStore;
if (url) {
  const { SQL } = await import('bun');
  const { PostgresStore, migrate } = await import('../../src');
  const db = new SQL(url);
  await migrate(db);
  store = new PostgresStore(db);
} else {
  store = new InMemoryStore();
}

const model = createMockModelClient({
  respond: (request) =>
    request.promptKey.startsWith('classify_ticket')
      ? { kind: 'answer', output: { category: 'bug', urgent: false } }
      : { kind: 'answer', output: { summary: 'A short summary.', sentiment: 'neutral' } },
});

const adminToken = process.env.ADMIN_TOKEN ?? '';
if (adminToken.length < 16) {
  throw new Error(
    'Set ADMIN_TOKEN (at least 16 characters): every route needs it as a bearer token',
  );
}

const registry = await composeRegistry({ store, model });
const app = createApp(registry, { adminToken });
const port = Number(process.env.PORT ?? 3000);
console.log(`prompt registry example listening on http://localhost:${port}`);

export default { port, fetch: app.fetch };
