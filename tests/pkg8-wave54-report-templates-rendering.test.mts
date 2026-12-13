import { extractPdfText, inspectPdf } from "./_helpers/pdf-inspection";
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
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

const ACCESS_KEY = "QCWW54TESTKEY";
const SECRET_KEY = "qcw-w54-report-secret-0123456789abcdef";
const REGION = "auto";
const BUCKET = "qcw-w54-reports";
const s3Store = new Map<string, { body: Buffer; contentType: string; etag: string; versionId: string }>();
let holdReportHead: { variantId: string; reached: (key: string) => void; release: Promise<void> } | undefined;

function verifySigV4W54(req: IncomingMessage, fullUrl: URL, payload: Buffer): boolean {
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
  if (!verifySigV4W54(req, fullUrl, payload)) {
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
    if (holdReportHead && key.includes(`/${holdReportHead.variantId}/`)) {
      const barrier = holdReportHead;
      holdReportHead = undefined;
      barrier.reached(key);
      await barrier.release;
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
      `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 400)})`,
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
      [userId, `EMP54-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
let tplAdmin: Awaited<ReturnType<typeof createStaff>>;
let reviewerA: Awaited<ReturnType<typeof createStaff>>;
let inspectorA: Awaited<ReturnType<typeof createStaff>>;
let inspectorOtherWh: Awaited<ReturnType<typeof createStaff>>;
let financeA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let locId: string;
let piOrderId: string;
let piLineId: string;
let piTaskId: string;
let gsOrderId: string;
let gsLineId: string;

let piTemplateId: string;
let piTemplateV1Id: string;
let piTemplateV2Id: string;
let scTemplateV1Id: string;
let gsTemplateV1Id: string;
let piFactVersionId: string;
let piBusinessReportId: string;
let publishedArtifactId: string;
let failedRenderJobId: string;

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
      providerKey: "w54-test-s3",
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
     VALUES ($1, $3, '深圳54模板渲染仓', 'Shenzhen W54 Render Lab', 'active', true, true, true, true),
            ($2, $4, '苏州54隔离仓', 'Suzhou W54 Isolated Lab', 'active', true, true, true, true)`,
    [whId, whOtherId, `WH54A-${whId.slice(0, 4)}`, `WH54B-${whOtherId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC54-${locId.slice(0, 4)}`, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-218");
  tplAdmin = await createStaff(["template_admin"], "tpla-218");
  reviewerA = await createStaff(["reviewer"], "rev-218", [whId]);
  inspectorA = await createStaff(["inspector"], "insp-218", [whId]);
  inspectorOtherWh = await createStaff(["inspector"], "inspo-218", [whOtherId]);
  financeA = await createStaff(["finance"], "fin-218");
  custA = await createCustomer("cust-218");

  // Seed one real Product Inspection order with bilingual locale set for end-to-end async worker rendering
  piOrderId = randomUUID();
  piLineId = randomUUID();
  const pkgId = randomUUID();
  const expId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  piTaskId = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 9000, 'USD', now(),
             '{"report_locale_set":["en-US","zh-CN"],"primary_report_locale":"en-US"}'::jsonb)`,
    [piOrderId, custA.orgId, custA.userId, `QW54PI${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [piLineId, custA.orgId, piOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, $3::jsonb, true)`,
    [expId, piLineId, {
      name: "Jacket-W54", declared_variant_id: randomUUID(), sku_code: "JACKET-BLUE-M",
      color_declared: "Blue", size_label: "M", supplier_alias: "Fixture supplier", purchase_order_ref: "PO-W54",
    }],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P54-${pkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [itemId, `ITM54-${itemId.slice(0, 6)}`, custA.orgId, pkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, custA.orgId, piLineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, ARRAY['measurements','visual']::text[])`,
    [piTaskId, piLineId, linkId, tplRow.template_version_id, whId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '54.2'::jsonb, 'cm', 'calibrated_tape', NULL, true, $3)`,
    [randomUUID(), piTaskId, inspectorA.userId],
  );

  // Seed Golden Sample Matching order for P2-1 benchmark snapshot + callout event rendering
  gsOrderId = randomUUID();
  gsLineId = randomUUID();
  const gsExpId = randomUUID();
  const gsItemId = randomUUID();
  const gsLinkId = randomUUID();
  const gsTaskId = randomUUID();
  const gsBenchmarkId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 7000, 'USD', now())`,
    [gsOrderId, custA.orgId, custA.userId, `QW54GS${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [gsLineId, custA.orgId, gsOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Golden-Matched"}'::jsonb, true)`,
    [gsExpId, gsLineId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
    [gsItemId, `ITM54-GS-${gsItemId.slice(0, 4)}`, custA.orgId, pkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [gsLinkId, custA.orgId, gsLineId, gsExpId, gsItemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, compiled_modules)
     VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', 1, ARRAY['measurements']::text[])`,
    [gsTaskId, gsLineId, gsLinkId, tplRow.template_version_id, whId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1, $2, 'chest_width', 'measurement', 1, 'RECORDED', '52.1'::jsonb, 'cm', 'calibrated_tape', NULL, true, $3)`,
    [randomUUID(), gsTaskId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, category_slug,
       version, state, seal_code, archived_measurement_spec_hash, measurement_snapshot,
       proposed_by, qa_approved_by, qa_approved_at, sealed_by, sealed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'apparel',1,'sealed',$8,$9,'{"chest_width_cm":52.0,"shoulder_cm":44.5}'::jsonb,$10,$11,now(),$10,now())`,
    [
      gsBenchmarkId,
      `GSB54-${gsBenchmarkId.slice(0, 5).toUpperCase()}`,
      custA.orgId,
      gsItemId,
      gsOrderId,
      gsTaskId,
      whId,
      `SEAL54-${gsBenchmarkId.slice(0, 5)}`,
      sha256("gs-spec-54"),
      inspectorA.userId,
      reviewerA.userId,
    ],
  );
  await pool.query(
    `INSERT INTO golden_sample_callout_events (
       id, benchmark_id, org_id, warehouse_id, task_id, event_type, seal_code_before, seal_code_after, note, actor_id
     ) VALUES ($1,$2,$3,$4,$5,'callout_checked_out',$6,$6,'Issued under seal for matching',$7)`,
    [randomUUID(), gsBenchmarkId, custA.orgId, whId, gsTaskId, `SEAL54-${gsBenchmarkId.slice(0, 5)}`, inspectorA.userId],
  );
});

after(async () => {
  registerRuntimeObjectStorageProvider(null);
  registerTestAllowedStorageEndpointOrigin(null);
  await new Promise<void>((resolve) => s3Server.close(() => resolve()));
  await pool.end();
});

test("T54-1 (Seed Five Templates as Drafts Without Forged SoD, Safety & Mandatory Section Locks)", async () => {
  const seed1 = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  assert.equal(seed1.body.created, 5);
  assert.equal(seed1.body.existing, 0);
  assert.equal(seed1.body.total, 5);

  const seed2 = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  assert.equal(seed2.body.created, 0);
  assert.equal(seed2.body.existing, 5);

  const listDraft = await tplAdmin.client.fetch("/staff/admin/report-templates");
  assert.equal(listDraft.body.templates.length, 5);
  // P1-2: Seed MUST NOT fabricate another human reviewer's SoD signature
  for (const t of listDraft.body.templates) {
    assert.equal(t.active_version_id, null, "Seeded template must remain unpublished draft until real QA review");
  }

  // tplAdmin submits all 5 v1 drafts and independent reviewerA publishes each
  for (const t of seed1.body.templates) {
    await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/submit`, {}, "POST", 200);
    await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${t.version_id}/publish`, {}, "POST", 200);
  }

  const list = await tplAdmin.client.fetch("/staff/admin/report-templates");
  const kinds = new Set(list.body.templates.map((t: any) => t.template_kind));
  assert.deepEqual(
    kinds,
    new Set([
      "product_inspection",
      "sample_comparison",
      "golden_sample_matching",
      "measurement_supplement",
      "reinspection_revision",
    ]),
  );

  const piTpl = list.body.templates.find((t: any) => t.template_kind === "product_inspection");
  const scTpl = list.body.templates.find((t: any) => t.template_kind === "sample_comparison");
  const gsTpl = list.body.templates.find((t: any) => t.template_kind === "golden_sample_matching");
  assert(piTpl && scTpl && gsTpl);
  assert(piTpl.active_version_id);
  piTemplateId = piTpl.id;
  piTemplateV1Id = piTpl.active_version_id;
  scTemplateV1Id = scTpl.active_version_id;
  gsTemplateV1Id = gsTpl.active_version_id;

  const baseCopy = {
    "en-US": {
      report_title: "Custom Inspection",
      subtitle: "Objective physical record",
      scope_notice: "Applies only to received physical items.",
      no_tolerance_notice: "No customer tolerance supplied.",
      uninspected_notice: "Uninspected items separated.",
      signoff_label: "QA Sign-off",
      not_inspected_items: ["Chemical composition"],
    },
    "zh-CN": {
      report_title: "自定义质检报告",
      subtitle: "客观实物记录",
      scope_notice: "仅适用于本次入仓实检实物。",
      no_tolerance_notice: "未提供客户公差标准。",
      uninspected_notice: "在库未检样品已隔离。",
      signoff_label: "独立复核签发",
      not_inspected_items: ["化学成分分析"],
    },
  };

  // Reject unsafe script injection
  const xssRes = await tplAdmin.client.fetch(
    "/staff/admin/report-templates",
    {
      template_code: "tpl-xss-bad",
      template_kind: "product_inspection",
      name_en: "Bad <script>alert(1)</script>",
      name_zh: "恶意脚本模板",
      supported_locales: ["en-US", "zh-CN"],
      page_config: {},
      sections_config: [
        { key: "identification", title_en: "ID", title_zh: "识别", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Summary", title_zh: "摘要", enabled: true, display_condition: "always" },
      ],
      copy_bundle: baseCopy,
    },
    "POST",
    422,
  );
  assert.equal(xssRes.body.error.code, "REPORT_TEMPLATE_UNSAFE_CONTENT");

  // Reject forbidden subjective wording (T19)
  const wordRes = await tplAdmin.client.fetch(
    "/staff/admin/report-templates",
    {
      template_code: "tpl-wording-bad",
      template_kind: "product_inspection",
      name_en: "Guaranteed Pass Report",
      name_zh: "主观担保报告",
      supported_locales: ["en-US", "zh-CN"],
      page_config: {},
      sections_config: [
        { key: "identification", title_en: "ID", title_zh: "识别", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Summary", title_zh: "摘要", enabled: true, display_condition: "always" },
      ],
      copy_bundle: baseCopy,
    },
    "POST",
    422,
  );
  assert.equal(wordRes.body.error.code, "FORBIDDEN_WORDING");

  // Reject missing zh-CN copy when zh-CN is in supported_locales
  const missLoc = await tplAdmin.client.fetch(
    "/staff/admin/report-templates",
    {
      template_code: "tpl-missing-zh",
      template_kind: "product_inspection",
      name_en: "Missing Locale Copy",
      name_zh: "缺失中文文案模板",
      supported_locales: ["en-US", "zh-CN"],
      page_config: {},
      sections_config: [
        { key: "identification", title_en: "ID", title_zh: "识别", enabled: true, display_condition: "always" },
        { key: "summary", title_en: "Summary", title_zh: "摘要", enabled: true, display_condition: "always" },
      ],
      copy_bundle: { "en-US": baseCopy["en-US"] },
    },
    "POST",
    422,
  );
  assert.equal(missLoc.body.error.code, "REPORT_TEMPLATE_LOCALE_COPY_MISSING");

  // P1-4 (§47.3): Reject disabling or omitting mandatory compliance/defect sections
  const piDet = await tplAdmin.client.fetch(`/staff/admin/report-templates/${piTemplateId}`);
  const activeV1 = piDet.body.versions[0];
  const badMandatory = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/versions`,
    {
      page_config: activeV1.page_config,
      sections_config: activeV1.sections_config.map((s: any) =>
        s.key === "defects_d01" ? { ...s, enabled: false } : s,
      ),
      copy_bundle: activeV1.copy_bundle,
    },
    "POST",
    422,
  );
  assert.equal(badMandatory.body.error.code, "REPORT_TEMPLATE_MANDATORY_SECTION_LOCKED");
});

test("T54-2 (Versioning, Cross-Editor Draft Tracking, SoD Publishing, Rollback & 062 DB Immutability)", async () => {
  const detail = await tplAdmin.client.fetch(`/staff/admin/report-templates/${piTemplateId}`);
  const v1 = detail.body.versions[0];
  assert.equal(v1.version_no, 1);
  assert.equal(v1.status, "published");

  // P1-2: Draft created by tplAdmin, then edited by reviewerA -> retires v2 and creates v3 owned by reviewerA (prevents reviewerA self-publish!)
  const draftV2 = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/versions`,
    {
      page_config: { ...v1.page_config, watermark_text: "INITIAL-DRAFT" },
      sections_config: v1.sections_config,
      copy_bundle: v1.copy_bundle,
      change_summary: "Initial draft v2 by tplAdmin",
    },
    "POST",
    201,
  );
  assert.equal(draftV2.body.version.version_no, 2);

  const editByReviewer = await reviewerA.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/versions`,
    {
      semantic_version: "tpl-product-inspection@2.0.0",
      page_config: { ...v1.page_config, watermark_text: "QCW-V2-VERIFIED" },
      sections_config: v1.sections_config,
      copy_bundle: v1.copy_bundle,
      change_summary: "Edited draft by reviewerA",
    },
    "POST",
    201,
  );
  piTemplateV2Id = editByReviewer.body.version.id;
  assert.equal(editByReviewer.body.version.version_no, 3);
  assert.equal(editByReviewer.body.version.created_by, reviewerA.userId);
  const v2Check = await pool.query<{ status: string }>(`SELECT status FROM report_template_versions WHERE id = $1`, [
    draftV2.body.version.id,
  ]);
  assert.equal(v2Check.rows[0]?.status, "retired");

  // tplAdmin submits v3; reviewerA (who authored v3!) MUST be blocked by SoD (403); superAdmin publishes v3!
  await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${piTemplateV2Id}/submit`, {}, "POST", 200);
  const selfPub = await reviewerA.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/publish`,
    {},
    "POST",
    403,
  );
  assert.equal(selfPub.body.error.code, "REPORT_TEMPLATE_SOD_VIOLATION");

  const pubRes = await superAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/publish`,
    {},
    "POST",
    200,
  );
  assert.equal(pubRes.body.version.status, "published");

  // Rollback from historical v1 creates v4 draft
  const rbRes = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/rollback`,
    { target_version_id: piTemplateV1Id },
    "POST",
    200,
  );
  assert.equal(rbRes.body.version.version_no, 4);
  assert.equal(rbRes.body.version.status, "draft");

  // 062 DB immutability triggers block DELETE and historical UPDATE with SQLSTATE 55000
  await assert.rejects(
    pool.query(`DELETE FROM report_templates WHERE id = $1`, [piTemplateId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_template_versions SET config_hash = $2 WHERE id = $1`, [piTemplateV2Id, sha256("tampered")]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_template_versions SET status = 'published' WHERE id = $1`, [piTemplateV1Id]),
    (err: any) => err?.code === "55000",
  );
});

test("T54-3 (Real Embedded CJK & Special-Symbol PDF Verification + Conditional Rendering Parity)", async () => {
  // 1. standard_no_tolerance: omits packaging_check, video_links, tolerance_summary; same source_document_hash across HTML & PDF!
  const stdHtmlEn = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "online_document", scenario: "standard_no_tolerance" },
    "POST",
    200,
  );
  const stdPdfEn = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "pdf", scenario: "standard_no_tolerance" },
    "POST",
    200,
  );
  assert.equal(stdHtmlEn.body.source_document_hash, stdPdfEn.body.source_document_hash);
  assert.deepEqual(stdHtmlEn.body.conditional_sections_included, stdPdfEn.body.conditional_sections_included);
  assert.deepEqual(stdHtmlEn.body.conditional_sections_omitted, stdPdfEn.body.conditional_sections_omitted);
  assert(stdHtmlEn.body.conditional_sections_omitted.includes("packaging_check"));
  assert(stdHtmlEn.body.conditional_sections_omitted.includes("video_links"));
  assert(stdHtmlEn.body.conditional_sections_omitted.includes("tolerance_summary"));
  assert(stdHtmlEn.body.html.includes("No customer tolerance specification was supplied"));

  const stdPdfBuf = Buffer.from(stdPdfEn.body.pdf_base64, "base64");
  assert.equal(stdPdfBuf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.equal(sha256(stdPdfBuf), stdPdfEn.body.output_sha256);

  // 2. with_tolerances_and_video in zh-CN: verify REAL Chinese text extraction via pypdf (NO [U+XXXX] gibberish!)
  const tvHtml = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "zh-CN", artifact_kind: "online_document", scenario: "with_tolerances_and_video" },
    "POST",
    200,
  );
  const tvPdf = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "zh-CN", artifact_kind: "pdf", scenario: "with_tolerances_and_video" },
    "POST",
    200,
  );
  assert.equal(tvHtml.body.source_document_hash, tvPdf.body.source_document_hash);
  assert(tvHtml.body.conditional_sections_included.includes("packaging_check"));
  assert(tvHtml.body.conditional_sections_included.includes("video_links"));
  assert(tvHtml.body.conditional_sections_included.includes("tolerance_summary"));
  assert(tvHtml.body.html.includes("50.0% (1/2)"));

  const zhPdfBytes = Buffer.from(tvPdf.body.pdf_base64, "base64");
  const zhExtracted = await extractPdfText(zhPdfBytes);
  assert(!zhExtracted.includes("[U+"), "zh-CN PDF must NEVER emit [U+XXXX] hex escapes");
  assert(zhExtracted.includes("标准商品质检报告"), `Expected Chinese report title in PDF text, got: ${zhExtracted.slice(0, 300)}`);
  assert(zhExtracted.includes("客户公差符合率"), "Expected localized Chinese tolerance summary in PDF");
  assert(zhExtracted.includes("第 1 页"), "Expected localized Chinese page footer in PDF");
  assert(zhExtracted.includes("50.0% (1/2)"), "Expected pass rate in PDF");

  // 3. special_chars_and_missing_diff: preserves Ø, ±, ×, °, — natively in BOTH HTML & PDF!
  const spHtml = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${scTemplateV1Id}/preview`,
    { locale: "en-US", artifact_kind: "online_document", scenario: "special_chars_and_missing_diff" },
    "POST",
    200,
  );
  const spPdf = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${scTemplateV1Id}/preview`,
    { locale: "en-US", artifact_kind: "pdf", scenario: "special_chars_and_missing_diff" },
    "POST",
    200,
  );
  assert.equal(spHtml.body.source_document_hash, spPdf.body.source_document_hash);
  assert(!spHtml.body.html.includes("<script>alert"), "HTML preview must escape script tags");
  assert(spHtml.body.html.includes("—"), "Missing comparison diff must render as em-dash '—'");

  const spExtracted = await extractPdfText(Buffer.from(spPdf.body.pdf_base64, "base64"));
  assert(!spExtracted.includes("[U+"), "Special chars PDF must NEVER emit [U+XXXX] escapes");
  assert(spExtracted.includes("Ø") && spExtracted.includes("±0.2") && spExtracted.includes("—"), `Expected Ø, ±0.2, — in PDF text, got: ${spExtracted}`);
});

test("T54-4 (Large-Batch Multi-Page A4 Pagination & Golden Sample Matching Callout/Snapshot Rendering)", async () => {
  // 1. large_batch_50_items: real multi-page A4 PDF pagination (page_count >= 3) + uninspected custody section
  const batchPdf = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "zh-CN", artifact_kind: "pdf", scenario: "large_batch_50_items" },
    "POST",
    200,
  );
  assert(batchPdf.body.page_count >= 3, `Expected multi-page A4 PDF (>= 3 pages), got ${batchPdf.body.page_count}`);
  assert(batchPdf.body.conditional_sections_included.includes("scope_and_uninspected"));
  const batchBytes = Buffer.from(batchPdf.body.pdf_base64,"base64");
  const batchTxt = await extractPdfText(batchBytes);
  if (process.env.QCW_CAPTURE_REPORT_FIXTURES==="1") {
    const {mkdirSync,writeFileSync}=await import("node:fs");
    mkdirSync(".next/qc-report-review",{recursive:true});
    writeFileSync(".next/qc-report-review/batch-50-zh.pdf",batchBytes);
  }
  assert(batchTxt.includes(`第 ${batchPdf.body.page_count} 页 / 共 ${batchPdf.body.page_count} 页`));

  // 2. P2-1: Golden Sample Matching real fact freeze -> HTML & PDF render callout_events + measurement_snapshot
  const gsFreeze = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: gsLineId, report_kind: "golden_sample_matching" },
    "POST",
    201,
  );
  const gsFactId = gsFreeze.body.fact_version.id;
  // The exact keys remain in the frozen audit record, not the customer copy.
  const {benchmarks,callout_events}=gsFreeze.body.fact_version.facts.golden_benchmark;
  assert.equal(benchmarks.length,1);
  const [benchmark]=benchmarks;
  assert(Object.hasOwn(benchmark.measurement_snapshot,"chest_width_cm"));
  assert.equal(benchmark.measurement_snapshot.chest_width_cm,52);
  assert.equal(benchmark.measurement_snapshot.shoulder_cm,44.5);
  assert.equal(callout_events.length,1);
  assert.equal(callout_events[0].event_type,"callout_checked_out");
  assert.equal(callout_events[0].benchmark_id,benchmark.id);
  assert.equal(callout_events[0].seal_code_before,benchmark.seal_code);
  assert.equal(callout_events[0].seal_code_after,benchmark.seal_code);
  assert(benchmark.seal_code.startsWith("SEAL54-"));
  for(const locale of ["en-US","zh-CN"] as const) {
    const preview=(artifact_kind:"pdf"|"online_document")=>reviewerA.client.fetch(
      `/staff/admin/report-templates/versions/${gsTemplateV1Id}/preview`,
      {locale,artifact_kind,fact_version_id:gsFactId},"POST",200);
    const gsHtml=await preview("online_document"), gsPdf=await preview("pdf");
    assert.equal(gsHtml.body.source_document_hash,gsPdf.body.source_document_hash);
    const gsTxt=await extractPdfText(Buffer.from(gsPdf.body.pdf_base64,"base64"));
    for (const file of [gsHtml.body.html,gsTxt]) {
      const compact=file.replace(/\s+/g,"");
      for(const expected of [benchmark.benchmark_code,benchmark.seal_code,"44.5","Issued under seal for matching",
        ...(locale==="zh-CN" ? ["胸宽: 52 单位待核实","调用出库","已封存"] : ["Chest width: 52 Unit unverified","Checked out","Sealed"])]) {
        assert(compact.includes(expected.replace(/\s+/g,"")),expected);
      }
      assert.doesNotMatch(compact,/callout_checked_out|chest_width_cm|shoulder_cm/);
    }
  }
});

test("Reader copy: localized checks and states retain exact measurements without audit metadata",async()=>{
  const {getDefaultReportTemplateSpecs}=await import("../packages/core/report-templates");
  const {sha256Canonical}=await import("../packages/core/report-facts");
  const {buildCanonicalRenderDocument,prepareReportIllustrations,renderReportHtml,renderReportPdf}=
    await import("../packages/core/report-renderer");
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {SharedInspectionSummary}=await import("../app/report-sharing");
  const {LocaleContext}=await import("../app/locale-context");
  const task={id:randomUUID(),item_code:"SAMPLE-04",compiled_modules:["measurements","packaging_check"]};
  const checks=[
    ["body_length_cm","NOT_APPLICABLE",null,null],
    ["sleeve_length_cm","NOT_TESTED",null,null],
    ["underbust_flat_cm","BLOCKED",null,null],
    ["hip_flat_cm","RECORDED",0,"inch"],
    ["shoulder_width_cm","RECORDED","21.50","cm"],
    ["chest_flat_cm","NOT_OBSERVED",null,null],
    ["leg_opening_flat_cm","OBSERVED_ISSUE",null,null],
    ["future_controlled_point","FUTURE_STATE",null,null],
    ["appearance","RECORDED",false,null],
  ] as const;
  const privateId=randomUUID();
  const visible=(v:string)=>v.replace(/\s+/g,"");
  for (const locale of ["en-US","zh-CN"] as const) {
    const zh=locale==="zh-CN";
    const items=checks.map(([item_key,status,typed_value,unit],i)=>({
      id:"frozen-"+i, task_id:task.id,component:"measurement",item_key,status,typed_value,unit,
    }));
    const expectLabels=(raw:string)=>{
      const text=visible(raw);
      for (const label of zh
        ? ["前衣长（肩顶至下摆）","不适用","袖长","未检测","受阻","未见异常","发现异常","待复核","21.50","inch"]
        : ["Front body length (HPS)","Not applicable","Sleeve length","Not tested","Blocked","No issue observed","Issue observed","Review required","21.50","inch"]) {
        assert(text.includes(visible(label)),label);
      }
      assert.doesNotMatch(text,/body_length_cm|sleeve_length_cm|NOT_APPLICABLE|NOT_TESTED|BLOCKED|NOT_OBSERVED|OBSERVED_ISSUE|future_controlled_point|FUTURE_STATE/);
      assert(!text.includes(privateId) && !text.includes("PRIVATEFIXTURE"));
    };
    const custom=zh ? "肩顶至后身接缝（客户指定）" : "Shoulder seam to back panel (customer point)";
    const customRow={...items[0],id:"custom",point_label_en:"Shoulder seam to back panel (customer point)",
      point_label_zh:"肩顶至后身接缝（客户指定）",status:"RECORDED",typed_value:47.5,unit:"mm"};
    // Exactly the fields available to a shared reader: a renamed point and
    // the default of the same ID have no distinct title in this contract.
    const sharedRows=[...items,customRow].map(({item_key,component,status,typed_value,unit})=>
      ({item_key,component,status,typed_value,unit,method:null,tolerance:null}));
    const share=renderToStaticMarkup(createElement(LocaleContext.Provider,
      {value:{locale,saving:false,switchLocale:async()=>{}}},
      createElement(SharedInspectionSummary,{facts:{measurements:[...sharedRows,
        {item_key:"ins_"+privateId,component:privateId,status:"RECORDED",typed_value:"Approved entry",method:"PRIVATEFIXTURE"},
        {item_key:"finished_garment_weight",component:"main",status:"RECORDED",typed_value:0,unit:"g"},
        {item_key:"fabric_gsm",component:"main",status:"RECORDED",typed_value:390,unit:"g/m²"},
        {item_key:"finished_garment_weight",component:"main",status:"RECORDED",typed_value:201,unit:"cm"},
        {item_key:"finished_garment_weight",component:"main",status:"RECORDED",typed_value:115,unit:"PRIVATEFIXTURE"},
      ]}})));
    for (const expected of [zh?"详见完整报告":"See full report","Approved entry",zh?"否":"No",">0<",">—<",
      zh?"请在完整报告中查看该测量项":"See full report for this measurement",
      zh?"整件重量":"Finished garment weight",zh?"单位待核实":"Unit unverified","390","g/m²","201","115",
      ...(zh ? ["不适用","未检测","受阻","未见异常","发现异常","待复核"]
        : ["Not applicable","Not tested","Blocked","No issue observed","Issue observed","Review required"])]) {
      assert(share.includes(expected),expected);
    }
    assert.doesNotMatch(share,/body_length_cm|sleeve_length_cm|NOT_APPLICABLE|future_controlled_point|FUTURE_STATE|PRIVATEFIXTURE|>cm</);
    assert(!share.includes(privateId) && !share.includes("47.5") && !share.includes("21.50") && !share.includes(custom));
    assert(!share.includes(zh?"前衣长":"Front body length"));
    for (const kind of ["product_inspection","golden_sample_matching","measurement_supplement","reinspection_revision","sample_comparison"] as const) {
      const spec=getDefaultReportTemplateSpecs().find(t=>t.template_kind===kind)!;
      const template={...spec,page_config:{...spec.page_config,
        ...(kind==="reinspection_revision"?{orientation:"landscape" as const,margin_pt:{left:72,right:72,top:72,bottom:72}}:{})},
        version_id:randomUUID(),version_no:1,semantic_version:"reader-v1",config_hash:sha256Canonical(kind)};
      const facts={report_kind:kind,scope:{order_public_no:"TEST-READER"},tasks:[task],
        inspection_results:[...items,
          customRow,
          {...items[4],id:"object",typed_value:{value:37.75,operator:"PRIVATEFIXTURE"}},
          {...items[4],id:"invalid-unit",item_key:"neck_opening_cm",typed_value:18.125,unit:"kg",
            tolerance:{customer_supplied:true,target:18.125,unit:"kg",plus:1,minus:1,deviation:0,within_customer_tolerance:true}},
          {...items[1],id:"long",item_key:"recorded_text",point_label_en:"Marking",point_label_zh:"印字",
            status:"RECORDED",typed_value:"QA_<12>",reason:(zh?"保持实物测量记录。":"Keep the actual measurement. ").repeat(30)+"END44"},
        ],
        ...(kind==="golden_sample_matching"?{golden_benchmark:{benchmarks:[{
          benchmark_code:"REF-01",version:1,state:"sealed",seal_code:"SEAL-04",
          measurement_snapshot:{item_id:privateId,category_slug:"PRIVATEFIXTURE",item_code:"GOLD-04",
            note:"PRIVATEFIXTURE",supersedes_benchmark_id:privateId,
            chest_width_cm:{value:52,unit:"cm",internal:{id:privateId}},
            body_length_cm:{measured:0,unit:"inch",operator_note:"PRIVATEFIXTURE"},
            neck_opening_cm:{value:8.25,unit:"kg"},strap_to_hem_cm:{measured:9.5,unit:"PRIVATEFIXTURE"},
            unknown_snapshot:{internal:"PRIVATEFIXTURE"},sleeve_length_cm:51.25},
        }],callout_events:[{event_type:"seal_verified",note:"AUTHORISED NOTE"}],
          benchmark_deltas:[{benchmark_code:"REF-01",item_code:"SAMPLE-04",metric_key:"neck_opening_cm",
            baseline_value:8.25,actual_value:8.75,unit:"kg",display_delta:"+0.5 kg",comparison_status:"within_tolerance"}]}}:{}),
        ...(kind==="sample_comparison"?{comparison:{metric_spreads:[
          ["sleeve_length_cm","cm",0],["shoulder_width_cm","inch",21.5],["inseam_cm",null,12.75],
          ["chest_width_cm","kg",53.5],["waist_flat_cm","PRIVATEFIXTURE",7.25],
        ].map(([item_key,unit,value])=>({item_key,unit,
          sample_count_recorded:1,expected_member_count:2,min:null,max:null,display_diff:"—",
          values_by_member:{"UNIT-A":value,"UNIT-B":null}}))}}:{}),
      };
      const factHash=sha256Canonical(facts);
      const {document,source_document_hash}=buildCanonicalRenderDocument({
        template,locale,facts,factHash,factVersion:1,factVersionId:randomUUID(),
      });
      const images=await prepareReportIllustrations(document,facts);
      const html=renderReportHtml(document,source_document_hash,images);
      const pdf=await renderReportPdf(document,source_document_hash,images);
      assert.equal(sha256Canonical(document),source_document_hash);
      assert.equal(sha256Canonical(facts),factHash);
      assert.equal(sha256(html.buffer),html.sha256);
      assert.equal(sha256(pdf.bytes),pdf.sha256);
      const extracted=await extractPdfText(pdf.bytes);
      for (const raw of [html.html,extracted]) {
        const text=visible(raw);
        if (kind==="sample_comparison") {
          for(const label of [zh?"袖长":"Sleeve length","UNIT-A: 0","UNIT-B: —","1/2"]) {
            assert(text.includes(visible(label)),label);
          }
          const verify=zh?"单位待核实":"Unit unverified";
          for(const label of [zh?"袖长 (cm)":"Sleeve length (cm)",zh?"肩宽 (inch)":"Shoulder width (inch)",
            (zh?"内长":"Inseam length")+" ("+verify+")",(zh?"胸宽":"Chest width")+" ("+verify+")",
            "UNIT-A: 21.5","UNIT-A: 12.75","UNIT-A: 53.5","UNIT-A: 7.25"]) assert(text.includes(visible(label)),label);
          assert.equal(text.split("UNIT-B:—").length-1,5);
          assert.doesNotMatch(text,/sleeve_length_cm|shoulder_width_cm|chest_width_cm|PRIVATEFIXTURE|\(kg\)/);
          continue;
        }
        expectLabels(raw);
        for(const value of [custom,"47.5","37.75","END44","18.125",zh?"单位待核实":"Unit unverified"]) assert(text.includes(visible(value)),value);
        assert.doesNotMatch(text,/18\.125kg|100\.0%\(1\/1\)/);
        if (kind==="golden_sample_matching") {
          for (const token of ["GOLD-04","52 cm","0 inch","51.25","AUTHORISED NOTE",
            zh?"验封":"Seal verified",zh?"单位待核实":"Unit unverified"]) assert(text.includes(visible(token)),token);
          for (const value of ["8.25","9.5","51.25"]) assert(text.includes(value+(zh?"单位待核实":"Unitunverified")));
          assert(text.includes("8.75") && !text.includes(zh?"在公差内":"Withintolerance"));
          assert.doesNotMatch(text,/item_id|category_slug|supersedes_benchmark_id|operator_note|unknown_snapshot|seal_verified|8\.25kg|8\.75kg|0\.5kg/);
        }
      }
      if (kind!=="sample_comparison") {
        assert(html.html.includes("QA_&lt;12&gt;") && !html.html.includes("QA_<12>"));
        assert(extracted.includes("QA_<12>"));
        assert.match(html.html,/<td>0<\/td><td>inch<\/td>/);
        assert(html.html.includes(`<td>18.125</td><td>${zh?"单位待核实":"Unit unverified"}</td>`));
      }
    }
  }
});

test("Historical supplemental records cannot generate new PDF or HTML without frozen approval and evidence",async()=>{
  const {getDefaultReportTemplateSpecs}=await import("../packages/core/report-templates");
  const {sha256Canonical}=await import("../packages/core/report-facts");
  const {buildCanonicalRenderDocument,prepareReportIllustrations,renderReportHtml,renderReportPdf}=
    await import("../packages/core/report-renderer");
  const template={...getDefaultReportTemplateSpecs().find(t=>t.template_kind==="product_inspection")!,
    version_id:randomUUID(),version_no:1,semantic_version:"w54-private-fixture",config_hash:sha256Canonical("w54")};
  const item_key=`ins_${randomUUID().replaceAll("-","")}_1_supplement_fixture`;
  const task={id:randomUUID(),item_code:"W54-A",warehouse_item_id:randomUUID(),compiled_modules:["supplement_fixture"]};
  const result={id:randomUUID(),task_id:task.id,component:"main",item_key,attempt:1,status:"RECORDED",
    typed_value:"Source observation with no verified translation",method:"Source only"};
  const oldPhoto={task_id:task.id,evidence_id:randomUUID(),media_kind:"photo",capture_key:item_key,
    evidence_purpose:"inspection_shot",original_sha256:sha256Canonical("synthetic")};
  for (const legacy of [
    {inspection_results:[result],evidence_index:[]},
    {inspection_results:[],evidence_index:[oldPhoto]},
    {inspection_results:[result],evidence_index:[oldPhoto],visual_observations:[
      {result_id:result.id,task_id:task.id,photos:[],label_en:"Unknown",label_zh:"未知"},
    ]},
  ]) {
    const facts={report_kind:"product_inspection",scope:{order_public_no:"TEST-W54"},tasks:[task],...legacy};
    const factHash=sha256Canonical(facts);
    for(const locale of ["zh-CN","en-US"] as const) {
      for(const format of ["pdf","html"]) {
        await assert.rejects(async()=>{
          const {document,source_document_hash}=buildCanonicalRenderDocument({
            template,locale,facts,factHash,factVersion:1,factVersionId:randomUUID(),
          });
          const images=await prepareReportIllustrations(document,facts);
          return format==="pdf" ? renderReportPdf(document,source_document_hash,images)
            : renderReportHtml(document,source_document_hash,images);
        },{code:"REPORT_QA_DRIFT_DETECTED"},locale+" "+format);
      }
    }
    assert.equal(sha256Canonical(facts),factHash);
  }
});

test("T54-5 (Out-of-TX Worker Pool, Unified S3 Object Storage, Terminal Job 409 & Historical Publish Freeze)", async () => {
  // Freeze Wave 53 facts with pinned template v2 semantic_version ("tpl-product-inspection@2.0.0")
  const freezeRes = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: piLineId,
      report_kind: "product_inspection",
      render_template_version: "tpl-product-inspection@2.0.0",
    },
    "POST",
    201,
  );
  piBusinessReportId = freezeRes.body.business_report.id;
  piFactVersionId = freezeRes.body.fact_version.id;
  const [taskFact] = freezeRes.body.fact_version.facts.tasks;
  assert.equal(taskFact.declared_variant.sku_code, "JACKET-BLUE-M");
  assert.equal(taskFact.declared_variant.purchase_order_ref, undefined);
  const enPdfVar = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf");
  const enHtmlVar = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "online_document");
  const zhPdfVar = freezeRes.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "pdf");
  assert(enPdfVar && enHtmlVar && zhPdfVar);

  // Enqueue en-US PDF & HTML render jobs
  const enqPdf = await inspectorA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/render-jobs`, {}, "POST", 201);
  const enqHtml = await inspectorA.client.fetch(`/staff/reports/variants/${enHtmlVar.id}/render-jobs`, {}, "POST", 201);
  assert.equal(enqPdf.body.job.status, "queued");
  assert.equal(enqHtml.body.job.status, "queued");

  // Execute asynchronously via real workOnce() loop (QUEUE_EXECUTION_POOLS.report_render + 3-phase out-of-TX)
  let ticks = 0;
  while (ticks < 10 && (await workOnce())) {
    ticks++;
  }
  assert(ticks >= 2, "Worker should process both queued render jobs");

  // Verify both artifacts uploaded to S3 storage_provider_key = 'w54-test-s3' (NOT private_files BYTEA!)
  const arts = await reviewerA.client.fetch(
    `/staff/reports/render-artifacts?business_report_id=${piBusinessReportId}`,
  );
  assert.equal(arts.body.artifacts.length, 2);
  const pdfArt = arts.body.artifacts.find((a: any) => a.artifact_kind === "pdf");
  const htmlArt = arts.body.artifacts.find((a: any) => a.artifact_kind === "online_document");
  assert(pdfArt && htmlArt);
  assert.equal(pdfArt.source_document_hash, htmlArt.source_document_hash);
  publishedArtifactId = pdfArt.id;

  const soCheck = await pool.query<{
    id: string;
    storage_provider_key: string;
    variant_kind: string;
    object_key: string;
  }>(`SELECT id, storage_provider_key, variant_kind, object_key FROM storage_objects WHERE id = ANY($1::uuid[])`, [
    [pdfArt.storage_object_id, htmlArt.storage_object_id],
  ]);
  for (const so of soCheck.rows) {
    assert.equal(so.storage_provider_key, "w54-test-s3");
    assert(s3Store.has(`${BUCKET}/${so.object_key}`), "Artifact bytes must reside in configured S3 object storage");
    const pfCount = await pool.query(`SELECT 1 FROM private_files WHERE key = $1`, [so.object_key]);
    assert.equal(pfCount.rowCount, 0, "private_files BYTEA must not duplicate external object storage");
  }
  assert.equal(soCheck.rows.find((r) => r.id === pdfArt.storage_object_id)?.variant_kind, "report_pdf");
  assert.equal(soCheck.rows.find((r) => r.id === htmlArt.storage_object_id)?.variant_kind, "export");

  const dlPdf = await reviewerA.client.fetchRaw(`/staff/reports/render-artifacts/${pdfArt.id}/download`, undefined, "GET", 200);
  assert.equal(dlPdf.buffer.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.equal(sha256(dlPdf.buffer), pdfArt.output_sha256);
  const dlHtml = await reviewerA.client.fetchRaw(`/staff/reports/render-artifacts/${htmlArt.id}/download`, undefined, "GET", 200);
  for (const artifact of [dlHtml.buffer.toString("utf8"), await extractPdfText(dlPdf.buffer)]) {
    assert(artifact.includes("JACKET-BLUE-M"));
    assert(artifact.includes("Assigned add-ons"));
    assert(!artifact.includes("PO-W54"));
    assert(!artifact.includes("Fixture supplier"));
  }

  // Neither a guessed digest nor a single approved language can publish a bundle.
  const firstApproval = await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/qa-review`,
    {decision:"approve",render_artifact_id:pdfArt.id,candidate_sha256:"0".repeat(64)}, "POST", 409);
  assert.equal(firstApproval.body.error.code,"REPORT_LOCALE_QA_INCOMPLETE");
  await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/qa-review`,
    { ...await inspectCandidate(reviewerA.client,enPdfVar.id), decision:"approve" }, "POST", 200);
  await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/publish`, {}, "POST", 409);
  const pending = await pool.query("SELECT published_at FROM report_language_variants WHERE id=$1",[enPdfVar.id]);
  assert.equal(pending.rows[0].published_at,null);

  // Failure recovery test on zh-CN PDF: simulate render failure outside TX -> 409 terminal guard on re-exec -> attempt 2 succeeds!
  const enqZh1 = await inspectorA.client.fetch(`/staff/reports/variants/${zhPdfVar.id}/render-jobs`, {}, "POST", 201);
  failedRenderJobId = enqZh1.body.job.id;
  const simFail = await executeReportRenderJobIsolated(failedRenderJobId, { simulateFailureStage: "render" });
  assert.equal(simFail.status, "failed");
  assert.equal(simFail.failure_stage, "render");

  // P1-1: executing an already-failed job returns HTTP 409 REPORT_RENDER_JOB_TERMINAL (not 500!)
  const reExecTerm = await reviewerA.client.fetch(
    `/staff/reports/render-jobs/${failedRenderJobId}/execute`,
    {},
    "POST",
    409,
  );
  assert.equal(reExecTerm.body.error.code, "REPORT_RENDER_JOB_TERMINAL");

  const enqZh2 = await inspectorA.client.fetch(`/staff/reports/variants/${zhPdfVar.id}/render-jobs`, {}, "POST", 201);
  assert.equal(enqZh2.body.job.attempt_no, 2);
  const jobId = enqZh2.body.job.id;
  const executePath = `/staff/reports/render-jobs/${jobId}/execute`;
  const reached = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  holdReportHead = { variantId: zhPdfVar.id, reached: reached.resolve, release: release.promise };
  const firstRun = reviewerA.client.fetch(executePath, { worker_id: "same-worker-name" }, "POST", 409);
  let renderedArtifactId: string;
  try {
    const staleObjectKey = await Promise.race([
      reached.promise,
      firstRun.then(() => assert.fail("First render returned before uploading")),
    ]);
    const duplicate = await reviewerA.client.fetch(executePath, { worker_id: "same-worker-name" }, "POST", 409);
    assert.equal(duplicate.body.error.code, "REPORT_RENDER_JOB_ACTIVE");
    await pool.query(`UPDATE report_render_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);
    const execZh2 = await reviewerA.client.fetch(executePath, { worker_id: "same-worker-name" }, "POST", 200);
    assert.equal(execZh2.body.status, "succeeded");
    renderedArtifactId = execZh2.body.artifact.id;
    release.resolve();
    assert.equal((await firstRun).body.error.code, "STALE_QUEUE_LEASE");
    const artifacts = await pool.query(`SELECT id FROM report_render_artifacts WHERE render_job_id = $1`, [jobId]);
    assert.deepEqual(artifacts.rows, [{ id: renderedArtifactId }]);
    assert.equal(s3Store.has(staleObjectKey), false);
  } finally {
    holdReportHead = undefined;
    release.resolve();
    await firstRun.catch(() => undefined);
  }
  // Download generated zh-CN PDF from S3 and verify real CJK text extraction via pypdf
  const dlZhPdf = await reviewerA.client.fetchRaw(
    `/staff/reports/render-artifacts/${renderedArtifactId}/download`,
    undefined,
    "GET",
    200,
  );
  const workerZhTxt = await extractPdfText(dlZhPdf.buffer);
  assert(!workerZhTxt.includes("[U+"));
  assert(workerZhTxt.includes("标准商品质检报告") && workerZhTxt.includes("54.2"));

  const zhHtmlVar = freezeRes.body.variants.find((v:any)=>v.locale==="zh-CN" && v.artifact_kind==="online_document");
  assert(zhHtmlVar);
  const zhJob = await inspectorA.client.fetch(`/staff/reports/variants/${zhHtmlVar.id}/render-jobs`,{},"POST",201);
  assert.equal((await executeReportRenderJobIsolated(zhJob.body.job.id)).status,"succeeded");
  const unopened = await reviewerA.client.fetch(`/staff/reports/render-artifacts?variant_id=${zhHtmlVar.id}`);
  const [latest] = unopened.body.artifacts;
  await reviewerA.client.fetch(`/staff/reports/variants/${zhHtmlVar.id}/qa-review`,
    {decision:"approve",render_artifact_id:latest.id,candidate_sha256:latest.output_sha256}, "POST", 409);
  for (const v of [enHtmlVar,zhPdfVar,zhHtmlVar]) {
    await reviewerA.client.fetch(`/staff/reports/variants/${v.id}/qa-review`,
      {...await inspectCandidate(reviewerA.client,v.id),decision:"approve"}, "POST",200);
  }
  const released = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}/publish-release`,{},"POST",200);
  const manifest=released.body.release.published_variants_manifest;
  assert.equal(manifest.length,4);
  assert.equal(manifest.find((v:any)=>v.variant_id===enPdfVar.id).sha256,sha256(dlPdf.buffer));
  assert.equal(manifest.find((v:any)=>v.variant_id===zhPdfVar.id).sha256,sha256(dlZhPdf.buffer));
  const pubVar = await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/publish`, {}, "POST", 200);
  assert.equal(pubVar.body.published_sha256, pdfArt.output_sha256);
  const mutPub = await inspectorA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/translations`,{translations:[]},"POST",409);
  assert.equal(mutPub.body.error.code,"REPORT_VARIANT_IMMUTABLE");
  await assert.rejects(pool.query("UPDATE report_language_variants SET qa_status='qa_returned' WHERE id=$1",[enPdfVar.id]),
    (err:any)=>err?.code==="55000");

  // Publish template v4 (rollback from v1) and verify already-published en-US PDF variant & artifact are unaffected!
  const tplDetail = await tplAdmin.client.fetch(`/staff/admin/report-templates/${piTemplateId}`);
  const v4Draft = tplDetail.body.versions.find((v: any) => v.version_no === 4);
  await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${v4Draft.id}/submit`, {}, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${v4Draft.id}/publish`, {}, "POST", 200);

  const overviewAfter = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}`);
  const pubRowAfter = overviewAfter.body.variants.find((v: any) => v.id === enPdfVar.id);
  assert.equal(pubRowAfter.published_sha256, pdfArt.output_sha256);
  assert.equal(pubRowAfter.render_template_version, "tpl-product-inspection@2.0.0");

  // Verify append-only immutability on report_render_artifacts (SQLSTATE 55000)
  await assert.rejects(
    pool.query(`DELETE FROM report_render_artifacts WHERE id = $1`, [publishedArtifactId]),
    (err: any) => err?.code === "55000",
  );
});

