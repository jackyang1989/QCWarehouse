import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import Stripe from "stripe";
import sharp from "sharp";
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
const { workOnce } = await import("../packages/core/worker");
const { pool } = await import("../packages/db");
const { registerStripeClientFactory } = await import("../packages/core/payment-merchants");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KEY_A = "sk_test_wave39_alpha_0001";
const WHSEC_A = "whsec_wave39_alpha_0001";
const ACCT_A = "acct_wave39_alpha";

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
};

let seqCounter = 1;
const mockSessions = new Map<string, MockSession>();

registerStripeClientFactory(() => {
  return {
    accounts: {
      async retrieve() {
        return { id: ACCT_A };
      },
    },
    checkout: {
      sessions: {
        async create(params: Stripe.Checkout.SessionCreateParams) {
          const n = seqCounter++;
          const id = `cs_test_w39_${n}`;
          const pi = `pi_w39_${n}`;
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
          };
          mockSessions.set(id, sess);
          return sess;
        },
        async retrieve(id: string) {
          const sess = mockSessions.get(id);
          assert(sess, `Missing mock session ${id}`);
          return sess;
        },
        async expire(id: string) {
          const sess = mockSessions.get(id)!;
          sess.status = "expired";
          return sess;
        },
      },
    },
    paymentIntents: {
      async retrieve(piId: string) {
        const sess = [...mockSessions.values()].find((s) => s.payment_intent === piId)!;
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
    return { status: res.status, body: parsed, headers: res.headers };
  }

  async uploadOuterPhoto() {
    const png = await sharp({create:{width:16,height:16,channels:3,background:{r:210,g:225,b:240}}}).png().toBuffer();
    const form = new FormData();
    form.set("kind", "intake_outer");
    form.set("photo", new File([new Uint8Array(png)], "outer.png", {type:"image/png"}));
    const request = new Request(`${appOrigin}/api/v1/staff/media`, {
      method:"POST", body:form, headers:{
        cookie:[...this.jar].map(([k,v]) => k + "=" + v).join("; "),
        "x-csrf-token":this.jar.get("qcw_csrf")!, origin:appOrigin,
      },
    });
    const response = await handle(request, "/staff/media");
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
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

function makeCheckoutCompletedEvent(sess: MockSession, accountId: string): Stripe.Event {
  return {
    id: `evt_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    object: "event",
    api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000) - 5,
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

async function createIsolatedCustomer(
  email: string,
  orgName: string,
  recCode: string,
  verifiedEmail = true,
) {
  const userId = randomUUID();
  const orgId = randomUUID();
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en', 'active')`, [userId, orgName]);
  const emailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, ${verifiedEmail ? "now()" : "NULL"})`,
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

const fullAcks = {
  terms_accepted: true,
  scope_limitations_accepted: true,
  storage_policy_accepted: true,
  no_aql_certification_accepted: true,
};

let adminClient: Client;
let reviewerClient: Client;
let customerA: { userId: string; orgId: string; email: string; receivingCode: string };
let customerB: { userId: string; orgId: string; email: string; receivingCode: string };
let clientA: Client;
let clientB: Client;
let apparelCatId: string;
let tShirtId: string;
let merchantAId: string;

async function createVerifiedGuestInquiry(email: string, subject: string, resetRateLimit = true,
  serviceGroups?: Array<{group_id:string; service_type:string; product_type_code:string; base_qty:number}>) {
  if (resetRateLimit) {
    await pool.query(`DELETE FROM inquiry_verification_challenges`);
    await pool.query(`UPDATE inquiry_requests SET created_at = now() - interval '2 hours' WHERE created_at > now() - interval '1 hour'`);
  }
  const guest = new Client();
  const { body: verifyStart } = await guest.fetch("/public/inquiries/verify/start", { email }, "POST", 202);
  await guest.fetch(
    "/public/inquiries/verify/confirm",
    { challenge_id: verifyStart.challenge_id, code: verifyStart.demo_code },
    "POST",
    200,
  );
  const { body: inq } = await guest.fetch(
    "/public/inquiries/structured",
    {
      email,
      category_id: apparelCatId,
      inquiry_type: "over_online_limit",
      subject,
      ...(serviceGroups ? { service_groups: serviceGroups } : {}),
      description: "Custom bulk + >3 supplier side-by-side comparison requiring manual quote.",
      sample_count: 10,
      source_route: "/contact",
      locale: "en-US",
      verification_challenge_id: verifyStart.challenge_id,
    },
    "POST",
    201,
  );
  return { guest, inquiryId: inq.inquiry_id as string, publicNo: inq.public_no as string };
}

const approvedSpecialCheck = {
  label_zh:"门襟纽扣间距", label_en:"Placket button spacing",
  method_zh:"以直尺量前两颗纽扣中心间距", method_en:"Measure between the centers of the first two buttons.",
  result_type:"measurement", unit:"cm", requires_photo:true,
};

type QuoteFixture = { discountCents?: number; validUntilIso?: string; note?: string; specialScope?: boolean };

async function submitStructuredManualQuoteForReview(
  inquiryId: string,
  opts?: QuoteFixture,
) {
  const validUntil = opts?.validUntilIso ?? new Date(Date.now() + 7 * 86_400_000).toISOString();
  const { body: draft } = await adminClient.fetch(
    `/staff/admin/inquiries/${inquiryId}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "MQ_INSPECT_LINE",
          ...(opts?.specialScope ? {fulfillment_checks:[approvedSpecialCheck]} : {}),
          service_type: "inspection",
          product_type_code: "t_shirt",
          label_en: "Oversize Tee Batch Standard QC (6 pcs)",
          label_zh: "重磅T恤标准质检（6 件）",
          quantity: 6,
          unit_cents: 10000,
          amount_cents: 60000,
          is_manual_override: false,
        },
        {
          code: "MQ_COMPARE_5SUP",
          service_type: "custom_manual",
          product_type_code: "t_shirt",
          label_en: "5-Supplier Side-by-Side Comparison (4 pcs)",
          label_zh: "5 家供应商超在线上限横向对比（4 件）",
          quantity: 4,
          unit_cents: 10000,
          amount_cents: 40000,
          is_manual_override: true,
          override_reason: "Multi-supplier >3 compare manual pricing",
        },
      ],
      discount_cents: opts?.discountCents ?? 5000,
      manual_price_justification: "Combined custom compare bundle discount",
      scope_summary_en: "Combined 10-pc apparel QC + 5-supplier compare manual quote",
      scope_summary_zh: "10 件服装标准质检与超限对比人工综合报价",
      executable_capabilities: ["visual_defect_check", "measurement_tape"],
      exclusions_en: "Excludes destructive lab pull testing.",
      exclusions_zh: "不含破坏性拉力测试。",
      turnaround_business_days: 4,
      terms_conditions_en: "Work begins upon warehouse intake check-in.",
      terms_conditions_zh: "全件到仓点收后 4 个工作日内完成。",
      internal_cost_note: "CONFIDENTIAL_INTERNAL_COST_999",
      valid_until: validUntil,
    },
    "POST",
    201,
  );
  const { body: sub } = await adminClient.fetch(
    `/staff/admin/manual-quotes/${draft.quote.id}/submit`,
    { expected_revision: draft.quote.revision },
    "POST",
    200,
  );
  return sub.quote;
}

async function issueStructuredManualQuote(inquiryId: string, opts?: QuoteFixture) {
  const quote = await submitStructuredManualQuoteForReview(inquiryId, opts);
  const { body: sent } = await reviewerClient.fetch(
    `/staff/admin/manual-quotes/${quote.id}/approve-send`,
    { expected_revision: quote.revision, note: opts?.note ?? "SoD verified manual quote" },
    "POST",
    200,
  );
  return sent;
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
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "finance@qcw.test"],
  ]);

  adminClient = new Client();
  await adminClient.loginWithMfa("admin@qcw.test", true);
  await adminClient.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await adminClient.fetch(
    "/staff/admin/capabilities",
    { code: "measurement_tool", method: "calibrated_tape_ruler" },
    "POST",
    200,
  );
  reviewerClient = new Client();
  await reviewerClient.loginWithMfa("reviewer@qcw.test", true);
  await reviewerClient.fetch(`/staff/admin/capabilities/${capTool.body.id}/approve`, {}, "POST", 200);

  const { body: modList } = await adminClient.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    {
      ids: modList.items.map((m: { id: string }) => m.id),
      public_sellable: true,
      note: "Publish modules for Wave 39",
    },
    "POST",
    200,
  );

  const { body: mtList } = await adminClient.fetch("/staff/admin/measurement-templates");
  await reviewerClient.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    {
      ids: (mtList.templates ?? []).map((t: { id: string }) => t.id),
      note: "Publish measurement templates for Wave 39",
    },
    "POST",
    200,
  );

  const { body: ptList } = await adminClient.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items
    .filter((p: { category_slug: string }) => p.category_slug === "apparel")
    .map((p: { id: string }) => p.id);
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    {
      ids: apparelPts,
      public_sellable: true,
      note: "Publish apparel product types for Wave 39",
    },
    "POST",
    200,
  );

  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book);
  await adminClient.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "wave39 seed" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "wave39 publish" }, "POST", 200);

  apparelCatId = (await pool.query<{ id: string }>(`SELECT id FROM categories WHERE slug = 'apparel' LIMIT 1`)).rows[0]!.id;
  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;

  const leA = await adminClient.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W39-A",
      entity_type: "company",
      public_trade_name: "QCW Wave 39 HK",
      legal_name: "QCW Wave 39 HK Ltd",
      jurisdiction: "HK",
      registration_no: "BR-HK-W39-0001",
      contact_email: "alpha-w39@qcw.test",
      service_address: "Suite 39, Central, Hong Kong",
    },
    "POST",
    201,
  );
  const leAId = leA.body.id as string;
  await adminClient.fetch(
    `/staff/admin/legal-entities/${leAId}/activate`,
    { is_default_for_new_orders: true, reason: "Activate Legal Entity A for Wave 39" },
    "POST",
    200,
  );

  const mA = await adminClient.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w39-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leAId,
      external_account_id: ACCT_A,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****3901",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantAId = mA.body.id as string;
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "secret_key", secret_value: KEY_A });
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_A });

  for (const kind of ["terms", "privacy", "restricted_items", "report_notice"] as const) {
    const dt = await adminClient.fetch(
      "/staff/admin/terms",
      {
        kind,
        version: `2026.12-${randomUUID().slice(0, 6)}`,
        content_md: `# QC Warehouse ${kind} Policy\nWave 39 terms ${kind}.`,
      },
      "POST",
      201,
    );
    await adminClient.fetch(`/staff/admin/terms/${dt.body.id}/publish`, {});
  }

  // Ensure non-demo warehouse address exists for QCW_DEMO="0" settlement -> Send Your Items unlock
  await pool.query(`UPDATE warehouse_addresses SET is_default = false, active = false WHERE is_default = true`);
  await pool.query(
    `INSERT INTO warehouse_addresses (id, address_zh, address_en, contact_name, contact_phone, active, is_default)
     VALUES ($1, '广东省佛山市南海区桂城街道华南质检1号仓', 'Bay 1, South China QC Hub, Foshan', 'QCW Hub 1', '13800007777', true, true)`,
    [randomUUID()],
  );

  customerA = await createIsolatedCustomer(`w39-cust-a-${randomUUID().slice(0, 6)}@qcw.test`, "Wave39 Customer A", `QCW-W39A-${randomUUID().slice(0, 4).toUpperCase()}`);
  customerB = await createIsolatedCustomer(`w39-cust-b-${randomUUID().slice(0, 6)}@qcw.test`, "Wave39 Customer B", `QCW-W39B-${randomUUID().slice(0, 4).toUpperCase()}`);
  clientA = new Client();
  await clientA.loginWithMfa(customerA.email, true);
  clientB = new Client();
  await clientB.loginWithMfa(customerB.email, true);
});

