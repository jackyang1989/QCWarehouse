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
    livemode: boolean;
    status: string;
    expires_at?: number;
    client_reference_id?: string;
  }
>();
let afterAcceptedCheckout: ((id: string) => Promise<void>) | undefined;
const checkoutReservations = new Map<string, { id: string; hash: string }>();
// Intentionally separate the original Session quote from provider-captured cash.
const discrepancyProofs = new Map<string, { received:number; currency:string; created:number; captured:boolean }>();
let additionalProviderRefundCents = 0;
let timeoutAfterAcceptance: string | undefined;
const issuedRefunds = new Map<string, { key: string; pi: string; amount: number }>();
function mockBalance(source: string, amount: number) {
  const fee = amount < 0 ? -2 : 17;
  return { id: "txn_" + source, source, amount, fee, net: amount - fee, currency: "usd",
    type: amount < 0 ? "refund" : "charge", status: "available", available_on: Math.floor(Date.now() / 1000) };
}
const providerEvents = new Map<string, Record<string, unknown>[]>();
let duringDisputeLookup: ((id:string)=>Promise<void>)|undefined;
const unavailableDisputes = new Set<string>();
const disputeSnapshots = new Map<string,Record<string,unknown>>();
let merchantEventPage: ((params: Stripe.EventListParams) => {
  data: Record<string, unknown>[]; has_more?: boolean;
}) | undefined;
let duringSessionRead: ((id: string) => Promise<void>) | undefined;
const stripeCallLog: Array<{ apiKey: string; op: string; ref?: string; metadata?: Record<string, string> }> = [];

registerStripeClientFactory((apiKey) => {
  const acctId = apiKey === KEY_A ? ACCT_A : ACCT_B;
  return {
    events: {
      async list(params?: Stripe.EventListParams) {
        stripeCallLog.push({ apiKey, op: "events.list" });
        if (apiKey === KEY_B && merchantEventPage) return merchantEventPage(params ?? {});
        const events = providerEvents.get(apiKey) ?? [];
        return { data: events.filter(e => !params?.types || params.types.includes(String(e.type))), has_more: false };
      },
    },
    disputes: {
      async retrieve(id:string) {
        assert.equal(apiKey,KEY_B);
        if(unavailableDisputes.has(id))throw new Error("Fixture: original dispute temporarily unavailable");
        await duringDisputeLookup?.(id);
        const snapshot=disputeSnapshots.get(id);
        assert(snapshot,"Original account has no such dispute");
        return snapshot;
      },
    },
    accounts: {
      async retrieve() {
        stripeCallLog.push({ apiKey, op: "accounts.retrieve", ref: acctId });
        return { id: acctId };
      },
    },
    checkout: {
      sessions: {
        async create(params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) {
          const key = apiKey + ":" + options?.idempotencyKey;
          const hash = sha256(JSON.stringify(params));
          if (params.metadata?.billing_intent_id) {
            assert.equal(options?.idempotencyKey, params.metadata.billing_intent_id);
            const stored = checkoutReservations.get(key);
            if (stored) {
              assert.equal(stored.hash, hash, "Recovery must use the exact frozen Stripe parameters");
              return mockSessions.get(stored.id)!;
            }
          }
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
            key: apiKey, livemode: false, status: "open", expires_at: params.expires_at,
            client_reference_id: params.client_reference_id,
          };
          mockSessions.set(id, sess);
          stripeCallLog.push({ apiKey, op: "checkout.sessions.create", ref: id, metadata: sess.metadata });
          if (params.metadata?.billing_intent_id) {
            checkoutReservations.set(key, {id, hash});
            const action = afterAcceptedCheckout;
            afterAcceptedCheckout = undefined;
            if (action) await action(id);
          }
          return sess;
        },
        async expire(id: string) {
          const sess = mockSessions.get(id);
          assert(sess && sess.key === apiKey && sess.status === "open");
          stripeCallLog.push({ apiKey, op: "checkout.sessions.expire", ref: id });
          sess.status = "expired";
          return sess;
        },
        async retrieve(id: string) {
          const sess = mockSessions.get(id);
          assert(sess && sess.key === apiKey, `Cross-merchant session retrieve: ${id}`);
          if (duringSessionRead) await duringSessionRead(id);
          return sess;
        },
      },
    },
    paymentIntents: {
      async retrieve(id: string) {
        const sess = [...mockSessions.values()].find((s) => s.payment_intent === id);
        assert(sess && sess.key === apiKey, "A settlement must use the original merchant");
        const ch = "ch_" + id;
        const refunded = [...issuedRefunds.values()].filter(r => r.pi === id).reduce((sum, r) => sum + r.amount, 0);
        const proof = discrepancyProofs.get(id);
        const captured = proof?.received ?? sess.amount_total, currency = proof?.currency ?? sess.currency;
        return { id, livemode: false, status: "succeeded", amount_received: captured,
          currency, metadata: sess.metadata,
          latest_charge: { id: ch, amount: Math.max(sess.amount_total,captured), currency, paid: true,
            ...(proof && { status:"succeeded", captured:proof.captured, amount_captured:captured, created:proof.created }),
            amount_refunded: refunded + additionalProviderRefundCents, disputed: false,
            livemode: false, payment_intent: id, balance_transaction: { ...mockBalance(ch, captured), currency: proof?.currency ?? "usd" } } };
      },
    },
    refunds: {
      async retrieve(id: string) {
        const refund = issuedRefunds.get(id);
        assert(refund && refund.key === apiKey, "Refund settlement must use the original merchant");
        const currency = discrepancyProofs.get(refund.pi)?.currency ?? "usd";
        return { id, status: "succeeded", payment_intent: refund.pi, amount: refund.amount, currency,
          balance_transaction: { ...mockBalance(id, -refund.amount), currency } };
      },
      async create(params: Stripe.RefundCreateParams) {
        const refId = `re_test_w58_${seq++}`;
        issuedRefunds.set(refId, { key: apiKey, pi: String(params.payment_intent), amount: Number(params.amount) });
        stripeCallLog.push({
          apiKey,
          op: "refunds.create",
          ref: refId,
          metadata: (params.metadata ?? {}) as Record<string, string>,
        });
        if (timeoutAfterAcceptance && params.metadata && params.metadata.billing_refund_id === timeoutAfterAcceptance) {
          throw Object.assign(new Error("Isolated timeout after acceptance"), { type: "StripeConnectionError" });
        }
        return {
          id: refId,
          status: "succeeded",
          amount: params.amount,
          currency: discrepancyProofs.get(String(params.payment_intent))?.currency ?? "usd",
          ...(discrepancyProofs.has(String(params.payment_intent)) && { created: Math.floor(Date.now()/1000) }),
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

  // 010 seeds the live label, and 011 disables the channel. Check that default
  // before putting this disposable suite's synthetic receipts in the sandbox.
  const backup = (await pool.query(`SELECT enabled,lifecycle_state FROM integration_providers
    WHERE provider_key='paypal_manual'`)).rows[0];
  assert.deepEqual(backup,{enabled:false,lifecycle_state:"disabled"});
  await pool.query(`UPDATE integration_providers SET environment='sandbox' WHERE provider_key='paypal_manual'`);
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
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, legal_entity_id, merchant_instance_id,
                         created_at,report_published_at,commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 5000, 'USD', now()-interval '20 days', $5, $6,now()-interval '21 days',
       now()-interval '17 days 12 hours','{"storage_policy_snapshot":{"policy_version":"W58-original-terms","free_days":15,
         "timezone":"Asia/Shanghai","rate_schedule":{"standard_apparel_cents":25,"currency":"USD"}}}')`,
    [orderAId, custA.orgId, custA.userId, `QW58A${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, leAId, merchantAId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now()-interval '19 days', 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P58-${pkgId.slice(0, 5).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now()-interval '19 days', 'physical_unit')`,
    [shippedItemId, `ITM58-${shippedItemId.slice(0, 5).toUpperCase()}`, custA.orgId, pkgId, locId, randomUUID()],
  );

  // A historical, already-released report with its original agreed rate.
  // No customer waiting tariff, no hand-inserted charges; accrue 3 x 25 cents.
  storageClockId=randomUUID();
  await pool.query(`INSERT INTO storage_custody_clocks(id,org_id,warehouse_item_id,order_id,clock_kind,status,
      locked_policy_snapshot,free_window_days,free_started_at,free_until_at)
    SELECT $1,org_id,$2,id,'post_report_free','free_active',commercial_snapshot->'storage_policy_snapshot',
      15,report_published_at,report_published_at+interval '15 days' FROM orders WHERE id=$3`,
    [storageClockId,shippedItemId,orderAId]);
  await pool.query(`INSERT INTO storage_billing_segments(clock_id,org_id,warehouse_item_id,billing_mode,tier_code,
      unit_rate_cents,currency,effective_from,change_reason)
    SELECT id,org_id,warehouse_item_id,'per_item','standard_apparel',
      (locked_policy_snapshot#>>'{rate_schedule,standard_apparel_cents}')::int,locked_policy_snapshot#>>'{rate_schedule,currency}',
      free_started_at,'Original released report terms' FROM storage_custody_clocks WHERE id=$1`,[storageClockId]);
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
          amount: 500, currency: "usd",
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
          amount: 500, currency: "usd",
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

async function prepareBillingCheckout(amount: number, existing?: string, hours = 2, owner = custA) {
  const obligation = existing ?? (await financeStaff.client.fetch("/staff/billing/obligations", {
    org_id: owner.orgId, purpose: "packing_handling", amount_cents: amount,
    merchant_instance_id: merchantBId, legal_entity_id: leBId,
    description_en: "Isolated secondary cash lifecycle", description_zh: "独立核对包装收费",
  }, "POST", 201)).body.id;
  const { statement } = (await owner.client.fetch("/me/billing/statements", {
    obligation_ids: [obligation], expires_in_hours: hours,
  }, "POST", 201)).body;
  const checkoutPath = `/me/billing/statements/${statement.id}/checkout`;
  return { obligation, statement, checkoutPath };
}

async function openBillingCheckout(amount: number, existing?: string, owner = custA) {
  const { obligation, statement, checkoutPath } = await prepareBillingCheckout(amount,existing,2,owner);
  const { intent } = (await owner.client.fetch(checkoutPath, { provider: "stripe" })).body;
  const session = mockSessions.get(intent.provider_ref)!;
  assert.equal(session.key, KEY_B);
  assert.equal(session.expires_at, Math.floor(Date.parse(statement.expires_at) / 1000));
  return { obligation, statement, session, intent, checkoutPath };
}

function sendBillingCash(item: Awaited<ReturnType<typeof openBillingCheckout>>, created: number,
  id = "evt_" + randomUUID(), patch: Record<string, unknown> = {}) {
  const { session } = item;
  return sendSignedWebhook({
    id, type: "checkout.session.completed", account: ACCT_B, livemode: false, created,
    data: { object: { id: session.id, amount_total: session.amount_total, currency: session.currency,
      payment_status: "paid", payment_intent: session.payment_intent, metadata: session.metadata,
      customer_details: { email: "private-raw-should-not-leak@example.test" }, ...patch } },
  }, WHSEC_B);
}

async function drainBillingWorkers() {
  for (let i = 0; i < 60 && await workOnce(); i++) { /* bounded worker drain */ }
}

test("T58-6 QC-AUD-003: original checkout closes, competing receipt refunded under SoD without contaminating winner", async () => {
  const old = await openBillingCheckout(827);
  const t = Math.floor(Date.now() / 1000);
  await custB.client.fetch(old.checkoutPath, { provider: "stripe" }, "POST", 404);
  const foreign = await sendBillingCash(old, t, undefined, { id: "cs_test_another_session" });
  assert.notEqual(foreign.status, 200);
  const wrongEntity = await sendBillingCash(old, t, undefined, {
    metadata: { ...old.session.metadata, legal_entity_id: leAId },
  });
  assert.equal(wrongEntity.status, 409);
  assert.equal(wrongEntity.body.error.code, "MERCHANT_INSTANCE_MISMATCH");
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",
    [old.intent.id])).rowCount, 0);
  await financeStaff.client.fetch(`/staff/billing/statements/${old.statement.id}/cancel`, {
    reason: "Customer requested a replacement statement",
  });
  await drainBillingWorkers();
  assert.equal(old.session.status, "expired");
  assert.equal(stripeCallLog.filter((c) => c.op === "checkout.sessions.expire" && c.ref === old.session.id).length, 1);
  const fresh = await openBillingCheckout(827, old.obligation);
  const eventId = "evt_paid_" + randomUUID();
  const arrivals = await Promise.all([
    sendBillingCash(fresh, t, eventId), sendBillingCash(fresh, t, eventId),
    sendBillingCash(old, t), sendBillingCash(old, t),
  ]);
  for (const result of arrivals) assert.equal(result.status, 200, JSON.stringify(result.body));
  const account = await financeStaff.client.fetch("/staff/billing/refunds");
  const cash = account.body.receipts.find((r: {id:string}) => r.id === old.intent.id);
  assert(cash.reconciliation_reason && cash.refundable_cents === 827);
  assert.equal(cash.net_cents, null, "Settlement unknown is not zero");
  const path = `/staff/billing/intents/${old.intent.id}/refunds`;
  await custB.client.fetch(path, { amount_cents: 827, reason: "Denied" }, "POST", 403);
  const refunds = await Promise.all([1,2].map(() => financeStaff.client.fetchRaw(path, {
    amount_cents: 827, reason: "Customer already settled the replacement; return the surplus",
  })));
  assert.deepEqual(refunds.map((r) => r.status).sort(), [201,409]);
  const accepted = refunds.find((r) => r.status === 201)!.body;
  assert.deepEqual(accepted.allocations, []);
  const decide = `/staff/billing/refunds/${accepted.refund.id}/decision`;
  const approval = { decision: "approve", revision: 1, reason: "Verified actual provider receipt" };
  await noMfaSuperAdmin.client.fetch(decide, approval, "POST", 403);
  await superAdmin.client.fetch(decide, approval);
  await drainBillingWorkers();
  assert.equal((await sendBillingCash(old, t)).status, 200);
  const balances = (await pool.query(`
    SELECT p.state, s.state AS statement_state, o.applied_payment_intent_id, o.refunded_cents,
      (SELECT count(*)::int FROM billing_payment_allocations WHERE obligation_id=o.id) AS allocations
    FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id
    JOIN receivable_obligations o ON o.id=$2 WHERE p.id=$1`, [old.intent.id, old.obligation])).rows[0];
  assert.deepEqual(balances, { state: "refunded", statement_state: "cancelled",
    applied_payment_intent_id: fresh.intent.id, refunded_cents: 0, allocations: 1 });
  assert.equal((await pool.query("select 1 from tickets where details->>'payment_intent_id'=$1", [old.intent.id])).rowCount, 1);
});

test("T58-7 QC-AUD-003: on-time receipt delayed past sweep recovers once; genuinely late cash never allocates", async () => {
  const { expireDueSecondaryStatements } = await import("../packages/core/unified-receivables");
  const ontime = await openBillingCheckout(521);
  const late = await openBillingCheckout(522);
  const deadline = Math.floor(Date.now() / 1000) - 3;
  // Shorten the isolated fixture clock; neither the money nor the reservation state is set by SQL.
  await pool.query("UPDATE billing_statements SET expires_at=to_timestamp($1) WHERE id=ANY($2::uuid[])",
    [deadline, [ontime.statement.id, late.statement.id]]);
  assert(await transaction(expireDueSecondaryStatements));
  assert.equal((await sendBillingCash(ontime, deadline - 1)).status, 200);
  assert.equal((await sendBillingCash(late, deadline)).status, 200);
  const rows = (await pool.query("SELECT state,paid_at FROM billing_statements WHERE id=ANY($1::uuid[]) ORDER BY total_cents",
    [[ontime.statement.id,late.statement.id]])).rows;
  assert.equal(rows[0].state, "paid");
  assert.equal(rows[0].paid_at.getTime(), (deadline - 1) * 1000);
  assert.equal(rows[1].state, "expired");
  assert.equal(rows[1].paid_at, null);
});

test("T58-8 QC-AUD-004/005: verified external refunds reserve once, mismatch is visible, signed settlement legs by actual movement day", async () => {
  const { scheduleStripeSettlements, importStripeSettlement } = await import("../packages/core/stripe-settlements");
  const { getPeriodFinanceFacts } = await import("../packages/core/finance-period");
  const purchase = await openBillingCheckout(641);
  const t = Math.floor(Date.now()/1000);
  assert.equal((await sendBillingCash(purchase, t)).status, 200);
  const ref = "re_dashboard_" + randomUUID();
  const send = (status: string, amount = 137, currency = "usd", eventTime = t, id = "evt_" + randomUUID()) =>
    sendSignedWebhook({ id, type: "refund.updated", created: eventTime, livemode: false, account: ACCT_B,
      data: { object: { id: ref, payment_intent: purchase.session.payment_intent, status, amount, currency } } }, WHSEC_B);
  const result = async () => (await pool.query("SELECT * FROM billing_refunds WHERE provider_ref=$1", [ref])).rows;
  await send("pending");
  const [pending] = await result();
  assert.equal(pending.state, "approved");
  assert.equal(pending.source, "provider_dashboard");
  assert.equal(pending.approved_by, null);
  assert.equal((await pool.query("SELECT 1 FROM outbox_events WHERE payload->>'billing_refund_id'=$1", [pending.id])).rowCount, 0);
  await send("succeeded", 136);
  await send("succeeded", 137, "cny");
  assert.equal((await result())[0].state, "approved");
  const alerts = await pool.query(`SELECT 1 FROM tickets WHERE details->>'reason'='refund_contract_mismatch'
    AND details->>'provider_ref'=$1`,[ref]);
  assert.equal(alerts.rowCount, 1);
  const evt = "evt_external_" + randomUUID();
  await Promise.all([send("succeeded",137,"usd",t,evt),send("succeeded",137,"usd",t,evt)]);
  await send("pending");
  const success = await result();
  assert.equal(success.length, 1);
  assert.equal(success[0].state, "succeeded");
  assert.equal(success[0].succeeded_at.valueOf(), t * 1000);
  assert.equal((await pool.query("SELECT refunded_cents FROM receivable_obligations WHERE id=$1",
    [purchase.obligation])).rows[0].refunded_cents, 137);
  issuedRefunds.set(ref, { key: KEY_B, pi: purchase.session.payment_intent, amount: 137 });
  await Promise.all([scheduleStripeSettlements(),scheduleStripeSettlements()]);
  await drainBillingWorkers();
  const legs = (await pool.query(`SELECT movement_cents,fee_cents::int,net_cents::int,merchant_instance_id,settled_at
    FROM payment_cash_movements WHERE secondary AND id=$1 ORDER BY movement_cents DESC`, [purchase.intent.id])).rows;
  assert.deepEqual(legs.map((l) => [l.movement_cents,l.fee_cents,l.net_cents]), [[641,17,624],[-137,-2,-135]]);
  assert(legs.every((l) => l.merchant_instance_id === merchantBId && l.settled_at));
  await transaction((db) => importStripeSettlement(db,pending.id,new Date(),"billing_refund_id"));
  assert.equal((await pool.query("SELECT 1 FROM payment_settlements WHERE billing_refund_id=$1",[pending.id])).rowCount, 1);
  const facts = await transaction((db) => getPeriodFinanceFacts(db,
    [true,custA.orgId,new Date(t*1000).toISOString(),new Date((t+1)*1000).toISOString()]));
  const refund = facts.cash.find((r) => r.kind === "refund" && r.currency === "USD")!;
  assert(refund.cents >= 137 && refund.fees <= -2 && Number(refund.settled_net) <= -135);
  const summary = (await financeStaff.client.fetch(
    "/staff/admin/payments/reconciliation-by-merchant?merchant_instance_id=" + merchantBId)).body;
  const group = summary.rows.find((r: {currency:string;provider:string}) => r.currency === "USD" && r.provider === "stripe");
  assert(group.refunded_cents >= 137 && group.gross_collected_cents >= 641);
  assert(group.settled_net_cents != null && group.provider_fees_cents != null);
  const sameMerchant = (await financeStaff.client.fetch("/staff/billing/refunds")).body;
  assert.equal(Number(sameMerchant.refunds.find((r: {id:string}) => r.id === pending.id).net_cents), -135);
});

