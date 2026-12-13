import sharp from "sharp";
import { inspectPdf } from "./_helpers/pdf-inspection";
import { reportPhoto } from "./_helpers/report-photo";
import { inspectCandidate } from "./_helpers/review-rendered-candidate";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
const { workOnce } = await import("../packages/core/worker");
const { S3CompatibleStorageProvider, canonicalizeQuery } = await import("../packages/core/object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { executeReportRenderJobIsolated } = await import("../packages/core/report-renderer");
const { publishBusinessReportReleaseIsolated } = await import("../packages/core/report-qa-publish");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

const ACCESS_KEY = "QCWW55TESTKEY";
const SECRET_KEY = "qcw-w55-report-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w55-reports";
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();

function verifySigV4W55(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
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
  return false;
}

const s3Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  const payload = Buffer.concat(chunks);
  const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!verifySigV4W55(req, fullUrl, payload)) {
    res.writeHead(403);
    res.end("SignatureDoesNotMatch");
    return;
  }
  const key = decodeURIComponent(fullUrl.pathname.replace(/^\/+/, ""));
  if (req.method === "PUT") {
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    s3Store.set(key, {
      body: payload,
      contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
      etag,
      versionId,
    });
    res.writeHead(200, { etag, "x-amz-version-id": versionId });
    res.end();
    return;
  }
  if (req.method === "HEAD") {
    const obj = s3Store.get(key);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-length": String(obj.body.length),
      "content-type": obj.contentType,
      etag: obj.etag,
      "x-amz-version-id": obj.versionId,
    });
    res.end();
    return;
  }
  if (req.method === "GET") {
    const obj = s3Store.get(key);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), obj.body.length-1) : obj.body.length-1;
    const bytes = obj.body.subarray(start,end+1);
    res.writeHead(range ? 206 : 200, {
      ...(range ? {"content-range": `bytes ${start}-${end}/${obj.body.length}`} : {}),
      "content-length": String(bytes.length),
      "content-type": obj.contentType,
      etag: obj.etag,
      "x-amz-version-id": obj.versionId,
    });
    res.end(bytes);
    return;
  }
  if (req.method === "DELETE") {
    s3Store.delete(key);
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(405);
  res.end();
});

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

