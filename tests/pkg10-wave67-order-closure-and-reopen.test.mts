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
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");
const {
  reconcileStripeSecondaryBillingWebhook,
  openOrUpdateSecondaryBillingDispute,
} = await import("../packages/core/unified-receivables");
const { openReportCorrectionCase } = await import("../packages/core/report-corrections");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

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
      [userId, `EMP67-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW67${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

async function createReadyMedia(kind: "dispatch" | "label_photo" | "intake_outer" | "golden_seal", uploadedBy: string, orgId?: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, captured_at, uploaded_by)
     VALUES ($1, $2, $3, $4, 'image/jpeg', 2048, $5, 'ready', now(), $6)`,
    [id, orgId ?? null, kind, `w67/${kind}/${id}.jpg`, sha256(id), uploadedBy],
  );
  return id;
}

async function lookupRegionPath(provinceCode: string, prefectureCode: string | null, countyCode: string) {
  const prov = (await pool.query<{ id: string; version_id: string }>(`SELECT id, version_id FROM regions WHERE official_code = $1 LIMIT 1`, [provinceCode])).rows[0]!;
  const pref = prefectureCode
    ? (await pool.query<{ id: string }>(`SELECT id FROM regions WHERE official_code = $1 AND version_id = $2 LIMIT 1`, [prefectureCode, prov.version_id])).rows[0]
    : null;
  const county = (await pool.query<{ id: string }>(`SELECT id FROM regions WHERE official_code = $1 AND version_id = $2 LIMIT 1`, [countyCode, prov.version_id])).rows[0]!;
  return {
    region_version_id: prov.version_id,
    province_region_id: prov.id,
    prefecture_region_id: pref?.id,
    county_region_id: county.id,
  };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdmin1: Awaited<ReturnType<typeof createStaff>>;
let receiverStaff: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let wh1Id: string;
let locA1Id: string;
let locQuarantineId: string;
let locUnmatchedId: string;
let locVaultId: string;
let locReturnId: string;
let primaryMerchantId: string;
let legalEntityId: string;
let freightTemplateId: string;
let cartonTemplateId: string;
let forwarderBookId: string;
let warehouseAddressId: string;
let szRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

async function payObligationsViaStripe(customer: Client, obligationIds: string[]) {
  const stmt = await customer.fetch("/me/billing/statements", { obligation_ids: obligationIds }, "POST", 201);
  const chk = await customer.fetch(
    `/me/billing/statements/${stmt.body.statement.id}/checkout`,
    { provider: "stripe" },
    "POST",
    200,
  );
  const intentId = String(chk.body.intent.id);
  const amountCents = Number(chk.body.intent.amount_cents);
  const piId = `pi_w67_${randomUUID()}`;
  const stripeEvent = {
    id: `evt_w67_${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: String(chk.body.intent.provider_ref),
        payment_status: "paid",
        amount_total: amountCents,
        currency: "usd",
        payment_intent: piId,
        metadata: {
          billing_intent_id: intentId,
          merchant_instance_id: primaryMerchantId,
        },
      },
    },
  } as unknown as Parameters<typeof reconcileStripeSecondaryBillingWebhook>[1];
  await transaction((db) => reconcileStripeSecondaryBillingWebhook(db, stripeEvent, primaryMerchantId));
  return { statementId: String(stmt.body.statement.id), intentId, paymentIntentRef: piId };
}

async function createClosedOrderWithHandedOverShipment(tag: string) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const itemCode = `ITM67-${tag}-${itemId.slice(0, 5).toUpperCase()}`;
  const publicNo = `QW67${tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, report_published_at)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 6600, 'USD', now(), now())`,
    [orderId, custA.orgId, custA.userId, publicNo],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, custA.orgId, orderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P67-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, wh1Id, locA1Id, superAdmin.userId],
  );
  const expId = randomUUID();
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, $3::jsonb, true)`,
    [expId, lineId, JSON.stringify({ name: `Coat-${tag}` })],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [itemId, itemCode, custA.orgId, pkgId, locA1Id, randomUUID()],
  );
  const linkId = randomUUID();
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, custA.orgId, lineId, expId, itemId],
  );
  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state, revision)
     VALUES ($1, $2, $3, $4, 'QA_APPROVED', 1)`,
    [taskId, lineId, tplRef.template_version_id, linkId],
  );

  // Consolidate, pick, pack, formal-quote, pay via Stripe, book manual waybill, scan-handover
  const plan = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: [itemId], exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(plan.body.job.id);
  const batchId = String(plan.body.job.dispatch_batch_id);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: itemCode }, "POST", 200);
  const cRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: [itemId], actual_weight_g: 1100, weigh_source: "electronic_scale" },
    "POST",
    201,
  );
  const cartonId = String(cRes.body.carton.id);
  const sealed = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${cartonId}/seal`, {}, "POST", 200);
  const labelCode = String(sealed.body.carton.internal_label_code);
  const quoteRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/formal-quote`,
    { template_id: freightTemplateId },
    "POST",
    201,
  );
  const recIds = (quoteRes.body.receivables as Array<{ id: string }>).map((r) => r.id);
  const paid = await payObligationsViaStripe(custA.client, recIds);
  const wbNo = `ZT67${tag}${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons/${cartonId}/waybill`,
    { external_channel: "cainiao_merchant", external_order_ref: `CN-67-${tag}`, carrier_code: "zto", tracking_no: wbNo },
    "POST",
    200,
  );
  const handoverPhoto = await createReadyMedia("dispatch", whAdmin1.userId);
  const ho = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons/${cartonId}/handover`,
    {
      scanned_carton_code: labelCode,
      carrier_code: "zto",
      tracking_no: wbNo,
      evidence_ids: [handoverPhoto],
    },
    "POST",
    200,
  );
  const shipmentId = String(ho.body.shipment_id);

  // Close order via six-dimension gate
  const closeRes = await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, { revision: 1, note: `Close ${tag}` }, "POST", 200);
  assert.equal(closeRes.body.state, "closed");
  return { orderId, lineId, pkgId, itemId, itemCode, taskId, jobId, batchId, cartonId, shipmentId, outboundTracking: wbNo, paymentIntentId: paid.intentId };
}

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
    ["admin", "receiving", "inspector"].map((n) => `${n}@qcw.test`),
  ]);
  await pool.query(`UPDATE integration_providers SET enabled = true WHERE provider_key = 'stripe'`);

  await transaction((db) => seedAuthoritativeChinaRegions(db, { includeTownships: false }));
  szRegion = await lookupRegionPath("440000", "440300", "440306");

  tplRef = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED' AND tv.template_key = 'apparel-inspection'
       LIMIT 1`,
    )
  ).rows[0]!;

  warehouseAddressId = String(
    (await pool.query<{ id: string }>(`SELECT id FROM warehouse_addresses WHERE is_default = true LIMIT 1`)).rows[0]?.id ?? "",
  );
  if (!warehouseAddressId) {
    warehouseAddressId = randomUUID();
    await pool.query(
      `INSERT INTO warehouse_addresses (id, code, recipient_line, address_line, city, province, postal_code, country, phone, is_default)
       VALUES ($1, 'SZ-W67', 'QCW Receiver', 'No.67 Logistics Rd', 'Shenzhen', 'Guangdong', '518000', 'CN', '13800138067', true)`,
      [warehouseAddressId],
    );
  }

  wh1Id = randomUUID();
  locA1Id = randomUUID();
  locQuarantineId = randomUUID();
  locUnmatchedId = randomUUID();
  locVaultId = randomUUID();
  locReturnId = randomUUID();

  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳67结案闭环仓', 'Shenzhen W67 Closure Hub', 'active', true, true, true, true)`,
    [wh1Id, `WH67A-${wh1Id.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A67-01', 'post_inspection', 500, true, $6),
            ($2, 'Q67-01', 'quarantine', 500, true, $6),
            ($3, 'U67-01', 'unmatched', 500, true, $6),
            ($4, 'V67-01', 'reference', 500, true, $6),
            ($5, 'R67-01', 'post_inspection', 500, true, $6)`,
    [locA1Id, locQuarantineId, locUnmatchedId, locVaultId, locReturnId, wh1Id],
  );

  superAdmin = await createStaff(["super_admin"], "sa-226", [wh1Id], true);
  reviewerAdmin = await createStaff(["reviewer"], "rev-226", [wh1Id], true);
  financeStaff = await createStaff(["finance", "warehouse_admin"], "fin-226", [wh1Id], true);
  whAdmin1 = await createStaff(["warehouse_admin"], "wh1-226", [wh1Id], true);
  receiverStaff = await createStaff(["receiver"], "rcv-226", [wh1Id], true);
  supportStaff = await createStaff(["support"], "sup-226", [wh1Id], true);
  custA = await createCustomer("custA-226");

  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W67-LE",
      entity_type: "company",
      public_trade_name: "QCW Wave67 HK",
      legal_name: "QCW Wave67 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W67-01",
      contact_email: "w67@qcw.test",
      service_address: "Suite 67, Hong Kong",
    },
    "POST",
    201,
  );
  legalEntityId = String(leRes.body.id);
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${legalEntityId}/activate`, { is_default_for_new_orders: true, reason: "Activate W67 LE" });

  const m1Res = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w67-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: "acct_w67_primary",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6701",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  primaryMerchantId = String(m1Res.body.id);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${primaryMerchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w67_primary" });

  const spDraft = await superAdmin.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/submit`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/publish`, {}, "POST", 200);

  await superAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
  const frtRes = await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "W67_STD_WEIGHT",
      name_zh: "W67标准快递",
      name_en: "W67 Standard Freight",
      carrier_code: "zto",
      carrier_name_zh: "中通快递",
      carrier_name_en: "ZTO Express",
      is_default: true,
      initial_version: {
        billing_mode: "actual_weight_kg",
        parcel_scope: "per_parcel",
        supports_pickup: true,
        supports_self_pickup: true,
        handling_fee_sell_cny_cents: 300,
        handling_fee_cost_cny_cents: 120,
        rules: [
          {
            match_scope: "default",
            rule_kind: "rate",
            first_unit: 1,
            extra_step: 0.5,
            first_sell_cny_cents: 1000,
            extra_sell_cny_cents: 200,
            first_cost_cny_cents: 600,
            extra_cost_cny_cents: 100,
          },
        ],
      },
    },
    "POST",
    201,
  );
  freightTemplateId = String(frtRes.body.template.id);
  const verId = String(frtRes.body.draft_version.id);
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${verId}/submit`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/freight/versions/${verId}/publish`, {}, "POST", 200);

  const fwdAddr = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "深圳集运W67",
      is_default_forwarder: true,
      confirmed: true,
      recipient_name: "陈集运(W67-FWD)",
      contact_phone_raw: "13800138067",
      ...szRegion,
      detail_address: "机场国际转运中心B栋67号",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  forwarderBookId = String(fwdAddr.body.id);

  const tplCarton = await whAdmin1.client.fetch(
    "/staff/packing/carton-templates",
    {
      warehouse_id: wh1Id,
      code: "CTN-W67-M",
      name_zh: "W67标准纸箱",
      name_en: "W67 Standard Carton",
      length_cm: 40,
      width_cm: 30,
      height_cm: 20,
      tare_weight_g: 300,
      max_weight_g: 15000,
      unit_cost_cents: 150,
    },
    "POST",
    201,
  );
  cartonTemplateId = String(tplCarton.body.id);
});

after(async () => {
  await pool.end();
});

test("T67-1: C01/C02/C07 cancel unarrived order + late parcel quarantine, scope decline exit, and unknown-owner zero billing", async () => {
  // Part A (C01 + C07): paid awaiting_samples order with reservation + open supplementary receivable -> cancel -> late parcel quarantined
  const cancelOrdId = randomUUID();
  const adviceId = randomUUID();
  const lateTrack = `SF67LATE${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', 1, 5000, 'USD', now())`,
    [cancelOrdId, custA.orgId, custA.userId, `QW67C01-${cancelOrdId.slice(0, 5).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO package_advices (id, user_id, org_id, address_id, address_snapshot)
     VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
    [adviceId, custA.userId, custA.orgId, warehouseAddressId],
  );
  await pool.query(`INSERT INTO advice_orders (advice_id, order_id, org_id) VALUES ($1, $2, $3)`, [adviceId, cancelOrdId, custA.orgId]);
  await pool.query(
    `INSERT INTO tracking_records (id, org_id, direction, advice_id, carrier_code, tracking_norm, generation, transport_state, sync_state)
     VALUES ($1, $2, 'inbound', $3, 'sf', $4, 1, 'in_transit', 'pending')`,
    [randomUUID(), custA.orgId, adviceId, lateTrack],
  );
  const resvId = randomUUID();
  await pool.query(
    `INSERT INTO location_reservations (id, location_id, warehouse_id, reference_type, reference_id, quantity, status)
     VALUES ($1, $2, $3, 'inbound_advice', $4, 1, 'active')`,
    [resvId, locA1Id, wh1Id, adviceId],
  );
  const obId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (id, obligation_no, org_id, legal_entity_id, merchant_instance_id, order_id, purpose, state, amount_cents, currency, source_ref_type, source_ref_id, description_en, description_zh, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'scope_addition', 'open', 1200, 'USD', 'order_scope_revision', $7, 'Sup fee', '增补费', $8)`,
    [obId, `RO67-${obId.slice(0, 6).toUpperCase()}`, custA.orgId, legalEntityId, primaryMerchantId, cancelOrdId, cancelOrdId, superAdmin.userId],
  );
  const stmtRes = await custA.client.fetch("/me/billing/statements", { obligation_ids: [obId] }, "POST", 201);

  await custA.client.fetch(`/orders/${cancelOrdId}/cancel`, { revision: 1 }, "POST", 200);

  const obAfterCancel = (await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [obId])).rows[0]!;
  assert.equal(obAfterCancel.state, "cancelled");
  const stmtAfterCancel = (await pool.query<{ state: string }>(`SELECT state FROM billing_statements WHERE id = $1`, [stmtRes.body.statement.id])).rows[0]!;
  assert.equal(stmtAfterCancel.state, "superseded");
  const resvAfterCancel = (await pool.query<{ status: string }>(`SELECT status FROM location_reservations WHERE id = $1`, [resvId])).rows[0]!;
  assert.equal(resvAfterCancel.status, "released");

  // Late parcel arrives after cancellation -> isolated in quarantine, no restart of tasks, opens late_parcel_after_cancel event
  const lateMedia = await createReadyMedia("intake_outer", receiverStaff.userId);
  const lateIn = await receiverStaff.client.fetch(
    "/staff/receiving/check-in",
    {
      tracking_no: lateTrack,
      carrier_code: "sf",
      warehouse_id: wh1Id,
      location_id: locQuarantineId,
      outer_media_ids: [lateMedia],
      condition_note: "Arrived after cancel",
    },
    "POST",
    201,
  );
  assert.equal(lateIn.body.state, "quarantined");
  const postLateEv = (
    await pool.query<{ id: string; event_kind: string; status: string }>(
      `SELECT id, event_kind, status FROM order_post_closure_events WHERE order_id = $1 AND event_kind = 'late_parcel_after_cancel'`,
      [cancelOrdId],
    )
  ).rows[0]!;
  assert.equal(postLateEv.status, "open");

  // Cannot finalize legal_cancelled closure while quarantined late parcel event/exception is unresolved
  const preBlockedCancel = await whAdmin1.client.fetch(`/staff/orders/${cancelOrdId}/closure-precheck`);
  assert.equal(preBlockedCancel.body.eligible, false);

  // Resolve quarantine exception, refund ticket, & post-closure event -> finalize legal_cancelled closure keeping state='cancelled'
  await pool.query(
    `UPDATE receiving_exceptions SET status = 'resolved', resolution_note = 'Returned late parcel to seller', resolved_at = now(), resolved_by = $2 WHERE order_id = $1`,
    [cancelOrdId, whAdmin1.userId],
  );
  await pool.query(
    `UPDATE tickets SET state = 'resolved', resolved_at = now() WHERE order_id = $1 AND state NOT IN ('resolved', 'closed')`,
    [cancelOrdId],
  );
  await whAdmin1.client.fetch(
    `/staff/order-post-closure-events/${postLateEv.id}/resolve`,
    { resolution_note: "Late parcel physically returned to seller without restarting QC." },
    "POST",
    200,
  );
  const cancelClose = await whAdmin1.client.fetch(`/staff/orders/${cancelOrdId}/close`, {}, "POST", 200);
  assert.equal(cancelClose.body.state, "cancelled");
  assert.equal(cancelClose.body.closure_mode, "legal_cancelled");

  // Part B (C02): Decline scope revision -> continue_original_scope + cancel_order paths
  const scopeContOrdId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, held_from_state, hold_reason, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'on_hold', 'awaiting_samples', 'scope_revision_pending', 1, 5000, 'USD', now())`,
    [scopeContOrdId, custA.orgId, custA.userId, `QW67C02-${scopeContOrdId.slice(0, 5).toUpperCase()}`],
  );
  const scopeRevId = randomUUID();
  await pool.query(
    `INSERT INTO scope_revisions (id, order_id, revision, reason, previous_snapshot, proposed_snapshot, adjustment_cents)
     VALUES ($1, $2, 1, 'Extra stitching detail', '{}'::jsonb, '{"extra":true}'::jsonb, 1500)`,
    [scopeRevId, scopeContOrdId],
  );
  await pool.query(`INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at) VALUES ($1, $2, 'scope_revision_pending', $3, now())`, [randomUUID(), scopeContOrdId, scopeRevId]);
  const scopeObId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (id, obligation_no, org_id, legal_entity_id, merchant_instance_id, order_id, purpose, state, amount_cents, currency, source_ref_type, source_ref_id, description_en, description_zh, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'scope_addition', 'open', 1500, 'USD', 'order_scope_revision', $7, 'Scope sup', '范围增补', $8)`,
    [scopeObId, `RO67-${scopeObId.slice(0, 6).toUpperCase()}`, custA.orgId, legalEntityId, primaryMerchantId, scopeContOrdId, scopeRevId, supportStaff.userId],
  );
  const scopeStmt = await custA.client.fetch("/me/billing/statements", { obligation_ids: [scopeObId] }, "POST", 201);

  const contRes = await custA.client.fetch(
    `/orders/${scopeContOrdId}/decline-scope-revision`,
    { revision: 1, exit_action: "continue_original_scope", reason: "Customer keeps original scope only." },
    "POST",
    200,
  );
  assert.equal(contRes.body.order_state, "awaiting_samples");
  const revDeclined = (await pool.query<{ declined_at: string | null }>(`SELECT declined_at::text FROM scope_revisions WHERE id = $1`, [scopeRevId])).rows[0]!;
  assert(revDeclined.declined_at);
  const scopeObAfter = (await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [scopeObId])).rows[0]!;
  assert.equal(scopeObAfter.state, "superseded");
  const scopeStmtAfter = (await pool.query<{ state: string }>(`SELECT state FROM billing_statements WHERE id = $1`, [scopeStmt.body.statement.id])).rows[0]!;
  assert.equal(scopeStmtAfter.state, "superseded");

  // C02 cancel_order exit path
  const scopeCancelOrdId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, held_from_state, hold_reason, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'on_hold', 'inspecting', 'scope_revision_pending', 1, 5000, 'USD', now())`,
    [scopeCancelOrdId, custA.orgId, custA.userId, `QW67C02X-${scopeCancelOrdId.slice(0, 4).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO scope_revisions (id, order_id, revision, reason, previous_snapshot, proposed_snapshot, adjustment_cents)
     VALUES ($1, $2, 1, 'Major scope change', '{}'::jsonb, '{}'::jsonb, 2000)`,
    [randomUUID(), scopeCancelOrdId],
  );
  const cancelExitRes = await custA.client.fetch(
    `/orders/${scopeCancelOrdId}/decline-scope-revision`,
    { revision: 1, exit_action: "cancel_order", reason: "Customer declines extra scope and cancels." },
    "POST",
    200,
  );
  assert.equal(cancelExitRes.body.order_state, "cancelled");

  // Also test authorized staff calling /staff/orders/:id/decline-scope-revision with cancel_order (P0-1)
  const staffScopeCancelOrdId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, held_from_state, hold_reason, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'on_hold', 'inspecting', 'scope_revision_pending', 1, 5000, 'USD', now())`,
    [staffScopeCancelOrdId, custA.orgId, custA.userId, `QW67C02S-${staffScopeCancelOrdId.slice(0, 4).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO scope_revisions (id, order_id, revision, reason, previous_snapshot, proposed_snapshot, adjustment_cents)
     VALUES ($1, $2, 1, 'Staff cancel exit path', '{}'::jsonb, '{}'::jsonb, 1800)`,
    [randomUUID(), staffScopeCancelOrdId],
  );
  const staffCancelExitRes = await supportStaff.client.fetch(
    `/staff/orders/${staffScopeCancelOrdId}/decline-scope-revision`,
    { revision: 1, exit_action: "cancel_order", reason: "Support confirms customer declined supplement and cancelled." },
    "POST",
    200,
  );
  assert.equal(staffCancelExitRes.body.order_state, "cancelled");

  // Part C (C07): Unknown-owner unmatched parcel generates ZERO customer receivables or storage clocks
  const beforeObs = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM receivable_obligations`)).rows[0]!.cnt;
  const beforeClocks = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM storage_custody_clocks`)).rows[0]!.cnt;
  const unkMedia = await createReadyMedia("intake_outer", receiverStaff.userId);
  const unkIn = await receiverStaff.client.fetch(
    "/staff/receiving/check-in",
    {
      tracking_no: `UNK67-${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      warehouse_id: wh1Id,
      location_id: locUnmatchedId,
      outer_media_ids: [unkMedia],
      condition_note: "Unknown parcel no customer code on label",
    },
    "POST",
    201,
  );
  assert.equal(unkIn.body.state, "unmatched");
  const afterObs = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM receivable_obligations`)).rows[0]!.cnt;
  const afterClocks = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM storage_custody_clocks`)).rows[0]!.cnt;
  assert.equal(afterObs, beforeObs);
  assert.equal(afterClocks, beforeClocks);
});

test("T67-2: C03/C05 mixed order blocks incomplete custody/golden/fees, closes as partial_completed with independent Golden Sample, and replays idempotently", async () => {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const ordItemId = randomUUID();
  const goldItemId = randomUUID();
  const ordCode = `ITM67-ORD-${ordItemId.slice(0, 4).toUpperCase()}`;
  const goldCode = `ITM67-GLD-${goldItemId.slice(0, 4).toUpperCase()}`;
  const taskOrdId = randomUUID();
  const taskGoldId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, report_published_at)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 9900, 'USD', now(), now())`,
    [orderId, custA.orgId, custA.userId, `QW67MIX-${orderId.slice(0, 5).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, custA.orgId, orderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P67M-${pkgId.slice(0, 5).toUpperCase()}`, custA.orgId, wh1Id, locA1Id, superAdmin.userId],
  );
  const expOrdId = randomUUID();
  const expGoldId = randomUUID();
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Jacket A"}'::jsonb, true),
            ($3, $2, 2, '{"name":"Jacket B Benchmark"}'::jsonb, true)`,
    [expOrdId, lineId, expGoldId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order'),
            ($7, $8, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [ordItemId, ordCode, custA.orgId, pkgId, locA1Id, randomUUID(), goldItemId, goldCode],
  );
  const linkOrdId = randomUUID();
  const linkGoldId = randomUUID();
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [linkOrdId, custA.orgId, lineId, expOrdId, ordItemId, linkGoldId, expGoldId, goldItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state, revision)
     VALUES ($1, $2, $3, $4, 'QA_APPROVED', 1), ($5, $2, $3, $6, 'QA_APPROVED', 1)`,
    [taskOrdId, lineId, tplRef.template_version_id, linkOrdId, taskGoldId, linkGoldId],
  );

  // Incomplete Golden Benchmark candidate + unpaid order receivable -> blocked
  const benchmarkId = randomUUID();
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, vault_location_id,
       category_slug, version, state, archived_measurement_spec_hash, proposed_by, proposed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'apparel', 1, 'candidate', $9, $10, now())`,
    [benchmarkId, `GS67-${benchmarkId.slice(0, 6).toUpperCase()}`, custA.orgId, goldItemId, orderId, taskGoldId, wh1Id, locVaultId, sha256(benchmarkId), whAdmin1.userId],
  );
  const unpaidObId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (id, obligation_no, org_id, legal_entity_id, merchant_instance_id, order_id, purpose, state, amount_cents, currency, source_ref_type, source_ref_id, description_en, description_zh, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::uuid, 'customer_reinspection', 'open', 900, 'USD', 'customer_reinspection', $7::text, 'Extra', '附加', $8)`,
    [unpaidObId, `RO67-${unpaidObId.slice(0, 6).toUpperCase()}`, custA.orgId, legalEntityId, primaryMerchantId, orderId, orderId, superAdmin.userId],
  );

  const pre1 = await whAdmin1.client.fetch(`/staff/orders/${orderId}/closure-precheck`);
  assert.equal(pre1.body.eligible, false);
  const codes = new Set((pre1.body.blockers as Array<{ code: string }>).map((b) => b.code));
  assert(codes.has("ITEMS_STILL_IN_STORAGE"));
  assert(codes.has("GOLDEN_BENCHMARK_TRANSFER_INCOMPLETE"));
  assert(codes.has("UNSETTLED_ORDER_OBLIGATIONS"));

  const closeFail = await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, { revision: 1 }, "POST", 409);
  assert.equal(closeFail.body.error.code, "ITEMS_STILL_IN_STORAGE");

  // Transition Golden Sample to QA-approved + vault-sealed active independent lifecycle,
  // and attach a future reference_renewal receivable for that benchmark (must NOT block parent order closure)
  await pool.query(
    `UPDATE golden_sample_benchmarks
     SET state = 'active',
         qa_approved_by = $2,
         qa_approved_at = now(),
         sealed_by = $3,
         sealed_at = now(),
         seal_code = $4,
         custody_contract_id = $5,
         custody_receivable_settled = true,
         expires_at = now() + interval '180 days'
     WHERE id = $1`,
    [
      benchmarkId,
      reviewerAdmin.userId,
      whAdmin1.userId,
      `SEAL67-${benchmarkId.slice(0, 6).toUpperCase()}`,
      `GC67-${benchmarkId.slice(0, 6).toUpperCase()}`,
    ],
  );
  const renewObId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, legal_entity_id, merchant_instance_id, order_id, warehouse_item_id, purpose, state,
       amount_cents, currency, source_ref_type, source_ref_id, description_en, description_zh, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'reference_renewal', 'open', 1200, 'USD', 'golden_sample_benchmark', $8::text, 'Next term renewal', '下期续保', $9)`,
    [renewObId, `RO67-${renewObId.slice(0, 6).toUpperCase()}`, custA.orgId, legalEntityId, primaryMerchantId, orderId, goldItemId, benchmarkId, superAdmin.userId],
  );

  // Settle unpaid order fee & handover ordinary item via packed carton
  await payObligationsViaStripe(custA.client, [unpaidObId]);
  const plan = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: [ordItemId], exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(plan.body.job.id);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: ordCode }, "POST", 200);
  const cRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: [ordItemId], actual_weight_g: 1000, weigh_source: "electronic_scale" },
    "POST",
    201,
  );
  const cartonId = String(cRes.body.carton.id);
  const sealed = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${cartonId}/seal`, {}, "POST", 200);
  const quoteRes = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/formal-quote`, { template_id: freightTemplateId }, "POST", 201);
  await payObligationsViaStripe(custA.client, (quoteRes.body.receivables as Array<{ id: string }>).map((r) => r.id));
  const wbNo = `ZT67MIX${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons/${cartonId}/waybill`,
    { external_channel: "cainiao_merchant", external_order_ref: "CN-67-MIX", carrier_code: "zto", tracking_no: wbNo },
    "POST",
    200,
  );
  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons/${cartonId}/handover`,
    {
      scanned_carton_code: sealed.body.carton.internal_label_code,
      carrier_code: "zto",
      tracking_no: wbNo,
      evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)],
    },
    "POST",
    200,
  );

  // After handover the financial check must still read stopped clocks. Only
  // an allocation to the original period, not a credit on another clock, clears it.
  const addStoppedClock = async (kind: "accrual" | "reversal") => {
    const id = randomUUID(), segment = randomUUID();
    await pool.query(
      `INSERT INTO storage_custody_clocks (id, org_id, warehouse_item_id, order_id, clock_kind, status, locked_policy_snapshot,
         free_window_days, free_started_at, free_until_at, stopped_at, accrued_cycles, accrued_gross_cents, waived_cents)
       VALUES ($1,$2,$3,$4,'post_report_free','dispatched_stopped','{}',15,now()-interval '20 days',
         now()-interval '5 days',now(),1,50,$5)`,
      [id, custA.orgId, ordItemId, orderId, kind === "accrual" ? 0 : 50],
    );
    await pool.query(
      `INSERT INTO storage_billing_segments (id, clock_id, org_id, warehouse_item_id, billing_mode, tier_code, unit_rate_cents, effective_from, change_reason, created_by)
       VALUES ($1,$2,$3,$4,'per_item','standard_apparel',50,now()-interval '5 days','Original segment',$5)`,
      [segment, id, custA.orgId, ordItemId, financeStaff.userId],
    );
    await pool.query(
      `INSERT INTO storage_fee_accruals (clock_id,segment_id,org_id,warehouse_item_id,accrual_period_key,entry_kind,
         cycle_index,cycle_started_at,cycle_ended_at,billing_mode,tier_code,unit_rate_cents,quantity_units,amount_cents,waived_by,reason)
       VALUES ($1,$2,$3,$4,'cycle-1',$5,1,now()-interval '5 days',now()-interval '4 days','per_item','standard_apparel',50,1,$6,$7,$8)`,
      [id, segment, custA.orgId, ordItemId, kind, kind === "accrual" ? 50 : -50,
        kind === "accrual" ? null : financeStaff.userId, kind === "accrual" ? "Original period" : "Historical reversal without allocation"],
    );
    return id;
  };
  const waivePeriod = async (id: string) => financeStaff.client.fetch(`/staff/storage/clocks/${id}/waive`, {
    amount_cents: 50, reason: "Waive the original period after handover",
  });
  const firstClock = await addStoppedClock("accrual");
  const due = (await whAdmin1.client.fetch(`/staff/orders/${orderId}/closure-precheck`)).body;
  assert.equal(due.eligible, false);
  assert.equal(due.blockers[0].code, "UNSETTLED_ORDER_OBLIGATIONS");
  assert.deepEqual(due.blockers[0].detail.unbilled_storage_accruals, [{ warehouse_item_id: ordItemId, unbilled_cents: 50 }]);
  assert.equal((await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, { revision: 1 }, "POST", 409)).body.error.code,
    "UNSETTLED_ORDER_OBLIGATIONS");
  await waivePeriod(firstClock);

  const closedRes = await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, { revision: 1, note: "Partial complete with Golden Sample" }, "POST", 200);
  assert.equal(closedRes.body.state, "closed");
  assert.equal(closedRes.body.closure_mode, "partial_completed");
  assert.equal(closedRes.body.idempotent_replay, false);

  const custSummary = await custA.client.fetch(`/orders/${orderId}/closure-summary`);
  assert.equal(custSummary.body.eligible, true);
  assert.equal(custSummary.body.ongoing_obligations.active_golden_benchmarks.length, 1);
  assert.equal(custSummary.body.ongoing_obligations.active_golden_benchmarks[0].independent_from_parent_order, true);

  // Repeat close is strictly idempotent (no duplicate closure record)
  const replay = await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, {}, "POST", 200);
  assert.equal(replay.body.idempotent_replay, true);
  assert.equal(replay.body.closure_record_id, closedRes.body.closure_record_id);

  // P0-2: Settled 'refunded' receivable does NOT block order closure
  const refObId = randomUUID();
  await pool.query(
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, legal_entity_id, merchant_instance_id, order_id, purpose, state,
       amount_cents, paid_cents, refunded_cents, currency, source_ref_type, source_ref_id, description_en, description_zh, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'customer_reinspection', 'refunded', 500, 500, 500, 'USD', 'refund_settled', $7, 'Settled refund', '已退清', $8)`,
    [refObId, `RO67-${refObId.slice(0, 6).toUpperCase()}`, custA.orgId, legalEntityId, primaryMerchantId, orderId, orderId, superAdmin.userId],
  );
  const afterSettledRefundPre = await whAdmin1.client.fetch(`/staff/orders/${orderId}/closure-precheck`);
  assert.equal(afterSettledRefundPre.body.eligible, true);

  // Legacy entries arriving after closure must not return a clean replay.
  // The unallocated -50 neither hides the other clock's +50 nor becomes a charge.
  await addStoppedClock("reversal");
  const otherClock = await addStoppedClock("accrual");
  const mixed = (await whAdmin1.client.fetch(`/staff/orders/${orderId}/closure-precheck`)).body;
  assert.equal(mixed.dimensions.financial.passed, false);
  assert.equal(mixed.dimensions.financial.storage_ledgers_pending_review, 1);
  assert.deepEqual(mixed.blockers.find((b: { code: string }) => b.code === "UNSETTLED_ORDER_OBLIGATIONS")
    .detail.unbilled_storage_accruals, [{ warehouse_item_id: ordItemId, unbilled_cents: 50 }]);
  await waivePeriod(otherClock);
  const review = (await custA.client.fetch(`/orders/${orderId}/closure-summary`)).body;
  assert.equal(review.eligible, false);
  assert.equal(review.blockers.length, 1);
  assert.equal(review.blockers[0].code, "STORAGE_LEDGER_REVIEW_REQUIRED");
  assert.equal(review.blockers[0].dimension, "financial");
  assert.deepEqual(review.blockers[0].detail, { pending_review_count: 1 });
  assert.equal((await whAdmin1.client.fetch(`/staff/orders/${orderId}/close`, {}, "POST", 409)).body.error.code,
    "STORAGE_LEDGER_REVIEW_REQUIRED");
  assert.deepEqual((await pool.query("SELECT id FROM order_closure_records WHERE order_id=$1", [orderId])).rows,
    [{ id: closedRes.body.closure_record_id }]);

  // P0-3 & P2-10: Customer denied /staff/orders/:id/closure-precheck (403); 'sealed' without contract & 'retrieved' in storage block closure
  await custA.client.fetch(`/staff/orders/${orderId}/closure-precheck`, undefined, "GET", 403);
  const openActiveOrdId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', 1, 5000, 'USD', now())`,
    [openActiveOrdId, custA.orgId, custA.userId, `QW67ACT-${openActiveOrdId.slice(0, 4).toUpperCase()}`],
  );
  await custA.client.fetch(
    `/orders/${openActiveOrdId}/post-closure-events`,
    { event_kind: "customer_complaint", summary: "Cannot open post-closure event on active order" },
    "POST",
    409,
  );
  // Temporarily check 'sealed' without custody_contract_id and 'retrieved' in storage via an order precheck
  const gsGuardOrdId = randomUUID();
  const gsLineId = randomUUID();
  const gsPkgId = randomUUID();
  const gsItemId = randomUUID();
  const gsExpId = randomUUID();
  const gsLinkId = randomUUID();
  const gsTaskId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, report_published_at)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 5000, 'USD', now(), now())`,
    [gsGuardOrdId, custA.orgId, custA.userId, `QW67GSG-${gsGuardOrdId.slice(0, 4).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [gsLineId, custA.orgId, gsGuardOrdId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [gsPkgId, `P67G-${gsPkgId.slice(0, 5).toUpperCase()}`, custA.orgId, wh1Id, locA1Id, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, 1, '{}'::jsonb, true)`,
    [gsExpId, gsLineId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
    [gsItemId, `ITM67G-${gsItemId.slice(0, 5).toUpperCase()}`, custA.orgId, gsPkgId, locA1Id, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at) VALUES ($1, $2, $3, $4, $5, now())`,
    [gsLinkId, custA.orgId, gsLineId, gsExpId, gsItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state, revision) VALUES ($1, $2, $3, $4, 'QA_APPROVED', 1)`,
    [gsTaskId, gsLineId, tplRef.template_version_id, gsLinkId],
  );
  const sealedOnlyBenchmarkId = randomUUID();
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, vault_location_id,
       category_slug, version, state, archived_measurement_spec_hash, proposed_by, proposed_at,
       qa_approved_by, qa_approved_at, sealed_by, sealed_at, seal_code
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'apparel', 1, 'sealed', $9, $10, now(), $11, now(), $10, now(), $12)`,
    [
      sealedOnlyBenchmarkId,
      `GS67S-${sealedOnlyBenchmarkId.slice(0, 5).toUpperCase()}`,
      custA.orgId,
      gsItemId,
      gsGuardOrdId,
      gsTaskId,
      wh1Id,
      locVaultId,
      sha256(sealedOnlyBenchmarkId),
      whAdmin1.userId,
      reviewerAdmin.userId,
      `SEAL67S-${sealedOnlyBenchmarkId.slice(0, 5).toUpperCase()}`,
    ],
  );
  const sealedBlockedPre = await whAdmin1.client.fetch(`/staff/orders/${gsGuardOrdId}/closure-precheck`);
  assert.equal(sealedBlockedPre.body.eligible, false);
  assert((sealedBlockedPre.body.blockers as Array<{ code: string }>).some((b) => b.code === "GOLDEN_BENCHMARK_TRANSFER_INCOMPLETE"));
  await pool.query(`UPDATE golden_sample_benchmarks SET state = 'retrieved', retrieved_at = now() WHERE id = $1`, [sealedOnlyBenchmarkId]);
  const retrievedBlockedPre = await whAdmin1.client.fetch(`/staff/orders/${gsGuardOrdId}/closure-precheck`);
  assert.equal(retrievedBlockedPre.body.eligible, false);
  assert((retrievedBlockedPre.body.blockers as Array<{ code: string }>).some((b) => b.code === "ITEMS_STILL_IN_STORAGE"));
});

