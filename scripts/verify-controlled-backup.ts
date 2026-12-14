import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "node:fs/promises";
import pg from "pg";
import { z } from "zod";
import { collectDomainWatermarkSnapshot, countResurrectedTombstoneZombies } from "../packages/core/backup-recovery-center";
import { audit, guard, one, Problem } from "../packages/core/common";
import { applyRecoveryRevocationTombstones } from "../packages/core/media-center";
import { resolveConfiguredReadProvider } from "../packages/core/storage-hub";
import { deploymentHealth } from "../packages/core/deployment-health";
import { backupEnvelope, type BackupReader } from "./backup-envelope";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const backupManifest = z.object({
  format: z.literal(1),
  backup_run_id: z.string().uuid(),
  archived_at: z.iso.datetime(),
  git_sha: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
  dump_sha256: sha256,
  dump_bytes: z.number().int().positive(),
  encryption_key_version: z.string(),
  watermarks: z.record(z.string(), z.unknown()),
}).strict();

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function inspectObject(provider: BackupReader, key: string, expectedBytes: number, filePath?: string) {
  const object = await provider.getObjectStream(key);
  const reader = object.body.getReader();
  const hash = createHash("sha256");
  let bytes = 0;
  const file = filePath ? await open(filePath, "wx", 0o600) : null;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      guard(bytes <= expectedBytes, "BACKUP_INTEGRITY_MISMATCH", "Independent copy exceeds its recorded byte count.", 422);
      hash.update(chunk.value);
      if (file) await file.writeFile(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    await file?.close();
  }
  guard(bytes === expectedBytes, "BACKUP_INTEGRITY_MISMATCH", "Independent copy differs from the recorded byte count.", 422);
  return { digest: hash.digest("hex"), versionId: object.versionId };
}

async function readManifest(provider: BackupReader, key: string, expectedSha256: string) {
  const object = await provider.getObjectStream(key);
  const reader = object.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      guard(bytes <= 1_048_576, "BACKUP_INTEGRITY_MISMATCH", "Backup manifest is too large to validate.", 422);
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const payload = Buffer.concat(chunks);
  const digest = createHash("sha256").update(payload).digest("hex");
  guard(digest === expectedSha256, "BACKUP_INTEGRITY_MISMATCH", "Independent manifest checksum does not match the recorded backup checksum.", 422);
  return { data: backupManifest.parse(JSON.parse(payload.toString("utf8"))), digest };
}

async function verifyMediaCopies(restore: pg.Client, provider: BackupReader, prefix: string) {
  const invalidLocal = await one<{ count: number }>(restore,
    `SELECT count(*)::int AS count FROM storage_objects o LEFT JOIN private_files f ON f.key = o.object_key
     WHERE o.status = 'ready' AND o.storage_provider_key = 'local_private'
       AND (f.key IS NULL OR o.verified_sha256 IS NULL OR encode(sha256(f.data),'hex') <> o.verified_sha256
            OR octet_length(f.data) <> o.size_bytes)`,
  );
  guard(invalidLocal.count === 0, "BACKUP_INTEGRITY_MISMATCH", "Restored local objects failed integrity checks.", 422);
  let cursor: string | null = null;
  let count = 0;
  for (;;) {
    const rows: { id: string; size_bytes: string; verified_sha256: string | null }[] = (await restore.query(
      `SELECT id, size_bytes::text, verified_sha256 FROM storage_objects
       WHERE status = 'ready' AND storage_provider_key <> 'local_private' AND ($1::uuid IS NULL OR id > $1)
       ORDER BY id LIMIT 100`, [cursor],
    )).rows;
    if (rows.length === 0) return count;
    for (const object of rows) {
      const size = Number(object.size_bytes);
      guard(Number.isSafeInteger(size) && size >= 0 && sha256.safeParse(object.verified_sha256).success,
        "BACKUP_INTEGRITY_MISMATCH", "A restored object lacks a verified byte count or digest.", 422);
      const observed = await inspectObject(provider, `${prefix}/objects/${object.id}`, size);
      guard(observed.digest === object.verified_sha256, "BACKUP_INTEGRITY_MISMATCH", "An independent media copy has a different digest.", 422);
      count += 1;
    }
    cursor = rows.at(-1)!.id;
  }
}