test("T54-6 (RBAC, Cross-Warehouse & template_admin Isolation, Custom Role, PAGE-M24 & i18n)", async () => {
  // Unauthorized roles rejected
  await financeA.client.fetch("/staff/admin/report-templates", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/report-templates", undefined, "GET", 403);

  // P0-2: template_admin can preview synthetic scenario (200) but CANNOT access real fact_version_id (403)
  await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "online_document", scenario: "standard_no_tolerance" },
    "POST",
    200,
  );
  await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "online_document", fact_version_id: piFactVersionId },
    "POST",
    403,
  );

  // P0-2: Cross-warehouse inspectorOtherWh (whOtherId) blocked from whId artifacts, download, preview-by-fact & unfiltered listing
  await inspectorOtherWh.client.fetch(
    `/staff/reports/render-artifacts?business_report_id=${piBusinessReportId}`,
    undefined,
    "GET",
    403,
  );
  await inspectorOtherWh.client.fetch(
    `/staff/reports/render-artifacts/${publishedArtifactId}/download`,
    undefined,
    "GET",
    403,
  );
  const crossList = await inspectorOtherWh.client.fetch("/staff/reports/render-artifacts");
  assert.equal(
    crossList.body.artifacts.some((a: any) => a.business_report_id === piBusinessReportId),
    false,
    "Cross-warehouse staff must never see whId artifacts in unfiltered list",
  );
  await inspectorOtherWh.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "online_document", fact_version_id: piFactVersionId },
    "POST",
    403,
  );

  // P1-3: Dynamic custom RBAC role grants report.templates_read cleanly
  const customReader = await createStaff(["receiver"], "custom-tpl-reader", [whId]);
  await customReader.client.fetch("/staff/admin/report-templates", undefined, "GET", 403);
  const roleId = randomUUID();
  await pool.query(
    `INSERT INTO rbac_roles (id, role_code, display_name_en, display_name_zh, permissions, status, is_system_preset, created_by, approved_by)
     VALUES ($1, $2, 'Template Viewer', '模板查看员', ARRAY['report.templates_read']::text[], 'active', false, $3, $4)`,
    [roleId, `tpl_view_${roleId.slice(0, 6)}`, superAdmin.userId, reviewerA.userId],
  );
  await pool.query(
    `INSERT INTO staff_custom_role_assignments (user_id, role_id, warehouse_scope, assigned_by)
     VALUES ($1, $2, ARRAY[]::text[], $3)`,
    [customReader.userId, roleId, superAdmin.userId],
  );
  const customList = await customReader.client.fetch("/staff/admin/report-templates");
  assert.equal(customList.body.templates.length, 5);

  // PAGE-M24 route & access control
  const route = resolvePortalRoute("/admin/report-templates");
  assert.deepEqual(route, { area: "admin", view: "admin-report-templates" });
  assert.equal(canOpenStaffPage("/admin/report-templates", route!, ["template_admin"]), true);
  assert.equal(canOpenStaffPage("/admin/report-templates", route!, ["reviewer"]), true);
  assert.equal(canOpenStaffPage("/admin/report-templates", route!, ["finance"]), false);

  // Exact staffTabs invariants preserved
  assert.deepEqual(
    staffTabs("admin", ["finance"]).map(([p]) => p),
    ["/admin", "/admin/finance"],
  );
  assert.deepEqual(
    staffTabs("admin", ["support"]).map(([p]) => p),
    ["/admin", "/admin/orders", "/admin/tickets", "/admin/logistics"],
  );
  assert.deepEqual(
    staffTabs("admin", ["template_admin"]).map(([p]) => p),
    ["/admin", "/admin/settings", "/admin/translations"],
  );

  // Bilingual error localization for all Wave 54 error codes
  for (const code of [
    "REPORT_TEMPLATE_EXISTS",
    "REPORT_TEMPLATE_ARCHIVED",
    "REPORT_TEMPLATE_UNSAFE_CONTENT",
    "REPORT_TEMPLATE_DUPLICATE_SECTION",
    "REPORT_TEMPLATE_LOCALE_COPY_MISSING",
    "REPORT_TEMPLATE_INVALID_STATE",
    "REPORT_TEMPLATE_SOD_VIOLATION",
    "REPORT_TEMPLATE_NOT_PUBLISHED",
    "REPORT_TEMPLATE_MANDATORY_SECTION_LOCKED",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_54", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_54", "zh-CN"), `Missing zh-CN for ${code}`);
  }
});

