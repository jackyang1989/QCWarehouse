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
process.env.QCW_DEMO = "1";
process.env.NODE_ENV = "test";
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { registerStripeClientFactory, resolveMerchantStripeCredentials } = await import("../packages/core/payment-merchants");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KEY_A = "sk_test_wave37_alpha_0001";
const WHSEC_A = "whsec_wave37_alpha_0001";
const ACCT_A = "acct_wave37_alpha";
const KEY_B = "sk_test_wave37_beta_0001";
const WHSEC_B = "whsec_wave37_beta_0001";
const ACCT_B = "acct_wave37_beta";

type MockSession = {
  id: string;
  url: string;
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  amount_total: number;
  currency: string;
  livemode: boolean;
  payment_intent: string;
  metadata: Record<string, string>;
  key: string;
};

let seqCounter = 1;
const mockSessions = new Map<string, MockSession>();
const stripeCallLog: Array<{ apiKey: string; op: string; ref?: string }> = [];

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
          const n = seqCounter++;
          const prefix = apiKey === KEY_A ? "cs_test_w37a_" : "cs_test_w37b_";
          const id = `${prefix}${n}`;
          const pi = `pi_${apiKey === KEY_A ? "w37a" : "w37b"}_${n}`;
          const amount = params.line_items?.[0]?.price_data?.unit_amount ?? 0;
          const sess: MockSession = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            amount_total: amount,
            currency: "usd",
            livemode: false,
            payment_intent: pi,
            metadata: (params.metadata ?? {}) as Record<string, string>,
            key: apiKey,
          };
          mockSessions.set(id, sess);
          stripeCallLog.push({ apiKey, op: "checkout.sessions.create", ref: id });
          return sess;
        },
        async retrieve(id: string) {
          stripeCallLog.push({ apiKey, op: "checkout.sessions.retrieve", ref: id });
          const sess = mockSessions.get(id);
          assert(sess && sess.key === apiKey, `Cross-merchant session retrieve: ${id} with ${apiKey}`);
          return sess;
        },
        async expire(id: string) {
          stripeCallLog.push({ apiKey, op: "checkout.sessions.expire", ref: id });
          const sess = mockSessions.get(id)!;
          sess.status = "expired";
          return sess;
        },
      },
    },
    paymentIntents: {
      async retrieve(piId: string) {
        stripeCallLog.push({ apiKey, op: "paymentIntents.retrieve", ref: piId });
        const sess = [...mockSessions.values()].find((s) => s.payment_intent === piId);
        assert(sess && sess.key === apiKey, `Cross-merchant PI retrieve: ${piId} with ${apiKey}`);
        const chargeId = `ch_${piId}`;
        return {
          id: piId,
          status: "succeeded",
          livemode: false,
          amount_received: sess.amount_total,
          currency: "usd",
          metadata: sess.metadata,
          latest_charge: {
            id: chargeId,
            paid: true,
            livemode: false,
            amount: sess.amount_total,
            currency: "usd",
            payment_intent: piId,
            receipt_url: `https://pay.stripe.com/receipts/${chargeId}`,
          },
        };
      },
    },
    events: {
      async list() {
        stripeCallLog.push({ apiKey, op: "events.list" });
        return { data: [], has_more: false };
      },
    },
  } as unknown as Stripe;
});

class Client {
  private jar = new Map<string, string>();
  async fetch(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method === "GET" ? {} : { "idempotency-key": key }),
        origin: appOrigin,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const h of res.headers.getSetCookie()) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${path} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: parsed };
  }

  async loginWithMfa(email: string, freshMfa = true) {
    const { body: otp } = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const { body: out } = await this.fetch(
      "/auth/otp/verify",
      { challenge_id: otp.challenge_id, code: otp.demo_code },
      "POST",
      200,
    );
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(
        freshMfa
          ? "update sessions set mfa_at = now() where token_hash = $1"
          : "update sessions set mfa_at = now() - interval '2 hours' where token_hash = $1",
        [sha256(cookie)],
      );
    }
    return out;
  }
}

async function postSignedWebhook(path: string, eventObj: Stripe.Event, whsec: string, expected = 200) {
  const payload = JSON.stringify(eventObj);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: whsec });
  const req = new Request(`${appOrigin}/api/v1${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": sig,
    },
    body: payload,
  });
  const res = await handle(req, path);
  const data = await res.json();
  assert.equal(res.status, expected, `Webhook ${path} expected ${expected} got ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

function makeCheckoutCompletedEvent(sess: MockSession, accountId: string, createdOffset = -5): Stripe.Event {
  return {
    id: `evt_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    object: "event",
    api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000) + createdOffset,
    account: accountId,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: "checkout.session.completed",
    data: {
      object: {
        id: sess.id,
        object: "checkout.session",
        amount_total: sess.amount_total,
        currency: "usd",
        livemode: false,
        payment_status: "paid",
        status: "complete",
        payment_intent: sess.payment_intent,
        metadata: sess.metadata,
      } as unknown as Stripe.Checkout.Session,
    },
  };
}

async function createIsolatedCustomer(email: string, orgName: string, recCode: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en', 'active')`, [userId, orgName]);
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
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, orgName]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`, [
    userId,
    orgId,
    recCode,
  ]);
  await pool.query(`INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status) VALUES ($1, $2, $3, 'active')`, [
    orgId,
    userId,
    recCode,
  ]);
  return { userId, orgId, email, receivingCode: recCode };
}

async function insertWarehouseItem(orgId: string, receivedBy: string, itemCode: string, itemId = randomUUID()) {
  const pkgId = randomUUID();
  const pkgCode = `P-${randomUUID().slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, received_quantity, state)
     VALUES ($1, $2, $3, $4, now(), 1, 'checked_in')`,
    [pkgId, pkgCode, orgId, receivedBy],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, org_id, package_id, intake_batch_id, code, identity_state, condition_state, custody_state, received_at)
     VALUES ($1, $2, $3, $4, $5, 'identified', 'good', 'stored', now())`,
    [itemId, orgId, pkgId, randomUUID(), itemCode],
  );
  return itemId;
}

const fullAcks = {
  terms_accepted: true,
  scope_limitations_accepted: true,
  storage_policy_accepted: true,
  no_aql_certification_accepted: true,
};

let adminClient: Client;
let reviewerClient: Client;
let receivingId: string;
let customerA: { userId: string; orgId: string; email: string; receivingCode: string };
let customerB: { userId: string; orgId: string; email: string; receivingCode: string };
let clientA: Client;
let clientB: Client;
let tShirtId: string;
let measurementCapId: string;
let pricingBookId: string;
let leAId: string;
let leBId: string;
let merchantAId: string;
let merchantBId: string;

