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
const { evaluatePlatformTrackRecommendation } = await import("../packages/core/capture-tech-verification");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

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
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId, orgId };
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

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerNoMfa: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;
let whAdminNoMfa: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let stationId: string;
let stationOtherId: string;
let approvedDeviceId: string;
let revokedDeviceId: string;
let storInstId: string;
let isolatedEvidenceId: string;
let isolatedSha: string;
let awaitingEvidenceId: string;
let businessEvidenceId: string;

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

  superAdmin = await createStaff(["super_admin"], "sa-189a");
  reviewerAdmin = await createStaff(["reviewer"], "rev-189a");
  reviewerNoMfa = await createStaff(["reviewer"], "revnomfa-189a", false);
  whAdmin = await createStaff(["warehouse_admin"], "wha-189a");
  whAdminNoMfa = await createStaff(["warehouse_admin"], "whanomfa-189a", false);
  inspectorStaff = await createStaff(["inspector"], "insp-189a");
  custA = await createCustomer("cust-189a");

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $2, '深圳189A摄影测试仓', 'Shenzhen Capture Lab', 'active', true, true, true, true, $3)`,
    [whId, `WH49-${whId.slice(0, 4)}`, superAdmin.userId],
  );
  whOtherId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $2, '东莞189A隔离对比仓', 'Dongguan Capture Lab B', 'active', true, true, true, true, $3)`,
    [whOtherId, `WH49B-${whOtherId.slice(0, 4)}`, superAdmin.userId],
  );
  stationId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, required_device_roles, status, created_by)
     VALUES ($1, $2, 'ST49-A', 'B_inspection_shoot', '摄影探针工位A', 'Capture Probe Station A', ARRAY['camera'], 'active', $3)`,
    [stationId, whId, superAdmin.userId],
  );
  stationOtherId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, required_device_roles, status, created_by)
     VALUES ($1, $2, 'ST49-B', 'B_inspection_shoot', '摄影探针工位B', 'Capture Probe Station B', ARRAY['camera'], 'active', $3)`,
    [stationOtherId, whOtherId, superAdmin.userId],
  );

  approvedDeviceId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, registered_by, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, 'approved', 'online', $6, $6, now())`,
    [approvedDeviceId, `DEV49-${approvedDeviceId.slice(0, 4)}`, whId, stationId, sha256("approved-cam-189a"), superAdmin.userId],
  );
  revokedDeviceId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, registered_by, revoked_by, revoked_at, revocation_reason)
     VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, 'revoked', 'offline', $6, $6, now(), 'Decommissioned probe phone')`,
    [revokedDeviceId, `DEV49R-${revokedDeviceId.slice(0, 4)}`, whId, stationId, sha256("revoked-cam-189a"), superAdmin.userId],
  );

  // Create one isolated device_test media_evidence_records fixture, one awaiting_upload fixture, AND one customer-purpose fixture
  storInstId = (
    await pool.query<{ id: string }>(
      `INSERT INTO storage_instances (
         id, instance_key, display_name, provider_type, storage_role, visibility_scope, environment,
         lifecycle_state, allow_new_writes, allow_reads, endpoint_url, bucket, created_by, updated_by
       ) VALUES ($1, $2, 'Wave49 Lab Storage', 'generic_s3', 'test_sandbox', 'private_evidence', 'sandbox',
                 'active', true, true, 'https://s3.lab.invalid', 'lab-bucket', $3, $3)
       RETURNING id`,
      [randomUUID(), `lab-s3-${whId.slice(0, 6).toLowerCase()}`, superAdmin.userId],
    )
  ).rows[0].id;

  isolatedSha = sha256("real-sensor-hd-probe-bytes");
  const isoObjId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, verified_sha256, status, created_by)
     VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'device_test', 'private', 'image/jpeg', 4096, $4, $4, 'ready', $5)`,
    [isoObjId, storInstId, `device_test/${isoObjId}.jpg`, isolatedSha, superAdmin.userId],
  );
  isolatedEvidenceId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind, warehouse_id, workstation_id, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, pixel_width, pixel_height, processing_state, original_ready, is_business_evidence)
     VALUES ($1, $2, $3, 'device_test', 'device_test', 'device_test', 'photo', $4, $5, $6, now(), 'device_monotonic_calibrated', $7, 4096, 'image/jpeg', 4032, 3024, 'ready', true, false)`,
    [isolatedEvidenceId, `cap-iso-${isolatedEvidenceId.slice(0, 6)}`, isoObjId, whId, stationId, superAdmin.userId, isolatedSha],
  );

  const awaitSha = sha256("awaiting-bytes");
  const awaitObjId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, status, created_by)
     VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'device_test', 'private', 'image/jpeg', 1024, $4, 'awaiting_upload', $5)`,
    [awaitObjId, storInstId, `device_test/${awaitObjId}.jpg`, awaitSha, superAdmin.userId],
  ).catch(async () => {
    // Fallback if storage_objects status constraint uses 'authorized' for initial pending upload
    await pool.query(
      `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, status, created_by)
       VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'device_test', 'private', 'image/jpeg', 1024, $4, 'authorized', $5)`,
      [awaitObjId, storInstId, `device_test/${awaitObjId}.jpg`, awaitSha, superAdmin.userId],
    );
  });
  awaitingEvidenceId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, processing_state, original_ready, is_business_evidence)
     VALUES ($1, $2, $3, 'device_test', 'device_test', 'device_test', 'photo', $4, now(), 'device_monotonic_calibrated', $5, 1024, 'image/jpeg', 'awaiting_upload', false, false)`,
    [awaitingEvidenceId, `cap-wait-${awaitingEvidenceId.slice(0, 6)}`, awaitObjId, superAdmin.userId, awaitSha],
  );

  const bizSha = sha256("customer-order-shot");
  const bizObjId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, verified_sha256, status, created_by)
     VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'inspection_shot', 'private', 'image/jpeg', 2048, $4, $4, 'ready', $5)`,
    [bizObjId, storInstId, `orders/${bizObjId}.jpg`, bizSha, superAdmin.userId],
  );
  businessEvidenceId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, pixel_width, pixel_height, processing_state, original_ready, is_business_evidence)
     VALUES ($1, $2, $3, 'pc_remote_mobile', 'system_captured', 'inspection_shot', 'photo', $4, now(), 'device_monotonic_calibrated', $5, 2048, 'image/jpeg', 3024, 3024, 'ready', true, true)`,
    [businessEvidenceId, `cap-biz-${businessEvidenceId.slice(0, 6)}`, bizObjId, superAdmin.userId, bizSha],
  );
});