test("T54-7: both locales of all five template types render legible, inspectable pages", async () => {
  const { body } = await tplAdmin.client.fetch("/staff/admin/report-templates");
  assert.equal(body.templates.length, 5);
  for (const t of body.templates) {
    const scenario = t.template_kind === "sample_comparison" ? "special_chars_and_missing_diff" : "with_tolerances_and_video";
    for (const locale of ["zh-CN", "en-US"]) {
      const url = `/staff/admin/report-templates/versions/${t.active_version_id}/preview`;
      const { body: pdf } = await tplAdmin.client.fetch(url, { locale, artifact_kind:"pdf", scenario }, "POST", 200);
      const { body: html } = await tplAdmin.client.fetch(url, { locale, artifact_kind:"online_document", scenario }, "POST", 200);
      const bytes = Buffer.from(pdf.pdf_base64, "base64");
      assert.equal(pdf.source_document_hash, html.source_document_hash);
      assert.equal(sha256(bytes), pdf.output_sha256);
      assert.ok(bytes.length < 1_000_000, "Small template preview must not contain two whole CJK fonts");
      // Real rasterization (not text extraction): even if ToUnicode survives, each
      // glyph must paint ink. Check every non-whitespace character on every page.
      await inspectPdf(bytes, `
import sys, pypdfium2 as pdfium
doc = pdfium.PdfDocument(sys.stdin.buffer.read())
assert len(doc) == int(sys.argv[1])
for i,page in enumerate(doc):
    chars=page.get_textpage()
    bmp=page.render(scale=2,grayscale=True)
    pixels=bytes(bmp.buffer)
    visible=0
    for j in range(chars.count_chars()):
        c=chars.get_text_range(j,1)
        if not c or not c.isalnum(): continue
        x0,y0,x1,y1=chars.get_charbox(j)
        left,right=max(0,int(x0*2)),min(bmp.width,int(x1*2)+1)
        top,bottom=max(0,bmp.height-int(y1*2)-1),min(bmp.height,bmp.height-int(y0*2)+1)
        ink=any(min(pixels[y*bmp.stride+left:y*bmp.stride+right],default=255)<200 for y in range(top,bottom))
        assert ink, ("blank glyph",i,j,c,(x0,y0,x1,y1))
        visible+=1
    assert visible>5
`, String(pdf.page_count));
      if (process.env.QCW_CAPTURE_REPORT_FIXTURES === "1") {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        mkdirSync(".next/qc-report-review", {recursive:true});
        const stem = `.next/qc-report-review/${t.template_kind}-${locale}`;
        writeFileSync(stem+".pdf", bytes);
        writeFileSync(stem+".html", html.html);
      }
    }
  }
});