class Client {
  private jar = new Map<string, string>();
  async fetchRaw(
    reqPath: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
    range?:string,
  ) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(range ? {range} : {}),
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
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(
      res.status,
      expected,
      `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 500)})`,
    );
    return { status: res.status, headers: res.headers, buffer: buf };
  }

  async fetch(
    reqPath: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
    key = randomUUID(),
  ) {
    const raw = await this.fetchRaw(reqPath, body, method, expected, key);
    const text = raw.buffer.toString("utf8");
    const data = text ? JSON.parse(text) : {};
    return { status: raw.status, body: data };
  }

  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = ${withMfa ? "now()" : "NULL"} WHERE token_hash = $1`, [
        sha256(cookie),
      ]);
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
      [userId, `EMP55-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW55${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let reviewedPhotoId:string,reviewedOriginal:Buffer,reviewedPhotoKey:string,reviewedAnnotation:Buffer;
const selectedVideos: Array<{id:string; bytes:Buffer; key:string}> = [];
let excludedVideoId:string;
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let reviewerOtherWh: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let defectAuthorA: Awaited<ReturnType<typeof createStaff>>;
let photoEditorA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let locId: string;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

let piOrderId: string;
let piLineId: string;
let piTask1Id: string;
let piTask2Id: string;
let piOrdinaryItemId: string;
let piBenchmarkItemId: string;
let piResult1Id: string;
let piBlockId: string;
let piExceptionId: string;

let piBusinessReportId: string;
let piFactVersion1Id: string;
let piEnPdfVarId: string;
let piEnOnlineVarId: string;
let piZhPdfVarId: string;
let piZhOnlineVarId: string;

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
      providerKey: "w55-test-s3",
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

  tplRef = (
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
     VALUES ($1, $3, '深圳55独立QA仓', 'Shenzhen W55 QA Hub', 'active', true, true, true, true),
            ($2, $4, '杭州55隔离仓', 'Hangzhou W55 Isolated Hub', 'active', true, true, true, true)`,
    [whId, whOtherId, `WH55A-${whId.slice(0, 4)}`, `WH55B-${whOtherId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC55-${locId.slice(0, 4)}`, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-219");
  tplAdmin = await createStaff(["template_admin"], "tpla-219");
  reviewerA = await createStaff(["reviewer"], "rev-219", [whId]);
  reviewerOtherWh = await createStaff(["reviewer"], "revo-219", [whOtherId]);
  inspectorA = await createStaff(["inspector"], "insp-219", [whId]);
  defectAuthorA = await createStaff(["reviewer", "inspector"], "defa-219", [whId]);
  photoEditorA = await createStaff(["reviewer", "inspector"], "ped-219", [whId]);
  custA = await createCustomer("cust-219");

  // Seed & publish five report templates so real PDF/HTML candidate rendering works cleanly via S3
  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  // Build bilingual Product Inspection order with frozen 15-day storage policy snapshot + two tasks + defect + photo edit
  piOrderId = randomUUID();
  piLineId = randomUUID();
  const pkgId = randomUUID();
  const exp1Id = randomUUID();
  const exp2Id = randomUUID();
  piOrdinaryItemId = randomUUID();
  piBenchmarkItemId = randomUUID();
  const link1Id = randomUUID();
  const link2Id = randomUUID();
  piTask1Id = randomUUID();
  piTask2Id = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 12000, 'USD', now(),
             '{"report_locale_set":["en-US","zh-CN"],"primary_report_locale":"en-US","storage_policy_snapshot":{"free_days":15,"timezone":"Asia/Shanghai","policy_version":"2026-initial"}}'::jsonb)`,
    [piOrderId, custA.orgId, custA.userId, `QW55PI${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [piLineId, custA.orgId, piOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Hoodie-Unit-1"}'::jsonb, true),
            ($3, $2, 2, '{"name":"Hoodie-Benchmark-Unit-2"}'::jsonb, true)`,
    [exp1Id, piLineId, exp2Id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P55-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit'),
            ($7, $8, $3, $4, $5, $9, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [
      piOrdinaryItemId,
      `ITM55-ORD-${piOrdinaryItemId.slice(0, 4)}`,
      custA.orgId,
      pkgId,
      locId,
      randomUUID(),
      piBenchmarkItemId,
      `ITM55-GS-${piBenchmarkItemId.slice(0, 4)}`,
      randomUUID(),
    ],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [link1Id, custA.orgId, piLineId, exp1Id, piOrdinaryItemId, link2Id, exp2Id, piBenchmarkItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements','visual']::text[]),
            ($7, $2, $8, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [piTask1Id, piLineId, link1Id, tplRef.template_version_id, whId, inspectorA.userId, piTask2Id, link2Id],
  );

  piResult1Id = randomUUID();
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '56.5'::jsonb, 'cm', 'calibrated_tape', '左前胸偏宽超差1.5厘米', true, $3),
            ($4, $5, 'shoulder_width', 'measurement', 1, 'RECORDED', '46.5'::jsonb, 'cm', 'calibrated_tape', NULL, true, $3)`,
    [piResult1Id, piTask1Id, inspectorA.userId, randomUUID(), piTask2Id],
  );

  // Mark piBenchmarkItemId as an already sealed Golden Sample benchmark so initial_delivery must NOT put an ordinary 15d clock on it
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (id, benchmark_code, org_id, item_id, category_slug, version, state, seal_code, archived_measurement_spec_hash, proposed_by)
     VALUES ($1, $2, $3, $4, 'apparel', 1, 'sealed', 'SEAL-55-001', $5, $6)`,
    [randomUUID(), `GSB55-${randomUUID().slice(0, 6)}`, custA.orgId, piBenchmarkItemId, sha256("spec"), inspectorA.userId],
  );

  // Add defect authored by defectAuthorA + photo edit authored by photoEditorA for comprehensive SoD checks
  const evStorageId = randomUUID();
  const {bytes:original,digest:evOrigSha}=await reportPhoto("Seam measurement");
  const evKey=`w55/orig-${evStorageId.slice(0,8)}.jpg`;
  await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[evKey,original]);
  await pool.query(
    `INSERT INTO storage_objects (
       id, storage_provider_key, bucket, object_key, org_id, owner_user_id,
       purpose, visibility, declared_mime, detected_mime, size_bytes,
       expected_sha256, verified_sha256, status, is_immutable, created_by, verified_at
     ) VALUES ($1,'local_private','qcw-w55',$2,$3,$4,'inspection_defect','private','image/jpeg','image/jpeg',$6,$5,$5,'ready',true,$4,now())`,
    [evStorageId,evKey,custA.orgId,inspectorA.userId,evOrigSha,original.length],
  );
  const evId = randomUUID();
  reviewedPhotoId=evId;
  reviewedOriginal=original;
  reviewedPhotoKey=evKey;
  await pool.query(
    `INSERT INTO media_evidence_records (
       id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind,
       warehouse_id, uploader_user_id, actual_captured_at, time_source,
       original_mime, original_size_bytes, original_sha256,
       processing_state, original_ready, is_business_evidence
     ) VALUES ($1,$2,$3,'pc_remote_mobile','system_captured','inspection_defect','photo',$4,$5,now(),'device_monotonic_calibrated','image/jpeg',$7,$6,'ready',true,true)`,
    [evId, `CAP55-${evId.slice(0, 6)}`, evStorageId, whId, inspectorA.userId, evOrigSha,original.length],
  );
  await pool.query(
    `INSERT INTO media_evidence_links (id, evidence_id, entity_type, entity_id, link_role, org_id, linked_by)
     VALUES ($1,$2,'inspection_task',$3,'primary_capture',$4,$5)`,
    [randomUUID(), evId, piTask1Id, custA.orgId, inspectorA.userId],
  );
  // Two QA-selected inspection clips, plus an unselected capture that must
  // stay internal. These local, silent clips are not M10 hardware evidence.
  for (const [i,color] of ["blue","green","red"].entries()) {
    const bytes = execFileSync("ffmpeg",["-v","error","-f","lavfi","-i",`color=c=${color}:s=320x240:r=8`,
      "-t","1.5","-an","-map_metadata","-1","-c:v","libx264","-movflags","frag_keyframe+empty_moov","-f","mp4","pipe:1"]);
    const id=randomUUID(), storageId=randomUUID(), key=`w55/${id}.mp4`, digest=sha256(bytes);
    s3Store.set(`${BUCKET}/${key}`,{
      body:bytes, contentType:"video/mp4", etag:'"'+createHash("md5").update(bytes).digest("hex")+'"',versionId:randomUUID(),
    });
    await pool.query(`insert into storage_objects
      (id,storage_provider_key,bucket,object_key,org_id,owner_user_id,purpose,visibility,declared_mime,detected_mime,
       size_bytes,expected_sha256,verified_sha256,status,is_immutable,created_by,verified_at)
      values ($1,'w55-test-s3',$2,$3,$4,$5,'inspection_shot','private','video/mp4','video/mp4',$6,$7,$7,'ready',true,$5,now())`,
      [storageId,BUCKET,key,custA.orgId,inspectorA.userId,bytes.length,digest]);
    await pool.query(`insert into media_evidence_records
      (id,capture_key,original_object_id,source_type,source_trust_level,evidence_purpose,media_kind,
       warehouse_id,uploader_user_id,actual_captured_at,time_source,original_mime,original_size_bytes,
       original_sha256,processing_state,original_ready,is_business_evidence)
      values($1,$2,$3,'pc_remote_mobile','system_captured','inspection_shot','video',$4,$5,now(),
        'device_monotonic_calibrated','video/mp4',$6,$7,'ready',true,true)`,
      [id,`SEAM-DEMO-${i+1}`,storageId,whId,inspectorA.userId,bytes.length,digest]);
    await pool.query(`insert into media_evidence_links(evidence_id,entity_type,entity_id,link_role,org_id,linked_by)
      values ($1,'inspection_task',$2,$3,$4,$5)`,
      [id,piTask1Id,["qa_selected","report_citation","primary_capture"][i],custA.orgId,reviewerA.userId]);
    if(i<2) selectedVideos.push({id,bytes,key});
    else excludedVideoId=id;
  }
  const defectId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_defect_findings (
       id, defect_no, org_id, order_id, inspection_task_id, warehouse_item_id, warehouse_id,
       title_zh, title_en, quantity, severity, description_zh, description_en, note_zh, note_en, translation_status, created_by
     ) VALUES ($1,'D01',$2,$3,$4,$5,$6,'车缝超差','Seam width excess',1,'major','前胸缝线偏宽超差（数量：1）','Front chest seam width excess (qty 1)','前胸缝线偏宽超差',NULL,'draft',$7)`,
    [defectId, custA.orgId, piOrderId, piTask1Id, piOrdinaryItemId, whId, defectAuthorA.userId],
  );
  await pool.query(
    `INSERT INTO defect_evidence_links (id, defect_id, evidence_id, evidence_role, org_id, linked_by)
     VALUES ($1,$2,$3,'closeup_annotated',$4,$5)`,
    [randomUUID(), defectId, evId, custA.orgId, inspectorA.userId],
  );
  const card=await reportPhoto("Seam measurement",{annotated:true});
  const marked=await sharp(card.bytes).withExif({IFD0:{Artist:"PRIVATE-STAFF-FIXTURE"}}).jpeg().toBuffer();
  assert((await sharp(marked).metadata()).exif);
  reviewedAnnotation=marked;
  const markSha=sha256(marked);
  const markKey=evKey+".marked.jpg",markStorage=randomUUID(),markVariant=randomUUID();
  await pool.query("INSERT INTO private_files(key,data,mime) VALUES($1,$2,'image/jpeg')",[markKey,marked]);
  await pool.query(`INSERT INTO storage_objects
     (id,storage_provider_key,bucket,object_key,org_id,owner_user_id,purpose,visibility,declared_mime,detected_mime,
     size_bytes,expected_sha256,verified_sha256,status,is_immutable,created_by,verified_at)
     values($1,'local_private','qcw-w55',$2,$3,$4,'inspection_defect','private','image/jpeg','image/jpeg',$5,$6,$6,'ready',true,$4,now())`,
    [markStorage,markKey,custA.orgId,photoEditorA.userId,marked.length,markSha]);
  await pool.query(`INSERT INTO media_evidence_variants
     (id,evidence_id,variant_kind,storage_object_id,sha256,size_bytes,mime,width,height,created_by)
     values($1,$2,'annotated',$3,$4,$5,'image/jpeg',750,430,$6)`,[markVariant,evId,markStorage,markSha,marked.length,photoEditorA.userId]);
  await pool.query(
    `INSERT INTO evidence_photo_edit_versions (
       id, evidence_id, org_id, inspection_task_id, warehouse_item_id, warehouse_id,
       edit_version, status, base_original_sha256, base_pixel_width, base_pixel_height,
       created_by, updated_by,rendered_variant_id,rendered_sha256,rendered_width,rendered_height
     ) VALUES ($1, $2, $3, $4, $5, $6, 1, 'ready', $7, 750, 430, $8, $8,$9,$10,750,430)`,
    [randomUUID(), evId, custA.orgId, piTask1Id, piOrdinaryItemId, whId, evOrigSha, photoEditorA.userId,markVariant,markSha],
  );

  // Add active order_block & open workbench exception to test T55-1 completeness gate
  piBlockId = randomUUID();
  piExceptionId = randomUUID();
  await pool.query(
    `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
     VALUES ($1, $2, 'missing_care_label_clarification', 'block:w55', now())`,
    [piBlockId, piOrderId],
  );
  await pool.query(
    `INSERT INTO inspection_task_exceptions (id, task_id, org_id, order_id, warehouse_id, exception_type, check_key, note_zh, status, reported_by)
     VALUES ($1, $2, $3, $4, $5, 'missing_spec_or_tolerance', 'chest_width', '等待补充前胸公差', 'open', $6)`,
    [piExceptionId, piTask1Id, custA.orgId, piOrderId, whId, inspectorA.userId],
  );

  // Clear any prior outbox rows seeded by demo.ts so notification counts in T55-4 reflect only Wave 55 publish
  await pool.query(`DELETE FROM outbox_events`);
});

after(async () => {
  registerRuntimeObjectStorageProvider(null);
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T55-1 (E508 · One-Click Submit, Completeness Gate, Idempotency & Pre-QA Real Candidate Gate · RP-01)", async () => {
  const payload = {
    order_line_id: piLineId,
    report_kind: "product_inspection",
    customer_supplied_tolerances: {
      chest_width: { target: 54.0, plus: 1.0, minus: 1.0, unit: "cm" },
    },
    locale_translations: {
      "en-US": [
        {
          source_key: `result:${piTask1Id}:measurement:chest_width:reason`,
          source_text: "左前胸偏宽超差1.5厘米",
          translated_text: "Left chest measured 1.5 cm above tolerance.",
          source_kind: "human",
        },
        {
          source_key: "defect:D01:note",
          source_text: "前胸缝线偏宽超差",
          translated_text: "Front chest seam width exceeds specified tolerance.",
          source_kind: "human",
        },
      ],
      "zh-CN": [],
    },
  };

  // 1. Active order_block blocks one-click submit
  const blockedRes = await inspectorA.client.fetch("/staff/reports/business/one-click-submit", payload, "POST", 409);
  assert.equal(blockedRes.body.error.code, "REPORT_BLOCKED");

  // 2. Resolve order block -> open workbench exception blocks one-click submit
  await pool.query(`UPDATE order_blocks SET resolved_at = now() WHERE id = $1`, [piBlockId]);
  const excBlocked = await inspectorA.client.fetch("/staff/reports/business/one-click-submit", payload, "POST", 409);
  assert.equal(excBlocked.body.error.code, "REPORT_COMPLETENESS_BLOCKED");

  // 3. Resolve workbench exception -> one-click submit succeeds and enqueues 4 render jobs (2 locales x 2 artifacts)
  await pool.query(`UPDATE inspection_task_exceptions SET status = 'resolved', resolved_by = $2, resolved_at = now() WHERE id = $1`, [
    piExceptionId,
    inspectorA.userId,
  ]);

  const submit1 = await inspectorA.client.fetch("/staff/reports/business/one-click-submit", payload, "POST", 201);
  assert.equal(submit1.body.reused_facts, false);
  assert.equal(submit1.body.variants.length, 4);
  assert.equal(submit1.body.render_jobs.length, 4);

  piBusinessReportId = submit1.body.business_report.id;
  piFactVersion1Id = submit1.body.fact_version.id;
  piEnPdfVarId = submit1.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf").id;
  piEnOnlineVarId = submit1.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "online_document").id;
  piZhPdfVarId = submit1.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "pdf").id;
  piZhOnlineVarId = submit1.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "online_document").id;

  // 4. Repeating one-click submit with fresh Idempotency-Key reuses frozen facts & replays jobs without creating v2
  const submit2 = await inspectorA.client.fetch("/staff/reports/business/one-click-submit", payload, "POST", 201);
  assert.equal(submit2.body.reused_facts, true);
  assert.equal(submit2.body.fact_version.id, piFactVersion1Id);
  assert.equal(submit2.body.render_jobs.every((rj: any) => rj.replayed === true), true);

  // 5. Attempting QA approval before real candidate render fails
  const preRenderQa = await reviewerA.client.fetch(
    `/staff/reports/variants/${piEnPdfVarId}/qa-review`,
    { decision: "approve" },
    "POST",
    409,
  );
  assert.equal(preRenderQa.body.error.code, "REPORT_FACTS_INCOMPLETE");

  // 6. Execute all 4 render jobs out-of-TX against loopback S3
  for (const rj of submit1.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { actor: reviewerA.client ? { id: reviewerA.userId, kind: "staff", roles: ["reviewer"], org: null } : undefined });
  }
  const wbAfterRender = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/qa-workbench`, undefined, "GET", 200);
  assert.equal(wbAfterRender.body.stage, "pending_qa");
  assert.equal(wbAfterRender.body.variants.every((v:any) => v.latest_artifact?.opened_by_me===false),true);
  const {resolvePortalRoute,canOpenStaffPage}=await import("../packages/core/portal-routes");
  const route="/wh/qa/"+piFactVersion1Id;
  const page=resolvePortalRoute(route)!;
  assert.deepEqual(page,{area:"warehouse",view:"report-qa-target",id:piFactVersion1Id});
  assert.equal(canOpenStaffPage(route,page,["reviewer"]),true);
  assert.equal(canOpenStaffPage(route,page,["inspector"]),false);
  assert.equal(resolvePortalRoute("/wh/qa/not-a-report"),undefined);
  const ref = await inspectCandidate(reviewerA.client,piEnPdfVarId);
  const target="/staff/reports/qa-target/";
  for(const id of [piBusinessReportId,piFactVersion1Id,piEnPdfVarId,ref.render_artifact_id]){
    const {body:pin}=await reviewerA.client.fetch(target+id);
    assert.equal(pin.business_report_id,piBusinessReportId);
    assert.equal(pin.fact_id,piFactVersion1Id);
    assert.equal(pin.variant_id,[piEnPdfVarId,ref.render_artifact_id].includes(id)?piEnPdfVarId:null);
    if(id===ref.render_artifact_id){
      assert.equal(pin.artifact_id,id);assert.equal(pin.locale,"en-US");assert.equal(pin.artifact_kind,"pdf");
    }
  }
  await reviewerA.client.fetch(target+piOrderId,undefined,"GET",404);
  await reviewerOtherWh.client.fetch(target+ref.render_artifact_id,undefined,"GET",403);
  await inspectorA.client.fetch(target+piFactVersion1Id,undefined,"GET",403);
  const workbenchPath = `/staff/reports/business/${piBusinessReportId}/qa-workbench`;
  const withRead = await reviewerA.client.fetch(workbenchPath);
  assert.deepEqual(withRead.body.variants.filter((v:any) => v.latest_artifact.opened_by_me).map((v:any)=>v.id), [piEnPdfVarId]);
  const reviewerB = await createStaff(["reviewer"],"independent-w55",[whId]);
  const other = await reviewerB.client.fetch(workbenchPath);
  assert.equal(other.body.variants.some((v:any)=>v.latest_artifact.opened_by_me),false);
  const noRead=await reviewerB.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, {...ref,decision:"approve"},"POST",409);
  assert.equal(noRead.body.error.code,"REPORT_LOCALE_QA_INCOMPLETE");
  assert.equal(wbAfterRender.body.variants.every((v: any) => v.render_status === "rendered" && Boolean(v.latest_artifact)), true);
});

