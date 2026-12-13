import assert from "node:assert/strict";
import Stripe from "stripe";
import { historicalWaitingVersions, waitingOrder } from "./_helpers/accepted-waiting";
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
const { runStorageAccrualAndReminderCycle } = await import("../packages/core/ordinary-storage");
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");
const { reconcileStripeSecondaryBillingWebhook } = await import("../packages/core/unified-receivables");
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
      [userId, `EMP65-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW65${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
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
let whAdmin2: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let wh1Id: string;
let wh2Id: string;
let locA1Id: string;
let locVaultId: string;
let primaryMerchantId: string;
let backupMerchantId: string;
let legalEntityId: string;
let freightTemplateId: string;
let cartonTemplateId: string;
let forwarderBookId: string;
let altDomesticBookId: string;
let szRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

async function createOrderWithItems(args: {
  orgId: string;
  userId: string;
  count: number;
  orderState: "report_ready" | "action_pending";
  tag: string;
  historyDays?:15|30;
  acceptance?:"today_for_old";
}) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const historical = args.historyDays ? await waitingOrder(pool,{orderId,orgId:args.orgId,userId:args.userId,
    publicNo:"QW65"+args.tag+orderId.slice(0,6),state:args.orderState,price:8800,historyDays:args.historyDays,acceptance:args.acceptance}) : null;
  if (!historical) await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, $5, 1, 8800, 'USD', now())`,
    [orderId, args.orgId, args.userId, `QW65${args.tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, args.orderState],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, args.orgId, orderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id, args.count],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz,now()), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P65-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, wh1Id, locA1Id, superAdmin.userId,historical?.at??null],
  );
  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  for (let i = 1; i <= args.count; i++) {
    const expId = randomUUID();
    const itemId = randomUUID();
    const itemCode = `ITM65-${args.tag}-${i}-${itemId.slice(0, 4).toUpperCase()}`;
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [expId, lineId, i, JSON.stringify({ name: `Sample-${args.tag}-${i}` })],
    );
    await pool.query(
      `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', COALESCE($7::timestamptz,now()), 'physical_unit', 'assigned_to_order')`,
      [itemId, itemCode, args.orgId, pkgId, locA1Id, randomUUID(),historical?.at??null],
    );
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz,now()))`,
      [randomUUID(), args.orgId, lineId, expId, itemId,historical?.at??null],
    );
    itemIds.push(itemId);
    itemCodes.push(itemCode);
  }
  return { orderId, lineId, itemIds, itemCodes };
}

async function consolidateAndPackCartons(args: {
  customer: Awaited<ReturnType<typeof createCustomer>>;
  itemGroups: string[][];
  itemCodes: string[];
  weightsG?: number[];
  exitChannel?: "to_forwarder" | "to_domestic_address";
  addressBookId?: string;
}) {
  const allItemIds = args.itemGroups.flat();
  const planRes = await args.customer.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: allItemIds,
      exit_channel: args.exitChannel ?? "to_forwarder",
      address_book_id: args.addressBookId ?? forwarderBookId,
    },
    "POST",
    201,
  );
  const jobId = String(planRes.body.job.id);
  const dispatchBatchId = String(planRes.body.job.dispatch_batch_id);
  for (const code of args.itemCodes) {
    await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: code }, "POST", 200);
  }
  const cartonIds: string[] = [];
  for (let i = 0; i < args.itemGroups.length; i++) {
    const cRes = await whAdmin1.client.fetch(
      `/staff/packing/jobs/${jobId}/cartons`,
      {
        carton_template_id: cartonTemplateId,
        item_ids: args.itemGroups[i],
        actual_weight_g: args.weightsG?.[i] ?? 1200,
        weigh_source: "electronic_scale",
      },
      "POST",
      201,
    );
    const cId = String(cRes.body.carton.id);
    await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${cId}/seal`, {}, "POST", 200);
    cartonIds.push(cId);
  }
  const quoteRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/formal-quote`,
    { template_id: freightTemplateId },
    "POST",
    201,
  );
  return {
    jobId,
    dispatchBatchId,
    cartonIds,
    quoteRes: quoteRes.body,
    receivableIds: (quoteRes.body.receivables as Array<{ id: string }>).map((r) => r.id),
  };
}

async function deliverStripeBillingWebhook(intentId: string, amountCents: number, merchantId = primaryMerchantId) {
  const stripeEvent = {
    id: `evt_w65_${randomUUID()}`,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    type: "checkout.session.completed",
    data: {
      object: {
        id: (await pool.query<{ provider_ref: string }>(
          "SELECT provider_ref FROM billing_payment_intents WHERE id=$1", [intentId])).rows[0]!.provider_ref,
        payment_status: "paid",
        amount_total: amountCents,
        currency: "usd",
        payment_intent: `pi_w65_${randomUUID()}`,
        metadata: {
          billing_intent_id: intentId,
          merchant_instance_id: merchantId,
        },
      },
    },
  } as unknown as Parameters<typeof reconcileStripeSecondaryBillingWebhook>[1];
  return transaction((db) => reconcileStripeSecondaryBillingWebhook(db, stripeEvent, merchantId));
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

  wh1Id = randomUUID();
  wh2Id = randomUUID();
  locA1Id = randomUUID();
  locVaultId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳65账单解锁仓', 'Shenzhen W65 Release Hub', 'active', true, true, true, true),
            ($3, $4, '杭州65隔离仓', 'Hangzhou W65 Isolated Hub', 'active', true, true, true, true)`,
    [wh1Id, `WH65A-${wh1Id.slice(0, 4)}`, wh2Id, `WH65B-${wh2Id.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A65-01', 'post_inspection', 500, true, $3),
            ($2, 'V65-01', 'reference', 200, true, $3)`,
    [locA1Id, locVaultId, wh1Id],
  );

  superAdmin = await createStaff(["super_admin"], "sa-229b", [wh1Id, wh2Id], true);
  reviewerAdmin = await createStaff(["reviewer"], "rev-229b", [wh1Id], true);
  financeStaff = await createStaff(["finance", "warehouse_admin"], "fin-229b", [wh1Id], true);
  whAdmin1 = await createStaff(["warehouse_admin"], "wh1-229b", [wh1Id], true);
  whAdmin2 = await createStaff(["warehouse_admin"], "wh2-229b", [wh2Id], true);
  custA = await createCustomer("custA-229b");
  custB = await createCustomer("custB-229b");

  // Legal entity + 2 Stripe merchant instances (primary & alt) for original-merchant enforcement
  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W65-LE",
      entity_type: "company",
      public_trade_name: "QCW Wave65 HK",
      legal_name: "QCW Wave65 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W65-01",
      contact_email: "w65@qcw.test",
      service_address: "Suite 65, Hong Kong",
    },
    "POST",
    201,
  );
  legalEntityId = String(leRes.body.id);
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${legalEntityId}/activate`, { is_default_for_new_orders: true, reason: "Activate W65 LE" });

  const m1Res = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w65-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: "acct_w65_primary",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6501",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  primaryMerchantId = String(m1Res.body.id);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${primaryMerchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w65_primary" });

  const m2Res = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w65-backup",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: "acct_w65_backup",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6502",
      status: "accepting_new",
      is_primary_for_new_orders: false,
    },
    "POST",
    201,
  );
  backupMerchantId = String(m2Res.body.id);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${backupMerchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w65_backup" });

  // Publish storage policy & golden custody policy
  const spDraft = await superAdmin.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/submit`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/publish`, {}, "POST", 200);

  const second=(await superAdmin.client.fetch("/staff/admin/storage-policy",{waiting_default_days:30},"POST",201)).body;
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${second.id}/submit`,{});
  await reviewerAdmin.client.fetch(`/staff/admin/storage-policy/versions/${second.id}/publish`,{});
  await historicalWaitingVersions(pool);

  // Publish FX + freight template + carton template
  await superAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
  const frtRes = await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "W65_STD_WEIGHT",
      name_zh: "W65标准快递",
      name_en: "W65 Standard Freight",
      carrier_code: "sf_express",
      carrier_name_zh: "顺丰速运",
      carrier_name_en: "SF Express",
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
      nickname: "深圳集运W65",
      is_default_forwarder: true,
      confirmed: true,
      recipient_name: "林集运",
      contact_phone_raw: "13800138065",
      ...szRegion,
      detail_address: "机场物流园88号",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  forwarderBookId = String(fwdAddr.body.id);

  const domAddr = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "other_domestic",
      nickname: "深圳改址直收",
      confirmed: true,
      recipient_name: "王收件",
      contact_phone_raw: "13900139065",
      ...szRegion,
      detail_address: "南山区科技路99号",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  altDomesticBookId = String(domAddr.body.id);

  const tplCarton = await whAdmin1.client.fetch(
    "/staff/packing/carton-templates",
    {
      warehouse_id: wh1Id,
      code: "CTN-W65-M",
      name_zh: "W65标准箱",
      name_en: "W65 Standard Carton",
      length_cm: 40,
      width_cm: 30,
      height_cm: 25,
      tare_weight_g: 400,
      material_cost_cny_cents: 400,
      material_sell_cny_cents: 800,
      handling_sell_cny_cents: 200,
    },
    "POST",
    201,
  );
  cartonTemplateId = String(tplCarton.body.id);
});

after(async () => {
  await pool.end();
});

