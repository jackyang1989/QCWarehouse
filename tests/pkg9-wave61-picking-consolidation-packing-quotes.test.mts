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
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs, customerTabs } = await import("../packages/core/portal-routes");
const { convertCnyCentsToUsdCents } = await import("../packages/core/freight-engine");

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
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 500)})`);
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
      [userId, `EMP61-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW61${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

const FORBIDDEN_COST_KEYS = new Set([
  "first_cost_cny_cents",
  "extra_cost_cny_cents",
  "cost_cny_cents",
  "cost_usd_cents",
  "gross_margin_cny_cents",
  "gross_margin_usd_cents",
  "handling_fee_cost_cny_cents",
  "pickup_fee_cost_cny_cents",
  "packing_material_cost_cny_cents",
]);

function assertNoCostKeys(obj: unknown, label = "root") {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoCostKeys(v, `${label}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    assert.equal(FORBIDDEN_COST_KEYS.has(k), false, `Internal cost key '${k}' leaked at ${label}.${k}`);
    assertNoCostKeys(v, `${label}.${k}`);
  }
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
let whAdmin1: Awaited<ReturnType<typeof createStaff>>;
let whAdmin2: Awaited<ReturnType<typeof createStaff>>;
let noMfaWhAdmin1: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let wh1Id: string;
let wh2Id: string;
let locA1Id: string;
let locB2Id: string;
let szRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };
let freightTemplateId: string;
let forwarderBookId: string;
let sellerBookId: string;
let cartonTemplateId: string;

async function createOrderWithItems(args: {
  orgId: string;
  userId: string;
  count: number;
  orderState: string;
  locationId: string;
  warehouseId: string;
  conditionState?: "good" | "damaged";
  identityState?: "identified" | "quarantined";
  commissionState?: "assigned_to_order" | "uncommissioned";
  supplierAlias?: string;
  tag: string;
}) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, $5, 1, 8800, 'USD', now())`,
    [orderId, args.orgId, args.userId, `QW61${args.tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, args.orderState],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, $8::jsonb)`,
    [
      lineId,
      args.orgId,
      orderId,
      tplRef.offer_id,
      tplRef.category_id,
      tplRef.template_version_id,
      args.count,
      JSON.stringify(args.supplierAlias ? { supplier_alias: args.supplierAlias } : {}),
    ],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P61-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, args.warehouseId, args.locationId, superAdmin.userId],
  );

  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  for (let i = 1; i <= args.count; i++) {
    const expId = randomUUID();
    const itemId = randomUUID();
    const itemCode = `ITM61-${args.tag}-${i}-${itemId.slice(0, 4).toUpperCase()}`;
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [expId, lineId, i, JSON.stringify({ name: `Sample-${args.tag}-${i}`, ...(args.supplierAlias ? { supplier_alias: args.supplierAlias } : {}) })],
    );
    await pool.query(
      `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'stored', now(), 'physical_unit', $9)`,
      [
        itemId,
        itemCode,
        args.orgId,
        pkgId,
        args.locationId,
        randomUUID(),
        args.identityState ?? "identified",
        args.conditionState ?? "good",
        args.commissionState ?? "assigned_to_order",
      ],
    );
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [randomUUID(), args.orgId, lineId, expId, itemId],
    );
    itemIds.push(itemId);
    itemCodes.push(itemCode);
  }
  return { orderId, lineId, itemIds, itemCodes };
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
  locB2Id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳61主打包仓', 'Shenzhen WH61 Primary', 'active', true, true, true, true),
            ($3, $4, '广州61分仓', 'Guangzhou WH61 Secondary', 'active', true, true, true, true)`,
    [wh1Id, `WH61A-${wh1Id.slice(0, 4)}`, wh2Id, `WH61B-${wh2Id.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A-01-01', 'post_inspection', 500, true, $3),
            ($2, 'B-02-01', 'post_inspection', 500, true, $3)`,
    [locA1Id, locB2Id, wh1Id],
  );

  superAdmin = await createStaff(["super_admin"], "sa-224", [wh1Id, wh2Id], true);
  reviewerAdmin = await createStaff(["reviewer"], "rev-224", [wh1Id], true);
  whAdmin1 = await createStaff(["warehouse_admin"], "wh1-224", [wh1Id], true);
  whAdmin2 = await createStaff(["warehouse_admin"], "wh2-224", [wh2Id], true);
  noMfaWhAdmin1 = await createStaff(["warehouse_admin"], "nomfa-224", [wh1Id], false);
  custA = await createCustomer("custA-224");
  custB = await createCustomer("custB-224");

  // Legal entity & primary Stripe merchant for formal receivable materialization
  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W61-LE",
      entity_type: "company",
      public_trade_name: "QCW Wave61 HK",
      legal_name: "QCW Wave61 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W61-01",
      contact_email: "w61@qcw.test",
      service_address: "Suite 61, Hong Kong",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leRes.body.id}/activate`, { is_default_for_new_orders: true, reason: "Activate W61 LE" });
  const mRes = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w61-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leRes.body.id,
      external_account_id: "acct_w61_sandbox_001",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6101",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${mRes.body.id}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w61_0000" });

  // Publish CNY_USD FX rate & 5-mode freight template (first 1kg=1000 fen, extra 0.5kg=200 fen + handling=300 fen)
  await superAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
  const frtRes = await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "W61_STD_WEIGHT",
      name_zh: "W61标准快递",
      name_en: "W61 Standard Freight",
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

  // Create customer A addresses (preserving forwarder identifier text inside recipient_name & detail_address without standalone member_code)
  const fwdAddr = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "深圳集运1号仓",
      is_default_forwarder: true,
      confirmed: true,
      recipient_name: "林转运 (转ID:JK889900)",
      contact_phone_raw: "13800138061",
      ...szRegion,
      detail_address: "福永物流园B栋108号 会员入库号:JK889900",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  forwarderBookId = String(fwdAddr.body.id);

  const selAddr = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "supplier_return",
      nickname: "广州卖家退货仓",
      confirmed: true,
      recipient_name: "张卖家退货部",
      contact_phone_raw: "13900139061",
      ...szRegion,
      detail_address: "工业大道88号退货签收组",
      market_scope: "cn_mainland",
    },
    "POST",
    201,
  );
  sellerBookId = String(selAddr.body.id);

  // Create reusable packing carton template
  const tplCarton = await whAdmin1.client.fetch(
    "/staff/packing/carton-templates",
    {
      warehouse_id: wh1Id,
      code: "CTN-W61-M",
      name_zh: "中型五层瓦楞箱",
      name_en: "Medium 5-Ply Carton",
      length_cm: 40,
      width_cm: 30,
      height_cm: 25,
      tare_weight_g: 420,
      material_cost_cny_cents: 450,
      material_sell_cny_cents: 900,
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

test("T61-1 (SHP-01 / T79): Cross-order 17-item consolidation, 18th seller return, double-lock, cross-org, freeze/benchmark guards & defective-item allowance", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 6, orderState: "report_ready", locationId: locB2Id, warehouseId: wh1Id, tag: "O1" });
  const o2 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 6, orderState: "action_pending", locationId: locA1Id, warehouseId: wh1Id, tag: "O2" });
  // Include a customer-authorized damaged item inside o3 to prove quality defects never auto-block customer dispatch!
  const o3 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 5, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, conditionState: "damaged", tag: "O3" });
  const sellerRetOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locB2Id, warehouseId: wh1Id, supplierAlias: "Sup-W61", tag: "RET" });

  // Also test guards: cross-org item, quarantined item, active order_blocks item, and golden benchmark item
  const custBOrd = await createOrderWithItems({ orgId: custB.orgId, userId: custB.userId, count: 1, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, tag: "CB" });
  const quarOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, identityState: "quarantined", tag: "QUR" });
  const blkOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, tag: "BLK" });
  await pool.query(`INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at) VALUES ($1,$2,'report_correction_freeze','blk-61',now())`, [randomUUID(), blkOrd.orderId]);

  const gsbOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, tag: "GSB" });
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (id, benchmark_code, org_id, item_id, order_id, warehouse_id, category_slug, version, state, archived_measurement_spec_hash, proposed_by)
     VALUES ($1,$2,$3,$4,$5,$6,'apparel-knit',1,'sealed',$7,$8)`,
    [randomUUID(), `GSB-61-${randomUUID().slice(0, 5)}`, custA.orgId, gsbOrd.itemIds[0], gsbOrd.orderId, wh1Id, sha256("gsb61"), superAdmin.userId],
  );

  for (const state of ["pending","mismatch"]) {
    await pool.query("UPDATE warehouse_items SET identity_state=$2 WHERE id=$1",[o1.itemIds[0],state]);
    const badIdentity = await custA.client.fetch("/me/dispatch/consolidate",{
      item_ids:[o1.itemIds[0]],exit_channel:"to_forwarder",address_book_id:forwarderBookId,
    },"POST",409);
    assert.equal(badIdentity.body.error.code,"ITEM_FROZEN_OR_BLOCKED");
  }
  await pool.query("UPDATE warehouse_items SET identity_state='identified' WHERE id=$1",[o1.itemIds[0]]);
  const sellerSnapshot = (await pool.query("SELECT latest_snapshot_id FROM customer_address_book WHERE id=$1",[sellerBookId])).rows[0];
  const mismatch = await custA.client.fetch("/me/dispatch/consolidate",{
    item_ids:[o1.itemIds[0]],exit_channel:"to_forwarder",address_book_id:forwarderBookId,
    address_snapshot_id:sellerSnapshot.latest_snapshot_id,
  },"POST",409);
  assert.equal(mismatch.body.error.code,"ADDRESS_SNAPSHOT_MISMATCH");

  // Reject cross-org mix
  const crossOrgFail = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: [o1.itemIds[0], custBOrd.itemIds[0]], exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    403,
  );
  assert.equal(crossOrgFail.body.error.code, "CROSS_ORG_CONSOLIDATION_FORBIDDEN");

  // Reject quarantined, order-blocked, and golden-benchmark locked items
  for (const badId of [quarOrd.itemIds[0], blkOrd.itemIds[0], gsbOrd.itemIds[0]]) {
    const blocked = await custA.client.fetch(
      "/me/dispatch/consolidate",
      { item_ids: [badId], exit_channel: "to_forwarder", address_book_id: forwarderBookId },
      "POST",
      409,
    );
    assert.equal(blocked.body.error.code, "ITEM_FROZEN_OR_BLOCKED");
  }

  // Successfully consolidate all 17 items across o1 (6) + o2 (6) + o3 (5, including damaged defect sample)!
  const all17 = [...o1.itemIds, ...o2.itemIds, ...o3.itemIds];
  assert.equal(all17.length, 17);
  const consolidated = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: all17, exit_channel: "to_forwarder", address_book_id: forwarderBookId, customer_note: "17件跨订单合箱" },
    "POST",
    201,
  );
  assert.equal(consolidated.body.pick_list.length, 17);
  const staffDetail = (await whAdmin1.client.fetch(`/staff/packing/jobs/${consolidated.body.job.id}`)).body;
  assert.deepEqual(staffDetail.customer_dispatch_notes,["17件跨订单合箱"]);
  assert.equal(JSON.stringify(staffDetail).includes("authorization_snapshot"),false);
  const customerList = (await custA.client.fetch("/me/outbound-shipments")).body;
  assert.equal(JSON.stringify(customerList).includes("customer_dispatch_notes"),false);
  const amend = await custA.client.fetch(`/dispatch-batches/${consolidated.body.dispatch_batch_id}/amend`,{
    revision:1,address_book_id:forwarderBookId,address_snapshot_id:sellerSnapshot.latest_snapshot_id,
  },"POST",409);
  assert.equal(amend.body.error.code,"ADDRESS_SNAPSHOT_MISMATCH");
  // Pick list must be sorted by location_code (A-01-01 items before B-02-01 items)
  assert.equal(consolidated.body.pick_list[0].location_code, "A-01-01");
  assert.equal(consolidated.body.pick_list[16].location_code, "B-02-01");

  // Attempting to double-lock any of those 17 items in a second batch fails with ITEM_ALREADY_LOCKED_FOR_DISPATCH
  const dupLock = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: [o1.itemIds[0]], exit_channel: "to_domestic_address", address_book_id: sellerBookId },
    "POST",
    409,
  );
  assert.equal(dupLock.body.error.code, "ITEM_ALREADY_LOCKED_FOR_DISPATCH");

  // Meanwhile the remaining 18th item on the same customer plans a separate seller return with independent address!
  const ret18 = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: sellerRetOrd.itemIds, exit_channel: "return_to_seller", address_book_id: sellerBookId },
    "POST",
    201,
  );
  assert.equal(ret18.body.pick_list.length, 1);
  assert.notEqual(ret18.body.job.id, consolidated.body.job.id);
  assert.deepEqual((await whAdmin1.client.fetch(`/staff/packing/jobs/${ret18.body.job.id}`)).body.customer_dispatch_notes,[]);
});

test("T61-2 (UX-W09 / §61.3): Mis-pick rejection, disjoint 2-carton weigh/seal, formal freight+material receivables, cost redaction & custody preservation", async () => {
  const oPack = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 3, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, tag: "PCK" });
  const decoyOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locB2Id, warehouseId: wh1Id, tag: "DCY" });

  const planRes = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: oPack.itemIds, exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(planRes.body.job.id);

  // Scan unrelated decoy item -> rejected 409 MIS_PICK_ITEM_MISMATCH + logged in outbound_pick_scan_events after rollback
  const misPick = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/pick-scan`,
    { scanned_code: decoyOrd.itemCodes[0], note: "Scanned wrong bin item" },
    "POST",
    409,
  );
  assert.equal(misPick.body.error.code, "MIS_PICK_ITEM_MISMATCH");
  const misPickEvents = (
    await pool.query<{ event_type: string; scanned_code: string }>(
      `SELECT event_type, scanned_code FROM outbound_pick_scan_events WHERE job_id = $1 AND event_type = 'mis_pick_rejected'`,
      [jobId],
    )
  ).rows;
  assert.equal(misPickEvents.length, 1, "mis_pick_rejected event must be persisted even after 409 TX rollback");
  assert.equal(misPickEvents[0].scanned_code, decoyOrd.itemCodes[0]);

  // Valid pick scans for all 3 items
  for (const code of oPack.itemCodes) {
    await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: code }, "POST", 200);
  }

  // Attempting formal quote BEFORE cartons/weights are sealed -> 409 PACKING_INCOMPLETE
  const quoteBeforePack = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/formal-quote`,
    { template_id: freightTemplateId },
    "POST",
    409,
  );
  assert.equal(quoteBeforePack.body.error.code, "PACKING_INCOMPLETE");

  // Pack 2 items into Carton 1 (using carton template + actual scale weight 1500g -> extra step 0.5kg => 1000+200=1200 fen freight + 900 fen carton material)
  const c1Res = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    {
      carton_template_id: cartonTemplateId,
      item_ids: [oPack.itemIds[0], oPack.itemIds[1]],
      actual_weight_g: 1500,
      weigh_source: "electronic_scale",
    },
    "POST",
    201,
  );
  const carton1Id = String(c1Res.body.carton.id);

  // Attempting to assign already-cartonized item[0] to Carton 2 -> 409 ITEM_ALREADY_LOCKED_FOR_DISPATCH
  const dupCartonFail = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: [oPack.itemIds[0], oPack.itemIds[2]], actual_weight_g: 800 },
    "POST",
    409,
  );
  assert.equal(dupCartonFail.body.error.code, "ITEM_ALREADY_LOCKED_FOR_DISPATCH");

  // Pack 3rd item into Carton 2 (900g -> first 1kg = 1000 fen + 900 fen carton material)
  const c2Res = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: [oPack.itemIds[2]], actual_weight_g: 900, weigh_source: "manual_verified" },
    "POST",
    201,
  );
  const carton2Id = String(c2Res.body.carton.id);

  // Seal both cartons -> job advances to weighed_ready_for_quote
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${carton1Id}/seal`, {}, "POST", 200);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${carton2Id}/seal`, {}, "POST", 200);

  // Issue formal freight quote + recomputable receivables
  const quoted = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/formal-quote`,
    { template_id: freightTemplateId, note: "2 cartons weighed and sealed" },
    "POST",
    201,
  );
  assert.equal(quoted.body.job.status, "quoted_pending_payment");
  assert.equal(quoted.body.receivables.length, 2, "Expected both domestic_freight and packing_handling receivables");
  const recPurposes = quoted.body.receivables.map((r: { purpose: string }) => r.purpose).sort();
  assert.deepEqual(recPurposes, ["domestic_freight", "packing_handling"]);
  const packRec = quoted.body.receivables.find((r: { purpose: string }) => r.purpose === "packing_handling");
  assert.equal(
    packRec.amount_cents,
    convertCnyCentsToUsdCents(300, "7.200000") + convertCnyCentsToUsdCents(2200, "7.200000"),
    "packing_handling must include both material_sell and template handling_sell converted via exact active FX",
  );

  // Reading job detail in quoted_pending_payment MUST succeed (200), whereas sealing cartons in quoted_pending_payment MUST be rejected (409)
  const quotedDetail = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}`);
  assert.equal(quotedDetail.body.job.status, "quoted_pending_payment");
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${carton1Id}/seal`, {}, "POST", 409);

  // Customer view (PAGE-C30) MUST strip all internal cost/margin fields
  const custShip = await custA.client.fetch("/me/outbound-shipments");
  assertNoCostKeys(custShip.body);

  // Critical invariant: packing & quoting NEVER changes physical custody to outbound (still stored!)
  const custodyRows = (
    await pool.query<{ custody_state: string }>(`SELECT custody_state FROM warehouse_items WHERE id = ANY($1::uuid[])`, [oPack.itemIds])
  ).rows;
  assert(custodyRows.every((r) => r.custody_state === "stored"), "Packing prep must not prematurely decrement inventory");
});

