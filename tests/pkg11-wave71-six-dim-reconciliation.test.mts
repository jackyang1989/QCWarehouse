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
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

class Client {
  jar = new Map<string, string>();
  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin: appOrigin,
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

async function createStaff(roles: string[], prefix: string, withMfa = true, allowedWarehouses: string[] = []) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if (allowedWarehouses.length > 0) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, default_warehouse_id, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', $4, $5)`,
      [userId, `EMP-${userId.slice(0, 6).toUpperCase()}`, email, allowedWarehouses[0], allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW71${userId.slice(0, 6).toUpperCase()}`;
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
  return { client, userId, orgId, email, receivingCode: rCode };
}

let superAdmin1: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let whA: string;
let whB: string;
let locA: string;
let legalEntityId: string;
let merchantStripeId: string;
let merchantPaypalId: string;
let offerRef: { offer_id: string; category_id: string; template_version_id: string };

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  whA = randomUUID();
  whB = randomUUID();
  locA = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, timezone)
     VALUES ($1, 'SZA71', '深圳 A 仓', 'Shenzhen A', 'active', 'Asia/Shanghai'),
            ($2, 'SZB71', '广州 B 仓', 'Guangzhou B', 'active', 'Asia/Shanghai')`,
    [whA, whB],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, warehouse_id, code, zone, active, capacity)
     VALUES ($1, $2, 'P-71-01', 'post_inspection', true, 100)`,
    [locA, whA],
  );

  superAdmin1 = await createStaff(["super_admin"], "sa1-234");
  superAdmin2 = await createStaff(["super_admin"], "sa2-234");
  financeStaff = await createStaff(["finance"], "fin-234");
  whAdminA = await createStaff(["warehouse_admin"], "wha-234", true, [whA]);

  const existingStripe = (
    await pool.query<{ id: string; legal_entity_id: string }>(
      `SELECT id, legal_entity_id FROM merchant_instances WHERE provider = 'stripe' LIMIT 1`,
    )
  ).rows[0];
  if (existingStripe) {
    merchantStripeId = existingStripe.id;
    legalEntityId = existingStripe.legal_entity_id;
  } else {
    legalEntityId = randomUUID();
    merchantStripeId = randomUUID();
    await pool.query(
      `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, contact_email, service_address, status)
       VALUES ($1, 'HK71', 'company', 'QC Warehouse', 'QC Warehouse HK', 'HK', 'fin@qcw.test', 'Hong Kong', 'active')`,
      [legalEntityId],
    );
    await pool.query(
      `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, is_primary_for_new_orders, status)
       VALUES ($1, 'STRIPE-HK-71', 'stripe', 'sandbox', $2, 'acct_71', 'ZA****7100', true, 'accepting_new')`,
      [merchantStripeId, legalEntityId],
    );
  }
  const existingPaypal = (
    await pool.query<{ id: string }>(`SELECT id FROM merchant_instances WHERE provider = 'paypal_manual' AND legal_entity_id = $1 LIMIT 1`, [
      legalEntityId,
    ])
  ).rows[0];
  if (existingPaypal) {
    merchantPaypalId = existingPaypal.id;
  } else {
    merchantPaypalId = randomUUID();
    await pool.query(
      `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, is_primary_for_new_orders, status)
       VALUES ($1, 'PP-HK-71', 'paypal_manual', 'sandbox', $2, 'pp_71@qcw.test', 'PP****7101', false, 'accepting_new')`,
      [merchantPaypalId, legalEntityId],
    );
  }

  offerRef = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED' AND tv.template_key = 'apparel-inspection'
       LIMIT 1`,
    )
  ).rows[0]!;
});

after(async () => {
  await pool.end();
});

