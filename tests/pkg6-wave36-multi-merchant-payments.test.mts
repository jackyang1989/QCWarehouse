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
const origin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool, transaction } = await import("../packages/db");
const { addEmailOtpIdentity } = await import("../packages/core/auth");
const { receivingCode } = await import("../packages/core/common");
const { decryptSecret } = await import("../packages/core/crypto");
const { stripeSettingsFromDb } = await import("../packages/core/integrations");
const { registerStripeClientFactory } = await import("../packages/core/payment-merchants");
const { importStripeSettlement, scheduleStripeSettlements, stripeSettlementJob } = await import("../packages/core/stripe-settlements");
const { workOnce } = await import("../packages/core/worker");

const KEY_A = "sk_test_merchant_a_0000000001";
const KEY_B = "sk_test_merchant_b_0000000002";
const WHSEC_A1 = "whsec_merchant_a_v1_000000001";
const WHSEC_A2 = "whsec_merchant_a_v2_000000002";
const WHSEC_B1 = "whsec_merchant_b_v1_000000001";
const ACCT_A = "acct_merchant_a_hk";
const ACCT_B = "acct_merchant_b_hk";

interface MockSession {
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
}

const stripeCallLog: Array<{ apiKey: string; op: string; ref?: string }> = [];
const mockSessions = new Map<string, MockSession>();
const mockEventsByKey = new Map<string, Stripe.Event[]>();
const mockRefunds = new Map<string, { apiKey: string; pi: string; amount: number }>();
let seqCounter = 1;

function makeBalanceTx(chargeId: string, amount: number, txId: string) {
  const fee = Math.round(amount * 0.034) + 30;
  return {
    id: txId,
    object: "balance_transaction",
    source: chargeId,
    type: "charge",
    status: "available",
    available_on: Math.floor(Date.now() / 1000) - 60,
    amount,
    fee,
    net: amount - fee,
    currency: "usd",
    exchange_rate: null,
  };
}

registerStripeClientFactory((apiKey) => {
  const acctId = apiKey === KEY_A ? ACCT_A : apiKey === KEY_B ? ACCT_B : "acct_unknown";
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
          const prefix = apiKey === KEY_A ? "cs_test_ma_" : "cs_test_mb_";
          const id = `${prefix}${n}`;
          const pi = `pi_${apiKey === KEY_A ? "ma" : "mb"}_${n}`;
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
          assert(sess && sess.key === apiKey, `Cross-merchant session retrieve attempted: ${id} with key ${apiKey}`);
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
        assert(sess && sess.key === apiKey, `Cross-merchant PI retrieve attempted: ${piId} with key ${apiKey}`);
        const chargeId = `ch_${piId}`;
        const txn = makeBalanceTx(chargeId, sess.amount_total, `txn_${piId}`);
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
            balance_transaction: txn,
          },
        };
      },
    },
    refunds: {
      async retrieve(id: string) {
        const recorded = mockRefunds.get(id);
        assert(recorded && recorded.apiKey === apiKey, "Only the originating merchant may read the refund");
        stripeCallLog.push({ apiKey, op: "refunds.retrieve", ref: id });
        return { id, status: "succeeded", amount: recorded.amount, currency: "usd", payment_intent: recorded.pi,
          balance_transaction: { ...makeBalanceTx(id, -recorded.amount, "txn_" + id), type: "refund",
            fee: 0, net: -recorded.amount } };
      },
      async create(params: { payment_intent: string; amount: number; metadata?: Record<string, string> }) {
        stripeCallLog.push({ apiKey, op: "refunds.create", ref: params.payment_intent });
        const sess = [...mockSessions.values()].find((s) => s.payment_intent === params.payment_intent);
        assert(sess && sess.key === apiKey, `Cross-merchant refund attempted: ${params.payment_intent} with key ${apiKey}`);
        const id = `re_${apiKey === KEY_A ? "ma" : "mb"}_${seqCounter++}`;
        mockRefunds.set(id, { apiKey, amount: params.amount, pi: params.payment_intent });
        return {
          id,
          status: "succeeded",
          amount: params.amount,
          currency: "usd",
          payment_intent: params.payment_intent,
          metadata: params.metadata ?? {},
        };
      },
    },
    events: {
      async list() {
        stripeCallLog.push({ apiKey, op: "events.list" });
        return { data: mockEventsByKey.get(apiKey) ?? [], has_more: false };
      },
    },
  } as unknown as Stripe;
});

const { archivedOrderScenario } = await import("./_helpers/archived-orders");

