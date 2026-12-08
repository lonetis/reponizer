import { runSyncCommand } from "./lib/bulkCommand";

/** Pull All: fast-forwards every repository, in the background when Search Repositories starts it. */
export default async function Command() {
  await runSyncCommand("pull", { command: "pull-all" });
}
