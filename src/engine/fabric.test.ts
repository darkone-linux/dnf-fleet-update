// Naming of the stores a run talks to, and the builder each host gets.

import { describe, expect, test } from "bun:test";
import { HOSTS_JSON, NETWORK_JSON } from "../testing/fleet.ts";
import { Fabric } from "./fabric.ts";
import { type Fleet, type FleetHost, parseFleet } from "./fleet.ts";
import type { Location } from "./locate.ts";

function fleet(hosts: unknown = HOSTS_JSON, network: unknown = NETWORK_JSON): Fleet {
  const parsed = parseFleet(hosts, network);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** Builder of every host of a fleet, deployment machine `deployer`. */
function builders(value: Fleet): Record<string, string> {
  const fabric = new Fabric(value);
  const named = (host: FleetHost) => [host.name, fabric.builder(host, "deployer")];
  return Object.fromEntries(value.hosts.map(named));
}

describe("Fabric", () => {
  test("the harmonia host of a zone, when it has one", () => {
    const fabric = new Fabric(fleet());

    expect(fabric.harmonia("ag")).toBe("srv-ag");
    expect(fabric.harmonia("cp")).toBe("gw-cp");
    expect(fabric.harmonia("www")).toBeUndefined();
  });

  test("a substituter on a host running one cache service: that service and its zone", () => {
    const fabric = new Fabric(fleet());

    // `srv-ag` by address, `gw-ag` by name and by fqdn: all three forms occur.
    expect(fabric.substituter("http://10.1.0.2:5000")).toBe("harmonia ag");
    expect(fabric.substituter("http://gw-ag:8502")).toBe("nix-cache ag");
    expect(fabric.substituter("http://gw-ag.ag.example.org:8502")).toBe("nix-cache ag");
  });

  test("a host running both caches is named, the port alone cannot tell them apart", () => {
    expect(new Fabric(fleet()).substituter("http://10.2.0.1:5000")).toBe("gw-cp");
  });

  test("builder: the harmonia of the zone, the global harmonia for a zone without one", () => {
    // `www` has no harmonia: `hcs` falls on the global one, two zones away.
    expect(builders(fleet())).toEqual({
      hcs: "gw-cp",
      "gw-ag": "srv-ag",
      "srv-ag": "srv-ag",
      "pc-ag": "srv-ag",
      "gw-cp": "gw-cp",
      "lt-cp": "gw-cp",
    });
  });

  test("builder: auto-build wins over the zone, nothing will travel", () => {
    const hosts = HOSTS_JSON.map((host) =>
      host.hostname === "pc-ag" ? { ...host, features: { "auto-build": "ag" } } : host,
    );

    expect(builders(fleet(hosts))["pc-ag"]).toBe("pc-ag");
  });

  test("builder: roaming plans on its declared zone, auto-build or not; located at build", () => {
    const hosts = HOSTS_JSON.map((host) => {
      if (host.hostname === "lt-cp") return { ...host, features: { roaming: "cp" } };
      if (host.hostname === "pc-ag")
        return { ...host, features: { roaming: "ag", "auto-build": "ag" } };
      return host;
    });
    const elected = builders(fleet(hosts));

    expect(elected["lt-cp"]).toBe("gw-cp");
    expect(elected["pc-ag"]).toBe("srv-ag");
  });

  test("builder: a cpu the elected builder does not share stays central", () => {
    const hosts = HOSTS_JSON.map((host) =>
      host.hostname === "pc-ag" ? { ...host, arch: "aarch64:rpi4" } : host,
    );

    expect(builders(fleet(hosts))["pc-ag"]).toBe("deployer");
  });

  test("builder: the board does not decide, the cpu does, declared or defaulted", () => {
    const hosts = HOSTS_JSON.map((host) => {
      if (host.hostname === "srv-ag") return { ...host, arch: "aarch64:rpi5" };
      if (host.hostname === "pc-ag") return { ...host, arch: "aarch64:rpi4" };

      // Declared where the generator would have defaulted, same cpu as `gw-cp`.
      if (host.hostname === "lt-cp") return { ...host, arch: "x86_64" };
      return host;
    });
    const elected = builders(fleet(hosts));

    expect(elected["pc-ag"]).toBe("srv-ag");
    expect(elected["lt-cp"]).toBe("gw-cp");
  });

  test("builder: no harmonia anywhere, everything is built centrally", () => {
    const network = { ...NETWORK_JSON, services: [] };

    expect(Object.values(builders(fleet(HOSTS_JSON, network)))).toEqual(Array(6).fill("deployer"));
  });

  describe("roamingBuilder", () => {
    /** `lt-cp` (zone `cp`) located by its probe, with these features and that fleet. */
    function elect(
      location: Location,
      features: Record<string, string> = { roaming: "cp" },
      hosts: typeof HOSTS_JSON = HOSTS_JSON,
    ) {
      const value = fleet(
        hosts.map((host) => (host.hostname === "lt-cp" ? { ...host, features } : host)),
      );
      const laptop = value.hosts.find((host) => host.name === "lt-cp");
      if (laptop === undefined) throw new Error("no lt-cp");
      return new Fabric(value).roamingBuilder(laptop, location, "deployer");
    }
    const at = (...addresses: string[]): Location => ({ kind: "resolved", addresses });

    test("plugged into a zone: that zone's harmonia, the declared zone or not", () => {
      expect(elect(at("10.2.0.1"))).toEqual({ builder: "gw-cp", where: "in zone cp" });
      expect(elect(at("10.1.0.2"))).toEqual({ builder: "srv-ag", where: "in zone ag" });
    });

    test("away: the deployment machine, or itself under auto-build", () => {
      expect(elect({ kind: "away" })).toEqual({
        builder: "deployer",
        where: "away from any zone",
      });
      expect(elect({ kind: "away" }, { roaming: "cp", "auto-build": "cp" }).builder).toBe("lt-cp");
    });

    test("an address that is no fleet harmonia counts as away", () => {
      expect(elect(at("192.0.2.7"))).toEqual({
        builder: "deployer",
        where: "outside the fleet (192.0.2.7)",
      });
      expect(elect(at("192.0.2.7"), { roaming: "cp", "auto-build": "cp" }).builder).toBe("lt-cp");

      // `gw-ag` is in the fleet, but runs no harmonia.
      expect(elect(at("10.1.0.1")).where).toBe("outside the fleet (10.1.0.1)");
    });

    test("location unknown: the deployment machine, auto-build or not", () => {
      const unknown: Location = { kind: "unknown", reason: "timed out" };

      expect(elect(unknown, { roaming: "cp", "auto-build": "cp" })).toEqual({
        builder: "deployer",
        where: "location unknown (timed out)",
      });
    });

    test("a harmonia of another cpu stays central; a fitting one among several wins", () => {
      const hosts = HOSTS_JSON.map((host) =>
        host.hostname === "gw-cp" ? { ...host, arch: "aarch64:rpi5" } : host,
      );

      expect(elect(at("10.2.0.1"), { roaming: "cp" }, hosts)).toEqual({
        builder: "deployer",
        where: "in zone cp, harmonia gw-cp of another cpu",
      });
      expect(elect(at("10.2.0.1", "10.1.0.2"), { roaming: "cp" }, hosts)).toEqual({
        builder: "srv-ag",
        where: "in zone ag",
      });
    });
  });

  test("anything outside the fleet keeps its address", () => {
    const fabric = new Fabric(fleet());

    expect(fabric.substituter("https://cache.nixos.org")).toBe("cache.nixos.org");
    expect(fabric.substituter("not a url")).toBe("not a url");
  });
});
