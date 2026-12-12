import { setTimeout as sleep } from "node:timers/promises";
import { runDueBackup } from "./execute-backup-schedule";

const args = process.argv.slice(2);
const watch = args.length === 1 && args[0] === "--watch";
if (!watch && args.length && (args.length !== 2 || args[0] !== "--run-id" || !args[1])) {
  console.error("BACKUP_INVALID_ARGUMENTS");
  process.exitCode = 1;
} else {
  const stop = new AbortController();
  if (watch) {
    // Stop taking work immediately but drain the single outstanding capture.
    process.once("SIGTERM", () => stop.abort());
    process.once("SIGINT", () => stop.abort());
  }
  do {
    try {
      const result = await runDueBackup(args[1]);
      console.log(JSON.stringify(result));
      if (result.status === "restore_verified" && !result.objective?.meets_target) {
        console.error("BACKUP_OBJECTIVE_MISSED");
        if (!watch) process.exitCode = 2;
      }
    } catch (error) {
      console.error(error instanceof Error && /^[A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "BACKUP_EXECUTION_FAILED");
      if (!watch) process.exitCode = 1;
    }
    if (!watch || stop.signal.aborted) break;
    // No unbounded queue or concurrent uploads: a slow tick skips elapsed
    // minutes. Never synthesize a historical restore point for a missed slot.
    try {
      await sleep(60_000 - Date.now() % 60_000, undefined, { signal: stop.signal });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
  } while (!stop.signal.aborted);
}
