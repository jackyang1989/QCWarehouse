import { repeatGroupVisit } from "./_helpers/reinspection-visit";
import { extractPdfText } from "./_helpers/pdf-inspection";
import { reportPhoto } from "./_helpers/report-photo";
import { inspectCandidate } from "./_helpers/review-rendered-candidate";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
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
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

// In-memory S3 mock for Wave 62 artifact render & verified downloads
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
      [userId, `EMP62-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW62${userId.slice(0, 6).toUpperCase()}`],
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
let reviewerWhB: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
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
      providerKey: "w62-test-s3",
      providerType: "cloudflare_r2",
      endpoint: s3Endpoint,
      region: "auto",
      bucket: "qcw-w62-reports",
      accessKeyId: "ak_w62",
      secretAccessKey: "sk_w62",
      addressingStyle: "path",
      allowInsecureLoopbackForTest: true,
    }),
  );

  whAId = randomUUID();
  whBId = randomUUID();
  locPostId = randomUUID();
  locVaultId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $3, '深圳62比较主仓', 'Shenzhen W62 Compare Hub', 'active', true, true, true, true),
            ($2, $4, '杭州62隔离仓', 'Hangzhou W62 Isolated Hub', 'active', true, true, true, true)`,
    [whAId, whBId, `WH62A-${whAId.slice(0, 4)}`, `WH62B-${whBId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $3, 'post_inspection', 500, true, $5),
            ($2, $4, 'reference', 200, true, $5)`,
    [locPostId, locVaultId, `PST62-${locPostId.slice(0, 4)}`, `VLT62-${locVaultId.slice(0, 4)}`, whAId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-216b", [whAId, whBId]);
  tplAdmin = await createStaff(["template_admin"], "tpl-216b");
  receiverA = await createStaff(["receiver"], "rec-216b", [whAId]);
  inspectorA = await createStaff(["inspector"], "insp-216b", [whAId]);
  reviewerA = await createStaff(["reviewer"], "rev-216b", [whAId]);
  reviewerWhB = await createStaff(["reviewer"], "revb-216b", [whBId]);
  supportStaff = await createStaff(["support"], "sup-216b", [whAId]);
  custA = await createCustomer("custA-216b");
  custB = await createCustomer("custB-216b");

  // Seed knowledge, pricing, report templates, storage policy & merchant entity
  await superAdmin.client.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/measurement-templates/seed-init", {}, "POST", 200);
  await superAdmin.client.fetch("/staff/admin/pricing/seed-init", {}, "POST", 200);

  const capTool = await superAdmin.client.fetch(
    "/staff/admin/capabilities",
    { code: "measurement_tool_w62", method: "calibrated_laser_tape" },
    "POST",
    200,
  );
  await reviewerA.client.fetch(`/staff/admin/capabilities/${capTool.body.id}/approve`, {}, "POST", 200);

  const { body: modList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/inspection_module");
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/inspection_module/batch-publish",
    { ids: modList.items.map((m: { id: string }) => m.id), public_sellable: true, note: "Publish modules W62" },
    "POST",
    200,
  );
  const { body: mtList } = await superAdmin.client.fetch("/staff/admin/measurement-templates");
  await reviewerA.client.fetch(
    "/staff/admin/measurement-templates/batch-publish",
    { ids: (mtList.templates ?? []).map((t: { id: string }) => t.id), note: "Publish measurement templates W62" },
    "POST",
    200,
  );
  const { body: ptList } = await superAdmin.client.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelPts = ptList.items.filter((p: { category_slug: string }) => p.category_slug === "apparel").map((p: { id: string }) => p.id);
  await reviewerA.client.fetch(
    "/staff/admin/knowledge/entities/product_type/batch-publish",
    { ids: apparelPts, public_sellable: true, note: "Publish apparel product types W62" },
    "POST",
    200,
  );

  const { body: booksRes } = await superAdmin.client.fetch("/staff/admin/pricing/books");
  const book = booksRes.books.find((b: { code: string }) => b.code === "apparel_modular_usd");
  assert(book);
  await superAdmin.client.fetch(`/staff/admin/pricing/books/${book.id}/submit`, { note: "submit W62" }, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/pricing/books/${book.id}/publish`, { note: "publish W62" }, "POST", 200);

  // Publish 5 report templates
  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  // Publish ordinary storage policy (15 free days)
  const spDraft = await superAdmin.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/submit`, {}, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/storage-policy/versions/${spDraft.body.policy.id}/publish`, {}, "POST", 200);

  // Publish default HK Legal Entity + Sandbox Stripe merchant
  const leRes = await superAdmin.client.fetch(
    "/staff/admin/legal-entities",
    {
      entity_code: "QCW-W62-HK",
      entity_type: "company",
      public_trade_name: "QCW Wave62 HK",
      legal_name: "QCW Wave62 HK Limited",
      jurisdiction: "HK",
      registration_no: "BR-HK-W62-01",
      contact_email: "w62@qcw.test",
      service_address: "Suite 62, Kowloon, Hong Kong",
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/legal-entities/${leRes.body.id}/activate`, { is_default_for_new_orders: true, reason: "Activate W62 LE" });
  const mRes = await superAdmin.client.fetch(
    "/staff/admin/merchant-instances",
    {
      instance_code: "stripe-w62-primary",
      provider: "stripe",
      environment: "sandbox",
      legal_entity_id: leRes.body.id,
      external_account_id: "acct_w62_sandbox",
      supported_currencies: ["USD"],
      settlement_account_masked: "ZA ****6201",
      status: "accepting_new",
      is_primary_for_new_orders: true,
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/admin/payments/merchants/${mRes.body.id}/secrets`, { secret_name: "secret_key", secret_value: "sk_test_w62" });

  // Publish approved calibrated scanner & camera devices in Warehouse A
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, online_status, calibration_due_at, registered_by, approved_by, approved_at
     ) VALUES
       ($1, 'SCAN-W62-01', $3, 'scanner', 'warehouse_owned', $4, 'approved', 'online', now() + interval '180 days', $5, $6, now()),
       ($2, 'CAM-W62-01', $3, 'camera', 'warehouse_owned', $7, 'approved', 'online', now() + interval '180 days', $5, $6, now())`,
    [randomUUID(), randomUUID(), whAId, sha256("SCAN-W62-01"), superAdmin.userId, reviewerA.userId, sha256("CAM-W62-01")],
  );

  tShirtId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE code = 't_shirt' LIMIT 1`)).rows[0]!.id;
  bagsProductTypeId = (await pool.query<{ id: string }>(`SELECT id FROM catalog_product_types WHERE category_slug = 'bags' LIMIT 1`)).rows[0]!.id;
});

