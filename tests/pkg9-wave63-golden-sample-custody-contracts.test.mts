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
const { runGoldenCustodyExpiryAndReminderSweep } = await import("../packages/core/golden-custody");
const { openOrUpdateSecondaryBillingDispute, resolveSecondaryBillingDispute, settleSecondaryBillingIntent } = await import("../packages/core/unified-receivables");
const { workOnce } = await import("../packages/core/worker");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { customerTabs, resolvePortalRoute, staffTabs, canOpenStaffPage } = await import("../packages/core/portal-routes");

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

async function createStaff(roles: string[], prefix: string, allowedWarehouses?: string[], withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if (allowedWarehouses) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
      [userId, `EMP63-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `Customer ${prefix}`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW63${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

const fullAcks = {
  terms_accepted: true,
  scope_limitations_accepted: true,
  storage_policy_accepted: true,
  no_aql_certification_accepted: true,
};

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let reviewerNoMfa: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let whAdminNoMfa: Awaited<ReturnType<typeof createStaff>>;
let whAdminB: Awaited<ReturnType<typeof createStaff>>;
let supportA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
let locPostId: string;
let locVaultId: string;
let tShirtId: string;
let merchantId: string;

before(async () => {
  const actual = await pool.query<{ name: string }>(`SELECT current_database() AS name`);
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query(`DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])`, [
    ["admin", "receiving", "inspector", "reviewer"].map((n) => `${n}@qcw.test`),
  ]);

  whAId = randomUUID();
  whBId = randomUUID();
  locPostId = randomUUID();
  locVaultId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $3, '深圳63确认样主仓', 'Shenzhen W63 Golden Hub', 'active', true, true, true, true),
            ($2, $4, '杭州63隔离仓', 'Hangzhou W63 Isolated Hub', 'active', true, true, true, true)`,
    [whAId, whBId, `WH63A-${whAId.slice(0, 4)}`, `WH63B-${whBId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $3, 'post_inspection', 500, true, $5),
            ($2, $4, 'reference', 200, true, $5)`,
    [locPostId, locVaultId, `PST63-${locPostId.slice(0, 4)}`, `VLT63-${locVaultId.slice(0, 4)}`, whAId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-228", [whAId, whBId], true);
  reviewerA = await createStaff(["reviewer"], "rev-228", [whAId], true);
  reviewerNoMfa = await createStaff(["reviewer"], "revnm-228", [whAId], false);
  inspectorA = await createStaff(["inspector"], "insp-228", [whAId], true);
  whAdminA = await createStaff(["warehouse_admin"], "wha-228", [whAId], true);
  whAdminNoMfa = await createStaff(["warehouse_admin"], "whnm-228", [whAId], false);
  whAdminB = await createStaff(["warehouse_admin"], "whb-228", [whBId], true);
  supportA = await createStaff(["support"], "sup-228", [whAId], true);
  custA = await createCustomer("custA-228");
  custB = await createCustomer("custB-228");

  // Publish catalog knowledge, measurement templates, pricing book & reference_match capability
  await superAdmin.client.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await superAdmin.client.fetch(
    "/staff/admin/capabilities",
    { code: "measurement_tool_w63", method: "calibrated_laser_tape" },
    "POST",
    200,
  );
  await reviewerA.client.fetch(`/staff/admin/capabilities/${capTool.body.id}/approve`, {}, "POST", 200);

  const { body: modList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    { ids: modList.items.map((m: { id: string }) => m.id), public_sellable: true, note: "Publish W63" },
    "POST",
    200,
  );
  const { body: mtList } = await superAdmin.client.fetch("/staff/admin/measurement-templates");
  await reviewerA.client.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    { ids: (mtList.templates ?? []).map((t: { id: string }) => t.id), note: "Publish W63 MT" },
    "POST",
    200,
  );
  const { body: ptList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items.filter((p: { category_slug: string }) => p.category_slug === "apparel").map((p: { id: string }) => p.id);
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    { ids: apparelPts, public_sellable: true, note: "Publish apparel PTs W63" },
    "POST",
    200,
  );

  const { body: booksRes } = await superAdmin.client.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book);
  await superAdmin.client.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "submit W63" }, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "publish W63" }, "POST", 200);

  // Legal Entity + Stripe Primary Merchant + Dispatch Policy for Warehouse A
  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W63-HK",
      entity_type: "company",
      public_trade_name: "QCW Wave63 HK",
      legal_name: "QCW Wave63 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W63-01",
      contact_email: "w63@qcw.test",
      service_address: "Suite 63, Kowloon, Hong Kong",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leRes.body.id}/activate`, { is_default_for_new_orders: true, reason: "Activate W63 LE" });
  const mRes = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w63-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leRes.body.id,
      external_account_id: "acct_w63_sandbox",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6301",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantId = mRes.body.id;
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w63" });

  await whAdminA.client.fetch(
    `/staff/warehouses/${whAId}/dispatch-channels`,
    { to_forwarder: true, international_direct: false, reason: "Enable domestic forwarder outbound for Wave 63" },
    "PUT",
    200,
  );

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;
});

after(async () => {
  await pool.end();
});

async function createAndPayOrder(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  archiveNewGoldenSamples = 0,
) {
  const cartCreated = await customer.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = String(cartCreated.body.cart.id);
  await customer.client.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      group_label: "W63-Order",
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
      archive_new_golden_samples: archiveNewGoldenSamples,
    },
    "POST",
    201,
  );
  const payRes = await customer.client.fetch(`/cart/${cartId}/pay`, {
    channel: "stripe",
    report_locale_set: ["en-US"],
    primary_report_locale: "en-US",
    acknowledgements: fullAcks,
  });
  await customer.client.fetch(`/checkout/demo/${payRes.body.attempt_id}`, {}, "POST", 200);
  const orderRes = await customer.client.fetch(`/orders/${payRes.body.order_id}`);
  return { orderId: String(payRes.body.order_id), orderLineId: String(orderRes.body.lines[0].id) };
}

async function createWarehouseItemFixture(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  opts: { withParentOrder?: boolean; archivePrepaidInOrder?: boolean; codePrefix?: string;
          site?: {id: string | null; location: string | null}; category?: string } = {},
) {
  const site = opts.site ?? {id: whAId, location: locPostId};
  let orderId: string | null = null;
  let orderLineId: string | null = null;
  if (opts.withParentOrder) {
    const paid = await createAndPayOrder(customer, opts.archivePrepaidInOrder ? 1 : 0);
    orderId = paid.orderId;
    orderLineId = paid.orderLineId;
  }

  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P63-${pkgId.slice(0, 6).toUpperCase()}`, customer.orgId, site.id, site.location, whAdminA.userId],
  );

  const itemId = randomUUID();
  const itemCode = `${opts.codePrefix ?? "S63"}-${itemId.slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, intake_batch_id, condition_state, custody_state, identity_state,
       location_id, received_at, item_kind, label_readback_required, label_readback_verified_at, actual_attributes
     ) VALUES ($1, $2, $3, $4, $5, 'good', 'stored', 'identified', $6, now(), 'physical_unit', false, now(), $7::jsonb)`,
    [
      itemId,
      itemCode,
      customer.orgId,
      pkgId,
      randomUUID(),
      site.location,
      JSON.stringify({ category_slug: opts.category ?? "apparel" }),
    ],
  );
  let linkId: string | null = null;
  if (orderLineId) {
    const expRow = (
      await pool.query<{ id: string }>(
        `SELECT id FROM expected_items WHERE order_line_id = $1 AND in_scope ORDER BY position ASC LIMIT 1`,
        [orderLineId],
      )
    ).rows[0]!;
    linkId = randomUUID();
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [linkId, customer.orgId, orderLineId, expRow.id, itemId],
    );
  }
  const mediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, $4, 'shot', $5, 'image/jpeg', 1024, $6, 'ready', $7)`,
    [mediaId, customer.orgId, orderId, itemId, `seal-${mediaId}.jpg`, sha256(mediaId), whAdminA.userId],
  );
  return { itemId, itemCode, mediaId, orderId, orderLineId, linkId };
}

async function createAndSealBenchmark(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  opts: { withParentOrder?: boolean; archivePrepaidInOrder?: boolean; codePrefix?: string } = {},
) {
  const fix = await createWarehouseItemFixture(customer, opts);
  const cand = await inspectorA.client.fetch(
    "/staff/golden-samples/candidates",
    {
      item_id: fix.itemId,
      category_slug: "apparel",
      measurement_snapshot: { chest_cm: 54.0, tolerance_plus: 0.5 },
      note: "Wave 63 benchmark candidate",
    },
    "POST",
    201,
  );
  await reviewerA.client.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {}, "POST", 200);
  const seal = await whAdminA.client.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand.body.id,
    vault_location_id: locVaultId,
    seal_code: `GS63-${cand.body.id.slice(0, 6).toUpperCase()}`,
    seal_photo_media_id: fix.mediaId,
  });
  return { ...fix, benchmarkId: String(cand.body.id), benchmarkCode: String(cand.body.benchmark_code), seal: seal.body };
}

async function settleStatementViaServerHook(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  statementId: string,
  expectedAmountCents: number,
) {
  const payRes = await customer.client.fetch(`/me/billing/statements/${statementId}/checkout`, { provider: "stripe" }, "POST", 200);
  const intentId = String(payRes.body.intent.id);
  const settlement = await transaction((db) =>
    settleSecondaryBillingIntent(db, {
      paymentIntentId: intentId,
      providerRef: `pi_w63_${randomUUID()}`,
      providerPaymentIntentId: `pi_w63_${randomUUID()}`,
      confirmedByServerWebhookOrFinance: true,
    }),
  );
  assert.equal(settlement.idempotent, false);
  assert.equal(settlement.allocated_cents, expectedAmountCents);
  return intentId;
}

// ============================================================================
// T63-1: STG-04 Full Lifecycle, No-Auto-Renew, Term Switch & Archival Double-Bill Prevention
// ============================================================================
test("T63-1 (STG-04): Seal -> block uncontracted call -> reject auto_renew -> explicit 30/90/180/365d -> settle activates & stops ordinary storage", async () => {
  const b1 = await createAndSealBenchmark(custA, { withParentOrder: true, archivePrepaidInOrder: false, codePrefix: "G1" });
  assert.equal(b1.seal.state, "sealed");
  assert.equal(b1.seal.custody_receivable_settled, false);

  // 1. Sealed unpaid benchmark MUST NOT be callable in catalog/reference endpoints
  const catalogBefore = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(
    catalogBefore.body.callable_samples.some((s: { item_id: string }) => s.item_id === b1.itemId),
    false,
    "Sealed benchmark without paid custody contract must NEVER be callable",
  );
  assert(
    catalogBefore.body.ineligible_samples.some((s: { item_id: string }) => s.item_id === b1.itemId),
    "Sealed benchmark should appear in ineligible list until settled",
  );

  // Also check GET /me/reference-samples & GET /me/golden-samples read APIs
  const legacyRefs = await custA.client.fetch("/me/reference-samples");
  assert(legacyRefs.body.items.some((r: { item_id: string; state: string }) => r.item_id === b1.itemId && r.state === "pending_safe_storage"));
  const listBefore = await custA.client.fetch("/me/golden-samples");
  assert.equal(listBefore.body.auto_renew_allowed, false);
  const itemBefore = listBefore.body.items.find((i: { id: string }) => i.id === b1.benchmarkId);
  assert.equal(itemBefore.callable_for_matching, false);

  // 2. Auto-renew MUST be forbidden
  const autoRenewRes = await custA.client.fetchRaw(
    `/me/golden-samples/${b1.benchmarkId}/contracts`,
    { term_days: 90, auto_renew: true },
    "POST",
    422,
  );
  assert.equal(JSON.parse(autoRenewRes.buffer.toString()).error.code, "AUTO_RENEW_FORBIDDEN");

  // 3. Select explicit 365d cycle -> $60 custody (6000) + $15 archival (1500) = 7500 (NOT 30d * 12)
  const c365 = await custA.client.fetch(
    `/me/golden-samples/${b1.benchmarkId}/contracts`,
    { term_days: 365, size_tier: "standard", auto_renew: false },
    "POST",
    201,
  );
  assert.equal(c365.body.contract.custody_fee_cents, 6000);
  assert.equal(c365.body.contract.archival_fee_cents, 1500);
  assert.equal(c365.body.contract.total_fee_cents, 7500);
  assert.equal(c365.body.contract.auto_renew, false);
  assert.equal(c365.body.receivable_obligation.purpose, "reference_sealing");
  assert.equal(c365.body.receivable_obligation.state, "open");
  assert.equal(c365.body.benchmark.state, "contract_pending_payment");

  // Unpaid pending contract still blocks matching & ordinary waiting clock creation
  const catPending = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(catPending.body.callable_samples.some((s: { item_id: string }) => s.item_id === b1.itemId), false);
  await whAdminA.client.fetch(
    `/staff/warehouse/items/${b1.itemId}/waiting-clock`,
    { reason: "Try ordinary clock on Golden benchmark" },
    "POST",
    409,
  );

  // 4. Customer switches term to 90d ($15 custody + $15 archival = 3000) before paying -> cancels 365d statement/obligation cleanly
  const c90 = await custA.client.fetch(
    `/me/golden-samples/${b1.benchmarkId}/contracts`,
    { term_days: 90, size_tier: "standard", auto_renew: false },
    "POST",
    201,
  );
  assert.equal(c90.body.contract.total_fee_cents, 3000);
  const oldStmt = (
    await pool.query<{ state: string }>(`SELECT state FROM billing_statements WHERE id = $1`, [c365.body.billing_statement.id])
  ).rows[0]!;
  assert.equal(oldStmt.state, "superseded");
  const oldOb = (
    await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [c365.body.receivable_obligation.id])
  ).rows[0]!;
  assert.equal(oldOb.state, "cancelled");

  // Seed a synthetic live ordinary clock beforehand (bypass check) to verify settlement stops it
  await pool.query(
    `INSERT INTO storage_custody_clocks (
       org_id, warehouse_item_id, clock_kind, status, locked_policy_snapshot,
       free_window_days, free_started_at, free_until_at
     ) VALUES ($1, $2, 'post_report_free', 'free_active', '{}'::jsonb, 15, now(), now() + interval '15 days')`,
    [custA.orgId, b1.itemId],
  );

  // 5. Server-verified payment settlement activates contract & benchmark and syncs reference_samples
  await settleStatementViaServerHook(custA, String(c90.body.billing_statement.id), 3000);

  const detailAfter = await custA.client.fetch(`/me/golden-samples/${b1.benchmarkId}`);
  assert.equal(detailAfter.body.benchmark.state, "active");
  assert.equal(detailAfter.body.benchmark.custody_receivable_settled, true);
  assert.equal(detailAfter.body.benchmark.callable_for_matching, true);
  assert.equal(detailAfter.body.benchmark.active_contract.term_days, 90);

  const catalogAfter = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(catalogAfter.body.callable_samples.some((s: { item_id: string }) => s.item_id === b1.itemId), true);

  // Ordinary clock stopped cleanly for Golden custody mutual exclusion
  const ordClock = (
    await pool.query<{ status: string; stop_reason: string }>(
      `SELECT status, stop_reason FROM storage_custody_clocks WHERE warehouse_item_id = $1`,
      [b1.itemId],
    )
  ).rows[0]!;
  assert.equal(ordClock.status, "cancelled_stopped");
  assert.equal(ordClock.stop_reason, "converted_to_golden_sample_custody");

  // 6. Second benchmark whose parent paid commerce order already covered archive_new_golden_samples = 1 -> archival_fee_cents === 0
  const bPrepaid = await createAndSealBenchmark(custA, { withParentOrder: true, archivePrepaidInOrder: true, codePrefix: "G2" });
  const cPrepaid = await custA.client.fetch(
    `/me/golden-samples/${bPrepaid.benchmarkId}/contracts`,
    { term_days: 30, size_tier: "large", auto_renew: false },
    "POST",
    201,
  );
  assert.equal(cPrepaid.body.contract.archival_fee_already_paid, true);
  assert.equal(cPrepaid.body.contract.archival_fee_cents, 0);
  assert.equal(cPrepaid.body.contract.custody_fee_cents, 1000);
  assert.equal(cPrepaid.body.contract.total_fee_cents, 1000);

  // [P2-1] A 2nd benchmark sharing that SAME 1-slot paid order CANNOT reuse the single prepaid slot
  const item2Id = randomUUID();
  const item2Code = `G2B-${item2Id.slice(0, 6).toUpperCase()}`;
  const pkg2Id = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkg2Id, `P63-${pkg2Id.slice(0, 6).toUpperCase()}`, custA.orgId, whAId, locPostId, whAdminA.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, intake_batch_id, condition_state, custody_state, identity_state,
       location_id, received_at, item_kind, label_readback_required, label_readback_verified_at, actual_attributes
     ) VALUES ($1, $2, $3, $4, $5, 'good', 'stored', 'identified', $6, now(), 'physical_unit', false, now(), '{"category_slug":"apparel"}'::jsonb)`,
    [item2Id, item2Code, custA.orgId, pkg2Id, randomUUID(), locPostId],
  );
  const exp2Id = randomUUID();
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 99, '{"sample_code":"EXTRA-2"}'::jsonb, false)`,
    [exp2Id, bPrepaid.orderLineId],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [randomUUID(), custA.orgId, bPrepaid.orderLineId, exp2Id, item2Id],
  );
  const media2Id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, $4, 'shot', $5, 'image/jpeg', 1024, $6, 'ready', $7)`,
    [media2Id, custA.orgId, bPrepaid.orderId, item2Id, `seal-${media2Id}.jpg`, sha256(media2Id), whAdminA.userId],
  );
  const cand2 = await inspectorA.client.fetch("/staff/golden-samples/candidates", { item_id: item2Id, category_slug: "apparel" }, "POST", 201);
  await reviewerA.client.fetch(`/staff/golden-samples/${cand2.body.id}/qa-approve`, {}, "POST", 200);
  await whAdminA.client.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand2.body.id,
    vault_location_id: locVaultId,
    seal_code: `GS63-EX2-${String(cand2.body.id).slice(0, 6).toUpperCase()}`,
    seal_photo_media_id: media2Id,
  });
  const cPrepaid2 = await custA.client.fetch(
    `/me/golden-samples/${cand2.body.id}/contracts`,
    { term_days: 30, size_tier: "standard", auto_renew: false },
    "POST",
    201,
  );
  assert.equal(cPrepaid2.body.contract.archival_fee_already_paid, false);
  assert.equal(cPrepaid2.body.contract.archival_fee_cents, 1500);
  assert.equal(cPrepaid2.body.contract.total_fee_cents, 2000);
});

