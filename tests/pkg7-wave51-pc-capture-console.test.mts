import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
const { workOnce } = await import("../packages/core/worker");
const { canonicalizeQuery, S3CompatibleStorageProvider } = await import("../packages/core/object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

const ACCESS_KEY = "QCWW51TESTKEY";
const SECRET_KEY = "qcw-w51-capture-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w51-evidence";

function verifySigV4(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("AWS4-HMAC-SHA256 ")) {
    const credMatch = auth.match(/Credential=([^,]+)/);
    const shMatch = auth.match(/SignedHeaders=([^,]+)/);
    const sigMatch = auth.match(/Signature=([a-f0-9]+)/);
    if (!credMatch || !shMatch || !sigMatch) return false;
    const [accessKey, dateStamp, region, service, reqType] = credMatch[1].split("/");
    if (accessKey !== ACCESS_KEY || region !== REGION || service !== "s3" || reqType !== "aws4_request") return false;
    const amzDate = String(req.headers["x-amz-date"] ?? "");
    const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
    if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== createHash("sha256").update(payload).digest("hex")) return false;
    const signedKeys = shMatch[1].split(";");
    const canonicalHeaders = signedKeys.map((k) => `${k}:${String(req.headers[k] ?? "").trim()}\n`).join("");
    const canonicalRequest = [
      (req.method ?? "GET").toUpperCase(),
      fullUrl.pathname,
      canonicalizeQuery(fullUrl.searchParams),
      canonicalHeaders,
      shMatch[1],
      payloadHash,
    ].join("\n");
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
    const kDate = createHmac("sha256", `AWS4${SECRET_KEY}`).update(dateStamp).digest();
    const kRegion = createHmac("sha256", kDate).update(region).digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    return createHmac("sha256", kSigning).update(stringToSign).digest("hex") === sigMatch[1];
  }
  const sig = fullUrl.searchParams.get("X-Amz-Signature");
  const cred = fullUrl.searchParams.get("X-Amz-Credential");
  const amzDate = fullUrl.searchParams.get("X-Amz-Date");
  const sh = fullUrl.searchParams.get("X-Amz-SignedHeaders");
  if (!sig || !cred || !amzDate || !sh) return false;
  const [accessKey, dateStamp, region] = cred.split("/");
  if (accessKey !== ACCESS_KEY || region !== REGION) return false;
  const clone = new URLSearchParams(fullUrl.searchParams);
  clone.delete("X-Amz-Signature");
  const signedKeys = sh.split(";");
  const canonicalHeaders = signedKeys.map((k) => `${k}:${String(req.headers[k] ?? "").trim()}\n`).join("");
  const canonicalRequest = [
    (req.method ?? "GET").toUpperCase(),
    fullUrl.pathname,
    canonicalizeQuery(clone),
    canonicalHeaders,
    sh,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const kDate = createHmac("sha256", `AWS4${SECRET_KEY}`).update(dateStamp).digest();
  const kRegion = createHmac("sha256", kDate).update(region).digest();
  const kService = createHmac("sha256", kRegion).update("s3").digest();
  const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
  return createHmac("sha256", kSigning).update(stringToSign).digest("hex") === sig;
}

const s3Map = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();
const s3Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.from(ch));
  const payload = Buffer.concat(chunks);
  const fullUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const fullKey = fullUrl.pathname.replace(/^\/+/, "");
  if (!verifySigV4(req, fullUrl, payload)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
    const src = s3Map.get(decodeURIComponent(String(req.headers["x-amz-copy-source"])).replace(/^\/+/, ""));
    if (!src) {
      res.writeHead(404);
      res.end();
      return;
    }
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    s3Map.set(fullKey, { ...src, versionId });
    res.writeHead(200, { etag: src.etag, "x-amz-version-id": versionId, "content-type": "application/xml" });
    res.end(`<CopyObjectResult><ETag>${src.etag}</ETag></CopyObjectResult>`);
    return;
  }
  if (req.method === "PUT") {
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    s3Map.set(fullKey, { body: payload, contentType: String(req.headers["content-type"] ?? "application/octet-stream"), etag, versionId });
    res.writeHead(200, { etag, "x-amz-version-id": versionId });
    res.end();
    return;
  }
  if (req.method === "HEAD") {
    const obj = s3Map.get(fullKey);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-length": String(obj.body.length), "content-type": obj.contentType, etag: obj.etag, "x-amz-version-id": obj.versionId });
    res.end();
    return;
  }
  if (req.method === "GET") {
    const obj = s3Map.get(fullKey);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": obj.contentType, "content-length": String(obj.body.length), etag: obj.etag, "x-amz-version-id": obj.versionId });
    res.end(obj.body);
    return;
  }
  res.writeHead(405);
  res.end();
});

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
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text})`);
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

async function createStaff(roles: string[], prefix: string, allowedWarehouses?: string[]) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [
    userId,
    `${prefix} Staff`,
  ]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if (allowedWarehouses) {
    await pool.query(
      `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, preferred_locale, allowed_warehouse_ids)
       VALUES ($1, $2, $3, 'active', 'active', 'zh-CN', $4::text[])`,
      [userId, `EMP51-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let inspectorB: Awaited<ReturnType<typeof createStaff>>;
let inspectorOtherWh: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let locId: string;
let stationId: string;
let devIosId: string;
let devAndId: string;
let pairingIosId: string;
let sessionIosId: string;
let sessionAndId: string;

