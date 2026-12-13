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
const appOrigin = new URL(process.env.APP_URL ?? "http://localhost:3000").origin;

const { handle } = await import("../packages/core/http");
const { pool } = await import("../packages/db");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async loginEmail(email: string) {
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
  async uploadPhoto(kind: "intake_outer" | "intake_open" | "label_photo"): Promise<string> {
    const csrf = this.jar.get("qcw_csrf");
    const png = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 210, g: 225, b: 240 } },
    })
      .png()
      .toBuffer();
    const form = new FormData();
    form.set("kind", kind);
    form.set("photo", new File([new Uint8Array(png)], `${kind}.png`, { type: "image/png" }));
    const req = new Request(`${appOrigin}/api/v1/staff/media`, {
      method: "POST",
      headers: {
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(csrf ? { "x-csrf-token": csrf } : {}),
        origin: appOrigin,
      },
      body: form,
    });
    const res = await handle(req, "/staff/media");
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 201, `POST /staff/media failed: ${JSON.stringify(body)}`);
    return String(body.id);
  }
}

let receiverA: Client;
let receiverB: Client;
let whAdminA: Client;
let supportClient: Client;
let customerAClient: Client;
let customerBClient: Client;

let receiverAId: string;
let whAId: string;
let whBId: string;
let locRecAId: string;
let locPostAId: string;
let locUnmAId: string;
let locQuarAId: string;
let locRecBId: string;
let stationAId: string;
let custAUserId: string;
let custAOrgId: string;
let custARecCode: string;
let custBUserId: string;
let custBOrgId: string;
let warehouseAddressId: string;
let offerId: string;
let categoryId: string;
let templateVersionId: string;
let carrierCode: string;
let productTypeId: string;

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

async function createStaffAccount(roleName: string, prefix: string, allowedWarehouses: string[] | null): Promise<{ client: Client; userId: string }> {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(
    `INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`,
    [userId, `${prefix} Staff`],
  );
  await createEmailLogin(userId, email);
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, roleName]);
  if (allowedWarehouses) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
      [userId, `EMP-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const c = new Client();
  await c.loginEmail(email);
  return { client: c, userId };
}

async function createPaidOrderForCustomer(
  orgId: string,
  userId: string,
  qty: number,
  declaredTrack?: string,
): Promise<{ orderId: string; publicNo: string; orderLineId: string; expectedItemIds: string[] }> {
  const orderId = randomUUID();
  const publicNo = `QW2612${String(Math.floor(10000 + Math.random() * 89999))}`;
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [
      orderId,
      publicNo,
      orgId,
      userId,
      JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: qty }] }),
    ],
  );
  const lineId = randomUUID();
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, '{}'::jsonb)`,
    [lineId, orderId, orgId, offerId, categoryId, templateVersionId, qty, JSON.stringify({ garment_type: "tee" })],
  );
  const expIds: string[] = [];
  for (let i = 1; i <= qty; i++) {
    const eid = randomUUID();
    expIds.push(eid);
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [
        eid,
        lineId,
        i,
        JSON.stringify({
          sample_code: `TEE-${publicNo}-${i}`,
          color_declared: "Black",
          size_label: "M",
          ...(declaredTrack ? { declared_tracking_no: declaredTrack } : {}),
        }),
      ],
    );
  }
  return { orderId, publicNo, orderLineId: lineId, expectedItemIds: expIds };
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

  whAId = randomUUID();
  whBId = randomUUID();
  const admin = await createStaffAccount("super_admin", "w42-admin", null);
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $3, '杭州波次42A仓', 'Hangzhou W42-A', 'active', true, true, true, true, $5),
            ($2, $4, '杭州波次42B仓', 'Hangzhou W42-B', 'active', true, true, true, true, $5)`,
    [whAId, whBId, `WH-W42A-${whAId.slice(0, 4)}`, `WH-W42B-${whBId.slice(0, 4)}`, admin.userId],
  );

  locRecAId = randomUUID();
  locPostAId = randomUUID();
  locUnmAId = randomUUID();
  locQuarAId = randomUUID();
  locRecBId = randomUUID();
  const suf = whAId.slice(0, 4).toUpperCase();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $6, 'receiving', 500, true, $11),
            ($2, $7, 'post_inspection', 500, true, $11),
            ($3, $8, 'unmatched', 500, true, $11),
            ($4, $9, 'quarantine', 500, true, $11),
            ($5, $10, 'receiving', 500, true, $12)`,
    [
      locRecAId,
      locPostAId,
      locUnmAId,
      locQuarAId,
      locRecBId,
      `W42A-REC-${suf}`,
      `W42A-POST-${suf}`,
      `W42A-UNM-${suf}`,
      `W42A-QUAR-${suf}`,
      `W42B-REC-${suf}`,
      whAId,
      whBId,
    ],
  );

  stationAId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, status, created_by)
     VALUES ($1, $2, $3, 'A_receiving', 'W42A收货台', 'W42A Receiving Bench', 'active', $4)`,
    [stationAId, whAId, `STA-W42-${suf}`, admin.userId],
  );

  const recA = await createStaffAccount("receiver", "w42-rec-a", [whAId]);
  receiverA = recA.client;
  receiverAId = recA.userId;
  receiverB = (await createStaffAccount("receiver", "w42-rec-b", [whBId])).client;
  whAdminA = (await createStaffAccount("warehouse_admin", "w42-wha", [whAId])).client;
  supportClient = (await createStaffAccount("support", "w42-supp", null)).client;

  // Customer A & Customer B
  custAUserId = randomUUID();
  custAOrgId = randomUUID();
  custARecCode = `QCW42A${custAUserId.slice(0, 4).toUpperCase()}`;
  const custAEmail = `w42-custa-${custAUserId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W42 Cust A', 'en', 'active')`, [custAUserId]);
  await createEmailLogin(custAUserId, custAEmail);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, 'W42 Org A', 'personal')`, [custAOrgId]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [custAUserId, custAOrgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`, [
    custAUserId,
    custAOrgId,
    custARecCode,
  ]);
  customerAClient = new Client();
  await customerAClient.loginEmail(custAEmail);

  custBUserId = randomUUID();
  custBOrgId = randomUUID();
  const custBEmail = `w42-custb-${custBUserId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W42 Cust B', 'en', 'active')`, [custBUserId]);
  await createEmailLogin(custBUserId, custBEmail);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, 'W42 Org B', 'personal')`, [custBOrgId]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [custBUserId, custBOrgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`, [
    custBUserId,
    custBOrgId,
    `QCW42B${custBUserId.slice(0, 4).toUpperCase()}`,
  ]);
  customerBClient = new Client();
  await customerBClient.loginEmail(custBEmail);

  // Reference seeded warehouse_addresses, offer, category, template_version, carrier, catalog_product_type
  const whAddr = (await pool.query(`SELECT id FROM warehouse_addresses WHERE active ORDER BY is_default DESC LIMIT 1`)).rows[0];
  if (whAddr) {
    warehouseAddressId = whAddr.id;
  } else {
    warehouseAddressId = randomUUID();
    await pool.query(
      `INSERT INTO warehouse_addresses (id, address_zh, address_en, contact_name, contact_phone, active, is_default)
       VALUES ($1, '浙江省杭州市萧山区测试仓库 1 号', 'Test Warehouse 1 Hangzhou', '张三', '13800000000', true, true)`,
      [warehouseAddressId],
    );
  }

  const off = (
    await pool.query(
      `SELECT so.id AS offer_id, tv.category_id, tv.id AS template_version_id
       FROM service_offers so
       JOIN service_types st ON st.id = so.service_type_id
       JOIN template_versions tv ON tv.published_at IS NOT NULL
       WHERE st.code = 'inspection'
       LIMIT 1`,
    )
  ).rows[0];
  assert(off, "Expected at least one published apparel inspection offer and template_version");
  offerId = off.offer_id;
  categoryId = off.category_id;
  templateVersionId = off.template_version_id;

  const car = (await pool.query(`SELECT code FROM carriers WHERE enabled ORDER BY code LIMIT 1`)).rows[0];
  assert(car, "Expected an enabled carrier");
  carrierCode = car.code;

  const pt = (await pool.query(`SELECT id FROM catalog_product_types LIMIT 1`)).rows[0];
  if (pt) {
    productTypeId = pt.id;
  } else {
    await pool.query(`INSERT INTO complexity_levels (code, name_zh, name_en, pricing_mode) VALUES ('L1', 'L1', 'L1', 'fixed_draft') ON CONFLICT (code) DO NOTHING`);
    productTypeId = randomUUID();
    await pool.query(
      `INSERT INTO catalog_product_types (id, category_id, category_slug, group_code, group_name_zh, group_name_en, default_complexity_code, code, name_zh, name_en, created_by)
       VALUES ($1, $2, 'apparel', 'tops', '上装', 'Tops', 'L1', 'w42_tee', '测试T恤', 'W42 Tee', $3)`,
      [productTypeId, categoryId, admin.userId],
    );
  }
});

after(async () => {
  await pool.end();
});

test("T42-1: Continuous session, append-only scan ledger, TEST-* & invalid clearing, concurrent duplicate waybill guard (T46)", async () => {
  const sessRes = await receiverA.fetch(
    "/staff/receiving/sessions",
    { warehouse_id: whAId, workstation_id: stationAId, notes: "Wave 42 shift" },
    "POST",
    201,
  );
  const sessId = String(sessRes.body.id);
  assert.equal(sessRes.body.status, "active");

  // 1) TEST-* barcode blocked (422) AND persisted to append-only scan ledger
  const testErr = await receiverA.fetch(
    `/staff/receiving/sessions/${sessId}/scan`,
    { raw_code: "TEST-S-88888" },
    "POST",
    422,
  );
  assert.equal(testErr.body.error.code, "TEST_LABEL_NOT_FOR_PRODUCTION");
  const blockedScanRow = (
    await pool.query(
      `SELECT id, detected_kind, outcome FROM receiving_scan_events WHERE session_id = $1 AND outcome = 'blocked_test_label'`,
      [sessId],
    )
  ).rows[0];
  assert(blockedScanRow, "Blocked TEST-* scan event must be recorded");

  // Append-only trigger rejects UPDATE/DELETE on receiving_scan_events
  await assert.rejects(
    pool.query(`UPDATE receiving_scan_events SET outcome = 'matched' WHERE id = $1`, [blockedScanRow.id]),
    (err: { code?: string }) => err.code === "55000",
  );

  // 2) Invalid barcode returns clear_previous_context = true and logs invalid_code
  const invalidRes = await receiverA.fetch(
    `/staff/receiving/sessions/${sessId}/scan`,
    { raw_code: "!!BAD@@" },
    "POST",
    200,
  );
  assert.equal(invalidRes.body.valid, false);
  assert.equal(invalidRes.body.clear_previous_context, true);
  assert.equal(invalidRes.body.outcome, "invalid_code");

  // 3) Pre-advise a parcel with tracking, scan + concurrent checkIn produce ONLY 1 package (T46)
  const ord = await createPaidOrderForCustomer(custAOrgId, custAUserId, 2);
  const trackingNo = `YT42CONC${Date.now().toString().slice(-6)}`;
  await customerAClient.fetch("/me/parcels", {
    tracking_no: trackingNo,
    address_id: warehouseAddressId,
    carrier_code: carrierCode,
    order_ids: [ord.orderId],
  }, "POST", 201);

  const scan1 = await receiverA.fetch(
    `/staff/receiving/sessions/${sessId}/scan`,
    { raw_code: trackingNo },
    "POST",
    200,
  );
  assert.equal(scan1.body.outcome, "matched");
  assert.equal(scan1.body.duplicate_detected, false);

  const outerPhoto1 = await receiverA.uploadPhoto("intake_outer");
  const outerPhoto2 = await receiverB.uploadPhoto("intake_outer");

  // Concurrent double-check-in on identical waybill
  const [c1, c2] = await Promise.all([
    receiverA.fetch(
      "/staff/receiving/check-in",
      {
        session_id: sessId,
        warehouse_id: whAId,
        tracking_no: trackingNo,
        carrier_code: carrierCode,
        weight_g: 850,
        location_id: locRecAId,
        outer_condition: "intact",
        outer_media_ids: [outerPhoto1],
        auto_print_parcel_label: true,
      },
      "POST",
      201,
    ),
    receiverA.fetch(
      "/staff/receiving/check-in",
      {
        session_id: sessId,
        warehouse_id: whAId,
        tracking_no: trackingNo,
        carrier_code: carrierCode,
        weight_g: 850,
        location_id: locRecAId,
        outer_condition: "intact",
        outer_media_ids: [outerPhoto1],
      },
      "POST",
      201,
    ),
  ]);
  assert.equal(c1.body.id, c2.body.id, "Concurrent check-in must resolve to identical single package");
  assert.notEqual(c1.body.duplicate_detected, c2.body.duplicate_detected, "Exactly one call must report created and one duplicate_detected");
  assert.equal(c1.body.weight_purpose ?? c2.body.weight_purpose, "logistics_receiving");

  // Unused photo cleanup
  assert(outerPhoto2);

  // Subsequent scan in session reports duplicate_waybill and increments duplicate_blocked_count
  const dupScan = await receiverA.fetch(
    `/staff/receiving/sessions/${sessId}/scan`,
    { raw_code: trackingNo },
    "POST",
    200,
  );
  assert.equal(dupScan.body.duplicate_detected, true);
  assert.equal(dupScan.body.outcome, "duplicate_waybill");

  const pkgCount = (
    await pool.query(
      `SELECT count(*)::int AS n FROM tracking_records tr WHERE tr.tracking_norm = $1 AND tr.package_id IS NOT NULL`,
      [trackingNo],
    )
  ).rows[0]!.n;
  assert.equal(pkgCount, 1);

  const closedSess = await receiverA.fetch(`/staff/receiving/sessions/${sessId}/close`, {}, "POST", 200);
  assert.equal(closedSess.body.status, "closed");
  await receiverA.fetch(
    `/staff/receiving/sessions/${sessId}/scan`,
    { raw_code: trackingNo },
    "POST",
    409,
  );
});

