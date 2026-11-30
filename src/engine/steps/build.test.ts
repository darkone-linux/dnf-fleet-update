// Build step on fakes: evaluation, builds started as hosts evaluate, failures decided.

import { describe, expect, test } from "bun:test";
import type { HostState } from "../../model/events.ts";
import { DEFAULTS, type RunParams } from "../../model/params.ts";
import { type CommandScript, drive, fakeRunContext, feed, flush } from "../../testing/fakes.ts";
import {
  anyPing,
  anywhere,
  centralSelection,
  evalLine,
  fleetSelection,
  HOSTS_JSON,
  locateOf,
  NIXPKGS_SOURCE,
  pingOf,
  remote,
  roamingHosts,
  SOURCE_SCRIPTS,
  storePath,
} from "../../testing/fleet.ts";
import { BuildFailures } from "../build-failures.ts";
import { HostTable } from "../hosts.ts";
import { Presence } from "../presence.ts";
import { align, build } from "./build.ts";

const NAMES = ["hcs", "gw-ag", "srv-ag", "pc-ag", "gw-cp", "lt-cp"];

const nixLog = (json: object) => ({
  stream: "stderr" as const,
  line: `@nix ${JSON.stringify(json)}`,
});

/** Dependency shared by several closures, failing by itself (its tests). */
const ANYIO = "/nix/store/h595cdhgvy8s9ajn3b4xrpxrwy8isylm-python3.12-anyio-4.14.2.drv";

/** `Cannot build` as nix reports it, one message per derivation. */
const cannotBuild = (drv: string, reason: string, log: string[] = []) =>
  nixLog({
    action: "msg",
    level: 0,
    msg: [`error: Cannot build '${drv}'.`, `       Reason: ${reason}.`, ...log].join("\n"),
  });

/** Build of `host` broken by `ANYIO`: its own failure, then the chain up to the toplevel. */
const ownFailure = (host: string, where: "here" | "builder" = "here"): CommandScript => ({
  match:
    where === "here"
      ? ["nix", "build", `${storePath(host, ".drv")}^*`]
      : anywhere(`${storePath(host, ".drv")}^*`),
  exitCode: 1,
  output: [
    cannotBuild(ANYIO, "builder failed with exit code 1", [
      "       Last 25 log lines:",
      "       > FAILED tests/streams/test_tls.py",
    ]),
    cannotBuild(storePath(host, ".drv"), "1 dependency failed"),
  ],
});

function evaluation(lines: string[]): CommandScript {
  return {
    match: ["nix-eval-jobs"],
    output: [
      { stream: "stderr", line: "evaluation warning: 'system' has been renamed" },
      ...lines.map((line) => ({ stream: "stdout" as const, line })),
      { stream: "stderr", line: "evaluation warning: 'system' has been renamed" },
    ],
  };
}

function setup(
  commands: CommandScript[],
  options: {
    params?: Partial<RunParams>;
    answers?: Record<string, string>;

    /** Default: every closure built here, as `--no-distributed-build` would. */
    delegated?: boolean;

    /** Host elected as its own builder, as the `auto-build` feature does. */
    autoBuild?: string;

    /** Host whose ping never answers. */
    offline?: string;

    /** Nomadic host, located by its probe. */
    roaming?: string;
  } = {},
) {
  const { delegated, autoBuild, offline, roaming, ...rest } = options;
  const context = fakeRunContext({
    ...rest,
    commands: [
      ...(offline === undefined ? [] : [pingOf(offline, 1)]),
      { match: anyPing, exitCode: 0 },
      ...commands,
      ...(delegated ? SOURCE_SCRIPTS : []),
      { match: ["nix", "build"] },
    ],
  });
  const fleet = roaming === undefined ? HOSTS_JSON : roamingHosts(roaming);
  const selection = delegated
    ? fleetSelection(undefined, fleet)
    : centralSelection(undefined, fleet);
  const hosts = new HostTable(
    context,
    autoBuild === undefined
      ? selection
      : { ...selection, builders: new Map(selection.builders).set(autoBuild, autoBuild) },
  );
  const presence = new Presence(context, hosts);
  const states = () =>
    Object.fromEntries(hosts.all().map((host) => [host.name, host.state])) as Record<
      string,
      HostState
    >;
  return { context, hosts, presence, states };
}