// Fork the real, reviewed T55-1 candidate. All role, review and dispatch changes
// roll back together before T55-2 exercises the ordinary on-duty return.
test("T55-1b (TASK-179 · Modern QA holds only the specified sample after inspector access is withdrawn)", async () => {
  const { staffUpdateUserRoles } = await import("../packages/core/auth");
  const { createReportQaTargetedReturn } = await import("../packages/core/report-qa-publish");
  const { qaReturnHold } = await import("../packages/core/qa-return-status");
  const dispatch = await import("../packages/core/scheduling-dispatch");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const staff = async (id: string) => {
      const { rows } = await db.query<{ role: string }>("SELECT role FROM staff_roles WHERE user_id=$1", [id]);
      return { id, kind: "staff" as const, org: null, roles: rows.map(r => r.role) };
    };
    const admin = await staff(superAdmin.userId), qa = await staff(reviewerA.userId);
    const successor = await staff(photoEditorA.userId);
    assert(successor.roles.includes("inspector"));
    const session = await db.query(
      "SELECT token_hash FROM sessions WHERE user_id=$1 AND kind='staff' AND revoked_at IS NULL AND expires_at>now()",
      [admin.id],
    );
    assert.equal(session.rowCount, 1);
    const read = async (id: string) => (await db.query(
      `SELECT state, assignee_id, warehouse_id, priority, required_skill_code, revision,
              execution_generation, paused_at IS NOT NULL AS paused, pause_reason
       FROM inspection_tasks WHERE id=$1`, [id])).rows[0];
    const readings = async () => (await db.query(
      "SELECT * FROM inspection_results WHERE task_id=ANY($1::uuid[]) ORDER BY id", [[piTask1Id, piTask2Id]])).rows;
    const target = await read(piTask1Id), sibling = await read(piTask2Id), original = await readings();
    for (const task of [target, sibling]) {
      assert.equal(task.state, "SUBMITTED");
      assert.equal(task.assignee_id, inspectorA.userId);
      assert.equal(task.paused, false);
    }
    assert.equal(original.length, 2);
    assert.deepEqual((await staff(inspectorA.userId)).roles, ["inspector"]);
    await staffUpdateUserRoles(db, admin, inspectorA.userId,
      { roles: [], reason: "Inspection assignment ended after the report was submitted" }, session.rows[0].token_hash);
    assert.deepEqual((await staff(inspectorA.userId)).roles, []);
    const returned = await createReportQaTargetedReturn(db, qa, piEnPdfVarId, {
      reason: "Remeasure chest width with a new inspector",
      items: [{ target_type: "measurement_point", target_ref: "chest_width", task_id: piTask1Id,
        issue_category: "RETEST_PENDING", owner_role: "inspector", reason: "Check the tape origin on the original unit" }],
    });
    assert.deepEqual(returned.reopened_task_ids, [piTask1Id]);
    assert.equal(returned.return_items[0].task_id, piTask1Id);
    const held = { ...target, state: "IN_PROGRESS", revision: target.revision + 1,
      execution_generation: target.execution_generation + 1, paused: true, pause_reason: qaReturnHold };
    assert.deepEqual(await read(piTask1Id), held);
    assert.deepEqual(await read(piTask2Id), sibling);

    const { work_item: work } = await dispatch.registerDispatchWorkItem(db, admin, dispatch.workItemRegisterSchema.parse({
      warehouse_id: whId, task_domain: "inspection", source_entity_id: piTask1Id, inspection_task_id: piTask1Id,
      required_role: "inspector", priority: held.priority, required_skill_code: held.required_skill_code,
    }));
    assert.equal(work.dispatch_status, "paused");
    assert.equal(work.current_assignee_id, inspectorA.userId);
    assert.equal(work.execution_generation, held.execution_generation);
    const rejection = { code: "QA_RETURN_HANDOVER_REQUIRED", status: 409 };
    await assert.rejects(dispatch.assignWorkItem(db, admin, work.id,
      dispatch.workItemAssignSchema.parse({ assignee_id: successor.id })), rejection);
    await assert.rejects(dispatch.claimTaskLease(db, successor, work.id, dispatch.taskLeaseClaimSchema.parse({})), rejection);
    const workState = (await db.query(
      `SELECT dispatch_status, current_assignee_id, execution_generation, pause_reason,
              EXISTS (SELECT 1 FROM task_execution_leases WHERE work_item_id=$1) AS leased
       FROM dispatch_work_items WHERE id=$1`, [work.id])).rows[0];
    assert.deepEqual(workState, { dispatch_status: "paused", current_assignee_id: inspectorA.userId,
      execution_generation: held.execution_generation, pause_reason: qaReturnHold, leased: false });
    assert.deepEqual(await read(piTask1Id), held);
    assert.deepEqual(await read(piTask2Id), sibling);
    assert.deepEqual(await readings(), original);
  } finally {
    try { await db.query("ROLLBACK"); } finally { db.release(); }
  }
});

