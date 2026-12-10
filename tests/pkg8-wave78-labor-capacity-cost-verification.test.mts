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
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { computeQuantile, DEFAULT_REQUIRED_PHYSICAL_ACTIVITIES } = await import("../packages/core/labor-cost-verification");
const { FIXED_I18N_RESOURCES } = await import("../packages/core/i18n/messages");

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
     VALUES ($1, $2, $3, 'active', 'active', $4::text[])`,
    [userId, `EMP-${prefix.toUpperCase()}-${userId.slice(0, 6)}`, email, allowedWarehouseIds ?? []],
  );
  const client = new Client();
  await client.loginEmail(email, true);
  return { id: userId, email, client };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `${prefix} Customer`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW78${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { id: userId, orgId, email, client };
}

async function createWarehouse(code: string, nameZh: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, $3, $4, 'active', true, true, true, true)`,
    [id, code, nameZh, `${code} Warehouse`],
  );
  return id;
}

async function createWorkstation(warehouseId: string, code: string, status: "active" | "disabled" = "active") {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, status)
     VALUES ($1, $2, $3, 'B_inspection_shoot', $4, $5, $6)`,
    [id, warehouseId, code, `${code}工位`, `${code} Station`, status],
  );
  return id;
}

async function createDevice(warehouseId: string, workstationId: string, code: string, approvalStatus: "approved" | "pending_approval" | "revoked") {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, warehouse_id, workstation_id, device_code, device_role, ownership_type,
       hardware_fingerprint_hash, approval_status, online_status
     ) VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, $6, 'online')`,
    [id, warehouseId, workstationId, code, sha256(code + id), approvalStatus],
  );
  return id;
}

let whAId = "";
let whBId = "";
let wsAId = "";
let wsADisabledId = "";
let wsBId = "";
let devAApprovedId = "";
let devAPendingId = "";
let devBApprovedId = "";
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let customerUser: Awaited<ReturnType<typeof createCustomer>>;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }

  whAId = await createWarehouse("WH-W78-A", "深圳一仓");
  whBId = await createWarehouse("WH-W78-B", "广州二仓");
  wsAId = await createWorkstation(whAId, "WS-W78-A1", "active");
  wsADisabledId = await createWorkstation(whAId, "WS-W78-A-DIS", "disabled");
  wsBId = await createWorkstation(whBId, "WS-W78-B1", "active");
  devAApprovedId = await createDevice(whAId, wsAId, "DEV-W78-A1", "approved");
  devAPendingId = await createDevice(whAId, wsAId, "DEV-W78-A-PEND", "pending_approval");
  devBApprovedId = await createDevice(whBId, wsBId, "DEV-W78-B1", "approved");

  superAdmin = await createStaff(["super_admin"], "sa78", null);
  whAdminA = await createStaff(["warehouse_admin"], "wha78", [whAId]);
  financeStaff = await createStaff(["finance"], "fin78", null);
  reviewerStaff = await createStaff(["reviewer"], "rev78", null);
  inspectorStaff = await createStaff(["inspector"], "ins78", [whAId]);
  customerUser = await createCustomer("cust78");
});

after(async () => {
  await pool.end();
});