// ============================================================================
// T63-2: Renewal Extension, Expiry Deactivation, Reminders & Parent Order Closure Persistence
// ============================================================================
test("T63-2: Renewal extends from current expiry, expiry sweep deactivates calls & deduplicates reminders, parent order closure preserves custody", async () => {
  const b = await createAndSealBenchmark(custA, { withParentOrder: true, archivePrepaidInOrder: false, codePrefix: "G3" });
  const initRes = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}/contracts`, { term_days: 30, auto_renew: false }, "POST", 201);
  await settleStatementViaServerHook(custA, String(initRes.body.billing_statement.id), Number(initRes.body.contract.total_fee_cents));

  const benchBeforeRenew = (await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}`)).body.benchmark;
  const firstExpiryMs = new Date(benchBeforeRenew.expires_at).getTime();

  // 1. Renew active benchmark via /extend (30d, reference_renewal, archival_fee=0)
  const renRes = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}/extend`, { term_days: 30, auto_renew: false }, "POST", 201);
  assert.equal(renRes.body.contract.contract_kind, "renewal");
  assert.equal(renRes.body.contract.archival_fee_cents, 0);
  assert.equal(renRes.body.contract.custody_fee_cents, 500);
  assert.equal(renRes.body.receivable_obligation.purpose, "reference_renewal");
  await settleStatementViaServerHook(custA, String(renRes.body.billing_statement.id), 500);

  const benchAfterRenew = (await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}`)).body.benchmark;
  const secondExpiryMs = new Date(benchAfterRenew.expires_at).getTime();
  // Extended cleanly by +30d from prior expiry
  assert(Math.abs(secondExpiryMs - (firstExpiryMs + 30 * 86400_000)) < 5000, "Renewal must extend from prior expiry date");

  // 2. Pre-expiry reminder sweep (-2 days before second expiry) & deduplication on re-run
  const beforeExpiry = new Date(secondExpiryMs - 2 * 86400_000);
  const preSweep1 = await transaction((db) => runGoldenCustodyExpiryAndReminderSweep(db, beforeExpiry));
  assert.equal(preSweep1.expired_count, 0);
  assert(preSweep1.reminders_queued >= 1);
  const preSweep2 = await transaction((db) => runGoldenCustodyExpiryAndReminderSweep(db, beforeExpiry));
  assert.equal(preSweep2.reminders_queued, 0, "Reminders must be idempotently deduplicated");

  // [P1-1] Drain worker outbox -> marks queued golden reminders as 'sent' and creates billing in-app notification
  while (await workOnce()) {}
  const sentRemRows = (
    await pool.query<{ status: string }>(
      `SELECT status FROM golden_sample_reminder_deliveries WHERE benchmark_id = $1`,
      [b.benchmarkId],
    )
  ).rows;
  assert(sentRemRows.length >= 1 && sentRemRows.every((r) => r.status === "sent"));
  const custRemNotif = (
    await pool.query<{ template: string; action_path?: string }>(
      `SELECT template, payload->>'action_path' AS action_path
       FROM notifications WHERE user_id = $1 AND template = 'golden.custody_reminder' ORDER BY created_at DESC LIMIT 1`,
      [custA.userId],
    )
  ).rows[0];
  assert.equal(custRemNotif?.template, "golden.custody_reminder");
  const billingNotifs = await custA.client.fetch("/me/notifications?category=billing");
  const notifRows: Array<{ template: string }> = billingNotifs.body.rows ?? billingNotifs.body.items ?? billingNotifs.body.notifications ?? [];
  assert(
    notifRows.some((n) => n.template === "golden.custody_reminder"),
    "golden.custody_reminder must appear under customer 'billing' notification category",
  );

  // [P1-1] Cancelled reminder suppression: if contract renews/retires BEFORE worker runs, cancelled reminder is skipped
  const bSuppress = await createAndSealBenchmark(custA, { codePrefix: "G3S" });
  const initSup = await custA.client.fetch(`/me/golden-samples/${bSuppress.benchmarkId}/contracts`, { term_days: 30, auto_renew: false }, "POST", 201);
  await settleStatementViaServerHook(custA, String(initSup.body.billing_statement.id), Number(initSup.body.contract.total_fee_cents));
  const supBench = (await custA.client.fetch(`/me/golden-samples/${bSuppress.benchmarkId}`)).body.benchmark;
  const supPreDate = new Date(new Date(supBench.expires_at).getTime() - 2 * 86400_000);
  const supSweep = await transaction((db) => runGoldenCustodyExpiryAndReminderSweep(db, supPreDate));
  assert(supSweep.reminders_queued >= 1);
  // Renew BEFORE draining outbox -> pending reminders transition to 'cancelled'
  const renSup = await custA.client.fetch(`/me/golden-samples/${bSuppress.benchmarkId}/extend`, { term_days: 30, auto_renew: false }, "POST", 201);
  await settleStatementViaServerHook(custA, String(renSup.body.billing_statement.id), 500);
  while (await workOnce()) {}
  const cancelledSupRows = (
    await pool.query<{ status: string }>(
      `SELECT status FROM golden_sample_reminder_deliveries WHERE contract_id = $1`,
      [initSup.body.contract.id],
    )
  ).rows;
  assert(cancelledSupRows.length >= 1 && cancelledSupRows.every((r) => r.status === "cancelled"));

  // 3. Past-expiry sweep -> transitions active -> expired, disables matching & callout, preserves physical item in vault
  const pastExpiry = new Date(secondExpiryMs + 2 * 86400_000);
  const expSweep = await transaction((db) => runGoldenCustodyExpiryAndReminderSweep(db, pastExpiry));
  assert(expSweep.expired_benchmark_ids.includes(b.benchmarkId));

  const detailExp = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}`);
  assert.equal(detailExp.body.benchmark.state, "expired");
  assert.equal(detailExp.body.benchmark.callable_for_matching, false);
  assert.equal(detailExp.body.benchmark.item_custody_state, "stored");

  const catalogExp = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(catalogExp.body.callable_samples.some((s: { item_id: string }) => s.item_id === b.itemId), false);

  // Expired benchmark callout blocked (409)
  const taskFix = await createWarehouseItemFixture(custA, { withParentOrder: true, codePrefix: "G3M" });
  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state)
     SELECT $1, $2, l.template_version_id, $3, 'PENDING' FROM order_lines l WHERE l.id = $2`,
    [taskId, taskFix.orderLineId, taskFix.linkId],
  );
  await inspectorA.client.fetch(`/staff/golden-samples/${b.benchmarkId}/callout`, { task_id: taskId }, "POST", 409);

  // 4. Close parent order -> Golden Sample custody & ongoing obligation persist, blocking immediate account closure!
  await pool.query(`UPDATE orders SET state = 'closed' WHERE id = $1`, [b.orderId]);
  const afterClose = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}`);
  assert.equal(afterClose.body.benchmark.parent_order_state, "closed");
  assert.equal(afterClose.body.benchmark.state, "expired");

  const privExport = await custA.client.fetch("/me/privacy/export", undefined, "GET", 200);
  assert(privExport.body.retention_exceptions.active_golden_benchmarks >= 1);
  assert.equal(privExport.body.retention_exceptions.can_close_immediately, false);
});

// ============================================================================
// T63-3: Freeze/Anomaly, Supervisor Unfreeze SoD/MFA, Replacement & DB 55000 Protection
// ============================================================================
test("T63-3: Anomaly freeze blocks calls, SoD+MFA unfreeze restores state, correction-freeze stays locked, replacement increments version without mutating history", async () => {
  const b = await createAndSealBenchmark(custA, { codePrefix: "G4" });
  const initRes = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}/contracts`, { term_days: 90, auto_renew: false }, "POST", 201);
  await settleStatementViaServerHook(custA, String(initRes.body.billing_statement.id), Number(initRes.body.contract.total_fee_cents));

  // 1. Freeze for physical damage/aging
  const frRes = await whAdminA.client.fetch(
    `/staff/golden-samples/${b.benchmarkId}/freeze`,
    { condition_status: "damaged", reason: "Collar seam frayed during handling", evidence_media_id: b.mediaId },
    "POST",
    200,
  );
  assert.equal(frRes.body.state, "frozen");
  assert.equal(frRes.body.condition_status, "damaged");

  // Matching catalog blocked while frozen
  const catFrozen = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(catFrozen.body.callable_samples.some((s: { item_id: string }) => s.item_id === b.itemId), false);

  // Self-unfreeze blocked (SoD 403) & no-MFA unfreeze blocked (403)
  await whAdminA.client.fetch(`/staff/golden-samples/${b.benchmarkId}/unfreeze`, { reason: "Self unfreeze attempt" }, "POST", 403);
  await reviewerNoMfa.client.fetch(`/staff/golden-samples/${b.benchmarkId}/unfreeze`, { reason: "No MFA unfreeze attempt" }, "POST", 403);

  // Independent reviewer with MFA unfreezes -> restores 'active'
  const unfrRes = await reviewerA.client.fetch(
    `/staff/golden-samples/${b.benchmarkId}/unfreeze`,
    { reason: "Verified replacement tag & garment integrity" },
    "POST",
    200,
  );
  assert.equal(unfrRes.body.state, "active");
  assert.equal(unfrRes.body.condition_status, "intact");

  // 2. Replace benchmark with a new physical unit -> retires prior, keeps spec hash immutable, new version enters 'candidate'
  const replFix = await createWarehouseItemFixture(custA, { codePrefix: "G4R" });
  const replRes = await custA.client.fetch(
    `/me/golden-samples/${b.benchmarkId}/replace`,
    {
      new_item_id: replFix.itemId,
      reason: "Upgrade to v2 calibrated bulk sample",
      measurement_snapshot: { chest_cm: 54.2, tolerance_plus: 0.4 },
    },
    "POST",
    201,
  );
  assert.equal(replRes.body.retired_prior.state, "retired");
  assert.equal(replRes.body.retired_prior.superseded_by_benchmark_id, replRes.body.replacement_candidate.id);
  assert.equal(replRes.body.replacement_candidate.state, "candidate");
  assert.equal(replRes.body.replacement_candidate.version, 2);

  // Un-QA'd candidate MUST NOT be callable in catalog
  const catRepl = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  assert.equal(catRepl.body.callable_samples.some((s: { item_id: string }) => s.item_id === replFix.itemId), false);

  // DB 55000 immutability triggers: historical spec hash/contracts/lifecycle events cannot be mutated or deleted, auto_renew cannot be true
  await assert.rejects(
    pool.query(`UPDATE golden_sample_benchmarks SET archived_measurement_spec_hash = 'tampered' WHERE id = $1`, [b.benchmarkId]),
    /cannot be mutated/i,
  );
  await assert.rejects(
    pool.query(`DELETE FROM golden_sample_custody_contracts WHERE benchmark_id = $1`, [b.benchmarkId]),
    /cannot be deleted/i,
  );
  await assert.rejects(
    pool.query(`DELETE FROM golden_sample_lifecycle_events WHERE benchmark_id = $1`, [b.benchmarkId]),
    /append-only/i,
  );
  await assert.rejects(
    pool.query(`UPDATE golden_sample_custody_contracts SET auto_renew = true WHERE benchmark_id = $1`, [b.benchmarkId]),
    /auto_renew/i,
  );
  // Direct correction freeze tag blocks unfreeze API
  await pool.query(
    `UPDATE golden_sample_benchmarks SET state = 'frozen', frozen_reason = 'report_correction:COR-63' WHERE id = $1`,
    [replRes.body.replacement_candidate.id],
  );
  await reviewerA.client.fetch(
    `/staff/golden-samples/${replRes.body.replacement_candidate.id}/unfreeze`,
    { reason: "Bypass correction review" },
    "POST",
    409,
  );

  // [P1-2 & P1-3] Secondary billing dispute on a settled custody contract automatically freezes benchmark & blocks unfreeze until dispute closes
  const bDisp = await createAndSealBenchmark(custA, { codePrefix: "G4D" });
  const cDisp = await custA.client.fetch(`/me/golden-samples/${bDisp.benchmarkId}/contracts`, { term_days: 90, auto_renew: false }, "POST", 201);
  const dispIntentId = await settleStatementViaServerHook(custA, String(cDisp.body.billing_statement.id), Number(cDisp.body.contract.total_fee_cents));
  const dispId = `dp_w63_${randomUUID().slice(0, 8)}`;
  await transaction((db) =>
    openOrUpdateSecondaryBillingDispute(db, null, dispIntentId, {
      provider_dispute_id: dispId,
      state: "needs_response",
    }),
  );
  const afterDisp = await custA.client.fetch(`/me/golden-samples/${bDisp.benchmarkId}`);
  assert.equal(afterDisp.body.benchmark.state, "frozen");
  assert(String(afterDisp.body.benchmark.frozen_reason).startsWith("billing_dispute:"));
  assert.equal(afterDisp.body.benchmark.callable_for_matching, false);

  // Direct unfreeze MUST fail (409 CONTRACT_PAYMENT_IN_PROGRESS) while dispute is open
  await reviewerA.client.fetch(
    `/staff/golden-samples/${bDisp.benchmarkId}/unfreeze`,
    { reason: "Attempt unfreeze before dispute resolved" },
    "POST",
    409,
  );
  // Once provider webhook closes dispute as 'won' and staff resolves dispute -> independent reviewer with MFA can restore active benchmark
  await transaction(async (db) => {
    await openOrUpdateSecondaryBillingDispute(db, null, dispIntentId, {
      provider_dispute_id: dispId,
      state: "won",
    });
    const bd = (await db.query<{ id: string }>(`SELECT id FROM billing_disputes WHERE provider_dispute_id = $1`, [dispId])).rows[0]!;
    await resolveSecondaryBillingDispute(
      db,
      { id: superAdmin.userId, kind: "staff", roles: ["super_admin", "finance"] },
      bd.id,
      { decision: "release_freeze", reason: "Chargeback won / released" },
      sha256(superAdmin.client.jar.get("session")!),
    );
  });
  const unfrDisp = await reviewerA.client.fetch(
    `/staff/golden-samples/${bDisp.benchmarkId}/unfreeze`,
    { reason: "Dispute won and settled verified" },
    "POST",
    200,
  );
  assert.equal(unfrDisp.body.state, "active");
});

