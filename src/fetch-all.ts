import { runSyncCommand } from "./lib/bulkCommand";

/** Fetch All: fetches every repository, in the background when Search Repositories starts it. */
export default async function Command() {
  await runSyncCommand("fetch", { command: "fetch-all" });
}
