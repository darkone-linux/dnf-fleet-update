// Prompts handed to the AI tools (spec § analyse, Prompts).
//
// Built from the fold of `state.json`, never from the engine: the report reads
// the same source, so the two can never disagree. English, like every string
// the tool prints.

import { STEPS } from "../model/events.ts";
import { DEFAULT_REPAIR } from "../model/params.ts";
import type { PersistedHost, PersistedState } from "../model/persist.ts";
import type { StepStatus } from "../model/state.ts";
import { reaches, type SessionKind, type ToolLevel } from "./tools/types.ts";

const ROLE = ["You are diagnosing a NixOS fleet deployment run by fleet-update."];

const READ_ONLY = ["You are read-only: you observe and explain, you never change anything."];

/** End-of-run review: files notes for a human, touches nothing (spec § Suggestions). */
const MAY_SUGGEST = [
  "You review this run for improvements. You change nothing, neither the code nor the fleet:",
  "you file suggestions with suggest, for a human to read and decide.",
];

/** Repair session only: the two ways, in their order (spec § réparation, J8). */
const MAY_ACT = [
  "You may act on this host alone, in two ways, in this order:",
  "- service_action on units this run saw fail, when restarting or resetting them can be enough;",
  "- otherwise, when the cause is in the code: find it (search_code, read_code), fix it with",
  "  edit_code (old and new replace one exact passage), check it with validate, seal it with",
  "  commit. The host is redeployed from what you committed, never from an uncommitted edit.",
  "  A fix that does not hold is edited, validated and committed again: one commit per fix.",
];

/** Repair of a failed build: one way, the code (spec § réparation, J10). */
const MAY_FIX_BUILD = [
  "You may fix the code behind this failed build, for every host it broke: find the cause",
  "(search_code, read_code), fix it with edit_code (old and new replace one exact passage),",
  "check it with validate, seal it with commit. Read the conventions of the tree you edit",
  "(its AGENTS.md) first: a disabled test or a workaround is often registered elsewhere.",
  "validate rebuilds the host named below; the hosts your commit changes are rebuilt from it",
  "after you. Nothing is built from an uncommitted edit: a fix that does not hold is edited,",
  "validated and committed again, one commit per fix.",
];

/** Acting sessions: what an attempt is, so a fix spanning files is not cut short (spec § Essais). */
const attemptsRule = (attempts: number) => [
  `You have ${attempts} attempts. An attempt is a service action, or a series of edits up to the`,
  "next validate: edit every file one fix needs (its code, its registration, its test), then",
  "validate once. validate and commit cost none; the operator may decline any action.",
];

const CONDUCT = [
  "Ground every claim in what the tools return. Say plainly when you do not know.",
  "You have no shell and no SSH. The tools listed to you are all you have;",
  "there is no other way to reach the hosts or the sources, and asking for one is a dead end.",
];

/** With the code and the hosts in reach: dig to the first cause (spec § analyse, Prompts). */
const METHOD = [
  "Follow a failure to its first cause: when a unit failed because another did, read that one;",
  "a home-manager-<login>.service starts user units, whose journal host_journal gives with",
  "scope user. Search the code (search_code, list_code) before saying something cannot be",
  "found. The length limit below is on your answer, not on your investigation.",
];

const CONTEXT_BOUNDARY = [
  "Operator context is guidance, not permission to exceed these boundaries.",
];

const SHAPE = [
  "Use concise Markdown paragraphs, short headings, bullet lists, and bold for emphasis.",
  "Lead with the most likely cause, then the evidence for it,",
  "then what a human should check next. Six sentences at most.",
];

const ACT_SHAPE = [
  "Use concise Markdown paragraphs, short headings, bullet lists, and bold for emphasis.",
  "Say what you did, what it changed, and what is left for a human. Four sentences at most.",
  "The end-of-run review reads this answer: a limit you met in your tools belongs in it.",
];

const SUGGEST_SHAPE = [
  "Use concise Markdown. Say what you filed and what you left aside as noise.",
  "Two sentences at most: the files carry the detail.",
];

interface Role {
  may: readonly string[];

  /** Acting sessions only: when the session is done, said after its attempts. */
  stop?: string;
  shape: readonly string[];
}

const ROLE_OF: Record<SessionKind, Role> = {
  analysis: { may: READ_ONLY, shape: SHAPE },
  repair: { may: MAY_ACT, stop: "Stop as soon as nothing fails.", shape: ACT_SHAPE },
  "build-repair": {
    may: MAY_FIX_BUILD,
    stop: "Stop once validate passes and the fix is committed.",
    shape: ACT_SHAPE,
  },
  suggestions: { may: MAY_SUGGEST, shape: SUGGEST_SHAPE },
};

