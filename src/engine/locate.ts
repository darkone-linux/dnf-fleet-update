// Location of a roaming host (spec `amelioration-apply-roaming.md`, § Signal de
// localisation): the fleet cache its own resolver answers, as nix resolves it.

import { describeFailure, type Execution } from "./exec.ts";

/**
 * Zone-neutral harmonia name, answered by the DNS of every zone with its own
 * cache (dnf `lib/constants.nix`, `roamingDomain`; `service/dnsmasq.nix`).
 */
export const NEUTRAL_HARMONIA = "harmonia.dnf.internal";

/** `getent` exit status: key not found, NXDOMAIN. */
const NOT_FOUND = 2;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export type Location =
  /** Addresses the neutral name resolves to, deduplicated, in answer order. */
  | { kind: "resolved"; addresses: string[] }

  /** No zone answers the name: off every fleet LAN. */
  | { kind: "away" }

  /** Unreachable host, timeout, any other failure: nothing to elect on. */
  | { kind: "unknown"; reason: string };

/** `getent ahostsv4` lines: `<address> STREAM <name>`, then `DGRAM`, `RAW`. */
export function parseLocation(execution: Execution): Location {
  const { exitCode } = execution.result;
  if (exitCode === NOT_FOUND) return { kind: "away" };
  if (exitCode !== 0) return { kind: "unknown", reason: describeFailure(execution) };

  const first = execution.stdout.map((line) => line.trim().split(/\s+/)[0] ?? "");
  const addresses = [...new Set(first.filter((word) => IPV4.test(word)))];
  if (addresses.length === 0) return { kind: "unknown", reason: "no address resolved" };
  return { kind: "resolved", addresses };
}
