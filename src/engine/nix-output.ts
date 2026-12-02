// Parsers of nix output: `nix-eval-jobs` lines, `--log-format internal-json`,
// the lock of `nix flake metadata --json`, and `flake.lock` itself.
//
// Outside data, one line at a time; a line that does not fit is data too
// (`invalid`, `raw`), never an exception.

import { z } from "zod";
import { fail, ok, type Result } from "../model/result.ts";

/** A store path of the local store: safe as an argv item and in a remote shell word. */
export const STORE_PATH = /^\/nix\/store\/[0-9a-z]{32}-[a-zA-Z0-9+._?=-]+$/;

const storePath = z.string().regex(STORE_PATH);

const evalOk = z.object({
  attr: z.string(),
  drvPath: storePath.refine((path) => path.endsWith(".drv")),
  outputs: z.object({ out: storePath }),
});

const evalError = z.object({
  attr: z.string(),
  error: z.string(),
  fatal: z.boolean().nullish(),
});

export type EvalJob =
  | { kind: "ok"; host: string; drvPath: string; outPath: string }

  // `fatal`: nix-eval-jobs gave up on the whole evaluation, not just this host.
  | { kind: "error"; host: string; message: string; fatal: boolean }
  | { kind: "invalid"; line: string };

/** Exit code `0` even with errors: the outcome of each host is its line. */
export function parseEvalJob(line: string): EvalJob {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return { kind: "invalid", line };
  }

  const error = evalError.safeParse(json);
  if (error.success) {
    return {
      kind: "error",
      host: error.data.attr,
      message: stripAnsi(error.data.error),
      fatal: error.data.fatal === true,
    };
  }
  const job = evalOk.safeParse(json);
  if (job.success) {
    return {
      kind: "ok",
      host: job.data.attr,
      drvPath: job.data.drvPath,
      outPath: job.data.outputs.out,
    };
  }
  return { kind: "invalid", line };
}

/** Where a path went: pushed by the builder, or substituted by the host itself. */
export type CopyDirection = "pushed" | "pulled";