test("T55-2 (E509 & E511 · 9-Category QA Workbench, Translation-Only vs Fact-Level Return & Diff · RP-03)", async () => {
  // 1. Verify queue and workbench issue filtering
  const qRes = await reviewerA.client.fetch("/staff/reports/qa-queue?issue_category=SIZE_OUT_OF_TOLERANCE", undefined, "GET", 200);
  const scopedReport=qRes.body.queue.find((q:any)=>q.id===piBusinessReportId);
  assert(scopedReport);
  assert.deepEqual((await reviewerOtherWh.client.fetch("/staff/reports/qa-queue?search="+scopedReport.report_code)).body.queue,[]);
  const mismatched=await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-return`,{
    reason:"Cannot target a different task",items:[{target_type:"measurement_point",target_ref:"chest_width",
      task_id:piTask2Id,issue_category:"RETEST_PENDING",owner_role:"inspector",reason:"Unrelated task"}],
  },"POST",422);
  assert.equal(mismatched.body.error.code,"REPORT_QA_TARGET_MISMATCH");
  assert.equal((await pool.query("SELECT state FROM inspection_tasks WHERE id=$1",[piTask2Id])).rows[0].state,"SUBMITTED");
  const wbTol = await reviewerA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/qa-workbench?issue_category=SIZE_OUT_OF_TOLERANCE`,
    undefined,
    "GET",
    200,
  );
  assert.equal(wbTol.body.filtered_issues.length, 1);
  assert.equal(wbTol.body.filtered_issues[0].item_key, "chest_width");

  // 2. Approve zh-CN variants first
  await reviewerA.client.fetch(`/staff/reports/variants/${piZhPdfVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piZhPdfVarId), decision: "approve", verified_item_keys: ["task2:shoulder_width"] }, "POST", 200);
  await reviewerA.client.fetch(`/staff/reports/variants/${piZhOnlineVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piZhOnlineVarId), decision: "approve" }, "POST", 200);

  // 3. Issue a translation-only return on en-US: zh-CN approvals and SUBMITTED inspection tasks stay untouched!
  const transReturn = await reviewerA.client.fetch(
    `/staff/reports/variants/${piEnPdfVarId}/qa-return`,
    {
      reason: "英文描述应补充左胸测量起点细节",
      verified_item_keys: ["task2:shoulder_width"],
      items: [
        {
          target_type: "translation_item",
          target_ref: `result:${piTask1Id}:measurement:chest_width:reason`,
          issue_category: "TRANSLATION_ISSUE",
          owner_role: "translator",
          reason: "请将英文译文补充为 2.5 cm below armhole 实测描述",
          required_action: "仅更新 en-US 译文并重新渲染候选 PDF/HTML",
        },
      ],
    },
    "POST",
    201,
  );
  assert.equal(transReturn.body.translation_only, true);
  assert.equal(transReturn.body.reopened_task_ids.length, 0);
  const retTransId = transReturn.body.return_items[0].id;

  const taskCheck = await pool.query(`SELECT state FROM inspection_tasks WHERE id = ANY($1::uuid[])`, [[piTask1Id, piTask2Id]]);
  assert.equal(taskCheck.rows.every((r) => r.state === "SUBMITTED"), true);

  // Verify zh-CN stays qa_approved while en-US online_document cannot be approved while open en-US translation return exists
  const wbMid = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/qa-workbench`, undefined, "GET", 200);
  assert.equal(wbMid.body.locale_readiness["zh-CN"].ready_for_publish, true);
  assert.equal(wbMid.body.locale_readiness["en-US"].ready_for_publish, false);

  const blockedEnApprove = await reviewerA.client.fetch(
    `/staff/reports/variants/${piEnOnlineVarId}/qa-review`,
    { decision: "approve" },
    "POST",
    409,
  );
  assert.equal(blockedEnApprove.body.error.code, "REPORT_QA_RETURNS_OPEN");

  // 4. Update en-US translations -> creates generation_revision = 2 on both PDF and Online; resolve + QA verify (with SoD) + re-render
  const updPdf = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVarId}/translations`,
    {
      translations: [
        {
          source_key: `result:${piTask1Id}:measurement:chest_width:reason`,
          source_text: "左前胸偏宽超差1.5厘米",
          translated_text: "Left chest measured 56.5 cm (2.5 cm below armhole), exceeding upper limit by 1.5 cm.",
          source_kind: "human",
        },
        {
          source_key: "defect:D01:note",
          source_text: "前胸缝线偏宽超差",
          translated_text: "Front chest seam width exceeds tolerance limit.",
          source_kind: "human",
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(updPdf.body.regenerated, true);
  assert.equal(updPdf.body.variant.generation_revision, 2);
  const stalePdfId=piEnPdfVarId;
  const staleArtifact=wbMid.body.variants.find((v:any)=>v.id===piEnPdfVarId).latest_artifact.id;
  piEnPdfVarId = updPdf.body.variant.id;
  await reviewerA.client.fetch("/staff/reports/qa-target/"+stalePdfId,undefined,"GET",404);
  await reviewerA.client.fetch("/staff/reports/qa-target/"+staleArtifact,undefined,"GET",404);

  const updOnline = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnOnlineVarId}/translations`,
    {
      translations: [
        {
          source_key: `result:${piTask1Id}:measurement:chest_width:reason`,
          source_text: "左前胸偏宽超差1.5厘米",
          translated_text: "Left chest measured 56.5 cm (2.5 cm below armhole), exceeding upper limit by 1.5 cm.",
          source_kind: "human",
        },
        {
          source_key: "defect:D01:note",
          source_text: "前胸缝线偏宽超差",
          translated_text: "Front chest seam width exceeds tolerance limit.",
          source_kind: "human",
        },
      ],
    },
    "POST",
    200,
  );
  piEnOnlineVarId = updOnline.body.variant.id;

  // Resolve as inspectorA -> SoD blocks inspectorA from verifying own resolution -> reviewerA verifies
  await inspectorA.client.fetch(
    `/staff/reports/qa-returns/${retTransId}/resolve`,
    { resolution_note: "已补充 2.5 cm below armhole 描述并提交第2渲染修订" },
    "POST",
    200,
  );
  // P1-3 regression: defectAuthorA holds 'reviewer' role, yet SoD MUST block verifying own report chain!
  const verifySodErr = await defectAuthorA.client.fetch(`/staff/reports/qa-returns/${retTransId}/verify`, {}, "POST", 403);
  assert.equal(verifySodErr.body.error.code, "REPORT_VARIANT_QA_SOD_VIOLATION");

  await reviewerA.client.fetch(`/staff/reports/qa-returns/${retTransId}/verify`, {}, "POST", 200);

  for (const vid of [piEnPdfVarId, piEnOnlineVarId]) {
    const enq = await inspectorA.client.fetch(`/staff/reports/variants/${vid}/render-jobs`, {}, "POST", 201);
    await executeReportRenderJobIsolated(enq.body.job.id);
  }
  const wbDiff1 = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/qa-workbench`, undefined, "GET", 200);
  assert(wbDiff1.body.revision_diff.translation_diffs.length >= 1, "Expected before/after translation diff on r2");
  assert(wbDiff1.body.carried_verified_item_keys.includes("task2:shoulder_width"));

  // 5. Issue a measurement-point targeted return on chest_width: ONLY piTask1 reopens, sibling zh-CN approval invalidates!
  const factReturn = await reviewerA.client.fetch(
    `/staff/reports/variants/${piEnPdfVarId}/qa-return`,
    {
      reason: "复测前胸宽度数值以确保尺带零位正确",
      verified_item_keys: ["task2:shoulder_width"],
      items: [
        {
          target_type: "measurement_point",
          target_ref: "chest_width",
          task_id: piTask1Id,
          issue_category: "RETEST_PENDING",
          owner_role: "inspector",
          reason: "请对前胸宽重新复测并提交新冻结事实",
        },
      ],
    },
    "POST",
    201,
  );
  assert.deepEqual(factReturn.body.reopened_task_ids, [piTask1Id]);
  const retFactId = factReturn.body.return_items[0].id;

  const task1State = await pool.query(`SELECT state FROM inspection_tasks WHERE id = $1`, [piTask1Id]);
  const task2State = await pool.query(`SELECT state FROM inspection_tasks WHERE id = $1`, [piTask2Id]);
  assert.equal(task1State.rows[0].state, "IN_PROGRESS");
  assert.equal(task2State.rows[0].state, "SUBMITTED");

  // Sibling zh-CN approval was invalidated cleanly by fact-level return
  const zhApprovalActive = await pool.query(
    `SELECT 1 FROM report_qa_reviews WHERE variant_id = $1 AND decision = 'approve' AND invalidated_at IS NULL`,
    [piZhPdfVarId],
  );
  assert.equal(zhApprovalActive.rowCount, 0);

  // Remeasure chest_width -> resubmit task1 -> resolve & verify return -> refreeze creates fact_version 2!
  await pool.query(
    `UPDATE inspection_results SET typed_value = '56.0'::jsonb WHERE id = $1`,
    [piResult1Id],
  );
  await pool.query(`UPDATE inspection_tasks SET state = 'SUBMITTED', revision = revision + 1 WHERE id = $1`, [piTask1Id]);
  await inspectorA.client.fetch(
    `/staff/reports/qa-returns/${retFactId}/resolve`,
    { resolution_note: "已按要求重新校准复测前胸宽为 56.0 cm", after_snapshot: { typed_value: 56.0 } },
    "POST",
    200,
  );
  await reviewerA.client.fetch(`/staff/reports/qa-returns/${retFactId}/verify`, {}, "POST", 200);

  // P0-1 regression: omit force_refreeze — must automatically detect fact return & re-measured result mutation and freeze fact_version = 2!
  const resubmit = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    {
      order_line_id: piLineId,
      report_kind: "product_inspection",
      customer_supplied_tolerances: {
        chest_width: { target: 54.0, plus: 1.0, minus: 1.0, unit: "cm" },
      },
      locale_translations: {
        "en-US": [
          {
            source_key: `result:${piTask1Id}:measurement:chest_width:reason`,
            source_text: "左前胸偏宽超差1.5厘米",
            translated_text: "Retested chest width measured 56.0 cm, exceeding tolerance.",
            source_kind: "human",
          },
          {
            source_key: "defect:D01:note",
            source_text: "前胸缝线偏宽超差",
            translated_text: "Front chest seam width exceeds tolerance.",
            source_kind: "human",
          },
        ],
        "zh-CN": [],
      },
    },
    "POST",
    201,
  );
  assert.equal(resubmit.body.reused_facts, false);
  assert.equal(resubmit.body.fact_version.fact_version, 2);
  await reviewerA.client.fetch("/staff/reports/qa-target/"+piFactVersion1Id,undefined,"GET",404);
  piFactVersion1Id = resubmit.body.fact_version.id;
  piEnPdfVarId = resubmit.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf").id;
  piEnOnlineVarId = resubmit.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "online_document").id;
  piZhPdfVarId = resubmit.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "pdf").id;
  piZhOnlineVarId = resubmit.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "online_document").id;

  for (const rj of resubmit.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id);
  }
  const wbV2 = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/qa-workbench`, undefined, "GET", 200);
  assert.deepEqual(wbV2.body.revision_diff.compared_fact_versions, [1, 2]);
  assert(wbV2.body.revision_diff.measurement_and_fact_diffs.some((d: any) => d.key.endsWith(":chest_width") && d.before_value === 56.5 && d.after_value === 56));
});

test("T55-3 (E510 · Independent SoD, Per-Locale Independence & Post-Approval Drift Block · RP-03)", async () => {
  // 1. RBAC blocks inspectorA (FORBIDDEN), then granting custom qc.qa_approve still triggers SoD across inspectorA, defectAuthorA, photoEditorA, plus cross-warehouse reviewerOtherWh
  const rbacErr = await inspectorA.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, { decision: "approve" }, "POST", 403);
  assert.equal(rbacErr.body.error.code, "FORBIDDEN");

  const tmpQaRoleId = randomUUID();
  await pool.query(
    `INSERT INTO rbac_roles (id, role_code, display_name_en, display_name_zh, permissions, status, is_system_preset, created_by, approved_by)
     VALUES ($1, $2, 'Temp W55 QA', '临时W55复核', ARRAY['qc.qa_approve']::text[], 'active', false, $3, $4)`,
    [tmpQaRoleId, `tmp_w55_${tmpQaRoleId.slice(0, 6)}`, reviewerA.userId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO staff_custom_role_assignments (user_id, role_id, warehouse_scope, assigned_by)
     VALUES ($1, $2, ARRAY[$3]::text[], $4)`,
    [inspectorA.userId, tmpQaRoleId, whId, superAdmin.userId],
  );

  for (const badActor of [inspectorA, defectAuthorA, photoEditorA]) {
    const err = await badActor.client.fetch(
      `/staff/reports/variants/${piEnPdfVarId}/qa-review`,
      { decision: "approve" },
      "POST",
      403,
    );
    assert.equal(err.body.error.code, "REPORT_VARIANT_QA_SOD_VIOLATION");
  }
  await reviewerOtherWh.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, { decision: "approve" }, "POST", 403);

  // 2. Approve ONLY en-US (pdf + online_document) and verify zh-CN is still pending_qa
  await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piEnPdfVarId), decision: "approve", verified_item_keys: ["task2:shoulder_width"] }, "POST", 200);
  await reviewerA.client.fetch(`/staff/reports/variants/${piEnOnlineVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piEnOnlineVarId), decision: "approve" }, "POST", 200);

  // Partial approval MUST NOT allow atomic release (even if caller tries explicit supplemental_locale bypass!), report_ready, free storage start, or notification!
  const partialRelease = await reviewerA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/publish-release`,
    {},
    "POST",
    409,
  );
  assert.equal(partialRelease.body.error.code, "REPORT_LOCALE_QA_INCOMPLETE");

  // P0-2 regression: explicit release_kind='supplemental_locale' before initial_delivery MUST be blocked 409!
  const bypassRelease = await reviewerA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/publish-release`,
    { release_kind: "supplemental_locale", target_locales: ["en-US"] },
    "POST",
    409,
  );
  assert.equal(bypassRelease.body.error.code, "REPORT_LOCALE_QA_INCOMPLETE");

  const ordAfterPartial = await pool.query(`SELECT state, report_published_at FROM orders WHERE id = $1`, [piOrderId]);
  assert.notEqual(ordAfterPartial.rows[0].state, "report_ready");
  assert.equal(ordAfterPartial.rows[0].report_published_at, null);

  await pool.query("UPDATE inspection_tasks SET state = 'QA_APPROVED' WHERE id = $1", [piTask1Id]);
  try {
    const receiving = await custA.client.fetch(`/orders/${piOrderId}/send-items`);
    assert.equal(receiving.body.order.send_items_status, "in_inspection");
  } finally {
    await pool.query("UPDATE inspection_tasks SET state = 'SUBMITTED' WHERE id = $1", [piTask1Id]);
  }

  const itemsAfterPartial = await pool.query(`SELECT storage_until FROM warehouse_items WHERE id = $1`, [piOrdinaryItemId]);
  assert.equal(itemsAfterPartial.rows[0].storage_until, null);

  const outboxAfterPartial = await pool.query(`SELECT COUNT(*)::int AS c FROM outbox_events`);
  assert.equal(outboxAfterPartial.rows[0].c, 0);

  // 3. Verify genuine 409 REPORT_QA_DRIFT_DETECTED before approving zh-CN, AND verify refreshing translation invalidates prior approval:
  // Create a synthetic mismatched qa_review on zh-CN or alter its template drift on a dedicated check? Better: refresh en-US translation AFTER approving it -> invalidates old approval & spawns generation_revision 2, AND also verify 409 REPORT_QA_DRIFT_DETECTED by testing a stale artifact hash!
  // Actually let's prove 409 REPORT_QA_DRIFT_DETECTED directly against HTTP POST /publish-release using a separate minimal report where artifact.template_version_id points to v1 while variant/template drifts, OR by inserting a mismatched artifact row (append-only!) for a temporary test variant:
  {
    const driftArtId = randomUUID();
    const tplVerRow = (await pool.query<{ id: string }>(`SELECT id FROM report_template_versions WHERE status = 'published' LIMIT 1`)).rows[0]!;
    const soRow = (await pool.query<{ candidate_storage_object_id: string; candidate_sha256: string }>(
      `SELECT candidate_storage_object_id, candidate_sha256 FROM report_language_variants WHERE id = $1`,
      [piEnPdfVarId],
    )).rows[0]!;
    await pool.query(
      `INSERT INTO report_render_artifacts (
         id, org_id, business_report_id, fact_version_id, variant_id, template_version_id,
         locale, artifact_kind, source_document_hash, output_sha256, storage_object_id,
         byte_length, page_count, renderer_version, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'en-US','pdf',$7,$8,$9,1024,1,'qcw-drift-probe/1.0', now() + interval '5 seconds')`,
      [
        driftArtId,
        custA.orgId,
        piBusinessReportId,
        piFactVersion1Id,
        piEnPdfVarId,
        tplVerRow.id,
        sha256("stale-source-document"),
        soRow.candidate_sha256,
        soRow.candidate_storage_object_id,
      ],
    );
    const driftQa = await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, { decision: "approve" }, "POST", 409);
    assert.equal(driftQa.body.error.code, "REPORT_QA_DRIFT_DETECTED");
    // Append matching restored artifact as latest so subsequent publish uses clean matching candidate!
    const liveArt = (
      await pool.query<{
        template_version_id: string;
        source_document_hash: string;
        output_sha256: string;
        storage_object_id: string;
        byte_length: number;
        page_count: number;
        renderer_version: string;
      }>(
        `SELECT template_version_id, source_document_hash, output_sha256, storage_object_id, byte_length, page_count, renderer_version
         FROM report_render_artifacts WHERE variant_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 1`,
        [piEnPdfVarId, driftArtId],
      )
    ).rows[0]!;
    const restoredArtId = randomUUID();
    await pool.query(
      `INSERT INTO report_render_artifacts (
         id, org_id, business_report_id, fact_version_id, variant_id, template_version_id,
         locale, artifact_kind, source_document_hash, output_sha256, storage_object_id,
         byte_length, page_count, renderer_version, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'en-US','pdf',$7,$8,$9,$10,$11,$12, now() + interval '10 seconds')`,
      [
        restoredArtId,
        custA.orgId,
        piBusinessReportId,
        piFactVersion1Id,
        piEnPdfVarId,
        liveArt.template_version_id,
        liveArt.source_document_hash,
        liveArt.output_sha256,
        liveArt.storage_object_id,
        liveArt.byte_length,
        liveArt.page_count,
        liveArt.renderer_version,
      ],
    );
    await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piEnPdfVarId), decision: "approve" }, "POST", 200);
  }

  // Approve zh-CN too!
  await reviewerA.client.fetch(`/staff/reports/variants/${piZhPdfVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piZhPdfVarId), decision: "approve" }, "POST", 200);
  await reviewerA.client.fetch(`/staff/reports/variants/${piZhOnlineVarId}/qa-review`, { ...await inspectCandidate(reviewerA.client, piZhOnlineVarId), decision: "approve" }, "POST", 200);
});

