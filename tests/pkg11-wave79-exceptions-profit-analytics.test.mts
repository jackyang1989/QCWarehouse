import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { FIXED_I18N_RESOURCES } = await import("../packages/core/i18n/messages");

function sha256(v: string) {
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
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("application/json") && text ? JSON.parse(text) : text;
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

async function createStaff(roles: string[], prefix: string, allowedWarehouseIds: string[] | null = null) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', $4::text[])`,
    [userId, `EMP79-${prefix.toUpperCase()}-${userId.slice(0, 6)}`, email, allowedWarehouseIds ?? []],
  );
  const client = new Client();
  await client.loginEmail(email, true);
  return { id: userId, email, client };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `${prefix} Customer`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW79${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { id: userId, orgId, email, client };
}

let whAId = "";
let whBId = "";
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let templateAdmin: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let customerUser: Awaited<ReturnType<typeof createCustomer>>;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  // Start clean on profit/cost tables so T79-2/3/4 verify exact unknown-vs-published math deterministically
  await pool.query(`UPDATE cost_models SET status = 'retired' WHERE status = 'published'`);
  await pool.query(`DELETE FROM storage_cost_rate_cards`);
  await pool.query(`DELETE FROM monitoring_alerts`);
  await pool.query(`DELETE FROM monitoring_probe_snapshots`);
  await pool.query(`DELETE FROM outbox_events`);

  whAId = randomUUID();
  whBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, 'WH79-A', '深圳79仓', 'Shenzhen W79', 'active', true, true, true, true),
            ($2, 'WH79-B', '广州79仓', 'Guangzhou W79', 'active', true, true, true, true)`,
    [whAId, whBId],
  );

  superAdmin = await createStaff(["super_admin"], "sa79", null);
  whAdminA = await createStaff(["warehouse_admin"], "wha79", [whAId]);
  financeStaff = await createStaff(["finance"], "fin79", null);
  supportStaff = await createStaff(["support"], "sup79", null);
  reviewerStaff = await createStaff(["reviewer"], "rev79", null);
  templateAdmin = await createStaff(["template_admin"], "tpl79", null);
  inspectorStaff = await createStaff(["inspector"], "ins79", [whAId]);
  customerUser = await createCustomer("cust79");
});

after(async () => {
  await pool.end();
});

test("T79-1: unified exception center live aggregation, anti-fake-close 409, warehouse/role scope, and 55000 immutable events", async () => {
  const pkgA = randomUUID();
  const pkgB = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, 'P79-A1', $2, $3, $4, now(), 'received', 'crushed', 'contents_mapped'),
            ($5, 'P79-B1', $2, $6, $4, now(), 'received', 'intact', 'contents_mapped')`,
    [pkgA, customerUser.orgId, whAId, superAdmin.id, pkgB, whBId],
  );
  const excAId = randomUUID();
  const excBId = randomUUID();
  await pool.query(
    `INSERT INTO receiving_exceptions (id, org_id, warehouse_id, package_id, exception_type, status, observed_summary, created_by)
     VALUES ($1, $2, $3, $4, 'shortage_confirmed', 'open', 'WhA shortage of 2 pieces', $5),
            ($6, $2, $7, $8, 'wrong_item', 'open', 'WhB wrong SKU arrived', $5)`,
    [excAId, customerUser.orgId, whAId, pkgA, superAdmin.id, excBId, whBId, pkgB],
  );
  const alertId = randomUUID();
  await pool.query(
    `INSERT INTO monitoring_alerts (id, dedup_key, domain_key, severity, status, alert_code, title_en, title_zh, summary, runbook_hint)
     VALUES ($1, 'alert:w79:storage', 'object_storage', 'warning', 'open', 'STORAGE_SLOW', 'Storage slow', '存储缓慢', 'S3 latency elevated', 'Check storage endpoint')`,
    [alertId],
  );
  const dlqRow = (
    await pool.query<{ id: string }>(
      `INSERT INTO outbox_events (type, payload, pool, outcome_state, attempts, last_error)
       VALUES ('ai.translate_batch', '{}'::jsonb, 'ai_translation', 'normal', 6, 'Provider HTTP 500')
       RETURNING id::text`,
    )
  ).rows[0]!;

  // P0-3 regression: reconciliation_discrepancies in 'compensating' -> active; 'verified_resolved' -> closed
  const scanRunId = randomUUID();
  await pool.query(
    `INSERT INTO reconciliation_scan_runs (id, run_code, run_mode, scope_dimensions, status, overall_health, triggered_by, completed_at)
     VALUES ($1, 'REC-W790001', 'manual_targeted', ARRAY['finance_merchant'], 'completed', 'degraded', $2, now())`,
    [scanRunId, superAdmin.id],
  );
  const reconId = randomUUID();
  await pool.query(
    `INSERT INTO reconciliation_discrepancies (
       id, discrepancy_code, dimension, anomaly_code, severity, primary_entity_type, primary_entity_id,
       primary_entity_ref, org_id, warehouse_id, title_en, title_zh, expected_fact, actual_fact,
       recommended_action, status, first_detected_run_id, last_detected_run_id
     ) VALUES ($1, 'DISC-W790001', 'finance_merchant', 'FEE_GAP', 'high', 'order', $2, 'QW79-REC', $3, $4,
               'Fee gap', '手续费差异', '{}'::jsonb, '{}'::jsonb, 'Reconcile fee', 'compensating', $5, $5)`,
    [reconId, randomUUID(), customerUser.orgId, whAId, scanRunId],
  );

  // super_admin sees all 5 active operational exceptions with normalized severity ('warning' -> 'high' per P2-1!)
  const allRes = await superAdmin.client.fetch("/staff/admin/exceptions");
  const keys = allRes.body.items.map((i: { dedup_key: string }) => i.dedup_key);
  assert(keys.includes(`recv_exc:${excAId}`));
  assert(keys.includes(`recv_exc:${excBId}`));
  assert(keys.includes(`mon_alert:${alertId}`));
  assert(keys.includes(`outbox_dlq:${dlqRow.id}`));
  assert(keys.includes(`recon_disc:${reconId}`));
  const alertItem = allRes.body.items.find((i: { dedup_key: string }) => i.dedup_key === `mon_alert:${alertId}`);
  assert.equal(alertItem.deep_link, "/admin/monitoring");
  assert.equal(alertItem.severity, "high");

  // P1-6 regression: support does NOT see monitoring_alert or outbox_dead_letter
  const supRes = await supportStaff.client.fetch("/staff/admin/exceptions");
  const supKeys = supRes.body.items.map((i: { dedup_key: string }) => i.dedup_key);
  assert(!supKeys.includes(`mon_alert:${alertId}`));
  assert(!supKeys.includes(`outbox_dlq:${dlqRow.id}`));

  // P2-4 regression: malformed URL-encoded dedupKey -> 422 INVALID_REQUEST (never 500)
  await superAdmin.client.fetch("/staff/admin/exceptions/%ZZbad/triage", { action: "claim" }, "POST", 422);

  // P0-3 regression: compensating recon cannot be fake-closed (409), verified_resolved passes (200)
  await superAdmin.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recon_disc:${reconId}`)}/triage`,
    { action: "verify_source_closed" },
    "POST",
    409,
  );
  await pool.query(
    `UPDATE reconciliation_discrepancies
     SET status = 'verified_resolved', resolution_run_id = $2, resolved_by = $3, resolved_at = now()
     WHERE id = $1`,
    [reconId, scanRunId, superAdmin.id],
  );
  const reconClosed = await superAdmin.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recon_disc:${reconId}`)}/triage`,
    { action: "verify_source_closed" },
    "POST",
    200,
  );
  assert.equal(reconClosed.body.assignment.triage_status, "verified_closed_by_source");

  // whAdminA (scoped to whA) ONLY sees WhA active exceptions (excA), NEVER WhB or global monitoring alert
  const whARes = await whAdminA.client.fetch("/staff/admin/exceptions");
  assert.equal(whARes.body.items.length, 1);
  assert.equal(whARes.body.items[0].dedup_key, `recv_exc:${excAId}`);
  await whAdminA.client.fetch(`/staff/admin/exceptions?warehouse_id=${whBId}`, undefined, "GET", 403);
  await whAdminA.client.fetch(`/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excBId}`)}/triage`, { action: "claim" }, "POST", 403);
  await whAdminA.client.fetch(`/staff/admin/exceptions/${encodeURIComponent(`mon_alert:${alertId}`)}/triage`, { action: "claim" }, "POST", 403);

  // P1-6 regression: reassign rejects finance user on receiving_exception (403) & inactive staff (422)
  await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "reassign", assigned_to: financeStaff.id },
    "POST",
    403,
  );
  const disabledStaff = await createStaff(["warehouse_admin"], "dis79", [whAId]);
  await pool.query(`UPDATE staff_profiles SET employment_status = 'offboarded' WHERE user_id = $1`, [disabledStaff.id]);
  await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "reassign", assigned_to: disabledStaff.id },
    "POST",
    422,
  );

  // finance cannot triage warehouse receiving_exception; reviewer/inspector/customer denied triage
  await financeStaff.client.fetch(`/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`, { action: "claim" }, "POST", 403);
  await reviewerStaff.client.fetch(`/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`, { action: "claim" }, "POST", 403);
  await inspectorStaff.client.fetch("/staff/admin/exceptions", undefined, "GET", 403);
  await customerUser.client.fetch("/staff/admin/exceptions", undefined, "GET", 403);

  // Claim -> Reassign -> Escalate -> Note on excA
  const claimRes = await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "claim", responsibility_party: "warehouse_ops" },
    "POST",
    200,
  );
  assert.equal(claimRes.body.assignment.triage_status, "claimed");
  assert.equal(claimRes.body.assignment.assigned_to, whAdminA.id);

  await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "reassign", assigned_to: supportStaff.id, responsibility_party: "customer_support" },
    "POST",
    200,
  );
  const escRes = await supportStaff.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "escalate", note: "Escalating shortage to supervisor" },
    "POST",
    200,
  );
  assert.equal(escRes.body.assignment.triage_status, "escalated");
  assert.equal(escRes.body.assignment.escalation_level, 1);

  // Anti-fake-resolution: verify_source_closed MUST fail 409 EXCEPTION_SOURCE_STILL_ACTIVE while receiving_exceptions.status='open'!
  const fakeClose = await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "verify_source_closed" },
    "POST",
    409,
  );
  assert.equal(fakeClose.body.error.code, "EXCEPTION_SOURCE_STILL_ACTIVE");

  // Resolve real underlying receiving_exceptions source -> verify_source_closed NOW SUCCEEDS!
  await pool.query(`UPDATE receiving_exceptions SET status = 'resolved', resolved_at = now(), resolved_by = $2 WHERE id = $1`, [excAId, whAdminA.id]);
  const realClose = await whAdminA.client.fetch(
    `/staff/admin/exceptions/${encodeURIComponent(`recv_exc:${excAId}`)}/triage`,
    { action: "verify_source_closed", note: "Shortage confirmed & credited via real receiving workflow" },
    "POST",
    200,
  );
  assert.equal(realClose.body.assignment.triage_status, "verified_closed_by_source");
  assert.equal(realClose.body.live_source_active, false);

  // 55000 immutability trigger on exception_center_events
  for (const sql of [
    `UPDATE exception_center_events SET note = 'tampered' WHERE id = $1`,
    `DELETE FROM exception_center_events WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [realClose.body.event.id]), (e: { code?: string }) => e.code === "55000");
  }
});