after(async () => {
  await pool.end();
});

test("T49-1 (§113.3 Isolation): live inventory, isolated device_test probe command & customer-evidence isolation rejection", async () => {
  const ov0 = await superAdmin.client.fetch("/staff/admin/capture-verification/overview");
  assert(ov0.body.inventory.warehouses.some((w: any) => w.id === whId));
  assert(ov0.body.inventory.workstations.some((s: any) => s.id === stationId));
  assert.equal(ov0.body.real_hardware_gate.status_badge, "PENDING_REAL_HARDWARE");
  assert.equal(ov0.body.real_hardware_gate.ready_for_final_selection, false);

  const ordersBefore = (await pool.query<{ n: number }>(`SELECT count(*)::int as n FROM orders`)).rows[0].n;

  const probe = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/probe-command",
    {
      command_key: `PROBE-LAB-${randomUUID().slice(0, 8)}`,
      warehouse_id: whId,
      workstation_id: stationId,
      device_id: approvedDeviceId,
      capture_params: { resolution: "4032x3024", probe_only: false },
    },
    "POST",
    201,
  );
  assert.equal(probe.body.command.evidence_purpose, "device_test");
  assert.equal(probe.body.command.source_type, "device_test");
  assert.equal(probe.body.command.org_id, null);
  assert.equal(probe.body.command.order_id, null);
  assert.equal(probe.body.command.capture_params.probe_only, true, "Caller capture_params cannot override probe_only=true");

  // Record isolated lab harness run referencing isolated device_test probe + evidence
  const run = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationId,
      probe_command_id: probe.body.command.id,
      run_label: "Isolated Lab Harness Check",
      device_platform: "desktop_browser",
      device_model: "Mac Mini Host",
      os_version: "macOS 15",
      browser_or_app_version: "Chrome 131 Harness",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_is_canvas_fallback: false,
      still_original_width: 4032,
      still_original_height: 3024,
      still_original_sha256: isolatedSha,
      still_media_evidence_id: isolatedEvidenceId,
      video_recording_ok: true,
      video_mime_type: "video/webm",
      video_duration_sec: 15,
      preview_transport: "webrtc_lan",
      preview_webrtc_latency_ms: 85,
      control_ws_rtt_ms: 12,
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      wake_lock_supported: true,
      soak_duration_minutes: 5,
      verdict: "passed_isolated_harness",
      evidence_notes: "Lab harness verified control, freeze & SHA-256 checksum without customer traffic.",
    },
    "POST",
    201,
  );
  assert.equal(run.body.verdict, "passed_isolated_harness");

  // Referencing customer inspection_shot evidence MUST be rejected (422 CAPTURE_PROBE_ISOLATION_VIOLATION)
  const crossBiz = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Forbidden Customer Evidence Ref",
      device_platform: "desktop_browser",
      device_model: "Mac",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_is_canvas_fallback: false,
      still_media_evidence_id: businessEvidenceId,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_isolated_harness",
    },
    "POST",
    422,
  );
  assert.equal(crossBiz.body.error.code, "CAPTURE_PROBE_ISOLATION_VIOLATION");

  const ordersAfter = (await pool.query<{ n: number }>(`SELECT count(*)::int as n FROM orders`)).rows[0].n;
  assert.equal(ordersAfter, ordersBefore, "Probe runs must not touch customer orders");
});