// ============================================================================
// T63-4: Retirement, Retrieval Unlock to Wave 61 Outbound & Policy Versioning SoD/MFA
// ============================================================================
test("T63-4: Callout lock blocks retire/retrieve; retrieval unlocks Wave 61 outbound packing; policy versioning SoD+MFA preserves historical snapshot", async () => {
  const b = await createAndSealBenchmark(custA, { withParentOrder: true, codePrefix: "G5" });
  const initRes = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}/contracts`, { term_days: 30, auto_renew: false }, "POST", 201);
  await settleStatementViaServerHook(custA, String(initRes.body.billing_statement.id), Number(initRes.body.contract.total_fee_cents));

  // While active, Wave 61 outbound consolidation MUST block dispatching the Golden Sample item
  await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: [b.itemId],
      exit_channel: "to_forwarder",
      destination: { recipient: "Jack", phone: "13800138000", address: "Guangzhou Forwarder Hub" },
    },
    "POST",
    409,
  );

  // Check out benchmark to an inspection task -> retirement/retrieval blocked with BENCHMARK_IN_USE (409)
  const matchFix = await createWarehouseItemFixture(custA, { withParentOrder: true, codePrefix: "G5M" });
  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state)
     SELECT $1, $2, l.template_version_id, $3, 'IN_PROGRESS' FROM order_lines l WHERE l.id = $2`,
    [taskId, matchFix.orderLineId, matchFix.linkId],
  );
  await inspectorA.client.fetch(`/staff/golden-samples/${b.benchmarkId}/callout`, { task_id: taskId }, "POST", 200);
  await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}/retrieve`, { reason: "Want back while checked out" }, "POST", 409);

  // Reseal benchmark -> request retrieval -> unlocks item for Wave 61 outbound consolidation!
  await inspectorA.client.fetch(
    `/staff/golden-samples/${b.benchmarkId}/reseal`,
    { reseal_code: `GS63-RESEAL-${b.benchmarkId.slice(0, 6).toUpperCase()}` },
    "POST",
    200,
  );
  const retRes = await custA.client.fetch(
    `/me/golden-samples/${b.benchmarkId}/retrieve`,
    { disposition_mode: "ship_to_forwarder", reason: "Completed season, ship sample back" },
    "POST",
    200,
  );
  assert.equal(retRes.body.benchmark.state, "retrieved");
  assert.equal(retRes.body.outbound_eligible, true);

  // Verify Wave 61 pick-pack job now accepts the retrieved item cleanly once its inspection order is report_ready/action_pending
  await pool.query(`UPDATE orders SET state = 'action_pending' WHERE id = $1`, [b.orderId]);
  const packRes = await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: [b.itemId],
      exit_channel: "to_forwarder",
      destination: { recipient: "Jack", phone: "13800138000", address: "Guangzhou Forwarder Hub" },
    },
    "POST",
    201,
  );
  assert(packRes.body.job.id);

  // Versioned Golden Sample storage policy: draft -> self-publish SoD 403 -> no-MFA 403 -> reviewer MFA publish
  const draftPol = await superAdmin.client.fetch(
    "/staff/golden-samples/policies/draft",
    {
      policy_code: "GOLDEN-DEFAULT",
      currency: "USD",
      archival_fee_standard_cents: 1500,
      archival_fee_large_cents: 2500,
      include_first_30d_in_archival_fee: true,
      auto_renew_allowed: false,
      term_rates: {
        standard: { "30": 600, "90": 1600, "180": 3200, "365": 6200 },
        large: { "30": 1200, "90": 3200, "180": 6400, "365": 12400 },
      },
      notes: "Wave 63 v2 includes first 30d in archival fee",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/golden-samples/policies/${draftPol.body.id}/publish`, {}, "POST", 403);
  await reviewerNoMfa.client.fetch(`/staff/golden-samples/policies/${draftPol.body.id}/publish`, {}, "POST", 403);
  const pubPol = await reviewerA.client.fetch(`/staff/golden-samples/policies/${draftPol.body.id}/publish`, {}, "POST", 200);
  assert.equal(pubPol.body.status, "published");
  assert.equal(pubPol.body.version_no, 2);

  // Historical contract on b stays locked to v1 ($5 30d rate), while new benchmark uses v2 ($6 30d minus 30d credit = 0 custody fee!)
  const oldBenchDetail = await custA.client.fetch(`/me/golden-samples/${b.benchmarkId}`);
  assert.equal(oldBenchDetail.body.benchmark.contracts[0].locked_policy_snapshot.semantic_version, "GOLDEN-DEFAULT-v1");

  const bNewPol = await createAndSealBenchmark(custA, { codePrefix: "G6" });
  const cNewPol = await custA.client.fetch(`/me/golden-samples/${bNewPol.benchmarkId}/contracts`, { term_days: 90, auto_renew: false }, "POST", 201);
  // $15 archival (1500) + $16 90d (1600) - $6 30d included credit (600) = 2500 cents
  assert.equal(cNewPol.body.contract.first_30d_included_credit_cents, 600);
  assert.equal(cNewPol.body.contract.total_fee_cents, 2500);
  assert.equal(cNewPol.body.contract.locked_policy_snapshot.semantic_version, "GOLDEN-DEFAULT-v2");
});

