import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import sharp from "sharp";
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
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { MOBILE_INVENTORY_ACTIONS } = await import("../packages/core/mobile-workbench");
const { renderLabelPng } = await import("../packages/core/labels");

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
        ...(body !== undefined && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin,
      },
      body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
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
    [userId, `EMP-${userId.slice(0, 8)}`, email, allowedWarehouseIds ?? []],
  );
  const client = new Client();
  await client.loginEmail(email, true);
  return { client, userId, email };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  const rCode = `RCW76${userId.slice(0, 6).toUpperCase()}`;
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

async function createWarehouse(code: string, nameZh: string, nameEn: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, $3, $4, 'active', true, true, true)`,
    [id, code, nameZh, nameEn],
  );
  return id;
}

async function createReadyMedia(uploadedBy: string, kind: "intake_outer" | "label_photo" = "intake_outer") {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by, captured_at)
     VALUES ($1, $2, $3, 'image/png', 256, $4, 'ready', $5, now())`,
    [id, kind, `tests/wave76/${id}.png`, sha256(id), uploadedBy],
  );
  return id;
}

let warehouseAId: string;
let warehouseBId: string;
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let receiverA: Awaited<ReturnType<typeof createStaff>>;
let inspectorAll: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;
let customer: Awaited<ReturnType<typeof createCustomer>>;

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, {
      env: { ...process.env, DATABASE_URL: target },
      stdio: "pipe",
    });
  }

  warehouseAId = await createWarehouse("WH-W76-A", "测试A仓", "Wave 76 Warehouse A");
  warehouseBId = await createWarehouse("WH-W76-B", "测试B仓", "Wave 76 Warehouse B");

  superAdmin = await createStaff(["super_admin"], "w76-super");
  receiverA = await createStaff(["receiver"], "w76-rcv", [warehouseAId]);
  inspectorAll = await createStaff(["inspector"], "w76-ins", [warehouseAId, warehouseBId]);
  supportStaff = await createStaff(["support"], "w76-sup");
  financeStaff = await createStaff(["finance"], "w76-fin");
  whAdmin = await createStaff(["warehouse_admin"], "w76-wha", [warehouseAId, warehouseBId]);
  customer = await createCustomer("w76-cust");
});

after(async () => {
  await pool.end();
});