let orderId: string;
let item1Id: string;
let item2Id: string;
let task1Id: string;
let task2Id: string;
let otherTaskId: string;
let otherItemId: string;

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
    ["admin", "receiving", "inspector"].map((n) => `${n}@qcw.test`),
  ]);

  registerRuntimeObjectStorageProvider(
    new S3CompatibleStorageProvider({
      providerKey: "w51-test-s3",
      providerType: "cloudflare_r2",
      endpoint: s3Endpoint,
      region: REGION,
      bucket: BUCKET,
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
      addressingStyle: "path",
      allowInsecureLoopbackForTest: true,
    }),
  );

  const tplRow = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED' AND tv.template_key = 'apparel-inspection'
       LIMIT 1`,
    )
  ).rows[0]!;

  whId = randomUUID();
  whOtherId = randomUUID();
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $3, '深圳51PC摄影仓', 'Shenzhen PC Console Lab', 'active', true, true, true, true),
            ($2, $4, '杭州51隔离仓', 'Hangzhou Isolated Lab', 'active', true, true, true, true)`,
    [whId, whOtherId, `WH51A-${whId.slice(0, 4)}`, `WH51B-${whOtherId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC51-${locId.slice(0, 4)}`, whId],
  );
  stationId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, required_device_roles, status)
     VALUES ($1, $2, 'ST51-PC-B', 'B_inspection_shoot', 'PC质检摄影B工位', 'PC QC Shoot Station B', ARRAY['camera'], 'active')`,
    [stationId, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-213");
  inspectorA = await createStaff(["inspector"], "inspa-213", [whId]);
  inspectorB = await createStaff(["inspector"], "inspb-213", [whId]);
  inspectorOtherWh = await createStaff(["inspector"], "inspo-213", [whOtherId]);
  custA = await createCustomer("cust-213");

  devIosId = randomUUID();
  devAndId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, online_status, spec_meta, registered_by, approved_by, approved_at
     ) VALUES
       ($1, $3, $5, $6, 'camera', 'warehouse_owned', $7, 'approved', 'online',
        '{"supports_tap_focus":true,"supports_exposure_comp":true,"supports_torch":false,"supports_optical_zoom":false,"available_lenses":["wide_1x"]}'::jsonb,
        $9, $10, now()),
       ($2, $4, $5, $6, 'camera', 'warehouse_owned', $8, 'approved', 'online',
        '{"supports_tap_focus":true,"supports_torch":true,"supports_optical_zoom":false,"available_lenses":["wide_1x","macro"]}'::jsonb,
        $9, $10, now())`,
    [
      devIosId,
      devAndId,
      `IOS51-${devIosId.slice(0, 4)}`,
      `AND51-${devAndId.slice(0, 4)}`,
      whId,
      stationId,
      sha256("hw-ios-51"),
      sha256("hw-and-51"),
      inspectorA.userId,
      superAdmin.userId,
    ],
  );

  // Pair both Role A (iPhone) and Role B (Android) cameras for inspectorA using Wave 50 endpoints
  const chA = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "A_overhead" },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devIosId, manual_code: chA.body.manual_code },
    "POST",
    200,
  );
  const confA = await inspectorA.client.fetch(`/staff/capture/pairing-challenges/${chA.body.challenge.id}/confirm`, {}, "POST", 200);
  pairingIosId = confA.body.pairing.id;
  sessionIosId = confA.body.session.id;

  const chB = await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges",
    { warehouse_id: whId, workstation_id: stationId, camera_role: "B_detail_macro" },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    "/staff/capture/pairing-challenges/claim",
    { device_id: devAndId, manual_code: chB.body.manual_code },
    "POST",
    200,
  );
  const confB = await inspectorA.client.fetch(`/staff/capture/pairing-challenges/${chB.body.challenge.id}/confirm`, {}, "POST", 200);
  sessionAndId = confB.body.session.id;

  // Create real order with 2 items & 2 inspection tasks (ITM-1 & ITM-2)
  orderId = randomUUID();
  const lineId = randomUUID();
  const exp1Id = randomUUID();
  const exp2Id = randomUUID();
  item1Id = randomUUID();
  item2Id = randomUUID();
  const link1Id = randomUUID();
  const link2Id = randomUUID();
  const pkgId = randomUUID();
  const intakeBatchId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, customer_notes, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'queued', 1, 5000, 'USD', now(), 'Wave 51 Console Test', '{"label":"W51"}'::jsonb)`,
    [orderId, custA.orgId, custA.userId, `QW51${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_sla_commitments (order_id, batch_key, warehouse_id, estimated_workload_minutes, effective_capacity_minutes_per_day, safety_buffer_minutes, created_by, updated_by)
     VALUES ($1, 'ORDER', $2, 30, 480, 15, $3, $3)`,
    [orderId, whId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, custA.orgId, orderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"ITM-1"}'::jsonb, true), ($3, $2, 2, '{"name":"ITM-2"}'::jsonb, true)`,
    [exp1Id, lineId, exp2Id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P51-${pkgId.slice(0, 7).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, label_readback_required, label_readback_verified_at)
     VALUES
       ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now()),
       ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now())`,
    [item1Id, `ITM51-1-${item1Id.slice(0, 4)}`, custA.orgId, pkgId, locId, item2Id, `ITM51-2-${item2Id.slice(0, 4)}`, intakeBatchId],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [link1Id, custA.orgId, lineId, exp1Id, item1Id, link2Id, exp2Id, item2Id],
  );

  task1Id = randomUUID();
  task2Id = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, workstation_id, state, revision, compiled_modules)
     VALUES
       ($1, $2, $3, $4, $5, $6, 'IN_PROGRESS', 1, ARRAY['base_inspection']::text[]),
       ($7, $2, $8, $4, $5, $6, 'READY', 1, ARRAY['base_inspection']::text[])`,
    [task1Id, lineId, link1Id, tplRow.template_version_id, whId, stationId, task2Id, link2Id],
  );

  // Separate order/item/task in whOtherId (intentionally NULL warehouse_id on inspection_tasks to verify resolution!)
  const otherLocId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id) VALUES ($1, $2, 'post_inspection', 100, true, $3)`,
    [otherLocId, `LOC51O-${otherLocId.slice(0, 4)}`, whOtherId],
  );
  const otherOrderId = randomUUID();
  const otherLineId = randomUUID();
  const otherExpId = randomUUID();
  otherItemId = randomUUID();
  const otherLinkId = randomUUID();
  const otherPkgId = randomUUID();
  otherTaskId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, customer_notes, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'queued', 1, 5000, 'USD', now(), 'Wave 51 Other WH', '{"label":"W51O"}'::jsonb)`,
    [otherOrderId, custA.orgId, custA.userId, `QW51O${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [otherLineId, custA.orgId, otherOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, 1, '{"name":"OTH"}'::jsonb, true)`,
    [otherExpId, otherLineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [otherPkgId, `P51O-${otherPkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whOtherId, otherLocId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, label_readback_required, label_readback_verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', true, now())`,
    [otherItemId, `ITM51-O-${otherItemId.slice(0, 4)}`, custA.orgId, otherPkgId, otherLocId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at) VALUES ($1, $2, $3, $4, $5, now())`,
    [otherLinkId, custA.orgId, otherLineId, otherExpId, otherItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, state, revision, compiled_modules)
     VALUES ($1, $2, $3, $4, 'IN_PROGRESS', 1, ARRAY['base_inspection']::text[])`,
    [otherTaskId, otherLineId, otherLinkId, tplRow.template_version_id],
  );
});

