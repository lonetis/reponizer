import { useEffect, useState } from "react";
import { type ChangedFile, listChanges } from "../lib/changes";
import { trackedChanges } from "../lib/status";
import type { RepoEntry } from "../lib/types";
import { errorMessage } from "../lib/util";

export interface ChangesPreview {
  files?: ChangedFile[];
  error?: string;
}

/** Wait before listing, so scrolling through the list with the arrow keys doesn't run git for every row. */
const SETTLE_MS = 150;

/**
 * The changed and untracked files of the selected repository, for the detail panel: listed live (one
 * `git status`) while the panel shows, never stored in the index — the cache and the menu bar stay as cheap
 * as before. Listed again when the repository's status in the index changes (after an action, a rescan).
 */
export function useChangesPreview(entry: RepoEntry | undefined, enabled: boolean): ChangesPreview | undefined {
  const repo =
    enabled &&
    entry?.kind === "repo" &&
    !entry.error &&
    entry.status &&
    trackedChanges(entry.status) + entry.status.untracked > 0
      ? entry
      : undefined;
  const key = repo ? `${repo.fullPath}\n${JSON.stringify(repo.status)}` : undefined;
  const [state, setState] = useState<{ key: string; preview: ChangesPreview }>();

  useEffect(() => {
    if (!repo || !key) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      listChanges(repo.fullPath).then(
        (files) => !cancelled && setState({ key, preview: { files } }),
        (error) => !cancelled && setState({ key, preview: { error: errorMessage(error) } }),
      );
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);

  return state && state.key === key ? state.preview : undefined;
}
