import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PDFDocument } from "pdf-lib";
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
const { decodeLabelImage, decodeQrMatrix, encodeQrMatrix, renderLabelPng } = await import("../packages/core/labels");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { signBridgeDispatchTicket, sha256Hex } = await import("../packages/core/print-bridge-protocol");
const { createLocalPrintBridgeServer } = await import("../scripts/local-print-bridge.mjs");

function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async loginStaff(email: string) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = now() WHERE token_hash = $1`, [sha256(cookie)]);
    }
  }
  async fetch(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${path}`, {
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
    const res = await handle(req, path.split("?")[0]);
    for (const setCookie of res.headers.getSetCookie?.() ?? []) {
      const [kv] = setCookie.split(";");
      const eq = kv.indexOf("=");
      const k = kv.slice(0, eq);
      const v = kv.slice(eq + 1);
      if (v) this.jar.set(k, v);
      else this.jar.delete(k);
    }
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    assert.equal(res.status, expected, `${method} ${path} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: parsed };
  }
  async fetchBinary(path: string, expected = 200) {
    const req = new Request(`${appOrigin}/api/v1${path}`, {
      method: "GET",
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    const res = await handle(req, path.split("?")[0]);
    assert.equal(res.status, expected, `GET ${path} expected ${expected} got ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

let adminClient: Client;
let whAdminAClient: Client;
let receiverAClient: Client;
let inspectorClient: Client;
let supportClient: Client;
let adminUserId: string;
let whAId: string;
let whBId: string;
let locAId: string;
let locBId: string;
let printerAId: string;
let printerBId: string;
let scannerAId: string;
let stationAId: string;
let customerOrgId: string;
let customerUserId: string;

async function createStaffWithRole(roleName: string, emailPrefix: string, allowedWhIds: string[] = []) {
  const userId = randomUUID();
  const email = `${emailPrefix}-${randomUUID().slice(0, 6)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, emailPrefix]);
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
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, roleName]);
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
    [userId, `EMP-${userId.slice(0, 8).toUpperCase()}`, email, allowedWhIds],
  );
  const client = new Client();
  await client.loginStaff(email);
  return { userId, email, client };
}

before(async () => {
  const actual = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])", [
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "finance@qcw.test"],
  ]);

  adminClient = new Client();
  await adminClient.loginStaff("admin@qcw.test");
  adminUserId = (await pool.query<{ user_id: string }>(`SELECT user_id FROM user_emails WHERE normalized_email = 'admin@qcw.test'`)).rows[0]!.user_id;

  // Create two warehouses A and B + storage bins + workstations + approved printers/scanner
  whAId = randomUUID();
  whBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, 'WH-W41-A', '深圳打印仓A', 'Shenzhen Print WH-A', 'active', true, true, true, true, $3),
            ($2, 'WH-W41-B', '杭州隔离仓B', 'Hangzhou WH-B', 'active', true, true, true, true, $3)`,
    [whAId, whBId, adminUserId],
  );

  locAId = randomUUID();
  locBId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, 'W41A-01-01-01', 'post_inspection', 500, true, $2),
            ($3, 'W41B-01-01-01', 'post_inspection', 500, true, $4)`,
    [locAId, whAId, locBId, whBId],
  );

  stationAId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, created_by)
     VALUES ($1, $2, 'STA-W41-A01', 'A_receiving', 'A仓收货贴标台01', 'WH-A Receiving Bench 01', $3)`,
    [stationAId, whAId, adminUserId],
  );

  printerAId = randomUUID();
  printerBId = randomUUID();
  scannerAId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices
       (id, device_code, warehouse_id, workstation_id, device_role, ownership_type, manufacturer, model, hardware_fingerprint_hash, approval_status, online_status, approved_by, approved_at, created_at)
     VALUES
       ($1, 'PRN-W41-A01', $4, $7, 'printer', 'warehouse_owned', 'Zebra', 'ZD421', $8, 'approved', 'online', $11, now(), now()),
       ($2, 'PRN-W41-B01', $5, NULL, 'printer', 'warehouse_owned', 'TSC', 'TE244', $9, 'approved', 'offline', $11, now(), now()),
       ($3, 'SCN-W41-A01', $6, $7, 'scanner', 'warehouse_owned', 'Honeywell', '1950g', $10, 'approved', 'online', $11, now(), now())`,
    [printerAId, printerBId, scannerAId, whAId, whBId, whAId, stationAId, sha256(printerAId), sha256(printerBId), sha256(scannerAId), adminUserId],
  );

  whAdminAClient = (await createStaffWithRole("warehouse_admin", "w41-whadmin-a", [whAId])).client;
  receiverAClient = (await createStaffWithRole("receiver", "w41-recv-a", [whAId])).client;
  inspectorClient = (await createStaffWithRole("inspector", "w41-insp", [whAId])).client;
  supportClient = (await createStaffWithRole("support", "w41-supp")).client;

  customerUserId = randomUUID();
  customerOrgId = randomUUID();
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W41 Customer', 'en', 'active')`, [customerUserId]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, 'W41 Org', 'personal')`, [customerOrgId]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [customerUserId, customerOrgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, 'QCW-W41T')`, [
    customerUserId,
    customerOrgId,
  ]);
});

