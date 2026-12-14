import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";

const target = process.env.TEST_DATABASE_URL;
assert(target, "Set TEST_DATABASE_URL to an isolated qcw_test database.");
const targetUrl = URL.parse(target);
assert(targetUrl && ["postgres:", "postgresql:"].includes(targetUrl.protocol), "Expected a PostgreSQL test URL.");
const databaseName = decodeURIComponent(targetUrl.pathname.slice(1));
assert(/^qcw_test(?:-[a-z0-9-]+)?$/.test(databaseName), "Use a dedicated qcw_test database.");
const appDatabase = process.env.DATABASE_URL ? URL.parse(process.env.DATABASE_URL) : null;
assert.notEqual(
  databaseName,
  appDatabase && decodeURIComponent(appDatabase.pathname.slice(1)),
  "The test database must be separate from the application database.",
);

process.env.DATABASE_URL = target;
process.env.QCW_DEMO = "1";
process.env.NODE_ENV = "test";

const { pool } = await import("../packages/db");
const { appOrigin } = await import("../packages/core/auth");
const { handle } = await import("../packages/core/http");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");
const { verifyControlledBackup } = await import("../scripts/verify-controlled-backup");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { seal } = await import("../packages/core/crypto");
const { collectDomainWatermarkSnapshot, countResurrectedTombstoneZombies, evaluateAndDispatchScheduledBackups } = await import("../packages/core/backup-recovery-center");
const { trackingTick } = await import("../packages/core/worker");

function sha256(v: string | Buffer) {
  return createHash("sha256").update(v).digest("hex");
}

const origin = appOrigin();

class Client {
  jar = new Map<string, string>();

  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${origin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, reqPath.split("?")[0]);
    for (const h of res.headers.getSetCookie?.() ?? []) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text.slice(0, 600)})`);
    return { status: res.status, headers: res.headers, body: data };
  }

  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", { challenge_id: start.body.challenge_id, code: start.body.demo_code });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = ${withMfa ? "now()" : "NULL"} WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
}

async function createEmailLogin(userId: string, email: string) {
  const emailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, now())`,
    [emailId, userId, email, email],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_id, email_id, provider, issuer, subject, status, linked_at)
     VALUES ($1, $2, $3, 'email_otp', 'qcwarehouse', $4, 'active', now())`,
    [randomUUID(), userId, emailId, emailId],
  );
}

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW74${userId.slice(0, 6).toUpperCase()}`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `Cust ${prefix}`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, rCode],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId, email };
}

let superAdmin1: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let noMfaSuperAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;
let primaryStorageId: string;
let sameBucketSecondaryStorageId: string;
let distinctBackupStorageId: string;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  superAdmin1 = await createStaff(["super_admin"], "sa1-236", true);
  superAdmin2 = await createStaff(["super_admin"], "sa2-236", true);
  noMfaSuperAdmin = await createStaff(["super_admin"], "sanomfa-236", false);
  financeStaff = await createStaff(["finance"], "fin-236", true);
  whAdmin = await createStaff(["warehouse_admin"], "wha-236", true);

  // Seed primary, same-bucket secondary (must be rejected!), and distinct secondary off-site backup storage instances
  primaryStorageId = randomUUID();
  sameBucketSecondaryStorageId = randomUUID();
  distinctBackupStorageId = randomUUID();
  await pool.query(`UPDATE storage_instances SET lifecycle_state = 'read_only_legacy' WHERE storage_role = 'primary'`);
  await pool.query(
    `INSERT INTO storage_instances (id, instance_key, display_name, provider_type, storage_role, visibility_scope, environment, lifecycle_state, bucket, region, endpoint_url, created_by)
     VALUES ($1, 'pri-w74', 'Primary Media Bucket', 'cloudflare_r2', 'primary', 'private_evidence', 'sandbox', 'active', 'qcw-media-primary-74', 'auto', 'https://r2-primary.example.invalid', $2),
            ($3, 'samebkt-w74', 'Same-Bucket Secondary', 'cloudflare_r2', 'independent_backup', 'private_evidence', 'sandbox', 'active', 'qcw-media-primary-74', 'auto', 'https://r2-same.example.invalid', $2),
            ($4, 'bkp-w74', 'Independent DR Copy Bucket', 'amazon_s3', 'independent_backup', 'private_evidence', 'sandbox', 'active', 'qcw-dr-offsite-74', 'ap-southeast-1', 'https://s3-backup.example.invalid', $2)`,
    [primaryStorageId, superAdmin1.userId, sameBucketSecondaryStorageId, distinctBackupStorageId],
  );
});

after(async () => {
  await pool.end();
});

let corruptBackupRunId: string;
let untrustedManifestRunId: string;
let missingMirrorBackupRunId: string;
let verifiedBackupRunId: string;
let verifiedRestoreRunId: string;
let failedBackupRunId: string;