test("T61-3 (R07 / §62.1 Prepaid Label & Switches): Channel defaults/MFA toggle, pre-report legal exit, and $0-freight prepaid seller return", async () => {
  // GET dispatch-channels must enforce auth + RBAC + warehouse scope
  const anon = new Client();
  await anon.fetch(`/staff/warehouses/${wh1Id}/dispatch-channels`, undefined, "GET", 401);
  await custA.client.fetch(`/staff/warehouses/${wh1Id}/dispatch-channels`, undefined, "GET", 403);
  await whAdmin2.client.fetch(`/staff/warehouses/${wh1Id}/dispatch-channels`, undefined, "GET", 403);

  // Verify default channel policy: 3 domestic ON, 3 pickup/self-pickup OFF, international_direct always OFF
  const defaultPol = await whAdmin1.client.fetch(`/staff/warehouses/${wh1Id}/dispatch-channels`);
  assert.equal(defaultPol.body.to_forwarder, true);
  assert.equal(defaultPol.body.customer_courier_pickup, false);
  assert.equal(defaultPol.body.customer_self_pickup, false);
  assert.equal(defaultPol.body.international_direct, false);

  // Attempting international_direct = true MUST be permanently rejected
  const intlBlocked = await whAdmin1.client.fetch(
    `/staff/warehouses/${wh1Id}/dispatch-channels`,
    { international_direct: true, reason: "Attempt international enable" },
    "PUT",
    409,
  );
  assert.equal(intlBlocked.body.error.code, "DISPATCH_CHANNEL_DISABLED");

  // An inspecting order WITHOUT published report or pre_report_exit_reason MUST be rejected (PRE_REPORT_EXIT_INVALID)
  const uninspOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "inspecting", locationId: locA1Id, warehouseId: wh1Id, tag: "NOEX" });
  const noReportFail = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: uninspOrd.itemIds, exit_channel: "return_to_seller", address_book_id: sellerBookId },
    "POST",
    409,
  );
  assert.equal(noReportFail.body.error.code, "PRE_REPORT_EXIT_INVALID");

  // Normal inspecting item WITHOUT mismatch/wrong_item_hold evidence CANNOT abuse pre_report_exit_reason='wrong_item_received'
  const fakeWrongItem = await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: uninspOrd.itemIds,
      exit_channel: "return_to_seller",
      pre_report_exit_reason: "wrong_item_received",
      address_book_id: sellerBookId,
    },
    "POST",
    409,
  );
  assert.equal(fakeWrongItem.body.error.code, "PRE_REPORT_EXIT_INVALID");

  // Record authentic wrong-item / identity-mismatch evidence on the item
  await pool.query(
    `UPDATE warehouse_items SET identity_state = 'mismatch', commission_state = 'wrong_item_hold' WHERE id = $1`,
    [uninspOrd.itemIds[0]],
  );

  // Pickup channel disabled by default -> rejected with DISPATCH_CHANNEL_DISABLED
  const pickupDisabled = await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: uninspOrd.itemIds,
      exit_channel: "customer_courier_pickup",
      pre_report_exit_reason: "wrong_item_received",
      address_book_id: sellerBookId,
    },
    "POST",
    409,
  );
  assert.equal(pickupDisabled.body.error.code, "DISPATCH_CHANNEL_DISABLED");

  const rejected = await whAdmin1.client.fetch(`/staff/warehouse/items/${uninspOrd.itemIds[0]}/waiting-clock`,{
    reason:"Warehouse seller return waiting fixture",free_days_override:15,
  },"POST",409);
  assert.equal(rejected.body.error.code,"STORAGE_WAITING_REVIEW_REQUIRED");
  assert.equal((await pool.query("SELECT 1 FROM storage_custody_clocks WHERE warehouse_item_id=$1",[uninspOrd.itemIds[0]])).rowCount,0);
  // Also retain a pre-upgrade, unproved waiting record. Verify every real
  // packing/hold transition below without turning it into a charge.
  const waiting=(await pool.query(`INSERT INTO storage_custody_clocks(org_id,warehouse_item_id,order_id,order_line_id,
      clock_kind,status,locked_policy_snapshot,free_window_days,free_started_at,free_until_at)
    VALUES ($1,$2,$3,$4,'customer_waiting','waiting_free','{}',15,now(),now()+interval '15 days') RETURNING id`,
    [custA.orgId,uninspOrd.itemIds[0],uninspOrd.orderId,uninspOrd.lineId])).rows[0];
  const history=(await custA.client.fetch(`/orders/${uninspOrd.orderId}/storage`)).body;
  assert.equal(history.items[0].free_until_at,null);
  assert.equal(history.items[0].outstanding_cents,null);
  assert.equal(history.total_outstanding_cents,null);
  assert(history.pending_reviews.some((r:{reason:string})=>r.reason==="waiting_unverified"));
  const readClock = async () => (await pool.query("SELECT * FROM storage_custody_clocks WHERE id=$1",[waiting.id])).rows[0];
  for (const deadline of [undefined,new Date(Date.now()-60000).toISOString()]) {
    const denied = await custA.client.fetch("/me/dispatch/consolidate",{
      item_ids:uninspOrd.itemIds,exit_channel:"return_to_seller",pre_report_exit_reason:"wrong_item_received",
      address_book_id:sellerBookId,prepaid_label_info:{
        carrier_code:"sf_express",waybill_no:"SF999888777666",return_deadline_at:deadline,
      },
    },"POST",deadline ? 409 : 422);
    assert.equal(denied.body.error.code,deadline?"RETURN_DEADLINE_EXPIRED":"PREPAID_LABEL_REVIEW_REQUIRED");
    assert.equal((await readClock()).status,"waiting_free");
  }

  const requestExit=`/orders/${uninspOrd.orderId}/send-items/exit-request`;
  const earlyBody={item_ids:uninspOrd.itemIds,reason:"wrong_item",exit_action:"return_to_seller",
    customer_note:"Return the wrong item to the seller."};
  const earlyPlan={item_ids:uninspOrd.itemIds,exit_channel:"return_to_seller",pre_report_exit_reason:"wrong_item_received",
    address_book_id:sellerBookId};
  const deniedBefore=await custA.client.fetch("/me/dispatch/consolidate",earlyPlan,"POST",409);
  assert.equal(deniedBefore.body.error.code,"PRE_REPORT_EXIT_INVALID");
  const requested=(await custA.client.fetch(requestExit,{...earlyBody,address_book_id:sellerBookId},"POST",201)).body;
  const reviewedPlan={...earlyPlan,exit_request_id:requested.id};
  const matchingReview=`/staff/exit-requests/${requested.id}/review`;
  const approval={decision:"approve",note:"Confirmed wrong physical item, recipient and return authority."};
  const inbox=async (client:Client)=>(await client.fetch("/staff/exit-requests")).body.items.some((x:{id:string})=>x.id===requested.id);
  assert.equal(await inbox(whAdmin1.client),true);
  assert.equal(await inbox(whAdmin2.client),false);
  await whAdmin2.client.fetch(matchingReview,approval,"POST",403);
  await custA.client.fetch("/me/dispatch/consolidate",reviewedPlan,"POST",409);
  await whAdmin1.client.fetch(matchingReview,approval);
  assert.equal(await inbox(whAdmin1.client),false);
  await custA.client.fetch("/me/dispatch/consolidate",{...reviewedPlan,address_book_id:undefined,
    destination:{recipient:"Different seller",phone:"13800000061",address:"A different return destination"}},"POST",409);
  await assert.rejects(()=>pool.query("UPDATE pre_report_exit_requests SET reason='cannot_inspect' WHERE id=$1",[requested.id]),
    (e:{code:string})=>e.code==="55000");
  await assert.rejects(()=>pool.query("UPDATE pre_report_exit_scopes SET item_ids=ARRAY[$2::uuid] WHERE request_id=$1",
    [requested.id,randomUUID()]),(e:{code:string})=>e.code==="55000");

  // Customer submitting prepaid_label_info with verified:true is FORCED to verified:false until staff verifies!
  const prepaidPlan = await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: uninspOrd.itemIds,
      exit_request_id:requested.id,
      exit_channel: "return_to_seller",
      pre_report_exit_reason: "wrong_item_received",
      address_book_id: sellerBookId,
      prepaid_label_info: {
        verified: true,
        carrier_code: "sf_express",
        waybill_no: "SF999888777666",
        seller_return_ref: "RMA-W61-01",
        return_deadline_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      },
    },
    "POST",
    201,
  );
  assert.equal(prepaidPlan.body.job.prepaid_label_info.verified, false, "Customer must never self-verify prepaid labels");
  const preJobId = String(prepaidPlan.body.job.id);
  const review = async () => (await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}`)).body.prepaid_label_review;
  assert.equal((await review()).state,"awaiting_seal");
  await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/pick-scan`, { scanned_code: uninspOrd.itemCodes[0] }, "POST", 200);
  const cPre = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${preJobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: uninspOrd.itemIds, actual_weight_g: 750 },
    "POST",
    201,
  );
  await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/cartons/${cPre.body.carton.id}/seal`, {}, "POST", 200);

  assert.equal((await review()).state,"review_required");
  const notVerified = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/formal-quote`,{},"POST",409);
  assert.equal(notVerified.body.error.code,"PREPAID_LABEL_REVIEW_REQUIRED");
  // Staff verifies prepaid seller label
  const verifiedJob = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${preJobId}/verify-prepaid-label`,
    { verified: true, note: "Confirmed seller QR waybill SF999888777666" },
    "POST",
    200,
  );
  assert.equal(verifiedJob.body.job.prepaid_label_info.verified, true);
  assert.equal(verifiedJob.body.prepaid_label_review.state,"verified");

  // Expired FX rate MUST be rejected with 422 FREIGHT_FX_UNAVAILABLE (no hardcoded fallback)
  await pool.query(`UPDATE freight_fx_rates SET effective_at = effective_at - interval '2 days', expires_at = now() - interval '1 hour'`);
  const fxExpiredFail = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/formal-quote`, {}, "POST", 422);
  assert.equal(fxExpiredFail.body.error.code, "FREIGHT_FX_UNAVAILABLE");
  await pool.query(`UPDATE freight_fx_rates SET expires_at = now() + interval '7 days'`);

  const preQuoted = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/formal-quote`, {}, "POST", 201);
  assert.equal(preQuoted.body.quote.carrier_freight_usd_cents, 0, "Verified prepaid label must not double-charge carrier freight");
  assert.equal(
    preQuoted.body.quote.packing_handling_usd_cents,
    convertCnyCentsToUsdCents(1100, "7.200000"),
    "Independent carton material + handling fee must apply via active FX",
  );
  assert.equal(preQuoted.body.receivables.length, 1);
  assert.equal(preQuoted.body.receivables[0].purpose, "packing_handling");

  const prepaidQuoteId=preQuoted.body.quote.quote_id;
  const prepaidBatchId=prepaidPlan.body.job.dispatch_batch_id;
  const customerQuote=await custA.client.fetch(`/quotes/${prepaidQuoteId}`);
  const orderQuote=await custA.client.fetch(`/orders/${uninspOrd.orderId}/quotes/${prepaidQuoteId}`);
  const batchQuote=(await custA.client.fetch(`/dispatch-batches/${prepaidBatchId}`)).body.quotes.find((quote:{id:string})=>quote.id===prepaidQuoteId);
  const shipmentQuote=(await custA.client.fetch("/me/outbound-shipments")).body.items.find((item:{job:{id:string}})=>item.job.id===preJobId)?.active_quote;
  const customerOrder=await custA.client.fetch(`/orders/${uninspOrd.orderId}`);
  assert.equal(customerQuote.body.unified_dispatch_billing,true);
  assert.equal(orderQuote.body.unified_dispatch_billing,true);
  assert.equal(customerOrder.body.quotes.find((quote:{id:string})=>quote.id===prepaidQuoteId)?.unified_dispatch_billing,true);
  const lockedInstruction=customerOrder.body.items.find((item:{item_id:string})=>item.item_id===uninspOrd.itemIds[0])?.instruction;
  assert.equal(lockedInstruction?.state,"requested");
  assert.equal(lockedInstruction?.can_cancel,false);
  for (const quote of [customerQuote.body,orderQuote.body,batchQuote,shipmentQuote]) {
    assert.equal(quote.id,prepaidQuoteId);
    assert.equal(quote.snapshot.billing_mode,"prepaid_seller_label");
    assert.equal(quote.snapshot.parcels[0].amount_cents,0);
    assert.equal(quote.amount_cents,preQuoted.body.quote.amount_cents);
    assert(!Object.hasOwn(quote.snapshot,"prepaid_label_info"));
  }
  const frozenQuote=(await pool.query("select snapshot from dispatch_quote_versions where id=$1",[prepaidQuoteId])).rows[0].snapshot;
  assert.equal(frozenQuote.prepaid_label_info.verified_by,whAdmin1.userId);
  assert.equal(frozenQuote.prepaid_label_info.verification_note,"Confirmed seller QR waybill SF999888777666");
  assert.match(frozenQuote.prepaid_label_info.verified_scope_sha256,/^[a-f0-9]{64}$/);
  await custB.client.fetch(`/quotes/${prepaidQuoteId}`,undefined,"GET",404);

  // Check the active pack binding at release too, including labels covering
  // only carrier freight (independently billed handling remains due).
  const verdict = () => whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/release-eligibility`);
  assert.equal((await verdict()).body.blockers.some((b:{code:string})=>b.code==="PREPAID_LABEL_REVIEW_REQUIRED"),false);
  await pool.query("UPDATE dispatch_quote_versions SET expires_at=now()-interval '1 minute' WHERE id=$1",
    [preQuoted.body.quote.quote_id]);
  assert((await verdict()).body.blockers.some((b:{code:string})=>b.code==="PREPAID_LABEL_REVIEW_REQUIRED"));
  assert.equal((await review()).state,"not_releasable");
  await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/verify-prepaid-label`,{
    verified:true,note:"Cannot bypass the outstanding handling obligation",
  },"POST",409);
  const newReturn={recipient:"Seller",phone:"13800138061",address:"Confirmed new seller address"};
  const unauthorized=await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/reopen-repack`,
    {reason:"Not yet approved for this address",new_destination:newReturn},"POST",409);
  assert.equal(unauthorized.body.error.code,"PRE_REPORT_EXIT_INVALID");
  const second=(await custA.client.fetch(requestExit,{...earlyBody,destination:newReturn},"POST",201)).body;
  await whAdmin1.client.fetch(`/staff/exit-requests/${second.id}/review`,approval);
  const reopened = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/reopen-repack`,{
    reason:"New box and destination require a fresh seller label decision",
    exit_request_id:second.id,
    new_destination:{recipient:"Seller",phone:"13800138061",address:"Confirmed new seller address"},
  });
  assert.equal(reopened.body.job.prepaid_label_info.verified,false);
  const redone = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/cartons`,{
    carton_template_id:cartonTemplateId,item_ids:uninspOrd.itemIds,actual_weight_g:915,
  },"POST",201);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/cartons/${redone.body.carton.id}/seal`,{});
  const retired = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/formal-quote`,{},"POST",409);
  assert.equal(retired.body.error.code,"PREPAID_LABEL_REVIEW_REQUIRED");
  await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/verify-prepaid-label`,{
    verified:true,note:"Seller approved the new carton, physical label and current address",
  });
  const requote = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/formal-quote`,{},"POST",201);
  assert.equal(requote.body.quote.carrier_freight_usd_cents,0);
  assert.notEqual(requote.body.quote.quote_id,preQuoted.body.quote.quote_id);

  assert.equal((await readClock()).status,"waiting_free");
  await superAdmin.client.fetch(`/staff/billing/obligations/${requote.body.receivables[0].id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Approved packaging fee waiver after platform delay"});
  const settled = await readClock();
  assert.equal(settled.status,"paused_platform");
  await pool.query("UPDATE dispatch_quote_versions SET expires_at=now()-interval '1 minute' WHERE id=$1",
    [requote.body.quote.quote_id]);
  const locked = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/verify-release`,{},"POST",409);
  assert.equal(locked.body.error.code,"PREPAID_LABEL_REVIEW_REQUIRED");
  const pending = await review();
  assert.equal(pending.state,"reverify_paid");
  assert.equal(pending.can_verify,true);
  assert.equal(pending.can_reject,false);
  assert.deepEqual(await readClock(),settled);
  const renewed = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/verify-prepaid-label`,{
    verified:true,note:"Original seller label, same carton and destination, deadline remains in force",
  });
  assert.equal(renewed.body.prepaid_label_review.state,"verified");
  assert.deepEqual(await readClock(),settled);
  assert.deepEqual(renewed.body.job.active_receivable_ids,[requote.body.receivables[0].id]);
  assert.equal(renewed.body.job.active_quote_version_id,requote.body.quote.quote_id);
  assert.equal((await verdict()).body.eligible,true);
  assert.equal((await pool.query("SELECT 1 FROM storage_fee_accruals WHERE clock_id=$1",[waiting.id])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM storage_reminder_dispatches WHERE clock_id=$1",[waiting.id])).rowCount,0);
  const wrongWaybill = await whAdmin1.client.fetch(`/staff/packing/jobs/${preJobId}/cartons/${redone.body.carton.id}/waybill`,{
    external_channel:"seller_prepaid_label",carrier_code:"yto",tracking_no:"YTO999887766",
  },"POST",409);
  assert.equal(wrongWaybill.body.error.code,"PREPAID_LABEL_REVIEW_REQUIRED");

  // MFA check on channel switch update + toggle customer_self_pickup ON
  await noMfaWhAdmin1.client.fetch(
    `/staff/warehouses/${wh1Id}/dispatch-channels`,
    { customer_self_pickup: true, reason: "No MFA" },
    "PUT",
    403,
  );
  const enabledSelf = await whAdmin1.client.fetch(
    `/staff/warehouses/${wh1Id}/dispatch-channels`,
    { customer_self_pickup: true, reason: "Enable self-pickup window" },
    "PUT",
    200,
  );
  assert.equal(enabledSelf.body.customer_self_pickup, true);
});

test("T61-4 (T50 / §61.3 Repack & Address Change): Supersedes prior unpaid obligations, voids old cartons, and blocks repack during processing/paid payment", async () => {
  const repOrd = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", locationId: locA1Id, warehouseId: wh1Id, tag: "RPK" });
  const plan = await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: repOrd.itemIds, exit_channel: "to_forwarder", address_book_id: forwarderBookId },
    "POST",
    201,
  );
  const jobId = String(plan.body.job.id);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: repOrd.itemCodes[0] }, "POST", 200);
  const c1 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: repOrd.itemIds, actual_weight_g: 950 },
    "POST",
    201,
  );
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${c1.body.carton.id}/seal`, {}, "POST", 200);
  const q1 = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/formal-quote`, { template_id: freightTemplateId }, "POST", 201);
  const oldRecId = String(q1.body.receivables[0].id);

  // Co-bill oldRecId with a sibling overdue_storage obligation in a consolidated billing statement, and initiate requires_payment intent
  const storageRecRes = await superAdmin.client.fetch(
    "/staff/billing/obligations",
    {
      org_id: custA.orgId,
      purpose: "overdue_storage",
      currency: "USD",
      amount_cents: 500,
      description_en: "Overdue storage fee for repack test",
      description_zh: "超期仓储费测试",
    },
    "POST",
    201,
  );
  const overdueStorageId = String(storageRecRes.body.id);
  const stmt1Res = await custA.client.fetch(
    "/me/billing/statements",
    { obligation_ids: [oldRecId, overdueStorageId] },
    "POST",
    201,
  );
  const stmt1Id = String(stmt1Res.body.statement.id);
  const chk1 = await custA.client.fetch(`/me/billing/statements/${stmt1Id}/checkout`, { provider: "stripe" }, "POST", 200);
  const intent1Id = String(chk1.body.intent.id);

  const other = (await pool.query("SELECT latest_snapshot_id FROM customer_address_book WHERE id=$1",[forwarderBookId])).rows[0];
  const stale = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/reopen-repack`,{
    reason:"Cannot mix a different address book and frozen snapshot",
    new_address_book_id:sellerBookId,new_address_snapshot_id:other.latest_snapshot_id,
  },"POST",409);
  assert.equal(stale.body.error.code,"ADDRESS_SNAPSHOT_MISMATCH");
  assert.equal((await pool.query("SELECT state FROM receivable_obligations WHERE id=$1",[oldRecId])).rows[0].state,"open");
  // Reopen for address change -> supersedes old unpaid obligations, clears is_active on superseded statement items, cancels requires_payment intent, voids old carton
  const reopened = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/reopen-repack`,
    { reason: "Customer updated domestic return destination", new_address_book_id: sellerBookId },
    "POST",
    200,
  );
  assert.equal(reopened.body.job.status, "repack_required");
  assert.equal(reopened.body.job.revision, 2);
  assert.equal(reopened.body.cartons[0].status, "voided");

  const oldRecState = (await pool.query<{ state: string }>(`SELECT state FROM receivable_obligations WHERE id = $1`, [oldRecId])).rows[0]!;
  assert.equal(oldRecState.state, "superseded");
  const intent1State = (await pool.query<{ state: string }>(`SELECT state FROM billing_payment_intents WHERE id = $1`, [intent1Id])).rows[0]!;
  assert.equal(intent1State.state, "canceled");
  const activeItemCount = (
    await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM billing_statement_items WHERE statement_id = $1 AND is_active = true`, [stmt1Id])
  ).rows[0]!.n;
  assert.equal(activeItemCount, 0, "Superseded statement items must be deactivated so sibling overdue_storage is freed");

  // Sibling overdue_storage obligation can now enter a brand-new consolidated statement!
  const stmtSibling = await custA.client.fetch("/me/billing/statements", { obligation_ids: [overdueStorageId] }, "POST", 201);
  assert(stmtSibling.body.statement.id);

  // Re-pack into new carton and issue quote v2
  const c2 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/cartons`,
    { carton_template_id: cartonTemplateId, item_ids: repOrd.itemIds, actual_weight_g: 1600 },
    "POST",
    201,
  );
  await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${c2.body.carton.id}/seal`, {}, "POST", 200);
  const q2 = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/formal-quote`, { template_id: freightTemplateId }, "POST", 201);
  const activeRecId = String(q2.body.receivables[0].id);

  // If a billing_payment_intent on the statement is in 'processing' state (even before receivable_obligations changes), repack MUST be rejected!
  const stmt2Res = await custA.client.fetch("/me/billing/statements", { obligation_ids: [activeRecId] }, "POST", 201);
  const chk2 = await custA.client.fetch(`/me/billing/statements/${stmt2Res.body.statement.id}/checkout`, { provider: "stripe" }, "POST", 200);
  await pool.query(`UPDATE billing_payment_intents SET state = 'processing' WHERE id = $1`, [chk2.body.intent.id]);
  const intentBlockedRepack = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/reopen-repack`,
    { reason: "Should be rejected during processing payment intent" },
    "POST",
    409,
  );
  assert.equal(intentBlockedRepack.body.error.code, "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID");

  // And if obligation itself enters 'processing', reopening/repacking MUST fail with 409 DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID
  await pool.query(`UPDATE receivable_obligations SET state = 'processing' WHERE id = $1`, [activeRecId]);
  const lockedRepack = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${jobId}/reopen-repack`,
    { reason: "Should be rejected during payment processing" },
    "POST",
    409,
  );
  assert.equal(lockedRepack.body.error.code, "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID");
});

test("T61-5: DB 55000 triggers, warehouse/tenant isolation, route & adminTabs parity, and bilingual i18n error codes", async () => {
  const errCodes = [
    "DISPATCH_CHANNEL_DISABLED",
    "CROSS_ORG_CONSOLIDATION_FORBIDDEN",
    "ITEM_ALREADY_LOCKED_FOR_DISPATCH",
    "ITEM_FROZEN_OR_BLOCKED",
    "MIS_PICK_ITEM_MISMATCH",
    "PACKING_INCOMPLETE",
    "PACK_MEASUREMENTS_REQUIRED",
    "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID",
    "PRE_REPORT_EXIT_INVALID",
  ];
  for (const code of errCodes) {
    assert.notEqual(localizeErrorCode("en-US", code), code, `Missing en-US localization for ${code}`);
    assert.notEqual(localizeErrorCode("zh-CN", code), code, `Missing zh-CN localization for ${code}`);
  }

  // Portal routes, customerTabs & exact adminTabs parity
  assert.equal(customerTabs.some(([p]) => p === "/shipments"), true, "customerTabs must expose /shipments");
  assert.deepEqual(resolvePortalRoute("/wh/packing"), { area: "warehouse", view: "warehouse-packing" });
  assert.deepEqual(resolvePortalRoute("/shipments"), { area: "customer", view: "customer-shipments" });
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  // Tenant & warehouse scope isolation
  await custA.client.fetch("/staff/packing/jobs", undefined, "GET", 403);
  const wh1Jobs = await whAdmin1.client.fetch("/staff/packing/jobs");
  const sampleJobId = String(wh1Jobs.body.items[0].id);
  await whAdmin2.client.fetch(`/staff/packing/jobs/${sampleJobId}`, undefined, "GET", 403);

  // DB 55000 triggers on 069 tables
  await assert.rejects(pool.query(`DELETE FROM outbound_pick_pack_jobs WHERE id = $1`, [sampleJobId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    pool.query(`UPDATE outbound_pick_pack_jobs SET job_code = 'PKJ-TAMPER' WHERE id = $1`, [sampleJobId]),
    (e: { code?: string }) => e.code === "55000",
  );
  const scanEvt = (await pool.query<{ id: string }>(`SELECT id FROM outbound_pick_scan_events ORDER BY created_at DESC LIMIT 1`)).rows[0]!;
  await assert.rejects(
    pool.query(`UPDATE outbound_pick_scan_events SET scanned_code = 'tampered' WHERE id = $1`, [scanEvt.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM outbound_pick_scan_events WHERE id = $1`, [scanEvt.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  const auditRow = (await pool.query<{ id: string }>(`SELECT id FROM warehouse_dispatch_channel_audits WHERE warehouse_id = $1 LIMIT 1`, [wh1Id])).rows[0]!;
  await assert.rejects(
    pool.query(`DELETE FROM warehouse_dispatch_channel_audits WHERE id = $1`, [auditRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("RUX07: disabled warehouse route refuses new approval and both bindings, not a previously bound disposition", async()=>{
  const {reviewedDisposition}=await import("../app/customer-delivery-options");
  const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,
    orderState:"cancelled",locationId:locA1Id,warehouseId:wh1Id,tag:"INLINE"});
  const path="/orders/"+order.orderId+"/send-items";
  const switchRoute=async(enabled:boolean)=>{
    const result=await whAdmin1.client.fetch("/staff/warehouses/"+wh1Id+"/dispatch-channels",
      {to_forwarder:enabled,reason:"Verify approved early-exit forwarder eligibility"},"PUT",200);
    assert.equal(result.body.to_forwarder,enabled);
  };
  const destination={recipient:"中转仓 J00958",phone:"13800001111",address:"深圳市宝安区转运路26号 A栋"};
  const request={item_ids:order.itemIds,reason:"cancelled_before_inspection",exit_action:"to_forwarder",destination,
    customer_note:"I confirmed the inline address and third-party parcel acceptance."};
  const submit=path+"/exit-request";
  const read=async()=>(await custA.client.fetch(path)).body;
  const termsId=(await custA.client.fetch("/public/terms")).body.terms.find((t:{kind:string})=>t.kind==="terms").id;
  try{
    await switchRoute(false);
    const unavailable=(await read()).exit_units[0];
    assert.deepEqual(unavailable.enabled_dispatch_channels,["return_to_seller","to_domestic_address"]);
    const detail=(await custA.client.fetch("/orders/"+order.orderId)).body.items[0];
    assert.deepEqual(detail.enabled_dispatch_channels,unavailable.enabled_dispatch_channels);
    const inventory=(await custA.client.fetch("/me/inventory?filter=in_warehouse")).body.rows;
    assert.deepEqual(inventory.find((w:{item_id:string})=>w.item_id===order.itemIds[0]).enabled_dispatch_channels,
      unavailable.enabled_dispatch_channels);
    assert.equal((await custA.client.fetch(submit,request,"POST",409)).body.error.code,"DISPATCH_CHANNEL_DISABLED");
    assert.equal((await read()).exit_requests.length,0);
    await switchRoute(true);
    const {id}=(await custA.client.fetch(submit,request,"POST",201)).body;
    await whAdmin1.client.fetch("/staff/exit-requests/"+id+"/review",
      {decision:"approve",note:"Confirmed receipt, single item and exact forwarder address."});
    const approved=(await read()).exit_requests[0];
    const payload=reviewedDisposition(approved,order.orderId,termsId);
    assert(payload&&"destination" in payload);
    assert.deepEqual(payload.destination,destination);
    const {order_id,...instruction}=payload;
    const route="/orders/"+order_id+"/dispositions";
    await switchRoute(false);
    assert.equal(reviewedDisposition((await read()).exit_requests[0],order.orderId,termsId),null);
    const rejected=await custA.client.fetch(route,instruction,"POST",409);
    assert.equal(rejected.body.error.code,"DISPATCH_CHANNEL_DISABLED");
    const blocked=await custA.client.fetch("/me/dispatch/consolidate",{item_ids:order.itemIds,exit_request_id:id,
      pre_report_exit_reason:request.reason,exit_channel:"to_forwarder",destination},"POST",409);
    assert.equal(blocked.body.error.code,"DISPATCH_CHANNEL_DISABLED");
    await switchRoute(true);
    const wrong=await custA.client.fetch(route,{...instruction,destination:{...destination,recipient:"中转仓"}},"POST",409);
    assert.equal(wrong.body.error.code,"PRE_REPORT_EXIT_INVALID");
    assert.equal((await pool.query("SELECT FROM disposition_requests WHERE item_id=$1",[order.itemIds[0]])).rowCount,0);
    const saved=(await custA.client.fetch(route,instruction,"POST",201)).body;
    assert.equal((await read()).exit_requests[0].status,"awaiting_combination");
    await switchRoute(false);
    const combined=(await custA.client.fetch("/dispatch-batches",{disposition_ids:[saved.id]},"POST",201)).body;
    assert.deepEqual((await custA.client.fetch("/dispatch-batches/"+combined.batch_id)).body.destination_snapshot,destination);
    await custA.client.fetch("/me/dispositions/"+saved.id+"/cancel",{});
    assert.equal((await read()).exit_requests[0].status,"cancelled");
  }finally{
    await switchRoute(true);
  }
});

test("RUX07: cancellation preserves single-item starts and comparison results after VOID; untouched peer remains eligible",async()=>{
  const {orderId,lineId,itemIds}=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:4,
    orderState:"inspecting",locationId:locA1Id,warehouseId:wh1Id,tag:"VOID"});
  const inspector=await createStaff(["inspector"],"void-audit",[wh1Id]);
  const [started,comparison,untouched,group]=Array.from({length:4},()=>randomUUID());
  await pool.query("INSERT INTO inspection_groups(id,order_line_id,purpose) VALUES($1,$2,'compare')",[group,lineId]);
  await pool.query(`INSERT INTO group_members(group_id,assignment_id,order_line_id)
    SELECT $1,id,order_line_id FROM order_line_item_links WHERE order_line_id=$2 AND item_id=ANY($3::uuid[])`,
    [group,lineId,itemIds.slice(1,3)]);
  await pool.query(`INSERT INTO inspection_tasks(id,order_line_id,template_version_id,assignment_id,state,assignee_id)
    SELECT CASE WHEN item_id=$5 THEN $1::uuid ELSE $2::uuid END,$3,$4,id,
      CASE WHEN item_id=$5 THEN 'IN_PROGRESS' ELSE 'READY' END, $7
    FROM order_line_item_links WHERE order_line_id=$3 AND item_id IN ($5,$6)`,
    [started,untouched,lineId,tplRef.template_version_id,itemIds[0],itemIds[3],inspector.userId]);
  await pool.query(`INSERT INTO inspection_tasks(id,order_line_id,template_version_id,group_id,state,assignee_id)
    VALUES($1,$2,$3,$4,'SUBMITTED',$5)`,[comparison,lineId,tplRef.template_version_id,group,inspector.userId]);
  await pool.query(`INSERT INTO audit_events(actor_type,actor_id,action,entity_type,entity_id,after)
    VALUES('staff',$1,'start_task','inspection_tasks',$2,'{}')`,[inspector.userId,started]);
  await pool.query(`INSERT INTO inspection_results(task_id,item_key,attempt,status,method,is_final,recorded_by)
    VALUES($1,'comparison',1,'RECORDED','visual',true,$2)`,[comparison,inspector.userId]);
  const cancelled=(await custA.client.fetch("/orders/"+orderId+"/cancel",{revision:1})).body;
  assert.equal(cancelled.state,"cancelled");
  assert.equal(cancelled.refund_stage,"inspecting");
  assert.equal((await pool.query("SELECT FROM inspection_tasks WHERE order_line_id=$1 AND state='VOID'",[lineId])).rowCount,3);
  const path="/orders/"+orderId+"/send-items";
  const actual=(await custA.client.fetch(path)).body.exit_units;
  assert.deepEqual(actual.map((r:{item_id:string})=>r.item_id),itemIds.slice(3));
  const submit=async (item_id:string,status:number)=>custA.client.fetch(path+"/exit-request",{
    item_ids:[item_id],address_book_id:sellerBookId,reason:"cancelled_before_inspection",exit_action:"return_to_seller",
    customer_note:"Return the unit only if its inspection never started.",
  },"POST",status);
  for(const id of itemIds.slice(0,3))assert.equal((await submit(id,409)).body.error.code,"PRE_REPORT_EXIT_INVALID");
  assert.equal((await submit(itemIds[3],201)).body.status,"pending_warehouse_review");
  assert.equal((await pool.query("SELECT FROM inspection_results WHERE task_id=$1",[comparison])).rowCount,1);
});

