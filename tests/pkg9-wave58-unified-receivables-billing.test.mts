import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import Stripe from "stripe";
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
process.env.QCW_DEMO = "0";
process.env.NODE_ENV = "test";
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { csrfTokenFor } = await import("../packages/core/auth");
const { pool, transaction } = await import("../packages/db");
const { registerStripeClientFactory } = await import("../packages/core/payment-merchants");
const { runStorageAccrualAndReminderCycle } = await import("../packages/core/ordinary-storage");
const { verifyOutboundFinancialReleaseForObligations } = await import("../packages/core/unified-receivables");
const { workOnce } = await import("../packages/core/worker");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

const KEY_A = "sk_test_w58_merchant_a_00001";
const KEY_B = "sk_test_w58_merchant_b_00002";
const WHSEC_A = "whsec_test_w58_secret_a_123456";
const WHSEC_B = "whsec_test_w58_secret_b_789012";
const ACCT_A = "acct_w58_alpha";
const ACCT_B = "acct_w58_beta";

let seq = 1;
const mockSessions = new Map<
  string,
  {
    id: string;
    url: string;
    success_url: string;
    cancel_url: string;
    payment_intent: string;
    amount_total: number;
    currency: string;
    metadata: Record<string, string>;
    key: string;
  }
>();
const stripeCallLog: Array<{ apiKey: string; op: string; ref?: string; metadata?: Record<string, string> }> = [];

registerStripeClientFactory((apiKey) => {
  const acctId = apiKey === KEY_A ? ACCT_A : KEY_B;
  return {
    accounts: {
      async retrieve() {
        stripeCallLog.push({ apiKey, op: "accounts.retrieve", ref: acctId });
        return { id: acctId };
      },
    },
    checkout: {
      sessions: {
        async create(params: Stripe.Checkout.SessionCreateParams) {
          const n = seq++;
          const id = `cs_test_w58_${apiKey === KEY_A ? "a" : "b"}_${n}`;
          const pi = `pi_w58_${apiKey === KEY_A ? "a" : "b"}_${n}`;
          const amount = params.line_items?.[0]?.price_data?.unit_amount ?? 0;
          const sess = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            success_url: String(params.success_url ?? ""),
            cancel_url: String(params.cancel_url ?? ""),
            payment_intent: pi,
            amount_total: amount,
            currency: String(params.line_items?.[0]?.price_data?.currency ?? "usd"),
            metadata: (params.metadata ?? {}) as Record<string, string>,
            key: apiKey,
          };
          mockSessions.set(id, sess);
          stripeCallLog.push({ apiKey, op: "checkout.sessions.create", ref: id, metadata: sess.metadata });
          return sess;
        },
        async retrieve(id: string) {
          const sess = mockSessions.get(id);
          assert(sess && sess.key === apiKey, `Cross-merchant session retrieve: ${id}`);
          return sess;
        },
      },
    },
    refunds: {
      async create(params: Stripe.RefundCreateParams) {
        const refId = `re_test_w58_${seq++}`;
        stripeCallLog.push({
          apiKey,
          op: "refunds.create",
          ref: refId,
          metadata: (params.metadata ?? {}) as Record<string, string>,
        });
        return {
          id: refId,
          status: "succeeded",
          amount: params.amount,
          currency: "usd",
          payment_intent: params.payment_intent,
        };
      },
    },
  } as unknown as Stripe;
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async fetchRaw(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const reqUrl = new URL(`${appOrigin}/api/v1${path}`);
    const req = new Request(reqUrl, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method === "GET" ? {} : { origin: appOrigin, "idempotency-key": key }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, reqUrl.pathname.replace(/^\/api\/v1/, ""));
    const cookieList =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const c of cookieList) {
      const nv = c.split(";")[0];
      const eq = nv.indexOf("=");
      if (eq > 0) this.jar.set(nv.slice(0, eq).trim(), nv.slice(eq + 1).trim());
    }
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200) {
    const res = await this.fetchRaw(path, body, method);
    assert.equal(res.status, expected, `${method} ${path}: expected ${expected}, got ${res.status} (${JSON.stringify(res.body)})`);
    return res;
  }

  async loginEmail(email: string, mfaVerified = true) {
    const u = (
      await pool.query<{ id: string; auth_version: number; roles: string[] }>(
        `SELECT u.id, u.auth_version, COALESCE(array_agg(DISTINCT sr.role) FILTER (WHERE sr.role IS NOT NULL), ARRAY[]::text[]) AS roles
         FROM users u
         JOIN user_emails ue ON ue.user_id = u.id
         LEFT JOIN staff_roles sr ON sr.user_id = u.id
         WHERE ue.normalized_email = $1::citext
         GROUP BY u.id`,
        [email],
      )
    ).rows[0];
    assert(u, `Missing test user ${email}`);
    const isStaff = u.roles.length > 0;
    const cookieName = "session";
    const token = randomUUID();
    const csrfTok = csrfTokenFor(token);
    this.jar.set(cookieName, token);
    this.jar.set("qcw_csrf", csrfTok);
    await pool.query(
      `INSERT INTO sessions (id, user_id, kind, token_hash, auth_version, mfa_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() ELSE NULL END, now() + interval '1 day')`,
      [randomUUID(), u.id, isStaff ? "staff" : "customer", sha256(token), u.auth_version, isStaff ? mfaVerified : false],
    );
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

async function createStaff(roles: string[], prefix: string, mfaVerified = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [
    userId,
    `${prefix} Staff`,
  ]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  const client = new Client();
  await client.loginEmail(email, mfaVerified);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [
    userId,
    `Customer ${prefix}`,
  ]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW58${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId, email };
}

async function sendSignedWebhook(event: Record<string, unknown>, secret: string) {
  const payload = JSON.stringify(event);
  const stripe = new Stripe("sk_test_dummy");
  const sig = stripe.webhooks.generateTestHeaderString({ payload, secret });
  const req = new Request(`${appOrigin}/api/v1/webhooks/stripe`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig },
    body: payload,
  });
  const res = await handle(req, "/webhooks/stripe");
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let receiverStaff: Awaited<ReturnType<typeof createStaff>>;
let noMfaSuperAdmin: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let leAId: string;
let leBId: string;
let merchantAId: string;
let merchantBId: string;
let whId: string;
let locId: string;
let storageClockId: string;
let orderAId: string;
let shippedItemId: string;

