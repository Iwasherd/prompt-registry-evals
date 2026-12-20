import { randomUUID } from 'node:crypto';
import { evalFinishedAudit } from '../../application/eval-finished-audit';
import type {
  AuditAction,
  AuditEvent,
  AuditLog,
  AuditRecord,
  Clock,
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
import { systemClock } from '../../application/ports';
import type { EvalSample } from '../../domain/eval-sample';
import { isEvalOperation } from '../../domain/prompt-key';
import type {
  EvalRun,
  PromptRollout,
  PromptVersion,
  PromptVersionMeta,
  RolloutState,
  StatusChange,
} from '../../domain/prompt-types';
import type { QualityEvent, StoredQualityEvent } from '../../domain/quality-event';
import type { DailyStatsRow, ScoreRow } from '../../domain/quality-stats';
import { percentile } from '../../domain/stats-math';

const DAY = (date: Date) => date.toISOString().slice(0, 10);

/**
 * One in-process implementation of every store port. It is the reference the
 * Postgres adapter is checked against (same contract tests), and the fastest
 * way to run the library in tests, demos and single-process tools.
 *
 * Every method is synchronous inside, with no `await` between a check and the
 * write it guards, so each write is atomic on the JS event loop, like the
 * transaction of the SQL adapter.
 */
export class InMemoryStore
  implements
    PromptStore,
    EvalRunStore,
    EvalSampleStore,
    QualityEventWriter,
    QualityStatsReader,
    AuditLog
{
  private readonly versions = new Map<string, PromptVersion & { retiredAt: Date | null }>();
  private readonly rolloutRows = new Map<string, PromptRollout>();
  private readonly runs: EvalRun[] = [];
  private readonly samples: Array<{ sample: EvalSample; at: Date; seq: number }> = [];
  private readonly events: StoredQualityEvent[] = [];
  private readonly audit: AuditRecord[] = [];
  private seq = 0;

  constructor(private readonly clock: Clock = systemClock) {}

  // -- audit ---------------------------------------------------------------

  private appendAudit(actorId: string, event: AuditEvent) {
    this.audit.push({ ...event, id: randomUUID(), actorId, createdAt: this.clock.now() });
  }

  async list(filter: { targetId?: string; action?: AuditAction; limit?: number } = {}) {
    return this.audit
      .filter(
        (row) =>
          (!filter.targetId || row.targetId === filter.targetId) &&
          (!filter.action || row.action === filter.action),
      )
      .map((row) => structuredClone(row))
      .reverse()
      .slice(0, filter.limit ?? 100);
  }

  // -- prompt store --------------------------------------------------------

  private meta(version: PromptVersion): PromptVersionMeta {
    const { body: _body, ...meta } = version;
    return { ...meta };
  }

  private nextVersionNo(key: string): number {
    let max = 0;
    for (const version of this.versions.values()) {
      if (version.key === key) max = Math.max(max, version.versionNo);
    }
    return max + 1;
  }

  private ensureRollout(key: string): PromptRollout {
    let row = this.rolloutRows.get(key);
    if (!row) {
      row = {
        key,
        followCode: true,
        stableVersionId: null,
        candidateVersionId: null,
        candidatePercent: 0,
        version: 1,
        updatedBy: null,
        updatedAt: this.clock.now(),
      };
      this.rolloutRows.set(key, row);
    }
    return row;
  }

  async rollouts() {
    return [...this.rolloutRows.values()]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((r) => ({ ...r }));
  }

  async rollout(key: string) {
    const row = this.rolloutRows.get(key);
    return row ? { ...row } : null;
  }

  async versionMetas(key?: string) {
    return [...this.versions.values()]
      .filter((version) => key === undefined || version.key === key)
      .sort((a, b) => (a.key === b.key ? b.versionNo - a.versionNo : a.key < b.key ? -1 : 1))
      .map((version) => this.meta(version));
  }

  async version(id: string) {
    const version = this.versions.get(id);
    if (!version) return null;
    const { retiredAt: _retiredAt, ...rest } = version;
    return { ...rest };
  }

  async previousStableId(key: string, excludeId: string | null) {
    const retired = [...this.versions.values()]
      .filter((v) => v.key === key && v.status === 'retired' && v.id !== excludeId)
      .sort((a, b) => {
        const at = a.retiredAt?.getTime() ?? Number.NEGATIVE_INFINITY;
        const bt = b.retiredAt?.getTime() ?? Number.NEGATIVE_INFINITY;
        return bt - at || b.versionNo - a.versionNo;
      });
    return retired[0]?.id ?? null;
  }

  async resolverSnapshot(): Promise<ResolverSnapshot> {
    const rollouts = [...this.rolloutRows.values()].map((r) => ({ ...r }));
    const served = new Set<string>();
    for (const r of rollouts) {
      if (r.candidateVersionId) served.add(r.candidateVersionId);
      if (!r.followCode && r.stableVersionId) served.add(r.stableVersionId);
    }
    const cached = (v: PromptVersion) => ({
      id: v.id,
      key: v.key,
      versionNo: v.versionNo,
      source: v.source,
      sha256: v.sha256,
    });
    return {
      rollouts,
      servedVersions: [...served].flatMap((id) => {
        const v = this.versions.get(id);
        return v ? [{ ...cached(v), body: v.body }] : [];
      }),
      codeVersions: [...this.versions.values()].filter((v) => v.source === 'code').map(cached),
    };
  }

  async createDraft(command: Parameters<PromptStore['createDraft']>[0]) {
    const versionNo = this.nextVersionNo(command.key);
    const version = {
      id: randomUUID(),
      key: command.key,
      versionNo,
      source: 'admin' as const,
      status: 'draft' as const,
      body: command.body,
      sha256: command.sha256,
      chars: command.body.length,
      note: command.note,
      baseVersionId: command.baseVersionId,
      createdBy: command.actorId,
      createdAt: this.clock.now(),
      retiredAt: null,
    };
    this.versions.set(version.id, version);
    this.appendAudit(command.actorId, command.audit(versionNo, version.id));
    return this.meta(version);
  }

  private setStatus(key: string, change: StatusChange) {
    const version = this.versions.get(change.versionId);
    if (!version || version.key !== key || version.status === change.status) return;
    version.status = change.status;
    if (change.status === 'retired') version.retiredAt = this.clock.now();
  }

  async writeRollout(key: string, command: Parameters<PromptStore['writeRollout']>[1]) {
    const row = this.ensureRollout(key);
    if (row.version !== command.expectedVersion) return false;
    const next: RolloutState = command.next;
    Object.assign(row, next, {
      version: row.version + 1,
      updatedBy: command.actorId,
      updatedAt: this.clock.now(),
    });
    for (const change of command.statusChanges) this.setStatus(key, change);
    this.appendAudit(command.actorId, command.audit);
    return true;
  }

  async syncCodeVersion(key: string, body: string, sha256: string) {
    const rollout = this.ensureRollout(key);
    const known = [...this.versions.values()].find(
      (v) => v.key === key && v.source === 'code' && v.sha256 === sha256,
    );
    if (known) return 'exists' as const;
    const follows = rollout.followCode;
    if (follows) {
      for (const v of this.versions.values()) {
        if (v.key === key && v.source === 'code' && v.status === 'live') {
          this.setStatus(key, { versionId: v.id, status: 'retired' });
        }
      }
    }
    const version = {
      id: randomUUID(),
      key,
      versionNo: this.nextVersionNo(key),
      source: 'code' as const,
      status: follows ? ('live' as const) : ('draft' as const),
      body,
      sha256,
      chars: body.length,
      note: 'Code default',
      baseVersionId: null,
      createdBy: null,
      createdAt: this.clock.now(),
      retiredAt: null,
    };
    this.versions.set(version.id, version);
    return 'inserted' as const;
  }

  // -- eval runs -----------------------------------------------------------

  private isActive(run: EvalRun) {
    return run.status === 'queued' || run.status === 'running';
  }

  private terminate(run: EvalRun, patch: Partial<EvalRun>) {
    Object.assign(run, patch, { status: patch.status ?? 'failed', finishedAt: this.clock.now() });
    this.appendAudit(run.createdBy, evalFinishedAudit(run));
  }

  private failStaleOf(cutoffs: StaleCutoffs, key: string | null): number {
    let failed = 0;
    for (const run of this.runs) {
      if (key !== null && run.key !== key) continue;
      const stale =
        (run.status === 'running' &&
          (run.startedAt ?? run.createdAt) < cutoffs.runningStartedBefore) ||
        (run.status === 'queued' && run.createdAt < cutoffs.queuedCreatedBefore);
      if (!stale) continue;
      this.terminate(run, { status: 'failed', failureReason: 'stale' });
      failed += 1;
    }
    return failed;
  }

  async insertQueued(command: Parameters<EvalRunStore['insertQueued']>[0]) {
    this.failStaleOf(command.stale, command.key);
    if (this.runs.some((run) => run.key === command.key && this.isActive(run))) return null;
    const run: EvalRun = {
      id: randomUUID(),
      key: command.key,
      candidateVersionId: command.candidateVersionId,
      baselineVersionId: command.baselineVersionId,
      status: 'queued',
      gate: null,
      inputs: null,
      failureReason: null,
      summary: null,
      createdBy: command.actorId,
      createdAt: this.clock.now(),
      startedAt: null,
      finishedAt: null,
    };
    this.runs.push(run);
    this.appendAudit(command.actorId, command.audit(run.id));
    return structuredClone(run);
  }

  async get(id: string) {
    const run = this.runs.find((r) => r.id === id);
    return run ? structuredClone(run) : null;
  }

  async claim(id: string) {
    const run = this.runs.find((r) => r.id === id);
    if (!run || run.status !== 'queued') return null;
    run.status = 'running';
    run.startedAt = this.clock.now();
    return structuredClone(run);
  }

  async finish(id: string, outcome: EvalOutcome) {
    const run = this.runs.find((r) => r.id === id);
    if (!run || run.status !== 'running') return false;
    this.terminate(run, {
      status: outcome.status,
      gate: outcome.gate,
      inputs: outcome.inputs,
      failureReason: outcome.failureReason,
      summary: structuredClone(outcome.summary),
    });
    return true;
  }

  async fail(id: string, reason: string) {
    const run = this.runs.find((r) => r.id === id);
    if (!run || !this.isActive(run)) return false;
    this.terminate(run, { status: 'failed', failureReason: reason });
    return true;
  }

  async failStale(cutoffs: StaleCutoffs) {
    return this.failStaleOf(cutoffs, null);
  }

  async latestRuns() {
    const latest = new Map<string, EvalRun>();
    for (const run of this.runs) latest.set(run.key, run); // insertion order = creation order
    return [...latest.values()].map((run) => structuredClone(run));
  }

  async latestRunOfCandidate(versionId: string) {
    const own = this.runs.filter((run) => run.candidateVersionId === versionId);
    const run = own[own.length - 1];
    return run ? structuredClone(run) : null;
  }

  // -- eval samples --------------------------------------------------------

  async add(batch: ReadonlyArray<{ sample: EvalSample; at: Date }>, keepPerKey: number) {
    for (const item of batch) {
      this.samples.push({ sample: structuredClone(item.sample), at: item.at, seq: this.seq++ });
    }
    for (const key of new Set(batch.map((item) => item.sample.promptKey))) {
      const own = this.samples
        .filter((row) => row.sample.promptKey === key)
        .sort((a, b) => b.at.getTime() - a.at.getTime() || b.seq - a.seq);
      for (const stale of own.slice(keepPerKey)) {
        this.samples.splice(this.samples.indexOf(stale), 1);
      }
    }
  }

  async newest(key: string, limit: number) {
    return this.samples
      .filter((row) => row.sample.promptKey === key)
      .sort((a, b) => b.at.getTime() - a.at.getTime() || b.seq - a.seq)
      .slice(0, limit)
      .map((row) => structuredClone(row.sample));
  }

  // -- quality events ------------------------------------------------------

  async write(batch: readonly StoredQualityEvent[]) {
    for (const item of batch) this.events.push(structuredClone(item));
  }

  private traffic(query: { since: Date; until: Date; operation?: string }) {
    return this.events.filter(
      ({ event, at }) =>
        at >= query.since &&
        at < query.until &&
        !isEvalOperation(event.operation) &&
        (!query.operation || event.operation === query.operation),
    );
  }

  private versionLabel(event: QualityEvent): string | null {
    const known = event.promptVersionId ? this.versions.get(event.promptVersionId) : undefined;
    if (known) return `v${known.versionNo}${event.promptSha12 ? `:${event.promptSha12}` : ''}`;
    return event.promptSha12 ?? null;
  }

  private groupOf(event: QualityEvent, groupBy: StatsQuery['groupBy']): string {
    if (groupBy === 'model') return event.model ?? 'unknown';
    if (groupBy === 'prompt_version') return this.versionLabel(event) ?? 'unversioned';
    return 'all';
  }

  async daily(query: StatsQuery): Promise<DailyStatsRow[]> {
    const rows = new Map<string, { row: DailyStatsRow; latencies: number[] }>();
    for (const { event, at } of this.traffic(query)) {
      if (event.stage !== 'call' && event.stage !== 'validation') continue;
      const group = this.groupOf(event, query.groupBy);
      const key = `${event.operation}|${DAY(at)}|${group}`;
      let entry = rows.get(key);
      if (!entry) {
        entry = {
          latencies: [],
          row: {
            operation: event.operation,
            day: DAY(at),
            group,
            calls: 0,
            errors: 0,
            retries: 0,
            withAttempt: 0,
            latencyP50Ms: null,
            latencyP95Ms: null,
            validations: 0,
            validationInvalid: 0,
            validationRetries: 0,
            callInvalid: 0,
          },
        };
        rows.set(key, entry);
      }
      const { row } = entry;
      if (event.stage === 'validation') {
        row.validations += 1;
        if (event.outcome !== 'ok') row.validationInvalid += 1;
        if (event.outcome === 'retry') row.validationRetries += 1;
        continue;
      }
      row.calls += 1;
      if (event.outcome === 'error' || event.outcome === 'timeout') row.errors += 1;
      if (event.outcome === 'invalid_output') row.callInvalid += 1;
      if (event.attempt != null) {
        row.withAttempt += 1;
        if (event.attempt > 1) row.retries += 1;
      }
      if (event.latencyMs != null) entry.latencies.push(event.latencyMs);
    }
    return [...rows.values()].map(({ row, latencies }) => ({
      ...row,
      latencyP50Ms: percentile(latencies, 0.5),
      latencyP95Ms: percentile(latencies, 0.95),
    }));
  }

  async scores(query: StatsQuery): Promise<ScoreRow[]> {
    const out: ScoreRow[] = [];
    let index = 0;
    for (const { event, at } of this.traffic(query)) {
      index += 1;
      if (event.score == null || (event.stage !== 'validation' && event.stage !== 'judge'))
        continue;
      out.push({
        operation: event.operation,
        day: DAY(at),
        group: this.groupOf(event, query.groupBy),
        value: event.score,
        cluster: event.subjectRef ?? `event:${index}`,
      });
    }
    return out;
  }

  async windowLatency(query: { since: Date; until: Date }) {
    const byOperation = new Map<string, number[]>();
    for (const { event } of this.traffic(query)) {
      if (event.stage !== 'call' || event.latencyMs == null) continue;
      byOperation.set(event.operation, [
        ...(byOperation.get(event.operation) ?? []),
        event.latencyMs,
      ]);
    }
    return [...byOperation].map(([operation, values]) => ({
      operation,
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
    }));
  }

  async codes(query: { operation: string; previousSince: Date; since: Date; until: Date }) {
    const counts = new Map<string, CodeCount>();
    const totals = new Map<string, StageTotal>();
    const events = this.traffic({
      since: query.previousSince,
      until: query.until,
      operation: query.operation,
    });
    for (const { event, at } of events) {
      if (event.stage !== 'call' && event.stage !== 'validation') continue;
      const period = at >= query.since ? ('current' as const) : ('previous' as const);
      const totalKey = `${event.stage}|${period}`;
      const total = totals.get(totalKey) ?? { stage: event.stage, period, count: 0 };
      total.count += 1;
      totals.set(totalKey, total);
      // A code counts once per event, like `unnest` over a distinct code array.
      for (const code of new Set(event.codes ?? [])) {
        const key = `${event.stage}|${period}|${code}`;
        const entry = counts.get(key) ?? { code, stage: event.stage, period, count: 0 };
        entry.count += 1;
        counts.set(key, entry);
      }
    }
    return { counts: [...counts.values()], totals: [...totals.values()] };
  }

  async liveVersions(query: { since: Date }) {
    const latest = new Map<string, { at: Date; version: string }>();
    for (const { event, at } of this.events) {
      if (event.stage !== 'call' || !event.promptSha12 || at < query.since) continue;
      if (isEvalOperation(event.operation)) continue;
      const seen = latest.get(event.operation);
      if (seen && seen.at > at) continue;
      latest.set(event.operation, { at, version: this.versionLabel(event) ?? event.promptSha12 });
    }
    return [...latest].map(([operation, { version }]) => ({ operation, version }));
  }
}