test("T76-1 (§87.5 / G06): mobile home derives server-only role capabilities, rejects gated TASK-214B actions, and denies customers", async () => {
  await customer.client.fetch("/staff/mobile/home", undefined, "GET", 403);

  const rcvHome = await receiverA.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(rcvHome.body.capabilities.fixed_capture_station.enabled, true);
  assert.equal(rcvHome.body.capabilities.scan_lookup.enabled, true);
  assert.equal(rcvHome.body.capabilities.receiving_intake.enabled, true);
  assert.equal(rcvHome.body.capabilities.exception_report.enabled, true);
  assert.equal(rcvHome.body.capabilities.inbox_notifications.enabled, true);
  assert.equal(rcvHome.body.capabilities.inventory_putaway_move.enabled, true);
  assert.equal(rcvHome.body.capabilities.stocktake.enabled, true);
  assert.equal(rcvHome.body.capabilities.stocktake.approval_pc_sod_only, true);
  assert.equal(rcvHome.body.capabilities.picking_packing.enabled, false);
  assert.equal(rcvHome.body.capabilities.outbound_handover.enabled, false);
  assert.deepEqual(rcvHome.body.authorized_warehouses.map((w: { id: string }) => w.id), [warehouseAId]);

  const supHome = await supportStaff.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(supHome.body.capabilities.fixed_capture_station.enabled, false);
  assert.equal(supHome.body.capabilities.scan_lookup.enabled, false);
  assert.equal(supHome.body.capabilities.receiving_intake.enabled, false);
  assert.equal(supHome.body.capabilities.exception_report.enabled, true);
  assert.equal(supHome.body.capabilities.inbox_notifications.enabled, true);

  const finHome = await financeStaff.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(finHome.body.capabilities.fixed_capture_station.enabled, false);
  assert.equal(finHome.body.capabilities.receiving_intake.enabled, false);
  assert.equal(finHome.body.capabilities.exception_report.enabled, false);
  assert.equal(finHome.body.capabilities.inbox_notifications.enabled, true);

  // Support cannot call fixed station, scan, or receiving intake directly on HTTP API
  await supportStaff.client.fetch("/staff/mobile/mode-switch", { mode: "fixed_capture_station" }, "POST", 403);
  await supportStaff.client.fetch("/staff/mobile/scan", { code: "PKG-NONEXISTENT" }, "POST", 403);
  const supMedia = await createReadyMedia(supportStaff.userId);
  const blockedIntake = await supportStaff.client.fetch(
    "/staff/mobile/receiving/intake",
    { tracking_no: "TRK-W76-BLOCKED", outer_media_ids: [supMedia], condition_note: "Should fail role check" },
    "POST",
    403,
  );
  assert.equal(blockedIntake.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");

  // P1-1 parity: super_admin & support do not receive false receiving_intake or package_id receiving_exception capability
  const superHome = await superAdmin.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(superHome.body.capabilities.receiving_intake.enabled, false);
  assert.equal(superHome.body.capabilities.exception_report.receiving_exception_enabled, false);
  assert.equal(superHome.body.capabilities.exception_report.incident_report_enabled, true);

  assert.equal(supHome.body.capabilities.exception_report.receiving_exception_enabled, false);
  assert.equal(supHome.body.capabilities.exception_report.incident_report_enabled, true);
  const supportPkgExc = await supportStaff.client.fetch(
    "/staff/mobile/exceptions",
    { package_id: randomUUID(), exception_type: "damaged_outer", note: "Support cannot file parcel receiving exception" },
    "POST",
    403,
  );
  assert.equal(supportPkgExc.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");

  // inspector scan_lookup supports P*/S*/location, and rejects waybill fallback with 403 MOBILE_CAPABILITY_NOT_GRANTED
  const insHome = await inspectorAll.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(insHome.body.capabilities.scan_lookup.enabled, true);
  assert.equal(insHome.body.capabilities.scan_lookup.waybill_lookup_enabled, false);
  const insWaybill = await inspectorAll.client.fetch("/staff/mobile/scan", { code: "TRK-WAYBILL-ONLY-001" }, "POST", 403);
  assert.equal(insWaybill.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");

  // All mobile inventory/outbound operational actions strictly deny unauthorized roles (finance/support) with 403 MOBILE_CAPABILITY_NOT_GRANTED
  for (const act of MOBILE_INVENTORY_ACTIONS) {
    const denied = await financeStaff.client.fetch(`/staff/mobile/inventory/${act}`, { reason: "attempt" }, "POST", 403);
    assert.equal(denied.body.error.code, "MOBILE_CAPABILITY_NOT_GRANTED");
  }
});

test("T76-2 (§114.4): fixed capture station vs handheld mobile separation requires explicit release of active device control lease + session immutability", async () => {
  const deviceId = randomUUID();
  const leaseId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, auth_generation
     ) VALUES ($1, $2, $3, 'camera', 'warehouse_owned', $4, 'approved', 'online', 1)`,
    [deviceId, `CAM-W76-${deviceId.slice(0, 6)}`, warehouseAId, sha256(`fp-${deviceId}`)],
  );
  await pool.query(
    `INSERT INTO device_control_leases (id, device_id, holder_user_id, auth_generation, lease_token_hash, status, expires_at)
     VALUES ($1, $2, $3, 1, $4, 'active', now() + interval '20 minutes')`,
    [leaseId, deviceId, inspectorAll.userId, sha256(`lease-${leaseId}`)],
  );

  // P2-3: fixed_capture_station requires device_id & warehouse_id consistency
  await inspectorAll.client.fetch("/staff/mobile/mode-switch", { mode: "fixed_capture_station" }, "POST", 422);
  await inspectorAll.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "fixed_capture_station", device_id: deviceId, warehouse_id: warehouseBId },
    "POST",
    422,
  );

  // Seed an unread inbox notification for inspectorAll to verify fixed_capture_station mode NEVER leaks personal inbox
  await pool.query(
    `INSERT INTO notifications (id, user_id, template, locale, payload, dedupe_key)
     VALUES ($1, $2, 'order.exception', 'zh-CN', '{}'::jsonb, $3)`,
    [randomUUID(), inspectorAll.userId, `w76-fixed-isolation-${randomUUID()}`],
  );

  const fixedSw = await inspectorAll.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "fixed_capture_station", device_id: deviceId, warehouse_id: warehouseAId },
    "POST",
    200,
  );
  assert.equal(fixedSw.body.session.mode, "fixed_capture_station");
  assert.equal(fixedSw.body.session.active_lease_id, leaseId);

  // P0-2: While in fixed_capture_station mode, /home redacts personal inbox/drafts and ALL handheld endpoints block 409 MOBILE_MODE_HANDOFF_REQUIRED
  const fixedHome = await inspectorAll.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(fixedHome.body.mode_isolation, "fixed_capture_station");
  assert.equal(fixedHome.body.unread_inbox_count, 0);
  assert.deepEqual(fixedHome.body.unread_inbox_preview, []);
  assert.deepEqual(fixedHome.body.recent_offline_drafts, []);
  assert(fixedHome.body.available_station_devices.some((d: { id: string }) => d.id === deviceId));

  const fixedScanErr = await inspectorAll.client.fetch("/staff/mobile/scan", { code: "PKG-NONEXISTENT" }, "POST", 409);
  assert.equal(fixedScanErr.body.error.code, "MOBILE_MODE_HANDOFF_REQUIRED");
  const fixedInboxErr = await inspectorAll.client.fetch("/staff/mobile/inbox", undefined, "GET", 409);
  assert.equal(fixedInboxErr.body.error.code, "MOBILE_MODE_HANDOFF_REQUIRED");
  const fixedSyncErr = await inspectorAll.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    { drafts: [{ client_draft_id: `draft-blocked-${randomUUID()}`, draft_kind: "scan_note", payload: { code: "PKG-NONEXISTENT" } }] },
    "POST",
    409,
  );
  assert.equal(fixedSyncErr.body.error.code, "MOBILE_MODE_HANDOFF_REQUIRED");

  // Switching directly to handheld_mobile without releasing active lease fails 409 MOBILE_MODE_HANDOFF_REQUIRED
  const conflict = await inspectorAll.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "handheld_mobile" },
    "POST",
    409,
  );
  assert.equal(conflict.body.error.code, "MOBILE_MODE_HANDOFF_REQUIRED");

  // Confirm lease is still active
  const stillActive = (await pool.query<{ status: string }>(`SELECT status FROM device_control_leases WHERE id = $1`, [leaseId])).rows[0];
  assert.equal(stillActive.status, "active");

  // With release_active_lease: true -> lease released cleanly, old mobile session handed_off, new handheld session active
  const handedOff = await inspectorAll.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "handheld_mobile", release_active_lease: true, handoff_reason: "Inspector left photo bay for aisle scan" },
    "POST",
    200,
  );
  assert.equal(handedOff.body.released_leases_count, 1);
  assert.equal(handedOff.body.session.mode, "handheld_mobile");

  const leaseAfter = (await pool.query<{ status: string; end_reason: string }>(`SELECT status, end_reason FROM device_control_leases WHERE id = $1`, [leaseId])).rows[0];
  assert.equal(leaseAfter.status, "released");
  assert.match(leaseAfter.end_reason, /aisle scan/i);

  // 55000 trigger blocks DELETE on mobile_terminal_sessions
  await assert.rejects(
    pool.query(`DELETE FROM mobile_terminal_sessions WHERE id = $1`, [fixedSw.body.session.id]),
    (err: { code?: string }) => err.code === "55000",
  );
});

test("T76-3 (Ready Backends & Warehouse Scope): enforces staff allowed_warehouse_ids and delegates scan, receiving intake, exceptions, and inbox reads", async () => {
  const mediaId = await createReadyMedia(receiverA.userId);

  // Restricted warehouse scope rejection: receiverA only owns warehouseAId -> warehouseBId is denied
  const outOfScope = await receiverA.client.fetch(
    "/staff/mobile/receiving/intake",
    {
      tracking_no: `TRK-W76-DENY-${randomUUID().slice(0, 6)}`,
      warehouse_id: warehouseBId,
      outer_media_ids: [mediaId],
      condition_note: "Attempt check-in to unassigned warehouse B",
    },
    "POST",
    403,
  );
  assert.equal(outOfScope.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // Authorized check-in in warehouseAId creates a real packages row
  const tracking = `TRK-W76-OK-${randomUUID().slice(0, 6)}`;
  const intakeRes = await receiverA.client.fetch(
    "/staff/mobile/receiving/intake",
    {
      tracking_no: tracking,
      carrier_code: "SF",
      weight_g: 850,
      warehouse_id: warehouseAId,
      outer_media_ids: [mediaId],
      outer_condition: "crushed",
      condition_note: "Outer corner crushed during transit; received at Dock A",
    },
    "POST",
    201,
  );
  const pkgId = intakeRes.body.parcel.id as string;
  assert(pkgId);
  assert.match(intakeRes.body.pc_handoff_url, new RegExp(`/wh/identify\\?package_id=${pkgId}`));

  // Scan the tracking code just checked in -> delegates to scanWarehouseCode + PC scan link
  const scanRes = await receiverA.client.fetch("/staff/mobile/scan", { code: tracking }, "POST", 200);
  assert.equal(scanRes.body.pc_handoff_url, `/wh/scan?code=${encodeURIComponent(tracking)}`);

  const parcelCode = (await pool.query<{ code: string }>("select code from packages where id = $1", [pkgId])).rows[0].code;
  const scanImage = new FormData();
  const labelImage = await sharp(await renderLabelPng(parcelCode, "package")).jpeg({ quality: 92 }).toBuffer();
  scanImage.set("image", new Blob([new Uint8Array(labelImage)], { type: "image/jpeg" }), "label.jpg");
  const imageResult = await receiverA.client.fetch("/staff/mobile/scan/image", scanImage, "POST", 200);
  assert.equal(imageResult.body.pc_handoff_url, `/wh/scan?code=${encodeURIComponent(parcelCode)}`);
  await supportStaff.client.fetch("/staff/mobile/scan/image", scanImage, "POST", 403);
  await customer.client.fetch("/staff/mobile/scan/image", scanImage, "POST", 403);

  const invalidScan = new FormData();
  invalidScan.set("image", new Blob(["invalid jpeg"], { type: "image/jpeg" }), "invalid.jpg");
  const scanFailed = await receiverA.client.fetch("/staff/mobile/scan/image", invalidScan, "POST", 422);
  assert.equal(scanFailed.body.error.code, "BARCODE_NOT_DECODED");

  // File receiving exception on the checked-in parcel -> delegates to recordReceivingException (using a fresh label_photo asset)
  const excMediaId = await createReadyMedia(receiverA.userId, "label_photo");
  const excRes = await receiverA.client.fetch(
    "/staff/mobile/exceptions",
    {
      package_id: pkgId,
      exception_type: "damaged_outer",
      note: "Mobile quick-photo exception report for crushed box corner",
      evidence_media_ids: [excMediaId],
    },
    "POST",
    201,
  );
  assert.equal(excRes.body.source, "receiving_exception");
  assert.equal(excRes.body.pc_handoff_url, `/wh/identify?package_id=${pkgId}`);

  // Inbox listing + mark read via /staff/mobile/inbox*
  const notifId = randomUUID();
  await pool.query(
    `INSERT INTO notifications (id, user_id, template, locale, payload, dedupe_key)
     VALUES ($1, $2, 'order.exception', 'zh-CN', $3::jsonb, $4)`,
    [notifId, receiverA.userId, JSON.stringify({ tracking_no: tracking }), `w76-inbox-${notifId}`],
  );
  const inboxBefore = await receiverA.client.fetch("/staff/mobile/inbox?unread=1", undefined, "GET", 200);
  assert(inboxBefore.body.rows.some((r: { id: string }) => r.id === notifId));

  await receiverA.client.fetch(`/staff/mobile/inbox/${notifId}/read`, {}, "POST", 200);
  const inboxAfter = await receiverA.client.fetch("/staff/mobile/inbox?unread=1", undefined, "GET", 200);
  assert(!inboxAfter.body.rows.some((r: { id: string }) => r.id === notifId));

  // P0-1 cross-warehouse isolation across scan, omitted-warehouse intake, parcel exception, and item incident
  const whBMedia = await createReadyMedia(whAdmin.userId);
  const whBTracking = `TRK-W76-WHB-${randomUUID().slice(0, 6)}`;
  const whBIntake = await whAdmin.client.fetch(
    "/staff/mobile/receiving/intake",
    {
      tracking_no: whBTracking,
      warehouse_id: warehouseBId,
      outer_media_ids: [whBMedia],
      condition_note: "Checked into Warehouse B only",
    },
    "POST",
    201,
  );
  const pkgBId = whBIntake.body.parcel.id as string;
  const pkgBRow = (await pool.query<{ code: string }>(`SELECT code FROM packages WHERE id = $1`, [pkgBId])).rows[0];
  const itemBId = randomUUID();
  const itemBCode = `S-${randomUUID().slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, intake_batch_id, custody_state, identity_state, condition_state, received_at)
     VALUES ($1, $2, NULL, $3, $4, 'received', 'identified', 'intact', now())`,
    [itemBId, itemBCode, pkgBId, randomUUID()],
  );

  // receiverA (scoped ONLY to warehouseAId) cannot scan pkgB, scan waybill of pkgB, scan itemB, file exception on pkgB, or file incident on itemB
  const crossScanPkg = await receiverA.client.fetch("/staff/mobile/scan", { code: pkgBRow.code }, "POST", 403);
  assert.equal(crossScanPkg.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const crossScanItem = await receiverA.client.fetch("/staff/mobile/scan", { code: itemBCode }, "POST", 403);
  assert.equal(crossScanItem.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const crossExcPkg = await receiverA.client.fetch(
    "/staff/mobile/exceptions",
    { package_id: pkgBId, exception_type: "damaged_outer", note: "Cross warehouse package exception attempt" },
    "POST",
    403,
  );
  assert.equal(crossExcPkg.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const itemAId = randomUUID();
  const itemACode = `S-${randomUUID().slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, intake_batch_id, custody_state, identity_state, condition_state, received_at)
     VALUES ($1, $2, NULL, $3, $4, 'received', 'identified', 'intact', now())`,
    [itemAId, itemACode, pkgId, randomUUID()],
  );

  const crossExcItem = await receiverA.client.fetch(
    "/staff/mobile/exceptions",
    { item_id: itemBId, kind: "damage", note: "Cross warehouse item incident attempt" },
    "POST",
    403,
  );
  assert.equal(crossExcItem.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");
  const crossDualField = await receiverA.client.fetch(
    "/staff/mobile/exceptions",
    { item_id: itemBId, item_code: itemACode, kind: "damage", note: "Dual-field bypass attempt with Warehouse A code and Warehouse B id" },
    "POST",
    403,
  );
  assert.equal(crossDualField.body.error.code, "MOBILE_WAREHOUSE_SCOPE_DENIED");

  // Omitting warehouse_id on mobile intake defaults strictly to receiverA's authorized warehouseAId (never Warehouse B)
  const omittedWhMedia = await createReadyMedia(receiverA.userId);
  const omittedIntake = await receiverA.client.fetch(
    "/staff/mobile/receiving/intake",
    {
      tracking_no: `TRK-W76-DEFWH-${randomUUID().slice(0, 6)}`,
      outer_media_ids: [omittedWhMedia],
      condition_note: "Default warehouse resolution check for receiverA",
    },
    "POST",
    201,
  );
  const omittedPkgWh = (await pool.query<{ warehouse_id: string }>(`SELECT warehouse_id FROM packages WHERE id = $1`, [omittedIntake.body.parcel.id])).rows[0];
  assert.equal(omittedPkgWh.warehouse_id, warehouseAId);
});

test("T76-4 (T41 Offline Sync & Instant Revocation): idempotent replay, conflict_needs_pc, permission rejection, live revocation & 55000 draft lock", async () => {
  const mediaId1 = await createReadyMedia(whAdmin.userId);
  const mediaId2 = await createReadyMedia(whAdmin.userId);
  const clientDraftOk = `draft-ok-${randomUUID()}`;
  const clientDraftConflict = `draft-conflict-${randomUUID()}`;
  const trackingSync = `TRK-W76-SYNC-${randomUUID().slice(0, 6)}`;

  // Create a package whose revision will be bumped before offline conflict sync arrives
  const seedPkg = await whAdmin.client.fetch(
    "/staff/mobile/receiving/intake",
    {
      tracking_no: `TRK-W76-REV-${randomUUID().slice(0, 6)}`,
      warehouse_id: warehouseAId,
      outer_media_ids: [mediaId1],
      condition_note: "Initial dock check-in before revision bump",
    },
    "POST",
    201,
  );
  const seedPkgId = seedPkg.body.parcel.id as string;
  const currentRev = Number(seedPkg.body.parcel.revision ?? 1);
  // Bump revision via live exception so expected_revision = currentRev is stale
  await whAdmin.client.fetch(
    "/staff/mobile/exceptions",
    {
      package_id: seedPkgId,
      revision: currentRev,
      exception_type: "missing_component",
      note: "Live PC check bumped parcel revision first",
    },
    "POST",
    201,
  );

  // Sync batch of 2 drafts: 1 valid receiving intake + 1 stale-revision exception conflict
  const sync1 = await whAdmin.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    {
      drafts: [
        {
          client_draft_id: clientDraftOk,
          draft_kind: "receiving_intake",
          warehouse_id: warehouseAId,
          payload: {
            tracking_no: trackingSync,
            outer_media_ids: [mediaId2],
            condition_note: "Captured offline during aisle WiFi drop",
          },
        },
        {
          client_draft_id: clientDraftConflict,
          draft_kind: "exception_report",
          warehouse_id: warehouseAId,
          expected_revision: currentRev,
          payload: {
            package_id: seedPkgId,
            exception_type: "damaged_outer",
            note: "Offline exception filed against stale parcel revision",
          },
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(sync1.body.synced_count, 2);
  const okItem = sync1.body.results.find((r: { client_draft_id: string }) => r.client_draft_id === clientDraftOk);
  const conflictItem = sync1.body.results.find((r: { client_draft_id: string }) => r.client_draft_id === clientDraftConflict);
  assert.equal(okItem.status, "committed");
  assert.equal(okItem.deduped, false);
  assert.equal(okItem.committed_entity_type, "package");
  assert(okItem.committed_entity_id);
  assert.equal(conflictItem.status, "conflict_needs_pc");
  assert.equal(conflictItem.error_code, "MOBILE_OFFLINE_DRAFT_CONFLICT");
  assert.equal(conflictItem.pc_handoff_url, `/wh/identify?package_id=${seedPkgId}`);

  // Replaying exact same client_draft_ids returns deduped: true without double-creating parcels
  const replay = await whAdmin.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    {
      drafts: [
        {
          client_draft_id: clientDraftOk,
          draft_kind: "receiving_intake",
          warehouse_id: warehouseAId,
          payload: { tracking_no: trackingSync, outer_media_ids: [mediaId2], condition_note: "replay" },
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(replay.body.results[0].deduped, true);
  assert.equal(replay.body.results[0].committed_entity_id, okItem.committed_entity_id);
  const pkgCount = (await pool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM packages WHERE id = $1`, [okItem.committed_entity_id])).rows[0];
  assert.equal(Number(pkgCount.cnt), 1);
  const draftCount = (
    await pool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM mobile_offline_drafts WHERE user_id = $1 AND client_draft_id = $2`, [whAdmin.userId, clientDraftOk])
  ).rows[0];
  assert.equal(Number(draftCount.cnt), 1);

  // 55000 immutability triggers block UPDATE & DELETE on mobile_offline_drafts
  await assert.rejects(
    pool.query(`UPDATE mobile_offline_drafts SET status = 'committed' WHERE user_id = $1 AND client_draft_id = $2`, [whAdmin.userId, clientDraftConflict]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM mobile_offline_drafts WHERE user_id = $1 AND client_draft_id = $2`, [whAdmin.userId, clientDraftOk]),
    (err: { code?: string }) => err.code === "55000",
  );

  // Permission downgrade before offline draft sync: remove receiver role from a staff keeping inbox (e.g., support) -> rejected_permission
  const tempStaff = await createStaff(["receiver", "support"], "w76-downgrade", [warehouseAId]);
  const downgradingMedia = await createReadyMedia(tempStaff.userId);
  await pool.query(`DELETE FROM staff_roles WHERE user_id = $1 AND role = 'receiver'`, [tempStaff.userId]);
  const downgradedSync = await tempStaff.client.fetch(
    "/staff/mobile/offline-drafts/sync",
    {
      drafts: [
        {
          client_draft_id: `draft-perm-${randomUUID()}`,
          draft_kind: "receiving_intake",
          warehouse_id: warehouseAId,
          payload: {
            tracking_no: `TRK-W76-DOWN-${randomUUID().slice(0, 6)}`,
            outer_media_ids: [downgradingMedia],
            condition_note: "Offline intake synced after receiver role removed",
          },
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(downgradedSync.body.results[0].status, "rejected_permission");
  assert.equal(downgradedSync.body.results[0].error_code, "MOBILE_CAPABILITY_NOT_GRANTED");

  // Instant revocation on staff_profiles offboard / permission wipe -> 403 MOBILE_SESSION_REVOKED and active mobile_terminal_sessions marked revoked
  const switchForRevoke = await tempStaff.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "handheld_mobile", warehouse_id: warehouseAId },
    "POST",
    200,
  );
  assert.equal(switchForRevoke.body.session.status, "active");

  await pool.query(`UPDATE staff_profiles SET employment_status = 'offboarded' WHERE user_id = $1`, [tempStaff.userId]);
  const revokedHome = await tempStaff.client.fetch("/staff/mobile/home", undefined, "GET", 403);
  assert.equal(revokedHome.body.error.code, "MOBILE_SESSION_REVOKED");

  const sessionAfter = (
    await pool.query<{ status: string; end_reason: string }>(`SELECT status, end_reason FROM mobile_terminal_sessions WHERE id = $1`, [switchForRevoke.body.session.id])
  ).rows[0];
  assert.equal(sessionAfter.status, "revoked");
  assert.equal(sessionAfter.end_reason, "live_auth_revocation");

  // P1-2: role downgrade from fixed_capture_station immediately revokes active fixed session & lease
  const downStaff = await createStaff(["inspector", "support"], "w76-fixed-down", [warehouseAId]);
  const downDevId = randomUUID();
  const downLeaseId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, auth_generation
     ) VALUES ($1, $2, $3, 'camera', 'warehouse_owned', $4, 'approved', 'online', 1)`,
    [downDevId, `CAM-DWN-${downDevId.slice(0, 6)}`, warehouseAId, sha256(`fp-${downDevId}`)],
  );
  await pool.query(
    `INSERT INTO device_control_leases (id, device_id, holder_user_id, auth_generation, lease_token_hash, status, expires_at)
     VALUES ($1, $2, $3, 1, $4, 'active', now() + interval '20 minutes')`,
    [downLeaseId, downDevId, downStaff.userId, sha256(`lease-${downLeaseId}`)],
  );
  const fixedDownSess = await downStaff.client.fetch(
    "/staff/mobile/mode-switch",
    { mode: "fixed_capture_station", device_id: downDevId, warehouse_id: warehouseAId },
    "POST",
    200,
  );
  await pool.query(`DELETE FROM staff_roles WHERE user_id = $1 AND role = 'inspector'`, [downStaff.userId]);
  const afterDowngradeHome = await downStaff.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(afterDowngradeHome.body.active_session, null);
  assert.deepEqual(afterDowngradeHome.body.active_device_leases, []);
  const revokedFixedRow = (await pool.query<{ status: string; end_reason: string }>(`SELECT status, end_reason FROM mobile_terminal_sessions WHERE id = $1`, [fixedDownSess.body.session.id])).rows[0];
  assert.equal(revokedFixedRow.status, "revoked");
  assert.equal(revokedFixedRow.end_reason, "permission_downgrade");
  const revokedLeaseRow = (await pool.query<{ status: string; end_reason: string }>(`SELECT status, end_reason FROM device_control_leases WHERE id = $1`, [downLeaseId])).rows[0];
  assert.equal(revokedLeaseRow.status, "revoked");
  assert.equal(revokedLeaseRow.end_reason, "permission_downgrade");

  // P2-1 custom RBAC role: finance preset (no capture station, both warehouses) + active custom role (qc.execute, scoped to warehouseAId)
  // grants fixed_capture_station and intersects warehouse scope to [warehouseAId]
  const customStaff = await createStaff(["finance"], "w76-custom-rbac", [warehouseAId, warehouseBId]);
  const customRoleId = randomUUID();
  await pool.query(
    `INSERT INTO rbac_roles (id, role_code, display_name_zh, display_name_en, permissions, status, created_by)
     VALUES ($1, $2, '移动摄影自定义角色', 'Custom Mobile Capture', ARRAY['qc.execute']::text[], 'active', $3)`,
    [customRoleId, `CUSTOM_MOB_${customRoleId.slice(0, 6)}`, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO staff_custom_role_assignments (user_id, role_id, warehouse_scope, assigned_by)
     VALUES ($1, $2, $3::text[], $4)`,
    [customStaff.userId, customRoleId, [warehouseAId], superAdmin.userId],
  );
  const customHome = await customStaff.client.fetch("/staff/mobile/home", undefined, "GET", 200);
  assert.equal(customHome.body.capabilities.fixed_capture_station.enabled, true);
  assert(customHome.body.effective_permissions.includes("qc.execute"));
  assert.deepEqual(customHome.body.authorized_warehouses.map((w: { id: string }) => w.id), [warehouseAId]);

  // Also bumping users.auth_version immediately invalidates cookie session at auth gate (401 SIGN_IN_REQUIRED)
  await pool.query(`UPDATE users SET auth_version = auth_version + 1 WHERE id = $1`, [tempStaff.userId]);
  const authBumpHome = await tempStaff.client.fetch("/staff/mobile/home", undefined, "GET", 401);
  assert.equal(authBumpHome.body.error.code, "SIGN_IN_REQUIRED");
});