after(async () => {
  await pool.end();
});

test("T41-1: 7 seeded label templates, layout/privacy/waybill guards, immutable publish, clone/archive & TEST-* production isolation", async () => {
  const listed = await whAdminAClient.fetch("/staff/admin/label-templates");
  const types = new Set((listed.body.items as Array<{ label_type: string }>).map((r) => r.label_type));
  assert.equal(types.size, 7, "All 7 internal label categories must be pre-seeded");

  const validBlocks = [
    { id: "hdr", type: "text", field: "title", x: 2, y: 2, w: 50, h: 7, font_size: 9, bold: true },
    { id: "qr", type: "qr", field: "qr_payload", x: 56, y: 2, w: 20, h: 20 },
    { id: "bc", type: "barcode_128", field: "entity_code", x: 2, y: 25, w: 74, h: 16 },
  ];

  // 1) Privacy field rejected -> 422 LABEL_TEMPLATE_VALIDATION_FAILED
  const privacyErr = await whAdminAClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-PRIV-BAD",
      label_type: "item",
      name_zh: "隐私字段测试",
      name_en: "Privacy Bad",
      layout_blocks: [...validBlocks, { id: "p", type: "text", field: "customer_phone", x: 2, y: 12, w: 40, h: 5 }],
    },
    "POST",
    422,
  );
  assert.equal(privacyErr.body.error.code, "LABEL_TEMPLATE_VALIDATION_FAILED");

  // 2) Carrier waybill forgery element rejected -> 422 CARRIER_WAYBILL_FORBIDDEN
  const waybillErr = await whAdminAClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-WB-BAD",
      label_type: "outbound_carton",
      name_zh: "伪造面单测试",
      name_en: "Waybill Bad",
      layout_blocks: [...validBlocks, { id: "wb", type: "text", field: "cainiao_waybill_barcode", x: 2, y: 12, w: 40, h: 5 }],
    },
    "POST",
    422,
  );
  assert.equal(waybillErr.body.error.code, "CARRIER_WAYBILL_FORBIDDEN");

  // 3) Overlapping barcode block & out-of-bounds rejected -> 422
  await whAdminAClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-OVLP-BAD",
      label_type: "item",
      name_zh: "重叠测试",
      name_en: "Overlap Bad",
      layout_blocks: [...validBlocks, { id: "ov", type: "text", field: "order_public_no", x: 10, y: 26, w: 30, h: 6 }],
    },
    "POST",
    422,
  );

  // 4) Valid custom draft -> edit -> publish -> immutable guard -> clone -> archive
  const created = await whAdminAClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-W41-ITEM-V1",
      label_type: "item",
      name_zh: "W41 定制实物标签",
      name_en: "W41 Custom Item Label",
      warehouse_id: whAId,
      layout_blocks: validBlocks,
    },
    "POST",
    201,
  );
  const tplId = created.body.template.id as string;
  const draftVerId = created.body.versions[0].id as string;

  await whAdminAClient.fetch(`/staff/admin/label-templates/versions/${draftVerId}`, { dpi: 300 }, "PATCH", 200);
  const pub = await whAdminAClient.fetch(`/staff/admin/label-templates/versions/${draftVerId}/publish`, {}, "POST", 200);
  assert.equal(pub.body.status, "published");

  // Editing published version rejected with 409 LABEL_TEMPLATE_IMMUTABLE + DB 55000 trigger proof
  const immutRes = await whAdminAClient.fetch(`/staff/admin/label-templates/versions/${draftVerId}`, { dpi: 203 }, "PATCH", 409);
  assert.equal(immutRes.body.error.code, "LABEL_TEMPLATE_IMMUTABLE");
  await assert.rejects(
    pool.query(`UPDATE label_template_versions SET width_mm = 90 WHERE id = $1`, [draftVerId]),
    /immutable/i,
  );

  // Create v2 draft -> production print CANNOT use draft or archived version_id -> 404; after publishing v2, archived v1 is also rejected
  const t41PkgId = randomUUID();
  const t41ItemId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, location_id, received_by, received_at, state, received_quantity)
     VALUES ($1, $2, $3, $4, $5, now(), 'unpacked', 1)`,
    [t41PkgId, `P-T41D-${randomUUID().slice(0, 6).toUpperCase()}`, customerOrgId, locAId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, org_id, package_id, intake_batch_id, location_id, code, identity_state, condition_state, custody_state, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'intact', 'stored', now())`,
    [t41ItemId, customerOrgId, t41PkgId, randomUUID(), locAId, `S-T41D-${randomUUID().slice(0, 6).toUpperCase()}`],
  );
  const v2 = await whAdminAClient.fetch(`/staff/admin/label-templates/${tplId}/versions`, {}, "POST", 201);
  await receiverAClient.fetch(
    "/staff/print-jobs",
    { label_type: "item", target_ids: [t41ItemId], template_version_id: v2.body.id },
    "POST",
    404,
  );
  await whAdminAClient.fetch(`/staff/admin/label-templates/versions/${v2.body.id}/publish`, {}, "POST", 200);
  const arch = await whAdminAClient.fetch(`/staff/admin/label-templates/versions/${draftVerId}/archive`, {}, "POST", 200);
  assert.equal(arch.body.status, "archived");
  await receiverAClient.fetch(
    "/staff/print-jobs",
    { label_type: "item", target_ids: [t41ItemId], template_version_id: draftVerId },
    "POST",
    404,
  );
  const cloned = await whAdminAClient.fetch(
    `/staff/admin/label-templates/${tplId}/clone`,
    { template_code: "TPL-W41-ITEM-CLONE" },
    "POST",
    201,
  );
  assert.equal(cloned.body.template.template_code, "TPL-W41-ITEM-CLONE");

  // 5) Test print generates TEST-* preview PDF/PNG & ZPL/TSPL, and production scan/verify blocks TEST-*
  const testPrint = await whAdminAClient.fetch(`/staff/admin/label-templates/${tplId}/test-print`, {}, "POST", 201);
  assert(String(testPrint.body.test_code).startsWith("TEST-"));
  assert(String(testPrint.body.zpl_preview).includes("^XA"));
  assert(String(testPrint.body.tspl_preview).includes("SIZE "));
  const testPng = await whAdminAClient.fetchBinary(`/staff/labels/${testPrint.body.job_id}/preview.png`);
  const decoded = await decodeLabelImage(testPng);
  assert.equal(decoded.decoded, true);
  assert.equal(decoded.code, testPrint.body.test_code);

  const scanErr = await receiverAClient.fetch(`/staff/scan/${encodeURIComponent(testPrint.body.test_code)}`, undefined, "GET", 422);
  assert.equal(scanErr.body.error.code, "TEST_LABEL_NOT_FOR_PRODUCTION");
  const verifyErr = await receiverAClient.fetch(
    `/staff/labels/verify`,
    { expected_code: testPrint.body.test_code, scanned_code: testPrint.body.test_code },
    "POST",
    422,
  );
  assert.equal(verifyErr.body.error.code, "TEST_LABEL_NOT_FOR_PRODUCTION");
});