// ============================================================================
// T65-1 (BILL-01 / FRT-03 / SHP-01): Multi-Obligation Consolidation + Webhook Settlement -> Auto Unlock
// ============================================================================
test("T65-1 (BILL-01 / FRT-03 / SHP-01): Consolidate packed freight+handling + storage + golden renewal + scope supplement -> webhook settles & unlocks dispatch", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 2, orderState: "report_ready", tag: "T1A" });
  const o2 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "action_pending", tag: "T1B" });

  // 1. Pack & formally quote consolidated job across o1 + o2
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[o1.itemIds[0]!, o1.itemIds[1]!], [o2.itemIds[0]!]],
    itemCodes: [...o1.itemCodes, ...o2.itemCodes],
    weightsG: [1400, 900],
  });
  assert.equal(packed.receivableIds.length, 2, "Must materialize domestic_freight + packing_handling obligations");

  // Unpaid job fails verify-release with 409 UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH
  const blockedBeforePay = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/verify-release`,
    {},
    "POST",
    409,
  );
  assert.equal(blockedBeforePay.body.error.code, "UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH");

  // 2. Create additional distinct obligations: overdue_storage, golden reference_renewal & scope_addition
  const ovOb = await superAdmin.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "overdue_storage",
      currency: "USD",
      amount_cents: 450,
      order_id: o1.orderId,
      warehouse_item_id: o1.itemIds[0],
      source_ref_type: "w65_storage",
      source_ref_id: `ov-${randomUUID()}`,
      description_en: "Overdue ordinary storage for T1A",
      description_zh: "超期普通仓储费 T1A",
    },
    "POST",
    201,
  );
  const scopeOb = await superAdmin.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "scope_addition",
      currency: "USD",
      amount_cents: 1200,
      order_id: o2.orderId,
      warehouse_item_id: o2.itemIds[0],
      source_ref_type: "w65_scope",
      source_ref_id: `scp-${randomUUID()}`,
      description_en: "Customer requested additional measurement",
      description_zh: "客户追加测量服务费",
    },
    "POST",
    201,
  );

  // Also create an active Golden Sample & renewal contract payable in the SAME consolidated statement
  const gsOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T1G" });
  const gsMediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1,$2,$3,$4,'shot',$5,'image/jpeg',1024,$6,'ready',$7)`,
    [gsMediaId, custA.orgId, gsOrd.orderId, gsOrd.itemIds[0], `gs65-${gsMediaId}.jpg`, sha256(gsMediaId), whAdmin1.userId],
  );
  const cand = await superAdmin.client.fetch(
    "/staff/golden-samples/candidates",
    { item_id: gsOrd.itemIds[0], category_slug: "apparel", measurement_snapshot: { chest_width: 53.0 }, note: "W65 golden" },
    "POST",
    201,
  );
  await reviewerAdmin.client.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {}, "POST", 200);
  await whAdmin1.client.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand.body.id,
    vault_location_id: locVaultId,
    seal_code: `GS65-${cand.body.id.slice(0, 6).toUpperCase()}`,
    seal_photo_media_id: gsMediaId,
  });
  // Select initial contract and settle via server webhook, then renew in consolidated statement!
  const initCon = await custA.client.fetch(`/me/golden-samples/${cand.body.id}/contracts`, { term_days: 30, size_tier: "standard", auto_renew: false }, "POST", 201);
  const initChk = await custA.client.fetch(`/me/billing/statements/${initCon.body.billing_statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  await deliverStripeBillingWebhook(String(initChk.body.intent.id), Number(initCon.body.contract.total_fee_cents));

  const renewCon = await custA.client.fetch(`/me/golden-samples/${cand.body.id}/contracts`, { term_days: 90, size_tier: "standard", auto_renew: false }, "POST", 201);
  // Void standalone auto-generated renewal statement to consolidate its obligation into the master multi-business statement
  await superAdmin.client.fetch(`/staff/billing/statements/${renewCon.body.billing_statement.id}/cancel`, {
    reason: "Customer bundling renewal with packed dispatch + storage + scope",
    state: "cancelled",
  });
  const renewObId = String(renewCon.body.receivable_obligation.id);

  // 3. Consolidate ALL 5 obligations into 1 statement
  const allObIds = [...packed.receivableIds, String(ovOb.body.id), String(scopeOb.body.id), renewObId];
  const masterStmt = await custA.client.fetch(
    "/me/billing/statements",
    { obligation_ids: allObIds, note: "Master post-pack + storage + scope + golden renewal checkout" },
    "POST",
    201,
  );
  const totalCents = Number(masterStmt.body.statement.total_cents);
  const expectedSum = (masterStmt.body.items as Array<{ amount_cents: number }>).reduce((s, r) => s + r.amount_cents, 0);
  assert.equal(totalCents, expectedSum);
  assert.equal(masterStmt.body.items.length, 5);

  const chk = await custA.client.fetch(`/me/billing/statements/${masterStmt.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  const whRes = await deliverStripeBillingWebhook(String(chk.body.intent.id), totalCents);
  assert.equal(whRes.handled, true);
  const whOutcome = whRes.result as { reconciled_only: boolean; allocated_cents: number };
  assert.equal(whOutcome.reconciled_only, false);
  assert.equal(whOutcome.allocated_cents, totalCents);

  // 4. Verify cent-exact allocations, Golden renewal extended, dispatch_batches auto-unlocked -> 'paid', & verify-release PASS
  const allocSum = (
    await pool.query<{ s: number; cnt: number }>(
      `SELECT SUM(allocated_cents)::int AS s, count(*)::int AS cnt FROM billing_payment_allocations WHERE payment_intent_id = $1`,
      [chk.body.intent.id],
    )
  ).rows[0]!;
  assert.equal(allocSum.cnt, 5);
  assert.equal(allocSum.s, totalCents);

  const gsDetail = await custA.client.fetch(`/me/golden-samples/${cand.body.id}`);
  assert.equal(gsDetail.body.benchmark.state, "active");

  const batchAfter = (
    await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packed.dispatchBatchId])
  ).rows[0]!;
  assert.equal(batchAfter.state, "paid", "Stripe webhook settlement must automatically advance dispatch_batches to 'paid'");

  const elig = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/release-eligibility`);
  assert.equal(elig.body.eligible, true);
  assert.equal(elig.body.dispatch_batch_state, "paid");

  const verify = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 200);
  assert.equal(verify.body.eligible, true);

  // Zero internal cost leakage in customer shipment reads
  const custShips = await custA.client.fetch("/me/outbound-shipments");
  assert.equal(JSON.stringify(custShips.body).includes("cost_cny_cents"), false);
});

// ============================================================================
// T65-2 (BILL-02): Payment Links, Repack Address Change Invalidates Stale Quote/Statement, Late Webhook & Double-Pay Reconciliation
// ============================================================================
test("T65-2 (BILL-02): Signed link GET read-only -> repack+address invalidates stale quote/link -> late webhook & double-pay route to reconciliation", async () => {
  const oPack = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 2, orderState: "report_ready", tag: "T2R" });
  const packedV1 = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [oPack.itemIds],
    itemCodes: oPack.itemCodes,
    weightsG: [1100],
  });

  const stmtV1 = await custA.client.fetch(
    "/me/billing/statements",
    { obligation_ids: packedV1.receivableIds },
    "POST",
    201,
  );
  const linkV1 = await custA.client.fetch(`/me/billing/statements/${stmtV1.body.statement.id}/payment-links`, {}, "POST", 201);
  const tokenV1 = String(linkV1.body.payment_url).split("/pay/")[1]!;

  // Mail scanner GET on signed payment link is strictly read-only (does not create payment intents)
  const anon = new Client();
  const scanView = await anon.fetch(`/public/pay/${tokenV1}`);
  assert.equal(scanView.body.status, "payable");
  const intentsAfterGet = (
    await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM billing_payment_intents WHERE statement_id = $1`, [stmtV1.body.statement.id])
  ).rows[0]!.n;
  assert.equal(intentsAfterGet, 0);

  // Customer creates an intent on V1 BEFORE repack (to simulate in-flight stale attempt / late webhook)
  await anon.fetch(`/public/pay/${tokenV1}/checkout`, { provider: "stripe" }, "POST", 200);
  const staleIntentId = (
    await pool.query<{ id: string }>(
      `SELECT id FROM billing_payment_intents WHERE statement_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [stmtV1.body.statement.id],
    )
  ).rows[0]!.id;

  // Warehouse reopens pack for repack + domestic address change -> supersedes V1 quote, statement & payment link!
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packedV1.jobId}/reopen-repack`, {
    reason: "Customer requested domestic address redirect & compact box repack",
    new_address_book_id: altDomesticBookId,
  });

  const scanAfterRepack = await anon.fetch(`/public/pay/${tokenV1}`);
  assert.equal(scanAfterRepack.body.status, "superseded");
  await anon.fetch(`/public/pay/${tokenV1}/checkout`, { provider: "stripe" }, "POST", 409);

  // Late webhook arrives for the superseded V1 intent -> MUST route to reconciliation ticket and NEVER unlock dispatch!
  const lateWh = await deliverStripeBillingWebhook(staleIntentId, Number(stmtV1.body.statement.total_cents));
  const lateResult = lateWh.result as { reconciled_only: boolean; reason: string };
  assert.equal(lateResult.reconciled_only, true);
  assert(["statement_in_superseded_state", "concurrent_duplicate_payment"].includes(lateResult.reason));

  const batchStillLocked = (
    await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packedV1.dispatchBatchId])
  ).rows[0]!;
  assert.notEqual(batchStillLocked.state, "paid", "Late webhook for superseded quote must NEVER unlock dispatch");

  // Repack with higher 2600g weight -> fresh V2 quote, V2 statement, V2 payment link
  const c2Res = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packedV1.jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: oPack.itemIds, actual_weight_g: 2600, weigh_source: "electronic_scale" },
    "POST",
    201,
  );
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packedV1.jobId}/cartons/${c2Res.body.carton.id}/seal`, {}, "POST", 200);
  const q2Res = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packedV1.jobId}/formal-quote`,
    { template_id: freightTemplateId },
    "POST",
    201,
  );
  const obV2Ids = (q2Res.body.receivables as Array<{ id: string }>).map((r) => r.id);
  const stmtV2 = await custA.client.fetch("/me/billing/statements", { obligation_ids: obV2Ids }, "POST", 201);
  const totalV2 = Number(stmtV2.body.statement.total_cents);
  assert(totalV2 > Number(stmtV1.body.statement.total_cents), "Heavier repack quote V2 must reprice upward above V1");

  const chkV2A = await custA.client.fetch(`/me/billing/statements/${stmtV2.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  const intentA = String(chkV2A.body.intent.id);

  // First webhook settles V2 & unlocks dispatch; second competing canceled/late intent webhook arrives for same statement -> routes cleanly to reconciliation!
  const whA = await deliverStripeBillingWebhook(intentA, totalV2);
  assert.equal((whA.result as { reconciled_only: boolean }).reconciled_only, false);

  const competingIntentB = randomUUID();
  await pool.query(
    `INSERT INTO billing_payment_intents (
       id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id,
       currency, amount_cents, state, provider_ref, idempotency_key
     ) VALUES ($1,$2,$3,'stripe','sandbox',$4,$5,'USD',$6,'canceled',$7,$8)`,
    [competingIntentB, stmtV2.body.statement.id, custA.orgId, primaryMerchantId, legalEntityId, totalV2, `cs_comp_${competingIntentB}`, `conc:${competingIntentB}`],
  );
  const whB = await deliverStripeBillingWebhook(competingIntentB, totalV2);
  const whBRes = whB.result as { reconciled_only: boolean; reason: string };
  assert.equal(whBRes.reconciled_only, true);
  assert.equal(whBRes.reason, "concurrent_duplicate_payment");

  const reconTickets = (
    await pool.query<{ details: { reason: string } }>(
      `SELECT details FROM tickets WHERE category = 'payment_refund' AND details->>'payment_intent_id' = ANY($1::text[])`,
      [[staleIntentId, competingIntentB]],
    )
  ).rows;
  assert.equal(reconTickets.length, 2);

  const verifyV2 = await whAdmin1.client.fetch(`/staff/packing/jobs/${packedV1.jobId}/verify-release`, {}, "POST", 200);
  assert.equal(verifyV2.body.eligible, true);

  // Finding 1 regression: legitimate non-quote obligation carrying dispatch_batch_id (not in active_receivable_ids) MUST succeed at checkout & block release until paid!
  const batchAddonOb = await superAdmin.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "scope_addition",
      currency: "USD",
      amount_cents: 600,
      dispatch_batch_id: packedV1.dispatchBatchId,
      source_ref_type: "w65_batch_addon",
      source_ref_id: `baddon-${randomUUID()}`,
      description_en: "Additional carton reinforcement fee",
      description_zh: "附加纸箱加固费",
    },
    "POST",
    201,
  );
  const addonStmt = await custA.client.fetch("/me/billing/statements", { obligation_ids: [batchAddonOb.body.id] }, "POST", 201);
  const addonChk = await custA.client.fetch(`/me/billing/statements/${addonStmt.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  await deliverStripeBillingWebhook(String(addonChk.body.intent.id), Number(addonStmt.body.statement.total_cents));
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packedV1.jobId}/verify-release`, {}, "POST", 200);
});

// ============================================================================
// T65-3: Post-Payment Unbilled Accrual / New Overdue Storage Re-Locks Dispatch -> MFA Legal Waiver Unlocks
// ============================================================================
test("T65-3: Overdue storage accrual/obligation arising after pack settlement re-locks dispatch; MFA legal waiver unlocks handover", async () => {
  const o3 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T3W" });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [o3.itemIds],
    itemCodes: o3.itemCodes,
    weightsG: [950],
  });

  // Pay initial packed quote -> dispatch unlocked ('paid')
  const stmt = await custA.client.fetch("/me/billing/statements", { obligation_ids: packed.receivableIds }, "POST", 201);
  const chk = await custA.client.fetch(`/me/billing/statements/${stmt.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  await deliverStripeBillingWebhook(String(chk.body.intent.id), Number(stmt.body.statement.total_cents));
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 200);

  // Before handover completes, a new overdue storage accrual hits this remaining item -> blocks release with OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH!
  // Controlled late import: a 4.5-day expired clock and its original rate,
  // no pre-inserted charges. The release guard itself must catch up 5 cycles.
  const clockId = randomUUID();
  await pool.query(
    `INSERT INTO storage_custody_clocks (
       id,org_id,warehouse_item_id,order_id,clock_kind,status,locked_policy_snapshot,
       free_window_days,free_started_at,free_until_at
     ) VALUES ($1,$2,$3,$4,'post_report_free','free_active','{"free_days":15}'::jsonb,
               15,now()-interval '19 days 12 hours',now()-interval '4 days 12 hours')`,
    [clockId,custA.orgId,o3.itemIds[0],o3.orderId],
  );
  await pool.query(
    `INSERT INTO storage_billing_segments (
       clock_id,org_id,warehouse_item_id,billing_mode,tier_code,unit_rate_cents,quantity_units,currency,effective_from,change_reason
     ) VALUES ($1,$2,$3,'per_item','standard_apparel',50,1,'USD',now()-interval '19 days 12 hours','overdue_accrual_test')`,
    [clockId,custA.orgId,o3.itemIds[0]],
  );
  assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[clockId])).rowCount,0);

  const future=await transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[clockId],asOf:new Date(Date.now()+60*86400000)}));
  assert.equal(future.accrued_entries_created,0,"A worker cannot charge an unmarked historical paid shipment to today");
  const errAccrual = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(errAccrual.body.error.code, "OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH");
  const historic=(await pool.query(`SELECT c.status,c.accrued_cycles,c.paused_started_at,
    greatest(s.paid_at,e.at) AS original_cutoff
    FROM storage_custody_clocks c CROSS JOIN billing_statements s CROSS JOIN audit_events e
    WHERE c.id=$1 AND s.id=$2 AND e.entity_id=$3 AND e.action='issue_actual_pack_formal_quote'`,
    [clockId,stmt.body.statement.id,packed.jobId])).rows[0];
  assert.equal(historic.status,"paused_platform");
  assert.equal(historic.accrued_cycles,5);
  assert.equal(historic.paused_started_at.getTime(),historic.original_cutoff.getTime());

  // Finding 2 regression: re-lock and audit MUST commit permanently even when verify-release throws 409!
  const relockedAfter409 = (await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packed.dispatchBatchId])).rows[0]!;
  assert.equal(relockedAfter409.state, "quoted", "verify-release 409 must persist dispatch_batches re-lock outside rolled-back error");
  const relockAudits = (
    await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'outbound_dispatch_relocked' AND entity_id = $1`,
      [packed.dispatchBatchId],
    )
  ).rows[0]!.n;
  assert(relockAudits >= 1, "verify-release 409 must persist outbound_dispatch_relocked audit log");

  // Materializing the accrual creates an 'open' overdue_storage obligation and re-locks dispatch_batches -> 'quoted'
  const mat = await superAdmin.client.fetch(`/staff/billing/clocks/${clockId}/materialize-storage`, {}, "POST", 201);
  assert.equal(mat.body.net_cents,250);
  assert.equal(mat.body.accrual_count,5);
  const newOvId = String(mat.body.obligation.id);
  const errNewOb = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(errNewOb.body.error.code, "UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH");

  const relockedBatch = (await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packed.dispatchBatchId])).rows[0]!;
  assert.equal(relockedBatch.state, "quoted");

  // Staff grants MFA-verified legal waiver -> batch automatically unlocks back to 'paid'
  await financeStaff.client.fetch(
    `/staff/billing/obligations/${newOvId}/free-authorization`,
    { kind: "goodwill_waiver", reason: "Customer waited for warehouse stocktake; waive $2.50 storage fee" },
    "POST",
    200,
  );
  const unlockedBatch = (await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packed.dispatchBatchId])).rows[0]!;
  assert.equal(unlockedBatch.state, "paid");

  const okRelease = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 200);
  assert.equal(okRelease.body.eligible, true);

  for (const state of ["pending","mismatch"]) {
    await pool.query("UPDATE warehouse_items SET identity_state=$2 WHERE id=$1",[o3.itemIds[0],state]);
    const denied = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`,{},"POST",409);
    assert.equal(denied.body.error.code,"ITEM_FROZEN_OR_BLOCKED");
    await pool.query("UPDATE warehouse_items SET identity_state='identified' WHERE id=$1",[o3.itemIds[0]]);
    assert.equal((await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`,{})).body.eligible,true);
  }
  // Finding 3 regression: post-quote item quarantine MUST fail verify-release with ITEM_FROZEN_OR_BLOCKED & re-lock batch
  await pool.query(`UPDATE warehouse_items SET identity_state = 'quarantined' WHERE id = $1`, [o3.itemIds[0]]);
  const errQuar = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(errQuar.body.error.code, "ITEM_FROZEN_OR_BLOCKED");
  const batchAfterQuar = (await pool.query<{ state: string }>(`SELECT state FROM dispatch_batches WHERE id = $1`, [packed.dispatchBatchId])).rows[0]!;
  assert.equal(batchAfterQuar.state, "quoted");
});

// ============================================================================
// T65-4: Partial Handover + Chargeback Dispute + Original-Merchant Partial Refund Re-Lock
// ============================================================================
test("T65-4: Partial handover flags dispute/refund manual risk review, blocks all cross-order IDs & relocks unshipped carton", async () => {
  const oA = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T4A" });
  const oB = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T4B" });

  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [oA.itemIds, oB.itemIds],
    itemCodes: [...oA.itemCodes, ...oB.itemCodes],
    weightsG: [1000, 1000],
  });
  const stmt = await custA.client.fetch("/me/billing/statements", { obligation_ids: packed.receivableIds }, "POST", 201);
  const chk = await custA.client.fetch(`/me/billing/statements/${stmt.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  const intentId = String(chk.body.intent.id);
  const totalPaid = Number(stmt.body.statement.total_cents);
  await deliverStripeBillingWebhook(intentId, totalPaid);

  // Partial handover: Carton 1 (oA) handed over, Carton 2 (oB) still awaiting handover in warehouse
  await pool.query(`UPDATE dispatch_batch_items SET released_at = now() WHERE batch_id = $1 AND item_id = $2`, [packed.dispatchBatchId, oA.itemIds[0]]);
  await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound', location_id = NULL WHERE id = $1`, [oA.itemIds[0]]);

  // Repack after all vs remaining: verify reopen fails if zero remaining items exist later; first test dispute while oB remains!
  const disp = await financeStaff.client.fetch(
    `/staff/billing/intents/${intentId}/disputes`,
    { provider_dispute_id: `dp_w65_${randomUUID()}`, state: "needs_response", amount_cents: totalPaid },
    "POST",
    201,
  );
  assert.equal(disp.body.physical_custody_already_handed_over, true);
  assert.equal(disp.body.requires_manual_risk_review, true);

  // Both cross-order IDs (oA and oB) MUST receive payment_dispute order_blocks & batch MUST re-lock to 'quoted'
  const blocks = (
    await pool.query<{ order_id: string }>(
      `SELECT order_id FROM order_blocks WHERE reason = 'payment_dispute' AND object_key = $1 AND resolved_at IS NULL`,
      [disp.body.provider_dispute_id],
    )
  ).rows.map((r) => r.order_id);
  assert(blocks.includes(oA.orderId) && blocks.includes(oB.orderId), "Dispute must block ALL cross-order IDs in consolidated batch");

  const verifyBlocked = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(verifyBlocked.body.error.code, "DISPUTED_OBLIGATION_BLOCKS_DISPATCH");

  // A manual report is not a provider decision. Neither it nor a signed
  // close alone may make the remaining carton releasable.
  const manualWin = await financeStaff.client.fetch(
    `/staff/billing/intents/${intentId}/disputes`,
    { provider_dispute_id: disp.body.provider_dispute_id, state: "won" },
    "POST",
    409,
  );
  assert.equal(manualWin.body.error.code, "DISPUTE_STILL_OPEN");
  assert.equal((await pool.query("SELECT state FROM billing_disputes WHERE id=$1",[disp.body.id])).rows[0].state,"needs_response");
  const original=(await pool.query(`SELECT p.merchant_instance_id,p.provider_payment_intent_id,p.currency,p.amount_cents,
      p.environment,m.external_account_id FROM billing_payment_intents p JOIN merchant_instances m ON m.id=p.merchant_instance_id
    WHERE p.id=$1 AND p.confirmed_by_server AND p.provider='stripe'`,[intentId])).rows[0];
  assert.equal(original.merchant_instance_id,primaryMerchantId);
  assert.equal(original.environment,"sandbox");
  assert.equal(original.external_account_id,"acct_w65_primary");
  assert.equal(original.currency,"USD");
  assert.equal(original.amount_cents,totalPaid);
  assert.match(original.provider_payment_intent_id,/^pi_w65_/);
  const secret="whsec_w65_local_"+randomUUID();
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${primaryMerchantId}/secrets`,
    {secret_name:"webhook_secret",secret_value:secret});
  const eventId="evt_w65_closed_"+randomUUID();
  const payload=JSON.stringify({id:eventId,type:"charge.dispute.closed",account:original.external_account_id,
    created:Math.floor(Date.now()/1000),livemode:false,data:{object:{
      id:disp.body.provider_dispute_id,payment_intent:original.provider_payment_intent_id,
      amount:totalPaid,currency:"usd",status:"won",metadata:{billing_intent_id:intentId,merchant_instance_id:primaryMerchantId},
    }}});
  const path="/webhooks/stripe/stripe-w65-primary";
  const demo=process.env.QCW_DEMO;
  try {
    // The production transport verifier is disabled in demo mode. Exercise
    // only the in-process callback with the fixture's sandbox signing key.
    process.env.QCW_DEMO="0";
    for(let i=0;i<2;i++) {
      const req=new Request(appOrigin+"/api/v1"+path,{method:"POST",body:payload,headers:{
        "content-type":"application/json","stripe-signature":Stripe.webhooks.generateTestHeaderString({payload,secret}),
      }});
      const response=await handle(req,path);
      assert.equal(response.status,200,await response.text());
    }
  } finally {process.env.QCW_DEMO=demo;}
  assert.equal((await pool.query(`SELECT 1 FROM payment_events WHERE event_id=$1 AND merchant_instance_id=$2
    AND external_account_id=$3 AND environment='sandbox' AND processed_at IS NOT NULL`,
    [eventId,primaryMerchantId,original.external_account_id])).rowCount,1);
  assert.equal((await pool.query("SELECT state FROM billing_disputes WHERE id=$1",[disp.body.id])).rows[0].state,"won");
  const stillHeld=await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`,{},"POST",409);
  assert.equal(stillHeld.body.error.code,"DISPUTED_OBLIGATION_BLOCKS_DISPATCH");
  // A fresh, authorized MFA release is still required after a verified win.
  await superAdmin.client.fetch(
    `/staff/billing/disputes/${disp.body.id}/resolve`,
    { decision: "release_freeze", reason: "Issuer closed chargeback in merchant favor" },
    "POST",
    200,
  );
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 200);

  // Original-merchant refund guard: wrong backupMerchantId -> 409 ORIGINAL_MERCHANT_REQUIRED
  await financeStaff.client.fetch(
    `/staff/billing/intents/${intentId}/refunds`,
    { amount_cents: 100, target_merchant_instance_id: backupMerchantId, reason: "Wrong merchant attempt" },
    "POST",
    409,
  );

  // Original-merchant partial refund -> sets handed_over risk flag; approval/execution re-locks Carton 2 ('REFUNDED_OBLIGATION_BLOCKS_DISPATCH')
  const refReq = await financeStaff.client.fetch(
    `/staff/billing/intents/${intentId}/refunds`,
    { amount_cents: 100, target_merchant_instance_id: primaryMerchantId, reason: "Partial goodwill freight refund" },
    "POST",
    201,
  );
  assert.equal(refReq.body.refund.physical_custody_already_handed_over, true);
  assert.equal(refReq.body.refund.requires_manual_risk_review, true);
  // This historical fixture records terminal custody but no genuine shipment
  // time or parcel. Preserve its warning without inventing that evidence.
  const historical = (await superAdmin.client.fetch("/staff/billing/refunds")).body.refunds
    .find((r: { id: string }) => r.id === refReq.body.refund.id);
  assert.equal(historical.handover_summary.coverage, "unknown");
  assert.equal(historical.handover_summary.shipment_count, null);
  assert.equal(historical.handover_summary.latest_handover_at, null);

  await superAdmin.client.fetch(
    `/staff/billing/refunds/${refReq.body.refund.id}/decision`,
    { decision: "approve", revision: 1, reason: "Finance second-person approval for partial freight refund" },
    "POST",
    200,
  );

  const afterApprove = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(afterApprove.body.error.code, "REFUNDED_OBLIGATION_BLOCKS_DISPATCH");

  // Deliver Stripe refund.updated ('succeeded') webhook -> transitions obligation to 'partially_refunded' & keeps dispatch re-locked
  const refundWebhook = {
    id: `evt_ref_w65_${randomUUID()}`,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    type: "refund.updated",
    data: {
      object: {
        id: `re_w65_${randomUUID()}`,
        amount: Number(refReq.body.refund.amount_cents),
        currency: String(refReq.body.refund.currency).toLowerCase(),
        status: "succeeded",
        payment_intent: (
          await pool.query<{ provider_payment_intent_id: string }>(`SELECT provider_payment_intent_id FROM billing_payment_intents WHERE id = $1`, [intentId])
        ).rows[0]!.provider_payment_intent_id,
        metadata: { billing_refund_id: String(refReq.body.refund.id) },
      },
    },
  } as unknown as Parameters<typeof reconcileStripeSecondaryBillingWebhook>[1];
  await transaction((db) => reconcileStripeSecondaryBillingWebhook(db, refundWebhook, primaryMerchantId));
  const refundDate = (await pool.query<{ succeeded_at: Date }>(
    "SELECT succeeded_at FROM billing_refunds WHERE id=$1", [refReq.body.refund.id],
  )).rows[0]!;
  assert.equal(refundDate.succeeded_at.valueOf(), refundWebhook.created * 1000);

  const afterRefundWebhook = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(afterRefundWebhook.body.error.code, "REFUNDED_OBLIGATION_BLOCKS_DISPATCH");

  // Handing over Carton 2 removes all remaining un-handed-over items -> reopen-repack MUST fail with 409 INVALID_STATE
  await pool.query(`UPDATE dispatch_batch_items SET released_at = now() WHERE batch_id = $1 AND item_id = $2`, [packed.dispatchBatchId, oB.itemIds[0]]);
  await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound', location_id = NULL WHERE id = $1`, [oB.itemIds[0]]);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/reopen-repack`, { reason: "Attempt reopen after full handover" }, "POST", 409);

  // Finding 5 regression: direct 'lost' chargeback without prior open dispute MUST freeze obligations, insert order_blocks & re-lock dispatch
  const oLost = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T4L" });
  const packedLost = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [oLost.itemIds],
    itemCodes: oLost.itemCodes,
    weightsG: [900],
  });
  const stmtLost = await custA.client.fetch("/me/billing/statements", { obligation_ids: packedLost.receivableIds }, "POST", 201);
  const chkLost = await custA.client.fetch(`/me/billing/statements/${stmtLost.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  await deliverStripeBillingWebhook(String(chkLost.body.intent.id), Number(stmtLost.body.statement.total_cents));
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packedLost.jobId}/verify-release`, {}, "POST", 200);

  await financeStaff.client.fetch(
    `/staff/billing/intents/${chkLost.body.intent.id}/disputes`,
    { provider_dispute_id: `dp_lost_${randomUUID()}`, state: "lost", amount_cents: Number(stmtLost.body.statement.total_cents) },
    "POST",
    201,
  );
  const lostBlocked = await whAdmin1.client.fetch(`/staff/packing/jobs/${packedLost.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(lostBlocked.body.error.code, "DISPUTED_OBLIGATION_BLOCKS_DISPATCH");
});

// ============================================================================
// T65-5: Tenant/Warehouse Isolation, Zero-Price Prohibition & Bilingual Error Codes
// ============================================================================
test("T65-5: Cross-warehouse 403, cross-tenant 403, no-fake-zero guard & bilingual Wave 65 error keys", async () => {
  const o5 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T5I" });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [o5.itemIds],
    itemCodes: o5.itemCodes,
    weightsG: [800],
  });

  // Cross-warehouse isolation (whAdmin2 only scoped to wh2Id)
  await whAdmin2.client.fetch(`/staff/packing/jobs/${packed.jobId}/release-eligibility`, undefined, "GET", 403);
  await whAdmin2.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 403);

  // Cross-tenant consolidation / statement isolation
  await custB.client.fetch(
    "/me/billing/statements",
    { obligation_ids: packed.receivableIds },
    "POST",
    403,
  );

  // No-fake-zero guard: wiping active_receivable_ids without verified $0 prepaid label cannot unlock
  await pool.query(`UPDATE outbound_pick_pack_jobs SET active_receivable_ids = '{}'::uuid[] WHERE id = $1`, [packed.jobId]);
  const noFakeZero = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`, {}, "POST", 409);
  assert.equal(noFakeZero.body.error.code, "MISSING_DISPATCH_OBLIGATIONS");

  // Bilingual check for all 6 new error codes
  for (const code of [
    "UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH",
    "OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH",
    "DISPUTED_OBLIGATION_BLOCKS_DISPATCH",
    "REFUNDED_OBLIGATION_BLOCKS_DISPATCH",
    "STALE_PACK_QUOTE_SUPERSEDED",
    "PACKING_OR_QUOTE_NOT_READY",
  ]) {
    const en = localizeErrorCode(code, "en-US");
    const zh = localizeErrorCode(code, "zh-CN");
    assert(en.length > 8 && en !== code, `Missing en-US localization for ${code}`);
    assert(zh.length > 6 && zh !== code, `Missing zh-CN localization for ${code}`);
  }
});

