import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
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
    const contentType = res.headers.get("content-type") ?? "";
    const data = contentType.includes("application/json") && text ? JSON.parse(text) : text;
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text})`);
    return { status: res.status, body: data, headers: res.headers };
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
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerAdmin: Awaited<ReturnType<typeof createStaff>>;
let whAdmin: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let inspectorB: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let stationId: string;
let iphoneDevId: string;
let androidDevId: string;
let unapprovedDevId: string;
let storInstId: string;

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

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳189三通道仓', 'Shenzhen Channels Lab', 'active', true, true, true, true)`,
    [whId, `WH50-${whId.slice(0, 4)}`],
  );
  stationId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, required_device_roles, status)
     VALUES ($1, $2, 'ST50-B', 'B_inspection_shoot', '无线多机位B工位', 'Wireless Station B', ARRAY['camera'], 'active')`,
    [stationId, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-189", true);
  reviewerAdmin = await createStaff(["reviewer"], "rev-189", true);
  whAdmin = await createStaff(["warehouse_admin"], "wha-189", true);
  inspectorA = await createStaff(["inspector"], "inspa-189", false);
  inspectorB = await createStaff(["inspector"], "inspb-189", false);
  custA = await createCustomer("cust-189");

  iphoneDevId = randomUUID();
  androidDevId = randomUUID();
  unapprovedDevId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, registered_by, approved_by, approved_at)
     VALUES
       ($1, $4, $7, $8, 'camera', 'warehouse_owned', $9, 'approved', 'online', $12, $13, now()),
       ($2, $5, $7, $8, 'camera', 'warehouse_owned', $10, 'approved', 'online', $12, $13, now()),
       ($3, $6, $7, $8, 'camera', 'warehouse_owned', $11, 'pending_approval', 'offline', $12, NULL, NULL)`,
    [
      iphoneDevId,
      androidDevId,
      unapprovedDevId,
      `CAM-IOS-${iphoneDevId.slice(0, 4)}`,
      `CAM-AND-${androidDevId.slice(0, 4)}`,
      `CAM-PEND-${unapprovedDevId.slice(0, 4)}`,
      whId,
      stationId,
      sha256("iphone-hw-50"),
      sha256("android-hw-50"),
      sha256("pending-hw-50"),
      inspectorA.userId,
      whAdmin.userId,
    ],
  );

  storInstId = (
    await pool.query<{ id: string }>(
      `INSERT INTO storage_instances (
         id, instance_key, display_name, provider_type, storage_role, visibility_scope, environment,
         lifecycle_state, allow_new_writes, allow_reads, endpoint_url, bucket, created_by, updated_by
       ) VALUES ($1, $2, 'Wave50 Lab Storage', 'generic_s3', 'test_sandbox', 'private_evidence', 'sandbox',
                 'active', true, true, 'https://s3.lab.invalid', 'lab-bucket', $3, $3)
       RETURNING id`,
      [randomUUID(), `lab-s3-w50-${whId.slice(0, 6).toLowerCase()}`, superAdmin.userId],
    )
  ).rows[0].id;
});

after(async () => {
  await pool.end();
});

