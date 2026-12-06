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
      [userId, `EMP46-${userId.slice(0, 6)}`, email, allowedWarehouses],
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
    [userId, orgId, recCode],
  );
  const client = new Client();
  await client.loginEmail(email);
  return { userId, orgId, email, client };
}

let adminClient: Client;
let adminUserId: string;
let reviewerClient: Client;
let reviewerUserId: string;
let inspectorAClient: Client;
let inspectorAId: string;
let inspectorBClient: Client;
let whAdminAClient: Client;
let whAdminAId: string;
let whAdminBClient: Client;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let whAId: string;
let whBId: string;
let locAPostId: string;
let locAVaultId: string;
let locACapBinId: string;
let locBPostId: string;
let compareOfferId: string;
let inspOfferId: string;
let categoryId: string;
let bagsCategoryId: string;
let compareTemplateVersionId: string;
let inspTemplateVersionId: string;

async function createCompareOrderFixture(opts?: {
  readbackVerifiedSecond?: boolean;
  categoryOverride?: "bags";
  withSlaCommitment?: boolean;
}) {
  const orderId = randomUUID();
  const publicNo = `QW46${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
  const lineId = randomUUID();
  const groupId = randomUUID();
  const exp1Id = randomUUID();
  const exp2Id = randomUUID();
  const link1Id = randomUUID();
  const link2Id = randomUUID();
  const item1Id = randomUUID();
  const item2Id = randomUUID();
  const item1Code = `S46A-${item1Id.slice(0, 5).toUpperCase()}`;
  const item2Code = `S46B-${item2Id.slice(0, 5).toUpperCase()}`;
  const pkgId = randomUUID();
  const intakeBatchId = randomUUID();
  const slaDueAt = new Date(Date.now() + 72 * 3600_000).toISOString();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, sla_due_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 5900, 'USD', now(), $5, '{"label":"W46","lines":[]}'::jsonb)`,
    [orderId, custA.orgId, custA.userId, publicNo, slaDueAt],
  );
  if (opts?.withSlaCommitment !== false) {
    await pool.query(
      `INSERT INTO order_sla_commitments (
         order_id, batch_key, warehouse_id, estimated_workload_minutes, effective_capacity_minutes_per_day,
         safety_buffer_minutes, created_by, updated_by
       ) VALUES ($1, 'ORDER', $2, 30, 480, 15, $3, $3)`,
      [orderId, whAId, adminUserId],
    );
  }

  const catId = opts?.categoryOverride === "bags" ? bagsCategoryId : categoryId;
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 2, '{"sku":"SKU-CMP-46"}'::jsonb, '{"sku_code":"SKU-CMP-46"}'::jsonb)`,
    [lineId, custA.orgId, orderId, compareOfferId, catId, compareTemplateVersionId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Supplier A","size_label":"M"}'::jsonb, true),
            ($3, $2, 2, '{"name":"Supplier B","size_label":"M"}'::jsonb, true)`,
    [exp1Id, lineId, exp2Id],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P46-${pkgId.slice(0, 7).toUpperCase()}`, custA.orgId, whAId, locAPostId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, location_id, intake_batch_id,
       identity_state, condition_state, custody_state, received_at, item_kind,
       actual_attributes, label_readback_required, label_readback_verified_at, measured_weight_g
     ) VALUES
       ($1, $2, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"size_label":"M"}'::jsonb, true, now(), 320),
       ($6, $7, $3, $4, $5, $8, 'identified', 'good', 'stored', now(), 'physical_unit', '{"size_label":"M"}'::jsonb, true, $9, 340)`,
    [
      item1Id,
      item1Code,
      custA.orgId,
      pkgId,
      locAPostId,
      item2Id,
      item2Code,
      intakeBatchId,
      opts?.readbackVerifiedSecond === false ? null : new Date().toISOString(),
    ],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now()), ($6, $2, $3, $7, $8, now())`,
    [link1Id, custA.orgId, lineId, exp1Id, item1Id, link2Id, exp2Id, item2Id],
  );
  await pool.query(
    `INSERT INTO inspection_groups (id, order_line_id, purpose) VALUES ($1, $2, 'compare')`,
    [groupId, lineId],
  );
  await pool.query(
    `INSERT INTO group_members (group_id, assignment_id, order_line_id) VALUES ($1, $2, $3), ($1, $4, $3)`,
    [groupId, link1Id, lineId, link2Id],
  );

  const taskId = randomUUID();
  await pool.query(
    `INSERT INTO inspection_tasks (
       id, order_line_id, group_id, template_version_id, state, revision, assignee_id
     ) VALUES ($1, $2, $3, $4, 'IN_PROGRESS', 1, $5)`,
    [taskId, lineId, groupId, compareTemplateVersionId, inspectorAId],
  );

  const mediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, $4, 'shot', $5, 'image/jpeg', 1024, $6, 'ready', $7)`,
    [mediaId, custA.orgId, orderId, taskId, `w46/${mediaId}.jpg`, sha256(mediaId), inspectorAId],
  );

  return { orderId, publicNo, lineId, groupId, taskId, item1Id, item2Id, item1Code, item2Code, mediaId };
}

