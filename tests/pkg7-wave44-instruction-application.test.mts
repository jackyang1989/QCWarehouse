import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import Stripe from "stripe";
import sharp from "sharp";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";
import { extractPdfText } from "./_helpers/pdf-inspection";
import { inspectCandidate } from "./_helpers/review-rendered-candidate";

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
const { staffTabs } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const KEY_W44 = "sk_test_wave44_0001";
const WHSEC_W44 = "whsec_wave44_0001";
const ACCT_W44 = "acct_wave44_alpha";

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
        return { id: ACCT_W44 };
      },
    },
    checkout: {
      sessions: {
        async create(params: Stripe.Checkout.SessionCreateParams) {
          const n = seqCounter++;
          const id = `cs_test_w44_${n}`;
          const pi = `pi_w44_${n}`;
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

class Client {
  private jar = new Map<string, string>();
  async fetch(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const result = await this.send(path, body, method, key);
    assert.equal(result.status, expected, `${method} ${path} expected ${expected} got ${result.status}: ${JSON.stringify(result.body)}`);
    return result;
  }

  // In a race either offer can win. Assert the exact pair and both response
  // bodies together instead of prescribing the transaction scheduling order.
  async authorize(offer: {id:string; version:number}) {
    return this.send("/me/instructions/"+offer.id+"/authorize", {
      expected_version:offer.version, decision:"accept", confirm_high_risk:true,
    }, "POST", randomUUID());
  }

  private async send(path:string, body:unknown, method:string, key:string) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method === "GET" ? {} : { "idempotency-key": key }),
        origin: appOrigin,
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    const res = await handle(req, path.split("?")[0]);
    for (const h of res.headers.getSetCookie?.() ?? []) {
      const [kv] = h.split(";");
      const i = kv.indexOf("=");
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    return { status: res.status, body: data };
  }

  async fetchRaw(path:string) {
    const cookie=[...this.jar].map(([k,v])=>k+"="+v).join("; ");
    const response=await handle(new Request(appOrigin+"/api/v1"+path,{headers:{cookie}}),path.split("?")[0]);
    assert.equal(response.status,200,path);
    return {buffer:Buffer.from(await response.arrayBuffer()), headers:response.headers};
  }

  async shot(background="#175294") {
    const fixture=sharp({ create: { width: 100, height: 80, channels: 3, background } });
    if (background==="#186048") fixture.withExif({IFD0:{Artist:"QCW-W44-TEST-METADATA"}});
    const bytes = await fixture.png().toBuffer();
    const form = new FormData();
    form.set("photo", new Blob([new Uint8Array(bytes)], { type: "image/png" }), "w44-fixture.png");
    form.set("kind", "shot");
    return (await this.fetch("/staff/media", form, "POST", 201)).body.id;
  }

  async loginEmail(email: string) {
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

async function createStaff(
  roleName: string,
  prefix: string,
  allowedWarehouses: string[] | null,
): Promise<{ client: Client; userId: string }> {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [
    userId,
    `${prefix} Staff`,
  ]);
  await createEmailLogin(userId, email);
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, roleName]);
  if (allowedWarehouses) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
      [userId, `EMP44-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId };
}

async function createCustomer(prefix: string, recCode: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en', 'active')`, [
    userId,
    `${prefix} Cust`,
  ]);
  await createEmailLogin(userId, email);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [
    orgId,
    `${prefix} Org`,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, orgId, recCode],
  );
  await pool.query(
    `INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status) VALUES ($1, $2, $3, 'active')`,
    [orgId, userId, recCode],
  );
  const client = new Client();
  await client.loginEmail(email);
  return { userId, orgId, email, client };
}

let adminClient: Client;
let adminUserId: string;
let supportClient: Client;
let financeClient: Client;
let whAdminAClient: Client;
let whAdminBClient: Client;
let inspectorAClient: Client;
let inspectorAId: string;
let inspectorBClient: Client;
let reviewerClient: Client;

let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
let locAId: string;
let locBId: string;
let legalEntityId: string;
let merchantW44Id: string;
let offerId: string;
let categoryId: string;
let templateVersionId: string;
let compareOfferId: string;
let compareTemplateVersionId: string;