test("T50-1 (CAP01 Persistent Pairing & Dual-Camera Reconnect): dual phones pair to same station, replay/lockout blocked & refresh reconnect works", async () => {
  // 1. Issue pairing challenge for iPhone Role A
  const chIos = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "A_overhead", max_attempts: 2 },
    "POST",
    201,
  );
  assert(chIos.body.qr_payload.token);
  assert.equal(chIos.body.manual_code.length, 8);
  const browserStatus = `/staff/capture/pairing-challenges/${chIos.body.challenge.id}`;
  const browserSession = `/staff/capture/browser-session?device_id=${iphoneDevId}`;
  assert.deepEqual((await inspectorA.client.fetch(browserStatus)).body, { status: "pending", device_code: null });
  await inspectorB.client.fetch(browserStatus, undefined, "GET", 404);
  assert.deepEqual((await inspectorA.client.fetch(browserSession)).body, { session_id: null });

  // Verify audit_events never logged plaintext token/manual_code
  const auditRow = (
    await pool.query<{ meta: any }>(
      `SELECT meta FROM audit_events WHERE entity_id = $1 AND action = 'capture_pairing_challenge_issued'`,
      [chIos.body.challenge.id],
    )
  ).rows[0];
  assert(!JSON.stringify(auditRow.meta).includes(chIos.body.qr_payload.token));
  assert(!JSON.stringify(auditRow.meta).includes(chIos.body.manual_code));

  // Unapproved pending device cannot claim challenge (409 DEVICE_NOT_APPROVED)
  const unapp = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: unapprovedDevId, manual_code: chIos.body.manual_code },
    "POST",
    409,
  );
  assert.equal(unapp.body.error.code, "DEVICE_NOT_APPROVED");

  // Claim & confirm iPhone Role A
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: iphoneDevId, challenge_token: chIos.body.qr_payload.token },
    "POST",
    200,
  );
  const claimed = await inspectorA.client.fetch(browserStatus);
  assert.equal(claimed.body.status, "claimed");
  assert.match(claimed.body.device_code, /^CAM-IOS-/);
  const pairIos = await inspectorA.client.fetch(
    `/staff/capture/pairing-challenges/${chIos.body.challenge.id}/confirm`,
    {},
    "POST",
    200,
  );
  assert.equal(pairIos.body.pairing.camera_role, "A_overhead");
  assert.equal(pairIos.body.session.session_status, "active");
  assert.deepEqual((await inspectorA.client.fetch(browserSession)).body, { session_id: pairIos.body.session.id });
  const scopedBrowserSession = `${browserSession}&challenge_id=${chIos.body.challenge.id}`;
  assert.deepEqual((await inspectorA.client.fetch(scopedBrowserSession)).body, { session_id: pairIos.body.session.id });
  assert.deepEqual((await inspectorA.client.fetch(`${browserSession}&challenge_id=${randomUUID()}`)).body, { session_id: null });
  assert.deepEqual((await inspectorB.client.fetch(browserSession)).body, { session_id: null });

  // Single-use replay blocked (409 PAIRING_CHALLENGE_REPLAYED)
  const replay = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: androidDevId, challenge_token: chIos.body.qr_payload.token },
    "POST",
    409,
  );
  assert.equal(replay.body.error.code, "PAIRING_CHALLENGE_REPLAYED");

  // Pair Android Role B concurrently to the exact same workstation
  const chAnd = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "B_detail_macro" },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: androidDevId, manual_code: chAnd.body.manual_code },
    "POST",
    200,
  );
  const pairAnd = await inspectorA.client.fetch(
    `/staff/capture/pairing-challenges/${chAnd.body.challenge.id}/confirm`,
    {},
    "POST",
    200,
  );
  assert.equal(pairAnd.body.pairing.camera_role, "B_detail_macro");

  // Persistent reconnect after page refresh reuses pairing without QR re-scan
  const reconn = await inspectorA.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: pairIos.body.pairing.id },
    "POST",
    200,
  );
  assert.equal(reconn.body.pairing.id, pairIos.body.pairing.id);
  assert.equal(reconn.body.session.session_status, "active");

  // Different operator cannot silently hijack leased camera (409 DEVICE_LEASE_CONFLICT)
  const hijack = await inspectorB.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: pairIos.body.pairing.id },
    "POST",
    409,
  );
  assert.equal(hijack.body.error.code, "DEVICE_LEASE_CONFLICT");

  // Supervisor takeover succeeds with explicit audit reason
  const takeover = await whAdmin.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: pairIos.body.pairing.id, supervisor_takeover: true, takeover_reason: "Shift handover to warehouse admin" },
    "POST",
    200,
  );
  assert.equal(takeover.body.session.operator_user_id, whAdmin.userId);
});

test("T50-2 (CAP07 Frozen Context, Command State Machine & Zero Stale Replay): countdown, context-switch guard, no silent cancel & expiry on reconnect", async () => {
  const ov = await whAdmin.client.fetch(`/staff/capture/channels/overview?warehouse_id=${whId}`);
  const iosSession = ov.body.sessions.find((s: any) => s.device_id === iphoneDevId && s.session_status === "active");
  assert(iosSession);

  // Issue a command under active lease with 5s timer parameter
  const cmdRes = await whAdmin.client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD50-MEAS-${randomUUID().slice(0, 8)}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: "stocktake",
      device_id: iphoneDevId,
      warehouse_id: whId,
      workstation_id: stationId,
      control_lease_id: iosSession.control_lease_id,
      capture_params: { countdown_sec: 5 },
      expires_in_seconds: 600,
    },
    "POST",
    201,
  );
  const cmdId = cmdRes.body.command.id;

  // Countdown in progress blocks silent context switch
  await whAdmin.client.fetch(
    `/staff/capture/commands/${cmdId}/events`,
    { session_id: iosSession.id, event_type: "countdown_started", countdown_remaining_ms: 3000 },
    "POST",
    201,
  );
  const guardBlocked = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/context-switch-guard`);
  assert.equal(guardBlocked.body.safe_to_switch_context, false);
  assert.equal(guardBlocked.body.blocking_commands.length >= 1, true);

  // Complete capture + local persist -> command moves to captured, context switch now allowed!
  await whAdmin.client.fetch(
    `/staff/capture/commands/${cmdId}/events`,
    { session_id: iosSession.id, event_type: "file_generated", still_capture_mode: "image_capture_api" },
    "POST",
    201,
  );
  await whAdmin.client.fetch(
    `/staff/capture/commands/${cmdId}/events`,
    { session_id: iosSession.id, event_type: "local_persisted", local_storage_backend: "indexeddb" },
    "POST",
    201,
  );
  const guardSafe = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/context-switch-guard`);
  assert.equal(guardSafe.body.safe_to_switch_context, true);

  // Attempting to cancel already-captured command fails closed (409 COMMAND_ALREADY_CAPTURED)
  const cancelCaptured = await whAdmin.client.fetch(
    `/staff/capture/commands/${cmdId}/events`,
    { session_id: iosSession.id, event_type: "cancelled" },
    "POST",
    409,
  );
  assert.equal(cancelCaptured.body.error.code, "COMMAND_ALREADY_CAPTURED");

  // An expired command is marked expired on reconnect and NEVER replayed in active_commands
  const expCmd = await whAdmin.client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD50-EXP-${randomUUID().slice(0, 8)}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: "stocktake",
      device_id: iphoneDevId,
      warehouse_id: whId,
      workstation_id: stationId,
      control_lease_id: iosSession.control_lease_id,
      expires_in_seconds: 60,
    },
    "POST",
    201,
  );
  await pool.query(`UPDATE capture_commands SET expires_at = now() - interval '5 minutes' WHERE id = $1`, [
    expCmd.body.command.id,
  ]);
  const reconn = await whAdmin.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: iosSession.pairing_id },
    "POST",
    200,
  );
  assert(reconn.body.expired_command_ids.includes(expCmd.body.command.id));
  assert(!reconn.body.active_commands.some((c: any) => c.id === expCmd.body.command.id));
});

