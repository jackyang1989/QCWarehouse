import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
const { syncCompletedFindingTranslationJob } = await import("../packages/core/inspection-workbench");
const { evaluateCompleteness } = await import("../packages/core/inspection");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");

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
    assert.equal(res.status, expected, `${method} ${reqPath} expected ${expected} got ${res.status}: ${text}`);
    return { status: res.status, body: data };
  }

  async loginEmail(email: string) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", {
      challenge_id: start.body.challenge_id,
      code: start.body.demo_code,
    });
    const cookie = this.jar.get("session");
    if (cookie) {
      await pool.query(`UPDATE sessions SET mfa_at = now() WHERE token_hash = $1`, [sha256(cookie)]);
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

async function createStaff(
  roles: string[],
  prefix: string,
  allowedWarehouses: string[] | null,
): Promise<{ client: Client; userId: string }> {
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
      [userId, `EMP-${userId.slice(0, 6)}`, email, allowedWarehouses],
    );
  }
  const client = new Client();
  await client.loginEmail(email);
  return { client, userId };
}

async function createCustomer(prefix: string, recCode: string) {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'en', 'active')`, [
    userId,
    `${prefix} Cust`,
  ]);
  await createEmailLogin(userId, email);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [
    orgId,
    `${prefix} Org`,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (user_id, org_id, receiving_code) VALUES ($1, $2, $3)`,
    [userId, org_IdIf(orgId), recCode],
  );
  const client = new Client();
  await client.loginEmail(email);
  return { userId, orgId, email, client };
}

function org_IdIf(v: string): string {
  return v;
}

let adminClient: Client;
let adminUserId: string;
let reviewerClient: Client;
let reviewerUserId: string;
let inspectorAClient: Client;
let inspectorAId: string;
let inspectorA2Client: Client;
let inspectorBClient: Client;
let whAdminBClient: Client;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
let locAId: string;
let locBId: string;
let offerId: string;
let categoryId: string;
let templateVersionId: string;
let measTemplateId: string;
let measTemplateVersionId: string;
let aiPromptVersionId: string;