test("T67-3: C04 post-closure rejected outbound return reopens disposition_only preserving history & tasks, then re-closes", async () => {
  const ctx = await createClosedOrderWithHandedOverShipment("C04");
  const closedAtBefore = (await pool.query<{ closed_at: string }>(`SELECT closed_at::text FROM orders WHERE id = $1`, [ctx.orderId])).rows[0]!.closed_at;

  const retPhoto = await createReadyMedia("intake_open", whAdmin1.userId, custA.orgId);
  const retTracking = `ZT67RET${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
  await whAdmin1.client.fetch(
    `/staff/shipments/${ctx.shipmentId}/return-received`,
    {
      revision: 1,
      item_ids: [ctx.itemId],
      location_id: locReturnId,
      received_at: new Date().toISOString(),
      return_carrier_code: "zto",
      return_tracking_no: retTracking,
      responsibility: "customer",
      return_reason: "Forwarder refused parcel after order close",
      evidence_ids: [retPhoto],
    },
    "POST",
    200,
  );

  // Order enters action_pending without wiping closed_at or QA_APPROVED inspection tasks
  const ordAfterReturn = (await pool.query<{ state: string; closed_at: string | null }>(`SELECT state, closed_at::text FROM orders WHERE id = $1`, [ctx.orderId])).rows[0]!;
  assert.equal(ordAfterReturn.state, "action_pending");
  assert.equal(ordAfterReturn.closed_at, closedAtBefore);
  const taskAfterReturn = (await pool.query<{ state: string }>(`SELECT state FROM inspection_tasks WHERE id = $1`, [ctx.taskId])).rows[0]!;
  assert.equal(taskAfterReturn.state, "QA_APPROVED");

  const evRow = (
    await pool.query<{ id: string; event_kind: string; reopened_scope: string; status: string; original_closed_at: string }>(
      `SELECT id, event_kind, reopened_scope, status, original_closed_at::text
       FROM order_post_closure_events
       WHERE order_id = $1 AND event_kind = 'shipment_return_reintake'`,
      [ctx.orderId],
    )
  ).rows[0]!;
  assert.equal(evRow.reopened_scope, "disposition_only");
  assert.equal(evRow.status, "open");
  assert.equal(evRow.original_closed_at, closedAtBefore);

  // Resolving without clearing returned physical item custody blocks 409 ITEMS_STILL_IN_STORAGE
  const resolveFail = await whAdmin1.client.fetch(
    `/staff/order-post-closure-events/${evRow.id}/resolve`,
    { resolution_note: "Attempt resolve while item still in storage" },
    "POST",
    409,
  );
  assert.equal(resolveFail.body.error.code, "ITEMS_STILL_IN_STORAGE");

  // Re-close blocked while open event + in-storage returned item remain
  await whAdmin1.client.fetch(`/staff/orders/${ctx.orderId}/close`, {}, "POST", 409);

  // Authorize disposition/outbound completion on returned item + resolve post-closure event + re-close
  await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound' WHERE id = $1`, [ctx.itemId]);
  await whAdmin1.client.fetch(
    `/staff/order-post-closure-events/${evRow.id}/resolve`,
    { resolution_note: "Returned item re-dispatched cleanly." },
    "POST",
    200,
  );
  const reclose = await whAdmin1.client.fetch(`/staff/orders/${ctx.orderId}/close`, { note: "Re-close after return redispatch" }, "POST", 200);
  assert.equal(reclose.body.state, "closed");
  assert.equal(reclose.body.closure_mode, "reclosed_after_event");

  const seqs = (
    await pool.query<{ closure_sequence: number; closure_mode: string }>(
      `SELECT closure_sequence, closure_mode FROM order_closure_records WHERE order_id = $1 ORDER BY closure_sequence ASC`,
      [ctx.orderId],
    )
  ).rows;
  assert.equal(seqs.length, 2);
  assert.deepEqual(
    seqs.map((s) => [s.closure_sequence, s.closure_mode]),
    [
      [1, "normal_complete"],
      [2, "reclosed_after_event"],
    ],
  );
});

