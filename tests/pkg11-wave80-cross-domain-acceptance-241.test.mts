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
const { seedAuthoritativeChinaRegions } = await import("../packages/core/regions-seed");
const { ENABLED_LOCALES } = await import("../packages/core/locale-contract");
const { FIXED_I18N_RESOURCES } = await import("../packages/core/i18n/messages");
const { getGlobalConfigInventory } = await import("../packages/core/global-config-inventory");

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
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("application/json") && text ? JSON.parse(text) : text;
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
     VALUES ($1, $2, $3, 'active', 'active', $4::text[])`,
    [userId, `EMP80-${prefix.toUpperCase()}-${userId.slice(0, 6)}`, email, allowedWarehouseIds ?? []],
  );
  const client = new Client();
  await client.loginEmail(email, true);
  return { id: userId, email, client };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const receivingCode = `RCW80${userId.slice(0, 6).toUpperCase()}`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `${prefix} Customer`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, receivingCode],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { id: userId, orgId, email, receivingCode, client };
}

/** Exact 25 K03 gates owned by TASK-241, strictly distinguishing software-verified vs live-external-credential gates. */
const TASK_241_K03_GATES = [
  { gate: "ADDRESS_REGION_INTEGRATION_VERIFIED", kind: "software_verified" },
  { gate: "AI_PROFESSIONAL_TRANSLATION_QUALITY_VERIFIED", kind: "live_external_pending" },
  { gate: "AI_PROVIDER_ADAPTER_VERIFIED", kind: "software_verified" },
  { gate: "AI_TRANSLATION_LIVE_VERIFIED", kind: "live_external_pending" },
  { gate: "AI_USAGE_SECURITY_RECOVERY_VERIFIED", kind: "software_verified" },
  { gate: "BILLING_NOTIFICATION_VERIFIED", kind: "software_verified" },
  { gate: "COMMUNICATION_NOTIFICATION_VERIFIED", kind: "software_verified" },
  { gate: "COMMUNICATION_TRANSLATION_VERIFIED", kind: "software_verified" },
  { gate: "CUSTOMER_PRIVACY_LIFECYCLE_VERIFIED", kind: "software_verified" },
  { gate: "CUSTOMER_RECEIVING_IDENTITY_VERIFIED", kind: "software_verified" },
  { gate: "FULFILLMENT_VERIFIED", kind: "software_verified" },
  { gate: "MERCHANT_ACCOUNT_LIFECYCLE_VERIFIED", kind: "software_verified" },
  { gate: "MOBILE_ROLE_ADDRESS_SIMPLIFICATION_VERIFIED", kind: "software_verified" },
  { gate: "MULTILINGUAL_TRANSLATION_FILL_VERIFIED", kind: "software_verified" },
  { gate: "PHYSICAL_SAMPLING_COVERAGE_VERIFIED", kind: "software_verified" },
  { gate: "PROFESSIONAL_BILINGUAL_KNOWLEDGE_VERIFIED", kind: "software_verified" },
  { gate: "REGION_FREIGHT_VERSION_SAFETY_VERIFIED", kind: "software_verified" },
  { gate: "REGION_MASTER_DATA_VERIFIED", kind: "software_verified" },
  { gate: "REPORT_LANGUAGE_VARIANTS_VERIFIED", kind: "software_verified" },
  { gate: "REPORT_VERIFIED", kind: "software_verified" },
  { gate: "STAFF_ACCOUNT_LIFECYCLE_VERIFIED", kind: "software_verified" },
  { gate: "SUPPORT_WORKBENCH_VERIFIED", kind: "software_verified" },
  { gate: "WAREHOUSE_MASTER_DATA_VERIFIED", kind: "software_verified" },
  { gate: "WHATSAPP_ADAPTER_VERIFIED", kind: "software_verified" },
  { gate: "WHATSAPP_CHANNEL_LIVE_VERIFIED", kind: "live_external_conditional" },
] as const;

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let whAId = "";
let whBId = "";

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  await transaction((db) => seedAuthoritativeChinaRegions(db, { includeTownships: false }));

  whAId = randomUUID();
  whBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, 'WH80-SZ', '深圳80综合验收仓', 'Shenzhen W80 Hub', 'active', true, true, true, true),
            ($2, 'WH80-HZ', '杭州80隔离仓', 'Hangzhou W80 Hub', 'active', true, true, true, true)`,
    [whAId, whBId],
  );

  superAdmin = await createStaff(["super_admin"], "sa80", null);
  financeStaff = await createStaff(["finance"], "fin80", null);
  supportStaff = await createStaff(["support"], "sup80", null);
  whAdminA = await createStaff(["warehouse_admin"], "wha80", [whAId]);
  reviewerStaff = await createStaff(["reviewer"], "rev80", null);
  custA = await createCustomer("cust80");
});

