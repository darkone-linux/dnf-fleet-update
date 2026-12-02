// Update step on fakes: order of the commands, commits only on changes.

import { describe, expect, test } from "bun:test";
import { fakeRunContext, feed } from "../../testing/fakes.ts";
import { update } from "./update.ts";

const stdout = (line: string) => [{ stream: "stdout" as const, line }];

describe("update", () => {
  test("codev: consumer then dnf/ inputs, clean, dnf/ commit, lock realigned", async () => {
    const context = fakeRunContext({
      codev: true,
      commands: [
        { match: ["nix", "flake", "update", "dnf"] },
        { match: ["nix", "flake", "update"] },
        { match: ["just", "clean"] },
        { match: ["git", "-C", "/ws/dnf", "status"], output: stdout(" M flake.lock") },
        { match: ["git", "-C", "/ws/dnf", "rev-parse"], output: stdout("0a1b2c3d") },
        { match: ["git", "-C", "/ws/dnf"] },
        { match: ["git", "-C", "/ws", "status"] },
      ],
    });

    expect(await update(context)).toBe(true);

    const commands = context.commands.calls.map(
      (call) => call.argv.slice(0, 4).join(" ") + (call.cwd === undefined ? "" : ` @ ${call.cwd}`),
    );
    expect(commands).toEqual([
      "nix flake update --refresh @ /ws",
      "nix flake update --refresh @ /ws/dnf",
      "just clean @ /ws",
      "git -C /ws/dnf status",
      "git -C /ws/dnf add",
      "git -C /ws/dnf commit",
      "git -C /ws/dnf rev-parse",
      "nix flake update dnf @ /ws",
      "git -C /ws status",
    ]);
    expect(context.events.events).toContainEqual({
      t: 0,
      kind: "commit",
      repo: "dnf",
      rev: "0a1b2c3d",
      message: "chore(update): regular flake upgrade",
    });
    expect(feed(context.events.events)).toContain("info consumer: nothing to commit");
    expect(context.events.events.at(-1)).toEqual({
      t: 0,
      kind: "step.end",
      step: "update",
      status: "ok",
    });
    expect(context.run.logs.get("update")).toContain("$ just clean");
  });

  test("--ai-commit-message: each subject written from what is staged, before its commit", async () => {
    const lock = JSON.stringify({ version: 7, root: "root", nodes: { root: { inputs: {} } } });
    const context = fakeRunContext({
      codev: true,
      params: { aiCommitMessage: true },
      commands: [
        { match: ["nix", "flake", "update", "dnf"] },
        { match: ["nix", "flake", "update"] },
        { match: ["just", "clean"] },
        { match: ["git", "-C", "/ws/dnf", "status"], output: stdout(" M flake.lock") },
        { match: ["git", "-C", "/ws/dnf", "log"], output: stdout("e1\tfeat(zsh): locate alias") },
        { match: ["git", "-C", "/ws/dnf", "show"], output: stdout(lock) },
        { match: ["git", "-C", "/ws/dnf", "rev-parse"], output: stdout("0a1b2c3d") },
        { match: ["git", "-C", "/ws/dnf"] },
        { match: ["git", "-C", "/ws", "status"], output: stdout(" M flake.lock") },
        { match: ["git", "-C", "/ws", "log"], output: stdout("c1\tfeat(printing): epson") },
        { match: ["git", "-C", "/ws", "show"], output: stdout(lock) },
        { match: ["git", "-C", "/ws", "rev-parse"], output: stdout("9f8e7d") },
        { match: ["git", "-C", "/ws"] },
        { match: ["claude"], output: stdout("zsh locate alias"), once: true },
        { match: ["claude"], output: stdout("shared Epson printer") },
      ],
    });

    expect(await update(context)).toBe(true);

    const commands = context.commands.calls
      .map((call) => call.argv.slice(0, 4).join(" "))
      .filter((line) => line.startsWith("git") || line.startsWith("claude"));
    expect(commands).toEqual([
      "git -C /ws/dnf status",
      "git -C /ws/dnf add",
      "git -C /ws/dnf log",
      "git -C /ws/dnf show",
      "git -C /ws/dnf show",
      "claude -p --model opus",
      "git -C /ws/dnf commit",
      "git -C /ws/dnf rev-parse",
      "git -C /ws status",
      "git -C /ws add",
      "git -C /ws log",
      "git -C /ws show",
      "git -C /ws show",
      "claude -p --model opus",
      "git -C /ws commit",
      "git -C /ws rev-parse",
    ]);
    const commits = context.events.events.flatMap((event) =>
      event.kind === "commit" ? [`${event.repo} ${event.message}`] : [],
    );
    expect(commits).toEqual([
      "dnf chore(update): zsh locate alias",
      "consumer chore(update): shared Epson printer",
    ]);
  });

  test("aborted now while the AI writes: nothing committed, no failure reported", async () => {
    const lock = JSON.stringify({ version: 7, root: "root", nodes: { root: { inputs: {} } } });
    const context = fakeRunContext({
      params: { consumerFlake: false, aiCommitMessage: true },
      commands: [
        { match: ["just", "clean"] },
        { match: ["git", "-C", "/ws", "status"], output: stdout(" M flake.lock") },
        { match: ["git", "-C", "/ws", "log"], output: stdout("c1\tfeat(printing): epson") },
        { match: ["git", "-C", "/ws", "show"], output: stdout(lock) },
        { match: ["git", "-C", "/ws", "add"] },
        { match: ["claude"], onRun: () => context.flow.abort("now", "operator") },
      ],
    });

    expect(await update(context)).toBe(false);

    expect(context.commands.calls.some((call) => call.argv[3] === "commit")).toBe(false);
    expect(feed(context.events.events).filter((line) => line.startsWith("error git"))).toEqual([]);
    expect(context.events.events.some((event) => event.kind === "step.end")).toBe(false);
  });

  test("outside codev, no flake update: clean and the consumer commit only", async () => {
    const context = fakeRunContext({
      params: { consumerFlake: false, consumerMessage: "chore(update): gw-*" },
      commands: [
        { match: ["just", "clean"] },
        { match: ["git", "-C", "/ws", "status"], output: stdout("M  var/generated/hosts.nix") },
        { match: ["git", "-C", "/ws", "rev-parse"], output: stdout("9f8e7d") },
        { match: ["git", "-C", "/ws"] },
      ],
    });

    expect(await update(context)).toBe(true);

    expect(context.commands.calls.map((call) => call.argv[0])).toEqual([
      "just",
      "git",
      "git",
      "git",
      "git",
    ]);
    expect(feed(context.events.events)).toContain("ok commit consumer chore(update): gw-*");
  });

  test("a failed clean stops the step before any commit", async () => {
    const context = fakeRunContext({
      params: { consumerFlake: false },
      commands: [
        {
          match: ["just", "clean"],
          exitCode: 1,
          output: [{ stream: "stderr", line: "statix: 2 warnings" }],
        },
      ],
    });

    expect(await update(context)).toBe(false);

    expect(feed(context.events.events)).toContain(
      "error just clean failed: exit 1: statix: 2 warnings",
    );
    expect(context.events.events.at(-1)).toMatchObject({ kind: "step.end", status: "error" });
    expect(context.commands.calls).toHaveLength(1);
  });

  test("aborted now during a command: no failure reported, the step does not end", async () => {
    const context = fakeRunContext({
      params: { consumerFlake: false },
      commands: [{ match: ["just", "clean"], onRun: () => context.flow.abort("now", "operator") }],
    });

    expect(await update(context)).toBe(false);

    expect(feed(context.events.events)).toEqual(["info just clean"]);
    expect(context.events.events.some((event) => event.kind === "step.end")).toBe(false);
  });
});
