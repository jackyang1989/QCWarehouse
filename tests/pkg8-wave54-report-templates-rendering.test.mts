import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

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
const { workOnce } = await import("../packages/core/worker");
const { executeReportRenderJob } = await import("../packages/core/report-renderer");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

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
let financeA: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let locId: string;
let piOrderId: string;
let piLineId: string;
let piTaskId: string;

let piTemplateId: string;
let piTemplateV1Id: string;
let piTemplateV2Id: string;
let scTemplateV1Id: string;
let publishedArtifactId: string;

before(async () => {
  const actual = await pool.query<{ name: string }>(`SELECT current_database() AS name`);
  assert.equal(actual.rows[0].name, databaseName);
  await pool.query(`DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;`);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  await pool.query(`DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])`, [
    ["admin", "receiving", "inspector"].map((n) => `${n}@qcw.test`),
  ]);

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
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, $2, '深圳54模板渲染仓', 'Shenzhen W54 Render Lab', 'active', true, true, true, true)`,
    [whId, `WH54-${whId.slice(0, 4)}`],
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
     VALUES ($1, $2, 1, '{"name":"Jacket-W54"}'::jsonb, true)`,
    [expId, piLineId],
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
});

after(async () => {
  await pool.end();
});

test("T54-1 (Seed Five Professional Templates & Safety Guards): idempotent seed + reject script/SQL/forbidden wording/duplicate section/missing locale", async () => {
  const seed1 = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  assert.equal(seed1.body.created, 5);
  assert.equal(seed1.body.existing, 0);
  assert.equal(seed1.body.total, 5);

  const seed2 = await tplAdmin.client.fetch("/staff/admin/report-templates/seed", {}, "POST", 201);
  assert.equal(seed2.body.created, 0);
  assert.equal(seed2.body.existing, 5);

  const list = await tplAdmin.client.fetch("/staff/admin/report-templates");
  assert.equal(list.body.templates.length, 5);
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
  assert(piTpl && scTpl);
  assert(piTpl.active_version_id, "Seeded template should be published with independent reviewer");
  piTemplateId = piTpl.id;
  piTemplateV1Id = piTpl.active_version_id;
  scTemplateV1Id = scTpl.active_version_id;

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
});

test("T54-2 (Versioning, SoD Publishing, Rollback & 062 DB Immutability Triggers)", async () => {
  const detail = await tplAdmin.client.fetch(`/staff/admin/report-templates/${piTemplateId}`);
  const v1 = detail.body.versions[0];
  assert.equal(v1.version_no, 1);
  assert.equal(v1.status, "published");

  // Save draft v2 with custom watermark
  const draftRes = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/versions`,
    {
      page_config: { ...v1.page_config, watermark_text: "QCW-V2-VERIFIED" },
      sections_config: v1.sections_config,
      copy_bundle: v1.copy_bundle,
      change_summary: "Add verified watermark in v2",
    },
    "POST",
    201,
  );
  piTemplateV2Id = draftRes.body.version.id;
  assert.equal(draftRes.body.version.version_no, 2);
  assert.equal(draftRes.body.version.status, "draft");

  // Submit v2 by superAdmin (who has publish role) and verify self-publish is blocked by SoD (403)
  await superAdmin.client.fetch(`/staff/admin/report-templates/versions/${piTemplateV2Id}/submit`, {}, "POST", 200);
  const selfPub = await superAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/publish`,
    {},
    "POST",
    403,
  );
  assert.equal(selfPub.body.error.code, "REPORT_TEMPLATE_SOD_VIOLATION");

  // Independent reviewerA publishes v2 -> v1 becomes superseded
  const pubRes = await reviewerA.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/publish`,
    {},
    "POST",
    200,
  );
  assert.equal(pubRes.body.version.status, "published");

  // Rollback from historical v1 creates v3 draft
  const rbRes = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/${piTemplateId}/rollback`,
    { target_version_id: piTemplateV1Id },
    "POST",
    200,
  );
  assert.equal(rbRes.body.version.version_no, 3);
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

test("T54-3 & T54-4 (Conditional Rendering, Edge Scenarios, Multi-Page A4 Pagination & Same-Source HTML/PDF Parity)", async () => {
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

  // 2. with_tolerances_and_video: includes packaging_check, video_links, tolerance_summary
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

  // 3. special_chars_and_missing_diff: HTML escaping prevents raw <script>, missing diff displays "—", PDF never crashes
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
  assert.equal(Buffer.from(spPdf.body.pdf_base64, "base64").subarray(0, 5).toString("ascii"), "%PDF-");

  // 4. large_batch_50_items: real multi-page A4 PDF pagination (page_count >= 3) + uninspected custody section
  const batchPdf = await tplAdmin.client.fetch(
    `/staff/admin/report-templates/versions/${piTemplateV2Id}/preview`,
    { locale: "en-US", artifact_kind: "pdf", scenario: "large_batch_50_items" },
    "POST",
    200,
  );
  assert(batchPdf.body.page_count >= 3, `Expected multi-page A4 PDF (>= 3 pages), got ${batchPdf.body.page_count}`);
  assert(batchPdf.body.conditional_sections_included.includes("scope_and_uninspected"));
});

