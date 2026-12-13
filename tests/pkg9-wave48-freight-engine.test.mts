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
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async fetch(
    reqPath: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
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
    assert.equal(res.status, expected, `${method} ${reqPath} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: data };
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

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [
    userId,
    `Customer ${prefix}`,
  ]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, orgId, `Q${userId.slice(0, 7).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const termsRes = await pool.query<{ id: string }>(
    `SELECT id FROM terms_versions WHERE kind = 'terms' AND effective_at <= now() ORDER BY effective_at DESC, id LIMIT 1`,
  );
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId, orgId, termsId: termsRes.rows[0]?.id ?? "" };
}

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [
    userId,
    `Staff ${prefix}`,
  ]);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId };
}

async function lookupRegionPath(provCode: string, prefCode: string | null, cntyCode: string) {
  const v = await pool.query<{ id: string }>(`SELECT id FROM region_dataset_versions WHERE status = 'active' LIMIT 1`);
  const versionId = v.rows[0].id;
  const prov = (
    await pool.query<{ id: string }>(
      `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
      [versionId, provCode],
    )
  ).rows[0].id;
  const pref = prefCode
    ? (
        await pool.query<{ id: string }>(
          `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
          [versionId, prefCode],
        )
      ).rows[0].id
    : undefined;
  const cnty = (
    await pool.query<{ id: string }>(
      `SELECT id FROM regions WHERE version_id = $1 AND official_code = $2 LIMIT 1`,
      [versionId, cntyCode],
    )
  ).rows[0].id;
  return { versionId, province_id: prov, ...(pref ? { prefecture_id: pref } : {}), county_id: cnty };
}

const FORBIDDEN_COST_KEYS = new Set([
  "cost_cny_cents",
  "cost_usd_cents",
  "gross_margin_cny_cents",
  "gross_margin_usd_cents",
  "first_cost_cny_cents",
  "extra_cost_cny_cents",
  "handling_fee_cost_cny_cents",
  "pickup_fee_cost_cny_cents",
]);

