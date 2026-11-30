// Step 3, build (spec § Étapes, § Exécution): one evaluation, then one build
// per host as soon as its derivation is known, presence pinged meanwhile.

import type { HostState } from "../../model/events.ts";
import { BuildFailures, type FailedBuild } from "../build-failures.ts";
import { handOffBuilds } from "../build-handoff.ts";
import { collect } from "../collect.ts";
import {
  buildDerivation,
  copyDerivation,
  dropBuildLinks,
  locateCache,
  onHost,
  type Target,
} from "../commands/host.ts";
import { buildHost, evalHosts } from "../commands/nix.ts";
import { gitAddAll, justClean } from "../commands/workspace.ts";
import {
  ask,
  emit,
  gitTrees,
  log,
  type RepairSession,
  type RunContext,
  YES_NO,
} from "../context.ts";
import { decideFailure, type Hosts } from "../decisions.ts";
import { describeFailure, errorLines, execute, succeeded } from "../exec.ts";
import { type SourceSeeder, sourceSeeder } from "../flake-sources.ts";
import type { HostEntry, HostTable } from "../hosts.ts";
import type { KnownError } from "../known-errors.ts";
import { type Location, parseLocation } from "../locate.ts";
import {
  errorSummary,
  failedDerivation,
  missedFetch,
  parseEvalJob,
  parseNixLog,
  STORE_PATH,
  stripAnsi,
} from "../nix-output.ts";
import type { CommandSpec } from "../ports.ts";
import type { Presence } from "../presence.ts";
import { readRevisions } from "./select.ts";
import { endStep } from "./step.ts";

export interface BuildOutcome {
  /** Evaluation warnings, deduplicated, for the report. */
  warnings: string[];

  /** Hosts this run evaluated: `0` when a resume reused every path. */
  evaluated: number;

  /** `nix-eval-jobs` failed and hosts got no result: nothing to decide per host. */
  evaluationFailed: boolean;
}

const EVAL_WARNING = /^(evaluation )?warning:/;

/** Holds its closure, nothing left but activation: a resume counts it as built. */
const HOLDS_ITS_PATH: readonly HostState[] = ["built", "ready", "tested"];

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

interface Job {
  drvPath: string;
  outPath: string;
}

interface Built {
  /** Printed by `--print-out-paths`; the evaluated output path otherwise. */
  path?: string;

  /** Set: the build failed, this is its reason. */
  note?: string;

  /** Error lines behind the reason, kept for the diagnosis of the host. */
  excerpt?: string[];

  /** Trap recognised behind the failure: decides instead of the question. */
  known?: KnownError;

  /** Derivation that failed by itself, behind the reason: it fails the same anywhere. */
  derivation?: string;

  /** `derivation` is a fetch the builder's network missed: elsewhere it may pass. */
  fetchMissed?: boolean;

  /** Failure taken from another host's build: no trace of its own. */
  inherited?: boolean;
  durationMs: number;
}

/** Said as soon as nix reports it, before the build ends: hosts waiting on it stop. */
type OnFailed = (failure: Omit<FailedBuild, "host">) => void;