test("T49-2 (Anti-Forgery): rejects canvas screenshots, localStorage, and lab-harness passing as passed_real_hardware at both API & DB", async () => {
  // 1. Canvas screenshot cannot pass (API 422)
  const canvasFail = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Fake Canvas Pass",
      device_platform: "ios_safari",
      device_model: "iPhone 15",
      os_version: "iOS 18",
      browser_or_app_version: "Safari 18",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "canvas_preview_rejected",
      still_is_canvas_fallback: true,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    422,
  );
  assert.equal(canvasFail.body.error.code, "CAPTURE_CANVAS_FALLBACK_FORBIDDEN");

  // 2. localStorage persistence cannot pass (API 422)
  const lsFail = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Fake localStorage Pass",
      device_platform: "android_chrome",
      device_model: "Pixel 8",
      os_version: "Android 15",
      browser_or_app_version: "Chrome 131",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_is_canvas_fallback: false,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "localstorage_rejected",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    422,
  );
  assert.equal(lsFail.body.error.code, "CAPTURE_LOCALSTORAGE_FORBIDDEN");

  // 3. Lab harness or non-real hardware cannot claim passed_real_hardware (API 422)
  const labFake = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Fake Harness as Real Hardware",
      device_platform: "desktop_browser",
      device_model: "Desktop Emulated",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_is_canvas_fallback: false,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    422,
  );
  assert.equal(labFake.body.error.code, "CAPTURE_REAL_HARDWARE_REQUIRED");

  // 4. Raw PostgreSQL CHECK constraint rejects forged row directly (SQLSTATE 23514)
  await assert.rejects(
    pool.query(
      `INSERT INTO capture_tech_verification_runs (
         run_label, device_platform, device_model, os_version, browser_or_app_version, network_topology,
         is_real_hardware, camera_permission_ok, still_capture_mode, still_is_canvas_fallback,
         preview_transport, local_persistence_backend, storage_direct_upload_ok,
         context_freeze_late_upload_ok, reconnect_resume_ok, verdict, recorded_by
       ) VALUES ('SQL Forgery', 'ios_safari', 'iPhone', '18', 'Safari', 'isolated_lab_harness', false, true, 'image_capture_api', false, 'webrtc_lan', 'indexeddb', true, true, true, 'passed_real_hardware', $1)`,
      [superAdmin.userId],
    ),
    (e: any) => e.code === "23514",
  );
});