after(async () => {
  registerStripeClientFactory(null);
  await pool.end();
});

// Preserve the buyer's signed intake condition while exercising the later shipping choice.
// The original scope here is one designated QC unit per selected line, not the whole shipment.
async function receiveQuotedSamples(
  receiver: Client, orderId: string, selectedLines: string[], expectedTotal: number, acceptedTerms: string,
) {
  const contract = async () => (await pool.query(
    `SELECT c.quote_version,c.accepted_snapshot_hash,v.snapshot_hash,v.snapshot->>'terms_conditions_zh' terms,
            md5(o.submission_snapshot::text) frozen_order,md5(c.accepted_scope_snapshot::text) claim_scope
       FROM orders o JOIN structured_manual_quote_claims c ON c.converted_order_id=o.id AND c.org_id=o.org_id
       JOIN structured_manual_quote_versions v ON v.id=c.quote_version_id AND v.quote_id=c.quote_id AND v.version=c.quote_version
      WHERE o.id=$1 AND o.paid_at IS NOT NULL AND c.payment_status='paid'`, [orderId])).rows[0]!;
  const signed = await contract();
  assert.equal(signed.terms, acceptedTerms);
  const route = `/orders/${orderId}`;
  const {body:ctx} = await clientA.fetch(route + "/send-items");
  assert.equal(ctx.preferences.batch_choice, null);
  const {body:choice} = await clientA.fetch(route + "/send-items/preferences", {
    batch_delivery_mode:"independent_first", allow_partial_batch_inspection:true,
    confirm_batch_choice:true, expected_batch_choice_revision:ctx.preferences.batch_choice_revision,
  });
  assert.equal(choice.batch_choice, "independent_first");
  assert.equal(choice.batch_choice_revision, ctx.preferences.batch_choice_revision + 1);
  assert(choice.batch_choice_at);

  const {rows:lines} = await pool.query<{id:string; quantity:number; group_id:string}>(
    "SELECT id,quantity,options->>'service_group_id' group_id FROM order_lines WHERE order_id=$1 ORDER BY id", [orderId]);
  assert.equal(lines.reduce((n,l) => n + l.quantity, 0), expectedTotal);
  const cartons = [
    ...selectedLines.map(id => ({line:lines.find(l => l.id === id)!, qty:1, select:true})),
    ...lines.map(line => ({line, qty:line.quantity - Number(selectedLines.includes(line.id)), select:false})),
  ].filter(c => c.qty > 0);
  const parcels = cartons.map(({line,qty}) => ({
    tracking_no:"YT39" + randomUUID().replaceAll("-","").slice(0,14).toUpperCase(),
    carrier_code:"yto", service_group_ids:[line.group_id], expected_parcel_qty:qty,
  }));
  const {body:registered} = await clientA.fetch(route + "/parcels", {parcels}, "POST", 201);
  assert.equal(registered.parcels.length, cartons.length);
  const {body:afterRegistration} = await clientA.fetch(route + "/send-items");
  assert.equal(afterRegistration.preferences.batch_choice, "independent_first");
  assert.equal(afterRegistration.preferences.batch_choice_revision, choice.batch_choice_revision);
  assert.equal(afterRegistration.preferences.batch_choice_at, choice.batch_choice_at);
  const {rows:[locations]} = await pool.query(`SELECT
    (SELECT id FROM storage_locations WHERE code='R-01' AND active) receiving,
    (SELECT id FROM storage_locations WHERE code='S-01' AND active) storage`);
  assert(locations.receiving && locations.storage);

  const plans = new Map<string, {id:string; itemId:string; key:string}>();
  const progress = async () => (await pool.query(`SELECT count(*)::int AS identified,
      count(*) FILTER (WHERE w.label_readback_required AND w.label_readback_verified_at IS NOT NULL)::int AS verified,
      max(w.label_readback_verified_at) AS latest
    FROM order_lines l JOIN order_line_item_links a ON a.order_line_id=l.id AND a.unlinked_at IS NULL
    JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=l.org_id
    WHERE l.order_id=$1 AND w.identity_state='identified' AND w.identified_at IS NOT NULL`, [orderId])).rows[0]!;
  async function assertBlocked(lineId: string) {
    const plan = plans.get(lineId)!;
    const state = async () => (await pool.query(`SELECT o.state,o.revision,o.sampled_receipt_verified_at,
        o.samples_ready_at,o.sla_due_at,p.status,p.selected_qty,
        (SELECT count(*)::int FROM compiled_task_batches WHERE order_id=o.id) AS batches,
        (SELECT count(*)::int FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id WHERE l.order_id=o.id) AS tasks,
        (SELECT count(*)::int FROM outbox_events WHERE type='sampling.batch_compiled' AND payload->>'order_id'=o.id::text) AS emitted
      FROM orders o JOIN sampling_plan_versions p ON p.order_id=o.id WHERE o.id=$1 AND p.id=$2`,
      [orderId,plan.id])).rows[0]!;
    const before = await state();
    assert.equal(before.state, "awaiting_samples");
    assert.equal(before.status, "locked");
    assert.equal(before.selected_qty, 1);
    assert.equal(before.sampled_receipt_verified_at, null);
    assert.equal(before.batches, 0);
    assert.equal(before.tasks, 0);
    assert.equal(before.emitted, 0);
    const {body:denied} = await receiver.fetch(`/staff/sampling-plans/${plan.id}/compile`, {}, "POST", 409, plan.key);
    assert.equal(denied.error.code, "ORDER_GATE_UNSATISFIED");
    assert.deepEqual(await state(), before, "A premature compile must roll back the plan, order, tasks, batch and event.");
  }

  for (const [i,{line,qty,select}] of cartons.entries()) {
    const {body:pkg} = await receiver.fetch("/staff/receiving/check-in", {
      tracking_no:parcels[i]!.tracking_no, carrier_code:"yto", location_id:locations.receiving,
      outer_condition:"intact", outer_media_ids:[await receiver.uploadOuterPhoto()],
    }, "POST", 201);
    assert.equal(pkg.advice_id, registered.parcels[i].advice_id);
    const {body:unpacked} = await receiver.fetch(`/staff/receiving/packages/${pkg.id}/unpack`, {
      revision:pkg.revision, batch_units:{quantity:qty, location_id:locations.storage}, complete_unpack:true,
    }, "POST", 201);
    const items = unpacked.items as Array<{id:string; code:string}>;
    assert.equal(items.length, qty);
    const {body:identified} = await receiver.fetch(`/staff/packages/${pkg.id}/identify`, {
      revision:unpacked.revision, mode:"same_scope_batch", item_ids:items.map(item => item.id),
      order_line_id:line.id, service_group_id:line.group_id, auto_create_print_job:true, require_label_readback:true,
    });
    assert.equal(identified.label_readback_required, true);
    if (i === cartons.length - 1) {
      const pending = await progress();
      assert.equal(pending.identified, expectedTotal);
      assert.equal(pending.verified, expectedTotal - qty);
      await assertBlocked(selectedLines[0]!); // All cartons present, but the last mandatory labels are unread.
    }
    await receiver.fetch("/staff/receiving/readback", {
      print_job_id:identified.print_job.job.id, scanned_codes:items.map(item => item.code),
    });
    if (select) {
      const itemId = items[0]!.id;
      const {body:{plan}} = await receiver.fetch("/staff/sampling-plans/lock", {
        order_id:orderId, order_line_id:line.id, selection_method:"designated_samples",
        designated_item_ids:[itemId], allow_partial_batch:true,
      }, "POST", 201);
      plans.set(line.id, {id:plan.id, itemId, key:randomUUID()});
      assert.equal((await progress()).verified, i + 1);
      await assertBlocked(line.id); // Both the customer and operator requested a partial batch.
    }
  }

  const received = await progress();
  assert.equal(received.verified, expectedTotal);
  assert(received.latest);
  const results = new Map<string, {itemId:string; compiled:{tasks:{id:string}[];compiled_batch:{id:string}}}>();
  assert.equal(plans.size, selectedLines.length);
  for (const [lineId,plan] of plans) {
    const {body:compiled} = await receiver.fetch(`/staff/sampling-plans/${plan.id}/compile`, {}, "POST", 200, plan.key);
    assert.equal(compiled.tasks.length, 1);
    assert.equal(compiled.compiled_batch.compiled_qty, 1);
    const {rows:[task]} = await pool.query(`SELECT a.item_id,o.sampled_receipt_verified_at
      FROM inspection_tasks t JOIN order_line_item_links a ON a.id=t.assignment_id
      JOIN order_lines l ON l.id=t.order_line_id JOIN orders o ON o.id=l.order_id
      WHERE t.id=$1 AND t.order_line_id=$2 AND o.id=$3`, [compiled.tasks[0].id,lineId,orderId]);
    assert.equal(task.item_id, plan.itemId);
    assert.equal(task.sampled_receipt_verified_at.toISOString(), received.latest.toISOString());
    results.set(lineId, {itemId:plan.itemId, compiled});
  }
  assert.deepEqual(await contract(), signed, "Receipt and a later shipping choice must not rewrite the accepted quote.");
  return results;
}