test("T65-6: original clock → missed worker → quote storage once → consolidated settlement → no platform billing", async () => {
  const order = await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"T6W",historyDays:30});
  const [item] = order.itemIds;
  const clock = (await whAdmin1.client.fetch(`/staff/warehouse/items/${item}/waiting-clock`,{
    order_id:order.orderId,order_line_id:order.lineId,free_days_override:30,
    reason:"Confirmed supplier waiting window",started_at:new Date(Date.now()-30.5*86400000).toISOString(),
  },"POST",201)).body;
  const packed = await consolidateAndPackCartons({customer:custA,itemGroups:[order.itemIds],itemCodes:order.itemCodes});
  const storage = packed.quoteRes.receivables.filter((o:{purpose:string})=>o.purpose==="overdue_storage");
  assert.equal(storage.length,1);
  assert.equal(storage[0].amount_cents,25);
  assert(!packed.quoteRes.job.active_receivable_ids.includes(storage[0].id));
  const read = async () => (await pool.query("SELECT * FROM storage_custody_clocks WHERE id=$1",[clock.id])).rows[0];
  const quoted = await read();
  assert.equal(quoted.clock_kind,"customer_waiting");
  assert.equal(quoted.status,"overdue_accruing");
  assert.equal(quoted.free_window_days,30);
  assert.equal(quoted.locked_policy_snapshot.policy_version,"TEST-HISTORY-30");
  assert.equal(quoted.free_started_at.toISOString(),new Date(clock.free_started_at).toISOString());
  assert.deepEqual(quoted.locked_policy_snapshot,clock.locked_policy_snapshot);
  assert.equal(quoted.accrued_cycles,1);
  assert.equal(quoted.accrued_gross_cents,25);
  for (const action of ["stop_cancelled","stop_dispatched"]) {
    const fake = await whAdmin1.client.fetch(`/staff/storage/clocks/${clock.id}/transition`,{
      action,reason:"Quoted but still in warehouse custody",
    },"POST",409);
    assert.equal(fake.body.error.code,"STORAGE_CLOCK_INVALID_STATE");
  }
  assert.deepEqual(await read(),quoted);
  const storagePath = `/staff/billing/clocks/${clock.id}/materialize-storage`;
  const repeat = await Promise.all([0,1].map(()=>superAdmin.client.fetch(storagePath,{},"POST",201)));
  assert(repeat.every(r=>!r.body.created));
  assert.equal((await pool.query("SELECT 1 FROM receivable_obligation_sources WHERE obligation_id=$1",[storage[0].id])).rowCount,1);
  const stmt = await custA.client.fetch("/me/billing/statements",{obligation_ids:packed.receivableIds},"POST",201);
  const check = await custA.client.fetch(`/me/billing/statements/${stmt.body.statement.id}/checkout`,{provider:"stripe"});
  await deliverStripeBillingWebhook(check.body.intent.id,Number(stmt.body.statement.total_cents));
  const paid = await read();
  assert.equal(paid.status,"paused_platform");
  assert(paid.paused_started_at);
  await Promise.all([
    transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[clock.id],asOf:new Date(Date.now()+60*86400000)})),
    whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`,{}),
  ]);
  assert.deepEqual(await read(),paid);
  const batch = (await pool.query("SELECT * FROM dispatch_batches WHERE id=$1",[packed.dispatchBatchId])).rows[0];
  assert.equal(batch.state,"paid");
  const reject = await custA.client.fetch(`/dispatch-batches/${batch.id}/amend`,
    {revision:batch.revision,remove_item_ids:[item],reason:"Cannot erase settled records"},"POST",409);
  assert.equal(reject.body.error.code,"DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID");
  assert.deepEqual(await read(),paid);
  const events = (await pool.query(`SELECT metadata->>'phase' AS phase FROM storage_clock_events
     WHERE clock_id=$1 AND metadata->>'source'='outbound_dispatch' ORDER BY id`,[clock.id])).rows;
  assert.deepEqual(events.map(e=>e.phase),["packing","customer","handover"]);
});

test("T65-7: customer withdrawal releases real item locks, preserves manual delay and reuses the exact remaining term", async () => {
  const o = await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:2,orderState:"report_ready",tag:"T7W",historyDays:15});
  const [a,b] = await Promise.all(o.itemIds.map(async item => (await whAdmin1.client.fetch(
    `/staff/warehouse/items/${item}/waiting-clock`,{order_id:o.orderId,reason:"Customer waiting for supplier",
      started_at:new Date(Date.now()-10*86400000).toISOString(),free_days_override:15},"POST",201)).body));
  await whAdmin1.client.fetch(`/staff/storage/clocks/${b.id}/transition`,{action:"pause_platform_delay",reason:"Unrelated QA hold"});
  const read = async (id:string) => (await pool.query("SELECT * FROM storage_custody_clocks WHERE id=$1",[id])).rows[0];
  const before = await read(b.id);
  const submit = async () => (await custA.client.fetch("/me/dispatch/consolidate",{
    item_ids:o.itemIds,exit_channel:"to_forwarder",address_book_id:forwarderBookId,
  },"POST",201)).body;
  for (let i=0;i<2;i++) {
    const plan = await submit();
    const held = await read(a.id);
    assert.equal(held.status,"paused_platform");
    assert.deepEqual(await read(b.id),before);
    const blocked = await whAdmin1.client.fetch(`/staff/storage/clocks/${a.id}/transition`,
      {action:"resume_from_platform_pause",reason:"Must not bypass the active dispatch"},"POST",409);
    assert.equal(blocked.body.error.code,"STORAGE_CLOCK_INVALID_STATE");
    const run = await transaction(db=>runStorageAccrualAndReminderCycle(db,{
      clockIds:[a.id,b.id],asOf:new Date(Date.now()+45*86400000),
    }));
    assert.equal(run.accrued_total_cents,0);
    const path = `/dispatch-batches/${plan.dispatch_batch_id}/amend`;
    const input = {revision:1,remove_item_ids:o.itemIds,reason:"Customer cancelled unquoted request"};
    const key = randomUUID();
    await custA.client.fetch(path,input,"POST",200,key);
    await custA.client.fetch(path,input,"POST",200,key);
    const resumed = await read(a.id);
    assert.equal(resumed.status,"waiting_free");
    assert.equal(resumed.free_started_at.toISOString(),new Date(a.free_started_at).toISOString());
    assert.equal(resumed.free_window_days,15);
    assert.equal(resumed.paused_started_at,null);
    assert.deepEqual(await read(b.id),before);
    const e = (await pool.query(`SELECT effective_at FROM storage_clock_events
      WHERE clock_id=$1 AND metadata->>'batch_id'=$2 ORDER BY id`,[a.id,plan.dispatch_batch_id])).rows;
    assert.equal(e.length,2);
    assert.equal(resumed.free_until_at.getTime()-e[1].effective_at.getTime(),held.free_until_at.getTime()-e[0].effective_at.getTime());
    assert.equal((await pool.query("SELECT status FROM outbound_pick_pack_jobs WHERE id=$1",[plan.job.id])).rows[0].status,"cancelled");
  }
});

test("T65-8: legacy quote and payment freeze at verified receipt; unpaid storage and impossible history block custody release", async () => {
  const o = await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"T8W",historyDays:15});
  const [item] = o.itemIds;
  const clock = (await whAdmin1.client.fetch(`/staff/warehouse/items/${item}/waiting-clock`,{
    order_id:o.orderId,order_line_id:o.lineId,free_days_override:15,
    reason:"Accepted supplier delay",started_at:new Date(Date.now()-15.5*86400000).toISOString(),
  },"POST",201)).body;
  const read = async () => (await pool.query("SELECT * FROM storage_custody_clocks WHERE id=$1",[clock.id])).rows[0];
  const terms = (await pool.query("SELECT id FROM terms_versions WHERE kind='terms' AND effective_at<=now() ORDER BY effective_at DESC,id LIMIT 1")).rows[0];
  const disp = (await custA.client.fetch("/me/dispositions",{
    item_id:item,order_id:o.orderId,action:"to_forwarder",address_book_id:forwarderBookId,terms_version_id:terms.id,
  },"POST",201)).body;
  const b = (await custA.client.fetch("/dispatch-batches",{disposition_ids:[disp.id]},"POST",201)).body;
  const confirmed = (await custA.client.fetch(`/dispatch-batches/${b.batch_id}/confirm`,{revision:b.revision})).body;
  assert.equal((await read()).status,"paused_platform");
  const quote = (await whAdmin1.client.fetch(`/staff/freight/batches/${b.batch_id}/quote`,{
    revision:confirmed.revision,template_id:freightTemplateId,parcels:[{item_ids:[item],weight_kg:"1.51"}],
    address_snapshot_id:(await pool.query("SELECT address_snapshot_id FROM dispatch_batches WHERE id=$1",[b.batch_id])).rows[0].address_snapshot_id,
  },"POST",201)).body;
  assert.equal((await read()).status,"overdue_accruing");
  assert.equal((await custA.client.fetch(`/quotes/${quote.quote_id}`)).body.unified_dispatch_billing,false);
  const charge = (await custA.client.fetch(`/quotes/${quote.quote_id}/accept`,{revision:quote.revision})).body;
  const pay = (await custA.client.fetch(`/charges/${charge.charge_item_id}/checkout`,{quote_revision:quote.revision})).body;
  await custA.client.fetch(`/checkout/demo/${pay.attempt_id}`,{});
  const paid = await read();
  assert.equal(paid.status,"paused_platform");
  assert.equal(paid.accrued_gross_cents,25);
  const run = await transaction(db=>runStorageAccrualAndReminderCycle(db,{
    clockIds:[clock.id],asOf:new Date(Date.now()+60*86400000),
  }));
  assert.equal(run.accrued_entries_created,0);
  const [packPhoto,evidence] = [randomUUID(),randomUUID()];
  for(const id of [packPhoto,evidence]) {
    await pool.query(
      `INSERT INTO media_assets (id,org_id,uploaded_by,kind,status,object_key,mime,size_bytes,sha256)
       VALUES ($1,$2,$3,'dispatch','ready',$4,'image/jpeg',1024,$5)`,
      [id,custA.orgId,whAdmin1.userId,"dispatch/"+id+".jpg",sha256(id)]);
  }
  const sh = (await whAdmin1.client.fetch(`/staff/dispatch-batches/${b.batch_id}/parcels`,{
    revision:quote.revision+1,quote_id:quote.quote_id,item_ids:[item],weight_g:1510,packed_media_ids:[packPhoto],
  },"POST",201)).body;
  const path = `/staff/shipments/${sh.shipment_id}/handover`;
  const scan = {revision:sh.revision,item_ids:[item],carrier_code:"yto",tracking_no:"YTO650000123456",
    evidence_ids:[evidence],handed_at:new Date().toISOString()};
  const raw = await whAdmin1.client.fetch(path,scan,"POST",409);
  assert.equal(raw.body.error.code,"OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH");
  const mat = await superAdmin.client.fetch(`/staff/billing/clocks/${clock.id}/materialize-storage`,{},"POST",201);
  const unpaid = await whAdmin1.client.fetch(path,scan,"POST",409);
  assert.equal(unpaid.body.error.code,"UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH");
  await financeStaff.client.fetch(`/staff/billing/obligations/${mat.body.obligation.id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Approved storage service exemption"});
  const tooEarly = await whAdmin1.client.fetch(path,{...scan,handed_at:new Date(Date.now()-86400000).toISOString()},"POST",422);
  assert.equal(tooEarly.body.error.code,"HANDOVER_TIME_INVALID");
  const beforeWaiver = await whAdmin1.client.fetch(path,scan,"POST",422);
  assert.equal(beforeWaiver.body.error.code,"HANDOVER_TIME_INVALID");
  assert.deepEqual(await read(),paid);
  await pool.query("UPDATE warehouse_items SET identity_state='mismatch' WHERE id=$1",[item]);
  const changed = await whAdmin1.client.fetch(path,{...scan,handed_at:new Date().toISOString()},"POST",409);
  assert.equal(changed.body.error.code,"ITEM_FROZEN_OR_BLOCKED");
  await pool.query("UPDATE warehouse_items SET identity_state='identified' WHERE id=$1",[item]);
  const actual = new Date().toISOString();
  const key = randomUUID();
  await whAdmin1.client.fetch(path,{...scan,handed_at:actual},"POST",200,key);
  await whAdmin1.client.fetch(path,{...scan,handed_at:actual},"POST",200,key);
  const final = await read();
  assert.equal(final.status,"dispatched_stopped");
  assert.equal(final.stopped_at.toISOString(),actual);
  assert.equal(final.accrued_gross_cents,25);
  assert.equal((await pool.query("SELECT 1 FROM storage_clock_events WHERE clock_id=$1 AND event_type='stop_dispatched'",[clock.id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM storage_billing_segments WHERE clock_id=$1 AND effective_to IS NULL",[clock.id])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM warehouse_items WHERE id=$1 AND storage_until IS NULL AND custody_state='outbound'",[item])).rowCount,1);
});