async function createCompiledOrderFixture(opts?: {
  label?: string;
  withCompiledTasks?: boolean;
  splitTerms?: true;
  fixedOrderDue?: string;
  withPublishedReport?: boolean;
  bilingual?: boolean;
  taskAState?: "READY" | "IN_PROGRESS" | "SUBMITTED";
}) {
  const withCompiledTasks = opts?.withCompiledTasks ?? true;
  const orderId = randomUUID();
  const publicNo = `QW44${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
  const lineAId = randomUUID();
  const lineBId = randomUUID();
  const expAId = randomUUID();
  const expBId = randomUUID();
  if (opts?.splitTerms) assert(!withCompiledTasks);
  const slaDueAt = opts?.splitTerms ? opts.fixedOrderDue ?? null : new Date(Date.now() + 72 * 3600 * 1000).toISOString();

  await pool.query(
    `INSERT INTO orders (
       id, public_no, org_id, created_by, state, revision, price_cents, currency, paid_at,
       sla_due_at, merchant_instance_id, legal_entity_id, submission_snapshot, commercial_snapshot
     ) VALUES ($1, $2, $3, $4, $5, 1, 8000, 'USD', now(), $6, $7, $8, $9::jsonb, $10::jsonb)`,
    [
      orderId,
      publicNo,
      custA.orgId,
      custA.userId,
      opts?.withPublishedReport ? "report_ready" : withCompiledTasks ? "queued" : "awaiting_samples",
      slaDueAt,
      merchantW44Id,
      legalEntityId,
      JSON.stringify({ label: opts?.label ?? "W44", lines: opts?.splitTerms ? [lineAId,lineBId].map((id,i)=>({
        order_line_id:id,offer_id:offerId,template_version_id:templateVersionId,quantity:1,business_days:i===0?2:6,
      })) : [] }),
      opts?.bilingual ? JSON.stringify({report_locale_set:["en-US","zh-CN"],primary_report_locale:"en-US"}) : null,
    ],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{"sku":"SKU-ALPHA"}'::jsonb, '{"sku_code":"SKU-ALPHA"}'::jsonb),
            ($7, $2, $3, $4, $5, $6, 1, '{"sku":"SKU-BETA"}'::jsonb, '{"sku_code":"SKU-BETA"}'::jsonb)`,
    [lineAId, custA.orgId, orderId, offerId, categoryId, templateVersionId, lineBId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"sku_code":"SKU-ALPHA","name":"Jacket Alpha"}'::jsonb, true),
            ($3, $4, 1, '{"sku_code":"SKU-BETA","name":"Jacket Beta"}'::jsonb, true)`,
    [expAId, lineAId, expBId, lineBId],
  );

  let taskAId: string | null = null;
  let taskBId: string | null = null;
  let itemACode: string | null = null;
  let itemBCode: string | null = null;

  if (withCompiledTasks) {
    const pkgId = randomUUID();
    const batchId = randomUUID();
    const itemAId = randomUUID();
    const itemBId = randomUUID();
    const linkAId = randomUUID();
    const linkBId = randomUUID();
    itemACode = `S44A-${itemAId.slice(0, 6).toUpperCase()}`;
    itemBCode = `S44B-${itemBId.slice(0, 6).toUpperCase()}`;

    await pool.query(
      `INSERT INTO packages (id, code, org_id, warehouse_id, received_by, received_at, state, outer_condition, unpack_status)
       VALUES ($1, $2, $3, $4, $5, now(), 'stored', 'intact', 'contents_mapped')`,
      [pkgId, `P44-${pkgId.slice(0, 8).toUpperCase()}`, custA.orgId, whAId, adminUserId],
    );
    const intakeBatchId = randomUUID();
    await pool.query(
      `INSERT INTO warehouse_items (
         id, code, org_id, package_id, location_id, intake_batch_id,
         identity_state, condition_state, custody_state, received_at, item_kind,
         actual_attributes, label_readback_required, label_readback_verified_at
       ) VALUES
         ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"sku_code":"SKU-ALPHA"}'::jsonb, true, now()),
         ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"sku_code":"SKU-BETA"}'::jsonb, true, now())`,
      [itemAId, itemACode, custA.orgId, pkgId, locAId, itemBId, itemBCode, intakeBatchId],
    );
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $7, $8, $9, now())`,
      [linkAId, custA.orgId, lineAId, expAId, itemAId, linkBId, lineBId, expBId, itemBId],
    );

    const planId = randomUUID();
    await pool.query(
      `INSERT INTO sampling_plan_versions (
         id, org_id, warehouse_id, order_id, order_line_id, plan_version, batch_no,
         selection_method, expected_inbound_qty, arrived_physical_qty, identified_ready_qty,
         purchased_base_qty, selected_qty, uninspected_qty, candidate_item_ids, module_coverages_snapshot, status, created_by
       ) VALUES ($1, $2, $3, $4, $5, 1, 1, 'full', 1, 1, 1, 1, 1, 0, ARRAY[$6::uuid], '[]'::jsonb, 'compiled', $7)`,
      [planId, custA.orgId, whAId, orderId, lineAId, itemAId, adminUserId],
    );
    await pool.query(
      `INSERT INTO compiled_task_batches (
         id, batch_code, org_id, order_id, order_line_id, plan_version_id, warehouse_id,
         service_type, batch_no, is_partial_batch, purchased_qty, compiled_qty, uninspected_custody_qty,
         batch_sla_days, batch_sla_due_at, status, compiled_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'inspection', 1, false, 1, 1, 0, 3, $8, 'compiled', $9)`,
      [batchId, `BAT44-${batchId.slice(0, 6)}`, custA.orgId, orderId, lineAId, planId, whAId, slaDueAt, adminUserId],
    );

    taskAId = randomUUID();
    taskBId = randomUUID();
    const stateA = opts?.taskAState ?? (opts?.withPublishedReport ? "QA_APPROVED" : "READY");
    await pool.query(
      `INSERT INTO inspection_tasks (
         id, order_line_id, assignment_id, template_version_id, state, revision,
         assignee_id, compiled_batch_id, compiled_modules, batch_sla_due_at
       ) VALUES
         ($1, $2, $3, $4, $5, 1, $6, $7, ARRAY['base_inspection']::text[], $8),
         ($9, $10, $11, $4, 'READY', 1, NULL, NULL, ARRAY['base_inspection']::text[], $8)`,
      [
        taskAId,
        lineAId,
        linkAId,
        templateVersionId,
        stateA,
        stateA === "READY" ? null : inspectorAId,
        batchId,
        slaDueAt,
        taskBId,
        lineBId,
        linkBId,
      ],
    );

    if (opts?.withPublishedReport) {
      const reportId = randomUUID();
      const reportVersionId = randomUUID();
      await pool.query(
        `INSERT INTO reports (id, order_id, public_no, current_version, published_version)
         VALUES ($1, $2, $3, 1, 1)`,
        [reportId, orderId, `RP44-${reportId.slice(0, 8).toUpperCase()}`],
      );
      await pool.query(
        `INSERT INTO report_versions (id, report_id, version, state, snapshot, pdf_key, pdf_sha256, created_by, reviewed_by, reviewed_at, published_at)
         VALUES ($1, $2, 1, 'published', $3::jsonb, $4, $5, $6, $7, now(), now())`,
        [
          reportVersionId,
          reportId,
          JSON.stringify({ order_id: orderId, items: [itemACode] }),
          `reports/${reportId}/v1.pdf`,
          sha256(reportVersionId),
          inspectorAId,
          adminUserId,
        ],
      );
    }
  }

  return { orderId, publicNo, lineAId, lineBId, expAId, expBId, taskAId, taskBId, itemACode, itemBCode };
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

  adminClient = new Client();
  await adminClient.loginEmail("admin@qcw.test");
  adminUserId = (
    await pool.query<{ user_id: string }>(`SELECT user_id FROM user_emails WHERE normalized_email = 'admin@qcw.test' LIMIT 1`)
  ).rows[0]!.user_id;

  const tplRows = (
    await pool.query<{ code: string; offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT st.code, ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE tv.state = 'PUBLISHED'`,
    )
  ).rows;
  const inspTpl = tplRows.find((r) => r.code === "inspection")!;
  const cmpTpl = tplRows.find((r) => r.code === "compare")!;
  offerId = inspTpl.offer_id;
  categoryId = inspTpl.category_id;
  templateVersionId = inspTpl.template_version_id;
  compareOfferId = cmpTpl.offer_id;
  compareTemplateVersionId = cmpTpl.template_version_id;

  const leRes = await adminClient.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "LE-W44-A",
      entity_type: "company",
      legal_name: "QC Warehouse Wave 44 Ltd",
      public_trade_name: "QC Warehouse Wave 44",
      jurisdiction: "HK",
      registration_no: "BR-HK-W44-0001",
      contact_email: "billing-w44@qcw.test",
      service_address: "Suite 44, Central, Hong Kong",
    },
    "POST",
    201,
  );
  legalEntityId = leRes.body.id as string;
  await adminClient.fetch(`/staff/admin/legal-entities/${legalEntityId}/activate`, {
    is_default_for_new_orders: true,
    reason: "Activate LE-W44-A",
  });

  const mRes = await adminClient.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w44-a",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: ACCT_W44,
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA Bank ****4401",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  merchantW44Id = mRes.body.id as string;
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantW44Id}/secrets`, {
    secret_name: "secret_key",
    secret_value: KEY_W44,
  });
  await adminClient.fetch(`/staff/admin/payments/merchants/${merchantW44Id}/secrets`, {
    secret_name: "webhook_secret",
    secret_value: WHSEC_W44,
  });

  whAId = randomUUID();
  whBId = randomUUID();
  locAId = randomUUID();
  locBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $3, '波次44A仓', 'Wave 44 A', 'active', true, true, true, true, $5),
            ($2, $4, '波次44B仓', 'Wave 44 B', 'active', true, true, true, true, $5)`,
    [whAId, whBId, `WH44A-${whAId.slice(0, 4)}`, `WH44B-${whBId.slice(0, 4)}`, adminUserId],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $3, 'post_inspection', 500, true, $5),
            ($2, $4, 'post_inspection', 500, true, $6)`,
    [locAId, locBId, `W44A-${locAId.slice(0, 4)}`, `W44B-${locBId.slice(0, 4)}`, whAId, whBId],
  );

  supportClient = (await createStaff("support", "w44-sup", null)).client;
  financeClient = (await createStaff("finance", "w44-fin", null)).client;
  whAdminAClient = (await createStaff("warehouse_admin", "w44-wha", [whAId])).client;
  whAdminBClient = (await createStaff("warehouse_admin", "w44-whb", [whBId])).client;
  const inspA = await createStaff("inspector", "w44-insp-a", [whAId]);
  inspectorAClient = inspA.client;
  inspectorAId = inspA.userId;
  inspectorBClient = (await createStaff("inspector", "w44-insp-b", [whBId])).client;
  reviewerClient = (await createStaff("reviewer", "w44-rev", null)).client;

  custA = await createCustomer("w44-ca", `QCW44A${randomUUID().slice(0, 4).toUpperCase()}`);
  custB = await createCustomer("w44-cb", `QCW44B${randomUUID().slice(0, 4).toUpperCase()}`);
});

after(async () => {
  await pool.end();
});

async function assertClaimState(taskId: string | null, canClaim: boolean, canResume = false) {
  assert(taskId);
  const desk = (await inspectorAClient.fetch("/staff/desk")).body.tasks;
  const queue = (await inspectorAClient.fetch("/staff/queue?limit=200")).body.tasks;
  const detail = (await inspectorAClient.fetch("/staff/inspection-tasks/"+taskId)).body;
  for (const row of [desk.find((t:any)=>t.id===taskId), queue.find((t:any)=>t.id===taskId), detail]) {
    assert(row, "Both queue projections and detail must contain the item");
    assert.equal(row.can_claim, canClaim, "Claim state disagrees: "+JSON.stringify(row.order_blocks));
    assert.equal(row.can_resume, canResume, "Resume state disagrees: "+JSON.stringify(row.order_blocks));
    assert.equal(row.blocked, !canClaim && !canResume);
  }
}

test("T44-1 (F01 / T131): Approved instruction binds exact task revision, delivers bilingual text & attachments to task read, records immutable read-ack & keeps unrelated SKU untouched", async () => {
  const fx = await createCompiledOrderFixture({ label: "T44-1" });
  const attId = randomUUID();
  const prevSpecId = randomUUID();
  const nextSpecId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status)
     VALUES ($1, $2, 'attachment', $3, 'image/png', 120, $4, 'ready')`,
    [attId, custA.orgId, `w44/${attId}.png`, sha256(attId)],
  );
  await pool.query(
    `INSERT INTO measurement_spec_versions (id, org_id, order_id, spec_code, version_no, title, status, source_kind, unit, rows, confirmed_by, confirmed_at, created_by)
     VALUES ($1, $2, $3, 'SPEC-W44-A', 1, 'Initial Spec', 'confirmed', 'manual', 'cm', '[{"pom_code":"CHEST","target":52}]'::jsonb, $4, now(), $4)`,
    [prevSpecId, custA.orgId, fx.orderId, custA.userId],
  );
  await pool.query(
    `INSERT INTO measurement_spec_versions (id, org_id, order_id, parent_spec_version_id, spec_code, version_no, title, status, source_kind, unit, rows, confirmed_by, confirmed_at, created_by)
     VALUES ($1, $2, $3, $4, 'SPEC-W44-A', 2, 'Updated Spec', 'confirmed', 'manual', 'cm', '[{"pom_code":"CHEST","target":54}]'::jsonb, $5, now(), $5)`,
    [nextSpecId, custA.orgId, fx.orderId, prevSpecId, custA.userId],
  );

  // Customer submits structured spec_correction scoped strictly to SKU-ALPHA (lineA)
  const sub = await custA.client.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    {
      body: "Check double-stitch seam on CHEST 54cm and attach close-up evidence.",
      category: "spec_correction",
      target_scope_type: "order_line",
      order_line_id: fx.lineAId,
      target_sku_ref: "SKU-ALPHA",
      measurement_spec_version_id: nextSpecId,
      attachment_media_ids: [attId],
    },
    "POST",
    201,
  );
  const instrId = String(sub.body.instruction_id);

  // Support confirms zh-CN translation + sends for customer authorization -> customer authorizes (`approved`, NOT `applied`)
  await supportClient.fetch(
    `/staff/instructions/${instrId}/translations`,
    {
      direction: "customer_to_staff",
      translated_text: "请核对胸围 CHEST 54cm 双线缝线并附微距照片证据。",
      confirm_translation: true,
    },
    "POST",
    201,
  );
  const assessed = await supportClient.fetch(`/staff/instructions/${instrId}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "executable_as_is",
    sla_impact_business_days: 1,
    assessment_note_en: "Updated measurement CHEST 54cm (+1 business day).",
  });
  const auth = await custA.client.fetch(`/me/instructions/${instrId}/authorize`, {
    decision: "accept",
    expected_version: Number(assessed.body.version),
    confirm_high_risk: true,
  });
  assert.equal(auth.body.status, "approved");
  assert.equal(auth.body.applied, false);

  // TaskDetail BEFORE binding: shows pending_approved_instructions on Task A ONLY, NOT applied_instructions, and NOT on unrelated SKU Task B!
  const beforeTaskA = await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskAId}`);
  assert.equal(beforeTaskA.body.applied_instructions.length, 0);
  assert.equal(beforeTaskA.body.pending_approved_instructions.length, 1);
  assert.equal(beforeTaskA.body.pending_approved_instructions[0].id, instrId);
  const beforeTaskB = await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskBId}`);
  assert.equal(beforeTaskB.body.pending_approved_instructions.length, 0);

  // Apply preview on Task A only
  const preview = await whAdminAClient.fetch(`/staff/instructions/${instrId}/apply-preview`);
  assert.equal(preview.body.blockers.length, 0);
  assert.equal(preview.body.target_tasks.length, 1);
  assert.equal(preview.body.target_tasks[0].task_id, fx.taskAId);
  assert.equal(preview.body.target_tasks[0].recommended_binding_mode, "in_place_pre_inspection");

  const orderBefore = (await pool.query<{ sla_due_at: string }>(`SELECT sla_due_at FROM orders WHERE id = $1`, [fx.orderId])).rows[0]!;

  // Bind instruction to Task A with exact versions
  const applyRes = await whAdminAClient.fetch(`/staff/instructions/${instrId}/apply`, {
    expected_instruction_revision: Number(preview.body.instruction.revision),
    expected_version: Number(preview.body.instruction.version),
    application_mode: "in_place_task_update",
    task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 1 }],
    note: "Bound spec v2 to Line A task",
  });
  assert.equal(applyRes.body.status, "applied");
  assert.equal(applyRes.body.task_bindings.length, 1);
  const bindingId = String(applyRes.body.task_bindings[0].id);
  assert.equal(applyRes.body.task_bindings[0].task_revision_before, 1);
  assert.equal(applyRes.body.task_bindings[0].task_revision_after, 2);
  assert.equal(applyRes.body.task_bindings[0].binding_mode, "in_place_pre_inspection");

  // Order SLA extended by +1 business day
  const orderAfter = (await pool.query<{ sla_due_at: string }>(`SELECT sla_due_at FROM orders WHERE id = $1`, [fx.orderId])).rows[0]!;
  assert(new Date(orderAfter.sla_due_at).getTime() > new Date(orderBefore.sla_due_at).getTime());

  // Unrelated Task B (SKU-BETA) MUST remain completely untouched (revision 1, generation 0, 0 bindings)
  const afterTaskB = await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskBId}`);
  assert.equal(afterTaskB.body.revision, 1);
  assert.equal(afterTaskB.body.instruction_generation, 0);
  assert.equal(afterTaskB.body.applied_instructions.length, 0);

  // Task A read returns full bilingual text, spec link, merged reference attachment & version trace
  const afterTaskA = await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskAId}`);
  assert.equal(afterTaskA.body.revision, 2);
  assert.equal(afterTaskA.body.instruction_generation, 1);
  assert.equal(afterTaskA.body.applied_measurement_spec_version_id, nextSpecId);
  assert.equal(afterTaskA.body.pending_approved_instructions.length, 0);
  assert.equal(afterTaskA.body.applied_instructions.length, 1);
  const bound = afterTaskA.body.applied_instructions[0];
  assert.equal(bound.original_text, "Check double-stitch seam on CHEST 54cm and attach close-up evidence.");
  assert.equal(bound.staff_translation_text, "请核对胸围 CHEST 54cm 双线缝线并附微距照片证据。");
  assert.equal(bound.approved_version, Number(assessed.body.version));
  assert(
    (afterTaskA.body.reference_attachments as Array<{ id: string; source: string }>).some(
      (a) => a.id === attId && a.source === "instruction",
    ),
    "Instruction media attachment must merge into task reference_attachments",
  );

  // Inspector acknowledges reading the applied instruction on exact task revision 2
  const ackRes = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fx.taskAId}/instructions/${bindingId}/acknowledge`,
    { expected_task_revision: 2, note: "Read and understood double-stitch check" },
  );
  assert.equal(ackRes.body.acknowledged, true);
  assert.equal(ackRes.body.already_acknowledged, false);
  assert.equal(ackRes.body.binding.acknowledged_task_revision, 2);

  // Idempotent second ack does not throw and keeps immutable ack metadata
  const ackReplay = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fx.taskAId}/instructions/${bindingId}/acknowledge`,
    { expected_task_revision: 2 },
  );
  assert.equal(ackReplay.body.acknowledged, true);
  assert.equal(ackReplay.body.already_acknowledged, true);

  // Database immutability trigger (SQLSTATE '55000') forbids UPDATE and DELETE on acknowledged binding rows
  await assert.rejects(
    () =>
      pool.query(`UPDATE order_instruction_task_bindings SET original_text = 'tampered' WHERE id = $1`, [bindingId]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM order_instruction_task_bindings WHERE id = $1`, [bindingId]),
    (err: { code?: string }) => err.code === "55000",
  );

  // Staff instruction detail exposes task_bindings with acknowledged_by_name
  const staffDetail = await supportClient.fetch(`/staff/instructions/${instrId}`);
  assert.equal(staffDetail.body.instruction.status, "applied");
  assert.equal(staffDetail.body.task_bindings.length, 1);
  assert.ok(staffDetail.body.task_bindings[0].acknowledged_at);
});