test("T55-4 (E512 · Out-of-TX Storage Verify Failure Recovery, Atomic Same-Hash Release, 15d Storage & Idempotency · RP-01/RP-03)", async () => {
  const mediaPath=`/me/report-facts/${piFactVersion1Id}/evidence/${reviewedPhotoId}`;
  await custA.client.fetch(mediaPath,undefined,"GET",404);
  const clipPath = (id:string) => `/me/report-facts/${piFactVersion1Id}/evidence/${id}`;
  for(const clip of selectedVideos) await custA.client.fetch(clipPath(clip.id),undefined,"GET",404);
  const firstKey=`${BUCKET}/${selectedVideos[0].key}`, clipOriginal=s3Store.get(firstKey)!;
  s3Store.set(firstKey,{...clipOriginal,body:Buffer.from("corrupt fixture")});
  try {
    const err=await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/publish-release`,{},"POST",502);
    assert.equal(err.body.error.code,"REPORT_PUBLISH_STORAGE_VERIFY_FAILED");
    assert.equal((await pool.query("select count(*)::int n from report_publish_releases")).rows[0].n,0);
  } finally { s3Store.set(firstKey,clipOriginal); }
  await pool.query("update private_files set data=$2 where key=$1",[reviewedPhotoKey,Buffer.from("damaged fixture")]);
  try {
    const err=await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/publish-release`,{},"POST",502);
    assert.equal(err.body.error.code,"REPORT_PUBLISH_STORAGE_VERIFY_FAILED");
    assert.equal((await pool.query("select count(*)::int n from report_publish_releases")).rows[0].n,0);
  } finally {
    await pool.query("update private_files set data=$2 where key=$1",[reviewedPhotoKey,reviewedOriginal]);
  }
  // 1. Delete one S3 object from loopback S3 store to verify pre-commit storage check aborts safely with zero mutation
  const soRow = (
    await pool.query<{ id: string; object_key: string; variant_kind: string }>(
      `SELECT so.id, so.object_key, so.variant_kind
       FROM report_language_variants v
       JOIN storage_objects so ON so.id = v.candidate_storage_object_id
       WHERE v.id = $1`,
      [piZhPdfVarId],
    )
  ).rows[0]!;
  const backupS3Obj = s3Store.get(`${BUCKET}/${soRow.object_key}`);
  assert(backupS3Obj, "Expected rendered zh-CN PDF in loopback S3");
  s3Store.delete(`${BUCKET}/${soRow.object_key}`);

  const storageFail = await reviewerA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/publish-release`,
    {},
    "POST",
    502,
  );
  assert.equal(storageFail.body.error.code, "REPORT_PUBLISH_STORAGE_VERIFY_FAILED");

  // Confirm DB completely untouched after storage verification abort
  assert.equal((await pool.query(`SELECT state FROM orders WHERE id = $1`, [piOrderId])).rows[0].state, "inspecting");
  assert.equal((await pool.query(`SELECT storage_until FROM warehouse_items WHERE id = $1`, [piOrdinaryItemId])).rows[0].storage_until, null);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS c FROM report_publish_releases`)).rows[0].c, 0);
  const failedAttempt = await pool.query(
    `SELECT status, failure_stage, error_code FROM report_publish_attempts WHERE business_report_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [piBusinessReportId],
  );
  assert.equal(failedAttempt.rows[0].failure_stage, "storage_verify");

  // Restore S3 object, then also verify simulated DB commit failure leaves zero partial release/order/storage changes
  s3Store.set(`${BUCKET}/${soRow.object_key}`, backupS3Obj);
  await assert.rejects(
    publishBusinessReportReleaseIsolated(
      { id: reviewerA.userId, kind: "staff", roles: ["reviewer"], org: null },
      piBusinessReportId,
      {},
      { simulateFailureStage: "db_commit" },
    ),
    /Simulated atomic DB commit failure/,
  );
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS c FROM report_publish_releases`)).rows[0].c, 0);

  // 2. Execute atomic multi-locale publish release -> verifies all 4 objects in S3, sets published_sha256, orders.state='report_ready', 15-day storage_until on ordinary item ONLY, ONE outbox event
  const pubRes = await reviewerA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/publish-release`,
    { notes: "Bilingual final release approved" },
    "POST",
    200,
  );
  assert.equal(pubRes.body.already_published, false);
  assert.deepEqual([...pubRes.body.release.delivered_locales].sort(), ["en-US", "zh-CN"]);
  assert.equal(pubRes.body.variants.length, 4);
  for (const v of pubRes.body.variants as Array<{ candidate_sha256: string; published_sha256: string }>) {
    assert.equal(v.published_sha256, v.candidate_sha256);
  }

  // Anonymous recipients get the language and note from the selected release,
  // never the untranslated source or a previous generation of the finding.
  for (const locale of ["en-US","zh-CN"]) {
    const {body:link}=await custA.client.fetch(`/me/business-reports/${piBusinessReportId}/shares`,
      {allowed_locales:[locale],allow_pdf_download:false},"POST",201);
    const {body:recipient}=await new Client().fetch(`/public/business-report-shares/${link.token}`);
    const finding=recipient.sanitized_facts.defects[0], zh=locale==="zh-CN";
    assert.equal(finding.title,zh?"车缝超差":"Seam width excess");
    assert.equal(finding.description,zh?"前胸缝线偏宽超差（数量：1）":"Front chest seam width excess (qty 1)");
    assert.equal(finding.note,zh?"前胸缝线偏宽超差":"Front chest seam width exceeds tolerance.");
    assert(!(zh?/Seam width|Front chest/:/车缝超差|前胸缝线/).test(JSON.stringify(recipient)));
    await custA.client.fetch(`/me/business-report-shares/${link.share.id}/revoke`,{},"POST",200);
    await new Client().fetch(`/public/business-report-shares/${link.token}`,undefined,"GET",410);
  }

  const full=await custA.client.fetchRaw(mediaPath);
  assert.deepEqual((await pool.query("select data from private_files where key=$1",[reviewedPhotoKey])).rows[0].data,reviewedOriginal);
  assert.notDeepEqual(full.buffer,reviewedOriginal);
  assert.deepEqual(full.buffer,await sharp(reviewedAnnotation).rotate().flatten({background:"#fff"}).jpeg({quality:96,chromaSubsampling:"4:4:4"}).toBuffer());
  assert.equal((await sharp(full.buffer).metadata()).exif,undefined);
  assert.equal(full.buffer.includes("PRIVATE-STAFF-FIXTURE"),false);
  const other=await createCustomer("other-219");
  await other.client.fetch(mediaPath,undefined,"GET",404);
  await custA.client.fetch(clipPath(excludedVideoId),undefined,"GET",404);
  for(const clip of selectedVideos) {
    const url=clipPath(clip.id);
    await other.client.fetch(url,undefined,"GET",404);
    const video=await custA.client.fetchRaw(url);
    assert.deepEqual(video.buffer,clip.bytes);
    assert.equal(video.headers.get("content-type"),"video/mp4");
    assert.match(video.headers.get("cache-control")??"",/no-store/);
    const part=await custA.client.fetchRaw(url,undefined,"GET",206,undefined,"bytes=16-115");
    assert.equal(part.headers.get("content-range"),`bytes 16-115/${clip.bytes.length}`);
    assert.deepEqual(part.buffer,clip.bytes.subarray(16,116));
  }
  await custA.client.fetch(`/me/report-facts/${piFactVersion1Id}/evidence/${randomUUID()}`,undefined,"GET",404);
  const { rows: [published] } = await pool.query<{ report_code: string }>(
    "SELECT report_code FROM report_business_reports WHERE id=$1", [piBusinessReportId],
  );
  for(const item of pubRes.body.release.published_variants_manifest) {
    const download=await reviewerA.client.fetchRaw(`/staff/reports/render-artifacts/${item.render_artifact_id}/download`);
    assert.equal(sha256(download.buffer),item.sha256);
    const pdf=item.artifact_kind==="pdf";
    if(pdf) {
      await inspectPdf(download.buffer, `