/** One `nix build`, here or on a builder: its log to the host, its reason on failure. */
async function runBuild(
  context: RunContext,
  name: string,
  spec: CommandSpec,
  signal: AbortSignal,
  record: OnFailed,
): Promise<Built> {
  let lastError: string | undefined;
  let lastErrorLines: string[] | undefined;

  // First derivation failed by itself: the cause, not the `dependency failed`
  // chain nix then reports up to the toplevel (spec § Erreurs et réparations).
  let cause: { drv: string; note: string; lines: string[]; fetchMissed: boolean } | undefined;
  const output = (line: string) =>
    emit(context, { kind: "host.output", host: name, phase: "build", line });

  const execution = await execute(context, spec, {
    signal,
    retryable: true,
    onLine: ({ stream, line }) => {
      if (stream === "stdout") return;
      const entry = parseNixLog(line);
      switch (entry?.kind) {
        case undefined:
          return;
        case "activity":
        case "line":
        case "raw":
          return output(entry.text);
        case "phase":
          return output(`phase ${entry.phase}`);
        case "warning":
          return output(`warning: ${entry.message}`);
        case "error": {
          lastError = errorSummary(entry.message);
          lastErrorLines = entry.message.split("\n");
          const drv = failedDerivation(entry.message);
          if (cause === undefined && drv !== undefined) {
            const fetchMissed = missedFetch(entry.message);
            cause = { drv, note: lastError, lines: lastErrorLines, fetchMissed };

            // A missed fetch says nothing of the other hosts: a FOD sits in every closure.
            if (!fetchMissed) record({ drv, note: lastError, excerpt: lastErrorLines });
          }
          for (const text of lastErrorLines) output(text);
          return;
        }
      }
    },
  });
  const { durationMs } = execution.result;
  if (succeeded(execution.result)) {
    return {
      path: execution.stdout.find((line) => STORE_PATH.test(line.trim()))?.trim(),
      durationMs,
    };
  }
  return {
    note: cause?.note ?? lastError ?? describeFailure(execution),
    excerpt: cause?.lines ?? lastErrorLines ?? errorLines(execution),
    ...(execution.known === undefined ? {} : { known: execution.known }),
    ...(cause === undefined ? {} : { derivation: cause.drv }),
    ...(cause?.fetchMissed ? { fetchMissed: true } : {}),
    durationMs,
  };
}

/**
 * Build on the elected builder (spec § Substituteurs et plomberie de build):
 * derivation copied over, built there, result left in its store for the
 * publication. `undefined`: the builder could not, and said why.
 */
async function delegate(
  context: RunContext,
  name: string,
  builder: string,
  job: Job,
  seeder: SourceSeeder,
  signal: AbortSignal,
  record: OnFailed,
): Promise<Built | undefined> {
  const { timeouts } = context.params;
  const give = (note: string): undefined => {
    log(context, "warn", `builder ${builder}: ${note}, building here`, name);
    return undefined;
  };

  // Before the copy: a source the builder holds is one the copy skips.
  await seeder.seed(builder, job.drvPath, name);
  if (signal.aborted) return undefined;

  const copied = await execute(context, copyDerivation(builder, job.drvPath, timeouts), {
    signal,
    retryable: true,
    onLine: ({ line }) => emit(context, { kind: "host.output", host: name, phase: "build", line }),
  });
  if (signal.aborted) return undefined;
  if (!succeeded(copied.result)) {
    return give(`derivation not copied: ${describeFailure(copied)}`);
  }

  const target: Target = { host: builder, local: false };
  const built = await runBuild(
    context,
    name,
    onHost(target, buildDerivation(job.drvPath, name, timeouts), timeouts),
    signal,
    record,
  );
  if (signal.aborted || built.note === undefined) return built;

  // The derivation failed, not the delegation: the same build fails here too.
  // A missed fetch excepted: the builder's network failed, not the derivation.
  if (built.derivation !== undefined && built.fetchMissed !== true) return built;
  return give(built.note);
}

/** Where a host is built: elected builder, or the deployment machine itself. */
interface Where {
  name: string;
  builder: string;
  online?: boolean;

  /** Roaming host: the builder its probe elects, replacing `builder`. */
  located?: Promise<string>;
}

/**
 * One derivation built, on its builder or here. Mutates nothing: the caller
 * decides what the outcome means, and `where.builder` is the builder that
 * actually ran once it returns.
 */
async function buildJob(
  context: RunContext,
  where: Where,
  job: Job,
  seeder: SourceSeeder,
  failures: BuildFailures,
  stop: AbortSignal = context.flow.halt,
): Promise<Built | undefined> {
  const { name } = where;
  const watch = await failures.watch(name, job.drvPath);
  try {
    const signal = AbortSignal.any([stop, watch.signal]);
    const record: OnFailed = (failure) => failures.record({ ...failure, host: name });
    const built =
      watch.failure === undefined
        ? await buildWhere(context, where, job, seeder, signal, record)
        : undefined;
    if (stop.aborted) return undefined;

    // Its own outcome first: a success, or a derivation it saw fail itself.
    const own = built !== undefined && (built.note === undefined || built.derivation !== undefined);
    if (own || watch.failure === undefined) return built;
    return inherit(context, name, watch.failure);
  } finally {
    watch.close();
  }
}