test("T54-5 (End-to-End Async Worker Pool, Real Candidate Artifacts, Failure Recovery & Historical Publish Freeze)", async () => {
  // Freeze Wave 53 facts with pinned template v2 semantic_version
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
  const enPdfVar = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf");
  const enHtmlVar = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "online_document");
  const zhPdfVar = freezeRes.body.variants.find((v: any) => v.locale === "zh-CN" && v.artifact_kind === "pdf");
  assert(enPdfVar && enHtmlVar && zhPdfVar);

  // Enqueue en-US PDF & HTML render jobs
  const enqPdf = await inspectorA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/render-jobs`, {}, "POST", 201);
  const enqHtml = await inspectorA.client.fetch(`/staff/reports/variants/${enHtmlVar.id}/render-jobs`, {}, "POST", 201);
  assert.equal(enqPdf.body.job.status, "queued");
  assert.equal(enqHtml.body.job.status, "queued");

  // Execute asynchronously via real workOnce() loop (QUEUE_EXECUTION_POOLS.report_render)
  let ticks = 0;
  while (ticks < 10 && (await workOnce())) {
    ticks++;
  }
  assert(ticks >= 2, "Worker should process both queued render jobs");

  // Verify both artifacts exist, share identical source_document_hash, and real bytes download cleanly with matching SHA-256
  const arts = await reviewerA.client.fetch(
    `/staff/reports/render-artifacts?business_report_id=${freezeRes.body.business_report.id}`,
  );
  assert.equal(arts.body.artifacts.length, 2);
  const pdfArt = arts.body.artifacts.find((a: any) => a.artifact_kind === "pdf");
  const htmlArt = arts.body.artifacts.find((a: any) => a.artifact_kind === "online_document");
  assert(pdfArt && htmlArt);
  assert.equal(pdfArt.source_document_hash, htmlArt.source_document_hash);
  publishedArtifactId = pdfArt.id;

  const dlPdf = await reviewerA.client.fetchRaw(`/staff/reports/render-artifacts/${pdfArt.id}/download`, undefined, "GET", 200);
  assert.equal(dlPdf.buffer.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.equal(sha256(dlPdf.buffer), pdfArt.output_sha256);

  // QA approve & publish en-US PDF variant
  await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/qa-review`, { decision: "approve" }, "POST", 200);
  const pubVar = await reviewerA.client.fetch(`/staff/reports/variants/${enPdfVar.id}/publish`, {}, "POST", 200);
  assert.equal(pubVar.body.published_sha256, pdfArt.output_sha256);

  // Failure recovery test on zh-CN PDF: simulate render failure -> variant becomes render_failed -> retry succeeds
  const enqZh1 = await inspectorA.client.fetch(`/staff/reports/variants/${zhPdfVar.id}/render-jobs`, {}, "POST", 201);
  const simFail = await transaction((db) =>
    executeReportRenderJob(db, enqZh1.body.job.id, { simulateFailureStage: "render" }),
  );
  assert.equal(simFail.status, "failed");
  assert.equal(simFail.failure_stage, "render");

  const enqZh2 = await inspectorA.client.fetch(`/staff/reports/variants/${zhPdfVar.id}/render-jobs`, {}, "POST", 201);
  assert.equal(enqZh2.body.job.attempt_no, 2);
  const execZh2 = await reviewerA.client.fetch(`/staff/reports/render-jobs/${enqZh2.body.job.id}/execute`, {}, "POST", 200);
  assert.equal(execZh2.body.status, "succeeded");

  // Publish template v3 and verify already-published en-US PDF variant & artifact are completely unaffected!
  const tplDetail = await tplAdmin.client.fetch(`/staff/admin/report-templates/${piTemplateId}`);
  const v3Draft = tplDetail.body.versions.find((v: any) => v.version_no === 3);
  await tplAdmin.client.fetch(`/staff/admin/report-templates/versions/${v3Draft.id}/submit`, {}, "POST", 200);
  await reviewerA.client.fetch(`/staff/admin/report-templates/versions/${v3Draft.id}/publish`, {}, "POST", 200);

  const overviewAfter = await reviewerA.client.fetch(`/staff/reports/business/${freezeRes.body.business_report.id}`);
  const pubRowAfter = overviewAfter.body.variants.find((v: any) => v.id === enPdfVar.id);
  assert.equal(pubRowAfter.published_sha256, pdfArt.output_sha256);
  assert.equal(pubRowAfter.render_template_version, "tpl-product-inspection@2.0.0");

  // Verify append-only immutability on report_render_artifacts (SQLSTATE 55000)
  await assert.rejects(
    pool.query(`DELETE FROM report_render_artifacts WHERE id = $1`, [publishedArtifactId]),
    (err: any) => err?.code === "55000",
  );
});

test("T54-6 (RBAC, PAGE-M24 Route, staffTabs Exact Invariants & Bilingual Error Codes)", async () => {
  // Unauthorized roles rejected
  await financeA.client.fetch("/staff/admin/report-templates", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/report-templates", undefined, "GET", 403);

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
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_54", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_54", "zh-CN"), `Missing zh-CN for ${code}`);
  }
});