test("T49-3 (§113.3 Decision Gate): blocks approved_with_real_devices until real iOS/Android/PC runs pass with MFA & SoD", async () => {
  // 1. Recording provisional harness decision works while awaiting physical devices
  const prov = await superAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "pending_real_device_verification",
      android_track: "pending_real_device_verification",
      decision_status: "provisional_harness_verified",
      rationale: "Lab harness validated probe protocol; physical iPhone+Android warehouse Wi-Fi verification pending.",
    },
    "POST",
    201,
  );
  assert.equal(prov.body.decision_status, "provisional_harness_verified");

  // 2. Attempting final sign-off without real runs fails closed (422 CAPTURE_DECISION_HARDWARE_INCOMPLETE)
  const premature = await reviewerAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "web_safari",
      android_track: "web_chrome",
      decision_status: "approved_with_real_devices",
      rationale: "Premature claim without physical devices.",
    },
    "POST",
    422,
  );
  assert.equal(premature.body.error.code, "CAPTURE_DECISION_HARDWARE_INCOMPLETE");

  // 3. Recording real hardware runs REQUIRES MFA (non-MFA rejected 403)
  await whAdminNoMfa.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "No MFA Real Probe",
      device_platform: "ios_safari",
      device_model: "iPhone 15 Pro",
      os_version: "iOS 18.1",
      browser_or_app_version: "Safari 18.1",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    403,
  );

  // Record 3 verified real-hardware runs (iOS native needed after Safari fallback, Android web Chrome pass, PC desktop pass)
  const iosFailWeb = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Real iPhone 15 Safari Fail",
      device_platform: "ios_safari",
      device_model: "iPhone 15",
      os_version: "iOS 18.1",
      browser_or_app_version: "Safari 18.1",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "canvas_preview_rejected",
      still_is_canvas_fallback: true,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: false,
      reconnect_resume_ok: false,
      verdict: "failed_capability",
      limitations: ["iOS Safari WebRTC camera preview fell back to canvas snapshot and killed background upload."],
    },
    "POST",
    201,
  );
  assert.equal(iosFailWeb.body.verdict, "failed_capability");

  const iosNativePass = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Real iPhone 15 AVFoundation Capture Pass",
      device_platform: "ios_native_capture",
      device_model: "iPhone 15",
      os_version: "iOS 18.1",
      browser_or_app_version: "QC-Capture-iOS 0.1.0-spike",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "native_avfoundation",
      still_is_canvas_fallback: false,
      still_original_width: 4032,
      still_original_height: 3024,
      still_original_sha256: isolatedSha,
      still_media_evidence_id: isolatedEvidenceId,
      video_recording_ok: true,
      video_mime_type: "video/quicktime",
      video_duration_sec: 120,
      preview_transport: "webrtc_lan",
      preview_webrtc_latency_ms: 95,
      control_ws_rtt_ms: 14,
      local_persistence_backend: "native_sandbox",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      wake_lock_supported: true,
      soak_duration_minutes: 60,
      verdict: "passed_real_hardware",
    },
    "POST",
    201,
  );
  const androidWebPass = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationId,
      device_id: approvedDeviceId,
      run_label: "Real Android Chrome Pass",
      device_platform: "android_chrome",
      device_model: "Xiaomi 14",
      os_version: "Android 14",
      browser_or_app_version: "Chrome 131",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_is_canvas_fallback: false,
      still_original_width: 4000,
      still_original_height: 3000,
      still_original_sha256: isolatedSha,
      still_media_evidence_id: isolatedEvidenceId,
      video_recording_ok: true,
      video_mime_type: "video/mp4",
      video_duration_sec: 120,
      preview_transport: "webrtc_lan",
      preview_webrtc_latency_ms: 88,
      control_ws_rtt_ms: 16,
      local_persistence_backend: "opfs",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      wake_lock_supported: true,
      soak_duration_minutes: 60,
      verdict: "passed_real_hardware",
    },
    "POST",
    201,
  );
  const pcPass = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationId,
      device_id: approvedDeviceId,
      run_label: "Real Warehouse PC Station Pass",
      device_platform: "desktop_browser",
      device_model: "Lenovo ThinkCentre",
      os_version: "Windows 11",
      browser_or_app_version: "Chrome 131",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_original_sha256: isolatedSha,
      still_media_evidence_id: isolatedEvidenceId,
      preview_transport: "webrtc_lan",
      preview_webrtc_latency_ms: 70,
      control_ws_rtt_ms: 10,
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      soak_duration_minutes: 60,
      verdict: "passed_real_hardware",
    },
    "POST",
    201,
  );

  // Self-attested runs with reused photos and no archived video cannot verify hardware.
  const ovReal = await reviewerAdmin.client.fetch("/staff/admin/capture-verification/overview");
  assert.equal(ovReal.body.real_hardware_gate.status_badge, "PENDING_REAL_HARDWARE");
  assert.equal(ovReal.body.real_hardware_gate.ios_track, "native_ios_avfoundation");
  assert.equal(ovReal.body.real_hardware_gate.android_track, "pending_real_device_verification");
  assert.deepEqual(ovReal.body.real_hardware_gate.required_native_platforms, ["ios"]);

  // Dual-control SoD: technician who recorded real runs CANNOT approve final decision (grant decide temporarily or test via super_admin who recorded)
  const saRun = await superAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "SA Recorded PC Pass",
      device_platform: "desktop_browser",
      device_model: "MacBook Pro",
      os_version: "macOS 15",
      browser_or_app_version: "Chrome 131",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "native_ios_avfoundation",
      android_track: "web_chrome",
      decision_status: "approved_with_real_devices",
      required_native_platforms: ["ios"],
      ios_run_id: iosNativePass.body.id,
      android_run_id: androidWebPass.body.id,
      pc_run_id: saRun.body.id,
      rationale: "Self-approval SoD violation test",
    },
    "POST",
    403,
  );

  // A different reviewer still cannot sign off with incomplete or reused originals.
  const refused = await reviewerAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "native_ios_avfoundation",
      android_track: "web_chrome",
      decision_status: "approved_with_real_devices",
      required_native_platforms: ["ios"],
      ios_run_id: iosNativePass.body.id,
      android_run_id: androidWebPass.body.id,
      pc_run_id: pcPass.body.id,
      supported_device_matrix: [
        { platform: "ios_native_capture", min_os_or_browser: "iOS 17+", supported: true },
        { platform: "android_chrome", min_os_or_browser: "Android 13+ Chrome 125+", supported: true },
      ],
      known_limitations: ["iOS Safari excluded from HD Capture due to Canvas fallback"],
      rationale: "Approved asymmetric architecture: iOS lightweight AVFoundation Capture + Android Chrome Web.",
    },
    "POST",
    422,
  );
  assert.equal(refused.body.error.code, "CAPTURE_DECISION_HARDWARE_INCOMPLETE");
});