test("T41-2: Printer config warehouse scope, loopback bridge URL guard, HMAC pairing + live bridge round-trip & offline PDF fallback", async () => {
  // Cross-warehouse printer config blocked for WH-A scoped warehouse_admin -> 403 WAREHOUSE_SCOPE_DENIED
  const crossWhErr = await whAdminAClient.fetch(
    `/staff/admin/printers/${printerBId}/config`,
    { print_mode: "browser_pdf", protocol: "pdf", dpi: 203 },
    "PUT",
    403,
  );
  assert.equal(crossWhErr.body.error.code, "WAREHOUSE_SCOPE_DENIED");

  // Arbitrary LAN / external bridge URL blocked -> 422 PRINT_BRIDGE_ENDPOINT_INVALID
  const badUrlErr = await whAdminAClient.fetch(
    `/staff/admin/printers/${printerAId}/config`,
    {
      print_mode: "local_bridge",
      protocol: "zpl",
      dpi: 203,
      bridge_endpoint_url: "http://192.168.1.50:9100",
      bridge_whitelist_printer_name: "Zebra-A01",
    },
    "PUT",
    422,
  );
  assert.equal(badUrlErr.body.error.code, "PRINT_BRIDGE_ENDPOINT_INVALID");

  // Valid 127.0.0.1 loopback config + HMAC bridge pairing on WH-A online printer
  await whAdminAClient.fetch(
    `/staff/admin/printers/${printerAId}/config`,
    {
      workstation_id: stationAId,
      print_mode: "local_bridge",
      protocol: "zpl",
      dpi: 300,
      bridge_endpoint_url: "http://127.0.0.1:18765",
      bridge_whitelist_printer_name: "Zebra-A01",
    },
    "PUT",
    200,
  );
  const paired = await whAdminAClient.fetch(`/staff/admin/printers/${printerAId}/pair-bridge`, { ttl_minutes: 10 }, "POST", 201);
  assert(paired.body.hmac_secret);

  // Spin up controlled local print bridge on 127.0.0.1:0 with paired secret + whitelist
  const { server: bridgeServer, printReceipts } = createLocalPrintBridgeServer({
    secret: paired.body.hmac_secret,
    whitelistedPrinters: ["Zebra-A01"],
    driverMode: "virtual",
  });
  await new Promise<void>((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
  const addr = bridgeServer.address() as { port: number };
  const liveBridgeUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await whAdminAClient.fetch(
      `/staff/admin/printers/${printerAId}/config`,
      {
        workstation_id: stationAId,
        print_mode: "local_bridge",
        protocol: "zpl",
        dpi: 300,
        bridge_endpoint_url: liveBridgeUrl,
        bridge_whitelist_printer_name: "Zebra-A01",
      },
      "PUT",
      200,
    );

    const jobRes = await receiverAClient.fetch(
      "/staff/print-jobs",
      {
        label_type: "location",
        target_ids: [locAId],
        device_id: printerAId,
        workstation_id: stationAId,
        print_mode: "local_bridge",
      },
      "POST",
      201,
    );
    assert.equal(jobRes.body.job.effective_mode, "local_bridge");
    assert.equal(jobRes.body.job.status, "queued");
    assert(jobRes.body.bridge_dispatch?.signature);

    // Send signed ticket to live local bridge -> 200 device_printed
    const bridgeHttp = await fetch(`${liveBridgeUrl}/print`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qcw-bridge-signature": jobRes.body.bridge_dispatch.signature,
      },
      body: JSON.stringify({
        ticket: jobRes.body.bridge_dispatch.ticket,
        command_payload: jobRes.body.bridge_dispatch.command_payload,
      }),
    });
    assert.equal(bridgeHttp.status, 200);
    assert.equal(printReceipts.length, 1);

    // Replay same nonce -> 409 BRIDGE_NONCE_REPLAYED
    const replayHttp = await fetch(`${liveBridgeUrl}/print`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qcw-bridge-signature": jobRes.body.bridge_dispatch.signature,
      },
      body: JSON.stringify({
        ticket: jobRes.body.bridge_dispatch.ticket,
        command_payload: jobRes.body.bridge_dispatch.command_payload,
      }),
    });
    assert.equal(replayHttp.status, 409);

    // Ack back to server -> transitions to awaiting_readback (NOT readback_verified!)
    const acked = await receiverAClient.fetch(
      `/staff/print-jobs/${jobRes.body.job.id}/bridge-ack`,
      {
        nonce: jobRes.body.bridge_dispatch.ticket.nonce,
        signature: jobRes.body.bridge_dispatch.signature,
        items: [{ seq_no: 1, status: "device_printed" }],
      },
      "POST",
      200,
    );
    assert.equal(acked.body.job.status, "awaiting_readback");
    assert.equal(acked.body.job.verified_items, 0);
  } finally {
    await new Promise<void>((resolve) => bridgeServer.close(() => resolve()));
  }

  // Offline printer PRN-B: without fallback -> 409 PRINTER_OFFLINE_USE_FALLBACK; with fallback -> browser_pdf
  await adminClient.fetch(
    `/staff/admin/printers/${printerBId}/config`,
    {
      print_mode: "local_bridge",
      protocol: "tspl",
      dpi: 203,
      bridge_endpoint_url: "http://127.0.0.1:18766",
      bridge_whitelist_printer_name: "TSC-B01",
    },
    "PUT",
    200,
  );
  const noFbErr = await adminClient.fetch(
    "/staff/print-jobs",
    { label_type: "location", target_ids: [locBId], device_id: printerBId, print_mode: "local_bridge", allow_fallback: false },
    "POST",
    409,
  );
  assert.equal(noFbErr.body.error.code, "PRINTER_OFFLINE_USE_FALLBACK");

  const fbOk = await adminClient.fetch(
    "/staff/print-jobs",
    { label_type: "location", target_ids: [locBId], device_id: printerBId, print_mode: "local_bridge", allow_fallback: true },
    "POST",
    201,
  );
  assert.equal(fbOk.body.job.effective_mode, "browser_pdf");
  assert.equal(fbOk.body.job.fallback_used, true);
  assert.equal(fbOk.body.job.status, "awaiting_readback");

  // Cross-warehouse isolation for WH-A scoped warehouse_admin against WH-B job, file downloads, and template
  const whBTpl = await adminClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-W41-WHB-LOC",
      label_type: "location",
      name_zh: "B仓库位专属模板",
      name_en: "WH-B Location Template",
      warehouse_id: whBId,
      size_preset: "shelf_100x60",
      width_mm: 100,
      height_mm: 60,
      layout_blocks: [
        { id: "hdr", type: "text", field: "warehouse_code", x: 2, y: 2, w: 68, h: 8, font_size: 11, bold: true },
        { id: "qr", type: "qr", field: "qr_payload", x: 74, y: 2, w: 24, h: 24 },
        { id: "bc", type: "barcode_128", field: "entity_code", x: 2, y: 30, w: 96, h: 19 },
      ],
    },
    "POST",
    201,
  );
  await whAdminAClient.fetch(`/staff/admin/label-templates/${whBTpl.body.template.id}`, undefined, "GET", 403);
  await whAdminAClient.fetch(`/staff/print-jobs/${fbOk.body.job.id}`, undefined, "GET", 403);
  await whAdminAClient.fetchBinary(`/staff/labels/${fbOk.body.job.id}/file`, 403);
  await whAdminAClient.fetchBinary(`/staff/labels/${fbOk.body.job.id}/preview.png`, 403);
  await whAdminAClient.fetch(
    "/staff/print-jobs",
    { label_type: "location", target_ids: [locBId], print_mode: "browser_pdf" },
    "POST",
    403,
  );

  // Local print bridge MUST fail closed (403 PRINTER_NOT_WHITELISTED) when whitelist is empty
  const { server: emptyWlBridge } = createLocalPrintBridgeServer({
    secret: paired.body.hmac_secret,
    whitelistedPrinters: [],
    driverMode: "virtual",
  });
  await new Promise<void>((resolve) => emptyWlBridge.listen(0, "127.0.0.1", resolve));
  try {
    const emptyAddr = emptyWlBridge.address() as { port: number };
    const health = await (await fetch(`http://127.0.0.1:${emptyAddr.port}/health`)).json();
    assert.equal(health.whitelist_configured, false);
    const signedTicket = {
      job_id: randomUUID(),
      job_no: "PJ-EMPTY-WL",
      device_id: printerAId,
      warehouse_id: whAId,
      workstation_id: stationAId,
      whitelisted_printer_name: "AnyPrinter",
      protocol: "zpl",
      dpi: 203,
      copies: 1,
      payload_sha256: sha256Hex("^XA^XZ"),
      nonce: `wl-${randomUUID()}`,
      exp: Math.floor(Date.now() / 1000) + 60,
    };
    const validSig = signBridgeDispatchTicket(paired.body.hmac_secret, signedTicket);
    const denyRes = await fetch(`http://127.0.0.1:${emptyAddr.port}/print`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-qcw-bridge-signature": validSig },
      body: JSON.stringify({ ticket: signedTicket, command_payload: "^XA^XZ" }),
    });
    assert.equal(denyRes.status, 403);
    const denyBody = (await denyRes.json()) as { error?: { code?: string } };
    assert.equal(denyBody.error?.code, "PRINTER_NOT_WHITELISTED");
  } finally {
    await new Promise<void>((resolve) => emptyWlBridge.close(() => resolve()));
  }
});