/** Cut by `signal`: no fallback, `undefined` when no build had started. */
async function buildWhere(
  context: RunContext,
  where: Where,
  job: Job,
  seeder: SourceSeeder,
  signal: AbortSignal,
  record: OnFailed,
): Promise<Built | undefined> {
  const { name } = where;
  const here = context.local.hostname();
  let built: Built | undefined;

  // Before any delegation: a probe slower than the evaluation is waited for.
  if (where.located !== undefined) {
    where.builder = await where.located;
    if (signal.aborted) return undefined;
  }

  // Auto-build on a host the last ping lost: the delegation would only spend
  // the copy timeout to fail (spec § Substituteurs). Presence unknown: delegate.
  if (where.builder === name && where.online === false) {
    log(context, "warn", "auto-build host offline, building here", name);
    where.builder = here;
  }

  if (where.builder !== here) {
    built = await delegate(context, name, where.builder, job, seeder, signal, record);
    if (signal.aborted) return built;

    // Delegation failed (copy, ssh, killed build): the deployment machine takes
    // over, no host fails because of it (spec § Erreurs et réparations).
    if (built === undefined) where.builder = here;
  }
  const spec = buildHost(job.drvPath, context.run.outLink(name), context.params.timeouts);
  return built ?? (await runBuild(context, name, spec, signal, record));
}

/** A derivation of its closure failed for another host: the same reason, no build. */
function inherit(context: RunContext, name: string, failure: FailedBuild): Built {
  const drv = failure.drv.replace(/^\/nix\/store\/[0-9a-z]{32}-/, "");
  log(context, "warn", `${drv} already failed for ${failure.host}, not built`, name);
  return {
    note: failure.note,
    excerpt: failure.excerpt,
    derivation: failure.drv,
    inherited: true,
    durationMs: 0,
  };
}

/**
 * Roaming host located (spec `amelioration-apply-roaming.md`, § Mécanique):
 * the zone cache its resolver answers. Builder elected from it, said once.
 */
async function locate(context: RunContext, hosts: HostTable, name: string): Promise<string> {
  const entry = hosts.get(name);
  const { timeouts } = context.params;
  let location: Location = { kind: "unknown", reason: "host offline" };
  if (entry.online !== false) {
    const spec = onHost({ host: name, local: entry.local }, locateCache(timeouts), timeouts);
    const execution = await execute(context, spec, {
      log: { host: name, phase: "build" },
      signal: context.flow.halt,
    });
    location = parseLocation(execution);
  }
  const { builder, where } = hosts.electRoaming(name, location);
  if (!context.flow.halt.aborted)
    log(context, "info", `roaming ${where}: builder ${builder}`, name);
  return builder;
}

/** One probe per roaming host, started with the evaluation; none under `--no-distributed-build`. */
function locateRoaming(
  context: RunContext,
  hosts: HostTable,
  names: readonly string[],
): Map<string, Promise<string>> {
  const located = new Map<string, Promise<string>>();
  if (!context.params.distributedBuild) return located;
  for (const name of names) {
    if (hosts.roaming(name)) located.set(name, locate(context, hosts, name));
  }
  return located;
}

async function buildOne(
  context: RunContext,
  hosts: HostTable,
  name: string,
  job: Job,
  seeder: SourceSeeder,
  failures: BuildFailures,
  located?: Promise<string>,
): Promise<void> {
  const entry = hosts.get(name);
  const where: Where = {
    name,
    builder: entry.builder,
    ...(entry.online === undefined ? {} : { online: entry.online }),
    ...(located === undefined ? {} : { located }),
  };
  const built = await buildJob(context, where, job, seeder, failures);
  entry.builder = where.builder;

  // Halted: the build was cancelled, the host is left as it is.
  if (built === undefined) return;
  if (built.note === undefined) {
    hosts.set(name, "built", { path: built.path ?? job.outPath, builder: entry.builder });
    log(context, "ok", `build ok ${seconds(built.durationMs)}`, name);
  } else {
    hosts.set(name, "failed", { note: built.note });
    entry.knownError = built.known;
    if (built.derivation !== undefined) {
      entry.buildCause = { kind: "derivation", drv: built.derivation, own: !built.inherited };
    }
    log(context, "error", `build failed: ${built.note}`, name);

    // Nothing was activated: the excerpt is all the diagnosis can hold.
    await collect(context, hosts, name, built.excerpt);
  }
}

