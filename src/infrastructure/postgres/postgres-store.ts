import type { SQL } from 'bun';
import { evalFinishedAudit } from '../../application/eval-finished-audit';
import type {
  AuditAction,
  AuditEvent,
  AuditLog,
  AuditRecord,
  CodeCount,
  EvalOutcome,
  EvalRunStore,
  EvalSampleStore,
  PromptStore,
  QualityEventWriter,
  QualityStatsReader,
  ResolverSnapshot,
  StageTotal,
  StaleCutoffs,
  StatsQuery,
} from '../../application/ports';
import type { EvalSample } from '../../domain/eval-sample';
import { EVAL_OPERATION_PREFIX } from '../../domain/prompt-key';
import type {
  EvalRun,
  PromptRollout,
  PromptSource,
  PromptStatus,
  PromptVersion,
  PromptVersionMeta,
  StatusChange,
} from '../../domain/prompt-types';
import type { StoredQualityEvent } from '../../domain/quality-event';
import type { DailyStatsRow, ScoreRow } from '../../domain/quality-stats';

type Row = Record<string, unknown>;
type Db = SQL;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 'YYYY-MM-DD';
const num = (value: unknown): number => Number(value ?? 0);
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
// Bun sends a JS string to a `jsonb` parameter as a JSON *string*; going through
// `text` first makes the server parse it as the document it is.
const jsonParam = (value: unknown): string => JSON.stringify(value);

const VERSION_META = `
  v.id::text AS id, v.prompt_key, v.version_no, v.source, v.status, v.sha256, v.note,
  length(v.body)::int AS chars, v.base_version_id::text AS base_version_id,
  v.created_by, v.created_at`;

function metaOf(row: Row): PromptVersionMeta {
  return {
    id: String(row.id),
    key: String(row.prompt_key),
    versionNo: num(row.version_no),
    source: row.source as PromptSource,
    status: row.status as PromptStatus,
    sha256: String(row.sha256).trim(),
    chars: num(row.chars),
    note: text(row.note),
    baseVersionId: text(row.base_version_id),
    createdBy: text(row.created_by),
    createdAt: row.created_at as Date,
  };
}

function rolloutOf(row: Row): PromptRollout {
  return {
    key: String(row.prompt_key),
    followCode: Boolean(row.follow_code),
    stableVersionId: text(row.stable_version_id),
    candidateVersionId: text(row.candidate_version_id),
    candidatePercent: num(row.candidate_percent) as PromptRollout['candidatePercent'],
    version: num(row.version),
    updatedBy: text(row.updated_by),
    updatedAt: row.updated_at as Date,
  };
}

const ROLLOUT_COLUMNS = `prompt_key, follow_code, stable_version_id::text AS stable_version_id,
  candidate_version_id::text AS candidate_version_id, candidate_percent, version, updated_by, updated_at`;

const RUN_COLUMNS = `id::text AS id, prompt_key, candidate_version_id::text AS candidate_version_id,
  baseline_version_id::text AS baseline_version_id, status, gate, inputs, failure_reason, summary,
  created_by, created_at, started_at, finished_at`;

function runOf(row: Row): EvalRun {
  return {
    id: String(row.id),
    key: String(row.prompt_key),
    candidateVersionId: String(row.candidate_version_id),
    baselineVersionId: String(row.baseline_version_id),
    status: row.status as EvalRun['status'],
    gate: (row.gate as EvalRun['gate']) ?? null,
    inputs: (row.inputs as EvalRun['inputs']) ?? null,
    failureReason: text(row.failure_reason),
    summary: row.summary ?? null,
    createdBy: String(row.created_by),
    createdAt: row.created_at as Date,
    startedAt: (row.started_at as Date | null) ?? null,
    finishedAt: (row.finished_at as Date | null) ?? null,
  };
}

/** The audit row, inside the caller's transaction. */
async function insertAudit(tx: Db, actorId: string, audit: AuditEvent) {
  await tx`
    INSERT INTO audit_log (actor_id, action, target_type, target_id, reason, metadata)
    VALUES (${actorId}, ${audit.action}, ${audit.targetType}, ${audit.targetId}, ${audit.reason},
            ${jsonParam(audit.metadata)}::text::jsonb)`;
}