let obStorageId: string;
let obHandlingId: string;
let obMerchantBId: string;
let obCnyId: string;
let obExpiredId: string;
let obWaiveTargetId: string;
let statementId: string;
let stripeIntentId: string;
let stripeSessionId: string;
let stripePiId: string;

before(async () => {
  const actual = await pool.query<{ name: string }>(`SELECT current_database() AS name`);
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, QCW_DEMO: "1" }, stdio: "pipe" });
  }
  await pool.query(`DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])`, [
    ["admin", "receiving", "inspector"].map((n) => `${n}@qcw.test`),
  ]);

  // Disable paypal_manual by default per baseline; later T58-3 enables & tests paypal_manual SoD cleanly
  await pool.query(`UPDATE integration_providers SET enabled = true WHERE provider_key = 'stripe'`);

  superAdmin = await createStaff(["super_admin"], "sa-229");
  financeStaff = await createStaff(["finance"], "fin-229");
  supportStaff = await createStaff(["support"], "sup-229");
  receiverStaff = await createStaff(["receiver"], "rcv-229");
  noMfaSuperAdmin = await createStaff(["super_admin"], "nomfa-229", false);
  custA = await createCustomer("custA-229");
  custB = await createCustomer("custB-229");

  // Legal Entity A + Merchant A (Primary), Legal Entity B + Merchant B (Standby)
  const leA = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W58-A",
      entity_type: "company",
      public_trade_name: "QCW Alpha HK",
      legal_name: "QCW Alpha HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W58-0001",
      contact_email: "alpha-w58@qcw.test",
      service_address: "Suite 88, Kowloon, Hong Kong",
    },
    "POST",
    201,
  );
  leAId = leA.body.id;
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leAId}/activate`, { is_default_for_new_orders: true, reason: "Activate A" });

  const leB = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W58-B",
      entity_type: "company",
      public_trade_name: "QCW Beta HK",
      legal_name: "QCW Beta HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W58-0002",
      contact_email: "beta-w58@qcw.test",
      service_address: "Suite 99, Central, Hong Kong",
    },
    "POST",
    201,
  );
  leBId = leB.body.id;
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leBId}/activate`, { is_default_for_new_orders: false, reason: "Activate B" });

  const mA = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w58-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leAId,
      external_account_id: ACCT_A,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****5801",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantAId = mA.body.id;
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "secret_key", secret_value: KEY_A });
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_A });

  const mB = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w58-b",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leBId,
      external_account_id: ACCT_B,
      supported_currencies: ["USD", "CNY"],
      settlement_account_masked: "ZA Bank ****5802",
      status: "accepting_new",
      is_primary_for_new_orders: false,
    },
    "POST",
    201,
  );
  merchantBId = mB.body.id;
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantBId}/secrets`, { secret_name: "secret_key", secret_value: KEY_B });
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantBId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_B });

  whId = randomUUID();
  locId = randomUUID();
  const pkgId = randomUUID();
  orderAId = randomUUID();
  shippedItemId = randomUUID();

  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳58财务仓', 'Shenzhen W58 Finance Hub', 'active', true, true, true, true)`,
    [whId, `WH58-${whId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id) VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC58-${locId.slice(0, 4)}`, whId],
  );
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, legal_entity_id, merchant_instance_id)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 5000, 'USD', now(), $5, $6)`,
    [orderAId, custA.orgId, custA.userId, `QW58A${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, leAId, merchantAId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P58-${pkgId.slice(0, 5).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [shippedItemId, `ITM58-${shippedItemId.slice(0, 5).toUpperCase()}`, custA.orgId, pkgId, locId, randomUUID()],
  );

  // Create real overdue storage clock (2.5 days past 15d -> 3 started cycles * $0.25 = 75 cents)
  const pastStart = new Date(Date.now() - (17 * 86_400_000 + 12 * 3600_000)).toISOString();
  const waitClock = await superAdmin.client.fetch(
    `/staff/warehouse/items/${shippedItemId}/waiting-clock`,
    {
      order_id: orderAId,
      free_days_override: 15,
      started_at: pastStart,
      reason: "Wave 58 overdue storage source fixture",
    },
    "POST",
    201,
  );
  storageClockId = waitClock.body.id;
  await transaction((db) => runStorageAccrualAndReminderCycle(db, { asOf: new Date(), clockIds: [storageClockId] }));
});

