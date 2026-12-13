import assert from "node:assert/strict";
import sharp from "sharp";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { resetTestPublicSchema } from "./_helpers/reset-public-schema";
import { assertCustomerPickupReceipt } from "./_helpers/customer-pickup-receipt";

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
const { reconcileStripeSecondaryBillingWebhook } = await import("../packages/core/unified-receivables");
const { consumeTrackingCallback } = await import("../packages/core/logistics");
const { notificationActionPath } = await import("../packages/core/communications");
const { sanitizeJobPayloadSummary } = await import("../packages/core/worker-runtime");
const { runStorageAccrualAndReminderCycle } = await import("../packages/core/ordinary-storage");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { encryptSecret } = await import("../packages/core/auth");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

function md5Upper(val: string): string {
  return createHash("md5").update(val).digest("hex").toUpperCase();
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
      [userId, `EMP66-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId, email };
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
    [orgId, userId, `RCW66${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

async function createReadyMedia(kind: "dispatch" | "label_photo" | "intake_open", uploadedBy: string, orgId?: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, captured_at, uploaded_by)
     VALUES ($1, $2, $3, $4, 'image/jpeg', 2048, $5, 'ready', now(), $6)`,
    [id, orgId ?? null, kind, `w66/${kind}/${id}.jpg`, sha256(id), uploadedBy],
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
let whAdmin2: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let wh1Id: string;
let wh2Id: string;
let locA1Id: string;
let locReturnId: string;
let locWh2Id: string;
let primaryMerchantId: string;
let legalEntityId: string;
let freightTemplateId: string;
let cartonTemplateId: string;
let forwarderBookId: string;
let szRegion: Awaited<ReturnType<typeof lookupRegionPath>>;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

async function createOrderWithItems(args: {
  orgId: string;
  userId: string;
  count: number;
  orderState: "report_ready" | "action_pending";
  tag: string;
  startLiveStorageClocks?: boolean;
  storageSnapshot?: Record<string, unknown>;
  categorySlug?: string;
}) {
  const orderId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, $5, 1, 8800, 'USD', now(), $6::jsonb)`,
    [orderId, args.orgId, args.userId, `QW66${args.tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`, args.orderState, JSON.stringify({ storage_policy_snapshot: args.storageSnapshot })],
  );
  const template = args.categorySlug ? (await pool.query(
    `SELECT ot.offer_id, ot.category_id, ot.template_version_id FROM offer_templates ot
     JOIN categories c ON c.id = ot.category_id JOIN template_versions t ON t.id = ot.template_version_id
     WHERE c.slug = $1 AND t.template_key = $1 || '-shadow'`, [args.categorySlug])).rows[0] : tplRef;
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, args.orgId, orderId, template.offer_id, template.category_id, template.template_version_id, args.count],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P66-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, wh1Id, locA1Id, superAdmin.userId],
  );
  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  for (let i = 1; i <= args.count; i++) {
    const expId = randomUUID();
    const itemId = randomUUID();
    const itemCode = `ITM66-${args.tag}-${i}-${itemId.slice(0, 4).toUpperCase()}`;
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [expId, lineId, i, JSON.stringify({ name: `Garment-${args.tag}-${i}` })],
    );
    await pool.query(
      `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`,
      [itemId, itemCode, args.orgId, pkgId, locA1Id, randomUUID()],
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
         ) VALUES ($1, $2, $3, 'per_item', 'standard_apparel', 50, 1, 'USD', now(), 'w66_seed', $4)`,
        [clockId, args.orgId, itemId, superAdmin.userId],
      );
      await pool.query(`UPDATE warehouse_items SET storage_until = $2::timestamptz WHERE id = $1`, [itemId, freeUntil]);
    }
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
  exitChannel?: "to_forwarder" | "to_domestic_address" | "customer_self_pickup" | "forwarder_pickup" | "customer_courier_pickup";
  freeCarton?:string;
  addressBookId?: string;
}) {
  const allItemIds = args.itemGroups.flat();
  const planRes = await args.customer.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: allItemIds,
      exit_channel: args.exitChannel ?? "to_forwarder",
      ...(args.exitChannel?.endsWith("_pickup")?{pickup_appointment:appointment(args.exitChannel)}:
        {address_book_id: args.addressBookId ?? forwarderBookId}),
    },
    "POST",
    201,
  );
  const jobId = String(planRes.body.job.id);
  const dispatchBatchId = String(planRes.body.job.dispatch_batch_id);
  for (const code of args.itemCodes) {
    await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/pick-scan`, { scanned_code: code }, "POST", 200);
  }
  const cartons: Array<{ id: string; carton_no: string; internal_label_code: string; item_ids: string[] }> = [];
  for (let i = 0; i < args.itemGroups.length; i++) {
    const cRes = await whAdmin1.client.fetch(
      `/staff/packing/jobs/${jobId}/cartons`,
      {
        carton_template_id: args.freeCarton??cartonTemplateId,
        item_ids: args.itemGroups[i],
        actual_weight_g: args.weightsG?.[i] ?? 1200,
        weigh_source: "electronic_scale",
      },
      "POST",
      201,
    );
    const sealed = await whAdmin1.client.fetch(`/staff/packing/jobs/${jobId}/cartons/${cRes.body.carton.id}/seal`, {}, "POST", 200);
    cartons.push({
      id: String(sealed.body.carton.id),
      carton_no: String(sealed.body.carton.carton_no),
      internal_label_code: String(sealed.body.carton.internal_label_code),
      item_ids: args.itemGroups[i]!,
    });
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
    cartons,
    quoteRes: quoteRes.body,
    appointmentId:String(planRes.body.appointment_id),
    receivableIds: (quoteRes.body.receivables as Array<{ id: string }>).map((r) => r.id),
  };
}

function appointment(channel:string,ms=3_600_000) {
  return {person_name:"Li Picked Up",phone:"13800138066",customer_arranged:true,
    starts_at:new Date(Date.now()-60_000).toISOString(),expires_at:new Date(Date.now()+ms).toISOString(),
    ...(channel==="forwarder_pickup"?{forwarder_name:"Test consolidator"}:{}),
    ...(channel==="customer_courier_pickup"?{carrier_code:"zto"}:{})};
}
type Packed=Awaited<ReturnType<typeof consolidateAndPackCartons>>;
async function issuePickup(p:Packed,previous:string|null=null,index=0) {
  const base="/me/dispatch/jobs/"+p.jobId;
  const issued=await custA.client.fetch(base+"/pickup",{action:"issue",appointment_id:p.appointmentId,
    carton_id:p.cartons[index]!.id,previous_pass_id:previous});
  assert.equal(issued.body.code,undefined);
  const passId=issued.body.pass_id;
  const path=base+"/pickup-passes/"+passId;
  const revealed=await custA.client.fetch(path);
  assert.match(revealed.headers.get("cache-control")??"",/no-store/);
  assert.match(revealed.body.code,/^[A-F0-9]{24}$/);
  return {passId,path,code:revealed.body.code as string};
}
function pickupScan(p:Packed,code:string,evidence:string,scans:string[],index=0) {
  return {scanned_carton_code:p.cartons[index]!.internal_label_code,evidence_ids:[evidence],
    external_channel:"authorized_pickup",pickup_authorization_code:code,pickup_person_name:"Li Picked Up",
    pickup_phone_last4:"8066",counted_items:scans.length,scanned_item_codes:scans,identity_checked:true,
    signature_confirmed:true};
}

// A generated test image exercises URL issuance, bytes, checksum, image
// processing, media completion and binding, never a direct ready-row insert.
async function signatureUpload(p:Packed,scan:ReturnType<typeof pickupScan>,index=0,previous?:Buffer,client=whAdmin1.client) {
  const {evidence_ids:ignored,...verification}=scan;
  const bytes=previous??await sharp(randomBytes(64*32*3),{raw:{width:64,height:32,channels:3}}).png().toBuffer();
  const media={kind:"dispatch",mime:"image/png",size_bytes:bytes.length,sha256:sha256(bytes)};
  const path="/staff/packing/jobs/"+p.jobId+"/cartons/"+p.cartons[index]!.id+"/pickup-evidence";
  const grant=await client.fetch(path,{media,verification},"POST",201);
  const url=new URL(grant.body.upload_url);
  const jar=client.jar;
  const put=new Request(url,{method:"PUT",body:new Uint8Array(bytes),headers:{
    cookie:[...jar].map(([k,v])=>k+"="+v).join("; "),origin:appOrigin,"content-type":media.mime,
    "x-csrf-token":jar.get("qcw_csrf")!,
  }});
  const written=await handle(put,url.pathname.replace("/api/v1",""));
  assert.equal(written.status,200,await written.text());
  const mediaId=grant.body.media_id;
  const ready=await client.fetch("/media/"+mediaId+"/complete",{});
  assert.equal(ready.body.status,"ready");
  assert.equal(ready.body.sha256,media.sha256);
  return {bytes,mediaId};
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
    id: `evt_w66_${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: String(chk.body.intent.provider_ref),
        payment_status: "paid",
        amount_total: amountCents,
        currency: "usd",
        payment_intent: `pi_w66_${randomUUID()}`,
        metadata: {
          billing_intent_id: intentId,
          merchant_instance_id: primaryMerchantId,
        },
      },
    },
  } as unknown as Parameters<typeof reconcileStripeSecondaryBillingWebhook>[1];
  await transaction((db) => reconcileStripeSecondaryBillingWebhook(db, stripeEvent, primaryMerchantId));
  return intentId;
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
  locReturnId = randomUUID();
  locWh2Id = randomUUID();
  const wh1Address = randomUUID();
  await pool.query(`INSERT INTO warehouse_addresses(id,address_zh,address_en,contact_name,contact_phone)
    VALUES ($1,'深圳隔离测试仓 W66','W66 isolated warehouse','测试发件人','13800138066')`,[wh1Address]);
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, legacy_warehouse_address_id)
     VALUES ($1, $2, '深圳66人工菜鸟交接仓', 'Shenzhen W66 Dispatch Hub', 'active', true, true, true, true, $5),
            ($3, $4, '杭州66隔离仓', 'Hangzhou W66 Isolated Hub', 'active', true, true, true, true, NULL)`,
    [wh1Id, `WH66A-${wh1Id.slice(0, 4)}`, wh2Id, `WH66B-${wh2Id.slice(0, 4)}`,wh1Address],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'A66-01', 'post_inspection', 500, true, $3),
            ($2, 'R66-01', 'post_inspection', 500, true, $3),
            ($4, 'H66-01', 'post_inspection', 500, true, $5)`,
    [locA1Id, locReturnId, wh1Id, locWh2Id, wh2Id],
  );

  superAdmin = await createStaff(["super_admin"], "sa-225", [wh1Id, wh2Id], true);
  reviewerAdmin = await createStaff(["reviewer"], "rev-225", [wh1Id], true);
  financeStaff = await createStaff(["finance", "warehouse_admin"], "fin-225", [wh1Id], true);
  whAdmin1 = await createStaff(["warehouse_admin"], "wh1-225", [wh1Id], true);
  whAdmin2 = await createStaff(["warehouse_admin"], "wh2-225", [wh2Id], true);
  inspectorStaff = await createStaff(["inspector"], "insp-225", [wh1Id], true);
  supportStaff = await createStaff(["support"], "sup-225", [wh1Id], true);
  custA = await createCustomer("custA-225");

  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W66-LE",
      entity_type: "company",
      public_trade_name: "QCW Wave66 HK",
      legal_name: "QCW Wave66 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W66-01",
      contact_email: "w66@qcw.test",
      service_address: "Suite 66, Hong Kong",
    },
    "POST",
    201,
  );
  legalEntityId = String(leRes.body.id);
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${legalEntityId}/activate`, { is_default_for_new_orders: true, reason: "Activate W66 LE" });

  const m1Res = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w66-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: legalEntityId,
      external_account_id: "acct_w66_primary",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6601",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  primaryMerchantId = String(m1Res.body.id);
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${primaryMerchantId}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w66_primary" });

  // Publish storage policy & FX + freight template + carton template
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
      code: "W66_STD_WEIGHT",
      name_zh: "W66标准快递",
      name_en: "W66 Standard Freight",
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
      nickname: "深圳集运W66",
      is_default_forwarder: true,
      confirmed: true,
      recipient_name: "陈集运(请贴外箱唛头W66-FWD)",
      contact_phone_raw: "13800138066",
      ...szRegion,
      detail_address: "机场国际转运中心B栋66号 集运识别码FWD-W66",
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
      code: "CTN-W66-M",
      name_zh: "W66标准纸箱",
      name_en: "W66 Standard Carton",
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

  // Check new i18n keys exist cleanly
  assert(!localizeErrorCode("CARTON_SCAN_MISMATCH", "en-US").includes("SERVER_ERROR"));
  assert(!localizeErrorCode("RETURN_WAYBILL_MUST_BE_INDEPENDENT", "zh-CN").includes("SERVER_ERROR"));
});

after(async () => {
  await pool.end();
});