import io,pypdf,sys
from pypdf.generic import FloatObject, IndirectObject, NullObject, NumberObject
from urllib.parse import urlsplit

doc=pypdf.PdfReader(io.BytesIO(sys.stdin.buffer.read()))
assert any(im.image.size==(750,430) for p in doc.pages for im in p.images)
origin, code, *paths = sys.argv[1:]
links, destinations = [], []
for page in doc.pages:
    for ref in page.get("/Annots", []):
        link = ref.get_object()
        assert link["/Type"] == "/Annot" and link["/Subtype"] == "/Link"
        assert ("/A" in link) != ("/Dest" in link)
        left, bottom, right, top = link["/Rect"]
        assert page.mediabox.left <= left < right <= page.mediabox.right
        assert page.mediabox.bottom <= bottom < top <= page.mediabox.top
        if "/A" in link:
            action = link["/A"]
            assert action["/Type"] == "/Action" and action["/S"] == "/URI" and "/Next" not in action
            uri = action["/URI"]
            assert urlsplit(uri).scheme in ("http", "https") and uri.startswith(origin + "/")
            links.append(uri)
        else:
            dest = link["/Dest"]
            target, mode, x, y, zoom = dest
            assert isinstance(target, IndirectObject) and mode == "/XYZ"
            assert isinstance(x, NullObject) and isinstance(zoom, NullObject)
            assert isinstance(y, (NumberObject, FloatObject))
            destinations.append(dest)

assert all(any(path in url for url in links) for path in paths)
assert any("/verify/report/" in url for url in links)
assert set(links) == {origin + "/api/v1" + path for path in paths} | {origin + "/verify/report/" + code}
# The default fixture has an inline contents table, one link for each numbered section.
outline = doc.outline
assert len(destinations) == len(outline) > 0
assert len({(d[0].idnum, d[3]) for d in destinations}) == len(outline)
for i, (dest, bookmark) in enumerate(zip(destinations, outline), 1):
    index = doc.get_destination_page_number(bookmark)
    assert index is not None and 0 <= index < len(doc.pages)
    target = doc.pages[index]
    assert dest[0] == target.indirect_reference and dest[0].get_object()["/Type"] == "/Page"
    assert bookmark.typ == "/XYZ" and dest[3] == bookmark.top
    assert target.mediabox.bottom < dest[3] <= target.mediabox.top
    assert bookmark.title.startswith(f"{i:02}  ") and bookmark.title[4:].strip()
`,appOrigin,published.report_code,mediaPath,...selectedVideos.map(v=>clipPath(v.id)));
    }else {
      assert(download.buffer.toString("utf8").includes("data:image/jpeg;base64,"));
      assert(download.buffer.toString("utf8").includes(mediaPath));
      assert(selectedVideos.every(v=>download.buffer.includes(clipPath(v.id))));
      assert(!download.buffer.includes(excludedVideoId));
    }
    if(process.env.QCW_CAPTURE_REPORT_FIXTURES==="1"){
      const {mkdirSync,writeFileSync}=await import("node:fs");
      mkdirSync(".next/qc-report-review",{recursive:true});
      writeFileSync(`.next/qc-report-review/released-${item.locale}.${pdf?"pdf":"html"}`,download.buffer);
    }
  }
  const ordReady = await pool.query<{ state: string; report_published_at: Date }>(
    `SELECT state, report_published_at FROM orders WHERE id = $1`,
    [piOrderId],
  );
  assert.equal(ordReady.rows[0].state, "report_ready");
  assert(ordReady.rows[0].report_published_at);
  const orderAfterPublication = await custA.client.fetch(`/orders/${piOrderId}/send-items`);
  assert.equal(orderAfterPublication.body.order.send_items_status, "report_ready");

  const ordItem = await pool.query<{ storage_until: Date | null }>(
    `SELECT storage_until FROM warehouse_items WHERE id = $1`,
    [piOrdinaryItemId],
  );
  const bmItem = await pool.query<{ storage_until: Date | null }>(
    `SELECT storage_until FROM warehouse_items WHERE id = $1`,
    [piBenchmarkItemId],
  );
  assert(ordItem.rows[0].storage_until, "Ordinary custody item must start 15-day free storage on initial release");
  const diffDays =
    (ordItem.rows[0].storage_until.getTime() - ordReady.rows[0].report_published_at.getTime()) /
    (1000 * 60 * 60 * 24);
  assert(Math.abs(diffDays - 15) < 0.05, `Expected 15-day free storage from frozen policy snapshot, got ${diffDays}`);
  assert.equal(bmItem.rows[0].storage_until, null, "Sealed Golden Sample item must not start ordinary 15d custody timer");

  // Verify exactly ONE outbox event -> worker emits ONE notification visible to custA
  const obRows = await pool.query(`SELECT id, type FROM outbox_events WHERE type = 'report.business_published'`);
  assert.equal(obRows.rowCount, 1);
  while (await workOnce()) {}
  const custNotifs = await custA.client.fetch("/me/notifications", undefined, "GET", 200);
  const matching = (custNotifs.body.rows ?? custNotifs.body.items ?? []).filter(
    (n: any) => n.template === "report.business_published",
  );
  assert.equal(matching.length, 1);

  // 3. Re-running publish-release (fresh Idempotency-Key + concurrent call) is strictly idempotent with zero duplicate events/resets
  const firstStorageUntil = ordItem.rows[0].storage_until.toISOString();
  const [retry1, retry2] = await Promise.all([
    reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/publish-release`, {}, "POST", 200),
    reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/publish-release`, {}, "POST", 200),
  ]);
  assert.equal(retry1.body.already_published, true);
  assert.equal(retry2.body.already_published, true);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS c FROM report_publish_releases WHERE business_report_id = $1`, [piBusinessReportId])).rows[0].c, 1);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS c FROM outbox_events WHERE type = 'report.business_published'`)).rows[0].c, 1);
  assert.equal(
    (await pool.query<{ storage_until: Date }>(`SELECT storage_until FROM warehouse_items WHERE id = $1`, [piOrdinaryItemId])).rows[0].storage_until.toISOString(),
    firstStorageUntil,
  );
});

async function publishSingleLocale(terms?:Record<string,unknown>,paidDays?:number,reason?:string,partial=false) {
  const sOrderId = randomUUID();
  const publicNo=`QW55SUP${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const sLineId = randomUUID();
  const sPkgId = randomUUID();
  const sExpId = randomUUID();
  const sItemId = randomUUID();
  const sLinkId = randomUUID();
  const sTaskId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 8000, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US"}'::jsonb || $5::jsonb)`,
    [sOrderId, custA.orgId, custA.userId, publicNo,
     JSON.stringify(terms ? {storage_policy_snapshot:terms} : {})],
  );
  if (paidDays !== undefined) {
    // Archived contract inputs only. No customer-facing prices or live payment
    // gateways are used to construct the isolated historical quote.
    const cartId=randomUUID();
    await pool.query(`insert into commerce_carts (id,org_id,created_by,status) values ($1,$2,$3,'converted')`,
      [cartId,custA.orgId,custA.userId]);
    const row=await pool.query(`insert into commerce_quote_receivable_links
      (org_id,cart_id,order_id,legal_entity_id,merchant_instance_id,report_locale_set,primary_report_locale,
       amount_cents,frozen_snapshot,status,created_by)
      select $1,$2,$3,m.legal_entity_id,m.id,array['en-US'],'en-US',8000,$4::jsonb,'paid',$5
        from merchant_instances m where m.instance_code='MI-W55-ARCHIVE' and m.environment='sandbox'`,
      [custA.orgId,cartId,sOrderId,JSON.stringify({storage_policy_snapshot:{free_days:paidDays,timezone:"Asia/Shanghai"}}),custA.userId]);
    assert.equal(row.rowCount,1,"Historical quote requires the isolated merchant fixture");
  }
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [sLineId, custA.orgId, sOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Single-Locale-Tee"}'::jsonb, true)`,
    [sExpId, sLineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [sPkgId, `P55S-${sPkgId.slice(0, 5).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [sItemId, partial?`S-C03-${sItemId.slice(0,8).toUpperCase()}`:`ITM55-SUP-${sItemId.slice(0, 4)}`, custA.orgId, sPkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [sLinkId, custA.orgId, sLineId, sExpId, sItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [sTaskId, sLineId, sLinkId, tplRef.template_version_id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'body_length', 'measurement', 1, 'RECORDED', '70.0'::jsonb, 'cm', 'calibrated_tape', $4, true, $3)`,
    [randomUUID(), sTaskId, inspectorA.userId,reason??null],
  );

  const intake=partial?await addPendingLineAndSharedParcel(sOrderId,sExpId,sPkgId):null;
  const sub1 = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: sLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  const sBrId = sub1.body.business_report.id;
  for (const rj of sub1.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id);
  }
  for (const v of sub1.body.variants as Array<{ id: string }>) {
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve" }, "POST", 200);
  }
  if(partial) {
    // Even a QA-approved candidate must not enable the customer release link.
    const detail=(await custA.client.fetch(`/orders/${sOrderId}`)).body;
    assert.equal(detail.business_report_state,null);
    assert.equal((await custA.client.fetch(`/me/orders?q=${publicNo}`)).body.rows[0].business_report_state,null);
    assert.ok(!(await custA.client.fetch("/me/business-reports")).body.items.some((r:{order_id:string})=>r.order_id===sOrderId));
    await custA.client.fetch(`/me/business-reports/${sBrId}`,undefined,"GET",404);
  }
  const publication=await reviewerA.client.fetch(`/staff/reports/business/${sBrId}/publish-release`, {}, "POST", 200);
  return {sOrderId,sBrId,sItemId,publicNo,intake,release:publication.body.release};
}