after(async () => {
  registerTestAllowedStorageEndpointOrigin(null);
  registerRuntimeObjectStorageProvider(null);
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T51-1 (CAP02 Layout Preferences & Preset Recommendation): docked/enlarged layout persistence & honest offline role fallback", async () => {
  // Invalid countdown rejected (422 CAPTURE_COUNTDOWN_INVALID)
  await inspectorA.client.fetch(
    "/staff/capture/console/preferences",
    { workstation_scope: stationId, layout_mode: "docked", docked_width_px: 460, default_countdown_sec: 7 },
    "PUT",
    422,
  );

  const saved = await inspectorA.client.fetch(
    "/staff/capture/console/preferences",
    {
      workstation_scope: stationId,
      layout_mode: "docked",
      docked_width_px: 480,
      default_countdown_sec: 5,
      sound_feedback_enabled: true,
      grid_overlay_enabled: true,
      preferred_camera_role: "B_detail_macro",
    },
    "PUT",
    200,
  );
  assert.equal(saved.body.layout_mode, "docked");
  assert.equal(saved.body.docked_width_px, 480);

  // Create preset requiring B_detail_macro -> matches online Role B Android session
  const presetCode = `macro_w51_${randomUUID().slice(0, 6)}`;
  await pool.query(
    `INSERT INTO measurement_camera_presets (code, name_zh, name_en, view_key, recommended_camera_role, capture_kind, default_countdown_sec)
     VALUES ($1, '波次51细节刻度', 'Wave 51 Macro Ruler', 'detail', 'B_detail_macro', 'photo', 3)`,
    [presetCode],
  );

  const unannounced = await inspectorA.client.fetch(
    `/staff/capture/console/context?workstation_id=${stationId}&inspection_task_id=${task1Id}&preset_code=${presetCode}`,
  );
  assert.equal(unannounced.body.preset_recommendation.recommended_camera_available, false);
  for (const sessionId of [sessionIosId, sessionAndId]) {
    await inspectorA.client.fetch(`/staff/capture/sessions/${sessionId}/telemetry`, {
      control_channel_state: "connected", camera_permission_state: "granted",
    }, "POST", 200);
  }

  const ctxOk = await inspectorA.client.fetch(
    `/staff/capture/console/context?workstation_id=${stationId}&inspection_task_id=${task1Id}&preset_code=${presetCode}`,
  );
  assert.equal(ctxOk.body.preferences.layout_mode, "docked");
  assert.equal(ctxOk.body.preset_recommendation.recommended_camera_role, "B_detail_macro");
  assert.equal(ctxOk.body.preset_recommendation.recommended_camera_available, true);
  assert.equal(ctxOk.body.preset_recommendation.recommended_session_id, sessionAndId);

  // If no camera with role C_mobile_handheld is connected, reports recommended_camera_available=false cleanly
  const presetC = `handheld_w51_${randomUUID().slice(0, 6)}`;
  await pool.query(
    `INSERT INTO measurement_camera_presets (code, name_zh, name_en, view_key, recommended_camera_role)
     VALUES ($1, '手持机动', 'Handheld Role C', 'side', 'C_mobile_handheld')`,
    [presetC],
  );
  const ctxFallback = await inspectorA.client.fetch(
    `/staff/capture/console/context?workstation_id=${stationId}&inspection_task_id=${task1Id}&preset_code=${presetC}`,
  );
  assert.equal(ctxFallback.body.preset_recommendation.recommended_camera_available, false);
  assert.equal(ctxFallback.body.preset_recommendation.fallback_sessions.length >= 2, true);
});