test("T71-1 (E609 / §111.1): Initial unknown health (no fake green), 6-dim anomaly detection & deduplication", async () => {
  const initialOverview = await superAdmin1.client.fetch("/staff/admin/reconciliation/overview");
  assert.equal(initialOverview.body.overall_health, "unknown");
  assert.equal(initialOverview.body.dimensions.length, 6);
  assert(initialOverview.body.dimensions.every((d: { health: string }) => d.health === "unknown"));

  // Inject deterministic discrepancies across all 6 dimensions in isolation
  const cust = await createCustomer("rec-71");
  const ordId = randomUUID();
  const revId = randomUUID();
  const pkgId = randomUUID();
  const itemNoLocId = randomUUID();
  const snapId = randomUUID();
  const roDriftId = randomUUID();
  const stmtId = randomUUID();
  const piId = randomUUID();
  const linkId = randomUUID();
  const devRevokedId = randomUUID();
  const leaseId = randomUUID();

  // 1) scope_coverage: closed order retaining open scope_revision
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'closed', 1, 2000, 'USD')`,
    [ordId, `QW71-${ordId.slice(0, 5).toUpperCase()}`, cust.orgId, cust.userId],
  );
  await pool.query(
    `INSERT INTO scope_revisions (id, order_id, revision, previous_snapshot, proposed_snapshot, reason, adjustment_cents)
     VALUES ($1, $2, 1, '{}'::jsonb, '{}'::jsonb, 'Unresolved revision drift', 500)`,
    [revId, ordId],
  );

  // 2) physical_custody: stored warehouse_item with NULL location_id
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, unpack_status)
     VALUES ($1, $2, $3, $4, now(), 'checked_in', 'contents_mapped')`,
    [pkgId, `P71-${pkgId.slice(0, 5).toUpperCase()}`, cust.orgId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, NULL, $5, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [itemNoLocId, `S71-NOLOC-${itemNoLocId.slice(0, 4).toUpperCase()}`, cust.orgId, pkgId, randomUUID()],
  );

  // 3) region_address: cn_mainland structured snapshot missing province & path codes
  await pool.query(
    `INSERT INTO address_snapshots (
       id, org_id, owner_user_id, purpose, recipient_name, contact_phone_raw, detail_address, market_scope, parse_status, domestic_deliverable
     ) VALUES ($1, $2, $3, 'freight_forwarder', 'Unbound Addr', '13800007100', 'Missing Province', 'cn_mainland', 'structured', true)`,
    [snapId, cust.orgId, cust.userId],
  );

  // 4) finance_merchant: receivable_obligation open despite full paid allocation
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, paid_cents, legal_entity_id, merchant_instance_id,
       order_id, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES ($1, $2, $3, 'customer_reinspection', 'open', 'USD', 1200, 1200, $4, $5, $6, 'recon_test', $7, 'Drift OB', '应收对账测试')`,
    [roDriftId, `OB-71-${roDriftId.slice(0, 5).toUpperCase()}`, cust.orgId, legalEntityId, merchantStripeId, ordId, roDriftId],
  );
  await pool.query(
    `INSERT INTO billing_statements (id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id, total_cents, state, expires_at)
     VALUES ($1, $2, $3, 'USD', $4, $5, 1200, 'open', now() - interval '2 hours')`,
    [stmtId, `ST-71-${stmtId.slice(0, 5).toUpperCase()}`, cust.orgId, legalEntityId, merchantStripeId],
  );
  await pool.query(
    `INSERT INTO billing_payment_intents (id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id, currency, amount_cents, state, idempotency_key)
     VALUES ($1, $2, $3, 'stripe', 'sandbox', $4, $5, 'USD', 1200, 'succeeded', $6)`,
    [piId, stmtId, cust.orgId, merchantStripeId, legalEntityId, `ikey-71-${piId}`],
  );
  await pool.query(
    `INSERT INTO billing_payment_allocations (id, payment_intent_id, statement_id, obligation_id, org_id, merchant_instance_id, legal_entity_id, currency, allocated_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'USD', 1200)`,
    [randomUUID(), piId, stmtId, roDriftId, cust.orgId, merchantStripeId, legalEntityId],
  );

  // 5) evidence_device: revoked device with active control lease
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, auth_generation, registered_by, revoked_by, revoked_at
     ) VALUES ($1, $2, $3, 'camera', 'warehouse_owned', $4, 'revoked', 2, $5, $5, now())`,
    [devRevokedId, `CAM-REV-${devRevokedId.slice(0, 5).toUpperCase()}`, whA, sha256(`hw-${devRevokedId}`), superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO device_control_leases (id, device_id, holder_user_id, auth_generation, lease_token_hash, status, expires_at)
     VALUES ($1, $2, $3, 2, $4, 'active', now() + interval '1 hour')`,
    [leaseId, devRevokedId, superAdmin1.userId, sha256(`lease-${leaseId}`)],
  );

  // 6) clocks_leases: expired payment link still active
  await pool.query(
    `INSERT INTO billing_payment_links (
       id, link_code, org_id, statement_id, statement_version, token_hash, token_prefix, token_hmac, state, expires_at, issued_by
     ) VALUES ($1, $2, $3, $4, 1, $5, 'lk71pre', $6, 'active', now() - interval '1 hour', $7)`,
    [linkId, `PL-71-${linkId.slice(0, 5).toUpperCase()}`, cust.orgId, stmtId, sha256(`pl-${linkId}`), sha256(`hm-${linkId}`), superAdmin1.userId],
  );

  // Targeted org-scoped scan must NOT fake-green global overview (still unknown with null last_verified_at)
  const scanTargeted = await superAdmin1.client.fetch("/staff/admin/reconciliation/scan", { dimensions: ["physical_custody"], scope_org_id: cust.orgId }, "POST", 201);
  assert(scanTargeted.body.new_discrepancies_opened >= 1);
  const afterTargetedOverview = await superAdmin1.client.fetch("/staff/admin/reconciliation/overview");
  assert.equal(afterTargetedOverview.body.overall_health, "unknown");
  assert(afterTargetedOverview.body.dimensions.every((d: { last_verified_at: string | null }) => d.last_verified_at === null));

  // First full scan opens remaining deduplicated discrepancies across all 6 dimensions
  const scan1 = await superAdmin1.client.fetch("/staff/admin/reconciliation/scan", {}, "POST", 201);
  assert(scanTargeted.body.new_discrepancies_opened + scan1.body.new_discrepancies_opened >= 6);
  const scan2 = await superAdmin1.client.fetch("/staff/admin/reconciliation/scan", {}, "POST", 201);
  assert.equal(scan2.body.new_discrepancies_opened, 0, "Repeated scan must deduplicate existing open discrepancies");

  const listRes = await superAdmin1.client.fetch("/staff/admin/reconciliation/discrepancies?status=open&limit=50");
  const anomalies = listRes.body.rows.map((r: { anomaly_code: string }) => r.anomaly_code);
  for (const code of [
    "SCOPE_CLOSED_ORDER_UNRESOLVED_REVISION",
    "PHYSICAL_STORED_ITEM_MISSING_LOCATION",
    "REGION_ADDRESS_SNAPSHOT_MISSING_STRUCTURE",
    "FINANCE_RECEIVABLE_PAID_MISMATCH",
    "EVIDENCE_REVOKED_DEVICE_ACTIVE_PAIRING_OR_SESSION",
    "CLOCK_EXPIRED_PAYMENT_LINK_STILL_ACTIVE",
  ]) {
    assert(anomalies.includes(code), `Missing detected anomaly ${code}`);
  }
  const linkRow = listRes.body.rows.find((r: { primary_entity_id: string }) => r.primary_entity_id === linkId);
  assert.equal(linkRow.detection_count, 2);
  const addrRow = listRes.body.rows.find((r: { anomaly_code: string }) => r.anomaly_code === "REGION_ADDRESS_SNAPSHOT_MISSING_STRUCTURE");
  assert(addrRow && !String(addrRow.primary_entity_ref).includes("Unbound Addr"), "Address snapshot ref must be anonymized (zero PII)");
});

test("T71-2 (F07 / §111.1): 55000 fake-resolve rejection, incompatible action 409, lawful compensation + auto-reverify & SoD", async () => {
  const listRes = await superAdmin1.client.fetch("/staff/admin/reconciliation/discrepancies?status=open&limit=50");
  const revDevDisc = listRes.body.rows.find((r: { anomaly_code: string }) => r.anomaly_code === "EVIDENCE_REVOKED_DEVICE_ACTIVE_PAIRING_OR_SESSION");
  const payLinkDisc = listRes.body.rows.find((r: { anomaly_code: string }) => r.anomaly_code === "CLOCK_EXPIRED_PAYMENT_LINK_STILL_ACTIVE");
  const finRecDisc = listRes.body.rows.find((r: { anomaly_code: string }) => r.anomaly_code === "FINANCE_RECEIVABLE_PAID_MISMATCH");
  const scopeRevDisc = listRes.body.rows.find((r: { anomaly_code: string }) => r.anomaly_code === "SCOPE_CLOSED_ORDER_UNRESOLVED_REVISION");
  assert(revDevDisc && payLinkDisc && finRecDisc && scopeRevDisc);

  // DB 55000 guards: delete and fake resolved without resolution_run_id MUST fail
  await assert.rejects(() => pool.query(`DELETE FROM reconciliation_discrepancies WHERE id = $1`, [revDevDisc.id]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    () => pool.query(`UPDATE reconciliation_discrepancies SET status = 'verified_resolved' WHERE id = $1`, [revDevDisc.id]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Acknowledge + reject incompatible compensation (409 RECONCILIATION_ACTION_INCOMPATIBLE)
  await superAdmin1.client.fetch(`/staff/admin/reconciliation/discrepancies/${revDevDisc.id}/acknowledge`, {}, "POST", 200);
  const badComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${revDevDisc.id}/compensate`,
    { action_kind: "sync_receivable_paid_state", reason: "Wrong action" },
    "POST",
    409,
  );
  assert.equal(badComp.body.error.code, "RECONCILIATION_ACTION_INCOMPATIBLE");

  // Lawful compensation on device lease -> auto-reverify resolves to verified_resolved!
  const devComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${revDevDisc.id}/compensate`,
    { action_kind: "expire_stale_lease_or_session", reason: "Revoke stale lease on revoked camera" },
    "POST",
    200,
  );
  assert.equal(devComp.body.outcome, "compensated_and_verified");
  assert.equal(devComp.body.discrepancy.status, "verified_resolved");
  assert(devComp.body.discrepancy.resolution_run_id);

  // Lawful compensation on stale payment link & finance receivable state
  const linkComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${payLinkDisc.id}/compensate`,
    { action_kind: "revoke_stale_payment_link", reason: "Expire overdue signed link cleanly" },
    "POST",
    200,
  );
  assert.equal(linkComp.body.outcome, "compensated_and_verified");

  const finComp = await financeStaff.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${finRecDisc.id}/compensate`,
    { action_kind: "sync_receivable_paid_state", reason: "Sync receivable paid state from verified allocations" },
    "POST",
    200,
  );
  assert.equal(finComp.body.outcome, "compensated_and_verified");

  // Append-only 55000 trigger on compensation actions
  await assert.rejects(
    () => pool.query(`DELETE FROM reconciliation_compensation_actions WHERE id = $1`, [finComp.body.compensation.id]),
    (e: { code?: string }) => e.code === "55000",
  );

  // SoD enforcement on record_manual_exception: acknowledger cannot self-approve exception (403); superAdmin2 succeeds
  await superAdmin1.client.fetch(`/staff/admin/reconciliation/discrepancies/${scopeRevDisc.id}/acknowledge`, {}, "POST", 200);
  await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${scopeRevDisc.id}/compensate`,
    { action_kind: "record_manual_exception", reason: "Self approval attempt" },
    "POST",
    403,
  );
  const manualEx = await superAdmin2.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${scopeRevDisc.id}/compensate`,
    { action_kind: "record_manual_exception", reason: "Independent second approver recorded closed-order historical exception" },
    "POST",
    200,
  );
  assert.equal(manualEx.body.discrepancy.status, "superseded_exception");
});

test("T71-3 (F04 / T56): Multi-merchant × currency segregation and test-order exclusion", async () => {
  const cust = await createCustomer("mc-71");
  // Production Stripe USD receivable vs Test order Stripe USD receivable + PayPal CNY receivable
  const prodOrd = randomUUID();
  const testOrd = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency, is_test)
     VALUES ($1, $2, $3, $4, 'closed', 1, 3000, 'USD', false),
            ($5, $6, $3, $4, 'closed', 1, 9900, 'USD', true)`,
    [prodOrd, `QWP-${prodOrd.slice(0, 5)}`, cust.orgId, cust.userId, testOrd, `QWT-${testOrd.slice(0, 5)}`, ],
  );
  const obMc1 = randomUUID();
  const obMc2 = randomUUID();
  const obMc3 = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, legal_entity_id, merchant_instance_id,
       order_id, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES
       ($1, $2, $3, 'overdue_storage', 'open', 'USD', 2100, $4, $5, $6, 'mc_prod', $13, 'Prod USD open', '生产USD'),
       ($7, $8, $3, 'overdue_storage', 'open', 'USD', 9900, $4, $5, $9, 'mc_test', $14, 'Test USD open', '测试USD'),
       ($10, $11, $3, 'domestic_freight', 'open', 'CNY', 4500, $4, $12, $6, 'mc_cny', $15, 'Prod CNY open', '生产CNY')`,
    [
      obMc1, `OB-P-${cust.userId.slice(0, 5)}`, cust.orgId, legalEntityId, merchantStripeId, prodOrd,
      obMc2, `OB-T-${cust.userId.slice(0, 5)}`, testOrd,
      obMc3, `OB-C-${cust.userId.slice(0, 5)}`, merchantPaypalId,
      obMc1, obMc2, obMc3,
    ],
  );

  const summaryProd = await financeStaff.client.fetch("/staff/admin/reconciliation/merchant-currency?include_test=0");
  const summaryAll = await financeStaff.client.fetch("/staff/admin/reconciliation/merchant-currency?include_test=1");
  const stripeUsdProd = summaryProd.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantStripeId && b.currency === "USD");
  const stripeUsdAll = summaryAll.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantStripeId && b.currency === "USD");
  const paypalCny = summaryProd.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantPaypalId && b.currency === "CNY");

  assert(stripeUsdProd && stripeUsdAll && paypalCny);
  assert.equal(stripeUsdAll.open_receivable_cents - stripeUsdProd.open_receivable_cents, 9900, "Test order receivable must be excluded by default");
  assert(paypalCny.open_receivable_cents >= 4500);
  assert.equal(stripeUsdProd.allocation_parity_ok, true);

  // Non-finance warehouse_admin cannot access merchant conservation totals
  await whAdminA.client.fetch("/staff/admin/reconciliation/merchant-currency", undefined, "GET", 403);
});

test("T71-4 (UX-A02 / F05 / §52 / §81): Bidirectional cross-entity trace graph with role-aware financial redaction", async () => {
  const cust = await createCustomer("trace-71");
  const ordId = randomUUID();
  const ordNo = `QWT71-${ordId.slice(0, 5).toUpperCase()}`;
  const lineId = randomUUID();
  const expItemId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const itemCode = `S71TR-${itemId.slice(0, 5).toUpperCase()}`;
  const roId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 3500, 'USD')`,
    [ordId, ordNo, cust.orgId, cust.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, ordId, cust.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields) VALUES ($1, $2, 1, '{"name":"Trace Unit 1"}'::jsonb)`,
    [expItemId, lineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, unpack_status)
     VALUES ($1, $2, $3, $4, now(), 'checked_in', 'contents_mapped')`,
    [pkgId, `P71TR-${pkgId.slice(0, 4).toUpperCase()}`, cust.orgId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [itemId, itemCode, cust.orgId, pkgId, locA, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [randomUUID(), cust.orgId, lineId, expItemId, itemId],
  );
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, order_id, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES ($1, $2, $3, 'customer_reinspection', 'open', 'USD', 800, $4, 'trace_ob', $5, 'Trace fee', '追踪费')`,
    [roId, `OB-TR-${roId.slice(0, 5)}`, cust.orgId, ordId, roId],
  );

  // Finance/super_admin sees full links including price_cents & receivables
  const orderGraphAdmin = await financeStaff.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=order&entity_id=${ordNo}`);
  assert.equal(orderGraphAdmin.body.summary.price_cents, 3500);
  assert(orderGraphAdmin.body.links.some((l: { type: string; id: string }) => l.type === "item" && l.id === itemId));
  assert(orderGraphAdmin.body.links.some((l: { type: string; id: string }) => l.type === "receivable_obligation" && l.id === roId));

  // Warehouse admin sees item->order link cleanly WITHOUT financial fields/receivable links
  const orderGraphWh = await whAdminA.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=order&entity_id=${ordNo}`);
  assert.equal(orderGraphWh.body.summary.price_cents, undefined);
  assert(!orderGraphWh.body.links.some((l: { type: string }) => l.type === "receivable_obligation"));
  const itemGraphWh = await whAdminA.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=item&entity_id=${itemCode}`);
  assert(itemGraphWh.body.links.some((l: { type: string; id: string }) => l.type === "order" && l.id === ordId));
  await whAdminA.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=statement&entity_id=${randomUUID()}`, undefined, "GET", 403);
});

test("T71-5 (PAGE-M39): Warehouse isolation, customer RBAC denial, portal-routes/staffTabs parity & bilingual errors", async () => {
  // Warehouse-scoped admin cannot scan foreign warehouse whB (403 WAREHOUSE_SCOPE_DENIED)
  const deniedWhScan = await whAdminA.client.fetch("/staff/admin/reconciliation/scan", { scope_warehouse_id: whB }, "POST", 403);
  assert.equal(deniedWhScan.body.error.code, "WAREHOUSE_SCOPE_DENIED");
  await whAdminA.client.fetch("/staff/admin/reconciliation/scan", { dimensions: ["physical_custody"], scope_warehouse_id: whA }, "POST", 201);

  // Customers blocked 403 from reconciliation center
  const cust = await createCustomer("rbac-71");
  await cust.client.fetch("/staff/admin/reconciliation/overview", undefined, "GET", 403);
  await cust.client.fetch("/staff/admin/reconciliation/scan", {}, "POST", 403);

  // Route, direct RBAC registry, and exact staffTabs parity preserved
  const r = resolvePortalRoute("/admin/reconciliation");
  assert.equal(r?.area, "admin");
  assert.equal(r?.view, "admin-reconciliation");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/reconciliation"], ["super_admin", "finance", "warehouse_admin"]);
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  for (const errCode of [
    "RECONCILIATION_FAKE_RESOLVE_FORBIDDEN",
    "RECONCILIATION_ACTION_INCOMPATIBLE",
    "RECONCILIATION_DISCREPANCY_TERMINAL",
    "RECONCILIATION_SOD_REQUIRED",
    "WAREHOUSE_SCOPE_DENIED",
    "CROSS_MERCHANT_DRIFT_DETECTED",
    "ENTITY_GRAPH_UNAVAILABLE",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});

test("T71-6 (Regressions): Outbound clock stop, escalation ticket, paid batch drift, expired export bundle & legacy refund/alloc", async () => {
  const cust = await createCustomer("reg-71");
  const ordId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const outItemId = randomUUID();
  const clockId = randomUUID();
  const batchId = randomUUID();
  const jobId = randomUUID();
  const roUnpaidId = randomUUID();
  const roZeroPaidId = randomUUID();
  const stmtZeroId = randomUUID();
  const piZeroId = randomUUID();
  const bundleId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'action_pending', 1, 2000, 'USD')`,
    [ordId, `QWR-${ordId.slice(0, 5).toUpperCase()}`, cust.orgId, cust.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, ordId, cust.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, location_id, unpack_status)
     VALUES ($1, $2, $3, $4, now(), 'checked_in', $5, 'contents_mapped')`,
    [pkgId, `P71R-${pkgId.slice(0, 5).toUpperCase()}`, cust.orgId, superAdmin1.userId, locA],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, NULL, $5, 'identified', 'good', 'outbound', now(), 'physical_unit', 'assigned_to_order')`,
    [outItemId, `S71OUT-${outItemId.slice(0, 5).toUpperCase()}`, cust.orgId, pkgId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO storage_custody_clocks (id, org_id, warehouse_item_id, order_id, order_line_id, clock_kind, status, locked_policy_snapshot, free_window_days, free_started_at, free_until_at)
     VALUES ($1, $2, $3, $4, $5, 'post_report_free', 'free_active', '{}'::jsonb, 15, now() - interval '2 days', now() + interval '13 days')`,
    [clockId, cust.orgId, outItemId, ordId, lineId],
  );

  // Paid dispatch batch referencing an open receivable obligation (should detect & sync to 'quoted')
  await pool.query(
    `INSERT INTO dispatch_batches (id, org_id, destination_snapshot, action, revision, state)
     VALUES ($1, $2, '{}'::jsonb, 'forward', 1, 'paid')`,
    [batchId, cust.orgId],
  );
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, order_id, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES
       ($1, $2, $3, 'domestic_freight', 'open', 'USD', 1500, $4, 'batch_block', $7, 'Unpaid freight', '未付运费'),
       ($5, $6, $3, 'overdue_storage', 'open', 'USD', 800, $4, 'zero_paid_alloc', $8, 'Zero paid drift', '已分摊未回写')`,
    [roUnpaidId, `OBU-${roUnpaidId.slice(0, 5).toUpperCase()}`, cust.orgId, ordId, roZeroPaidId, `OBZ-${roZeroPaidId.slice(0, 5).toUpperCase()}`, roUnpaidId, roZeroPaidId],
  );
  await pool.query(
    `INSERT INTO outbound_pick_pack_jobs (id, job_code, org_id, warehouse_id, dispatch_batch_id, exit_channel, destination_snapshot, status, active_receivable_ids, created_by)
     VALUES ($1, $2, $3, $4, $5, 'to_forwarder', '{}'::jsonb, 'pick_queued', ARRAY[$6]::uuid[], $7)`,
    [jobId, `PKJ-R71-${jobId.slice(0, 4).toUpperCase()}`, cust.orgId, whA, batchId, roUnpaidId, superAdmin1.userId],
  );

  // Allocation exists yet roZeroPaidId.paid_cents === 0
  await pool.query(
    `INSERT INTO billing_statements (id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id, total_cents, state, expires_at)
     VALUES ($1, $2, $3, 'USD', $4, $5, 800, 'open', now() + interval '1 day')`,
    [stmtZeroId, `STZ-${stmtZeroId.slice(0, 5).toUpperCase()}`, cust.orgId, legalEntityId, merchantStripeId],
  );
  await pool.query(
    `INSERT INTO billing_payment_intents (id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id, currency, amount_cents, state, idempotency_key)
     VALUES ($1, $2, $3, 'stripe', 'sandbox', $4, $5, 'USD', 800, 'succeeded', $6)`,
    [piZeroId, stmtZeroId, cust.orgId, merchantStripeId, legalEntityId, `iz-${piZeroId}`],
  );
  await pool.query(
    `INSERT INTO billing_payment_allocations (id, payment_intent_id, statement_id, obligation_id, org_id, merchant_instance_id, legal_entity_id, currency, allocated_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'USD', 800)`,
    [randomUUID(), piZeroId, stmtZeroId, roZeroPaidId, cust.orgId, merchantStripeId, legalEntityId],
  );

  // Legacy payment + over-refund (> payment amount) + expired export bundle
  const legCiId = randomUUID();
  const legPayId = randomUUID();
  const iqId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_quotes (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at)
     VALUES ($1, $2, 1, '{}'::jsonb, '{}'::jsonb, 1000, 'USD', now() + interval '1 day')`,
    [iqId, ordId],
  );
  await pool.query(
    `INSERT INTO charge_items (id, org_id, purpose, inspection_quote_id, amount_cents, currency, snapshot)
     VALUES ($1, $2, 'inspection', $3, 1000, 'USD', '{}'::jsonb)`,
    [legCiId, cust.orgId, iqId],
  );
  await pool.query(
    `INSERT INTO payments (id, charge_item_id, provider, amount_cents, currency, state, idempotency_key, merchant_instance_id)
     VALUES ($1, $2, 'stripe', 1000, 'USD', 'partially_refunded', $3, $4)`,
    [legPayId, legCiId, `leg-pay-${legPayId}`, merchantStripeId],
  );
  await pool.query(
    `INSERT INTO refunds (id, payment_id, source, amount_cents, reason, state, requested_by)
     VALUES ($1, $2, 'platform', 700, 'Part 1', 'succeeded', $3),
            ($4, $2, 'platform', 600, 'Part 2 over-refund', 'succeeded', $3)`,
    [randomUUID(), legPayId, superAdmin1.userId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO privacy_export_bundles (id, org_id, user_id, status, expires_at, created_by)
     VALUES ($1, $2, $3, 'ready', now() - interval '2 hours', $3)`,
    [bundleId, cust.orgId, cust.userId],
  );
  // Stored item with NULL location linked to order -> open_order_block + active device -> cross-links by device_code
  const expId = randomUUID();
  const nullLocItemId = randomUUID();
  const devCodeId = randomUUID();
  const devCodeStr = `CAM71C-${devCodeId.slice(0, 5).toUpperCase()}`;
  const jobCodeStr = `PKJ-R71-${jobId.slice(0, 4).toUpperCase()}`;
  await pool.query(`INSERT INTO expected_items (id, order_line_id, position, declared_fields) VALUES ($1, $2, 1, '{"name":"Block Check"}'::jsonb)`, [expId, lineId]);
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, NULL, $5, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [nullLocItemId, `S71NLC-${nullLocItemId.slice(0, 4).toUpperCase()}`, cust.orgId, pkgId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [randomUUID(), cust.orgId, lineId, expId, nullLocItemId],
  );
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, auth_generation, registered_by)
     VALUES ($1, $2, $3, 'camera', 'warehouse_owned', $4, 'approved', 1, $5)`,
    [devCodeId, devCodeStr, whA, sha256(`devc-${devCodeId}`), superAdmin1.userId],
  );

  await superAdmin1.client.fetch("/staff/admin/reconciliation/scan", { scope_org_id: cust.orgId }, "POST", 201);
  const regList = await superAdmin1.client.fetch("/staff/admin/reconciliation/discrepancies?status=open&limit=100");

  const outDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === outItemId && r.anomaly_code === "PHYSICAL_ITEM_DISPATCHED_WITHOUT_HANDOVER");
  const clkDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === clockId && r.anomaly_code === "CLOCK_ACTIVE_STORAGE_FOR_DISPATCHED_OR_GOLDEN_ITEM");
  const batchDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === batchId && r.anomaly_code === "PHYSICAL_BATCH_RELEASED_WITH_BLOCKING_OBLIGATION");
  const zeroPaidDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === roZeroPaidId && r.anomaly_code === "FINANCE_RECEIVABLE_PAID_MISMATCH");
  const legOverRefDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === legPayId && r.anomaly_code === "FINANCE_REFUND_EXCEEDS_PAYMENT");
  const bundleDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === bundleId && r.anomaly_code === "CLOCK_EXPIRED_EXPORT_BUNDLE_STILL_READY");
  const nullLocDisc = regList.body.rows.find((r: { primary_entity_id: string; anomaly_code: string }) => r.primary_entity_id === nullLocItemId && r.anomaly_code === "PHYSICAL_STORED_ITEM_MISSING_LOCATION");
  assert(outDisc && clkDisc && batchDisc && zeroPaidDisc && legOverRefDisc && bundleDisc && nullLocDisc, "All 7 injected regressions must be detected");

  // 1) stop_orphan_storage_clock passes 'reason' and verifies clean!
  const clkComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${clkDisc.id}/compensate`,
    { action_kind: "stop_orphan_storage_clock", reason: "Outbound item already left shelf" },
    "POST",
    200,
  );
  assert.equal(clkComp.body.outcome, "compensated_and_verified");

  // 2) create_support_escalation_ticket succeeds without missing column error & creates ticket_events
  const tkComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${outDisc.id}/compensate`,
    { action_kind: "create_support_escalation_ticket", reason: "Escalate outbound handover gap" },
    "POST",
    200,
  );
  assert(tkComp.body.compensation.after_snapshot.ticket_id);

  // 3) sync_batch_release_eligibility updates dispatch_batches.state = 'quoted' & verifies clean
  const bComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${batchDisc.id}/compensate`,
    { action_kind: "sync_batch_release_eligibility", reason: "Revert paid batch while freight unpaid" },
    "POST",
    200,
  );
  assert.equal(bComp.body.outcome, "compensated_and_verified");

  // 4) expire_stale_export_bundle transitions status='expired' & verifies clean
  const exComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${bundleDisc.id}/compensate`,
    { action_kind: "expire_stale_export_bundle", reason: "Expire overdue bundle" },
    "POST",
    200,
  );
  assert.equal(exComp.body.outcome, "compensated_and_verified");

  // 5) upward sync_receivable_paid_state resolves zeroPaidDisc (paid_cents=0 -> 800 'paid')
  const zeroPaidComp = await financeStaff.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${zeroPaidDisc.id}/compensate`,
    { action_kind: "sync_receivable_paid_state", reason: "Sync unpaid paid_cents up to succeeded allocation" },
    "POST",
    200,
  );
  assert.equal(zeroPaidComp.body.outcome, "compensated_and_verified");

  // 6) open_order_block creates order_blocks row on target order cleanly
  const blkComp = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${nullLocDisc.id}/compensate`,
    { action_kind: "open_order_block", reason: "Block order until stored item has bin assignment" },
    "POST",
    200,
  );
  assert.equal(blkComp.body.compensation.after_snapshot.order_block_opened_for, ordId);
  const blockRows = (await pool.query(`SELECT id FROM order_blocks WHERE order_id = $1 AND object_key = $2`, [ordId, `recon:${nullLocDisc.id}`])).rows;
  assert.equal(blockRows.length, 1);

  // 7) unacknowledged record_manual_exception without approved_by MUST fail 403 -> succeeds with superAdmin2.userId
  await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${legOverRefDisc.id}/compensate`,
    { action_kind: "record_manual_exception", reason: "Missing second approver" },
    "POST",
    403,
  );
  const manualOk = await superAdmin1.client.fetch(
    `/staff/admin/reconciliation/discrepancies/${legOverRefDisc.id}/compensate`,
    { action_kind: "record_manual_exception", reason: "Approved by second staff", approved_by: superAdmin2.userId },
    "POST",
    200,
  );
  assert.equal(manualOk.body.discrepancy.status, "superseded_exception");

  // 8) cross-links by non-UUID code/unknown id must NOT crash with 22P02
  const stGraph = await financeStaff.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=statement&entity_id=ST-UNKNOWN-999`, undefined, "GET", 404);
  assert.equal(stGraph.body.error.code, "NOT_FOUND");
  const discGraph = await superAdmin1.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=discrepancy&entity_id=${bundleDisc.discrepancy_code}`);
  assert.equal(discGraph.body.summary.discrepancy_code, bundleDisc.discrepancy_code);
  const devGraph = await whAdminA.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=device&entity_id=${devCodeStr}`);
  assert.equal(devGraph.body.summary.device_code, devCodeStr);
  const jobGraph = await whAdminA.client.fetch(`/staff/admin/reconciliation/cross-links?entity_type=dispatch_batch&entity_id=${jobCodeStr}`);
  assert(jobGraph.body.links.some((l: { type: string }) => l.type === "outbound_pick_pack_job"));
});

test("T71-7 (Regressions): Fail-closed warehouse_admin without scope, merchant Cartesian & secondary test exclusion", async () => {
  const unscopedWhAdmin = await createStaff(["warehouse_admin"], "whunscoped-71", true, []);
  await unscopedWhAdmin.client.fetch("/staff/admin/reconciliation/scan", {}, "POST", 403);
  const unscopedList = await unscopedWhAdmin.client.fetch("/staff/admin/reconciliation/discrepancies");
  assert.equal(unscopedList.body.total, 0);

  // whAdminA cannot run finance_merchant or region_address scans (403)
  await whAdminA.client.fetch("/staff/admin/reconciliation/scan", { dimensions: ["finance_merchant"] }, "POST", 403);
  await whAdminA.client.fetch("/staff/admin/reconciliation/scan", { dimensions: ["region_address"] }, "POST", 403);

  // Merchant summary avoids Cartesian product when 2 payment_settlements + 2 refunds exist on one payment & excludes secondary test order
  const baselineSum = await financeStaff.client.fetch("/staff/admin/reconciliation/merchant-currency?include_test=0");
  const bBase = baselineSum.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantStripeId && b.currency === "USD");
  const cust = await createCustomer("cart-71");
  const prodOrd = randomUUID();
  const testOrd = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency, is_test)
     VALUES ($1, $2, $3, $4, 'closed', 1, 5000, 'USD', false),
            ($5, $6, $3, $4, 'closed', 1, 4400, 'USD', true)`,
    [prodOrd, `QWCR-${prodOrd.slice(0, 5)}`, cust.orgId, cust.userId, testOrd, `QWCT-${testOrd.slice(0, 5)}`],
  );
  const iqP = randomUUID();
  const ciP = randomUUID();
  const payP = randomUUID();
  await pool.query(`INSERT INTO inspection_quotes (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at) VALUES ($1, $2, 1, '{}'::jsonb, '{}'::jsonb, 5000, 'USD', now() + interval '1 day')`, [iqP, prodOrd]);
  await pool.query(`INSERT INTO charge_items (id, org_id, purpose, inspection_quote_id, amount_cents, currency, snapshot) VALUES ($1, $2, 'inspection', $3, 5000, 'USD', '{}'::jsonb)`, [ciP, cust.orgId, iqP]);
  await pool.query(`INSERT INTO payments (id, charge_item_id, provider, amount_cents, currency, state, idempotency_key, merchant_instance_id) VALUES ($1, $2, 'stripe', 5000, 'USD', 'partially_refunded', $3, $4)`, [payP, ciP, `cart-pay-${payP}`, merchantStripeId]);
  await pool.query(
    `INSERT INTO payment_settlements (provider_transaction_id, payment_id, gross_minor, fee_minor, net_minor, currency)
     VALUES ($1, $2, 2500, 100, 2400, 'USD'), ($3, $2, 2500, 100, 2400, 'USD')`,
    [`tx1-${payP}`, payP, `tx2-${payP}`],
  );
  await pool.query(
    `INSERT INTO refunds (id, payment_id, source, amount_cents, reason, state, requested_by)
     VALUES ($1, $2, 'platform', 300, 'R1', 'succeeded', $3), ($4, $2, 'platform', 200, 'R2', 'succeeded', $3)`,
    [randomUUID(), payP, superAdmin1.userId, randomUUID()],
  );

  // Secondary payment intent on testOrd should be excluded when include_test=0
  const testRoId = randomUUID();
  const testStmtId = randomUUID();
  const testPiId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (id, obligation_no, org_id, purpose, state, currency, amount_cents, legal_entity_id, merchant_instance_id, order_id, source_ref_type, source_ref_id, description_en, description_zh)
     VALUES ($1, $2, $3, 'domestic_freight', 'paid', 'USD', 4400, $4, $5, $6, 'test_sec', $7, 'Test sec', '测试二次支付')`,
    [testRoId, `OBTS-${testRoId.slice(0, 5)}`, cust.orgId, legalEntityId, merchantStripeId, testOrd, testRoId],
  );
  await pool.query(
    `INSERT INTO billing_statements (id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id, total_cents, state, expires_at)
     VALUES ($1, $2, $3, 'USD', $4, $5, 4400, 'paid', now() + interval '1 day')`,
    [testStmtId, `STTS-${testStmtId.slice(0, 5)}`, cust.orgId, legalEntityId, merchantStripeId],
  );
  await pool.query(`INSERT INTO billing_statement_items (id, statement_id, obligation_id, org_id, amount_cents) VALUES ($1, $2, $3, $4, 4400)`, [randomUUID(), testStmtId, testRoId, cust.orgId]);
  await pool.query(
    `INSERT INTO billing_payment_intents (id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id, currency, amount_cents, state, idempotency_key)
     VALUES ($1, $2, $3, 'stripe', 'sandbox', $4, $5, 'USD', 4400, 'succeeded', $6)`,
    [testPiId, testStmtId, cust.orgId, merchantStripeId, legalEntityId, `its-${testPiId}`],
  );

  const prodSum = await financeStaff.client.fetch("/staff/admin/reconciliation/merchant-currency?include_test=0");
  const allSum = await financeStaff.client.fetch("/staff/admin/reconciliation/merchant-currency?include_test=1");
  const bProd = prodSum.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantStripeId && b.currency === "USD");
  const bAll = allSum.body.buckets.find((b: { merchant_instance_id: string; currency: string }) => b.merchant_instance_id === merchantStripeId && b.currency === "USD");
  assert.equal(bAll.secondary_gross_cents - bProd.secondary_gross_cents, 4400, "Secondary test-order payment intent must be excluded by default");
  assert.equal(bProd.legacy_gross_cents - bBase.legacy_gross_cents, 5000, "No Cartesian inflation on legacy payment gross");
  assert.equal(bProd.gateway_fee_cents - bBase.gateway_fee_cents, 200, "Exact sum of 2 settlement fees without refund join multiplication");
  assert.equal(bProd.settled_net_cents - bBase.settled_net_cents, 4800, "Exact sum of 2 settlement net amounts");
  assert.equal(bProd.refunded_cents - bBase.refunded_cents, 500, "Exact sum of 2 refunds without settlement join multiplication");
});
