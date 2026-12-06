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
const { transformOriginalNormToRendered, transformRenderedNormToOriginal } = await import("../packages/core/photo-editor");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

const ACCESS_KEY = "QCWW52TESTKEY";
const SECRET_KEY = "qcw-w52-photo-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w52-evidence";

let failAnnotatedPutOnce = false;

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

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
    const srcKey = decodeURIComponent(String(req.headers["x-amz-copy-source"])).replace(/^\/+/, "");
    const src = s3Map.get(srcKey);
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
    if (fullKey.includes("annotated_v") && failAnnotatedPutOnce) {
      failAnnotatedPutOnce = false;
      res.writeHead(500);
      res.end("Transient S3 annotated upload error");
      return;
    }
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    s3Map.set(fullKey, { body: payload, contentType: String(req.headers["content-type"] ?? "application/octet-stream"), etag, versionId });
    res.writeHead(200, { etag, "x-amz-version-id": versionId });
    res.end();
    return;
  }
  if (req.method === "DELETE") {
    s3Map.delete(fullKey);
    res.writeHead(204);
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
      [userId, `EMP52-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let inspectorOtherWh: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let stationId: string;
let devId: string;
let orderId: string;
let item1Id: string;
let item2Id: string;
let task1Id: string;
let task2Id: string;

let ev1Id: string;
let ev1OrigSha: string;
let ev2Id: string;
let ev3Id: string;
let evItem2Id: string;
let evCustBId: string;

let editV1Id: string;
let editV2Id: string;
let editV3Id: string;
let defectD01Id: string;
let defectD02Id: string;

async function uploadBusinessPhoto(
  client: Client,
  params: {
    captureKey: string;
    orderId: string;
    itemId: string;
    taskId: string;
    width: number;
    height: number;
    color: { r: number; g: number; b: number };
    purpose?: string;
  },
) {
  const bytes = await sharp({
    create: { width: params.width, height: params.height, channels: 3, background: params.color },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
  const expectedSha = sha256(bytes);

  const cmdRes = await client.fetch(
    "/staff/capture/commands",
    {
      command_key: `CMD-${params.captureKey}`,
      source_type: "pc_remote_mobile",
      capture_mode: "photo",
      evidence_purpose: params.purpose ?? "inspection_defect",
      order_id: params.orderId,
      warehouse_item_id: params.itemId,
      inspection_task_id: params.taskId,
      warehouse_id: whId,
      workstation_id: stationId,
      device_id: devId,
    },
    "POST",
    201,
  );
  const auth = await client.fetch(
    "/evidence/uploads/authorize",
    {
      capture_key: params.captureKey,
      command_id: cmdRes.body.command.id,
      source_type: "pc_remote_mobile",
      evidence_purpose: params.purpose ?? "inspection_defect",
      media_kind: "photo",
      declared_mime: "image/jpeg",
      size_bytes: bytes.length,
      expected_sha256: expectedSha,
      actual_captured_at: new Date().toISOString(),
      time_source: "device_monotonic_calibrated",
      device_clock_offset_ms: 40,
    },
    "POST",
    201,
  );
  const putRes = await fetch(auth.body.storage.upload.url, {
    method: "PUT",
    headers: { "content-type": "image/jpeg" },
    body: new Uint8Array(bytes),
  });
  assert.equal(putRes.status, 200);
  await client.fetch(`/evidence/${auth.body.evidence.id}/complete`, {}, "POST", 200);
  while (await workOnce()) {}
  return { evidenceId: auth.body.evidence.id as string, origSha: expectedSha };
}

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
      providerKey: "w52-test-s3",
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
  const locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $3, '深圳52照片编辑仓', 'Shenzhen W52 Photo Lab', 'active', true, true, true, true),
            ($2, $4, '杭州52隔离仓', 'Hangzhou W52 Isolated Lab', 'active', true, true, true, true)`,
    [whId, whOtherId, `WH52A-${whId.slice(0, 4)}`, `WH52B-${whOtherId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id) VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC52-${locId.slice(0, 4)}`, whId],
  );
  stationId = randomUUID();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, required_device_roles, status)
     VALUES ($1, $2, 'ST52-ED', 'B_inspection_shoot', 'PC质检编辑工位', 'PC Photo Editor Station', ARRAY['camera'], 'active')`,
    [stationId, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-215");
  await superAdmin.client.fetch("/staff/admin/knowledge/seed-init", {}, "POST", 200);
  inspectorA = await createStaff(["inspector"], "inspa-215", [whId]);
  reviewerA = await createStaff(["reviewer"], "rev-215", [whId]);
  inspectorOtherWh = await createStaff(["inspector"], "inspo-215", [whOtherId]);
  custA = await createCustomer("custA-215");
  custB = await createCustomer("custB-215");

  devId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_devices (
       id, device_code, warehouse_id, workstation_id, device_role, ownership_type, hardware_fingerprint_hash,
       approval_status, online_status, registered_by, approved_by, approved_at
     ) VALUES ($1, $2, $3, $4, 'camera', 'warehouse_owned', $5, 'approved', 'online', $6, $7, now())`,
    [devId, `CAM52-${devId.slice(0, 4)}`, whId, stationId, sha256("hw-cam-52"), inspectorA.userId, superAdmin.userId],
  );

  orderId = randomUUID();
  const lineId = randomUUID();
  const exp1Id = randomUUID();
  const exp2Id = randomUUID();
  item1Id = randomUUID();
  item2Id = randomUUID();
  const link1Id = randomUUID();
  const link2Id = randomUUID();
  const pkgId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, customer_notes, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'queued', 1, 5000, 'USD', now(), 'Wave 52 Editor Test', '{"label":"W52"}'::jsonb)`,
    [orderId, custA.orgId, custA.userId, `QW52${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`],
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
    [pkgId, `P52-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, label_readback_required, label_readback_verified_at)
     VALUES
       ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now()),
       ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now())`,
    [item1Id, `ITM52-1-${item1Id.slice(0, 4)}`, custA.orgId, pkgId, locId, item2Id, `ITM52-2-${item2Id.slice(0, 4)}`, randomUUID()],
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
       ($7, $2, $8, $4, $5, $6, 'IN_PROGRESS', 1, ARRAY['base_inspection']::text[])`,
    [task1Id, lineId, link1Id, tplRow.template_version_id, whId, stationId, task2Id, link2Id],
  );

  // Separate tenant order (custB) for cross-tenant protection verification
  const ordBId = randomUUID();
  const lineBId = randomUUID();
  const expBId = randomUUID();
  const itemBId = randomUUID();
  const linkBId = randomUUID();
  const pkgBId = randomUUID();
  const taskBId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, customer_notes, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'queued', 1, 5000, 'USD', now(), 'Wave 52 Org B', '{"label":"W52B"}'::jsonb)`,
    [ordBId, custB.orgId, custB.userId, `QW52B${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineBId, custB.orgId, ordBId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(`INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope) VALUES ($1, $2, 1, '{"name":"ORGB"}'::jsonb, true)`, [expBId, lineBId]);
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgBId, `P52B-${pkgBId.slice(0, 5).toUpperCase()}`, custB.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, label_readback_required, label_readback_verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', true, now())`,
    [itemBId, `ITM52-B-${itemBId.slice(0, 4)}`, custB.orgId, pkgBId, locId, randomUUID()],
  );
  await pool.query(`INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at) VALUES ($1, $2, $3, $4, $5, now())`, [linkBId, custB.orgId, lineBId, expBId, itemBId]);
  await pool.query(`INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, workstation_id, state, revision, compiled_modules) VALUES ($1, $2, $3, $4, $5, $6, 'IN_PROGRESS', 1, ARRAY['base_inspection']::text[])`, [taskBId, lineBId, linkBId, tplRow.template_version_id, whId, stationId]);

  const u1 = await uploadBusinessPhoto(inspectorA.client, { captureKey: `W52-EV1-${randomUUID().slice(0, 6)}`, orderId, itemId: item1Id, taskId: task1Id, width: 400, height: 300, color: { r: 210, g: 80, b: 80 } });
  ev1Id = u1.evidenceId;
  ev1OrigSha = u1.origSha;

  const u2 = await uploadBusinessPhoto(inspectorA.client, { captureKey: `W52-EV2-${randomUUID().slice(0, 6)}`, orderId, itemId: item1Id, taskId: task1Id, width: 400, height: 300, color: { r: 80, g: 160, b: 80 }, purpose: "inspection_shot" });
  ev2Id = u2.evidenceId;

  const u3 = await uploadBusinessPhoto(inspectorA.client, { captureKey: `W52-EV3-${randomUUID().slice(0, 6)}`, orderId, itemId: item1Id, taskId: task1Id, width: 400, height: 300, color: { r: 80, g: 80, b: 210 }, purpose: "inspection_measurement" });
  ev3Id = u3.evidenceId;

  const uItem2 = await uploadBusinessPhoto(inspectorA.client, { captureKey: `W52-I2-${randomUUID().slice(0, 6)}`, orderId, itemId: item2Id, taskId: task2Id, width: 320, height: 240, color: { r: 120, g: 120, b: 120 } });
  evItem2Id = uItem2.evidenceId;

  const uOrgB = await uploadBusinessPhoto(inspectorA.client, { captureKey: `W52-OB-${randomUUID().slice(0, 6)}`, orderId: ordBId, itemId: itemBId, taskId: taskBId, width: 320, height: 240, color: { r: 200, g: 200, b: 60 } });
  evCustBId = uOrgB.evidenceId;
});

