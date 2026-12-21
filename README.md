# prompt-registry-evals

An LLMOps toolkit in TypeScript for the part of an AI feature that comes after "it works on my machine":
**changing prompts safely** and **noticing when quality drifts**.

- a **versioned prompt registry** with drafts, a pinned stable version, a 10 % / 50 % canary and rollback;
- an **offline eval runner** that replays sampled inputs on the baseline and the candidate and gates the rollout;
- **quality events** (model calls and domain validations) with a daily **p-chart** (statistical process control) and alarms;
- an **audit trail** that commits atomically with every admin action.

It is a standalone library with ports and adapters: an in-memory store (reference implementation), a Postgres
adapter with SQL migrations, a `ModelClient` interface with a mock, and a tiny Hono HTTP example. The prompt texts in
the examples are fake (`summarize_ticket`, `classify_ticket`); the registry never looks inside a prompt.

```bash
bun install
bun run demo        # draft -> eval -> canary -> promote -> rollback -> control chart
bun test            # 170+ tests, no external services needed
```

## Why this is interesting

Prompts are code that is edited far more often than code, tested far less, and whose failures are silent: the model
still answers, just worse. This project treats a prompt change like a deployment:

| Concern | Mechanism |
|---|---|
| Who changed what, when | immutable versions (enforced by a database trigger) + audit row in the same transaction as the change |
| Is the new text any good | offline eval on real (sampled) inputs, both arms, gated before any traffic sees it |
| Limit the blast radius | deterministic 10 % / 50 % canary by subject, then promote |
| Undo | rollback to the code text, or to the previously retired stable, never gated |
| Did production quality move | per-day failure rate on a p-chart, alarms only on statistically significant jumps |
| Races between admins | optimistic lock on the rollout row |

## Architecture

```mermaid
flowchart LR
  subgraph interface["interface (example only)"]
    HTTP["Hono routes<br/>examples/http/app.ts"]
  end

  subgraph application["application (use cases, depend on ports)"]
    Registry["PromptRegistryService<br/>draft / rollout / rollback"]
    EvalSvc["EvalRunService<br/>queue an eval"]
    Runner["EvalRunner<br/>replay + gate"]
    Resolver["PromptResolver<br/>sync, in-memory"]
    Exec["PromptExecutor<br/>traffic path"]
    Stats["QualityStatsService<br/>+ AlarmService"]
    Buffers["BatchBuffer<br/>events, samples"]
  end

  subgraph domain["domain (pure rules)"]
    Policies["draft + rollout policy<br/>rollout bucket"]
    Gate["eval gate + metrics"]
    Chart["control chart<br/>cluster-robust mean"]
    Events["quality event rules"]
  end

  subgraph ports["ports (application/ports.ts)"]
    PS[(PromptStore)]
    ES[(EvalRunStore / EvalSampleStore)]
    QS[(QualityEventWriter / StatsReader)]
    AL[(AuditLog)]
    MC[[ModelClient]]
  end

  subgraph infra["infrastructure (adapters)"]
    Mem["InMemoryStore"]
    PG["PostgresStore + migrations"]
    Mock["MockModelClient"]
    Real["your provider SDK adapter"]
  end

  HTTP --> Registry & EvalSvc & Stats & Exec
  Registry --> Policies
  Runner --> Gate
  Stats --> Chart
  Buffers --> Events
  Registry & EvalSvc & Runner & Resolver & Stats & Buffers --> ports
  Exec --> Resolver & MC
  Mem & PG -.implement.-> PS & ES & QS & AL
  Mock & Real -.implement.-> MC
```

`test/architecture.test.ts` enforces the direction of the arrows: `domain` imports nothing outside itself (and only
`node:crypto`), `application` imports no third-party or runtime module, only `infrastructure` knows about Postgres.
`examples/compose.ts` is the composition root, the only file that decides which adapter backs which port.

### The traffic path

```mermaid
sequenceDiagram
  participant App as call site
  participant R as PromptResolver (memory)
  participant M as ModelClient
  participant O as call observer
  participant B as event buffer
  participant S as store

  App->>R: resolve(key, codeText, subjectId)
  R-->>App: text + versionId + sha12 + arm
  App->>M: call(prompt, input)
  M-->>App: answer / invalid / error
  App->>O: report(version, outcome, latency)
  O->>B: record(event) (never throws, never blocks)
  B-->>S: batched insert every 2 s
```

The hot path touches no database: `resolve` reads an in-memory snapshot that is refreshed in the background every
30 s and right after an admin write in this process. Every quality event carries the version id and the 12-char hash
of the text that actually answered, so quality can be sliced by prompt version.

