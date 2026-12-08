import { Action, ActionPanel, Clipboard, Color, Icon, List, showToast, Toast } from "@raycast/api";
import type { SyncState } from "../hooks/useSyncState";
import { failureDetails, outcomeCounts, outcomeTitle } from "../lib/bulkCommand";
import { dismissSyncRun, isInterrupted, isRunning, launchSync, SYNC_WORDS, type SyncRun } from "../lib/syncState";
import { errorMessage, relativeTime } from "../lib/util";

/** A finished run stays on top this long; its failures stay on their repositories until they succeed. */
const SHOW_FINISHED_MS = 30 * 60_000;

function isShown(run: SyncRun): boolean {
  if (run.dismissed) return false;
  return run.finishedAt === undefined || Date.now() - run.finishedAt < SHOW_FINISHED_MS;
}

/**
 * The current or last Fetch All / Pull All on top of the list: progress while it runs (in its own
 * command, so it goes on when the launcher hides), then its outcome. A slow first request to an SSH
 * host gets a row of its own, since 1Password shows its approval only in its menu bar.
 */
export function SyncProgressSection({ sync, showFailures }: { sync: SyncState; showFailures: () => void }) {
  const { run } = sync;
  if (!run || !isShown(run)) return null;
  const words = SYNC_WORDS[run.op];
  const running = isRunning(run);
  const failed = run.failed.length;

  const again = async () => {
    try {
      await launchSync(run.op);
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: `Could Not Start ${words.title} All`,
        message: errorMessage(error),
      });
    }
  };
  const dismiss = () => {
    dismissSyncRun();
    sync.reload();
  };
  const actions = (
    <ActionPanel>
      {failed > 0 && <Action title="Show Failures" icon={Icon.XMarkCircle} onAction={showFailures} />}
      {failed > 0 && (
        <Action title="Copy Failures" icon={Icon.Clipboard} onAction={() => Clipboard.copy(failureDetails(run))} />
      )}
      {!running && <Action title={`${words.title} All Again`} icon={Icon.ArrowClockwise} onAction={again} />}
      {!running && <Action title="Dismiss" icon={Icon.XMarkCircle} onAction={dismiss} />}
    </ActionPanel>
  );

  return (
    <List.Section title={`${words.title} All`}>
      <List.Item
        id="sync-run"
        icon={runIcon(run)}
        title={runTitle(run)}
        subtitle={runSubtitle(run)}
        accessories={[
          ...(failed > 0 ? [{ tag: { value: `${failed} failed`, color: Color.Red } }] : []),
          ...(run.skipped > 0 ? [{ text: `${run.skipped} skipped` }] : []),
        ]}
        actions={actions}
      />
      {running && run.slowSshHosts.length > 0 && (
        <List.Item
          id="sync-ssh-approval"
          icon={{ source: Icon.Key, tintColor: Color.Yellow }}
          title="Approve the SSH Request in 1Password"
          subtitle={`Its menu bar icon holds the request for ${run.slowSshHosts.join(", ")}; it gives up after a minute`}
          actions={actions}
        />
      )}
    </List.Section>
  );
}

function runTitle(run: SyncRun): string {
  const words = SYNC_WORDS[run.op];
  if (isRunning(run)) {
    return run.total === undefined
      ? `${words.doing}: scanning repositories…`
      : `${words.doing} ${run.done} of ${run.total}`;
  }
  if (isInterrupted(run)) return `${words.title} All stopped at ${run.done} of ${run.total ?? "?"}`;
  return outcomeTitle(run);
}

function runSubtitle(run: SyncRun): string | undefined {
  if (isRunning(run)) {
    const names = run.running.map((relativePath) => relativePath.split("/").at(-1));
    return names.length > 0 ? `Now: ${names.join(", ")}` : undefined;
  }
  if (isInterrupted(run)) return "Its command ended before it finished";
  if (run.error) return undefined;
  return `${outcomeCounts(run)} · ${relativeTime(new Date(run.finishedAt ?? run.startedAt).toISOString())}`;
}

function runIcon(run: SyncRun) {
  if (isRunning(run)) {
    const fraction = run.total ? run.done / run.total : 0;
    const steps = [Icon.CircleProgress, Icon.CircleProgress25, Icon.CircleProgress50, Icon.CircleProgress75];
    return { source: steps[Math.min(3, Math.floor(fraction * 4))], tintColor: Color.Blue };
  }
  if (isInterrupted(run)) return { source: Icon.Warning, tintColor: Color.Orange };
  if (run.error || run.failed.length > 0) return { source: Icon.XMarkCircle, tintColor: Color.Red };
  return { source: Icon.CheckCircle, tintColor: Color.Green };
}
