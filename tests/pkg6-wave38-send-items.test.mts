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
const { registerStripeClientFactory } = await import("../packages/core/payment-merchants");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KEY_A = "sk_test_wave38_alpha_0001";
const WHSEC_A = "whsec_wave38_alpha_0001";
const ACCT_A = "acct_wave38_alpha";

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
          const id = `cs_test_w38_${n}`;
          const pi = `pi_w38_${n}`;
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

const fullAcks = {
  terms_accepted: true,
  scope_limitations_accepted: true,
  storage_policy_accepted: true,
  no_aql_certification_accepted: true,
};

let adminClient: Client;
let reviewerClient: Client;
let receivingClient: Client;
let receivingId: string;
let customerA: { userId: string; orgId: string; email: string; receivingCode: string };
let customerB: { userId: string; orgId: string; email: string; receivingCode: string };
let clientA: Client;
let clientB: Client;
let tShirtId: string;
let merchantAId: string;
let initialAddressId: string;

async function createAndSettleCartOrder(
  client: Client,
  owner: { userId: string; orgId: string },
  productTypeId: string,
  qty: number,
  groupLabel: string,
  withMaterial = false,
  secondLabel?: string,
) {
  const created = await client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = created.body.cart.id as string;

  const { body: grp } = await client.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      group_label: groupLabel,
      catalog_product_type_id: productTypeId,
      expected_inbound_qty: qty,
      purchased_base_inspection_qty: qty,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );
  const groupId = grp.service_group.id as string;
  let secondGroupId:string|undefined;
  if (secondLabel) {
    const added=await client.fetch(`/me/commerce/carts/${cartId}/service-groups`,{
      service_type:"inspection",group_label:secondLabel,catalog_product_type_id:productTypeId,
      expected_inbound_qty:1,purchased_base_inspection_qty:1,preset:"basic",module_coverages:[],
    },"POST",201);
    secondGroupId=added.body.service_group.id;
    assert(secondGroupId&&secondGroupId!==groupId);
  }

  let materialId: string | undefined;
  if (withMaterial) {
    const mediaId = randomUUID();
    await pool.query(
      `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
       VALUES ($1, $2, 'attachment', $3, 'application/pdf', 1200, $4, 'ready', $5)`,
      [mediaId, owner.orgId, `test/${mediaId}.pdf`, "a".repeat(64), owner.userId],
    );
    materialId = randomUUID();
    await pool.query(
      `INSERT INTO optional_purchase_materials (id, org_id, service_group_id, material_kind, media_id, original_filename, customer_note, confirmation_status, created_by)
       VALUES ($1, $2, $3, 'pdf', $4, 'factory-po-wave38.pdf', 'Step 2 uploaded doc', 'confirmed', $5)`,
      [materialId, owner.orgId, groupId, mediaId, owner.userId],
    );
  }

  let orderId = "";
  let orderPublicNo = "";
  let paymentId = "";

  process.env.QCW_DEMO = "0";
  try {
    const payRes = await client.fetch(
      `/cart/${cartId}/pay`,
      {
        channel: "stripe",
        report_locale_set: ["en-US", "zh-CN"],
        primary_report_locale: "zh-CN",
        acknowledgements: fullAcks,
      },
      "POST",
      200,
    );
    orderId = payRes.body.order_id as string;
    orderPublicNo = payRes.body.order_public_no as string;
    paymentId = payRes.body.attempt_id as string;
  } finally {
    process.env.QCW_DEMO = "1";
  }

  const pRow = (
    await pool.query<{ provider_ref: string }>(`SELECT provider_ref FROM payments WHERE id = $1`, [paymentId])
  ).rows[0]!;
  const sessionId = pRow.provider_ref;

  // Verify pre-payment boundary before settling webhook
  const prePay = await client.fetch(`/orders/${orderId}/send-items`);
  assert.equal(prePay.body.unlocked, false);
  assert.equal(prePay.body.order.send_items_status, "awaiting_payment");
  assert.equal(prePay.body.service_groups.length, 0);
  assert.equal(prePay.body.preferences, null);
  const prePayChoice = await client.fetch(`/orders/${orderId}/send-items/preferences`, {
    expected_batch_choice_revision: 0,
    confirm_batch_choice: true,
    batch_delivery_mode: "independent_first",
    allow_partial_batch_inspection: true,
  }, "POST", 409);
  assert.equal(prePayChoice.body.error.code, "PAYMENT_REQUIRED_FOR_SEND_ITEMS");

  const prePayErr = await client.fetch(
    `/orders/${orderId}/parcels`,
    { tracking_no: "SFUNPAID123456" },
    "POST",
    409,
  );
  assert.equal(prePayErr.body.error.code, "PAYMENT_REQUIRED_FOR_SEND_ITEMS");

  const sess = mockSessions.get(sessionId)!;
  sess.status = "complete";
  sess.payment_status = "paid";
  process.env.QCW_DEMO = "0";
  try {
    await postSignedWebhook(
      "/webhooks/stripe/stripe-w38-a",
      makeCheckoutCompletedEvent(sess, ACCT_A),
      WHSEC_A,
      200,
    );
  } finally {
    process.env.QCW_DEMO = "1";
  }

  return { cartId, groupId, orderId, orderPublicNo, materialId, secondGroupId };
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
      note: "Publish modules for Wave 38",
    },
    "POST",
    200,
  );

  const { body: mtList } = await adminClient.fetch("/staff/admin/measurement-templates");
  await reviewerClient.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    {
      ids: (mtList.templates ?? []).map((t: { id: string }) => t.id),
      note: "Publish measurement templates for Wave 38",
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
      note: "Publish apparel product types for Wave 38",
    },
    "POST",
    200,
  );

  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book, "Expected apparel_modular_usd book");
  await adminClient.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "wave38 seed" }, "POST", 200);
  await reviewerClient.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "wave38 publish" }, "POST", 200);

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;
  receivingClient = new Client();
  await receivingClient.loginWithMfa("receiving@qcw.test", true);
  receivingId = (
    await pool.query<{ user_id: string }>(
      `SELECT u.id AS user_id FROM users u JOIN user_emails e ON e.user_id = u.id WHERE e.normalized_email = 'receiving@qcw.test'`,
    )
  ).rows[0]!.user_id;

  const leA = await adminClient.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W38-A",
      entity_type: "company",
      public_trade_name: "QCW Wave 38 HK",
      legal_name: "QCW Wave 38 HK Ltd",
      jurisdiction: "HK",
      registration_no: "BR-HK-W38-0001",
      contact_email: "alpha-w38@qcw.test",
      service_address: "Suite 10, Central, Hong Kong",
    },
    "POST",
    201,
  );
  const leAId = leA.body.id as string;
  await adminClient.fetch(
    `/staff/admin/legal-entities/${leAId}/activate`,
    { is_default_for_new_orders: true, reason: "Activate Legal Entity A for Wave 38" },
    "POST",
    200,
  );

  const mA = await adminClient.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w38-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leAId,
      external_account_id: ACCT_A,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****3801",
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
        content_md: `# QC Warehouse ${kind} Policy\nEffective production legal terms for ${kind}.`,
      },
      "POST",
      201,
    );
    await adminClient.fetch(`/staff/admin/terms/${dt.body.id}/publish`, {});
  }

  customerA = await createIsolatedCustomer(`w38-a-${randomUUID().slice(0, 6)}@qcw.test`, "Wave38 Cust A", `QCW-W38A-${randomUUID().slice(0, 4).toUpperCase()}`);
  customerB = await createIsolatedCustomer(`w38-b-${randomUUID().slice(0, 6)}@qcw.test`, "Wave38 Cust B", `QCW-W38B-${randomUUID().slice(0, 4).toUpperCase()}`);
  clientA = new Client();
  await clientA.loginWithMfa(customerA.email, true);
  clientB = new Client();
  await clientB.loginWithMfa(customerB.email, true);

  // Configure an authoritative non-demo default warehouse address so QCW_DEMO="0" settlement captures address_id cleanly
  initialAddressId = randomUUID();
  await pool.query(`UPDATE warehouse_addresses SET is_default = false, active = false WHERE is_default = true`);
  await pool.query(
    `INSERT INTO warehouse_addresses (id, address_zh, address_en, contact_name, contact_phone, active, is_default)
     VALUES ($1, '广东省佛山市南海区桂城街道华南质检1号仓', 'Bay 1, South China QC Hub, Guicheng, Nanhai, Foshan, Guangdong', 'QCW Hub 1', '13800007777', true, true)`,
    [initialAddressId],
  );
});

after(async () => {
  registerStripeClientFactory(null);
  await pool.end();
});

