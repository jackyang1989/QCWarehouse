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
const { pool } = await import("../packages/db");
const { registerStripeClientFactory } = await import("../packages/core/payment-merchants");
const { workOnce } = await import("../packages/core/worker");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

const KEY_A = "sk_test_w59_merchant_a_00001";
const WHSEC_A = "whsec_test_w59_secret_a_123456";
const ACCT_A = "acct_w59_alpha";

let seq = 1;
let afterAcceptedCheckout: ((id:string) => Promise<void>) | undefined;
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
  }
>();
const stripeCallLog: Array<{ op: string; ref?: string; metadata?: Record<string, string> }> = [];

registerStripeClientFactory(() => {
  return {
    accounts: {
      async retrieve() {
        stripeCallLog.push({ op: "accounts.retrieve", ref: ACCT_A });
        return { id: ACCT_A };
      },
    },
    checkout: {
      sessions: {
        async create(params: Stripe.Checkout.SessionCreateParams) {
          const n = seq++;
          const id = `cs_test_w59_${n}`;
          const pi = `pi_w59_${n}`;
          const amount = params.line_items?.[0]?.price_data?.unit_amount ?? 0;
          const sess = {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            client_reference_id: params.client_reference_id, expires_at: params.expires_at,
            livemode: false, status: "open",
            success_url: String(params.success_url ?? ""),
            cancel_url: String(params.cancel_url ?? ""),
            payment_intent: pi,
            amount_total: amount,
            currency: String(params.line_items?.[0]?.price_data?.currency ?? "usd"),
            metadata: (params.metadata ?? {}) as Record<string, string>,
          };
          mockSessions.set(id, sess);
          stripeCallLog.push({ op: "checkout.sessions.create", ref: id, metadata: sess.metadata });
          const action = afterAcceptedCheckout;
          afterAcceptedCheckout = undefined;
          if (action) await action(id);
          return sess;
        },
        async retrieve(id: string) {
          const sess = mockSessions.get(id);
          assert(sess, `Missing mock session ${id}`);
          return sess;
        },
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
    return { status: res.status, headers: res.headers, body: parsed };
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
    const token = randomUUID();
    const csrfTok = csrfTokenFor(token);
    this.jar.set("session", token);
    this.jar.set("qcw_csrf", csrfTok);
    await pool.query(
      `INSERT INTO sessions (id, user_id, kind, token_hash, auth_version, mfa_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() ELSE NULL END, now() + interval '1 day')`,
      [randomUUID(), u.id, isStaff ? "staff" : "customer", sha256(token), u.auth_version, isStaff ? mfaVerified : false],
    );
  }
}

async function publicRequest(
  path: string,
  opts: {
    method?: "GET" | "POST";
    body?: unknown;
    origin?: string;
    ip?: string;
    idempotencyKey?: string;
  } = {},
) {
  const method = opts.method ?? "GET";
  const origin = opts.origin ?? appOrigin;
  const reqUrl = new URL(`${appOrigin}/api/v1${path}`);
  const req = new Request(reqUrl, {
    method,
    headers: {
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.ip ? { "x-forwarded-for": opts.ip } : {}),
      ...(method === "GET" ? {} : { origin, "idempotency-key": opts.idempotencyKey ?? randomUUID() }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const res = await handle(req, reqUrl.pathname.replace(/^\/api\/v1/, ""));
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

async function sendSignedWebhook(eventObj: Record<string, unknown>, whsec: string) {
  const payload = JSON.stringify(eventObj);
  const sigHeader = Stripe.webhooks.generateTestHeaderString({ payload, secret: whsec });
  const req = new Request(`${appOrigin}/api/v1/webhooks/stripe`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sigHeader },
    body: payload,
  });
  const res = await handle(req, "/webhooks/stripe");
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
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
  return { userId, email, client };
}

async function createCustomer(prefix: string, codeSuffix: string) {
  const orgId = randomUUID();
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@cust.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [
    userId,
    `${prefix} Customer`,
  ]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [
    orgId,
    `${prefix} Org`,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, orgId, `QCW-${codeSuffix}-${userId.slice(0, 4).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { orgId, userId, email, client };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let receiverStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;
let merchantAId = "";
let leAId = "";
let warehouseId = "";
let orderAId = "";
let orderPublicNo = "";
let statementMainId = "";
let primaryRawToken = "";
let primaryLinkId = "";
let primaryLinkCode = "";
let expiredLinkToken = "";
let revokedLinkToken = "";
let supersededLinkToken = "";
let expiredQuoteToken = "";

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, QCW_DEMO: "1" }, stdio: "pipe" });
  }
  await pool.query(`DELETE FROM outbox_events`);
  await pool.query(`UPDATE integration_providers SET enabled = true WHERE provider_key = 'stripe'`);

  superAdmin = await createStaff(["super_admin"], "sa-w59");
  financeStaff = await createStaff(["finance"], "fin-w59");
  receiverStaff = await createStaff(["receiver"], "rcv-w59");
  custA = await createCustomer("alice-w59", "W59A");
  custB = await createCustomer("bob-w59", "W59B");

  const leA = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W59-HK",
      entity_type: "company",
      public_trade_name: "QCW Alpha HK W59",
      legal_name: "QCW Alpha HK W59 Ltd",
      jurisdiction: "HK",
      registration_no: "BR-HK-W59-0001",
      contact_email: "alpha-w59@qcw.test",
      service_address: "Suite 88, Kowloon, Hong Kong",
    },
    "POST",
    201,
  );
  leAId = leA.body.id;
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leAId}/activate`, { is_default_for_new_orders: true, reason: "Activate A" });

  const mA = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w59-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leAId,
      external_account_id: ACCT_A,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****5901",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantAId = mA.body.id;
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "secret_key", secret_value: KEY_A });
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_A });

  const batchId = randomUUID();
  await pool.query(
    `INSERT INTO dispatch_batches (id, org_id, destination_snapshot, action, revision, state)
     VALUES ($1, $2, $3::jsonb, 'to_forwarder', 1, 'quoted')`,
    [
      batchId,
      custA.orgId,
      JSON.stringify({
        city: "Shenzhen",
        country_code: "CN",
        street_private: "88 Secret Alley Street",
        recipient_name: "Alice Secret Private Name",
        phone: "+86-13800138999",
      }),
    ],
  );

  orderAId = randomUUID();
  orderPublicNo = `ORD-W59-${orderAId.slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, legal_entity_id, merchant_instance_id)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 5000, 'USD', now(), $5, $6)`,
    [orderAId, custA.orgId, custA.userId, orderPublicNo, leAId, merchantAId],
  );

  // Create receivable obligation + consolidated statement with coarse destination via dispatch_batch
  const obRes = await financeStaff.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "domestic_freight",
      amount_cents: 1850,
      merchant_instance_id: merchantAId,
      legal_entity_id: leAId,
      order_id: orderAId,
      dispatch_batch_id: batchId,
      description_en: "Domestic consolidation parcel freight",
      description_zh: "国内集运仓快递运费",
    },
    "POST",
    201,
  );
  const obId = obRes.body.id;

  const stmtRes = await custA.client.fetch("/me/billing/statements", { obligation_ids: [obId] }, "POST", 201);
  statementMainId = stmtRes.body.statement.id;
});