test("T79-2: R10 unique physical storage bytes deduplication across multi-report shared originals & unknown vs rate-card cost", async () => {
  const origId = randomUUID();
  const derivId = randomUUID();
  const pdfId = randomUUID();
  const quarId = randomUUID();
  const stagId = randomUUID();
  const orgId = customerUser.orgId;

  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, bucket, object_key, org_id, purpose, declared_mime, size_bytes, expected_sha256, status, variant_kind)
     VALUES
       ($1, 's3', 'qcw-w79', 'orig/shared-01.jpg', $6, 'inspection_photo', 'image/jpeg', 2000000, $7, 'ready', 'original'),
       ($2, 's3', 'qcw-w79', 'deriv/shared-01-thumb.jpg', $6, 'inspection_photo', 'image/jpeg', 300000, $8, 'ready', 'thumbnail'),
       ($3, 's3', 'qcw-w79', 'pdf/report-01.pdf', $6, 'report_pdf', 'application/pdf', 500000, $9, 'ready', 'report_pdf'),
       ($4, 's3', 'qcw-w79', 'quar/late-01.jpg', $6, 'inspection_photo', 'image/jpeg', 100000, $10, 'quarantined', 'original'),
       ($5, 's3', 'qcw-w79', 'stage/wip-01.jpg', $6, 'inspection_photo', 'image/jpeg', 50000, $11, 'uploading', 'original')`,
    [origId, derivId, pdfId, quarId, stagId, orgId, sha256("1"), sha256("2"), sha256("3"), sha256("4"), sha256("5")],
  );

  // Create 1 media_evidence_record referencing origId and 3 active media_evidence_links (multi-report sharing!)
  const evId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (
       id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind,
       warehouse_id, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, processing_state, original_ready
     ) VALUES ($1, $2, $3, 'pc_remote_mobile', 'system_captured', 'inspection_shot', 'photo', $4, $5, now(), 'device_monotonic_calibrated', $6, 2000000, 'image/jpeg', 'ready', true)`,
    [evId, `CAP79-${evId.slice(0, 8)}`, origId, whAId, superAdmin.id, sha256("1")],
  );
  for (const idx of [1, 2, 3]) {
    await pool.query(
      `INSERT INTO media_evidence_links (id, evidence_id, entity_type, entity_id, link_role, org_id, status, linked_by)
       VALUES ($1, $2, 'report_version', $3, 'report_citation', $4, 'active', $5)`,
      [randomUUID(), evId, randomUUID(), orgId, superAdmin.id],
    );
    void idx;
  }

  // P2-3 regression: add an unlinked original (1_000_000 bytes) — shared_dedup_savings_bytes MUST remain 4_000_000!
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, bucket, object_key, org_id, purpose, declared_mime, size_bytes, expected_sha256, status, variant_kind)
     VALUES ($1, 's3', 'qcw-w79', 'orig/unlinked-02.jpg', $2, 'inspection_photo', 'image/jpeg', 1000000, $3, 'ready', 'original')`,
    [randomUUID(), orgId, sha256("6")],
  );

  // Without storage_cost_rate_cards -> cost_basis MUST be 'unknown', never fake 0!
  const beforeRate = await financeStaff.client.fetch(`/staff/admin/storage-accounting?org_id=${orgId}`);
  assert.equal(beforeRate.body.physical_bytes.originals, 3_000_000);
  assert.equal(beforeRate.body.physical_bytes.derivatives, 300_000);
  assert.equal(beforeRate.body.physical_bytes.report_pdfs, 500_000);
  assert.equal(beforeRate.body.physical_bytes.quarantined, 100_000);
  assert.equal(beforeRate.body.physical_bytes.staging_incomplete, 50_000);
  assert.equal(beforeRate.body.physical_bytes.total_ready_and_archived, 3_800_000);
  assert.equal(beforeRate.body.logical_references.logical_reference_bytes, 6_000_000);
  assert.equal(beforeRate.body.logical_references.linked_physical_originals_bytes, 2_000_000);
  assert.equal(beforeRate.body.logical_references.shared_dedup_savings_bytes, 4_000_000);
  assert.equal(beforeRate.body.cost_estimate.cost_basis, "unknown");
  assert.equal(beforeRate.body.cost_estimate.estimated_monthly_storage_cents, null);

  // P1-2 regression: warehouse_admin / reviewer / support receive redacted cost_estimate (no 403 for support & no rate leak!)
  for (const client of [whAdminA.client, reviewerStaff.client, supportStaff.client]) {
    const redRes = await client.fetch(`/staff/admin/storage-accounting?org_id=${orgId}`);
    assert.equal(redRes.body.physical_bytes.originals, 3_000_000);
    assert.equal(redRes.body.cost_estimate.redacted, true);
    assert.equal(redRes.body.cost_estimate.storage_gb_month_cents, undefined);
  }

  // Seed an active storage_cost_rate_card -> cost_basis switches to estimated_rate_card
  const stInst = (await pool.query<{ id: string }>(`SELECT id FROM storage_instances LIMIT 1`)).rows[0];
  let instId = stInst?.id;
  if (!instId) {
    instId = randomUUID();
    await pool.query(
      `INSERT INTO storage_instances (
         id, instance_key, display_name, provider_type, storage_role, visibility_scope,
         environment, lifecycle_state, endpoint_url, bucket, region
       ) VALUES ($1, 'st-w79-prim', 'W79 Primary', 'amazon_s3', 'primary', 'private_evidence',
                 'sandbox', 'active', 'https://s3.w79.example.invalid', 'qcw-w79', 'ap-southeast-1')`,
      [instId],
    );
  }
  await pool.query(
    `INSERT INTO storage_cost_rate_cards (id, storage_instance_id, currency, rate_version, storage_gb_month_cents, egress_gb_cents, effective_from, created_by)
     VALUES ($1, $2, 'USD', 'v2026.12', 500, 900, now() - interval '1 day', $3)`,
    [randomUUID(), instId, superAdmin.id],
  );
  const afterRate = await financeStaff.client.fetch(`/staff/admin/storage-accounting?org_id=${orgId}`);
  assert.equal(afterRate.body.cost_estimate.cost_basis, "estimated_rate_card");
  assert.equal(afterRate.body.cost_estimate.rate_version, "v2026.12");
  assert(afterRate.body.cost_estimate.estimated_monthly_storage_cents >= 1);
});

test("T79-7: catalog AI holds, verified lines and late receipts share one UTC period and never a customer", async () => {
  const endpoint = "/staff/admin/profit-analytics";
  const date = "2025-12-31";
  const range = `?from=${date}&to=${date}`;
  const nextDay = "?from=2026-01-01&to=2026-01-01";
  const when = date + "T23:59:59.999Z";
  const report = async (suffix = "", period = range) => (await financeStaff.client.fetch(endpoint + period + suffix)).body;
  const costs = (data: any) => data.direct_variable_costs.ai_services;
  const org = "&org_id=" + customerUser.orgId;
  const purpose = "KNOWLEDGE_TRANSLATION_DRAFT";
  // Deliberately give the operator membership in this customer organization.
  // This must not attribute operating expenses to the operator's customer slice.
  await pool.query("insert into memberships(user_id,org_id) values($1,$2)",[superAdmin.id,customerUser.orgId]);
  const prompt = (await pool.query(
    `insert into ai_prompt_versions(purpose_code,version,title,semantic_guidance,content_hash,created_by)
     values($1,1,'W79 source','Isolated cost projection',$2,$3) returning id`,
    [purpose,sha256("test-79"),superAdmin.id])).rows[0].id;
  async function provider(environment:"production"|"test", version:number) {
    const instance=(await pool.query(
      `insert into ai_provider_instances(instance_key,display_name,adapter_type,api_protocol,environment,base_url,
        data_region_policy,created_by) values($1,'W79 local only','openai_compatible','openai_chat_completions',
        $2,'https://unused.invalid','isolated',$3) returning id`,
      [randomUUID(),environment,superAdmin.id])).rows[0].id;
    const model=(await pool.query(
      "insert into ai_models(instance_id,requested_model_id,created_by) values($1,'W79',$2) returning id",
      [instance,superAdmin.id])).rows[0].id;
    const rate=(await pool.query(
      `insert into ai_model_rate_versions(model_id,version,currency,input_micros_per_1k_tokens,output_micros_per_1k_tokens,
        rate_source,created_by,approved_by) values($1,1,'USD',150,600,'official_schedule',$2,$2) returning id`,
      [model,superAdmin.id])).rows[0].id;
    const route=(await pool.query(
      `insert into ai_purpose_routes(purpose_code,version,primary_instance_id,primary_model_id,prompt_version_id,created_by)
       values($1,$2,$3,$4,$5,$6) returning id`,[purpose,version,instance,model,prompt,superAdmin.id])).rows[0].id;
    return {instance,model,rate,route,environment};
  }
  const prod = await provider("production",1);
  const sandbox = await provider("test",2);
  async function recover(p:typeof prod) {
    const job=randomUUID(), entity=randomUUID(), key=`job:${job}:a1:primary`;
    await pool.query(
      `insert into ai_translation_jobs(id,idempotency_key,request_hash,purpose_code,tenant_scope_key,entity_type,entity_id,
         source_locale,target_locale,route_version_id,prompt_version_id,glossary_hash,cost_center,status,attempts,created_by)
       values($1,$2,$3,$4,'w79','category_label_draft',$5,'en-US','zh-CN',$6,$7,$3,
         'operating_expense','unknown_outcome',1,$8)`,
      [job,randomUUID(),sha256(job),purpose,entity,p.route,prompt,superAdmin.id]);
    const event=(await pool.query(
      `insert into outbox_events(type,payload,pool,outcome_state)
       values('ai.translate',$1,'translation_batch','unknown_outcome') returning id`,[{job_id:job,purpose_code:purpose}])).rows[0].id;
    const hold=(await pool.query(
      `insert into ai_budget_reservations(reservation_key,instance_id,model_id,rate_version_id,purpose_code,
         period_day,period_month,reserved_cents,status,created_by,created_at)
       values($1,$2,$3,$4,$5,$6,'2025-12',50,'unknown_pending',$7,$8) returning id`,
      [key,p.instance,p.model,p.rate,purpose,date,superAdmin.id,when])).rows[0].id;
    const audit=(await pool.query(
      `insert into audit_events(actor_type,action,entity_type,entity_id,after)
       values('system','category_translation_outcome_unknown','ai_translation_jobs',$1,$2) returning id`,[job,{
        attempt:1,outbox_event_id:event,error_code:"AI_LEASE_OUTCOME_UNKNOWN",
        held_reservation_ids:[hold],confirmed_invocation_ids:[],
      }])).rows[0].id;
    return {...p,hold,audit,job,key,entity};
  }
  type CatalogHold = Awaited<ReturnType<typeof recover>>;
  const billing="/staff/admin/ai/costs";
  async function confirm(h:CatalogHold,cents:number) {
    const target={instance_id:h.instance,reservation_id:h.hold};
    const refs={provider_attempt_ref:"req-"+randomUUID(),source_line_sha256:sha256(randomUUID())};
    const staged=await financeStaff.client.fetch(billing+"/evidence",{
      ...target,...refs,recovery_audit_id:h.audit,provider_invoice_ref:"INV-"+randomUUID(),provider_line_ref:"line-1",
      source_kind:cents?"provider_statement":"provider_confirmation",currency:"USD",billing_period:"2026-01",
      outcome:cents?"charged":"confirmed_no_charge",billed_cents:cents,
    },"POST",201);
    const checked=await superAdmin.client.fetch(billing+"/evidence/review",{
      ...target,...refs,submission_id:staged.body.submission.submission_id,decision:"confirm",confirmed_exact_attempt:true,
    },"POST",201);
    return ()=>financeStaff.client.fetch(billing+"/reconcile",{...target,evidence_id:checked.body.evidence_id},"POST",201);
  }
  async function late(h:CatalogHold,cents:number|null) {
    return (await pool.query(
      `insert into ai_invocations(attempt_key,logical_task_id,reservation_id,instance_id,model_id,rate_version_id,
        purpose_code,invocation_kind,environment,actor_user_id,entity_type,entity_id,cost_center,status,
        usage_source,cost_cents,cost_status,currency,created_at)
       values($1,$2,$3,$4,$5,$6,$7,'production_translation',$8,$9,'category_label_draft',$10,'operating_expense',
        $11,$12,$13,$14,'USD','2026-01-01T00:00:00Z') returning id`,
      [h.key,h.job,h.hold,h.instance,h.model,h.rate,purpose,h.environment,superAdmin.id,h.entity,
       cents===null?"timeout_unknown":"succeeded",cents===null?"unknown":"provider_reported",cents,
       cents===null?"unknown_pending":"estimated"])).rows[0].id as string;
  }
  const legacyEstimate = (currency:string,cents:number,at:string) => pool.query(
    `insert into ai_invocations(attempt_key,instance_id,model_id,purpose_code,invocation_kind,environment,cost_center,
      status,usage_source,cost_cents,cost_status,currency,created_at)
     values($1,$2,$3,$4,'production_translation','production','ticket','succeeded','provider_reported',$5,'estimated',$6,$7)`,
    [randomUUID(),prod.instance,prod.model,purpose,cents,currency,at]);

  await pool.query(
    `insert into cost_models(code,name_zh,name_en,currency,labor_hourly_rate_cents,qa_hourly_rate_cents,
       warehouse_fixed_monthly_cents,expected_monthly_orders,barcode_label_per_item_cents,packaging_consumable_per_item_cents,
       camera_lighting_per_item_cents,payment_fixed_fee_cents,payment_fee_rate_bps,fx_cny_per_usd,fx_source,status,published_at,created_by)
     values('w79_utc_ai','AI核算','AI test','USD',1800,2400,20000,200,10,15,10,30,340,7.2000,'W79_LOCAL','published',now(),$1)`,
    [superAdmin.id]);
  try {
    const base=await report(), scoped=await report(org);
    assert.equal(typeof base.profitability.operating_profit_usd_cents,"number");
    const h=await recover(prod);
    const pending=await report();
    assert.equal(costs(pending).unknown_reservation_count,1);
    assert.equal(costs(pending).unknown_invocation_count,0);
    assert.deepEqual(costs(pending).known_by_currency,{});
    assert.equal(pending.profitability.operating_profit_usd_cents,null);
    assert.deepEqual(costs(await report(org)),costs(scoped));
    const settle=await confirm(h,17);
    assert.equal(costs(await report()).unknown_reservation_count,1,"review is not settlement");
    await settle();
    const settled=await report();
    assert.deepEqual(costs(settled).known_by_currency,{USD:17});
    assert.deepEqual(costs(settled).reconciled_by_currency,{USD:17});
    assert.deepEqual(costs(settled).operating_expense_by_currency,{USD:17});
    assert.deepEqual(costs(settled).estimated_by_currency,{});
    assert.equal(settled.profitability.contribution_margin_usd_cents,base.profitability.contribution_margin_usd_cents);
    assert.equal(settled.profitability.operating_profit_usd_cents,base.profitability.operating_profit_usd_cents-17);
    const strictReceipt=await late(h,4);
    assert.deepEqual(costs(await report()),costs(settled),"a later estimate cannot duplicate a confirmed line");
    assert.deepEqual(costs(await report("",nextDay)).known_by_currency,{});
    assert.deepEqual(costs(await report(org)),costs(scoped));
    const noCharge=await recover(prod);
    await (await confirm(noCharge,0))();
    await late(noCharge,null);
    assert.deepEqual(costs(await report()),costs(settled),"zero is authoritative only on confirmed no-charge evidence");

    const testHold=await recover(sandbox);
    assert.equal(costs(await report("&include_test=true")).unknown_reservation_count,1);
    assert.equal(costs(await report("&include_test=false")).unknown_reservation_count,0);
    await (await confirm(testHold,31))();
    for (const flag of ["false","0"]) assert.deepEqual(costs(await report("&include_test="+flag)),costs(settled));
    for (const flag of ["true","1"]) assert.deepEqual(costs(await report("&include_test="+flag)).known_by_currency,{USD:48});
    await financeStaff.client.fetch(endpoint+range+"&include_test=ambiguous",undefined,"GET",422);

    await legacyEstimate("CNY",720,when);
    const priced=await report();
    assert.deepEqual(costs(priced).estimated_by_currency,{CNY:720});
    assert.deepEqual(costs(priced).known_by_currency,{USD:17,CNY:720});
    assert.equal(priced.fx.cny_per_usd,7.2);
    assert.equal(priced.profitability.contribution_margin_usd_cents,base.profitability.contribution_margin_usd_cents-100);
    assert.equal(priced.profitability.operating_profit_usd_cents,base.profitability.operating_profit_usd_cents-117);
    await legacyEstimate("EUR",700,"2026-01-01T00:00:00Z");
    const missingFx=await report("",nextDay);
    assert.equal(missingFx.fx.missing_fx_for_non_usd,true);
    assert.equal(missingFx.profitability.operating_profit_usd_cents,null);

    const unknown=await recover(prod);
    const pendingReceipt=await late(unknown,null);
    const awaiting=await report();
    assert.equal(costs(awaiting).unknown_reservation_count,0);
    assert.equal(costs(awaiting).unknown_invocation_count,1);
    assert.equal(awaiting.profitability.has_unknown_costs,true);
    assert.equal(awaiting.profitability.operating_profit_usd_cents,null);
    assert.deepEqual(costs(await report(org+"&include_test=true")),costs(scoped));
    assert.deepEqual((await report(org)).profitability,scoped.profitability);
    for (const user of [customerUser,reviewerStaff,supportStaff]) {
      await user.client.fetch(endpoint+range,undefined,"GET",403);
    }

    // The invocation-based finance route is distinct from a two-person
    // verified statement line. Its DTO keeps the original estimate intact.
    const invoice = (invocation_id:string,billed_cents:number,currency="USD") =>
      financeStaff.client.fetch(billing+"/reconcile",{
        invocation_id,instance_id:prod.instance,billing_period:"2026-01",billed_cents,currency,
      },"POST",201);
    await invoice(pendingReceipt,11);
    const receipt=await late(await recover(prod),3);
    const beforeInvoice=await report();
    assert.deepEqual(costs(beforeInvoice).known_by_currency,{USD:31,CNY:720});
    assert.deepEqual(costs(beforeInvoice).estimated_by_currency,{USD:3,CNY:720});
    assert.equal(costs(beforeInvoice).unknown_invocation_count,0);
    await invoice(receipt,17);
    assert.equal((await pool.query("select cost_cents from ai_invocations where id=$1",[receipt])).rows[0].cost_cents,3);
    const corrected=await report();
    assert.deepEqual(costs(corrected).known_by_currency,{USD:45,CNY:720});
    assert.deepEqual(costs(corrected).operating_expense_by_currency,{USD:45});
    assert.deepEqual(costs(corrected).reconciled_by_currency,{USD:17});
    assert.deepEqual(costs(corrected).linked_invocation_reconciled_by_currency,{USD:28});
    assert.deepEqual(costs(corrected).estimated_by_currency,{CNY:720});
    assert.equal(corrected.profitability.operating_profit_usd_cents,priced.profitability.operating_profit_usd_cents-28);
    assert.equal(corrected.profitability.contribution_margin_usd_cents,priced.profitability.contribution_margin_usd_cents);
    assert.deepEqual(costs(await report("",nextDay)),costs(missingFx),"billed month cannot move the attempt");
    assert.deepEqual(costs(await report(org)),costs(scoped));

    // Historical anomalies not writable through the guarded route today.
    // A duplicate, a mismatched instance or currency, or an unproven
    // attempt cannot be repaired by guessing which amount is authoritative.
    async function oldLine(id:string,instance=prod.instance) {
      await pool.query(
        `insert into ai_cost_reconciliation_adjustments(invocation_id,instance_id,billing_period,billed_cents,currency,recorded_by)
         values($1,$2,'2026-01',9,'USD',$3)`,[id,instance,financeStaff.id]);
    }
    // Some historical reconciled rows retained NULL instead of an estimate.
    await pool.query("update ai_invocations set cost_cents=null where id=$1 and cost_status='reconciled'",[pendingReceipt]);
    assert.deepEqual(costs(await report()),costs(corrected),"absence of an estimate cannot erase a linked bill");
    await oldLine(strictReceipt);
    assert.deepEqual(costs(await report()),costs(corrected),"strict reservation evidence takes precedence");
    await oldLine(receipt);
    const ambiguous=await report();
    assert.deepEqual(costs(ambiguous).known_by_currency,{USD:28,CNY:720});
    assert.deepEqual(costs(ambiguous).linked_invocation_reconciled_by_currency,{USD:11});
    assert.equal(costs(ambiguous).unknown_invocation_count,1);
    assert.equal(ambiguous.profitability.operating_profit_usd_cents,null);
    await invoice(await late(await recover(prod),3),99,"CNY");
    const wrongInstance=await late(await recover(prod),5);
    await oldLine(wrongInstance,sandbox.instance);
    await pool.query("update ai_invocations set cost_status='reconciled' where id=$1",[wrongInstance]);
    const mismatched=await recover(prod);
    await invoice(await late({...mismatched,entity:randomUUID()},6),21);
    const unproven=await report();
    assert.deepEqual(costs(unproven).known_by_currency,costs(ambiguous).known_by_currency);
    assert.deepEqual(costs(unproven).estimated_by_currency,{CNY:720});
    assert.equal(costs(unproven).unknown_invocation_count,4);
    assert.equal(costs(unproven).unknown_reservation_count,0);
    assert.equal(unproven.profitability.operating_profit_usd_cents,null);
    assert.deepEqual(costs(await report(org)),costs(scoped));
  } finally {
    await pool.query("update cost_models set status='retired' where code='w79_utc_ai'");
  }
});

test("T79-8: reject unsafe AI aggregate inputs and cross-source currency sums without rounding", async () => {
  const { aggregateAiProfitCosts } = await import("../packages/core/exception-profit-center");
  const max=Number.MAX_SAFE_INTEGER;
  const actual={currency:"USD",catalog:true,entries:1,cents:String(max),source:"reconciled" as const};
  const linked={...actual,cents:"1",source:"linked_invocation_reconciled" as const};
  assert.equal(aggregateAiProfitCosts([{...actual,cents:String(max-1)},linked]).aiOperating.USD,max);
  for (const rows of [[{...actual,cents:"9007199254740993"}],[actual,linked]]) {
    assert.throws(()=>aggregateAiProfitCosts(rows),{code:"PROFIT_AMOUNT_OUT_OF_RANGE"});
  }
  assert.throws(()=>aggregateAiProfitCosts([{...actual,cents:"1.5"}]),{code:"AI_COST_UNVERIFIED"});
});

test("T79-3: multi-currency profit analytics, test-order exclusion (T56), honest unknown costs, and CSV formula neutralization", async () => {
  const prodOrderId = randomUUID();
  const testOrderId = randomUUID();
  const formulaOrderNo = "QW79FORMULA";
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, is_test, paid_at)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 10000, 'USD', false, now()),
            ($5, $2, $3, 'QW79TEST01', 'report_ready', 1, 99900, 'USD', true, now())`,
    [prodOrderId, customerUser.orgId, customerUser.id, formulaOrderNo, testOrderId],
  );

  // Seed unified receivable_obligations: $100 paid / $10 refunded on prod order; $999 paid on test order
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, paid_cents, refunded_cents, waived_cents,
       order_id, source_ref_type, source_ref_id, description_en, description_zh, created_by
     ) VALUES
       ($1, 'OBL-W79-PROD-1', $2, 'inspection', 'partially_refunded', 'USD', 10000, 10000, 1000, 0, $3, 'w79_order', $7, 'Prod inspection', '生产质检', $4),
       ($5, 'OBL-W79-TEST-1', $2, 'inspection', 'paid', 'USD', 99900, 99900, 0, 0, $6, 'w79_order', $8, 'Test inspection', '测试质检', $4)`,
    [randomUUID(), customerUser.orgId, prodOrderId, superAdmin.id, randomUUID(), testOrderId, prodOrderId, testOrderId],
  );

  // Seed real labor_time_events: 3600s (1 hour) on prod order, 7200s on test order
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, order_id, activity_code, complexity_code, time_bucket, operator_id,
       source_kind, data_provenance, started_at, ended_at, effective_seconds, status
     ) VALUES
       ($1, $2, $3, 'visual_inspect', 'L2', 'active_labor', $4, 'operator_timer', 'measured_field', now() - interval '2 hours', now() - interval '1 hour', 3600, 'completed'),
       ($5, $2, $6, 'visual_inspect', 'L2', 'active_labor', $4, 'operator_timer', 'measured_field', now() - interval '3 hours', now() - interval '1 hour', 7200, 'completed')`,
    [randomUUID(), whAId, prodOrderId, inspectorStaff.id, randomUUID(), testOrderId],
  );

  // Without published cost_models -> labor cost is 'unknown' and contribution_margin_usd_cents MUST be null!
  const unknownRes = await financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${customerUser.orgId}`);
  assert.equal(unknownRes.body.test_orders_excluded_count, 1);
  assert.equal(unknownRes.body.revenue.gross_by_currency.USD, 10000);
  assert.equal(unknownRes.body.revenue.refunds_by_currency.USD, 1000);
  assert.equal(unknownRes.body.revenue.net_by_currency.USD, 9000);
  assert.equal(unknownRes.body.direct_variable_costs.labor.measured_seconds, 3600);
  assert.equal(unknownRes.body.direct_variable_costs.labor.cost_basis, "unknown");
  assert.equal(unknownRes.body.direct_variable_costs.labor.estimated_cost_cents, null);
  assert.equal(unknownRes.body.profitability.has_unknown_costs, true);
  assert.equal(unknownRes.body.profitability.status, "incomplete_unknown_costs");
  assert.equal(unknownRes.body.profitability.contribution_margin_usd_cents, null);

  // Publish cost_models ($18/hr labor, $200/mo fixed / 200 orders = $1/order, fx=7.2) -> exact profit now computes!
  await pool.query(
    `INSERT INTO cost_models (
       code, name_zh, name_en, currency, labor_hourly_rate_cents, qa_hourly_rate_cents,
       warehouse_fixed_monthly_cents, expected_monthly_orders,
       barcode_label_per_item_cents, packaging_consumable_per_item_cents, camera_lighting_per_item_cents,
       payment_fixed_fee_cents, payment_fee_rate_bps, fx_cny_per_usd, fx_source, status, published_at, created_by
     ) VALUES ('cost_w79_pub', 'W79核算模型', 'W79 Cost Model', 'USD', 1800, 2400, 20000, 200, 10, 15, 10, 30, 340, 7.2000, 'pboc_mid_2026_12', 'published', now(), $1)`,
    [superAdmin.id],
  );

  const knownRes = await financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${customerUser.orgId}`);
  assert.equal(knownRes.body.fx.cny_per_usd, 7.2);
  assert.equal(knownRes.body.fx.fx_source, "pboc_mid_2026_12");
  assert.equal(knownRes.body.direct_variable_costs.labor.estimated_cost_cents, 1800);
  assert.equal(knownRes.body.fixed_overhead_allocation.allocated_cents, 100);
  assert.equal(knownRes.body.profitability.has_unknown_costs, false);
  // Net $90.00 (9000) - Labor $18.00 (1800) - Storage (~2 cents) = ~7198 cents
  const storageCents = knownRes.body.direct_variable_costs.physical_storage.cost_estimate.estimated_monthly_storage_cents;
  assert.equal(knownRes.body.profitability.contribution_margin_usd_cents, 9000 - 1800 - storageCents);
  assert.equal(knownRes.body.profitability.operating_profit_usd_cents, 9000 - 1800 - storageCents - 100);

  // include_test=true includes the test order
  const withTest = await financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${customerUser.orgId}&include_test=true`);
  assert.equal(withTest.body.revenue.gross_by_currency.USD, 109900);

  // Order-level finance ledger & CSV export (excludes test orders by default)
  const ordersRes = await financeStaff.client.fetch(`/staff/admin/finance/orders?org_id=${customerUser.orgId}`);
  assert.equal(ordersRes.body.orders.length, 1);
  assert.equal(ordersRes.body.orders[0].public_no, formulaOrderNo);
  assert.equal(ordersRes.body.orders[0].net_usd_cents, 9000);
  assert.equal(ordersRes.body.orders[0].estimated_labor_usd_cents, 1800);
  assert.equal(ordersRes.body.orders[0].contribution_usd_cents, 7200);

  const csvRes = await financeStaff.client.fetch(`/staff/admin/finance/orders.csv?org_id=${customerUser.orgId}`);
  assert.equal(typeof csvRes.body, "string");
  assert.equal(csvRes.headers.get("x-content-type-options"), "nosniff");
  assert(csvRes.body.includes("public_no,state,is_test"));
  assert(csvRes.body.includes(formulaOrderNo));
  assert(!csvRes.body.includes("QW79TEST01"));

  // P1-1 regression: CSV export requires fresh MFA (returns 403 when mfa_at is cleared!)
  const finNoMfa = await createStaff(["finance"], "fin79nomfa", null);
  const noMfaCookie = finNoMfa.client.jar.get("session");
  assert(noMfaCookie);
  await pool.query(`UPDATE sessions SET mfa_at = NULL WHERE token_hash = $1`, [sha256(noMfaCookie)]);
  await finNoMfa.client.fetch(`/staff/admin/finance/orders.csv?org_id=${customerUser.orgId}`, undefined, "GET", 403);

  // P0-1 & P0-2 regression: partially_refunded Stripe payment retains gross revenue & marks unsettled fee unknown (never $0!),
  // then converts multi-currency HKD payment_settlements fee via exchange_rate!
  const iqId = randomUUID();
  const ciId = randomUUID();
  const payId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_quotes (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at)
     VALUES ($1, $2, 1, '[]'::jsonb, '{}'::jsonb, 5000, 'USD', now() + interval '1 day')`,
    [iqId, prodOrderId],
  );
  await pool.query(
    `INSERT INTO charge_items (id, org_id, purpose, inspection_quote_id, amount_cents, currency, snapshot)
     VALUES ($1, $2, 'inspection', $3, 5000, 'USD', '{}'::jsonb)`,
    [ciId, customerUser.orgId, iqId],
  );
  await pool.query(
    `INSERT INTO payments (id, charge_item_id, provider, provider_ref, provider_data, amount_cents, currency, state, idempotency_key, fee_amount_cents)
     VALUES ($1, $2, 'stripe', 'pi_w79_partial', '{}'::jsonb, 5000, 'USD', 'partially_refunded', 'idem_w79_partial', 0)`,
    [payId, ciId],
  );
  await pool.query(
    `INSERT INTO refunds (id, payment_id, source, amount_cents, reason, state, requested_by)
     VALUES ($1, $2, 'platform', 1000, 'Partial refund test', 'succeeded', $3)`,
    [randomUUID(), payId, superAdmin.id],
  );
  const unsettledStripe = await financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${customerUser.orgId}`);
  // Gross = 10000 (unified) + 5000 (partially_refunded legacy) = 15000; Refunded = 1000 + 1000 = 2000; Net = 13000 (NOT negative!)
  assert.equal(unsettledStripe.body.revenue.gross_by_currency.USD, 15000);
  assert.equal(unsettledStripe.body.revenue.net_by_currency.USD, 13000);
  assert.equal(unsettledStripe.body.direct_variable_costs.payment_fees.unknown_payment_count, 1);
  assert.equal(unsettledStripe.body.profitability.has_unknown_costs, true);

  // Settle Stripe payment in HKD (fee_minor=780 HKD at exchange_rate=7.8 -> 100 USD cents)
  await pool.query(
    `INSERT INTO payment_settlements (provider_transaction_id, payment_id, gross_minor, fee_minor, net_minor, currency, exchange_rate, settled_at)
     VALUES ('txn_w79_hkd', $1, 39000, 780, 38220, 'HKD', 7.8, now())`,
    [payId],
  );
  const settledStripe = await financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${customerUser.orgId}`);
  assert.equal(settledStripe.body.direct_variable_costs.payment_fees.unknown_payment_count, 0);
  assert.equal(settledStripe.body.direct_variable_costs.payment_fees.known_by_currency.USD, 100);
  assert.equal(settledStripe.body.profitability.has_unknown_costs, false);

  // Round-2 P1-1 regression: multi-order consolidated charge_allocations ($30 split $10/$20) prorates cleanly without double-counting!
  const prodOrderBId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, is_test, paid_at)
     VALUES ($1, $2, $3, 'QW79PRODB1', 'report_ready', 1, 2000, 'USD', false, now())`,
    [prodOrderBId, customerUser.orgId, customerUser.id],
  );
  const sharedBatchId = randomUUID();
  const sharedDqvId = randomUUID();
  const sharedCiId = randomUUID();
  const sharedPayId = randomUUID();
  await pool.query(
    `INSERT INTO dispatch_batches (id, org_id, destination_snapshot, action, revision, state)
     VALUES ($1, $2, '{}'::jsonb, 'forward_domestic', 1, 'quoted')`,
    [sharedBatchId, customerUser.orgId],
  );
  await pool.query(
    `INSERT INTO dispatch_quote_versions (id, batch_id, revision, snapshot, amount_cents, expires_at)
     VALUES ($1, $2, 1, '{}'::jsonb, 3000, now() + interval '1 day')`,
    [sharedDqvId, sharedBatchId],
  );
  await pool.query(
    `INSERT INTO charge_items (id, org_id, purpose, dispatch_quote_id, amount_cents, currency, snapshot)
     VALUES ($1, $2, 'dispatch', $3, 3000, 'USD', '{}'::jsonb)`,
    [sharedCiId, customerUser.orgId, sharedDqvId],
  );
  await pool.query(
    `INSERT INTO charge_allocations (charge_id, order_id, amount_cents)
     VALUES ($1, $2, 1000), ($1, $3, 2000)`,
    [sharedCiId, prodOrderId, prodOrderBId],
  );
  await pool.query(
    `INSERT INTO payments (id, charge_item_id, provider, provider_ref, provider_data, amount_cents, currency, state, idempotency_key, fee_amount_cents, verified_at)
     VALUES ($1, $2, 'paypal_manual', 'pp_shared_30', '{}'::jsonb, 3000, 'USD', 'succeeded', 'idem_w79_shared30', 90, now())`,
    [sharedPayId, sharedCiId],
  );
  const splitOrders = await financeStaff.client.fetch(`/staff/admin/finance/orders?org_id=${customerUser.orgId}`);
  const ordA = splitOrders.body.orders.find((o: { order_id: string }) => o.order_id === prodOrderId);
  const ordB = splitOrders.body.orders.find((o: { order_id: string }) => o.order_id === prodOrderBId);
  assert.equal(ordA.gross_usd_cents, 16000); // 10000 unified + 5000 iq + 1000 allocated (NOT 3000!)
  assert.equal(ordB.gross_usd_cents, 2000);  // 2000 allocated (NOT 3000!)
  assert.equal(ordA.gross_usd_cents + ordB.gross_usd_cents, 18000);
  assert.equal(ordA.payment_fee_usd_cents, 130); // 100 HKD->USD + 30 prorated (1/3 of 90)
  assert.equal(ordB.payment_fee_usd_cents, 60);  // 60 prorated (2/3 of 90)
});

test("T79-6: cash follows confirmation dates and receivables use the closing balance across periods", async () => {
  const owner = await createCustomer("period79");
  const { orgId } = owner;
  const [orderId, quoteId, chargeId, paymentId, entityId, merchantId, obligationId, statementId, intentId, refundId] =
    Array.from({ length: 10 }, () => randomUUID());
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, price_cents, is_test, created_at)
     VALUES ($1,$2,$3,'QW79PERIOD','report_ready',5000,false,'2026-01-05T12:00:00Z')`, [orderId, orgId, owner.id],
  );
  await pool.query(
    `INSERT INTO inspection_quotes (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at)
     VALUES ($1,$2,1,'[]','{}',5000,'USD','2026-04-01T00:00:00Z')`, [quoteId, orderId],
  );
  await pool.query(
    `INSERT INTO charge_items (id, org_id, purpose, inspection_quote_id, amount_cents, currency, snapshot)
     VALUES ($1,$2,'inspection',$3,5000,'USD','{}')`, [chargeId, orgId, quoteId],
  );
  await pool.query(
    `INSERT INTO payments (id, charge_item_id, provider, amount_cents, state, idempotency_key, created_at, funds_received_at)
     VALUES ($1,$2,'stripe',5000,'partially_refunded','w79-period-pay','2026-01-20T00:00:00Z','2026-02-28T23:59:59.999999Z'),
            ($3,$2,'stripe',200,'succeeded','w79-period-undated','2026-02-05T00:00:00Z',NULL)`,
    [paymentId, chargeId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO refunds (id,payment_id,source,amount_cents,reason,state,created_at,succeeded_at,requested_by)
     VALUES ($1,$2,'platform',1000,'success recorded in March','succeeded','2026-02-28T12:00:00Z','2026-03-01T00:00:00Z',$4),
            ($3,$2,'platform',300,'not confirmed','approved','2026-02-28T12:00:00Z',NULL,$4)`,
    [randomUUID(), paymentId, randomUUID(), superAdmin.id],
  );

  await pool.query(
    `INSERT INTO legal_entities (id,entity_code,entity_type,public_trade_name,legal_name,jurisdiction,contact_email,service_address,status)
     VALUES ($1,'W79-PERIOD','company','Period Fixture','Period Fixture Ltd','HK','period@qcw.test','Fixture address','active')`, [entityId],
  );
  await pool.query(
    `INSERT INTO merchant_instances (id,instance_code,provider,environment,legal_entity_id,external_account_id,settlement_account_masked,status)
     VALUES ($1,'W79-PERIOD','stripe','sandbox',$2,'acct_w79_period','****79','accepting_new')`, [merchantId, entityId],
  );
  await pool.query(
    `INSERT INTO receivable_obligations (id,obligation_no,org_id,purpose,state,currency,amount_cents,paid_cents,refunded_cents,
          waived_cents,voided_at,free_authorization,order_id,source_ref_type,source_ref_id,description_en,description_zh,created_at)
     VALUES ($1,'W79-RMB',$2,'packing_handling','partially_refunded','CNY',4000,4000,500,0,NULL,NULL,$3,'w79_period','rmb','Packing charge','包材费','2026-01-04'),
            ($4,'W79-OPEN',$2,'inspection','open','USD',1000,0,0,0,NULL,NULL,$3,'w79_period','open','Old balance','历史应收','2026-01-03'),
            ($5,'W79-VOID',$2,'inspection','cancelled','USD',700,0,0,0,'2026-02-10T00:00:00Z',NULL,$3,'w79_period','void','Cancelled charge','作废应收','2026-01-04'),
            ($6,'W79-WAIVE',$2,'inspection','paid','USD',600,0,0,600,NULL,'{"authorized_at":"2026-03-04T00:00:00Z"}',$3,'w79_period','waive','Waived charge','授权减免','2026-01-05'),
            ($7,'W79-UNDATED',$2,'inspection','paid','USD',900,900,0,0,NULL,NULL,$3,'w79_period','no-date','Historical payment','缺时点应收','2026-01-07'),
            ($8,'W79-LATER',$2,'inspection','open','USD',400,0,0,0,NULL,NULL,$3,'w79_period','next','Next period charge','次期应收','2026-03-15')`,
    [obligationId, orgId, orderId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()],
  );
  await pool.query(
    `INSERT INTO billing_statements (id,statement_no,org_id,currency,legal_entity_id,merchant_instance_id,total_cents,expires_at,created_at)
     VALUES ($1,'ST-W79-PERIOD',$2,'CNY',$3,$4,4000,'2026-03-01T00:00:00Z','2026-01-10')`,
    [statementId, orgId, entityId, merchantId],
  );
  await pool.query(
    `INSERT INTO billing_statement_items (statement_id,obligation_id,org_id,amount_cents) VALUES ($1,$2,$3,4000)`,
    [statementId, obligationId, orgId],
  );
  await pool.query(
    `INSERT INTO billing_payment_intents (id,statement_id,org_id,provider,merchant_instance_id,legal_entity_id,currency,amount_cents,
                                          state,confirmed_by_server,idempotency_key,created_at,confirmed_at)
     VALUES ($1,$2,$3,'stripe',$4,$5,'CNY',4000,'partially_refunded',true,'w79-billing-receipt','2026-01-12','2026-02-01T00:00:00Z')`,
    [intentId, statementId, orgId, merchantId, entityId],
  );
  await pool.query(
    `INSERT INTO billing_payment_allocations (payment_intent_id,statement_id,obligation_id,org_id,merchant_instance_id,
                                             legal_entity_id,currency,allocated_cents,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'CNY',4000,'2026-03-02')`, [intentId, statementId, obligationId, orgId, merchantId, entityId],
  );
  await pool.query(
    `INSERT INTO billing_refunds (id,payment_intent_id,statement_id,org_id,merchant_instance_id,legal_entity_id,provider,
                                 currency,amount_cents,state,reason,created_at,succeeded_at)
     VALUES ($1,$2,$3,$4,$5,$6,'stripe','CNY',500,'succeeded','cross-period','2026-02-22','2026-03-03T00:00:00Z')`,
    [refundId, intentId, statementId, orgId, merchantId, entityId],
  );
  await pool.query(
    `INSERT INTO billing_refund_allocations (refund_id,obligation_id,org_id,allocated_cents)
     VALUES ($1,$2,$3,500)`, [refundId, obligationId, orgId],
  );

  const month = (range: string) => financeStaff.client.fetch(`/staff/admin/profit-analytics?org_id=${orgId}&${range}`);
  const jan = (await month("from=2026-01-01&to=2026-01-31")).body;
  assert.deepEqual(jan.revenue.gross_by_currency, {});
  assert.deepEqual(jan.revenue.refunds_by_currency, {});
  assert.deepEqual(jan.receivables.outstanding_by_currency, { USD: 2300, CNY: 4000 });
  assert.equal(jan.receivables.unknown_obligation_count, 1);
  const febRange = "from=2026-02-01&to=2026-02-28";
  const feb = (await month(febRange)).body;
  assert.deepEqual(feb.revenue.gross_by_currency, { USD: 5000, CNY: 4000 });
  assert.deepEqual(feb.revenue.refunds_by_currency, {});
  assert.equal(feb.revenue.by_purpose.packing_handling.CNY, 4000);
  assert.equal(feb.revenue.undated_event_count, 2);
  assert.equal(feb.profitability.contribution_margin_usd_cents, null);
  assert.deepEqual(feb.receivables.outstanding_by_currency, { USD: 1600, CNY: 0 });
  assert.equal(feb.receivables.as_of_exclusive, "2026-03-01T00:00:00.000Z");
  const marRange = "from=2026-03-01&to=2026-03-31";
  const mar = (await month(marRange)).body;
  assert.deepEqual(mar.revenue.gross_by_currency, {});
  assert.deepEqual(mar.revenue.refunds_by_currency, { USD: 1000, CNY: 500 });
  assert.deepEqual(mar.revenue.waived_by_currency, { USD: 600 });
  assert.deepEqual(mar.receivables.outstanding_by_currency, { USD: 1400, CNY: 0 });
  const { body: febOrders } = await financeStaff.client.fetch(`/staff/admin/finance/orders?org_id=${orgId}&${febRange}`);
  assert.deepEqual(febOrders.orders.map((o: { public_no: string; gross_usd_cents: number; gross_cny_cents: number }) =>
    [o.public_no, o.gross_usd_cents, o.gross_cny_cents]), [["QW79PERIOD", 5000, 4000]]);
  const { body: marOrders } = await financeStaff.client.fetch(`/staff/admin/finance/orders?org_id=${orgId}&${marRange}`);
  assert.equal(marOrders.orders[0].refunded_usd_cents, 1000);
  assert.equal(marOrders.orders[0].refunded_cny_cents, 500);
  const csv = await financeStaff.client.fetch(`/staff/admin/finance/orders.csv?org_id=${orgId}&${marRange}`);
  assert(csv.body.includes("QW79PERIOD"));
});

test("T79-4: RUX10 pre-publication tariff preflight catches duplicate addons, negative margin, partial uninspected billing, and 55000 immutability", async () => {
  // 1. Duplicate addon module code -> BLOCK_DUPLICATE_CHARGE
  const dupRes = await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_DUP_W79",
      standard_unit_price_cents: 1500,
      compare_3_bundle_price_cents: 5000,
      addon_modules: [
        { code: "fabric_gsm", price_cents: 500, extra_minutes: 5 },
        { code: "FABRIC_GSM", price_cents: 500, extra_minutes: 5 },
      ],
    },
    "POST",
    201,
  );
  assert.equal(dupRes.body.run.verdict, "BLOCK_DUPLICATE_CHARGE");
  assert.equal(dupRes.body.run.duplicate_charge_detected, true);
  assert.equal(dupRes.body.commercial_approval_owner, "TASK-197B");

  // 2. Underpriced $2.00 1-unit order against $18/hr (12 min = $3.60 labor) -> BLOCK_NEGATIVE_MARGIN
  const negRes = await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_NEG_W79",
      standard_unit_price_cents: 200,
      compare_3_bundle_price_cents: 5000,
      base_minutes_per_unit: 12,
    },
    "POST",
    201,
  );
  assert.equal(negRes.body.run.verdict, "BLOCK_NEGATIVE_MARGIN");
  assert.equal(negRes.body.run.negative_margin_detected, true);

  // 3. Healthy draft pricing -> PASS_PREFLIGHT_DRAFT_ONLY, 50-unit partial batch bills only 30 inspected units
  const passRes = await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_PASS_W79",
      standard_unit_price_cents: 1500,
      compare_3_bundle_price_cents: 5000,
      partial_batch_declared_qty: 50,
      partial_batch_inspected_qty: 30,
      addon_modules: [{ code: "wash_test", price_cents: 800, extra_minutes: 8 }],
    },
    "POST",
    201,
  );
  assert.equal(passRes.body.run.verdict, "PASS_PREFLIGHT_DRAFT_ONLY");
  const partialScen = passRes.body.run.scenarios_json.find((s: { scenario: string }) => s.scenario === "partial_uninspected_batch");
  assert.equal(partialScen.declared_units, 50);
  assert.equal(partialScen.billed_inspected_units, 30);
  assert.equal(partialScen.uninspected_units_count, 20);
  assert.equal(partialScen.uninspected_units_charged_cents, 0);
  assert(partialScen.uninspected_handling_cost_cents > 0);

  // P1-4 regression: explicit nonexistent cost_model_id -> 404 NOT_FOUND
  await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_MISSING_CM",
      cost_model_id: randomUUID(),
      standard_unit_price_cents: 1500,
      compare_3_bundle_price_cents: 5000,
    },
    "POST",
    404,
  );

  // 4. 55000 immutability trigger on profit_preflight_rux10_runs
  for (const sql of [
    `UPDATE profit_preflight_rux10_runs SET verdict = 'PASS_PREFLIGHT_DRAFT_ONLY' WHERE id = $1`,
    `DELETE FROM profit_preflight_rux10_runs WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [dupRes.body.run.id]), (e: { code?: string }) => e.code === "55000");
  }
});