// Create a synthetic LEGACY checkout using the real request and five-mode
// quote chain. Import the missing historical clock only at the boundary under
// test: no fabricated fee, no deletion of immutable events, no provider call.
async function legacyCheckoutFixture(amended:boolean) {
  const o=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:amended?"T9A":"T9B",historyDays:15});
  const [item]=o.itemIds;
  const terms=(await pool.query("SELECT id FROM terms_versions WHERE kind='terms' AND effective_at<=now() ORDER BY effective_at DESC,id LIMIT 1")).rows[0];
  const disp=(await custA.client.fetch("/me/dispositions",{
    item_id:item,order_id:o.orderId,action:"to_forwarder",address_book_id:forwarderBookId,terms_version_id:terms.id,
  },"POST",201)).body;
  const batch=(await custA.client.fetch("/dispatch-batches",{disposition_ids:[disp.id]},"POST",201)).body;
  const id=batch.batch_id;
  const confirmed=(await custA.client.fetch(`/dispatch-batches/${id}/confirm`,{revision:batch.revision})).body;
  let rev=confirmed.revision;
  if (amended) {
    rev=(await custA.client.fetch(`/dispatch-batches/${id}/amend`,{
      revision:rev,address_book_id:forwarderBookId,reason:"Customer changed the historical shipping instructions",
    })).body.revision;
  }
  const quote=(await whAdmin1.client.fetch(`/staff/freight/batches/${id}/quote`,{
    revision:rev,template_id:freightTemplateId,parcels:[{item_ids:[item],weight_kg:"1.51"}],
    address_snapshot_id:(await pool.query("SELECT address_snapshot_id FROM dispatch_batches WHERE id=$1",[id])).rows[0].address_snapshot_id,
  },"POST",201)).body;
  const charge=(await custA.client.fetch(`/quotes/${quote.quote_id}/accept`,{revision:quote.revision})).body;
  const pay=(await custA.client.fetch(`/charges/${charge.charge_item_id}/checkout`,{quote_revision:quote.revision})).body;
  const [photo,evidence]=[randomUUID(),randomUUID()];
  for (const mid of [photo,evidence]) await pool.query(
    `INSERT INTO media_assets (id,org_id,uploaded_by,kind,status,object_key,mime,size_bytes,sha256)
     VALUES ($1,$2,$3,'dispatch','ready',$4,'image/jpeg',1024,$5)`,
    [mid,custA.orgId,whAdmin1.userId,"dispatch/"+mid+".jpg",sha256(mid)]);
  const pack=(expected=201)=>whAdmin1.client.fetch(`/staff/dispatch-batches/${id}/parcels`,{
    revision:quote.revision+1,quote_id:quote.quote_id,item_ids:[item],weight_g:1510,packed_media_ids:[photo],
  },"POST",expected);
  const importClock=async ()=>(await whAdmin1.client.fetch(`/staff/warehouse/items/${item}/waiting-clock`,{
    order_id:o.orderId,order_line_id:o.lineId,free_days_override:15,
    reason:"Historical waiting period with an original service date",started_at:new Date(Date.now()-15.5*86400000).toISOString(),
  },"POST",201)).body;
  return {id,item,attempt:pay.attempt_id,chargeId:charge.charge_item_id,evidence,pack,importClock};
}