after(async () => {
  await pool.end().catch(() => {});
});

test("T59-1 (E544 · Signed High-Entropy Payment Link Issuance, Hash-Only Storage, Superseding & Isolation)", async () => {
  // Unauthorized staff role & cross-tenant customer rejected
  await receiverStaff.client
    .fetchRaw(`/staff/billing/statements/${statementMainId}/payment-links`, { purpose: "statement_checkout" }, "POST")
    .then((r) => assert.equal(r.status, 403));
  await custB.client
    .fetchRaw(`/me/billing/statements/${statementMainId}/payment-links`, { purpose: "statement_checkout" }, "POST")
    .then((r) => assert.equal(r.status, 404));

  // Issue first signed link -> supersede it immediately on second issue
  const firstIssue = await custA.client.fetch(
    `/me/billing/statements/${statementMainId}/payment-links`,
    { purpose: "statement_checkout", expires_in_hours: 48 },
    "POST",
    201,
  );
  supersededLinkToken = String(firstIssue.body.payment_url).split("/pay/")[1]!;
  assert.match(supersededLinkToken, /^[A-Za-z0-9_-]{43}$/);

  const secondIssue = await financeStaff.client.fetch(
    `/staff/billing/statements/${statementMainId}/payment-links`,
    { purpose: "statement_checkout", expires_in_hours: 48 },
    "POST",
    201,
  );
  primaryLinkId = secondIssue.body.link.id;
  primaryLinkCode = secondIssue.body.link.link_code;
  primaryRawToken = String(secondIssue.body.payment_url).split("/pay/")[1]!;
  assert.notEqual(primaryRawToken, supersededLinkToken);
  assert.equal(secondIssue.headers.get("referrer-policy"), "no-referrer");
  assert.equal(secondIssue.headers.get("x-robots-tag"), "noindex, nofollow");

  // Superseded state asserted on first link
  const firstDbState = (
    await pool.query<{ state: string; superseded_by_link_id: string }>(`SELECT state, superseded_by_link_id FROM billing_payment_links WHERE id = $1`, [
      firstIssue.body.link.id,
    ])
  ).rows[0]!;
  assert.equal(firstDbState.state, "superseded");
  assert.equal(firstDbState.superseded_by_link_id, primaryLinkId);

  // Zero plaintext token anywhere in DB tables (links, audit_events, idempotency_keys, outbox_events)
  const storedRawInLinks = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM billing_payment_links WHERE token_hash = $1`, [primaryRawToken])
  ).rows[0]!.c;
  assert.equal(storedRawInLinks, 0);
  const storedRawInAudit = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM audit_events WHERE after::text LIKE $1 OR meta::text LIKE $1`, [`%${primaryRawToken}%`])
  ).rows[0]!.c;
  assert.equal(storedRawInAudit, 0);
  const storedRawInIdem = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM idempotency_keys WHERE response::text LIKE $1`, [`%${primaryRawToken}%`])
  ).rows[0]!.c;
  assert.equal(storedRawInIdem, 0);

  // Superseded link on STILL-OPEN statement reports 'superseded' and blocks checkout (409 PAYMENT_LINK_SUPERSEDED)
  const supOpenView = await publicRequest(`/public/pay/${supersededLinkToken}`, { ip: "198.51.100.19" });
  assert.equal(supOpenView.status, 200);
  assert.equal(supOpenView.body.status, "superseded");
  const supOpenPost = await publicRequest(`/public/pay/${supersededLinkToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.19",
  });
  assert.equal(supOpenPost.status, 409);
  assert.equal(supOpenPost.body.error.code, "PAYMENT_LINK_SUPERSEDED");
});

