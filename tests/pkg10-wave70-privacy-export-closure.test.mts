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
const { pool, transaction } = await import("../packages/db");
const { findReceivingProfiles } = await import("../packages/core/common");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { executePrivacyRequest, processPrivacyExportBundleIsolated } = await import("../packages/core/privacy-closure");
const { workOnce } = await import("../packages/core/worker");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

class Client {
  jar = new Map<string, string>();
  async fetchRaw(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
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
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 600)})`);
    return { status: res.status, headers: res.headers, buffer: buf };
  }
  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const raw = await this.fetchRaw(reqPath, body, method, expected, key);
    const text = raw.buffer.toString("utf8");
    const data = text ? JSON.parse(text) : {};
    return { status: raw.status, headers: raw.headers, body: data };
  }
  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = ${withMfa ? "now()" : "NULL"} WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
  async reauthCustomer() {
    const start = await this.fetch("/auth/reauth/start", {}, "POST", 202);
    await this.fetch("/auth/reauth/verify", { challenge_id: start.body.challenge_id, code: start.body.demo_code }, "POST", 200);
  }
  sessionSecret(): string {
    return this.jar.get("session") ?? "";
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

async function createCustomer(prefix: string, locale: "en-US" | "zh-CN" = "en-US") {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW70${userId.slice(0, 6).toUpperCase()}`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, $3, 'active')`, [userId, `Customer ${prefix}`, locale]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, rCode],
  );
  await pool.query(
    `INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status, rotation_reason)
     VALUES ($1, $2, $3, 'active', 'Test seed allocation') ON CONFLICT (receiving_code) DO NOTHING`,
    [orgId, userId, rCode],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId, email, receivingCode: rCode };
}

let superAdmin1: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let warehouseId: string;
let locId: string;
let legalEntityId: string;
let merchantId: string;
let offerRef: { offer_id: string; category_id: string; template_version_id: string };

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  superAdmin1 = await createStaff(["super_admin"], "sa1-233");
  superAdmin2 = await createStaff(["super_admin"], "sa2-233");
  supportStaff = await createStaff(["support"], "sup-233", false);

  warehouseId = randomUUID();
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, timezone)
     VALUES ($1, 'SZ70', '深圳 70 测试仓', 'Shenzhen 70 Test Hub', 'active', 'Asia/Shanghai')`,
    [warehouseId],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, warehouse_id, code, zone, active, capacity)
     VALUES ($1, $2, 'P-70-01', 'post_inspection', true, 100)`,
    [locId, warehouseId],
  );

  const existingMerchant = (
    await pool.query<{ id: string; legal_entity_id: string }>(
      `SELECT id, legal_entity_id FROM merchant_instances WHERE provider = 'stripe' AND is_primary_for_new_orders = true AND status = 'accepting_new' LIMIT 1`,
    )
  ).rows[0];
  if (existingMerchant) {
    merchantId = existingMerchant.id;
    legalEntityId = existingMerchant.legal_entity_id;
  } else {
    legalEntityId = randomUUID();
    merchantId = randomUUID();
    await pool.query(
      `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, contact_email, service_address, status)
       VALUES ($1, 'HK70', 'company', 'QC Warehouse', 'QC Warehouse Ltd', 'HK', 'finance@qcw.test', 'Hong Kong', 'active')`,
      [legalEntityId],
    );
    await pool.query(
      `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, is_primary_for_new_orders, status)
       VALUES ($1, 'STRIPE-HK-70', 'stripe', 'sandbox', $2, 'acct_test_70', 'ZA****8870', true, 'accepting_new')`,
      [merchantId, legalEntityId],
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

async function stoppedStoragePeriod(orgId: string, itemId: string, orderId: string | null, legacyCredit = false) {
  const clock = randomUUID(), segment = randomUUID();
  await pool.query(
    `INSERT INTO storage_custody_clocks (id, org_id, warehouse_item_id, order_id, clock_kind, status, locked_policy_snapshot, free_window_days,
       free_started_at, free_until_at, stopped_at, accrued_cycles, accrued_gross_cents, waived_cents)
     VALUES ($1,$2,$3,$4,'post_report_free','dispatched_stopped','{}',15,now()-interval '20 days',now()-interval '5 days',now(),1,50,$5)`,
    [clock, orgId, itemId, orderId, legacyCredit ? 50 : 0],
  );
  await pool.query(
    `INSERT INTO storage_billing_segments (id, clock_id, org_id, warehouse_item_id, billing_mode, tier_code, unit_rate_cents, effective_from, change_reason, created_by)
     VALUES ($1, $2, $3, $4, 'per_item', 'standard_apparel', 50, now() - interval '5 days', 'Test segment', $5)`,
    [segment, clock, orgId, itemId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO storage_fee_accruals (clock_id, segment_id, org_id, warehouse_item_id, accrual_period_key, entry_kind, cycle_index, cycle_started_at, cycle_ended_at, billing_mode, tier_code, unit_rate_cents, quantity_units, amount_cents, waived_by, reason)
     VALUES ($1,$2,$3,$4,'cycle-1','accrual',1,now()-interval '5 days',now()-interval '4 days','per_item','standard_apparel',50,1,50,NULL,'Test accrual')`,
    [clock, segment, orgId, itemId],
  );
  if (legacyCredit) {
    // Old same-key credit, even with actor and reason, has no allocation event.
    await pool.query(
      `INSERT INTO storage_fee_accruals (clock_id, segment_id, org_id, warehouse_item_id, accrual_period_key, entry_kind, cycle_index, cycle_started_at, cycle_ended_at, billing_mode, tier_code, unit_rate_cents, quantity_units, amount_cents, waived_by, reason)
       SELECT clock_id,segment_id,org_id,warehouse_item_id,accrual_period_key,'waiver',cycle_index,cycle_started_at,cycle_ended_at,
              billing_mode,tier_code,unit_rate_cents,quantity_units,-amount_cents,$2,'Staff waiver'
         FROM storage_fee_accruals WHERE clock_id=$1 AND entry_kind='accrual'`,
      [clock, superAdmin1.userId],
    );
  }
  return clock;
}