// ============================================================================
// T63-5: Multi-Tenant Isolation, Warehouse Scope, RBAC, PAGE-C28 Route & i18n
// ============================================================================
test("T63-5: Multi-tenant isolation, warehouse scope, RBAC, PAGE-C28 portal routes & bilingual i18n errors", async () => {
  const b = await createAndSealBenchmark(custA, { codePrefix: "G7" });

  // Customer B cannot read or mutate Customer A's benchmarks
  const listB = await custB.client.fetch("/me/golden-samples");
  assert.equal(listB.body.items.some((i: { id: string }) => i.id === b.benchmarkId), false);
  await custB.client.fetch(`/me/golden-samples/${b.benchmarkId}`, undefined, "GET", 403);
  await custB.client.fetch(`/me/golden-samples/${b.benchmarkId}/contracts`, { term_days: 30, auto_renew: false }, "POST", 403);
  await custB.client.fetch(`/me/golden-samples/${b.benchmarkId}/retire`, { reason: "Cross org tamper" }, "POST", 403);
  await custB.client.fetch(`/me/golden-samples/${b.benchmarkId}/retrieve`, { reason: "Cross org tamper" }, "POST", 403);

  // Cross-warehouse staff (Warehouse B only) blocked with 403 from Warehouse A's benchmarks
  const staffListB = await whAdminB.client.fetch("/staff/golden-samples/benchmarks");
  assert.equal(staffListB.body.items.some((i: { id: string }) => i.id === b.benchmarkId), false);
  await whAdminB.client.fetch(`/staff/golden-samples/${b.benchmarkId}`, undefined, "GET", 403);
  await whAdminB.client.fetch(`/staff/golden-samples/${b.benchmarkId}/freeze`, { condition_status: "aging", reason: "Cross WH freeze" }, "POST", 403);

  // Support with whAId scope can create contract for customer, but lacks golden.policy_manage & golden.lifecycle_unfreeze
  const staffListA = await supportA.client.fetch("/staff/golden-samples/benchmarks");
  assert(staffListA.body.items.some((i: { id: string }) => i.id === b.benchmarkId));
  await supportA.client.fetch("/staff/golden-samples/policies", undefined, "GET", 403);

  // PAGE-C28 portal route & customerTabs / unmodified staffTabs contracts
  assert.equal(customerTabs.some(([p]) => p === "/golden-samples"), true, "customerTabs must expose /golden-samples (PAGE-C28)");
  const resolved = resolvePortalRoute("/golden-samples");
  assert.deepEqual(resolved, { area: "customer", view: "customer-golden-samples" });
  const adminTabsResult = staffTabs("admin", ["super_admin"]).map(([p]) => p);
  assert.equal(adminTabsResult.includes("/golden-samples"), false);

  // Bilingual i18n checks for all Wave 63 error codes
  for (const code of [
    "AUTO_RENEW_FORBIDDEN",
    "BENCHMARK_NOT_CONTRACTABLE",
    "CONTRACT_PAYMENT_IN_PROGRESS",
    "BENCHMARK_ALREADY_EXISTS",
    "INVALID_POLICY_STATE",
  ]) {
    const en = localizeErrorCode(code, "en-US");
    const zh = localizeErrorCode(code, "zh-CN");
    assert(en && en !== code, `Missing en-US localization for ${code}`);
    assert(zh && zh !== code, `Missing zh-CN localization for ${code}`);
  }
});

