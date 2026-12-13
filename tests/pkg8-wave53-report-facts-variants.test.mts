import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
const { canonicalJson, sha256Canonical } = await import("../packages/core/report-facts");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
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
      [userId, `EMP53-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
let supportA: Awaited<ReturnType<typeof createStaff>>;
let inspectorOtherWh: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;

let whId: string;
let whOtherId: string;
let locId: string;

// Product Inspection scope
let piOrderId: string;
let piLineId: string;
let piBatchId: string;
let piTask1Id: string;
let piItem1Id: string;
let piUninspectedItemId: string;
let piEvidenceId: string;
let piEvidenceOrigSha: string;
let piStorageObjId: string;

// Sample Comparison scope
let scOrderId: string;
let scLineId: string;
let scTaskId: string;

// Golden Sample Matching scope
let gsOrderId: string;
let gsLineId: string;
let gsTaskId: string;
let gsBenchmarkCode: string;

// Saved IDs across tests
let piBusinessReportId: string;
let piFactVersionId: string;
let piFactHash: string;
let piEnPdfVariantId: string;
let piEnOnlineVariantId: string;
let piZhPdfVariantId: string;
let renderJob1Id: string;
let renderJob2Id: string;

before(async () => {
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
     VALUES ($1, $3, '深圳53报告事实仓', 'Shenzhen W53 Report Lab', 'active', true, true, true, true),
            ($2, $4, '杭州53隔离仓', 'Hangzhou W53 Isolated Lab', 'active', true, true, true, true)`,
    [whId, whOtherId, `WH53A-${whId.slice(0, 4)}`, `WH53B-${whOtherId.slice(0, 4)}`],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, active, warehouse_id)
     VALUES ($1, $2, 'post_inspection', 500, true, $3)`,
    [locId, `LOC53-${locId.slice(0, 4)}`, whId],
  );

  superAdmin = await createStaff(["super_admin"], "sa-217");
  inspectorA = await createStaff(["inspector"], "inspa-217", [whId]);
  reviewerA = await createStaff(["reviewer"], "rev-217", [whId]);
  supportA = await createStaff(["support"], "sup-217", [whId]);
  inspectorOtherWh = await createStaff(["inspector"], "inspo-217", [whOtherId]);
  custA = await createCustomer("custA-217");

  // 1. Seed Product Inspection order with bilingual commercial_snapshot, partial sampling (1 selected + 1 uninspected custody),
  //    inspection results (1 numeric RECORDED + 1 NOT_TESTED + 1 Chinese reason), D01 defect & original evidence SHA-256
  piOrderId = randomUUID();
  piLineId = randomUUID();
  const piPkgId = randomUUID();
  const piExp1Id = randomUUID();
  const piExp2Id = randomUUID();
  piItem1Id = randomUUID();
  piUninspectedItemId = randomUUID();
  const piLink1Id = randomUUID();
  const piPlanId = randomUUID();
  piBatchId = randomUUID();
  piTask1Id = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 9000, 'USD', now(),
             '{"report_locale_set":["en-US"],"primary_report_locale":"en-US"}'::jsonb)`,
    [piOrderId, custA.orgId, custA.userId, `QW53PI${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{}'::jsonb, '{}'::jsonb)`,
    [piLineId, custA.orgId, piOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Tee-1"}'::jsonb, true), ($3, $2, 2, '{"name":"Tee-2"}'::jsonb, true)`,
    [piExp1Id, piLineId, piExp2Id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [piPkgId, `P53PI-${piPkgId.slice(0, 6).toUpperCase()}`, custA.orgId, whId, locId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, label_readback_required, label_readback_verified_at, sampling_disposition)
     VALUES
       ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now(), 'selected_for_inspection'),
       ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', true, now(), 'uninspected_custody_only')`,
    [piItem1Id, `ITM53-SEL-${piItem1Id.slice(0, 4)}`, custA.orgId, piPkgId, locId, piUninspectedItemId, `ITM53-UNINSP-${piUninspectedItemId.slice(0, 4)}`, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [piLink1Id, custA.orgId, piLineId, piExp1Id, piItem1Id],
  );
  await pool.query(
    `INSERT INTO sampling_plan_versions (
       id, org_id, warehouse_id, order_id, order_line_id, plan_version, batch_no, selection_method,
       expected_inbound_qty, arrived_physical_qty, identified_ready_qty, purchased_base_qty, selected_qty, uninspected_qty,
       candidate_item_ids, status, created_by
     ) VALUES ($1,$2,$3,$4,$5,1,1,'random_seeded',2,2,2,1,1,1,ARRAY[$6::uuid,$7::uuid],'compiled',$8)`,
    [piPlanId, custA.orgId, whId, piOrderId, piLineId, piItem1Id, piUninspectedItemId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO sampling_plan_items (id, plan_version_id, org_id, warehouse_item_id, order_line_id, expected_item_id, assignment_id, selection_role, assigned_modules, selection_rank)
     VALUES
       ($1,$2,$3,$4,$5,$6,$7,'selected_for_inspection',ARRAY['base_inspection']::text[],1),
       ($8,$2,$3,$9,$5,$10,NULL,'uninspected_custody_only',ARRAY[]::text[],2)`,
    [randomUUID(), piPlanId, custA.orgId, piItem1Id, piLineId, piExp1Id, piLink1Id, randomUUID(), piUninspectedItemId, piExp2Id],
  );
  await pool.query(
    `INSERT INTO compiled_task_batches (
       id, batch_code, org_id, order_id, order_line_id, plan_version_id, warehouse_id,
       service_type, batch_no, is_partial_batch, purchased_qty, compiled_qty, uninspected_custody_qty,
       calibration_ready, skill_ready, status, compiled_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'inspection',1,true,1,1,1,true,true,'in_progress',$8)`,
    [piBatchId, `B53-${piBatchId.slice(0, 6).toUpperCase()}`, custA.orgId, piOrderId, piLineId, piPlanId, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision, sampling_plan_version_id, compiled_batch_id, compiled_modules)
     VALUES ($1,$2,$3,$4,$5,'SUBMITTED',1,$6,$7,ARRAY['base_inspection']::text[])`,
    [piTask1Id, piLineId, piLink1Id, tplRow.template_version_id, whId, piPlanId, piBatchId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES
       ($1, $2, 'chest_width', 'main', 1, 'RECORDED', '52.4'::jsonb, 'cm', 'flat_tape', NULL, true, $3),
       ($4, $2, 'zipper_pull', 'main', 1, 'NOT_APPLICABLE', NULL, NULL, 'visual', '无拉链结构', true, $3)`,
    [randomUUID(), piTask1Id, inspectorA.userId, randomUUID()],
  );

  // Seed storage_objects + media_evidence_records + defect D01
  piStorageObjId = randomUUID();
  piEvidenceOrigSha = sha256("wave53-original-evidence-bytes");
  await pool.query(
    `INSERT INTO storage_objects (
       id, storage_provider_key, bucket, object_key, org_id, owner_user_id,
       purpose, visibility, declared_mime, detected_mime, size_bytes,
       expected_sha256, verified_sha256, status, is_immutable, created_by, verified_at
     ) VALUES ($1,'local','qcw-w53',$2,$3,$4,'inspection_defect','private','image/jpeg','image/jpeg',12345,$5,$5,'ready',true,$4,now())`,
    [piStorageObjId, `w53/orig-${piStorageObjId.slice(0, 8)}.jpg`, custA.orgId, inspectorA.userId, piEvidenceOrigSha],
  );
  piEvidenceId = randomUUID();
  await pool.query(
    `INSERT INTO media_evidence_records (
       id, capture_key, original_object_id, source_type, source_trust_level, evidence_purpose, media_kind,
       warehouse_id, uploader_user_id, actual_captured_at, time_source,
       original_mime, original_size_bytes, original_sha256,
       processing_state, original_ready, is_business_evidence
     ) VALUES ($1,$2,$3,'pc_remote_mobile','system_captured','inspection_defect','photo',$4,$5,now(),'device_monotonic_calibrated','image/jpeg',12345,$6,'ready',true,true)`,
    [piEvidenceId, `CAP53-${piEvidenceId.slice(0, 6)}`, piStorageObjId, whId, inspectorA.userId, piEvidenceOrigSha],
  );
  await pool.query(
    `INSERT INTO media_evidence_links (id, evidence_id, entity_type, entity_id, link_role, org_id, linked_by)
     VALUES ($1,$2,'inspection_task',$3,'primary_capture',$4,$5)`,
    [randomUUID(), piEvidenceId, piTask1Id, custA.orgId, inspectorA.userId],
  );
  const defectId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_defect_findings (
       id, defect_no, org_id, order_id, inspection_task_id, warehouse_item_id, warehouse_id,
       title_zh, title_en, quantity, severity, description_zh, description_en, note_zh, note_en, translation_status, created_by
     ) VALUES ($1,'D01',$2,$3,$4,$5,$6,'开线','Open seam',1,'minor','于侧缝观察到开线（数量：1）','Open seam observed at side seam (qty 1)','左侧缝约1.5cm开线','Approx. 1.5 cm open seam at left side seam','qa_confirmed',$7)`,
    [defectId, custA.orgId, piOrderId, piTask1Id, piItem1Id, whId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO defect_evidence_links (id, defect_id, evidence_id, evidence_role, org_id, linked_by)
     VALUES ($1,$2,$3,'closeup_annotated',$4,$5)`,
    [randomUUID(), defectId, piEvidenceId, custA.orgId, inspectorA.userId],
  );

  // 2. Seed Sample Comparison order (2 members, 1 metric recorded on both + 1 metric missing on one => "—" T24)
  scOrderId = randomUUID();
  scLineId = randomUUID();
  const scExp1 = randomUUID();
  const scExp2 = randomUUID();
  const scItem1 = randomUUID();
  const scItem2 = randomUUID();
  const scLink1 = randomUUID();
  const scLink2 = randomUUID();
  const scGroupId = randomUUID();
  scTaskId = randomUUID();
  const scTask2Id = randomUUID();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, commercial_snapshot)
     VALUES ($1,$2,$3,$4,'inspecting',1,8000,'USD',now(),'{"report_locale_set":["en-US","zh-CN"],"primary_report_locale":"en-US"}'::jsonb)`,
    [scOrderId, custA.orgId, custA.userId, `QW53SC${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1,$2,$3,$4,$5,$6,2,'{}'::jsonb,'{}'::jsonb)`,
    [scLineId, custA.orgId, scOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1,$2,1,'{"name":"Supplier-A"}'::jsonb,true),($3,$2,2,'{"name":"Supplier-B"}'::jsonb,true)`,
    [scExp1, scLineId, scExp2],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES
       ($1,$2,$3,$4,$5,$8,'identified','good','stored',now(),'physical_unit'),
       ($6,$7,$3,$4,$5,$8,'identified','good','stored',now(),'physical_unit')`,
    [scItem1, `ITM53-SC1-${scItem1.slice(0, 4)}`, custA.orgId, piPkgId, locId, scItem2, `ITM53-SC2-${scItem2.slice(0, 4)}`, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1,$2,$3,$4,$5,now()),($6,$2,$3,$7,$8,now())`,
    [scLink1, custA.orgId, scLineId, scExp1, scItem1, scLink2, scExp2, scItem2],
  );
  await pool.query(
    `INSERT INTO inspection_groups (id, order_line_id, purpose) VALUES ($1,$2,'compare')`,
    [scGroupId, scLineId],
  );
  await pool.query(
    `INSERT INTO group_members (group_id, assignment_id, order_line_id) VALUES ($1,$2,$3),($1,$4,$3)`,
    [scGroupId, scLink1, scLineId, scLink2],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, group_id, template_version_id, warehouse_id, state, revision)
     VALUES ($1,$2,$3,$4,$5,'SUBMITTED',1)`,
    [scTaskId, scLineId, scGroupId, tplRow.template_version_id, whId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision)
     VALUES ($1,$2,$3,$4,$5,'SUBMITTED',1)`,
    [scTask2Id, scLineId, scLink2, tplRow.template_version_id, whId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES
       ($1,$2,'body_length',$10,1,'RECORDED','70.0'::jsonb,'cm','flat_tape',NULL,true,$5),
       ($3,$4,'body_length','main',1,'RECORDED','71.6'::jsonb,'cm','flat_tape',NULL,true,$5),
       ($6,$2,'sleeve_length',$10,1,'RECORDED','62.0'::jsonb,'cm','flat_tape',NULL,true,$5),
       ($7,$4,'sleeve_length','main',1,'NOT_TESTED',NULL,NULL,'flat_tape','Sleeveless sample variant',true,$5),
       ($8,$2,'seam_finish_obs','visual',1,'RECORDED','"Even flatlock seam"'::jsonb,NULL,'visual_check',NULL,true,$5),
       ($9,$4,'seam_finish_obs','visual',1,'RECORDED','"Even flatlock seam"'::jsonb,NULL,'visual_check',NULL,true,$5)`,
    // The group task itself does not identify a sample. Bind A explicitly;
    // the separate task for B already carries its own assignment.
    [randomUUID(), scTaskId, randomUUID(), scTask2Id, inspectorA.userId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), scItem1],
  );
  await pool.query(
    `INSERT INTO comparison_assessments (
       id, task_id, group_id, org_id, order_id, warehouse_id,
       same_lighting, same_table_surface, same_tape_calibration, same_category_verified,
       size_variance_mode, comparability_status, member_count_expected, member_count_ready,
       notes_zh, notes_en, assessed_by
     ) VALUES ($1,$2,$3,$4,$5,$6,true,true,true,true,'same_size','comparable',2,2,'同光照台面对比','Compared under same lighting and table', $7)`,
    [randomUUID(), scTaskId, scGroupId, custA.orgId, scOrderId, whId, inspectorA.userId],
  );

  // 3. Seed Golden Sample Matching order with benchmark & callout event
  gsOrderId = randomUUID();
  gsLineId = randomUUID();
  const gsExp = randomUUID();
  const gsItem = randomUUID();
  const gsLink = randomUUID();
  gsTaskId = randomUUID();
  const gsBenchmarkId = randomUUID();
  gsBenchmarkCode = `GSB53-${gsBenchmarkId.slice(0, 6).toUpperCase()}`;

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1,$2,$3,$4,'inspecting',1,7500,'USD',now())`,
    [gsOrderId, custA.orgId, custA.userId, `QW53GS${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1,$2,$3,$4,$5,$6,1,'{}'::jsonb,'{}'::jsonb)`,
    [gsLineId, custA.orgId, gsOrderId, tplRow.offer_id, tplRow.category_id, tplRow.template_version_id],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1,$2,1,'{"name":"Production-Sample"}'::jsonb,true)`,
    [gsExp, gsLineId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind)
     VALUES ($1,$2,$3,$4,$5,$6,'identified','good','stored',now(),'physical_unit')`,
    [gsItem, `ITM53-GS-${gsItem.slice(0, 4)}`, custA.orgId, piPkgId, locId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1,$2,$3,$4,$5,now())`,
    [gsLink, custA.orgId, gsLineId, gsExp, gsItem],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (id, order_line_id, assignment_id, template_version_id, warehouse_id, state, revision)
     VALUES ($1,$2,$3,$4,$5,'SUBMITTED',1)`,
    [gsTaskId, gsLineId, gsLink, tplRow.template_version_id, whId],
  );
  await pool.query(
    `INSERT INTO inspection_results (id, task_id, item_key, component, attempt, status, typed_value, unit, method, reason, is_final, recorded_by)
     VALUES ($1,$2,'chest_width','main',1,'RECORDED','52.2'::jsonb,'cm','flat_tape',NULL,true,$3)`,
    [randomUUID(), gsTaskId, inspectorA.userId],
  );
  await pool.query(
    `INSERT INTO golden_sample_benchmarks (
       id, benchmark_code, org_id, item_id, order_id, task_id, warehouse_id, category_slug,
       version, state, seal_code, archived_measurement_spec_hash, measurement_snapshot,
       proposed_by, qa_approved_by, qa_approved_at, sealed_by, sealed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'apparel',1,'sealed',$8,$9,'{"chest_width":52.0}'::jsonb,$10,$11,now(),$10,now())`,
    [
      gsBenchmarkId,
      gsBenchmarkCode,
      custA.orgId,
      gsItem,
      gsOrderId,
      gsTaskId,
      whId,
      `SEAL53-${gsBenchmarkId.slice(0, 6)}`,
      sha256("golden-spec-53"),
      inspectorA.userId,
      reviewerA.userId,
    ],
  );
  await pool.query(
    `INSERT INTO golden_sample_callout_events (
       id, benchmark_id, org_id, warehouse_id, task_id, event_type, seal_code_before, seal_code_after, note, actor_id
     ) VALUES ($1,$2,$3,$4,$5,'callout_checked_out',$6,$6,'Checked out for golden matching',$7)`,
    [randomUUID(), gsBenchmarkId, custA.orgId, whId, gsTaskId, `SEAL53-${gsBenchmarkId.slice(0, 6)}`, inspectorA.userId],
  );
});

after(async () => {
  await pool.end();
});

test("T53-1 (Canonical Hashing & Product Inspection Fact Freeze): deterministic fact_hash, uninspected custody separation, T23 tolerance rule, D01+ original SHA-256", async () => {
  // Verify canonicalJson key-order invariance
  assert.equal(
    sha256Canonical({ b: 2, a: { y: 1, x: [3, 2] } }),
    sha256Canonical({ a: { x: [3, 2], y: 1 }, b: 2 }),
  );
  assert.equal(canonicalJson({ z: 1, a: 2 }), '{"a":2,"z":1}');

  // Freeze product_inspection facts with customer-supplied tolerance ONLY for chest_width
  const freezeRes = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: piLineId,
      compiled_batch_id: piBatchId,
      report_kind: "product_inspection",
      customer_supplied_tolerances: {
        chest_width: { target: 52.0, plus: 0.5, minus: 0.5, unit: "cm" },
      },
    },
    "POST",
    201,
  );

  piBusinessReportId = freezeRes.body.business_report.id;
  piFactVersionId = freezeRes.body.fact_version.id;
  piFactHash = freezeRes.body.fact_version.fact_hash;

  assert.match(freezeRes.body.business_report.report_code, /^RB-PI-/);
  assert.equal(freezeRes.body.fact_version.fact_version, 1);
  assert.deepEqual(freezeRes.body.fact_version.report_locale_set, ["en-US"]);
  assert.equal(freezeRes.body.fact_version.locale_set_source, "order_commercial_snapshot");
  assert.match(piFactHash, /^[a-f0-9]{64}$/);

  const facts = freezeRes.body.fact_version.facts;
  // Uninspected custody items explicitly separated — never falsely marked inspected
  assert.equal(facts.sampling_disclosure.declared_qty, 2);
  assert.equal(facts.sampling_disclosure.selected_for_inspection_qty, 1);
  assert.equal(facts.sampling_disclosure.uninspected_custody_only_qty, 1);
  assert.equal(facts.sampling_disclosure.is_partial_sampling, true);
  assert.equal(facts.sampling_disclosure.uninspected_custody_items.length, 1);
  assert.equal(facts.sampling_disclosure.uninspected_custody_items[0].warehouse_item_id, piUninspectedItemId);

  // T23: chest_width has customer-supplied tolerance, zipper_pull preserves NOT_APPLICABLE with null tolerance
  const chestRes = facts.inspection_results.find((r: any) => r.item_key === "chest_width");
  assert.equal(chestRes.tolerance.customer_supplied, true);
  assert.equal(chestRes.tolerance.deviation, 0.4);
  assert.equal(chestRes.tolerance.within_customer_tolerance, true);

  const zipRes = facts.inspection_results.find((r: any) => r.item_key === "zipper_pull");
  assert.equal(zipRes.status, "NOT_APPLICABLE");
  assert.equal(zipRes.typed_value, null);
  assert.equal(zipRes.tolerance, null);

  // D01 defect & original evidence SHA-256 preserved
  assert.equal(facts.defects.length, 1);
  assert.equal(facts.defects[0].defect_no, "D01");
  assert.equal(facts.defects[0].evidence_links[0].original_sha256, piEvidenceOrigSha);
  assert.equal(facts.evidence_index[0].original_sha256, piEvidenceOrigSha);

  // Initial en-US variants seeded for pdf & online_document; blocked by untranslated Chinese reason '无拉链结构'
  assert.equal(freezeRes.body.variants.length, 2);
  const enPdf = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf");
  const enOnline = freezeRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "online_document");
  assert(enPdf && enOnline);
  assert.equal(enPdf.render_status, "pending_translation");
  assert.equal(enPdf.blockers.length, 1);
  assert.equal(enPdf.fact_version_id, piFactVersionId);
  piEnPdfVariantId = enPdf.id;
  piEnOnlineVariantId = enOnline.id;
});

test("T53-2 (Sample Comparison & Golden Sample Matching Facts): T24 missing-value '—' diff & golden benchmark seal/callout preservation", async () => {
  // Sample comparison with bilingual locale set ["en-US", "zh-CN"]
  const scRes = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: scLineId,
      report_kind: "sample_comparison",
    },
    "POST",
    201,
  );
  assert.match(scRes.body.business_report.report_code, /^RB-SC-/);
  assert.deepEqual(scRes.body.fact_version.report_locale_set, ["en-US", "zh-CN"]);
  // 2 locales × 2 artifact kinds = 4 independent variants sharing EXACT same fact_version_id
  assert.equal(scRes.body.variants.length, 4);
  for (const v of scRes.body.variants) {
    assert.equal(v.fact_version_id, scRes.body.fact_version.id);
  }

  const spreads = scRes.body.fact_version.facts.comparison.metric_spreads;
  const bodySpread = spreads.find((m: any) => m.item_key === "body_length");
  assert.equal(bodySpread.min, 70);
  assert.equal(bodySpread.max, 71.6);
  assert.equal(bodySpread.max_minus_min, 1.6);

  // T24: sleeve_length missing on member 2 => max_minus_min is null & display_diff is "—"
  const sleeveSpread = spreads.find((m: any) => m.item_key === "sleeve_length");
  assert.equal(sleeveSpread.max_minus_min, null);
  assert.equal(sleeveSpread.display_diff, "—");
  // Qualitative observation keys must NOT pollute metric_spreads
  assert.equal(spreads.some((m: any) => m.item_key === "seam_finish_obs"), false);

  // Active render jobs on superseded fact versions must cancel cleanly on re-freeze (P1-1)
  const scEnPdf = scRes.body.variants.find((v: any) => v.locale === "en-US" && v.artifact_kind === "pdf");
  const scEnq = await inspectorA.client.fetch(`/staff/reports/variants/${scEnPdf.id}/render-jobs`, {}, "POST", 201);
  const scReFreeze = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: scLineId, report_kind: "sample_comparison" },
    "POST",
    201,
  );
  assert.equal(scReFreeze.body.fact_version.fact_version, 2);
  const cancelledJobRow = await pool.query<{ status: string }>(`SELECT status FROM report_render_jobs WHERE id = $1`, [
    scEnq.body.job.id,
  ]);
  assert.equal(cancelledJobRow.rows[0]?.status, "cancelled");

  // Golden sample matching (defaults to platform_default en-US when no commercial_snapshot)
  const gsRes = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: gsLineId,
      report_kind: "golden_sample_matching",
    },
    "POST",
    201,
  );
  assert.match(gsRes.body.business_report.report_code, /^RB-GS-/);
  assert.equal(gsRes.body.fact_version.locale_set_source, "platform_default");
  assert.equal(gsRes.body.fact_version.facts.golden_benchmark.benchmarks.length, 1);
  assert.equal(gsRes.body.fact_version.facts.golden_benchmark.benchmarks[0].benchmark_code, gsBenchmarkCode);
  assert.equal(gsRes.body.fact_version.facts.golden_benchmark.callout_events.length, 1);
});

test("T53-3 (Translation Gate, T19 Wording Guard & Supplemental Locale Reusing Frozen Facts)", async () => {
  // Enqueue blocked while pending_translation
  const blockedEnqueue = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/render-jobs`,
    {},
    "POST",
    422,
  );
  assert.equal(blockedEnqueue.body.error.code, "REPORT_VARIANT_TRANSLATION_BLOCKED");

  // T19 forbidden wording rejected in translation update
  const badWord = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/translations`,
    {
      translations: [
        {
          source_key: `result:${piTask1Id}:main:zipper_pull:reason`,
          translated_text: "Guaranteed pass and certified compliant for retail sale",
        },
      ],
    },
    "POST",
    422,
  );
  assert.equal(badWord.body.error.code, "FORBIDDEN_WORDING");

  // Valid objective English translation clears blocker -> ready_to_render (online_document stays independent!)
  const okTrans = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/translations`,
    {
      translations: [
        {
          source_key: `result:${piTask1Id}:main:zipper_pull:reason`,
          translated_text: "No zipper structure present on sample",
        },
      ],
    },
    "POST",
    200,
  );
  assert.equal(okTrans.body.variant.render_status, "ready_to_render");
  assert.equal(okTrans.body.variant.blockers.length, 0);

  // Request supplemental zh-CN locale via support role -> attaches to EXACT SAME frozen fact_version_id & fact_hash
  const suppRes = await supportA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/supplement-locale`,
    { locale: "zh-CN" },
    "POST",
    201,
  );
  assert.equal(suppRes.body.fact_version_id, piFactVersionId);
  assert.equal(suppRes.body.fact_hash, piFactHash);
  assert.equal(suppRes.body.variants.length, 2);
  const zhPdf = suppRes.body.variants.find((v: any) => v.artifact_kind === "pdf");
  assert.equal(zhPdf.origin, "supplemental_request");
  assert.equal(zhPdf.render_status, "ready_to_render"); // Chinese reason already present!
  piZhPdfVariantId = zhPdf.id;

  // Duplicate supplemental locale rejected (409 REPORT_LOCALE_ALREADY_EXISTS)
  const dupSupp = await supportA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/supplement-locale`,
    { locale: "zh-CN" },
    "POST",
    409,
  );
  assert.equal(dupSupp.body.error.code, "REPORT_LOCALE_ALREADY_EXISTS");
});

