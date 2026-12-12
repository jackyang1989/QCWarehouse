import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { collectDomainWatermarkSnapshot } from "../packages/core/backup-recovery-center";
import { backupScheduleSlot } from "../packages/core/backup-schedule";
import { audit, guard, one } from "../packages/core/common";
import { deploymentHealth, recoveryObjective } from "../packages/core/deployment-health";
import { recordBackupProbe } from "../packages/core/monitoring-center";
import { resolveConfiguredReadProvider } from "../packages/core/storage-hub";
import type { DB } from "../packages/db";
import { archiveLimit, backupEnvelope, readBounded } from "./backup-envelope";
import { verifyControlledBackup } from "./verify-controlled-backup";

type Policy = {
  policy_key: string; enabled: boolean; schedule_cron: string; timezone: string; db_backup_mode: string;
  encryption_key_version: string; backup_target_instance_id: string | null; tick: Date;
};
type Registration = {
  id: string; git_sha: string | null; independent_copy_storage_instance_id: string | null; encryption_key_version: string;
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const getPolicy = (db: DB) => one<Policy>(db,
  "SELECT *, clock_timestamp() AS tick FROM backup_policies WHERE policy_key = 'primary_system_backup' FOR SHARE");

async function claimRun(db: DB, policy: Policy, requestedRunId?: string) {
  if (requestedRunId) {
    return one<Registration>(db,
      `UPDATE backup_runs SET execution_format = 'aes256gcm-v1', started_at = now()
       WHERE id = $1 AND status = 'queued' AND policy_key = $2 AND execution_format IS NULL
         AND triggered_by IS NOT NULL AND trigger_kind <> 'scheduled' RETURNING *`,
      [z.string().uuid().parse(requestedRunId), policy.policy_key]);
  }
  if (!policy.enabled) return null;
  const slot = backupScheduleSlot(policy.schedule_cron, policy.timezone, policy.tick);
  if (!slot) return null;
  const id = randomUUID();
  return (await db.query<Registration>(
    `INSERT INTO backup_runs(id, run_code, policy_key, trigger_kind, status, schedule_slot,
       independent_copy_storage_instance_id, encryption_key_version, execution_format)
     VALUES ($1, $2, $3, 'scheduled', 'queued', $4, $5, $6, 'aes256gcm-v1')
     ON CONFLICT (policy_key, schedule_slot) WHERE schedule_slot IS NOT NULL DO NOTHING RETURNING *`,
    [id, `BKP-${id}`, policy.policy_key, slot, policy.backup_target_instance_id, policy.encryption_key_version],
  )).rows[0] ?? null;
}

async function archive(db: DB, run: Registration, source: URL) {
  // Share-lock the policy through capture/upload. One exported PostgreSQL snapshot
  // binds the dump to every watermark and object locator used in the manifest.
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  const policy = await getPolicy(db);
  guard(policy.db_backup_mode === "logical_pg_dump", "BACKUP_MODE_UNSUPPORTED", "This runner does not implement physical WAL/PITR.", 422);
  guard(policy.backup_target_instance_id && policy.backup_target_instance_id === run.independent_copy_storage_instance_id &&
    policy.encryption_key_version === run.encryption_key_version,
    "BACKUP_POLICY_MISMATCH", "Run no longer matches the selected independent backup policy.", 409);
  const envelope = backupEnvelope(run.encryption_key_version);
  const target = await resolveConfiguredReadProvider(db, { storage_instance_id: policy.backup_target_instance_id, storage_provider_key: "" });
  guard(target && target.instance.lifecycle_state === "active" && target.instance.storage_role === "independent_backup"
    && target.instance.visibility_scope === "private_evidence" && target.instance.allow_new_writes,
    "BACKUP_INDEPENDENT_STORAGE_REQUIRED", "Active writable independent private storage required.", 422);
  const storage = target.instance;
  const primary = await one<{ distinct_copy: boolean }>(db,
    `SELECT EXISTS (SELECT 1 FROM storage_instances WHERE storage_role='primary' AND lifecycle_state='active'
        AND environment=$1 AND visibility_scope='private_evidence') AND NOT EXISTS
      (SELECT 1 FROM storage_instances WHERE storage_role='primary' AND lifecycle_state='active' AND bucket=$2) AS distinct_copy`,
    [storage.environment, storage.bucket]);
  guard(primary.distinct_copy, "BACKUP_TARGET_SAME_AS_PRIMARY", "Separate primary and backup storage are required.", 422);
  const candidate = execFileSync(process.execPath, ["scripts/release-candidate.mjs"], { encoding: "utf8", timeout: 30_000 }).trim() || null;
  guard((candidate || storage.environment === "sandbox") && (!run.git_sha || candidate === run.git_sha),
    "BACKUP_SOURCE_UNVERIFIED", "Source revision unavailable or changed.", 409);
  guard((await deploymentHealth(db)).ready, "BACKUP_DEPLOYMENT_MISMATCH", "Migrations or immutability triggers do not match.", 409);
  const prefix = [storage.key_prefix?.replace(/\/+$/, ""), "backups", run.id].filter(Boolean).join("/");
  async function put(name: string, bytes: Buffer) {
    const path = `${prefix}/${name}`;
    await target!.provider.putObject(path, envelope.encrypt(path, bytes), "application/octet-stream");
  }
  const snap = await one<{ token: string; archived_at: Date }>(db,
    "SELECT pg_export_snapshot() AS token, transaction_timestamp() AS archived_at");
  const watermarks = await collectDomainWatermarkSnapshot(db);
  const dump = execFileSync("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--snapshot", snap.token], {
    env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, PGHOST: source.hostname, PGPORT: source.port || "5432",
      PGDATABASE: decodeURIComponent(source.pathname.slice(1)), PGUSER: decodeURIComponent(source.username),
      PGPASSWORD: decodeURIComponent(source.password), PGSSLMODE: source.searchParams.get("sslmode") ?? undefined },
    timeout: 3_600_000, maxBuffer: archiveLimit, stdio: "pipe",
  });
  await put("database.dump", dump);
  let cursor: string | null = null;
  for (;;) {
    const rows: { id: string; object_key: string; storage_instance_id: string | null; storage_provider_key: string;
      bucket: string; size_bytes: string; verified_sha256: string | null }[] = (await db.query(
      `SELECT id, storage_instance_id, storage_provider_key, object_key, bucket, size_bytes, verified_sha256
       FROM storage_objects WHERE status = 'ready' AND storage_provider_key <> 'local_private' AND ($1::uuid IS NULL OR id > $1)
       ORDER BY id LIMIT 100`, [cursor])).rows;
    if (!rows.length) break;
    for (const row of rows) {
      const size = Number(row.size_bytes);
      guard(Number.isSafeInteger(size) && size >= 0 && size <= archiveLimit && row.verified_sha256,
        "BACKUP_OBJECT_UNVERIFIED", "A source object is oversized or lacks a digest.", 422);
      const provider = await resolveConfiguredReadProvider(db, row);
      guard(provider && provider.instance.environment === storage.environment && provider.instance.bucket === row.bucket &&
        provider.instance.bucket !== storage.bucket, "BACKUP_OBJECT_UNVERIFIED", "Source storage identity mismatch.", 422);
      const bytes = await readBounded((await provider.provider.getObjectStream(row.object_key)).body, size);
      guard(bytes.length === size && digest(bytes) === row.verified_sha256,
        "BACKUP_INTEGRITY_MISMATCH", "A source object differs from its verified digest.", 422);
      await put(`objects/${row.id}`, bytes);
    }
    cursor = rows.at(-1)!.id;
  }
  const manifest = Buffer.from(JSON.stringify({
    format: 1, backup_run_id: run.id, archived_at: snap.archived_at.toISOString(), git_sha: candidate,
    dump_sha256: digest(dump), dump_bytes: dump.length, encryption_key_version: run.encryption_key_version, watermarks,
  }));
  await put("manifest.json", manifest);
  const sha = digest(manifest);
  const registered = await db.query(
    "UPDATE backup_runs SET manifest_sha256=$2 WHERE id=$1 AND status='queued' AND execution_format='aes256gcm-v1'",
    [run.id, sha]);
  guard(registered.rowCount === 1, "BACKUP_NOT_QUEUED", "Registration changed during capture.", 409);
  await audit(db, null, "upload_controlled_backup", "backup_runs", run.id, { manifest_sha256: sha, dump_bytes: dump.length });
  await db.query("COMMIT");
  return sha;
}