test("T42-2: Outer 4-state evidence check, unknown parcel isolation (AT-16), and permanent ID preservation upon bind-owner", async () => {
  const outerPhoto = await receiverA.uploadPhoto("intake_outer");
  const unmTrack = `SF42UNM${Date.now().toString().slice(-6)}`;

  // 1) Crushed carton without note (>=4 chars) or 2nd photo must fail with 422
  await receiverA.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whAId,
      tracking_no: unmTrack,
      carrier_code: carrierCode,
      location_id: locUnmAId,
      outer_condition: "crushed",
      condition_note: "ok",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    422,
  );

  // 2) Valid crushed unknown parcel enters unmatched isolation with damaged_outer + unmatched_parcel exceptions
  const unmRes = await receiverA.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whAId,
      tracking_no: unmTrack,
      carrier_code: carrierCode,
      location_id: locUnmAId,
      outer_condition: "crushed",
      condition_note: "Corner crushed with torn barcode",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    201,
  );
  assert.equal(unmRes.body.state, "unmatched");
  assert.equal(unmRes.body.org_id, null);

  // Unpack 1 uncommissioned isolated item BEFORE claim so permanent ID & code exist
  const unp = await receiverA.fetch(
    `/staff/receiving/packages/${unmRes.body.id}/unpack`,
    {
      revision: unmRes.body.revision,
      batch_units: { quantity: 1, location_id: locUnmAId },
    },
    "POST",
    201,
  );
  const isolatedItemId = unp.body.items[0].id;
  const isolatedItemCode = unp.body.items[0].code;
  assert.equal(unp.body.items[0].commission_state, "unmatched_isolated");

  // Unmatched parcel & isolated item are strictly invisible / rejected for customers (AT-16)
  await customerAClient.fetch(`/parcels/${unmRes.body.id}`, undefined, "GET", 404);
  await customerBClient.fetch(`/me/items/${isolatedItemId}`, undefined, "GET", 404);
  // Cannot assign or identify while org_id is null
  const unverifiedErr = await receiverA.fetch(
    `/staff/packages/${unmRes.body.id}/identify`,
    { revision: unp.body.revision, mode: "same_scope_batch", item_ids: [isolatedItemId], order_line_id: randomUUID() },
    "POST",
    409,
  );
  assert.equal(unverifiedErr.body.error.code, "PARCEL_OWNER_UNVERIFIED");

  // Bind owner via verified photo -> item transitions to uncommissioned preserving EXACT id & code!
  const labelPhoto = await receiverA.uploadPhoto("label_photo");
  await receiverA.fetch(
    `/staff/packages/${unmRes.body.id}/bind-owner`,
    {
      revision: unp.body.revision,
      receiving_code: custARecCode,
      reason: "Verified receiving code on shipping label photo",
      evidence_ids: [labelPhoto],
    },
    "POST",
    200,
  );

  const itemAfterBind = (
    await pool.query(`SELECT id, code, org_id, commission_state FROM warehouse_items WHERE id = $1`, [isolatedItemId])
  ).rows[0]!;
  assert.equal(itemAfterBind.id, isolatedItemId);
  assert.equal(itemAfterBind.code, isolatedItemCode);
  assert.equal(itemAfterBind.org_id, custAOrgId);
  assert.equal(itemAfterBind.commission_state, "uncommissioned");

  const resolvedUnmExc = (
    await pool.query(
      `SELECT status FROM receiving_exceptions WHERE package_id = $1 AND exception_type = 'unmatched_parcel'`,
      [unmRes.body.id],
    )
  ).rows[0]!;
  assert.equal(resolvedUnmExc.status, "resolved");
});

