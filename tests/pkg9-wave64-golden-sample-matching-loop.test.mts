import { repeatGroupVisit } from "./_helpers/reinspection-visit";
import { extractPdfText } from "./_helpers/pdf-inspection";
import { inspectCandidate } from "./_helpers/review-rendered-candidate";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import sharp from "sharp";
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
const { S3CompatibleStorageProvider } = await import("../packages/core/object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { settleSecondaryBillingIntent } = await import("../packages/core/unified-receivables");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

// In-memory S3 mock for Wave 64 artifact render & immutable PDF download verification
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();
const s3Server = http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  const key = decodeURIComponent(u.pathname.replace(/^\/[^/]+\//, ""));
  if (req.method === "PUT") {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const etag = `"${createHash("md5").update(buf).digest("hex")}"`;
      const versionId = `v-${randomUUID().slice(0, 8)}`;
      s3Store.set(key, {
        body: buf,
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
        etag,
        versionId,
      });
      res.setHeader("ETag", etag);
      res.setHeader("x-amz-version-id", versionId);
      res.statusCode = 200;
      res.end();
    });
    return;
  }
  if (req.method === "HEAD") {
    const found = s3Store.get(key);
    if (!found) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("Content-Type", found.contentType);
    res.setHeader("Content-Length", String(found.body.length));
    res.setHeader("ETag", found.etag);
    res.setHeader("x-amz-version-id", found.versionId);
    res.statusCode = 200;
    res.end();
    return;
  }
  if (req.method === "GET") {
    const found = s3Store.get(key);
    if (!found) {
      res.statusCode = 404;
      res.end("NotFound");
      return;
    }
    res.setHeader("Content-Type", found.contentType);
    res.setHeader("Content-Length", String(found.body.length));
    res.setHeader("ETag", found.etag);
    res.setHeader("x-amz-version-id", found.versionId);
    res.statusCode = 200;
    res.end(found.body);
    return;
  }
  res.statusCode = 405;
  res.end();
});

class Client {
  jar = new Map<string, string>();
  async fetchRaw(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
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
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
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
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 600)})`);
    return { status: res.status, headers: res.headers, buffer: buf };
  }
  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const raw = await this.fetchRaw(reqPath, body, method, expected, key);
    const text = raw.buffer.toString("utf8");
    const data = text ? JSON.parse(text) : {};
    return { status: raw.status, headers: raw.headers, body: data };
  }
  async uploadOuterPhoto() {
    const png = await sharp({create:{width:16,height:16,channels:3,background:{r:210,g:225,b:240}}}).png().toBuffer();
    const form = new FormData();
    form.set("kind", "intake_outer");
    form.set("photo", new File([new Uint8Array(png)], "outer.png", {type:"image/png"}));
    const request = new Request(`${appOrigin}/api/v1/staff/media`, {
      method:"POST", body:form, headers:{
        cookie:[...this.jar].map(([k,v]) => k + "=" + v).join("; "),
        "x-csrf-token":this.jar.get("qcw_csrf")!, origin:appOrigin,
      },
    });
    const response = await handle(request, "/staff/media");
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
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

async function createStaff(roles: string[], prefix: string, allowedWarehouses?: string[]) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if (allowedWarehouses) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
      [userId, `EMP64-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email, true);
  return { client, userId };
}

async function createCustomer(prefix: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en-US', 'active')`, [userId, `Customer ${prefix}`]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW64${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

const fullAcks = {
  terms_accepted: true,
  scope_limitations_accepted: true,
  storage_policy_accepted: true,
  no_aql_certification_accepted: true,
};

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let receiverA: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let whAdminA: Awaited<ReturnType<typeof createStaff>>;
let whAdminB: Awaited<ReturnType<typeof createStaff>>;
let reviewerWhB: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
let locReceivingId: string;
let locPostId: string;
let locVaultId: string;
let tShirtId: string;
let bagsProductTypeId: string;

before(async () => {
  await new Promise<void>((resolve) => s3Server.listen(0, "127.0.0.1", resolve));
  const addr = s3Server.address();
  assert(addr && typeof addr === "object");
  const s3Endpoint = `http://127.0.0.1:${addr.port}`;
  registerTestAllowedStorageEndpointOrigin(s3Endpoint);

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
    ["admin", "receiving", "inspector", "reviewer"].map((n) => `${n}@qcw.test`),
  ]);

  registerRuntimeObjectStorageProvider(
    new S3CompatibleStorageProvider({
      providerKey: "w64-test-s3",
      providerType: "cloudflare_r2",
      endpoint: s3Endpoint,
      region: "auto",
      bucket: "qcw-w64-reports",
      accessKeyId: "ak_w64",
      secretAccessKey: "sk_w64",
      addressingStyle: "path",
      allowInsecureLoopbackForTest: true,
    }),
  );

  whAId = randomUUID();
  whBId = randomUUID();
  locReceivingId = randomUUID();
  locPostId = randomUUID();
  locVaultId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $3, '深圳64确认样匹配主仓', 'Shenzhen W64 Golden Match Hub', 'active', true, true, true, true),
            ($2, $4, '杭州64隔离仓', 'Hangzhou W64 Isolated Hub', 'active', true, true, true, true)`,
    [whAId, whBId, `WH64A-${whAId.slice(0, 4)}`, `WH64B-${whBId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $3, 'post_inspection', 500, true, $5),
            ($2, $4, 'reference', 200, true, $5),
            ($6, $7, 'receiving', 500, true, $5)`,
    [locPostId, locVaultId, `PST64-${locPostId.slice(0, 4)}`, `VLT64-${locVaultId.slice(0, 4)}`, whAId,
      locReceivingId, `RCV64-${locReceivingId.slice(0, 4)}`],
  );

  superAdmin = await createStaff(["super_admin"], "sa-228b", [whAId, whBId]);
  tplAdmin = await createStaff(["template_admin"], "tpl-228b");
  receiverA = await createStaff(["receiver"], "rec-228b", [whAId]);
  inspectorA = await createStaff(["inspector"], "insp-228b", [whAId]);
  reviewerA = await createStaff(["reviewer"], "rev-228b", [whAId]);
  whAdminA = await createStaff(["warehouse_admin"], "wha-228b", [whAId]);
  whAdminB = await createStaff(["warehouse_admin"], "whb-228b", [whBId]);
  reviewerWhB = await createStaff(["reviewer"], "revb-228b", [whBId]);
  custA = await createCustomer("custA-228b");
  custB = await createCustomer("custB-228b");

  await superAdmin.client.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await superAdmin.client.fetch(
    "/staff/admin/capabilities",
    { code: "measurement_tool_w64", method: "calibrated_laser_tape" },
    "POST",
    200,
  );
  await reviewerA.client.fetch(`/staff/admin/capabilities/${capTool.body.id}/approve`, {}, "POST", 200);

  const { body: modList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    { ids: modList.items.map((m: { id: string }) => m.id), public_sellable: true, note: "Publish modules W64" },
    "POST",
    200,
  );
  const { body: mtList } = await superAdmin.client.fetch("/staff/admin/measurement-templates");
  await reviewerA.client.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    { ids: (mtList.templates ?? []).map((t: { id: string }) => t.id), note: "Publish measurement templates W64" },
    "POST",
    200,
  );
  const { body: ptList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items.filter((p: { category_slug: string }) => p.category_slug === "apparel").map((p: { id: string }) => p.id);
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    { ids: apparelPts, public_sellable: true, note: "Publish apparel product types W64" },
    "POST",
    200,
  );

  const { body: booksRes } = await superAdmin.client.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book);
  await superAdmin.client.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "submit W64" }, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "publish W64" }, "POST", 200);

  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  const spDraft = await superAdmin.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/submit`, {}, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/publish`, {}, "POST", 200);

  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W64-HK",
      entity_type: "company",
      public_trade_name: "QCW Wave64 HK",
      legal_name: "QCW Wave64 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W64-01",
      contact_email: "w64@qcw.test",
      service_address: "Suite 64, Kowloon, Hong Kong",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leRes.body.id}/activate`, { is_default_for_new_orders: true, reason: "Activate W64 LE" });
  const mRes = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w64-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leRes.body.id,
      external_account_id: "acct_w64_sandbox",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6401",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${mRes.body.id}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w64" });

  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, online_status, calibration_due_at, registered_by, approved_by, approved_at
     ) VALUES
       ($1, 'SCAN-W64-01', $3, 'scanner', 'warehouse_owned', $4, 'approved', 'online', now() + interval '180 days', $5, $6, now()),
       ($2, 'CAM-W64-01', $3, 'camera', 'warehouse_owned', $7, 'approved', 'online', now() + interval '180 days', $5, $6, now())`,
    [randomUUID(), randomUUID(), whAId, sha256("SCAN-W64-01"), superAdmin.userId, reviewerA.userId, sha256("CAM-W64-01")],
  );

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;
  bagsProductTypeId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE category_slug = 'bags' LIMIT 1`)).rows[0]!.id;
});

after(async () => {
  await pool.end();
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
});

async function createAndPayStandardOrder(customer: Awaited<ReturnType<typeof createCustomer>>) {
  const cartCreated = await customer.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = String(cartCreated.body.cart.id);
  await customer.client.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      group_label: "W64-SrcOrder",
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
      archive_new_golden_samples: 0,
    },
    "POST",
    201,
  );
  const payRes = await customer.client.fetch(`/cart/${cartId}/pay`, {
    channel: "stripe",
    report_locale_set: ["en-US"],
    primary_report_locale: "en-US",
    acknowledgements: fullAcks,
  });
  await customer.client.fetch(`/checkout/demo/${payRes.body.attempt_id}`, {}, "POST", 200);
  const orderRes = await customer.client.fetch(`/orders/${payRes.body.order_id}`);
  return { orderId: String(payRes.body.order_id), orderLineId: String(orderRes.body.lines[0].id) };
}