async function createWorkbenchOrderFixture(opts?: {
  evaluationMode?: "spec_with_tolerance" | "record_actual_only";
  warehouseScope?: "A" | "B";
}) {
  const evalMode = opts?.evaluationMode ?? "spec_with_tolerance";
  const wh = opts?.warehouseScope === "B" ? { whId: whBId, locId: locBId } : { whId: whAId, locId: locAId };
  const orderId = randomUUID();
  const publicNo = `QW45${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
  const lineId = randomUUID();
  const expMId = randomUUID();
  const expSId = randomUUID();
  const specVersionId = randomUUID();
  const slaDueAt = new Date(Date.now() + 72 * 3600_000).toISOString();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, sla_due_at, customer_notes, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'queued', 1, 5800, 'USD', now(), $5, 'Check flat width against size M spec.', '{"label":"W45","lines":[]}'::jsonb)`,
    [orderId, custA.orgId, custA.userId, publicNo, slaDueAt],
  );

  await pool.query(
    `INSERT INTO order_sla_commitments (
       order_id, batch_key, warehouse_id, estimated_workload_minutes, effective_capacity_minutes_per_day,
       safety_buffer_minutes, created_by, updated_by
     ) VALUES ($1, 'ORDER', $2, 30, 480, 15, $3, $3)`,
    [orderId, wh.whId, adminUserId],
  );

  const specRows = [
    {
      row_id: "row-m-width",
      size_label: "M",
      point_code: "width",
      point_label: "Flat Width",
      circumference_mode: "linear",
      stretch_state: "natural_relaxed",
      unit: "cm",
      target_value: evalMode === "spec_with_tolerance" ? 52.0 : null,
      tolerance_plus: evalMode === "spec_with_tolerance" ? 1.0 : null,
      tolerance_minus: evalMode === "spec_with_tolerance" ? 1.0 : null,
    },
    {
      row_id: "row-s-width",
      size_label: "S",
      point_code: "width",
      point_label: "Flat Width",
      circumference_mode: "linear",
      stretch_state: "natural_relaxed",
      unit: "cm",
      target_value: evalMode === "spec_with_tolerance" ? 48.0 : null,
      tolerance_plus: evalMode === "spec_with_tolerance" ? 1.0 : null,
      tolerance_minus: evalMode === "spec_with_tolerance" ? 1.0 : null,
    },
  ];
  await pool.query(
    `INSERT INTO measurement_spec_versions (
       id, org_id, order_id, spec_code, version_no, title, status, source_kind,
       evaluation_mode, unit, measurement_basis, stretch_state, tolerance_source, rows,
       confirmed_by, confirmed_at, created_by
     ) VALUES (
       $1, $2, $3, $4, 1, 'Wave 45 Jacket Spec', 'confirmed', 'manual',
       $5, 'cm', 'garment_flat', 'natural_relaxed', $6, $7::jsonb,
       $8, now(), $8
     )`,
    [
      specVersionId,
      custA.orgId,
      orderId,
      `SPEC-W45-${specVersionId.slice(0, 6)}`,
      evalMode,
      evalMode === "spec_with_tolerance" ? "customer_provided" : "none",
      JSON.stringify(specRows),
      custA.userId,
    ],
  );

  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, $7::jsonb, $8::jsonb)`,
    [
      lineId,
      custA.orgId,
      orderId,
      offerId,
      categoryId,
      templateVersionId,
      JSON.stringify({ product_type_code: "w45_jacket", sku: "SKU-W45-JKT" }),
      JSON.stringify({ product_type_code: "w45_jacket", sku_code: "SKU-W45-JKT", measurement_spec_version_id: specVersionId }),
    ],
  );

  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"sku_code":"SKU-W45-JKT","size_label":"M","name":"Jacket Size M"}'::jsonb, true),
            ($3, $2, 2, '{"sku_code":"SKU-W45-JKT","size_label":"S","name":"Jacket Size S"}'::jsonb, true)`,
    [expMId, lineId, expSId],
  );

  const pkgId = randomUUID();
  const intakeBatchId = randomUUID();
  const itemMId = randomUUID();
  const itemSId = randomUUID();
  const linkMId = randomUUID();
  const linkSId = randomUUID();
  const itemMCode = `S45M-${itemMId.slice(0, 5).toUpperCase()}`;
  const itemSCode = `S45S-${itemSId.slice(0, 5).toUpperCase()}`;

  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P45-${pkgId.slice(0, 7).toUpperCase()}`, custA.orgId, wh.whId, wh.locId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, location_id, intake_batch_id,
       identity_state, condition_state, custody_state, received_at, item_kind,
       actual_attributes, label_readback_required, label_readback_verified_at
     ) VALUES
       ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"sku_code":"SKU-W45-JKT","size_label":"M"}'::jsonb, true, now()),
       ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"sku_code":"SKU-W45-JKT","size_label":"S"}'::jsonb, true, now())`,
    [itemMId, itemMCode, custA.orgId, pkgId, wh.locId, itemSId, itemSCode, intakeBatchId],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [linkMId, custA.orgId, lineId, expMId, itemMId, linkSId, expSId, itemSId],
  );

  const taskMId = randomUUID();
  const taskSId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (
       id, order_line_id, assignment_id, template_version_id, measurement_template_version_id,
       applied_measurement_spec_version_id, state, revision, compiled_modules
     ) VALUES
       ($1, $2, $3, $4, $5, $6, 'READY', 1, ARRAY['base_inspection']::text[]),
       ($7, $2, $8, $4, $5, $6, 'READY', 1, ARRAY['base_inspection']::text[])`,
    [taskMId, lineId, linkMId, templateVersionId, measTemplateVersionId, specVersionId, taskSId, linkSId],
  );

  const readyMediaId = randomUUID();
  const readyMediaId2 = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, task_id, kind, component, point_code, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES
       ($1, $2, $3, $4, $5, 'shot', 'main', 'width', $6, 'image/jpeg', 1024, $7, 'ready', $8),
       ($9, $2, $3, $4, $5, 'shot', 'main', NULL, $10, 'image/jpeg', 1024, $11, 'ready', $8)`,
    [
      readyMediaId,
      custA.orgId,
      orderId,
      itemMId,
      taskMId,
      `w45/${readyMediaId}.jpg`,
      sha256(readyMediaId),
      inspectorAId,
      readyMediaId2,
      `w45/${readyMediaId2}.jpg`,
      sha256(readyMediaId2),
    ],
  );

  return { orderId, publicNo, lineId, specVersionId, pkgId, taskMId, taskSId, itemMId, itemMCode, itemSCode, readyMediaId, readyMediaId2 };
}