test("T42-3: Half-unpacking, physical_unit vs set_component billing separation, multi-order mix & post-payment binding (AT-25, AT-43, T101)", async () => {
  const outerPhoto = await receiverA.uploadPhoto("intake_outer");
  const trackMix = `YD42MIX${Date.now().toString().slice(-6)}`;

  // 1) Pre-order check-in (先入仓后付费: parcel arrives before order exists!)
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: trackMix, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [] },
    "POST",
    201,
  );
  const pkgRes = await receiverA.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whAId,
      tracking_no: trackMix,
      carrier_code: carrierCode,
      location_id: locRecAId,
      outer_condition: "intact",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    201,
  );

  // Batch 1 (half-unpack, complete_unpack = false): 2 sports sets (top + bottom components) -> physical_units=2, components=4!
  const unp1 = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    {
      revision: pkgRes.body.revision,
      batch_units: {
        quantity: 2,
        location_id: locPostAId,
        component_roles: ["top", "bottom"],
      },
      complete_unpack: false,
    },
    "POST",
    201,
  );
  assert.equal(unp1.body.unpack_status, "in_progress", "Half-unpack must NOT mark contents_mapped");
  assert.equal(unp1.body.physical_units_created, 2);
  assert.equal(unp1.body.components_created, 4);
  assert.equal(unp1.body.summary.physical_unit_count, 2);
  assert.equal(unp1.body.summary.component_count, 4);

  const pkgAfter1 = (await pool.query(`SELECT received_quantity, unpack_status FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!;
  assert.equal(pkgAfter1.received_quantity, 2, "Components must NOT inflate received_quantity");

  // Batch 2: 2 standalone physical units + complete_unpack = true -> contents_mapped, 4 physical units total
  const unp2 = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    {
      revision: unp1.body.revision,
      batch_units: { quantity: 2, location_id: locPostAId },
      complete_unpack: true,
    },
    "POST",
    201,
  );
  assert.equal(unp2.body.unpack_status, "contents_mapped");
  assert.equal(unp2.body.summary.physical_unit_count, 4);
  assert.equal(unp2.body.summary.component_count, 4);

  // Post-payment orders created AFTER arrival: Ord1 (2 sports sets) + Ord2 (2 tees) from same multi-order parcel (AT-25, AT-43)
  const ord1 = await createPaidOrderForCustomer(custAOrgId, custAUserId, 2);
  const ord2 = await createPaidOrderForCustomer(custAOrgId, custAUserId, 2);

  const setsParentIds = (unp1.body.items as Array<{ id: string; item_kind: string }>)
    .filter((i) => i.item_kind === "physical_unit")
    .map((i) => i.id);
  const componentId = (unp1.body.items as Array<{ id: string; item_kind: string }>).find((i) => i.item_kind === "set_component")!.id;
  const standaloneIds = (unp2.body.items as Array<{ id: string }>).map((i) => i.id);

  // Trying to commission a set_component directly MUST be rejected with 422!
  const compErr = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: unp2.body.revision,
      mode: "single_item",
      item_ids: [componentId],
      order_line_id: ord1.orderLineId,
      require_label_readback: false,
    },
    "POST",
    422,
  );
  assert.equal(compErr.body.error.code, "COMPONENT_CANNOT_BE_ASSIGNED_INDEPENDENTLY");

  // Also cannot nest a component under another component -> 422 COMPONENT_NESTING_INVALID
  const nestErr = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    {
      revision: unp2.body.revision,
      items: [{ location_id: locPostAId, component_of: componentId, component_role: "accessory" }],
    },
    "POST",
    422,
  );
  assert.equal(nestErr.body.error.code, "COMPONENT_NESTING_INVALID");

  // Bind 2 set parents to ord1 (billing_unit_count=2, component_count=4) and 2 standalone to ord2
  const idBatch1 = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: unp2.body.revision,
      mode: "same_scope_batch",
      item_ids: setsParentIds,
      order_line_id: ord1.orderLineId,
      require_label_readback: false,
    },
    "POST",
    200,
  );
  assert.equal(idBatch1.body.physical_unit_count, 2);
  assert.equal(idBatch1.body.component_count, 4);
  assert.equal(idBatch1.body.billing_unit_count, 2, "Set components must NOT create duplicate billing units");
  assert.equal(idBatch1.body.order_state, "queued");

  const pkgAfterId1 = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!;
  const idBatch2 = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: pkgAfterId1.revision,
      mode: "same_scope_batch",
      item_ids: standaloneIds,
      order_line_id: ord2.orderLineId,
      require_label_readback: false,
    },
    "POST",
    200,
  );
  assert.equal(idBatch2.body.order_state, "queued");

  // identification_batches immutable trigger check
  await assert.rejects(
    pool.query(`UPDATE identification_batches SET billing_unit_count = 6 WHERE id = $1`, [idBatch1.body.batch_id]),
    (err: { code?: string }) => err.code === "55000",
  );
});

test("T42-4: Same-scope batch identify without SKU/main-photo, overage -> uncommissioned_extra, wrong_item isolation & SKU shortage anti-fabrication (WH-02)", async () => {
  // Ordered 3 units, parcel has 5 (3 matched + 1 extra overage + 1 wrong item)
  const ordTarget = await createPaidOrderForCustomer(custAOrgId, custAUserId, 3);
  const ordUnrelated = await createPaidOrderForCustomer(custAOrgId, custAUserId, 2);

  // Create a cart + service_group linked to ordTarget to verify service_group_id binding & DB trigger guard
  const cartId = randomUUID();
  const groupId = randomUUID();
  await pool.query(`INSERT INTO commerce_carts (id, org_id, created_by) VALUES ($1, $2, $3)`, [cartId, custAOrgId, custAUserId]);
  await pool.query(
    `INSERT INTO commerce_service_groups (id, cart_id, org_id, service_type, group_label, catalog_product_type_id, expected_inbound_qty, purchased_base_inspection_qty, converted_order_id)
     VALUES ($1, $2, $3, 'inspection', 'Same-Scope Group A', $4, 3, 3, $5)`,
    [groupId, cartId, custAOrgId, productTypeId, ordTarget.orderId],
  );

  const trackNo = `ZT42EXC${Date.now().toString().slice(-6)}`;
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: trackNo, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [ordTarget.orderId] },
    "POST",
    201,
  );
  const outerPhoto = await receiverA.uploadPhoto("intake_outer");
  const pkgRes = await receiverA.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whAId,
      tracking_no: trackNo,
      carrier_code: carrierCode,
      location_id: locRecAId,
      outer_condition: "intact",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    201,
  );
  const unp = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    {
      revision: pkgRes.body.revision,
      batch_units: { quantity: 5, location_id: locPostAId },
      complete_unpack: true,
    },
    "POST",
    201,
  );
  const allIds = (unp.body.items as Array<{ id: string }>).map((i) => i.id);

  // 1) Anti-fabrication guard: SKU-level shortage REJECTED (409 UNIDENTIFIED_ITEMS_REMAINING) while 5 pending items exist!
  const fakeShortErr = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/exceptions`,
    {
      exception_type: "shortage_confirmed",
      scope_level: "sku_level",
      order_id: ordTarget.orderId,
      expected_qty: 3,
      actual_qty: 2,
      note: "Trying to report SKU shortage prematurely",
    },
    "POST",
    409,
  );
  assert.equal(fakeShortErr.body.error.code, "UNIDENTIFIED_ITEMS_REMAINING");

  // 2) Trying to bind all 5 items to 3 declared slots REJECTED (409 OVERAGE_EXCEEDS_DECLARED_QTY)
  const overErr = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: unp.body.revision,
      mode: "same_scope_batch",
      item_ids: allIds,
      order_line_id: ordTarget.orderLineId,
      service_group_id: groupId,
    },
    "POST",
    409,
  );
  assert.equal(overErr.body.error.code, "OVERAGE_EXCEEDS_DECLARED_QTY");

  // 3) Batch-identify first 2 items to ordTarget (NO external SKU or per-item photo required)
  const b1 = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: unp.body.revision,
      mode: "same_scope_batch",
      item_ids: allIds.slice(0, 2),
      order_line_id: ordTarget.orderLineId,
      service_group_id: groupId,
      require_label_readback: false,
      note: "2 matching black tees",
    },
    "POST",
    200,
  );
  assert.equal(b1.body.billing_unit_count, 2);

  // 4) Route item #4 (index 3) to uncommissioned_extra -> 0 billing units, 0 inspection tasks, 4 customer options
  const revAfterB1 = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!.revision;
  const extraRes = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: revAfterB1,
      mode: "uncommissioned_extra",
      item_ids: [allIds[3]!],
      order_id: ordTarget.orderId,
      note: "1 uncommissioned extra hoodie found in box",
    },
    "POST",
    200,
  );
  assert.equal(extraRes.body.billing_unit_count, 0);
  assert.equal(extraRes.body.exception.exception_type, "overage_uncommissioned");
  assert.deepEqual(extraRes.body.exception.customer_options, [
    "supplement_inspection",
    "hold_storage",
    "forward_domestic",
    "return_to_seller",
  ]);
  const extraTasks = (
    await pool.query(
      `SELECT 1 FROM order_line_item_links WHERE item_id = $1 AND unlinked_at IS NULL`,
      [allIds[3]],
    )
  ).rowCount;
  assert.equal(extraTasks, 0, "Uncommissioned extra item must NEVER create an inspection task or link");

  // 5) Route item #5 (index 4) to wrong_item_exception linked to ordTarget -> unrelated ordUnrelated NOT frozen!
  const revAfterExtra = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!.revision;
  const wrongRes = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: revAfterExtra,
      mode: "wrong_item_exception",
      item_ids: [allIds[4]!],
      order_id: ordTarget.orderId,
      note: "Received red jacket instead of 3rd black tee",
    },
    "POST",
    200,
  );
  assert.equal(wrongRes.body.billing_unit_count, 0);
  assert.equal(wrongRes.body.exception.exception_type, "wrong_item");
  const unrelatedBlocks = (
    await pool.query(`SELECT 1 FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`, [ordUnrelated.orderId])
  ).rowCount;
  assert.equal(unrelatedBlocks, 0, "Wrong item on ordTarget must NOT freeze unrelated ordUnrelated");

  // 6) Assign item #3 (index 2) to uncommissioned slot? No: leave #3 pending? If #3 IS resolved (e.g., damaged_item exception, or uncommissioned), wait — right now #3 (allIds[2]) is STILL pending!
  // Let's classify allIds[2] as wrong_item OR uncommissioned_extra -> Wait: we already put index 4 as wrong_item. Let's mark allIds[2] as uncommissioned_extra OR assign allIds[2]? No, if 3rd tee is SHORT, then allIds[2] shouldn't exist OR allIds[2] was another SKU/extra!
  // Let's mark allIds[2] as uncommissioned_extra ("Extra unrelated scarf"), so ZERO unidentified pending items remain in package!
  const revAfterWrong = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!.revision;
  await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: revAfterWrong,
      mode: "uncommissioned_extra",
      item_ids: [allIds[2]!],
      note: "Unordered scarf in parcel",
    },
    "POST",
    200,
  );

  // NOW SKU-level shortage confirmation on the 3rd missing tee IS allowed!
  const shortRes = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/exceptions`,
    {
      exception_type: "shortage_confirmed",
      scope_level: "sku_level",
      order_id: ordTarget.orderId,
      expected_qty: 3,
      actual_qty: 2,
      note: "Verified all 5 physical units in parcel; 1 black tee is missing",
    },
    "POST",
    201,
  );
  assert.equal(shortRes.body.exception_type, "shortage_confirmed");
  assert(shortRes.body.ticket_no.startsWith("EXC-"));

  // Resolve exception
  const resExc = await supportClient.fetch(
    `/staff/receiving/exceptions/${shortRes.body.id}/resolve`,
    { note: "Customer notified of confirmed 1-piece shortage" },
    "POST",
    200,
  );
  assert.equal(resExc.body.status, "resolved");
});

test("T42-5: Real print job & readback gate, partial-arrival anti-fabrication, void reset, warehouse scope & portal-routes parity", async () => {
  const ord5 = await createPaidOrderForCustomer(custAOrgId, custAUserId, 5);
  const track5 = `STO42RB${Date.now().toString().slice(-6)}`;
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: track5, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [ord5.orderId] },
    "POST",
    201,
  );
  const outerPhoto = await receiverA.uploadPhoto("intake_outer");
  const pkgRes = await receiverA.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whAId,
      tracking_no: track5,
      carrier_code: carrierCode,
      location_id: locRecAId,
      outer_condition: "intact",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    201,
  );
  const unp = await receiverA.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    {
      revision: pkgRes.body.revision,
      batch_units: { quantity: 5, location_id: locPostAId },
      complete_unpack: true,
    },
    "POST",
    201,
  );
  const itemRows = unp.body.items as Array<{ id: string; code: string }>;
  const itemIds = itemRows.map((i) => i.id);
  const itemCodes = itemRows.map((i) => i.code);

  // Batch identify all 5 with require_label_readback = true and auto_create_print_job = true
  const identified = await receiverA.fetch(
    `/staff/packages/${pkgRes.body.id}/identify`,
    {
      revision: unp.body.revision,
      mode: "same_scope_batch",
      item_ids: itemIds,
      order_line_id: ord5.orderLineId,
      require_label_readback: true,
      auto_create_print_job: true,
      print_mode: "browser_pdf",
    },
    "POST",
    200,
  );
  const jobId = String(identified.body.print_job.job.id);
  const jobItems = identified.body.print_job.items as Array<{ id: string; target_id: string; entity_code: string }>;
  assert.equal(jobItems.length, 5);

  // BEFORE readback: order MUST stay awaiting_samples with 0 inspection_tasks!
  assert.equal(identified.body.order_state, "awaiting_samples");
  const preReadbackTasks = (
    await pool.query(`SELECT 1 FROM inspection_tasks WHERE order_line_id = $1`, [ord5.orderLineId])
  ).rowCount;
  assert.equal(preReadbackTasks, 0, "Inspection tasks MUST NOT be created before physical label readback!");

  // TEST-* readback MUST fail 422
  await receiverA.fetch(
    "/staff/receiving/readback",
    { print_job_id: jobId, scanned_codes: [`TEST-${itemCodes[0]}`] },
    "POST",
    422,
  );

  // Wrong code readback MUST fail 409 LABEL_READBACK_MISMATCH
  const wrongScanErr = await receiverA.fetch(
    "/staff/receiving/readback",
    { print_job_id: jobId, scanned_codes: ["S999999"] },
    "POST",
    409,
  );
  assert.equal(wrongScanErr.body.error.code, "LABEL_READBACK_MISMATCH");

  // Partial readback (3 of 5) NEVER fakes 5/5 completion: order stays awaiting_samples!
  const firstReadback={ print_job_id: jobId, scanned_codes: itemCodes.slice(0, 3) };
  const key = randomUUID();
  const countMismatch = async () => (await pool.query<{ n:number }>(`SELECT count(*)::int AS n FROM receiving_scan_events
    WHERE outcome='readback_mismatch' AND detail->>'print_job_id'=$1`, [jobId])).rows[0]!.n;
  const beforeContention = await countMismatch();
  for (const statement of [
    "SELECT id FROM label_print_job_items WHERE id=$1 FOR UPDATE",
    "SELECT id FROM warehouse_items WHERE id=$1 FOR UPDATE",
  ]) {
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(statement, [statement.includes("label_print") ? jobItems[0]!.id : itemIds[0]]);
      const busy = await receiverA.fetch("/staff/receiving/readback", firstReadback, "POST", 409, key);
      assert.equal(busy.body.error.code, "VERSION_CONFLICT");
    } finally {
      try { await blocker.query("ROLLBACK"); } finally { blocker.release(); }
    }
    assert.equal(await countMismatch(), beforeContention, "Contention is not a wrong barcode.");
    const {rows:[unverified]} = await pool.query("SELECT label_readback_verified_at FROM warehouse_items WHERE id=$1", [itemIds[0]]);
    assert.equal(unverified.label_readback_verified_at, null);
  }
  await receiverA.fetch(
    "/staff/receiving/readback",
    firstReadback,
    "POST",
    200,
    key,
  );
  const ordMid = (await pool.query(`SELECT state FROM orders WHERE id = $1`, [ord5.orderId])).rows[0]!;
  assert.equal(ordMid.state, "awaiting_samples", "3/5 readback must NOT fake 5/5 queued transition");

  // Readback remaining 2 -> ALL 5 readback_verified -> order AUTOMATICALLY transitions to queued with 5 inspection_tasks!
  await receiverA.fetch(
    "/staff/receiving/readback",
    { print_job_id: jobId, scanned_codes: itemCodes.slice(3, 5) },
    "POST",
    200,
  );
  const ordFinal = (await pool.query(`SELECT state FROM orders WHERE id = $1`, [ord5.orderId])).rows[0]!;
  assert.equal(ordFinal.state, "queued");
  const finalTaskCount = (
    await pool.query(`SELECT count(*)::int AS n FROM inspection_tasks WHERE order_line_id = $1`, [ord5.orderLineId])
  ).rows[0]!.n;
  assert.equal(finalTaskCount, 5);

  // Voiding a sticker resets label_readback_verified_at on warehouse_items
  const targetJobItem = jobItems.find((ji) => ji.target_id === itemIds[0]) ?? jobItems[0]!;
  await receiverA.fetch(
    `/staff/print-jobs/items/${targetJobItem.id}/void`,
    { reason: "Sticker peeled off and needs reprint", quarantine: false },
    "POST",
    200,
  );
  const afterVoidItem = (
    await pool.query(`SELECT label_readback_verified_at, label_readback_required FROM warehouse_items WHERE id = $1`, [targetJobItem.target_id])
  ).rows[0]!;
  assert.equal(afterVoidItem.label_readback_verified_at, null);
  assert.equal(afterVoidItem.label_readback_required, true);
  for (const [route, body] of [
    ["/staff/receiving/readback", {package_id:pkgRes.body.id,scanned_codes:[targetJobItem.entity_code]}],
    ["/staff/labels/verify-readback", {expected_code:targetJobItem.entity_code,scanned_code:targetJobItem.entity_code}],
  ] as const) {
    const invalid = await receiverA.fetch(route, body, "POST", 409);
    assert.equal(invalid.body.error.code, "LABEL_READBACK_MISMATCH");
    const {rows:[voided]} = await pool.query("SELECT label_readback_verified_at FROM warehouse_items WHERE id=$1",
      [targetJobItem.target_id]);
    assert.equal(voided.label_readback_verified_at, null, "A voided sticker must not be reinstated by a different readback entry.");
  }

  // Warehouse scope isolation: receiverB (whB) CANNOT read/unpack/identify whA package!
  await receiverB.fetch(`/staff/packages/${pkgRes.body.id}/identify`, undefined, "GET", 403);
  await receiverB.fetch(
    `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
    { revision: unp.body.revision, batch_units: { quantity: 1, location_id: locRecBId } },
    "POST",
    403,
  );

  // i18n error localization & portal-routes / staffTabs exact parity
  assert.notEqual(localizeErrorCode("UNIDENTIFIED_ITEMS_REMAINING", "zh-CN"), "error.UNIDENTIFIED_ITEMS_REMAINING");
  assert.notEqual(localizeErrorCode("OVERAGE_EXCEEDS_DECLARED_QTY", "en-US"), "error.OVERAGE_EXCEEDS_DECLARED_QTY");
  assert.equal(resolvePortalRoute("/wh/receiving")?.view, "warehouse-receiving");
  assert.equal(resolvePortalRoute("/wh/identify")?.view, "warehouse-identify");
  assert(staffTabs("warehouse", ["receiver"]).some(([p]) => p === "/wh/receiving"));
  assert(staffTabs("warehouse", ["receiver"]).some(([p]) => p === "/wh/identify"));
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);
  assert(whAdminA);
});

