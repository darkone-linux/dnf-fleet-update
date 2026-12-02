// Commands on the consumer workspace: git, flake inputs, `just`, generated data.

import type { Timeouts } from "../../model/params.ts";
import type { AlertRoom } from "../matrix.ts";
import type { CommandSpec } from "../ports.ts";
import { limits } from "./limits.ts";

export type GeneratedFile = "hosts.nix" | "network.nix" | "matrix.nix";

/** `path`: that subtree only; an ignored one shows nothing. */
export function gitStatus(repo: string, timeouts: Timeouts, path?: string): CommandSpec {
  return {
    argv: ["git", "-C", repo, "status", "--porcelain", ...(path === undefined ? [] : ["--", path])],
    ...limits(timeouts.commit, timeouts),
  };
}

export function gitHead(repo: string, timeouts: Timeouts): CommandSpec {
  return { argv: ["git", "-C", repo, "rev-parse", "HEAD"], ...limits(timeouts.commit, timeouts) };
}

/** Clean tree checked beforehand: only the update lands in the commit. `path`: that subtree only. */
export function gitAddAll(repo: string, timeouts: Timeouts, path?: string): CommandSpec {
  return {
    argv: ["git", "-C", repo, "add", "--all", ...(path === undefined ? [] : ["--", path])],
    ...limits(timeouts.commit, timeouts),
  };
}

/** `<rev>:<path>` as committed, `:<path>` as staged. */
export function gitShow(repo: string, object: string, timeouts: Timeouts): CommandSpec {
  return { argv: ["git", "-C", repo, "show", object], ...limits(timeouts.commit, timeouts) };
}

/** `<hash>\t<subject>`, newest first, merges left out. `--`: a range is never a path. */
export function gitLogSubjects(
  repo: string,
  range: string,
  max: number,
  timeouts: Timeouts,
): CommandSpec {
  return {
    argv: [
      "git",
      "-C",
      repo,
      "log",
      "--no-merges",
      "--format=%h%x09%s",
      `--max-count=${max}`,
      range,
      "--",
    ],
    ...limits(timeouts.commit, timeouts),
  };
}

/** Path known to the index, content not staged: `git diff` shows a created file. */
export function gitIntentToAdd(repo: string, path: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["git", "-C", repo, "add", "--intent-to-add", "--", path],
    ...limits(timeouts.commit, timeouts),
  };
}

/**
 * Worktree against HEAD, whatever `validate` staged. `--no-ext-diff`: a
 * difftastic config would hand the model something unreadable.
 */
export function gitDiff(repo: string, path: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["git", "-C", repo, "diff", "--no-ext-diff", "--no-color", "HEAD", "--", path],
    ...limits(timeouts.commit, timeouts),
  };
}

/**
 * Index against HEAD, binary included: a patch `git apply` takes back, files
 * created too. Prefixes explicit: `diff.noprefix` would break `-p1`.
 */
export function gitStagedPatch(repo: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: [
      "git",
      "-C",
      repo,
      "diff",
      "--cached",
      "--binary",
      "--no-ext-diff",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    ],
    ...limits(timeouts.commit, timeouts),
  };
}

/** `amend`: a repair fix that did not hold is corrected in its own commit. */
export function gitCommit(
  repo: string,
  message: string,
  timeouts: Timeouts,
  amend = false,
): CommandSpec {
  return {
    argv: ["git", "-C", repo, "commit", ...(amend ? ["--amend"] : []), "-m", message],
    ...limits(timeouts.commit, timeouts),
  };
}

/** `git commit -- <path>`: whatever else the index holds stays out of this commit. */
export function gitCommitPath(
  repo: string,
  path: string,
  message: string,
  timeouts: Timeouts,
): CommandSpec {
  return {
    argv: ["git", "-C", repo, "commit", "-m", message, "--", path],
    ...limits(timeouts.commit, timeouts),
  };
}

/** Tracked files back to HEAD, index included: an uncommitted repair is no fix. */
export function gitDiscard(repo: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["git", "-C", repo, "reset", "--hard", "--quiet", "HEAD"],
    ...limits(timeouts.commit, timeouts),
  };
}

/** Untracked files removed; ignored ones (`var/deployments/`) and nested repos kept. */
export function gitCleanUntracked(repo: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["git", "-C", repo, "clean", "-d", "--force", "--quiet"],
    ...limits(timeouts.commit, timeouts),
  };
}

/** `--refresh`: the fetch cache of nix (`tarball-ttl`) hides newer revisions. */
export function flakeUpdate(repo: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["nix", "flake", "update", "--refresh"],
    cwd: repo,
    ...limits(timeouts.flakeUpdate, timeouts),
  };
}

/** Codev: the consumer lock follows `dnf/` HEAD, even under `--no-flake`. */
export function realignDnfLock(workspace: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["nix", "flake", "update", "dnf"],
    cwd: workspace,
    ...limits(timeouts.commit, timeouts),
  };
}

/**
 * Consumer lock on stdout, read by `parseLockedSources`. `--no-write-lock-file`:
 * a run never dirties the tree it checked clean.
 */
export function flakeMetadata(workspace: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["nix", "flake", "metadata", "--json", "--no-write-lock-file", workspace],
    ...limits(timeouts.commit, timeouts),
  };
}

export function justClean(workspace: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["just", "clean"],
    cwd: workspace,
    env: { QUIET: "1" },
    ...limits(timeouts.clean, timeouts),
  };
}

export function justGenerate(workspace: string, timeouts: Timeouts): CommandSpec {
  return {
    argv: ["just", "generate"],
    cwd: workspace,
    env: { QUIET: "1" },
    ...limits(timeouts.commit, timeouts),
  };
}

/**
 * One message to an alert room (spec § Rapport), body on stdin: the framework
 * owns the rooms and the token, the tool owns the text.
 */
export function sendMessage(
  workspace: string,
  room: AlertRoom,
  text: string,
  timeouts: Timeouts,
): CommandSpec {
  return {
    argv: ["just", "send-msg", room],
    cwd: workspace,
    stdin: text,
    ...limits(timeouts.matrix, timeouts),
  };
}

/** JSON on stdout, validated by `fleet.ts`. */
export function readGenerated(
  workspace: string,
  file: GeneratedFile,
  timeouts: Timeouts,
): CommandSpec {
  return {
    argv: ["nix-instantiate", "--eval", "--strict", "--json", `${workspace}/var/generated/${file}`],
    ...limits(timeouts.commit, timeouts),
  };
}
