import { extractPdfText } from "./_helpers/pdf-inspection";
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
const { S3CompatibleStorageProvider, canonicalizeQuery } = await import("../packages/core/object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { executeReportRenderJobIsolated } = await import("../packages/core/report-renderer");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

const ACCESS_KEY = "QCWW56TESTKEY";
const SECRET_KEY = "qcw-w56-report-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w56-reports";
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();

function verifySigV4W56(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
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
  if (!verifySigV4W56(req, fullUrl, payload)) {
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
    res.writeHead(200, {
      "content-length": String(obj.body.length),
      "content-type": obj.contentType,
      etag: obj.etag,
      "x-amz-version-id": obj.versionId,
    });
    res.end(obj.body);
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
      [userId, `EMP56-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW56${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let translatorA: Awaited<ReturnType<typeof createStaff>>;
let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let locId: string;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

let enOrderId: string;
let enLineId: string;
let enTaskId: string;
let enReportId: string;
let enReportCode: string;
let enV1PdfSha256: string;
let enV1ReleaseId: string;
let enV1ReleaseCode: string;

let draftReportId: string;
let draftReportCode: string;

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
      providerKey: "w56-test-s3",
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
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳56交付仓', 'Shenzhen W56 Delivery Hub', 'active', true, true, true, true)`,
    [whId, `WH56-${whId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC56-${locId.slice(0, 4)}`, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-220", [whId]);
  tplAdmin = await createStaff(["template_admin"], "tpla-220", [whId]);
  reviewerA = await createStaff(["reviewer"], "rev-220", [whId]);
  inspectorA = await createStaff(["inspector"], "insp-220", [whId]);
  translatorA = await createStaff(["inspector"], "trans-220", [whId]);
  custA = await createCustomer("custA-220");
  custB = await createCustomer("custB-220");

  // Seed & publish all five report templates cleanly under SoD
  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  // Create en-US only order for Customer A + formula-like measurement note to test CSV sanitization + 15d free storage
  enOrderId = randomUUID();
  enLineId = randomUUID();
  const pkgId = randomUUID();
  const expId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  enTaskId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 9900, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US","storage_policy_snapshot":{"free_days":15,"timezone":"Asia/Shanghai","policy_version":"2026-w56"}}'::jsonb)`,
    [enOrderId, custA.orgId, custA.userId, `QW56EN${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [enLineId, custA.orgId, enOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Jacket-W56"}'::jsonb, true)`,
    [expId, enLineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P56-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [itemId, `ITM56-${itemId.slice(0, 5)}`, custA.orgId, pkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, custA.orgId, enLineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements','visual']::text[])`,
    [enTaskId, enLineId, linkId, tplRef.template_version_id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '55.4'::jsonb, 'cm', 'calibrated_tape', '=SUM(1+2)@formula', true, $3)`,
    [randomUUID(), enTaskId, inspectorA.userId],
  );

  // Include a source-language observation and its boolean companion. A share
  // for a supplemental locale must use the approved translation, not this raw
  // record, the source-language method or a draft.
  await pool.query(
    `INSERT INTO inspection_results (task_id, item_key, component, attempt, status, typed_value, method, is_final, recorded_by)
     VALUES ($1, 'label', 'visual', 1, 'RECORDED', '"Blue trim on collar"'::jsonb, 'Fixture light booth', true, $2),
            ($1, 'appearance', 'visual', 1, 'RECORDED', 'true'::jsonb, 'Fixture light booth', true, $2)`,
    [enTaskId, inspectorA.userId],
  );

  // One-click submit, render en-US, independent QA approve, and publish v1 release!
  const submitted = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    {
      order_line_id: enLineId,
      report_kind: "product_inspection",
      notes: "Initial en-US delivery setup",
    },
    "POST",
    201,
  );
  enReportId = submitted.body.business_report.id;
  enReportCode = submitted.body.business_report.report_code;

  for (const rj of submitted.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w56-init" });
  }
  const variantsRes = await inspectorA.client.fetch(`/staff/reports/business/${enReportId}`);
  for (const v of variantsRes.body.variants as Array<{ id: string }>) {
    await reviewerA.client.fetch(
      `/staff/reports/variants/${v.id}/qa-review`,
      { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "Independent QA approved for Wave 56" },
      "POST",
      200,
    );
  }
  const pubRes = await reviewerA.client.fetch(
    `/staff/reports/business/${enReportId}/publish-release`,
    { release_kind: "initial_delivery", notes: "Publish W56 initial delivery" },
    "POST",
    200,
  );
  enV1ReleaseId = String(pubRes.body.release.id);
  enV1ReleaseCode = String(pubRes.body.release.release_code);
  const enPdfManifest = (pubRes.body.release.published_variants_manifest as Array<{ locale: string; artifact_kind: string; sha256: string }>).find(
    (m) => m.locale === "en-US" && m.artifact_kind === "pdf",
  );
  assert(enPdfManifest);
  enV1PdfSha256 = enPdfManifest.sha256;

  // Also create an UNPUBLISHED draft business report on custA to verify strict draft hiding
  const draftOrderId = randomUUID();
  const draftLineId = randomUUID();
  const draftExpId = randomUUID();
  const draftItemId = randomUUID();
  const draftLinkId = randomUUID();
  const draftTaskId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 5000, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US"}'::jsonb)`,
    [draftOrderId, custA.orgId, custA.userId, `QW56DR${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [draftLineId, custA.orgId, draftOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Draft-Item"}'::jsonb, true)`,
    [draftExpId, draftLineId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [draftItemId, `DRF56-${draftItemId.slice(0, 5)}`, custA.orgId, pkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [draftLinkId, custA.orgId, draftLineId, draftExpId, draftItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [draftTaskId, draftLineId, draftLinkId, tplRef.template_version_id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1, $2, 'sleeve_length', 'measurement', 1, 'RECORDED', '61.2'::jsonb, 'cm', 'calibrated_tape', true, $3)`,
    [randomUUID(), draftTaskId, inspectorA.userId],
  );
  const draftInit = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: draftLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  draftReportId = draftInit.body.business_report.id;
  draftReportCode = draftInit.body.business_report.report_code;
});

after(async () => {
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T56-1 (E517 · Customer Report Center Isolation, Draft Hiding, Exact Downloads & Sanitized CSV)", async () => {
  // 1. Customer list shows ONLY published report, never draftReportId, and exposes zero staff/device IDs
  const listRes = await custA.client.fetch("/me/business-reports");
  const ids = (listRes.body.items as Array<{ business_report_id: string }>).map((x) => x.business_report_id);
  assert(ids.includes(enReportId));
  assert(!ids.includes(draftReportId), "Unpublished draft report must never appear in customer list");

  const rawListJson = JSON.stringify(listRes.body);
  assert(!rawListJson.includes(inspectorA.userId), "Must never expose inspector staff ID");
  assert(!rawListJson.includes(reviewerA.userId), "Must never expose reviewer staff ID");
  assert(!rawListJson.includes("EMP56-"), "Must never expose employee_no");
  assert(!rawListJson.includes("workstation"), "Must never expose workstation fields");

  // 2. Customer detail & draft report 404 & cross-tenant 404
  await custA.client.fetch(`/me/business-reports/${draftReportId}`, undefined, "GET", 404);
  await custA.client.fetchRaw(`/me/business-reports/${draftReportId}/file?locale=en-US&format=pdf`, undefined, "GET", 404);
  await custB.client.fetch(`/me/business-reports/${enReportId}`, undefined, "GET", 404);
  await custB.client.fetchRaw(`/me/business-reports/${enReportId}/file?locale=en-US&format=pdf`, undefined, "GET", 404);
  await custB.client.fetchRaw(`/me/business-reports/${enReportId}/export.csv`, undefined, "GET", 404);

  const detail = await custA.client.fetch(`/me/business-reports/${enReportId}`);
  assert.equal(detail.body.report_code, enReportCode);
  assert.deepEqual(detail.body.available_additional_locales, ["zh-CN"]);
  const membership=(await pool.query(
    "select w.id,w.code from order_line_item_links l join warehouse_items w on w.id=l.item_id where l.order_line_id=$1",
    [enLineId],
  )).rows;
  assert.equal(membership.length,1);
  assert.deepEqual(detail.body.review_items,[{
    item_id:membership[0].id,code:membership[0].code,custody:"in_warehouse",
    can_request_reinspection:["report_ready","action_pending"].includes(detail.body.order_state),
  }]);
  await custA.client.fetch("/me/support/cases",{
    subject:"Invalid review source",message:"This inspection is not published.",taxonomy_code:"inspection_retest",
    order_id:enOrderId,report_id:draftReportId,affected_release_id:enV1ReleaseId,item_id:membership[0].id,
    report_review_intent:"reinspection_request",
  },"POST",404);
  assert(Array.isArray(detail.body.downstream_actions) && detail.body.downstream_actions.length === 4);
  for (const act of detail.body.downstream_actions as Array<{ href: string }>) {
    assert(act.href.startsWith(`/orders/${detail.body.order_public_no}?`), `Expected public_no href, got ${act.href}`);
  }
  assert(detail.body.verification_url.endsWith(`/verify/report/${enReportCode}`));
  assert(String(detail.body.verification_qr_svg).includes("<svg"));

  // 3. Exact PDF & HTML downloads matching published SHA-256 and non-self-referential QR link
  const pdfDl = await custA.client.fetchRaw(`/me/business-reports/${enReportId}/file?locale=en-US&format=pdf`, undefined, "GET", 200);
  assert.equal(pdfDl.buffer.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.equal(sha256(pdfDl.buffer), enV1PdfSha256);
  assert.equal(pdfDl.headers.get("x-report-sha256"), enV1PdfSha256);
  const extractedPdfText = await extractPdfText(pdfDl.buffer);
  assert(extractedPdfText.includes(`/verify/report/${enReportCode}`), "PDF must embed own-domain verification path");
  assert(!extractedPdfText.includes(enV1PdfSha256), "PDF must NOT contain its own self-referential SHA-256");

  const htmlDl = await custA.client.fetchRaw(`/me/business-reports/${enReportId}/file?locale=en-US&format=html`, undefined, "GET", 200);
  const htmlStr = htmlDl.buffer.toString("utf8");
  assert(htmlStr.includes(`/verify/report/${enReportCode}`));
  assert(htmlDl.headers.get("content-security-policy")?.includes("default-src 'none'"));

  // Missing unpublished zh-CN pdf returns localized 404 error
  const miss = await custA.client.fetch(`/me/business-reports/${enReportId}/file?locale=zh-CN&format=pdf`, undefined, "GET", 404);
  assert.equal(miss.body.error.code, "REPORT_PUBLISHED_VARIANT_NOT_FOUND");

  // 4. CSV export neutralizes formula injection & hides internal IDs
  const csvRes = await custA.client.fetchRaw(`/me/business-reports/${enReportId}/export.csv`, undefined, "GET", 200);
  const csvText = csvRes.buffer.toString("utf8");
  assert(csvText.includes("'=SUM(1+2)@formula"), "Formula injection cell must be escaped with leading quote");
  assert(!csvText.includes(inspectorA.userId));
});

test("T56-2 (E517 · Controlled Business Report Sharing, Restrictions, Immediate Revocation & 064 DB Guard)", async () => {
  // 1. Disallow cross-tenant share creation and unpublished locale sharing
  await custB.client.fetch(`/me/business-reports/${enReportId}/shares`, { allowed_locales: ["en-US"] }, "POST", 404);
  await custA.client.fetch(`/me/business-reports/${enReportId}/shares`, { allowed_locales: ["zh-CN"] }, "POST", 422);

  // 2. Create share allowing PDF download
  const created1 = await custA.client.fetch(
    `/me/business-reports/${enReportId}/shares`,
    { allowed_locales: ["en-US"], recipient_label: "Factory-QA", allow_pdf_download: true, ttl_hours: 48 },
    "POST",
    201,
  );
  const token1 = String(created1.body.token);
  assert(token1.length >= 32);
  assert(created1.body.share_url.endsWith(`/r/b/${token1}`));

  // Verify raw token is NEVER stored in DB (neither business_report_shares nor idempotency_keys.response)
  const dbRow = (await pool.query(`SELECT token_hash, token_preview FROM business_report_shares WHERE id = $1`, [created1.body.share.id])).rows[0];
  assert.equal(dbRow.token_hash, sha256(token1));
  assert(!JSON.stringify(dbRow).includes(token1));
  const idempLeak = await pool.query(`SELECT response FROM idempotency_keys WHERE response::text LIKE $1`, [`%${token1}%`]);
  assert.equal(idempLeak.rowCount, 0, "idempotency_keys.response must never contain plaintext share token");

  // 3. Unauthenticated public share read + headers + PDF download
  const anon = new Client();
  const pubView = await anon.fetch(`/public/business-report-shares/${token1}`, undefined, "GET", 200);
  assert.equal(pubView.headers.get("cache-control"), "private, no-store");
  assert.equal(pubView.headers.get("referrer-policy"), "no-referrer");
  assert.equal(pubView.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(pubView.body.report_code, enReportCode);
  assert(!JSON.stringify(pubView.body).includes(inspectorA.userId));
  assert(!JSON.stringify(pubView.body).includes("EMP56-"));
  assert(JSON.stringify(pubView.body.sanitized_facts).includes("Blue trim on collar"));
  assert(!JSON.stringify(pubView.body).includes("Fixture light booth"));

  const sharedPdf = await anon.fetchRaw(`/public/business-report-shares/${token1}/file?locale=en-US&format=pdf`, undefined, "GET", 200);
  assert.equal(sha256(sharedPdf.buffer), enV1PdfSha256);

  // 4. Online-only share blocks PDF download with 403
  const createdNoPdf = await custA.client.fetch(
    `/me/business-reports/${enReportId}/shares`,
    { allowed_locales: ["en-US"], allow_pdf_download: false, ttl_hours: 24 },
    "POST",
    201,
  );
  await anon.fetch(`/public/business-report-shares/${createdNoPdf.body.token}/file?locale=en-US&format=pdf`, undefined, "GET", 403);
  await anon.fetchRaw(`/public/business-report-shares/${createdNoPdf.body.token}/file?locale=en-US&format=html`, undefined, "GET", 200);

  // 5. Revoke share immediately blocks public read & download with 410 + noindex/no-store headers
  await custB.client.fetch(`/me/business-report-shares/${created1.body.share.id}/revoke`, {}, "POST", 404);
  await custA.client.fetch(`/me/business-report-shares/${created1.body.share.id}/revoke`, { reason: "Done sharing" }, "POST", 200);
  await custA.client.fetch(`/me/business-report-shares/${created1.body.share.id}/revoke`, {}, "POST", 409);

  const afterRevoke = await anon.fetch(`/public/business-report-shares/${token1}`, undefined, "GET", 410);
  assert.equal(afterRevoke.body.error.code, "REPORT_SHARE_UNAVAILABLE");
  assert.equal(afterRevoke.headers.get("cache-control"), "private, no-store");
  assert.equal(afterRevoke.headers.get("x-robots-tag"), "noindex, nofollow");
  await anon.fetch(`/public/business-report-shares/${token1}/file?locale=en-US&format=pdf`, undefined, "GET", 410);

  // 6. DB 55000 trigger blocks physical delete or unrevoking
  await assert.rejects(
    () => pool.query(`DELETE FROM business_report_shares WHERE id = $1`, [created1.body.share.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE business_report_shares SET revoked_at = NULL, revoked_by = NULL WHERE id = $1`, [created1.body.share.id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T56-3 (E518 · QR Verification, Historical Superseded Hash Check, Leakage Block & Append-Only Audit)", async () => {
  const anon = new Client();

  // 1. Valid current by code + by v1 PDF hash
  const vCurrent = await anon.fetch(`/public/reports/verify/${enReportCode}?pdf_sha256=${enV1PdfSha256}`);
  assert.equal(vCurrent.body.status, "valid_current");
  assert.equal(vCurrent.body.current_release_code, enV1ReleaseCode);
  assert(!JSON.stringify(vCurrent.body).includes(inspectorA.userId));
  assert(!JSON.stringify(vCurrent.body).includes(reviewerA.userId));

  // 2. Hash mismatch & Not found (including unpublished draft code)
  const vMismatch = await anon.fetch(
    `/public/reports/verify/${enReportCode}`,
    { pdf_sha256: "f".repeat(64) },
    "POST",
    200,
  );
  assert.equal(vMismatch.body.status, "hash_mismatch");

  const vDraft = await anon.fetch(`/public/reports/verify/${draftReportCode}`);
  assert.equal(vDraft.body.status, "not_found");
  const vMissing = await anon.fetch(`/public/reports/verify/RB-NONEXISTENT-9999`);
  assert.equal(vMissing.body.status, "not_found");
  const vShort = await anon.fetch(`/public/reports/verify/X`);
  assert.equal(vShort.body.status, "not_found");
  await anon.fetch(`/public/reports/verify/%E0%A4%A`, undefined, "GET", 400);

  // 3. Publish Fact v2 amendment release -> checking v1 PDF hash must now report valid_superseded!
  await pool.query(
    `UPDATE inspection_results SET typed_value = '55.8'::jsonb, reason = 'Rechecked v2 calibration', recorded_at = now()
     WHERE task_id = $1 AND item_key = 'chest_width'`,
    [enTaskId],
  );
  const v2Init = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    {
      order_line_id: enLineId,
      report_kind: "product_inspection",
      force_refreeze: true,
      notes: "Fact v2 update",
    },
    "POST",
    201,
  );
  assert.equal(v2Init.body.fact_version.fact_version, 2);
  for (const rj of v2Init.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w56-v2" });
  }
  for (const v of v2Init.body.variants as Array<{ id: string }>) {
    await reviewerA.client.fetch(
      `/staff/reports/variants/${v.id}/qa-review`,
      { ...await inspectCandidate(reviewerA.client, v.id), decision: "approve", note: "v2 QA approved" },
      "POST",
      200,
    );
  }
  const v2Pub = await reviewerA.client.fetch(
    `/staff/reports/business/${enReportId}/publish-release`,
    { release_kind: "amendment", notes: "Publish v2 amendment" },
    "POST",
    200,
  );
  const v2PdfSha = (v2Pub.body.release.published_variants_manifest as Array<{ locale: string; artifact_kind: string; sha256: string }>).find(
    (m) => m.locale === "en-US" && m.artifact_kind === "pdf",
  )!.sha256;

  const checkOldOnV2 = await anon.fetch(`/public/reports/verify/${enReportCode}?pdf_sha256=${enV1PdfSha256}`);
  assert.equal(checkOldOnV2.body.status, "valid_superseded");
  assert.equal(checkOldOnV2.body.matched_release_code, enV1ReleaseCode);
  assert.equal(checkOldOnV2.body.superseded_by_release_code, v2Pub.body.release.release_code);

  const checkNewOnV2 = await anon.fetch(`/public/reports/verify/${enReportCode}?pdf_sha256=${v2PdfSha}`);
  assert.equal(checkNewOnV2.body.status, "valid_current");
  assert.equal(checkNewOnV2.body.current_fact_version, 2);

  // 4. Verify append-only trigger (55000) on report_verification_events
  const evRow = (await pool.query<{ id: string }>(`SELECT id FROM report_verification_events ORDER BY id DESC LIMIT 1`)).rows[0];
  await assert.rejects(
    () => pool.query(`UPDATE report_verification_events SET result_status = 'revoked' WHERE id = $1`, [evRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM report_verification_events WHERE id = $1`, [evRow.id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T56-4 (E517 · Supplemental Locale Request -> Auto-Fulfilled On Publish -> Preserved Free Storage -> 064 Guard)", async () => {
  // Capture current free_storage_until before supplemental zh-CN publish
  const beforeDetail = await custA.client.fetch(`/me/business-reports/${enReportId}`);
  const freeUntilBefore = beforeDetail.body.releases.find((r: { release_kind: string }) => r.release_kind === "initial_delivery")?.free_storage_until;

  // 1. Reject already delivered en-US locale request (409)
  const dupDelivered = await custA.client.fetch(
    `/me/business-reports/${enReportId}/locale-requests`,
    { locale: "en-US" },
    "POST",
    409,
  );
  assert.equal(dupDelivered.body.error.code, "REPORT_LOCALE_ALREADY_DELIVERED");

  // 2. Customer requests supplemental zh-CN translation (201) + duplicate blocked (409)
  const reqZh = await custA.client.fetch(
    `/me/business-reports/${enReportId}/locale-requests`,
    { locale: "zh-CN", reason: "Need Chinese copy for supplier factory team" },
    "POST",
    201,
  );
  assert.equal(reqZh.body.status, "requested");
  assert.equal(reqZh.body.requested_locale, "zh-CN");

  const dupOpen = await custA.client.fetch(
    `/me/business-reports/${enReportId}/locale-requests`,
    { locale: "zh-CN" },
    "POST",
    409,
  );
  assert.equal(dupOpen.body.error.code, "REPORT_LOCALE_REQUEST_ALREADY_OPEN");

  // 3. Staff provisions supplemental zh-CN variant -> resolve translation blocker -> render -> QA approve -> publish supplemental release
  const supRes = await superAdmin.client.fetch(
    `/staff/reports/business/${enReportId}/supplement-locale`,
    { locale: "zh-CN" },
    "POST",
    201,
  );
  for (const sv of supRes.body.variants as Array<{ id: string }>) {
    await superAdmin.client.fetch(
      `/staff/reports/variants/${sv.id}/translations`,
      {
        translations: [
          {
            source_key: `result:${enTaskId}:measurement:chest_width:reason`,
            source_text: "Rechecked v2 calibration",
            translated_text: "复检校准说明",
            source_kind: "human",
          },
          {
            source_key: `result:${enTaskId}:visual:label:typed_value`,
            source_text: "Blue trim on collar",
            translated_text: "衣领处可见蓝色包边",
            source_kind: "human",
          },
        ],
      },
      "POST",
      200,
    );
    const enq = await inspectorA.client.fetch(`/staff/reports/variants/${sv.id}/render-jobs`, {}, "POST", 201);
    await executeReportRenderJobIsolated(enq.body.job.id, { workerId: "worker:w56-zh" });
    await reviewerA.client.fetch(
      `/staff/reports/variants/${sv.id}/qa-review`,
      { ...await inspectCandidate(reviewerA.client, sv.id), decision: "approve", note: "zh-CN QA approved" },
      "POST",
      200,
    );
  }
  const supPub = await reviewerA.client.fetch(
    `/staff/reports/business/${enReportId}/publish-release`,
    { release_kind: "supplemental_locale", target_locales: ["zh-CN"], notes: "Supplemental zh-CN delivery" },
    "POST",
    200,
  );

  // 4. Customer detail shows request auto-fulfilled & zh-CN PDF downloadable & free storage preserved!
  const afterDetail = await custA.client.fetch(`/me/business-reports/${enReportId}`);
  const fulfilled = (afterDetail.body.locale_requests as Array<{ id: string; status: string; fulfilled_release_id: string }>).find(
    (r) => r.id === reqZh.body.id,
  );
  assert.equal(fulfilled?.status, "fulfilled");
  assert.equal(fulfilled?.fulfilled_release_id, supPub.body.release.id);
  // Supplemental delivery stays readable but is not a new physical source.
  const physicalRelease=afterDetail.body.review_release;
  assert.equal(physicalRelease.release_id,beforeDetail.body.releases[0].release_id);
  assert.equal(physicalRelease.fact_version,2);
  assert.notEqual(physicalRelease.release_id,supPub.body.release.id);
  const selected=afterDetail.body.review_items[0];
  assert.equal(selected.can_request_reinspection,true);
  const review={
    subject:"Review the sleeve",message:"Please check the sample listed on my amended report.",
    taxonomy_code:"inspection_retest",order_id:enOrderId,report_id:enReportId,
    affected_release_id:physicalRelease.release_id,item_id:selected.item_id,report_review_intent:"reinspection_request",
  };
  const supportPath="/me/support/cases";
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {ReportSampleSupport}=await import("../app/customer-support");
  const {LocaleContext}=await import("../app/locale-context");
  for(const locale of ["en-US","zh-CN"] as const) {
    const markup=renderToStaticMarkup(createElement(LocaleContext.Provider,
      {value:{locale,saving:false,switchLocale:async()=>{}}},
      createElement(ReportSampleSupport,{report:afterDetail.body,reload:()=>{}})));
    assert(markup.includes(physicalRelease.release_code));
    assert(!markup.includes(supPub.body.release.id));
    assert.match(markup,/<select[^>]*name="report_review_intent"[^>]*required/);
    assert.match(markup,/<option value="" disabled="" selected="">/);
    assert.doesNotMatch(markup,/<option value="reinspection_request"[^>]*selected/);
    assert(markup.includes(locale==="zh-CN"?"请选择申请类型":"Choose a request"));
  }
  const sourcePath="/me/support/overview?include_sources=1&source_item="+encodeURIComponent(selected.code);
  const byItem=(await custA.client.fetch(sourcePath)).body.sources;
  assert.equal(byItem.item.item_id,selected.item_id);
  assert(byItem.reports.some((row:{id:string})=>row.id===enReportId));
  assert.deepEqual((await custB.client.fetch(sourcePath)).body.sources.reports,[]);
  const ambiguous={...review,affected_release_id:undefined,report_review_intent:undefined};
  assert.equal((await custA.client.fetch(supportPath,ambiguous,"POST",409)).body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  for(const wrong of [supPub.body.release.id,enV1ReleaseId]) {
    const denied=await custA.client.fetch(supportPath,{...review,affected_release_id:wrong},"POST",409);
    assert.equal(denied.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  }
  const opened=(await custA.client.fetch(supportPath,review,"POST",201)).body;
  const original={release_code:physicalRelease.release_code,fact_version:2,intent:"reinspection_request"};
  assert.deepEqual((await custA.client.fetch("/cases/"+opened.id)).body.source.report_release,original);
  const staffDesk=(await superAdmin.client.fetch("/staff/support/tickets/"+opened.id)).body;
  assert.deepEqual(staffDesk.source.report_release,original);
  assert.deepEqual(staffDesk.eligible_reports.map((row:{affected_release_id:string})=>row.affected_release_id),
    [physicalRelease.release_id]);
  const freeUntilAfter = afterDetail.body.releases.find((r: { release_kind: string }) => r.release_kind === "initial_delivery")?.free_storage_until;
  assert.equal(freeUntilAfter, freeUntilBefore);

  const zhPdfDl = await custA.client.fetchRaw(`/me/business-reports/${enReportId}/file?locale=zh-CN&format=pdf`, undefined, "GET", 200);
  const zhText = await extractPdfText(zhPdfDl.buffer);
  assert(zhText.includes("官方扫码/网址验真") || zhText.includes("标准质检报告"), "zh-CN supplemental PDF must contain Chinese typography");

  // The bearer may read only the reviewed zh-CN rendering and its matching
  // observations. The account owner and QA retain the original evidence.
  const zhShare = await custA.client.fetch(
    `/me/business-reports/${enReportId}/shares`,
    { release_id: supPub.body.release.id, allowed_locales: ["zh-CN"], allow_pdf_download: false },
    "POST", 201,
  );
  const anon = new Client();
  const zhPath = `/public/business-report-shares/${zhShare.body.token}`;
  const view = await anon.fetch(zhPath, undefined, "GET", 200);
  assert.deepEqual(view.body.allowed_locales, ["zh-CN"]);
  assert.equal(view.body.artifacts.length, 1);
  assert.equal(view.body.artifacts[0].locale, "zh-CN");
  assert.equal(view.body.artifacts[0].artifact_kind, "online_document");
  const publicRows = view.body.sanitized_facts.measurements as Array<{ item_key:string; typed_value:unknown; status:string }>;
  assert.equal(publicRows.find(r=>r.item_key==="label")?.typed_value, "衣领处可见蓝色包边");
  assert.equal(publicRows.find(r=>r.item_key==="appearance")?.typed_value, true);
  assert.equal(publicRows.find(r=>r.item_key==="chest_width")?.typed_value, 55.8);
  assert.equal(publicRows.find(r=>r.item_key==="label")?.status, "RECORDED");
  assert(!/Blue trim on collar|Fixture light booth|Rechecked v2 calibration/.test(JSON.stringify(view.body)));
  const online = await anon.fetchRaw(zhPath+"/file?locale=zh-CN&format=html", undefined, "GET", 200);
  assert.equal(sha256(online.buffer), view.body.artifacts[0].sha256);
  assert(online.buffer.toString("utf8").includes("衣领处可见蓝色包边"));
  assert(!online.buffer.toString("utf8").includes("Blue trim on collar"));
  await anon.fetch(zhPath+"/file?locale=en-US&format=html", undefined, "GET", 403);
  await anon.fetch(zhPath+"/file?locale=zh-CN&format=pdf", undefined, "GET", 403);
  assert(JSON.stringify(afterDetail.body.sanitized_facts).includes("Blue trim on collar"));
  const internalView = await reviewerA.client.fetch(`/staff/reports/business/${enReportId}`);
  assert(JSON.stringify(internalView.body).includes("Blue trim on collar"));
  await custA.client.fetch(`/me/business-report-shares/${zhShare.body.share.id}/revoke`, {}, "POST", 200);
  await anon.fetch(zhPath, undefined, "GET", 410);

  // 5. Terminal customer_report_locale_requests 55000 immutability guard
  await assert.rejects(
    () => pool.query(`UPDATE customer_report_locale_requests SET status = 'cancelled' WHERE id = $1`, [reqZh.body.id]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM customer_report_locale_requests WHERE id = $1`, [reqZh.body.id]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T56-5 (E519 · Three Services × Two Locales Public Samples Clearly Badged as Test + Storage + i18n)", async () => {
  // 1. Customer & non-publish staff forbidden from seeding public samples
  await custA.client.fetch("/staff/admin/public-sample-reports/seed", {}, "POST", 403);
  await inspectorA.client.fetch("/staff/admin/public-sample-reports/seed", {}, "POST", 403);

  // 2. Authorized template publisher seeds all 6 public samples (3 services × 2 locales) through real renderer + S3
  const seedRes = await reviewerA.client.fetch("/staff/admin/public-sample-reports/seed", {}, "POST", 201);
  assert.equal(seedRes.body.items.length, 6);

  // 3. Unauthenticated public listing & download across all 6 sample deliverables
  const anon = new Client();
  const listPub = await anon.fetch("/public/sample-reports");
  assert.equal(listPub.body.is_test_samples, true);
  assert.equal(listPub.body.items.length, 6);

  const seenCombos = new Set<string>();
  for (const item of listPub.body.items as Array<{
    sample_code: string;
    service_kind: string;
    locale: string;
    is_test_sample: boolean;
    sample_badge_en: string;
    sample_badge_zh: string;
    pdf_sha256: string;
    online_html_sha256: string;
    pdf_url: string;
    online_html_url: string;
  }>) {
    assert.equal(item.is_test_sample, true);
    assert(item.sample_badge_en.includes("TEST SAMPLE"));
    assert(item.sample_badge_zh.includes("测试样例"));
    seenCombos.add(`${item.service_kind}:${item.locale}`);

    const htmlRes = await anon.fetchRaw(`/public/sample-reports/${encodeURIComponent(item.sample_code)}/file?format=html`, undefined, "GET", 200);
    assert.equal(sha256(htmlRes.buffer), item.online_html_sha256);
    assert(htmlRes.buffer.toString("utf8").includes(`data-test-sample="true"`));

    const pdfRes = await anon.fetchRaw(`/public/sample-reports/${encodeURIComponent(item.sample_code)}/file?format=pdf`, undefined, "GET", 200);
    assert.equal(pdfRes.buffer.subarray(0, 5).toString("ascii"), "%PDF-");
    assert.equal(sha256(pdfRes.buffer), item.pdf_sha256);
    const extracted = await extractPdfText(pdfRes.buffer);
    assert(!extracted.includes(item.pdf_sha256), "Sample PDF must not embed its own self-referential SHA-256");
    // HTML keeps stable section IDs. Assert the human-readable report, not data-section attributes.
    for (const view of [extracted, htmlRes.buffer.toString("utf8").replace(/<[^>]+>/g, " ")]) {
      assert(!/care_label_present|fabric_gsm|body_length_cm|chest_width_cm|benchmark_callout|comparison_matrix|benchmark_overlay/.test(view));
      const zh = item.locale === "zh-CN";
      assert(view.includes(zh ? "照片索引示意" : "Illustrative photo reference"));
      if (item.service_kind === "product_inspection") {
        assert(view.includes(zh ? "已附中英双语水洗标" : "Attached (English and Chinese)"));
        assert(!view.includes("Present (EN/CN"));
      } else if (item.service_kind === "sample_comparison") {
        assert(view.includes(zh ? "面料克重" : "Fabric weight"));
        for (const n of ["418", "392", "425"]) assert(view.includes(n));
      } else {
        assert(view.includes(zh ? "演示调用核验" : "Illustrative retrieval check"));
        assert(!view.includes("Sample demonstration callout verification"));
      }
    }
    if (item.locale === "zh-CN") {
      assert(extracted.includes("测试样例"), "zh-CN sample PDF must visibly state test sample badge");
    } else {
      assert(extracted.includes("TEST SAMPLE"), "en-US sample PDF must visibly state test sample badge");
    }
    if (item.service_kind === "product_inspection") {
      assert(extracted.includes("DEF-SMP-01"), "product_inspection sample must render defect DEF-SMP-01");
      assert(!htmlRes.buffer.toString("utf8").includes("<td>—</td><td>minor</td>"), "defect title must not be blank");
    } else if (item.service_kind === "sample_comparison") {
      assert(extracted.includes("33 g/m2"), "sample_comparison sample must render comparison_matrix diff");
    } else if (item.service_kind === "golden_sample_matching") {
      assert(extracted.includes("GSB-SAMPLE-001"), "golden_sample_matching sample must render benchmark_reference");
    }
  }
  assert.equal(seenCombos.size, 6);

  // Verify DB 55000 trigger on public_sample_report_catalog
  const firstSample = listPub.body.items[0];
  await assert.rejects(
    () => pool.query(`DELETE FROM public_sample_report_catalog WHERE sample_code = $1`, [firstSample.sample_code]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () =>
      pool.query(`UPDATE public_sample_report_catalog SET pdf_sha256 = $2 WHERE sample_code = $1`, [
        firstSample.sample_code,
        "0".repeat(64),
      ]),
    (e: { code?: string }) => e.code === "55000",
  );

  // Verify new Wave 56 bilingual i18n error codes
  for (const key of [
    "error.REPORT_PUBLISHED_VARIANT_NOT_FOUND",
    "error.REPORT_LOCALE_ALREADY_DELIVERED",
    "error.REPORT_LOCALE_REQUEST_ALREADY_OPEN",
    "error.REPORT_SHARE_UNAVAILABLE",
    "error.REPORT_SHARE_ALREADY_REVOKED",
  ]) {
    assert.notEqual(localizeErrorCode(key, "en-US"), key);
    assert.notEqual(localizeErrorCode(key, "zh-CN"), key);
  }
});

test("T56-6 (M37 / W05 · controlled bilingual publication, independent read receipts, lineage and withdrawal)", async (t) => {
  const { isolatedReportOrigin } = await import("../packages/core/public-report-catalog");
  const local = { NODE_ENV: "production", QCW_LOCAL_REPORT_EXAMPLES: "1", APP_URL: "http://127.0.0.1:3000",
    DATABASE_URL: "postgresql://127.0.0.1/qcw_test-acceptance" };
  assert(isolatedReportOrigin(local));
  for (const override of [{ APP_URL: "https://website.invalid" }, { QCW_LOCAL_REPORT_EXAMPLES: "" },
    { DATABASE_URL: "postgresql://127.0.0.1/real" }, { DATABASE_URL: "postgresql://remote.invalid/qcw_test" },
    { DATABASE_URL: "postgresql://127.0.0.1/qcw_test?host=remote.invalid" }]) {
    assert(!isolatedReportOrigin({ ...local, ...override }));
  }
  const oldMode = process.env.QCW_LOCAL_REPORT_EXAMPLES, oldApp = process.env.APP_URL;
  t.after(() => {
    if (oldMode === undefined) delete process.env.QCW_LOCAL_REPORT_EXAMPLES;
    else process.env.QCW_LOCAL_REPORT_EXAMPLES = oldMode;
    if (oldApp === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = oldApp;
  });
  const root = "/staff/admin/public-sample-reports", catalog = "/public/sample-reports";
  const author = superAdmin.client, reviewer = reviewerA.client, browser = new Client();
  const base = { source_kind: "synthetic", kind: "product_inspection", note: "Private review note: QA-SYNTHETIC-56" };
  const checks = { rights: true, privacy: true, metadata: true, links: true, content: true };
  const actorNote = "Read both language versions; no customer identifiers.";
  const decision = (id: string) => root + "/" + id + "/decision";
  type Candidate = { id: string; code: string; manifest_sha256: string; revision: number };
  type Artifact = { locale: string; format: string; sha256: string; opened: boolean };
  const proposal = (c: Candidate) => ({ action: "publish", checks, reason: actorNote, manifest_sha256: c.manifest_sha256 });
  const url = (c: Candidate, suffix = "EN", format = "html") => catalog + "/" + c.code + "-" + suffix + "/file?format=" + format;
  const pending = async (c: Candidate) => (await reviewer.fetch(root)).body.candidates.find((x: Candidate) => x.id === c.id);
  async function inspect(c: Candidate) {
    const files: Artifact[] = (await pending(c)).files;
    assert.equal(files.length, 4);
    assert(files.every(f => !f.opened));
    for (const [i, f] of files.entries()) {
      const p = root + "/" + c.id + "/" + f.locale + "/" + f.format;
      if (i === 0) await inspectorA.client.fetch(p, undefined, "GET", 403);
      const preview = await reviewer.fetchRaw(p);
      assert.equal(sha256(preview.buffer), f.sha256);
      assert.match(preview.headers.get("cache-control") ?? "", /no-store/);
      if (i === 2) {
        const denied = await reviewer.fetch(decision(c.id), proposal(c), "POST", 409);
        assert.equal(denied.body.error.code, "SAMPLE_REVIEW_REQUIRED");
      }
    }
    assert((await pending(c)).files.every((f: Artifact) => f.opened));
    return files;
  }
  async function publicCopy(c: Candidate, files: Artifact[]) {
    const visible = await browser.fetch(catalog);
    assert.match(visible.headers.get("cache-control") ?? "", /no-store/);
    assert(!JSON.stringify(visible.body).includes("QA-SYNTHETIC-56"));
    assert(!JSON.stringify(visible.body).includes(c.id));
    assert.equal(visible.body.items.filter((x: { sample_code: string }) => x.sample_code.startsWith(c.code)).length, 2);
    for (const f of files) {
      const copy = await browser.fetchRaw(url(c, f.locale === "zh-CN" ? "ZH" : "EN", f.format));
      assert.equal(sha256(copy.buffer), f.sha256);
      assert.equal(copy.headers.get("x-report-sha256"), f.sha256);
      assert.match(copy.headers.get("cache-control") ?? "", /no-store/);
      if (f.format === "html") {
        const html = copy.buffer.toString("utf8");
        assert(html.includes(f.locale === "zh-CN" ? "测试样例" : "TEST SAMPLE"));
        assert(!/QA-SYNTHETIC-56|controlled-report-examples|\/api\/v1\/media\/|\/verify\//.test(html));
      } else assert.equal(copy.buffer.subarray(0, 5).toString("ascii"), "%PDF-");
    }
  }
  process.env.APP_URL = appOrigin;
  process.env.QCW_LOCAL_REPORT_EXAMPLES = "0";
  await author.fetch(root, base, "POST", 503);
  process.env.QCW_LOCAL_REPORT_EXAMPLES = "1";
  await custA.client.fetch(root, undefined, "GET", 403);
  await inspectorA.client.fetch(root, base, "POST", 403);
  await author.fetch(root, { ...base, object_key: "unapproved-customer-file" }, "POST", 422);
  const missing = await author.fetch(root, { ...base, kind: "product_inspection", source_kind: "owned", grant_id: randomUUID() }, "POST", 409);
  assert.equal(missing.body.error.code, "SAMPLE_SOURCE_UNVERIFIED");
  const old = (await reviewer.fetch(root)).body.historical.find((h: { service_kind: string }) => h.service_kind === base.kind);
  assert(old, "The previous bilingual test edition must still be accessible before replacement.");
  await browser.fetchRaw(catalog + "/" + old.sample_code + "/file?format=pdf");
  // Object IDs are learned only through the test harness, never from the public DTO.
  const generic = async (id: string) => browser.fetch("/public/assets/" + id + "/stream", undefined, "GET", 404);
  const legacy = (await pool.query("SELECT pdf_object_id FROM public_sample_report_catalog WHERE id=$1", [old.id])).rows[0];
  await generic(legacy.pdf_object_id);
  const key = randomUUID();
  const first: Candidate = (await author.fetch(root, base, "POST", 201, key)).body;
  assert.deepEqual((await author.fetch(root, base, "POST", 201, key)).body, first);
  await browser.fetch(url(first), undefined, "GET", 404);
  const self = await author.fetch(decision(first.id), proposal(first), "POST", 403);
  assert.equal(self.body.error.code, "SOD_VIOLATION");
  const unread = await reviewer.fetch(decision(first.id), proposal(first), "POST", 409);
  assert.equal(unread.body.error.code, "SAMPLE_REVIEW_REQUIRED");
  const f1 = await inspect(first);
  const object = (await pool.query("SELECT storage_object_id FROM public_report_files WHERE candidate_id=$1 LIMIT 1", [first.id])).rows[0];
  await generic(object.storage_object_id);
  for (const channel of ["stream", "access"]) {
    await author.fetch("/storage/objects/" + object.storage_object_id + "/" + channel, undefined, "GET", 404);
  }
  await reviewer.fetch(decision(first.id), { ...proposal(first), checks: { ...checks, privacy: false } }, "POST", 422);
  await reviewer.fetch(decision(first.id), { ...proposal(first), manifest_sha256: "0".repeat(64) }, "POST", 409);
  await reviewer.fetch(decision(first.id), proposal(first));
  await publicCopy(first, f1);
  await generic(object.storage_object_id);
  await browser.fetch(catalog + "/" + old.sample_code + "/file?format=pdf", undefined, "GET", 404);
  await generic(legacy.pdf_object_id);
  const returned: Candidate = (await author.fetch(root, base, "POST", 201)).body;
  await reviewer.fetch(decision(returned.id), { action: "return", manifest_sha256: returned.manifest_sha256, reason: "Needs revision." });
  await reviewer.fetch(decision(returned.id), proposal(returned), "POST", 409);
  await publicCopy(first, f1);
  const second: Candidate = (await author.fetch(root, base, "POST", 201)).body;
  assert(second.revision > first.revision);
  const f2 = await inspect(second);
  await reviewer.fetch(decision(second.id), proposal(second));
  await publicCopy(second, f2);
  assert.equal((await pending(first)).state, "superseded");
  await browser.fetch(url(first), undefined, "GET", 410);
  await browser.fetch(url(first, "ZH", "pdf"), undefined, "GET", 410);
  const withdrawal = { action: "withdraw", manifest_sha256: second.manifest_sha256, reason: "End of synthetic campaign" };
  await reviewer.fetch(decision(second.id), withdrawal, "POST", 422);
  await reviewer.fetch(decision(second.id), { ...withdrawal, acknowledge_saved_copies: true });
  assert.equal((await pending(second)).state, "withdrawn");
  for (const lang of ["EN", "ZH"]) for (const format of ["html", "pdf"]) {
    await browser.fetch(url(second, lang, format), undefined, "GET", 410);
  }
  await generic(object.storage_object_id);
  const historical = (await reviewer.fetch(root)).body.historical.find((h: { service_kind: string }) => h.service_kind === "golden_sample_matching");
  assert(historical);
  const legacyUrl = catalog + "/" + historical.sample_code + "/file?format=html";
  await browser.fetchRaw(legacyUrl);
  await reviewer.fetch(root + "/" + historical.id + "/retire-legacy", { reason: "Retire old fixture", acknowledge_saved_copies: true });
  await browser.fetch(legacyUrl, undefined, "GET", 404);
  const finalCatalog = JSON.stringify((await browser.fetch(catalog)).body);
  for (const c of [first, returned, second]) assert(!finalCatalog.includes(c.code));
});