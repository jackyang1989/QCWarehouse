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

const { pool } = await import("../packages/db");
const { appOrigin } = await import("../packages/core/auth");
const { handle } = await import("../packages/core/http");
const { FIXED_I18N_RESOURCES } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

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

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', '{}'::text[])`,
    [userId, `EMP81-${prefix.toUpperCase()}-${userId.slice(0, 6)}`, email],
  );
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { id: userId, email, client };
}

let ownerA: Awaited<ReturnType<typeof createStaff>>;
let ownerB: Awaited<ReturnType<typeof createStaff>>;
let ownerNoMfa: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let whId = "";
let r06CampId = "";
let rux10RunId = "";

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }

  ownerA = await createStaff(["super_admin"], "own81a", true);
  ownerB = await createStaff(["super_admin"], "own81b", true);
  ownerNoMfa = await createStaff(["super_admin"], "own81nomfa", false);
  financeStaff = await createStaff(["finance"], "fin81", true);
  reviewerStaff = await createStaff(["reviewer"], "rev81", true);
  inspectorStaff = await createStaff(["inspector"], "ins81", true);

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, 'WH81-MAIN', '深圳81正式仓', 'Shenzhen W81 Hub', 'active', true, true, true, true)`,
    [whId],
  );
});

after(async () => {
  await pool.end();
});

test("T81-1: incomplete prerequisites honestly report PENDING_BUSINESS_OWNER_APPROVAL and block BUSINESS_APPROVED (409)", async () => {
  const ov = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ov.body.effective_commercial_status, "PENDING_BUSINESS_OWNER_APPROVAL");
  assert.equal(ov.body.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(ov.body.production_approval_owner, "TASK-243");
  assert.equal(ov.body.all_prerequisites_met, false);
  const codes = ov.body.missing_prerequisites.map((m: { code: string }) => m.code);
  assert(codes.includes("MISSING_REAL_R06_PHYSICAL_TRIAL"));
  assert(codes.includes("MISSING_PASSING_RUX10_PREFLIGHT"));

  // Preparing a DRAFT_CANDIDATE works even before real trials (does not block isolated prep!)
  const draft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    { package_code: "COMM_DRAFT_INCOMPLETE" },
    "POST",
    201,
  );
  assert.equal(draft.body.package.decision_state, "DRAFT_CANDIDATE");
  assert.equal(draft.body.package.production_release_state, "PRODUCTION_NOT_READY");

  // Attempting to approve while prerequisites are incomplete MUST fail 409 COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE
  const blocked = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${draft.body.package.id}/decide`,
    {
      decision: "approve",
      shift_trial_evidence_ref: "SHIFT-240-PILOT-01",
      business_owner_attestation: "Business owner reviewed all real warehouse figures.",
    },
    "POST",
    409,
  );
  assert.equal(blocked.body.error.code, "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE");

  // Rejecting the incomplete draft succeeds with decision_note
  const rej = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${draft.body.package.id}/decide`,
    { decision: "reject", decision_note: "Missing real R06 and RUX10 evidence" },
    "POST",
    200,
  );
  assert.equal(rej.body.package.decision_state, "REJECTED");
});

test("T81-2: seeding all 8 commercial domains + real R06 + passing RUX10 enables MFA+SoD BUSINESS_APPROVED while keeping PRODUCTION_NOT_READY", async () => {
  // Seed all 8 commercial domains cleanly (matching exact CHECK constraints)
  const leId = randomUUID();
  await pool.query(
    `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, service_address, contact_email, status, is_default_for_new_orders, created_by)
     VALUES ($1, 'LE-W81-HK', 'company', 'QC Warehouse', 'QC Warehouse HK Limited', 'HK', 'Room 1201, Central, Hong Kong', 'ops@qcw.test', 'active', true, $2)
     ON CONFLICT (entity_code) DO NOTHING`,
    [leId, ownerA.id],
  );
  const activeLeId = (await pool.query<{ id: string }>(`SELECT id FROM legal_entities WHERE status = 'active' LIMIT 1`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, status, is_primary_for_new_orders, created_by)
     VALUES ($1, 'MERCH-W81-STRIPE', 'stripe', 'sandbox', $2, 'acct_w81_sandbox', 'HK****8899', 'accepting_new', true, $3)
     ON CONFLICT (instance_code) DO NOTHING`,
    [randomUUID(), activeLeId, ownerA.id],
  );

  // Pricing book version (PUBLISHED) + Cost model (published)
  const bookId = randomUUID();
  await pool.query(
    `INSERT INTO pricing_books (id, code, name_zh, name_en, currency, complexity_rates, module_rates, service_rules, status, created_by, approved_by)
     VALUES ($1, 'book_w81_main', 'W81主价表', 'W81 Main Pricing', 'USD', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'published', $2, $3)
     ON CONFLICT (code) DO NOTHING`,
    [bookId, ownerA.id, ownerB.id],
  );
  const realBookId = (await pool.query<{ id: string }>(`SELECT id FROM pricing_books WHERE code = 'book_w81_main'`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO pricing_book_versions (id, book_id, book_code, version, state, publication_scope, effective_snapshot, content_hash, author_id, reviewer_id, published_at)
     VALUES ($1, $2, 'book_w81_main', 1, 'PUBLISHED', 'production_pending_197b', '{}'::jsonb, $3, $4, $5, now())
     ON CONFLICT (book_id, version) DO NOTHING`,
    [randomUUID(), realBookId, sha256("book_w81_main:1"), ownerA.id, ownerB.id],
  );
  await pool.query(
    `INSERT INTO cost_models (code, name_zh, name_en, currency, labor_hourly_rate_cents, qa_hourly_rate_cents, status, published_at, created_by)
     VALUES ('cost_w81_pub', 'W81成本模型', 'W81 Cost Model', 'USD', 1800, 2400, 'published', now(), $1)
     ON CONFLICT (code) DO UPDATE SET status = 'published'`,
    [ownerA.id],
  );

  // Capacity SLA policy (published)
  await pool.query(
    `INSERT INTO capacity_sla_policies (policy_code, name_zh, name_en, warehouse_id, status, created_by, published_at)
     VALUES ('CAP-W81-MAIN', 'W81产能SLA', 'W81 Capacity SLA', $1, 'published', $2, now())
     ON CONFLICT (policy_code) DO UPDATE SET status = 'published'`,
    [whId, ownerA.id],
  );

  // Ordinary & Golden storage policies (published)
  await pool.query(
    `INSERT INTO storage_policy_versions (id, policy_code, version_no, semantic_version, status, rate_schedule, reminder_schedule, config_hash, created_by, published_by, published_at)
     VALUES ($1, 'STG-W81-ORD', 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, $2, $3, $4, now())
     ON CONFLICT (policy_code, version_no) DO NOTHING`,
    [randomUUID(), sha256("stg-w81"), ownerA.id, ownerB.id],
  );
  await pool.query(
    `INSERT INTO golden_sample_storage_policies (id, policy_code, version_no, semantic_version, status, term_rates, reminder_schedule, config_hash, created_by, published_by, published_at)
     VALUES ($1, 'GOLD-W81-POL', 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, $2, $3, $4, now())
     ON CONFLICT (policy_code, version_no) DO NOTHING`,
    [randomUUID(), sha256("gold-w81"), ownerA.id, ownerB.id],
  );

  // Active domestic freight template
  await pool.query(
    `INSERT INTO freight_rate_templates (id, code, name_zh, name_en, carrier_code, carrier_name_zh, carrier_name_en, service_tier, billing_mode, parcel_scope, status, created_by, updated_by)
     VALUES ($1, 'frt_w81_sf', 'W81顺丰模板', 'W81 SF Template', 'shunfeng', '顺丰', 'SF Express', 'standard_express', 'actual_weight_kg', 'per_parcel', 'active', $2, $2)
     ON CONFLICT (code) DO NOTHING`,
    [randomUUID(), ownerA.id],
  );

  // Published report template version
  const rtId = randomUUID();
  await pool.query(
    `INSERT INTO report_templates (id, template_code, template_kind, name_zh, name_en, created_by)
     VALUES ($1, 'rpt-w81-std', 'product_inspection', 'W81标准报告', 'W81 Standard Report', $2)
     ON CONFLICT (template_code) DO NOTHING`,
    [rtId, ownerA.id],
  );
  const realRtId = (await pool.query<{ id: string }>(`SELECT id FROM report_templates WHERE template_code = 'rpt-w81-std'`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO report_template_versions (id, template_id, version_no, semantic_version, status, page_config, sections_config, copy_bundle, config_hash, created_by, reviewed_by, published_at)
     VALUES ($1, $2, 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, $3, $4, $5, now())
     ON CONFLICT (template_id, version_no) DO NOTHING`,
    [randomUUID(), realRtId, sha256("rpt-w81"), ownerA.id, ownerB.id],
  );

  // Terms & Privacy documents + active privacy retention policy
  for (const kind of ["terms", "privacy"]) {
    await pool.query(
      `INSERT INTO terms_versions (id, kind, version, effective_at, content_md, content_hash)
       VALUES ($1, $2, 99, now(), $3, $4)
       ON CONFLICT (kind, version) DO NOTHING`,
      [randomUUID(), kind, `# W81 ${kind}`, sha256(`w81:${kind}`)],
    );
  }
  await pool.query(
    `INSERT INTO privacy_retention_policies (id, category_code, title_en, title_zh, exportable, erasable_mode, default_retention_days, policy_basis_note, version, status)
     VALUES ($1, 'w81_orders', 'Order Records', '订单记录', true, 'deidentify', 2555, 'Statutory accounting retention', 1, 'active')
     ON CONFLICT DO NOTHING`,
    [randomUUID()],
  );

  // Real R06 physical trial campaign (READY_FOR_197B_BUSINESS_REVIEW) + Passing RUX10 preflight
  r06CampId = randomUUID();
  await pool.query(
    `INSERT INTO labor_verification_campaigns (
       id, campaign_code, title_zh, title_en, warehouse_id, evidence_mode,
       target_sample_size, min_samples_per_activity, status, readiness_verdict, commercial_approval_owner, created_by
     ) VALUES ($1, 'R06_REAL_W81', 'W81实仓样品计时', 'W81 Real Physical Trial', $2, 'real_physical_trial',
               10, 3, 'running', 'READY_FOR_197B_BUSINESS_REVIEW', 'TASK-197B', $3)`,
    [r06CampId, whId, ownerA.id],
  );
  const preRes = await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_W81_PASS",
      standard_unit_price_cents: 1800,
      compare_3_bundle_price_cents: 5500,
      partial_batch_declared_qty: 50,
      partial_batch_inspected_qty: 30,
    },
    "POST",
    201,
  );
  assert.equal(preRes.body.run.verdict, "PASS_PREFLIGHT_DRAFT_ONLY");
  rux10RunId = preRes.body.run.id;

  // Negative check: isolated_benchmark R06 campaign MUST NOT satisfy BUSINESS_APPROVED!
  const isoCampId = randomUUID();
  await pool.query(
    `INSERT INTO labor_verification_campaigns (
       id, campaign_code, title_zh, title_en, warehouse_id, evidence_mode,
       target_sample_size, min_samples_per_activity, status, readiness_verdict, commercial_approval_owner, created_by
     ) VALUES ($1, 'R06_ISO_W81', 'W81隔离基准', 'W81 Isolated Benchmark', $2, 'isolated_benchmark',
               10, 3, 'running', 'PENDING_REAL_WAREHOUSE_TRIALS', 'TASK-197B', $3)`,
    [isoCampId, whId, ownerA.id],
  );
  const isoDraft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_ISO",
      r06_campaign_id: isoCampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: "TASK-240-SHIFT-8H-SZ-ISO",
    },
    "POST",
    201,
  );
  assert(
    isoDraft.body.missing_prerequisites.some((m: { code: string }) => m.code === "MISSING_REAL_R06_PHYSICAL_TRIAL"),
    "isolated_benchmark campaign must flag MISSING_REAL_R06_PHYSICAL_TRIAL",
  );
  const isoApprove = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${isoDraft.body.package.id}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Attempting approval with isolated benchmark must fail.",
    },
    "POST",
    409,
  );
  assert.equal(isoApprove.body.error.code, "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE");

  // Prepare candidate package by ownerA
  const pkgRes = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_V1",
      r06_campaign_id: r06CampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: "TASK-240-SHIFT-8H-SZ-01",
    },
    "POST",
    201,
  );
  const pkgId = pkgRes.body.package.id;
  assert.equal(pkgRes.body.missing_prerequisites.length, 0);

  // Self-approval (ownerA === prepared_by) MUST fail 403 COMMERCIAL_APPROVAL_SOD_VIOLATION
  const selfApp = await ownerA.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Self approval attempt must be rejected by SoD.",
    },
    "POST",
    403,
  );
  assert.equal(selfApp.body.error.code, "COMMERCIAL_APPROVAL_SOD_VIOLATION");

  // Missing MFA (ownerNoMfa) MUST fail 403
  await ownerNoMfa.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Approval without fresh MFA must be blocked.",
    },
    "POST",
    403,
  );

  // Distinct Owner (ownerB) with fresh MFA approves -> BUSINESS_APPROVED, production remains PRODUCTION_NOT_READY!
  const appRes = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Business Owner verified R06 physical times, RUX10 margins, and 8h shift trial.",
    },
    "POST",
    200,
  );
  assert.equal(appRes.body.package.decision_state, "BUSINESS_APPROVED");
  assert.equal(appRes.body.package.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(appRes.body.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(appRes.body.production_approval_owner, "TASK-243");

  const ovAfter = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ovAfter.body.effective_commercial_status, "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG");
  assert.equal(ovAfter.body.config_drift_detected, false);

  const readiness = await ownerB.client.fetch("/staff/admin/launch-readiness");
  assert.equal(readiness.body.effective_mode, "staging_only");
  assert.ok(readiness.body.missing_gates.includes("task_243_production_approval"));
  const blocked = await ownerB.client.fetch(
    "/staff/admin/launch-signoff",
    {
      target_mode: "production",
      rollback_contact: "ops-oncall@qcw.test",
      notes: "Commercial approval is present in the fixture. TASK-243 has no acceptance record.",
    },
    "POST",
    409,
  );
  assert.equal(blocked.body.error.code, "LAUNCH_GATES_INCOMPLETE");
  assert.deepEqual(
    (await ownerB.client.fetch("/staff/admin/launch-readiness")).body.signoff,
    readiness.body.signoff,
  );
});