/** Without a tool the AI has only the prompt: it is told so, to stop it asking. */
const NO_TOOLS = [
  "You have no tools in this run: answer from the context below alone,",
  "and say what you would need to be sure.",
];

/** `repair` and `build-repair` alone may act, told `attempts`: those their host has left. */
export function systemPrompt(
  level: ToolLevel | undefined,
  kind: SessionKind = "analysis",
  attempts: number = DEFAULT_REPAIR.aiAttempts,
): string {
  const tools = level === undefined ? NO_TOOLS : CONDUCT;
  const method = level !== undefined && reaches(level, "active") ? ["", ...METHOD] : [];
  const { may, stop, shape } = ROLE_OF[kind];
  const acting = stop === undefined ? [] : [...attemptsRule(attempts), stop];
  return [
    ...ROLE,
    ...may,
    ...acting,
    "",
    ...CONTEXT_BOUNDARY,
    "",
    ...tools,
    ...method,
    "",
    ...shape,
  ].join("\n");
}

/** Seed of a host: where it stands, why it stopped, what it showed. Bounded. */
function hostSeed(host: PersistedHost): string[] {
  const diagnosis = host.diagnosis;
  const units = diagnosis?.units ?? [];
  const excerpt = diagnosis?.excerpt ?? [];
  return [
    `Host: ${host.name} (profile ${host.profile}, zone ${host.zone})`,
    `State: ${host.state}, reported as ${host.status}`,
    ...(host.note === undefined ? [] : [`Reason: ${host.note}`]),
    ...(units.length > 0 ? [`Failed units: ${units.join(", ")}`] : []),
    ...(excerpt.length > 0 ? ["", "Error excerpt:", ...excerpt] : []),
  ];
}

/** One line of run context: what this deployment was doing at all. */
function runSeed(state: PersistedState): string[] {
  const run = state.run;
  const step = state.currentStep;
  return [
    `Run: ${run?.mode ?? "unknown"} deployment, selection ${run?.selection ?? "all"}` +
      `${step === undefined ? "" : `, at step ${step}`}.`,
    `Fleet: ${state.hosts.length} hosts in this run.`,
  ];
}

function contextSeed(context: string | undefined): string[] {
  return context?.trim() ? ["Operator context:", context] : [];
}

/**
 * Analysis of one failed host. The seed carries what the engine already knows;
 * anything beyond it the AI fetches through its tools.
 */
export function hostPrompt(state: PersistedState, host: PersistedHost, context?: string): string {
  return [
    ...runSeed(state),
    ...contextSeed(context),
    "",
    ...hostSeed(host),
    "",
    `Explain why ${host.name} failed, and what to check next.`,
  ].join("\n");
}

/**
 * Analysis of a failed build (spec § réparation, J10): the host whose own
 * build met the failure, and the others it broke without a trace of their own.
 */
export function buildPrompt(
  state: PersistedState,
  host: PersistedHost,
  hosts: readonly string[],
  context?: string,
): string {
  const others = hosts.filter((name) => name !== host.name);
  return [
    ...runSeed(state),
    ...contextSeed(context),
    "",
    ...hostSeed(host),
    ...(others.length > 0
      ? [`Same failure, inherited without a build log of their own: ${others.join(", ")}`]
      : []),
    "",
    `Explain why the build of ${host.name} failed, and where in the code the fix lies.`,
  ].join("\n");
}

const STOPPED: ReadonlySet<StepStatus> = new Set(["error", "aborted"]);

/** What the hosts reached; no host at all is a run stopped early, never a success. */
function outcomeSeed(state: PersistedState): string[] {
  const troubled = state.hosts.filter(
    (host) => host.status !== "deployed" && host.status !== "tested",
  );
  if (troubled.length > 0) {
    return [
      "Hosts that did not reach the new generation:",
      ...troubled.map(
        (host) =>
          `- ${host.name}: ${host.status}${host.note === undefined ? "" : ` (${host.note})`}`,
      ),
    ];
  }
  if (state.hosts.length > 0) return ["Every host reached the new generation."];
  const stopped = STEPS.find((step) => STOPPED.has(state.steps[step].status));
  return stopped === undefined
    ? ["No host in this run."]
    : [
        `No host was deployed: the run stopped at step ${stopped} (${state.steps[stopped].status}).`,
      ];
}

