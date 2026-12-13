// W66 test-only, reduced to its isolated warehouse + report-ready physical items.
// The original W66 suite is not importable: its before hook drops the schema.
// Import the application from the *selected checkout*, never relative to this file.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool, PoolClient } from "pg";

type Database = {
  pool: Pool;
  transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T>;
};
type Auth = {
  session(db: PoolClient, user: string, kind: "staff" | "customer", mfa: boolean): Promise<string>;
  csrfTokenFor(secret: string): string;
};
type Handler = (req: Request, path: string) => Promise<Response>;

export const channels = ["customer_self_pickup", "customer_courier_pickup", "forwarder_pickup"] as const;
export const moduleAt = (file: string) => import(pathToFileURL(resolve(file)).href);
export const database = (): Promise<Database> => moduleAt("packages/db/index.ts");

export async function client(db: Database, id: string, kind: "customer" | "staff") {
  const { session, csrfTokenFor }: Auth = await moduleAt("packages/core/auth.ts");
  const { handle }: { handle: Handler } = await moduleAt("packages/core/http.ts");
  // Scoped, disposable fixture sessions, not a claim about production MFA.
  // Sign again in each checkout. Never log, persist or reuse the bearer token.
  const secret = await db.transaction(tx => session(tx, id, kind, kind === "staff"));
  const csrf = csrfTokenFor(secret);
  const origin = process.env.APP_URL!;
  return async function request<T = unknown>(path: string, body?: unknown, expected = 200,
      method = body === undefined ? "GET" : "POST", key: string = randomUUID()): Promise<T> {
    const req = new Request(origin + "/api/v1" + path, {
      method, headers: {
        origin, cookie: `session=${secret}; qcw_csrf=${csrf}`,
        ...(body === undefined ? {} : {
          "content-type": "application/json", "x-csrf-token": csrf, "idempotency-key": key,
        }),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await handle(req, path.split("?")[0]!);
    const value = await response.json();
    const code = value?.error?.code;
    const safe = typeof code === "string" && /^[A-Z_0-9]+$/.test(code) ? code : "NO_CODE";
    assert.equal(response.status, expected,
      `${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} expected ${expected}, got ${response.status} ${safe}`);
    return value as T;
  };
}

async function fixtureUser(pool: Pool, role: string, warehouse: string) {
  const id = randomUUID();
  const email = `upgrade-${role}-${id.slice(0, 8)}@qcw.test`;
  await pool.query("INSERT INTO users(id,display_name,locale,status) VALUES($1,$2,'zh-CN','active')",
    [id, "W66 Upgrade " + role]);
  const emailId = randomUUID();
  await pool.query(`INSERT INTO user_emails(id,user_id,original_email,normalized_email,is_primary,login_enabled,verified_at)
    VALUES ($1,$2,$3::text,($3::text)::citext,true,true,now())`, [emailId,id,email]);
  await pool.query(`INSERT INTO auth_identities(id,user_id,email_id,provider,issuer,subject,status,linked_at)
    VALUES ($1,$2,$3,'email_otp','qcwarehouse',$4,'active',now())`, [randomUUID(),id,emailId,emailId]);
  if (role !== "customer") {
    await pool.query("INSERT INTO staff_roles(user_id,role) VALUES($1,$2)", [id,role]);
    await pool.query(`INSERT INTO staff_profiles(user_id,employee_no,work_email,employment_status,
      account_security_status,preferred_locale,allowed_warehouse_ids)
      VALUES ($1,$2,$3,'active','active','zh-CN',$4::text[])`, [id,"EMP66-" + id.slice(0,6),email,[warehouse]]);
  }
  return id;
}

async function physicalUnit(pool: Pool, customer: string, org: string, warehouse: string,
    location: string, receivedBy: string, index: number) {
  const order = randomUUID(), line = randomUUID(), pkg = randomUUID(), item = randomUUID(), exp = randomUUID();
  const code = `ITM66-UPG-${index}-${item.slice(0,4).toUpperCase()}`;
  await pool.query(`INSERT INTO orders(id,org_id,created_by,public_no,state,revision,price_cents,currency,paid_at,commercial_snapshot)
    VALUES($1,$2,$3,$4,'report_ready',1,8800,'USD',now(),'{}'::jsonb)`,
    [order,org,customer,`QW66UPG${index}${order.slice(0,5).toUpperCase()}`]);
  const lineResult = await pool.query(`INSERT INTO order_lines(id,org_id,order_id,offer_id,category_id,template_version_id,quantity,options,attributes)
    SELECT $1,$2,$3,ot.offer_id,ot.category_id,ot.template_version_id,1,'{}'::jsonb,'{}'::jsonb
    FROM offer_templates ot JOIN service_types st ON st.id=ot.service_type_id
    JOIN template_versions tv ON tv.id=ot.template_version_id
    WHERE st.code='inspection' AND tv.state='PUBLISHED' AND tv.template_key='apparel-inspection' LIMIT 1`, [line,org,order]);
  assert.equal(lineResult.rowCount, 1, "W66 published inspection template missing");
  await pool.query(`INSERT INTO packages(id,code,org_id,warehouse_id,location_id,received_by,received_at,state,outer_condition,unpack_status)
    VALUES($1,$2,$3,$4,$5,$6,now(),'stored','intact','contents_mapped')`,
    [pkg,"P66-" + pkg.slice(0,6).toUpperCase(),org,warehouse,location,receivedBy]);
  await pool.query(`INSERT INTO expected_items(id,order_line_id,position,declared_fields,in_scope)
    VALUES($1,$2,1,'{"name":"Garment-W66"}'::jsonb,true)`, [exp,line]);
  await pool.query(`INSERT INTO warehouse_items(id,code,org_id,package_id,location_id,intake_batch_id,identity_state,
      condition_state,custody_state,received_at,item_kind,commission_state)
    VALUES($1,$2,$3,$4,$5,$6,'identified','good','stored',now(),'physical_unit','assigned_to_order')`,
    [item,code,org,pkg,location,randomUUID()]);
  await pool.query(`INSERT INTO order_line_item_links(id,org_id,order_line_id,expected_item_id,item_id,linked_at)
    VALUES($1,$2,$3,$4,$5,now())`, [randomUUID(),org,line,exp,item]);
  return { item, code };
}

export async function prepareW66(db: Database) {
  const { pool } = db;
  const { seedAuthoritativeChinaRegions } = await moduleAt("packages/core/regions-seed.ts");
  await db.transaction(tx => seedAuthoritativeChinaRegions(tx, { includeTownships: false }));
  const region = (await pool.query(`SELECT p.version_id AS region_version_id,p.id AS province_region_id,
    f.id AS prefecture_region_id,c.id AS county_region_id FROM regions p
    JOIN regions f ON f.version_id=p.version_id AND f.official_code='440300'
    JOIN regions c ON c.version_id=p.version_id AND c.official_code='440306'
    WHERE p.official_code='440000' LIMIT 1`)).rows[0];
  assert(region, "W66 address region missing");
  const warehouse = randomUUID(), location = randomUUID(), address = randomUUID();
  await pool.query(`INSERT INTO warehouse_addresses(id,address_zh,address_en,contact_name,contact_phone)
    VALUES($1,'深圳隔离测试仓 W66','W66 isolated warehouse','测试发件人','13800138066')`, [address]);
  await pool.query(`INSERT INTO warehouses(id,warehouse_code,name_zh,name_en,status,accept_new_orders,accept_inbound_transit,
    allow_fulfillment,allow_dispatch,legacy_warehouse_address_id)
    VALUES($1,$2,'深圳66人工菜鸟交接仓','Shenzhen W66 Dispatch Hub','active',true,true,true,true,$3)`,
    [warehouse,"WH66A-" + warehouse.slice(0,4),address]);
  await pool.query(`INSERT INTO storage_locations(id,code,zone,capacity,active,warehouse_id)
    VALUES($1,'A66-01','post_inspection',500,true,$2)`, [location,warehouse]);

  const adminId = await fixtureUser(pool,"super_admin",warehouse);
  const admin = await client(db,adminId,"staff");
  const review = await client(db,await fixtureUser(pool,"reviewer",warehouse),"staff");
  const pack = await client(db,await fixtureUser(pool,"warehouse_admin",warehouse),"staff");
  const ownerId = await fixtureUser(pool,"customer",warehouse), org = randomUUID();
  await pool.query("INSERT INTO organizations(id,name,kind) VALUES($1,'W66 Upgrade','personal')", [org]);
  await pool.query("INSERT INTO memberships(user_id,org_id,role) VALUES($1,$2,'owner')", [ownerId,org]);
  await pool.query(`INSERT INTO customer_receiving_profiles(org_id,user_id,receiving_code)
    VALUES($1,$2,$3)`, [org,ownerId,"RCW66" + ownerId.slice(0,6).toUpperCase()]);
  const owner = await client(db,ownerId,"customer");

  // Use only the demo checkout. Do not install a provider key, call Stripe,
  // write a payment outcome directly, or create an authorization for a legacy job.
  const entity = await admin<{id: string}>("/staff/admin/legal-entities", {
    entity_code: "QCW-W66-LE", entity_type: "company", public_trade_name: "QCW Wave66 HK",
    legal_name: "QCW Wave66 HK Limited", jurisdiction: "HK", registration_no: "BR-HK-W66-01",
    contact_email: "w66@qcw.test", service_address: "Suite 66, Hong Kong",
  }, 201);
  await admin(`/staff/admin/legal-entities/${entity.id}/activate`,
    { is_default_for_new_orders: true, reason: "Activate W66 LE" });
  await admin("/staff/admin/merchant-instances", {
    instance_code: "stripe-w66-primary", provider: "stripe", environment: "sandbox",
    legal_entity_id: entity.id, external_account_id: "acct_w66_primary", supported_currencies: ["USD"],
    settlement_account_masked: "ZA ****6601", status: "accepting_new", is_primary_for_new_orders: true,
  }, 201);
  const { policy } = await admin<{policy: {id: string}}>("/staff/admin/storage-policy/seed", {}, 201);
  await admin(`/staff/admin/storage-policy/versions/${policy.id}/submit`, {});
  await review(`/staff/admin/storage-policy/versions/${policy.id}/publish`, {});
  await admin("/staff/admin/freight/fx-rates", {
    cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
  }, 201);
  const freight = await admin<{template: {id: string}; draft_version: {id: string}}>("/staff/admin/freight/templates", {
    code: "W66_STD_WEIGHT", name_zh: "W66标准快递", name_en: "W66 Standard Freight", carrier_code: "zto",
    carrier_name_zh: "中通快递", carrier_name_en: "ZTO Express", is_default: true,
    initial_version: {
      billing_mode: "actual_weight_kg", parcel_scope: "per_parcel", supports_pickup: true,
      supports_self_pickup: true, handling_fee_sell_cny_cents: 300, handling_fee_cost_cny_cents: 120,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 0.5,
        first_sell_cny_cents: 1000, extra_sell_cny_cents: 200, first_cost_cny_cents: 600, extra_cost_cny_cents: 100 }],
    },
  }, 201);
  await admin(`/staff/admin/freight/versions/${freight.draft_version.id}/submit`, {});
  await review(`/staff/admin/freight/versions/${freight.draft_version.id}/publish`, {});
  const book = await owner<{id: string}>("/me/addresses", {
    address_type: "freight_forwarder", nickname: "深圳集运W66", is_default_forwarder: true,
    confirmed: true, recipient_name: "陈集运(请贴外箱唛头W66-FWD)", contact_phone_raw: "13800138066",
    ...region, detail_address: "机场国际转运中心B栋66号 集运识别码FWD-W66", market_scope: "cn_mainland",
  }, 201);
  const template = await pack<{id: string}>("/staff/packing/carton-templates", {
    warehouse_id: warehouse, code: "CTN-W66-M", name_zh: "W66标准纸箱", name_en: "W66 Standard Carton",
    length_cm: 40, width_cm: 30, height_cm: 25, tare_weight_g: 400,
    material_cost_cny_cents: 400, material_sell_cny_cents: 800, handling_sell_cny_cents: 200,
  }, 201);
  const units = [];
  for (const [index, channel] of [...channels,channels[0]].entries()) {
    const unit = await physicalUnit(pool,ownerId,org,warehouse,location,adminId,index);
    const request = { item_ids: [unit.item], exit_channel: channel, address_book_id: book.id };
    if (index < channels.length) {
      const error = await owner<{error: {code: string}}>("/me/dispatch/consolidate",request,409);
      assert.equal(error.error.code,"DISPATCH_CHANNEL_DISABLED","Unexpected legacy channel refusal");
    }
    units.push({ ...unit, request, settle: index < channels.length });
  }
  await admin(`/staff/warehouses/${warehouse}/dispatch-channels`, {
    customer_self_pickup: true, customer_courier_pickup: true, forwarder_pickup: true,
    reason: "Enable W66 pickup channels in isolated upgrade fixture",
  }, 200, "PUT");
  for (const unit of units) {
    const { job } = await owner<{job: {id: string}}>("/me/dispatch/consolidate", unit.request, 201);
    const path = `/staff/packing/jobs/${job.id}`;
    await pack(path + "/pick-scan", { scanned_code: unit.code });
    const { carton } = await pack<{carton: {id: string}}>(path + "/cartons", {
      carton_template_id: template.id, item_ids: [unit.item], actual_weight_g: 1200, weigh_source: "electronic_scale",
    }, 201);
    await pack(path + "/cartons/" + carton.id + "/seal", {});
    const { receivables } = await pack<{receivables: {id: string}[]}>(path + "/formal-quote",
      { template_id: freight.template.id }, 201);
    assert(receivables.length > 0, "Legacy quote must produce an actual receivable");
    const { statement } = await owner<{statement: {id: string}}>("/me/billing/statements",
      { obligation_ids: receivables.map(o => o.id) }, 201);
    const { intent } = await owner<{intent: {id: string; provider_ref: string; amount_cents: number}}>(
      `/me/billing/statements/${statement.id}/checkout`, { provider: "stripe" });
    assert(intent.provider_ref === "demo_bill_" + intent.id && intent.amount_cents > 0, "Expected a positive demo bill");
    if (unit.settle) await owner(`/me/billing/intents/${intent.id}/demo-pay`, {});
  }
}