after(async () => {
  registerTestAllowedStorageEndpointOrigin(null);
  registerRuntimeObjectStorageProvider(null);
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T52-1 (Coordinate Mapping Math & Anti-Retouch Guard): invertible rotation+crop math & rejects beauty/color alteration filters", async () => {
  for (const deg of [0, 90, 180, 270] as const) {
    const tf = { rotation_deg: deg, crop_norm: { x: 0.15, y: 0.2, w: 0.6, h: 0.5 } };
    const orig = { x: 0.42, y: 0.61 };
    const rendered = transformOriginalNormToRendered(orig, tf);
    const roundTrip = transformRenderedNormToOriginal(rendered, tf);
    assert(Math.abs(roundTrip.x - orig.x) < 1e-9, `Rotation ${deg} X round-trip drift`);
    assert(Math.abs(roundTrip.y - orig.y) < 1e-9, `Rotation ${deg} Y round-trip drift`);
  }

  const badRetouch = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      rotation_deg: 0,
      filters: ["remove_stain"],
      client_draft_seq: 1,
    },
    "POST",
    422,
  );
  assert.equal(badRetouch.body.error.code, "PHOTO_RETOUCH_FORBIDDEN");

  const badColor = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      rotation_deg: 0,
      color_adjustments: { saturation: 1.4 },
      client_draft_seq: 1,
    },
    "POST",
    422,
  );
  assert.equal(badColor.body.error.code, "PHOTO_RETOUCH_FORBIDDEN");

  const badCrop = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      rotation_deg: 0,
      crop_norm: { x: 0.7, y: 0.2, w: 0.5, h: 0.4 },
      client_draft_seq: 1,
    },
    "POST",
    422,
  );
  assert.equal(badCrop.body.error.code, "PHOTO_EDIT_INVALID_COORDS");
});