test("T59-2 (BILL-02 / E545 · GET Email Scanner Safety, Strict Zero-PII Payload & Security Headers)", async () => {
  stripeCallLog.length = 0;

  // Simulate 10 repeated email scanner / prefetch GET requests -> MUST NOT create intents or call Stripe!
  for (let i = 0; i < 10; i++) {
    const view = await publicRequest(`/public/pay/${primaryRawToken}`, {
      method: "GET",
      ip: "203.0.113.50",
    });
    assert.equal(view.status, 200);
    assert.equal(view.headers.get("cache-control"), "private, no-store");
    assert.equal(view.headers.get("referrer-policy"), "no-referrer");
    assert.equal(view.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(view.body.status, "payable");
    assert.equal(view.body.link_code, primaryLinkCode);
    assert.equal(view.body.statement.total_cents, 1850);
    assert.equal(view.body.destination_city, "Shenzhen, CN");

    // Zero PII, zero street address, zero recipient phone/name leaked!
    const serialized = JSON.stringify(view.body);
    assert(!serialized.includes("88 Secret Alley Street"), "Street address must never leak in public pay summary");
    assert(!serialized.includes("Alice Secret Private Name"), "Recipient name must never leak in public pay summary");
    assert(!serialized.includes("+86-13800138999"), "Phone must never leak in public pay summary");
    assert(!serialized.includes(custA.email), "Customer email must never leak in public pay summary");
    assert(!serialized.includes(primaryRawToken), "Raw token must not be echoed in summary body");
  }

  assert.equal(stripeCallLog.length, 0, "GET email scanners MUST create ZERO Stripe API calls");
  const intentCount = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM billing_payment_intents WHERE statement_id = $1`, [statementMainId])
  ).rows[0]!.c;
  assert.equal(intentCount, 0, "GET email scanners MUST create ZERO billing_payment_intents");

  // Token cannot access customer portal endpoints (/me/orders or /me/billing/unified)
  const unauthCust = await new Client().fetchRaw("/me/billing/unified");
  assert.equal(unauthCust.status, 401);
});

test("T59-3 (E545–E546 · Explicit POST Checkout, Double-Click Reuse, Server-Only Unlock & Auto-Stop Reminders)", async () => {
  // Schedule reminder stages (immediate + 24h + 72h) before payment
  await financeStaff.client.fetch(
    `/staff/billing/statements/${statementMainId}/reminders/schedule`,
    {
      stages: [
        { stage_code: "immediate", delay_hours: 0 },
        { stage_code: "after_24h", delay_hours: 24 },
      ],
    },
    "POST",
    201,
  );

  stripeCallLog.length = 0;

  // 1. User clicks Pay -> creates single Stripe checkout session with /pay/{token} return URLs
  const click1 = await publicRequest(`/public/pay/${primaryRawToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.10",
  });
  assert.equal(click1.status, 200);
  assert.equal(click1.body.reused, false);
  assert.deepEqual(Object.keys(click1.body).sort(), ["checkout_url","intent_state","ok","provider","reused"]);
  assert.doesNotMatch(JSON.stringify(click1.body), /provider_data|checkout_(?:request_enc|lease_until|link_id|submitted_at)/);
  assert.equal(stripeCallLog.filter((c) => c.op === "checkout.sessions.create").length, 1);

  const sess = [...mockSessions.values()].find((s) => s.url === click1.body.checkout_url)!;
  assert.equal(sess.success_url, `${appOrigin}/pay/${primaryRawToken}?checkout=success`);
  assert.equal(sess.cancel_url, `${appOrigin}/pay/${primaryRawToken}?checkout=cancelled`);

  // 2. User double-clicks Pay (even with a DIFFERENT Idempotency-Key) -> MUST reuse existing intent, zero duplicate Stripe session
  const click2 = await publicRequest(`/public/pay/${primaryRawToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.10",
  });
  assert.equal(click2.status, 200);
  assert.equal(click2.body.reused, true);
  assert.equal(click2.body.checkout_url, click1.body.checkout_url);
  assert.equal(stripeCallLog.filter((c) => c.op === "checkout.sessions.create").length, 1);

  // 3. Before webhook arrives, link is STILL payable / NOT paid (client ?checkout=success cannot unlock)
  const beforeWh = await publicRequest(`/public/pay/${primaryRawToken}`, { method: "GET", ip: "198.51.100.10" });
  assert.equal(beforeWh.status, 200);
  assert.equal(beforeWh.body.status, "payable");

  // 4. Dispatch immediate reminder BEFORE settlement -> queued -> simulate payment BEFORE worker runs!
  const dispatched = await financeStaff.client.fetch("/staff/billing/reminders/run", {}, "POST", 200);
  assert.equal(dispatched.body.queued, 1);

  // Ensure no raw token leaked in outbox_events
  const outboxLeak = (
    await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM outbox_events WHERE payload::text LIKE $1`, [`%${primaryRawToken}%`])
  ).rows[0]!.c;
  assert.equal(outboxLeak, 0);

  // Deliver signed Merchant A webhook -> settles statement, marks link PAID, and stops BOTH immediate (queued) and 24h (scheduled) reminders!
  const wh = await sendSignedWebhook(
    {
      id: `evt_w59_ok_${randomUUID()}`,
      type: "checkout.session.completed",
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      account: ACCT_A,
      data: {
        object: {
          id: sess.id,
          payment_status: "paid",
          payment_intent: sess.payment_intent,
          amount_total: 1850,
          currency: "usd",
          metadata: sess.metadata,
        },
      },
    },
    WHSEC_A,
  );
  assert.equal(wh.status, 200);

  // Verify link is terminal 'paid' & cannot be checked out again
  const linkAfterPay = (
    await pool.query<{ state: string }>(`SELECT state FROM billing_payment_links WHERE id = $1`, [primaryLinkId])
  ).rows[0]!;
  assert.equal(linkAfterPay.state, "paid");
  const repeatPost = await publicRequest(`/public/pay/${primaryRawToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.10",
  });
  assert.equal(repeatPost.status, 409);
  assert.equal(repeatPost.body.error.code, "PAYMENT_LINK_ALREADY_PAID");

  // Verify ALL reminders for this statement transitioned to stopped_paid & worker sends ZERO reminder emails!
  const remStates = (
    await pool.query<{ state: string }>(`SELECT state FROM billing_payment_reminders WHERE statement_id = $1`, [statementMainId])
  ).rows.map((r) => r.state);
  assert(remStates.length >= 2);
  assert(remStates.every((s) => s === "stopped_paid"), `Expected all reminders stopped_paid, got ${JSON.stringify(remStates)}`);

  const beforeRemCount = (
    await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c
       FROM notification_recipients nr
       JOIN notification_masters nm ON nm.id = nr.notification_id
       WHERE nr.recipient_user_id = $1 AND nm.event_type = 'billing.payment_reminder'`,
      [custA.userId],
    )
  ).rows[0]!.c;
  for (let i = 0; i < 10; i++) {
    if (!(await workOnce())) break;
  }
  const afterRemCount = (
    await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c
       FROM notification_recipients nr
       JOIN notification_masters nm ON nm.id = nr.notification_id
       WHERE nr.recipient_user_id = $1 AND nm.event_type = 'billing.payment_reminder'`,
      [custA.userId],
    )
  ).rows[0]!.c;
  const legacyRemCount = (
    await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND template = 'billing.payment_reminder'`,
      [custA.userId],
    )
  ).rows[0]!.c;
  assert.equal(afterRemCount, beforeRemCount, "Paid statement MUST send ZERO payment reminders even after prior queue");
  assert.equal(legacyRemCount, 0, "Legacy notifications must receive ZERO billing.payment_reminder rows after settlement");
});

