// Whole runs with `--ai-commit-message`: update subjects written by the AI,
// and the defaults back whenever its answer cannot be committed.

import { expect, test } from "bun:test";
import { simulateRun } from "../../src/testing/runs.ts";

test("codev: both subjects from the AI, the dnf/ range read for the consumer", async () => {
  const run = await simulateRun({
    argv: ["--no-ui", "--ai-commit-message"],
    codev: true,
    updates: { dnf: true, consumer: true },
    ai: ["nixpkgs and sim changes"],
  });

  expect(run.exitCode).toBe(0);
  expect(run.sim.commits).toEqual([
    { repo: "dnf", message: "chore(update): nixpkgs and sim changes" },
    { repo: "consumer", message: "chore(update): nixpkgs and sim changes" },
  ]);

  // dnf/ history, consumer history, then what the realigned lock brings from dnf/.
  expect(run.sim.count("log")).toBe(3);
  expect(run.recorded?.report).toContain(
    "- Commits: dnf/ d000000 chore(update): nixpkgs and sim changes; consumer c000000 chore(update): nixpkgs and sim changes",
  );
});

test("an answer the gate would refuse: default subjects, the run unaffected", async () => {
  const run = await simulateRun({
    argv: ["--no-ui", "--ai-commit-message", "--commit-message", "chore(update): by hand"],
    updates: { consumer: true },
    ai: ["x".repeat(80)],
  });

  expect(run.exitCode).toBe(0);
  expect(run.sim.commits).toEqual([{ repo: "consumer", message: "chore(update): by hand" }]);
  expect(run.feed).toContain(
    "warn AI consumer commit message refused: subject over 80 chars (95), default kept",
  );
});