test("T81-3: config or capability change automatically invalidates BUSINESS_APPROVED into REAPPROVAL_REQUIRED_CONFIG_DRIFT & blocks stale candidate approval", async () => {
  // Prepare a fresh candidate package BEFORE changing warehouse capability
  const staleDraft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_STALE",
      r06_campaign_id: r06CampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: "TASK-240-SHIFT-8H-SZ-02",
    },
    "POST",
    201,
  );

  // Mutate warehouse capability (allow_dispatch -> false) -> fingerprint MUST drift!
  await pool.query(`UPDATE warehouses SET allow_dispatch = false WHERE id = $1`, [whId]);

  const ovDrift = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ovDrift.body.effective_commercial_status, "REAPPROVAL_REQUIRED_CONFIG_DRIFT");
  assert.equal(ovDrift.body.config_drift_detected, true);
  assert.notEqual(ovDrift.body.live_fingerprint, ovDrift.body.approved_fingerprint);

  // Approving the stale pre-drift candidate MUST fail 409 COMMERCIAL_CONFIG_DRIFT_DETECTED!
  const driftReject = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${staleDraft.body.package.id}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Attempting approval after warehouse capability drifted.",
    },
    "POST",
    409,
  );
  assert.equal(driftReject.body.error.code, "COMMERCIAL_CONFIG_DRIFT_DETECTED");
});