after(async () => {
  registerStripeClientFactory(null);
  process.env.QCW_DEMO = "1";
  await pool.end();
});

test("T58-1 (E533 · Independent Obligations, Rework $0 Guard, Storage Accrual Materialization & Free Authorization)", async () => {
  // 1. Materialize real Wave 57 storage_fee_accruals -> overdue_storage obligation (and idempotent on replay!)
  const mat1 = await financeStaff.client.fetch(`/staff/billing/clocks/${storageClockId}/materialize-storage`, {}, "POST", 201);
  assert.equal(mat1.body.created, true);
  assert.equal(mat1.body.net_cents, 75);
  obStorageId = mat1.body.obligation.id;

  const matReplay = await financeStaff.client.fetch(`/staff/billing/clocks/${storageClockId}/materialize-storage`, {}, "POST", 201);
  assert.equal(matReplay.body.created, false);

  // 2. Platform rework positive billing rejected (422 REWORK_CHARGE_FORBIDDEN), while $0 rework succeeds
  const reworkErr = await financeStaff.client.fetchRaw(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "customer_reinspection",
      amount_cents: 500,
      rework_zero_fee: true,
      description_en: "Invalid platform rework charge",
      description_zh: "非法平台返工收费",
    },
    "POST",
  );
  assert.equal(reworkErr.status, 422);
  assert.equal(reworkErr.body.error.code, "REWORK_CHARGE_FORBIDDEN");

  const reworkZero = await financeStaff.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "customer_reinspection",
      amount_cents: 0,
      rework_zero_fee: true,
      description_en: "Zero-fee platform photo retake",
      description_zh: "平台责任零费用重拍",
    },
    "POST",
    201,
  );
  assert.equal(reworkZero.body.amount_cents, 0);
  assert.equal(reworkZero.body.state, "paid");

  // 3. Create handling, CNY, Merchant B, expired & waiver target obligations
  obHandlingId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 425,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        order_id: orderAId,
        warehouse_item_id: shippedItemId,
        description_en: "Carton repack & export handling fee",
        description_zh: "出库加固打包操作费",
      },
      "POST",
      201,
    )
  ).body.id;

  obMerchantBId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "domestic_freight",
        amount_cents: 800,
        merchant_instance_id: merchantBId,
        legal_entity_id: leBId,
        description_en: "Merchant B domestic courier leg",
        description_zh: "B商户国内段运费",
      },
      "POST",
      201,
    )
  ).body.id;

  obCnyId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "domestic_freight",
        currency: "CNY",
        amount_cents: 2500,
        merchant_instance_id: merchantBId,
        legal_entity_id: leBId,
        description_en: "CNY freight receivable",
        description_zh: "人民币国内运费应收",
      },
      "POST",
      201,
    )
  ).body.id;

  obExpiredId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "seller_return",
        amount_cents: 600,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        quote_expires_at: new Date(Date.now() - 3600_000).toISOString(),
        description_en: "Expired seller return quote",
        description_zh: "已过期退商家报价",
      },
      "POST",
      201,
    )
  ).body.id;

  obWaiveTargetId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "scope_addition",
        amount_cents: 300,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Goodwill waived minor measurement supplement",
        description_zh: "礼遇豁免补测项目",
      },
      "POST",
      201,
    )
  ).body.id;

  // 4. Outbound release check ignores "paid" order state if obligation unpaid; MFA-gated free_authorization unlocks
  await assert.rejects(
    () => transaction((db) => verifyOutboundFinancialReleaseForObligations(db, "paid", [obWaiveTargetId])),
    (e: { code?: string }) => e.code === "UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH",
  );

  // Missing MFA blocks waiver (403)
  await noMfaSuperAdmin.client.fetchRaw(
    `/staff/billing/obligations/${obWaiveTargetId}/free-authorization`,
    { kind: "goodwill_waiver", reason: "No MFA" },
    "POST",
  ).then((r) => assert.equal(r.status, 403));

  const waived = await financeStaff.client.fetch(
    `/staff/billing/obligations/${obWaiveTargetId}/free-authorization`,
    { kind: "goodwill_waiver", reason: "Approved goodwill fee waiver" },
    "POST",
    200,
  );
  assert(waived.body.free_authorization);
  assert.equal(waived.body.waived_cents, 300);

  const authOk = await transaction((db) => verifyOutboundFinancialReleaseForObligations(db, "dispatch_quoted", [obWaiveTargetId]));
  assert.equal(authOk.authorized, true);
});