async function evaluateAndBuild(
  context: RunContext,
  hosts: HostTable,
  failures: BuildFailures,
): Promise<BuildOutcome> {
  // `--resume`: a host whose built path was reused is already `built`.
  const names = hosts.all().flatMap((host) => (host.state === "pending" ? [host.name] : []));
  const total = names.length;
  const warnings = new Set<string>();
  const builds: Promise<void>[] = [];
  const seeder = sourceSeeder(context);
  let done = 0;
  const settled = () => {
    done += 1;
    emit(context, { kind: "step.progress", step: "build", done, total });
  };

  // Nothing to evaluate: a resume where every path was reused.
  if (total === 0) return { warnings: [], evaluated: 0, evaluationFailed: false };

  for (const name of names) hosts.set(name, "building");
  log(context, "info", `evaluating ${total} hosts`);
  const located = locateRoaming(context, hosts, names);

  const spec = evalHosts(context.workspace, names, context.params.timeouts);
  const evaluation = await execute(context, spec, {
    log: { phase: "build" },
    signal: context.flow.halt,
    onLine: ({ stream, line }) => {
      if (stream === "stderr") {
        const text = stripAnsi(line).trim();
        if (EVAL_WARNING.test(text)) warnings.add(text);
        return;
      }
      const job = parseEvalJob(line);
      if (job.kind === "invalid" || !names.includes(job.host)) {
        log(context, "warn", `unexpected nix-eval-jobs output: ${line.slice(0, 80)}`);
        return;
      }
      if (hosts.get(job.host).state !== "building") return;
      if (job.kind === "error") {
        // Whole trace to the host log: the feed and the report carry its cause only.
        for (const text of job.message.split("\n")) {
          emit(context, { kind: "host.output", host: job.host, phase: "build", line: text });
        }
        const note = errorSummary(job.message);
        hosts.set(job.host, "failed", { note });
        hosts.get(job.host).buildCause = { kind: "evaluation" };
        log(context, "error", `evaluation failed: ${note}`, job.host);
        settled();
        return;
      }
      hosts.get(job.host).drv = job.drvPath;
      const probe = located.get(job.host);
      builds.push(buildOne(context, hosts, job.host, job, seeder, failures, probe).then(settled));
    },
  });

  const failed = !context.flow.halt.aborted && !succeeded(evaluation.result);
  if (failed) log(context, "error", `evaluation failed: ${describeFailure(evaluation)}`);
  await Promise.all(builds);
  await failures.settled();

  // A host its evaluation failed never awaited its probe: none outlives the step.
  await Promise.all(located.values());

  // Still building once every build settled: no line, the evaluation stopped before it.
  let missing = false;
  if (!context.flow.halt.aborted) {
    for (const host of hosts.all()) {
      if (host.state !== "building") continue;
      missing = true;
      hosts.set(host.name, "failed", { note: "not evaluated" });
      if (!failed) log(context, "error", "evaluation failed: no result", host.name);
      settled();
    }
  }
  return { warnings: [...warnings], evaluated: total, evaluationFailed: failed && missing };
}

/** Out of the run: an alignment leaves them where they are. */
const OUT_OF_RUN: readonly HostState[] = ["excluded", "reverted"];

/** End of the build: every host still in the run, failed ones included. */
export function inRun(hosts: HostTable): string[] {
  return hosts.all().flatMap((host) => (OUT_OF_RUN.includes(host.state) ? [] : [host.name]));
}

export interface AlignScope {
  /** Hosts re-evaluated at HEAD. */
  names: readonly string[];

  /**
   * In the waves: a host holds an activated generation, so a rebuild that
   * fails keeps it where it is, on its old path, said not aligned. At the end
   * of the build it fails instead, and the usual decision follows.
   */
  keep: boolean;
}

/**
 * Alignment pass (spec § réparation, Alignement du parc): the hosts re-evaluated
 * at HEAD, a path that changed rebuilt, the rest left as it is. `true`: the run
 * holds one revision, HEAD, recorded as `revision`; `false`: some host kept a
 * path of before the fix.
 */