test("T63-6 PAGE-M48: terms, protected quote, receivable, anomaly and custody termination read back to the customer", async () => {
  const entry = "/admin/golden-samples";
  assert.deepEqual(resolvePortalRoute(entry), {area:"admin",view:"admin"});
  for (const role of ["support","warehouse_admin","super_admin","reviewer","receiver","inspector","finance"]) {
    assert.equal(canOpenStaffPage(entry,resolvePortalRoute(entry)!,[role]), !["receiver","inspector","finance"].includes(role));
    assert.equal(staffTabs("admin",[role]).some(([path])=>path===entry), ["warehouse_admin","super_admin","reviewer"].includes(role));
  }
  const b = await createAndSealBenchmark(custA,{codePrefix:"HIST"});
  const path = "/staff/golden-samples/"+b.benchmarkId;
  const support = (await supportA.client.fetch(path+"?replacement=")).body;
  assert.equal(support.capabilities.lifecycle, false);
  assert.equal(support.replacement_choices,null);
  assert.equal(support.benchmark.resolved_warehouse_id,whAId);
  assert.equal(support.terms.options.length,8);
  assert.equal((await reviewerA.client.fetch(path)).body.terms,null);
  await supportA.client.fetch(path+"/freeze",{reason:"No lifecycle grants"},"POST",403);
  const quote = support.terms.options.find((o:{size_tier:string;term_days:number})=>o.size_tier==="large" && o.term_days===90);
  const input = {term_days:90,size_tier:"large",contract_kind:"initial",auto_renew:false,
    expected_policy_version:support.terms.policy_version,expected_total_fee_cents:quote.total_fee_cents,expected_pending_contract_id:null};
  await reviewerA.client.fetch(path+"/contracts",input,"POST",403);
  await supportA.client.fetch(path+"/contracts",{...input,expected_total_fee_cents:quote.total_fee_cents+1},"POST",409);
  await supportA.client.fetch(path+"/contracts",{...input,expected_policy_version:"retired-version"},"POST",409);
  assert.equal((await custA.client.fetch("/me/golden-samples/"+b.benchmarkId)).body.benchmark.contracts.length,0);
  await supportA.client.fetch(path+"/contracts",input,"POST",201);
  const cust = (await custA.client.fetch("/me/golden-samples/"+b.benchmarkId)).body.benchmark;
  assert.equal(cust.callable_for_matching,false);
  assert.equal(cust.pending_contract.total_fee_cents,quote.total_fee_cents);
  assert(cust.pending_contract.obligation_no && cust.pending_contract.statement_no);
  await whAdminA.client.fetch(path+"/contracts",input,"POST",409);
  const lookup = (await whAdminA.client.fetch("/staff/golden-samples/benchmarks?q="+b.itemCode+"&state=contract_pending_payment")).body;
  assert.equal(lookup.total,1);
  assert.equal(lookup.items[0].pending_contract.id,cust.pending_contract.id);
  assert.equal(lookup.items[0].contracts.length,1);
  await settleStatementViaServerHook(custA,cust.pending_contract.billing_statement_id,quote.total_fee_cents);
  const paid = (await whAdminA.client.fetch(path)).body;
  assert.equal(paid.benchmark.callable_for_matching,true);
  assert.equal(paid.terms.kind,"renewal");
  assert(paid.terms.options.every((o:{archival_fee_cents:number})=>o.archival_fee_cents===0));
  await whAdminA.client.fetch(path+"/freeze",{reason:"Verify seal integrity",condition_status:"under_review"});
  const frozen = (await reviewerA.client.fetch(path)).body;
  assert.equal(frozen.terms,null);
  assert.equal(frozen.callout_events[0].event_type,"anomaly_frozen");
  assert.equal(frozen.benchmark.frozen_by_name,frozen.callout_events[0].actor_name);
  await reviewerA.client.fetch(path+"/unfreeze",{reason:"Seal inspection passed"});
  await whAdminA.client.fetch(path+"/retire",{reason:"Customer retires this reference"});
  const closed = (await custA.client.fetch("/me/golden-samples/"+b.benchmarkId)).body.benchmark;
  assert.equal(closed.state,"retired");
  assert.equal(closed.contracts[0].state,"terminated_retired");
  assert.equal(closed.contracts[0].obligation_no,cust.pending_contract.obligation_no);
  assert.equal(closed.callable_for_matching,false);
});