function assertNoCostKeys(obj: unknown, pathLabel = "root") {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => assertNoCostKeys(item, `${pathLabel}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    assert.equal(FORBIDDEN_COST_KEYS.has(k), false, `Sensitive internal cost field '${k}' leaked at ${pathLabel}.${k}`);
    assertNoCostKeys(v, `${pathLabel}.${k}`);
  }
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let reviewerAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let warehouseStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;
let anonClient: Client;

let szBaoan: Awaited<ReturnType<typeof lookupRegionPath>>;
let gdBaiyun: Awaited<ReturnType<typeof lookupRegionPath>>;
let shPudong: Awaited<ReturnType<typeof lookupRegionPath>>;
let adminUserId: string;
let whId: string;
let locPostId: string;
let categoryId: string;
let offerId: string;
let tplVersionId: string;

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

  adminUserId = (
    await pool.query<{ user_id: string }>(`SELECT user_id FROM staff_roles WHERE role = 'super_admin' LIMIT 1`)
  ).rows[0].user_id;

  await transaction((db) => seedAuthoritativeChinaRegions(db, { includeTownships: false }));
  szBaoan = await lookupRegionPath("440000", "440300", "440306");
  gdBaiyun = await lookupRegionPath("440000", "440100", "440111");
  shPudong = await lookupRegionPath("310000", null, "310115");

  superAdmin = await createStaff(["super_admin"], "sa-frt");
  superAdmin2 = await createStaff(["super_admin"], "sa2-frt");
  reviewerAdmin = await createStaff(["reviewer"], "rev-frt");
  financeStaff = await createStaff(["finance"], "fin-frt");
  warehouseStaff = await createStaff(["warehouse_admin", "receiver"], "wh-frt");
  custA = await createCustomer("cust-frt-a");
  custB = await createCustomer("cust-frt-b");
  anonClient = new Client();

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $2, '深圳48运费测试仓', 'Shenzhen WH48', 'active', true, true, true, true, $3)`,
    [whId, `WH48-${whId.slice(0, 4)}`, adminUserId],
  );
  locPostId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, warehouse_id, active)
     VALUES ($1, 'W48-POST-01', 'post_inspection', 40, $2, true)`,
    [locPostId, whId],
  );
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
  categoryId = tplRow.category_id;
  offerId = tplRow.offer_id;
  tplVersionId = tplRow.template_version_id;
});

after(async () => {
  await pool.end();
});

async function publishTemplateViaSod(body: Record<string, unknown>) {
  const created = await superAdmin.client.fetch("/staff/admin/freight/templates", body, "POST", 201);
  const verId = created.body.draft_version.id;
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${verId}/submit`, {}, "POST", 200);
  // Same actor publish MUST violate SoD (403)
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${verId}/publish`, {}, "POST", 403);
  // Distinct reviewer publishes cleanly
  const pub = await reviewerAdmin.client.fetch(`/staff/admin/freight/versions/${verId}/publish`, {}, "POST", 200);
  return { template: created.body.template, version: pub.body };
}

test("T48-1 (§60.1-60.5): 5 billing modes, exact Tiered examples, configurable divisor & whole_shipment vs per_parcel", async () => {
  // Non-MFA FX publish rejected (403 MFA_REQUIRED)
  const noMfaAdmin = await createStaff(["super_admin"], "nomfa-frt", false);
  await noMfaAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 86_400_000).toISOString() },
    "POST",
    403,
  );

  const fx = await superAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
  assert.equal(Number(fx.body.cny_per_usd), 7.2);

  // Volumetric mode WITHOUT configurable divisor MUST be rejected (422)
  await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "BAD_VOL_NO_DIV",
      name_zh: "缺抛比",
      name_en: "No Divisor",
      carrier_code: "sf_express",
      carrier_name_zh: "顺丰",
      carrier_name_en: "SF",
      initial_version: {
        billing_mode: "volumetric_weight_kg",
        rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 800, extra_sell_cny_cents: 300, first_cost_cny_cents: 500, extra_cost_cny_cents: 200 }],
      },
    },
    "POST",
    422,
  );

  // Mode 1: Actual weight (§60.5 ex1: first 1kg=800 fen, extra 0.5kg=150 fen)
  const mode1 = await publishTemplateViaSod({
    code: "M1_ACTUAL",
    name_zh: "实际重量标准件",
    name_en: "Actual Weight Standard",
    carrier_code: "zto",
    carrier_name_zh: "中通",
    carrier_name_en: "ZTO",
    is_default: true,
    initial_version: {
      billing_mode: "actual_weight_kg",
      parcel_scope: "per_parcel",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 0.5, first_sell_cny_cents: 800, extra_sell_cny_cents: 150, first_cost_cny_cents: 500, extra_cost_cny_cents: 90 }],
    },
  });
  for (const [weightKg, expectedCny] of [
    ["0.8", 800],
    ["1.01", 950],
    ["1.50", 950],
    ["1.51", 1100],
  ] as const) {
    const q = await anonClient.fetch("/public/shipping-rates/calculate", {
      template_id: mode1.template.id,
      ...szBaoan,
      parcels: [{ weight_kg: weightKg }],
    });
    assert.equal(q.body.sell_cny_cents, expectedCny, `actual ${weightKg}kg must equal ${expectedCny} fen`);
  }

  // Mode 2 with default max_actual_or_volumetric policy MUST require weight_kg/weight_g (P1 #1 fail-closed)
  const mode2MaxPolicy = await publishTemplateViaSod({
    code: "M2_VOL_MAX",
    name_zh: "体积重与实重取大",
    name_en: "Volumetric Max Policy",
    carrier_code: "sf_express",
    carrier_name_zh: "顺丰",
    carrier_name_en: "SF",
    initial_version: {
      billing_mode: "volumetric_weight_kg",
      volumetric_divisor: 6000,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 800, extra_sell_cny_cents: 300, first_cost_cny_cents: 500, extra_cost_cny_cents: 200 }],
    },
  });
  const missingActualWt = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: mode2MaxPolicy.template.id, ...szBaoan, parcels: [{ length_cm: 40, width_cm: 30, height_cm: 25 }] },
    "POST",
    422,
  );
  assert.equal(missingActualWt.body.error.code, "FREIGHT_MISSING_WEIGHT");
  const heavyParcelMax = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode2MaxPolicy.template.id,
    ...szBaoan,
    parcels: [{ weight_kg: 7, length_cm: 40, width_cm: 30, height_cm: 25 }],
  });
  assert.equal(heavyParcelMax.body.sell_cny_cents, 2600); // max(7kg actual, 5kg vol) = 7kg -> 800 + 6*300

  // SoD dual-control check (P1 #3): even when submitted by superAdmin2, creator superAdmin STILL cannot publish
  const sodCheckVer = await superAdmin.client.fetch(
    `/staff/admin/freight/templates/${mode2MaxPolicy.template.id}/versions`,
    {
      billing_mode: "volumetric_weight_kg",
      volumetric_divisor: 6000,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 800, extra_sell_cny_cents: 300, first_cost_cny_cents: 500, extra_cost_cny_cents: 200 }],
    },
    "POST",
    201,
  );
  await superAdmin2.client.fetch(`/staff/admin/freight/versions/${sodCheckVer.body.id}/submit`, {}, "POST", 200);
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${sodCheckVer.body.id}/publish`, {}, "POST", 403);

  // Mode 2: Volumetric weight (§60.5 ex2: 40x30x25cm / 6000 = 5kg -> 800 + 4*300 = 2000; divisor=5000 -> 6kg -> 2300)
  const mode2Div6000 = await publishTemplateViaSod({
    code: "M2_VOL_6000",
    name_zh: "体积重6000",
    name_en: "Volumetric 6000",
    carrier_code: "sf_express",
    carrier_name_zh: "顺丰",
    carrier_name_en: "SF",
    initial_version: {
      billing_mode: "volumetric_weight_kg",
      volumetric_divisor: 6000,
      volumetric_weight_policy: "volumetric_only",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 800, extra_sell_cny_cents: 300, first_cost_cny_cents: 500, extra_cost_cny_cents: 200 }],
    },
  });
  const mode2Div5000 = await publishTemplateViaSod({
    code: "M2_VOL_5000",
    name_zh: "体积重5000",
    name_en: "Volumetric 5000",
    carrier_code: "deppon",
    carrier_name_zh: "德邦",
    carrier_name_en: "Deppon",
    initial_version: {
      billing_mode: "volumetric_weight_kg",
      volumetric_divisor: 5000,
      volumetric_weight_policy: "volumetric_only",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 800, extra_sell_cny_cents: 300, first_cost_cny_cents: 500, extra_cost_cny_cents: 200 }],
    },
  });
  const qVol6 = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode2Div6000.template.id,
    ...szBaoan,
    parcels: [{ length_cm: 40, width_cm: 30, height_cm: 25 }],
  });
  assert.equal(qVol6.body.sell_cny_cents, 2000);
  const qVol5 = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode2Div5000.template.id,
    ...szBaoan,
    parcels: [{ length_cm: 40, width_cm: 30, height_cm: 25 }],
  });
  assert.equal(qVol5.body.sell_cny_cents, 2300);

  // Mode 3: Direct volume m³ (§60.5 ex3: 60x50x50cm = 0.15m³, first=0.1/2500, step=0.05/500 -> 3000)
  const mode3 = await publishTemplateViaSod({
    code: "M3_CBM",
    name_zh: "方数直算",
    name_en: "Direct Volume CBM",
    carrier_code: "deppon",
    carrier_name_zh: "德邦快运",
    carrier_name_en: "Deppon Freight",
    initial_version: {
      billing_mode: "direct_volume_cbm",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 0.1, extra_step: 0.05, first_sell_cny_cents: 2500, extra_sell_cny_cents: 500, first_cost_cny_cents: 1700, extra_cost_cny_cents: 350 }],
    },
  });
  const qCbm = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode3.template.id,
    ...szBaoan,
    parcels: [{ length_cm: 60, width_cm: 50, height_cm: 50 }],
  });
  assert.equal(qCbm.body.sell_cny_cents, 3000);

  // Mode 4: Per-parcel fixed (`per_parcel` 2 parcels vs `whole_shipment` aggregate)
  const mode4PerParcel = await publishTemplateViaSod({
    code: "M4_PARCEL_EACH",
    name_zh: "逐包固定",
    name_en: "Per Parcel Fixed",
    carrier_code: "yto",
    carrier_name_zh: "圆通",
    carrier_name_en: "YTO",
    initial_version: {
      billing_mode: "per_parcel_fixed",
      parcel_scope: "per_parcel",
      handling_fee_sell_cny_cents: 200,
      handling_fee_cost_cny_cents: 100,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1200, extra_sell_cny_cents: 1000, first_cost_cny_cents: 700, extra_cost_cny_cents: 600 }],
    },
  });
  const qM4Each = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode4PerParcel.template.id,
    ...szBaoan,
    parcels: [{ parcel_label: "A" }, { parcel_label: "B" }],
  });
  assert.equal(qM4Each.body.sell_cny_cents, 2600); // 1200*2 + 200 handling
  const sumUsd =
    qM4Each.body.breakdown.parcels.reduce((s: number, p: any) => s + p.sell_usd_cents, 0) +
    qM4Each.body.breakdown.fees.handling_fee_sell_usd_cents +
    qM4Each.body.breakdown.fees.pickup_fee_sell_usd_cents +
    qM4Each.body.breakdown.fees.min_charge_top_up_usd_cents;
  assert.equal(sumUsd, qM4Each.body.sell_usd_cents);

  // Whole shipment weight consolidation (0.8 + 0.7 = 1.5kg -> single first tier + 1 step = 950 vs per_parcel 800+800=1600)
  const mode1Whole = await publishTemplateViaSod({
    code: "M1_WHOLE_SHIP",
    name_zh: "整批实重合并",
    name_en: "Whole Shipment Weight",
    carrier_code: "zto",
    carrier_name_zh: "中通",
    carrier_name_en: "ZTO",
    initial_version: {
      billing_mode: "actual_weight_kg",
      parcel_scope: "whole_shipment",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 0.5, first_sell_cny_cents: 800, extra_sell_cny_cents: 150, first_cost_cny_cents: 500, extra_cost_cny_cents: 90 }],
    },
  });
  const qWhole = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: mode1Whole.template.id,
    ...szBaoan,
    parcels: [{ weight_kg: 0.8 }, { weight_kg: 0.7 }],
  });
  assert.equal(qWhole.body.sell_cny_cents, 950);

  // Mode 5: Manual quote template fails closed (422), NEVER $0
  const mode5 = await publishTemplateViaSod({
    code: "M5_MANUAL",
    name_zh: "大件人工报价",
    name_en: "Manual Quote Mode",
    carrier_code: "custom",
    carrier_name_zh: "专线物流",
    carrier_name_en: "Custom Line",
    initial_version: {
      billing_mode: "manual_quote",
      rules: [{ match_scope: "default", rule_kind: "restricted_manual", reason_zh: "大件专车需人工核价" }],
    },
  });
  const m5Fail = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: mode5.template.id, ...szBaoan, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(m5Fail.body.error.code, "FREIGHT_MANUAL_QUOTE_REQUIRED");
});