test("T78-1: anti-fabrication & provenance guards block fake real-warehouse signoff, unapproved devices, disabled workstations, and incomplete events", async () => {
  // 1. Create isolated_benchmark campaign
  const isoRes = await superAdmin.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "ISO_BENCH_W78",
      title_zh: "隔离软件基准测试",
      title_en: "Isolated Software Benchmark",
      warehouse_id: whAId,
      evidence_mode: "isolated_benchmark",
      target_sample_size: 2,
      min_samples_per_activity: 1,
      required_activities: ["garment_prep", "photo_capture"],
    },
    "POST",
    201,
  );
  const isoId = isoRes.body.campaign.id;
  assert.equal(isoRes.body.campaign.readiness_verdict, "PENDING_REAL_WAREHOUSE_TRIALS");
  assert.equal(isoRes.body.campaign.commercial_approval_owner, "TASK-197B");

  // 2. isolated_benchmark MUST reject measured_field observations (422)
  const rejField = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${isoId}/observations`,
    {
      activity_code: "garment_prep",
      provenance: "measured_field",
      active_labor_seconds: 120,
      physical_sample_ref: "SAMPLE-FAKE-01",
      device_id: devAApprovedId,
    },
    "POST",
    422,
  );
  assert.equal(rejField.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");

  // 3. Ingest simulated_software observations exceeding target_sample_size
  for (const act of ["garment_prep", "photo_capture"]) {
    await superAdmin.client.fetch(
      `/staff/admin/labor-verification/campaigns/${isoId}/observations`,
      {
        activity_code: act,
        provenance: "simulated_software",
        active_labor_seconds: 120,
        non_parallel_wait_seconds: 15,
        background_system_seconds: 25,
      },
      "POST",
      201,
    );
  }

  // Compute snapshot: isolated_benchmark MUST remain PENDING_REAL_WAREHOUSE_TRIALS with unverified gaps!
  const isoSnap = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${isoId}/compute`,
    {},
    "POST",
    201,
  );
  assert.equal(isoSnap.body.readiness_verdict, "PENDING_REAL_WAREHOUSE_TRIALS");
  assert.equal(isoSnap.body.commercial_approval_owner, "TASK-197B");
  assert.equal(isoSnap.body.snapshot.unverified_gaps_json.length, 2);
  assert.equal(isoSnap.body.snapshot.cost_variance_json.cost_basis, "unknown");
  assert.equal(isoSnap.body.snapshot.cost_variance_json.actual_p75_labor_unit_cents, null);

  // 4. DB-level anti-fabrication CHECK constraint MUST block direct SQL fake READY update
  await assert.rejects(
    pool.query(
      `UPDATE labor_verification_campaigns SET readiness_verdict = 'READY_FOR_197B_BUSINESS_REVIEW' WHERE id = $1`,
      [isoId],
    ),
    /chk_labor_verif_campaign_no_fake_ready/,
  );

  // 5. real_physical_trial campaign provenance/device/workstation/event guards
  const realRes = await superAdmin.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "REAL_GUARD_W78",
      title_zh: "实仓样品校验测试",
      title_en: "Real Sample Guard Test",
      warehouse_id: whAId,
      evidence_mode: "real_physical_trial",
      target_sample_size: 2,
      min_samples_per_activity: 1,
      required_activities: ["garment_prep"],
    },
    "POST",
    201,
  );
  const realId = realRes.body.campaign.id;

  // Missing physical_sample_ref / device_id -> 422
  const noSample = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { activity_code: "garment_prep", provenance: "measured_field", active_labor_seconds: 95 },
    "POST",
    422,
  );
  assert.equal(noSample.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");

  // Pending (unapproved) device -> 403
  const pendingDev = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    {
      activity_code: "garment_prep",
      provenance: "measured_field",
      active_labor_seconds: 95,
      physical_sample_ref: "SAMPLE-001",
      device_id: devAPendingId,
    },
    "POST",
    403,
  );
  assert.equal(pendingDev.body.error.code, "DEVICE_NOT_AUTHORIZED");

  // Cross-warehouse device -> 403
  const crossDev = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    {
      activity_code: "garment_prep",
      provenance: "measured_field",
      active_labor_seconds: 95,
      physical_sample_ref: "SAMPLE-001",
      device_id: devBApprovedId,
    },
    "POST",
    403,
  );
  assert.equal(crossDev.body.error.code, "WAREHOUSE_SCOPE_DENIED");

  // Disabled workstation -> 404
  await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    {
      activity_code: "garment_prep",
      provenance: "measured_field",
      active_labor_seconds: 95,
      physical_sample_ref: "SAMPLE-001",
      workstation_id: wsADisabledId,
    },
    "POST",
    404,
  );

  // Active (not completed) labor_time_event -> 409 LABOR_VERIFICATION_EVENT_NOT_COMPLETED
  const activeEvId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       device_id, workstation_id, source_kind, data_provenance, started_at, status
     ) VALUES ($1, $2, 'garment_prep', 'L2', 'active_labor', $3, $4, $5, 'operator_timer', 'measured_field', now() - interval '2 minutes', 'active')`,
    [activeEvId, whAId, inspectorStaff.id, devAApprovedId, wsAId],
  );
  const activeEvRes = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: activeEvId, physical_sample_ref: "SAMPLE-EV-1" },
    "POST",
    409,
  );
  assert.equal(activeEvRes.body.error.code, "LABOR_VERIFICATION_EVENT_NOT_COMPLETED");

  // estimated_baseline labor_time_event -> 422 LABOR_VERIFICATION_PROVENANCE_MISMATCH
  const estEvId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       source_kind, data_provenance, started_at, ended_at, effective_seconds, status
     ) VALUES ($1, $2, 'garment_prep', 'L2', 'active_labor', $3, 'system_event', 'estimated_baseline', now() - interval '3 minutes', now() - interval '1 minute', 120, 'completed')`,
    [estEvId, whAId, inspectorStaff.id],
  );
  const estEvRes = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: estEvId },
    "POST",
    422,
  );
  assert.equal(estEvRes.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");

  // Event with conflicting payload provenance -> 422
  const doneSysEvId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       device_id, workstation_id, source_kind, data_provenance, started_at, ended_at, effective_seconds, status
     ) VALUES ($1, $2, 'file_upload', 'L2', 'background_system', $3, $4, $5, 'worker_metric', 'measured_system', now() - interval '2 minutes', now() - interval '1 minute', 45, 'completed')`,
    [doneSysEvId, whAId, inspectorStaff.id, devAApprovedId, wsAId],
  );
  const conflictProv = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: doneSysEvId, provenance: "measured_field", physical_sample_ref: "SAMPLE-CONF" },
    "POST",
    422,
  );
  assert.equal(conflictProv.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");

  // P1-1 regression: real_physical_trial MUST reject simulated_software (direct payload AND via labor_time_event)
  const simDirect = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { activity_code: "garment_prep", provenance: "simulated_software", active_labor_seconds: 100 },
    "POST",
    422,
  );
  assert.equal(simDirect.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");
  const simEvId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       source_kind, data_provenance, started_at, ended_at, effective_seconds, status
     ) VALUES ($1, $2, 'garment_prep', 'L2', 'active_labor', $3, 'system_event', 'simulated_software', now() - interval '2 minutes', now() - interval '1 minute', 90, 'completed')`,
    [simEvId, whAId, inspectorStaff.id],
  );
  const simEvRes = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: simEvId },
    "POST",
    422,
  );
  assert.equal(simEvRes.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");

  // P1-2 regression: linked labor_time_event on pending/unapproved device cannot be bypassed via payload device_id
  const unapprovedDevEvId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       device_id, workstation_id, source_kind, data_provenance, started_at, ended_at, effective_seconds, status
     ) VALUES ($1, $2, 'garment_prep', 'L2', 'active_labor', $3, $4, $5, 'operator_timer', 'measured_field', now() - interval '2 minutes', now() - interval '1 minute', 90, 'completed')`,
    [unapprovedDevEvId, whAId, inspectorStaff.id, devAPendingId, wsAId],
  );
  const devOverrideRes = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: unapprovedDevEvId, device_id: devAApprovedId, physical_sample_ref: "SAMPLE-BYPASS-1" },
    "POST",
    422,
  );
  assert.equal(devOverrideRes.body.error.code, "LABOR_VERIFICATION_PROVENANCE_MISMATCH");
  const devDirectFromEv = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    { labor_time_event_id: unapprovedDevEvId, physical_sample_ref: "SAMPLE-BYPASS-2" },
    "POST",
    403,
  );
  assert.equal(devDirectFromEv.body.error.code, "DEVICE_NOT_AUTHORIZED");

  // P2-1 regression: explicit total_lead_seconds < active + wait fails 422 INVALID_REQUEST
  const badLead = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/observations`,
    {
      activity_code: "garment_prep",
      provenance: "measured_field",
      active_labor_seconds: 120,
      non_parallel_wait_seconds: 30,
      total_lead_seconds: 50,
      physical_sample_ref: "SAMPLE-LEAD-ERR",
      device_id: devAApprovedId,
    },
    "POST",
    422,
  );
  assert.equal(badLead.body.error.code, "INVALID_REQUEST");

  // P2-3 regression: completed/superseded campaign rejects compute (409 INVALID_STATE)
  await pool.query(`UPDATE labor_verification_campaigns SET status = 'completed' WHERE id = $1`, [realId]);
  const closedCompute = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${realId}/compute`,
    {},
    "POST",
    409,
  );
  assert.equal(closedCompute.body.error.code, "INVALID_STATE");
});

test("T78-2: 4-bucket P50/P75/P90 quantiles, real labor_time_events ingestion, duplicate event rejection, and 55000 immutability triggers", async () => {
  assert.equal(computeQuantile([], 0.5), null);
  assert.equal(computeQuantile([100], 0.9), 100);
  assert.equal(computeQuantile([60, 120, 180, 240, 300], 0.5), 180);
  assert.equal(computeQuantile([60, 120, 180, 240, 300], 0.75), 240);
  assert.equal(computeQuantile([60, 120, 180, 240, 300], 0.9), 276);

  const campRes = await whAdminA.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "QUANTILE_W78",
      title_zh: "四桶分位实测活动",
      title_en: "Four-Bucket Percentile Trial",
      warehouse_id: whAId,
      evidence_mode: "real_physical_trial",
      target_sample_size: 5,
      min_samples_per_activity: 2,
      required_activities: ["garment_prep", "photo_capture"],
    },
    "POST",
    201,
  );
  const campId = campRes.body.campaign.id;

  // Seed a real completed measured_field labor_time_event
  const evId = randomUUID();
  await pool.query(
    `INSERT INTO labor_time_events (
       id, warehouse_id, activity_code, complexity_code, time_bucket, operator_id,
       device_id, workstation_id, source_kind, data_provenance, started_at, ended_at,
       effective_seconds, status, is_rework
     ) VALUES ($1, $2, 'garment_prep', 'L2', 'active_labor', $3, $4, $5, 'operator_timer', 'measured_field', now() - interval '5 minutes', now() - interval '4 minutes', 60, 'completed', true)`,
    [evId, whAId, inspectorStaff.id, devAApprovedId, wsAId],
  );

  // Ingest real labor_time_event #1
  const obs1 = await whAdminA.client.fetch(
    `/staff/admin/labor-verification/campaigns/${campId}/observations`,
    {
      labor_time_event_id: evId,
      non_parallel_wait_seconds: 10,
      background_system_seconds: 20,
      transfer_blocked: true,
      physical_sample_ref: "SAMPLE-Q-01",
    },
    "POST",
    201,
  );
  assert.equal(obs1.body.observation.active_labor_seconds, 60);
  assert.equal(obs1.body.observation.total_lead_seconds, 90);
  assert.equal(obs1.body.observation.is_rework, true);
  assert.equal(obs1.body.observation.transfer_blocked, true);

  // Duplicate ingestion of same labor_time_event_id into same campaign -> 409 CONFLICT
  await whAdminA.client.fetch(
    `/staff/admin/labor-verification/campaigns/${campId}/observations`,
    { labor_time_event_id: evId, physical_sample_ref: "SAMPLE-Q-01-DUP" },
    "POST",
    409,
  );

  // Ingest 4 more observations to yield active=[60,120,180,240,300], wait=[10,20,30,40,50], bg=[20,40,60,80,100]
  const series = [
    { act: "garment_prep", active: 120, wait: 20, bg: 40, ref: "SAMPLE-Q-02" },
    { act: "photo_capture", active: 180, wait: 30, bg: 60, ref: "SAMPLE-Q-03" },
    { act: "photo_capture", active: 240, wait: 40, bg: 80, ref: "SAMPLE-Q-04" },
    { act: "photo_capture", active: 300, wait: 50, bg: 100, ref: "SAMPLE-Q-05" },
  ];
  for (const s of series) {
    await whAdminA.client.fetch(
      `/staff/admin/labor-verification/campaigns/${campId}/observations`,
      {
        activity_code: s.act,
        complexity_code: "L2",
        provenance: "measured_field",
        active_labor_seconds: s.active,
        non_parallel_wait_seconds: s.wait,
        background_system_seconds: s.bg,
        physical_sample_ref: s.ref,
        device_id: devAApprovedId,
      },
      "POST",
      201,
    );
  }

  const snapRes = await whAdminA.client.fetch(
    `/staff/admin/labor-verification/campaigns/${campId}/compute`,
    {},
    "POST",
    201,
  );
  const snap = snapRes.body.snapshot;
  assert.equal(snap.total_observations, 5);
  assert.equal(snap.field_observations, 5);
  assert.equal(snap.bucket_percentiles_json.active_labor.p50_sec, 180);
  assert.equal(snap.bucket_percentiles_json.active_labor.p75_sec, 240);
  assert.equal(snap.bucket_percentiles_json.active_labor.p90_sec, 276);
  assert.equal(snap.bucket_percentiles_json.non_parallel_wait.p50_sec, 30);
  assert.equal(snap.bucket_percentiles_json.background_system.p50_sec, 60);
  assert.equal(snap.bucket_percentiles_json.total_lead.p50_sec, 270);
  assert.equal(snap.bucket_percentiles_json.rework_rate_pct, 20);
  assert.equal(snap.bucket_percentiles_json.transfer_blocked_rate_pct, 20);
  // warehouse_admin MUST receive redacted cost_variance_json
  assert.equal(snap.cost_variance_json.redacted, true);
  assert.equal(snap.cost_variance_json.commercial_approval_owner, "TASK-197B");

  // 55000 immutability triggers block UPDATE & DELETE on observations and snapshots
  for (const sql of [
    `UPDATE labor_verification_observations SET active_labor_seconds = 1 WHERE id = $1`,
    `DELETE FROM labor_verification_observations WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [obs1.body.observation.id]), (err: { code?: string }) => err.code === "55000");
  }
  for (const sql of [
    `UPDATE labor_verification_snapshots SET readiness_verdict = 'DRIFT_ALERT' WHERE id = $1`,
    `DELETE FROM labor_verification_snapshots WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [snap.id]), (err: { code?: string }) => err.code === "55000");
  }
});

test("T78-3: baseline drift, dynamic load SLA alerts, published cost variance, and honest READY vs DRIFT_ALERT vs unverified gaps", async () => {
  // Seed baselines for mandatory 7 activities (each 2.00 min = 120s)
  for (const act of DEFAULT_REQUIRED_PHYSICAL_ACTIVITIES) {
    await pool.query(
      `INSERT INTO labor_baseline_assumptions (
         activity_code, complexity_code, unit_label, estimated_min_minutes, estimated_max_minutes,
         default_assumption_minutes, data_source
       ) VALUES ($1, 'L2', 'per_unit', 1.50, 2.50, 2.00, 'estimated_baseline')
       ON CONFLICT (activity_code, complexity_code) DO UPDATE SET default_assumption_minutes = 2.00`,
      [act],
    );
  }
  // Seed a published capacity_sla_policy for whA (effective capacity = 1440 * 0.78 = 1123.2 min/day)
  await pool.query(
    `INSERT INTO capacity_sla_policies (
       policy_code, name_zh, name_en, warehouse_id, status, model_provenance,
       default_daily_inspector_minutes, effective_inspector_utilization,
       warn_utilization_pct, review_utilization_pct, pause_heavy_intake_pct, base_rework_rate,
       created_by, published_at
     ) VALUES ('CAP-W78-A', 'W78产能策略', 'W78 Capacity Policy', $1, 'published', 'estimated_baseline',
               1440, 0.7800, 0.7000, 0.8500, 0.9500, 0.0800, $2, now())`,
    [whAId, superAdmin.id],
  );
  // Seed a published cost_model ($18/hr labor + $0.35 direct consumables per unit)
  await pool.query(
    `INSERT INTO cost_models (
       code, name_zh, name_en, currency, labor_hourly_rate_cents, qa_hourly_rate_cents,
       barcode_label_per_item_cents, packaging_consumable_per_item_cents, camera_lighting_per_item_cents,
       status, published_at, created_by
     ) VALUES ('cost_w78_pub', 'W78成本模型', 'W78 Cost Model', 'USD', 1800, 2400, 10, 15, 10, 'published', now(), $1)`,
    [superAdmin.id],
  );

  // Campaign covering all 7 default physical activities (min 1 per activity, target 7)
  const fullRes = await superAdmin.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "REAL_FULL7_W78",
      title_zh: "全7工序实仓校准",
      title_en: "All 7 Physical Activities Calibration",
      warehouse_id: whAId,
      evidence_mode: "real_physical_trial",
      target_sample_size: 7,
      min_samples_per_activity: 1,
    },
    "POST",
    201,
  );
  const fullId = fullRes.body.campaign.id;

  // Ingest 6 of 7 activities first (leaving outbound_prep missing) -> MUST be PENDING_REAL_WAREHOUSE_TRIALS with 1 gap
  for (const act of DEFAULT_REQUIRED_PHYSICAL_ACTIVITIES.slice(0, 6)) {
    await superAdmin.client.fetch(
      `/staff/admin/labor-verification/campaigns/${fullId}/observations`,
      {
        activity_code: act,
        complexity_code: "L2",
        provenance: "measured_field",
        active_labor_seconds: 120,
        non_parallel_wait_seconds: 0,
        background_system_seconds: 15,
        physical_sample_ref: `SAMPLE-${act}-01`,
        workstation_id: wsAId,
      },
      "POST",
      201,
    );
  }
  const partialSnap = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${fullId}/compute`,
    { projected_daily_orders: 20, items_per_order: 5 },
    "POST",
    201,
  );
  assert.equal(partialSnap.body.readiness_verdict, "PENDING_REAL_WAREHOUSE_TRIALS");
  assert.equal(partialSnap.body.snapshot.unverified_gaps_json.length, 1);
  assert.equal(partialSnap.body.snapshot.unverified_gaps_json[0].activity_code, "outbound_prep");

  // Ingest 7th activity (outbound_prep) right on baseline (120s = 2.00 min, 0% drift)
  await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${fullId}/observations`,
    {
      activity_code: "outbound_prep",
      complexity_code: "L2",
      provenance: "measured_field",
      active_labor_seconds: 120,
      non_parallel_wait_seconds: 0,
      background_system_seconds: 15,
      physical_sample_ref: "SAMPLE-outbound_prep-01",
      device_id: devAApprovedId,
    },
    "POST",
    201,
  );

  // Low load (20 orders * 5 items * 2 min * 1.08 = 216 min / 1123.2 = 0.1923 -> normal) => READY_FOR_197B_BUSINESS_REVIEW!
  const readySnap = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${fullId}/compute`,
    { projected_daily_orders: 20, items_per_order: 5, drift_threshold_pct: 25 },
    "POST",
    201,
  );
  assert.equal(readySnap.body.readiness_verdict, "READY_FOR_197B_BUSINESS_REVIEW");
  assert.equal(readySnap.body.commercial_approval_owner, "TASK-197B");
  assert.equal(readySnap.body.snapshot.unverified_gaps_json.length, 0);
  assert.equal(readySnap.body.snapshot.capacity_sla_comparison_json.alert_level, "normal");
  // Cost variance visible to super_admin: 2 min / 60 * 1800 = 60 cents labor + 35 cents consumables = 95 cents
  assert.equal(readySnap.body.snapshot.cost_variance_json.cost_basis, "published_cost_model");
  assert.equal(readySnap.body.snapshot.cost_variance_json.actual_p75_labor_unit_cents, 60);
  assert.equal(readySnap.body.snapshot.cost_variance_json.direct_consumable_unit_cents, 35);
  assert.equal(readySnap.body.snapshot.cost_variance_json.estimated_unit_total_cents, 95);

  // High load (120 orders * 5 items * 2 min * 1.08 = 1296 min / 1123.2 = 1.1538 >= 0.95 -> pause_heavy_95) => DRIFT_ALERT!
  const overloadSnap = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${fullId}/compute`,
    { projected_daily_orders: 120, items_per_order: 5, drift_threshold_pct: 25 },
    "POST",
    201,
  );
  assert.equal(overloadSnap.body.readiness_verdict, "DRIFT_ALERT");
  assert.equal(overloadSnap.body.snapshot.capacity_sla_comparison_json.alert_level, "pause_heavy_95");

  // Baseline drift (>25%): ingest 2 slow garment_prep samples (360s = 6 min -> +200% drift) => DRIFT_ALERT even under low load
  const driftRes = await superAdmin.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "REAL_DRIFT_W78",
      title_zh: "基线漂移告警验证",
      title_en: "Baseline Drift Alert Test",
      warehouse_id: whAId,
      evidence_mode: "real_physical_trial",
      target_sample_size: 2,
      min_samples_per_activity: 2,
      required_activities: ["garment_prep"],
    },
    "POST",
    201,
  );
  const driftId = driftRes.body.campaign.id;
  for (const idx of [1, 2]) {
    await superAdmin.client.fetch(
      `/staff/admin/labor-verification/campaigns/${driftId}/observations`,
      {
        activity_code: "garment_prep",
        complexity_code: "L2",
        provenance: "measured_field",
        active_labor_seconds: 360,
        physical_sample_ref: `SAMPLE-DRIFT-0${idx}`,
        device_id: devAApprovedId,
      },
      "POST",
      201,
    );
  }
  const driftSnap = await superAdmin.client.fetch(
    `/staff/admin/labor-verification/campaigns/${driftId}/compute`,
    { projected_daily_orders: 5, items_per_order: 2, drift_threshold_pct: 25 },
    "POST",
    201,
  );
  assert.equal(driftSnap.body.readiness_verdict, "DRIFT_ALERT");
  assert.equal(driftSnap.body.snapshot.baseline_comparison_json[0].drift_pct, 200);
  assert.equal(driftSnap.body.snapshot.baseline_comparison_json[0].drift_exceeded, true);
});

test("T78-4: RBAC boundaries, finance cost redaction, and warehouse scope isolation", async () => {
  // Create a campaign in whB via super_admin
  const whBCamp = await superAdmin.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "WHB_SCOPE_W78",
      title_zh: "广州仓复验",
      title_en: "Guangzhou Warehouse Verification",
      warehouse_id: whBId,
      evidence_mode: "isolated_benchmark",
      target_sample_size: 2,
      min_samples_per_activity: 1,
      required_activities: ["garment_prep"],
    },
    "POST",
    201,
  );
  const whBIdCamp = whBCamp.body.campaign.id;

  // whAdminA (scoped to whA) CANNOT create/ingest/compute/query whB
  await whAdminA.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    {
      campaign_code: "WHA_FORBID_B",
      title_zh: "越权建仓",
      title_en: "Forbidden WhB",
      warehouse_id: whBId,
      evidence_mode: "isolated_benchmark",
    },
    "POST",
    403,
  );
  await whAdminA.client.fetch(
    `/staff/admin/labor-verification/campaigns/${whBIdCamp}/observations`,
    { activity_code: "garment_prep", active_labor_seconds: 100 },
    "POST",
    403,
  );
  await whAdminA.client.fetch(`/staff/admin/labor-verification/campaigns/${whBIdCamp}/compute`, {}, "POST", 403);
  await whAdminA.client.fetch(`/staff/admin/labor-verification/overview?warehouse_id=${whBId}`, undefined, "GET", 403);

  // whAdminA overview only lists whA campaigns & redacts cost_variance_json
  const whAView = await whAdminA.client.fetch("/staff/admin/labor-verification/overview");
  assert.equal(whAView.body.can_view_cost_variance, false);
  assert(whAView.body.campaigns.length > 0);
  for (const c of whAView.body.campaigns) {
    assert.equal(c.warehouse_id, whAId);
    if (c.latest_snapshot) {
      assert.equal(c.latest_snapshot.cost_variance_json.redacted, true);
      assert.equal(c.latest_snapshot.cost_variance_json.actual_p75_labor_unit_cents, undefined);
    }
  }

  // finance sees full cost_variance_json on overview, but CANNOT mutate (403)
  const finView = await financeStaff.client.fetch("/staff/admin/labor-verification/overview");
  assert.equal(finView.body.can_view_cost_variance, true);
  const fullCampInFin = finView.body.campaigns.find((c: { campaign_code: string }) => c.campaign_code === "REAL_FULL7_W78");
  assert(fullCampInFin?.latest_snapshot);
  assert.equal(fullCampInFin.latest_snapshot.cost_variance_json.cost_basis, "published_cost_model");
  assert.equal(fullCampInFin.latest_snapshot.cost_variance_json.estimated_unit_total_cents, 95);
  await financeStaff.client.fetch(
    "/staff/admin/labor-verification/campaigns",
    { campaign_code: "FIN_NO_WRITE", title_zh: "财务越权", title_en: "Finance Forbidden", warehouse_id: whAId },
    "POST",
    403,
  );

  // reviewer can read overview with redacted cost_variance_json, cannot mutate
  const revView = await reviewerStaff.client.fetch("/staff/admin/labor-verification/overview");
  assert.equal(revView.body.can_view_cost_variance, false);
  const fullCampInRev = revView.body.campaigns.find((c: { campaign_code: string }) => c.campaign_code === "REAL_FULL7_W78");
  assert.equal(fullCampInRev.latest_snapshot.cost_variance_json.redacted, true);
  await reviewerStaff.client.fetch(`/staff/admin/labor-verification/campaigns/${whBIdCamp}/compute`, {}, "POST", 403);

  // inspector and customer denied read & write (403)
  await inspectorStaff.client.fetch("/staff/admin/labor-verification/overview", undefined, "GET", 403);
  await customerUser.client.fetch("/staff/admin/labor-verification/overview", undefined, "GET", 403);
});

test("T78-5: PAGE-M36 /admin/dispatch route, bilingual error codes, and protected admin tab boundaries", () => {
  const resolved = resolvePortalRoute("/admin/dispatch");
  assert(resolved);
  assert.equal(resolved.area, "admin");
  assert.equal(resolved.view, "admin-dispatch");

  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/dispatch"], ["super_admin", "warehouse_admin", "finance", "reviewer"]);

  // Protected admin tab counts for finance / support / template_admin must remain strictly untouched
  assert(!staffTabs("admin", ["finance"]).some((t) => t[0] === "/admin/dispatch"));
  assert(!staffTabs("admin", ["support"]).some((t) => t[0] === "/admin/dispatch"));
  assert(!staffTabs("admin", ["template_admin"]).some((t) => t[0] === "/admin/dispatch"));
  assert(staffTabs("admin", ["super_admin"]).some((t) => t[0] === "/admin/dispatch"));

  // Verify bilingual error codes registered in FIXED_I18N_RESOURCES
  for (const code of [
    "error.LABOR_VERIFICATION_PROVENANCE_MISMATCH",
    "error.LABOR_VERIFICATION_EVENT_NOT_COMPLETED",
    "error.LABOR_VERIFICATION_APPROVAL_RESERVED_197B",
  ]) {
    const entry = FIXED_I18N_RESOURCES.find((r) => r.key === code);
    assert(entry, `Missing FIXED_I18N_RESOURCES entry for ${code}`);
    assert(entry.values["zh-CN"].length > 0 && entry.values["en-US"].length > 0);
  }
});