test("RUX07: staff must still hold the original session and warehouse after waits on review and pack receipts",async()=>{
  const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,
    orderState:"cancelled",locationId:locA1Id,warehouseId:wh1Id,tag:"REPLAY"});
  const employee=await createStaff(["warehouse_admin"],"exit-admin",[wh1Id]);
  const body={item_ids:order.itemIds,address_book_id:sellerBookId,reason:"cancelled_before_inspection",
    exit_action:"return_to_seller",customer_note:"Only return this verified item."};
  const requested=(await custA.client.fetch("/orders/"+order.orderId+"/send-items/exit-request",body,"POST",201)).body;
  const review="/staff/exit-requests/"+requested.id+"/review",plan="/staff/dispatch/pre-report-exit";
  const decision={decision:"approve",note:"Confirmed customer, items and cancellation before inspection."};
  const pack={exit_request_id:requested.id,org_id:custA.orgId,item_ids:order.itemIds,address_book_id:sellerBookId,
    exit_channel:"return_to_seller",pre_report_exit_reason:"cancelled_before_inspection"};
  const reviewKey=randomUUID(),packKey=randomUUID();
  const move=async (warehouse:string)=>pool.query("UPDATE staff_profiles SET allowed_warehouse_ids=ARRAY[$2::text] WHERE user_id=$1",[employee.userId,warehouse]);
  const behindOrgLock=async (path:string,payload:object,key:string,expected:number,revoke:()=>Promise<unknown>)=>{
    const blocker=await pool.connect();
    let pending:ReturnType<Client["fetch"]>|undefined;
    try{
      await blocker.query("BEGIN");
      const {lock}=await import("../packages/core/common");
      await lock(blocker,"org:"+custA.orgId);
      pending=employee.client.fetch(path,payload,"POST",expected,key);
      void pending.catch(()=>{});
      const deadline=Date.now()+5000;
      let waiting=false;
      while(!waiting && Date.now()<deadline){
        waiting=(await blocker.query(`SELECT EXISTS(SELECT FROM pg_locks held JOIN pg_locks queued
          USING(locktype,database,classid,objid,objsubid) WHERE held.pid=pg_backend_pid() AND held.granted
            AND NOT queued.granted AND held.locktype='advisory') waiting`)).rows[0].waiting;
        if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert(waiting,"Request did not reach its organization lock.");
      await revoke();
    }finally{
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert(pending);
    assert.deepEqual(Object.keys((await pending).body),["error"]);
  };
  await behindOrgLock(review,decision,reviewKey,403,()=>move(wh2Id));
  assert.equal((await pool.query("SELECT status FROM pre_report_exit_requests WHERE id=$1",[requested.id])).rows[0].status,"pending_warehouse_review");
  await move(wh1Id);
  const reviewed=await employee.client.fetch(review,decision,"POST",200,reviewKey);
  assert.deepEqual((await employee.client.fetch(review,decision,"POST",200,reviewKey)).body,reviewed.body);
  await behindOrgLock(review,decision,reviewKey,403,()=>move(wh2Id));
  await move(wh1Id);
  await behindOrgLock(plan,pack,packKey,403,()=>move(wh2Id));
  assert.equal((await pool.query("SELECT FROM pre_report_exit_dispatches WHERE request_id=$1",[requested.id])).rowCount,0);
  await move(wh1Id);
  const packed=await employee.client.fetch(plan,pack,"POST",201,packKey);
  assert.deepEqual((await employee.client.fetch(plan,pack,"POST",201,packKey)).body,packed.body);
  await behindOrgLock(plan,pack,packKey,401,()=>employee.client.fetch("/auth/logout",{}));
  assert.equal((await pool.query("SELECT FROM pre_report_exit_dispatches WHERE request_id=$1",[requested.id])).rowCount,1);
  assert.equal((await pool.query("SELECT FROM audit_events WHERE action='send_items.pre_report_exit_reviewed' AND entity_id=$1",[requested.id])).rowCount,1);
});