test("T58-9 QC-AUD-006: summaries preserve linkage, disputed original retained only under controlled encryption and legal hold", async () => {
  const sample = await openBillingCheckout(332);
  const created = Math.floor(Date.now()/1000);
  const eventId = "evt_summary_" + randomUUID();
  await sendBillingCash(sample, created, eventId);
  await sendBillingCash(sample, created, eventId);
  const dispute = "dp_" + randomUUID();
  const disputed = "evt_dispute_" + randomUUID();
  const callback = await sendSignedWebhook({
    id: disputed, type: "charge.dispute.created", account: ACCT_B, livemode: false, created,
    data: { object: { id: dispute, payment_intent: sample.session.payment_intent,
      amount: 332, currency: "usd", status: "needs_response", evidence: { customer_name: "Private dispute record" } } },
  },WHSEC_B);
  assert.equal(callback.status, 200);
  const events = async () => (await pool.query(`SELECT id, event_id, payload, encrypted_raw_payload
    FROM payment_events WHERE event_id=ANY($1::text[])`,[[eventId,disputed]])).rows;
  const original = await events();
  assert.equal(original.length,2);
  for (const item of original) {
    assert.equal(item.payload.created,created);
    assert(item.encrypted_raw_payload instanceof Buffer);
    assert(!/Private dispute record|private-raw|customer_details|evidence/.test(JSON.stringify(item.payload)));
  }
  assert.equal(original.find((r) => r.event_id === disputed)!.payload.data.object.id,dispute);
  await pool.query(`UPDATE payment_events SET legal_hold=(event_id=$2), raw_payload_expires_at=now()-interval '1 minute'
    WHERE event_id=ANY($1::text[])`,[[eventId,disputed],disputed]);
  await superAdmin.client.fetch("/staff/admin/payments/webhooks/purge-expired",{});
  await assert.rejects(pool.query(
    "UPDATE payment_events SET encrypted_raw_payload=null,legal_hold=false WHERE event_id=$1", [disputed]),
    { code: "55000" });
  const kept = await events();
  assert.equal(kept.find((r) => r.event_id === eventId)!.encrypted_raw_payload,null);
  assert.deepEqual(kept.find((r) => r.event_id === disputed)!.encrypted_raw_payload,
    original.find((r) => r.event_id === disputed)!.encrypted_raw_payload);
  await pool.query("UPDATE payment_events SET legal_hold=false WHERE event_id=$1",[disputed]);
  await superAdmin.client.fetch("/staff/admin/payments/webhooks/purge-expired",{});
  assert((await events()).every((r) => r.encrypted_raw_payload === null));
  assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='webhook_legal_hold_transition'
    AND entity_id=$1`,[original.find((e) => e.event_id === disputed)!.id])).rowCount,2);
  assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='expired_webhook_raw_purged'
    AND entity_id=ANY($1::uuid[])`,[original.map((r) => r.id)])).rowCount,2);
});

test("T58-10: late dispute notifications cannot regress a later close or change the bound merchant, payment or currency", async () => {
  const first = await openBillingCheckout(389);
  const second = await openBillingCheckout(389);
  const t = Math.floor(Date.now()/1000);
  assert.equal((await sendBillingCash(first, t)).status, 200);
  assert.equal((await sendBillingCash(second, t)).status, 200);
  const ref = "dp_w58_" + randomUUID();
  const deliver = (item: typeof first, type: string, status: string, created: number, currency = "usd") =>
    sendSignedWebhook({ id: "evt_" + randomUUID(), type, created, livemode: false, account: ACCT_B,
      data: { object: { id: ref, payment_intent: item.session.payment_intent, amount: 389, currency, status } } }, WHSEC_B);
  assert.equal((await deliver(first,"charge.dispute.closed","won",t+2)).status, 200);
  assert.equal((await deliver(first,"charge.dispute.created","needs_response",t+1)).status, 200);
  assert.equal((await deliver(first,"charge.dispute.updated","needs_response",t+3)).status, 200);
  assert.equal((await deliver(second,"charge.dispute.updated","needs_response",t+4)).status, 409);
  assert.equal((await deliver(first,"charge.dispute.updated","needs_response",t+5,"cny")).status, 409);
  const original = (await pool.query("SELECT payment_intent_id,state FROM billing_disputes WHERE provider_dispute_id=$1",[ref])).rows;
  assert.deepEqual(original,[{ payment_intent_id: first.intent.id,state: "won" }]);
  assert.equal((await pool.query("SELECT 1 FROM billing_statements WHERE id=ANY($1::uuid[]) AND state='paid'",
    [[first.statement.id,second.statement.id]])).rowCount,2);
});

test("T58-11: finance recovers missed confirmation only from original merchant; canceled funds stay unallocated", async () => {
  const orphan = await openBillingCheckout(915);
  const current = await openBillingCheckout(142);
  orphan.session.status = "complete";
  const created = Math.floor(Date.now() / 1000);
  const event = (item: typeof orphan) => ({
    id: "evt_w58_lookup_" + randomUUID(), type: "checkout.session.completed", created, account: ACCT_B,
    livemode: false, data: { object: { id: item.session.id, currency: item.session.currency,
      amount_total: item.session.amount_total, metadata: item.session.metadata, payment_status: "paid",
      livemode: false, payment_intent: item.session.payment_intent, status: "complete" } },
  });
  const paid = event(orphan);
  const normal = event(current);
  await financeStaff.client.fetch(`/staff/billing/statements/${orphan.statement.id}/cancel`, {
    reason: "Replace package; checkout already completed on provider side",
  });
  await drainBillingWorkers();
  const tickets = async () => (await pool.query(`SELECT details->>'reason' AS reason,state FROM tickets
    WHERE category='payment_refund' AND details->>'payment_intent_id'=$1 ORDER BY created_at`, [orphan.intent.id])).rows;
  assert.deepEqual(await tickets(), [{ reason: "completed_pending_webhook", state: "open" }]);
  const pending = async () => (await financeStaff.client.fetch("/staff/billing/refunds")).body.pending;
  assert((await pending()).some((p: any) => p.statement_no === orphan.statement.statement_no && p.amount_cents === 915));
  const reconcile = "/staff/finance/stripe/reconcile";
  await noMfaSuperAdmin.client.fetch(reconcile, {}, "POST", 403);
  providerEvents.set(KEY_B, [{ ...paid, account: ACCT_A },
    { ...normal, data: { object: { ...normal.data.object, metadata: { ...normal.data.object.metadata, legal_entity_id: leAId } } } }]);
  const mismatch = await financeStaff.client.fetch(reconcile, {});
  assert.equal(mismatch.body.reconciled, 0);
  assert.equal((await tickets())[0]?.state, "open");
  providerEvents.set(KEY_B, [paid, normal]);
  const recovered = await financeStaff.client.fetch(reconcile, {});
  assert.equal(recovered.body.reconciled, 2, JSON.stringify(recovered.body));
  assert(!(await pending()).some((p: any) => p.statement_no === orphan.statement.statement_no));
  assert.equal((await financeStaff.client.fetch(reconcile, {})).body.reconciled, 0);
  assert((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1", [paid.id])).rowCount === 0,
    "Active lookup must not claim signed webhook receipt");
  assert.equal((await sendBillingCash(orphan, created, paid.id)).status, 200);
  assert.equal((await sendBillingCash(current, created, normal.id)).status, 200);
  const states = (await pool.query(`SELECT p.amount_cents,s.state,p.confirmed_by_server,
    extract(epoch from p.confirmed_at)::int AS ts, count(a.id)::int AS allocations
    FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id
    LEFT JOIN billing_payment_allocations a ON a.payment_intent_id=p.id
    WHERE p.id=ANY($1::uuid[]) GROUP BY p.id,s.state ORDER BY p.amount_cents`,
    [[orphan.intent.id, current.intent.id]])).rows;
  assert.deepEqual(states, [
    { amount_cents: 142, state: "paid", confirmed_by_server: true, ts: created, allocations: 1 },
    { amount_cents: 915, state: "cancelled", confirmed_by_server: true, ts: created, allocations: 0 },
  ]);
  const cases = await tickets();
  assert.equal(cases.length, 2);
  assert.deepEqual(cases[0], { reason: "completed_pending_webhook", state: "resolved" });
  assert.equal(cases[1].state, "open");
  assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='secondary_active_reconcile'
    AND after->>'event_id'=$1 AND (after->>'unallocated')::boolean`, [paid.id])).rowCount, 1);
  providerEvents.clear();
});

test("T58-40 QC-AUD-004/006: out-of-order refunds survive purge, obey original scope and consume only one allocation", async () => {
  const item=await openBillingCheckout(765);
  const t=Math.floor(Date.now()/1000);
  const pi=item.session.payment_intent;
  const ref="re_early_"+randomUUID();
  const refund=(status:string,created:number)=>({
    id:"evt_early_"+randomUUID(),type:status==="pending"?"refund.created":"refund.updated",
    account:ACCT_B,livemode:false,created,data:{object:{
      id:ref,payment_intent:{id:pi,description:"private expanded PI"},status,amount:169,currency:"usd",
      metadata:{merchant_instance_id:merchantBId,private_note:"never in summary"},
    }},
  });
  const opened=refund("pending",t+1),paid=refund("succeeded",t+2);
  const foreign={...refund("succeeded",t+1),account:ACCT_A,data:{object:{...paid.data.object,
    id:"re_other_"+randomUUID(),metadata:{merchant_instance_id:merchantAId}}}};
  assert.equal((await sendSignedWebhook(foreign,WHSEC_A)).status,200);
  for(const e of [paid,paid,opened])assert.equal((await sendSignedWebhook(e,WHSEC_B)).status,200);
  const journal=async()=>(await pool.query(`SELECT event_id,payload,processed_at,encrypted_raw_payload
    FROM payment_events WHERE event_id=ANY($1::text[])`,[[paid.id,opened.id,foreign.id]])).rows;
  const early=await journal();
  assert.equal(early.length,3);
  assert(early.every(e=>!e.processed_at && e.encrypted_raw_payload));
  assert.doesNotMatch(JSON.stringify(early.map(e=>e.payload)),/private|never in summary/);
  assert.equal((await pool.query("SELECT 1 FROM billing_refunds WHERE provider_ref=$1",[ref])).rowCount,0);
  await pool.query("UPDATE payment_events SET raw_payload_expires_at=now()-interval '1 minute' WHERE event_id=ANY($1::text[])",
    [[opened.id,paid.id]]);
  await superAdmin.client.fetch("/staff/admin/payments/webhooks/purge-expired",{});
  assert((await journal()).filter(e=>e.event_id!==foreign.id).every(e=>e.encrypted_raw_payload===null && !e.processed_at));

  issuedRefunds.set(ref,{key:KEY_B,pi,amount:169});
  assert.equal((await sendBillingCash(item,t)).status,200);
  const after=await journal();
  assert(after.filter(e=>e.event_id!==foreign.id).every(e=>e.processed_at && !e.encrypted_raw_payload));
  assert.equal(after.find(e=>e.event_id===foreign.id)!.processed_at,null);
  assert.equal((await pool.query("SELECT 1 FROM billing_refunds WHERE provider_ref=$1",[foreign.data.object.id])).rowCount,0);
  assert.equal((await sendSignedWebhook(paid,WHSEC_B)).status,200);
  assert.equal((await sendSignedWebhook(refund("succeeded",t+3),WHSEC_B)).status,200);
  assert.equal((await sendBillingCash(item,t)).status,200);
  assert.equal((await sendSignedWebhook({...paid,data:{object:{...paid.data.object,amount:170}}},WHSEC_B)).status,409);
  assert.equal((await sendSignedWebhook({...paid,account:ACCT_A},WHSEC_A)).status,409);
  const postings=(await pool.query(`SELECT r.amount_cents,r.state,r.merchant_instance_id,
      extract(epoch FROM r.succeeded_at)::int AS occurred,o.refunded_cents,
      (SELECT count(*)::int FROM billing_payment_allocations WHERE payment_intent_id=r.payment_intent_id) AS allocations,
      (SELECT count(*)::int FROM tickets WHERE details->>'provider_ref'=r.provider_ref
        AND details->>'reason'='provider_dashboard') AS cases
    FROM billing_refunds r JOIN receivable_obligations o ON o.id=$2
    WHERE r.provider_ref=$1 AND r.payment_intent_id=$3`,[ref,item.obligation,item.intent.id])).rows;
  assert.deepEqual(postings,[{amount_cents:169,state:"succeeded",merchant_instance_id:merchantBId,occurred:t+2,
    refunded_cents:169,allocations:1,cases:1}]);
  assert.equal((await pool.query("SELECT 1 FROM refunds WHERE provider_ref=$1",[ref])).rowCount,0);
});

test("T58-41 QC-AUD-004: finance or simultaneous signed receipt consumes early dispute once without invented webhook",async()=>{
  for(const source of ["lookup","concurrent"]) {
    const item=await openBillingCheckout(493);
    const cash=providerPaymentEvent(item.session.id);
    const ref="dp_early_"+randomUUID();
    const dispute={id:"evt_"+randomUUID(),type:"charge.dispute.created",account:ACCT_B,livemode:false,
      created:cash.created+1,data:{object:{id:ref,payment_intent:item.session.payment_intent,amount:493,currency:"usd",
        status:"needs_response",evidence_details:{due_by:cash.created+7200}}}};
    if(source==="lookup") {
      assert.equal((await sendSignedWebhook(dispute,WHSEC_B)).status,200);
      assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[dispute.id])).rows[0].processed_at,null);
      providerEvents.set(KEY_B,[cash]);
      try {
        const check=await financeStaff.client.fetch("/staff/finance/stripe/reconcile",{});
        assert.equal(check.body.reconciled,1,JSON.stringify(check.body));
        assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1",[cash.id])).rowCount,0);
      } finally { providerEvents.clear(); }
    } else {
      const results=await Promise.all([dispute,cash,dispute].map(e=>sendSignedWebhook(e,WHSEC_B)));
      for(const r of results)assert.equal(r.status,200,JSON.stringify(r.body));
    }
    assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL",
      [dispute.id])).rowCount,1);
    assert.equal((await sendSignedWebhook(cash,WHSEC_B)).status,200);
    assert.equal((await sendSignedWebhook(dispute,WHSEC_B)).status,200);
    const rows=(await pool.query(`SELECT d.payment_intent_id,d.state,d.merchant_instance_id,s.state AS statement_state,
        o.state AS obligation_state,extract(epoch FROM d.evidence_due_at)::int AS due,
        (SELECT count(*)::int FROM tickets WHERE details->>'provider_dispute_id'=d.provider_dispute_id) AS cases,
        (SELECT count(*)::int FROM billing_payment_allocations WHERE payment_intent_id=d.payment_intent_id) AS allocations
      FROM billing_disputes d JOIN billing_statements s ON s.id=d.statement_id
      JOIN receivable_obligations o ON o.id=$2 WHERE d.provider_dispute_id=$1`,[ref,item.obligation])).rows;
    assert.deepEqual(rows,[{payment_intent_id:item.intent.id,state:"needs_response",merchant_instance_id:merchantBId,
      statement_state:"disputed",obligation_state:"disputed",due:cash.created+7200,cases:1,allocations:1}]);
  }
});

test("T58-42 QC-AUD-004: conflicting early facts require review but cannot roll back a valid receipt or replay legacy events",async()=>{
  const item=await openBillingCheckout(384);
  const t=Math.floor(Date.now()/1000);
  const bad={id:"evt_bad_"+randomUUID(),type:"charge.dispute.created",account:ACCT_B,livemode:false,created:t+1,
    data:{object:{id:"dp_bad_"+randomUUID(),payment_intent:item.session.payment_intent,amount:384,currency:"cny",status:"needs_response"}}};
  assert.equal((await sendSignedWebhook(bad,WHSEC_B)).status,200);
  const old={...bad,id:"evt_old_"+randomUUID(),data:{object:{...bad.data.object,id:"dp_old_"+randomUUID(),currency:"usd"}}};
  const { stripeEventSummary }=await import("../packages/core/payments");
  await pool.query(`INSERT INTO payment_events(id,provider,event_id,type,payload,merchant_instance_id,environment,
      external_account_id,processed_at) VALUES($1,'stripe',$2,$3,$4,$5,'sandbox',$6,now())`,
    [randomUUID(),old.id,old.type,stripeEventSummary(old as unknown as Pick<Stripe.Event,"created"|"data">),merchantBId,ACCT_B]);
  for(let i=0;i<2;i++) {
    assert.equal((await sendBillingCash(item,t)).status,200);
    assert.equal((await sendSignedWebhook(old,WHSEC_B)).status,200);
  }
  assert.equal((await pool.query("SELECT state FROM billing_statements WHERE id=$1",[item.statement.id])).rows[0].state,"paid");
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[item.intent.id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM billing_disputes WHERE payment_intent_id=$1",[item.intent.id])).rowCount,0);
  assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[bad.id])).rows[0].processed_at,null);
  assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'event_id'=$1
    AND details->>'reason'='stripe_adjustment_review'`,[bad.id])).rowCount,1);
  const reviews=(await pool.query(`SELECT after->>'reason' AS reason FROM audit_events WHERE action='stripe_adjustment_review'
    AND after->>'event_id'=ANY($1::text[]) ORDER BY reason`,[[old.id,bad.id]])).rows.map(r=>r.reason);
  assert.deepEqual(reviews.sort(),["PAYMENT_MISMATCH","legacy_event_verify_original_merchant"]);
});

test("T58-43 QC-AUD-004: trusted domain refund still requires a unique confirmed PI, merchant, account and mode",async()=>{
  const {reconcileStripeSecondaryBillingWebhook}=await import("../packages/core/unified-receivables");
  const item=await openBillingCheckout(348);
  const t=Math.floor(Date.now()/1000),ref="re_internal_"+randomUUID();
  const event={id:"evt_internal_"+randomUUID(),type:"refund.updated",livemode:false,created:t+1,
    data:{object:{id:ref,payment_intent:item.session.payment_intent,status:"succeeded",amount:91,currency:"usd"}}};
  const apply=(merchant:string,patch:Record<string,unknown>={})=>transaction(db=>
    reconcileStripeSecondaryBillingWebhook(db,{...event,...patch} as unknown as Stripe.Event,merchant));
  assert.equal((await apply(merchantBId)).handled,false);
  assert.equal((await sendBillingCash(item,t)).status,200);
  assert.equal((await apply(merchantAId)).handled,false);
  assert.equal((await apply(merchantBId,{account:ACCT_A})).handled,false);
  assert.equal((await apply(merchantBId,{livemode:true})).handled,false);
  assert.equal((await pool.query("SELECT 1 FROM billing_refunds WHERE provider_ref=$1",[ref])).rowCount,0);
  issuedRefunds.set(ref,{key:KEY_B,pi:item.session.payment_intent,amount:91});
  assert.equal((await apply(merchantBId)).handled,true);
  assert.equal((await apply(merchantBId)).handled,true);
  assert.deepEqual((await pool.query(`SELECT r.payment_intent_id,r.state,r.merchant_instance_id,o.refunded_cents
    FROM billing_refunds r JOIN receivable_obligations o ON o.id=$2 WHERE r.provider_ref=$1`,
    [ref,item.obligation])).rows,[{payment_intent_id:item.intent.id,state:"succeeded",merchant_instance_id:merchantBId,refunded_cents:91}]);
  assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1",[event.id])).rowCount,0);

  const other=await openBillingCheckout(348);
  assert.equal((await sendBillingCash(other,t,"evt_collision_"+randomUUID(),
    {payment_intent:item.session.payment_intent})).status,409);
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[other.intent.id])).rowCount,0);
  assert.equal((await sendBillingCash(other,Math.floor(Date.now()/1000))).status,200);
});