test("T44-2: Rejects duplicate apply, cancelled/unapproved/unpaid instructions, unauthorized/cross-warehouse roles, stale task revision, incomplete/out-of-scope bindings & no compiled tasks", async () => {
  const fx = await createCompiledOrderFixture({ label: "T44-2" });

  // Submit note on Line A -> approve directly -> apply once -> duplicate apply -> 409 INSTRUCTION_ALREADY_APPLIED
  const sub1 = await custA.client.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Standard pocket reinforce note.", category: "general_note", target_scope_type: "order_line", order_line_id: fx.lineAId },
    "POST",
    201,
  );
  const instr1 = String(sub1.body.instruction_id);
  const app1 = await supportClient.fetch(`/staff/instructions/${instr1}/assess`, {
    action: "approve_now",
    executable_assessment: "executable_as_is",
    assessment_note_en: "Approved note",
  });
  assert.equal(app1.body.status, "approved");

  // Unauthorized roles calling /apply -> 403
  await custA.client.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision },
    "POST",
    403,
  );
  await financeClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision },
    "POST",
    403,
  );
  await inspectorAClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision },
    "POST",
    403,
  );

  // Cross-warehouse warehouse_admin B -> 403 WAREHOUSE_SCOPE_DENIED
  const whErr = await whAdminBClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision },
    "POST",
    403,
  );
  assert.equal(whErr.body.error.code, "WAREHOUSE_SCOPE_DENIED");

  // Out-of-scope task_bindings (passing Task B for Line A instruction) -> 409 TASK_OUT_OF_INSTRUCTION_SCOPE
  const outScopeErr = await whAdminAClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    {
      expected_instruction_revision: app1.body.revision,
      task_bindings: [{ task_id: fx.taskBId!, expected_task_revision: 1 }],
    },
    "POST",
    409,
  );
  assert.equal(outScopeErr.body.error.code, "TASK_OUT_OF_INSTRUCTION_SCOPE");

  // Stale task revision -> 409 TASK_VERSION_CONFLICT
  const staleTaskErr = await whAdminAClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    {
      expected_instruction_revision: app1.body.revision,
      task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 99 }],
    },
    "POST",
    409,
  );
  assert.equal(staleTaskErr.body.error.code, "TASK_VERSION_CONFLICT");

  // Valid apply succeeds, then duplicate apply returns 409 INSTRUCTION_ALREADY_APPLIED
  const firstApply = await whAdminAClient.fetch(`/staff/instructions/${instr1}/apply`, {
    expected_instruction_revision: app1.body.revision,
    task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 1 }],
  });
  const firstBindingId = String(firstApply.body.task_bindings[0].id);
  const dupErr = await whAdminAClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision + 1 },
    "POST",
    409,
  );
  assert.equal(dupErr.body.error.code, "INSTRUCTION_ALREADY_APPLIED");

  // Cross-warehouse admin B STILL gets 403 WAREHOUSE_SCOPE_DENIED even on already-applied instructions (no 409 state oracle)
  const crossDupErr = await whAdminBClient.fetch(
    `/staff/instructions/${instr1}/apply`,
    { expected_instruction_revision: app1.body.revision + 1 },
    "POST",
    403,
  );
  assert.equal(crossDupErr.body.error.code, "WAREHOUSE_SCOPE_DENIED");

  // Cross-warehouse inspector B cannot acknowledge Task A's instruction -> 403 WAREHOUSE_SCOPE_DENIED
  const crossAck = await inspectorBClient.fetch(
    `/staff/inspection-tasks/${fx.taskAId}/instructions/${firstBindingId}/acknowledge`,
    { expected_task_revision: 2 },
    "POST",
    403,
  );
  assert.equal(crossAck.body.error.code, "WAREHOUSE_SCOPE_DENIED");

  // Cancelled/withdrawn instruction cannot be applied -> 409 INSTRUCTION_NOT_APPLICABLE
  const subCancelled = await custA.client.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Withdrawn note check.", category: "general_note", target_scope_type: "order_line", order_line_id: fx.lineAId },
    "POST",
    201,
  );
  await custA.client.fetch(`/me/instructions/${subCancelled.body.instruction_id}/cancel`, { reason: "No longer needed" });
  const cancelApplyErr = await whAdminAClient.fetch(
    `/staff/instructions/${subCancelled.body.instruction_id}/apply`,
    { expected_instruction_revision: 2 },
    "POST",
    409,
  );
  assert.equal(cancelApplyErr.body.error.code, "INSTRUCTION_NOT_APPLICABLE");

  // Order-scoped instruction partial task_bindings omission rejected -> 409 TASK_OUT_OF_INSTRUCTION_SCOPE
  const subOrder = await custA.client.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Apply barcode check across whole order.", category: "general_note", target_scope_type: "order" },
    "POST",
    201,
  );
  const appOrder = await supportClient.fetch(`/staff/instructions/${subOrder.body.instruction_id}/assess`, {
    action: "approve_now",
    executable_assessment: "executable_as_is",
    assessment_note_en: "Whole order approved",
  });
  const omitErr = await whAdminAClient.fetch(
    `/staff/instructions/${subOrder.body.instruction_id}/apply`,
    {
      expected_instruction_revision: appOrder.body.revision,
      task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 2 }],
    },
    "POST",
    409,
  );
  assert.equal(omitErr.body.error.code, "TASK_OUT_OF_INSTRUCTION_SCOPE");

  // Order with NO compiled tasks yet cannot apply an approved instruction -> 409 NO_TARGET_TASKS_COMPILED
  const noTaskFx = await createCompiledOrderFixture({ label: "T44-2-NoTasks", withCompiledTasks: false });
  const subNoTask = await custA.client.fetch(
    `/orders/${noTaskFx.orderId}/inspection-instructions`,
    { body: "Pre-arrival note", category: "general_note", target_scope_type: "order" },
    "POST",
    201,
  );
  const appNoTask = await supportClient.fetch(`/staff/instructions/${subNoTask.body.instruction_id}/assess`, {
    action: "approve_now",
    executable_assessment: "executable_as_is",
    assessment_note_en: "Wait for tasks to compile",
  });
  const noTaskErr = await supportClient.fetch(
    `/staff/instructions/${subNoTask.body.instruction_id}/apply`,
    { expected_instruction_revision: appNoTask.body.revision },
    "POST",
    409,
  );
  assert.equal(noTaskErr.body.error.code, "NO_TARGET_TASKS_COMPILED");

  // Simulated unpaid/voided obligation guard on approved row -> 409 INSTRUCTION_PAYMENT_REQUIRED
  await pool.query(
    `UPDATE order_inspection_instructions SET fee_delta_cents = 1500 WHERE id = $1`,
    [subOrder.body.instruction_id],
  );
  const unpaidErr = await whAdminAClient.fetch(
    `/staff/instructions/${subOrder.body.instruction_id}/apply`,
    { expected_instruction_revision: appOrder.body.revision },
    "POST",
    409,
  );
  assert.equal(unpaidErr.body.error.code, "INSTRUCTION_PAYMENT_REQUIRED");
});

