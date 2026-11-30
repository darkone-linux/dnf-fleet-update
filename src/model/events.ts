// Engine -> interface contract.
//
// One JSON object per line (JSONL). The same stream feeds the TUI, the text
// output of `--no-ui` and `state.json` (a fold of the stream), so it is the
// only coupling point between engine and interface.

import type { ExitCode } from "./exit-codes.ts";
import type { RunParams } from "./params.ts";

/** The 7 steps of the procedure, in order. Presence runs inside `build`. */
export const STEPS = ["update", "select", "build", "publish", "test", "switch", "report"] as const;

export type StepId = (typeof STEPS)[number];

/**
 * How a step ended: `skipped` already done elsewhere (`--resume`), `aborted`
 * cut by an abort `now`, `omitted` ruled out by the options (`--build-only`).
 */
export type StepEndStatus = "ok" | "error" | "skipped" | "aborted" | "omitted";

export const STEP_LABELS: Record<StepId, string> = {
  update: "Update",
  select: "Select",
  build: "Build",
  publish: "Publish",
  test: "Test",
  switch: "Switch",
  report: "Report",
};

/**
 * Host progress (spec § État et reprise). Presence is separate: `host.presence`.
 * Active states (`building`, `copying`, `testing`, `switching`) carry a spinner.
 *
 * - `built`: closure exists in a fleet store, not on the host yet;
 * - `ready`: closure on the host, waiting for its wave;
 * - `error`: activation done, at least one unit failed;
 * - `failed`: any other failure;
 * - `repairing`: deterministic repair under way (units restarted, bounded retry);
 * - `ai-analysing` / `ai-repairing`: handed to the AI (spec § Intégration IA);
 * - `reverted`: rolled back on purpose to its origin.
 */
export type HostState =
  | "pending"
  | "building"
  | "built"
  | "copying"
  | "ready"
  | "testing"
  | "tested"
  | "switching"
  | "deployed"
  | "error"
  | "failed"
  | "repairing"
  | "ai-analysing"
  | "ai-repairing"
  | "reverted"
  | "excluded";

/** Configuration a host ran before its first activation of the run: every rollback target. */
export interface HostOrigin {
  /** `/run/current-system`, resolved. */
  system: string;

  /** Target of the system profile, resolved. */
  profile: string;
}

/** Paths one substituter served to a host, named as the report prints it. */
export interface PullSource {
  source: string;
  paths: number;
}

export type Level = "info" | "ok" | "warn" | "error";

export interface RunInfo {
  version: string;
  selection: string;
  mode: "full" | "partial" | "resume";
  codev: boolean;
  aiModel: string;
  maxParallel: number;

  /** Absent from the recorded scenarios. */
  params?: RunParams;
}

export interface AskOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * `t` is a millisecond offset from the start of the run, not a wall clock: the
 * replayer derives its pacing from it and the report derives durations.
 */
interface Base {
  t: number;
}