test("T58-45: contradictory refund snapshots hold only the affected receipt and never choose the first event",async()=>{
  const unaffected=await openBillingCheckout(434);
  assert.equal((await sendBillingCash(unaffected,Math.floor(Date.now()/1000))).status,200);
  for(const before of [true,false])for(const successFirst of [true,false]) {
    const item=await openBillingCheckout(434),t=Math.floor(Date.now()/1000);
    const ref="re_conflict_"+randomUUID();
    const event=(status:string)=>({id:"evt_conflict_"+randomUUID(),type:"refund.updated",created:t,
      account:ACCT_B,livemode:false,data:{object:{id:ref,status,payment_intent:item.session.payment_intent,amount:113,currency:"usd"}}});
    const first=event(successFirst?"succeeded":"failed"),second=event(successFirst?"failed":"succeeded");
    if(!before)assert.equal((await sendBillingCash(item,t)).status,200);
    if(!before&&successFirst)issuedRefunds.set(ref,{key:KEY_B,pi:item.session.payment_intent,amount:113});
    for(const e of [first,second])assert.equal((await sendSignedWebhook(e,WHSEC_B)).status,200);
    if(before)assert.equal((await sendBillingCash(item,t)).status,200);
    for(const e of [second,{...first,id:"evt_retry_"+randomUUID()}])assert.equal((await sendSignedWebhook(e,WHSEC_B)).status,200);
    const rows=(await pool.query(`SELECT r.state,r.amount_cents FROM billing_refunds r WHERE r.provider_ref=$1`,[ref])).rows;
    assert.deepEqual(rows,before?[]:[{state:first.data.object.status,amount_cents:113}]);
    const risk=(await pool.query(`SELECT o.state,o.refunded_cents,
        (SELECT count(*)::int FROM billing_payment_allocations WHERE obligation_id=o.id) AS allocations,
        (SELECT count(*)::int FROM tickets WHERE details->>'payment_intent_id'=$2
            AND details->>'reason'='stripe_adjustment_conflict') AS cases
      FROM receivable_obligations o WHERE id=$1`,[item.obligation,item.intent.id])).rows[0];
    assert.deepEqual(risk,{state:"disputed",refunded_cents:!before&&successFirst?113:0,allocations:1,cases:1});
    assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[second.id])).rows[0].processed_at,null);
    assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL",[first.id])).rowCount,before?0:1);
    const blocked=await supportStaff.client.fetch(`/staff/billing/intents/${item.intent.id}/refunds`,
      {amount_cents:31,reason:"Original merchant review pending"},"POST",409);
    assert.equal(blocked.body.error.code,"REFUND_NOT_ALLOWED");
    const returned={...event("failed"),type:"refund.failed"};
    for(let i=0;i<2;i++)assert.equal((await sendSignedWebhook(returned,WHSEC_B)).status,200);
    const posted=!before&&successFirst;
    const reconciled=(await pool.query(`SELECT o.state,o.refunded_cents,r.state AS refund,
        t.state AS ticket,pe.processed_at IS NOT NULL AS processed
      FROM receivable_obligations o JOIN billing_refunds r ON r.payment_intent_id=o.applied_payment_intent_id
      JOIN tickets t ON t.details->>'payment_intent_id'=o.applied_payment_intent_id::text
        AND t.details->>'provider_object_id'=r.provider_ref AND t.details->>'reason'='stripe_adjustment_conflict'
      JOIN payment_events pe ON pe.event_id=$3 WHERE o.id=$1 AND r.provider_ref=$2`,[item.obligation,ref,returned.id])).rows;
    assert.deepEqual(reconciled,posted?
      [{state:"disputed",refunded_cents:113,refund:"succeeded",ticket:"open",processed:false}]:
      [{state:"paid",refunded_cents:0,refund:"failed",ticket:"resolved",processed:true}]);
    assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='stripe_refund_return_pending_balance'
        AND after->>'provider_ref'=$1`,[ref])).rowCount,posted?1:0);
  }
  assert.deepEqual((await pool.query("SELECT state,refunded_cents FROM receivable_obligations WHERE id=$1",
    [unaffected.obligation])).rows,[{state:"paid",refunded_cents:0}]);
  await supportStaff.client.fetch(`/staff/billing/intents/${unaffected.intent.id}/refunds`,
    {amount_cents:31,reason:"Independent unaffected receipt"},"POST",201);
});

test("T58-46: close/appeal and lost/won require original-merchant proof; late win alone never releases custody",async()=>{
  for(const sequence of [["won","lost"],["lost","won"],["won","appeal_needs_response"]]) {
    const item=await openBillingCheckout(528),t=Math.floor(Date.now()/1000);
    const ref="dp_conflict_"+randomUUID();
    const fact=(status:string)=>({id:ref,status,payment_intent:item.session.payment_intent,currency:"usd",amount:528,livemode:false});
    const event=(status:string)=>({id:"evt_conflict_"+randomUUID(),
      type:status.startsWith("appeal")?"charge.dispute.updated":"charge.dispute.closed",account:ACCT_B,
      created:t,livemode:false,data:{object:fact(status)}});
    const first=event(sequence[0]),second=event(sequence[1]);
    const late=sequence[0]==="lost";
    if(late)assert.equal((await sendBillingCash(item,t)).status,200);
    assert.equal((await sendSignedWebhook(first,WHSEC_B)).status,200);
    const state=async()=>(await pool.query("SELECT id,state FROM billing_disputes WHERE provider_dispute_id=$1",[ref])).rows;
    const release=async(id:string,expected:number)=>financeStaff.client.fetch(`/staff/billing/disputes/${id}/resolve`,
      {decision:"release_freeze",reason:"Verify original merchant dispute and release by finance"},"POST",expected);
    if(late)await release((await state())[0].id,409);
    for(const e of [second,second])assert.equal((await sendSignedWebhook(e,WHSEC_B)).status,200);
    if(!late)assert.equal((await sendBillingCash(item,t)).status,200);
    assert.deepEqual((await state()).map(r=>r.state),late?["lost"]:[]);
    const obligation=async()=>(await pool.query("SELECT state FROM receivable_obligations WHERE id=$1",[item.obligation])).rows[0].state;
    assert.equal(await obligation(),"disputed");
    const lookup=async()=>(await financeStaff.client.fetch("/staff/finance/stripe/reconcile",{})).body;
    try {
      disputeSnapshots.set(ref,{...fact("won"),payment_intent:"pi_other"});
      const mismatch=await lookup();
      assert(mismatch.errors.some((s:string)=>s.includes("dispute review")));
      assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[second.id])).rows[0].processed_at,null);
      assert.equal(await obligation(),"disputed");
      disputeSnapshots.set(ref,fact("won"));
      await noMfaSuperAdmin.client.fetch("/staff/finance/stripe/reconcile",{},"POST",403);
      assert.deepEqual((await state()).map(r=>r.state),late?["lost"]:[]);
      const confirmed=await lookup();
      assert(!confirmed.errors.some((s:string)=>s.includes("dispute review")),JSON.stringify(confirmed));
      assert.equal(confirmed.reconciled,0);
      assert.equal((await pool.query("SELECT processed_at FROM payment_events WHERE event_id=$1",[second.id])).rows[0].processed_at,null);
      assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='stripe_dispute_verified'
        AND after->>'provider_dispute_id'=$1 AND after->>'status'='won' AND after->>'release_authorized'='false'`,[ref])).rowCount,1);
      const [verified]=await state();
      assert.equal(verified.state,"won");
      assert.equal(await obligation(),"disputed");
      await release(verified.id,200);
      assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL",[second.id])).rowCount,1);
      assert.equal(await obligation(),"paid");
      await sendSignedWebhook(second,WHSEC_B);
      assert.equal((await state())[0].state,"resolved_by_staff");
    } finally {disputeSnapshots.delete(ref);}
  }
});

async function holdSiblingDisputes(count:number) {
  const item=await openBillingCheckout(528);
  const created=Math.floor(Date.now()/1000);
  const fact=(id:string,status:string)=>({id,status,payment_intent:item.session.payment_intent,
    amount:528,currency:"usd",livemode:false});
  for(let i=0;i<count;i++) {
    const id="dp_sibling_"+randomUUID();
    for(const status of ["lost","won"]) {
      const event={id:"evt_sibling_"+randomUUID(),type:"charge.dispute.closed",created,livemode:false,
        account:ACCT_B,data:{object:fact(id,status)}};
      assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,200);
    }
  }
  assert.equal((await sendBillingCash(item,created)).status,200);
  const cases=(await pool.query<{id:string;ref:string}>(`SELECT t.id,t.details->>'provider_object_id' AS ref
    FROM tickets t JOIN audit_events a ON a.after->>'ticket_id'=t.id::text AND a.action='stripe_adjustment_conflict'
    WHERE t.details->>'payment_intent_id'=$1 AND t.details->>'reason'='stripe_adjustment_conflict'
    GROUP BY t.id HAVING count(*)=2 ORDER BY min(a.id)`,[item.intent.id])).rows;
  assert.equal(cases.length,count);
  const release=async(ref:string)=>{
    const rows=(await pool.query("SELECT id,state FROM billing_disputes WHERE provider_dispute_id=$1 AND payment_intent_id=$2",
      [ref,item.intent.id])).rows;
    assert.equal(rows.length,1);
    assert.equal(rows[0].state,"won");
    const path=`/staff/billing/disputes/${rows[0].id}/resolve`;
    const body={decision:"release_freeze",reason:"Verify just this original merchant dispute"};
    await noMfaSuperAdmin.client.fetch(path,body,"POST",403);
    await financeStaff.client.fetch(path,body);
  };
  const check=async(expected:string[])=>{
    const rows=(await pool.query(`SELECT t.id,t.state,count(*) FILTER(WHERE pe.processed_at IS NULL)::int AS pending
      FROM tickets t JOIN audit_events a ON a.after->>'ticket_id'=t.id::text AND a.action='stripe_adjustment_conflict'
      JOIN payment_events pe ON pe.id=a.entity_id
      WHERE t.id=ANY($1::uuid[]) GROUP BY t.id ORDER BY min(a.id)`,[cases.map(c=>c.id)])).rows;
    assert.deepEqual(rows,expected.map((state,i)=>({id:cases[i].id,state,pending:state==="open"?2:0})));
    const state=expected.includes("open")?"disputed":"paid";
    assert.deepEqual((await pool.query(`SELECT s.state AS statement,o.state AS obligation FROM billing_statements s
      JOIN receivable_obligations o ON o.applied_payment_intent_id=s.applied_payment_intent_id
      WHERE o.id=$1 AND s.id=$2 AND s.applied_payment_intent_id=$3`,[item.obligation,item.statement.id,item.intent.id])).rows,
      [{statement:state,obligation:state}]);
  };
  return {item,cases,fact,release,check};
}

test("T58-47: resolving one verified dispute cannot release another on the same receipt",async()=>{
  const {item,cases,fact,release,check}=await holdSiblingDisputes(2);
  await check(["open","open"]);
  try {
    for(const c of cases)disputeSnapshots.set(c.ref,fact(c.ref,"won"));
    const {body}=await financeStaff.client.fetch("/staff/finance/stripe/reconcile",{});
    assert.equal(body.adjustments.verified_now,2);
    assert.equal(body.adjustments.awaiting_release,2);
    assert.equal(body.ok,false);
    for(const state of ["won","lost","resolved_by_staff"]) {
      const denied=await financeStaff.client.fetch(`/staff/billing/intents/${item.intent.id}/disputes`,
        {provider_dispute_id:cases[1].ref,state,amount_cents:528},"POST",409);
      assert.equal(denied.body.error.code,"DISPUTE_STILL_OPEN");
    }
    await release(cases[0].ref);
    await check(["resolved","open"]);
    const blocked=await supportStaff.client.fetch(`/staff/billing/intents/${item.intent.id}/refunds`,
      {amount_cents:31,reason:"Another dispute still holds this receipt"},"POST",409);
    assert.equal(blocked.body.error.code,"REFUND_NOT_ALLOWED");
    await release(cases[1].ref);
    await check(["resolved","resolved"]);
  } finally {for(const c of cases)disputeSnapshots.delete(c.ref);}
});

test("T58-49: current merchant review stays held and is rechecked after a live finance proof",async()=>{
  const {cases,fact,release,check}=await holdSiblingDisputes(1);
  const {ref,id}=cases[0];
  const path="/staff/finance/stripe/reconcile", key=randomUUID();
  const retry=()=>financeStaff.client.fetchRaw(path,{},"POST",key);
  try {
    disputeSnapshots.set(ref,fact(ref,"under_review"));
    duringDisputeLookup=async dispute=>{
      assert.equal(dispute,ref);
      // A provider lookup must not keep an auth-row lock. Expire this
      // synthetic session while the mock still controls the response.
      await transaction(async db=>{
        await db.query("SET LOCAL lock_timeout='1s'");
        await db.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE user_id=$1",[financeStaff.userId]);
      });
    };
    try {
      const expired=await retry();
      assert.equal(expired.status,403);
      assert.equal(expired.body.error.code,"STAFF_REAUTH_REQUIRED");
      assert.equal((await pool.query("SELECT 1 FROM idempotency_keys WHERE scope=$1 AND key=$2",
        [financeStaff.userId+":"+path,key])).rowCount,0);
      assert.equal((await pool.query("SELECT 1 FROM billing_disputes WHERE provider_dispute_id=$1",[ref])).rowCount,0);
    } finally {
      duringDisputeLookup=undefined;
      await pool.query("UPDATE sessions SET mfa_at=now() WHERE user_id=$1",[financeStaff.userId]);
    }
    const open=await retry();
    assert.equal(open.status,200);
    assert.equal(open.body.ok,false);
    assert.equal(open.body.adjustments.checked_now,1);
    assert.equal(open.body.adjustments.verified_now,0);
    assert.equal(open.body.adjustments.unverified,1);
    assert.equal(open.body.adjustments.awaiting_release,0);
    const row=(await pool.query("SELECT id,state FROM billing_disputes WHERE provider_dispute_id=$1",[ref])).rows[0];
    assert.equal(row.state,"under_review");
    const denied=await financeStaff.client.fetch(`/staff/billing/disputes/${row.id}/resolve`,
      {decision:"release_freeze",reason:"Original merchant is still reviewing"},"POST",409);
    assert.equal(denied.body.error.code,"DISPUTE_STILL_OPEN");
    await check(["open"]);
    const probe=(await pool.query(`SELECT after->>'result' AS result,(after->>'backoff_seconds')::int AS delay,
        greatest(0,ceil(extract(epoch FROM ((after->>'retry_at')::timestamptz-clock_timestamp()))*1000))::int AS wait_ms
      FROM audit_events WHERE action='stripe_dispute_probe' AND entity_id=$1 ORDER BY id DESC LIMIT 1`,[id])).rows[0];
    assert.equal(probe.result,"provider_pending");
    assert(probe.delay>0 && probe.wait_ms<=3000);
    // Observe the real retry deadline; never modify the audit trail.
    await new Promise(resolve=>setTimeout(resolve,probe.wait_ms+25));
    disputeSnapshots.set(ref,fact(ref,"won"));
    const closed=(await financeStaff.client.fetch(path,{})).body;
    assert.equal(closed.adjustments.unverified,0);
    assert.equal(closed.adjustments.verified_now,1);
    assert.equal(closed.adjustments.awaiting_release,1);
    await check(["open"]);
    await release(ref);
    await check(["resolved"]);
  } finally {disputeSnapshots.delete(ref);}
});

test("T58-48: five unavailable original disputes cannot starve a sixth or free its siblings",async()=>{
  const {cases,fact,release,check}=await holdSiblingDisputes(6);
  const ready=cases[5];
  try {
    for(const c of cases.slice(0,5))unavailableDisputes.add(c.ref);
    disputeSnapshots.set(ready.ref,fact(ready.ref,"won"));
    const lookup=async()=>(await financeStaff.client.fetch("/staff/finance/stripe/reconcile",{})).body;
    const first=await lookup();
    assert.equal(first.ok,false);
    assert.equal(first.adjustments.checked_now,5);
    assert.equal(first.adjustments.unverified,6);
    assert.equal(first.adjustments.verified_now,0);
    const second=await lookup();
    assert.equal(second.ok,false);
    assert.equal(second.adjustments.checked_now,1);
    assert.equal(second.adjustments.unverified,5);
    assert.equal(second.adjustments.verified_now,1);
    assert.equal(second.adjustments.awaiting_release,1);
    assert.equal((await pool.query(`SELECT count(DISTINCT entity_id)::int AS attempted FROM audit_events
      WHERE action='stripe_dispute_probe' AND entity_type='tickets' AND entity_id=ANY($1::uuid[])
        AND after->>'attempt'='1' AND after->>'result'='transport' AND (after->>'backoff_seconds')::int>0
        AND (after->>'retry_at')::timestamptz>at`,[cases.slice(0,5).map(c=>c.id)])).rows[0].attempted,5);
    await release(ready.ref);
    await check(["open","open","open","open","open","resolved"]);
  } finally {
    disputeSnapshots.delete(ready.ref);
    for(const c of cases)unavailableDisputes.delete(c.ref);
  }
});

test("T58-50: settle B before taking any A dispute lock; a busy A receipt stays reviewable",async()=>{
  const {item,cases,fact,check}=await holdSiblingDisputes(1);
  const c=cases[0];
  const other=await openBillingCheckout(529,undefined,custB);
  assert.notEqual(custA.orgId,custB.orgId);
  const blocker=await pool.connect(), busy=await pool.connect();
  const reconcile=()=>financeStaff.client.fetchRaw("/staff/finance/stripe/reconcile",{});
  let pending:ReturnType<typeof reconcile>|undefined, released=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    providerEvents.set(KEY_B,[providerPaymentEvent(other.session.id)]);
    disputeSnapshots.set(c.ref,fact(c.ref,"won"));
    // One-way barrier. Pause B settlement; the observers only try A's
    // keys without waiting. No second settlement or lock cycle is needed.
    await blocker.query("BEGIN");
    await busy.query("BEGIN");
    const pid=(await blocker.query("SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(hashtextextended($1,0))",
      ["org:"+custB.orgId])).rows[0].pid;
    pending=reconcile();
    let waiting=false;
    for(let i=0;i<200 && !waiting;i++) {
      waiting=!!(await blocker.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[pid])).rowCount;
      if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert(waiting,"B settlement must reach its organization lock");
    const take="SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available";
    assert.equal((await blocker.query(take,["org:"+custA.orgId])).rows[0].available,true);
    assert.equal((await busy.query(take,["stripe-receipt:"+item.session.payment_intent])).rows[0].available,true);
    await blocker.query("COMMIT");
    released=true;
    // A's PI remains busy until reconciliation returns. Never wait for it
    // or treat an unavailable review as evidence that B's payment failed.
    const result=await Promise.race([pending,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),4000);})]);
    assert(result,"A busy dispute must not block B's confirmed receipt");
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.reconciled,1);
    assert.equal(result.body.ok,false);
    assert(result.body.adjustments.unverified>=1);
    assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE entity_id=$1 AND action='stripe_dispute_probe'
      AND after->>'result'='busy' AND (after->>'retry_at')::timestamptz>at`,[c.id])).rowCount,1);
    assert.equal((await pool.query("SELECT 1 FROM billing_disputes WHERE provider_dispute_id=$1",[c.ref])).rowCount,0);
    await check(["open"]);
    assert.deepEqual((await pool.query(`SELECT o.state,a.allocated_cents FROM receivable_obligations o
      JOIN billing_payment_allocations a ON a.obligation_id=o.id AND a.payment_intent_id=o.applied_payment_intent_id
      WHERE o.id=$1 AND a.payment_intent_id=$2 AND o.org_id=$3`,[other.obligation,other.intent.id,custB.orgId])).rows,
      [{state:"paid",allocated_cents:529}]);
  } finally {
    if(timer)clearTimeout(timer);
    if(!released)await blocker.query("ROLLBACK");
    await busy.query("ROLLBACK");
    blocker.release();
    busy.release();
    providerEvents.delete(KEY_B);
    disputeSnapshots.delete(c.ref);
    if(pending)await pending;
  }
});

test("T58-12: only proven non-submission resumes under MFA with original merchant and exact remote balance", async () => {
  const read = async () => (await superAdmin.client.fetch("/staff/billing/refunds")).body.refunds as any[];
  const row = (await read()).find(r => r.payment_intent_id === stripeIntentId && r.manual_followup_required);
  assert(row?.can_retry_original, "Original merchant's absence must leave a traceable non-submission");
  const request = { revision: row.revision, decision: "retry_original", reason: "Merchant A key restored; verify original balance" };
  const path = `/staff/billing/refunds/${row.id}/decision`;
  const jobs = async () => (await pool.query(
    "SELECT 1 FROM outbox_events WHERE type='billing.refund_execute' AND payload->>'billing_refund_id'=$1", [row.id])).rowCount;
  await noMfaSuperAdmin.client.fetch(path, request, "POST", 403);
  await supportStaff.client.fetch(path, request, "POST", 403);
  const missing = await superAdmin.client.fetch(path, request, "POST", 409);
  assert.equal(missing.body.error.code, "ORIGINAL_MERCHANT_UNAVAILABLE");
  assert.equal(await jobs(), 1);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`,
    { secret_name: "secret_key", secret_value: KEY_A });
  stripeCallLog.length = 0;
  additionalProviderRefundCents = 1;
  const mismatch = await superAdmin.client.fetch(path, request, "POST", 409);
  assert.equal(mismatch.body.error.code, "REFUND_NOT_ALLOWED");
  assert.equal(await jobs(), 1);
  additionalProviderRefundCents = 0;
  const attempts = await Promise.all([superAdmin.client.fetchRaw(path, request), superAdmin.client.fetchRaw(path, request)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200,409]);
  assert.equal(await jobs(), 2);
  await drainBillingWorkers();
  const settled = (await read()).find(r => r.id === row.id);
  assert.equal(settled.state, "succeeded");
  assert.equal(settled.approved_by, row.approved_by);
  assert.equal(settled.manual_followup_required, false);
  assert.equal(settled.can_retry_original, false);
  await superAdmin.client.fetch(path, { ...request, revision: settled.revision }, "POST", 409);
  const refundCalls = stripeCallLog.filter(c => c.op === "refunds.create" && c.metadata?.billing_refund_id === row.id);
  assert.deepEqual(refundCalls.map(c => c.apiKey), [KEY_A]);
  assert.deepEqual(issuedRefunds.get(settled.provider_ref), { key: KEY_A, pi: stripePiId, amount: 50 });
  assert.equal((await pool.query(`SELECT 1 FROM tickets t JOIN ticket_lifecycle_history h ON h.ticket_id=t.id
    WHERE t.details->>'billing_refund_id'=$1 AND t.state='resolved' AND h.event_type='confirmed_by_original_merchant'`,
    [row.id])).rowCount, 1);
});