test("T41-3: 50-item batch PDF/ZPL generation, idempotency, partial-failure retry, unexecuted cancel & identity-preserving reprint", async () => {
  const pkgId = randomUUID();
  const batchId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, location_id, received_by, received_at, state, received_quantity)
     VALUES ($1, $2, $3, $4, $5, now(), 'unpacked', 50)`,
    [pkgId, `P-W41-${randomUUID().slice(0, 6).toUpperCase()}`, customerOrgId, locAId, adminUserId],
  );

  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  for (let i = 1; i <= 50; i++) {
    const id = randomUUID();
    const code = `S-W41-${String(i).padStart(3, "0")}-${randomUUID().slice(0, 4).toUpperCase()}`;
    itemIds.push(id);
    itemCodes.push(code);
    await pool.query(
      `INSERT INTO warehouse_items (id, org_id, package_id, intake_batch_id, location_id, code, identity_state, condition_state, custody_state, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'intact', 'stored', now())`,
      [id, customerOrgId, pkgId, batchId, locAId, code],
    );
  }

  // Batch print all 50 items via local_bridge + verify idempotency key deduplication
  const idemKey = `batch-50-${randomUUID()}`;
  const batch1 = await receiverAClient.fetch(
    "/staff/print-jobs",
    {
      label_type: "item",
      target_ids: itemIds,
      device_id: printerAId,
      workstation_id: stationAId,
      print_mode: "local_bridge",
      idempotency_key: idemKey,
    },
    "POST",
    201,
  );
  const batchReplay = await receiverAClient.fetch(
    "/staff/print-jobs",
    {
      label_type: "item",
      target_ids: itemIds,
      device_id: printerAId,
      workstation_id: stationAId,
      print_mode: "local_bridge",
      idempotency_key: idemKey,
    },
    "POST",
    201,
  );
  assert.equal(batchReplay.body.job.id, batch1.body.job.id, "Duplicate click with same idempotency_key must return exact same job");
  assert.equal(batch1.body.items.length, 50);

  // Verify real 50-page PDF with exact 80x50mm ([227, 142]pt) physical page size & decodable PNG
  const pdfBuf = await receiverAClient.fetchBinary(`/staff/labels/${batch1.body.job.id}/file`);
  const pdfDoc = await PDFDocument.load(pdfBuf);
  assert.equal(pdfDoc.getPageCount(), 50);
  const p0 = pdfDoc.getPage(0).getSize();
  assert.deepEqual([Math.round(p0.width), Math.round(p0.height)], [227, 142]);

  const pngBuf = await receiverAClient.fetchBinary(`/staff/labels/${batch1.body.job.id}/preview.png`);
  const decoded = await decodeLabelImage(pngBuf);
  assert.equal(decoded.decoded, true);

  // Partial failure: 48 printed + 2 failed (#49, #50) -> retry ONLY #49, #50
  const ackItems = batch1.body.items.map((it: { id: string; seq_no: number }) => ({
    job_item_id: it.id,
    status: it.seq_no <= 48 ? "device_printed" : "failed",
    ...(it.seq_no > 48 ? { error_code: "MEDIA_OUT", error_message: "Ribbon break at label 49" } : {}),
  }));
  const partialRes = await receiverAClient.fetch(`/staff/print-jobs/${batch1.body.job.id}/bridge-ack`, { items: ackItems }, "POST", 200);
  assert.equal(partialRes.body.job.status, "partial_failed");
  assert.equal(partialRes.body.job.printed_items, 48);
  assert.equal(partialRes.body.job.failed_items, 2);

  // Failed sticker (#49) CANNOT pass readback before retrying -> 409 LABEL_READBACK_MISMATCH
  await receiverAClient.fetch(
    `/staff/print-jobs/${batch1.body.job.id}/readback`,
    { scanned_code: batch1.body.items[48].entity_code },
    "POST",
    409,
  );

  // Spin up live bridge for retry dispatch round-trip with paired secret on PRN-A
  const pairedRetry = await whAdminAClient.fetch(`/staff/admin/printers/${printerAId}/pair-bridge`, { ttl_minutes: 10 }, "POST", 201);
  const { server: retryBridge, printReceipts: retryReceipts } = createLocalPrintBridgeServer({
    secret: pairedRetry.body.hmac_secret,
    whitelistedPrinters: ["Zebra-A01"],
    driverMode: "virtual",
  });
  await new Promise<void>((resolve) => retryBridge.listen(0, "127.0.0.1", resolve));
  let retried!: { status: number; body: any };
  try {
    const rAddr = retryBridge.address() as { port: number };
    const rUrl = `http://127.0.0.1:${rAddr.port}`;
    await whAdminAClient.fetch(
      `/staff/admin/printers/${printerAId}/config`,
      {
        workstation_id: stationAId,
        print_mode: "local_bridge",
        protocol: "zpl",
        dpi: 300,
        bridge_endpoint_url: rUrl,
        bridge_whitelist_printer_name: "Zebra-A01",
      },
      "PUT",
      200,
    );

    retried = await receiverAClient.fetch(`/staff/print-jobs/${batch1.body.job.id}/retry-failed`, {}, "POST", 200);
    assert.deepEqual(retried.body.retried_seq_nos, [49, 50]);
    assert.equal(retried.body.job.failed_items, 0);
    assert(retried.body.bridge_dispatch?.signature, "Partial retry on local_bridge must return fresh signed bridge_dispatch ticket");

    // Confirm retry command payload contains ONLY items 49 and 50 (never already-printed item 1)
    const retryPayload = String(retried.body.retry_command_payload);
    assert(!retryPayload.includes(batch1.body.items[0].entity_code));
    assert(retryPayload.includes(batch1.body.items[48].entity_code));
    assert(retryPayload.includes(batch1.body.items[49].entity_code));

    // Actually dispatch retry payload to live local bridge -> 200 device_printed
    const retryHttp = await fetch(`${rUrl}/print`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qcw-bridge-signature": retried.body.bridge_dispatch.signature,
      },
      body: JSON.stringify({
        ticket: retried.body.bridge_dispatch.ticket,
        command_payload: retried.body.bridge_dispatch.command_payload,
      }),
    });
    assert.equal(retryHttp.status, 200);
    assert.equal(retryReceipts.length, 1);

    // Transition #49/#50 to printed using fresh HMAC signature -> awaiting_readback (cannot cancel printed job)
    await receiverAClient.fetch(
      `/staff/print-jobs/${batch1.body.job.id}/bridge-ack`,
      {
        nonce: retried.body.bridge_dispatch.ticket.nonce,
        signature: retried.body.bridge_dispatch.signature,
        items: [
          { seq_no: 49, status: "device_printed" },
          { seq_no: 50, status: "device_printed" },
        ],
      },
      "POST",
      200,
    );
  } finally {
    await new Promise<void>((resolve) => retryBridge.close(() => resolve()));
  }
  const cancelBlocked = await receiverAClient.fetch(`/staff/print-jobs/${batch1.body.job.id}/cancel`, {}, "POST", 409);
  assert.equal(cancelBlocked.body.error.code, "PRINT_JOB_NOT_CANCELLABLE");

  // Unexecuted queued job CAN be cancelled cleanly
  const queuedJob = await receiverAClient.fetch(
    "/staff/print-jobs",
    { label_type: "package", target_ids: [pkgId], device_id: printerAId, print_mode: "local_bridge" },
    "POST",
    201,
  );
  const cancelledJob = await receiverAClient.fetch(`/staff/print-jobs/${queuedJob.body.job.id}/cancel`, { reason: "Wrong roll loaded" }, "POST", 200);
  assert.equal(cancelledJob.body.job.status, "cancelled");

  // Reprint without reason -> 422 REPRINT_REASON_REQUIRED; with reason -> preserves EXACT SAME entity_code & voids old sticker
  const firstItemId = itemIds[0];
  const firstItemCode = batch1.body.items.find((x: { target_id: string }) => x.target_id === firstItemId)!.entity_code;
  const noReasonErr = await receiverAClient.fetch(
    "/staff/print-jobs",
    { label_type: "item", target_ids: [firstItemId], print_mode: "browser_pdf" },
    "POST",
    422,
  );
  assert.equal(noReasonErr.body.error.code, "REPRINT_REASON_REQUIRED");

  const reprinted = await receiverAClient.fetch(
    `/staff/print-jobs/${batch1.body.job.id}/reprint`,
    { job_item_ids: [batch1.body.items.find((x: { target_id: string }) => x.target_id === firstItemId)!.id], reprint_reason: "Damaged during taping" },
    "POST",
    201,
  );
  assert.equal(reprinted.body.items[0].entity_code, firstItemCode, "Reprint MUST preserve exact entity_code");
  assert.equal(reprinted.body.items[0].is_reprint, true);
  assert.equal(reprinted.body.items[0].print_sequence_no, 2);
  const oldStickerRow = (
    await pool.query<{ status: string }>(
      `SELECT status FROM label_print_job_items WHERE job_id = $1 AND target_id = $2`,
      [batch1.body.job.id, firstItemId],
    )
  ).rows[0]!;
  assert.equal(oldStickerRow.status, "voided");

  // Readback mismatch -> 409 LABEL_READBACK_MISMATCH, then batch readback of remaining 49 active stickers -> readback_verified
  const mismatch = await receiverAClient.fetch(
    `/staff/print-jobs/${batch1.body.job.id}/readback`,
    { scanned_code: "WRONG-CODE-999" },
    "POST",
    409,
  );
  assert.equal(mismatch.body.error.code, "LABEL_READBACK_MISMATCH");

  const activeCodes = (batch1.body.items as Array<{ target_id: string; entity_code: string }>)
    .filter((it) => it.target_id !== firstItemId)
    .map((it) => it.entity_code);
  const batchReadback = await receiverAClient.fetch(
    `/staff/print-jobs/${batch1.body.job.id}/readback`,
    { scanned_codes: activeCodes, scanner_device_id: scannerAId },
    "POST",
    200,
  );
  assert.equal(batchReadback.body.job.status, "readback_verified");
  assert.equal(batchReadback.body.job.verified_items, 49);
});