async function createSingleItemFixture(cust = custA, whId = whAId, locId = locAPostId, weightG = 350) {
  const orderId = randomUUID();
  const publicNo = `QW46S${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const lineId = randomUUID();
  const expId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const linkId = randomUUID();
  const taskId = randomUUID();
  const itemCode = `S46G-${itemId.slice(0, 6).toUpperCase()}`;
  const slaDueAt = new Date(Date.now() + 72 * 3600_000).toISOString();

  await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, sla_due_at, submission_snapshot)
     VALUES ($1, $2, $3, $4, 'inspecting', 1, 2900, 'USD', now(), $5, '{"label":"W46S","lines":[]}'::jsonb)`,
    [orderId, cust.orgId, cust.userId, publicNo, slaDueAt],
  );
  await pool.query(
    `INSERT INTO order_sla_commitments (
       order_id, batch_key, warehouse_id, estimated_workload_minutes, effective_capacity_minutes_per_day,
       safety_buffer_minutes, created_by, updated_by
     ) VALUES ($1, 'ORDER', $2, 20, 480, 10, $3, $3)`,
    [orderId, whId, adminUserId],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, cust.orgId, orderId, inspOfferId, categoryId, inspTemplateVersionId],
  );
  await pool.query(
    `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
     VALUES ($1, $2, 1, '{"name":"Single Item"}'::jsonb, true)`,
    [expId, lineId],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P46S-${pkgId.slice(0, 6).toUpperCase()}`, cust.orgId, whId, locId, adminUserId],
  );
  await pool.query(
    `INSERT INTO warehouse_items (
       id, code, org_id, package_id, location_id, intake_batch_id,
       identity_state, condition_state, custody_state, received_at, item_kind,
       label_readback_required, label_readback_verified_at, measured_weight_g
     ) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit', true, now(), $7)`,
    [itemId, itemCode, cust.orgId, pkgId, locId, randomUUID(), weightG],
  );
  await pool.query(
    `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [linkId, cust.orgId, lineId, expId, itemId],
  );
  await pool.query(
    `INSERT INTO inspection_tasks (
       id, order_line_id, assignment_id, template_version_id, state, revision, assignee_id
     ) VALUES ($1, $2, $3, $4, 'IN_PROGRESS', 1, $5)`,
    [taskId, lineId, linkId, inspTemplateVersionId, inspectorAId],
  );

  const mediaId = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, org_id, order_id, item_id, task_id, kind, object_key, mime, size_bytes, sha256, status, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, 'label_photo', $6, 'image/jpeg', 1024, $7, 'ready', $8)`,
    [mediaId, cust.orgId, orderId, itemId, taskId, `w46g/${mediaId}.jpg`, sha256(mediaId), inspectorAId],
  );

  return { orderId, publicNo, lineId, pkgId, itemId, itemCode, taskId, mediaId };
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

  const tplRows = (
    await pool.query<{ code: string; offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT st.code, ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE tv.state = 'PUBLISHED'`,
    )
  ).rows;
  const cmpRow = tplRows.find((r) => r.code === "compare")!;
  const inspRow = tplRows.find((r) => r.code === "inspection")!;
  compareOfferId = cmpRow.offer_id;
  compareTemplateVersionId = cmpRow.template_version_id;
  inspOfferId = inspRow.offer_id;
  inspTemplateVersionId = inspRow.template_version_id;
  categoryId = inspRow.category_id;
  bagsCategoryId = (await pool.query<{ id: string }>(`SELECT id FROM categories WHERE slug = 'bags' LIMIT 1`)).rows[0]!.id;

  whAId = randomUUID();
  whBId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch, created_by)
     VALUES ($1, $3, '波次46A仓', 'Wave 46 A', 'active', true, true, true, true, $5),
            ($2, $4, '波次46B仓', 'Wave 46 B', 'active', true, true, true, true, $5)`,
    [whAId, whBId, `WH46A-${whAId.slice(0, 4)}`, `WH46B-${whBId.slice(0, 4)}`, adminUserId],
  );
  locAPostId = randomUUID();
  locAVaultId = randomUUID();
  locACapBinId = randomUUID();
  locBPostId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, max_weight_g, reserved_units, active, warehouse_id)
     VALUES
       ($1, $5, 'post_inspection', 500, NULL, 0, true, $9),
       ($2, $6, 'reference', 50, NULL, 0, true, $9),
       ($3, $7, 'post_inspection', 2, 1200, 1, true, $9),
       ($4, $8, 'post_inspection', 500, NULL, 0, true, $10)`,
    [
      locAPostId,
      locAVaultId,
      locACapBinId,
      locBPostId,
      `W46A-${locAPostId.slice(0, 4)}`,
      `GV46-${locAVaultId.slice(0, 4)}`,
      `CAP46-${locACapBinId.slice(0, 4)}`,
      `W46B-${locBPostId.slice(0, 4)}`,
      whAId,
      whBId,
    ],
  );

  const inspA = await createStaff(["inspector"], "w46-insp-a", [whAId]);
  inspectorAClient = inspA.client;
  inspectorAId = inspA.userId;
  inspectorBClient = (await createStaff(["inspector"], "w46-insp-b", [whBId])).client;
  const whA = await createStaff(["warehouse_admin", "receiver"], "w46-wha", [whAId]);
  whAdminAClient = whA.client;
  whAdminAId = whA.userId;
  whAdminBClient = (await createStaff(["warehouse_admin", "receiver"], "w46-whb", [whBId])).client;
  const rev = await createStaff(["reviewer", "warehouse_admin"], "w46-rev", null);
  reviewerClient = rev.client;
  reviewerUserId = rev.userId;

  custA = await createCustomer("w46-cust-a", "QCW46AA");
  custB = await createCustomer("w46-cust-b", "QCW46BB");
});

after(async () => {
  await pool.end();
});

test("T46-1: PAGE-H18 comparison desk readiness, cross-category guard, diff matrix, evidence & blocking assessment", async () => {
  // Missing readback on member 2 -> cannot mark comparable
  const incompleteFix = await createCompareOrderFixture({ readbackVerifiedSecond: false });
  const incompleteDesk = await inspectorAClient.fetch(`/staff/inspection-tasks/${incompleteFix.taskId}/compare`);
  assert.equal(incompleteDesk.body.is_complete_set, false);
  assert.equal(incompleteDesk.body.ready_member_count, 1);

  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${incompleteFix.taskId}/compare/assessment`,
    {
      same_lighting: true,
      same_table_surface: true,
      same_tape_calibration: true,
      same_category_verified: true,
      size_variance_mode: "same_size",
      comparability_status: "comparable",
    },
    "POST",
    409,
  );

  // Verify readback on member 2 -> now complete
  await pool.query(`UPDATE warehouse_items SET label_readback_verified_at = now() WHERE id = $1`, [incompleteFix.item2Id]);

  // Cross-category member detection blocks comparable marking (422 CROSS_CATEGORY_COMPARISON_FORBIDDEN)
  await pool.query(`UPDATE warehouse_items SET actual_attributes = '{"category_slug":"bags","size_label":"M"}'::jsonb WHERE id = $1`, [
    incompleteFix.item2Id,
  ]);
  const crossDesk = await inspectorAClient.fetch(`/staff/inspection-tasks/${incompleteFix.taskId}/compare`);
  assert.equal(crossDesk.body.cross_category_detected, true);
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${incompleteFix.taskId}/compare/assessment`,
    {
      same_lighting: true,
      same_table_surface: true,
      same_tape_calibration: true,
      same_category_verified: true,
      size_variance_mode: "same_size",
      comparability_status: "comparable",
    },
    "POST",
    422,
  );

  // Reset category to match, record authoritative is_final + non-final measurements -> verify diff matrix
  await pool.query(`UPDATE warehouse_items SET actual_attributes = '{"category_slug":"apparel","size_label":"M"}'::jsonb WHERE id = $1`, [
    incompleteFix.item2Id,
  ]);
  await pool.query(
    `INSERT INTO inspection_results (task_id, item_key, component, attempt, status, typed_value, unit, method, is_final, recorded_by)
     VALUES
       ($1, 'width', $2, 1, 'RECORDED', '51.5'::jsonb, 'cm', 'Measure laid flat without stretching', true, $4),
       ($1, 'width', $2, 2, 'RECORDED', '59.9'::jsonb, 'cm', 'Measure laid flat without stretching', false, $4),
       ($1, 'width', $3, 1, 'RECORDED', '54.0'::jsonb, 'cm', 'Measure laid flat without stretching', true, $4)`,
    [incompleteFix.taskId, incompleteFix.item1Code, incompleteFix.item2Code, inspectorAId],
  );
  const fullDesk = await inspectorAClient.fetch(`/staff/inspection-tasks/${incompleteFix.taskId}/compare`);
  assert.equal(fullDesk.body.is_complete_set, true);
  const widthDiff = fullDesk.body.diff_matrix.find((d: { item_key: string }) => d.item_key === "width");
  assert(widthDiff, "Expected width row in diff_matrix");
  assert.equal(widthDiff.values_by_member[incompleteFix.item1Code], 51.5);
  assert.equal(widthDiff.values_by_member[incompleteFix.item2Code], 54);
  assert.equal(widthDiff.spread, 2.5);

  // Side-by-side frame evidence rejects cross-order media and invalid member IDs, then accepts valid 2-member evidence
  const otherTask = await createSingleItemFixture(custA, whAId, locAPostId);
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${incompleteFix.taskId}/compare/evidence`,
    {
      media_asset_id: otherTask.mediaId,
      member_item_ids: [incompleteFix.item1Id, incompleteFix.item2Id],
      diff_summary_zh: "跨任务媒体应被拒绝",
    },
    "POST",
    422,
  );
  await inspectorAClient.fetch(
    `/staff/inspection-tasks/${incompleteFix.taskId}/compare/evidence`,
    {
      media_asset_id: incompleteFix.mediaId,
      member_item_ids: [incompleteFix.item1Id, otherTask.itemId],
      diff_summary_zh: "非同组实物应被拒绝",
    },
    "POST",
    422,
  );
  const evOk = await inspectorAClient.fetch(
    `/staff/inspection-tasks/${incompleteFix.taskId}/compare/evidence`,
    {
      media_asset_id: incompleteFix.mediaId,
      member_item_ids: [incompleteFix.item1Id, incompleteFix.item2Id],
      check_key: "width",
      diff_summary_zh: "两厂同尺码 M 同台对比，Supplier B 胸宽偏宽 2.5 cm。",
      diff_summary_en: "Supplier B measures 2.5 cm wider at chest flat width than Supplier A.",
      severity: "material_issue",
    },
    "POST",
    201,
  );
  assert.equal(evOk.body.severity, "material_issue");

  // Assessment incomparable_blocked blocks evaluateCompleteness
  await inspectorAClient.fetch(`/staff/inspection-tasks/${incompleteFix.taskId}/compare/assessment`, {
    same_lighting: true,
    same_table_surface: false,
    same_tape_calibration: true,
    same_category_verified: true,
    size_variance_mode: "blocked_incomparable",
    comparability_status: "incomparable_blocked",
    incomparability_reason: "Supplier B sample arrived damp/shrunk before acclimation.",
  });
  const compBlocked = await evaluateCompleteness(pool, {
    id: incompleteFix.taskId,
    group_id: incompleteFix.groupId,
    content: {
      checks: [
        {
          key: "chest_width",
          label: "Chest Width",
          zh: "胸宽",
          type: "number",
          unit: "cm",
          method: "flat_tape",
          required: true,
        },
      ],
      shots: [],
    },
    line_attributes: {},
    declared_fields: {},
  });
  assert.equal(compBlocked.ok, false);
  assert(compBlocked.missing.some((m) => m.code === "incomparable_blocked"));
});

