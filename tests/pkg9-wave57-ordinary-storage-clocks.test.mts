import { waitingOrder } from "./_helpers/accepted-waiting";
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
const { pool, transaction } = await import("../packages/db");
const { S3CompatibleStorageProvider, canonicalizeQuery } = await import("../packages/core/object-storage");
const { registerRuntimeObjectStorageProvider } = await import("../packages/core/storage-service");
const { registerTestAllowedStorageEndpointOrigin } = await import("../packages/core/storage-hub");
const { executeReportRenderJobIsolated } = await import("../packages/core/report-renderer");
const {
  applyStorageFeeWaiverOrReversal,
  buildLockedOrderStoragePolicySnapshot,
  publishStoragePolicyVersion,
  runStorageAccrualAndReminderCycle,
} = await import("../packages/core/ordinary-storage");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
const { ADMIN_DIRECT_ROUTE_ROLES } = await import("../packages/core/authz-contract");

const ACCESS_KEY = "QCWW57TESTKEY";
const SECRET_KEY = "qcw-w57-storage-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w57-storage";
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();

function verifySigV4W57(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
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
  if (!verifySigV4W57(req, fullUrl, payload)) {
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
    res.writeHead(200, { "content-length": String(obj.body.length), "content-type": obj.contentType, etag: obj.etag, "x-amz-version-id": obj.versionId });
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
    res.writeHead(200, { "content-length": String(obj.body.length), "content-type": obj.contentType, etag: obj.etag, "x-amz-version-id": obj.versionId });
    res.end(obj.body);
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
      [userId, `EMP57-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [orgId, userId, `RCW57${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let warehouseAdmin: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let locId: string;
let pkgId: string;
let tplRef: { offer_id: string; category_id: string; template_version_id: string };

let histOrderId: string;
let histOrderNo: string;
let histLineId: string;
let histOrdItemId: string;
let histGsItemId: string;
let histTask1Id: string;
let histReportId: string;
let histClockId: string;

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
      providerKey: "w57-test-s3",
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
     VALUES ($1, $2, '深圳57仓储计费仓', 'Shenzhen W57 Storage Hub', 'active', true, true, true, true)`,
    [whId, `WH57-${whId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC57-${locId.slice(0, 4)}`, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-227", [whId]);
  financeStaff = await createStaff(["finance"], "fin-227", [whId]);
  reviewerStaff = await createStaff(["reviewer"], "rev-227", [whId]);
  warehouseAdmin = await createStaff(["warehouse_admin"], "wha-227", [whId]);
  inspectorA = await createStaff(["inspector"], "insp-227", [whId]);
  tplAdmin = await createStaff(["template_admin"], "tpla-227", [whId]);
  custA = await createCustomer("custA-227");
  custB = await createCustomer("custB-227");

  // Seed & publish all five report templates so real PDF/HTML publishing triggers Wave 57 storage clocks cleanly
  const seeded = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  for (const t of seeded.body.templates as Array<{ version_id: string }>) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerStaff.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  pkgId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P57-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
});

after(async () => {
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T57-1 (STG-01 · Policy Snapshot SoD, Historical 30d Promise Lock, Golden Exclusion, Amendment Non-Reset & Platform Pause)", async () => {
  // 1. Seed & submit default v1 15-day policy by superAdmin; finance lacks publish perm (403 FORBIDDEN); self-publish blocked (SoD 403 STORAGE_POLICY_SOD_VIOLATION); rate inversion rejected (422)
  await superAdmin.client.fetch("/staff/admin/storage-policy/seed", {}, "POST", 201);
  await superAdmin.client.fetch(
    "/staff/admin/storage-policy",
    {
      policy_code: "ORDINARY-DEFAULT",
      rate_schedule: { carton_small_cents: 150, carton_medium_cents: 100, carton_large_cents: 200 },
    },
    "POST",
    422,
  );
  const policies1 = await financeStaff.client.fetch("/staff/admin/storage-policy");
  const v1Id = policies1.body.versions[0].id as string;
  await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${v1Id}/submit`, {}, "POST", 200);
  const noPermErr = await financeStaff.client.fetch(`/staff/admin/storage-policy/versions/${v1Id}/publish`, {}, "POST", 403);
  assert.equal(noPermErr.body.error.code, "FORBIDDEN");
  const sodErr = await superAdmin.client.fetch(`/staff/admin/storage-policy/versions/${v1Id}/publish`, {}, "POST", 403);
  assert.equal(sodErr.body.error.code, "STORAGE_POLICY_SOD_VIOLATION");
  await reviewerStaff.client.fetch(`/staff/admin/storage-policy/versions/${v1Id}/publish`, {}, "POST", 200);

  // 2. Historical order with locked 30-day promise + 1 ordinary unit + 1 sealed Golden Sample benchmark unit
  histOrderId = randomUUID();
  histOrderNo = `QW57H${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  histLineId = randomUUID();
  histOrdItemId = randomUUID();
  histGsItemId = randomUUID();
  const exp1 = randomUUID();
  const exp2 = randomUUID();
  const link1 = randomUUID();
  const link2 = randomUUID();
  histTask1Id = randomUUID();
  const task2Id = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 9000, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US","storage_policy_snapshot":{"free_days":30,"timezone":"Asia/Shanghai","policy_version":"LEGACY-30D-PROMISE","rate_schedule":{"currency":"USD","standard_apparel_cents":20,"carton_medium_cents":100}}}'::jsonb)`,
    [histOrderId, custA.orgId, custA.userId, histOrderNo],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [histLineId, custA.orgId, histOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Ordinary Coat"}'::jsonb, true),
            ($3, $2, 2, '{"name":"Golden Ref Coat"}'::jsonb, true)`,
    [exp1, histLineId, exp2],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit'),
            ($7, $8, $3, $4, $5, $9, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [
      histOrdItemId,
      `ITM57-ORD-${histOrdItemId.slice(0, 4)}`,
      custA.orgId,
      pkgId,
      locId,
      randomUUID(),
      histGsItemId,
      `ITM57-GS-${histGsItemId.slice(0, 4)}`,
      randomUUID(),
    ],
  );
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (id, benchmark_code, org_id, item_id, order_id, category_slug, version, state, seal_code, archived_measurement_spec_hash, proposed_by, qa_approved_by, qa_approved_at, sealed_by, sealed_at)
     VALUES ($1, $2, $3, $4, $5, 'apparel', 1, 'active', 'SEAL57-GS1', $6, $7, $8, now(), $8, now())`,
    [randomUUID(), `GSB57-${histGsItemId.slice(0, 4)}`, custA.orgId, histGsItemId, histOrderId, "a".repeat(64), inspectorA.userId, reviewerStaff.userId],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [link1, custA.orgId, histLineId, exp1, histOrdItemId, link2, exp2, histGsItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[]),
            ($7, $2, $8, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [histTask1Id, histLineId, link1, tplRef.template_version_id, whId, inspectorA.userId, task2Id, link2],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '55.0'::jsonb, 'cm', 'calibrated_tape', true, $3),
            ($4, $5, 'chest_width', 'measurement', 1, 'RECORDED', '55.0'::jsonb, 'cm', 'calibrated_tape', true, $3)`,
    [randomUUID(), histTask1Id, inspectorA.userId, randomUUID(), task2Id],
  );

  // Publish initial QA-approved report -> starts ordinary storage clock ONLY for histOrdItemId (with 30d legacy lock!), NEVER histGsItemId!
  const sub1 = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: histLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  histReportId = sub1.body.business_report.id;
  for (const rj of sub1.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w57-t1" });
  }
  for (const v of sub1.body.variants as Array<{ id: string }>) {
    await reviewerStaff.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerStaff.client, v.id), decision: "approve" }, "POST", 200);
  }
  await reviewerStaff.client.fetch(
    `/staff/reports/business/${histReportId}/publish-release`,
    { release_kind: "initial_delivery" },
    "POST",
    200,
  );

  const ordClocks = (await pool.query(`SELECT * FROM storage_custody_clocks WHERE warehouse_item_id = $1`, [histOrdItemId])).rows;
  assert.equal(ordClocks.length, 1);
  histClockId = ordClocks[0].id;
  assert.equal(ordClocks[0].free_window_days, 30, "Must preserve historical 30-day promise");
  assert.equal(ordClocks[0].locked_policy_snapshot.policy_version, "LEGACY-30D-PROMISE");
  const gsClocks = (await pool.query(`SELECT * FROM storage_custody_clocks WHERE warehouse_item_id = $1`, [histGsItemId])).rows;
  assert.equal(gsClocks.length, 0, "Golden Sample benchmark must NOT get ordinary post-report clock");

  const origFreeStartedAt = new Date(ordClocks[0].free_started_at).toISOString();
  const origFreeUntilAt = new Date(ordClocks[0].free_until_at).toISOString();

  // 3. Publish stricter v2 global policy (ordinary_free_days = 10) -> does NOT shorten historical 30-day clock!
  const v2Draft = await financeStaff.client.fetch(
    "/staff/admin/storage-policy",
    { policy_code: "ORDINARY-DEFAULT", ordinary_free_days: 10, bulk_free_days: 7 },
    "POST",
    201,
  );
  await financeStaff.client.fetch(`/staff/admin/storage-policy/versions/${v2Draft.body.id}/submit`, {}, "POST", 200);
  await reviewerStaff.client.fetch(`/staff/admin/storage-policy/versions/${v2Draft.body.id}/publish`, {}, "POST", 200);

  // 4. Publish v2 report amendment -> free_started_at and free_until_at MUST NOT reset!
  await pool.query(`UPDATE inspection_results SET typed_value = '55.2'::jsonb, recorded_at = now() WHERE task_id = $1`, [histTask1Id]);
  const amendSub = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: histLineId, report_kind: "product_inspection", force_refreeze: true },
    "POST",
    201,
  );
  for (const rj of amendSub.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w57-amend" });
  }
  for (const v of amendSub.body.variants as Array<{ id: string }>) {
    await reviewerStaff.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerStaff.client, v.id), decision: "approve" }, "POST", 200);
  }
  await reviewerStaff.client.fetch(`/staff/reports/business/${histReportId}/publish-release`, { release_kind: "amendment" }, "POST", 200);

  const afterAmend = (await pool.query(`SELECT free_started_at, free_until_at, free_window_days FROM storage_custody_clocks WHERE id = $1`, [histClockId])).rows[0];
  assert.equal(new Date(afterAmend.free_started_at).toISOString(), origFreeStartedAt);
  assert.equal(new Date(afterAmend.free_until_at).toISOString(), origFreeUntilAt);
  assert.equal(afterAmend.free_window_days, 30);

  // 5. Platform delay pause for 48 hours -> zero fees during pause & shifts free_until_at forward by +48h!
  const pauseStart = new Date(Date.now() + 3600_000);
  const pauseEnd = new Date(pauseStart.getTime() + 48 * 3600_000);
  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${histClockId}/transition`,
    { action: "pause_platform_outbound", effective_at: pauseStart.toISOString(), reason: "Outbound pick & packing queue" },
    "POST",
    200,
  );
  // Running accrual well past nominal expiry WHILE paused by platform accrues 0 cents
  const whilePaused = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(new Date(origFreeUntilAt).getTime() + 5 * 86_400_000), clockIds: [histClockId] }),
  );
  assert.equal(whilePaused.accrued_entries_created, 0);

  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${histClockId}/transition`,
    { action: "resume_from_platform_pause", effective_at: pauseEnd.toISOString(), reason: "Quote issued; customer review starts" },
    "POST",
    200,
  );
  const afterResume = (await pool.query(`SELECT free_until_at, accumulated_platform_paused_seconds FROM storage_custody_clocks WHERE id = $1`, [histClockId])).rows[0];
  assert.equal(Number(afterResume.accumulated_platform_paused_seconds), 48 * 3600);
  assert.equal(new Date(afterResume.free_until_at).getTime(), new Date(origFreeUntilAt).getTime() + 48 * 3600_000);
});

test("T57-2 (STG-02 · Unknown-Owner Guard, Waiting->PostReport Switch, Non-Refresh Cancel & Dispatch Stop)", async () => {
  // 1. Unknown/unclaimed item (org_id IS NULL) MUST be forbidden from waiting/billing clocks (422)
  const unclaimedPkgId = randomUUID();
  const unclaimedItemId = randomUUID();
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, NULL, $3, $4, $5, now(), 'received', 'intact', 'pending')`,
    [unclaimedPkgId, `UPKG-${unclaimedPkgId.slice(0, 5)}`, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, NULL, $3, $4, $5, 'unmatched_isolated', 'good', 'received', now(), 'physical_unit')`,
    [unclaimedItemId, `UITM-${unclaimedItemId.slice(0, 5)}`, unclaimedPkgId, locId, randomUUID()],
  );
  const unkErr = await warehouseAdmin.client.fetch(
    `/staff/warehouse/items/${unclaimedItemId}/waiting-clock`,
    { reason: "Attempt billing unclaimed item" },
    "POST",
    422,
  );
  assert.equal(unkErr.body.error.code, "STORAGE_UNKNOWN_OWNER_BILLING_FORBIDDEN");

  // 2. Customer waiting clock -> switches cleanly to post_report_free upon initial report release without double clocks
  const waitStorageSnap = await transaction(db => buildLockedOrderStoragePolicySnapshot(db));
  const waitOrderId = randomUUID();
  const waitLineId = randomUUID();
  const waitExpId = randomUUID();
  const waitItemId = randomUUID();
  const waitLinkId = randomUUID();
  const waitTaskId = randomUUID();
  const waitAgreement = await waitingOrder(pool,{orderId:waitOrderId,orgId:custA.orgId,userId:custA.userId,
    publicNo:`QW57W${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,state:"inspecting",price:7000});
  assert.deepEqual(waitAgreement.storage,waitStorageSnap);
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [waitLineId, custA.orgId, waitOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Waiting Sample"}'::jsonb, true)`,
    [waitExpId, waitLineId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [waitItemId, `ITM57-W-${waitItemId.slice(0, 5)}`, custA.orgId, pkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [waitLinkId, custA.orgId, waitLineId, waitExpId, waitItemId],
  );

  const waitRes = await warehouseAdmin.client.fetch(
    `/staff/warehouse/items/${waitItemId}/waiting-clock`,
    { order_id: waitOrderId, order_line_id: waitLineId, reason: "Waiting customer tolerance confirmation" },
    "POST",
    201,
  );
  assert.equal(waitRes.body.status, "waiting_free");

  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [waitTaskId, waitLineId, waitLinkId, tplRef.template_version_id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '55.5'::jsonb, 'cm', 'calibrated_tape', true, $3)`,
    [randomUUID(), waitTaskId, inspectorA.userId],
  );
  const wSub = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: waitLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  for (const rj of wSub.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w57-wait" });
  }
  for (const v of wSub.body.variants as Array<{ id: string }>) {
    await reviewerStaff.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerStaff.client, v.id), decision: "approve" }, "POST", 200);
  }
  await reviewerStaff.client.fetch(
    `/staff/reports/business/${wSub.body.business_report.id}/publish-release`,
    { release_kind: "initial_delivery" },
    "POST",
    200,
  );

  const allClocks = (await pool.query(`SELECT id, clock_kind, status, free_window_days, free_until_at FROM storage_custody_clocks WHERE warehouse_item_id = $1 ORDER BY created_at ASC`, [waitItemId])).rows;
  assert.equal(allClocks.length, 2);
  assert.equal(allClocks[0].clock_kind, "customer_waiting");
  assert.equal(allClocks[0].status, "cancelled_stopped");
  assert.equal(allClocks[1].clock_kind, "post_report_free");
  assert.equal(allClocks[1].free_window_days, 10, "Uses published v2 policy 10-day rule on new post-v2 order");

  // 3. Repeated customer outbound submit & cancel NEVER refreshes free_until_at!
  const beforeCancelUntil = new Date(allClocks[1].free_until_at).toISOString();
  const postClockId = allClocks[1].id;
  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${postClockId}/transition`,
    { action: "customer_cancel_or_awaiting_payment", reason: "Customer cancelled outbound batch #1" },
    "POST",
    200,
  );
  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${postClockId}/transition`,
    { action: "customer_cancel_or_awaiting_payment", reason: "Customer cancelled outbound batch #2" },
    "POST",
    200,
  );
  const afterCancel = (await pool.query(`SELECT free_until_at FROM storage_custody_clocks WHERE id = $1`, [postClockId])).rows[0];
  assert.equal(new Date(afterCancel.free_until_at).toISOString(), beforeCancelUntil);

  // 4. Dispatch handover stops clock & closes active billing segment permanently
  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${postClockId}/transition`,
    { action: "stop_dispatched", reason: "Handed over to domestic forwarder" },
    "POST",
    200,
  );
  const stoppedClock = (await pool.query(`SELECT status, stopped_at FROM storage_custody_clocks WHERE id = $1`, [postClockId])).rows[0];
  assert.equal(stoppedClock.status, "dispatched_stopped");
  assert(stoppedClock.stopped_at);
  const openSegs = (await pool.query(`SELECT id FROM storage_billing_segments WHERE clock_id = $1 AND effective_to IS NULL`, [postClockId])).rows;
  assert.equal(openSegs.length, 0);
});