// ============================================================================
// T66-1 (SHP-02 / UX-W10 / Z21): Manual CaiNiao Dispatch Sheet, Payment Gate,
// Batch Import Preview & Zero Inventory Deduction Before Physical Handover
// ============================================================================
test("T66-1 (SHP-02 / UX-W10): Manual CaiNiao copy sheet, payment unlock gate, batch import preview & zero inventory deduction before handover", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 2, orderState: "report_ready", tag: "T1", startLiveStorageClocks: true });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[o1.itemIds[0]!], [o1.itemIds[1]!]],
    itemCodes: o1.itemCodes,
    weightsG: [1100, 1200],
  });

  const { resolvePortalRoute, canOpenStaffPage, staffTabs } = await import("../packages/core/portal-routes");
  const page = "/wh/dispatch-desk";
  const route = resolvePortalRoute(page)!;
  assert.equal(route.view, "warehouse-dispatch-desk");
  for (const role of ["warehouse_admin", "super_admin", "inspector", "support", "receiver", "finance"]) {
    const authorized = role === "warehouse_admin" || role === "super_admin";
    assert.equal(canOpenStaffPage(page, route, [role]), authorized);
    assert.equal(staffTabs("warehouse", [role]).some(([url]) => url === page), authorized);
  }

  const auditRoute=`/staff/admin/dispositions/${packed.dispatchBatchId}`;
  const pendingMoney=await supportStaff.client.fetch(auditRoute);
  assert.equal(pendingMoney.body.batch.freight_status,"awaiting_payment");
  assert.deepEqual(pendingMoney.body.batch.funding_lines,[]);
  assert.equal(pendingMoney.body.batch.amount_cents,null);
  // 1. Payment and release block the carrier payload without hiding task progress.
  const locked = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`);
  assert.equal(locked.body.release_eligibility.eligible, false);
  assert.equal(locked.body.recipient, null);
  assert.equal(locked.body.sender, null);
  assert.equal(locked.body.copy_blocks, null);
  const copyPath=`/staff/packing/jobs/${packed.jobId}/copy-shipping-field`;
  const copyField={carton_id:packed.cartons[0]!.id, field:"copy_blocks.recipient_copy_text"};
  await whAdmin1.client.fetch(copyPath,copyField,"POST",409);
  await whAdmin2.client.fetch(copyPath,copyField,"POST",403);
  await inspectorStaff.client.fetch(copyPath,copyField,"POST",403);
  await custA.client.fetch(copyPath,copyField,"POST",403);
  assert.equal(locked.body.cartons[0].cainiao_paste_text, null);
  const beforePayment = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}`);
  const queue = await whAdmin1.client.fetch(`/staff/packing/jobs?reference=${packed.cartons[0]!.carton_no}`);
  assert.equal(queue.body.items.length, 1);
  assert.equal(queue.body.items[0].id, packed.jobId);
  assert(!JSON.stringify([locked.body, queue.body, beforePayment.body]).includes("集运识别码FWD-W66"));
  const alienQueue = await whAdmin2.client.fetch(`/staff/packing/jobs?reference=${packed.cartons[0]!.carton_no}`);
  assert.equal(alienQueue.body.items.length, 0);
  // 2. Unpaid job rejects BOTH manual waybill registration and physical handover, committing audit/scan rejection logs with zero inventory deduction
  const unpaidWaybillRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/waybill`,
    {
      external_channel: "cainiao_merchant",
      carrier_code: "zto",
      tracking_no: "ZTO66UNPAID001",
    },
    "POST",
    409,
  );
  assert.equal(unpaidWaybillRes.body.error.code, "OUTBOUND_RELEASE_BLOCKED");

  const hoPhoto = await createReadyMedia("dispatch", whAdmin1.userId);
  const unpaidHoRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[0]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: "ZTO66UNPAID001",
      evidence_ids: [hoPhoto],
    },
    "POST",
    409,
  );
  assert.equal(unpaidHoRes.body.error.code, "OUTBOUND_RELEASE_BLOCKED");

  const { rows: rejectedLogs } = await pool.query(
    `SELECT event_type, result_code FROM outbound_handover_scan_logs WHERE job_id = $1 ORDER BY created_at ASC`,
    [packed.jobId],
  );
  assert(rejectedLogs.filter((r) => r.event_type === "handover_rejected_unpaid").length >= 2);

  // Confirm zero shipments and zero custody deduction
  assert.equal((await pool.query(`SELECT 1 FROM shipments WHERE batch_id = $1`, [packed.dispatchBatchId])).rowCount, 0);
  const { rows: storedRows } = await pool.query(`SELECT custody_state FROM warehouse_items WHERE id = ANY($1::uuid[])`, [o1.itemIds]);
  assert(storedRows.every((r) => r.custody_state === "stored"));

  // 3. Settle actual Stripe payment via webhook -> unlock job
  await payObligationsViaStripe(custA.client, packed.receivableIds);
  const paidMoney=await superAdmin.client.fetch(auditRoute);
  assert.equal(paidMoney.body.batch.freight_status,"settled");
  assert.equal(paidMoney.body.batch.funding_lines.length,packed.receivableIds.length);
  assert(paidMoney.body.batch.funding_lines.every((x:{state:string})=>x.state==="paid"));
  const monitor=(await supportStaff.client.fetch("/staff/admin/dispositions-overview")).body.batches
    .find((r:{id:string})=>r.id===packed.dispatchBatchId);
  assert.equal(monitor.freight_status,"settled");


  const sheet = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`);
  assert.match(sheet.headers.get("cache-control")!, /private, no-store/);
  assert(sheet.body.copy_blocks.sender_copy_text.includes("深圳隔离测试仓 W66"));
  assert(sheet.body.copy_blocks.recipient_copy_text.includes("陈集运(请贴外箱唛头W66-FWD)"));
  assert.equal(sheet.body.manual_mode.manual_cainiao_mode, true);
  assert.equal(sheet.body.manual_mode.external_auto_order_api, false);
  assert.equal(sheet.body.manual_mode.auto_waybill_api, false);
  assert(String(sheet.body.copy_blocks.recipient_copy_text).includes("集运识别码FWD-W66"));
  assert(String(sheet.body.copy_blocks.sender_copy_text).length > 5);
  const copyKey=randomUUID();
  const copied=await whAdmin1.client.fetch(copyPath,copyField,"POST",200,copyKey);
  assert.equal(copied.body.value,sheet.body.copy_blocks.recipient_copy_text);
  await whAdmin1.client.fetch(copyPath,copyField,"POST",200,copyKey);
  await whAdmin1.client.fetch(copyPath,{...copyField,carton_id:randomUUID()},"POST",404);
  await whAdmin1.client.fetch(copyPath,{...copyField,field:"job.org_id"},"POST",422);
  const copyAudit=(await pool.query("select after from audit_events where entity_id=$1 and action='shipping_copy_authorized'",[packed.jobId])).rows;
  assert.equal(copyAudit.length,1);
  assert.equal(copyAudit[0].after.field,copyField.field);
  const cachedCopy=(await pool.query("select response from idempotency_keys where key=$1",[copyKey])).rows;
  assert.deepEqual(cachedCopy[0].response,{audited:true});
  assert(!JSON.stringify(copyAudit).includes(sheet.body.recipient.phone));
  assert.equal(sheet.body.release_eligibility.eligible, true);
  assert.equal("actual_shipping_cost_cny_cents" in sheet.body.cartons[0], false, "warehouse_admin without cost_read must not see CNY cost fields");

  // 4. Register manual waybill on Carton 0 & test batch import dry_run/commit on Carton 1
  const labelPhoto = await createReadyMedia("label_photo", whAdmin1.userId);
  const wb1 = "ZTO66C100001";
  const regRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/waybill`,
    {
      external_channel: "cainiao_merchant",
      external_order_ref: "CN-ORDER-6601",
      carrier_code: "zto",
      tracking_no: wb1,
      external_label_media_ids: [labelPhoto],
    },
    "POST",
    200,
  );
  assert.equal(regRes.body.inventory_deducted, false);
  assert.equal(regRes.body.dispatch.dispatch_state, "awaiting_handover");
  assert.equal(regRes.body.dispatch.tracking_norm, wb1);
  await whAdmin1.client.fetch(`/media/${labelPhoto}/url`);
  await financeStaff.client.fetch(`/media/${labelPhoto}/url`); // second authorized warehouse operator
  await whAdmin2.client.fetch(`/media/${labelPhoto}/url`, undefined, "GET", 404);
  await inspectorStaff.client.fetch(`/media/${labelPhoto}/url`, undefined, "GET", 404);
  await custA.client.fetch(`/media/${labelPhoto}/url`, undefined, "GET", 404);
  const noSecondScan = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, evidence_ids: [hoPhoto] }, "POST", 422);
  assert.equal(noSecondScan.body.error.code, "WAYBILL_REQUIRED");

  const wb2 = "YTO66C200002";
  const batchDryRun = await whAdmin1.client.fetch(
    "/staff/outbound/waybills/batch-import",
    {
      dry_run: true,
      rows: [
        { carton_no: packed.cartons[1]!.carton_no, carrier_code: "yto", tracking_no: wb2 },
        { carton_no: packed.cartons[1]!.carton_no, carrier_code: "yto", tracking_no: "YTO66DUP" }, // dup carton
        { carton_no: "OUT-MISSING-999", carrier_code: "zto", tracking_no: "ZTO66NONE" }, // missing carton
      ],
    },
    "POST",
    200,
  );
  assert.equal(batchDryRun.body.dry_run, true);
  assert.equal(batchDryRun.body.valid_count, 1);
  assert.equal(batchDryRun.body.rejected_count, 2);
  assert.equal(batchDryRun.body.inventory_deducted, false);

  const batchCommit = await whAdmin1.client.fetch(
    "/staff/outbound/waybills/batch-import",
    {
      dry_run: false,
      rows: [
        { carton_no: packed.cartons[1]!.carton_no, carrier_code: "yto", tracking_no: wb2, external_order_ref: "CN-ORDER-6602" },
        { carton_no: "OUT-MISSING-999", carrier_code: "zto", tracking_no: "ZTO66NONE" },
      ],
    },
    "POST",
    200,
  );
  assert.equal(batchCommit.body.imported_count, 1);
  assert.equal(batchCommit.body.rejected_count, 1);
  assert.equal(batchCommit.body.inventory_deducted, false);

  // Confirm registering waybills did NOT create shipments, deduct inventory, or stop storage clocks!
  assert.equal((await pool.query(`SELECT 1 FROM shipments WHERE batch_id = $1`, [packed.dispatchBatchId])).rowCount, 0);
  const { rows: afterRegItems } = await pool.query(`SELECT custody_state FROM warehouse_items WHERE id = ANY($1::uuid[])`, [o1.itemIds]);
  assert(afterRegItems.every((r) => r.custody_state === "stored"));
  const { rows: liveClocks } = await pool.query(
    `SELECT id, warehouse_item_id, status, paused_started_at, stopped_at FROM storage_custody_clocks WHERE warehouse_item_id = ANY($1::uuid[])`,
    [o1.itemIds]);
  assert.equal(liveClocks.length,o1.itemIds.length);
  assert(liveClocks.every((c) => c.status === "paused_platform" && c.paused_started_at && !c.stopped_at));
  const whileBooked = await transaction(db => runStorageAccrualAndReminderCycle(db,{
    clockIds:liveClocks.map(c => c.id),asOf:new Date(Date.now()+40*86400000),
  }));
  assert.equal(whileBooked.accrued_entries_created,0);
  assert.equal(whileBooked.reminders_queued,0);

  // Add a real label, then verify cancellation never widens access to its historical original.
  const oldLabel=await createReadyMedia("label_photo",whAdmin1.userId);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/waybill`,{
    external_channel:"cainiao_merchant",external_order_ref:"CN-ORDER-6602",carrier_code:"yto",
    tracking_no:wb2,external_label_media_ids:[oldLabel],
  },"POST",200);
  // 5. Cancel external booking on Carton 1: clears local ref and explicitly warns external platform is NOT auto-cancelled
  const cancelRes = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/cancel-booking`,
    { reason: "Need switch courier after buyer notice", confirmed_external_manual_cancel: true },
    "POST",
    200,
  );
  assert.equal(cancelRes.body.external_cancelled_automatically, false);
  assert.equal(cancelRes.body.dispatch_state, "ready_to_book");
  assert(String(cancelRes.body.notice).includes("NOT automatically cancelled"));
  await whAdmin2.client.fetch(`/media/${oldLabel}/url`,undefined,"GET",404);
  await custA.client.fetch(`/media/${oldLabel}/url`,undefined,"GET",404);
  assert.equal((await pool.query("select 1 from outbound_attachment_scopes where media_id=$1 and purpose='label'",[oldLabel])).rowCount,1);
  await assert.rejects(pool.query("delete from outbound_attachment_scopes where media_id=$1",[oldLabel]),{code:"55000"});

  const cost = {actual_shipping_cost_cny_cents: 1245, external_ref: "QCW-W66-BILL-TEST", voucher_note: "隔离测试运费回执"};
  const costPath = `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/actual-cost`;
  assert.equal((await custA.client.fetch(`/dispatch-batches/${packed.dispatchBatchId}`)).body.pickup_channel,null);
  await whAdmin2.client.fetch(costPath, cost, "POST", 403);
  await inspectorStaff.client.fetch(costPath, cost, "POST", 403);
  const ledgerBefore=await pool.query("SELECT id FROM finance_cost_ledger_entries WHERE external_ref=$1",[cost.external_ref]);
  const rejectedCost=await whAdmin1.client.fetch(costPath,{...cost,external_channel:"authorized_pickup"},"POST",409);
  assert.equal(rejectedCost.body.error.code,"PICKUP_AUTHORIZATION_REQUIRED");
  assert.deepEqual((await pool.query("SELECT id FROM finance_cost_ledger_entries WHERE external_ref=$1",[cost.external_ref])).rows,ledgerBefore.rows);
  const key = randomUUID();
  await whAdmin1.client.fetch(costPath, cost, "POST", 201, key);
  await whAdmin1.client.fetch(costPath, cost, "POST", 201, key);
  const operatorSheet = (await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`)).body;
  assert.equal(operatorSheet.cartons[0].cost_recorded, true);
  assert(!("actual_shipping_cost_cny_cents" in operatorSheet.cartons[0]));
  const financeSheet = (await financeStaff.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`)).body;
  assert.equal(financeSheet.cartons[0].actual_shipping_cost_cny_cents, 1245);
  assert.equal(financeSheet.cartons[0].tracking_norm, wb1);
  assert.deepEqual(financeSheet.cartons[0].external_label_media_ids, [labelPhoto]);
  assert.equal((await pool.query("SELECT 1 FROM finance_cost_ledger_entries WHERE external_ref=$1",[cost.external_ref])).rowCount, 1);
});

// ============================================================================
// T66-2 (SHP-03 / UX-W10 / FIN-04): Per-Carton Barcode + Waybill Scan Handover,
// Partial Handover, Rejections, Clock Stop & Actual CaiNiao Cost Isolation
// ============================================================================
test("T66-2 (SHP-03 / UX-W10): Per-carton scan handover, partial batch handover, mismatch/duplicate rejections, storage clock stop & CNY cost ledger", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 3, orderState: "report_ready", tag: "T2", startLiveStorageClocks: true });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[o1.itemIds[0]!, o1.itemIds[1]!], [o1.itemIds[2]!]],
    itemCodes: o1.itemCodes,
    weightsG: [1600, 950],
  });
  await payObligationsViaStripe(custA.client, packed.receivableIds);

  const liveClocks = (await pool.query(
    "SELECT id,warehouse_item_id,status,paused_started_at FROM storage_custody_clocks WHERE warehouse_item_id=ANY($1::uuid[])",
    [o1.itemIds])).rows;
  assert.equal(liveClocks.length,3);
  assert(liveClocks.every(c=>c.status==="paused_platform"&&c.paused_started_at));
  const wbCarton1 = "ZTO66HAND001";
  const wbCarton2 = "YTO66HAND002";
  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/waybill`,
    { external_channel: "cainiao_merchant", external_order_ref: "CN-66-H1", carrier_code: "zto", tracking_no: wbCarton1 },
    "POST",
    200,
  );

  // Suggest carrier returns manual confirmation required
  const sug = await whAdmin1.client.fetch("/staff/outbound/carriers/suggest", { tracking_no: wbCarton2 }, "POST", 200);
  assert.equal(sug.body.requires_manual_confirmation, true);
  assert.equal(sug.body.manual_mode.external_auto_order_api, false);

  const hoEvidence1 = await createReadyMedia("dispatch", whAdmin1.userId);
  const hoEvidence2 = await createReadyMedia("dispatch", whAdmin1.userId);

  const early = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`, {
      scanned_carton_code:packed.cartons[0]!.internal_label_code, carrier_code:"zto",tracking_no:wbCarton1,
      evidence_ids:[hoEvidence1],handed_at:new Date(Date.now()-86400000).toISOString(),
    },"POST",422);
  assert.equal(early.body.error.code,"HANDOVER_TIME_INVALID");
  assert.equal((await pool.query("SELECT 1 FROM shipments WHERE batch_id=$1",[packed.dispatchBatchId])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM storage_custody_clocks WHERE id=ANY($1::uuid[]) AND stopped_at IS NOT NULL",
    [liveClocks.map(c=>c.id)])).rowCount,0);

  // 1. Wrong carton barcode scan -> 409 CARTON_SCAN_MISMATCH + persisted scan log
  const wrongBarcode = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[1]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: wbCarton1,
      evidence_ids: [hoEvidence1],
    },
    "POST",
    409,
  );
  assert.equal(wrongBarcode.body.error.code, "CARTON_SCAN_MISMATCH");
  assert(!JSON.stringify(wrongBarcode.body).includes(packed.cartons[1]!.internal_label_code));
  const wrongCartonLog=(await pool.query(`SELECT scanned_carton_code,scanned_waybill,note FROM outbound_handover_scan_logs
    WHERE job_id=$1 AND carton_id=$2 AND event_type='handover_rejected_carton_mismatch' ORDER BY created_at DESC,id LIMIT 1`,
    [packed.jobId,packed.cartons[0]!.id])).rows[0];
  assert.equal(wrongCartonLog.scanned_carton_code,null);
  assert.equal(wrongCartonLog.scanned_waybill,null);
  assert(!wrongCartonLog.note.includes(packed.cartons[1]!.internal_label_code));

  // 2. Wrong waybill scan vs registered waybill -> 409 WAYBILL_SCAN_MISMATCH + persisted scan log
  const wrongWaybill = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[0]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: "ZTO66WRONGWB999",
      evidence_ids: [hoEvidence1],
    },
    "POST",
    409,
  );
  assert.equal(wrongWaybill.body.error.code, "WAYBILL_SCAN_MISMATCH");

  // 3. Handover Carton 1 -> PARTIAL handover! Only items 0 & 1 become outbound, Carton 2 item 2 stays stored, batch stays 'paid'
  const ho1Key = randomUUID();
  const ho1 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[0]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: wbCarton1,
      scanned_item_codes: [o1.itemCodes[0]!, o1.itemCodes[1]!],
      evidence_ids: [hoEvidence1],
      operation_note: "Handed carton 1 to ZTO courier",
    },
    "POST",
    200,
    ho1Key,
  );
  assert.equal(ho1.body.partial_handover, true);
  assert.equal(ho1.body.batch_state, "paid");
  assert.equal(ho1.body.remaining_unreleased_count, 1);
  await whAdmin1.client.fetch(`/media/${hoEvidence1}/url`);
  await custA.client.fetch(`/media/${hoEvidence1}/url`);
  await whAdmin2.client.fetch(`/media/${hoEvidence1}/url`,undefined,"GET",404);
  await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/copy-shipping-field`,
    {carton_id:packed.cartons[0]!.id,field:"recipient.phone"},"POST",409);

  // Check Carton 1 items outbound + clocks stopped, Carton 2 item STILL stored + clock STILL active!
  const { rows: itemsAfterHo1 } = await pool.query(
    `SELECT id, custody_state FROM warehouse_items WHERE id = ANY($1::uuid[])`,
    [o1.itemIds],
  );
  const byId = new Map(itemsAfterHo1.map((r) => [r.id, r.custody_state]));
  assert.equal(byId.get(o1.itemIds[0]!), "outbound");
  assert.equal(byId.get(o1.itemIds[1]!), "outbound");
  assert.equal(byId.get(o1.itemIds[2]!), "stored");

  const { rows: clocksAfterHo1 } = await pool.query(
    `SELECT warehouse_item_id, status, stopped_at, paused_started_at FROM storage_custody_clocks WHERE warehouse_item_id = ANY($1::uuid[])`,
    [o1.itemIds],
  );
  const clkMap = new Map(clocksAfterHo1.map((c) => [c.warehouse_item_id, c]));
  assert.equal(clkMap.get(o1.itemIds[0]!)?.status, "dispatched_stopped");
  assert.equal(clkMap.get(o1.itemIds[1]!)?.status, "dispatched_stopped");
  assert.equal(clkMap.get(o1.itemIds[2]!)?.status, "paused_platform");
  assert.equal(clkMap.get(o1.itemIds[2]!)?.stopped_at,null);
  assert.deepEqual(clkMap.get(o1.itemIds[2]!)?.paused_started_at,
    liveClocks.find(c => c.warehouse_item_id === o1.itemIds[2])!.paused_started_at);
  const stopEvents = (await pool.query(`SELECT warehouse_item_id FROM storage_clock_events
    WHERE clock_id=ANY($1::uuid[]) AND event_type='stop_dispatched'`,[liveClocks.map(c => c.id)])).rows;
  assert.deepEqual(stopEvents.map(e=>e.warehouse_item_id).sort(),o1.itemIds.slice(0,2).sort());

  // Reopen repack blocked once any carton is handed over
  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/reopen-repack`,
    { reason: "Try repack after partial handover" },
    "POST",
    409,
  );

  // Re-handover Carton 1 with new idempotency key rejected as CARTON_ALREADY_HANDED_OVER
  const reHo1 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[0]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: wbCarton1,
      evidence_ids: [hoEvidence1],
    },
    "POST",
    409,
  );
  assert.equal(reHo1.body.error.code, "CARTON_ALREADY_HANDED_OVER");

  // 4. Duplicate active waybill on Carton 2 rejected as TRACKING_REVIEW_REQUIRED
  const dupWbHo2 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[1]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: wbCarton1,
      evidence_ids: [hoEvidence2],
    },
    "POST",
    409,
  );
  assert.equal(dupWbHo2.body.error.code, "TRACKING_REVIEW_REQUIRED");

  // 5. Record pre-handover actual cost on Carton 2, verify mismatched cost on handover rejected (409 DUPLICATE_EXTERNAL_REF), then handover Carton 2 cleanly
  await financeStaff.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/actual-cost`,
    {
      actual_shipping_cost_cny_cents: 1250,
      external_channel: "cainiao_merchant",
      external_ref: "CN-BILL-6602-PRE",
      voucher_note: "Pre-handover CaiNiao cost for Carton 2",
    },
    "POST",
    201,
  );
  const mismatchCostHo2 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[1]!.internal_label_code,
      carrier_code: "yto",
      tracking_no: wbCarton2,
      evidence_ids: [hoEvidence2],
      actual_shipping_cost_cny_cents: 1999,
    },
    "POST",
    409,
  );
  assert.equal(mismatchCostHo2.body.error.code, "DUPLICATE_EXTERNAL_REF");

  const ho2 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/handover`,
    {
      scanned_carton_code: packed.cartons[1]!.internal_label_code,
      carrier_code: "yto",
      tracking_no: wbCarton2,
      evidence_ids: [hoEvidence2],
    },
    "POST",
    200,
  );
  assert.equal(ho2.body.partial_handover, false);
  assert.equal(ho2.body.batch_state, "completed");
  assert.equal(ho2.body.remaining_unreleased_count, 0);
  const { rows: [c2CostCheck] } = await pool.query(
    `SELECT actual_shipping_cost_cny_cents FROM outbound_carton_dispatches WHERE carton_id = $1`,
    [packed.cartons[1]!.id],
  );
  assert.equal(c2CostCheck.actual_shipping_cost_cny_cents, 1250, "Pre-recorded ledger cost must remain synchronized");

  // 6. Record actual CaiNiao CNY freight cost via financeStaff & verify receivables untouched and customer NEVER sees CNY cost
  const beforeRec = await pool.query(`SELECT id, amount_cents, paid_cents FROM receivable_obligations WHERE id = ANY($1::uuid[]) ORDER BY id`, [
    packed.receivableIds,
  ]);
  const voucherId = await createReadyMedia("attachment" as never, financeStaff.userId).catch(() => createReadyMedia("dispatch", financeStaff.userId));
  const costRes = await financeStaff.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/actual-cost`,
    {
      actual_shipping_cost_cny_cents: 1850,
      external_channel: "cainiao_merchant",
      external_ref: "CN-BILL-6601",
      cost_voucher_media_ids: [voucherId],
      voucher_note: "CaiNiao merchant statement #CN-BILL-6601",
    },
    "POST",
    201,
  );
  assert.equal(costRes.body.currency, "CNY");
  assert.equal(costRes.body.dispatch.actual_shipping_cost_cny_cents, 1850);
  await financeStaff.client.fetch(`/media/${voucherId}/url`);
  await whAdmin1.client.fetch(`/media/${voucherId}/url`,undefined,"GET",404);
  await whAdmin2.client.fetch(`/media/${voucherId}/url`,undefined,"GET",404);
  await custA.client.fetch(`/media/${voucherId}/url`,undefined,"GET",404);

  // Duplicate actual cost entry on same carton rejected 409
  await financeStaff.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/actual-cost`,
    {
      actual_shipping_cost_cny_cents: 1999,
      external_channel: "cainiao_merchant",
      external_ref: "CN-BILL-6602",
      voucher_note: "Duplicate overwrite attempt",
    },
    "POST",
    409,
  );

  const afterRec = await pool.query(`SELECT id, amount_cents, paid_cents FROM receivable_obligations WHERE id = ANY($1::uuid[]) ORDER BY id`, [
    packed.receivableIds,
  ]);
  assert.deepEqual(afterRec.rows, beforeRec.rows, "Actual CNY carrier cost must NEVER mutate customer receivable amounts");

  const custView = await custA.client.fetch("/me/outbound-shipments");
  const custJob = custView.body.items.find((x: { job: { id: string } }) => x.job.id === packed.jobId);
  assert(custJob);
  assert.equal(custJob.shipments.length, 2);
  const sourceOrder=(await pool.query("select public_no from orders where id=$1",[o1.orderId])).rows[0].public_no;
  assert.deepEqual(custJob.job.order_public_numbers,[sourceOrder],"The original order stays linked after both cartons leave the warehouse");
  const unrelated=await createCustomer("custB-m05-order-source");
  const otherCustomer=await unrelated.client.fetch("/me/outbound-shipments");
  assert(!JSON.stringify(otherCustomer.body).includes(sourceOrder));
  for (const d of custJob.dispatches) {
    assert.equal("actual_shipping_cost_cny_cents" in d, false);
    assert.equal("cost_ledger_entry_id" in d, false);
  }
});

// ============================================================================
// T66-3 (§19 Kuaidi100 Protocol Preservation + MFA Outbound Waybill Correction)
// ============================================================================
test("T66-3 (§19 Logistics Protocol + MFA Waybill Correction): Kuaidi100 signature, bilingual SoD translation, alert lifecycle & MFA waybill correction", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 2, orderState: "report_ready", tag: "T3" });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[o1.itemIds[0]!], [o1.itemIds[1]!]],
    itemCodes: o1.itemCodes,
  });
  await payObligationsViaStripe(custA.client, packed.receivableIds);

  const hoEvidence1 = await createReadyMedia("dispatch", whAdmin1.userId);
  const hoEvidence2 = await createReadyMedia("dispatch", whAdmin1.userId);
  const wb1 = "ZTO66K100001";
  const wb2 = "YTO66K100002";

  const ho1 = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, carrier_code: "zto", tracking_no: wb1, evidence_ids: [hoEvidence1] },
    "POST",
    200,
  );
  const shipmentId1 = String(ho1.body.shipment_id);
  const trackerId1 = String(ho1.body.tracking_id);

  await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[1]!.id}/handover`,
    { scanned_carton_code: packed.cartons[1]!.internal_label_code, carrier_code: "yto", tracking_no: wb2, evidence_ids: [hoEvidence2] },
    "POST",
    200,
  );

  // 1. Seed a Kuaidi100 subscription for outbound trackerId1 and verify §19 callback signature & bilingual SoD pipeline
  const cbToken = randomBytes(32).toString("hex");
  const cbSalt = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO tracking_subscriptions (tracker_id, provider, callback_token, salt_ciphertext, credential_version, status)
     VALUES ($1, 'kuaidi100', $2, $3, '1', 'active')`,
    [trackerId1, cbToken, encryptSecret(cbSalt)],
  );

  const pushParam = JSON.stringify({
    status: "polling",
    lastResult: {
      com: "zhongtong",
      nu: wb1,
      state: "2",
      data: [{ context: "快件派送异常，收件人拒收，派件员电话 13800009999，取件码 B1-22", ftime: "2026-12-06 15:00:00", statusCode: "201" }],
    },
  });

  // Invalid signature rejected with 400 SIGNATURE_INVALID
  const badSigReq = new Request(`${appOrigin}/api/v1/webhooks/tracking/kuaidi100/${cbToken}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ param: pushParam, sign: "00000000000000000000000000000000" }).toString(),
  });
  const badSigRes = await handle(badSigReq, `/webhooks/tracking/kuaidi100/${cbToken}`);
  assert.equal(badSigRes.status, 400);

  // Valid signature accepted & consumed -> opens exception tracking_alert & stores Chinese source event
  const okSigReq = new Request(`${appOrigin}/api/v1/webhooks/tracking/kuaidi100/${cbToken}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ param: pushParam, sign: md5Upper(pushParam + cbSalt) }).toString(),
  });
  const okSigRes = await handle(okSigReq, `/webhooks/tracking/kuaidi100/${cbToken}`);
  assert.equal(okSigRes.status, 200);
  await transaction((db) => consumeTrackingCallback(db));

  const { rows: evRows } = await pool.query(`SELECT id, text_zh FROM tracking_events WHERE tracker_id = $1`, [trackerId1]);
  assert.equal(evRows.length, 1);
  assert(!evRows[0]!.text_zh.includes("13800009999"), "Tracking redaction must mask raw phone numbers");

  const { rows: alertRows } = await pool.query(`SELECT id, kind, state FROM tracking_alerts WHERE tracker_id = $1`, [trackerId1]);
  assert.equal(alertRows.length, 1);
  assert.equal(alertRows[0]!.kind, "exception");

  const route = `/admin/logistics/${trackerId1}`;
  assert.equal(notificationActionPath("tracking.exception_opened",{tracker_id:trackerId1.toUpperCase()},null,"staff"),route);
  assert.equal(notificationActionPath("tracking.exception_opened",{tracker_id:trackerId1},null,"customer"),"/account/notifications");
  assert.equal(notificationActionPath("tracking.exception_opened",{tracker_id:"../finance"},null,"staff"),"/wh/notifications");
  assert.equal(sanitizeJobPayloadSummary("tracking.exception_opened",{tracker_id:trackerId1}).business_link,route);
  const exact = await whAdmin1.client.fetch(`/staff/tracking/${trackerId1}`);
  assert.equal(exact.body.rows.length, 1);
  assert.equal(exact.body.rows[0].id, trackerId1);
  assert.equal(exact.body.rows[0].alerts[0].id, alertRows[0]!.id);
  assert(!JSON.stringify(exact.body).includes("13800009999"));
  assert.match(exact.headers.get("cache-control") ?? "", /no-store/);
  await custA.client.fetch(`/staff/tracking/${trackerId1}`, undefined, "GET", 403);
  await whAdmin2.client.fetch(`/staff/tracking/${trackerId1}`, undefined, "GET", 404);
  const foreign = await whAdmin2.client.fetch("/staff/tracking");
  assert(!foreign.body.rows.some((r: {id:string}) => r.id===trackerId1));
  const foreignMon = await whAdmin2.client.fetch("/staff/tracking/monitor");
  assert(!foreignMon.body.alerts.some((r: {tracker_id:string}) => r.tracker_id===trackerId1));
  await whAdmin2.client.fetch(`/staff/tracking-alerts/${alertRows[0]!.id}`, {action:"acknowledge"}, "POST", 403);
  await whAdmin2.client.fetch(`/staff/tracking/${trackerId1}/translations`,
    { tracking_event_id:evRows[0]!.id, source_hash:sha256(evRows[0]!.text_zh), text_en:"Foreign warehouse" }, "POST",403);
  await whAdmin1.client.fetch(`/staff/tracking/${randomUUID()}`, undefined, "GET", 404);

  // Bilingual translation SoD: self-approval rejected (403), peer support approval accepted -> visible in customer 'en' snapshot
  const trDraft = await whAdmin1.client.fetch(
    `/staff/tracking/${trackerId1}/translations`,
    { tracking_event_id: evRows[0]!.id, source_hash: sha256(evRows[0]!.text_zh), text_en: "Delivery exception: recipient refused parcel." },
    "POST",
    201,
  );
  await whAdmin1.client.fetch(`/staff/tracking-translations/${trDraft.body.id}/approve`, {}, "POST", 403);
  await supportStaff.client.fetch(`/staff/tracking-translations/${trDraft.body.id}/approve`, {}, "POST", 200);

  const custTrack = await custA.client.fetch(`/shipments/${shipmentId1}/tracking?locale=en`);
  assert.equal(custTrack.body.tracking_no, wb1);
  assert.equal(custTrack.body.transport_state, "exception");
  assert.equal(custTrack.body.events[0]?.source, "manual_reviewed");

  // 2. Staff MFA waybill correction: rejects missing evidence / non-MFA / active conflict; updates tracker + shipment + carton dispatch preserving handed_over_at
  const whNoMfa = await createStaff(["warehouse_admin"], "wh1-nomfa", [wh1Id], false);
  const labelFixPhoto = await createReadyMedia("label_photo", whAdmin1.userId);
  await whNoMfa.client.fetch(
    `/staff/shipments/${shipmentId1}/correct-waybill`,
    { revision: 1, carrier_code: "sf", tracking_no: "SF66FIX001", reason: "Re-labeled at depot", evidence_ids: [labelFixPhoto], phone: "13800138066" },
    "POST",
    403,
  );
  // Conflict with Carton 2 active waybill rejected
  await whAdmin1.client.fetch(
    `/staff/shipments/${shipmentId1}/correct-waybill`,
    { revision: 1, carrier_code: "yto", tracking_no: wb2, reason: "Conflict check", evidence_ids: [labelFixPhoto] },
    "POST",
    409,
  );

  const secondary = await createStaff(["warehouse_admin"], "correction-peer", [wh1Id], true);
  const proposalPath = `/staff/shipments/${shipmentId1}/correct-waybill`;
  const directPath = `/staff/tracking/${trackerId1}/correct`;
  const proposed = {
    // A dedicated synthetic carrier proof must not be confused with the fixture's on-file receiving phone.
    revision: 1, carrier_code:"sf", tracking_no:"SF66CORR001", phone:"13800006613",
    reason:"Carrier swapped ZTO bag to SF label at pickup scan", evidence_ids:[labelFixPhoto],
  };
  const decision = {revision:1, decision:"approve" as const, note:"Checked the original scan and replacement label.", confirmed:true};
  const customerWaybill = async () => {
    const active=(await custA.client.fetch(`/shipments/${shipmentId1}/tracking?locale=en`)).body.tracking_no;
    const list=(await custA.client.fetch("/me/outbound-shipments")).body;
    const job=list.items.find((x:{job:{id:string}})=>x.job.id===packed.jobId);
    assert(job);
    assert(JSON.stringify(job).includes(active));
    assert(!JSON.stringify(job).includes(proposed.phone));
    assert(!JSON.stringify(job).includes(labelFixPhoto));
    if(active===wb1) assert(!JSON.stringify(job).includes(proposed.tracking_no));
    return active;
  };
  const reviewPath = (id:string, source=trackerId1)=>`/staff/tracking/${source}/corrections/${id}/review`;
  const original = (await pool.query(`SELECT tracking_norm,carrier_code,handed_over_at,handed_over_by,
    outbound_tracker_id,handover_evidence_media_ids,revision FROM outbound_carton_dispatches WHERE shipment_id=$1`,[shipmentId1])).rows[0];
  await whAdmin1.client.fetch(directPath,{...proposed,evidence_ids:[]},"POST",422);
  await whAdmin2.client.fetch(directPath,proposed,"POST",403);
  await supportStaff.client.fetch(directPath,proposed,"POST",403);
  await whAdmin1.client.fetch(directPath,{...proposed,evidence_ids:[await createReadyMedia("label_photo",whAdmin2.userId)]},"POST",422);
  const rejectable=await whAdmin1.client.fetch(directPath,{...proposed,tracking_no:"SF66WRONG001"},"POST",200);
  assert.equal(rejectable.body.review_state,"pending");
  await secondary.client.fetch(reviewPath(rejectable.body.correction_id),
    {decision:"reject",revision:1,note:"Incorrect replacement number on the carrier label."},"POST",200);
  await secondary.client.fetch(reviewPath(rejectable.body.correction_id),decision,"POST",409);
  assert.equal(await customerWaybill(),wb1);
  const sameKey=randomUUID();
  const pending=await whAdmin1.client.fetch(proposalPath,proposed,"POST",200,sameKey);
  assert.equal(pending.body.review_state,"pending");
  assert.equal(pending.body.tracking_id,undefined);
  assert.equal((await whAdmin1.client.fetch(proposalPath,proposed,"POST",200,sameKey)).body.correction_id,pending.body.correction_id);
  await whAdmin1.client.fetch(directPath,proposed,"POST",409);
  const path=reviewPath(pending.body.correction_id);
  const current=await secondary.client.fetch(`/staff/tracking/${trackerId1}`);
  assert.equal(current.body.rows[0].tracking_norm,wb1);
  assert.equal(current.body.rows[0].waybill_correction.proposed_tracking,proposed.tracking_no);
  assert.deepEqual(current.body.rows[0].waybill_correction.evidence_ids,[labelFixPhoto]);
  assert(!JSON.stringify(current.body).includes(proposed.phone));
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {WaybillCorrection}=await import("../app/waybill-correction");
  const view=(id:string)=>renderToStaticMarkup(createElement(WaybillCorrection,{
    waybill:current.body.rows[0],carriers:[],actorId:id,canManage:true,onChanged:()=>{},
  }));
  assert.match(view(whAdmin1.userId),/original remains active/);
  assert.doesNotMatch(view(whAdmin1.userId),/Approve replacement/);
  assert.match(view(secondary.userId),/View proposed label/);
  assert.match(view(secondary.userId),/Approve replacement/);
  assert(!view(secondary.userId).includes(proposed.phone));
  const proofPath="/media/"+labelFixPhoto+"/url";
  await secondary.client.fetch(proofPath,undefined,"GET",200);
  await superAdmin.client.fetch(proofPath,undefined,"GET",200);
  for(const denied of [whAdmin2,supportStaff,custA]) await denied.client.fetch(proofPath,undefined,"GET",404);
  assert.equal((await supportStaff.client.fetch(`/staff/tracking/${trackerId1}`)).body.rows[0].waybill_correction,null);
  await whAdmin1.client.fetch(path,decision,"POST",403);
  await whAdmin2.client.fetch(path,decision,"POST",403);
  await whNoMfa.client.fetch(path,decision,"POST",403);
  await supportStaff.client.fetch(path,decision,"POST",403);
  await secondary.client.fetch(path,{...decision,revision:2},"POST",409);
  await secondary.client.fetch(path,{...decision,confirmed:false},"POST",422);
  assert.equal(await customerWaybill(),wb1);
  // A failure at the transaction boundary must undo approval, new tracker,
  // dispatch synchronization and all related events, not just the HTTP result.
  const {reviewWaybillCorrection}=await import("../packages/core/logistics");
  await assert.rejects(transaction(async db=>{
    const result=await reviewWaybillCorrection(db,{id:secondary.userId,kind:"staff",org:null,roles:["warehouse_admin"]},
      trackerId1,pending.body.correction_id,decision,sha256(secondary.client.jar.get("session")!));
    assert.equal(result.review_state,"approved");
    throw new Error("isolated rollback after publication");
  }),/isolated rollback after publication/);
  assert.equal(await customerWaybill(),wb1);
  const notPublished=(await pool.query(`SELECT tracking_norm,carrier_code,handed_over_at,handed_over_by,
    outbound_tracker_id,handover_evidence_media_ids,revision FROM outbound_carton_dispatches WHERE shipment_id=$1`,[shipmentId1])).rows[0];
  assert.deepEqual(notPublished,original);
  assert.equal((await pool.query("SELECT id FROM tracking_records WHERE supersedes_id=$1",[trackerId1])).rowCount,0);
  const reviewKey=randomUUID();
  const [corrected,replay]=await Promise.all([
    secondary.client.fetch(path,decision,"POST",200,reviewKey),
    secondary.client.fetch(path,decision,"POST",200,reviewKey),
  ]);
  assert.equal(corrected.body.review_state,"approved");
  assert.equal(replay.body.tracking_id,corrected.body.tracking_id);
  await whAdmin2.client.fetch(proofPath,undefined,"GET",404);
  await superAdmin.client.fetch(path,decision,"POST",409);
  assert.equal((await pool.query("SELECT id FROM tracking_records WHERE supersedes_id=$1",[trackerId1])).rowCount,1);
  assert.equal((await pool.query("SELECT id FROM outbox_events WHERE type='tracking.corrected' AND payload->>'supersedes_id'=$1",[trackerId1])).rowCount,1);
  assert.equal(await customerWaybill(),proposed.tracking_no);
  assert.equal(corrected.body.tracking_no, "SF66CORR001");
  assert.equal(corrected.body.generation, 2);

  const { rows: [oldTracker] } = await pool.query(`SELECT sync_state, closed_at FROM tracking_records WHERE id = $1`, [trackerId1]);
  assert.equal(oldTracker.sync_state, "superseded");
  assert(oldTracker.closed_at !== null);

  const archived = await whAdmin1.client.fetch(`/staff/tracking/${trackerId1}`);
  assert.equal(archived.body.rows[0].successor_id, corrected.body.tracking_id);
  assert.equal(archived.body.rows[0].zh_events[0].text_en, trDraft.body.text);
  const rejectedEdit = await whAdmin1.client.fetch(`/staff/tracking/${trackerId1}/translations`,
    { tracking_event_id: evRows[0]!.id, source_hash: sha256(evRows[0]!.text_zh), text_en: "MUST NOT CHANGE HISTORY" }, "POST", 409);
  assert.equal(rejectedEdit.body.error.code, "TRACKING_ARCHIVED");

  const { rows: [dispAfterCorr] } = await pool.query(
    `SELECT tracking_norm, carrier_code, handover_evidence_media_ids, handed_over_at FROM outbound_carton_dispatches WHERE shipment_id = $1`,
    [shipmentId1],
  );
  assert.equal(dispAfterCorr.tracking_norm, "SF66CORR001");
  assert.equal(dispAfterCorr.carrier_code, "sf");
  assert.deepEqual(dispAfterCorr.handover_evidence_media_ids, [hoEvidence1]);

  // Direct /staff/tracking/:id/correct also checks carton conflicts and keeps outbound_carton_dispatches synchronized
  const directProposal = await whAdmin1.client.fetch(
    `/staff/tracking/${corrected.body.tracking_id}/correct`,
    {
      revision: corrected.body.revision,
      carrier_code: "zto",
      tracking_no: "ZTO66DIRSYNC1",
      reason: "Direct tracking correction also syncs dispatch carton row",
      evidence_ids: [labelFixPhoto],
    },
    "POST",
    200,
  );
  assert.equal(directProposal.body.review_state,"pending");
  assert.equal(await customerWaybill(),proposed.tracking_no);
  const directSync=await superAdmin.client.fetch(reviewPath(directProposal.body.correction_id,corrected.body.tracking_id),decision,"POST",200);
  assert.equal(directSync.body.review_state,"approved");
  assert.equal(await customerWaybill(),"ZTO66DIRSYNC1");
  assert.equal(new Date(dispAfterCorr.handed_over_at).getTime(),new Date(original.handed_over_at).getTime());
  const { rows: [dispAfterDirect] } = await pool.query(
    `SELECT tracking_norm, carrier_code, outbound_tracker_id FROM outbound_carton_dispatches WHERE shipment_id = $1`,
    [shipmentId1],
  );
  assert.equal(dispAfterDirect.tracking_norm, "ZTO66DIRSYNC1");
  assert.equal(dispAfterDirect.carrier_code, "zto");
  assert.equal(dispAfterDirect.outbound_tracker_id, directSync.body.tracking_id);
});

// ============================================================================
// T66-4 (SHP-03 / Z22 / C04): Rejected Shipment Return Re-Intake with
// Independent Return Waybill, Exact Original Item Restoration & Custody Clock Preservation
// ============================================================================
test("T66-4 (SHP-03 / Z22 / C04): Rejected parcel re-intake with independent return waybill, original item restoration & return_reintake storage clock", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 2, orderState: "report_ready", tag: "T4", startLiveStorageClocks: true });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [o1.itemIds],
    itemCodes: o1.itemCodes,
  });
  await payObligationsViaStripe(custA.client, packed.receivableIds);

  const hoEvidence = await createReadyMedia("dispatch", whAdmin1.userId);
  const outWb = "ZTO66OUTRET001";
  const ho = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, carrier_code: "zto", tracking_no: outWb, evidence_ids: [hoEvidence] },
    "POST",
    200,
  );
  const shipmentId = String(ho.body.shipment_id);
  const outTrackerId = String(ho.body.tracking_id);

  // Reject cross-warehouse return location_id (wh2 location on wh1 shipment)
  const retEvidence = await createReadyMedia("intake_open", whAdmin1.userId);
  await superAdmin.client.fetch(
    `/staff/shipments/${shipmentId}/return-received`,
    {
      revision: 1,
      item_ids: [o1.itemIds[0]!],
      evidence_ids: [retEvidence],
      location_id: locWh2Id,
      return_carrier_code: "zto",
      return_tracking_no: "ZTO66CROSSWH1",
      responsibility: "carrier",
      return_reason: "Cross-warehouse location must be blocked",
    },
    "POST",
    409,
  );

  // Reject reusing exact same outbound waybill as return waybill
  const sameWbRes = await whAdmin1.client.fetch(
    `/staff/shipments/${shipmentId}/return-received`,
    {
      revision: 1,
      item_ids: [o1.itemIds[0]!],
      evidence_ids: [retEvidence],
      location_id: locReturnId,
      return_carrier_code: "zto",
      return_tracking_no: outWb,
      responsibility: "platform",
      return_reason: "Address label misprinted at forwarder dock",
    },
    "POST",
    422,
  );
  assert.equal(sameWbRes.body.error.code, "RETURN_WAYBILL_MUST_BE_INDEPENDENT");

  // Receive partial return (item 0) with independent carrier_return waybill #1 under platform responsibility
  const retWb1 = "ZTO66RETINDEP01";
  const retRes1 = await whAdmin1.client.fetch(
    `/staff/shipments/${shipmentId}/return-received`,
    {
      revision: 1,
      item_ids: [o1.itemIds[0]!],
      evidence_ids: [retEvidence],
      location_id: locReturnId,
      return_carrier_code: "zto",
      return_tracking_no: retWb1,
      responsibility: "platform",
      return_reason: "Partial box 1 rejected due to outer tear; carrier returned to warehouse",
    },
    "POST",
    200,
  );
  assert.equal(retRes1.body.return_status, "partial");
  assert.equal(retRes1.body.return_tracking_no, retWb1);
  await whAdmin1.client.fetch(`/media/${retEvidence}/url`);
  await whAdmin2.client.fetch(`/media/${retEvidence}/url`,undefined,"GET",404);
  assert.equal(retRes1.body.reintake_clock_ids.length, 1);

  // Receive remaining item (item 1) with independent carrier_return waybill #2 (supersedes first return tracker cleanly without 23505)
  const retEvidence2 = await createReadyMedia("intake_open", whAdmin1.userId);
  const retWb2 = "ZTO66RETINDEP02";
  const retRes = await whAdmin1.client.fetch(
    `/staff/shipments/${shipmentId}/return-received`,
    {
      revision: retRes1.body.revision,
      item_ids: [o1.itemIds[1]!],
      evidence_ids: [retEvidence2],
      location_id: locReturnId,
      return_carrier_code: "zto",
      return_tracking_no: retWb2,
      responsibility: "platform",
      return_reason: "Second item from split return delivered to warehouse",
    },
    "POST",
    200,
  );
  assert.equal(retRes.body.return_status, "complete");
  assert.equal(retRes.body.return_tracking_no, retWb2);
  assert.equal(retRes.body.reintake_clock_ids.length, 1);

  // Verify independent trackers: outbound tracker remains open & un-overwritten, carrier_return generation 2 active & generation 1 superseded
  const { rows: trackers } = await pool.query(
    `SELECT id, direction, tracking_norm, parent_tracker_id, supersedes_id, closed_at, sync_state, generation FROM tracking_records WHERE shipment_id = $1 ORDER BY direction ASC, generation ASC`,
    [shipmentId],
  );
  assert.equal(trackers.length, 3);
  const outTr = trackers.find((t) => t.id === outTrackerId)!;
  const activeRetTr = trackers.find((t) => t.direction === "carrier_return" && t.closed_at === null)!;
  assert.equal(outTr.tracking_norm, outWb);
  assert.equal(outTr.closed_at, null);
  assert.equal(activeRetTr.tracking_norm, retWb2);
  assert.equal(activeRetTr.generation, 2);
  assert.equal(activeRetTr.parent_tracker_id, outTrackerId);

  // Verify exact original warehouse_item restored (zero duplicates!)
  const { rows: itemsAfterRet } = await pool.query(
    `SELECT id, code, custody_state, location_id FROM warehouse_items WHERE org_id = $1 AND code = $2`,
    [custA.orgId, o1.itemCodes[0]!],
  );
  assert.equal(itemsAfterRet.length, 1);
  assert.equal(itemsAfterRet[0]!.id, o1.itemIds[0]);
  assert.equal(itemsAfterRet[0]!.custody_state, "stored");
  assert.equal(itemsAfterRet[0]!.location_id, locReturnId);

  // Verify historical dispatched_stopped clock is untouched AND new return_reintake clock is paused_platform
  const { rows: clocks } = await pool.query(
    `SELECT id, clock_kind, status, paused_responsibility FROM storage_custody_clocks WHERE warehouse_item_id = $1 ORDER BY created_at ASC`,
    [o1.itemIds[0]!],
  );
  assert.equal(clocks.length, 2);
  assert.equal(clocks[0]!.clock_kind, "post_report_free");
  assert.equal(clocks[0]!.status, "dispatched_stopped");
  assert.equal(clocks[1]!.clock_kind, "return_reintake");
  assert.equal(clocks[1]!.status, "paused_platform");
  assert.equal(clocks[1]!.paused_responsibility, "platform");

  // Idempotent replay does not duplicate receipt or items and uses consistent received_item_ids + return_tracking_no keys
  const retryRet = await whAdmin1.client.fetch(
    `/staff/shipments/${shipmentId}/return-received`,
    {
      revision: retRes.body.revision,
      item_ids: o1.itemIds,
      evidence_ids: [retEvidence2],
      location_id: locReturnId,
      responsibility: "platform",
      return_reason: "Duplicate webhook/scan retry",
    },
    "POST",
    200,
  );
  assert.equal(retryRet.body.idempotent_replay, true);
  assert.equal(retryRet.body.received_item_ids.length, 2);
  assert.equal(retryRet.body.return_tracking_no, retWb2);
  assert.equal(
    (await pool.query(`SELECT 1 FROM outbound_shipment_return_receipts WHERE shipment_id = $1`, [shipmentId])).rowCount,
    2,
  );

  // Customer tracking view still shows primary outbound waybill AND /me/outbound-shipments exposes independent return_trackers
  const custTrack = await custA.client.fetch(`/shipments/${shipmentId}/tracking?locale=en`);
  assert.equal(custTrack.body.tracking_no, outWb);
  const custOut = await custA.client.fetch("/me/outbound-shipments");
  const custJob = custOut.body.items.find((x: { job: { id: string } }) => x.job.id === packed.jobId);
  assert(custJob);
  assert.equal(custJob.shipments[0].return_trackers.length, 1);
  assert.equal(custJob.shipments[0].return_trackers[0].tracking_no, retWb2);
});

// ============================================================================
// T66-5 (RBAC / SHP-04 / DB-55000): Role & Warehouse Scope Isolation,
// Pickup Channel Policy Enforcement & Post-Handover DB Immutability Triggers
// ============================================================================
test("T66-5 (RBAC / SHP-04 / DB-55000): Unauthorized role/warehouse blocks, disabled pickup guard & 55000 triggers on handover/logs/receipts", async () => {
  const o1 = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T5" });
  const packed = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[o1.itemIds[0]!]],
    itemCodes: o1.itemCodes,
  });
  await payObligationsViaStripe(custA.client, packed.receivableIds);

  const hoEvidence = await createReadyMedia("dispatch", whAdmin1.userId);
  const pickupEvidence = await createReadyMedia("dispatch", whAdmin1.userId);

  // 1. Unauthorized role (inspector, customer) and out-of-scope warehouse admin (whAdmin2) blocked with 403
  await inspectorStaff.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`, undefined, "GET", 403);
  await custA.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`, undefined, "GET", 403);
  await whAdmin2.client.fetch(`/staff/packing/jobs/${packed.jobId}/cainiao-sheet`, undefined, "GET", 403);
  await whAdmin2.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, carrier_code: "zto", tracking_no: "ZTO66SCOPE1", evidence_ids: [hoEvidence] },
    "POST",
    403,
  );
  await inspectorStaff.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, carrier_code: "zto", tracking_no: "ZTO66RBAC1", evidence_ids: [hoEvidence] },
    "POST",
    403,
  );

  // 2. SHP-04 pickup channel closed by default -> customer cannot consolidate customer_self_pickup until enabled, and pickup handover requires authorization code
  const oPick = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 1, orderState: "report_ready", tag: "T5P" });
  await custA.client.fetch(
    "/me/dispatch/consolidate",
    { item_ids: oPick.itemIds, exit_channel: "customer_self_pickup" },
    "POST",
    409,
  );
  await superAdmin.client.fetch(
    `/staff/warehouses/${wh1Id}/dispatch-channels`,
    { customer_self_pickup: true, reason: "Enable self-pickup for T66-5 verification" },
    "PUT",
    200,
  );
  const packedPickup = await consolidateAndPackCartons({
    customer: custA,
    itemGroups: [[oPick.itemIds[0]!]],
    itemCodes: oPick.itemCodes,
    exitChannel: "customer_self_pickup",
  });
  await payObligationsViaStripe(custA.client, packedPickup.receivableIds);
  const missingAuthPickup = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packedPickup.jobId}/cartons/${packedPickup.cartons[0]!.id}/handover`,
    {
      scanned_carton_code: packedPickup.cartons[0]!.internal_label_code,
      carrier_code: "zto",
      tracking_no: "ZTO66PICKUP1",
      evidence_ids: [pickupEvidence],
    },
    "POST",
    422,
  );
  assert.equal(missingAuthPickup.body.error.code, "PICKUP_AUTHORIZATION_REQUIRED");

  const route="/staff/packing/jobs/"+packedPickup.jobId+"/cartons/"+packedPickup.cartons[0]!.id+"/handover";
  const channelRoute="/staff/warehouses/"+wh1Id+"/dispatch-channels";
  const pickupBase="/me/dispatch/jobs/"+packedPickup.jobId;
  assert.equal(packedPickup.quoteRes.quote.carrier_freight_usd_cents,0);
  assert.equal(packedPickup.quoteRes.quote.prepaid_seller_label,false);
  assert.ok(packedPickup.quoteRes.quote.packing_handling_usd_cents>0);
  const previouslyAccepted=await whAdmin1.client.fetch(route,{
    scanned_carton_code:packedPickup.cartons[0]!.internal_label_code,carrier_code:"zto",tracking_no:"ZTO66PICKUP1",
    evidence_ids:[pickupEvidence],pickup_authorization_code:"AUTH-W66-999",pickup_person_name:"Li Picked Up",
  },"POST",422);
  assert.equal(previouslyAccepted.body.error.code,"PICKUP_AUTHORIZATION_REQUIRED");

  // An already accepted request survives shutdown; a new one must not.
  const cancelItem=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"T5C"});
  const cancelBody={item_ids:cancelItem.itemIds,exit_channel:"customer_self_pickup",pickup_appointment:appointment("customer_self_pickup")};
  const cancelPlan=await custA.client.fetch("/me/dispatch/consolidate",cancelBody,"POST",201);
  const batchId=cancelPlan.body.dispatch_batch_id;
  assert.equal((await custA.client.fetch("/dispatch-batches/"+batchId)).body.pickup_channel,"customer_self_pickup");
  const beforeQuote=(await pool.query("SELECT state,revision FROM dispatch_batches WHERE id=$1",[batchId])).rows[0];
  const parcels=[{item_ids:cancelItem.itemIds,weight_g:800}];
  const rate=(await pool.query("SELECT id FROM shipping_rate_versions WHERE effective_at<=now() ORDER BY version DESC LIMIT 1")).rows[0];
  const legacyQuote=await superAdmin.client.fetch("/staff/dispatch-batches/"+batchId+"/manual-quote",
    {revision:beforeQuote.revision,rate_version_id:rate.id,parcels},"POST",409);
  const engineQuote=await superAdmin.client.fetch("/staff/freight/batches/"+batchId+"/quote",
    {revision:beforeQuote.revision,province_id:szRegion.province_region_id,parcels},"POST",409);
  assert.equal(legacyQuote.body.error.code,"PICKUP_AUTHORIZATION_REQUIRED");
  assert.equal(engineQuote.body.error.code,"PICKUP_AUTHORIZATION_REQUIRED");
  assert.equal((await pool.query("SELECT id FROM dispatch_quote_versions WHERE batch_id=$1",[batchId])).rowCount,0);
  assert.deepEqual((await pool.query("SELECT state,revision FROM dispatch_batches WHERE id=$1",[batchId])).rows[0],beforeQuote);
  await superAdmin.client.fetch(channelRoute,{customer_self_pickup:false,reason:"Close self-pickup after acceptance"},"PUT",200);
  const progress=(await custA.client.fetch("/me/outbound-shipments")).body.items;
  const toCancel=progress.find((r:any)=>r.job.id===cancelPlan.body.job.id);
  assert.equal(toCancel.pickup.appointment_id,cancelPlan.body.appointment_id);
  assert.equal(toCancel.pickup.contact_ciphertext,undefined);
  await custA.client.fetch("/dispatch-batches/"+cancelPlan.body.dispatch_batch_id+"/amend",{
    revision:toCancel.pickup.batch_revision,remove_item_ids:cancelItem.itemIds,reason:"Cancel after closure"});
  const refused=await custA.client.fetch("/me/dispatch/consolidate",cancelBody,"POST",409);
  assert.equal(refused.body.error.code,"DISPATCH_CHANNEL_DISABLED");

  const first=await issuePickup(packedPickup);
  const other=await createCustomer("otherw66");
  await other.client.fetch(first.path,undefined,"GET",404);
  const revoked=await custA.client.fetch(pickupBase+"/pickup",{action:"revoke",appointment_id:packedPickup.appointmentId,
    carton_id:packedPickup.cartons[0]!.id,previous_pass_id:first.passId});
  await custA.client.fetch(first.path,undefined,"GET",409);
  const pass=await issuePickup(packedPickup,revoked.body.pass_id);
  const scan=pickupScan(packedPickup,pass.code,pickupEvidence,oPick.itemCodes);
  await whAdmin2.client.fetch(route,scan,"POST",403);
  for(const patch of [{pickup_authorization_code:first.code},{pickup_authorization_code:"AUTH-W66-999"},
      {pickup_person_name:"Other person"},{pickup_phone_last4:"0000"},{signature_confirmed:false},
      {identity_checked:false},{counted_items:2},{scanned_item_codes:[]},{carrier_code:"zto",tracking_no:"ZTO66PICKUP1"},
      {actual_shipping_cost_cny_cents:100}]) {
    const result=await whAdmin1.client.fetch(route,{...scan,...patch},"POST",422);
    assert.equal(result.body.error.code,"PICKUP_AUTHORIZATION_REQUIRED");
  }
  assert.equal((await pool.query("SELECT 1 FROM shipments WHERE batch_id=$1",[packedPickup.dispatchBatchId])).rowCount,0);

  const stale=await whAdmin1.client.fetch(route,scan,"POST",422);
  assert.equal(stale.body.error.code,"EVIDENCE_INVALID");
  assert.equal((await pool.query("SELECT shipment_id FROM media_assets WHERE id=$1",[pickupEvidence])).rows[0].shipment_id,null);
  assert.equal((await custA.client.fetch(pass.path)).body.code,pass.code);
  // Physical warehouse must still match; a commercial job alone is insufficient.
  await pool.query("UPDATE warehouse_items SET location_id=$1 WHERE id=$2",[locWh2Id,oPick.itemIds[0]]);
  try {
    const moved=await whAdmin1.client.fetch(route,scan,"POST",409);
    assert.equal(moved.body.error.code,"OUTBOUND_RELEASE_BLOCKED");
    const kept=(await pool.query("SELECT custody_state,location_id FROM warehouse_items WHERE id=$1",[oPick.itemIds[0]])).rows[0];
    assert.deepEqual(kept,{custody_state:"stored",location_id:locWh2Id});
  } finally {
    await pool.query("UPDATE warehouse_items SET location_id=$1 WHERE id=$2",[locA1Id,oPick.itemIds[0]]);
  }
  const signed=await signatureUpload(packedPickup,scan);
  scan.evidence_ids=[signed.mediaId];
  const receiptUrl="/media/"+signed.mediaId+"/url";
  for(const viewer of [whAdmin1,whAdmin2,custA,other])await viewer.client.fetch(receiptUrl,undefined,"GET",404);
  const key=randomUUID(),okPickup=await whAdmin1.client.fetch(route,scan,"POST",200,key);
  assert.equal(okPickup.body.batch_state,"completed");
  assert.equal(okPickup.body.tracking_id,null);
  assert.equal(okPickup.body.carrier_code,null);
  assert.equal(okPickup.body.tracking_no,null);
  await whAdmin1.client.fetch(receiptUrl);
  await custA.client.fetch(receiptUrl);
  await other.client.fetch(receiptUrl,undefined,"GET",404);
  await whAdmin2.client.fetch(receiptUrl,undefined,"GET",404);
  assert.equal((await whAdmin1.client.fetch(route,scan,"POST",200,key)).body.shipment_id,okPickup.body.shipment_id);
  await assertCustomerPickupReceipt(custA.client,okPickup.body.shipment_id,oPick.orderId,"customer_self_pickup",other.client);
  await whAdmin1.client.fetch(route,scan,"POST",409);
  await custA.client.fetch(pass.path,undefined,"GET",404);
  const facts=(await pool.query(`SELECT s.tracking_norm,s.carrier_code,h.identity_checked,h.signature_confirmed,
      h.counted_items,h.evidence_ids,d.outbound_tracker_id,d.cost_ledger_entry_id,d.waybill_registered_at
    FROM shipments s JOIN outbound_pickup_handoffs h ON h.shipment_id=s.id
      JOIN outbound_carton_dispatches d ON d.shipment_id=s.id AND d.pickup_pass_id=h.pass_id
    WHERE h.pass_id=$1`,[pass.passId])).rows;
  assert.deepEqual(facts,[{tracking_norm:null,carrier_code:null,identity_checked:true,signature_confirmed:true,
    counted_items:1,evidence_ids:[signed.mediaId],outbound_tracker_id:null,cost_ledger_entry_id:null,waybill_registered_at:null}]);
  assert.equal((await pool.query("SELECT 1 FROM tracking_records WHERE shipment_id=$1",[okPickup.body.shipment_id])).rowCount,0);
  const traces=(await pool.query(`SELECT after FROM audit_events WHERE entity_id=ANY($1::uuid[])`,
    [[packedPickup.jobId,okPickup.body.shipment_id]])).rows;
  assert.ok(!JSON.stringify(traces).includes(pass.code) && !JSON.stringify(traces).includes(scan.pickup_person_name));
  await assert.rejects(()=>pool.query("DELETE FROM outbound_pickup_handoffs WHERE pass_id=$1",[pass.passId]),
    (e:{code?:string})=>e.code==="55000");

  // 3. Handover normal carton + receive return -> verify DB 55000 triggers block tampering & deletes
  const ho = await whAdmin1.client.fetch(
    `/staff/packing/jobs/${packed.jobId}/cartons/${packed.cartons[0]!.id}/handover`,
    { scanned_carton_code: packed.cartons[0]!.internal_label_code, carrier_code: "zto", tracking_no: "ZTO66TRIG001", evidence_ids: [hoEvidence] },
    "POST",
    200,
  );
  const retEvidence = await createReadyMedia("intake_open", whAdmin1.userId);
  await whAdmin1.client.fetch(
    `/staff/shipments/${ho.body.shipment_id}/return-received`,
    {
      revision: 1,
      item_ids: o1.itemIds,
      evidence_ids: [retEvidence],
      location_id: locReturnId,
      return_carrier_code: "zto",
      return_tracking_no: "ZTO66TRIGRET1",
      responsibility: "customer",
      return_reason: "Trigger verification",
    },
    "POST",
    200,
  );

  await assert.rejects(
    () =>
      pool.query(`DELETE FROM outbound_carton_dispatches WHERE carton_id = $1`, [packed.cartons[0]!.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () =>
      pool.query(`UPDATE outbound_carton_dispatches SET dispatch_state = 'awaiting_handover' WHERE carton_id = $1`, [
        packed.cartons[0]!.id,
      ]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE outbound_handover_scan_logs SET result_code = 'TAMPERED' WHERE job_id = $1`, [packed.jobId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM outbound_shipment_return_receipts WHERE shipment_id = $1`, [ho.body.shipment_id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("SHP-04: three independent methods, renewal, expiry, quote-bound cartons and carrier evidence",async()=>{
  const channels="/staff/warehouses/"+wh1Id+"/dispatch-channels";
  await superAdmin.client.fetch(channels,{forwarder_pickup:true,customer_courier_pickup:true,
    reason:"Verify authorized appointment channels in isolation"},"PUT");
  const current=(await superAdmin.client.fetch(channels)).body;
  assert.equal(current.customer_self_pickup,false);
  const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:2,orderState:"report_ready",tag:"PKF"});
  await custA.client.fetch("/me/dispatch/consolidate",{item_ids:order.itemIds,exit_channel:"forwarder_pickup"},"POST",422);
  const p=await consolidateAndPackCartons({customer:custA,itemGroups:order.itemIds.map(id=>[id]),
    itemCodes:order.itemCodes,exitChannel:"forwarder_pickup"});
  const carton=p.cartons[0]!;
  const route="/staff/packing/jobs/"+p.jobId+"/cartons/"+carton.id;
  const first=await issuePickup(p);
  const evidence=await createReadyMedia("dispatch",whAdmin1.userId);
  const body={...pickupScan(p,first.code,evidence,[order.itemCodes[0]!]),pickup_forwarder_name:"Test consolidator"};
  const pending=await whAdmin1.client.fetch(route+"/handover",body,"POST",409);
  assert.equal(pending.body.error.code,"OUTBOUND_RELEASE_BLOCKED");
  await whAdmin1.client.fetch(route+"/waybill",{carrier_code:"zto",tracking_no:"ZTO66WRONG"},"POST",409);
  await whAdmin1.client.fetch(route+"/actual-cost",{actual_shipping_cost_cny_cents:100,voucher_note:"Not payable",external_ref:"W66WRONG"},"POST",409);
  await payObligationsViaStripe(custA.client,p.receivableIds);
  const renew=async(ms:number)=>{
    const next=await custA.client.fetch("/me/dispatch/jobs/"+p.jobId+"/pickup",{
      action:"renew",appointment_id:p.appointmentId,pickup_appointment:appointment("forwarder_pickup",ms)});
    p.appointmentId=next.body.appointment_id;
  };
  await renew(1800);
  await custA.client.fetch(first.path,undefined,"GET",409);
  const short=await issuePickup(p,first.passId);
  await new Promise(resolve=>setTimeout(resolve,1850));
  await custA.client.fetch(short.path,undefined,"GET",409);
  await whAdmin1.client.fetch(route+"/handover",{...body,pickup_authorization_code:short.code},"POST",422);
  await renew(3_600_000);
  const a=await issuePickup(p,short.passId),b=await issuePickup(p,null,1);
  await whAdmin1.client.fetch(route+"/handover",{...body,pickup_authorization_code:b.code},"POST",422);
  const firstScan={...body,pickup_authorization_code:a.code};
  const firstProof=await signatureUpload(p,firstScan);
  firstScan.evidence_ids=[firstProof.mediaId];
  const firstOut=await whAdmin1.client.fetch(route+"/handover",firstScan);
  assert.equal(firstOut.body.remaining_unreleased_count,1);
  assert.equal(firstOut.body.tracking_id,null);
  await assertCustomerPickupReceipt(custA.client,firstOut.body.shipment_id,order.orderId,"forwarder_pickup");
  await custA.client.fetch(a.path,undefined,"GET",409);
  const secondScan={...pickupScan(p,b.code,firstProof.mediaId,[order.itemCodes[1]!],1),pickup_forwarder_name:"Test consolidator"};
  const pda="/staff/mobile/inventory/handover";
  const secondPda={job_id:p.jobId,carton_id:p.cartons[1]!.id,warehouse_id:wh1Id,payload:secondScan};
  await whAdmin1.client.fetch(pda,secondPda,"POST",422);
  const repeatedImage=await signatureUpload(p,secondScan,1,firstProof.bytes);
  secondScan.evidence_ids=[repeatedImage.mediaId];
  await whAdmin1.client.fetch(pda,secondPda,"POST",422);
  const secondProof=await signatureUpload(p,secondScan,1);
  secondScan.evidence_ids=[secondProof.mediaId];
  const secondOut=await whAdmin1.client.fetch(pda,secondPda);
  assert.equal(secondOut.body.pc_handoff_url,"/wh/dispatch");
  assert.equal(secondOut.body.batch_state,"completed");

  const courier=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"PKZ"});
  const zero=(await whAdmin1.client.fetch("/staff/packing/carton-templates",{
    warehouse_id:wh1Id,code:"CTN-W66-Z",name_zh:"客户提供包材",name_en:"Customer provided",length_cm:40,width_cm:30,
    height_cm:25,tare_weight_g:400,material_cost_cny_cents:0,material_sell_cny_cents:0,handling_sell_cny_cents:0,
  },"POST",201)).body;
  const q=await consolidateAndPackCartons({customer:custA,itemGroups:[courier.itemIds],itemCodes:courier.itemCodes,
    exitChannel:"customer_courier_pickup",freeCarton:zero.id});
  assert.deepEqual(q.receivableIds,[]);
  assert.equal(q.quoteRes.quote.amount_cents,0);
  const initial=await issuePickup(q);
  const out="/staff/packing/jobs/"+q.jobId+"/cartons/"+q.cartons[0]!.id+"/handover";
  const pickup=pickupScan(q,initial.code,await createReadyMedia("dispatch",whAdmin1.userId),courier.itemCodes);
  await superAdmin.client.fetch(channels,{forwarder_pickup:false,customer_courier_pickup:false,reason:"Close pickup after acceptance"},"PUT");
  await whAdmin1.client.fetch(out,pickup,"POST",422);
  await whAdmin1.client.fetch(out,{...pickup,carrier_code:"sf",tracking_no:"SF66PKZ001"},"POST",422);
  const actual={...pickup,carrier_code:"zto",tracking_no:"ZTO66PKZ001"};
  actual.evidence_ids=[(await signatureUpload(q,actual)).mediaId];
  const delivered=await whAdmin1.client.fetch(out,actual);
  assert.ok(delivered.body.tracking_id);
  assert.equal(delivered.body.tracking_no,"ZTO66PKZ001");
  await assertCustomerPickupReceipt(custA.client,delivered.body.shipment_id,courier.orderId,"customer_courier_pickup");
});

test("SHP-04: concurrent channel changes, cancellation after zero-price authorization or partial paid collection",async()=>{
  const changes="/staff/warehouses/"+wh1Id+"/dispatch-channels";
  await Promise.all([
    superAdmin.client.fetch(changes,{customer_self_pickup:true,reason:"Open isolated test counter"},"PUT"),
    whAdmin1.client.fetch(changes,{forwarder_pickup:true,reason:"Allow isolated test pickup"},"PUT"),
  ]);
  const established=(await whAdmin1.client.fetch(changes)).body;
  assert.equal(established.customer_self_pickup,true);
  assert.equal(established.forwarder_pickup,true);
  await Promise.all([
    superAdmin.client.fetch(changes,{forwarder_pickup:false,reason:"Close isolated test forwarder"},"PUT"),
    whAdmin1.client.fetch(changes,{customer_courier_pickup:true,reason:"Add independent courier pickup"},"PUT"),
  ]);
  const combined=(await whAdmin1.client.fetch(changes)).body;
  assert.equal(combined.forwarder_pickup,false);
  assert.equal(combined.customer_courier_pickup,true);
  await whAdmin1.client.fetch(changes,{forwarder_pickup:true,reason:"Reject stale switch state",
    expected_updated_at:established.updated_at},"PUT",409);

  const fixture=async(tag:string,n:number,freeCarton?:string)=>{
    const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:n,tag,orderState:"report_ready"});
    const packed=await consolidateAndPackCartons({customer:custA,itemGroups:order.itemIds.map(id=>[id]),itemCodes:order.itemCodes,
      exitChannel:"customer_self_pickup",freeCarton});
    const cancel="/dispatch-batches/"+packed.dispatchBatchId+"/amend";
    return {order,packed,cancel};
  };
  const zero=(await whAdmin1.client.fetch("/staff/packing/carton-templates",{
    warehouse_id:wh1Id,code:"CTN-W66-ZC",name_zh:"免费自带包装",name_en:"Own box",length_cm:40,width_cm:30,
    height_cm:25,tare_weight_g:400,material_cost_cny_cents:0,material_sell_cny_cents:0,handling_sell_cny_cents:0,
  },"POST",201)).body;
  const free=await fixture("PK0",1,zero.id);
  assert.equal(free.packed.quoteRes.quote.amount_cents,0);
  const pass=await issuePickup(free.packed);
  const held=await fixture("PKH",1);
  const statement=(await custA.client.fetch("/me/billing/statements",{obligation_ids:held.packed.receivableIds},"POST",201)).body.statement;
  await custA.client.fetch("/me/billing/statements/"+statement.id+"/checkout",{provider:"stripe"});
  const other=await fixture("PKR",1);
  const otherIntent=await payObligationsViaStripe(custA.client,other.packed.receivableIds);
  const paid=await fixture("PKP",2);
  const intent=await payObligationsViaStripe(custA.client,paid.packed.receivableIds);
  const a=await issuePickup(paid.packed),b=await issuePickup(paid.packed,null,1);
  const scan=pickupScan(paid.packed,a.code,"",[paid.order.itemCodes[0]!]);
  scan.evidence_ids=[(await signatureUpload(paid.packed,scan)).mediaId];
  const shipped=await whAdmin1.client.fetch("/staff/packing/jobs/"+paid.packed.jobId+"/cartons/"+paid.packed.cartons[0]!.id+"/handover",scan);
  const closed=await superAdmin.client.fetch(changes,{customer_self_pickup:false,customer_courier_pickup:false,
    reason:"Stop new requests; keep existing bookings usable"},"PUT");
  assert.equal(closed.body.customer_self_pickup,false);
  const rows=(await custA.client.fetch("/me/outbound-shipments?tab=pickup&page=1")).body.items;
  const where=(packed:Packed)=>rows.find((i:any)=>i.job.id===packed.jobId).pickup;
  const cancellation=(packed:Packed)=>({remove_item_ids:where(packed).item_ids,revision:where(packed).batch_revision,
    reason:"Cancel remaining uncollected items after shutdown"});
  assert.equal(where(free.packed).batch_state,"paid");
  const zeroResult=await custA.client.fetch(free.cancel,cancellation(free.packed));
  assert.equal(zeroResult.body.state,"cancelled");assert.equal(zeroResult.body.refund_ticket_no,null);
  await custA.client.fetch(pass.path,undefined,"GET",404);
  const refused=await custA.client.fetch(held.cancel,cancellation(held.packed),"POST",409);
  assert.equal(refused.body.error.code,"DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID");
  assert.equal((await pool.query("SELECT 1 FROM dispatch_batch_items WHERE batch_id=$1 AND released_at IS NULL",
    [held.packed.dispatchBatchId])).rowCount,1);
  assert.deepEqual(where(paid.packed).item_ids,[paid.order.itemIds[1]]);
  const unsafe=await custA.client.fetch(paid.cancel,{...cancellation(paid.packed),remove_item_ids:paid.order.itemIds},"POST",409);
  assert.equal(unsafe.body.error.code,"SHIPMENT_ALREADY_HANDED_OVER");
  const key=randomUUID();
  const cancel=()=>custA.client.fetch(paid.cancel,cancellation(paid.packed),"POST",200,key);
  const result=await cancel(),replay=await cancel();
  assert.deepEqual(replay.body,result.body);
  assert.equal(result.body.state,"completed");
  const tickets=(await pool.query(`SELECT public_no,details FROM tickets WHERE org_id=$1 AND category='payment_refund'
    AND details->>'job_id'=$2`,[custA.orgId,paid.packed.jobId])).rows;
  assert.equal(tickets.length,1);assert.equal(result.body.refund_ticket_no,tickets[0].public_no);
  assert.equal(tickets[0].details.allocations[0].payment_intent_id,intent);
  assert.deepEqual(tickets[0].details.handed_shipment_ids,[shipped.body.shipment_id]);
  assert.equal((await pool.query("SELECT FROM billing_refunds WHERE payment_intent_id=$1",[intent])).rowCount,0);
  assert.equal((await pool.query("SELECT FROM outbound_pickup_handoffs WHERE pass_id=$1",[a.passId])).rowCount,1);
  await custA.client.fetch(b.path,undefined,"GET",404);
  const custody=(await pool.query("SELECT id,custody_state FROM warehouse_items WHERE id=ANY($1::uuid[])",[paid.order.itemIds])).rows;
  assert.equal(custody.find(i=>i.id===paid.order.itemIds[0])?.custody_state,"outbound");
  assert.equal(custody.find(i=>i.id===paid.order.itemIds[1])?.custody_state,"stored");
  const {assertPickupFinanceReview}=await import("./_helpers/pickup-finance-review");
  const outside=await createStaff(["support"],"w66-other-case-warehouse",[wh2Id]);
  await assertPickupFinanceReview({ticketNo:result.body.refund_ticket_no,intent,otherIntent,
    support:supportStaff.client,supervisor:superAdmin.client,customer:custA.client,outside:outside.client});
  const full=await custA.client.fetch(other.cancel,cancellation(other.packed));
  assert.equal(full.body.state,"cancelled");
  await assertPickupFinanceReview({ticketNo:full.body.refund_ticket_no,intent:otherIntent,otherIntent:intent,
    support:supportStaff.client,supervisor:superAdmin.client,customer:custA.client,handed:0});
});