test("T67-4: C06/C09 post-closure report correction, chargeback dispute, and customer complaint isolation & real-resolution guard", async () => {
  const ctx = await createClosedOrderWithHandedOverShipment("C06");

  // Seed minimal published report_business_reports + report_fact_versions + report_publish_releases rows
  const brId = randomUUID();
  const fvId = randomUUID();
  const relId = randomUUID();
  const factHash = sha256(fvId);
  await pool.query(
    `INSERT INTO report_business_reports (id, report_code, org_id, order_id, order_line_id, report_kind, current_fact_version, created_by)
     VALUES ($1, $2, $3, $4, $5, 'product_inspection', 1, $6)`,
    [brId, `RB-W67-${brId.slice(0, 6).toUpperCase()}`, custA.orgId, ctx.orderId, ctx.lineId, reviewerAdmin.userId],
  );
  await pool.query(
    `INSERT INTO report_fact_versions (
       id, business_report_id, org_id, fact_version, schema_version, generator_version,
       template_semantic_version, facts, fact_hash, report_locale_set, primary_report_locale,
       locale_set_source, status, created_by
     ) VALUES ($1, $2, $3, 1, '1.0.0', '1.0.0', '1.0.0', '{}'::jsonb, $4, ARRAY['en-US'], 'en-US', 'platform_default', 'frozen', $5)`,
    [fvId, brId, custA.orgId, factHash, reviewerAdmin.userId],
  );
  await pool.query(
    `INSERT INTO report_publish_releases (
       id, org_id, business_report_id, fact_version_id, order_id, release_code, release_kind,
       delivered_locales, delivered_locale_key, fact_hash, bundle_sha256, published_variants_manifest, published_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'initial_delivery', ARRAY['en-US'], 'en-US', $7, $8, '[]'::jsonb, $9)`,
    [relId, custA.orgId, brId, fvId, ctx.orderId, `REL-W67-${relId.slice(0, 6).toUpperCase()}`, factHash, sha256(relId), reviewerAdmin.userId],
  );

  // Open report correction on closed order -> auto-records report_revision_only event
  const corCase = await transaction((db) =>
    openReportCorrectionCase(
      db,
      { id: reviewerAdmin.userId, userId: reviewerAdmin.userId, kind: "staff", roles: ["reviewer"], orgId: null, sessionId: randomUUID() },
      {
        business_report_id: brId,
        correction_kind: "editorial_errata",
        severity: "minor",
        responsibility: "customer_requested",
        reason: "Customer requested measurement label typo fix post-closure",
        scope_summary: "Measurement unit typo fix only",
      },
    ),
  );
  const corEv = (
    await pool.query<{ id: string; reopened_scope: string }>(
      `SELECT id, reopened_scope FROM order_post_closure_events WHERE order_id = $1 AND event_kind = 'report_correction'`,
      [ctx.orderId],
    )
  ).rows[0]!;
  assert.equal(corEv.reopened_scope, "report_revision_only");

  // Cannot resolve post-closure event while correction case is open
  await whAdmin1.client.fetch(
    `/staff/order-post-closure-events/${corEv.id}/resolve`,
    { resolution_note: "Premature resolve attempt" },
    "POST",
    409,
  );
  await pool.query(`UPDATE report_correction_cases SET status = 'superseded', updated_at = now() WHERE id = $1`, [corCase.case.id]);
  await whAdmin1.client.fetch(
    `/staff/order-post-closure-events/${corEv.id}/resolve`,
    { resolution_note: "Correction superseded cleanly." },
    "POST",
    200,
  );

  // Trigger post-closure Stripe dispute / chargeback via webhook-style openOrUpdateSecondaryBillingDispute
  await transaction((db) =>
    openOrUpdateSecondaryBillingDispute(
      db,
      null,
      ctx.paymentIntentId,
      {
        provider_dispute_id: `dp_w67_${randomUUID().slice(0, 8)}`,
        amount_cents: 1000,
        state: "needs_response",
      },
      primaryMerchantId,
    ),
  );
  const dispEv = (
    await pool.query<{ id: string; source_entity_id: string; reopened_scope: string }>(
      `SELECT id, source_entity_id, reopened_scope FROM order_post_closure_events WHERE order_id = $1 AND event_kind = 'payment_dispute'`,
      [ctx.orderId],
    )
  ).rows[0]!;
  assert.equal(dispEv.reopened_scope, "financial_only");

  // Physical outbound item NOT rolled back & closure record #1 intact
  const itemCustody = (await pool.query<{ custody_state: string }>(`SELECT custody_state FROM warehouse_items WHERE id = $1`, [ctx.itemId])).rows[0]!.custody_state;
  assert.equal(itemCustody, "outbound");
  await financeStaff.client.fetch(
    `/staff/order-post-closure-events/${dispEv.id}/resolve`,
    { resolution_note: "Attempt resolve while dispute active" },
    "POST",
    409,
  );
  await pool.query(`UPDATE billing_disputes SET state = 'won', updated_at = now() WHERE id = $1`, [dispEv.source_entity_id]);
  await financeStaff.client.fetch(
    `/staff/billing/disputes/${dispEv.source_entity_id}/resolve`,
    { decision: "release_freeze", reason: "Finance verified chargeback won and released freeze." },
    "POST",
    200,
  );
  await pool.query(`UPDATE tickets SET state = 'resolved', resolved_at = now() WHERE order_id = $1 AND state NOT IN ('resolved', 'closed')`, [ctx.orderId]);
  await financeStaff.client.fetch(
    `/staff/order-post-closure-events/${dispEv.id}/resolve`,
    { resolution_note: "Finance won chargeback." },
    "POST",
    200,
  );

  // Customer cannot escalate custody event kinds directly (403)
  await custA.client.fetch(
    `/orders/${ctx.orderId}/post-closure-events`,
    {
      event_kind: "shipment_return_reintake",
      reopened_scope: "disposition_only",
      summary: "Customer trying to fake return intake",
    },
    "POST",
    403,
  );
  // Customer CAN open post-closure complaint
  const cmpRes = await custA.client.fetch(
    `/orders/${ctx.orderId}/post-closure-events`,
    {
      event_kind: "customer_complaint",
      summary: "Customer reported outer stitch packaging mark",
    },
    "POST",
    201,
  );
  assert.equal(cmpRes.body.reopened_scope, "after_sales_only");
  await supportStaff.client.fetch(
    `/staff/order-post-closure-events/${cmpRes.body.id}/resolve`,
    { resolution_note: "Resolved complaint via after-sales guidance." },
    "POST",
    200,
  );

  // Re-close produces closure_sequence = 2 (reclosed_after_event)
  const reclosed = await whAdmin1.client.fetch(`/staff/orders/${ctx.orderId}/close`, { note: "All post-closure events resolved" }, "POST", 200);
  assert.equal(reclosed.body.closure_mode, "reclosed_after_event");
});

