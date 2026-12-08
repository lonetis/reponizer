import type { OpResult } from "./ops";
import { parseRemoteUrl } from "./remotes";
import type { Repo } from "./types";

/**
 * Bulk runs reach each SSH host with one request first. An SSH agent that asks before it signs
 * (1Password) then asks once per host instead of once per parallel request; once that request went
 * through, the host's other repos follow in parallel, and when the agent refused it, they fail with the
 * same error at once instead of each waiting a minute for an approval nobody gives. A skipped repo
 * never reached the host, so the next one takes its turn.
 *
 * A repo counts every SSH host among its remotes, since `fetch --all` reaches them all (an Overleaf
 * project with a GitLab mirror talks HTTPS to its origin and SSH to the mirror). It probes only a single
 * unknown host, so that the outcome tells about that host; several at once only when nothing else could
 * go on (`allowSeveral`).
 *
 * Plain data, so a run that continues in another command (`syncRunner`) carries it along.
 */
export type HostGate = Record<string, HostState>;

type HostState = { state: "probing" } | { state: "open" } | { state: "refused"; error: string; details?: string };

export type GateDecision =
  | { kind: "run" }
  | { kind: "probe"; hosts: string[] }
  | { kind: "wait" }
  | { kind: "refused"; error: string; details?: string };

/** Every host the repo's remotes reach over SSH, as `host[:port]`. */
export function sshHostsOf(repo: Repo): string[] {
  const hosts = new Set<string>();
  for (const remote of repo.remotes) {
    const parsed = parseRemoteUrl(remote.fetchUrl);
    if (parsed?.protocol === "ssh") hosts.add(parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host);
  }
  return [...hosts];
}

/** What a repo reaching `hosts` over SSH may do now. */
export function gateDecision(gate: HostGate, hosts: string[], allowSeveral = false): GateDecision {
  for (const host of hosts) {
    const entry = gate[host];
    if (entry?.state === "refused") return { kind: "refused", error: entry.error, details: entry.details };
  }
  if (hosts.some((host) => gate[host]?.state === "probing")) return { kind: "wait" };
  const unknown = hosts.filter((host) => !gate[host]);
  if (unknown.length === 0) return { kind: "run" };
  if (unknown.length === 1 || allowSeveral) return { kind: "probe", hosts: unknown };
  return { kind: "wait" };
}

/** Whether any host's first request is under way: something else will settle a host soon. */
export function isProbing(gate: HostGate): boolean {
  return Object.values(gate).some((entry) => entry.state === "probing");
}

export function startProbe(gate: HostGate, hosts: string[]): void {
  for (const host of hosts) gate[host] = { state: "probing" };
}

/** Ends a first request; one that never reached its hosts leaves the turn to the next repo. */
export function finishProbe(gate: HostGate, hosts: string[], result: OpResult, reachedHosts = !result.skipped): void {
  for (const host of hosts) {
    if (!reachedHosts) {
      delete gate[host];
    } else if (result.sshAgentRefused) {
      gate[host] = { state: "refused", error: result.error ?? "the SSH agent didn't sign", details: result.details };
    } else {
      gate[host] = { state: "open" };
    }
  }
}

/** The result of a repo whose host refused its first request: the same failure, without trying. */
export function refusedResult(
  repo: Pick<OpResult, "fullPath" | "relativePath">,
  decision: { error: string; details?: string },
): OpResult {
  return {
    fullPath: repo.fullPath,
    relativePath: repo.relativePath,
    ok: false,
    error: decision.error,
    details: decision.details,
    sshAgentRefused: true,
  };
}
