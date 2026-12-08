import { useCallback, useEffect, useRef, useState } from "react";
import { readSyncFailures, readSyncRun, syncStateSnapshot, type SyncFailure, type SyncRun } from "../lib/syncState";

/** Fetch All and Pull All run in their own command, so the list polls the files they write. */
const POLL_MS = 700;

export interface SyncState {
  run?: SyncRun;
  failures: Record<string, SyncFailure>;
  /** Reads the files again at once, after the list itself changed them. */
  reload: () => void;
}

export function useSyncState(): SyncState {
  const snapshot = useRef(syncStateSnapshot());
  const [state, setState] = useState(() => ({ run: readSyncRun(), failures: readSyncFailures() }));

  const reload = useCallback(() => {
    const next = syncStateSnapshot();
    if (next === snapshot.current) return;
    snapshot.current = next;
    setState({ run: readSyncRun(), failures: readSyncFailures() });
  }, []);

  useEffect(() => {
    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, [reload]);

  return { ...state, reload };
}