test("SHP-04: scoped handover grant, not a preset upload role, controls a fresh pickup receipt after repack",async()=>{
  const peer=await createStaff(["super_admin"],"w66-sign-off",[wh1Id,wh2Id]);
  const rbac="/staff/admin/rbac";
  const draft=(await superAdmin.client.fetch(rbac+"/roles",{
    role_code:"pickup_operator_w66",display_name_zh:"指定仓取件交接",display_name_en:"Scoped Pickup Handover",
    permissions:["logistics.handover"],
  },"POST",201)).body;
  await peer.client.fetch(rbac+"/roles/"+draft.id+"/publish",{reason:"Review scoped handover only"});
  const operator=await createStaff(["support"],"w66-collector",[wh1Id]);
  const elsewhere=await createStaff(["support"],"w66-elsewhere",[wh2Id]);
  const grant=async(person:typeof operator,warehouse:string)=>{
    await superAdmin.client.fetch(rbac+"/assignments",{user_id:person.userId,role_id:draft.id,warehouse_scope:[warehouse]});
    const client=new Client();
    await client.loginEmail(person.email);
    const access=(await client.fetch("/staff/me/effective-permissions")).body;
    assert.deepEqual(access.preset_roles,["support"]);
    assert.ok(access.permissions.includes("logistics.handover"));
    assert.deepEqual(access.allowed_warehouse_ids,[warehouse]);
    return client;
  };
  const local=await grant(operator,wh1Id),remote=await grant(elsewhere,wh2Id);
  const channels="/staff/warehouses/"+wh1Id+"/dispatch-channels";
  await superAdmin.client.fetch(channels,{customer_self_pickup:true,reason:"Authorize synthetic pickup only"},"PUT");
  const order=await createOrderWithItems({orgId:custA.orgId,userId:custA.userId,count:1,orderState:"report_ready",tag:"PRA"});
  await pool.query("UPDATE warehouse_items SET location_id=$1 WHERE id=$2",[locWh2Id,order.itemIds[0]]);
  try {
    const blocked=await custA.client.fetch("/me/dispatch/consolidate",{
      item_ids:order.itemIds,exit_channel:"customer_self_pickup",pickup_appointment:appointment("customer_self_pickup"),
    },"POST",422);
    assert.equal(blocked.body.error.code,"INVALID_REQUEST");
    assert.equal((await pool.query("SELECT FROM dispatch_batch_items WHERE item_id=$1",[order.itemIds[0]])).rowCount,0);
  } finally {
    await pool.query("UPDATE warehouse_items SET location_id=$1 WHERE id=$2",[locA1Id,order.itemIds[0]]);
  }
  const p=await consolidateAndPackCartons({customer:custA,itemGroups:[order.itemIds],itemCodes:order.itemCodes,
    exitChannel:"customer_self_pickup"});
  await superAdmin.client.fetch(channels,{customer_self_pickup:false,reason:"Honor accepted booking only"},"PUT");
  const old=await issuePickup(p),job="/staff/packing/jobs/"+p.jobId;
  await whAdmin1.client.fetch(job+"/reopen-repack",{reason:"Pickup has no domestic destination",
    new_address_book_id:forwarderBookId},"POST",409);
  assert.equal((await custA.client.fetch(old.path)).body.code,old.code);
  const repack=await whAdmin1.client.fetch(job+"/reopen-repack",{reason:"Use a smaller carton for collection"});
  assert.equal(repack.body.job.status,"repack_required");
  assert.equal(repack.body.cartons[0].status,"voided");
  await custA.client.fetch(old.path,undefined,"GET",409);
  const next=(await whAdmin1.client.fetch(job+"/cartons",{
    carton_template_id:cartonTemplateId,item_ids:order.itemIds,actual_weight_g:1050,weigh_source:"electronic_scale",
  },"POST",201)).body.carton;
  const sealed=(await whAdmin1.client.fetch(job+"/cartons/"+next.id+"/seal",{})).body.carton;
  const quote=(await whAdmin1.client.fetch(job+"/formal-quote",{template_id:freightTemplateId},"POST",201)).body;
  await payObligationsViaStripe(custA.client,quote.receivables.map((r:{id:string})=>r.id));
  assert.notEqual(sealed.id,p.cartons[0]!.id);
  const current={...p,cartons:[sealed]};
  const pass=await issuePickup(current);
  await custA.client.fetch(old.path,undefined,"GET",409);
  const scan=pickupScan(current,pass.code,"",order.itemCodes);
  const {evidence_ids:ignored,...verification}=scan;
  const route=job+"/cartons/"+sealed.id;
  const media={kind:"dispatch",mime:"image/png",size_bytes:20,sha256:sha256("synthetic denied upload")};
  const upload=route+"/pickup-evidence";
  const handed=route+"/handover";
  // The public upload endpoint must not acquire dispatch privileges.
  await local.fetch("/media/upload-url",media,"POST",403);
  await remote.fetch(upload,{media,verification},"POST",403);
  assert.equal((await pool.query("SELECT FROM outbound_pickup_uploads WHERE pass_id=$1",[pass.passId])).rowCount,0);
  const first=await signatureUpload(current,scan,0,undefined,local);
  scan.evidence_ids=[first.mediaId];
  await superAdmin.client.fetch(rbac+"/assignments",{user_id:operator.userId,role_id:draft.id},"DELETE");
  await local.fetch(upload,{media,verification},"POST",401);
  const removed=new Client();
  await removed.loginEmail(operator.email);
  await removed.fetch(upload,{media,verification},"POST",403);
  await removed.fetch(handed,scan,"POST",403);
  const renewed=await grant(operator,wh1Id);
  await renewed.fetch(handed,scan,"POST",403);
  assert.equal((await pool.query("SELECT FROM outbound_pickup_handoffs WHERE pass_id=$1",[pass.passId])).rowCount,0);
  assert.equal((await custA.client.fetch(pass.path)).body.code,pass.code);
  const signed=await signatureUpload(current,scan,0,undefined,renewed);
  scan.evidence_ids=[signed.mediaId];
  const completed=await renewed.fetch(handed,scan);
  assert.equal(completed.body.batch_state,"completed");
  const proof=await pool.query(`SELECT h.handed_by,x.issued_by,s.media_id FROM outbound_pickup_handoffs h
    JOIN outbound_pickup_signatures s ON s.pass_id=h.pass_id
    JOIN outbound_pickup_uploads x ON x.media_id=s.media_id AND x.pass_id=h.pass_id WHERE h.pass_id=$1`,[pass.passId]);
  assert.deepEqual(proof.rows,[{handed_by:operator.userId,issued_by:operator.userId,media_id:signed.mediaId}]);
});