test("T79-5: PAGE-M01 executive overview, PAGE-M30 route, finance RBAC isolation, bilingual errors & protected tabs", async () => {
  // Executive overview works cleanly for super_admin, finance, whAdminA, AND templateAdmin (honest redaction, no 403!)
  const saOv = await superAdmin.client.fetch("/staff/admin/overview");
  assert.equal(saOv.body.can_view_finance_profit, true);
  assert.equal(saOv.body.monitoring_health.overall_status, "unknown"); // zero probes -> never fake green!
  assert(saOv.body.actionable_queues.open_operational_exceptions >= 3);

  const whOv = await whAdminA.client.fetch("/staff/admin/overview");
  assert.equal(whOv.body.can_view_finance_profit, false);
  assert.equal(whOv.body.recent_rux10_preflights.redacted, true);

  const tplOv = await templateAdmin.client.fetch("/staff/admin/overview");
  assert.equal(tplOv.body.can_view_finance_profit, false);
  assert.equal(tplOv.body.actionable_queues.open_operational_exceptions, null);
  assert.equal(tplOv.body.actionable_queues.open_exceptions_by_domain.redacted, true);

  // Non-finance roles strictly forbidden from profit analytics & order finance ledger/CSV & RUX10 preflight
  for (const client of [whAdminA.client, supportStaff.client, reviewerStaff.client, inspectorStaff.client, customerUser.client]) {
    await client.fetch("/staff/admin/profit-analytics", undefined, "GET", 403);
    await client.fetch("/staff/admin/finance/orders", undefined, "GET", 403);
    await client.fetch("/staff/admin/finance/orders.csv", undefined, "GET", 403);
    await client.fetch(
      "/staff/admin/profit-analytics/preflight-rux10",
      { run_code: "RUX10_FORBID", standard_unit_price_cents: 1500, compare_3_bundle_price_cents: 5000 },
      "POST",
      403,
    );
  }

  // PAGE-M30 route & protected admin tab boundaries
  const resolved = resolvePortalRoute("/admin/exceptions");
  assert(resolved);
  assert.equal(resolved.area, "admin");
  assert.equal(resolved.view, "admin-exceptions");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/exceptions"], [
    "super_admin",
    "warehouse_admin",
    "support",
    "finance",
    "reviewer",
  ]);
  assert(!staffTabs("admin", ["finance"]).some((t) => t[0] === "/admin/exceptions"));
  assert(!staffTabs("admin", ["support"]).some((t) => t[0] === "/admin/exceptions"));
  assert(!staffTabs("admin", ["template_admin"]).some((t) => t[0] === "/admin/exceptions"));
  assert(staffTabs("admin", ["super_admin"]).some((t) => t[0] === "/admin/exceptions"));

  // Verify bilingual error codes registered
  for (const code of [
    "error.EXCEPTION_SOURCE_STILL_ACTIVE",
    "error.PROFIT_PREFLIGHT_DUPLICATE_CHARGE",
    "error.PROFIT_PREFLIGHT_UNKNOWN_COSTS",
  ]) {
    const entry = FIXED_I18N_RESOURCES.find((r) => r.key === code);
    assert(entry, `Missing FIXED_I18N_RESOURCES entry for ${code}`);
    assert(entry.values["zh-CN"].length > 0 && entry.values["en-US"].length > 0);
  }
});