async function legacyStripeReceiptTwice(attempt:string) {
  const {stripeEvent}=await import("../packages/core/payments");
  const p=(await pool.query("SELECT * FROM payments WHERE id=$1",[attempt])).rows[0];
  assert.equal(p.environment,"sandbox");
  const e={
    id:"evt_w65_"+randomUUID(),type:"checkout.session.completed",created:Math.floor(Date.now()/1000),livemode:false,
    data:{object:{
      id:"cs_test_w65_"+randomUUID(),payment_status:"paid",amount_total:p.amount_cents,currency:"usd",
      payment_intent:"pi_w65_"+randomUUID(),
      metadata:{payment_id:attempt,charge_item_id:p.charge_item_id,org_id:custA.orgId,merchant_instance_id:p.merchant_instance_id},
    }},
  } as unknown as Parameters<typeof stripeEvent>[1];
  // Start after transport verification, exercising the actual merchant event
  // journal and application transaction, not a live provider or a fake HTTP ACK.
  for (let n=0;n<2;n++) {
    assert.deepEqual(await transaction(db=>stripeEvent(db,e,{merchantInstanceId:p.merchant_instance_id,environment:"sandbox"})),{received:true});
  }
  assert.equal((await pool.query("SELECT 1 FROM payment_events WHERE event_id=$1 AND processed_at IS NOT NULL AND merchant_instance_id=$2",
    [e.id,p.merchant_instance_id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM payments WHERE charge_item_id=$1 AND state='succeeded' AND funds_received_at IS NOT NULL",
    [p.charge_item_id])).rowCount,1);
}

test("T65-9: ambiguous pre-upgrade intervals hold custody, never lose a verified receipt or charge the post-payment wait",async()=>{
  const f=await legacyCheckoutFixture(true);
  const c=await f.importClock();
  await legacyStripeReceiptTwice(f.attempt);
  assert.equal((await pool.query("SELECT applied_payment_id FROM charge_items WHERE id=$1",[f.chargeId])).rows[0].applied_payment_id,f.attempt);
  assert.equal((await pool.query("SELECT state FROM dispatch_batches WHERE id=$1",[f.id])).rows[0].state,"paid");
  assert.equal((await pool.query("SELECT 1 FROM audit_events WHERE entity_id=$1 AND action='dispatch_storage_review_required' AND after->>'payment_id'=$2",
    [f.id,f.attempt])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM outbox_events WHERE type='payment.confirmed' AND payload->>'charge_id'=$1",[f.chargeId])).rowCount,1);
  assert.equal((await f.pack(409)).body.error.code,"HANDOVER_EVIDENCE_REQUIRED");
  const worker=await transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[c.id],asOf:new Date(Date.now()+45*86400000)}));
  assert.equal(worker.accrued_entries_created,0);
  assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[c.id])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM storage_clock_events WHERE clock_id=$1 AND metadata->>'source'='outbound_dispatch'",[c.id])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM shipments WHERE batch_id=$1",[f.id])).rowCount,0);
  assert.equal((await pool.query("SELECT custody_state FROM warehouse_items WHERE id=$1",[f.item])).rows[0].custody_state,"stored");
});