test("T57-3 (STG-03 · Mutual Exclusion, Volume Guard, Missed-Run Catch-Up, Waivers, 60d Manual Review & 065 Triggers)", async () => {
  // Use histClockId (which has locked LEGACY-30D-PROMISE with standard_apparel_cents = 20 USD from T57-1!)
  const clockRow = (await pool.query(`SELECT free_until_at FROM storage_custody_clocks WHERE id = $1`, [histClockId])).rows[0];
  const freeUntilMs = new Date(clockRow.free_until_at).getTime();
  const DAY = 86_400_000;

  // 1. Volume billing without measured m3 MUST fail (422)
  const volErr = await financeStaff.client.fetch(
    `/staff/storage/clocks/${histClockId}/segment`,
    { tier_code: "bulk_cbm", reason: "Attempt unmeasured volume" },
    "POST",
    422,
  );
  assert.equal(volErr.body.error.code, "STORAGE_VOLUME_MEASUREMENT_REQUIRED");

  // 2. Run accrual at free_until + 36h -> Cycle 1 & Cycle 2 started under locked per_item ($0.20/day = 40 cents)!
  const pass1 = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(freeUntilMs + 36 * 3600_000), clockIds: [histClockId] }),
  );
  assert.equal(pass1.accrued_entries_created, 2);
  assert.equal(pass1.accrued_total_cents, 40);

  // 3. Switch billing segment to per_carton (carton_medium, $1.00/day = 100 cents explicitly locked before acceptance) right at Cycle 3 start (free_until + 48h)
  await financeStaff.client.fetch(
    `/staff/storage/clocks/${histClockId}/segment`,
    { tier_code: "carton_medium", quantity_units: 1, effective_from: new Date(freeUntilMs + 2 * DAY).toISOString(), reason: "Repacked into medium carton" },
    "POST",
    200,
  );
  const activeSegCount = (await pool.query(`SELECT count(*)::int AS c FROM storage_billing_segments WHERE clock_id = $1 AND effective_to IS NULL`, [histClockId])).rows[0].c;
  assert.equal(activeSegCount, 1, "Must maintain strictly one active mutually exclusive billing segment");

  // 4. Simulate 3-day worker downtime -> run catch-up at free_until + 4d + 12h (Cycles 3, 4, 5 at $1.00/day = 300 cents)
  const catchup = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(freeUntilMs + 4 * DAY + 12 * 3600_000), clockIds: [histClockId] }),
  );
  assert.equal(catchup.accrued_entries_created, 3);
  assert.equal(catchup.accrued_total_cents, 300);

  // Idempotent replay produces zero duplicate accruals
  const replay = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(freeUntilMs + 4 * DAY + 12 * 3600_000), clockIds: [histClockId] }),
  );
  assert.equal(replay.accrued_entries_created, 0);

  // 5. Controlled waiver & excess balance rejection
  const waiveOver = await financeStaff.client.fetch(
    `/staff/storage/clocks/${histClockId}/waive`,
    { entry_kind: "waiver", amount_cents: 99999, reason: "Excess check" },
    "POST",
    422,
  );
  assert.equal(waiveOver.body.error.code, "STORAGE_WAIVER_EXCEEDS_OUTSTANDING");

  await financeStaff.client.fetch(
    `/staff/storage/clocks/${histClockId}/waive`,
    { entry_kind: "waiver", amount_cents: 100, reason: "Approved 1-day goodwill waiver" },
    "POST",
    200,
  );
  const ledger = (await pool.query(`SELECT accrued_gross_cents, waived_cents, outstanding_cents FROM storage_custody_clocks WHERE id = $1`, [histClockId])).rows[0];
  assert.equal(ledger.accrued_gross_cents, 340);
  assert.equal(ledger.waived_cents, 100);
  assert.equal(ledger.outstanding_cents, 240);

  // 6. Advance past 60d overdue -> sets disposal_review_flagged_at ONLY for manual review, NEVER disposes item or auto-charges payments!
  await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(freeUntilMs + 61 * DAY), clockIds: [histClockId] }),
  );
  const flaggedClock = (await pool.query(`SELECT disposal_review_flagged_at FROM storage_custody_clocks WHERE id = $1`, [histClockId])).rows[0];
  assert(flaggedClock.disposal_review_flagged_at, "60d overdue flag must be recorded for manual review");
  const itemCustody = (await pool.query(`SELECT custody_state FROM warehouse_items WHERE id = $1`, [histOrdItemId])).rows[0];
  assert.equal(itemCustody.custody_state, "stored", "Must NEVER auto-dispose or confiscate physical items");
  const autoPays = (await pool.query(`SELECT count(*)::int AS c FROM payments`)).rows[0].c;
  assert.equal(autoPays, 0, "Must NEVER auto-charge cards");

  // 7. DB 55000 triggers across all 6 Wave 57 tables
  const accrualRow = (await pool.query(`SELECT id FROM storage_fee_accruals WHERE clock_id = $1 LIMIT 1`, [histClockId])).rows[0];
  await assert.rejects(() => pool.query(`DELETE FROM storage_fee_accruals WHERE id = $1`, [accrualRow.id]), (e: { code?: string }) => e.code === "55000");
  await assert.rejects(() => pool.query(`UPDATE storage_fee_accruals SET amount_cents = 1 WHERE id = $1`, [accrualRow.id]), (e: { code?: string }) => e.code === "55000");

  await assert.rejects(
    () => pool.query(`UPDATE storage_custody_clocks SET free_window_days = 5 WHERE id = $1`, [histClockId]),
    (e: { code?: string }) => e.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`DELETE FROM storage_custody_clocks WHERE id = $1`, [histClockId]),
    (e: { code?: string }) => e.code === "55000",
  );

  const evtRow = (await pool.query(`SELECT id FROM storage_clock_events WHERE clock_id = $1 LIMIT 1`, [histClockId])).rows[0];
  await assert.rejects(() => pool.query(`DELETE FROM storage_clock_events WHERE id = $1`, [evtRow.id]), (e: { code?: string }) => e.code === "55000");

  const remRow = (await pool.query(`SELECT id FROM storage_reminder_dispatches WHERE clock_id = $1 LIMIT 1`, [histClockId])).rows[0];
  await assert.rejects(() => pool.query(`DELETE FROM storage_reminder_dispatches WHERE id = $1`, [remRow.id]), (e: { code?: string }) => e.code === "55000");

  const segRow = (await pool.query(`SELECT id FROM storage_billing_segments WHERE clock_id = $1 AND effective_to IS NOT NULL LIMIT 1`, [histClockId])).rows[0];
  await assert.rejects(() => pool.query(`UPDATE storage_billing_segments SET unit_rate_cents = 1 WHERE id = $1`, [segRow.id]), (e: { code?: string }) => e.code === "55000");

  const polPub = (await pool.query(`SELECT id FROM storage_policy_versions WHERE status = 'published' LIMIT 1`)).rows[0];
  await assert.rejects(() => pool.query(`DELETE FROM storage_policy_versions WHERE id = $1`, [polPub.id]), (e: { code?: string }) => e.code === "55000");
});