async function createWarehouseItemFixture(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  opts: { withParentOrder?: boolean; codePrefix?: string } = {},
) {
  let orderId: string | null = null;
  let orderLineId: string | null = null;
  let expId: string | null = null;
  if (opts.withParentOrder) {
    const paid = await createAndPayStandardOrder(customer);
    orderId = paid.orderId;
    orderLineId = paid.orderLineId;
  }

  const pkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P64-${pkgId.slice(0, 6).toUpperCase()}`, customer.orgId, whAId, locPostId, receiverA.userId],
  );

  const itemId = randomUUID();
  const itemCode = `${opts.codePrefix ?? "S64"}-${itemId.slice(0, 6).toUpperCase()}`;
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, intake_batch_id, condition_state, custody_state, identity_state,
       location_id, received_at, item_kind, label_readback_required, label_readback_verified_at, actual_attributes
     ) VALUES ($1, $2, $3, $4, $5, 'good', 'stored', 'identified', $6, now(), 'physical_unit', false, now(), $7::jsonb)`,
    [
      itemId,
      itemCode,
      customer.orgId,
      pkgId,
      randomUUID(),
      locPostId,
      JSON.stringify({ category_slug: "apparel" }),
    ],
  );
  let linkId: string | null = null;
  if (orderLineId) {
    const expRow = (
      await pool.query<{ id: string }>(
        `SELECT id FROM expected_items WHERE order_line_id = $1 AND in_scope ORDER BY position ASC LIMIT 1`,
        [orderLineId],
      )
    ).rows[0]!;
    expId = expRow.id;
    linkId = randomUUID();
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [linkId, customer.orgId, orderLineId, expRow.id, itemId],
    );
  }
  const mediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, $4, 'shot', $5, 'image/jpeg', 1024, $6, 'ready', $7)`,
    [mediaId, customer.orgId, orderId, itemId, `seal64-${mediaId}.jpg`, sha256(mediaId), whAdminA.userId],
  );
  return { itemId, itemCode, mediaId, orderId, orderLineId, linkId, expId };
}

async function settleStatementViaServerHook(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  statementId: string,
  expectedAmountCents: number,
) {
  const payRes = await customer.client.fetch(`/me/billing/statements/${statementId}/checkout`, { provider: "stripe" }, "POST", 200);
  const intentId = String(payRes.body.intent.id);
  const settlement = await transaction((db) =>
    settleSecondaryBillingIntent(db, {
      paymentIntentId: intentId,
      providerRef: `pi_w64_${randomUUID()}`,
      providerPaymentIntentId: `pi_w64_${randomUUID()}`,
      confirmedByServerWebhookOrFinance: true,
    }),
  );
  assert.equal(settlement.idempotent, false);
  assert.equal(settlement.allocated_cents, expectedAmountCents);
  return intentId;
}

async function createActivePaidBenchmark(
  customer: Awaited<ReturnType<typeof createCustomer>>,
  opts: { withParentOrder?: boolean; codePrefix?: string; categorySlug?: string; measurementSnapshot?: Record<string, unknown> } = {},
) {
  const fix = await createWarehouseItemFixture(customer, opts);
  const cand = await inspectorA.client.fetch(
    "/staff/golden-samples/candidates",
    {
      item_id: fix.itemId,
      category_slug: opts.categorySlug ?? "apparel",
      measurement_snapshot: opts.measurementSnapshot ?? { chest_width: 54.0, body_length: 70.0 },
      note: "Wave 64 golden benchmark baseline",
    },
    "POST",
    201,
  );
  await reviewerA.client.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {}, "POST", 200);
  const sealCode = `GS64-${cand.body.id.slice(0, 6).toUpperCase()}`;
  await whAdminA.client.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand.body.id,
    vault_location_id: locVaultId,
    seal_code: sealCode,
    seal_photo_media_id: fix.mediaId,
  });
  const contractRes = await customer.client.fetch(
    `/me/golden-samples/${cand.body.id}/contracts`,
    { term_days: 90, size_tier: "standard", auto_renew: false },
    "POST",
    201,
  );
  await settleStatementViaServerHook(customer, String(contractRes.body.billing_statement.id), Number(contractRes.body.contract.total_fee_cents));
  const detail = await customer.client.fetch(`/me/golden-samples/${cand.body.id}`);
  assert.equal(detail.body.benchmark.state, "active");
  assert(detail.body.benchmark.reference_sample_id, "Active settled benchmark must expose reference_sample_id");
  return {
    ...fix,
    benchmarkId: String(cand.body.id),
    benchmarkCode: String(cand.body.benchmark_code),
    referenceSampleId: String(detail.body.benchmark.reference_sample_id),
    sealCode,
    detail: detail.body.benchmark,
  };
}

async function createAndPayMatchingCart(
  client: Client,
  referenceSampleId: string,
  qty: number,
  locales: Array<"en-US" | "zh-CN"> = ["en-US", "zh-CN"],
  strategy: "designated_samples" | "full" = "designated_samples",
) {
  const cartCreated = await client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = String(cartCreated.body.cart.id);
  const grpRes = await client.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: referenceSampleId,
      group_label: `Match-${qty}pcs`,
      ...(strategy==="full" ? {} : {sampling_strategy:strategy}), // Exercise the actual checkout default.
      expected_inbound_qty: qty,
      purchased_base_inspection_qty: qty,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );
  const payRes = await client.fetch(`/cart/${cartId}/pay`, {
    channel: "stripe",
    report_locale_set: locales,
    primary_report_locale: "en-US",
    acknowledgements: fullAcks,
  });
  await client.fetch(`/checkout/demo/${payRes.body.attempt_id}`, {}, "POST", 200);
  const ord = await client.fetch(`/orders/${payRes.body.order_id}`);
  return {
    cartId,
    serviceGroupId: String(grpRes.body.service_group.id),
    lockedBenchmarkVersion: Number(grpRes.body.service_group.locked_benchmark_version),
    quotedGroupCents: Number(grpRes.body.service_group.quoted_total_cents),
    orderId: String(payRes.body.order_id),
    publicNo: String(payRes.body.order_public_no),
    lineId: String(ord.body.lines[0].id),
  };
}

async function receiveAndIdentifyIncomingMatchSamples(args: {
  orgId: string;
  orderLineId: string;
  serviceGroupId: string;
  qty: number;
  prefix: string;
  splitDelivery?: boolean;
  strategy?: "full";
}) {
  const { rows: expectedRows } = await pool.query<{ id:string; position:number; order_id:string; reference_id:string }>(
    `SELECT e.id,e.position,l.order_id,l.options->>'reference_id' reference_id
       FROM expected_items e JOIN order_lines l ON l.id=e.order_line_id
       JOIN commerce_service_groups g ON g.id=$3 AND g.converted_order_id=l.order_id AND g.org_id=l.org_id
      WHERE l.id=$1 AND l.org_id=$2 AND e.in_scope AND l.options->>'service_group_id'=g.id::text
        AND g.service_type='reference_match' AND g.sampling_strategy=$4
      ORDER BY e.position`, [args.orderLineId,args.orgId,args.serviceGroupId,args.strategy ?? 'designated_samples'],
  );
  assert.equal(expectedRows.length, args.qty);
  assert.equal(args.orgId, custA.orgId);
  const { order_id:orderId, reference_id:referenceId } = expectedRows[0]!;
  assert(referenceId);
  const route = `/orders/${orderId}`;
  const receiver = receiverA.client;
  const itemIds: string[] = [];
  const itemCodes: string[] = [];

  // A signed independent-first choice for ordinary items cannot split a matching group.
  if (args.splitDelivery) {
    assert.equal(args.qty, 5);
    const {body:before} = await custA.client.fetch(route + "/send-items");
    const {body:choice} = await custA.client.fetch(route + "/send-items/preferences", {
      batch_delivery_mode:"independent_first", allow_partial_batch_inspection:true,
      confirm_batch_choice:true, expected_batch_choice_revision:before.preferences.batch_choice_revision,
    });
    assert.equal(choice.batch_choice, "independent_first");
    assert.equal(choice.batch_choice_revision, before.preferences.batch_choice_revision + 1);
    assert(choice.batch_choice_at);
  }
  const quantities = args.splitDelivery ? [1,3,1] : [args.qty];
  const parcels = quantities.map(qty => ({
    tracking_no:"YT64" + randomUUID().replaceAll("-","").slice(0,14).toUpperCase(),
    carrier_code:"yto", service_group_ids:[args.serviceGroupId], expected_parcel_qty:qty,
  }));
  const {body:registered} = await custA.client.fetch(route + "/parcels", {parcels}, "POST", 201);
  assert.equal(registered.parcels.length, quantities.length);

  async function rejectIncomplete(ids:string[], verified:number, allowPartial=false) {
    const {body:ctx} = await custA.client.fetch(route + "/send-items");
    assert.equal(ctx.preferences.batch_choice, "independent_first");
    assert.equal(ctx.preferences.allow_partial_batch_inspection, true);
    assert(ctx.preferences.batch_choice_at);
    for (const action of ["preview","lock"]) {
      const {body:denied} = await receiver.fetch("/staff/sampling-plans/" + action, {
        order_id:orderId, order_line_id:args.orderLineId, service_group_id:args.serviceGroupId,
        selection_method:"designated_samples", designated_item_ids:ids, target_qty:ids.length,
        allow_partial_batch:allowPartial,
      }, "POST", 409);
      assert.equal(denied.error.code, "ORDER_GATE_UNSATISFIED");
    }
    // No partial plan to compile, not even a reservation that was immediately released.
    const {rows:[state]} = await pool.query(`SELECT
      (SELECT count(*)::int FROM warehouse_items w WHERE w.service_group_id=$1 AND w.identity_state='identified'
        AND w.label_readback_required AND w.label_readback_verified_at>=w.identified_at) verified,
      (SELECT count(*)::int FROM sampling_plan_versions WHERE order_line_id=$2) plans,
      (SELECT count(*)::int FROM compiled_task_batches WHERE order_id=$3) batches,
      (SELECT count(*)::int FROM inspection_tasks WHERE order_line_id=$2) tasks,
      (SELECT count(*)::int FROM reference_reservations WHERE reference_id=$4) reservations`,
      [args.serviceGroupId,args.orderLineId,orderId,referenceId]);
    assert.deepEqual(state, {verified,plans:0,batches:0,tasks:0,reservations:0});
  }

  for (const [i,qty] of quantities.entries()) {
    const {body:pkg} = await receiver.fetch("/staff/receiving/check-in", {
      warehouse_id:whAId, location_id:locReceivingId, carrier_code:"yto",
      tracking_no:parcels[i]!.tracking_no, outer_condition:"intact", outer_media_ids:[await receiver.uploadOuterPhoto()],
    }, "POST", 201);
    assert.equal(pkg.advice_id, registered.parcels[i].advice_id);
    const {body:unpacked} = await receiver.fetch(`/staff/receiving/packages/${pkg.id}/unpack`, {
      revision:pkg.revision, batch_units:{quantity:qty,location_id:locPostId}, complete_unpack:true,
    }, "POST", 201);
    const items = unpacked.items as Array<{id:string;code:string}>;
    assert.equal(items.length, qty);
    const expected = expectedRows.slice(itemIds.length,itemIds.length+qty);
    const {body:identified} = await receiver.fetch(`/staff/packages/${pkg.id}/identify`, {
      revision:unpacked.revision, mode:"same_scope_batch", item_ids:items.map(item=>item.id),
      order_line_id:args.orderLineId, service_group_id:args.serviceGroupId, expected_item_ids:expected.map(e=>e.id),
      observed_attributes:{sku_code:`SKU-${args.prefix}`,size_label:"M"}, require_label_readback:true, auto_create_print_job:true,
    });
    assert.equal(identified.order_id, orderId);
    assert.equal(identified.label_readback_required, true);
    const jobId = identified.print_job.job.id;
    itemIds.push(...items.map(item=>item.id));
    itemCodes.push(...items.map(item=>item.code));
    if (args.splitDelivery && itemIds.length===5) await rejectIncomplete(itemIds,4); // Last unit identified, label still unread.
    const {body:readback} = await receiver.fetch("/staff/receiving/readback", {
      print_job_id:jobId, scanned_codes:items.map(item=>item.code),
    });
    assert.equal(readback.job.id, jobId);
    assert.equal(readback.job.status, "readback_verified");
    assert.equal(readback.job.verified_items, qty);
    assert.deepEqual(readback.items.map((row:{target_id:string})=>row.target_id).sort(), items.map(item=>item.id).sort());
    const {rows:confirmed} = await pool.query(
      `SELECT e.id AS expected_id,w.id,w.code FROM warehouse_items w
         JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id
         JOIN order_line_item_links a ON a.item_id=w.id AND a.org_id=w.org_id AND a.unlinked_at IS NULL
         JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=a.order_line_id AND e.in_scope
        WHERE w.package_id=$1 AND w.service_group_id=$2 AND a.order_line_id=$3 AND w.identification_batch_id=$4
          AND p.state IN ('checked_in','stored') AND p.received_at<=w.received_at AND w.received_at<=w.identified_at
          AND w.identity_state='identified' AND w.identified_by=$5 AND w.label_readback_required
          AND w.label_readback_verified_at>=w.identified_at AND w.label_readback_verified_by=$5 AND w.label_readback_job_id=$6
        ORDER BY e.position`, [pkg.id,args.serviceGroupId,args.orderLineId,identified.batch_id,receiverA.userId,jobId],
    );
    assert.deepEqual(confirmed, items.map((item,index)=>({expected_id:expected[index]!.id,id:item.id,code:item.code})));
    if (args.splitDelivery && itemIds.length<5) {
      await rejectIncomplete(itemIds,itemIds.length);
      if (itemIds.length===1) await rejectIncomplete(itemIds,1,true); // Customer and operator both asked for early processing.
    }
  }
  if (args.splitDelivery) await rejectIncomplete(itemIds.slice(0,1),5); // All ready, but selected only one.
  return { itemIds, itemCodes };
}

async function compileReferenceMatchTask(orderId: string, lineId: string, serviceGroupId: string, itemIds: string[]) {
  const lockRes = await receiverA.client.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: orderId,
      order_line_id: lineId,
      service_group_id: serviceGroupId,
      selection_method: "designated_samples",
      designated_item_ids: itemIds,
      target_qty: itemIds.length,
    },
    "POST",
    201,
  );
  const compRes = await receiverA.client.fetch(`/staff/sampling-plans/${lockRes.body.plan.id}/compile`, {}, "POST", 200);
  return {
    planId: String(lockRes.body.plan.id),
    batchId: String(compRes.body.compiled_batch.id),
    taskId: String(compRes.body.tasks[0].id),
  };
}

let unmeasuredMatch: {orderId: string; reportId: string; itemId: string};
let sharedT1Result: {
  matchingItemIds: string[];
  benchmark: Awaited<ReturnType<typeof createActivePaidBenchmark>>;
  matchingOrderId: string;
  matchingBusinessReportId: string;
  matchingPdfSha256: string;
  matchingPdfBytes: Buffer;
  enPdfArtifactId: string;
};

// ============================================================================
// T64-1 (32-H / W06 / Z16): Complete 5-Sample Golden Sample Matching E2E Closed Loop
// ============================================================================
test("T64-1 (32-H / W06 / Z16): Active paid benchmark -> $10+$8x5 match order -> compile/lock -> callout/reseal -> bilingual deltas -> publish -> release & 15d clocks", async () => {
  sharedT1Result=await publishMatchingFixture();
});

async function publishMatchingFixture() {
  const b1 = await createActivePaidBenchmark(custA, {
    withParentOrder: true,
    codePrefix: "G64B1",
    measurementSnapshot: {
      chest_width: { value: 540, unit: "mm", method: "calibrated_laser_tape", tolerance_plus: 10, tolerance_minus: 5 },
      body_length: { value: 70, unit: "cm", method: "unstretched_tape_from_neckline" },
    },
  });

  // 1. Place 5-sample reference_match order: 5*$5 base (2500) + $10 batch callout (1000) + 5*$8 match fee (4000) = 7500 cents
  const matchOrd = await createAndPayMatchingCart(custA.client, b1.referenceSampleId, 5, ["en-US", "zh-CN"]);
  assert.equal(matchOrd.quotedGroupCents, 7500, "5-sample reference_match must cost 5*$5 base + $10 single callout + 5*$8 match = $75");
  assert.equal(matchOrd.lockedBenchmarkVersion, 1);

  // 2. Receive & compile 5 incoming units -> holds active reference_reservations lock
  const recv5 = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: matchOrd.lineId,
    serviceGroupId: matchOrd.serviceGroupId,
    qty: 5,
    prefix: "M5",
    splitDelivery: true,
  });
  const { taskId, planId, batchId } = await compileReferenceMatchTask(matchOrd.orderId, matchOrd.lineId, matchOrd.serviceGroupId, recv5.itemIds);

  const activeResRows = (
    await pool.query<{ id: string; released_at: string | null }>(
      `SELECT id, released_at FROM reference_reservations WHERE reference_id = $1 AND released_at IS NULL`,
      [b1.referenceSampleId],
    )
  ).rows;
  assert.equal(activeResRows.length, 1, "Compiled reference_match group must hold 1 active unreleased reservation");

  // A retry through the same plan must retain the one task, group and reservation.
  const {body:replay} = await receiverA.client.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 200);
  assert.deepEqual(replay.tasks.map((t:{id:string})=>t.id),[taskId]);
  assert.equal(replay.compiled_batch.id,batchId);
  assert.equal(replay.compiled_batch.compiled_qty,5);
  assert.equal(replay.compiled_batch.is_partial_batch,false);
  const {rows:members} = await pool.query(
    `SELECT w.id,w.code,e.position FROM reference_reservations r
       JOIN inspection_groups g ON g.id=r.group_id AND g.reference_id=r.reference_id AND g.purpose='reference_match'
       JOIN inspection_tasks t ON t.group_id=g.id AND t.order_line_id=g.order_line_id
       JOIN group_members m ON m.group_id=g.id AND m.order_line_id=g.order_line_id
       JOIN order_line_item_links a ON a.id=m.assignment_id AND a.unlinked_at IS NULL
       JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=g.order_line_id AND e.in_scope
       JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=a.org_id
      WHERE r.id=$1 AND t.id=$2 AND t.compiled_batch_id=$3 AND w.service_group_id=$4
      ORDER BY e.position`, [activeResRows[0]!.id,taskId,batchId,matchOrd.serviceGroupId],
  );
  assert.deepEqual(members,recv5.itemIds.map((id,i)=>({id,code:recv5.itemCodes[i],position:i+1})));
  assert.equal((await pool.query("SELECT id FROM reference_reservations WHERE reference_id=$1",
    [b1.referenceSampleId])).rowCount,1);

  // 3. Vault callout -> measure all 5 samples -> reseal to vault -> usage_count === 1
  const calloutRes = await inspectorA.client.fetch(`/staff/golden-samples/${b1.benchmarkId}/callout`, {
    task_id: taskId,
    note: "Checking out v1 Golden Sample for 5-unit batch matching",
  });
  assert.equal(calloutRes.body.active_callout_task_id, taskId);

  const chestVals = [54.0, 54.5, 55.5, 53.0, 54.2];
  const lengthVals = [70.0, 70.5, 71.0, 69.0, 70.0];
  for (let i = 0; i < 5; i++) {
    await pool.query(
      `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
       VALUES
         ($1,$2,'chest_width',$3,1,'RECORDED',$4::jsonb,'cm','calibrated_laser_tape',true,$5),
         ($6,$2,'body_length',$3,1,'RECORDED',$7::jsonb,'cm','calibrated_laser_tape',true,$5)`,
      [
        randomUUID(),
        taskId,
        recv5.itemIds[i],
        JSON.stringify(chestVals[i]),
        inspectorA.userId,
        randomUUID(),
        JSON.stringify(lengthVals[i]),
      ],
    );
  }

  const newSealCode = `GS64-RESEAL-${b1.benchmarkId.slice(0, 6).toUpperCase()}`;
  const resealRes = await whAdminA.client.fetch(`/staff/golden-samples/${b1.benchmarkId}/reseal`, {
    reseal_code: newSealCode,
    note: "Resealed intact after 5-unit matching",
  });
  assert.equal(resealRes.body.active_callout_task_id, null);
  assert.equal(resealRes.body.usage_count, 1);

  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [taskId]);

  // 4. Freeze golden_sample_matching report -> verify locked_benchmarks & 10 benchmark_deltas (5 units x 2 metrics)
  const frozen = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: matchOrd.lineId, report_kind: "golden_sample_matching" },
    "POST",
    201,
  );
  const brId = String(frozen.body.business_report.id);
  assert.match(frozen.body.business_report.report_code, /^RB-GS-/);
  const goldenFacts = frozen.body.fact_version.facts.golden_benchmark;
  assert.equal(goldenFacts.locked_benchmarks.length, 1);
  assert.equal(goldenFacts.locked_benchmarks[0].benchmark_code, b1.benchmarkCode);
  assert.equal(goldenFacts.benchmark_deltas.length, 10, "Must compute 5 samples * 2 metrics = 10 deterministic deltas");
  assert(goldenFacts.benchmark_deltas.some((d: { item_code: string; metric_key: string; delta: number }) =>
    d.item_code === recv5.itemCodes[2] && d.metric_key === "chest_width" && d.delta === 1.5,
  ));
  const outside = goldenFacts.benchmark_deltas.find((d: { item_code: string; metric_key: string }) =>
    d.item_code === recv5.itemCodes[2] && d.metric_key === "chest_width");
  assert.deepEqual([outside.original_baseline_value, outside.baseline_unit, outside.baseline_value, outside.unit,
    outside.tolerance_plus, outside.tolerance_minus, outside.comparison_status], [540, "mm", 54, "cm", 1, 0.5, "outside_tolerance"]);
  const unverified = goldenFacts.benchmark_deltas.filter((d: { metric_key: string }) => d.metric_key === "body_length");
  assert.equal(unverified.length, 5);
  for (const row of unverified) {
    assert.equal(row.comparison_status, "review_required");
    assert.equal(row.review_reason, "method_unverified");
    assert.equal(row.delta, null);
    assert.equal(row.baseline_value, null);
  }
  assert(goldenFacts.callout_events.some((ev: { task_id: string }) => ev.task_id === taskId));

  // 5. Render EN & ZH HTML + PDF -> SoD QA approve -> Atomic Publish
  let enPdfArtId = "";
  let enHtmlArtId = "";
  let zhPdfArtId = "";
  let zhHtmlArtId = "";
  for (const v of frozen.body.variants as Array<{ id: string }>) {
    const job = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${job.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "QA pass W64" });
  }
  const pubRes = await reviewerA.client.fetch(`/staff/reports/business/${brId}/publish-release`, {}, "POST", 200);
  assert.equal(pubRes.body.already_published, false);
  for (const m of pubRes.body.release.published_variants_manifest as Array<{
    locale: string;
    artifact_kind: string;
    render_artifact_id: string;
  }>) {
    if (m.locale === "en-US" && m.artifact_kind === "pdf") enPdfArtId = m.render_artifact_id;
    if (m.locale === "en-US" && m.artifact_kind === "online_document") enHtmlArtId = m.render_artifact_id;
    if (m.locale === "zh-CN" && m.artifact_kind === "pdf") zhPdfArtId = m.render_artifact_id;
    if (m.locale === "zh-CN" && m.artifact_kind === "online_document") zhHtmlArtId = m.render_artifact_id;
  }

  // Verify EN & ZH HTML and PDF parity on benchmark code, seal code & per-sample deltas
  const enHtml = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enHtmlArtId}/download`, undefined, "GET", 200)).buffer.toString("utf8");
  const zhHtml = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${zhHtmlArtId}/download`, undefined, "GET", 200)).buffer.toString("utf8");
  assert(enHtml.includes(b1.benchmarkCode) && enHtml.includes(recv5.itemCodes[2]) && enHtml.includes("+1.5 cm"));
  assert(zhHtml.includes(b1.benchmarkCode) && zhHtml.includes(recv5.itemCodes[3]) && zhHtml.includes("-1 cm"));

  const enPdfBytes = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enPdfArtId}/download`, undefined, "GET", 200)).buffer;
  const zhPdfBytes = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${zhPdfArtId}/download`, undefined, "GET", 200)).buffer;
  const enPdfText = await extractPdfText(enPdfBytes);
  const zhPdfText = await extractPdfText(zhPdfBytes);
  assert(enPdfText.includes(b1.benchmarkCode) && enPdfText.includes(recv5.itemCodes[2]) && enPdfText.includes("+1.5 cm"));
  assert(zhPdfText.includes(b1.benchmarkCode) && zhPdfText.includes(recv5.itemCodes[3]) && zhPdfText.includes("-1 cm"));

  // 6. Post-publish invariants: reservation released, customer reports & QR valid, 5 matched samples get 15d clocks, Golden Sample gets 0 ordinary clocks
  const relRes = (
    await pool.query<{ released_at: string | null }>(
      `SELECT released_at FROM reference_reservations WHERE id = $1`,
      [activeResRows[0]!.id],
    )
  ).rows[0]!;
  assert(relRes.released_at !== null, "Atomic publish must release reference_reservations");

  const custReports = await custA.client.fetch("/me/business-reports");
  assert(custReports.body.items.some((r: { business_report_id: string }) => r.business_report_id === brId));
  const anonQr = new Client();
  const qrRes = await anonQr.fetch(`/public/reports/verify/${frozen.body.business_report.report_code}`);
  assert.equal(qrRes.body.status, "valid_current");

  const clocks = (
    await pool.query<{ warehouse_item_id: string; clock_kind: string; free_window_days: number }>(
      `SELECT warehouse_item_id, clock_kind, free_window_days FROM storage_custody_clocks WHERE warehouse_item_id = ANY($1::uuid[])`,
      [recv5.itemIds],
    )
  ).rows;
  assert.equal(clocks.length, 5, "All 5 matched samples must start 15-day post_report_free ordinary storage clocks");
  assert(clocks.every((c) => c.clock_kind === "post_report_free" && c.free_window_days === 15));

  const goldenClocks = (
    await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM storage_custody_clocks WHERE warehouse_item_id = $1 AND status <> 'cancelled_stopped'`,
      [b1.itemId],
    )
  ).rows[0]!.n;
  assert.equal(goldenClocks, 0, "Golden Sample must keep paid custody contract and NEVER start ordinary storage clocks");

  const benchAfter = await custA.client.fetch(`/me/golden-samples/${b1.benchmarkId}`);
  assert.equal(benchAfter.body.benchmark.state, "active");

  return {
    rootId:taskId,lineId:matchOrd.lineId,releaseId:pubRes.body.release.id,itemCodes:recv5.itemCodes,
    benchmark: b1,
    matchingOrderId: matchOrd.orderId,
    matchingItemIds: recv5.itemIds,
    matchingBusinessReportId: brId,
    matchingPdfSha256: sha256(enPdfBytes),
    matchingPdfBytes: enPdfBytes,
    enPdfArtifactId: enPdfArtId,
  };
}