test("T59-4 (E544–E546 · Expired/Revoked/Superseded/Expired-Quote Links, Tampered HMAC, CSRF, Rate Limit & 067 Triggers)", async () => {
  // 1. Old superseded link clicked AFTER statement paid still blocks double payment (409 PAYMENT_LINK_ALREADY_PAID)
  const supPaidView = await publicRequest(`/public/pay/${supersededLinkToken}`, { ip: "198.51.100.20" });
  assert.equal(supPaidView.status, 200);
  assert.equal(supPaidView.body.status, "paid");
  const supPaidPost = await publicRequest(`/public/pay/${supersededLinkToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.20",
  });
  assert.equal(supPaidPost.status, 409);
  assert.equal(supPaidPost.body.error.code, "PAYMENT_LINK_ALREADY_PAID");

  // 2. Create fresh open statement to test revoked link, expired link & expired underlying quote
  const obRevId = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 450,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Packing fee revoke/expiry test",
        description_zh: "包装费链接撤销过期测试",
      },
      "POST",
      201,
    )
  ).body.id;
  const stRevId = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [obRevId] }, "POST", 201)).body.statement.id;
  const issuedRev = await custA.client.fetch(`/me/billing/statements/${stRevId}/payment-links`, { purpose: "statement_checkout" }, "POST", 201);
  revokedLinkToken = String(issuedRev.body.payment_url).split("/pay/")[1]!;
  await custA.client.fetch(`/me/billing/payment-links/${issuedRev.body.link.id}/revoke`, { reason: "Customer revokes link" });
  const revPost = await publicRequest(`/public/pay/${revokedLinkToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.21",
  });
  assert.equal(revPost.status, 409);
  assert.equal(revPost.body.error.code, "PAYMENT_LINK_REVOKED");

  // Issue replacement -> link marked expired + statement expiry window elapsed -> status='expired' & 409 PAYMENT_LINK_EXPIRED
  const issuedExp = await custA.client.fetch(`/me/billing/statements/${stRevId}/payment-links`, { purpose: "statement_checkout" }, "POST", 201);
  expiredLinkToken = String(issuedExp.body.payment_url).split("/pay/")[1]!;
  // Attempting to extend or tamper with signed expires_at is blocked by 067 55000 trigger
  await assert.rejects(
    () => pool.query(`UPDATE billing_payment_links SET expires_at = now() + interval '10 days' WHERE id = $1`, [issuedExp.body.link.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await pool.query(`UPDATE billing_payment_links SET state = 'expired' WHERE id = $1`, [issuedExp.body.link.id]);
  const expView = await publicRequest(`/public/pay/${expiredLinkToken}`, { ip: "198.51.100.22" });
  assert.equal(expView.status, 200);
  assert.equal(expView.body.status, "expired");
  const expPost = await publicRequest(`/public/pay/${expiredLinkToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.22",
  });
  assert.equal(expPost.status, 409);
  assert.equal(expPost.body.error.code, "PAYMENT_LINK_EXPIRED");

  // Also test statement expiry invalidates an otherwise active link
  const issuedStmtExp = await custA.client.fetch(`/me/billing/statements/${stRevId}/payment-links`, { purpose: "statement_checkout" }, "POST", 201);
  const stmtExpToken = String(issuedStmtExp.body.payment_url).split("/pay/")[1]!;
  await pool.query(`UPDATE billing_statements SET expires_at = now() - interval '5 minutes' WHERE id = $1`, [stRevId]);
  const stmtExpView = await publicRequest(`/public/pay/${stmtExpToken}`, { ip: "198.51.100.22" });
  assert.equal(stmtExpView.status, 200);
  assert.equal(stmtExpView.body.status, "expired");
  await pool.query(`UPDATE billing_statements SET expires_at = now() + interval '2 days' WHERE id = $1`, [stRevId]);
  await pool.query(`UPDATE billing_payment_links SET state = 'revoked' WHERE id = $1`, [issuedStmtExp.body.link.id]);

  // 3. Underlying quote expires -> link status = quote_expired & checkout blocks 409 QUOTE_EXPIRED
  const futureQuoteOb = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "domestic_freight",
        amount_cents: 600,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        quote_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        description_en: "Expiring quote link test",
        description_zh: "报价过期联动链接测试",
      },
      "POST",
      201,
    )
  ).body.id;
  const stQExpId = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [futureQuoteOb] }, "POST", 201)).body.statement.id;
  const issuedQExp = await custA.client.fetch(`/me/billing/statements/${stQExpId}/payment-links`, { purpose: "quote_payment" }, "POST", 201);
  expiredQuoteToken = String(issuedQExp.body.payment_url).split("/pay/")[1]!;
  await pool.query(`UPDATE receivable_obligations SET quote_expires_at = now() - interval '1 minute' WHERE id = $1`, [futureQuoteOb]);
  const qExpView = await publicRequest(`/public/pay/${expiredQuoteToken}`, { ip: "198.51.100.23" });
  assert.equal(qExpView.body.status, "quote_expired");
  const qExpPost = await publicRequest(`/public/pay/${expiredQuoteToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: "198.51.100.23",
  });
  assert.equal(qExpPost.status, 409);
  assert.equal(qExpPost.body.error.code, "QUOTE_EXPIRED");

  // 4. Tampered HMAC in DB -> 403 PAYMENT_LINK_INVALID
  const issuedTamper = await custA.client.fetch(`/me/billing/statements/${stRevId}/payment-links`, { purpose: "statement_checkout" }, "POST", 201);
  const tamperToken = String(issuedTamper.body.payment_url).split("/pay/")[1]!;
  await pool.query(`UPDATE billing_payment_links SET state = 'expired' WHERE id = $1`, [issuedTamper.body.link.id]);
  // Verify authentic DB mutation blocked: token_hmac tampering blocked by 55000 trigger!
  await assert.rejects(
    () => pool.query(`UPDATE billing_payment_links SET token_hmac = repeat('a', 64) WHERE id = $1`, [issuedTamper.body.link.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  // Simulate row with mismatched HMAC bypassing trigger? Test negative verify by creating a row with bogus HMAC:
  const bogusToken = randomUUID() + randomUUID().replaceAll("-", "");
  const bogusId = randomUUID();
  await pool.query(
    `INSERT INTO billing_payment_links (id, link_code, org_id, statement_id, statement_version, purpose, token_hash, token_prefix, token_hmac, state, expires_at)
     VALUES ($1, $2, $3, $4, 99, 'statement_checkout', $5, $6, repeat('0', 64), 'active', now() + interval '1 hour')`,
    [bogusId, `BAD-${bogusId.slice(0, 8)}`, custA.orgId, stRevId, sha256(bogusToken), bogusToken.slice(0, 8)],
  );
  // Trigger prevents two active rows only if one active exists — we expired previous one, so bogus insert succeeded -> verify HMAC check rejects 403!
  const tamperRes = await publicRequest(`/public/pay/${bogusToken}`, { ip: "198.51.100.24" });
  assert.equal(tamperRes.status, 403);
  assert.equal(tamperRes.body.error.code, "PAYMENT_LINK_INVALID");
  await pool.query(`UPDATE billing_payment_links SET state = 'revoked' WHERE id = $1`, [bogusId]);

  // 5. Cross-origin CSRF rejection (403 ORIGIN_REJECTED)
  const badOrigin = await publicRequest(`/public/pay/${tamperToken}/checkout`, {
    method: "POST",
    origin: "https://evil.example",
    body: { provider: "stripe" },
    ip: "198.51.100.25",
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.error.code, "ORIGIN_REJECTED");

  // 6. Rate limiting triggers 429 RATE_LIMITED after 30 views from single IP
  const floodIp = "198.51.100.99";
  for (let i = 0; i < 30; i++) {
    await publicRequest(`/public/pay/${primaryRawToken}`, { ip: floodIp });
  }
  const rateLimited = await publicRequest(`/public/pay/${primaryRawToken}`, { ip: floodIp });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.body.error.code, "RATE_LIMITED");

  // 6b. Rate limiting triggers 429 RATE_LIMITED on repeated rejected POST checkouts AND rotates XFF spoof resistance
  const postFloodIp = "198.51.100.88";
  for (let i = 0; i < 10; i++) {
    const failPost = await publicRequest(`/public/pay/${revokedLinkToken}/checkout`, {
      method: "POST",
      body: { provider: "stripe" },
      ip: `10.0.0.${i}, ${postFloodIp}`, // leftmost spoofed XFF rotates while rightmost proxy IP stays postFloodIp!
    });
    assert.equal(failPost.status, 409);
  }
  const blockedFloodPost = await publicRequest(`/public/pay/${revokedLinkToken}/checkout`, {
    method: "POST",
    body: { provider: "stripe" },
    ip: `10.0.0.99, ${postFloodIp}`,
  });
  assert.equal(blockedFloodPost.status, 429);
  assert.equal(blockedFloodPost.body.error.code, "RATE_LIMITED");

  // 6c. Public checkout forbids paypal_manual (422) & privateShareResponse headers apply even on 404/422 errors
  const badProv = await publicRequest(`/public/pay/${primaryRawToken}/checkout`, {
    method: "POST",
    body: { provider: "paypal_manual" },
    ip: "198.51.100.77",
  });
  assert.equal(badProv.status, 422);
  assert.equal(badProv.headers.get("referrer-policy"), "no-referrer");
  assert.equal(badProv.headers.get("x-robots-tag"), "noindex, nofollow");

  const unknownSub = await publicRequest(`/public/pay/${primaryRawToken}/nonexistent`, { ip: "198.51.100.77" });
  assert.equal(unknownSub.status, 404);
  assert.equal(unknownSub.headers.get("referrer-policy"), "no-referrer");
  assert.equal(unknownSub.headers.get("x-robots-tag"), "noindex, nofollow");

  // 7. 067 DB 55000 triggers block DELETE & immutable field mutation
  await assert.rejects(() => pool.query(`DELETE FROM billing_payment_links WHERE id = $1`, [primaryLinkId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    () => pool.query(`UPDATE billing_payment_links SET state = 'active' WHERE id = $1`, [primaryLinkId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(() => pool.query(`DELETE FROM billing_payment_reminders WHERE statement_id = $1`, [statementMainId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    () => pool.query(`DELETE FROM public_payment_link_access_log WHERE payment_link_id = $1`, [primaryLinkId]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T59-5 (PAGE-C27 · Hygiene Config, staffTabs Parity & Wave 59 Bilingual Error Codes)", async () => {
  const { default: robots } = await import("../app/robots");
  const { default: loadConfig } = await import("../next.config");
  const { PHASE_PRODUCTION_BUILD } = await import("next/constants.js");
  const nextConfig = loadConfig(PHASE_PRODUCTION_BUILD);
  const rob = robots();
  const disallowList = Array.isArray(rob.rules) ? rob.rules[0]?.disallow : rob.rules.disallow;
  assert(Array.isArray(disallowList) && disallowList.includes("/pay/"), "robots.ts must disallow /pay/");
  const ignorePatterns = nextConfig.logging?.incomingRequests && typeof nextConfig.logging.incomingRequests === "object"
    ? nextConfig.logging.incomingRequests.ignore ?? []
    : [];
  assert(ignorePatterns.some((re) => re instanceof RegExp && re.test("/pay/abc")), "next.config.ts must ignore /pay/ logs");
  assert(
    ignorePatterns.some((re) => re instanceof RegExp && re.test("/api/v1/public/pay/abc")),
    "next.config.ts must ignore /api/v1/public/pay/ logs",
  );

  // Verify proxy.ts skips /pay/ and /verify/ before route-status lookup so raw token never hits URL logs
  const { readFileSync } = await import("node:fs");
  const proxySrc = readFileSync("proxy.ts", "utf8");
  assert(proxySrc.includes('pathname.startsWith("/pay/")'), "proxy.ts must exclude /pay/ from route-status requests");

  // Verify billing.payment_reminder category='billing', CTA path & live unpaid delivery works cleanly
  const { classifyNotificationCategory, notificationActionPath, buildInAppTitle } = await import("../packages/core/communications");
  assert.equal(classifyNotificationCategory("billing.payment_reminder"), "billing");
  assert.equal(
    notificationActionPath("billing.payment_reminder", { statement_id: statementMainId }),
    `/account/billing?statement=${statementMainId}`,
  );
  assert.notEqual(buildInAppTitle("billing.payment_reminder", "en-US"), "billing.payment_reminder");
  assert.notEqual(buildInAppTitle("billing.payment_reminder", "zh-CN"), buildInAppTitle("billing.payment_reminder", "en-US"));

  // Verify unpaid statement scheduled reminder delivers under category='billing' without exposing raw token
  const remOb = (
    await financeStaff.client.fetch(
      "/staff/billing/obligations",
      {
        org_id: custA.orgId,
        purpose: "packing_handling",
        amount_cents: 225,
        merchant_instance_id: merchantAId,
        legal_entity_id: leAId,
        description_en: "Unpaid reminder category test",
        description_zh: "未付账单分类通知测试",
      },
      "POST",
      201,
    )
  ).body.id;
  const remStmt = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [remOb] }, "POST", 201)).body.statement;
  await financeStaff.client.fetch(
    `/staff/billing/statements/${remStmt.id}/reminders/schedule`,
    { stages: [{ stage_code: "immediate", delay_hours: 0 }] },
    "POST",
    201,
  );
  await financeStaff.client.fetch("/staff/billing/reminders/run", {}, "POST", 200);
  for (let i = 0; i < 10; i++) {
    if (!(await workOnce())) break;
  }
  const deliveredRecip = (
    await pool.query<{ category: string; cta_path: string }>(
      `SELECT category, cta_path FROM notification_recipients WHERE recipient_user_id = $1 AND cta_path = $2`,
      [custA.userId, `/account/billing?statement=${remStmt.id}`],
    )
  ).rows[0];
  assert(deliveredRecip, "Live unpaid billing.payment_reminder must deliver to customer inbox");
  assert.equal(deliveredRecip.category, "billing");

  // Exact staffTabs contract preserved
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);

  // All 6 Wave 59 error codes localized distinctly in en-US and zh-CN
  for (const errCode of [
    "PAYMENT_LINK_INVALID",
    "PAYMENT_LINK_EXPIRED",
    "PAYMENT_LINK_REVOKED",
    "PAYMENT_LINK_SUPERSEDED",
    "PAYMENT_LINK_ALREADY_PAID",
    "PAYMENT_LINK_NOT_PAYABLE",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert.notEqual(en, localizeErrorCode("SERVER_ERROR", "en-US"));
    assert.notEqual(zh, localizeErrorCode("SERVER_ERROR", "zh-CN"));
    assert.notEqual(en, zh);
  }
});

test("T59-6: revoked during creation stores the merchant fact but never returns an old link or creates a second checkout",async()=>{
  const ob=(await financeStaff.client.fetch("/staff/billing/obligations",{
    org_id:custA.orgId, purpose:"packing_handling", amount_cents:496,merchant_instance_id:merchantAId,
    legal_entity_id:leAId,description_en:"Isolated checkout interrupted by customer",description_zh:"用户撤销支付链接",
  },"POST",201)).body;
  const {statement}=(await custA.client.fetch("/me/billing/statements",{obligation_ids:[ob.id]},"POST",201)).body;
  const issued=(await custA.client.fetch(`/me/billing/statements/${statement.id}/payment-links`,{purpose:"statement_checkout"},"POST",201)).body;
  const token=String(issued.payment_url).split("/pay/")[1]!;
  const path=`/public/pay/${token}`, accountPath=`/me/billing/statements/${statement.id}/checkout`;
  const ip="198.51.100.161";
  const opts={method:"POST" as const,body:{provider:"stripe"},ip,idempotencyKey:randomUUID()};
  const before=mockSessions.size;
  let bound="";
  const read=async()=> (await pool.query("SELECT id,provider_data,provider_ref FROM billing_payment_intents WHERE statement_id=$1",[statement.id])).rows;
  afterAcceptedCheckout=async(id)=>{
    const [row]=await read();
    assert(row && row.provider_data.checkout_link_id===issued.link.id && !row.provider_ref);
    assert(!JSON.stringify(row).includes(token));
    const {unseal}=await import("../packages/core/crypto");
    const template=unseal(Buffer.from(row.provider_data.checkout_request_enc,"base64url"));
    assert(!template.includes(token));
    assert.equal(mockSessions.get(id)?.success_url,appOrigin+path.replace("/public","")+"?checkout=success");
    const overlap=await custA.client.fetchRaw(accountPath,{provider:"stripe"});
    assert.equal(overlap.status,409);
    assert(!overlap.body.checkout_url);
    await custA.client.fetch(`/me/billing/payment-links/${issued.link.id}/revoke`,{reason:"Return to customer account instead"});
    bound=id;
  };
  const response=await publicRequest(path+"/checkout",opts);
  assert(bound);
  assert.equal(response.status,409);
  assert.equal(response.body.error.code,"PAYMENT_LINK_REVOKED");
  assert(!response.body.checkout_url);
  const rows=await read();
  assert.equal(rows.length,1);
  assert.equal(rows[0].provider_ref,bound);
  assert(!rows[0].provider_data.checkout_request_enc && !JSON.stringify(rows).includes(token));
  for(const key of [opts.idempotencyKey,randomUUID()]) {
    const again=await publicRequest(path+"/checkout",{...opts,idempotencyKey:key});
    assert.equal(again.status,409);
    assert.equal(again.body.error.code,"PAYMENT_LINK_REVOKED");
    assert(!again.body.checkout_url);
    assert.doesNotMatch(JSON.stringify(again.body),/provider_data|checkout_(?:request_enc|lease_until|link_id|submitted_at)/);
  }
  const view=await publicRequest(path,{ip});
  assert.equal(view.body.status,"revoked");
  assert(!view.body.checkout_url);
  assert(!JSON.stringify(view.body).includes(token));
  assert.equal(mockSessions.size,before+1);
  assert.equal((await pool.query("SELECT 1 FROM idempotency_keys WHERE scope=$1 AND response::text LIKE $2",["secondary-checkout:"+statement.id,"%"+token+"%"])).rowCount,0);
});

async function interruptedSignedCheckout() {
  const ob=(await financeStaff.client.fetch("/staff/billing/obligations",{
    org_id:custA.orgId,purpose:"packing_handling",amount_cents:497,merchant_instance_id:merchantAId,
    legal_entity_id:leAId,description_en:"Isolated reservation recovery",description_zh:"未提交预留恢复",
  },"POST",201)).body;
  const {statement}=(await custA.client.fetch("/me/billing/statements",{obligation_ids:[ob.id]},"POST",201)).body;
  const issue=async()=> {
    const r=(await custA.client.fetch(`/me/billing/statements/${statement.id}/payment-links`,{purpose:"statement_checkout"},"POST",201)).body;
    return {id:r.link.id,token:String(r.payment_url).split("/pay/")[1]!};
  };
  const first=await issue();
  const revoke=()=>custA.client.fetch(`/me/billing/payment-links/${first.id}/revoke`,{reason:"Customer withdrew link"});
  const pay=(token:string)=>publicRequest(`/public/pay/${token}/checkout`,{
    method:"POST",body:{provider:"stripe"},ip:"198.51.100.169",
  });
  const account=()=>custA.client.fetchRaw(`/me/billing/statements/${statement.id}/checkout`,{provider:"stripe"});
  const rows=async()=> (await pool.query(`SELECT id,state,provider_ref,checkout_stop_reason,
    provider_data ? 'checkout_submitted_at' AS submitted FROM billing_payment_intents WHERE statement_id=$1 ORDER BY created_at`,[statement.id])).rows;
  return {first,issue,revoke,pay,account,rows};
}

test("T59-7: only a never dispatched reservation on an inactive link can move to a valid link or its customer",async()=>{
  const {transaction}=await import("../packages/db");
  const {initiatePublicPaymentLinkCheckout}=await import("../packages/core/payment-links");
  for(const source of ["customer","new_link"]) {
    const f=await interruptedSignedCheckout();
    const before=mockSessions.size,key=randomUUID();
    const phase=(expected?:string)=>transaction(db=>initiatePublicPaymentLinkCheckout(db,f.first.token,
      {provider:"stripe"},key,sha256("isolated signed flow"),undefined,expected));
    const reserved=await phase(); // process stopped after the real authorization + reservation commit
    assert.equal(mockSessions.size,before);
    assert.equal((await f.account()).status,409,"Active original link is not abandoned");
    const replacement=source==="customer"?null:await f.issue();
    if(!replacement)await f.revoke();
    const result=replacement?await f.pay(replacement.token):await f.account();
    assert.equal(result.status,200,JSON.stringify(result.body));
    const [old,current]=await f.rows();
    assert.equal(old.id,reserved.intent.id);
    assert.equal(old.checkout_stop_reason,"unsubmitted_link_inactive");
    assert.equal(old.state,"canceled");
    assert(!old.submitted && !old.provider_ref);
    assert(current.provider_ref && current.submitted && old.id!==current.id);
    await assert.rejects(()=>phase(old.id),(err: {code:string})=>err.code=== (replacement?"PAYMENT_LINK_SUPERSEDED":"PAYMENT_LINK_REVOKED"));
    assert.equal((await f.pay(f.first.token)).status,409);
    assert.equal(mockSessions.size,before+1);
    assert.equal((await f.rows()).length,2);
  }
});

test("T59-8: revocation after dispatch never releases an unknown creation to another link or the customer",async()=>{
  const f=await interruptedSignedCheckout();
  const before=mockSessions.size;
  afterAcceptedCheckout=async()=>{throw new Error("Synthetic lost response")};
  assert.equal((await f.pay(f.first.token)).status,503);
  await f.revoke();
  const replacement=await f.issue();
  assert.equal((await f.pay(replacement.token)).status,409);
  assert.equal((await f.account()).status,409);
  const rows=await f.rows();
  assert.equal(rows.length,1);
  assert(rows[0].submitted && !rows[0].provider_ref && rows[0].state==="requires_payment");
  assert.equal(mockSessions.size,before+1);
});