test("T49-4 (Recommendation Engine & DB Immutability): track-run alignment & SQLSTATE 55000 triggers", async () => {
  const runsRes = await pool.query<any>(
    `SELECT * FROM capture_tech_verification_runs ORDER BY created_at ASC`,
  );
  const rec = evaluatePlatformTrackRecommendation(runsRes.rows);
  assert.equal(rec.ios_track, "native_ios_avfoundation");
  assert.equal(rec.android_track, "web_chrome");

  const iosNativeId = runsRes.rows.find((r) => r.device_platform === "ios_native_capture")!.id;
  const androidWebId = runsRes.rows.find((r) => r.device_platform === "android_chrome")!.id;
  const pcId = runsRes.rows.find((r) => r.device_platform === "desktop_browser" && r.is_real_hardware)!.id;

  // Mismatched track (claiming web_safari using an ios_native_capture run) rejected (422 CAPTURE_TRACK_RUN_MISMATCH)
  const mismatch = await reviewerAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "web_safari",
      android_track: "web_chrome",
      decision_status: "approved_with_real_devices",
      ios_run_id: iosNativeId,
      android_run_id: androidWebId,
      pc_run_id: pcId,
      rationale: "Track mismatch test",
    },
    "POST",
    422,
  );
  assert.equal(mismatch.body.error.code, "CAPTURE_TRACK_RUN_MISMATCH");

  // Both verification runs and route decisions are append-only (SQLSTATE 55000)
  await assert.rejects(
    pool.query(`UPDATE capture_tech_verification_runs SET verdict = 'failed_capability' WHERE id = $1`, [iosNativeId]),
    (e: any) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM capture_route_decisions WHERE decision_version = 1`),
    (e: any) => e.code === "55000",
  );
});

test("T49-5 (RBAC / i18n / adminTabs): strict permission isolation, bilingual errors & nav parity", async () => {
  await custA.client.fetch("/staff/admin/capture-verification/overview", undefined, "GET", 403);
  await inspectorStaff.client.fetch("/staff/admin/capture-verification/overview", undefined, "GET", 403);

  // warehouse_admin can read overview & record runs, but cannot decide final route (403)
  await whAdmin.client.fetch("/staff/admin/capture-verification/overview", undefined, "GET", 200);
  await whAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "pending_real_device_verification",
      android_track: "pending_real_device_verification",
      decision_status: "provisional_harness_verified",
      rationale: "Unauthorized role check",
    },
    "POST",
    403,
  );

  for (const code of [
    "CAPTURE_CANVAS_FALLBACK_FORBIDDEN",
    "CAPTURE_LOCALSTORAGE_FORBIDDEN",
    "CAPTURE_REAL_HARDWARE_REQUIRED",
    "CAPTURE_PROBE_ISOLATION_VIOLATION",
    "CAPTURE_DECISION_HARDWARE_INCOMPLETE",
    "CAPTURE_TRACK_RUN_MISMATCH",
    "CAPTURE_CAPABILITY_INCOMPLETE",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_CODE_49", "en-US"), `Missing en-US i18n for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_CODE_49", "zh-CN"), `Missing zh-CN i18n for ${code}`);
  }

  // Strict redline check: adminTabs unchanged
  assert.equal(staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/operations"), false);
  assert.equal(staffTabs("admin", ["super_admin"]).some(([p]) => p === "/admin/operations"), true);
  assert.equal(staffTabs("admin", ["warehouse_admin"]).some(([p]) => p === "/admin/media"), true);
  assert.equal(staffTabs("admin", ["reviewer"]).some(([p]) => p === "/admin/media"), true);
});