test("T58-13: ambiguous Stripe refund is held until provider confirmation; no reissue after timeout", async () => {
  const item = await openBillingCheckout(268);
  const t = Math.floor(Date.now()/1000);
  assert.equal((await sendBillingCash(item, t)).status, 200);
  const { refund } = (await supportStaff.client.fetch(`/staff/billing/intents/${item.intent.id}/refunds`,
    { amount_cents: 68, reason: "Customer approved partial service adjustment" }, "POST", 201)).body;
  const path = `/staff/billing/refunds/${refund.id}/decision`;
  await superAdmin.client.fetch(path, { revision: refund.revision, decision: "approve", reason: "Verified adjustment" });
  timeoutAfterAcceptance = refund.id;
  await assert.rejects(drainBillingWorkers(), /Isolated timeout after acceptance/);
  timeoutAfterAcceptance = undefined;
  const read = async () => (await financeStaff.client.fetch("/staff/billing/refunds")).body.refunds.find((r: any) => r.id === refund.id);
  const unknown = await read();
  assert.equal(unknown.awaiting_provider_reconciliation, true);
  assert.equal(unknown.can_retry_original, false);
  await superAdmin.client.fetch(path, { revision: unknown.revision, decision: "retry_original", reason: "Reject unconfirmed retry" }, "POST", 409);
  await drainBillingWorkers();
  const calls = () => stripeCallLog.filter(c => c.op === "refunds.create" && c.metadata?.billing_refund_id === refund.id);
  assert.equal(calls().length, 1);
  const confirmed = {
    id: "evt_w58_late_refund_" + randomUUID(), type: "refund.updated", account: ACCT_B, livemode: false, created: t,
    data: { object: { id: calls()[0]!.ref, metadata: calls()[0]!.metadata, payment_intent: item.session.payment_intent,
      status: "succeeded", amount: 68, currency: "usd" } },
  };
  assert.equal((await sendSignedWebhook(confirmed, WHSEC_B)).status, 200);
  assert.equal((await sendSignedWebhook(confirmed, WHSEC_B)).status, 200);
  const result = await read();
  assert.equal(result.state, "succeeded");
  assert.equal(result.provider_ref, calls()[0]!.ref);
  assert.equal(result.awaiting_provider_reconciliation, false);
  await drainBillingWorkers();
  assert.equal(calls().length, 1);
  assert.equal((await pool.query("SELECT refunded_cents FROM receivable_obligations WHERE id=$1", [item.obligation])).rows[0].refunded_cents, 68);
});

test("T58-14: pending receipts rotate through bounded finance checks instead of starving older sessions", async () => {
  const batch: Awaited<ReturnType<typeof openBillingCheckout>>[] = [];
  for (let i=0; i<51; i++) batch.push(await openBillingCheckout(450 + i));
  const lookup = () => financeStaff.client.fetch("/staff/finance/stripe/reconcile", {});
  const untouched = await lookup();
  assert.equal(untouched.body.checked, 50);
  assert.equal(untouched.body.still_pending, 51);
  const last = (await pool.query(`SELECT after->>'secondary_cursor' AS cursor FROM audit_events
    WHERE action='stripe_active_reconcile' ORDER BY at DESC,id DESC LIMIT 1`)).rows[0].cursor;
  const ordered = batch.sort((x,y) => x.intent.id.localeCompare(y.intent.id));
  const skipped = ordered[(ordered.findIndex(i => "1:" + i.intent.id === last) + 1) % batch.length]!;
  const s = skipped.session;
  providerEvents.set(KEY_B, [{
    id: "evt_paged_" + randomUUID(), type: "checkout.session.completed", account: ACCT_B, livemode: false,
    created: Math.floor(Date.now()/1000), data: { object: { id: s.id, amount_total: s.amount_total, currency: s.currency,
      payment_intent: s.payment_intent, payment_status: "paid", livemode: false, metadata: s.metadata } },
  }]);
  const next = await lookup();
  assert.equal(next.body.checked, 50);
  assert.equal(next.body.reconciled, 1);
  assert.equal(next.body.still_pending, 50);
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",
    [skipped.intent.id])).rowCount, 1);
  providerEvents.clear();
});

function providerPaymentEvent(sessionId: string) {
  const s = mockSessions.get(sessionId)!;
  return {
    id:"evt_secondary_" + randomUUID(), type:"checkout.session.completed", account: ACCT_B,
    created: Math.floor(Date.now()/1000), livemode:false, data:{object:{
      id: s.id, livemode:false, amount_total:s.amount_total, currency:s.currency,
      metadata:s.metadata, expires_at:s.expires_at, client_reference_id:s.client_reference_id,
      payment_intent:s.payment_intent, payment_status:"paid",
    }},
  };
}

function mockDiscrepancy(item:Awaited<ReturnType<typeof openBillingCheckout>>, receivedMinor:number,
  currency:"usd"|"cny"|"jpy"="usd") {
  // No credential/network: both signed-event and original-merchant lookup paths
  // use the registered, isolated Stripe client. Three different numbers on purpose.
  Object.assign(item.session,{amount_total:item.session.amount_total+13,currency,status:"complete",payment_status:"paid"});
  const event=providerPaymentEvent(item.session.id);
  discrepancyProofs.set(item.session.payment_intent,{received:receivedMinor,currency,created:event.created,captured:true});
  return event;
}

const requestStripe = {provider:"stripe"};
async function statementIntents(statementId:string) {
  return (await pool.query(`SELECT id,provider_data,provider_ref,merchant_instance_id,legal_entity_id,state,
    amount_cents,checkout_expires_at,confirmed_by_server,reconciliation_reason
    FROM billing_payment_intents WHERE statement_id=$1`,[statementId])).rows;
}

test("T58-15: accepted but lost response, retry after a customer double click uses one original merchant reservation",async()=>{
  const {statement,checkoutPath} = await prepareBillingCheckout(954);
  const key=randomUUID();
  const originalCount=mockSessions.size;
  let observed=false;
  afterAcceptedCheckout=async(id)=>{
    const s=mockSessions.get(id)!;
    const [row]=await statementIntents(statement.id); // Independent connection; preparation must already be committed.
    assert(row && row.provider_data.checkout_request_enc && row.provider_data.checkout_submitted_at);
    assert.equal(row.id,s.metadata.billing_intent_id);
    assert.equal(row.merchant_instance_id,merchantBId);
    assert.equal(row.legal_entity_id,leBId);
    assert.equal(row.amount_cents,954);
    assert.equal(row.checkout_expires_at.getTime(),s.expires_at!*1000);
    assert.equal(row.provider_ref,null);
    assert.equal(s.key,KEY_B);
    observed=true;
    throw Object.assign(new Error("Synthetic acceptance timeout"),{type:"StripeConnectionError"});
  };
  const failed=await custA.client.fetchRaw(checkoutPath,requestStripe,"POST",key);
  assert(observed);
  assert.equal(failed.status,503,JSON.stringify(failed.body));
  assert.equal(failed.body.error.code,"CHECKOUT_UNAVAILABLE");
  const [pending]=await statementIntents(statement.id);
  const tickets=async()=> (await pool.query("SELECT state FROM tickets WHERE details->>'payment_intent_id'=$1 AND details->>'reason'='checkout_creation_unknown'",[pending.id])).rows;
  assert.deepEqual(await tickets(),[{state:"open"}]);
  assert((await financeStaff.client.fetch("/staff/billing/refunds")).body.pending.some((p:any)=>
    p.statement_no===statement.statement_no && p.reason==="checkout_creation_unknown"));
  await custB.client.fetch(checkoutPath,requestStripe,"POST",404);
  const recovered=await custA.client.fetchRaw(checkoutPath,requestStripe,"POST",key);
  assert.equal(recovered.status,200,JSON.stringify(recovered.body));
  assert.equal(recovered.body.intent.id,pending.id);
  assert.equal(recovered.body.checkout_url,mockSessions.get(recovered.body.intent.provider_ref)!.url);
  const repeat=await custA.client.fetch(checkoutPath,requestStripe);
  assert.deepEqual(repeat.body,recovered.body);
  assert.doesNotMatch(JSON.stringify(repeat.body),/provider_data|idempotency_key|checkout_(?:request_enc|link_id|submitted_at|lease_until)/);
  assert.equal(mockSessions.size,originalCount+1);
  assert.deepEqual(await tickets(),[{state:"resolved"}]);
  const rows=await statementIntents(statement.id);
  assert.equal(rows.length,1);
  assert(!rows[0].provider_data.checkout_request_enc && !rows[0].provider_data.checkout_lease_until);
  const event=providerPaymentEvent(rows[0].provider_ref);
  assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,200);
  const stale=await custA.client.fetchRaw(checkoutPath,requestStripe,"POST",key);
  assert.equal(stale.status,409);
  assert(!stale.body.checkout_url);
  assert.equal(mockSessions.size,originalCount+1);
});

test("T58-16: concurrent checkout and finance cancellation between submission and response preserve the late session without redirect", async()=>{
  const first=await prepareBillingCheckout(965);
  const before=mockSessions.size;
  let heldSession="";
  afterAcceptedCheckout=async(id)=>{
    const another=await custA.client.fetchRaw(first.checkoutPath,requestStripe);
    assert.equal(another.status,409);
    assert.equal(another.body.error.code,"CONCURRENT_DOUBLE_PAYMENT_DETECTED");
    await financeStaff.client.fetch(`/staff/billing/statements/${first.statement.id}/cancel`,{
      reason:"Customer changed shipment while checkout was being created",
    });
    heldSession=id;
  };
  const response=await custA.client.fetchRaw(first.checkoutPath,requestStripe);
  assert(heldSession);
  assert.equal(response.status,409);
  assert(!response.body.checkout_url);
  const [old]=await statementIntents(first.statement.id);
  assert.equal(old.state,"canceled");
  assert.equal(old.provider_ref,heldSession);
  assert(!old.provider_data.checkout_url);
  assert.equal(mockSessions.size,before+1);
  assert.equal((await pool.query("SELECT 1 FROM outbox_events WHERE type='payment.checkout_expire' AND payload->>'billing_intent_id'=$1",[old.id])).rowCount,1);
  await drainBillingWorkers();
  assert.equal(mockSessions.get(heldSession)?.status,"expired");
  const replacement=await openBillingCheckout(965,first.obligation);
  assert.equal((await sendSignedWebhook(providerPaymentEvent(heldSession),WHSEC_B)).status,200);
  assert.equal((await sendBillingCash(replacement,Math.floor(Date.now()/1000))).status,200);
  assert((await statementIntents(first.statement.id))[0].reconciliation_reason);
  const allocations=await pool.query(`SELECT payment_intent_id FROM billing_payment_allocations
    WHERE payment_intent_id=ANY($1::uuid[])`,[[old.id,replacement.intent.id]]);
  assert.deepEqual(allocations.rows,[{payment_intent_id:replacement.intent.id}]);
});

test("T58-17: a signed early receipt binds only the exact frozen merchant session and allocates once",async()=>{
  const bill=await prepareBillingCheckout(977);
  let observed=false;
  afterAcceptedCheckout=async(id)=>{
    const event=providerPaymentEvent(id);
    const wrong=structuredClone(event);
    wrong.id="evt_mismatch_"+randomUUID();
    wrong.data.object.client_reference_id=randomUUID();
    assert.equal((await sendSignedWebhook(wrong,WHSEC_B)).status,409);
    assert.equal((await statementIntents(bill.statement.id))[0].provider_ref,null);
    assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,200);
    assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,200);
    observed=true;
  };
  const response=await custA.client.fetchRaw(bill.checkoutPath,requestStripe);
  assert(observed);
  assert.equal(response.status,409);
  assert(!response.body.checkout_url);
  const [row]=await statementIntents(bill.statement.id);
  assert.equal(row.state,"succeeded");
  assert.equal(row.confirmed_by_server,true);
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[row.id])).rowCount,1);
});

test("T58-18: an unknown creation past Stripe deadline blocks both same-bill and revised attempts; original merchant can reconcile",async()=>{
  const bill=await prepareBillingCheckout(988,undefined,72);
  const before=mockSessions.size;
  let lost="";
  afterAcceptedCheckout=async(id)=>{lost=id;throw new Error("Synthetic missing response")};
  await custA.client.fetch(bill.checkoutPath,requestStripe,"POST",503);
  assert(lost);
  const [attempt]=await statementIntents(bill.statement.id);
  const event=providerPaymentEvent(lost);
  const originalDateNow=Date.now;
  try {
    // Advance the application clock past a 24h checkout, not the 72h bill. No ledger edits.
    Date.now=()=>attempt.checkout_expires_at.getTime()+1000;
    const stale=await custA.client.fetchRaw(bill.checkoutPath,requestStripe);
    assert.equal(stale.status,409,JSON.stringify(stale.body));
    assert.equal(stale.body.error.code,"CHECKOUT_UNAVAILABLE");
  } finally { Date.now=originalDateNow; }
  await financeStaff.client.fetch(`/staff/billing/statements/${bill.statement.id}/cancel`,{
    reason:"Replace bill while the original merchant still needs confirmation",
  });
  const replacement=await prepareBillingCheckout(988,bill.obligation);
  const hold=await custA.client.fetch(replacement.checkoutPath,requestStripe,"POST",409);
  assert.equal(hold.body.error.code,"CHECKOUT_UNAVAILABLE");
  assert.equal(mockSessions.size,before+1);
  assert.equal((await statementIntents(replacement.statement.id)).length,0);
  const reconcile=async()=>financeStaff.client.fetch("/staff/finance/stripe/reconcile",{});
  providerEvents.set(KEY_B,[{...event,account:ACCT_A}]);
  assert.equal((await reconcile()).body.reconciled,0);
  assert.equal((await statementIntents(bill.statement.id))[0].provider_ref,null);
  providerEvents.set(KEY_B,[event]);
  for (let k=0;k<3 && !(await statementIntents(bill.statement.id))[0].confirmed_by_server;k++) await reconcile();
  providerEvents.clear();
  const [late]=await statementIntents(bill.statement.id);
  assert.equal(late.provider_ref,lost);
  assert(late.confirmed_by_server && late.reconciliation_reason);
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[late.id])).rowCount,0);
  assert.equal(mockSessions.size,before+1);
});

const reconcilePath="/staff/finance/stripe/reconcile";
async function lostResponse(amount:number) {
  const bill=await prepareBillingCheckout(amount,undefined,72);
  let sessionId="";
  afterAcceptedCheckout=async(id)=>{sessionId=id;throw new Error("Synthetic lost response")};
  await custA.client.fetch(bill.checkoutPath,requestStripe,"POST",503);
  assert(sessionId);
  const [attempt]=await statementIntents(bill.statement.id);
  assert.equal(attempt.provider_ref,null);
  const paid=providerPaymentEvent(sessionId);
  const expired={...paid,id:"evt_cancel_"+randomUUID(),type:"checkout.session.expired",data:{object:{
    ...paid.data.object,status:"expired",payment_status:"unpaid",payment_intent:null,
  }}};
  return {bill,attempt,sessionId,paid,expired};
}

test("T58-19: merchant-confirmed unpaid expiry after a lost response frees a replacement, never books a receipt",async()=>{
  const {bill,attempt,sessionId,expired}=await lostResponse(997);
  await financeStaff.client.fetch(`/staff/billing/statements/${bill.statement.id}/cancel`,{
    reason:"Reissue the unchanged obligation after original checkout confirmation",
  });
  const replacement=await prepareBillingCheckout(997,bill.obligation);
  const before=mockSessions.size;
  const old=async()=> (await statementIntents(bill.statement.id))[0];
  const check=()=>financeStaff.client.fetch(reconcilePath,{});
  const s=expired.data.object;
  try {
    // No event, the wrong account, a conflicting line, and an unpaid but
    // still open/processing session are NOT proof that a new attempt is safe.
    for(const events of [[],[{...expired,account:ACCT_A}],
      [{...expired,data:{object:{...s,amount_total:998}}}],
      [{...expired,data:{object:{...s,status:"open"}}}],
      [{...expired,data:{object:{...s,metadata:{...s.metadata,legal_entity_id:leAId}}}}],
      [{...expired,data:{object:{...s,expires_at:s.expires_at!+1}}}],
      [{...expired,data:{object:{...s,payment_status:"paid"}}}],
      [expired,{...expired,id:"evt_conflict_"+randomUUID(),data:{object:{...s,id:"cs_test_conflicting"}}}],
      [{...expired,type:"checkout.session.completed",data:{object:{...s,status:"complete"}}}],
    ]) {
      providerEvents.set(KEY_B,events);
      await check();
      assert.equal((await old()).provider_ref,null);
    }
    await custA.client.fetch(replacement.checkoutPath,requestStripe,"POST",409);
    providerEvents.set(KEY_B,[expired]);
    const results=[];
    for (let n=0;n<3 && !(await old()).provider_ref;n++) {
      results.push(...(await Promise.all([check(),check()])).map(r=>r.body));
    }
    const confirmed=await old();
    assert.equal(confirmed.provider_ref,sessionId);
    assert.equal(confirmed.state,"canceled");
    assert.equal(confirmed.confirmed_by_server,false);
    assert.equal(results.reduce((sum,r)=>sum+r.reconciled,0),0);
    assert.equal(results.reduce((sum,r)=>sum+r.confirmed_unpaid,0),1);
    assert.equal((await check()).body.confirmed_unpaid,0);
    assert.equal(mockSessions.size,before);
    assert.equal((await pool.query("select 1 from payment_events where event_id=$1",[expired.id])).rowCount,0);
    assert.equal((await pool.query("select 1 from billing_payment_allocations where payment_intent_id=$1",[attempt.id])).rowCount,0);
    assert.equal((await pool.query(`select 1 from audit_events where entity_id=$1 and action='secondary_unpaid_confirmed'
      and after->>'event_id'=$2`,[attempt.id,expired.id])).rowCount,1);
    assert.equal((await pool.query(`select state from tickets where details->>'reason'='checkout_creation_unknown'
      and details->>'payment_intent_id'=$1`,[attempt.id])).rows[0].state,"resolved");
    await custA.client.fetch(replacement.checkoutPath,requestStripe);
    assert.equal(mockSessions.size,before+1);
    assert.equal((await sendSignedWebhook(expired,WHSEC_B)).status,200);
    assert.equal((await old()).confirmed_by_server,false);
  } finally { providerEvents.clear(); }
});

test("T58-20: paid evidence outranks terminal notifications; an async failure alone is not a receipt",async()=>{
  const a=await lostResponse(999), b=await lostResponse(1001);
  const failed={...b.paid,id:"evt_failed_"+randomUUID(),type:"checkout.session.async_payment_failed",
    data:{object:{...b.paid.data.object,status:"complete",payment_status:"unpaid"}}};
  providerEvents.set(KEY_B,[a.expired,a.paid,failed]);
  try {
    let paid=0,unpaid=0;
    for(let i=0;i<3;i++){
      const r=(await financeStaff.client.fetch(reconcilePath,{})).body;
      paid+=r.reconciled;
      unpaid+=r.confirmed_unpaid;
    }
    const [winner]=await statementIntents(a.bill.statement.id);
    const [rejected]=await statementIntents(b.bill.statement.id);
    assert.equal(winner.confirmed_by_server,true);
    assert.equal(rejected.state,"failed");
    assert.equal(rejected.confirmed_by_server,false);
    assert.equal(paid,1);
    assert.equal(unpaid,1);
    assert.deepEqual((await pool.query(`select payment_intent_id from billing_payment_allocations
      where payment_intent_id=any($1::uuid[])`,[[a.attempt.id,b.attempt.id]])).rows,[{payment_intent_id:a.attempt.id}]);
    await custA.client.fetch(b.bill.checkoutPath,requestStripe);
    assert.equal((await statementIntents(b.bill.statement.id)).length,2);
  } finally {providerEvents.clear();}
});