test("T46-2: Golden Sample candidate -> SoD QA -> vault seal -> unpaid callout block -> active callout/reseal & DB triggers", async () => {
  const fix = await createSingleItemFixture(custA, whAId, locAPostId);

  // 1. Propose candidate
  const cand = await inspectorAClient.fetch(
    "/staff/golden-samples/candidates",
    {
      item_id: fix.itemId,
      task_id: fix.taskId,
      measurement_snapshot: { flat_width_cm: 52.0, tolerance_plus: 0.5 },
      note: "Baseline apparel unit",
    },
    "POST",
    201,
  );
  assert.equal(cand.body.state, "candidate");
  assert.equal(cand.body.custody_receivable_settled, false);

  // 2. Self-QA forbidden by SoD (403) -> Reviewer independent QA succeeds
  await inspectorAClient.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {}, "POST", 403);
  const qaOk = await reviewerClient.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {});
  assert.equal(qaOk.body.state, "qa_approved");

  // 3. Seal to reference vault -> transitions ONLY to 'sealed' (NEVER 'active' without settled contract!)
  const sealed = await whAdminAClient.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand.body.id,
    vault_location_id: locAVaultId,
    seal_code: `GS-W46-${cand.body.id.slice(0, 6).toUpperCase()}`,
    seal_photo_media_id: fix.mediaId,
  });
  assert.equal(sealed.body.state, "sealed");
  assert.equal(sealed.body.custody_receivable_settled, false);
  assert.equal(sealed.body.vault_location_id, locAVaultId);

  // Verify sealed benchmark CANNOT be called out for matching before paid custody contract
  const matchTaskFix = await createSingleItemFixture(custA, whAId, locAPostId);
  await inspectorAClient.fetch(
    `/staff/golden-samples/${cand.body.id}/callout`,
    { task_id: matchTaskFix.taskId },
    "POST",
    409,
  );

  // Verify DB immutability triggers (SQLSTATE 55000): no unpaid active jump, no delete, no hash tamper, no QA tamper
  await assert.rejects(
    pool.query(`UPDATE golden_sample_benchmarks SET state = 'active' WHERE id = $1`, [cand.body.id]),
    /settled custody contract/i,
  );
  await assert.rejects(pool.query(`DELETE FROM golden_sample_benchmarks WHERE id = $1`, [cand.body.id]), /cannot be deleted/i);
  await assert.rejects(
    pool.query(`UPDATE golden_sample_benchmarks SET archived_measurement_spec_hash = 'tamper' WHERE id = $1`, [cand.body.id]),
    /cannot be mutated/i,
  );
  await assert.rejects(
    pool.query(`UPDATE golden_sample_benchmarks SET qa_approved_by = $2 WHERE id = $1`, [cand.body.id, inspectorAId]),
    /cannot be altered/i,
  );

  // 4. Simulate TASK-228 settled custody contract activation -> now active & callable
  await pool.query(
    `UPDATE golden_sample_benchmarks
     SET custody_contract_id = 'CON-W46-001',
         custody_receivable_settled = true,
         expires_at = now() + interval '90 days',
         state = 'active'
     WHERE id = $1`,
    [cand.body.id],
  );

  // Cross-org task callout forbidden (403 FORBIDDEN)
  const crossOrgFix = await createSingleItemFixture(custB, whAId, locAPostId);
  await inspectorAClient.fetch(
    `/staff/golden-samples/${cand.body.id}/callout`,
    { task_id: crossOrgFix.taskId },
    "POST",
    403,
  );

  // Valid same-org callout succeeds & locks concurrent second callout (409 BENCHMARK_IN_USE)
  const outRes = await inspectorAClient.fetch(`/staff/golden-samples/${cand.body.id}/callout`, {
    task_id: matchTaskFix.taskId,
  });
  assert.equal(outRes.body.active_callout_task_id, matchTaskFix.taskId);
  await inspectorAClient.fetch(
    `/staff/golden-samples/${cand.body.id}/callout`,
    { task_id: fix.taskId },
    "POST",
    409,
  );

  // Reseal requires distinct seal code, restores item to vault, logs immutable callout events
  await inspectorAClient.fetch(
    `/staff/golden-samples/${cand.body.id}/reseal`,
    { reseal_code: sealed.body.seal_code },
    "POST",
    422,
  );
  const newSealCode = `GS-RESEAL-${cand.body.id.slice(0, 6).toUpperCase()}`;
  const resealed = await inspectorAClient.fetch(`/staff/golden-samples/${cand.body.id}/reseal`, {
    reseal_code: newSealCode,
    evidence_media_id: fix.mediaId,
  });
  assert.equal(resealed.body.active_callout_task_id, null);
  assert.equal(resealed.body.seal_code, newSealCode);

  // Callout audit events are strictly append-only (SQLSTATE 55000)
  await assert.rejects(
    pool.query(`DELETE FROM golden_sample_callout_events WHERE benchmark_id = $1`, [cand.body.id]),
    /cannot be updated or deleted/i,
  );
  assert.equal(localizeErrorCode("BENCHMARK_NOT_ACTIVE", "en-US").length > 0, true);
});