test("T42-7: an accepted wait needs final parcel intake and explicit clearance of tracking still pending", async () => {
  for (const clearAt of ["before", "half_unpacked", "after"] as const) {
    const {orderId,orderLineId}=await createPaidOrderForCustomer(custAOrgId,custAUserId,1);
    const route=`/orders/${orderId}`;
    const track = [`YT42-${randomUUID().slice(0,12)}`, `YT42-${randomUUID().slice(0,12)}`];
    const {body:context} = await customerAClient.fetch(route+"/send-items");
    await customerAClient.fetch(route+"/send-items/preferences",{
      batch_delivery_mode:"wait_for_all",allow_partial_batch_inspection:false,confirm_batch_choice:true,
      expected_batch_choice_revision:context.preferences.batch_choice_revision,tracking_pending_declared:true,
    });
    await customerAClient.fetch(route+"/parcels",{parcels:track.map(tracking_no=>({
      tracking_no,carrier_code:carrierCode,address_id:warehouseAddressId,
    }))},"POST",201);
    assert.equal((await customerAClient.fetch(route+"/send-items")).body.preferences.tracking_pending_declared,true,
      "Registering some parcels does not attest that no tracking remains outstanding.");
    const checkIn=async (n:number)=>(await receiverA.fetch("/staff/receiving/check-in",{
      warehouse_id:whAId,tracking_no:track[n],carrier_code:carrierCode,location_id:locRecAId,
      outer_condition:"intact",outer_media_ids:[await receiverA.uploadPhoto("intake_outer")],
    },"POST",201)).body;
    const first=await checkIn(0);
    const firstUnpack=(await receiverA.fetch(`/staff/receiving/packages/${first.id}/unpack`,{
      revision:first.revision,batch_units:{quantity:1,location_id:locPostAId},complete_unpack:true,
    },"POST",201)).body;
    const identified=(await receiverA.fetch(`/staff/packages/${first.id}/identify`,{
      revision:firstUnpack.revision,mode:"single_item",item_ids:[firstUnpack.items[0].id],
      order_line_id:orderLineId,auto_create_print_job:true,require_label_readback:true,
    },"POST",200)).body;
    await receiverA.fetch("/staff/receiving/readback",{
      print_job_id:identified.print_job.job.id,scanned_codes:[firstUnpack.items[0].code],
    },"POST",200);
    const counts=async()=>(await pool.query(`SELECT o.state,(SELECT count(*)::int FROM inspection_tasks t
      WHERE t.order_line_id=$2 AND t.state<>'VOID') AS tasks FROM orders o WHERE o.id=$1`,[orderId,orderLineId])).rows[0];
    const clear=async(key?:string)=>customerAClient.fetch(route+"/send-items/preferences",
      {tracking_pending_declared:false},"POST",200,key);
    assert.deepEqual(await counts(),{state:"awaiting_samples",tasks:0});
    if (clearAt==="before") await clear();
    const last=await checkIn(1);
    assert.deepEqual(await counts(),{state:"awaiting_samples",tasks:0},"An outer scan is not final parcel intake.");
    const {body:half}=await receiverA.fetch(`/staff/receiving/packages/${last.id}/unpack`,{
      revision:last.revision,batch_units:{quantity:1,location_id:locPostAId},complete_unpack:false,
    },"POST",201);
    assert.equal(half.unpack_status,"in_progress");
    assert.equal(half.physical_units_created,1);
    if (clearAt==="half_unpacked") await clear();
    assert.deepEqual(await counts(),{state:"awaiting_samples",tasks:0},
      "A positive quantity in a half-unpacked carton is not a completed receipt.");
    const unpackKey=randomUUID();
    const finish={revision:half.revision,complete_unpack:true};
    const replay=()=>receiverA.fetch(`/staff/receiving/packages/${last.id}/unpack`,finish,"POST",201,unpackKey);
    await replay();
    if (clearAt==="after") {
      assert.deepEqual(await counts(),{state:"awaiting_samples",tasks:0});
      const key=randomUUID();
      await clear(key);
      await clear(key);
    }
    await replay();
    assert.deepEqual(await counts(),{state:"queued",tasks:1},"The actual last gate should re-evaluate the order exactly once.");
  }
});

