import { environment, launchCommand, LaunchType, updateCommandMetadata } from "@raycast/api";
import fs from "node:fs";
import path from "node:path";
import { readCachedIndex, rebuildIndex, refreshRepoEntries } from "./cache";
import { getConfig } from "./config";
import { detachedGitError, readDetachedGit, startDetachedGit } from "./git";
import { finishProbe, gateDecision, isProbing, refusedResult, sshHostsOf, startProbe } from "./hostGate";
import {
  DROPPED_CONNECTION_RETRIES,
  droppedConnectionPause,
  failed,
  fetchSkip,
  NETWORK_TIMEOUT,
  OpResult,
  pullSkip,
  QUICK_DROP_MS,
  SLOW_SSH_MS,
  SYNC_ARGS,
} from "./ops";
import { isRunning, readSyncRun, recordSyncResults, RunningJob, SyncOp, SyncRun, writeSyncRun } from "./syncState";
import type { Repo } from "./types";
import { errorMessage } from "./util";

/**
 * How Fetch All and Pull All run within Tinycast's limits: it ends a background command after about a
 * minute, a user-started one as soon as another command opens, and a view when its window hides — while
 * one fetch alone may wait a minute for 1Password's approval. So every git call runs in a detached
 * process (`startDetachedGit`) that outlives the command, and the run is kept in segments: background
 * launches that collect finished calls and start new ones for SEGMENT_MS, then save the run with its
 * queue and calls in flight, launch the next segment and end. Raycast runs them the same way.
 */
const SEGMENT_MS = 40_000;
const POLL_MS = 400;

/** A call without a status this long after it started was lost: its watchdog would have stopped it. */
const LOST_AFTER_MS = NETWORK_TIMEOUT + 30_000;

/** Progress reaches the sync state at most this often, and the heartbeat renews it at least this often. */
const WRITE_INTERVAL_MS = 250;
const HEARTBEAT_MS = 2_000;

export interface SegmentOptions {
  /** The command running the segments, which each launches the next of. */
  command: string;
  /** Started by the manifest interval: failures throw, so that the launcher marks the command. */
  scheduled?: boolean;
}

/** Starts a run, or goes on with the one the previous segment handed over. */
export async function runSegment(op: SyncOp, options: SegmentOptions): Promise<void> {
  const previous = readSyncRun();
  let run: SyncRun;
  if (previous?.handoff && previous.finishedAt === undefined) {
    run = { ...previous, handoff: false };
  } else if (isRunning(previous)) {
    return; // another segment works on a run
  } else {
    run = newRun(op);
  }
  const writer = progressWriter(run);

  try {
    if (!run.queue) await prepare(run);
    const concurrency = getConfig().networkConcurrency;
    const deadline = Date.now() + SEGMENT_MS;
    for (;;) {
      collect(run);
      start(run, concurrency);
      describeInFlight(run);
      writer.changed();
      if (run.queue?.length === 0 && run.jobs?.length === 0) break;
      if (Date.now() > deadline) {
        await handOver(run, writer, options);
        return;
      }
      await sleep(POLL_MS);
    }
  } catch (error) {
    run.error = errorMessage(error);
  }
  await finish(run, writer, options);
}

function newRun(op: SyncOp): SyncRun {
  return {
    op,
    startedAt: Date.now(),
    aliveAt: Date.now(),
    done: 0,
    ok: 0,
    skipped: 0,
    failed: [],
    running: [],
    slowSshHosts: [],
    jobs: [],
    gate: {},
    jobCount: 0,
  };
}

/** Every healthy repo of the cached index (scanning first without one); projects are local work, left out. */
async function prepare(run: SyncRun): Promise<void> {
  const config = getConfig();
  const index =
    readCachedIndex(config.root) ?? (await rebuildIndex(config.root, config.maxDepth, config.defaultProtocol));
  const repos = index.entries.filter((e): e is Repo => e.kind === "repo" && !e.error && !e.project);
  run.total = repos.length;
  run.queue = [];
  for (const repo of repos) {
    const skip = run.op === "fetch" ? fetchSkip(repo) : pullSkip(repo);
    if (skip) {
      record(run, skip);
    } else {
      run.queue.push({ fullPath: repo.fullPath, relativePath: repo.relativePath, hosts: sshHostsOf(repo), attempt: 0 });
    }
  }
}

function record(run: SyncRun, result: OpResult): void {
  run.done += 1;
  if (!result.ok) {
    run.failed = [
      ...run.failed,
      { relativePath: result.relativePath, error: result.error ?? "unknown error", details: result.details },
    ];
  } else if (result.skipped) {
    run.skipped += 1;
  } else {
    run.ok += 1;
  }
  recordSyncResults(run.op, [result]);
}

/** Takes in the calls that finished: a dropped SSH connection goes back into the queue, retried later. */
function collect(run: SyncRun): void {
  const jobs = run.jobs ?? [];
  const gate = run.gate ?? {};
  const now = Date.now();
  run.jobs = jobs.filter((job) => {
    const base = { fullPath: job.fullPath, relativePath: job.relativePath };
    const finished = readDetachedGit(job.files);
    if (!finished) {
      if (now - job.startedAt < LOST_AFTER_MS) return true;
      const lost = { ...base, ok: false, error: "git didn't report back; try again" };
      finishProbe(gate, job.probing, lost, false);
      record(run, lost);
      return false;
    }

    const args = [...SYNC_ARGS[run.op]];
    const error = finished.status === 0 ? undefined : detachedGitError(args, finished.status, finished.output);
    const quickDrop = error?.connectionDropped && now - job.startedAt < QUICK_DROP_MS;
    if (quickDrop && job.attempt < DROPPED_CONNECTION_RETRIES) {
      finishProbe(gate, job.probing, { ...base, ok: false }, false);
      const retry = {
        fullPath: job.fullPath,
        relativePath: job.relativePath,
        hosts: job.hosts,
        attempt: job.attempt + 1,
        notBefore: now + droppedConnectionPause(job.attempt),
      };
      run.queue = [retry, ...(run.queue ?? [])];
      return false;
    }
    const result: OpResult = error ? failed(base, error) : { ...base, ok: true };
    finishProbe(gate, job.probing, result);
    record(run, result);
    return false;
  });
}