test("T46-3: PAGE-H20 putaway scan, idempotent repeat scan, WH-03 capacity/weight/reservation/container & UX-W08 freeze", async () => {
  const item1 = await createSingleItemFixture(custA, whAId, locAPostId, 500);
  const item2 = await createSingleItemFixture(custA, whAId, locAPostId, 500);
  const itemHeavy = await createSingleItemFixture(custA, whAId, locAPostId, 800);

  // Create container with capacity=1 & active reservation on locACapBinId (which has capacity=2, reserved_units=1, max_weight_g=1200)
  const contId = randomUUID();
  await pool.query(
    `INSERT INTO warehouse_containers (id, warehouse_id, container_code, container_type, location_id, capacity_units, occupied_units, status, created_by)
     VALUES ($1, $2, $3, 'tote', $4, 1, 0, 'active', $5)`,
    [contId, whAId, `TOTE46-${contId.slice(0, 4).toUpperCase()}`, locACapBinId, whAdminAId],
  );
  const resId = randomUUID();
  await pool.query(
    `INSERT INTO location_reservations (id, location_id, warehouse_id, reference_type, reference_id, quantity, status, reserved_by)
     VALUES ($1, $2, $3, 'qc_task', $4, 1, 'active', $5)`,
    [resId, locACapBinId, whAId, item2.taskId, whAdminAId],
  );

  // 1. Move item1 into locACapBinId (occupied becomes 1, reserved stays 1 => total 2/2) + container 1/1
  const move1 = await whAdminAClient.fetch("/staff/storage/putaway", {
    item_code: item1.itemCode,
    location_id: locACapBinId,
    container_id: contId,
  });
  assert.equal(move1.body.idempotent, false);

  // 2. Duplicate scan of item1 into same loc + same container is idempotent & writes no extra storage_events
  const beforeCnt = (await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM storage_events WHERE item_id = $1`, [item1.itemId]))
    .rows[0]!.c;
  const dup = await whAdminAClient.fetch("/staff/storage/putaway", {
    item_code: item1.itemCode,
    location_id: locACapBinId,
    container_id: contId,
  });
  assert.equal(dup.body.idempotent, true);
  const afterCnt = (await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM storage_events WHERE item_id = $1`, [item1.itemId]))
    .rows[0]!.c;
  assert.equal(afterCnt, beforeCnt);

  // 3. Container full (1/1) rejects item2 into contId -> 409 CONTAINER_CAPACITY_EXCEEDED
  await whAdminAClient.fetch(
    "/staff/storage/putaway",
    { item_id: item2.itemId, location_id: locACapBinId, container_id: contId, reservation_id: resId },
    "POST",
    409,
  );

  // 4. Without reservation_id, locACapBinId has 1 occupied + 1 reserved = 2/2 -> rejects item2 (409 LOCATION_CAPACITY_EXCEEDED)
  await whAdminAClient.fetch(
    "/staff/storage/putaway",
    { item_id: item2.itemId, location_id: locACapBinId },
    "POST",
    409,
  );

  // 5. Weight guard (500 + 800 = 1300g > 1200g) rejects heavy item even with reservation_id (409 LOCATION_WEIGHT_EXCEEDED)
  await whAdminAClient.fetch(
    "/staff/storage/putaway",
    { item_id: itemHeavy.itemId, location_id: locACapBinId, reservation_id: resId },
    "POST",
    409,
  );

  // 6. Valid reservation_id consumption moves item2 into the reserved slot cleanly (500 + 500 <= 1200g)
  const move2 = await whAdminAClient.fetch("/staff/storage/putaway", {
    item_id: item2.itemId,
    location_id: locACapBinId,
    reservation_id: resId,
  });
  assert.equal(move2.body.location_id, locACapBinId);

  // 7. Ordinary non-benchmark item rejected from Golden Sample vault ('reference' zone -> 422)
  await whAdminAClient.fetch(
    "/staff/storage/putaway",
    { item_id: itemHeavy.itemId, location_id: locAVaultId },
    "POST",
    422,
  );

  // 8. Stocktake-frozen item blocked from move (409 ITEM_FROZEN)
  const stId = randomUUID();
  await pool.query(
    `INSERT INTO stocktakes (id, scope, snapshot_at, operator_id, state)
     VALUES ($1, $2::jsonb, now(), $3, 'in_progress')`,
    [stId, JSON.stringify({ zone: "post_inspection", warehouse_id: whAId }), adminUserId],
  );
  await pool.query(
    `INSERT INTO stocktake_items (id, stocktake_id, item_id, expected_location, actual_location, revision, state)
     VALUES ($1, $2, $3, $4, NULL, 1, 'investigating')`,
    [randomUUID(), stId, itemHeavy.itemId, locAPostId],
  );
  await whAdminAClient.fetch(
    "/staff/storage/putaway",
    { item_id: itemHeavy.itemId, location_id: locAPostId },
    "POST",
    409,
  );

  // 9. Multi-unit reservation (quantity=2) decrements reserved_units & quantity 1-by-1 cleanly
  const res2LocId = randomUUID();
  await pool.query(
    `INSERT INTO storage_locations (id, code, zone, capacity, max_weight_g, reserved_units, warehouse_id, active)
     VALUES ($1, $2, 'post_inspection', 4, 5000, 2, $3, true)`,
    [res2LocId, `RES2-${res2LocId.slice(0, 6)}`, whAId],
  );
  const res2Id = randomUUID();
  await pool.query(
    `INSERT INTO location_reservations (id, location_id, warehouse_id, reference_type, reference_id, quantity, status, reserved_by)
     VALUES ($1, $2, $3, 'qc_task', 'test-multi-res', 2, 'active', $4)`,
    [res2Id, res2LocId, whAId, adminUserId],
  );
  const uResA = await createSingleItemFixture(custA, whAId, locAPostId);
  const uResB = await createSingleItemFixture(custA, whAId, locAPostId);
  await whAdminAClient.fetch("/staff/storage/putaway", { item_id: uResA.itemId, location_id: res2LocId, reservation_id: res2Id });
  const after1Res = await pool.query(`SELECT quantity, status FROM location_reservations WHERE id = $1`, [res2Id]);
  const after1Loc = await pool.query(`SELECT reserved_units FROM storage_locations WHERE id = $1`, [res2LocId]);
  assert.equal(Number(after1Res.rows[0].quantity), 1);
  assert.equal(after1Res.rows[0].status, "active");
  assert.equal(Number(after1Loc.rows[0].reserved_units), 1);

  await whAdminAClient.fetch("/staff/storage/putaway", { item_id: uResB.itemId, location_id: res2LocId, reservation_id: res2Id });
  const after2Res = await pool.query(`SELECT status FROM location_reservations WHERE id = $1`, [res2Id]);
  const after2Loc = await pool.query(`SELECT reserved_units FROM storage_locations WHERE id = $1`, [res2LocId]);
  assert.equal(after2Res.rows[0].status, "consumed");
  assert.equal(Number(after2Loc.rows[0].reserved_units), 0);

  // 10. Custody_state & zone-purpose guards (outbound blocked, quarantined blocked from post_inspection)
  const uOut = await createSingleItemFixture(custA, whAId, locAPostId);
  await pool.query(`UPDATE warehouse_items SET custody_state = 'outbound' WHERE id = $1`, [uOut.itemId]);
  await whAdminAClient.fetch("/staff/storage/putaway", { item_id: uOut.itemId, location_id: locAPostId }, "POST", 409);

  const uQuar = await createSingleItemFixture(custA, whAId, locAPostId);
  await pool.query(`UPDATE warehouse_items SET identity_state = 'quarantined' WHERE id = $1`, [uQuar.itemId]);
  await whAdminAClient.fetch("/staff/storage/putaway", { item_id: uQuar.itemId, location_id: locACapBinId }, "POST", 409);

  // 11. Cross-warehouse move blocked
  await adminClient.fetch(
    "/staff/storage/putaway",
    { item_id: item1.itemId, location_id: locBPostId },
    "POST",
    409,
  );
});