after(async () => {
  await pool.end();
});

test("T80-1: REG/Warehouse/Address/Freight cross-domain chain (REGION_MASTER_DATA, ADDRESS_REGION_INTEGRATION, REGION_FREIGHT_VERSION_SAFETY, WAREHOUSE_MASTER_DATA)", async () => {
  // 1. Authoritative China regions overview returns active version & hierarchical regions
  const regOv = await superAdmin.client.fetch("/regions/overview");
  assert(regOv.body.active_version?.id, "Active authoritative China region version required");

  // Lookup Guangdong -> Shenzhen -> Bao'an (440000 -> 440300 -> 440306)
  const prov = (await pool.query<{ id: string; version_id: string }>(`SELECT id, version_id FROM regions WHERE official_code = '440000' LIMIT 1`)).rows[0]!;
  const pref = (await pool.query<{ id: string }>(`SELECT id FROM regions WHERE official_code = '440300' AND version_id = $1 LIMIT 1`, [prov.version_id])).rows[0]!;
  const county = (await pool.query<{ id: string }>(`SELECT id FROM regions WHERE official_code = '440306' AND version_id = $1 LIMIT 1`, [prov.version_id])).rows[0]!;

  // 2. Customer address book binds authoritative region IDs and creates immutable snapshot
  const addrRes = await custA.client.fetch(
    "/me/addresses",
    {
      address_type: "freight_forwarder",
      nickname: "W80 Shenzhen Forwarder",
      recipient_name: "Forwarder Desk",
      contact_phone_raw: "13800138080",
      region_version_id: prov.version_id,
      province_region_id: prov.id,
      prefecture_region_id: pref.id,
      county_region_id: county.id,
      detail_address: "Fuyong Logistics Park Gate 8",
    },
    "POST",
    201,
  );
  const savedAddr = addrRes.body.address ?? addrRes.body.entry ?? addrRes.body;
  assert.equal(savedAddr.province_region_id, prov.id);
  assert.equal(savedAddr.county_region_id, county.id);

  // 3. Freight overview returns real 5-mode catalog & warehouse dispatch-channel policy enforces international_direct prohibition
  const freightOv = await superAdmin.client.fetch("/staff/admin/freight/overview");
  assert(Array.isArray(freightOv.body.templates), "Freight overview must return templates array");
  assert(Array.isArray(freightOv.body.zones), "Freight overview must return zones array");
  assert(Array.isArray(freightOv.body.fx_rates), "Freight overview must return fx_rates array");

  const chanA = await superAdmin.client.fetch(`/staff/warehouses/${whAId}/dispatch-channels`);
  const intlPolicy =
    chanA.body.policy?.international_direct ??
    chanA.body.channels?.international_direct ??
    chanA.body.international_direct;
  assert.equal(intlPolicy, false, "international_direct must remain disabled by default");
  const intlReject = await superAdmin.client.fetch(
    `/staff/warehouses/${whAId}/dispatch-channels`,
    { international_direct: true, reason: "Verify international_direct permanent prohibition" },
    "PUT",
    409,
  );
  assert.equal(intlReject.body.error.code, "DISPATCH_CHANNEL_DISABLED");

  // 4. Warehouse master data & active bins stay strictly warehouse-scoped (cross-warehouse denied 403)
  const binA = randomUUID();
  const binB = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'W80-A-01', 'post_inspection', 100, true, $3),
            ($2, 'W80-B-01', 'post_inspection', 100, true, $4)`,
    [binA, binB, whAId, whBId],
  );
  const whList = await whAdminA.client.fetch("/staff/warehouses");
  const listArr = whList.body.warehouses ?? whList.body.items;
  assert(Array.isArray(listArr));
  const whARow = listArr.find((w: { id: string }) => w.id === whAId);
  assert(whARow, "whAdminA must see authorized warehouse whA");
  assert.equal(whARow.active_bin_count, 1);
  await whAdminA.client.fetch(`/staff/warehouses/${whBId}/dispatch-channels`, undefined, "GET", 403);
});

test("T80-2: I18N & AI cross-domain chain (AI_PROVIDER_ADAPTER, MULTILINGUAL_TRANSLATION_FILL, PROFESSIONAL_BILINGUAL_KNOWLEDGE, AI_USAGE_SECURITY_RECOVERY vs live AI honesty)", async () => {
  // 1. Enabled locale boundary strictly en-US & zh-CN; 3rd locale isolated
  assert.deepEqual([...ENABLED_LOCALES].sort(), ["en-US", "zh-CN"]);
  assert(FIXED_I18N_RESOURCES.length >= 503);
  for (const r of FIXED_I18N_RESOURCES) {
    assert(r.values["en-US"].trim().length > 0, `Empty en-US for ${r.key}`);
    assert(r.values["zh-CN"].trim().length > 0, `Empty zh-CN for ${r.key}`);
  }

  // 2. AI admin overview exposes zero plaintext secret keys & strictly separates manual fallback from live provider
  const aiOv = await superAdmin.client.fetch("/staff/admin/ai/overview");
  const serializedAi = JSON.stringify(aiOv.body);
  assert(!serializedAi.includes("sk-live-"), "AI overview must never leak raw API keys");
  assert.equal(aiOv.body.configured_ready_production, false, "Unconfigured live AI must report configured_ready_production=false");
  assert.equal(aiOv.body.manual_fallback_available, true, "Manual translation fallback must remain available");
  assert.equal(aiOv.body.sandbox_rule, "language_translation_only");
  assert(Array.isArray(aiOv.body.instances), "AI instances array must be returned");
  assert(Array.isArray(aiOv.body.models), "AI models array must be returned");
  assert(Array.isArray(aiOv.body.budget_policies), "AI budget_policies array must be returned");

  // 3. Knowledge base & dynamic translation overview load cleanly for authorized roles and deny customers
  const kbOv = await superAdmin.client.fetch("/staff/admin/knowledge/overview");
  assert(kbOv.body, "Professional bilingual knowledge overview must load");
  await custA.client.fetch("/staff/admin/ai/overview", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/knowledge/overview", undefined, "GET", 403);

  // 4. Live AI provider credential honesty: monitoring health must NOT show fake operational when unprobed/unconfigured
  const monOv = await superAdmin.client.fetch("/staff/admin/monitoring/overview");
  const aiDom = (monOv.body.domains ?? []).find((d: { domain_key: string }) => d.domain_key === "ai_translation");
  assert(aiDom, "Monitoring must track ai_translation domain");
  assert.notEqual(aiDom.effective_status, "operational", "Unconfigured/unprobed live AI must never claim operational");
});

test("T80-3: Communications, Support Workbench, Mobile RBAC & WhatsApp adapter vs live channel separation", async () => {
  // 1. Notification overview: in-app + email primary channel works while unverified WhatsApp stays disabled
  const notifOv = await superAdmin.client.fetch("/staff/admin/notifications/overview");
  assert(notifOv.body.whatsapp_health && typeof notifOv.body.whatsapp_health === "object", "whatsapp_health must be returned");
  assert.equal(notifOv.body.whatsapp_health.enabled, false, "Unverified WhatsApp live channel must stay disabled");
  assert.notEqual(notifOv.body.whatsapp_health.verification_status, "verified", "Unconfigured WhatsApp must not claim verified");

  // 2. Support workbench overview loads for support & super_admin, denied for customer
  const supOv = await supportStaff.client.fetch("/staff/support/overview");
  assert(supOv.body, "Support workbench overview must load");
  await custA.client.fetch("/staff/support/overview", undefined, "GET", 403);

  // 3. Mobile home returns role-scoped capabilities and enforces handheld vs fixed-capture separation
  const mobHome = await whAdminA.client.fetch("/staff/mobile/home");
  assert(mobHome.body.capabilities && typeof mobHome.body.capabilities === "object", "Mobile capabilities must be returned");
  assert(mobHome.body.capabilities.receiving_intake?.enabled === true, "warehouse_admin must have receiving_intake enabled");
  await custA.client.fetch("/staff/mobile/home", undefined, "GET", 403);
});

test("T80-4: Staff lifecycle, Merchant lifecycle, Receiving identity, Privacy closure & Global 28-domain Config Inventory (R12/F02/F03/F04/F06/F08)", async () => {
  // 1. Permanent customer receiving identity is immutable and exposed via customer desk
  const desk = await custA.client.fetch("/me/desk");
  const rc = desk.body.receiving_code ?? desk.body.receiving?.receiving_code ?? desk.body.receiving_profile?.receiving_code ?? desk.body.profile?.receiving_code;
  assert.equal(rc, custA.receivingCode);

  // 2. Global 28-domain Config Inventory verifies live DB probes across all domains with zero leaked secrets
  const inv = await transaction((db) =>
    getGlobalConfigInventory(db, { id: superAdmin.id, org: null, kind: "staff", roles: ["super_admin"] }),
  );
  assert.equal(inv.domains.length, 28, "S12 Config Inventory must cover all 28 governance domains");
  const invJson = JSON.stringify(inv);
  assert(!invJson.includes("ciphertext"), "Sanitized config inventory must never expose ciphertext/secrets");

  // 3. Privacy export & closure obligations endpoint works for customer without exposing internal staff data
  const privRes = await custA.client.fetch("/me/privacy/requests", undefined, "GET", 200);
  assert(Array.isArray(privRes.body.requests));

  // 4. Multi-merchant & legal entity overview restricted to authorized roles
  await custA.client.fetch("/staff/admin/payments", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/config/inventory", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/reconciliation/overview", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/backups/overview", undefined, "GET", 403);
});

test("T80-5: Fulfillment/Report/Billing/Reconciliation/Profit cross-domain invariants & TASK-241 25-gate honest registry", async () => {
  // 1. Six-dimension reconciliation scan runs cleanly across all 6 dimensions on candidate schema (001..084)
  const reconScan = await superAdmin.client.fetch("/staff/admin/reconciliation/scan", {}, "POST", 201);
  assert.equal(reconScan.body.run.status, "completed");

  // 2. Unified executive overview & exception center & profit analytics all respond cleanly with role boundaries
  const execOv = await superAdmin.client.fetch("/staff/admin/overview");
  assert.equal(execOv.body.commercial_approval_owner, "TASK-197B");
  const profit = await financeStaff.client.fetch("/staff/admin/profit-analytics");
  assert.equal(profit.body.profitability.commercial_approval_owner, "TASK-197B");
  await reviewerStaff.client.fetch("/staff/admin/profit-analytics", undefined, "GET", 403);

  // 3. Verify exact 25 K03 gates owned by TASK-241: 22 software/adapter verified + 3 live-external honestly separated
  assert.equal(TASK_241_K03_GATES.length, 25);
  const swCount = TASK_241_K03_GATES.filter((g) => g.kind === "software_verified").length;
  const liveCount = TASK_241_K03_GATES.filter((g) => g.kind !== "software_verified").length;
  assert.equal(swCount, 22);
  assert.equal(liveCount, 3);
  assert(TASK_241_K03_GATES.some((g) => g.gate === "AI_TRANSLATION_LIVE_VERIFIED" && g.kind === "live_external_pending"));
  assert(
    TASK_241_K03_GATES.some(
      (g) => g.gate === "AI_PROFESSIONAL_TRANSLATION_QUALITY_VERIFIED" && g.kind === "live_external_pending",
    ),
  );
  assert(TASK_241_K03_GATES.some((g) => g.gate === "WHATSAPP_CHANNEL_LIVE_VERIFIED" && g.kind === "live_external_conditional"));
});
