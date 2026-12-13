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
  async loginEmail(email: string, withMfa = false) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie && withMfa) {
      await pool.query(`UPDATE sessions SET mfa_at = now() WHERE token_hash = $1`, [sha256(cookie)]);
    } else if (cookie) {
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

let adminClient: Client;
let reviewerClient: Client;
let receiverA: Client;
let receiverB: Client;
let inspectorA: Client;
let customerAClient: Client;
let customerBClient: Client;

let adminId: string;
let inspectorAId: string;
let whAId: string;
let whBId: string;
let locRecAId: string;
let locPostAId: string;
let locRecBId: string;
let custAUserId: string;
let custAOrgId: string;
let custAEmail: string;
let custBUserId: string;
let custBOrgId: string;
let warehouseAddressId: string;
let inspectionOfferId: string;
let compareOfferId: string;
let apparelCatId: string;
let templateVersionId: string;
let compareTemplateVersionId: string;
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

async function createStaffAccount(
  roleName: string,
  prefix: string,
  allowedWarehouses: string[] | null,
): Promise<{ client: Client; userId: string }> {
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
  await c.loginEmail(email, true);
  return { client: c, userId };
}

async function confirmTestBatchChoice(orderId: string, mode: "independent_first" | "wait_for_all") {
  const route = `/orders/${orderId}/send-items`;
  const {body:before} = await customerAClient.fetch(route);
  const {body:updated} = await customerAClient.fetch(route+"/preferences", {
    batch_delivery_mode:mode,allow_partial_batch_inspection:mode==="independent_first",
    confirm_batch_choice:true,expected_batch_choice_revision:before.preferences.batch_choice_revision,
  });
  assert.equal(updated.batch_choice,mode);
  return updated;
}

async function checkInUnpackAndIdentify(params: {
  custClient: Client;
  recClient: Client;
  warehouseId: string;
  locRecId: string;
  locPostId: string;
  orderIds: string[];
  orderLineId: string;
  serviceGroupId?: string;
  skuBatches: Array<{ skuKey: string; qty: number; identifyCount?: number }>;
  beforeReadback?: (details: {jobId:string; codes:string[]}) => Promise<void>;
}) {
  const trackNo = `YT43${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;
  await params.custClient.fetch(
    "/me/parcels",
    {
      tracking_no: trackNo,
      address_id: warehouseAddressId,
      carrier_code: carrierCode,
      order_ids: params.orderIds,
    },
    "POST",
    201,
  );
  const outerPhoto = await params.recClient.uploadPhoto("intake_outer");
  const pkgRes = await params.recClient.fetch(
    "/staff/receiving/check-in",
    {
      warehouse_id: params.warehouseId,
      tracking_no: trackNo,
      carrier_code: carrierCode,
      location_id: params.locRecId,
      outer_condition: "intact",
      outer_media_ids: [outerPhoto],
    },
    "POST",
    201,
  );
  let curRev = Number(pkgRes.body.revision);
  const identifiedIds: string[] = [];
  const identifiedCodes: string[] = [];
  const allUnpackedIds: string[] = [];

  for (let i = 0; i < params.skuBatches.length; i++) {
    const sb = params.skuBatches[i]!;
    const isLast = i === params.skuBatches.length - 1;
    const unp = await params.recClient.fetch(
      `/staff/receiving/packages/${pkgRes.body.id}/unpack`,
      {
        revision: curRev,
        batch_units: { quantity: sb.qty, location_id: params.locPostId },
        complete_unpack: isLast,
      },
      "POST",
      201,
    );
    curRev = Number(unp.body.revision);
    const createdItems = unp.body.items as Array<{ id: string; code: string }>;
    for (const it of createdItems) allUnpackedIds.push(it.id);

    const toIdCount = sb.identifyCount ?? sb.qty;
    if (toIdCount > 0) {
      const slice = createdItems.slice(0, toIdCount);
      const sliceIds = slice.map((s) => s.id);
      const identified = await params.recClient.fetch(
        `/staff/packages/${pkgRes.body.id}/identify`,
        {
          revision: curRev,
          mode: "same_scope_batch",
          item_ids: sliceIds,
          order_line_id: params.orderLineId,
          ...(params.serviceGroupId ? { service_group_id: params.serviceGroupId } : {}),
          observed_attributes: { sku_code: sb.skuKey, sku_key: sb.skuKey },
          require_label_readback: true,
          auto_create_print_job: true,
        },
        "POST",
        200,
      );
      curRev = Number((await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgRes.body.id])).rows[0]!.revision);
      const jobId = String(identified.body.print_job.job.id);
      const sliceCodes = slice.map((s) => s.code);
      if (params.beforeReadback) await params.beforeReadback({jobId,codes:sliceCodes});
      await params.recClient.fetch(
        "/staff/receiving/readback",
        { print_job_id: jobId, scanned_codes: sliceCodes },
        "POST",
        200,
      );
      identifiedIds.push(...sliceIds);
      identifiedCodes.push(...sliceCodes);
    }
  }

  return {
    packageId: String(pkgRes.body.id),
    packageCode: String(pkgRes.body.code),
    allUnpackedIds,
    identifiedIds,
    identifiedCodes,
  };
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
  const adm = await createStaffAccount("super_admin", "w43-admin", null);
  adminClient = adm.client;
  adminId = adm.userId;
  reviewerClient = (await createStaffAccount("reviewer", "w43-rev", null)).client;

  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $3, '杭州波次43A仓', 'Hangzhou W43-A', 'active', true, true, true, true, $5),
            ($2, $4, '杭州波次43B仓', 'Hangzhou W43-B', 'active', true, true, true, true, $5)`,
    [whAId, whBId, `WH-W43A-${whAId.slice(0, 4)}`, `WH-W43B-${whBId.slice(0, 4)}`, adminId],
  );

  locRecAId = randomUUID();
  locPostAId = randomUUID();
  locRecBId = randomUUID();
  const suf = whAId.slice(0, 4).toUpperCase();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $4, 'receiving', 500, true, $7),
            ($2, $5, 'post_inspection', 500, true, $7),
            ($3, $6, 'receiving', 500, true, $8)`,
    [locRecAId, locPostAId, locRecBId, `W43A-REC-${suf}`, `W43A-POST-${suf}`, `W43B-REC-${suf}`, whAId, whBId],
  );

  receiverA = (await createStaffAccount("receiver", "w43-rec-a", [whAId])).client;
  receiverB = (await createStaffAccount("receiver", "w43-rec-b", [whBId])).client;
  const insp = await createStaffAccount("inspector", "w43-insp-a", [whAId]);
  inspectorA = insp.client;
  inspectorAId = insp.userId;

  // Customers A & B
  custAUserId = randomUUID();
  custAOrgId = randomUUID();
  custAEmail = `w43-custa-${custAUserId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W43 Cust A', 'en', 'active')`, [custAUserId]);
  await createEmailLogin(custAUserId, custAEmail);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, 'W43 Org A', 'personal')`, [custAOrgId]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [custAUserId, custAOrgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`, [
    custAUserId,
    custAOrgId,
    `QCW43A${custAUserId.slice(0, 4).toUpperCase()}`,
  ]);
  customerAClient = new Client();
  await customerAClient.loginEmail(custAEmail, true);

  custBUserId = randomUUID();
  custBOrgId = randomUUID();
  const custBEmail = `w43-custb-${custBUserId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, 'W43 Cust B', 'en', 'active')`, [custBUserId]);
  await createEmailLogin(custBUserId, custBEmail);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, 'W43 Org B', 'personal')`, [custBOrgId]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [custBUserId, custBOrgId]);
  await pool.query(`INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`, [
    custBUserId,
    custBOrgId,
    `QCW43B${custBUserId.slice(0, 4).toUpperCase()}`,
  ]);
  customerBClient = new Client();
  await customerBClient.loginEmail(custBEmail, true);

  // Seed knowledge/pricing so structured manual quote works in T43-4
  await adminClient.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await adminClient.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const { body: modList } = await adminClient.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    {
      ids: modList.items.map((m: { id: string }) => m.id),
      public_sellable: true,
      note: "Publish modules for Wave 43",
    },
    "POST",
    200,
  );
  const { body: ptList } = await adminClient.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items
    .filter((p: { category_slug: string }) => p.category_slug === "apparel")
    .map((p: { id: string }) => p.id);
  await reviewerClient.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    {
      ids: apparelPts,
      public_sellable: true,
      note: "Publish apparel product types for Wave 43",
    },
    "POST",
    200,
  );
  const { body: booksRes } = await adminClient.fetch("/staff/admin/pricing/books");
  const appBook = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  if (appBook) {
    await adminClient.fetch(`/staff/admin/pricing/books/${appBook.id}/submit`, { note: "wave43 seed" }, "POST", 200);
    await reviewerClient.fetch(`/staff/admin/pricing/books/${appBook.id}/publish`, { note: "wave43 publish" }, "POST", 200);
  }

  const whAddr = (await pool.query(`SELECT id FROM warehouse_addresses WHERE active ORDER BY is_default DESC LIMIT 1`)).rows[0];
  warehouseAddressId = whAddr.id;

  const offInsp = (
    await pool.query(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id AND tv.published_at IS NOT NULL
       WHERE st.code = 'inspection'
       LIMIT 1`,
    )
  ).rows[0];
  assert(offInsp, "Expected published inspection offer_templates row");
  inspectionOfferId = offInsp.offer_id;
  apparelCatId = offInsp.category_id;
  templateVersionId = offInsp.template_version_id;

  const offCmp = (
    await pool.query(
      `SELECT ot.offer_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id AND tv.published_at IS NOT NULL
       WHERE st.code = 'compare' AND ot.category_id = $1
       LIMIT 1`,
      [apparelCatId],
    )
  ).rows[0];
  assert(offCmp, "Expected compare offer_templates row");
  compareOfferId = offCmp.offer_id;
  compareTemplateVersionId = offCmp.template_version_id;

  const car = (await pool.query(`SELECT code FROM carriers WHERE enabled ORDER BY code LIMIT 1`)).rows[0];
  carrierCode = car.code;

  const pt = (await pool.query(`SELECT id, category_id FROM catalog_product_types ORDER BY (code = 't_shirt') DESC LIMIT 1`)).rows[0];
  assert(pt, "Expected seeded catalog_product_types row");
  productTypeId = pt.id;
  await pool.query(`UPDATE categories SET status = 'ACTIVE' WHERE id = $1`, [pt.category_id]);
});