## Key design decisions and trade-offs

**1. The code text is the default, admin versions are overrides.**
Each key has a text in the code. At process start it is synced into the registry as an immutable `code` version
(idempotent by hash). A key `followCode` until an admin pins a version, so a redeploy changes behaviour only for keys
nobody overrode, and "roll back to the code text" is always possible. If the code text changes while a version is
pinned, the admin view flags `codeChangedSinceStable` instead of silently moving traffic.

**2. Resolution is synchronous, in memory, and cannot fail.**
`resolve` never throws and never waits. A failed refresh keeps the last good cache; before the first snapshot every
key serves its code text. The trade-off is staleness: another process may serve a rollout change up to the refresh
interval late. That is acceptable for prompts, and the admin write path refreshes its own process immediately.

**3. Deterministic canary buckets.**
`bucket = uint32(sha256(key + ":" + subject)[0..4]) % 100`; the candidate serves buckets below the percent. The same
subject always lands in the same arm (no flip-flopping inside a conversation), growing 10 to 50 only adds subjects,
and the key is part of the hash so being in the first 10 % of one canary says nothing about another. Without a seed
the key serves its stable version rather than a random arm.

**4. Rollout is a pure state transition.**
`planRollout` / `planRollback` in `domain/rollout-policy.ts` take the current state and return the next state plus
status changes (`draft` / `live` / `retired`), or the list of broken rules. The service only loads state, calls the
policy and hands the result to one atomic store write. The whole state machine is unit-testable without a database.

**5. An eval gate with a stale-eval guard.**
A rollout needs the latest eval of that candidate to be `done` and `pass`, and its recorded baseline must still be the
version the stable arm serves. Otherwise "the candidate passed against v1" would be used to ship it over v3
(`PROMPT_EVAL_STALE`). Rollback is deliberately never gated: the path to safety must not depend on a model call.

The gate compares point estimates (candidate format pass rate at least 95 % and within 5 points of the baseline;
validator rate within 5 points), so it also refuses to decide on a handful of calls: each arm needs at least 10
answered calls (`sample_too_small`). The run summary carries the Wilson 95 % interval of each arm's rate
(`formatPassCi95`), the sampling controls that were requested (`temperature`, `seed`) and the minimum used, so a
reviewer can see how much a "pass" is worth. What the gate does not do: test significance of the difference between
arms. With the default 20 inputs x 2 reps it separates a clearly broken prompt from a healthy one, not two prompts a
few points apart. Repeated calls of one input are not independent, so the intervals are optimistic.

**6. The eval measures the prompt, not the provider.**
- Inputs are the newest sampled production inputs (recorded at about 1 in 10 calls, bounded per key); a key without
  samples uses its smoke inputs; neither means a failed run with `no_inputs`.
- Every input runs `reps` times on both arms, with the arm that goes first alternating, so neither arm always sees a
  warm provider.
- Timeouts and provider errors are not format failures, so they are excluded from the pass rates. But an arm that was
  answered on fewer than 80 % of its calls fails the run (`too_few_answers`) instead of passing on thin data.
- Gate: candidate format pass rate at least 95 % **and** at least baseline minus 5 pp; optional domain validator rate
  at least baseline minus 5 pp. Rates are compared with an epsilon so 19/20 is not "below 0.95".
- Eval calls use the operation `eval_<operation>`, which every stats query excludes: an eval is not traffic.
- The summary stores counts, rates, durations and failure codes only, never model or input text, and the audit row
  carries only numbers.
- Runs have a time budget, honour an abort signal for graceful shutdown, are failed as `stale` if a worker died
  (4 h running, 24 h queued), and a unique partial index allows one active run per key.

**7. Quality events carry codes, never text.**
`normalizeQualityEvent` bounds every field and drops identifier-unsafe codes (a code with spaces is a sentence in
disguise). Invalid optional fields become `null` instead of discarding the event: losing a latency beats losing the
validation outcome next to it. The sink is a bounded buffer with batched writes (`createBatchBuffer`): `record` never
throws and never waits for the store; overflow and failed writes are dropped and counted, because observability must
never take the model call down with it.

**8. A p-chart instead of a fixed threshold.**
For every day *d* of an operation: `p = failures / n`, centre line `p-bar` = pooled failure rate of the previous 14
days, `sigma = sqrt(p-bar (1 - p-bar) / n_d)`. Alarm on a day when