test("T52-2 (IMG-01 Non-Destructive Edit Versions, Immutable Original SHA-256 & Privacy Redaction): per-photo isolation & original bytes untouched", async () => {
  // Save v1 edit on ev1 (rotate 90 + crop + rect + arrow + privacy_mask)
  const draft1 = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      inspection_task_id: task1Id,
      rotation_deg: 90,
      crop_norm: { x: 0.1, y: 0.1, w: 0.8, h: 0.75 },
      privacy_masks: [{ id: "pm-1", x: 0.05, y: 0.05, w: 0.2, h: 0.15, reason: "shipping_waybill_pii" }],
      annotations: [
        { id: "a-1", kind: "rect", color: "#dc2626", stroke_width: 3, x: 0.25, y: 0.25, w: 0.3, h: 0.2, defect_no: "D01", label: "Open seam", non_color_symbol: "▲" },
        { id: "a-2", kind: "arrow", color: "#2563eb", stroke_width: 3, x: 0.2, y: 0.2, x2: 0.35, y2: 0.35, non_color_symbol: "▲" },
      ],
      client_draft_seq: 2,
    },
    "POST",
    200,
  );
  editV1Id = draft1.body.edit_version.id;
  assert.equal(draft1.body.edit_version.edit_version, 1);

  const render1 = await inspectorA.client.fetch(`/staff/evidence/edits/${editV1Id}/render`, {}, "POST", 200);
  assert.equal(render1.body.original_sha256_preserved, ev1OrigSha);
  assert.equal(render1.body.variant_version, 1);
  assert.notEqual(render1.body.edit_version.rendered_sha256, ev1OrigSha);

  // Original record SHA-256 untouched AND ev2 untouched (per-photo independent editing!)
  const ev1Ctx = await inspectorA.client.fetch(`/staff/evidence/${ev1Id}/editor`);
  assert.equal(ev1Ctx.body.evidence.original_sha256, ev1OrigSha);
  const ev2Ctx = await inspectorA.client.fetch(`/staff/evidence/${ev2Id}/editor`);
  assert.equal(ev2Ctx.body.edit_versions.length, 0);
});