before(async () => {
  const actual = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(actual.rows[0].name, databaseName);
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }
  await pool.query("DELETE FROM verification_challenges WHERE target_email::text = ANY($1::text[])", [
    ["admin@qcw.test", "inspector@qcw.test", "reviewer@qcw.test", "receiving@qcw.test", "finance@qcw.test"],
  ]);

  adminClient = new Client();
  await adminClient.loginEmail("admin@qcw.test");
  adminUserId = (
    await pool.query<{ user_id: string }>(`SELECT user_id FROM user_emails WHERE normalized_email = 'admin@qcw.test' LIMIT 1`)
  ).rows[0]!.user_id;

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
  offerId = tplRow.offer_id;
  categoryId = tplRow.category_id;
  templateVersionId = tplRow.template_version_id;

  whAId = randomUUID();
  whBId = randomUUID();
  locAId = randomUUID();
  locBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $3, '波次45A仓', 'Wave 45 A', 'active', true, true, true, true, $5),
            ($2, $4, '波次45B仓', 'Wave 45 B', 'active', true, true, true, true, $5)`,
    [whAId, whBId, `WH45A-${whAId.slice(0, 4)}`, `WH45B-${whBId.slice(0, 4)}`, adminUserId],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $3, 'post_inspection', 500, true, $5),
            ($2, $4, 'post_inspection', 500, true, $6)`,
    [locAId, locBId, `W45A-${locAId.slice(0, 4)}`, `W45B-${locBId.slice(0, 4)}`, whAId, whBId],
  );

  const inspA = await createStaff(["inspector"], "w45-insp-a", [whAId]);
  inspectorAClient = inspA.client;
  inspectorAId = inspA.userId;
  inspectorA2Client = (await createStaff(["inspector"], "w45-insp-a2", [whAId])).client;
  inspectorBClient = (await createStaff(["inspector"], "w45-insp-b", [whBId])).client;
  whAdminBClient = (await createStaff(["warehouse_admin"], "w45-wha-b", [whBId])).client;
  const rev = await createStaff(["reviewer", "warehouse_admin"], "w45-rev", null);
  reviewerClient = rev.client;
  reviewerUserId = rev.userId;

  custA = await createCustomer("w45-cust-a", "QCW45AA");
  custB = await createCustomer("w45-cust-b", "QCW45BB");

  // Seed camera presets + published SVG measurement template
  await pool.query(
    `INSERT INTO measurement_camera_presets (code, name_zh, name_en, view_key, framing_notes_zh, framing_notes_en, requires_scale_ruler, recommended_resolution, sort_order, active)
     VALUES
       ('overhead_flat_front', '正面垂直平铺俯拍', 'Overhead Flat Front', 'front', '垂直俯拍全衣并保留标尺', 'Capture overhead flat view with ruler', true, '1920x1080', 10, true),
       ('macro_ruler_pom', '量尺起止点微距', 'Macro Ruler POM', 'front', '特写对齐标尺零点与终点', 'Macro framing of ruler endpoints', true, '1920x1080', 20, true),
       ('disabled_legacy_cam', '停用旧机位', 'Disabled Preset', 'front', '', '', true, '1920x1080', 99, false)
     ON CONFLICT (code) DO UPDATE SET active = EXCLUDED.active`,
  );

  const viewsJson = [
    {
      view_key: "front",
      label_zh: "正面平铺图",
      label_en: "Front Flat",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 440"><rect x="60" y="40" width="280" height="360" rx="18" fill="#ffffff" stroke="#334155" stroke-width="2" /></svg>',
      viewBox: "0 0 400 440",
      width: 400,
      height: 440,
      sort_order: 10,
    },
  ];
  const pointsJson = [
    {
      point_id: "width",
      view_key: "front",
      name_zh: "平铺宽度",
      name_en: "Flat Width",
      method_zh: "腋下自然平铺横向测量",
      method_en: "Measure horizontally laid flat",
      start_x: 80,
      start_y: 160,
      end_x: 320,
      end_y: 160,
      label_x: 200,
      label_y: 145,
      guide_line_style: "dashed",
      color: "#2563eb",
      unit: "cm",
      value_type: "numeric",
      precision_decimals: 1,
      default_tolerance_plus: 1.0,
      default_tolerance_minus: 1.0,
      is_required: true,
      requires_target: false,
      requires_tolerance: true,
      requires_photo: true,
      allow_na: true,
      retest_threshold: 0.5,
      report_visible: true,
      camera_preset_code: "macro_ruler_pom",
      check_item_code: "width",
      sort_order: 10,
    },
  ];
  measTemplateId = randomUUID();
  measTemplateVersionId = randomUUID();
  await pool.query(
    `INSERT INTO measurement_templates (
       id, code, name_zh, name_en, description_zh, description_en,
       applicable_product_type_codes, applicable_group_codes, default_unit,
       views, points, camera_preset_codes, status, created_by, approved_by, published_at
     ) VALUES ($1, 'w45_jacket_diagram', '夹克平铺交互图', 'Jacket Diagram', '', '', ARRAY['w45_jacket']::text[], ARRAY['tops']::text[], 'cm', $2::jsonb, $3::jsonb, ARRAY['overhead_flat_front','macro_ruler_pom']::text[], 'published', $4, $5, now())`,
    [measTemplateId, JSON.stringify(viewsJson), JSON.stringify(pointsJson), adminUserId, reviewerUserId],
  );
  await pool.query(
    `INSERT INTO measurement_template_versions (
       id, template_id, template_code, version, state, effective_snapshot, content_hash, author_id, reviewer_id
     ) VALUES ($1, $2, 'w45_jacket_diagram', 1, 'PUBLISHED', $3::jsonb, $4, $5, $6)`,
    [
      measTemplateVersionId,
      measTemplateId,
      JSON.stringify({
        code: "w45_jacket_diagram",
        views: viewsJson,
        points: pointsJson,
        camera_preset_codes: ["overhead_flat_front", "macro_ruler_pom"],
      }),
      sha256(`w45-meas-${measTemplateVersionId}`),
      adminUserId,
      reviewerUserId,
    ],
  );
  await pool.query(`UPDATE measurement_templates SET latest_published_version_id = $2 WHERE id = $1`, [
    measTemplateId,
    measTemplateVersionId,
  ]);

  // Seed published prompt + provider/route for INSPECTION_FINDING_TRANSLATE so I18N10 AI job enqueue succeeds
  await adminClient.fetch("/staff/admin/ai/prompts/seed", {}, "POST", 201).catch(() => null);
  const existingRoute = (
    await pool.query<{ id: string }>(
      `SELECT id FROM ai_purpose_routes WHERE purpose_code = 'INSPECTION_FINDING_TRANSLATE' AND status = 'published' LIMIT 1`,
    )
  ).rows[0];
  if (!existingRoute) {
    const activePrompt = (
      await pool.query<{ id: string }>(
        `SELECT id FROM ai_prompt_versions WHERE purpose_code = 'INSPECTION_FINDING_TRANSLATE' AND status = 'published' LIMIT 1`,
      )
    ).rows[0];
    if (activePrompt) {
      aiPromptVersionId = activePrompt.id;
    } else {
      const draftPrompt = (
        await pool.query<{ id: string }>(
          `SELECT id FROM ai_prompt_versions WHERE purpose_code = 'INSPECTION_FINDING_TRANSLATE' ORDER BY version DESC LIMIT 1`,
        )
      ).rows[0];
      if (draftPrompt) {
        aiPromptVersionId = draftPrompt.id;
        await pool.query(
          `UPDATE ai_prompt_versions SET status = 'published', approved_by = $2, published_at = now() WHERE id = $1`,
          [aiPromptVersionId, reviewerUserId],
        );
      } else {
        aiPromptVersionId = randomUUID();
        const guidance = "Translate objective garment QC inspection findings verbatim from Chinese into objective English without exaggeration.";
        await pool.query(
          `INSERT INTO ai_prompt_versions (
             id, purpose_code, version, title, semantic_guidance, status, content_hash, created_by, approved_by, published_at
           ) VALUES (
             $1, 'INSPECTION_FINDING_TRANSLATE',
             COALESCE((SELECT max(version) FROM ai_prompt_versions WHERE purpose_code = 'INSPECTION_FINDING_TRANSLATE'), 0) + 1,
             'W45 Finding Translate Prompt', $2, 'published', $3, $4, $5, now()
           )`,
          [aiPromptVersionId, guidance, sha256(guidance), adminUserId, reviewerUserId],
        );
      }
    }
    const instId = randomUUID();
    const modelId = randomUUID();
    await pool.query(
      `INSERT INTO ai_provider_instances (id, instance_key, display_name, adapter_type, api_protocol, environment, base_url, data_region_policy, created_by)
       VALUES ($1, $2, 'Wave45 Finding AI', 'openai_compatible', 'openai_responses', 'test', 'https://ai-w45.example.test/v1', 'us_only', $3)`,
      [instId, `w45-find-${instId.slice(0, 8)}`, adminUserId],
    );
    await pool.query(
      `INSERT INTO ai_models (id, instance_id, requested_model_id, created_by) VALUES ($1, $2, 'gpt-4o-mini-w45', $3)`,
      [modelId, instId, adminUserId],
    );
    await pool.query(
      `INSERT INTO ai_purpose_routes (
         id, purpose_code, version, auto_enabled, primary_instance_id, primary_model_id,
         prompt_version_id, status, created_by, approved_by, published_at
       ) VALUES (
         $1, 'INSPECTION_FINDING_TRANSLATE',
         COALESCE((SELECT max(version) FROM ai_purpose_routes WHERE purpose_code = 'INSPECTION_FINDING_TRANSLATE'), 0) + 1,
         true, $2, $3, $4, 'published', $5, $6, now()
       )`,
      [randomUUID(), instId, modelId, aiPromptVersionId, adminUserId, reviewerUserId],
    );
  }
});