test("T57-4 (PUB-10 / PAGE-W12 / PAGE-C13 / PAGE-M26 · Public Policy, Customer Order Storage, RBAC & adminTabs Parity)", async () => {
  // 1. Public storage policy reflects published v2 policy without login
  const anon = new Client();
  const pubPol = await anon.fetch("/public/storage-policy");
  assert.equal(pubPol.body.is_published_policy, true);
  assert.equal(pubPol.body.ordinary_free_days, 10);

  // 2. Customer Order Storage view (PAGE-C13) returns sanitized clock & blocks cross-tenant access
  const custView = await custA.client.fetch(`/orders/${histOrderNo}/storage`);
  assert.equal(custView.body.order_public_no, histOrderNo);
  assert(custView.body.items.length === 1);
  assert.equal(custView.body.items[0].free_window_days, 30);
  assert.equal(custView.body.items[0].accrued_gross_cents, 5940);
  assert.equal(custView.body.items[0].waived_cents, 100);
  assert.equal(custView.body.items[0].outstanding_cents, 5840);
  await custB.client.fetch(`/orders/${histOrderNo}/storage`, undefined, "GET", 404);

  // 3. Portal routes & exact adminTabs parity
  assert.equal(resolvePortalRoute("/admin/storage-policy").view, "admin-storage-policy");
  assert.deepEqual(ADMIN_DIRECT_ROUTE_ROLES["/admin/storage-policy"], ["super_admin", "finance", "reviewer"]);
  assert.deepEqual(staffTabs("admin", ["finance"]).map(([p]) => p), ["/admin", "/admin/finance"]);
  assert.deepEqual(staffTabs("admin", ["support"]).map(([p]) => p), ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"]);
  assert.deepEqual(staffTabs("admin", ["template_admin"]).map(([p]) => p), ["/admin", "/admin/settings", "/admin/translations"]);

  // 4. All 8 Wave 57 bilingual error codes localized cleanly in en-US and zh-CN
  for (const code of [
    "STORAGE_POLICY_RATE_INVERSION",
    "STORAGE_POLICY_INVALID_STATE",
    "STORAGE_POLICY_SOD_VIOLATION",
    "STORAGE_UNKNOWN_OWNER_BILLING_FORBIDDEN",
    "STORAGE_CLOCK_INVALID_STATE",
    "STORAGE_CLOCK_ALREADY_ACTIVE",
    "STORAGE_VOLUME_MEASUREMENT_REQUIRED",
    "STORAGE_WAIVER_EXCEEDS_OUTSTANDING",
  ]) {
    const en = localizeErrorCode(code, "en-US");
    const zh = localizeErrorCode(code, "zh-CN");
    assert.notEqual(en, code);
    assert.notEqual(zh, code);
    assert.notEqual(en, localizeErrorCode("SERVER_ERROR", "en-US"));
    assert.notEqual(zh, localizeErrorCode("SERVER_ERROR", "zh-CN"));
    assert.notEqual(en, zh);
  }
});

test("T57-5 (Audit Remediations · Overdue Waiting Switch, Uninspected Exclusion, Manual Quote Pause, Post-Stop Waiver & Scope/MFA/Env Guards)", async () => {
  const DAY = 86_400_000;

  // 1. Verify buildLockedOrderStoragePolicySnapshot captures published v2 rates/version
  const lockedOrderSnap = await transaction((db) => buildLockedOrderStoragePolicySnapshot(db, { free_days: 15 }));
  assert(lockedOrderSnap.policy_version_id);
  assert.equal(lockedOrderSnap.policy_version, "ORDINARY-DEFAULT@v2");
  assert.equal(lockedOrderSnap.free_days, 10);
  assert(lockedOrderSnap.rate_schedule && typeof lockedOrderSnap.rate_schedule === "object");

  // 2. Order with (a) an already-overdue customer_waiting item AND (b) an uninspected_custody_only item
  const remOrderId = randomUUID();
  const remLineId = randomUUID();
  const expInsp = randomUUID();
  const expUninsp = randomUUID();
  const itemInspId = randomUUID();
  const itemUninspId = randomUUID();
  const linkInspId = randomUUID();
  const linkUninspId = randomUUID();
  const remTaskId = randomUUID();

  const remAgreement = await waitingOrder(pool,{orderId:remOrderId,orgId:custA.orgId,userId:custA.userId,
    publicNo:`QW57R${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,state:"inspecting",price:7000});
  assert.deepEqual(remAgreement.storage,lockedOrderSnap);
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [remLineId, custA.orgId, remOrderId, tplRef.offer_id, tplRef.category_id, tplRef.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Inspected Unit"}'::jsonb, true),
            ($3, $2, 2, '{"name":"Uninspected Sampling Unit"}'::jsonb, false)`,
    [expInsp, remLineId, expUninsp],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, sampling_disposition, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', 'selected_for_inspection', now(), 'physical_unit'),
            ($7, $8, $3, $4, $5, $6, 'identified', 'good', 'stored', 'uninspected_custody_only', now(), 'physical_unit')`,
    [
      itemInspId,
      `ITM57-RI-${itemInspId.slice(0, 5)}`,
      custA.orgId,
      pkgId,
      locId,
      randomUUID(),
      itemUninspId,
      `ITM57-RU-${itemUninspId.slice(0, 5)}`,
    ],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [linkInspId, custA.orgId, remLineId, expInsp, itemInspId, linkUninspId, expUninsp, itemUninspId],
  );

  // Use a controlled future cycle boundary; never predate receipt or consent.
  const waitClock = await warehouseAdmin.client.fetch(
    `/staff/warehouse/items/${itemInspId}/waiting-clock`,
    {
      order_id: remOrderId,
      order_line_id: remLineId,
      free_days_override: 15,
      reason: "Customer delayed supplement confirmation",
    },
    "POST",
    201,
  );
  await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(Date.parse(waitClock.body.free_until_at)+5*DAY), clockIds: [waitClock.body.id] }),
  );
  const overdueWaitRow = (await pool.query(`SELECT status FROM storage_custody_clocks WHERE id = $1`, [waitClock.body.id])).rows[0];
  assert.equal(overdueWaitRow.status, "overdue_accruing");

  // Publish QA report -> overdue waiting clock MUST switch cleanly to post_report_free (no 23505), AND uninspected item gets ZERO clocks!
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, assignee_id, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, $6, ARRAY['measurements']::text[])`,
    [remTaskId, remLineId, linkInspId, tplRef.template_version_id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '56.0'::jsonb, 'cm', 'calibrated_tape', true, $3)`,
    [randomUUID(), remTaskId, inspectorA.userId],
  );
  const rSub = await inspectorA.client.fetch(
    "/staff/reports/business/one-click-submit",
    { order_line_id: remLineId, report_kind: "product_inspection" },
    "POST",
    201,
  );
  for (const rj of rSub.body.render_jobs as Array<{ job: { id: string } }>) {
    await executeReportRenderJobIsolated(rj.job.id, { workerId: "worker:w57-t5" });
  }
  for (const v of rSub.body.variants as Array<{ id: string }>) {
    await reviewerStaff.client.fetch(`/staff/reports/variants/${v.id}/qa-review`, { ...await inspectCandidate(reviewerStaff.client, v.id), decision: "approve" }, "POST", 200);
  }
  await reviewerStaff.client.fetch(
    `/staff/reports/business/${rSub.body.business_report.id}/publish-release`,
    { release_kind: "initial_delivery" },
    "POST",
    200,
  );

  const inspClocks = (
    await pool.query(`SELECT id, clock_kind, status, free_started_at, free_until_at FROM storage_custody_clocks WHERE warehouse_item_id = $1 ORDER BY created_at ASC`, [itemInspId])
  ).rows;
  assert.equal(inspClocks.length, 2);
  assert.equal(inspClocks[0].status, "cancelled_stopped");
  assert.equal(inspClocks[1].clock_kind, "post_report_free");
  assert.equal(inspClocks[1].status, "free_active");
  assert(new Date(inspClocks[1].free_until_at).getTime() > new Date(inspClocks[1].free_started_at).getTime());

  const uninspClocks = (await pool.query(`SELECT id FROM storage_custody_clocks WHERE warehouse_item_id = $1`, [itemUninspId])).rows;
  assert.equal(uninspClocks.length, 0, "uninspected_custody_only items must NOT start post-report free clocks");

  // 3. Backdated billing segment rejected (422); special_manual_quote sets paused_started_at, suppresses reminders, and credits pause on resume
  const postClockId = inspClocks[1].id;
  await financeStaff.client.fetch(
    `/staff/storage/clocks/${postClockId}/segment`,
    { tier_code: "carton_small", effective_from: new Date(Date.now() - DAY).toISOString(), reason: "Backdate invalid" },
    "POST",
    422,
  );

  const mqStart = new Date(Date.now() + 60_000);
  await financeStaff.client.fetch(
    `/staff/storage/clocks/${postClockId}/segment`,
    { tier_code: "special_manual_quote", effective_from: mqStart.toISOString(), reason: "Oversized pallet awaiting manual quote" },
    "POST",
    200,
  );
  const pausedClock = (await pool.query(`SELECT status, paused_started_at, free_until_at FROM storage_custody_clocks WHERE id = $1`, [postClockId])).rows[0];
  assert.equal(pausedClock.status, "paused_manual_quote");
  assert(pausedClock.paused_started_at, "special_manual_quote must set paused_started_at");
  const mqEv = (
    await pool.query(`SELECT new_status FROM storage_clock_events WHERE clock_id = $1 AND event_type = 'billing_segment_changed' ORDER BY id DESC LIMIT 1`, [postClockId])
  ).rows[0];
  assert.equal(mqEv.new_status, "paused_manual_quote");

  // While paused_manual_quote, accrual & reminder cycle emits 0 charges/reminders and never flags disposal_review_flagged_at
  const whileMq = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, { asOf: new Date(new Date(pausedClock.free_until_at).getTime() + 65 * DAY), clockIds: [postClockId] }),
  );
  assert.equal(whileMq.accrued_entries_created, 0);
  assert.equal(whileMq.reminders_queued, 0);

  // Resume 24h later -> credits +24h to free_until_at; switch back to standard_apparel, accrue 1 day, stop dispatched, then apply POST-STOP waiver!
  const mqEnd = new Date(mqStart.getTime() + DAY);
  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${postClockId}/transition`,
    { action: "resume_from_platform_pause", effective_at: mqEnd.toISOString(), reason: "Manual storage quote accepted" },
    "POST",
    200,
  );
  const afterMqResume = (await pool.query(`SELECT free_until_at, accumulated_platform_paused_seconds FROM storage_custody_clocks WHERE id = $1`, [postClockId])).rows[0];
  assert.equal(Number(afterMqResume.accumulated_platform_paused_seconds), 24 * 3600);

  await financeStaff.client.fetch(
    `/staff/storage/clocks/${postClockId}/segment`,
    { tier_code: "standard_apparel", effective_from: new Date(mqEnd.getTime() + 1000).toISOString(), reason: "Back to per-item tier" },
    "POST",
    200,
  );
  const accrueBeforeStop = await transaction((db) =>
    runStorageAccrualAndReminderCycle(db, {
      asOf: new Date(new Date(afterMqResume.free_until_at).getTime() + 2 * 3600_000),
      clockIds: [postClockId],
    }),
  );
  assert.equal(accrueBeforeStop.accrued_entries_created, 1);

  await warehouseAdmin.client.fetch(
    `/staff/storage/clocks/${postClockId}/transition`,
    {
      action: "stop_dispatched",
      effective_at: new Date(new Date(afterMqResume.free_until_at).getTime() + 3 * 3600_000).toISOString(),
      reason: "Dispatched after 1 day overdue",
    },
    "POST",
    200,
  );
  await financeStaff.client.fetch(
    `/staff/storage/clocks/${postClockId}/waive`,
    { entry_kind: "waiver", amount_cents: accrueBeforeStop.accrued_total_cents, reason: "Post-stop full dispute waiver" },
    "POST",
    200,
  );
  const postStopLedger = (await pool.query(`SELECT status, waived_cents, outstanding_cents FROM storage_custody_clocks WHERE id = $1`, [postClockId])).rows[0];
  assert.equal(postStopLedger.status, "dispatched_stopped");
  assert.equal(postStopLedger.outstanding_cents, 0);
  const postStopEv = (
    await pool.query(`SELECT new_status FROM storage_clock_events WHERE clock_id = $1 AND event_type = 'storage_fee_waiver' ORDER BY id DESC LIMIT 1`, [postClockId])
  ).rows[0];
  assert.equal(postStopEv.new_status, "dispatched_stopped");

  // 4. Cross-warehouse scope isolation: warehouse_admin scoped to wh2Id MUST be blocked (403) and see 0 whId clocks
  const wh2Id = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '义乌57仓', 'Yiwu W57 Hub', 'active', true, true, true, true)`,
    [wh2Id, `WH57B-${wh2Id.slice(0, 4)}`],
  );
  const whAdminOther = await createStaff(["warehouse_admin"], "wha-other-227", [wh2Id]);
  await whAdminOther.client.fetch(`/staff/warehouse/items/${itemUninspId}/waiting-clock`, { reason: "Cross-WH test" }, "POST", 403);
  await whAdminOther.client.fetch(`/staff/storage/clocks/${postClockId}/transition`, { action: "pause_platform_delay", reason: "Cross-WH test" }, "POST", 403);
  const otherList = await whAdminOther.client.fetch("/staff/storage/clocks");
  assert.equal(otherList.body.items.length, 0);

  // 5. Mandatory MFA when domain functions are invoked directly without sessionHash, and production as_of override forbidden
  await assert.rejects(
    () =>
      transaction((db) =>
        publishStoragePolicyVersion(db, { id: reviewerStaff.userId, kind: "staff", roles: ["reviewer"], orgId: null }, randomUUID(), "bad-hash"),
      ),
    (e: { status?: number }) => e.status === 403,
  );
  await assert.rejects(
    () =>
      transaction((db) =>
        applyStorageFeeWaiverOrReversal(
          db,
          { id: financeStaff.userId, kind: "staff", roles: ["finance"], orgId: null },
          histClockId,
          { entry_kind: "waiver", amount_cents: 10, reason: "No MFA session" },
          "bad-hash",
        ),
      ),
    (e: { status?: number }) => e.status === 403,
  );

  const prevDemo = process.env.QCW_DEMO;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.QCW_DEMO = "0";
    process.env.NODE_ENV = "production";
    await warehouseAdmin.client.fetch(
      "/staff/storage/run-accrual-cycle",
      { as_of: new Date(Date.now() + DAY).toISOString() },
      "POST",
      403,
    );
  } finally {
    process.env.QCW_DEMO = prevDemo;
    process.env.NODE_ENV = prevEnv;
  }
});

async function attachWaitingOrder(id:string,acceptance?:"post_only"|"wrong_version") {
  const orderId=randomUUID(), lineId=randomUUID(), exp=randomUUID();
  const {storage}=await waitingOrder(pool,{orderId,orgId:custA.orgId,userId:custA.userId,
    publicNo:"QW57F"+orderId.slice(0,7),state:"inspecting",price:7000,acceptance});
  await pool.query(`INSERT INTO order_lines(id,org_id,order_id,offer_id,category_id,template_version_id,quantity,options,attributes)
    VALUES ($1,$2,$3,$4,$5,$6,1,'{}','{}')`,[lineId,custA.orgId,orderId,tplRef.offer_id,tplRef.category_id,tplRef.template_version_id]);
  await pool.query(`INSERT INTO expected_items(id,order_line_id,position,declared_fields,in_scope) VALUES ($1,$2,1,'{}',true)`,[exp,lineId]);
  await pool.query(`INSERT INTO order_line_item_links(id,org_id,order_line_id,expected_item_id,item_id,linked_at)
    VALUES ($1,$2,$3,$4,$5,now())`,[randomUUID(),custA.orgId,lineId,exp,id]);
  return {orderId,lineId,storage};
}

test("T57-6: a missed cycle keeps its pre-pause rate when a later segment starts during rework", async () => {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_items (id,code,org_id,package_id,location_id,intake_batch_id,identity_state,
        condition_state,custody_state,received_at,item_kind)
     SELECT $1,$2,org_id,package_id,location_id,$3,'identified','good','stored',now(),'physical_unit'
     FROM warehouse_items WHERE id=$4`, [id,"W57-"+id.slice(0,8),randomUUID(),histOrdItemId]);
  const {orderId,lineId}=await attachWaitingOrder(id);
  const c = (await warehouseAdmin.client.fetch(`/staff/warehouse/items/${id}/waiting-clock`,
    {order_id:orderId,order_line_id:lineId,reason:"Customer requested delayed intake"},"POST",201)).body;
  const day = 86400000;
  const until = Date.parse(c.free_until_at);
  const pause = new Date(until + 3600000);
  const resume = new Date(pause.getTime() + 2 * day);
  const url = `/staff/storage/clocks/${c.id}`;
  await warehouseAdmin.client.fetch(url+"/transition",{
    action:"pause_platform_delay",reason:"Inspection rework",effective_at:pause.toISOString(),
  });
  await financeStaff.client.fetch(url+"/segment",{
    tier_code:"heavy_apparel",effective_from:new Date(pause.getTime()+day).toISOString(),reason:"Approved weight confirmation",
  });
  await warehouseAdmin.client.fetch(url+"/transition",{
    action:"resume_from_platform_pause",reason:"Rework resolved",effective_at:resume.toISOString(),
  });
  const run = () => transaction(db => runStorageAccrualAndReminderCycle(db,{
    clockIds:[c.id],asOf:new Date(resume.getTime()+day),
  }));
  const [a,b] = await Promise.all([run(),run()]);
  assert.equal(a.accrued_total_cents+b.accrued_total_cents,65);
  assert.equal(a.accrued_entries_created+b.accrued_entries_created,2);
  const entries = (await pool.query("SELECT * FROM storage_fee_accruals WHERE clock_id=$1 ORDER BY cycle_index",[c.id])).rows;
  assert.deepEqual(entries.map(e => [e.cycle_index,e.amount_cents,e.cycle_started_at.getTime()]),[
    [1,25,until],[2,40,until+3*day],
  ]);
});