after(async () => {
  await pool.end();
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
});

async function createAndPayCompareCart(
  client: Client,
  qty: number,
  opts?: {
    locales?: Array<"en-US" | "zh-CN">;
    variantMatrix?: Array<Record<string, unknown>>;
    sizeMismatchConfirmed?: boolean;
  },
) {
  const cartCreated = await client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const cartId = String(cartCreated.body.cart.id);
  const grpRes = await client.fetch(
    `/me/commerce/carts/${cartId}/service-groups`,
    {
      service_type: "compare",
      catalog_product_type_id: tShirtId,
      group_label: `Compare-${qty}pcs`,
      expected_inbound_qty: qty,
      purchased_base_inspection_qty: qty,
      preset: "basic",
      module_coverages: [],
      ...(opts?.variantMatrix ? { optional_variant_matrix: opts.variantMatrix } : {}),
      ...(opts?.sizeMismatchConfirmed ? { structure_answers: { size_mismatch_confirmed: true } } : {}),
    },
    "POST",
    201,
  );
  const serviceGroupId = String(grpRes.body.service_group.id);
  const payRes = await client.fetch(`/cart/${cartId}/pay`, {
    channel: "stripe",
    report_locale_set: opts?.locales ?? ["en-US", "zh-CN"],
    primary_report_locale: "en-US",
    acknowledgements: fullAcks,
  });
  await client.fetch(`/checkout/demo/${payRes.body.attempt_id}`, {}, "POST", 200);
  const orderRes = await client.fetch(`/orders/${payRes.body.order_id}`);
  const lineId = String(orderRes.body.lines[0].id);
  return {
    cartId,
    serviceGroupId,
    orderId: String(payRes.body.order_id),
    publicNo: String(payRes.body.order_public_no),
    lineId,
    quotedGroupCents: Number(grpRes.body.service_group.quoted_total_cents),
    quotedOrderCents: Number(orderRes.body.price_cents),
    groupSnapshot: grpRes.body.service_group,
  };
}

async function receiveAndIdentifyCompareSamples(args: {
  orgId: string;
  orderId: string;
  orderLineId: string;
  serviceGroupId: string;
  samples: Array<{
    supplierAlias: string;
    productName: string;
    skuCode: string;
    color: string;
    size: string;
    expectedPosition?: number;
  }>;
}) {
  const pkgId = randomUUID();
  // The checked-in parcel is synthetic. Let receiving record actual sample codes,
  // timestamps, actors and position links instead of seeding the completed state.
  const parcel = await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'pending') RETURNING revision`,
    [pkgId, `P62-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, whAId, locPostId, receiverA.userId],
  );
  const unpacked = await receiverA.client.fetch(`/staff/receiving/packages/${pkgId}/unpack`, {
    revision: Number(parcel.rows[0].revision),
    batch_units: { quantity: args.samples.length, location_id: locPostId },
    complete_unpack: true,
  }, "POST", 201);
  assert.equal(unpacked.body.unpack_status, "contents_mapped");
  assert.equal(unpacked.body.items.length, args.samples.length);
  let revision = Number(unpacked.body.revision);
  const expectedRows = (
    await pool.query<{ id: string; position: number }>(
      `SELECT id, position FROM expected_items WHERE order_line_id = $1 AND in_scope ORDER BY position ASC`,
      [args.orderLineId],
    )
  ).rows;
  const itemIds: string[] = [];
  const itemCodes: string[] = [];
  const photoIds: string[] = [];
  for (let i = 0; i < args.samples.length; i++) {
    const s = args.samples[i];
    const exp = expectedRows[s.expectedPosition ? s.expectedPosition - 1 : i]!;
    const { id: itemId, code: itemCode } = unpacked.body.items[i] as { id: string; code: string };
    await pool.query(
      `UPDATE expected_items SET declared_fields = $2::jsonb WHERE id = $1`,
      [
        exp.id,
        JSON.stringify({
          name: s.productName,
          supplier_alias: s.supplierAlias,
          sku_code: s.skuCode,
          color_declared: s.color,
          size_label: s.size,
        }),
      ],
    );
    const identified = await receiverA.client.fetch(`/staff/packages/${pkgId}/identify`, {
      revision, mode: "single_item", item_ids: [itemId], expected_item_ids: [exp.id],
      order_line_id: args.orderLineId, service_group_id: args.serviceGroupId,
      observed_attributes: {
        supplier_alias: s.supplierAlias, product_name: s.productName, sku_code: s.skuCode,
        color_label: s.color, size_label: s.size, sku_key: s.skuCode,
      },
      require_label_readback: true,
    }, "POST", 200);
    assert.equal(identified.body.order_id, args.orderId);
    assert.deepEqual(identified.body.item_ids, [itemId]);
    const verified = await receiverA.client.fetch("/staff/labels/verify", {
      expected_code: itemCode, scanned_code: itemCode,
    });
    assert.equal(verified.body.verified, true);
    assert.equal(verified.body.target_id, itemId);
    const proof = await pool.query(
      `SELECT p.revision FROM warehouse_items w
       JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id
       JOIN order_line_item_links a ON a.item_id=w.id AND a.org_id=w.org_id AND a.unlinked_at IS NULL
       WHERE w.id=$1 AND p.id=$2 AND a.expected_item_id=$3 AND a.order_line_id=$4
         AND w.identified_by=$5 AND w.label_readback_verified_by=$5 AND w.label_readback_required
         AND p.received_at<=w.received_at AND w.received_at<=w.identified_at
         AND w.identified_at<=w.label_readback_verified_at AND w.label_readback_verified_at<=statement_timestamp()`,
      [itemId, pkgId, exp.id, args.orderLineId, receiverA.userId],
    );
    assert.equal(proof.rowCount, 1, "Each member needs ordered receipt, identity and readback on its own position");
    revision = Number(proof.rows[0].revision);
    const photoId = randomUUID();
    await pool.query(
      `INSERT INTO media_assets (id, org_id, order_id, item_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
       VALUES ($1,$2,$3,$4,'shot',$5,'image/jpeg',1024,$6,'ready',$7)`,
      [photoId, args.orgId, args.orderId, itemId, `w62/member-${photoId}.jpg`, sha256(photoId), inspectorA.userId],
    );
    itemIds.push(itemId);
    itemCodes.push(itemCode);
    photoIds.push(photoId);
  }
  return { pkgId, itemIds, itemCodes, photoIds };
}