test("T70-1 (F02 / T143): Unified obligations parity across export, requests & closure; zero-fee passes; restrict mode preserves settlement", async () => {
  // 1) Clean no-business customer closes immediately after reauth & invalidates session
  const cleanCust = await createCustomer("clean-70");
  const cleanObs = await cleanCust.client.fetch("/me/privacy/obligations");
  assert.equal(cleanObs.body.can_close_immediately, true);
  assert.equal(cleanObs.body.blocking_obligations.length, 0);
  await cleanCust.client.reauthCustomer();
  const closedClean = await cleanCust.client.fetch("/me/account/close", {}, "POST", 200);
  assert.equal(closedClean.body.closed, true);
  await cleanCust.client.fetch("/me", undefined, "GET", 401);

  // 2) Zero-fee authorized obligation, completed outbound pack/handover job, and fully waived storage accrual do NOT block closure
  const zeroFeeCust = await createCustomer("zfee-70");
  const zfId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       free_authorization, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES ($1, $2, $3, 'customer_reinspection', 'open', 'USD', 0, true, $4::jsonb, 'rework_zero', $5, 'Zero fee rework', '零费用复测')`,
    [zfId, `OB-ZF-${Date.now().toString().slice(-6)}`, zeroFeeCust.orgId, JSON.stringify({ authorized_by: superAdmin1.userId }), zfId],
  );
  // [P1-1] Completed dispatch batch + pack job + handed-over carton MUST NOT block closure
  const zfOrdId = randomUUID();
  const zfPkgId = randomUUID();
  const zfItemId = randomUUID();
  const zfBatchId = randomUUID();
  const zfPackId = randomUUID();
  const zfCartonId = randomUUID();
  const zfCartonDispatchId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'closed', 1, 1500, 'USD')`,
    [zfOrdId, `QWZF${Date.now().toString().slice(-6)}`, zeroFeeCust.orgId, zeroFeeCust.userId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, unpack_status)
     VALUES ($1, $2, $3, $4, now(), 'checked_in', 'contents_mapped')`,
    [zfPkgId, `PZF-${zfPkgId.slice(0, 5).toUpperCase()}`, zeroFeeCust.orgId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'dispatched', now(), 'physical_unit', 'assigned_to_order')`,
    [zfItemId, `ITZF-${zfItemId.slice(0, 5).toUpperCase()}`, zeroFeeCust.orgId, zfPkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO dispatch_batches (id, org_id, destination_snapshot, action, revision, state)
     VALUES ($1, $2, '{}'::jsonb, 'return', 1, 'completed')`,
    [zfBatchId, zeroFeeCust.orgId],
  );
  await pool.query(
    `INSERT INTO outbound_pick_pack_jobs (id, job_code, org_id, warehouse_id, dispatch_batch_id, exit_channel, destination_snapshot, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'to_forwarder', '{}'::jsonb, 'quoted_pending_payment', $6)`,
    [zfPackId, `PKJ-ZF-${zfPackId.slice(0, 6).toUpperCase()}`, zeroFeeCust.orgId, warehouseId, zfBatchId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO outbound_pick_pack_cartons (id, job_id, batch_id, org_id, carton_no, carton_index, item_ids, actual_weight_g, length_cm, width_cm, height_cm, volume_cbm, internal_label_code)
     VALUES ($1, $2, $3, $4, $5, 1, ARRAY[$6]::uuid[], 500, 10, 10, 10, 0.001, $7)`,
    [zfCartonId, zfPackId, zfBatchId, zeroFeeCust.orgId, `OUT-ZF-${zfCartonId.slice(0, 6).toUpperCase()}`, zfItemId, `LBL-ZF-${zfCartonId.slice(0, 6).toUpperCase()}`],
  );
  const zfShipmentId = randomUUID();
  const zfTrack = `SFZF${zfCartonId.slice(0, 8).toUpperCase()}`;
  await pool.query(
    `INSERT INTO shipments (id, batch_id, weight_g, state, packed_media_ids, carrier_code, tracking_norm, shipped_at, handed_by)
     VALUES ($1, $2, 500, 'delivered', ARRAY[]::uuid[], 'sf', $3, now(), $4)`,
    [zfShipmentId, zfBatchId, zfTrack, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO outbound_carton_dispatches (
       id, job_id, batch_id, carton_id, org_id, warehouse_id, dispatch_state,
       carrier_code, tracking_norm, shipment_id, handed_over_at, handed_over_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'handed_over', 'sf', $7, $8, now(), $9)`,
    [zfCartonDispatchId, zfPackId, zfBatchId, zfCartonId, zeroFeeCust.orgId, warehouseId, zfTrack, zfShipmentId, superAdmin1.userId],
  );
  // [P1-2] A fully waived period must pass, with the actual MFA-approved
  // allocation. Its positive entry alone must block even after handover.
  const zfClockId = await stoppedStoragePeriod(zeroFeeCust.orgId, zfItemId, zfOrdId);
  const positive = (await zeroFeeCust.client.fetch("/me/privacy/obligations")).body;
  assert.equal(positive.can_close_immediately, false);
  assert.equal(positive.counts.unpaid_charges, 1);
  assert.equal(positive.counts.storage_ledgers_pending_review, 0);
  await superAdmin1.client.fetch(`/staff/storage/clocks/${zfClockId}/waive`, {
    amount_cents: 50, reason: "Staff waiver of the original period",
  });
  const zfObs = await zeroFeeCust.client.fetch("/me/privacy/obligations");
  assert.equal(zfObs.body.can_close_immediately, true);
  assert.equal(zfObs.body.zero_fee_authorized_count, 1);
  assert.equal(zfObs.body.counts.unpaid_charges, 0);
  assert.equal(zfObs.body.counts.storage_ledgers_pending_review, 0);
  await zeroFeeCust.client.reauthCustomer();
  const zfClose = await zeroFeeCust.client.fetch("/me/account/close", {}, "POST", 200);
  assert.equal(zfClose.body.closed, true);

  // 3) Customer with active order, stored item, unpaid receivable & open ticket -> parity across all endpoints + restrict blocks new orders only
  const busy = await createCustomer("busy-70");
  const ordId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'closed', 1, 2500, 'USD')`,
    [ordId, `QW70${Date.now().toString().slice(-6)}`, busy.orgId, busy.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, ordId, busy.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, unpack_status)
     VALUES ($1, $2, $3, $4, now(), 'checked_in', 'contents_mapped')`,
    [pkgId, `P70-${pkgId.slice(0, 5).toUpperCase()}`, busy.orgId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [itemId, `ITM70-${itemId.slice(0, 5).toUpperCase()}`, busy.orgId, pkgId, locId, randomUUID()],
  );
  const roId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       order_id, legal_entity_id, merchant_instance_id, source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES ($1, $2, $3, 'overdue_storage', 'open', 'USD', 900, false, $4, $5, $6, 'storage_test', $7, 'Storage balance due', '待结超期仓储费')`,
    [roId, `OB-U-${roId.slice(0, 6).toUpperCase()}`, busy.orgId, ordId, legalEntityId, merchantId, roId],
  );

  // Even when order state is 'closed', stored item + unpaid receivable + open after-sales ticket MUST ALL block closure identically across endpoints!
  const tk = await busy.client.fetch("/me/support/cases", { subject: "Open question", message: "Still checking garment sizing" }, "POST", 201);
  const obRes = await busy.client.fetch("/me/privacy/obligations");
  const expRes = await busy.client.fetch("/me/privacy/export");
  const reqRes = await busy.client.fetch("/me/privacy/requests", { kind: "deletion", note: "Close when ready" }, "POST", 201);

  assert.equal(obRes.body.can_close_immediately, false);
  assert.equal(expRes.body.retention_exceptions.can_close_immediately, false);
  assert.equal(reqRes.body.retention_exceptions.can_close_immediately, false);
  assert.deepEqual(
    obRes.body.blocking_obligations.map((b: { category: string }) => b.category).sort(),
    expRes.body.obligations.blocking_obligations.map((b: { category: string }) => b.category).sort(),
  );
  assert(obRes.body.blocking_obligations.some((b: { category: string }) => b.category === "stored_items"));
  assert(obRes.body.blocking_obligations.some((b: { category: string }) => b.category === "unpaid_fees_and_statements"));
  assert(obRes.body.blocking_obligations.some((b: { category: string }) => b.category === "open_after_sales_tickets"));

  // Restricted mode freezes new orders/carts while keeping obligations/settlement/support available, and close stays 409 until obligations clear
  await busy.client.reauthCustomer();
  const restricted = await busy.client.fetch("/me/account/restrict", { reason: "Pause new orders pending closure" }, "POST", 200);
  assert.equal(restricted.body.status, "restricted");
  assert.equal(restricted.body.service_restriction_status, "restricted");
  assert.equal(restricted.body.user_status, "active");

  // [P1-4] Creating new orders & carts is blocked 403 ACCOUNT_SERVICE_RESTRICTED, while billing statement creation & support stay enabled
  const blockedOrder = await busy.client.fetch(
    "/orders",
    {
      lines: [{ offer_id: offerRef.offer_id, category_id: offerRef.category_id, template_version_id: offerRef.template_version_id, quantity: 1 }],
    },
    "POST",
    403,
  );
  assert.equal(blockedOrder.body.error.code, "ACCOUNT_SERVICE_RESTRICTED");
  const blockedCart = await busy.client.fetch("/me/commerce/carts", {}, "POST", 403);
  assert.equal(blockedCart.body.error.code, "ACCOUNT_SERVICE_RESTRICTED");
  const settleStmt = await busy.client.fetch("/me/billing/statements", { obligation_ids: [roId] }, "POST", 201);
  assert(settleStmt.body.statement?.id);

  await busy.client.fetch(
    "/me/support/cases",
    { subject: "Post-restrict check", message: "Can still inspect obligations" },
    "POST",
    201,
  );
  await busy.client.fetch("/me/account/close", {}, "POST", 409);
  assert(tk.body.id);
});

test("T70-2 (F02 / T54): 10-state privacy queue, ticket-close guard, withdraw, redacted export & private async bundle lifecycle", async () => {
  const c = await createCustomer("exp-70");
  // Seed a public support case WITH a STRICTLY INTERNAL secret note, internal draft, and legal hold note check
  const cCase = await c.client.fetch("/me/support/cases", { subject: "Zipper inquiry", message: "Public customer inquiry text" }, "POST", 201);
  await supportStaff.client.fetch(`/staff/tickets/${cCase.body.id}/events`, { kind: "claim", revision: 1 }, "POST", 200);
  const SECRET_NOTE = "STRICT-INTERNAL-STAFF-NOTE-DO-NOT-EXPORT-7099";
  await supportStaff.client.fetch(
    `/staff/tickets/${cCase.body.id}/events`,
    { kind: "internal_note", revision: 2, body: SECRET_NOTE },
    "POST",
    200,
  );
  // [P2-5] State_change events must also never be mixed into public_ticket_messages
  const STATE_CHANGE_MARKER = "INTERNAL-STATE-CHANGE-MARKER-7099";
  await pool.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, visibility, body)
     VALUES ($1, $2, 'system', NULL, 'state_change', 'public', $3)`,
    [randomUUID(), cCase.body.id, STATE_CHANGE_MARKER],
  );

  // Instant redacted export MUST NOT contain internal staff note or non-message state_change events
  const instantExp = await c.client.fetch("/me/privacy/export");
  const serialized = JSON.stringify(instantExp.body);
  assert(!serialized.includes(SECRET_NOTE), "Internal note leaked into customer privacy export!");
  assert(!serialized.includes(STATE_CHANGE_MARKER), "Non-message event leaked into public_ticket_messages!");
  assert(serialized.includes("Public customer inquiry text"));
  assert(instantExp.body.excluded_categories_notice.length >= 3);

  // Submit formal privacy request WITHOUT prior reauth -> enters identity_verification_pending
  const pReq = await c.client.fetch("/me/privacy/requests", { kind: "export", note: "Formal GDPR export copy" }, "POST", 201);
  assert.equal(pReq.body.privacy_status, "identity_verification_pending");

  // Closing linked privacy_share ticket MUST NEVER mark the formal privacy request as completed!
  await supportStaff.client.fetch(`/staff/tickets/${pReq.body.ticket_id}/events`, { kind: "claim", revision: 1 }, "POST", 200);
  await supportStaff.client.fetch(
    `/staff/tickets/${pReq.body.ticket_id}/events`,
    { kind: "resolve", revision: 2, body: "Closing support ticket thread only" },
    "POST",
    200,
  );
  const qAfterTicketResolve = await c.client.fetch("/me/privacy/requests");
  const tracked = qAfterTicketResolve.body.requests.find((r: { id: string }) => r.id === pReq.body.request_id);
  assert.equal(tracked.status, "identity_verification_pending", "Closing ticket MUST NOT close or complete privacy_requests");

  // Customer verifies identity -> transitions out of identity_verification_pending, then withdraws cleanly
  await c.client.reauthCustomer();
  const verified = await c.client.fetch(`/me/privacy/requests/${pReq.body.request_id}/verify-identity`, {}, "POST", 200);
  assert.equal(verified.body.status, "received");
  const withdrawn = await c.client.fetch(
    `/me/privacy/requests/${pReq.body.request_id}/withdraw`,
    { reason: "No longer needed" },
    "POST",
    200,
  );
  assert.equal(withdrawn.body.status, "withdrawn");

  // Async private export bundle: queue -> workOnce() builds archive -> download & verify SHA-256 -> revoke blocks further download (410)
  const queuedBundle = await c.client.fetch("/me/privacy/exports", { expires_hours: 12 }, "POST", 201);
  const bundleId = String(queuedBundle.body.bundle.id);
  assert.equal(queuedBundle.body.bundle.status, "queued");
  while (await workOnce()) {
    // process outbox & privacy export bundle
  }
  const bundleList = await c.client.fetch("/me/privacy/exports");
  const readyBundle = bundleList.body.export_bundles.find((b: { id: string }) => b.id === bundleId);
  assert.equal(readyBundle.status, "ready");
  assert(readyBundle.payload_sha256);

  const dl = await c.client.fetchRaw(`/me/privacy/exports/${bundleId}/download?token=${encodeURIComponent(queuedBundle.body.download_token)}`, undefined, "GET", 200);
  assert.equal(sha256(dl.buffer), readyBundle.payload_sha256);
  assert(!dl.buffer.toString("utf8").includes(SECRET_NOTE));

  await c.client.fetch(`/me/privacy/exports/${bundleId}/revoke`, {}, "POST", 200);
  await c.client.fetchRaw(`/me/privacy/exports/${bundleId}/download`, undefined, "GET", 410);

  // [P2-1] Simulated SQL/generation failure uses SAVEPOINT recovery and cleanly saves status = 'failed'
  const failBundleRes = await c.client.fetch("/me/privacy/exports", { expires_hours: 12 }, "POST", 201);
  const failBundleId = String(failBundleRes.body.bundle.id);
  const failedBundleOut = await processPrivacyExportBundleIsolated(failBundleId, { simulateFailure: "Simulated export fault" });
  assert.equal(failedBundleOut.failed, true);
  assert.equal(failedBundleOut.bundle.status, "failed");

  // [P2-2] Expired download persists status = 'expired' durably in PostgreSQL when returning 410
  const expBundleRes = await c.client.fetch("/me/privacy/exports", { expires_hours: 12 }, "POST", 201);
  const expBundleId = String(expBundleRes.body.bundle.id);
  await processPrivacyExportBundleIsolated(expBundleId);
  await pool.query(`UPDATE privacy_export_bundles SET expires_at = now() - interval '1 hour' WHERE id = $1`, [expBundleId]);
  await c.client.fetchRaw(`/me/privacy/exports/${expBundleId}/download?token=${encodeURIComponent(expBundleRes.body.download_token)}`, undefined, "GET", 410);
  const expBundleRow = (await pool.query<{ status: string }>(`SELECT status FROM privacy_export_bundles WHERE id = $1`, [expBundleId])).rows[0]!;
  assert.equal(expBundleRow.status, "expired", "Expired bundle download MUST persist status = 'expired'");
});

test("T70-3 (F02 / AI21 / CAP27): SoD+MFA approval, per-category execution, report/hold media protection & partial-failure retry recovery", async () => {
  const c = await createCustomer("exec-70");
  // Seed WhatsApp contact, address book, AI translation queue+cache, report shares, payment link, draft, cited report object + unreferenced temp object
  const waContactId = randomUUID();
  await pool.query(
    `INSERT INTO customer_whatsapp_contacts (
       id, user_id, org_id, e164_phone_ciphertext, masked_phone, country_code, phone_hash,
       verification_status, consent_status, consent_purpose, consent_policy_version, consent_granted_at, verified_at
     ) VALUES ($1, $2, $3, $4, '+86***7001', '+86', $5, 'verified', 'granted', 'order_and_billing', 'privacy-v5.1', now(), now())`,
    [waContactId, c.userId, c.orgId, Buffer.from("cipher-7001"), sha256("+8613800007001")],
  );
  const snapId = randomUUID();
  await pool.query(
    `INSERT INTO address_snapshots (
       id, org_id, owner_user_id, purpose, recipient_name, contact_phone_raw,
       detail_address, market_scope, parse_status, domestic_deliverable, confirmed_by, confirmed_at
     ) VALUES ($1, $2, $3, 'freight_forwarder', 'Zhang San', '13800007001', 'No. 18 Test Rd', 'cn_mainland', 'structured', true, $3, now())`,
    [snapId, c.orgId, c.userId],
  );
  await pool.query(
    `INSERT INTO customer_address_book (
       id, org_id, owner_user_id, address_type, nickname, recipient_name, contact_phone_raw,
       detail_address, market_scope, parse_status, latest_snapshot_id, status, created_by, updated_by
     ) VALUES ($1, $2, $3, 'freight_forwarder', 'Home', 'Zhang San', '13800007001', 'No. 18 Test Rd', 'cn_mainland', 'structured', $4, 'active', $3, $3)`,
    [randomUUID(), c.orgId, c.userId, snapId],
  );
  // Seed report-cited storage_object vs unreferenced storage_object
  const citedObjId = randomUUID();
  const unrefObjId = randomUUID();
  const ordId = randomUUID();
  const lineId = randomUUID();
  const reportId = randomUUID();
  const factVerId = randomUUID();
  const variantId = randomUUID();
  const renderJobId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'closed', 1, 2000, 'USD')`,
    [ordId, `QWE70${ordId.slice(0, 5).toUpperCase()}`, c.orgId, c.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, ordId, c.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO storage_objects (
       id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose,
       visibility, original_filename, declared_mime, detected_mime, size_bytes,
       expected_sha256, verified_sha256, status, is_immutable, variant_kind, created_by, verified_at
     ) VALUES
       ($1, 'local_postgres_fallback', 'qcw-private', 'rep/cited-70.pdf', $3, $4, 'report_pdf', 'private', 'rep.pdf', 'application/pdf', 'application/pdf', 128, $5, $5, 'ready', true, 'report_pdf', $4, now()),
       ($2, 'local_postgres_fallback', 'qcw-private', 'temp/unref-70.jpg', $3, $4, 'temp_upload', 'private', 'unref.jpg', 'image/jpeg', 'image/jpeg', 64, $6, $6, 'ready', true, 'original', $4, now())`,
    [citedObjId, unrefObjId, c.orgId, c.userId, sha256("cited"), sha256("unref")],
  );
  await pool.query(`INSERT INTO private_files (key, data, mime) VALUES ('temp/unref-70.jpg', $1, 'image/jpeg')`, [Buffer.from("temp")]);
  await pool.query(
    `INSERT INTO report_business_reports (id, org_id, order_id, order_line_id, report_kind, report_code, current_fact_version, created_by)
     VALUES ($1, $2, $3, $4, 'product_inspection', $5, 1, $6)`,
    [reportId, c.orgId, ordId, lineId, `RB-70-${reportId.slice(0, 6).toUpperCase()}`, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO report_fact_versions (
       id, business_report_id, org_id, fact_version, schema_version, generator_version,
       template_semantic_version, facts, fact_hash, report_locale_set, primary_report_locale, locale_set_source, status, created_by
     ) VALUES ($1, $2, $3, 1, '1.0', '1.0', '1.0', '{}'::jsonb, $4, ARRAY['en-US'], 'en-US', 'order_commercial_snapshot', 'frozen', $5)`,
    [factVerId, reportId, c.orgId, sha256("f70"), superAdmin1.userId],
  );
  const anyTpl = (
    await pool.query<{ template_id: string; version_id: string }>(
      `SELECT template_id, id AS version_id FROM report_template_versions LIMIT 1`,
    )
  ).rows[0];
  if (anyTpl) {
    await pool.query(
      `INSERT INTO report_language_variants (
         id, business_report_id, fact_version_id, org_id, locale, template_id, template_version_id, source_locale, status, content_hash, created_by
       ) VALUES ($1, $2, $3, $4, 'en-US', $5, $6, 'en-US', 'published', $7, $8)`,
      [variantId, reportId, factVerId, c.orgId, anyTpl.template_id, anyTpl.version_id, sha256("v70"), superAdmin1.userId],
    );
    await pool.query(
      `INSERT INTO report_render_jobs (
         id, business_report_id, fact_version_id, variant_id, org_id, locale, template_version_id, artifact_kind, status, triggered_by
       ) VALUES ($1, $2, $3, $4, $5, 'en-US', $6, 'pdf', 'completed', $7)`,
      [renderJobId, reportId, factVerId, variantId, c.orgId, anyTpl.version_id, superAdmin1.userId],
    );
    await pool.query(
      `INSERT INTO report_render_artifacts (
         id, org_id, business_report_id, fact_version_id, variant_id, render_job_id, template_version_id,
         locale, artifact_kind, source_document_hash, output_sha256, storage_object_id, byte_length, renderer_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'en-US', 'pdf', $8, $8, $9, 128, '1.0')`,
      [randomUUID(), c.orgId, reportId, factVerId, variantId, renderJobId, anyTpl.version_id, sha256("art70"), citedObjId],
    );
  }

  // Seed business report share & AI translation cache/job for org:c.orgId
  const bShareId = randomUUID();
  const relId = randomUUID();
  await pool.query(
    `INSERT INTO report_publish_releases (
       id, org_id, business_report_id, fact_version_id, order_id, release_code, release_kind,
       delivered_locales, delivered_locale_key, fact_hash, bundle_sha256, published_variants_manifest, published_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'initial_delivery', ARRAY['en-US'], 'en-US', $7, $7, '{}'::jsonb, $8)`,
    [relId, c.orgId, reportId, factVerId, ordId, `REL-70-${relId.slice(0, 6).toUpperCase()}`, sha256("rel70"), superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO business_report_shares (
       id, org_id, business_report_id, release_id, token_hash, token_preview, allowed_locales, expires_at, created_by
     ) VALUES ($1, $2, $3, $4, $5, 'shr70', ARRAY['en-US'], now() + interval '7 days', $6)`,
    [bShareId, c.orgId, reportId, relId, sha256(`bsh-${bShareId}`), c.userId],
  );

  // Submit formal erasure request -> review -> enforce SoD (same super_admin blocked 403) -> independent superAdmin2 approves
  await c.client.reauthCustomer();
  const erasureReq = await c.client.fetch("/me/privacy/requests", { kind: "erasure_closure", note: "Close and erase eligible data" }, "POST", 201);
  const reqId = String(erasureReq.body.request_id);
  const reviewRes = await superAdmin1.client.fetch(
    `/staff/privacy/requests/${reqId}/review`,
    { note: "Obligations cleared; impact inspected" },
    "POST",
    200,
  );
  assert.equal(reviewRes.body.request.status, "approval_pending");

  // Self-approval MUST fail 403 SELF_REVIEW_FORBIDDEN
  await superAdmin1.client.fetch(`/staff/privacy/requests/${reqId}/approve`, { note: "Self approve" }, "POST", 403);
  await superAdmin2.client.fetch(`/staff/privacy/requests/${reqId}/approve`, { note: "Independent SoD MFA approval" }, "POST", 200);

  // Simulate partial cleanup failure on notifications_and_whatsapp -> status MUST become failed_retryable (never fake completed)
  const failedExec = await transaction((tx) =>
    executePrivacyRequest(
      tx,
      { id: superAdmin2.userId, kind: "staff", roles: ["super_admin"] },
      reqId,
      { close_account_if_eligible: true },
      sha256(superAdmin2.client.sessionSecret()),
      { failTaskCategory: "notifications_and_whatsapp" },
    ),
  );
  assert.equal(failedExec.request.status, "failed_retryable");
  const failedTask = failedExec.tasks.find((t: { task_category: string }) => t.task_category === "notifications_and_whatsapp");
  assert.equal(failedTask.status, "failed");

  // Retry cleanly via API -> completes cleanup & closes account as 'partially_retained' (because cited report PDF + external checklist retained lawfully!)
  const retryExec = await superAdmin2.client.fetch(`/staff/privacy/requests/${reqId}/execute`, { close_account_if_eligible: true }, "POST", 200);
  assert.equal(retryExec.body.request.status, "partially_retained");

  // Verify customer closed, WA withdrawn, address book redacted, cited object SAFE ('ready'), unref object archived ('archived')
  const userAfter = (await pool.query<{ status: string; display_name: string | null }>(`SELECT status, display_name FROM users WHERE id = $1`, [c.userId])).rows[0]!;
  assert.equal(userAfter.status, "closed");
  assert.equal(userAfter.display_name, null);
  const waAfter = (await pool.query<{ consent_status: string; verification_status: string }>(`SELECT consent_status, verification_status FROM customer_whatsapp_contacts WHERE id = $1`, [waContactId])).rows[0]!;
  assert.equal(waAfter.consent_status, "withdrawn");
  assert.equal(waAfter.verification_status, "revoked");
  const addrAfter = (await pool.query<{ recipient_name: string; status: string }>(`SELECT recipient_name, status FROM customer_address_book WHERE org_id = $1`, [c.orgId])).rows[0]!;
  assert.equal(addrAfter.recipient_name, "REDACTED");
  assert.equal(addrAfter.status, "archived");
  const bShareAfter = (await pool.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM business_report_shares WHERE id = $1`, [bShareId])).rows[0]!;
  assert(bShareAfter.revoked_at !== null);

  if (anyTpl) {
    const objs = (await pool.query<{ id: string; status: string }>(`SELECT id, status FROM storage_objects WHERE id = ANY($1::uuid[])`, [[citedObjId, unrefObjId]])).rows;
    assert.equal(objs.find((o) => o.id === citedObjId)?.status, "ready", "Report-cited PDF MUST remain protected");
    assert.equal(objs.find((o) => o.id === unrefObjId)?.status, "archived", "Unreferenced temp upload MUST be archived");
  }

  // Manual external checklist task completes cleanly via MFA endpoint
  const manualTask = retryExec.body.tasks.find((t: { task_category: string }) => t.task_category === "external_processors_manual_checklist");
  const manualDone = await superAdmin2.client.fetch(
    `/staff/privacy/requests/${reqId}/tasks/${manualTask.id}/manual-complete`,
    { completion_note: "Confirmed Stripe/Resend suppression & backup expiry window.", external_ref: "EXT-PRIV-70" },
    "POST",
    200,
  );
  assert.equal(manualDone.body.status, "completed");

  // [P2-3] Rectification request MUST NOT wipe customer_address_book
  const rectCust = await createCustomer("rect-70");
  const rectSnapId = randomUUID();
  await pool.query(
    `INSERT INTO address_snapshots (
       id, org_id, owner_user_id, purpose, recipient_name, contact_phone_raw,
       detail_address, market_scope, parse_status, domestic_deliverable, confirmed_by, confirmed_at
     ) VALUES ($1, $2, $3, 'freight_forwarder', 'Li Si', '13900007002', 'Keep Address 88', 'cn_mainland', 'structured', true, $3, now())`,
    [rectSnapId, rectCust.orgId, rectCust.userId],
  );
  await pool.query(
    `INSERT INTO customer_address_book (
       id, org_id, owner_user_id, address_type, nickname, recipient_name, contact_phone_raw,
       detail_address, market_scope, parse_status, latest_snapshot_id, status, created_by, updated_by
     ) VALUES ($1, $2, $3, 'freight_forwarder', 'RectKeep', 'Li Si', '13900007002', 'Keep Address 88', 'cn_mainland', 'structured', $4, 'active', $3, $3)`,
    [randomUUID(), rectCust.orgId, rectCust.userId, rectSnapId],
  );
  await rectCust.client.reauthCustomer();
  const rectReq = await rectCust.client.fetch("/me/privacy/requests", { kind: "rectification", note: "Correct typo in nickname" }, "POST", 201);
  await superAdmin1.client.fetch(`/staff/privacy/requests/${rectReq.body.request_id}/review`, { note: "Rectification review" }, "POST", 200);
  await superAdmin2.client.fetch(`/staff/privacy/requests/${rectReq.body.request_id}/approve`, { note: "Approve rectification" }, "POST", 200);
  // [P2-4] After approval, re-review MUST be blocked 409 PRIVACY_REQUEST_TERMINAL
  await superAdmin1.client.fetch(`/staff/privacy/requests/${rectReq.body.request_id}/review`, { note: "Should be blocked" }, "POST", 409);
  const rectExec = await superAdmin2.client.fetch(`/staff/privacy/requests/${rectReq.body.request_id}/execute`, {}, "POST", 200);
  assert.equal(rectExec.body.request.status, "completed");
  const rectAddr = (await pool.query<{ recipient_name: string; status: string }>(`SELECT recipient_name, status FROM customer_address_book WHERE org_id = $1`, [rectCust.orgId])).rows[0]!;
  assert.equal(rectAddr.recipient_name, "Li Si");
  assert.equal(rectAddr.status, "active");

  // [P1-3] Partial-retention erasure with open obligations MUST NOT delete media or wipe OCR raw_text
  const openObCust = await createCustomer("obmed-70");
  const openObRoId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       source_ref_type, source_ref_id, description_en, description_zh
     ) VALUES ($1, $2, $3, 'overdue_storage', 'open', 'USD', 500, false, 'ob_med', $4, 'Open storage', '未结仓储')`,
    [openObRoId, `OB-MED-${Date.now().toString().slice(-6)}`, openObCust.orgId, openObRoId],
  );
  const protectedObjId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (
       id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose,
       visibility, original_filename, declared_mime, detected_mime, size_bytes,
       expected_sha256, verified_sha256, status, is_immutable, variant_kind, created_by, verified_at
     ) VALUES ($1, 'local_postgres_fallback', 'qcw-private', 'temp/open-ob-70.jpg', $2, $3, 'temp_upload', 'private', 'open.jpg', 'image/jpeg', 'image/jpeg', 64, $4, $4, 'ready', true, 'original', $3, now())`,
    [protectedObjId, openObCust.orgId, openObCust.userId, sha256("open-ob")],
  );
  await openObCust.client.reauthCustomer();
  const openObReq = await openObCust.client.fetch("/me/privacy/requests", { kind: "erasure_closure", note: "Review partial retention" }, "POST", 201);
  await superAdmin1.client.fetch(
    `/staff/privacy/requests/${openObReq.body.request_id}/review`,
    { allow_partial_retention_review: true, note: "Proceed with partial retention review" },
    "POST",
    200,
  );
  await superAdmin2.client.fetch(`/staff/privacy/requests/${openObReq.body.request_id}/approve`, { note: "Approve partial review" }, "POST", 200);
  const openObExec = await superAdmin2.client.fetch(`/staff/privacy/requests/${openObReq.body.request_id}/execute`, { close_account_if_eligible: true }, "POST", 200);
  assert.equal(openObExec.body.request.status, "partially_retained");
  const medTaskRow = openObExec.body.tasks.find((t: { task_category: string }) => t.task_category === "media_and_ocr_retention_check");
  assert.equal(medTaskRow.status, "retained_legal_exception");
  const openObObjAfter = (await pool.query<{ status: string }>(`SELECT status FROM storage_objects WHERE id = $1`, [protectedObjId])).rows[0]!;
  assert.equal(openObObjAfter.status, "ready", "Open obligations MUST protect media from archival/deletion");

  // [P2-4] Pending manual task MUST reject /manual-complete (409 INVALID_STATE)
  const pendingPrivReq = await openObCust.client.fetch("/me/privacy/requests", { kind: "access_export", note: "Pending task guard test" }, "POST", 201);
  await superAdmin1.client.fetch(`/staff/privacy/requests/${pendingPrivReq.body.request_id}/review`, {}, "POST", 200);
  const pendTasks = (await superAdmin1.client.fetch(`/staff/privacy/requests/${pendingPrivReq.body.request_id}`)).body.tasks;
  const pendManual = pendTasks.find((t: { task_category: string }) => t.task_category === "external_processors_manual_checklist");
  await superAdmin2.client.fetch(
    `/staff/privacy/requests/${pendingPrivReq.body.request_id}/tasks/${pendManual.id}/manual-complete`,
    { completion_note: "Premature manual completion before execute" },
    "POST",
    409,
  );
});