test("T39-1 (PUB-11): Guest inquiry -> verified identity claim -> idempotent order -> Stripe webhook settlement -> Send Your Items unlock", async () => {
  const inq = await createVerifiedGuestInquiry(customerA.email, "T39-1 Oversized & 5-Supplier Compare");
  const sent = await issueStructuredManualQuote(inq.inquiryId, { discountCents: 5000,specialScope:true });
  const token = sent.guest_view_token as string;
  const quoteId = sent.quote.id as string;

  // Repeated GET on both public and authenticated preview have ZERO DB side effects & never leak internal_cost_note
  const anon = new Client();
  const beforeOrders = (await pool.query<{ c: number }>(`SELECT count(*)::int c FROM orders`)).rows[0]!.c;
  const pubRes = await anon.fetch(`/public/manual-quotes/${token}`);
  assert.equal(pubRes.body.can_claim_into_order, false);
  assert.equal(pubRes.body.is_formal_order, false);
  assert.deepEqual(pubRes.body.line_items[0].fulfillment_checks,[approvedSpecialCheck]);
  assert(!JSON.stringify(pubRes.body).includes("CONFIDENTIAL_INTERNAL_COST_999"));

  const authPrev1 = await clientA.fetch(`/me/manual-quotes/preview?token=${encodeURIComponent(token)}`);
  const authPrev2 = await clientA.fetch(`/me/manual-quotes/preview?token=${encodeURIComponent(token)}`);
  assert.equal(authPrev1.body.quote.id, quoteId);
  assert.equal(authPrev2.body.quote.can_accept, true);
  assert(!JSON.stringify(authPrev1.body).includes("CONFIDENTIAL_INTERNAL_COST_999"));

  const afterPreviewOrders = (await pool.query<{ c: number }>(`SELECT count(*)::int c FROM orders`)).rows[0]!.c;
  assert.equal(afterPreviewOrders, beforeOrders);

  // Accept quote inside QCW_DEMO="0" so Stripe Checkout Session uses Merchant A credentials
  let orderId = "";
  let orderPublicNo = "";
  let chargeItemId = "";
  let attemptId = "";

  process.env.QCW_DEMO = "0";
  try {
    const acceptRes = await clientA.fetch("/me/manual-quotes/accept", {
      token,
      expected_version: 1,
      acknowledgements: fullAcks,
      report_locale_set: ["en-US", "zh-CN"],
      primary_report_locale: "zh-CN",
      channel: "stripe",
      customer_notes: "T39-1 custom compare conversion",
    });
    assert.equal(acceptRes.body.already_claimed, false);
    assert.equal(acceptRes.body.state, "requires_payment");
    assert.equal(acceptRes.body.merchant_instance_id, merchantAId);
    assert(String(acceptRes.body.checkout_url).startsWith("https://checkout.stripe.com/c/pay/"));

    orderId = acceptRes.body.order_id;
    orderPublicNo = acceptRes.body.order_public_no;
    chargeItemId = acceptRes.body.charge_item_id;
    attemptId = acceptRes.body.attempt_id;

    // Repeated POST /me/manual-quotes/accept even with new Idempotency-Key returns same order & charge (0 duplicate orders!)
    const replay = await clientA.fetch("/me/manual-quotes/accept", {
      quote_id: quoteId,
      expected_version: 1,
      acknowledgements: fullAcks,
      channel: "stripe",
    });
    assert.equal(replay.body.already_claimed, true);
    assert.equal(replay.body.order_id, orderId);
    assert.equal(replay.body.charge_item_id, chargeItemId);

    const orderCountForQuote = (
      await pool.query<{ c: number }>(`SELECT count(*)::int c FROM orders WHERE structured_manual_quote_id = $1`, [quoteId])
    ).rows[0]!.c;
    assert.equal(orderCountForQuote, 1);

    // Send Your Items MUST stay locked BEFORE webhook payment confirmation
    const prePaySendItems = await clientA.fetch(`/orders/${orderId}/send-items`);
    assert.equal(prePaySendItems.body.unlocked, false);

    // Fire signed Stripe checkout.session.completed webhook on Merchant A
    const pRow = (await pool.query<{ provider_ref: string }>(`SELECT provider_ref FROM payments WHERE id = $1`, [attemptId])).rows[0]!;
    const sess = mockSessions.get(pRow.provider_ref)!;
    sess.status = "complete";
    sess.payment_status = "paid";
    await postSignedWebhook("/webhooks/stripe/stripe-w39-a", makeCheckoutCompletedEvent(sess, ACCT_A), WHSEC_A, 200);
  } finally {
    process.env.QCW_DEMO = "1";
  }

  // Verify formal order activation, exact allocations (total = 95000 = 100000 - 5000), claim = paid, inquiry = converted
  const payCtx = await clientA.fetch(`/orders/${orderId}/payment-context`);
  assert.equal(payCtx.body.order.state, "awaiting_samples");
  assert(payCtx.body.order.paid_at);
  assert.equal(payCtx.body.commercial_snapshot.source, "structured_manual_quote");
  assert.equal(payCtx.body.allocations.length, 2);
  const allocSum = (payCtx.body.allocations as Array<{ allocated_cents: number }>).reduce(
    (s, r) => s + Number(r.allocated_cents),
    0,
  );
  assert.equal(allocSum, 95000);

  const claimRow = (
    await pool.query<{ payment_status: string; paid_at: string | null }>(
      `SELECT payment_status, paid_at FROM structured_manual_quote_claims WHERE quote_id = $1`,
      [quoteId],
    )
  ).rows[0]!;
  assert.equal(claimRow.payment_status, "paid");
  assert(claimRow.paid_at);

  const inqRow = (await pool.query<{ status: string }>(`SELECT status FROM inquiry_requests WHERE id = $1`, [inq.inquiryId])).rows[0]!;
  assert.equal(inqRow.status, "converted");

  // Expected items created (6 + 4 = 10 items) and Send Your Items UNLOCKED with group short codes!
  const expCount = (
    await pool.query<{ c: number }>(
      `SELECT count(*)::int c FROM expected_items ei JOIN order_lines ol ON ol.id = ei.order_line_id WHERE ol.order_id = $1`,
      [orderId],
    )
  ).rows[0]!.c;
  assert.equal(expCount, 10);

  const sendItemsCtx = await clientA.fetch(`/orders/${orderId}/send-items`);
  assert.equal(sendItemsCtx.body.unlocked, true);
  assert.equal(sendItemsCtx.body.order.public_no, orderPublicNo);
  assert.equal(sendItemsCtx.body.service_groups.length, 2);
  assert.equal(sendItemsCtx.body.service_groups[0].group_short_code, `${orderPublicNo}-G1`);
  assert.equal(sendItemsCtx.body.service_groups[1].group_short_code, `${orderPublicNo}-G2`);

  const {rows:[specialLine]} = await pool.query(
    `SELECT ol.id,ol.org_id,ol.attributes,ol.template_version_id,tv.template_key
       FROM order_lines ol JOIN template_versions tv ON tv.id=ol.template_version_id
      WHERE ol.order_id=$1 AND ol.attributes->>'manual_quote_line_code'='MQ_INSPECT_LINE'`,[orderId]);
  assert.equal(specialLine.attributes.product_type_code, "t_shirt");
  assert.equal(specialLine.template_key, "apparel-tops-inspection");
  assert.deepEqual(specialLine.attributes.special_inspection_checks,[approvedSpecialCheck]);
  const receiver = new Client();
  const inspector = new Client();
  await receiver.loginWithMfa("receiving@qcw.test");
  await inspector.loginWithMfa("inspector@qcw.test");
  const {rows:[operator]} = await pool.query("SELECT user_id FROM user_emails WHERE normalized_email='inspector@qcw.test'");
  const intake = await receiveQuotedSamples(receiver, orderId, [specialLine.id], 10, "全件到仓点收后 4 个工作日内完成。");
  const {itemId, compiled} = intake.get(specialLine.id)!;
  assert.equal((await pool.query("SELECT batch_sla_days FROM compiled_task_batches WHERE id=$1",
    [compiled.compiled_batch.id])).rows[0]!.batch_sla_days, 4);
  const taskPath = `/staff/inspection-tasks/${compiled.tasks[0].id}`;
  const {body:task} = await inspector.fetch(taskPath);
  assert.equal(task.template_version_id, specialLine.template_version_id);
  assert.equal(task.content.subcategory, "tops");
  const attempts = task.content.measurement_policy.attempts;
  assert.equal(attempts, 2, "The approved tops template requires two readings for each numeric check");
  const check = task.content.checks.find((item:any) => item.key === "m11_1");
  assert.equal(check.type, "number");
  assert.equal(check.method,approvedSpecialCheck.method_en);
  assert.equal(check.unit,"cm");
  const {body:started} = await inspector.fetch(`${taskPath}/start`,{revision:task.revision});
  let rev = started.revision;
  const observation = {item_key:check.key,component:"main",attempt:1,status:"RECORDED",method:check.method,typed_value:4.2,unit:"cm",is_final:true};
  await inspector.fetch(`${taskPath}/results`,{revision:rev,results:[{...observation,unit:"mm"}]},"PUT",422);

  async function attachFixture(shotCode?:string) {
    const id = randomUUID();
    await pool.query(`INSERT INTO media_assets(id,org_id,task_id,item_id,kind,object_key,mime,size_bytes,sha256,status,uploaded_by,component,shot_code)
      VALUES($1,$2,$3,$4,'shot',$5,'image/jpeg',1024,$6,'ready',$7,'main',$8)`,
      [id,specialLine.org_id,task.id,itemId,`manual-test/${id}.jpg`,sha256(id),operator.user_id,shotCode ?? null]);
    return id;
  }
  for (const shot of task.content.shots) {
    if (shot.required) await attachFixture(shot.code);
  }
  const baseResults = await Promise.all(task.content.checks.filter((base:any) => base.key !== check.key).map(async (base:any) => ({
    item_key:base.key,component:base.component ?? "main",attempt:1,status:"RECORDED",method:base.method,is_final:true,
    typed_value:base.type === "number" ? 10 : base.type === "boolean" ? true : "Inspected on the test item.",
    ...(base.unit ? {unit:base.unit} : {}),
    ...(base.evidence ? {evidence_ids:[await attachFixture()]} : {}),
  })));
  const {body:saved} = await inspector.fetch(`${taskPath}/results`,{revision:rev,results:[...baseResults,observation]},"PUT",200);
  rev = saved.revision;
  const {body: singleReading} = await inspector.fetch(`${taskPath}/submit`,{revision:rev},"POST",409);
  assert.equal(singleReading.error.code, "INSPECTION_INCOMPLETE");
  assert.match(singleReading.error.message, /at least 2 measurement attempts for Front Body Length HPS/);

  // Spec 8.7: two in-tolerance readings keep the first value. This also applies
  // to the approved numeric M11 check; its photo is still missing at this step.
  const readings = task.content.checks.filter((item:any) => item.type === "number").map((item:any) => ({
    item_key:item.key, component:item.component ?? "main", attempt:attempts, status:"RECORDED",
    method:item.method, unit:item.unit, typed_value:item.key === check.key ? 4.3 : item.unit === "g" ? 11 : 10.1, is_final:false,
  }));
  assert(readings.some((row:any) => row.item_key === check.key));
  const {body: measured} = await inspector.fetch(`${taskPath}/results`,{revision:rev,results:readings},"PUT",200);
  rev = measured.revision;
  const {body: missingPhoto} = await inspector.fetch(`${taskPath}/submit`,{revision:rev},"POST",409);
  assert.equal(missingPhoto.error.code, "INSPECTION_INCOMPLETE");
  assert.match(missingPhoto.error.message, /Attach required evidence photo for Placket button spacing/);
  const evidence = await attachFixture();
  const {body:completed} = await inspector.fetch(`${taskPath}/results`,{revision:rev,results:[{...observation,evidence_ids:[evidence]}]},"PUT",200);
  await inspector.fetch(`${taskPath}/submit`,{revision:completed.revision});
  const freeze = (status:number, batch?:string) => inspector.fetch("/staff/reports/business/freeze",
    {order_line_id:specialLine.id,report_kind:"product_inspection",...(batch ? {compiled_batch_id:batch} : {})},"POST",status);
  await freeze(422);
  const {body:frozen} = await freeze(201,compiled.compiled_batch.id);
  assert.deepEqual(frozen.fact_version.facts.visual_observations[0].photos,[{evidence_id:evidence,original_sha256:sha256(evidence)}]);
  assert.equal(frozen.fact_version.facts.visual_observations[0].observed,4.2);

  // DB Immutability trigger on structured_manual_quote_claims
  await assert.rejects(
    () => pool.query(`DELETE FROM structured_manual_quote_claims WHERE quote_id = $1`, [quoteId]),
    /cannot be deleted/,
  );
  await assert.rejects(
    () =>
      pool.query(`UPDATE structured_manual_quote_claims SET accepted_snapshot_hash = 'tampered' WHERE quote_id = $1`, [quoteId]),
    /cannot be modified/,
  );
  await assert.rejects(
    () =>
      pool.query(`UPDATE structured_manual_quote_claims SET payment_status = 'awaiting_payment' WHERE quote_id = $1`, [quoteId]),
    /cannot revert payment_status/,
  );
});

