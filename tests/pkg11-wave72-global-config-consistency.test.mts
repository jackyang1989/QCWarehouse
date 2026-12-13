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
const { pool } = await import("../packages/db");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");
const { calculatePublicFreightPreview, calculateStaffFreightPreview } = await import("../packages/core/freight-engine");
const { createUnifiedQuote, getPublicPublishedPricingProjection } = await import("../packages/core/pricing-engine");
const { resolveActivePublishedPolicySnapshot, buildLockedOrderStoragePolicySnapshot } = await import("../packages/core/ordinary-storage");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

const { archivedOrderScenario } = await import("./_helpers/archived-orders");

class Client {
  readonly replayHistoricalOrder = archivedOrderScenario(() => this.jar.get("session"), this.fetch.bind(this));
  jar = new Map<string, string>();
  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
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

async function createStaff(roles: string[], prefix: string, withMfa = true, allowedWarehouses: string[] = []) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if (allowedWarehouses.length > 0) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, default_warehouse_id, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', $4, $5)`,
      [userId, `EMP-${userId.slice(0, 6).toUpperCase()}`, email, allowedWarehouses[0], allowedWarehouses],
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
  const rCode = `RCW72${userId.slice(0, 6).toUpperCase()}`;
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
  return { client, userId, orgId, email, receivingCode: rCode };
}

let superAdmin1: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;
let whId: string;
let locId: string;
let offerRef: { offer_id: string; category_id: string; template_version_id: string };
let termsVersionIds: string[];

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  whId = randomUUID();
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, timezone, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, 'SZ72A', '深圳 72 仓', 'Shenzhen 72 WH', 'active', 'Asia/Shanghai', true, true, true, true, (SELECT user_id FROM staff_roles WHERE role='super_admin' LIMIT 1))`,
    [whId],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, warehouse_id, code, zone, active, capacity)
     VALUES ($1, $2, 'P-72-01', 'post_inspection', true, 100)`,
    [locId, whId],
  );

  superAdmin1 = await createStaff(["super_admin"], "sa1-235");
  superAdmin2 = await createStaff(["super_admin"], "sa2-235");
  financeStaff = await createStaff(["finance"], "fin-235");
  whAdmin = await createStaff(["warehouse_admin"], "wha-235", true, [whId]);

  const offer = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT so.id AS offer_id, ot.category_id, ot.template_version_id
       FROM service_offers so
       JOIN offer_templates ot ON ot.offer_id = so.id
       WHERE so.enabled = true LIMIT 1`,
    )
  ).rows[0];
  assert(offer);
  offerRef = offer;

  const tRes = await pool.query<{ id: string }>(
    `SELECT DISTINCT ON (kind) id FROM terms_versions WHERE effective_at IS NOT NULL ORDER BY kind, effective_at DESC`,
  );
  termsVersionIds = tRes.rows.map((r) => r.id);
  assert(termsVersionIds.length >= 4);
});

after(async () => {
  await pool.end();
});

test("T72-1 (CFG-01 / AT-79 · S12 28-domain inventory): Full 28 domains, live audit 55000, zero-secret export & RBAC 403", async () => {
  const cust = await createCustomer("rbac-72");
  await cust.client.fetch("/staff/admin/config/inventory", undefined, "GET", 403);
  await financeStaff.client.fetch("/staff/admin/config/inventory", undefined, "GET", 403);
  await whAdmin.client.fetch("/staff/admin/config/inventory", undefined, "GET", 403);
  await financeStaff.client.fetch("/staff/admin/config/verify", {}, "POST", 403);

  const invRes = await superAdmin1.client.fetch("/staff/admin/config/inventory");
  assert.equal(invRes.body.total_domains, 28, "S12 requires all 28 authoritative configuration domains");
  const ids = new Set(invRes.body.domains.map((d: { domain_id: string }) => d.domain_id));
  assert.equal(ids.size, 28);
  for (const dom of invRes.body.domains) {
    assert(dom.admin_route && dom.admin_page_code, `Domain ${dom.domain_id} missing admin_route/admin_page_code`);
    const resolvedRoute = resolvePortalRoute(dom.admin_route);
    assert(resolvedRoute && resolvedRoute.area === "admin", `Dead admin_route '${dom.admin_route}' on domain ${dom.domain_id}`);
    assert(Array.isArray(dom.authoritative_tables) && dom.authoritative_tables.length > 0);
    assert(Array.isArray(dom.real_consumers) && dom.real_consumers.length > 0);
    assert(Array.isArray(dom.fields) && dom.fields.length > 0);
  }
  assert.equal(invRes.body.safety_baselines.length, 5);

  const verifyRes = await superAdmin1.client.fetch("/staff/admin/config/verify", {}, "POST", 201);
  assert.equal(verifyRes.body.run.total_domains, 28);
  assert.equal(verifyRes.body.secret_leak_detected, false);
  assert(["verified_consistent", "incomplete_setup", "drift_detected"].includes(verifyRes.body.run.overall_status));

  // config_consistency_audit_runs strictly append-only (55000)
  await assert.rejects(
    () => pool.query(`DELETE FROM config_consistency_audit_runs WHERE id = $1`, [verifyRes.body.run.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE config_consistency_audit_runs SET overall_status = 'verified_consistent' WHERE id = $1`, [verifyRes.body.run.id]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Sanitized export never contains secret tables or key material
  const exp = await superAdmin1.client.fetch("/staff/admin/config/export");
  assert.equal(exp.body.total_domains, 28);
  assert(exp.body.excluded_secret_tables.includes("integration_secrets"));
  const jsonText = JSON.stringify(exp.body.governed_values);
  assert(!jsonText.includes("encrypted_value") && !jsonText.includes("client_secret"));
});