after(async () => {
  await pool.end();
});

test("T45-1: Three-column task payload, size-filtered resolved_spec, PAGE-H09/H17 routing & camera presets", async () => {
  const fix = await createWorkbenchOrderFixture({ evaluationMode: "spec_with_tolerance" });
  const detail = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`);
  assert.equal(detail.body.tolerance_mode, "spec_with_tolerance");
  assert.equal(detail.body.resolved_spec.item_size_label, "M");
  assert.equal(detail.body.resolved_spec.rows.length, 1);
  assert.equal(detail.body.resolved_spec.rows[0].target_value, 52);
  assert.equal(detail.body.measurement_diagram_state.evaluation_mode, "spec_with_tolerance");
  assert.equal(detail.body.measurement_diagram_state.points_state.length, 1);
  assert.equal(detail.body.measurement_diagram_state.points_state[0].tolerance_status, "pending");
  assert.equal(detail.body.measurement_diagram_state.points_state[0].target_value, 52);
  assert.equal(detail.body.sibling_tasks.length, 2);

  // Verify record_actual_only task resolves without synthetic target/pass-fail bounds
  const recOnly = await createWorkbenchOrderFixture({ evaluationMode: "record_actual_only" });
  const recDetail = await inspectorAClient.fetch(`/staff/inspection-tasks/${recOnly.taskMId}`);
  assert.equal(recDetail.body.tolerance_mode, "record_actual_only");
  assert.equal(recDetail.body.measurement_diagram_state.points_state[0].target_value, null);

  // PAGE-H09 /staff/orders/:id/inspection returns task index + recommended task + active task
  const orderIdx = await inspectorAClient.fetch(`/staff/orders/${fix.publicNo}/inspection`);
  assert.equal(orderIdx.body.order.id, fix.orderId);
  assert.equal(orderIdx.body.tasks.length, 2);
  assert.equal(orderIdx.body.recommended_task_id, fix.taskMId);

  // Route contracts for PAGE-H09 & PAGE-H17
  const h09ByNo = resolvePortalRoute(`/wh/orders/${fix.publicNo}/inspect`);
  assert.equal(h09ByNo?.view, "order-inspect");
  assert(h09ByNo && canOpenStaffPage(`/wh/orders/${fix.publicNo}/inspect`, h09ByNo, ["inspector"]));
  const h17 = resolvePortalRoute(`/wh/inspect/${fix.taskMId}`);
  assert.equal(h17?.view, "task");
  assert(h17 && canOpenStaffPage(`/wh/inspect/${fix.taskMId}`, h17, ["inspector"]));

  // Camera preset switch works for active preset and rejects disabled or unknown preset
  const presetOk = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/camera-preset`, {
    preset_code: "macro_ruler_pom",
  });
  assert.equal(presetOk.body.active_camera_preset_code, "macro_ruler_pom");
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/camera-preset`,
    { preset_code: "disabled_legacy_cam" },
    "POST",
    422,
  );
  const badPreset = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/camera-preset`,
    { preset_code: "nonexistent_preset_xyz" },
    "POST",
    422,
  );
  assert.equal(badPreset.body.error.code, "INVALID_CAMERA_PRESET");

  // P2-2: Size XL absent from M/S spec must NOT silently fall back to M tolerances
  await pool.query(
    `UPDATE expected_items SET declared_fields = '{"sku_code":"SKU-W45-JKT","size_label":"XL","name":"Jacket XL"}'::jsonb
     WHERE id = (SELECT expected_item_id FROM order_line_item_links WHERE id = (SELECT assignment_id FROM inspection_tasks WHERE id = $1))`,
    [fix.taskSId],
  );
  await pool.query(
    `UPDATE warehouse_items SET actual_attributes = '{"sku_code":"SKU-W45-JKT","size_label":"XL"}'::jsonb
     WHERE id = (SELECT item_id FROM order_line_item_links WHERE id = (SELECT assignment_id FROM inspection_tasks WHERE id = $1))`,
    [fix.taskSId],
  );
  const xlDetail = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskSId}`);
  assert.equal(xlDetail.body.resolved_spec.item_size_label, "XL");
  assert.equal(xlDetail.body.resolved_spec.rows.length, 0);
  assert.equal(xlDetail.body.resolved_spec.spec_mismatch_reason, "size_not_found_in_spec");
});

test("T45-2: Autosave monotonic client_seq idempotency, real-time point deviation state & assignee guard", async () => {
  const fix = await createWorkbenchOrderFixture({ evaluationMode: "spec_with_tolerance" });
  const started = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/start`, { revision: 1 });
  assert.equal(started.body.state, "IN_PROGRESS");

  // Save measurement within tolerance via autosave client_seq=1
  const save1 = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: started.body.revision,
    client_seq: 1,
    active_camera_preset_code: "overhead_flat_front",
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 1,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: true,
        typed_value: 52.4,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
        details: { note_zh: "腋下平铺 52.4 cm，误差在 1.0 cm 公差内" },
      },
    ],
  });
  assert.equal(save1.body.idempotent, false);
  assert.equal(save1.body.last_sync_client_seq, 1);
  assert.equal(save1.body.task.revision, started.body.revision + 1);

  // Replaying client_seq=1 returns idempotent=true even without new mutation and does not duplicate result
  const replay1 = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: started.body.revision,
    client_seq: 1,
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 1,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: true,
        typed_value: 52.4,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
      },
    ],
  });
  assert.equal(replay1.body.idempotent, true);
  assert.equal(replay1.body.task.revision, save1.body.task.revision);

  // Stale revision on new client_seq=2 is rejected 409
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/autosave`,
    {
      revision: started.body.revision,
      client_seq: 2,
      results: [],
    },
    "POST",
    409,
  );

  // P2-1: Autosave also rejects disabled or unknown camera presets (client_seq=2 not consumed)
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/autosave`,
    { revision: save1.body.task.revision, client_seq: 2, active_camera_preset_code: "disabled_legacy_cam", results: [] },
    "POST",
    422,
  );
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/autosave`,
    { revision: save1.body.task.revision, client_seq: 2, active_camera_preset_code: "nonexistent_preset_xyz", results: [] },
    "POST",
    422,
  );

  // P1-2: Non-final attempt 2 (within-tolerance retest where attempt 1 remains is_final=true) must NOT overwrite points_state
  const saveNonFinalRetest = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: save1.body.task.revision,
    client_seq: 2,
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 2,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: false,
        typed_value: 52.8,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
      },
    ],
  });
  const afterNonFinal = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`);
  assert.equal(afterNonFinal.body.measurement_diagram_state.points_state[0].actual_value, 52.4);
  assert.equal(afterNonFinal.body.measurement_diagram_state.points_state[0].attempt, 1);

  // Valid client_seq=3 out-of-tolerance reading (54.2 cm > 53.0 max) with is_final=true flips diagram state to fail & retry_required
  const save2 = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: saveNonFinalRetest.body.task.revision,
    client_seq: 3,
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 2,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: true,
        typed_value: 54.2,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
        details: { note_zh: "复测实测 54.2 cm 超出公差 +1.0 cm" },
      },
    ],
  });
  assert.equal(save2.body.last_sync_client_seq, 3);

  const afterSave = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`);
  const ps = afterSave.body.measurement_diagram_state.points_state[0];
  assert.equal(ps.actual_value, 54.2);
  assert.equal(ps.deviation, 2.2);
  assert.equal(ps.within_tolerance, false);
  assert.equal(ps.tolerance_status, "fail");
  assert.equal(ps.retry_required, true);

  // Another inspector in same warehouse cannot write to task assigned to inspectorA
  await inspectorA2Client.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/autosave`,
    { revision: save2.body.task.revision, client_seq: 4, results: [] },
    "POST",
    403,
  );
});

