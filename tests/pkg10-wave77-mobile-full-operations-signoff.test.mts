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

const { pool, transaction } = await import("../packages/db");
const { appOrigin } = await import("../packages/core/auth");
const { handle } = await import("../packages/core/http");
const { staffTabs } = await import("../packages/core/portal-routes");
const { MOBILE_INVENTORY_ACTIONS } = await import("../packages/core/mobile-workbench");
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");
const { reconcileStripeSecondaryBillingWebhook } = await import("../packages/core/unified-receivables");

function sha256(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

const origin = appOrigin();

class Client {
  jar = new Map<string, string>();

  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${origin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin,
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
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text.slice(0, 600)})`);
    return { status: res.status, headers: res.headers, body: data };
  }

  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", { challenge_id: start.body.challenge_id, code: start.body.demo_code });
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

async function createStaff(roles: string[], prefix: string, allowedWarehouseIds: string[] | null = null) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', $4::text[])
     ON CONFLICT (user_id) DO UPDATE SET allowed_warehouse_ids = EXCLUDED.allowed_warehouse_ids`,
    [userId, `EMP77-${userId.slice(0, 8)}`, email, allowedWarehouseIds ?? []],
  );
  const client = new Client();
  await client.loginEmail(email, true);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW77${userId.slice(0, 6).toUpperCase()}`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `Cust ${prefix}`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, rCode],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId, email };
}

async function createReadyMedia(uploadedBy: string, kind: "dispatch" | "label_photo" | "intake_outer" = "dispatch", orgId: string | null = null) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by, captured_at)
     VALUES ($1, $2, $3, $4, 'image/png', 512, $5, 'ready', $6, now())`,
    [id, orgId, kind, `tests/wave77/${id}.png`, sha256(id), uploadedBy],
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

let whAId: string;
let whBId: string;
let binA1Id: string;
let binA2Id: string;
let binB1Id: string;
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerAdmin: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let whAdminB: Awaited<ReturnType<typeof createStaff>>;
let receiverA: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let templateAdmin: Awaited<ReturnType<typeof createStaff>>;
let customPickerA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let tplRef: { offer_id: string; category_id: string; template_version_id: string };
let primaryMerchantId: string;
let freightTemplateId: string;
let cartonTemplateId: string;
let forwarderBookId: string;

