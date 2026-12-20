import { InMemoryStore, createDeferredQueue, createMockModelClient } from '../src';
import { composeRegistry } from './compose';
import { SUMMARIZE_TICKET } from './demo-prompts';

/**
 * End-to-end walkthrough on the in-memory store and a mock model:
 *   bun run demo
 * draft -> offline eval -> 10 % canary -> promote -> rollback -> control chart.
 */
const KEY = SUMMARIZE_TICKET;
const ADMIN = 'demo-admin';

// The mock model is "worse" for any prompt that contains the word VERBOSE.
const model = createMockModelClient({
  respond: (request) =>
    request.prompt.text.includes('VERBOSE') && request.input.length % 2 === 0
      ? { kind: 'answer', output: 'not json' }
      : { kind: 'answer', output: { summary: 'A short summary.', sentiment: 'neutral' } },
});
const store = new InMemoryStore();
const queue = createDeferredQueue();
const registry = await composeRegistry({ store, model, queue, random: () => 0 });
queue.bind((id) => registry.runner.run(id));

const step = (title: string) => console.log(`\n== ${title}`);
const code = registry.catalog.codeText(KEY)?.text ?? '';

step('1. draft a candidate and evaluate it offline');
const good = await registry.registry.createDraft(ADMIN, KEY, {
  body: `${code}\nPrefer short sentences.`,
  note: 'shorter sentences',
  baseVersionId: null,
});
const bad = await registry.registry.createDraft(ADMIN, KEY, {
  body: `${code}\nBe VERBOSE.`,
  note: 'more detail',
  baseVersionId: null,
});
for (const draft of [bad, good]) {
  const run = await registry.evals.start(ADMIN, KEY, { candidateVersionId: draft.id });
  await queue.drain();
  const done = await registry.evals.get(run.id);
  const rates = (done.summary as { formatPassRate: unknown }).formatPassRate;
  console.log(`v${draft.versionNo}: gate=${done.gate} formatPassRate=${JSON.stringify(rates)}`);
}

step('2. the failing candidate cannot be rolled out');
let summary = (await registry.registry.getKey(KEY)).summary;
try {
  await registry.registry.changeRollout(ADMIN, KEY, {
    candidateVersionId: bad.id,
    percent: 10,
    expectedVersion: summary.version,
    reason: 'try it',
  });
} catch (error) {
  console.log(`refused: ${(error as Error).message}`);
}

step('3. canary 10 %, then 50 %, then promote');
for (const percent of [10, 50, 100]) {
  summary = await registry.registry.changeRollout(ADMIN, KEY, {
    candidateVersionId: good.id,
    percent,
    expectedVersion: summary.version,
    reason: `rollout to ${percent}`,
  });
  let onCandidate = 0;
  for (let i = 0; i < 1000; i += 1) {
    const arm = registry.resolver.resolve(KEY, code, { subjectId: `user-${i}` }).arm;
    if (arm === 'candidate' || percent === 100) onCandidate += 1;
  }
  console.log(`${percent}%: ${onCandidate / 10}% of 1000 subjects see v${good.versionNo}`);
}

step('4. roll back to the code text');
summary = await registry.registry.rollback(ADMIN, KEY, {
  to: 'code',
  expectedVersion: summary.version,
  reason: 'demo',
});
console.log(`followCode=${summary.followCode}`);

step('5. audit trail');
for (const row of (await store.list({ targetId: KEY })).reverse()) {
  console.log(`${row.action.padEnd(24)} by ${row.actorId}${row.reason ? ` (${row.reason})` : ''}`);
}

step('6. control chart: 14 calm days, then a bad day');
const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
for (let back = 16; back >= 1; back -= 1) {
  const failures = back === 1 ? 30 : 4 + (back % 3);
  await store.write(
    Array.from({ length: 100 }, (_, i) => ({
      at: new Date(`${day(back)}T12:00:${String(i % 60).padStart(2, '0')}Z`),
      event: {
        operation: 'demo_op',
        stage: 'call' as const,
        outcome: i < failures ? ('invalid_output' as const) : ('ok' as const),
        latencyMs: 80,
      },
    })),
  );
}
const series = await registry.stats.series('demo_op', '30d', 'none');
for (const point of series.control.points.slice(-6)) {
  const bar = '#'.repeat(Math.round(point.p * 100));
  console.log(
    `${point.day} p=${(point.p * 100).toFixed(0).padStart(2)}% ucl=${(point.ucl * 100).toFixed(0)}% ${bar}${point.alarm ? '  <-- ALARM' : ''}`,
  );
}
console.log('new alarms:', JSON.stringify(await registry.alarms.newAlarms()));
await registry.close();
