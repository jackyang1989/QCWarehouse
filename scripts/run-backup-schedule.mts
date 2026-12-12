import { runDueBackup } from "./execute-backup-schedule";

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--run-id" || !args[1])) throw new Error("BACKUP_INVALID_ARGUMENTS");
  const result = await runDueBackup(args[1]);
  console.log(JSON.stringify(result));
  if (result.status === "restore_verified" && !result.objective?.meets_target) process.exitCode = 2;
} catch (error) {
  console.error(error instanceof Error && /^[A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "BACKUP_EXECUTION_FAILED");
  process.exitCode = 1;
}