test("T42-6: Audit P1 regression locks (cross-org extra order_id, readback reset/package-mode/scope, auto-bin WH isolation, shortage unpack & block scope)", async () => {
  const ordA = await createPaidOrderForCustomer(custAOrgId, custAUserId, 2);
  const ordB = await createPaidOrderForCustomer(custBOrgId, custBUserId, 1);

  // 1) Auto-bin check-in in Warehouse B WITHOUT location_id MUST pick Warehouse B bin and set warehouse_id = whBId
  const trackWhB = `SF42WHB${Date.now().toString().slice(-6)}`;
  const photoB = await receiverB.uploadPhoto("intake_outer");
  const pkgBRes = await receiverB.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: whBId,
      tracking_no: trackWhB,
      carrier_code: carrierCode,
      outer_condition: "intact",
      condition_note: "Unmatched whB parcel auto-routed without location_id",
      outer_media_ids: [photoB],
    },
    "POST",
    201,
  );
  assert.equal(pkgBRes.body.warehouse_id, whBId, "Warehouse B check-in without location_id must bind whBId");
  const {rows:[localBin]}=await pool.query(`SELECT p.location_id,sl.warehouse_id FROM packages p
    LEFT JOIN storage_locations sl ON sl.id=p.location_id WHERE p.id=$1`,[pkgBRes.body.id]);
  assert(localBin?.location_id===null || localBin?.warehouse_id===whBId,
    "An unassigned unmatched parcel must not claim Warehouse A's open bin.");

  // 2) Cross-org order_id MUST fail 404 in uncommissioned_extra + pending item readback blocked 409 + unassign/reprint reset readback
  const trackA1 = `YTO42REG1${Date.now().toString().slice(-6)}`;
  const trackA2 = `YTO42REG2${Date.now().toString().slice(-6)}`;
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: trackA1, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [ordA.orderId] },
    "POST",
    201,
  );
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: trackA2, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [ordA.orderId] },
    "POST",
    201,
  );

  const photoA1 = await receiverA.uploadPhoto("intake_outer");
  const pkgA1 = await receiverA.fetch(
    "/staff/receiving/check-in",
    { warehouse_id: whAId, tracking_no: trackA1, carrier_code: carrierCode, location_id: locRecAId, outer_media_ids: [photoA1] },
    "POST",
    201,
  );
  const photoA2 = await receiverA.uploadPhoto("intake_outer");
  const pkgA2 = await receiverA.fetch(
    "/staff/receiving/check-in",
    { warehouse_id: whAId, tracking_no: trackA2, carrier_code: carrierCode, location_id: locRecAId, outer_media_ids: [photoA2] },
    "POST",
    201,
  );

  // Partial unpack pkgA1 (unpack_status stays in_progress, 2 pending items)
  const unp1 = await receiverA.fetch(
    `/staff/receiving/packages/${pkgA1.body.id}/unpack`,
    { revision: pkgA1.body.revision, batch_units: { quantity: 4, location_id: locPostAId }, complete_unpack: false },
    "POST",
    201,
  );
  const units = unp1.body.items as Array<{ id: string; code: string }>;

  // Pending item CANNOT pass package_id readback verification (409)
  await receiverA.fetch(
    "/staff/receiving/readback",
    { package_id: pkgA1.body.id, scanned_codes: [units[0]!.code] },
    "POST",
    409,
  );

  // Cross-org order_id on uncommissioned_extra MUST be rejected (404)
  await receiverA.fetch(
    `/staff/packages/${pkgA1.body.id}/identify`,
    {
      revision: unp1.body.revision,
      mode: "uncommissioned_extra",
      item_ids: [units[0]!.id],
      order_id: ordB.orderId,
      note: "Cross org reference test",
    },
    "POST",
    404,
  );

  // Identify unit 0 for ordA + auto print job, then test failed print job readback block, reprint clear, unassign clear, & cross-warehouse verify block
  const idOne = await receiverA.fetch(
    `/staff/packages/${pkgA1.body.id}/identify`,
    {
      revision: unp1.body.revision,
      mode: "same_scope_batch",
      item_ids: [units[0]!.id],
      order_line_id: ordA.orderLineId,
      require_label_readback: true,
      auto_create_print_job: true,
    },
    "POST",
    200,
  );
  const job1Id = String(idOne.body.print_job.job.id);
  const job1ItemId = String(idOne.body.print_job.items[0].id);

  // Mark job1Item failed via bridge ack -> package_id readback MUST reject 409
  await receiverA.fetch(
    `/staff/print-jobs/${job1Id}/bridge-ack`,
    { items: [{ job_item_id: job1ItemId, status: "failed", error_code: "PAPER_OUT" }] },
    "POST",
    200,
  );
  await receiverA.fetch(
    "/staff/receiving/readback",
    { package_id: pkgA1.body.id, scanned_codes: [units[0]!.code] },
    "POST",
    409,
  );

  // Reprint creates active job2 -> verify readback on job2 -> supersede with job3 reprint -> verify readback flags reset!
  const job2 = await receiverA.fetch(
    "/staff/print-jobs",
    {
      label_type: "item",
      target_ids: [units[0]!.id],
      warehouse_id: whAId,
      print_mode: "browser_pdf",
      allow_fallback: true,
      reprint_reason: "Retry after paper out",
    },
    "POST",
    201,
  );
  await receiverA.fetch(
    "/staff/receiving/readback",
    { package_id: pkgA1.body.id, scanned_codes: [units[0]!.code] },
    "POST",
    200,
  );
  const verifiedRow = (
    await pool.query(`SELECT label_readback_verified_at, label_readback_job_id FROM warehouse_items WHERE id = $1`, [units[0]!.id])
  ).rows[0]!;
  assert(verifiedRow.label_readback_verified_at);
  assert.equal(verifiedRow.label_readback_job_id, job2.body.job.id);

  // Cross-warehouse readback via legacy /staff/labels/verify MUST be rejected 403 for whB staff!
  await receiverB.fetch(
    "/staff/labels/verify",
    { expected_code: units[0]!.code, scanned_code: units[0]!.code },
    "POST",
    403,
  );
  await receiverB.fetch(
    "/staff/labels/verify",
    { expected_code: pkgA1.body.code, scanned_code: pkgA1.body.code },
    "POST",
    403,
  );

  // Reprint job3 supersedes job2 -> MUST clear item readback_verified_at!
  await receiverA.fetch(
    "/staff/print-jobs",
    {
      label_type: "item",
      target_ids: [units[0]!.id],
      warehouse_id: whAId,
      print_mode: "browser_pdf",
      allow_fallback: true,
      reprint_reason: "Damaged thermal sticker",
    },
    "POST",
    201,
  );
  const afterSuperseded = (
    await pool.query(`SELECT label_readback_verified_at, label_readback_required FROM warehouse_items WHERE id = $1`, [units[0]!.id])
  ).rows[0]!;
  assert.equal(afterSuperseded.label_readback_verified_at, null);
  assert.equal(afterSuperseded.label_readback_required, true);

  // Verify again, then unassign unit 0 -> MUST clear label_readback_verified_at / _by / _job_id!
  await receiverA.fetch(
    "/staff/receiving/readback",
    { package_id: pkgA1.body.id, scanned_codes: [units[0]!.code] },
    "POST",
    200,
  );
  const curItemRev = (await pool.query(`SELECT revision FROM warehouse_items WHERE id = $1`, [units[0]!.id])).rows[0]!.revision;
  await receiverA.fetch(
    `/staff/items/${units[0]!.id}/unassign`,
    { revision: curItemRev, reason: "Re-verify unassign clears readback metadata" },
    "POST",
    200,
  );
  const afterUnassign = (
    await pool.query(`SELECT label_readback_verified_at, label_readback_verified_by, label_readback_job_id FROM warehouse_items WHERE id = $1`, [units[0]!.id])
  ).rows[0]!;
  assert.equal(afterUnassign.label_readback_verified_at, null);
  assert.equal(afterUnassign.label_readback_verified_by, null);
  assert.equal(afterUnassign.label_readback_job_id, null);

  // 3) Create two wrong_item batches on ordA + check premature SKU-level shortage while pkgA1 or pkgA2 unpack incomplete!
  let curPkgRev = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgA1.body.id])).rows[0]!.revision;
  const wrong1 = await receiverA.fetch(
    `/staff/packages/${pkgA1.body.id}/identify`,
    { revision: curPkgRev, mode: "wrong_item_exception", item_ids: [units[1]!.id], order_id: ordA.orderId, note: "First wrong SKU batch" },
    "POST",
    200,
  );
  curPkgRev = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgA1.body.id])).rows[0]!.revision;
  const wrong2 = await receiverA.fetch(
    `/staff/packages/${pkgA1.body.id}/identify`,
    { revision: curPkgRev, mode: "wrong_item_exception", item_ids: [units[2]!.id], order_id: ordA.orderId, note: "Second wrong SKU batch" },
    "POST",
    200,
  );
  curPkgRev = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgA1.body.id])).rows[0]!.revision;
  await receiverA.fetch(
    `/staff/packages/${pkgA1.body.id}/identify`,
    { revision: curPkgRev, mode: "uncommissioned_extra", item_ids: [units[0]!.id, units[3]!.id], note: "Extra non-commissioned samples" },
    "POST",
    200,
  );

  // Even with ZERO pending items left in pkgA1, pkgA1 unpack_status is still 'in_progress' -> shortage_confirmed MUST fail 409!
  await receiverA.fetch(
    `/staff/receiving/packages/${pkgA1.body.id}/exceptions`,
    {
      exception_type: "shortage_confirmed",
      scope_level: "sku_level",
      order_line_id: ordA.orderLineId,
      note: "Attempt shortage before contents_mapped",
    },
    "POST",
    409,
  );

  // Complete unpacking pkgA1 (`contents_mapped`), while pkgA2 is still `pending` -> order_line_id shortage STILL fails 409!
  curPkgRev = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgA1.body.id])).rows[0]!.revision;
  await receiverA.fetch(
    `/staff/receiving/packages/${pkgA1.body.id}/unpack`,
    { revision: curPkgRev, complete_unpack: true },
    "POST",
    201,
  );
  await receiverA.fetch(
    `/staff/receiving/packages/${pkgA1.body.id}/exceptions`,
    {
      exception_type: "shortage_confirmed",
      scope_level: "sku_level",
      order_line_id: ordA.orderLineId,
      note: "Attempt shortage while pkgA2 still pending",
    },
    "POST",
    409,
  );

  // Also test pkgA2 unpacks cleanly (empty_parcel_confirmed), then shortage succeeds!
  await receiverA.fetch(
    `/staff/receiving/packages/${pkgA2.body.id}/unpack`,
    { revision: pkgA2.body.revision, complete_unpack: true, empty_parcel_confirmed: true },
    "POST",
    201,
  );
  await receiverA.fetch(
    `/staff/receiving/packages/${pkgA1.body.id}/exceptions`,
    {
      exception_type: "shortage_confirmed",
      scope_level: "sku_level",
      order_line_id: ordA.orderLineId,
      note: "All order parcels unpacked; SKU shortage confirmed",
    },
    "POST",
    201,
  );

  // Resolving wrong1 clears ONLY `wrong_item:<batch1>`, keeping `wrong_item:<batch2>` active!
  await supportClient.fetch(
    `/staff/receiving/exceptions/${wrong1.body.exception.id}/resolve`,
    { note: "First wrong item batch resolved", resolve_order_blocks: true },
    "POST",
    200,
  );
  const openBlocks = (
    await pool.query<{ object_key: string }>(
      `SELECT object_key FROM order_blocks WHERE order_id = $1 AND reason = 'identity_mismatch' AND resolved_at IS NULL`,
      [ordA.orderId],
    )
  ).rows;
  assert.equal(openBlocks.length, 1);
  assert.equal(openBlocks[0]!.object_key, `wrong_item:${wrong2.body.batch_id}`);
});

async function lateTestParcel(args:{orderId?:string;late?:boolean;legacy?:Client;operator?:Client}={}) {
  const tracking_no="YT42"+randomUUID().replaceAll("-","").slice(0,14).toUpperCase();
  const {body:advice}=await customerAClient.fetch("/me/parcels",{
    tracking_no,address_id:warehouseAddressId,carrier_code:carrierCode,order_ids:args.orderId?[args.orderId]:[],
    ...(args.late?{late_comparison_order_id:args.orderId}:{}),
  },"POST",201);
  const receiver=args.legacy??args.operator??receiverA;
  const outer_media_ids=[await receiver.uploadPhoto("intake_outer")];
  if(args.legacy) {
    const {rows:[bin]}=await pool.query("select id from storage_locations where code='R-01' and warehouse_id is null");
    assert(bin);
    return (await receiver.fetch("/staff/intake/check-in",{
      tracking_no,advice_id:advice.id,carrier_code:carrierCode,outer_media_ids,location_id:bin.id,
    },"POST",201)).body;
  }
  return (await receiver.fetch("/staff/receiving/check-in",{
    tracking_no,carrier_code:carrierCode,outer_media_ids,warehouse_id:whAId,
    location_id:args.late?locQuarAId:locRecAId,
  },"POST",201)).body;
}

async function intakeEvidence(id:string) {
  const {rows:[facts]}=await pool.query(`select p.state,p.revision,p.received_quantity,p.unpack_status,
    p.location_id,p.warehouse_id,
    (select count(*)::int from warehouse_items w where w.package_id=p.id) units,
    (select count(*)::int from audit_events a where a.entity_type='packages' and a.entity_id=p.id) audits,
    (select count(*)::int from storage_events se where se.package_id=p.id or se.item_id in
      (select w.id from warehouse_items w where w.package_id=p.id)) moves
    from packages p where p.id=$1`,[id]);
  return facts;
}

function oldIntakeItem(location_id:string) {
  return {location_id,code:"S-"+randomUUID().slice(0,8).toUpperCase()};
}