/** Serializes version numbering per key (sync and drafts) inside the transaction. */
async function lockKey(tx: Db, key: string) {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`prompt:${key}`}))`;
}

/**
 * The Postgres adapter of every store port. Each write is one transaction
 * (lock, optimistic version check, change, audit row), so the audit trail can
 * never disagree with the state it describes. Reads that must be consistent
 * (the resolver snapshot) use one REPEATABLE READ transaction.
 */
export class PostgresStore
  implements
    PromptStore,
    EvalRunStore,
    EvalSampleStore,
    QualityEventWriter,
    QualityStatsReader,
    AuditLog
{
  constructor(private readonly db: Db) {}

  // -- audit ---------------------------------------------------------------

  async list(filter: { targetId?: string; action?: AuditAction; limit?: number } = {}) {
    const rows = await this.db<Row[]>`
      SELECT id::text AS id, actor_id, action, target_type, target_id, reason, metadata, created_at
        FROM audit_log
       WHERE (${filter.targetId ?? null}::text IS NULL OR target_id = ${filter.targetId ?? null})
         AND (${filter.action ?? null}::text IS NULL OR action = ${filter.action ?? null})
       ORDER BY seq DESC
       LIMIT ${filter.limit ?? 100}`;
    return rows.map(
      (row): AuditRecord => ({
        id: String(row.id),
        actorId: String(row.actor_id),
        action: row.action as AuditAction,
        targetType: 'prompt_key',
        targetId: String(row.target_id),
        reason: text(row.reason),
        metadata: (row.metadata ?? {}) as Record<string, unknown>,
        createdAt: row.created_at as Date,
      }),
    );
  }

  // -- prompt store --------------------------------------------------------

  async rollouts() {
    const rows = await this.db<Row[]>`
      SELECT ${this.db.unsafe(ROLLOUT_COLUMNS)} FROM prompt_rollouts ORDER BY prompt_key`;
    return rows.map(rolloutOf);
  }

  async rollout(key: string) {
    const [row] = await this.db<Row[]>`
      SELECT ${this.db.unsafe(ROLLOUT_COLUMNS)} FROM prompt_rollouts WHERE prompt_key = ${key}`;
    return row ? rolloutOf(row) : null;
  }

  async versionMetas(key?: string) {
    const rows = await this.db<Row[]>`
      SELECT ${this.db.unsafe(VERSION_META)}
        FROM prompt_versions v
       WHERE (${key ?? null}::text IS NULL OR v.prompt_key = ${key ?? null})
       ORDER BY v.prompt_key, v.version_no DESC`;
    return rows.map(metaOf);
  }

  async version(id: string): Promise<PromptVersion | null> {
    if (!UUID.test(id)) return null;
    const [row] = await this.db<Row[]>`
      SELECT ${this.db.unsafe(VERSION_META)}, v.body FROM prompt_versions v WHERE v.id = ${id}`;
    return row ? { ...metaOf(row), body: String(row.body) } : null;
  }

  async previousStableId(key: string, excludeId: string | null) {
    const [row] = await this.db<Row[]>`
      SELECT id::text AS id FROM prompt_versions
       WHERE prompt_key = ${key} AND status = 'retired'
         AND (${excludeId}::uuid IS NULL OR id <> ${excludeId}::uuid)
       ORDER BY retired_at DESC NULLS LAST, version_no DESC
       LIMIT 1`;
    return row ? String(row.id) : null;
  }

  async resolverSnapshot(): Promise<ResolverSnapshot> {
    // One REPEATABLE READ snapshot: a write between the reads cannot leave a
    // served version id without its body.
    return this.db.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) => {
      const rollouts = await tx<Row[]>`
        SELECT ${tx.unsafe(ROLLOUT_COLUMNS)} FROM prompt_rollouts`;
      const served = await tx<Row[]>`
        SELECT v.id::text AS id, v.prompt_key, v.version_no, v.source, v.sha256, v.body
          FROM prompt_versions v
          JOIN prompt_rollouts r
            ON v.id = r.candidate_version_id
            OR (v.id = r.stable_version_id AND NOT r.follow_code)`;
      const code = await tx<Row[]>`
        SELECT id::text AS id, prompt_key, version_no, source, sha256
          FROM prompt_versions WHERE source = 'code'`;
      const cached = (row: Row) => ({
        id: String(row.id),
        key: String(row.prompt_key),
        versionNo: num(row.version_no),
        source: row.source as PromptSource,
        sha256: String(row.sha256).trim(),
      });
      return {
        rollouts: rollouts.map(rolloutOf),
        servedVersions: served.map((row) => ({ ...cached(row), body: String(row.body) })),
        codeVersions: code.map(cached),
      };
    });
  }

  async createDraft(command: Parameters<PromptStore['createDraft']>[0]) {
    return this.db.begin(async (tx) => {
      await lockKey(tx, command.key);
      const [next] = await tx<Row[]>`
        SELECT COALESCE(max(version_no), 0)::int + 1 AS next
          FROM prompt_versions WHERE prompt_key = ${command.key}`;
      const versionNo = num(next?.next);
      const [inserted] = await tx<Row[]>`
        INSERT INTO prompt_versions (
          prompt_key, version_no, source, status, body, sha256, note, base_version_id, created_by
        ) VALUES (
          ${command.key}, ${versionNo}, 'admin', 'draft', ${command.body}, ${command.sha256},
          ${command.note}, ${command.baseVersionId}, ${command.actorId}
        ) RETURNING id::text AS id`;
      const id = String(inserted?.id);
      await insertAudit(tx, command.actorId, command.audit(versionNo, id));
      const [row] = await tx<Row[]>`
        SELECT ${tx.unsafe(VERSION_META)} FROM prompt_versions v WHERE v.id = ${id}`;
      return metaOf(row as Row);
    });
  }

  async writeRollout(key: string, command: Parameters<PromptStore['writeRollout']>[1]) {
    return this.db.begin(async (tx) => {
      await tx`INSERT INTO prompt_rollouts (prompt_key) VALUES (${key}) ON CONFLICT DO NOTHING`;
      const [current] = await tx<Row[]>`
        SELECT version FROM prompt_rollouts WHERE prompt_key = ${key} FOR UPDATE`;
      if (!current || num(current.version) !== command.expectedVersion) return false;
      const next = command.next;
      await tx`
        UPDATE prompt_rollouts
           SET follow_code = ${next.followCode},
               stable_version_id = ${next.stableVersionId},
               candidate_version_id = ${next.candidateVersionId},
               candidate_percent = ${next.candidatePercent},
               version = version + 1,
               updated_by = ${command.actorId},
               updated_at = now()
         WHERE prompt_key = ${key}`;
      for (const change of command.statusChanges) await this.setStatus(tx, key, change);
      await insertAudit(tx, command.actorId, command.audit);
      return true;
    });
  }

  private async setStatus(tx: Db, key: string, change: StatusChange) {
    await tx`
      UPDATE prompt_versions
         SET status = ${change.status},
             retired_at = CASE WHEN ${change.status} = 'retired' THEN now() ELSE retired_at END
       WHERE id = ${change.versionId} AND prompt_key = ${key} AND status <> ${change.status}`;
  }

  async syncCodeVersion(key: string, body: string, sha256: string) {
    return this.db.begin(async (tx) => {
      await lockKey(tx, key);
      await tx`INSERT INTO prompt_rollouts (prompt_key) VALUES (${key}) ON CONFLICT DO NOTHING`;
      const [known] = await tx<Row[]>`
        SELECT 1 AS ok FROM prompt_versions
         WHERE prompt_key = ${key} AND source = 'code' AND sha256 = ${sha256}`;
      if (known) return 'exists' as const;
      const [rollout] = await tx<Row[]>`
        SELECT follow_code FROM prompt_rollouts WHERE prompt_key = ${key}`;
      const follows = rollout ? Boolean(rollout.follow_code) : true;
      if (follows) {
        await tx`
          UPDATE prompt_versions SET status = 'retired', retired_at = now()
           WHERE prompt_key = ${key} AND source = 'code' AND status = 'live'`;
      }
      const [next] = await tx<Row[]>`
        SELECT COALESCE(max(version_no), 0)::int + 1 AS next
          FROM prompt_versions WHERE prompt_key = ${key}`;
      await tx`
        INSERT INTO prompt_versions (prompt_key, version_no, source, status, body, sha256, note)
        VALUES (${key}, ${num(next?.next)}, 'code', ${follows ? 'live' : 'draft'}, ${body},
                ${sha256}, 'Code default')`;
      return 'inserted' as const;
    });
  }

  // -- eval runs -----------------------------------------------------------

  private async auditFinished(tx: Db, rows: readonly Row[]) {
    for (const row of rows) {
      const run = runOf(row);
      await insertAudit(tx, run.createdBy, evalFinishedAudit(run));
    }
  }

  /** Fails stale runs (all keys, or one) inside the caller's transaction. */
  private async failStaleIn(tx: Db, cutoffs: StaleCutoffs, key: string | null): Promise<number> {
    const rows = await tx<Row[]>`
      UPDATE eval_runs
         SET status = 'failed', failure_reason = 'stale', finished_at = clock_timestamp()
       WHERE (${key}::text IS NULL OR prompt_key = ${key})
         AND ((status = 'running'
               AND COALESCE(started_at, created_at) < ${cutoffs.runningStartedBefore})
           OR (status = 'queued' AND created_at < ${cutoffs.queuedCreatedBefore}))
      RETURNING ${tx.unsafe(RUN_COLUMNS)}`;
    await this.auditFinished(tx, rows);
    return rows.length;
  }

  async insertQueued(command: Parameters<EvalRunStore['insertQueued']>[0]) {
    return this.db.begin(async (tx) => {
      await this.failStaleIn(tx, command.stale, command.key);
      // The partial unique index allows one queued/running run per key.
      const [row] = await tx<Row[]>`
        INSERT INTO eval_runs (prompt_key, candidate_version_id, baseline_version_id, status, created_by)
        VALUES (${command.key}, ${command.candidateVersionId}, ${command.baselineVersionId},
                'queued', ${command.actorId})
        ON CONFLICT DO NOTHING
        RETURNING ${tx.unsafe(RUN_COLUMNS)}`;
      if (!row) return null;
      const run = runOf(row);
      await insertAudit(tx, command.actorId, command.audit(run.id));
      return run;
    });
  }

  async get(id: string) {
    if (!UUID.test(id)) return null;
    const [row] = await this.db<Row[]>`
      SELECT ${this.db.unsafe(RUN_COLUMNS)} FROM eval_runs WHERE id = ${id}`;
    return row ? runOf(row) : null;
  }

  async claim(id: string) {
    if (!UUID.test(id)) return null;
    const [row] = await this.db<Row[]>`
      UPDATE eval_runs SET status = 'running', started_at = clock_timestamp()
       WHERE id = ${id} AND status = 'queued'
      RETURNING ${this.db.unsafe(RUN_COLUMNS)}`;
    return row ? runOf(row) : null;
  }

  async finish(id: string, outcome: EvalOutcome) {
    return this.db.begin(async (tx) => {
      const rows = await tx<Row[]>`
        UPDATE eval_runs
           SET status = ${outcome.status}, gate = ${outcome.gate}, inputs = ${outcome.inputs},
               failure_reason = ${outcome.failureReason},
               summary = ${jsonParam(outcome.summary)}::text::jsonb,
               finished_at = clock_timestamp()
         WHERE id = ${id} AND status = 'running'
        RETURNING ${tx.unsafe(RUN_COLUMNS)}`;
      await this.auditFinished(tx, rows);
      return rows.length > 0;
    });
  }

  async fail(id: string, reason: string) {
    if (!UUID.test(id)) return false;
    return this.db.begin(async (tx) => {
      const rows = await tx<Row[]>`
        UPDATE eval_runs
           SET status = 'failed', failure_reason = ${reason}, finished_at = clock_timestamp()
         WHERE id = ${id} AND status IN ('queued', 'running')
        RETURNING ${tx.unsafe(RUN_COLUMNS)}`;
      await this.auditFinished(tx, rows);
      return rows.length > 0;
    });
  }

  async failStale(cutoffs: StaleCutoffs) {
    return this.db.begin((tx) => this.failStaleIn(tx, cutoffs, null));
  }

  async latestRuns() {
    const rows = await this.db<Row[]>`
      SELECT DISTINCT ON (prompt_key) ${this.db.unsafe(RUN_COLUMNS)}
        FROM eval_runs ORDER BY prompt_key, created_at DESC, id DESC`;
    return rows.map(runOf);
  }

  async latestRunOfCandidate(versionId: string) {
    if (!UUID.test(versionId)) return null;
    const [row] = await this.db<Row[]>`
      SELECT ${this.db.unsafe(RUN_COLUMNS)} FROM eval_runs
       WHERE candidate_version_id = ${versionId}
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    return row ? runOf(row) : null;
  }

  // -- eval samples --------------------------------------------------------

  async add(batch: ReadonlyArray<{ sample: EvalSample; at: Date }>, keepPerKey: number) {
    if (batch.length === 0) return;
    await this.db.begin(async (tx) => {
      for (const { sample, at } of batch) {
        await tx`
          INSERT INTO eval_samples (prompt_key, input, response_schema, created_at)
          VALUES (${sample.promptKey}, ${sample.input},
                  ${sample.responseSchema ? jsonParam(sample.responseSchema) : null}::text::jsonb,
                  ${at})`;
      }
      for (const key of new Set(batch.map((item) => item.sample.promptKey))) {
        await tx`
          DELETE FROM eval_samples WHERE prompt_key = ${key} AND id NOT IN (
            SELECT id FROM eval_samples WHERE prompt_key = ${key}
             ORDER BY created_at DESC, id DESC LIMIT ${keepPerKey})`;
      }
    });
  }

  async newest(key: string, limit: number): Promise<EvalSample[]> {
    const rows = await this.db<Row[]>`
      SELECT prompt_key, input, response_schema FROM eval_samples
       WHERE prompt_key = ${key} ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    return rows.map((row) => ({
      promptKey: String(row.prompt_key),
      input: String(row.input),
      responseSchema: (row.response_schema as Record<string, unknown> | null) ?? null,
    }));
  }

  // -- quality events ------------------------------------------------------

  /**
   * One statement per batch. The rows travel as one JSON document, so the
   * `codes` arrays need no array parameter and the statement text is the same
   * for every batch size.
   */
  async write(batch: readonly StoredQualityEvent[]) {
    if (batch.length === 0) return;
    const rows = batch.map(({ event, at }) => ({
      created_at: at.toISOString(),
      operation: event.operation,
      prompt_key: event.promptKey ?? null,
      prompt_version_id: event.promptVersionId ?? null,
      prompt_sha12: event.promptSha12 ?? null,
      stage: event.stage,
      outcome: event.outcome,
      model: event.model ?? null,
      attempt: event.attempt ?? null,
      latency_ms: event.latencyMs ?? null,
      codes: event.codes ?? [],
      score: event.score ?? null,
      score_min: event.scoreMin ?? null,
      subject_ref: event.subjectRef ?? null,
    }));
    await this.db`
      INSERT INTO quality_events (
        created_at, operation, prompt_key, prompt_version_id, prompt_sha12, stage, outcome,
        model, attempt, latency_ms, codes, score, score_min, subject_ref)
      SELECT r.created_at, r.operation, r.prompt_key, r.prompt_version_id, r.prompt_sha12,
             r.stage, r.outcome, r.model, r.attempt, r.latency_ms, COALESCE(r.codes, '{}'),
             r.score, r.score_min, r.subject_ref
        FROM jsonb_to_recordset(${jsonParam(rows)}::text::jsonb) AS r(
          created_at timestamptz, operation text, prompt_key text, prompt_version_id uuid,
          prompt_sha12 text, stage text, outcome text, model text, attempt smallint,
          latency_ms integer, codes text[], score numeric, score_min numeric, subject_ref text)`;
  }

  /**
   * Read queries run in a transaction with a statement cap, so a heavy 90-day
   * aggregate cannot hold a pooled connection indefinitely.
   */
  private read<T>(work: (tx: Db) => Promise<T>): Promise<T> {
    return this.db.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '10s'`;
      return work(tx);
    });
  }

  async daily(query: StatsQuery): Promise<DailyStatsRow[]> {
    const rows = await this.read(
      (tx) => tx<Row[]>`
      SELECT e.operation,
             to_char(e.created_at AT TIME ZONE 'UTC', ${DAY}) AS day,
             CASE ${query.groupBy}::text
               WHEN 'model' THEN COALESCE(e.model, 'unknown')
               WHEN 'prompt_version' THEN
                 CASE WHEN v.version_no IS NOT NULL
                   THEN 'v' || v.version_no::text || COALESCE(':' || e.prompt_sha12, '')
                   ELSE COALESCE(e.prompt_sha12, 'unversioned') END
               ELSE 'all' END AS grp,
             (count(*) FILTER (WHERE e.stage = 'call'))::int AS calls,
             (count(*) FILTER (WHERE e.stage = 'call' AND e.outcome IN ('error', 'timeout')))::int AS errors,
             (count(*) FILTER (WHERE e.stage = 'call' AND e.attempt > 1))::int AS retries,
             (count(e.attempt) FILTER (WHERE e.stage = 'call'))::int AS with_attempt,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY e.latency_ms)
               FILTER (WHERE e.stage = 'call') AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY e.latency_ms)
               FILTER (WHERE e.stage = 'call') AS p95,
             (count(*) FILTER (WHERE e.stage = 'validation'))::int AS validations,
             (count(*) FILTER (WHERE e.stage = 'validation' AND e.outcome <> 'ok'))::int
               AS validation_invalid,
             (count(*) FILTER (WHERE e.stage = 'validation' AND e.outcome = 'retry'))::int
               AS validation_retries,
             (count(*) FILTER (WHERE e.stage = 'call' AND e.outcome = 'invalid_output'))::int
               AS call_invalid
        FROM quality_events e
        LEFT JOIN prompt_versions v ON v.id = e.prompt_version_id
       WHERE e.created_at >= ${query.since} AND e.created_at < ${query.until}
         AND e.stage IN ('call', 'validation')
         AND (${query.operation ?? null}::text IS NULL OR e.operation = ${query.operation ?? null})
         AND left(e.operation, ${EVAL_OPERATION_PREFIX.length}) <> ${EVAL_OPERATION_PREFIX}
       GROUP BY 1, 2, 3`,
    );
    return rows.map((row) => ({
      operation: String(row.operation),
      day: String(row.day),
      group: String(row.grp),
      calls: num(row.calls),
      errors: num(row.errors),
      retries: num(row.retries),
      withAttempt: num(row.with_attempt),
      latencyP50Ms: numOrNull(row.p50),
      latencyP95Ms: numOrNull(row.p95),
      validations: num(row.validations),
      validationInvalid: num(row.validation_invalid),
      validationRetries: num(row.validation_retries),
      callInvalid: num(row.call_invalid),
    }));
  }

  async scores(query: StatsQuery): Promise<ScoreRow[]> {
    const rows = await this.read(
      (tx) => tx<Row[]>`
      SELECT e.operation,
             to_char(e.created_at AT TIME ZONE 'UTC', ${DAY}) AS day,
             CASE ${query.groupBy}::text
               WHEN 'model' THEN COALESCE(e.model, 'unknown')
               WHEN 'prompt_version' THEN
                 CASE WHEN v.version_no IS NOT NULL
                   THEN 'v' || v.version_no::text || COALESCE(':' || e.prompt_sha12, '')
                   ELSE COALESCE(e.prompt_sha12, 'unversioned') END
               ELSE 'all' END AS grp,
             e.score::float8 AS value,
             COALESCE(e.subject_ref, 'event:' || e.id::text) AS cluster
        FROM quality_events e
        LEFT JOIN prompt_versions v ON v.id = e.prompt_version_id
       WHERE e.score IS NOT NULL AND e.stage IN ('validation', 'judge')
         AND e.created_at >= ${query.since} AND e.created_at < ${query.until}
         AND (${query.operation ?? null}::text IS NULL OR e.operation = ${query.operation ?? null})
         AND left(e.operation, ${EVAL_OPERATION_PREFIX.length}) <> ${EVAL_OPERATION_PREFIX}
       ORDER BY e.id
       LIMIT 100000`,
    );
    return rows.map((row) => ({
      operation: String(row.operation),
      day: String(row.day),
      group: String(row.grp),
      value: num(row.value),
      cluster: String(row.cluster),
    }));
  }

  async windowLatency({ since, until }: { since: Date; until: Date }) {
    const rows = await this.read(
      (tx) => tx<Row[]>`
      SELECT operation,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95
        FROM quality_events
       WHERE stage = 'call' AND latency_ms IS NOT NULL
         AND created_at >= ${since} AND created_at < ${until}
         AND left(operation, ${EVAL_OPERATION_PREFIX.length}) <> ${EVAL_OPERATION_PREFIX}
       GROUP BY operation`,
    );
    return rows.map((row) => ({
      operation: String(row.operation),
      p50: numOrNull(row.p50),
      p95: numOrNull(row.p95),
    }));
  }

  async codes(query: { operation: string; previousSince: Date; since: Date; until: Date }) {
    const [counted, totalRows] = await this.read((tx) =>
      Promise.all([
        tx<Row[]>`
          SELECT e.stage,
                 CASE WHEN e.created_at >= ${query.since} THEN 'current' ELSE 'previous' END AS period,
                 code, count(*)::int AS count
            FROM quality_events e,
                 LATERAL (SELECT DISTINCT unnest(e.codes) AS code) c
           WHERE e.operation = ${query.operation} AND e.stage IN ('call', 'validation')
             AND e.created_at >= ${query.previousSince} AND e.created_at < ${query.until}
           GROUP BY 1, 2, 3`,
        tx<Row[]>`
          SELECT e.stage,
                 CASE WHEN e.created_at >= ${query.since} THEN 'current' ELSE 'previous' END AS period,
                 count(*)::int AS count
            FROM quality_events e
           WHERE e.operation = ${query.operation} AND e.stage IN ('call', 'validation')
             AND e.created_at >= ${query.previousSince} AND e.created_at < ${query.until}
           GROUP BY 1, 2`,
      ]),
    );
    const counts: CodeCount[] = counted.map((row) => ({
      code: String(row.code),
      stage: row.stage as 'call' | 'validation',
      period: row.period as 'current' | 'previous',
      count: num(row.count),
    }));
    const totals: StageTotal[] = totalRows.map((row) => ({
      stage: row.stage as 'call' | 'validation',
      period: row.period as 'current' | 'previous',
      count: num(row.count),
    }));
    return { counts, totals };
  }

  async liveVersions({ since }: { since: Date }) {
    const rows = await this.read(
      (tx) => tx<Row[]>`
      SELECT DISTINCT ON (e.operation) e.operation,
             CASE WHEN v.version_no IS NOT NULL
               THEN 'v' || v.version_no::text || COALESCE(':' || e.prompt_sha12, '')
               ELSE e.prompt_sha12 END AS version
        FROM quality_events e
        LEFT JOIN prompt_versions v ON v.id = e.prompt_version_id
       WHERE e.stage = 'call' AND e.prompt_sha12 IS NOT NULL AND e.created_at >= ${since}
         AND left(e.operation, ${EVAL_OPERATION_PREFIX.length}) <> ${EVAL_OPERATION_PREFIX}
       ORDER BY e.operation, e.created_at DESC, e.id DESC`,
    );
    return rows.map((row) => ({ operation: String(row.operation), version: String(row.version) }));
  }
}
