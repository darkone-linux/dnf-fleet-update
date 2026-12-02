// Test doubles for the engine ports (`src/engine/ports.ts`).
//
// Deterministic by construction: no process, no timer, no network. Strict too:
// an unscripted command or an unanswered question fails the test, never passes.

import { relative } from "node:path";
import { AiAnalyses } from "../ai/analysis.ts";
import { AiToolSession } from "../ai/server.ts";
import { AiSuggestions } from "../ai/suggestions.ts";
import { AiGate, QuestionQueue, type RunContext } from "../engine/context.ts";
import { RunFlow } from "../engine/flow.ts";
import { KnownErrors, type Signature } from "../engine/known-errors.ts";
import { serial } from "../engine/pool.ts";
import {
  type Clock,
  type CommandResult,
  type CommandRunner,
  type CommandSpec,
  type DeploymentStore,
  type EngineContext,
  type EventChannel,
  type Excerpt,
  type LocalHost,
  type LockAttempt,
  type LockHolder,
  type LogName,
  logFileName,
  type OutputLine,
  parseLogFileName,
  type RunLock,
  type RunOptions,
  type RunStore,
  type SavedRun,
  type SourceFiles,
  type SuggestionFile,
  type SuggestionFiles,
  type ToolEndpoint,
  type ToolHandler,
  type ToolServer,
} from "../engine/ports.ts";
import type { Event, RunInfo } from "../model/events.ts";
import {
  DEFAULT_AI,
  DEFAULT_DIAGNOSTICS,
  DEFAULT_PRESENCE,
  DEFAULT_REPAIR,
  DEFAULT_TIMEOUTS,
  DEFAULTS,
  type RunParams,
} from "../model/params.ts";
import { initialPersisted, type PersistedState, persist } from "../model/persist.ts";
import { fail, ok, type Result } from "../model/result.ts";

/** Reply for the first command whose argv starts with `match`, or satisfies it. */
export interface CommandScript {
  match: readonly string[] | ((argv: readonly string[]) => boolean);
  output?: readonly OutputLine[];
  exitCode?: number;
  timedOut?: boolean;
  durationMs?: number;

  /** Consumed by its first use: a later matching script answers the next calls. */
  once?: boolean;

  /** When the command starts: abort the run, move the clock. */
  onRun?: (spec: CommandSpec) => void;

  /** Holds the command until resolved; an abort meanwhile ends it by SIGTERM, like the runner. */
  gate?: Promise<void>;
}

export class FakeCommands implements CommandRunner {
  readonly calls: CommandSpec[] = [];
  private readonly used = new Set<CommandScript>();

  constructor(private readonly scripts: readonly CommandScript[] = []) {}

  async run(spec: CommandSpec, options: RunOptions = {}): Promise<CommandResult> {
    const { signal, onLine } = options;
    signal?.throwIfAborted();
    this.calls.push(spec);
    const script = this.scripts.find(
      (candidate) =>
        !this.used.has(candidate) &&
        (typeof candidate.match === "function"
          ? candidate.match(spec.argv)
          : candidate.match.every((arg, index) => spec.argv[index] === arg)),
    );
    if (!script) throw new Error(`unscripted command: ${spec.argv.join(" ")}`);
    if (script.once) this.used.add(script);

    script.onRun?.(spec);
    for (const line of script.output ?? []) onLine?.(line);
    if (script.gate !== undefined && !signal?.aborted) {
      const aborted = new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await Promise.race([script.gate, aborted]);
    }
    if (signal?.aborted) {
      return { exitCode: null, signal: "SIGTERM", timedOut: false, durationMs: 0 };
    }

    const timedOut = script.timedOut ?? false;
    return {
      exitCode: timedOut ? null : (script.exitCode ?? 0),
      signal: timedOut ? "SIGKILL" : null,
      timedOut,
      durationMs: script.durationMs ?? 0,
    };
  }
}

interface Sleeper {
  at: number;
  resolve: () => void;
}

/** Time moves only through `advance`: a ten-minute rollback wait takes no real time. */
export class FakeClock implements Clock {
  private current = 0;
  private sleepers: Sleeper[] = [];