test("T58-21: an idempotent finance reconciliation replay still needs current staff MFA",async()=>{
  const key=randomUUID();
  const replay=()=>financeStaff.client.fetchRaw(reconcilePath,{},"POST",key);
  const result=await replay();
  assert.equal(result.status,200);
  const countBefore=stripeCallLog.length;
  const aged=await pool.query("update sessions set mfa_at=now()-interval '16 minutes' where user_id=$1",[financeStaff.userId]);
  assert.equal(aged.rowCount,1);
  try {
    const stale=await replay();
    assert.equal(stale.status,403);
    assert.equal(stale.body.error.code,"STAFF_REAUTH_REQUIRED");
  } finally {
    await pool.query("update sessions set mfa_at=now() where user_id=$1",[financeStaff.userId]);
  }
  const holder=await pool.connect();
  let pending:ReturnType<typeof replay>|undefined, committed=false;
  try {
    await holder.query("BEGIN");
    const pid=(await holder.query("SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(hashtextextended($1,0))",
      [financeStaff.userId+":"+reconcilePath+":"+key])).rows[0].pid;
    pending=replay();
    let blocked=false;
    for(let i=0;i<150 && !blocked;i++) {
      blocked=!!(await holder.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[pid])).rowCount;
      if(!blocked)await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert(blocked,"Replay must serialize with the original reconciliation receipt");
    await holder.query("SET LOCAL lock_timeout='1s'");
    await holder.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE user_id=$1",[financeStaff.userId]);
    await holder.query("COMMIT");
    committed=true;
  } finally {
    if(!committed)await holder.query("ROLLBACK");
    holder.release();
  }
  try {
    const timedOut=await pending;
    assert.equal(timedOut.status,403);
    assert.equal(timedOut.body.error.code,"STAFF_REAUTH_REQUIRED");
  } finally {
    await pool.query("UPDATE sessions SET mfa_at=now() WHERE user_id=$1",[financeStaff.userId]);
  }
  assert.deepEqual(await replay(),result);
  assert.equal(stripeCallLog.length,countBefore);
});

test("T58-22: only complete original-merchant event streams can clear unpaid; exact receipts survive partial reads",async()=>{
  const hold=await lostResponse(1022);
  const paid=await lostResponse(1023);
  const read=async()=> (await statementIntents(hold.bill.statement.id))[0];
  const check=async()=> (await financeStaff.client.fetch(reconcilePath,{})).body;
  const filler=(terminal:boolean,index:number)=>({
    ...(terminal?hold.expired:hold.paid),id:"evt_filler_"+index,
    data:{object:{...hold.paid.data.object,id:"cs_test_unrelated_"+index,metadata:{}}},
  });
  const before=mockSessions.size;
  try {
    // The fourth page is deliberately beyond the bounded 3x100 scan. A full
    // positive read of a different attempt is still independently actionable.
    let receipts=0;
    for (const fault of ["paid-cap","terminal-cap","no-cursor","repeated-cursor","missing-end","read-error"]) {
      const calls:string[]=[];
      merchantEventPage=({types,starting_after})=>{
        const terminal=Boolean(types?.includes("checkout.session.expired"));
        calls.push((terminal?"negative:":"positive:")+(starting_after??"start"));
        if(fault==="paid-cap"?!terminal:fault==="terminal-cap"&&terminal) {
          const page=starting_after?Number(starting_after.slice("evt_filler_".length))+1:0;
          if (page>=300) return {data:[terminal?{...hold.expired,id:"evt_conflict",data:{object:{
            ...hold.expired.data.object,id:"cs_test_other",
          }}}:hold.paid],has_more:false};
          const data:Record<string,unknown>[]=Array.from({length:100},(_,i)=>filler(terminal,page+i));
          if(!page)data[0]=terminal?hold.expired:paid.paid;
          return {data,has_more:true};
        }
        if(!terminal)return {data:[],has_more:false};
        if(fault==="no-cursor")return {data:[hold.expired,{...filler(true,0),id:""}],has_more:true};
        if(fault==="repeated-cursor")return {data:[hold.expired],has_more:!starting_after};
        if(fault==="missing-end")return {data:[hold.expired]};
        if(fault==="read-error") {
          if(starting_after)throw new Error("Synthetic incomplete merchant event stream");
          return {data:[hold.expired],has_more:true};
        }
        return {data:[hold.expired],has_more:false};
      };
      // The previous rotation test deliberately left >50 open attempts.
      for(let run=0;run<2;run++) {
        const result=await check();
        receipts+=result.reconciled;
        assert.equal(result.confirmed_unpaid,0,fault);
        assert.equal(result.ok,false,fault);
        assert(result.still_pending>0);
        assert.equal((await read()).provider_ref,null,fault);
      }
      if(fault.endsWith("-cap")) {
        const family=fault==="paid-cap"?"positive:":"negative:";
        assert.deepEqual(calls.filter(c=>c.startsWith(family)),Array(2).fill([
          family+"start",family+"evt_filler_99",family+"evt_filler_199",
        ]).flat());
      }
      if(fault==="read-error")assert(calls.includes("negative:"+hold.expired.id));
    }
    assert.equal(receipts,1);
    assert.equal((await statementIntents(paid.bill.statement.id))[0].confirmed_by_server,true);
    assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",
      [hold.attempt.id])).rowCount,0);
    assert.equal((await pool.query("SELECT 1 FROM audit_events WHERE action='secondary_unpaid_confirmed' AND entity_id=$1",
      [hold.attempt.id])).rowCount,0);
    const pages:string[]=[];
    merchantEventPage=({types,starting_after})=>{
      const terminal=Boolean(types?.includes("checkout.session.expired"));
      const first=filler(terminal,terminal?2:1);
      pages.push(starting_after??"start");
      if(!starting_after)return {data:[first],has_more:true};
      return {data:terminal?[hold.expired]:[filler(false,3)],has_more:false};
    };
    let cleared=0;
    for(let run=0;run<2 && !(await read()).provider_ref;run++)cleared+=(await check()).confirmed_unpaid;
    assert.deepEqual(pages.slice(0,4),["start","evt_filler_1","start","evt_filler_2"]);
    assert.equal(cleared,1);
    assert.equal((await read()).provider_data.checkout_unpaid_event_id,hold.expired.id);
    assert.equal(mockSessions.size,before);
  } finally {merchantEventPage=undefined;}
});

test("T58-23: canceled checkout worker cannot reopen pending after a concurrent paid or unpaid confirmation", async()=>{
  const { closeSecondaryStripeCheckout }=await import("../packages/core/unified-receivables");
  for(const paid of [false,true]){
    const {bill,attempt,sessionId,paid:receipt}=await lostResponse(paid?1041:1040);
    // Preserve the assigned creation case when the same reservation binds on retry.
    const ticket=(await pool.query(`SELECT id,revision FROM tickets WHERE details->>'payment_intent_id'=$1
      AND details->>'reason'='checkout_creation_unknown'`,[attempt.id])).rows[0];
    await superAdmin.client.fetch("/staff/tickets/"+ticket.id+"/events",{kind:"claim",revision:ticket.revision});
    const retry=await custA.client.fetch(bill.checkoutPath,requestStripe);
    assert.equal(retry.body.intent.provider_ref,sessionId);
    await financeStaff.client.fetch("/staff/billing/statements/"+bill.statement.id+"/cancel",{
      reason:"Reissue after merchant verification of the original attempt",
    });
    mockSessions.get(sessionId)!.status="complete";
    const terminal={...receipt,id:"evt_late_failed_"+randomUUID(),type:"checkout.session.async_payment_failed",
      data:{object:{...receipt.data.object,status:"complete",payment_status:"unpaid"}}};
    providerEvents.set(KEY_B,[paid?receipt:terminal]);
    let reads=0;
    duringSessionRead=async(id)=>{
      assert.equal(id,sessionId);
      reads++;
      // Interleave the real finance handler on a second connection, after
      // the worker's snapshot but before it can acquire the org/intent lock.
      let result=0;
      for(let i=0;i<2 && !result;i++){
        const r=(await financeStaff.client.fetch(reconcilePath,{})).body;
        result=paid?r.reconciled:r.confirmed_unpaid;
      }
      assert.equal(result,1);
    };
    try {
      await transaction(db=>closeSecondaryStripeCheckout(db,attempt.id));
      assert.equal(reads,1);
      duringSessionRead=async()=>{throw new Error("A confirmed attempt does not need another merchant read")};
      const current=(await statementIntents(bill.statement.id))[0];
      assert.equal(current.confirmed_by_server,paid);
      assert.equal(current.provider_data.checkout_unpaid_event_id,paid?undefined:terminal.id);
      assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'payment_intent_id'=$1
        AND details->>'reason'='completed_pending_webhook'`,[attempt.id])).rowCount,0);
      assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE entity_id=$1
        AND action='secondary_checkout_pending_webhook'`,[attempt.id])).rowCount,0);
      assert.equal((await pool.query("SELECT assignee_id FROM tickets WHERE id=$1",[ticket.id])).rows[0].assignee_id,superAdmin.userId);
      await transaction(db=>closeSecondaryStripeCheckout(db,attempt.id));
    } finally {
      duringSessionRead=undefined;
      providerEvents.clear();
    }
  }
});

test("T58-24: a packed shipment cannot open or issue a separate PayPal freight invoice; historical funds stay reconcilable", async () => {
  // All records and provider settings here belong to the disposable W58 database.
  await custA.client.fetch("/me/payment-channels");
  await pool.query("UPDATE integration_providers SET enabled=true, lifecycle_state='enabled' WHERE provider_key='paypal_manual'");
  const providerCalls = stripeCallLog.length;
  const amount = 1281;
  async function freight() {
    const batch = randomUUID(), quote = randomUUID(), charge = randomUUID();
    await pool.query(`INSERT INTO dispatch_batches(id,org_id,destination_snapshot,action,revision,state)
      VALUES ($1,$2,'{}','forward',1,'quoted')`, [batch,custA.orgId]);
    await pool.query(`INSERT INTO dispatch_quote_versions(id,batch_id,revision,snapshot,amount_cents,expires_at,accepted_at)
      VALUES ($1,$2,1,'{}',$3,now()+interval '1 hour',now())`, [quote,batch,amount]);
    await pool.query(`INSERT INTO charge_items(id,org_id,purpose,dispatch_quote_id,amount_cents,currency,snapshot)
      VALUES ($1,$2,'dispatch',$3,$4,'USD','{}')`, [charge,custA.orgId,quote,amount]);
    return { batch, quote, charge, path: `/charges/${charge}/paypal-invoice` };
  }
  const addJob = (batch: string, status: "pick_queued" | "superseded") =>
    pool.query(`INSERT INTO outbound_pick_pack_jobs(job_code,org_id,warehouse_id,dispatch_batch_id,
      exit_channel,destination_snapshot,status,created_by)
      VALUES ($1,$2,$3,$4,'to_forwarder','{}',$5,$6)`,
      [`PKJ-W58-${randomUUID().slice(0,8).toUpperCase()}`,custA.orgId,whId,batch,status,superAdmin.userId]);
  const issued = (payment: string) => `/staff/finance/paypal-invoices/${payment}`;
  const snapshot = async (charge: string) => (await pool.query(
    "SELECT * FROM payments WHERE charge_item_id=$1 ORDER BY id", [charge])).rows;
  const blocked = (response: {status: number; body: {error: {code: string}}}) => {
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, "DISPATCH_UNIFIED_BILLING_REQUIRED");
  };

  const packed = await freight();
  await addJob(packed.batch, "pick_queued");
  await custB.client.fetch(packed.path, {}, "POST", 403);
  blocked(await custA.client.fetchRaw(packed.path, {}));
  assert.deepEqual(await snapshot(packed.charge), []);

  // This exact shipment still accepts a single manual attempt via the statement.
  const obligation = (await financeStaff.client.fetch("/staff/billing/obligations", {
    org_id: custA.orgId, purpose: "domestic_freight", amount_cents: amount,
    merchant_instance_id: merchantBId, legal_entity_id: leBId,
    dispatch_batch_id: packed.batch, quote_version_id: packed.quote,
    description_en: "Packed shipment freight", description_zh: "已打包运费",
  }, "POST", 201)).body.id;
  const bill = await prepareBillingCheckout(amount, obligation);
  const checkout = { provider: "paypal_manual", payer_email: custA.email };
  const beforeQuote = await custA.client.fetch(bill.checkoutPath, checkout, "POST", 409);
  assert.equal(beforeQuote.body.error.code, "STALE_PACK_QUOTE_SUPERSEDED");
  await pool.query(`UPDATE outbound_pick_pack_jobs SET status='quoted_pending_payment',
    active_quote_version_id=$2, active_receivable_ids=ARRAY[$3]::uuid[], revision=revision+1
    WHERE dispatch_batch_id=$1`, [packed.batch,packed.quote,obligation]);
  const statementPayment = (await custA.client.fetch(bill.checkoutPath, checkout)).body.intent;
  assert.equal(statementPayment.provider, "paypal_manual");
  assert.equal((await statementIntents(bill.statement.id)).length, 1);
  assert.deepEqual(await snapshot(packed.charge), []);

  // Legacy requests made before the switch cannot be converted, even if the
  // first job has been superseded. No invoice number or issuing audit is added.
  const pending = await freight();
  const requested = (await custA.client.fetch(pending.path, {})).body;
  assert.equal(requested.manual_state, "requested");
  const pendingBefore = await snapshot(pending.charge);
  await addJob(pending.batch, "superseded");
  const issuePath = issued(requested.payment_id) + "/issue";
  const proposed = { external_invoice_no: "INV2-W58-UNISSUED" };
  await noMfaSuperAdmin.client.fetch(issuePath, proposed, "POST", 403);
  blocked(await financeStaff.client.fetchRaw(issuePath, proposed));
  assert.deepEqual(await snapshot(pending.charge), pendingBefore);
  assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE entity_id=$1
    AND action='paypal_manual_invoice_issued'`, [requested.payment_id])).rowCount, 0);

  // No job: the original request and issuance still work. Once the job exists,
  // prevent renumbering without losing the original invoice or a later receipt.
  const legacy = await freight();
  const existing = (await custA.client.fetch(legacy.path, {})).body.payment_id;
  const historyPath = issued(existing);
  const original = { external_invoice_no: "INV2-W58-LEGACY" };
  assert.equal((await financeStaff.client.fetch(historyPath + "/issue", original)).body.manual_state, "invoice_sent");
  const prior = await snapshot(legacy.charge);
  await addJob(legacy.batch, "pick_queued");
  blocked(await financeStaff.client.fetchRaw(historyPath + "/issue", proposed));
  blocked(await custA.client.fetchRaw(legacy.path, {}));
  assert.deepEqual(await snapshot(legacy.charge), prior);
  await financeStaff.client.fetch(historyPath + "/record-receipt", {
    external_transaction_id: "W58-LEGACY-RECEIPT", received_amount_cents: amount, received_at: new Date().toISOString(),
  });
  const verified = (await superAdmin.client.fetch(historyPath + "/verify", { decision: "approve" })).body;
  assert.equal(verified.applied, false);
  assert.equal(verified.reconciliation_required, true);
  assert.equal((await snapshot(legacy.charge))[0].external_invoice_no, original.external_invoice_no);
  assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'payment_id'=$1
    AND details->>'reason'='DISPATCH_UNIFIED_BILLING_REQUIRED'`, [existing])).rowCount, 1);
  assert.equal((await pool.query("SELECT state FROM dispatch_batches WHERE id=$1", [legacy.batch])).rows[0].state, "quoted");
  assert.equal(stripeCallLog.length, providerCalls);
});

async function discrepancyLegs(id:string) {
  return (await pool.query(`SELECT * FROM billing_payment_intents WHERE discrepant_checkout_id=$1`,[id])).rows;
}
async function assertStatementReview(id:string,expected:boolean) {
  const customer=(await custA.client.fetch("/me/billing/unified")).body;
  const finance=(await financeStaff.client.fetch("/staff/billing/obligations?org_id="+custA.orgId)).body;
  for (const data of [customer,finance]) {
    const st=data.statements.find((row:{id:string})=>row.id===id);
    assert.equal(st.payment_review_required,expected);
    assert.doesNotMatch(JSON.stringify(st),/stripe_amount_review|verified_nonbookable_cash|provider_data/);
  }
  const foreign=(await custB.client.fetch("/me/billing/unified")).body;
  assert(!foreign.statements.some((row:{id:string})=>row.id===id));
}

async function assertBlockedLinkIssue(id:string) {
  await assertStatementReview(id,true);
  const snapshot=async()=> (await pool.query(`SELECT s.*,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.statement_version) FROM billing_payment_links l
      WHERE l.statement_id=s.id) AS links,
    (SELECT count(*)::int FROM billing_payment_reminders m WHERE m.statement_id=s.id) AS reminders
    FROM billing_statements s WHERE s.id=$1`,[id])).rows;
  const before=await snapshot();
  const tail=`/billing/statements/${id}/payment-links`;
  const results=await Promise.all([
    custA.client.fetch("/me"+tail,{purpose:"statement_checkout"},"POST",409),
    financeStaff.client.fetch("/staff"+tail,{purpose:"statement_checkout"},"POST",409),
    financeStaff.client.fetch(`/staff/billing/statements/${id}/reminders/schedule`,
      {stages:[{stage_code:"new_attempt",delay_hours:0}]},"POST",409),
  ]);
  for(const r of results) {
    assert.equal(r.body.error.code,"CHECKOUT_UNAVAILABLE");
    assert(!r.body.payment_url);
  }
  await custB.client.fetch("/me"+tail,{purpose:"statement_checkout"},"POST",404);
  assert.deepEqual(await snapshot(),before);
}

async function signedSummary(statementId:string) {
  const issued=(await custA.client.fetch(`/me/billing/statements/${statementId}/payment-links`,
    {purpose:"statement_checkout"},"POST",201)).body;
  const token=String(issued.payment_url).split("/pay/")[1]!;
  assert.match(token,/^[A-Za-z0-9_-]{43}$/);
  const path=`/public/pay/${token}`;
  const visitor=new Client(); // no authentication or account cookies
  return {
    read:async (status:string,refunded=0)=>{
      const before=await statementIntents(statementId);
      const counts=[stripeCallLog.length,mockSessions.size,issuedRefunds.size];
      const view=(await visitor.fetch(path)).body;
      assert.equal(view.status,status);
      assert.equal(view.processing_payment,status==="payment_review");
      assert.deepEqual(view.available_providers,status==="payable"?["stripe"]:[]);
      assert.deepEqual([view.statement.currency,view.statement.refunded_cents],["USD",refunded]);
      assert.deepEqual(await statementIntents(statementId),before);
      assert.deepEqual([stripeCallLog.length,mockSessions.size,issuedRefunds.size],counts);
      const serialized=JSON.stringify(view);
      for(const hidden of [merchantBId,leBId,custA.orgId,custA.email,ACCT_B,token,statementId,"stripe-w58-b",
        "provider_data","payment_intent","evt_","cs_test_","pi_w58_","ch_pi_",'"CNY"',"stripe_amount_review"])
        assert(!serialized.includes(hidden),"Only the scoped statement summary is public");
    },
    denied:async()=>{
      const count=mockSessions.size;
      const result=await visitor.fetch(path+"/checkout",requestStripe,"POST",409);
      assert.equal(result.body.error.code,"CHECKOUT_UNAVAILABLE");
      assert(!result.body.checkout_url);assert.equal(mockSessions.size,count);
    },
  };
}

async function expectBlockedDiscrepancy(item:Awaited<ReturnType<typeof openBillingCheckout>>) {
  const before=mockSessions.size;
  const blocked=await custA.client.fetch(item.checkoutPath,requestStripe,"POST",409);
  assert.equal(blocked.body.error.code,"CHECKOUT_UNAVAILABLE");
  assert(!JSON.stringify(blocked.body).includes(item.session.url));
  assert.equal(mockSessions.size,before);
}