test("T45-3: I18N10 finding note AI job sync, semantic fact guard, manual confirm & trigger immutability", async () => {
  const fix = await createWorkbenchOrderFixture();
  const started = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/start`, { revision: 1 });
  await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: started.body.revision,
    client_seq: 1,
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 1,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: true,
        typed_value: 52.3,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
        details: { note_zh: "左腋下边缘走线偏移 0.8 cm，未超出 1.0 cm 公差。" },
      },
    ],
  });

  const detail = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`);
  const resultId = String(detail.body.results[0].id);

  // 1. Enqueue AI finding translation
  const aiReq = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/results/${resultId}/translate`, {
    action: "request_ai",
    defect_code: "seam_offset",
    part_code: "chest_front",
    severity: "attention",
  });
  assert.equal(aiReq.body.translation.status, "pending");
  assert.ok(aiReq.body.translation.ai_job_id);
  const jobId = String(aiReq.body.translation.ai_job_id);

  // Simulate worker completion with mismatched number -> syncCompletedFindingTranslationJob forces manual_required
  await pool.query(
    `UPDATE ai_translation_job_items
     SET status = 'succeeded', candidate_status = 'translated', candidate_text = 'Seam offset 2.9 cm near left armhole'
     WHERE job_id = $1`,
    [jobId],
  );
  await pool.query(`UPDATE ai_translation_jobs SET status = 'succeeded', completed_at = now() WHERE id = $1`, [jobId]);
  await syncCompletedFindingTranslationJob(pool, jobId);

  const syncedRow = (
    await pool.query(`SELECT status, fact_check_passed FROM inspection_result_translations WHERE id = $1`, [
      aiReq.body.translation.id,
    ])
  ).rows[0]!;
  assert.equal(syncedRow.status, "manual_required");
  assert.equal(syncedRow.fact_check_passed, false);

  // 2. Confirming with numerical drift is blocked 422 SEMANTIC_FACT_MISMATCH
  const badConfirm = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/results/${resultId}/translate`,
    {
      action: "confirm",
      translated_text: "Left armhole seam offset 2.9 cm, within tolerance.",
      confirm: true,
    },
    "POST",
    422,
  );
  assert.equal(badConfirm.body.error.code, "SEMANTIC_FACT_MISMATCH");

  // 3. Valid confirm stores details.note_en and locks translation version
  const okConfirm = await reviewerClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/results/${resultId}/translate`, {
    action: "confirm",
    source_text: "左腋下边缘走线偏移 0.8 cm，未超出 1.0 cm 公差。",
    translated_text: "Left underarm seam offset 0.8 cm, not exceeding 1.0 cm tolerance.",
    defect_code: "seam_offset",
    part_code: "chest_front",
    severity: "attention",
    confirm: true,
  });
  assert.equal(okConfirm.body.translation.status, "confirmed");
  assert.equal(okConfirm.body.translation.fact_check_passed, true);

  const resAfter = (
    await pool.query<{ details: Record<string, unknown> }>(`SELECT details FROM inspection_results WHERE id = $1`, [resultId])
  ).rows[0]!;
  assert.equal(resAfter.details.note_en, "Left underarm seam offset 0.8 cm, not exceeding 1.0 cm tolerance.");

  // 4. DB trigger forbids mutating confirmed wording or deleting historical ledger rows
  await assert.rejects(
    pool.query(`UPDATE inspection_result_translations SET translated_text = 'tampered' WHERE id = $1`, [
      okConfirm.body.translation.id,
    ]),
    /immutable/i,
  );
  await assert.rejects(
    pool.query(`DELETE FROM inspection_result_translations WHERE id = $1`, [okConfirm.body.translation.id]),
    /cannot be deleted/i,
  );

  // Appending v3 archives v2 cleanly (is_current true -> false)
  const v3 = await reviewerClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/results/${resultId}/translate`, {
    action: "confirm",
    source_text: "左腋下边缘走线偏移 0.8 cm，未超出 1.0 cm 公差。",
    translated_text: "Left underarm seam offset 0.8 cm, within 1.0 cm tolerance (verified).",
    confirm: true,
  });
  assert.equal(v3.body.translation.version, 3);
  assert.equal(localizeErrorCode("SEMANTIC_FACT_MISMATCH", "en-US").length > 0, true);
});