async function addPendingLineAndSharedParcel(order:string,expected:string,pkg:string) {
  const nextLine=randomUUID(),otherOrder=randomUUID(),advice=randomUUID(),pending=randomUUID();
  const tracker=randomUUID(),pendingTracker=randomUUID(),tracking=`SF55${order.slice(0,8).toUpperCase()}`;
  const extraCode=`S-C03-UNBOUND-${pkg.slice(0,8).toUpperCase()}`;
  // Synthetic intake: two commissions share the first box; one unit belongs
  // to this order, one is unassigned. The second declared SKU is in transit.
  await pool.query(`insert into orders(id,org_id,created_by,public_no,state,revision,price_cents,currency,paid_at)
    values($1,$2,$3,$4,'awaiting_samples',1,8000,'USD',now())`,
    [otherOrder,custA.orgId,custA.userId,`QW55BOX${otherOrder.slice(0,8).toUpperCase()}`]);
  await pool.query(`insert into order_lines(id,org_id,order_id,offer_id,category_id,template_version_id,quantity,options,attributes)
    values ($1,$2,$3,$4,$5,$6,1,'{}','{}')`,[nextLine,custA.orgId,order,tplRef.offer_id,tplRef.category_id,tplRef.template_version_id]);
  await pool.query(`update expected_items set declared_fields=declared_fields ||
    jsonb_build_object('sku_code','C03-A','tracking_no',$2::text) where id=$1`,[expected,tracking]);
  await pool.query(`insert into expected_items(id,order_line_id,position,declared_fields,in_scope)
    values ($1,$2,1,jsonb_build_object('sku_code','C03-B','name','Pending tee','tracking_no',$3::text),true)`,
    [randomUUID(),nextLine,tracking+"B"]);
  for(const id of [advice,pending]) {
    await pool.query(`insert into package_advices(id,user_id,org_id,address_id,address_snapshot)
      select $1,$2,$3,id,'{}' from warehouse_addresses where is_default limit 1`,[id,custA.userId,custA.orgId]);
  }
  await pool.query(`insert into advice_orders(advice_id,order_id,org_id) values ($1,$2,$3),($1,$4,$3),($5,$2,$3)`,
    [advice,order,custA.orgId,otherOrder,pending]);
  await pool.query(`update packages set advice_id=$2,received_quantity=2 where id=$1`,[pkg,advice]);
  await pool.query(`insert into warehouse_items(id,code,org_id,package_id,location_id,intake_batch_id,
      identity_state,condition_state,custody_state,received_at,item_kind)
    values ($1,$2,$3,$4,$5,$6,'pending','good','stored',now(),'physical_unit')`,
    [randomUUID(),extraCode,custA.orgId,pkg,locId,randomUUID()]);
  await pool.query(`insert into tracking_records(id,org_id,direction,advice_id,package_id,carrier_code,
      tracking_norm,generation,transport_state,sync_state) values
    ($1,$2,'inbound',$3,$4,'sf',$5,1,'delivered','pending'),
    ($6,$2,'inbound',$7,null,'sf',$8,1,'in_transit','pending')`,
    [tracker,custA.orgId,advice,pkg,tracking,pendingTracker,pending,tracking+"B"]);
  return {advice,pending,tracker,pendingTracker,tracking,extraCode,otherOrder};
}

test("T55-C03: exact partial release, assigned units and active same-order parcel across customer and staff reads",async()=>{
  const {publicNo,sOrderId,sBrId,sItemId,intake}=await publishSingleLocale({free_days:15,timezone:"Asia/Shanghai"},undefined,undefined,true);
  assert.ok(intake);
  const {advice,pending,tracker,pendingTracker,tracking,extraCode,otherOrder}=intake;
  const customer=custA.client,staff=superAdmin.client;
  const c02=(await customer.fetch(`/me/orders?q=${publicNo}`)).body.rows;
  const c05=(await customer.fetch(`/orders/${sOrderId}`)).body;
  const m02=(await staff.fetch(`/staff/orders?query=${publicNo}`)).body.rows;
  const m03=(await staff.fetch(`/staff/orders/by-number/${publicNo}`)).body;
  assert.equal(c02.length,1);assert.equal(m02.length,1);
  for(const row of [c02[0],c05,m02[0],m03]) {
    assert.equal(row.business_report_state,"partial");
    assert.equal((row.order??row).public_no,publicNo);
    assert.notEqual((row.order??row).state,"report_ready");
  }
  assert.equal(c02[0].report_version,null);
  assert.equal(c05.report_version,null);
  assert.equal(c05.report_published_at,null);
  assert.equal(m03.report_published_at,null);
  assert.deepEqual([c02[0].item_count,c02[0].arrived_item_count,c02[0].identified_item_count],[2,1,1]);
  assert.deepEqual([m02[0].expected_units,m02[0].arrived_units,m02[0].identified_units],[2,1,1]);
  for(const info of [c05,m03]) {
    const summary=info.expected_lines_summary;
    assert.deepEqual([summary.expected_units_total,summary.logged_units_total,summary.identified_units_total,summary.unarrived_units_total],[2,1,1,1]);
    const unit=info.items.find((i:{item_id:string})=>i.item_id===sItemId);
    assert.deepEqual([unit.declared_fields.sku_code,unit.inbound_advice_id,unit.inbound_tracking_norm],["C03-A",advice,tracking]);
    const parcel=info.parcels.find((p:{id:string})=>p.id===advice);
    assert.deepEqual(parcel.item_codes,[unit.code]);
    assert.equal(parcel.shared_parcel,true);
    assert.ok(!JSON.stringify(summary).includes(extraCode));
  }
  const missing=c05.items.find((i:{declared_fields:{sku_code:string}})=>i.declared_fields.sku_code==="C03-B");
  assert.deepEqual([missing.item_id,missing.inbound_advice_id,missing.inbound_tracking_norm],[null,null,null]);
  const context=(await customer.fetch(`/me/parcels/${advice}/context`)).body;
  assert.ok(context.order_numbers.includes(publicNo));
  assert.equal(context.logged_items.find((item:{id:string})=>item.id===sItemId).order_no,publicNo);
  assert.deepEqual((await customer.fetch("/me/business-reports")).body.items
    .filter((r:{order_public_no:string})=>r.order_public_no===publicNo)
    .map((r:{business_report_id:string})=>r.business_report_id),[sBrId]);
  assert.equal((await customer.fetch(`/me/business-reports/${sBrId}`)).body.order_public_no,publicNo);
  await customer.fetch(`/orders/${sOrderId}/report`,undefined,"GET",404);
  const outsider=await createCustomer("cust-c03-other");
  await outsider.client.fetch(`/orders/${sOrderId}`,undefined,"GET",404);
  await outsider.client.fetch(`/me/business-reports/${sBrId}`,undefined,"GET",404);
  assert.deepEqual((await outsider.client.fetch(`/me/orders?q=${publicNo}`)).body.rows,[]);
  const exact=(order:string,a:string,id:string)=>"/staff/object-summary?kind=tracking&ref="+encodeURIComponent(`tracker:${order}:${a}:${id}`);
  assert.equal((await staff.fetch(exact(sOrderId,advice,tracker))).body.tracker.id,tracker);
  await staff.fetch(exact(sOrderId,pending,tracker),undefined,"GET",404);
  await staff.fetch(exact(otherOrder,pending,pendingTracker),undefined,"GET",404);
  await customer.fetch(exact(sOrderId,advice,tracker),undefined,"GET",403);
  assert.equal((await staff.fetch(`/staff/object-summary?kind=tracking&ref=${tracking}`)).body.tracker.id,tracker);
});