test("Browser device-test still is leased to one camera and can only be claimed once", async () => {
  const result = await inspectorA.client.fetch("/staff/capture/console/shutter", {
    command_key: `BROWSER-STILL-${randomUUID()}`,
    session_id: sessionAndId,
    action_mode: "still",
    evidence_purpose: "device_test",
    countdown_sec: 0,
  }, "POST", 201);
  const command = result.body.command;
  assert.equal(command.device_id, devAndId);
  assert(command.control_lease_id);
  assert(Number(command.device_auth_generation) > 0);
  assert.equal(command.org_id, null);

  const target = `/staff/capture/sessions/${sessionAndId}/browser-photo`;
  const other = `/staff/capture/sessions/${sessionIosId}/browser-photo`;
  assert.equal((await inspectorA.client.fetch(target)).body.command_id, command.id);
  assert.equal((await inspectorA.client.fetch(other)).body.command_id, null);
  await inspectorA.client.fetch(other, { command_id: command.id }, "POST", 409);
  await inspectorA.client.fetch(target, { command_id: command.id }, "POST", 200);
  await inspectorA.client.fetch(target, { command_id: command.id }, "POST", 409);
  assert.equal((await inspectorA.client.fetch(target)).body.command_id, null);
});

test("T51-2 (CAP03 & CAP04 Single-Target Mouse Shutter 0/3/5/10/15s, Bounded Burst & Video Start/Stop): single-device targeting, concurrent guards & active recording persistence", async () => {
  // Invalid delay rejected
  const badDelay = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-BAD-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 7,
      inspection_task_id: task1Id,
      warehouse_item_id: item1Id,
    },
    "POST",
    422,
  );
  assert.equal(badDelay.body.error.code, "CAPTURE_COUNTDOWN_INVALID");

  // 5s delayed shutter targets ONLY Role A iPhone (not Role B Android) with frozen context
  const stillRes = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-5S-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 5,
      evidence_purpose: "inspection_measurement",
      inspection_task_id: task1Id,
      warehouse_item_id: item1Id,
      checkpoint_code: "width",
    },
    "POST",
    201,
  );
  assert.equal(stillRes.body.command.device_id, devIosId);
  assert.equal(stillRes.body.command.capture_params.countdown_sec, 5);

  // Pending countdown shutter appears in console pending_commands & can be cancelled (CAP03)
  const ctxPending = await inspectorA.client.fetch(`/staff/capture/console/context?workstation_id=${stationId}&inspection_task_id=${task1Id}`);
  assert(ctxPending.body.pending_commands.some((c: any) => c.id === stillRes.body.command.id));
  const cancelRes = await inspectorA.client.fetch(
    `/staff/capture/commands/${stillRes.body.command.id}/cancel`,
    { reason: "operator_cancelled_countdown" },
    "POST",
    200,
  );
  assert.equal(cancelRes.body.command.command_status, "cancelled");
  const cancelEvents = (
    await pool.query<{ event_type: string }>(`SELECT event_type FROM capture_command_events WHERE command_id = $1`, [stillRes.body.command.id])
  ).rows.map((r) => r.event_type);
  assert(cancelEvents.includes("cancelled"));

  // Bounded burst (4 shots) creates batch; second concurrent burst on same camera blocked (409 CAPTURE_BURST_ALREADY_RUNNING)
  const burstRes = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-BRST-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "burst",
      countdown_sec: 0,
      burst_count: 4,
      burst_interval_ms: 800,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
    },
    "POST",
    201,
  );
  const burstId = burstRes.body.burst_batch.id;
  const dupBurst = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-BRST2-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "burst",
      countdown_sec: 0,
      burst_count: 3,
      burst_interval_ms: 800,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
    },
    "POST",
    409,
  );
  assert.equal(dupBurst.body.error.code, "CAPTURE_BURST_ALREADY_RUNNING");
  const stoppedBurst = await inspectorA.client.fetch(`/staff/capture/console/bursts/${burstId}/stop`, {}, "POST", 200);
  assert.equal(stoppedBurst.body.batch_status, "stopped");
  const burstCmdRow = (
    await pool.query<{ command_status: string }>(`SELECT command_status FROM capture_commands WHERE id = $1`, [burstRes.body.command.id])
  ).rows[0];
  assert.equal(burstCmdRow.command_status, "cancelled");
  const ctxGuard = await inspectorA.client.fetch(`/staff/capture/sessions/${sessionIosId}/context-switch-guard`);
  assert.equal(ctxGuard.body.safe_to_switch_context, true);

  // Video start on Role B Android stays visible with session_id in console context even when inspecting Role A; blocks duplicate video until stopped
  const vidRes = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-VID-${randomUUID().slice(0, 6)}`,
      session_id: sessionAndId,
      action_mode: "video_start",
      countdown_sec: 3,
      max_duration_sec: 60,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
    },
    "POST",
    201,
  );
  const vidCmdId = vidRes.body.command.id;
  const dupVid = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-VID2-${randomUUID().slice(0, 6)}`,
      session_id: sessionAndId,
      action_mode: "video_start",
      countdown_sec: 0,
      max_duration_sec: 30,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
    },
    "POST",
    409,
  );
  assert.equal(dupVid.body.error.code, "CAPTURE_VIDEO_ALREADY_RECORDING");

  const ctxRec = await inspectorA.client.fetch(`/staff/capture/console/context?workstation_id=${stationId}&inspection_task_id=${task1Id}`);
  const activeRec = ctxRec.body.active_recordings.find((r: any) => r.command_id === vidCmdId);
  assert(activeRec && activeRec.session_id === sessionAndId);

  const stopVid = await inspectorA.client.fetch(
    `/staff/capture/console/videos/${vidCmdId}/stop`,
    { session_id: activeRec.session_id, actual_duration_ms: 14_200 },
    "POST",
    200,
  );
  assert.equal(stopVid.body.command.command_status, "captured");
});