test("T50-3 (CAP05 & CAP08 WebRTC Preview Signaling & Ephemeral TURN): unconfigured LAN warning, AES-GCM TURN config, HMAC-SHA1 creds & SSE stream", async () => {
  const ov = await whAdmin.client.fetch(`/staff/capture/channels/overview?warehouse_id=${whId}`);
  const iosSession = ov.body.sessions.find((s: any) => s.device_id === iphoneDevId && s.session_status === "active");

  // 1. Before TURN config, returns LAN-only warning truthfully
  const noTurn = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/rtc-credentials`, {}, "POST", 200);
  assert.equal(noTurn.body.relay_configured, false);
  assert.equal(noTurn.body.warning, "TURN_RELAY_NOT_CONFIGURED_LAN_ONLY");

  // 2. Save TURN config -> shared_secret is encrypted at rest and never exposed in GET
  const secretValue = "super-strong-turn-hmac-secret-2026";
  await whAdmin.client.fetch(
    "/staff/admin/capture/turn-config",
    {
      warehouse_id: whId,
      turn_urls: ["turns:turn-sz.qcw.invalid:5349"],
      stun_urls: ["stun:stun-sz.qcw.invalid:3478"],
      realm: "turn-sz.qcw.invalid",
      shared_secret: secretValue,
      credential_ttl_seconds: 120,
      enabled: true,
    },
    "PUT",
    200,
  );
  const summary = await whAdmin.client.fetch(`/staff/admin/capture/turn-config?warehouse_id=${whId}`);
  assert(!JSON.stringify(summary.body).includes(secretValue), "Plaintext TURN secret must never leave DB in GET summary");

  // 3. Issue ephemeral RFC-5766 HMAC-SHA1 TURN credentials
  const creds = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/rtc-credentials`, {}, "POST", 200);
  assert.equal(creds.body.relay_configured, true);
  assert.equal(creds.body.ttl_seconds, 120);
  const turnServer = creds.body.ice_servers.find((s: any) => String(s.urls).includes("turns:"));
  assert(turnServer && turnServer.username.endsWith(`:${iosSession.id}`));
  const expectedCred = createHmac("sha1", secretValue).update(turnServer.username).digest("base64");
  assert.equal(turnServer.credential, expectedCred);

  // 4. Exchange offer/answer WebRTC signals and poll SSE stream cleanly
  await whAdmin.client.fetch(
    `/staff/capture/sessions/${iosSession.id}/rtc-signals`,
    { sender_side: "mobile_camera", signal_type: "offer", payload: { sdp: "v=0...", type: "offer" } },
    "POST",
    201,
  );
  const sseRes = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/events?format=sse&after_seq=0`);
  assert(sseRes.headers.get("content-type")?.includes("text/event-stream"));
  assert(String(sseRes.body).includes("event: capture_channel_snapshot"));
  const signalsPath = `/staff/capture/sessions/${iosSession.id}/rtc-signals?sender=mobile_camera`;
  const { body: received } = await whAdmin.client.fetch(signalsPath);
  assert.equal(received.signals.at(-1).signal_type, "offer");
  assert.deepEqual((await whAdmin.client.fetch(`${signalsPath}&after=${received.signals.at(-1).seq}`)).body.signals, []);
  await inspectorB.client.fetch(signalsPath, undefined, "GET", 409);
});

test("T50-4 (CAP09 Local Persistence Queue, Resumable Upload & Controlled Cleanup Gate): blocks localStorage/canvas/low-storage, partial retry & verified-only cleanup", async () => {
  const ov = await whAdmin.client.fetch(`/staff/capture/channels/overview?warehouse_id=${whId}`);
  const andSession = ov.body.sessions.find((s: any) => s.device_id === androidDevId && s.session_status === "active");
  assert(andSession);

  const fileSha = sha256("wave50-android-4k-original-jpeg");
  // Reject localStorage and canvas_preview (422)
  const lsErr = await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-LS-${randomUUID().slice(0, 6)}`,
      session_id: andSession.id,
      local_storage_backend: "localstorage",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 4096,
      expected_sha256: fileSha,
    },
    "POST",
    422,
  );
  assert.equal(lsErr.body.error.code, "CAPTURE_LOCALSTORAGE_FORBIDDEN");

  const canvasErr = await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-CV-${randomUUID().slice(0, 6)}`,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "canvas_preview",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 4096,
      expected_sha256: fileSha,
    },
    "POST",
    422,
  );
  assert.equal(canvasErr.body.error.code, "CAPTURE_CANVAS_FALLBACK_FORBIDDEN");

  // Critical low storage blocks new capture cleanly (422 DEVICE_STORAGE_LOW)
  const lowErr = await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-LOW-${randomUUID().slice(0, 6)}`,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 4096,
      expected_sha256: fileSha,
      storage_free_bytes: 1024 * 1024, // 1 MiB < 50 MiB safe floor
    },
    "POST",
    422,
  );
  assert.equal(lowErr.body.error.code, "DEVICE_STORAGE_LOW");

  // Register valid OPFS capture item -> idempotent retry returns replayed=true without duplicate
  const capKey = `CAP50-OK-${randomUUID().slice(0, 8)}`;
  const reg = await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: capKey,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 8192,
      expected_sha256: fileSha,
      pixel_width: 4000,
      pixel_height: 3000,
      chunk_count: 4,
      storage_free_bytes: 2 * 1024 * 1024 * 1024,
    },
    "POST",
    201,
  );
  const qId = reg.body.item.id;
  const regReplay = await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: capKey,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 8192,
      expected_sha256: fileSha,
      chunk_count: 4,
    },
    "POST",
    200,
  );
  assert.equal(regReplay.body.replayed, true);

  // Track failed upload chunk -> cleanup MUST be blocked (409 CLEANUP_NOT_VERIFIED)
  await inspectorA.client.fetch(
    `/staff/capture/local-queue/${qId}/progress`,
    { uploaded_chunks: 2, bytes_uploaded: 4096, queue_state: "upload_failed", last_error_code: "NETWORK_RESET" },
    "PATCH",
    200,
  );
  const blockedClean = await inspectorA.client.fetch(`/staff/capture/local-queue/${qId}/authorize-cleanup`, {}, "POST", 409);
  assert.equal(blockedClean.body.error.code, "CLEANUP_NOT_VERIFIED");

  // Complete verified server storage + media_evidence_records -> verify & authorize cleanup cleanly
  const objId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, storage_instance_id, bucket, object_key, purpose, visibility, declared_mime, size_bytes, expected_sha256, verified_sha256, status, created_by)
     VALUES ($1, 'generic_s3', $2, 'lab-bucket', $3, 'device_test', 'private', 'image/jpeg', 8192, $4, $4, 'ready', $5)`,
    [objId, storInstId, `device_test/${objId}.jpg`, fileSha, inspectorA.userId],
  );
  const evId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind, warehouse_id, workstation_id, device_id, uploader_user_id, actual_captured_at, time_source, original_sha256, original_size_bytes, original_mime, pixel_width, pixel_height, processing_state, original_ready, is_business_evidence)
     VALUES ($1, $2, $3, 'device_test', 'device_test', 'device_test', 'photo', $4, $5, $6, $7, now(), 'device_monotonic_calibrated', $8, 8192, 'image/jpeg', 4000, 3000, 'ready', true, false)`,
    [evId, capKey, objId, whId, stationId, androidDevId, inspectorA.userId, fileSha],
  );

  const verified = await inspectorA.client.fetch(
    `/staff/capture/local-queue/${qId}/verify-evidence`,
    { evidence_id: evId },
    "POST",
    200,
  );
  assert.equal(verified.body.queue_state, "ready_verified");

  const cleanupAuth = await inspectorA.client.fetch(`/staff/capture/local-queue/${qId}/authorize-cleanup`, {}, "POST", 200);
  assert.equal(cleanupAuth.body.queue_state, "cleanup_eligible");
  const cleaned = await inspectorA.client.fetch(`/staff/capture/local-queue/${qId}/mark-cleaned`, {}, "POST", 200);
  assert.equal(cleaned.body.queue_state, "cleaned_on_device");
});