test("T38-1: Pre-payment boundary, settlement auto-unlock, group short codes, material reuse, and i18n", async () => {
  const ord1 = await createAndSettleCartOrder(clientA, customerA, tShirtId, 10, "W38 Heavyweight Tee", true);

  const ctxRes = await clientA.fetch(`/orders/${ord1.orderId}/send-items`);
  assert.equal(ctxRes.body.unlocked, true);
  assert.equal(ctxRes.body.order.state, "awaiting_samples");
  assert.equal(ctxRes.body.receiving.receiving_code, customerA.receivingCode);
  assert.equal(ctxRes.body.receiving.no_special_qc_label_required, true);
  assert(ctxRes.body.receiving.supplier_instructions_zh.includes(customerA.receivingCode));
  assert(ctxRes.body.receiving.supplier_instructions_en.includes(customerA.receivingCode));

  assert.equal(ctxRes.body.service_groups.length, 1);
  const sg = ctxRes.body.service_groups[0];
  assert.equal(sg.group_short_code, `${ord1.orderPublicNo}-G1`);
  assert.equal(sg.purchase_materials.length, 1);
  assert.equal(sg.purchase_materials[0].id, ord1.materialId);
  assert(ctxRes.body.receiving.supplier_instructions_zh.includes(sg.group_short_code));

  // Verify group_short_code is immutable in PostgreSQL once populated
  await assert.rejects(
    () => pool.query(`UPDATE commerce_service_groups SET group_short_code = 'G-MUTATED' WHERE id = $1`, [ord1.groupId]),
    /group_short_code is immutable once assigned/,
  );

  // Cross-tenant isolation check
  await clientB.fetch(`/orders/${ord1.orderId}/send-items`, undefined, "GET", 404);
  await clientB.fetch(`/orders/${ord1.orderId}/parcels`, { tracking_no: "SFWRONGORG99" }, "POST", 404);

  // Verify i18n registration for Wave 38 error codes
  for (const errCode of [
    "PAYMENT_REQUIRED_FOR_SEND_ITEMS",
    "PARCEL_LOCKED_AFTER_RECEIPT",
    "ATTRIBUTION_QTY_MISMATCH",
    "TRACKING_CLAIM_CONFLICT",
  ]) {
    const enMsg = localizeErrorCode(errCode, "en-US");
    const zhMsg = localizeErrorCode(errCode, "zh-CN");
    assert(enMsg && zhMsg && enMsg !== zhMsg, `Missing bilingual error message for ${errCode}`);
  }
});