test("T67-5: C08 consumable depletion/substitution & shift handoff, closure policy MFA & bypass rejection, DB 55000 triggers, and i18n keys", async () => {
  const cEmptyId = randomUUID();
  const cSubId = randomUUID();
  await pool.query(
    `INSERT INTO packaging_consumables (id, warehouse_id, sku_code, name_zh, name_en, category, unit_cost_cents, reorder_threshold_qty, on_hand_qty, status)
     VALUES ($1, $3, 'POLY-67-EMPTY', '缺货防水袋', 'Out-of-stock Polybag', 'polybag', 80, 5, 1, 'active'),
            ($2, $3, 'POLY-67-SUB', '替代加厚防水袋', 'Substitute Polybag', 'polybag', 95, 5, 10, 'active')`,
    [cEmptyId, cSubId, wh1Id],
  );

  const recBefore = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM receivable_obligations`)).rows[0]!.cnt;
  // Consume 2 when on_hand = 1 -> 409 CONSUMABLE_OUT_OF_STOCK
  const outFail = await receiverStaff.client.fetch(
    `/staff/warehouse-consumables/${cEmptyId}/consume`,
    { mode: "consume", quantity: 2, note: "Try consume beyond on-hand" },
    "POST",
    409,
  );
  assert.equal(outFail.body.error.code, "CONSUMABLE_OUT_OF_STOCK");

  // Receiver cannot approve substitute (403); warehouse_admin substitutes -> stock decremented + ledger recorded + ZERO customer billing change
  await receiverStaff.client.fetch(
    `/staff/warehouse-consumables/${cEmptyId}/consume`,
    { mode: "substitute", quantity: 2, substitute_consumable_id: cSubId, note: "Receiver substitute" },
    "POST",
    403,
  );
  const subOk = await whAdmin1.client.fetch(
    `/staff/warehouse-consumables/${cEmptyId}/consume`,
    { mode: "substitute", quantity: 2, substitute_consumable_id: cSubId, reference_id: "PACK-W67-01", note: "Supervisor approved substitute polybag" },
    "POST",
    200,
  );
  assert.equal(subOk.body.consumable.on_hand_qty, 8);
  assert.equal(subOk.body.substituted_from_id, cEmptyId);
  const recAfter = (await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM receivable_obligations`)).rows[0]!.cnt;
  assert.equal(recAfter, recBefore);

  // Shift handoff summary surfaces low-stock consumables and unfinished warehouse queues
  const handoff = await whAdmin1.client.fetch(`/staff/warehouses/${wh1Id}/shift-handoff`);
  assert(handoff.body.queues.low_stock_consumables.some((c: { sku_code: string }) => c.sku_code === "POLY-67-EMPTY"));

  // Policy governance: non-super_admin rejected (403); allow_hard_gate_bypass:true rejected (422); allow_manual_close=false enforced
  await whAdmin1.client.fetch(`/staff/admin/order-closure-policy`, { allow_manual_close: false }, "PUT", 403);
  await superAdmin.client.fetch(`/staff/admin/order-closure-policy`, { allow_hard_gate_bypass: true }, "PUT", 422);
  const pOff = await superAdmin.client.fetch(`/staff/admin/order-closure-policy`, { allow_manual_close: false, note: "Maintenance window" }, "PUT", 200);
  assert.equal(pOff.body.allow_manual_close, false);
  await superAdmin.client.fetch(`/staff/admin/order-closure-policy`, { allow_manual_close: true, note: "Restored" }, "PUT", 200);

  // DB SQLSTATE 55000 immutability checks on order_closure_records & order_post_closure_events
  const anyClosure = (await pool.query<{ id: string }>(`SELECT id FROM order_closure_records LIMIT 1`)).rows[0]!;
  await assert.rejects(
    () => pool.query(`UPDATE order_closure_records SET note = 'tamper' WHERE id = $1`, [anyClosure.id]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM order_closure_records WHERE id = $1`, [anyClosure.id]),
    (err: { code?: string }) => err.code === "55000",
  );
  const anyEvent = (await pool.query<{ id: string }>(`SELECT id FROM order_post_closure_events WHERE status = 'resolved' LIMIT 1`)).rows[0]!;
  await assert.rejects(
    () => pool.query(`UPDATE order_post_closure_events SET status = 'open' WHERE id = $1`, [anyEvent.id]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE order_post_closure_events SET summary = 'tamper' WHERE id = $1`, [anyEvent.id]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM order_post_closure_events WHERE id = $1`, [anyEvent.id]),
    (err: { code?: string }) => err.code === "55000",
  );

  // Bilingual error localization check for all 14 Wave 67 error codes
  for (const code of [
    "UNSETTLED_ORDER_OBLIGATIONS",
    "PENDING_REFUND_BLOCKS_CLOSURE",
    "ACTIVE_DISPUTE_BLOCKS_CLOSURE",
    "PAYMENT_IN_PROGRESS_BLOCKS_CLOSURE",
    "SHIPMENT_HANDOVER_INCOMPLETE",
    "GOLDEN_BENCHMARK_TRANSFER_INCOMPLETE",
    "OPEN_POST_CLOSURE_EVENT",
    "OPEN_AFTER_SALES_TICKET",
    "INSPECTION_INCOMPLETE",
    "OPEN_REPORT_CORRECTION",
    "OPEN_SCOPE_REVISION",
    "OPEN_INSTRUCTION_REQUEST",
    "PHYSICAL_EXCEPTION_OPEN",
    "CONSUMABLE_OUT_OF_STOCK",
  ]) {
    const en = localizeErrorCode("en-US", code);
    const zh = localizeErrorCode("zh-CN", code);
    assert(en && en !== code, `Missing en-US localization for ${code}`);
    assert(zh && zh !== code, `Missing zh-CN localization for ${code}`);
  }
});