async function shipReturnFixture(tag: string, count = 1, storageSnapshot?: Record<string, unknown>, categorySlug?: string) {
  const order = await createOrderWithItems({
    orgId: custA.orgId, userId: custA.userId, count, orderState: "report_ready",
    tag, startLiveStorageClocks: true, storageSnapshot, categorySlug,
  });
  const packed = await consolidateAndPackCartons({ customer: custA, itemGroups: [order.itemIds], itemCodes: order.itemCodes });
  const intentId = await payObligationsViaStripe(custA.client, packed.receivableIds);
  const carton = packed.cartons[0]!;
  const ho = await whAdmin1.client.fetch(`/staff/packing/jobs/${packed.jobId}/cartons/${carton.id}/handover`, {
    scanned_carton_code: carton.internal_label_code, carrier_code: "zto", tracking_no: `ZTO66OUT${tag}`,
    evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)],
  });
  const shipmentId = String(ho.body.shipment_id);
  const path = `/staff/shipments/${shipmentId}/return-received`;
  const shipment = (await pool.query("SELECT shipped_at, revision FROM shipments WHERE id = $1", [shipmentId])).rows[0];
  const payload = {
    revision: shipment.revision, item_ids: order.itemIds, location_id: locReturnId,
    return_reason: "Return label and dock receipt confirmed", evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)],
  };
  return { ...order, path, shipmentId, jobId: packed.jobId, payload, shippedAt: shipment.shipped_at as Date,
    intentId, obligationId: packed.receivableIds[0]! };
}