test("T49-6 (Hardening Guards): storage readiness, FK/ownership scope, platform alignment, MFA decisions & >50-run gate preservation", async () => {
  // 1. Decision without MFA is rejected (403)
  await reviewerNoMfa.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "pending_real_device_verification",
      android_track: "pending_real_device_verification",
      decision_status: "provisional_harness_verified",
      rationale: "No MFA reviewer must fail closed.",
    },
    "POST",
    403,
  );

  // 2. Non-ready awaiting_upload evidence/storage fails closed (422)
  const awaitRes = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Awaiting Upload Rejection",
      device_platform: "desktop_browser",
      device_model: "Mac Mini",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_media_evidence_id: awaitingEvidenceId,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_isolated_harness",
    },
    "POST",
    422,
  );
  assert.equal(awaitRes.body.error.code, "CAPTURE_PROBE_ISOLATION_VIOLATION");

  // 3. Unknown IDs -> 404 NOT_FOUND; cross-warehouse mismatch -> 422; revoked device -> 409; cancelled probe -> 422
  await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: randomUUID(),
      run_label: "Missing Warehouse",
      device_platform: "desktop_browser",
      device_model: "Mac",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      verdict: "pending_real_hardware",
      still_capture_mode: "image_capture_api",
      preview_transport: "unavailable",
      local_persistence_backend: "indexeddb",
    },
    "POST",
    404,
  );
  const crossWh = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationOtherId,
      run_label: "Cross-Warehouse Station Mismatch",
      device_platform: "desktop_browser",
      device_model: "Mac",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      verdict: "pending_real_hardware",
      still_capture_mode: "image_capture_api",
      preview_transport: "unavailable",
      local_persistence_backend: "indexeddb",
    },
    "POST",
    422,
  );
  assert.equal(crossWh.body.error.code, "WAREHOUSE_LOCATION_MISMATCH");

  await whAdmin.client.fetch(
    "/staff/admin/capture-verification/probe-command",
    {
      command_key: `PROBE-REV-${randomUUID().slice(0, 8)}`,
      device_id: revokedDeviceId,
    },
    "POST",
    409,
  );

  // Cancelled probe command cannot be linked to a passing run
  const cancProbe = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/probe-command",
    { command_key: `PROBE-CANC-${randomUUID().slice(0, 8)}`, warehouse_id: whId, workstation_id: stationId },
    "POST",
    201,
  );
  await pool.query(`UPDATE capture_commands SET command_status = 'cancelled', cancelled_at = now() WHERE id = $1`, [
    cancProbe.body.command.id,
  ]);
  const cancRun = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationId,
      probe_command_id: cancProbe.body.command.id,
      run_label: "Cancelled Probe Rejected",
      device_platform: "desktop_browser",
      device_model: "Mac",
      os_version: "macOS",
      browser_or_app_version: "Chrome",
      network_topology: "isolated_lab_harness",
      is_real_hardware: false,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_isolated_harness",
    },
    "POST",
    422,
  );
  assert.equal(cancRun.body.error.code, "CAPTURE_PROBE_ISOLATION_VIOLATION");

  // 4. Platform-to-mode mismatch rejected at API (422) and SQL (23514)
  const platMismatch = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      run_label: "Spoofed iOS Safari Native Mode",
      device_platform: "ios_safari",
      device_model: "iPhone 15",
      os_version: "iOS 18",
      browser_or_app_version: "Safari 18",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "native_avfoundation",
      preview_transport: "webrtc_lan",
      local_persistence_backend: "native_sandbox",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    422,
  );
  assert.equal(platMismatch.body.error.code, "CAPTURE_TRACK_RUN_MISMATCH");
  await assert.rejects(
    pool.query(
      `INSERT INTO capture_tech_verification_runs (
         run_label, device_platform, device_model, os_version, browser_or_app_version, network_topology,
         is_real_hardware, camera_permission_ok, still_capture_mode, still_is_canvas_fallback,
         preview_transport, local_persistence_backend, storage_direct_upload_ok,
         context_freeze_late_upload_ok, reconnect_resume_ok, verdict, recorded_by
       ) VALUES ('SQL Platform Drift', 'ios_safari', 'iPhone', '18', 'Safari', 'warehouse_wifi_lan', true, true, 'native_avfoundation', false, 'webrtc_lan', 'native_sandbox', true, true, true, 'passed_real_hardware', $1)`,
      [superAdmin.userId],
    ),
    (e: any) => e.code === "23514",
  );

  // 5. Contradictory required_native_platforms rejected at API (422) and duplicate/mismatch rejected at SQL (23514)
  const badNativeArr = await reviewerAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "native_ios_avfoundation",
      android_track: "web_chrome",
      decision_status: "pending_real_hardware",
      required_native_platforms: [],
      rationale: "Contradictory empty array check",
    },
    "POST",
    422,
  );
  assert.equal(badNativeArr.body.error.code, "CAPTURE_TRACK_RUN_MISMATCH");
  await assert.rejects(
    pool.query(
      `INSERT INTO capture_route_decisions (
         decision_version, ios_track, android_track, decision_status, required_native_platforms, rationale, proposed_by
       ) VALUES (9999, 'native_ios_avfoundation', 'web_chrome', 'pending_real_hardware', ARRAY['ios', 'ios']::text[], 'SQL dup check', $1)`,
      [reviewerAdmin.userId],
    ),
    (e: any) => e.code === "23514",
  );

  // 6. Quarantining evidence post-run blocks approved_with_real_devices sign-off (422)
  const qObjId = randomUUID();
  const qSha = sha256("post-run-quarantine-shot");
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, verified_sha256, status, created_by)
     VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'device_test', 'private', 'image/jpeg', 4096, $4, $4, 'ready', $5)`,
    [qObjId, storInstId, `device_test/${qObjId}.jpg`, qSha, superAdmin.userId],
  );
  const qEvId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind, warehouse_id, workstation_id, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, pixel_width, pixel_height, processing_state, original_ready, is_business_evidence)
     VALUES ($1, $2, $3, 'device_test', 'device_test', 'device_test', 'photo', $4, $5, $6, now(), 'device_monotonic_calibrated', $7, 4096, 'image/jpeg', 4032, 3024, 'ready', true, false)`,
    [qEvId, `cap-q-${qEvId.slice(0, 6)}`, qObjId, whId, stationId, superAdmin.userId, qSha],
  );
  const qRun = await whAdmin.client.fetch(
    "/staff/admin/capture-verification/runs",
    {
      warehouse_id: whId,
      workstation_id: stationId,
      run_label: "PC Run Prior to Evidence Quarantine",
      device_platform: "desktop_browser",
      device_model: "ThinkCentre",
      os_version: "Windows 11",
      browser_or_app_version: "Chrome 131",
      network_topology: "warehouse_wifi_lan",
      is_real_hardware: true,
      camera_permission_ok: true,
      still_capture_mode: "image_capture_api",
      still_original_sha256: qSha,
      still_media_evidence_id: qEvId,
      preview_transport: "webrtc_lan",
      local_persistence_backend: "indexeddb",
      storage_direct_upload_ok: true,
      context_freeze_late_upload_ok: true,
      reconnect_resume_ok: true,
      verdict: "passed_real_hardware",
    },
    "POST",
    201,
  );
  await pool.query(`UPDATE media_evidence_records SET processing_state = 'quarantined', quarantine_reason = 'Spike integrity hold' WHERE id = $1`, [
    qEvId,
  ]);
  const runsAll = (await pool.query<any>(`SELECT id, device_platform FROM capture_tech_verification_runs WHERE is_real_hardware = true AND verdict = 'passed_real_hardware'`)).rows;
  const qBlocked = await reviewerAdmin.client.fetch(
    "/staff/admin/capture-verification/decisions",
    {
      ios_track: "native_ios_avfoundation",
      android_track: "web_chrome",
      decision_status: "approved_with_real_devices",
      ios_run_id: runsAll.find((r) => r.device_platform === "ios_native_capture")!.id,
      android_run_id: runsAll.find((r) => r.device_platform === "android_chrome")!.id,
      pc_run_id: qRun.body.id,
      rationale: "Should fail because PC run evidence became quarantined",
    },
    "POST",
    422,
  );
  assert.equal(qBlocked.body.error.code, "CAPTURE_PROBE_ISOLATION_VIOLATION");

  // 7. Inserting 55 newer isolated_lab_harness runs must NOT evict earlier real-hardware passes from real_hardware_gate
  for (let i = 0; i < 55; i++) {
    await pool.query(
      `INSERT INTO capture_tech_verification_runs (
         run_label, device_platform, device_model, os_version, browser_or_app_version, network_topology,
         is_real_hardware, camera_permission_ok, still_capture_mode, still_is_canvas_fallback,
         preview_transport, local_persistence_backend, storage_direct_upload_ok,
         context_freeze_late_upload_ok, reconnect_resume_ok, verdict, recorded_by
       ) VALUES ($1, 'desktop_browser', 'LabVM', 'Linux', 'Chromium', 'isolated_lab_harness', false, true, 'image_capture_api', false, 'webrtc_lan', 'indexeddb', true, true, true, 'passed_isolated_harness', $2)`,
      [`Harness Volume Fill #${i}`, whAdmin.userId],
    );
  }
  const ovAfterBulk = await reviewerAdmin.client.fetch("/staff/admin/capture-verification/overview");
  assert.equal(ovAfterBulk.body.runs.length, 50, "Display table paginates latest 50");
  assert.equal(ovAfterBulk.body.real_hardware_gate.status_badge, "PENDING_REAL_HARDWARE", "Harness volume cannot turn incomplete physical evidence into verified hardware");
});