// Persist only known, non-sensitive reasons, never driver text or arbitrary
// error.code values. An interrupted check is not a failed integrity verdict.
function verificationFailure(error: unknown, authenticatedManifest: boolean) {
  if (error instanceof Problem) {
    switch (error.code) {
      case "BACKUP_INTEGRITY_MISMATCH":
      case "TOMBSTONE_RESURRECTION_DETECTED":
        return { terminal: true, code: error.code };
      case "STORAGE_GET_FAILED":
        return error.status === 404 ? { terminal: true, code: error.code }
          : { terminal: false, code: "BACKUP_STORAGE_UNAVAILABLE" };
      case "BACKUP_AUTHENTICATION_UNCONFIRMED":
        // The same envelope instance authenticated the bound manifest: a
        // subsequent dump/media tag failure is now a confirmed mismatch.
        return authenticatedManifest ? { terminal: true, code: "BACKUP_INTEGRITY_MISMATCH" }
          : { terminal: false, code: error.code };
      case "BACKUP_ENCRYPTION_KEY_REQUIRED":
      case "RECOVERY_ADMIN_UNAVAILABLE":
      case "RECOVERY_NOT_ISOLATED":
      case "BACKUP_INDEPENDENT_STORAGE_REQUIRED":
        return { terminal: false, code: error.code };
    }
  }
  return { terminal: false, code: "BACKUP_VERIFICATION_INTERRUPTED" };
}

export const legacyVerificationIntent = "legacy_backup_verification_intent";

// A legacy registration has no controlled upload receipt. Pin only the expected
// input, never a verified/observed digest. The caller holds backup:verify:<id>
// on this same session, serializing both retries and competing manual capture.
async function bindLegacyVerification(source: pg.Client, id: string, expected: string) {
  const intent = { verification_only: true, expected_manifest_sha256: expected };
  const values = [id, legacyVerificationIntent, intent];
  try {
    await source.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await source.query("SET LOCAL synchronous_commit = on");
    await one(source, `SELECT id FROM backup_runs WHERE id=$1 AND status='queued'
      AND execution_format IS NULL FOR UPDATE`, [id]);
    const prior = await source.query<{ matches: boolean }>(
      `SELECT actor_type='system' AND actor_id IS NULL AND after=$3::jsonb AS matches FROM audit_events
       WHERE entity_type='backup_runs' AND entity_id=$1 AND action=$2 LIMIT 2`, values);
    if (prior.rows.length) {
      guard(prior.rows.length === 1 && prior.rows[0].matches,
        "BACKUP_VERIFICATION_INTENT_CONFLICT", "Expected manifest differs from the original verification.", 409);
    } else {
      const marker = await one<{ matches: boolean }>(source,
        `INSERT INTO audit_events(actor_type, action, entity_type, entity_id, after)
         VALUES ('system',$2,'backup_runs',$1,$3::jsonb)
         RETURNING actor_type='system' AND actor_id IS NULL AND entity_type='backup_runs'
           AND entity_id=$1 AND action=$2 AND after=$3::jsonb AS matches`, values);
      guard(marker.matches, "BACKUP_VERIFICATION_INTENT_UNCONFIRMED", "Verification intent not confirmed.", 409);
    }
    const ack = await source.query("COMMIT");
    guard(ack.command === "COMMIT", "BACKUP_VERIFICATION_INTENT_UNCONFIRMED", "Verification intent not confirmed.", 409);
  } catch (error) {
    await source.query("ROLLBACK").catch(() => undefined);
    if (error instanceof Problem && error.code === "BACKUP_VERIFICATION_INTENT_CONFLICT") throw new Error(error.code);
    throw new Error("BACKUP_VERIFICATION_INTENT_UNCONFIRMED");
  }
}