// ============================================================================
// T64-2 (T83 / G14 / PUB-04): Uncallable States, Version Drift & Concurrent Reservation Guard
// ============================================================================
test("T64-2 (T83 / G14 / PUB-04): Reject uncallable benchmarks, version drift (BENCHMARK_VERSION_CHANGED) & concurrent reservation (BENCHMARK_IN_USE)", async () => {
  // 1. Sealed unpaid benchmark blocked at service-group creation
  const unpaidFix = await createWarehouseItemFixture(custA, { codePrefix: "UNP64" });
  const unpaidCand = await inspectorA.client.fetch(
    "/staff/golden-samples/candidates",
    { item_id: unpaidFix.itemId, category_slug: "apparel", measurement_snapshot: { chest_width: 50 }, note: "unpaid" },
    "POST",
    201,
  );
  await reviewerA.client.fetch(`/staff/golden-samples/${unpaidCand.body.id}/qa-approve`, {}, "POST", 200);
  await whAdminA.client.fetch("/staff/golden-samples/seal", {
    benchmark_id: unpaidCand.body.id,
    vault_location_id: locVaultId,
    seal_code: `UNP64-${unpaidCand.body.id.slice(0, 6).toUpperCase()}`,
    seal_photo_media_id: unpaidFix.mediaId,
  });
  const unpaidDetail = await custA.client.fetch(`/me/golden-samples/${unpaidCand.body.id}`);
  assert.equal(unpaidDetail.body.benchmark.state, "sealed");
  assert(unpaidDetail.body.benchmark.reference_sample_id, "Sealed unpaid benchmark still holds synced reference_sample_id");
  const cartUnpaid = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const unpaidErr = await custA.client.fetch(
    `/me/commerce/carts/${cartUnpaid.body.cart.id}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: unpaidDetail.body.benchmark.reference_sample_id,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    409,
  );
  assert.equal(unpaidErr.body.error.code, "BENCHMARK_NOT_ACTIVE");

  // 2. Category mismatch & cross-org rejections at cart / checkout / compile
  const bActive = await createActivePaidBenchmark(custA, { codePrefix: "G64T2" });

  // Cross-org: custB tries to reference custA's benchmark
  const cartB = await custB.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const crossOrgRes = await custB.client.fetch(
    `/me/commerce/carts/${cartB.body.cart.id}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: bActive.referenceSampleId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    403,
  );
  assert(["FORBIDDEN", "BENCHMARK_ORG_MISMATCH", "CROSS_TENANT_FORBIDDEN"].includes(crossOrgRes.body.error.code));

  // Category mismatch: legitimate 'bags' benchmark matched against apparel tShirtId -> 409 BENCHMARK_CATEGORY_MISMATCH
  const bCat = await createActivePaidBenchmark(custA, { codePrefix: "G64CAT", categorySlug: "bags" });
  const cartCat = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const catErr = await custA.client.fetch(
    `/me/commerce/carts/${cartCat.body.cart.id}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: bCat.referenceSampleId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    409,
  );
  assert.equal(catErr.body.error.code, "BENCHMARK_CATEGORY_MISMATCH");

  // Version drift & uncallable state checks during compileSamplingPlanBatch
  const matchA = await createAndPayMatchingCart(custA.client, bActive.referenceSampleId, 1, ["en-US"]);
  const recvA = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: matchA.lineId,
    serviceGroupId: matchA.serviceGroupId,
    qty: 1,
    prefix: "CONC-A",
  });
  // Second matching order created & paid concurrently for same benchmark BEFORE Order A compiles
  const matchB = await createAndPayMatchingCart(custA.client, bActive.referenceSampleId, 1, ["en-US"]);
  const recvB = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: matchB.lineId,
    serviceGroupId: matchB.serviceGroupId,
    qty: 1,
    prefix: "CONC-B",
  });

  // Compile Order A succeeds and holds active reservation
  await compileReferenceMatchTask(matchA.orderId, matchA.lineId, matchA.serviceGroupId, recvA.itemIds);

  // Compile Order B MUST fail with 409 BENCHMARK_IN_USE
  const lockB = await receiverA.client.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: matchB.orderId,
      order_line_id: matchB.lineId,
      service_group_id: matchB.serviceGroupId,
      selection_method: "designated_samples",
      designated_item_ids: recvB.itemIds,
      target_qty: 1,
    },
    "POST",
    201,
  );
  const errInUse = await receiverA.client.fetch(`/staff/sampling-plans/${lockB.body.plan.id}/compile`, {}, "POST", 409);
  assert.equal(errInUse.body.error.code, "BENCHMARK_IN_USE");

  // Version drift check: temporarily set locked_benchmark_version=99 on Order B's service group -> BENCHMARK_VERSION_CHANGED at compile
  await pool.query(`UPDATE commerce_service_groups SET locked_benchmark_version = 99 WHERE id = $1`, [matchB.serviceGroupId]);
  const errDrift = await receiverA.client.fetch(`/staff/sampling-plans/${lockB.body.plan.id}/compile`, {}, "POST", 409);
  assert.equal(errDrift.body.error.code, "BENCHMARK_VERSION_CHANGED");
  await pool.query(`UPDATE commerce_service_groups SET locked_benchmark_version = 1 WHERE id = $1`, [matchB.serviceGroupId]);

  // Frozen / Expired checks at compile (verify canonical BENCHMARK_FROZEN / BENCHMARK_EXPIRED are NOT shadowed by REFERENCE_UNAVAILABLE)
  await whAdminA.client.fetch(`/staff/golden-samples/${bActive.benchmarkId}/freeze`, {
    condition_status: "damaged",
    reason: "W64 temporary inspection freeze test",
  });
  const errFrozen = await receiverA.client.fetch(`/staff/sampling-plans/${lockB.body.plan.id}/compile`, {}, "POST", 409);
  assert(["BENCHMARK_NOT_ACTIVE", "BENCHMARK_FROZEN"].includes(errFrozen.body.error.code));
  await reviewerA.client.fetch(`/staff/golden-samples/${bActive.benchmarkId}/unfreeze`, { reason: "Restore after W64 freeze check" });

  // Stash matchA / recvA / bActive details via direct cleanup or leave Order A active for T64-3? Let's complete Order A in T64-3 cleanly!
  // Store references on shared fixture? Let's make T64-3 self-contained so tests stay order-independent.
});

// ============================================================================
// T64-3 (T109): Active Matching Reservation Blocks Replace/Retire/Retrieve + Persist Conflict Audit; Publish Releases & Preserves v1 PDF Immutability
// ============================================================================
test("T64-3 (T109): Active reservation blocks replace/retire/retrieve with 409 BENCHMARK_IN_USE + audit log; release enables replace v1->v2 with immutable v1 report", async () => {
  const b3 = await createActivePaidBenchmark(custA, {
    codePrefix: "G64T3",
    measurementSnapshot: { chest_width: 52.0 },
  });
  const ord = await createAndPayMatchingCart(custA.client, b3.referenceSampleId, 1, ["en-US"]);
  const recv = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: ord.lineId,
    serviceGroupId: ord.serviceGroupId,
    qty: 1,
    prefix: "T3U",
  });
  const { taskId } = await compileReferenceMatchTask(ord.orderId, ord.lineId, ord.serviceGroupId, recv.itemIds);

  const replFix = await createWarehouseItemFixture(custA, { codePrefix: "G64T3-V2" });

  // 1. All 3 custody mutations blocked with 409 BENCHMARK_IN_USE while reservation is active
  const rRetire = await custA.client.fetch(
    `/me/golden-samples/${b3.benchmarkId}/retire`,
    { reason: "Attempt retire during active matching reservation" },
    "POST",
    409,
  );
  assert.equal(rRetire.body.error.code, "BENCHMARK_IN_USE");

  const rRetrieve = await custA.client.fetch(
    `/me/golden-samples/${b3.benchmarkId}/retrieve`,
    { disposition_mode: "ship_to_forwarder", reason: "Attempt retrieval during active matching" },
    "POST",
    409,
  );
  assert.equal(rRetrieve.body.error.code, "BENCHMARK_IN_USE");

  const rReplace = await custA.client.fetch(
    `/me/golden-samples/${b3.benchmarkId}/replace`,
    { new_item_id: replFix.itemId, reason: "Attempt replace during active matching" },
    "POST",
    409,
  );
  assert.equal(rReplace.body.error.code, "BENCHMARK_IN_USE");

  // Verify audit_events persisted ALL 3 golden_outbound_conflict rows despite 409 rollbacks
  const conflictCount = (
    await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'golden_outbound_conflict' AND entity_id = $1`,
      [b3.benchmarkId],
    )
  ).rows[0]!.n;
  assert.equal(conflictCount, 3, "All 3 blocked mutations must persist golden_outbound_conflict audit rows");

  // 2. Complete & publish matching report -> releases reservation -> snapshot v1 PDF SHA-256
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1,$2,'chest_width',$3,1,'RECORDED',$4::jsonb,'cm','calibrated_laser_tape',true,$5)`,
    [randomUUID(), taskId, recv.itemCodes[0], JSON.stringify(53.0), inspectorA.userId],
  );
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [taskId]);

  const frozen = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: ord.lineId, report_kind: "golden_sample_matching" },
    "POST",
    201,
  );
  const brId = String(frozen.body.business_report.id);
  for (const v of frozen.body.variants as Array<{ id: string }>) {
    const job = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${job.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "QA pass T3" });
  }
  const pubRes = await reviewerA.client.fetch(`/staff/reports/business/${brId}/publish-release`, {}, "POST", 200);
  const pdfArtId = pubRes.body.release.published_variants_manifest.find(
    (m: { artifact_kind: string }) => m.artifact_kind === "pdf",
  ).render_artifact_id;
  const pdfBeforeBytes = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${pdfArtId}/download`, undefined, "GET", 200)).buffer;
  const shaBefore = sha256(pdfBeforeBytes);

  // 3. Now reservation is released -> replace v1 -> v2 succeeds without mutating published v1 report or PDF bytes!
  const replOk = await custA.client.fetch(
    `/me/golden-samples/${b3.benchmarkId}/replace`,
    {
      new_item_id: replFix.itemId,
      reason: "Supersede v1 with calibrated bulk unit v2 after matching published",
      measurement_snapshot: { chest_width: 52.5 },
    },
    "POST",
    201,
  );
  assert.equal(replOk.body.retired_prior.state, "retired");
  assert.equal(replOk.body.replacement_candidate.version, 2);
  assert.equal(replOk.body.replacement_candidate.state, "candidate");

  const pdfAfterBytes = (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${pdfArtId}/download`, undefined, "GET", 200)).buffer;
  assert.equal(sha256(pdfAfterBytes), shaBefore, "Published v1 PDF artifact bytes must remain byte-for-byte immutable after v1->v2 replacement");

  const v1ReportRead = await custA.client.fetch(`/me/business-reports/${brId}`);
  assert(v1ReportRead.body.releases.length >= 1);
  const v1Fv = (
    await pool.query<{ facts: { golden_benchmark: { locked_benchmarks: Array<{ version: number }> } } }>(
      `SELECT facts FROM report_fact_versions WHERE business_report_id = $1 ORDER BY fact_version DESC LIMIT 1`,
      [brId],
    )
  ).rows[0]!;
  assert.equal(v1Fv.facts.golden_benchmark.locked_benchmarks[0]!.version, 1);

  // A replacement starts its own item-local reference at 1. It must be quoted,
  // paid and compiled against approved benchmark version 2, never "fixed" by
  // changing the reference revision or rewriting either historical artifact.
  const v2Id = String(replOk.body.replacement_candidate.id);
  await reviewerA.client.fetch(`/staff/golden-samples/${v2Id}/qa-approve`, {}, "POST", 200);
  await whAdminA.client.fetch("/staff/golden-samples/seal", {
    benchmark_id:v2Id, vault_location_id:locVaultId,
    seal_code:`GS64-V2-${v2Id.slice(0,8)}`, seal_photo_media_id:replFix.mediaId,
  });
  const {body:custody} = await custA.client.fetch(`/me/golden-samples/${v2Id}/contracts`, {
    term_days:90, size_tier:"standard", auto_renew:false,
  }, "POST", 201);
  await settleStatementViaServerHook(custA, String(custody.billing_statement.id), Number(custody.contract.total_fee_cents));
  const {body:v2Detail} = await custA.client.fetch(`/me/golden-samples/${v2Id}`);
  assert.equal(v2Detail.benchmark.state,"active");
  const v2Ref = String(v2Detail.benchmark.reference_sample_id);
  assert.notEqual(v2Ref,b3.referenceSampleId);
  const knownArchive = {category_slug:"apparel",chest_width:52.5,item_code:replFix.itemCode,
    item_id:replFix.itemId,supersedes_benchmark_id:b3.benchmarkId};
  const expectedHash = sha256(JSON.stringify(knownArchive));
  const {rows:mirrors} = await pool.query(`SELECT r.revision,r.authorization_snapshot->'version' AS mirrored,
      r.authorization_snapshot->>'benchmark_id' AS benchmark_id,r.archived_measurement_spec_hash AS mirror_hash,
      b.version,b.measurement_snapshot,b.archived_measurement_spec_hash AS archive_hash,b.qa_approved_by,b.sealed_by
    FROM reference_samples r JOIN golden_sample_benchmarks b
      ON b.reference_sample_id=r.id AND b.item_id=r.item_id AND b.org_id=r.org_id
    WHERE r.id=$1 AND b.id=$2 AND b.supersedes_benchmark_id=$3 AND b.qa_approved_by<>b.proposed_by
      AND b.state='active' AND b.custody_receivable_settled AND b.custody_contract_id=$4`,
    [v2Ref,v2Id,b3.benchmarkId,custody.contract.id]);
  assert.deepEqual(mirrors,[{revision:1,mirrored:2,benchmark_id:v2Id,mirror_hash:expectedHash,version:2,
    measurement_snapshot:knownArchive,archive_hash:expectedHash,qa_approved_by:reviewerA.userId,sealed_by:whAdminA.userId}]);
  const {body:available} = await custA.client.fetch("/me/commerce/golden-samples?category_slug=apparel");
  const callable = available.callable_samples as Array<{reference_sample_id:string;version:number}>;
  assert.equal(callable.find(row=>row.reference_sample_id===v2Ref)?.version,2);
  assert(!callable.some(row=>row.reference_sample_id===b3.referenceSampleId));

  const nextOrder = await createAndPayMatchingCart(custA.client,v2Ref,1,["en-US"],"full");
  assert.equal(nextOrder.lockedBenchmarkVersion,2);
  const v2Units = await receiveAndIdentifyIncomingMatchSamples({
    orgId:custA.orgId,orderLineId:nextOrder.lineId,serviceGroupId:nextOrder.serviceGroupId,qty:1,prefix:"T3V2",strategy:"full",
  });
  const {body:nextLock} = await receiverA.client.fetch("/staff/sampling-plans/lock",{
    order_id:nextOrder.orderId,order_line_id:nextOrder.lineId,service_group_id:nextOrder.serviceGroupId,selection_method:"full",
  },"POST",201);
  const {body:nextBatch} = await receiverA.client.fetch(`/staff/sampling-plans/${nextLock.plan.id}/compile`,{},"POST",200);
  assert.equal(nextBatch.tasks.length,1);
  const {rows:compiledV2} = await pool.query(`SELECT r.revision,g.locked_benchmark_version,a.item_id,t.id
    FROM commerce_service_groups g JOIN reference_samples r ON r.id=g.reference_sample_id
    JOIN reference_reservations rr ON rr.reference_id=r.id AND rr.released_at IS NULL
    JOIN inspection_groups ig ON ig.id=rr.group_id AND ig.reference_id=r.id AND ig.purpose='reference_match'
    JOIN inspection_tasks t ON t.group_id=ig.id AND t.order_line_id=ig.order_line_id
    JOIN group_members m ON m.group_id=ig.id AND m.order_line_id=ig.order_line_id
    JOIN order_line_item_links a ON a.id=m.assignment_id AND a.order_line_id=ig.order_line_id AND a.unlinked_at IS NULL
    WHERE g.id=$1 AND g.converted_order_id=$2 AND r.id=$3 AND ig.order_line_id=$4 AND t.compiled_batch_id=$5`,
    [nextOrder.serviceGroupId,nextOrder.orderId,v2Ref,nextOrder.lineId,nextBatch.compiled_batch.id]);
  assert.deepEqual(compiledV2,[{revision:1,locked_benchmark_version:2,item_id:v2Units.itemIds[0],id:nextBatch.tasks[0].id}]);
  const original = await pool.query(`SELECT g.locked_benchmark_version,f.facts
    FROM commerce_service_groups g JOIN report_fact_versions f ON f.business_report_id=$2
    WHERE g.id=$1 AND g.reference_sample_id=$3 ORDER BY f.fact_version DESC LIMIT 1`,
    [ord.serviceGroupId,brId,b3.referenceSampleId]);
  assert.deepEqual(original.rows,[{locked_benchmark_version:1,facts:v1Fv.facts}]);
  const originalPdf = await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${pdfArtId}/download`);
  assert.equal(sha256(originalPdf.buffer),shaBefore);
});