test("T41-4: Append-only label_print_events proof, void/quarantine, RBAC, portal routes & 12 bilingual i18n errors", async () => {
  // Void/quarantine an active sticker cleanly
  const pkg2 = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, location_id, received_by, received_at, state, received_quantity)
     VALUES ($1, $2, $3, $4, $5, now(), 'unpacked', 1)`,
    [pkg2, `P-W41Q-${randomUUID().slice(0, 6).toUpperCase()}`, customerOrgId, locAId, adminUserId],
  );
  const j2 = await receiverAClient.fetch(
    "/staff/print-jobs",
    { label_type: "package", target_ids: [pkg2], print_mode: "browser_pdf" },
    "POST",
    201,
  );
  const quar = await receiverAClient.fetch(
    `/staff/print-jobs/items/${j2.body.items[0].id}/void`,
    { reason: "Misapplied on wrong carton", quarantine: true },
    "POST",
    200,
  );
  assert.equal(quar.body.items[0].status, "quarantined");
  assert.equal(quar.body.job.status, "cancelled", "Fully voided/quarantined job must not revert to queued");
  await receiverAClient.fetch(`/staff/print-jobs/${j2.body.job.id}/cancel`, {}, "POST", 409);

  // DB append-only trigger proof on label_print_events (SQLSTATE 55000)
  const evId = (await pool.query<{ id: string }>(`SELECT id FROM label_print_events WHERE job_id = $1 LIMIT 1`, [j2.body.job.id])).rows[0]!.id;
  await assert.rejects(pool.query(`UPDATE label_print_events SET event_type = 'tamper' WHERE id = $1`, [evId]), /append-only/i);
  await assert.rejects(pool.query(`DELETE FROM label_print_events WHERE id = $1`, [evId]), /append-only/i);

  // RBAC: inspector & support blocked from configuring templates or printers (403)
  await inspectorClient.fetch(
    `/staff/admin/printers/${printerAId}/config`,
    { print_mode: "browser_pdf", protocol: "pdf", dpi: 203 },
    "PUT",
    403,
  );
  await supportClient.fetch(
    "/staff/admin/label-templates",
    {
      template_code: "TPL-DENY",
      label_type: "item",
      name_zh: "越权测试",
      name_en: "Deny",
      layout_blocks: [
        { id: "qr", type: "qr", field: "qr_payload", x: 56, y: 2, w: 20, h: 20 },
        { id: "bc", type: "barcode_128", field: "entity_code", x: 2, y: 25, w: 74, h: 16 },
      ],
    },
    "POST",
    403,
  );

  // Portal routes & staffTabs parity checks
  assert.deepEqual(resolvePortalRoute("/admin/label-templates"), { area: "admin", view: "admin-label-templates" });
  assert(staffTabs("admin", ["warehouse_admin"]).some(([p]) => p === "/admin/label-templates"));
  assert(!staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/label-templates"));

  // All 12 Wave 41 bilingual error codes
  for (const code of [
    "LABEL_TEMPLATE_VALIDATION_FAILED",
    "LABEL_TEMPLATE_IMMUTABLE",
    "CARRIER_WAYBILL_FORBIDDEN",
    "PRINT_BRIDGE_ENDPOINT_INVALID",
    "PRINTER_OFFLINE_USE_FALLBACK",
    "PRINT_JOB_NO_FAILED_ITEMS",
    "PRINT_JOB_NOT_CANCELLABLE",
    "TEST_LABEL_NOT_FOR_PRODUCTION",
    "REPRINT_REASON_REQUIRED",
    "WAREHOUSE_SCOPE_DENIED",
    "BRIDGE_AUTH_FAILED",
    "LABEL_READBACK_MISMATCH",
  ]) {
    const enMsg = localizeErrorCode(code, "en-US");
    const zhMsg = localizeErrorCode(code, "zh-CN");
    assert(enMsg && zhMsg && enMsg !== zhMsg, `Missing bilingual error localization for ${code}`);
  }
});

test("Wrong-label recovery preview uses the replacement sticker QR and preserves the physical item barcode", async () => {
  const {default:sharp}=await import("sharp");
  const itemCode="S54881";
  const replacementSerial="LBL-S54881-3AC8DE";
  const png=await renderLabelPng(itemCode,"item","standard_80x50",{qrPayload:replacementSerial});
  const {data,info}=await sharp(png).grayscale().raw().toBuffer({resolveWithObject:true});
  const size=encodeQrMatrix(replacementSerial).length;
  const px=Math.max(3,Math.floor(Math.floor(info.height*0.58)/(size+8)));
  const center=Math.floor(px/2);
  const matrix=Array.from({length:size},(_,row)=>Array.from({length:size},(_,col)=>{
    const x=16+(col+4)*px+center, y=14+(row+4)*px+center;
    return data[(y*info.width+x)*info.channels]!<128;
  }));
  assert.equal(decodeQrMatrix(matrix),replacementSerial);
  const barcode=await decodeLabelImage(png);
  assert.deepEqual([barcode.decoded,barcode.symbology,barcode.code],[true,"CODE_128B",itemCode]);
});
