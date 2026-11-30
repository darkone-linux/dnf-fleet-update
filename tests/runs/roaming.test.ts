// Whole runs with a nomadic host (spec `amelioration-apply-roaming.md`): built by
// the harmonia of the zone it is plugged into, pulled from it; away, built here
// and pushed.

import { expect, test } from "bun:test";
import { ExitCode } from "../../src/model/exit-codes.ts";
import { roamingHosts } from "../../src/testing/fleet.ts";
import { type RunOutcome, simulateRun } from "../../src/testing/runs.ts";

/** Store that built `lt-cp`: the delegated builder, `here` for the deployment machine. */
const builtOn = (run: RunOutcome) =>
  run.sim.commands.find((command) => command.kind === "build" && command.host === "lt-cp")
    ?.detail ?? "here";

test("at home: built on its zone's harmonia, pulled from it, nothing pushed", async () => {
  const run = await simulateRun({ hostsJson: roamingHosts("lt-cp") });

  expect(run.exitCode).toBe(ExitCode.Ok);
  expect(run.statuses["lt-cp"]).toBe("deployed");
  expect(run.feed).toContain("info lt-cp: roaming in zone cp: builder gw-cp");
  expect(builtOn(run)).toBe("gw-cp");
  expect(run.sim.count("copy", "lt-cp")).toBe(0);
});

test("plugged into another zone: that zone's harmonia builds it, the host pulls in LAN", async () => {
  const run = await simulateRun({
    hostsJson: roamingHosts("lt-cp"),
    behaviours: { "lt-cp": { pluggedInto: "ag" } },
  });

  expect(run.exitCode).toBe(ExitCode.Ok);
  expect(run.statuses["lt-cp"]).toBe("deployed");
  expect(run.feed).toContain("info lt-cp: roaming in zone ag: builder srv-ag");
  expect(builtOn(run)).toBe("srv-ag");
  expect(run.sim.count("copy", "lt-cp")).toBe(0);
  expect(run.recorded?.state?.hosts.find((host) => host.name === "lt-cp")?.builder).toBe("srv-ag");
});

test("away from every zone: built here, pushed, deployed all the same", async () => {
  const run = await simulateRun({
    hostsJson: roamingHosts("lt-cp"),
    behaviours: { "lt-cp": { pluggedInto: null } },
  });

  expect(run.exitCode).toBe(ExitCode.Ok);
  expect(run.statuses["lt-cp"]).toBe("deployed");
  expect(run.feed).toContain("info lt-cp: roaming away from any zone: builder deployer");
  expect(builtOn(run)).toBe("here");
  expect(run.sim.count("copy", "lt-cp")).toBe(1);
});