  now(): number {
    return this.current;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const sleeper: Sleeper = { at: this.current + ms, resolve };
      this.sleepers.push(sleeper);
      signal?.addEventListener(
        "abort",
        () => {
          this.sleepers = this.sleepers.filter((other) => other !== sleeper);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }

  /** Releases every sleeper due by the new time, earliest first. */
  advance(ms: number): void {
    this.current += ms;
    const due = this.sleepers.filter((sleeper) => sleeper.at <= this.current);
    this.sleepers = this.sleepers.filter((sleeper) => sleeper.at > this.current);
    for (const sleeper of due.sort((a, b) => a.at - b.at)) sleeper.resolve();
  }
}

/** Records the stream; answers come from a fixed table keyed by `ask` id. */
export class RecordingChannel implements EventChannel {
  readonly events: Event[] = [];

  /** Folded as it records: a test reads the same state the run would. */
  persisted: PersistedState = initialPersisted();

  constructor(private readonly answers: Readonly<Record<string, string>> = {}) {}

  emit(event: Event): void {
    this.events.push(event);
    this.persisted = persist(this.persisted, event);
  }

  answer(id: string): Promise<string> {
    const value = this.answers[id];
    return value === undefined
      ? Promise.reject(new Error(`unanswered question: ${id}`))
      : Promise.resolve(value);
  }
}

/** Run directory in memory; logs keyed like their file names, `<host>.<phase>` or `<phase>`. */
export class MemoryRunStore implements RunStore {
  readonly events: Event[] = [];
  readonly logs = new Map<string, string[]>();
  readonly patches = new Map<string, string[]>();
  state: PersistedState | undefined;
  stateWrites = 0;
  report: string | undefined;

  constructor(readonly id: string) {}

  appendEvent(event: Event): void {
    this.events.push(event);
  }

  writeState(state: PersistedState): void {
    this.state = structuredClone(state);
    this.stateWrites += 1;
  }

  appendLog(name: LogName, line: string): void {
    const key = logFileName(name);
    this.logs.set(key, [...(this.logs.get(key) ?? []), line]);
  }

  writePatch(host: string, tree: string, lines: readonly string[]): string {
    const key = logFileName({ host, phase: tree });
    this.patches.set(key, [...lines]);
    return `/deployments/${this.id}/logs/${key}.patch`;
  }

  writeReport(markdown: string): void {
    this.report = markdown;
  }

  outLink(host: string): string {
    return `/deployments/${this.id}/gcroots/${host}`;
  }

  logNames(): LogName[] {
    return [...this.logs.keys()].sort().flatMap((key) => parseLogFileName(key) ?? []);
  }

  readLog(name: LogName, lines: number): Promise<Excerpt> {
    const held = this.logs.get(logFileName(name)) ?? [];
    const kept = lines <= 0 ? [] : held.slice(-lines);
    return Promise.resolve({ lines: kept, dropped: held.length - kept.length });
  }
}

/** Files a test lets the AI read, keyed by the path the tool asks for. */
export class MemorySources implements SourceFiles {
  readonly reads: string[] = [];
  readonly writes: { path: string; content: string }[] = [];
  private readonly files: Record<string, string[]>;

  constructor(files: Readonly<Record<string, string[]>> = {}) {
    this.files = { ...files };
  }

  write(path: string, content: string): Promise<Result<void>> {
    this.writes.push({ path, content });
    this.files[path] = content.split("\n");
    return Promise.resolve(ok(undefined));
  }

  read(path: string, lines: number): Promise<Result<Excerpt>> {
    this.reads.push(path);
    const held = this.files[path];
    if (held === undefined) return Promise.resolve(fail(`no such file: ${path}`));
    const kept = lines <= 0 ? [] : held.slice(0, lines);
    return Promise.resolve(ok({ lines: kept, dropped: held.length - kept.length }));
  }

  text(path: string): Promise<Result<string>> {
    const held = this.files[path];
    return Promise.resolve(
      held === undefined ? fail(`no such file: ${path}`) : ok(held.join("\n")),
    );
  }

  /** Paths held at or under `path`, sorted. */
  private under(path: string): string[] {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    return Object.keys(this.files)
      .filter((key) => key === path || key.startsWith(prefix))
      .sort();
  }

  list(path: string, limit: number): Promise<Result<Excerpt>> {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    const names = new Set<string>();
    for (const key of this.under(path)) {
      const [head = "", ...rest] = key.slice(prefix.length).split("/");
      if (head !== "") names.add(rest.length > 0 ? `${head}/` : head);
    }
    if (names.size === 0) return Promise.resolve(fail(`not a directory: ${path}`));
    const kept = [...names].slice(0, limit);
    return Promise.resolve(ok({ lines: kept, dropped: names.size - kept.length }));
  }

  /** Paths shown relative to the workspace `/ws`, as the real adapter shows them. */
  search(pattern: string, path: string, limit: number): Promise<Result<Excerpt>> {
    const needle = pattern.toLowerCase();
    const hits: string[] = [];
    let dropped = 0;
    for (const key of this.under(path)) {
      for (const [index, line] of (this.files[key] ?? []).entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        if (hits.length < limit) hits.push(`${relative("/ws", key)}:${index + 1}: ${line.trim()}`);
        else dropped += 1;
      }
    }
    return Promise.resolve(ok({ lines: hits, dropped }));
  }
}

/** Suggestion files a test starts from, by slug; what the run wrote lands here too. */
export class MemorySuggestions implements SuggestionFiles {
  readonly files: Map<string, string>;

  constructor(files: Readonly<Record<string, string>> = {}) {
    this.files = new Map(Object.entries(files));
  }

  list(): Promise<SuggestionFile[]> {
    const slugs = [...this.files.keys()].sort();
    return Promise.resolve(slugs.map((slug) => ({ slug, text: this.files.get(slug) ?? "" })));
  }

  read(slug: string): Promise<string | undefined> {
    return Promise.resolve(this.files.get(slug));
  }

  write(slug: string, text: string): Promise<Result<void>> {
    this.files.set(slug, text);
    return Promise.resolve(ok(undefined));
  }
}

/** Every run starts at the same date: a second run of the same mode is refused, like on disk. */
export class MemoryDeploymentStore implements DeploymentStore {
  readonly runs: MemoryRunStore[] = [];

  /** What `--resume` finds: set by a test, else the last run this store created. */
  saved: SavedRun | undefined;

  create(mode: RunInfo["mode"]): MemoryRunStore {
    const id = `20260917T020000Z-${mode}`;
    if (this.runs.some((run) => run.id === id)) throw new Error(`run exists: ${id}`);
    const run = new MemoryRunStore(id);
    this.runs.push(run);
    return run;
  }

  last(): SavedRun | undefined {
    if (this.saved !== undefined) return this.saved;
    const run = this.runs.at(-1);
    if (run === undefined) return undefined;
    return {
      id: run.id,
      ...(run.state === undefined ? {} : { state: JSON.stringify(run.state) }),
    };
  }
}

/**
 * Free unless a holder is given: busy until a signal it answers to, listed in
 * `diesOn`, has been sent.
 */
export class FakeLock implements RunLock {
  held = false;
  readonly signals: string[] = [];
  private holder: LockHolder | undefined;

  constructor(
    holder?: LockHolder,
    private readonly diesOn: readonly ("SIGTERM" | "SIGKILL")[] = [],
  ) {
    this.holder = holder;
  }

  acquire(): LockAttempt {
    if (this.holder !== undefined) return { kind: "busy", holder: this.holder };
    if (this.held) throw new Error("lock already held by this process");
    this.held = true;
    return { kind: "acquired" };
  }

  stopHolder(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
    this.signals.push(`${signal} ${pid}`);
    if (this.holder === undefined) return false;
    if (this.diesOn.includes(signal)) this.holder = undefined;
    return true;
  }

  release(): void {
    this.held = false;
  }
}

/** No socket: the test calls the handler the run registered, directly. */
export class MemoryToolServer implements ToolServer {
  handle?: ToolHandler;
  starts = 0;
  stops = 0;

  start(handle: ToolHandler): Promise<ToolEndpoint> {
    this.handle = handle;
    this.starts += 1;
    return Promise.resolve({ url: "http://127.0.0.1:9/mcp", token: `token-${this.starts}` });
  }

  stop(): Promise<void> {
    this.handle = undefined;
    this.stops += 1;
    return Promise.resolve();
  }
}

export class FakeLocalHost implements LocalHost {
  constructor(
    private readonly name: string,
    private readonly ipv4: readonly string[] = [],
  ) {}

  hostname(): string {
    return this.name;
  }

  addresses(): string[] {
    return [...this.ipv4];
  }
}

export interface FakeContext extends EngineContext {
  commands: FakeCommands;
  clock: FakeClock;
  events: RecordingChannel;
  abort: AbortController;
}

/** A full context of fakes; the test keeps typed handles to script and inspect them. */
export function fakeContext(
  options: { commands?: CommandScript[]; answers?: Record<string, string> } = {},
): FakeContext {
  const abort = new AbortController();
  return {
    commands: new FakeCommands(options.commands),
    clock: new FakeClock(),
    events: new RecordingChannel(options.answers),
    signal: abort.signal,
    abort,
  };
}

/** Built-in defaults of an unattended full run; tests override what they exercise. */
export function testParams(overrides: Partial<RunParams> = {}): RunParams {
  return {
    deploymentOrder: DEFAULTS.deploymentOrder,
    criticalProfiles: DEFAULTS.criticalProfiles,
    currentZoneBefore: true,
    dnfFlake: true,
    consumerFlake: true,
    dnfMessage: DEFAULTS.dnfMessage,
    consumerMessage: "chore(update): full fleet",
    aiCommitMessage: false,
    buildOnly: false,
    skipTest: false,
    skipSwitch: false,
    distributedBuild: true,
    resume: false,
    interactive: false,
    stopLoss: false,
    ui: false,
    sendReport: false,
    aiModel: DEFAULTS.aiModel,
    aiAnalysis: DEFAULTS.aiAnalysis,
    aiErrorAction: DEFAULTS.aiErrorAction,
    maxParallel: DEFAULTS.maxParallel,
    rollbackTimeout: DEFAULTS.rollbackTimeout,
    timeouts: DEFAULT_TIMEOUTS,
    pingInterval: DEFAULTS.pingInterval,

    // Back to back: a step test asserts its outcome, not the probe pacing.
    presence: { ...DEFAULT_PRESENCE, spacingMs: 0 },
    diagnostics: DEFAULT_DIAGNOSTICS,
    repair: DEFAULT_REPAIR,
    ai: DEFAULT_AI,
    ...overrides,
  };
}

export interface FakeRunContext extends RunContext {
  commands: FakeCommands;
  clock: FakeClock;
  events: RecordingChannel;
  run: MemoryRunStore;
  sources: MemorySources;
  suggestionFiles: MemorySuggestions;
  toolServer: MemoryToolServer;
  local: FakeLocalHost;
}

export interface FakeRunOptions {
  commands?: CommandScript[];

  /** Signature table of the run; the real one by default. */
  signatures?: Signature[];
  answers?: Record<string, string>;
  params?: Partial<RunParams>;

  /** Files the AI may read, by the path the tool asks for. */
  sources?: Record<string, string[]>;

  /** Suggestion files already there, by slug. */
  suggestions?: Record<string, string>;
  codev?: boolean;
  hostname?: string;
  addresses?: string[];
}

/** Workspace `/ws`, deployment host `deployer` outside the fleet unless told otherwise. */
export function fakeRunContext(options: FakeRunOptions = {}): FakeRunContext {
  const flow = new RunFlow();
  const events = new RecordingChannel(options.answers);
  return {
    commands: new FakeCommands(options.commands),
    clock: new FakeClock(),
    events,
    signal: flow.now,
    flow,
    params: testParams(options.params),
    workspace: "/ws",
    codev: options.codev ?? false,
    local: new FakeLocalHost(options.hostname ?? "deployer", options.addresses ?? []),
    run: new MemoryRunStore("20260917T020000Z-full"),
    sources: new MemorySources(options.sources),
    toolServer: new MemoryToolServer(),
    questions: new QuestionQueue(),
    known: new KnownErrors(options.signatures),
    ai: new AiGate(),
    state: () => events.persisted,
    tools: new AiToolSession(),
    analyses: new AiAnalyses(),
    suggestionFiles: new MemorySuggestions(options.suggestions),
    suggestions: new AiSuggestions(),
    repaired: new Map(),
    repairing: new Map(),
    subjects: new Map(),
    repairTurn: serial(),
    startedAt: 0,
  };
}

/** Feed lines as `level message`, or `level host: message`. */
export function feed(events: readonly Event[]): string[] {
  return events.flatMap((event) =>
    event.kind === "log"
      ? [`${event.level} ${event.host === undefined ? "" : `${event.host}: `}${event.message}`]
      : [],
  );
}

/** Lets every pending promise chain settle; no timer, no wall clock. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Awaits `promise` while moving the clock by `stepMs`: retry loops and rollback waits. */
export async function drive<T>(clock: FakeClock, promise: Promise<T>, stepMs: number): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });

  // Rejection observed here, delivered to the caller by the return below.
  tracked.catch(() => undefined);
  for (let round = 0; round < 10_000 && !settled; round += 1) {
    await flush();
    if (!settled) clock.advance(stepMs);
  }
  return tracked;
}