test("T48-2 (REG07-09/REG12): stable region hierarchy, block vs explicit_exception, incomplete province & zone conflicts", async () => {
  // Create two delivery zones on Guangzhou Baiyun (gdBaiyun.county_id) + Guangdong province
  const zoneJzh = await superAdmin.client.fetch(
    "/staff/admin/freight/zones",
    {
      code: "ZONE_SH_EAST",
      name_zh: "华东浦东组",
      name_en: "East Zone",
      priority: 50,
      members: [{ region_id: shPudong.county_id }],
    },
    "POST",
    201,
  );
  const zoneConflictA = await superAdmin.client.fetch(
    "/staff/admin/freight/zones",
    { code: "ZONE_CONF_A", name_zh: "冲突区A", name_en: "Conflict A", priority: 20, members: [{ region_id: gdBaiyun.county_id }] },
    "POST",
    201,
  );
  const zoneConflictB = await superAdmin.client.fetch(
    "/staff/admin/freight/zones",
    { code: "ZONE_CONF_B", name_zh: "冲突区B", name_en: "Conflict B", priority: 20, members: [{ region_id: gdBaiyun.county_id }] },
    "POST",
    201,
  );

  // Conflicting equal-priority delivery zones MUST fail on publish (409 FREIGHT_ZONE_CONFLICT)
  const conflictDraft = await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "ZONE_CONFLICT_TPL",
      name_zh: "区域冲突测试",
      name_en: "Conflict Test",
      carrier_code: "sf_express",
      carrier_name_zh: "顺丰",
      carrier_name_en: "SF",
      initial_version: {
        billing_mode: "actual_weight_kg",
        rules: [
          { match_scope: "delivery_zone", delivery_zone_id: zoneConflictA.body.id, rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1000, extra_sell_cny_cents: 200, first_cost_cny_cents: 600, extra_cost_cny_cents: 100 },
          { match_scope: "delivery_zone", delivery_zone_id: zoneConflictB.body.id, rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1200, extra_sell_cny_cents: 200, first_cost_cny_cents: 600, extra_cost_cny_cents: 100 },
        ],
      },
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${conflictDraft.body.draft_version.id}/submit`, {}, "POST", 200);
  const confPub = await reviewerAdmin.client.fetch(`/staff/admin/freight/versions/${conflictDraft.body.draft_version.id}/publish`, {}, "POST", 409);
  assert.equal(confPub.body.error.code, "FREIGHT_ZONE_CONFLICT");

  // Hierarchy + parent block vs explicit_exception template:
  // - Province Guangdong: BLOCKED
  // - Prefecture Shenzhen (szBaoan.prefecture_id): rate with is_explicit_exception=false -> MUST STILL BE BLOCKED!
  // - County Guangzhou Baiyun (gdBaiyun.county_id): rate with is_explicit_exception=true -> ALLOWED (overrides parent block)
  // - DeliveryZone ZONE_SH_EAST (shPudong): rate -> matched delivery_zone
  // - Default: rate -> matched default
  const hierTpl = await publishTemplateViaSod({
    code: "HIER_BLOCK_EX",
    name_zh: "区域优先级与块例外",
    name_en: "Region Priority & Block Exception",
    carrier_code: "zto",
    carrier_name_zh: "中通",
    carrier_name_en: "ZTO",
    initial_version: {
      billing_mode: "actual_weight_kg",
      rules: [
        { match_scope: "province", target_region_id: szBaoan.province_id, rule_kind: "blocked", reason_en: "Guangdong typhoon pause" },
        { match_scope: "prefecture", target_region_id: szBaoan.prefecture_id, rule_kind: "rate", is_explicit_exception: false, first_unit: 1, extra_step: 1, first_sell_cny_cents: 900, extra_sell_cny_cents: 200, first_cost_cny_cents: 500, extra_cost_cny_cents: 100 },
        { match_scope: "county", target_region_id: gdBaiyun.county_id, rule_kind: "rate", is_explicit_exception: true, first_unit: 1, extra_step: 1, first_sell_cny_cents: 1500, extra_sell_cny_cents: 300, first_cost_cny_cents: 900, extra_cost_cny_cents: 200 },
        { match_scope: "delivery_zone", delivery_zone_id: zoneJzh.body.id, rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 700, extra_sell_cny_cents: 100, first_cost_cny_cents: 400, extra_cost_cny_cents: 50 },
        { match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 2000, extra_sell_cny_cents: 400, first_cost_cny_cents: 1200, extra_cost_cny_cents: 250 },
      ],
    },
  });

  // 1. Shenzhen Baoan blocked because prefecture rate lacks is_explicit_exception=true
  const blkRes = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: hierTpl.template.id, ...szBaoan, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(blkRes.body.error.code, "FREIGHT_REGION_BLOCKED");

  // 2. Guangzhou Baiyun allowed via explicit exception -> 1500 fen
  const excRes = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: hierTpl.template.id,
    ...gdBaiyun,
    parcels: [{ weight_kg: 1 }],
  });
  assert.equal(excRes.body.sell_cny_cents, 1500);
  assert.equal(excRes.body.breakdown.matched_rule.match_scope, "county");
  assert.equal(excRes.body.breakdown.matched_rule.is_explicit_exception, true);

  // 3. Shanghai Pudong matches delivery_zone -> 700 fen
  const znRes = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: hierTpl.template.id,
    ...shPudong,
    parcels: [{ weight_kg: 1 }],
  });
  assert.equal(znRes.body.sell_cny_cents, 700);
  assert.equal(znRes.body.breakdown.matched_rule.match_scope, "delivery_zone");
  assert.equal(znRes.body.breakdown.matched_rule.matched_zone_code, "ZONE_SH_EAST");

  // 4. Incomplete province-only region selection MUST fail closed (422 FREIGHT_INCOMPLETE_REGION), NEVER $0!
  const jiangsuProv = (
    await pool.query<{ id: string }>(
      `SELECT id FROM regions WHERE version_id = $1 AND official_code = '320000' AND level = 'province' LIMIT 1`,
      [szBaoan.versionId],
    )
  ).rows[0];
  const incRes = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: hierTpl.template.id, province_id: jiangsuProv.id, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(incRes.body.error.code, "FREIGHT_INCOMPLETE_REGION");
});

test("T48-3 (§62.2 / T50 / Fail-Closed): missing dims, over-limit, pickup/self-pickup defaults, expired FX & DB immutability", async () => {
  // Default template has supports_pickup=false & supports_self_pickup=false -> both MUST fail if requested
  const m2TplId = (await pool.query<{ id: string }>(`SELECT id FROM freight_rate_templates WHERE code = 'M2_VOL_6000'`)).rows[0].id;
  const noDimRes = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: m2TplId, ...szBaoan, parcels: [{ weight_kg: 2 }] },
    "POST",
    422,
  );
  assert.equal(noDimRes.body.error.code, "FREIGHT_MISSING_DIMENSIONS");

  const tplSwitches = await publishTemplateViaSod({
    code: "SWITCHES_LIMITS",
    name_zh: "开关与限重限寸",
    name_en: "Switches & Limits",
    carrier_code: "sf_express",
    carrier_name_zh: "顺丰",
    carrier_name_en: "SF",
    initial_version: {
      billing_mode: "actual_weight_kg",
      supports_pickup: true,
      supports_self_pickup: false,
      pickup_fee_sell_cny_cents: 500,
      pickup_fee_cost_cny_cents: 300,
      pickup_fee_mode: "per_shipment",
      min_charge_sell_cny_cents: 1000,
      max_weight_kg: 20,
      max_single_edge_mm: 1200,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 600, extra_sell_cny_cents: 200, first_cost_cny_cents: 400, extra_cost_cny_cents: 120 }],
    },
  });

  // Public and generic customer estimates have no eligible warehouse or
  // appointment; published template capabilities do not open these channels.
  const exposed = await anonClient.fetch("/public/shipping-rates/templates");
  const capabilities = exposed.body.templates.find((v:{template_id:string})=>v.template_id===tplSwitches.template.id);
  assert.equal(capabilities.supports_pickup,false);
  assert.equal(capabilities.supports_self_pickup,false);
  for (const [client,url] of [[anonClient,"/public/shipping-rates/calculate"],[custA.client,"/me/shipping-rates/calculate"]] as const) {
    for (const requested of [{pickup_requested:true},{self_pickup_requested:true}]) {
      const out=await client.fetch(url,{template_id:tplSwitches.template.id,...szBaoan,...requested,parcels:[{weight_kg:1}]},"POST",409);
      assert.equal(out.body.error.code,"DISPATCH_CHANNEL_DISABLED");
    }
  }

  // Internal pricing previews still exercise both real template switches and
  // the same exact fee/discount arithmetic, but confer no custody authority.
  assert.equal(tplSwitches.template.supports_self_pickup, false);
  const selfPickupFail = await financeStaff.client.fetch(
    "/staff/admin/freight/calculate",
    { template_id: tplSwitches.template.id, ...szBaoan, self_pickup_requested: true, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(selfPickupFail.body.error.code, "FREIGHT_SELF_PICKUP_UNSUPPORTED");

  const pickupOk = await financeStaff.client.fetch("/staff/admin/freight/calculate", {
    template_id: tplSwitches.template.id,
    ...szBaoan,
    pickup_requested: true,
    parcels: [{ weight_kg: 1 }],
  });
  // base 600 + pickup 500 = 1100 (> min_charge 1000)
  assert.equal(pickupOk.body.sell_cny_cents, 1100);

  // Overweight -> fail closed (422 FREIGHT_PARCEL_OVER_LIMIT), over edge > 1200mm (130cm) -> fail closed
  const overWt = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: tplSwitches.template.id, ...szBaoan, parcels: [{ weight_kg: 25 }] },
    "POST",
    422,
  );
  assert.equal(overWt.body.error.code, "FREIGHT_PARCEL_OVER_LIMIT");

  const overEdge = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: tplSwitches.template.id, ...szBaoan, parcels: [{ weight_kg: 5, length_cm: 130, width_cm: 20, height_cm: 20 }] },
    "POST",
    422,
  );
  assert.equal(overEdge.body.error.code, "FREIGHT_PARCEL_OVER_LIMIT");

  // Enable self_pickup with discount on another template & check exact USD cent conservation
  const selfPickTpl = await publishTemplateViaSod({
    code: "SELF_PICK_ONLY",
    name_zh: "自提折扣",
    name_en: "Self Pickup Only",
    carrier_code: "zto",
    carrier_name_zh: "中通",
    carrier_name_en: "ZTO",
    initial_version: {
      billing_mode: "actual_weight_kg",
      supports_pickup: false,
      supports_self_pickup: true,
      handling_fee_sell_cny_cents: 100,
      handling_fee_cost_cny_cents: 50,
      self_pickup_discount_cny_cents: 300,
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1000, extra_sell_cny_cents: 200, first_cost_cny_cents: 500, extra_cost_cny_cents: 100 }],
    },
  });
  const pickupFail = await financeStaff.client.fetch(
    "/staff/admin/freight/calculate",
    { template_id: selfPickTpl.template.id, ...szBaoan, pickup_requested: true, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(pickupFail.body.error.code, "FREIGHT_PICKUP_UNSUPPORTED");

  const spRes = await financeStaff.client.fetch("/staff/admin/freight/calculate", {
    template_id: selfPickTpl.template.id,
    ...szBaoan,
    self_pickup_requested: true,
    parcels: [{ weight_kg: 1 }],
  });
  // 1000 + 100 - 300 = 800 CNY cents; USD conservation check
  assert.equal(spRes.body.sell_cny_cents, 800);
  const netUsd =
    spRes.body.breakdown.parcels.reduce((s: number, p: any) => s + p.sell_usd_cents, 0) +
    spRes.body.breakdown.fees.handling_fee_sell_usd_cents -
    spRes.body.breakdown.fees.self_pickup_discount_usd_cents;
  assert.equal(netUsd, spRes.body.sell_usd_cents);

  // DB Immutability triggers raise SQLSTATE 55000
  await assert.rejects(
    pool.query(`UPDATE freight_rate_template_versions SET handling_fee_sell_cny_cents = 9999 WHERE id = $1`, [tplSwitches.version.id]),
    (e: any) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM freight_rate_region_rules WHERE template_version_id = $1`, [tplSwitches.version.id]),
    (e: any) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE freight_quote_snapshots SET sell_usd_cents = 0 WHERE id = $1`, [spRes.body.freight_quote_snapshot_id]),
    (e: any) => e.code === "55000",
  );

  // Expired FX fails closed (422 FREIGHT_FX_UNAVAILABLE), then restore valid FX for T48-4/5
  await pool.query(
    `UPDATE freight_fx_rates SET effective_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE status = 'active'`,
  );
  const fxExpired = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: tplSwitches.template.id, ...szBaoan, parcels: [{ weight_kg: 1 }] },
    "POST",
    422,
  );
  assert.equal(fxExpired.body.error.code, "FREIGHT_FX_UNAVAILABLE");

  await superAdmin.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
});

test("T48-4 (FRT-03 / PUB-09 / RBAC / SEO): zero cost/margin leakage to public/customer/warehouse; finance & admin visibility; route guards", async () => {
  const pubList = await anonClient.fetch("/public/shipping-rates/templates");
  assert(pubList.body.templates.length >= 1);
  assertNoCostKeys(pubList.body, "public_templates");

  const pubCalc = await anonClient.fetch("/public/shipping-rates/calculate", {
    ...szBaoan,
    parcels: [{ weight_kg: 1.5 }],
  });
  assertNoCostKeys(pubCalc.body, "public_calc");

  const custList = await custA.client.fetch("/me/shipping-rates/templates");
  assertNoCostKeys(custList.body, "cust_templates");

  const custCalc = await custA.client.fetch("/me/shipping-rates/calculate", {
    ...szBaoan,
    parcels: [{ weight_kg: 1.5 }],
  });
  assertNoCostKeys(custCalc.body, "cust_calc");

  // Warehouse staff cannot read carrier agreement costs/margins
  const whCalc = await warehouseStaff.client.fetch("/staff/admin/freight/calculate", {
    ...szBaoan,
    parcels: [{ weight_kg: 1.5 }],
  });
  assertNoCostKeys(whCalc.body, "wh_calc");
  const whOverview = await warehouseStaff.client.fetch("/staff/admin/freight/overview");
  assert.equal(whOverview.body.can_read_cost, false);
  assertNoCostKeys(whOverview.body, "wh_overview");

  // Finance & Super Admin DO see internal costs & margin
  const finCalc = await financeStaff.client.fetch("/staff/admin/freight/calculate", {
    ...szBaoan,
    parcels: [{ weight_kg: 1.5 }],
  });
  assert.equal(typeof finCalc.body.cost_cny_cents, "number");
  assert.equal(typeof finCalc.body.gross_margin_cny_cents, "number");
  assert.equal(finCalc.body.sell_cny_cents, pubCalc.body.sell_cny_cents);

  const saOverview = await superAdmin.client.fetch("/staff/admin/freight/overview");
  assert.equal(saOverview.body.can_read_cost, true);

  // Portal route resolution & redline check on staffTabs
  assert.deepEqual(resolvePortalRoute("/shipping-calculator"), { area: "public", view: "public-shipping-calculator" });
  assert.deepEqual(resolvePortalRoute("/admin/shipping-rates"), { area: "admin", view: "admin-shipping-rates" });
  assert.equal(staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/shipping-rates"), false);
  assert.equal(staffTabs("admin", ["super_admin"]).some(([p]) => p === "/admin/shipping-rates"), true);

  // Private template + deferred default + scheduled effective_at checks (P1 #4, P2 #1, P2 #2)
  const privTpl = await superAdmin.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: "PRIV_DEF_CHECK",
      name_zh: "内部私有渠道",
      name_en: "Private Internal Line",
      carrier_code: "sf_express",
      carrier_name_zh: "顺丰",
      carrier_name_en: "SF",
      public_visible: false,
      is_default: true,
      initial_version: {
        billing_mode: "actual_weight_kg",
        effective_at: new Date(Date.now() + 86_400_000).toISOString(),
        rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1100, extra_sell_cny_cents: 200, first_cost_cny_cents: 700, extra_cost_cny_cents: 120 }],
      },
    },
    "POST",
    201,
  );
  // Creating a draft with is_default=true MUST NOT unset M1_ACTUAL default!
  const defCalc = await anonClient.fetch("/public/shipping-rates/calculate", { ...szBaoan, parcels: [{ weight_kg: "0.8" }] });
  assert.equal(defCalc.body.sell_cny_cents, 800);

  // Private published template (effective now) MUST work in staff_preview, MUST NOT work in public_preview
  const privNowVer = await superAdmin.client.fetch(
    `/staff/admin/freight/templates/${privTpl.body.template.id}/versions`,
    {
      billing_mode: "actual_weight_kg",
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 1100, extra_sell_cny_cents: 200, first_cost_cny_cents: 700, extra_cost_cny_cents: 120 }],
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/freight/versions/${privNowVer.body.id}/submit`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/freight/versions/${privNowVer.body.id}/publish`, {}, "POST", 200);
  const pubPrivDeny = await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: privTpl.body.template.id, ...szBaoan, parcels: [{ weight_kg: 1 }] },
    "POST",
    403,
  );
  assert.equal(pubPrivDeny.body.error.code, "FREIGHT_TEMPLATE_PRIVATE");
  const staffPrivOk = await financeStaff.client.fetch("/staff/admin/freight/calculate", {
    template_id: privTpl.body.template.id,
    ...szBaoan,
    parcels: [{ weight_kg: 1 }],
  });
  assert.equal(staffPrivOk.body.quote_kind, "staff_preview");
  assert.equal(staffPrivOk.body.sell_cny_cents, 1100);
  // Restore M1_ACTUAL as default via SQL flag? No, PRIV_DEF_CHECK had is_default=true ONLY on v1 (which stays draft!), v2 had promote_to_default_on_publish=false! Verify M1_ACTUAL is STILL default:
  const m1StillDefault = await pool.query<{ is_default: boolean }>(`SELECT is_default FROM freight_rate_templates WHERE code = 'M1_ACTUAL'`);
  assert.equal(m1StillDefault.rows[0].is_default, true);

  // Scheduled future published version on public template MUST NOT leak into /public/shipping-rates/templates (P2 #2)
  const futPub = await publishTemplateViaSod({
    code: "FUT_PUB_TPL",
    name_zh: "未来生效模板",
    name_en: "Future Effective Template",
    carrier_code: "yto",
    carrier_name_zh: "圆通",
    carrier_name_en: "YTO",
    initial_version: {
      billing_mode: "actual_weight_kg",
      effective_at: new Date(Date.now() + 86_400_000).toISOString(),
      rules: [{ match_scope: "default", rule_kind: "rate", first_unit: 1, extra_step: 1, first_sell_cny_cents: 900, extra_sell_cny_cents: 200, first_cost_cny_cents: 500, extra_cost_cny_cents: 100 }],
    },
  });
  const pubAfterFut = await anonClient.fetch("/public/shipping-rates/templates");
  assert.equal(pubAfterFut.body.templates.some((t: any) => t.template_id === futPub.template.id), false);

  // Bilingual error localization
  assert.equal(localizeErrorCode("FREIGHT_MISSING_DIMENSIONS", "en-US").includes("dimensions"), true);
  assert.equal(localizeErrorCode("FREIGHT_MISSING_DIMENSIONS", "zh-CN").includes("长/宽/高"), true);
});

test("T48-5 (FRT-01 / T138 / G13): Same-source public=customer=formal dispatch quote -> acceptQuote -> charge_items + legacy parity", async () => {
  // 1. Customer saves verified mainland address in address book
  const addrRes = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "深圳集运仓48",
      recipient_name: "李明(FR48)",
      contact_phone_raw: "13800138048",
      region_version_id: szBaoan.versionId,
      province_region_id: szBaoan.province_id,
      prefecture_region_id: szBaoan.prefecture_id,
      county_region_id: szBaoan.county_id,
      detail_address: "宝安区福海大道48号A栋",
      parse_status: "structured",
    },
    "POST",
    201,
  );
  const addressSnapshotId = addrRes.body.latest_snapshot_id;

  // 2. Security boundary (P0 #1): public CANNOT pass address_snapshot_id; custB CANNOT probe custA's address_snapshot_id
  const m1Tpl = (await pool.query<{ id: string }>(`SELECT id FROM freight_rate_templates WHERE code = 'M1_ACTUAL'`)).rows[0].id;
  await anonClient.fetch(
    "/public/shipping-rates/calculate",
    { template_id: m1Tpl, address_snapshot_id: addressSnapshotId, parcels: [{ weight_kg: "1.51" }] },
    "POST",
    403,
  );
  await custB.client.fetch(
    "/me/shipping-rates/calculate",
    { template_id: m1Tpl, address_snapshot_id: addressSnapshotId, parcels: [{ weight_kg: "1.51" }] },
    "POST",
    403,
  );

  // Same-source preview (public vs customer address_snapshot vs formal dispatch batch quote)
  const pubQ = await anonClient.fetch("/public/shipping-rates/calculate", {
    template_id: m1Tpl,
    ...szBaoan,
    parcels: [{ weight_kg: "1.51" }],
  });
  const custQ = await custA.client.fetch("/me/shipping-rates/calculate", {
    template_id: m1Tpl,
    address_snapshot_id: addressSnapshotId,
    parcels: [{ weight_kg: "1.51" }],
  });
  assert.equal(custQ.body.sell_cny_cents, pubQ.body.sell_cny_cents);
  assert.equal(custQ.body.sell_usd_cents, pubQ.body.sell_usd_cents);
  assert.equal(custQ.body.cny_per_usd, pubQ.body.cny_per_usd);

  // Also test custB's snapshot cannot override custA's locked batch address_snapshot_id (P0 #1)
  const addrB = await custB.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "Cust B Forwarder",
      recipient_name: "Cust B",
      contact_phone_raw: "13900139000",
      ...shPudong,
      province_region_id: shPudong.province_id,
      county_region_id: shPudong.county_id,
      region_version_id: shPudong.versionId,
      detail_address: "浦东路1号",
      parse_status: "structured",
    },
    "POST",
    201,
  );

  // 3. Create dispatch-ready item -> customer disposition -> confirm dispatch batch -> quote via 5-mode freight engine
  const orderId = randomUUID();
  const lineId = randomUUID();
  const expId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, sla_due_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'action_pending', 1, 2900, 'USD', now(), now() + interval '3 days', '{"label":"W48","lines":[]}'::jsonb)`,
    [orderId, custA.orgId, custA.userId, `QW48${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{"supplier_alias":"S48","seller_id":"SEL48"}'::jsonb)`,
    [lineId, custA.orgId, orderId, offerId, categoryId, tplVersionId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Garment 48","supplier_alias":"S48","seller_id":"SEL48"}'::jsonb, true)`,
    [expId, lineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P48-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locPostId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, location_id, intake_batch_id,
       identity_state, condition_state, custody_state, received_at, item_kind
     ) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [itemId, `S48-${itemId.slice(0, 6).toUpperCase()}`, custA.orgId, pkgId, locPostId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, custA.orgId, lineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, state, revision)
     VALUES ($1, $2, $3, $4, 'QA_APPROVED', 1)`,
    [taskId, lineId, linkId, tplVersionId],
  );

  const disp = await custA.client.fetch(
    "/me/dispositions",
    { item_id: itemId, order_id: orderId, action: "to_forwarder", address_book_id: addrRes.body.id, terms_version_id: custA.termsId },
    "POST",
    201,
  );
  const batch = await custA.client.fetch("/dispatch-batches", { disposition_ids: [disp.body.id] }, "POST", 201);
  const confirmed = await custA.client.fetch(`/dispatch-batches/${batch.body.batch_id}/confirm`, { revision: batch.body.revision });

  // Formal quote MUST NOT allow overriding locked batch address_snapshot_id (P0 #1)
  await warehouseStaff.client.fetch(
    `/staff/freight/batches/${batch.body.batch_id}/quote`,
    {
      revision: confirmed.body.revision,
      template_id: m1Tpl,
      address_snapshot_id: addrB.body.latest_snapshot_id,
      parcels: [{ item_ids: [itemId], weight_kg: "1.51" }],
    },
    "POST",
    409,
  );

  const formalQ = await warehouseStaff.client.fetch(
    `/staff/freight/batches/${batch.body.batch_id}/quote`,
    {
      revision: confirmed.body.revision,
      template_id: m1Tpl,
      address_snapshot_id: addressSnapshotId,
      parcels: [{ item_ids: [itemId], weight_kg: "1.51" }],
    },
    "POST",
    201,
  );
  assertNoCostKeys(formalQ.body, "formal_wh_response");
  assert.equal(formalQ.body.sell_cny_cents, pubQ.body.sell_cny_cents);
  assert.equal(formalQ.body.sell_usd_cents, pubQ.body.sell_usd_cents);
  assert.equal(formalQ.body.amount_cents, formalQ.body.sell_usd_cents);

  // Verify dispatch_quote_versions + customer_address_usage_log linkage, compatible snapshot.parcels/handling_cents, & zero cost leak
  const dqRow = (
    await pool.query<{ freight_quote_snapshot_id: string; snapshot: any }>(
      `SELECT freight_quote_snapshot_id, snapshot FROM dispatch_quote_versions WHERE id = $1`,
      [formalQ.body.quote_id],
    )
  ).rows[0]!;
  assert.equal(dqRow.freight_quote_snapshot_id, formalQ.body.freight_quote_snapshot_id);
  assertNoCostKeys(dqRow.snapshot, "dispatch_quote_versions_snapshot");
  assert.equal(dqRow.snapshot.parcels[0].weight_g, 1510);
  assert.equal(dqRow.snapshot.parcels[0].amount_cents + dqRow.snapshot.handling_cents, formalQ.body.sell_usd_cents);

  const usageLog = await pool.query(
    `SELECT 1 FROM customer_address_usage_log WHERE entity_type = 'shipping_quote' AND entity_id = $1`,
    [formalQ.body.quote_id],
  );
  assert.equal(usageLog.rowCount, 1);

  // 4. Full downstream fulfillment check (P0 #2): acceptQuote -> demo pay -> dispatch queue packing -> packShipment -> handover
  const accepted = await custA.client.fetch(`/quotes/${formalQ.body.quote_id}/accept`, { revision: formalQ.body.revision });
  assert.equal(accepted.body.amount_cents, formalQ.body.sell_usd_cents);
  assert.equal(accepted.body.currency, "USD");

  const checkout = await custA.client.fetch(`/charges/${accepted.body.charge_item_id}/checkout`, { quote_revision: formalQ.body.revision });
  await custA.client.fetch(`/checkout/demo/${checkout.body.attempt_id}`, {});
  const staffBatchPaid = await warehouseStaff.client.fetch(`/staff/dispatch-batches/${batch.body.batch_id}`);
  assert.equal(staffBatchPaid.body.batch.state, "paid");
  assert.equal(staffBatchPaid.body.batch.snapshot.parcels[0].weight_g, 1510);
  const packQueue = await warehouseStaff.client.fetch(
    `/staff/dispatch-batches?state=packing&reference=${batch.body.batch_id}`,
  );
  assert(packQueue.body.rows.some((r: any) => r.id === batch.body.batch_id), "Paid 5-mode quoted batch must appear in packing queue");

  const packPhotoId = randomUUID();
  const packHandoverPhotoId = randomUUID();
  for (const pid of [packPhotoId, packHandoverPhotoId]) {
    await pool.query(
      `INSERT INTO media_assets (id, org_id, uploaded_by, kind, status, object_key, mime, size_bytes, sha256)
       VALUES ($1, $2, $3, 'dispatch', 'ready', $4, 'image/jpeg', 1024, $5)`,
      [pid, custA.orgId, warehouseStaff.userId, `dispatch/${pid}.jpg`, sha256(pid)],
    );
  }
  const packed = await warehouseStaff.client.fetch(
    `/staff/dispatch-batches/${batch.body.batch_id}/parcels`,
    {
      revision: formalQ.body.revision + 1,
      quote_id: formalQ.body.quote_id,
      item_ids: [itemId],
      weight_g: 1510,
      packed_media_ids: [packPhotoId],
    },
    "POST",
    201,
  );
  await warehouseStaff.client.fetch(`/staff/shipments/${packed.body.shipment_id}/handover`, {
    revision: packed.body.revision,
    item_ids: [itemId],
    carrier_code: "yto",
    tracking_no: "YTO480000123456",
    evidence_ids: [packHandoverPhotoId],
    handed_at: new Date().toISOString(),
  });
  const batchCompleted = await warehouseStaff.client.fetch(`/staff/dispatch-batches/${batch.body.batch_id}`);
  assert.equal(batchCompleted.body.batch.state, "completed");

  // 5. Legacy shipping-rates endpoints remain intact
  const legacyPub = await superAdmin.client.fetch(
    "/staff/admin/shipping-rates",
    { first_weight_g: 1000, first_cents: 1500, extra_step_g: 1000, extra_cents: 500, handling_cents: 300 },
    "POST",
    201,
  );
  const legacyCalc = await superAdmin.client.fetch("/staff/admin/shipping-rates/calculate", {
    rate_version_id: legacyPub.body.id,
    parcels: [{ weight_g: 1500 }],
  });
  assert.equal(legacyCalc.body.total_cents, 2300);
});