async function createOrderWithItems(args: {
  orgId: string;
  userId: string;
  warehouseId: string;
  locationId: string;
  count: number;
  tag: string;
  startLiveStorageClocks?: boolean;
}) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 8800, 'USD', now())`,
    [orderId, args.orgId, args.userId, `QW77${args.tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, ],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, args.orgId, orderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id, args.count],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P77-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, args.warehouseId, args.locationId, superAdmin.userId],
  );
  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  for (let i = 1; i <= args.count; i++) {
    const expId = randomUUID();
    const itemId = randomUUID();
    const itemCode = `S77${args.tag}${i}${itemId.slice(0, 4).toUpperCase()}`;
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [expId, lineId, i, JSON.stringify({ name: `Garment-77-${args.tag}-${i}` })],
    );
    await pool.query(
      `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
      [itemId, itemCode, args.orgId, pkgId, args.locationId, randomUUID()],
    );
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [randomUUID(), args.orgId, lineId, expId, itemId],
    );
    if (args.startLiveStorageClocks) {
      const clockId = randomUUID();
      const freeUntil = new Date(Date.now() + 15 * 86_400_000).toISOString();
      await pool.query(
        `INSERT INTO storage_custody_clocks (
           id, org_id, warehouse_item_id, order_id, order_line_id, clock_kind, status,
           locked_policy_snapshot, policy_timezone, free_window_days, free_started_at, free_until_at
         ) VALUES ($1, $2, $3, $4, $5, 'post_report_free', 'free_active', '{}'::jsonb, 'Asia/Shanghai', 15, now(), $6::timestamptz)`,
        [clockId, args.orgId, itemId, orderId, lineId, freeUntil],
      );
      await pool.query(
        `INSERT INTO storage_billing_segments (
           clock_id, org_id, warehouse_item_id, billing_mode, tier_code,
           unit_rate_cents, quantity_units, currency, effective_from, change_reason, created_by
         ) VALUES ($1, $2, $3, 'per_item', 'standard_apparel', 50, 1, 'USD', now(), 'w77_seed', $4)`,
        [clockId, args.orgId, itemId, superAdmin.userId],
      );
      await pool.query(`UPDATE warehouse_items SET storage_until = $2::timestamptz WHERE id = $1`, [itemId, freeUntil]);
    }
    itemIds.push(itemId);
    itemCodes.push(itemCode);
  }
  return { orderId, lineId, pkgId, itemIds, itemCodes };
}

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
  const stripeEvent = {
    id: `evt_w77_${randomUUID()}`,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    type: "checkout.session.completed",
    data: {
      object: {
        id: String(chk.body.intent.provider_ref),
        payment_status: "paid",
        amount_total: amountCents,
        currency: "usd",
        payment_intent: `pi_w77_${randomUUID()}`,
        metadata: {
          billing_intent_id: intentId,
          merchant_instance_id: primaryMerchantId,
        },
      },
    },
  } as unknown as Parameters<typeof reconcileStripeSecondaryBillingWebhook>[1];
  await transaction((db) => reconcileStripeSecondaryBillingWebhook(db, stripeEvent, primaryMerchantId));
}

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  await pool.query(`UPDATE integration_providers SET enabled = true WHERE provider_key = 'stripe'`);
  await transaction((db) => seedAuthoritativeChinaRegions(db, { includeTownships: false }));
  const szRegion = await lookupRegionPath("440000", "440300", "440306");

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

  whAId = randomUUID();
  whBId = randomUUID();
  binA1Id = randomUUID();
  binA2Id = randomUUID();
  binB1Id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳77移动全闭环仓', 'Shenzhen W77 Hub', 'active', true, true, true, true),
            ($3, $4, '杭州77隔离仓', 'Hangzhou W77 Hub', 'active', true, true, true, true)`,
    [whAId, `WH77A-${whAId.slice(0, 4)}`, whBId, `WH77B-${whBId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A77-01-01', 'post_inspection', 500, true, $4),
            ($2, 'A77-01-02', 'post_inspection', 500, true, $4),
            ($3, 'B77-01-01', 'post_inspection', 500, true, $5)`,
    [binA1Id, binA2Id, binB1Id, whAId, whBId],
  );

  superAdmin = await createStaff(["super_admin"], "w77-sa", [whAId, whBId]);
  reviewerAdmin = await createStaff(["reviewer"], "w77-rev", [whAId]);
  whAdminA = await createStaff(["warehouse_admin"], "w77-wha", [whAId]);
  whAdminB = await createStaff(["warehouse_admin"], "w77-whb", [whBId]);
  receiverA = await createStaff(["receiver"], "w77-rcv", [whAId]);
  inspectorA = await createStaff(["inspector"], "w77-ins", [whAId]);
  supportStaff = await createStaff(["support"], "w77-sup", [whAId]);
  financeStaff = await createStaff(["finance"], "w77-fin", [whAId]);
  templateAdmin = await createStaff(["template_admin"], "w77-tpl", [whAId]);
  custA = await createCustomer("w77-custA");

  // COM03 custom RBAC role: 理货/拣货专员 (non-finance inspector base role + custom role granting warehouse.move + logistics.pick_pack scoped strictly to whAId)
  customPickerA = await createStaff(["inspector"], "w77-custom-picker", [whAId, whBId]);
  const customRoleId = randomUUID();
  await pool.query(
    `INSERT INTO rbac_roles (id, role_code, display_name_zh, display_name_en, permissions, status, created_by)
     VALUES ($1, $2, '自定义理货拣货员', 'Custom Putaway & Picker', ARRAY['warehouse.move','logistics.pick_pack']::text[], 'active', $3)`,
    [customRoleId, `CUSTOM_PICK_${customRoleId.slice(0, 6)}`, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO staff_custom_role_assignments (user_id, role_id, warehouse_scope, assigned_by)
     VALUES ($1, $2, $3::text[], $4)`,
    [customPickerA.userId, customRoleId, [whAId], superAdmin.userId],
  );

  // Legal entity + merchant + storage policy + FX + freight + carton template + customer forwarder address
  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W77-LE",
      entity_type: "company",
      public_trade_name: "QCW Wave77 HK",
      legal_name: "QCW Wave77 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W77-01",
      contact_email: "w77@qcw.test",
      service_address: "Suite 77, Hong Kong",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leRes.body.id}/activate`, { is_default_for_new_orders: true, reason: "Activate W77 LE" });

  const mRes = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w77-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leRes.body.id,
      external_account_id: "acct_w77_primary",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****7701",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  primaryMerchantId = String(mRes.body.id);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${primaryMerchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w77_primary" });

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
      code: "W77_STD_WEIGHT",
      name_zh: "W77标准快递",
      name_en: "W77 Standard Freight",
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
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${frtRes.body.draft_version.id}/submit`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/freight/versions/${frtRes.body.draft_version.id}/publish`, {}, "POST", 200);

  const fwdAddr = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "深圳集运W77",
      is_default_forwarder: true,
      confirmed: true,
      recipient_name: "陈集运(W77-FWD)",
      contact_phone_raw: "13800138077",
      ...szRegion,
      detail_address: "机场国际转运中心B栋77号 集运识别码FWD-W77",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  forwarderBookId = String(fwdAddr.body.id);

  const tplCarton = await whAdminA.client.fetch(
    "/staff/packing/carton-templates",
    {
      warehouse_id: whAId,
      code: "CTN-W77-M",
      name_zh: "W77标准纸箱",
      name_en: "W77 Standard Carton",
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

test("T77-1 (COM03 / COM04): 8 preset roles & custom putaway/picker RBAC derive exact mobile capabilities, deny unauthorized roles, and enforce warehouse scope", async () => {
  const whHome = await whAdminA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(whHome.body.capabilities.inventory_putaway_move.enabled, true);
  assert.equal(whHome.body.capabilities.stocktake.enabled, true);
  assert.equal(whHome.body.capabilities.stocktake.approval_pc_sod_only, true);
  assert.equal(whHome.body.capabilities.picking_packing.enabled, true);
  assert.equal(whHome.body.capabilities.outbound_handover.enabled, true);
  assert.equal(whHome.body.capabilities.outbound_handover.waybill_register_enabled, true);
  assert.equal(whHome.body.capabilities.outbound_handover.handover_scan_enabled, true);

  const rcvHome = await receiverA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(rcvHome.body.capabilities.inventory_putaway_move.enabled, true);
  assert.equal(rcvHome.body.capabilities.stocktake.enabled, true);
  assert.equal(rcvHome.body.capabilities.picking_packing.enabled, false);
  assert.equal(rcvHome.body.capabilities.outbound_handover.enabled, false);

  // COM03 custom putaway & picker role gets warehouse.move + logistics.pick_pack strictly scoped to whAId, without handover/stocktake escalation
  const customHome = await customPickerA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(customHome.body.capabilities.inventory_putaway_move.enabled, true);
  assert.equal(customHome.body.capabilities.picking_packing.enabled, true);
  assert.equal(customHome.body.capabilities.stocktake.enabled, false);
  assert.equal(customHome.body.capabilities.outbound_handover.enabled, false);
  assert.deepEqual(customHome.body.authorized_warehouses.map((w: { id: string }) => w.id), [whAId]);

  // Unauthorized roles (finance, support, inspector, template_admin) strictly fail 403 MOBILE_CAPABILITY_NOT_GRANTED across all 8 mobile operational actions
  for (const unauth of [financeStaff, supportStaff, inspectorA, templateAdmin]) {
    for (const act of MOBILE_INVENTORY_ACTIONS) {
      const denied = await unauth.client.fetch(`/staff/mobile/inventory/${act}`, { reason: "unauthorized" }, "POST", 403);
      assert.equal(denied.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");
    }
  }
});

test("T77-2 (Putaway/Move & Stocktake + Freeze/SoD Guards): live mobile putaway/move and stocktake enforce freeze, warehouse isolation, T102 recount & PC-only SoD approval", async () => {
  const ordA = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, warehouseId: whAId, locationId: binA1Id, count: 2, tag: "PUT" });
  const ordB = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, warehouseId: whBId, locationId: binB1Id, count: 1, tag: "WHB" });

  // Custom RBAC picker moves item 1 from A77-01-01 to A77-01-02 via mobile putaway/move
  const moveRes = await customPickerA.client.fetch(
    "/staff/mobile/inventory/move",
    { item_code: ordA.itemCodes[0], location_code: "A77-01-02", reason: "Mobile aisle consolidation" },
    "POST",
    200,
  );
  assert.equal(moveRes.body.pc_handoff_url, "/wh/putaway");
  const movedRow = (await pool.query<{ location_id: string }>(`SELECT location_id FROM warehouse_items WHERE id = $1`, [ordA.itemIds[0]])).rows[0];
  assert.equal(movedRow.location_id, binA2Id);
  // P2-1: verify mobile_putaway_move audit persisted the submitted reason
  const moveAudit = (
    await pool.query<{ after: { reason?: string } }>(
      `SELECT after FROM audit_events WHERE action = 'mobile_putaway_move' AND entity_id = $1 ORDER BY at DESC LIMIT 1`,
      [ordA.itemIds[0]],
    )
  ).rows[0];
  assert.equal(moveAudit?.after?.reason, "Mobile aisle consolidation");

  // Cross-warehouse move/putaway strictly rejected 403 MOBILE_WAREHOUSE_SCOPE_DENIED
  const crossMove = await receiverA.client.fetch(
    "/staff/mobile/inventory/putaway",
    { item_id: ordB.itemIds[0], location_code: "B77-01-01" },
    "POST",
    403,
  );
  assert.equal(crossMove.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const crossBin = await receiverA.client.fetch(
    "/staff/mobile/inventory/move",
    { item_id: ordA.itemIds[0], location_code: "B77-01-01" },
    "POST",
    403,
  );
  assert.equal(crossBin.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // Frozen item (open incident_cases) cannot be moved via mobile -> 409 ITEM_FROZEN
  const incTicketId = randomUUID();
  await pool.query(
    `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details)
     VALUES ($1, $2, $3, $4, 'damage_or_loss', 'open', 'Frozen item test', '{}'::jsonb)`,
    [incTicketId, `INC77-${incTicketId.slice(0, 6)}`, custA.orgId, ordA.orderId],
  );
  await pool.query(
    `INSERT INTO incident_cases (id, item_id, ticket_id, evidence, state, resolution)
     VALUES ($1, $2, $3, '{}'::jsonb, 'open', '{}'::jsonb)`,
    [randomUUID(), ordA.itemIds[1], incTicketId],
  );
  const frozenMove = await receiverA.client.fetch(
    "/staff/mobile/inventory/move",
    { item_id: ordA.itemIds[1], location_code: "A77-01-02" },
    "POST",
    409,
  );
  assert.equal(frozenMove.body.error.code, "ITEM_FROZEN");

  // Stocktake lifecycle via mobile: create stocktake on A77-01-02, list scoped stocktakes, scan matched, submit (SoD approval stays on PC)
  const stCreate = await whAdminA.client.fetch("/staff/stocktakes", { location_ids: [binA2Id] }, "POST", 201);
  const stId = String(stCreate.body.id);

  // PAGE-H14: inbox → exact snapshot. IDs never become an alternate list or a permission grant.
  const { resolvePortalRoute, staffDestination } = await import("../packages/core/portal-routes");
  const { notificationActionPath, buildInAppTitle } = await import("../packages/core/communications");
  const stocktakePath = (id: string) => `/wh/stocktakes/${id}`;
  const stocktakeQuery = (id: string) => `/staff/stocktakes?id=${id}`;
  const notices = async (client: Client, id: string, template: string) =>
    (await client.fetch("/staff/me/notifications")).body.notifications.filter(
      (n: { template: string; action_path: string }) => n.template === template && n.action_path === stocktakePath(id),
    );
  assert.deepEqual(resolvePortalRoute(stocktakePath(stId)), { area: "warehouse", view: "storage-move", id: stId });
  assert.equal(staffDestination(stocktakePath(stId), ["receiver"]), stocktakePath(stId));
  assert.equal(staffDestination(stocktakePath(stId), ["finance"]), null);
  assert.equal(resolvePortalRoute(stocktakePath("not-an-id")), undefined);
  assert.equal(notificationActionPath("stocktake.assigned", { stocktake_id: "../orders" }, null, "staff"), "/wh/notifications");
  assert.equal(notificationActionPath("stocktake.assigned", { stocktake_id: stId }, null, "customer"), "/account/notifications");
  assert.match(buildInAppTitle("stocktake.review", "en-US"), /independent review/);
  const assigned = await notices(whAdminA.client, stId, "stocktake.assigned");
  assert.equal(assigned.length, 1);
  assert.match(assigned[0].title, /盘点/);
  const noticePath = `/staff/me/notifications/${assigned[0].id}`;
  assert.equal((await whAdminA.client.fetch(noticePath)).body.action_path, stocktakePath(stId));
  await whAdminB.client.fetch(noticePath, undefined, "GET", 404);
  const exact = (await receiverA.client.fetch(stocktakeQuery(stId))).body.rows;
  assert.equal(exact.length, 1);
  assert.equal(exact[0].id, stId);
  assert.equal(exact[0].items[0].item_id, ordA.itemIds[0]);
  assert.equal(exact[0].items[0].state, "pending");
  const otherWh = await whAdminB.client.fetch(stocktakeQuery(stId), undefined, "GET", 404);
  const unknown = await whAdminB.client.fetch(stocktakeQuery(randomUUID()), undefined, "GET", 404);
  assert.deepEqual(otherWh.body, unknown.body);
  assert(!("rows" in otherWh.body));
  await supportStaff.client.fetch(stocktakeQuery(stId), undefined, "GET", 403);
  for (const id of ["", "broken", `${stId}&id=${stId}`]) await receiverA.client.fetch(stocktakeQuery(id), undefined, "GET", 422);
  await whAdminB.client.fetch(`/staff/stocktakes/${stId}/scan`, { item_id: ordA.itemIds[0], status: "matched" }, "POST", 404);
  await whAdminB.client.fetch(`/staff/stocktakes/${stId}/submit`, {}, "POST", 404);
  await receiverA.client.fetch("/staff/stocktakes", { location_ids: [binA2Id, binB1Id] }, "POST", 403);
  await receiverA.client.fetch("/staff/stocktakes", { zone: "unknown-zone" }, "POST", 422);
  await receiverA.client.fetch("/staff/stocktakes", { location_ids: [] }, "POST", 422);
  const unscanned = await receiverA.client.fetch(`/staff/stocktakes/${stId}/submit`, {}, "POST", 409);
  assert.equal(unscanned.body.error.code, "STOCKTAKE_INCOMPLETE");
  await receiverA.client.fetch(`/staff/stocktakes/${stId}/scan`, { item_id: ordA.itemIds[0], item_code: ordB.itemCodes[0], status: "matched" }, "POST", 422);
  await receiverA.client.fetch(`/staff/stocktakes/${stId}/scan`, { item_id: ordA.itemIds[0], actual_location: binA1Id, status: "matched" }, "POST", 422);
  const crossStocktakeBin = await superAdmin.client.fetch(`/staff/stocktakes/${stId}/scan`, { item_id: ordA.itemIds[0], actual_location: binB1Id, status: "found" }, "POST", 409);
  assert.equal(crossStocktakeBin.body.error.code, "CROSS_WAREHOUSE_MOVE_FORBIDDEN");

  // whAdminB (Warehouse B only) does NOT see Warehouse A stocktake in /staff/mobile/stocktakes and cannot scan/submit it
  const whBList = await whAdminB.client.fetch("/staff/mobile/stocktakes", undefined, "GET", 200);
  assert.equal(whBList.body.stocktakes.some((s: { id: string }) => s.id === stId), false);
  const whBScanDenied = await whAdminB.client.fetch(
    "/staff/mobile/inventory/stocktake",
    { stocktake_id: stId, item_id: ordA.itemIds[0], status: "matched", actual_location: "A77-01-02" },
    "POST",
    403,
  );
  assert.equal(whBScanDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const whBSubmitDenied = await whAdminB.client.fetch(
    "/staff/mobile/inventory/stocktake/submit",
    { stocktake_id: stId },
    "POST",
    403,
  );
  assert.equal(whBSubmitDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // receiverA scans item & submits stocktake via mobile
  const rcvList = await receiverA.client.fetch("/staff/mobile/stocktakes", undefined, "GET", 200);
  assert.equal(rcvList.body.approval_pc_sod_only, true);
  assert(rcvList.body.stocktakes.some((s: { id: string }) => s.id === stId));

  // Dual-field item_id (whB) + item_code (whA) cross-warehouse bypass attempt strictly rejected
  const dualStDenied = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake",
    { stocktake_id: stId, item_id: ordB.itemIds[0], item_code: ordA.itemCodes[0], status: "matched" },
    "POST",
    403,
  );
  assert.equal(dualStDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  const stScan = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake",
    { stocktake_id: stId, item_code: ordA.itemCodes[0], status: "matched", actual_location: "A77-01-02" },
    "POST",
    200,
  );
  assert.equal(stScan.body.approval_pc_sod_only, true);
  assert.equal(stScan.body.pc_handoff_url, "/wh/stocktakes");

  const stSubmit = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake/submit",
    { stocktake_id: stId, reason: "Mobile bin count verified" },
    "POST",
    200,
  );
  assert.equal(stSubmit.body.approval_pc_sod_only, true);
  assert.equal(stSubmit.body.pc_handoff_url, "/wh/stocktakes");

  // P0-1 & P1-1 & P1-2 audit locks:
  const binAEmptyId = randomUUID();
  const binBEmptyId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A77-EMPTY', 'post_inspection', 50, true, $3),
            ($2, 'B77-EMPTY', 'post_inspection', 50, true, $4)`,
    [binAEmptyId, binBEmptyId, whAId, whBId],
  );

  // P0-1: empty Warehouse B stocktake (0 items) cannot be submitted by Warehouse A staff
  const emptyWhBSt = await whAdminB.client.fetch("/staff/stocktakes", { location_ids: [binBEmptyId] }, "POST", 201);
  const emptyWhBSubDenied = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake/submit",
    { stocktake_id: emptyWhBSt.body.id },
    "POST",
    403,
  );
  assert.equal(emptyWhBSubDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const emptyWhBState = (await pool.query<{ state: string }>(`SELECT state FROM stocktakes WHERE id = $1`, [emptyWhBSt.body.id])).rows[0];
  assert.equal(emptyWhBState.state, "in_progress");

  // P0-1 & P1-1: mixed-warehouse stocktake (WhA item + empty WhB bin) cannot be scanned or submitted by WhA-only staff
  const mixedSt = await superAdmin.client.fetch("/staff/stocktakes", { location_ids: [binA2Id, binBEmptyId] }, "POST", 201);
  const mixedScanDenied = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake",
    { stocktake_id: mixedSt.body.id, item_code: ordA.itemCodes[0], status: "matched", actual_location: "A77-01-02" },
    "POST",
    403,
  );
  assert.equal(mixedScanDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const mixedSubDenied = await receiverA.client.fetch(
    "/staff/mobile/inventory/stocktake/submit",
    { stocktake_id: mixedSt.body.id },
    "POST",
    403,
  );
  assert.equal(mixedSubDenied.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // P1-1: multi-warehouse superAdmin cannot teleport a WhA item into a WhB location via status='found'
  const stTeleport = await superAdmin.client.fetch("/staff/stocktakes", { location_ids: [binA2Id] }, "POST", 201);
  const teleportDenied = await superAdmin.client.fetch(
    "/staff/mobile/inventory/stocktake",
    { stocktake_id: stTeleport.body.id, item_code: ordA.itemCodes[0], status: "found", actual_location: "B77-01-01" },
    "POST",
    409,
  );
  assert.equal(teleportDenied.body.error.code, "CROSS_WAREHOUSE_MOVE_FORBIDDEN");
  const locAfterTeleport = (await pool.query<{ location_id: string }>(`SELECT location_id FROM warehouse_items WHERE id = $1`, [ordA.itemIds[0]])).rows[0];
  assert.equal(locAfterTeleport.location_id, binA2Id);

  // P1-2: empty WhA stocktake stays visible in /staff/mobile/stocktakes & /staff/mobile/home even after 12 newer WhB stocktakes exist
  const emptyWhASt = await whAdminA.client.fetch("/staff/stocktakes", { location_ids: [binAEmptyId] }, "POST", 201);
  for (let i = 0; i < 12; i += 1) {
    await whAdminB.client.fetch("/staff/stocktakes", { location_ids: [binBEmptyId] }, "POST", 201);
  }
  const rcvAfterBurst = await receiverA.client.fetch("/staff/mobile/stocktakes", undefined, "GET", 200);
  assert(rcvAfterBurst.body.stocktakes.some((s: { id: string }) => s.id === emptyWhASt.body.id));
  const rcvHomeAfterBurst = await receiverA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert(rcvHomeAfterBurst.body.active_stocktakes_preview.some((s: { id: string }) => s.id === emptyWhASt.body.id));
  for (const id of [mixedSt.body.id, emptyWhBSt.body.id]) {
    await receiverA.client.fetch(stocktakeQuery(id), undefined, "GET", 404);
    await receiverA.client.fetch(`/staff/stocktakes/${id}/submit`, {}, "POST", 404);
    assert(!(await receiverA.client.fetch("/staff/stocktakes")).body.rows.some((s: { id: string }) => s.id === id));
  }

  // Recount and approve under distinct live roles. No review request outside the scope or to the submitter.
  const id = (await receiverA.client.fetch("/staff/stocktakes", { location_ids: [binA2Id] }, "POST", 201)).body.id;
  const scan = `/staff/stocktakes/${id}/scan`, submit = `/staff/stocktakes/${id}/submit`, approve = `/staff/stocktakes/${id}/approve`;
  const read = async () => (await whAdminA.client.fetch(stocktakeQuery(id))).body.rows[0];
  const missing = { item_code: ordA.itemCodes[0], status: "missing", note: "Empty bin during count" };
  await receiverA.client.fetch(scan, missing);
  await receiverA.client.fetch(submit, { reason: "One missing item" });
  assert.equal((await notices(whAdminA.client, id, "stocktake.review")).length, 1);
  assert.equal((await notices(whAdminB.client, id, "stocktake.review")).length, 0);
  assert.equal((await notices(receiverA.client, id, "stocktake.review")).length, 0);
  assert.equal((await read()).items[0].evidence[0].note, missing.note);
  const recount = { decision: "recount", reason: "Check shelving behind aisle 2" };
  await whAdminB.client.fetch(approve, recount, "POST", 404);
  await receiverA.client.fetch(approve, recount, "POST", 403);
  await whAdminA.client.fetch(approve, recount);
  assert.equal((await notices(receiverA.client, id, "stocktake.recount")).length, 1);
  assert.equal((await read()).recount_reason, recount.reason);
  assert.equal((await read()).items[0].state, "recount_required");
  const moveAfterRecount = { item_id: ordA.itemIds[0], revision: (await read()).items[0].live_revision, location_id: binA1Id };
  const frozenRecount = await receiverA.client.fetch("/staff/storage/move", moveAfterRecount, "POST", 409);
  assert.equal(frozenRecount.body.error.code, "ITEM_UNAVAILABLE");
  await receiverA.client.fetch(scan, { item_code: ordA.itemCodes[0], status: "matched" }, "POST", 422);
  await receiverA.client.fetch(submit, {}, "POST", 409);
  await receiverA.client.fetch(scan, missing);
  await whAdminA.client.fetch(submit, { reason: "Recount needs a second reviewer" });
  assert.equal((await notices(whAdminA.client, id, "stocktake.review")).length, 1);
  assert.equal((await notices(superAdmin.client, id, "stocktake.review")).length, 2);
  await receiverA.client.fetch(scan, { item_code: ordA.itemCodes[0], status: "matched" }, "POST", 409);
  await receiverA.client.fetch(scan, { item_code: ordA.itemCodes[0], status: "found" }, "POST", 422);
  await receiverA.client.fetch(scan, { item_code: ordA.itemCodes[0], status: "found", actual_location: "A77-01-01" }, "POST", 422);
  assert.equal((await read()).items[0].state, "investigating");
  assert.equal((await receiverA.client.fetch("/staff/storage/move", moveAfterRecount, "POST", 409)).body.error.code, "ITEM_UNAVAILABLE");
  await receiverA.client.fetch(scan, { item_code: ordA.itemCodes[0], status: "found", actual_location: "A77-01-02" });
  const decision = { decision: "approve", reason: "Verified on the original shelf" };
  const selfApproval = await whAdminA.client.fetch(approve, decision, "POST", 403);
  assert.equal(selfApproval.body.error.code, "SELF_REVIEW_FORBIDDEN", "recovery must not erase the submitter");
  await superAdmin.client.fetch(approve, decision);
  const completed = await read();
  assert.equal(completed.state, "approved");
  assert.equal(completed.original_discrepancy_count, 1);
  assert.equal(completed.approved_adjustment_count, 0);
  assert.equal(completed.approval_reason, decision.reason);
  assert.equal((await notices(receiverA.client, id, "stocktake.approved")).length, 1);
  const channels = await pool.query(
    `select distinct cd.channel from notification_masters nm join notification_recipients nr on nr.notification_id=nm.id
     join notification_channel_deliveries cd on cd.recipient_id=nr.id where nm.entity_type='stocktake' and nm.entity_id=$1`, [id],
  );
  assert.deepEqual(channels.rows, [{ channel: "in_app" }]);
  for (let i = 0; i < 31; i += 1) await whAdminA.client.fetch("/staff/stocktakes", { location_ids: [binAEmptyId] }, "POST", 201);
  const recent = (await receiverA.client.fetch("/staff/stocktakes")).body.rows;
  assert.equal(recent.length, 30);
  assert(!recent.some((s: { id: string }) => s.id === id));
  assert.deepEqual(await read(), completed, "original inbox URL must still address the same archived snapshot after paging");
  // An actual relocation remains possible, but requires a separate adjustment and independent decision.
  const moved = (await receiverA.client.fetch("/staff/stocktakes", { location_ids: [binA2Id] }, "POST", 201)).body.id;
  await receiverA.client.fetch(`/staff/stocktakes/${moved}/scan`, { item_code: ordA.itemCodes[0], status: "relocated", actual_location: "A77-01-01", note: "Scanned on adjacent shelf" });
  await receiverA.client.fetch(`/staff/stocktakes/${moved}/submit`, { reason: "Wrong shelf" });
  assert.equal((await receiverA.client.fetch(stocktakeQuery(moved))).body.rows[0].items[0].live_location_code, "A77-01-02");
  await whAdminA.client.fetch(`/staff/stocktakes/${moved}/approve`, { decision: "approve", reason: "Second operator verified adjacent shelf" });
  const afterAdjustment = (await receiverA.client.fetch(stocktakeQuery(moved))).body.rows[0];
  assert.equal(afterAdjustment.approved_adjustment_count, 1);
  assert.equal(afterAdjustment.items[0].live_location_code, "A77-01-01");
  await receiverA.client.fetch("/staff/storage/move", { ...moveAfterRecount, revision: afterAdjustment.items[0].live_revision, location_id: binA2Id });
});

test("T77-3 (Pick/Pack/Seal + Mis-Pick Audit + Waybill & Handover Payment/Freeze Guard): enforces real mis-pick logging, unpaid handover block, and post-payment handover deduction", async () => {
  const ord = await createOrderWithItems({
    orgId: custA.orgId,
    userId: custA.userId,
    warehouseId: whAId,
    locationId: binA1Id,
    count: 2,
    tag: "OUT",
    startLiveStorageClocks: true,
  });

  const planRes = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: ord.itemIds, exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(planRes.body.job.id);

  // Mobile pick-pack jobs list is warehouse-scoped & strips cost fields
  const pickerJobs = await customPickerA.client.fetch("/staff/mobile/pick-pack/jobs", undefined, "GET", 200);
  const foundJob = pickerJobs.body.items.find((j: { id: string }) => j.id === jobId);
  assert(foundJob);
  assert.equal(foundJob.pc_handoff_url, "/wh/packing");
  assert.equal("actual_shipping_cost_cny_cents" in foundJob, false);

  // Warehouse B admin cannot pick scan Warehouse A job
  const crossPick = await whAdminB.client.fetch(
    "/staff/mobile/inventory/pick",
    { job_id: jobId, scanned_code: ord.itemCodes[0] },
    "POST",
    403,
  );
  assert.equal(crossPick.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // Wrong-item pick scan -> 409 MIS_PICK_ITEM_MISMATCH AND mis_pick_rejected persisted out-of-band!
  const misPick = await customPickerA.client.fetch(
    "/staff/mobile/inventory/pick",
    { job_id: jobId, scanned_code: "S77-WRONG-ITEM-999" },
    "POST",
    409,
  );
  assert.equal(misPick.body.error.code, "MIS_PICK_ITEM_MISMATCH");
  const misPickLogs = (
    await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM outbound_pick_scan_events WHERE job_id = $1 AND event_type = 'mis_pick_rejected' AND scanned_code = 'S77-WRONG-ITEM-999'`,
      [jobId],
    )
  ).rows[0];
  assert.equal(Number(misPickLogs.cnt), 1);

  // Valid mobile pick scans for both items
  for (const code of ord.itemCodes) {
    const okPick = await customPickerA.client.fetch("/staff/mobile/inventory/pick", { job_id: jobId, scanned_code: code }, "POST", 200);
    assert.equal(okPick.body.pc_handoff_url, "/wh/packing");
  }

  // Mobile pack carton + mobile seal carton
  const packRes = await customPickerA.client.fetch(
    "/staff/mobile/inventory/pack",
    {
      job_id: jobId,
      payload: {
        carton_template_id: cartonTemplateId,
        item_ids: ord.itemIds,
        actual_weight_g: 1350,
        weigh_source: "electronic_scale",
      },
    },
    "POST",
    200,
  );
  const cartonId = String(packRes.body.carton.id);
  // P2-3: verify non-finance picker never sees material cost fields in mobile pack/seal responses
  assert.equal("material_cost_cny_cents" in packRes.body.carton, false);
  assert.equal("packing_material_cost_cny_cents" in packRes.body.carton, false);
  const sealRes = await customPickerA.client.fetch(
    "/staff/mobile/inventory/seal",
    { job_id: jobId, carton_id: cartonId, payload: {} },
    "POST",
    200,
  );
  assert.equal("material_cost_cny_cents" in sealRes.body.carton, false);
  const cartonNo = String(sealRes.body.carton.carton_no);

  // Issue formal quote -> creates unpaid outbound receivable obligation
  const quoteRes = await whAdminA.client.fetch(
    `/staff/packing/jobs/${jobId}/formal-quote`,
    { template_id: freightTemplateId },
    "POST",
    201,
  );
  const receivableIds = (quoteRes.body.receivables as Array<{ id: string }>).map((r) => r.id);

  // Register carton waybill via mobile (requires logistics.dispatch -> customPickerA rejected 403, whAdminA allowed)
  const pickerWaybillDenied = await customPickerA.client.fetch(
    "/staff/mobile/inventory/waybill",
    {
      job_id: jobId,
      carton_id: cartonId,
      payload: { carrier_code: "zto", tracking_no: "ZTO770000111222" },
    },
    "POST",
    403,
  );
  assert.equal(pickerWaybillDenied.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");

  // Unpaid handover attempt via mobile MUST be blocked by real payment release guard (NOT bypassed on mobile!)
  const handoverMedia = await createReadyMedia(whAdminA.userId, "dispatch", custA.orgId);
  const unpaidHandover = await whAdminA.client.fetch(
    "/staff/mobile/inventory/handover",
    {
      job_id: jobId,
      carton_id: cartonId,
      payload: {
        scanned_carton_code: cartonNo,
        carrier_code: "zto",
        tracking_no: "ZTO770000111222",
        evidence_ids: [handoverMedia],
      },
    },
    "POST",
    409,
  );
  assert(unpaidHandover.body.error.code);
  const custodyBeforePay = (await pool.query<{ custody_state: string }>(`SELECT custody_state FROM warehouse_items WHERE id = $1`, [ord.itemIds[0]])).rows[0];
  assert.equal(custodyBeforePay.custody_state, "stored");

  // Settle formal freight receivable via real Stripe webhook
  await payObligationsViaStripe(custA.client, receivableIds);

  // Register waybill via mobile after payment
  const regRes = await whAdminA.client.fetch(
    "/staff/mobile/inventory/waybill",
    {
      job_id: jobId,
      carton_id: cartonId,
      payload: { carrier_code: "zto", tracking_no: "ZTO770000111222", external_channel: "cainiao_merchant" },
    },
    "POST",
    200,
  );
  assert.equal(regRes.body.pc_handoff_url, "/wh/dispatch");
  assert.equal("actual_shipping_cost_cny_cents" in (regRes.body.dispatch ?? {}), false);
  assert.equal("cost_ledger_entry_id" in (regRes.body.dispatch ?? {}), false);

  // Now mobile handover scan passes payment/freeze guard, deducts inventory to outbound, and stops storage custody clocks
  const handoverPath="/staff/mobile/inventory/handover";
  const mobileHandover={
    job_id:jobId,carton_id:cartonId,warehouse_id:whAId,
    payload:{
      scanned_carton_code:cartonNo,carrier_code:"zto",
      tracking_no:"ZTO770000111222",evidence_ids:[handoverMedia],
    },
  };
  const handoverKey=randomUUID();
  const confirmHandover=(status=200)=>whAdminA.client.fetch(handoverPath,mobileHandover,"POST",status,handoverKey);
  const [handoverRes,retry]=await Promise.all([confirmHandover(),confirmHandover()]);
  assert.deepEqual(retry.body,handoverRes.body);
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_events WHERE entity_id=$1 AND action='handover'",
    [handoverRes.body.shipment_id])).rows[0].n,1);
  const assignWarehouse=(warehouseId:string)=>pool.query(
    "UPDATE staff_profiles SET allowed_warehouse_ids=ARRAY[$2::text] WHERE user_id=$1",[whAdminA.userId,warehouseId]);
  assert.equal((await assignWarehouse(whBId)).rowCount,1);
  try {
    const denied=await confirmHandover(403);
    assert.deepEqual(Object.keys(denied.body),["error"]);
    assert.equal(denied.body.error.code,"MOBILE_WAREHOUSE_SCOPE_DENIED");
  } finally {
    assert.equal((await assignWarehouse(whAId)).rowCount,1);
  }
  assert.deepEqual((await confirmHandover()).body,handoverRes.body);
  assert.equal(handoverRes.body.pc_handoff_url, "/wh/dispatch");
  assert.equal("actual_shipping_cost_cny_cents" in (handoverRes.body.dispatch ?? {}), false);
  assert.equal("cost_voucher_media_ids" in (handoverRes.body.dispatch ?? {}), false);

  const itemsAfter = (await pool.query<{ custody_state: string }>(`SELECT custody_state FROM warehouse_items WHERE id = ANY($1::uuid[])`, [ord.itemIds])).rows;
  assert(itemsAfter.every((r) => r.custody_state === "outbound"));

  const clocksAfter = (await pool.query<{ status: string }>(`SELECT status FROM storage_custody_clocks WHERE warehouse_item_id = ANY($1::uuid[])`, [ord.itemIds])).rows;
  assert(clocksAfter.every((c) => c.status === "dispatched_stopped"));

  // Duplicate handover scan is rejected (no duplicate shipment/deduction)
  const dupMedia = await createReadyMedia(whAdminA.userId, "dispatch", custA.orgId);
  await whAdminA.client.fetch(
    "/staff/mobile/inventory/handover",
    {
      job_id: jobId,
      carton_id: cartonId,
      payload: {
        scanned_carton_code: cartonNo,
        carrier_code: "zto",
        tracking_no: "ZTO770000111222",
        evidence_ids: [dupMedia],
      },
    },
    "POST",
    409,
  );
});

