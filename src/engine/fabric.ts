// Cache fabric of the fleet (spec § Substituteurs et plomberie de build).
//
// Answers two questions the run keeps asking: which host caches a zone, and
// what a substituter URL seen in `nix copy` output actually is.

import type { Fleet, FleetHost } from "./fleet.ts";
import type { Location } from "./locate.ts";

/** Services a substituter URL can belong to; anything else is not a fleet cache. */
const CACHES = ["harmonia", "nix-cache"] as const;

/** Host feature opting a host into building its own closure. */
export const AUTO_BUILD = "auto-build";

/**
 * Nomadic host: builds itself too. Away from its zone no fleet cache serves it,
 * its zone's would only push, relayed (spec § Substituteurs, interim rule).
 */
export const ROAMING = "roaming";

/**
 * `arch` is `cpu[:board]` and defaults to x86_64 (generator): the board picks
 * the image, the cpu alone says where a derivation can be built.
 */
const cpu = (arch: string | undefined) => (arch ?? "x86_64").split(":")[0];

/** Builder of a located roaming host, and where it was found. */
export interface RoamingElection {
  builder: string;

  /** As the feed says it: `in zone cp`, `away from any zone`… */
  where: string;
}

export class Fabric {
  private readonly byZone = new Map<string, string>();

  /** Harmonia host name → the zone it serves. */
  private readonly harmoniaZones = new Map<string, string>();
  private readonly hosts: readonly FleetHost[];
  private readonly caches = new Map<string, string[]>();
  private readonly lans: ReadonlySet<string>;
  private globalCache: string | undefined;

  constructor(fleet: Fleet) {
    this.hosts = fleet.hosts;

    // A zone without an address range is not a LAN: no cache of its own to
    // expect there, its hosts take the `global` harmonia over the tailnet.
    this.lans = new Set(
      fleet.zones.filter((zone) => zone.ipPrefix !== undefined).map((zone) => zone.name),
    );
    for (const service of fleet.services) {
      if (service.name === "harmonia") {
        this.byZone.set(service.zone, service.host);
        if (!this.harmoniaZones.has(service.host))
          this.harmoniaZones.set(service.host, service.zone);
        if (service.global) this.globalCache ??= service.host;
      }
      if (!CACHES.some((name) => name === service.name)) continue;
      this.caches.set(service.host, [...(this.caches.get(service.host) ?? []), service.name]);
    }
  }

  /** Host running `harmonia` in that zone; `undefined` when the zone has none. */
  harmonia(zone: string): string | undefined {
    return this.byZone.get(zone);
  }

  /**
   * Of these zones, the LAN ones no harmonia serves: what the fleet builds for
   * them reaches them host by host, and no builder can be elected there.
   */
  zonesWithoutCache(zones: Iterable<string>): string[] {
    const named = [...new Set(zones)].filter((zone) => this.lans.has(zone));
    return named.filter((zone) => !this.byZone.has(zone)).sort();
  }

  /**
   * Builder elected for `host` (spec § Substituteurs et plomberie de build):
   * itself under `auto-build` or `roaming`, else the harmonia of its zone, else
   * the `global` harmonia, else `local`, the deployment machine. A builder must
   * be able to serve what it builds, so it is a harmonia host — its store is the
   * cache of its zone by construction.
   *
   * Pure, topology only: a builder unreachable or in failure falls back to the
   * deployment machine at build time.
   */
  builder(host: FleetHost, local: string): string {
    if (host.features.includes(AUTO_BUILD) || host.features.includes(ROAMING)) return host.name;
    const elected = this.byZone.get(host.zone) ?? this.globalCache;
    const builder = this.hosts.find((candidate) => candidate.name === elected);
    if (builder === undefined || cpu(builder.arch) !== cpu(host.arch)) return local;
    return builder.name;
  }

  /**
   * Builder of a roaming host once located (spec `amelioration-apply-roaming.md`,
   * § Élection): the fleet harmonia its resolver answers, if it shares its cpu;
   * away, itself under `auto-build`, else `local`; location unknown, `local`.
   */
  roamingBuilder(host: FleetHost, location: Location, local: string): RoamingElection {
    const away = (where: string): RoamingElection => ({
      builder: host.features.includes(AUTO_BUILD) ? host.name : local,
      where,
    });
    switch (location.kind) {
      case "unknown":
        return { builder: local, where: `location unknown (${location.reason})` };
      case "away":
        return away("away from any zone");
      case "resolved": {
        const caches = location.addresses.flatMap((address) => {
          const cache = this.hosts.find(
            (candidate) =>
              (candidate.ip === address || candidate.vpnIp === address) &&
              this.harmoniaZones.has(candidate.name),
          );
          return cache === undefined ? [] : [cache];
        });
        const [first] = caches;
        if (first === undefined)
          return away(`outside the fleet (${location.addresses.join(", ")})`);

        const fit = caches.find((cache) => cpu(cache.arch) === cpu(host.arch));
        const where = `in zone ${this.harmoniaZones.get((fit ?? first).name)}`;
        if (fit === undefined)
          return { builder: local, where: `${where}, harmonia ${first.name} of another cpu` };
        return { builder: fit.name, where };
      }
    }
  }

  /**
   * Plain name of a substituter URL, as the report prints it: `harmonia ag`
   * when the host it resolves to runs exactly one cache service, its name when
   * it runs both, else the host part of the URL (`cache.nixos.org`).
   */
  substituter(url: string): string {
    const address = hostOf(url);
    const host = this.hosts.find(
      (candidate) =>
        candidate.ip === address ||
        candidate.vpnIp === address ||
        candidate.name === address ||
        candidate.name === address.split(".")[0],
    );
    if (host === undefined) return address;
    const services = this.caches.get(host.name) ?? [];
    return services.length === 1 ? `${services[0]} ${host.zone}` : host.name;
  }
}

/** Host part of a substituter URL; the URL itself when it does not parse. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
