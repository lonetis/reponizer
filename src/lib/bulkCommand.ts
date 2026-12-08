import { Clipboard, environment, launchCommand, LaunchType, showToast, Toast } from "@raycast/api";
import { isInterrupted, isRunning, launchSync, readSyncRun, SYNC_WORDS, SyncOp, SyncRun } from "./syncState";
import { runSegment } from "./syncRunner";
import { errorMessage, pluralize } from "./util";

/**
 * The three sync commands. The run itself always happens in background launches (`syncRunner`), which
 * no other command or hidden window can end; a command the user started launches it and follows it
 * (`followRun`). Search Repositories launches it directly and shows the progress itself.
 */
export async function runSyncCommand(op: SyncOp, options: { command: string; scheduled?: boolean }): Promise<void> {
  if (environment.launchType === LaunchType.Background) {
    await runSegment(op, options);
  } else {
    await followRun(op);
  }
}

/** How often the following command reads the run, and how long a launched run may take to appear. */
const FOLLOW_INTERVAL_MS = 500;
const START_TIMEOUT_MS = 10_000;

/**
 * Starts the run in the background, unless the same operation already runs, and mirrors its progress and
 * outcome in a toast's title, since a launcher may show only the title (Tinycast's ribbon does).
 */
async function followRun(op: SyncOp): Promise<void> {
  const words = SYNC_WORDS[op];
  const toast = await showToast({ style: Toast.Style.Animated, title: `${words.doing}…` });
  let run = readSyncRun();
  if (run && isRunning(run) && run.op !== op) {
    toast.style = Toast.Style.Failure;
    toast.title = `${SYNC_WORDS[run.op].title} All is running: Search Repositories shows its progress`;
    return;
  }

  if (!isRunning(run)) {
    const launchedAt = Date.now();
    try {
      await launchSync(op);
    } catch (error) {
      toast.style = Toast.Style.Failure;
      toast.title = `Could not start ${words.title} All: ${errorMessage(error)}`;
      return;
    }
    run = undefined;
    while (!run && Date.now() - launchedAt < START_TIMEOUT_MS) {
      await sleep(FOLLOW_INTERVAL_MS);
      const latest = readSyncRun();
      if (latest && latest.startedAt >= launchedAt) run = latest;
    }
    if (!run) {
      toast.style = Toast.Style.Failure;
      toast.title = `${words.title} All didn't start`;
      return;
    }
  }

  while (run && isRunning(run)) {
    toast.title = progressTitle(run);
    await sleep(FOLLOW_INTERVAL_MS);
    run = readSyncRun();
  }
  if (!run || isInterrupted(run)) {
    toast.style = Toast.Style.Failure;
    toast.title = `${words.title} All stopped at ${run?.done ?? 0} of ${run?.total ?? "?"}`;
    return;
  }
  showOutcome(toast, run);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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
