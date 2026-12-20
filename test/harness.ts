import { DEMO_DEFAULTS, demoSmokeInputs, demoValidators } from '../examples/demo-prompts';
import {
  type CodeTextCatalog,
  type EvalGateThresholds,
  InMemoryStore,
  type Logger,
  type MockModelClient,
  type MockModelOptions,
  createCodeTextCatalog,
  createDeferredQueue,
  createEvalRunService,
  createEvalRunner,
  createJsonSchemaLiteCompiler,
  createMockModelClient,
  createPromptRegistryService,
  createPromptResolver,
  syncCodeDefaults,
} from '../src';

export class FakeClock {
  private ms: number;
  constructor(iso = '2026-12-20T10:00:00.000Z') {
    this.ms = Date.parse(iso);
  }
  now = () => new Date(this.ms);
  advance(ms: number) {
    this.ms += ms;
  }
}

export interface LogLine {
  level: 'info' | 'warn' | 'error';
  message: string;
  context?: Record<string, unknown>;
}

export function recordingLogger() {
  const lines: LogLine[] = [];
  const logger: Logger = {
    info: (message, context) => void lines.push({ level: 'info', message, context }),
    warn: (message, context) => void lines.push({ level: 'warn', message, context }),
    error: (message, context) => void lines.push({ level: 'error', message, context }),
  };
  return { lines, logger };
}

export const ADMIN = 'admin-1';

/** The whole registry wired on the in-memory store, a mock model and a fake clock. */
export async function createHarness(
  options: {
    model?: MockModelOptions;
    limits?: object;
    gate?: Partial<EvalGateThresholds>;
    smokeInputs?: typeof demoSmokeInputs;
    signal?: AbortSignal;
  } = {},
) {
  const clock = new FakeClock();
  const store = new InMemoryStore(clock);
  const { lines, logger } = recordingLogger();
  const catalog: CodeTextCatalog = createCodeTextCatalog(DEMO_DEFAULTS);
  const resolver = createPromptResolver({ store, logger });
  const registry = createPromptRegistryService({
    store,
    evals: store,
    catalog,
    invalidate: () => resolver.invalidate(),
  });
  const queue = createDeferredQueue();
  const evalService = createEvalRunService({ store, catalog, runs: store, queue, clock, logger });
  const model: MockModelClient = createMockModelClient(options.model);
  const runner = createEvalRunner({
    runs: store,
    samples: store,
    versions: store,
    model,
    formats: createJsonSchemaLiteCompiler(),
    smokeInputs: options.smokeInputs ?? demoSmokeInputs,
    validators: demoValidators,
    clock,
    logger,
    limits: options.limits,
    // The fixtures run on a handful of inputs; the minimum sample has its own test.
    gate: { minAnsweredPerArm: 1, ...options.gate },
    signal: options.signal,
  });
  queue.bind((id) => runner.run(id));
  await syncCodeDefaults({ catalog, store, logger });
  await resolver.refresh();

  /** Creates a draft with `suffix` appended to the current code text. */
  async function draft(key: string, suffix = '\nBe concise.', note: string | null = null) {
    const base = catalog.codeText(key)?.text ?? '';
    return registry.createDraft(ADMIN, key, {
      body: `${base}${suffix}`,
      note,
      baseVersionId: null,
    });
  }

  /** Starts an eval of the candidate and runs it to the end. */
  async function evaluate(key: string, candidateVersionId: string) {
    const run = await evalService.start(ADMIN, key, { candidateVersionId });
    await queue.drain();
    return store.get(run.id) as Promise<NonNullable<Awaited<ReturnType<typeof store.get>>>>;
  }

  return {
    clock,
    store,
    lines,
    logger,
    catalog,
    resolver,
    registry,
    queue,
    evalService,
    model,
    runner,
    draft,
    evaluate,
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** A mock model that answers every call with a valid summary/classification object. */
export const validAnswers: MockModelOptions['respond'] = (request) =>
  request.promptKey.startsWith('classify_ticket')
    ? { kind: 'answer', output: { category: 'bug', urgent: false } }
    : request.mode.kind === 'text'
      ? { kind: 'answer', output: 'One sentence summary.' }
      : { kind: 'answer', output: { summary: 'Short summary.', sentiment: 'neutral' } };