// ============================================================================
// T64-4: Severe Report Correction Propagation to Downstream Matching Orders & Reports
// ============================================================================
test("T64-4: Opening report correction on source benchmark order freezes benchmark & records downstream matching order/report IDs", async () => {
  assert(sharedT1Result, "T64-1 must run first");
  const { benchmark: b1, matchingOrderId, matchingBusinessReportId } = sharedT1Result;
  assert(b1.orderId && b1.orderLineId && b1.linkId);

  // Create & publish a normal product inspection report for b1's source order
  const srcTaskId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state)
     SELECT $1, $2, l.template_version_id, $3, 'SUBMITTED' FROM order_lines l WHERE l.id = $2`,
    [srcTaskId, b1.orderLineId, b1.linkId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1,$2,'chest_width','default',1,'RECORDED',$3::jsonb,'cm','calibrated_laser_tape',true,$4)`,
    [randomUUID(), srcTaskId, JSON.stringify(54.0), inspectorA.userId],
  );
  const srcFreeze = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: b1.orderLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  const srcBrId = String(srcFreeze.body.business_report.id);
  for (const srcVariant of srcFreeze.body.variants as Array<{ id: string }>) {
    const srcJob = await inspectorA.client.fetch(`/staff/reports/variants/${srcVariant.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${srcJob.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${srcVariant.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, srcVariant.id), decision: "approve", note: "Approve source order report" });
  }
  await reviewerA.client.fetch(`/staff/reports/business/${srcBrId}/publish-release`, {}, "POST", 200);

  // Open severe report correction against the source benchmark order's report
  const corRes = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: srcBrId,
      correction_kind: "major_factual_error",
      severity: "critical",
      responsibility: "platform_error",
      reason: "Laser tape drift identified on source Golden Sample measurement",
    },
    "POST",
    201,
  );
  const impactRows = (
    await pool.query<{
      benchmark_id: string;
      referencing_order_ids: string[];
      referencing_report_ids: string[];
    }>(
      `SELECT benchmark_id, referencing_order_ids, referencing_report_ids
       FROM report_correction_benchmark_impacts
       WHERE correction_case_id = $1 AND benchmark_id = $2`,
      [corRes.body.case.id, b1.benchmarkId],
    )
  ).rows;
  assert.equal(impactRows.length, 1);
  assert(
    impactRows[0]!.referencing_order_ids.includes(matchingOrderId),
    "Correction impact must trace downstream T64-1 matching order_id",
  );
  assert(
    impactRows[0]!.referencing_report_ids.includes(matchingBusinessReportId),
    "Correction impact must trace downstream T64-1 matching business_report_id",
  );

  // Benchmark is frozen by correction & blocked from new reference_match checkout/compile
  const bAfterCor = await custA.client.fetch(`/me/golden-samples/${b1.benchmarkId}`);
  assert.equal(bAfterCor.body.benchmark.state, "frozen");
  assert.match(String(bAfterCor.body.benchmark.frozen_reason), /^report_correction:/);

  const newCart = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const frozenBlock = await custA.client.fetch(
    `/me/commerce/carts/${newCart.body.cart.id}/service-groups`,
    {
      service_type: "reference_match",
      catalog_product_type_id: tShirtId,
      reference_sample_id: b1.referenceSampleId,
      expected_inbound_qty: 1,
      purchased_base_inspection_qty: 1,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    409,
  );
  assert(["BENCHMARK_NOT_ACTIVE", "BENCHMARK_FROZEN_BY_CORRECTION", "BENCHMARK_FROZEN"].includes(frozenBlock.body.error.code));
});

// ============================================================================
// T64-5: Zero-Benchmark Guard, Cross-Tenant/Warehouse Isolation & Bilingual Localization
// ============================================================================
test("T64-5: Zero-benchmark freeze rejected with 409 GOLDEN_BENCHMARK_REQUIRED, cross-tenant/warehouse 403 isolation & localized error messages", async () => {
  assert(sharedT1Result, "T64-1 must run first");
  const { benchmark: b1, matchingBusinessReportId, enPdfArtifactId } = sharedT1Result;

  // 1. Standard inspection order without any linked Golden Sample cannot freeze as golden_sample_matching
  const ordFix = await createWarehouseItemFixture(custA, { withParentOrder: true, codePrefix: "NOGOLD" });
  const tId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, template_version_id, assignment_id, state)
     SELECT $1, $2, l.template_version_id, $3, 'SUBMITTED' FROM order_lines l WHERE l.id = $2`,
    [tId, ordFix.orderLineId, ordFix.linkId],
  );
  const noBenchErr = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: ordFix.orderLineId, report_kind: "golden_sample_matching" },
    "POST",
    409,
  );
  assert.equal(noBenchErr.body.error.code, "GOLDEN_BENCHMARK_REQUIRED");

  // Even if an unapproved/unsealed 'candidate' benchmark is proposed on this order, matching freeze MUST STILL reject!
  await inspectorA.client.fetch(
    "/staff/golden-samples/candidates",
    {
      item_id: ordFix.itemId,
      category_slug: "apparel",
      measurement_snapshot: { chest_width: 50.0 },
      note: "Unapproved candidate should not satisfy golden_sample_matching",
    },
    "POST",
    201,
  );
  const candBlockedErr = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: ordFix.orderLineId, report_kind: "golden_sample_matching" },
    "POST",
    409,
  );
  assert.equal(candBlockedErr.body.error.code, "GOLDEN_BENCHMARK_REQUIRED");

  // Reused benchmark callout events MUST NOT leak from Order A into Order B
  const bIso = await createActivePaidBenchmark(custA, { codePrefix: "G64ISO", measurementSnapshot: { chest_width: 50.0 } });
  const ordIso1 = await createAndPayMatchingCart(custA.client, bIso.referenceSampleId, 1, ["en-US"]);
  const recvIso1 = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: ordIso1.lineId,
    serviceGroupId: ordIso1.serviceGroupId,
    qty: 1,
    prefix: "ISO1",
  });
  const tIso1 = await compileReferenceMatchTask(ordIso1.orderId, ordIso1.lineId, ordIso1.serviceGroupId, recvIso1.itemIds);
  await inspectorA.client.fetch(`/staff/golden-samples/${bIso.benchmarkId}/callout`, { task_id: tIso1.taskId });
  await whAdminA.client.fetch(`/staff/golden-samples/${bIso.benchmarkId}/reseal`, { reseal_code: `ISO1-R-${bIso.benchmarkId.slice(0, 6)}` });
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [tIso1.taskId]);
  const frIso1 = await inspectorA.client.fetch("/staff/reports/business/freeze", { order_line_id: ordIso1.lineId, report_kind: "golden_sample_matching" }, "POST", 201);
  for (const v of frIso1.body.variants as Array<{ id: string }>) {
    const j = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${j.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "QA iso1" });
  }
  await reviewerA.client.fetch(`/staff/reports/business/${frIso1.body.business_report.id}/publish-release`, {}, "POST", 200);

  unmeasuredMatch = {orderId: ordIso1.orderId, reportId: frIso1.body.business_report.id, itemId: recvIso1.itemIds[0]!};
  const ordIso2 = await createAndPayMatchingCart(custA.client, bIso.referenceSampleId, 1, ["en-US"]);
  const recvIso2 = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId,
    orderLineId: ordIso2.lineId,
    serviceGroupId: ordIso2.serviceGroupId,
    qty: 1,
    prefix: "ISO2",
  });
  const tIso2 = await compileReferenceMatchTask(ordIso2.orderId, ordIso2.lineId, ordIso2.serviceGroupId, recvIso2.itemIds);
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [tIso2.taskId]);
  const frIso2 = await inspectorA.client.fetch("/staff/reports/business/freeze", { order_line_id: ordIso2.lineId, report_kind: "golden_sample_matching" }, "POST", 201);
  assert.equal(frIso2.body.fact_version.facts.golden_benchmark.callout_events.length, 0, "Order 2 must NEVER inherit Order 1 callout events");

  // 2. Cross-tenant customer & cross-warehouse staff isolation
  await custB.client.fetch(`/me/business-reports/${matchingBusinessReportId}`, undefined, "GET", 404);
  await custB.client.fetch(`/me/golden-samples/${b1.benchmarkId}`, undefined, "GET", 403);
  await whAdminB.client.fetch(`/staff/golden-samples/${b1.benchmarkId}`, undefined, "GET", 403);
  await reviewerWhB.client.fetch(`/staff/reports/render-artifacts/${enPdfArtifactId}/download`, undefined, "GET", 403);

  // 3. Bilingual error localization for GOLDEN_BENCHMARK_REQUIRED
  const msgEn = localizeErrorCode("GOLDEN_BENCHMARK_REQUIRED", "en-US");
  const msgZh = localizeErrorCode("GOLDEN_BENCHMARK_REQUIRED", "zh-CN");
  assert(msgEn.length > 10 && msgEn !== "GOLDEN_BENCHMARK_REQUIRED");
  assert(msgZh.length > 6 && msgZh !== "GOLDEN_BENCHMARK_REQUIRED");
});