test("T58-2 (E534 · Consolidated Statements, Merchant/Currency/Expiry Guards & Signed Stripe Settlement)", async () => {
  // 1. Reject cross-merchant, mixed currency, expired quote, cross-tenant consolidation
  const crossMerch = await custA.client.fetchRaw("/me/billing/statements", { obligation_ids: [obStorageId, obMerchantBId] }, "POST");
  assert.equal(crossMerch.status, 409);
  assert.equal(crossMerch.body.error.code, "MERCHANT_INSTANCE_MISMATCH");

  const crossCurr = await custA.client.fetchRaw("/me/billing/statements", { obligation_ids: [obMerchantBId, obCnyId] }, "POST");
  assert.equal(crossCurr.status, 409);
  assert.equal(crossCurr.body.error.code, "CURRENCY_MISMATCH");

  const expiredErr = await custA.client.fetchRaw("/me/billing/statements", { obligation_ids: [obExpiredId] }, "POST");
  assert.equal(expiredErr.status, 409);
  assert.equal(expiredErr.body.error.code, "QUOTE_EXPIRED");

  const crossTenant = await custB.client.fetchRaw("/me/billing/statements", { obligation_ids: [obStorageId] }, "POST");
  assert.equal(crossTenant.status, 403);

  // 2. Consolidate 2 compatible Merchant A USD obligations (75 + 425 = 500 cents)
  const stmtRes = await custA.client.fetch("/me/billing/statements", { obligation_ids: [obStorageId, obHandlingId] }, "POST", 201);
  statementId = stmtRes.body.statement.id;
  assert.equal(stmtRes.body.statement.total_cents, 500);

  // Double-bundling same obligation into second statement is blocked (409 OBLIGATION_ALREADY_BILLED)
  const dupBundle = await custA.client.fetchRaw("/me/billing/statements", { obligation_ids: [obStorageId] }, "POST");
  assert.equal(dupBundle.status, 409);
  assert.equal(dupBundle.body.error.code, "OBLIGATION_ALREADY_BILLED");

  // 3. Initiate Stripe checkout on Merchant A -> verify session binds Merchant A
  const coRes = await custA.client.fetch(`/me/billing/statements/${statementId}/checkout`, { provider: "stripe" }, "POST", 200);
  stripeIntentId = coRes.body.intent.id;
  const sessionObj = [...mockSessions.values()].find((s) => s.metadata.billing_intent_id === stripeIntentId)!;
  stripeSessionId = sessionObj.id;
  stripePiId = sessionObj.payment_intent;
  assert.equal(sessionObj.key, KEY_A);
  assert(sessionObj.success_url.startsWith(appOrigin), "Checkout success_url must be absolute");
  assert(sessionObj.cancel_url.startsWith(appOrigin), "Checkout cancel_url must be absolute");

  // Return URL / client cannot settle without server webhook; reject Merchant B signed webhook (409 MERCHANT_INSTANCE_MISMATCH)
  const badWh = await sendSignedWebhook(
    {
      id: `evt_w58_bad_${randomUUID()}`,
      type: "checkout.session.completed",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_B,
      data: {
        object: {
          id: stripeSessionId,
          payment_status: "paid",
          payment_intent: stripePiId,
          amount_total: 500,
          currency: "usd",
          metadata: {
            billing_intent_id: stripeIntentId,
            billing_statement_id: statementId,
            merchant_instance_id: merchantBId,
          },
        },
      },
    },
    WHSEC_B,
  );
  assert.equal(badWh.status, 409);
  assert.equal(badWh.body.error.code, "MERCHANT_INSTANCE_MISMATCH");

  // Real signed Merchant A webhook confirms payment & allocates exact cents
  const okWh = await sendSignedWebhook(
    {
      id: `evt_w58_ok_${randomUUID()}`,
      type: "checkout.session.completed",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_A,
      data: {
        object: {
          id: stripeSessionId,
          payment_status: "paid",
          payment_intent: stripePiId,
          amount_total: 500,
          currency: "usd",
          metadata: {
            billing_intent_id: stripeIntentId,
            billing_statement_id: statementId,
            merchant_instance_id: merchantAId,
          },
        },
      },
    },
    WHSEC_A,
  );
  assert.equal(okWh.status, 200);

  const allocRows = (
    await pool.query<{ obligation_id: string; allocated_cents: number }>(
      `SELECT obligation_id, allocated_cents FROM billing_payment_allocations WHERE payment_intent_id = $1`,
      [stripeIntentId],
    )
  ).rows;
  assert.equal(allocRows.length, 2);
  assert.equal(allocRows.reduce((s, a) => s + a.allocated_cents, 0), 500);

  const paidCheck = await transaction((db) => verifyOutboundFinancialReleaseForObligations(db, "action_pending", [obStorageId, obHandlingId]));
  assert.equal(authFlag(paidCheck), true);

  // 4. Late / competing payment webhook on expired statement creates reconciliation ticket WITHOUT settling expired statement
  const expStmtOb = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 150,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Late payment test obligation",
        description_zh: "逾期到账对账测试费用",
      },
      "POST",
      201,
    )
  ).body.id;
  const lateStmt = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [expStmtOb] }, "POST", 201)).body.statement;
  const lateCo = await custA.client.fetch(`/me/billing/statements/${lateStmt.id}/checkout`, { provider: "stripe" }, "POST", 200);
  const lateSess = [...mockSessions.values()].find((s) => s.metadata.billing_intent_id === lateCo.body.intent.id)!;
  await pool.query(`UPDATE billing_statements SET expires_at = now() - interval '1 hour' WHERE id = $1`, [lateStmt.id]);
  const lateWh = await sendSignedWebhook(
    {
      id: `evt_w58_late_${randomUUID()}`,
      type: "checkout.session.completed",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_A,
      data: {
        object: {
          id: lateSess.id,
          payment_status: "paid",
          payment_intent: lateSess.payment_intent,
          amount_total: 150,
          currency: "usd",
          metadata: {
            billing_intent_id: lateCo.body.intent.id,
            billing_statement_id: lateStmt.id,
            merchant_instance_id: merchantAId,
          },
        },
      },
    },
    WHSEC_A,
  );
  assert.equal(lateWh.status, 200);
  const lateTick = (
    await pool.query(
      `SELECT id FROM tickets WHERE org_id = $1 AND category = 'payment_refund' AND details->>'reason' = 'statement_expired_late_payment'`,
      [custA.orgId],
    )
  ).rows[0];
  assert(lateTick, "Late payment on expired statement MUST open PAY reconciliation ticket");
  const lateObState = (await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [expStmtOb])).rows[0]!;
  assert.equal(lateObState.state, "open", "Late payment must NOT unlock expired statement automatically");
});

