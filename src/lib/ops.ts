import fs from "node:fs/promises";
import path from "node:path";
import { getConfig } from "./config";
import { git, GitError } from "./git";
import { OFFLOAD_FILE } from "./scan";
import { isClean } from "./status";
import type { Protocol, Repo } from "./types";
import { buildRemoteUrl, coerceCloneUrl, parseRemoteUrl, relativePathForUrl } from "./remotes";
import { errorDetails, errorMessage } from "./util";

export interface OpResult {
  fullPath: string;
  relativePath: string;
  ok: boolean;
  skipped?: string;
  error?: string;
  /** The error with git's command and full stderr, for "Copy Failures". */
  details?: string;
  /** The SSH agent didn't sign: every other request to the same SSH host would wait for the same approval. */
  sshAgentRefused?: boolean;
}

function failed(base: Pick<OpResult, "fullPath" | "relativePath">, error: unknown): OpResult {
  return {
    ...base,
    ok: false,
    error: errorMessage(error),
    details: errorDetails(error),
    sshAgentRefused: error instanceof GitError && error.sshAgentRefused,
  };
}

const NETWORK_TIMEOUT = 120_000;

/**
 * Runs a network git call again once when the server dropped the SSH connection before anything
 * happened (`GitError.connectionDropped`), after a random pause, so the retries of a bulk run don't
 * arrive at once again.
 */
async function retryDroppedConnection(cwd: string, args: string[]): Promise<void> {
  try {
    await git(cwd, args, { timeoutMs: NETWORK_TIMEOUT });
  } catch (error) {
    if (!(error instanceof GitError) || !error.connectionDropped) throw error;
    await new Promise((resolve) => setTimeout(resolve, 1_000 + Math.random() * 2_000));
    await git(cwd, args, { timeoutMs: NETWORK_TIMEOUT });
  }
}

export async function fetchRepo(repo: Repo): Promise<OpResult> {
  const base = { fullPath: repo.fullPath, relativePath: repo.relativePath };
  if (repo.remotes.length === 0) return { ...base, ok: true, skipped: "no remotes" };
  try {
    await retryDroppedConnection(repo.fullPath, ["fetch", "--all", "--prune"]);
    return { ...base, ok: true };
  } catch (error) {
    return failed(base, error);
  }
}

/** Fast-forward pull only; dirty, detached, and upstream-less repos are skipped, never touched. */
export async function pullRepo(repo: Repo): Promise<OpResult> {
  const base = { fullPath: repo.fullPath, relativePath: repo.relativePath };
  if (repo.remotes.length === 0) return { ...base, ok: true, skipped: "no remotes" };
  if (!repo.status) return { ...base, ok: false, error: repo.error ?? "status unknown" };
  if (repo.status.detached) return { ...base, ok: true, skipped: "detached HEAD" };
  if (!repo.status.upstream) return { ...base, ok: true, skipped: "no upstream" };
  if (repo.status.conflicted > 0) return { ...base, ok: true, skipped: "merge conflicts" };
  if (!isClean(repo.status)) return { ...base, ok: true, skipped: "uncommitted changes" };
  try {
    await retryDroppedConnection(repo.fullPath, ["pull", "--ff-only"]);
    return { ...base, ok: true };
  } catch (error) {
    return failed(base, error);
  }
}

/** The checked-out branch has commits but was never pushed: there is an origin, but no upstream yet. */
export function hasUnpublishedBranch(repo: Repo): boolean {
  return !!repo.origin && !!repo.status && !repo.status.detached && !repo.status.upstream && !!repo.lastCommitAt;
}

/** Push the checked-out branch to origin under the same name and track it from now on. */
export async function publishBranch(fullPath: string): Promise<void> {
  await git(fullPath, ["push", "--set-upstream", "origin", "HEAD"], { timeoutMs: NETWORK_TIMEOUT });
}