test("T58-25 QC-AUD-003: signed discrepancy is merchant-proved cash once, not service; exact SoD refund frees a new checkout",async()=>{
  const { importStripeSettlement }=await import("../packages/core/stripe-settlements");
  const item=await openBillingCheckout(751);
  const sameCurrencyLink=await signedSummary(item.statement.id);
  const event=mockDiscrepancy(item,711,"usd");
  const results=await Promise.all([1,2].map(()=>sendSignedWebhook(event,WHSEC_B)));
  for (const r of results) assert.equal(r.status,409,JSON.stringify(r.body));
  assert.equal((await sendSignedWebhook({...event,id:"evt_late_"+randomUUID()},WHSEC_B)).status,409);
  assert.equal((await pool.query(`SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL`,[event.id])).rowCount,1);
  assert.equal((await pool.query(`SELECT 1 FROM audit_events WHERE action='payment_amount_mismatch'
    AND entity_id=$1 AND after->>'event_id'=$2`,[item.intent.id,event.id])).rowCount,1);
  assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'payment_intent_id'=$1
    AND details->>'reason'='stripe_amount_review'`,[item.intent.id])).rowCount,1);
  const legs=await discrepancyLegs(item.intent.id);
  assert.equal(legs.length,1);
  const [cash]=legs;
  assert.equal(cash.amount_cents,711);
  assert.equal(cash.received_amount_cents,711);
  assert.equal(cash.currency,"USD");
  assert.equal(cash.confirmed_at.valueOf(),event.created*1000);
  assert.equal(cash.provider_ref,item.session.id);
  assert.equal(cash.provider_payment_intent_id,item.session.payment_intent);
  assert.equal(cash.provider_data.charge_id,"ch_"+item.session.payment_intent);
  assert.equal(cash.merchant_instance_id,merchantBId);
  const [original]=(await pool.query("SELECT * FROM billing_payment_intents WHERE id=$1",[item.intent.id])).rows;
  assert(!original.confirmed_by_server && !original.provider_data.checkout_url);
  assert.equal(original.currency,"USD"); assert.equal(original.amount_cents,751);
  assert.equal(original.received_amount_cents,null);
  const checkUnpaid=async()=>{
    const proof=(await pool.query(`SELECT s.applied_payment_intent_id AS applied,o.paid_cents,o.refunded_cents,
        o.applied_payment_intent_id AS winner,s.state,s.total_cents,
        (SELECT count(*)::int FROM billing_payment_allocations WHERE obligation_id=o.id) AS allocations
      FROM billing_statements s JOIN receivable_obligations o ON o.id=$2 WHERE s.id=$1`,
      [item.statement.id,item.obligation])).rows[0];
    assert.deepEqual(proof,{applied:null,paid_cents:0,refunded_cents:0,winner:null,state:"open",total_cents:751,allocations:0});
  };
  await checkUnpaid();
  await expectBlockedDiscrepancy(item);
  // Even a direct DB caller cannot turn this supplementary cash fact into payment.
  await assert.rejects(pool.query(`INSERT INTO billing_payment_allocations
    (payment_intent_id,statement_id,obligation_id,org_id,merchant_instance_id,legal_entity_id,currency,allocated_cents)
    SELECT id,statement_id,$2,org_id,merchant_instance_id,legal_entity_id,currency,amount_cents
    FROM billing_payment_intents WHERE id=$1`,[cash.id,item.obligation]),{code:"55000"});
  for (const [table,id] of [["billing_statements",item.statement.id],["receivable_obligations",item.obligation]]) {
    await assert.rejects(pool.query(`UPDATE ${table} SET applied_payment_intent_id=$2 WHERE id=$1`,[id,cash.id]),{code:"55000"});
  }
  await assert.rejects(pool.query("UPDATE billing_payment_intents SET state='requires_payment' WHERE id=$1",[cash.id]),{code:"55000"});
  await assert.rejects(pool.query("UPDATE billing_payment_intents SET state='refunded' WHERE id=$1",[cash.id]),{code:"55000"});
  const details=(await financeStaff.client.fetch("/staff/billing/refunds")).body;
  const row=details.receipts.find((r:{id:string})=>r.id===cash.id);
  assert.equal(row.reconciliation_reason,"stripe_amount_discrepancy");
  assert.deepEqual([row.currency,row.amount_cents,row.refundable_cents,row.expected_currency,row.expected_amount_cents],
    ["USD",711,711,"USD",751]);
  assert(!details.pending.some((p:{statement_no:string})=>p.statement_no===item.statement.statement_no));
  const request=`/staff/billing/intents/${cash.id}/refunds`;
  const reason="Return demonstrated unallocated capture only";
  await financeStaff.client.fetch(request,{amount_cents:712,reason},"POST",409);
  await financeStaff.client.fetch(request,{amount_cents:711,reason,target_merchant_instance_id:merchantAId},"POST",409);
  const refunds=await Promise.all([1,2].map(()=>financeStaff.client.fetchRaw(request,{amount_cents:711,reason})));
  assert.deepEqual(refunds.map(x=>x.status).sort(),[201,409]);
  const accepted=refunds.find(x=>x.status===201)!.body;
  assert.deepEqual(accepted.allocations,[]);
  const decision=`/staff/billing/refunds/${accepted.refund.id}/decision`;
  const approve={decision:"approve",revision:1,reason:"Rechecked original account and unallocated capture"};
  await financeStaff.client.fetch(decision,approve,"POST",403);
  await noMfaSuperAdmin.client.fetch(decision,approve,"POST",403);
  await superAdmin.client.fetch(decision,approve);
  await expectBlockedDiscrepancy(item);
  await drainBillingWorkers();
  const refund=(await pool.query("SELECT * FROM billing_refunds WHERE id=$1",[accepted.refund.id])).rows[0];
  assert.equal(refund.state,"succeeded");
  assert.deepEqual(issuedRefunds.get(refund.provider_ref),{key:KEY_B,pi:item.session.payment_intent,amount:711});
  assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,409);
  assert.equal((await discrepancyLegs(item.intent.id)).length,1);
  const held=discrepancyProofs.get(item.session.payment_intent)!;
  held.captured=false;
  await assert.rejects(transaction(db=>importStripeSettlement(db,cash.id,new Date(),"billing_payment_intent_id")),
    {code:"STRIPE_SETTLEMENT_MISMATCH"});
  held.captured=true;
  await transaction(db=>importStripeSettlement(db,cash.id,new Date(),"billing_payment_intent_id"));
  await transaction(db=>importStripeSettlement(db,refund.id,new Date(),"billing_refund_id"));
  const movements=(await pool.query(`SELECT movement_cents,fee_cents::int,net_cents::int,movement_at,currency
    FROM payment_cash_movements WHERE secondary AND id=$1 ORDER BY movement_cents DESC`,[cash.id])).rows;
  assert.deepEqual(movements.map(x=>[x.movement_cents,x.currency,x.fee_cents,x.net_cents,x.movement_at.valueOf()]),
    [[711,"USD",17,694,event.created*1000],[-711,"USD",-2,-709,refund.succeeded_at.valueOf()]]);
  await checkUnpaid();
  // USD 711 returned was surplus cash, never a refund of this USD 751 statement.
  await sameCurrencyLink.read("payable");
  const replacement=(await custA.client.fetch(item.checkoutPath,requestStripe)).body;
  assert(replacement.checkout_url && replacement.intent.id!==item.intent.id && replacement.intent.provider_ref!==item.session.id);
});

test("T58-26 QC-AUD-003: missing proof holds, original merchant recovers actual currency; conflicting and unsupported units never auto-post",async()=>{
  const item=await openBillingCheckout(761);
  const link=await signedSummary(item.statement.id);
  const evt=mockDiscrepancy(item,815,"cny");
  const proof=discrepancyProofs.get(item.session.payment_intent)!;
  assert.equal((await sendSignedWebhook({...evt,id:"evt_foreign_"+randomUUID(),account:ACCT_A},WHSEC_A)).status,409);
  assert(!(await statementIntents(item.statement.id))[0].provider_data.stripe_amount_review);
  await link.read("payable");
  proof.captured=false;
  assert.equal((await sendSignedWebhook(evt,WHSEC_B)).status,409);
  assert.equal((await discrepancyLegs(item.intent.id)).length,0);
  await expectBlockedDiscrepancy(item);
  const pending=async (statement:string)=>{
    const account=(await financeStaff.client.fetch("/staff/billing/refunds")).body;
    return account.pending.find((r:{statement_no:string})=>r.statement_no===statement);
  };
  await link.read("payment_review"); await link.denied();
  const missing=await pending(item.statement.statement_no);
  assert.equal(missing.reason,"stripe_amount_review");assert.equal(missing.received_minor,null);
  proof.captured=true;
  const recovered={...evt,id:"evt_manual_"+randomUUID()};
  providerEvents.set(KEY_B,[recovered]);
  try {
    for(let i=0;i<4 && !(await discrepancyLegs(item.intent.id)).length;i++)
      await financeStaff.client.fetch(reconcilePath,{});
    await financeStaff.client.fetch(reconcilePath,{});
  } finally { providerEvents.clear(); }
  const cash=await discrepancyLegs(item.intent.id);
  assert.equal(cash.length,1);
  assert.deepEqual([cash[0].amount_cents,cash[0].currency,cash[0].provider_data.source],[815,"CNY","reconciliation"]);
  assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1",[recovered.id])).rowCount,0);
  assert.deepEqual((await pool.query(`SELECT movement_cents,currency FROM payment_cash_movements
    WHERE secondary AND id=$1`,[cash[0].id])).rows,[{movement_cents:815,currency:"CNY"}]);
  assert.equal(await pending(item.statement.statement_no),undefined);
  const receipt=(await financeStaff.client.fetch("/staff/billing/refunds")).body.receipts.find((p:{id:string})=>p.id===cash[0].id);
  assert.deepEqual([receipt.expected_currency,receipt.expected_amount_cents,receipt.refundable_cents],["USD",761,815]);
  await expectBlockedDiscrepancy(item);
  const first=await financeStaff.client.fetch(`/staff/billing/intents/${cash[0].id}/refunds`,
    {amount_cents:430,reason:"Return first actual CNY receipt share"},"POST",201);
  const second=await financeStaff.client.fetch(`/staff/billing/intents/${cash[0].id}/refunds`,
    {amount_cents:385,reason:"Return remaining CNY receipt share"},"POST",201);
  const act=(id:string,status=200)=>superAdmin.client.fetch(`/staff/billing/refunds/${id}/decision`,
    {decision:"approve",revision:1,reason:"Matches original unallocated CNY receipt"},"POST",status);
  await act(first.body.refund.id);
  assert.equal((await act(second.body.refund.id,409)).body.error.code,"SECONDARY_REFUND_IN_PROGRESS");
  assert.deepEqual((await pool.query("SELECT state,revision FROM billing_refunds WHERE id=$1",[second.body.refund.id])).rows,
    [{state:"requested",revision:1}]);
  await drainBillingWorkers();
  assert.equal((await discrepancyLegs(item.intent.id))[0].state,"partially_refunded");
  await expectBlockedDiscrepancy(item);
  await link.read("payment_review");
  await act(second.body.refund.id);
  await drainBillingWorkers();
  assert.deepEqual((await pool.query(`SELECT movement_cents,currency FROM payment_cash_movements
    WHERE secondary AND id=$1 ORDER BY movement_cents DESC`,[cash[0].id])).rows,
    [{movement_cents:815,currency:"CNY"},{movement_cents:-385,currency:"CNY"},{movement_cents:-430,currency:"CNY"}]);
  assert.equal((await discrepancyLegs(item.intent.id))[0].state,"refunded");
  // Both CNY refunds were for unallocated cash: neither is a USD statement refund.
  await link.read("payable");
  const winner=(await custA.client.fetch(item.checkoutPath,requestStripe)).body.intent;
  assert.equal((await sendSignedWebhook(providerPaymentEvent(winner.provider_ref),WHSEC_B)).status,200);
  await link.read("paid");
  const applied=await financeStaff.client.fetch(`/staff/billing/intents/${winner.id}/refunds`,
    {amount_cents:115,reason:"Partial refund of the applied USD obligation"},"POST",201);
  await superAdmin.client.fetch(`/staff/billing/refunds/${applied.body.refund.id}/decision`,
    {decision:"approve",revision:1,reason:"Verify USD allocation against the winning original receipt"});
  await link.read("paid");
  await drainBillingWorkers();
  await link.read("paid",115);
  for(const [actual,unit] of [[812,"jpy"],[771,"usd"]] as const) {
    const review=await openBillingCheckout(771);
    const evidence=mockDiscrepancy(review,actual,unit);
    assert.equal((await sendSignedWebhook(evidence,WHSEC_B)).status,409);
    assert.equal((await discrepancyLegs(review.intent.id)).length,0);
    const info=await pending(review.statement.statement_no);
    assert.deepEqual([info.reason,info.received_currency,info.received_minor],["stripe_amount_review",unit.toUpperCase(),actual]);
    const [held]=await statementIntents(review.statement.id);
    assert.equal(held.provider_data.verified_nonbookable_cash.pi,review.session.payment_intent);
    assert.equal(held.provider_data.verified_nonbookable_cash.occurred,evidence.created);
    assert(!held.confirmed_by_server);
    await expectBlockedDiscrepancy(review);
  }
  const undated=await openBillingCheckout(801);
  const missingDate=mockDiscrepancy(undated,714);
  assert.equal((await sendSignedWebhook({...missingDate,created:0},WHSEC_B)).status,409);
  assert.equal((await discrepancyLegs(undated.intent.id)).length,0);
  await expectBlockedDiscrepancy(undated);
});

test("T58-27 QC-AUD-003: a delayed independent amount discrepancy cannot replace a paid winner or allocate to its obligation",async()=>{
  const old=await openBillingCheckout(790);
  await financeStaff.client.fetch(`/staff/billing/statements/${old.statement.id}/cancel`,{reason:"Replacement statement requested"});
  await drainBillingWorkers();
  const winner=await openBillingCheckout(790,old.obligation);
  assert.equal((await sendBillingCash(winner,Math.floor(Date.now()/1000))).status,200);
  const late=mockDiscrepancy(old,813);
  assert.equal((await sendSignedWebhook(late,WHSEC_B)).status,409);
  const [cash]=await discrepancyLegs(old.intent.id);
  assert.equal(cash.amount_cents,813);
  assert.equal(cash.reconciliation_reason,"stripe_amount_discrepancy");
  const [ob]=(await pool.query(`SELECT paid_cents, applied_payment_intent_id,
      (SELECT count(*)::int FROM billing_payment_allocations WHERE obligation_id=o.id) AS allocations
    FROM receivable_obligations o WHERE id=$1`,[old.obligation])).rows;
  assert.deepEqual(ob,{paid_cents:790,applied_payment_intent_id:winner.intent.id,allocations:1});
  assert.equal((await pool.query("SELECT state FROM billing_statements WHERE id=$1",[old.statement.id])).rows[0].state,"cancelled");
});

test("T58-44 QC-AUD-003/004: an early refund of proved discrepancy cash cannot settle the original statement",async()=>{
  const item=await openBillingCheckout(651);
  const cash=mockDiscrepancy(item,623);
  const ref="re_early_cash_"+randomUUID();
  const returned={id:"evt_early_cash_"+randomUUID(),type:"refund.updated",account:ACCT_B,livemode:false,created:cash.created+1,
    data:{object:{id:ref,payment_intent:item.session.payment_intent,status:"succeeded",amount:623,currency:"usd"}}};
  issuedRefunds.set(ref,{key:KEY_B,pi:item.session.payment_intent,amount:623});
  assert.equal((await sendSignedWebhook(returned,WHSEC_B)).status,200);
  assert.equal((await discrepancyLegs(item.intent.id)).length,0);
  assert.equal((await sendSignedWebhook(cash,WHSEC_B)).status,409);
  assert.equal((await sendSignedWebhook(returned,WHSEC_B)).status,200);
  const [leg]=await discrepancyLegs(item.intent.id);
  assert.equal(leg.state,"refunded");
  assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL",
    [returned.id])).rowCount,1);
  const rows=(await pool.query(`SELECT r.amount_cents,r.state,r.payment_intent_id,
      (SELECT count(*)::int FROM billing_refund_allocations WHERE refund_id=r.id) AS allocations,
      o.paid_cents,o.refunded_cents,o.applied_payment_intent_id,s.applied_payment_intent_id AS winner
    FROM billing_refunds r JOIN receivable_obligations o ON o.id=$2 JOIN billing_statements s ON s.id=r.statement_id
    WHERE r.provider_ref=$1`,[ref,item.obligation])).rows;
  assert.deepEqual(rows,[{amount_cents:623,state:"succeeded",payment_intent_id:leg.id,allocations:0,
    paid_cents:0,refunded_cents:0,applied_payment_intent_id:null,winner:null}]);
});

test("T58-28 QC-AUD-003: only a proved pre-114 processed paid mismatch blocks re-display and re-billing; finance rechecks the original", async()=>{
  const {stripeEventSummary}=await import("../packages/core/payments");
  const historical=async (item:Awaited<ReturnType<typeof openBillingCheckout>>, event:ReturnType<typeof providerPaymentEvent>,
    variant:"bound"|"merchant"|"account"|"environment"|"session"|"intent"|"unprocessed"|"unpaid"|"audit"="bound")=>{
    // Synthetic copies of the pre-114 journal, mismatch audit and unstructured
    // ticket only. No success flag or cash leg is inserted by this fixture.
    const payload=stripeEventSummary(event as unknown as Pick<Stripe.Event,"created"|"data">);
    if(variant==="session") payload.data.object.id="cs_test_different";
    if(variant==="intent") payload.data.object.metadata.billing_intent_id=randomUUID();
    if(variant==="unpaid") payload.data.object.payment_status="unpaid";
    await pool.query(`INSERT INTO payment_events(id,provider,event_id,type,payload,merchant_instance_id,environment,
      external_account_id,processed_at) VALUES ($1,'stripe',$2,$3,$4::jsonb,$5,$6,$7,CASE WHEN $8 THEN now() END)`,
      [randomUUID(),event.id,event.type,payload,variant==="merchant"?merchantAId:merchantBId,
        variant==="environment"?"live":"sandbox",variant==="account"?ACCT_A:ACCT_B,variant!=="unprocessed"]);
    await pool.query(`INSERT INTO audit_events(actor_type,action,entity_type,entity_id,after)
      VALUES ('system','payment_amount_mismatch','payments',$1,$2::jsonb)`,[item.intent.id,{
        event_id:variant==="audit"?"evt_unrelated_"+randomUUID():event.id,expected_cents:item.statement.total_cents,
        actual_cents:event.data.object.amount_total}]);
    const ticket="PAY-"+randomUUID().slice(0,8);
    await pool.query(`INSERT INTO tickets(id,public_no,org_id,category,subject,details)
      VALUES ($1,$2,$3,'payment_refund','Reconcile secondary billing amount or currency mismatch',$4::jsonb)`,
      [randomUUID(),ticket,custA.orgId,{payment_intent_id:item.intent.id,statement_id:item.statement.id,
        expected_cents:item.statement.total_cents,actual_cents:event.data.object.amount_total,
        currency:event.data.object.currency,event_id:event.id}]);
    return ticket;
  };
  const affected=await openBillingCheckout(872);
  const oldLink=await signedSummary(affected.statement.id);
  const evt=mockDiscrepancy(affected,843);
  const number=await historical(affected,evt);
  const unchanged=await statementIntents(affected.statement.id);
  assert.equal(unchanged[0].provider_data.checkout_url,affected.session.url);
  await expectBlockedDiscrepancy(affected);
  await oldLink.read("payment_review"); await oldLink.denied();
  await assertBlockedLinkIssue(affected.statement.id);
  const review=async()=> (await financeStaff.client.fetch("/staff/billing/refunds")).body.pending
    .filter((p:{statement_no:string})=>p.statement_no===affected.statement.statement_no);
  const prior=await review();
  assert.equal(prior.length,1);
  assert.deepEqual([prior[0].ticket_no,prior[0].reason,prior[0].received_minor],
    [number,"stripe_amount_review",null]);
  assert.equal((await sendBillingCash(affected,evt.created,undefined,{amount_total:872})).status,409);
  assert.deepEqual(await statementIntents(affected.statement.id),unchanged);
  assert.equal((await pool.query(`SELECT 1 FROM payment_cash_movements WHERE secondary AND anchor_id=$1`,
    [affected.statement.id])).rowCount,0);
  // The same organization, amount and mismatch ticket must not cross-bind.
  const other=await openBillingCheckout(872);
  for(const kind of ["merchant","account","environment","session","intent","unprocessed","unpaid","audit"] as const) {
    const e=providerPaymentEvent(other.session.id);
    e.data.object.amount_total=885;
    await historical(other,e,kind);
  }
  const unrelatedLink=await signedSummary(other.statement.id);
  await unrelatedLink.read("payable");
  await assertStatementReview(other.statement.id,false);
  assert.equal((await custA.client.fetch(other.checkoutPath,requestStripe)).body.checkout_url,other.session.url);
  assert.equal((await sendBillingCash(other,Math.floor(Date.now()/1000))).status,200);
  await unrelatedLink.read("paid");
  // Even a late historical anomaly cannot undo a settled winner.
  const late=providerPaymentEvent(other.session.id);
  late.data.object.amount_total=888;
  await historical(other,late);
  assert.equal((await pool.query("SELECT applied_payment_intent_id FROM receivable_obligations WHERE id=$1",
    [other.obligation])).rows[0].applied_payment_intent_id,other.intent.id);
  assert(!(await financeStaff.client.fetch("/staff/billing/refunds")).body.pending
    .some((p:{statement_no:string})=>p.statement_no===other.statement.statement_no));
  await financeStaff.client.fetch(`/staff/billing/statements/${affected.statement.id}/cancel`,
    {reason:"Submit revised statement; do not re-charge unresolved funds"});
  await drainBillingWorkers();
  await oldLink.read("revoked");
  await assertStatementReview(affected.statement.id,false);
  const replacement=await prepareBillingCheckout(872,affected.obligation);
  await assertBlockedLinkIssue(replacement.statement.id);
  await expectBlockedDiscrepancy({...affected,...replacement});
  assert.equal((await statementIntents(replacement.statement.id)).length,0);
  assert.equal((await review()).length,1);
  assert.equal((await discrepancyLegs(affected.intent.id)).length,0);
  const snapshot=(await pool.query("SELECT * FROM payment_events WHERE event_id=$1",[evt.id])).rows;
  providerEvents.set(KEY_B,[evt]);
  try {
    for(let i=0;i<4 && !(await discrepancyLegs(affected.intent.id)).length;i++)
      await financeStaff.client.fetch(reconcilePath,{});
  } finally { providerEvents.clear(); }
  assert.deepEqual((await pool.query("SELECT * FROM payment_events WHERE event_id=$1",[evt.id])).rows,snapshot);
  const legs=await discrepancyLegs(affected.intent.id);
  assert.equal(legs.length,1);
  assert.deepEqual([legs[0].amount_cents,legs[0].provider_data.source],[843,"reconciliation"]);
  assert.equal((await review()).length,0);
  assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'payment_intent_id'=$1`,
    [affected.intent.id])).rowCount,1);
  await expectBlockedDiscrepancy({...affected,...replacement});
  const request=await financeStaff.client.fetch(`/staff/billing/intents/${legs[0].id}/refunds`,
    {amount_cents:843,reason:"Return original independently proved discrepancy"},"POST",201);
  await superAdmin.client.fetch(`/staff/billing/refunds/${request.body.refund.id}/decision`,
    {decision:"approve",revision:1,reason:"Original receipt and charge checked"});
  await expectBlockedDiscrepancy({...affected,...replacement});
  await drainBillingWorkers();
  assert.equal((await discrepancyLegs(affected.intent.id))[0].state,"refunded");
  await assertStatementReview(replacement.statement.id,false);
  const newLink=await signedSummary(replacement.statement.id);
  await newLink.read("payable");
  const fresh=(await custA.client.fetch(replacement.checkoutPath,requestStripe)).body;
  assert(fresh.checkout_url && fresh.checkout_url!==affected.session.url);
  assert.equal((await pool.query("SELECT paid_cents FROM receivable_obligations WHERE id=$1",
    [affected.obligation])).rows[0].paid_cents,0);

  // A replacement link may legitimately have been issued BEFORE the old
  // discrepancy was discovered; it must stop showing a CTA and cannot be replaced.
  const previous=await openBillingCheckout(874);
  await financeStaff.client.fetch(`/staff/billing/statements/${previous.statement.id}/cancel`,
    {reason:"Revised invoice predates the discovery of the old mismatch"});
  await drainBillingWorkers();
  const newer=await prepareBillingCheckout(874,previous.obligation);
  const issued=await signedSummary(newer.statement.id);
  await issued.read("payable");
  await historical(previous,mockDiscrepancy(previous,846));
  await issued.read("payment_review"); await issued.denied();
  await assertBlockedLinkIssue(newer.statement.id);
  await issued.read("payment_review");
});

