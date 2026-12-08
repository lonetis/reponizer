import { runSyncCommand } from "./lib/bulkCommand";

/** Pull All on a daily `interval` (opt-in: the command is disabled by default). */
export default async function Command() {
  await runSyncCommand("pull", { command: "pull-all-daily", scheduled: true });
}