test("T65-10: legacy already-packed shipment, no markers: preserve historic accrual on 409, authorize then release once",async()=>{
  const f=await legacyCheckoutFixture(false);
  await custA.client.fetch(`/checkout/demo/${f.attempt}`,{});
  const sh=(await f.pack()).body;
  const c=await f.importClock();
  const read=async ()=>(await pool.query("SELECT * FROM storage_custody_clocks WHERE id=$1",[c.id])).rows[0];
  const receipt=(await pool.query("SELECT funds_received_at FROM payments WHERE id=$1",[f.attempt])).rows[0].funds_received_at;
  const path=`/staff/shipments/${sh.shipment_id}/handover`;
  const key=randomUUID();
  const scan={revision:sh.revision,item_ids:[f.item],carrier_code:"yto",tracking_no:"YTO650000123499",
    evidence_ids:[f.evidence],handed_at:new Date().toISOString()};
  assert.equal((await pool.query("SELECT 1 FROM storage_clock_events WHERE clock_id=$1 AND metadata->>'source'='outbound_dispatch'",[c.id])).rowCount,0);
  const denied=await whAdmin2.client.fetch(path,scan,"POST",403);
  assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.equal((await read()).accrued_cycles,0);
  for (let n=0;n<2;n++) {
    const raw=await whAdmin1.client.fetch(path,scan,"POST",409,key);
    assert.equal(raw.body.error.code,"OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH");
    const clock=await read();
    assert.equal(clock.status,"paused_platform");
    assert.equal(clock.paused_started_at.getTime(),receipt.getTime());
    assert.equal(clock.accrued_gross_cents,25);
    assert.equal(clock.accrued_cycles,1);
    assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[c.id])).rowCount,1);
    assert.equal((await pool.query("SELECT 1 FROM idempotency_keys WHERE key=$1",[key])).rowCount,0);
    assert.equal((await pool.query("SELECT state FROM shipments WHERE id=$1",[sh.shipment_id])).rows[0].state,"packed");
    assert.equal((await pool.query("SELECT 1 FROM tracking_records WHERE shipment_id=$1",[sh.shipment_id])).rowCount,0);
    assert.equal((await pool.query("SELECT shipment_id FROM media_assets WHERE id=$1",[f.evidence])).rows[0].shipment_id,null);
  }
  const events=(await pool.query("SELECT metadata->>'phase' AS phase FROM storage_clock_events WHERE clock_id=$1 AND metadata->>'source'='outbound_dispatch' ORDER BY id",[c.id])).rows;
  assert.deepEqual(events.map(r=>r.phase),["packing","customer","handover"]);
  const mat=await superAdmin.client.fetch(`/staff/billing/clocks/${c.id}/materialize-storage`,{},"POST",201);
  assert.equal(mat.body.net_cents,25);
  assert.equal(mat.body.accrual_count,1);
  assert.equal((await whAdmin1.client.fetch(path,scan,"POST",409,key)).body.error.code,"UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH");
  await financeStaff.client.fetch(`/staff/billing/obligations/${mat.body.obligation.id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Original cycle approved for exemption"});
  const ready={...scan,handed_at:new Date().toISOString()};
  await whAdmin1.client.fetch(path,ready,"POST",200,key);
  await whAdmin1.client.fetch(path,ready,"POST",200,key);
  assert.equal((await read()).status,"dispatched_stopped");
  assert.equal((await pool.query("SELECT 1 FROM tracking_records WHERE shipment_id=$1",[sh.shipment_id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[c.id])).rowCount,1);
});

test("T65-11: packed jobs have one billing source; historic overlapping payment is reconciled, never applied twice",async()=>{
  const o=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"T11"});
  const packed=await consolidateAndPackCartons({customer:custA,itemGroups:[o.itemIds],itemCodes:o.itemCodes});
  const quoteId=packed.quoteRes.quote.quote_id;
  const q=(await pool.query("SELECT * FROM dispatch_quote_versions WHERE id=$1",[quoteId])).rows[0];
  const {pendingDispatchQuote}=await import("../packages/core/dispatch");
  assert.equal((await custA.client.fetch(`/quotes/${quoteId}`)).body.unified_dispatch_billing,true);
  assert.equal((await pool.query(`SELECT 1 FROM dispatch_quote_versions q JOIN dispatch_batches b ON b.id=q.batch_id
    WHERE q.id=$1 AND ${pendingDispatchQuote}`,[quoteId])).rowCount,0);
  const accept=await custA.client.fetch(`/quotes/${quoteId}/accept`,{revision:q.revision},"POST",409);
  assert.equal(accept.body.error.code,"DISPATCH_UNIFIED_BILLING_REQUIRED");
  assert.equal((await pool.query("SELECT accepted_at FROM dispatch_quote_versions WHERE id=$1",[quoteId])).rows[0].accepted_at,null);
  assert.equal((await pool.query("SELECT 1 FROM charge_items WHERE dispatch_quote_id=$1",[quoteId])).rowCount,0);
  // Recreate a pre-upgrade duplicate obligation and later an already-issued
  // attempt solely as historical input. No checkout attempt may be created.
  const duplicate=(await pool.query(`INSERT INTO charge_items(org_id,purpose,dispatch_quote_id,amount_cents,currency,snapshot)
    VALUES ($1,'dispatch',$2,$3,'USD',$4) RETURNING id`,[custA.orgId,quoteId,q.amount_cents,q.snapshot])).rows[0].id;
  const checkout=await custA.client.fetch(`/charges/${duplicate}/checkout`,{quote_revision:q.revision},"POST",409);
  assert.equal(checkout.body.error.code,"DISPATCH_UNIFIED_BILLING_REQUIRED");
  assert.equal((await pool.query("SELECT 1 FROM payments WHERE charge_item_id=$1",[duplicate])).rowCount,0);
  const attempt=randomUUID();
  await pool.query(`INSERT INTO payments(id,charge_item_id,provider,environment,merchant_instance_id,legal_entity_id,amount_cents,state,idempotency_key)
    VALUES ($1,$2,'stripe','sandbox',$3,$4,$5,'requires_payment',$6)`,[attempt,duplicate,primaryMerchantId,legalEntityId,q.amount_cents,randomUUID()]);
  await legacyStripeReceiptTwice(attempt);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM tickets WHERE details->>'payment_id'=$1 AND details->>'reason'='DISPATCH_UNIFIED_BILLING_REQUIRED'",[attempt])).rows[0].n,1);
  assert.equal((await pool.query("SELECT applied_payment_id FROM charge_items WHERE id=$1",[duplicate])).rows[0].applied_payment_id,null);
  assert.equal((await pool.query("SELECT state FROM dispatch_batches WHERE id=$1",[packed.dispatchBatchId])).rows[0].state,"quoted");
  assert.equal((await pool.query("SELECT 1 FROM receivable_obligations WHERE id=ANY($1::uuid[]) AND state='open' AND applied_payment_intent_id IS NULL",
    [packed.receivableIds])).rowCount,packed.receivableIds.length);
});

test("T65-12: a clock starting after an already paid packing request cannot invent historical customer liability",async()=>{
  const o=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"T12",historyDays:15});
  const packed=await consolidateAndPackCartons({customer:custA,itemGroups:[o.itemIds],itemCodes:o.itemCodes});
  const st=(await custA.client.fetch("/me/billing/statements",{obligation_ids:packed.receivableIds},"POST",201)).body.statement;
  const ck=(await custA.client.fetch(`/me/billing/statements/${st.id}/checkout`,{provider:"stripe"})).body;
  await deliverStripeBillingWebhook(ck.intent.id,Number(st.total_cents));
  const c=(await whAdmin1.client.fetch(`/staff/warehouse/items/${o.itemIds[0]}/waiting-clock`,{
    order_id:o.orderId,order_line_id:o.lineId,free_days_override:15,reason:"Late import missing the original custody interval",
  },"POST",201)).body;
  const base=`/staff/packing/jobs/${packed.jobId}`;
  for (let n=0;n<2;n++) {
    const r=await whAdmin1.client.fetch(base+"/verify-release",{},"POST",409);
    assert.equal(r.body.error.code,"HANDOVER_EVIDENCE_REQUIRED");
    const worker=await transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[c.id],asOf:new Date(Date.now()+60*86400000)}));
    assert.equal(worker.accrued_entries_created,0);
  }
  assert.equal((await whAdmin1.client.fetch(base+"/release-eligibility")).body.eligible,false);
  assert.equal((await pool.query("SELECT state FROM billing_statements WHERE id=$1",[st.id])).rows[0].state,"paid");
  assert.equal((await pool.query("SELECT 1 FROM storage_clock_events WHERE clock_id=$1 AND metadata->>'source'='outbound_dispatch'",[c.id])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[c.id])).rowCount,0);
});

test("T65-13: today's acceptance cannot resurrect a superseded waiting price",async()=>{
  const base={orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready" as const,historyDays:15 as const};
  const stale=await createOrderWithItems({...base,tag:"STL",acceptance:"today_for_old"});
  assert.equal((await whAdmin1.client.fetch(`/staff/warehouse/items/${stale.itemIds[0]}/waiting-clock`,
    {order_id:stale.orderId,reason:"Stale waiting version"},"POST",409)).body.error.code,"STORAGE_WAITING_REVIEW_REQUIRED");
  assert.equal((await pool.query("SELECT 1 FROM storage_custody_clocks WHERE warehouse_item_id=$1",stale.itemIds)).rowCount,0);
});

async function overdueWaiting(tag:string) {
  const o=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",historyDays:15,tag});
  const c=(await whAdmin1.client.fetch(`/staff/warehouse/items/${o.itemIds[0]}/waiting-clock`,{
    order_id:o.orderId,order_line_id:o.lineId,reason:"Original waiting agreement",
    started_at:new Date(Date.now()-15.5*86400000).toISOString(),
  },"POST",201)).body;
  const accrue=(period:number)=>transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[c.id],
    asOf:new Date(Date.parse(c.free_until_at)+(period-.5)*86400000)}));
  assert.equal((await accrue(1)).accrued_total_cents,25);
  const view=async()=>(await custA.client.fetch(`/orders/${o.orderId}/storage`)).body;
  const materialize=(status=201)=>superAdmin.client.fetch(`/staff/billing/clocks/${c.id}/materialize-storage`,{},"POST",status);
  const waive=(amount:number,status=200,kind="waiver",key=randomUUID())=>financeStaff.client.fetch(`/staff/storage/clocks/${c.id}/waive`,
    {entry_kind:kind,amount_cents:amount,reason:"Approved original storage adjustment"},"POST",status,key);
  return {o,c,accrue,view,materialize,waive};
}

test("T65-14: billed and settled periods cannot fund later cycles; partially adjusted sources remain exact",async()=>{
  const {c,accrue,view,materialize,waive}=await overdueWaiting("W14");
  for (const forged of [{storage_clock_id:c.id},{source_ref_type:"storage_clock_batch"},{source_ref_type:"storage_fee_accrual"}]) {
    const blocked=await superAdmin.client.fetch("/staff/billing/obligations",{
      ...forged,org_id:custA.orgId,warehouse_item_id:c.warehouse_item_id,purpose:"overdue_storage",amount_cents:25,
      description_zh:"不能手工替代计提",description_en:"No manual replacement",source:"storage",
    },"POST",409);
    assert.equal(blocked.body.error.code,"STORAGE_LEDGER_REVIEW_REQUIRED");
  }
  assert.equal((await pool.query("SELECT 1 FROM receivable_obligations WHERE warehouse_item_id=$1",[c.warehouse_item_id])).rowCount,0);
  const ob=(await materialize()).body.obligation;
  assert.equal(ob.amount_cents,25);
  assert.equal((await view()).total_outstanding_cents,25);
  assert.equal((await waive(25,422)).body.error.code,"STORAGE_WAIVER_EXCEEDS_OUTSTANDING");
  const st=(await custA.client.fetch("/me/billing/statements",{obligation_ids:[ob.id]},"POST",201)).body.statement;
  const chk=(await custA.client.fetch(`/me/billing/statements/${st.id}/checkout`,{provider:"stripe"})).body;
  await deliverStripeBillingWebhook(chk.intent.id,Number(st.total_cents));
  assert.equal((await waive(25,422,"reversal")).body.error.code,"STORAGE_WAIVER_EXCEEDS_OUTSTANDING");
  const settled=await view();
  assert.equal(settled.total_outstanding_cents,0);
  assert.equal(settled.items[0].outstanding_cents,0);
  assert.equal(settled.items[0].accrued_gross_cents,25);
  assert.equal((await accrue(2)).accrued_total_cents,25);
  assert.equal((await view()).total_outstanding_cents,25);
  assert.equal((await waive(26,422)).body.error.code,"STORAGE_WAIVER_EXCEEDS_OUTSTANDING");
  const k=randomUUID();
  const [a,b]=await Promise.all([waive(25,200,"waiver",k),waive(25,200,"waiver",k)]);
  assert.equal(a.body.id,b.body.id);
  assert.equal((await materialize()).body.created,false);
  assert.equal((await accrue(4)).accrued_total_cents,50);
  const reversal=(await waive(35,200,"reversal")).body;
  const alloc=(await pool.query(`SELECT metadata->'allocations' AS parts FROM storage_clock_events
    WHERE clock_id=$1 AND metadata->>'entry_id'=$2`,[c.id,reversal.id])).rows[0].parts;
  assert.deepEqual(alloc.map((p:{period_key:string;amount_cents:number})=>[p.period_key,p.amount_cents]),
    [[`cycle:${c.id}:3`,25],[`cycle:${c.id}:4`,10]]);
  const next=(await materialize()).body;
  assert.equal(next.net_cents,15);
  assert.equal(next.accrual_count,3);
  const sources=(await pool.query(`SELECT a.cycle_index,a.amount_cents FROM storage_fee_accruals a JOIN receivable_obligation_sources s
    ON s.source_id=a.id AND s.source_kind='storage_fee_accrual' WHERE s.obligation_id=$1 ORDER BY a.cycle_index,a.amount_cents`,[next.obligation.id])).rows;
  assert.deepEqual(sources.map(r=>[r.cycle_index,r.amount_cents]),[[3,-35],[3,25],[4,25]]);
  assert.equal((await waive(1,422)).body.error.code,"STORAGE_WAIVER_EXCEEDS_OUTSTANDING");
  await financeStaff.client.fetch(`/staff/billing/obligations/${next.obligation.id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Approved waiver for billed obligation"});
  assert.equal((await view()).total_outstanding_cents,0);
  assert.equal((await accrue(5)).accrued_total_cents,25);
  assert.equal((await materialize()).body.net_cents,25);
});

