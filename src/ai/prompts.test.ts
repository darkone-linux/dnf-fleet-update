// Prompt response shape: OpenTUI renders concise Markdown.

import { expect, test } from "bun:test";
import { initialPersisted } from "../model/persist.ts";
import { runPrompt, suggestionsPrompt, systemPrompt } from "./prompts.ts";

test("analysis and repair system prompts request concise Markdown", () => {
  expect(systemPrompt(undefined)).toContain("Markdown");
  expect(systemPrompt(undefined, "repair")).toContain("Markdown");
});

test("a level reaching the code and the hosts is told to dig to the first cause", () => {
  expect(systemPrompt("active")).toContain("scope user");
  expect(systemPrompt("repair", "repair")).toContain("search_code");
  expect(systemPrompt("passive")).not.toContain("first cause");
  expect(systemPrompt(undefined)).not.toContain("first cause");
});

test("the repair session is shown the code path, after the service action", () => {
  const acting = systemPrompt("repair", "repair");
  expect(acting.indexOf("service_action")).toBeLessThan(acting.indexOf("edit_code"));
  expect(acting).toContain("validate");
  expect(acting).toContain("commit");
});

test("the review session files suggestions and touches nothing", () => {
  const review = systemPrompt("active", "suggestions");
  expect(review).toContain("You change nothing");
  expect(review).toContain("suggest");
  expect(review).not.toContain("service_action");
});

test("an acting session is told its attempts, and that a fix spans files", () => {
  const acting = systemPrompt("repair", "build-repair", 6);
  expect(acting).toContain("You have 6 attempts");
  expect(acting).toContain("a series of edits up to the");
  expect(acting.indexOf("attempts")).toBeLessThan(acting.indexOf("Stop once validate passes"));
  expect(systemPrompt("active", "analysis", 6)).not.toContain("attempts");
});

test("the review reads what each repair session concluded, group named", () => {
  const prompt = suggestionsPrompt(initialPersisted(), [
    { host: "ms-a2", hosts: ["ms-a2", "nlt"], lines: ["Left for a human: register it."] },
  ]);
  expect(prompt).toContain("### Repair of ms-a2, nlt\nLeft for a human: register it.");
  expect(suggestionsPrompt(initialPersisted())).not.toContain("repair sessions");
});

// Run of 2026-12-02: told every host made it, the AI had to contradict its prompt.
test("a run stopped before any host is said so, never as every host deployed", () => {
  const initial = initialPersisted();
  const steps = { ...initial.steps, update: { status: "error" as const } };
  const stopped = runPrompt({ ...initial, steps });
  expect(stopped).toContain("No host was deployed: the run stopped at step update (error).");
  expect(stopped).not.toContain("Every host reached");
  expect(runPrompt(initial)).toContain("No host in this run.");
});

test("hosts all deployed or tested: every host reached the new generation", () => {
  const host = { name: "hcs", profile: "server", zone: "ag", state: "deployed" } as const;
  const hosts = [{ ...host, status: "deployed" as const }];
  expect(runPrompt({ ...initialPersisted(), hosts })).toContain(
    "Every host reached the new generation.",
  );
});
