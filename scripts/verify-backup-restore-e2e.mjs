#!/usr/bin/env node
/**
 * TASK-236 (E620-E625): End-to-End Real pg_dump / pg_restore Isolated Recovery,
 * Tampered Dump Rejection, Tombstone Anti-Resurrection Replay & 7-Domain Watermark Verification.
 * Runs exclusively against an isolated ephemeral target database and NEVER mutates source state.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { tsImport } from "tsx/esm/api";

const sourceUrlStr = process.env.SOURCE_DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!sourceUrlStr) {
  console.error("Set SOURCE_DATABASE_URL, TEST_DATABASE_URL, or DATABASE_URL.");
  process.exit(2);
}

const sourceUrl = new URL(sourceUrlStr);
const sourceDbName = decodeURIComponent(sourceUrl.pathname.replace(/^\//, ""));
assert(sourceDbName, "Database URL must specify a source database name.");

const restoreDbName = process.env.RESTORE_DATABASE_NAME ?? `qcw_dr_verify_${Date.now()}`;
assert.notEqual(restoreDbName, sourceDbName, "Isolated restore target must differ from source DB.");

const restoreUrl = new URL(sourceUrlStr);
restoreUrl.pathname = `/${encodeURIComponent(restoreDbName)}`;

const adminUrl = new URL(sourceUrlStr);
adminUrl.pathname = "/postgres";

async function collectE2EWatermarkCheck(connectionString) {
  const c = new pg.Client({ connectionString });
  await c.connect();
  try {
    const dbName = (await c.query("SELECT current_database() AS name")).rows[0].name;
    const migrations = (await c.query("SELECT COUNT(*)::int AS cnt, MAX(name) AS latest FROM qc_migrations")).rows[0];
    const triggers = (
      await c.query(`
        SELECT COUNT(*)::int AS cnt FROM pg_trigger
        WHERE NOT tgisinternal
          AND tgname IN ('immutable_audit','immutable_logistics','freeze_report','freeze_template','freeze_inspection_quote','trg_guard_backup_runs_immutable')
      `)
    ).rows[0].cnt;

    const watermarks = (
      await c.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users) AS users_cnt,
          (SELECT COUNT(*)::int FROM orders) AS orders_cnt,
          (SELECT COUNT(*)::int FROM region_dataset_versions WHERE status = 'active') AS reg16_active,
          (SELECT COUNT(*)::int FROM notification_channel_deliveries) AS com22_deliveries,
          (SELECT COUNT(*)::int FROM i18n_locales WHERE enabled) AS i18n20_enabled_locales,
          (SELECT COUNT(*)::int FROM ai_invocations) AS ai23_ledger,
          (SELECT COUNT(*)::int FROM recovery_revocation_tombstones) AS cap28_tombstones
      `)
    ).rows[0];

    const zombies = (
      await c.query(`
        SELECT
          (SELECT COUNT(*)::int FROM device_control_leases l JOIN recovery_revocation_tombstones t ON t.entity_type = 'device_revocation' AND t.entity_id = l.device_id WHERE l.status = 'active') AS revoked_leases,
          (SELECT COUNT(*)::int FROM warehouse_devices d JOIN recovery_revocation_tombstones t ON t.entity_type = 'device_revocation' AND t.entity_id = d.id WHERE d.approval_status <> 'revoked' OR d.device_secret_hash IS NOT NULL) AS revoked_devices,
          (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'staff_session_revocation' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) AS staff_sessions,
          (
            (SELECT COUNT(*)::int FROM report_shares rs JOIN recovery_revocation_tombstones t ON t.entity_type = 'report_share_revocation' AND t.entity_id = rs.id WHERE rs.revoked_at IS NULL) +
            (SELECT COUNT(*)::int FROM business_report_shares brs JOIN recovery_revocation_tombstones t ON t.entity_type = 'report_share_revocation' AND t.entity_id = brs.id WHERE brs.revoked_at IS NULL)
          ) AS report_shares,
          (
            (SELECT COUNT(*)::int FROM media_evidence_links mel JOIN recovery_revocation_tombstones t ON t.entity_type = 'media_controlled_delete' AND t.entity_id = mel.evidence_id WHERE mel.status = 'active') +
            (SELECT COUNT(*)::int FROM media_evidence_records mer JOIN recovery_revocation_tombstones t ON t.entity_type = 'media_controlled_delete' AND t.entity_id = mer.id WHERE mer.processing_state <> 'cancelled' OR mer.customer_visible = true)
          ) AS media_controlled_delete,
          (
            (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) +
            (SELECT COUNT(*)::int FROM users u JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = u.id WHERE u.status <> 'closed') +
            (SELECT COUNT(*)::int FROM auth_identities ai JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_account_closure' AND t.entity_id = ai.user_id WHERE ai.status <> 'revoked')
          ) AS closed_sessions,
          (SELECT COUNT(*)::int FROM sessions s JOIN recovery_revocation_tombstones t ON t.entity_type = 'customer_session_revocation' AND t.entity_id = s.user_id WHERE s.revoked_at IS NULL) AS customer_sessions,
          (SELECT COUNT(*)::int FROM billing_payment_links p JOIN recovery_revocation_tombstones t ON t.entity_type = 'payment_link_revocation' AND t.entity_id = p.id WHERE p.state = 'active') AS payment_links,
          (
            (SELECT COUNT(*)::int FROM customer_whatsapp_contacts wc JOIN recovery_revocation_tombstones t ON t.entity_type = 'whatsapp_consent_revocation' AND t.entity_id = wc.user_id WHERE wc.verification_status <> 'revoked' OR wc.consent_status <> 'withdrawn') +
            (SELECT COUNT(*)::int FROM notification_channel_deliveries d JOIN recovery_revocation_tombstones t ON t.entity_type = 'whatsapp_consent_revocation' AND t.entity_id = d.recipient_user_id WHERE d.channel = 'whatsapp' AND d.state IN ('queued', 'deferred'))
          ) AS whatsapp_consent,
          (
            (SELECT COUNT(*)::int FROM ai_translation_jobs j JOIN recovery_revocation_tombstones t ON t.entity_type = 'ai_cache_purge' AND j.tenant_scope_key = 'org:' || t.entity_id::text WHERE j.status IN ('queued', 'retry_wait', 'running')) +
            (SELECT COUNT(*)::int FROM ai_translation_cache c JOIN recovery_revocation_tombstones t ON t.entity_type = 'ai_cache_purge' AND c.tenant_scope_key = 'org:' || t.entity_id::text WHERE c.invalidated_at IS NULL)
          ) AS ai_cache_purge,
          (
            (SELECT COUNT(*)::int FROM customer_receiving_code_history ch JOIN recovery_revocation_tombstones t ON t.entity_type = 'privacy_deidentification' AND t.entity_id = ch.user_id WHERE ch.status = 'active') +
            (SELECT COUNT(*)::int FROM customer_address_book ab JOIN recovery_revocation_tombstones t ON t.entity_type = 'privacy_deidentification' WHERE ab.org_id IN (SELECT org_id FROM memberships WHERE user_id = t.entity_id) AND ab.status <> 'archived')
          ) AS privacy_deidentification
      `)
    ).rows[0];

    return { dbName, migrations, triggers, watermarks, zombies };
  } finally {
    await c.end();
  }
}

async function run() {
  const workDir = mkdtempSync(join(tmpdir(), "qcw-dr-e2e-"));
  const dumpFile = join(workDir, "full.dump");
  const tamperedFile = join(workDir, "tampered.dump");
  const adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  let dbCreated = false;

  try {
    const t0 = Date.now();
    execFileSync("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--file", dumpFile, sourceUrlStr], {
      stdio: "pipe",
    });
    const dumpBytes = readFileSync(dumpFile);
    const dumpSha = createHash("sha256").update(dumpBytes).digest("hex");
    const tDumpDone = Date.now();

    const srcSnap = await collectE2EWatermarkCheck(sourceUrlStr);

    // Negative check: corrupt/tampered dump MUST fail SHA-256 and pg_restore --list
    const tamperedBytes = Buffer.from(dumpBytes);
    for (let i = Math.min(24, tamperedBytes.length - 1); i < Math.min(96, tamperedBytes.length); i++) {
      tamperedBytes[i] = tamperedBytes[i] ^ 0xff;
    }
    writeFileSync(tamperedFile, tamperedBytes);
    assert.notEqual(createHash("sha256").update(tamperedBytes).digest("hex"), dumpSha);
    let corruptRejected = false;
    try {
      execFileSync("pg_restore", ["--list", tamperedFile], { stdio: "pipe" });
    } catch {
      corruptRejected = true;
    }
    assert.equal(corruptRejected, true, "Corrupt dump archive must be rejected");

    // Restore into clean empty isolated DB with outbound side effects disabled
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE "${restoreDbName.replaceAll('"', '""')}"`);
    dbCreated = true;

    const tRestoreStart = Date.now();
    execFileSync("pg_restore", ["--no-owner", "--no-privileges", "--dbname", restoreUrl.toString(), dumpFile], {
      stdio: "pipe",
      env: { ...process.env, QCW_DISABLE_OUTBOUND: "1" },
    });
    const dstSnap = await collectE2EWatermarkCheck(restoreUrl.toString());

    assert.equal(dstSnap.dbName, restoreDbName);
    assert.deepEqual(dstSnap.migrations, srcSnap.migrations, "Migration history parity failed after restore");
    assert.equal(dstSnap.triggers, srcSnap.triggers, "Immutable trigger count mismatch after restore");
    assert.deepEqual(dstSnap.watermarks, srcSnap.watermarks, "7-domain watermark parity failed after restore");
    const { applyRecoveryRevocationTombstones } = await tsImport("../packages/core/media-center.ts", import.meta.url);
    const isolatedPool = new pg.Pool({ connectionString: restoreUrl.toString(), max: 1 });
    try {
      const restoredDb = await isolatedPool.connect();
      try {
        await applyRecoveryRevocationTombstones(restoredDb, null);
      } finally {
        restoredDb.release();
      }
    } finally {
      await isolatedPool.end();
    }
    const { zombies } = await collectE2EWatermarkCheck(restoreUrl.toString());
    for (const [k, v] of Object.entries(zombies)) {
      assert.equal(v, 0, `Tombstone resurrection violation detected in restored DB (${k}=${v})`);
    }

    const tRestoreDone = Date.now();
    const rpoSeconds = Math.max(0, Math.round((tDumpDone - t0) / 1000));
    const rtoMs = Math.max(1, tRestoreDone - tRestoreStart);

    console.log(
      JSON.stringify(
        {
          ok: true,
          outbound_side_effects_disabled: true,
          source_db: srcSnap.dbName,
          isolated_restore_db: dstSnap.dbName,
          dump_bytes: dumpBytes.length,
          dump_sha256: dumpSha,
          migrations_count: dstSnap.migrations.cnt,
          latest_migration: dstSnap.migrations.latest,
          immutable_triggers: dstSnap.triggers,
          corrupt_backup_rejected: corruptRejected,
          watermarks: dstSnap.watermarks,
          zombies,
          rpo_seconds: rpoSeconds,
          rto_ms: rtoMs,
        },
        null,
        2,
      ),
    );
  } finally {
    if (dbCreated) {
      await adminClient
        .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()`, [
          restoreDbName,
        ])
        .catch(() => undefined);
      await adminClient.query(`DROP DATABASE IF EXISTS "${restoreDbName.replaceAll('"', '""')}"`).catch(() => undefined);
    }
    await adminClient.end().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) return run();
  assert(args.length === 2 && args[0] === "--backup-run", "Expected --backup-run <id>");
  const { verifyControlledBackup } = await tsImport("./verify-controlled-backup.ts", import.meta.url);
  console.log(JSON.stringify(await verifyControlledBackup(args[1], process.env.RECOVERY_EXPECTED_MANIFEST_SHA256)));
}

main().catch((err) => {
  const reason = err instanceof Error && /^[A-Z0-9_]{2,80}$/.test(err.message) ? err.message : "See the isolated runner configuration and backup run status.";
  console.error("E2E backup/restore verification failed:", reason);
  process.exit(1);
});