test("T76-5 (PAGE-H23 / Routes / Bilingual Errors): registers /wh/mobile-capture, preserves admin route boundary, and localizes 5 error codes", async () => {
  const resolved = resolvePortalRoute("/wh/mobile-capture");
  assert.deepEqual(resolved, { area: "warehouse", view: "warehouse-mobile" });
  assert.equal(canOpenStaffPage("/wh/mobile-capture", resolved!, ["receiver"]), true);
  assert.equal(canOpenStaffPage("/wh/mobile-capture", resolved!, ["finance"]), true);
  assert.equal(canOpenStaffPage("/wh/mobile-capture", resolved!, [], ["qc.execute"]), true);
  assert.equal(canOpenStaffPage("/wh/mobile-capture", resolved!, ["customer"]), false);

  // Protected admin tab separation invariant (must stay untouched by Wave 76 warehouse mobile addition)
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([href]) => href), ["/admin", "/admin/finance"]);
  assert.equal(staffTabs("admin", ["support"]).some(([href]) => href === "/wh/mobile-capture"), false);
  assert.equal(staffTabs("admin", ["template_admin"]).some(([href]) => href === "/admin/monitoring"), false);

  for (const code of [
    "MOBILE_MODE_HANDOFF_REQUIRED",
    "MOBILE_CAPABILITY_NOT_GRANTED",
    "MOBILE_WAREHOUSE_SCOPE_DENIED",
    "MOBILE_OFFLINE_DRAFT_CONFLICT",
    "MOBILE_SESSION_REVOKED",
  ] as const) {
    const en = localizeErrorCode(code, "en-US");
    const zh = localizeErrorCode(code, "zh-CN");
    assert(en && en !== code, `Missing en-US localization for ${code}`);
    assert(zh && zh !== code && zh !== en, `Missing distinct zh-CN localization for ${code}`);
  }
});