after(async () => {
  await pool.end();
});

test("T43-1 (§109.2 / 32-C / AT-67 / F05): 50 declared / 47 arrived / 45 identified -> 20 base + 10 overlap measurement + 5 dedicated video + 25 uninspected custody only", async () => {
  const cartId = randomUUID();
  const orderId = randomUUID();
  const groupId = randomUUID();
  const lineId = randomUUID();
  const publicNo = `QW43A${Date.now().toString().slice(-6)}`;

  await pool.query(
    `INSERT INTO commerce_carts (id, org_id, created_by, status, converted_order_id) VALUES ($1, $2, $3, 'converted', NULL)`,
    [cartId, custAOrgId, custAUserId],
  );
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [
      orderId,
      publicNo,
      custAOrgId,
      custAUserId,
      JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: 20 }] }),
    ],
  );
  await pool.query(
    `UPDATE commerce_carts SET converted_order_id = $2 WHERE id = $1`,
    [cartId, orderId],
  );
  await pool.query(
    `INSERT INTO commerce_service_groups (
       id, cart_id, org_id, service_type, group_label, catalog_product_type_id,
       expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
       sampling_strategy, converted_order_id
     ) VALUES ($1, $2, $3, 'inspection', '50pc Apparel Full Batch (20 Sampled)', $4, 50, 20, true, 'random_seeded', $5)`,
    [groupId, cartId, custAOrgId, productTypeId, orderId],
  );
  await pool.query(
    `INSERT INTO commerce_group_module_coverages (service_group_id, org_id, module_code, coverage_qty, overlap_mode, unit_cents, subtotal_cents)
     VALUES ($1, $2, 'measurement', 10, 'allow_overlap', 500, 5000),
            ($1, $2, 'video', 5, 'dedicated_sample', 1000, 5000)`,
    [groupId, custAOrgId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, 20, $7::jsonb, $8::jsonb)`,
    [
      lineId,
      orderId,
      custAOrgId,
      inspectionOfferId,
      apparelCatId,
      templateVersionId,
      JSON.stringify({ garment_type: "tee" }),
      JSON.stringify({ service_group_id: groupId }),
    ],
  );
  for (let i = 1; i <= 20; i++) {
    await pool.query(
      `INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3::jsonb, true)`,
      [lineId, i, JSON.stringify({ sample_code: `${publicNo}-P${i}`, color_declared: "Black", size_label: "M" })],
    );
  }

  // Receive 47 physical units across 3 SKUs, identify 45 (leave 2 pending) & verify readback on all 45!
  const recv = await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineId,
    serviceGroupId: groupId,
    skuBatches: [
      { skuKey: "BLK-S", qty: 25, identifyCount: 24 },
      { skuKey: "WHT-M", qty: 15, identifyCount: 14 },
      { skuKey: "BLU-L", qty: 7, identifyCount: 7 },
    ],
  });
  assert.equal(recv.allUnpackedIds.length, 47);
  assert.equal(recv.identifiedIds.length, 45);

  // readyOrder MUST NOT have bypassed the sampling plan!
  const orderPreSampling = (await pool.query(`SELECT state FROM orders WHERE id = $1`, [orderId])).rows[0]!;
  assert.equal(orderPreSampling.state, "awaiting_samples");
  assert.equal((await pool.query(`SELECT 1 FROM inspection_tasks WHERE order_line_id = $1`, [lineId])).rowCount, 0);

  // Sampling context shows exact counts (50 declared, 47 arrived, 45 identified ready, 2 pending, 20 paid)
  const ctxRes = await receiverA.fetch(`/staff/sampling-plans/context?order_id=${orderId}`);
  const lnCtx = ctxRes.body.lines[0];
  assert.equal(lnCtx.expected_inbound_qty, 50);
  assert.equal(lnCtx.arrived_physical_qty, 47);
  assert.equal(lnCtx.identified_ready_qty, 45);
  assert.equal(lnCtx.unidentified_pending_qty, 2);
  assert.equal(lnCtx.purchased_base_inspection_qty, 20);

  // Missing SKU target rejects 409 SAMPLING_TARGET_MISSING (never silently substitutes another SKU)
  const missingSkuErr = await receiverA.fetch(
    "/staff/sampling-plans/preview",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "per_sku",
      sku_allocations: [{ sku_key: "BLU-L", qty: 10 }],
    },
    "POST",
    409,
  );
  assert.equal(missingSkuErr.body.error.code, "SAMPLING_TARGET_MISSING");

  // Exceeding purchased 20 quota rejects 422 SAMPLING_EXCEEDS_PURCHASED_SCOPE
  const exceedErr = await receiverA.fetch(
    "/staff/sampling-plans/preview",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "random_seeded",
      selection_seed: "QCW-2026-SEED-43",
      target_qty: 25,
    },
    "POST",
    422,
  );
  assert.equal(exceedErr.body.error.code, "SAMPLING_EXCEEDS_PURCHASED_SCOPE");

  // Lock deterministic seeded plan of 20 units out of 45 ready candidates
  const lockRes = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "random_seeded",
      selection_seed: "QCW-2026-SEED-43",
      target_qty: 20,
    },
    "POST",
    201,
  );
  const planId = String(lockRes.body.plan.id);
  assert.equal(lockRes.body.plan.selected_qty, 20);
  assert.equal(lockRes.body.plan.uninspected_qty, 25);

  const selectedItems = (lockRes.body.items as Array<{ selection_role: string; assigned_modules: string[] }>).filter(
    (i) => i.selection_role === "selected_for_inspection",
  );
  const uninspectedItems = (lockRes.body.items as Array<{ selection_role: string }>).filter(
    (i) => i.selection_role === "uninspected_custody_only",
  );
  assert.equal(selectedItems.length, 20);
  assert.equal(uninspectedItems.length, 25);

  // Verify module overlap vs dedicated_sample separation:
  const measItems = selectedItems.filter((i) => i.assigned_modules.includes("measurement"));
  const vidItems = selectedItems.filter((i) => i.assigned_modules.includes("video"));
  assert.equal(measItems.length, 10);
  assert.equal(vidItems.length, 5);
  assert.equal(
    vidItems.filter((i) => i.assigned_modules.includes("measurement")).length,
    0,
    "dedicated_sample 'video' MUST remain disjoint from 'measurement' items",
  );

  // Attempting to re-roll a second plan or different seed MUST fail 409 SAMPLING_PLAN_ALREADY_LOCKED
  const rerollErr = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "random_seeded",
      selection_seed: "RE-ROLL-NEW-SEED",
      target_qty: 20,
    },
    "POST",
    409,
  );
  assert.equal(rerollErr.body.error.code, "SAMPLING_PLAN_ALREADY_LOCKED");

  // Compile batch & verify idempotent replay produces exact same batch and ONLY 20 inspection tasks (0 for 25 uninspected!)
  await confirmTestBatchChoice(orderId,"wait_for_all");
  const missingBulk = await receiverA.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 409);
  assert.equal(missingBulk.body.error.code,"ORDER_GATE_UNSATISFIED");
  const stillLocked = await receiverA.fetch(`/staff/sampling-plans/${planId}`);
  assert.equal(stillLocked.body.plan.status,"locked");
  assert.equal(stillLocked.body.compiled_batch,null);
  await confirmTestBatchChoice(orderId,"independent_first");
  const comp1 = await receiverA.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 200);
  const comp2 = await receiverA.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 200);
  assert.equal(comp1.body.compiled_batch.id, comp2.body.compiled_batch.id);
  assert.equal(comp1.body.tasks.length, 20);

  const uninspectedTasks = (
    await pool.query(
      `SELECT 1 FROM inspection_tasks t
       JOIN order_line_item_links olil ON olil.id = t.assignment_id
       JOIN warehouse_items wi ON wi.id = olil.item_id
       WHERE wi.sampling_disposition = 'uninspected_custody_only' AND t.state <> 'VOID'`,
    )
  ).rowCount;
  assert.equal(uninspectedTasks, 0, "Unselected custody items MUST NEVER generate inspection tasks!");
});

test("T43-2 (WH-01): Three-supplier partial arrival compiles independent Supplier A batch immediately while Compare 2/3 blocks until 3rd sample arrives", async () => {
  const orderId = randomUUID();
  const publicNo = `QW43B${Date.now().toString().slice(-6)}`;
  const lineSupA = randomUUID();
  const lineSupB = randomUUID();
  const lineCmp = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [
      orderId,
      publicNo,
      custAOrgId,
      custAUserId,
      JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: 8 }, { service_code: "compare", business_days: 4, quantity: 3 }] }),
    ],
  );
  for (const [lid, offer, tv, qty] of [
    [lineSupA, inspectionOfferId, templateVersionId, 4],
    [lineSupB, inspectionOfferId, templateVersionId, 4],
    [lineCmp, compareOfferId, compareTemplateVersionId, 3],
  ] as const) {
    await pool.query(
      `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, '{}'::jsonb)`,
      [lid, orderId, custAOrgId, offer, apparelCatId, tv, qty, JSON.stringify({ garment_type: "hoodie" })],
    );
    for (let i = 1; i <= qty; i++) {
      await pool.query(
        `INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope)
         VALUES ($1, $2, $3::jsonb, true)`,
        [lid, i, JSON.stringify({ sample_code: `${lid.slice(0, 4)}-${i}` })],
      );
    }
  }

  // Batch 1 arrival: Supplier A arrives completely (4/4); Compare arrives 2/3; Supplier B still in transit (0/4)
  await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineSupA,
    skuBatches: [{ skuKey: "SUPA-BLK", qty: 4 }],
  });
  await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineCmp,
    skuBatches: [{ skuKey: "CMP-MEM", qty: 2 }],
  });

  // Supplier A compiles independently while Compare is incomplete -> SUCCEEDS!
  const lockSupA = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    { order_id: orderId, order_line_id: lineSupA, selection_method: "full" },
    "POST",
    201,
  );
  const compileSupA = `/staff/sampling-plans/${lockSupA.body.plan.id}/compile`;
  const compileKey = randomUUID();
  const initialDenial=await receiverA.fetch(compileSupA,{},"POST",409,compileKey);
  assert.equal(initialDenial.body.error.code,"ORDER_GATE_UNSATISFIED");
  await confirmTestBatchChoice(orderId,"wait_for_all");
  const waitDenial=await receiverA.fetch(compileSupA,{},"POST",409,compileKey);
  assert.equal(waitDenial.body.error.code,"ORDER_GATE_UNSATISFIED");
  const unstarted = await receiverA.fetch(`/staff/sampling-plans/${lockSupA.body.plan.id}`);
  assert.equal(unstarted.body.plan.status,"locked");
  assert.equal(unstarted.body.compiled_batch,null);
  assert.equal((await pool.query("SELECT state FROM orders WHERE id=$1",[orderId])).rows[0]!.state,"awaiting_samples");
  const granted = await confirmTestBatchChoice(orderId,"independent_first");
  const compSupA = await receiverA.fetch(compileSupA,{}, "POST", 200,compileKey);
  assert.equal(compSupA.body.compiled_batch.is_partial_batch, true);
  assert.equal(compSupA.body.tasks.length, 4);
  assert.equal(compSupA.body.compiled_batch.batch_sla_days, 3);
  assert.equal(compSupA.body.compiled_batch.batch_sla_started_at, granted.batch_choice_at,
    "The earlier locked batch starts on the customer's actual authorization, not on the compile request.");

  // Order transitioned to queued for Supplier A batch while remaining partial-open for Supplier B & Compare 3rd sample
  const ordMid = (await pool.query(`SELECT state,samples_ready_at,sla_due_at FROM orders WHERE id = $1`, [orderId])).rows[0]!;
  assert.equal(ordMid.state, "queued");
  assert.equal(ordMid.samples_ready_at, null, "One independently queued batch is not an all-samples receipt.");
  assert.equal(ordMid.sla_due_at,null,"An independent first batch cannot make an order-wide deadline.");
  const {body:initialReceiptView} = await customerAClient.fetch(`/orders/${orderId}`);
  assert.equal(initialReceiptView.samples_ready_confirmed_at, null);
  assert(initialReceiptView.expected_lines_summary.outstanding_units_total > 0);
  assert.equal((await adminClient.fetch(`/staff/orders/by-number/${publicNo}`)).body.samples_ready_confirmed_at, null);
  // Represent an old first-batch marker carried forward during an upgrade.
  const oldMarker = "2025-01-02T03:04:05.000Z";
  await pool.query("UPDATE orders SET samples_ready_at=$2 WHERE id=$1", [orderId,oldMarker]);
  assert.equal((await customerAClient.fetch(`/orders/${orderId}`)).body.samples_ready_confirmed_at, null);
  const {body:oldStaffReceiptView} = await adminClient.fetch(`/staff/orders/by-number/${publicNo}`);
  assert.equal(oldStaffReceiptView.samples_ready_confirmed_at, null);
  assert.equal(oldStaffReceiptView.samples_ready_at, oldMarker);

  // Compare group at 2/3 MUST reject lock with 409 COMPARE_GROUP_INCOMPLETE
  const cmpIncompleteErr = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    { order_id: orderId, order_line_id: lineCmp, selection_method: "full" },
    "POST",
    409,
  );
  assert.equal(cmpIncompleteErr.body.error.code, "COMPARE_GROUP_INCOMPLETE");

  // An additional carton remains declared in transit even after all purchased
  // positions have been recognized. Independent consent does not waive this
  // gate for the comparison batch.
  const preferences = `/orders/${orderId}/send-items/preferences`;
  await customerAClient.fetch(preferences, {tracking_pending_declared:true}, "POST", 200);
  // Late arrival: Supplier B (4/4) & 3rd Compare sample (1/3 -> 3/3) while order is ALREADY 'queued'
  await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineSupB,
    skuBatches: [{ skuKey: "SUPB-NVY", qty: 4 }],
  });
  assert.equal((await pool.query("SELECT sampled_receipt_verified_at FROM orders WHERE id=$1", [orderId]))
    .rows[0]!.sampled_receipt_verified_at, null, "A comparison member remains unreceived.");
  let lateReadback: {jobId:string; codes:string[]} | undefined;
  const lastParcel = await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineCmp,
    skuBatches: [{ skuKey: "CMP-MEM", qty: 1 }],
    beforeReadback: async (details) => {
      lateReadback=details;
      const {body:beforeReadback} = await customerAClient.fetch(`/orders/${orderId}`);
      assert.equal(beforeReadback.expected_lines_summary.outstanding_units_total, 0);
      assert.equal(beforeReadback.samples_ready_confirmed_at, null, "An identity match without required readback is not a completed receipt.");
    },
  });
  const {rows:[finalReceipt]} = await pool.query<{ samples_ready_at: Date | null; sampled_receipt_verified_at: Date | null; latest_readback: Date | null }>(`
    SELECT o.samples_ready_at,o.sampled_receipt_verified_at,(SELECT max(w.label_readback_verified_at)
      FROM order_lines l JOIN order_line_item_links a ON a.order_line_id=l.id AND a.unlinked_at IS NULL
      JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=o.org_id WHERE l.order_id=o.id) latest_readback
    FROM orders o WHERE o.id=$1`, [orderId]);
  assert(finalReceipt?.latest_readback);
  const verifiedStamp = finalReceipt.latest_readback.toISOString();
  assert.equal(finalReceipt.sampled_receipt_verified_at?.toISOString(), verifiedStamp);
  assert.equal(finalReceipt.samples_ready_at?.toISOString(), oldMarker, "Recording new evidence must not rewrite the old field.");
  assert.equal((await customerAClient.fetch(`/orders/${orderId}`)).body.samples_ready_confirmed_at, verifiedStamp);
  assert.equal((await adminClient.fetch(`/staff/orders/by-number/${publicNo}`)).body.samples_ready_confirmed_at, verifiedStamp);
  assert(lateReadback);
  await receiverA.fetch("/staff/receiving/readback", {print_job_id:lateReadback.jobId,scanned_codes:lateReadback.codes}, "POST", 200);
  assert.equal((await pool.query("SELECT label_readback_verified_at FROM warehouse_items WHERE id=$1", [lastParcel.identifiedIds[0]]))
    .rows[0]!.label_readback_verified_at.toISOString(), verifiedStamp, "A same-label repeat must preserve the first readback.");
  await assert.rejects(() => pool.query("UPDATE orders SET sampled_receipt_verified_at=NULL WHERE id=$1", [orderId]), {code:"55000"});

  const lockSupB = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    { order_id: orderId, order_line_id: lineSupB, selection_method: "full" },
    "POST",
    201,
  );
  const compSupB = await receiverA.fetch(`/staff/sampling-plans/${lockSupB.body.plan.id}/compile`, {}, "POST", 200);
  assert.equal(compSupB.body.tasks.length, 4);
  assert.equal(compSupB.body.compiled_batch.batch_sla_days, 3);

  const lockCmp = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    { order_id: orderId, order_line_id: lineCmp, selection_method: "full" },
    "POST",
    201,
  );
  const compCmpRoute = `/staff/sampling-plans/${lockCmp.body.plan.id}/compile`;
  const cmpKey = randomUUID();
  const waitingForCarton=await receiverA.fetch(compCmpRoute, {}, "POST", 409, cmpKey);
  assert.equal(waitingForCarton.body.error.code, "ORDER_GATE_UNSATISFIED");
  assert.equal((await receiverA.fetch(`/staff/sampling-plans/${lockCmp.body.plan.id}`)).body.compiled_batch, null);
  await customerAClient.fetch(preferences, {tracking_pending_declared:false}, "POST", 200);
  const clearance = async () => (await pool.query<{tracking_pending_resolved_at:Date}>(`
    SELECT tracking_pending_resolved_at FROM order_send_items_configs
    WHERE order_id=$1 AND org_id=$2`,[orderId,custAOrgId])).rows[0]!.tracking_pending_resolved_at.toISOString();
  const clearedAt = await clearance();
  assert(Date.parse(clearedAt) >= Date.parse(verifiedStamp));
  await customerAClient.fetch(preferences, {tracking_pending_declared:false,customer_shipping_note:"No other cartons in transit"}, "POST", 200);
  assert.equal(await clearance(), clearedAt, "A repeated clear or note edit cannot postpone a verified gate.");
  const compCmp = await receiverA.fetch(compCmpRoute, {}, "POST", 200, cmpKey);
  assert.equal(compCmp.body.compiled_batch.batch_sla_started_at, clearedAt,
    "A fully received comparison batch starts at the later verified tracking clearance.");
  assert.equal(compCmp.body.compiled_batch.compiled_qty, 3);
  assert.equal(compCmp.body.compiled_batch.batch_sla_days, 4);
  assert.equal(compCmp.body.tasks.length, 1);
  assert(compCmp.body.tasks[0].group_id, "Compare group compiled task references inspection_groups");
  assert.equal((await pool.query("SELECT sampled_receipt_verified_at FROM orders WHERE id=$1", [orderId]))
    .rows[0]!.sampled_receipt_verified_at?.toISOString(), verifiedStamp,
    "Compiling the late batch cannot reset an evidenced all-samples receipt.");
  const orderDue=(await pool.query("SELECT sla_due_at FROM orders WHERE id=$1",[orderId])).rows[0]!.sla_due_at;
  assert.equal(orderDue.toISOString(),
    [compSupA,compSupB,compCmp].map(x=>x.body.compiled_batch.batch_sla_due_at).sort().at(-1));
  await assert.rejects(() => pool.query("UPDATE compiled_task_batches SET batch_sla_started_at=NULL WHERE id=$1",
    [compSupA.body.compiled_batch.id]),{code:"55000"});
});

test("T43-7 (T13 / T31): compiler keeps different frozen same-service terms and never borrows a missing line's deadline", async () => {
  const orderId = randomUUID();
  const [first, second, missing] = [randomUUID(), randomUUID(), randomUUID()] as const;
  const publicNo = `QW43-SLA-${orderId.slice(0,12)}`;
  const tasksByLine=new Map<string,{id:string;revision:number}>();
  const frozen = (order_line_id: string, business_days: number) => ({
    order_line_id, offer_id: inspectionOfferId, template_version_id: templateVersionId, quantity: 1, business_days,
  });
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot,sla_due_at)
     VALUES ($1,$2,$3,$4,'awaiting_samples',now(),$5::jsonb,statement_timestamp()+interval '8 days')`,
    [orderId, publicNo, custAOrgId, custAUserId,
      JSON.stringify({ lines: [frozen(second, 2), frozen(first, 7)] })],
  );
  for (const orderLineId of [first, second, missing]) {
    await pool.query(
      `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
       VALUES ($1,$2,$3,$4,$5,$6,1,'{}','{}')`,
      [orderLineId, orderId, custAOrgId, inspectionOfferId, apparelCatId, templateVersionId],
    );
    await pool.query("INSERT INTO expected_items (order_line_id,position,declared_fields) VALUES ($1,1,'{}')", [orderLineId]);
  }
  await confirmTestBatchChoice(orderId,"independent_first");
  for (const [orderLineId, days, skuKey] of [[first, 7, "SLA-A"], [second, 2, "SLA-B"], [missing, null, "SLA-C"]] as const) {
    await checkInUnpackAndIdentify({
      custClient: customerAClient, recClient: receiverA, warehouseId: whAId,
      locRecId: locRecAId, locPostId: locPostAId, orderIds: [orderId], orderLineId,
      skuBatches: [{ skuKey, qty: 1 }],
    });
    const locked = await receiverA.fetch("/staff/sampling-plans/lock",
      { order_id: orderId, order_line_id: orderLineId, selection_method: "full" }, "POST", 201);
    const route = `/staff/sampling-plans/${locked.body.plan.id}/compile`;
    const {body: result} = await receiverA.fetch(route, {}, "POST", 200);
    const {compiled_batch: batch, tasks} = result;
    tasksByLine.set(orderLineId,tasks[0]);
    assert.equal(batch.batch_sla_days, days);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].batch_sla_due_at, batch.batch_sla_due_at);
    assert.equal(batch.batch_sla_due_at === null, days === null);
    assert.equal(batch.readiness_warnings.some((warning: string) => warning.startsWith("Batch SLA deadline")), days === null);
    const {body: replay} = await receiverA.fetch(route, {}, "POST", 200);
    assert.equal(replay.compiled_batch.id, batch.id);
    assert.equal(replay.compiled_batch.batch_sla_due_at, batch.batch_sla_due_at);
    const queue = await inspectorA.fetch(`/staff/queue?warehouse_id=${whAId}&limit=200`);
    const queuedTask = queue.body.tasks.find((task: {id: string}) => task.id === tasks[0].id);
    assert.equal(queuedTask.sla_due_at, batch.batch_sla_due_at);
    const adminOverview = await adminClient.fetch(`/staff/admin/inspections?q=${publicNo}`);
    assert.equal(adminOverview.body.tasks.find((task: {id: string}) => task.id === tasks[0].id).sla_due_at, batch.batch_sla_due_at);
    if (days === null) {
      assert.equal(queuedTask.sla_remaining_minutes, null);
      assert.equal(queuedTask.sla_overdue, false);
      assert.equal(queuedTask.state, "READY");
      assert.deepEqual(queue.body.tasks.filter((task: {order_id:string}) => task.order_id === orderId)
        .map((task: {order_line_id:string}) => task.order_line_id), [second, first, missing]);
      const {rows:[order]} = await pool.query<{ id: string; sla_due_at: Date | null }>(
        "SELECT id,sla_due_at FROM orders WHERE id=$1", [orderId],
      );
      assert(order?.sla_due_at, "The previous line's order-level date must exist to exercise fallback.");
      const {rows:[work]} = await pool.query<{ id: string; sla_due_at: Date | null }>(
        "SELECT id,sla_due_at FROM dispatch_work_items WHERE inspection_task_id=$1", [tasks[0].id],
      );
      assert(work);
      assert.equal(work.sla_due_at, null);
      const shift = await adminClient.fetch(`/staff/dispatch/shift-handover?warehouse_id=${whAId}&work_item_id=${work.id}`);
      assert.equal(shift.body.detail.id, work.id);
      assert.equal(shift.body.detail.deadline, null);
      const {planInstructionDelta} = await import("../packages/core/instruction-delta");
      const {transaction} = await import("../packages/db");
      await assert.rejects(
        () => transaction(db => planInstructionDelta(db, order, {
          target_scope_type: "order_line", order_line_id: missing,
        }, {}, 1)),
        {code: "INSTRUCTION_NOT_APPLICABLE", status: 409, message: "Every affected task needs a scheduled deadline."},
      );
      const changed = await transaction(db => planInstructionDelta(db, order, {
        target_scope_type: "order_line", order_line_id: second,
      }, {}, 1));
      assert.equal(changed.taskDeadlines.size, 1);
      assert(changed.taskDeadlines.has(queue.body.tasks.find((task: {order_line_id:string}) => task.order_line_id === second).id));
    }
  }
  const wrong=await checkInUnpackAndIdentify({
    custClient:customerAClient,recClient:receiverA,warehouseId:whAId,locRecId:locRecAId,locPostId:locPostAId,
    orderIds:[orderId],orderLineId:first,skuBatches:[{skuKey:"WRONG-FOR-A",qty:1,identifyCount:0}],
  });
  const {rows:[parcel]}=await pool.query("SELECT revision FROM packages WHERE id=$1",[wrong.packageId]);
  const {body:wrongBatch}=await receiverA.fetch(`/staff/packages/${wrong.packageId}/identify`,{
    revision:parcel.revision,mode:"wrong_item_exception",item_ids:wrong.allUnpackedIds,order_line_id:first,
    note:"An independently received carton contained an item for the wrong product line.",
  });
  assert.equal(wrongBatch.exception.order_id,orderId);
  const affected=tasksByLine.get(first)!, independent=tasksByLine.get(second)!;
  const queueTask=async(id:string)=>(await inspectorA.fetch(`/staff/queue?warehouse_id=${whAId}&limit=200`))
    .body.tasks.find((task:{id:string})=>task.id===id);
  assert.equal((await queueTask(affected.id)).can_claim,false);
  assert((await queueTask(affected.id)).order_blocks.includes("identity_mismatch"));
  assert.equal((await queueTask(independent.id)).can_claim,true);
  assert(!(await queueTask(independent.id)).order_blocks.includes("identity_mismatch"));
  const start=(task:{id:string;revision:number},status:number)=>inspectorA.fetch(
    `/staff/inspection-tasks/${task.id}/start`,{revision:task.revision},"POST",status);
  assert.equal((await start(affected,409)).body.error.code,"TASK_UNAVAILABLE");
  // An unqualified historical block must still prevent the independent task.
  const legacyBlock=randomUUID();
  await pool.query(`INSERT INTO order_blocks(id,order_id,reason,object_key,opened_at)
    VALUES($1,$2,'identity_mismatch','legacy-order-review',now())`,[legacyBlock,orderId]);
  assert.equal((await queueTask(independent.id)).can_claim,false);
  assert.equal((await start(independent,409)).body.error.code,"TASK_UNAVAILABLE");
  await pool.query("UPDATE order_blocks SET resolved_at=now() WHERE id=$1",[legacyBlock]);
  assert.equal((await start(independent,200)).body.state,"IN_PROGRESS");
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1",[affected.id])).rows[0].state,"READY");
  assert.equal((await pool.query("SELECT resolved_at FROM order_blocks WHERE order_id=$1 AND object_key=$2",
    [orderId,`wrong_item:${wrongBatch.batch_id}`])).rows[0].resolved_at,null);
});