test("T70-4 (F08 / T98): 55000 triggers, zero-PII tombstones & simulated backup rollback replay prevents resurrection", async () => {
  const c = await createCustomer("tomb-70");
  // Create report share + payment link + AI cache entry for org
  const ordId = randomUUID();
  const lineId = randomUUID();
  const reportId = randomUUID();
  const factVerId = randomUUID();
  const relId = randomUUID();
  const shareId = randomUUID();
  const stmtId = randomUUID();
  const linkId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency)
     VALUES ($1, $2, $3, $4, 'closed', 1, 1500, 'USD')`,
    [ordId, `QWT70${ordId.slice(0, 5).toUpperCase()}`, c.orgId, c.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, ordId, c.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO report_business_reports (id, org_id, order_id, order_line_id, report_kind, report_code, current_fact_version, created_by)
     VALUES ($1, $2, $3, $4, 'product_inspection', $5, 1, $6)`,
    [reportId, c.orgId, ordId, lineId, `RB-T70-${reportId.slice(0, 5).toUpperCase()}`, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO report_fact_versions (
       id, business_report_id, org_id, fact_version, schema_version, generator_version,
       template_semantic_version, facts, fact_hash, report_locale_set, primary_report_locale, locale_set_source, status, created_by
     ) VALUES ($1, $2, $3, 1, '1.0', '1.0', '1.0', '{}'::jsonb, $4, ARRAY['en-US'], 'en-US', 'order_commercial_snapshot', 'frozen', $5)`,
    [factVerId, reportId, c.orgId, sha256("ft70"), superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO report_publish_releases (
       id, org_id, business_report_id, fact_version_id, order_id, release_code, release_kind,
       delivered_locales, delivered_locale_key, fact_hash, bundle_sha256, published_variants_manifest, published_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'initial_delivery', ARRAY['en-US'], 'en-US', $7, $7, '{}'::jsonb, $8)`,
    [relId, c.orgId, reportId, factVerId, ordId, `REL-T70-${relId.slice(0, 5).toUpperCase()}`, sha256("rt70"), superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO business_report_shares (
       id, org_id, business_report_id, release_id, token_hash, token_preview, allowed_locales, expires_at, created_by
     ) VALUES ($1, $2, $3, $4, $5, 'tomb70', ARRAY['en-US'], now() + interval '7 days', $6)`,
    [shareId, c.orgId, reportId, relId, sha256(`sh-tomb-${shareId}`), c.userId],
  );
  await pool.query(
    `INSERT INTO billing_statements (id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id, total_cents, state, expires_at)
     VALUES ($1, $2, $3, 'USD', $4, $5, 1500, 'cancelled', now() + interval '7 days')`,
    [stmtId, `ST-T70-${stmtId.slice(0, 6).toUpperCase()}`, c.orgId, legalEntityId, merchantId],
  );
  const linkSecret = sha256(`pl-${linkId}`);
  await pool.query(
    `INSERT INTO billing_payment_links (
       id, link_code, org_id, statement_id, statement_version, token_hash, token_prefix, token_hmac, state, expires_at, issued_by
     ) VALUES ($1, $2, $3, $4, 1, $5, 'tomb70p', $6, 'active', now() + interval '3 days', $7)`,
    [linkId, `PL-T70-${linkId.slice(0, 5).toUpperCase()}`, c.orgId, stmtId, linkSecret, sha256(`hmac-${linkId}`), c.userId],
  );

  await c.client.reauthCustomer();
  await c.client.fetch("/me/account/close", {}, "POST", 200);

  // Tombstones contain ZERO customer email / PII strings and reject DELETE (55000)
  const tombRows = (
    await pool.query<{ entity_type: string; details: unknown }>(
      `SELECT entity_type, details FROM recovery_revocation_tombstones WHERE entity_id = ANY($1::uuid[])`,
      [[c.userId, c.orgId, shareId, linkId]],
    )
  ).rows;
  assert(tombRows.length >= 4);
  assert(!JSON.stringify(tombRows).includes(c.email));

  await assert.rejects(() => pool.query(`DELETE FROM recovery_revocation_tombstones`), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(() => pool.query(`DELETE FROM privacy_export_bundles`), (e: { code?: string }) => e.code === "55000");

  // Simulate stale pre-closure backup resurrection: artificially flip user status back to 'active', session un-revoked, payment link 'active'
  await pool.query(`UPDATE users SET status = 'active' WHERE id = $1`, [c.userId]);
  await pool.query(`UPDATE sessions SET revoked_at = NULL WHERE user_id = $1`, [c.userId]);
  await pool.query(`UPDATE billing_payment_links SET state = 'active', revoked_at = NULL WHERE id = $1`, [linkId]);

  const replayRes = await superAdmin1.client.fetch("/staff/admin/media/recovery/replay-tombstones", {}, "POST", 200);
  assert(replayRes.body.customer_closures_enforced >= 1);
  assert(replayRes.body.payment_links_revoked >= 1);

  const uPost = (await pool.query<{ status: string }>(`SELECT status FROM users WHERE id = $1`, [c.userId])).rows[0]!;
  assert.equal(uPost.status, "closed");
  const lPost = (await pool.query<{ state: string }>(`SELECT state FROM billing_payment_links WHERE id = $1`, [linkId])).rows[0]!;
  assert.equal(lPost.state, "revoked");
  await c.client.fetch("/me", undefined, "GET", 401);
});

test("T70-5 (F06 / T98): Receiving code non-reuse, MFA controlled rotation & bilingual privacy error keys", async () => {
  const custA = await createCustomer("rot-a-70");
  const custB = await createCustomer("rot-b-70");
  const oldCode = custA.receivingCode;

  // MFA controlled rotation preserves old code for in-transit lookup and assigns new active code
  const rotated = await superAdmin1.client.fetch(
    `/staff/admin/customers/${custA.orgId}/receiving-code/rotate`,
    { reason: "Suspected receiving code leak on external carton", in_transit_grace_days: 180 },
    "POST",
    200,
  );
  const newCode = String(rotated.body.active_code.receiving_code);
  assert.notEqual(newCode, oldCode);

  const oldMatches = await transaction((tx) => findReceivingProfiles(tx, oldCode));
  const newMatches = await transaction((tx) => findReceivingProfiles(tx, newCode));
  assert.equal(oldMatches.length, 1);
  assert.equal(oldMatches[0].org_id, custA.orgId);
  assert.equal(newMatches.length, 1);
  assert.equal(newMatches[0].org_id, custA.orgId);

  // Close custA cleanly -> re-registering same email starts onboarding for brand-new account with brand-new receiving code
  await custA.client.reauthCustomer();
  await custA.client.fetch("/me/account/close", {}, "POST", 200);
  const freshClient = new Client();
  const otpStart = await freshClient.fetch("/auth/otp/request", { email: custA.email }, "POST", 202);
  const otpVerify = await freshClient.fetch("/auth/otp/verify", { challenge_id: otpStart.body.challenge_id, code: otpStart.body.demo_code }, "POST", 200);
  assert.equal(otpVerify.body.state, "onboarding");

  // Cross-tenant privacy request & export revocation blocked 403/404
  const reqA = (
    await pool.query<{ id: string }>(
      `INSERT INTO privacy_requests (public_no, user_id, org_id, request_kind, status, requested_by)
       VALUES ($1, $2, $3, 'access_export', 'received', $2) RETURNING id`,
      [`PRV-XT${custB.userId.slice(0, 6).toUpperCase()}`, custB.userId, custB.orgId],
    )
  ).rows[0]!;
  await custB.client.fetch("/me/privacy/requests", undefined, "GET", 200);
  const bundleB = await custB.client.fetch("/me/privacy/exports", {}, "POST", 201);
  await custB.client.fetchRaw(`/me/privacy/requests/${reqA.id}/withdraw`, {}, "POST", 200);

  const custC = await createCustomer("other-70");
  await custC.client.fetchRaw(`/me/privacy/exports/${bundleB.body.bundle.id}/revoke`, {}, "POST", 403);

  for (const errCode of [
    "PRIVACY_REQUEST_TERMINAL",
    "PRIVACY_REVIEW_REQUIRED",
    "PRIVACY_IDENTITY_UNVERIFIED",
    "PRIVACY_NOT_APPROVED",
    "PRIVACY_EXPORT_REVOKED",
    "PRIVACY_EXPORT_EXPIRED",
    "PRIVACY_EXPORT_NOT_READY",
    "ACCOUNT_CLOSED",
    "RECEIVING_CODE_EXHAUSTED",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});

// PAGE-M38 uses real role-scoped responses. The render check complements the
// integration requests below; it does not stand in for a browser walkthrough.
async function renderPrivacyCase(view: Record<string, any>, staff: {userId: string}, role: string) {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PrivacyCase } = await import("../app/admin-privacy-desk");
  return renderToStaticMarkup(createElement(PrivacyCase, {
    actor: { id: staff.userId, roles: [role] }, data: view, l: (zh: string) => zh, refresh: () => {},
  }));
}

test("T70-6 PAGE-M38: session-bound verification, support review, independent MFA, private export and revocation", async () => {
  const { resolvePortalRoute, canOpenStaffPage, staffTabs } = await import("../packages/core/portal-routes");
  const route = resolvePortalRoute("/admin/privacy");
  assert(route && route.area === "admin" && route.view === "admin");
  assert(staffTabs("admin", ["super_admin"]).some(([path]) => path === "/admin/privacy"));
  for (const role of ["support", "super_admin"]) assert(canOpenStaffPage("/admin/privacy", route, [role]));
  for (const role of ["finance", "receiver", "warehouse_admin"]) assert(!canOpenStaffPage("/admin/privacy", route, [role]));
  const c = await createCustomer("desk-export");
  const other = await createCustomer("other-owner");
  const finance = await createStaff(["finance"], "pf70");
  const noMfaAdmin = await createStaff(["super_admin"], "nm70", false);
  await c.client.reauthCustomer();
  const secondSession = new Client();
  await secondSession.loginEmail(c.email, false);
  const filed = (await secondSession.fetch("/me/privacy/requests", { kind: "access_export", note: "Private archive" }, "POST", 201)).body;
  assert.equal(filed.privacy_status, "identity_verification_pending");
  const url = "/staff/privacy/requests/" + filed.request_id;
  await secondSession.fetch("/me/privacy/requests/"+filed.request_id+"/verify-identity", {}, "POST", 403);
  await other.client.fetch("/me/privacy/exports", {request_id:filed.request_id}, "POST", 403);
  await finance.client.fetch("/staff/privacy/requests", undefined,"GET",403);
  await finance.client.fetch(url, undefined, "GET", 403);
  await c.client.fetch(url, undefined, "GET", 403);
  const results = (await supportStaff.client.fetch("/staff/privacy/requests?page=1&q="+c.receivingCode)).body;
  assert.equal(results.total, 1);
  assert.equal(results.rows[0].public_no, filed.public_no);
  assert(results.rows[0].reply_due_at);
  await supportStaff.client.fetch(url+"/review", {mark_identity_verified:true}, "POST", 409);
  await c.client.fetch("/me/privacy/requests/"+filed.request_id+"/verify-identity", {});
  await supportStaff.client.fetch(url+"/review", { note:"Customer reauthentication verified" });
  const pending = (await supportStaff.client.fetch(url)).body;
  const supportMarkup = await renderPrivacyCase(pending, supportStaff, "support");
  assert.match(supportMarkup,/等待另一位有权超管/);
  assert(!supportMarkup.includes("独立批准（需 MFA）"));
  assert((await renderPrivacyCase(pending,superAdmin1,"super_admin")).includes("独立批准（需 MFA）"));
  await supportStaff.client.fetch(url+"/approve", {}, "POST", 403);
  await noMfaAdmin.client.fetch(url+"/approve", {}, "POST", 403);
  await superAdmin1.client.fetch(url+"/approve", { note:"Owner and scope verified" });
  await superAdmin2.client.fetch(url+"/approve", { note:"Duplicate approval" }, "POST", 409);
  await supportStaff.client.fetch(url+"/execute", {}, "POST", 403);
  await noMfaAdmin.client.fetch(url+"/execute", {}, "POST", 403);
  await superAdmin1.client.fetch(url+"/execute", {close_account_if_eligible:false});
  await superAdmin1.client.fetch(url+"/execute", {}, "POST", 409);
  for(let i=0; i<80 && await workOnce(); i++) { /* consume the real private archive queue */ }
  const ownerView = JSON.stringify((await c.client.fetch("/me/privacy/requests")).body);
  assert(!/review_note|approval_note|Customer reauthentication verified|Owner and scope verified|identity_verification_method|error_summary/.test(ownerView));
  const bundles = (await c.client.fetch("/me/privacy/exports")).body.export_bundles.filter((b: any)=>b.request_id===filed.request_id);
  assert.equal(bundles.length,1);
  const bundle = bundles[0];
  assert.equal(bundle.status,"ready");
  const summary = (await supportStaff.client.fetch(url)).body;
  assert.equal(summary.archives[0].status,"ready");
  assert(!/private_file_key|token_hash|download_token|private_files/.test(JSON.stringify(summary)));
  const download = "/me/privacy/exports/"+bundle.id+"/download";
  await other.client.fetchRaw(download,undefined,"GET",403);
  await superAdmin1.client.fetchRaw(download,undefined,"GET",403);
  await supportStaff.client.fetchRaw(download,undefined,"GET",403);
  const archive = await c.client.fetchRaw(download);
  assert.equal(sha256(archive.buffer),bundle.payload_sha256);
  assert.equal(archive.headers.get("cache-control"),"no-store");
  await c.client.fetch("/me/privacy/exports/"+bundle.id+"/revoke",{});
  await c.client.fetchRaw(download,undefined,"GET",410);
  const seen = (await superAdmin1.client.fetch(url)).body;
  assert.equal(seen.archives[0].status,"revoked");
  assert.equal(seen.archives[0].download_count,1);
  assert(!JSON.stringify(seen).includes(c.email));
});

test("T70-7 PAGE-M38: a new charge forces review; clearing it cannot broaden a partial approval into closure", async () => {
  const c = await createCustomer("privacy-limit");
  const finance = await createStaff(["finance"],"pf-limit");
  const filed=(await c.client.fetch("/me/privacy/requests",{kind:"erasure_closure",note:"Controlled review"},"POST",201)).body;
  const url="/staff/privacy/requests/"+filed.request_id;
  await supportStaff.client.fetch(url+"/review",{mark_identity_verified:true,identity_verification_method:"Isolated review fixture",note:"Initial check"});
  const fee=(await finance.client.fetch("/staff/billing/obligations",{
    org_id:c.orgId,purpose:"packing_handling",amount_cents:327,merchant_instance_id:merchantId,legal_entity_id:legalEntityId,
    description_en:"Pending packing charge",description_zh:"未结包装费",
  },"POST",201)).body;
  await superAdmin1.client.fetch(url+"/approve",{note:"Cannot ignore new charge"},"POST",409);
  const blocked=(await supportStaff.client.fetch(url+"/review",{note:"Check outstanding work"})).body;
  assert.equal(blocked.request.status,"obligations_blocking");
  assert.equal(blocked.live_obligations.counts.unpaid_charges,1);
  const markup=await renderPrivacyCase((await supportStaff.client.fetch(url)).body,supportStaff,"support");
  assert.match(markup,/未结实际应收/);
  await supportStaff.client.fetch(url+"/review",{allow_partial_retention_review:true,note:"Retain settlement access"});
  await superAdmin1.client.fetch(url+"/approve",{note:"Only limited scope"});
  await finance.client.fetch("/staff/billing/obligations/"+fee.id+"/free-authorization",{kind:"goodwill_waiver",reason:"Approved synthetic fee waiver"});
  const eligible=(await supportStaff.client.fetch(url)).body;
  assert(eligible.live_obligations.can_close_immediately);
  assert(eligible.request.impact_snapshot.retention_only);
  await superAdmin1.client.fetch(url+"/execute",{close_account_if_eligible:true});
  const limited=(await supportStaff.client.fetch(url)).body;
  assert.equal(limited.request.account_status,"active");
  assert.equal(limited.request.status,"partially_retained");
  assert(!limited.revocations.some((r: any)=>["customer_account_closure","privacy_deidentification"].includes(r.entity_type)));
  await c.client.fetch("/me");
});

test("T70-8 PAGE-M38: valid closure records scoped revocations; the ticket is not an approval", async () => {
  const c=await createCustomer("privacy-close");
  await c.client.reauthCustomer();
  const filed=(await c.client.fetch("/me/privacy/requests",{kind:"erasure_closure",note:"Close synthetic account"},"POST",201)).body;
  const url="/staff/privacy/requests/"+filed.request_id;
  await superAdmin1.client.fetch(url+"/execute",{close_account_if_eligible:true},"POST",409);
  await supportStaff.client.fetch(url+"/review",{note:"No open custody or money"});
  await superAdmin1.client.fetch(url+"/approve",{note:"Independent scope confirmation"});
  await superAdmin1.client.fetch(url+"/execute",{close_account_if_eligible:true});
  await c.client.fetch("/me",undefined,"GET",401);
  const outcome=(await supportStaff.client.fetch(url)).body;
  assert.equal(outcome.request.account_status,"closed");
  const recorded=outcome.revocations.map((r: any)=>r.entity_type);
  for(const type of ["customer_account_closure","customer_session_revocation","privacy_deidentification"]) assert(recorded.includes(type));
  assert(outcome.revocations.every((r: any)=>!r.entity_id && !r.details && !r.reason));
  assert((await renderPrivacyCase(outcome,supportStaff,"support")).includes("撤销记录与恢复保护"));
});

test("T70-9 PAGE-M38: late funds block closure independently of staff ticket state until a complete original refund", async () => {
  const c=await createCustomer("late-refund");
  const finance=await createStaff(["finance"],"pf-return");
  const fee=(await finance.client.fetch("/staff/billing/obligations",{
    org_id:c.orgId,purpose:"packing_handling",amount_cents:414,merchant_instance_id:merchantId,legal_entity_id:legalEntityId,
    description_en:"Pending shipment",description_zh:"待寄件费用",
  },"POST",201)).body;
  const {statement}=(await c.client.fetch("/me/billing/statements",{obligation_ids:[fee.id]},"POST",201)).body;
  const {intent}=(await c.client.fetch("/me/billing/statements/"+statement.id+"/checkout",{provider:"stripe"})).body;
  await finance.client.fetch("/staff/billing/statements/"+statement.id+"/cancel",{reason:"Canceled pending packaging"});
  await finance.client.fetch("/staff/billing/obligations/"+fee.id+"/free-authorization",{kind:"goodwill_waiver",reason:"Service waived after cancellation"});
  const receipt=(await c.client.fetch("/me/billing/intents/"+intent.id+"/demo-pay",{})).body;
  assert(receipt.reconciled_only);
  const due=async()=> (await c.client.fetch("/me/privacy/obligations")).body;
  const open=await due();
  assert.equal(open.counts.unpaid_charges,0);
  assert.equal(open.counts.unallocated_receipts,1);
  assert(!open.can_close_immediately);
  const filed=(await c.client.fetch("/me/privacy/requests",{kind:"deletion",note:"Check remaining money"},"POST",201)).body;
  const check=async()=> (await supportStaff.client.fetch("/staff/privacy/requests/"+filed.request_id)).body;
  assert.equal(filed.privacy_status,"obligations_blocking");
  assert((await check()).live_obligations.blocking_obligations.some((b:any)=>b.category==="unallocated_receipts"));
  for(const amount of [114,300]) {
    const {refund}=(await finance.client.fetch("/staff/billing/intents/"+intent.id+"/refunds",
      {amount_cents:amount,reason:"Return unapplied payment"},"POST",201)).body;
    await superAdmin1.client.fetch("/staff/billing/refunds/"+refund.id+"/decision",
      {revision:refund.revision,decision:"approve",reason:"Original booking verified"});
    for(let i=0; i<60 && await workOnce();i++) { /* drain isolated charges */ }
    assert.equal((await due()).counts.unallocated_receipts,amount===114?1:0);
  }
  assert.equal((await check()).live_obligations.counts.unallocated_receipts,0);
  assert.equal((await due()).counts.pending_refunds,0);
  assert.equal((await due()).counts.open_after_sales_tickets,1,"Cash settlement must not close an independent support case");
});

test("T70-10: an unverified historic storage adjustment blocks account closure without claiming a debt", async () => {
  const c = await createCustomer("storage-review");
  const pkg = randomUUID(), item = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state, unpack_status)
     VALUES ($1,$2,$3,$4,now(),'checked_in','contents_mapped')`,
    [pkg, `P70R-${pkg.slice(0, 8).toUpperCase()}`, c.orgId, superAdmin1.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1,$2,$3,$4,$5,$6,'identified','good','dispatched',now(),'physical_unit','assigned_to_order')`,
    [item, `I70R-${item.slice(0, 8).toUpperCase()}`, c.orgId, pkg, locId, randomUUID()],
  );
  assert.equal((await c.client.fetch("/me/privacy/obligations")).body.can_close_immediately, true);
  await stoppedStoragePeriod(c.orgId, item, null, true);
  const obs = (await c.client.fetch("/me/privacy/obligations")).body;
  assert.equal(obs.can_close_immediately, false);
  assert.equal(obs.counts.unpaid_charges, 0);
  assert.equal(obs.counts.storage_ledgers_pending_review, 1);
  assert.equal(obs.blocking_obligations.length, 1);
  const block = obs.blocking_obligations[0];
  assert.equal(block.category, "storage_ledgers_pending_review");
  assert.equal(block.reason_code, "STORAGE_LEDGER_REVIEW_REQUIRED");
  assert.equal(block.count, 1);
  assert.deepEqual(block.sample_ids, []);
  assert.match(block.summary_zh, /待核不代表欠费/);
  assert.match(block.summary_en, /not a payment request/);
  const exp = (await c.client.fetch("/me/privacy/export")).body;
  assert.equal(exp.retention_exceptions.unpaid_charges, 0);
  assert.equal(exp.retention_exceptions.storage_ledgers_pending_review, 1);
  assert.deepEqual(exp.obligations.blocking_obligations, [block]);
  await c.client.reauthCustomer();
  const denied = await c.client.fetch("/me/account/close", {}, "POST", 409);
  assert.equal(denied.body.error.code, "ACCOUNT_HAS_ACTIVE_OBLIGATIONS");
  await c.client.fetch("/me");
  const filed = (await c.client.fetch("/me/privacy/requests", { kind: "deletion" }, "POST", 201)).body;
  assert.equal(filed.privacy_status, "obligations_blocking");
  assert.deepEqual(filed.obligations.blocking_obligations, [block]);
  const detail = (await supportStaff.client.fetch(`/staff/privacy/requests/${filed.request_id}`)).body;
  assert.equal(detail.live_obligations.counts.unpaid_charges, 0);
  assert.equal(detail.request.account_status, "active");
  assert.match(await renderPrivacyCase(detail, supportStaff, "support"), /待核不代表欠费/);
  const other = await createCustomer("storage-review-other");
  assert.equal((await other.client.fetch("/me/privacy/obligations")).body.can_close_immediately, true);
});