test("T53-4 (Idempotent Render Jobs, Lease, Failure Stage Retry & QA/Publish SoD)", async () => {
  // First enqueue creates attempt 1
  const enq1 = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/render-jobs`,
    {},
    "POST",
    201,
  );
  renderJob1Id = enq1.body.job.id;
  assert.equal(enq1.body.replayed, false);
  assert.equal(enq1.body.job.attempt_no, 1);
  assert.equal(enq1.body.variant.render_status, "rendering");

  // Replaying enqueue (even with a new HTTP idempotency key) returns existing active job idempotently (200)
  const enqReplay = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/render-jobs`,
    {},
    "POST",
    200,
  );
  assert.equal(enqReplay.body.replayed, true);
  assert.equal(enqReplay.body.job.id, renderJob1Id);

  // An existing pre-086 claim remains protected and can be reacquired when it expires.
  await pool.query(
    `UPDATE report_render_jobs SET status = 'claimed', worker_id = 'legacy-renderer', claimed_at = now(),
       lease_expires_at = now() + interval '5 minutes' WHERE id = $1`, [renderJob1Id],
  );
  const legacyStillActive = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob1Id}/claim`, { worker_id: "legacy-renderer" }, "POST", 409,
  );
  assert.equal(legacyStillActive.body.error.code, "REPORT_RENDER_JOB_ACTIVE");
  await pool.query(`UPDATE report_render_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [renderJob1Id]);

  // Claim & record render failure at stage 'render'
  const firstClaim = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob1Id}/claim`,
    { worker_id: "pdf-worker-1", lease_seconds: 120 },
    "POST",
    200,
  );
  const failRes = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob1Id}/fail`,
    {
      worker_id: "pdf-worker-1",
      lease_token: firstClaim.body.lease_token,
      failure_stage: "render",
      error_code: "CHROMIUM_TIMEOUT",
      error_message: "Headless PDF render timed out after 30s",
    },
    "POST",
    200,
  );
  assert.equal(failRes.body.job.status, "failed");
  assert.equal(failRes.body.job.failure_stage, "render");
  assert.equal(failRes.body.variant.render_status, "render_failed");

  // Terminal job cannot be re-claimed (409 REPORT_RENDER_JOB_TERMINAL)
  const reclaimTerm = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob1Id}/claim`,
    { worker_id: "pdf-worker-2" },
    "POST",
    409,
  );
  assert.equal(reclaimTerm.body.error.code, "REPORT_RENDER_JOB_TERMINAL");

  // Retry enqueue creates attempt 2 cleanly
  const enq2 = await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/render-jobs`,
    {},
    "POST",
    201,
  );
  renderJob2Id = enq2.body.job.id;
  assert.equal(enq2.body.job.attempt_no, 2);

  const expiredClaim = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob2Id}/claim`,
    { worker_id: "pdf-worker-2" },
    "POST",
    200,
  );
  await pool.query(`UPDATE report_render_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [renderJob2Id]);
  const currentClaim = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob2Id}/claim`, { worker_id: "pdf-worker-2" }, "POST", 200,
  );
  assert.notEqual(currentClaim.body.lease_token, expiredClaim.body.lease_token);
  const pdfSha = sha256("rendered-en-us-pdf-v1");
  const staleCompletion = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob2Id}/complete`,
    { worker_id: "pdf-worker-2", lease_token: expiredClaim.body.lease_token, storage_object_id: piStorageObjId, sha256: pdfSha, page_count: 6 },
    "POST", 409,
  );
  assert.equal(staleCompletion.body.error.code, "STALE_QUEUE_LEASE");
  const compRes = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${renderJob2Id}/complete`,
    {
      worker_id: "pdf-worker-2",
      lease_token: currentClaim.body.lease_token,
      storage_object_id: piStorageObjId,
      sha256: pdfSha,
      page_count: 6,
    },
    "POST",
    200,
  );
  assert.equal(compRes.body.job.status, "succeeded");
  assert.equal(compRes.body.variant.render_status, "rendered");
  assert.equal(compRes.body.variant.qa_status, "pending_qa");
  assert.equal(compRes.body.variant.page_count, 6);

  // SoD: inspectorA (who requested the variant) cannot QA-approve it; an independent reviewer still needs real rendered bytes
  await inspectorA.client.fetch(
    `/staff/reports/variants/${piEnPdfVariantId}/qa-review`,
    { decision: "approve" },
    "POST",
    403,
  );
  // The manual completion fixture has a hash, but no independently generated
  // render artifact or reviewed bytes. Real release immutability is tested in T54-5.
  const missing = await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVariantId}/qa-review`,
    {decision:"approve",candidate_sha256:pdfSha},"POST",409);
  assert.equal(missing.body.error.code,"REPORT_FACTS_INCOMPLETE");
  const denied = await reviewerA.client.fetch(`/staff/reports/variants/${piEnPdfVariantId}/publish`,{},"POST",409);
  assert.equal(denied.body.error.code,"REPORT_LOCALE_QA_INCOMPLETE");
  const pending=await pool.query("SELECT published_at,published_sha256,qa_status FROM report_language_variants WHERE id=$1",[piEnPdfVariantId]);
  assert.deepEqual(pending.rows,[{published_at:null,published_sha256:null,qa_status:"pending_qa"}]);
});