test("T44-3 (32-P / CART-04 / T108 / I18N09 / AI13): Staff complexity proposal, semantic fact guard, platform-error zero-fee & Stripe settlement -> apply", async () => {
  const fx = await createCompiledOrderFixture({ label: "T44-3", bilingual:true });

  // 1. Semantic fact protection rejects mismatched numbers/USD amounts (422 TRANSLATION_FACT_INTEGRITY_FAILED)
  const factErr = await whAdminAClient.fetch(
    `/staff/orders/${fx.orderId}/instructions/propose`,
    {
      category: "paid_scope_change",
      target_scope_type: "order_line",
      order_line_id: fx.lineAId,
      target_sku_ref: "SKU-ALPHA",
      fee_delta_cents: 4500,
      original_text_en: "Multi-layer down jacket requires 12-point lining & zipper supplement (+$45.00 USD).",
      staff_note_zh: "羽绒服补充报价仅 +$99.00 USD（数字被篡改，10个测量点）。",
    },
    "POST",
    422,
  );
  assert.equal(factErr.body.error.code, "TRANSLATION_FACT_INTEGRITY_FAILED");

  // 2. Platform-error / platform_correction proposal cannot charge positive customer fee even without explicit responsibility_party (CART-04 -> 422 VALIDATION_FAILED)
  await whAdminAClient.fetch(
    `/staff/orders/${fx.orderId}/instructions/propose`,
    {
      category: "platform_correction",
      target_scope_type: "order_line",
      order_line_id: fx.lineAId,
      fee_delta_cents: 1200,
      original_text_en: "Platform misrouted jacket zipper check.",
      staff_note_zh: "平台纠错补充拉链检查，不向客户加收费。",
    },
    "POST",
    422,
  );

  // Platform-error $0 proposal succeeds and customer approves without payment -> applies cleanly
  const platZero = await whAdminAClient.fetch(
    `/staff/orders/${fx.orderId}/instructions/propose`,
    {
      category: "platform_correction",
      target_scope_type: "order_line",
      order_line_id: fx.lineAId,
      target_sku_ref: "SKU-ALPHA",
      responsibility_party: "platform_error",
      fee_delta_cents: 0,
      original_text_en: "Platform correction: re-verify 4 zipper sliders at zero customer charge.",
      staff_note_zh: "平台责任免费补充核查 4 个拉链头。",
    },
    "POST",
    201,
  );
  const custPlatAuth = await custA.client.fetch(`/me/instructions/${platZero.body.id}/authorize`, {
    decision: "accept",
    expected_version: Number(platZero.body.version),
    confirm_high_risk: true,
  });
  assert.equal(custPlatAuth.body.status, "approved");

  // 3. Warehouse proposes paid under-declared complexity quote (+$45.00 USD, 32-P) for Line A only (T108 cross-line isolation)
  const prop = await whAdminAClient.fetch(
    `/staff/orders/${fx.orderId}/instructions/propose`,
    {
      category: "paid_scope_change",
      target_scope_type: "order_line",
      order_line_id: fx.lineAId,
      target_sku_ref: "SKU-ALPHA",
      responsibility_party: "customer_requested",
      fee_delta_cents: 4500,
      sla_impact_business_days: 1,
      proposed_scope_delta: {
        add_modules: ["lining_zipper_deep_check"],
        fulfillment_checks:[{module_code:"lining_zipper_deep_check",check:{
          label_en:"Hidden zipper and lining",label_zh:"暗袋拉链及内衬",
          method_en:"Check that the lining clears the zipper.",method_zh:"检查内衬是否卡住拉链。",
          result_type:"observation",requires_photo:true,
        }}],
      },
      original_text_en: "Down jacket has quilted lining + hidden zippers (+$45.00 USD, +1 business day).",
      staff_note_zh: "羽绒服含内衬与暗袋拉链，需补充报价 +$45.00 USD（+1工作日）。",
    },
    "POST",
    201,
  );
  const propId = String(prop.body.id);
  assert.equal(prop.body.status, "awaiting_acceptance");
  assert.equal(prop.body.initiated_by_side, "staff");

  // Customer accepts -> awaiting_payment -> cannot bind to task while unpaid (`409 INSTRUCTION_NOT_APPLICABLE`)
  const authPay = await custA.client.fetch(`/me/instructions/${propId}/authorize`, {
    decision: "accept",
    expected_version: Number(prop.body.version),
    confirm_high_risk: true,
  });
  assert.equal(authPay.body.status, "awaiting_payment");
  const chargeId = String(authPay.body.charge_item_id);

  await whAdminAClient.fetch(
    `/staff/instructions/${propId}/apply`,
    { expected_instruction_revision: 2 },
    "POST",
    409,
  );

  // Settle supplemental charge via Stripe checkout + webhook on original merchant
  process.env.QCW_DEMO = "0";
  try {
    await custA.client.fetch(`/charges/${chargeId}/checkout`, {
      quote_revision: Number(authPay.body.quote_revision),
    });
    const sess = [...mockSessions.values()].find((s) => s.metadata?.charge_item_id === chargeId)!;
    assert(sess);
    sess.status = "complete";
    sess.payment_status = "paid";
    await sendSignedWebhook("/webhooks/stripe/stripe-w44-a", makeCheckoutCompletedEvent(sess, ACCT_W44), WHSEC_W44);
  } finally {
    process.env.QCW_DEMO = "1";
  }

  // Now settled -> status is `approved`, still NOT `applied` until `/apply` binds tasks
  const settledDetail = await supportClient.fetch(`/staff/instructions/${propId}`);
  assert.equal(settledDetail.body.instruction.status, "approved");
  assert.equal(settledDetail.body.instruction.applied_at, null);
  // Payment approval is not the same as binding. Do not let start race
  // against the approved, named task and permanently lose the paid check.
  await assertClaimState(fx.taskAId, false);
  await assertClaimState(fx.taskBId, true);
  const blockedStart = await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskAId}/start`, {revision:1}, "POST", 409);
  assert.equal(blockedStart.body.error.code, "TASK_UNAVAILABLE");

  // Apply to Line A tasks -> records obligation_id, paid_payment_id & adds module `lining_zipper_deep_check`
  const appliedPaid = await whAdminAClient.fetch(`/staff/instructions/${propId}/apply`, {
    expected_instruction_revision: Number(settledDetail.body.instruction.revision),
    task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 1 }],
  });
  assert.equal(appliedPaid.body.status, "applied");
  assert.equal(appliedPaid.body.obligation_id, chargeId);
  assert.ok(appliedPaid.body.task_bindings[0].paid_payment_id);

  const taskARow = (
    await pool.query<{ compiled_modules: string[]; instruction_generation: number }>(
      `SELECT compiled_modules, instruction_generation FROM inspection_tasks WHERE id = $1`,
      [fx.taskAId],
    )
  ).rows[0]!;
  assert(taskARow.compiled_modules.includes("lining_zipper_deep_check"));
  assert.equal(taskARow.instruction_generation, 1);

  const taskBRow = (
    await pool.query<{ compiled_modules: string[]; revision: number }>(
      `SELECT compiled_modules, revision FROM inspection_tasks WHERE id = $1`,
      [fx.taskBId],
    )
  ).rows[0]!;
  assert.equal(taskBRow.revision, 1);
  assert(!taskBRow.compiled_modules.includes("lining_zipper_deep_check"));

  // A paid module must be executable, not just an extra name in compiled_modules.
  const schedule = settledDetail.body.instruction.proposed_scope_delta.schedule;
  assert.equal(schedule.target_count, 1);
  const deadlines = (await pool.query(
    `SELECT t.batch_sla_due_at AS task_due, b.batch_sla_due_at AS batch_due, o.sla_due_at AS order_due,
            other.batch_sla_due_at AS unaffected_due
     FROM inspection_tasks t JOIN compiled_task_batches b ON b.id = t.compiled_batch_id
     JOIN orders o ON o.id = b.order_id JOIN inspection_tasks other ON other.id = $2 WHERE t.id = $1`,
    [fx.taskAId, fx.taskBId],
  )).rows[0];
  assert.equal(deadlines.task_due.toISOString(), schedule.proposed_due_at);
  assert.equal(deadlines.batch_due.toISOString(), schedule.proposed_due_at);
  assert.equal(deadlines.order_due.toISOString(), schedule.proposed_due_at);
  assert.equal(deadlines.unaffected_due.toISOString(), schedule.current_due_at);

  const path = `/staff/inspection-tasks/${fx.taskAId}`;
  await assertClaimState(fx.taskAId, true);
  const taskView = (await inspectorAClient.fetch(path)).body;
  const otherView = (await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskBId}`)).body;
  const procedure = taskView.content.checks.find((c: any) => c.key.endsWith("_lining_zipper_deep_check"));
  assert(procedure?.required && procedure.evidence);
  assert.equal(procedure.method, "Check that the lining clears the zipper.");
  assert.equal(procedure.method_zh, "检查内衬是否卡住拉链。");
  assert(!otherView.content.checks.some((c: any) => c.key === procedure.key));
  const missing = async () => (await inspectorAClient.fetch(path + "/completeness")).body.missing;
  assert((await missing()).some((entry: any) => entry.kind === "instruction_ack"));
  assert((await missing()).some((entry: any) => entry.code === procedure.key));
  const started = (await inspectorAClient.fetch(path + "/start", { revision: taskView.revision })).body;
  await inspectorAClient.fetch(path + "/instructions/" + appliedPaid.body.task_bindings[0].id + "/acknowledge", {
    expected_task_revision: started.revision,
  });
  const detail = (await inspectorAClient.fetch(path)).body;
  const result = {
    item_key: procedure.key, component: detail.components[0].id, attempt: 1, is_final: true,
    status: "RECORDED", method: procedure.method, typed_value: "The lining stayed clear of the teeth.",
  };
  await inspectorAClient.fetch(path + "/results", {
    revision: detail.revision, results: [{...result, typed_value: " "}],
  }, "PUT", 422);
  const noPhoto = (await inspectorAClient.fetch(path + "/results", {
    revision: detail.revision, results: [result],
  }, "PUT")).body;
  assert((await missing()).some((entry: any) => entry.code === procedure.key && entry.kind === "photo"));
  assert.equal((await inspectorAClient.fetch(path + "/submit", { revision: noPhoto.revision }, "POST", 409))
    .body.error.code, "INSPECTION_INCOMPLETE");

  const freezePath="/staff/reports/business/freeze";
  const scope={order_line_id:fx.lineAId,report_kind:"product_inspection"};
  const premature=await inspectorAClient.fetch(freezePath,scope,"POST",422);
  assert.equal(premature.body.error.code,"REPORT_FACTS_INCOMPLETE");
  const results = [];
  for (const member of detail.components) {
    for (const check of detail.content.checks.filter((c: any) => c.required)) {
      if (check.component && check.component !== member.id) continue;
      results.push({
        item_key: check.key, component: member.id, attempt: 1, status: "RECORDED", method: check.method, is_final: true,
        typed_value: check.key === procedure.key ? result.typed_value : check.type === "number" ? 12 : check.type === "boolean" ? false : "Observed",
        ...(check.unit ? { unit: check.unit } : {}),
        ...(check.evidence ? { evidence_ids: [await inspectorAClient.shot(check.key===procedure.key ? "#186048" : undefined)] } : {}),
      });
    }
  }
  const saved = (await inspectorAClient.fetch(path + "/results", { revision: noPhoto.revision, results }, "PUT")).body;
  assert.deepEqual(await missing(), []);
  await inspectorAClient.fetch(path + "/submit", { revision: saved.revision });
  assert.equal((await inspectorAClient.fetch(path)).body.state, "SUBMITTED");
  assert.equal((await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskBId}`)).body.revision, 1);

  // Late decline/payment guard: declined staff proposal can never become approved or applied
  const declProp = await whAdminAClient.fetch(
    `/staff/orders/${fx.orderId}/instructions/propose`,
    {
      category: "paid_scope_change",
      target_scope_type: "order_line",
      order_line_id: fx.lineBId,
      fee_delta_cents: 1800,
      original_text_en: "Optional waterproof coating check (+$18.00 USD).",
      staff_note_zh: "可选防水涂层检测补充报价 +$18.00 USD。",
    },
    "POST",
    201,
  );
  await custA.client.fetch(`/me/instructions/${declProp.body.id}/authorize`, {
    decision: "decline",
    expected_version: Number(declProp.body.version),
    exit_action: "keep_original_scope",
  });
  await whAdminAClient.fetch(
    `/staff/instructions/${declProp.body.id}/apply`,
    { expected_instruction_revision: 2 },
    "POST",
    409,
  );

  // Continue on the paid, acknowledged and submitted item above, not fabricated facts.
  // Use the ordinary test-only private_files path. W54 exercises the external adapter on loopback.
  const templates=(await createStaff("template_admin","w44-tpl",[whAId])).client;
  const seeded=await templates.fetch("/staff/admin/report-templates/seed",{},"POST",201);
  for (const t of seeded.body.templates) {
    const url="/staff/admin/report-templates/versions/"+t.version_id;
    await templates.fetch(url+"/submit",{});
    await reviewerClient.fetch(url+"/publish",{});
  }
  const frozen=(await inspectorAClient.fetch(freezePath,scope,"POST",201)).body;
  const facts=frozen.fact_version.facts;
  const observations=facts.visual_observations.filter((o:any)=>o.instruction);
  const submitted=results.filter(r=>r.item_key===procedure.key);
  assert.equal(observations.length,submitted.length);
  assert.equal(facts.tasks.length,1);
  assert.equal(facts.tasks[0].id,fx.taskAId);
  for (const observed of observations) {
    const input=submitted.find(r=>r.component===observed.component)!;
    const final=facts.inspection_results.find((r:any)=>r.id===observed.result_id);
    assert.equal(observed.item_code,fx.itemACode);
    assert.equal(observed.instruction.binding_id,appliedPaid.body.task_bindings[0].id);
    assert.equal(observed.instruction.approved_version,appliedPaid.body.task_bindings[0].approved_version);
    assert(observed.instruction.acknowledged_at);
    assert.equal(observed.instruction.attempt,final.attempt);
    assert.equal(final.task_id,fx.taskAId);
    assert.equal(final.typed_value,result.typed_value);
    assert.equal(final.tolerance,null);
    assert.equal(final.point_label_en,"Hidden zipper and lining");
    assert.equal(final.point_label_zh,"暗袋拉链及内衬");
    assert.deepEqual(observed.photos.map((p:any)=>p.evidence_id),input.evidence_ids);
    const [photo]=observed.photos;
    const original=(await pool.query(
      `select encode(sha256(f.data),'hex') digest from media_assets m join private_files f on f.key=m.object_key
        where m.id=$1 and m.result_id=$2 and m.item_id=$3 and m.task_id=$4 and m.component=$5 and m.point_code=$6`,
      [photo.evidence_id,final.id,observed.instruction.item_id,fx.taskAId,final.component,procedure.key])).rows[0];
    assert.equal(photo.original_sha256,original.digest);
  }
  const base="/staff/reports/business/"+frozen.business_report.id;
  const qa=(await reviewerClient.fetch(base+"/qa-workbench")).body;
  assert.equal(qa.current_fact.id,frozen.fact_version.id);
  assert.equal(frozen.variants.length,4);
  const translations=qa.translation_sources.filter((r:any)=>r.text_en && !r.text_zh).map((r:any)=>{
    const text:Record<string,string>={
      [result.typed_value]:"内衬未卡入拉链齿。",Observed:"已观察记录",
      "Not applicable for item attributes":"不适用于该实物属性",
    };
    assert(text[r.text_en],"An additional source translation must be reviewed: "+r.field);
    return {source_key:r.source_key,source_text:r.text_en,translated_text:text[r.text_en],source_kind:"human"};
  });
  const reviewed=new Map<string,Buffer>();
  const {executeReportRenderJobIsolated}=await import("../packages/core/report-renderer");
  for(const variant of frozen.variants) {
    const zh=variant.locale==="zh-CN";
    const route="/staff/reports/variants/"+variant.id;
    if (zh) {
      assert.equal(variant.render_status,"pending_translation");
      await inspectorAClient.fetch(route+"/render-jobs",{},"POST",422);
      await inspectorAClient.fetch(route+"/translations",{translations});
    }
    const job=(await inspectorAClient.fetch(route+"/render-jobs",{},"POST",201)).body.job;
    const executed=await executeReportRenderJobIsolated(job.id,{workerId:"test:w44-report"});
    assert.equal(executed.status,"succeeded",JSON.stringify(executed.job?.error_code));
    const candidate=await inspectCandidate(reviewerClient,variant.id);
    const {buffer}=await reviewerClient.fetchRaw("/staff/reports/render-artifacts/"+candidate.render_artifact_id+"/download");
    const text=variant.artifact_kind==="pdf" ? await extractPdfText(buffer) : buffer.toString("utf8");
    const compact=text.replace(/\s+/g,"");
    for(const field of [fx.itemACode!,observations[0].instruction.instruction_no,
      zh?"已确认的追加检查":"Approved additional checks",zh?"暗袋拉链及内衬":"Hidden zipper and lining",
      zh?procedure.method_zh:procedure.method,zh?"内衬未卡入拉链齿。":result.typed_value,
      observations[0].photos[0].original_sha256]) assert(compact.includes(field.replace(/\s+/g,"")),field);
    assert(!text.includes("ins_") && !text.includes(fx.itemBCode!));
    assert(facts.inspection_results.some((r:any)=>r.item_key==="body_length_cm" &&
      r.status==="NOT_APPLICABLE" && r.typed_value===null));
    for (const copy of zh
      ? ["前衣长（肩顶至下摆）","不适用","留存原件 SHA-256","已移除元数据的 JPEG 副本"]
      : ["Front body length (HPS)","Not applicable","Original SHA-256","JPEG copy without metadata"]) {
      assert(compact.includes(copy.replace(/\s+/g,"")),copy);
    }
    assert.doesNotMatch(compact,/body_length_cm|shoulder_width_cm|waist_flat_cm|NOT_APPLICABLE/);
    await reviewerClient.fetch(route+"/qa-review",{...candidate,decision:"approve"});
    reviewed.set(variant.id,buffer);
  }
  const expected_candidates=[...reviewed].map(([variant_id,bytes])=>({
    variant_id,sha256:createHash("sha256").update(bytes).digest("hex"),
  }));
  const released=(await reviewerClient.fetch(base+"/publish-release",{
    expected_fact_version_id:qa.current_fact.id,expected_candidates,
  })).body.release;
  const proofs=[];
  assert.equal(released.published_variants_manifest.length,4);
  for(const entry of released.published_variants_manifest) {
    const bytes=reviewed.get(entry.variant_id)!;
    assert.equal(createHash("sha256").update(bytes).digest("hex"),entry.sha256);
    const file=`/me/business-reports/${frozen.business_report.id}/file?locale=${entry.locale}&format=${entry.artifact_kind==="pdf"?"pdf":"html"}`;
    const delivered=await custA.client.fetchRaw(file);
    assert(delivered.buffer.equals(bytes));
    const candidate=expected_candidates.find(c=>c.variant_id===entry.variant_id)!;
    assert(["en-US","zh-CN"].includes(entry.locale) && ["pdf","online_document"].includes(entry.artifact_kind));
    proofs.push({name:`w44-${entry.locale}.${entry.artifact_kind==="pdf"?"pdf":"html"}`,bytes,
      candidate_sha256:candidate.sha256,published_sha256:entry.sha256,
      downloaded_sha256:createHash("sha256").update(delivered.buffer).digest("hex")});
    await custB.client.fetch(file,undefined,"GET",404);
  }
  // The warehouse digest covers the retained file (verified above). The
  // customer gets full-resolution, metadata-free JPEG pixels, not a raw file.
  const swatch=await sharp({create:{width:100,height:80,channels:3,background:"#186048"}}).png().toBuffer();
  const display=await sharp(swatch).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer();
  const displaySha=createHash("sha256").update(display).digest("hex");
  for (const row of observations) for (const image of row.photos) {
    const evidence=`/me/report-facts/${frozen.fact_version.id}/evidence/${image.evidence_id}`;
    const opened=await custA.client.fetchRaw(evidence);
    assert.equal(opened.headers.get("content-type"),"image/jpeg");
    assert.equal(opened.headers.get("cache-control"),"private, no-store");
    assert.notEqual(displaySha,image.original_sha256);
    assert.equal(createHash("sha256").update(opened.buffer).digest("hex"),displaySha);
    assert.deepEqual(opened.buffer,display);
    const meta=await sharp(opened.buffer).metadata();
    assert.deepEqual([meta.width,meta.height,meta.exif,meta.xmp,meta.iptc],[100,80,undefined,undefined,undefined]);
    assert(!opened.buffer.includes("QCW-W44-TEST-METADATA"));
    const pixels=await sharp(opened.buffer).raw().toBuffer();
    assert(pixels.every((v,i)=>Math.abs(v-[24,96,72][i%3])<=2));
    await custB.client.fetch(evidence,undefined,"GET",404);
  }
  if (process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
    // Only these synthetic W44 bytes, in an empty operator-prepared local directory.
    const {realpathSync,readdirSync,writeFileSync}=await import("node:fs");
    const {resolve}=await import("node:path");
    const output=resolve(".next/qc-report-review");
    assert.equal(realpathSync(output),output);
    assert.deepEqual(readdirSync(output),[]);
    assert.equal(new Set(proofs.map(p=>p.name)).size,4);
    const manifest=proofs.map(({name,bytes,...digests})=>{
      writeFileSync(resolve(output,name),bytes,{flag:"wx",mode:0o600});
      return {name,...digests};
    });
    writeFileSync(resolve(output,"w44-manifest.json"),JSON.stringify(manifest,null,2)+"\n",{flag:"wx",mode:0o600});
  }
  assert.equal((await inspectorAClient.fetch(`/staff/inspection-tasks/${fx.taskBId}`)).body.revision,1);
});

test("T44-4: In-progress non-overwrite retest binding preserves results; published report enforces explicit post_publish_revision_queue without mutating published task/results/report", async () => {
  // 1. In-progress task with recorded result: applying spec_correction binds as retest_attempt_required & preserves existing results
  const fxInProg = await createCompiledOrderFixture({ label: "T44-4-InProg", taskAState: "IN_PROGRESS" });
  const resId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1, $2, 'CHEST', 'main', 1, 'RECORDED', '52.0'::jsonb, 'cm', 'measure', true, $3)`,
    [resId, fxInProg.taskAId, inspectorAId],
  );

  const subInProg = await custA.client.fetch(
    `/orders/${fxInProg.orderId}/inspection-instructions`,
    { body: "Tolerance tightened to 52.0cm ±0.2cm.", category: "spec_correction", target_scope_type: "order_line", order_line_id: fxInProg.lineAId },
    "POST",
    201,
  );
  await supportClient.fetch(
    `/staff/instructions/${subInProg.body.instruction_id}/translations`,
    { direction: "customer_to_staff", translated_text: "胸围公差收紧至 52.0cm ±0.2cm。", confirm_translation: true },
    "POST",
    201,
  );
  const assInProg = await supportClient.fetch(`/staff/instructions/${subInProg.body.instruction_id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "requires_new_retest",
    assessment_note_en: "Requires new retest attempt for CHEST 52.0cm ±0.2cm without overwriting prior result.",
  });
  const authInProg = await custA.client.fetch(`/me/instructions/${subInProg.body.instruction_id}/authorize`, {
    decision: "accept",
    expected_version: Number(assInProg.body.version),
    confirm_high_risk: true,
  });
  assert.equal(authInProg.body.status, "approved");

  const prevInProg = await whAdminAClient.fetch(`/staff/instructions/${subInProg.body.instruction_id}/apply-preview`);
  // Explicit in_place_task_update mode must reject IN_PROGRESS spec_correction requiring a retest attempt
  await whAdminAClient.fetch(
    `/staff/instructions/${subInProg.body.instruction_id}/apply`,
    {
      expected_instruction_revision: Number(prevInProg.body.instruction.revision),
      application_mode: "in_place_task_update",
      task_bindings: [{ task_id: fxInProg.taskAId!, expected_task_revision: 1 }],
    },
    "POST",
    409,
  );
  const bindInProg = await whAdminAClient.fetch(`/staff/instructions/${subInProg.body.instruction_id}/apply`, {
    expected_instruction_revision: Number(prevInProg.body.instruction.revision),
    task_bindings: [{ task_id: fxInProg.taskAId!, expected_task_revision: 1 }],
  });
  assert.equal(bindInProg.body.status, "applied");
  assert.equal(bindInProg.body.task_bindings[0].binding_mode, "retest_attempt_required");
  assert.equal(bindInProg.body.task_bindings[0].requires_retest_attempt, true);

  // Prior inspection_results attempt=1 row preserved verbatim
  const savedRes = (
    await pool.query<{ status: string; typed_value: number; is_final: boolean }>(
      `SELECT status, typed_value::float8 AS typed_value, is_final FROM inspection_results WHERE id = $1`,
      [resId],
    )
  ).rows[0]!;
  assert.equal(savedRes.status, "RECORDED");
  assert.equal(savedRes.typed_value, 52.0);
  assert.equal(savedRes.is_final, true);

  // 2. Published report guard: rejects `auto` / `in_place_task_update` (409 REPORT_ALREADY_PUBLISHED_USE_REVISION), accepts `post_publish_revision_queue` without overwriting task/report
  const fxPub = await createCompiledOrderFixture({ label: "T44-4-Pub", withPublishedReport: true });
  const subPub = await custA.client.fetch(
    `/orders/${fxPub.orderId}/inspection-instructions`,
    { body: "Correct garment fabric note post report publication.", category: "platform_correction", target_scope_type: "order_line", order_line_id: fxPub.lineAId },
    "POST",
    201,
  );
  await supportClient.fetch(
    `/staff/instructions/${subPub.body.instruction_id}/translations`,
    { direction: "customer_to_staff", translated_text: "报告发布后更正成衣面料说明。", confirm_translation: true },
    "POST",
    201,
  );
  const assPub = await supportClient.fetch(`/staff/instructions/${subPub.body.instruction_id}/assess`, {
    action: "send_for_customer_authorization",
    executable_assessment: "post_publish_revision_only",
    responsibility_party: "platform_error",
    fee_delta_cents: 0,
    assessment_note_en: "Proceed via controlled post-publish revision (§91.6).",
  });
  await custA.client.fetch(`/me/instructions/${subPub.body.instruction_id}/authorize`, {
    decision: "accept",
    expected_version: Number(assPub.body.version),
    confirm_high_risk: true,
    confirm_post_publish_revision: true,
  });

  // Auto / in-place blocked with 409 REPORT_ALREADY_PUBLISHED_USE_REVISION
  const prevPub = await whAdminAClient.fetch(`/staff/instructions/${subPub.body.instruction_id}/apply-preview`);
  const blockedAuto = await whAdminAClient.fetch(
    `/staff/instructions/${subPub.body.instruction_id}/apply`,
    { expected_instruction_revision: Number(prevPub.body.instruction.revision), application_mode: "auto" },
    "POST",
    409,
  );
  assert.equal(blockedAuto.body.error.code, "REPORT_ALREADY_PUBLISHED_USE_REVISION");

  // Explicit post_publish_revision_queue binds without changing QA_APPROVED task revision/state or report_versions
  const pubBind = await whAdminAClient.fetch(`/staff/instructions/${subPub.body.instruction_id}/apply`, {
    expected_instruction_revision: Number(prevPub.body.instruction.revision),
    application_mode: "post_publish_revision_queue",
    task_bindings: [{ task_id: fxPub.taskAId!, expected_task_revision: 1 }],
  });
  assert.equal(pubBind.body.status, "applied");
  assert.ok(pubBind.body.published_report_version_id);
  assert.equal(pubBind.body.task_bindings[0].binding_mode, "post_publish_revision_pending");
  assert.equal(pubBind.body.task_bindings[0].task_revision_before, 1);
  assert.equal(pubBind.body.task_bindings[0].task_revision_after, 1);

  const taskAfterPub = (
    await pool.query<{ state: string; revision: number }>(`SELECT state, revision FROM inspection_tasks WHERE id = $1`, [
      fxPub.taskAId,
    ])
  ).rows[0]!;
  assert.equal(taskAfterPub.state, "QA_APPROVED");
  assert.equal(taskAfterPub.revision, 1);
});

test("T44-5: Customer PAGE-C05 sanitization, cross-customer isolation, staffOrderDetail parity, i18n keys & adminTabs invariant", async () => {
  const fx = await createCompiledOrderFixture({ label: "T44-5" });
  const sub = await custA.client.fetch(
    `/orders/${fx.orderId}/inspection-instructions`,
    { body: "Record sleeve fold width accurately.", category: "general_note", target_scope_type: "order_line", order_line_id: fx.lineAId },
    "POST",
    201,
  );
  const app = await supportClient.fetch(`/staff/instructions/${sub.body.instruction_id}/assess`, {
    action: "approve_now",
    executable_assessment: "executable_as_is",
    assessment_note_en: "Approved note for customer read parity",
  });
  await whAdminAClient.fetch(`/staff/instructions/${sub.body.instruction_id}/apply`, {
    expected_instruction_revision: app.body.revision,
    task_bindings: [{ task_id: fx.taskAId!, expected_task_revision: 1 }],
  });

  // Customer A list & detail expose task_bindings WITHOUT internal staff PII
  const custList = await custA.client.fetch(`/orders/${fx.orderId}/inspection-instructions`);
  assert.equal(custList.body.instructions.length, 1);
  assert.equal(custList.body.instructions[0].task_bindings.length, 1);
  assert.equal(custList.body.instructions[0].task_bindings[0].applied_by, undefined);
  assert.equal(custList.body.instructions[0].task_bindings[0].applied_by_name, undefined);

  const custDetail = await custA.client.fetch(`/me/instructions/${sub.body.instruction_id}`);
  assert.equal(custDetail.body.task_bindings.length, 1);
  assert.equal(custDetail.body.task_bindings[0].applied_by, undefined);

  // Cross-customer B denied cleanly (404)
  await custB.client.fetch(`/me/instructions/${sub.body.instruction_id}`, undefined, "GET", 404);
  await custB.client.fetch(`/orders/${fx.orderId}/inspection-instructions`, undefined, "GET", 404);

  // Staff order detail includes instructions summary with accurate binding_count
  const staffOrder = await supportClient.fetch(`/staff/orders/by-number/${fx.publicNo}`);
  assert.equal(staffOrder.body.instructions.length, 1);
  assert.equal(staffOrder.body.instructions[0].status, "applied");
  assert.equal(staffOrder.body.instructions[0].binding_count, 1);

  // Wave 44 i18n error localization parity
  for (const codeKey of [
    "INSTRUCTION_ALREADY_APPLIED",
    "INSTRUCTION_NOT_APPLICABLE",
    "INSTRUCTION_PAYMENT_REQUIRED",
    "TASK_VERSION_CONFLICT",
    "TASK_OUT_OF_INSTRUCTION_SCOPE",
    "NO_TARGET_TASKS_COMPILED",
    "ORDER_NOT_ACTIONABLE",
  ]) {
    const en = localizeErrorCode(codeKey, "en-US");
    const zh = localizeErrorCode(codeKey, "zh-CN");
    assert(en && !en.includes("error."), `Missing en-US localization for ${codeKey}`);
    assert(zh && !zh.includes("error."), `Missing zh-CN localization for ${codeKey}`);
    assert.notEqual(en, zh);
  }

  // Preserve adminTabs exact tab lists
  assert.deepEqual(
    staffTabs("admin", ["finance"]).map(([path]) => path),
    ["/admin", "/admin/finance"],
  );
  assert.deepEqual(
    staffTabs("admin", ["support"]).map(([path]) => path),
    ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"],
  );
  assert.deepEqual(
    staffTabs("admin", ["template_admin"]).map(([path]) => path),
    ["/admin", "/admin/settings", "/admin/translations"],
  );
});

test("UX-C04: targeted requests fail closed; the item, warehouse read and application preview agree", async () => {
  const fx = await createCompiledOrderFixture({ label:"UX-C04" });
  const path = `/orders/${fx.orderId}/inspection-instructions`;
  const note = { body:"Check the print on this sample only." };
  for (const scope of ["service_group", "expected_item", "order_line", "comparison_group", "module"]) {
    await custA.client.fetch(path, {...note, target_scope_type:scope}, "POST", 422);
  }
  for (const invalid of [
    {target_scope_type:"order", order_line_id:fx.lineAId},
    {target_scope_type:"order_line", order_line_id:fx.lineBId, target_sku_ref:"SKU-ALPHA"},
    {target_scope_type:"comparison_group", order_line_id:fx.lineAId},
    {target_scope_type:"expected_item", order_line_id:fx.lineBId, expected_item_id:fx.expAId},
    {target_scope_type:"module", order_line_id:fx.lineAId, target_module_code:" "},
  ]) await custA.client.fetch(path, {...note,...invalid}, "POST", 422);
  assert.equal((await custA.client.fetch(path)).body.instructions.length,0);

  const itemRequest = {...note, target_scope_type:"expected_item", expected_item_id:fx.expAId};
  await custB.client.fetch(path,itemRequest,"POST",404);
  const sent = await custA.client.fetch(path,itemRequest,"POST",201);
  const instructionId = sent.body.instruction_id;
  const route = `/staff/instructions/${instructionId}`;
  const assess = await supportClient.fetch(route+"/assess", {
    action:"approve_now",executable_assessment:"executable_as_is",assessment_note_en:"Check the selected item.",
  });
  const task = async (id: string|null) => (await inspectorAClient.fetch(`/staff/inspection-tasks/${id}`)).body;
  assert.deepEqual((await task(fx.taskAId)).pending_approved_instructions.map((r:any)=>r.id),[instructionId]);
  assert.deepEqual((await task(fx.taskBId)).pending_approved_instructions,[]);
  const preview = await whAdminAClient.fetch(route+"/apply-preview");
  assert.deepEqual(preview.body.target_tasks.map((r:any)=>r.task_id),[fx.taskAId]);
  await whAdminAClient.fetch(route+"/apply", {expected_instruction_revision:assess.body.revision});
  assert.deepEqual((await task(fx.taskAId)).applied_instructions.map((r:any)=>r.instruction_id),[instructionId]);
  assert.deepEqual((await task(fx.taskBId)).applied_instructions,[]);
});

test("UX-C04: a customer assessment binds only the approved item, schedule, responsibility and executable measurement", async () => {
  const fx = await createCompiledOrderFixture({ label: "C04-assessment" });
  const path = `/orders/${fx.orderId}/inspection-instructions`;
  const scope = {target_scope_type:"expected_item", order_line_id:fx.lineAId, expected_item_id:fx.expAId};
  const submitted = (await custA.client.fetch(path, {
    ...scope, category:"general_note", body:"Measure the interior pocket opening.", source_locale:"en-US",
  }, "POST", 201)).body;
  const id = submitted.instruction_id;
  const assessPath = "/staff/instructions/" + id + "/assess";
  const propose = {
    action:"send_for_customer_authorization", executable_assessment:"executable_as_is",
    assessment_note_en:"Record the pocket opening without charging the customer.",
    assessment_note_zh:"记录袋口宽度，不向客户收费。",
  };
  const check = {
    label_en:"Pocket opening", label_zh:"袋口宽度",
    method_en:"Lay flat and measure the inside opening.", method_zh:"平铺后测量袋口内宽。",
    result_type:"measurement", unit:"mm", requires_photo:false,
  };
  const delta = {
    add_modules:["pocket_width"], fulfillment_checks:[{module_code:"pocket_width",check}],
  };
  const assessment = {
    ...propose, proposed_scope_delta:delta, responsibility_party:"platform_error",
    category:"platform_correction", sla_impact_business_days:2,
  };
  await supportClient.fetch("/staff/instructions/" + id + "/translations", {
    direction:"customer_to_staff", translated_text:"请测量内袋袋口宽度。", confirm_translation:true,
  }, "POST", 201);
  for (const invalid of [
    {add_modules:["pocket_width"]},
    {...delta, add_modules:["other_width"]},
    {add_modules:["M02"], fulfillment_checks:[{module_code:"M02",check}]},
    {add_modules:["pocket_width","pocket_width"], fulfillment_checks:[...delta.fulfillment_checks,...delta.fulfillment_checks]},
    {...delta, remove_modules:["base_inspection"]},
  ]) {
    assert.equal((await supportClient.fetch(assessPath, {...assessment, proposed_scope_delta:invalid}, "POST", 422)).body.error.code,
      "INVALID_REQUEST");
  }
  await supportClient.fetch(assessPath, {...propose, action:"approve_now", sla_impact_business_days:1}, "POST", 409);
  await supportClient.fetch(assessPath, {...assessment, action:"approve_now"}, "POST", 409);
  await supportClient.fetch(assessPath, {...assessment, executable_assessment:"not_executable_out_of_capability"}, "POST", 409);
  await supportClient.fetch(assessPath, {...assessment, fee_delta_cents:500, responsibility_party:"customer_requested"}, "POST", 422);
  await supportClient.fetch(assessPath, {...assessment, retest_required:true}, "POST", 409);
  const proposal = (await supportClient.fetch(assessPath, assessment)).body;
  const customer = (await custA.client.fetch(path)).body.instructions.find((i:any) => i.id === id);
  assert.equal(customer.status, "awaiting_acceptance");
  assert.equal(customer.responsibility_party, "platform_error");
  assert.equal(customer.sla_impact_business_days, 2);
  assert.equal(customer.fee_delta_cents, 0);
  assert.deepEqual(customer.proposed_scope_delta.fulfillment_checks, delta.fulfillment_checks);
  assert.equal(customer.proposed_scope_delta.schedule.target_count, 1);
  const authorizePath = "/me/instructions/" + id + "/authorize";
  const accept = {decision:"accept", expected_version:proposal.version};
  assert.equal((await custA.client.fetch(authorizePath, accept, "POST", 422)).body.error.code,
    "HIGH_RISK_CONFIRMATION_REQUIRED");
  const auth = (await custA.client.fetch(authorizePath, {...accept, confirm_high_risk:true})).body;
  assert.equal(auth.status, "approved");
  const approved = (await custA.client.fetch(path)).body.instructions.find((i:any) => i.id === id);
  assert.deepEqual(approved.customer_acknowledgements.proposed_scope_delta, customer.proposed_scope_delta);
  assert.equal(approved.customer_acknowledgements.responsibility_party, "platform_error");
  assert.equal(approved.supplemental_charge_item_id, null);
  const taskPath = "/staff/inspection-tasks/" + fx.taskAId;
  const before = (await inspectorAClient.fetch(taskPath)).body;
  await inspectorAClient.fetch(taskPath+"/start", {revision:before.revision}, "POST", 409);
  assert(!before.content.checks.some((c:any) => c.key.endsWith("_pocket_width")));
  const peer = (await whAdminAClient.fetch(`/staff/orders/${fx.orderId}/instructions/propose`, {
    ...scope, category:"platform_correction", fee_delta_cents:0, sla_impact_business_days:1,
    original_text_en:"An alternative schedule.", staff_note_zh:"备选排期。",
  }, "POST", 201)).body;
  const applyPath = "/staff/instructions/" + id + "/apply";
  const payload = {
    expected_instruction_revision:approved.revision, expected_version:approved.version,
    task_bindings:[{task_id:fx.taskAId, expected_task_revision:before.revision}],
  };
  await whAdminAClient.fetch(applyPath, {...payload, application_mode:"retest_attempt_required"}, "POST", 409);
  const applied = (await whAdminAClient.fetch(applyPath, payload)).body;
  assert.equal(applied.task_bindings.length, 1);
  assert.equal(applied.task_bindings[0].task_id, fx.taskAId);
  assert.equal((await custA.client.fetch("/me/instructions/" + peer.id + "/authorize", {
    decision:"accept", expected_version:peer.version, confirm_high_risk:true,
  }, "POST", 409)).body.error.code, "INSTRUCTION_VERSION_STALE");
  const after = (await inspectorAClient.fetch(taskPath)).body;
  const measured = after.content.checks.find((c:any) => c.key.endsWith("_pocket_width"));
  assert.equal(measured.type, "number");
  assert.equal(measured.unit, "mm");
  assert.equal(measured.method, check.method_en);
  const started = (await inspectorAClient.fetch(taskPath+"/start", {revision:after.revision})).body;
  const result = {
    item_key:measured.key, component:after.components[0].id, method:measured.method, attempt:1,
    status:"RECORDED", typed_value:123, is_final:true, unit:"mm",
  };
  await inspectorAClient.fetch(taskPath+"/results", {revision:started.revision, results:[{...result,unit:"cm"}]}, "PUT", 422);
  await inspectorAClient.fetch(taskPath+"/results", {revision:started.revision, results:[result]}, "PUT");
  const unrelated = (await inspectorAClient.fetch("/staff/inspection-tasks/"+fx.taskBId)).body;
  assert(!unrelated.content.checks.some((c:any) => c.key===measured.key));
  assert.equal(unrelated.revision, 1);
});

test("UX-C04: only an explicitly scoped executable charge can release a disjoint SKU; older and order-wide payment holds remain", async () => {
  const fx = await createCompiledOrderFixture({label:"C04 payment scope"});
  const pathA = "/staff/inspection-tasks/"+fx.taskAId;
  const pathB = "/staff/inspection-tasks/"+fx.taskBId;
  const scoped = {target_scope_type:"expected_item", order_line_id:fx.lineAId, expected_item_id:fx.expAId};
  const delta = {
    add_modules:["supplement_seam"],
    fulfillment_checks:[{module_code:"supplement_seam",check:{
      label_en:"Seam", label_zh:"接缝", method_en:"Inspect the seam.", method_zh:"检查接缝。",
      result_type:"observation", requires_photo:false,
    }}],
  };
  async function quote(fields:Record<string, unknown>) {
    const offer = (await whAdminAClient.fetch(`/staff/orders/${fx.orderId}/instructions/propose`, {
      category:"paid_scope_change", fee_delta_cents:1200,
      original_text_en:"Review of seam.", staff_note_zh:"检查接缝。", ...fields,
    }, "POST", 201)).body;
    const auth = (await custA.client.fetch("/me/instructions/"+offer.id+"/authorize", {
      expected_version:offer.version, decision:"accept", confirm_high_risk:true,
    })).body;
    assert.equal(auth.status,"awaiting_payment");
    return offer.id;
  }
  // Overlapping typed offers now conflict at acceptance. Exercise the
  // whole-order hold first and then the scoped hold with a legacy co-hold.
  const whole = await quote({target_scope_type:"order",proposed_scope_delta:delta});
  const deny = async (path:string) => assert.equal(
    (await inspectorAClient.fetch(path+"/start", {revision:1}, "POST", 409)).body.error.code, "TASK_UNAVAILABLE");
  await assertClaimState(fx.taskAId, false);
  await assertClaimState(fx.taskBId, false);
  await deny(pathA);
  await deny(pathB);
  await custA.client.fetch("/me/instructions/"+whole+"/cancel", {});
  const exact = await quote({...scoped,proposed_scope_delta:delta});
  const legacy = await quote(scoped);
  await assertClaimState(fx.taskBId, false);
  await deny(pathB);
  await custA.client.fetch("/me/instructions/"+legacy+"/cancel", {});
  await assertClaimState(fx.taskAId, false);
  await assertClaimState(fx.taskBId, true);
  await deny(pathA);
  await inspectorAClient.fetch(pathB+"/start", {revision:1});
  await assertClaimState(fx.taskBId, false, true);
  assert.equal((await inspectorAClient.fetch(pathB)).body.state, "IN_PROGRESS");
  assert.equal((await inspectorAClient.fetch(pathA)).body.state, "READY");
  await deny(pathA);
  await custA.client.fetch("/me/instructions/"+exact+"/cancel", {});
  await assertClaimState(fx.taskAId, true);
  await inspectorAClient.fetch(pathA+"/start", {revision:1});
});

test("UX-C04: approved deadline-only change holds its item until applied, without blocking another SKU", async () => {
  const fx = await createCompiledOrderFixture({label:"C04 deadline only"});
  const pathA = "/staff/inspection-tasks/" + fx.taskAId;
  const pathB = "/staff/inspection-tasks/" + fx.taskBId;
  const proposal = (await whAdminAClient.fetch(`/staff/orders/${fx.orderId}/instructions/propose`, {
    category:"platform_correction", target_scope_type:"expected_item",
    order_line_id:fx.lineAId, expected_item_id:fx.expAId,
    fee_delta_cents:0, sla_impact_business_days:1,
    original_text_en:"Adjust the deadline by 1 business day.", staff_note_zh:"将交期调整 1 个工作日。",
  }, "POST", 201)).body;
  const auth = (await custA.client.fetch("/me/instructions/" + proposal.id + "/authorize", {
    decision:"accept", expected_version:proposal.version, confirm_high_risk:true,
  })).body;
  assert.equal(auth.status, "approved");
  const staffPath = "/staff/instructions/" + proposal.id;
  const approved = (await supportClient.fetch(staffPath)).body.instruction;
  assert.equal(approved.applied_at, null);
  assert.equal(approved.supplemental_charge_item_id, null);
  assert.deepEqual(Object.keys(approved.proposed_scope_delta), ["schedule"]);
  const schedule = approved.proposed_scope_delta.schedule;
  assert.equal(schedule.business_days, 1);
  assert.equal(schedule.target_count, 1);
  assert(Date.parse(schedule.proposed_due_at) > Date.parse(schedule.current_due_at));
  const before = (await inspectorAClient.fetch(pathA)).body;
  await assertClaimState(fx.taskAId, false);
  await assertClaimState(fx.taskBId, true);
  assert.equal((await inspectorAClient.fetch(pathA + "/start", {revision:before.revision}, "POST", 409))
    .body.error.code, "TASK_UNAVAILABLE");
  await inspectorAClient.fetch(pathB + "/start", {revision:1});
  const preview = (await whAdminAClient.fetch(staffPath + "/apply-preview")).body;
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.target_tasks.map((t:any) => t.task_id), [fx.taskAId]);
  const applied = (await whAdminAClient.fetch(staffPath + "/apply", {
    expected_instruction_revision:approved.revision, expected_version:approved.version,
    task_bindings:[{task_id:fx.taskAId, expected_task_revision:before.revision}],
  })).body;
  assert.equal(applied.status, "applied");
  const after = (await inspectorAClient.fetch(pathA)).body;
  assert.deepEqual(after.content.checks, before.content.checks);
  const times = (await pool.query(
    `SELECT a.batch_sla_due_at AS target, b.batch_sla_due_at AS other
     FROM inspection_tasks a, inspection_tasks b WHERE a.id=$1 AND b.id=$2`,
    [fx.taskAId, fx.taskBId],
  )).rows[0];
  assert.equal(times.target.toISOString(), schedule.proposed_due_at);
  assert.equal(times.other.toISOString(), schedule.current_due_at);
  await assertClaimState(fx.taskAId, true);
  await assertClaimState(fx.taskBId, false, true);
  await inspectorAClient.fetch(pathA + "/start", {revision:after.revision});
  assert.equal((await inspectorAClient.fetch(pathA)).body.state, "IN_PROGRESS");
});

test("UX-C04: concurrent schedule acceptances serialize before approval; the losing version requires a fresh assessment", async () => {
  const fx = await createCompiledOrderFixture({label:"C04 schedule race"});
  const offer = async (line:string, item:string, days:number) => (await whAdminAClient.fetch(
    "/staff/orders/"+fx.orderId+"/instructions/propose", {
      category:"platform_correction", target_scope_type:"expected_item", order_line_id:line, expected_item_id:item,
      fee_delta_cents:0, sla_impact_business_days:days,
      original_text_en:"Adjust the schedule.", staff_note_zh:"调整排期。",
    }, "POST", 201)).body;
  const proposals = [await offer(fx.lineAId,fx.expAId,1),await offer(fx.lineBId,fx.expBId,2)];
  const results = await Promise.all(proposals.map(row=>custA.client.authorize(row)));
  assert.deepEqual(results.map(r=>r.status).sort(), [200,409]);
  const winner = results.findIndex(r=>r.status===200);
  const loser = 1-winner;
  assert.equal(results[winner].body.status, "approved");
  assert.equal(results[loser].body.error.code, "INSTRUCTION_VERSION_STALE");
  const staff = (id:string) => "/staff/instructions/"+id;
  const detail = async (id:string) => (await supportClient.fetch(staff(id))).body.instruction;
  const held = await detail(proposals[loser].id);
  assert.equal(held.status, "awaiting_acceptance");
  assert.equal(held.authorized_at, null);
  assert.equal(held.supplemental_charge_item_id, null);
  const accepted = await detail(proposals[winner].id);
  assert.equal((await whAdminAClient.fetch(staff(accepted.id)+"/apply", {
    expected_instruction_revision:accepted.revision,
  })).body.status, "applied");
  const stale = await custA.client.authorize(proposals[loser]);
  assert.equal(stale.status,409);
  assert.equal(stale.body.error.code,"INSTRUCTION_VERSION_STALE");
  const replacement = (await supportClient.fetch(staff(held.id)+"/supersede",{
    expected_revision:held.revision, reason:"Recalculate the approved order deadline.",
  })).body;
  const fresh = (await supportClient.fetch(staff(replacement.successor_id)+"/assess", {
    action:"send_for_customer_authorization", executable_assessment:"executable_as_is",
    responsibility_party:"platform_error", sla_impact_business_days:held.sla_impact_business_days,
    assessment_note_en:"Revised schedule after the other change.", assessment_note_zh:"按已生效的变更重新排期。",
  })).body;
  const refreshed = await detail(replacement.successor_id);
  assert.equal(refreshed.proposed_scope_delta.schedule.current_due_at, accepted.proposed_scope_delta.schedule.proposed_due_at);
  const auth = await custA.client.authorize({id:refreshed.id, version:fresh.version});
  assert.equal(auth.status,200);
  assert.equal(auth.body.status,"approved");
  const second = await detail(refreshed.id);
  const applied = (await whAdminAClient.fetch(staff(second.id)+"/apply", {
    expected_instruction_revision:second.revision,
  })).body;
  assert.equal(applied.status, "applied");
  assert.equal(applied.task_bindings[0].task_id, [fx.taskAId,fx.taskBId][loser]);
  assert.equal((await detail(held.id)).status, "superseded");
  assert.equal((await detail(accepted.id)).status, "applied");
});

test("UX-C04: two simultaneous requests for the same task cannot produce two charges; disjoint check-only approvals remain independent", async () => {
  const fx = await createCompiledOrderFixture({label:"C04 charge race"});
  const offer = async (code:string, item:string, line:string, fee:number) => (await whAdminAClient.fetch(
    "/staff/orders/"+fx.orderId+"/instructions/propose", {
      category:fee?"paid_scope_change":"platform_correction", target_scope_type:"expected_item",
      expected_item_id:item, order_line_id:line, fee_delta_cents:fee,
      proposed_scope_delta:{add_modules:[code],fulfillment_checks:[{module_code:code,check:{
        label_en:"Stitching", label_zh:"缝线", method_en:"Inspect the stitching.",method_zh:"检查缝线。",
        result_type:"observation",requires_photo:false,
      }}]},
      original_text_en:"Inspect the stitching.", staff_note_zh:"检查缝线。",
    }, "POST", 201)).body;
  const paid = [await offer("zip_seam",fx.expAId,fx.lineAId,700),await offer("pocket_edge",fx.expAId,fx.lineAId,900)];
  const attempts = await Promise.all(paid.map(row=>custA.client.authorize(row)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const winner = attempts.findIndex(r=>r.status===200);
  assert.equal(attempts[winner].body.status,"awaiting_payment");
  assert.equal(attempts[1-winner].body.error.code,"INSTRUCTION_VERSION_STALE");
  const charges = (await pool.query(
    `SELECT c.instruction_id, c.id FROM charge_items c WHERE c.instruction_id=ANY($1::uuid[])`,
    [paid.map(row=>row.id)],
  )).rows;
  assert.deepEqual(charges,[{instruction_id:paid[winner].id,id:attempts[winner].body.charge_item_id}]);
  const orderHolds = (await pool.query(
    `SELECT object_key FROM order_blocks WHERE order_id=$1 AND reason='instruction_payment_pending' AND resolved_at IS NULL`,
    [fx.orderId],
  )).rows;
  assert.deepEqual(orderHolds,[{object_key:paid[winner].id}]);
  await custA.client.fetch("/me/instructions/"+paid[winner].id+"/cancel",{});
  const independent = [await offer("zipper_edge",fx.expAId,fx.lineAId,0),await offer("cuff_edge",fx.expBId,fx.lineBId,0)];
  const accepted = await Promise.all(independent.map(row=>custA.client.authorize(row)));
  assert.deepEqual(accepted.map(r=>[r.status,r.body.status]),[[200,"approved"],[200,"approved"]]);
  for(const [index,row] of independent.entries()) {
    const path = "/staff/instructions/"+row.id;
    const preview = (await whAdminAClient.fetch(path+"/apply-preview")).body;
    assert.deepEqual(preview.blockers,[]);
    const applied = (await whAdminAClient.fetch(path+"/apply", {
      expected_instruction_revision:preview.instruction.revision,
    })).body;
    assert.equal(applied.task_bindings.length,1);
    assert.equal(applied.task_bindings[0].task_id,[fx.taskAId,fx.taskBId][index]);
    assert.equal(applied.status,"applied");
  }
});

// The old contract has its own fixed overall date, not the maximum of
// whichever batch happens to arrive first. Calculate expectations using a
// separate calendar query, not the instruction planner or the live wall clock.
async function signedOrderDate44(source: string, days: number) {
  const {parseDateList}=await import("../packages/core/orders");
  const {rows:calendar}=await pool.query(`SELECT key,value FROM app_config
    WHERE key IN ('calendar.holidays','business_holidays','calendar.extra_workdays')`);
  const holidays:string[]=[], extra:string[]=[];
  for(const entry of calendar) {
    (entry.key==="calendar.extra_workdays"?extra:holidays).push(...parseDateList(entry.value));
  }
  const {rows:[day]}=await pool.query(`SELECT instant FROM (
      SELECT $1::timestamptz + n*interval '24 hours' AS instant FROM generate_series(1,366) AS seq(n)
    ) dates CROSS JOIN LATERAL (SELECT (instant AT TIME ZONE 'Asia/Shanghai')::date AS local_day) china
    WHERE local_day=ANY($2::date[]) OR (extract(isodow FROM local_day)<=5 AND NOT local_day=ANY($3::date[]))
    ORDER BY instant LIMIT 1 OFFSET $4`,[source,extra,holidays,days-1]);
  assert(day);
  return day.instant.toISOString() as string;
}

// The existing paid-order fixture supplies only the initial frozen terms.
// Every choice, receipt, sticker, assessment, authorization and binding is made via its own actor's route.
for (const sequence of ["apply-first","compile-first","check-only","legacy-fixed"] as const) {
  test(sequence==="legacy-fixed" ? "QCW-SLA-44: retain a pre-arrival fixed order promise after both batches compile" :
    "QCW-SLA-44: item A's signed change and independent batch B ("+sequence+")", async () => {
    const fixedDue=sequence==="legacy-fixed"
      ? await signedOrderDate44((await pool.query("SELECT statement_timestamp() AS issued")).rows[0]!.issued.toISOString(),10)
      : undefined;
    const fx = await createCompiledOrderFixture({withCompiledTasks:false,splitTerms:true,fixedOrderDue:fixedDue});
    const receiver = (await createStaff("receiver","w44-sla",[whAId])).client;
    const receiving = randomUUID();
    await pool.query(`INSERT INTO storage_locations (id,code,zone,capacity,active,warehouse_id)
      VALUES ($1,$2,'receiving',500,true,$3)`,[receiving,"W44R-"+receiving.slice(0,8),whAId]);
    const {rows:[address]} = await pool.query("SELECT id FROM warehouse_addresses WHERE active ORDER BY is_default DESC LIMIT 1");
    const {rows:[carrier]} = await pool.query("SELECT code FROM carriers WHERE enabled ORDER BY code LIMIT 1");
    const route = "/orders/"+fx.orderId;
    const {body:terms} = await custA.client.fetch(route+"/send-items");
    const {body:choice} = await custA.client.fetch(route+"/send-items/preferences",{
      batch_delivery_mode:"independent_first",allow_partial_batch_inspection:true,confirm_batch_choice:true,
      expected_batch_choice_revision:terms.preferences.batch_choice_revision,
    });
    assert.equal(choice.batch_choice,"independent_first");
    assert(choice.batch_choice_at);
    const receive = async (line:string, position:string, sku:string) => {
      const tracking_no="YT44"+randomUUID().replaceAll("-","").slice(0,14).toUpperCase();
      await custA.client.fetch("/me/parcels",{tracking_no,address_id:address.id,carrier_code:carrier.code,
        order_ids:[fx.orderId]},"POST",201);
      const form = new FormData();
      const png = await sharp({create:{width:16,height:16,channels:3,background:"#174890"}}).png().toBuffer();
      form.set("kind","intake_outer");
      form.set("photo",new File([new Uint8Array(png)],"outer.png",{type:"image/png"}));
      const {body:photo}=await receiver.fetch("/staff/media",form,"POST",201);
      const {body:parcel}=await receiver.fetch("/staff/receiving/check-in",{
        tracking_no,warehouse_id:whAId,location_id:receiving,carrier_code:carrier.code,
        outer_condition:"intact",outer_media_ids:[photo.id],
      },"POST",201);
      const {body:opened}=await receiver.fetch("/staff/receiving/packages/"+parcel.id+"/unpack",{
        revision:parcel.revision,batch_units:{quantity:1,location_id:locAId},complete_unpack:true,
      },"POST",201);
      const [unit]=opened.items;
      const {body:identified}=await receiver.fetch("/staff/packages/"+parcel.id+"/identify",{
        revision:opened.revision,mode:"same_scope_batch",item_ids:[unit.id],order_line_id:line,
        expected_item_ids:[position],observed_attributes:{sku_code:sku},require_label_readback:true,auto_create_print_job:true,
      });
      const {body:verified}=await receiver.fetch("/staff/receiving/readback",{
        print_job_id:identified.print_job.job.id,scanned_codes:[unit.code],
      });
      assert.equal(verified.job.status,"readback_verified");
      const {body:locked}=await receiver.fetch("/staff/sampling-plans/lock",{
        order_id:fx.orderId,order_line_id:line,selection_method:"full",
      },"POST",201);
      const {body:result}=await receiver.fetch("/staff/sampling-plans/"+locked.plan.id+"/compile",{});
      assert.equal(result.tasks.length,1);
      assert.equal(result.tasks[0].item_id,unit.id);
      assert(result.compiled_batch.batch_sla_started_at);
      assert.equal(result.tasks[0].batch_sla_due_at,result.compiled_batch.batch_sla_due_at);
      return result;
    };
    const orderDue = async () => (await pool.query("SELECT sla_due_at FROM orders WHERE id=$1",[fx.orderId]))
      .rows[0]!.sla_due_at?.toISOString() ?? null;
    if (sequence==="legacy-fixed") {
      assert(fixedDue);
      assert.equal(await orderDue(),fixedDue);
      const path=route+"/inspection-instructions";
      const {body:submitted}=await custA.client.fetch(path,{
        category:"general_note",target_scope_type:"order",source_locale:"en-US",
        body:"Adjust the deadline for this entire order.",
      },"POST",201);
      const id=submitted.instruction_id;
      const staff="/staff/instructions/"+id;
      await supportClient.fetch(staff+"/translations",{
        direction:"customer_to_staff",confirm_translation:true,translated_text:"请调整整张订单的交期。",
      },"POST",201);
      const {body:assessment}=await supportClient.fetch(staff+"/assess",{
        action:"send_for_customer_authorization",executable_assessment:"executable_as_is",
        category:"platform_correction",responsibility_party:"platform_error",fee_delta_cents:0,
        assessment_note_en:"Extend the entire order by 1 business day.",
        assessment_note_zh:"整张订单的交期延长 1 个工作日。",sla_impact_business_days:1,
      });
      const read=async ()=>(await custA.client.fetch(path)).body.instructions.find((i:any)=>i.id===id);
      const offer=await read();
      const due=await signedOrderDate44(fixedDue,1);
      assert.equal(offer.status,"awaiting_acceptance");
      assert.equal(offer.target_scope_type,"order");
      assert.equal(offer.fee_delta_cents,0);
      assert.deepEqual(offer.proposed_scope_delta.schedule,{
        current_due_at:fixedDue,proposed_due_at:due,business_days:1,target_count:0,target_digest:null,
      });
      const auth=await custA.client.authorize({id,version:assessment.version});
      assert.equal(auth.status,200);
      assert.equal(auth.body.status,"approved");
      const approved=await read();
      assert.deepEqual(approved.customer_acknowledgements.proposed_scope_delta,offer.proposed_scope_delta);
      const instr=(await supportClient.fetch(staff)).body.instruction;
      const agreed={expected_instruction_revision:instr.revision,expected_version:assessment.version};
      const notReady=await whAdminAClient.fetch(staff+"/apply",agreed,"POST",409);
      assert.equal(notReady.body.error.code,"NO_TARGET_TASKS_COMPILED");
      const first=await receive(fx.lineAId,fx.expAId,"SKU-ALPHA");
      assert.equal(first.compiled_batch.is_partial_batch,true);
      assert.equal(await orderDue(),fixedDue);
      const onlyTask=first.tasks[0];
      const premature=await whAdminAClient.fetch(staff+"/apply",{
        ...agreed,task_bindings:[{task_id:onlyTask.id,expected_task_revision:onlyTask.revision}],
      },"POST",409);
      assert.equal(premature.body.error.code,"INSTRUCTION_NOT_APPLICABLE");
      assert.equal(await orderDue(),fixedDue);
      assert.equal((await read()).status,"approved");
      assert.deepEqual((await read()).task_bindings,[]);
      const earlyOrderWide=await whAdminAClient.fetch(`/staff/orders/${fx.orderId}/instructions/propose`,{
        target_scope_type:"order",category:"platform_correction",fee_delta_cents:0,sla_impact_business_days:1,
        original_text_en:"An alternate whole-order schedule.",staff_note_zh:"改整单排期备选。",
      },"POST",409);
      assert.equal(earlyOrderWide.body.error.code,"INSTRUCTION_NOT_APPLICABLE");
      const second=await receive(fx.lineBId,fx.expBId,"SKU-BETA");
      assert.equal(second.compiled_batch.is_partial_batch,false);
      assert.equal(await orderDue(),fixedDue);
      const tasks=[first.tasks[0],second.tasks[0]];
      const before=await read();
      assert.equal(before.status,"approved");
      assert.deepEqual(before.task_bindings,[]);
      assert.deepEqual(before.customer_acknowledgements,approved.customer_acknowledgements);
      const {body:applied}=await whAdminAClient.fetch(staff+"/apply",{...agreed,
        task_bindings:tasks.map(t=>({task_id:t.id,expected_task_revision:t.revision})),
      });
      assert.equal(applied.status,"applied");
      assert.deepEqual(applied.task_bindings.map((b:any)=>b.task_id).sort(),tasks.map(t=>t.id).sort());
      const current=await read();
      assert.equal(current.supplemental_charge_item_id,null);
      assert.deepEqual(current.customer_acknowledgements,approved.customer_acknowledgements);
      assert.equal(await orderDue(),due);
      for(const task of tasks) {
        const shifted=await signedOrderDate44(task.batch_sla_due_at,1);
        assert(Date.parse(shifted)<Date.parse(due),"This fixture must distinguish the agreed date from both task dates.");
        const {rows}=await pool.query(`SELECT t.batch_sla_due_at AS task_at,b.batch_sla_due_at AS batch_at,
            w.sla_due_at AS dispatch_at,t.active_instruction_ids
          FROM inspection_tasks t JOIN compiled_task_batches b ON b.id=t.compiled_batch_id
          JOIN dispatch_work_items w ON w.inspection_task_id=t.id
          WHERE b.order_id=$1 AND b.org_id=$2 AND t.id=$3`,[fx.orderId,custA.orgId,task.id]);
        assert.equal(rows.length,1);
        for(const date of [rows[0]!.task_at,rows[0]!.batch_at,rows[0]!.dispatch_at]) assert.equal(date.toISOString(),shifted);
        assert.deepEqual(rows[0]!.active_instruction_ids,[id]);
      }
      return;
    }
    const first = await receive(fx.lineAId,fx.expAId,"SKU-ALPHA");
    const taskA = first.tasks[0];
    assert.equal(first.compiled_batch.batch_sla_days,2);
    assert.equal(first.compiled_batch.is_partial_batch,true);
    assert.equal(await orderDue(),null);

    const checkOnly=sequence==="check-only";
    const path=route+"/inspection-instructions";
    const {body:submitted}=await custA.client.fetch(path,{
      category:"general_note",target_scope_type:"expected_item",order_line_id:fx.lineAId,expected_item_id:fx.expAId,
      body:checkOnly?"Measure the interior pocket opening.":"Adjust the deadline for this item.",source_locale:"en-US",
    },"POST",201);
    const id=submitted.instruction_id;
    const staff="/staff/instructions/"+id;
    await supportClient.fetch(staff+"/translations",{direction:"customer_to_staff",confirm_translation:true,
      translated_text:checkOnly?"请测量内袋袋口宽度。":"请调整这件样品的交期。"},"POST",201);
    const {body:assessment}=await supportClient.fetch(staff+"/assess",{
      action:"send_for_customer_authorization",executable_assessment:"executable_as_is",
      category:"platform_correction",responsibility_party:"platform_error",fee_delta_cents:0,
      assessment_note_en:checkOnly?"Record the pocket opening.":"Adjust the deadline by 1 business day.",
      assessment_note_zh:checkOnly?"记录袋口宽度。":"将交期调整 1 个工作日。",
      sla_impact_business_days:checkOnly?0:1,
      ...(checkOnly?{proposed_scope_delta:{add_modules:["pocket_width"],fulfillment_checks:[{
        module_code:"pocket_width",check:{label_en:"Pocket opening",label_zh:"袋口宽度",
          method_en:"Lay flat and measure the inside opening.",method_zh:"平铺后测量袋口内宽。",
          result_type:"measurement",unit:"mm",requires_photo:false},
      }]}}:{}),
    });
    const read = async () => (await custA.client.fetch(path)).body.instructions.find((i:any)=>i.id===id);
    const offer=await read();
    assert.equal(offer.status,"awaiting_acceptance");
    assert.equal(offer.fee_delta_cents,0);
    assert.equal(offer.sla_impact_business_days,checkOnly?0:1);
    const schedule=offer.proposed_scope_delta.schedule;
    assert.equal(schedule.target_count,1);
    assert.equal(schedule.current_due_at,null);
    if (!checkOnly) assert(Date.parse(schedule.proposed_due_at)>Date.parse(taskA.batch_sla_due_at));
    const auth=await custA.client.authorize({id,version:assessment.version});
    assert.equal(auth.status,200);
    assert.equal(auth.body.status,"approved");
    const signed=await read();
    assert.deepEqual(signed.customer_acknowledgements.proposed_scope_delta,offer.proposed_scope_delta);
    assert.equal(signed.supplemental_charge_item_id,null);
    const instruction=(await supportClient.fetch(staff)).body.instruction;
    const apply = async () => {
      const {body:applied}=await whAdminAClient.fetch(staff+"/apply",{
        expected_instruction_revision:instruction.revision,expected_version:assessment.version,
        task_bindings:[{task_id:taskA.id,expected_task_revision:taskA.revision}],
      });
      assert.equal(applied.status,"applied");
      assert.deepEqual(applied.task_bindings.map((t:any)=>t.task_id),[taskA.id]);
    };
    if (sequence==="apply-first") {
      await apply();
      assert.equal(await orderDue(),null,"A single signed task does not set a whole-order deadline.");
    }
    const second = await receive(fx.lineBId,fx.expBId,"SKU-BETA");
    const taskB=second.tasks[0];
    assert.equal(second.compiled_batch.batch_sla_days,6);
    assert.equal(second.compiled_batch.is_partial_batch,false);
    assert.equal(await orderDue(),taskB.batch_sla_due_at);
    if (sequence!=="apply-first") {
      assert.deepEqual((await read()).customer_acknowledgements,signed.customer_acknowledgements);
      await apply();
    }
    const final=await read();
    assert.equal(final.status,"applied");
    assert.equal(final.supplemental_charge_item_id,null);
    assert.deepEqual(final.customer_acknowledgements,signed.customer_acknowledgements);
    const aDue=checkOnly?taskA.batch_sla_due_at:schedule.proposed_due_at;
    assert(Date.parse(aDue)<Date.parse(taskB.batch_sla_due_at));
    assert.equal(await orderDue(),taskB.batch_sla_due_at,"Order deadline must still cover B.");
    const {rows}=await pool.query(`SELECT t.id,t.batch_sla_due_at AS due,b.batch_sla_due_at AS batch_due,
        b.batch_sla_started_at AS started,w.sla_due_at AS dispatch_due,t.active_instruction_ids,t.compiled_modules,t.revision
      FROM inspection_tasks t JOIN compiled_task_batches b ON b.id=t.compiled_batch_id
      JOIN dispatch_work_items w ON w.inspection_task_id=t.id
      WHERE b.order_id=$1 AND b.org_id=$2`,[fx.orderId,custA.orgId]);
    assert.equal(rows.length,2);
    for(const [task,expected,started] of [[taskA,aDue,first.compiled_batch.batch_sla_started_at],
      [taskB,taskB.batch_sla_due_at,second.compiled_batch.batch_sla_started_at]] as const) {
      const row=rows.find(r=>r.id===task.id)!;
      assert.equal(row.started.toISOString(),started);
      for(const value of [row.due,row.batch_due,row.dispatch_due]) assert.equal(value.toISOString(),expected);
      assert.deepEqual(row.active_instruction_ids,task===taskA?[id]:[]);
      assert.deepEqual(row.compiled_modules,task===taskA&&checkOnly?[...task.compiled_modules,"pocket_width"]:task.compiled_modules);
      assert.equal(row.revision,task.revision+(task===taskA?1:0));
    }
  });
}