test("T52-3 (IMG-02 D01/D02 Defect Entities, Multi-Evidence Roles & Cross-Item Rejection): 3 photos on 1 defect counts 1 defect", async () => {
  // Create D01 without explicit severity -> must default to 'ungraded' (§67.4)
  const d1 = await inspectorA.client.fetch(
    `/staff/inspection-tasks/${task1Id}/defects`,
    {
      defect_type_code: "open_seam",
      part_code: "side_seam",
      quantity: 1,
      note_zh: "左侧缝处约 2cm 开线",
      evidence_id: ev1Id,
      evidence_role: "closeup_annotated",
    },
    "POST",
    201,
  );
  defectD01Id = d1.body.id;
  assert.equal(d1.body.defect_no, "D01");
  assert.equal(d1.body.severity, "ungraded");
  assert.equal(d1.body.translation_status, "draft");

  // Link overall_position (ev2) + ruler_scale (ev3) to D01 -> still 1 defect!
  await inspectorA.client.fetch(`/staff/defects/${defectD01Id}/evidence`, { evidence_id: ev2Id, evidence_role: "overall_position" }, "POST", 201);
  await inspectorA.client.fetch(`/staff/defects/${defectD01Id}/evidence`, { evidence_id: ev3Id, evidence_role: "ruler_scale" }, "POST", 201);

  // Second distinct defect D02 also referencing ev1Id (multi-defect per photo!)
  const d2 = await inspectorA.client.fetch(
    `/staff/inspection-tasks/${task1Id}/defects`,
    {
      defect_type_code: "stain_soiling",
      part_code: "fabric_surface",
      quantity: 1,
      severity: "major",
      evidence_id: ev1Id,
      evidence_role: "overall_position",
    },
    "POST",
    201,
  );
  defectD02Id = d2.body.id;
  assert.equal(d2.body.defect_no, "D02");

  const listRes = await inspectorA.client.fetch(`/staff/inspection-tasks/${task1Id}/defects`);
  assert.equal(listRes.body.defect_count, 2);
  assert.equal(listRes.body.defective_item_count, 1);
  const d01Row = listRes.body.defects.find((x: any) => x.defect_no === "D01");
  assert.equal(d01Row.evidence_links.length, 3);

  // Cross-item reuse rejected (422 EVIDENCE_ITEM_MISMATCH) & cross-tenant rejected (403)
  const itemMis = await inspectorA.client.fetch(
    `/staff/defects/${defectD01Id}/evidence`,
    { evidence_id: evItem2Id, evidence_role: "closeup_annotated" },
    "POST",
    422,
  );
  assert.equal(itemMis.body.error.code, "EVIDENCE_ITEM_MISMATCH");

  await inspectorA.client.fetch(
    `/staff/defects/${defectD01Id}/evidence`,
    { evidence_id: evCustBId, evidence_role: "closeup_annotated" },
    "POST",
    403,
  );

  // Translation QA confirmation requires reviewer permission & retains garment part in regenerated description (P2-2)
  await inspectorA.client.fetch(`/staff/defects/${defectD01Id}`, { translation_status: "qa_confirmed", note_en: "Approx. 2cm open seam at left side seam." }, "PATCH", 403);
  const confTrans = await reviewerA.client.fetch(`/staff/defects/${defectD01Id}`, { translation_status: "qa_confirmed", note_en: "Approx. 2cm open seam at left side seam." }, "PATCH", 200);
  assert.equal(confTrans.body.translation_status, "qa_confirmed");
  assert(String(confTrans.body.description_en).includes("observed at side seam"), "Regenerated description_en must retain garment part");
  assert(String(confTrans.body.description_zh).includes("于侧缝观察到"), "Regenerated description_zh must retain garment part");

  // Cross-item defect inside photo edit annotations rejected (P2-3: 422 EVIDENCE_ITEM_MISMATCH)
  const badEditDefect = await inspectorA.client.fetch(
    `/staff/evidence/${evItem2Id}/edits`,
    {
      inspection_task_id: task2Id,
      rotation_deg: 0,
      annotations: [
        { id: "a-cross-1", kind: "defect_badge", color: "#dc2626", stroke_width: 3, x: 0.3, y: 0.3, defect_id: defectD01Id, defect_no: "D01", non_color_symbol: "▲" },
      ],
      client_draft_seq: 1,
    },
    "POST",
    422,
  );
  assert.equal(badEditDefect.body.error.code, "EVIDENCE_ITEM_MISMATCH");
});