test("T43-3: Audited replacement, SQLSTATE 55000 immutability, expired calibration block, post-inspection lock & unstarted cancel", async () => {
  const cartId = randomUUID();
  const orderId = randomUUID();
  const groupId = randomUUID();
  const lineId = randomUUID();
  const publicNo = `QW43C${Date.now().toString().slice(-6)}`;

  await pool.query(`INSERT INTO commerce_carts (id, org_id, created_by, status) VALUES ($1, $2, $3, 'converted')`, [
    cartId,
    custAOrgId,
    custAUserId,
  ]);
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [orderId, publicNo, custAOrgId, custAUserId, JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: 2 }] })],
  );
  await pool.query(
    `INSERT INTO commerce_service_groups (
       id, cart_id, org_id, service_type, group_label, catalog_product_type_id,
       expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
       sampling_strategy, converted_order_id
     ) VALUES ($1, $2, $3, 'inspection', 'Replacement & Calibration Batch', $4, 4, 2, true, 'designated_samples', $5)`,
    [groupId, cartId, custAOrgId, productTypeId, orderId],
  );
  await pool.query(
    `INSERT INTO commerce_group_module_coverages (service_group_id, org_id, module_code, coverage_qty, overlap_mode, unit_cents, subtotal_cents)
     VALUES ($1, $2, 'measurement', 2, 'allow_overlap', 500, 1000)`,
    [groupId, custAOrgId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, $7::jsonb)`,
    [lineId, orderId, custAOrgId, inspectionOfferId, apparelCatId, templateVersionId, JSON.stringify({ service_group_id: groupId })],
  );
  for (let i = 1; i <= 2; i++) {
    await pool.query(
      `INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, '{}'::jsonb, true)`,
      [lineId, i],
    );
  }

  const recv = await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [orderId],
    orderLineId: lineId,
    serviceGroupId: groupId,
    skuBatches: [{ skuKey: "CAL-TEST", qty: 4 }],
  });

  // Register approved calibrated scanner + camera, plus an expired calibration scale device in whAId
  const scaleDevId = randomUUID();
  const scanDevId = randomUUID();
  const camDevId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, online_status, calibration_due_at, registered_by, approved_by, approved_at
     ) VALUES
       ($1, $4, $7, 'scale', 'warehouse_owned', $8, 'approved', 'calibration_expired', now() - interval '2 days', $11, $12, now()),
       ($2, $5, $7, 'scanner', 'warehouse_owned', $9, 'approved', 'online', now() + interval '30 days', $11, $12, now()),
       ($3, $6, $7, 'camera', 'warehouse_owned', $10, 'approved', 'online', now() + interval '30 days', $11, $12, now())`,
    [
      scaleDevId,
      scanDevId,
      camDevId,
      `SCL-${scaleDevId.slice(0, 6)}`,
      `SCN-${scanDevId.slice(0, 6)}`,
      `CAM-${camDevId.slice(0, 6)}`,
      whAId,
      sha256(scaleDevId),
      sha256(scanDevId),
      sha256(camDevId),
      adminId,
      inspectorAId,
    ],
  );

  // Lock plan selecting first 2 units (leaving units 2,3 uninspected backup)
  const lock1 = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "designated_samples",
      designated_item_ids: [recv.identifiedIds[0]!, recv.identifiedIds[1]!],
    },
    "POST",
    201,
  );
  const planId = String(lock1.body.plan.id);

  // Cancel unstarted locked plan -> succeeds, then lock again
  await receiverA.fetch(`/staff/sampling-plans/${planId}/cancel`, { reason: "Operator re-selecting before start" }, "POST", 200);
  const lock2 = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "designated_samples",
      designated_item_ids: [recv.identifiedIds[0]!, recv.identifiedIds[1]!],
    },
    "POST",
    201,
  );
  const plan2Id = String(lock2.body.plan.id);

  // SQLSTATE 55000 immutability proof on sampling_plan_versions
  await assert.rejects(
    pool.query(`UPDATE sampling_plan_versions SET selected_qty = 99 WHERE id = $1`, [plan2Id]),
    (e: any) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM sampling_plan_versions WHERE id = $1`, [plan2Id]),
    (e: any) => e.code === "55000",
  );

  // Calibration gate blocks compile when enforce_calibration_gate = true
  const calErr = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/compile`,
    { enforce_calibration_gate: true },
    "POST",
    409,
  );
  assert.equal(calErr.body.error.code, "CALIBRATION_EXPIRED_OR_MISSING");

  // Recalibrate scale + seed skill -> compile succeeds!
  await pool.query(
    `UPDATE warehouse_devices SET online_status = 'online', calibration_due_at = now() + interval '30 days' WHERE id = $1`,
    [scaleDevId],
  );
  await pool.query(
    `INSERT INTO inspector_skill_grants (user_id, skill_code, category_code, status)
     VALUES ($1, (SELECT slug || ':inspection' FROM categories WHERE id = $2), (SELECT slug FROM categories WHERE id = $2), 'active')
     ON CONFLICT (user_id, skill_code) DO NOTHING`,
    [inspectorAId, apparelCatId],
  );
  const comp = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/compile`,
    { enforce_calibration_gate: true, enforce_skill_gate: true },
    "POST",
    200,
  );
  assert.equal(comp.body.compiled_batch.calibration_ready, true);
  assert.equal(comp.body.compiled_batch.skill_ready, true);

  // Out-of-scope replacement without approval rejects 409 REPLACEMENT_OUT_OF_SCOPE
  const outScopeErr = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/replace`,
    {
      original_item_id: recv.identifiedIds[0]!,
      replacement_item_id: recv.identifiedIds[2]!,
      reason_code: "damaged",
      reason_note: "Different SKU replacement test",
      same_approved_scope: false,
    },
    "POST",
    409,
  );
  assert.equal(outScopeErr.body.error.code, "REPLACEMENT_OUT_OF_SCOPE");

  // Valid replacement of item 0 -> item 2 while READY
  const repRes = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/replace`,
    {
      original_item_id: recv.identifiedIds[0]!,
      replacement_item_id: recv.identifiedIds[2]!,
      reason_code: "damaged",
      reason_note: "Water stain found prior to inspection start",
      same_approved_scope: true,
    },
    "POST",
    200,
  );
  assert.equal(repRes.body.replacements.length, 1);

  // SQLSTATE 55000 append-only proof on sampling_replacement_events
  await assert.rejects(
    pool.query(`UPDATE sampling_replacement_events SET reason_note = 'tampered' WHERE plan_version_id = $1`, [plan2Id]),
    (e: any) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM sampling_replacement_events WHERE plan_version_id = $1`, [plan2Id]),
    (e: any) => e.code === "55000",
  );

  // Simulate task execution started -> both silent replacement AND cancel MUST fail 409!
  const repTaskId = repRes.body.replacements[0].replacement_task_id;
  await pool.query(`UPDATE inspection_tasks SET state = 'IN_PROGRESS', assignee_id = $2 WHERE id = $1`, [
    repTaskId,
    inspectorAId,
  ]);
  const postInspErr = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/replace`,
    {
      original_item_id: recv.identifiedIds[2]!,
      replacement_item_id: recv.identifiedIds[3]!,
      reason_code: "uninspectable",
      reason_note: "Attempted silent post-inspection swap",
      same_approved_scope: true,
    },
    "POST",
    409,
  );
  assert.equal(postInspErr.body.error.code, "ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE");

  const cancelStartedErr = await receiverA.fetch(
    `/staff/sampling-plans/${plan2Id}/cancel`,
    { reason: "Attempt cancel after start" },
    "POST",
    409,
  );
  assert.equal(cancelStartedErr.body.error.code, "SAMPLING_PLAN_ALREADY_STARTED");

  // A real authenticated supervisor can record their own explicit approval
  // on the other READY task. The already-started task is not changed.
  const approval=await adminClient.fetch(`/staff/sampling-plans/${plan2Id}/replace`, {
    original_item_id:recv.identifiedIds[1]!, replacement_item_id:recv.identifiedIds[3]!,
    reason_code:"damaged",reason_note:"Supervisor inspected the damaged carton and approved its spare",
    same_approved_scope:false,supervisor_approved_by:adminId,
  }, "POST", 200);
  const approved=approval.body.replacements.find((entry:{replacement_item_id:string})=>entry.replacement_item_id===recv.identifiedIds[3]);
  assert.equal(approved.supervisor_approved_by,adminId);
  assert.equal(approved.created_by,adminId);
  assert.equal(approved.customer_approved_by,null);
  assert.equal(Number(approved.fee_delta_cents),0);
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1",[repTaskId])).rows[0].state,"IN_PROGRESS");
});

test("T43-4 (PUB-11 task segment): Manual quote -> claim -> demo payment -> receive/identify -> lock/compile -> scope reconciliation", async () => {
  await pool.query(`DELETE FROM inquiry_verification_challenges`);
  const guest = new Client();
  const vStart = await guest.fetch("/public/inquiries/verify/start", { email: custAEmail }, "POST", 202);
  await guest.fetch("/public/inquiries/verify/confirm", { challenge_id: vStart.body.challenge_id, code: vStart.body.demo_code });
  const inq = await guest.fetch(
    "/public/inquiries/structured",
    {
      email: custAEmail,
      category_id: apparelCatId,
      inquiry_type: "over_online_limit",
      subject: "PUB-11 Wave 43 Scope Reconciliation",
      description: "Custom 4-pc standard apparel inspection requiring manual quote claim and scope reconciliation.",
      sample_count: 4,
      source_route: "/contact",
      locale: "en-US",
      verification_challenge_id: vStart.body.challenge_id,
    },
    "POST",
    201,
  );

  // Publish terms so accept works cleanly
  for (const kind of ["terms", "privacy", "restricted_items", "report_notice"] as const) {
    const dt = await adminClient.fetch(
      "/staff/admin/terms",
      { kind, version: `2026.12-${randomUUID().slice(0, 6)}`, content_md: `# Policy ${kind}` },
      "POST",
      201,
    );
    await adminClient.fetch(`/staff/admin/terms/${dt.body.id}/publish`, {});
  }

  const tShirtRow = (await pool.query(`SELECT code FROM catalog_product_types WHERE id = $1`, [productTypeId])).rows[0]!;
  const draft = await adminClient.fetch(
    `/staff/admin/inquiries/${inq.body.inquiry_id}/quotes`,
    {
      currency: "USD",
      locale: "en-US",
      line_items: [
        {
          code: "MQ_PUB11_QC",
          service_type: "inspection",
          product_type_code: tShirtRow.code,
          label_en: "PUB-11 Manual Quote QC (4 pcs)",
          label_zh: "PUB-11 人工报价质检（4 件）",
          quantity: 4,
          unit_cents: 10000,
          amount_cents: 40000,
          is_manual_override: false,
        },
      ],
      discount_cents: 0,
      scope_summary_en: "4-pc manual quote QC",
      scope_summary_zh: "4件人工报价质检",
      executable_capabilities: ["visual_defect_check"],
      turnaround_business_days: 3,
      terms_conditions_en: "Starts on receipt.",
      terms_conditions_zh: "到仓开始。",
      valid_until: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    },
    "POST",
    201,
  );
  const sub = await adminClient.fetch(`/staff/admin/manual-quotes/${draft.body.quote.id}/submit`, {
    expected_revision: draft.body.quote.revision,
  });
  const sent = await reviewerClient.fetch(`/staff/admin/manual-quotes/${draft.body.quote.id}/approve-send`, {
    expected_revision: sub.body.quote.revision,
    note: "Approved PUB-11 manual quote",
  });

  const acc = await customerAClient.fetch("/me/manual-quotes/accept", {
    token: sent.body.guest_view_token,
    expected_version: 1,
    acknowledgements: {
      terms_accepted: true,
      scope_limitations_accepted: true,
      storage_policy_accepted: true,
      no_aql_certification_accepted: true,
    },
    report_locale_set: ["en-US"],
    primary_report_locale: "en-US",
    channel: "stripe",
  });
  const mqOrderId = String(acc.body.order_id);
  await customerAClient.fetch(`/checkout/demo/${acc.body.attempt_id}`, {});

  const mqLine = (await pool.query(`SELECT id, options FROM order_lines WHERE order_id = $1 LIMIT 1`, [mqOrderId])).rows[0]!;
  await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [mqOrderId],
    orderLineId: mqLine.id,
    serviceGroupId: mqLine.options?.service_group_id,
    skuBatches: [{ skuKey: "PUB11-TEE", qty: 4 }],
  });

  const lockMq = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: mqOrderId,
      order_line_id: mqLine.id,
      ...(mqLine.options?.service_group_id ? { service_group_id: mqLine.options.service_group_id } : {}),
      selection_method: "full",
    },
    "POST",
    201,
  );
  await receiverA.fetch(`/staff/sampling-plans/${lockMq.body.plan.id}/compile`, {}, "POST", 200);

  const recon = await receiverA.fetch(`/staff/orders/${mqOrderId}/scope-reconciliation`);
  assert.equal(recon.body.scope_consistent, true);
  assert.equal(recon.body.mismatches.length, 0);
  assert(recon.body.manual_quote_claim);
  assert.equal(recon.body.compiled_batches.length, 1);
  assert.equal(recon.body.active_tasks.length, 4);
});

