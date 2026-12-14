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
import { legacyVerificationIntent, verifyControlledBackup } from "./verify-controlled-backup";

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

// execution_format predates the per-run lock. Only our immutable, transactional
// claim marker proves that losing the lock before upload is an interruption.
const captureProtocol = "capture-session-v1";
const captureKey = (id: string) => `backup:capture:${id}`;
async function captureMarker(db: DB, id: string, action: "claim_controlled_backup" | "controlled_backup_upload_intent", scheduled?: boolean) {
  const marker = await one<{ written: boolean }>(db,
    `INSERT INTO audit_events(actor_type, action, entity_type, entity_id, after)
     VALUES ('system', $2, 'backup_runs', $1, $3)
     RETURNING entity_id=$1 AND entity_type='backup_runs' AND actor_type='system' AND actor_id IS NULL
       AND action=$2 AND after->>'capture_protocol'=$4 AS written`,
    [id, action, { capture_protocol: captureProtocol, scheduled }, captureProtocol]);
  guard(marker.written, "BACKUP_CAPTURE_MARKER_REQUIRED", "Missing capture marker.", 409);
}

async function reconcileInterruptedClaims(db: DB, requestedRunId?: string) {
  // Lock first, then read committed intent in a *new* statement. A writer still
  // committing is skipped, and a late writer must recheck the locked status.
  const { rows } = await db.query<{ id: string }>(
    `SELECT b.id FROM backup_runs b WHERE b.policy_key='primary_system_backup' AND b.status='queued'
       AND ($1::uuid IS NULL OR b.id=$1) AND b.execution_format='aes256gcm-v1'
       AND b.manifest_sha256 IS NULL AND b.manifest_json='{}'::jsonb AND b.db_dump_sha256 IS NULL
       AND b.db_dump_bytes IS NULL AND b.db_dump_uri IS NULL AND NOT b.independent_copy_verified
       AND b.object_manifest_count=0 AND b.missing_objects_count=0 AND b.finished_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM restore_verification_runs v WHERE v.backup_run_id=b.id)
     ORDER BY b.id FOR UPDATE OF b SKIP LOCKED`, [requestedRunId ?? null]);
  if (!rows.length) return false;
  const candidates = await db.query<{ id: string }>(
    `SELECT entity_id AS id FROM audit_events WHERE entity_type='backup_runs' AND entity_id=ANY($1::uuid[])
       AND action IN ('claim_controlled_backup','controlled_backup_upload_intent','upload_controlled_backup')
     GROUP BY entity_id HAVING count(*)=1 AND bool_and(action='claim_controlled_backup'
       AND actor_type='system' AND actor_id IS NULL AND after->>'capture_protocol'=$2)`,
    [rows.map(r => r.id), captureProtocol]);
  let recovered = false;
  for (const { id } of candidates.rows) {
    const lock = await one<{ capture: boolean; verify: boolean }>(db,
      `SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS capture,
              pg_try_advisory_xact_lock(hashtextextended($2,0)) AS verify`,
      [captureKey(id), `backup:verify:${id}`]);
    if (!lock.capture || !lock.verify) continue;
    await one(db, `UPDATE backup_runs SET status='failed', error_code='BACKUP_CAPTURE_INTERRUPTED', finished_at=now()
      WHERE id=$1 AND status='queued' AND manifest_sha256 IS NULL RETURNING id`, [id]);
    await audit(db, null, "recover_interrupted_backup", "backup_runs", id, { capture_protocol: captureProtocol });
    recovered = true;
  }
  if (recovered) await recordBackupProbe(db);
  return recovered;
}

async function commitUploadIntent(pool: pg.Pool, id: string) {
  // The exported snapshot must stay open. Only this short write uses a second
  // source session; a missing/ambiguous acknowledgement must never permit PUT.
  const gate = await pool.connect();
  try {
    await gate.query("BEGIN");
    await gate.query("SET LOCAL synchronous_commit = on");
    await one(gate, `SELECT id FROM backup_runs WHERE id=$1 AND status='queued'
      AND execution_format='aes256gcm-v1' AND manifest_sha256 IS NULL
      AND NOT pg_try_advisory_xact_lock(hashtextextended($2,0)) FOR UPDATE`, [id, captureKey(id)]);
    await captureMarker(gate, id, "controlled_backup_upload_intent");
    const ack = await gate.query("COMMIT");
    guard(ack.command === "COMMIT", "BACKUP_UPLOAD_INTENT_UNCONFIRMED", "Upload intent not confirmed.", 409);
  } catch {
    await gate.query("ROLLBACK").catch(() => undefined);
    throw new Error("BACKUP_UPLOAD_INTENT_UNCONFIRMED");
  } finally {
    gate.release(true);
  }
}