test("T53-5 (061 DB-Level Immutability Triggers & SoD Check): blocks DELETE/UPDATE on frozen facts, published variants & terminal render jobs", async () => {
  await assert.rejects(
    pool.query(`DELETE FROM report_business_reports WHERE id = $1`, [piBusinessReportId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_fact_versions SET fact_hash = $2 WHERE id = $1`, [piFactVersionId, sha256("tampered")]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_language_variants SET published_at=now(),published_sha256=candidate_sha256,published_storage_object_id=candidate_storage_object_id,qa_status='qa_approved',qa_reviewed_by=$2,qa_reviewed_at=now() WHERE id = $1`, [piEnPdfVariantId,reviewerA.userId]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`UPDATE report_render_jobs SET status = 'queued' WHERE id = $1`, [renderJob1Id]),
    (err: any) => err?.code === "55000",
  );
  await assert.rejects(
    pool.query(`DELETE FROM report_render_jobs WHERE id = $1`, [renderJob2Id]),
    (err: any) => err?.code === "55000",
  );
});

test("T53-6 (RBAC, Warehouse Scope Isolation, Overview Read & Bilingual Error Codes)", async () => {
  // Overview & order list reads succeed for authorized staff in same warehouse
  const overview = await reviewerA.client.fetch(`/staff/reports/business/${piBusinessReportId}`);
  assert.equal(overview.body.fact_versions.length, 1);
  assert.equal(overview.body.variants.length, 4); // en-US (pdf+online) + zh-CN (pdf+online)
  assert.equal(overview.body.render_jobs.length, 2);

  const listRes = await reviewerA.client.fetch(`/staff/orders/${piOrderId}/business-reports`);
  assert.equal(listRes.body.business_reports.length, 1);
  assert.equal(listRes.body.business_reports[0].current_fact.fact_hash, piFactHash);

  // Cross-warehouse inspector denied even before any business reports exist on an order (P2-3)
  const emptyWhAOrderId = randomUUID();
  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at)
     VALUES ($1,$2,$3,$4,'queued',1,1000,'USD',now())`,
    [emptyWhAOrderId, custA.orgId, custA.userId, `QW53EMPTY${emptyWhAOrderId.slice(0, 5).toUpperCase()}`],
  );
  await pool.query(
    `INSERT INTO order_sla_commitments (
       order_id, batch_key, warehouse_id, estimated_workload_minutes, effective_capacity_minutes_per_day,
       safety_buffer_minutes, created_by, updated_by
     ) VALUES ($1, 'ORDER', $2, 30, 480, 15, $3, $3)`,
    [emptyWhAOrderId, whId, superAdmin.userId],
  );
  await inspectorOtherWh.client.fetch(`/staff/orders/${emptyWhAOrderId}/business-reports`, undefined, "GET", 403);

  // Unit conversion & incompatible unit rejection (P1-6): mm tolerance converts cleanly; g vs cm rejected (422)
  const mmTolRes = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: gsLineId,
      report_kind: "golden_sample_matching",
      customer_supplied_tolerances: {
        chest_width: { target: 520, plus: 5, minus: 5, unit: "mm" },
      },
    },
    "POST",
    201,
  );
  const mmChest = mmTolRes.body.fact_version.facts.inspection_results.find((r: any) => r.item_key === "chest_width");
  assert.equal(mmChest.tolerance.converted_value, 522);
  assert.equal(mmChest.tolerance.deviation, 2);
  assert.equal(mmChest.tolerance.within_customer_tolerance, true);

  const unitErr = await inspectorA.client.fetch(
    "/staff/reports/business/freeze",
    {
      order_line_id: gsLineId,
      report_kind: "golden_sample_matching",
      customer_supplied_tolerances: {
        chest_width: { target: 200, plus: 10, minus: 10, unit: "g" },
      },
    },
    "POST",
    422,
  );
  assert.equal(unitErr.body.error.code, "REPORT_MEASUREMENT_UNIT_MISMATCH");

  // Cross-warehouse inspector denied (403), customer denied (403), inspector denied supplement-locale (403)
  await inspectorOtherWh.client.fetch(`/staff/reports/business/${piBusinessReportId}`, undefined, "GET", 403);
  await custA.client.fetch(`/staff/reports/business/${piBusinessReportId}`, undefined, "GET", 403);
  await inspectorA.client.fetch(
    `/staff/reports/business/${piBusinessReportId}/supplement-locale`,
    { locale: "en-US" },
    "POST",
    403,
  );
  // Support can read & supplement, but cannot freeze facts (403)
  await supportA.client.fetch(
    "/staff/reports/business/freeze",
    { order_line_id: piLineId, report_kind: "product_inspection" },
    "POST",
    403,
  );

  // Supplemental-locale SoD (P1-5): inspectorA cannot QA-approve supportA's supplemental zh-CN variant!
  await supportA.client.fetch(`/staff/reports/variants/${piZhPdfVariantId}/render-jobs`, {}, "POST", 403);
  const zhEnqInsp = await inspectorA.client.fetch(`/staff/reports/variants/${piZhPdfVariantId}/render-jobs`, {}, "POST", 201);
  const zhClaim = await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${zhEnqInsp.body.job.id}/claim`,
    { worker_id: "pdf-worker-sod" },
    "POST",
    200,
  );
  const zhStorageObjId = randomUUID();
  await pool.query(
    `INSERT INTO storage_objects (id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose, visibility, declared_mime, size_bytes, expected_sha256, verified_sha256, status, is_immutable, variant_kind, created_by)
     VALUES ($1,'local_private','qcw-test',$2,$3,$4,'report_render_candidate','private','application/pdf',2048,$5,$5,'ready',true,'report_pdf',$4)`,
    [zhStorageObjId, `reports/w53/${zhStorageObjId}.pdf`, custA.orgId, reviewerA.userId, sha256("zh-cand")],
  );
  await inspectorA.client.fetch(
    `/staff/reports/render-jobs/${zhEnqInsp.body.job.id}/complete`,
    { worker_id: "pdf-worker-sod", lease_token: zhClaim.body.lease_token, storage_object_id: zhStorageObjId, sha256: sha256("zh-cand"), page_count: 3 },
    "POST",
    200,
  );
  // Create a custom role granting qc.qa_approve to test inspector-author SoD even when inspector holds QA permission
  const qaRoleId = randomUUID();
  await pool.query(
    `INSERT INTO rbac_roles (id, role_code, display_name_en, display_name_zh, permissions, status, is_system_preset, created_by, approved_by)
     VALUES ($1, $2, 'Temporary QA', '临时复核', ARRAY['qc.qa_approve']::text[], 'active', false, $3, $4)`,
    [qaRoleId, `tmp_qa_${qaRoleId.slice(0, 6)}`, reviewerA.userId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO staff_custom_role_assignments (user_id, role_id, warehouse_scope, assigned_by)
     VALUES ($1, $2, ARRAY[$3]::text[], $4)`,
    [inspectorA.userId, qaRoleId, whId, reviewerA.userId],
  );
  const selfSodErr = await inspectorA.client.fetch(
    `/staff/reports/variants/${piZhPdfVariantId}/qa-review`,
    { decision: "approve" },
    "POST",
    403,
  );
  assert.equal(selfSodErr.body.error.code, "REPORT_VARIANT_QA_SOD_VIOLATION");

  // Ensure en-US online_document is still independently untouched
  assert(piZhPdfVariantId && piEnOnlineVariantId);
  const enOnlineRow = overview.body.variants.find((v: any) => v.id === piEnOnlineVariantId);
  assert.equal(enOnlineRow.render_status, "pending_translation");

  // Bilingual error localization check for all Wave 53 error codes
  for (const code of [
    "REPORT_FACTS_INCOMPLETE",
    "REPORT_LOCALE_ALREADY_EXISTS",
    "REPORT_VARIANT_TRANSLATION_BLOCKED",
    "REPORT_VARIANT_IMMUTABLE",
    "REPORT_VARIANT_QA_SOD_VIOLATION",
    "REPORT_RENDER_JOB_ACTIVE",
    "REPORT_RENDER_JOB_TERMINAL",
    "REPORT_BATCH_SCOPE_MISMATCH",
    "REPORT_MEASUREMENT_UNIT_MISMATCH",
  ]) {
    assert(localizeErrorCode(code, "en-US") !== localizeErrorCode("UNKNOWN_53", "en-US"), `Missing en-US for ${code}`);
    assert(localizeErrorCode(code, "zh-CN") !== localizeErrorCode("UNKNOWN_53", "zh-CN"), `Missing zh-CN for ${code}`);
  }
});
