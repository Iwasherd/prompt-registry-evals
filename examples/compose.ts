import {
  type AuditLog,
  type Clock,
  type EvalJobQueue,
  type EvalRunStore,
  type EvalSampleStore,
  type Logger,
  type ModelClient,
  type PromptStore,
  type QualityEventWriter,
  type QualityStatsReader,
  createBufferedQualityEventSink,
  createCallObserver,
  createCodeTextCatalog,
  createEvalRunService,
  createEvalRunner,
  createEvalSampleRecorder,
  createJsonSchemaLiteCompiler,
  createPromptExecutor,
  createPromptRegistryService,
  createPromptResolver,
  createQualityAlarmService,
  createQualityStatsService,
  silentLogger,
  syncCodeDefaults,
  systemClock,
} from '../src';
import { DEMO_DEFAULTS, demoSmokeInputs, demoValidators } from './demo-prompts';

export type AllStores = PromptStore &
  EvalRunStore &
  EvalSampleStore &
  QualityEventWriter &
  QualityStatsReader &
  AuditLog;

/**
 * The composition root: the only place that knows which adapter backs which
 * port. Everything else in `src/` depends on the interfaces in
 * `application/ports.ts`.
 */
export async function composeRegistry(deps: {
  store: AllStores;
  model: ModelClient;
  clock?: Clock;
  logger?: Logger;
  /** How a queued eval run reaches the runner. Default: run it right after the request. */
  queue?: EvalJobQueue;
  random?: () => number;
}) {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? silentLogger;
  const { store, model } = deps;
  const catalog = createCodeTextCatalog(DEMO_DEFAULTS);

  const resolver = createPromptResolver({ store, logger });
  const registry = createPromptRegistryService({
    store,
    evals: store,
    catalog,
    invalidate: () => resolver.invalidate(),
  });

  const runner = createEvalRunner({
    runs: store,
    samples: store,
    versions: store,
    model,
    formats: createJsonSchemaLiteCompiler(),
    smokeInputs: demoSmokeInputs,
    validators: demoValidators,
    // The demo keys have 1-2 smoke inputs (2-4 answered calls per arm); a real deployment keeps the default of 10.
    gate: { minAnsweredPerArm: 2 },
    clock,
    logger,
  });
  const queue: EvalJobQueue = deps.queue ?? {
    enqueue: async (runId) => {
      setTimeout(() => void runner.run(runId), 0);
    },
  };
  const evals = createEvalRunService({ store, catalog, runs: store, queue, clock, logger });

  const events = createBufferedQualityEventSink({ writer: store, clock });
  const samples = createEvalSampleRecorder({
    store,
    clock,
    random: deps.random ?? Math.random,
  });
  const executor = createPromptExecutor({
    resolver,
    model,
    observe: createCallObserver(events),
    samples,
    clock,
  });

  const stats = createQualityStatsService({ reader: store, clock });
  const alarms = createQualityAlarmService({
    reader: store,
    notifier: {
      configured: () => true,
      send: async (alarm) => {
        logger.warn('quality alarm', { ...alarm });
      },
    },
    clock,
    logger,
  });

  await syncCodeDefaults({ catalog, store, logger });
  await resolver.refresh();

  return {
    catalog,
    resolver,
    registry,
    evals,
    runner,
    executor,
    stats,
    alarms,
    audit: store as AuditLog,
    events,
    samples,
    async close() {
      resolver.stop();
      await events.close();
      await samples.close();
    },
  };
}

export type Registry = Awaited<ReturnType<typeof composeRegistry>>;