test("T42-8: the manual unpack desk preserves warehouse scope, stock and an unscoped historical receipt",async()=>{
  const multi=(await createStaffAccount("warehouse_admin","w42-both",[whAId,whBId])).client;
  const pkg=await lateTestParcel();
  const path=`/staff/packages/${pkg.id}/items`;
  const before=await intakeEvidence(pkg.id);
  assert.equal(before.warehouse_id,whAId);
  const local=oldIntakeItem(locPostAId),other=oldIntakeItem(locRecBId);
  const localRequest={revision:pkg.revision,items:[local]};
  const mixed={revision:pkg.revision,items:[local,other]};
  const outside=await receiverB.fetch(path,{revision:pkg.revision,items:[other]},"POST",403);
  assert.equal(outside.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  const wrongBin=await receiverA.fetch(path,mixed,"POST",403);
  assert.equal(wrongBin.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  const mismatch=await multi.fetch(path,mixed,"POST",422);
  assert.equal(mismatch.body.error.code,"WAREHOUSE_LOCATION_MISMATCH");
  await supportClient.fetch(path,localRequest,"POST",403);
  assert.deepEqual(await intakeEvidence(pkg.id),before);
  const key=randomUUID();
  const {body:saved}=await receiverA.fetch(path,localRequest,"POST",201,key);
  assert.equal(saved.item_ids.length,1);
  assert.equal(saved.revision,pkg.revision+1);
  assert.deepEqual((await receiverA.fetch(path,localRequest,"POST",201,key)).body,saved);
  assert.deepEqual(await intakeEvidence(pkg.id),{...before,units:1,received_quantity:1,
    revision:pkg.revision+1,unpack_status:"in_progress",audits:before.audits+1,moves:before.moves+1});

  // Migration 050 deliberately left parcels without an attributable warehouse
  // unbound. A scoped role cannot claim them just by choosing a local bin.
  const legacy=(await createStaffAccount("receiver","w42-legacy",null)).client;
  const archived=await lateTestParcel({legacy});
  const archivedPath=`/staff/packages/${archived.id}/items`;
  const oldFacts=await intakeEvidence(archived.id);
  assert.equal(oldFacts.warehouse_id,null);
  const noSource=await whAdminA.fetch(archivedPath,{revision:archived.revision,items:[oldIntakeItem(locPostAId)]},"POST",403);
  assert.equal(noSource.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.deepEqual(await intakeEvidence(archived.id),oldFacts);
  const {rows:[oldBin]}=await pool.query("select id from storage_locations where code='S-01' and warehouse_id is null");
  assert(oldBin);
  await legacy.fetch(archivedPath,{revision:archived.revision,items:[oldIntakeItem(oldBin.id)]},"POST",201);
  assert.equal((await intakeEvidence(archived.id)).unpack_status,"in_progress");

  for (const desk of ["/staff/desk","/staff/receiving/workbench"]) {
    const [same,otherDesk,unrestricted]=await Promise.all([
      receiverA.fetch(desk),receiverB.fetch(desk),legacy.fetch(desk),
    ]);
    assert(same.body.packages.some((p:{id:string})=>p.id===pkg.id));
    assert(!otherDesk.body.packages.some((p:{id:string})=>p.id===pkg.id));
    assert(!same.body.packages.some((p:{id:string})=>p.id===archived.id));
    assert(unrestricted.body.packages.some((p:{id:string})=>p.id===archived.id));
    assert(!otherDesk.body.locations.some((row:{id:string})=>row.id===locPostAId));
  }
  await receiverB.fetch(`/staff/packages/${pkg.id}`,undefined,"GET",403);
  await receiverB.fetch(`/staff/packages/${pkg.id}/identify`,undefined,"GET",403);
  const deskB=await receiverB.fetch("/staff/desk");
  assert(!deskB.body.items.some((item:{id:string})=>item.id===saved.item_ids[0]));

  // Finishing the existing count does not mint another unit. Both entry
  // points must reject a fresh mutation, but exact retries remain readable.
  const modern=`/staff/receiving/packages/${pkg.id}/unpack`;
  const finish={revision:saved.revision,complete_unpack:true},finishKey=randomUUID();
  const {body:done}=await receiverA.fetch(modern,finish,"POST",201,finishKey);
  assert.equal(done.unpack_status,"contents_mapped");
  assert.equal(done.physical_units_created,0);
  const finalFacts=async()=>({
    ...await intakeEvidence(pkg.id),
    mappedAt:(await pool.query("select contents_mapped_at::text mapped from packages where id=$1",[pkg.id])).rows[0].mapped,
  });
  const sealed=await finalFacts();
  assert(sealed.mappedAt);
  assert.equal(sealed.units,1);
  assert.equal(sealed.received_quantity,1);
  assert.equal(sealed.revision,saved.revision+1);
  assert.deepEqual((await receiverA.fetch(modern,finish,"POST",201,finishKey)).body,done);
  assert.deepEqual((await receiverA.fetch(path,localRequest,"POST",201,key)).body,saved);
  for(const [route,request] of [
    [modern,{revision:sealed.revision,complete_unpack:true}],
    [modern,{revision:sealed.revision,batch_units:{quantity:1,location_id:locPostAId}}],
    [path,{revision:sealed.revision,items:[oldIntakeItem(locPostAId)]}],
  ] as const) {
    const refused=await receiverA.fetch(route,request,"POST",409);
    assert.equal(refused.body.error.code,"UNPACK_ALREADY_COMPLETED");
  }
  assert.deepEqual(await finalFacts(),sealed);
});

test("T42-9: a verified late comparison parcel returns to counting, never to the signed two-item group",async()=>{
  // An isolated, pre-cart paid order, using the seeded comparison offer.
  // Acceptance, the two receipts and the late review all use normal commands.
  const {rows:[offer]}=await pool.query(`select so.id,ot.category_id,ot.template_version_id,
      (sp.rules->>'package_cents')::int as cents,(sp.rules->>'business_days')::int as days
    from service_offers so join offer_templates ot on ot.offer_id=so.id
    join sku_prices sp on sp.offer_id=so.id where so.sku_code='apparel-compare-3' order by sp.version desc limit 1`);
  assert(offer?.cents>0 && offer.days>0);
  const orderId=randomUUID(),lineId=randomUUID(),dropped=randomUUID();
  const publicNo=`QW2612${String(Math.floor(10000+Math.random()*89999))}`;
  await pool.query(`insert into orders(id,public_no,org_id,created_by,state,paid_at,price_cents,currency,submission_snapshot)
    values($1,$2,$3,$4,'awaiting_samples',now(),$5,'USD',$6)`,[orderId,publicNo,custAOrgId,custAUserId,
    offer.cents,{lines:[{order_line_id:lineId,service_code:"compare",quantity:3,amount_cents:offer.cents,business_days:offer.days}]}]);
  await pool.query(`insert into order_lines(id,order_id,org_id,offer_id,category_id,template_version_id,quantity,options,attributes)
    values($1,$2,$3,$4,$5,$6,3,'{}','{}')`,[lineId,orderId,custAOrgId,offer.id,offer.category_id,offer.template_version_id]);
  await pool.query(`insert into expected_items(id,order_line_id,position,declared_fields)
    values ($1,$4,1,'{}'),($2,$4,2,'{}'),($3,$4,3,'{}')`,[randomUUID(),randomUUID(),dropped,lineId]);
  const early=await lateTestParcel({orderId});
  const {body:two}=await receiverA.fetch(`/staff/receiving/packages/${early.id}/unpack`,{
    revision:early.revision,batch_units:{quantity:2,location_id:locPostAId},complete_unpack:true,
  },"POST",201);
  const {body:identified}=await receiverA.fetch(`/staff/packages/${early.id}/identify`,{
    revision:two.revision,mode:"same_scope_batch",item_ids:two.items.map((i:{id:string})=>i.id),
    order_line_id:lineId,auto_create_print_job:true,require_label_readback:true,
  });
  await receiverA.fetch("/staff/receiving/readback",{
    print_job_id:identified.print_job.job.id,scanned_codes:two.items.map((i:{code:string})=>i.code),
  });
  const {body:converted}=await customerAClient.fetch(`/orders/${orderId}/convert-to-two`,{
    expected_item_id:dropped,reason:"Complete the comparison using only the two samples already received.",
  });
  assert.equal(converted.state,"queued");
  assert.equal(converted.dropped_expected_item_id,dropped);
  const signedScope=async()=>(await pool.query(`select o.state,o.submission_snapshot,s.id scope_id,
      l.quantity,e.in_scope,t.id task,t.state task_state,
      array(select assignment_id from group_members where group_id=t.group_id order by assignment_id) members
    from orders o join order_lines l on l.order_id=o.id join expected_items e on e.order_line_id=l.id
    join scope_revisions s on s.order_id=o.id and s.accepted_at is not null
    join inspection_tasks t on t.order_line_id=l.id where o.id=$1 and e.id=$2 order by t.id`,[orderId,dropped])).rows;
  const before=await signedScope();
  assert.equal(before.length,1);
  assert.equal(before[0].scope_id,converted.scope_revision_id);
  assert.equal(before[0].in_scope,false);
  assert.equal(before[0].quantity,2);
  assert.equal(before[0].members.length,2);

  const late=await lateTestParcel({orderId,late:true});
  const held=await intakeEvidence(late.id);
  assert.equal(held.state,"quarantined");
  assert.equal(held.unpack_status,"quarantined");
  const path=`/staff/packages/${late.id}`;
  const review={revision:late.revision,reason:"Checked the late tracking number and original third position."};
  const denied=await receiverB.fetch(path+"/late-sample-review",review,"POST",403);
  assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.deepEqual(await intakeEvidence(late.id),held);
  const reviewKey=randomUUID(),countKey=randomUUID(),finishKey=randomUUID();
  const {body:released}=await receiverA.fetch(path+"/late-sample-review",review,"POST",200,reviewKey);
  const cleared=await intakeEvidence(late.id);
  assert.equal(cleared.state,"checked_in");
  assert.equal(cleared.unpack_status,"pending");
  assert.equal(cleared.units,0);
  assert.equal(cleared.location_id,locRecAId);

  // Restore ONLY the old status defect in this test database. The ticket,
  // accepted revision, movement and review audit must remain genuine.
  const {transaction}=await import("../packages/db");
  const {verifiedLateUnpackStatus}=await import("../packages/core/intake");
  const effective=(id:string)=>transaction(db=>verifiedLateUnpackStatus(db,id));
  const restoreHistoricalFlag=async(id:string,status:"pending"|"in_progress")=>{
    assert.equal((await pool.query(`update packages set unpack_status='quarantined'
      where id=$1 and state='checked_in' and unpack_status=$2`,[id,status])).rowCount,1);
  };
  await restoreHistoricalFlag(late.id,"pending");
  assert.equal(await effective(late.id),"pending");
  const count={revision:released.revision,items:[oldIntakeItem(locPostAId)]};
  const {body:counted}=await receiverA.fetch(path+"/items",count,"POST",201,countKey);
  assert.equal(counted.item_ids.length,1);
  assert.equal((await intakeEvidence(late.id)).unpack_status,"in_progress");
  await restoreHistoricalFlag(late.id,"in_progress");
  assert.equal(await effective(late.id),"in_progress");
  const modern=`/staff/receiving/packages/${late.id}/unpack`;
  const finish={revision:counted.revision,complete_unpack:true};
  const {body:finished}=await receiverA.fetch(modern,finish,"POST",201,finishKey);
  assert.equal(finished.physical_units_created,0);
  assert.equal(finished.unpack_status,"contents_mapped");
  assert.equal((await intakeEvidence(late.id)).units,1);
  assert.deepEqual(await signedScope(),before);

  const unrelated=await lateTestParcel();
  await restoreHistoricalFlag(unrelated.id,"pending");
  const unchanged=await intakeEvidence(unrelated.id);
  assert.equal(await effective(unrelated.id),null);
  const noProof=await receiverA.fetch(`/staff/packages/${unrelated.id}/items`,{
    revision:unrelated.revision,items:[oldIntakeItem(locPostAId)],
  },"POST",409);
  assert.equal(noProof.body.error.code,"PACKAGE_QUARANTINED");
  assert.deepEqual(await intakeEvidence(unrelated.id),unchanged);

  // Neither the unscoped demo bin nor A's quarantine may stand in for B.
  const tracking_no="YT42"+randomUUID().replaceAll("-","").slice(0,14).toUpperCase();
  const {body:advice}=await customerAClient.fetch("/me/parcels",{
    tracking_no,carrier_code:carrierCode,address_id:warehouseAddressId,order_ids:[orderId],late_comparison_order_id:orderId,
  },"POST",201);
  const auto=(client:Client,warehouse_id:string,status:number)=>client.uploadPhoto("intake_outer").then(photo=>
    client.fetch("/staff/receiving/check-in",{tracking_no,carrier_code:carrierCode,
      warehouse_id,outer_media_ids:[photo]},"POST",status));
  const missing=await auto(receiverB,whBId,422);
  assert.equal(missing.body.error.code,"QUARANTINE_LOCATION_REQUIRED");
  assert.equal((await pool.query("select id from packages where advice_id=$1",[advice.id])).rowCount,0);
  const {body:placed}=await auto(receiverA,whAId,201);
  const quarantined=await intakeEvidence(placed.id);
  assert.equal(quarantined.state,"quarantined");
  assert.equal(quarantined.location_id,locQuarAId);
  assert.equal(quarantined.warehouse_id,whAId);
  assert.deepEqual(await signedScope(),before);

  // All three receipts belong to the same staff identity and parcel. A new
  // session after reassignment must honor today's warehouse scope, while
  // returning to A must still yield the original receipts without new stock.
  const receipts=[
    [path+"/late-sample-review",review,reviewKey,200,released],
    [path+"/items",count,countKey,201,counted],
    [modern,finish,finishKey,201,finished],
  ] as const;
  const facts=async()=>({
    parcel:await intakeEvidence(late.id),
    ticket:(await pool.query(`select id,revision,state,details->>'warehouse_verified_at' verified,
        (select count(*) from ticket_events where ticket_id=k.id) messages,
        (select count(*)::int from outbox_events where type='ticket.reply'
          and payload->>'dedupe_key'='late-parcel-verified:'||k.id::text) replies
      from tickets k where k.order_id=$1 and k.details->>'package_id'=$2 and k.details->>'late_comparison_parcel'='true'`,[orderId,late.id])).rows,
    keys:(await pool.query(`select key,request_hash,created_at from idempotency_keys
      where key=any($1::text[]) order by key`,[[reviewKey,countKey,finishKey]])).rows,
  });
  const sealed=await facts();
  assert.equal(sealed.ticket.length,1);
  assert.equal(sealed.ticket[0].replies,1);
  assert.equal(sealed.keys.length,3);
  const replay=async(session:Client,allowed:boolean)=>{
    for(const [route,body,key,status,original] of receipts) {
      const result=await session.fetch(route,body,"POST",allowed?status:403,key);
      if(allowed) assert.deepEqual(result.body,original);
      else {
        assert.deepEqual(Object.keys(result.body),["error"]);
        assert.equal(result.body.error.code,"WAREHOUSE_SCOPE_DENIED");
      }
    }
    assert.deepEqual(await facts(),sealed);
    assert.deepEqual(await signedScope(),before);
  };
  await replay(receiverA,true);
  const changed=await receiverA.fetch(modern,{...finish,revision:finish.revision+1},"POST",409,finishKey);
  assert.equal(changed.body.error.code,"IDEMPOTENCY_CONFLICT");
  await receiverA.fetch(modern,{...finish,revision:0},"POST",422,finishKey);
  const reassign=async(from:string,to:string)=>{
    const updated=await pool.query(`update staff_profiles set allowed_warehouse_ids=array[$2::text]
      where user_id=$1 and allowed_warehouse_ids=array[$3::text] returning work_email::text email`,[receiverAId,to,from]);
    assert.equal(updated.rowCount,1);
    const email=`w42-rec-a-${receiverAId.slice(0,8)}@qcw.test`;
    assert.equal(updated.rows[0].email,email);
    const current=new Client();
    await current.loginEmail(email);
    return current;
  };
  // Wait for the actual synthetic transaction, not a guessed interval. Sign
  // out normally while a read of the old receipt is queued behind each lock.
  const logoutDuringRetry=async(session:Client,barrier:"key"|"parcel")=>{
    const [route,body,key]=barrier==="key"?receipts[1]:receipts[2];
    const blocker=await pool.connect();
    let pending:ReturnType<Client["fetch"]>|undefined;
    try {
      await blocker.query("begin");
      if(barrier==="key") {
        const {lock}=await import("../packages/core/common");
        await lock(blocker,receiverAId+":POST:"+route+":"+key);
      } else {
        assert.equal((await blocker.query("select id from packages where id=$1 for update",[late.id])).rowCount,1);
      }
      pending=session.fetch(route,body,"POST",401,key);
      // Defer assertion failures until after releasing the test barrier.
      void pending.catch(()=>{});
      let waiting=false;
      const deadline=Date.now()+5000;
      while(!waiting && Date.now()<deadline) {
        waiting=(await blocker.query(`select exists(
          select 1 from pg_locks b join pg_locks w on b.locktype=w.locktype and
            (b.transactionid=w.transactionid or (b.database=w.database and b.classid=w.classid
              and b.objid=w.objid and b.objsubid=w.objsubid))
          where b.pid=pg_backend_pid() and b.granted and not w.granted and b.locktype=$1
        ) waiting`,[barrier==="key"?"advisory":"transactionid"])).rows[0].waiting;
        if(!waiting) await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert(waiting,"Receipt retry must reach its "+barrier+" barrier.");
      assert.equal((await session.fetch("/auth/logout",{})).body.ok,true);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
    assert(pending);
    const result=await pending;
    assert.deepEqual(Object.keys(result.body),["error"]);
    assert.equal(result.body.error.code,"SIGN_IN_REQUIRED");
    assert.deepEqual(await facts(),sealed);
    assert.deepEqual(await signedScope(),before);
  };
  await logoutDuringRetry(receiverA,"key");
  await replay(await reassign(whAId,whBId),false);
  const restored=await reassign(whBId,whAId);
  await replay(restored,true);
  await logoutDuringRetry(restored,"parcel");
});

test("T42-10: WH-02 ties mislabel reports to the exact physical sticker and requires a new verified QR before closure", async () => {
  const {client:operator,userId:operatorId} = await createStaffAccount("warehouse_admin","w42-label-receipt",[whAId]);
  const order = await createPaidOrderForCustomer(custAOrgId, custAUserId, 3);
  const pkg = await lateTestParcel({orderId: order.orderId, operator});
  const other = await lateTestParcel({operator});
  const route = `/staff/receiving/packages/${pkg.id}`;
  const identify = `/staff/packages/${pkg.id}/identify`;
  const {body: unpacked} = await operator.fetch(route + "/unpack", {
    revision: pkg.revision, batch_units: {quantity: 2, location_id: locPostAId}, complete_unpack: true,
  }, "POST", 201);
  const [unit, peer] = unpacked.items;
  const {body: identified} = await operator.fetch(identify, {
    revision: unpacked.revision, mode: "same_scope_batch", item_ids: [unit.id,peer.id],
    order_line_id: order.orderLineId, require_label_readback: true, auto_create_print_job: true,
  });
  const job = identified.print_job;
  const sticker = job.items.find((i:{target_id:string}) => i.target_id === unit.id);
  const peerSticker = job.items.find((i:{target_id:string}) => i.target_id === peer.id);
  const readback = "/staff/receiving/readback";
  const scan = {package_id: pkg.id, print_job_id: job.job.id, scanned_codes: [unit.code,peer.code]};
  const wrongParcel = await operator.fetch(readback, {...scan, package_id: other.id}, "POST", 409);
  assert.equal(wrongParcel.body.error.code, "LABEL_READBACK_MISMATCH");
  await operator.fetch(readback, scan);
  const before = (await operator.fetch(identify)).body;
  const target = before.all_items.find((i:{id:string}) => i.id === unit.id);
  assert.equal(target.active_print_job_item_id, sticker.id);
  assert.equal(target.active_label_serial, sticker.label_serial);
  assert.equal(target.active_print_job_no, job.job.job_no);
  assert.equal(target.active_print_item_status, "readback_verified");
  const photo = await operator.uploadPhoto("label_photo");
  const report = {
    revision: before.parcel.revision, exception_type: "mislabelled_item", scope_level: "item_level",
    item_id: unit.id, print_job_item_id: sticker.id, note: "Size tag and sticker do not agree.", evidence_media_ids: [photo],
  };
  const casePath = route + "/exceptions";
  await operator.fetch(casePath, {...report, item_id: undefined}, "POST", 422);
  await operator.fetch(casePath, {...report, item_id: undefined, scope_level: "parcel_level"}, "POST", 422);
  const badTarget = await operator.fetch(casePath, {...report, print_job_item_id: peerSticker.id}, "POST", 409);
  assert.equal(badTarget.body.error.code, "RECEIVING_LABEL_TARGET_MISMATCH");
  const badPhoto = await operator.fetch(casePath, {...report, evidence_media_ids: [await operator.uploadPhoto("intake_open")]}, "POST", 409);
  assert.equal(badPhoto.body.error.code, "EVIDENCE_MISMATCH");
  assert.equal((await pool.query("SELECT package_id FROM media_assets WHERE id=$1", [photo])).rows[0].package_id, null);
  assert.deepEqual((await operator.fetch(identify)).body.all_items, before.all_items);
  const key = randomUUID();
  const {body: opened} = await operator.fetch(casePath, report, "POST", 201, key);
  assert.equal((await operator.fetch(casePath, report, "POST", 201, key)).body.id, opened.id);
  assert.equal(opened.order_id, order.orderId);
  assert.equal(opened.item_id, unit.id);
  assert.deepEqual(opened.evidence_media_ids, [photo]);
  const units = async () => (await pool.query(`SELECT w.label_readback_verified_at verified,w.label_readback_job_id job,
      w.label_readback_required required,li.status FROM warehouse_items w
      JOIN label_print_job_items li ON li.target_id=w.id AND li.job_id=$1
      WHERE w.package_id=$2 ORDER BY (w.id=$3) DESC`, [job.job.id,pkg.id,unit.id])).rows;
  const [reset, untouched] = await units();
  assert.deepEqual(reset, {verified:null,job:null,required:true,status:"voided"});
  assert(untouched.verified);
  assert.equal(untouched.status, "readback_verified");
  assert.equal(untouched.job, job.job.id);
  const close = `/staff/receiving/exceptions/${opened.id}/resolve`;
  const review = {note:"Checked the replacement sticker against the physical size tag."};
  await receiverB.fetch(close, review, "POST", 403);
  assert.equal((await operator.fetch(close, review, "POST", 409)).body.error.code, "RECEIVING_LABEL_RECHECK_REQUIRED");
  const {body: replacement} = await operator.fetch("/staff/print-jobs", {
    label_type:"item", target_ids:[unit.id], warehouse_id: whAId, print_mode:"browser_pdf",
    allow_fallback:true, reprint_reason:"Replace the incorrectly applied size label.",
  }, "POST", 201);
  const fresh = replacement.items[0];
  assert.notEqual(fresh.label_serial, sticker.label_serial);
  assert.equal(fresh.rendered_fields.qr_payload, fresh.label_serial);
  assert.equal(fresh.entity_code, unit.code);
  assert.equal(fresh.status, "awaiting_readback");
  // The browser PDF is not evidence that the sticker has been applied.
  await operator.fetch(close, review, "POST", 409);
  const newScan = {package_id:pkg.id,print_job_id:replacement.job.id};
  const oldCode = await operator.fetch(readback, {...newScan,scanned_codes:[unit.code]}, "POST", 409);
  assert.equal(oldCode.body.error.code, "MISLABEL_REPRINT_READBACK_REQUIRED");
  await operator.fetch(readback, {...newScan,scanned_codes:[sticker.label_serial]}, "POST", 409);
  await operator.fetch(readback, {package_id:pkg.id,scanned_codes:[unit.code]}, "POST", 409);
  assert.deepEqual((await units())[0], reset);
  const verifiedScan={...newScan,scanned_codes:[fresh.rendered_fields.qr_payload]};
  const readbackKey=randomUUID(), resolutionKey=randomUUID();
  const verified=(await operator.fetch(readback,verifiedScan,"POST",200,readbackKey)).body;
  const resolution=(await operator.fetch(close,review,"POST",200,resolutionKey)).body;
  assert.equal(resolution.status,"resolved");
  const {rows:[final]} = await pool.query(`SELECT w.label_readback_job_id, k.state,
      a.after->>'verified_print_job_id' AS verified_job
    FROM receiving_exceptions re JOIN warehouse_items w ON w.id=re.item_id JOIN tickets k ON k.id=re.ticket_id
    JOIN audit_events a ON a.entity_id=re.id AND a.action='resolve_receiving_exception' WHERE re.id=$1`, [opened.id]);
  assert.deepEqual(final, {label_readback_job_id: replacement.job.id, state:"resolved", verified_job: replacement.job.id});
  assert.deepEqual((await units())[1], untouched);
  const jobScan={print_job_id:job.job.id,scanned_codes:[peer.code]};
  const parcelScan={package_id:pkg.id,scanned_codes:[peer.code]};
  const jobKey=randomUUID(),parcelKey=randomUUID();
  const jobReceipt=(await operator.fetch(readback,jobScan,"POST",200,jobKey)).body;
  const parcelReceipt=(await operator.fetch(readback,parcelScan,"POST",200,parcelKey)).body;
  const receipts=[
    [readback,verifiedScan,readbackKey,verified],
    [readback,jobScan,jobKey,jobReceipt],
    [readback,parcelScan,parcelKey,parcelReceipt],
    [close,review,resolutionKey,resolution],
  ] as const;
  const history=()=>pool.query(`SELECT
    (SELECT count(*)::int FROM label_print_events WHERE job_id=ANY($1::uuid[])) label_events,
    (SELECT count(*)::int FROM receiving_scan_events WHERE package_id=$2 OR detail->>'print_job_id'=ANY($1::uuid[]::text[])) scan_events,
    (SELECT count(*)::int FROM audit_events WHERE entity_id=$3 AND action='resolve_receiving_exception') resolutions,
    (SELECT count(*)::int FROM idempotency_keys WHERE key=ANY($4::text[])) stored_receipts`,
    [[replacement.job.id,job.job.id],pkg.id,opened.id,[readbackKey,jobKey,parcelKey,resolutionKey]]).then(({rows})=>rows[0]);
  const historyBefore=await history();
  assert.equal(historyBefore.stored_receipts,4);
  assert.equal(historyBefore.resolutions,1);
  for (const [path,body,receiptKey,original] of receipts) {
    assert.deepEqual((await operator.fetch(path,body,"POST",200,receiptKey)).body,original);
  }
  const reassign=(warehouseId:string)=>pool.query("UPDATE staff_profiles SET allowed_warehouse_ids=ARRAY[$2::text] WHERE user_id=$1",[operatorId,warehouseId]);
  assert.equal((await reassign(whBId)).rowCount,1);
  try {
    for (const [path,body,receiptKey] of receipts) {
      const denied=await operator.fetch(path,body,"POST",403,receiptKey);
      assert.deepEqual(Object.keys(denied.body),["error"]);
      assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
    }
  } finally {
    assert.equal((await reassign(whAId)).rowCount,1);
  }
  for (const [path,body,receiptKey,original] of receipts) {
    assert.deepEqual((await operator.fetch(path,body,"POST",200,receiptKey)).body,original);
  }
  // Null historical attribution does not grant a scoped employee either
  // a fresh verification or a stored receipt. A parcel-backed job still
  // has a valid scope; job-only callers do not have that evidence.
  const setJobWarehouse=(warehouseId:string|null)=>pool.query(
    "UPDATE label_print_jobs SET warehouse_id=$2 WHERE id=$1",[job.job.id,warehouseId]);
  assert.equal((await setJobWarehouse(null)).rowCount,1);
  try {
    for (const requestKey of [jobKey,randomUUID()]) {
      const denied=await operator.fetch(readback,jobScan,"POST",403,requestKey);
      assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
    }
  } finally {
    assert.equal((await setJobWarehouse(whAId)).rowCount,1);
  }
  const {rows:[priorParcel]}=await pool.query("SELECT warehouse_id,location_id FROM packages WHERE id=$1",[pkg.id]);
  await pool.query("UPDATE packages SET warehouse_id=NULL,location_id=NULL WHERE id=$1",[pkg.id]);
  try {
    for (const requestKey of [parcelKey,randomUUID()]) {
      const denied=await operator.fetch(readback,parcelScan,"POST",403,requestKey);
      assert.equal(denied.body.error.code,"WAREHOUSE_SCOPE_DENIED");
    }
  } finally {
    await pool.query("UPDATE packages SET warehouse_id=$2,location_id=$3 WHERE id=$1",
      [pkg.id,priorParcel.warehouse_id,priorParcel.location_id]);
  }
  assert.deepEqual(await history(),historyBefore);
  // A mobile caller without a print row may report the one current live sticker.
  const {body: mobile} = await operator.fetch(casePath, {
    exception_type:"mislabelled_item", scope_level:"item_level", item_id:peer.id, note:"Incorrect label at second station.",
  }, "POST", 201);
  assert.equal(mobile.item_id, peer.id);
  assert.equal((await units())[1].status, "voided");
});

test("T42-11: WH-02 derives paid order from the selected line, isolates physical exceptions and only releases the confirmed case", async () => {
  const operator = whAdminA;
  const order = await createPaidOrderForCustomer(custAOrgId,custAUserId,3);
  const unrelated = await createPaidOrderForCustomer(custAOrgId,custAUserId,1);
  const pkg = await lateTestParcel({orderId:order.orderId,operator});
  const route = `/staff/receiving/packages/${pkg.id}`;
  const identify = `/staff/packages/${pkg.id}/identify`;
  const {body:unpacked} = await operator.fetch(route+"/unpack", {
    revision:pkg.revision, batch_units:{quantity:3,location_id:locPostAId,component_roles:["top"]}, complete_unpack:true,
  },"POST",201);
  const [first,second,third] = (await operator.fetch(identify)).body.physical_units;
  const wrong = {
    revision:unpacked.revision, mode:"wrong_item_exception", item_ids:[first.id],
    order_line_id:order.orderLineId, note:"Black jacket received in place of a blue coat.",
  };
  const unrelatedLine = await operator.fetch(identify,{...wrong,order_line_id:unrelated.orderLineId},"POST",409);
  assert.equal(unrelatedLine.body.error.code,"RECEIVING_EXCEPTION_SCOPE_MISMATCH");
  const {body:batch} = await operator.fetch(identify,wrong);
  assert.equal(batch.exception.order_id,order.orderId);
  assert.equal(batch.exception.item_id,first.id);
  assert.equal(batch.billing_unit_count,0);
  const endpoint = route+"/exceptions";
  const extra = {exception_type:"overage_uncommissioned",scope_level:"item_level",note:"Uncommissioned spare coat."};
  await operator.fetch(endpoint,extra,"POST",422);
  const {body:over} = await operator.fetch(endpoint,{...extra,item_id:second.id,order_line_id:order.orderLineId},"POST",201);
  assert.equal(over.order_id,order.orderId);
  assert.equal(over.actual_qty,1);
  assert.equal(over.customer_options.length,4);
  const desk = (await operator.fetch(identify)).body;
  const flags = (id:string) => desk.exceptions.find((x:{id:string}) => x.id===id);
  assert.equal(flags(batch.exception.id).can_resolve_order_block,true);
  assert.equal(flags(batch.exception.id).order_public_no,order.publicNo);
  assert.deepEqual(flags(batch.exception.id).affected_physical_units,[{id:first.id,code:first.code}]);
  assert.equal(flags(over.id).can_resolve_order_block,false);
  const facts = async () => (await pool.query(`SELECT re.status,k.state,b.id AS block_id,b.resolved_at IS NULL AS active,
      w.commission_state,(SELECT count(*)::int FROM order_line_item_links l WHERE l.item_id=w.id AND l.unlinked_at IS NULL) links
    FROM receiving_exceptions re JOIN tickets k ON k.id=re.ticket_id JOIN warehouse_items w ON w.id=re.item_id
    JOIN order_blocks b ON b.order_id=re.order_id AND b.object_key=$2 WHERE re.id=$1`,
    [batch.exception.id,"wrong_item:"+batch.batch_id])).rows[0];
  const before = await facts();
  assert.equal(before.commission_state,"wrong_item_hold");
  assert.equal(before.links,0);
  assert.equal(before.active,true);
  assert.equal(before.state,"waiting_customer");
  assert.equal((await pool.query("SELECT commission_state FROM warehouse_items WHERE id=$1", [second.id])).rows[0].commission_state,"extra_overage");
  const close = (id:string) => `/staff/receiving/exceptions/${id}/resolve`;
  const resolve = close(batch.exception.id);
  const note = "Verified the wrong coat with the customer; retain it for return.";
  const approval = {note,resolve_order_blocks:true};
  const unrelatedCase = await operator.fetch(close(over.id),approval,"POST",409);
  assert.equal(unrelatedCase.body.error.code,"RECEIVING_EXCEPTION_BLOCK_MISMATCH");
  for (const omission of [{note},{note,resolve_order_blocks:false}]) {
    const waiting = await operator.fetch(resolve,omission,"POST",409);
    assert.equal(waiting.body.error.code,"RECEIVING_EXCEPTION_BLOCK_CONFIRMATION_REQUIRED");
  }
  for (const placeholder of ["OK","仓库核实后已妥善处理"]) {
    const denied = await operator.fetch(resolve,{...approval,note:placeholder},"POST",422);
    assert.equal(denied.body.error.code,"RECEIVING_EXCEPTION_NOTE_REQUIRED");
  }
  assert.deepEqual(await facts(),before);
  const key = randomUUID();
  const resolved = await supportClient.fetch(resolve,approval,"POST",200,key);
  assert.equal(resolved.body.status,"resolved");
  assert.deepEqual((await supportClient.fetch(resolve,approval,"POST",200,key)).body,resolved.body);
  assert.deepEqual(await facts(),{...before,status:"resolved",state:"resolved",active:false});
  const {rows:proof} = await pool.query(`SELECT a.after->>'resolved_block_id' AS block_id,
      e.visibility,e.body FROM audit_events a JOIN ticket_events e ON e.ticket_id=$2 AND e.kind='state_change'
      WHERE a.action='resolve_receiving_exception' AND a.entity_id=$1`, [batch.exception.id,batch.exception.ticket_id]);
  assert.deepEqual(proof,[{block_id:before.block_id,visibility:"internal",body:note}]);
  assert.equal((await pool.query("SELECT id FROM order_blocks WHERE order_id=$1",[unrelated.orderId])).rowCount,0);

  const component = third.components[0];
  const damage = {exception_type:"damaged_item", scope_level:"item_level", note:"Torn fabric on removable component."};
  await operator.fetch(endpoint,damage,"POST",422);
  await operator.fetch(endpoint,{...damage,item_id:component.id,exception_type:"missing_component"},"POST",409);
  const {body:part} = await operator.fetch(endpoint,{...damage,item_id:component.id},"POST",201);
  assert.equal(part.item_id,component.id);
  const {rows:conditions} = await pool.query(`SELECT id,condition_state FROM warehouse_items
    WHERE id=ANY($1::uuid[]) ORDER BY (id=$2) DESC`,[[component.id,third.id],component.id]);
  assert.deepEqual(conditions,[{id:component.id,condition_state:"damaged"},{id:third.id,condition_state:"unchecked"}]);
  const blocked = await operator.fetch(identify,{...wrong,item_ids:[third.id],revision:part.package_revision},"POST",409);
  assert.equal(blocked.body.error.code,"RECEIVING_EXCEPTION_REVIEW_REQUIRED");
  const legacyBlocked=await operator.fetch(`/staff/items/${third.id}/assign`,{
    revision:third.revision,order_line_id:order.orderLineId,expected_item_id:order.expectedItemIds[0],
    evidence_ids:[await operator.uploadPhoto("label_photo")],
  },"POST",409);
  assert.equal(legacyBlocked.body.error.code,"RECEIVING_EXCEPTION_REVIEW_REQUIRED");
  assert.equal((await pool.query("SELECT id FROM inspection_tasks WHERE order_line_id=$1",[order.orderLineId])).rowCount,0);
});
