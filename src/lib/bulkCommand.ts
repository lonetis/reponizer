import {
  Clipboard,
  environment,
  launchCommand,
  LaunchType,
  showToast,
  Toast,
  updateCommandMetadata,
} from "@raycast/api";
import { readCachedIndex, rebuildIndex, refreshRepoEntries } from "./cache";
import { getConfig } from "./config";
import { fetchRepo, OpResult, pullRepo, runOnRepos } from "./ops";
import { isRunning, readSyncRun, recordSyncResults, SYNC_WORDS, SyncOp, SyncRun, writeSyncRun } from "./syncState";
import type { Repo } from "./types";
import { errorMessage, pluralize } from "./util";

const OPERATIONS: Record<SyncOp, (repo: Repo) => Promise<OpResult>> = { fetch: fetchRepo, pull: pullRepo };

/** Progress reaches the cache at most this often, and the heartbeat renews it at least this often. */
const WRITE_INTERVAL_MS = 250;
const HEARTBEAT_MS = 2_000;

/**
 * Runs Fetch All or Pull All on every healthy repo of the cached index (scanning first without one;
 * projects are local work, so they are left out), then refreshes their entries. Progress and each
 * repository's failure go to the cache, where Search Repositories shows them.
 *
 * Started by the user, the toast's title carries the progress and the outcome, since a launcher may
 * show only the title (Tinycast's ribbon does). Launched in the background, it shows nothing: by
 * Search Repositories, which shows the progress itself, or, with `scheduled`, on the manifest interval,
 * where failures throw so that the launcher marks the command. Either way the command's subtitle tells
 * how the last run went.
 */
export async function runSyncCommand(op: SyncOp, options: { scheduled?: boolean } = {}): Promise<void> {
  const words = SYNC_WORDS[op];
  const background = environment.launchType === LaunchType.Background;
  const toast = background ? undefined : await showToast({ style: Toast.Style.Animated, title: `${words.doing}…` });

  if (isRunning(readSyncRun())) {
    if (toast) {
      toast.style = Toast.Style.Failure;
      toast.title = "Fetch All or Pull All is already running";
      toast.message = "Search Repositories shows its progress";
    }
    return;
  }

  const run: SyncRun = {
    op,
    startedAt: Date.now(),
    aliveAt: Date.now(),
    done: 0,
    ok: 0,
    skipped: 0,
    failed: [],
    running: [],
    slowSshHosts: [],
  };
  const progress = progressWriter(run, () => {
    if (toast) toast.title = progressTitle(run);
  });

  try {
    await runOnAllRepos(OPERATIONS[op], run, progress.changed);
  } catch (error) {
    run.error = errorMessage(error);
  } finally {
    run.finishedAt = Date.now();
    run.running = [];
    run.slowSshHosts = [];
    progress.stop();
  }

  await updateCommandMetadata({ subtitle: lastRunSubtitle(run) });
  if (toast) showOutcome(toast, run);
  if (options.scheduled && background && (run.error || run.failed.length > 0)) {
    const report = run.failed.map((failure) => `${failure.relativePath}: ${failure.error}`).join("\n");
    throw new Error(run.error ?? `${outcomeTitle(run)}:\n${report}`);
  }
}

async function runOnAllRepos(
  operation: (repo: Repo) => Promise<OpResult>,
  run: SyncRun,
  changed: () => void,
): Promise<void> {
  const config = getConfig();
  let index = readCachedIndex(config.root);
  if (!index) {
    changed();
    index = await rebuildIndex(config.root, config.maxDepth, config.defaultProtocol);
  }
  const repos = index.entries.filter((e): e is Repo => e.kind === "repo" && !e.error && !e.project);
  run.total = repos.length;
  changed();

  const results = await runOnRepos(repos, operation, config.networkConcurrency, {
    onStart: (repo) => {
      run.running = [...run.running, repo.relativePath];
      changed();
    },
    onResult: (result, done) => {
      run.done = done;
      run.running = run.running.filter((path) => path !== result.relativePath);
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
      changed();
    },
    onSlowSshHosts: (hosts) => {
      run.slowSshHosts = hosts;
      changed();
    },
  });

  recordSyncResults(run.op, results);
  await refreshRepoEntries(
    index,
    repos.map((r) => r.fullPath),
    config.defaultProtocol,
  );
}

/**
 * Writes the run to the cache when it changed, at most every WRITE_INTERVAL_MS, and renews its
 * heartbeat while it lasts. A long git call sends no events, and without the heartbeat the list
 * would take the run for one that ended early.
 */
function progressWriter(run: SyncRun, onChange: () => void) {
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
      onChange();
      pending ??= setTimeout(write, WRITE_INTERVAL_MS);
    },
    stop: () => {
      clearInterval(heartbeat);
      clearTimeout(pending);
      write();
    },
  };
}

export function progressTitle(run: SyncRun): string {
  const { doing } = SYNC_WORDS[run.op];
  if (run.slowSshHosts.length > 0) {
    return `${doing}: approve SSH for ${run.slowSshHosts.join(", ")} in 1Password's menu bar`;
  }
  if (run.total === undefined) return `${doing}: scanning repositories…`;
  const failed = run.failed.length > 0 ? ` · ${run.failed.length} failed` : "";
  return `${doing} ${run.done} of ${run.total}${failed}`;
}

/** The outcome in one line: what a launcher that shows only a toast's title still shows. */
export function outcomeTitle(run: SyncRun): string {
  const words = SYNC_WORDS[run.op];
  if (run.error) return `${words.title} All failed: ${run.error}`;
  const total = run.total ?? 0;
  if (run.failed.length > 0) {
    return `${words.title} failed for ${run.failed.length} of ${pluralize(total, "repository", "repositories")}`;
  }
  return `${words.done} ${total === 1 ? "1 repository" : `all ${total} repositories`}`;
}

function showOutcome(toast: Toast, run: SyncRun) {
  toast.title = outcomeTitle(run);
  toast.message = run.error ? undefined : outcomeCounts(run);
  if (run.error || run.failed.length > 0) {
    toast.style = Toast.Style.Failure;
    if (run.failed.length > 0) {
      toast.primaryAction = {
        title: "Show Failures",
        onAction: () =>
          launchCommand({ name: "search-repos", type: LaunchType.UserInitiated, context: { filter: "sync-failed" } }),
      };
      toast.secondaryAction = { title: "Copy Failures", onAction: () => Clipboard.copy(failureDetails(run)) };
    }
  } else {
    toast.style = Toast.Style.Success;
  }
}

export function outcomeCounts(run: SyncRun): string {
  const parts = [`${run.ok} ok`];
  if (run.skipped > 0) parts.push(`${run.skipped} skipped`);
  if (run.failed.length > 0) parts.push(`${run.failed.length} failed`);
  return parts.join(" · ");
}

/** Every failure with git's full output, for the clipboard. */
export function failureDetails(run: SyncRun): string {
  return run.failed.map((failure) => `${failure.relativePath}: ${failure.details ?? failure.error}`).join("\n\n");
}

function lastRunSubtitle(run: SyncRun): string {
  const when = new Date(run.startedAt).toLocaleString("en-US", { dateStyle: "short", timeStyle: "short" });
  return `Last run ${when} · ${run.error ? "failed" : outcomeCounts(run)}`;
}