test("T66-6 QC-AUD-024: reject impossible receipt instants atomically, allow zoned backfill, preserve the correct partial receipt on replay", async () => {
  const f = await shipReturnFixture("TS06", 2);
  const first = { ...f.payload, item_ids: [f.itemIds[0]], return_carrier_code: "zto", return_tracking_no: "ZTO66RETTS06" };
  const invalid = [new Date(f.shippedAt.getTime() - 1000).toISOString(), new Date(Date.now() + 86_400_000).toISOString()];
  for (const received_at of invalid) {
    const res = await whAdmin1.client.fetch(f.path, { ...first, received_at }, "POST", 422);
    assert.equal(res.body.error.code, "RETURN_RECEIPT_TIME_INVALID");
    const legacy = await whAdmin1.client.fetch(f.path.replace("return-received", "receive-return"), {
      ...f.payload, received_at, return_reason: undefined,
    }, "POST", 422);
    assert.equal(legacy.body.error.code, "RETURN_RECEIPT_TIME_INVALID");
  }
  await whAdmin2.client.fetch(f.path, first, "POST", 403);
  await inspectorStaff.client.fetch(f.path, first, "POST", 403);
  await whAdmin1.client.fetch(f.path, { ...first, return_reason: " " }, "POST", 422);
  const before = (await pool.query(
    `SELECT s.revision, s.state, s.returned_at, m.shipment_id,
       (SELECT count(*)::int FROM shipment_return_items WHERE shipment_id = s.id) AS item_count,
       (SELECT count(*)::int FROM tracking_records WHERE shipment_id = s.id AND direction = 'carrier_return') AS trackers,
       (SELECT count(*)::int FROM outbound_shipment_return_receipts WHERE shipment_id = s.id) AS receipts,
       (SELECT count(*)::int FROM audit_events WHERE action = 'receive_return' AND entity_id = s.id) AS audits
     FROM shipments s JOIN media_assets m ON m.id = $2 WHERE s.id = $1`, [f.shipmentId, first.evidence_ids[0]])).rows[0];
  assert.deepEqual(before, { revision: 1, state: "shipped", returned_at: null, shipment_id: null, item_count: 0, trackers: 0, receipts: 0, audits: 0 });
  const late = new Date(Date.now());
  const asOffset = (date: Date) => new Date(date.getTime() + 8 * 3600_000).toISOString().replace("Z", "+08:00");
  const input = { ...first, received_at: asOffset(late), responsibility: "carrier" };
  const received = (await whAdmin1.client.fetch(f.path, input)).body;
  assert.equal(received.return_status, "partial");
  const rows = (await whAdmin1.client.fetch("/staff/packing/jobs")).body.items;
  const queue = rows.find((j: { id: string }) => j.id === f.jobId);
  assert.deepEqual([queue.item_count, queue.handed_count, queue.returned_count], [0, 2, 1]);
  const foreign = (await whAdmin2.client.fetch("/staff/packing/jobs")).body.items;
  assert.equal(foreign.some((j: { id: string }) => j.id === f.jobId), false);
  const second = (await whAdmin1.client.fetch(f.path, {
    ...first, revision: received.revision, received_at: asOffset(f.shippedAt), item_ids: [f.itemIds[1]],
    evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)], responsibility: "seller",
  })).body;
  assert.equal(second.return_status, "complete");
  assert.equal(received.return_tracker_id, second.return_tracker_id);
  const replay = (await whAdmin1.client.fetch(f.path, input)).body;
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.receipt_id, received.receipt_id);
  assert.deepEqual(replay.reintake_clock_ids, received.reintake_clock_ids);
  const evidence = (await pool.query(
    `SELECT s.returned_at, r.received_at, a.after->>'reason' AS reason, a.after->>'time_source' AS source, a.actor_id
     FROM shipments s JOIN outbound_shipment_return_receipts r ON r.shipment_id = s.id
     JOIN audit_events a ON a.entity_id = s.id AND a.action = 'receive_return' AND a.after->>'receipt_id' = r.id::text
     WHERE r.id = $1`, [received.receipt_id])).rows[0];
  assert.deepEqual(evidence, { returned_at: late, received_at: late, reason: input.return_reason, source: "staff_recorded", actor_id: whAdmin1.userId });
  const ids = [...received.reintake_clock_ids, ...second.reintake_clock_ids];
  const future = await transaction((db) => runStorageAccrualAndReminderCycle(db, { clockIds: ids, asOf: new Date(Date.now() + 90 * 86400_000) }));
  assert.equal(future.accrued_total_cents, 0);
  assert.equal(future.reminders_queued, 0);
  assert.equal((await pool.query("SELECT 1 FROM storage_billing_segments WHERE clock_id = ANY($1::uuid[])", [ids])).rowCount, 0);
});