test("T55-5 (E513 · Supplemental Locale Release Preserves Storage Clock + 063 DB 55000 Triggers + Bilingual Errors)", async () => {
  // 1. Seed a single-locale (en-US) order -> publish initial_delivery -> request zh-CN supplemental -> publish supplemental without changing storage_until or report_published_at!
  const {sOrderId,sBrId,sItemId}=await publishSingleLocale({free_days:15,timezone:"Asia/Shanghai"});
  const initialDates = await pool.query<{ report_published_at: Date; storage_until: Date }>(
    `SELECT o.report_published_at, w.storage_until
     FROM orders o, warehouse_items w
     WHERE o.id = $1 AND w.id = $2`,
    [sOrderId, sItemId],
  );
  const origPublishedAt = initialDates.rows[0].report_published_at.toISOString();
  const origStorageUntil = initialDates.rows[0].storage_until.toISOString();

  // Request supplemental zh-CN locale on SAME frozen fact version (requested by superAdmin so independent reviewerA passes SoD) -> render -> QA approve -> publish supplemental_locale!
  const supp = await superAdmin.client.fetch(
    `/staff/reports/business/${sBrId}/supplement-locale`,
    { locale: "zh-CN" },
    "POST",
    201,
  );
  for (const sv of supp.body.variants as Array<{ id: string }>) {
    const enq = await inspectorA.client.fetch(`/staff/reports/variants/${sv.id}/render-jobs`, {}, "POST", 201);
    await executeReportRenderJobIsolated(enq.body.job.id);
    await reviewerA.client.fetch(`/staff/reports/variants/${sv.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, sv.id), decision: "approve" }, "POST", 200);
  }
  const suppRelease = await reviewerA.client.fetch(
    `/staff/reports/business/${sBrId}/publish-release`,
    { release_kind: "supplemental_locale", target_locales: ["zh-CN"] },
    "POST",
    200,
  );
  assert.equal(suppRelease.body.release.release_kind, "supplemental_locale");
  assert.equal(suppRelease.body.release.free_storage_until, null);

  const afterSuppDates = await pool.query<{ report_published_at: Date; storage_until: Date }>(
    `SELECT o.report_published_at, w.storage_until
     FROM orders o, warehouse_items w
     WHERE o.id = $1 AND w.id = $2`,
    [sOrderId, sItemId],
  );
  assert.equal(afterSuppDates.rows[0].report_published_at.toISOString(), origPublishedAt);
  assert.equal(afterSuppDates.rows[0].storage_until.toISOString(), origStorageUntil);

  // 2. Assert 063 PostgreSQL 55000 immutability triggers
  await assert.rejects(
    pool.query(`DELETE FROM report_publish_releases WHERE business_report_id = $1`, [sBrId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_publish_releases SET release_code = 'REL-TAMPER' WHERE business_report_id = $1`, [sBrId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM report_publish_attempts WHERE business_report_id = $1`, [sBrId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM report_qa_reviews WHERE business_report_id = $1`, [sBrId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_qa_return_items SET reason = 'tampered' WHERE business_report_id = $1`, [piBusinessReportId]),
    (err: any) => err?.code === "55000",
  );

  // 3. Bilingual error localization coverage for all Wave 55 error codes
  for (const code of [
    "REPORT_FACT_VERSION_STALE",
    "REPORT_TRANSLATION_BLOCKERS_OPEN",
    "REPORT_QA_RETURNS_OPEN",
    "REPORT_QA_DRIFT_DETECTED",
    "REPORT_LOCALE_QA_INCOMPLETE",
    "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
    "REPORT_COMPLETENESS_BLOCKED",
    "REPORT_QA_RETURN_NOT_OPEN",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_55", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_55", "zh-CN"), `Missing zh-CN for ${code}`);
  }
});

test("T55-6: Missing or conflicting storage commitments stay under review; a paid frozen quote restores its own period only", async () => {
  await pool.query(`with legal as (insert into legal_entities
    (entity_code,entity_type,public_trade_name,legal_name,jurisdiction,contact_email,service_address,status)
    values ('LE-W55-ARCHIVE','company','Test','Test Archive Co','US','test@qcw.test','Test fixture','active') returning id)
    insert into merchant_instances (instance_code,provider,environment,legal_entity_id,external_account_id,
      supported_currencies,settlement_account_masked,status)
    select 'MI-W55-ARCHIVE','stripe','sandbox',id,'acct_w55_fixture',array['USD'],'****0000','legacy_only' from legal`);
  for(const [terms,paidDays] of [[undefined,undefined],[{free_days:""},undefined],[{free_days:15},30]] as const){
    const {sOrderId,sBrId,sItemId,release}=await publishSingleLocale(terms,paidDays);
    assert.equal(release.storage_policy_snapshot.policy_source,"review_required");
    assert.equal(release.free_storage_started_at,null);
    assert.equal(release.free_storage_until,null);
    assert.deepEqual(release.free_storage_item_ids,[]);
    const replay=await reviewerA.client.fetch(`/staff/reports/business/${sBrId}/publish-release`,{}, "POST",200);
    assert.equal(replay.body.already_published,true);
    const row=(await pool.query(`select w.storage_until,
      (select count(*)::int from storage_custody_clocks c where c.warehouse_item_id=w.id) clocks,
      (select count(*)::int from audit_events a where a.action='report_storage_review_required' and a.entity_id=w.id
        and a.after->>'order_id'=$2::text) reviews from warehouse_items w where w.id=$1`,[sItemId,sOrderId])).rows[0];
    assert.deepEqual(row,{storage_until:null,clocks:0,reviews:1});
  }
  const {sItemId,release}=await publishSingleLocale(undefined,90);
  assert.equal(release.storage_policy_snapshot.policy_source,"paid_quote_snapshot");
  const clock=(await pool.query(`select c.id,c.free_window_days,c.free_started_at,c.free_until_at,s.billing_mode,s.unit_rate_cents
    from storage_custody_clocks c join storage_billing_segments s on s.clock_id=c.id
    where c.warehouse_item_id=$1 and c.initial_release_id=$2`,[sItemId,release.id])).rows[0];
  assert.equal(clock.free_window_days,90);
  assert.equal(+clock.free_until_at-+clock.free_started_at,90*86400000);
  assert.equal(clock.billing_mode,"special_manual_quote");
  assert.equal(clock.unit_rate_cents,0);
  const denied=await superAdmin.client.fetch(`/staff/storage/clocks/${clock.id}/segment`,
    {tier_code:"standard_apparel",reason:"Unapproved unit rate must stay blocked."},"POST",409);
  assert.equal(denied.body.error.code,"STORAGE_CLOCK_INVALID_STATE");
});

test("T55-7: correcting both representations of a supplemental locale is atomic and independently reviewed",async()=>{
  const {sBrId}=await publishSingleLocale({free_days:15,timezone:"Asia/Shanghai"},undefined,"From top seam to hem.");
  const path="/staff/reports/business/"+sBrId;
  const workbench=async()=>(await reviewerA.client.fetch(path+"/qa-workbench")).body;
  await superAdmin.client.fetch(path+"/supplement-locale",{locale:"zh-CN"},"POST",201);
  const before=await workbench();
  assert.equal(before.stage,"waiting");
  const en=before.variants.filter((v:any)=>v.locale==="en-US");
  const zh=before.variants.filter((v:any)=>v.locale==="zh-CN");
  assert.equal(zh.length,2);
  assert(zh.every((v:any)=>v.render_status==="pending_translation"));
  const correction="/staff/reports/variants/"+zh[0].id+"/translations";
  const payload={sync_locale:true,expected_translation_hash:zh[0].translation_snapshot_hash,
    translations:[{source_key:before.translation_sources[0].source_key,translated_text:"从顶缝量至下摆。"}]};
  await reviewerA.client.fetch(correction,{...payload,expected_translation_hash:"0".repeat(64)},"POST",409);
  await reviewerA.client.fetch(correction,{...payload,translations:[]},"POST",422);
  assert.deepEqual((await workbench()).variants.map((v:any)=>v.id),before.variants.map((v:any)=>v.id));
  const {body:changed}=await reviewerA.client.fetch(correction,payload);
  assert.equal(changed.variants.length,2);
  assert.equal(new Set(changed.variants.map((v:any)=>v.translation_snapshot_hash)).size,1);
  assert.equal(changed.render_jobs.length,2);
  const independent=await createStaff(["reviewer"],"translation-independent-w55",[whId]);
  for(const job of changed.render_jobs)await executeReportRenderJobIsolated(job.job.id);
  for(const v of changed.variants){
    assert.equal(v.locale,"zh-CN");
    assert.equal(v.requested_by,reviewerA.userId);
    const route="/staff/reports/variants/"+v.id+"/qa-review";
    const self=await reviewerA.client.fetch(route,{decision:"approve",...await inspectCandidate(reviewerA.client,v.id)},"POST",403);
    assert.equal(self.body.error.code,"REPORT_VARIANT_QA_SOD_VIOLATION");
    await independent.client.fetch(route,{decision:"approve",...await inspectCandidate(independent.client,v.id)});
  }
  const ready=await workbench();
  assert.equal(ready.locale_readiness["zh-CN"].ready_for_publish,true);
  assert.equal(ready.stage,"qa_approved");
  const pins=ready.variants.filter((v:any)=>!v.published_at).map((v:any)=>({variant_id:v.id,sha256:v.candidate_sha256}));
  const stale=await independent.client.fetch(path+"/publish-release",{expected_fact_version_id:randomUUID()},"POST",409);
  assert.equal(stale.body.error.code,"REPORT_FACT_VERSION_STALE");
  const drift=await independent.client.fetch(path+"/publish-release",{expected_candidates:[pins[0]]},"POST",409);
  assert.equal(drift.body.error.code,"REPORT_QA_DRIFT_DETECTED");
  const {body:publication}=await independent.client.fetch(path+"/publish-release",{expected_fact_version_id:ready.current_fact.id,expected_candidates:pins});
  assert.equal(publication.release.release_kind,"supplemental_locale");
  assert.equal((await workbench()).stage,"published");
  assert.deepEqual((await workbench()).variants.filter((v:any)=>v.locale==="en-US").map((v:any)=>v.published_sha256),
    en.map((v:any)=>v.published_sha256));
});

// Only an archived, pre-route read contract in a rollback transaction. No
// hardware verification, payment, production recording or release is created.
test("T55-8: audit-only, excluded and withdrawn originals cannot satisfy an M10 slot or its report link",async()=>{
  const {loadCommercialVideoEvidence,commercialVideoDeliveries}=await import("../packages/core/commercial-video");
  const {reportMediaSource}=await import("../packages/core/report-evidence");
  const db=await pool.connect();
  const item=piOrdinaryItemId, org=custA.orgId, inspector=inspectorA.userId;
  const id=randomUUID(), device=randomUUID(), station=randomUUID(), command=randomUUID(), storage=randomUUID();
  const key="w55/archived-fixture-"+id+".mp4", bytes=selectedVideos[0].bytes, digest=sha256(bytes);
  const slot={code:"m10_1",demonstration:"Inspect seam",max_duration_sec:30,min_width:320,min_height:240,
    max_size_bytes:1000000,max_clips:1,mime:"video/mp4" as const};
  try {
    await db.query("BEGIN");
    await db.query(`INSERT INTO workstations(id,warehouse_id,station_code,station_type,name_zh,name_en)
      VALUES ($1,$2,'TEST-RP55','B_inspection_shoot','试验工位','Test station')`,[station,whId]);
    await db.query(`INSERT INTO warehouse_devices(id,device_code,warehouse_id,workstation_id,device_role,
      ownership_type,hardware_fingerprint_hash,approval_status)
      VALUES ($1,'TEST-CAM55',$2,$3,'camera','warehouse_owned',$4,'preregistered')`,[device,whId,station,sha256(device)]);
    await db.query(`INSERT INTO capture_commands(id,command_key,source_type,capture_mode,command_status,evidence_purpose,
      org_id,order_id,warehouse_item_id,inspection_task_id,execution_generation,checkpoint_code,frozen_business_snapshot,
      warehouse_id,workstation_id,device_id,device_auth_generation,command_issuer_user_id,capture_responsible_user_id)
      SELECT $1,'TEST-V55','pc_remote_mobile','video','captured','inspection_shot',$2,$3,$4,t.id,t.execution_generation,
        'm10_1',$5,t.warehouse_id,$6,$7,1,$8,$8 FROM inspection_tasks t WHERE t.id=$9`,
      [command,org,piOrderId,item,{commercial_video:slot},station,device,inspector,piTask1Id]);
    s3Store.set(BUCKET+"/"+key,{...s3Store.get(BUCKET+"/"+selectedVideos[0].key)!});
    await db.query(`INSERT INTO storage_objects(id,storage_provider_key,bucket,object_key,org_id,owner_user_id,purpose,
        visibility,declared_mime,detected_mime,size_bytes,expected_sha256,verified_sha256,status,is_immutable,created_by,verified_at)
      VALUES ($1,'w55-test-s3',$2,$3,$4,$5,'inspection_shot','private','video/mp4','video/mp4',$6,$7,$7,'ready',true,$5,now())`,
      [storage,BUCKET,key,org,inspector,bytes.length,digest]);
    await db.query(`INSERT INTO media_evidence_records(id,capture_key,command_id,original_object_id,source_type,
      source_trust_level,evidence_purpose,media_kind,warehouse_id,workstation_id,device_id,device_auth_generation,
      uploader_user_id,actual_captured_at,time_source,original_mime,original_size_bytes,original_sha256,
      processing_state,original_ready,is_business_evidence)
      VALUES ($1,'TEST-CLIP55',$2,$3,'pc_remote_mobile','system_captured','inspection_shot','video',$4,$5,$6,
        1,$7,now(),'device_monotonic_calibrated','video/mp4',$8,$9,'ready',true,true)`,
      [id,command,storage,whId,station,device,inspector,bytes.length,digest]);
    await db.query(`INSERT INTO media_processing_jobs(evidence_id,job_type,idempotency_key,status,result_meta)
      VALUES ($1,'video_probe_poster','TEST-CLIP55','completed',$2)`,
      [id,{measured_video_duration_ms:1500,width:320,height:240,original_preserved:true}]);
    const link=(role:string)=>db.query(`INSERT INTO media_evidence_links(evidence_id,entity_type,entity_id,link_role,org_id,linked_by)
      VALUES ($1,'inspection_task',$2,$3,$4,$5)`,[id,piTask1Id,role,org,inspector]);
    const deliveries=async()=>commercialVideoDeliveries([slot],await loadCommercialVideoEvidence(db,[piTask1Id]));
    const read=()=>reportMediaSource(db,org,piOrderId,{evidence_id:id,media_kind:"video",original_sha256:digest},"download");
    async function excluded() {
      assert.deepEqual(await deliveries(),[]);
      await assert.rejects(read(),{code:"NOT_FOUND"});
    }
    await link("audit_reference");
    await excluded();
    await link("primary_capture");
    assert.equal((await deliveries())[0]?.evidence_id,id);
    assert.equal((await read()).objectId,storage);
    await db.query("SAVEPOINT eligible");
    for(const reason of ["unselected_reshoot","quarantined_mistake","device_test","customer_attachment"]) {
      await db.query("UPDATE media_evidence_records SET retention_class=$2 WHERE id=$1",[id,reason]);
      await excluded();
      await db.query("ROLLBACK TO SAVEPOINT eligible");
    }
    await link("report_citation");
    await db.query("UPDATE media_evidence_links SET status='revoked' WHERE evidence_id=$1 AND link_role='report_citation'",[id]);
    await excluded();
  } finally {
    await db.query("ROLLBACK");
    db.release();
    s3Store.delete(BUCKET+"/"+key);
  }
});