test("Browser video stop awaits the phone and the worker measures the actual MP4", async () => {
  const body = { command_key:`BROWSER-VIDEO-${randomUUID()}`,session_id:sessionAndId,action_mode:"video_start",
    evidence_purpose:"device_test",countdown_sec:0,max_duration_sec:30,browser_video:true };
  const reserved = await inspectorA.client.fetch("/staff/capture/console/shutter",
    {...body,command_key:`INVALID-VIDEO-${randomUUID()}`,checkpoint_code:"m10_1"},"POST",422);
  assert.equal(reserved.body.error.code,"COMMERCIAL_VIDEO_STATION_REQUIRED");
  const {body:{command}} = await inspectorA.client.fetch("/staff/capture/console/shutter",body,"POST",201);
  const target = `/staff/capture/sessions/${sessionAndId}/browser-photo`;
  const other = `/staff/capture/sessions/${sessionIosId}/browser-photo`;
  assert.notEqual((await inspectorA.client.fetch(target)).body.command_id,command.id);
  assert.equal((await inspectorA.client.fetch(target+"?kind=video")).body.command_id,command.id);
  await inspectorA.client.fetch(other,{command_id:command.id,kind:"video"},"POST",409);
  await inspectorA.client.fetch(target,{command_id:command.id,kind:"video"},"POST",200);
  await inspectorA.client.fetch(target,{command_id:command.id,kind:"video"},"POST",409);

  const events = `/staff/capture/commands/${command.id}/events`;
  await inspectorA.client.fetch(events,{session_id:sessionAndId,event_type:"recording_started"},"POST",201);
  const stop = await inspectorA.client.fetch(`/staff/capture/console/videos/${command.id}/stop`,
    {session_id:sessionAndId,actual_duration_ms:1});
  assert.equal(stop.body.stop_requested,true);
  assert.equal(stop.body.command.command_status,"acknowledged");
  const status = await inspectorA.client.fetch(target+"?recording="+command.id);
  assert.equal(status.body.stop_requested,true);
  await inspectorA.client.fetch(events,{session_id:sessionAndId,event_type:"recording_stopped"},"POST",201);

  const video = execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c=blue:s=320x240:r=8",
    "-t","1.5","-c:v","mpeg4","-movflags","frag_keyframe+empty_moov","-f","mp4","pipe:1"]);
  const digest = createHash("sha256").update(video).digest("hex");
  const {body:auth} = await inspectorA.client.fetch("/evidence/uploads/authorize",{
    capture_key:command.id,command_id:command.id,source_type:"device_test",evidence_purpose:"device_test",
    media_kind:"video",declared_mime:"video/mp4",size_bytes:video.length,expected_sha256:digest,
    actual_captured_at:new Date().toISOString(),actual_duration_ms:1,time_source:"device_wall_clock",
  },"POST",201);
  const put = await fetch(auth.storage.upload.url,{method:"PUT",headers:auth.storage.upload.headers,body:new Uint8Array(video)});
  assert.equal(put.status,200);
  await inspectorA.client.fetch(`/evidence/${auth.evidence.id}/complete`,{},"POST",200);
  while (await workOnce()) {}
  const {rows:[probe]} = await pool.query(`select j.result_meta,m.actual_duration_ms,m.processing_state
    from media_evidence_records m join media_processing_jobs j on j.evidence_id=m.id where m.id=$1`,[auth.evidence.id]);
  assert.equal(probe.processing_state,"ready");
  assert.equal(probe.actual_duration_ms,1);
  assert.equal(probe.result_meta.measured_video_duration_ms,1500);
  assert.equal(probe.result_meta.width,320);
  assert.equal(probe.result_meta.height,240);

  const { measureVideoOriginal } = await import("../packages/core/video-original-probe");
  const spec = {max_duration_sec:30,min_width:1280,min_height:720,max_size_bytes:1_000_000,max_clips:1,mime:"video/mp4" as const};
  await assert.rejects(measureVideoOriginal(new Blob([new Uint8Array(video)]).stream(),digest,spec),{code:"VIDEO_RESOLUTION_TOO_LOW"});
  const longClip = execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c=blue:s=320x240:r=8",
    "-t","6","-c:v","mpeg4","-movflags","frag_keyframe+empty_moov","-f","mp4","pipe:1"]);
  await assert.rejects(measureVideoOriginal(new Blob([new Uint8Array(longClip)]).stream(),
    createHash("sha256").update(longClip).digest("hex"),{...spec,max_duration_sec:5,min_width:320,min_height:240}),
  {code:"VIDEO_DURATION_EXCEEDED"});
});

