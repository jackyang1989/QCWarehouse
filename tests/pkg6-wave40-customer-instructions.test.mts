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
const { syncCompletedInstructionTranslationJob } = await import("../packages/core/order-instructions");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KEY_A = "sk_test_wave40_alpha_0001";
const WHSEC_A = "whsec_wave40_alpha_0001";
const ACCT_A = "acct_wave40_alpha";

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
          const id = `cs_test_w40_${n}`;
          const pi = `pi_w40_${n}`;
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
    const data = text ? JSON.parse(text) : null;
    assert.equal(res.status, expected, `${method} ${path} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: data };
  }

  async loginWithMfa(email: string, kind: "customer" | "staff") {
    void kind;
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = now() WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
}

async function sendSignedWebhook(path: string, eventObj: Stripe.Event, secret: string, expected = 200) {
  const payload = JSON.stringify(eventObj);
  const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const req = new Request(`${appOrigin}/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig },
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

async function instructionActions(client: Client, instructionId: string) {
  const rows = (await client.fetch("/actions")).body.rows as Array<{kind:string; id:string; state:string; amount_cents:number|null}>;
  return rows.filter((r) => r.kind === "instruction" && r.id === instructionId).map((r) => r.state);
}

async function instructionCard(client: Client, orderId: string, instructionId: string) {
  const list = (await client.fetch(`/orders/${orderId}/inspection-instructions`)).body.instructions as Array<Record<string,unknown>>;
  const card = list.find((r) => r.id === instructionId);
  assert(card);
  return card;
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
  return { userId, orgId, email };
}

let adminClient: Client;
let supportClient: Client;
let inspectorClient: Client;
let customerA: { userId: string; orgId: string; email: string };
let customerB: { userId: string; orgId: string; email: string };
let clientA: Client;
let clientB: Client;
let adminUserId: string;
let supportUserId: string;
let merchantAId: string;
let legalEntityId: string;
let templateVersionId: string;
let offerId: string;
let categoryId: string;

