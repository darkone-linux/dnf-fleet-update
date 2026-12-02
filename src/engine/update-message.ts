// Subject of an update commit (spec § Étapes, 1): with `--ai-commit-message`,
// what the update brings, summarised by the AI; the option's message otherwise.
//
// Read after `git add`, without nix or network: commits, then both locks.

import { quiet } from "../ai/analysis.ts";
import { UPDATE_PREFIX, writeCommitMessage } from "../ai/commit-message.ts";
import { gitLogSubjects, gitShow } from "./commands/workspace.ts";
import { log, type RunContext } from "./context.ts";
import { describeFailure, execute, succeeded } from "./exec.ts";
import { type InputChange, type LockedInput, lockChanges, parseFlakeLock } from "./nix-output.ts";
import type { CommandSpec } from "./ports.ts";

export type UpdateRepo = "dnf" | "consumer";

export interface CommitLine {
  hash: string;
  subject: string;
}

/** What one update commit ships, as the AI is told. */
export interface UpdateSummary {
  repo: UpdateRepo;

  /** Commits of the repository since its last update, newest first. */
  commits: CommitLine[];

  /** Direct inputs moved; `dnf` left out when `dnfCommits` stands for it. */
  inputs: InputChange[];

  /** Consumer in codev: commits of `dnf/` the realigned lock brings, newest first. */
  dnfCommits?: CommitLine[];
}

/** Commits read per range: a long-forgotten update must not flood the prompt. */
export const MAX_COMMITS = 50;

/** Partial run: the consumer subject keeps its target (spec § Étapes, 1). */
export function subjectPrefix(repo: UpdateRepo, on: string | undefined): string {
  return repo === "consumer" && on !== undefined ? `${UPDATE_PREFIX}${on}: ` : UPDATE_PREFIX;
}

/** `git log --format=%h%x09%s` lines; a line without a subject is skipped. */
export function parseCommits(lines: readonly string[]): CommitLine[] {
  return lines.flatMap((line) => {
    const tab = line.indexOf("\t");
    const hash = line.slice(0, tab).trim();
    const subject = line.slice(tab + 1).trim();
    return tab < 1 || subject === "" ? [] : [{ hash, subject }];
  });
}

/** Newest first, cut at the previous update: what this one ships first. */
export function commitsSinceUpdate(commits: readonly CommitLine[]): CommitLine[] {
  const last = commits.findIndex((commit) => commit.subject.startsWith(UPDATE_PREFIX.trim()));
  return last === -1 ? [...commits] : commits.slice(0, last);
}

export const emptySummary = (summary: UpdateSummary): boolean =>
  summary.commits.length === 0 &&
  summary.inputs.length === 0 &&
  (summary.dnfCommits?.length ?? 0) === 0;

/** Stdout, or `undefined` once the failure is said: the summary goes on without it. */
async function stdoutOf(
  context: RunContext,
  what: string,
  spec: CommandSpec,
): Promise<string[] | undefined> {
  if (context.signal.aborted) return undefined;

  // No run log: a lock is hundreds of lines, read twice per commit.
  const execution = await execute(context, spec);
  if (succeeded(execution.result)) return execution.stdout;
  if (!context.signal.aborted) {
    log(context, "warn", `commit summary: ${what} failed: ${describeFailure(execution)}`);
  }
  return undefined;
}

async function readLock(
  context: RunContext,
  directory: string,
  object: string,
): Promise<Map<string, LockedInput> | undefined> {
  const what = `git show ${object}`;
  const lines = await stdoutOf(context, what, gitShow(directory, object, context.params.timeouts));
  if (lines === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(lines.join("\n"));
  } catch {
    log(context, "warn", `commit summary: ${what}: not JSON`);
    return undefined;
  }
  const lock = parseFlakeLock(json);
  if (lock.ok) return lock.value;
  log(context, "warn", `commit summary: ${what}: ${lock.error}`);
  return undefined;
}

/** Index against HEAD: the staged update, before `git commit`. */
export async function collectSummary(
  context: RunContext,
  repo: UpdateRepo,
): Promise<UpdateSummary> {
  const { workspace, codev } = context;
  const { timeouts } = context.params;
  const dnf = `${workspace}/dnf`;
  const directory = repo === "dnf" ? dnf : workspace;

  const history = await stdoutOf(
    context,
    "git log",
    gitLogSubjects(directory, "HEAD", MAX_COMMITS, timeouts),
  );
  const commits = commitsSinceUpdate(parseCommits(history ?? []));
  const before = await readLock(context, directory, "HEAD:flake.lock");
  const after = before && (await readLock(context, directory, ":flake.lock"));
  const inputs = before && after ? lockChanges(before, after) : [];
  const summary: UpdateSummary = { repo, commits, inputs };
  if (repo === "dnf" || !codev) return summary;

  // Codev: the `dnf` entry becomes the commits it brings, when they can be read.
  const moved = inputs.find((change) => change.name === "dnf" && change.kind === "updated");
  if (moved?.kind !== "updated" || !moved.from.rev || !moved.to.rev) return summary;
  const range = `${moved.from.rev}..${moved.to.rev}`;
  const brought = await stdoutOf(
    context,
    `git log ${range}`,
    gitLogSubjects(dnf, range, MAX_COMMITS, timeouts),
  );
  if (brought === undefined) return summary;
  return {
    ...summary,
    inputs: inputs.filter((change) => change !== moved),
    dnfCommits: parseCommits(brought),
  };
}

/**
 * Subject of the update commit of `repo`. Never fails: without the option, an
 * AI, a summary or a valid answer, `fallback` (spec § Intégration IA).
 */
export async function updateMessage(
  context: RunContext,
  repo: UpdateRepo,
  fallback: string,
): Promise<string> {
  if (!context.params.aiCommitMessage || quiet(context)) return fallback;
  const summary = await collectSummary(context, repo);
  if (emptySummary(summary) || quiet(context)) return fallback;
  const prefix = subjectPrefix(repo, context.params.on);
  return (await writeCommitMessage(context, summary, prefix)) ?? fallback;
}