test("T45-4: WK-02 exception reporting, foreign media guard, completeness/submit blockers & instruction ack", async () => {
  const fix = await createWorkbenchOrderFixture();
  const started = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/start`, { revision: 1 });

  // Foreign tenant media ID rejected 422 INVALID_EVIDENCE_MEDIA
  const foreignMediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, 'shot', $3, 'image/jpeg', 512, $4, 'ready', $5)`,
    [foreignMediaId, custB.orgId, `foreign/${foreignMediaId}.jpg`, sha256(foreignMediaId), adminUserId],
  );
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/exceptions`,
    {
      exception_type: "tool_calibration_issue",
      note_zh: "卡尺读数漂移异常",
      evidence_media_ids: [foreignMediaId],
    },
    "POST",
    422,
  );

  // P2-3: Same-org media attached to a DIFFERENT order/task must also be rejected 422 INVALID_EVIDENCE_MEDIA
  const otherFix = await createWorkbenchOrderFixture();
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/exceptions`,
    {
      exception_type: "tool_calibration_issue",
      note_zh: "跨单图片不得复用",
      evidence_media_ids: [otherFix.readyMediaId],
    },
    "POST",
    422,
  );

  // Record all required checks + shots so ONLY exception / instruction block submit
  const saveAll = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/autosave`, {
    revision: started.body.revision,
    client_seq: 1,
    results: [
      {
        item_key: "width",
        component: "main",
        attempt: 1,
        status: "RECORDED",
        method: "Measure laid flat without stretching",
        is_final: true,
        typed_value: 52.0,
        unit: "cm",
        evidence_ids: [fix.readyMediaId],
      },
      {
        item_key: "appearance",
        component: "main",
        attempt: 1,
        status: "RECORDED",
        method: "Visual observation",
        is_final: true,
        typed_value: true,
        evidence_ids: [fix.readyMediaId2],
      },
    ],
  });

  // Report blocking exception & escalate to internal ticket
  const exc = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/exceptions`,
    {
      exception_type: "tool_calibration_issue",
      check_key: "width",
      component: "main",
      note_zh: "钢卷尺零刻度磨损需重新校准",
      evidence_media_ids: [fix.readyMediaId],
      escalate_to_ticket: true,
    },
    "POST",
    201,
  );
  assert.equal(exc.body.status, "escalated");
  assert.ok(exc.body.ticket_id);

  // Completeness & submitTask blocked by open/escalated exception
  const compBlocked = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/completeness`);
  assert.equal(compBlocked.body.ok, false);
  assert(compBlocked.body.missing.some((m: { kind: string }) => m.kind === "exception"));

  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/submit`,
    { revision: saveAll.body.task.revision },
    "POST",
    409,
  );

  // Resolve exception; re-resolving returns 409 EXCEPTION_ALREADY_RESOLVED
  const resolved = await reviewerClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/exceptions/${exc.body.id}/resolve`,
    { resolution_note: "已更换检定合格新钢卷尺" },
  );
  assert.equal(resolved.body.status, "resolved");
  await reviewerClient.fetch(
    `/staff/inspection-tasks/${fix.taskMId}/exceptions/${exc.body.id}/resolve`,
    { resolution_note: "重复处理" },
    "POST",
    409,
  );

  // Add an approved instruction + task binding via TASK-209B lifecycle -> verify evaluateCompleteness blocks until acknowledged
  const instrId = randomUUID();
  await pool.query(
    `INSERT INTO order_inspection_instructions (
       id, public_no, order_id, org_id, initiated_by_side, category, target_scope_type,
       original_locale, original_text, status, version, revision, approved_at, created_by
     ) VALUES ($1, $2, $3, $4, 'customer', 'spec_correction', 'order', 'en-US', 'Measure cuff twice.', 'approved', 1, 1, now(), $5)`,
    [instrId, `INS-${instrId.slice(0, 6)}`, fix.orderId, custA.orgId, custA.userId],
  );
  const bindingId = randomUUID();
  await pool.query(
    `INSERT INTO order_instruction_task_bindings (
       id, instruction_id, org_id, order_id, order_line_id, task_id, source_version, approved_version,
       task_revision_before, task_revision_after, binding_mode, original_locale, original_text, applied_by
     ) VALUES ($1, $2, $7, $3, $8, $4, 1, 1, $5, $5, 'in_progress_append_only', 'en-US', 'Measure cuff twice.', $6)`,
    [bindingId, instrId, fix.orderId, fix.taskMId, saveAll.body.task.revision, adminUserId, custA.orgId, fix.lineId],
  );
  const compAckBlocked = await evaluateCompleteness(pool, {
    id: fix.taskMId,
    group_id: null,
    content: (await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`)).body.content,
    line_attributes: {},
    declared_fields: { size_label: "M" },
  });
  assert.equal(compAckBlocked.ok, false);
  assert(compAckBlocked.missing.some((m) => m.kind === "instruction_ack"));

  // Acknowledge binding, then confirm completeness passes and submitTask succeeds
  await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}/instructions/${bindingId}/acknowledge`, {
    expected_task_revision: saveAll.body.task.revision,
  });
  const latestTask = await inspectorAClient.fetch(`/staff/inspection-tasks/${fix.taskMId}`);
  assert.equal(latestTask.body.completeness.ok, true);

  // Another desk may confirm a missing component after the task began and
  // all results were recorded. A complete checklist cannot close that case.
  const intake=await reviewerClient.fetch(`/staff/receiving/packages/${fix.pkgId}/exceptions`,{
    exception_type:"missing_component",scope_level:"item_level",item_id:fix.itemMId,order_line_id:fix.lineId,
    note:"Physical review found the removable liner missing from the size M jacket.",
  },"POST",201);
  const taskState=()=>pool.query(`SELECT state,revision,assignee_id,
    (SELECT count(*)::int FROM audit_events WHERE entity_id=$1 AND action='submit_task') submits
    FROM inspection_tasks WHERE id=$1`,[fix.taskMId]).then(({rows})=>rows[0]);
  const before=await taskState();
  assert.equal(before.state,"IN_PROGRESS");
  const detailPath=`/staff/inspection-tasks/${fix.taskMId}`;
  const held=await inspectorAClient.fetch(detailPath);
  assert.equal(held.body.receiving_review_pending,true);
  assert.equal(held.body.can_resume,false);
  const submitPath=`/staff/inspection-tasks/${fix.taskMId}/submit`;
  const submitBody={revision:latestTask.body.revision};
  const submissionKey=randomUUID();
  const denied=await inspectorAClient.fetch(submitPath,submitBody,"POST",409,submissionKey);
  assert.equal(denied.body.error.code,"RECEIVING_EXCEPTION_REVIEW_REQUIRED");
  assert.deepEqual(await taskState(),before);
  await reviewerClient.fetch(`/staff/receiving/exceptions/${intake.body.id}/resolve`,{
    note:"The matching removable liner was located, checked against the sample, and returned to it.",
  });
  const reopened=await inspectorAClient.fetch(detailPath);
  assert.equal(reopened.body.receiving_review_pending,false);
  assert.equal(reopened.body.can_resume,true);
  const submitted=await inspectorAClient.fetch(submitPath,submitBody,"POST",200,submissionKey);
  assert.equal((await taskState()).submits,1);
  assert.equal(submitted.body.state, "SUBMITTED");
});

test("T45-5: Cross-warehouse 403 isolation, adminTabs parity & center-column single-input invariant", async () => {
  const fixA = await createWorkbenchOrderFixture({ warehouseScope: "A" });
  await inspectorAClient.fetch(`/staff/inspection-tasks/${fixA.taskMId}/start`, { revision: 1 });

  // Staff restricted to warehouse B cannot access warehouse A task or order workbench endpoints
  await whAdminBClient.fetch(`/staff/inspection-tasks/${fixA.taskMId}`, undefined, "GET", 403);
  await whAdminBClient.fetch(`/staff/orders/${fixA.publicNo}/inspection`, undefined, "GET", 403);
  await inspectorBClient.fetch(`/staff/inspection-tasks/${fixA.taskMId}/autosave`, { revision: 2, client_seq: 1, results: [] }, "POST", 403);
  await inspectorBClient.fetch(`/staff/inspection-tasks/${fixA.taskMId}/camera-preset`, { preset_code: "macro_ruler_pom" }, "POST", 403);
  await inspectorBClient.fetch(
    `/staff/inspection-tasks/${fixA.taskMId}/exceptions`,
    { exception_type: "other", note_zh: "跨仓未授权尝试" },
    "POST",
    403,
  );

  // adminTabs parity invariant (matching tests/workflow.test.mts)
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

  // Center SVG column in app/warehouse-inspection-workbench.tsx MUST contain zero <input/<select/<textarea numeric inputs
  const wbSource = fs.readFileSync(
    path.join(process.cwd(), "app/warehouse-inspection-workbench.tsx"),
    "utf8",
  );
  const centerStart = wbSource.indexOf("className=\"wb-center-col\"");
  const rightStart = wbSource.indexOf("className=\"wb-right-col\"");
  assert(centerStart > 0 && rightStart > centerStart, "Expected both wb-center-col and wb-right-col in workbench source.");
  const centerSection = wbSource.slice(centerStart, rightStart);
  assert.equal(/<(input|textarea|select)\b/i.test(centerSection), false, "Center column must not contain any <input>, <select>, or <textarea>.");
  assert(wbSource.includes("sanitizeSvgPure("), "Center SVG view must sanitize view markup via sanitizeSvgPure.");
  assert(wbSource.includes("currentView?.svg"), "Center SVG view must render canonical views[].svg property.");
});