export type Event =
  | (Base & { kind: "run.start"; run: RunInfo })
  | (Base & {
      kind: "commit";
      repo: "dnf" | "consumer";
      rev: string;
      message: string;

      /** Revision this one replaces (`--amend`): a fix is one commit (spec § réparation, Règle de commit). */
      amends?: string;

      /** Host whose repair committed it; absent on the update's own commit. */
      subject?: string;
    })

  // Revision each repository holds once the update is done: what the run
  // builds from, and what `--resume` compares its own trees against.
  | (Base & { kind: "revision"; repo: "dnf" | "consumer"; rev: string })

  // Waves as planned at selection, presence ignored, and the builder elected
  // for each host (spec § Substituteurs). `builders`: absent from the streams
  // recorded before 0.4.
  | (Base & { kind: "plan"; waves: string[][]; builders?: Record<string, string> })
  | (Base & { kind: "host.add"; host: string; profile: string; zone: string })
  | (Base & { kind: "host.presence"; host: string; online: boolean })

  // A probe failed, attempts left (spec § Présence): no verdict yet, the next
  // `host.presence` ends the search. `attempt`: failures so far; `reason`:
  // the last one, on one line. Absent before 0.7.4.
  | (Base & { kind: "host.searching"; host: string; attempt: number; reason?: string })
  | (Base & { kind: "step.start"; step: StepId; total?: number })
  | (Base & { kind: "step.progress"; step: StepId; done: number; total: number })
  | (Base & { kind: "step.end"; step: StepId; status: StepEndStatus })
  | (Base & { kind: "wave.start"; index: number; total: number; hosts: string[] })
  | (Base & {
      kind: "host.state";
      host: string;
      state: HostState;
      note?: string;

      /** Toplevel store path, on `built`. */
      path?: string;

      /** On `built` or restored: the store holding the path, when not the elected one. */
      builder?: string;

      /** On the first activation of the run. */
      origin?: HostOrigin;

      /** On `excluded`: known before the run (consumer known issue), hidden from the table. */
      known?: boolean;
    })
  | (Base & { kind: "host.output"; host: string; phase: string; line: string })

  // Copy counters of one host (spec § Rapport): distinct paths it substituted
  // itself, paths pushed to it, and the volume pushed.
  | (Base & {
      kind: "host.copy";
      host: string;

      /** Store that held the closure; the deployment machine until a builder is elected. */
      builder: string;
      pulled: PullSource[];
      pushed: number;
      pushedBytes: number;
    })
  // Deterministic collection of a failed host (spec § Erreurs et réparations):
  // what it could not start, and the error that got it there.
  | (Base & { kind: "host.diagnosis"; host: string; units: string[]; excerpt?: string[] })
  // Left off the revision a repair committed (spec § réparation, Alignement du
  // parc): its next built path, at HEAD, takes it back.
  | (Base & { kind: "host.unaligned"; host: string; why: string })
  // What the report must say beyond a host state (spec § Rapport): activation
  // order after a restart, unlock not re-tested. `host`: absent when general.
  | (Base & { kind: "note"; host?: string; message: string })
  | (Base & { kind: "log"; host?: string; level: Level; message: string })

  // AI answers stream: `ai` opens the block, `ai.line` appends, `ai.end` closes
  // it. `detail` on `ai` is the one-shot form, already complete.
  | (Base & { kind: "ai"; id?: string; message: string; detail?: string[] })
  | (Base & { kind: "ai.line"; id?: string; line: string })
  | (Base & { kind: "ai.end"; id?: string })

  // One action the AI took on the fleet (spec § réparation, État et rapport).
  // A read is traced, an action is counted: the report and the attempt budget
  // both read this back. `host`: absent when the action is not one host's.
  | (Base & {
      kind: "ai.action";
      host?: string;

      /** What was done, as the feed says it: `restart nginx.service`. */
      action: string;
      outcome: AiOutcome;

      /** `false`: a check, a commit, or an edit of a series already counted — no attempt spent. */
      spends?: boolean;

      /** Why it was refused, or how it failed. */
      detail?: string;
    })
  | (Base & { kind: "ask"; id: string; question: string; options: AskOption[] })
  | (Base & { kind: "ask.close"; id: string; value: string })
  | (Base & {
      kind: "run.end";
      status: "done" | "failed" | "aborted";
      exitCode: ExitCode;
      report?: string[];
    });

/** `refused`: a guard or the operator said no — it costs no attempt. */
export type AiOutcome = "done" | "failed" | "refused";

export type EventKind = Event["kind"];

/** Active states drive the spinner and the active region; everything else is settled. */
const ACTIVE: ReadonlySet<HostState> = new Set<HostState>([
  "building",
  "copying",
  "testing",
  "switching",
  "repairing",
  "ai-analysing",
  "ai-repairing",
]);

export function isActive(state: HostState): boolean {
  return ACTIVE.has(state);
}

/** Parses one JSONL line. Throws on malformed input: a broken stream must not render. */
export function parseEvent(line: string): Event {
  const value = JSON.parse(line) as Event;
  if (typeof value?.kind !== "string" || typeof value?.t !== "number") {
    throw new Error(`invalid event: ${line}`);
  }
  return value;
}

/** `after-wave`: the current wave, or step outside waves, finishes. `now`: every command is killed. */
export type AbortMode = "after-wave" | "now";

/**
 * Interface end of a run. A consumer acts through it and never imports the
 * engine: `main.tsx` binds the engine, `testing/mock.tsx` a recorded scenario.
 */
export interface RunControl {
  /** Answers the pending `ask` with one of its option values. */
  respond: (value: string) => void;

  /** `^C` dialog; the run still ends with its `run.end`. */
  abort: (mode: AbortMode) => void;

  /** `p`: pings the tracked hosts now. */
  ping: () => void;

  /** `a`: a free question for the AI; its answer comes back as `ai` events. */
  askAi: (question: string) => void;
}

/** Starts a run that delivers its events, in order, to `emit`. */
export type RunSource = (emit: (event: Event) => void) => RunControl;