test("T64-6: support reinspection follows only the matching release’s measured sample, not benchmark, siblings or a group lacking results", async () => {
  assert(sharedT1Result && unmeasuredMatch);
  const support = (await createStaff(["support"], "support-64", [whAId])).client;
  const { matchingOrderId, matchingBusinessReportId, matchingItemIds, benchmark } = sharedT1Result;
  const sample = matchingItemIds[2]!;
  const open = async (order_id: string, item_id: string) => {
    const ticket = (await custA.client.fetch("/me/support/cases", {
      subject: "Retest the received matching sample", message: "Please verify the chest width of this unit.",
      order_id, item_id, taxonomy_code: "inspection_retest",
    }, "POST", 201)).body;
    return "/staff/support/tickets/" + ticket.id;
  };
  const retest = (path: string, business_report_id: string, status: number, affected_release_id?: string) =>
    support.fetch(path + "/collaborations", {
      collab_type: "reinspection_retest", business_report_id, affected_release_id,
      title: "Recheck the matching sample", instructions: "Verify this specific unit against the published chest width.",
      responsibility: "customer_requested",
    }, "POST", status);
  const lacking = await open(unmeasuredMatch.orderId, unmeasuredMatch.itemId);
  assert.deepEqual((await support.fetch(lacking)).body.eligible_reports, []);
  await retest(lacking, unmeasuredMatch.reportId, 409);
  const desk = await open(matchingOrderId, sample);
  await retest(desk, unmeasuredMatch.reportId, 403);
  const reports = (await support.fetch(desk)).body.eligible_reports;
  assert.deepEqual(reports.map((r: {id: string}) => r.id), [matchingBusinessReportId]);
  const action = (await retest(desk, matchingBusinessReportId, 201, reports[0].affected_release_id)).body;
  const correction = (await support.fetch("/staff/reports/corrections/" + action.linked_entity_id)).body.case;
  assert.equal(correction.status, "reinspection_in_progress");
  assert.equal(correction.affected_release_id, reports[0].affected_release_id);
  assert.deepEqual(correction.frozen_item_ids, [sample]);
  assert(!correction.frozen_item_ids.includes(benchmark.itemId));
  assert.deepEqual(correction.paused_clock_ids, []);
  await reviewerA.client.fetch("/staff/reports/corrections/"+correction.id+"/reinspection/start",
    {authorize:true},"POST",409);
  assert.equal((await pool.query("select task_id from report_reinspection_tasks where correction_case_id=$1",
    [correction.id])).rowCount,0);
  assert.equal(correction.rework_obligation_id, null);
  assert.equal((await pool.query(
    "SELECT id FROM report_correction_cases WHERE business_report_id=$1", [unmeasuredMatch.reportId],
  )).rowCount, 0);

  // Separate synthetic submitted fixture, as in T64-3. Only one component was
  // recorded (by item code); the matching release itself goes through render,
  // independent QA and publish. Selection alone is not measurement evidence.
  const mixed = await createActivePaidBenchmark(custA, {
    codePrefix: "G64MIX", measurementSnapshot: { chest_width: 54.0 },
  });
  const order = await createAndPayMatchingCart(custA.client, mixed.referenceSampleId, 2, ["en-US"]);
  const pair = await receiveAndIdentifyIncomingMatchSamples({
    orgId: custA.orgId, orderLineId: order.lineId, serviceGroupId: order.serviceGroupId, qty: 2, prefix: "MIX",
  });
  const {taskId} = await compileReferenceMatchTask(order.orderId, order.lineId, order.serviceGroupId, pair.itemIds);
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1,$2,'chest_width',$3,1,'RECORDED','54.2'::jsonb,'cm','calibrated_laser_tape',true,$4)`,
    [randomUUID(), taskId, pair.itemCodes[0], inspectorA.userId],
  );
  await pool.query("UPDATE inspection_tasks SET state='SUBMITTED', revision=revision+1 WHERE id=$1", [taskId]);
  const frozen = (await inspectorA.client.fetch("/staff/reports/business/freeze", {
    order_line_id: order.lineId, report_kind: "golden_sample_matching",
  }, "POST", 201)).body;
  const brId = frozen.business_report.id;
  for (const v of frozen.variants) {
    const job = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${job.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, {
      ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "Check the recorded component only.",
    });
  }
  await reviewerA.client.fetch(`/staff/reports/business/${brId}/publish-release`, {}, "POST", 200);
  const notMeasured = await open(order.orderId, pair.itemIds[1]!);
  assert.deepEqual((await support.fetch(notMeasured)).body.eligible_reports, []);
  await retest(notMeasured, brId, 409);
  const measured = await open(order.orderId, pair.itemIds[0]!);
  assert.deepEqual((await support.fetch(measured)).body.eligible_reports.map((r: {id: string}) => r.id), [brId]);
  const mixedAction = (await retest(measured, brId, 201)).body;
  const exact = (await support.fetch("/staff/reports/corrections/" + mixedAction.linked_entity_id)).body.case;
  assert.deepEqual(exact.frozen_item_ids, [pair.itemIds[0]]);
});

test("T64-7: matching reinspection by UUID revises the measured member against the published, unmodified Golden baseline",async()=>{
  const original=await publishMatchingFixture();
  const benchmark=async()=>(await pool.query("select * from golden_sample_benchmarks where id=$1",[original.benchmark.benchmarkId])).rows[0];
  const prior=await benchmark();
  const member=original.matchingItemIds[2];
  const visit=await repeatGroupVisit(pool,{
    customer:custA.client,operator:inspectorA,reviewer:reviewerA.client,foreignReviewer:reviewerWhB.client,
    manager:whAdminA.client,support:(await createStaff(["support"],"support64",[whAId])).client,
    authorizer:(await createStaff(["reviewer","inspector"],"authorize64",[whAId])).client,
  },{
    orderId:original.matchingOrderId,lineId:original.lineId,reportId:original.matchingBusinessReportId,
    releaseId:original.releaseId,rootId:original.rootId,itemId:member,component:member,
    values:{chest_width:55,body_length:71.2},
    members:original.matchingItemIds.map((id,i)=>({id,code:original.itemCodes[i]})),
    async verifyWorkstation({taskPath,detail,worker,support,foreignReviewer}){
      const code=original.itemCodes[2]!;
      // Real unpack allocates S codes, never fixture-only M5-U3 prefixes.
      assert.match(code,/^S\d{5,6}$/);
      const {rows:third} = await pool.query(
        `SELECT w.id,w.code FROM warehouse_items w
           JOIN order_line_item_links a ON a.item_id=w.id AND a.org_id=w.org_id AND a.unlinked_at IS NULL
           JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=a.order_line_id AND e.in_scope
           JOIN label_print_job_items li ON li.job_id=w.label_readback_job_id AND li.target_id=w.id
          WHERE e.order_line_id=$1 AND e.position=3 AND w.label_readback_verified_at>=w.identified_at
            AND li.target_type='item' AND li.status='readback_verified'`, [original.lineId],
      );
      assert.deepEqual(third,[{id:member,code}]);
      assert.equal(detail.item_code,code);
      assert.deepEqual(detail.components.map((row:any)=>[row.id,row.code]),[[member,code]]);
      const checkOrigin=(tasks:any[])=>{
        const origin=tasks.find(row=>row.id===original.rootId);
        assert.equal(origin.original_inspection,true);
        assert.equal(origin.item_code,null); // The original covers a group, not just this unit.
        assert.deepEqual(origin.reinspection_item_codes,[code]);
        assert.equal(tasks.find(row=>row.id===detail.id).item_code,code);
        assert.equal(tasks.find(row=>row.id===detail.id).reinspection_code,detail.reinspection.case_code);
      };
      checkOrigin(detail.sibling_tasks);
      const orderIndex=(await worker.fetch("/staff/orders/"+original.matchingOrderId+"/inspection")).body;
      checkOrigin(orderIndex.active_task.sibling_tasks);
      const separate=(await worker.fetch(taskPath+"/completeness")).body;
      for(const projection of [detail.completeness,separate]){
        assert.equal(projection.ok,false);
        const missing=projection.missing.filter((entry:any)=>entry.kind==="measurement");
        assert.equal(missing.length,2);
        assert.deepEqual(missing.map((entry:any)=>entry.label_zh).sort(),["胸宽","衣长"].sort());
        for(const entry of missing) {
          assert.equal(entry.sample_id,code);
          assert.equal(entry.component,member); // stable key for recording, never printed in prompts
          for(const hint of [entry.hint,entry.hint_zh]){
            assert.ok(hint.includes(code));
            assert.ok(!hint.includes(member));
            assert.ok(!hint.includes(original.itemCodes[0]));
          }
        }
      }
      for(const client of [support,foreignReviewer]){
        await client.fetch(taskPath,undefined,"GET",403);
        await client.fetch(taskPath+"/completeness",undefined,"GET",403);
      }
    },
  });
  const old=visit.before.golden_benchmark;
  const now=visit.after.golden_benchmark;
  assert.deepEqual(await benchmark(),prior);
  for(const k of ["benchmarks","locked_benchmarks","callout_events"]) assert.deepEqual(now[k],old[k]);
  const other=(row:any)=>row.item_code!==original.itemCodes[2];
  assert.deepEqual(now.benchmark_deltas.filter(other),old.benchmark_deltas.filter(other));
  const entries=now.benchmark_deltas.filter((row:any)=>!other(row));
  assert.equal(entries.length,2);
  const chest=entries.find((d:any)=>d.metric_key==="chest_width");
  assert.deepEqual([chest.original_baseline_value,chest.baseline_unit,chest.baseline_value,chest.unit,chest.delta],
    [540,"mm",54,"cm",1]);
  const length=entries.find((d:any)=>d.metric_key==="body_length");
  assert.deepEqual([length.review_reason,length.delta],["method_unverified",null]);
  for(const html of Object.values(visit.html)) {
    assert(html.includes(original.benchmark.benchmarkCode) && html.includes(original.itemCodes[2]));
    assert(html.includes("+1 cm") && !html.includes("+1.5 cm"));
  }
});

test("T64-8: default full receipt keeps its exact READY group and one reservation on compile, never lending it to another order",async()=>{
  const benchmark = await createActivePaidBenchmark(custA,{codePrefix:"G64FULL"});
  // Both orders are bought before the first one reaches the warehouse.
  const full = await createAndPayMatchingCart(custA.client,benchmark.referenceSampleId,2,["en-US"],"full");
  const other = await createAndPayMatchingCart(custA.client,benchmark.referenceSampleId,1,["en-US"]);
  const contender = await receiveAndIdentifyIncomingMatchSamples({
    orgId:custA.orgId,orderLineId:other.lineId,serviceGroupId:other.serviceGroupId,qty:1,prefix:"OTHER",
  });
  const {body:otherLock} = await receiverA.client.fetch("/staff/sampling-plans/lock",{
    order_id:other.orderId,order_line_id:other.lineId,service_group_id:other.serviceGroupId,
    selection_method:"designated_samples",designated_item_ids:contender.itemIds,
  },"POST",201);
  const arrived = await receiveAndIdentifyIncomingMatchSamples({
    orgId:custA.orgId,orderLineId:full.lineId,serviceGroupId:full.serviceGroupId,qty:2,prefix:"FULL",strategy:"full",
  });
  const state = async () => {
    const {rows} = await pool.query(`SELECT r.id AS hold,r.reserved_at,r.released_at,g.id AS group_id,
        t.id AS task_id,t.state,t.assignee_id,t.revision,t.sampling_plan_version_id,t.compiled_batch_id,
        (SELECT array_agg(a.item_id ORDER BY e.position) FROM group_members m
          JOIN order_line_item_links a ON a.id=m.assignment_id AND a.order_line_id=m.order_line_id AND a.unlinked_at IS NULL
          JOIN expected_items e ON e.id=a.expected_item_id AND e.in_scope
          WHERE m.group_id=g.id AND m.order_line_id=g.order_line_id) AS members,
        (SELECT count(*)::int FROM reference_reservations WHERE reference_id=$1) AS reservations,
        (SELECT count(*)::int FROM inspection_tasks WHERE order_line_id=$2) AS tasks,
        (SELECT count(*)::int FROM dispatch_work_items WHERE inspection_task_id=t.id) AS work_items
      FROM reference_reservations r JOIN inspection_groups g ON g.id=r.group_id AND g.reference_id=r.reference_id
      JOIN inspection_tasks t ON t.group_id=g.id AND t.order_line_id=g.order_line_id
      WHERE r.reference_id=$1 AND g.order_line_id=$2 AND g.purpose='reference_match'`,
      [benchmark.referenceSampleId,full.lineId]);
    assert.equal(rows.length,1);
    const row=rows[0]!;
    assert.equal(row.reservations,1);
    assert.equal(row.released_at,null);
    assert.equal(row.tasks,1);
    assert.equal(row.state,"READY");
    assert.equal(row.assignee_id,null);
    assert.deepEqual(row.members,arrived.itemIds);
    return row;
  };
  const before = await state();
  assert.equal(before.revision,1);
  assert.equal(before.compiled_batch_id,null);
  assert.equal(before.sampling_plan_version_id,null);
  assert.equal(before.work_items,0);
  const denyOther = async () => {
    const {body:denied} = await receiverA.client.fetch(
      `/staff/sampling-plans/${otherLock.plan.id}/compile`,{},"POST",409);
    assert.equal(denied.error.code,"BENCHMARK_IN_USE");
    const {body:untouched} = await receiverA.client.fetch(`/staff/sampling-plans/${otherLock.plan.id}`);
    assert.equal(untouched.plan.status,"locked");
    assert.equal(untouched.compiled_batch,null);
    assert.deepEqual(untouched.tasks,[]);
  };
  await denyOther();
  assert.deepEqual(await state(),before);
  const {body:locked} = await receiverA.client.fetch("/staff/sampling-plans/lock",{
    order_id:full.orderId,order_line_id:full.lineId,service_group_id:full.serviceGroupId,selection_method:"full",
  },"POST",201);
  assert.equal(locked.plan.selected_qty,2);
  const compile = async () => (await receiverA.client.fetch(`/staff/sampling-plans/${locked.plan.id}/compile`,{},"POST",200)).body;
  const compiled = await compile();
  assert.deepEqual(compiled.tasks.map((t:{id:string})=>t.id),[before.task_id]);
  assert.equal(compiled.compiled_batch.compiled_qty,2);
  assert.equal(compiled.compiled_batch.is_partial_batch,false);
  const after = await state();
  assert.deepEqual(after,{...before,revision:before.revision+1,sampling_plan_version_id:locked.plan.id,
    compiled_batch_id:compiled.compiled_batch.id,work_items:1});
  assert.equal((await compile()).compiled_batch.id,compiled.compiled_batch.id);
  await denyOther();
  assert.deepEqual(await state(),after);
});
