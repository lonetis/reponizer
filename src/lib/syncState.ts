import { environment, launchCommand, LaunchType } from "@raycast/api";
import fs from "node:fs";
import path from "node:path";
import type { DetachedGitFiles } from "./git";
import type { HostGate } from "./hostGate";
import type { OpResult } from "./ops";

/**
 * What Fetch All and Pull All share with the list and the menu bar: the progress of the current or last
 * run, and each repository's last failed fetch or pull. A run happens in the no-view command, even when
 * the list starts it, because a view ends as soon as the launcher's window hides, and approving an SSH
 * request in 1Password's menu bar is exactly what hides it.
 *
 * Both live in files in the support folder rather than in the Cache: Tinycast hands each command a copy
 * of the Cache when it starts, so an open list would never see a running command's progress there.
 */
const RUN_FILE = "sync-run.json";
const FAILURES_FILE = "sync-failures.json";

export type SyncOp = "fetch" | "pull";

export const SYNC_WORDS: Record<SyncOp, { title: string; doing: string; done: string }> = {
  fetch: { title: "Fetch", doing: "Fetching", done: "Fetched" },
  pull: { title: "Pull", doing: "Pulling", done: "Pulled" },
};

/** The no-view command behind each operation, which the list launches in the background. */
export const SYNC_COMMANDS: Record<SyncOp, string> = { fetch: "fetch-all", pull: "pull-all" };

export interface SyncRun {
  op: SyncOp;
  startedAt: number;
  /** Renewed every few seconds while the command runs; a stale one means it ended before finishing. */
  aliveAt: number;
  finishedAt?: number;
  /** Absent while the repositories are still being scanned. */
  total?: number;
  done: number;
  ok: number;
  skipped: number;
  failed: { relativePath: string; error: string; details?: string }[];
  /** Relative paths of the repositories in progress. */
  running: string[];
  /** SSH hosts whose first request is slow: maybe the SSH agent waits for approval. */
  slowSshHosts: string[];
  /** The run itself failed, e.g. the scan before it. */
  error?: string;
  dismissed?: boolean;

  // What a run needs to go on in the next segment (`syncRunner`); dropped once it finished.
  /** Repos not started yet, in order. */
  queue?: QueuedRepo[];
  /** Started repos whose detached git call hasn't reported back yet. */
  jobs?: RunningJob[];
  gate?: HostGate;
  /** The segment that wrote this launched the next one and stopped. */
  handoff?: boolean;
  /** Numbers the jobs' files. */
  jobCount?: number;
}

export interface QueuedRepo {
  fullPath: string;
  relativePath: string;
  /** The hosts its remotes reach over SSH: `hostGate` lets one request through to each first. */
  hosts: string[];
  /** Earlier attempts whose SSH connection the server dropped. */
  attempt: number;
  /** Not before this time: the pause before a retry. */
  notBefore?: number;
}

export interface RunningJob extends QueuedRepo {
  files: DetachedGitFiles;
  startedAt: number;
  /** The hosts it is the first request to; empty when it isn't. */
  probing: string[];
}

export interface SyncFailure {
  op: SyncOp;
  at: number;
  error: string;
}

/** Longer than the heartbeat interval, with room for a busy event loop. */
const STALE_MS = 15_000;

export function readSyncRun(): SyncRun | undefined {
  return parse<SyncRun>(readFile(RUN_FILE));
}

export function writeSyncRun(run: SyncRun): void {
  writeFile(RUN_FILE, JSON.stringify(run));
}

/** Starts Fetch All or Pull All in the background, where it goes on when the launcher hides. */
export async function launchSync(op: SyncOp): Promise<void> {
  await launchCommand({ name: SYNC_COMMANDS[op], type: LaunchType.Background });
}

export function isRunning(run: SyncRun | undefined): boolean {
  return !!run && run.finishedAt === undefined && Date.now() - run.aliveAt < STALE_MS;
}

/** Ended without finishing: its command was stopped, or the launcher quit. */
export function isInterrupted(run: SyncRun): boolean {
  return run.finishedAt === undefined && !isRunning(run);
}

export function dismissSyncRun(): void {
  const run = readSyncRun();
  if (run) writeSyncRun({ ...run, dismissed: true });
}

/** Failed fetches and pulls by full path, as of each repository's last attempt. */
export function readSyncFailures(): Record<string, SyncFailure> {
  return parse<Record<string, SyncFailure>>(readFile(FAILURES_FILE)) ?? {};
}

/**
 * A failure replaces the repository's previous one and a success clears it; a skip leaves it, since
 * the repository wasn't tried.
 */
export function recordSyncResults(op: SyncOp, results: OpResult[]): void {
  const failures = readSyncFailures();
  for (const result of results) {
    if (!result.ok) {
      failures[result.fullPath] = { op, at: Date.now(), error: result.error ?? "unknown error" };
    } else if (!result.skipped) {
      delete failures[result.fullPath];
    }
  }
  writeFile(FAILURES_FILE, JSON.stringify(failures));
}

/** Raw contents, so a poll can tell whether anything changed without parsing. */
export function syncStateSnapshot(): string {
  return `${readFile(RUN_FILE) ?? ""}\n${readFile(FAILURES_FILE) ?? ""}`;
}

/** Undefined before the first run wrote it. */
function readFile(name: string): string | undefined {
  const file = path.join(environment.supportPath, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
}

/** Written aside and renamed into place, so a reader never sees half a file. */
function writeFile(name: string, contents: string): void {
  fs.mkdirSync(environment.supportPath, { recursive: true });
  const target = path.join(environment.supportPath, name);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, contents);
  fs.renameSync(temporary, target);
}

function parse<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    console.error("Unreadable sync state", error);
    return undefined;
  }
}