test("T65-15: an unallocated historical waiver cannot net against a later charge, permit release or create another bill",async()=>{
  const {o,c,accrue,view,materialize}=await overdueWaiting("W15");
  const ob=(await materialize()).body.obligation;
  await financeStaff.client.fetch(`/staff/billing/obligations/${ob.id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Approve the earlier bill"});
  const packed=await consolidateAndPackCartons({customer:custA,itemGroups:[o.itemIds],itemCodes:o.itemCodes});
  const st=(await custA.client.fetch("/me/billing/statements",{obligation_ids:packed.receivableIds},"POST",201)).body.statement;
  const chk=(await custA.client.fetch(`/me/billing/statements/${st.id}/checkout`,{provider:"stripe"})).body;
  await deliverStripeBillingWebhook(chk.intent.id,Number(st.total_cents));
  // Historical anomaly ONLY: an unreferenced reversal posted against the
  // already-materialized first charge. Do not fabricate a positive fee.
  await pool.query(`INSERT INTO storage_fee_accruals (clock_id,segment_id,org_id,warehouse_item_id,accrual_period_key,entry_kind,
    cycle_index,cycle_started_at,cycle_ended_at,billing_mode,tier_code,unit_rate_cents,quantity_units,amount_cents,currency,waived_by,reason)
    SELECT clock_id,segment_id,org_id,warehouse_item_id,'legacy-negative','reversal',cycle_index,now(),now(),billing_mode,tier_code,
      unit_rate_cents,quantity_units,-amount_cents,currency,$2,'Legacy reversal, source missing' FROM storage_fee_accruals
      WHERE clock_id=$1 AND entry_kind='accrual'`,[c.id,financeStaff.userId]);
  await pool.query("UPDATE storage_custody_clocks SET waived_cents=25 WHERE id=$1",[c.id]);
  const v=await view();
  assert.equal(v.total_outstanding_cents,null);
  assert.equal(v.items[0].outstanding_cents,null);
  assert(v.pending_reviews.some((r:{reason:string})=>r.reason==="allocation_unverified"));
  assert.equal((await materialize(409)).body.error.code,"STORAGE_LEDGER_REVIEW_REQUIRED");
  const denied=await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/verify-release`,{},"POST",409);
  assert.equal(denied.body.error.code,"STORAGE_LEDGER_REVIEW_REQUIRED");
  assert.equal((await accrue(5)).accrued_entries_created,0);
  const actual=(await pool.query("SELECT status,accrued_gross_cents FROM storage_custody_clocks WHERE id=$1",[c.id])).rows[0];
  assert.equal(actual.status,"paused_platform");
  assert.equal(actual.accrued_gross_cents,25);
  assert.equal((await pool.query("SELECT 1 FROM receivable_obligations WHERE storage_clock_id=$1",[c.id])).rowCount,1);
  assert.equal((await pool.query("SELECT 1 FROM outbound_carton_dispatches WHERE job_id=$1",[packed.jobId])).rowCount,0);
});