- rule 1: `p > p-bar + 3 sigma`, or
- rule 2: `p > p-bar + 2 sigma` on this day and the day before.

Control limits widen automatically on quiet days (small *n*) and tighten on busy ones, so one failure out of five calls
does not page anyone. Guards: a day needs at least 10 calls, a baseline at least 30 calls on at least 3 days, and
`p-bar` is floored at 1 % so a perfect baseline does not make one failed call an alarm.

The sigma limits assume a normal approximation, which is poor for a small day against a small baseline rate: over a
clean 3 x 10 baseline, 2 failures in 10 calls is 6 sigma on paper yet happens by chance about once in 230 days. So
when `n * p-bar * (1 - p-bar)` is below 9 the chart also requires the day's failure count to be unlikely under the
exact binomial law of the baseline rate (upper tail at most 0.135 % for rule 1 and 2.275 % for rule 2, the one-sided
tails of 3 and 2 sigma). The check only ever raises a limit; above that variance the plain sigma rule applies
unchanged. Limits of the chart: baseline days that were themselves alarms stay in the baseline, and daily counts are
treated as independent (events about one subject cluster), so limits are somewhat too tight for clustered traffic. The daily alarm check looks
at the last complete UTC day and reports an operation only when it alarmed yesterday and not the day before: a long
incident is one message, not one a day, and the check keeps no state.

**9. "Invalid" has one definition per operation.**
If an operation emits domain validation events (generate, validate, retry), they are exact and decide what counts as
invalid; otherwise the model-call events do. The chart starts at the first day with validation events so the first
validated day does not look like a burst against a baseline of a different metric.

**10. Score means with cluster-robust standard errors.**
Several events about one subject (the attempts of one job) are not independent. `clusteredMean` uses
`SE = sqrt(G/(G-1) * sum_g (sum_{i in g}(y_i - mean))^2) / N` over subject clusters, so repeated attempts do not shrink
the confidence interval.

**11. One audit row, same transaction.**
Every state-changing store method (draft, rollout, rollback, eval start, eval finish) appends its audit row inside the
same transaction, so there is never a change without a row or a row for a change that rolled back. Audit metadata is
bounded operational data: ids, version numbers, hashes, line-diff counts, never the prompt text.

**12. The in-memory store is the specification.**
`test/store-contract.ts` is one behavioural contract (version numbering under concurrency, optimistic lock races,
atomic audit, one active eval per key, stale sweeps, sample trimming, percentile and grouping semantics of the stats
queries). It runs against `InMemoryStore` on every `bun test` and against `PostgresStore` when `DATABASE_URL` is set,
so the fast fake cannot drift from the real adapter.

### Postgres notes

- `migrations/001..003`: `prompt_versions`, `prompt_rollouts`, `audit_log`, `eval_runs`, `eval_samples`,
  `quality_events`. CHECK constraints repeat the domain rules (key pattern, allowed percents, a candidate percent needs
  a candidate), partial unique indexes enforce "one active eval per key" and "one code version per hash".
- Version numbering is serialized per key with `pg_advisory_xact_lock`; the rollout write is
  `SELECT ... FOR UPDATE` plus a version check; the resolver snapshot is one `REPEATABLE READ` read-only transaction so a
  served version id can never miss its body.
- Quality events are inserted with one statement per batch (`jsonb_to_recordset`), and the stats queries are
  time-range scans with `percentile_cont`, run under a 10 s statement timeout.
- `migrate()` applies numbered files in order under an advisory lock and records them in `schema_migrations`.

## Usage

```ts
import { InMemoryStore, createCodeTextCatalog, createPromptResolver, createPromptRegistryService,
         silentLogger as logger, syncCodeDefaults } from './src';

const store = new InMemoryStore();           // or: new PostgresStore(new SQL(DATABASE_URL))
const catalog = createCodeTextCatalog([
  { key: 'summarize_ticket', text: () => 'You summarize tickets. Reply as JSON.', requiredPhrases: ['JSON'] },
]);
const resolver = createPromptResolver({ store, logger });
const registry = createPromptRegistryService({ store, evals: store, catalog, invalidate: () => resolver.invalidate() });

await syncCodeDefaults({ catalog, store, logger });   // at process start
await resolver.refresh();
resolver.start();                                      // background refresh

const codeText = catalog.get('summarize_ticket')?.text() ?? '';
const prompt = resolver.resolve('summarize_ticket', codeText, { subjectId: 'user-42' });
// prompt.text, prompt.versionId, prompt.sha12, prompt.arm
```