test("T81-4: DB invariants block fake PRODUCTION_APPROVED, self-approval, and immutable mutations (55000)", async () => {
  const activePkg = (
    await pool.query<{ id: string }>(`SELECT id FROM commercial_approval_packages WHERE decision_state = 'BUSINESS_APPROVED' LIMIT 1`)
  ).rows[0]!;

  // DB CHECK forbids flipping production_release_state away from PRODUCTION_NOT_READY
  await assert.rejects(
    pool.query(`UPDATE commercial_approval_packages SET production_release_state = 'PRODUCTION_APPROVED' WHERE id = $1`, [activePkg.id]),
  );

  // 55000 trigger blocks tampering with attestation, decision_note on supersession, or deleting approved package
  for (const sql of [
    `UPDATE commercial_approval_packages SET business_owner_attestation = 'tampered attestation text' WHERE id = $1`,
    `UPDATE commercial_approval_packages SET decision_state = 'SUPERSEDED', decision_note = 'tampered note' WHERE id = $1`,
    `DELETE FROM commercial_approval_packages WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [activePkg.id]), (e: { code?: string }) => e.code === "55000");
  }
});

test("T81-5: RBAC boundaries, bilingual error codes (506 fixed keys), and protected admin tabs", async () => {
  // finance & reviewer can read overview, cannot prepare or decide
  const finOv = await financeStaff.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(finOv.body.production_release_state, "PRODUCTION_NOT_READY");
  await reviewerStaff.client.fetch("/staff/admin/commercial-approval/overview");
  await financeStaff.client.fetch("/staff/admin/commercial-approval/packages", { package_code: "FIN_FORBID" }, "POST", 403);
  await reviewerStaff.client.fetch("/staff/admin/commercial-approval/packages", { package_code: "REV_FORBID" }, "POST", 403);
  await inspectorStaff.client.fetch("/staff/admin/commercial-approval/overview", undefined, "GET", 403);

  // Protected admin tabs untouched
  assert(!staffTabs("admin", ["finance"]).some((t) => t[0] === "/admin/commercial-approval"));
  assert(!staffTabs("admin", ["support"]).some((t) => t[0] === "/admin/commercial-approval"));
  assert(!staffTabs("admin", ["template_admin"]).some((t) => t[0] === "/admin/commercial-approval"));

  // Verify bilingual error codes registered
  for (const code of [
    "error.COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE",
    "error.COMMERCIAL_CONFIG_DRIFT_DETECTED",
    "error.COMMERCIAL_APPROVAL_SOD_VIOLATION",
  ]) {
    const entry = FIXED_I18N_RESOURCES.find((r) => r.key === code);
    assert(entry, `Missing FIXED_I18N_RESOURCES entry for ${code}`);
    assert(entry.values["zh-CN"].length > 0 && entry.values["en-US"].length > 0);
  }
});