before(async () => {
  const actual = await pool.query<{ name: string }>("select current_database() name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query("delete from verification_challenges where target_email::text = any($1::text[])", [
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "finance@qcw.test"].map((x) => x),
  ]);

  adminClient = new Client();
  await adminClient.loginWithMfa("admin@qcw.test", true);
  await adminClient.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await adminClient.fetch("/staff/admin/capabilities", {
    code: "measurement_tool",
    method: "calibrated_tape_ruler",
  }, "POST", 200);
  measurementCapId = capTool.body.id;

  reviewerClient = new Client();
  await reviewerClient.loginWithMfa("reviewer@qcw.test", true);
  await reviewerClient.fetch(`/staff/admin/capabilities/${measurementCapId}/approve`, {}, "POST", 200);

  const { body: modList } = await adminClient.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerClient.fetch("/staff/admin/knowledge/entities/inspection_module/batch-publish", {
    ids: modList.items.map((m: { id: string }) => m.id),
    public_sellable: true,
    note: "Publish modules for Wave 37",
  }, "POST", 200);

  const { body: mtList } = await adminClient.fetch("/staff/admin/measurement-templates");
  await reviewerClient.fetch("/staff/admin/measurement-templates/batch-publish", {
    ids: (mtList.templates ?? []).map((t: { id: string }) => t.id),
    note: "Publish measurement templates for Wave 37",
  }, "POST", 200);

  const { body: ptList } = await adminClient.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items
    .filter((p: { category_slug: string }) => p.category_slug === "apparel")
    .map((p: { id: string }) => p.id);
  await reviewerClient.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
    ids: apparelPts,
    public_sellable: true,
    note: "Publish apparel product types for Wave 37",
  }, "POST", 200);

  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected apparel_modular_usd book");
  pricingBookId = book.id;
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "wave37 seed" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "wave37 publish" }, "POST", 200);

  // Set clear order_fixed_fee_cents=500 so fixed-fee + group allocations are exercised cleanly
  const { body: bookDetail } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`);
  await adminClient.fetch("/staff/admin/pricing/books", {
    id: pricingBookId,
    code: bookDetail.book.code,
    name_zh: bookDetail.book.name_zh,
    name_en: bookDetail.book.name_en,
    description_zh: bookDetail.book.description_zh,
    description_en: bookDetail.book.description_en,
    currency: bookDetail.book.currency,
    rounding_mode: bookDetail.book.rounding_mode,
    auto_volume_discount_enabled: false,
    minimum_order_cents: 0,
    order_fixed_fee_cents: 500,
    max_online_quantity: bookDetail.book.max_online_quantity,
    max_online_total_cents: bookDetail.book.max_online_total_cents,
    quote_validity_hours: bookDetail.book.quote_validity_hours,
    complexity_rates: bookDetail.book.complexity_rates,
    module_rates: bookDetail.book.module_rates,
    service_rules: bookDetail.book.service_rules,
  });
  await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "wave37 v2" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "wave37 v2 publish" }, "POST", 200);

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;
  receivingId = (
    await pool.query<{ user_id: string }>(
      `SELECT u.id AS user_id FROM users u JOIN user_emails e ON e.user_id = u.id WHERE e.normalized_email = 'receiving@qcw.test'`,
    )
  ).rows[0]!.user_id;

  // Create two HK/US Legal Entities & Merchant Instances (A = primary sandbox initially, B = standby sandbox)
  const leA = await adminClient.fetch("/staff/admin/legal-entities", {
    entity_code: "QCW-W37-A",
    entity_type: "company",
    public_trade_name: "QCW Alpha HK",
    legal_name: "QCW Alpha HK Limited",
    jurisdiction: "HK",
    registration_no: "BR-HK-W37-0001",
    contact_email: "alpha-w37@qcw.test",
    service_address: "Suite 10, Kowloon, Hong Kong",
  }, "POST", 201);
  leAId = leA.body.id;
  await adminClient.fetch(`/staff/admin/legal-entities/${leAId}/activate`, {
    is_default_for_new_orders: true,
    reason: "Activate Legal Entity A for Wave 37",
  }, "POST", 200);

  const leB = await adminClient.fetch("/staff/admin/legal-entities", {
    entity_code: "QCW-W37-B",
    entity_type: "company",
    public_trade_name: "QCW Beta HK",
    legal_name: "QCW Beta HK Limited",
    jurisdiction: "HK",
    registration_no: "BR-HK-W37-0002",
    contact_email: "beta-w37@qcw.test",
    service_address: "Suite 20, Central, Hong Kong",
  }, "POST", 201);
  leBId = leB.body.id;
  await adminClient.fetch(`/staff/admin/legal-entities/${leBId}/activate`, {
    is_default_for_new_orders: false,
    reason: "Activate Legal Entity B for Wave 37",
  }, "POST", 200);

  const mA = await adminClient.fetch("/staff/admin/merchant-instances", {
    instance_code: "stripe-w37-a",
    provider: "stripe",
    environment: "sandbox",
    legal_entity_id: leAId,
    external_account_id: ACCT_A,
    supported_currencies: ["USD"],
    settlement_account_masked: "ZA Bank ****3701",
    status: "accepting_new",
    is_primary_for_new_orders: true,
  }, "POST", 201);
  merchantAId = mA.body.id;
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "secret_key", secret_value: KEY_A });
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_A });

  const mB = await adminClient.fetch("/staff/admin/merchant-instances", {
    instance_code: "stripe-w37-b",
    provider: "stripe",
    environment: "sandbox",
    legal_entity_id: leBId,
    external_account_id: ACCT_B,
    supported_currencies: ["USD"],
    settlement_account_masked: "ZA Bank ****3702",
    status: "accepting_new",
    is_primary_for_new_orders: false,
  }, "POST", 201);
  merchantBId = mB.body.id;
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantBId}/secrets`, { secret_name: "secret_key", secret_value: KEY_B });
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantBId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_B });

  customerA = await createIsolatedCustomer(`w37-a-${randomUUID().slice(0, 6)}@qcw.test`, "Wave37 Cust A", `QCW-W37A-${randomUUID().slice(0, 4).toUpperCase()}`);
  customerB = await createIsolatedCustomer(`w37-b-${randomUUID().slice(0, 6)}@qcw.test`, "Wave37 Cust B", `QCW-W37B-${randomUUID().slice(0, 4).toUpperCase()}`);

  // Publish non-demo terms_versions so currentTerms() resolves cleanly when QCW_DEMO="0"
  for (const kind of ["terms", "privacy", "restricted_items", "report_notice"] as const) {
    const dt = await adminClient.fetch("/staff/admin/terms", {
      kind,
      version: `2026.12-${randomUUID().slice(0, 6)}`,
      content_md: `# QC Warehouse ${kind} Policy\nEffective production legal terms for ${kind}.`,
    }, "POST", 201);
    await adminClient.fetch(`/staff/admin/terms/${dt.body.id}/publish`, {});
  }

  clientA = new Client();
  await clientA.loginWithMfa(customerA.email);
  clientB = new Client();
  await clientB.loginWithMfa(customerB.email);
});

after(async () => {
  registerStripeClientFactory(null);
  await pool.end();
});