const COPY_PATH = /^copying path '([^']+)' (to|from) '([^']+)'/;

export interface CopiedPath {
  path: string;
  direction: CopyDirection;

  /** Store the line names: the destination when pushed, a substituter when pulled. */
  store: string;
}

/**
 * `copying path '…' to 'ssh-ng://…'` and `copying path '…' from '<substituter>'`
 * of `nix copy` (spec § Rapport). `undefined` on any other line.
 */
export function parseCopyPath(line: string): CopiedPath | undefined {
  const match = COPY_PATH.exec(stripAnsi(line).trim());
  const path = match?.[1];
  const store = match?.[3];
  if (path === undefined || store === undefined || !STORE_PATH.test(path)) return undefined;
  return { path, direction: match?.[2] === "to" ? "pushed" : "pulled", store };
}

/** SRI sha256 of a NAR, as a flake lock records it. */
export const NAR_HASH = /^sha256-[A-Za-z0-9+/]{43}=$/;

/** Locked GitHub reference, `narHash` percent-encoded: safe as an argv item. */
export const GITHUB_REF =
  /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[0-9a-f]{40}\?narHash=sha256-[A-Za-z0-9%]+$/;

/** One source of the flake lock a host can fetch from its origin. */
export interface LockedSource {
  ref: string;
  narHash: string;
}

/** `host` absent: GitHub itself, not an Enterprise instance. */
const lockedGithub = z.object({
  type: z.literal("github"),
  owner: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  rev: z.string().regex(/^[0-9a-f]{40}$/),
  narHash: z.string().regex(NAR_HASH),
  host: z.undefined().optional(),
});

const flakeMetadata = z.object({
  locks: z.object({ nodes: z.record(z.string(), z.object({ locked: z.unknown().optional() })) }),
});

/**
 * GitHub sources of the lock, one per `narHash`: a node locked otherwise is
 * skipped, left to the copy. Fails only when the output is no lock at all.
 */
export function parseLockedSources(json: unknown): Result<LockedSource[]> {
  const parsed = flakeMetadata.safeParse(json);
  if (!parsed.success) return fail(`flake metadata: ${z.prettifyError(parsed.error)}`);
  const sources = new Map<string, LockedSource>();
  for (const node of Object.values(parsed.data.locks.nodes)) {
    const github = lockedGithub.safeParse(node.locked);
    if (!github.success) continue;
    const { owner, repo, rev, narHash } = github.data;
    const ref = `github:${owner}/${repo}/${rev}?narHash=${encodeURIComponent(narHash)}`;
    sources.set(narHash, { ref, narHash });
  }
  return ok([...sources.values()]);
}

/** Git revision: safe as an argv item, in a range too. */
export const GIT_REV = /^[0-9a-f]{40}$/;

/** A direct input of a `flake.lock`, what tells two locks of it apart. */
export interface LockedInput {
  /** Git and GitHub inputs; absent on a tarball or a path. */
  rev?: string;
  narHash?: string;

  /** Seconds since the epoch: commit date of the locked revision. */
  lastModified?: number;

  /** Branch or tag the input follows (`original.ref`). */
  ref?: string;
}

export type InputChange =
  | { kind: "updated"; name: string; from: LockedInput; to: LockedInput }
  | { kind: "added"; name: string; to: LockedInput }
  | { kind: "removed"; name: string; from: LockedInput };

// A revision that is no git hash is dropped, not fatal: it is never used then.
const lockNode = z.object({
  inputs: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  locked: z
    .object({
      rev: z.string().regex(GIT_REV).optional().catch(undefined),
      narHash: z.string().optional(),
      lastModified: z.number().optional(),
    })
    .optional(),
  original: z.object({ ref: z.string().optional() }).optional(),
});

const flakeLock = z.object({ root: z.string(), nodes: z.record(z.string(), lockNode) });

/** Direct inputs of a `flake.lock`, by name; a `follows` is another input's, left out. */
export function parseFlakeLock(json: unknown): Result<Map<string, LockedInput>> {
  const parsed = flakeLock.safeParse(json);
  if (!parsed.success) return fail(`flake.lock: ${z.prettifyError(parsed.error)}`);
  const { root, nodes } = parsed.data;
  const inputs = new Map<string, LockedInput>();
  for (const [name, key] of Object.entries(nodes[root]?.inputs ?? {})) {
    if (typeof key !== "string") continue;
    const node = nodes[key];
    inputs.set(name, {
      rev: node?.locked?.rev,
      narHash: node?.locked?.narHash,
      lastModified: node?.locked?.lastModified,
      ref: node?.original?.ref,
    });
  }
  return ok(inputs);
}

const sameInput = (a: LockedInput, b: LockedInput): boolean =>
  a.rev === b.rev && a.narHash === b.narHash && a.ref === b.ref;

/** Inputs an update moved, in the order of the new lock, removed ones last. */
export function lockChanges(
  before: ReadonlyMap<string, LockedInput>,
  after: ReadonlyMap<string, LockedInput>,
): InputChange[] {
  const changes: InputChange[] = [];
  for (const [name, to] of after) {
    const from = before.get(name);
    if (from === undefined) changes.push({ kind: "added", name, to });
    else if (!sameInput(from, to)) changes.push({ kind: "updated", name, from, to });
  }
  for (const [name, from] of before) {
    if (!after.has(name)) changes.push({ kind: "removed", name, from });
  }
  return changes;
}

const PATH_SIZE = /^\/nix\/store\/\S+\s+(\d+)$/;

/** Bytes of a `nix path-info --size` line; `undefined` on anything else. */
export function parsePathSize(line: string): number | undefined {
  const size = PATH_SIZE.exec(line.trim())?.[1];
  return size === undefined ? undefined : Number(size);
}

/** Cause of a nix error on one line: the last `error:` of its trace, else its first line. */
export function errorSummary(message: string): string {
  const lines = stripAnsi(message)
    .split("\n")
    .map((line) => line.trim());
  const causes = lines.flatMap((line) => /^error:\s*(\S.*)$/.exec(line)?.[1] ?? []);
  return causes.at(-1) ?? lines.find((line) => line !== "")?.replace(/^error:\s*/, "") ?? "";
}

const CANNOT_BUILD = /^error: Cannot build '(\/nix\/store\/[^']+\.drv)'\./;
const OWN_FAILURE = /^Reason: builder failed with exit code \d+/;

/**
 * Derivation whose own builder exited non-zero, from one nix `error`: the
 * cause behind the `N dependencies failed` chain. A builder killed by a
 * signal (OOM) is not one: another machine may succeed.
 */
export function failedDerivation(message: string): string | undefined {
  const lines = stripAnsi(message)
    .split("\n")
    .map((line) => line.trim());
  if (!lines.some((line) => OWN_FAILURE.test(line))) return undefined;
  return CANNOT_BUILD.exec(lines[0] ?? "")?.[1];
}