export async function align(
  context: RunContext,
  hosts: HostTable,
  failures: BuildFailures,
  scope: AlignScope,
): Promise<boolean> {
  const { flow, params } = context;
  const { names, keep } = scope;
  log(context, "info", `aligning ${names.length} hosts on the repaired revision`);

  const seeder = sourceSeeder(context);
  const builds: Promise<void>[] = [];
  const changed: string[] = [];
  const left: string[] = [];
  const evaluated = new Set<string>();
  const behind = (name: string, why: string) => {
    left.push(name);
    log(context, "warn", `not aligned: ${why}`, name);
    emit(context, { kind: "host.unaligned", host: name, why });
  };
  const restart = (entry: HostEntry) => {
    hosts.set(entry.name, "building");
    entry.buildCause = undefined;
    entry.knownError = undefined;
    changed.push(entry.name);
  };

  // Built beside its generation: the host changes state only once it holds the new path.
  const aside = async (entry: HostEntry, job: Job) => {
    const where: Where = {
      name: entry.name,
      builder: entry.builder,
      ...(entry.online === undefined ? {} : { online: entry.online }),
    };
    const built = await buildJob(context, where, job, seeder, failures);
    if (built === undefined) return;
    if (built.note !== undefined) return behind(entry.name, built.note);
    entry.builder = where.builder;
    entry.drv = job.drvPath;
    hosts.set(entry.name, "building");
    hosts.set(entry.name, "built", { path: built.path ?? job.outPath, builder: where.builder });
    changed.push(entry.name);
  };

  const evaluation = await execute(context, evalHosts(context.workspace, names, params.timeouts), {
    log: { phase: "build" },
    signal: flow.halt,
    onLine: ({ stream, line }) => {
      if (stream === "stderr") return;
      const job = parseEvalJob(line);
      if (job.kind === "invalid" || !names.includes(job.host)) return;
      evaluated.add(job.host);
      const entry = hosts.get(job.host);
      if (job.kind === "error") {
        const note = errorSummary(job.message);
        if (keep) return behind(entry.name, `evaluation failed: ${note}`);
        if (entry.state === "failed") return;
        restart(entry);
        hosts.set(entry.name, "failed", { note });
        entry.buildCause = { kind: "evaluation" };
        log(context, "error", `evaluation failed: ${note}`, entry.name);
        return;
      }

      // Same output, or the same derivation failed already: nothing to build again.
      const failedAlready = entry.state === "failed" && entry.drv === job.drvPath;
      if (entry.path === job.outPath || failedAlready) return;
      if (keep) {
        builds.push(aside(entry, job));
        return;
      }
      restart(entry);
      entry.drv = job.drvPath;
      builds.push(buildOne(context, hosts, job.host, job, seeder, failures));
    },
  });
  await Promise.all(builds);
  await failures.settled();
  if (flow.halt.aborted) return false;

  // A host left unevaluated keeps its old path: the run is not on one revision.
  if (!succeeded(evaluation.result) || evaluated.size < names.length) {
    const why = succeeded(evaluation.result) ? "no result" : describeFailure(evaluation);
    log(context, "error", `alignment: evaluation failed: ${why}`);
    return false;
  }
  const unchanged = names.length - changed.length - left.length;
  log(context, "ok", `aligned: ${changed.length} changed, ${unchanged} unchanged`);
  if (left.length > 0) return false;
  await readRevisions(context);
  return true;
}

/** One host evaluated alone, from the working trees: its job, or why the evaluation gave none. */
async function evaluateOne(
  context: RunContext,
  name: string,
  stop: AbortSignal,
): Promise<Job | string> {
  let job: Job | undefined;
  let failure: string | undefined;

  // `flake.lock` pins `dnf/` at a commit: an edit not committed yet is read
  // only through its working tree (spec § réparation, J8, validate).
  const dnf = gitTrees(context).find((tree) => tree.repo === "dnf");
  const overrides: Record<string, string> =
    dnf === undefined ? {} : { dnf: `git+file://${dnf.path}` };
  const spec = evalHosts(context.workspace, [name], context.params.timeouts, overrides);
  const execution = await execute(context, spec, {
    log: { host: name, phase: "build" },
    signal: stop,
    onLine: ({ stream, line }) => {
      if (stream === "stderr") return;
      const parsed = parseEvalJob(line);
      if (parsed.kind === "invalid" || parsed.host !== name) return;
      if (parsed.kind === "error") failure = errorSummary(parsed.message);
      else job = parsed;
    },
  });
  if (failure !== undefined) return failure;
  if (job !== undefined) return job;
  return succeeded(execution.result) ? "no result" : describeFailure(execution);
}