test("PKG-6 Wave 37 (TASK-207 · E442–E444): Review & Pay, Commercial Snapshot, Allocations & Original-Merchant Settlement", async (t) => {
  let cart1Id = "";
  let order1Id = "";
  let order1No = "";
  let charge1Id = "";
  let payment1Id = "";
  let sess1!: MockSession;

  await t.test("T37-1: Zero-OCR, zero-profile 2-group cart validates acks/terms/channel & freezes quote + Merchant A", async () => {
    // Ensure OCR disabled does NOT block Review & Pay
    await pool.query("update integration_providers set enabled = false where domain = 'ocr'");

    const created = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
    cart1Id = created.body.cart.id;

    // 2 mixed service groups, zero photos / zero SKU / zero size chart
    await clientA.fetch(`/me/commerce/carts/${cart1Id}/service-groups`, {
      service_type: "inspection",
      group_label: "T-Shirts Lot A",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 3,
      purchased_base_inspection_qty: 3,
      preset: "basic",
      module_coverages: [],
    }, "POST", 201);
    await clientA.fetch(`/me/commerce/carts/${cart1Id}/service-groups`, {
      service_type: "compare",
      group_label: "T-Shirts Compare Pair",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "basic",
      module_coverages: [],
    }, "POST", 201);

    // Reject missing acknowledgements (422 ACK_REQUIRED)
    await clientA.fetch(`/cart/${cart1Id}/pay`, {
      channel: "stripe",
      report_locale_set: ["en-US", "zh-CN"],
      primary_report_locale: "zh-CN",
      acknowledgements: { ...fullAcks, no_aql_certification_accepted: false },
    }, "POST", 422);

    // Reject disabled PayPal Manual (409 CHANNEL_DISABLED, non-blocking for Stripe)
    const ppDisabled = await clientA.fetch(`/cart/${cart1Id}/pay`, {
      channel: "paypal_manual",
      report_locale_set: ["en-US", "zh-CN"],
      primary_report_locale: "zh-CN",
      acknowledgements: fullAcks,
    }, "POST", 409);
    assert.equal(ppDisabled.body.error.code, "CHANNEL_DISABLED");

    // Switch QCW_DEMO="0" for real Stripe checkout + merchant vault binding
    process.env.QCW_DEMO = "0";
    try {
      // Stale terms_version_id rejects 409 TERMS_VERSION_STALE
      const staleTerms = await clientA.fetch(`/cart/${cart1Id}/pay`, {
        channel: "stripe",
        terms_version_id: randomUUID(),
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(staleTerms.body.error.code, "TERMS_VERSION_STALE");

      const res = await clientA.fetch(`/cart/${cart1Id}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US", "zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
        customer_notes: "Deliver both English and Chinese QC reports.",
      });
      assert.equal(res.body.state, "requires_payment");
      assert.equal(res.body.already_converted, false);
      assert.equal(res.body.merchant_instance_id, merchantAId);
      assert.equal(res.body.legal_entity_id, leAId);
      assert.ok(String(res.body.checkout_url).startsWith("https://checkout.stripe.com/c/pay/"));

      order1Id = res.body.order_id;
      order1No = res.body.order_public_no;
      charge1Id = res.body.charge_item_id;
      payment1Id = res.body.attempt_id;
      const pRow = (await pool.query<{ provider_ref: string; merchant_instance_id: string }>(
        "select provider_ref, merchant_instance_id from payments where id = $1",
        [payment1Id],
      )).rows[0]!;
      assert.equal(pRow.merchant_instance_id, merchantAId);
      sess1 = mockSessions.get(pRow.provider_ref)!;
      assert.equal(sess1.key, KEY_A);
      assert.deepEqual(res.body.commercial_snapshot.report_locale_set, ["en-US", "zh-CN"]);
      assert.equal(res.body.commercial_snapshot.primary_report_locale, "zh-CN");
      assert.equal(res.body.commercial_snapshot.merchant_binding.instance_code, "stripe-w37-a");
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T37-2: Anti-double-charge reuse, mid-flight merchant switch to B, webhook-only unlock, immutable allocations & receipt on KEY_A", async () => {
    process.env.QCW_DEMO = "0";
    try {
      // Calling POST /cart/:id/pay again reuses SAME order & charge (anti-double-order, anti-double-charge)
      const beforeOrderCnt = Number((await pool.query("select count(*)::int c from orders where org_id = $1", [customerA.orgId])).rows[0].c);
      const replay = await clientA.fetch(`/cart/${cart1Id}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US", "zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      });
      assert.equal(replay.body.order_id, order1Id);
      assert.equal(replay.body.charge_item_id, charge1Id);
      const afterOrderCnt = Number((await pool.query("select count(*)::int c from orders where org_id = $1", [customerA.orgId])).rows[0].c);
      assert.equal(afterOrderCnt, beforeOrderCnt);

      // Before webhook: Send Your Items MUST stay locked and allocations MUST be empty
      const preCtx = await clientA.fetch(`/orders/${order1Id}/payment-context`);
      assert.equal(preCtx.body.order.send_items_unlocked, false);
      assert.equal(preCtx.body.allocations.length, 0);
      assert.equal(preCtx.body.receivable_links[0].status, "linked");

      // Switch primary merchant to Merchant B BEFORE webhook arrives (demoting Merchant A to legacy_only)!
      await adminClient.fetch(`/staff/admin/payments/merchants/${merchantBId}/switch-primary`, {
        demote_previous_to: "legacy_only",
        reason: "Rotate primary to Beta HK before Order 1 settles",
      });

      // Verified Stripe webhook signed by Merchant A settles Order 1 under Merchant A cleanly
      const evtA = makeCheckoutCompletedEvent(sess1, ACCT_A);
      await postSignedWebhook("/webhooks/stripe/stripe-w37-a", evtA, WHSEC_A, 200);

      // Duplicate webhook (AT-17) is idempotent without double allocation
      await postSignedWebhook("/webhooks/stripe/stripe-w37-a", evtA, WHSEC_A, 200);

      const postCtx = await clientA.fetch(`/orders/${order1Id}/payment-context`);
      assert.equal(postCtx.body.order.state, "awaiting_samples");
      assert.equal(postCtx.body.order.send_items_unlocked, true);
      assert.equal(postCtx.body.merchant_binding.merchant_instance_id, merchantAId);
      assert.equal(postCtx.body.receivable_links[0].status, "paid");

      // Cent-exact payment_allocations: 2 service_group rows + 1 order_fixed_fee row, SUM === charge amount
      const allocs = postCtx.body.allocations as Array<{ allocation_key: string; allocation_kind: string; allocated_cents: number; merchant_instance_id: string }>;
      assert.equal(allocs.length, 3);
      assert.ok(allocs.every((a) => a.merchant_instance_id === merchantAId));
      const allocSum = allocs.reduce((s, a) => s + a.allocated_cents, 0);
      assert.equal(allocSum, postCtx.body.commercial_snapshot.total_cents);

      // Cart transitioned to converted & product history auto-precipitated ONLY after payment
      const cartRow = (await pool.query<{ status: string }>("select status from commerce_carts where id = $1", [cart1Id])).rows[0]!;
      assert.equal(cartRow.status, "converted");
      const histCount = Number((await pool.query("select count(*)::int c from customer_product_history where org_id = $1 and source_order_id = $2", [customerA.orgId, order1Id])).rows[0].c);
      assert.equal(histCount, 2);

      // Re-paying already converted cart returns already_converted cleanly without new order/charge
      const postPay = await clientA.fetch(`/cart/${cart1Id}/pay`, { channel: "stripe", acknowledgements: fullAcks });
      assert.equal(postPay.body.state, "paid");
      assert.equal(postPay.body.already_converted, true);
      assert.equal(postPay.body.order_id, order1Id);

      // DB immutability triggers block post-payment tampering (SQLSTATE 55000)
      await assert.rejects(
        pool.query("update payment_allocations set allocated_cents = 1 where payment_id = $1", [payment1Id]),
        (e: { code?: string }) => e.code === "55000",
      );
      await assert.rejects(
        pool.query("update orders set merchant_instance_id = $2 where id = $1", [order1Id, merchantBId]),
        (e: { code?: string }) => e.code === "55000",
      );

      // Stripe receipt on Order 1 routes strictly to KEY_A (never KEY_B)
      stripeCallLog.length = 0;
      const rcpt = await clientA.fetch(`/charges/${charge1Id}/receipt`);
      assert.ok(String(rcpt.body.receipt_url).startsWith("https://pay.stripe.com/receipts/"));
      assert.ok(stripeCallLog.some((c) => c.apiKey === KEY_A && c.op === "paymentIntents.retrieve"));
      assert.equal(stripeCallLog.some((c) => c.apiKey === KEY_B && c.op === "paymentIntents.retrieve"), false);
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  async function seedMeasurementArchive(referenceId: string) {
    const { resolvePublishedMeasurementForProductType } = await import("../packages/core/measurement-templates");
    const client = await pool.connect();
    try {
      const template = await resolvePublishedMeasurementForProductType(client,"t_shirt",null,false);
      assert(template,"The reference-match fixture needs the published T-shirt measurement template.");
      const values = Object.fromEntries(template.points
        .filter(point => point.value_type==="numeric" && point.report_visible)
        .map((point,index) => [point.point_id,40+index]));
      assert(Object.keys(values).length>=5);
      const label = `W37-BASELINE-${referenceId}`;
      await client.query(`insert into golden_sample_benchmarks (
        benchmark_code,org_id,item_id,reference_sample_id,category_slug,state,seal_code,archived_measurement_spec_hash,
        measurement_snapshot,proposed_by,qa_approved_by,qa_approved_at,sealed_by,sealed_at,custody_receivable_settled
      ) select $1,r.org_id,r.item_id,r.id,'apparel','active',$1,$2,$3::jsonb,
        $4,reviewer.user_id,now(),$4,now(),true
        from reference_samples r join user_emails reviewer on reviewer.normalized_email='reviewer@qcw.test' where r.id=$5`,
      [label,createHash("sha256").update(JSON.stringify(values)).digest("hex"),JSON.stringify(values),receivingId,referenceId]);
    } finally {
      client.release();
    }
  }

  await t.test("T37-3: Atomic pre-payment revalidation blocks price drift, revoked capability, inactive category & invalid TASK-228A benchmark", async () => {
    // Seed an active Golden Sample benchmark on Customer A's item for apparel
    const refId = randomUUID();
    const itemId = await insertWarehouseItem(customerA.orgId, receivingId, "ITEM-W37-GS-01");
    await pool.query(
      `INSERT INTO reference_samples (
         id, org_id, item_id, revision, state, benchmark_state, category_slug,
         qa_approved_by, custody_contract_id, custody_receivable_settled, expires_at, authorization_snapshot
       ) VALUES ($1, $2, $3, 1, 'active', 'active', 'apparel', $4, $5, true, now() + interval '30 days', '{"spec_hash":"w37gs"}'::jsonb)`,
      [refId, customerA.orgId, itemId, receivingId, randomUUID()],
    );
    await seedMeasurementArchive(refId);

    const cart2Res = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "zh-CN" }, "POST", 201);
    const cart2Id = cart2Res.body.cart.id;
    await clientA.fetch(`/me/commerce/carts/${cart2Id}/service-groups`, {
      service_type: "reference_match",
      group_label: "Match Golden T-Shirt",
      catalog_product_type_id: tShirtId,
      reference_sample_id: refId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "custom",
      module_coverages: [{ module_code: "M02", coverage_qty: 2, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
    }, "POST", 201);

    // Prepare cart snapshot at v2 prices
    await clientA.fetch("/cart/checkout", { cart_id: cart2Id, acknowledgements: fullAcks }, "POST", 200);

    // 1) Publish v3 Pricing Book bumping order_fixed_fee_cents from 500 -> 900 -> /cart/:id/pay rejects 409 PRICE_CHANGED_RECONFIRM_REQUIRED without confirm_price_change
    const { body: bookDetail } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`);
    await adminClient.fetch("/staff/admin/pricing/books", {
      id: pricingBookId,
      code: bookDetail.book.code,
      name_zh: bookDetail.book.name_zh,
      name_en: bookDetail.book.name_en,
      description_zh: bookDetail.book.description_zh,
      description_en: bookDetail.book.description_en,
      currency: bookDetail.book.currency,
      rounding_mode: bookDetail.book.rounding_mode,
      auto_volume_discount_enabled: false,
      minimum_order_cents: 0,
      order_fixed_fee_cents: 900,
      max_online_quantity: bookDetail.book.max_online_quantity,
      max_online_total_cents: bookDetail.book.max_online_total_cents,
      quote_validity_hours: bookDetail.book.quote_validity_hours,
      complexity_rates: bookDetail.book.complexity_rates,
      module_rates: bookDetail.book.module_rates,
      service_rules: bookDetail.book.service_rules,
    });
    await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "wave37 v3" }, "POST", 200);
    await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "wave37 v3 publish" }, "POST", 200);

    process.env.QCW_DEMO = "0";
    try {
      const priceDrift = await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: false,
      }, "POST", 409);
      assert.equal(priceDrift.body.error.code, "PRICE_CHANGED_RECONFIRM_REQUIRED");

      // 2) Revoking required capability blocks M02 payment (422 CAPABILITY_NOT_READY), then restoring re-enables
      await pool.query("update capabilities set revoked_at = now() where id = $1", [measurementCapId]);
      const capBlocked = await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: true,
      }, "POST", 422);
      assert.equal(capBlocked.body.error.code, "CAPABILITY_NOT_READY");
      await pool.query("update capabilities set revoked_at = null where id = $1", [measurementCapId]);

      // 3) Invalid TASK-228A Golden Sample benchmark (custody unpaid / frozen) MUST fail closed before payment
      await pool.query("update reference_samples set custody_receivable_settled = false where id = $1", [refId]);
      await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: true,
      }, "POST", 409);
      await pool.query("update reference_samples set custody_receivable_settled = true where id = $1", [refId]);

      // 4) Benchmark version drift between cart preparation and payment rejects 409 BENCHMARK_VERSION_CHANGED
      await pool.query("update reference_samples set revision = revision + 1 where id = $1", [refId]);
      const driftRes = await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: true,
      }, "POST", 409);
      assert.equal(driftRes.body.error.code, "BENCHMARK_VERSION_CHANGED");
      await pool.query("update reference_samples set revision = revision - 1 where id = $1", [refId]);

      // 5) Inactive category rejects cleanly (422 CATEGORY_NOT_ACTIVE)
      await pool.query("update categories set status = 'PAUSED' where slug = 'apparel'");
      const catInactive = await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: true,
      }, "POST", 422);
      assert.equal(catInactive.body.error.code, "CATEGORY_NOT_ACTIVE");
      await pool.query("update categories set status = 'ACTIVE' where slug = 'apparel'");

      // Restored active benchmark + active category + confirm_price_change = true succeeds cleanly onto Merchant B!
      const paidCart2 = await clientA.fetch(`/cart/${cart2Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
        confirm_price_change: true,
      });
      assert.equal(paidCart2.body.merchant_instance_id, merchantBId);
      assert.equal(paidCart2.body.commercial_snapshot.order_fixed_fee_cents, 900);
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T37-4: Quote expiry, renew-cart-quote, processing guard, release-expired & late webhook safety", async () => {
    const c3Res = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
    const cart3Id = c3Res.body.cart.id;
    await clientA.fetch(`/me/commerce/carts/${cart3Id}/service-groups`, {
      service_type: "inspection",
      group_label: "Expiry Test Apparel",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "basic",
      module_coverages: [],
    }, "POST", 201);

    process.env.QCW_DEMO = "0";
    try {
      const p3 = await clientA.fetch(`/cart/${cart3Id}/pay`, {
        channel: "stripe",
        report_locale_set: ["zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      });
      const ord3Id = p3.body.order_id;
      const chg3OldId = p3.body.charge_item_id;
      const oldPayRow = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [p3.body.attempt_id])).rows[0]!;
      const oldSess = mockSessions.get(oldPayRow.provider_ref)!;

      // Renew quote on same order -> voids chg3OldId, marks old receivable link 'superseded', issues revision 2!
      const renewed = await clientA.fetch(`/orders/${ord3Id}/payment/renew-cart-quote`, { confirm_price_change: true });
      assert.equal(renewed.body.revision, 2);
      assert.notEqual(renewed.body.charge_item_id, chg3OldId);
      const oldLink = (await pool.query<{ status: string }>("select status from commerce_quote_receivable_links where charge_item_id = $1", [chg3OldId])).rows[0]!;
      assert.equal(oldLink.status, "superseded");

      // Expired accepted quote (revision 3 inserted with past expires_at) MUST reject POST /charges/:id/checkout with 409 QUOTE_EXPIRED
      const expQid = randomUUID();
      const expCid = randomUUID();
      await pool.query(
        `INSERT INTO inspection_quotes (id, order_id, revision, line_snapshot, terms_snapshot, amount_cents, currency, expires_at, accepted_at)
         SELECT $1, order_id, 3, line_snapshot, terms_snapshot, amount_cents, currency, now() - interval '10 minutes', now() - interval '40 minutes'
         FROM inspection_quotes WHERE order_id = $2 AND revision = 2`,
        [expQid, ord3Id],
      );
      await pool.query(
        `INSERT INTO charge_items (id, org_id, purpose, inspection_quote_id, amount_cents, currency, merchant_instance_id, legal_entity_id, snapshot)
         SELECT $1, org_id, 'inspection', $2, amount_cents, currency, merchant_instance_id, legal_entity_id, snapshot
         FROM charge_items WHERE id = $3`,
        [expCid, expQid, renewed.body.charge_item_id],
      );
      await clientA.fetch(`/charges/${expCid}/checkout`, { quote_revision: 3 }, "POST", 409);

      // Renew again after expired revision 3 -> void old charges & issue clean payable revision 4
      const renewed2 = await clientA.fetch(`/orders/${ord3Id}/payment/renew-cart-quote`, { confirm_price_change: true });
      assert.equal(renewed2.body.revision, 4);

      // Late webhook for voided chg3OldId MUST open payment_refund ticket without unlocking or allocating ord3Id!
      const lateEvt = makeCheckoutCompletedEvent(oldSess, ACCT_B);
      await postSignedWebhook("/webhooks/stripe/stripe-w37-b", lateEvt, WHSEC_B, 200);
      const ctxAfterLate = await clientA.fetch(`/orders/${ord3Id}/payment-context`);
      assert.equal(ctxAfterLate.body.order.send_items_unlocked, false);
      assert.equal(ctxAfterLate.body.allocations.length, 0);
      const refundTkt = (await pool.query<{ c: number }>("select count(*)::int c from tickets where order_id = $1 and category = 'payment_refund'", [ord3Id])).rows[0]!;
      assert.ok(refundTkt.c >= 1);

      // While a payment attempt is actively processing, release-expired rejects 409 PAYMENT_PROCESSING
      const procPayId = randomUUID();
      await pool.query(
        `INSERT INTO payments (id, charge_item_id, provider, state, amount_cents, merchant_instance_id, idempotency_key)
         VALUES ($1, $2, 'stripe', 'processing', $3, $4, $5)`,
        [procPayId, renewed2.body.charge_item_id, renewed2.body.amount_cents, merchantBId, `proc-${procPayId}`],
      );
      const releaseBlocked = await clientA.fetch(`/me/commerce/carts/${cart3Id}/release-expired`, {}, "POST", 409);
      assert.equal(releaseBlocked.body.error.code, "PAYMENT_PROCESSING");

      // Once processing clears (canceled/failed), release-expired transitions cart back to draft & voids receivable link
      await pool.query("update payments set state = 'canceled' where id = $1", [procPayId]);
      const released = await clientA.fetch(`/me/commerce/carts/${cart3Id}/release-expired`, {}, "POST", 200);
      assert.equal(released.body.released, true);
      assert.equal(released.body.cart.status, "draft");
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T37-5: Cross-tenant 404 isolation & zero plaintext secret exposure", async () => {
    await clientB.fetch(`/orders/${order1Id}/payment-context`, undefined, "GET", 404);
    await clientB.fetch(`/orders/${order1Id}/payment/renew-cart-quote`, { confirm_price_change: true }, "POST", 404);
    await clientB.fetch(`/cart/${cart1Id}/pay`, { channel: "stripe", acknowledgements: fullAcks }, "POST", 404);
    await clientB.fetch(`/me/commerce/carts/${cart1Id}/release-expired`, {}, "POST", 404);

    const ctxA = await clientA.fetch(`/orders/${order1Id}/payment-context`);
    const dump = JSON.stringify(ctxA.body);
    assert.equal(dump.includes(KEY_A), false);
    assert.equal(dump.includes(KEY_B), false);
    assert.equal(dump.includes(WHSEC_A), false);
    assert.equal(dump.includes(WHSEC_B), false);

    // Ensure GET /orders/{id}/payment still preserves strict core.openapi.yaml schema (no extra keys added!)
    const stdPay = await clientA.fetch(`/orders/${order1Id}/payment`);
    assert.deepEqual(Object.keys(stdPay.body).sort(), ["charge", "state"]);
  });

  await t.test("T37-6: Audit P1 regressions (fail-closed merchant, unpaid cancelled/on_hold guard, PayPal/Stripe concurrency, draft benchmark drift)", async () => {
    // 1) P1-1: Bound merchant without credentials or revoked MUST fail closed in checkout without falling back to global env
    const cRevCart = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
    const revCartId = cRevCart.body.cart.id;
    await clientA.fetch(`/me/commerce/carts/${revCartId}/service-groups`, {
      service_type: "inspection",
      group_label: "Revoked Merchant Guard",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    }, "POST", 201);

    process.env.QCW_DEMO = "0";
    try {
      const revPay = await clientA.fetch(`/cart/${revCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      const revChargeId = revPay.body.charge_item_id;
      const revOrderId = revPay.body.order_id;
      const deadMerchId = randomUUID();
      await pool.query(
        `INSERT INTO merchant_instances (
           id, instance_code, provider, environment, legal_entity_id,
           external_account_id, supported_currencies, settlement_account_masked,
           status, is_primary_for_new_orders, config_version
         ) VALUES ($1, 'stripe-w37-dead', 'stripe', 'sandbox', $2, 'acct_dead_37', ARRAY['USD'], 'acct_****dead', 'revoked', false, 1)`,
        [deadMerchId, leBId],
      );
      // Point a fresh charge item at the revoked merchant and cancel any prior attempt -> MUST fail closed (503) with ZERO global env fallback!
      await pool.query(`UPDATE payments SET state = 'canceled' WHERE charge_item_id = $1`, [revChargeId]);
      await pool.query(`UPDATE charge_items SET merchant_instance_id = $2 WHERE id = $1`, [revChargeId, deadMerchId]);
      const failClosed = await clientA.fetch(`/charges/${revChargeId}/checkout`, { quote_revision: 1 }, "POST", 503);
      assert.equal(failClosed.body.error.code, "STRIPE_UNAVAILABLE");

      // P1-2: Unpaid cancelled or on_hold cart order MUST return 409 ORDER_CANCELLED / ORDER_ON_HOLD (never state='paid')
      await pool.query(`UPDATE orders SET state = 'on_hold', held_from_state = 'awaiting_payment' WHERE id = $1`, [revOrderId]);
      const onHoldRes = await clientA.fetch(`/cart/${revCartId}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(onHoldRes.body.error.code, "ORDER_ON_HOLD");

      await pool.query(`UPDATE orders SET state = 'cancelled' WHERE id = $1`, [revOrderId]);
      const cancelledRes = await clientA.fetch(`/cart/${revCartId}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(cancelledRes.body.error.code, "ORDER_CANCELLED");

      // Paid Order 1 MUST return its originally frozen merchantAId even though primary is merchantBId
      const convPay = await clientA.fetch(`/cart/${cart1Id}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
      });
      assert.equal(convPay.body.state, "paid");
      assert.equal(convPay.body.merchant_instance_id, merchantAId);
      assert.equal(convPay.body.legal_entity_id, leAId);

      // 2) P1-3a & P1-3b: Customer-reported PayPal blocks superseding, AND changing locale on open Stripe expires old Stripe session FIRST!
      const cConcRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const concCartId = cConcRes.body.cart.id;
      await clientA.fetch(`/me/commerce/carts/${concCartId}/service-groups`, {
        service_type: "inspection",
        group_label: "Concurrency Guard Apparel",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 2,
        purchased_base_inspection_qty: 2,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);

      const payInit = await clientA.fetch(`/cart/${concCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      const concOrderId = payInit.body.order_id;
      const firstAttemptRow = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [payInit.body.attempt_id])).rows[0]!;
      const firstSess = mockSessions.get(firstAttemptRow.provider_ref)!;
      assert.equal(firstSess.status, "open");

      // Customer changes report_locale_set -> MUST expire firstSess remotely BEFORE opening second session
      stripeCallLog.length = 0;
      const payLocaleChanged = await clientA.fetch(`/cart/${concCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US", "zh-CN"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      assert.equal(firstSess.status, "expired");
      assert.ok(stripeCallLog.some((c) => c.op === "checkout.sessions.expire" && c.ref === firstSess.id));
      const secondAttemptRow = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [payLocaleChanged.body.attempt_id])).rows[0]!;
      const secondSess = mockSessions.get(secondAttemptRow.provider_ref)!;
      assert.notEqual(secondSess.id, firstSess.id);
      assert.equal(secondSess.status, "open");

      // If secondSess already completed on Stripe before webhook processed, changing locale refuses 409 PAYMENT_PROCESSING without mutating cart!
      secondSess.status = "complete";
      const completeBlocked = await clientA.fetch(`/cart/${concCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(completeBlocked.body.error.code, "PAYMENT_PROCESSING");

      // Customer-reported PayPal Manual transfer on another cart also blocks voiding via /pay or renew-cart-quote (409 PAYMENT_PROCESSING)
      const ppOrderCartRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const ppCartId = ppOrderCartRes.body.cart.id;
      await clientA.fetch(`/me/commerce/carts/${ppCartId}/service-groups`, {
        service_type: "inspection",
        group_label: "PayPal Self-Report Guard",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);
      const ppInit = await clientA.fetch(`/cart/${ppCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      await pool.query(
        `UPDATE payments
         SET provider = 'paypal_manual', provider_ref = 'pp_manual_claim_1',
             provider_data = jsonb_build_object('customer_reported_paid_at', now()::text)
         WHERE id = $1`,
        [ppInit.body.attempt_id],
      );
      const ppPayBlocked = await clientA.fetch(`/cart/${ppCartId}/pay`, {
        channel: "stripe",
        report_locale_set: ["zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(ppPayBlocked.body.error.code, "PAYMENT_PROCESSING");
      const ppRenewBlocked = await clientA.fetch(`/orders/${ppInit.body.order_id}/payment/renew-cart-quote`, {}, "POST", 409);
      assert.equal(ppRenewBlocked.body.error.code, "PAYMENT_PROCESSING");

      // Clean up open checkouts on concOrderId for hygiene
      await pool.query(`UPDATE payments SET state = 'canceled' WHERE charge_item_id IN (SELECT id FROM charge_items WHERE inspection_quote_id IN (SELECT id FROM inspection_quotes WHERE order_id = $1))`, [concOrderId]);

      // 3) P1-4: Real UI draft cart flow catches Golden Sample benchmark revision bump cleanly!
      const refDraftId = randomUUID();
      const draftItemId = await insertWarehouseItem(customerA.orgId, receivingId, "ITEM-W37-DRAFT-GS");
      await pool.query(
        `INSERT INTO reference_samples (
           id, org_id, item_id, revision, state, benchmark_state, category_slug,
           qa_approved_by, custody_contract_id, custody_receivable_settled, expires_at, authorization_snapshot
         ) VALUES ($1, $2, $3, 1, 'active', 'active', 'apparel', $4, $5, true, now() + interval '30 days', '{"spec_hash":"draft_gs"}'::jsonb)`,
        [refDraftId, customerA.orgId, draftItemId, receivingId, randomUUID()],
      );
      await seedMeasurementArchive(refDraftId);
      const draftCartRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const draftCartId = draftCartRes.body.cart.id;
      await clientA.fetch(`/me/commerce/carts/${draftCartId}/service-groups`, {
        service_type: "reference_match",
        group_label: "Draft Flow Benchmark Check",
        catalog_product_type_id: tShirtId,
        reference_sample_id: refDraftId,
        expected_inbound_qty: 2,
        purchased_base_inspection_qty: 2,
        preset: "custom",
        module_coverages: [{ module_code: "M02", coverage_qty: 2, overlap_mode: "allow_overlap", unit_cents: 0, subtotal_cents: 0 }],
      }, "POST", 201);
      // Step 3 preview reprice keeps cart.status === 'draft'
      const rep = await clientA.fetch(`/me/commerce/carts/${draftCartId}/reprice`, {}, "POST", 200);
      assert.equal(rep.body.bundle.cart.status, "draft");
      // Bump benchmark revision 1 -> 2 while cart is still draft
      await pool.query("update reference_samples set revision = 2 where id = $1", [refDraftId]);
      const driftErr = await clientA.fetch(`/cart/${draftCartId}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
      }, "POST", 409);
      assert.equal(driftErr.body.error.code, "BENCHMARK_VERSION_CHANGED");
      // After explicit Step 3 reprice refreshes locked_benchmark_version=2, checkout succeeds
      await clientA.fetch(`/me/commerce/carts/${draftCartId}/reprice`, {}, "POST", 200);
      const driftOk = await clientA.fetch(`/cart/${draftCartId}/pay`, {
        channel: "stripe",
        acknowledgements: fullAcks,
      });
      assert.equal(driftOk.body.state, "requires_payment");
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T37-7: Audit P2 regressions (re-quote history precipitation, env merchant scoping, consents+price confirm on renew, full idempotency hash & zh-CN errors)", async () => {
    // 1) P2-5: Release cart to draft -> add 2nd group -> re-pay -> settle -> BOTH groups auto-precipitate!
    const cP2Res = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
    const cP2Id = cP2Res.body.cart.id;
    await clientA.fetch(`/me/commerce/carts/${cP2Id}/service-groups`, {
      service_type: "inspection",
      group_label: "Original Group One",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    }, "POST", 201);

    process.env.QCW_DEMO = "0";
    try {
      const pFirst = await clientA.fetch(`/cart/${cP2Id}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      const ordP2Id = pFirst.body.order_id;
      const att1 = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [pFirst.body.attempt_id])).rows[0]!;
      const sessFirst = mockSessions.get(att1.provider_ref)!;
      // Mark attempt canceled/released then call release-expired
      await pool.query("update payments set state = 'canceled' where id = $1", [pFirst.body.attempt_id]);
      sessFirst.status = "expired";
      await clientA.fetch(`/me/commerce/carts/${cP2Id}/release-expired`, {}, "POST", 200);

      // Add a brand-new 2nd group while released to draft, then re-pay & confirm via webhook!
      await clientA.fetch(`/me/commerce/carts/${cP2Id}/service-groups`, {
        service_type: "inspection",
        group_label: "Added Group Two",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 2,
        purchased_base_inspection_qty: 2,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);

      const pSecond = await clientA.fetch(`/cart/${cP2Id}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        confirm_price_change: true,
        acknowledgements: fullAcks,
      });
      assert.equal(pSecond.body.order_id, ordP2Id);
      const att2 = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [pSecond.body.attempt_id])).rows[0]!;
      await postSignedWebhook("/webhooks/stripe/stripe-w37-b", makeCheckoutCompletedEvent(mockSessions.get(att2.provider_ref)!, ACCT_B), WHSEC_B, 200);

      const histRows = (
        await pool.query<{ display_alias: string }>(
          `SELECT display_alias FROM customer_product_history WHERE org_id = $1 AND source_order_id = $2 ORDER BY display_alias`,
          [customerA.orgId, ordP2Id],
        )
      ).rows;
      assert.equal(histRows.length, 2);
      assert.deepEqual(histRows.map((r) => r.display_alias), ["Added Group Two", "Original Group One"]);

      // 2) P2-6: prepareCartCheckout MUST ignore a primary 'live' merchant when active Stripe env is 'sandbox'
      const liveMerchId = randomUUID();
      await pool.query(
        `INSERT INTO merchant_instances (
           id, instance_code, provider, environment, legal_entity_id,
           external_account_id, supported_currencies, settlement_account_masked,
           status, is_primary_for_new_orders, config_version
         ) VALUES ($1, 'stripe-w37-live-iso', 'stripe', 'live', $2, 'acct_live_37', ARRAY['USD'], 'acct_****live', 'accepting_new', true, 1)`,
        [liveMerchId, leBId],
      );
      const cEnvRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const cEnvId = cEnvRes.body.cart.id;
      await clientA.fetch(`/me/commerce/carts/${cEnvId}/service-groups`, {
        service_type: "inspection",
        group_label: "Env Scope Check",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);
      await pool.query("UPDATE integration_providers SET environment = 'live' WHERE provider_key = 'stripe'");
      try {
        const beforeSessions = mockSessions.size;
        const prepBlocked = await clientA.fetch("/cart/checkout", { cart_id: cEnvId, acknowledgements: fullAcks }, "POST", 409);
        assert.equal(prepBlocked.body.error.code, "PRODUCTION_APPROVAL_REQUIRED");
        const payBlocked = await clientA.fetch(`/cart/${cEnvId}/pay`, { channel: "stripe", acknowledgements: fullAcks }, "POST", 409);
        assert.equal(payBlocked.body.error.code, "PRODUCTION_APPROVAL_REQUIRED");
        assert.equal(mockSessions.size, beforeSessions);
        const state = (await pool.query("SELECT status, converted_order_id FROM commerce_carts WHERE id = $1", [cEnvId])).rows[0];
        assert.deepEqual(state, { status: "draft", converted_order_id: null });
      } finally {
        await pool.query("UPDATE integration_providers SET environment = 'sandbox' WHERE provider_key = 'stripe'");
      }
      await clientA.fetch("/cart/checkout", { cart_id: cEnvId, acknowledgements: fullAcks }, "POST", 200);
      const envCart = (await pool.query<{ selected_merchant_instance_id: string }>("select selected_merchant_instance_id from commerce_carts where id = $1", [cEnvId])).rows[0]!;
      assert.equal(envCart.selected_merchant_instance_id, merchantBId);
      await pool.query("delete from merchant_instances where id = $1", [liveMerchId]);

      // 3) P2-7 & P2-8: Idempotency hash includes report_locale_set/customer_notes AND renew-cart-quote logs consents + enforces price confirm
      const cIdempRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const cIdempId = cIdempRes.body.cart.id;
      await clientA.fetch(`/me/commerce/carts/${cIdempId}/service-groups`, {
        service_type: "inspection",
        group_label: "Idempotency & Renew Audit",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);
      const sharedKey = randomUUID();
      const idemp1 = await clientA.fetch(`/cart/${cIdempId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      }, "POST", 200, sharedKey);
      await clientA.fetch(`/cart/${cIdempId}/pay`, {
        channel: "stripe",
        report_locale_set: ["zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      }, "POST", 409, sharedKey);

      // Renew quote on idemp1.body.order_id adds a second consents row
      const consentsBefore = Number((await pool.query("select count(*)::int c from consents where order_id = $1", [idemp1.body.order_id])).rows[0].c);
      await clientA.fetch(`/orders/${idemp1.body.order_id}/payment/renew-cart-quote`, { confirm_price_change: false }, "POST", 200);
      const consentsAfter = Number((await pool.query("select count(*)::int c from consents where order_id = $1", [idemp1.body.order_id])).rows[0].c);
      assert.equal(consentsAfter, consentsBefore + 1);

      // Publish v4 pricing book (fixed fee 900 -> 1200) -> renew without confirm_price_change fails 409 PRICE_CHANGED_RECONFIRM_REQUIRED!
      const { body: bookV } = await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}`);
      await adminClient.fetch("/staff/admin/pricing/books", {
        id: pricingBookId,
        code: bookV.book.code,
        name_zh: bookV.book.name_zh,
        name_en: bookV.book.name_en,
        description_zh: bookV.book.description_zh,
        description_en: bookV.book.description_en,
        currency: bookV.book.currency,
        rounding_mode: bookV.book.rounding_mode,
        auto_volume_discount_enabled: false,
        minimum_order_cents: 0,
        order_fixed_fee_cents: 1200,
        max_online_quantity: bookV.book.max_online_quantity,
        max_online_total_cents: bookV.book.max_online_total_cents,
        quote_validity_hours: bookV.book.quote_validity_hours,
        complexity_rates: bookV.book.complexity_rates,
        module_rates: bookV.book.module_rates,
        service_rules: bookV.book.service_rules,
      });
      await adminClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/submit`, { note: "v4 fee bump for P2-7 test" }, "POST", 200);
      await reviewerClient.fetch(`/staff/admin/pricing/books/${pricingBookId}/publish`, { note: "v4 fee bump publish" }, "POST", 200);
      const renewDrift = await clientA.fetch(`/orders/${idemp1.body.order_id}/payment/renew-cart-quote`, { confirm_price_change: false }, "POST", 409);
      assert.equal(renewDrift.body.error.code, "PRICE_CHANGED_RECONFIRM_REQUIRED");
      const renewConfirmed = await clientA.fetch(`/orders/${idemp1.body.order_id}/payment/renew-cart-quote`, { confirm_price_change: true }, "POST", 200);
      assert.equal(renewConfirmed.body.commercial_snapshot.order_fixed_fee_cents, 1200);

      // Round-2 [P1]: Quoted cart with active unvoided charge CANNOT edit/delete groups until release-expired (protects payment_allocations FK),
      // and after release-expired, changing SKU/label at identical price MUST re-quote (no stale activeCharge reuse)!
      const cFpRes = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
      const cFpId = cFpRes.body.cart.id;
      const gFpRes = await clientA.fetch(`/me/commerce/carts/${cFpId}/service-groups`, {
        service_type: "inspection",
        group_label: "Original Label V1",
        optional_sku_ref: "SKU-V1",
        catalog_product_type_id: tShirtId,
        expected_inbound_qty: 1,
        purchased_base_inspection_qty: 1,
        preset: "basic",
        module_coverages: [],
      }, "POST", 201);
      const gFpId = gFpRes.body.service_group.id;
      const fpPay1 = await clientA.fetch(`/cart/${cFpId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      const fpDelBlocked = await clientA.fetch(`/me/commerce/carts/${cFpId}/service-groups/${gFpId}`, undefined, "DELETE", 409);
      assert.equal(fpDelBlocked.body.error.code, "CART_NOT_EDITABLE");
      const fpPatchBlocked = await clientA.fetch(`/me/commerce/carts/${cFpId}/service-groups/${gFpId}`, { group_label: "Tamper" }, "PATCH", 409);
      assert.equal(fpPatchBlocked.body.error.code, "CART_NOT_EDITABLE");

      // Release cleanly, edit group label & SKU at IDENTICAL total price, then /cart/:id/pay MUST issue a new charge & update order_lines!
      const fpAtt1 = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [fpPay1.body.attempt_id])).rows[0]!;
      await pool.query("update payments set state = 'canceled' where id = $1", [fpPay1.body.attempt_id]);
      mockSessions.get(fpAtt1.provider_ref)!.status = "expired";
      await clientA.fetch(`/me/commerce/carts/${cFpId}/release-expired`, {}, "POST", 200);
      await clientA.fetch(`/me/commerce/carts/${cFpId}/service-groups/${gFpId}`, {
        group_label: "Updated Label V2",
        optional_sku_ref: "SKU-V2",
      }, "PATCH", 200);
      const fpPay2 = await clientA.fetch(`/cart/${cFpId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      assert.notEqual(fpPay2.body.charge_item_id, fpPay1.body.charge_item_id);
      assert.equal(fpPay2.body.commercial_snapshot.groups[0].group_label, "Updated Label V2");
      const lineSnap = (await pool.query<{ draft_items: Array<{ sku_code?: string; name?: string }> }>("select draft_items from order_lines where order_id = $1", [fpPay2.body.order_id])).rows[0]!;
      assert.equal(lineSnap.draft_items[0]?.sku_code, "SKU-V2");

      // Also verify /cart/from-history (even WITHOUT cart_id) rejects 409 CART_NOT_EDITABLE while cFpId has an unvoided charge!
      const histRow = (await pool.query<{ id: string }>("select id from customer_product_history where org_id = $1 limit 1", [customerA.orgId])).rows[0]!;
      const fromHistBlocked = await clientA.fetch("/cart/from-history", {
        history_product_id: histRow.id,
        expected_inbound_qty: 1,
      }, "POST", 409);
      assert.equal(fromHistBlocked.body.error.code, "CART_NOT_EDITABLE");

      // Release cFpId, change structure_answers (at IDENTICAL price & SKU/label), then /cart/:id/pay MUST issue a new charge_item_id!
      const fpAtt2 = (await pool.query<{ provider_ref: string }>("select provider_ref from payments where id = $1", [fpPay2.body.attempt_id])).rows[0]!;
      await pool.query("update payments set state = 'canceled' where id = $1", [fpPay2.body.attempt_id]);
      mockSessions.get(fpAtt2.provider_ref)!.status = "expired";
      await clientA.fetch(`/me/commerce/carts/${cFpId}/release-expired`, {}, "POST", 200);
      await clientA.fetch(`/me/commerce/carts/${cFpId}/service-groups/${gFpId}`, {
        structure_answers: { fabric_weight_gsm: 220, collar_style: "crewneck" },
      }, "PATCH", 200);
      const fpPay3 = await clientA.fetch(`/cart/${cFpId}/pay`, {
        channel: "stripe",
        report_locale_set: ["en-US"],
        primary_report_locale: "en-US",
        acknowledgements: fullAcks,
      });
      assert.notEqual(fpPay3.body.charge_item_id, fpPay2.body.charge_item_id);

      // Round-2 [P2-1]: When primary is absent while vaulted secrets exist in active env, fail closed with NO_ACTIVE_PRIMARY_MERCHANT (never legacy_global)
      await pool.query("update merchant_instances set status = 'paused' where id = $1", [merchantBId]);
      try {
        const noPrimary = await resolveMerchantStripeCredentials(pool, { forNewCheckout: true });
        assert.equal(noPrimary.available, false);
        assert.equal(noPrimary.source, "unavailable");
        assert.equal(noPrimary.reason, "NO_ACTIVE_PRIMARY_MERCHANT");
      } finally {
        await pool.query("update merchant_instances set status = 'accepting_new' where id = $1", [merchantBId]);
      }

      // P2-8 & Round-2 [P2-2]: Bilingual zh-CN error localizations cover all newly audited checkout codes
      for (const code of [
        "TERMS_VERSION_STALE",
        "PAYMENT_PROCESSING",
        "CART_NOT_FOUND",
        "EMPTY_CART",
        "LIVE_PAYMENTS_DISABLED",
        "STRIPE_UNAVAILABLE",
        "QUOTE_EXPIRED",
        "PAYMENT_MODE_MISMATCH",
        "CHECKOUT_UNAVAILABLE",
        "TERMS_UNAVAILABLE",
        "IDEMPOTENCY_CONFLICT",
        "ACCOUNT_SERVICE_RESTRICTED",
        "REFERENCE_SAMPLE_NOT_FOUND",
        "BENCHMARK_CATEGORY_MISMATCH",
        "CART_NOT_EDITABLE",
        "ALREADY_PAID",
      ]) {
        const zhMsg = localizeErrorCode(code, "zh-CN", "FALLBACK");
        assert.notEqual(zhMsg, "FALLBACK", `Missing zh-CN localization for ${code}`);
        assert.match(zhMsg, /[\u4e00-\u9fff]/, `Expected Chinese text for ${code}: ${zhMsg}`);
      }
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });
});
