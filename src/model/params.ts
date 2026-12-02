// Resolved run parameters (spec § Options, § Délais).
//
// Carried by `run.start`, kept in `state.json`: `--resume` restores them and
// overrides only the options it accepts.

/** Keys of `network.fleetUpdate.timeouts`. */
export const TIMEOUT_KEYS = [
  "flakeUpdate",
  "clean",
  "commit",
  "eval",
  "build",
  "publish",
  "copy",
  "activation",
  "ssh",
  "ping",
  "matrix",
  "killGrace",
] as const;

export type TimeoutKey = (typeof TIMEOUT_KEYS)[number];

/** Seconds per operation. */
export type Timeouts = Record<TimeoutKey, number>;

export const AI_ANALYSIS = ["none", "passive", "active"] as const;

export type AiAnalysis = (typeof AI_ANALYSIS)[number];

export const AI_ERROR_ACTION = ["none", "analysis", "repair"] as const;

export type AiErrorAction = (typeof AI_ERROR_ACTION)[number];

/** Bounds of the deterministic collection (spec § Erreurs et réparations). */
export interface Diagnostics {
  /** Journal lines kept per failed unit, in `logs/<host>.diag`. */
  journalLines: number;

  /** Error lines of the failing output kept in the state and the report. */
  excerptLines: number;
}

/** Bounds of an AI call (spec § Intégration IA). Internal: no option, no fleet key. */
export interface Ai {
  /** Seconds before the tool is killed; a free question must not stall a wave. */
  timeoutSeconds: number;

  /** Seconds of a repair session: `validate` rebuilds a host inside it (spec § réparation, J10). */
  repairTimeoutSeconds: number;

  /** Log lines one tool call hands back, tail first: a `nix build` is verbose. */
  logLines: number;

  /** Source lines one tool call hands back, from the header down. */
  sourceLines: number;

  /** `claude --max-budget-usd`; no equivalent on `opencode`, bounded by the delay there. */
  budgetUsd: number;
}

/** Deterministic repair of a host in `error` (spec § Erreurs et réparations). */
export interface Repair {
  /** Seconds waited before restarting the failed units: a slow start is not a failure. */
  settleSeconds: number;

  /** Actions the AI may take on one host before it hands it back (spec § réparation). */
  aiAttempts: number;
}

/**
 * Presence probes (spec § Présence). A zone resolver rate-limits per subnet:
 * a burst of probes loses DNS answers, and each loss costs a 5 s retry.
 */
export interface PresenceBounds {
  /** Failed probes in a row before a reachable or unknown host reads offline. */
  attempts: number;

  /** A host that answered is pinged this many `pingInterval`s apart. */
  onlineFactor: number;

  /** Milliseconds between two probe starts, whatever their host. */
  spacingMs: number;
}

export interface RunParams {
  /** Raw `--on` query; absent: the whole fleet. */
  on?: string;
  deploymentOrder: string;
  criticalProfiles: string;
  currentZoneBefore: boolean;
  dnfFlake: boolean;
  consumerFlake: boolean;
  dnfMessage: string;
  consumerMessage: string;

  /** Update subjects written by the AI; the two messages above are the fallback. */
  aiCommitMessage: boolean;
  buildOnly: boolean;

  /** Step 4 skipped: the switch goes wave by wave, nothing proved beforehand. */
  skipTest: boolean;

  /** Step 5 skipped: the run stops on what the test left, without asking. */
  skipSwitch: boolean;

  /** False (`--no-distributed-build`): every closure built on the deployment machine. */
  distributedBuild: boolean;
  resume: boolean;
  interactive: boolean;
  stopLoss: boolean;
  ui: boolean;
  sendReport: boolean;

  /** Raw `<tool>[:<model>][@<effort>]`, handed to the AI tool as is. */
  aiModel: string;
  /** Operator guidance added to every AI user prompt. */
  aiContext?: string;
  aiAnalysis: AiAnalysis;
  aiErrorAction: AiErrorAction;
  maxParallel: number;

  /** Seconds; `0` disables the automatic rollback. */
  rollbackTimeout: number;
  timeouts: Timeouts;

  /** Seconds between two pings of the tracked hosts. */
  pingInterval: number;
  presence: PresenceBounds;
  diagnostics: Diagnostics;
  repair: Repair;
  ai: Ai;
}

/** Built-in defaults of the options (spec § Options), last in the resolution order. */
export const DEFAULTS = {
  deploymentOrder: "hcs:gateway:server:[others]:laptop",
  criticalProfiles: "hcs:gateway:server",
  dnfMessage: "chore(update): regular flake upgrade",
  aiModel: "claude:opus@high",
  aiAnalysis: "none",

  // `none` too: an AI step must be asked for. A fleet with `claude` on its
  // PATH would otherwise analyse every failure nobody asked about.
  aiErrorAction: "none",
  maxParallel: 10,
  rollbackTimeout: 600,
  pingInterval: 15,
} as const;

/** No option and no fleet key today: the resolution point of the two bounds. */
export const DEFAULT_DIAGNOSTICS: Diagnostics = { journalLines: 200, excerptLines: 20 };

/**
 * Three attempts, two `pingInterval`s apart: a search outlasts a DNS stall.
 * Starts 500 ms apart: a 15-host round stays far below 20 queries a second.
 */
export const DEFAULT_PRESENCE: PresenceBounds = { attempts: 3, onlineFactor: 4, spacingMs: 500 };

/** One restart, no loop: a bounded retry belongs to the signature table. */
export const DEFAULT_REPAIR: Repair = { settleSeconds: 10, aiAttempts: 6 };

/**
 * Delay between `activation` (300) and `eval` (1200): long enough to answer,
 * short enough to wait. Line bounds follow `DEFAULT_DIAGNOSTICS`.
 */
export const DEFAULT_AI: Ai = {
  timeoutSeconds: 300,

  // Builds of several minutes, six attempts: a safety bound, not an expected time.
  repairTimeoutSeconds: 7200,
  logLines: 200,
  sourceLines: 400,
  budgetUsd: 4,
};

/** Spec § Délais, seconds. */
export const DEFAULT_TIMEOUTS: Timeouts = {
  // `--refresh` unpacks each moved input: three nixpkgs revisions outgrew 120.
  flakeUpdate: 300,
  clean: 60,
  commit: 60,
  eval: 1200,
  build: 10_800,
  publish: 3600,
  copy: 3600,
  activation: 300,
  ssh: 30,
  ping: 5,
  matrix: 30,
  killGrace: 10,
};

/** `run.start` mode and `var/deployments/<date>-<mode>/` suffix. */
export function runMode(params: RunParams): "full" | "partial" | "resume" {
  if (params.resume) return "resume";
  return params.on === undefined ? "full" : "partial";
}