test("T61-6: RUX07 reviewed cancellation binds two exact units, survives partial handover and completes only on the final carton",async()=>{
  const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:3,orderState:"cancelled",
    locationId:locA1Id,warehouseId:wh1Id,tag:"RUX07"});
  const item_ids=order.itemIds.slice(0,2);
  const submit=`/orders/${order.orderId}/send-items/exit-request`;
  const planUrl="/me/dispatch/consolidate";
  const selection={item_ids,address_book_id:sellerBookId,exit_channel:"return_to_seller"};
  const plain=await custA.client.fetch(planUrl,selection,"POST",409);
  assert.equal(plain.body.error.code,"PRE_REPORT_EXIT_INVALID");
  const requested=(await custA.client.fetch(submit,{
    item_ids,address_book_id:sellerBookId,reason:"cancelled_before_inspection",exit_action:"return_to_seller",
    customer_note:"Return only these two cancelled units.",return_deadline_at:new Date(Date.now()+86_400_000).toISOString(),
  },"POST",201)).body;
  const review=`/staff/exit-requests/${requested.id}/review`;
  const decision={decision:"approve",note:"Checked ownership, physical units and cancellation before inspection."};
  const reviewKey=randomUUID();
  const approved=(await whAdmin1.client.fetch(review,decision,"POST",200,reviewKey)).body;
  assert.equal(approved.status,"approved_for_exit");
  assert.deepEqual((await whAdmin1.client.fetch(review,decision,"POST",200,reviewKey)).body,approved);
  const plan={...selection,pre_report_exit_reason:"cancelled_before_inspection",exit_request_id:requested.id};
  await custA.client.fetch(planUrl,{...plan,item_ids:order.itemIds.slice(1)},"POST",409);
  await custA.client.fetch(planUrl,{...plan,pre_report_exit_reason:"wrong_item_received"},"POST",409);
  const key=randomUUID();
  const packed=(await custA.client.fetch(planUrl,plan,"POST",201,key)).body;
  assert.equal((await custA.client.fetch(planUrl,plan,"POST",201,key)).body.job.id,packed.job.id);
  await custA.client.fetch(`/me/exit-requests/${requested.id}/withdraw`,{reason:"Too late for a withdrawal."},"POST",409);
  const job=`/staff/packing/jobs/${packed.job.id}`;
  for(const code of order.itemCodes.slice(0,2))await whAdmin1.client.fetch(job+"/pick-scan",{scanned_code:code});
  const cartons=[];
  for(const id of item_ids){
    const {body:{carton}}=await whAdmin1.client.fetch(job+"/cartons",{
      carton_template_id:cartonTemplateId,item_ids:[id],actual_weight_g:850,
    },"POST",201);
    await whAdmin1.client.fetch(job+"/cartons/"+carton.id+"/seal",{});
    cartons.push(carton);
  }
  const quoted=(await whAdmin1.client.fetch(job+"/formal-quote",{template_id:freightTemplateId},"POST",201)).body;
  assert(quoted.receivables.length>0);
  assert.equal((await whAdmin1.client.fetch(job+"/release-eligibility")).body.eligible,false);
  const progress=async()=> (await pool.query(`SELECT r.status,
    (SELECT count(*)::int FROM shipment_items si WHERE si.batch_id=d.batch_id) AS shipped,
    (SELECT count(*)::int FROM reports rp WHERE rp.order_id=r.order_id) AS fabricated,
    (SELECT count(*)::int FROM audit_events a WHERE a.entity_id=r.id AND a.action='complete_pre_report_exit') AS completions
    FROM pre_report_exit_requests r JOIN pre_report_exit_dispatches d ON d.request_id=r.id WHERE r.id=$1`,[requested.id])).rows[0];
  for(const ob of quoted.receivables)await superAdmin.client.fetch(`/staff/billing/obligations/${ob.id}/free-authorization`,
    {kind:"goodwill_waiver",reason:"Authorized exception for this shipment only."});
  assert.equal((await whAdmin1.client.fetch(job+"/release-eligibility")).body.eligible,true);
  assert.deepEqual(await progress(),{status:"approved_for_exit",shipped:0,fabricated:0,completions:0});
  for(const [idx,carton] of cartons.entries()){
    const mid=randomUUID();
    await pool.query(`INSERT INTO media_assets(id,kind,object_key,mime,size_bytes,sha256,status,captured_at,uploaded_by)
      VALUES($1,'dispatch',$2,'image/jpeg',2048,$3,'ready',now(),$4)`,[mid,`w61/dispatch/${mid}.jpg`,sha256(mid),whAdmin1.userId]);
    const path=job+"/cartons/"+carton.id+"/handover",handoverKey=randomUUID();
    const handover={scanned_carton_code:carton.internal_label_code,carrier_code:"zto",
      tracking_no:"ZTO61RUX07"+idx+Date.now(),scanned_item_codes:[order.itemCodes[idx]],evidence_ids:[mid]};
    const handOff=()=>whAdmin1.client.fetch(path,handover,"POST",200,handoverKey);
    const [firstReceipt,simultaneousRetry]=await Promise.all([handOff(),handOff()]);
    const result=firstReceipt.body;
    assert.ok(result.shipment_id);
    assert.equal(result.partial_handover,idx===0);
    assert.deepEqual(simultaneousRetry.body,result);
    assert.deepEqual((await handOff()).body,result);
    const conflictingKeyUse=await whAdmin1.client.fetch(path,{...handover,operation_note:"Changed payload"},"POST",409,handoverKey);
    assert.equal(conflictingKeyUse.body.error.code,"IDEMPOTENCY_CONFLICT");
    assert.equal((await pool.query("SELECT count(*)::int n FROM idempotency_keys WHERE key=$1 AND scope=$2",
      [handoverKey,whAdmin1.userId+":"+path])).rows[0].n,1);
    assert.equal((await pool.query("SELECT count(*)::int n FROM audit_events WHERE entity_id=$1 AND action='handover'",
      [result.shipment_id])).rows[0].n,1);
    assert.deepEqual(await progress(),{status:idx===0?"approved_for_exit":"completed",shipped:idx+1,fabricated:0,completions:idx});
    if(idx===1) {
      const assignWarehouse=(warehouseId:string)=>pool.query(
        "UPDATE staff_profiles SET allowed_warehouse_ids=ARRAY[$2::text] WHERE user_id=$1",
        [whAdmin1.userId,warehouseId]);
      assert.equal((await assignWarehouse(wh2Id)).rowCount,1);
      try {
        const denied=await whAdmin1.client.fetch(path,handover,"POST",403,handoverKey);
        assert.deepEqual(Object.keys(denied.body),["error"]);
        assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
      } finally {
        assert.equal((await assignWarehouse(wh1Id)).rowCount,1);
      }
      assert.deepEqual((await handOff()).body,result);
      assert.deepEqual(await progress(),{status:"completed",shipped:2,fabricated:0,completions:1});
    }
  }
  assert.equal((await pool.query("SELECT custody_state FROM warehouse_items WHERE id=$1",[order.itemIds[2]])).rows[0].custody_state,"stored");
  assert.equal((await pool.query("SELECT count(*)::int n FROM receivable_obligations WHERE dispatch_batch_id=$1",[packed.dispatch_batch_id])).rows[0].n,
    quoted.receivables.length);
});