// Curl's words for a network that did not answer, as Nix and git print them.
// A 404 or a hash mismatch is not one: it fails the same anywhere.
const UNREACHABLE =
  "Could not resolve|Couldn't resolve|Couldn't connect|Failed to connect|Timeout was reached|Connection timed out|Network is unreachable|Temporary failure in name resolution";
const UNREACHABLE_FETCH = new RegExp(`unable to (?:download|access) '[^']+':.*(?:${UNREACHABLE})`);

/** nixpkgs `fetchurl`: every mirror tried, curl said why. */
const NO_MIRROR = /cannot download \S+ from any mirror/;
const CURL_UNREACHABLE = /curl: \((?:6|7|28)\)/;

/**
 * A fetch the builder's network missed, from one nix `error`: the environment
 * failed, not the derivation, another machine may succeed (spec § Erreurs et
 * réparations, téléchargement manqué).
 */
export function missedFetch(message: string): boolean {
  const text = stripAnsi(message);
  return UNREACHABLE_FETCH.test(text) || (NO_MIRROR.test(text) && CURL_UNREACHABLE.test(text));
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

// Activity types (`start`) and result types (`result`) of nix's logger.
const ACTIVITY_COPY_PATH = 100;
const ACTIVITY_BUILD = 105;
const RESULT_BUILD_LOG_LINE = 101;
const RESULT_SET_PHASE = 104;
const RESULT_POST_BUILD_LOG_LINE = 107;

// Verbosity of `msg`.
const LEVEL_ERROR = 0;
const LEVEL_WARN = 1;

export type NixLog =
  /** A build or a substitution starts: `building '…drv'`, `copying path '…' from '…'`. */
  | { kind: "activity"; text: string }
  | { kind: "line"; text: string }
  | { kind: "phase"; phase: string }
  | { kind: "error"; message: string }
  | { kind: "warning"; message: string }

  /** Not an internal-json line: plain stderr. */
  | { kind: "raw"; text: string };

const logSchema = z.object({
  action: z.string(),
  type: z.number().nullish(),
  level: z.number().nullish(),
  text: z.string().nullish(),
  msg: z.string().nullish(),
  fields: z.array(z.unknown()).nullish(),
});

const PREFIX = "@nix ";

/**
 * `undefined` for what the tool ignores: progress (tens of thousands of lines
 * per build), expectations, activity ends, chatty messages.
 */
export function parseNixLog(line: string): NixLog | undefined {
  if (!line.startsWith(PREFIX)) {
    return line.trim() === "" ? undefined : { kind: "raw", text: stripAnsi(line) };
  }

  // Fast path: progress results are the bulk of the stream.
  if (line.includes('"action":"result"') && !line.includes(`"type":${RESULT_BUILD_LOG_LINE}`)) {
    if (
      !line.includes(`"type":${RESULT_SET_PHASE}`) &&
      !line.includes(`"type":${RESULT_POST_BUILD_LOG_LINE}`)
    ) {
      return undefined;
    }
  }

  let json: unknown;
  try {
    json = JSON.parse(line.slice(PREFIX.length));
  } catch {
    return { kind: "raw", text: line };
  }
  const parsed = logSchema.safeParse(json);
  if (!parsed.success) return { kind: "raw", text: line };
  const { action, type, level, text, msg, fields } = parsed.data;
  const first = typeof fields?.[0] === "string" ? fields[0] : undefined;

  switch (action) {
    case "start":
      if ((type === ACTIVITY_BUILD || type === ACTIVITY_COPY_PATH) && text) {
        return { kind: "activity", text: stripAnsi(text) };
      }
      return undefined;
    case "result":
      if (
        (type === RESULT_BUILD_LOG_LINE || type === RESULT_POST_BUILD_LOG_LINE) &&
        first !== undefined
      ) {
        return { kind: "line", text: stripAnsi(first) };
      }
      if (type === RESULT_SET_PHASE && first !== undefined) return { kind: "phase", phase: first };
      return undefined;
    case "msg":
      if (msg === undefined || msg === null) return undefined;
      if (level === LEVEL_ERROR) return { kind: "error", message: stripAnsi(msg) };
      if (level === LEVEL_WARN) return { kind: "warning", message: stripAnsi(msg) };
      return undefined;
    default:
      return undefined;
  }
}