test("T52-4 (Render Failure Retry & Monotonic Offline Draft Sync): transient S3 failure preserves original & recovers on retry", async () => {
  // Create v2 draft bound to D01 & D02
  const draft2 = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      inspection_task_id: task1Id,
      rotation_deg: 180,
      annotations: [
        { id: "a-v2-1", kind: "defect_badge", color: "#dc2626", stroke_width: 3, x: 0.4, y: 0.4, defect_id: defectD01Id, defect_no: "D01", label: "Seam", non_color_symbol: "▲" },
        { id: "a-v2-2", kind: "defect_badge", color: "#ea580c", stroke_width: 3, x: 0.7, y: 0.7, defect_id: defectD02Id, defect_no: "D02", label: "Stain", non_color_symbol: "■" },
      ],
      client_draft_seq: 10,
    },
    "POST",
    200,
  );
  editV2Id = draft2.body.edit_version.id;
  assert.equal(draft2.body.edit_version.edit_version, 2);

  // Out-of-order lower client_draft_seq ignored cleanly
  const stale = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    { edit_version_id: editV2Id, rotation_deg: 0, client_draft_seq: 4 },
    "POST",
    200,
  );
  assert.equal(stale.body.stale_ignored, true);

  // Inject transient S3 PUT failure -> 502 STORAGE_PUT_FAILED, status='failed' committed, original intact
  failAnnotatedPutOnce = true;
  const failRender = await inspectorA.client.fetch(`/staff/evidence/edits/${editV2Id}/render`, {}, "POST", 502);
  assert.equal(failRender.body.error.code, "STORAGE_PUT_FAILED");
  const failedRow = (await pool.query<{ status: string; render_error: string }>(`SELECT status, render_error FROM evidence_photo_edit_versions WHERE id = $1`, [editV2Id])).rows[0];
  assert.equal(failedRow.status, "failed");
  assert(failedRow.render_error);

  // Retry succeeds cleanly without re-shooting original
  const retryOk = await inspectorA.client.fetch(`/staff/evidence/edits/${editV2Id}/render`, {}, "POST", 200);
  assert.equal(retryOk.body.edit_version.status, "ready");
  assert.equal(retryOk.body.variant_version, 2);
});

