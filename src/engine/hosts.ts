// Hosts of a run as the engine drives them: every state change goes through
// the transition table and becomes a `host.state` event.

import type { HostOrigin, HostState } from "../model/events.ts";
import { canTransition } from "../model/transitions.ts";
import type { Phase } from "./commands/host.ts";
import { emit, type RunContext } from "./context.ts";
import { type Fabric, ROAMING, type RoamingElection } from "./fabric.ts";
import type { FleetHost } from "./fleet.ts";
import type { KnownError } from "./known-errors.ts";
import type { Location } from "./locate.ts";
import type { Selection } from "./steps/select.ts";

/**
 * A build failure the code may hold the cause of (spec § réparation, J10):
 * a derivation failed by itself, or this host's own evaluation.
 */
export type BuildCause =
  | {
      kind: "derivation";
      drv: string;

      /** Met by this host's own build: its log holds the trace, not an inherited one. */
      own: boolean;
    }
  | { kind: "evaluation" };

export interface HostEntry {
  name: string;
  profile: string;
  zone: string;
  state: HostState;

  /** Last ping answer; undefined until the first one, unreachable for the waves. */
  online?: boolean;

  /** A probe failed, attempts left: `online` keeps its last verdict meanwhile. */
  searching?: boolean;

  /** Guarded when lost: never excluded (spec § Erreurs et réparations). */
  gateway: boolean;

  /** The deployment host itself: no ssh, no copy, no rollback timer. */
  local: boolean;

  /** Store holding its closure: the elected builder, or the deployment machine. */
  builder: string;
  note?: string;
  path?: string;
  origin?: HostOrigin;

  /** Last activation started: the phase a forced rollback undoes. */
  activated?: Phase;

  /** Unreachable after its wave started: left to its automatic rollback. */
  lost: boolean;

  /** `clock.now()` of the wave it is deployed in: journal window of the collection. */
  waveStartedAt?: number;

  /** Trap recognised behind its failure: decides instead of the question. */
  knownError?: KnownError;

  /** Set when its build failed in a way a fix of the code may cure. */
  buildCause?: BuildCause;

  /** Derivation of its last evaluation: an alignment rebuilds it only if it changed. */
  drv?: string;
}

/** Activated during the run, reachable, not reverted yet: what a forced rollback brings back. */
export function rollbackTarget(host: HostEntry): boolean {
  return host.activated !== undefined && !host.lost && canTransition(host.state, "reverted");
}

export interface StateDetail {
  note?: string;
  path?: string;

  /** On `built`, or restored: the store holding the path, when not the elected one. */
  builder?: string;
  origin?: HostOrigin;
}

export class HostTable {
  private readonly entries = new Map<string, HostEntry>();

  /** Features and cpu: what a builder elected at build time reads. */
  private readonly fleetHosts = new Map<string, FleetHost>();

  /** Cache topology of the run: read by the copy counters and the publication. */
  readonly fabric: Fabric;

  constructor(
    private readonly context: RunContext,
    selection: Selection,
  ) {
    this.fabric = selection.fabric;
    const deployer = context.local.hostname();
    for (const host of selection.hosts) {
      this.fleetHosts.set(host.name, host);

      // `--resume`: progress of the saved run, not a transition — the table
      // starts where that run stopped (spec § État et reprise).
      const restored = selection.restored?.get(host.name);
      this.entries.set(host.name, {
        name: host.name,
        profile: host.profile,
        zone: host.zone,
        state: restored?.state ?? "pending",
        ...(restored?.path === undefined ? {} : { path: restored.path }),
        ...(restored?.origin === undefined ? {} : { origin: restored.origin }),
        gateway: selection.gateways.has(host.name),
        local: host.name === selection.local,
        builder: restored?.builder ?? selection.builders.get(host.name) ?? deployer,
        lost: false,
      });
    }

    // Emitted once the table stands: the stream shows what was restored.
    for (const entry of this.entries.values()) {
      if (entry.state === "pending") continue;
      const elected = selection.builders.get(entry.name) ?? deployer;
      emit(this.context, {
        kind: "host.state",
        host: entry.name,
        state: entry.state,
        ...(entry.path === undefined ? {} : { path: entry.path }),
        ...(entry.builder === elected ? {} : { builder: entry.builder }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
      });
    }
  }

  get(name: string): HostEntry {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`unknown host: ${name}`);
    return entry;
  }

  all(): HostEntry[] {
    return [...this.entries.values()];
  }

  /** Nomadic (`roaming` feature): its builder is elected where the build finds it. */
  roaming(name: string): boolean {
    return this.fleetHosts.get(name)?.features.includes(ROAMING) ?? false;
  }

  /** Builder of a roaming host from its probe (spec `amelioration-apply-roaming.md`). */
  electRoaming(name: string, location: Location): RoamingElection {
    const host = this.fleetHosts.get(name);
    if (!host) throw new Error(`unknown host: ${name}`);
    return this.fabric.roamingBuilder(host, location, this.context.local.hostname());
  }

  /** LAN zones of the run whose hosts nothing caches (spec § Rapport). */
  zonesWithoutCache(): string[] {
    return this.fabric.zonesWithoutCache(this.all().map((host) => host.zone));
  }

  /** Throws on a transition outside the table: an engine bug, not a host failure. */
  set(name: string, state: HostState, detail: StateDetail = {}): void {
    const entry = this.get(name);
    if (!canTransition(entry.state, state)) {
      throw new Error(`illegal transition of ${name}: ${entry.state} -> ${state}`);
    }
    entry.state = state;
    entry.note = detail.note;
    if (detail.path !== undefined) entry.path = detail.path;
    if (detail.origin !== undefined) entry.origin = detail.origin;

    const { note, path, builder, origin } = detail;
    emit(this.context, {
      kind: "host.state",
      host: name,
      state,
      ...(note === undefined ? {} : { note }),
      ...(path === undefined ? {} : { path }),
      ...(builder === undefined ? {} : { builder }),
      ...(origin === undefined ? {} : { origin }),
    });
  }

  /** Same state, reason completed: a failed host whose revert failed too. */
  note(name: string, note: string): void {
    const entry = this.get(name);
    entry.note = note;
    emit(this.context, { kind: "host.state", host: name, state: entry.state, note });
  }

  /** Emits the first answer, a change, or the end of a search. */
  presence(name: string, online: boolean): void {
    const entry = this.get(name);
    if (entry.online === online && !entry.searching) return;
    entry.online = online;
    entry.searching = false;
    emit(this.context, { kind: "host.presence", host: name, online });
  }

  /** `attempt`: failed probes so far, the verdict still to come. */
  searching(name: string, attempt: number, reason: string): void {
    this.get(name).searching = true;
    emit(this.context, { kind: "host.searching", host: name, attempt, reason });
  }
}