export interface RunListener {
  onStart?: (repo: Repo) => void;
  /** `done` counts the repos finished so far, this one included. */
  onResult?: (result: OpResult, done: number, total: number) => void;
  /** SSH hosts whose first request has been running a while: maybe it waits for the SSH agent's approval. */
  onSlowSshHosts?: (hosts: string[]) => void;
}

/** A first request to an SSH host that takes longer than this may be waiting for the agent's approval. */
const SLOW_SSH_MS = 4_000;

/** The host an operation talks to over SSH, as `host[:port]`: origin's, or the first remote's. */
function sshHostOf(repo: Repo): string | undefined {
  const remote = parseRemoteUrl((repo.origin ?? repo.remotes[0])?.fetchUrl ?? "");
  if (remote?.protocol !== "ssh") return undefined;
  return remote.port ? `${remote.host}:${remote.port}` : remote.host;
}

/**
 * Runs `op` on `concurrency` repos at a time. The first repo that reaches an SSH host runs alone: an
 * SSH agent that asks before it signs (1Password) then asks once per host instead of once per parallel
 * request, and once that request went through, the host's other repos follow in parallel. If the agent
 * refused it, they fail with the same error at once instead of each waiting a minute for an approval
 * nobody gives. A skipped repo never reached the host, so the next one takes its place. While a host's
 * first request runs, its other repos stay queued and the free slots take repos of other hosts.
 */
export async function runOnRepos(
  repos: Repo[],
  op: (repo: Repo) => Promise<OpResult>,
  concurrency: number,
  listener: RunListener = {},
): Promise<OpResult[]> {
  const results = new Array<OpResult>(repos.length);
  const queue = repos.map((repo, index) => ({ repo, index, host: sshHostOf(repo) }));
  const hosts = new Map<string, { probing: boolean; settled?: OpResult }>();
  const slowHosts = new Set<string>();
  let done = 0;
  let probeEnded = signal();

  const start = (repo: Repo) => {
    listener.onStart?.(repo);
    return op(repo);
  };
  /** The next repo that may run now: one without SSH, or whose host isn't waiting for its first request. */
  const take = () => {
    const position = queue.findIndex((item) => !item.host || !hosts.get(item.host)?.probing);
    return position === -1 ? undefined : queue.splice(position, 1)[0];
  };
  const probe = async (repo: Repo, host: string) => {
    const state = { probing: true };
    hosts.set(host, state);
    const timer = setTimeout(() => {
      slowHosts.add(host);
      listener.onSlowSshHosts?.([...slowHosts]);
    }, SLOW_SSH_MS);
    try {
      const result = await start(repo);
      hosts.set(host, { probing: false, settled: result.skipped ? undefined : result });
      return result;
    } finally {
      clearTimeout(timer);
      if (slowHosts.delete(host)) listener.onSlowSshHosts?.([...slowHosts]);
      probeEnded.resolve();
      probeEnded = signal();
    }
  };
  const runItem = async ({ repo, host }: (typeof queue)[number]): Promise<OpResult> => {
    if (!host) return start(repo);
    const settled = hosts.get(host)?.settled;
    if (settled?.sshAgentRefused) {
      const { error, details } = settled;
      return {
        fullPath: repo.fullPath,
        relativePath: repo.relativePath,
        ok: false,
        error,
        details,
        sshAgentRefused: true,
      };
    }
    return settled ? start(repo) : probe(repo, host);
  };

  const worker = async () => {
    while (queue.length > 0) {
      const item = take();
      if (!item) {
        // Everything left waits for a host's first request, which another slot is running.
        await probeEnded.promise;
        continue;
      }
      results[item.index] = await runItem(item);
      listener.onResult?.(results[item.index], ++done, repos.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, repos.length)) }, worker));
  return results;
}

function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((settle) => (resolve = settle));
  return { promise, resolve };
}

export function summarizeResults(results: OpResult[]): { ok: number; skipped: number; failed: OpResult[] } {
  return {
    ok: results.filter((r) => r.ok && !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.ok),
  };
}