test("T43-5 (AT-14 / AT-30 / PAGE-C08 / WH Scope): Shadow bag category zero-code-change compilation, /staff/queue, /orders/:o/exceptions/:id & parity", async () => {
  // Shadow 'bag' category without any apparel code change
  const bagCatId = randomUUID();
  const bagTvId = randomUUID();
  const inspTypeId = (await pool.query(`SELECT id FROM service_types WHERE code = 'inspection'`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO categories (id, slug, labels, status)
     VALUES ($1, $2, '{"en":"Shadow Bags","zh-CN":"箱包影子测试"}'::jsonb, 'ACTIVE')`,
    [bagCatId, `bag_${bagCatId.slice(0, 6)}`],
  );
  await pool.query(
    `INSERT INTO template_versions (id, template_key, category_id, service_type_id, version, content, content_hash, state, author_id, reviewer_id, published_at)
     VALUES ($1, $2, $3, $4, 1, '{"sections":[{"key":"bag_stitching","title":"Stitching"}]}'::jsonb, $5, 'PUBLISHED', $6, $7, now())`,
    [bagTvId, `bag-tpl-${bagCatId.slice(0, 6)}`, bagCatId, inspTypeId, sha256(bagTvId), adminId, inspectorAId],
  );
  await pool.query(
    `INSERT INTO offer_templates (offer_id, category_id, service_type_id, template_version_id)
     VALUES ($1, $2, $3, $4)`,
    [inspectionOfferId, bagCatId, inspTypeId, bagTvId],
  );

  const bagOrderId = randomUUID();
  const bagPublicNo = `QW43BAG${Date.now().toString().slice(-5)}`;
  const bagLineId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [bagOrderId, bagPublicNo, custAOrgId, custAUserId, JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: 2 }] })],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{"product_family":"bag"}'::jsonb, '{}'::jsonb)`,
    [bagLineId, bagOrderId, custAOrgId, inspectionOfferId, bagCatId, bagTvId],
  );
  for (let i = 1; i <= 2; i++) {
    await pool.query(
      `INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, '{}'::jsonb, true)`,
      [bagLineId, i],
    );
  }

  const bagRecv = await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [bagOrderId],
    orderLineId: bagLineId,
    skuBatches: [{ skuKey: "BAG-TOTE", qty: 2 }],
  });

  const lockBag = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    { order_id: bagOrderId, order_line_id: bagLineId, selection_method: "full" },
    "POST",
    201,
  );
  const compBag = await receiverA.fetch(`/staff/sampling-plans/${lockBag.body.plan.id}/compile`, {}, "POST", 200);
  assert.equal(compBag.body.plan.category_code.startsWith("bag_"), true);
  assert.equal(compBag.body.tasks.length, 2);

  // /staff/queue enforces warehouse isolation & exposes compiled batches
  const qA = await inspectorA.fetch(`/staff/queue?warehouse_id=${whAId}`);
  assert(qA.body.batches.length >= 1);
  assert(qA.body.tasks.length >= 2);
  await receiverB.fetch(`/staff/queue?warehouse_id=${whAId}`, undefined, "GET", 403);

  // PAGE-H08 keeps the existing queue service and desk aligned, before any UI filtering.
  const { staffDestination } = await import("../packages/core/portal-routes");
  for (const route of ["/wh/queue", "/wh/inspection", "/wh/execute"]) {
    assert.equal(staffDestination(route, ["inspector"]), route);
    assert.equal(staffDestination(route, ["reviewer"]), route);
    assert.equal(staffDestination(route, ["receiver"]), null);
  }
  const inspectorB = (await createStaffAccount("inspector", "w43-queue-b", [whBId])).client;
  const bagTasks = qA.body.tasks.filter((r: { order_id: string }) => r.order_id === bagOrderId);
  assert.equal(bagTasks.length, 2);
  const bagTask = bagTasks[0];
  assert.equal(bagTask.warehouse_id, whAId);
  assert.equal(bagTask.sla_due_at, bagTask.batch_sla_due_at);
  const queueByState = (await inspectorA.fetch(`/staff/queue?state=READY&service_type=inspection&warehouse_id=${whAId}`)).body;
  assert(queueByState.tasks.some((t: { id: string }) => t.id === bagTask.id));
  assert(queueByState.tasks.every((t: { state: string; service_type: string }) => t.state === "READY" && t.service_type === "inspection"));
  const taskA = (await inspectorA.fetch("/staff/desk")).body.tasks.find((t: { id: string }) => t.id === bagTask.id);
  assert.equal(taskA.sla_due_at, bagTask.sla_due_at);
  assert.equal(taskA.batch_code, compBag.body.compiled_batch.batch_code);
  assert.equal(taskA.assigned_elsewhere, false);
  assert.equal(taskA.can_claim, true);
  for (const path of ["/staff/queue", "/staff/desk"]) {
    const data = (await inspectorB.fetch(path)).body;
    assert(!data.tasks.some((t: { order_id: string }) => t.order_id === bagOrderId));
    if (path === "/staff/desk") assert.equal(data.metrics.total_active_task_count, data.tasks.length);
  }
  const hidden = `/staff/inspection-tasks/${bagTask.id}`;
  const lookup = `/staff/inspection-tasks/lookup?code=${bagTask.item_code}`;
  assert.equal((await inspectorA.fetch(lookup)).body.task_id, bagTask.id);
  await inspectorB.fetch(lookup, undefined, "GET", 404);
  await inspectorB.fetch(hidden, undefined, "GET", 403);
  await inspectorB.fetch(hidden + "/completeness", undefined, "GET", 403);
  await inspectorB.fetch(`/staff/orders/${bagPublicNo}/inspection`, undefined, "GET", 403);
  await inspectorB.fetch(hidden + "/start", { revision: bagTask.revision }, "POST", 403);
  await inspectorB.fetch(hidden + "/autosave", { revision: bagTask.revision, client_seq: 1, results: [] }, "POST", 403);
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1", [bagTask.id])).rows[0].state, "READY");
  await receiverB.fetch(`/staff/sampling-plans/${lockBag.body.plan.id}`, undefined, "GET", 403);
  await receiverB.fetch(`/staff/orders/${bagOrderId}/scope-reconciliation`, undefined, "GET", 403);

  // PAGE-C08 customer order exception endpoint & cross-org isolation
  const revBag = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [bagRecv.packageId])).rows[0]!.revision;
  const excCreated = await receiverA.fetch(
    `/staff/receiving/packages/${bagRecv.packageId}/exceptions`,
    {
      revision: revBag,
      exception_type: "damaged_item",
      scope_level: "item_level",
      order_id: bagOrderId,
      item_id: bagRecv.identifiedIds[0]!,
      note: "Leather corner scuffed during transit",
    },
    "POST",
    201,
  );
  const excPageA = await customerAClient.fetch(`/orders/${bagPublicNo}/exceptions/${excCreated.body.id}`);
  assert.equal(excPageA.body.order.public_no, bagPublicNo);
  assert.equal(excPageA.body.exception.exception_type, "damaged_item");
  assert.equal(excPageA.body.exception.order_id,bagOrderId);
  assert(!Object.hasOwn(excPageA.body.exception,"resolution_note"));
  assert(!Object.hasOwn(excPageA.body.exception,"resolved_by"));
  assert(!Object.hasOwn(excPageA.body.exception,"ticket_details"));
  await customerBClient.fetch(`/orders/${bagPublicNo}/exceptions/${excCreated.body.id}`, undefined, "GET", 404);

  // Bilingual i18n errors, route resolution & exact adminTabs parity
  assert.notEqual(localizeErrorCode("COMPARE_GROUP_INCOMPLETE", "zh-CN"), "error.COMPARE_GROUP_INCOMPLETE");
  assert.notEqual(localizeErrorCode("ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE", "en-US"), "error.ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE");
  assert.equal(resolvePortalRoute(`/orders/${bagPublicNo}/exceptions/${excCreated.body.id}`)?.view, "order-exception");
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);
});