test("T77-4 (COM05 / COM06 / T41): offline drafts for putaway_move/stocktake_scan/pick_scan sync idempotently, log mis-picks, respect fixed-station lock & instant revocation", async () => {
  const ord = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, warehouseId: whAId, locationId: binA1Id, count: 1, tag: "OFF" });
  const stRes = await whAdminA.client.fetch("/staff/stocktakes", { location_ids: [binA2Id] }, "POST", 201);
  const stId = String(stRes.body.id);

  // Create pick-pack job on another item to test offline pick_scan (valid + mis-pick conflict)
  const ordPick = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, warehouseId: whAId, locationId: binA1Id, count: 1, tag: "OPK" });
  const plan = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: ordPick.itemIds, exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(plan.body.job.id);

  const dMove = `draft-move-${randomUUID()}`;
  const dPickOk = `draft-pick-ok-${randomUUID()}`;
  const dPickBad = `draft-pick-bad-${randomUUID()}`;
  const dStocktakeNotIn = `draft-st-miss-${randomUUID()}`;

  const syncRes = await whAdminA.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    {
      drafts: [
        {
          client_draft_id: dMove,
          draft_kind: "putaway_move",
          warehouse_id: whAId,
          payload: { item_code: ord.itemCodes[0], location_code: "A77-01-02", reason: "Offline putaway sync" },
        },
        {
          client_draft_id: dPickOk,
          draft_kind: "pick_scan",
          warehouse_id: whAId,
          payload: { job_id: jobId, scanned_code: ordPick.itemCodes[0] },
        },
        {
          client_draft_id: dPickBad,
          draft_kind: "pick_scan",
          warehouse_id: whAId,
          payload: { job_id: jobId, scanned_code: "S77-OFFLINE-MISPICK" },
        },
        {
          client_draft_id: dStocktakeNotIn,
          draft_kind: "stocktake_scan",
          warehouse_id: whAId,
          payload: { stocktake_id: stId, item_code: ord.itemCodes[0], status: "matched" },
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(syncRes.body.synced_count, 4);
  const byId = new Map<string, Record<string, unknown>>(syncRes.body.results.map((r: { client_draft_id: string }) => [r.client_draft_id, r]));
  assert.equal(byId.get(dMove)!.status, "committed");
  assert.equal(byId.get(dMove)!.pc_handoff_url, "/wh/putaway");
  assert.equal(byId.get(dPickOk)!.status, "committed");
  assert.equal(byId.get(dPickOk)!.pc_handoff_url, "/wh/packing");
  assert.equal(byId.get(dPickBad)!.status, "conflict_needs_pc");
  assert.equal(byId.get(dPickBad)!.error_code, "MIS_PICK_ITEM_MISMATCH");
  assert.equal(byId.get(dPickBad)!.pc_handoff_url, "/wh/packing");
  assert.equal(byId.get(dStocktakeNotIn)!.status, "conflict_needs_pc");
  assert.equal(byId.get(dStocktakeNotIn)!.pc_handoff_url, "/wh/stocktakes");

  // Offline mis-pick was persisted out-of-band in outbound_pick_scan_events!
  const offMisPickCnt = (
    await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM outbound_pick_scan_events WHERE job_id = $1 AND event_type = 'mis_pick_rejected' AND scanned_code = 'S77-OFFLINE-MISPICK'`,
      [jobId],
    )
  ).rows[0];
  assert.equal(Number(offMisPickCnt.cnt), 1);

  // Replaying dMove & dPickOk returns deduped: true without double moves or duplicate pick events
  const moveEventsBefore = (await pool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM storage_events WHERE item_id = $1`, [ord.itemIds[0]])).rows[0];
  const replay = await whAdminA.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    {
      drafts: [
        { client_draft_id: dMove, draft_kind: "putaway_move", warehouse_id: whAId, payload: { item_code: ord.itemCodes[0], location_code: "A77-01-02" } },
        { client_draft_id: dPickOk, draft_kind: "pick_scan", warehouse_id: whAId, payload: { job_id: jobId, scanned_code: ordPick.itemCodes[0] } },
      ],
    },
    "POST",
    200,
  );
  assert(replay.body.results.every((r: { deduped: boolean }) => r.deduped === true));
  const moveEventsAfter = (await pool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM storage_events WHERE item_id = $1`, [ord.itemIds[0]])).rows[0];
  assert.equal(moveEventsAfter.cnt, moveEventsBefore.cnt);

  // COM05: While in fixed_capture_station mode, ALL 214B handheld operations block 409 MOBILE_MODE_HANDOFF_REQUIRED
  const camId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, auth_generation
     ) VALUES ($1, $2, $3, 'camera', 'warehouse_owned', $4, 'approved', 'online', 1)`,
    [camId, `CAM77-${camId.slice(0, 6)}`, whAId, sha256(`fp-${camId}`)],
  );
  await whAdminA.client.fetch("/staff/mobile/mode-switch", { mode: "fixed_capture_station", device_id: camId, warehouse_id: whAId }, "POST", 200);
  const fixedHome = await whAdminA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(fixedHome.body.mode_isolation, "fixed_capture_station");
  assert.deepEqual(fixedHome.body.active_stocktakes_preview, []);
  assert.deepEqual(fixedHome.body.active_pick_pack_jobs_preview, []);

  for (const [path, payload] of [
    ["/staff/mobile/inventory/move", { item_code: ord.itemCodes[0], location_code: "A77-01-01" }],
    ["/staff/mobile/inventory/stocktake", { stocktake_id: stId, item_code: ord.itemCodes[0], status: "matched" }],
    ["/staff/mobile/inventory/pick", { job_id: jobId, scanned_code: ordPick.itemCodes[0] }],
    ["/staff/mobile/inventory/handover", { job_id: jobId, carton_id: randomUUID(), payload: {} }],
  ] as const) {
    const blocked = await whAdminA.client.fetch(path, payload, "POST", 409);
    assert.equal(blocked.body.error.code, "MOBILE_MODE_HANDOFF_REQUIRED");
  }

  // Switch back cleanly to handheld_mobile
  await whAdminA.client.fetch("/staff/mobile/mode-switch", { mode: "handheld_mobile", release_active_lease: true }, "POST", 200);

  // P1-4: concurrent offline sync requests with distinct idempotency keys & overlapping client_draft_id return 200 (1 committed + 1 deduped, zero 23505)
  const ordConc = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, warehouseId: whAId, locationId: binA1Id, count: 1, tag: "CNC" });
  const concDraftId = `draft-conc-${randomUUID()}`;
  const [concA, concB] = await Promise.all([
    whAdminA.client.fetch(
      "/staff/mobile/offline-drafts/sync",
      { drafts: [{ client_draft_id: concDraftId, draft_kind: "putaway_move", warehouse_id: whAId, payload: { item_code: ordConc.itemCodes[0], location_code: "A77-01-02" } }] },
      "POST",
      200,
      randomUUID(),
    ),
    whAdminA.client.fetch(
      "/staff/mobile/offline-drafts/sync",
      { drafts: [{ client_draft_id: concDraftId, draft_kind: "putaway_move", warehouse_id: whAId, payload: { item_code: ordConc.itemCodes[0], location_code: "A77-01-02" } }] },
      "POST",
      200,
      randomUUID(),
    ),
  ]);
  const dedupFlags = [concA.body.results[0].deduped, concB.body.results[0].deduped].sort();
  assert.deepEqual(dedupFlags, [false, true]);
  const concMoveCount = (await pool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM storage_events WHERE item_id = $1`, [ordConc.itemIds[0]])).rows[0];
  assert.equal(Number(concMoveCount.cnt), 1);

  // P1-3: a customer-kind session belonging to an account that also has staff_roles MUST NOT elevate to staff mobile access
  const dualUser = await createCustomer("w77-dual-cust");
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, 'warehouse_admin')`, [dualUser.userId]);
  await dualUser.client.fetch("/staff/mobile/home", undefined, "GET", 403);

  // Instant revocation of offboarded mobile user blocks new 214B calls with 403 MOBILE_SESSION_REVOKED
  const revStaff = await createStaff(["warehouse_admin"], "w77-revoke", [whAId]);
  await pool.query(`UPDATE staff_profiles SET employment_status = 'offboarded' WHERE user_id = $1`, [revStaff.userId]);
  const revErr = await revStaff.client.fetch("/staff/mobile/inventory/move", { item_code: ord.itemCodes[0], location_code: "A77-01-01" }, "POST", 403);
  assert.equal(revErr.body.error.code, "MOBILE_SESSION_REVOKED");
});

test("T77-5 (CAP13 / CAP17 / COM19 / Protected Boundaries): verifies role-based PC handoff links, customer denial, and untouched adminTabs boundary", async () => {
  await custA.client.fetch("/staff/mobile/stocktakes", undefined, "GET", 403);
  await custA.client.fetch("/staff/mobile/pick-pack/jobs", undefined, "GET", 403);
  await custA.client.fetch("/staff/mobile/inventory/putaway", { item_code: "S1", location_code: "A1" }, "POST", 403);

  const whHome = await whAdminA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  const hrefs = (whHome.body.pc_handoff_links as Array<{ href: string }>).map((l) => l.href);
  for (const expectedHref of ["/wh/receiving", "/wh/scan", "/wh/putaway", "/wh/stocktakes", "/wh/packing", "/wh/dispatch", "/wh/notifications"]) {
    assert(hrefs.includes(expectedHref), `Missing PC handoff link ${expectedHref}`);
  }

  const finHome = await financeStaff.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  const finHrefs = (finHome.body.pc_handoff_links as Array<{ href: string }>).map((l) => l.href);
  assert.deepEqual(finHrefs, ["/wh/notifications"]);

  // Protected admin tab boundary invariant
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);
});