test("T52-5 (CAP12 Independent QA Return, SoD Guard, Frozen Immutability & Cross-Warehouse Denial)", async () => {
  // Plain inspector cannot execute QA return (403 FORBIDDEN); dual-role superAdmin cannot QA-return own edit (403 PHOTO_EDIT_QA_SOD_VIOLATION)
  await inspectorA.client.fetch(`/staff/evidence/edits/${editV2Id}/qa-return`, { reason: "No QA permission" }, "POST", 403);
  const selfDraft = await superAdmin.client.fetch(
    `/staff/evidence/${ev2Id}/edits`,
    { inspection_task_id: task1Id, rotation_deg: 0, client_draft_seq: 1 },
    "POST",
    200,
  );
  await superAdmin.client.fetch(`/staff/evidence/edits/${selfDraft.body.edit_version.id}/render`, {}, "POST", 200);
  const sodRet = await superAdmin.client.fetch(
    `/staff/evidence/edits/${selfDraft.body.edit_version.id}/qa-return`,
    { reason: "Self return attempt" },
    "POST",
    403,
  );
  assert.equal(sodRet.body.error.code, "PHOTO_EDIT_QA_SOD_VIOLATION");

  // Independent reviewer returns v2 cleanly
  const qaRet = await reviewerA.client.fetch(`/staff/evidence/edits/${editV2Id}/qa-return`, { reason: "D02 badge overlaps scale ticks; adjust position." }, "POST", 200);
  assert.equal(qaRet.body.status, "qa_returned");

  // Inspector creates v3, renders, and reviewer freezes v3
  const draft3 = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    {
      inspection_task_id: task1Id,
      rotation_deg: 0,
      annotations: [
        { id: "a-v3-1", kind: "defect_badge", color: "#dc2626", stroke_width: 3, x: 0.35, y: 0.35, defect_id: defectD01Id, defect_no: "D01", label: "Fixed pos", non_color_symbol: "▲" },
      ],
      client_draft_seq: 11,
    },
    "POST",
    200,
  );
  editV3Id = draft3.body.edit_version.id;
  await inspectorA.client.fetch(`/staff/evidence/edits/${editV3Id}/render`, {}, "POST", 200);

  const frozen = await reviewerA.client.fetch(`/staff/evidence/edits/${editV3Id}/freeze`, {}, "POST", 200);
  assert.equal(frozen.body.status, "frozen");

  // Frozen version immutable both at HTTP API (409 PHOTO_EDIT_VERSION_FROZEN) and DB trigger (SQLSTATE 55000)
  const modFrozen = await inspectorA.client.fetch(
    `/staff/evidence/${ev1Id}/edits`,
    { edit_version_id: editV3Id, rotation_deg: 90, client_draft_seq: 12 },
    "POST",
    409,
  );
  assert.equal(modFrozen.body.error.code, "PHOTO_EDIT_VERSION_FROZEN");

  await assert.rejects(
    pool.query(`UPDATE evidence_photo_edit_versions SET rotation_deg = 270 WHERE id = $1`, [editV3Id]),
    (err: any) => err?.code === "55000",
  );

  // Cross-warehouse inspector denied
  await inspectorOtherWh.client.fetch(`/staff/evidence/${ev1Id}/editor`, undefined, "GET", 403);
  await inspectorOtherWh.client.fetch(`/staff/inspection-tasks/${task1Id}/defects`, undefined, "GET", 403);
});

test("T52-6 (RBAC, Bilingual Error Localization & adminTabs Parity)", async () => {
  await custA.client.fetch(`/staff/evidence/${ev1Id}/editor`, undefined, "GET", 403);
  await custA.client.fetch(`/staff/inspection-tasks/${task1Id}/defects`, undefined, "GET", 403);

  for (const code of [
    "PHOTO_RETOUCH_FORBIDDEN",
    "EVIDENCE_ITEM_MISMATCH",
    "PHOTO_EDIT_VERSION_FROZEN",
    "PHOTO_EDIT_NOT_RENDERABLE",
    "PHOTO_EDIT_INVALID_COORDS",
    "PHOTO_EDIT_QA_SOD_VIOLATION",
    "PHOTO_RENDER_FAILED",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_52", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_52", "zh-CN"), `Missing zh-CN for ${code}`);
  }

  assert.equal(staffTabs("admin", ["finance"]).some(([p]) => p === "/admin/operations"), false);
  assert.equal(staffTabs("admin", ["warehouse_admin"]).some(([p]) => p === "/admin/media"), true);
});