/**
 * Starts queued repos up to the concurrency, in order, as far as their SSH hosts let them; when nothing
 * runs and no host's first request is under way, a repo may probe several hosts at once.
 */
function start(run: SyncRun, concurrency: number): void {
  startPass(run, concurrency, false);
  if ((run.jobs ?? []).length === 0 && !isProbing(run.gate ?? {})) startPass(run, concurrency, true);
}

function startPass(run: SyncRun, concurrency: number, allowSeveral: boolean): void {
  const gate = (run.gate ??= {});
  const jobs = (run.jobs ??= []);
  const now = Date.now();
  run.queue = (run.queue ?? []).filter((item) => {
    if (jobs.length >= concurrency || (item.notBefore ?? 0) > now) return true;
    const decision = gateDecision(gate, item.hosts, allowSeveral);
    if (decision.kind === "wait") return true;
    if (decision.kind === "refused") {
      record(run, refusedResult(item, decision));
      return false;
    }
    const probing = decision.kind === "probe" ? decision.hosts : [];
    startProbe(gate, probing);
    const number = (run.jobCount = (run.jobCount ?? 0) + 1);
    const base = path.join(jobsFolder(), `${run.startedAt}-${number}`);
    const files = { output: `${base}.out`, status: `${base}.status` };
    startDetachedGit(item.fullPath, [...SYNC_ARGS[run.op]], files, NETWORK_TIMEOUT);
    jobs.push({ ...item, files, startedAt: now, probing } satisfies RunningJob);
    return false;
  });
}

function describeInFlight(run: SyncRun): void {
  const now = Date.now();
  const jobs = run.jobs ?? [];
  run.running = jobs.map((job) => job.relativePath);
  run.slowSshHosts = jobs.filter((job) => now - job.startedAt > SLOW_SSH_MS).flatMap((job) => job.probing);
}

function jobsFolder(): string {
  const folder = path.join(environment.supportPath, "jobs");
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** Saves the run for the next segment and launches it, so that no segment comes near Tinycast's minute. */
async function handOver(run: SyncRun, writer: ProgressWriter, options: SegmentOptions): Promise<void> {
  run.handoff = true;
  writer.stop();
  try {
    await launchCommand({ name: options.command, type: LaunchType.Background });
  } catch (error) {
    run.handoff = false;
    run.error = `couldn't go on in the background: ${errorMessage(error)}`;
    await finish(run, progressWriter(run), options);
  }
}

async function finish(run: SyncRun, writer: ProgressWriter, options: SegmentOptions): Promise<void> {
  run.finishedAt = Date.now();
  run.running = [];
  run.slowSshHosts = [];
  delete run.queue;
  delete run.jobs;
  delete run.gate;
  writer.stop();
  const counts = `${run.ok} ok${run.skipped > 0 ? ` · ${run.skipped} skipped` : ""}${run.failed.length > 0 ? ` · ${run.failed.length} failed` : ""}`;
  const when = new Date(run.startedAt).toLocaleString("en-US", { dateStyle: "short", timeStyle: "short" });
  await updateCommandMetadata({ subtitle: `Last run ${when} · ${run.error ? "failed" : counts}` });

  // The list rescans when it sees the run end; this refreshes the cache for the next time it opens.
  const config = getConfig();
  const index = readCachedIndex(config.root);
  if (index) {
    try {
      const paths = index.entries.filter((e) => e.kind === "repo" && !e.project).map((e) => e.fullPath);
      await refreshRepoEntries(index, paths, config.defaultProtocol);
    } catch (error) {
      console.error("Refreshing the repositories after the run failed", error);
    }
  }

  if (options.scheduled && (run.error || run.failed.length > 0)) {
    const report = run.failed.map((failure) => `${failure.relativePath}: ${failure.error}`).join("\n");
    throw new Error(run.error ?? `${run.failed.length} of ${run.total ?? "?"} failed:\n${report}`);
  }
}

interface ProgressWriter {
  changed: () => void;
  stop: () => void;
}

/**
 * Writes the run to the sync state when it changed, at most every WRITE_INTERVAL_MS, and renews its
 * heartbeat while it lasts, so a scan before the first call doesn't look like a dead run.
 */
function progressWriter(run: SyncRun): ProgressWriter {
  let pending: ReturnType<typeof setTimeout> | undefined;
  const write = () => {
    pending = undefined;
    run.aliveAt = Date.now();
    writeSyncRun(run);
  };
  write();
  const heartbeat = setInterval(write, HEARTBEAT_MS);
  return {
    changed: () => {
      pending ??= setTimeout(write, WRITE_INTERVAL_MS);
    },
    stop: () => {
      clearInterval(heartbeat);
      clearTimeout(pending);
      write();
    },
  };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