test("T51-3 (CAP05 Camera Capability Degradation & Anti-Digital-Zoom Forgery): rejects unsupported torch and optical zoom claims honestly", async () => {
  // Supported tap_focus on iPhone Role A -> 200 and delivers camera_control_events onto session event stream
  const focusRes = await inspectorA.client.fetch(
    `/staff/capture/console/sessions/${sessionIosId}/camera-controls`,
    { control_type: "tap_focus", focus_x: 0.5, focus_y: 0.5 },
    "POST",
    200,
  );
  assert(focusRes.body.event_id);
  const sessEv = await inspectorA.client.fetch(`/staff/capture/sessions/${sessionIosId}/events?after_seq=0&after_control_seq=0`);
  assert(sessEv.body.camera_control_events.some((e: any) => e.id === focusRes.body.event_id && e.control_type === "tap_focus"));
  assert(sessEv.body.max_seq > sessEv.body.max_control_seq, "Command events should have pushed max_seq above independent control seq");

  // Incremental poll using prev.max_seq & prev.max_control_seq must NOT drop newly emitted autofocus_reset event
  const resetRes = await inspectorA.client.fetch(
    `/staff/capture/console/sessions/${sessionIosId}/camera-controls`,
    { control_type: "autofocus_reset" },
    "POST",
    200,
  );
  const incEv = await inspectorA.client.fetch(
    `/staff/capture/sessions/${sessionIosId}/events?after_seq=${sessEv.body.max_seq}&after_control_seq=${sessEv.body.max_control_seq}`,
  );
  assert(incEv.body.camera_control_events.some((e: any) => e.id === resetRes.body.event_id && e.control_type === "autofocus_reset"));
  assert.equal(incEv.body.max_seq, sessEv.body.max_seq);
  assert(incEv.body.max_control_seq > sessEv.body.max_control_seq);

  // Unsupported torch on iPhone Role A -> 422 CAMERA_CAPABILITY_UNSUPPORTED
  const torchErr = await inspectorA.client.fetch(
    `/staff/capture/console/sessions/${sessionIosId}/camera-controls`,
    { control_type: "torch_toggle", torch_enabled: true },
    "POST",
    422,
  );
  assert.equal(torchErr.body.error.code, "CAMERA_CAPABILITY_UNSUPPORTED");

  // Supported torch on Android Role B -> 200
  await inspectorA.client.fetch(
    `/staff/capture/console/sessions/${sessionAndId}/camera-controls`,
    { control_type: "torch_toggle", torch_enabled: true },
    "POST",
    200,
  );

  // Claiming digital zoom as optical zoom on device with supports_optical_zoom=false -> 422
  const zoomErr = await inspectorA.client.fetch(
    `/staff/capture/console/sessions/${sessionAndId}/camera-controls`,
    { control_type: "zoom_ratio", zoom_factor: 3.0, optical_zoom_claimed: true },
    "POST",
    422,
  );
  assert.equal(zoomErr.body.error.code, "CAMERA_CAPABILITY_UNSUPPORTED");

  // Admin camera preset API (CAP11) persists all 7 Wave 51 preset fields
  const adminPresetCode = `preset_w51_api_${randomUUID().slice(0, 6)}`;
  const savedPreset = await superAdmin.client.fetch(
    "/staff/admin/measurement-templates/presets",
    {
      code: adminPresetCode,
      name_zh: "Wave 51 微距连拍预置",
      name_en: "Wave 51 Macro Burst Preset",
      view_key: "detail",
      recommended_camera_role: "B_detail_macro",
      capture_kind: "burst",
      default_countdown_sec: 3,
      max_burst_count: 6,
      burst_interval_ms: 500,
      max_video_duration_sec: 90,
      orientation_hint: "portrait",
    },
    "POST",
    200,
  );
  assert.equal(savedPreset.body.recommended_camera_role, "B_detail_macro");
  assert.equal(savedPreset.body.capture_kind, "burst");
  assert.equal(savedPreset.body.default_countdown_sec, 3);
  assert.equal(savedPreset.body.max_burst_count, 6);
  assert.equal(savedPreset.body.burst_interval_ms, 500);
  assert.equal(savedPreset.body.max_video_duration_sec, 90);
  assert.equal(savedPreset.body.orientation_hint, "portrait");
});