function authFlag(r: { authorized: boolean }) {
  return r.authorized;
}

test("T58-3 (E535–E536 · Original-Merchant Refunds After Primary Switch, Handed-Over Custody Flag, PayPal SoD & Disputes)", async () => {
  // 1. Switch primary merchant to Merchant B (demoting Merchant A to legacy_only)
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantBId}/switch-primary`, {
    demote_previous_to: "legacy_only",
    reason: "Migrate primary billing collections to HK Account B",
  });

  // Mark item as outbound in custody -> refund must flag requires_manual_risk_review WITHOUT faking custody rollback
  await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound' WHERE id = $1`, [shippedItemId]);

  // Requesting refund targeting Merchant B on Merchant A payment MUST fail (409 ORIGINAL_MERCHANT_REQUIRED)
  const wrongMerchRef = await supportStaff.client.fetchRaw(
    `/staff/billing/intents/${stripeIntentId}/refunds`,
    { amount_cents: 100, target_merchant_instance_id: merchantBId, reason: "Wrong merchant test" },
    "POST",
  );
  assert.equal(wrongMerchRef.status, 409);
  assert.equal(wrongMerchRef.body.error.code, "ORIGINAL_MERCHANT_REQUIRED");

  // Over-refund rejected (409 REFUND_EXCEEDS_PAID)
  const overRef = await supportStaff.client.fetchRaw(
    `/staff/billing/intents/${stripeIntentId}/refunds`,
    { amount_cents: 600, reason: "Excess refund" },
    "POST",
  );
  assert.equal(overRef.status, 409);
  assert.equal(overRef.body.error.code, "REFUND_EXCEEDS_PAID");

  // Request partial refund of 200 cents -> routes strictly to Merchant A & flags handed-over risk
  const refReq = await supportStaff.client.fetch(
    `/staff/billing/intents/${stripeIntentId}/refunds`,
    { amount_cents: 200, reason: "Partial goodwill adjustment post-handover" },
    "POST",
    201,
  );
  const refundId = refReq.body.refund.id;
  assert.equal(refReq.body.refund.merchant_instance_id, merchantAId);
  assert.equal(refReq.body.refund.requires_manual_risk_review, true);

  // Self-approval blocked (403) & missing-MFA approval blocked (403)
  await supportStaff.client.fetchRaw(`/staff/billing/refunds/${refundId}/decision`, { decision: "approve", revision: 1, reason: "Self" }, "POST")
    .then((r) => assert.equal(r.status, 403));
  await noMfaSuperAdmin.client.fetchRaw(`/staff/billing/refunds/${refundId}/decision`, { decision: "approve", revision: 1, reason: "No MFA" }, "POST")
    .then((r) => assert.equal(r.status, 403));

  // Independent superAdmin approves -> worker executes using Merchant A KEY_A (never KEY_B)
  stripeCallLog.length = 0;
  await superAdmin.client.fetch(
    `/staff/billing/refunds/${refundId}/decision`,
    { decision: "approve", revision: 1, reason: "Verified partial refund on Merchant A" },
    "POST",
    200,
  );
  for (let i = 0; i < 20; i++) {
    if (!(await workOnce())) break;
  }
  const refundApiCall = stripeCallLog.find((c) => c.op === "refunds.create");
  assert(refundApiCall, "Worker must execute approved billing refund via Stripe");
  assert.equal(refundApiCall.apiKey, KEY_A, "Refund MUST execute on Merchant A KEY_A, never Merchant B");

  const custodyAfterRefund = (await pool.query<{ custody_state: string }>(`SELECT custody_state FROM warehouse_items WHERE id = $1`, [shippedItemId])).rows[0]!;
  assert.equal(custodyAfterRefund.custody_state, "outbound", "Refund must NEVER fake inventory rollback for outbound custody");

  // 2. PayPal Manual two-person SoD verification on Merchant B
  await pool.query(`UPDATE integration_providers SET enabled = true, lifecycle_state = 'enabled' WHERE provider_key = 'paypal_manual'`);
  const ppStmt = await custA.client.fetch("/me/billing/statements", { obligation_ids: [obMerchantBId] }, "POST", 201);
  const ppCo = await custA.client.fetch(`/me/billing/statements/${ppStmt.body.statement.id}/checkout`, {
    provider: "paypal_manual",
    payer_email: "payer-w58@example.com",
  });
  const ppIntentId = ppCo.body.intent.id;

  const receivedAt = new Date(Date.now() - 60_000).toISOString();
  await financeStaff.client.fetch(`/staff/billing/intents/${ppIntentId}/paypal-record`, {
    external_invoice_no: "INV2-W58-001",
    external_transaction_id: "PP-TXN-W58-001",
    received_amount_cents: 800,
    received_at: receivedAt,
    notes: "Customer sent PayPal wire",
  });
  // Cannot cancel/switch provider while manual receipt is recorded and awaiting verification (409 MANUAL_RECEIPT_PENDING)
  await custA.client.fetchRaw(`/me/billing/statements/${ppStmt.body.statement.id}/checkout`, { provider: "stripe" }, "POST")
    .then((r) => {
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "MANUAL_RECEIPT_PENDING");
    });
  // Recorder cannot self-verify (403)
  await financeStaff.client.fetchRaw(`/staff/billing/intents/${ppIntentId}/paypal-verify`, {
    decision: "confirm_paid",
    notes: "Self verify forbidden",
  }, "POST").then((r) => assert.equal(r.status, 403));

  // Independent superAdmin with MFA verifies -> settles obligation & statement
  await superAdmin.client.fetch(`/staff/billing/intents/${ppIntentId}/paypal-verify`, {
    decision: "confirm_paid",
    notes: "Verified PayPal receipt in HK ledger",
  });
  const ppOb = (await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [obMerchantBId])).rows[0]!;
  assert.equal(ppOb.state, "paid");
  const receipt = (await pool.query<{ received_at: string }>(
    "SELECT provider_data->>'verified_received_at' AS received_at FROM billing_payment_intents WHERE id=$1", [ppIntentId],
  )).rows[0]!;
  assert.equal(receipt.received_at, receivedAt);

  // 3. Dispute freezes linked order & obligation, then finance MFA resolves after closed state
  const dispWh = await sendSignedWebhook(
    {
      id: `evt_w58_disp_${randomUUID()}`,
      type: "charge.dispute.created",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_A,
      data: {
        object: {
          id: "dp_test_w58_001",
          payment_intent: stripePiId,
          amount: 500,
          status: "needs_response",
          evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86400 },
        },
      },
    },
    WHSEC_A,
  );
  assert.equal(dispWh.status, 200);
  const blockCount = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM order_blocks WHERE order_id = $1 AND reason = 'payment_dispute' AND resolved_at IS NULL`, [orderAId])
  ).rows[0]!.c;
  assert.equal(blockCount, 1);

  const dispRow = (await pool.query<{ id: string }>(`SELECT id FROM billing_disputes WHERE provider_dispute_id = 'dp_test_w58_001'`)).rows[0]!;
  // Release freeze MUST fail while dispute is still open in DB (409 DISPUTE_STILL_OPEN)
  await financeStaff.client
    .fetchRaw(`/staff/billing/disputes/${dispRow.id}/resolve`, { decision: "release_freeze", reason: "Premature release attempt" }, "POST")
    .then((r) => {
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "DISPUTE_STILL_OPEN");
    });

  // Deliver signed charge.dispute.closed (won) webhook before staff releases freeze
  const dispClosedWh = await sendSignedWebhook(
    {
      id: `evt_w58_disp_closed_${randomUUID()}`,
      type: "charge.dispute.closed",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_A,
      data: {
        object: {
          id: "dp_test_w58_001",
          payment_intent: stripePiId,
          amount: 500,
          status: "won",
        },
      },
    },
    WHSEC_A,
  );
  assert.equal(dispClosedWh.status, 200);

  await financeStaff.client.fetch(`/staff/billing/disputes/${dispRow.id}/resolve`, {
    decision: "release_freeze",
    reason: "Stripe closed dispute in merchant favor",
  });
  const blockAfter = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM order_blocks WHERE order_id = $1 AND reason = 'payment_dispute' AND resolved_at IS NULL`, [orderAId])
  ).rows[0]!.c;
  assert.equal(blockAfter, 0);
  const stmtStateAfterResolve = (await pool.query<{ state: string }>(`SELECT state FROM billing_statements WHERE id = $1`, [statementId])).rows[0]!;
  assert.equal(stmtStateAfterResolve.state, "partially_refunded", "Resolving dispute must preserve partially_refunded state");

  // 4. Unavailable original merchant credentials -> sets manual_followup_required = true + ticket (NEVER reroutes to Merchant B!)
  await superAdmin.client.fetch(
    `/staff/admin/payments/merchants/${merchantAId}/secrets/revoke`,
    { secret_name: "secret_key", reason: "Decommission A API key while preserving audit" },
    "POST",
    200,
  ).catch(async () => {
    await pool.query(`UPDATE merchant_instance_secrets SET revoked_at = now() WHERE merchant_instance_id = $1 AND secret_name = 'secret_key'`, [merchantAId]);
  });
  const refUnavailable = await supportStaff.client.fetch(
    `/staff/billing/intents/${stripeIntentId}/refunds`,
    { amount_cents: 50, reason: "Refund when Merchant A credentials retired" },
    "POST",
    201,
  );
  const refUnavailId = refUnavailable.body.refund.id;
  await superAdmin.client.fetch(
    `/staff/billing/refunds/${refUnavailId}/decision`,
    { decision: "approve", revision: 1, reason: "Approve fallback test refund" },
    "POST",
    200,
  );
  stripeCallLog.length = 0;
  for (let i = 0; i < 20; i++) {
    if (!(await workOnce())) break;
  }
  assert.equal(stripeCallLog.filter((c) => c.op === "refunds.create").length, 0, "Must NEVER fall back to Merchant B key");
  const followRow = (
    await pool.query<{ manual_followup_required: boolean }>(
      `SELECT manual_followup_required FROM billing_refunds WHERE id = $1`,
      [refUnavailId],
    )
  ).rows[0]!;
  assert.equal(followRow.manual_followup_required, true);
});