test("T46-4: LBL-01/LBL-02 7-class thermal label field print for golden_sample_benchmarks, 50-item batch, reprint & offline fallback", async () => {
  // 1. All 7 internal label categories exist
  const tpls = await adminClient.fetch("/staff/admin/label-templates");
  const catSet = new Set((tpls.body.items as Array<{ label_type: string }>).map((x) => x.label_type));
  assert.equal(catSet.size, 7);

  // 2. Propose -> QA approve -> Seal Golden Sample -> print reference_seal directly from golden_sample_benchmarks ID
  const fix = await createSingleItemFixture(custA, whAId, locAPostId);
  const cand = await inspectorAClient.fetch(
    "/staff/golden-samples/candidates",
    { item_id: fix.itemId, measurement_snapshot: { width: 52 } },
    "POST",
    201,
  );
  await reviewerClient.fetch(`/staff/golden-samples/${cand.body.id}/qa-approve`, {});
  const sealCode = `GS-LBL-${cand.body.id.slice(0, 6).toUpperCase()}`;
  await whAdminAClient.fetch("/staff/golden-samples/seal", {
    benchmark_id: cand.body.id,
    vault_location_id: locAVaultId,
    seal_code: sealCode,
    seal_photo_media_id: fix.mediaId,
  });

  const printSeal = await whAdminAClient.fetch(
    "/staff/print-jobs",
    { label_type: "reference_seal", target_ids: [cand.body.id], warehouse_id: whAId },
    "POST",
    201,
  );
  assert.equal(printSeal.body.items.length, 1);
  assert.equal(printSeal.body.items[0].entity_code, sealCode);

  // Wrong code readback fails 409; exact seal_code passes
  await whAdminAClient.fetch(
    `/staff/print-jobs/${printSeal.body.job.id}/readback`,
    { scanned_code: "WRONG-SEAL-999" },
    "POST",
    409,
  );
  const rbOk = await whAdminAClient.fetch(`/staff/print-jobs/${printSeal.body.job.id}/readback`, {
    scanned_code: sealCode,
  });
  assert.equal(rbOk.body.job.status, "readback_verified");

  // Reprint requires reason & preserves identical entity_code
  await whAdminAClient.fetch(
    `/staff/print-jobs/${printSeal.body.job.id}/reprint`,
    { reprint_reason: "X" },
    "POST",
    422,
  );
  const reprint = await whAdminAClient.fetch(
    `/staff/print-jobs/${printSeal.body.job.id}/reprint`,
    { reprint_reason: "Thermal ribbon smudged edge on first seal" },
    "POST",
    201,
  );
  assert.equal(reprint.body.items[0].entity_code, sealCode);

  // 3. 50-item batch print job + offline printer fallback
  const itemIds50: string[] = [];
  for (let i = 0; i < 50; i++) {
    const iid = randomUUID();
    itemIds50.push(iid);
    await pool.query(
      `INSERT INTO warehouse_items (
         id, code, org_id, package_id, location_id, intake_batch_id,
         identity_state, condition_state, custody_state, received_at, item_kind
       ) VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', 'stored', now(), 'physical_unit')`,
      [iid, `S46B50-${String(i).padStart(2, "0")}-${iid.slice(0, 4).toUpperCase()}`, custA.orgId, fix.pkgId, locAPostId, randomUUID()],
    );
  }
  const batchJob = await whAdminAClient.fetch(
    "/staff/print-jobs",
    {
      label_type: "item",
      target_ids: itemIds50,
      warehouse_id: whAId,
      print_mode: "local_bridge",
      allow_fallback: true,
    },
    "POST",
    201,
  );
  assert.equal(batchJob.body.items.length, 50);
  assert.equal(batchJob.body.job.effective_mode, "browser_pdf");
});

