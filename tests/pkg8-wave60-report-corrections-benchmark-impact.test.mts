import { inspectCandidate } from "./_helpers/review-rendered-candidate";
import assert from "node:assert/strict";
import sharp from "sharp";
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
const { S3CompatibleStorageProvider, canonicalizeQuery } = await import("../packages/core/object-storage");
const { getRuntimeObjectStorageProvider, registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { executeReportRenderJobIsolated } = await import("../packages/core/report-renderer");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

const ACCESS_KEY = "QCWW60TESTKEY";
const SECRET_KEY = "qcw-w60-report-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w60-reports";
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();

function verifySigV4W60(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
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

let failNextThumbnail=false;
let conditionalConflicts=0;
const pausedWrites:Array<{key:string;entered:()=>void;resume:Promise<void>}>=[];
function pauseNextPut(key:string) {
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  pausedWrites.push({key,entered:entered.resolve,resume:resume.promise});
  return {reached:entered.promise,release:resume.resolve};
}
const s3Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  const payload = Buffer.concat(chunks);
  const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!verifySigV4W60(req, fullUrl, payload)) {
    res.writeHead(403);
    res.end("SignatureDoesNotMatch");
    return;
  }
  const key = decodeURIComponent(fullUrl.pathname.replace(/^\/+/, ""));
  if (req.method === "PUT") {
    if(failNextThumbnail && key.endsWith("/thumbnail")) {
      failNextThumbnail=false;res.writeHead(503);res.end("Simulated thumbnail failure");return;
    }
    if(key.includes("/report_reinspection_photo/")) {
      if(req.headers["if-none-match"]!=="*" || !req.headers.authorization?.includes("if-none-match")) {
        res.writeHead(400);res.end("Missing signed creation precondition");return;
      }
      if(pausedWrites[0]?.key===key) {
        const pause=pausedWrites.shift()!;
        pause.entered();
        await pause.resume;
      }
      if(s3Store.has(key)) {
        conditionalConflicts++;
        res.writeHead(412);res.end("Already exists");return;
      }
    }
    const etag = `"${createHash("md5").update(payload).digest("hex")}"`;
    const versionId = `v-${randomUUID().slice(0, 8)}`;
    s3Store.set(key, {
      body: payload,
      contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
      etag,
      versionId,
    });
    res.writeHead(200, { ETag: etag, "x-amz-version-id": versionId });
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
      "Content-Length": String(obj.body.length),
      "Content-Type": obj.contentType,
      ETag: obj.etag,
      "x-amz-version-id": obj.versionId,
    });
    res.end();
    return;
  }
  if (req.method === "GET") {
    const obj = s3Store.get(key);
    if (!obj) {
      res.writeHead(404);
      res.end("NoSuchKey");
      return;
    }
    res.writeHead(200, {
      "Content-Length": String(obj.body.length),
      "Content-Type": obj.contentType,
      ETag: obj.etag,
      "x-amz-version-id": obj.versionId,
    });
    res.end(obj.body);
    return;
  }
  res.writeHead(405);
  res.end();
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

class Client {
  jar = new Map<string, string>();
  cookieHeader() {
    return Array.from(this.jar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
  async fetchRaw(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": Buffer.isBuffer(body)?"image/jpeg":"application/json" } : {}),
        ...(this.jar.size ? { cookie: this.cookieHeader() } : {}),
        ...(method === "GET" || !csrf ? {} : { "x-csrf-token": csrf }),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin: appOrigin,
      },
      body: body === undefined ? undefined : Buffer.isBuffer(body)?new Uint8Array(body):JSON.stringify(body),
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
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 500)})`);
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

async function createStaff(roles: string[], prefix: string, allowedWarehouses?: string[], withMfa = true) {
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
      [userId, `EMP60-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email, withMfa);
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
    [orgId, userId, `RCW60${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let reviewerBNoMfa: Awaited<ReturnType<typeof createStaff>>;
let reviewerWh2Only: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let wh1Id: string;
let wh2Id: string;
let loc1Id: string;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

async function createAndPublishOrderReport(args: {
  orgId: string;
  userId: string;
  custodyState: "stored" | "outbound";
  tag: string;
  attachTo?: string;
  secondPoint?: boolean;
}) {
  const orderId = args.attachTo ?? randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const expId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  const taskId = randomUUID();
  const resultId = randomUUID();

  if (!args.attachTo) await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 9900, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US","storage_policy_snapshot":{"free_days":15,"timezone":"Asia/Shanghai","policy_version":"2026-w60"}}'::jsonb)`,
    [orderId, args.orgId, args.userId, `QW60${args.tag}${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, args.orgId, orderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, $3::jsonb, true)`,
    [expId, lineId, JSON.stringify({ name: `Sample-${args.tag}` })],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P60-${pkgId.slice(0, 6).toUpperCase()}`, args.orgId, wh1Id, loc1Id, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', $7, now(), 'physical_unit')`,
    [itemId, `ITM60-${itemId.slice(0, 5)}`, args.orgId, pkgId, args.custodyState === "stored" ? loc1Id : null, randomUUID(), args.custodyState],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, args.orgId, lineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements','visual']::text[])`,
    [taskId, lineId, linkId, tplRef.template_version_id, wh1Id, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '54.2'::jsonb, 'cm', 'calibrated_tape', 'Initial measurement', true, $3)`,
    [resultId, taskId, inspectorA.userId],
  );

  if(args.secondPoint) await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1,$2,'sleeve_width','measurement',1,'RECORDED','22.5'::jsonb,'cm','calibrated_tape','Second original point',true,$3)`,
    [randomUUID(),taskId,inspectorA.userId]);
  // Use stored status temporarily so publish_release gate sees item in storage if outbound fixture requested later
  if (args.custodyState === "outbound") {
    await pool.query(`UPDATE warehouse_items SET custody_state = 'stored', location_id = $2 WHERE id = $1`, [itemId, loc1Id]);
  }

  const submitted = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: lineId, report_kind: "product_inspection", notes: `Submit ${args.tag}` },
    "POST",
    201,
  );
  const reportId = String(submitted.body.business_report.id);
  const reportCode = String(submitted.body.business_report.report_code);

  for (const rj of submitted.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: `worker:w60-${args.tag}` });
  }
  const variantsRes = await inspectorA.client.fetch(`/staff/reports/business/${reportId}`);
  for (const v of variantsRes.body.variants as Array<{ id: string }>) {
    await reviewerA.client.fetch(
      `/staff/reports/variants/${v.id}/qa-review`,
      { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: `QA approved ${args.tag}` },
      "POST",
      200,
    );
  }
  const pubRes = await reviewerA.client.fetch(
    `/staff/reports/business/${reportId}/publish-release`,
    { release_kind: "initial_delivery", notes: `Publish ${args.tag}` },
    "POST",
    200,
  );
  const v1PdfSha = (pubRes.body.release.published_variants_manifest as Array<{ locale: string; artifact_kind: string; sha256: string }>).find(
    (m) => m.locale === "en-US" && m.artifact_kind === "pdf",
  )!.sha256;

  if (args.custodyState === "outbound") {
    await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound', location_id = NULL WHERE id = $1`, [itemId]);
  }

  return {
    orderId,
    lineId,
    itemId,
    taskId,
    resultId,
    reportId,
    reportCode,
    v1ReleaseId: String(pubRes.body.release.id),
    v1ReleaseCode: String(pubRes.body.release.release_code),
    v1PdfSha,
  };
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
      providerKey: "w60-test-s3",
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

  wh1Id = randomUUID();
  wh2Id = randomUUID();
  loc1Id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳60主仓', 'Shenzhen W60 Primary Hub', 'active', true, true, true, true),
            ($3, $4, '杭州60副仓', 'Hangzhou W60 Secondary Hub', 'active', true, true, true, true)`,
    [wh1Id, `WH60A-${wh1Id.slice(0, 4)}`, wh2Id, `WH60B-${wh2Id.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [loc1Id, `LOC60-${loc1Id.slice(0, 4)}`, wh1Id],
  );

  superAdmin = await createStaff(["super_admin"], "sa-221", [wh1Id, wh2Id], true);
  tplAdmin = await createStaff(["template_admin"], "tpla-221", [wh1Id], true);
  reviewerA = await createStaff(["reviewer"], "revA-221", [wh1Id], true);
  reviewerBNoMfa = await createStaff(["reviewer"], "revB-221", [wh1Id], false);
  reviewerWh2Only = await createStaff(["reviewer"], "revWh2-221", [wh2Id], true);
  inspectorA = await createStaff(["inspector"], "inspA-221", [wh1Id], true);
  custA = await createCustomer("custA-221");
  custB = await createCustomer("custB-221");

  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }
});

after(async () => {
  await pool.end();
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
});