test("T74-1 (OPS-01 / §68.2–68.3): Backup policy guard, distinct copy check, failed missing-object honesty, zero secret leakage & 55000", async () => {
  // Initial overview must report honest 'unknown', NOT fake 'verified'
  const initOv = await superAdmin1.client.fetch("/staff/admin/backups/overview");
  assert.equal(initOv.body.honest_status, "unknown");
  assert.equal(initOv.body.independent_storage_copies.distinct_backup_target_configured, false);

  // Cannot falsely mark pitr_verified=true on logical_pg_dump
  const badPitr = await superAdmin1.client.fetch(
    "/staff/admin/backups/policy",
    { db_backup_mode: "logical_pg_dump", pitr_verified: true },
    "PUT",
    422,
  );
  assert.equal(badPitr.body.error.code, "BACKUP_PITR_UNSUPPORTED_FOR_LOGICAL");

  // Cannot manually toggle pitr_verified=true even under physical_wal_pitr without PITR verification evidence
  const badWalPitr = await superAdmin1.client.fetch(
    "/staff/admin/backups/policy",
    { db_backup_mode: "physical_wal_pitr", pitr_verified: true },
    "PUT",
    422,
  );
  assert.equal(badWalPitr.body.error.code, "VALIDATION_FAILED");

  // Cannot pick primary storage instance as independent backup copy
  const sameBucket = await superAdmin1.client.fetch(
    "/staff/admin/backups/policy",
    { backup_target_instance_id: primaryStorageId },
    "PUT",
    422,
  );
  assert.equal(sameBucket.body.error.code, "BACKUP_TARGET_SAME_AS_PRIMARY");

  // Configure valid independent backup target
  const polOk = await superAdmin1.client.fetch(
    "/staff/admin/backups/policy",
    { backup_target_instance_id: distinctBackupStorageId, retention_daily_count: 30, target_rpo_seconds: 900 },
    "PUT",
    200,
  );
  assert.equal(polOk.body.policy.backup_target_instance_id, distinctBackupStorageId);

  // Override backup run target with a different instance sharing primary's bucket -> 422 BACKUP_TARGET_SAME_AS_PRIMARY
  const sameBucketRun = await superAdmin1.client.fetch(
    "/staff/admin/backups/runs",
    { trigger_kind: "manual", independent_copy_storage_instance_id: sameBucketSecondaryStorageId },
    "POST",
    422,
  );
  assert.equal(sameBucketRun.body.error.code, "BACKUP_TARGET_SAME_AS_PRIMARY");

  // Backup with missing objects MUST be persisted as 'failed', NEVER marked verified
  const failedBkp = await superAdmin1.client.fetch(
    "/staff/admin/backups/runs",
    { trigger_kind: "manual", missing_objects_count: 2 },
    "POST",
    201,
  );
  failedBackupRunId = failedBkp.body.backup_run.id;
  assert.equal(failedBkp.body.backup_run.status, "failed");
  assert.equal(failedBkp.body.backup_run.independent_copy_verified, false);

  const register = (body: unknown = {}) => superAdmin1.client.fetch("/staff/admin/backups/runs", body, "POST", 201);
  corruptBackupRunId = (await register()).body.backup_run.id;
  untrustedManifestRunId = (await register()).body.backup_run.id;
  missingMirrorBackupRunId = (await register()).body.backup_run.id;
  const okBkp = await register({ trigger_kind: "pre_release", db_dump_sha256: sha256("claimed dump"), db_dump_bytes: 900 });
  verifiedBackupRunId = okBkp.body.backup_run.id;
  assert.equal(okBkp.body.backup_run.status, "queued");
  assert.equal(okBkp.body.backup_run.independent_copy_verified, false);
  assert.equal(okBkp.body.backup_run.db_dump_sha256, null);
  assert.equal(okBkp.body.backup_run.manifest_sha256, null);

  // 55000 blocks DELETE and tampering on verified backup_runs
  await assert.rejects(
    () => pool.query(`DELETE FROM backup_runs WHERE id = $1`, [verifiedBackupRunId]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T74-2 (OPS-02 / CAP28 / F08 / AT-80 / T145): Corrupt dump rejection, isolated guard & 10-class tombstone anti-resurrection", async () => {
  const forged = await superAdmin1.client.fetch(
    `/staff/admin/backups/runs/${verifiedBackupRunId}/verify-restore`,
    { target_db_fingerprint: "qcw_dr_fake", outbound_side_effects_disabled: true, observed_dump_sha256: sha256("forged"),
      observed_manifest_sha256: sha256("fake-manifest"), restore_command_ref: "claimed invocation",
      corrupt_backup_rejected: true, isolated_zombie_counts: {} },
    "POST", 422,
  );
  assert.equal(forged.status, 422);
  const missing = await superAdmin1.client.fetch(`/staff/admin/backups/runs/${verifiedBackupRunId}/verify-restore`, {}, "POST", 409);
  assert.equal(missing.body.error.code, "BACKUP_EVIDENCE_REQUIRED");

  // Seed closed customer + zombie active session + revoked staff session + withdrawn WhatsApp contact + AI cache purge tombstone
  const closedCust = await createCustomer("tomb-closed-74");
  const revokedStaff = await createStaff(["support"], "tomb-staff-74", false);
  await pool.query(
    `INSERT INTO recovery_revocation_tombstones (id, entity_type, entity_id, reason, revoked_by)
     VALUES ($1, 'customer_account_closure', $2, 'Closed customer anti-resurrection', $3),
            ($4, 'whatsapp_consent_revocation', $2, 'Withdrawn WA consent', $3),
            ($5, 'ai_cache_purge', $6, 'Closed customer AI cache purge', $3),
            ($7, 'staff_session_revocation', $8, 'Revoked staff anti-resurrection', $3)`,
    [randomUUID(), closedCust.userId, superAdmin1.userId, randomUUID(), randomUUID(), closedCust.orgId, randomUUID(), revokedStaff.userId],
  );
  // Also insert an active session simulating pre-crash stale snapshot resurrection before replay
  await pool.query(
    `INSERT INTO sessions (id, user_id, kind, token_hash, auth_version, expires_at)
     VALUES ($1, $2, 'customer', $3, 1, now() + interval '1 day')`,
    [randomUUID(), closedCust.userId, sha256("zombie-session-token-" + randomUUID())],
  );
  await pool.query(
    `INSERT INTO customer_whatsapp_contacts (id, org_id, user_id, e164_phone_ciphertext, masked_phone, country_code, phone_hash, verification_status, consent_status)
     VALUES ($1, $2, $3, $4, '+86***0000', '+86', $5, 'verified', 'granted')
     ON CONFLICT (user_id) DO NOTHING`,
    [randomUUID(), closedCust.orgId, closedCust.userId, Buffer.from("enc"), sha256("phone-74")],
  );

  // Confirm 10-class detector catches resurrected zombies BEFORE replay
  const beforeZombies = await countResurrectedTombstoneZombies(pool);
  assert(beforeZombies.zombie_closed_users_or_sessions > 0);
  assert(beforeZombies.zombie_staff_sessions > 0);
  assert(beforeZombies.zombie_withdrawn_whatsapp > 0);

  const media = Buffer.from("independent media fixture");
  const mediaId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects(id, storage_instance_id, storage_provider_key, bucket, object_key, purpose, visibility,
         declared_mime, size_bytes, expected_sha256, verified_sha256, status, is_immutable, variant_kind, created_by)
       VALUES ($1,$2,'pri-w74','qcw-media-primary-74',$3,'report_render_candidate','private',
         'application/pdf',$4,$5,$5,'ready',true,'report_pdf',$6)`,
    [mediaId, primaryStorageId, `original/${mediaId}.pdf`, media.length, sha256(media), superAdmin1.userId],
  );

  const store = new Map<string, Buffer>();
  let legacyRequests = 0;
  const s3 = createServer((req, res) => {
    legacyRequests++;
    const data = store.get(decodeURIComponent(req.url?.split("?")[0] ?? ""));
    if (req.method !== "GET" || !req.headers.authorization || !data) return res.writeHead(404).end();
    res.writeHead(200, { "content-length": data.length, "x-amz-version-id": "verified-fixture-version" }).end(data);
  });
  s3.listen(0, "127.0.0.1");
  await once(s3, "listening");
  const address = s3.address() as { port: number };
  const localOrigin = `http://127.0.0.1:${address.port}`;
  registerTestAllowedStorageEndpointOrigin(localOrigin);
  const previousSource = process.env.SOURCE_DATABASE_URL;
  const previousAdmin = process.env.RECOVERY_ISOLATED_ADMIN_URL;
  process.env.SOURCE_DATABASE_URL = target;
  const admin = new URL(target);
  admin.pathname = "/postgres";
  process.env.RECOVERY_ISOLATED_ADMIN_URL = admin.href;
  try {
    await pool.query(
      `UPDATE storage_instances SET endpoint_url = $2, addressing_style = 'path', allow_reads = true WHERE id = $1`,
      [distinctBackupStorageId, localOrigin],
    );
    for (const [key, value] of [["access_key_id", "fixture-key"], ["secret_access_key", "fixture-secret"]]) {
      await pool.query(
        `INSERT INTO storage_instance_secrets(instance_id, secret_name, ciphertext, masked_hint) VALUES ($1,$2,$3,'fixture')`,
        [distinctBackupStorageId, key, seal(value)],
      );
    }
    const dump = execFileSync("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", target], { maxBuffer: 32 * 1024 * 1024 });
    const watermarks = await collectDomainWatermarkSnapshot(pool);
    const manifestDigests = new Map<string, string>();
    for (const runId of [corruptBackupRunId, untrustedManifestRunId, missingMirrorBackupRunId, verifiedBackupRunId]) {
      const prefix = `/qcw-dr-offsite-74/backups/${runId}`;
      const run = (await pool.query("SELECT encryption_key_version FROM backup_runs WHERE id = $1", [runId])).rows[0];
      const manifest = Buffer.from(JSON.stringify({
        format: 1, backup_run_id: runId, archived_at: new Date(Date.now() - 120000).toISOString(), git_sha: "a".repeat(40),
        dump_sha256: sha256(dump), dump_bytes: dump.length, encryption_key_version: run.encryption_key_version, watermarks,
      }));
      store.set(`${prefix}/manifest.json`, manifest);
      manifestDigests.set(runId, sha256(manifest));
      const bytes = Buffer.from(dump);
      if (runId === corruptBackupRunId) bytes[0] ^= 0xff;
      store.set(`${prefix}/database.dump`, bytes);
      if (runId === verifiedBackupRunId) store.set(`${prefix}/objects/${mediaId}`, media);
    }

    await assert.rejects(() => verifyControlledBackup(untrustedManifestRunId, sha256("different manifest")), /BACKUP_INTEGRITY_MISMATCH/);
    await assert.rejects(() => verifyControlledBackup(corruptBackupRunId, manifestDigests.get(corruptBackupRunId)), /BACKUP_INTEGRITY_MISMATCH/);
    await assert.rejects(() => verifyControlledBackup(missingMirrorBackupRunId, manifestDigests.get(missingMirrorBackupRunId)), /STORAGE_GET_FAILED/);
    for (const [id, code] of [[corruptBackupRunId, "BACKUP_INTEGRITY_MISMATCH"], [missingMirrorBackupRunId, "STORAGE_GET_FAILED"]]) {
      const bad = (await pool.query("SELECT status,error_code,independent_copy_verified FROM backup_runs WHERE id=$1", [id])).rows[0];
      assert.deepEqual(bad, { status: "failed", error_code: code, independent_copy_verified: false });
    }
    // Drop only this verifier's source session after a real COMMIT but before
    // the caller sees the acknowledgement. No catch marker or upload proof
    // should be needed to reserve the original legacy path.
    const { runDueBackup } = await import("../scripts/execute-backup-schedule");
    const { default: pg } = await import("pg");
    const originalQuery = pg.Client.prototype.query;
    const beforeIntent = legacyRequests;
    const expected = manifestDigests.get(verifiedBackupRunId)!;
    let intentOwner: InstanceType<typeof pg.Client> | undefined;
    let disconnected = false;
    try {
      pg.Client.prototype.query = function (this: InstanceType<typeof pg.Client>, ...args: unknown[]) {
        const result = Reflect.apply(originalQuery, this, args);
        if (Array.isArray(args[1]) && args[1][0] === verifiedBackupRunId && args[1][1] === "legacy_backup_verification_intent") intentOwner = this;
        if (this === intentOwner && args[0] === "COMMIT") return Promise.resolve(result).then(async () => {
          await this.end();
          disconnected = true;
          throw new Error("lost legacy intent acknowledgement");
        });
        return result;
      } as typeof originalQuery;
      await assert.rejects(verifyControlledBackup(verifiedBackupRunId.toUpperCase(), expected), /BACKUP_VERIFICATION_INTENT_UNCONFIRMED/);
    } finally {
      pg.Client.prototype.query = originalQuery;
    }
    assert(disconnected);
    const bindings = async () => (await pool.query(`SELECT after FROM audit_events WHERE actor_type='system' AND actor_id IS NULL
      AND entity_type='backup_runs' AND entity_id=$1 AND action='legacy_backup_verification_intent'`, [verifiedBackupRunId])).rows;
    const intent = [{ after: { verification_only: true, expected_manifest_sha256: expected } }];
    assert.deepEqual(await bindings(), intent);
    await assert.rejects(runDueBackup(verifiedBackupRunId), /BACKUP_RETRY_VERIFICATION_ONLY/);
    await assert.rejects(verifyControlledBackup(verifiedBackupRunId, sha256("changed expected digest")), /BACKUP_VERIFICATION_INTENT_CONFLICT/);
    assert.equal(legacyRequests, beforeIntent, "no ambiguous or conflicting intent may start object I/O");
    const untouched = (await pool.query(`SELECT status,execution_format,error_code,manifest_sha256,independent_copy_verified
      FROM backup_runs WHERE id=$1`, [verifiedBackupRunId])).rows[0];
    assert.deepEqual(untouched, { status: "queued", execution_format: null, error_code: null, manifest_sha256: null, independent_copy_verified: false });
    assert.equal((await pool.query("SELECT id FROM restore_verification_runs WHERE backup_run_id=$1", [verifiedBackupRunId])).rowCount, 0);

    // Only the existing test cluster: a random, uncreated DB makes admin.connect
    // fail before any restore starts. Do not recapture this legacy object path.
    const unavailable = new URL(admin.href);
    unavailable.pathname = "/qcw_test-unavailable-" + randomUUID();
    process.env.RECOVERY_ISOLATED_ADMIN_URL = unavailable.href;
    try {
      await assert.rejects(verifyControlledBackup(verifiedBackupRunId, manifestDigests.get(verifiedBackupRunId)), /RECOVERY_ADMIN_UNAVAILABLE/);
    } finally {
      process.env.RECOVERY_ISOLATED_ADMIN_URL = admin.href;
    }
    await assert.rejects(runDueBackup(verifiedBackupRunId), /BACKUP_RETRY_VERIFICATION_ONLY/);
    const deferred = (await pool.query("SELECT status,execution_format,error_code FROM backup_runs WHERE id=$1", [verifiedBackupRunId])).rows[0];
    assert.deepEqual(deferred, { status: "queued", execution_format: null, error_code: "BACKUP_VERIFICATION_INTERRUPTED" });
    // The actual object keys and manifest identify the canonical lowercase UUID.
    const verification = await verifyControlledBackup(verifiedBackupRunId.toUpperCase(), manifestDigests.get(verifiedBackupRunId));
    assert.equal(verification.backup_run_id, verifiedBackupRunId);
    assert.deepEqual(await bindings(), intent, "same-digest retries must not duplicate or replace the intent");
    verifiedRestoreRunId = verification.restore_verification_run_id;
  } finally {
    registerTestAllowedStorageEndpointOrigin(null);
    if (previousSource === undefined) delete process.env.SOURCE_DATABASE_URL;
    else process.env.SOURCE_DATABASE_URL = previousSource;
    if (previousAdmin === undefined) delete process.env.RECOVERY_ISOLATED_ADMIN_URL;
    else process.env.RECOVERY_ISOLATED_ADMIN_URL = previousAdmin;
    s3.close();
    await once(s3, "close");
  }

  const verOk = await superAdmin1.client.fetch(
    `/staff/admin/backups/runs/${verifiedBackupRunId}/verify-restore`, {}, "POST", 201,
  );
  assert.equal(verOk.body.restore_verification_run.id, verifiedRestoreRunId);
  assert.equal(verOk.body.restore_verification_run.status, "passed");
  const leftoverDatabase = await pool.query("SELECT datname FROM pg_database WHERE datname = $1", [verOk.body.restore_verification_run.target_db_fingerprint]);
  assert.equal(leftoverDatabase.rowCount, 0, "The isolated database must be dropped before the CLI returns");
  assert.equal(verOk.body.domain_integrity_checks.cap28_zero_resurrection, true);
  assert(verOk.body.tombstone_summary.replayed_tombstones >= 4);
  assert.deepEqual(await countResurrectedTombstoneZombies(pool), beforeZombies, "CLI replay changed the source database");
  await superAdmin1.client.fetch(`/staff/admin/backups/runs/${verifiedBackupRunId}/verify-restore`, {}, "POST", 201);
  const receipts = await pool.query("SELECT id, reconciliation FROM trusted_reviewed_recoveries WHERE restore_verification_run_id = $1", [verifiedRestoreRunId]);
  assert.equal(receipts.rowCount, 1);
  assert.equal(receipts.rows[0].reconciliation.production_verified, false);
  const current = await superAdmin1.client.fetch("/staff/admin/backups/overview");
  assert.equal(current.body.reviewed_recovery_receipts[0].id, verifiedRestoreRunId);
  assert.equal(current.body.reviewed_recovery_receipts[0].backup_run_id, verifiedBackupRunId);
  const launch = () => superAdmin1.client.fetch("/staff/admin/launch-readiness");
  assert.equal((await launch()).body.gates.recovery_drill_verified, true);
  await assert.rejects(
    () => pool.query("UPDATE backup_runs SET db_dump_sha256 = $2 WHERE id = $1", [verifiedBackupRunId, sha256("tampered")]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Assert backward status transition from restore_verified is blocked by 55000
  await assert.rejects(
    () => pool.query(`UPDATE backup_runs SET status = 'awaiting_restore_drill' WHERE id = $1`, [verifiedBackupRunId]),
    (e: { code?: string }) => e.code === "55000",
  );

  // 55000 blocks UPDATE and DELETE on completed restore_verification_runs
  await assert.rejects(
    () => pool.query(`UPDATE restore_verification_runs SET status = 'failed' WHERE id = $1`, [verifiedRestoreRunId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM restore_verification_runs WHERE id = $1`, [verifiedRestoreRunId]),
    (e: { code?: string }) => e.code === "55000",
  );

  // System health reflects verified backup restore cleanly
  const health = await superAdmin1.client.fetch("/staff/admin/system-health");
  assert.equal(health.body.checks.backup_restore.status, "operational");
  await superAdmin1.client.fetch("/staff/admin/backups/policy", { target_rpo_seconds: 60 }, "PUT", 200);
  const missed = await superAdmin1.client.fetch("/staff/admin/backups/overview");
  assert.equal(missed.body.honest_status, "degraded");
  assert.equal(missed.body.recovery_objective.meets_target, false);
  assert.equal(missed.body.reviewed_recovery_receipts.length, 0);
  assert.equal((await launch()).body.gates.recovery_drill_verified, false);
  assert.equal(missed.body.backup_runs[0].eligible_for_review, false);
  const stale = await superAdmin1.client.fetch(`/staff/admin/backups/runs/${verifiedBackupRunId}/verify-restore`, {}, "POST", 409);
  assert.equal(stale.body.error.code, "BACKUP_EVIDENCE_REQUIRED");
  const blocked = await superAdmin1.client.fetch("/staff/admin/backups/restore-approvals", {
    backup_run_id: verifiedBackupRunId, restore_verification_run_id: verifiedRestoreRunId, target_environment: "isolated-sandbox",
    maintenance_mode_confirmed: true, rollback_plan: "Restore the isolated pre-cutover snapshot", external_watermark_plan: "Check controlled watermarks",
  }, "POST", 409);
  assert.equal(blocked.body.error.code, "BACKUP_NOT_RESTORE_VERIFIED");
  assert(missed.body.recovery_objective.measured_rpo_seconds >= 120);
  const probe = await superAdmin1.client.fetch("/staff/admin/monitoring/probe", { domains: ["backup_recovery"] }, "POST", 201);
  assert.equal(probe.body.snapshots[0].error_code, "BACKUP_OBJECTIVE_MISSED");
  await superAdmin1.client.fetch("/staff/admin/backups/policy", { target_rpo_seconds: 900 }, "PUT", 200);
});

test("T74-3 (REG16 / COM22 / I18N20 / AI23 / 32-Z): 7-domain watermark reconciliation & isolated non-public 3rd locale preservation", async () => {
  // Add an isolated non-public 3rd locale (enabled=false) verifying I18N20 extensibility without exposing public 3rd language
  await pool.query(
    `INSERT INTO i18n_locales (code, bcp47, native_label, english_label, enabled, selectable, public_path_prefix, legacy_db_code, is_core)
     VALUES ('ja-JP', 'ja-JP', '日本語', 'Japanese', false, false, '/ja', 'ja-JP', false)
     ON CONFLICT (code) DO NOTHING`,
  );

  const ov = await superAdmin1.client.fetch("/staff/admin/backups/overview");
  assert.equal(ov.body.honest_status, "verified");
  const verRun = ov.body.restore_verification_runs.find((r: { id: string }) => r.id === verifiedRestoreRunId);
  assert(verRun);
  assert.equal(verRun.watermark_reconciliation.i18n_reports.enabled_locales, 2, "Public/enabled locales must remain strictly 2");
  assert(verRun.watermark_reconciliation.i18n_reports.total_locales >= 2);
  assert(typeof verRun.watermark_reconciliation.orders_coexistence.total_orders === "number");
  assert(typeof verRun.watermark_reconciliation.regions_freight.active_region_versions === "number");
  assert(typeof verRun.watermark_reconciliation.communications_privacy.open_or_resolved_tickets === "number");
  assert(typeof verRun.watermark_reconciliation.ai_usage.ai_usage_entries === "number");
});

test("T74-4 (OPS-04 / §68.4–68.5): Controlled production restore approval requires verified drill & second super_admin SoD", async () => {
  // Cannot request approval for a failed backup -> 409 BACKUP_NOT_RESTORE_VERIFIED
  const badReq = await superAdmin1.client.fetch(
    "/staff/admin/backups/restore-approvals",
    {
      backup_run_id: failedBackupRunId,
      restore_verification_run_id: verifiedRestoreRunId,
      target_environment: "production-blue",
      maintenance_mode_confirmed: true,
      rollback_plan: "Restore pre-cutover snapshot within 15 minutes",
      external_watermark_plan: "Reconcile Stripe webhooks + Kuaidi100 watermarks",
    },
    "POST",
    409,
  );
  assert.equal(badReq.body.error.code, "BACKUP_NOT_RESTORE_VERIFIED");

  // Request approval for verified backup
  const reqOk = await superAdmin1.client.fetch(
    "/staff/admin/backups/restore-approvals",
    {
      backup_run_id: verifiedBackupRunId,
      restore_verification_run_id: verifiedRestoreRunId,
      target_environment: "staging-release-candidate",
      maintenance_mode_confirmed: true,
      rollback_plan: "Switch DNS/load balancer back to blue instance using frozen pre-restore snapshot",
      external_watermark_plan: "Replay missed Stripe events via settlement cursor and verify Kuaidi100 subscription watermarks",
    },
    "POST",
    201,
  );
  const approvalId = reqOk.body.approval.id;
  assert.equal(reqOk.body.approval.status, "pending_approval");

  // Requester CANNOT self-approve (403 BACKUP_RESTORE_SOD_REQUIRED)
  const selfDec = await superAdmin1.client.fetch(
    `/staff/admin/backups/restore-approvals/${approvalId}/decide`,
    { decision: "approved_for_ops_runbook" },
    "POST",
    403,
  );
  assert.equal(selfDec.body.error.code, "BACKUP_RESTORE_SOD_REQUIRED");

  // Second super_admin with MFA approves Ops Runbook (no one-click prod overwrite)
  const approved = await superAdmin2.client.fetch(
    `/staff/admin/backups/restore-approvals/${approvalId}/decide`,
    { decision: "approved_for_ops_runbook" },
    "POST",
    200,
  );
  assert.equal(approved.body.approval.status, "approved_for_ops_runbook");
  assert.equal(approved.body.ops_runbook_steps.length, 5);

  // Overview exposes ops_runbook_steps on approved_for_ops_runbook row (PAGE-M28 display parity)
  const ovApp = await superAdmin1.client.fetch("/staff/admin/backups/overview");
  const appRow = ovApp.body.production_restore_approvals.find((a: { id: string }) => a.id === approvalId);
  assert.equal(appRow?.ops_runbook_steps?.length, 5);

  // Second approval request can be rejected by second super_admin with reason
  const req2 = await superAdmin1.client.fetch(
    "/staff/admin/backups/restore-approvals",
    {
      backup_run_id: verifiedBackupRunId,
      restore_verification_run_id: verifiedRestoreRunId,
      target_environment: "production-canary",
      maintenance_mode_confirmed: true,
      rollback_plan: "Abort cutover immediately on canary mismatch",
      external_watermark_plan: "Reconcile Stripe + Postmark watermarks prior to cutover",
    },
    "POST",
    201,
  );
  const rejRes = await superAdmin2.client.fetch(
    `/staff/admin/backups/restore-approvals/${req2.body.approval.id}/decide`,
    { decision: "rejected", reason: "Cutover window postponed pending carrier check" },
    "POST",
    200,
  );
  assert.equal(rejRes.body.approval.status, "rejected");
  assert.equal(rejRes.body.approval.rejection_reason, "Cutover window postponed pending carrier check");

  const priorToStorageChange = await superAdmin1.client.fetch("/staff/admin/backups/restore-approvals", {
    backup_run_id: verifiedBackupRunId, restore_verification_run_id: verifiedRestoreRunId,
    target_environment: "staging-canary", maintenance_mode_confirmed: true,
    rollback_plan: "Return to the independently stored pre-cutover snapshot", external_watermark_plan: "Compare provider settlement records before cutover",
  }, "POST", 201);
  await superAdmin1.client.fetch("/staff/admin/backups/policy", { target_rpo_seconds: 60 }, "PUT", 200);
  const outdated = await superAdmin2.client.fetch(
    `/staff/admin/backups/restore-approvals/${priorToStorageChange.body.approval.id}/decide`,
    { decision: "approved_for_ops_runbook" }, "POST", 409,
  );
  assert.equal(outdated.body.error.code, "BACKUP_NOT_RESTORE_VERIFIED");
  await superAdmin1.client.fetch("/staff/admin/backups/policy", { target_rpo_seconds: 900 }, "PUT", 200);
  await pool.query("UPDATE storage_instances SET allow_reads = false WHERE id = $1", [distinctBackupStorageId]);
  try {
    const blocked = await superAdmin2.client.fetch(
      `/staff/admin/backups/restore-approvals/${priorToStorageChange.body.approval.id}/decide`,
      { decision: "approved_for_ops_runbook" }, "POST", 409,
    );
    assert.equal(blocked.body.error.code, "BACKUP_NOT_RESTORE_VERIFIED");
    const health = await superAdmin1.client.fetch("/staff/admin/system-health");
    assert.equal(health.body.checks.backup_restore.status, "unknown");
  } finally {
    await pool.query("UPDATE storage_instances SET allow_reads = true WHERE id = $1", [distinctBackupStorageId]);
  }

  // 55000 blocks UPDATE or DELETE on terminal approval record
  await assert.rejects(
    () => pool.query(`UPDATE production_restore_approvals SET status = 'rejected' WHERE id = $1`, [approvalId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM production_restore_approvals WHERE id = $1`, [approvalId]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T74-5 (PAGE-M28 / RBAC / Real pg_dump+pg_restore E2E CLI): CLI drill, route parity, staffTabs & 7 bilingual errors", async () => {
  // Real pg_dump -> corrupt archive reject -> clean empty isolated DB pg_restore CLI execution!
  const rawJson = execFileSync(process.execPath, ["scripts/verify-backup-restore-e2e.mjs"], {
    env: { ...process.env, SOURCE_DATABASE_URL: target },
    encoding: "utf8",
  });
  const e2e = JSON.parse(rawJson);
  assert.equal(e2e.ok, true);
  assert.equal(e2e.outbound_side_effects_disabled, true);
  assert.equal(e2e.corrupt_backup_rejected, true);
  assert(e2e.migrations_count >= 79);
  assert.equal(e2e.zombies.closed_sessions, 0);
  assert.equal(e2e.zombies.revoked_leases, 0);
  assert(e2e.rpo_seconds >= 0 && e2e.rto_ms >= 1);

  // RBAC & MFA checks
  const cust = await createCustomer("rbac-74");
  await cust.client.fetch("/staff/admin/backups/overview", undefined, "GET", 403);
  await financeStaff.client.fetch("/staff/admin/backups/overview", undefined, "GET", 403);
  await whAdmin.client.fetch("/staff/admin/backups/overview", undefined, "GET", 403);
  const noMfaRun = await noMfaSuperAdmin.client.fetch("/staff/admin/backups/runs", { trigger_kind: "manual" }, "POST", 403);
  assert.equal(noMfaRun.body.error.code, "STAFF_REAUTH_REQUIRED");

  // PAGE-M28 /admin/backups route & preserved staffTabs parity
  const r = resolvePortalRoute("/admin/backups");
  assert.equal(r?.area, "admin");
  assert.equal(r?.view, "admin-backups");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/backups"], ["super_admin"]);
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  // 8 bilingual error codes complete
  for (const errCode of [
    "RECOVERY_OUTBOUND_SIDE_EFFECTS_FORBIDDEN",
    "BACKUP_INTEGRITY_MISMATCH",
    "BACKUP_EVIDENCE_REQUIRED",
    "BACKUP_NOT_RESTORE_VERIFIED",
    "BACKUP_RESTORE_SOD_REQUIRED",
    "BACKUP_RUN_NOT_FOUND",
    "BACKUP_TARGET_SAME_AS_PRIMARY",
    "BACKUP_PITR_UNSUPPORTED_FOR_LOGICAL",
    "TOMBSTONE_RESURRECTION_DETECTED",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});

test("T74-6 controlled schedule captures an encrypted independent dump and media, restores, deduplicates and alerts on failure", async () => {
  const { runDueBackup } = await import("../scripts/execute-backup-schedule");
  const { backupScheduleSlot } = await import("../packages/core/backup-schedule");
  assert.equal(backupScheduleSlot("0 3 * * *", "Asia/Shanghai", new Date("2026-12-01T19:00:00Z")), "2026-12-02T03:00");
  assert.equal(backupScheduleSlot("*/15 3-5 * * 1,3", "Asia/Shanghai", new Date("2026-12-01T19:31:00Z")), null);
  assert.equal(backupScheduleSlot("*/15 3-5 * * 1,3", "Asia/Shanghai", new Date("2026-12-01T19:30:00Z")), "2026-12-02T03:30");
  assert.equal(backupScheduleSlot("30 1 * * *", "America/New_York", new Date("2026-11-01T05:30:00Z")),
    backupScheduleSlot("30 1 * * *", "America/New_York", new Date("2026-11-01T06:30:00Z")));
  const policy = (input: Record<string, unknown>, status = 200) => superAdmin1.client.fetch("/staff/admin/backups/policy", input, "PUT", status);
  await policy({ schedule_cron: "0 25 * * *" }, 422);
  await policy({ timezone: "Unknown/Nowhere" }, 422);
  const store = new Map<string, Buffer>();
  const firstWriteGuards: boolean[] = [];
  const media = Buffer.from("independent media fixture");
  let corruptRead = false;
  let unavailableManifest = false;
  let archiveWrites = 0;
  const server = createServer(async (req, res) => {
    const key = decodeURIComponent(req.url?.split("?")[0] ?? "");
    if (!req.headers.authorization) return res.writeHead(403).end();
    if (req.method === "GET" && unavailableManifest && key.endsWith("/manifest.json")) return res.writeHead(503).end();
    if (req.method === "PUT" && key.startsWith("/qcw-dr-offsite-74/backups/")) {
      archiveWrites++;
      if (key.endsWith("/database.dump")) {
        const id = key.split("/")[3];
        const proof = await pool.query(
          `SELECT NOT pg_try_advisory_xact_lock(hashtextextended('backup:execute',0))
             AND NOT pg_try_advisory_xact_lock(hashtextextended($2,0))
             AND (SELECT count(DISTINCT action)=2 FROM audit_events WHERE entity_type='backup_runs' AND entity_id=$1
               AND actor_type='system' AND actor_id IS NULL AND after->>'capture_protocol'='capture-session-v1'
               AND action IN ('claim_controlled_backup','controlled_backup_upload_intent')) AS ready`,
          [id, `backup:capture:${id}`]);
        firstWriteGuards.push(proof.rows[0].ready);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      store.set(key, Buffer.concat(chunks));
      return res.writeHead(200, { etag: "stored" }).end();
    }
    const data = key.startsWith("/qcw-media-primary-74/original/") ? media : store.get(key);
    if (req.method !== "GET" || !data) return res.writeHead(404).end();
    const copy = Buffer.from(data);
    if (corruptRead && key.endsWith("/database.dump")) copy[copy.length - 1] ^= 1;
    res.writeHead(200, { "content-length": copy.length, "x-amz-version-id": "fixture-2" }).end(copy);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  registerTestAllowedStorageEndpointOrigin(endpoint);
  const admin = new URL(target!);
  admin.pathname = "/postgres";
  const overrides = {
    SOURCE_DATABASE_URL: target!, RECOVERY_ISOLATED_ADMIN_URL: admin.href,
    QCW_BACKUP_KEY_BASE64: randomBytes(32).toString("base64"), QCW_BACKUP_KEY_VERSION: "wave74-fixture",
  };
  const previous = new Map(Object.keys(overrides).map(k => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  try {
    await pool.query(`UPDATE storage_instances SET endpoint_url=$3, allow_reads=true, allow_new_writes=true, addressing_style='path'
      WHERE id IN ($1,$2)`, [primaryStorageId, distinctBackupStorageId, endpoint]);
    for (const [key, value] of [["access_key_id", "test-primary"], ["secret_access_key", "test-primary-fixture"]]) {
      await pool.query("INSERT INTO storage_instance_secrets(instance_id,secret_name,ciphertext,masked_hint) VALUES ($1,$2,$3,'fixture')",
        [primaryStorageId, key, seal(value)]);
    }
    await policy({ enabled: false, schedule_cron: "* * * * *", timezone: "Asia/Shanghai", encryption_key_version: overrides.QCW_BACKUP_KEY_VERSION });
    assert.equal((await runDueBackup()).status, "idle");
    const runnerArgs = ["--import", "tsx", "scripts/run-backup-schedule.mts"];
    assert.equal(JSON.parse(execFileSync(process.execPath, runnerArgs, { encoding: "utf8", timeout: 15_000 })).status, "idle");
    const watcher = spawn(process.execPath, [...runnerArgs, "--watch"], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(watcher, "close");
    try {
      const [line] = await once(watcher.stdout, "data", { signal: AbortSignal.timeout(15_000) });
      assert.equal(JSON.parse(line.toString()).status, "idle");
      watcher.kill("SIGTERM");
      assert.deepEqual(await closed, [0, null]);
    } finally {
      if (watcher.exitCode === null && watcher.signalCode === null) watcher.kill("SIGTERM");
    }
    assert.equal(store.size, 0);
    await policy({ enabled: true });
    const before = await countResurrectedTombstoneZombies(pool);
    const results = await Promise.all([runDueBackup(), runDueBackup()]);
    const success = results.find(r => r.status === "restore_verified");
    assert(success && success.objective?.meets_target);
    assert.equal(results.filter(r => r.status === "restore_verified").length, 1);
    assert.equal(store.size, 3);
    assert.deepEqual(firstWriteGuards, [true], "Both locks and committed intent must precede the first PUT");
    for (const bytes of store.values()) {
      assert.equal(bytes.subarray(0,7).toString(), "QCWBA01");
      assert(!bytes.includes(media) && !bytes.includes("PGDMP") && !bytes.includes("backup_run_id"));
    }
    assert.deepEqual(await countResurrectedTombstoneZombies(pool), before);
    const ov = (await superAdmin1.client.fetch("/staff/admin/backups/overview")).body;
    assert.equal(ov.honest_status, "verified");
    assert.equal(ov.backup_runs[0].id, success.backup_run_id);
    assert.equal(ov.backup_runs[0].retention_disposition, "keep_daily");
    assert(ov.backup_runs[0].keep_weekly && ov.backup_runs[0].schedule_slot);
    assert(!JSON.stringify(ov).includes(overrides.QCW_BACKUP_KEY_BASE64));
    const proof = ov.restore_verification_runs.find((r: { id: string }) => r.id === success.restore_verification_run_id);
    assert(proof.domain_integrity_checks.deployment.ready);
    assert.equal((await pool.query("SELECT datname FROM pg_database WHERE datname=$1", [proof.target_db_fingerprint])).rowCount, 0);
    await assert.rejects(pool.query("UPDATE backup_runs SET execution_format=NULL WHERE id=$1", [success.backup_run_id]),
      (e: { code?: string }) => e.code === "55000");
    // A distinct policy-local slot in the same retention day displaces
    // the first copy but may not delete its bytes or historical evidence.
    const hour = new Date().getUTCHours();
    await policy({ timezone: hour === 23 || hour === 0 ? "America/New_York" : "UTC",
      retention_daily_count: 1, retention_weekly_count: 0 });
    const second = await runDueBackup();
    assert(second.status === "restore_verified");
    const retained = (await superAdmin1.client.fetch("/staff/admin/backups/overview")).body.backup_runs;
    assert.equal(retained[0].retention_disposition, "keep_daily");
    assert.equal(retained[0].keep_weekly, false);
    assert.equal(retained[1].id, success.backup_run_id);
    assert.equal(retained[1].retention_disposition, "review_before_expiry");
    assert.equal(retained[1].status, "restore_verified");
    assert.equal(store.size, 6);
    const manual = async () => (await superAdmin1.client.fetch("/staff/admin/backups/runs", { trigger_kind: "manual" }, "POST", 201)).body.backup_run.id;
    const failed: string = await manual();
    const beforeClaim = async () => (await pool.query(
      "SELECT status, execution_format, started_at, manifest_sha256 FROM backup_runs WHERE id=$1", [failed])).rows[0];
    const initial = await beforeClaim();
    assert.equal(initial.execution_format, null);
    const verifier = await pool.connect();
    try {
      // Simulate a legacy verification already reading an unclaimed manual run.
      await verifier.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`backup:verify:${failed}`]);
      await assert.rejects(verifyControlledBackup(failed.toUpperCase(), sha256("fixture")), { code: "BACKUP_VERIFICATION_BUSY" });
      await assert.rejects(runDueBackup(failed), /BACKUP_VERIFICATION_BUSY/);
      await assert.rejects(runDueBackup(failed.toUpperCase()), /BACKUP_VERIFICATION_BUSY/);
      assert.deepEqual(await beforeClaim(), initial);
      assert.equal((await pool.query(`SELECT id FROM audit_events WHERE entity_type='backup_runs' AND entity_id=$1
        AND action IN ('claim_controlled_backup','controlled_backup_upload_intent','upload_controlled_backup')`, [failed])).rowCount, 0);
      assert.equal(store.size, 6);
      assert.deepEqual(firstWriteGuards, [true, true]);
      await verifier.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`backup:verify:${failed}`]);
    } finally {
      verifier.release(true);
    }
    corruptRead = true;
    // Claim COMMIT must release its short verifier lock before self-verification.
    await assert.rejects(() => runDueBackup(failed.toUpperCase()), /BACKUP_INTEGRITY_MISMATCH/);
    assert(store.has(`/qcw-dr-offsite-74/backups/${failed}/database.dump`));
    const after = (await superAdmin1.client.fetch("/staff/admin/backups/overview")).body;
    assert.equal(after.honest_status, "degraded");
    assert.equal(after.backup_runs[0].status, "failed");
    assert.equal(after.backup_runs[0].error_code, "BACKUP_INTEGRITY_MISMATCH");
    assert.equal(after.backup_runs[0].independent_copy_verified, false);
    assert.equal((await pool.query("SELECT id FROM monitoring_alerts WHERE dedup_key='backup_recovery:BACKUP_RUN_FAILED' AND status='open'")).rowCount, 1);
    // A missing intent acknowledgement cannot authorize even one PUT. Simulate
    // a committed write whose reply was lost, using this test's loopback only.
    const uncertain = await manual();
    const { default: pg } = await import("pg");
    const originalQuery = pg.Client.prototype.query;
    let intentClient: InstanceType<typeof pg.Client> | undefined;
    let lostAck = false;
    const writes = firstWriteGuards.length;
    try {
      pg.Client.prototype.query = function (this: InstanceType<typeof pg.Client>, ...args: unknown[]) {
        const result = Reflect.apply(originalQuery, this, args);
        if (Array.isArray(args[1]) && args[1][0] === uncertain && args[1][1] === "controlled_backup_upload_intent") intentClient = this;
        if (intentClient === this && args[0] === "COMMIT") return Promise.resolve(result).then(() => {
          lostAck = true;
          throw new Error("lost acknowledgement");
        });
        return result;
      } as typeof originalQuery;
      await assert.rejects(runDueBackup(uncertain), /BACKUP_UPLOAD_INTENT_UNCONFIRMED/);
    } finally {
      pg.Client.prototype.query = originalQuery;
    }
    assert(lostAck);
    assert.equal(firstWriteGuards.length, writes);
    assert.equal((await pool.query("SELECT status FROM backup_runs WHERE id=$1", [uncertain])).rows[0].status, "queued");
    await assert.rejects(runDueBackup(uncertain), /NOT_FOUND/);
    assert.equal((await pool.query("SELECT status FROM backup_runs WHERE id=$1", [uncertain])).rows[0].status, "queued");
    assert.equal(firstWriteGuards.length, writes);

    // The upload has committed but verification cannot authenticate its first
    // object. Preserve that same archive, never emit proof or PUT it again.
    corruptRead = false;
    const retry: string = await manual();
    unavailableManifest = true;
    await assert.rejects(runDueBackup(retry), /BACKUP_STORAGE_UNAVAILABLE/);
    unavailableManifest = false;
    const retryRow = async () => (await pool.query(`SELECT status, error_code, finished_at, independent_copy_verified, manifest_sha256
      FROM backup_runs WHERE id=$1`, [retry])).rows[0];
    const waiting = await retryRow();
    const digest = waiting.manifest_sha256;
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(waiting, { status: "queued", error_code: "BACKUP_VERIFICATION_INTERRUPTED",
      finished_at: null, independent_copy_verified: false, manifest_sha256: digest });
    const uploadedCount = archiveWrites;
    delete process.env.QCW_BACKUP_KEY_BASE64;
    await assert.rejects(verifyControlledBackup(retry, digest), /BACKUP_ENCRYPTION_KEY_REQUIRED/);
    assert.deepEqual(await retryRow(), waiting);
    process.env.QCW_BACKUP_KEY_BASE64 = randomBytes(32).toString("base64");
    await assert.rejects(verifyControlledBackup(retry, digest), /BACKUP_AUTHENTICATION_UNCONFIRMED/);
    process.env.QCW_BACKUP_KEY_BASE64 = overrides.QCW_BACKUP_KEY_BASE64;
    await assert.rejects(runDueBackup(retry), /BACKUP_RETRY_VERIFICATION_ONLY/);
    await assert.rejects(verifyControlledBackup(retry, sha256("not the recorded digest")), { code: "BACKUP_INTEGRITY_MISMATCH" });
    assert.deepEqual(await retryRow(), waiting);
    const pending = (await superAdmin1.client.fetch("/staff/admin/backups/overview")).body;
    assert.equal(pending.backup_runs[0].id, retry);
    assert.equal(pending.backup_runs[0].eligible_for_review, false);
    assert.notEqual(pending.honest_status, "verified");
    assert.equal((await pool.query("SELECT id FROM restore_verification_runs WHERE backup_run_id=$1", [retry])).rowCount, 0);
    const auditRows = await pool.query(`SELECT after FROM audit_events WHERE action='defer_independent_backup_verification'
      AND entity_type='backup_runs' AND entity_id=$1 ORDER BY id`, [retry]);
    assert.deepEqual(auditRows.rows.map(r => r.after), [
      { error_code: "BACKUP_STORAGE_UNAVAILABLE" }, { error_code: "BACKUP_ENCRYPTION_KEY_REQUIRED" },
      { error_code: "BACKUP_AUTHENTICATION_UNCONFIRMED" },
    ]);
    const proofAfterRetry = await verifyControlledBackup(retry, digest);
    assert.equal(proofAfterRetry.backup_run_id, retry);
    const verified = await retryRow();
    assert.equal(verified.status, "restore_verified");
    assert.equal(verified.error_code, null);
    assert.equal(verified.manifest_sha256, digest);
    assert.equal(verified.independent_copy_verified, true);
    assert.equal(archiveWrites, uploadedCount);

    delete process.env.QCW_BACKUP_KEY_BASE64;
    const size = store.size;
    const missingKey = await manual();
    await assert.rejects(() => runDueBackup(missingKey), /BACKUP_ENCRYPTION_KEY_REQUIRED/);
    assert.equal(store.size, size);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    registerTestAllowedStorageEndpointOrigin(null);
    server.close();
    await once(server, "close");
  }
});

test("T74-7 PAGE-M28 shows only current verified recovery evidence and does not mistake configured storage for proof", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { BackupOverviewPanel, settleBackupOverviewWrite } = await import("../app/admin-backups");
  const { RequestError } = await import("../app/ui");
  const { LocaleContext } = await import("../app/locale-context");
  const pending = { id: "current-approval", requested_by: "requester", target_environment: "safe-test-target",
    status: "pending_approval", evidence_verified: false };
  const existing = { id: "existing-runbook", requested_by: "requester", target_environment: "safe-test-target",
    status: "approved_for_ops_runbook", evidence_verified: true, ops_runbook_steps: ["candidate-recovery-verified-step"] };
  const data = { honest_status: "awaiting_restore_drill", independent_storage_copies: { distinct_backup_target_configured: true },
    production_restore_approvals: [pending, existing] };
  const render = (locale: "en-US" | "zh-CN", overrides: Partial<Parameters<typeof BackupOverviewPanel>[0]["overview"]> = {}) =>
    renderToStaticMarkup(createElement(LocaleContext.Provider, { value: { locale, saving: false, switchLocale: async () => {} } },
      createElement(BackupOverviewPanel, { overview: { data, error: "", refreshing: false, interrupted: false, denied: false,
        reload: () => {}, ...overrides } })));

  const configured = render("en-US");
  assert.match(configured, /class="tag yellow">Configured; recoverability not verified/);
  assert.match(configured, /The recovery evidence is not currently verified/);
  assert.match(configured, /Latest recoverable snapshot and targets/);
  assert.doesNotMatch(configured, /最近可恢复快照与目标|awaiting_restore_drill/);
  assert.match(render("zh-CN"), /最近可恢复快照与目标/);
  assert.doesNotMatch(configured, /Approve recovery runbook/);
  assert.match(configured, /candidate-recovery-verified-step/);

  const captured = { status: "queued", execution_format: "aes256gcm-v1", created_at: "2026-12-01T10:00:00Z" };
  const states = { data: { ...data, backup_runs: [
    { ...captured, id: "legacy", run_code: "BKP-legacy" },
    { ...captured, id: "uploaded", run_code: "BKP-uploaded", manifest_sha256: "b".repeat(64) },
    { ...captured, id: "interrupted", run_code: "BKP-interrupted", status: "failed", error_code: "BACKUP_CAPTURE_INTERRUPTED" },
    { ...captured, id: "retry", run_code: "BKP-retry", manifest_sha256: "c".repeat(64),
      error_code: "BACKUP_VERIFICATION_INTERRUPTED", error_summary: "private-driver-message" },
  ] } };
  const en = render("en-US", states);
  assert.match(en, /Claimed; archive not confirmed/);
  assert.match(en, /Do not rerun this batch/);
  assert.match(en, /Upload recorded; isolated verification pending/);
  assert.match(en, /register a new batch with MFA/);
  assert.match(en, /Retry verification with the original batch and manifest digest/);
  assert.doesNotMatch(en, /private-driver-message/);
  assert.doesNotMatch(en, />Queued<|>Running<|Current copy verified|Awaiting an isolated drill/);
  const zh = render("zh-CN", states);
  assert.match(zh, /已领取，归档未确认/);
  assert.match(zh, /已上传，待隔离验证/);
  assert.match(zh, /归档中断/);
  assert.match(zh, /多因素验证后登记新批次/);
  assert.match(zh, /隔离验证中断，尚未核验/);
  assert.match(zh, /按原批次及清单摘要重新验证/);
  assert.doesNotMatch(zh, /private-driver-message/);

  for (const override of [{ error: "403", denied: true }, { error: "interrupted", interrupted: true }, { refreshing: true }]) {
    const hidden = render("zh-CN", override);
    assert.doesNotMatch(hidden, /candidate-recovery-verified-step|safe-test-target|双人批准 Runbook|生产恢复双人审批/);
  }
  assert.match(render("en-US", { denied: true, error: "403" }), /Reload backup status/);

  const verified = render("en-US", { data: { ...data, honest_status: "verified", production_restore_approvals: [
    { ...pending, evidence_verified: true }, { ...existing, evidence_verified: false },
  ] } });
  assert.match(verified, /class="tag green">Current copy verified/);
  assert.match(verified, /Approve recovery runbook/);
  assert.doesNotMatch(verified, /candidate-recovery-verified-step/);

  const writes: string[] = [];
  const reload = () => { writes.push("reload"); };
  for (const status of [401, 403, 409, undefined]) {
    writes.length = 0;
    const result = await settleBackupOverviewWrite(async () => {
      writes.push("write rejected");
      throw new RequestError("Approval is no longer current", "BACKUP_NOT_RESTORE_VERIFIED", status);
    }, reload);
    assert.deepEqual(result, { ok: false, error: "Approval is no longer current" });
    assert.deepEqual(writes, ["write rejected", "reload"]);
  }
  writes.length = 0;
  await settleBackupOverviewWrite(async () => { throw new RequestError("Missing reason", "VALIDATION_FAILED", 422); }, reload);
  assert.deepEqual(writes, [] as string[], "Validation must not erase entered fields by reloading the overview");
  await settleBackupOverviewWrite(async () => { throw new RequestError("Backup target changed", "BACKUP_TARGET_SAME_AS_PRIMARY", 422); }, reload, false);
  assert.deepEqual(writes, ["reload"], "Registration has no target field; a rejected saved target must refresh current eligibility");
  writes.length = 0;
  assert.deepEqual(await settleBackupOverviewWrite(async () => { writes.push("write succeeded"); }, reload), { ok: true });
  assert.deepEqual(writes, ["write succeeded", "reload"]);
});

test("T74-8 controlled capture loss: recover only an unlocked pre-upload claim, never replay a batch", async () => {
  const { runDueBackup } = await import("../scripts/execute-backup-schedule");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const admin = new URL(target!);
  admin.pathname = "/postgres";
  const overrides = {
    SOURCE_DATABASE_URL: target!, RECOVERY_ISOLATED_ADMIN_URL: admin.href,
    QCW_BACKUP_KEY_BASE64: randomBytes(32).toString("base64"), QCW_BACKUP_KEY_VERSION: "wave74-interrupt",
  };
  const previous = new Map(Object.keys(overrides).map(k => [k, process.env[k]]));
  const barrier = await pool.connect();
  Object.assign(process.env, overrides);
  try {
    await superAdmin1.client.fetch("/staff/admin/backups/policy", {
      enabled: false, backup_target_instance_id: distinctBackupStorageId, db_backup_mode: "logical_pg_dump",
      encryption_key_version: overrides.QCW_BACKUP_KEY_VERSION,
    }, "PUT");
    // Even if the child escapes the barrier, this isolated fixture cannot write.
    await pool.query("UPDATE storage_instances SET allow_new_writes=false WHERE id=$1", [distinctBackupStorageId]);
    const register = async (): Promise<string> => (await superAdmin1.client.fetch("/staff/admin/backups/runs", {
      trigger_kind: "manual",
    }, "POST", 201)).body.backup_run.id;
    const state = async (id: string) => (await pool.query(
      "SELECT status, error_code, independent_copy_verified, manifest_sha256 FROM backup_runs WHERE id=$1", [id])).rows[0];
    const manual = await register(), legacy = await register(), uploaded = await register(), pending = await register();
    for (const id of [legacy, uploaded, pending]) {
      await pool.query("UPDATE backup_runs SET execution_format='aes256gcm-v1', manifest_sha256=$2 WHERE id=$1",
        [id, id === uploaded ? sha256("manifest fixture") : null]);
      await pool.query(`INSERT INTO audit_events(actor_type,action,entity_type,entity_id,after)
        VALUES ('system','claim_controlled_backup','backup_runs',$1,$2)`,
        [id, id === legacy ? { scheduled: false } : { scheduled: false, capture_protocol: "capture-session-v1" }]);
    }
    const victim = await register();
    // Stop the real CLI between claim COMMIT and provider resolution, without
    // modifying its code, calling an object store, or touching another process.
    await barrier.query("BEGIN");
    await barrier.query("LOCK TABLE storage_instances IN ACCESS EXCLUSIVE MODE");
    const runner = spawn(process.execPath, ["--import", "tsx", "scripts/run-backup-schedule.mts", "--run-id", victim], { stdio: "ignore" });
    const closed = once(runner, "close");
    try {
      const deadline = Date.now() + 15_000;
      while (!(await pool.query(`SELECT id FROM audit_events WHERE entity_type='backup_runs' AND entity_id=$1
        AND action='claim_controlled_backup' AND after->>'capture_protocol'='capture-session-v1'`, [victim])).rowCount) {
        assert(runner.exitCode === null && Date.now() < deadline, "CLI did not commit its claim");
        await sleep(25);
      }
      assert.equal((await pool.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free",
        [`backup:capture:${victim}`])).rows[0].free, false);
      assert.equal((await pool.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free",
        [`backup:verify:${victim}`])).rows[0].free, true, "claim must not retain the verifier lock across capture");
      assert.equal((await runDueBackup()).status, "busy");
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
      await closed;
      await barrier.query("ROLLBACK");
    }
    // The server may need a moment to notice the child disconnected.
    const deadline = Date.now() + 10_000;
    while (!(await barrier.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held",
      [`backup:capture:${victim}`])).rows[0].held) {
      assert(Date.now() < deadline, "CLI did not release its session lock");
      await sleep(25);
    }
    // Race the reconciler with a separate intent transaction. The locked row
    // must be skipped now and the committed intent must protect it thereafter.
    await barrier.query("BEGIN");
    await barrier.query("SELECT id FROM backup_runs WHERE id=$1 FOR UPDATE", [pending]);
    await barrier.query(`INSERT INTO audit_events(actor_type,action,entity_type,entity_id,after)
      VALUES ('system','controlled_backup_upload_intent','backup_runs',$1,$2)`, [pending, { capture_protocol: "capture-session-v1" }]);
    assert.equal((await runDueBackup()).status, "idle");
    assert.equal((await state(victim)).status, "queued", "a live capture lock must prevent recovery");
    assert.equal((await state(pending)).status, "queued");
    await barrier.query("COMMIT");
    await barrier.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`backup:capture:${victim}`]);
    await barrier.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`backup:verify:${victim}`]);
    assert.equal((await runDueBackup()).status, "idle");
    assert.equal((await state(victim)).status, "queued", "a verifier must not be interrupted");
    await barrier.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`backup:verify:${victim}`]);
    assert.equal((await runDueBackup()).status, "idle");
    assert.deepEqual(await state(victim), {
      status: "failed", error_code: "BACKUP_CAPTURE_INTERRUPTED", independent_copy_verified: false, manifest_sha256: null,
    });
    assert.equal((await runDueBackup()).status, "idle");
    await assert.rejects(runDueBackup(victim), /NOT_FOUND/);
    assert.equal((await pool.query(`SELECT action FROM audit_events WHERE entity_type='backup_runs' AND entity_id=$1
      AND action IN ('recover_interrupted_backup','controlled_backup_upload_intent','upload_controlled_backup')`, [victim])).rows
      .map(r => r.action).join(","), "recover_interrupted_backup");
    assert.equal((await pool.query("SELECT id FROM restore_verification_runs WHERE backup_run_id=$1", [victim])).rowCount, 0);
    assert.equal((await pool.query(`SELECT id FROM monitoring_probe_snapshots WHERE domain_key='backup_recovery'
      AND metrics_json->>'latest_id'=$1 AND error_code='BACKUP_RUN_FAILED'`, [victim])).rowCount, 1);
    for (const id of [legacy, uploaded, pending, manual]) assert.equal((await state(id)).status, "queued");
    assert.equal((await state(uploaded)).manifest_sha256, sha256("manifest fixture"));
    const overview = (await superAdmin1.client.fetch("/staff/admin/backups/overview")).body;
    assert.equal(overview.honest_status, "degraded");
    assert.equal(overview.backup_runs[0].id, victim);
    assert.equal(overview.backup_runs[0].eligible_for_review, false);
  } finally {
    barrier.release(true);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Batch 2 Track 2C: controlled_backup_schedule checkpoint evaluates RPO, emits honest alert without synthetic runs, dispatches executor once per slot, and resolves on fresh verified run", async () => {
  const checkpoint = (
    await pool.query<{ job_key: string; pool: string; interval_seconds: number }>(
      `SELECT job_key, pool, interval_seconds FROM scheduled_job_checkpoints WHERE job_key = 'controlled_backup_schedule'`,
    )
  ).rows[0];
  assert.deepEqual(checkpoint, {
    job_key: "controlled_backup_schedule",
    pool: "scheduler",
    interval_seconds: 60,
  });

  // Reset primary_system_backup alerts cleanly before evaluating overdue state
  await pool.query(
    `UPDATE backup_policies SET enabled = true, schedule_cron = '0 3 * * *', timezone = 'Asia/Shanghai', target_rpo_seconds = 3600 WHERE policy_key = 'primary_system_backup'`,
  );
  const runsBefore = Number(
    (await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM backup_runs`)).rows[0]!.n,
  );
  // Simulate overdue / failed state without any executor configured
  const offSlotNow = new Date("2026-12-20T05:15:00+08:00");
  const eval1 = await evaluateAndDispatchScheduledBackups(pool, { now: offSlotNow });
  assert.equal(eval1.policies_checked >= 1, true);
  assert.equal(eval1.executed_count, 0);
  assert.equal(eval1.alerts_opened_or_updated >= 1, true);
  assert.equal(
    Number((await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM backup_runs`)).rows[0]!.n),
    runsBefore,
    "Scheduled evaluator must never insert synthetic backup_runs rows",
  );
  const openAlert = (
    await pool.query<{ domain_key: string; status: string; alert_code: string; summary: string }>(
      `SELECT domain_key, status, alert_code, summary FROM monitoring_alerts WHERE dedup_key = 'backup_schedule_overdue:primary_system_backup' AND status IN ('open', 'acknowledged')`,
    )
  ).rows[0];
  assert.equal(openAlert?.domain_key, "backup_recovery");
  assert.equal(openAlert?.status, "open");

  // Matching cron slot (03:00 Asia/Shanghai) invokes executeBackup callback once per slot and resolves alert on fresh verified run
  const dueSlotNow = new Date("2026-12-20T03:00:00+08:00");
  let execCalls = 0;
  const eval2 = await evaluateAndDispatchScheduledBackups(pool, {
    now: dueSlotNow,
    executeBackup: async (policyKey, slot) => {
      execCalls += 1;
      assert.equal(policyKey, "primary_system_backup");
      assert.equal(slot, "2026-12-20T03:00");
      await pool.query(
        `INSERT INTO backup_runs (
           id, run_code, policy_key, trigger_kind, status, schedule_slot, execution_format,
           db_dump_sha256, manifest_sha256, missing_objects_count, finished_at, created_at
         ) VALUES ($1, $2, 'primary_system_backup', 'scheduled', 'restore_verified', $3, 'aes256gcm-v1', $4, $5, 0, $6, $6)`,
        [
          randomUUID(),
          `BKP-SCHED-${randomUUID().slice(0, 8)}`,
          slot,
          sha256(`sched-dump-${slot}`),
          sha256(`sched-manifest-${slot}`),
          dueSlotNow,
        ],
      );
      return { executed: true };
    },
  });
  assert.equal(execCalls, 1);
  assert.equal(eval2.executed_count, 1);
  assert.equal(eval2.alerts_resolved >= 1, true);

  const resolvedAlert = (
    await pool.query<{ status: string; resolution_source: string | null }>(
      `SELECT status, resolution_source FROM monitoring_alerts WHERE dedup_key = 'backup_schedule_overdue:primary_system_backup' ORDER BY updated_at DESC LIMIT 1`,
    )
  ).rows[0];
  assert.equal(resolvedAlert?.status, "resolved");
  assert.equal(resolvedAlert?.resolution_source, "probe_recovery");

  // Replay inside the same slot must NOT execute a duplicate backup
  const eval3 = await evaluateAndDispatchScheduledBackups(pool, {
    now: dueSlotNow,
    executeBackup: async () => {
      execCalls += 1;
      return { executed: true };
    },
  });
  assert.equal(execCalls, 1);
  assert.equal(eval3.executed_count, 0);

  // Worker scheduler tick processes controlled_backup_schedule cleanly
  await trackingTick({ workerId: "w74-sched", forceDue: true });
});