export interface Rebuilt {
  /** Store path of the new toplevel; absent when something failed. */
  path?: string;

  /** Derivation of `path`, set with it. */
  drv?: string;
  note?: string;
  excerpt?: string[];

  /** Evaluated to the derivation the session last saw: the edits since do not reach the host. */
  unchanged?: boolean;
}

/**
 * `git add --all` of the trees the evaluation reads: a git flake sees only
 * files git knows, and a file the repair created is committed all the same.
 * Reason of the failure, `undefined` once staged.
 */
async function stageTrees(
  context: RunContext,
  name: string,
  stop: AbortSignal,
): Promise<string | undefined> {
  for (const tree of gitTrees(context)) {
    const staged = await execute(context, gitAddAll(tree.path, context.params.timeouts), {
      log: { host: name, phase: "repair" },
      signal: stop,
    });
    if (stop.aborted) return undefined;
    if (!succeeded(staged.result)) return `${tree.label} not staged: ${describeFailure(staged)}`;
  }
  return undefined;
}

/**
 * Validation of a repair (spec § réparation, J8): `just clean`, trees staged,
 * this host alone re-evaluated from them and rebuilt; no host state touched.
 * `session`: its end cuts the validation (spec § J10, Délai), its `drv` follows.
 */
export async function rebuildHost(
  context: RunContext,
  target: { name: string; builder: string; online?: boolean },
  session?: RepairSession,
): Promise<Rebuilt> {
  const { timeouts } = context.params;
  const { halt } = context.flow;
  const stop = session === undefined ? halt : AbortSignal.any([halt, session.signal]);
  const cut = (): Rebuilt => ({ note: halt.aborted ? "run stopping" : "repair session ended" });

  const cleaned = await execute(context, justClean(context.workspace, timeouts), {
    log: { host: target.name, phase: "repair" },
    signal: stop,
  });
  if (stop.aborted) return cut();
  if (!succeeded(cleaned.result)) {
    return { note: `just clean failed: ${describeFailure(cleaned)}`, excerpt: errorLines(cleaned) };
  }
  const unstaged = await stageTrees(context, target.name, stop);
  if (stop.aborted) return cut();
  if (unstaged !== undefined) return { note: unstaged };

  const job = await evaluateOne(context, target.name, stop);
  if (stop.aborted) return cut();
  if (typeof job === "string") return { note: `evaluation failed: ${job}` };
  const unchanged = session?.drv === job.drvPath ? { unchanged: true } : {};
  if (session !== undefined) session.drv = job.drvPath;

  const where: Where = { ...target };
  const built = await buildJob(
    context,
    where,
    job,
    sourceSeeder(context),
    new BuildFailures(context),
    stop,
  );
  if (built === undefined) return cut();
  if (built.note !== undefined) {
    return {
      note: `build failed: ${built.note}`,
      ...(built.excerpt === undefined ? {} : { excerpt: built.excerpt }),
      ...unchanged,
    };
  }
  return { path: built.path ?? job.outPath, drv: job.drvPath, ...unchanged };
}

/** Failed hosts sharing a reason, in fleet order: one decision each. */
function byReason(failed: readonly HostEntry[]): Hosts[] {
  const groups = new Map<string | undefined, [string, ...string[]]>();
  for (const { name, note } of failed) {
    const group = groups.get(note);
    if (group) group.push(name);
    else groups.set(note, [name]);
  }
  return [...groups.values()];
}

/**
 * `undefined`: the run stops (aborted `now`). Failed hosts are decided at the
 * end of the build; the flow says whether the run goes on.
 */
