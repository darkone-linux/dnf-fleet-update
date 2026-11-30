// Location of a roaming host from `getent ahostsv4` of the neutral harmonia name.

import { describe, expect, test } from "bun:test";
import type { Execution } from "./exec.ts";
import { parseLocation } from "./locate.ts";

function execution(
  exitCode: number | null,
  stdout: string[] = [],
  stderr: string[] = [],
  timedOut = false,
): Execution {
  return { result: { exitCode, signal: null, timedOut, durationMs: 0 }, stdout, stderr };
}

describe("parseLocation", () => {
  test("resolved: every address once, in answer order", () => {
    const lines = [
      "10.2.0.2        STREAM harmonia.dnf.internal",
      "10.2.0.2        DGRAM  ",
      "10.2.0.2        RAW    ",
      "10.2.0.7        STREAM ",
    ];

    expect(parseLocation(execution(0, lines))).toEqual({
      kind: "resolved",
      addresses: ["10.2.0.2", "10.2.0.7"],
    });
  });

  test("exit 2, the name is not found: away from any zone", () => {
    expect(parseLocation(execution(2))).toEqual({ kind: "away" });
  });

  test("unreachable, timed out or answered with nothing: unknown, with the reason", () => {
    const ssh = execution(255, [], ["ssh: connect to host lt-cp port 22: No route to host"]);

    expect(parseLocation(ssh)).toEqual({
      kind: "unknown",
      reason: "exit 255: ssh: connect to host lt-cp port 22: No route to host",
    });
    expect(parseLocation(execution(null, [], [], true))).toEqual({
      kind: "unknown",
      reason: "timed out",
    });
    expect(parseLocation(execution(0, ["garbage"]))).toEqual({
      kind: "unknown",
      reason: "no address resolved",
    });
  });
});