async function createPaidOrderFixture(label: string, paid = true) {
  const orderId = randomUUID();
  const lineId1 = randomUUID();
  const lineId2 = randomUUID();
  const publicNo = `QW-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  const exp1 = randomUUID();
  const exp2 = randomUUID();

  await pool.query(
    `INSERT INTO orders (
       id, public_no, org_id, created_by, state, revision, price_cents, currency, paid_at,
       merchant_instance_id, legal_entity_id,
       submission_snapshot
     ) VALUES ($1, $2, $3, $4, $8, 1, 5000, 'USD', CASE WHEN $9 THEN now() ELSE NULL END, $5, $6, $7::jsonb)`,
    [
      orderId,
      publicNo,
      customerA.orgId,
      customerA.userId,
      merchantAId,
      legalEntityId,
      JSON.stringify({ label, lines: [] }),
      paid ? "awaiting_samples" : "awaiting_payment",
      paid,
    ],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{"sku":"SKU-LINE-A"}'::jsonb, '{}'::jsonb),
            ($7, $2, $3, $4, $5, $6, 1, '{"sku":"SKU-LINE-B"}'::jsonb, '{}'::jsonb)`,
    [lineId1, customerA.orgId, orderId, offerId, categoryId, templateVersionId, lineId2],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"sample_code":"LINEA-01"}'::jsonb, true),
            ($3, $4, 1, '{"sample_code":"LINEB-01"}'::jsonb, true)`,
    [exp1, lineId1, exp2, lineId2],
  );
  return { orderId, publicNo, lineId1, lineId2, exp1, exp2 };
}

before(async () => {
  const actual = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])", [
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "finance@qcw.test"],
  ]);

  const tplRow = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED'
       LIMIT 1`,
    )
  ).rows[0]!;
  offerId = tplRow.offer_id;
  categoryId = tplRow.category_id;
  templateVersionId = tplRow.template_version_id;

  adminClient = new Client();
  await adminClient.loginWithMfa("admin@qcw.test", "staff");
  adminUserId = (
    await pool.query<{ user_id: string }>(`SELECT user_id FROM user_emails WHERE normalized_email = 'admin@qcw.test' LIMIT 1`)
  ).rows[0]!.user_id;

  const leA = await adminClient.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "LE-W40-A",
      entity_type: "company",
      legal_name: "QC Warehouse Wave 40 Ltd",
      public_trade_name: "QC Warehouse Wave 40",
      jurisdiction: "HK",
      registration_no: "BR-HK-W40-0001",
      contact_email: "billing-w40@qcw.test",
      service_address: "Suite 40, Central, Hong Kong",
    },
    "POST",
    201,
  );
  legalEntityId = leA.body.id as string;
  await adminClient.fetch(
    `/staff/admin/legal-entities/${legalEntityId}/activate`,
    { is_default_for_new_orders: true, reason: "Activate LE-W40-A" },
    "POST",
    200,
  );

  const mA = await adminClient.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w40-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: ACCT_A,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****4001",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantAId = mA.body.id as string;
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "secret_key", secret_value: KEY_A });
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantAId}/secrets`, { secret_name: "webhook_secret", secret_value: WHSEC_A });

  // Create dedicated Support & Inspector staff users
  supportUserId = randomUUID();
  const supportEmail = `w40-support-${randomUUID().slice(0, 6)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W40 Support', 'zh-CN', 'active')`, [supportUserId]);
  const sEmailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, now())`,
    [sEmailId, supportUserId, supportEmail, supportEmail],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_id, email_id, provider, issuer, subject, status, linked_at)
     VALUES ($1, $2, $3, 'email_otp', 'qcwarehouse', $4, 'active', now())`,
    [randomUUID(), supportUserId, sEmailId, sEmailId],
  );
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, 'support')`, [supportUserId]);
  supportClient = new Client();
  await supportClient.loginWithMfa(supportEmail, "staff");

  const inspectorUserId = randomUUID();
  const inspEmail = `w40-insp-${randomUUID().slice(0, 6)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W40 Inspector', 'zh-CN', 'active')`, [inspectorUserId]);
  const iEmailId = randomUUID();
  await pool.query(
    `INSERT INTO user_emails (id, user_id, original_email, normalized_email, is_primary, login_enabled, verified_at)
     VALUES ($1, $2, $3::text, $4::citext, true, true, now())`,
    [iEmailId, inspectorUserId, inspEmail, inspEmail],
  );
  await pool.query(
    `INSERT INTO auth_identities (id, user_id, email_id, provider, issuer, subject, status, linked_at)
     VALUES ($1, $2, $3, 'email_otp', 'qcwarehouse', $4, 'active', now())`,
    [randomUUID(), inspectorUserId, iEmailId, iEmailId],
  );
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, 'inspector')`, [inspectorUserId]);
  inspectorClient = new Client();
  await inspectorClient.loginWithMfa(inspEmail, "staff");

  customerA = await createIsolatedCustomer(
    `w40-cust-a-${randomUUID().slice(0, 6)}@qcw.test`,
    "Wave 40 Customer A",
    `W40A${randomUUID().slice(0, 4).toUpperCase()}`,
  );
  customerB = await createIsolatedCustomer(
    `w40-cust-b-${randomUUID().slice(0, 6)}@qcw.test`,
    "Wave 40 Customer B",
    `W40B${randomUUID().slice(0, 4).toUpperCase()}`,
  );
  clientA = new Client();
  await clientA.loginWithMfa(customerA.email, "customer");
  clientB = new Client();
  await clientB.loginWithMfa(customerB.email, "customer");
});

after(async () => {
  await pool.end();
});

test("T40-1: Submission, cross-tenant guard, AI fallback + fact check, clarification, spec diff & approved-vs-applied trigger", async () => {
  const fx = await createPaidOrderFixture("T40-1");

  // Create customer B private media asset -> customer A cannot attach it (404 MEDIA_NOT_FOUND)
  const foreignMediaId = randomUUID();
  const pendingOwnedMediaId = randomUUID();
  const readyOwnedMediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status)
     VALUES ($1, $2, 'attachment', $3, 'image/png', 100, $4, 'ready'),
            ($5, $6, 'attachment', $7, 'image/png', 100, $8, 'pending'),
            ($9, $6, 'attachment', $10, 'image/png', 100, $11, 'ready')`,
    [
      foreignMediaId,
      customerB.orgId,
      `foreign/${foreignMediaId}.png`,
      sha256(foreignMediaId),
      pendingOwnedMediaId,
      customerA.orgId,
      `owned/${pendingOwnedMediaId}.png`,
      sha256(pendingOwnedMediaId),
      readyOwnedMediaId,
      `owned/${readyOwnedMediaId}.png`,
      sha256(readyOwnedMediaId),
    ],
  );
  await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Please check sleeve hem 62.5cm ±0.5cm.", category: "spec_correction", attachment_media_ids: [foreignMediaId] },
    "POST",
    404,
  );
  // Customer A unready media (`status = 'pending'`) must also be rejected (404 MEDIA_NOT_FOUND)
  await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Please check sleeve hem 62.5cm ±0.5cm.", category: "spec_correction", attachment_media_ids: [pendingOwnedMediaId] },
    "POST",
    404,
  );
  // Mismatched expected_item_id + order_line_id rejected (422 VALIDATION_FAILED)
  await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    {
      body: "Verify CHEST 54cm on line 1.",
      category: "spec_correction",
      target_scope_type: "expected_item",
      order_line_id: fx.lineId1,
      expected_item_id: fx.exp2,
      attachment_media_ids: [readyOwnedMediaId],
    },
    "POST",
    422,
  );

  // Create customer A confirmed measurement_spec_versions v1 -> v2 with changed POM point
  const specV1Id = randomUUID();
  const specV2Id = randomUUID();
  const specCode = `SPEC-${randomUUID().slice(0, 6)}`;
  await pool.query(
    `INSERT INTO measurement_spec_versions
       (id, org_id, order_id, parent_spec_version_id, spec_code, version_no, title, status, source_kind, unit, rows, confirmed_by, confirmed_at, created_by)
     VALUES
       ($1, $2, $3, NULL, $4, 1, 'Tee Spec v1', 'confirmed', 'manual', 'cm', $5::jsonb, $6, now(), $6),
       ($7, $2, $3, $1, $4, 2, 'Tee Spec v2', 'confirmed', 'manual', 'cm', $8::jsonb, $6, now(), $6)`,
    [
      specV1Id,
      customerA.orgId,
      fx.orderId,
      specCode,
      JSON.stringify([{ pom_code: "CHEST", target: 52, tol_plus: 1, tol_minus: 1 }]),
      customerA.userId,
      specV2Id,
      JSON.stringify([{ pom_code: "CHEST", target: 54, tol_plus: 0.5, tol_minus: 0.5 }]),
    ],
  );

  // Submit English spec_correction referencing specV2Id with ready media; no AI route -> degrades cleanly to manual_required without losing request
  const created = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    {
      body: "Verify CHEST is 54cm with +/-0.5cm tolerance per Spec v2.",
      category: "spec_correction",
      target_scope_type: "order_line",
      order_line_id: fx.lineId1,
      measurement_spec_version_id: specV2Id,
      attachment_media_ids: [readyOwnedMediaId],
    },
    "POST",
    201,
  );
  const instrId = created.body.instruction_id as string;
  assert(instrId);
  assert.equal(created.body.instruction_status, "requested");
  assert.equal(created.body.translation_status, "manual_required");

  // Spec diff recorded cleanly between v1 and v2
  const { body: detail1 } = await clientA.fetch(`/me/instructions/${instrId}`);
  assert.equal(detail1.instruction.spec_diff_summary.previous_version_no, 1);
  assert.equal(detail1.instruction.spec_diff_summary.next_version_no, 2);
  assert.equal(detail1.instruction.spec_diff_summary.changed_points.length, 1);

  // Customer B blocked from reading Customer A instruction
  await clientB.fetch(`/me/instructions/${instrId}`, undefined, "GET", 404);

  // Staff assess before confirming high-risk translation -> 409 HIGH_RISK_TRANSLATION_UNCONFIRMED
  await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_as_is",
      assessment_note_en: "Ready after confirming translation.",
    },
    "POST",
    409,
  );

  // Staff corrupted numeric translation -> 422 TRANSLATION_FACT_INTEGRITY_FAILED
  await supportClient.fetch(
    `/staff/instructions/${instrId}/translations`,
    {
      direction: "customer_to_staff",
      translated_text: "请核查胸围是否为 99cm +/-5cm（错改数值）",
      confirm_translation: true,
    },
    "POST",
    422,
  );

  // Staff valid translation preserving 54cm and 0.5cm -> 201 confirmed
  await supportClient.fetch(
    `/staff/instructions/${instrId}/translations`,
    {
      direction: "customer_to_staff",
      translated_text: "请按规格版本v2核查 CHEST 胸围为 54cm，公差 +/-0.5cm。",
      confirm_translation: true,
    },
    "POST",
    201,
  );

  // Staff requests ambiguity clarification
  const clarReq = await supportClient.fetch(
    `/staff/instructions/${instrId}/clarification`,
    {
      reasons: ["measurement_basis_unclear"],
      prompt_en: "Please confirm flat measurement basis and whether objective-only recording applies if missing hem tolerance.",
      offer_objective_measurement_only: true,
    },
    "POST",
    200,
  );
  assert.equal(clarReq.body.status, "clarification");
  // UX-C04: a free-form reply is not a structured specification response.
  const wanted = ["instruction_clarification"];
  assert.deepEqual(await instructionActions(clientA, instrId), wanted);
  assert.deepEqual(await instructionActions(clientB, instrId), []);
  const casePath = "/cases/" + created.body.id;
  const detail = (await clientA.fetch(casePath)).body;
  const note = await clientA.fetch(casePath + "/messages", {revision:detail.revision, body:"I will confirm the exact spec in the instruction."});
  assert.equal(note.body.state, "waiting_internal");
  assert.deepEqual(await instructionActions(clientA, instrId), wanted);
  const clarification = await instructionCard(clientA, fx.orderId, instrId);
  await clientB.fetch(`/me/instructions/${instrId}/clarify`, {
    expected_revision:clarification.revision, response_text:"Wrong customer", measurement_spec_version_id:specV2Id,
  }, "POST", 404);
  const specs = (await clientA.fetch(`/me/size-charts?order_id=${fx.orderId}&status=confirmed`)).body.specs;
  assert(specs.some((r:{id:string;order_id:string;status:string})=>r.id===specV2Id && r.order_id===fx.orderId && r.status==="confirmed"));
  await clientA.fetch(`/me/instructions/${instrId}/clarify`, {
    expected_revision:Number(clarification.revision)+1, response_text:"Not current", measurement_spec_version_id:specV2Id,
  }, "POST", 409);
  assert.deepEqual(await instructionActions(clientA, instrId), wanted);

  // Customer responds to clarification
  const clarResp = await clientA.fetch(
    `/me/instructions/${instrId}/clarify`,
    {
      response_text: "Confirmed flat garment basis 54cm +/-0.5cm; sleeve hem objective-only measurement is acceptable.",
      expected_revision: clarification.revision,
      measurement_spec_version_id: specV2Id,
      objective_measurement_only: true,
    },
    "POST",
    200,
  );
  assert.equal(clarResp.body.status, "requested");
  assert.deepEqual(await instructionActions(clientA, instrId), []);
  assert.equal((await instructionCard(clientA, fx.orderId, instrId)).measurement_spec_version_id, specV2Id);

  // Re-confirm manual translation after clarification text appended (preserving exact numbers & Spec v2)
  await supportClient.fetch(
    `/staff/instructions/${instrId}/translations`,
    {
      direction: "customer_to_staff",
      translated_text: "按规格 v2 核查 CHEST 胸围 54cm，公差 +/-0.5cm；已澄清：平铺测量 54cm，公差 +/-0.5cm；袖口下摆接受仅客观实测。",
      confirm_translation: true,
    },
    "POST",
    201,
  );

  // Staff assesses and sends for customer authorization (note: cannot approve_now because spec_correction & objective_measurement_only)
  const assessed = await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_as_is",
      fee_delta_cents: 0,
      assessment_note_en: "Flat 54cm +/-0.5cm with objective hem measurement approved for execution upon your authorization.",
    },
    "POST",
    200,
  );
  assert.equal(assessed.body.status, "awaiting_acceptance");
  const authVer = assessed.body.version as number;

  // Customer authorize without confirm_objective_only -> 422 HIGH_RISK_CONFIRMATION_REQUIRED
  await clientA.fetch(
    `/me/instructions/${instrId}/authorize`,
    { decision: "accept", expected_version: authVer, confirm_high_risk: true, confirm_objective_only: false },
    "POST",
    422,
  );

  assert.deepEqual(await instructionActions(clientA, instrId), ["instruction_authorization"]);
  // Customer authorize with full confirmations -> `approved` (NEVER `applied`!)
  const authOk = await clientA.fetch(
    `/me/instructions/${instrId}/authorize`,
    { decision: "accept", expected_version: authVer, confirm_high_risk: true, confirm_objective_only: true },
    "POST",
    200,
  );
  assert.equal(authOk.body.status, "approved");
  assert.equal(authOk.body.applied, false);
  assert.deepEqual(await instructionActions(clientA, instrId), []);

  const dbRow = (
    await pool.query<{ status: string; approved_at: string | null; applied_at: string | null }>(
      `SELECT status, approved_at, applied_at FROM order_inspection_instructions WHERE id = $1`,
      [instrId],
    )
  ).rows[0]!;
  assert.equal(dbRow.status, "approved");
  assert(dbRow.approved_at);
  assert.equal(dbRow.applied_at, null);

  // DB trigger blocks marking `applied` without TASK-209B task_id/task_revision binding
  await assert.rejects(
    pool.query(`UPDATE order_inspection_instructions SET status = 'applied', applied_at = now() WHERE id = $1`, [instrId]),
    /TASK-209B|binding snapshot/i,
  );

  // Sync completed AI translation job -> stages `ai_draft` (not confirmed), is idempotent, and rejects numeric corruption (`failed`)
  const instId = randomUUID();
  const modelId = randomUUID();
  const promptId = randomUUID();
  const routeId = randomUUID();
  await pool.query(
    `INSERT INTO ai_provider_instances (id, instance_key, display_name, adapter_type, api_protocol, environment, base_url, data_region_policy, created_by)
     VALUES ($1, $2, 'Wave40 Sync Mock', 'openai_compatible', 'openai_responses', 'test', 'https://ai-w40.example.test/v1', 'us_only', $3)`,
    [instId, `w40-sync-${instId.slice(0, 8)}`, adminUserId],
  );
  await pool.query(
    `INSERT INTO ai_models (id, instance_id, requested_model_id, created_by) VALUES ($1, $2, 'gpt-4o-mini-w40', $3)`,
    [modelId, instId, adminUserId],
  );
  await pool.query(
    `INSERT INTO ai_prompt_versions (id, purpose_code, version, title, semantic_guidance, content_hash, created_by)
     VALUES ($1, 'INSPECTION_REQUIREMENT_TRANSLATE',
       COALESCE((SELECT MAX(version) FROM ai_prompt_versions WHERE purpose_code = 'INSPECTION_REQUIREMENT_TRANSLATE'), 0) + 1,
       'W40 Sync Prompt', 'Translate apparel QC instruction faithfully.', $2, $3)`,
    [promptId, sha256(promptId), adminUserId],
  );
  await pool.query(
    `INSERT INTO ai_purpose_routes (id, purpose_code, version, primary_instance_id, primary_model_id, prompt_version_id, status, created_by)
     VALUES ($1, 'INSPECTION_REQUIREMENT_TRANSLATE',
       COALESCE((SELECT MAX(version) FROM ai_purpose_routes WHERE purpose_code = 'INSPECTION_REQUIREMENT_TRANSLATE'), 0) + 1,
       $2, $3, $4, 'draft', $5)`,
    [routeId, instId, modelId, promptId, adminUserId],
  );

  const aiSub = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Verify hem length 60cm.", category: "spec_correction" },
    "POST",
    201,
  );
  const aiInstrId = aiSub.body.instruction_id as string;
  const aiJobId = randomUUID();
  await pool.query(
    `INSERT INTO ai_translation_jobs (id, idempotency_key, request_hash, purpose_code, tenant_scope_key, entity_type, entity_id, source_locale, target_locale, route_version_id, prompt_version_id, glossary_hash, cost_center, cost_attribution_id, status, created_by)
     VALUES ($1, $2, $3, 'INSPECTION_REQUIREMENT_TRANSLATE', $4, 'order_inspection_instructions', $5, 'en-US', 'zh-CN', $6, $7, 'w40-glossary', 'order', $8, 'succeeded', $9)`,
    [aiJobId, `k-${aiJobId}`, sha256(aiJobId), `org:${customerA.orgId}`, aiInstrId, routeId, promptId, fx.orderId, adminUserId],
  );
  await pool.query(
    `INSERT INTO ai_translation_job_items (job_id, field_id, source_hash, source_text, candidate_text, candidate_status, status)
     VALUES ($1, 'body', $2, 'Verify hem length 60cm.', '核查下摆长度 60cm。', 'translated', 'succeeded')`,
    [aiJobId, sha256("Verify hem length 60cm.")],
  );
  await pool.query(
    `UPDATE order_inspection_instructions
     SET staff_translation_status = 'pending', staff_translation_job_id = $2
     WHERE id = $1`,
    [aiInstrId, aiJobId],
  );
  await syncCompletedInstructionTranslationJob(pool, aiJobId);
  const syncedAi = (
    await pool.query<{ staff_translation_status: string; staff_translation_confirmed_at: string | null }>(
      `SELECT staff_translation_status, staff_translation_confirmed_at FROM order_inspection_instructions WHERE id = $1`,
      [aiInstrId],
    )
  ).rows[0]!;
  assert.equal(syncedAi.staff_translation_status, "ai_draft");
  assert.equal(syncedAi.staff_translation_confirmed_at, null);
  await syncCompletedInstructionTranslationJob(pool, aiJobId);
  const aiTransCount = (
    await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM order_instruction_translations WHERE instruction_id = $1 AND translation_source = 'ai'`,
      [aiInstrId],
    )
  ).rows[0]!;
  assert.equal(aiTransCount.cnt, "1", "Idempotent sync must not duplicate AI translation rows");

  const aiSubBad = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Verify cuff width 12cm.", category: "spec_correction" },
    "POST",
    201,
  );
  const aiBadId = aiSubBad.body.instruction_id as string;
  const aiBadJobId = randomUUID();
  await pool.query(
    `INSERT INTO ai_translation_jobs (id, idempotency_key, request_hash, purpose_code, tenant_scope_key, entity_type, entity_id, source_locale, target_locale, route_version_id, prompt_version_id, glossary_hash, cost_center, cost_attribution_id, status, created_by)
     VALUES ($1, $2, $3, 'INSPECTION_REQUIREMENT_TRANSLATE', $4, 'order_inspection_instructions', $5, 'en-US', 'zh-CN', $6, $7, 'w40-glossary', 'order', $8, 'succeeded', $9)`,
    [aiBadJobId, `k-${aiBadJobId}`, sha256(aiBadJobId), `org:${customerA.orgId}`, aiBadId, routeId, promptId, fx.orderId, adminUserId],
  );
  await pool.query(
    `INSERT INTO ai_translation_job_items (job_id, field_id, source_hash, source_text, candidate_text, candidate_status, status)
     VALUES ($1, 'body', $2, 'Verify cuff width 12cm.', '核查袖口宽度 88cm。', 'translated', 'succeeded')`,
    [aiBadJobId, sha256("Verify cuff width 12cm.")],
  );
  await pool.query(
    `UPDATE order_inspection_instructions
     SET staff_translation_status = 'pending', staff_translation_job_id = $2
     WHERE id = $1`,
    [aiBadId, aiBadJobId],
  );
  await syncCompletedInstructionTranslationJob(pool, aiBadJobId);
  const syncedBad = (
    await pool.query<{ staff_translation_status: string }>(
      `SELECT staff_translation_status FROM order_inspection_instructions WHERE id = $1`,
      [aiBadId],
    )
  ).rows[0]!;
  assert.equal(syncedBad.staff_translation_status, "failed");
});

test("T40-2: Paid scope change, fee waiver MFA+SoD guard, original-merchant Stripe checkout/webhook & late payment guard", async () => {
  const fx = await createPaidOrderFixture("T40-2");

  const sub = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    {
      body: "Add 10-point stitching seam tension test on SKU-LINE-A for +$25.00.",
      category: "paid_scope_change",
      target_scope_type: "order_line",
      order_line_id: fx.lineId1,
    },
    "POST",
    201,
  );
  const instrId = sub.body.instruction_id as string;
  const ticketId = sub.body.id as string;

  // Confirm translation first
  await supportClient.fetch(
    `/staff/instructions/${instrId}/translations`,
    {
      direction: "customer_to_staff",
      translated_text: "SKU-LINE-A 增加 10 个缝线拉力测试点（费用 +$25.00）。",
      confirm_translation: true,
    },
    "POST",
    201,
  );

  // Legacy decide_order_instruction blocked for structured/paid_scope_change -> 409 INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT
  const { body: tkt } = await supportClient.fetch(`/staff/tickets/${ticketId}`);
  const claimedTkt = await supportClient.fetch(`/staff/tickets/${ticketId}/events`, {
    kind: "claim",
    revision: tkt.revision,
  });
  const blockedTicket = await supportClient.fetch(
    `/staff/tickets/${ticketId}/events`,
    { kind: "decide_order_instruction", revision: claimedTkt.body.revision, decision: "confirmed", body: "Confirmed directly" },
    "POST",
    409,
  );
  assert.equal(blockedTicket.body.error.code, "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT");

  // Support cannot waive paid_scope_change fee to $0 -> 409 FEE_WAIVER_APPROVAL_REQUIRED
  const waiverNeeded = await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 0,
      assessment_note_en: "Trying free waiver",
    },
    "POST",
    409,
  );
  assert.equal(waiverNeeded.body.error.code, "FEE_WAIVER_APPROVAL_REQUIRED");

  // Support with fee_waiver_approved=true still blocked by RBAC orders.instructions_fee_waive -> 403 FORBIDDEN
  await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 0,
      fee_waiver_approved: true,
      fee_waiver_reason: "Support waiver attempt",
      assessment_note_en: "Trying free waiver as support",
    },
    "POST",
    403,
  );

  // Unpaid order allows zero-fee instruction submission (legacy awaiting_payment compatibility) but blocks non-zero fee delta with 409 ORDER_NOT_PAID
  const unpaidFx = await createPaidOrderFixture("T40-2-UNPAID", false);
  const unpaidSub = await clientA.fetch(
    `/orders/${unpaidFx.orderId}/inspection-instructions`,
    { body: "Add rush check +$15.00 USD before paying base order.", category: "paid_scope_change" },
    "POST",
    201,
  );
  const unpaidInstrId = unpaidSub.body.instruction_id as string;
  await supportClient.fetch(
    `/staff/instructions/${unpaidInstrId}/translations`,
    { direction: "customer_to_staff", translated_text: "主单未付款前追加检查 +$15.00 USD。", confirm_translation: true },
    "POST",
    201,
  );
  const unpaidFeeBlocked = await supportClient.fetch(
    `/staff/instructions/${unpaidInstrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 1500,
      assessment_note_en: "Cannot bill add-on before base order payment.",
    },
    "POST",
    409,
  );
  assert.equal(unpaidFeeBlocked.body.error.code, "ORDER_NOT_PAID");

  // Cancelling the unpaid order cascades to open instructions, records 'cancelled_with_order' version, and closes linked tickets
  await clientA.fetch(`/orders/${unpaidFx.orderId}/cancel`, { revision: 1 }, "POST", 200);
  const cascadedInstr = (
    await pool.query<{ status: string; ticket_id: string | null }>(
      `SELECT status, ticket_id FROM order_inspection_instructions WHERE id = $1`,
      [unpaidInstrId],
    )
  ).rows[0]!;
  assert.equal(cascadedInstr.status, "cancelled");
  const cascadeVer = (
    await pool.query<{ event_type: string }>(
      `SELECT event_type FROM order_instruction_versions WHERE instruction_id = $1 AND event_type = 'cancelled_with_order'`,
      [unpaidInstrId],
    )
  ).rows;
  assert.equal(cascadeVer.length, 1);
  if (cascadedInstr.ticket_id) {
    const tkState = (await pool.query<{ state: string }>(`SELECT state FROM tickets WHERE id = $1`, [cascadedInstr.ticket_id])).rows[0]!;
    assert.equal(tkState.state, "closed");
  }

  // Corrupted assessment_note_zh on assess fails with 422 TRANSLATION_FACT_INTEGRITY_FAILED
  await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 2500,
      sla_impact_business_days: 1,
      assessment_note_en: "10-point seam tension test quoted at +$25.00 USD (+1 business day).",
      assessment_note_zh: "10点拉力测试报价 +$99.00 USD（数字被篡改）。",
    },
    "POST",
    422,
  );

  // Support quotes +$25.00 USD
  const quoted = await supportClient.fetch(
    `/staff/instructions/${instrId}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 2500,
      sla_impact_business_days: 1,
      assessment_note_en: "10-point seam tension test quoted at +$25.00 USD (+1 business day).",
    },
    "POST",
    200,
  );
  assert.equal(quoted.body.status, "awaiting_acceptance");

  // Outbound high-risk confirmation gate for zh-CN customer: Chinese-preference customer assessed in English without confirmed staff_to_customer translation -> 409 HIGH_RISK_TRANSLATION_UNCONFIRMED
  await pool.query(
    `UPDATE users SET locale = 'zh', ui_locale = 'zh-CN', notification_locale = 'zh-CN' WHERE id = $1`,
    [customerA.userId],
  );
  let zhInstrId = "";
  const zhFx = await createPaidOrderFixture("T40-2-ZH");
  try {
    const zhSub = await clientA.fetch(
      `/orders/${zhFx.orderId}/inspection-instructions`,
      { body: "请额外增加接缝强度测试（涉及付费 +$20.00 USD）", category: "paid_scope_change" },
      "POST",
      201,
    );
    zhInstrId = zhSub.body.instruction_id as string;
    await supportClient.fetch(
      `/staff/instructions/${zhInstrId}/translations`,
      { direction: "customer_to_staff", translated_text: "Add seam strength test +$20.00 USD", confirm_translation: true },
      "POST",
      201,
    );
    const zhAssessed = await supportClient.fetch(
      `/staff/instructions/${zhInstrId}/assess`,
      {
        action: "send_for_customer_authorization",
        executable_assessment: "executable_with_fee",
        fee_delta_cents: 2000,
        assessment_note_en: "Extra seam strength test quoted at +$20.00 USD.",
      },
      "POST",
      200,
    );
    assert.equal(zhAssessed.body.customer_assessment_locale, "zh-CN");
    await clientA.fetch(
      `/me/instructions/${zhInstrId}/authorize`,
      { decision: "accept", expected_version: zhAssessed.body.version, confirm_high_risk: true },
      "POST",
      409,
    );
    await supportClient.fetch(
      `/staff/instructions/${zhInstrId}/translations`,
      { direction: "staff_to_customer", translated_text: "额外接缝强度测试报价 +$20.00 USD。", confirm_translation: true },
      "POST",
      201,
    );
    const zhAuth = await clientA.fetch(
      `/me/instructions/${zhInstrId}/authorize`,
      { decision: "accept", expected_version: zhAssessed.body.version, confirm_high_risk: true },
      "POST",
      200,
    );
    assert.equal(zhAuth.body.status, "awaiting_payment");

    // Verify GET /me/desk bills exposes instruction_id on instruction charge items
    const deskRes = await clientA.fetch("/me/desk", undefined, "GET", 200);
    const matchedBill = (deskRes.body.bills as Array<{ charge_item_id: string; instruction_id?: string | null }>).find(
      (b) => b.charge_item_id === zhAuth.body.charge_item_id,
    );
    assert(matchedBill, "Instruction charge item must appear in GET /me/desk bills");
    assert.equal(matchedBill.instruction_id, zhInstrId);
  } finally {
    await pool.query(
      `UPDATE users SET locale = 'en', ui_locale = NULL, notification_locale = NULL WHERE id = $1`,
      [customerA.userId],
    );
  }

  // Customer accepts with high-risk confirmation -> creates original-merchant charge_item + awaiting_payment
  const authPay = await clientA.fetch(`/me/instructions/${instrId}/authorize`, {
    decision: "accept",
    expected_version: quoted.body.version,
    confirm_high_risk: true,
  });
  assert.equal(authPay.body.status, "awaiting_payment");
  assert.equal(authPay.body.merchant_instance_id, merchantAId);
  assert.equal(authPay.body.amount_cents, 2500);
  const chargeId = authPay.body.charge_item_id as string;
  const dueCard = await instructionCard(clientA, fx.orderId, instrId);
  assert.equal(dueCard.charge_payment_state, "open");
  assert.equal(dueCard.charge_quote_revision, authPay.body.quote_revision);
  assert.equal(dueCard.supplemental_charge_item_id, chargeId);
  assert.deepEqual(await instructionActions(clientA, instrId), ["instruction_payment_due"]);
  assert.deepEqual(await instructionActions(clientB, instrId), []);

  // Verify order_blocks opened while payment pending
  const blockRows = (
    await pool.query(`SELECT id FROM order_blocks WHERE order_id = $1 AND reason = 'instruction_payment_pending' AND resolved_at IS NULL`, [
      fx.orderId,
    ])
  ).rows;
  assert.equal(blockRows.length, 1);

  // Stripe checkout + webhook confirms -> transitions instruction to `approved` (`applied_at === null` STILL!)
  process.env.QCW_DEMO = "0";
  try {
    await clientA.fetch(`/charges/${chargeId}/checkout`, { quote_revision: authPay.body.quote_revision });
    let sess = [...mockSessions.values()].find((s) => s.metadata?.charge_item_id === chargeId)!;
    assert(sess);
    // Signed local provider events: processing erases the action, a failed
    // attempt restores it, and a valid paid retry removes it.
    const processing = makeCheckoutCompletedEvent(sess, ACCT_A);
    Object.assign(processing.data.object, {payment_status:"unpaid"});
    await sendSignedWebhook("/webhooks/stripe/stripe-w40-a", processing, WHSEC_A);
    assert.equal((await instructionCard(clientA, fx.orderId, instrId)).charge_payment_state, "processing");
    assert.deepEqual(await instructionActions(clientA, instrId), []);
    const heldBefore=await instructionCard(clientA,fx.orderId,instrId);
    const blocked=await Promise.all([
      clientA.fetch(`/me/instructions/${instrId}/cancel`,{expected_revision:heldBefore.revision},"POST",409),
      supportClient.fetch(`/staff/instructions/${instrId}/supersede`,{reason:"Do not void an in-flight receipt"},"POST",409),
    ]);
    for(const response of blocked) assert.equal(response.body.error.code,"INSTRUCTION_ALREADY_APPROVED_OR_PAID");
    const heldAfter=await instructionCard(clientA,fx.orderId,instrId);
    assert.equal(heldAfter.revision,heldBefore.revision);
    assert.equal(heldAfter.status,"awaiting_payment");
    assert.equal(heldAfter.charge_voided_at,null);
    assert.equal(heldAfter.supplemental_charge_item_id,chargeId);
    assert.equal(heldAfter.superseded_by_id,null);
    assert.equal((await pool.query(`select 1 from order_blocks where order_id=$1 and reason='instruction_payment_pending'
      and object_key=$2 and resolved_at is null`,[fx.orderId,instrId])).rowCount,1);
    const failed = makeCheckoutCompletedEvent(sess, ACCT_A);
    Object.assign(failed, {type:"checkout.session.async_payment_failed"});
    Object.assign(failed.data.object, {payment_status:"unpaid"});
    await sendSignedWebhook("/webhooks/stripe/stripe-w40-a", failed, WHSEC_A);
    assert.equal((await instructionCard(clientA, fx.orderId, instrId)).charge_payment_state, "open");
    assert.deepEqual(await instructionActions(clientA, instrId), ["instruction_payment_due"]);
    const failedSession = sess.id;
    await clientA.fetch(`/charges/${chargeId}/checkout`, { quote_revision: authPay.body.quote_revision });
    sess = [...mockSessions.values()].find((s) => s.id !== failedSession && s.metadata?.charge_item_id === chargeId)!;
    assert(sess);
    sess.status = "complete";
    sess.payment_status = "paid";
    await sendSignedWebhook("/webhooks/stripe/stripe-w40-a", makeCheckoutCompletedEvent(sess, ACCT_A), WHSEC_A);
  } finally {
    process.env.QCW_DEMO = "1";
  }

  const settledRow = (
    await pool.query<{ status: string; applied_at: string | null; payment_confirmed_at: string | null }>(
      `SELECT status, applied_at, payment_confirmed_at FROM order_inspection_instructions WHERE id = $1`,
      [instrId],
    )
  ).rows[0]!;
  assert.equal(settledRow.status, "approved");
  assert.deepEqual(await instructionActions(clientA, instrId), []);
  assert(settledRow.payment_confirmed_at);
  assert.equal(settledRow.applied_at, null);

  const ordAfter = (await pool.query<{ price_cents: number }>(`SELECT price_cents FROM orders WHERE id = $1`, [fx.orderId])).rows[0]!;
  assert.equal(ordAfter.price_cents, 7500);

  // Late webhook after customer cancels an awaiting_payment instruction triggers payment_refund ticket without approving
  const sub2 = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Second paid check +$15.00 USD", category: "paid_scope_change" },
    "POST",
    201,
  );
  const instr2Id = sub2.body.instruction_id as string;
  await supportClient.fetch(
    `/staff/instructions/${instr2Id}/translations`,
    { direction: "customer_to_staff", translated_text: "第二次付费检查 +$15.00 USD", confirm_translation: true },
    "POST",
    201,
  );
  const q2 = await supportClient.fetch(`/staff/instructions/${instr2Id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_with_fee",
    fee_delta_cents: 1500,
    assessment_note_en: "Quoted +$15.00 USD",
  });
  const a2 = await clientA.fetch(`/me/instructions/${instr2Id}/authorize`, {
    decision: "accept",
    expected_version: q2.body.version,
    confirm_high_risk: true,
  });
  process.env.QCW_DEMO = "0";
  let sess2!: MockSession;
  try {
    await clientA.fetch(`/charges/${a2.body.charge_item_id}/checkout`, { quote_revision: a2.body.quote_revision });
    sess2 = [...mockSessions.values()].find((s) => s.metadata?.charge_item_id === a2.body.charge_item_id)!;
    assert(sess2);
    await clientA.fetch(`/me/instructions/${instr2Id}/cancel`, { reason: "No longer needed" });
    sess2.status = "complete";
    sess2.payment_status = "paid";
    await sendSignedWebhook("/webhooks/stripe/stripe-w40-a", makeCheckoutCompletedEvent(sess2, ACCT_A), WHSEC_A);
  } finally {
    process.env.QCW_DEMO = "1";
  }

  // Admin (super_admin + fresh MFA) CAN approve fee_waiver on a fresh paid_scope_change
  const sub3 = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Extra button check waiver candidate", category: "paid_scope_change" },
    "POST",
    201,
  );
  const instr3Id = sub3.body.instruction_id as string;
  await supportClient.fetch(
    `/staff/instructions/${instr3Id}/translations`,
    { direction: "customer_to_staff", translated_text: "额外纽扣检查申请豁免", confirm_translation: true },
    "POST",
    201,
  );
  const waived = await adminClient.fetch(`/staff/instructions/${instr3Id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_as_is",
    fee_delta_cents: 0,
    fee_waiver_approved: true,
    fee_waiver_reason: "VIP courtesy goodwill adjustment",
    assessment_note_en: "Fee waived to $0.00 pending customer authorization.",
  });
  assert.equal(waived.body.status, "awaiting_acceptance");

  const cancelledRow = (await pool.query<{ status: string }>(`SELECT status FROM order_inspection_instructions WHERE id = $1`, [instr2Id])).rows[0]!;
  assert.equal(cancelledRow.status, "cancelled");
  const refundTickets = (
    await pool.query(`SELECT id FROM tickets WHERE order_id = $1 AND category = 'payment_refund'`, [fx.orderId])
  ).rows;
  assert(refundTickets.length >= 1, "Late payment on cancelled instruction must create payment_refund ticket");
});

test("T40-3: Decline exit options, scope reduction refund, supersede, and started/published branches", async () => {
  const fx = await createPaidOrderFixture("T40-3");

  // 1) Scope reduction -> approved + real payment_refund ticket
  const red = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Remove optional extra check reducing scope by -$10.00 USD.", category: "paid_scope_change" },
    "POST",
    201,
  );
  const redId = red.body.instruction_id as string;
  await supportClient.fetch(
    `/staff/instructions/${redId}/translations`,
    { direction: "customer_to_staff", translated_text: "移除选配检查，减费 -$10.00 USD。", confirm_translation: true },
    "POST",
    201,
  );
  const qRed = await supportClient.fetch(`/staff/instructions/${redId}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_with_fee",
    fee_delta_cents: -1000,
    assessment_note_en: "Reducing scope by -$10.00 USD.",
  });
  const aRed = await clientA.fetch(`/me/instructions/${redId}/authorize`, {
    decision: "accept",
    expected_version: qRed.body.version,
    confirm_high_risk: true,
  });
  assert.equal(aRed.body.status, "approved");
  assert(aRed.body.refund_ticket_id);

  // 2) Supersede + immutable versions table guard
  const sup = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Add needle check for +$12.00 USD.", category: "paid_scope_change" },
    "POST",
    201,
  );
  const supId = sup.body.instruction_id as string;
  await supportClient.fetch(
    `/staff/instructions/${supId}/translations`,
    { direction: "customer_to_staff", translated_text: "增加检针 +$12.00 USD。", confirm_translation: true },
    "POST",
    201,
  );
  const qSup = await supportClient.fetch(`/staff/instructions/${supId}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_with_fee",
    fee_delta_cents: 1200,
    assessment_note_en: "Needle check +$12.00 USD",
  });
  const supersedePath=`/staff/instructions/${supId}/supersede`;
  const supKey=randomUUID();
  const replacement={reason:"Re-quoting revised rate",new_body:"Add revised needle check for +$18.00 USD."};
  const superseded=await supportClient.fetch(supersedePath,replacement,"POST",200,supKey);
  assert.deepEqual((await supportClient.fetch(supersedePath,replacement,"POST",200,supKey)).body,superseded.body);
  await supportClient.fetch(supersedePath,replacement,"POST",409);
  assert.notEqual(superseded.body.successor_id, supId);
  const successorId=superseded.body.successor_id;
  const priorCard=await instructionCard(clientA,fx.orderId,supId);
  const successorCard=await instructionCard(clientA,fx.orderId,successorId);
  assert.equal(priorCard.status,"superseded");
  assert.equal(priorCard.ticket_id,sup.body.id);
  assert.equal(priorCard.superseded_by_id,successorId);
  assert.equal(priorCard.ticket_state,"closed");
  assert.equal((await clientA.fetch("/cases/"+sup.body.id)).body.state,"closed");
  assert.equal(successorCard.ticket_id,superseded.body.successor_ticket_id);
  assert.notEqual(successorCard.ticket_id,priorCard.ticket_id);
  assert.equal(successorCard.ticket_state,"waiting_internal");
  assert.equal(successorCard.status,"requested");
  assert.equal(successorCard.authorized_at,null);
  assert.equal(successorCard.supplemental_charge_item_id,null);
  const lineageActions=async()=>((await clientA.fetch("/actions")).body.rows as Array<{id:string;kind:string}>)
    .filter(row=>[supId,successorId,priorCard.ticket_id,successorCard.ticket_id].includes(row.id));
  assert.deepEqual(await lineageActions(),[]);
  await clientA.fetch(`/me/instructions/${supId}/authorize`,
    {decision:"accept",expected_version:qSup.body.version,confirm_high_risk:true},"POST",409);
  await assert.rejects(
    pool.query(`UPDATE order_instruction_versions SET event_type = 'tamper' WHERE instruction_id = $1`, [supId]),
    /immutable|append-only/i,
  );

  // Changed new_body resets translation confirmation -> must confirm new translation before assessing successor
  const succUnconfirmed = await supportClient.fetch(
    `/staff/instructions/${superseded.body.successor_id}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "executable_with_fee",
      fee_delta_cents: 1800,
      assessment_note_en: "Updated needle check +$18.00 USD",
    },
    "POST",
    409,
  );
  assert.equal(succUnconfirmed.body.error.code, "HIGH_RISK_TRANSLATION_UNCONFIRMED");
  await supportClient.fetch(
    `/staff/instructions/${superseded.body.successor_id}/translations`,
    { direction: "customer_to_staff", translated_text: "修订版检针检查 +$18.00 USD。", confirm_translation: true },
    "POST",
    201,
  );

  // Customer declines the successor choosing keep_original_scope & verifies stale quote rejection
  const qSucc = await supportClient.fetch(`/staff/instructions/${superseded.body.successor_id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_with_fee",
    fee_delta_cents: 1800,
    assessment_note_en: "Updated needle check +$18.00 USD",
  });
  assert.deepEqual((await lineageActions()).map(row=>[row.kind,row.id]),[["instruction",successorId]]);
  const declined = await clientA.fetch(`/me/instructions/${superseded.body.successor_id}/authorize`, {
    decision: "decline",
    expected_version: qSucc.body.version,
    exit_action: "keep_original_scope",
    decline_reason: "Too expensive, proceed with original scope",
  });
  assert.equal(declined.body.status, "rejected");
  assert.equal(declined.body.exit_action, "keep_original_scope");
  assert.deepEqual(await instructionActions(clientA, superseded.body.successor_id), []);
  assert.deepEqual(await instructionActions(clientA, supId), []);
  assert.deepEqual(await lineageActions(),[]);

  // 3) Inspection already started on Line 1 (while Line 2 remains READY/unstarted)
  const link1 = randomUUID();
  const link2 = randomUUID();
  const pkgId = randomUUID();
  const batchId = randomUUID();
  const whItem1 = randomUUID();
  const whItem2 = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, received_by, received_at, state)
     VALUES ($1, $2, $3, $4, now(), 'unpacked')`,
    [pkgId, `PKG-W40-${randomUUID().slice(0, 6)}`, customerA.orgId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items
       (id, org_id, package_id, intake_batch_id, code, identity_state, condition_state, custody_state, received_at)
     VALUES ($1, $2, $3, $4, $5, 'identified', 'intact', 'stored', now()),
            ($6, $2, $3, $4, $7, 'identified', 'intact', 'stored', now())`,
    [whItem1, customerA.orgId, pkgId, batchId, `W40I1-${randomUUID().slice(0, 6)}`, whItem2, `W40I2-${randomUUID().slice(0, 6)}`],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $7, $8, $9, now())`,
    [link1, customerA.orgId, fx.lineId1, fx.exp1, whItem1, link2, fx.lineId2, fx.exp2, whItem2],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (order_line_id, template_version_id, assignment_id, state)
     VALUES ($1, $2, $3, 'IN_PROGRESS'), ($4, $2, $5, 'READY')`,
    [fx.lineId1, templateVersionId, link1, fx.lineId2, link2],
  );

  const line1Instr = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Platform forgot strap pull check", category: "platform_correction", target_scope_type: "order_line", order_line_id: fx.lineId1 },
    "POST",
    201,
  );
  const line2Instr = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Simple note for Line 2 before start", category: "general_note", target_scope_type: "order_line", order_line_id: fx.lineId2 },
    "POST",
    201,
  );
  await supportClient.fetch(
    `/staff/instructions/${line1Instr.body.instruction_id}/translations`,
    { direction: "customer_to_staff", translated_text: "平台漏检肩带拉力", confirm_translation: true },
    "POST",
    201,
  );
  await supportClient.fetch(
    `/staff/instructions/${line2Instr.body.instruction_id}/translations`,
    { direction: "customer_to_staff", translated_text: "Line 2 开检前普通备注", confirm_translation: true },
    "POST",
    201,
  );

  // Line 2 unrelated SKU is NOT blocked by Line 1 having started -> pre_inspection allows approve_now!
  const l2Ok = await supportClient.fetch(`/staff/instructions/${line2Instr.body.instruction_id}/assess`, {
    action: "approve_now",
    executable_assessment: "executable_as_is",
    assessment_note_en: "Noted for Line 2 pre-inspection.",
  });
  assert.equal(l2Ok.body.execution_stage_at_assessment, "pre_inspection");
  assert.equal(l2Ok.body.status, "approved");

  // Line 1 platform_error cannot charge positive fee (422), and inspection_started blocks direct approve_now (409)
  await supportClient.fetch(
    `/staff/instructions/${line1Instr.body.instruction_id}/assess`,
    {
      action: "send_for_customer_authorization",
      executable_assessment: "requires_new_retest",
      responsibility_party: "platform_error",
      fee_delta_cents: 500,
      assessment_note_en: "Invalid positive charge on platform error",
    },
    "POST",
    422,
  );
  const l1Assessed = await supportClient.fetch(`/staff/instructions/${line1Instr.body.instruction_id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "requires_new_retest",
    responsibility_party: "platform_error",
    fee_delta_cents: 0,
    retest_required: true,
    assessment_note_en: "Inspection underway on Line 1; free retest attempt prepared upon authorization.",
  });
  assert.equal(l1Assessed.body.execution_stage_at_assessment, "inspection_started");

  // 4) Already published report branch (§91.6)
  const reportId = randomUUID();
  await pool.query(
    `INSERT INTO reports (id, order_id, public_no, current_version, published_version) VALUES ($1, $2, $3, 1, 1)`,
    [reportId, fx.orderId, `RP-${randomUUID().slice(0, 8).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO report_versions (id, report_id, version, state, snapshot, created_by, reviewed_by, reviewed_at, published_at, pdf_key, pdf_sha256)
     VALUES ($1, $2, 1, 'published', '{}'::jsonb, $3, $4, now(), now(), $5, $6)`,
    [randomUUID(), reportId, supportUserId, adminUserId, `reports/${reportId}/v1.pdf`, sha256(reportId)],
  );
  const pubSub = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Correct tag photo after publish", category: "general_note" },
    "POST",
    201,
  );
  await supportClient.fetch(
    `/staff/instructions/${pubSub.body.instruction_id}/translations`,
    { direction: "customer_to_staff", translated_text: "报告发布后更正吊牌照片", confirm_translation: true },
    "POST",
    201,
  );
  const blockPub = await supportClient.fetch(
    `/staff/instructions/${pubSub.body.instruction_id}/assess`,
    { action: "approve_now", executable_assessment: "post_publish_revision_only", assessment_note_en: "Cannot approve_now after publish" },
    "POST",
    409,
  );
  assert.equal(blockPub.body.error.code, "REPORT_ALREADY_PUBLISHED_USE_REVISION");

  const pubAssessed = await supportClient.fetch(`/staff/instructions/${pubSub.body.instruction_id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "post_publish_revision_only",
    assessment_note_en: "Proceeding via §91.6 post-publish report revision.",
  });
  assert.equal(pubAssessed.body.execution_stage_at_assessment, "report_published");
  await clientA.fetch(
    `/me/instructions/${pubSub.body.instruction_id}/authorize`,
    { decision: "accept", expected_version: pubAssessed.body.version, confirm_high_risk: true, confirm_post_publish_revision: false },
    "POST",
    422,
  );
  const pubAuth = await clientA.fetch(`/me/instructions/${pubSub.body.instruction_id}/authorize`, {
    decision: "accept",
    expected_version: pubAssessed.body.version,
    confirm_high_risk: true,
    confirm_post_publish_revision: true,
  });
  assert.equal(pubAuth.body.status, "approved");
  assert.equal(pubAuth.body.applied, false);
});

test("T40-4: Legacy ticket compatibility, RBAC boundaries, portal routes & bilingual i18n errors", async () => {
  const fx = await createPaidOrderFixture("T40-4");

  // Legacy minimal `{ body }` creates linked ticket + instruction, preserves exact `order_instruction: { decision }` DTO
  const legacy = await clientA.fetch(`/orders/${fx.orderId}/inspection-instructions`, { body: "Check collar stitch." }, "POST", 201);
  assert(legacy.body.id && legacy.body.instruction_id);

  // Inspector cannot read/assess /staff/instructions (orders.instructions_manage / staffAccess.orders excludes inspector from mutations)
  await inspectorClient.fetch(
    `/staff/instructions/${legacy.body.instruction_id}/assess`,
    { action: "approve_now", executable_assessment: "executable_as_is", assessment_note_en: "Blocked" },
    "POST",
    403,
  );

  // Legacy ticket decide_order_instruction works cleanly for simple zero-fee general_note and preserves customer DTO + syncs instruction `approved` (`applied_at=null`)
  const { body: staffCase } = await adminClient.fetch(`/staff/tickets/${legacy.body.id}`);
  assert.equal(staffCase.order_instruction.can_confirm, true);
  assert.equal(staffCase.linked_instruction.id, legacy.body.instruction_id);

  await adminClient.fetch(`/staff/tickets/${legacy.body.id}/events`, {
    kind: "decide_order_instruction",
    revision: staffCase.revision,
    decision: "confirmed",
    body: "Confirmed collar stitch check.",
  });

  const { body: custCase } = await clientA.fetch(`/cases/${legacy.body.id}`);
  assert.deepEqual(custCase.order_instruction, { decision: "confirmed" });

  const syncedRow = (
    await pool.query<{ status: string; applied_at: string | null }>(
      `SELECT status, applied_at FROM order_inspection_instructions WHERE id = $1`,
      [legacy.body.instruction_id],
    )
  ).rows[0]!;
  assert.equal(syncedRow.status, "approved");
  assert.equal(syncedRow.applied_at, null);

  // Legacy decide_order_instruction blocks high-risk general_note (e.g. destructive_test_risk) AND blocks non-actionable clarification_requested state
  const riskyGeneral = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Cut fabric corner strip to inspect core.", category: "general_note", destructive_test_risk: true },
    "POST",
    201,
  );
  const { body: riskyTkt } = await adminClient.fetch(`/staff/tickets/${riskyGeneral.body.id}`);
  const blockedRisky = await adminClient.fetch(
    `/staff/tickets/${riskyGeneral.body.id}/events`,
    { kind: "decide_order_instruction", revision: riskyTkt.revision, decision: "confirmed", body: "Attempt unsafe direct confirm" },
    "POST",
    409,
  );
  assert.equal(blockedRisky.body.error.code, "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT");

  const clarGeneral = await clientA.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Please double-check print alignment.", category: "general_note" },
    "POST",
    201,
  );
  await supportClient.fetch(`/staff/instructions/${clarGeneral.body.instruction_id}/clarification`, {
    reasons: ["missing_measurement_location"],
    prompt_en: "Which print side should we focus on?",
  });
  const { body: clarTkt } = await adminClient.fetch(`/staff/tickets/${clarGeneral.body.id}`);
  const blockedClar = await adminClient.fetch(
    `/staff/tickets/${clarGeneral.body.id}/events`,
    { kind: "decide_order_instruction", revision: clarTkt.revision, decision: "confirmed", body: "Attempt confirm while awaiting clarification" },
    "POST",
    409,
  );
  assert.equal(blockedClar.body.error.code, "INSTRUCTION_NOT_ACTIONABLE");

  // Verify portal route & all 11 bilingual error codes
  assert.deepEqual(resolvePortalRoute("/admin/instructions"), { area: "admin", view: "admin-instructions" });
  for (const code of [
    "INSTRUCTION_NOT_FOUND",
    "INSTRUCTION_VERSION_STALE",
    "INSTRUCTION_NOT_ACTIONABLE",
    "INSTRUCTION_REQUIRES_STRUCTURED_ASSESSMENT",
    "HIGH_RISK_TRANSLATION_UNCONFIRMED",
    "HIGH_RISK_CONFIRMATION_REQUIRED",
    "TRANSLATION_FACT_INTEGRITY_FAILED",
    "FEE_WAIVER_APPROVAL_REQUIRED",
    "REPORT_ALREADY_PUBLISHED_USE_REVISION",
    "INSTRUCTION_ALREADY_APPROVED_OR_PAID",
    "ORDER_NOT_PAID",
  ]) {
    const enMsg = localizeErrorCode(code, "en-US");
    const zhMsg = localizeErrorCode(code, "zh-CN");
    assert(enMsg && zhMsg && enMsg !== zhMsg, `Missing bilingual message for ${code}`);
  }
});

test("UX-C04: converted cart charts can be revised and clarified without changing the purchased version or another group", async () => {
  const reviewer = new Client();
  await reviewer.loginWithMfa("reviewer@qcw.test", "staff");
  for (const seed of ["knowledge", "measurement-templates", "pricing"]) {
    await adminClient.fetch(`/staff/admin/${seed}/seed-init`, {});
  }
  const cap = await adminClient.fetch("/staff/admin/capabilities", { code:"measurement_tool", method:"calibrated_tape_ruler" });
  await reviewer.fetch(`/staff/admin/capabilities/${cap.body.id}/approve`, {});
  for (const [endpoint, field] of [
    ["knowledge/entities/inspection_module", "items"], ["measurement-templates", "templates"],
    ["knowledge/entities/product_type", "items"],
  ]) {
    const { body } = await adminClient.fetch("/staff/admin/" + endpoint);
    const ids = body[field].filter((r: {category_slug: string}) =>
      !endpoint.endsWith("product_type") || r.category_slug === "apparel").map((r: {id: string}) => r.id);
    await reviewer.fetch(`/staff/admin/${endpoint}/batch-publish`, {
      ids, ...(field === "items" ? { public_sellable: true } : {}), note: "Customer clarification test catalog",
    });
  }
  const books = (await adminClient.fetch("/staff/admin/pricing/books")).body.books;
  const book = books.find((b: {code: string}) => b.code === "apparel_modular_usd");
  await adminClient.fetch(`/staff/admin/pricing/books/${book.id}/submit`, {note:"Test price book"});
  await reviewer.fetch(`/staff/admin/pricing/books/${book.id}/publish`, {note:"Approve test price book"});
  const catalog = (await clientA.fetch("/me/commerce/catalog")).body;
  const shirt = catalog.product_types.find((pt: {code: string}) => pt.code === "t_shirt");
  const cart = (await clientA.fetch("/me/commerce/carts", {}, "POST", 201)).body.cart;
  const addGroup = async (label: string) => (await clientA.fetch(`/me/commerce/carts/${cart.id}/service-groups`, {
    service_type: "inspection", catalog_product_type_id: shirt.id, group_label: label, expected_inbound_qty: 2,
    purchased_base_inspection_qty: 2, preset:"custom", optional_sku_ref:label,
    module_coverages:[{module_code:"M02", coverage_qty:2, overlap_mode:"allow_overlap",
      unit_cents:0,subtotal_cents:0, pricing_snapshot:{option_code:"points_3"}}],
  }, "POST", 201)).body.service_group.id;
  const group = await addGroup("C04-A"), other = await addGroup("C04-B");
  const chest = { size_label:"M", point_code:"chest_half", point_label:"Chest width", circumference_mode:"flat_half",
    unit:"cm", target_value:52, tolerance_plus:1, tolerance_minus:1, human_verified:true };
  const sleeve = {...chest, point_code:"sleeve", point_label:"Sleeve", circumference_mode:"linear"};
  const chart = async (service_group_id:string) => {
    const { body: { spec } } = await clientA.fetch("/me/size-charts", {
      service_group_id, source_kind:"manual", title:"C04 size chart", rows:[chest, {...chest, size_label:"L"}, sleeve],
    }, "POST", 201);
    return (await clientA.fetch(`/me/size-charts/${spec.id}/confirm`, {})).body.spec;
  };
  const v1 = await chart(group), neighbor = await chart(other);
  assert.equal(v1.order_id, null);
  assert.equal(process.env.QCW_DEMO, "1");
  const {body: pay} = await clientA.fetch(`/cart/${cart.id}/pay`, {channel:"stripe", confirm_price_change:true,
    acknowledgements:{terms_accepted:true,scope_limitations_accepted:true,storage_policy_accepted:true,no_aql_certification_accepted:true}});
  await clientA.fetch(`/checkout/demo/${pay.attempt_id}`, {});
  const orderId = pay.order_id;
  const order = (await clientA.fetch("/orders/" + orderId)).body;
  const line = order.lines.find((r: any) => r.options.service_group_id === group);
  assert.equal(line.options.measurement_spec_version_id, v1.id);
  const chartList = `/me/size-charts?order_id=${orderId}&status=confirmed`;
  const listed = (await clientA.fetch(chartList)).body.specs;
  assert.equal(listed.find((r: any) => r.id === v1.id).order_id, orderId);
  assert.deepEqual((await clientB.fetch(chartList)).body.specs, []);
  const path = `/orders/${orderId}/inspection-instructions`;
  const request = {body:"Check the size chart for this group.", category:"spec_correction",
    target_scope_type:"service_group", service_group_id:group};
  await clientA.fetch(path, {...request, measurement_spec_version_id:neighbor.id}, "POST", 404);
  const different = await createPaidOrderFixture("Different order, same customer");
  await clientA.fetch(`/orders/${different.orderId}/inspection-instructions`, {
    body:"This chart belongs to another order.", measurement_spec_version_id:v1.id,
  }, "POST", 404);
  await clientA.fetch("/me/size-charts", {order_id:different.orderId, service_group_id:group, source_kind:"manual",
    rows:[chest]}, "POST", 409);
  const { body: submitted } = await clientA.fetch(path, {...request, measurement_spec_version_id:v1.id}, "POST", 201);
  const instruction = submitted.instruction_id;
  await supportClient.fetch(`/staff/instructions/${instruction}/clarification`, {
    reasons:["measurement_basis_unclear"], prompt_en:"Please submit the corrected size chart.",
  });
  const pending = await instructionCard(clientA,orderId,instruction);
  const {body:{spec:revision}} = await clientA.fetch(`/me/size-charts/${v1.id}/revise`, {}, "POST", 201);
  await clientA.fetch(`/me/size-charts/${revision.id}`, {
    rows:[{...chest, size_label:"L"}, {...chest, target_value:54}],
  }, "PATCH");
  const v2 = (await clientA.fetch(`/me/size-charts/${revision.id}/confirm`, {})).body.spec;
  assert.equal(v2.version_no, 2);
  const prior = (await clientA.fetch(`/me/size-charts/${v1.id}`)).body.spec;
  assert.equal(prior.spec_sha256, v1.spec_sha256);
  assert.equal(prior.status, "confirmed");
  assert.equal(prior.order_id, null);
  assert.equal((await pool.query("select active_measurement_spec_version_id from commerce_service_groups where id=$1",
    [group])).rows[0].active_measurement_spec_version_id, v1.id);
  const reply = {expected_revision:pending.revision, response_text:"Chest 54 cm, without sleeve."};
  const clarify = `/me/instructions/${instruction}/clarify`;
  await clientA.fetch(clarify, {...reply, measurement_spec_version_id:neighbor.id}, "POST", 404);
  assert.deepEqual(await instructionActions(clientA,instruction), ["instruction_clarification"]);
  const payload = {...reply, measurement_spec_version_id:v2.id};
  const key = randomUUID();
  const result = await clientA.fetch(clarify, payload, "POST", 200, key);
  assert.deepEqual((await clientA.fetch(clarify, payload, "POST", 200, key)).body,result.body);
  assert.deepEqual(await instructionActions(clientA,instruction), []);
  const final = await instructionCard(clientA,orderId,instruction);
  assert.equal(final.status, "requested");
  assert.equal(final.measurement_spec_version_id,v2.id);
  assert.equal(final.previous_measurement_spec_version_id,v1.id);
  const changes = final.spec_diff_summary.changed_points;
  assert.deepEqual(changes.map((r:any) => [r.change,r.point]), [["modified","chest_half"],["removed","sleeve"]]);
  assert.equal(changes[0].previous.target_value,52);
  assert.equal(changes[0].next.target_value,54);
  assert.equal(changes[0].next.size_label,"M");
  const moduleTarget = {body:"Measure the requested points",target_scope_type:"module",order_line_id:line.id};
  await clientA.fetch(path, {...moduleTarget, target_module_code:"M10"}, "POST", 422);
  const moduleRequest = await clientA.fetch(path, {...moduleTarget, target_module_code:"M02"}, "POST", 201);
  assert.equal((await instructionCard(clientA,orderId,moduleRequest.body.instruction_id)).target_module_code,"M02");
  const historyCopy = (await clientA.fetch("/me/size-charts", {
    order_id:different.orderId, source_kind:"history_reuse", reuse_spec_version_id:v2.id,
  }, "POST", 201)).body.spec;
  await clientA.fetch(`/me/size-charts/${historyCopy.id}/confirm`, {});
  await clientA.fetch(`/orders/${different.orderId}/inspection-instructions`,
    {body:"Use my explicitly confirmed copy", measurement_spec_version_id:historyCopy.id}, "POST", 201);
});

test("UX-C04: historical waiting cases disappear only with exact successor lineage, not a new staff question",async()=>{
  const fx=await createPaidOrderFixture("Legacy replacement");
  const {body:original}=await clientA.fetch(`/orders/${fx.orderId}/inspection-instructions`,
    {body:"请在原范围内检查封口。",category:"general_note"},"POST",201);
  const id=original.instruction_id;
  await supportClient.fetch(`/staff/instructions/${id}/assess`,{
    action:"send_for_customer_authorization",executable_assessment:"executable_as_is",assessment_note_en:"Please review."});
  const {body:replacement}=await supportClient.fetch(`/staff/instructions/${id}/supersede`,{reason:"Update original wording."});
  // Reproduce the historical writer only in this isolated fixture. Never rewrite this row on a GET.
  await pool.query(`update tickets set state='waiting_customer',resolved_at=null,
    details=details-'superseded_by_instruction_id' where id=$1`,[original.id]);
  await pool.query("update order_inspection_instructions set ticket_id=null where id=$1",[replacement.successor_id]);
  const pending=async()=> (await clientA.fetch("/actions")).body.rows.some((row:any)=>
    row.kind==="support"&&row.id===original.id);
  assert.equal(await pending(),false);
  assert.equal((await clientA.fetch("/cases/"+original.id)).body.state,"waiting_customer");
  await pool.query(`update tickets set details=details-'instruction_id' where id=$1`,[original.id]);
  assert.equal(await pending(),true);
  await pool.query(`update tickets set details=details||jsonb_build_object('instruction_id',$2::text) where id=$1`,[original.id,id]);
  const current=(await clientA.fetch("/cases/"+original.id)).body;
  await adminClient.fetch("/staff/tickets/"+original.id+"/events",{
    kind:"reply",revision:current.revision,body:"Please confirm a separate observation in this conversation.",
    reply_by:new Date(Date.now()+3600_000).toISOString()});
  assert.equal(await pending(),true);
});