export async function build(
  context: RunContext,
  hosts: HostTable,
  presence: Presence,
): Promise<BuildOutcome | undefined> {
  const { params, flow } = context;

  // `--resume` with every path reused: the build belongs to the run before.
  const toBuild = hosts.all().filter((host) => host.state === "pending").length;
  if (toBuild === 0) emit(context, { kind: "step.end", step: "build", status: "skipped" });
  else emit(context, { kind: "step.start", step: "build", total: toBuild });
  presence.track(hosts.all().map((host) => host.name));
  presence.start();

  const failures = new BuildFailures(context);
  const outcome = await evaluateAndBuild(context, hosts, failures);
  if (context.signal.aborted) return undefined;

  const all = hosts.all();
  const built = all.filter((host) => host.state === "built").length;
  const failed = all.filter((host) => host.state === "failed");
  if (outcome.evaluated > 0 || failed.length > 0) {
    log(context, failed.length > 0 ? "warn" : "ok", `${built} builds ok, ${failed.length} failed`);
  }
  const { warnings } = outcome;
  if (warnings.length > 0) {
    const plural = warnings.length > 1 ? "s" : "";
    log(context, "warn", `${warnings.length} evaluation warning${plural} (logs/build.log)`);

    // One line each: a count alone says nothing of what to fix.
    for (const warning of warnings) log(context, "warn", warning);
  }

  // Before any decision, and before "no host built": the case a repair helps
  // most (spec § réparation, J10). A failed evaluation leaves nothing to attribute.
  if (!outcome.evaluationFailed && !flow.halt.aborted) {
    const fixed = await handOffBuilds(context, hosts);

    // A fix committed: the whole run moves to it, never part of it (spec § Alignement du parc).
    if (fixed && !flow.halt.aborted) {
      await align(context, hosts, failures.carried(), { names: inRun(hosts), keep: false });
    }
  }
  if (context.signal.aborted) return undefined;

  // Nothing to deploy: one stop rather than a question per host. Failed as a
  // whole, the evaluation already said why.
  const deployable = all.filter((host) => HOLDS_ITS_PATH.includes(host.state)).length;
  if (outcome.evaluationFailed || deployable === 0) {
    if (!outcome.evaluationFailed) log(context, "error", "no host built");
    flow.stop("stop");
  }
  // `--build-only`: no test and no switch to protect, nothing to decide. Failed
  // hosts stay `failed`, with their reason, in the report.
  if (!params.buildOnly) {
    const left = all.filter((host) => host.state === "failed");
    for (const group of byReason(left)) await decideFailure(context, hosts, group);
  }
  if (toBuild > 0) endStep(context, "build", !flow.halt.aborted);

  // An abort after the step, or a stop: nothing left to confirm.
  if (flow.ending !== undefined) return outcome;

  // Activation step the build leads to; `undefined`: both skipped, no question
  // and the publication runs alone.
  const activation = params.skipTest ? (params.skipSwitch ? undefined : "switch") : "test";

  // Named with the publication: a `no` takes that one back too (`run.ts`).
  const next = `publish and ${activation}`;

  if (params.interactive && activation !== undefined) {
    const question = params.buildOnly
      ? `Build done. Continue with ${next}?`
      : `Build done. Start ${next}?`;
    if ((await ask(context, "build", question, YES_NO)) === "no") {
      if (params.buildOnly) flow.finish();
      else flow.abort("after-wave", "answer");
    }
  } else if (params.buildOnly) {
    flow.finish();
  }
  return outcome;
}

/**
 * End of run: every builder drops the roots it took for this run. Bounded
 * garbage anyway — one link per host built there, replaced by the next run.
 */
export async function clearBuildLinks(context: RunContext, hosts: HostTable): Promise<void> {
  const { timeouts } = context.params;
  const here = context.local.hostname();
  const built = new Map<string, string[]>();
  for (const host of hosts.all()) {
    if (host.builder === here || host.path === undefined) continue;
    built.set(host.builder, [...(built.get(host.builder) ?? []), host.name]);
  }

  for (const [builder, names] of built) {
    const target: Target = { host: builder, local: false };
    const spec = onHost(target, dropBuildLinks(names, timeouts), timeouts);
    const execution = await execute(context, spec);
    if (context.signal.aborted) return;
    if (!succeeded(execution.result)) {
      log(context, "warn", `builder ${builder}: build links left behind`);
    }
  }
}