test("T65-16: a packed direct shipment is not a handover; dispatch invalidates a pending item refund exactly once", async () => {
  const f = await legacyCheckoutFixture(false);
  await custA.client.fetch(`/checkout/demo/${f.attempt}`, {});
  const sh = (await f.pack()).body;
  const ob = (await superAdmin.client.fetch("/staff/billing/obligations", {
    org_id: custA.orgId, purpose: "scope_addition", amount_cents: 125, warehouse_item_id: f.item,
    description_en: "Additional check for this parcel", description_zh: "此件追加检查",
  }, "POST", 201)).body;
  const st = (await custA.client.fetch("/me/billing/statements", { obligation_ids: [ob.id] }, "POST", 201)).body.statement;
  const co = (await custA.client.fetch(`/me/billing/statements/${st.id}/checkout`, { provider: "stripe" })).body;
  await deliverStripeBillingWebhook(co.intent.id, st.total_cents);
  const request = (await financeStaff.client.fetch(`/staff/billing/intents/${co.intent.id}/refunds`, {
    amount_cents: 25, reason: "Review extra inspection service on this item",
  }, "POST", 201)).body.refund;
  assert.equal(request.requires_manual_risk_review, false);
  assert.equal(request.revision, 1);
  const review = async () => (await superAdmin.client.fetch("/staff/billing/refunds")).body.refunds
    .find((r: { id: string }) => r.id === request.id);
  const packed = await review();
  assert.equal(packed.handover_summary.coverage, "pending");
  assert.equal(packed.handover_summary.shipment_count, 0);
  assert.equal(packed.handover_summary.pending_item_count, 1);
  const path = `/staff/shipments/${sh.shipment_id}/handover`;
  const key = randomUUID();
  const scan = { revision: sh.revision, item_ids: [f.item], carrier_code: "yto", tracking_no: "YTO650000123516",
    evidence_ids: [f.evidence], handed_at: new Date().toISOString() };
  await whAdmin1.client.fetch(path, scan, "POST", 200, key);
  await whAdmin1.client.fetch(path, scan, "POST", 200, key);
  const refreshed = (await pool.query(
    `SELECT revision,requires_manual_risk_review,physical_custody_already_handed_over,
       (SELECT count(*)::int FROM audit_events e WHERE e.action='secondary_refund_handover' AND e.entity_id=r.id
          AND e.after->>'shipment_id'=$2) AS audits
       FROM billing_refunds r WHERE r.id=$1`, [request.id, sh.shipment_id])).rows[0];
  assert.deepEqual(refreshed, { revision: 2, requires_manual_risk_review: true, physical_custody_already_handed_over: true, audits: 1 });
  const actual = await review();
  assert.deepEqual(actual.handover_summary.charges, [{ obligation_no: ob.obligation_no, amount_cents: 25 }]);
  assert.equal(actual.handover_summary.coverage, "handed");
  assert.equal(actual.handover_summary.shipment_count, 1);
  assert.equal(actual.handover_summary.handed_item_count, 1);
  assert.equal(actual.handover_summary.pending_item_count, 0);
  assert.equal(Date.parse(actual.handover_summary.latest_handover_at), Date.parse(scan.handed_at));
  const decision = `/staff/billing/refunds/${request.id}/decision`;
  const stale = await superAdmin.client.fetch(decision, { decision: "approve", revision: 1, reason: "Previously reviewed" }, "POST", 409);
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");
  const reject = await superAdmin.client.fetch(decision, { decision: "reject", revision: 2, reason: "Charge confirmed at handover" });
  assert.equal(reject.body.state, "rejected");
  assert.equal((await pool.query("SELECT 1 FROM outbox_events WHERE type='billing.refund_execute' AND payload->>'billing_refund_id'=$1",
    [request.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT custody_state FROM warehouse_items WHERE id=$1", [f.item])).rows[0].custody_state, "outbound");
});