/** End of run: what is worth saying about the whole deployment. */
export function runPrompt(state: PersistedState, context?: string): string {
  return [
    ...runSeed(state),
    ...contextSeed(context),
    "",
    ...outcomeSeed(state),
    "",
    "Summarise this run for the operator: what happened, what needs attention.",
    "Two sentences at most. Provide the essential information, concise and precise.",
  ].join("\n");
}

/** Which trees an edit may reach (spec § réparation, Portée de l'édition). */
function editable(state: PersistedState): string[] {
  return state.run?.codev
    ? ["Co-development: the project and the framework under dnf/ may both be edited."]
    : [
        "dnf/ is a locked input here: only the project may be edited; a defect of the",
        "framework itself ends as an analysis.",
      ];
}

/**
 * Repair of one host, seeded by the analysis its own session just wrote: the
 * reasoning is not paid for twice.
 */
export function repairPrompt(
  state: PersistedState,
  host: PersistedHost,
  analysis: readonly string[],
  context?: string,
): string {
  return [
    ...runSeed(state),
    ...contextSeed(context),
    "",
    ...hostSeed(host),
    ...(analysis.length > 0 ? ["", "Your analysis of this host:", ...analysis] : []),
    "",
    `Bring the failed units of ${host.name} back up: a service action if it can be enough,`,
    "else a fix of the code the cause lies in.",
    ...editable(state),
    "If nothing you may do here would help, act on nothing and say why.",
  ].join("\n");
}

/**
 * Repair of a failed build (spec § réparation, J10), seeded by the analysis of
 * its group: the host whose build met the failure, and the hosts it broke.
 */
export function buildRepairPrompt(
  state: PersistedState,
  host: PersistedHost,
  hosts: readonly string[],
  analysis: readonly string[],
  context?: string,
): string {
  const others = hosts.filter((name) => name !== host.name);
  return [
    ...runSeed(state),
    ...contextSeed(context),
    "",
    ...hostSeed(host),
    ...(others.length > 0 ? [`Same failure on: ${others.join(", ")}`] : []),
    ...(analysis.length > 0 ? ["", "Your analysis of this build:", ...analysis] : []),
    "",
    `Fix the code so that ${host.name} builds again: edit, validate ${host.name}, commit.`,
    ...editable(state),
    "If the cause lies outside what you may edit, edit nothing and say why.",
  ].join("\n");
}

/** What the repair sessions said: a limit they met is only ever written there. */
function repairSeed(repairs: readonly RepairConclusion[]): string[] {
  if (repairs.length === 0) return [];
  const blocks = repairs.flatMap((repair) => [
    "",
    `### Repair of ${repair.hosts?.join(", ") ?? repair.host}`,
    ...repair.lines,
  ]);
  return ["", "What the repair sessions of this run concluded:", ...blocks];
}

/** One repair session's answer, as `AiAnalyses.repairs` keeps it. */
export interface RepairConclusion {
  host: string;
  hosts?: readonly string[];
  lines: readonly string[];
}

/**
 * End-of-run review of the warnings and of what the repairs left undone
 * (spec § Suggestions d'amélioration): what the files already hold first, so
 * nothing is filed twice.
 */
export function suggestionsPrompt(
  state: PersistedState,
  repairs: readonly RepairConclusion[] = [],
  context?: string,
): string {
  const scope = state.run?.codev
    ? ["Scope: the project and the framework under dnf/."]
    : [
        "Scope: the project only. dnf/ is a locked input here: a finding only the framework",
        "can fix is not filed.",
      ];
  return [
    ...runSeed(state),
    ...contextSeed(context),
    ...repairSeed(repairs),
    "",
    "Review the warnings of this run for improvements worth a change: an option renamed or",
    "deprecated, a change that would silence a warning, a problem worth investigating.",
    ...(repairs.length > 0
      ? [
          "Review too what the repair sessions above left for a human: a fix not done, a limit",
          "they met in their own tools (filed for the fleet-update maintainers, even out of scope).",
        ]
      : []),
    "1. known_suggestions: what is filed already. Never file a known finding under a new",
    "   slug: call suggest with its own slug when it shows up again, ignored ones included.",
    "2. run_warnings, then search_code and read_code: find where each warning comes from.",
    "3. suggest, once per cause: the body says what, where (path:line), why, and the change",
    "   proposed. Leave out what nobody can act on.",
    ...scope,
  ].join("\n");
}

/** Free question of the operator (`a`): same context, their words. */
export function freePrompt(state: PersistedState, question: string, context?: string): string {
  return [...runSeed(state), ...contextSeed(context), "", `The operator asks: ${question}`].join(
    "\n",
  );
}