test("T46-5: Cross-warehouse 403 isolation, context/queue 200 OK, PAGE-H18/H20 route contracts & adminTabs parity", async () => {
  const fix = await createCompareOrderFixture();

  // Authorized 200 OK checks for PAGE-H18 queue & PAGE-H20 putaway workbench context
  const queueA = await inspectorAClient.fetch("/staff/compare/queue", undefined, "GET", 200);
  assert(Array.isArray(queueA.body.comparison_tasks));
  assert(queueA.body.comparison_tasks.some((t: { id: string }) => t.id === fix.taskId));
  const queueB = await inspectorBClient.fetch("/staff/compare/queue", undefined, "GET", 200);
  assert(!queueB.body.comparison_tasks.some((t: { id: string }) => t.id === fix.taskId));

  const ctxA = await whAdminAClient.fetch(`/staff/storage/putaway/context?warehouse_id=${whAId}`, undefined, "GET", 200);
  assert(Array.isArray(ctxA.body.locations));
  assert(Array.isArray(ctxA.body.stocktakes));

  // Cross-warehouse isolation holds even when order has NO order_sla_commitments row
  const noSlaFix = await createCompareOrderFixture({ withSlaCommitment: false });
  await inspectorBClient.fetch(`/staff/inspection-tasks/${noSlaFix.taskId}/compare`, undefined, "GET", 403);
  await inspectorBClient.fetch(`/staff/inspection-tasks/${fix.taskId}/compare`, undefined, "GET", 403);
  await inspectorBClient.fetch(
    `/staff/inspection-tasks/${fix.taskId}/compare/assessment`,
    {
      same_lighting: true,
      same_table_surface: true,
      same_tape_calibration: true,
      same_category_verified: true,
      size_variance_mode: "same_size",
      comparability_status: "incomparable_blocked",
      incomparability_reason: "Cross-warehouse probe",
    },
    "POST",
    403,
  );
  await inspectorBClient.fetch("/staff/golden-samples/candidates", { item_id: fix.item1Id }, "POST", 403);
  await whAdminBClient.fetch("/staff/storage/putaway/context?" + new URLSearchParams({ warehouse_id: whAId }), undefined, "GET", 403);
  await whAdminBClient.fetch(
    "/staff/storage/putaway",
    { item_id: fix.item1Id, location_id: locAPostId },
    "POST",
    403,
  );

  // PAGE-H18 / PAGE-H20 portal routes + RBAC checks
  const rCompare = resolvePortalRoute("/wh/compare");
  assert.equal(rCompare?.view, "warehouse-compare");
  assert(rCompare && canOpenStaffPage("/wh/compare", rCompare, ["inspector"]));
  assert(rCompare && !canOpenStaffPage("/wh/compare", rCompare, ["receiver"]));

  const rCompareTask = resolvePortalRoute(`/wh/compare/${fix.taskId}`);
  assert.equal(rCompareTask?.view, "warehouse-compare-task");
  assert(rCompareTask && canOpenStaffPage(`/wh/compare/${fix.taskId}`, rCompareTask, ["reviewer"]));

  const rPutaway = resolvePortalRoute("/wh/putaway");
  assert.equal(rPutaway?.view, "warehouse-putaway");
  assert(rPutaway && canOpenStaffPage("/wh/putaway", rPutaway, ["receiver"]));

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
});