async function compileCompareTask(orderId: string, lineId: string, serviceGroupId: string, itemIds: string[],
  beforeCompile?: (planId:string, key:string) => Promise<void>) {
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
  const planId = String(lockRes.body.plan.id);
  const compileKey = randomUUID();
  if (beforeCompile) await beforeCompile(planId, compileKey);
  const compRes = await receiverA.client.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 200, compileKey);
  const batchId = String(compRes.body.compiled_batch.id);
  const taskId = String(compRes.body.tasks[0].id);
  return { batchId, taskId, planId };
}

let issuedCompare:{orderId:string;lineId:string;reportId:string;rootId:string;releaseId:string;ids:string[];codes:string[]};

test("T62-1 (32-F): Complete 3-sample compare E2E lifecycle -> delivery -> QR verify -> 15d ordinary storage clocks & Golden candidate handoff", async () => {
  const cmp3 = await createAndPayCompareCart(custA.client, 3, { locales: ["en-US", "zh-CN"] });
  // Compare 3-sample fee = $35 + 3*$5 = $50 -> 5000 cents
  assert.equal(cmp3.quotedGroupCents, 5000);

  // Receive only 2 of 3 samples first -> compiler MUST block partial 2/3 compile (COMPARE_GROUP_INCOMPLETE)
  const recvFirst2 = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmp3.orderId,
    orderLineId: cmp3.lineId,
    serviceGroupId: cmp3.serviceGroupId,
    samples: [
      { supplierAlias: "Sup-Alpha", productName: "Crew Tee", skuCode: "TEE-BLK-M", color: "Black", size: "M", expectedPosition: 1 },
      { supplierAlias: "Sup-Beta", productName: "Crew Tee", skuCode: "TEE-BLK-M", color: "Black", size: "M", expectedPosition: 2 },
    ],
  });
  const partialErr = await receiverA.client.fetch(
    "/staff/sampling-plans/lock",
    {
      order_id: cmp3.orderId,
      order_line_id: cmp3.lineId,
      service_group_id: cmp3.serviceGroupId,
      selection_method: "full",
    },
    "POST",
    409,
  );
  assert.equal(partialErr.body.error.code, "COMPARE_GROUP_INCOMPLETE");

  // 3rd sample arrives and passes readback
  const recv3rd = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmp3.orderId,
    orderLineId: cmp3.lineId,
    serviceGroupId: cmp3.serviceGroupId,
    samples: [
      { supplierAlias: "Sup-Gamma", productName: "Crew Tee", skuCode: "TEE-BLK-M", color: "Black", size: "M", expectedPosition: 3 },
    ],
  });
  const allItemIds = [...recvFirst2.itemIds, ...recv3rd.itemIds];
  const allItemCodes = [...recvFirst2.itemCodes, ...recv3rd.itemCodes];

  const { taskId } = await compileCompareTask(cmp3.orderId, cmp3.lineId, cmp3.serviceGroupId, allItemIds,
    async (planId, compileKey) => {
      // Reproduce the historical incomplete record after locking. Preserve the exact
      // database timestamp (including microseconds) from the authenticated identification.
      const member = recv3rd.itemIds[0]!;
      const { rows: [proof] } = await pool.query(
        "SELECT identified_at::text AS stamp FROM warehouse_items WHERE id=$1 AND identified_by=$2",
        [member, receiverA.userId],
      );
      assert(proof?.stamp);
      await pool.query("UPDATE warehouse_items SET identified_at=NULL WHERE id=$1", [member]);
      try {
        const failed = await receiverA.client.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 409, compileKey);
        assert.equal(failed.body.error.code, "CANDIDATE_NOT_IDENTIFIED");
        const detail = await receiverA.client.fetch(`/staff/sampling-plans/${planId}`);
        assert.equal(detail.body.plan.status, "locked");
        assert.equal(detail.body.compiled_batch, null);
      } finally {
        const restored = await pool.query(
          "UPDATE warehouse_items SET identified_at=$2::timestamptz WHERE id=$1 AND identified_at IS NULL",
          [member, proof.stamp],
        );
        assert.equal(restored.rowCount, 1);
      }
    });

  // PAGE-H18 comparison desk exposes full member identity + photos
  const deskRes = await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare`);
  assert.equal(deskRes.body.is_complete_set, true);
  assert.equal(deskRes.body.members.length, 3);
  assert.equal(deskRes.body.members[0].supplier_alias, "Sup-Alpha");
  assert.equal(deskRes.body.members[0].sku_code, "TEE-BLK-M");
  assert.equal(deskRes.body.members[0].member_photos.length, 1);

  // Save same-condition comparability assessment & multi-member side-by-side evidence
  await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare/assessment`, {
    same_lighting: true,
    same_table_surface: true,
    same_tape_calibration: true,
    same_category_verified: true,
    size_variance_mode: "same_size",
    comparability_status: "comparable",
    notes_zh: "三家同台面标准光源测量",
    notes_en: "Measured under uniform table and daylight lamp",
  });

  const sbsMediaId = randomUUID();
  const sbsMediaIdPhoto = await reportPhoto("Side by side",{comparison:true});
  await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[`w62/sbs-${sbsMediaId}.jpg`,sbsMediaIdPhoto.bytes]);
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1,$2,$3,$4,'shot',$5,'image/jpeg',$8,$6,'ready',$7)`,
    [sbsMediaId, custA.orgId, cmp3.orderId, taskId, `w62/sbs-${sbsMediaId}.jpg`, sbsMediaIdPhoto.digest, inspectorA.userId,sbsMediaIdPhoto.bytes.length],
  );
  await inspectorA.client.fetch(
    `/staff/inspection-tasks/${taskId}/compare/evidence`,
    {
      media_asset_id: sbsMediaId,
      member_item_ids: allItemIds,
      check_key: "chest_width",
      diff_summary_zh: "Alpha 领口车线最规整，Gamma 胸围偏大 1.5 cm",
      diff_summary_en: "Alpha collar stitching is cleanest; Gamma chest width runs +1.5 cm",
      severity: "attention",
    },
    "POST",
    201,
  );

  // Record numeric measurement per member on the compare task & advance task -> SUBMITTED
  const chestVals = [51.0, 51.5, 52.5];
  for (let i = 0; i < 3; i++) {
    await pool.query(
      `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
       VALUES ($1,$2,'chest_width',$3,1,'RECORDED',$4::jsonb,'cm','calibrated_laser_tape',true,$5)`,
      [randomUUID(), taskId, allItemCodes[i], JSON.stringify(chestVals[i]), inspectorA.userId],
    );
  }
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [taskId]);

  // Freeze Sample Comparison report facts -> EN+ZH HTML+PDF render -> SoD QA approve -> Atomic Publish
  const frozen = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: cmp3.lineId, report_kind: "sample_comparison" },
    "POST",
    201,
  );
  const brId = String(frozen.body.business_report.id);
  assert.match(frozen.body.business_report.report_code, /^RB-SC-/);
  assert.equal(frozen.body.fact_version.facts.comparison.members.length, 3);
  assert.equal(frozen.body.fact_version.facts.comparison.metric_spreads[0].max_minus_min, 1.5);

  const variantIds: string[] = [];
  for (const v of frozen.body.variants as Array<{ id: string }>) {
    const job = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${job.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "QA pass" });
    variantIds.push(v.id);
  }

  const pubRes = await reviewerA.client.fetch(`/staff/reports/business/${brId}/publish-release`, {}, "POST", 200);
  assert.equal(pubRes.body.already_published, false);
  const enPdfArt = pubRes.body.release.published_variants_manifest.find(
    (m: { locale: string; artifact_kind: string }) => m.locale === "en-US" && m.artifact_kind === "pdf",
  );
  const enHtmlArt = pubRes.body.release.published_variants_manifest.find(
    (m: { locale: string; artifact_kind: string }) => m.locale === "en-US" && m.artifact_kind === "online_document",
  );
  const htmlBin = await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enHtmlArt.render_artifact_id}/download`, undefined, "GET", 200);
  const htmlText = htmlBin.buffer.toString("utf8");
  assert(htmlText.includes(`${allItemCodes[0]}: 51`), "Online HTML comparison matrix must render per-member value breakdown (P2 parity)");
  assert(htmlText.includes(`${allItemCodes[2]}: 52.5`), "Online HTML comparison matrix must render all members");
  const pdfBin = await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enPdfArt.render_artifact_id}/download`, undefined, "GET", 200);
  const pdfText = await extractPdfText(pdfBin.buffer);
  assert(pdfText.includes("Sup-Alpha"), "Published comparison PDF must display supplier identities");
  assert(pdfText.includes("1.5 cm"), "Published comparison PDF must display spread diff");
  const readPublished = async (kind: string) => {
    const variant = pubRes.body.release.published_variants_manifest.find(
      (m: { locale: string; artifact_kind: string }) => m.locale === "zh-CN" && m.artifact_kind === kind,
    );
    const downloaded = await inspectorA.client.fetchRaw(
      `/staff/reports/render-artifacts/${variant.render_artifact_id}/download`, undefined, "GET", 200,
    );
    return downloaded.buffer;
  };
  const zhHtml = (await readPublished("online_document")).toString("utf8");
  const zhPdf = await extractPdfText(await readPublished("pdf"));
  for (const [html, pdf, point, sideBySide, issue] of [
    [htmlText, pdfText, "Chest width", "Side by side", "Needs attention"],
    [zhHtml, zhPdf, "胸宽", "同框对比", "一般差异关注"],
  ]) {
    const caption = html.match(/<figcaption><strong>([^<]+)<\/strong>/)?.[1];
    assert(caption && caption.includes(allItemCodes.join(" / ")), "Only the photographed member identities belong on the comparison photo");
    assert(caption.includes(sideBySide) && caption.includes(point));
    for (const text of [html.replace(/<[^>]+>/g, " "), pdf]) {
      assert(text.includes(point) && text.includes(issue) && text.includes("1.5 cm"));
      assert(text.replace(/\s+/g, "").includes(allItemCodes.join("/")));
      assert(!text.includes("chest_width") && !text.includes(taskId.slice(0, 8) + " · "));
    }
  }

  // Customer sees report in Customer Report Center & public QR verifies release code
  const custReports = await custA.client.fetch("/me/business-reports");
  assert(custReports.body.items.some((r: { business_report_id: string }) => r.business_report_id === brId));
  const anonQr = new Client();
  const qrRes = await anonQr.fetch(`/public/reports/verify/${frozen.body.business_report.report_code}`);
  assert.equal(qrRes.body.status, "valid_current");

  // Verify ALL 3 compared samples received active post_report_free 15-day ordinary storage clocks!
  const clocks = (
    await pool.query<{ warehouse_item_id: string; clock_kind: string; free_window_days: number }>(
      `SELECT warehouse_item_id, clock_kind, free_window_days FROM storage_custody_clocks WHERE warehouse_item_id = ANY($1::uuid[])`,
      [allItemIds],
    )
  ).rows;
  assert.equal(clocks.length, 3, "Every compared sample must enter 15-day ordinary storage after comparison publish");
  assert(clocks.every((c) => c.clock_kind === "post_report_free" && c.free_window_days === 15));

  // Propose winning Sup-Alpha sample as Golden Sample candidate (remaining 2 stay in ordinary storage)
  await inspectorA.client.fetch(
    "/staff/golden-samples/candidates",
    { item_id: allItemIds[0], task_id: taskId, measurement_snapshot: { chest_width_cm: 51.0 } },
    "POST",
    201,
  );
  const gsbCount = (
    await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM golden_sample_benchmarks WHERE item_id = $1`, [allItemIds[0]])
  ).rows[0]!.n;
  assert.equal(gsbCount, 1);
  issuedCompare={orderId:cmp3.orderId,lineId:cmp3.lineId,reportId:brId,rootId:taskId,
    releaseId:pubRes.body.release.id,ids:allItemIds,codes:allItemCodes};
});