async function claimRun(db: DB, policy: Policy, requestedRunId?: string) {
  if (requestedRunId) {
    // A legacy verifier may already be reading this unclaimed registration.
    // Serialize only until claim COMMIT: afterwards the manifest guard applies.
    const verify = await one<{ acquired: boolean }>(db,
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired", [`backup:verify:${requestedRunId}`]);
    guard(verify.acquired, "BACKUP_VERIFICATION_BUSY", "The backup is already being verified.", 409);
    // A verifier can lose its source session before persisting an error. The
    // durable intent still reserves that archive for verification only.
    const pending = await one<{ error_code: string | null; bound: boolean }>(db,
      `SELECT error_code, EXISTS (SELECT 1 FROM audit_events WHERE entity_type='backup_runs'
         AND entity_id=$1 AND action=$2) AS bound
       FROM backup_runs WHERE id=$1 AND status='queued' FOR UPDATE`, [requestedRunId, legacyVerificationIntent]);
    guard(!pending.bound && pending.error_code !== "BACKUP_VERIFICATION_INTERRUPTED", "BACKUP_RETRY_VERIFICATION_ONLY",
      "Resume isolated verification of the original batch; do not overwrite its archive.", 409);
    return one<Registration>(db,
      `UPDATE backup_runs SET execution_format = 'aes256gcm-v1', started_at = now()
       WHERE id = $1 AND status = 'queued' AND policy_key = $2 AND execution_format IS NULL
         AND triggered_by IS NOT NULL AND trigger_kind <> 'scheduled' RETURNING *`,
      [requestedRunId, policy.policy_key]);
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

async function archive(db: DB, run: Registration, source: URL, pool: pg.Pool) {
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
  guard(target?.instance && target.instance.lifecycle_state === "active" && target.instance.storage_role === "independent_backup"
    && target.instance.visibility_scope === "private_evidence" && target.instance.allow_new_writes,
    "BACKUP_INDEPENDENT_STORAGE_REQUIRED", "Active writable independent private storage required.", 422);
  const storage = target!.instance!;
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
    const encrypted = envelope.encrypt(path, bytes);
    // Recheck the actual lock owner after encryption and immediately before PUT.
    const owner = await one<{ held: boolean }>(db,
      `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
        AND pid=pg_backend_pid() AND objsubid=1 AND mode='ExclusiveLock'
        AND ((classid::bigint << 32) | objid::bigint)=hashtextextended($1,0)) AS held`, [captureKey(run.id)]);
    guard(owner.held, "BACKUP_CAPTURE_LOCK_LOST", "Capture lock lost.", 409);
    await target!.provider.putObject(path, encrypted, "application/octet-stream");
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
  await commitUploadIntent(pool, run.id);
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
      guard(provider?.instance && provider.instance.environment === storage.environment && provider.instance.bucket === row.bucket &&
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
  if (requestedRunId !== undefined) requestedRunId = z.string().uuid().parse(requestedRunId).toLowerCase();
  const pool = new pg.Pool({ connectionString: source.href, max: 2 });
  const db = await pool.connect();
  let claimed: Registration | null = null;
  try {
    const lock = await one<{ acquired: boolean }>(db, "SELECT pg_try_advisory_lock(hashtextextended('backup:execute',0)) AS acquired");
    if (!lock.acquired) return { status: "busy" as const };
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const interrupted = await reconcileInterruptedClaims(db, requestedRunId);
    const recoveryAck = await db.query("COMMIT");
    guard(recoveryAck.command === "COMMIT", "BACKUP_RECOVERY_UNCONFIRMED", "Reconciliation not confirmed.", 409);
    if (interrupted && requestedRunId) throw new Error("BACKUP_CAPTURE_INTERRUPTED");
    // The read after acquiring the verifier lock must see its last commit.
    await db.query(requestedRunId ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN");
    const run = await claimRun(db, await getPolicy(db), requestedRunId);
    if (run) {
      await db.query("SET LOCAL synchronous_commit = on");
      const capture = await one<{ acquired: boolean }>(db,
        "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired", [captureKey(run.id)]);
      guard(capture.acquired, "BACKUP_CAPTURE_BUSY", "Backup capture is busy.", 409);
      await captureMarker(db, run.id, "claim_controlled_backup", !requestedRunId);
    }
    const claimedAck = await db.query("COMMIT");
    guard(claimedAck.command === "COMMIT", "BACKUP_CLAIM_UNCONFIRMED", "Claim not confirmed.", 409);
    if (!run) return { status: "idle" as const };
    claimed = run;
    const manifest = await archive(db, run, source, pool);
    const verified = await verifyControlledBackup(run.id, manifest);
    return { status: "restore_verified" as const, ...verified, objective: await recoveryObjective(db, false) };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{2,80}$/.test(error.code)
      ? error.code : error instanceof Error && /^BACKUP_[A-Z_]+$/.test(error.message) ? error.message : "BACKUP_EXECUTION_FAILED";
    // An incomplete or uncertain upload requires reconciliation, not a retry
    // or an inferred failure. A definitive integrity verdict belongs to verify.
    if (claimed && code !== "BACKUP_UPLOAD_INTENT_UNCONFIRMED") await db.query(
      `UPDATE backup_runs SET status='failed', error_code=$2, finished_at=now()
       WHERE id=$1 AND status='queued' AND manifest_sha256 IS NULL
       AND NOT EXISTS (SELECT 1 FROM audit_events WHERE entity_type='backup_runs' AND entity_id=$1
         AND action IN ('controlled_backup_upload_intent','upload_controlled_backup'))`,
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
