// Update commit subject: what is collected for the AI, and the fallback that
// keeps the update going whatever the AI does.

import { describe, expect, test } from "bun:test";
import type { RunParams } from "../model/params.ts";
import { type CommandScript, fakeRunContext, feed } from "../testing/fakes.ts";
import {
  collectSummary,
  commitsSinceUpdate,
  MAX_COMMITS,
  parseCommits,
  subjectPrefix,
  updateMessage,
} from "./update-message.ts";

const out = (...lines: string[]) => lines.map((line) => ({ stream: "stdout" as const, line }));

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

/** A `flake.lock` whose direct inputs are locked at these revisions. */
function lock(revs: Record<string, string>): string {
  const nodes: Record<string, unknown> = { root: { inputs: {} } };
  const inputs: Record<string, string> = {};
  for (const [name, rev] of Object.entries(revs)) {
    inputs[name] = name;
    nodes[name] = { locked: { type: "git", rev, narHash: `sha256-${rev}`, lastModified: 1 } };
  }
  nodes.root = { inputs };
  return JSON.stringify({ version: 7, root: "root", nodes });
}

/** `git log` then both locks of one repository. */
function repo(directory: string, log: string[], before: string, after: string): CommandScript[] {
  return [
    { match: ["git", "-C", directory, "log"], output: out(...log), once: true },
    { match: ["git", "-C", directory, "show", "HEAD:flake.lock"], output: out(before) },
    { match: ["git", "-C", directory, "show", ":flake.lock"], output: out(after) },
  ];
}

const AI_ON: Partial<RunParams> = { aiCommitMessage: true };

const answer = (line: string): CommandScript => ({ match: ["claude"], output: out(line) });

describe("commit lines", () => {
  test("hash and subject; a line without a subject is skipped", () => {
    expect(parseCommits(["ea90f93\tfeat(zsh): locate\talias", "", "nohash", "abc\t "])).toEqual([
      { hash: "ea90f93", subject: "feat(zsh): locate\talias" },
    ]);
  });

  test("cut at the previous update; none: every commit read", () => {
    const commits = parseCommits([
      "3\tfeat(gnome): search",
      "2\tfix(qemu): bridge",
      "1\tchore(update): regular flake upgrade",
      "0\tfeat(old): shipped",
    ]);
    expect(commitsSinceUpdate(commits).map((commit) => commit.hash)).toEqual(["3", "2"]);
    expect(commitsSinceUpdate(commits.slice(0, 2))).toHaveLength(2);
    expect(commitsSinceUpdate(commits.slice(2))).toEqual([]);
  });

  test("the consumer of a partial run keeps its target", () => {
    expect(subjectPrefix("dnf", "gw-*")).toBe("chore(update): ");
    expect(subjectPrefix("consumer", undefined)).toBe("chore(update): ");
    expect(subjectPrefix("consumer", "gw-*")).toBe("chore(update): gw-*: ");
  });
});

describe("collectSummary", () => {
  test("dnf/: commits since its last update, direct inputs moved, bounded log", async () => {
    const context = fakeRunContext({
      codev: true,
      commands: repo(
        "/ws/dnf",
        ["e1\tfeat(zsh): locate alias", "e0\tchore(update): regular flake upgrade"],
        lock({ microvm: OLD, nixpkgs: OLD }),
        lock({ microvm: NEW, nixpkgs: OLD }),
      ),
    });

    const summary = await collectSummary(context, "dnf");

    expect(summary.commits).toEqual([{ hash: "e1", subject: "feat(zsh): locate alias" }]);
    expect(summary.inputs.map((change) => change.name)).toEqual(["microvm"]);
    expect(summary.dnfCommits).toBeUndefined();
    expect(context.commands.calls[0]?.argv).toEqual([
      "git",
      "-C",
      "/ws/dnf",
      "log",
      "--no-merges",
      "--format=%h%x09%s",
      `--max-count=${MAX_COMMITS}`,
      "HEAD",
      "--",
    ]);
  });

  test("consumer in codev: the dnf entry becomes the dnf/ commits of its range", async () => {
    const context = fakeRunContext({
      codev: true,
      commands: [
        ...repo(
          "/ws",
          ["c1\tfeat(printing): share the Epson"],
          lock({ dnf: OLD }),
          lock({ dnf: NEW }),
        ),
        {
          match: ["git", "-C", "/ws/dnf", "log"],
          output: out("d2\tchore(update): microvm", "d1\tfeat(zsh): locate alias"),
        },
      ],
    });

    const summary = await collectSummary(context, "consumer");

    expect(summary.commits.map((commit) => commit.hash)).toEqual(["c1"]);
    expect(summary.inputs).toEqual([]);
    expect(summary.dnfCommits?.map((commit) => commit.subject)).toEqual([
      "chore(update): microvm",
      "feat(zsh): locate alias",
    ]);
    expect(context.commands.calls.at(-1)?.argv.at(-2)).toBe(`${OLD}..${NEW}`);
  });

  test("outside codev the dnf entry stays an input: no dnf/ to read", async () => {
    const context = fakeRunContext({
      commands: repo("/ws", [], lock({ dnf: OLD }), lock({ dnf: NEW })),
    });

    const summary = await collectSummary(context, "consumer");

    expect(summary.inputs.map((change) => change.name)).toEqual(["dnf"]);
    expect(summary.dnfCommits).toBeUndefined();
  });

  test("a failed read loses its part only, said in the feed", async () => {
    const context = fakeRunContext({
      commands: [
        {
          match: ["git", "-C", "/ws", "log"],
          exitCode: 128,
          output: [{ stream: "stderr", line: "fatal: bad revision" }],
        },
        { match: ["git", "-C", "/ws", "show", "HEAD:flake.lock"], output: out("{") },
      ],
    });

    const summary = await collectSummary(context, "consumer");

    expect(summary).toEqual({ repo: "consumer", commits: [], inputs: [] });
    expect(feed(context.events.events)).toEqual([
      "warn commit summary: git log failed: exit 128: fatal: bad revision",
      "warn commit summary: git show HEAD:flake.lock: not JSON",
    ]);
  });
});

