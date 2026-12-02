// Update commit subject: what the AI is told, and what of its answer git sees.

import { describe, expect, test } from "bun:test";
import type { UpdateSummary } from "../engine/update-message.ts";
import { fakeRunContext, feed } from "../testing/fakes.ts";
import { commitPrompt, commitSubject, MAX_SUBJECT, writeCommitMessage } from "./commit-message.ts";

const PREFIX = "chore(update): ";

const SUMMARY: UpdateSummary = {
  repo: "dnf",
  commits: [{ hash: "ea90f93", subject: "feat(zsh): add a locate alias" }],
  inputs: [
    {
      kind: "updated",
      name: "microvm",
      from: { rev: "4".repeat(40), lastModified: 1795737600 },
      to: { rev: "b".repeat(40), lastModified: 1796083200 },
    },
    {
      kind: "updated",
      name: "nixpkgs",
      from: { lastModified: 1795737600, ref: "nixos-26.05" },
      to: { lastModified: 1796083200, ref: "nixos-26.11" },
    },
    { kind: "added", name: "qmd", to: { rev: "aa247d0e".padEnd(40, "0") } },
    { kind: "removed", name: "colmena", from: {} },
  ],
};

describe("commitSubject", () => {
  test("the answer follows the prefix, trimmed of quotes and trailing period", () => {
    expect(commitSubject(["  `zsh locate alias; microvm bump.`  ", ""], PREFIX)).toEqual({
      ok: true,
      value: "chore(update): zsh locate alias; microvm bump",
    });
  });

  test("a prefix the model repeats is not doubled", () => {
    const partial = "chore(update): gw-*: ";
    expect(commitSubject(["chore(update): microvm"], PREFIX)).toEqual({
      ok: true,
      value: "chore(update): microvm",
    });
    expect(commitSubject(["chore(update): gw-*: microvm"], partial)).toEqual({
      ok: true,
      value: "chore(update): gw-*: microvm",
    });
    expect(commitSubject(["chore(update): microvm"], partial)).toEqual({
      ok: true,
      value: "chore(update): gw-*: microvm",
    });
  });

  test("exactly the gate's length passes, one character more is refused", () => {
    const room = MAX_SUBJECT - PREFIX.length;
    expect(commitSubject(["x".repeat(room)], PREFIX).ok).toBe(true);
    expect(commitSubject(["x".repeat(room + 1)], PREFIX)).toEqual({
      ok: false,
      error: "subject over 80 chars (81)",
    });

    // Characters, not bytes: an arrow is one.
    expect(commitSubject(["→".repeat(room)], PREFIX).ok).toBe(true);
  });

  test("no answer, a preamble or a prefix the gate refuses: no subject", () => {
    expect(commitSubject([" ", ""], PREFIX)).toEqual({ ok: false, error: "empty answer" });
    expect(commitSubject(["``"], PREFIX)).toEqual({ ok: false, error: "empty answer" });
    expect(commitSubject(["Here is the subject:", "microvm bump"], PREFIX)).toEqual({
      ok: false,
      error: "more than one line",
    });
    expect(commitSubject(["microvm"], "chore(update):  ")).toEqual({
      ok: false,
      error: "not <type>(<scope>): <subject>",
    });
  });
});

describe("commitPrompt", () => {
  test("room, commits and inputs with their dates; dnf/ told it is public", () => {
    const prompt = commitPrompt(SUMMARY, PREFIX, 65);

    expect(prompt).toContain(
      'follows "chore(update): " in the subject and must fit in 65 characters',
    );
    expect(prompt).toContain("name no host, user or site");
    expect(prompt).toContain("- feat(zsh): add a locate alias");
    expect(prompt).toContain("- microvm: 2026-11-27 -> 2026-12-01");
    expect(prompt).toContain("- nixpkgs: 2026-11-27 -> 2026-12-01, ref nixos-26.05 -> nixos-26.11");
    expect(prompt).toContain("- qmd: added (aa247d0)");
    expect(prompt).toContain("- colmena: removed");
    expect(prompt).not.toContain("Framework (dnf/) commits");
  });

  test("consumer: the commits the realigned dnf/ brings, no empty section", () => {
    const prompt = commitPrompt(
      {
        repo: "consumer",
        commits: [],
        inputs: [],
        dnfCommits: [{ hash: "6ea3261", subject: "chore(update): microvm, nixos-hardware" }],
      },
      PREFIX,
      65,
    );

    expect(prompt).toContain("the consumer project");
    expect(prompt).not.toContain("name no host");
    expect(prompt).toContain(
      "Framework (dnf/) commits this update brings, newest first:\n- chore(update): microvm, nixos-hardware",
    );
    expect(prompt).not.toContain("Commits since the previous update");
    expect(prompt).not.toContain("Flake inputs");
  });
});

describe("writeCommitMessage", () => {
  test("one session without any tool, the subject from its answer", async () => {
    const context = fakeRunContext({
      commands: [{ match: ["claude"], output: [{ stream: "stdout", line: "zsh locate alias" }] }],
    });

    expect(await writeCommitMessage(context, SUMMARY, PREFIX)).toBe(
      "chore(update): zsh locate alias",
    );
    const argv = context.commands.calls[0]?.argv ?? [];
    expect(argv).toContain("--system-prompt");
    expect(argv).not.toContain("--mcp-config");
    expect(context.commands.calls[0]?.stdin).toContain("feat(zsh): add a locate alias");
    expect(context.events.events).toContainEqual({
      t: 0,
      kind: "ai",
      id: "commit-dnf",
      message: "writing the dnf/ commit message",
    });
  });

  test("a refused answer is said once, no subject", async () => {
    const context = fakeRunContext({
      commands: [{ match: ["claude"], output: [{ stream: "stdout", line: "x".repeat(70) }] }],
    });

    expect(await writeCommitMessage(context, SUMMARY, PREFIX)).toBeUndefined();
    expect(feed(context.events.events)).toEqual([
      "warn AI dnf/ commit message refused: subject over 80 chars (85), default kept",
    ]);
  });

  test("a failing tool or a prefix without room: no subject", async () => {
    const failing = fakeRunContext({ commands: [{ match: ["claude"], exitCode: 1 }] });
    expect(await writeCommitMessage(failing, SUMMARY, PREFIX)).toBeUndefined();

    const crowded = fakeRunContext();
    expect(await writeCommitMessage(crowded, SUMMARY, `chore(update): ${"x".repeat(70)}: `)).toBe(
      undefined,
    );
    expect(crowded.commands.calls).toHaveLength(0);
  });
});