export function failureReport(failed: OpResult[]): string {
  return failed.map((r) => `${r.relativePath}: ${r.error}`).join("\n");
}

export interface ClonePlan {
  url: string;
  destination: string;
  relativePath: string;
}

/**
 * Where a URL should be cloned inside the root: root/host/owner/repo.
 * `protocolOverride` rewrites the clone URL; by default the pasted protocol is kept.
 */
export function planClone(
  root: string,
  input: string,
  defaultProtocol: Protocol,
  protocolOverride?: Protocol,
): ClonePlan | undefined {
  const url = coerceCloneUrl(input, defaultProtocol);
  if (!url) return undefined;
  const parsed = parseRemoteUrl(url);
  if (!parsed) return undefined;
  const finalUrl = protocolOverride ? buildRemoteUrl(parsed.host, parsed.path, protocolOverride) : url;
  const relativePath = relativePathForUrl(url);
  if (!relativePath) return undefined;
  return { url: finalUrl, destination: path.join(root, relativePath), relativePath };
}

/**
 * Make sure a new repository can go to `destination`: it must be missing or empty apart from a
 * stray .DS_Store, which is removed (git refuses to clone into a non-empty directory).
 * Returns whether the folder is missing, so a rollback knows whether to remove it again.
 */
export async function prepareDestination(destination: string, relativePath: string): Promise<boolean> {
  let existing: string[];
  try {
    existing = await fs.readdir(destination);
  } catch (error) {
    // Only a missing folder counts as new: a rollback removes new folders, and a file (ENOTDIR)
    // or an unreadable folder at this path is not ours to remove.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    if (code === "ENOTDIR") throw new Error(`Destination already exists: ${destination}`);
    throw error;
  }
  const meaningful = existing.filter((n) => n !== ".DS_Store");
  if (meaningful.length === 1 && meaningful[0] === OFFLOAD_FILE) {
    throw new Error(`This repo is offloaded at ${relativePath} — use “Restore Local Copy” instead.`);
  }
  if (meaningful.length > 0) {
    throw new Error(`Destination already exists: ${destination}`);
  }
  await fs.rm(path.join(destination, ".DS_Store"), { force: true });
  return false;
}

export async function cloneRepo(plan: ClonePlan): Promise<void> {
  await prepareDestination(plan.destination, plan.relativePath);
  await fs.mkdir(path.dirname(plan.destination), { recursive: true });
  await git(path.dirname(plan.destination), ["clone", "--", plan.url, plan.destination], { timeoutMs: 15 * 60_000 });
}

/**
 * Remove now-empty parent directories between `from` (exclusive) and `root` (exclusive). The projects
 * folder stays even when empty, should it sit inside the root: it is where new projects go.
 */
export async function pruneEmptyParents(root: string, from: string): Promise<void> {
  let dir = path.dirname(from);
  const resolvedRoot = path.resolve(root);
  const { projectsRoot } = getConfig();
  while (path.resolve(dir) !== resolvedRoot && path.resolve(dir).startsWith(resolvedRoot + path.sep)) {
    if (path.resolve(dir) === projectsRoot) return;
    try {
      const names = (await fs.readdir(dir)).filter((n) => n !== ".DS_Store");
      if (names.length > 0) return;
      await fs.rm(path.join(dir, ".DS_Store"), { force: true });
      await fs.rmdir(dir);
    } catch {
      return; // stop pruning on any error; leftover empty dirs are harmless
    }
    dir = path.dirname(dir);
  }
}

/** relocateRepo only moves into a path that does not exist at all. */
export async function assertRelocationTarget(target: string): Promise<void> {
  try {
    await fs.stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Target already exists: ${target}`);
}

/** Move a repo to the location its origin URL implies. Returns the new absolute path. */
export async function relocateRepo(root: string, repo: Repo, targetRelativePath: string): Promise<string> {
  const target = path.join(root, targetRelativePath);
  await assertRelocationTarget(target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.rename(repo.fullPath, target);
  await pruneEmptyParents(root, repo.fullPath);
  return target;
}