describe("build", () => {
  test("every host built from its evaluated derivation, presence pinged meanwhile", async () => {
    const drv = storePath("hcs", ".drv");
    const { context, hosts, presence, states } = setup([
      evaluation(NAMES.map(evalLine)),
      {
        match: ["nix", "build", `${drv}^*`],
        durationMs: 1800,
        output: [
          nixLog({ action: "start", type: 105, text: `building '${drv}'` }),
          nixLog({ action: "result", type: 105, fields: [1, 2, 0, 0] }),
          { stream: "stdout", line: storePath("hcs") },
        ],
      },
    ]);

    const outcome = await build(context, hosts, presence);

    // The first round, its starts queued one after the other, ends too.
    await flush();
    await presence.stop();

    expect(Object.values(states())).toEqual(NAMES.map(() => "built"));
    expect(hosts.get("hcs").path).toBe(storePath("hcs"));
    expect(context.commands.calls.find((call) => call.argv[2] === `${drv}^*`)?.argv).toContain(
      "/deployments/20260917T020000Z-full/gcroots/hcs",
    );
    const events = context.events.events;
    expect(events).toContainEqual({
      t: 0,
      kind: "host.output",
      host: "hcs",
      phase: "build",
      line: `building '${drv}'`,
    });
    expect(events.filter((event) => event.kind === "host.presence")).toHaveLength(6);
    expect(events.filter((event) => event.kind === "step.progress").at(-1)).toMatchObject({
      done: 6,
      total: 6,
    });
    expect(feed(events)).toContain("ok hcs: build ok 1.8s");
    expect(feed(events)).toContain("ok 6 builds ok, 0 failed");
    expect(outcome?.warnings).toEqual(["evaluation warning: 'system' has been renamed"]);
    expect(events.findLast((event) => event.kind === "step.end")).toMatchObject({ status: "ok" });
    expect(context.flow.ending).toBeUndefined();
  });

  test("evaluation error, build error, host without result: failed, then excluded unattended", async () => {
    const { context, hosts, presence, states } = setup([
      evaluation([
        JSON.stringify({
          attr: "hcs",
          error: "error:\n  … while evaluating the option `x':\n\n  error: attribute 'x' missing",
        }),
        ...["gw-ag", "srv-ag", "pc-ag", "gw-cp"].map(evalLine),
      ]),
      {
        match: ["nix", "build", `${storePath("gw-ag", ".drv")}^*`],
        exitCode: 1,
        output: [nixLog({ action: "msg", level: 0, msg: "error: builder for x failed\nlast log" })],
      },
    ]);

    await build(context, hosts, presence);
    await presence.stop();

    expect(states()).toMatchObject({ hcs: "excluded", "gw-ag": "excluded", "lt-cp": "excluded" });
    expect(hosts.get("hcs").note).toBe("attribute 'x' missing");
    const hcsLog = context.events.events.flatMap((event) =>
      event.kind === "host.output" && event.host === "hcs" ? [`${event.phase} ${event.line}`] : [],
    );
    expect(hcsLog).toEqual([
      "build error:",
      "build   … while evaluating the option `x':",
      "build ",
      "build   error: attribute 'x' missing",
    ]);
    expect(hosts.get("gw-ag").note).toBe("builder for x failed");
    expect(hosts.get("lt-cp").note).toBe("not evaluated");
    expect(feed(context.events.events)).toContain("warn 3 builds ok, 3 failed");
    expect(context.flow.ending).toBeUndefined();
  });

  test("evaluation failed as a whole: one error, no question per host, the run stops", async () => {
    const { context, hosts, presence, states } = setup(
      [
        {
          ...evaluation(["hcs", "gw-ag"].map(evalLine)),
          exitCode: 1,
          output: [
            ...["hcs", "gw-ag"].map((name) => ({
              stream: "stdout" as const,
              line: evalLine(name),
            })),
            { stream: "stderr", line: "error: mismatch in field 'narHash' of input" },
          ],
        },
      ],
      { params: { interactive: true } },
    );

    await build(context, hosts, presence);
    await presence.stop();

    expect(states()).toMatchObject({ hcs: "built", "gw-ag": "built", "lt-cp": "failed" });
    expect(hosts.get("lt-cp").note).toBe("not evaluated");
    const events = context.events.events;
    expect(events.filter((event) => event.kind === "ask")).toEqual([]);
    expect(feed(events).filter((line) => line.startsWith("error"))).toEqual([
      "error evaluation failed: exit 1: error: mismatch in field 'narHash' of input",
    ]);

    // Known trap: said in plain language, the raw reason untouched.
    expect(feed(events)).toContain(
      "warn hint: nix-eval-jobs is not linked against the same Nix as the system: install the version matching nix --version",
    );
    expect(context.flow.ending).toBe("stop");
    expect(events.at(-1)).toMatchObject({ kind: "step.end", step: "build", status: "error" });
  });

  test("--stop-loss: the first failed host rolls the fleet back, nothing more is decided", async () => {
    const { context, hosts, presence } = setup(
      [evaluation(["hcs", "gw-ag", "srv-ag", "pc-ag"].map(evalLine))],
      { params: { stopLoss: true } },
    );

    await build(context, hosts, presence);
    await presence.stop();

    expect(context.flow.ending).toBe("rollback");
    expect(feed(context.events.events).filter((line) => line.includes("rollback"))).toEqual([
      "error fleet rollback: gw-cp, lt-cp",
    ]);
    expect(context.events.events.at(-1)).toMatchObject({ kind: "step.end", status: "error" });
  });

  test("interactive: a failed host is asked about, then the test is confirmed", async () => {
    const { context, hosts, presence } = setup(
      [evaluation(NAMES.filter((name) => name !== "lt-cp").map(evalLine))],
      { params: { interactive: true }, answers: { "failed-lt-cp": "exclude", build: "no" } },
    );

    await build(context, hosts, presence);
    await presence.stop();

    const asked = context.events.events.flatMap((event) =>
      event.kind === "ask" ? [`${event.id} ${event.options.map((option) => option.value)}`] : [],
    );

    // Nothing activated yet: a rollback would only be a stop.
    expect(asked).toEqual(["failed-lt-cp exclude,stop", "build yes,no"]);
    expect(hosts.get("lt-cp").state).toBe("excluded");
    expect(context.flow.ending).toBe("aborted");
  });

  test("--build-only ends the run after the build, unattended or answered no", async () => {
    for (const interactive of [false, true]) {
      const { context, hosts, presence } = setup([evaluation(NAMES.map(evalLine))], {
        params: { buildOnly: true, interactive },
        answers: { build: "no" },
      });

      await build(context, hosts, presence);
      await presence.stop();

      expect({ interactive, ending: context.flow.ending }).toEqual({ interactive, ending: "done" });
    }
  });

  test("delegated: derivation to the elected builder, build there, nothing here", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    const sent = context.commands.calls.map(({ argv }) => argv.join(" "));
    const drv = storePath("hcs", ".drv");

    // Zone `www` has no harmonia: `hcs` is built by the global one.
    expect(sent).toContainEqual(expect.stringContaining(`--to ssh-ng://nix@gw-cp ${drv}`));
    expect(sent).toContainEqual(expect.stringContaining(`nix@gw-cp timeout`));
    expect(hosts.get("hcs").state).toBe("built");
    expect(hosts.get("hcs").builder).toBe("gw-cp");
    expect(hosts.get("pc-ag").builder).toBe("srv-ag");

    // Nothing was built here: every `nix build` went through a builder.
    expect(sent.filter((line) => line.startsWith("nix build"))).toEqual([]);
  });

  test("builder unreachable: built here instead, warned, the host does not fail", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        {
          match: anywhere("nix@gw-cp"),
          exitCode: 255,
          output: [{ stream: "stderr", line: "ssh: connect to host gw-cp port 22: No route" }],
        },
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    expect(feed(context.events.events)).toContain(
      "warn hcs: builder gw-cp: derivation not copied: exit 255: ssh: connect to host gw-cp port 22: No route, building here",
    );
    expect(hosts.get("hcs").state).toBe("built");
    expect(hosts.get("hcs").builder).toBe("deployer");
  });

  test("derivation failed by itself on the builder: no fallback here, the host fails", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        ownFailure("pc-ag", "builder"),
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    const sent = context.commands.calls.map(({ argv }) => argv.join(" "));
    expect(sent.filter((line) => line.startsWith("nix build"))).toEqual([]);
    expect(feed(context.events.events).filter((line) => line.includes("building here"))).toEqual(
      [],
    );
    expect(hosts.get("pc-ag").state).toBe("excluded");
    expect(hosts.get("pc-ag").note).toBe(`Cannot build '${ANYIO}'.`);
    expect(hosts.get("pc-ag").builder).toBe("srv-ag");
  });

  test("a derivation failed by itself: builds holding it stop, decided with it", async () => {
    const holding = (argv: readonly string[]) =>
      argv[1] === "--query" &&
      ["gw-ag", "pc-ag"].some((host) => argv.includes(storePath(host, ".drv")));
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        {
          match: holding,
          output: [
            { stream: "stdout", line: NIXPKGS_SOURCE.path },
            { stream: "stdout", line: ANYIO },
          ],
        },
        ownFailure("pc-ag", "builder"),

        // Waits on the same derivation, as nix makes it wait on its lock.
        { match: anywhere(`${storePath("gw-ag", ".drv")}^*`), gate: new Promise(() => {}) },
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    expect(hosts.get("gw-ag").state).toBe("excluded");
    expect(hosts.get("gw-ag").note).toBe(`Cannot build '${ANYIO}'.`);
    expect(hosts.get("srv-ag").state).toBe("built");
    const said = feed(context.events.events);
    expect(said).toContain(
      "warn gw-ag: python3.12-anyio-4.14.2.drv already failed for pc-ag, not built",
    );
    expect(said).toContain("warn excluded: gw-ag, pc-ag");
    const sent = context.commands.calls.map(({ argv }) => argv.join(" "));
    expect(sent.filter((line) => line.startsWith("nix build"))).toEqual([]);
  });

  test("builder killed by a signal: built here instead, another machine may succeed", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        {
          match: remote("srv-ag", `${storePath("pc-ag", ".drv")}^*`),
          exitCode: 1,
          output: [cannotBuild(ANYIO, "builder failed due to signal 9 (Killed)")],
        },
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    expect(feed(context.events.events)).toContain(
      `warn pc-ag: builder srv-ag: Cannot build '${ANYIO}'., building here`,
    );
    expect(hosts.get("pc-ag").state).toBe("built");
    expect(hosts.get("pc-ag").builder).toBe("deployer");
  });

  test("a fetch the builder's network missed: built here instead, never inherited", async () => {
    // Fixed-output source in every closure, missed by a builder without DNS.
    const tarball = "/nix/store/y84saga4qsmk7xrprd0qv8rgdqjk67g1-bash-5.3.tar.gz.drv";
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        {
          match: (argv: readonly string[]) => argv[1] === "--query",
          output: [{ stream: "stdout", line: tarball }],
        },
        {
          match: remote("srv-ag", `${storePath("pc-ag", ".drv")}^*`),
          exitCode: 1,
          output: [
            cannotBuild(tarball, "builder failed with exit code 1", [
              "       > error: unable to download 'https://ftpmirror.gnu.org/bash/bash-5.3.tar.gz': Could not resolve hostname (6) Could not resolve host: ftpmirror.gnu.org",
            ]),
          ],
        },
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true },
    );

    await build(context, hosts, presence);
    await presence.stop();

    const said = feed(context.events.events);
    expect(said).toContain(`warn pc-ag: builder srv-ag: Cannot build '${tarball}'., building here`);
    expect(said.filter((line) => line.includes("already failed"))).toEqual([]);
    expect(hosts.get("pc-ag")).toMatchObject({ state: "built", builder: "deployer" });
    expect(hosts.get("gw-ag").state).toBe("built");
  });

  test("auto-build host offline: nothing delegated to it, built here, warned", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        { match: anywhere("ssh-ng://") },
        { match: anywhere(".drv^*") },
      ],
      { delegated: true, autoBuild: "pc-ag", offline: "pc-ag" },
    );

    // Ping before the step: the build reads the presence the loop already has,
    // its search over once every attempt failed.
    await drive(context.clock, presence.check(["pc-ag"]), DEFAULTS.pingInterval * 1000);
    await build(context, hosts, presence);
    await presence.stop();

    // Its presence probes aside: they are no delegation.
    const sent = context.commands.calls
      .filter(({ argv }) => !anyPing(argv))
      .map(({ argv }) => argv.join(" "));
    expect(sent.filter((line) => line.includes("nix@pc-ag"))).toEqual([]);
    expect(feed(context.events.events)).toContain(
      "warn pc-ag: auto-build host offline, building here",
    );
    expect(sent).toContainEqual(
      expect.stringContaining(`nix build ${storePath("pc-ag", ".drv")}^*`),
    );
    expect(hosts.get("pc-ag").state).toBe("built");
    expect(hosts.get("pc-ag").builder).toBe("deployer");
  });

  describe("roaming host, located while the fleet evaluates", () => {
    const LT_DRV = storePath("lt-cp", ".drv");
    const delegation = [{ match: anywhere("ssh-ng://") }, { match: anywhere(".drv^*") }];
    const sentOf = (calls: { argv: readonly string[] }[]) =>
      calls.map(({ argv }) => argv.join(" "));

    test("plugged into a zone: built on that zone's harmonia, not on its declared one", async () => {
      const { context, hosts, presence } = setup(
        [evaluation(NAMES.map(evalLine)), locateOf("lt-cp", "10.1.0.2"), ...delegation],
        { delegated: true, roaming: "lt-cp" },
      );

      await build(context, hosts, presence);
      await presence.stop();

      const sent = sentOf(context.commands.calls);
      expect(sent).toContainEqual(expect.stringContaining(`--to ssh-ng://nix@srv-ag ${LT_DRV}`));
      expect(sent.filter((line) => line.includes("nix@gw-cp") && line.includes(LT_DRV))).toEqual(
        [],
      );
      expect(feed(context.events.events)).toContain(
        "info lt-cp: roaming in zone ag: builder srv-ag",
      );
      expect(context.events.events).toContainEqual(
        expect.objectContaining({ kind: "host.state", host: "lt-cp", builder: "srv-ag" }),
      );
      expect(hosts.get("lt-cp")).toMatchObject({ state: "built", builder: "srv-ag" });
    });

    test("away from any zone: built here", async () => {
      const { context, hosts, presence } = setup(
        [evaluation(NAMES.map(evalLine)), locateOf("lt-cp"), ...delegation],
        { delegated: true, roaming: "lt-cp" },
      );

      await build(context, hosts, presence);
      await presence.stop();

      expect(sentOf(context.commands.calls)).toContainEqual(
        `nix build ${LT_DRV}^* --log-format internal-json --out-link /deployments/20260917T020000Z-full/gcroots/lt-cp --print-out-paths`,
      );
      expect(feed(context.events.events)).toContain(
        "info lt-cp: roaming away from any zone: builder deployer",
      );
      expect(hosts.get("lt-cp")).toMatchObject({ state: "built", builder: "deployer" });
    });

    test("probe failed: location unknown, built here", async () => {
      const { context, hosts, presence } = setup(
        [evaluation(NAMES.map(evalLine)), locateOf("lt-cp", undefined, 255), ...delegation],
        { delegated: true, roaming: "lt-cp" },
      );

      await build(context, hosts, presence);
      await presence.stop();

      expect(feed(context.events.events)).toContain(
        "info lt-cp: roaming location unknown (exit 255): builder deployer",
      );
      expect(hosts.get("lt-cp")).toMatchObject({ state: "built", builder: "deployer" });
    });

    test("a probe slower than the evaluation is waited for, nothing delegated before", async () => {
      let answer = () => {};
      const slow = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const { context, hosts, presence } = setup(
        [
          evaluation(NAMES.map(evalLine)),
          { ...locateOf("lt-cp", "10.2.0.1"), gate: slow },

          // Another host's build: the evaluation is over, the probe still out.
          { match: anywhere(`${storePath("gw-ag", ".drv")}^*`), onRun: () => answer() },
          ...delegation,
        ],
        { delegated: true, roaming: "lt-cp" },
      );

      await build(context, hosts, presence);
      await presence.stop();

      const sent = sentOf(context.commands.calls);
      const released = sent.findIndex((line) => line.includes(`${storePath("gw-ag", ".drv")}^*`));
      const copied = sent.findIndex((line) => line.includes(`ssh-ng://nix@gw-cp ${LT_DRV}`));
      expect(released).toBeGreaterThan(-1);
      expect(copied).toBeGreaterThan(released);
      expect(hosts.get("lt-cp")).toMatchObject({ state: "built", builder: "gw-cp" });
    });

    test("offline at the last ping: no probe, built here", async () => {
      const { context, hosts, presence } = setup([evaluation(NAMES.map(evalLine)), ...delegation], {
        delegated: true,
        roaming: "lt-cp",
        offline: "lt-cp",
      });

      await drive(context.clock, presence.check(["lt-cp"]), DEFAULTS.pingInterval * 1000);
      await build(context, hosts, presence);
      await presence.stop();

      expect(sentOf(context.commands.calls).filter((line) => line.includes("getent"))).toEqual([]);
      expect(feed(context.events.events)).toContain(
        "info lt-cp: roaming location unknown (host offline): builder deployer",
      );
      expect(hosts.get("lt-cp").builder).toBe("deployer");
    });

    test("--no-distributed-build: no probe, everything here", async () => {
      const { context, hosts, presence } = setup([evaluation(NAMES.map(evalLine))], {
        params: { distributedBuild: false },
        roaming: "lt-cp",
      });

      await build(context, hosts, presence);
      await presence.stop();

      expect(sentOf(context.commands.calls).filter((line) => line.includes("getent"))).toEqual([]);
      expect(hosts.get("lt-cp")).toMatchObject({ state: "built", builder: "deployer" });
    });

    test("its evaluation failed: the probe still ends within the step", async () => {
      const failing = JSON.stringify({ attr: "lt-cp", error: "error: attribute 'x' missing" });
      const { context, hosts, presence } = setup(
        [
          evaluation([...NAMES.slice(0, -1).map(evalLine), failing]),
          locateOf("lt-cp", "10.2.0.1"),
          ...delegation,
        ],
        { delegated: true, roaming: "lt-cp" },
      );

      await build(context, hosts, presence);
      await presence.stop();

      const said = feed(context.events.events);
      const located = said.indexOf("info lt-cp: roaming in zone cp: builder gw-cp");
      expect(located).toBeGreaterThan(-1);
      expect(located).toBeLessThan(said.indexOf("warn 5 builds ok, 1 failed"));
    });
  });

  describe("flake sources fetched by the builders", () => {
    const delegatedRun = async (commands: CommandScript[]) => {
      const { context, hosts, presence } = setup(
        [
          evaluation(NAMES.map(evalLine)),
          ...commands,
          { match: anywhere("ssh-ng://") },
          { match: anywhere(".drv^*") },
        ],
        { delegated: true },
      );
      await build(context, hosts, presence);
      await presence.stop();
      const sent = context.commands.calls.map(({ argv }) => argv.join(" "));
      const fetches = sent.filter((line) => line.includes("nix flake prefetch"));
      return { context, hosts, sent, fetches };
    };

    test("each builder fetches the locked nixpkgs once, before its first copy", async () => {
      const { sent, fetches } = await delegatedRun([]);

      // `gw-cp` builds `hcs`, `gw-cp` and `lt-cp`; `srv-ag` the three of zone `ag`.
      expect(fetches).toHaveLength(2);
      for (const builder of ["gw-cp", "srv-ag"]) {
        const fetch = sent.findIndex(
          (line) => line.includes(`nix@${builder}`) && line.includes("nix flake prefetch"),
        );
        const copy = sent.findIndex((line) => line.includes(`--to ssh-ng://nix@${builder}`));
        expect(fetch).toBeGreaterThanOrEqual(0);
        expect(fetch).toBeLessThan(copy);
      }
      expect(fetches[0]).toContain(NIXPKGS_SOURCE.path);
      expect(sent.filter((line) => line.startsWith("nix flake metadata"))).toHaveLength(1);
    });

    test("a source outside the closure is not fetched", async () => {
      const { hosts, fetches } = await delegatedRun([
        {
          match: ["nix-store", "--query", "--requisites"],
          output: [{ stream: "stdout", line: storePath("hcs", ".drv") }],
        },
      ]);

      expect(fetches).toEqual([]);
      expect(hosts.get("hcs").state).toBe("built");
    });

    test("a failed fetch is said, the copy pushes the source, the build stays there", async () => {
      const unreachable = "error: unable to download 'https://github.com/…': HTTP error 503";
      const { context, hosts } = await delegatedRun([
        {
          match: anywhere("nix flake prefetch"),
          exitCode: 1,
          output: [{ stream: "stderr", line: unreachable }],
        },
      ]);

      expect(feed(context.events.events)).toContain(
        `info hcs: builder gw-cp: flake sources not fetched, copied: exit 1: ${unreachable}`,
      );
      expect(hosts.get("hcs").state).toBe("built");
      expect(hosts.get("hcs").builder).toBe("gw-cp");
    });

    test("no readable lock: said once, nothing fetched, builds delegated as before", async () => {
      const { context, hosts, fetches } = await delegatedRun([
        {
          match: ["nix", "flake", "metadata"],
          exitCode: 1,
          output: [{ stream: "stderr", line: "error: path '/ws' is not a flake" }],
        },
      ]);

      const said = feed(context.events.events).filter((line) => line.includes("flake sources"));
      expect(said).toEqual([
        "info flake sources left to the derivation copy: exit 1: error: path '/ws' is not a flake",
      ]);
      expect(fetches).toEqual([]);
      expect(hosts.get("lt-cp").builder).toBe("gw-cp");
    });
  });

  test("nothing built: one error, no question per host, the run stops", async () => {
    const { context, hosts, presence } = setup([evaluation([])], {
      params: { interactive: true },
    });

    await build(context, hosts, presence);
    await presence.stop();

    const events = context.events.events;
    expect(events.filter((event) => event.kind === "ask")).toEqual([]);
    expect(feed(events).filter((line) => line.startsWith("error"))).toEqual([
      ...NAMES.map((name) => `error ${name}: evaluation failed: no result`),
      "error no host built",
    ]);
    expect(context.flow.ending).toBe("stop");
    expect(events.at(-1)).toMatchObject({ kind: "step.end", status: "error" });
  });

  test("the same reason on several hosts: one decision for all of them", async () => {
    const goEol = (attr: string) =>
      JSON.stringify({ attr, error: "error: Go 1.25 is end-of-life" });
    const { context, hosts, presence, states } = setup([
      evaluation([
        ...["hcs", "gw-ag", "gw-cp"].map(evalLine),
        ...["srv-ag", "pc-ag", "lt-cp"].map(goEol),
      ]),
    ]);

    await build(context, hosts, presence);
    await presence.stop();

    expect(states()).toMatchObject({
      "srv-ag": "excluded",
      "pc-ag": "excluded",
      "lt-cp": "excluded",
    });
    expect(feed(context.events.events)).toContain("warn excluded: srv-ag, pc-ag, lt-cp");
  });

  test("a failed build is analysed once for every host it broke, before its decision", async () => {
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        ownFailure("pc-ag"),
        ownFailure("lt-cp"),
        { match: ["nix-store", "--query", "--requisites"] },
        { match: ["claude"], output: [{ stream: "stdout", line: "anyio TLS tests fail." }] },
      ],
      { params: { aiErrorAction: "analysis" } },
    );

    // What the select step says of every host: the prompt is built from the fold.
    for (const { name, profile, zone } of hosts.all()) {
      context.events.emit({ kind: "host.add", host: name, profile, zone, t: 0 });
    }

    await build(context, hosts, presence);
    await presence.stop();

    const sessions = context.commands.calls.filter(({ argv }) => argv[0] === "claude");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.stdin).toContain("Host: pc-ag");
    expect(sessions[0]?.stdin).toContain("inherited without a build log of their own: lt-cp");
    expect(context.analyses.all()).toEqual([
      { host: "pc-ag", hosts: ["pc-ag", "lt-cp"], lines: ["anyio TLS tests fail."] },
    ]);

    // Analysed, then decided as before: the analysis changes no fate.
    const states = context.events.events.flatMap((event) =>
      event.kind === "host.state" && event.host === "lt-cp" ? [event.state] : [],
    );
    expect(states.slice(-3)).toEqual(["ai-analysing", "failed", "excluded"]);
  });

  test("--ai-error-action repair: the group gets a session that may fix the code", async () => {
    const fixed = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-nixos-system-pc-ag";
    const holder: { context?: ReturnType<typeof fakeRunContext> } = {};
    const { context, hosts, presence } = setup(
      [
        evaluation(NAMES.map(evalLine)),
        ownFailure("pc-ag"),
        ownFailure("lt-cp"),
        { match: ["nix-store", "--query", "--requisites"] },
        { match: ["claude"], once: true, output: [{ stream: "stdout", line: "anyio tests." }] },

        // The session commits a validated fix, as the commit tool records it.
        {
          match: ["claude"],
          onRun: () =>
            holder.context?.subjects.set("pc-ag", {
              revs: { consumer: "c1" },
              validated: { path: fixed, drv: `${fixed}.drv` },
            }),
        },

        // Its alignment: the fix changed nothing of the failed derivation.
        { match: ["git"], output: [{ stream: "stdout", line: "c1" }] },
      ],
      { params: { aiErrorAction: "repair" } },
    );
    holder.context = context;
    for (const { name, profile, zone } of hosts.all()) {
      context.events.emit({ kind: "host.add", host: name, profile, zone, t: 0 });
    }

    await build(context, hosts, presence);
    await presence.stop();

    const sessions = context.commands.calls.filter(({ argv }) => argv[0] === "claude");
    expect(sessions).toHaveLength(2);
    const repair = sessions[1];
    const system = repair?.argv[repair.argv.indexOf("--system-prompt") + 1];
    expect(system).toContain("You may fix the code behind this failed build");
    expect(system).not.toContain("service_action");
    expect(repair?.stdin).toContain("Your analysis of this build:\nanyio tests.");
    expect(repair?.timeoutMs).toBe(context.params.ai.repairTimeoutSeconds * 1000);
    expect(feed(context.events.events)).toContain(
      "ok pc-ag: build fixed and committed by an AI repair",
    );

    // The whole group repaired at once, then back to its failure: never left in repair.
    const states = context.events.events.flatMap((event) =>
      event.kind === "host.state" && event.host === "lt-cp" ? [event.state] : [],
    );
    expect(states.slice(-5)).toEqual([
      "ai-analysing",
      "failed",
      "ai-repairing",
      "failed",
      "excluded",
    ]);
    expect(context.subjects.get("pc-ag")?.validated).toBeUndefined();
  });

  describe("alignment", () => {
    /** `nix-eval-jobs` line of `host` after a fix changed its derivation. */
    const fixedLine = (host: string) =>
      JSON.stringify({
        attr: host,
        drvPath: storePath(`${host}-fixed`, ".drv"),
        outputs: { out: storePath(`${host}-fixed`) },
      });

    /** pc-ag and lt-cp broken by `ANYIO`, a fix committed, then `after` evaluated. */
    function repaired(after: string[], closure: string[] = []) {
      const holder: { context?: ReturnType<typeof fakeRunContext> } = {};
      const run = setup(
        [
          { ...evaluation(NAMES.map(evalLine)), once: true },
          ownFailure("pc-ag"),
          ownFailure("lt-cp"),
          { match: ["nix-store", "--query", "--requisites"], once: true },
          { match: ["nix-store", "--query", "--requisites"], once: true },
          {
            match: ["nix-store", "--query", "--requisites"],
            output: closure.map((line) => ({ stream: "stdout" as const, line })),
          },
          { match: ["claude"], once: true, output: [{ stream: "stdout", line: "anyio." }] },
          {
            match: ["claude"],
            onRun: () =>
              holder.context?.subjects.set("pc-ag", {
                revs: { consumer: "c1" },
                validated: { path: "/x", drv: "/x.drv" },
              }),
          },
          evaluation(after),
          { match: ["git"], output: [{ stream: "stdout", line: "c1" }] },
        ],
        { params: { aiErrorAction: "repair" } },
      );
      holder.context = run.context;
      for (const { name, profile, zone } of run.hosts.all()) {
        run.context.events.emit({ kind: "host.add", host: name, profile, zone, t: 0 });
      }
      return run;
    }

    const built = (context: ReturnType<typeof fakeRunContext>) =>
      context.commands.calls.flatMap(({ argv }) =>
        argv[0] === "nix" && argv[1] === "build" ? [argv[2]] : [],
      );

    test("a fix committed: what it changed is rebuilt, the rest untouched, one revision", async () => {
      const after = ["hcs", "gw-ag", "srv-ag", "gw-cp"].map(evalLine);
      const run = repaired([...after, fixedLine("pc-ag"), fixedLine("lt-cp")]);

      await build(run.context, run.hosts, run.presence);
      await run.presence.stop();

      expect(run.states()).toMatchObject({ "pc-ag": "built", "lt-cp": "built", hcs: "built" });
      expect(run.hosts.get("pc-ag").path).toBe(storePath("pc-ag-fixed"));
      const sent = built(run.context);
      expect(sent).toEqual(
        expect.arrayContaining([
          `${storePath("pc-ag-fixed", ".drv")}^*`,
          `${storePath("lt-cp-fixed", ".drv")}^*`,
        ]),
      );

      // Unchanged: built once, by the first pass only.
      expect(sent.filter((drv) => drv === `${storePath("hcs", ".drv")}^*`)).toHaveLength(1);

      const said = feed(run.context.events.events);
      expect(said).toContain("ok aligned: 2 changed, 4 unchanged");
      expect(said).not.toContain("warn excluded: pc-ag, lt-cp");

      // The run is on HEAD now: a resume may reuse what the alignment built.
      const revisions = run.context.events.events.filter((event) => event.kind === "revision");
      expect(revisions.at(-1)).toMatchObject({ repo: "consumer", rev: "c1" });
    });

    test("in the waves, a rebuild that fails keeps the host on its path, said not aligned", async () => {
      const others = NAMES.filter((name) => name !== "hcs");
      const { context, hosts } = setup([
        evaluation([...others.map(evalLine), fixedLine("hcs")]),
        {
          match: ["nix", "build", `${storePath("hcs-fixed", ".drv")}^*`],
          exitCode: 1,
          output: [cannotBuild(ANYIO, "builder failed with exit code 1")],
        },
        { match: ["nix-store", "--query", "--requisites"] },
      ]);
      for (const name of NAMES) {
        hosts.set(name, "building");
        hosts.set(name, "built", { path: storePath(name) });
      }

      const aligned = await align(context, hosts, new BuildFailures(context), {
        names: NAMES,
        keep: true,
      });

      expect(aligned).toBe(false);
      expect(hosts.get("hcs")).toMatchObject({ state: "built", path: storePath("hcs") });
      expect(context.events.events).toContainEqual(
        expect.objectContaining({
          kind: "host.unaligned",
          host: "hcs",
          why: `Cannot build '${ANYIO}'.`,
        }),
      );

      // Not one revision: a resume must not take these paths for HEAD's.
      expect(context.events.events.some((event) => event.kind === "revision")).toBe(false);
    });

    test("a fix beside the failed derivation: nothing built again, decided as before", async () => {
      const unchanged = NAMES.filter((name) => name !== "pc-ag").map(evalLine);
      const run = repaired([...unchanged, fixedLine("pc-ag")], [ANYIO]);

      await build(run.context, run.hosts, run.presence);
      await run.presence.stop();

      // pc-ag's toplevel changed but still holds the derivation that failed: inherited.
      expect(run.states()).toMatchObject({ "pc-ag": "excluded", "lt-cp": "excluded" });
      expect(feed(run.context.events.events)).toContain(
        "warn pc-ag: python3.12-anyio-4.14.2.drv already failed for pc-ag, not built",
      );
      expect(feed(run.context.events.events)).toContain("ok aligned: 1 changed, 5 unchanged");
    });
  });

  test("nothing is handed over without --ai-error-action, nor for a failed evaluation", async () => {
    const quiet = setup([
      evaluation(NAMES.map(evalLine)),
      ownFailure("pc-ag"),
      { match: ["nix-store", "--query", "--requisites"] },
    ]);
    await build(quiet.context, quiet.hosts, quiet.presence);
    await quiet.presence.stop();

    const whole = setup([{ match: ["nix-eval-jobs"], exitCode: 1 }], {
      params: { aiErrorAction: "repair" },
    });
    await build(whole.context, whole.hosts, whole.presence);
    await whole.presence.stop();

    for (const { context } of [quiet, whole]) {
      expect(context.commands.calls.some(({ argv }) => argv[0] === "claude")).toBe(false);
    }
  });

  test("a dependency failed by itself: the reason names it, the hosts it broke decided once", async () => {
    const { context, hosts, presence, states } = setup([
      evaluation(NAMES.map(evalLine)),
      ownFailure("pc-ag"),
      ownFailure("lt-cp"),
      { match: ["nix-store", "--query", "--requisites"] },
    ]);

    await build(context, hosts, presence);
    await presence.stop();

    expect(states()).toMatchObject({ "pc-ag": "excluded", "lt-cp": "excluded", hcs: "built" });
    expect(hosts.get("pc-ag").note).toBe(`Cannot build '${ANYIO}'.`);
    expect(feed(context.events.events)).toContain("warn excluded: pc-ag, lt-cp");

    // Its own message, end of its build log included: the toplevel says nothing.
    const diagnosis = context.events.events.find(
      (event) => event.kind === "host.diagnosis" && event.host === "pc-ag",
    );
    expect(diagnosis).toMatchObject({
      excerpt: expect.arrayContaining(["       > FAILED tests/streams/test_tls.py"]),
    });
  });
});