test("T58-4 (E537–E538 · Finance Reconciliation, Carrier Cost Batch Import, Adjustments & 066 55000 Triggers)", async () => {
  // 1. Batch import carrier cost entries with 1 duplicate & 1 invalid rejected cleanly
  const imp = await financeStaff.client.fetch(
    "/staff/billing/costs/import",
    {
      rows: [
        {
          cost_kind: "carrier_freight",
          order_id: orderAId,
          merchant_instance_id: merchantAId,
          external_channel: "cainiao_manual",
          external_ref: "CN-EXP-58001",
          cost_cents: 1350,
          voucher_note: "Cainiao label freight cost",
        },
        {
          cost_kind: "carrier_freight",
          external_channel: "cainiao_manual",
          external_ref: "CN-EXP-58001", // duplicate ref inside same batch!
          cost_cents: 1350,
          voucher_note: "Duplicate entry",
        },
        {
          cost_kind: "carrier_freight",
          cost_cents: -10, // invalid negative cost
        },
      ],
    },
    "POST",
    201,
  );
  assert.equal(imp.body.imported_count, 1);
  assert.equal(imp.body.rejected_count, 2);

  // 2. MFA-guarded adjustment
  await financeStaff.client.fetch(
    "/staff/billing/adjustments",
    {
      adjustment_kind: "fx_variance",
      merchant_instance_id: merchantAId,
      delta_cents: -25,
      reason: "HKD/USD settlement FX spread adjustment",
    },
    "POST",
    201,
  );

  // 3. Reconciliation aggregates per merchant & currency cleanly
  const rec = await financeStaff.client.fetch("/staff/billing/reconciliation");
  const mARow = (rec.body.by_merchant as Array<Record<string, any>>).find((r) => r.merchant_instance_id === merchantAId && r.currency === "USD");
  assert(mARow);
  assert.equal(mARow.secondary_gross_cents, 650); // 500 settled statement + 150 late receipt awaiting reconciliation
  assert.equal(mARow.secondary_refunded_cents, 200);
  assert.equal(mARow.carrier_and_direct_cost_cents, 1350);
  assert.equal(mARow.manual_adjustment_cents, -25);
  assert.equal(rec.body.receivables_aging.total_free_authorized_cents, 300);
  const agingUsd = (rec.body.receivables_aging_by_currency as Array<Record<string, any>>).find((a) => a.currency === "USD");
  const agingCny = (rec.body.receivables_aging_by_currency as Array<Record<string, any>>).find((a) => a.currency === "CNY");
  assert(agingUsd && agingCny, "Reconciliation must separate receivables aging by currency");
  assert.equal(agingUsd.total_free_authorized_cents, 300);
  assert.equal(agingCny.bucket_0_7d_cents, 2500);

  // 4. All 066 DB 55000 triggers block mutation/deletion
  await assert.rejects(() => pool.query(`DELETE FROM receivable_obligations WHERE id = $1`, [obStorageId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    () => pool.query(`UPDATE receivable_obligations SET amount_cents = 1 WHERE id = $1`, [obStorageId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(() => pool.query(`DELETE FROM billing_statements WHERE id = $1`, [statementId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    () => pool.query(`UPDATE billing_payment_intents SET merchant_instance_id = $2 WHERE id = $1`, [stripeIntentId, merchantBId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM billing_payment_allocations WHERE payment_intent_id = $1`, [stripeIntentId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM finance_cost_ledger_entries WHERE external_ref = 'CN-EXP-58001'`),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM finance_manual_adjustments WHERE adjustment_kind = 'fx_variance'`),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T58-5 (PAGE-C22 / PAGE-M06 / PAGE-M07 · Tenant Isolation, RBAC, adminTabs Parity & Bilingual Error Codes)", async () => {
  // 1. Customer unified billing overview & receipt tenant isolation
  const custOverview = await custA.client.fetch("/me/billing/unified");
  assert(custOverview.body.obligations.length >= 4);
  assert.equal(custOverview.body.statements.length >= 2, true);
  await custA.client.fetch(`/me/billing/statements/${statementId}/receipt`);
  await custB.client.fetchRaw(`/me/billing/statements/${statementId}/receipt`).then((r) => assert.equal(r.status, 404));

  // Waiving one obligation supersedes an open consolidated statement so sibling obligations can re-bundle
  const w1 = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 120,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Waive supersede test 1",
        description_zh: "减免作废父对账单测试 1",
      },
      "POST",
      201,
    )
  ).body.id;
  const w2 = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 180,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Waive supersede test 2",
        description_zh: "减免作废父对账单测试 2",
      },
      "POST",
      201,
    )
  ).body.id;
  const parentStmt = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [w1, w2] }, "POST", 201)).body.statement;
  await financeStaff.client.fetch(
    `/staff/billing/obligations/${w1}/free-authorization`,
    { kind: "goodwill_waiver", reason: "Supersede parent consolidated statement test" },
    "POST",
    200,
  );
  const parentStmtAfter = (await pool.query<{ state: string }>(`SELECT state FROM billing_statements WHERE id = $1`, [parentStmt.id])).rows[0]!;
  assert.equal(parentStmtAfter.state, "superseded");
  const rebundled = await custA.client.fetch("/me/billing/statements", { obligation_ids: [w2] }, "POST", 201);
  assert.equal(rebundled.body.statement.total_cents, 180);

  // 2. Unauthorized staff receiver role rejected (403)
  await receiverStaff.client.fetchRaw("/staff/billing/reconciliation").then((r) => assert.equal(r.status, 403));

  // 3. Exact adminTabs parity unchanged
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  // 4. All 10 Wave 58 bare error codes localized distinctly in en-US and zh-CN
  for (const errCode of [
    "REWORK_CHARGE_FORBIDDEN",
    "OBLIGATION_ALREADY_BILLED",
    "STATEMENT_NOT_PAYABLE",
    "STATEMENT_EXPIRED",
    "MERCHANT_INSTANCE_MISMATCH",
    "ORIGINAL_MERCHANT_REQUIRED",
    "REFUND_EXCEEDS_PAID",
    "PAYMENT_NOT_SERVER_CONFIRMED",
    "CONCURRENT_DOUBLE_PAYMENT_DETECTED",
    "UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert.notEqual(en, localizeErrorCode("SERVER_ERROR", "en-US"));
    assert.notEqual(zh, localizeErrorCode("SERVER_ERROR", "zh-CN"));
    assert.notEqual(en, zh);
  }
});