test("T51-4 (CAP06 Authorized Phone Gallery Import): never fakes permission or pc_remote_mobile source; enforces max_files and monotonic states", async () => {
  const gal1 = await inspectorA.client.fetch(
    "/staff/capture/console/gallery-imports",
    {
      request_key: `GAL51-DECL-${randomUUID().slice(0, 6)}`,
      session_id: sessionAndId,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
      max_files: 3,
    },
    "POST",
    201,
  );
  assert.equal(gal1.body.command.source_type, "gallery_file_import");

  // Phone staff declines OS picker permission -> cancels command cleanly, cannot transition further (409)
  const decl = await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal1.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "declined_permission", note: "User cancelled Android photo picker" },
    "POST",
    200,
  );
  assert.equal(decl.body.request_status, "declined_permission");
  const cmdRow = (await pool.query<{ command_status: string }>(`SELECT command_status FROM capture_commands WHERE id = $1`, [gal1.body.command.id])).rows[0];
  assert.equal(cmdRow.command_status, "cancelled");

  const afterDecl = await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal1.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "uploaded" },
    "POST",
    409,
  );
  assert.equal(afterDecl.body.error.code, "GALLERY_IMPORT_INVALID_STATE");

  // Happy path + P2-5 edge cases: reject max_files overflow on picker_opened (422), persist 1 when count omitted on selected, block uploaded before queue/media registration (409)
  const gal2 = await inspectorA.client.fetch(
    "/staff/capture/console/gallery-imports",
    {
      request_key: `GAL51-OK-${randomUUID().slice(0, 6)}`,
      session_id: sessionAndId,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
      max_files: 2,
    },
    "POST",
    201,
  );
  await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal2.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "picker_opened", selected_files_count: 5 },
    "POST",
    422,
  );
  await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal2.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "picker_opened" },
    "POST",
    200,
  );
  const selOmitted = await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal2.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "selected" },
    "POST",
    200,
  );
  assert.equal(selOmitted.body.selected_files_count, 1);

  await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal2.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "uploaded" },
    "POST",
    409,
  );

  // Register real local queue item for the gallery command -> uploaded transition succeeds & logs file_generated event
  await inspectorA.client.fetch(
    "/staff/capture/local-queue",
    {
      capture_key: `GAL51-Q-${randomUUID().slice(0, 6)}`,
      command_id: gal2.body.command.id,
      session_id: sessionAndId,
      local_storage_backend: "opfs",
      capture_source_kind: "authorized_gallery_import",
      file_kind: "photo",
      mime_type: "image/jpeg",
      file_size_bytes: 4096,
      expected_sha256: sha256("gallery-picked-photo"),
    },
    "POST",
    201,
  );
  const doneGal = await inspectorA.client.fetch(
    `/staff/capture/console/gallery-imports/${gal2.body.import_request.id}/respond`,
    { session_id: sessionAndId, next_status: "uploaded" },
    "POST",
    200,
  );
  assert.equal(doneGal.body.request_status, "uploaded");
});

