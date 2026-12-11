import { readFile } from "node:fs/promises";
import { pool, transaction } from "../packages/db";
import { importVerifiedTask240Shift } from "../packages/core/task240-shift-evidence";

async function main() {
  const [, , manifestPath, signaturePath] = process.argv;
  if (!manifestPath || !signaturePath || !process.env.DATABASE_URL) {
    throw new Error("Set DATABASE_URL and supply the manifest path and detached signature path.");
  }
  const [manifest, signature] = await Promise.all([readFile(manifestPath), readFile(signaturePath, "utf8")]);
  const evidence = await transaction((db) => importVerifiedTask240Shift(db, manifest, signature.trim()));
  console.log(JSON.stringify(evidence));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "TASK-240 evidence import failed.");
  process.exitCode = 1;
}).finally(() => pool.end());