test("T39-2: Identity verification boundary blocks wrong account token hijacking and unverified emails", async () => {
  const inq = await createVerifiedGuestInquiry(customerA.email, "T39-2 Identity Guard");
  const sent = await issueStructuredManualQuote(inq.inquiryId);
  const token = sent.guest_view_token as string;
  const quoteId = sent.quote.id as string;

  // Rival Customer B cannot preview or accept Customer A's token!
  const bPrev = await clientB.fetch(`/me/manual-quotes/preview?token=${encodeURIComponent(token)}`, undefined, "GET", 403);
  assert.equal(bPrev.body.error.code, "MANUAL_QUOTE_IDENTITY_MISMATCH");

  const bAccept = await clientB.fetch(
    "/me/manual-quotes/accept",
    { token, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    403,
  );
  assert.equal(bAccept.body.error.code, "MANUAL_QUOTE_IDENTITY_MISMATCH");

  // Unverified matching-email user cannot claim either!
  const unverifiedEmail = `w39-unverified-${randomUUID().slice(0, 6)}@qcw.test`;
  const unvInq = await createVerifiedGuestInquiry(unverifiedEmail, "T39-2 Unverified Claimant");
  const unvSent = await issueStructuredManualQuote(unvInq.inquiryId);
  const attackerPrimary = `w39-attacker-${randomUUID().slice(0, 6)}@qcw.test`;
  const unvAcct = await createIsolatedCustomer(attackerPrimary, "Unverified Claimant Org", `QCW-UNV-${randomUUID().slice(0, 4)}`, true);
  // Attach unverifiedEmail as unverified, login_disabled secondary email on attacker's account
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, false, false, NULL)`,
    [randomUUID(), unvAcct.userId, unverifiedEmail, unverifiedEmail],
  );
  const unvClient = new Client();
  await unvClient.loginWithMfa(attackerPrimary, true);
  await unvClient.fetch(
    `/me/manual-quotes/preview?token=${encodeURIComponent(unvSent.guest_view_token)}`,
    undefined,
    "GET",
    403,
  );
  await unvClient.fetch(
    "/me/manual-quotes/accept",
    { token: unvSent.guest_view_token, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    403,
  );

  // Customer A claims -> inquiry & quote now org-bound; Customer B gets 404 by ID & 403 by token
  await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: quoteId,
    expected_version: 1,
    acknowledgements: fullAcks,
    initiate_payment: false,
  });
  await clientB.fetch(`/me/manual-quotes/${quoteId}`, undefined, "GET", 404);
  await clientB.fetch(`/me/manual-quotes/preview?token=${encodeURIComponent(token)}`, undefined, "GET", 403);
});

test("T39-3 (PUB-12): Superseded v1, wrong version, expired, declined, withdrawn & unpaid order cancel -> re-quote", async () => {
  // 1. Superseded v1 & Version Mismatch on v2
  const inq = await createVerifiedGuestInquiry(customerA.email, "T39-3 PUB-12 Branch Coverage");
  const q1 = await issueStructuredManualQuote(inq.inquiryId);
  const q2 = await issueStructuredManualQuote(inq.inquiryId);

  const supErr = await clientA.fetch(
    "/me/manual-quotes/accept",
    { token: q1.guest_view_token, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(supErr.body.error.code, "QUOTE_SUPERSEDED");

  const verErr = await clientA.fetch(
    "/me/manual-quotes/accept",
    { token: q2.guest_view_token, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(verErr.body.error.code, "QUOTE_VERSION_MISMATCH");

  // 2. Customer declines q2 explicitly -> cannot accept afterwards (409 QUOTE_DECLINED)
  const declRes = await clientA.fetch(`/me/manual-quotes/${q2.quote.id}/decline`, { reason: "Waiting on factory" });
  assert.equal(declRes.body.status, "declined");
  const declAcc = await clientA.fetch(
    "/me/manual-quotes/accept",
    { token: q2.guest_view_token, expected_version: 2, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(declAcc.body.error.code, "QUOTE_DECLINED");

  // 3. Staff withdraws quote -> 409 QUOTE_WITHDRAWN
  const inqW = await createVerifiedGuestInquiry(customerA.email, "T39-3 Withdraw Test");
  const qW = await issueStructuredManualQuote(inqW.inquiryId);
  await adminClient.fetch(
    `/staff/admin/manual-quotes/${qW.quote.id}/withdraw`,
    { expected_revision: qW.quote.revision, reason: "Pricing error corrected offline" },
    "POST",
    200,
  );
  const witAcc = await clientA.fetch(
    "/me/manual-quotes/accept",
    { quote_id: qW.quote.id, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(witAcc.body.error.code, "QUOTE_WITHDRAWN");

  // 4. Expired quote -> 409 QUOTE_EXPIRED
  const inqE = await createVerifiedGuestInquiry(customerA.email, "T39-3 Expired Test");
  const qE = await issueStructuredManualQuote(inqE.inquiryId);
  await pool.query(`UPDATE structured_manual_quotes SET valid_until = now() - interval '1 hour' WHERE id = $1`, [qE.quote.id]);
  const expAcc = await clientA.fetch(
    "/me/manual-quotes/accept",
    { quote_id: qE.quote.id, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(expAcc.body.error.code, "QUOTE_EXPIRED");

  // 5. Unpaid order cancelled -> claim becomes 'cancelled', cannot resurrect cancelled quote, staff can issue fresh quote
  const inqC = await createVerifiedGuestInquiry(customerA.email, "T39-3 Cancel & Re-Quote");
  const qC1 = await issueStructuredManualQuote(inqC.inquiryId);
  const accC1 = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: qC1.quote.id,
    expected_version: 1,
    acknowledgements: fullAcks,
    initiate_payment: false,
  });
  const replacement = await submitStructuredManualQuoteForReview(inqC.inquiryId);
  const blockedIssue = await reviewerClient.fetch(
    `/staff/admin/manual-quotes/${replacement.id}/approve-send`,
    { expected_revision: replacement.revision },
    "POST",
    409,
  );
  assert.equal(blockedIssue.body.error.code, "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED");
  assert.deepEqual((await pool.query(
    `SELECT c.payment_status, ch.voided_at, q.status AS new_status,
            (SELECT count(*)::int FROM structured_manual_quote_versions WHERE quote_id=q.id) AS new_versions,
            (SELECT count(*)::int FROM structured_manual_quote_claims WHERE inquiry_id=c.inquiry_id) AS claims
       FROM structured_manual_quote_claims c
       JOIN charge_items ch ON ch.id=c.initial_charge_item_id
       JOIN structured_manual_quotes q ON q.id=$2
      WHERE c.quote_id=$1`, [qC1.quote.id, replacement.id]
  )).rows[0], {
    payment_status: "awaiting_payment", voided_at: null, new_status: "in_review", new_versions: 0, claims: 1,
  });

  const cancelledOrderRow = (
    await pool.query<{ revision: number }>(`SELECT revision FROM orders WHERE id = $1`, [accC1.body.order_id])
  ).rows[0]!;
  await clientA.fetch(`/orders/${accC1.body.order_id}/cancel`, { revision: cancelledOrderRow.revision }, "POST", 200);

  const cancelledClaim = (
    await pool.query<{ payment_status: string }>(
      `SELECT payment_status FROM structured_manual_quote_claims WHERE quote_id = $1`,
      [qC1.quote.id],
    )
  ).rows[0]!;
  assert.equal(cancelledClaim.payment_status, "cancelled");
  const abandonedMqCart = (
    await pool.query<{ status: string }>(
      `SELECT status FROM commerce_carts WHERE source_manual_quote_id = $1`,
      [qC1.quote.id],
    )
  ).rows[0]!;
  assert.equal(abandonedMqCart.status, "abandoned");

  await clientA.fetch(
    "/me/manual-quotes/accept",
    { quote_id: qC1.quote.id, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );

  // Only the existing in-review replacement is issued after confirmed cancellation.
  const {body: qC2} = await reviewerClient.fetch(
    `/staff/admin/manual-quotes/${replacement.id}/approve-send`,
    { expected_revision: replacement.revision }, "POST", 200,
  );

  // Synthetic provider observation: a pending attempt is learned after issuance.
  // No gateway call, fund movement, or historical data. It must block the new
  // conversion even though its old local order/charge are already cancelled.
  const attempt = await pool.query<{id:string}>(
    `insert into payments(id,charge_item_id,provider,environment,merchant_instance_id,legal_entity_id,amount_cents,state,idempotency_key)
     select gen_random_uuid(),ch.id,'stripe','sandbox',o.merchant_instance_id,o.legal_entity_id,ch.amount_cents,'processing',$2
       from structured_manual_quote_claims c
       join charge_items ch on ch.id=c.initial_charge_item_id
       join orders o on o.id=c.converted_order_id
      where c.quote_id=$1
      returning id`, [qC1.quote.id, "qcw-test-observed-pending-" + randomUUID()],
  );
  assert.equal(attempt.rowCount, 1);
  const preview = await clientA.fetch(`/me/manual-quotes/${qC2.quote.id}`, undefined, "GET", 200);
  assert.equal(preview.body.quote.can_accept, false);
  assert.equal(preview.body.quote.acceptance_block, "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED");
  const blockedClaim = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: qC2.quote.id,
    expected_version: qC2.quote.current_version,
    acknowledgements: fullAcks,
    initiate_payment: false,
  }, "POST", 409);
  assert.equal(blockedClaim.body.error.code, "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED");
  assert.equal((await pool.query(
    "select count(*)::int as count from structured_manual_quote_claims where inquiry_id=$1", [inqC.inquiryId],
  )).rows[0]?.count, 1);

  await pool.query("update payments set state='failed' where id=$1", [attempt.rows[0]!.id]);

  // The finance workflow keeps an issued PayPal invoice locally canceled while
  // a subsequently recorded receipt awaits independent review. Model just the
  // established database state; no invoice, file transport or provider call.
  const proofId = randomUUID();
  await pool.query(
    `insert into media_assets(id,kind,object_key,mime,size_bytes,sha256,status)
     values($1,'attachment',$2,'image/png',1,$3,'ready')`,
    [proofId, "qcw-test-receipt/" + proofId, sha256("synthetic receipt metadata only")],
  );
  const paypal = await pool.query<{id:string}>(
    `insert into payments(id,charge_item_id,provider,environment,amount_cents,state,idempotency_key,
       manual_state,external_invoice_no,external_transaction_id,recorded_by,evidence_media_id)
     select gen_random_uuid(),ch.id,'paypal_manual','sandbox',ch.amount_cents,'canceled',$2,
       'receipt_recorded',$3,$4,c.claimed_by_user_id,$5
       from structured_manual_quote_claims c join charge_items ch on ch.id=c.initial_charge_item_id
      where c.quote_id=$1 returning id`,
    [qC1.quote.id, "qcw-test-canceled-receipt-" + proofId, "qcw-test-invoice-" + proofId,
      "qcw-test-transaction-" + proofId, proofId],
  );
  assert.equal(paypal.rowCount, 1);
  const awaitingReview = await clientA.fetch(`/me/manual-quotes/${qC2.quote.id}`, undefined, "GET", 200);
  assert.equal(awaitingReview.body.quote.can_accept, false);
  assert.equal(awaitingReview.body.quote.acceptance_block, "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED");
  const deniedReceipt = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: qC2.quote.id, expected_version: qC2.quote.current_version,
    acknowledgements: fullAcks, initiate_payment: false,
  }, "POST", 409);
  assert.equal(deniedReceipt.body.error.code, "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED");

  // Match the existing rejected-receipt projection; keep the historical row.
  await pool.query(
    "update payments set external_transaction_id=null,recorded_by=null,manual_state='canceled' where id=$1",
    [paypal.rows[0]!.id],
  );
  const accC2 = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: qC2.quote.id,
    expected_version: qC2.quote.current_version,
    acknowledgements: fullAcks,
    initiate_payment: false,
  });
  assert.notEqual(accC2.body.order_id, accC1.body.order_id);
});

test("T39-4: Existing draft cart merge/separate prompt, terms/channel guards, M49 traceability, portal routes & i18n", async () => {
  // Settle an independent order through the isolated checkout before either
  // pause. Pausing new intake must not freeze paid work or customer credits.
  const paidInquiry = await createVerifiedGuestInquiry(customerA.email, "T39-4 Existing paid work");
  const paidQuote = await issueStructuredManualQuote(paidInquiry.inquiryId);
  const { body: paid } = await clientA.fetch("/me/manual-quotes/accept", {
    token: paidQuote.guest_view_token, expected_version: 1, acknowledgements: fullAcks, channel: "stripe",
  });
  await clientA.fetch(`/checkout/demo/${paid.attempt_id}`, {});
  const paidPath = "/orders/" + paid.order_id;
  const initialPaid = (await clientA.fetch(paidPath + "/payment-context")).body;
  assert(initialPaid.order.paid_at);
  const initialTotal = initialPaid.allocations.reduce((sum:number, line:{allocated_cents:number}) => sum + line.allocated_cents, 0);
  let refunded = 0;
  const inq = await createVerifiedGuestInquiry(customerA.email, "T39-4 Cart Choice & Guards");
  const sent = await issueStructuredManualQuote(inq.inquiryId);

  // Create an active non-empty draft cart for Customer A
  const created = await clientA.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const draftCartId = created.body.cart.id as string;
  await clientA.fetch(
    `/me/commerce/carts/${draftCartId}/service-groups`,
    {
      service_type: "inspection",
      group_label: "Existing Draft Tee",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );

  // Independent config reviewer is an isolated fixture, not a production role change.
  const reviewerId = randomUUID();
  const emailId = randomUUID();
  const email = `intake-${reviewerId.slice(0, 8)}@qcw.test`;
  await pool.query("INSERT INTO users (id, display_name, locale, status) VALUES ($1,'Intake reviewer','en','active')", [reviewerId]);
  await pool.query(`INSERT INTO user_emails (id,user_id,original_email,normalized_email,is_primary,login_enabled,verified_at)
    VALUES ($1,$2,$3::text,$3::citext,true,true,now())`, [emailId,reviewerId,email]);
  await pool.query(`INSERT INTO auth_identities (id,user_id,email_id,provider,issuer,subject,status,linked_at)
    VALUES ($1,$2,$3,'email_otp','qcwarehouse',$4,'active',now())`, [randomUUID(),reviewerId,emailId,emailId]);
  await pool.query("INSERT INTO staff_roles (user_id, role) VALUES ($1,'super_admin')", [reviewerId]);
  const intakeReviewer = new Client();
  await intakeReviewer.loginWithMfa(email);
  async function setIntake(value:boolean) {
    const draft = await adminClient.fetch("/staff/admin/config/site.accepting_orders", {
      value, change_reason: value ? "Resume order intake" : "Temporary intake pause",
    }, "PUT");
    await intakeReviewer.fetch(`/staff/admin/config/site.accepting_orders/versions/${draft.body.version.id}/approve`, {});
  }
  const payload = { quote_id: sent.quote.id, expected_version: 1, acknowledgements: fullAcks,
    existing_cart_choice: "clear_existing_draft", initiate_payment: false };
  async function assertPaused(code: string, status: number) {
    const obligations = async () => (await pool.query(`select (select count(*) from orders) orders,
      (select count(*) from inspection_quotes) quotes, (select count(*) from charge_items) charges,
      (select count(*) from payments) payments`)).rows[0];
    const before = await obligations();
    const preview = await clientA.fetch("/me/manual-quotes/preview?quote_id=" + sent.quote.id);
    assert.equal(preview.body.quote.can_accept, false);
    assert.equal(preview.body.quote.acceptance_block, code);
    assert.equal(preview.body.quote.can_decline, true);
    const denied = await clientA.fetch("/me/manual-quotes/accept", payload, "POST", status);
    assert.equal(denied.body.error.code, code);
    const deniedCart = await clientA.fetch(`/cart/${draftCartId}/pay`, {
      channel: "stripe", acknowledgements: fullAcks, confirm_price_change: true,
    }, "POST", status);
    assert.equal(deniedCart.body.error.code, code);
    assert.deepEqual(await obligations(), before);
    assert.equal((await pool.query("select status from commerce_carts where id=$1", [draftCartId])).rows[0].status, "draft");
    assert.equal((await pool.query("select 1 from structured_manual_quote_claims where quote_id=$1", [sent.quote.id])).rowCount, 0);
    assert.equal((await pool.query("select 1 from commerce_carts where source_manual_quote_id=$1", [sent.quote.id])).rowCount, 0);
    assert.equal((await clientA.fetch(paidPath)).body.public_no, paid.order_public_no);
    assert.equal((await clientA.fetch(paidPath + "/payment-context")).body.order.paid_at, initialPaid.order.paid_at);
    assert.equal((await clientA.fetch(paidPath + "/send-items")).body.service_groups.length, 2);
    const {body: request} = await adminClient.fetch("/staff" + paidPath + "/refunds", {
      payment_id: paid.attempt_id, amount_cents: 100, reason: "Customer credit for prior paid service: " + code,
    }, "POST", 201);
    const refundPath = "/staff/admin/refunds/" + request.refund_id;
    await intakeReviewer.fetch(refundPath + "/approve", {revision: 1, note: "Independent adjustment review"}, "POST", 202);
    for (let n = 0; n < 75 && (await workOnce()); n++) { /* process the approved local demo refund */ }
    const {body: result} = await adminClient.fetch(refundPath);
    refunded += 100;
    assert.equal(result.refund.state, "succeeded");
    assert.equal(result.funds_check.remaining_refundable_cents, initialTotal - refunded);
    assert.equal(result.linked_orders[0].public_no, paid.order_public_no);
    assert.deepEqual(await obligations(), before);
  }
  await setIntake(false);
  await assertPaused("SITE_NOT_ACCEPTING_ORDERS", 503);
  const pausedPrices = (await clientA.fetch("/catalog?examples=1")).body.pricing_examples;
  assert(Object.values(pausedPrices).every((p:any)=>p.status==="paused" && p.amount_cents===null));
  await setIntake(true);
  const restrictionPath = `/staff/admin/customers/${customerA.orgId}/restriction`;
  await adminClient.fetch(restrictionPath, { service_restriction_status: "restricted", reason: "Review this account" }, "PATCH");
  await assertPaused("ACCOUNT_SERVICE_RESTRICTED", 403);
  await adminClient.fetch(restrictionPath, { service_restriction_status: "active", reason: "Review cleared" }, "PATCH");

  // Omitting existing_cart_choice -> 409 EXISTING_CART_CHOICE_REQUIRED
  const choiceReq = await clientA.fetch(
    "/me/manual-quotes/accept",
    { quote_id: sent.quote.id, expected_version: 1, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(choiceReq.body.error.code, "EXISTING_CART_CHOICE_REQUIRED");

  // Stale terms_version_id -> 409 TERMS_VERSION_STALE
  await clientA.fetch(
    "/me/manual-quotes/accept",
    {
      quote_id: sent.quote.id,
      expected_version: 1,
      existing_cart_choice: "keep_existing_separate",
      terms_version_id: randomUUID(),
      acknowledgements: fullAcks,
    },
    "POST",
    409,
  );

  // Disabled PayPal channel -> 409 CHANNEL_DISABLED
  await clientA.fetch(
    "/me/manual-quotes/accept",
    {
      quote_id: sent.quote.id,
      expected_version: 1,
      existing_cart_choice: "keep_existing_separate",
      channel: "paypal_manual",
      acknowledgements: fullAcks,
    },
    "POST",
    409,
  );

  // Keep existing draft cart separate -> succeeds cleanly without disturbing existing draft cart
  const okKeep = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: sent.quote.id,
    expected_version: 1,
    existing_cart_choice: "keep_existing_separate",
    acknowledgements: fullAcks,
    initiate_payment: false,
  });
  assert(okKeep.body.order_public_no);
  const source = (await pool.query(`SELECT p.id, o.commercial_snapshot->>'book_version_id' order_source,
      c.snapshot->>'book_version_id' charge_source, g.pricing_book_version_id group_source
    FROM structured_manual_quotes m JOIN pricing_book_versions p ON p.book_id=m.pricing_book_id AND p.version=m.pricing_book_version
    JOIN structured_manual_quote_claims l ON l.quote_id=m.id JOIN orders o ON o.id=l.converted_order_id
    JOIN charge_items c ON c.id=l.initial_charge_item_id JOIN commerce_service_groups g ON g.cart_id=l.converted_cart_id
    WHERE m.id=$1`, [sent.quote.id])).rows;
  assert(source.length > 0 && source.every(r => r.id===r.charge_source && r.id===r.order_source && r.id===r.group_source));
  await setIntake(false);
  const existing = await clientA.fetch("/me/manual-quotes/accept",payload);
  assert.equal(existing.body.already_claimed, true);
  assert.equal(existing.body.order_public_no, okKeep.body.order_public_no);
  await setIntake(true);
  const cartRow = (await pool.query<{ status: string }>(`SELECT status FROM commerce_carts WHERE id = $1`, [draftCartId])).rows[0]!;
  assert.equal(cartRow.status, "draft");

  // P1-1 regression: GET /cart still returns original draftCartId (not manual-quote cart), and cart mutation/checkout/renew routes block manual-quote carts/orders
  const { body: activeCartAfterKeep } = await clientA.fetch("/cart", undefined, "GET", 200);
  assert.equal(activeCartAfterKeep.cart.id, draftCartId);

  const mqOrderRow = (
    await pool.query<{ commerce_cart_id: string }>(`SELECT commerce_cart_id FROM orders WHERE id = $1`, [okKeep.body.order_id])
  ).rows[0]!;
  const mqCartId = mqOrderRow.commerce_cart_id;

  const payCartBlocked = await clientA.fetch(
    `/cart/${mqCartId}/pay`,
    { channel: "stripe", acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(payCartBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const releaseBlocked = await clientA.fetch(
    `/me/commerce/carts/${mqCartId}/release-expired`,
    {},
    "POST",
    409,
  );
  assert.equal(releaseBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const mutateGroupBlocked = await clientA.fetch(
    `/me/commerce/carts/${mqCartId}/service-groups`,
    {
      service_type: "inspection",
      group_label: "Tamper Manual Cart",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    409,
  );
  assert.equal(mutateGroupBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const renewBlocked = await clientA.fetch(
    `/orders/${okKeep.body.order_id}/payment/renew-cart-quote`,
    {},
    "POST",
    409,
  );
  assert.equal(renewBlocked.body.error.code, "MANUAL_QUOTE_RENEWAL_REQUIRED");

  // P1-1R regression: GET /cart?cart_id=<mqCartId>, GET /me/commerce/carts, PATCH, reprice, checkout & freeze-receivable-link isolate manual-quote carts
  await clientA.fetch(`/cart?cart_id=${mqCartId}`, undefined, "GET", 404);
  const { body: listedCarts } = await clientA.fetch("/me/commerce/carts", undefined, "GET", 200);
  assert(!listedCarts.carts.some((c: { id: string }) => c.id === mqCartId), "GET /me/commerce/carts must exclude manual-quote carts");

  const patchBlocked = await clientA.fetch(
    `/me/commerce/carts/${mqCartId}`,
    { report_locale_set: ["zh-CN"], primary_report_locale: "zh-CN" },
    "PATCH",
    409,
  );
  assert.equal(patchBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const repriceBlocked = await clientA.fetch(
    `/me/commerce/carts/${mqCartId}/reprice`,
    {},
    "POST",
    409,
  );
  assert.equal(repriceBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const checkoutBlocked = await clientA.fetch(
    "/cart/checkout",
    { cart_id: mqCartId, acknowledgements: fullAcks },
    "POST",
    409,
  );
  assert.equal(checkoutBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  const freezeBlocked = await clientA.fetch(
    `/me/commerce/carts/${mqCartId}/freeze-receivable-link`,
    { legal_entity_id: randomUUID(), merchant_instance_id: randomUUID() },
    "POST",
    409,
  );
  assert.equal(freezeBlocked.body.error.code, "MANUAL_QUOTE_CART_IMMUTABLE");

  // Clear existing draft cart choice abandons old draft cart on next quote
  const inqClear = await createVerifiedGuestInquiry(customerA.email, "T39-4 Clear Draft Cart");
  const sentClear = await issueStructuredManualQuote(inqClear.inquiryId);
  await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: sentClear.quote.id,
    expected_version: 1,
    existing_cart_choice: "clear_existing_draft",
    acknowledgements: fullAcks,
    initiate_payment: false,
  });
  const abandonedRow = (await pool.query<{ status: string }>(`SELECT status FROM commerce_carts WHERE id = $1`, [draftCartId])).rows[0]!;
  assert.equal(abandonedRow.status, "abandoned");

  // P1-1R regression: Draft claim preview & replace ignore unpaid manual-quote carts
  const estDraft = await clientA.fetch(
    "/public/estimate-drafts",
    {
      mode: "quick",
      locale: "en-US",
      source_route: "/pricing",
      service_groups: [
        {
          group_id: "g_mq_iso",
          service_type: "inspection",
          product_type_code: "t_shirt",
          base_qty: 2,
          preset: "basic",
          modules: [],
        },
      ],
    },
    "POST",
    201,
  );
  const draftClaimPreview = await clientA.fetch(
    "/me/draft-claims/preview",
    { draft_token: estDraft.body.draft_token },
    "POST",
    200,
  );
  assert.equal(draftClaimPreview.body.existing_cart, null);

  await clientA.fetch(
    "/me/draft-claims",
    { draft_token: estDraft.body.draft_token, strategy: "replace", expected_draft_revision: 1 },
    "POST",
    201,
  );
  const mqCartStillQuoted = (
    await pool.query<{ status: string }>(`SELECT status FROM commerce_carts WHERE id = $1`, [mqCartId])
  ).rows[0]!;
  assert.equal(mqCartStillQuoted.status, "quoted");

  // Verify PAGE-M49 admin inquiry detail exposes converted_order_public_no & claim_payment_status
  const { body: m49 } = await adminClient.fetch(`/staff/admin/inquiries/${inq.inquiryId}`);
  assert.equal(m49.quotes[0].converted_order_public_no, okKeep.body.order_public_no);
  assert.equal(m49.quotes[0].claim_payment_status, "awaiting_payment");

  // Verify portal routes
  assert.deepEqual(resolvePortalRoute("/quotes"), { area: "customer", view: "customer-manual-quotes" });
  assert.deepEqual(resolvePortalRoute("/quotes/claim"), { area: "customer", view: "customer-manual-quotes" });

  // Verify Wave 39 bilingual i18n error localization
  for (const code of [
    "MANUAL_QUOTE_IDENTITY_MISMATCH",
    "QUOTE_SUPERSEDED",
    "QUOTE_DECLINED",
    "QUOTE_WITHDRAWN",
    "QUOTE_VERSION_MISMATCH",
    "EXISTING_CART_CHOICE_REQUIRED",
    "MANUAL_QUOTE_CURRENCY_UNSUPPORTED",
    "INQUIRY_ALREADY_CONVERTED",
    "MANUAL_QUOTE_CART_IMMUTABLE",
    "MANUAL_QUOTE_RENEWAL_REQUIRED",
  ]) {
    const enMsg = localizeErrorCode(code, "en-US");
    const zhMsg = localizeErrorCode(code, "zh-CN");
    assert(enMsg && zhMsg && enMsg !== zhMsg, `Missing bilingual localization for ${code}`);
  }
});

test("QC-AUD-001: retired SKU writes never create orders, quotes or payment obligations, including demo mode", async () => {
  const id = randomUUID();
  const lines = [{ offer_id:randomUUID(), category_id:randomUUID(), quantity:1 }];
  const totals = async () => (await pool.query(`select (select count(*) from orders) orders,
    (select count(*) from inspection_quotes) quotes,(select count(*) from charge_items) charges,
    (select count(*) from manual_quote_requests) requests`)).rows[0];
  const before = await totals();
  const obligations = { scope_notice:true, samples_not_batch:true, seller_refund_is_mine:true, no_certification:true, restricted_items:true };
  const calls: Array<[Client,string,object,string]> = [
    [clientA,"/orders",{lines},"POST"],
    [clientA,"/orders/"+id,{lines,revision:1},"PATCH"],
    [clientA,`/orders/${id}/quotes`,{revision:1},"POST"],
    [clientA,`/orders/${id}/manual-quote-request`,{revision:1,reason:"Review my scope"},"POST"],
    [clientA,`/orders/${id}/submit`,{revision:1,quote_id:randomUUID(),terms_version_ids:[randomUUID()],acknowledgements:obligations},"POST"],
    [adminClient,`/staff/orders/${id}/quotes`,{revision:1,reason:"Legacy quote",expires_at:new Date(Date.now()+60000).toISOString(),
      terms_version_ids:[randomUUID()],lines:[{order_line_id:randomUUID(),amount_cents:123,business_days:1}]},"POST"],
  ];
  for(const [client,path,body,method] of calls){
    const rejected = await client.fetch(path,body,method,410);
    assert.equal(rejected.body.error.code,"LEGACY_ORDER_ENTRY_RETIRED");
  }
  assert.deepEqual(await totals(),before);
});

test("QC-AUD-001: reproducible public examples, estimator, cart, submitted charge and locked order agree", async () => {
  const visitor = new Client();
  const { body: catalog } = await visitor.fetch("/catalog?examples=1");
  assert(catalog.offers.length>0);
  assert(catalog.offers.every((o:Record<string,unknown>)=>!("rules" in o) && !("price_version" in o)));
  for (const service of ["inspection","compare","reference_match"] as const) {
    const shown = catalog.pricing_examples[service];
    assert.equal(shown.status,"sandbox_priced");
    assert(shown.amount_cents>0);
    const { body: estimate } = await visitor.fetch("/public/estimate",{
      service_groups:[{group_id:"example",service_type:service,product_type_code:shown.product,base_qty:shown.quantity,preset:"basic"}],
    });
    assert.equal(estimate.total_cents,shown.amount_cents);
    assert.equal(estimate.book_version_id,catalog.pricing_catalog.book_version_id);
    assert.equal(estimate.book_version,shown.version);
  }
  const sample = catalog.pricing_examples.inspection;
  const type = catalog.knowledge_catalog.product_types.find((p:{code:string})=>p.code===sample.product);
  const { body:{ cart } } = await clientB.fetch("/me/commerce/carts", {ui_locale_at_creation:"en-US"},"POST",201);
  const path = "/me/commerce/carts/"+cart.id;
  await clientB.fetch(path+"/service-groups",{
    service_type:sample.service,catalog_product_type_id:type.id,expected_inbound_qty:sample.quantity,
    purchased_base_inspection_qty:sample.quantity,preset:"basic",is_full_batch_inbound:false,module_coverages:[],
  },"POST",201);
  const { body:{ summary } } = await clientB.fetch(path+"/reprice",{});
  assert.equal(summary.book_version_id,catalog.pricing_catalog.book_version_id);
  assert.equal(summary.total_cents,sample.amount_cents);
  const { body: payment } = await clientB.fetch(`/cart/${cart.id}/pay`, {
    channel:"stripe",acknowledgements:fullAcks,confirm_price_change:true,
  });
  assert.equal(payment.state,"requires_payment");
  const rows = (await pool.query(`select o.price_cents,c.amount_cents,c.snapshot->>'book_version_id' charge_source,
    o.commercial_snapshot->>'book_version_id' order_source
    from orders o join inspection_quotes q on q.order_id=o.id join charge_items c on c.inspection_quote_id=q.id
    where o.commerce_cart_id=$1 and c.voided_at is null`,[cart.id])).rows;
  assert.equal(rows.length,1);
  assert.equal(rows[0].amount_cents,sample.amount_cents);
  assert.equal(rows[0].price_cents,sample.amount_cents);
  assert.equal(rows[0].order_source,summary.book_version_id);
  assert.equal(rows[0].charge_source,summary.book_version_id);
});

// Use the same approved products, inspection templates and isolated demo
// checkout as the earlier W39 cases. Do not fake a converted order or task.
type QuotedLine = {
  code: string; group_id?: string; service_type: string; product_type_code?: string;
  quantity: number; unit_cents: number; amount_cents: number; label_en: string; label_zh: string;
};
async function issueProductQuote(inquiryId: string, lines: QuotedLine[], days: number | null, expected = 200) {
  const { body: draft } = await adminClient.fetch(`/staff/admin/inquiries/${inquiryId}/quotes`, {
    currency: "USD", locale: "en-US", line_items: lines,
    scope_summary_en: "Review the products according to the services listed.",
    scope_summary_zh: "按报价所列服务核对商品。",
    terms_conditions_en: "Start after check-in of the listed items.",
    terms_conditions_zh: "以所列商品点收完成为起算条件。",
    turnaround_business_days: days,
    valid_until: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  }, "POST", 201);
  const path = "/staff/admin/manual-quotes/" + draft.quote.id;
  const {body: submitted} = await adminClient.fetch(path + "/submit", { expected_revision: draft.quote.revision });
  return (await reviewerClient.fetch(path + "/approve-send", {
    expected_revision: submitted.quote.revision, note: "Verify exact issued item scope",
  }, "POST", expected)).body;
}

const productLines: QuotedLine[] = [
  { code: "UPPER", group_id: "g-upper", service_type: "inspection", product_type_code: "hoodie",
    quantity: 2, unit_cents: 800, amount_cents: 1600, label_en: "Hoodie inspection", label_zh: "卫衣质检" },
  { code: "LOWER", group_id: "g-lower", service_type: "inspection", product_type_code: "sweatpants",
    quantity: 3, unit_cents: 1500, amount_cents: 4500, label_en: "Jogger inspection", label_zh: "运动裤质检" },
];

async function expectNoProductConversion(sent: any, code: string) {
  const id = sent.quote.id;
  const {body: preview} = await clientA.fetch("/me/manual-quotes/" + id);
  assert.equal(preview.quote.can_accept, false);
  assert.equal(preview.quote.can_decline, true);
  assert.equal(preview.quote.acceptance_block, code);
  const {body: rejected} = await clientA.fetch("/me/manual-quotes/accept", {
    quote_id: id, expected_version: sent.quote.current_version, acknowledgements: fullAcks,
    existing_cart_choice: "keep_existing_separate", initiate_payment: false,
  }, "POST", 409);
  assert.equal(rejected.error.code, code);
  const results = await pool.query(
    `SELECT (SELECT count(*)::int FROM structured_manual_quote_claims WHERE quote_id=$1) claims,
            (SELECT count(*)::int FROM orders WHERE structured_manual_quote_id=$1) orders,
            (SELECT count(*)::int FROM commerce_carts WHERE source_manual_quote_id=$1) carts`, [id]);
  assert.deepEqual(results.rows[0], {claims:0, orders:0, carts:0});
}

test("T39-5: two non-default products remain bound through approval, conversion, settlement and compiled task", async () => {
  assert.equal(process.env.QCW_DEMO, "1");
  const groups = productLines.map(l => ({
    group_id:l.group_id!, product_type_code:l.product_type_code!, service_type:l.service_type, base_qty:l.quantity,
  }));
  const {inquiryId} = await createVerifiedGuestInquiry(customerA.email, "T39-5 Two approved product identities", true, groups);
  const wrong = await issueProductQuote(inquiryId, [{...productLines[0], product_type_code:"t_shirt"}, productLines[1]], 7, 409);
  assert.equal(wrong.error.code, "QUOTE_PRODUCT_UNVERIFIED");
  const earlier = await issueProductQuote(inquiryId, productLines, 6);
  const checkEarlier = async () => {
    const {body: live} = await clientA.fetch("/me/manual-quotes/" + earlier.quote.id);
    assert.equal(live.quote.status, "sent");
    assert.equal(live.quote.can_accept, true);
    assert.equal(live.quote.turnaround_business_days, 6);
    assert.equal(live.quote.snapshot_hash, earlier.version_snapshot.snapshot_hash);
    const {rows} = await pool.query(`SELECT v.quote_id FROM structured_manual_quote_versions v
      JOIN structured_manual_quotes q ON q.id=v.quote_id WHERE q.inquiry_id=$1`, [inquiryId]);
    assert.deepEqual(rows, [{quote_id: earlier.quote.id}], "No version issued for a rejected replacement");
  };
  const missingDays = await issueProductQuote(inquiryId, productLines, null, 409);
  assert.equal(missingDays.error.code, "QUOTE_TURNAROUND_UNVERIFIED");
  await checkEarlier();
  const noGroupIds = await issueProductQuote(inquiryId, productLines.map(line => ({...line, group_id:undefined})), 7, 409);
  assert.equal(noGroupIds.error.code, "QUOTE_PRODUCT_UNVERIFIED");
  await checkEarlier();
  const sent = await issueProductQuote(inquiryId, productLines, 7);
  const {body:{quote: before, terms}} = await clientA.fetch("/me/manual-quotes/" + sent.quote.id);
  assert.equal(before.can_accept, true);
  assert.equal(before.turnaround_business_days, 7);
  const names = (await pool.query("SELECT code,name_en,name_zh FROM catalog_product_types WHERE code=ANY($1::text[]) ORDER BY code",
    [["hoodie", "sweatpants"]])).rows;
  for (const preview of [before, (await new Client().fetch("/public/manual-quotes/" + sent.guest_view_token)).body]) {
    assert.equal(preview.total_cents, 6100);
    assert.equal(preview.terms_conditions_en, "Start after check-in of the listed items.");
    assert.equal(preview.terms_conditions_zh, "以所列商品点收完成为起算条件。");
    assert.deepEqual(preview.line_items.map((line: any) => ({
      code:line.product_type_code, name_en:line.product_name_en, name_zh:line.product_name_zh,
    })), names);
    assert.doesNotMatch(JSON.stringify(preview), /product_binding_hash|template_version_id|product_id|capability_id/);
  }
  const ids: string[] = terms.termsVersionIds;
  assert.deepEqual(terms.snapshot.map((doc: any) => doc.doc_type).sort(), ["privacy","report_notice","restricted_items","terms"]);
  const consentId = terms.primaryTermsId;
  const body = { token: sent.guest_view_token, expected_version: before.version, acknowledgements: fullAcks,
    terms_version_id:consentId, terms_version_ids:[...ids].reverse(),
    channel: "stripe", existing_cart_choice:"keep_existing_separate" };
  const stale = { ...body, expected_version: earlier.quote.current_version };
  const wrongVersion = await clientA.fetch("/me/manual-quotes/accept", stale, "POST", 409);
  assert.equal(wrongVersion.body.error.code, "QUOTE_VERSION_MISMATCH");
  assert.equal((await clientA.fetch("/me/manual-quotes/" + earlier.quote.id)).body.quote.status, "superseded");
  const privacyId = terms.snapshot.find((doc: any) => doc.doc_type === "privacy").id;
  for (const invalid of [[], ids.filter(id => id !== privacyId), ids.map(id => id === privacyId ? randomUUID() : id),
    [...ids, randomUUID()], [...ids, consentId]]) {
    const denied = await clientA.fetch("/me/manual-quotes/accept", { ...body, terms_version_ids:invalid }, "POST", 409);
    assert.equal(denied.body.error.code, "TERMS_VERSION_STALE");
  }
  assert.equal((await pool.query("SELECT 1 FROM structured_manual_quote_claims WHERE quote_id=$1", [sent.quote.id])).rowCount, 0);

  // Never downgrade to a different template/product when the approved one is disabled.
  const hidden = await pool.query("UPDATE catalog_product_types SET public_sellable=false WHERE code='sweatpants' AND public_sellable RETURNING id");
  assert.equal(hidden.rowCount, 1);
  try { await expectNoProductConversion(sent, "QUOTE_PRODUCT_UNVERIFIED"); }
  finally { await pool.query("UPDATE catalog_product_types SET public_sellable=true WHERE id=$1", [hidden.rows[0].id]); }
  const offer = await pool.query("UPDATE service_offers SET enabled=false WHERE sku_code='apparel-sub-bottoms-inspection-1' AND enabled RETURNING id");
  assert.equal(offer.rowCount, 1);
  try { await expectNoProductConversion(sent, "QUOTE_PRODUCT_UNVERIFIED"); }
  finally { await pool.query("UPDATE service_offers SET enabled=true WHERE id=$1", [offer.rows[0].id]); }
  const product = await pool.query(`UPDATE catalog_product_types SET capability_status='requires_capability_approval'
    WHERE code='hoodie' AND capability_status='ready' RETURNING id`);
  assert.equal(product.rowCount, 1);
  try { await expectNoProductConversion(sent, "QUOTE_PRODUCT_UNVERIFIED"); }
  finally { await pool.query("UPDATE catalog_product_types SET capability_status='ready' WHERE id=$1", [product.rows[0].id]); }

  const key = randomUUID();
  const accepted = await Promise.all([key, key].map(k => clientA.fetch("/me/manual-quotes/accept", body, "POST", 200, k)));
  assert.equal(accepted[0].body.order_id, accepted[1].body.order_id);
  assert.equal(accepted[0].body.charge_item_id, accepted[1].body.charge_item_id);
  const {order_id: orderId, attempt_id: attemptId, charge_item_id: chargeId} = accepted[0].body;
  const {rows:[consent]} = await pool.query("SELECT terms_version_ids FROM consents WHERE order_id=$1", [orderId]);
  assert.deepEqual([...consent.terms_version_ids].sort(), [...ids].sort());
  async function rejectDifferentVersion() {
    const denied = await clientA.fetch("/me/manual-quotes/accept", stale, "POST", 409, key);
    assert.equal(denied.body.error.code, "QUOTE_VERSION_MISMATCH");
    const {rows} = await pool.query("SELECT id FROM payments WHERE charge_item_id=$1", [chargeId]);
    assert.deepEqual(rows,[{id:attemptId}], "A wrong-version retry must not open another payment");
  }
  await rejectDifferentVersion();
  await clientA.fetch("/checkout/demo/" + attemptId, {});
  await rejectDifferentVersion();
  const result = (await pool.query(
    `SELECT ol.id, ol.org_id, ol.template_version_id, pt.code, g.quoted_total_cents, ol.quantity,
            tv.content->>'subcategory' AS template_group, ol.attributes->>'product_type_code' AS line_product,
            ol.attributes->>'manual_quote_group_id' AS source_group, o.submission_snapshot->'lines' AS frozen,
            ci.amount_cents, o.price_cents
       FROM order_lines ol JOIN orders o ON o.id=ol.order_id
       JOIN commerce_service_groups g ON g.id=(ol.attributes->>'service_group_id')::uuid
       JOIN catalog_product_types pt ON pt.id=g.catalog_product_type_id
       JOIN template_versions tv ON tv.id=ol.template_version_id
       JOIN structured_manual_quote_claims c ON c.converted_order_id=ol.order_id
       JOIN charge_items ci ON ci.id=c.initial_charge_item_id
      WHERE o.structured_manual_quote_id=$1 AND o.paid_at IS NOT NULL ORDER BY pt.code`, [sent.quote.id])).rows;
  assert.equal(result.length, 2);
  for (const [i, line] of result.entries()) {
    const expected = productLines[i];
    assert.equal(line.code, expected.product_type_code);
    assert.equal(line.line_product, expected.product_type_code);
    assert.equal(line.source_group, expected.group_id);
    assert.equal(line.template_group, i ? "bottoms" : "tops");
    assert.equal(line.quantity, expected.quantity);
    assert.equal(line.quoted_total_cents, expected.amount_cents);
    assert.equal(line.amount_cents, 6100);
    assert.equal(line.price_cents, 6100);
    const frozen = line.frozen.find((entry:any) => entry.order_line_id === line.id);
    assert.equal(frozen.template_version_id, line.template_version_id);
    assert.equal(frozen.amount_cents, expected.amount_cents);
    assert.equal(frozen.business_days, 7);
  }

  // Replay of an already-paid quote must not remap or recreate the order.
  await pool.query("UPDATE catalog_product_types SET public_sellable=false WHERE id=$1", [hidden.rows[0].id]);
  try {
    const replay = (await clientA.fetch("/me/manual-quotes/accept", body, "POST", 200, key)).body;
    assert.equal(replay.order_id, orderId);
    assert.equal(replay.state, "paid");
    assert.equal(replay.already_claimed, true);
  } finally { await pool.query("UPDATE catalog_product_types SET public_sellable=true WHERE id=$1", [hidden.rows[0].id]); }

  const receiver = new Client();
  await receiver.loginWithMfa("receiving@qcw.test");
  const intake = await receiveQuotedSamples(receiver, orderId, result.map(line => line.id), 5, "以所列商品点收完成为起算条件。");
  for (const line of result) {
    const {compiled} = intake.get(line.id)!;
    const {rows:[task]} = await pool.query(`SELECT t.template_version_id,b.batch_sla_days
      FROM inspection_tasks t JOIN compiled_task_batches b ON b.id=t.compiled_batch_id
      WHERE t.id=$1 AND t.order_line_id=$2`, [compiled.tasks[0].id,line.id]);
    assert.deepEqual(task, {template_version_id:line.template_version_id, batch_sla_days:7});
  }
});

test("T39-6: unbound, unknown or reference-less consultations stay readable and declinable, never converted", async () => {
  // Old ungrouped consultations did not require an explicit turnaround.
  const legacy = await createVerifiedGuestInquiry(customerA.email, "T39-6 consultation without a turnaround");
  const missingDays = await issueProductQuote(legacy.inquiryId, [{...productLines[0], group_id:undefined}], null);
  await expectNoProductConversion(missingDays, "QUOTE_TURNAROUND_UNVERIFIED");
  const publicQuote = (await new Client().fetch("/public/manual-quotes/" + missingDays.guest_view_token)).body;
  assert.equal(publicQuote.turnaround_business_days, null);
  assert.equal(publicQuote.can_decline, true);
  await clientA.fetch(`/me/manual-quotes/${missingDays.quote.id}/decline`, {reason:"Please confirm the turnaround first."});
  assert.equal((await clientA.fetch("/me/manual-quotes/" + missingDays.quote.id)).body.quote.status, "declined");
  for (const [index, line] of [
    { ...productLines[0], product_type_code:undefined },
    { ...productLines[0], product_type_code:"unavailable_product" },
    { ...productLines[0], service_type:"reference_match" },
  ].entries()) {
    const {inquiryId} = await createVerifiedGuestInquiry(customerA.email, "T39-6 advisory item " + index);
    const sent = await issueProductQuote(inquiryId, [{...line, group_id:undefined}], 7);
    await expectNoProductConversion(sent, "QUOTE_PRODUCT_UNVERIFIED");
    const {body: publicView} = await new Client().fetch("/public/manual-quotes/" + sent.guest_view_token);
    assert.equal(publicView.status, "sent");
    assert.equal(publicView.line_items[0].product_type_code, line.product_type_code ?? null);
    await clientA.fetch(`/me/manual-quotes/${sent.quote.id}/decline`, {reason:"Please clarify the product and reissue."});
    assert.equal((await clientA.fetch("/me/manual-quotes/" + sent.quote.id)).body.quote.status, "declined");
  }
});

test("T39-7: identical products and quantities keep distinct inspection and comparison services in both previews", async () => {
  const lines = ["inspection","compare"].map((service, i) => ({
    ...productLines[0], code:"ITEM" + i, group_id:"group" + i, service_type:service, label_en:"Hoodie", label_zh:"卫衣",
  }));
  const groups = lines.map(line => ({group_id:line.group_id, product_type_code:"hoodie", service_type:line.service_type, base_qty:2}));
  const {inquiryId} = await createVerifiedGuestInquiry(customerA.email, "T39-7 distinct service identity", true, groups);
  const sent = await issueProductQuote(inquiryId, lines, 7);
  const {body: staff} = await reviewerClient.fetch("/staff/admin/inquiries/" + inquiryId);
  const issued = staff.versions.find((v:any) => v.id === sent.version_snapshot.id).snapshot;
  const customer = (await clientA.fetch("/me/manual-quotes/" + sent.quote.id)).body.quote;
  assert.equal(customer.can_accept, true);
  const guest = (await new Client().fetch("/public/manual-quotes/" + sent.guest_view_token)).body;
  for (const view of [issued, customer, guest]) {
    assert.deepEqual(view.line_items.map((item:any) => [item.product_type_code, item.service_type, item.quantity, item.amount_cents]),
      [["hoodie","inspection",2,1600],["hoodie","compare",2,1600]]);
    assert.deepEqual(view.executable_capabilities, []);
    assert.equal(view.total_cents, 3200);
  }
});