test("T50-5 (CAP10 Emergency Revocation & Preservation of Captured Evidence): revokeDevice kills active pairing/session/commands while keeping local queue intact", async () => {
  const ovBefore = await whAdmin.client.fetch(`/staff/capture/channels/overview?warehouse_id=${whId}`);
  const iosSession = ovBefore.body.sessions.find((s: any) => s.device_id === iphoneDevId && s.session_status === "active");
  assert(iosSession);

  // Enqueue a persisted local original AND an unexecuted issued command on the iPhone before revoking it
  const iosSha = sha256("iphone-lost-but-persisted");
  await whAdmin.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-KEEP-${randomUUID().slice(0, 6)}`,
      session_id: iosSession.id,
      local_storage_backend: "indexeddb",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 2048,
      expected_sha256: iosSha,
    },
    "POST",
    201,
  );
  const pendingCmd = await whAdmin.client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD50-TOKILL-${randomUUID().slice(0, 8)}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: "stocktake",
      device_id: iphoneDevId,
      warehouse_id: whId,
      workstation_id: stationId,
      control_lease_id: iosSession.control_lease_id,
    },
    "POST",
    201,
  );

  // Revoke lost iPhone via standard TASK-183 endpoint -> Wave 50 hook triggers atomically
  await whAdmin.client.fetch(
    `/staff/devices/${iphoneDevId}/revoke`,
    { reason: "Phone lost in packing zone" },
    "POST",
    200,
  );

  // Stale session telemetry, RTC credentials, and reconnect fail closed (403 DEVICE_REVOKED_OR_STALE_GENERATION)
  const staleCreds = await whAdmin.client.fetch(`/staff/capture/sessions/${iosSession.id}/rtc-credentials`, {}, "POST", 403);
  assert.equal(staleCreds.body.error.code, "DEVICE_REVOKED_OR_STALE_GENERATION");
  const staleReconn = await whAdmin.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: iosSession.pairing_id },
    "POST",
    403,
  );
  assert.equal(staleReconn.body.error.code, "DEVICE_REVOKED_OR_STALE_GENERATION");

  // Unexecuted command was cancelled, while already-persisted local original queue item remains safe for recovery!
  const cmdRow = (await pool.query<{ command_status: string }>(`SELECT command_status FROM capture_commands WHERE id = $1`, [pendingCmd.body.command.id])).rows[0];
  assert.equal(cmdRow.command_status, "cancelled");
  const qRows = (await pool.query(`SELECT id FROM capture_local_upload_queue_items WHERE device_id = $1`, [iphoneDevId])).rows;
  assert.equal(qRows.length >= 1, true);
  const h24="/staff/dispatch/shift-handover?warehouse_id="+whId;
  const readback=(await whAdmin.client.fetch(h24)).body;
  const lost=readback.uploads.rows.find((q:{capture_key:string})=>q.capture_key.startsWith("CAP50-KEEP-"));
  assert.equal(lost.approval_status,"revoked");
  assert.equal(lost.matched_command,false);
  assert.equal(lost.evidence_id,null);
  const recoverPath="/staff/dispatch/shift-handover/uploads/"+lost.id+"/recover";
  const request={sha256:iosSha,size_bytes:2048,reason:"Isolated W50 verification"};
  await inspectorA.client.fetch(recoverPath,request,"POST",403);
  const refused=await whAdmin.client.fetch(recoverPath,request,"POST",409);
  assert.equal(refused.body.error.code,"RECOVERY_CONTEXT_MISMATCH");
  assert.equal((await whAdmin.client.fetch(h24)).body.uploads.rows.find((q:{id:string})=>q.id===lost.id).queue_state,lost.queue_state);
});

test("T50-6 (Native Capture Release Governance, RBAC, i18n & Immutability): unsigned/privacy rejections, MFA+SoD rollback & SQLSTATE 55000", async () => {
  // 1. Privacy over-reach rejected (422 NATIVE_PRIVACY_SCOPE_VIOLATION)
  const privErr = await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "ios_avfoundation",
      version_semver: "0.1.0",
      build_number: 1,
      min_os_version: "iOS 17.0",
      bundle_sha256: sha256("ios-ipa-1"),
      signature_fingerprint: "SHA256:APPLE-ENT-CERT-123456",
      signing_cert_subject: "CN=QC Warehouse Capture Enterprise",
      distribution_channel: "mdm_enterprise",
      privacy_permissions: { camera_only: true, microphone_opt_in: true, no_full_photo_library: false, no_location_contacts: true },
      release_notes: "Bad permission scope",
    },
    "POST",
    422,
  );
  assert.equal(privErr.body.error.code, "NATIVE_PRIVACY_SCOPE_VIOLATION");

  // 2. Unsigned draft release cannot be activated (422 NATIVE_RELEASE_UNSIGNED)
  const unsigned = await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "ios_avfoundation",
      version_semver: "0.1.0-unsigned",
      build_number: 1,
      min_os_version: "iOS 17.0",
      bundle_sha256: sha256("ios-unsigned"),
      distribution_channel: "mdm_enterprise",
      release_notes: "Unsigned dev build",
    },
    "POST",
    201,
  );
  const actUnsig = await reviewerAdmin.client.fetch(
    `/staff/admin/capture/native-releases/${unsigned.body.id}/activate`,
    {},
    "POST",
    422,
  );
  assert.equal(actUnsig.body.error.code, "NATIVE_RELEASE_UNSIGNED");

  // 3. Create 2 signed builds -> activate v1 (SoD+MFA) -> upgrade v2 -> rollback to v1
  const rel1 = await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "ios_avfoundation",
      version_semver: "1.0.0",
      build_number: 10,
      min_os_version: "iOS 17.0",
      bundle_sha256: sha256("ios-v1"),
      signature_fingerprint: "SHA256:APPLE-ENT-CERT-V1-AAAA1111",
      signing_cert_subject: "CN=QC Warehouse Capture Enterprise",
      distribution_channel: "mdm_enterprise",
      release_notes: "Initial signed AVFoundation Capture build",
    },
    "POST",
    201,
  );
  const rel2 = await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "ios_avfoundation",
      version_semver: "1.1.0",
      build_number: 11,
      min_os_version: "iOS 17.0",
      bundle_sha256: sha256("ios-v2"),
      signature_fingerprint: "SHA256:APPLE-ENT-CERT-V2-BBBB2222",
      signing_cert_subject: "CN=QC Warehouse Capture Enterprise",
      distribution_channel: "mdm_enterprise",
      release_notes: "Upgrade AVFoundation Capture build",
    },
    "POST",
    201,
  );
  await reviewerAdmin.client.fetch(`/staff/admin/capture/native-releases/${rel1.body.id}/activate`, {}, "POST", 200);
  await reviewerAdmin.client.fetch(`/staff/admin/capture/native-releases/${rel2.body.id}/activate`, {}, "POST", 200);
  const rb = await reviewerAdmin.client.fetch(
    `/staff/admin/capture/native-releases/${rel2.body.id}/rollback`,
    { target_release_id: rel1.body.id, reason: "iOS 18.2 focus regression rollback" },
    "POST",
    200,
  );
  assert.equal(rb.body.active_release.id, rel1.body.id);

  // 4. capture_command_events enforces SQLSTATE 55000 immutability
  const evRow = (await pool.query<{ id: string }>(`SELECT id FROM capture_command_events LIMIT 1`)).rows[0];
  assert(evRow);
  await assert.rejects(
    pool.query(`DELETE FROM capture_command_events WHERE id = $1`, [evRow.id]),
    (e: any) => e.code === "55000",
  );

  // 5. Customers blocked from channel APIs; bilingual localization complete for all 10 Wave 50 codes; adminTabs intact
  await custA.client.fetch("/staff/capture/channels/overview", undefined, "GET", 403);
  await inspectorA.client.fetch(
    `/staff/admin/capture/native-releases/${rel1.body.id}/activate`,
    {},
    "POST",
    403,
  );
  for (const code of [
    "PAIRING_CHALLENGE_EXPIRED",
    "PAIRING_CHALLENGE_REPLAYED",
    "PAIRING_CHALLENGE_LOCKED",
    "DEVICE_REVOKED_OR_STALE_GENERATION",
    "DEVICE_LEASE_CONFLICT",
    "COMMAND_ALREADY_CAPTURED",
    "DEVICE_STORAGE_LOW",
    "CLEANUP_NOT_VERIFIED",
    "NATIVE_RELEASE_UNSIGNED",
    "NATIVE_PRIVACY_SCOPE_VIOLATION",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_50", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_50", "zh-CN"), `Missing zh-CN for ${code}`);
  }
  assert.equal(staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/operations"), false);
  assert.equal(staffTabs("admin", ["warehouse_admin"]).some(([p]) => p === "/admin/media"), true);
});

test("T50-7 (Round-1 Audit Hardening): pairing lockout across rollbacks, lease hijack blocks, warehouse_scope, expired lease reconnect, monotonic events & queue conflict guards", async () => {
  const ov = await whAdmin.client.fetch(`/staff/capture/channels/overview?warehouse_id=${whId}`);
  const andSession = ov.body.sessions.find((s: any) => s.device_id === androidDevId && s.session_status === "active");
  assert(andSession);

  // 1. P0-1: Challenge attempt lockout persists across 404/422 transaction rollbacks
  const devExtraId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash, approval_status, online_status, registered_by, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, 'approved', 'online', $6, $7, now())`,
    [devExtraId, `CAM-EXT-${devExtraId.slice(0, 4)}`, whId, stationId, sha256("extra-hw-50"), inspectorA.userId, whAdmin.userId],
  );
  const lockCh = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "C_mobile_handheld", max_attempts: 2 },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devExtraId, challenge_id: lockCh.body.challenge.id, manual_code: "BADCODE1" },
    "POST",
    404,
  );
  const lock2 = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devExtraId, challenge_id: lockCh.body.challenge.id, manual_code: "BADCODE2" },
    "POST",
    429,
  );
  assert.equal(lock2.body.error.code, "PAIRING_CHALLENGE_LOCKED");
  // Even submitting the real token after lock fails closed with 429
  const lockAfter = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devExtraId, challenge_id: lockCh.body.challenge.id, challenge_token: lockCh.body.qr_payload.token },
    "POST",
    429,
  );
  assert.equal(lockAfter.body.error.code, "PAIRING_CHALLENGE_LOCKED");

  // 2. P0-2: Another operator (inspectorB) cannot hijack inspectorA's active leased session on Channel 1/2/3 or unpair
  const hijackCreds = await inspectorB.client.fetch(`/staff/capture/sessions/${andSession.id}/rtc-credentials`, {}, "POST", 409);
  assert.equal(hijackCreds.body.error.code, "DEVICE_LEASE_CONFLICT");
  await inspectorB.client.fetch(
    `/staff/capture/sessions/${andSession.id}/rtc-signals`,
    { sender_side: "pc_controller", signal_type: "bye", payload: {} },
    "POST",
    409,
  );
  await inspectorB.client.fetch(
    `/staff/capture/sessions/${andSession.id}/telemetry`,
    { control_channel_state: "degraded" },
    "POST",
    409,
  );
  await inspectorB.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-HIJ-${randomUUID().slice(0, 6)}`,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 1024,
      expected_sha256: sha256("hijack-attempt"),
    },
    "POST",
    409,
  );
  await inspectorB.client.fetch(
    `/staff/capture/pairings/${andSession.pairing_id}/unpair`,
    { reason: "Unauthorized hijack unpair" },
    "POST",
    409,
  );

  // 3. P1-3: Warehouse-scoped staff in Warehouse B is denied access to Warehouse A and global '*' TURN config
  const whOtherId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '东莞189对比仓', 'Dongguan Channels Lab B', 'active', true, true, true, true)`,
    [whOtherId, `WH50B-${whOtherId.slice(0, 4)}`],
  );
  const whAdminB = await createStaff(["warehouse_admin"], "whab-189", true);
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', ARRAY[$4]::text[])`,
    [whAdminB.userId, `EMP-${whAdminB.userId.slice(0, 6)}`, `whab-${whAdminB.userId.slice(0, 6)}@qcw.test`, whOtherId],
  );
  const scopePair = await whAdminB.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "A_overhead" },
    "POST",
    403,
  );
  assert.equal(scopePair.body.error.code, "WAREHOUSE_SCOPE_DENIED");
  const scopeGlobalTurn = await whAdminB.client.fetch(
    "/staff/admin/capture/turn-config",
    {
      warehouse_id: "*",
      turn_urls: ["turns:evil.invalid:5349"],
      realm: "evil.invalid",
      shared_secret: "evil-secret-123456",
      enabled: true,
    },
    "PUT",
    403,
  );
  assert.equal(scopeGlobalTurn.body.error.code, "WAREHOUSE_SCOPE_DENIED");
  const scopedOverview = await whAdminB.client.fetch("/staff/capture/channels/overview");
  assert.equal(scopedOverview.body.sessions.some((s: any) => s.warehouse_id === whId), false);

  // 4. P1-4: Reconnecting a session whose lease expired syncs a new control_lease_id so operations recover
  const oldLeaseId = andSession.control_lease_id;
  await pool.query(`UPDATE device_control_leases SET expires_at = now() - interval '2 minutes' WHERE id = $1`, [oldLeaseId]);
  await inspectorA.client.fetch(`/staff/capture/sessions/${andSession.id}/rtc-credentials`, {}, "POST", 403);
  const reconnFixed = await inspectorA.client.fetch(
    "/staff/capture/sessions/reconnect",
    { pairing_id: andSession.pairing_id },
    "POST",
    200,
  );
  assert.notEqual(reconnFixed.body.session.control_lease_id, oldLeaseId);
  await inspectorA.client.fetch(`/staff/capture/sessions/${andSession.id}/rtc-credentials`, {}, "POST", 200);
  const activeLeaseId = reconnFixed.body.session.control_lease_id;

  // 5. P1-5: Monotonic command transitions & persisted cancelled command_status + case-insensitive canvas guard
  const cmdCancelTest = await inspectorA.client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD50-CAN-${randomUUID().slice(0, 8)}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: "stocktake",
      device_id: androidDevId,
      warehouse_id: whId,
      workstation_id: stationId,
      control_lease_id: activeLeaseId,
    },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    `/staff/capture/commands/${cmdCancelTest.body.command.id}/events`,
    { session_id: andSession.id, event_type: "countdown_started", countdown_remaining_ms: 4000 },
    "POST",
    201,
  );
  const cancelRes = await inspectorA.client.fetch(
    `/staff/capture/commands/${cmdCancelTest.body.command.id}/events`,
    { session_id: andSession.id, event_type: "cancelled", cancel_reason: "Operator aborted countdown" },
    "POST",
    201,
  );
  assert.equal(cancelRes.body.command_status, "cancelled");
  const cmdCancelledRow = (
    await pool.query<{ command_status: string }>(`SELECT command_status FROM capture_commands WHERE id = $1`, [
      cmdCancelTest.body.command.id,
    ])
  ).rows[0];
  assert.equal(cmdCancelledRow.command_status, "cancelled");

  // Backward transition after captured/ready returns 409; uppercase CANVAS_FALLBACK returns 422
  const cmdMono = await inspectorA.client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD50-MONO-${randomUUID().slice(0, 8)}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: "stocktake",
      device_id: androidDevId,
      warehouse_id: whId,
      workstation_id: stationId,
      control_lease_id: activeLeaseId,
    },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    `/staff/capture/commands/${cmdMono.body.command.id}/events`,
    { session_id: andSession.id, event_type: "delivered", still_capture_mode: "CANVAS_PREVIEW" },
    "POST",
    422,
  );
  await inspectorA.client.fetch(
    `/staff/capture/commands/${cmdMono.body.command.id}/events`,
    { session_id: andSession.id, event_type: "local_persisted", still_capture_mode: "image_capture_api", local_storage_backend: "opfs" },
    "POST",
    201,
  );
  const regressRes = await inspectorA.client.fetch(
    `/staff/capture/commands/${cmdMono.body.command.id}/events`,
    { session_id: andSession.id, event_type: "delivered" },
    "POST",
    409,
  );
  assert.equal(regressRes.body.error.code, "RECORD_CONFLICT");

  // 6. P1-6: Low storage telemetry persists across rollback; capture_key payload conflict -> 409; cleaned_on_device revert -> 409
  await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `CAP50-SL-${randomUUID().slice(0, 6)}`,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 1024,
      expected_sha256: sha256("low-storage-test"),
      storage_free_bytes: 1000,
    },
    "POST",
    422,
  );
  const sessLowRow = (
    await pool.query<{ upload_channel_state: string }>(`SELECT upload_channel_state FROM capture_control_sessions WHERE id = $1`, [
      andSession.id,
    ])
  ).rows[0];
  assert.equal(sessLowRow.upload_channel_state, "storage_low");

  const existingItem = ov.body.local_upload_queue.find((q: any) => q.queue_state === "cleaned_on_device");
  assert(existingItem);
  await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: existingItem.capture_key,
      session_id: andSession.id,
      local_storage_backend: "opfs",
      capture_source_kind: "sensor_still_image_capture",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 9999, // mismatching size/digest!
      expected_sha256: sha256("mismatched-payload"),
    },
    "POST",
    409,
  );
  await inspectorA.client.fetch(`/staff/capture/local-queue/${existingItem.id}/authorize-cleanup`, {}, "POST", 409);

  // 7. P2-7 & P2-8: Missing package_object_id -> 404; revoked native release activate -> 409; expired lease ignored on confirm -> 200
  await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "android_camerax",
      version_semver: "1.0.0",
      build_number: 1,
      min_os_version: "Android 13",
      bundle_sha256: sha256("and-v1"),
      package_object_id: randomUUID(),
      distribution_channel: "signed_apk_internal",
      release_notes: "Missing object 404 test",
    },
    "POST",
    404,
  );
  const revRel = await whAdmin.client.fetch(
    "/staff/admin/capture/native-releases",
    {
      platform: "android_camerax",
      version_semver: "1.0.1",
      build_number: 2,
      min_os_version: "Android 13",
      bundle_sha256: sha256("and-rev"),
      signature_fingerprint: "SHA256:AND-ENT-CERT-REV-9999",
      signing_cert_subject: "CN=QC Android Capture",
      distribution_channel: "signed_apk_internal",
      release_notes: "Revoked release guard test",
    },
    "POST",
    201,
  );
  await pool.query(`UPDATE capture_native_releases SET release_status = 'revoked' WHERE id = $1`, [revRel.body.id]);
  await reviewerAdmin.client.fetch(`/staff/admin/capture/native-releases/${revRel.body.id}/activate`, {}, "POST", 409);

  // Expired lease held by inspectorB on devExtraId must not block confirmCapturePairingChallenge by inspectorA
  await pool.query(
    `INSERT INTO device_control_leases (device_id, workstation_id, holder_user_id, auth_generation, lease_token_hash, status, expires_at)
     VALUES ($1, $2, $3, 1, $4, 'active', now() - interval '10 minutes')`,
    [devExtraId, stationId, inspectorB.userId, sha256("expired-lease-extra")],
  );
  const okCh = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "C_mobile_handheld" },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devExtraId, manual_code: okCh.body.manual_code },
    "POST",
    200,
  );
  const okConfirm = await inspectorA.client.fetch(`/staff/capture/pairing-challenges/${okCh.body.challenge.id}/confirm`, {}, "POST", 200);
  assert.equal(okConfirm.body.session.session_status, "active");
});