export async function verifyControlledBackup(runId: string, expectedManifestSha256: string | undefined) {
  const id = z.string().uuid().parse(runId).toLowerCase();
  const manifestSha256 = sha256.parse(expectedManifestSha256);
  const sourceUrl = z.url().parse(process.env.SOURCE_DATABASE_URL);
  const restoreAdminUrl = z.url().parse(process.env.RECOVERY_ISOLATED_ADMIN_URL);
  const source = new pg.Client({ connectionString: sourceUrl });
  const admin = new pg.Client({ connectionString: restoreAdminUrl });
  const restoreName = `qcw_dr_verify_${randomUUID().replaceAll("-", "")}`;
  const restoreUrl = new URL(restoreAdminUrl);
  restoreUrl.pathname = `/${restoreName}`;
  const restore = new pg.Client({ connectionString: restoreUrl.href });
  const dir = mkdtempSync(join(tmpdir(), "qcw-controlled-restore-"));
  let created = false;
  let registered = false;
  let authenticatedManifest = false;
  try {
    await source.connect();
    const lock = await one<{ acquired: boolean }>(source,
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [`backup:verify:${id}`]);
    guard(lock.acquired, "BACKUP_VERIFICATION_BUSY", "The backup is already being verified.", 409);
    const run = await one<{ status: string; git_sha: string | null; independent_copy_storage_instance_id: string; encryption_key_version: string;
      execution_format: string | null; manifest_sha256: string | null }>(source,
      `SELECT status, git_sha, independent_copy_storage_instance_id, encryption_key_version, execution_format, manifest_sha256 FROM backup_runs WHERE id = $1`, [id]);
    guard(run.status === "queued", "BACKUP_NOT_QUEUED", "This backup registration is not queued for verification.", 409);
    guard(!run.execution_format || run.manifest_sha256 === manifestSha256, "BACKUP_INTEGRITY_MISMATCH", "Controlled upload is not complete or hash differs.", 409);
    if (!run.execution_format) await bindLegacyVerification(source, id, manifestSha256);
    registered = true;

    const resolved = await resolveConfiguredReadProvider(source, {
      storage_instance_id: run.independent_copy_storage_instance_id, storage_provider_key: "",
    });
    guard(resolved?.instance && resolved.instance.storage_role === "independent_backup" && resolved.instance.lifecycle_state === "active",
      "BACKUP_INDEPENDENT_STORAGE_REQUIRED", "The selected storage must be an active independent backup target.", 422);
    const storage = resolved!.instance!;
    const storageFingerprint = createHash("sha256").update(
      [storage.endpoint_url, storage.region, storage.bucket, storage.key_prefix, storage.environment].filter((value) => value != null).join("\n"),
    ).digest("hex");
    const primary = await one<{ distinct_copy: boolean }>(source,
      `SELECT EXISTS (SELECT 1 FROM storage_instances
         WHERE storage_role = 'primary' AND lifecycle_state = 'active' AND environment = $1
           AND visibility_scope = 'private_evidence') AND NOT EXISTS (SELECT 1 FROM storage_instances
         WHERE storage_role = 'primary' AND lifecycle_state = 'active' AND bucket = $2) AS distinct_copy`,
      [storage.environment, storage.bucket]);
    guard(primary.distinct_copy && storage.visibility_scope === "private_evidence",
      "BACKUP_INDEPENDENT_STORAGE_REQUIRED", "Independent backup must use separate private storage from an active primary.", 422);

    await admin.connect().catch(() => {
      throw new Problem("RECOVERY_ADMIN_UNAVAILABLE", "Isolated recovery administration is unavailable.", 503);
    });
    if (storage.environment === "live") {
      const sourceCluster = await one<{ system_identifier: string }>(source, "SELECT system_identifier::text FROM pg_control_system()");
      const restoreCluster = await one<{ system_identifier: string }>(admin, "SELECT system_identifier::text FROM pg_control_system()");
      guard(sourceCluster.system_identifier !== restoreCluster.system_identifier,
        "RECOVERY_NOT_ISOLATED", "Live backup verification requires a separate recovery PostgreSQL instance.", 409);
    }

    const prefix = [storage.key_prefix?.replace(/\/+$/, ""), "backups", id].filter(Boolean).join("/");
    const reader = run.execution_format === "aes256gcm-v1" ? backupEnvelope(run.encryption_key_version).reader(resolved.provider) : resolved.provider;
    const manifest = await readManifest(reader, `${prefix}/manifest.json`, manifestSha256);
    const data = manifest.data;
    const restoredTo = new Date(data.archived_at);
    const restoreStartedAt = new Date();
    guard(data.backup_run_id === id && (!run.git_sha || run.git_sha === data.git_sha)
      && (data.git_sha !== null || (run.execution_format === "aes256gcm-v1" && storage.environment === "sandbox"))
      && data.encryption_key_version === run.encryption_key_version && restoredTo <= restoreStartedAt,
    "BACKUP_INTEGRITY_MISMATCH", "Independent backup manifest does not match this registration.", 422);
    authenticatedManifest = run.execution_format === "aes256gcm-v1";

    const dumpPath = join(dir, "database.dump");
    const observed = await inspectObject(reader, `${prefix}/database.dump`, data.dump_bytes, dumpPath);
    guard(observed.digest === data.dump_sha256, "BACKUP_INTEGRITY_MISMATCH", "Independent dump checksum does not match the manifest.", 422);
    const badPath = join(dir, "corrupted.dump");
    const badArchive = await open(badPath, "wx", 0o600);
    try {
      await badArchive.writeFile("Intentionally invalid PostgreSQL archive");
    } finally {
      await badArchive.close();
    }
    let corruptRejected = false;
    try {
      execFileSync("pg_restore", ["--list", badPath], { stdio: "pipe", timeout: 30_000 });
    } catch (error) {
      corruptRejected = typeof (error as { status?: unknown }).status === "number"
        && (error as { status: number }).status !== 0;
    }
    guard(corruptRejected, "BACKUP_VERIFICATION_INTERRUPTED", "The runner could not prove rejection of a corrupt archive.", 422);

    await admin.query(`CREATE DATABASE "${restoreName}" TEMPLATE template0`);
    created = true;
    execFileSync("pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", restoreName, dumpPath], {
      env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, PGHOST: restoreUrl.hostname, PGPORT: restoreUrl.port || "5432",
        PGUSER: decodeURIComponent(restoreUrl.username), PGPASSWORD: decodeURIComponent(restoreUrl.password),
        PGSSLMODE: restoreUrl.searchParams.get("sslmode") ?? undefined },
      timeout: 3_600_000, stdio: "pipe",
    });
    await restore.connect();
    const actualWatermarks = await collectDomainWatermarkSnapshot(restore);
    const matches = (field: keyof typeof actualWatermarks) => stableJson(actualWatermarks[field]) === stableJson(data.watermarks[field]);
    const domainChecks = {
      reg16_regions_ok: matches("regions_freight"), com22_notifications_ok: matches("communications_privacy"),
      i18n20_locales_isolated: matches("i18n_reports"), ai23_usage_ok: matches("ai_usage"),
      coexistence_32z_ok: matches("orders_coexistence"), finance_ok: matches("finance"),
      storage_ok: matches("storage"), migration_history_ok: matches("migrations_count") && matches("latest_migration"),
      tombstone_watermark_ok: matches("tombstones"),
    };
    guard(Object.values(domainChecks).every(Boolean), "BACKUP_INTEGRITY_MISMATCH", "Restored domain watermarks differ from the independent manifest.", 422);
    const deployment = await deploymentHealth(restore);
    guard(deployment.ready, "BACKUP_INTEGRITY_MISMATCH", "Restored migration hashes or table-bound immutability triggers differ.", 422);
    const verifiedCopies = await verifyMediaCopies(restore, reader, prefix);
    const latestTombstones = (await source.query(
      "SELECT id, entity_type, entity_id, min_auth_generation, reason, revoked_at FROM recovery_revocation_tombstones",
    )).rows;
    await restore.query("BEGIN");
    await restore.query(
      `INSERT INTO recovery_revocation_tombstones(id, entity_type, entity_id, min_auth_generation, reason, revoked_at)
       SELECT id, entity_type, entity_id, min_auth_generation, reason, revoked_at FROM jsonb_to_recordset($1::jsonb)
         AS t(id uuid, entity_type text, entity_id uuid, min_auth_generation int, reason text, revoked_at timestamptz)
       ON CONFLICT DO NOTHING`, [JSON.stringify(latestTombstones)],
    );
    const replay = await applyRecoveryRevocationTombstones(restore, null);
    const zombies = await countResurrectedTombstoneZombies(restore);
    guard(Object.values(zombies).every((count) => count === 0), "TOMBSTONE_RESURRECTION_DETECTED", "Restored data contains revoked or closed records after replay.", 422);
    await restore.query("COMMIT");

    const evidenceId = randomUUID();
    const finishedAt = new Date();
    await source.query("BEGIN");
    const result = await source.query(
      `UPDATE backup_runs SET status = 'restore_verified', git_sha = $2, latest_migration = $3, migrations_count = $4,
          db_dump_uri = $5, db_dump_bytes = $6, db_dump_sha256 = $7, manifest_sha256 = $8, manifest_json = $9::jsonb,
          independent_copy_verified = true, object_manifest_count = $10, finished_at = $11,
          error_code = CASE WHEN error_code='BACKUP_VERIFICATION_INTERRUPTED' THEN NULL ELSE error_code END
       WHERE id = $1 AND status = 'queued'`,
      [id, data.git_sha, actualWatermarks.latest_migration, actualWatermarks.migrations_count, `${prefix}/database.dump`, data.dump_bytes,
        observed.digest, manifest.digest, JSON.stringify({ ...data, dump_version_id: observed.versionId, verified_media_copies: verifiedCopies,
          verified_storage_fingerprint: storageFingerprint }),
        actualWatermarks.storage.ready_objects, finishedAt]);
    guard(result.rowCount === 1, "BACKUP_NOT_QUEUED", "Backup state changed during verification.", 409);
    await source.query(
      `INSERT INTO restore_verification_runs(id, run_code, backup_run_id, environment_kind, source_db_fingerprint,
         target_db_fingerprint, outbound_side_effects_disabled, status, measured_rpo_seconds, measured_rto_ms,
         corrupt_backup_rejected, tombstone_replay_summary, watermark_reconciliation, domain_integrity_checks,
         started_at, finished_at, evidence_source)
       VALUES ($1, $2, $3, 'isolated_empty_db', current_database(), $4, true, 'passed', $5, $6, true, $7::jsonb, $8::jsonb, $9::jsonb,
         $10, $11, 'controlled_cli')`,
      [evidenceId, `RST-${evidenceId}`, id, restoreName, Math.floor((restoreStartedAt.valueOf() - restoredTo.valueOf()) / 1000),
        Math.max(1, finishedAt.valueOf() - restoreStartedAt.valueOf()), JSON.stringify(replay), JSON.stringify(actualWatermarks),
        JSON.stringify({ ...domainChecks, deployment, cap28_zero_resurrection: true, isolated_zombie_counts: zombies }), restoreStartedAt, finishedAt]);
    await audit(source, null, "verify_independent_backup", "restore_verification_runs", evidenceId, { backup_run_id: id });
    await source.query("COMMIT");
    return { backup_run_id: id, restore_verification_run_id: evidenceId };
  } catch (error) {
    if (registered) {
      await source.query("ROLLBACK").catch(() => undefined);
      const { terminal, code } = verificationFailure(error, authenticatedManifest);
      try {
        await source.query("BEGIN");
        const updated = await source.query(
          `UPDATE backup_runs SET status = CASE WHEN $2::boolean THEN 'failed' ELSE status END,
             error_code = CASE WHEN $2 THEN $3 ELSE 'BACKUP_VERIFICATION_INTERRUPTED' END,
             finished_at = CASE WHEN $2 THEN now() ELSE finished_at END
           WHERE id = $1 AND status = 'queued'`, [id, terminal, code]);
        guard(updated.rowCount === 1, "BACKUP_NOT_QUEUED", "Verification state changed.", 409);
        await audit(source, null, terminal ? "fail_independent_backup_verification" : "defer_independent_backup_verification",
          "backup_runs", id, { error_code: code });
        await source.query("COMMIT");
      } catch {
        await source.query("ROLLBACK").catch(() => undefined);
        throw new Error("BACKUP_VERIFICATION_UNRECORDED");
      }
      throw new Error(code);
    }
    throw error;
  } finally {
    try {
      await restore.end();
      if (created) await admin.query(`DROP DATABASE "${restoreName}"`);
    } finally {
      await admin.end().catch(() => undefined);
      await source.end().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