// A payment request can turn unsafe between scheduling, dispatch, notification
// and mail claim. Submit only the unrelated, still payable email to a local stub.
test("T58-29 QC-AUD-003: stop review reminders before outbox, inbox and email transport; unrelated bill delivers once",async(t)=>{
  const {workPoolOnce}=await import("../packages/core/worker");
  const {deliverEmailOnce}=await import("../packages/core/email");
  const schedule=async(id:string,stage:string):Promise<string>=>
    (await financeStaff.client.fetch(`/staff/billing/statements/${id}/reminders/schedule`,
      {stages:[{stage_code:stage,delay_hours:0}]},"POST",201)).body.reminders[0].id;
  const dispatch=()=>financeStaff.client.fetch("/staff/billing/reminders/run",{},"POST",200);
  const reminder=async(id:string)=>(await pool.query(
    "SELECT state,stop_reason,outbox_event_id FROM billing_payment_reminders WHERE id=$1",[id])).rows[0];
  const email=async(id:string)=>(await pool.query(`SELECT d.id,d.state,d.error_code,c.state AS channel_state,d.provider_message_id
    FROM notifications n JOIN email_deliveries d ON d.notification_id=n.id
    JOIN notification_channel_deliveries c ON c.legacy_email_delivery_id=d.id
    WHERE n.dedupe_key='billing.payment_reminder:'||$1::text`,[id])).rows[0];
  const env={...process.env};
  const attempts:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    assert.equal(url,"https://api.postmarkapp.com/email");
    attempts.push(JSON.parse(String(init.body)).Metadata.delivery_id);
    return Response.json({ErrorCode:0,MessageID:randomUUID()});
  });
  Object.assign(process.env,{EMAIL_PROVIDER:"postmark",POSTMARK_SERVER_TOKEN:"in-process-fixture-only",EMAIL_FROM:"fixture@qcw.test"});
  try {
    // The campaign producer can reuse a template; it is NOT a payment event.
    const {emitCommunicationEvent}=await import("../packages/core/communications");
    const campaignKey=`cmp:${randomUUID()}:${custA.userId}`;
    await transaction(db=>emitCommunicationEvent(db,{sourceKind:"manual_targeted",eventType:"billing.payment_reminder",
      entityType:"notifications",entityId:custA.userId,dedupeKey:campaignKey,createdBy:superAdmin.userId,
      metadata:{explicit_subject:"Account update",explicit_body:"An unrelated account update."},channels:["email"],
      recipients:[{userId:custA.userId,kind:"customer",orgId:custA.orgId}]}));
    const campaign=(await pool.query(`SELECT d.id FROM notifications n JOIN email_deliveries d ON d.notification_id=n.id
      WHERE n.dedupe_key=$1 AND n.template='billing.payment_reminder' AND d.state='queued'`,[campaignKey])).rows[0];
    assert(campaign);
    // A second administrator publishes a new template for actual reminders.
    const author=await createStaff(["super_admin"],"notification-rule-w58");
    const templates="/staff/admin/notification-templates";
    const template=(await author.client.fetch(templates,{template_code:"billing.reminder.custom",locale:"en-US",
      subject_template:"Statement review W58{ref}",body_template:"Review your billing statement at {link}.",
      allowed_variables:["ref","link"]},"POST",201)).body;
    await author.client.fetch(`${templates}/${template.id}/publish`,{},"POST",403);
    const published=(await superAdmin.client.fetch(`${templates}/${template.id}/publish`,{},"POST",200)).body;
    assert.deepEqual([published.status,published.approved_by,template.created_by],["published",superAdmin.userId,author.userId]);
    // Isolated qcw_test seed only: model a first publication with no competing
    // optional rule. 073 binds published_at exclusively to the published state;
    // replacing an existing rule version via the admin route is a separate gap.
    const seed=await pool.query(`UPDATE notification_automation_rules SET status='retired',published_at=NULL
      WHERE rule_code='RULE.BILLING.REMINDER_24H' AND event_type='billing.payment_reminder'
      AND version=1 AND status='published' AND NOT is_mandatory_transactional AND created_by IS NULL`);
    assert.equal(seed.rowCount,1);
    const rules="/staff/admin/notifications/rules";
    const draft=(await author.client.fetch(rules,{rule_code:"RULE.BILLING.W58.FIRST",event_type:"billing.payment_reminder",
      audience_resolver:"order_owner_customer",channels:["in_app","email"],template_code:"billing.reminder.custom",
      stop_conditions:["statement_paid","statement_cancelled","statement_superseded"]},"POST",201)).body;
    await author.client.fetch(`${rules}/${draft.id}/publish`,{},"POST",403);
    await superAdmin.client.fetch(`${rules}/${draft.id}/publish`,{},"POST",200);
    assert.deepEqual((await pool.query(`SELECT id,template_code,created_by,approved_by FROM notification_automation_rules
      WHERE event_type='billing.payment_reminder' AND status='published' AND enabled`)).rows,
      [{id:draft.id,template_code:published.template_code,created_by:author.userId,approved_by:superAdmin.userId}]);
    const held=await openBillingCheckout(892), valid=await openBillingCheckout(893);
    const issued=await signedSummary(held.statement.id);
    await issued.read("payable");
    const late=await schedule(held.statement.id,"before_hold"), normal=await schedule(valid.statement.id,"normal");
    await dispatch();
    assert.equal((await reminder(late)).state,"queued");
    assert.equal((await reminder(normal)).state,"queued");
    for(let i=0;i<60;i++){
      if((await reminder(late)).state==="sent" && (await reminder(normal)).state==="sent") break;
      assert.equal(await workPoolOnce("delivery_notification"),true);
    }
    const blocked=await email(late), healthy=await email(normal);
    assert.equal(blocked.state,"queued");assert.equal(healthy.state,"queued");
    assert.equal((await pool.query(`SELECT n.template FROM notifications n JOIN email_deliveries d ON d.notification_id=n.id
      WHERE d.id=$1`,[blocked.id])).rows[0].template,"billing.reminder.custom");
    const queued=await schedule(held.statement.id,"already_queued");
    await dispatch();
    assert.equal((await reminder(queued)).state,"queued");
    const scheduled=await schedule(held.statement.id,"still_scheduled");
    assert.equal((await reminder(scheduled)).state,"scheduled");
    const event=mockDiscrepancy(held,850);
    assert.equal((await sendSignedWebhook(event,WHSEC_B)).status,409);
    await issued.read("payment_review");
    await assertBlockedLinkIssue(held.statement.id);
    await dispatch();
    assert.deepEqual(await reminder(scheduled),{state:"stopped_canceled",stop_reason:"payment_review",outbox_event_id:null});
    await drainBillingWorkers();
    const stopped=await reminder(queued);
    assert(stopped.outbox_event_id);
    assert.deepEqual([stopped.state,stopped.stop_reason],["stopped_canceled","payment_review"]);
    assert.equal((await pool.query(`SELECT 1 FROM notifications WHERE payload->>'event_id'=ANY($1::text[])`,[[scheduled,queued]])).rowCount,0);
    for(let i=0;i<60 && await deliverEmailOnce();i++){ /* bounded re-drain */ }
    assert.deepEqual(await email(late),{id:blocked.id,state:"cancelled",error_code:"BILLING_REMINDER_UNAVAILABLE",
      channel_state:"cancelled",provider_message_id:null});
    assert.equal(attempts.filter(id=>id===blocked.id).length,0);
    assert.equal((await email(normal)).state,"submitted");
    assert.equal((await pool.query("SELECT template_version FROM email_deliveries WHERE id=$1",[healthy.id])).rows[0].template_version,
      published.version);
    assert.equal(attempts.filter(id=>id===healthy.id).length,1);
    assert.equal(attempts.filter(id=>id===campaign.id).length,1);
    await issued.read("payment_review");
  } finally {
    for(const key of ["EMAIL_PROVIDER","POSTMARK_SERVER_TOKEN","EMAIL_FROM"]) {
      if(env[key]===undefined) delete process.env[key]; else process.env[key]=env[key];
    }
  }
});

async function manualStatement(amount = 825, org = custA) {
  // Provider switch is confined to this suite's disposable database. No external payment API.
  await pool.query(`UPDATE integration_providers SET enabled=true, lifecycle_state='enabled',environment='sandbox'
    WHERE provider_key='paypal_manual'`);
  const obligation = (await financeStaff.client.fetch("/staff/billing/obligations", {
    org_id: org.orgId, purpose: "packing_handling", amount_cents: amount,
    merchant_instance_id: merchantBId, legal_entity_id: leBId,
    description_en: "Isolated backup invoice", description_zh: "隔离备用账单",
  }, "POST", 201)).body.id;
  const { statement } = (await org.client.fetch("/me/billing/statements",
    { obligation_ids: [obligation] }, "POST", 201)).body;
  const checkout = `/me/billing/statements/${statement.id}/checkout`;
  const { intent } = (await org.client.fetch(checkout, { provider:"paypal_manual", payer_email: org.email })).body;
  const base = `/staff/billing/intents/${intent.id}/paypal-`;
  const invoice = "INV2-" + randomUUID();
  const issue = { action:"issue_invoice", external_invoice_no: invoice, issued_at:new Date().toISOString(), notes:"Issued in isolated ledger" };
  const receipt = (tx = "PP-" + randomUUID()) => ({
    external_invoice_no: invoice, external_transaction_id: tx, received_amount_cents:amount,
    currency:"USD", received_at:new Date().toISOString(), notes:"Original bank confirmation",
  });
  return { obligation, statement, intent, checkout, issue, receipt, record:base+"record", verify:base+"verify" };
}

async function primaryManualCharge(amount = 825) {
  const batch = randomUUID(), quote = randomUUID(), charge = randomUUID();
  await pool.query(`INSERT INTO dispatch_batches(id,org_id,destination_snapshot,action,revision,state)
    VALUES ($1,$2,'{}','forward',1,'quoted')`,[batch,custB.orgId]);
  await pool.query(`INSERT INTO dispatch_quote_versions(id,batch_id,revision,snapshot,amount_cents,expires_at,accepted_at)
    VALUES ($1,$2,1,'{}',$3,now()+interval '1 hour',now())`,[quote,batch,amount]);
  await pool.query(`INSERT INTO charge_items(id,org_id,purpose,dispatch_quote_id,amount_cents,currency,snapshot)
    VALUES ($1,$2,'dispatch',$3,$4,'USD','{}')`,[charge,custB.orgId,quote,amount]);
  const {payment_id}=(await custB.client.fetch(`/charges/${charge}/paypal-invoice`, {})).body;
  const endpoint = `/staff/finance/paypal-invoices/${payment_id}`;
  await financeStaff.client.fetch(endpoint + "/issue", {external_invoice_no:"INV2-"+randomUUID()});
  return endpoint + "/record-receipt";
}

test("T58-30 QC-AUD-003: a manual receipt is unique across original and secondary records, even concurrently", async () => {
  for (const order of ["primary", "secondary", "concurrent"] as const) {
    const secondary=await manualStatement(), primary=await primaryManualCharge();
    const tx="PP-W58-"+randomUUID();
    const receipt=secondary.receipt(" "+tx.toLowerCase()+" ");
    const first=()=>financeStaff.client.fetchRaw(primary,{
      external_transaction_id: tx, received_amount_cents:825,received_at:receipt.received_at,
    });
    const second=()=>financeStaff.client.fetchRaw(secondary.record,receipt);
    const results=order==="primary"?[await first(),await second()]:order==="secondary"?[await second(),await first()]:
      await Promise.all([first(),second()]);
    if (order!=="concurrent") assert.equal(results[0].status,200);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409],JSON.stringify(results));
    assert.equal(results.find(r=>r.status===409)!.body.error.code,"DUPLICATE_EXTERNAL_TRANSACTION");
    const facts=await pool.query(`SELECT external_transaction_id FROM payments WHERE provider='paypal_manual'
        AND upper(btrim(external_transaction_id))=$1
      UNION ALL SELECT external_transaction_id FROM billing_payment_intents WHERE provider='paypal_manual'
        AND upper(btrim(external_transaction_id))=$1`,[tx.toUpperCase()]);
    assert.deepEqual(facts.rows,[{external_transaction_id:tx.toUpperCase()}]);
  }
  const a=await manualStatement(), b=await manualStatement(825,custB);
  const tx="PP-W58-"+randomUUID();
  const race=await Promise.all([a,b].map(x=>financeStaff.client.fetchRaw(x.record,x.receipt(tx))));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  // Same amount, different provider reference: a genuinely separate receipt must be retained.
  const other=[a,b][race.findIndex(r=>r.status===409)]!;
  await financeStaff.client.fetch(other.record,other.receipt());
});