// Invoke only from the controlled operations runner, never from the web process.
// A no-op tick cannot initiate a manual or pre-release backup.
export async function runDueBackup(requestedRunId?: string) {
  const source = new URL(z.url().parse(process.env.SOURCE_DATABASE_URL));
  const admin = new URL(z.url().parse(process.env.RECOVERY_ISOLATED_ADMIN_URL));
  guard([source, admin].every(u => ["postgres:", "postgresql:"].includes(u.protocol) && u.hostname && u.username)
    && admin.pathname === "/postgres" && source.pathname.length > 1 && source.pathname !== "/postgres",
    "RECOVERY_NOT_ISOLATED", "Explicit source and recovery admin connections are required.", 409);
  const pool = new pg.Pool({ connectionString: source.href, max: 1 });
  const db = await pool.connect();
  let claimed: Registration | null = null;
  try {
    const lock = await one<{ acquired: boolean }>(db, "SELECT pg_try_advisory_lock(hashtextextended('backup:execute',0)) AS acquired");
    if (!lock.acquired) return { status: "busy" as const };
    await db.query("BEGIN");
    const run = await claimRun(db, await getPolicy(db), requestedRunId);
    if (run) await audit(db, null, "claim_controlled_backup", "backup_runs", run.id, { scheduled: !requestedRunId });
    await db.query("COMMIT");
    if (!run) return { status: "idle" as const };
    claimed = run;
    const manifest = await archive(db, run, source);
    const verified = await verifyControlledBackup(run.id, manifest);
    return { status: "restore_verified" as const, ...verified, objective: await recoveryObjective(db, false) };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{2,80}$/.test(error.code)
      ? error.code : error instanceof Error && /^BACKUP_[A-Z_]+$/.test(error.message) ? error.message : "BACKUP_EXECUTION_FAILED";
    if (claimed) await db.query(
      "UPDATE backup_runs SET status='failed', error_code=$2, finished_at=now() WHERE id=$1 AND status='queued'",
      [claimed.id, code]);
    throw new Error(code);
  } finally {
    try {
      if (claimed) {
        await db.query("BEGIN");
        await recordBackupProbe(db);
        await db.query("COMMIT");
      }
    } finally {
      db.release(true);
      await pool.end();
    }
  }
}