test("T63-7 PAGE-M48: physical replacement is revalidated by customer, category, site and state; unresolved custody stays restricted", async () => {
  const start = await createAndSealBenchmark(custA,{codePrefix:"M48X"});
  const path = "/staff/golden-samples/"+start.benchmarkId;
  const outside = await createWarehouseItemFixture(custA,{site:{id:whBId,location:null},codePrefix:"M48B"});
  const pending = await createWarehouseItemFixture(custA,{site:{id:null,location:null},codePrefix:"M48U"});
  const other = await createWarehouseItemFixture(custB,{codePrefix:"M48C"});
  const category = await createWarehouseItemFixture(custA,{category:"mismatched",codePrefix:"M48Y"});
  const matched = await createWarehouseItemFixture(custA,{codePrefix:"M48A"});
  const choices = (await whAdminA.client.fetch(path+"?replacement=M48")).body.replacement_choices.items;
  assert.deepEqual(choices.map((r:{code:string})=>r.code),[matched.itemCode]);
  const replace = (id:string)=>({new_item_id:id,reason:"Review next sample revision"});
  for (const item of [outside,pending,other]) await whAdminA.client.fetch(path+"/replace",replace(item.itemId),"POST",403);
  await whAdminA.client.fetch(path+"/replace",replace(category.itemId),"POST",409);
  assert.equal((await whAdminA.client.fetch(path)).body.benchmark.state,"sealed");
  const twoSites = (await superAdmin.client.fetch(path+"?replacement="+outside.itemCode)).body;
  assert.equal(twoSites.replacement_choices.items[0].id,outside.itemId);
  const result = (await superAdmin.client.fetch(path+"/replace",{...replace(outside.itemId),
    measurement_snapshot:{item_id:start.itemId,item_code:"wrong",category_slug:"wrong",supersedes_benchmark_id:randomUUID(),chest_cm:53.7}},
    "POST",201)).body.replacement_candidate;
  assert.equal(result.warehouse_id,whBId);
  assert.deepEqual(result.measurement_snapshot,{item_id:outside.itemId,item_code:outside.itemCode,
    category_slug:"apparel",supersedes_benchmark_id:start.benchmarkId,chest_cm:53.7});
  const newPath = "/staff/golden-samples/"+result.id;
  await whAdminA.client.fetch(newPath,undefined,"GET",403);
  assert.equal((await whAdminB.client.fetch(newPath)).body.benchmark.item_code,outside.itemCode);
  assert.equal((await whAdminA.client.fetch(path)).body.lineage.length,0);
  assert.equal((await superAdmin.client.fetch(path)).body.lineage[0].benchmark_code,result.benchmark_code);
  const global = await createStaff(["super_admin"],"global-m48",[],true);
  const candidate = "/staff/golden-samples/candidates";
  await whAdminA.client.fetch(candidate,{item_id:pending.itemId},"POST",403);
  const unassigned = (await global.client.fetch(candidate,{item_id:pending.itemId,category_slug:"apparel"},"POST",201)).body;
  assert.equal(unassigned.warehouse_id,null);
  assert.equal((await global.client.fetch("/staff/golden-samples/benchmarks?unassigned=1")).body.items[0].id,unassigned.id);
  for (const clerk of [whAdminA,superAdmin]) {
    assert.equal((await clerk.client.fetch("/staff/golden-samples/benchmarks?unassigned=1")).body.items.length,0);
    assert(!(await clerk.client.fetch("/staff/compare/queue")).body.golden_benchmarks.some((r:{id:string})=>r.id===unassigned.id));
    assert(!(await clerk.client.fetch("/staff/storage/putaway/context")).body.golden_benchmarks.some((r:{id:string})=>r.id===unassigned.id));
    await clerk.client.fetch("/staff/golden-samples/"+unassigned.id,undefined,"GET",403);
    await clerk.client.fetch("/staff/golden-samples/"+unassigned.id+"/qa-approve",{},"POST",403);
  }
});