test("T43-6: Audit P1/P2 regression locks (compiled cancel cleanup, pre-unpack WH scope, partial module cap, compare lock guard & replacement SKU guard)", async () => {
  // 1) Pre-unpack cross-warehouse isolation: checked-in parcel with 0 warehouse_items still blocks receiverB
  const orderId = randomUUID();
  const groupId = randomUUID();
  const lineId = randomUUID();
  const cartId = randomUUID();
  const publicNo = `QW43R6${Date.now().toString().slice(-5)}`;
  await pool.query(`INSERT INTO commerce_carts (id, org_id, created_by, status) VALUES ($1, $2, $3, 'converted')`, [
    cartId,
    custAOrgId,
    custAUserId,
  ]);
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [orderId, publicNo, custAOrgId, custAUserId, JSON.stringify({ lines: [{ service_code: "inspection", business_days: 3, quantity: 4 }] })],
  );
  await pool.query(
    `INSERT INTO commerce_service_groups (
       id, cart_id, org_id, service_type, group_label, catalog_product_type_id,
       expected_inbound_qty, purchased_base_inspection_qty, is_full_batch_inbound,
       sampling_strategy, converted_order_id
     ) VALUES ($1, $2, $3, 'inspection', 'Reg6 Partial & Cancel Group', $4, 6, 4, true, 'designated_samples', $5)`,
    [groupId, cartId, custAOrgId, productTypeId, orderId],
  );
  // Secondary module coverage_qty = 1 total across ALL partial batches!
  await pool.query(
    `INSERT INTO commerce_group_module_coverages (service_group_id, org_id, module_code, coverage_qty, overlap_mode, unit_cents, subtotal_cents)
     VALUES ($1, $2, 'measurement', 1, 'allow_overlap', 500, 500)`,
    [groupId, custAOrgId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, 4, '{}'::jsonb, $7::jsonb)`,
    [lineId, orderId, custAOrgId, inspectionOfferId, apparelCatId, templateVersionId, JSON.stringify({ service_group_id: groupId })],
  );
  for (let i = 1; i <= 4; i++) {
    await pool.query(
      `INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, '{}'::jsonb, true)`,
      [lineId, i],
    );
  }

  const trPre = `YT43R6PRE${Date.now().toString().slice(-5)}`;
  const reconciliation = `/staff/orders/${orderId}/scope-reconciliation`;
  const noConfig = await pool.query("SELECT 1 FROM order_send_items_configs WHERE order_id=$1",[orderId]);
  assert.equal(noConfig.rowCount,0);
  const unknownWarehouse = await receiverA.fetch(reconciliation,undefined,"GET",403);
  assert.equal(unknownWarehouse.body.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.equal(unknownWarehouse.body.lines,undefined);
  // Test warehouse routing rather than inventing a config by writing it directly.
  // The local DEMO default is otherwise not linked to either Wave 43 warehouse.
  const linked = await pool.query(
    "UPDATE warehouses SET legacy_warehouse_address_id=$2 WHERE id=$1 AND legacy_warehouse_address_id IS NULL",
    [whAId,warehouseAddressId],
  );
  assert.equal(linked.rowCount,1);
  try {
    await confirmTestBatchChoice(orderId,"independent_first");
    const {rows:[config]}=await pool.query(
      "SELECT org_id,warehouse_id,warehouse_address_id FROM order_send_items_configs WHERE order_id=$1",[orderId],
    );
    assert.equal(config.org_id,custAOrgId);
    assert.equal(config.warehouse_id,whAId);
    assert.equal(config.warehouse_address_id,warehouseAddressId);
    const authorized = await receiverA.fetch(reconciliation);
    assert.equal(authorized.body.order_id,orderId);
    assert.deepEqual(authorized.body.mismatch_details,[]);
    const wrongWarehouse = await receiverB.fetch(reconciliation,undefined,"GET",403);
    assert.equal(wrongWarehouse.body.error.code,"WAREHOUSE_SCOPE_DENIED");
    assert.equal(wrongWarehouse.body.lines,undefined);
  } finally {
    await pool.query("UPDATE warehouses SET legacy_warehouse_address_id=NULL WHERE id=$1 AND legacy_warehouse_address_id=$2",
      [whAId,warehouseAddressId]);
  }
  await customerAClient.fetch(
    "/me/parcels",
    { tracking_no: trPre, address_id: warehouseAddressId, carrier_code: carrierCode, order_ids: [orderId] },
    "POST",
    201,
  );
  const phPre = await receiverA.uploadPhoto("intake_outer");
  const pkgPre = await receiverA.fetch(
    "/staff/receiving/check-in",
    { warehouse_id: whAId, tracking_no: trPre, carrier_code: carrierCode, location_id: locRecAId, outer_media_ids: [phPre] },
    "POST",
    201,
  );
  // Even BEFORE unpack (0 items), receiverB MUST be blocked 403 on context & scope-reconciliation!
  await receiverB.fetch(`/staff/sampling-plans/context?order_id=${orderId}`, undefined, "GET", 403);
  await receiverB.fetch(`/staff/orders/${orderId}/scope-reconciliation`, undefined, "GET", 403);

  // Unpack 4 items across two different SKUs (`SKU-A` x3, `SKU-B` x1) and identify
  const unp = await receiverA.fetch(
    `/staff/receiving/packages/${pkgPre.body.id}/unpack`,
    { revision: pkgPre.body.revision, batch_units: { quantity: 4, location_id: locPostAId }, complete_unpack: true },
    "POST",
    201,
  );
  const items = unp.body.items as Array<{ id: string; code: string }>;
  const idBatch1 = await receiverA.fetch(
    `/staff/packages/${pkgPre.body.id}/identify`,
    {
      revision: unp.body.revision,
      mode: "same_scope_batch",
      item_ids: [items[0]!.id, items[1]!.id, items[2]!.id],
      order_line_id: lineId,
      service_group_id: groupId,
      observed_attributes: { sku_code: "SKU-A", sku_key: "SKU-A" },
      require_label_readback: true,
      auto_create_print_job: true,
    },
    "POST",
    200,
  );
  await receiverA.fetch(
    "/staff/receiving/readback",
    { print_job_id: idBatch1.body.print_job.job.id, scanned_codes: [items[0]!.code, items[1]!.code, items[2]!.code] },
    "POST",
    200,
  );
  const revMid = (await pool.query(`SELECT revision FROM packages WHERE id = $1`, [pkgPre.body.id])).rows[0]!.revision;
  const idBatch2 = await receiverA.fetch(
    `/staff/packages/${pkgPre.body.id}/identify`,
    {
      revision: revMid,
      mode: "same_scope_batch",
      item_ids: [items[3]!.id],
      order_line_id: lineId,
      service_group_id: groupId,
      observed_attributes: { sku_code: "SKU-B", sku_key: "SKU-B" },
      require_label_readback: true,
      auto_create_print_job: true,
    },
    "POST",
    200,
  );
  await receiverA.fetch(
    "/staff/receiving/readback",
    { print_job_id: idBatch2.body.print_job.job.id, scanned_codes: [items[3]!.code] },
    "POST",
    200,
  );

  // 2) Lock + compile full batch of 4, then CANCEL compiled plan -> order_line_item_links MUST cleanly unlink!
  const lockFull = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "designated_samples",
      designated_item_ids: items.map((i) => i.id),
    },
    "POST",
    201,
  );
  await receiverA.fetch(`/staff/sampling-plans/${lockFull.body.plan.id}/compile`, {}, "POST", 200);
  await receiverA.fetch(`/staff/sampling-plans/${lockFull.body.plan.id}/cancel`, { reason: "Testing compiled plan unlink cleanup" }, "POST", 200);
  const activeLinksAfterCancel = (
    await pool.query(`SELECT 1 FROM order_line_item_links WHERE order_line_id = $1 AND unlinked_at IS NULL`, [lineId])
  ).rowCount;
  assert.equal(activeLinksAfterCancel, 0, "Cancelling a compiled full-batch plan MUST unlink deferred order_line_item_links");

  const caseRoute=`/staff/receiving/packages/${pkgPre.body.id}/exceptions`;
  async function reportOpenDamage() {
    const {rows:[state]}=await pool.query("SELECT revision FROM packages WHERE id=$1",[pkgPre.body.id]);
    const {body:report}=await receiverA.fetch(caseRoute,{
      revision:state.revision,exception_type:"damaged_item",scope_level:"item_level",item_id:items[0]!.id,
      order_line_id:lineId,note:"Observed damage during receiving review; set the affected item aside.",
    },"POST",201);
    return report;
  }
  async function closeDamage(id:string) {
    await receiverA.fetch(`/staff/receiving/exceptions/${id}/resolve`,{
      note:"Verified the sample remains inspectable and documented the observed damage.",
      resolve_order_blocks:false,
    },"POST",200);
  }
  const intakeHold=await reportOpenDamage();
  const {body:heldContext}=await receiverA.fetch(`/staff/sampling-plans/context?package_id=${pkgPre.body.id}`);
  const heldLine=heldContext.lines.find((line:{order_line_id:string})=>line.order_line_id===lineId);
  assert.equal(heldLine.receiving_review_pending_qty,1);
  assert(!heldLine.eligible_candidates.some((sample:{id:string})=>sample.id===items[0]!.id));
  assert(heldLine.eligible_candidates.some((sample:{id:string})=>sample.id===items[1]!.id));
  await closeDamage(intakeHold.id);

  // 3) Re-lock & compile partial batch 1 (items[0], items[1]) -> uses the 1 measurement quota!
  const p1 = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "designated_samples",
      designated_item_ids: [items[0]!.id, items[1]!.id],
      allow_partial_batch: true,
    },
    "POST",
    201,
  );
  const afterLockHold=await reportOpenDamage();
  const blockedCompile=await receiverA.fetch(`/staff/sampling-plans/${p1.body.plan.id}/compile`,{},"POST",409);
  assert.equal(blockedCompile.body.error.code,"RECEIVING_EXCEPTION_REVIEW_REQUIRED");
  assert.equal((await pool.query("SELECT id FROM compiled_task_batches WHERE plan_version_id=$1",[p1.body.plan.id])).rowCount,0);
  await closeDamage(afterLockHold.id);
  await receiverA.fetch(`/staff/sampling-plans/${p1.body.plan.id}/compile`, {}, "POST", 200);
  const compiledHold=await reportOpenDamage();
  const {rows:[pending]}=await pool.query(`
    SELECT t.id,t.revision FROM inspection_tasks t JOIN order_line_item_links link ON link.id=t.assignment_id
    WHERE t.sampling_plan_version_id=$1 AND link.item_id=$2 AND t.state='READY'`,[p1.body.plan.id,items[0]!.id]);
  assert(pending,"The affected item must have a real queued inspection before the new exception");
  const queue=(await inspectorA.fetch(`/staff/queue?warehouse_id=${whAId}&limit=200`)).body.tasks;
  const heldTask=queue.find((task:{id:string})=>task.id===pending.id);
  assert.equal(heldTask?.receiving_review_pending,true);
  assert.equal(heldTask?.can_claim,false);
  const otherTask=queue.find((task:{id:string;order_line_id:string})=>task.id!==pending.id && task.order_line_id===lineId);
  assert.equal(otherTask?.receiving_review_pending,false);
  assert.equal(otherTask?.can_claim,true);
  const heldDetail=await inspectorA.fetch(`/staff/inspection-tasks/${pending.id}`);
  assert.equal(heldDetail.body.receiving_review_pending,true);
  assert.equal(heldDetail.body.can_claim,false);
  const blockedStart=await inspectorA.fetch(`/staff/inspection-tasks/${pending.id}/start`,
    {revision:pending.revision},"POST",409);
  assert.equal(blockedStart.body.error.code,"RECEIVING_EXCEPTION_REVIEW_REQUIRED");
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1",[pending.id])).rows[0].state,"READY");
  await closeDamage(compiledHold.id);

  // Cross-SKU replacement MUST fail 409 REPLACEMENT_OUT_OF_SCOPE even if same_approved_scope: true is passed!
  const crossSkuRepErr = await receiverA.fetch(
    `/staff/sampling-plans/${p1.body.plan.id}/replace`,
    {
      original_item_id: items[0]!.id,
      replacement_item_id: items[3]!.id,
      reason_code: "damaged",
      reason_note: "Attempt cross-SKU swap without authorization",
      same_approved_scope: true,
    },
    "POST",
    409,
  );
  assert.equal(crossSkuRepErr.body.error.code, "REPLACEMENT_OUT_OF_SCOPE");

  // Partial batch 2 (items[2], items[3]) -> MUST allocate 0 additional measurement modules (total <= 1)!
  const p2 = await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: groupId,
      selection_method: "designated_samples",
      designated_item_ids: [items[2]!.id, items[3]!.id],
      allow_partial_batch: true,
    },
    "POST",
    201,
  );
  await receiverA.fetch(`/staff/sampling-plans/${p2.body.plan.id}/compile`, {}, "POST", 200);
  const totalMeas = (
    await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM sampling_plan_items spi
       JOIN sampling_plan_versions spv ON spv.id = spi.plan_version_id
       WHERE spv.order_line_id = $1 AND spv.status IN ('locked', 'compiled')
         AND 'measurement' = ANY(spi.assigned_modules)`,
      [lineId],
    )
  ).rows[0]!.n;
  assert.equal(totalMeas, 1, "Multiple partial batches MUST NOT double-allocate secondary module coverage");

  // 4) Compare plan CANNOT be locked incomplete via allow_partial_batch: true or non-full method!
  const cmpOrdId = randomUUID();
  const cmpLineId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, public_no, org_id, created_by, state, paid_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'awaiting_samples', now(), $5::jsonb)`,
    [cmpOrdId, `QW43CMP${Date.now().toString().slice(-5)}`, custAOrgId, custAUserId, JSON.stringify({ lines: [{ service_code: "compare", business_days: 3, quantity: 3 }] })],
  );
  await pool.query(
    `INSERT INTO order_lines (id, order_id, org_id, offer_id, category_id, template_version_id, quantity, attributes, options)
     VALUES ($1, $2, $3, $4, $5, $6, 3, '{}'::jsonb, '{}'::jsonb)`,
    [cmpLineId, cmpOrdId, custAOrgId, compareOfferId, apparelCatId, compareTemplateVersionId],
  );
  for (let i = 1; i <= 3; i++) {
    await pool.query(`INSERT INTO expected_items (order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, '{}'::jsonb, true)`, [cmpLineId, i]);
  }
  const cmpRecv = await checkInUnpackAndIdentify({
    custClient: customerAClient,
    recClient: receiverA,
    warehouseId: whAId,
    locRecId: locRecAId,
    locPostId: locPostAId,
    orderIds: [cmpOrdId],
    orderLineId: cmpLineId,
    skuBatches: [{ skuKey: "CMP-REG", qty: 2 }],
  });
  await receiverA.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: cmpOrdId,
      order_line_id: cmpLineId,
      selection_method: "designated_samples",
      designated_item_ids: cmpRecv.identifiedIds,
      allow_partial_batch: true,
    },
    "POST",
    409,
  );
});
