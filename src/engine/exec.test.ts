// Commands of the steps: the bounded retry a known trap asks for.

import { describe, expect, test } from "bun:test";
import { fakeRunContext, feed } from "../testing/fakes.ts";
import { describeFailure, execute } from "./exec.ts";
import type { Signature } from "./known-errors.ts";

const FLAKY: Signature[] = [
  {
    match: /connection reset/,
    message: "the link dropped mid-transfer",
    fix: { kind: "retry", max: 3 },
  },
];

const SPEC = { argv: ["nix", "copy"] as const, timeoutMs: 1000, killGraceMs: 10 };

const RESET = [{ stream: "stderr" as const, line: "error: connection reset by peer" }];

const TRUNCATED = [
  {
    stream: "stderr" as const,
    line: "error: cannot read file from tarball: Truncated tar archive",
  },
];

/** Fails with the trap `times` times, then succeeds. */
function flaky(times: number) {
  const failing = Array.from({ length: times }, () => ({
    match: ["nix"],
    exitCode: 1,
    output: RESET,
    once: true,
  }));
  return fakeRunContext({ signatures: FLAKY, commands: [...failing, { match: ["nix"] }] });
}

describe("execute", () => {
  test("a retryable trap is replayed up to its own bound, then gives up", async () => {
    const context = flaky(10);

    const execution = await execute(context, SPEC, { retryable: true });

    expect(context.commands.calls).toHaveLength(3);
    expect(execution.known?.fix).toEqual({ kind: "retry", max: 3 });
    expect(feed(context.events.events)).toEqual([
      "warn hint: the link dropped mid-transfer",
      "warn the link dropped mid-transfer, retrying",
      "warn the link dropped mid-transfer, retrying",
    ]);
  });

  test("a retry that works stops there", async () => {
    const context = flaky(1);

    const execution = await execute(context, SPEC, { retryable: true });

    expect(context.commands.calls).toHaveLength(2);
    expect(execution.result.exitCode).toBe(0);
    expect(execution.known).toBeUndefined();
  });

  test("secrets of the command are masked on its logged line, nowhere else", async () => {
    const context = fakeRunContext({ commands: [{ match: ["claude"] }] });
    const spec = {
      argv: ["claude", "--mcp-config", '{"Authorization":"Bearer s3cr3t"}'] as const,
      timeoutMs: 1000,
      killGraceMs: 10,
      secrets: ["s3cr3t"],
    };

    await execute(context, spec, { log: { phase: "ai" } });

    expect([...context.run.logs.values()].flat()).toEqual([
      `$ claude --mcp-config '{"Authorization":"Bearer ***"}'`,
    ]);
    expect(context.commands.calls[0]?.argv.at(-1)).toContain("s3cr3t");
  });

  // Run of 2026-12-02: nix said `Truncated tar archive`, the AI blamed the network.
  test("a timeout ends the command log with its bound: errors above may be the stop", async () => {
    const context = fakeRunContext({
      commands: [{ match: ["nix"], timedOut: true, output: TRUNCATED }],
    });

    const execution = await execute(context, SPEC, { log: { phase: "update" } });

    expect([...context.run.logs.values()].flat()).toEqual([
      "$ nix copy",
      "error: cannot read file from tarball: Truncated tar archive",
      "fleet-update: timed out after 1s, process group stopped: errors above may stem from the stop",
    ]);
    expect(describeFailure(execution)).toBe(
      "timed out after 1s: error: cannot read file from tarball: Truncated tar archive",
    );
  });

  // Activation, profile, commit: replaying them is not the same as retrying.
  test("a command that is not replayable runs once, trap or not", async () => {
    const context = flaky(10);

    const execution = await execute(context, SPEC);

    expect(context.commands.calls).toHaveLength(1);
    expect(execution.known?.message).toBe("the link dropped mid-transfer");
  });
});