test("T57-7: no inferred waiting charge from post-report consent, unrelated terms, an employee override or a stale clock",async()=>{
  for (const acceptance of ["post_only","wrong_version",undefined] as const) {
    const item=randomUUID();
    await pool.query(`INSERT INTO warehouse_items (id,code,org_id,package_id,location_id,intake_batch_id,identity_state,
        condition_state,custody_state,received_at,item_kind)
      SELECT $1,$2,org_id,package_id,location_id,$3,'identified','good','stored',now(),'physical_unit'
      FROM warehouse_items WHERE id=$4`,[item,"W57-U-"+item.slice(0,8),randomUUID(),histOrdItemId]);
    const {orderId,lineId,storage}=await attachWaitingOrder(item,acceptance);
    const path=`/staff/warehouse/items/${item}/waiting-clock`;
    const input={order_id:orderId,order_line_id:lineId,reason:"Customer information pending"};
    for (const extra of acceptance ? [{}] : [
      {free_days_override:1},
      {started_at:new Date(Date.now()-86400000).toISOString()},
      {order_id:histOrderId,order_line_id:histLineId},
    ]) {
      const denied=await warehouseAdmin.client.fetch(path,{...input,...extra},"POST",409);
      assert.equal(denied.body.error.code,"STORAGE_WAITING_REVIEW_REQUIRED");
      assert.equal((await pool.query("SELECT 1 FROM storage_custody_clocks WHERE warehouse_item_id=$1",[item])).rowCount,0);
    }
    if (!acceptance) {
      // A new publication does not replace accepted terms on the existing order.
      const d=await financeStaff.client.fetch("/staff/admin/storage-policy",{
        waiting_default_days:3,rate_schedule:{standard_apparel_cents:89},
      },"POST",201);
      await financeStaff.client.fetch(`/staff/admin/storage-policy/versions/${d.body.id}/submit`,{});
      await reviewerStaff.client.fetch(`/staff/admin/storage-policy/versions/${d.body.id}/publish`,{});
      const verified=(await warehouseAdmin.client.fetch(path,input,"POST",201)).body;
      assert.equal(verified.policy_version_id,storage.policy_version_id);
      assert.equal(verified.free_window_days,15);
      const run=await transaction(db=>runStorageAccrualAndReminderCycle(db,{
        clockIds:[verified.id],asOf:new Date(Date.parse(verified.free_until_at)+60000),
      }));
      assert.equal(run.accrued_total_cents,25);
      continue;
    }
    // A previously activated old clock with a real positive-rate segment,
    // but no independent consent, must not turn into a bill or reminder.
    const legacy=(await pool.query(`INSERT INTO storage_custody_clocks(org_id,warehouse_item_id,order_id,order_line_id,
      clock_kind,status,locked_policy_snapshot,free_window_days,free_started_at,free_until_at)
      VALUES ($1,$2,$3,$4,'customer_waiting','waiting_free',$5,15,now(),now()+interval '15 days') RETURNING id`,
      [custA.orgId,item,orderId,lineId,storage])).rows[0];
    await pool.query(`INSERT INTO storage_billing_segments(clock_id,org_id,warehouse_item_id,billing_mode,tier_code,
      unit_rate_cents,currency,effective_from,change_reason) VALUES ($1,$2,$3,'per_item','standard_apparel',25,'USD',now(),'Legacy import')`,
      [legacy.id,custA.orgId,item]);
    const run=await transaction(db=>runStorageAccrualAndReminderCycle(db,{clockIds:[legacy.id],asOf:new Date(Date.now()+90*86400000)}));
    assert.equal(run.accrued_entries_created,0);
    assert.equal(run.reminders_queued,0);
    const seg=await warehouseAdmin.client.fetch(`/staff/storage/clocks/${legacy.id}/segment`,
      {tier_code:"heavy_apparel",reason:"Cannot authorize an unaccepted fee"},"POST",409);
    assert.equal(seg.body.error.code,"STORAGE_WAITING_REVIEW_REQUIRED");
    const view=(await custA.client.fetch(`/orders/${orderId}/storage`)).body;
    const staff=(await superAdmin.client.fetch("/staff/storage/clocks")).body;
    for (const row of [view.items[0],staff.items.find((r:{id:string})=>r.id===legacy.id)]) {
      assert.equal(row.outstanding_cents,null);
      assert.equal(row.free_until_at,null);
    }
    assert.equal(view.total_outstanding_cents,null);
    assert.equal(view.items[0].daily_rate_cents,null);
    assert(view.pending_reviews.some((r:{reason:string})=>r.reason==="waiting_unverified"));
    await custB.client.fetch(`/orders/${orderId}/storage`,undefined,"GET",404);
  }
});
