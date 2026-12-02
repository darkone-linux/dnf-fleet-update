// Update commit subject written by the AI (spec § Étapes, 1): one session
// without any tool, the summary in the prompt, the answer held to the
// `commit-msg` gate before git sees it.

import { log, type RunContext } from "../engine/context.ts";
import type { InputChange, LockedInput } from "../engine/nix-output.ts";
import type { CommitLine, UpdateSummary } from "../engine/update-message.ts";
import { aiLabel } from "../model/ai-labels.ts";
import { fail, ok, type Result } from "../model/result.ts";
import { askAi } from "./session.ts";

/** `dnf/scripts/check-commit-msg.sh`: characters, not bytes. */
export const MAX_SUBJECT = 80;

export const UPDATE_PREFIX = "chore(update): ";

/** Same gate as `check-commit-msg.sh`: a subject it refuses would stop the update. */
const GATE =
  /^(feat|fix|perf|refactor|docs|test|build|ci|chore|security|revert)\([a-z0-9._,/-]+\)!?: \S/;

// Replaces the tool's own system prompt: no agent persona, no preamble.
export const COMMIT_SYSTEM = [
  "You write the subject line of a git commit that updates a NixOS deployment.",
  "Answer with that text only: one line, English, no quotes, no trailing period.",
  "Never mention AI, an assistant or a model.",
].join("\n");

const length = (text: string): number => [...text].length;

const date = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

/** Date of the locked commit, its short revision without one, `?` otherwise. */
function version(input: LockedInput): string {
  if (input.lastModified !== undefined) return date(input.lastModified);
  return input.rev?.slice(0, 7) ?? input.narHash?.slice(7, 14) ?? "?";
}

function inputLine(change: InputChange): string {
  switch (change.kind) {
    case "added":
      return `${change.name}: added (${version(change.to)})`;
    case "removed":
      return `${change.name}: removed`;
    case "updated": {
      const { from, to } = change;
      const ref = from.ref === to.ref ? "" : `, ref ${from.ref ?? "none"} -> ${to.ref ?? "none"}`;
      return `${change.name}: ${version(from)} -> ${version(to)}${ref}`;
    }
  }
}

const commitLines = (commits: readonly CommitLine[]): string[] =>
  commits.map((commit) => `- ${commit.subject}`);

/** `room`: characters left after the prefix the tool writes itself. */
export function commitPrompt(summary: UpdateSummary, prefix: string, room: number): string {
  const { repo, commits, inputs, dnfCommits } = summary;
  const what =
    repo === "dnf"
      ? "dnf/, the NixOS framework. It is public: name no host, user or site."
      : "the consumer project, the fleet configuration built on the framework dnf/.";
  const lines = [
    `Repository: ${what}`,
    `Your answer follows "${prefix}" in the subject and must fit in ${room} characters.`,
    "Name the most significant changes first: features and fixes before routine input",
    "bumps, nixpkgs and home-manager before minor inputs. Group related changes.",
  ];
  if (commits.length > 0) {
    lines.push("", "Commits since the previous update, newest first:", ...commitLines(commits));
  }
  if (dnfCommits !== undefined && dnfCommits.length > 0) {
    lines.push("", "Framework (dnf/) commits this update brings, newest first:");
    lines.push(...commitLines(dnfCommits));
  }
  if (inputs.length > 0) {
    lines.push("", "Flake inputs this update moves (old -> new commit date):");
    lines.push(...inputs.map((change) => `- ${inputLine(change)}`));
  }
  return lines.join("\n");
}

/** Wrapping a model may add around a one-line answer. */
const QUOTES = /^[`"']+|[`"']+$/g;

/**
 * The answer as a subject: one line, the prefix the tool owns, the gate of
 * the repository. Rejects with the reason the feed gives.
 */
export function commitSubject(answer: readonly string[], prefix: string): Result<string> {
  const lines = answer.map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0) return fail("empty answer");
  if (lines.length > 1) return fail("more than one line");

  // The model repeating the prefix it was shown, or its type and scope alone.
  let text = (lines[0] ?? "").replace(QUOTES, "").trim();
  const repeated = [prefix.trim(), UPDATE_PREFIX.trim()].find((start) => text.startsWith(start));
  if (repeated !== undefined) text = text.slice(repeated.length);
  text = text.replace(/\.+$/, "").trim();
  if (text === "") return fail("empty answer");

  const subject = `${prefix}${text}`;
  if (!GATE.test(subject)) return fail("not <type>(<scope>): <subject>");
  if (length(subject) > MAX_SUBJECT) {
    return fail(`subject over ${MAX_SUBJECT} chars (${length(subject)})`);
  }
  return ok(subject);
}

/** `undefined`: no answer (the session said why), or one refused (said here). */
export async function writeCommitMessage(
  context: RunContext,
  summary: UpdateSummary,
  prefix: string,
): Promise<string | undefined> {
  const room = MAX_SUBJECT - length(prefix);
  if (room <= 0) return undefined;
  const name = summary.repo === "dnf" ? "dnf/" : "consumer";
  const answer = await askAi(context, {
    id: `commit-${summary.repo}`,
    summary: `writing the ${name} commit message`,
    prompt: commitPrompt(summary, prefix, room),
    system: COMMIT_SYSTEM,
  });
  if (answer.length === 0) return undefined;
  const subject = commitSubject(answer, prefix);
  if (subject.ok) return subject.value;
  log(context, "warn", aiLabel(`${name} commit message refused: ${subject.error}, default kept`));
  return undefined;
}