test("T51-5 (CAP07 Frozen Context Isolation & Lease/Warehouse Security): late ITM-1 upload never crosses to ITM-2 & cross-operator/warehouse blocked", async () => {
  // Capture command issued for ITM-1 (task1Id / item1Id) before inspector switches context to ITM-2 (task2Id / item2Id)
  const cmdItm1 = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-FRZ-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 5,
      evidence_purpose: "inspection_measurement",
      inspection_task_id: task1Id,
      warehouse_item_id: item1Id,
      checkpoint_code: "half_chest_width",
    },
    "POST",
    201,
  );

  // Switch PC console context to ITM-2 (task2Id) and trigger a new ITM-2 shot
  const cmdItm2 = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-NEW-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 0,
      evidence_purpose: "inspection_measurement",
      inspection_task_id: task2Id,
      warehouse_item_id: item2Id,
      checkpoint_code: "garment_length",
    },
    "POST",
    201,
  );
  assert.equal(cmdItm1.body.command.warehouse_item_id, item1Id);
  assert.equal(cmdItm1.body.command.inspection_task_id, task1Id);
  assert.equal(cmdItm2.body.command.warehouse_item_id, item2Id);
  assert.equal(cmdItm2.body.command.inspection_task_id, task2Id);

  // NOW simulate late upload of ITM-1 photo AFTER context has already switched to ITM-2 -> must stay frozen to ITM-1!
  const jpgBytes = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 120, b: 220 } },
  })
    .jpeg()
    .toBuffer();
  const jpgSha = createHash("sha256").update(jpgBytes).digest("hex");
  const authLate = await inspectorA.client.fetch(
    "/evidence/uploads/authorize",
    {
      capture_key: `PC-LATE-${randomUUID().slice(0, 6)}`,
      command_id: cmdItm1.body.command.id,
      source_type: "pc_remote_mobile",
      evidence_purpose: "inspection_measurement",
      media_kind: "photo",
      declared_mime: "image/jpeg",
      size_bytes: jpgBytes.length,
      expected_sha256: jpgSha,
      actual_captured_at: new Date().toISOString(),
      time_source: "device_monotonic_calibrated",
      device_clock_offset_ms: 50,
    },
    "POST",
    201,
  );
  const putRes = await fetch(authLate.body.storage.upload.url, {
    method: "PUT",
    headers: { "content-type": "image/jpeg" },
    body: new Uint8Array(jpgBytes),
  });
  assert.equal(putRes.status, 200);
  await inspectorA.client.fetch(`/evidence/${authLate.body.evidence.id}/complete`, {}, "POST", 200);
  while (await workOnce()) {}

  const evRow = (
    await pool.query<{ inspection_task_id: string; warehouse_item_id: string; processing_state: string; original_ready: boolean }>(
      `SELECT c.inspection_task_id, c.warehouse_item_id, m.processing_state, m.original_ready
       FROM media_evidence_records m
       JOIN capture_commands c ON c.id = m.command_id
       WHERE m.id = $1`,
      [authLate.body.evidence.id],
    )
  ).rows[0];
  assert.equal(evRow.inspection_task_id, task1Id);
  assert.equal(evRow.warehouse_item_id, item1Id);
  assert.notEqual(evRow.inspection_task_id, task2Id);
  assert.equal(evRow.original_ready, true);
  assert.equal(evRow.processing_state, "ready");
  const links = (
    await pool.query<{ entity_type: string; entity_id: string }>(
      `SELECT entity_type, entity_id FROM media_evidence_links WHERE evidence_id = $1`,
      [authLate.body.evidence.id],
    )
  ).rows;
  assert(links.some((l) => l.entity_type === "inspection_task" && l.entity_id === task1Id));
  assert(links.some((l) => l.entity_type === "warehouse_item" && l.entity_id === item1Id));
  assert(!links.some((l) => l.entity_id === task2Id || l.entity_id === item2Id));

  // Workbench linking via /staff/evidence/:id/links succeeds for ready evidence on task1
  await inspectorA.client.fetch(
    `/staff/evidence/${authLate.body.evidence.id}/links`,
    { entity_type: "inspection_task", entity_id: task1Id, link_role: "qa_selected", reason: "workbench_checkpoint:half_chest_width" },
    "POST",
    201,
  );

  // Task/item mismatch rejected (item2Id on task1Id -> 422 WAREHOUSE_LOCATION_MISMATCH)
  const itemMismatch = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-MIS-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 0,
      evidence_purpose: "inspection_measurement",
      inspection_task_id: task1Id,
      warehouse_item_id: item2Id,
    },
    "POST",
    422,
  );
  assert.equal(itemMismatch.body.error.code, "WAREHOUSE_LOCATION_MISMATCH");

  // Cross-warehouse task/item binding blocked even when inspection_tasks.warehouse_id is NULL
  const crossWhShutter = await superAdmin.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-XWH-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 0,
      evidence_purpose: "inspection_shot",
      inspection_task_id: otherTaskId,
      warehouse_item_id: otherItemId,
    },
    "POST",
    409,
  );
  assert.equal(crossWhShutter.body.error.code, "DEVICE_LEASE_CONFLICT");

  await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-XWH2-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 0,
      evidence_purpose: "inspection_shot",
      inspection_task_id: otherTaskId,
    },
    "POST",
    403,
  );
  await inspectorA.client.fetch(
    "/staff/capture/console/gallery-imports",
    {
      request_key: `GAL-XWH-${randomUUID().slice(0, 6)}`,
      session_id: sessionAndId,
      evidence_purpose: "inspection_shot",
      warehouse_item_id: otherItemId,
    },
    "POST",
    403,
  );

  // Second inspector in same warehouse cannot steal active lease via console shutter (409 DEVICE_LEASE_CONFLICT)
  await inspectorB.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-HIJ-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "still",
      countdown_sec: 0,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task1Id,
    },
    "POST",
    409,
  );

  // Cross-warehouse inspector denied context & task-only context access (403 WAREHOUSE_SCOPE_DENIED)
  await inspectorOtherWh.client.fetch(`/staff/capture/console/context?workstation_id=${stationId}`, undefined, "GET", 403);
  await inspectorOtherWh.client.fetch(`/staff/capture/console/context?inspection_task_id=${task1Id}`, undefined, "GET", 403);

  // super_admin querying context for otherTaskId WITHOUT workstation_id must NOT see whId sessions
  const otherTaskCtx = await superAdmin.client.fetch(`/staff/capture/console/context?inspection_task_id=${otherTaskId}`);
  assert.equal(otherTaskCtx.body.sessions.length, 0);

  // P1-2: Running burst on Role A is safely auto-stopped on supervisor takeover reconnect without locking future bursts
  const staleBurst = await inspectorA.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-STALEB-${randomUUID().slice(0, 6)}`,
      session_id: sessionIosId,
      action_mode: "burst",
      countdown_sec: 0,
      burst_count: 5,
      burst_interval_ms: 800,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task2Id,
    },
    "POST",
    201,
  );
  const takeoverRes = await superAdmin.client.fetch(
    "/staff/capture/sessions/reconnect",
    {
      pairing_id: pairingIosId,
      supervisor_takeover: true,
      takeover_reason: "shift_handover_stop_burst",
    },
    "POST",
    200,
  );
  const batchAfterTakeover = (
    await pool.query<{ batch_status: string }>(`SELECT batch_status FROM capture_burst_batches WHERE id = $1`, [staleBurst.body.burst_batch.id])
  ).rows[0];
  assert.equal(batchAfterTakeover.batch_status, "stopped");
  // New operator can start & stop a fresh burst cleanly (no permanent one_running_burst_per_device deadlock!)
  const freshBurst = await superAdmin.client.fetch(
    "/staff/capture/console/shutter",
    {
      command_key: `PC-FRESHB-${randomUUID().slice(0, 6)}`,
      session_id: takeoverRes.body.session.id,
      action_mode: "burst",
      countdown_sec: 0,
      burst_count: 2,
      burst_interval_ms: 500,
      evidence_purpose: "inspection_shot",
      inspection_task_id: task2Id,
    },
    "POST",
    201,
  );
  await superAdmin.client.fetch(`/staff/capture/console/bursts/${freshBurst.body.burst_batch.id}/stop`, {}, "POST", 200);
});

test("T51-6 (RBAC, i18n & adminTabs Parity): customer blocked, all 5 Wave 51 error codes localized & adminTabs untouched", async () => {
  await custA.client.fetch("/staff/capture/console/preferences", undefined, "GET", 403);
  await custA.client.fetch(`/staff/capture/console/context?workstation_id=${stationId}`, undefined, "GET", 403);

  for (const code of [
    "CAPTURE_COUNTDOWN_INVALID",
    "CAPTURE_BURST_ALREADY_RUNNING",
    "CAPTURE_VIDEO_ALREADY_RECORDING",
    "CAMERA_CAPABILITY_UNSUPPORTED",
    "GALLERY_IMPORT_INVALID_STATE",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_51", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_51", "zh-CN"), `Missing zh-CN for ${code}`);
  }

  assert.equal(staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/operations"), false);
  assert.equal(staffTabs("admin", ["warehouse_admin"]).some(([p]) => p === "/admin/media"), true);
});