test("T38-2: Zero-OCR multi-parcel registration, delivery preferences, pre-receipt edit & post-receipt lock", async () => {
  const ord = await createAndSettleCartOrder(clientA, customerA, tShirtId, 12, "W38 Multi-Parcel Tee", true, "W38 Secondary");

  // Update batch delivery preferences
  const initialPreferences = (await clientA.fetch(`/orders/${ord.orderId}/send-items`)).body.preferences;
  assert.equal(initialPreferences.batch_choice_revision, 0);
  const prefRes = await clientA.fetch(`/orders/${ord.orderId}/send-items/preferences`, {
    expected_batch_choice_revision: initialPreferences.batch_choice_revision,
    confirm_batch_choice: true,
    allow_partial_batch_inspection: true,
    batch_delivery_mode: "independent_first",
    tracking_pending_declared: false,
    customer_shipping_note: "Split 2 cartons cleanly",
  });
  assert.equal(prefRes.body.allow_partial_batch_inspection, true);
  assert.equal(prefRes.body.batch_choice, "independent_first");
  assert.equal(prefRes.body.batch_choice_revision, 1);
  assert(Number.isFinite(Date.parse(prefRes.body.batch_choice_at)));
  assert(!("batch_choice_by" in prefRes.body));
  assert.equal(prefRes.body.customer_shipping_note, "Split 2 cartons cleanly");

  const start=(await clientA.fetch(`/orders/${ord.orderId}/send-items`)).body;
  const lineA=start.order_lines.find((l:any)=>l.options?.service_group_id===ord.groupId).id;
  const lineB=start.order_lines.find((l:any)=>l.options?.service_group_id===ord.secondGroupId).id;
  assert.notEqual(lineA,lineB);
  const deadlineA="2036-04-16T15:20:46.123+08:00";
  const deadlineB="2036-04-10T09:45:00+08:00";
  const orderPath=`/orders/${ord.orderId}/parcels`;
  const material=ord.materialId!;
  const note="PO 包裹 A · keep original text";
  const invalidLines=await clientA.fetch(orderPath,{
    tracking_no:"SFW38NOLOSTLINE",order_line_ids:[lineA,lineB],
  },"POST",422);
  assert.equal(invalidLines.body.error.code,"PARCEL_BINDING_LINES_AMBIGUOUS");
  await clientA.fetch(orderPath,{
    tracking_no:"SFW38NOLOSTLINE",service_group_ids:[ord.groupId,ord.secondGroupId],order_line_ids:[lineB,lineA],
  },"POST",404);
  await clientA.fetch(orderPath,{tracking_no:"SFW38NOLOSTLINE",declared_return_deadline_at:"2036-04-16T15:20:46"},"POST",422);
  assert.equal((await pool.query("SELECT 1 FROM tracking_records WHERE tracking_norm='SFW38NOLOSTLINE'")).rowCount,0);
  // Register 2 parcels in one batch directly without any OCR upload
  const regRes = await clientA.fetch(
    `/orders/${ord.orderId}/parcels`,
    {
      parcels: [
        {
          tracking_no: "SFW38MULTI001",
          carrier_code: "sf",
          service_group_ids: [ord.groupId,ord.secondGroupId],
          order_line_ids: [lineA,lineB],
          declared_return_deadline_at: deadlineA,
          customer_note: note,
          expected_parcel_qty: 6,
          supplier_alias: "Supplier Alpha",
          po_ref: "PO-W38-A",
          purchase_material_ids: [ord.materialId!],
        },
        {
          tracking_no: "YTOW38MULTI002",
          carrier_code: "yto",
          service_group_ids: [ord.groupId],
          expected_parcel_qty: 6,
          supplier_alias: "Supplier Beta",
        },
      ],
    },
    "POST",
    201,
  );
  assert.equal(regRes.body.parcels.length, 2);
  const advice1Id = regRes.body.parcels[0].advice_id as string;

  const read=async()=> (await clientA.fetch(`/orders/${ord.orderId}/send-items`)).body.parcels;
  const parcelRows=async(advice:string)=>(await read()).find((p:any)=>p.advice_id===advice).bindings;
  const path=orderPath+"/"+advice1Id+"/binding";
  const advice2Id=regRes.body.parcels[1].advice_id;
  const beforeSecond=await parcelRows(advice2Id);
  const original=await parcelRows(advice1Id);
  assert.equal(original.length,2);
  const a=original.find((r:any)=>r.service_group_id===ord.groupId);
  const b=original.find((r:any)=>r.service_group_id===ord.secondGroupId);
  assert.equal(a.order_line_id,lineA);
  assert.equal(b.order_line_id,lineB);
  assert.match(a.binding_revision,/^\d+$/);
  assert.equal(a.declared_return_deadline_at,new Date(deadlineA).toISOString());
  assert.deepEqual(a.purchase_material_ids,[material]);
  const token=(r:any)=>({binding_id:r.id,expected_binding_revision:r.binding_revision});
  const write=await clientA.fetch(path,{...token(b),expected_parcel_qty:1,supplier_alias:"Factory B",
    po_ref:"B-PO",declared_return_deadline_at:deadlineB,customer_note:"Batch B"},"PATCH");
  assert.notEqual(write.body.binding_revision,b.binding_revision);
  const b1=(await parcelRows(advice1Id)).find((r:any)=>r.id===b.id);
  assert.equal(b1.declared_return_deadline_at,new Date(deadlineB).toISOString());
  assert.equal((await clientA.fetch(path,{...token(b),customer_note:"Stale"},"PATCH",409)).body.error.code,
    "PARCEL_BINDING_CHANGED");
  assert.equal((await clientA.fetch(path,{supplier_alias:"Do not guess"},"PATCH",409)).body.error.code,
    "PARCEL_BINDING_TARGET_REQUIRED");
  await clientA.fetch(path,{...token(a),order_line_ids:[lineB]},"PATCH",404);
  await clientA.fetch(path,{...token(a),service_group_ids:[],order_line_ids:[]},"PATCH",409);
  await clientA.fetch(path,{...token(a),service_group_ids:[ord.secondGroupId],confirm_target_change:true},"PATCH",409);
  await clientA.fetch(path,{...token(beforeSecond[0]),customer_note:"Different waybill"},"PATCH",404);
  await clientB.fetch(path,{...token(a),expected_parcel_qty:1},"PATCH",404);
  await clientA.fetch(orderPath+"/link",{advice_id:advice1Id,service_group_ids:[ord.groupId],customer_note:"Overwrote!"},"POST",409);
  await clientA.fetch(orderPath,{tracking_no:"SFW38MULTI001",carrier_code:"sf",service_group_ids:[ord.groupId]},"POST",409);
  assert.deepEqual((await parcelRows(advice1Id)).find((r:any)=>r.id===a.id),a);

  // Edit binding while parcel is still pre-receipt
  const patchRes = await clientA.fetch(
    `/orders/${ord.orderId}/parcels/${advice1Id}/binding`,
    {
      service_group_ids: [ord.groupId],
      expected_parcel_qty: 8,
      supplier_alias: "Supplier Alpha Revised",
    },
    "PATCH",
    200,
  );
  assert.deepEqual(patchRes.body.service_group_ids.sort(),[ord.groupId,ord.secondGroupId].sort());
  const after=await parcelRows(advice1Id);
  assert.equal(after.length,2);
  const a1=after.find((r:any)=>r.id===a.id);
  assert.equal(patchRes.body.binding_id,a.id);
  assert.deepEqual(a1,{...a,expected_parcel_qty:8,supplier_alias:"Supplier Alpha Revised",
    updated_at:a1.updated_at,binding_revision:patchRes.body.binding_revision});
  assert.equal(a1.po_ref,"PO-W38-A");
  assert.equal(a1.customer_note,note);
  assert.deepEqual(a1.purchase_material_ids,[material]);
  assert.equal(a1.declared_return_deadline_at,new Date(deadlineA).toISOString());
  assert.deepEqual(after.find((r:any)=>r.id===b.id),b1);
  assert.deepEqual(await parcelRows(advice2Id),beforeSecond);

  // Explicit clears affect exactly this row; a lost response replays one save.
  const clear={...token(b1),declared_return_deadline_at:null,customer_note:null,
    purchase_material_ids:[],supplier_alias:null,po_ref:null,expected_parcel_qty:null};
  const requestKey=randomUUID();
  const cleared=(await clientA.fetch(path,clear,"PATCH",200,requestKey)).body;
  assert.deepEqual((await clientA.fetch(path,clear,"PATCH",200,requestKey)).body,cleared);
  const b2=(await parcelRows(advice1Id)).find((r:any)=>r.id===b.id);
  for(const k of ["declared_return_deadline_at","customer_note","supplier_alias","po_ref","expected_parcel_qty"]) {
    assert.equal(b2[k],null,k);
  }
  assert.deepEqual(b2.purchase_material_ids,[]);
  assert.equal(b2.order_line_id,lineB);
  assert.deepEqual((await parcelRows(advice1Id)).find((r:any)=>r.id===a.id),a1);

  // Append creates a genuinely new row. Missing metadata cannot be inherited from A.
  const append=await clientA.fetch(orderPath+"/"+advice2Id+"/binding",{
    append_binding:true,service_group_ids:[ord.secondGroupId],declared_return_deadline_at:deadlineB,
  },"PATCH");
  const appended=await parcelRows(advice2Id);
  assert.equal(appended.length,2);
  assert.deepEqual(appended.find((r:any)=>r.id===beforeSecond[0].id),beforeSecond[0]);
  const rowB=appended.find((r:any)=>r.id===append.body.binding_id);
  assert.equal(rowB.supplier_alias,null);
  assert.equal(rowB.order_line_id,lineB);

  // 046 permits only one ungrouped row. Neither a repeated link nor a partial
  // PATCH may turn line A's deadline into line B's evidence without consent.
  const loose=(await clientA.fetch("/me/parcels",{
    address_id:initialAddressId,tracking_no:"SFW38LINEONLY",carrier_code:"sf",
  },"POST",201)).body.id;
  const toLink={advice_id:loose,order_line_ids:[lineA],declared_return_deadline_at:deadlineA,purchase_material_ids:[material]};
  await clientA.fetch(orderPath+"/link",toLink);
  const from=(await parcelRows(loose))[0];
  const linePath=orderPath+"/"+loose+"/binding";
  assert.equal((await clientA.fetch(orderPath+"/link",{advice_id:loose,order_line_ids:[lineB]},"POST",409)).body.error.code,
    "PARCEL_BINDING_EXISTS");
  assert.equal((await clientA.fetch(linePath,{...token(from),order_line_ids:[lineB]},"PATCH",409)).body.error.code,
    "PARCEL_BINDING_CONFIRM_REQUIRED");
  await clientA.fetch(linePath,{binding_id:from.id,confirm_target_change:true,order_line_ids:[lineB]},"PATCH",409);
  assert.deepEqual((await parcelRows(loose))[0],from);
  await clientA.fetch(linePath,{...token(from),confirm_target_change:true,order_line_ids:[lineB],
    declared_return_deadline_at:null,purchase_material_ids:[]},"PATCH");
  const moved=(await parcelRows(loose))[0];
  assert.equal(moved.id,from.id);
  assert.equal(moved.order_line_id,lineB);
  assert.equal(moved.declared_return_deadline_at,null);
  assert.deepEqual(moved.purchase_material_ids,[]);
  assert.equal(moved.binding_source,"customer_post_link");

  // A real receipt lock on another parcel cannot be bypassed by omitting the
  // count if warehouse identity evidence is already present.
  const legacyPkg=randomUUID();
  await pool.query(`INSERT INTO packages(id,code,org_id,advice_id,received_by,received_at,received_quantity,state)
    VALUES ($1,$2,$3,$4,$5,now(),NULL,'stored')`,[legacyPkg,"P-W38L-"+legacyPkg.slice(0,6),customerA.orgId,loose,receivingId]);
  await pool.query(`INSERT INTO warehouse_items(code,org_id,package_id,intake_batch_id,identity_state,condition_state,custody_state,received_at)
    VALUES($1,$2,$3,$4,'identified','good','stored',now())`,["W38L-"+legacyPkg.slice(0,6),customerA.orgId,legacyPkg,randomUUID()]);
  await clientA.fetch(linePath,{...token(moved),expected_parcel_qty:2},"PATCH",409);
  assert.deepEqual((await parcelRows(loose))[0],moved);

  // Simulate physical warehouse check-in for advice1Id
  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, advice_id, received_by, received_at, received_quantity, state)
     VALUES ($1, $2, $3, $4, $5, now(), 8, 'checked_in')`,
    [pkgId, `P-W38-${pkgId.slice(0, 6)}`, customerA.orgId, advice1Id, receivingId],
  );

  // Reload context -> advice1Id is now locked
  const ctxAfterReceipt = await clientA.fetch(`/orders/${ord.orderId}/send-items`);
  assert.equal(ctxAfterReceipt.body.preferences.batch_choice, "independent_first");
  assert.equal(ctxAfterReceipt.body.preferences.batch_choice_at, prefRes.body.batch_choice_at);
  assert.equal(ctxAfterReceipt.body.preferences.batch_choice_revision, prefRes.body.batch_choice_revision);
  assert.equal(ctxAfterReceipt.body.preferences.effective_group_rules.standard_inspection_supports_independent_batches, true);
  const p1 = ctxAfterReceipt.body.parcels.find((p: { advice_id: string }) => p.advice_id === advice1Id);
  assert.equal(p1.editable_bindings, false);

  const lockErr = await clientA.fetch(
    `/orders/${ord.orderId}/parcels/${advice1Id}/binding`,
    { service_group_ids: [ord.groupId], expected_parcel_qty: 4 },
    "PATCH",
    409,
  );
  assert.equal(lockErr.body.error.code, "PARCEL_LOCKED_AFTER_RECEIPT");
  await clientA.fetch(orderPath+"/link",{advice_id:advice1Id,declared_return_deadline_at:null},"POST",409);
  await clientA.fetch(orderPath,{tracking_no:"SFW38MULTI001",carrier_code:"sf",customer_note:"Locked"},"POST",409);
  assert.deepEqual((await parcelRows(advice1Id)).find((r:any)=>r.id===a.id),a1);
});

test("T38-2u: Same serializer used by the browser distinguishes omitted and cleared values, always in warehouse time",async()=>{
  const {chinaDeadline,deadlineInstant,deadlineRemaining,bindingPayload}=await import("../app/send-items-bindings");
  const stamp="2035-04-23T12:04:05.678Z";
  const row={id:randomUUID(),binding_revision:"1780000000000123",service_group_id:randomUUID(),
    declared_return_deadline_at:stamp,customer_note:"客注 verbatim",supplier_alias:"AB",po_ref:"PO",
    purchase_material_ids:[randomUUID()],expected_parcel_qty:4};
  const fields=new FormData();
  fields.set("target","group:"+row.service_group_id);
  fields.set("deadline",chinaDeadline(stamp));
  fields.set("materials",row.purchase_material_ids[0]);
  for(const name of ["supplier_alias","po_ref","customer_note"] as const) fields.set(name,row[name]);
  fields.set("expected_parcel_qty","6");
  const token={binding_id:row.id,expected_binding_revision:row.binding_revision};
  assert.deepEqual(bindingPayload(fields,"",row),{...token,expected_parcel_qty:6});
  assert.equal(chinaDeadline(stamp),"2035-04-23T20:04:05.678");
  assert.equal(deadlineInstant("2035-04-23T20:04:05.678"),stamp);
  assert.equal(deadlineInstant("2035-04-24T00:00"),"2035-04-23T16:00:00.000Z");
  assert.match(deadlineRemaining(100,100,(_,en)=>en),/passed/);
  assert.match(deadlineRemaining(60_000,0,(zh)=>zh),/剩余.*1 分钟/);
  fields.delete("materials");
  fields.set("deadline","");
  fields.set("customer_note","");
  fields.set("expected_parcel_qty","4");
  assert.deepEqual(bindingPayload(fields,"",row),{...token,purchase_material_ids:[],declared_return_deadline_at:null,customer_note:null});
  fields.set("target","order");
  fields.set("confirm","on");
  assert.deepEqual(bindingPayload(fields,"",row),{...token,purchase_material_ids:[],declared_return_deadline_at:null,customer_note:null,
    confirm_target_change:true,service_group_ids:[],order_line_ids:[]});
});

test("T38-3: T59 historical warehouse address snapshot protection & T63 zero-order pre-arrived parcel post-linking", async () => {
  const ord1 = await createAndSettleCartOrder(clientA, customerA, tShirtId, 5, "W38 Historical Addr Tee", true);

  // Register parcel under initial warehouse address
  const reg = await clientA.fetch(
    `/orders/${ord1.orderId}/parcels`,
    {
      tracking_no: "SFW38HISTADDR01",
      carrier_code: "sf",
      service_group_ids: [ord1.groupId],
      expected_parcel_qty: 5,
    },
    "POST",
    201,
  );
  const adviceId = reg.body.parcels[0].advice_id as string;

  // Trigger DB immutability test on frozen snapshot
  await assert.rejects(
    () =>
      pool.query(
        `UPDATE order_send_items_configs SET receiving_address_snapshot = '{"tampered":true}'::jsonb WHERE order_id = $1`,
        [ord1.orderId],
      ),
    /Frozen receiving_address_snapshot on order_send_items_configs is immutable/,
  );

  // Rotate default warehouse address to a new active address
  const newAddrId = randomUUID();
  await pool.query(`UPDATE warehouse_addresses SET is_default = false, active = false WHERE id = $1`, [initialAddressId]);
  await pool.query(
    `INSERT INTO warehouse_addresses (id, address_zh, address_en, contact_name, contact_phone, active, is_default)
     VALUES ($1, '广东省东莞市南城街道新仓88号', '88 Nancheng New Hub, Dongguan, Guangdong', 'QCW New Hub', '13900008888', true, true)`,
    [newAddrId],
  );

  // Old order frozen snapshot remains on initialAddressId & address_rotated = true
  const rotatedCtx = await clientA.fetch(`/orders/${ord1.orderId}/send-items`);
  assert.equal(rotatedCtx.body.receiving.address_rotated, true);
  assert.equal(rotatedCtx.body.preferences.batch_choice, null);
  assert.equal(rotatedCtx.body.preferences.batch_choice_at, null);
  assert.equal(rotatedCtx.body.preferences.effective_group_rules.standard_inspection_supports_independent_batches, false);
  assert.equal(rotatedCtx.body.receiving.order_frozen_snapshot.address_id, initialAddressId);
  assert.equal(rotatedCtx.body.receiving.current_default_address.id, newAddrId);
  const oldParcel = rotatedCtx.body.parcels.find((p: { advice_id: string }) => p.advice_id === adviceId);
  assert.equal(oldParcel.address_id, initialAddressId);
  assert.equal(oldParcel.address_snapshot_is_historical, true);

  // Parcel context endpoint also surfaces historical address flag + bindings
  const pCtx = await clientA.fetch(`/me/parcels/${adviceId}/context`);
  assert.equal(pCtx.body.address_id, initialAddressId);
  assert.equal(pCtx.body.address_snapshot_is_historical, true);
  assert.equal(pCtx.body.bindings.length, 1);

  // T63: Unlinked parcel arrives before order exists -> linked later to newly paid order
  const unlinkedReg = await clientA.fetch(
    "/me/parcels",
    {
      address_id: newAddrId,
      tracking_no: "ZTOW38ZEROORDER01",
      carrier_code: "zto",
    },
    "POST",
    201,
  );
  const unlinkedAdviceId = unlinkedReg.body.id as string;

  const earlyPackage=randomUUID();
  await pool.query(`INSERT INTO packages(id,code,org_id,advice_id,received_by,received_at,received_quantity,state)
    VALUES ($1,$2,$3,$4,$5,now(),5,'checked_in')`,
    [earlyPackage,"P38-ARR-"+earlyPackage.slice(0,7),customerA.orgId,unlinkedAdviceId,receivingId]);

  const ord2=await createAndSettleCartOrder(clientA,customerA,tShirtId,4,"W38 Post-Link Order",true,"Second post-link group");
  const preLinkCtx=await clientA.fetch(`/orders/${ord2.orderId}/send-items`);
  assert(preLinkCtx.body.unlinked_parcels.some((u:any)=>u.advice_id===unlinkedAdviceId&&u.received_quantity===5));
  const linkPath=`/orders/${ord2.orderId}/parcels/link`;
  const first={service_group_ids:[ord2.groupId],expected_parcel_qty:4,supplier_alias:"Early Sender Co.",
    customer_note:"到仓原文 · first",purchase_material_ids:[ord2.materialId!],declared_return_deadline_at:"2035-10-18T10:00:00+08:00"};
  const second={service_group_ids:[ord2.secondGroupId],expected_parcel_qty:1,supplier_alias:"Second",
    declared_return_deadline_at:"2035-10-16T02:00:00Z"};
  const firstLine=preLinkCtx.body.order_lines.find((l:any)=>l.options?.service_group_id===ord2.groupId).id;
  const link=(bindings:unknown[])=>({advice_id:unlinkedAdviceId,bindings});
  // Every rejected request must leave the counted parcel eligible for a real first link.
  await clientA.fetch(linkPath,{...link([first,second]),...first},"POST",422);
  await clientA.fetch(linkPath,link([first,first]),"POST",409);
  await clientA.fetch(linkPath,link([first,{order_line_ids:[firstLine]}]),"POST",409);
  await clientA.fetch(linkPath,link([first,{...second,service_group_ids:[ord1.groupId]}]),"POST",404);
  assert.equal((await clientA.fetch(linkPath,link([first,{...second,purchase_material_ids:[ord1.materialId!]}]),"POST",404)).body.error.code,
    "PURCHASE_MATERIAL_NOT_FOUND");
  assert.equal((await pool.query("SELECT 1 FROM advice_orders WHERE advice_id=$1",[unlinkedAdviceId])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM parcel_group_bindings WHERE advice_id=$1",[unlinkedAdviceId])).rowCount,0);
  const key=randomUUID();
  const bound=link([first,second]);
  const linkRes=await clientA.fetch(linkPath,bound,"POST",200,key);
  assert.deepEqual(linkRes.body.service_group_ids,[ord2.groupId,ord2.secondGroupId]);
  assert.deepEqual((await clientA.fetch(linkPath,bound,"POST",200,key)).body,linkRes.body);

  const linkedCtx=await clientA.fetch(`/orders/${ord2.orderId}/send-items`);
  assert.equal(linkedCtx.body.preferences.batch_choice,null);
  const early=linkedCtx.body.parcels.find((p:any)=>p.advice_id===unlinkedAdviceId);
  assert.equal(early.editable_bindings,false);
  assert.equal(early.bindings.length,2);
  for(const row of [first,second]) {
    const b=early.bindings.find((r:any)=>r.service_group_id===row.service_group_ids[0]);
    assert.equal(b.expected_parcel_qty,row.expected_parcel_qty);
    assert.equal(b.binding_source,"customer_post_link");
    assert.equal(b.declared_return_deadline_at,new Date(row.declared_return_deadline_at).toISOString());
    assert.deepEqual(b.purchase_material_ids,"purchase_material_ids" in row?row.purchase_material_ids:[]);
    assert.equal(b.customer_note,"customer_note" in row?row.customer_note:null);
  }
  await clientA.fetch(linkPath,bound,"POST",409);
  await clientA.fetch(`/orders/${ord2.orderId}/parcels/${unlinkedAdviceId}/binding`,{
    binding_id:early.bindings[0].id,declared_return_deadline_at:null,
  },"PATCH",409);
  await clientA.fetch(`/orders/${ord1.orderId}/parcels/link`,{advice_id:unlinkedAdviceId,service_group_ids:[ord1.groupId]},"POST",409);
  assert.equal((await pool.query("SELECT received_quantity FROM packages WHERE id=$1",[earlyPackage])).rows[0].received_quantity,5);

  // Customer B cannot hijack Customer A's unlinked parcel
  const ordB = await createAndSettleCartOrder(clientB, customerB, tShirtId, 2, "W38 CustB Order", true);
  await clientA.fetch(`/orders/${ord1.orderId}/parcels/${adviceId}/binding`,{purchase_material_ids:[ordB.materialId]},"PATCH",404);
  await clientB.fetch(
    `/orders/${ordB.orderId}/parcels/link`,
    { advice_id: unlinkedAdviceId, service_group_ids: [ordB.groupId] },
    "POST",
    404,
  );
});

test("T38-4: Same-category multi-order photo disambiguation (RUX03/R04): split assignment, sum validation & uncommissioned hold", async () => {
  const ordA1 = await createAndSettleCartOrder(clientA, customerA, tShirtId, 4, "Same-Cat Batch A1", false);
  const ordA2 = await createAndSettleCartOrder(clientA, customerA, tShirtId, 2, "Same-Cat Batch A2", false);

  const advRes = await clientA.fetch(
    "/me/parcels",
    {
      address_id: (await pool.query<{ id: string }>(`SELECT id FROM warehouse_addresses WHERE is_default = true AND active = true LIMIT 1`)).rows[0]!.id,
      tracking_no: "SFW38SAMECAT01",
      carrier_code: "sf",
    },
    "POST",
    201,
  );
  const adviceId = advRes.body.id as string;

  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, advice_id, received_by, received_at, received_quantity, state)
     VALUES ($1, $2, $3, $4, $5, now(), 6, 'checked_in')`,
    [pkgId, `P-ATTR-${pkgId.slice(0, 6)}`, customerA.orgId, adviceId, receivingId],
  );
  await pool.query(
    `UPDATE tracking_records SET package_id = $1 WHERE advice_id = $2`,
    [pkgId, adviceId],
  );
  const photoId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, package_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, 'intake_open', $4, 'image/jpeg', 2048, $5, 'ready', $6)`,
    [photoId, customerA.orgId, pkgId, `test/${photoId}.jpg`, "b".repeat(64), receivingId],
  );

  // Warehouse receiving creates same-category multi-order photo attribution request
  const reqCreate = await receivingClient.fetch(
    `/staff/parcels/${pkgId}/attribution-requests`,
    {
      observed_qty: 6,
      observed_summary: "6 black combed-cotton tees matching 2 same-category T-shirt orders",
      photo_media_ids: [photoId],
      candidates: [
        { order_id: ordA1.orderId, service_group_id: ordA1.groupId, note: "Looks like A1 bulk" },
        { order_id: ordA2.orderId, service_group_id: ordA2.groupId, note: "Looks like A2 follow-up" },
      ],
    },
    "POST",
    201,
  );
  const attrReqId = reqCreate.body.id as string;

  // Customer A sees it inside attribution requests endpoint & parcel context
  const listA = await clientA.fetch("/me/parcel-attribution-requests");
  assert(listA.body.requests.some((r: { id: string }) => r.id === attrReqId));

  // Cross-org Customer B cannot resolve it
  await clientB.fetch(
    `/me/parcel-attribution-requests/${attrReqId}/resolve`,
    { action: "hold_as_uncommissioned", reason: "hijack attempt" },
    "POST",
    404,
  );

  // Sum mismatch (4 + 1 != 6) rejected with 422 ATTRIBUTION_QTY_MISMATCH
  const mismatch = await clientA.fetch(
    `/me/parcel-attribution-requests/${attrReqId}/resolve`,
    {
      action: "assign_targets",
      targets: [
        { order_id: ordA1.orderId, service_group_id: ordA1.groupId, allocated_qty: 4 },
        { order_id: ordA2.orderId, service_group_id: ordA2.groupId, allocated_qty: 1 },
      ],
    },
    "POST",
    422,
  );
  assert.equal(mismatch.body.error.code, "ATTRIBUTION_QTY_MISMATCH");

  // Duplicate target rejected with 422 DUPLICATE_ATTRIBUTION_TARGET
  const dupTarget = await clientA.fetch(
    `/me/parcel-attribution-requests/${attrReqId}/resolve`,
    {
      action: "assign_targets",
      targets: [
        { order_id: ordA1.orderId, service_group_id: ordA1.groupId, allocated_qty: 3 },
        { order_id: ordA1.orderId, service_group_id: ordA1.groupId, allocated_qty: 3 },
      ],
    },
    "POST",
    422,
  );
  assert.equal(dupTarget.body.error.code, "DUPLICATE_ATTRIBUTION_TARGET");

  // Valid split assignment (4 -> A1, 2 -> A2)
  const resolved = await clientA.fetch(`/me/parcel-attribution-requests/${attrReqId}/resolve`, {
    action: "assign_targets",
    targets: [
      { order_id: ordA1.orderId, service_group_id: ordA1.groupId, allocated_qty: 4 },
      { order_id: ordA2.orderId, service_group_id: ordA2.groupId, allocated_qty: 2 },
    ],
    note: "4 pcs belong to A1, 2 pcs belong to A2",
  });
  assert.equal(resolved.body.status, "resolved_assigned");

  const links = await pool.query<{ order_id: string }>(
    `SELECT order_id FROM advice_orders WHERE advice_id = $1`,
    [adviceId],
  );
  assert.equal(links.rowCount, 2);

  // Double resolve returns 409 ATTRIBUTION_ALREADY_RESOLVED
  const doubleRes = await clientA.fetch(
    `/me/parcel-attribution-requests/${attrReqId}/resolve`,
    { action: "hold_as_uncommissioned", reason: "double resolve" },
    "POST",
    409,
  );
  assert.equal(doubleRes.body.error.code, "ATTRIBUTION_ALREADY_RESOLVED");

  // DB immutability trigger prevents reverting a resolved attribution request
  await assert.rejects(
    () => pool.query(`UPDATE parcel_attribution_requests SET status = 'pending_customer' WHERE id = $1`, [attrReqId]),
    /Resolved parcel_attribution_requests are immutable/,
  );

  // Second request tests hold_as_uncommissioned
  const pkgHoldId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, received_quantity, state)
     VALUES ($1, $2, $3, $4, now(), 3, 'checked_in')`,
    [pkgHoldId, `P-HOLD-${pkgHoldId.slice(0, 6)}`, customerA.orgId, receivingId],
  );
  await pool.query(
    `INSERT INTO tracking_records (id, org_id, direction, package_id, carrier_code, tracking_norm, generation, transport_state, sync_state)
     VALUES ($1, $2, 'inbound', $3, 'sf', 'SFW38HOLD02', 1, 'delivered', 'active')`,
    [randomUUID(), customerA.orgId, pkgHoldId],
  );
  const holdPhotoId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, package_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, 'intake_open', $4, 'image/jpeg', 2048, $5, 'ready', $6)`,
    [holdPhotoId, customerA.orgId, pkgHoldId, `test/${holdPhotoId}.jpg`, "c".repeat(64), receivingId],
  );
  const reqHold = await receivingClient.fetch(
    `/staff/parcels/${pkgHoldId}/attribution-requests`,
    {
      observed_qty: 3,
      observed_summary: "3 unexpected tees",
      photo_media_ids: [holdPhotoId],
      candidates: [{ order_id: ordA1.orderId, service_group_id: ordA1.groupId }],
    },
    "POST",
    201,
  );
  const holdRes = await clientA.fetch(`/me/parcel-attribution-requests/${reqHold.body.id}/resolve`, {
    action: "hold_as_uncommissioned",
    reason: "Keep as uncommissioned stock for future order",
  });
  assert.equal(holdRes.body.status, "resolved_uncommissioned_hold");
});

test("T38-5: Unclaimed parcel self-claim anti-duplicate/anti-conflict + R07 controlled pre-report exit review", async () => {
  // Unclaimed parcel sitting at warehouse without org assignment
  const unPkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, received_quantity, condition_note, state)
     VALUES ($1, $2, NULL, $3, now(), 5, 'unclaimed arrival', 'checked_in')`,
    [unPkgId, `P-UNCL-${unPkgId.slice(0, 6)}`, receivingId],
  );
  await pool.query(
    `INSERT INTO tracking_records (id, org_id, direction, package_id, carrier_code, tracking_norm, generation, transport_state, sync_state)
     VALUES ($1, NULL, 'inbound', $2, 'sf', 'SFW38UNCLAIMED99', 1, 'delivered', 'active')`,
    [randomUUID(), unPkgId],
  );
  const proofMediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, 'attachment', $3, 'image/jpeg', 1024, $4, 'ready', $5)`,
    [proofMediaId, customerA.orgId, `test/${proofMediaId}.jpg`, "d".repeat(64), customerA.userId],
  );
  const proofMediaBId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, 'attachment', $3, 'image/jpeg', 1024, $4, 'ready', $5)`,
    [proofMediaBId, customerB.orgId, `test/${proofMediaBId}.jpg`, "e".repeat(64), customerB.userId],
  );

  const ordA = await createAndSettleCartOrder(clientA, customerA, tShirtId, 5, "W38 Claim Target", false, "Proof B");

  // Customer A claims -> creates pending claim ticket (packages.org_id MUST stay NULL until staff approval)
  const claim1 = await clientA.fetch(
    "/me/parcels/claim",
    {
      tracking_no: "SFW38UNCLAIMED99",
      carrier_code: "sf",
      proof_media_id: proofMediaId,
      note: "Taobao order 998811",
    },
    "POST",
    201,
  );
  assert.equal(claim1.body.state, "open");

  const pkgCheck = await pool.query<{ org_id: string | null }>(`SELECT org_id FROM packages WHERE id = $1`, [unPkgId]);
  assert.equal(pkgCheck.rows[0]?.org_id, null);

  // Same-org claim returns idempotent active pending ticket (201/200 without duplicate ticket)
  const replay = await clientA.fetch(
    "/me/parcels/claim",
    {
      tracking_no: "SFW38UNCLAIMED99",
      carrier_code: "sf",
      proof_media_id: proofMediaId,
    },
    "POST",
    201,
  );
  assert.equal(replay.body.id, claim1.body.id);
  assert.equal(replay.body.idempotent_replay, true);

  // Rival Customer B cannot hijack the same unclaimed parcel while claim is pending (409 TRACKING_CLAIM_CONFLICT)
  const rivalErr = await clientB.fetch(
    "/me/parcels/claim",
    {
      tracking_no: "SFW38UNCLAIMED99",
      carrier_code: "sf",
      proof_media_id: proofMediaBId,
    },
    "POST",
    409,
  );
  assert.equal(rivalErr.body.error.code, "TRACKING_CLAIM_CONFLICT");

  // Carrierless unclaimed parcel claimed with 'sf' also blocks rival claim using 'yto'
  const nullCarPkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, received_quantity, condition_note, state)
     VALUES ($1, $2, NULL, $3, now(), 2, 'carrierless arrival', 'checked_in')`,
    [nullCarPkgId, `P-NOCAR-${nullCarPkgId.slice(0, 6)}`, receivingId],
  );
  await pool.query(
    `INSERT INTO tracking_records (id, org_id, direction, package_id, carrier_code, tracking_norm, generation, transport_state, sync_state)
     VALUES ($1, NULL, 'inbound', $2, NULL, 'NOCARRIERTRACK88', 1, 'delivered', 'active')`,
    [randomUUID(), nullCarPkgId],
  );
  await clientA.fetch(
    "/me/parcels/claim",
    { tracking_no: "NOCARRIERTRACK88", carrier_code: "sf", proof_media_id: proofMediaId },
    "POST",
    201,
  );
  const crossCarrierErr = await clientB.fetch(
    "/me/parcels/claim",
    { tracking_no: "NOCARRIERTRACK88", carrier_code: "yto", proof_media_id: proofMediaBId },
    "POST",
    409,
  );
  assert.equal(crossCarrierErr.body.error.code, "TRACKING_CLAIM_CONFLICT");

  // Controlled Pre-Report Exit Request (R07)
  const exitReq = await clientA.fetch(
    `/orders/${ordA.orderId}/send-items/exit-request`,
    {
      reason: "cancelled_before_inspection",
      exit_action: "forward_domestic",
      customer_note: "Need direct forward before QC inspection starts",
      destination: {
        recipient: "Forwarder Hub A",
        phone: "13800001234",
        address: "Shenzhen Baoan District Forwarder Bay 9",
      },
    },
    "POST",
    201,
  );
  const manualId = exitReq.body.id as string;
  assert.equal(exitReq.body.status, "pending_warehouse_review");
  assert.equal(exitReq.body.physical_review_required,true);
  await clientA.fetch(`/staff/exit-requests/${manualId}/review`, { decision: "approve", note: "self approve" }, "POST", 403);
  // A pre-arrival cancellation request or an unclaimed parcel is not permission to ship.
  const insufficient=await adminClient.fetch(`/staff/exit-requests/${manualId}/review`, {
    decision:"approve",note:"No confirmed physical unit yet.",
  },"POST",409);
  assert.equal(insufficient.body.error.code,"PRE_REPORT_EXIT_INVALID");
  const rejected=await adminClient.fetch(`/staff/exit-requests/${manualId}/review`,{
    decision:"reject",note:"Please confirm the actual goods after the warehouse receives them.",
  });
  assert.equal(rejected.body.status,"rejected");
  // A real receiving batch for two unassigned units on the paid order. The unclaimed parcel stays untouched.
  const deadlineA=new Date(Date.now()+7*86400_000).toISOString();
  const deadlineB=new Date(Date.now()+2*86400_000).toISOString();
  const register=await clientA.fetch(`/orders/${ordA.orderId}/parcels`,{
    parcels:[
      {tracking_no:"SFW38PROOFAB01",carrier_code:"sf",service_group_ids:[ordA.groupId],declared_return_deadline_at:deadlineA},
      {tracking_no:"SFW38PROOFAB01",carrier_code:"sf",service_group_ids:[ordA.secondGroupId],declared_return_deadline_at:deadlineB},
    ],
  },"POST",201);
  const advice=register.body.parcels[0].advice_id;
  assert.equal(register.body.parcels[1].advice_id,advice);
  const wh=randomUUID(),parcel=randomUUID(),unit=randomUUID(),peer=randomUUID();
  await pool.query(`INSERT INTO warehouses(id,warehouse_code,name_zh,name_en,status)
    VALUES($1,$2,'退寄仓','Early return warehouse','active')`,[wh,'WR38-'+wh.slice(0,6)]);
  await pool.query(`INSERT INTO packages(id,code,org_id,warehouse_id,received_by,received_at,received_quantity,state,unpack_status,advice_id)
    VALUES ($1,$2,$3,$4,$5,now(),4,'stored','contents_mapped',$6)`,[parcel,'P38-'+parcel.slice(0,6),customerA.orgId,wh,receivingId,advice]);
  for(const id of [unit,peer])await pool.query(`INSERT INTO warehouse_items
    (id,code,org_id,package_id,service_group_id,commission_state,intake_batch_id,identity_state,condition_state,custody_state,received_at)
    VALUES($1,$2,$3,$4,$5,'uncommissioned',$6,'pending','good','stored',now())`,
    [id,'S-38-'+id.slice(0,8).toUpperCase(),customerA.orgId,parcel,ordA.groupId,randomUUID()]);
  const found=(await receivingClient.fetch(`/staff/packages/${parcel}/identify`,{
    revision:1,mode:"wrong_item_exception",item_ids:[unit,peer],order_id:ordA.orderId,service_group_id:ordA.groupId,
    note:"Two confirmed mismatched units for this order.",
  })).body;
  assert.equal(found.exception.item_id,null);
  const options=(await clientA.fetch(`/orders/${ordA.orderId}/send-items`)).body.exit_units;
  assert.deepEqual(options.map((r:{item_id:string})=>r.item_id).sort(),[unit,peer].sort());
  for (const option of options) assert.equal(option.declared_deadline,deadlineA,"Audited A cannot inherit B's earlier deadline.");
  // Same parcel, but this confirmed overage has no group or assigned line.
  // The paid order alone cannot select either sibling's deadline.
  const extra=randomUUID(),assignedB=randomUUID();
  for (const id of [extra,assignedB]) await pool.query(`INSERT INTO warehouse_items
    (id,code,org_id,package_id,commission_state,intake_batch_id,identity_state,condition_state,custody_state,received_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'stored',now())`, [id,"W38-"+id.slice(0,10),customerA.orgId,parcel,
      id===extra?"uncommissioned":"assigned_to_order",randomUUID(),id===extra?"pending":"identified",id===extra?"good":"damaged"]);
  const pkgRevision=(await pool.query("SELECT revision FROM packages WHERE id=$1",[parcel])).rows[0].revision;
  await receivingClient.fetch(`/staff/packages/${parcel}/identify`,{
    revision:pkgRevision,mode:"uncommissioned_extra",item_ids:[extra],order_id:ordA.orderId,
    note:"Confirmed extra with no verified group.",
  });
  // Legacy assignments can carry a real converted order line without
  // warehouse_items.service_group_id. Reuse a real paid expected position.
  const linked=await pool.query(`INSERT INTO order_line_item_links(org_id,order_line_id,expected_item_id,item_id,linked_at)
    SELECT l.org_id,l.id,e.id,$3,now() FROM order_lines l JOIN expected_items e ON e.order_line_id=l.id
      WHERE l.order_id=$1 AND l.options->>'service_group_id'=$2 AND e.in_scope ORDER BY e.position LIMIT 1`,
    [ordA.orderId,ordA.secondGroupId,assignedB]);
  assert.equal(linked.rowCount,1);
  const deadlines=(await clientA.fetch(`/orders/${ordA.orderId}/send-items`)).body.exit_units;
  assert.equal(deadlines.find((r:any)=>r.item_id===extra).declared_deadline,null);
  assert.equal(deadlines.find((r:any)=>r.item_id===assignedB).declared_deadline,deadlineB);
  assert.equal(deadlines.find((r:any)=>r.item_id===unit).declared_deadline,deadlineA);
  const itemCode=options.find((r:{item_id:string})=>r.item_id===unit).code;
  const detail=(await clientA.fetch("/me/inventory?code="+itemCode)).body.rows[0];
  assert.equal(detail.order_no,null,"An exception is not an inspection assignment.");
  assert.equal(detail.exit_order_no,ordA.orderPublicNo);
  assert.equal(detail.needs_exit_review,true);
  await clientB.fetch("/me/inventory?code="+itemCode,undefined,"GET",404);
  const legacy=await clientA.fetch(`/me/items/${unit}/dispositions`,{
    action:"to_domestic_address",destination:{recipient:"Owner",phone:"13800001234",address:"Shenzhen sorting hub"},
    terms_version_id:randomUUID(),
  },"POST",409);
  assert.equal(legacy.body.error.code,"PRE_REPORT_EXIT_INVALID");
  const scoped={item_ids:[unit],reason:"wrong_item",exit_action:"forward_domestic",customer_note:"Forward the confirmed wrong item",
    destination:{recipient:"Forwarder Hub A",phone:"13800001234",address:"Shenzhen Baoan District Forwarder Bay 9"}};
  const create=`/orders/${ordA.orderId}/send-items/exit-request`;
  // A real warehouse with allow_dispatch=false cannot inherit open domestic defaults.
  assert.equal(options[0].enabled_dispatch_channels,null);
  assert.equal((await clientA.fetch(create,scoped,"POST",409)).body.error.code,"DISPATCH_CHANNEL_DISABLED");
  await pool.query("UPDATE warehouses SET allow_dispatch=true WHERE id=$1 AND status='active'",[wh]);
  const withdrawn=(await clientA.fetch(create,scoped,"POST",201)).body;
  await clientB.fetch(`/me/exit-requests/${withdrawn.id}/withdraw`,{reason:"Wrong customer."},"POST",404);
  await clientA.fetch(`/me/exit-requests/${withdrawn.id}/withdraw`,{reason:"Need to correct address."});
  await adminClient.fetch(`/staff/exit-requests/${withdrawn.id}/review`,{decision:"approve",note:"Not active."},"POST",409);
  const exitId=(await clientA.fetch(create,scoped,"POST",201)).body.id;
  const persisted=(await pool.query("SELECT return_deadline_at FROM pre_report_exit_scopes WHERE request_id=$1",[exitId])).rows[0];
  assert.equal(new Date(persisted.return_deadline_at).toISOString(),deadlineA);
  await clientA.fetch(`/staff/exit-requests/${exitId}/review`, { decision: "approve", note: "self approve" }, "POST", 403);
  assert.equal((await pool.query("SELECT org_id FROM packages WHERE id=$1",[unPkgId])).rows[0].org_id,null);
  // Warehouse admin approves pre-report exit request
  const approved = await adminClient.fetch(`/staff/exit-requests/${exitId}/review`, {
    decision: "approve",
    note: "Verified pre-report exit before lab open-box",
  });
  assert.equal(approved.body.status, "approved_for_exit");

  // Double review rejected (409 EXIT_REQUEST_ALREADY_REVIEWED)
  const doubleReview = await adminClient.fetch(
    `/staff/exit-requests/${exitId}/review`,
    { decision: "reject", note: "too late" },
    "POST",
    409,
  );
  assert.equal(doubleReview.body.error.code, "EXIT_REQUEST_ALREADY_REVIEWED");
});

test("T38-6: Only an explicit same-order customer choice authorizes early batches; notes and replays cannot grant or restore it", async () => {
  const { orderId } = await createAndSettleCartOrder(clientA, customerA, tShirtId, 2, "W38 Customer Batch Choice");
  const path = `/orders/${orderId}/send-items`;
  const save = `${path}/preferences`;
  const legacyDefaults = { batch_delivery_mode: "independent_first", allow_partial_batch_inspection: true };
  const { verifiedBatchPreference } = await import("../app/customer-send-items");
  const optIn = { ...legacyDefaults, confirm_batch_choice: true, expected_batch_choice_revision: 0 };
  const read = async () => (await clientA.fetch(path)).body.preferences;
  const stored = async () => (await pool.query(
    `SELECT batch_choice_by, batch_choice_at::text AS choice_time, batch_choice_revision, updated_by, batch_delivery_mode,
            allow_partial_batch_inspection
       FROM order_send_items_configs WHERE order_id=$1 AND org_id=$2`,
    [orderId, customerA.orgId],
  )).rows[0]!;
  const audits = async () => (await pool.query(
    `SELECT actor_id, actor_type, after FROM audit_events WHERE action='send_items.preferences_updated'
       AND entity_type='orders' AND entity_id=$1 ORDER BY id`,
    [orderId],
  )).rows;

  // Historical defaults and updated_by can be present even without a choice.
  const initial = await read();
  assert.equal(initial.batch_choice, null);
  assert.equal(initial.batch_choice_at, null);
  assert.equal(initial.batch_choice_revision, 0);
  assert.equal(initial.batch_choice_editable, true);
  assert.equal(initial.effective_group_rules.standard_inspection_supports_independent_batches, false);
  assert(!("batch_choice_by" in initial));
  await clientB.fetch(save, optIn, "POST", 404);
  await adminClient.fetch(save, optIn, "POST", 403);
  for (const input of [
    { batch_delivery_mode: "independent_first" }, { allow_partial_batch_inspection: true },
    { confirm_batch_choice: true },
    { confirm_batch_choice: true, batch_delivery_mode: "independent_first" },
    { confirm_batch_choice: true, allow_partial_batch_inspection: true },
  ]) {
    const invalid = await clientA.fetch(save, input, "POST", 422);
    assert.equal(invalid.body.error.code, "INVALID_REQUEST");
  }
  const noVersion = await clientA.fetch(save, { ...legacyDefaults, confirm_batch_choice: true }, "POST", 409);
  assert.equal(noVersion.body.error.code, "VERSION_CONFLICT");
  assert.equal((await audits()).length, 0);

  for (const input of [{}, { tracking_pending_declared: true }, { customer_shipping_note: "Split delivery" }]) {
    const response = await clientA.fetch(save, input);
    assert.equal(response.body.batch_choice, null);
    assert.equal(response.body.batch_choice_at, null);
  }
  // Older forms sent both default fields even when only the note changed.
  const oldForm = await clientA.fetch(save, { ...legacyDefaults, customer_shipping_note: "Three parcels" });
  assert.equal(oldForm.body.customer_shipping_note, "Three parcels");
  assert.equal(oldForm.body.batch_choice_ignored, true);
  assert.equal(oldForm.body.batch_choice, null);
  assert.equal(oldForm.body.batch_choice_at, null);
  const unsigned = await stored();
  assert.equal(unsigned.updated_by, customerA.userId);
  assert.equal(unsigned.batch_delivery_mode, "independent_first");
  assert.equal(unsigned.allow_partial_batch_inspection, true);
  assert.equal(unsigned.batch_choice_by, null);
  assert.equal(unsigned.choice_time, null);
  assert.equal(unsigned.batch_choice_revision, 0);
  assert.equal((await read()).effective_group_rules.standard_inspection_supports_independent_batches, false);
  const prior = await audits();
  assert.equal(prior.length, 4);
  assert.equal(prior.at(-1)!.after.batch_choice_ignored, true);
  for (const { after } of prior) {
    assert.equal(after.batch_choice_submitted, false);
    assert.equal(after.batch_choice_changed, false);
    assert.equal(after.batch_choice, null);
  }
  const incomplete = { code: "23514", constraint: "order_send_items_batch_choice_complete" };
  await assert.rejects(pool.query(
    "UPDATE order_send_items_configs SET batch_choice_at=clock_timestamp() WHERE order_id=$1", [orderId],
  ), incomplete);
  await assert.rejects(pool.query(
    "UPDATE order_send_items_configs SET batch_choice_by=updated_by WHERE order_id=$1", [orderId],
  ), incomplete);

  // Concurrent same-key submissions commit exactly one authorization and audit.
  const key = randomUUID();
  const [first, retry] = await Promise.all([
    clientA.fetch(save, optIn, "POST", 200, key), clientA.fetch(save, optIn, "POST", 200, key),
  ]);
  assert.deepEqual(first.body, retry.body);
  assert.equal(first.body.batch_choice, "independent_first");
  assert.equal(first.body.batch_choice_ignored, false);
  assert.equal(first.body.batch_choice_revision, 1);
  assert(Number.isFinite(Date.parse(first.body.batch_choice_at)));
  const authorized = await stored();
  assert.equal(authorized.batch_choice_by, customerA.userId);
  assert(authorized.choice_time);
  const grants = await audits();
  assert.equal(grants.length, prior.length + 1);
  const grant = grants.at(-1)!;
  assert.equal(grant.actor_type, "customer");
  assert.equal(grant.actor_id, customerA.userId);
  assert.equal(grant.after.previous_batch_choice, null);
  assert.equal(grant.after.batch_choice, "independent_first");
  assert.equal(grant.after.batch_choice_at, first.body.batch_choice_at);
  assert.equal(grant.after.batch_choice_submitted, true);
  assert.equal(grant.after.batch_choice_confirmed, true);
  assert.equal(grant.after.previous_batch_choice_revision, 0);
  assert.equal(grant.after.batch_choice_revision, 1);
  assert.equal(grant.after.batch_choice_changed, true);
  await assert.rejects(pool.query(
    "UPDATE order_send_items_configs SET batch_delivery_mode='wait_for_all' WHERE order_id=$1", [orderId],
  ), incomplete);

  // Saving a note or reaffirming the same choice under a new key is not a new SLA anchor.
  const currentOptIn = { ...optIn, expected_batch_choice_revision: first.body.batch_choice_revision };
  await Promise.all([clientA.fetch(save, { customer_shipping_note: "Two parcels" }), clientA.fetch(save, currentOptIn)]);
  assert.deepEqual(await stored(), authorized);
  const repeated = (await audits()).slice(grants.length);
  assert.equal(repeated.length, 2);
  assert.equal(repeated.filter(({ after }) => after.batch_choice_submitted).length, 1);
  assert(repeated.every(({ after }) => !after.batch_choice_changed && after.batch_choice_at === first.body.batch_choice_at));

  // Two open pages: B selects wait, then A sends a different key with its stale positive revision.
  const pageA = verifiedBatchPreference((await clientA.fetch(path)).body, orderId);
  assert.equal(pageA?.choice, "independent_first");
  assert.equal(pageA?.revision, 1);
  const explicitWait = {
    batch_delivery_mode: "wait_for_all", allow_partial_batch_inspection: false,
    confirm_batch_choice: true, expected_batch_choice_revision: pageA!.revision,
  };
  const wait = await clientA.fetch(save, explicitWait);
  assert.equal(wait.body.batch_choice, "wait_for_all");
  assert.equal(wait.body.batch_choice_revision, 2);
  assert(Number.isFinite(Date.parse(wait.body.batch_choice_at)));
  const beforeStale = await stored();
  const waitHistory = await audits();
  const waitAudit = waitHistory.at(-1)!.after;
  assert.equal(waitAudit.previous_batch_choice, "independent_first");
  assert.equal(waitAudit.previous_batch_choice_at, first.body.batch_choice_at);
  assert.equal(waitAudit.batch_choice, "wait_for_all");
  assert.equal(waitAudit.batch_choice_at, wait.body.batch_choice_at);
  assert.equal(waitAudit.batch_choice_confirmed, true);
  assert.equal(waitAudit.batch_choice_changed, true);
  for (const stale of [currentOptIn, explicitWait, { allow_partial_batch_inspection: false, expected_batch_choice_revision: 1 }]) {
    const refused = await clientA.fetch(save, stale, "POST", 409);
    assert.equal(refused.body.error.code, "VERSION_CONFLICT");
  }
  const historical = await clientA.fetch(save, optIn, "POST", 200, key);
  assert.deepEqual(historical.body, first.body);
  assert.equal(verifiedBatchPreference(historical.body, orderId), null);
  assert.equal((await audits()).length, waitHistory.length);
  assert.deepEqual(await stored(), beforeStale);
  const fresh = (await clientA.fetch(path)).body;
  assert.equal(verifiedBatchPreference(fresh, orderId)?.choice, "wait_for_all");
  assert.equal(verifiedBatchPreference(fresh, orderId)?.revision, 2);
  assert.equal(verifiedBatchPreference(fresh, randomUUID()), null);
  assert.equal(fresh.preferences.effective_group_rules.standard_inspection_supports_independent_batches, false);

  // Neither an old affirmative form nor a matching legacy restriction rewrites an explicit wait.
  const oldClient = await clientA.fetch(save, { ...legacyDefaults, confirm_batch_choice: false });
  assert.equal(oldClient.body.batch_choice_ignored, true);
  assert.equal(oldClient.body.batch_choice, "wait_for_all");
  await clientA.fetch(save, { allow_partial_batch_inspection: false });
  assert.deepEqual(await stored(), beforeStale);

  // Restrictions never manufacture a signed wait. They invalidate the old page's revision.
  for (const restriction of [
    { batch_delivery_mode: "wait_for_all", allow_partial_batch_inspection: true, confirm_batch_choice: true },
    { batch_delivery_mode: "independent_first", allow_partial_batch_inspection: false, confirm_batch_choice: true },
    { batch_delivery_mode: "wait_for_all" },
    { allow_partial_batch_inspection: false },
    { batch_delivery_mode: "wait_for_all", allow_partial_batch_inspection: false },
  ]) {
    const revision = (await read()).batch_choice_revision;
    const before = await clientA.fetch(save, { ...optIn, expected_batch_choice_revision: revision });
    assert.equal(before.body.batch_choice_revision, revision + 1);
    const restricted = await clientA.fetch(save, restriction.confirm_batch_choice
      ? { ...restriction, expected_batch_choice_revision: before.body.batch_choice_revision } : restriction);
    assert.equal(restricted.body.batch_choice, null);
    assert.equal(restricted.body.batch_choice_at, null);
    assert.equal(restricted.body.batch_choice_revision, revision + 2);
    assert.equal(restricted.body.batch_delivery_mode, "wait_for_all");
    assert.equal(restricted.body.allow_partial_batch_inspection, false);
    const change = (await audits()).at(-1)!.after;
    assert.equal(change.previous_batch_choice, "independent_first");
    assert.equal(change.previous_batch_choice_at, before.body.batch_choice_at);
    assert.equal(change.batch_choice, null);
    assert.equal(change.batch_choice_at, null);
    assert.equal(change.batch_choice_submitted, true);
    assert.equal(change.batch_choice_changed, true);
    assert.equal(change.batch_choice_confirmed, false);
    assert.equal(change.batch_choice_restricted_only, true);
    assert.equal(change.requested_batch_delivery_mode, restriction.batch_delivery_mode ?? null);
    assert.equal(change.requested_allow_partial_batch_inspection, restriction.allow_partial_batch_inspection ?? null);
    await clientA.fetch(save, { ...optIn, expected_batch_choice_revision: revision + 1 }, "POST", 409);
    const current = await read();
    assert.equal(current.batch_choice, null);
    assert.equal(current.batch_choice_revision, revision + 2);
    assert.equal(current.effective_group_rules.standard_inspection_supports_independent_batches, false);
    assert.equal((await stored()).batch_choice_by, null);
  }
});

test("T38-7: Paid terminal orders cannot gain or change batch authorization; note edits remain separate", async () => {
  const { verifiedBatchPreference } = await import("../app/customer-send-items");
  for (const state of ["cancelled", "closed"]) {
    const { orderId } = await createAndSettleCartOrder(clientA, customerA, tShirtId, 2, `W38 Terminal ${state}`);
    const path = `/orders/${orderId}/send-items`;
    const save = `${path}/preferences`;
    const optIn = {
      batch_delivery_mode: "independent_first", allow_partial_batch_inspection: true,
      confirm_batch_choice: true, expected_batch_choice_revision: 0,
    };
    if (state === "closed") await clientA.fetch(save, optIn);
    const previous = (await clientA.fetch(path)).body.preferences;
    assert.equal(previous.batch_choice, state === "closed" ? "independent_first" : null);
    const terminal = await pool.query(
      `UPDATE orders SET state=$3, closed_at=CASE WHEN $3='closed' THEN now() ELSE closed_at END
         WHERE id=$1 AND org_id=$2 AND paid_at IS NOT NULL`,
      [orderId, customerA.orgId, state],
    );
    assert.equal(terminal.rowCount, 1);
    for (const request of [optIn, { batch_delivery_mode: "wait_for_all", allow_partial_batch_inspection: false, confirm_batch_choice: true }]) {
      const refused = await clientA.fetch(save, { ...request, expected_batch_choice_revision: previous.batch_choice_revision }, "POST", 409);
      assert.equal(refused.body.error.code, "ORDER_NOT_EDITABLE");
    }
    const note = await clientA.fetch(save, { customer_shipping_note: "Historical note" });
    assert.equal(note.body.customer_shipping_note, "Historical note");
    assert.equal(note.body.batch_choice_editable, false);
    const current = (await clientA.fetch(path)).body;
    assert.equal(current.order.state, state);
    assert.equal(current.preferences.batch_choice, previous.batch_choice);
    assert.equal(current.preferences.batch_choice_at, previous.batch_choice_at);
    assert.equal(current.preferences.batch_choice_revision, previous.batch_choice_revision);
    assert.equal(current.preferences.effective_group_rules.standard_inspection_supports_independent_batches, false);
    assert.equal(verifiedBatchPreference(current, orderId)?.editable, false);
  }
});