test("T60-1: Open platform-error correction case, SoD/MFA revocation, share & download blocking, $0 rework, and external recall disclaimer", async () => {
  const ordA = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "T1A" });
  const unrelatedOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "UNREL" });

  // Create active share link for Recipient X before correction
  const shareRes = await custA.client.fetch(
    `/me/business-reports/${ordA.reportId}/shares`,
    { allowed_locales: ["en-US"], allow_pdf_download: true, recipient_label: "Buyer QA Team", ttl_hours: 168 },
    "POST",
    201,
  );
  const shareToken = String(shareRes.body.token);

  // Verify initial storage clock exists and is free_active
  const clockBefore = (
    await pool.query<{ id: string; status: string; free_until_at: string }>(
      `SELECT id, status, free_until_at::text FROM storage_custody_clocks WHERE warehouse_item_id = $1 LIMIT 1`,
      [ordA.itemId],
    )
  ).rows[0];
  assert(clockBefore, "Expected publish-release to start post_report_free storage clock");
  assert.equal(clockBefore.status, "free_active");

  // Open correction case (platform_error -> $0 rework + clock pause + share revoked + under_revision override + order_blocks freeze on ordA ONLY)
  const opened = await inspectorA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: ordA.reportId,
      correction_kind: "major_factual_error",
      severity: "critical",
      responsibility: "platform_error",
      reason: "Measured chest width unit misread during report compilation. Internal: fixture-opener@example.invalid",
      scope_summary: "Impacts chest_width row only; sample physically held in warehouse. Contact fixture-scope@example.invalid",
    },
    "POST",
    201,
  );
  const cCase = opened.body.case;
  const caseId = String(cCase.id);
  assert.equal(cCase.physical_custody_at_open, "in_warehouse");
  assert.equal(cCase.status, "open");
  assert(cCase.rework_obligation_id, "Platform error correction must create $0 rework obligation");
  assert.deepEqual(cCase.frozen_item_ids, [ordA.itemId]);
  assert(cCase.paused_clock_ids.includes(clockBefore.id), "Expected active storage clock to be paused");

  const guest = new Client();
  const verifyPath = `/public/reports/verify/${encodeURIComponent(ordA.reportCode)}?channel=public_qr`;
  const publicReview = (await guest.fetch(verifyPath)).body;
  assert.equal(publicReview.revision_in_progress, true);
  assert.match(publicReview.correction_notice_en, /review is in progress/i);
  assert.match(publicReview.correction_notice_zh, /复核/);
  const summary = (await custA.client.fetch(`/me/business-reports/${ordA.reportId}`)).body.correction_summary;
  const history = (await custA.client.fetch(`/me/business-reports/${ordA.reportId}/corrections`)).body.items;
  assert.equal(summary.case_code, cCase.case_code);
  assert.equal(history[0].correction_kind, "major_factual_error");
  assert.doesNotMatch(JSON.stringify([publicReview, summary, history]), /@example\.invalid/);
  const staffView = (await reviewerA.client.fetch(`/staff/reports/corrections/${caseId}`)).body;
  assert.equal(staffView.case.reason, cCase.reason);
  assert.match(staffView.case.scope_summary, /fixture-scope@example\.invalid/);

  // Verify $0 rework obligation row
  const oblRow = (
    await pool.query<{ amount_cents: number; rework_zero_fee: boolean; state: string }>(
      `SELECT amount_cents, rework_zero_fee, state FROM receivable_obligations WHERE id = $1`,
      [cCase.rework_obligation_id],
    )
  ).rows[0]!;
  assert.equal(oblRow.amount_cents, 0);
  assert.equal(oblRow.rework_zero_fee, true);
  assert.equal(oblRow.state, "paid");

  // Verify order_blocks only on ordA, NEVER on unrelatedOrd
  const blocksA = (await pool.query(`SELECT reason FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`, [ordA.orderId])).rows;
  const blocksUnrel = (await pool.query(`SELECT reason FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`, [unrelatedOrd.orderId])).rows;
  assert.equal(blocksA.length, 1);
  assert.equal(blocksA[0].reason, "report_correction_freeze");
  assert.equal(blocksUnrel.length, 0);

  // Verify storage clock paused
  const clockPaused = (
    await pool.query<{ status: string }>(`SELECT status FROM storage_custody_clocks WHERE id = $1`, [clockBefore.id])
  ).rows[0]!;
  assert.equal(clockPaused.status, "paused_platform");

  // Minting a new share while under_revision must be blocked with 409 REPORT_RELEASE_UNDER_REVISION
  const underRevShareBlocked = await custA.client.fetch(
    `/me/business-reports/${ordA.reportId}/shares`,
    { allowed_locales: ["en-US"], recipient_label: "Sneaky share" },
    "POST",
    409,
  );
  assert.equal(underRevShareBlocked.body.error.code, "REPORT_RELEASE_UNDER_REVISION");

  // SoD check: inspectorA (opener) cannot self-approve revocation
  const sodFail = await inspectorA.client.fetch(`/staff/reports/corrections/${caseId}/revoke`, { reason: "Self revoke attempt" }, "POST", 403);
  assert.equal(sodFail.body.error.code, "FORBIDDEN");

  // Give inspectorA qc.qa_approve temporarily or test another opener vs same opener holding reviewer role:
  // Re-open or test MFA check with reviewerBNoMfa -> 403 / 401 MFA required
  const noMfaFail = await reviewerBNoMfa.client.fetch(`/staff/reports/corrections/${caseId}/revoke`, { reason: "No MFA" }, "POST", 403);
  assert(noMfaFail.body.error.code);

  // Add reviewer role to inspectorA just to verify explicit REPORT_CORRECTION_SOD_VIOLATION guard!
  await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, 'reviewer') ON CONFLICT DO NOTHING`, [inspectorA.userId]);
  const selfSodRes = await inspectorA.client.fetch(`/staff/reports/corrections/${caseId}/revoke`, { reason: "Self QA revoke" }, "POST", 403);
  assert.equal(selfSodRes.body.error.code, "REPORT_CORRECTION_SOD_VIOLATION");

  // Independent reviewerA (with MFA) approves revocation
  const revoked = await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/revoke`,
    { reason: "Independent QA confirmed measurement error; release v1 revoked. From fixture-reviewer@example.invalid" },
    "POST",
    200,
  );
  assert.equal(revoked.body.case.status, "revoked");
  assert.equal(revoked.body.case.revoked_approved_by, reviewerA.userId);
  assert(
    revoked.body.notifications.some((n: { external_recall_disclaimer: string }) =>
      n.external_recall_disclaimer.includes("cannot be recalled remotely"),
    ),
  );

  // Duplicate revoke must fail cleanly with 409 REPORT_ALREADY_REVOKED
  const dupRevoke = await reviewerA.client.fetch(`/staff/reports/corrections/${caseId}/revoke`, { reason: "Duplicate" }, "POST", 409);
  assert.equal(dupRevoke.body.error.code, "REPORT_ALREADY_REVOKED");

  // Public QR verify must reflect status = "revoked" + external recall disclaimer
  const verifyRes = await custA.client.fetch(`/public/reports/verify/${encodeURIComponent(ordA.reportCode)}?channel=public_qr`, undefined, "GET", 200);
  assert.equal(verifyRes.body.status, "revoked");
  assert(verifyRes.body.external_recall_disclaimer_en.includes("cannot be recalled remotely"));

  const guestRevoked = (await guest.fetch(verifyPath)).body;
  assert.equal(guestRevoked.status, "revoked");
  assert.match(guestRevoked.correction_notice_zh, /撤销/);
  assert.doesNotMatch(JSON.stringify([verifyRes.body,guestRevoked]), /@example\.invalid/);
  assert(revoked.body.overrides.some((r: {reason:string})=>r.reason.includes("fixture-reviewer@example.invalid")));

  // Share endpoint & customer artifact download must reject revoked release with 409 REPORT_RELEASE_REVOKED
  const shareReadBlocked = await custA.client.fetch(`/public/business-report-shares/${encodeURIComponent(shareToken)}`, undefined, "GET", 409);
  assert.equal(shareReadBlocked.body.error.code, "REPORT_RELEASE_REVOKED");
  const dlBlocked = await custA.client.fetch(`/me/business-reports/${ordA.reportId}/file?locale=en-US&format=pdf&release_id=${ordA.v1ReleaseId}`, undefined, "GET", 409);
  assert.equal(dlBlocked.body.error.code, "REPORT_RELEASE_REVOKED");
  const csvBlocked = await custA.client.fetch(`/me/business-reports/${ordA.reportId}/export.csv`, undefined, "GET", 409);
  assert.equal(csvBlocked.body.error.code, "REPORT_RELEASE_REVOKED");
  const mintRevokedShareBlocked = await custA.client.fetch(
    `/me/business-reports/${ordA.reportId}/shares`,
    { allowed_locales: ["en-US"], recipient_label: "Blocked revoked share" },
    "POST",
    409,
  );
  assert.equal(mintRevokedShareBlocked.body.error.code, "REPORT_RELEASE_REVOKED");

  // Publish v2 amendment on revoked ordA & complete correction case -> v1 MUST STAY PERMANENTLY REVOKED while v2 becomes valid_current!
  await pool.query(`UPDATE inspection_results SET typed_value = '55.0'::jsonb, reason = 'Fixed unit typo' WHERE id = $1`, [ordA.resultId]);
  const ordASubmitV2 = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: ordA.lineId, report_kind: "product_inspection", force_refreeze: true, notes: "OrdA v2 fix" },
    "POST",
    201,
  );
  for (const rj of ordASubmitV2.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w60-orda-v2" });
  }
  const ordAFacts = await inspectorA.client.fetch(`/staff/reports/business/${ordA.reportId}`);
  const ordAV2Variants = (ordAFacts.body.variants as Array<{ id: string; fact_version_id: string }>).filter(
    (v) => v.fact_version_id === String(ordASubmitV2.body.fact_version.id),
  );
  for (const v of ordAV2Variants) {
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", comment: "Approve OrdA v2" }, "POST", 200);
  }
  const ordAPubV2 = await reviewerA.client.fetch(
    `/staff/reports/business/${ordA.reportId}/publish-release`,
    { release_kind: "amendment", notes: "Publish OrdA v2 after v1 revoke" },
    "POST",
    200,
  );
  const ordAV2ReleaseId = String(ordAPubV2.body.release.id);
  const ordAV2PdfSha = (ordAPubV2.body.release.published_variants_manifest as Array<{ locale: string; artifact_kind: string; sha256: string }>).find(
    (m) => m.locale === "en-US" && m.artifact_kind === "pdf",
  )!.sha256;
  await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/complete-revision`,
    { new_release_id: ordAV2ReleaseId, resolution_note: "Replaced revoked v1 with v2" },
    "POST",
    200,
  );
  // v1 PDF hash MUST still verify as revoked (never flipped back to valid_superseded), and v1 download still 409!
  const verifyRevokedAfterV2 = await custA.client.fetch(
    `/public/reports/verify/${encodeURIComponent(ordA.reportCode)}?pdf_sha256=${ordA.v1PdfSha}`,
  );
  assert.equal(verifyRevokedAfterV2.body.status, "revoked");
  await custA.client.fetch(`/me/business-reports/${ordA.reportId}/file?locale=en-US&format=pdf&release_id=${ordA.v1ReleaseId}`, undefined, "GET", 409);
  const verifyCurrentV2 = await custA.client.fetch(
    `/public/reports/verify/${encodeURIComponent(ordA.reportCode)}?pdf_sha256=${ordAV2PdfSha}`,
  );
  assert.equal(verifyCurrentV2.body.status, "valid_current");

  // Outbox events recorded for report.correction_opened & report.revoked
  const outboxTypes = (
    await pool.query<{ type: string }>(`SELECT type FROM outbox_events WHERE payload->>'case_id' = $1 ORDER BY id ASC`, [caseId])
  ).rows.map((r) => r.type);
  assert.deepEqual(outboxTypes, ["report.correction_opened", "report.revoked"]);
});

test("T60-2: Benchmark automatic freeze on correction, referencing order impact, callout block, and MFA restore/retire decisions", async () => {
  const benchOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "BNCH" });
  const refOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "REFO" });

  // Seed an active golden_sample_benchmark linked to benchOrd and referenced by refOrd via golden_sample_callout_events
  const benchId = randomUUID();
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, vault_location_id,
       category_slug, version, state, seal_code, archived_measurement_spec_hash, measurement_snapshot,
       proposed_by, qa_approved_by, qa_approved_at, sealed_by, sealed_at,
       custody_contract_id, custody_receivable_settled
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8,
       'apparel-knit', 1, 'active', $9, $10, '{}'::jsonb,
       $11, $12, now(), $11, now(),
       'GCON-W60-1', true
     )`,
    [
      benchId,
      `GSB-W60-${benchId.slice(0, 5)}`,
      custA.orgId,
      benchOrd.itemId,
      benchOrd.orderId,
      benchOrd.taskId,
      wh1Id,
      loc1Id,
      `SEAL60-${benchId.slice(0, 6)}`,
      sha256("w60-spec"),
      inspectorA.userId,
      reviewerA.userId,
    ],
  );
  await pool.query(
    `INSERT INTO golden_sample_callout_events (
       benchmark_id, org_id, warehouse_id, task_id, event_type, note, actor_id
     ) VALUES ($1, $2, $3, $4, 'callout_checked_out', 'Referenced for W60 batch', $5)`,
    [benchId, custA.orgId, wh1Id, refOrd.taskId, inspectorA.userId],
  );

  // Open correction on benchOrd -> automatically freezes benchId and captures refOrd + refOrd report!
  const opened = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: benchOrd.reportId,
      correction_kind: "wrong_identity_binding",
      severity: "major",
      responsibility: "external_change",
      reason: "Supplier changed fabric lot after sealing golden sample",
    },
    "POST",
    201,
  );
  const caseId = String(opened.body.case.id);
  assert.deepEqual(opened.body.case.frozen_benchmark_ids, [benchId]);
  assert.equal(opened.body.benchmark_impacts.length, 1);
  const impact = opened.body.benchmark_impacts[0];
  assert.equal(impact.action_taken, "frozen");
  assert(impact.referencing_order_ids.includes(refOrd.orderId), "Expected referencing_order_ids to include refOrd.orderId");
  assert(impact.referencing_report_ids.includes(refOrd.reportId), "Expected referencing_report_ids to include refOrd.reportId");

  // Trying to call out the frozen benchmark fails with 409 BENCHMARK_FROZEN_BY_CORRECTION
  const calloutBlocked = await inspectorA.client.fetch(
    `/staff/golden-samples/${benchId}/callout`,
    { task_id: refOrd.taskId, note: "Callout should be blocked while frozen by correction" },
    "POST",
    409,
  );
  assert.equal(calloutBlocked.body.error.code, "BENCHMARK_FROZEN_BY_CORRECTION");

  // MFA-protected restore returns benchmark to active state
  const restored = await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/benchmarks/${impact.id}/resolve`,
    { decision: "restore", resolution_note: "Verified original physical benchmark measurements intact" },
    "POST",
    200,
  );
  assert.equal(restored.body.benchmark_impacts[0].action_taken, "restored");
  assert.equal(restored.body.benchmark_impacts[0].current_benchmark_state, "active");

  // Multi-case overlapping freeze on an active benchmark must preserve original 'active' state when both restore!
  const overlapCase1 = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: benchOrd.reportId,
      correction_kind: "major_factual_error",
      severity: "major",
      responsibility: "platform_error",
      reason: "Overlap freeze case 1 on active benchmark",
    },
    "POST",
    201,
  );
  const overlapCase2 = await inspectorA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: benchOrd.reportId,
      correction_kind: "editorial_errata",
      severity: "minor",
      responsibility: "external_change",
      reason: "Overlap freeze case 2 on same already-frozen benchmark",
    },
    "POST",
    201,
  );
  const impOverlap1 = overlapCase1.body.benchmark_impacts[0];
  const impOverlap2 = overlapCase2.body.benchmark_impacts[0];
  assert.equal(impOverlap1.previous_benchmark_state, "active");
  assert.equal(impOverlap2.previous_benchmark_state, "active");
  // Restoring case 1 keeps benchmark frozen while case 2 is still open; restoring case 2 returns it to 'active' (NOT 'sealed')!
  const resOverlap1 = await reviewerA.client.fetch(
    `/staff/reports/corrections/${overlapCase1.body.case.id}/benchmarks/${impOverlap1.id}/resolve`,
    { decision: "restore", resolution_note: "Case 1 cleared" },
    "POST",
    200,
  );
  assert.equal(resOverlap1.body.benchmark_impacts[0].current_benchmark_state, "frozen");
  const resOverlap2 = await reviewerA.client.fetch(
    `/staff/reports/corrections/${overlapCase2.body.case.id}/benchmarks/${impOverlap2.id}/resolve`,
    { decision: "restore", resolution_note: "Case 2 cleared; restore active" },
    "POST",
    200,
  );
  assert.equal(resOverlap2.body.benchmark_impacts[0].current_benchmark_state, "active");

  // Second correction case retiring the benchmark permanently
  const opened2 = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: benchOrd.reportId,
      correction_kind: "reinspection_required",
      severity: "critical",
      responsibility: "customer_requested",
      reason: "Customer retired SKU golden reference permanently",
    },
    "POST",
    201,
  );
  const impact2 = opened2.body.benchmark_impacts[0];
  const retired = await reviewerA.client.fetch(
    `/staff/reports/corrections/${opened2.body.case.id}/benchmarks/${impact2.id}/resolve`,
    { decision: "retire", resolution_note: "Benchmark permanently retired per QA & customer alignment" },
    "POST",
    200,
  );
  assert.equal(retired.body.benchmark_impacts[0].action_taken, "retired");
  assert.equal(retired.body.benchmark_impacts[0].current_benchmark_state, "retired");
});

test("T60-3: Complete correction with amendment release, unblock order, resume storage clock without 15-day reset, and QR valid_superseded", async () => {
  const revOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "REV" });
  const initialClock = (
    await pool.query<{ id: string; free_until_at: string }>(
      `SELECT id, free_until_at::text FROM storage_custody_clocks WHERE warehouse_item_id = $1 LIMIT 1`,
      [revOrd.itemId],
    )
  ).rows[0]!;
  const initialFreeMs = new Date(initialClock.free_until_at).getTime();

  const supportWorker = await createStaff(["support"], "support-w60", [wh1Id], true);
  const support = supportWorker.client;
  const originalTicket=(await custA.client.fetch("/me/support/cases",{
    order_id:revOrd.orderId,item_id:revOrd.itemId,report_id:revOrd.reportId,taxonomy_code:"inspection_retest",
    subject:"Please check the chest width", message:"Could the original sample be measured again?",
  },"POST",201)).body;
  const originalDesk="/staff/support/tickets/"+originalTicket.id;
  const ticketEvents="/staff/tickets/"+originalTicket.id+"/events";
  const active=async()=>(await support.fetch(originalDesk)).body;
  await support.fetch(ticketEvents,{kind:"claim",revision:(await active()).revision});
  const resultInput={source_locale:"en-US",target_locale:"en-US",confirm_high_risk:true,review_result:true};
  const priorResult=(await support.fetch(originalDesk+"/reply-translated",{
    ...resultInput,revision:(await active()).revision,
    source_body:"We verified the original report entry. No repeat measurement has been taken yet.",
  },"POST",201)).body;
  assert.equal((await active()).review_result_event_id,priorResult.event_id);
  const requested=(await support.fetch(originalDesk+"/collaborations",{
    collab_type:"reinspection_retest",business_report_id:revOrd.reportId,affected_release_id:revOrd.v1ReleaseId,
    correction_kind:"major_factual_error",severity:"major",responsibility:"platform_error",
    assigned_role:"reviewer",due_at:new Date(Date.now()+86400_000).toISOString(),
    title:"Correcting chest_width measurement from 54.2 to 54.8 cm",
    instructions:"Verify the original item and frozen readings before approving repeat measurement.",
  },"POST",201)).body;
  const caseId=String(requested.linked_entity_id);
  const workProgress=async()=>(await support.fetch(originalDesk)).body.collaborations.find((c:any)=>c.id===requested.id).reinspection;
  assert.equal((await workProgress()).stage,"approval_required");
  const earlyResult=async()=>{
    const pending=await active();
    assert.equal(pending.review_result_pending,true);
    assert.equal(pending.review_result_event_id,null);
    assert.equal(pending.assignee_id,supportWorker.userId);
    await support.fetch(originalDesk+"/reply-translated",{...resultInput,revision:pending.revision,
      source_body:"The visit has finished."},"POST",409);
    await support.fetch(ticketEvents,{kind:"resolve",revision:pending.revision,body:"Not final yet."},"POST",409);
  };
  await earlyResult();
  assert.deepEqual((await workProgress()).jobs,[]);
  const noAccess=(await createStaff(["support"],"support-b60",[wh2Id],true)).client;
  assert.equal((await noAccess.fetch(originalDesk)).body.collaborations[0].reinspection,null);

  // Backdate paused_started_at by 120 seconds so elapsed pause is deterministic (>0s and <<15 days)
  await pool.query(`UPDATE storage_custody_clocks SET paused_started_at = now() - interval '120 seconds' WHERE id = $1`, [initialClock.id]);

  // Physical re-inspection succeeds while item is in warehouse
  const operator=await createStaff(["inspector"],"reinspect-60",[wh1Id],true);
  const reinspRes = await operator.client.fetch(`/staff/reports/corrections/${caseId}/reinspection/start`, { note: "Rechecking item in bay A" }, "POST", 200);
  assert.equal(reinspRes.body.case.status, "reinspection_in_progress");

  // Signed provenance, actual dispatch, real workbench and a new private original.
  // Never write the prior result, report, work state or decision from a fixture.
  const authPath = `/staff/reports/corrections/${caseId}/reinspection/start`;
  const approver = await createStaff(["reviewer","inspector"], "risk-rev60", [wh1Id], true);
  const otherInspector = await createStaff(["inspector"], "wrong-warehouse60", [wh2Id], true);
  await operator.client.fetch(authPath, { authorize: true }, "POST", 403);
  await reviewerWh2Only.client.fetch(authPath, { authorize: true }, "POST", 403);
  const [firstApproval,concurrentApproval]=await Promise.all([
    approver.client.fetch(authPath,{authorize:true}),approver.client.fetch(authPath,{authorize:true}),
  ]);
  const approval=firstApproval.body;
  assert.deepEqual(concurrentApproval.body.reinspection.jobs,approval.reinspection.jobs);
  assert.equal(approval.reinspection.jobs.length, 1);
  const jobId = approval.reinspection.jobs[0].id;
  assert.notEqual(jobId, revOrd.taskId);
  assert.equal((await workProgress()).jobs[0].state, "READY");
  await assert.rejects(pool.query(`insert into inspection_tasks (order_line_id,template_version_id,warehouse_id,assignment_id,state)
    select order_line_id,template_version_id,warehouse_id,assignment_id,'READY' from inspection_tasks where id=$1`,
    [revOrd.taskId]), (e:{code:string;constraint:string})=>e.code==="23505"&&e.constraint==="one_active_task_item");
  assert.equal((await approver.client.fetch(authPath, {authorize:true})).body.reinspection.jobs[0].id, jobId);
  const notices = (await pool.query(`select nr.recipient_user_id,nr.cta_path from notification_recipients nr
    join notification_masters n on nr.notification_id=n.id where n.event_type='task.reinspection_ready'
    and n.entity_id=$1`,[jobId])).rows;
  assert.equal(notices.filter(n=>n.recipient_user_id===inspectorA.userId && n.cta_path==="/wh/task/"+jobId).length,1);
  assert(!notices.some(n=>n.recipient_user_id===otherInspector.userId));
  assert.equal((await pool.query("select count(*) n from dispatch_work_items where inspection_task_id=$1", [jobId])).rows[0].n,"1");
  await assert.rejects(pool.query("update report_reinspection_tasks set points='[]' where task_id=$1",[jobId]),(e:{code:string})=>e.code==="55000");
  const path = "/staff/inspection-tasks/" + jobId;
  await otherInspector.client.fetch(path, undefined, "GET", 403);
  const deskJob=async(client:typeof operator.client)=>
    (await client.fetch("/staff/desk")).body.tasks.find((t:{id:string})=>t.id===jobId);
  const queueJob=async()=>(await operator.client.fetch("/staff/queue")).body.tasks.find((t:{id:string})=>t.id===jobId);
  const ready=await deskJob(operator.client);
  assert.equal(ready.state,"READY");
  assert.equal(ready.order_state,"report_ready");
  assert.equal(ready.can_claim,true);
  assert.equal(ready.reinspection.case_id,caseId);
  assert.equal(ready.reinspection._requesters,undefined);
  assert.equal((await deskJob(approver.client)).can_claim,false);
  await support.fetch(path,undefined,"GET",403);
  assert.equal((await approver.client.fetch(path)).body.can_claim,false);
  assert.equal(await deskJob(otherInspector.client),undefined);
  assert.equal((await queueJob()).can_claim,true);
  const detail = (await operator.client.fetch(path)).body;
  assert.equal(detail.can_claim, true);
  assert.deepEqual(detail.reinspection.points,[{key:"chest_width",value:54.2,unit:"cm"}]);
  await approver.client.fetch(path+"/start",{revision: detail.revision},"POST",403);
  const workId=(await pool.query("select id from dispatch_work_items where inspection_task_id=$1",[jobId])).rows[0].id;
  const dispatch="/staff/dispatch/work-items/"+workId;
  const manager=await createStaff(["warehouse_admin"],"manager-60",[wh1Id],true);
  await manager.client.fetch(dispatch+"/assign",{assignee_id:approver.userId,reason:"Cannot inspect own approval"},"POST",403);
  await manager.client.fetch(dispatch+"/assign",{assignee_id:otherInspector.userId,reason:"Cannot work in this warehouse"},"POST",403);
  await manager.client.fetch(dispatch+"/assign",{assignee_id:operator.userId,reason:"Recheck the original sample"},"POST",200);
  const firstLease=(await operator.client.fetch(dispatch+"/leases",{duration_minutes:120},"POST",201)).body.lease;
  assert.equal(firstLease.holder_user_id,operator.userId);
  const started = (await operator.client.fetch(path+"/start",{revision:(await operator.client.fetch(path)).body.revision})).body;
  assert.equal((await deskJob(operator.client)).can_resume,true);
  await operator.client.fetch(path+"/submit",{revision:started.revision},"POST",409);
  await operator.client.fetch("/staff/reports/business/one-click-submit",{
    order_line_id:revOrd.lineId, report_kind:"product_inspection",reinspection_case_id:caseId,force_refreeze:true,
  },"POST",409);
  const bytes = await sharp({create:{width:3200,height:2000,channels:3,background:"#d4e4e7"}})
    .composite([{input:Buffer.from('<svg width="950" height="220"><text x="35" y="90" font-size="30">Synthetic W60 | chest width | 54.8 cm</text></svg>')}])
    .withMetadata({orientation:6}).jpeg().toBuffer();
  const digest=createHash("sha256").update(bytes).digest("hex");
  const evidenceInput={kind:"shot",mime:"image/jpeg",size_bytes:bytes.length,sha256:digest,task_id:jobId,component:"measurement",point_code:"chest_width"};
  await approver.client.fetch("/media/upload-url",evidenceInput,"POST",403);
  await operator.client.fetch("/media/upload-url",{...evidenceInput,point_code:"other_point"},"POST",422);
  await operator.client.fetch("/media/upload-url",{...evidenceInput,component:"main"},"POST",422);
  const targetStore=getRuntimeObjectStorageProvider();
  registerRuntimeObjectStorageProvider(null);
  try {
    const unavailable=await operator.client.fetch("/media/upload-url",evidenceInput,"POST",503);
    assert.equal(unavailable.body.error.code,"PRODUCTION_OBJECT_STORAGE_REQUIRED");
  } finally {registerRuntimeObjectStorageProvider(targetStore);}
  const upload=(await operator.client.fetch("/media/upload-url",{
    kind:"shot",mime:"image/jpeg",size_bytes:bytes.length,sha256:digest,
    task_id:jobId,component:"measurement",point_code:"chest_width",
  },"POST",201)).body;
  const put = new URL(upload.upload_url);
  const signedPut=put.pathname.replace(/^\/api\/v1/,"")+put.search;
  await otherInspector.client.fetchRaw(signedPut,bytes,"PUT",404);
  await operator.client.fetchRaw(signedPut,bytes,"PUT");
  // A partial provider write cannot mark either object ready, orphan the
  // staging input or lose the stable identity needed to retry this same ticket.
  const binding=async()=>(await pool.query(`select m.status,m.storage_object_id,m.thumb_storage_object_id,
    so.status original,thumb.status thumbnail,so.object_key,so.verified_sha256,so.org_id,so.visibility,
    thumb.object_key thumb_object_key,thumb.verified_sha256 thumb_sha,m.width,m.height,m.exif_orientation,
    exists(select 1 from private_files f where f.key='staging/media/'||m.id::text) staged,
    exists(select 1 from private_files f where f.key in(m.object_key,m.thumb_key)) permanent_local
    from media_assets m join storage_objects so on so.id=m.storage_object_id
    join storage_objects thumb on thumb.id=m.thumb_storage_object_id and thumb.parent_object_id=so.id
    where m.id=$1`,[upload.media_id])).rows[0];
  failNextThumbnail=true;
  const mediaCompletion="/media/"+upload.media_id+"/complete";
  // Expire only the execution clock, then use real dispatch to regain it.
  assert.equal((await pool.query("update task_execution_leases set expires_at=clock_timestamp()-interval '1 second' where id=$1 and status='active'",
    [firstLease.id])).rowCount,1);
  await operator.client.fetchRaw(signedPut,bytes,"PUT",409);
  assert.equal((await operator.client.fetch(mediaCompletion,{},"POST",409)).body.error.code,"STALE_QUEUE_LEASE");
  const lease=(await operator.client.fetch(dispatch+"/leases",{duration_minutes:120},"POST",201)).body.lease;
  assert.equal(lease.holder_user_id,operator.userId);
  assert.notEqual(lease.id,firstLease.id);
  assert.equal((await pool.query("select status from task_execution_leases where id=$1",[firstLease.id])).rows[0].status,"expired");
  const beforeRepeat=await binding();
  await operator.client.fetchRaw(signedPut,bytes,"PUT");
  assert.deepEqual(await binding(),beforeRepeat);
  await operator.client.fetch(mediaCompletion,{},"POST",502);
  const pending=await binding();
  assert.equal(pending.status,"pending");assert.equal(pending.staged,true);assert.equal(pending.permanent_local,false);
  assert.equal(pending.original,"uploading");assert.equal(pending.thumbnail,"uploading");
  const originalKey=BUCKET+"/"+pending.object_key;
  const remote=s3Store.get(originalKey)!;
  assert.deepEqual(remote.body,bytes);
  const damaged=Buffer.from(bytes);damaged[damaged.length-1]^=1;
  s3Store.set(originalKey,{...remote,body:damaged});
  await operator.client.fetch(mediaCompletion,{},"POST",502);
  assert.deepEqual(s3Store.get(originalKey)!.body,damaged);
  assert.deepEqual(await binding(),pending);
  s3Store.set(originalKey,remote);
  // Hold the private adapter at the network boundary, not a DB callback.
  // Two real callers race for this exact key after the original lease expires.
  const thumbKey=originalKey.replace(/\/original$/,"/thumbnail");
  const stalled=pauseNextPut(thumbKey), successor=pauseNextPut(thumbKey);
  const receiptKey=randomUUID();
  const priorCompletion=operator.client.fetch(mediaCompletion,{},"POST",409,receiptKey);
  const waitForPut=async(stage:typeof stalled,request:Promise<unknown>)=>{
    await Promise.race([stage.reached,request.then(()=>assert.fail("Completion ended before the private PUT"))]);
  };
  try {
    await waitForPut(stalled,priorCompletion);
    const probe=await pool.connect();
    try {
      await probe.query("begin");
      // This would fail immediately if the S3 wait held the ticket, task,
      // either destination or the per-request transaction advisory lock.
      const records=await probe.query(`select m.id from media_assets m join inspection_tasks t on t.id=m.task_id
        join storage_objects a on a.id=m.storage_object_id join storage_objects b on b.id=m.thumb_storage_object_id
        join dispatch_work_items wi on wi.inspection_task_id=t.id
        join task_execution_leases l on l.work_item_id=wi.id and l.status='active'
        join staff_profiles p on p.user_id=m.uploaded_by
        where m.id=$1 for update of m,t,a,b,wi,l,p nowait`,[upload.media_id]);
      assert.equal(records.rowCount,1);
      assert.equal((await probe.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) available",
        ["work-item:"+workId])).rows[0].available,true);
      assert.equal((await probe.query("select pg_try_advisory_xact_lock(hashtextextended($1,0)) available",
        [operator.userId+":"+mediaCompletion+":"+receiptKey])).rows[0].available,true);
    } finally { await probe.query("rollback");probe.release(); }
    for(const key of [receiptKey,randomUUID()]) {
      const busy=await operator.client.fetch(mediaCompletion,{},"POST",409,key);
      assert.equal(busy.body.error.code,"MEDIA_NOT_READY");
    }
    for(const id of [pending.storage_object_id,pending.thumb_storage_object_id]) {
      for(const action of ["complete","abort"]) {
        await operator.client.fetch("/storage/objects/"+id+"/"+action,{},"POST",404);
      }
    }
    assert.deepEqual(await binding(),pending);
    // Inject only a clock boundary. Success, ownership and stored objects
    // must be established by normal application commands.
    assert.equal((await pool.query(`update storage_upload_sessions set expires_at=clock_timestamp()-interval '1 second'
      where object_id=$1 and status='completing'`,[pending.storage_object_id])).rowCount,1);
    const retry=operator.client.fetch(mediaCompletion,{},"POST",403,receiptKey);
    await waitForPut(successor,retry);
    stalled.release();
    assert.equal((await priorCompletion).body.error.code,"STALE_QUEUE_LEASE");
    const written=s3Store.get(thumbKey)!;
    assert(written);
    await pool.query("update staff_profiles set allowed_warehouse_ids=$1::text[] where user_id=$2",[[wh2Id],operator.userId]);
    try {
      successor.release();
      assert.equal((await retry).body.error.code,"WAREHOUSE_SCOPE_DENIED");
    } finally {
      await pool.query("update staff_profiles set allowed_warehouse_ids=$1::text[] where user_id=$2",[[wh1Id],operator.userId]);
    }
    assert.equal(conditionalConflicts,1);
    assert.equal(s3Store.get(thumbKey)!.versionId,written.versionId);
    assert.deepEqual(await binding(),pending);
    assert.equal((await pool.query("select 1 from idempotency_keys where scope=$1 and key=$2",
      [operator.userId+":"+mediaCompletion,receiptKey])).rowCount,0);
  } finally { stalled.release();successor.release(); }
  const original=(await operator.client.fetch(mediaCompletion,{},"POST",200,receiptKey)).body;
  assert.deepEqual((await operator.client.fetch(mediaCompletion,{},"POST",200,receiptKey)).body,original);
  assert.equal((await pool.query("select 1 from storage_upload_sessions where object_id=$1 and status='completed'",
    [pending.storage_object_id])).rowCount,1);
  const verified=await binding();
  assert.equal(verified.storage_object_id,pending.storage_object_id);
  assert.equal(verified.thumb_storage_object_id,pending.thumb_storage_object_id);
  assert.equal(verified.original,"ready");assert.equal(verified.thumbnail,"ready");
  assert.equal(verified.visibility,"private");assert.equal(verified.org_id,custA.orgId);
  assert.equal(verified.verified_sha256,digest);assert.equal(verified.staged,false);assert.equal(verified.permanent_local,false);
  const replay=(await operator.client.fetch(mediaCompletion,{})).body;
  assert.equal(replay.id,upload.media_id);
  const receipts=await pool.query(`select after from audit_events where entity_type='media_assets'
    and entity_id=$1 and action='complete_media_upload'`,[upload.media_id]);
  assert.equal(receipts.rows.length,1);
  assert.deepEqual([verified.width,verified.height,verified.exif_orientation],[3200,2000,6]);
  assert.deepEqual(await binding(),verified);assert.equal(s3Store.get(originalKey)!.versionId,remote.versionId);
  for(const id of [verified.storage_object_id,verified.thumb_storage_object_id]) {
    for(const access of ["stream","access"]) {
      for(const person of [otherInspector.client,custA.client]) await person.fetch("/storage/objects/"+id+"/"+access,undefined,"GET",404);
    }
  }
  assert.equal(original.status,"ready");
  const photo="/media/"+upload.media_id;
  for(const denied of [support,otherInspector.client,custA.client]) await denied.fetch(photo+"/url",undefined,"GET",404);
  const signedPhoto=(await reviewerA.client.fetch(photo+"/url")).body;
  for (const receipt of [original,replay,signedPhoto,receipts.rows[0].after]) {
    assert.equal(receipt.sha256,digest);
    assert.deepEqual([receipt.width,receipt.height,receipt.exif_orientation,receipt.display_width,receipt.display_height,
      receipt.thumbnail_width,receipt.thumbnail_height],[3200,2000,6,2000,3200,500,800]);
  }
  const readUrl=new URL(signedPhoto.url);
  const thumbUrl=new URL(signedPhoto.thumb_url);
  const originalRead=(await reviewerA.client.fetchRaw(photo+readUrl.search)).buffer;
  assert.deepEqual(originalRead,bytes);
  const rawMeta=await sharp(originalRead).metadata();
  assert.deepEqual([rawMeta.width,rawMeta.height,rawMeta.orientation],[3200,2000,6]);
  assert.equal(createHash("sha256").update(originalRead).digest("hex"),digest);
  const thumbRead=(await reviewerA.client.fetchRaw(photo+thumbUrl.search)).buffer;
  const thumbMeta=await sharp(thumbRead).metadata();
  assert.deepEqual([thumbMeta.width,thumbMeta.height,thumbMeta.orientation],[500,800,undefined]);
  assert.equal(createHash("sha256").update(thumbRead).digest("hex"),verified.thumb_sha);
  assert.notEqual(verified.thumb_sha,digest);
  const thumbRemoteKey=BUCKET+"/"+verified.thumb_object_key;
  const thumbRemote=s3Store.get(thumbRemoteKey)!;
  assert.deepEqual(thumbRead,thumbRemote.body);
  s3Store.delete(thumbRemoteKey);
  await operator.client.fetch(mediaCompletion,{},"POST",404,receiptKey);
  await reviewerA.client.fetchRaw(photo+thumbUrl.search,undefined,"GET",404);
  const wrongThumb=Buffer.from(thumbRead);wrongThumb[wrongThumb.length-1]^=1;
  s3Store.set(thumbRemoteKey,{...thumbRemote,body:wrongThumb});
  await operator.client.fetch(mediaCompletion,{},"POST",502,receiptKey);
  await reviewerA.client.fetchRaw(photo+thumbUrl.search,undefined,"GET",502);
  assert.deepEqual((await reviewerA.client.fetchRaw(photo+readUrl.search)).buffer,bytes);
  s3Store.set(thumbRemoteKey,thumbRemote);
  assert.deepEqual((await reviewerA.client.fetchRaw(photo+thumbUrl.search)).buffer,thumbRead);
  s3Store.delete(originalKey);
  await operator.client.fetch(mediaCompletion,{},"POST",404,receiptKey);
  await reviewerA.client.fetchRaw(photo+readUrl.search,undefined,"GET",404);
  s3Store.set(originalKey,{...remote,body:damaged});
  await reviewerA.client.fetchRaw(photo+readUrl.search,undefined,"GET",502);
  s3Store.set(originalKey,remote);
  assert.deepEqual((await operator.client.fetch(mediaCompletion,{},"POST",200,receiptKey)).body,original);
  assert.deepEqual((await reviewerA.client.fetchRaw(photo+readUrl.search)).buffer,bytes);
  const moved=await createStaff(["reviewer"],"transferred-60",[wh1Id],true);
  const oldSigned=(await moved.client.fetch(photo+"/url")).body;
  const oldUrl=new URL(oldSigned.url);
  const oldThumb=new URL(oldSigned.thumb_url);
  await pool.query("update staff_profiles set allowed_warehouse_ids=$1::text[] where user_id=$2",[[wh2Id],moved.userId]);
  await moved.client.fetchRaw(photo+oldUrl.search,undefined,"GET",404);
  await moved.client.fetchRaw(photo+oldThumb.search,undefined,"GET",404);
  await operator.client.fetch("/media/upload-url",evidenceInput,"POST",422);
  const result={item_key:"chest_width",method:"calibrated_tape",unit:"cm",component:"measurement",
    attempt:1,status:"RECORDED",typed_value:54.8,is_final:true};
  await operator.client.fetch(path+"/autosave",{revision:started.revision,client_seq:1,
    results:[{...result,item_key:"extra_unpaid_check"}]},"POST",422);
  const saved=(await operator.client.fetch(path+"/autosave",{revision:started.revision,client_seq:1,
    results:[{...result,evidence_ids:[upload.media_id]}]})).body;
  await operator.client.fetch(path+"/submit",{revision:saved.task.revision});
  const submitted=await deskJob(operator.client);
  assert.equal(submitted.state,"SUBMITTED");
  assert.equal(submitted.order_state,"report_ready");
  assert.equal(submitted.reinspection.case_id,caseId);
  assert.equal((await queueJob()).state,"SUBMITTED");
  const old = (await pool.query("select typed_value,recorded_by from inspection_results where id=$1", [revOrd.resultId])).rows[0];
  assert.equal(old.typed_value,54.2);
  assert.equal(old.recorded_by,inspectorA.userId);
  assert.equal((await pool.query("select state from inspection_tasks where id=$1",[revOrd.taskId])).rows[0].state,"QA_APPROVED");
  const submitV2 = await operator.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: revOrd.lineId, report_kind: "product_inspection", force_refreeze: true, reinspection_case_id: caseId, notes: "Corrected v2 facts" },
    "POST",
    201,
  );
  const repeat=async()=>{
    const res=(await operator.client.fetch("/staff/reports/business/one-click-submit",{
      order_line_id:revOrd.lineId,report_kind:"product_inspection",force_refreeze:true,reinspection_case_id:caseId,
    },"POST",201)).body;
    assert.equal(res.reused_facts,true);
    assert.equal(res.fact_version.id,submitV2.body.fact_version.id);
    assert.equal(res.fact_version.fact_hash,submitV2.body.fact_version.fact_hash);
    assert.equal(res.render_jobs.length,0);
    return res;
  };
  const pinned=(await deskJob(operator.client)).reinspection.review;
  assert.equal(pinned.report_id,revOrd.reportId);
  assert.equal(pinned.fact_id,submitV2.body.fact_version.id);
  assert.deepEqual((await queueJob()).reinspection.review,pinned);
  await Promise.all([repeat(),repeat()]);
  for (const rj of submitV2.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w60-rev2" });
  }
  const v2Facts = await operator.client.fetch(`/staff/reports/business/${revOrd.reportId}`);
  const v2FactVersionId = String(submitV2.body.fact_version.id);
  const qaQueue=(await reviewerA.client.fetch("/staff/reports/qa-queue")).body.queue;
  const row=qaQueue.find((q:{id:string})=>q.id===revOrd.reportId);
  assert.equal(row.stage,"pending_qa");
  assert.equal(row.current_fact.id,v2FactVersionId);
  assert.equal(row.order_state,"report_ready");
  assert(!((await reviewerWh2Only.client.fetch("/staff/reports/qa-queue")).body.queue).some((q:{id:string})=>q.id===revOrd.reportId));
  const amended = (await pool.query("select facts from report_fact_versions where id=$1",[v2FactVersionId])).rows[0].facts;
  assert.equal(amended.reinspection.case_id,caseId);
  assert.equal(amended.reinspection.source_release_id,revOrd.v1ReleaseId);
  assert.equal(amended.inspection_results[0].typed_value,54.8);
  assert.equal(amended.inspection_results[0].component,"measurement");
  assert.notEqual(amended.inspection_results[0].id,revOrd.resultId);
  assert.equal(amended.inspection_results[0].source_result_id,revOrd.resultId);
  assert(amended.evidence_index.some((e:{original_sha256:string})=>e.original_sha256===digest));
  const v2Variants = (v2Facts.body.variants as Array<{ id: string; fact_version_id: string; qa_status: string }>).filter(
    (v) => v.fact_version_id === v2FactVersionId,
  );
  assert(v2Variants.length > 0);
  const contested = v2Variants[0]!;
  await approver.client.fetch(`/staff/reports/variants/${contested.id}/qa-review`,{
    ...await inspectCandidate(approver.client,contested.id),decision:"approve",
  },"POST",403);
  for (const v of v2Variants) {
    if (v.qa_status !== "approved") {
      await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", comment: "QA approved v2" }, "POST", 200);
    }
  }
  const accepted=await repeat();
  assert(accepted.variants.every((v:{qa_status:string})=>v.qa_status==="qa_approved"));
  assert.equal((await pool.query("select count(*)::int n from report_fact_versions where business_report_id=$1",[revOrd.reportId])).rows[0].n,2);
  const pubV2 = await reviewerA.client.fetch(
    `/staff/reports/business/${revOrd.reportId}/publish-release`,
    { release_kind: "amendment", notes: "Publish amended v2 release", expected_fact_version_id:v2FactVersionId,
      expected_candidates:v2Variants.map(v=>({variant_id:v.id,sha256:(v as {candidate_sha256?:string}).candidate_sha256})) },
    "POST",
    200,
  );
  const v2ReleaseId = String(pubV2.body.release.id);
  const v2ReleaseCode = String(pubV2.body.release.release_code);
  const staged=await workProgress();
  assert.equal(staged.stage,"published");
  assert.equal((await pool.query("select status from task_execution_leases where id=$1",[lease.id])).rows[0].status,"released");
  assert.equal(await deskJob(operator.client),undefined);
  assert.equal(staged.release_code,v2ReleaseCode);
  assert.equal(staged.jobs[0].outcome[0].value,54.8);
  assert.equal(staged.jobs[0].state,"QA_APPROVED");
  // Publication alone is not a decision on the affected edition.
  await earlyResult();
  assert(!JSON.stringify(staged).includes(upload.media_id));
  assert(!JSON.stringify(staged).includes(digest));
  const v2PdfSha = (pubV2.body.release.published_variants_manifest as Array<{ locale: string; artifact_kind: string; sha256: string }>).find(
    (m) => m.locale === "en-US" && m.artifact_kind === "pdf",
  )!.sha256;

  // Passing an older/same v1 release when resolving a correction case on v2/v1 must be rejected cleanly
  await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/complete-revision`,
    { new_release_id: revOrd.v1ReleaseId, resolution_note: "Invalid non-newer target" },
    "POST",
    409,
  );


  // Explicit selection of an older edition must neither revoke its replacement's
  // shares nor release another open case's hold.
  await custA.client.fetch("/me/business-reports/"+revOrd.reportId+"/shares", {
    release_id:v2ReleaseId,allowed_locales:["en-US"],recipient_label:"New release only",
  },"POST",201);
  const ticket=(await custA.client.fetch("/me/support/cases",{
    order_id:revOrd.orderId,report_id:revOrd.reportId,taxonomy_code:"inspection_retest",
    subject:"First edition only",message:"Please verify the original edition and associated measurement.",
  },"POST",201)).body;
  const staffPath="/staff/support/tickets/"+ticket.id;
  const desk=(await superAdmin.client.fetch(staffPath)).body;
  assert.deepEqual(desk.eligible_reports.map((r:{affected_release_id:string;release_status:string})=>
    [r.affected_release_id,r.release_status]),[[v2ReleaseId,"published"],[revOrd.v1ReleaseId,"under_revision"]]);
  const collaboration={collab_type:"report_correction",business_report_id:revOrd.reportId,
    title:"Check first edition",instructions:"Check that v1 is the affected release.",responsibility:"platform_error"};
  await superAdmin.client.fetch(staffPath+"/collaborations",collaboration,"POST",409);
  await superAdmin.client.fetch(staffPath+"/collaborations",{...collaboration,affected_release_id:randomUUID()},"POST",409);
  await reviewerWh2Only.client.fetch("/staff/reports/corrections",{
    business_report_id:revOrd.reportId,affected_release_id:revOrd.v1ReleaseId,correction_kind:"editorial_errata",
    severity:"minor",responsibility:"platform_error",reason:"No rights on the original warehouse",
  },"POST",403);
  // Selecting an older release for a physical visit cannot revoke shares,
  // open another case or re-pause clocks. Editorial work below is separate.
  const sideEffects=async()=>(await pool.query(`select
    (select jsonb_agg(to_jsonb(x) order by x.id) from report_correction_cases x where business_report_id=$1) cases,
    (select jsonb_agg(to_jsonb(x) order by x.id) from business_report_shares x where release_id=any($2::uuid[])) shares,
    (select jsonb_agg(to_jsonb(x) order by x.id) from report_release_status_overrides x where release_id=any($2::uuid[])) overrides,
    (select jsonb_agg(to_jsonb(x) order by x.id) from order_blocks x where order_id=$3) holds,
    (select jsonb_agg(to_jsonb(x) order by x.id) from receivable_obligations x where order_id=$3) billing,
    (select jsonb_agg(to_jsonb(x) order by x.id) from ticket_collaborations x where ticket_id=$4) collaborations,
    (select jsonb_agg(to_jsonb(x) order by x.id) from storage_custody_clocks x where warehouse_item_id=$5) clocks`,
    [revOrd.reportId,[revOrd.v1ReleaseId,v2ReleaseId],revOrd.orderId,ticket.id,revOrd.itemId])).rows[0];
  const beforeRejected=await sideEffects();
  for(const correction_kind of ["major_factual_error","reinspection_required"]) {
    const denied=await superAdmin.client.fetch(staffPath+"/collaborations",{...collaboration,
      collab_type:"reinspection_retest",correction_kind,affected_release_id:revOrd.v1ReleaseId},"POST",409);
    assert.equal(denied.body.error.code,"INVALID_CORRECTION_TARGET");
    assert.deepEqual(await sideEffects(),beforeRejected);
  }
  const action=(await superAdmin.client.fetch(staffPath+"/collaborations",{
    ...collaboration,affected_release_id:revOrd.v1ReleaseId,
  },"POST",201)).body;
  const overlapId=action.linked_entity_id;
  const overlap=(await superAdmin.client.fetch("/staff/reports/corrections/"+overlapId)).body.case;
  assert.equal(overlap.affected_release_id,revOrd.v1ReleaseId);
  assert.deepEqual(overlap.paused_clock_ids,[initialClock.id]);
  assert.equal((await pool.query("select count(*)::int n from business_report_shares where release_id=$1 and revoked_at is null",[v2ReleaseId])).rows[0].n,1);
  await reviewerA.client.fetch("/staff/reports/corrections/"+overlapId+"/complete-revision",
    {new_release_id:v2ReleaseId,resolution_note:"Checked this individual issue."});
  assert.equal((await pool.query("select status from storage_custody_clocks where id=$1",[initialClock.id])).rows[0].status,"paused_platform");
  assert.deepEqual((await pool.query("select object_key from order_blocks where order_id=$1 and resolved_at is null",[revOrd.orderId])).rows,[{object_key:caseId}]);
  assert.equal((await pool.query("select status from report_release_status_overrides where release_id=$1 order by created_at desc limit 1",
    [revOrd.v1ReleaseId])).rows[0].status,"under_revision");

  // Complete correction case with new amendment release
  const completed = await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/complete-revision`,
    { new_release_id: v2ReleaseId, resolution_note: "Replaced v1 with amended v2 after physical re-check" },
    "POST",
    200,
  );
  assert.equal(completed.body.case.status, "superseded");
  assert.equal(completed.body.case.new_release_id, v2ReleaseId);

  // Order block resolved and storage clock resumed WITHOUT resetting 15-day window (shift ~ 120s, never +15d)
  const openBlocks = (await pool.query(`SELECT id FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`, [revOrd.orderId])).rows;
  assert.equal(openBlocks.length, 0);
  const resumedClock = (
    await pool.query<{ status: string; free_until_at: string; accumulated_platform_paused_seconds: string }>(
      `SELECT status, free_until_at::text, accumulated_platform_paused_seconds FROM storage_custody_clocks WHERE id = $1`,
      [initialClock.id],
    )
  ).rows[0]!;
  assert.equal(resumedClock.status, "free_active");
  const deltaSecs = (new Date(resumedClock.free_until_at).getTime() - initialFreeMs) / 1000;
  assert(deltaSecs >= 115 && deltaSecs <= 180, `Expected clock shift ~120s without 15d reset, got ${deltaSecs}s`);

  // The original QA-approved job remains readable but cannot overwrite an amended measurement.
  const signedEditions=async()=>(await pool.query(
    `select r.id,r.fact_hash,r.bundle_sha256,r.published_variants_manifest,b.current_fact_version
     from report_publish_releases r join report_business_reports b on b.id=r.business_report_id
     where b.id=$1 order by r.published_at,r.id`,[revOrd.reportId])).rows;
  const editionsBefore=await signedEditions();
  assert.equal(editionsBefore.length,2);
  assert.notEqual(revOrd.v1PdfSha,v2PdfSha);
  assert.equal(editionsBefore[1].id,v2ReleaseId);
  const invalid=await operator.client.fetch("/staff/reports/business/one-click-submit",{
    order_line_id:revOrd.lineId,report_kind:"product_inspection",force_refreeze:true,
  },"POST",409);
  assert.equal(invalid.body.error.code,"INVALID_CORRECTION_TARGET");
  assert.deepEqual(await signedEditions(),editionsBefore);
  // QR verify old PDF -> valid_superseded pointing to v2ReleaseCode; new PDF -> valid_current!
  const verifyOld = await custA.client.fetch(`/public/reports/verify/${encodeURIComponent(revOrd.reportCode)}?pdf_sha256=${revOrd.v1PdfSha}`);
  assert.equal(verifyOld.body.status, "valid_superseded");
  assert.equal(verifyOld.body.superseded_by_release_code, v2ReleaseCode);

  const verifyNew = await custA.client.fetch(`/public/reports/verify/${encodeURIComponent(revOrd.reportCode)}?pdf_sha256=${v2PdfSha}`);
  assert.equal(verifyNew.body.status, "valid_current");
  assert.equal((await workProgress()).stage,"superseded");
  const readyCase=await active();
  assert.equal(readyCase.review_result_required,true);
  assert(!readyCase.review_result_pending);
  // Same round, no new public messages: the earlier result does not cover
  // the newly completed correction. A fresh public decision is mandatory.
  assert.equal(readyCase.review_result_event_id,null);
  await support.fetch(ticketEvents,{kind:"resolve",revision:readyCase.revision,
    body:"The earlier answer covered only the original report."},"POST",409);
  const replyBody=`The independent review confirmed a chest width of 54.8 cm. The corrected edition is ${v2ReleaseCode}.`;
  const sentResult=(await support.fetch(originalDesk+"/reply-translated",{
    ...resultInput,revision:readyCase.revision,source_body:replyBody,
  },"POST",201)).body;
  const solved=(await support.fetch(ticketEvents,{kind:"resolve",revision:sentResult.revision,
    body:"Private sign-off linked to the revised edition."})).body;
  const customerPath="/cases/"+originalTicket.id;
  const resolution=(await custA.client.fetch(customerPath)).body;
  assert.equal(resolution.review_result_event_id,sentResult.event_id);
  assert.equal(resolution.events.at(-1).body,replyBody);
  assert.doesNotMatch(JSON.stringify(resolution),/Private sign-off|reinspection_basis|_requesters/);
  assert(!JSON.stringify(resolution).includes(upload.media_id));
  const confirmation=(await custA.client.fetch(customerPath+"/confirm-or-reopen",{
    action:"confirm_resolved",revision:solved.revision,
  })).body;
  assert.equal(confirmation.state,"closed");
  assert.equal((await workProgress()).stage,"superseded");
  assert.deepEqual(await signedEditions(),editionsBefore);
});

test("T60-4: Outbound physical custody blocks reinspection (REINSPECTION_BLOCKED_OUTBOUND) and supports closed_with_limitations", async () => {
  const outOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "outbound", tag: "OUTB" });

  const opened = await inspectorA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: outOrd.reportId,
      correction_kind: "editorial_errata",
      severity: "minor",
      responsibility: "external_change",
      reason: "Care label note typo discovered after outbound handover",
    },
    "POST",
    201,
  );
  const caseId = String(opened.body.case.id);
  assert.equal(opened.body.case.physical_custody_at_open, "fully_outbound");
  assert.deepEqual(opened.body.case.frozen_item_ids, []);

  // No warehouse block placed when items are already outbound
  const openBlocks = (await pool.query(`SELECT id FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`, [outOrd.orderId])).rows;
  assert.equal(openBlocks.length, 0);

  // Attempting to initiate physical reinspection fails with 409 REINSPECTION_BLOCKED_OUTBOUND
  const reinspBlocked = await inspectorA.client.fetch(`/staff/reports/corrections/${caseId}/reinspection/start`, {}, "POST", 409);
  assert.equal(reinspBlocked.body.error.code, "REINSPECTION_BLOCKED_OUTBOUND");

  // Close with documented limitation
  const closed = await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/close-limitation`,
    {
      limitation_reason: "Samples already handed over to carrier and out of warehouse custody; physical re-check impossible. Contact fixture-carrier@example.invalid.",
      resolution_note: "Documented limitation and issued advisory notice to customer. By fixture-resolution@example.invalid.",
    },
    "POST",
    200,
  );
  assert.equal(closed.body.case.status, "closed_with_limitations");
  assert(
    closed.body.notifications.some(
      (n: { outbox_event_id: string | null }) => typeof n.outbox_event_id === "string" && n.outbox_event_id.length > 0,
    ),
    "Expected closed_with_limitations to enqueue outbox notification event",
  );

  // Customer redacted endpoint returns documented limitation without internal staff UUIDs
  const custView = await custA.client.fetch(`/me/business-reports/${outOrd.reportId}/corrections`);
  assert.equal(custView.body.items.length, 1);
  assert.equal(custView.body.items[0].status, "closed_with_limitations");
  assert(custView.body.items[0].reinspection_blocked_reason.includes("out of warehouse custody"));
  const publicClose = (await new Client().fetch(`/public/reports/verify/${encodeURIComponent(outOrd.reportCode)}`)).body;
  assert.equal(publicClose.revision_in_progress, false);
  assert.equal(publicClose.closed_with_limitations, true);
  assert.match(publicClose.correction_notice_zh, /无法进行实物复检/);
  const limitedDetail = (await custA.client.fetch(`/me/business-reports/${outOrd.reportId}`)).body;
  assert.equal(limitedDetail.release_lifecycle_status, "closed_with_limitations");
  assert.doesNotMatch(JSON.stringify(limitedDetail.correction_summary), /@example\.invalid/);
  const stillBlocked = await custA.client.fetch(`/me/business-reports/${outOrd.reportId}/shares`,
    {allowed_locales:["en-US"]}, "POST", 409);
  assert.equal(stillBlocked.body.error.code, "REPORT_RELEASE_UNDER_REVISION");
  assert.doesNotMatch(JSON.stringify([publicClose,custView.body]), /@example\.invalid/);
  assert.match(closed.body.case.reinspection_blocked_reason, /fixture-carrier@example\.invalid/);
  assert.equal(custView.body.items[0].opened_by, undefined);
  assert.equal(custView.body.items[0].revoked_approved_by, undefined);
});