test("T66-7 QC-AUD-008: hold pending responsibility, reject generic resume, then start prospectively at the previously locked SoD rate", async () => {
  const p = (await pool.query("SELECT * FROM storage_policy_versions WHERE status='published' AND policy_code='ORDINARY-DEFAULT'")).rows[0];
  const f = await shipReturnFixture("RV07", 1, { policy_version_id: p.id, policy_version: p.semantic_version, free_days: 30, rate_schedule: p.rate_schedule });
  const historical = (await pool.query("SELECT * FROM storage_custody_clocks WHERE warehouse_item_id=$1 AND status='dispatched_stopped'", [f.itemIds[0]])).rows[0];
  const draft = await superAdmin.client.fetch("/staff/admin/storage-policy", {
    policy_code: "ORDINARY-DEFAULT", ordinary_free_days: 7, rate_schedule: { standard_apparel_cents: 91 },
  }, "POST", 201);
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${draft.body.id}/submit`, {});
  await reviewerAdmin.client.fetch(`/staff/admin/storage-policy/versions/${draft.body.id}/publish`, {});
  const receipt = (await whAdmin1.client.fetch(f.path, f.payload)).body;
  const id = receipt.reintake_clock_ids[0];
  const base = `/staff/storage/clocks/${id}`;
  const desk = (await whAdmin1.client.fetch(`/staff/packing/jobs/${f.jobId}`)).body;
  assert.deepEqual(desk.shipments[0].return_items, [{ id: f.itemIds[0], code: f.itemCodes[0] }]);
  assert.equal(desk.return_receipts[0].storage_reviews[0].can_review, true);
  assert.equal(desk.return_receipts[0].storage_reviews[0].responsibility, "pending_review");
  assert.equal((await pool.query("SELECT storage_until FROM warehouse_items WHERE id = $1", [f.itemIds[0]])).rows[0].storage_until, null);
  const held = await transaction((db) => runStorageAccrualAndReminderCycle(db, { clockIds: [id], asOf: new Date(Date.now() + 60 * 86400_000) }));
  assert.equal(held.accrued_entries_created, 0);
  assert.equal(held.reminders_queued, 0);
  for (const action of ["resume_from_platform_pause", "customer_cancel_or_awaiting_payment"]) {
    const denied = await whAdmin1.client.fetch(base + "/transition", { action, reason: "Not a responsibility review" }, "POST", 409);
    assert.equal(denied.body.error.code, "RETURN_STORAGE_REVIEW_REQUIRED");
  }
  await whAdmin1.client.fetch(base + "/segment", { tier_code: "standard_apparel", reason: "Attempt premature repricing" }, "POST", 409);
  const decision = { action: "resolve_return_responsibility", return_responsibility: "customer", reason: "Signed refusal record matched to recipient" };
  await whAdmin2.client.fetch(base + "/transition", decision, "POST", 403);
  await whAdmin1.client.fetch(base + "/transition", { ...decision, effective_at: f.shippedAt.toISOString() }, "POST", 422);
  await whAdmin1.client.fetch(base + "/transition", decision);
  await whAdmin1.client.fetch(base + "/transition", decision, "POST", 409);
  const reviewed = (await pool.query(
    `SELECT c.*, s.tier_code, s.unit_rate_cents, r.responsibility AS original, e.effective_at AS confirmed_at
     FROM storage_custody_clocks c JOIN storage_billing_segments s ON s.clock_id = c.id
     JOIN outbound_shipment_return_receipts r ON c.id = ANY(r.reintake_clock_ids)
     JOIN storage_clock_events e ON e.clock_id = c.id AND e.event_type = 'return_responsibility_confirmed' WHERE c.id = $1`, [id])).rows[0];
  assert.equal(reviewed.original, "pending_review");
  assert.equal(reviewed.status, "free_active");
  assert.equal(reviewed.policy_version_id, p.id);
  assert.equal(reviewed.free_window_days, 30);
  assert.equal(reviewed.unit_rate_cents, p.rate_schedule.standard_apparel_cents);
  assert.deepEqual(reviewed.free_started_at, reviewed.confirmed_at);
  await whAdmin1.client.fetch(base + "/segment", { tier_code: "special_manual_quote", reason: "Check the measured tier before charging" });
  await whAdmin1.client.fetch(base + "/transition", { action: "resume_from_platform_pause", reason: "Not priced yet" }, "POST", 409);
  const paused = await transaction((db) => runStorageAccrualAndReminderCycle(db, { clockIds: [id], asOf: new Date(Date.now() + 50 * 86400_000) }));
  assert.equal(paused.accrued_total_cents, 0);
  await whAdmin1.client.fetch(base + "/segment", { tier_code: "standard_apparel", reason: "Approved original tier on remeasurement" });
  const resumed = (await whAdmin1.client.fetch(base + "/transition", { action: "resume_from_platform_pause", reason: "Confirmed original signed policy" })).body;
  assert.equal(resumed.status, "free_active");
  const cycle = { clockIds: [id], asOf: new Date(Date.parse(resumed.free_until_at) + 60_000) };
  const first = await transaction((db) => runStorageAccrualAndReminderCycle(db, cycle));
  const repeat = await transaction((db) => runStorageAccrualAndReminderCycle(db, cycle));
  assert.equal(first.accrued_total_cents, p.rate_schedule.standard_apparel_cents);
  assert.equal(repeat.accrued_total_cents, 0);
  assert.deepEqual((await pool.query("SELECT * FROM storage_custody_clocks WHERE id = $1", [historical.id])).rows[0], historical);
});

test("T66-8 QC-AUD-008: unsigned historical terms and non-apparel units never inherit a draft or standard garment rate", async () => {
  const unsigned = await shipReturnFixture("NR08", 1, { policy_version_id: null, policy_version: "ORDINARY-DEFAULT@draft-default", free_days: 30 });
  await pool.query(readFileSync(new URL("./shadow-categories.sql", import.meta.url), "utf8"));
  const bags = await shipReturnFixture("BG08", 1, undefined, "bags");
  for (const f of [unsigned, bags]) {
    const received = (await whAdmin1.client.fetch(f.path, { ...f.payload, responsibility: "customer" })).body;
    const id = received.reintake_clock_ids[0];
    const clock = (await pool.query("SELECT * FROM storage_custody_clocks WHERE id = $1", [id])).rows[0];
    assert.equal(clock.status, "paused_manual_quote");
    assert.equal((await pool.query("SELECT 1 FROM storage_billing_segments WHERE clock_id = $1", [id])).rowCount, 0);
    const action = { action: "resolve_return_responsibility", return_responsibility: "customer", reason: "Match the measured item to an approved tier" };
    const path = `/staff/storage/clocks/${id}/transition`;
    await whAdmin1.client.fetch(path, { ...action, return_tier: "standard_apparel" }, "POST", 409);
    if (f === unsigned) {
      assert.equal(clock.policy_version_id, null);
      assert.equal(clock.locked_policy_snapshot.rate_schedule, null);
      await whAdmin1.client.fetch(path, { ...action, return_tier: "light_item" }, "POST", 409);
    } else {
      assert.equal(clock.locked_policy_snapshot.category, "bags");
      await whAdmin1.client.fetch(path, { ...action, return_tier: "light_item" });
      const s = (await pool.query("SELECT * FROM storage_billing_segments WHERE clock_id=$1", [id])).rows[0];
      assert.equal(s.tier_code, "light_item");
      assert.equal(s.unit_rate_cents, clock.locked_policy_snapshot.rate_schedule.light_item_cents);
    }
  }
});

test("T66-9 QC-AUD-021: one localized handover and one notification per distinct receipt, even after redelivery", async () => {
  const { workPoolOnce } = await import("../packages/core/worker");
  const { event } = await import("../packages/core/common");
  const f = await shipReturnFixture("NOT09", 2);
  const first = (await whAdmin1.client.fetch(f.path, { ...f.payload, item_ids: [f.itemIds[0]] })).body;
  const second = (await whAdmin1.client.fetch(f.path, { ...f.payload, revision: first.revision,
    item_ids: [f.itemIds[1]], evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)] })).body;
  const affected = [f.shipmentId];
  const jobs = await pool.query(
    "SELECT id, type, pool, payload FROM outbox_events WHERE payload->>'shipment_id'=$1 AND type IN ('shipment.handed_over','shipment.return_received')",
    affected,
  );
  assert.equal(jobs.rowCount, 3);
  assert.equal((await pool.query("SELECT 1 FROM notifications WHERE payload->>'shipment_id'=$1", affected)).rowCount, 0);
  // Configure a different notification language and enqueue independently redelivered events.
  await pool.query("UPDATE users SET notification_locale='zh-CN' WHERE id=$1", [custA.userId]);
  await transaction(async (db) => {
    for (const job of jobs.rows) await event(db, job.type, job.payload);
  });
  for (let n = 0; n < 300; n++) {
    const next = (await pool.query(
      "SELECT pool FROM outbox_events WHERE payload->>'shipment_id'=$1 AND processed_at IS NULL AND type IN ('shipment.handed_over','shipment.return_received') LIMIT 1",
      affected,
    )).rows[0];
    if (!next) break;
    assert.equal(await workPoolOnce(next.pool), true);
  }
  assert.equal((await pool.query(
    "SELECT 1 FROM outbox_events WHERE payload->>'shipment_id'=$1 AND processed_at IS NOT NULL AND type IN ('shipment.handed_over','shipment.return_received')",
    affected,
  )).rowCount, 6);
  const messages = (await pool.query(
    `SELECT n.user_id,n.locale,n.dedupe_key,n.payload,r.recipient_user_id,r.title_snapshot,r.cta_path
       FROM notifications n LEFT JOIN notification_recipients r ON r.legacy_notification_id=n.id
       WHERE n.payload->>'shipment_id'=$1`, affected)).rows;
  assert.equal(messages.length, 3);
  assert.deepEqual(messages.map(m => m.dedupe_key).sort(), [
    `shipment.handed_over:${f.shipmentId}`, `shipment.return_received:${first.receipt_id}`, `shipment.return_received:${second.receipt_id}`,
  ].sort());
  for (const m of messages) {
    assert.equal(m.user_id, custA.userId);
    assert.equal(m.recipient_user_id, custA.userId);
    assert.equal(m.locale, "zh-CN");
    assert.match(m.title_snapshot, m.payload.receipt_id ? /退回包裹/ : /交寄/);
    assert.equal(m.cta_path, `/shipments/${f.shipmentId}`);
    assert.equal(m.payload.receipt_id ? m.payload.returned_item_count : m.payload.item_count, m.payload.receipt_id ? 1 : 2);
  }
});

async function refundItemCharge(itemId: string) {
  return (await superAdmin.client.fetch("/staff/billing/obligations", {
    org_id: custA.orgId, purpose: "scope_addition", warehouse_item_id: itemId, amount_cents: 150,
    description_en: "Individual item check", description_zh: "单件增项服务",
  }, "POST", 201)).body.id as string;
}
async function requestRefund(intentId: string, ids: string[], client = financeStaff.client) {
  return (await client.fetch(`/staff/billing/intents/${intentId}/refunds`, {
    amount_cents: ids.length, allocations: ids.map(obligation_id => ({ obligation_id, amount_cents: 1 })),
    reason: "Review the specified handling charges",
  }, "POST", 201)).body.refund;
}
async function refundReview(id: string, client = superAdmin.client) {
  const response = await client.fetch("/staff/billing/refunds");
  const row = response.body.refunds.find((r: { id: string }) => r.id === id);
  assert(row, "The refund must remain in the staff queue");
  return row;
}
async function queuedRefunds(id: string) {
  return (await pool.query("SELECT 1 FROM outbox_events WHERE type='billing.refund_execute' AND payload->>'billing_refund_id'=$1", [id])).rowCount;
}

test("T66-10: pending refunds follow only their own cartons and allocations; each handover invalidates prior review", async () => {
  const o = await createOrderWithItems({ orgId: custA.orgId, userId: custA.userId, count: 4, orderState: "report_ready", tag: "RF10" });
  const a = await consolidateAndPackCartons({ customer: custA, itemGroups: o.itemIds.slice(0, 3).map(id => [id]),
    itemCodes: o.itemCodes.slice(0, 3) });
  const b = await consolidateAndPackCartons({ customer: custA, itemGroups: [[o.itemIds[3]!]], itemCodes: [o.itemCodes[3]!] });
  const itemCharge = await refundItemCharge(o.itemIds[2]!);
  assert.equal(a.receivableIds.length, 2, "The refund must cover both freight and handling on this batch");
  const payment = await payObligationsViaStripe(custA.client, [...a.receivableIds, ...b.receivableIds, itemCharge]);
  const request = await requestRefund(payment, a.receivableIds);
  const sibling = await requestRefund(payment, [itemCharge]);
  const separate = await requestRefund(payment, [b.receivableIds[0]!]);
  const decision = `/staff/billing/refunds/${request.id}/decision`;
  const approve = { decision: "approve", revision: 1, reason: "Independently verified original service charges" };
  const scan = async (job: typeof a, index: number, tracking_no: string) => {
    const c = job.cartons[index]!;
    return { path: `/staff/packing/jobs/${job.jobId}/cartons/${c.id}/handover`,
      body: { scanned_carton_code: c.internal_label_code, carrier_code: "zto", tracking_no,
        evidence_ids: [await createReadyMedia("dispatch", whAdmin1.userId)] } };
  };
  const first = await scan(a, 0, "ZTO66RFA1001");
  const mismatch = await whAdmin1.client.fetch(first.path, { ...first.body,
    scanned_carton_code: a.cartons[1]!.internal_label_code }, "POST", 409);
  assert.equal(mismatch.body.error.code, "CARTON_SCAN_MISMATCH");
  const before = await refundReview(request.id);
  assert.equal(before.revision, 1);
  assert.equal(request.requires_manual_risk_review, false);
  const charges = (await pool.query(
    "SELECT obligation_no,1::int AS amount_cents FROM receivable_obligations WHERE id=ANY($1::uuid[]) ORDER BY id",
    [a.receivableIds])).rows;
  assert.deepEqual(before.handover_summary, { charges, coverage: "pending", shipment_count: 0, handed_item_count: 0,
    pending_item_count: 3, latest_handover_at: null });
  const scanKey = randomUUID();
  const handover = (await whAdmin1.client.fetch(first.path, first.body, "POST", 200, scanKey)).body;
  const replay = (await whAdmin1.client.fetch(first.path, first.body, "POST", 200, scanKey)).body;
  assert.equal(replay.shipment_id, handover.shipment_id);
  const firstReview = await refundReview(request.id);
  assert.equal(firstReview.revision, 2);
  assert.equal(firstReview.requires_manual_risk_review, true);
  assert.equal(firstReview.physical_custody_already_handed_over, true);
  assert.match(firstReview.handover_review_token, /^[0-9a-f]{64}$/);
  const lastHandover = async () => (await pool.query(
    "SELECT max(shipped_at) AS actual FROM shipments WHERE batch_id=$1", [a.dispatchBatchId])).rows[0].actual as Date;
  assert.deepEqual(firstReview.handover_summary, { charges, coverage: "partial", shipment_count: 1, handed_item_count: 1,
    pending_item_count: 2, latest_handover_at: firstReview.handover_summary.latest_handover_at });
  assert.equal(Date.parse(firstReview.handover_summary.latest_handover_at), (await lastHandover()).getTime());
  assert.equal((await refundReview(request.id, financeStaff.client)).handover_review_token, undefined);
  const riskEvents = async () => (await pool.query(
    "SELECT after FROM audit_events WHERE entity_id=$1 AND action='secondary_refund_handover' ORDER BY at", [request.id])).rows;
  assert.deepEqual((await riskEvents()).map(e => e.after), [{
    shipment_id: handover.shipment_id, revision: 2, obligation_ids: [...a.receivableIds].sort(),
  }]);
  // The first carton has really left before a related batch add-on is issued.
  const addOn = (await superAdmin.client.fetch("/staff/billing/obligations", {
    org_id: custA.orgId, purpose: "scope_addition", amount_cents: 160, dispatch_batch_id: a.dispatchBatchId,
    description_en: "Carton reinforcement after initial handover", description_zh: "首箱交接后追加加固费",
  }, "POST", 201)).body;
  const addOnPayment = await payObligationsViaStripe(custA.client, [addOn.id]);
  const later = await requestRefund(addOnPayment, [addOn.id]);
  assert.equal(later.requires_manual_risk_review, true);
  const firstAddOn = await refundReview(later.id);
  assert.deepEqual(firstAddOn.handover_summary, { ...firstReview.handover_summary,
    charges: [{ obligation_no: addOn.obligation_no, amount_cents: 1 }] });
  const unrelated = await requestRefund(payment, [itemCharge]);
  assert.notEqual(unrelated.id, sibling.id);
  for (const r of [sibling, separate, unrelated]) {
    const current = await refundReview(r.id);
    assert.equal(current.revision, 1);
    assert.equal(current.requires_manual_risk_review, false);
    assert.equal(current.handover_review_token, undefined);
  }
  const stale = await superAdmin.client.fetch(decision, approve, "POST", 409);
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");
  const staleFacts = await superAdmin.client.fetch(decision, { ...approve, revision: 2 }, "POST", 409);
  assert.equal(staleFacts.body.error.code, "VERSION_CONFLICT");
  assert.equal(await queuedRefunds(request.id), 0);

  // Approval wins the opposite ordering on B: the real scan cannot dispatch it,
  // but an unrelated batch on the same order, payment and merchant can proceed.
  await superAdmin.client.fetch(`/staff/billing/refunds/${separate.id}/decision`, approve);
  const blocked = await scan(b, 0, "ZTO66RFB1001");
  const denied = await whAdmin1.client.fetch(blocked.path, blocked.body, "POST", 409);
  assert.equal(denied.body.error.code, "OUTBOUND_RELEASE_BLOCKED");
  assert.equal((await pool.query("SELECT 1 FROM shipments WHERE batch_id=$1", [b.dispatchBatchId])).rowCount, 0);
  assert.equal(await queuedRefunds(separate.id), 1);
  const second = await scan(a, 1, "ZTO66RFA1002");
  await whAdmin1.client.fetch(second.path, second.body);
  const fresh = await refundReview(request.id);
  assert.equal(fresh.revision, 3);
  assert.notEqual(fresh.handover_review_token, firstReview.handover_review_token);
  assert.deepEqual(fresh.handover_summary, { charges, coverage: "partial", shipment_count: 2, handed_item_count: 2,
    pending_item_count: 1, latest_handover_at: fresh.handover_summary.latest_handover_at });
  assert.equal(Date.parse(fresh.handover_summary.latest_handover_at), (await lastHandover()).getTime());
  assert.equal((await riskEvents()).length, 2);
  const secondAddOn = await refundReview(later.id);
  assert.equal(secondAddOn.revision, 2);
  assert.equal(secondAddOn.handover_summary.shipment_count, 2);
  assert.notEqual(secondAddOn.handover_review_token, firstAddOn.handover_review_token);
  const addOnPath = `/staff/billing/refunds/${later.id}/decision`;
  const oldAddOn = await superAdmin.client.fetch(addOnPath, { ...approve, revision: 2,
    handover_review_token: firstAddOn.handover_review_token }, "POST", 409);
  assert.equal(oldAddOn.body.error.code, "VERSION_CONFLICT");
  await superAdmin.client.fetch(addOnPath, { ...approve, revision: 2, decision: "reject" });
  assert.equal(await queuedRefunds(later.id), 0);
  const wrongFacts = await superAdmin.client.fetch(decision, { ...approve, revision: fresh.revision,
    handover_review_token: firstReview.handover_review_token }, "POST", 409);
  assert.equal(wrongFacts.body.error.code, "VERSION_CONFLICT");
  const latest = { ...approve, revision: fresh.revision, handover_review_token: fresh.handover_review_token };
  const noMfa = await createStaff(["super_admin"], "rf66-no-mfa", [wh1Id], false);
  await noMfa.client.fetch(decision, latest, "POST", 403);
  await financeStaff.client.fetch(decision, latest, "POST", 403);
  const own = await requestRefund(payment, [itemCharge], superAdmin.client);
  const self = await superAdmin.client.fetch(`/staff/billing/refunds/${own.id}/decision`, approve, "POST", 403);
  assert.equal(self.body.error.code, "SELF_REVIEW_FORBIDDEN");
  assert.equal(await queuedRefunds(request.id), 0);
  const key = randomUUID();
  const responses = await Promise.all([0, 1].map(() => superAdmin.client.fetch(decision, latest, "POST", 200, key)));
  assert(responses.every(r => r.body.state === "approved" && r.body.revision === 4));
  assert.equal(await queuedRefunds(request.id), 1);
  const approval = await pool.query("SELECT after FROM audit_events WHERE entity_id=$1 AND action='approve_secondary_billing_refund'", [request.id]);
  assert.equal(approval.rowCount, 1);
  assert.equal(approval.rows[0].after.handover_evidence_confirmed, true);
  assert.equal(approval.rows[0].after.reviewed_revision, 3);
  assert.deepEqual(approval.rows[0].after.handover_summary, fresh.handover_summary);
  const remaining = await scan(a, 2, "ZTO66RFA1003");
  assert.equal((await whAdmin1.client.fetch(remaining.path, remaining.body, "POST", 409)).body.error.code, "OUTBOUND_RELEASE_BLOCKED");
  const custody = (await pool.query("SELECT id,custody_state FROM warehouse_items WHERE id=ANY($1::uuid[])", [o.itemIds])).rows;
  const states = new Map(custody.map(r => [r.id, r.custody_state]));
  assert.deepEqual(o.itemIds.map(id => states.get(id)), ["outbound", "outbound", "stored", "stored"]);
  assert.equal((await refundReview(sibling.id)).revision, 1);
  assert.equal((await pool.query("SELECT sum(refunded_cents)::int AS cents FROM receivable_obligations WHERE applied_payment_intent_id=$1",
    [payment])).rows[0].cents, 0);
});

test("T66-11: a pre-upgrade unflagged pending refund requires an evidence-bound reread, without changing a GET or a later return cycle", async () => {
  const f = await shipReturnFixture("RF11");
  // An item-only charge booked while the item is still away belongs to the
  // original handover, unlike the later charge issued after verified re-intake.
  const postDispatch = await refundItemCharge(f.itemIds[0]!);
  const postPayment = await payObligationsViaStripe(custA.client, [postDispatch]);
  const prior = await requestRefund(postPayment, [postDispatch]);
  assert.equal(prior.requires_manual_risk_review, true);
  const priorReview = await refundReview(prior.id);
  assert.equal(priorReview.handover_summary.coverage, "handed");
  assert.equal(priorReview.handover_summary.shipment_count, 1);
  assert.equal(priorReview.handover_summary.pending_item_count, 0);
  assert.equal(Date.parse(priorReview.handover_summary.latest_handover_at), f.shippedAt.getTime());
  // Model only the missed old notification. Use actual test payment allocation
  // and actual scan; never edit, unship or fabricate a physical handover.
  const legacyId = randomUUID();
  const imported = await pool.query(
    `WITH legacy AS (
       INSERT INTO billing_refunds(id,payment_intent_id,statement_id,org_id,merchant_instance_id,legal_entity_id,
         provider,currency,amount_cents,source,reason,requested_by,created_at)
       SELECT $1,p.id,p.statement_id,p.org_id,p.merchant_instance_id,p.legal_entity_id,
         p.provider,p.currency,1,'platform','Historical pending service review',$2,a.created_at
       FROM billing_payment_intents p JOIN billing_payment_allocations a ON a.payment_intent_id=p.id
       WHERE p.id=$3 AND a.obligation_id=$4 AND p.confirmed_by_server AND p.environment='sandbox'
       RETURNING id,org_id)
     INSERT INTO billing_refund_allocations(refund_id,obligation_id,org_id,allocated_cents)
     SELECT id,$4,org_id,1 FROM legacy`, [legacyId, financeStaff.userId, f.intentId, f.obligationId]);
  assert.equal(imported.rowCount, 1);
  const path = `/staff/billing/refunds/${legacyId}/decision`;
  const decision = { decision: "approve", revision: 1, reason: "Review only the original charge and actual handover" };
  const key = randomUUID();
  const deny = await superAdmin.client.fetch(path, decision, "POST", 409, key);
  assert.equal(deny.body.error.code, "VERSION_CONFLICT");
  assert.equal(await queuedRefunds(legacyId), 0);
  const view = await refundReview(legacyId);
  assert.equal(view.requires_manual_risk_review, true);
  assert.equal(view.physical_custody_already_handed_over, true);
  assert.match(view.handover_review_token, /^[0-9a-f]{64}$/);
  assert.equal(view.revision, 1);
  const raw = (await pool.query("SELECT state,revision,requires_manual_risk_review FROM billing_refunds WHERE id=$1", [legacyId])).rows[0];
  assert.deepEqual(raw, { state: "requested", revision: 1, requires_manual_risk_review: false });
  const otherReviewer = await createStaff(["super_admin"], "rf66-second", [wh1Id]);
  const other = await refundReview(legacyId, otherReviewer.client);
  assert.notEqual(other.handover_review_token, view.handover_review_token);
  const foreign = await superAdmin.client.fetch(path, { ...decision, handover_review_token: other.handover_review_token }, "POST", 409);
  assert.equal(foreign.body.error.code, "VERSION_CONFLICT");
  const confirmed = { ...decision, handover_review_token: view.handover_review_token };
  const ok = await superAdmin.client.fetch(path, confirmed, "POST", 200, key);
  assert.equal(ok.body.state, "approved");
  assert.equal(ok.body.requires_manual_risk_review, true);
  assert.equal(ok.body.physical_custody_already_handed_over, true);
  await superAdmin.client.fetch(path, confirmed, "POST", 200, key);
  assert.equal(await queuedRefunds(legacyId), 1);
  await whAdmin1.client.fetch(f.path, f.payload);
  const next = await refundItemCharge(f.itemIds[0]!);
  const newPayment = await payObligationsViaStripe(custA.client, [next]);
  const later = await requestRefund(newPayment, [next]);
  assert.equal(later.requires_manual_risk_review, false);
  const subsequent = await refundReview(later.id);
  assert.equal(subsequent.handover_review_token, undefined);
  assert.equal(subsequent.handover_summary.latest_handover_at, null);
  assert.equal(subsequent.handover_summary.coverage, "pending");
  assert.equal(subsequent.handover_summary.pending_item_count, 1);
  assert.deepEqual((await refundReview(prior.id)).handover_summary, priorReview.handover_summary);
  assert.equal((await refundReview(legacyId)).requires_manual_risk_review, true);
});