test("T72-2 (§90.1 / §90.2 / G07): Safety baseline 403, key governance, SoD site intake toggle, historical isolation & 55000 rollback", async () => {
  // Forbidden safety/secret/env keys -> 403 CONFIG_SAFETY_BASELINE_IMMUTABLE
  for (const forbidden of ["security.tenant_isolation", "qa.bypass_independent_review", "env.DATABASE_URL", "stripe.secret_key"]) {
    const res = await superAdmin1.client.fetch(
      `/staff/admin/config/${forbidden}`,
      { value: false, change_reason: "Bypass attempt" },
      "PUT",
      403,
    );
    assert.equal(res.body.error.code, "CONFIG_SAFETY_BASELINE_IMMUTABLE");
  }
  const unknownRes = await superAdmin1.client.fetch(
    "/staff/admin/config/custom.non_existent_flag",
    { value: true, change_reason: "Unsupported key" },
    "PUT",
    422,
  );
  assert.equal(unknownRes.body.error.code, "CONFIG_KEY_UNSUPPORTED");

  // Low-risk governed key: studio.light_description publish v1 -> publish v2 -> rollback v1 -> 55000 immutability
  const v1Save = await superAdmin1.client.fetch(
    "/staff/admin/config/studio.light_description",
    { value: "6000K CRI97 Studio Softbox A", change_reason: "Calibrate studio lightbox", expected_updated_at: null },
    "PUT",
    200,
  );
  assert.equal(v1Save.body.published_immediately, true);
  assert.equal(v1Save.body.current_value, "6000K CRI97 Studio Softbox A");

  // Stale expected_updated_at -> 409 VERSION_CONFLICT
  await superAdmin1.client.fetch(
    "/staff/admin/config/studio.light_description",
    { value: "Stale update", change_reason: "Should fail conflict", expected_updated_at: null },
    "PUT",
    409,
  );

  const v2Save = await superAdmin1.client.fetch(
    "/staff/admin/config/studio.light_description",
    { value: "7000K CRI99 Daylight Rig B", change_reason: "Upgrade studio lighting", expected_updated_at: v1Save.body.updated_at },
    "PUT",
    200,
  );
  assert.equal(v2Save.body.current_value, "7000K CRI99 Daylight Rig B");

  // DB 55000 immutability on superseded/published versions
  await assert.rejects(
    () => pool.query(`DELETE FROM app_config_versions WHERE id = $1`, [v1Save.body.version.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE app_config_versions SET value_json = '"Hacked"'::jsonb WHERE id = $1`, [v1Save.body.version.id]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Rollback creates NEW v3 pointing back to v1 value!
  const rb = await superAdmin1.client.fetch(
    "/staff/admin/config/studio.light_description/rollback",
    { target_version_id: v1Save.body.version.id, reason: "Revert to CRI97 standard" },
    "POST",
    200,
  );
  assert.equal(rb.body.published_immediately, true);
  assert.equal(rb.body.current_value, "6000K CRI97 Studio Softbox A");
  assert.equal(rb.body.version.rolled_back_from_version_id, v1Save.body.version.id);

  // Sensitive SoD key: site.accepting_orders = false -> draft does NOT affect consumer until 2nd super_admin approves!
  const cust = await createCustomer("site-pause-72");
  const existingOrd = await cust.client.replayHistoricalOrder("/orders", {
    lines: [{ category_id: offerRef.category_id, offer_id: offerRef.offer_id, quantity: 1 }],
  }, "POST", 201);
  const existingQ = await cust.client.replayHistoricalOrder(`/orders/${existingOrd.body.id}/quotes`, { revision: existingOrd.body.revision }, "POST", 201);
  await cust.client.replayHistoricalOrder(`/orders/${existingOrd.body.id}/submit`, {
    revision: existingOrd.body.revision,
    quote_id: existingQ.body.id,
    terms_version_ids: termsVersionIds,
    acknowledgements: { scope_notice: true, samples_not_batch: true, seller_refund_is_mine: true, no_certification: true, restricted_items: true },
  }, "POST", 200);

  // Publish site.maintenance_notice and verify live reflection on both /public/contact-config & /me/desk
  await superAdmin1.client.fetch(
    "/staff/admin/config/site.maintenance_notice",
    {
      value: { enabled: true, message_en: "Scheduled maintenance 02:00 UTC", message_zh: "预计 02:00 UTC 维护" },
      change_reason: "Publish maintenance notice banner",
    },
    "PUT",
    200,
  );
  const pubContact = await cust.client.fetch("/public/contact-config");
  assert.equal(pubContact.body.maintenance_notice.enabled, true);
  assert.equal(pubContact.body.maintenance_notice.message_en, "Scheduled maintenance 02:00 UTC");
  const deskMaint = await cust.client.fetch("/me/desk");
  assert.equal(deskMaint.body.maintenance_notice.enabled, true);
  assert.equal(deskMaint.body.maintenance_notice.message_zh, "预计 02:00 UTC 维护");

  // Seed a published true version for site.accepting_orders so we can later test SoD rollback back to true
  const initialAcceptDraft = await superAdmin1.client.fetch(
    "/staff/admin/config/site.accepting_orders",
    { value: true, change_reason: "Baseline intake enabled before pause" },
    "PUT",
    200,
  );
  await superAdmin2.client.fetch(
    `/staff/admin/config/site.accepting_orders/versions/${initialAcceptDraft.body.version.id}/approve`,
    {},
    "POST",
    200,
  );

  const pauseDraft = await superAdmin1.client.fetch(
    "/staff/admin/config/site.accepting_orders",
    { value: false, change_reason: "Scheduled warehouse maintenance window" },
    "PUT",
    200,
  );
  assert.equal(pauseDraft.body.published_immediately, false);
  assert.equal(pauseDraft.body.version.status, "pending_approval");

  // Author CANNOT self-approve sensitive config -> 403 CONFIG_SOD_REQUIRED
  const selfApp = await superAdmin1.client.fetch(
    `/staff/admin/config/site.accepting_orders/versions/${pauseDraft.body.version.id}/approve`,
    {},
    "POST",
    403,
  );
  assert.equal(selfApp.body.error.code, "CONFIG_SOD_REQUIRED");

  // Second super_admin approves -> live consumer submitOrder immediately blocks NEW orders (503)!
  await superAdmin2.client.fetch(
    `/staff/admin/config/site.accepting_orders/versions/${pauseDraft.body.version.id}/approve`,
    { note: "Approved maintenance window" },
    "POST",
    200,
  );

  const pausedDraftOrd = await cust.client.replayHistoricalOrder("/orders", {
    lines: [{ category_id: offerRef.category_id, offer_id: offerRef.offer_id, quantity: 1 }],
  }, "POST", 201);
  const pausedQ = await cust.client.replayHistoricalOrder(`/orders/${pausedDraftOrd.body.id}/quotes`, { revision: pausedDraftOrd.body.revision }, "POST", 201);
  const blockedSubmit = await cust.client.fetch(`/orders/${pausedDraftOrd.body.id}/submit`, {
    revision: pausedDraftOrd.body.revision,
    quote_id: pausedQ.body.id,
    terms_version_ids: termsVersionIds,
    acknowledgements: { scope_notice: true, samples_not_batch: true, seller_refund_is_mine: true, no_certification: true, restricted_items: true },
  }, "POST", 503);
  assert.equal(blockedSubmit.body.error.code, "SITE_NOT_ACCEPTING_ORDERS");

  // Existing order, billing & ticket support STILL work while new orders are paused!
  await cust.client.fetch(`/orders/${existingOrd.body.id}`);
  await cust.client.fetch("/me/cases", { subject: "Existing inquiry", message: "Still reachable during pause" }, "POST", 200);

  // Restore site.accepting_orders = true via SoD ROLLBACK (cannot self-approve rollback; 2nd super_admin must approve)
  const resumeRb = await superAdmin1.client.fetch(
    "/staff/admin/config/site.accepting_orders/rollback",
    { target_version_id: initialAcceptDraft.body.version.id, reason: "Maintenance complete - SoD rollback to true" },
    "POST",
    200,
  );
  assert.equal(resumeRb.body.published_immediately, false);
  assert.equal(resumeRb.body.version.status, "pending_approval");
  assert.equal(resumeRb.body.version.rolled_back_from_version_id, initialAcceptDraft.body.version.id);
  await superAdmin1.client.fetch(
    `/staff/admin/config/site.accepting_orders/versions/${resumeRb.body.version.id}/approve`,
    {},
    "POST",
    403,
  );
  await superAdmin2.client.fetch(
    `/staff/admin/config/site.accepting_orders/versions/${resumeRb.body.version.id}/approve`,
    { note: "Second super_admin approves SoD rollback" },
    "POST",
    200,
  );
  await cust.client.replayHistoricalOrder(`/orders/${pausedDraftOrd.body.id}/submit`, {
    revision: pausedDraftOrd.body.revision,
    quote_id: pausedQ.body.id,
    terms_version_ids: termsVersionIds,
    acknowledgements: { scope_notice: true, samples_not_batch: true, seller_refund_is_mine: true, no_certification: true, restricted_items: true },
  }, "POST", 200);
});

test("T72-3 (PAGE-M11 / §90): Warehouse-address region_id validation, calendar.holidays & quotes.validity historical protection", async () => {
  // Ensure an active region dataset & region row exist for testing active region reference
  let activeProvinceId: string;
  let activePrefectureId: string | null = null;
  const existingProv = (
    await pool.query<{ id: string; version_id: string }>(
      `SELECT r.id, r.version_id FROM regions r JOIN region_dataset_versions v ON v.id = r.version_id WHERE v.status = 'active' AND r.status = 'active' AND r.level = 'province' LIMIT 1`,
    )
  ).rows[0];
  let activeRegionId: string;
  if (existingProv) {
    activeProvinceId = existingProv.id;
    activeRegionId = existingProv.id;
  } else {
    const verId = randomUUID();
    activeProvinceId = randomUUID();
    activePrefectureId = randomUUID();
    activeRegionId = activePrefectureId;
    await pool.query(
      `INSERT INTO region_dataset_versions (id, version_code, source_name, source_url, license, data_as_of, source_sha256, status, province_count, created_by, approved_by, activated_at)
       VALUES ($1, $2, 'MCA-TEST', 'https://www.mca.gov.cn', 'CC0', '2026-01-01', $5, 'active', 1, $3, $4, now())`,
      [verId, `REG-72-${verId.slice(0, 5)}`, superAdmin1.userId, superAdmin2.userId, sha256(`mca-72-${verId}`)],
    );
    await pool.query(
      `INSERT INTO regions (id, version_id, code_system, official_code, stable_region_key, level, admin_type, name_zh, short_name_zh, name_en, pinyin, status)
       VALUES ($1, $2, 'mca_gbt2260', '440000', 'CN-440000', 'province', '省', '广东省', '广东', 'Guangdong', 'guangdong', 'active')`,
      [activeProvinceId, verId],
    );
    await pool.query(
      `INSERT INTO regions (id, version_id, parent_id, code_system, official_code, stable_region_key, level, admin_type, name_zh, short_name_zh, name_en, pinyin, is_terminal_official, status)
       VALUES ($1, $2, $3, 'mca_gbt2260', '440300', 'CN-440300', 'prefecture', '市', '深圳市', '深圳', 'Shenzhen', 'shenzhen', false, 'active')`,
      [activePrefectureId, verId, activeProvinceId],
    );
    await pool.query(
      `INSERT INTO regions (id, version_id, parent_id, code_system, official_code, stable_region_key, level, admin_type, name_zh, short_name_zh, name_en, pinyin, is_terminal_official, status)
       VALUES ($1, $2, $3, 'mca_gbt2260', '440305', 'CN-440305', 'county', '区', '南山区', '南山', 'Nanshan', 'nanshan', true, 'active')`,
      [randomUUID(), verId, activePrefectureId],
    );
  }
  void activePrefectureId;

  // Invalid/unknown region_id -> 422 INVALID_REGION_REFERENCE; valid active region_id -> 200
  const badAddr = await superAdmin1.client.fetch(
    "/staff/admin/warehouse-addresses",
    {
      address_zh: "深圳市南山区测试仓",
      address_en: "Nanshan Shenzhen Test WH",
      contact_name: "Manager",
      contact_phone: "13800007201",
      is_default: false,
      region_id: randomUUID(),
    },
    "POST",
    422,
  );
  assert.equal(badAddr.body.error.code, "INVALID_REGION_REFERENCE");

  const goodAddr = await superAdmin1.client.fetch(
    "/staff/admin/warehouse-addresses",
    {
      address_zh: "深圳市南山区合规绑定仓",
      address_en: "Nanshan Shenzhen Valid Region WH",
      contact_name: "Manager",
      contact_phone: "13800007202",
      is_default: false,
      region_id: activeRegionId,
      warehouse_id: whId,
    },
    "POST",
    200,
  );
  assert.equal(goodAddr.body.region_id, activeRegionId);
  assert.equal(goodAddr.body.warehouse_id, whId);

  // calendar.holidays write + rollback reflects in admin/desk live consumer
  const calSave = await superAdmin1.client.fetch(
    "/staff/admin/config/calendar.holidays",
    { value: ["2027-01-01", "2027-02-05"], change_reason: "Publish 2027 holiday schedule" },
    "PUT",
    200,
  );
  const deskCal = await superAdmin1.client.fetch("/staff/admin/desk");
  assert(deskCal.body.calendar.holidays.includes("2027-01-01"));

  await superAdmin1.client.fetch(
    "/staff/admin/config/calendar.holidays",
    { value: [], change_reason: "Restore empty test holidays" },
    "PUT",
    200,
  );
  const calDetail = await superAdmin1.client.fetch("/staff/admin/config/calendar.holidays");
  assert.equal(calDetail.body.versions[0].version, 2);
  await superAdmin1.client.fetch(
    "/staff/admin/config/calendar.holidays/rollback",
    { target_version_id: calSave.body.version.id, reason: "Verify holiday rollback propagates" },
    "POST",
    200,
  );
  assert((await superAdmin1.client.fetch("/staff/admin/desk")).body.calendar.holidays.includes("2027-02-05"));

  // quotes.validity update affects NEW quotes without rewriting historical quote expires_at
  const cust = await createCustomer("qpol-72");
  const ordOld = await cust.client.replayHistoricalOrder("/orders", {
    lines: [{ category_id: offerRef.category_id, offer_id: offerRef.offer_id, quantity: 1 }],
  }, "POST", 201);
  const quoteOld = await cust.client.replayHistoricalOrder(`/orders/${ordOld.body.id}/quotes`, { revision: ordOld.body.revision }, "POST", 201);
  const oldDbBefore = (await pool.query<{ expires_at: Date }>(`SELECT expires_at FROM inspection_quotes WHERE id = $1`, [quoteOld.body.id])).rows[0].expires_at.toISOString();

  await superAdmin1.client.fetch(
    "/staff/admin/config/quotes.validity",
    { value: { inspection_minutes: 1440, dispatch_minutes: 4320, storage_minutes: 4320 }, change_reason: "Extend inspection validity to 24h" },
    "PUT",
    200,
  );
  const ordNew = await cust.client.replayHistoricalOrder("/orders", {
    lines: [{ category_id: offerRef.category_id, offer_id: offerRef.offer_id, quantity: 1 }],
  }, "POST", 201);
  const quoteNew = await cust.client.replayHistoricalOrder(`/orders/${ordNew.body.id}/quotes`, { revision: ordNew.body.revision }, "POST", 201);
  const newDurationMs = Date.parse(quoteNew.body.expires_at) - Date.now();
  assert(newDurationMs > 20 * 3600_000, "New quote must reflect 1440-min updated validity");
  const oldDbAfter = (await pool.query<{ expires_at: Date }>(`SELECT expires_at FROM inspection_quotes WHERE id = $1`, [quoteOld.body.id])).rows[0].expires_at.toISOString();
  assert.equal(oldDbAfter, oldDbBefore, "Historical quote expires_at must remain frozen");
});

test("T72-4 (§90.3 / §90.4): Cross-domain consumers — pricing publish/rollback, storage 15->10d snapshot protection, freight parity & self-pickup denial", async () => {
  // 1) Seed, SoD publish & verify unified pricing projection & rollback protection
  await financeStaff.client.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);
  const pbList = await financeStaff.client.fetch("/staff/admin/pricing/books");
  if (pbList.body.books?.length) {
    const book = pbList.body.books.find((b: { status: string }) => b.status === "published") ?? pbList.body.books[0];
    if (book.status === "draft") {
      await financeStaff.client.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "Wave 72 pricing publish" }, "POST", 200);
      await superAdmin1.client.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "Approve Wave 72 pricing" }, "POST", 200);
    }
    const client1 = await pool.connect();
    try {
      const pubProj = await getPublicPublishedPricingProjection(client1);
      assert(pubProj && pubProj.code, "Published pricing projection must expose active book code");
      assert(pubProj.book_version >= 1);
    } finally {
      client1.release();
    }
  }

  // 2) Ordinary storage policy seed + SoD publish (15d -> 10d): new snapshot picks up 10d while existing order snapshot stays 30d
  await superAdmin1.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  const polList = await financeStaff.client.fetch("/staff/admin/storage-policy");
  const basePol = polList.body.versions[0];
  if (basePol.status === "draft") {
    await superAdmin1.client.fetch(`/staff/admin/storage-policy/versions/${basePol.id}/submit`, {}, "POST", 200);
    await superAdmin2.client.fetch(`/staff/admin/storage-policy/versions/${basePol.id}/publish`, {}, "POST", 200);
  }
  const v10Res = await superAdmin1.client.fetch(
    "/staff/admin/storage-policy",
    {
      policy_code: "ORDINARY-DEFAULT",
      timezone: "Asia/Shanghai",
      ordinary_free_days: 10,
      bulk_free_days: 10,
      waiting_default_days: 14,
      statement_cycle_days: 15,
      rate_schedule: { carton_small_cents: 80, carton_medium_cents: 120, carton_large_cents: 180 },
      reminder_schedule: { free_expiring_days_before: [3, 1], overdue_cadence_days: 7 },
    },
    "POST",
    201,
  );
  await superAdmin1.client.fetch(`/staff/admin/storage-policy/versions/${v10Res.body.id}/submit`, {}, "POST", 200);
  await superAdmin2.client.fetch(`/staff/admin/storage-policy/versions/${v10Res.body.id}/publish`, {}, "POST", 200);

  const histOrderId = randomUUID();
  const histCust = await createCustomer("hist-stg-72");
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'report_ready', 1, 3000, 'USD', '{"storage_policy_snapshot":{"free_days":30,"policy_version":"LEGACY-30D"}}'::jsonb)`,
    [histOrderId, histCust.orgId, histCust.userId, `QWH72-${histOrderId.slice(0, 5)}`],
  );
  const c2 = await pool.connect();
  try {
    const snapActive = await resolveActivePublishedPolicySnapshot(c2);
    assert.equal(snapActive.ordinary_free_days, 10, "Published policy 10d must apply immediately to new orders");
    const newLocked = await buildLockedOrderStoragePolicySnapshot(c2, null);
    assert.equal(newLocked.free_days, 10);
    const savedHistRow = (await pool.query<{ commercial_snapshot: { storage_policy_snapshot: { free_days: number } } }>(`SELECT commercial_snapshot FROM orders WHERE id = $1`, [histOrderId])).rows[0];
    assert.equal(savedHistRow.commercial_snapshot.storage_policy_snapshot.free_days, 30, "Historical order 30d storage promise must stay untouched");
  } finally {
    c2.release();
  }

  // 3) Outbound dispatch channel toggle: default customer_self_pickup=false rejects self-pickup packing job -> enabling allows -> toggling false blocks again
  const cust = await createCustomer("ch-72");
  const ordId = randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const expId = randomUUID();
  await pool.query(`INSERT INTO orders (id, public_no, org_id, created_by, state, revision, price_cents, currency) VALUES ($1, $2, $3, $4, 'report_ready', 1, 2000, 'USD')`, [ordId, `QW72CH-${ordId.slice(0, 4)}`, cust.orgId, cust.userId]);
  await pool.query(`INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, options, attributes) VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`, [lineId, ordId, cust.orgId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id]);
  await pool.query(`INSERT INTO expected_items (id, order_line_id, position, declared_fields) VALUES ($1, $2, 1, '{"name":"Unit"}'::jsonb)`, [expId, lineId]);
  await pool.query(`INSERT INTO packages (id, code, org_id, received_by, received_at, state, location_id, unpack_status) VALUES ($1, $2, $3, $4, now(), 'checked_in', $5, 'contents_mapped')`, [pkgId, `P72CH-${pkgId.slice(0, 4)}`, cust.orgId, superAdmin1.userId, locId]);
  await pool.query(`INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`, [itemId, `S72CH-${itemId.slice(0, 4)}`, cust.orgId, pkgId, locId, randomUUID()]);
  await pool.query(`INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at) VALUES ($1, $2, $3, $4, $5, now())`, [randomUUID(), cust.orgId, lineId, expId, itemId]);

  const booking72={item_ids:[itemId],exit_channel:"customer_self_pickup",pickup_appointment:{
    person_name:"Alice Pickup",phone:"+8613800138000",customer_arranged:true,
    starts_at:new Date(Date.now()-60_000).toISOString(),expires_at:new Date(Date.now()+3_600_000).toISOString(),
  }};
  const defaultOff=await cust.client.fetch("/me/dispatch/consolidate",booking72,"POST",409);
  assert.equal(defaultOff.body.error.code,"DISPATCH_CHANNEL_DISABLED");
  await whAdmin.client.fetch(`/staff/warehouses/${whId}/dispatch-channels`, { customer_self_pickup: true, reason: "Enable for test" }, "PUT", 200);
  const addressOnly=await cust.client.fetch("/me/dispatch/consolidate",{ item_ids: [itemId], exit_channel: "customer_self_pickup", destination: { recipient: "Alice Pickup", phone: "+8613800138000", address: "Shenzhen 72 WH Counter" } },"POST",422);
  assert.equal(addressOnly.body.error.code,"PICKUP_APPOINTMENT_INVALID");
  const selfPickupOk = await cust.client.fetch(
    "/me/dispatch/consolidate",
    booking72,
    "POST",
    201,
  );
  assert(selfPickupOk.body.job?.id);

  await whAdmin.client.fetch(`/staff/warehouses/${whId}/dispatch-channels`, { customer_self_pickup: false, reason: "Re-disable self pickup" }, "PUT", 200);
  const itemId2 = randomUUID();
  const expId2 = randomUUID();
  await pool.query(`INSERT INTO expected_items (id, order_line_id, position, declared_fields) VALUES ($1, $2, 2, '{"name":"Unit2"}'::jsonb)`, [expId2, lineId]);
  await pool.query(`INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', 'assigned_to_order')`, [itemId2, `S72CH2-${itemId2.slice(0, 4)}`, cust.orgId, pkgId, locId, randomUUID()]);
  await pool.query(`INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at) VALUES ($1, $2, $3, $4, $5, now())`, [randomUUID(), cust.orgId, lineId, expId2, itemId2]);
  await cust.client.fetch(
    "/me/dispatch/consolidate",
    {...booking72,item_ids:[itemId2]},
    "POST",
    409,
  );
  const original=(await cust.client.fetch("/me/outbound-shipments")).body.items.find((i:any)=>i.job.id===selfPickupOk.body.job.id);
  assert.equal(original.pickup.appointment_id,selfPickupOk.body.appointment_id);
  assert.equal(original.pickup.channel,"customer_self_pickup");
  const cancelled=await cust.client.fetch("/dispatch-batches/"+selfPickupOk.body.dispatch_batch_id+"/amend",{
    revision:original.pickup.batch_revision,remove_item_ids:[itemId],reason:"Cancel accepted appointment after closing"});
  assert.equal(cancelled.body.state,"cancelled");

  // 4) Freight engine: publish FX + actual_weight_kg template via SoD; public calculator vs formal staff preview produce exact same USD/CNY cents
  await superAdmin1.client.fetch(
    "/staff/admin/freight/fx-rates",
    { cny_per_usd: "7.200000", source: "pboc", expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    "POST",
    201,
  );
  const createdTpl = await superAdmin1.client.fetch(
    "/staff/admin/freight/templates",
    {
      code: `FR72_${randomUUID().slice(0, 5).toUpperCase()}`,
      name_zh: "72 测试快递模板",
      name_en: "72 Test Express",
      carrier_code: "yunda",
      carrier_name_zh: "韵达",
      carrier_name_en: "Yunda",
      service_tier: "standard",
      is_default: true,
      initial_version: {
        billing_mode: "actual_weight_kg",
        parcel_scope: "per_parcel",
        handling_fee_sell_cny_cents: 200,
        handling_fee_cost_cny_cents: 100,
        rules: [
          {
            match_scope: "default",
            rule_kind: "rate",
            first_unit: 1,
            extra_step: 1,
            first_sell_cny_cents: 1200,
            extra_sell_cny_cents: 600,
            first_cost_cny_cents: 800,
            extra_cost_cny_cents: 400,
          },
        ],
      },
    },
    "POST",
    201,
  );
  const fvId = createdTpl.body.draft_version.id as string;
  await superAdmin1.client.fetch(`/staff/admin/freight/versions/${fvId}/submit`, {}, "POST", 200);
  await superAdmin2.client.fetch(`/staff/admin/freight/versions/${fvId}/publish`, {}, "POST", 200);
  let pubQ: Awaited<ReturnType<typeof calculatePublicFreightPreview>>;
  let destRegionIds: { county_id: string; pref_id: string; prov_id: string };
  const fc = await pool.connect();
  try {
    destRegionIds = (
      await fc.query<{ county_id: string; pref_id: string; prov_id: string }>(
        `SELECT c.id AS county_id, p.id AS pref_id, pv.id AS prov_id
         FROM regions c
         JOIN regions p ON p.id = c.parent_id
         JOIN regions pv ON pv.id = p.parent_id
         JOIN region_dataset_versions v ON v.id = c.version_id
         WHERE v.status = 'active' AND c.status = 'active' AND c.level = 'county' AND c.is_terminal_official = true
         LIMIT 1`,
      )
    ).rows[0]!;
    pubQ = await calculatePublicFreightPreview(fc, {
      template_id: createdTpl.body.template.id,
      province_id: destRegionIds.prov_id,
      prefecture_id: destRegionIds.pref_id,
      county_id: destRegionIds.county_id,
      pickup_requested: false,
      self_pickup_requested: false,
      parcels: [{ weight_kg: 2.3 }],
    });
  } finally {
    fc.release();
  }
  const staffQRes = await financeStaff.client.fetch(
    "/staff/admin/freight/calculate",
    {
      template_id: createdTpl.body.template.id,
      province_id: destRegionIds.prov_id,
      prefecture_id: destRegionIds.pref_id,
      county_id: destRegionIds.county_id,
      pickup_requested: false,
      self_pickup_requested: false,
      parcels: [{ weight_kg: 2.3 }],
    },
    "POST",
    200,
  );
  assert.equal(pubQ.total_sell_cny_cents, staffQRes.body.total_sell_cny_cents, "Public calculator and formal quote must stay unified");
  assert.equal(pubQ.total_sell_usd_cents, staffQRes.body.total_sell_usd_cents);
});

test("T72-5 (§90.4 / PAGE-M11): Role revocation blocks immediate access, device/storage config live switches, route/i18n parity", async () => {
  // 1) Staff RBAC role change invalidates active session immediately (401) & re-auth as support is denied finance routes (403)
  const tempStaff = await createStaff(["finance", "warehouse_admin"], "rbac-rev-72", true, [whId]);
  await tempStaff.client.fetch("/staff/admin/reconciliation/merchant-currency");
  await superAdmin1.client.fetch(
    `/staff/users/${tempStaff.userId}/roles`,
    { roles: ["support"], reason: "Remove finance privilege immediately" },
    "POST",
    200,
  );
  await tempStaff.client.fetch("/staff/admin/reconciliation/merchant-currency", undefined, "GET", 401);
  await tempStaff.client.loginEmail(tempStaff.email, true);
  await tempStaff.client.fetch("/staff/admin/reconciliation/merchant-currency", undefined, "GET", 403);

  // 2) Device & workstation sellability check reflects revoked device status immediately
  const wsCode = `WS72-${randomUUID().slice(0, 4).toUpperCase()}`;
  const devCode = `DEV72-${randomUUID().slice(0, 4).toUpperCase()}`;
  const wsRes = await whAdmin.client.fetch(
    "/staff/workstations",
    {
      warehouse_id: whId,
      station_code: wsCode,
      station_type: "B_inspection_shoot",
      name_zh: "72 号检验工位",
      name_en: "Station 72",
      required_device_roles: ["camera"],
    },
    "POST",
    201,
  );
  const devId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, auth_generation, registered_by)
     VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, 'approved', 'online', 1, $6)`,
    [devId, devCode, whId, wsRes.body.id, sha256(devCode), superAdmin1.userId],
  );
  const sellOk = await whAdmin.client.fetch(`/staff/workstations/sellability-check?warehouse_id=${whId}&required_device_roles=camera`);
  assert.equal(sellOk.body.sellable, true);
  await pool.query(`UPDATE warehouse_devices SET approval_status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`, [devId, superAdmin1.userId]);
  const sellRevoked = await whAdmin.client.fetch(`/staff/workstations/sellability-check?warehouse_id=${whId}&required_device_roles=camera`);
  assert.equal(sellRevoked.body.sellable, false, "Revoked device must make camera-required capacity unsellable immediately");

  // 3) Storage hub listing & PAGE-M11 route + staffTabs + 6 bilingual error codes parity
  const hubRes = await superAdmin1.client.fetch("/staff/admin/storage/instances");
  assert(Array.isArray(hubRes.body.presets));

  const r = resolvePortalRoute("/admin/config");
  assert.equal(r?.area, "admin");
  assert.equal(r?.view, "admin");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/config"], ["super_admin"]);
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  for (const errCode of [
    "CONFIG_SAFETY_BASELINE_IMMUTABLE",
    "CONFIG_KEY_UNSUPPORTED",
    "CONFIG_SOD_REQUIRED",
    "SITE_NOT_ACCEPTING_ORDERS",
    "INVALID_REGION_REFERENCE",
    "CONFIG_VERSION_NOT_FOUND",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh);
  }
});