test("T62-2 (32-G): Approved 4-sample online compare pricing & workflow vs > compare_max_online_items requiring manual quote", async () => {
  // 4 samples: compare_3 ($35) + compare_extra ($12) + 4*$5 ($20) = $67 -> 6700 cents!
  const cmp4 = await createAndPayCompareCart(custA.client, 4, { locales: ["en-US"] });
  assert.equal(cmp4.quotedGroupCents, 6700, "4-sample comparison fee must equal $35 + $12 + 4*$5 = $67");

  const recv4 = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmp4.orderId,
    orderLineId: cmp4.lineId,
    serviceGroupId: cmp4.serviceGroupId,
    samples: [1, 2, 3, 4].map((idx) => ({
      supplierAlias: `Sup-${idx}`,
      productName: "Compare Tee 4x",
      skuCode: "TEE-4X",
      color: "Navy",
      size: "M",
      expectedPosition: idx,
    })),
  });
  const { taskId } = await compileCompareTask(cmp4.orderId, cmp4.lineId, cmp4.serviceGroupId, recv4.itemIds);
  const desk4 = await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare`);
  assert.equal(desk4.body.members.length, 4);
  assert.equal(desk4.body.is_complete_set, true);

  // Exceeding compare_max_online_items (default 10) -> triggers manual quote requirement in commerce cart
  const cartMax = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  const bigCmp = await custA.client.fetch(
    `/me/commerce/carts/${cartMax.body.cart.id}/service-groups`,
    {
      service_type: "compare",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 12,
      purchased_base_inspection_qty: 12,
    },
    "POST",
    201,
  );
  assert.equal(bigCmp.body.service_group.manual_quote_required, true, "> compare_max_online_items must require manual quote");
});

test("T62-3 (T47/T48): Commerce-cart 3-to-2 exception conversion & independent R07 pre-report exit on wrong-item sample", async () => {
  const cmp3to2 = await createAndPayCompareCart(custA.client, 3, { locales: ["en-US"] });
  const {rows:[originalTerm]} = await pool.query<{term: {quantity:number;business_days:number}}>(`
    SELECT line.term FROM orders o CROSS JOIN LATERAL jsonb_array_elements(o.submission_snapshot->'lines') line(term)
    WHERE o.id=$1 AND line.term->>'order_line_id'=$2::text`, [cmp3to2.orderId, cmp3to2.lineId]);
  assert.equal(originalTerm?.term.quantity, 3);
  assert(originalTerm.term.business_days > 0);
  const recv2 = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmp3to2.orderId,
    orderLineId: cmp3to2.lineId,
    serviceGroupId: cmp3to2.serviceGroupId,
    samples: [
      { supplierAlias: "Sup-1", productName: "Polo", skuCode: "POLO-1", color: "White", size: "M", expectedPosition: 1 },
      { supplierAlias: "Sup-2", productName: "Polo", skuCode: "POLO-1", color: "White", size: "M", expectedPosition: 2 },
    ],
  });

  // Drop unreceived 3rd sample via convert-to-two
  const conv = await supportStaff.client.fetch(
    `/orders/${cmp3to2.orderId}/convert-to-two`,
    { drop_label: "3", reason: "Supplier 3 failed to ship sample before deadline" },
    "POST",
    200,
  );
  assert.equal(
    conv.body.adjustment_cents,
    -1500,
    "Exact 3-to-2 conversion on $50 ($35 compare_3 + 3*$5) -> $35 ($25 compare_2 + 2*$5) must equal -1500 cents",
  );
  assert(conv.body.refund_ticket_id, "Refund review ticket must be opened for 3-to-2 price difference");

  const syncedGroup = (
    await pool.query<{ purchased_base_inspection_qty: number }>(
      `SELECT purchased_base_inspection_qty FROM commerce_service_groups WHERE id = $1`,
      [cmp3to2.serviceGroupId],
    )
  ).rows[0]!;
  assert.equal(syncedGroup.purchased_base_inspection_qty, 2);

  // Now compiling the remaining 2 samples as a 2-sample comparison succeeds cleanly!
  const queued = await pool.query("SELECT id,group_id FROM inspection_tasks WHERE order_line_id=$1 AND state='READY' AND compiled_batch_id IS NULL",[cmp3to2.lineId]);
  assert.equal(queued.rowCount,1,"Conversion created a pending comparison that compilation must preserve");
  const provisionalDeadline = new Date(Date.now() + 40 * 86_400_000).toISOString();
  const dispatch = await superAdmin.client.fetch("/staff/dispatch/work-items", {
    warehouse_id: whAId, task_domain: "inspection", source_entity_id: queued.rows[0].id,
    inspection_task_id: queued.rows[0].id, required_role: "inspector", sla_due_at: provisionalDeadline,
  }, "POST", 201);
  assert.equal(dispatch.body.work_item.sla_due_at, provisionalDeadline);
  const { taskId, batchId, planId } = await compileCompareTask(cmp3to2.orderId, cmp3to2.lineId,
    cmp3to2.serviceGroupId, recv2.itemIds, async (lockedPlanId, compileKey) => {
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM dispatch_work_items WHERE id=$1 FOR UPDATE", [dispatch.body.work_item.id]);
        const failure = await receiverA.client.fetch(`/staff/sampling-plans/${lockedPlanId}/compile`, {}, "POST", 409, compileKey);
        assert.equal(failure.body.error.code, "VERSION_CONFLICT");
      } finally {
        try { await blocker.query("ROLLBACK"); } finally { blocker.release(); }
      }
      const lockedDetail = await receiverA.client.fetch(`/staff/sampling-plans/${lockedPlanId}`);
      assert.equal(lockedDetail.body.plan.status, "locked");
      assert.equal(lockedDetail.body.compiled_batch, null);
    });
  assert.equal(taskId,queued.rows[0].id);
  assert.deepEqual((await pool.query("SELECT id,group_id FROM inspection_tasks WHERE order_line_id=$1 AND state<>'VOID'",[cmp3to2.lineId])).rows,queued.rows);
  const compileReplay = await receiverA.client.fetch(`/staff/sampling-plans/${planId}/compile`, {}, "POST", 200);
  const comparisonBatch = compileReplay.body.compiled_batch;
  assert.equal(comparisonBatch.id, batchId);
  assert.equal(comparisonBatch.compiled_qty, 2);
  assert.equal(comparisonBatch.batch_sla_days, originalTerm.term.business_days);
  assert(comparisonBatch.batch_sla_due_at);
  assert.notEqual(comparisonBatch.batch_sla_due_at, provisionalDeadline);
  assert.equal(compileReplay.body.tasks[0].batch_sla_due_at, comparisonBatch.batch_sla_due_at);
  const {rows:[sameDispatch]} = await pool.query(
    "SELECT id,sla_due_at,dispatch_status,execution_generation FROM dispatch_work_items WHERE inspection_task_id=$1", [taskId],
  );
  assert.equal(sameDispatch.id, dispatch.body.work_item.id);
  assert.equal(sameDispatch.sla_due_at.toISOString(), comparisonBatch.batch_sla_due_at);
  assert.equal(sameDispatch.execution_generation, dispatch.body.work_item.execution_generation);
  assert.equal(sameDispatch.dispatch_status, dispatch.body.work_item.dispatch_status);
  const premature = await inspectorA.client.fetch("/staff/reports/business/freeze",{order_line_id:cmp3to2.lineId,report_kind:"sample_comparison"},"POST",422);
  assert.equal(premature.body.error.code,"REPORT_FACTS_INCOMPLETE");
  await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare/assessment`, {
    same_lighting: true,
    same_table_surface: true,
    same_tape_calibration: true,
    same_category_verified: true,
    size_variance_mode: "same_size",
    comparability_status: "comparable",
  });
  const sbsId = randomUUID();
  const sbsIdPhoto = await reportPhoto("Side by side",{comparison:true});
  await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[`w62/sbs2-${sbsId}.jpg`,sbsIdPhoto.bytes]);
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1,$2,$3,$4,'shot',$5,'image/jpeg',$8,$6,'ready',$7)`,
    [sbsId, custA.orgId, cmp3to2.orderId, taskId, `w62/sbs2-${sbsId}.jpg`, sbsIdPhoto.digest, inspectorA.userId,sbsIdPhoto.bytes.length],
  );
  // Submit Chinese-only side-by-side summary, then translate via comparison_evidence:<id>:diff_summary (P1-2 check)
  const evRes = await inspectorA.client.fetch(
    `/staff/inspection-tasks/${taskId}/compare/evidence`,
    {
      media_asset_id: sbsId,
      member_item_ids: recv2.itemIds,
      diff_summary_zh: "两件对称对比一致",
      severity: "attention",
    },
    "POST",
    201,
  );
  const sbsEvidenceId = String(evRes.body.id);
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED' WHERE id = $1`, [taskId]);
  const fr2 = await inspectorA.client.fetch("/staff/reports/business/freeze", { order_line_id: cmp3to2.lineId, report_kind: "sample_comparison" }, "POST", 201);
  for (const v of fr2.body.variants as Array<{ id: string }>) {
    await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/translations`, {
      translations: [
        {
          source_key: `comparison_evidence:${sbsEvidenceId}:diff_summary`,
          source_text: "两件对称对比一致",
          translated_text: "Translated Two-Sample Placket Alignment Verified",
          source_kind: "human",
        },
      ],
    });
    const j = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${j.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve" });
  }
  const pub2 = await reviewerA.client.fetch(`/staff/reports/business/${fr2.body.business_report.id}/publish-release`, {}, "POST", 200);
  const enHtml2 = pub2.body.release.published_variants_manifest.find(
    (m: { locale: string; artifact_kind: string }) => m.locale === "en-US" && m.artifact_kind === "online_document",
  );
  const enPdf2 = pub2.body.release.published_variants_manifest.find(
    (m: { locale: string; artifact_kind: string }) => m.locale === "en-US" && m.artifact_kind === "pdf",
  );
  const enHtmlText2 = (
    await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enHtml2.render_artifact_id}/download`, undefined, "GET", 200)
  ).buffer.toString("utf8");
  const enPdfText2 = await extractPdfText(
    (await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enPdf2.render_artifact_id}/download`, undefined, "GET", 200)).buffer,
  );
  assert(enHtmlText2.includes("Translated Two-Sample Placket Alignment Verified"), "Translated side-by-side summary must appear in en-US HTML");
  assert(enPdfText2.includes("Translated Two-Sample Placket Alignment Verified"), "Translated side-by-side summary must appear in en-US PDF");
  assert(!enHtmlText2.includes("两件对称对比一致"), "Untranslated Chinese must NOT leak into en-US HTML");
  assert(!enPdfText2.includes("两件对称对比一致"), "Untranslated Chinese must NOT leak into en-US PDF");

  // Independent R07 pre-report legal exit for an uninspected wrong-item sample while order is still waiting
  const cmpWrong = await createAndPayCompareCart(custA.client, 2, { locales: ["en-US"] });
  const wrongRecv = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmpWrong.orderId,
    orderLineId: cmpWrong.lineId,
    serviceGroupId: cmpWrong.serviceGroupId,
    samples: [{ supplierAlias: "Sup-Bad", productName: "Wrong Item", skuCode: "WRONG", color: "Red", size: "S", expectedPosition: 1 }],
  });
  await pool.query(`UPDATE warehouse_items SET identity_state = 'mismatch', commission_state = 'wrong_item_hold' WHERE id = $1`, [wrongRecv.itemIds[0]]);
  const destination={recipient:"Seller Return Desk",phone:"13800000000",address:"Guangzhou Return Hub 62"};
  const exitReq=await custA.client.fetch(`/orders/${cmpWrong.orderId}/send-items/exit-request`,{
    item_ids:[wrongRecv.itemIds[0]],reason:"wrong_item",exit_action:"return_to_seller",destination,
    customer_note:"Return the mismatched comparison sample only.",
  },"POST",201);
  await superAdmin.client.fetch(`/staff/exit-requests/${exitReq.body.id}/review`,{
    decision:"approve",note:"Checked physical mismatch and sender on this sample.",
  });
  const exitRes = await custA.client.fetch(
    "/me/dispatch/consolidate",
    {
      item_ids: [wrongRecv.itemIds[0]],
      exit_request_id:exitReq.body.id,
      exit_channel: "return_to_seller",
      pre_report_exit_reason: "wrong_item_received",
      destination: { recipient: "Seller Return Desk", phone: "13800000000", address: "Guangzhou Return Hub 62" },
    },
    "POST",
    201,
  );
  assert.equal(exitRes.body.job.pre_report_exit_reason, "wrong_item_received");
});

test("T62-4 (§07/T05/Z15 Guards): Cross-category block, missing-member block, missing SBS evidence block & M-vs-L natural size variance disclaimer", async () => {
  // Cart rejects differing sizes without size_mismatch_confirmed
  const cartC = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  await custA.client.fetch(
    `/me/commerce/carts/${cartC.body.cart.id}/service-groups`,
    {
      service_type: "compare",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 2,
      purchased_base_inspection_qty: 2,
      optional_variant_matrix: [{ size: "M" }, { size: "L" }],
    },
    "POST",
    422,
  );

  // Confirmed M vs L compare order
  const cmpSize = await createAndPayCompareCart(custA.client, 2, {
    locales: ["en-US", "zh-CN"],
    variantMatrix: [{ size: "M" }, { size: "L" }],
    sizeMismatchConfirmed: true,
  });
  const recvSize = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmpSize.orderId,
    orderLineId: cmpSize.lineId,
    serviceGroupId: cmpSize.serviceGroupId,
    samples: [
      { supplierAlias: "Sup-M", productName: "Hoodie", skuCode: "HD-01", color: "Grey", size: "M", expectedPosition: 1 },
      { supplierAlias: "Sup-L", productName: "Hoodie", skuCode: "HD-01", color: "Grey", size: "L", expectedPosition: 2 },
    ],
  });
  const { taskId } = await compileCompareTask(cmpSize.orderId, cmpSize.lineId, cmpSize.serviceGroupId, recvSize.itemIds);

  // Trying to save same_size comparability on M vs L MUST fail 422 COMPARISON_SIZE_VARIANCE_UNNOTED
  const unnoted = await inspectorA.client.fetch(
    `/staff/inspection-tasks/${taskId}/compare/assessment`,
    {
      same_lighting: true,
      same_table_surface: true,
      same_tape_calibration: true,
      same_category_verified: true,
      size_variance_mode: "same_size",
      comparability_status: "comparable",
    },
    "POST",
    422,
  );
  assert.equal(unnoted.body.error.code, "COMPARISON_SIZE_VARIANCE_UNNOTED");

  // Save incomparable_blocked -> freezing facts MUST reject 409 COMPARISON_NOT_COMPARABLE
  await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare/assessment`, {
    same_lighting: false,
    same_table_surface: true,
    same_tape_calibration: true,
    same_category_verified: true,
    size_variance_mode: "blocked_incomparable",
    comparability_status: "incomparable_blocked",
    incomparability_reason: "Pending uniform lighting station",
  });
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED' WHERE id = $1`, [taskId]);
  const blockedFreeze = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: cmpSize.lineId, report_kind: "sample_comparison" },
    "POST",
    409,
  );
  assert.equal(blockedFreeze.body.error.code, "COMPARISON_NOT_COMPARABLE");

  // Save cross_size_natural_variance_noted WITHOUT side-by-side evidence -> freeze succeeds (T53 compatibility) BUT QA approve MUST fail 409 COMPARISON_EVIDENCE_REQUIRED!
  await inspectorA.client.fetch(`/staff/inspection-tasks/${taskId}/compare/assessment`, {
    same_lighting: true,
    same_table_surface: true,
    same_tape_calibration: true,
    same_category_verified: true,
    size_variance_mode: "cross_size_natural_variance_noted",
    comparability_status: "comparable_with_size_note",
    notes_zh: "M码与L码自然尺差说明",
    notes_en: "M vs L size variance noted",
  });
  const noEvFreeze = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: cmpSize.lineId, report_kind: "sample_comparison" },
    "POST",
    201,
  );
  const noEvVar = noEvFreeze.body.variants[0];
  const jNoEv = await inspectorA.client.fetch(`/staff/reports/variants/${noEvVar.id}/render-jobs`, {}, "POST", 201);
  await inspectorA.client.fetch(`/staff/reports/render-jobs/${jNoEv.body.job.id}/execute`, {}, "POST", 200);
  const noEvQa = await reviewerA.client.fetch(
    `/staff/reports/variants/${noEvVar.id}/qa-review`,
    { decision: "approve" },
    "POST",
    409,
  );
  assert.equal(noEvQa.body.error.code, "COMPARISON_EVIDENCE_REQUIRED");

  // Now attach side-by-side evidence -> re-freeze -> render -> QA approve -> publish -> verify natural-size-variance disclaimer appears in PDF without misclassifying as defect
  const sbsSizeId = randomUUID();
  const sbsSizeIdPhoto = await reportPhoto("Side by side",{comparison:true});
  await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[`w62/sbs-sz-${sbsSizeId}.jpg`,sbsSizeIdPhoto.bytes]);
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1,$2,$3,$4,'shot',$5,'image/jpeg',$8,$6,'ready',$7)`,
    [sbsSizeId, custA.orgId, cmpSize.orderId, taskId, `w62/sbs-sz-${sbsSizeId}.jpg`, sbsSizeIdPhoto.digest, inspectorA.userId,sbsSizeIdPhoto.bytes.length],
  );
  await inspectorA.client.fetch(
    `/staff/inspection-tasks/${taskId}/compare/evidence`,
    {
      media_asset_id: sbsSizeId,
      member_item_ids: recvSize.itemIds,
      check_key: "body_length",
      diff_summary_zh: "M 码与 L 码衣长差 2.0 cm 属自然尺码档差",
      diff_summary_en: "2.0 cm body length difference between M and L reflects natural size grading",
      severity: "attention",
    },
    "POST",
    201,
  );
  const fWithEv = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: cmpSize.lineId, report_kind: "sample_comparison" },
    "POST",
    201,
  );
  for (const v of fWithEv.body.variants as Array<{ id: string }>) {
    const j = await inspectorA.client.fetch(`/staff/reports/variants/${v.id}/render-jobs`, {}, "POST", 201);
    await inspectorA.client.fetch(`/staff/reports/render-jobs/${j.body.job.id}/execute`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve" });
  }
  const pubSize = await reviewerA.client.fetch(`/staff/reports/business/${fWithEv.body.business_report.id}/publish-release`, {}, "POST", 200);
  const enSizeArt = pubSize.body.release.published_variants_manifest.find(
    (m: { locale: string; artifact_kind: string }) => m.locale === "en-US" && m.artifact_kind === "pdf",
  );
  const szPdf = await inspectorA.client.fetchRaw(`/staff/reports/render-artifacts/${enSizeArt.render_artifact_id}/download`);
  const szText = await extractPdfText(szPdf.buffer);
  assert(szText.includes("natural size grading"), "Natural size variance disclaimer must render in EN comparison PDF");
  assert.equal(fWithEv.body.fact_version.facts.defects.length, 0, "Natural size grading must not be auto-recorded as defects");

  // Cross-category member metadata -> blocked at compare assessment AND freeze with 422 CROSS_CATEGORY_COMPARISON_FORBIDDEN
  const cmpCross = await createAndPayCompareCart(custA.client, 2, { locales: ["en-US"] });
  const recvCross = await receiveAndIdentifyCompareSamples({
    orgId: custA.orgId,
    orderId: cmpCross.orderId,
    orderLineId: cmpCross.lineId,
    serviceGroupId: cmpCross.serviceGroupId,
    samples: [
      { supplierAlias: "Sup-A", productName: "Tee", skuCode: "T-1", color: "White", size: "M", expectedPosition: 1 },
      { supplierAlias: "Sup-B", productName: "Tote Bag", skuCode: "BAG-1", color: "Tan", size: "OS", expectedPosition: 2 },
    ],
  });
  await pool.query(
    `UPDATE warehouse_items SET actual_attributes = jsonb_set(actual_attributes, '{category_slug}', '"bags"') WHERE id = $1`,
    [recvCross.itemIds[1]],
  );
  const crossComp = await compileCompareTask(cmpCross.orderId, cmpCross.lineId, cmpCross.serviceGroupId, recvCross.itemIds);
  const crossErr = await inspectorA.client.fetch(
    `/staff/inspection-tasks/${crossComp.taskId}/compare/assessment`,
    {
      same_lighting: true,
      same_table_surface: true,
      same_tape_calibration: true,
      same_category_verified: true,
      size_variance_mode: "same_size",
      comparability_status: "comparable",
    },
    "POST",
    422,
  );
  assert.equal(crossErr.body.error.code, "CROSS_CATEGORY_COMPARISON_FORBIDDEN");
});

test("T62-5 (Z15 Isolation, RBAC, Routes & i18n): Multi-tenant/warehouse isolation, tabs parity & bilingual Wave 62 errors", async () => {
  const errCodes = [
    "COMPARISON_ASSESSMENT_REQUIRED",
    "COMPARISON_NOT_COMPARABLE",
    "COMPARISON_SIZE_VARIANCE_UNNOTED",
    "COMPARISON_EVIDENCE_REQUIRED",
    "CROSS_CATEGORY_COMPARISON_FORBIDDEN",
    "COMPARISON_GROUP_INCOMPLETE",
  ];
  for (const c of errCodes) {
    assert.notEqual(localizeErrorCode("en-US", c), c, `Missing en-US for ${c}`);
    assert.notEqual(localizeErrorCode("zh-CN", c), c, `Missing zh-CN for ${c}`);
  }

  assert.deepEqual(resolvePortalRoute("/wh/compare"), { area: "warehouse", view: "warehouse-compare" });
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  // Warehouse B staff cannot access Warehouse A compare task or report
  const queueA = await inspectorA.client.fetch("/staff/compare/queue");
  const sampleTaskId = String(queueA.body.comparison_tasks[0].id);
  await reviewerWhB.client.fetch(`/staff/inspection-tasks/${sampleTaskId}/compare`, undefined, "GET", 403);
  await custA.client.fetch(`/staff/inspection-tasks/${sampleTaskId}/compare`, undefined, "GET", 403);

  // Customer B cannot read Customer A's business comparison reports
  const reportsA = await custA.client.fetch("/me/business-reports");
  const sampleRepId = String(reportsA.body.items[0].business_report_id);
  await custB.client.fetch(`/me/business-reports/${sampleRepId}`, undefined, "GET", 404);

  // Z15 Parallel Isolation + T23 Customer-Supplied Tolerance Check:
  // A separate partial Product Inspection order running alongside Sample Comparison retains independent state/reports/clocks
  const piCart = await custA.client.fetch("/me/commerce/carts", { ui_locale_at_creation: "en-US" }, "POST", 201);
  await custA.client.fetch(
    `/me/commerce/carts/${piCart.body.cart.id}/service-groups`,
    {
      service_type: "inspection",
      catalog_product_type_id: tShirtId,
      expected_inbound_qty: 5,
      purchased_base_inspection_qty: 2,
      preset: "basic",
      module_coverages: [],
    },
    "POST",
    201,
  );
  const piPay = await custA.client.fetch(`/cart/${piCart.body.cart.id}/pay`, {
    channel: "stripe",
    report_locale_set: ["en-US"],
    primary_report_locale: "en-US",
    acknowledgements: fullAcks,
  });
  await custA.client.fetch(`/checkout/demo/${piPay.body.attempt_id}`, {}, "POST", 200);
  const piOrdDetail = await custA.client.fetch(`/orders/${piPay.body.order_id}`);
  assert.equal(piOrdDetail.body.state, "awaiting_samples");
  assert.notEqual(piOrdDetail.body.id, sampleRepId);
});

test("T62-6: exact comparison member by code, multiple amendments preserve prior values, neighbors and signed history", async()=>{
  assert(issuedCompare);
  const {codes,ids}=issuedCompare;
  const people={
    customer:custA.client,support:supportStaff.client,operator:inspectorA,
    foreignReviewer:reviewerWhB.client,reviewer:reviewerA.client,
    manager:(await createStaff(["warehouse_admin"],"manager62",[whAId])).client,
    authorizer:(await createStaff(["reviewer","inspector"],"authorize62",[whAId])).client,
  };
  let releaseId=issuedCompare.releaseId;
  const expected=[51,51.5,52.5];
  for (const [member,reading] of [[2,52],[2,52.2],[1,51.2]] as const) {
    const visit=await repeatGroupVisit(pool,people,{...issuedCompare,releaseId,
      itemId:ids[member],component:codes[member],values:{chest_width:reading},
      members:ids.map((id,i)=>({id,code:codes[i]}))});
    expected[member]=reading;
    const matrix=visit.after.comparison.metric_spreads.find((m:any)=>m.item_key==="chest_width");
    assert.deepEqual(codes.map(code=>matrix.values_by_member[code]),expected);
    assert.equal(matrix.max_minus_min,Math.round((Math.max(...expected)-Math.min(...expected))*100)/100);
    assert.equal(visit.after.comparison.side_by_side_evidence[0].before_reinspection,true);
    for(const html of Object.values(visit.html)) for(const [i,code] of codes.entries())
      assert(html.includes(code+": "+expected[i]));
    assert(visit.html["en-US"].includes("Original comparison, before reinspection."));
    assert(visit.html["zh-CN"].includes("复测前的原对比记录"));
    releaseId=visit.releaseId;
  }
});