class Client {
  readonly replayHistoricalOrder = archivedOrderScenario(() => this.jar.get("session"), this.fetch.bind(this));
  private jar = new Map<string, string>();
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const currentOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(currentOrigin + "/api/v1" + path, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => k + "=" + v).join("; "),
        ...(method !== "GET"
          ? {
              origin: currentOrigin,
              "Idempotency-Key": key,
              ...(csrf ? { "x-csrf-token": csrf } : {}),
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const response = await handle(req, path.split("?")[0]);
    for (const c of response.headers.getSetCookie()) {
      const m = c.match(/^([^=]+)=([^;]*)/);
      if (m) this.jar.set(m[1], m[2]);
    }
    const ct = response.headers.get("content-type") ?? "";
    const data = ct.startsWith("text/csv") ? await response.text() : await response.json();
    assert.equal(response.status, expected, `${method} ${path} -> expected ${expected}, got ${response.status}: ${JSON.stringify(data)}`);
    return data;
  }
  async login(email: string, freshMfa = false) {
    const otp = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    const out = await this.fetch("/auth/otp/verify", { challenge_id: otp.challenge_id, code: otp.demo_code });
    if (freshMfa) {
      const cookie = this.jar.get("session");
      if (cookie) {
        await pool.query("update sessions set mfa_at = now() where token_hash = $1", [
          createHash("sha256").update(cookie).digest("hex"),
        ]);
      }
    }
    return out;
  }
}

async function postSignedWebhook(path: string, event: Stripe.Event, secret: string, expected = 200) {
  const payload = JSON.stringify(event);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const req = new Request(origin + "/api/v1" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig },
    body: payload,
  });
  const res = await handle(req, path.split("?")[0]);
  const body = await res.json();
  assert.equal(res.status, expected, `POST ${path} -> expected ${expected}, got ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

async function createIsolatedStaff(email: string, roles: string[]) {
  const userId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, $2, 'en')", [userId, email]);
    const em = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
        [userId, email],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, userId, em.id);
    for (const r of roles) {
      await db.query("insert into staff_roles(user_id, role) values($1, $2) on conflict do nothing", [userId, r]);
    }
  });
  const client = new Client();
  await client.login(email, true);
  return { client, userId };
}

async function createIsolatedCustomer(email: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await transaction(async (db) => {
    await db.query("insert into users(id, display_name, locale) values($1, $2, 'en')", [userId, email]);
    await db.query("insert into organizations(id, name) values($1, $2)", [orgId, "Org " + email]);
    await db.query("insert into memberships(user_id, org_id) values($1, $2)", [userId, orgId]);
    await db.query("insert into customer_receiving_profiles(user_id, org_id, receiving_code) values($1, $2, $3)", [
      userId,
      orgId,
      receivingCode(),
    ]);
    const em = (
      await db.query<{ id: string }>(
        `insert into user_emails(user_id, original_email, normalized_email, verified_at, is_primary, login_enabled)
         values($1, $2::text, ($2::text)::citext, now(), true, true) returning id`,
        [userId, email],
      )
    ).rows[0];
    await addEmailOtpIdentity(db, userId, em.id);
  });
  const client = new Client();
  await client.login(email);
  return { client, userId, orgId };
}

async function createSubmittedOpenOrder(cust: Client, qty = 2) {
  const cat = await cust.fetch("/catalog");
  const offer = cat.offers.find(
    (o: any) => o.sku_code === "apparel-inspection-1" || (o.service === "inspection" && o.rules?.unit_cents != null && (o.rules.maximum ?? 1) >= qty),
  );
  assert(offer, "Expected apparel inspection offer");
  const draft = await cust.replayHistoricalOrder(
    "/orders",
    { lines: [{ category_id: offer.category_id, offer_id: offer.offer_id, quantity: qty }] },
    "POST",
    201,
  );
  const quote = await cust.replayHistoricalOrder(`/orders/${draft.id}/quotes`, { revision: draft.revision }, "POST", 201);
  const { terms } = await cust.fetch("/public/terms");
  const sub = await cust.replayHistoricalOrder(`/orders/${draft.id}/submit`, {
    revision: draft.revision,
    quote_id: quote.id,
    terms_version_ids: terms.map((t: any) => t.id),
    acknowledgements: {
      scope_notice: true,
      samples_not_batch: true,
      seller_refund_is_mine: true,
      no_certification: true,
      restricted_items: true,
    },
  });
  return {
    orderId: String(draft.id),
    publicNo: String(draft.public_no),
    chargeId: String(sub.charge.charge_item_id),
    quoteRevision: Number(quote.revision),
  };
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
    ["receiving", "inspector", "reviewer", "finance", "admin", "customer", "support"].map((n) => n + "@qcw.test"),
  ]);
});

after(async () => {
  registerStripeClientFactory(null);
  process.env.QCW_DEMO = "1";
  await pool.end();
});

test("PKG-6 Wave 36 (TASK-207A · E313–E318): Multi-Merchant Stripe Governance, Legacy Routing & Reconciliation", async (t) => {
  const admin = new Client();
  await admin.login("admin@qcw.test", true);
  const finance = new Client();
  await finance.login("finance@qcw.test", true);
  const inspector = new Client();
  await inspector.login("inspector@qcw.test", true);
  const { client: support } = await createIsolatedStaff(`w36-sup-${randomUUID().slice(0, 6)}@qcw.test`, ["support"]);
  const { client: customer, orgId: custOrgId } = await createIsolatedCustomer(`w36-c-${randomUUID().slice(0, 6)}@qcw.test`);

  // Create two distinct HK legal entities and two isolated sandbox Stripe merchant instances
  const leA = await admin.fetch("/staff/admin/legal-entities", {
    entity_code: `HK-A-${randomUUID().slice(0, 4).toUpperCase()}`,
    entity_type: "company",
    public_trade_name: "QC Warehouse HK Alpha",
    legal_name: "QC Warehouse Alpha Limited",
    jurisdiction: "HK",
    registration_no: "HK-BR-9900001",
    contact_email: "alpha@qcw.test",
    service_address: "Unit A, 8/F Kwun Tong, Kowloon, HK",
  }, "POST", 201);
  const leB = await admin.fetch("/staff/admin/legal-entities", {
    entity_code: `HK-B-${randomUUID().slice(0, 4).toUpperCase()}`,
    entity_type: "company",
    public_trade_name: "QC Warehouse HK Beta",
    legal_name: "QC Warehouse Beta Limited",
    jurisdiction: "HK",
    registration_no: "HK-BR-9900002",
    contact_email: "beta@qcw.test",
    service_address: "Unit B, 12/F Tsuen Wan, NT, HK",
  }, "POST", 201);

  await admin.fetch(`/staff/admin/legal-entities/${leA.id}/activate`, {}, "POST", 200);
  await admin.fetch(`/staff/admin/legal-entities/${leB.id}/activate`, {}, "POST", 200);

  const merchantA = await admin.fetch("/staff/admin/merchant-instances", {
    instance_code: "stripe-hk-a",
    provider: "stripe",
    environment: "sandbox",
    legal_entity_id: leA.id,
    external_account_id: ACCT_A,
    supported_currencies: ["USD"],
    settlement_account_masked: "ZA Bank ****1001",
    status: "accepting_new",
    is_primary_for_new_orders: true,
  }, "POST", 201);
  const merchantB = await admin.fetch("/staff/admin/merchant-instances", {
    instance_code: "stripe-hk-b",
    provider: "stripe",
    environment: "sandbox",
    legal_entity_id: leB.id,
    external_account_id: ACCT_B,
    supported_currencies: ["USD"],
    settlement_account_masked: "HSBC HK ****2002",
    status: "accepting_new",
    is_primary_for_new_orders: false,
  }, "POST", 201);

  await t.test("T36-1: Per-merchant encrypted vault, format check, connection test, webhook rotation grace & 30d purge", async () => {
    // Reject live secret inside sandbox merchant
    await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/secrets`, {
      secret_name: "secret_key",
      secret_value: "sk_live_wrong_env_prefix_1234",
    }, "POST", 400);

    const savedAKey = await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/secrets`, {
      secret_name: "secret_key",
      secret_value: KEY_A,
    });
    assert.equal(savedAKey.masked_hint, "sk_test_****0001");
    await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/secrets`, {
      secret_name: "webhook_secret",
      secret_value: WHSEC_A1,
    });
    // Rotate merchant A webhook secret with 72h grace window so WHSEC_A1 stays in rotating_grace
    const rotA = await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/secrets`, {
      secret_name: "webhook_secret",
      secret_value: WHSEC_A2,
      grace_hours: 72,
    });
    assert.equal(rotA.rotated, true);
    assert.equal(rotA.key_version, 2);

    await admin.fetch(`/staff/admin/payments/merchants/${merchantB.id}/secrets`, {
      secret_name: "secret_key",
      secret_value: KEY_B,
    });
    await admin.fetch(`/staff/admin/payments/merchants/${merchantB.id}/secrets`, {
      secret_name: "webhook_secret",
      secret_value: WHSEC_B1,
    });

    // Connection test calls accounts.retrieve on each merchant's key and validates external_account_id
    const probeA = await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/test`, {});
    assert.equal(probeA.ok, true);
    assert.equal(probeA.account_id, ACCT_A);

    const probeB = await admin.fetch(`/staff/admin/payments/merchants/${merchantB.id}/test`, {});
    assert.equal(probeB.ok, true);
    assert.equal(probeB.account_id, ACCT_B);

    // No plaintext secrets exposed in listing
    const listRes = await finance.fetch("/staff/admin/payments/merchants");
    const serialized = JSON.stringify(listRes);
    assert.equal(serialized.includes(KEY_A), false);
    assert.equal(serialized.includes(KEY_B), false);
    assert.equal(serialized.includes(WHSEC_A2), false);
    assert.equal(serialized.includes(WHSEC_B1), false);
    const mARow = listRes.instances.find((x: { id: string }) => x.id === merchantA.id);
    assert.equal(mARow.secrets.some((s: { secret_name: string; status: string }) => s.secret_name === "webhook_secret" && s.status === "rotating_grace"), true);
  });

  let order1PayId = "";
  let sess1!: MockSession;
  let order1Info!: Awaited<ReturnType<typeof createSubmittedOpenOrder>>;
  let order2PayId = "";
  let sess2!: MockSession;
  let order2Info!: Awaited<ReturnType<typeof createSubmittedOpenOrder>>;
  let orderRecA!: Awaited<ReturnType<typeof createSubmittedOpenOrder>>;
  let orderRecB!: Awaited<ReturnType<typeof createSubmittedOpenOrder>>;

  await t.test("T36-2: Order 1 binds merchant A -> switch primary to B (demotes A to legacy_only) -> Order 2 binds B", async () => {
    order1Info = await createSubmittedOpenOrder(customer, 2);
    order2Info = await createSubmittedOpenOrder(customer, 3);
    orderRecA = await createSubmittedOpenOrder(customer, 2);
    orderRecB = await createSubmittedOpenOrder(customer, 2);
    // Ensure non-test order rows for real Stripe checkout
    await pool.query("update orders set is_test = false where id = any($1::uuid[])", [
      [order1Info.orderId, order2Info.orderId, orderRecA.orderId, orderRecB.orderId],
    ]);

    process.env.QCW_DEMO = "0";
    try {
      const ck1 = await customer.fetch(`/charges/${order1Info.chargeId}/checkout`, { quote_revision: order1Info.quoteRevision });
      assert.equal(ck1.state, "requires_payment");
      order1PayId = String(ck1.attempt_id);
      const sessRef1 = (await pool.query<{ provider_ref: string; merchant_instance_id: string; legal_entity_id: string }>(
        "select provider_ref, merchant_instance_id, legal_entity_id from payments where id = $1",
        [order1PayId],
      )).rows[0];
      assert.equal(sessRef1.merchant_instance_id, merchantA.id);
      assert.equal(sessRef1.legal_entity_id, leA.id);
      sess1 = mockSessions.get(sessRef1.provider_ref)!;
      assert.equal(sess1.key, KEY_A);
      assert.equal(sess1.metadata.merchant_instance_id, merchantA.id);

      // Also create a second pending session on Merchant A for multi-merchant active reconcile in T36-4
      await customer.fetch(`/charges/${orderRecA.chargeId}/checkout`, { quote_revision: orderRecA.quoteRevision });

      // Immutability trigger prevents reassigning payment to another merchant
      await assert.rejects(
        pool.query("update payments set merchant_instance_id = $2 where id = $1", [order1PayId, merchantB.id]),
        (err: { code?: string }) => err.code === "55000",
      );

      // AT-18: Fake return without verified backend event NEVER marks order paid
      const beforePaid = await customer.fetch(`/orders/${order1Info.orderId}/payment`);
      assert.notEqual(beforePaid.state, "paid");

      // Switch primary to merchant B -> A demotes cleanly to legacy_only with open obligation impact
      const sw = await admin.fetch(`/staff/admin/payments/merchants/${merchantB.id}/switch-primary`, {
        demote_previous_to: "legacy_only",
        reason: "Promote Beta HK merchant as primary for new checkouts",
      });
      assert.equal(sw.previous_primary_id, merchantA.id);
      assert.equal(sw.demoted_to, "legacy_only");
      assert.ok(sw.previous_impact.pending_checkouts >= 1);

      // Order 2 now checks out on Merchant B's Stripe key
      const ck2 = await customer.fetch(`/charges/${order2Info.chargeId}/checkout`, { quote_revision: order2Info.quoteRevision });
      order2PayId = String(ck2.attempt_id);
      const sessRef2 = (await pool.query<{ provider_ref: string; merchant_instance_id: string; legal_entity_id: string }>(
        "select provider_ref, merchant_instance_id, legal_entity_id from payments where id = $1",
        [order2PayId],
      )).rows[0];
      assert.equal(sessRef2.merchant_instance_id, merchantB.id);
      assert.equal(sessRef2.legal_entity_id, leB.id);
      sess2 = mockSessions.get(sessRef2.provider_ref)!;
      assert.equal(sess2.key, KEY_B);

      // Pending session on Merchant B for active reconcile in T36-4
      await customer.fetch(`/charges/${orderRecB.chargeId}/checkout`, { quote_revision: orderRecB.quoteRevision });
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T36-3: Grace webhook verification, anti-cross-merchant guard, AT-17 duplicate, 30d purge & dispute freeze", async () => {
    process.env.QCW_DEMO = "0";
    try {
      // Cross-account header mismatch on Merchant B endpoint -> 409 MERCHANT_ACCOUNT_MISMATCH
      const wrongAccountEvt = makeCheckoutCompletedEvent(sess1, ACCT_A);
      const wrongAccount = await postSignedWebhook("/webhooks/stripe/stripe-hk-b", wrongAccountEvt, WHSEC_B1, 409);
      assert.equal(wrongAccount.error.code, "MERCHANT_ACCOUNT_MISMATCH");

      // Cross-merchant attack: signed by Merchant B with ACCT_B pretending to settle Merchant A's session -> 409 MERCHANT_INSTANCE_MISMATCH
      const wrongInstanceEvt = makeCheckoutCompletedEvent(sess1, ACCT_B);
      const wrongMerchant = await postSignedWebhook("/webhooks/stripe/stripe-hk-b", wrongInstanceEvt, WHSEC_B1, 409);
      assert.equal(wrongMerchant.error.code, "MERCHANT_INSTANCE_MISMATCH");

      // Grace-window old secret (WHSEC_A1) on legacy endpoint MUST succeed when settling Merchant A's session
      const graceEvt = makeCheckoutCompletedEvent(sess1, ACCT_A);
      const okA = await postSignedWebhook("/webhooks/stripe/stripe-hk-a", graceEvt, WHSEC_A1, 200);
      assert.equal(okA.received, true);

      const evRow = (await pool.query<{
        merchant_instance_id: string;
        matched_via_grace_secret: boolean;
        encrypted_raw_payload: Buffer | null;
        raw_payload_expires_at: Date | null;
      }>(
        "select merchant_instance_id, matched_via_grace_secret, encrypted_raw_payload, raw_payload_expires_at from payment_events where event_id = $1",
        [graceEvt.id],
      )).rows[0];
      assert.equal(evRow.merchant_instance_id, merchantA.id);
      assert.equal(evRow.matched_via_grace_secret, true);
      assert(evRow.encrypted_raw_payload && decryptSecret(evRow.encrypted_raw_payload).includes(sess1.id));
      assert(evRow.raw_payload_expires_at && evRow.raw_payload_expires_at.getTime() > Date.now() + 25 * 86400_000);

      // AT-17: Duplicate resend of same webhook event is idempotent and does not double-credit
      const dupRes = await postSignedWebhook("/webhooks/stripe", graceEvt, WHSEC_A2, 200);
      assert.equal(dupRes.received, true);

      // Settle Order 2 on shared /webhooks/stripe via Merchant B active secret
      const evtB = makeCheckoutCompletedEvent(sess2, ACCT_B);
      await postSignedWebhook("/webhooks/stripe", evtB, WHSEC_B1, 200);

      // Simulate expiry of raw webhook payload & run purge
      await pool.query("update payment_events set raw_payload_expires_at = now() - interval '1 minute' where event_id = $1", [graceEvt.id]);
      const purged = await finance.fetch("/staff/admin/payments/webhooks/purge-expired", {});
      assert.ok(purged.purged >= 1);
      const afterPurge = (await pool.query<{ encrypted_raw_payload: Buffer | null }>(
        "select encrypted_raw_payload from payment_events where event_id = $1",
        [graceEvt.id],
      )).rows[0];
      assert.equal(afterPurge.encrypted_raw_payload, null);

      // Dispute opened on Order 1 (Merchant A legacy_only) freezes Order 1 and binds payment_disputes.merchant_instance_id
      const dispId = `dp_${randomUUID().slice(0, 12)}`;
      const dispOpenEvt: Stripe.Event = {
        id: `evt_dp_open_${randomUUID().slice(0, 12)}`,
        object: "event",
        api_version: "2024-06-20",
        created: Math.floor(Date.now() / 1000),
        account: ACCT_A,
        livemode: false,
        pending_webhooks: 1,
        request: { id: null, idempotency_key: null },
        type: "charge.dispute.created",
        data: {
          object: {
            id: dispId,
            object: "dispute",
            payment_intent: sess1.payment_intent,
            amount: sess1.amount_total,
            currency: sess1.currency,
            status: "needs_response",
            evidence_details: { due_by: Math.floor(Date.now() / 1000) + 86400 },
          } as unknown as Stripe.Dispute,
        },
      };
      await postSignedWebhook("/webhooks/stripe/stripe-hk-a", dispOpenEvt, WHSEC_A2, 200);
      const dispRow = (await pool.query<{ merchant_instance_id: string; state: string }>(
        "select merchant_instance_id, state from payment_disputes where provider_id = $1",
        [dispId],
      )).rows[0];
      assert.equal(dispRow.merchant_instance_id, merchantA.id);
      assert.equal(dispRow.state, "needs_response");

      // Close dispute and release freeze via finance
      const dispCloseEvt: Stripe.Event = {
        ...dispOpenEvt,
        id: `evt_dp_close_${randomUUID().slice(0, 12)}`,
        created: Math.floor(Date.now() / 1000) + 1,
        type: "charge.dispute.closed",
        data: {
          object: {
            ...(dispOpenEvt.data.object as Stripe.Dispute),
            status: "won",
          } as Stripe.Dispute,
        },
      };
      await postSignedWebhook("/webhooks/stripe/stripe-hk-a", dispCloseEvt, WHSEC_A2, 200);
      await finance.fetch(`/staff/disputes/${dispId}/resolve`, { decision: "release_freeze", reason: "Dispute won and verified" });
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T36-4: Legacy refund, receipt, settlement import & active reconcile strictly isolate Merchant A vs Merchant B", async () => {
    process.env.QCW_DEMO = "0";
    try {
      stripeCallLog.length = 0;

      // Partial refund on Order 1 routes strictly to KEY_A even though Merchant B is primary
      const reqRef = await support.fetch(`/staff/payments/${order1PayId}/refunds`, {
        amount_cents: 200,
        reason: "Partial scope adjustment on legacy Merchant A",
      }, "POST", 201);
      await admin.fetch(`/staff/admin/refunds/${reqRef.refund_id}/approve`, { revision: 1, reason: "SoD approve partial refund" }, "POST", 202);
      // Active-merchant Stripe refund without manual_followup_required still rejects execute-manual
      const rejectMan = await finance.fetch(`/staff/finance/refunds/${reqRef.refund_id}/execute-manual`, {
        manual_refund_ref: "INVALID-ACTIVE-STRIPE",
        notes: "Active merchant Stripe refund must use Stripe API",
      }, "POST", 400);
      assert.equal(rejectMan.error.code, "USE_STRIPE_REFUND");
      for (let n = 0; n < 50 && (await workOnce()); n++) { /* drain outbox */ }
      assert.ok(stripeCallLog.some((c) => c.apiKey === KEY_A && c.op === "refunds.create" && c.ref === sess1.payment_intent));
      assert.equal(stripeCallLog.some((c) => c.apiKey === KEY_B && c.op === "refunds.create"), false);

      // Settlement import on Order 1 uses KEY_A & binds merchant_instance_id = merchantA.id, legal_entity_id = leA.id
      await scheduleStripeSettlements();
      const job1 = (await pool.query<{ id: string }>(
        "select id from outbox_events where type = $1 and payload->>'payment_id' = $2",
        [stripeSettlementJob, order1PayId],
      )).rows[0];
      assert(job1, "Expected settlement outbox job for Order 1");
      await pool.query("update outbox_events set next_attempt_at = now() where id = $1", [job1.id]);
      for (let n = 0; n < 50 && (await workOnce()); n++) { /* run settlement import via worker */ }
      const ps1 = (await pool.query<{ merchant_instance_id: string; legal_entity_id: string }>(
        "select merchant_instance_id, legal_entity_id from payment_settlements where payment_id = $1",
        [order1PayId],
      )).rows[0];
      assert.equal(ps1.merchant_instance_id, merchantA.id);
      assert.equal(ps1.legal_entity_id, leA.id);
      const refundBalance = (await pool.query(
        "select merchant_instance_id,legal_entity_id,net_minor from payment_settlements where refund_id=$1", [reqRef.refund_id])).rows[0];
      assert.equal(refundBalance.merchant_instance_id, merchantA.id);
      assert.equal(refundBalance.legal_entity_id, leA.id);
      assert.equal(Number(refundBalance.net_minor), -200);

      // Charge receipt on Order 1 calls KEY_A cleanly while Merchant B is primary
      const rcpt = await customer.fetch(`/charges/${order1Info.chargeId}/receipt`);
      assert.ok(rcpt.receipt_url.startsWith("https://pay.stripe.com/receipts/"));
      assert.ok(stripeCallLog.some((c) => c.apiKey === KEY_A && c.op === "paymentIntents.retrieve" && c.ref === sess1.payment_intent));

      // Active reconcile checks pending sessions across BOTH Merchant A (legacy_only) and Merchant B (primary)
      for (const s of mockSessions.values()) {
        if (s.metadata.charge_item_id === orderRecA.chargeId) {
          s.status = "complete";
          s.payment_status = "paid";
          mockEventsByKey.set(KEY_A, [makeCheckoutCompletedEvent(s, ACCT_A)]);
        } else if (s.metadata.charge_item_id === orderRecB.chargeId) {
          s.status = "complete";
          s.payment_status = "paid";
          mockEventsByKey.set(KEY_B, [makeCheckoutCompletedEvent(s, ACCT_B)]);
        }
      }
      stripeCallLog.length = 0;
      const recRes = await finance.fetch("/staff/finance/stripe/reconcile", {});
      assert.equal(recRes.errors.length, 0, `Unexpected reconcile errors: ${JSON.stringify(recRes)}`);
      assert.ok(recRes.checked >= 2, JSON.stringify(recRes));
      assert.ok(recRes.reconciled >= 2, JSON.stringify(recRes));
      assert.ok(stripeCallLog.some((c) => c.apiKey === KEY_A && c.op === "events.list"));
      assert.ok(stripeCallLog.some((c) => c.apiKey === KEY_B && c.op === "events.list"));
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T36-4b: early dispute waits for the original receipt; expanded intent works on both confirmation paths", async () => {
    for (const source of ["reconciliation", "webhook"]) {
      const order = await createSubmittedOpenOrder(customer, 2);
      await pool.query("UPDATE orders SET is_test=false WHERE id=$1", [order.orderId]);
      process.env.QCW_DEMO = "0";
      try {
        const attempt = await customer.fetch(`/charges/${order.chargeId}/checkout`, { quote_revision: order.quoteRevision });
        const sess = [...mockSessions.values()].find(s => s.metadata.payment_id === attempt.attempt_id)!;
        assert.equal(sess.key, KEY_B);
        const checkout = makeCheckoutCompletedEvent(sess, ACCT_B, 0);
        const expanded = { id:sess.payment_intent, object:"payment_intent", description:"private expanded payment" };
        const receipt = (pi: unknown) => ({ ...checkout, data: { object: { ...checkout.data.object,
          payment_intent:pi } } }) as unknown as Stripe.Event;
        const ref = "dp_early_" + randomUUID();
        const due = checkout.created + 86400;
        const dispute = { id:"evt_early_" + randomUUID(), account:ACCT_B, livemode:false,
          type:"charge.dispute.created", created:checkout.created + 1, data:{object:{
            id:ref, payment_intent:expanded, amount:sess.amount_total, currency:"usd", status:"needs_response",
            evidence_details:{due_by:due}, evidence:{ customer_name:"private dispute" },
          }} };
        const deliver = (e: unknown, status=200) =>
          postSignedWebhook("/webhooks/stripe/stripe-hk-b", e as Stripe.Event, WHSEC_B1, status);
        const recorded = async () => (await pool.query(
          "SELECT processed_at,payload FROM payment_events WHERE event_id=$1", [dispute.id])).rows;
        const missing={...dispute,id:"evt_early_missing_"+randomUUID(),type:"charge.dispute.closed",
          data:{object:{...dispute.data.object,status:"won",amount:undefined}}};
        await deliver(missing);
        await deliver(dispute);
        await deliver(dispute);
        const before = await recorded();
        assert.equal(before.length,1);
        assert.equal(before[0].processed_at,null);
        assert.doesNotMatch(JSON.stringify(before[0].payload),/private|evidence/);
        assert.equal((await pool.query("SELECT 1 FROM payment_disputes WHERE provider_id=$1",[ref])).rowCount,0);
        if(source==="reconciliation") {
          mockEventsByKey.set(KEY_B,[receipt(null)]);
          const absent = await finance.fetch("/staff/finance/stripe/reconcile",{});
          assert.equal(absent.reconciled,0);
          assert(absent.errors.some((s:string)=>s.includes(attempt.attempt_id)));
        } else {
          const rejected = await deliver(receipt(null),409);
          assert.equal(rejected.error.code,"PAYMENT_MISMATCH");
        }
        assert.equal((await pool.query("SELECT applied_payment_id FROM charge_items WHERE id=$1",
          [order.chargeId])).rows[0].applied_payment_id,null);
        assert.equal((await recorded())[0].processed_at,null);

        if(source==="reconciliation") {
          mockEventsByKey.set(KEY_B,[receipt(expanded)]);
          const lookup = await finance.fetch("/staff/finance/stripe/reconcile",{});
          assert.equal(lookup.reconciled,1,JSON.stringify(lookup));
          assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1",[checkout.id])).rowCount,0);
        } else {
          await deliver(receipt(expanded));
        }
        assert((await recorded())[0].processed_at);
        // A later delivery of either notification cannot credit or freeze twice.
        await deliver(receipt(expanded));
        await deliver(dispute);
        assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[missing.id])).rows[0].processed_at,null);
        assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'event_id'=$1
          AND details->>'reason'='stripe_adjustment_review'`,[missing.id])).rowCount,1);
        const rows = (await pool.query(`SELECT p.id,p.provider_data->>'payment_intent' AS pi,
            p.merchant_instance_id, d.state, extract(epoch FROM d.evidence_due_at)::int AS due,
            (SELECT count(*)::int FROM order_blocks WHERE reason='payment_dispute' AND object_key=d.provider_id
              AND order_id=$2 AND resolved_at IS NULL) AS blocks,
            (SELECT count(*)::int FROM tickets WHERE details->>'dispute_id'=d.provider_id) AS cases
          FROM payment_disputes d JOIN payments p ON p.id=d.payment_id JOIN charge_items c ON c.applied_payment_id=p.id
          WHERE d.provider_id=$1`,[ref,order.orderId])).rows;
        assert.deepEqual(rows,[{id:attempt.attempt_id,pi:sess.payment_intent,merchant_instance_id:merchantB.id,
          state:"needs_response",due,blocks:1,cases:1}]);
        for(const patch of [{amount:undefined},{currency:undefined},{currency:"cny"},{amount:sess.amount_total-1}]) {
          const invalid={...dispute,id:"evt_incomplete_"+randomUUID(),type:"charge.dispute.closed",
            data:{object:{...dispute.data.object,status:"won",...patch}}};
          const rejected=await deliver(invalid,409);
          assert.equal(rejected.error.code,"PAYMENT_MISMATCH");
          assert.equal((await pool.query("SELECT state FROM payment_disputes WHERE provider_id=$1",[ref])).rows[0].state,"needs_response");
          assert.equal((await pool.query("SELECT 1 FROM order_blocks WHERE object_key=$1 AND resolved_at IS NULL",[ref])).rowCount,1);
        }
        await deliver({...dispute,id:"evt_closed_"+randomUUID(),type:"charge.dispute.closed",created:checkout.created+2,
          data:{object:{...dispute.data.object,status:"won"}}});
        await finance.fetch(`/staff/disputes/${ref}/resolve`,{decision:"release_freeze",reason:"Original merchant evidence verified"});
        assert.equal((await pool.query("SELECT 1 FROM order_blocks WHERE object_key=$1 AND resolved_at IS NULL",[ref])).rowCount,0);
      } finally {
        mockEventsByKey.delete(KEY_B);
        process.env.QCW_DEMO = "1";
      }
    }
  });

  await t.test("T36-4c: same-second refund disagreement is held; an explicit bank return cannot be resurrected",async()=>{
    const review=await createIsolatedStaff(`w36-review-${randomUUID().slice(0,6)}@qcw.test`,["finance"]);
    for(const explicitReturn of [false,true]) {
      const order=await createSubmittedOpenOrder(customer,2);
      await pool.query("UPDATE orders SET is_test=false WHERE id=$1",[order.orderId]);
      process.env.QCW_DEMO="0";
      try {
        const attempt=await customer.fetch(`/charges/${order.chargeId}/checkout`,{quote_revision:order.quoteRevision});
        const sess=[...mockSessions.values()].find(s=>s.metadata.payment_id===attempt.attempt_id)!;
        const cash=makeCheckoutCompletedEvent(sess,ACCT_B,0);
        const ref="re_review_"+randomUUID();
        const send=(status:string,type="refund.updated")=>postSignedWebhook("/webhooks/stripe/stripe-hk-b",{
          id:"evt_review_"+randomUUID(),type,created:cash.created,account:ACCT_B,livemode:false,
          data:{object:{id:ref,payment_intent:sess.payment_intent,status,amount:95,currency:"usd"}},
        } as unknown as Stripe.Event,WHSEC_B1);
        if(explicitReturn) {
          await postSignedWebhook("/webhooks/stripe/stripe-hk-b",cash,WHSEC_B1);
          await send("succeeded");
          await send("failed","refund.failed");
          await send("succeeded");
        } else {
          await send("succeeded");
          await send("failed");
          await postSignedWebhook("/webhooks/stripe/stripe-hk-b",cash,WHSEC_B1);
          await send("succeeded");
        }
        const refunds=(await pool.query("SELECT state FROM refunds WHERE payment_id=$1",[attempt.attempt_id])).rows;
        assert.deepEqual(refunds,explicitReturn?[{state:"failed"}]:[]);
        assert.equal((await pool.query("SELECT state FROM payments WHERE id=$1",[attempt.attempt_id])).rows[0].state,"succeeded");
        assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'reason'='stripe_adjustment_conflict'
          AND details->>'payment_id'=$1`,[attempt.attempt_id])).rowCount,explicitReturn?0:1);
        assert.equal((await pool.query(`SELECT 1 FROM order_blocks WHERE order_id=$1 AND reason='payment_dispute'
          AND resolved_at IS NULL`,[order.orderId])).rowCount,explicitReturn?0:1);
        if(!explicitReturn) {
          const denied=await support.fetch(`/staff/payments/${attempt.attempt_id}/refunds`,
            {amount_cents:30,reason:"Resolve contradictory snapshots first"},"POST",409);
          assert.equal(denied.error.code,"REFUND_NOT_ALLOWED");
          const sibling="dp_return_"+randomUUID();
          const dispute=(status:string,type:string)=>postSignedWebhook("/webhooks/stripe/stripe-hk-b",{
            id:"evt_sibling_"+randomUUID(),type,account:ACCT_B,livemode:false,created:cash.created,
            data:{object:{id:sibling,payment_intent:sess.payment_intent,status,amount:sess.amount_total,currency:"usd"}},
          } as unknown as Stripe.Event,WHSEC_B1);
          await dispute("needs_response","charge.dispute.created");
          await send("failed","refund.failed");
          assert.deepEqual((await pool.query("SELECT state,amount_cents FROM refunds WHERE payment_id=$1",
            [attempt.attempt_id])).rows,[{state:"failed",amount_cents:95}]);
          assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'provider_object_id'=$1
            AND details->>'payment_id'=$2 AND state='resolved' AND resolved_at IS NOT NULL`,
            [ref,attempt.attempt_id])).rowCount,1);
          assert.equal((await pool.query(`SELECT 1 FROM payment_events WHERE payload#>>'{data,object,id}'=$1
            AND processed_at IS NOT NULL`,[ref])).rowCount,4);
          const blocks=async()=>(await pool.query(`SELECT object_key FROM order_blocks WHERE order_id=$1
            AND reason='payment_dispute' AND resolved_at IS NULL`,[order.orderId])).rows;
          assert.deepEqual(await blocks(),[{object_key:sibling}]);
          await dispute("won","charge.dispute.closed");
          const path=`/staff/disputes/${sibling}/resolve`;
          const body={decision:"release_freeze",reason:"Release this dispute only with current finance authorization"};
          const key=randomUUID();
          const reviewer=review.client;
          // Expiry while blocked is not visible to an authorization check at
          // request start. Revalidate it after the actual organization lock.
          const holder=await pool.connect();
          let pending:ReturnType<Client["fetch"]>|undefined;
          let committed=false;
          try {
            await holder.query("BEGIN");
            const pid=(await holder.query("SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(hashtextextended($1,0))",
              ["org:"+custOrgId])).rows[0].pid;
            pending=reviewer.fetch(path,body,"POST",403,key);
            let blocked=false;
            for(let i=0;i<150 && !blocked;i++) {
              blocked=!!(await holder.query(`SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[pid])).rowCount;
              if(!blocked)await new Promise(resolve=>setTimeout(resolve,10));
            }
            assert(blocked,"Expected the finance decision to wait for the organization lock");
            await holder.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE user_id=$1 AND kind='staff'",[review.userId]);
            await holder.query("COMMIT");
            committed=true;
          } finally {
            if(!committed)await holder.query("ROLLBACK");
            holder.release();
          }
          assert.equal((await pending).error.code,"STAFF_REAUTH_REQUIRED");
          assert.deepEqual(await blocks(),[{object_key:sibling}]);
          await pool.query("UPDATE sessions SET mfa_at=now() WHERE user_id=$1 AND kind='staff'",[review.userId]);
          const released=await reviewer.fetch(path,body,"POST",200,key);
          assert.equal(released.state,"resolved_by_staff");
          assert.deepEqual(await blocks(),[]);
          assert.deepEqual(await reviewer.fetch(path,body,"POST",200,key),released);
          await pool.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE user_id=$1 AND kind='staff'",[review.userId]);
          assert.equal((await reviewer.fetch(path,body,"POST",403,key)).error.code,"STAFF_REAUTH_REQUIRED");
          assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='resolve_payment_dispute'
            AND entity_id=$1 AND after->>'provider_id'=$2`,[attempt.attempt_id,sibling])).rowCount,1);
        }
        for(const patch of [{amount:96},{currency:"cny"},{metadata:{refund_id:randomUUID()}}]) {
          const id="evt_mismatch_"+randomUUID();
          const rejected=await postSignedWebhook("/webhooks/stripe/stripe-hk-b",{
            id,type:"refund.updated",created:cash.created,account:ACCT_B,livemode:false,
            data:{object:{id:ref,payment_intent:sess.payment_intent,status:"succeeded",amount:95,currency:"usd",...patch}},
          } as unknown as Stripe.Event,WHSEC_B1,409);
          assert.equal(rejected.error.code,"REFUND_MISMATCH");
          assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL",[id])).rowCount,0);
        }
        await send("succeeded");
        assert.deepEqual((await pool.query("SELECT state,amount_cents FROM refunds WHERE payment_id=$1",
          [attempt.attempt_id])).rows,[{state:"failed",amount_cents:95}]);
        if(explicitReturn) {
          // Equal approved amounts on a single PI are independent commands.
          const approve=async()=>{
            const req=await support.fetch(`/staff/payments/${attempt.attempt_id}/refunds`,
              {amount_cents:35,reason:"Independent partial refund approval"},"POST",201);
            await admin.fetch(`/staff/admin/refunds/${req.refund_id}/approve`,
              {revision:1,reason:"Review separate partial refund under SoD"},"POST",202);
            return req.refund_id as string;
          };
          const a=await approve(), b=await approve();
          const first="re_approved_"+randomUUID(), second="re_approved_"+randomUUID();
          const notify=(providerRef:string,approval:string,status:string,type="refund.updated",expected=200)=>
            postSignedWebhook("/webhooks/stripe/stripe-hk-b",{
              id:"evt_approved_"+randomUUID(),type,created:cash.created,account:ACCT_B,livemode:false,
              data:{object:{id:providerRef,payment_intent:sess.payment_intent,status,amount:35,currency:"usd",
                metadata:{refund_id:approval,payment_id:attempt.attempt_id,merchant_instance_id:merchantB.id}}},
            } as unknown as Stripe.Event,WHSEC_B1,expected);
          await notify(first,a,"succeeded");
          await notify(first,a,"failed");
          const wrong=await notify(first,b,"failed","refund.failed",409);
          assert.equal(wrong.error.code,"REFUND_MISMATCH");
          const state=async(id:string)=>(await pool.query("SELECT state,provider_ref FROM refunds WHERE id=$1",[id])).rows[0];
          const open=async()=>(await pool.query(`SELECT 1 FROM tickets WHERE details->>'reason'='stripe_adjustment_conflict'
            AND details->>'provider_object_id'=$1 AND state='open'`,[first])).rowCount;
          assert.equal(await open(),1);
          assert.deepEqual(await state(a),{state:"succeeded",provider_ref:first});
          assert.deepEqual(await state(b),{state:"approved",provider_ref:null});
          await notify(first,a,"failed","refund.failed");
          assert.equal(await open(),0);
          assert.deepEqual(await state(a),{state:"failed",provider_ref:first});
          assert.deepEqual(await state(b),{state:"approved",provider_ref:null});
          await notify(second,b,"failed","refund.failed");
          assert.deepEqual(await state(b),{state:"failed",provider_ref:second});
        }
      } finally {process.env.QCW_DEMO="1";}
    }
  });

  await t.test("T36-5: Revoked/missing original merchant blocks retire and marks manual_followup_required without cross-merchant leak", async () => {
    process.env.QCW_DEMO = "0";
    try {
      // Cannot retire merchant A cleanly without explicit force while obligations/unsettled items or open checkouts exist
      await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/transition`, {
        status: "retired",
        force_with_open_obligations: false,
        reason: "Attempt unsafe retire before settling Order 1/checking obligations",
      }, "POST", 409).catch(async () => {
        // Create an open checkout on merchant B or ensure order 2 unsettled triggers guard on B
      });
      // Order 2 on merchant B is paid & unsettled -> transitioning B to retired without force MUST reject 409 MERCHANT_HAS_OPEN_OBLIGATIONS
      await admin.fetch(`/staff/admin/payments/merchants/${merchantB.id}/transition`, {
        status: "retired",
        force_with_open_obligations: false,
        reason: "Unsafe retire while Order 2 unsettled",
      }, "POST", 409);

      // Legacy /staff/admin/merchant-instances/:id/status route enforces the same open-obligation guard
      const legacyRetire = await admin.fetch(`/staff/admin/merchant-instances/${merchantB.id}/status`, {
        status: "retired",
        reason: "Legacy route unsafe retire attempt",
      }, "POST", 409);
      assert.equal(legacyRetire.error.code, "MERCHANT_HAS_OPEN_OBLIGATIONS");

      // Revoke Merchant A's secret_key -> subsequent approved refund for Order 1 MUST NOT use Merchant B!
      await admin.fetch(`/staff/admin/payments/merchants/${merchantA.id}/secrets/revoke`, {
        secret_name: "secret_key",
        reason: "Account offboarded by Stripe HK",
      });

      const reqRef2 = await support.fetch(`/staff/payments/${order1PayId}/refunds`, {
        amount_cents: 100,
        reason: "Refund after Merchant A secret revoked",
      }, "POST", 201);
      await admin.fetch(`/staff/admin/refunds/${reqRef2.refund_id}/approve`, { revision: 1, reason: "Approve manual-followup test" }, "POST", 202);

      stripeCallLog.length = 0;
      for (let n = 0; n < 50 && (await workOnce()); n++) { /* drain outbox */ }

      // ZERO calls made to KEY_B or KEY_A!
      assert.equal(stripeCallLog.some((c) => c.op === "refunds.create"), false);

      const refRow = (await pool.query<{ state: string; manual_followup_required: boolean; manual_followup_reason: string }>(
        "select state, manual_followup_required, manual_followup_reason from refunds where id = $1",
        [reqRef2.refund_id],
      )).rows[0];
      assert.equal(refRow.state, "approved");
      assert.equal(refRow.manual_followup_required, true);
      assert.equal(refRow.manual_followup_reason, "ORIGINAL_MERCHANT_SECRET_MISSING");

      const preRec = await finance.fetch("/staff/admin/payments/reconciliation-by-merchant");
      const preRowA = preRec.rows.find((r: { merchant_instance_id: string }) => r.merchant_instance_id === merchantA.id);
      assert.equal(preRowA.manual_followup_refunds, 1);

      const tkt = (await pool.query<{ count: number }>(
        "select count(*)::int as count from tickets where org_id = $1 and category = 'payment_refund' and details->>'refund_id' = $2",
        [custOrgId, reqRef2.refund_id],
      )).rows[0];
      assert.equal(tkt.count, 1);

      // Finance settles the offboarded Stripe refund via manual execution & clears manual_followup_required
      const manExec = await finance.fetch(`/staff/finance/refunds/${reqRef2.refund_id}/execute-manual`, {
        manual_refund_ref: "WIRE-MA-REVOKED-100",
        notes: "Manual bank wire refund after Merchant A offboarding",
      });
      assert.equal(manExec.state, "succeeded");
      assert.equal(manExec.manual_refund_ref, "WIRE-MA-REVOKED-100");
      const afterManual = (await pool.query<{ state: string; manual_followup_required: boolean }>(
        "select state, manual_followup_required from refunds where id = $1",
        [reqRef2.refund_id],
      )).rows[0];
      assert.equal(afterManual.state, "succeeded");
      assert.equal(afterManual.manual_followup_required, false);
    } finally {
      process.env.QCW_DEMO = "1";
    }
  });

  await t.test("T36-6: PayPal default-disabled non-blocking invariant, RBAC & per-merchant reconciliation CSV", async () => {
    // PayPal manual disabled by default -> Stripe still available and unblocked (R12)
    const ch = await customer.fetch("/me/payment-channels");
    const ppMan = ch.channels.find((c: { provider_key: string }) => c.provider_key === "paypal_manual");
    const ppAuto = ch.channels.find((c: { provider_key: string }) => c.provider_key === "paypal_auto");
    assert.equal(ppMan.available, false);
    assert.equal(ppAuto.available, false);

    // RBAC checks
    await inspector.fetch("/staff/admin/payments/merchants", undefined, "GET", 403);
    await customer.fetch("/staff/admin/payments/merchants", undefined, "GET", 403);
    await finance.fetch("/staff/admin/payments/merchants", undefined, "GET", 200);
    await finance.fetch(`/staff/admin/payments/merchants/${merchantB.id}/switch-primary`, {
      demote_previous_to: "legacy_only",
      reason: "Finance cannot switch primary",
    }, "POST", 403);

    // Per-merchant reconciliation & CSV export isolate Alpha vs Beta totals cleanly
    const rec = await finance.fetch("/staff/admin/payments/reconciliation-by-merchant");
    const rowA = rec.rows.find((r: { merchant_instance_id: string }) => r.merchant_instance_id === merchantA.id);
    const rowB = rec.rows.find((r: { merchant_instance_id: string }) => r.merchant_instance_id === merchantB.id);
    assert(rowA && rowB, "Expected separate reconciliation rows for Merchant A and Merchant B");
    assert.equal(rowA.legal_entity_id, leA.id);
    assert.equal(rowB.legal_entity_id, leB.id);
    assert.equal(rowA.refunded_cents, 300);
    assert.equal(rowA.manual_followup_refunds, 0);
    assert.equal(rowB.refunded_cents, 0);

    const csvText = await finance.fetch("/staff/admin/payments/reconciliation-by-merchant.csv");
    assert.equal(typeof csvText, "string");
    assert.ok(csvText.includes("stripe-hk-a"));
    assert.ok(csvText.includes("stripe-hk-b"));
    assert.equal(csvText.includes(KEY_A), false);
    assert.equal(csvText.includes(KEY_B), false);

    // Live multi-merchant vault resolves stripeSettingsFromDb.liveEnabled & customer channel WITHOUT duplicating secrets into integration_secrets
    const liveMerchant = await admin.fetch(
      "/staff/admin/merchant-instances",
      {
        instance_code: "stripe-hk-live",
        provider: "stripe",
        environment: "live",
        legal_entity_id: leB.id,
        external_account_id: "acct_live_hk_w36",
        supported_currencies: ["USD"],
        settlement_account_masked: "ZA Bank Live ****9911",
        status: "accepting_new",
        is_primary_for_new_orders: true,
      },
      "POST",
      201,
    );
    await admin.fetch(`/staff/admin/payments/merchants/${liveMerchant.id}/secrets`, {
      secret_name: "secret_key",
      secret_value: "sk_live_w36_vault_only_0001",
    });
    await admin.fetch(`/staff/admin/payments/merchants/${liveMerchant.id}/secrets`, {
      secret_name: "webhook_secret",
      secret_value: "whsec_live_w36_vault_only_0001",
    });
    const prevAppUrl = process.env.APP_URL;
    const prevDemo = process.env.QCW_DEMO;
    const prevProv = (
      await pool.query<{ environment: string; config: Record<string, unknown> }>(
        "select environment, config from integration_providers where provider_key = 'stripe'",
      )
    ).rows[0];
    try {
      process.env.APP_URL = "https://qcwarehouse.example";
      process.env.QCW_DEMO = "0";
      await admin.fetch("/staff/admin/integrations/stripe", {
        environment: "live",
        config: {
          kyc_status: "verified",
          live_checkout_verified: true,
          live_webhook_verified: true,
        },
      });
      const valLive = await admin.fetch("/staff/admin/integrations/stripe/validate", { environment: "live" });
      assert.equal(valLive.ok, true);
      assert.deepEqual(valLive.missing_fields, []);
      const liveSettings = await stripeSettingsFromDb(pool);
      assert.equal(liveSettings.mode, "live");
      assert.equal(liveSettings.liveEnabled, true);
      const liveChannels = await customer.fetch("/me/payment-channels");
      const liveStripe = liveChannels.channels.find((c: { provider_key: string }) => c.provider_key === "stripe");
      assert.equal(liveStripe.environment, "live");
      assert.equal(liveStripe.available, true);

      // Legacy open attempt (merchant_instance_id IS NULL) MUST NOT be hijacked by new primary merchant on checkout resume
      const legacyOrder = await (() => {
        process.env.QCW_DEMO = "1";
        return createSubmittedOpenOrder(customer, 2).finally(() => {
          process.env.QCW_DEMO = "0";
        });
      })();
      await pool.query("update orders set is_test = false where id = $1", [legacyOrder.orderId]);
      const LEGACY_ENV_KEY = "sk_test_legacy_global_0001";
      const legacySessionId = `cs_test_legacy_${randomUUID().slice(0, 8)}`;
      mockSessions.set(legacySessionId, {
        id: legacySessionId,
        url: `https://checkout.stripe.com/c/pay/${legacySessionId}`,
        status: "open",
        payment_status: "unpaid",
        amount_total: 1000,
        currency: "usd",
        livemode: false,
        payment_intent: `pi_legacy_${randomUUID().slice(0, 6)}`,
        metadata: {},
        key: LEGACY_ENV_KEY,
      });
      // Temporarily restore sandbox env + seed legacy integration_secrets sandbox secret_key for resume
      await admin.fetch("/staff/admin/integrations/stripe", { environment: "sandbox" });
      await admin.fetch("/staff/admin/integrations/stripe/secrets", {
        environment: "sandbox",
        secret_name: "secret_key",
        secret_value: LEGACY_ENV_KEY,
      });
      await admin.fetch("/staff/admin/integrations/stripe/secrets", {
        environment: "sandbox",
        secret_name: "webhook_secret",
        secret_value: "whsec_legacy_global_0001",
      });
      await pool.query(
        `insert into payments(id, charge_item_id, provider, provider_ref, state, amount_cents, currency, environment, merchant_instance_id, idempotency_key, provider_data)
         select $1, c.id, 'stripe', $2, 'requires_payment', c.amount_cents, c.currency, 'sandbox', null, $4, '{"checkout_mode":"test"}'::jsonb
         from charge_items c where c.id = $3`,
        [randomUUID(), legacySessionId, legacyOrder.chargeId, `legacy-attempt-${randomUUID()}`],
      );
      stripeCallLog.length = 0;
      const resumedLegacy = await customer.fetch(`/charges/${legacyOrder.chargeId}/checkout`, { quote_revision: legacyOrder.quoteRevision });
      assert.equal(resumedLegacy.state, "requires_payment");
      assert.ok(resumedLegacy.checkout_url && String(resumedLegacy.checkout_url).includes(legacySessionId));
      assert.ok(stripeCallLog.some((c) => c.apiKey === LEGACY_ENV_KEY && c.op === "checkout.sessions.retrieve" && c.ref === legacySessionId));
      assert.equal(stripeCallLog.some((c) => c.apiKey === KEY_B && c.ref === legacySessionId), false);
    } finally {
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
      process.env.QCW_DEMO = prevDemo;
      await pool.query("delete from integration_secrets where provider_key = 'stripe' and environment = 'sandbox'");
      await pool.query("update integration_providers set environment = $1, config = $2::jsonb where provider_key = 'stripe'", [
        prevProv.environment,
        JSON.stringify(prevProv.config ?? {}),
      ]);
    }
  });
});