test("T60-5: DB 55000 immutability triggers, tenant/RBAC/warehouse isolation, staffTabs parity, and bilingual i18n error codes", async () => {
  const errCodes = [
    "REPORT_CORRECTION_SOD_VIOLATION",
    "REPORT_ALREADY_REVOKED",
    "REPORT_RELEASE_REVOKED",
    "REPORT_RELEASE_UNDER_REVISION",
    "REINSPECTION_BLOCKED_OUTBOUND",
    "BENCHMARK_FROZEN_BY_CORRECTION",
  ];
  for (const code of errCodes) {
    assert.notEqual(localizeErrorCode("en-US", code), code, `Missing en-US i18n entry for ${code}`);
    assert.notEqual(localizeErrorCode("zh-CN", code), code, `Missing zh-CN i18n entry for ${code}`);
  }
  assert(staffTabs("warehouse", ["reviewer"]).some(([p]) => p === "/wh/review"), "staffTabs must remain intact with /wh/review tab");

  const sampleOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "outbound", tag: "ISO" });
  const opened = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    {
      business_report_id: sampleOrd.reportId,
      correction_kind: "editorial_errata",
      severity: "minor",
      responsibility: "platform_error",
      reason: "Test immutability triggers & cross-org isolation",
    },
    "POST",
    201,
  );
  const caseId = String(opened.body.case.id);
  const ovId = String(opened.body.overrides[0].id);
  const notifId = String(opened.body.notifications[0].id);

  // Tenant isolation & warehouse scope checks
  await custB.client.fetch(`/me/business-reports/${sampleOrd.reportId}/corrections`, undefined, "GET", 403);
  await custA.client.fetch("/staff/reports/corrections", undefined, "GET", 403);
  await reviewerWh2Only.client.fetch(`/staff/reports/corrections/${caseId}`, undefined, "GET", 403);

  // DB 55000 immutability checks on 068 tables
  await assert.rejects(pool.query(`DELETE FROM report_correction_cases WHERE id = $1`, [caseId]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(
    pool.query(`UPDATE report_correction_cases SET case_code = 'RCOR-TAMPER' WHERE id = $1`, [caseId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_release_status_overrides SET status = 'revoked' WHERE id = $1`, [ovId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM report_release_status_overrides WHERE id = $1`, [ovId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_correction_notifications SET recipient_label = 'tampered' WHERE id = $1`, [notifId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM report_correction_notifications WHERE id = $1`, [notifId]),
    (e: { code?: string }) => e.code === "55000",
  );

  // report_correction_benchmark_impacts 55000 immutability + terminal report_correction_cases immutability
  const benchImpOrd = await createAndPublishOrderReport({ orgId: custA.orgId, userId: custA.userId, custodyState: "stored", tag: "BIMP" });
  const bId = randomUUID();
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, vault_location_id,
       category_slug, version, state, seal_code, archived_measurement_spec_hash, measurement_snapshot,
       proposed_by, qa_approved_by, qa_approved_at, sealed_by, sealed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'apparel-knit',1,'sealed',$9,$10,'{}'::jsonb,$11,$12,now(),$11,now())`,
    [bId, `GSB-B60-${bId.slice(0, 5)}`, custA.orgId, benchImpOrd.itemId, benchImpOrd.orderId, benchImpOrd.taskId, wh1Id, loc1Id, `SB60-${bId.slice(0, 6)}`, sha256("b60"), inspectorA.userId, reviewerA.userId],
  );
  const bCaseRes = await reviewerA.client.fetch(
    "/staff/reports/corrections",
    { business_report_id: benchImpOrd.reportId, correction_kind: "editorial_errata", severity: "minor", responsibility: "external_change", reason: "Trigger test on impacts" },
    "POST",
    201,
  );
  const bImpactId = String(bCaseRes.body.benchmark_impacts[0].id);
  await assert.rejects(
    pool.query(`DELETE FROM report_correction_benchmark_impacts WHERE id = $1`, [bImpactId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await reviewerA.client.fetch(
    `/staff/reports/corrections/${bCaseRes.body.case.id}/benchmarks/${bImpactId}/resolve`,
    { decision: "retire", resolution_note: "Retire for immutable guard test" },
    "POST",
    200,
  );
  await assert.rejects(
    pool.query(`UPDATE report_correction_benchmark_impacts SET action_taken = 'restored' WHERE id = $1`, [bImpactId]),
    (e: { code?: string }) => e.code === "55000",
  );
  // Close caseId (outbound) as closed_with_limitations and verify ANY column update on terminal case row is rejected (55000)
  await reviewerA.client.fetch(
    `/staff/reports/corrections/${caseId}/close-limitation`,
    { limitation_reason: "Terminal row immutability test", resolution_note: "Terminal row lock verification" },
    "POST",
    200,
  );
  await assert.rejects(
    pool.query(`UPDATE report_correction_cases SET resolution_note = 'tampered note' WHERE id = $1`, [caseId]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T60-6: a support correction cannot borrow a sibling report's sample, freeze, clock or authorisation", async () => {
  const customer = custA.client, staff = superAdmin.client;
  const input = { orgId: custA.orgId, userId: custA.userId };
  const shipped = await createAndPublishOrderReport({ ...input, custodyState: "outbound", tag: "SIB1" });
  const stored = await createAndPublishOrderReport({ ...input, custodyState: "stored", tag: "SIB2", attachTo: shipped.orderId });
  const separate = await createAndPublishOrderReport({ ...input, custodyState: "stored", tag: "SIB3", attachTo: shipped.orderId });
  const orderId = shipped.orderId;
  const clock = async (id:string) => (await pool.query(
    "select id, status, free_until_at::text, paused_started_at::text from storage_custody_clocks where warehouse_item_id=$1", [id],
  )).rows[0];
  const otherBefore = await clock(separate.itemId);
  const targetBefore = await clock(stored.itemId);
  assert.equal(otherBefore.status, "free_active");
  assert.equal(targetBefore.status, "free_active");
  const linked = (await customer.fetch("/me/support/cases", {
    subject: "Inspect the original shipped sample", message: "Please verify the original sleeve measurement.",
    order_id: orderId, report_id: shipped.reportId, taxonomy_code: "inspection_retest",
  }, "POST", 201)).body;
  const desk = (id:string) => "/staff/support/tickets/" + id;
  const retest = { collab_type:"reinspection_retest", title:"Review this specific report",
    instructions:"Confirm the report source before measuring the sleeve again.", responsibility:"platform_error" };
  const request = (ticket:string,report:string|undefined,status:number) =>
    staff.fetch(desk(ticket)+"/collaborations", { ...retest, business_report_id:report }, "POST", status);
  assert.deepEqual((await staff.fetch(desk(linked.id))).body.eligible_reports.map((r:{id:string})=>r.id),[shipped.reportId]);
  await request(linked.id,stored.reportId,409);
  const outbound = (await request(linked.id,undefined,201)).body;
  assert.equal(outbound.collab_type,"outbound_limitation_review");
  const closed = (await staff.fetch("/staff/reports/corrections/"+outbound.linked_entity_id)).body.case;
  assert.equal(closed.status,"closed_with_limitations");
  assert.equal(closed.physical_custody_at_open,"fully_outbound");
  assert.deepEqual(closed.frozen_item_ids,[]);
  assert.deepEqual(closed.paused_clock_ids,[]);
  assert.deepEqual(await clock(separate.itemId),otherBefore);
  assert.deepEqual(await clock(stored.itemId),targetBefore);

  const contact = (await customer.fetch("/orders/"+orderId+"/after-sales", {
    resolution_type:"re_inspect", reason:"Check only the remaining samples for this measurement.",
  }, "POST", 201)).body;
  await request(contact.ticket_id,undefined,409);
  await request(contact.ticket_id,shipped.reportId,409);
  const accepted = (await request(contact.ticket_id,stored.reportId,201)).body;
  const action = (await staff.fetch("/staff/reports/corrections/"+accepted.linked_entity_id)).body.case;
  assert.equal(action.status,"reinspection_in_progress");
  assert.equal(action.business_report_id,stored.reportId);
  assert.equal(action.affected_fact_version_id, (await pool.query(
    "select fact_version_id from report_publish_releases where id=$1",[stored.v1ReleaseId])).rows[0].fact_version_id);
  assert.deepEqual(action.frozen_item_ids,[stored.itemId]);
  assert.deepEqual(action.paused_clock_ids,[targetBefore.id]);
  assert.equal((await clock(stored.itemId)).status,"paused_platform");
  assert.deepEqual(await clock(separate.itemId),otherBefore);
  assert.equal((await pool.query("select count(*)::int n from report_correction_cases where order_id=$1",[orderId])).rows[0].n,2);
  assert.equal((await pool.query("select count(*)::int n from report_release_status_overrides where release_id=$1",[separate.v1ReleaseId])).rows[0].n,0);
  await reviewerWh2Only.client.fetch("/staff/reports/corrections/"+action.id,undefined,"GET",403);
  await custB.client.fetch("/me/business-reports/"+stored.reportId+"/corrections",undefined,"GET",403);
});

test("T60-7: ordinary support records the outbound limit; unsigned extras and other holds cannot authorize warehouse work",async()=>{
  const support=(await createStaff(["support"],"ret-limits-60",[wh1Id],true)).client;
  const inspector=(await createStaff(["inspector"],"ret-operator-60",[wh1Id],true)).client;
  const authorizer=(await createStaff(["reviewer"],"ret-approval-60",[wh1Id],true)).client;
  const request=async(tag:string,custodyState:"outbound"|"stored",responsibility:string)=>{
    const ord=await createAndPublishOrderReport({orgId:custA.orgId,userId:custA.userId,custodyState,tag});
    const ticket=(await custA.client.fetch("/me/support/cases",{
      subject:"Request a second reading", message:"Please check the original chest measurement.",
      order_id:ord.orderId,report_id:ord.reportId,taxonomy_code:"inspection_retest",
    },"POST",201)).body;
    const request=(await support.fetch("/staff/support/tickets/"+ticket.id+"/collaborations",{
      collab_type:"reinspection_retest",business_report_id:ord.reportId,affected_release_id:ord.v1ReleaseId,
      title:"Check the original measurement",instructions:"Independently verify custody before measuring.",responsibility,
    },"POST",201)).body;
    const id=request.linked_entity_id;
    const path="/staff/reports/corrections/"+id;
    const current=async()=>(await reviewerA.client.fetch(path)).body;
    return {ord,request,id,path,current};
  };

  const out=await request("LIM","outbound","platform_error");
  assert.equal(out.request.collab_type,"outbound_limitation_review");
  assert.equal((await out.current()).reinspection.stage,"outbound_review");
  await authorizer.fetch(out.path+"/reinspection/start",{authorize:true},"POST",409);
  const advisory={limitation_reason:"Sample has left warehouse custody. No remeasurement is possible.",
    resolution_note:"Review the original evidence and notify the customer of the limitation."};
  await support.fetch(out.path+"/close-limitation",advisory,"POST",403);
  const closed=(await reviewerA.client.fetch(out.path+"/close-limitation",advisory)).body;
  assert.equal(closed.case.status,"closed_with_limitations");
  assert.deepEqual(closed.reinspection.jobs,[]);

  const extra=await request("EXTRA","stored","customer_requested");
  const pending=await extra.current();
  assert.equal(pending.reinspection.stage,"scope_required");
  assert.equal(pending.case.rework_obligation_id,null);
  await authorizer.fetch(extra.path+"/reinspection/start",{authorize:true},"POST",409);
  assert.deepEqual((await extra.current()).reinspection.jobs,[]);

  const blocked=await request("HOLD","stored","platform_error");
  const work=(await authorizer.fetch(blocked.path+"/reinspection/start",{authorize:true})).body.reinspection.jobs[0];
  const dispatchId=(await pool.query("select id from dispatch_work_items where inspection_task_id=$1",[work.id])).rows[0].id;
  const leases="/staff/dispatch/work-items/"+dispatchId+"/leases";
  const lease=(await inspector.fetch(leases,{duration_minutes:30},"POST",201)).body.lease;
  const inspection="/staff/inspection-tasks/"+work.id;
  const originalView=(await inspector.fetch(inspection)).body;
  assert.equal(originalView.can_claim,true);
  const unrelated=(await support.fetch("/staff/reports/corrections",{
    business_report_id:blocked.ord.reportId,affected_release_id:blocked.ord.v1ReleaseId,
    correction_kind:"major_factual_error",severity:"major",responsibility:"platform_error",
    reason:"A different open case now holds the sample.",scope_summary:"Investigate the original published evidence independently.",
  },"POST",201)).body.case;
  assert.notEqual(unrelated.id,blocked.id);
  assert.equal((await inspector.fetch(inspection)).body.can_claim,false);
  assert(!(await inspector.fetch("/staff/desk")).body.tasks.some((t:{id:string})=>t.id===work.id));
  await inspector.fetch(inspection+"/start",{revision:originalView.revision},"POST",409);
  await reviewerA.client.fetch(blocked.path+"/revoke",{reason:"The original report is invalid. Cancel the pending repeat visit."});
  const cancelled=await blocked.current();
  assert.equal(cancelled.reinspection.jobs[0].state,"VOID");
  assert.equal((await pool.query("select status from task_execution_leases where id=$1",[lease.id])).rows[0].status,"revoked");
  assert.equal((await pool.query("select state from inspection_tasks where id=$1",[blocked.ord.taskId])).rows[0].state,"QA_APPROVED");
  assert.equal((await pool.query("select count(*)::int n from order_blocks where object_key=$1 and resolved_at is null",[unrelated.id])).rows[0].n,1);
  await authorizer.fetch(blocked.path+"/reinspection/start",{authorize:true},"POST",409);
});

test("T60-8: targeted return requires a new reading and its own original before replacing the review candidate",async()=>{
  const ord=await createAndPublishOrderReport({orgId:custA.orgId,userId:custA.userId,custodyState:"stored",tag:"NEW",secondPoint:true});
  const support=(await createStaff(["support"],"source-60",[wh1Id],true)).client;
  const risk=(await createStaff(["reviewer"],"approval-60",[wh1Id],true)).client;
  const worker=(await createStaff(["inspector"],"repeat-60",[wh1Id],true)).client;
  const correction=(await support.fetch("/staff/reports/corrections",{
    business_report_id:ord.reportId,affected_release_id:ord.v1ReleaseId,
    correction_kind:"reinspection_required",severity:"major",responsibility:"platform_error",
    reason:"Original tape position needs review.",scope_summary:"Verify the original chest measurement.",
  },"POST",201)).body.case;
  const approval="/staff/reports/corrections/"+correction.id+"/reinspection/start";
  await support.fetch(approval,{note:"Confirm the correct supplied sample."});
  const job=(await risk.fetch(approval,{authorize:true})).body.reinspection.jobs[0];
  const path="/staff/inspection-tasks/"+job.id;
  const current=async()=>(await worker.fetch(path)).body;
  await worker.fetch(path+"/start",{revision:(await current()).revision});
  const itemCode=(await pool.query("select code from warehouse_items where id=$1",[ord.itemId])).rows[0].code;
  const originSnapshot=async()=>(await pool.query(`select rt.points,ir.id,ir.component,ir.typed_value,f.fact_hash
    from report_reinspection_tasks rt join inspection_results ir on ir.task_id=rt.source_task_id
    join report_correction_cases c on c.id=rt.correction_case_id
    join report_fact_versions f on f.id=c.affected_fact_version_id
    where rt.task_id=$1 order by ir.id`,[job.id])).rows;
  const frozenOrigin=await originSnapshot();
  assert.equal(frozenOrigin.length,2);
  const checkSample=async(view:any,required:string[])=>{
    assert.equal(view.item_code,itemCode);
    assert.deepEqual(view.components,[{id:"measurement",code:itemCode}]);
    const direct=(await worker.fetch(path+"/completeness")).body;
    for(const read of [view.completeness,direct]){
      const missing=read.missing.filter((m:any)=>m.kind==="measurement");
      assert.deepEqual(missing.map((m:any)=>m.code).sort(),required);
      for(const m of missing){
        assert.equal(m.sample_id,itemCode);
        assert.equal(m.component,"measurement");
        assert.ok(m.hint_zh.includes(itemCode)&&m.hint.includes(itemCode));
        assert.doesNotMatch(m.hint_zh,/measurement/);
      }
    }
  };
  const {reinspectionComponent}=await import("../packages/core/report-reinspection");
  for(const key of ["main","measurement"]){
    assert.deepEqual(reinspectionComponent(key,ord.itemId,itemCode),{id:key,code:itemCode});
    assert.deepEqual(reinspectionComponent(key,ord.itemId,null),{id:key,code:"Item identity not verified"});
  }
  const other=randomUUID();
  assert.deepEqual(reinspectionComponent(other,ord.itemId,itemCode),{id:other,code:"Item identity not verified"});
  assert.equal(reinspectionComponent("top",ord.itemId,itemCode),"top");
  await checkSample(await current(),["chest_width","sleeve_width"]);
  let seq=0;
  const reading=async(attempt:number,value:number,attach:boolean,key="chest_width")=>{
    let photo:string|undefined;
    if(attach){
      const label='<svg width="900" height="180"><text x="24" y="96" font-size="28">Synthetic W60, attempt '+attempt+' measured '+value+' cm</text></svg>';
      const raster=sharp({create:{width:1200,height:900,channels:3,background:"#e9f2ef"}})
        .composite([{input:Buffer.from(label)}]);
      const explicit=key==="sleeve_width";
      const bytes=await (explicit?raster.withMetadata({orientation:1}):raster).jpeg().toBuffer();
      const ticket=(await worker.fetch("/media/upload-url",{kind:"shot",mime:"image/jpeg",size_bytes:bytes.length,
        task_id:job.id,point_code:key,component:"measurement",sha256:createHash("sha256").update(bytes).digest("hex")},"POST",201)).body;
      const put=new URL(ticket.upload_url);
      await worker.fetchRaw(put.pathname.slice("/api/v1".length)+put.search,bytes,"PUT");
      const shot=(await worker.fetch("/media/"+ticket.media_id+"/complete",{})).body;
      assert.equal(shot.sha256,createHash("sha256").update(bytes).digest("hex"));
      assert.deepEqual([shot.width,shot.height,shot.exif_orientation,shot.display_width,shot.display_height,
        shot.thumbnail_width,shot.thumbnail_height],[1200,900,explicit?1:null,1200,900,800,600]);
      photo=ticket.media_id;
    }
    const response=await worker.fetch(path+"/autosave",{revision:(await current()).revision,client_seq:++seq,
      results:[{item_key:key,method:"calibrated_tape",unit:"cm",component:"measurement",attempt,
        status:"RECORDED",typed_value:value,is_final:true,...(photo?{evidence_ids:[photo]}:{})}]},"POST",attach?200:422);
    if(!attach)assert.equal(response.body.error.code,"EVIDENCE_REQUIRED");
    return photo;
  };
  const submit=async(status=200)=>worker.fetch(path+"/submit",{revision:(await current()).revision},"POST",status);
  const refreeze=async()=>(await worker.fetch("/staff/reports/business/one-click-submit",{
    order_line_id:ord.lineId,report_kind:"product_inspection",reinspection_case_id:correction.id,force_refreeze:true,
  },"POST",201)).body;
  const first=await reading(1,54.5,true);
  const sleeve=await reading(1,22.6,true,"sleeve_width");
  await submit();
  const v2=await refreeze();
  for(const r of v2.render_jobs)await executeReportRenderJobIsolated(r.job.id,{workerId:"worker:w60-returned"});
  const firstVariant=v2.variants[0].id;
  await inspectCandidate(reviewerA.client,firstVariant);
  const returned=(await reviewerA.client.fetch("/staff/reports/variants/"+firstVariant+"/qa-return",{
    reason:"Confirm the tape starts at zero.",
    items:[{target_type:"measurement_point",target_ref:"chest_width",task_id:job.id,issue_category:"RETEST_PENDING",
      owner_role:"inspector",reason:"Repeat chest width with a new photo that includes the tape origin."}],
  },"POST",201)).body;
  assert.deepEqual(returned.reopened_task_ids,[job.id]);
  assert.equal((await current()).reinspection.review,null);
  const detail=await current();
  const returnedDesk=(await worker.fetch("/staff/desk")).body.tasks.find((t:any)=>t.id===job.id);
  assert.match(returnedDesk.returned_reason,/tape origin/);
  assert.equal(detail.returned_reason,returnedDesk.returned_reason);
  assert.deepEqual(detail.reinspection.returns.map((r:any)=>r.key),["chest_width"]);
  await checkSample(detail,["chest_width"]);
  const status=detail.measurement_diagram_state;
  assert.equal(status.summary.total,2);assert.equal(status.summary.recorded,1);assert.equal(status.summary.pending,1);
  const chest=status.points_state.find((p:any)=>p.check_key==="chest_width");
  assert.equal(chest.actual_value,null);assert.equal(chest.evidence_count,0);
  assert.equal(chest.name_zh,"胸宽");
  assert.equal(status.points_state.find((p:any)=>p.check_key==="sleeve_width").name_zh,"袖宽");
  assert.equal(detail.content.checks.find((p:any)=>p.key==="chest_width").zh,"胸宽");
  assert.equal(detail.content.checks.find((p:any)=>p.key==="sleeve_width").zh,"袖宽");
  assert.equal(status.points_state.find((p:any)=>p.check_key==="sleeve_width").actual_value,22.6);
  assert.equal(detail.results.find((r:any)=>r.item_key==="chest_width").current_round,false);
  assert.equal(detail.results.find((r:any)=>r.item_key==="sleeve_width").current_round,true);
  assert.equal(detail.sibling_tasks.find((t:any)=>t.id===job.id).done_count,1);
  assert.equal(detail.sibling_tasks.find((t:any)=>t.id===job.id).reinspection_code,correction.case_code);
  assert(detail.sibling_tasks.find((t:any)=>t.id===ord.taskId).original_inspection);
  assert.equal((await worker.fetch("/staff/inspection-tasks/lookup?code="+detail.public_no+"&order_id="+ord.orderId)).body.task_id,job.id);
  await submit(409); // The rejected final attempt still exists; it cannot authorize a blank resubmission.
  await reading(2,54.6,false);
  await submit(409); // No borrowing the image attached to attempt 1.
  const second=await reading(2,54.7,true);
  const third=await reading(3,54.8,true);
  await submit();
  const bound=(await pool.query(`select r.attempt,r.is_final,m.id from inspection_results r join media_assets m on m.result_id=r.id
    where r.task_id=$1 and r.item_key='chest_width' order by r.attempt`,[job.id])).rows;
  assert.deepEqual(bound,[{attempt:1,id:first,is_final:false},{attempt:2,id:second,is_final:true},{attempt:3,id:third,is_final:false}]);
  const resolution="/staff/reports/qa-returns/"+returned.return_items[0].id;
  const v3=await refreeze();
  assert.equal(v3.reused_facts,false);
  assert.equal(v3.fact_version.fact_version,3);
  assert.notEqual(v2.fact_version.fact_hash,v3.fact_version.fact_hash);
  const lookup=(v:any,key:string)=>v.fact_version.facts.inspection_results.find((t:{item_key:string})=>t.item_key===key);
  assert.equal(lookup(v3,"chest_width").typed_value,54.7);
  assert.equal(lookup(v3,"chest_width").attempt,2);
  assert.deepEqual(lookup(v3,"sleeve_width"),lookup(v2,"sleeve_width"));
  assert(v3.fact_version.facts.evidence_index.some((e:{evidence_id:string})=>e.evidence_id===sleeve));
  assert(v3.fact_version.facts.evidence_index.some((e:{evidence_id:string})=>e.evidence_id===second));
  assert(!v3.fact_version.facts.evidence_index.some((e:{evidence_id:string})=>e.evidence_id===first));
  const old=(await pool.query("select facts,fact_hash from report_fact_versions where id=$1",[v2.fact_version.id])).rows[0];
  assert.equal(old.fact_hash,v2.fact_version.fact_hash);
  assert.equal(old.facts.inspection_results.find((p:{item_key:string})=>p.item_key==="chest_width").typed_value,54.5);
  assert(old.facts.evidence_index.some((e:{evidence_id:string})=>e.evidence_id===first));
  for(const r of v3.render_jobs)await executeReportRenderJobIsolated(r.job.id,{workerId:"worker:w60-second"});
  const workbench=async()=>(await reviewerA.client.fetch("/staff/reports/business/"+ord.reportId+"/qa-workbench")).body;
  const pending=await workbench();
  assert.deepEqual(pending.revision_diff.compared_fact_versions,[2,3]);
  assert.deepEqual(pending.revision_diff.measurement_and_fact_diffs.map((d:any)=>
    [d.item_key,d.change,d.before_value,d.after_value]),[["chest_width","modified",54.5,54.7]]);
  assert.deepEqual(pending.published_baseline_diff.compared_fact_versions,[1,3]);
  assert.equal(pending.published_baseline_diff.measurement_and_fact_diffs.find(
    (d:any)=>d.item_key==="chest_width").before_value,54.2);
  const previousReturn=returned.return_items[0].id;
  const checkPendingFilter=async(status:string|null)=>{
    const filter="?issue_category=RETEST_PENDING";
    const queue=(await reviewerA.client.fetch("/staff/reports/qa-queue"+filter)).body.queue;
    const card=queue.find((r:any)=>r.id===ord.reportId);
    assert.equal(!!card,!!status);
    if(status) assert.equal(card.open_return_count,1);
    const detail=(await reviewerA.client.fetch("/staff/reports/business/"+ord.reportId+"/qa-workbench"+filter)).body;
    for(const bucket of [detail.filtered_issues,detail.issue_buckets.RETEST_PENDING]) {
      assert.deepEqual(bucket.filter((it:any)=>it.source==="qa_return_item")
        .map((it:any)=>[it.return_item_id,it.status]),status?[[previousReturn,status]]:[]);
    }
  };
  const cannotApprove=async(status:string)=>{
    await checkPendingFilter(status);
    const detail=await workbench();
    assert(detail.return_items.some((r:any)=>r.id===previousReturn&&r.status===status&&r.pending_for_current));
    assert(Object.values(detail.locale_readiness).every((v:any)=>
      v.blockers.includes("OPEN_RETURN_ITEMS:1")&&!v.ready_for_publish));
    const candidate=v3.variants[0].id;
    const review=await reviewerA.client.fetch("/staff/reports/variants/"+candidate+"/qa-review",{
      ...await inspectCandidate(reviewerA.client,candidate),decision:"approve"},"POST",409);
    assert.equal(review.body.error.code,"REPORT_QA_RETURNS_OPEN");
    const blocked=await reviewerA.client.fetch("/staff/reports/business/"+ord.reportId+"/publish-release",{
      expected_fact_version_id:v3.fact_version.id,release_kind:"amendment"},"POST",409);
    assert.equal(blocked.body.error.code,"REPORT_QA_RETURNS_OPEN");
  };
  await cannotApprove("open");
  await worker.fetch(resolution+"/resolve",{resolution_note:"New reading and photo include the zero mark.",after_snapshot:{typed_value:54.7}});
  await cannotApprove("resolved");
  await reviewerA.client.fetch(resolution+"/verify",{});
  await checkPendingFilter(null);
  assert(!(await workbench()).return_items.some((r:any)=>r.id===previousReturn&&r.pending_for_current));
  for(const variant of v3.variants)await reviewerA.client.fetch("/staff/reports/variants/"+variant.id+"/qa-review",{
    ...await inspectCandidate(reviewerA.client,variant.id),decision:"approve",comment:"Original and replacement checked independently."});
  const published=(await reviewerA.client.fetch("/staff/reports/business/"+ord.reportId+"/publish-release",{
    expected_fact_version_id:v3.fact_version.id,release_kind:"amendment"})).body;
  assert.equal(published.release.fact_version_id,v3.fact_version.id);
  assert.deepEqual(await originSnapshot(),frozenOrigin);
});

test("T60-9: a linked support resolution serializes with a physical reinspection upgrade", async () => {
  const support=(await createStaff(["support"],"close-race-60",[wh1Id],true)).client;
  const ord=await createAndPublishOrderReport({orgId:custA.orgId,userId:custA.userId,custodyState:"stored",tag:"TICKETLOCK"});
  const ticket=(await custA.client.fetch("/me/support/cases",{
    subject:"Review an existing report", message:"Please check what the report describes.",
    order_id:ord.orderId, report_id:ord.reportId, taxonomy_code:"inspection_retest",
  },"POST",201)).body;
  const linked=(await support.fetch(`/staff/support/tickets/${ticket.id}/collaborations`,{
    collab_type:"report_correction", business_report_id:ord.reportId, affected_release_id:ord.v1ReleaseId,
    title:"Review the original report", instructions:"Review the existing approved written finding.",
    correction_kind:"major_factual_error", responsibility:"platform_error",
  },"POST",201)).body;
  assert(linked.linked_entity_id);
  const startPath=`/staff/reports/corrections/${linked.linked_entity_id}/reinspection/start`;
  const closer=await pool.connect();
  let start:Promise<unknown>|undefined;
  let waited=false;
  try {
    await closer.query("begin");
    const pid=(await closer.query("select pg_backend_pid() id")).rows[0].id;
    // Synthetic concurrent resolution has won the ticket lock but has not committed.
    await closer.query("update tickets set state='resolved', resolved_at=now() where id=$1",[ticket.id]);
    start=reviewerA.client.fetch(startPath,{note:"Review whether an actual second visit is possible."},"POST",409);
    void start.catch(()=>{});
    for (let i=0;i<100&&!waited;i++) {
      waited=(await pool.query("select exists(select 1 from pg_stat_activity a where $1::int=ANY(pg_blocking_pids(a.pid))) as waited",[pid])).rows[0].waited;
      if(!waited) await new Promise(resolve=>setTimeout(resolve,20));
    }
    await closer.query("commit");
  } finally {
    await closer.query("rollback");
    closer.release();
  }
  const denied=await start as {body:{error:{code:string}}};
  assert(waited,"Physical upgrade must wait for the existing ticket decision to commit");
  assert.equal(denied.body.error.code,"CASE_CLOSED");
  const physical=(await pool.query("select status from report_correction_cases where id=$1",[linked.linked_entity_id])).rows[0];
  assert.notEqual(physical.status,"reinspection_in_progress");
  assert.equal((await pool.query("select count(*)::int n from report_reinspection_tasks where correction_case_id=$1",[linked.linked_entity_id])).rows[0].n,0);
  const reopened=(await support.fetch(`/staff/support/tickets/${ticket.id}/reopen`,{
    reason:"New evidence warrants checking whether a physical visit is possible.",
  })).body;
  assert.equal(reopened.state,"waiting_internal");
  const active=(await reviewerA.client.fetch(startPath,{note:"Physical review after reopening the linked case."})).body;
  assert.equal(active.case.status,"reinspection_in_progress");
  const staffEvents=`/staff/tickets/${ticket.id}/events`;
  const claimed=(await support.fetch(staffEvents,{kind:"claim",revision:reopened.revision})).body;
  const stillPending=await support.fetch(staffEvents,{
    kind:"resolve",revision:claimed.revision,body:"Resolution attempted while the second visit is still open.",
  },"POST",409);
  assert.equal(stillPending.body.error.code,"INVALID_STATE");
});