test("T58-31 QC-AUD-003: pending proof survives cancellation; late cash never settles a replacement or unlocks work", async () => {
  const f=await manualStatement(842);
  const shared=await signedSummary(f.statement.id);
  const gatewayCalls=stripeCallLog.length;
  await noMfaSuperAdmin.client.fetch(f.record,f.issue,"POST",403);
  await receiverStaff.client.fetch(f.record,f.issue,"POST",403);
  await financeStaff.client.fetch(f.record,f.issue);
  const proof=f.receipt();
  await financeStaff.client.fetch(f.record,{...proof,external_invoice_no:"INV2-WRONG"},"POST",409);
  const key=randomUUID();
  const saved=(await financeStaff.client.fetchRaw(f.record,proof,"POST",key));
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.equal((await financeStaff.client.fetchRaw(f.record,proof,"POST",key)).status,200);
  assert.equal((await financeStaff.client.fetch(f.record,proof)).body.receipt_version,saved.body.receipt_version);
  await financeStaff.client.fetch(f.record,f.receipt(),"POST",409);
  await assertBlockedLinkIssue(f.statement.id);
  await shared.read("payment_review");
  await shared.denied();
  await financeStaff.client.fetch(`/staff/billing/statements/${f.statement.id}/cancel`,{reason:"Cancelled packing request"});
  const replacement=await prepareBillingCheckout(842,f.obligation);
  await assertBlockedLinkIssue(replacement.statement.id);
  await custA.client.fetch(replacement.checkoutPath, requestStripe,"POST",409);
  const approve={decision:"confirm_paid",expected_receipt_version:saved.body.receipt_version,notes:"Verified against original receipt"};
  await financeStaff.client.fetch(f.verify,approve,"POST",403);
  await noMfaSuperAdmin.client.fetch(f.verify,approve,"POST",403);
  const queue=(await superAdmin.client.fetch("/staff/billing/refunds")).body.manual_receipts;
  const row=queue.find((r:{id:string})=>r.id===f.intent.id);
  assert.deepEqual([row.statement_state,row.can_verify,row.external_invoice_no,row.receipt_version],
    ["cancelled",true,f.issue.external_invoice_no,saved.body.receipt_version]);
  assert(!JSON.stringify(row).includes("provider_data"));
  const idempotentKey=randomUUID();
  const results=await Promise.all([1,2].map(()=>superAdmin.client.fetchRaw(f.verify,approve,"POST",idempotentKey)));
  assert(results.every(r=>r.status===200 && r.body.reconciled_only===true),JSON.stringify(results));
  const cash=(await pool.query(`SELECT p.confirmed_by_server,p.provider_data->>'verified_received_at' AS received_at,
    p.manual_state,p.reconciliation_reason, s.state AS statement_state FROM billing_payment_intents p
    JOIN billing_statements s ON s.id=p.statement_id WHERE p.id=$1`,[f.intent.id])).rows[0];
  assert.deepEqual([cash.confirmed_by_server,cash.received_at,cash.manual_state,cash.statement_state],
    [true,proof.received_at,"verified","cancelled"]);
  assert(cash.reconciliation_reason);
  assert.equal((await pool.query(`SELECT 1 FROM tickets WHERE details->>'payment_intent_id'=$1`,[f.intent.id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[f.intent.id])).rowCount,0);
  assert.equal((await pool.query("SELECT state FROM receivable_obligations WHERE id=$1",[f.obligation])).rows[0].state,"open");
  assert.equal((await pool.query("SELECT count(*)::int n FROM payment_cash_movements WHERE source_kind='billing_payment_intent_id' AND source_id=$1",[f.intent.id])).rows[0].n,1);
  assert.equal(stripeCallLog.length,gatewayCalls);
  assert(!JSON.stringify((await custA.client.fetch("/me/billing/unified")).body).includes(proof.external_transaction_id.toUpperCase()));
});

test("T58-32 QC-AUD-003: discrepancy stays on hold, benefit is released only on independent review of current evidence", async () => {
  const f=await manualStatement(856);
  const incomplete={...f.receipt(),received_at:undefined};
  const missing=(await financeStaff.client.fetch(f.record,incomplete)).body;
  const verify={decision:"confirm_paid",notes:"Independent receipt verification",expected_receipt_version:missing.receipt_version};
  await superAdmin.client.fetch(f.verify,verify,"POST",409);
  const reject={...verify,decision:"reject_receipt",notes:"Payment date unsupported by original payer ledger"};
  await superAdmin.client.fetch(f.verify,reject);
  const next={...f.receipt(),received_amount_cents:853};
  const corrected=(await financeStaff.client.fetch(f.record,next)).body;
  await superAdmin.client.fetch(f.verify,verify,"POST",409);
  const second={...verify,expected_receipt_version:corrected.receipt_version};
  const flagged=(await superAdmin.client.fetch(f.verify,second)).body;
  assert.equal(flagged.status,"discrepancy_flagged");
  await assertBlockedLinkIssue(f.statement.id);
  await superAdmin.client.fetch(f.verify,{...reject,expected_receipt_version:corrected.receipt_version,notes:"Incorrect amount transcribed"});
  const paid=f.receipt();
  const version=(await financeStaff.client.fetch(f.record,paid)).body.receipt_version;
  await superAdmin.client.fetch(f.verify,second,"POST",409);
  const accepted={...verify,expected_receipt_version:version};
  await superAdmin.client.fetch(f.verify,accepted);
  const dbRow=(await pool.query(`SELECT s.state,s.applied_payment_intent_id AS intent,
      (SELECT count(*)::int FROM billing_payment_allocations WHERE payment_intent_id=$1) AS allocations,
      (SELECT count(*)::int FROM audit_events WHERE entity_id=$1 AND action='reject_secondary_paypal_receipt') AS rejections
      FROM billing_statements s WHERE s.id=$2`,[f.intent.id,f.statement.id])).rows[0];
  assert.deepEqual(dbRow,{state:"paid",intent:f.intent.id,allocations:1,rejections:2});
  const publicData=JSON.stringify((await custA.client.fetch("/me/billing/unified")).body);
  for(const hidden of [paid.external_transaction_id.toUpperCase(),reject.notes,version]) assert(!publicData.includes(hidden));
});

test("T58-33 QC-AUD-003: after cancellation only an issued invoice can receive new evidence; repeats recheck MFA", async () => {
  const unissued=await manualStatement();
  const wrong={...unissued.receipt(),external_invoice_no:"INV2-WRONG"};
  const wrongVersion=(await financeStaff.client.fetch(unissued.record,wrong)).body.receipt_version;
  await superAdmin.client.fetch(unissued.verify,{decision:"reject_receipt",expected_receipt_version:wrongVersion,
    notes:"Wrong invoice transcribed"});
  const original=(await pool.query(`SELECT external_invoice_no,manual_state FROM billing_payment_intents WHERE id=$1`,
    [unissued.intent.id])).rows[0];
  assert.deepEqual(original,{external_invoice_no:null,manual_state:"invoice_requested"});
  const archived=(await pool.query(`SELECT after FROM audit_events WHERE entity_id=$1
    AND action='reject_secondary_paypal_receipt'`,[unissued.intent.id])).rows[0].after;
  assert.deepEqual([archived.reason,archived.proof.external_invoice_no,archived.proof.receipt_version],
    ["Wrong invoice transcribed","INV2-WRONG",wrongVersion]);
  await financeStaff.client.fetch(`/staff/billing/statements/${unissued.statement.id}/cancel`,{reason:"Not issued"});
  await financeStaff.client.fetch(unissued.record,wrong,"POST",409);
  await financeStaff.client.fetch(unissued.record,unissued.issue,"POST",409);

  const f=await manualStatement(882);
  const recorder=await createStaff(["finance"],"fin-229-receipt");
  await financeStaff.client.fetch(f.record,f.issue);
  await financeStaff.client.fetch(f.record,{...f.issue,external_invoice_no:"INV2-REPLACEMENT"},"POST",409);
  await financeStaff.client.fetch(`/staff/billing/statements/${f.statement.id}/cancel`,{reason:"Stop original shipment"});
  const proof=f.receipt();
  await recorder.client.fetch(f.record,{...proof,external_invoice_no:undefined},"POST",409);
  await recorder.client.fetch(f.record,{...proof,received_at:undefined},"POST",409);
  await recorder.client.fetch(f.record,{...proof,received_at:new Date(Date.now()+60_000).toISOString()},"POST",422);
  await recorder.client.fetch(f.record,{...proof,received_at:new Date(Date.parse(f.issue.issued_at)-1).toISOString()},"POST",422);
  const wrongCurrency={...proof,currency:"CNY"};
  const first=(await recorder.client.fetch(f.record,wrongCurrency)).body;
  const approve={decision:"confirm_paid",notes:"Checked against original merchant",expected_receipt_version:first.receipt_version};
  await financeStaff.client.fetch(f.verify,approve,"POST",403); // issuer, not recorder
  await recorder.client.fetch(f.verify,approve,"POST",403);
  const flagged=(await superAdmin.client.fetch(f.verify,approve)).body;
  assert.equal(flagged.status,"discrepancy_flagged");
  const held=(await pool.query("SELECT state,confirmed_by_server,manual_state FROM billing_payment_intents WHERE id=$1",
    [f.intent.id])).rows[0];
  assert.deepEqual(held,{state:"canceled",confirmed_by_server:false,manual_state:"discrepancy_flagged"});
  await superAdmin.client.fetch(f.verify,{...approve,decision:"reject_receipt",notes:"Original receipt was in USD"});
  const key=randomUUID(), current=await recorder.client.fetchRaw(f.record,proof,"POST",key);
  assert.equal(current.status,200,JSON.stringify(current.body));
  const retry=await recorder.client.fetch(f.record,{...proof,external_transaction_id:" "+proof.external_transaction_id.toUpperCase()+" "});
  assert.equal(retry.body.receipt_version,current.body.receipt_version);
  await recorder.client.fetch(f.record,{...proof,notes:"New evidence"},"POST",409);
  await financeStaff.client.fetch(f.record,proof,"POST",409);
  await superAdmin.client.fetch(f.verify,approve,"POST",409);
  const released={...approve,expected_receipt_version:current.body.receipt_version};
  const checkKey=randomUUID();
  const verify=await superAdmin.client.fetchRaw(f.verify,released,"POST",checkKey);
  assert.equal(verify.status,200,JSON.stringify(verify.body));
  assert.equal(verify.body.reconciled_only,true);
  const verifyRetry=await superAdmin.client.fetch(f.verify,released);
  assert.equal(verifyRetry.body.reconciled_only,true);
  assert.equal(verifyRetry.body.idempotent,true);
  await pool.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE user_id=ANY($1::uuid[])",
    [[recorder.userId,superAdmin.userId]]);
  try {
    for (const denied of [await recorder.client.fetchRaw(f.record,proof,"POST",key),
      await superAdmin.client.fetchRaw(f.verify,released,"POST",checkKey)]) {
      assert.equal(denied.status,403);
      assert.equal(denied.body.error.code,"STAFF_REAUTH_REQUIRED");
    }
  } finally {
    await pool.query("UPDATE sessions SET mfa_at=now() WHERE user_id=ANY($1::uuid[])",[[recorder.userId,superAdmin.userId]]);
  }
  const cash=(await pool.query(`SELECT p.external_invoice_no,p.provider_ref,p.provider,p.recorded_by,p.verified_by,
    p.provider_data->>'paypal_issued_by' AS issuer,s.state,
    (SELECT count(*)::int FROM billing_payment_allocations WHERE payment_intent_id=p.id) AS allocations,
    (SELECT count(*)::int FROM tickets WHERE details->>'payment_intent_id'=p.id::text) AS cases,
    (SELECT count(*)::int FROM outbox_events WHERE type='billing.statement_paid' AND payload->>'payment_intent_id'=p.id::text) AS releases
    FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id WHERE p.id=$1`,[f.intent.id])).rows[0];
  assert.deepEqual(cash,{external_invoice_no:f.issue.external_invoice_no,provider_ref:proof.external_transaction_id.toUpperCase(),
    provider:"paypal_manual",recorded_by:recorder.userId,verified_by:superAdmin.userId,issuer:financeStaff.userId,
    state:"cancelled",allocations:0,cases:1,releases:0});
});

test("T58-34 QC-AUD-003: natural expiry respects the original payment instant, forced closure never releases", async () => {
  const { expireDueSecondaryStatements }=await import("../packages/core/unified-receivables");
  for (const mode of ["ontime","late","forced"] as const) {
    const f=await manualStatement(895);
    await financeStaff.client.fetch(f.record,f.issue);
    const proof={...f.receipt(),received_at:f.issue.issued_at};
    if(mode==="forced") {
      await financeStaff.client.fetch(`/staff/billing/statements/${f.statement.id}/cancel`,
        {reason:"Withdraw before deadline",state:"expired"});
    } else {
      await pool.query(`UPDATE billing_statements SET expires_at=clock_timestamp() WHERE id=$1`,[f.statement.id]);
      assert(await transaction(expireDueSecondaryStatements));
    }
    const receipt=mode==="ontime"?proof:f.receipt();
    const saved=(await financeStaff.client.fetch(f.record,receipt)).body;
    const decision={decision:"confirm_paid",expected_receipt_version:saved.receipt_version,notes:"Independent time review"};
    const result=(await superAdmin.client.fetch(f.verify,decision)).body;
    assert.equal(result.reconciled_only,mode!=="ontime",mode);
    const state=(await pool.query("SELECT state FROM receivable_obligations WHERE id=$1",[f.obligation])).rows[0].state;
    assert.equal(state,mode==="ontime"?"paid":"open",mode);
  }
});


test("T58-35 QC-AUD-003: bind original payee, not payer org, Stripe merchant or later PayPal primary", async () => {
  const addPayee=async (account:string) => (await superAdmin.client.fetch("/staff/admin/merchant-instances",{
    instance_code:"pp-w58-"+randomUUID(),provider:"paypal_manual",environment:"sandbox",legal_entity_id:leBId,
    external_account_id:account,supported_currencies:["USD"],settlement_account_masked:"Isolated ****5800",
    status:"accepting_new",is_primary_for_new_orders:true,
  },"POST",201)).body;
  const tx="PP-"+randomUUID();
  const first=await addPayee("QA-W58-MANUAL-A"), a=await manualStatement();
  const ar=(await financeStaff.client.fetch(a.record,a.receipt(tx))).body;
  await addPayee("qa-w58-manual-a");
  const alias=await manualStatement(825,custB);
  await financeStaff.client.fetch(alias.record,alias.receipt(tx),"POST",409);
  const second=await addPayee("QA-W58-MANUAL-B"), b=await manualStatement(825,custB);
  const br=(await financeStaff.client.fetch(b.record,b.receipt(tx))).body;
  for (const [f,r,payee] of [[a,ar,first],[b,br,second]] as const) {
    const data=(await pool.query(`SELECT p.provider_data->>'paypal_merchant_id' AS payee,
      p.environment,p.merchant_instance_id FROM billing_payment_intents p WHERE p.id=$1`,[f.intent.id])).rows[0];
    assert.deepEqual(data,{payee:payee.id,environment:"sandbox",merchant_instance_id:merchantBId});
    const result=(await superAdmin.client.fetch(f.verify,{decision:"confirm_paid",expected_receipt_version:r.receipt_version,
      notes:"Reviewed original PayPal account"})).body;
    assert.equal(result.allocated_cents,825);
  }
});

test("T58-36 QC-AUD-003: finance can reach older manual invoices without exposing internal processor data", async () => {
  const entries=[];
  for(let n=0;n<26;n++)entries.push((await manualStatement(830+n)).intent.id);
  await receiverStaff.client.fetch("/staff/billing/refunds?manual_page=2",undefined,"GET",403);
  await superAdmin.client.fetch("/staff/billing/refunds?manual_page=0",undefined,"GET",422);
  const ids:string[]=[];
  for(let page=1;page<=10;page++) {
    const result=(await financeStaff.client.fetch("/staff/billing/refunds?manual_page="+page)).body;
    assert.equal(result.manual_page,page);
    assert(result.manual_receipts.length<=25);
    if(page===1)assert.equal(result.manual_has_more,true);
    for(const row of result.manual_receipts) {
      assert(!("provider_data" in row));
      assert(!("provider_ref" in row));
      ids.push(row.id);
    }
    if(!result.manual_has_more)break;
  }
  assert(entries.every(id=>ids.includes(id)));
  assert.equal(new Set(ids).size,ids.length);
});

test("T58-37 QC-AUD-003: a provider toggle alone cannot collect against an unidentified live payee", async () => {
  const { initiateSecondaryStatementCheckout }=await import("../packages/core/unified-receivables");
  const f=await prepareBillingCheckout(923);
  const initialCalls=stripeCallLog.length;
  const providerState=async()=> (await pool.query(`SELECT enabled,lifecycle_state,environment
    FROM integration_providers WHERE provider_key='paypal_manual'`)).rows[0];
  const original=await providerState();
  assert.equal(original.environment,"sandbox");
  for(const enabled of [false,true]) {
    // Test the guard in an always-rolled-back transaction. No live merchant,
    // credentials, provider dispatch, or exposure to other connections.
    await assert.rejects(transaction(async db=>{
      await db.query(`UPDATE integration_providers SET environment='live',enabled=$1,
        lifecycle_state=CASE WHEN $1 THEN 'enabled' ELSE 'disabled' END WHERE provider_key='paypal_manual'`,[enabled]);
      await initiateSecondaryStatementCheckout(db,{id:custA.userId,kind:"customer",org:custA.orgId,roles:[]},
        f.statement.id,{provider:"paypal_manual"},randomUUID());
      assert.fail("Checkout must stop before creating a manual intent");
    }),{code:enabled?"ORIGINAL_MERCHANT_UNAVAILABLE":"CHANNEL_DISABLED",status:409});
    assert.deepEqual(await providerState(),original);
    assert.deepEqual(await statementIntents(f.statement.id),[]);
    assert.equal(stripeCallLog.length,initialCalls);
  }
});

test("T58-38 QC-AUD-003: legacy canceled receipt stays reserved through rejection and historical review", async () => {
  const f=await manualStatement(931);
  const proof=f.receipt();
  await financeStaff.client.fetch(f.record,{...proof,received_at:undefined});
  // Recreate the pre-version metadata format only; no success or money rows are seeded.
  await pool.query(`UPDATE billing_payment_intents SET provider_data=provider_data-
    ARRAY['receipt_version','paypal_received_currency','paypal_merchant_id'] WHERE id=$1`,[f.intent.id]);
  await financeStaff.client.fetch(`/staff/billing/statements/${f.statement.id}/cancel`,{reason:"Legacy invoice withdrawn"});
  const replay=await prepareBillingCheckout(931,f.obligation);
  const verify={decision:"confirm_paid",notes:"Review original bank record",expected_receipt_version:f.intent.id};
  await superAdmin.client.fetch(f.verify,verify,"POST",409);
  const rejected=(await superAdmin.client.fetch(f.verify,{...verify,decision:"reject_receipt",notes:"Missing payment date"})).body;
  assert.equal(rejected.status,"historical_review");
  assert.notEqual(rejected.receipt_version,f.intent.id);
  const lookup=async(client:Client)=>(await client.fetch("/staff/billing/refunds")).body.manual_receipts
    .find((r:{id:string})=>r.id===f.intent.id);
  const row=await lookup(financeStaff.client);
  assert.deepEqual([row.manual_state,row.statement_state,row.can_issue,row.can_record,row.can_verify,
    row.reconciliation_only,row.receipt_version,row.external_transaction_id,row.issued_at],
    ["historical_review","cancelled",false,true,false,true,rejected.receipt_version,proof.external_transaction_id.toUpperCase(),null]);
  assert.equal((await lookup(superAdmin.client)).can_record,false);
  await assertBlockedLinkIssue(replay.statement.id);
  const other=await manualStatement(931,custB);
  await financeStaff.client.fetch(other.record,other.receipt(proof.external_transaction_id),"POST",409);
  const correction={...proof,expected_receipt_version:rejected.receipt_version,notes:"Dated original transaction located"};
  await superAdmin.client.fetch(f.record,correction,"POST",403);
  await financeStaff.client.fetch(f.record,{...correction,expected_receipt_version:f.intent.id},"POST",409);
  await financeStaff.client.fetch(f.record,{...correction,external_transaction_id:"PP-DIFFERENT"},"POST",409);
  await financeStaff.client.fetch(f.record,{...correction,received_at:undefined},"POST",409);
  await financeStaff.client.fetch(f.record,f.issue,"POST",409);
  await superAdmin.client.fetch(f.verify,{...verify,expected_receipt_version:rejected.receipt_version},"POST",409);
  assert.equal((await lookup(financeStaff.client)).receipt_version,rejected.receipt_version);
  const corrector=await createStaff(["finance"],"historical-proof");
  const current=(await corrector.client.fetch(f.record,correction)).body;
  assert.notEqual(current.receipt_version,rejected.receipt_version);
  const approve={...verify,expected_receipt_version:current.receipt_version};
  await financeStaff.client.fetch(f.verify,approve,"POST",403); // original recorder
  await corrector.client.fetch(f.verify,approve,"POST",403);
  await superAdmin.client.fetch(f.verify,verify,"POST",409);
  for(let i=0;i<2;i++)assert.equal((await superAdmin.client.fetch(f.verify,approve)).body.reconciled_only,true);
  const fact=(await pool.query(`SELECT p.reconciliation_reason, p.confirmed_by_server, s.state, p.provider_data ? 'paypal_issued_by' AS fabricated,
      (SELECT count(*)::int FROM billing_payment_allocations WHERE payment_intent_id=p.id) AS allocations,
      (SELECT count(*)::int FROM tickets WHERE details->>'payment_intent_id'=p.id::text) AS cases,
      (SELECT count(*)::int FROM audit_events WHERE entity_id=p.id AND action='reject_secondary_paypal_receipt'
        AND after->>'historical_review_version'=$2) AS archived
    FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id WHERE p.id=$1`,
    [f.intent.id,rejected.receipt_version])).rows[0];
  assert.deepEqual(fact,{reconciliation_reason:"historical_manual_receipt",confirmed_by_server:true,state:"cancelled",
    fabricated:false,allocations:0,cases:1,archived:1});
  await assertBlockedLinkIssue(replay.statement.id);
});

test("T58-39 QC-AUD-003: prior cross-ledger collisions block verification in either direction, not rejection", async () => {
  for(const accepted of ["secondary","primary"] as const) {
    const f=await manualStatement();
    const primary=await primaryManualCharge();
    const pid=primary.split("/")[4];
    const verifyPrimary=primary.replace("/record-receipt","/verify");
    const tx="PP-OLD-"+randomUUID();
    const primaryProof={external_transaction_id:tx,received_amount_cents:825,received_at:new Date().toISOString()};
    const secProof=f.receipt();
    const recorded=(await financeStaff.client.fetch(f.record,secProof)).body;
    await financeStaff.client.fetch(primary,primaryProof);
    const verifySecondary={decision:"confirm_paid",notes:"Original ledger review",expected_receipt_version:recorded.receipt_version};
    if (accepted==="secondary") {
      await superAdmin.client.fetch(f.verify,verifySecondary);
      // Synthetic pending row: old code checked only its own table.
      await pool.query("UPDATE payments SET external_transaction_id=$2 WHERE id=$1",[pid,secProof.external_transaction_id]);
      const blocked=await superAdmin.client.fetch(verifyPrimary,{decision:"approve"},"POST",409);
      assert.equal(blocked.body.error.code,"DUPLICATE_EXTERNAL_TRANSACTION");
      await superAdmin.client.fetch(verifyPrimary,{decision:"reject",note:"Historical duplicate"});
      assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1",["verify:"+pid])).rowCount,0);
      assert.equal((await pool.query("SELECT 1 FROM payment_settlements WHERE payment_id=$1",[pid])).rowCount,0);
    } else {
      await superAdmin.client.fetch(verifyPrimary,{decision:"approve"});
      await pool.query("UPDATE billing_payment_intents SET external_transaction_id=$2 WHERE id=$1",[f.intent.id,tx]);
      const blocked=await superAdmin.client.fetch(f.verify,verifySecondary,"POST",409);
      assert.equal(blocked.body.error.code,"DUPLICATE_EXTERNAL_TRANSACTION");
      await superAdmin.client.fetch(f.verify,{...verifySecondary,decision:"reject_receipt",notes:"Historical duplicate"});
      assert.equal((await pool.query("SELECT 1 FROM billing_payment_allocations WHERE payment_intent_id=$1",[f.intent.id])).rowCount,0);
    }
  }
});