test("T54-8: RP-04 item assignments, findings, long notes and embedded section destinations share the frozen source", async () => {
  const { getDefaultReportTemplateSpecs } = await import("../packages/core/report-templates");
  const { buildCanonicalRenderDocument, renderReportHtml, renderReportPdf } = await import("../packages/core/report-renderer");
  const template = {
    ...getDefaultReportTemplateSpecs().find(s => s.template_kind === "product_inspection")!,
    version_id: randomUUID(), version_no: 1, semantic_version: "rp04-test", config_hash: sha256("rp04-test"),
  };
  const tasks = Array.from({length:100}, (_, i) => ({
    id: "task-" + i, item_code: "UNIT-" + String(i+1).padStart(3, "0"),
    compiled_modules: i === 0 ? ["measurements","visual"] : ["measurements"],
    declared_variant: { sku_code: i % 2 ? "NAVY-XL" : "GREY-S", size: i % 2 ? "XL" : "S" },
  }));
  for (const locale of ["zh-CN", "en-US"] as const) {
    const zh = locale === "zh-CN";
    const note = "START49 Ø ±0.5 cm, 3 × 4, 20°. " + (zh
      ? "这件样品的原始照片与读数均已核对。".repeat(20)
      : "Keep the photograph and measurement together for this garment. ".repeat(15)) + " END49";
    const inspection_results = tasks.map((t,i) => ({
      id:"r"+i, task_id:t.id, item_key: i === 1 ? "shoulder_width" : "chest_width",
      component:"measurement", status:"RECORDED", unit:"cm", typed_value:i === 1 ? 45 : i < 40 ? 56 : 54,
      tolerance: i === 1 ? null : { customer_supplied:true, target:54, plus:1, minus:1,
        deviation:i < 40 ? 2 : 0, within_customer_tolerance:i >= 40 },
      reason:i === 48 ? note : null,
    }));
    const facts = {
      report_kind:"product_inspection", business_report_code:"RP-04-TEST",
      scope:{ order_public_no:"BATCH-TEST" },
      sampling_disclosure:{ selected_for_inspection_qty:100, arrived_physical_qty:105, declared_qty:105,
        uninspected_custody_only_qty:5, inspected_item_codes:tasks.map(t => t.item_code) },
      tasks, inspection_results,
      defects:[{ defect_no:"D01", inspection_task_id:tasks[0].id, quantity:2, title_en:"Seam width", title_zh:"缝宽" }],
    };
    const render = (input: typeof facts | Record<string, unknown>) => buildCanonicalRenderDocument({
      template, locale, facts:input, factVersionId:null, factVersion:1, factHash:sha256(JSON.stringify(input)),
    });
    const { document, source_document_hash } = render(facts);
    const html = renderReportHtml(document, source_document_hash).html;
    assert(html.includes(source_document_hash));
    assert.equal(document.measurements.length, 100);
    assert.equal(document.tolerance_stats.evaluated_count, 99);
    const summary = html.split('<section data-section="summary">')[1].split("</section>")[0];
    const results = html.split('<section data-section="item_measurements">')[1].split("</section>")[0];
    const visual = html.split('<section data-section="visual_workmanship">')[1].split("</section>")[0];
    assert.equal(summary.match(/<td>UNIT-\d{3}<\/td>/g)?.length, 100);
    assert.equal(results.match(/<td>UNIT-\d{3}<\/td>/g)?.length, 100);
    assert(results.includes('<tr class="measurement-note"><td colspan="6"><strong>UNIT-049'));
    assert(results.includes(note));
    assert(!visual.includes("UNIT-"));
    assert(visual.includes(zh ? "本节无逐件外观检查记录" : "No item-level visual check results"));
    const withCheck = render({ ...facts, inspection_results:[...inspection_results,
      { id:"check", task_id:tasks[0].id, component:"visual", item_key:"appearance", status:"RECORDED", typed_value:"OBSERVED" }] });
    const one = renderReportHtml(withCheck.document, withCheck.source_document_hash).html
      .split('<section data-section="visual_workmanship">')[1].split("</section>")[0];
    assert(one.includes("UNIT-001") && one.includes("OBSERVED") && !one.includes("UNIT-002"));

    const photos = render({ ...facts,
      evidence_index: [0,1,2].map(i => ({ evidence_id:"photo-" + i, media_kind:"photo",
        evidence_purpose:"inspection_measurement", task_id:tasks[i].id,
        capture_key:i === 1 ? "shoulder_width" : "task-capture", original_sha256:sha256("photo" + i) })),
      inspection_results: [...inspection_results,
        { ...inspection_results[2], id:"r-extra", item_key:"body_length", typed_value:67, tolerance:null }],
    });
    const captions = renderReportHtml(photos.document, photos.source_document_hash).html
      .split("<figcaption><strong>").slice(1).map(s => s.split("</strong>")[0]);
    const unlinked = zh ? "照片未绑定测点" : "Point not linked";
    assert(captions[0].includes(unlinked) && captions[0].includes(zh ? "同件记录：胸宽: 56 cm" : "Item record: Chest width: 56 cm"));
    assert(!captions[1].includes(unlinked) && captions[1].includes(zh ? "肩宽: 45 cm" : "Shoulder width: 45 cm"));
    assert(captions[2].includes(unlinked) && !captions[2].includes(" cm"));
    const { bytes } = await renderReportPdf(document, source_document_hash);
    const texts: string[] = JSON.parse(await inspectPdf(bytes, `
import sys, io, json
from pypdf import PdfReader
r = PdfReader(io.BytesIO(sys.stdin.buffer.read()))
assert len(r.outline) == int(sys.argv[1])
links = []
for page in r.pages:
    for ref in page.get("/Annots", []):
        link = ref.get_object()
        if "/Dest" in link:
            links.append(link["/Dest"])
    for ref in page["/Resources"]["/Font"].values():
        font = ref.get_object()
        assert font["/ToUnicode"].get_data()
        desc = font["/DescendantFonts"][0].get_object()["/FontDescriptor"]
        assert 0 < len(desc["/FontFile2"].get_data()) < 500000
assert len(links) == len(r.outline)
for link, bookmark in zip(links, r.outline):
    assert link[1] == "/XYZ" and link[3] == bookmark.top
    assert link[0] == r.pages[r.get_destination_page_number(bookmark)].indirect_reference
print(json.dumps([p.extract_text() for p in r.pages]))
`, String(document.sections.length)));
    const first = texts[0];
    for (const label of zh
      ? ["超差测量点：39","适用客户公差：99","D01 · UNIT-001 · 缝宽","涉及实物：1","本次实检：100","在库未检：5"]
      : ["Points outside tolerance: 39","customer tolerances: 99","D01 · UNIT-001 · Seam width","Affected samples: 1","Inspected: 100","Uninspected Custody: 5"]) {
      assert(first.includes(label) && summary.includes(label), label);
    }
    const assignmentPages = texts.filter(page => /UNIT-\d{3} (NAVY-XL|GREY-S)/.test(page));
    assert(assignmentPages.length >= 3);
    for (const page of assignmentPages) assert(page.includes(zh ? "加项分配" : "Assigned add-ons"));
    const text = texts.join("\n");
    assert(text.includes("START49 Ø ±0.5 cm, 3 × 4, 20°.") && text.includes("END49"));
    if (!zh) assert.equal(text.match(/\bphotograph\b/g)?.length, 15);
    assert(!text.includes("UNIT-002 · Visual"));
    assert.equal(source_document_hash, render(facts).source_document_hash);
  }
});