describe("updateMessage", () => {
  test("without the option: the fallback, nothing read, nothing asked", async () => {
    const context = fakeRunContext();

    expect(await updateMessage(context, "dnf", "chore(update): regular flake upgrade")).toBe(
      "chore(update): regular flake upgrade",
    );
    expect(context.commands.calls).toHaveLength(0);
  });

  test("the AI subject for dnf/", async () => {
    const context = fakeRunContext({
      codev: true,
      params: AI_ON,
      commands: [
        ...repo("/ws/dnf", ["e1\tfeat(zsh): locate alias"], lock({}), lock({})),
        answer("zsh locate alias"),
      ],
    });

    expect(await updateMessage(context, "dnf", "fallback")).toBe("chore(update): zsh locate alias");
  });

  test("a partial run: the consumer subject keeps its target before the AI text", async () => {
    const context = fakeRunContext({
      params: { ...AI_ON, on: "gw-*" },
      commands: [
        ...repo("/ws", [], lock({ nixpkgs: OLD }), lock({ nixpkgs: NEW })),
        answer("nixpkgs 12-01"),
      ],
    });

    expect(await updateMessage(context, "consumer", "chore(update): gw-*")).toBe(
      "chore(update): gw-*: nixpkgs 12-01",
    );
    expect(context.commands.calls.at(-1)?.stdin).toContain('follows "chore(update): gw-*: "');
  });

  test("nothing to summarise: the fallback, no AI paid", async () => {
    const context = fakeRunContext({
      params: AI_ON,
      commands: repo("/ws", ["c0\tchore(update): full fleet"], lock({}), lock({})),
    });

    expect(await updateMessage(context, "consumer", "chore(update): full fleet")).toBe(
      "chore(update): full fleet",
    );
    expect(context.commands.calls.some((call) => call.argv[0] === "claude")).toBe(false);
  });

  test("an AI that fails or answers out of the rules: the fallback", async () => {
    const failing = fakeRunContext({
      params: AI_ON,
      commands: [
        ...repo("/ws", ["c1\tfeat(x): y"], lock({}), lock({})),
        { match: ["claude"], exitCode: 1 },
      ],
    });
    expect(await updateMessage(failing, "consumer", "fallback")).toBe("fallback");

    const verbose = fakeRunContext({
      params: AI_ON,
      commands: [
        ...repo("/ws", ["c1\tfeat(x): y"], lock({}), lock({})),
        { match: ["claude"], output: out("Sure! Here it is:", "x") },
      ],
    });
    expect(await updateMessage(verbose, "consumer", "fallback")).toBe("fallback");
    expect(feed(verbose.events.events)).toContain(
      "warn AI consumer commit message refused: more than one line, default kept",
    );
  });

  test("AI closed for the run: the fallback, nothing read", async () => {
    const context = fakeRunContext({ params: AI_ON });
    context.ai.close("claude could not be started");

    expect(await updateMessage(context, "consumer", "fallback")).toBe("fallback");
    expect(context.commands.calls).toHaveLength(0);
  });
});