`examples/compose.ts` wires the full set (registry, evals, executor, event sink, sample recorder, stats, alarms).
`examples/http/server.ts` exposes it over HTTP:

```bash
bun run serve                                  # in-memory store, mock model
DATABASE_URL=postgres://... bun run serve      # Postgres adapter, migrations applied at start

export ADMIN_TOKEN=change-me-to-a-long-secret   # required, at least 16 characters
AUTH="Authorization: Bearer $ADMIN_TOKEN"

curl localhost:3000/keys -H "$AUTH"
curl -X POST localhost:3000/keys/summarize_ticket/drafts -H "$AUTH" -H 'x-actor: alice' \
     -H 'content-type: application/json' -d '{"body":"...","note":"shorter"}'
curl -X POST localhost:3000/keys/summarize_ticket/evals -H "$AUTH" -H 'x-actor: alice' \
     -H 'content-type: application/json' -d '{"candidateVersionId":"<id>"}'
curl -X POST localhost:3000/keys/summarize_ticket/rollout -H "$AUTH" -H 'x-actor: alice' \
     -H 'content-type: application/json' \
     -d '{"candidateVersionId":"<id>","percent":10,"expectedVersion":1,"reason":"canary"}'
curl -H "$AUTH" 'localhost:3000/stats/overview?window=7d'
```

Routes are thin on purpose (validate transport data, call one use case, map the error code to a status). Every route
needs the shared bearer token (constant-time comparison); the acting admin is named in `x-actor` for the audit trail.
That is the minimum for an example, not an identity system: a real deployment takes the actor from its verified
session and puts the routes behind its own authorization.

### Plugging in a real model

`createHttpModelClient({ endpoint, apiKey, model })` is a `fetch`-based adapter for any endpoint that speaks the common
chat-completions shape (system + user messages in, `choices[0].message.content` out; `temperature` and `seed` are
forwarded when an eval sets them). It maps a network failure, a timeout or a non-2xx status to `error` (kept out of the
pass rates) and a non-JSON answer to a structured call to `invalid_output` (counted against the prompt). It is a small
reference adapter, not a full SDK: no retries, streaming or provider-specific features.

For another provider, implement `ModelClient` (two methods: `availability(operation)` and `call(request)`) and map its
failures to `answer` / `invalid_output` / `error` / `unavailable`. `createMockModelClient` shows the contract and is how
every test makes "the candidate prompt" better or worse than the baseline. There is no CLI: the examples are a demo
script and the HTTP server.

## Layout

```
src/domain/          pure rules: keys, hashing, buckets, draft + rollout policy, eval gate and metrics,
                     event validation, control chart, stats math
src/application/     use cases and ports: resolver, registry service, eval service + runner, executor,
                     batch buffer, event sink, sample recorder, stats + alarm services
src/infrastructure/  InMemoryStore, PostgresStore + migrate, MockModelClient, JSON Schema subset checker
migrations/          SQL
examples/            composition root, fake demo prompts, CLI demo, Hono HTTP example
test/                lifecycle, eval runner, resolver, quality pipeline, store contract (memory + Postgres),
                     HTTP, architecture boundaries
```

## Testing

```bash
bun test                # unit + scenario tests + in-memory contract (Postgres contract is skipped)
bun run lint            # biome
bun run typecheck       # tsc --noEmit

# the same contract against Postgres
docker run -d --name pr-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=registry -p 127.0.0.1:5433:5432 postgres:17-alpine
DATABASE_URL=postgres://postgres:test@127.0.0.1:5433/registry bun test
docker rm -f pr-pg
```

What is covered: every rollout transition and its refusals, the stale-eval guard, optimistic-lock conflicts, the
eval gate boundaries (exactly 0.95, exactly 80 % answered), timeouts excluded from rates, deadline and shutdown,
p-chart rules including the two-day rule, short baselines and floor, the alarm de-duplication, cluster-robust CIs,
buffer overflow and write failures, and that audit rows never contain prompt text.

## Known limits

- The eval queue is a port (`EvalJobQueue`); the examples run the job in-process. A production deployment would back it
  with a durable queue.
- The JSON Schema checker is a deliberate subset (type, properties, required, items, enum, const, bounds). Anything
  else falls back to "a JSON object" and is counted in the run summary; swap in a full validator via
  `OutputSchemaCompiler` if you need one.
- The p-chart tests failure *rate* only. Latency is reported (p50 / p95) but not charted.
- Authentication is a shared bearer token in the example server; real identity and authorization belong to the host
  application.

## License

MIT. See [LICENSE](LICENSE).
