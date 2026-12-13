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
const { pool, transaction } = await import("../packages/db");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");
const { syncCompletedTicketTranslationJob } = await import("../packages/core/support-center");
const { workOnce } = await import("../packages/core/worker");

function sha256(val: string | Buffer): string {
  return createHash("sha256").update(val).digest("hex");
}

class Client {
  jar = new Map<string, string>();
  async fetchRaw(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${appOrigin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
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
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${buf.toString("utf8").slice(0, 600)})`);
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

async function createStaff(roles: string[], prefix: string, withMfa = true, scope?:string) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  if(scope)await pool.query(
    `INSERT INTO staff_profiles(user_id,employee_no,work_email,employment_status,account_security_status,allowed_warehouse_ids)
     VALUES ($1,$2,$3,'active','active',$4::text[])
     ON CONFLICT (user_id) DO UPDATE SET allowed_warehouse_ids=EXCLUDED.allowed_warehouse_ids`,
    [userId,"EMP69-"+userId.slice(0,8),email,[scope]],
  );
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { client, userId };
}

async function createCustomer(prefix: string, locale: "en-US" | "zh-CN" = "en-US") {
  const userId = randomUUID();
  const orgId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, $3, 'active')`, [userId, `Customer ${prefix}`, locale]);
  await pool.query(`INSERT INTO organizations (id, name, kind) VALUES ($1, $2, 'personal')`, [orgId, `Org ${prefix}`]);
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, orgId]);
  await pool.query(
    `INSERT INTO customer_receiving_profiles (org_id, user_id, receiving_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [orgId, userId, `RCW69${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let superAdmin: Awaited<ReturnType<typeof createStaff>>;
let support1: Awaited<ReturnType<typeof createStaff>>;
let support2: Awaited<ReturnType<typeof createStaff>>;
let receiverStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

let warehouseId: string;
let locId: string;
let legalEntityId: string;
let merchantId: string;
let offerRef: { offer_id: string; category_id: string; template_version_id: string };

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["--env-file-if-exists=.env", "scripts/migrate.mjs"],
    ["--env-file-if-exists=.env", "--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: process.env, stdio: "pipe" });
  }
  superAdmin = await createStaff(["super_admin"], "sa-232");
  support1 = await createStaff(["support"], "sup1-232");
  support2 = await createStaff(["support"], "sup2-232");
  receiverStaff = await createStaff(["receiver"], "rcv-232");
  custA = await createCustomer("custA-232", "en-US");
  custB = await createCustomer("custB-232", "zh-CN");

  warehouseId = randomUUID();
  locId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, timezone)
     VALUES ($1, 'SZ69', '深圳 69 测试仓', 'Shenzhen 69 Test Hub', 'active', 'Asia/Shanghai')`,
    [warehouseId],
  );
  await pool.query(
    `INSERT INTO storage_locations (id, warehouse_id, code, zone, active, capacity)
     VALUES ($1, $2, 'A-01-01', 'post_inspection', true, 100)`,
    [locId, warehouseId],
  );

  const existingMerchant = (
    await pool.query<{ id: string; legal_entity_id: string }>(
      `SELECT id, legal_entity_id FROM merchant_instances WHERE provider = 'stripe' AND is_primary_for_new_orders = true AND status = 'accepting_new' LIMIT 1`,
    )
  ).rows[0];
  if (existingMerchant) {
    merchantId = existingMerchant.id;
    legalEntityId = existingMerchant.legal_entity_id;
  } else {
    legalEntityId = randomUUID();
    merchantId = randomUUID();
    await pool.query(
      `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, contact_email, service_address, status)
       VALUES ($1, 'HK69', 'company', 'QC Warehouse', 'QC Warehouse Ltd', 'HK', 'finance@qcw.test', 'Hong Kong', 'active')`,
      [legalEntityId],
    );
    await pool.query(
      `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, is_primary_for_new_orders, status)
       VALUES ($1, 'STRIPE-HK-69', 'stripe', 'sandbox', $2, 'acct_test_69', 'ZA****8869', true, 'accepting_new')`,
      [merchantId, legalEntityId],
    );
  }

  const row = (
    await pool.query<{ offer_id: string; category_id: string; template_version_id: string }>(
      `SELECT ot.offer_id, ot.category_id, ot.template_version_id
       FROM offer_templates ot
       JOIN service_types st ON st.id = ot.service_type_id
       JOIN template_versions tv ON tv.id = ot.template_version_id
       WHERE st.code = 'inspection' AND tv.state = 'PUBLISHED' AND tv.template_key = 'apparel-inspection'
       LIMIT 1`,
    )
  ).rows[0]!;
  offerRef = row;
});

after(async () => {
  await pool.end();
});

async function seedOrderWithReport(orgId: string, userId: string, custodyState: "stored" | "outbound" | "disposed",
  variant: "single" | "also_stored" | "historical_link" | "amended" = "single",closed=false,existing?:{orderId:string;publicNo:string}) {
  const orderId = existing?.orderId??randomUUID();
  const lineId = randomUUID();
  const pkgId = randomUUID();
  const itemId = randomUUID();
  const samples = [{id:itemId, custodyState}];
  if(variant==="also_stored") samples.push({id:randomUUID(), custodyState:"stored"});
  const reportId = randomUUID();
  const factVerId = randomUUID();
  const releaseId = randomUUID();
  const publicNo = existing?.publicNo??`QW69${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

  if(!existing)await pool.query(
    `INSERT INTO orders (id, org_id, created_by, public_no, state, revision, price_cents, currency, paid_at, report_published_at,closed_at)
     VALUES ($1, $2, $3, $4, case when $5 then 'closed' else 'report_ready' end, 1, 5000, 'USD', now(), now(),case when $5 then now() end)`,
    [orderId, orgId, userId, publicNo,closed],
  );
  await pool.query(
    `INSERT INTO order_lines (id, org_id, order_id, offer_id, category_id, template_version_id, quantity, options, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, '{}'::jsonb)`,
    [lineId, orgId, orderId, offerRef.offer_id, offerRef.category_id, offerRef.template_version_id, samples.length],
  );
  await pool.query(
    `INSERT INTO packages (id, code, org_id, warehouse_id, location_id, received_by, received_at, state, outer_condition, unpack_status)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'stored', 'intact', 'contents_mapped')`,
    [pkgId, `P69-${pkgId.slice(0, 6).toUpperCase()}`, orgId, warehouseId, locId, superAdmin.userId],
  );
  for(const [index,sample] of samples.entries()) {
    const expId=randomUUID();
    await pool.query(
      `INSERT INTO expected_items (id, order_line_id, position, declared_fields, in_scope)
       VALUES ($1, $2, $3, $4::jsonb, true)`,
      [expId, lineId, index+1, JSON.stringify({ name: "Shirt-69" })],
    );
    await pool.query(
      `INSERT INTO warehouse_items (id, code, org_id, package_id, location_id, intake_batch_id, identity_state, condition_state, custody_state, received_at, item_kind, commission_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'identified', 'good', $7, now(), 'physical_unit', 'assigned_to_order')`,
      [sample.id, `ITM69-${sample.id.slice(0, 6).toUpperCase()}`, orgId, pkgId, locId, randomUUID(), sample.custodyState],
    );
    await pool.query(
      `INSERT INTO order_line_item_links (id, org_id, order_line_id, expected_item_id, item_id, linked_at, unlinked_at)
       VALUES ($1, $2, $3, $4, $5, now(), case when $6 then now() end)`,
      [randomUUID(), orgId, lineId, expId, sample.id, variant==="historical_link"],
    );
  }
  await pool.query(
    `INSERT INTO report_business_reports (id, org_id, order_id, order_line_id, report_kind, report_code, current_fact_version, created_by)
     VALUES ($1, $2, $3, $4, 'product_inspection', $5, $7, $6)`,
    [reportId, orgId, orderId, lineId, `RB-69-${reportId.slice(0, 6).toUpperCase()}`, superAdmin.userId,variant==="amended"?2:1],
  );
  const initialAt=variant==="amended"
    ?(await pool.query("SELECT clock_timestamp()::text AS published")).rows[0].published:null;
  const fHash = sha256(`facts:${reportId}`);
  await pool.query(
    `INSERT INTO report_fact_versions (
       id, business_report_id, org_id, fact_version, schema_version, generator_version,
       template_semantic_version, facts, fact_hash, report_locale_set, primary_report_locale, locale_set_source,
       status, superseded_at, created_by, created_at
     ) VALUES ($1, $2, $3, 1, '1.0', '1.0', '1.0', '{}'::jsonb, $4, ARRAY['en-US'], 'en-US', 'order_commercial_snapshot',
       CASE WHEN $6 THEN 'superseded' ELSE 'frozen' END, CASE WHEN $6 THEN now() END, $5, COALESCE($7::timestamptz,now()))`,
    [factVerId, reportId, orgId, fHash, superAdmin.userId,variant==="amended",initialAt],
  );
  await pool.query(
    `INSERT INTO report_publish_releases (
       id, org_id, business_report_id, fact_version_id, order_id, release_code, release_kind,
       delivered_locales, delivered_locale_key, fact_hash, bundle_sha256, published_variants_manifest, published_by, published_at, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'initial_delivery', ARRAY['en-US'], 'en-US', $7, $7, '{}'::jsonb, $8, COALESCE($9::timestamptz,now()),COALESCE($9::timestamptz,now()))`,
    [releaseId, orgId, reportId, factVerId, orderId, `REL-69-${releaseId.slice(0, 6).toUpperCase()}`, fHash, superAdmin.userId,initialAt],
  );
  // Synthetic historical pair only. W56 publishes the actual amendment and
  // supplement via review, rendition, QA and release handlers.
  if(variant==="amended") {
    const id=randomUUID(),hash=sha256("amended:"+reportId),revision=randomUUID();
    await pool.query(`INSERT INTO report_fact_versions (
        id,business_report_id,org_id,fact_version,schema_version,generator_version,template_semantic_version,
        facts,fact_hash,report_locale_set,primary_report_locale,locale_set_source,status,created_by)
      SELECT $2,business_report_id,org_id,2,schema_version,generator_version,template_semantic_version,
        facts,$3,report_locale_set,primary_report_locale,locale_set_source,'frozen',created_by
      FROM report_fact_versions WHERE id=$1`,[factVerId,revision,hash]);
    await pool.query(`INSERT INTO report_publish_releases (
        id,org_id,business_report_id,fact_version_id,order_id,release_code,release_kind,
        delivered_locales,delivered_locale_key,fact_hash,bundle_sha256,published_variants_manifest,published_by)
      SELECT $2,org_id,business_report_id,$3,order_id,$4,'amendment',
        delivered_locales,delivered_locale_key,$5,$5,published_variants_manifest,published_by
      FROM report_publish_releases WHERE id=$1`,[releaseId,id,revision,"REL-69-"+id.slice(0,8).toUpperCase(),hash]);
  }
  return { orderId, lineId, itemId, reportId, releaseId, publicNo };
}

test("T69-1 (COM18): Customer Support Center overview, pre-filled isolation, internal note leakage guard & resolve/reopen", async () => {
  const general = await custA.client.fetch(
    "/me/support/cases",
    {
      subject: "Question about multi-item pricing",
      message: "Do you inspect jacket zippers as part of standard garment inspection?",
      taxonomy_code: "presales",
    },
    "POST",
    201,
  );
  assert(general.body.public_no.startsWith("C-"));

  // Cross-tenant order_id MUST be rejected 404
  const ordB = await seedOrderWithReport(custB.orgId, custB.userId, "stored");
  await custA.client.fetch(
    "/me/support/cases",
    { subject: "Cross org poke", message: "Checking foreign order", order_id: ordB.orderId },
    "POST",
    404,
  );

  // Overview counts reflect newly opened case
  const ov = await custA.client.fetch("/me/support/overview");
  assert(ov.body.counts.open_count >= 1);
  assert(ov.body.rows.some((r: { id: string }) => r.id === general.body.id));
  assert(ov.body.categories.length >= 10);

  // Staff claims, writes STRICTLY INTERNAL secret note, saves draft, and resolves case
  const secretMarker = "INTERNAL-SECRET-MARGIN-9912";
  await support1.client.fetch(`/staff/tickets/${general.body.id}/events`, { kind: "claim", revision: 1 }, "POST", 200);
  await support1.client.fetch(
    `/staff/tickets/${general.body.id}/events`,
    { kind: "internal_note", revision: 2, body: secretMarker },
    "POST",
    200,
  );
  await support1.client.fetch(
    `/staff/support/tickets/${general.body.id}/draft`,
    { mode: "internal_note", body: "DRAFT-PRIVATE-77" },
    "PUT",
    200,
  );
  await support1.client.fetch(
    `/staff/tickets/${general.body.id}/events`,
    { kind: "resolve", revision: 3, body: "Resolved internally" },
    "POST",
    200,
  );

  // Customer view MUST NEVER leak internal note, secret marker, draft, collaborations, or staff data
  const custView = await custA.client.fetch(`/cases/${general.body.id}`);
  const serializedCust = JSON.stringify(custView.body);
  assert(!serializedCust.includes(secretMarker));
  assert(!serializedCust.includes("DRAFT-PRIVATE-77"));
  assert.equal(custView.body.events.length, 1);

  // Customer confirms resolved -> closed; then follow-up creates linked ticket without altering closed history
  const confirmed = await custA.client.fetch(
    `/cases/${general.body.id}/confirm-or-reopen`,
    { action: "confirm_resolved", revision: custView.body.revision },
    "POST",
    200,
  );
  assert.equal(confirmed.body.state, "closed");

  const followup = await custA.client.fetch(
    `/cases/${general.body.id}/confirm-or-reopen`,
    { action: "reopen", revision: confirmed.body.revision, reason: "One more zipper question" },
    "POST",
    200,
  );
  assert.equal(followup.body.follow_up_created, true);
  assert.equal(followup.body.parent_ticket_id, general.body.id);
  assert.equal((await support1.client.fetch("/staff/support/tickets/"+followup.body.id)).body.warehouse_id,null);

  const staffFollowupInbox = await support1.client.fetch("/staff/me/notifications");
  assert(
    staffFollowupInbox.body.rows.some(
      (r: { template: string; entity_id?: string }) =>
        r.template === "ticket.created" && (r.entity_id === followup.body.id || JSON.stringify(r).includes(followup.body.public_no)),
    ),
    "Support queue staff should receive ticket.created in-app notification on closed follow-up ticket",
  );
});

test("T69-2 (COM19 & COM21): Proactive staff creation, manual Email/WA logs, claim concurrency, drafts & batch assign", async () => {
  // Unknown external contact with neither org nor email rejected 422
  await support1.client.fetch(
    "/staff/support/tickets",
    { source_channel: "whatsapp_manual", subject: "Mystery caller", body: "Ping from unknown number" },
    "POST",
    422,
  );

  // Manual external email log defaults to internal_note (no auto-publish & no fake customer read receipt)
  const manualLog = await support1.client.fetch(
    "/staff/support/tickets",
    {
      source_channel: "email_manual",
      org_id: custA.orgId,
      taxonomy_code: "logistics_shipping",
      priority: "high",
      subject: "Customer emailed forwarder update",
      body: "Received external email asking about carton weight.",
      external_reference: "MSG-EXT-6901",
      actual_communicated_at_unknown: true,
      send_initial_public_reply: false,
    },
    "POST",
    201,
  );
  assert.equal(manualLog.body.visibility, "internal");
  const custSeesManual = await custA.client.fetch(`/cases/${manualLog.body.id}`);
  assert.equal(custSeesManual.body.events.length, 0);

  // Staff 3-pane workbench detail returns customer_360, drafts isolated per staff, metadata & batch assign
  await support1.client.fetch(
    `/staff/support/tickets/${manualLog.body.id}/draft`,
    { mode: "public_reply", body: "Support1 private draft" },
    "PUT",
    200,
  );
  const s1Detail = await support1.client.fetch(`/staff/support/tickets/${manualLog.body.id}`);
  assert(s1Detail.body.customer_360);
  assert.equal(s1Detail.body.draft.body, "Support1 private draft");

  const s2Detail = await support2.client.fetch(`/staff/support/tickets/${manualLog.body.id}`);
  assert.equal(s2Detail.body.draft, null);

  // Support2 cannot hijack claim already held by Support1 (409 CASE_ASSIGNED)
  await support2.client.fetch(`/staff/tickets/${manualLog.body.id}/events`, { kind: "claim", revision: s1Detail.body.revision }, "POST", 409);

  // Metadata governance update
  const metaUpd = await support1.client.fetch(
    `/staff/support/tickets/${manualLog.body.id}/metadata`,
    { revision: s1Detail.body.revision, priority: "urgent", waiting_reason: "Awaiting customer carton choice" },
    "PATCH",
    200,
  );
  assert.equal(metaUpd.body.priority, "urgent");

  // Batch assign caps at 50 (51 IDs rejected 422 SUPPORT_BATCH_LIMIT_EXCEEDED), valid assign succeeds
  const tooMany = Array.from({ length: 51 }, () => randomUUID());
  await support1.client.fetch(
    "/staff/support/tickets/batch-assign",
    { ticket_ids: tooMany, assignee_id: support2.userId },
    "POST",
    422,
  );
  const batchOk = await support1.client.fetch(
    "/staff/support/tickets/batch-assign",
    { ticket_ids: [manualLog.body.id], assignee_id: support2.userId, reason: "Shift handoff" },
    "POST",
    200,
  );
  assert.equal(batchOk.body.updated_ids.length, 1);

  // Queue & KPI overview
  const ov = await support1.client.fetch("/staff/support/overview");
  assert(ov.body.kpis.total_open >= 1);
  assert(ov.body.metric_definitions.avg_first_human_reply_minutes);
  const q = await support1.client.fetch("/staff/support/queue?q=carton");
  assert(q.body.rows.some((r: { id: string }) => r.id === manualLog.body.id));
});

test("T69-3 (I18N08 / AI12 / AI24): Bidirectional translation, manual_only AI fallback & high-risk confirmation freeze", async () => {
  const dispute = await custA.client.fetch(
    "/me/support/cases",
    {
      subject: "Chest measurement out of tolerance",
      message: "Chest shows 54cm on tag, please check tolerance and confirm $25 refund if failed.",
      taxonomy_code: "inspection_retest",
    },
    "POST",
    201,
  );
  await support1.client.fetch(`/staff/tickets/${dispute.body.id}/events`, { kind: "claim", revision: 1 }, "POST", 200);
  await support1.client.fetch(
    `/staff/tickets/${dispute.body.id}/events`,
    { kind: "internal_note", revision: 2, body: "Internal cost check only" },
    "POST",
    200,
  );

  const wb = await support1.client.fetch(`/staff/support/tickets/${dispute.body.id}`);
  const custEv = wb.body.events.find((e: { actor_type: string; kind: string }) => e.actor_type === "customer" && e.kind === "message");
  const internalEv = wb.body.events.find((e: { kind: string }) => e.kind === "internal_note");

  // Translating an internal note MUST be forbidden (409 INTERNAL_NOTE_TRANSLATION_FORBIDDEN)
  await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/events/${internalEv.id}/translate`,
    { target_locale: "en-US" },
    "POST",
    409,
  );

  // Inbound translation gracefully falls back to manual_only when AI provider unconfigured (AI24) + accepts human confirmation
  const trFallback = await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/events/${custEv.id}/translate`,
    { target_locale: "zh-CN", trigger_ai: true },
    "POST",
    200,
  );
  assert.equal(trFallback.body.translation_status, "manual_only");
  assert(trFallback.body.high_risk_flags.length >= 1);

  const trHuman = await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/events/${custEv.id}/translate`,
    {
      target_locale: "zh-CN",
      human_revised_translation: "吊牌胸围 54cm，请核实公差并如不合格确认退款 25 美元。",
      confirm_translation: true,
    },
    "POST",
    200,
  );
  assert.equal(trHuman.body.translation_status, "human_confirmed");

  // High-risk outbound reply WITHOUT confirm_high_risk is blocked (409 HIGH_RISK_REPLY_CONFIRMATION_REQUIRED)
  await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/reply-translated`,
    {
      revision: 3,
      source_body: "已核实胸围公差超标，如安排复测后仍不合格将按规则退款 25 美元。",
      source_locale: "zh-CN",
      target_locale: "en-US",
      translated_body: "Verified chest tolerance deviation; if retest confirms failure, a $25 refund will follow our policy.",
      confirm_high_risk: false,
    },
    "POST",
    409,
  );

  // Confirmed high-risk reply freezes snapshot (55000 immutable), sets first_human_reply_at & notifies customer
  const sentReply = await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/reply-translated`,
    {
      revision: 3,
      source_body: "已核实胸围公差超标，如安排复测后仍不合格将按规则退款 25 美元。",
      source_locale: "zh-CN",
      target_locale: "en-US",
      translated_body: "Verified chest tolerance deviation; if retest confirms failure, a $25 refund will follow our policy.",
      confirm_high_risk: true,
    },
    "POST",
    201,
  );
  assert.equal(sentReply.body.delivered_locale, "en-US");
  assert.equal(sentReply.body.state, "waiting_customer");

  // DB 55000 trigger blocks mutating frozen translation snapshot & revised text, and API blocks re-translating frozen row (409 INVALID_STATE)
  await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/events/${sentReply.body.event_id}/translate`,
    { target_locale: "en-US", human_revised_translation: "Attempted post-send mutation" },
    "POST",
    409,
  );
  await assert.rejects(
    () => pool.query(`UPDATE ticket_message_translations SET frozen_sent_snapshot = 'Tampered' WHERE ticket_event_id = $1`, [sentReply.body.event_id]),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () =>
      pool.query(
        `UPDATE ticket_message_translations SET human_revised_translation = 'Tampered', effective_translation = 'Tampered' WHERE ticket_event_id = $1`,
        [sentReply.body.event_id],
      ),
    (err: { code?: string }) => err.code === "55000",
  );

  // Async AI job completion hook syncs machine_translation & machine_ready status cleanly while respecting frozen/human guards
  const promptId = randomUUID();
  const instId = randomUUID();
  const modelId = randomUUID();
  const guidance = "Translate customer support message accurately between English and Chinese.";
  await pool.query(
    `INSERT INTO ai_prompt_versions (
       id, purpose_code, version, title, semantic_guidance, status, content_hash, created_by, approved_by, published_at
     ) VALUES (
       $1, 'SUPPORT_INBOUND_TRANSLATE',
       COALESCE((SELECT max(version) FROM ai_prompt_versions WHERE purpose_code = 'SUPPORT_INBOUND_TRANSLATE'), 0) + 1,
       'W69 Support Inbound Prompt', $2, 'published', $3, $4, $5, now()
     )`,
    [promptId, guidance, sha256(guidance), support1.userId, superAdmin.userId],
  );
  await pool.query(
    `INSERT INTO ai_provider_instances (id, instance_key, display_name, adapter_type, api_protocol, environment, base_url, data_region_policy, created_by)
     VALUES ($1, $2, 'Wave69 Support AI', 'openai_compatible', 'openai_responses', 'test', 'https://ai-w69.example.test/v1', 'us_only', $3)`,
    [instId, `w69-sup-${instId.slice(0, 8)}`, support1.userId],
  );
  await pool.query(
    `INSERT INTO ai_models (id, instance_id, requested_model_id, created_by) VALUES ($1, $2, 'gpt-4o-mini-w69', $3)`,
    [modelId, instId, support1.userId],
  );
  await pool.query(
    `INSERT INTO ai_purpose_routes (
       id, purpose_code, version, auto_enabled, primary_instance_id, primary_model_id,
       prompt_version_id, status, created_by, approved_by, published_at
     ) VALUES (
       $1, 'SUPPORT_INBOUND_TRANSLATE',
       COALESCE((SELECT max(version) FROM ai_purpose_routes WHERE purpose_code = 'SUPPORT_INBOUND_TRANSLATE'), 0) + 1,
       true, $2, $3, $4, 'published', $5, $6, now()
     )`,
    [randomUUID(), instId, modelId, promptId, support1.userId, superAdmin.userId],
  );
  await custA.client.fetch(
    `/cases/${dispute.body.id}/messages`,
    { revision: sentReply.body.revision ?? 4, body: "Please share updated sleeve measurements in cm." },
    "POST",
    200,
  );
  const wb2 = await support1.client.fetch(`/staff/support/tickets/${dispute.body.id}`);
  const custEv2 = wb2.body.events.find(
    (e: { actor_type: string; kind: string; body: string }) => e.actor_type === "customer" && e.kind === "message" && e.body.includes("sleeve"),
  );
  assert(custEv2?.id);
  const trPending = await support1.client.fetch(
    `/staff/support/tickets/${dispute.body.id}/events/${custEv2.id}/translate`,
    { target_locale: "zh-CN", trigger_ai: true },
    "POST",
    200,
  );
  assert.equal(trPending.body.translation_status, "pending");
  assert(trPending.body.ai_job_id);
  await pool.query(`UPDATE ai_translation_jobs SET status = 'succeeded', completed_at = now() WHERE id = $1`, [trPending.body.ai_job_id]);
  await pool.query(
    `UPDATE ai_translation_job_items SET status = 'succeeded', candidate_status = 'translated', candidate_text = $2 WHERE job_id = $1 AND field_id = 'body'`,
    [trPending.body.ai_job_id, "请提供更新后的袖长厘米实测数据。"],
  );
  await transaction((tx) => syncCompletedTicketTranslationJob(tx, trPending.body.ai_job_id));
  const syncedTr = (
    await pool.query<{ machine_translation: string | null; effective_translation: string | null; translation_status: string; cost_basis: string }>(
      `SELECT machine_translation, effective_translation, translation_status, cost_basis FROM ticket_message_translations WHERE id = $1`,
      [trPending.body.id],
    )
  ).rows[0]!;
  assert.equal(syncedTr.translation_status, "machine_ready");
  assert.equal(syncedTr.machine_translation, "请提供更新后的袖长厘米实测数据。");
  assert.equal(syncedTr.effective_translation, "请提供更新后的袖长厘米实测数据。");
  assert.equal(syncedTr.cost_basis, "unknown");

  const custInbox = await custA.client.fetch("/me/notifications");
  assert(custInbox.body.rows.some((r: { template: string }) => r.template === "ticket.reply"));
  const tMeta = (await pool.query<{ first_human_reply_at: Date | null }>(`SELECT first_human_reply_at FROM tickets WHERE id = $1`, [dispute.body.id])).rows[0]!;
  assert(tMeta.first_human_reply_at !== null);
});

test("T69-4 (COM20 / F01): Real retest collaboration, outbound limitation honesty & formal billing/refund gates", async () => {
  // 1) Stored item + published report -> reinspection_retest opens REAL report_correction_cases in reinspection_in_progress
  const inWh = await seedOrderWithReport(custA.orgId, custA.userId, "stored");
  const tStored = await custA.client.fetch(
    "/me/support/cases",
    { subject: "Chest spec dispute", message: "Please re-measure chest on stored shirt", order_id: inWh.orderId, report_id: inWh.reportId, taxonomy_code: "inspection_retest" },
    "POST",
    201,
  );
  const cStored = await superAdmin.client.fetch(
    `/staff/support/tickets/${tStored.body.id}/collaborations`,
    {
      collab_type: "reinspection_retest",
      title: "Re-measure chest width",
      instructions: "Physical warehouse re-check with independent QA sign-off.",
      assigned_role: "reviewer",
      assigned_user_id: superAdmin.userId,
    },
    "POST",
    201,
  );
  assert.equal(cStored.body.linked_entity_type, "report_correction_cases");
  assert.equal(cStored.body.status, "in_progress");
  const rcStored = (await pool.query<{ status: string }>(`SELECT status FROM report_correction_cases WHERE id = $1`, [cStored.body.linked_entity_id])).rows[0]!;
  assert.equal(rcStored.status, "reinspection_in_progress");

  // 2) Outbound item -> reinspection_retest honestly creates outbound_limitation_review + closed_with_limitations (never fakes retest)
  const outWh = await seedOrderWithReport(custA.orgId, custA.userId, "outbound");
  const tOut = await custA.client.fetch(
    "/me/support/cases",
    { subject: "Outbound shirt question", message: "Can you re-measure shipped shirt?", order_id: outWh.orderId, report_id: outWh.reportId, taxonomy_code: "inspection_retest" },
    "POST",
    201,
  );
  const cOut = await superAdmin.client.fetch(
    `/staff/support/tickets/${tOut.body.id}/collaborations`,
    {
      collab_type: "reinspection_retest",
      title: "Check if re-measure possible",
      instructions: "Check custody before scheduling retest.",
    },
    "POST",
    201,
  );
  assert.equal(cOut.body.collab_type, "outbound_limitation_review");
  const rcOut = (await pool.query<{ status: string }>(`SELECT status FROM report_correction_cases WHERE id = $1`, [cOut.body.linked_entity_id])).rows[0]!;
  assert.equal(rcOut.status, "closed_with_limitations");
  const proof = (await pool.query(`SELECT after->>'source_ticket_id' AS source, after->'scoped_item_ids' AS items,
    after->'frozen_item_ids' AS frozen FROM audit_events WHERE entity_type='report_correction_case'
    AND entity_id=$1 AND action='report_correction_opened'`, [cOut.body.linked_entity_id])).rows;
  assert.deepEqual(proof, [{ source: tOut.body.id, items: [outWh.itemId], frozen: [] }]);

  // 3) Supplemental quote opens real unpaid billing statement (never auto-marks paid)
  const quoteCollab = await support1.client.fetch(
    `/staff/support/tickets/${tStored.body.id}/collaborations`,
    {
      collab_type: "scope_supplement_quote",
      title: "Extra photography & stretch test",
      instructions: "Customer requested 5 extra measurements.",
      supplement_amount_cents: 1800,
      supplement_currency: "USD",
    },
    "POST",
    201,
  );
  assert.equal(quoteCollab.body.linked_entity_type, "billing_statements");
  const stmtState = (await pool.query<{ state: string; total_cents: number; legal_entity_id: string; merchant_instance_id: string }>(`SELECT state, total_cents, legal_entity_id, merchant_instance_id FROM billing_statements WHERE id = $1`, [quoteCollab.body.linked_entity_id])).rows[0]!;
  assert.equal(stmtState.state, "open");
  assert.equal(stmtState.total_cents, 1800);

  // Cross-tenant refund_request MUST be rejected 403 CROSS_TENANT_FORBIDDEN
  const foreignStmtId = randomUUID();
  const foreignPiId = randomUUID();
  await pool.query(
    `INSERT INTO billing_statements (id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id, total_cents, state, expires_at)
     VALUES ($1, $2, $3, 'USD', $4, $5, 1500, 'paid', now() + interval '7 days')`,
    [foreignStmtId, `ST-F69-${foreignStmtId.slice(0, 6).toUpperCase()}`, custB.orgId, stmtState.legal_entity_id, stmtState.merchant_instance_id],
  );
  await pool.query(
    `INSERT INTO billing_payment_intents (id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id, currency, amount_cents, state, provider_ref, idempotency_key)
     VALUES ($1, $2, $3, 'stripe', 'sandbox', $4, $5, 'USD', 1500, 'succeeded', $6, $7)`,
    [foreignPiId, foreignStmtId, custB.orgId, stmtState.merchant_instance_id, stmtState.legal_entity_id, `pi_f69_${foreignPiId}`, `fk:${foreignPiId}`],
  );
  await support1.client.fetch(
    `/staff/support/tickets/${tStored.body.id}/collaborations`,
    {
      collab_type: "refund_request",
      title: "Foreign tenant refund probe",
      instructions: "Must reject foreign payment intent.",
      payment_intent_id: foreignPiId,
      refund_amount_cents: 500,
    },
    "POST",
    403,
  );

  // Worker completes collaboration note without altering inventory/billing state
  const doneCollab = await superAdmin.client.fetch(
    `/staff/support/tickets/${tStored.body.id}/collaborations/${cStored.body.id}/complete`,
    { status: "completed", outcome_summary: "Uploaded calibrated chest measurement photos for QA." },
    "POST",
    200,
  );
  assert.equal(doneCollab.body.status, "completed");

  // This report-only request had no pinned item at intake. Once the real
  // visit is linked, a completion note cannot certify or silently close it.
  const admin = superAdmin.client;
  const desk = "/staff/support/tickets/" + tStored.body.id;
  const pending = (await admin.fetch(desk)).body;
  assert.equal(pending.review_result_required, true);
  assert.equal(pending.review_result_pending, true);
  assert.equal(pending.review_result_event_id, null);
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { Composer } = await import("../app/support-actions");
  const render = (data: typeof pending, zh: boolean) => renderToStaticMarkup(createElement(Composer, {
    data, actor: { id: superAdmin.userId, roles: ["super_admin"] }, refresh: () => {},
    l: (cn: string, en: string) => zh ? cn : en,
  }));
  assert.match(render(pending, true), /复检尚无正式处理结果/);
  assert.match(render(pending, false), /reinspection decision is pending/);
  assert.doesNotMatch(render(pending, false), /name="review_result"/);
  const conclusion = { source_body: "The review is final.", source_locale: "en-US", target_locale: "en-US",
    confirm_high_risk: true, review_result: true };
  const resolve = { kind: "resolve", body: "A coordination note alone cannot conclude this case." };
  const visible = async () => (await custA.client.fetch("/cases/" + tStored.body.id)).body;
  const before = await visible();
  assert.equal(before.review_result_pending, undefined);
  await admin.fetch(desk + "/reply-translated", { ...conclusion, revision: pending.revision }, "POST", 409);
  await admin.fetch("/staff/tickets/" + tStored.body.id + "/events", { ...resolve, revision: pending.revision }, "POST", 409);
  assert.deepEqual((await visible()).events, before.events);
  const progress = (await admin.fetch(desk + "/reply-translated", { ...conclusion, revision: pending.revision,
    review_result: false, source_body: "We are waiting for the warehouse review." }, "POST", 201)).body;
  assert.equal((await visible()).events.at(-1).body, progress.delivered_body_snapshot);
  await admin.fetch("/staff/tickets/" + tStored.body.id + "/events", { ...resolve, revision: progress.revision }, "POST", 409);

  // Historical fixture: the previous resolver could mark a ticket resolved
  // after a progress message. Do not create a second correction or change it.
  const old = await pool.query(
    `UPDATE tickets SET state='resolved',resolved_at=now(),revision=revision+1
       WHERE id=$1 AND revision=$2 RETURNING revision`, [tStored.body.id, progress.revision],
  );
  assert.equal(old.rowCount, 1);
  const legacy = await visible();
  assert.equal(legacy.state, "resolved");
  assert.equal(legacy.review_result_required, true);
  assert.equal(legacy.review_result_event_id, null);
  const confirmPath = "/cases/" + tStored.body.id + "/confirm-or-reopen";
  const refused = await custA.client.fetch(confirmPath, { action: "confirm_resolved", revision: legacy.revision }, "POST", 409);
  assert.equal(refused.body.error.code, "INVALID_STATE");
  assert.equal((await visible()).revision, old.rows[0].revision);
  const reopened = (await custA.client.fetch(confirmPath, {
    action: "reopen", revision: legacy.revision, reason: "Please finish the pending visit.",
  })).body;
  assert.equal(reopened.id, tStored.body.id);
  const continued = (await admin.fetch(desk)).body;
  assert.equal(continued.review_result_pending, true);
  assert.equal(continued.collaborations.filter((job: {linked_entity_type:string}) =>
    job.linked_entity_type === "report_correction_cases").length, 1);

  // A real limitation is a valid decision, not a retest. The customer still
  // needs a confirmed public result before they can close this ticket.
  const outboundDesk = "/staff/support/tickets/" + tOut.body.id;
  const ready = (await admin.fetch(outboundDesk)).body;
  assert.equal(ready.review_result_required, true);
  assert(!ready.review_result_pending);
  assert.match(render(ready, false), /name="review_result"/);
  const events = "/staff/tickets/" + tOut.body.id + "/events";
  await admin.fetch(events, { ...resolve, revision: ready.revision }, "POST", 409);
  const delivered = (await admin.fetch(outboundDesk + "/reply-translated", { ...conclusion, revision: ready.revision,
    source_body: "The sample has shipped. No physical retest took place. We can review the original photos." }, "POST", 201)).body;
  const solved = (await admin.fetch(events, { kind: "resolve", body: "Outbound limitation verified.", revision: delivered.revision })).body;
  const outCase = "/cases/" + tOut.body.id;
  assert.equal((await custA.client.fetch(outCase)).body.review_result_event_id, delivered.event_id);
  const confirmed = await custA.client.fetch(outCase + "/confirm-or-reopen", { action: "confirm_resolved", revision: solved.revision });
  assert.equal(confirmed.body.state, "closed");
  const history = (await custA.client.fetch(outCase)).body;
  assert.equal(history.review_result_event_id, delivered.event_id);
  assert.doesNotMatch(JSON.stringify(history), /reinspection_basis|Outbound limitation verified/);

  // Run worker cleanly so queued staff task notifications settle with zero errors
  await workOnce();
});

test("T69-4b (COM20): outbound decisions must cover this ticket's exact original samples across reports", async () => {
  const customer = custA.client, staff = superAdmin.client;
  const first = await seedOrderWithReport(custA.orgId, custA.userId, "outbound");
  const second = await seedOrderWithReport(custA.orgId, custA.userId, "outbound", "single", false, first);
  // A pre-existing order request whose samples have since shipped. Do not
  // change stock, author a correction decision, or bypass the visit handler.
  const id = randomUUID();
  await pool.query(
    `INSERT INTO tickets (id,public_no,org_id,order_id,category,state,subject,details)
     VALUES ($1,$2,$3,$4,'measurement_dispute','open','Review both original samples',$5)`,
    [id, "TKT-" + id.slice(0,8).toUpperCase(), custA.orgId, first.orderId,
      { after_sales_kind: "re_inspect", reinspection_item_ids: [second.itemId,first.itemId] }],
  );
  const desk = "/staff/support/tickets/" + id;
  const check = async () => (await staff.fetch(desk)).body;
  const request = async (r: typeof first) => (await staff.fetch(desk + "/collaborations", {
    collab_type: "reinspection_retest", title: "Check original storage", instructions: "Verify custody and record any limits.",
    business_report_id: r.reportId, affected_release_id: r.releaseId,
  }, "POST", 201)).body;
  const one = await request(first);
  assert.equal(one.collab_type,"outbound_limitation_review");
  const partial = await check();
  assert.equal(partial.collaborations[0].linked_state,"closed_with_limitations");
  assert.equal(partial.review_result_pending,true);
  const result = { review_result:true, confirm_high_risk:true, source_locale:"en-US", target_locale:"en-US",
    source_body:"Both original samples have shipped. We can review the existing photos but not remeasure the samples." };
  await staff.fetch(desk + "/reply-translated", {...result,revision:partial.revision}, "POST", 409);
  const two = await request(second);
  assert.equal(two.collab_type,"outbound_limitation_review");
  const complete = await check();
  assert(!complete.review_result_pending);
  const sent = (await staff.fetch(desk + "/reply-translated", {...result,revision:complete.revision}, "POST", 201)).body;
  const solved = (await staff.fetch("/staff/tickets/" + id + "/events", {
    kind:"resolve", revision:sent.revision, body:"Both limitations recorded.",
  })).body;
  const confirmed = (await customer.fetch("/cases/" + id + "/confirm-or-reopen", {
    action:"confirm_resolved", revision:solved.revision,
  })).body;
  assert.equal(confirmed.state,"closed");

  // Historical bad association: even the identical report, release and item
  // cannot donate a different ticket's immutable outbound determination.
  const other = (await customer.fetch("/me/support/cases", {
    subject:"Check the first sample separately",message:"Please verify this specific report entry.",
    order_id:first.orderId, report_id:first.reportId, item_id:first.itemId, taxonomy_code:"report_revision",
  },"POST",201)).body;
  await pool.query(
    `INSERT INTO ticket_collaborations (ticket_id,org_id,collab_type,status,title,instructions,linked_entity_type,linked_entity_id,created_by)
     SELECT $1,org_id,collab_type,'completed',title,instructions,linked_entity_type,linked_entity_id,created_by
     FROM ticket_collaborations WHERE id=$2`,[other.id,one.id],
  );
  const otherPath="/staff/support/tickets/"+other.id;
  const mislinked=(await staff.fetch(otherPath)).body;
  assert.equal(mislinked.review_result_pending,true);
  await staff.fetch(otherPath+"/reply-translated",{...result,revision:mislinked.revision},"POST",409);
  assert.equal((await customer.fetch("/cases/"+id)).body.review_result_event_id,sent.event_id);
});

test("QC-AUD-030.12: operator desk, verified parties, private drafts, versioned replies and staff photo boundaries", async () => {
  const {resolvePortalRoute,canOpenStaffPage}=await import("../packages/core/portal-routes");
  const origin=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const other=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const staff=support1.client;
  const entry="/staff/support/tickets";
  const initial={source_channel:"email_manual",subject:"Synthetic operator case",body:"Private email intake",order_id:origin.orderId};
  await staff.fetch(entry,{...initial,contact_email:"visitor@example.invalid"},"POST",409);
  await staff.fetch(entry,{...initial,org_id:custA.orgId,customer_user_id:custB.userId},"POST",403);
  await staff.fetch(entry,{...initial,org_id:custA.orgId,source_channel:"staff_proactive",body:"We will refund USD 110.00.",send_initial_public_reply:true},"POST",409);
  const created=(await staff.fetch(entry,{...initial,org_id:custA.orgId},"POST",201)).body;
  for(const suffix of ["","/"+created.id]){
    const path="/admin/support"+suffix;
    const page=resolvePortalRoute(path)!;
    assert.deepEqual(page,resolvePortalRoute("/admin/tickets"+suffix));
    assert.equal(canOpenStaffPage(path,page,["support"]),true);
    assert.equal(canOpenStaffPage(path,page,["receiver"]),false);
  }
  const path=entry+"/"+created.id;
  const record=async()=> (await staff.fetch(path)).body;
  const detail=await record();
  assert.deepEqual(detail.eligible_reports.map((r:{id:string})=>r.id),[origin.reportId]);
  await staff.fetch(path+"/collaborations",{collab_type:"report_correction",title:"Check evidence",instructions:"Check report association",
    business_report_id:other.reportId},"POST",403);
  const note={mode:"internal_note",body:"Never publish this note"};
  await support2.client.fetch(path+"/draft",note,"PUT",409);
  await staff.fetch(path+"/draft",{...note,translated_preview:"Wrong channel"},"PUT",409);
  await staff.fetch(path+"/draft",note,"PUT");
  assert.equal((await record()).draft.body,note.body);
  assert.equal((await support2.client.fetch(path)).body.draft,null);
  const {default:sharp}=await import("sharp");
  const image=async(background:string)=>sharp({create:{height:33,width:47,channels:3,background}}).png().toBuffer();
  async function send(route:string,payload:Record<string,unknown>,expectStatus:number,key=randomUUID(),client=staff){
    const form=new FormData();
    for(const [name,value] of Object.entries(payload))form.set(name,String(value));
    form.set("photo",new Blob([new Uint8Array(await image(route==="/internal-note"?"#335577":"#115500"))],{type:"image/png"}),"photo.png");
    const result=await handle(new Request(appOrigin+"/api/v1"+path+route,{method:"POST",body:form,
      headers:{origin:appOrigin,cookie:[...client.jar].map(([k,v])=>k+"="+v).join("; "),
        "x-csrf-token":client.jar.get("qcw_csrf")!,"idempotency-key":key}}),path+route);
    const ret=await result.json();
    assert.equal(result.status,expectStatus,JSON.stringify(ret));
    return ret;
  }
  const key=randomUUID(), memo={revision:detail.revision,body:note.body};
  await send("/internal-note",memo,403,randomUUID(),receiverStaff.client);
  const first=await send("/internal-note",memo,200,key);
  assert.deepEqual(await send("/internal-note",memo,200,key),first);
  const edited=await record();
  assert.equal(edited.draft,null);
  const onlyStaff=edited.events.at(-1);
  assert.equal(onlyStaff.body,note.body);
  assert.equal(onlyStaff.media_ids.length,1);
  const privateURL="/media/"+onlyStaff.media_ids[0];
  await staff.fetchRaw(privateURL);
  await custA.client.fetchRaw(privateURL,undefined,"GET",404);
  const draft={mode:"public_reply",body:"人工核实退款金额 USD 110",translated_preview:"Verified refund amount: USD 110",target_locale:"en-US"};
  await staff.fetch(path+"/draft",draft,"PUT");
  const reply={revision:edited.revision,source_body:draft.body,translated_body:draft.translated_preview,target_locale:draft.target_locale};
  await send("/reply-translated",reply,409);
  assert.equal((await record()).draft.body,draft.body);
  const quick={code:"QR.OPERATIONS.REVIEW",body_en:"We are checking this.",body_zh:"我们正在核对。",title_en:"Review",title_zh:"核对中",high_risk:true};
  await staff.fetch("/staff/support/quick-replies",quick,"POST",201);
  const versioned={revision:edited.revision,source_body:quick.body_en,target_locale:"en-US",quick_reply_code:quick.code,quick_reply_version:1};
  await staff.fetch(path+"/reply-translated",versioned,"POST",409);
  await staff.fetch("/staff/support/quick-replies",{...quick,enabled:false},"POST",201);
  await staff.fetch(path+"/reply-translated",{...versioned,confirm_high_risk:true},"POST",409);
  assert.equal((await record()).quick_replies.some((q:{code:string})=>q.code===quick.code),false);
  const confirmed={...reply,confirm_high_risk:true};
  const publicKey=randomUUID();
  const sent=await send("/reply-translated",confirmed,201,publicKey);
  assert.deepEqual(await send("/reply-translated",confirmed,201,publicKey),sent);
  const final=await record();
  assert.equal(final.draft,null);
  assert.equal(final.events.at(-1).translations[0].source_text_snapshot,draft.body);
  assert.equal(final.events.at(-1).translations[0].frozen_sent_snapshot,draft.translated_preview);
  const visible=(await custA.client.fetch("/cases/"+created.id)).body;
  assert.equal(visible.events.length,1);
  assert.equal(visible.events[0].body,draft.translated_preview);
  assert(!JSON.stringify(visible).includes(note.body));
  assert(!JSON.stringify(visible).includes(draft.body));
  const customerURL="/media/"+visible.events[0].media_ids[0];
  assert.equal((await sharp((await custA.client.fetchRaw(customerURL)).buffer).metadata()).width,47);
  await custB.client.fetchRaw(customerURL,undefined,"GET",404);
});

async function claimForMerge(id:string) {
  const staff=support1.client;
  const path="/staff/support/tickets/"+id;
  const before=(await staff.fetch(path)).body;
  await staff.fetch("/staff/tickets/"+id+"/events",{kind:"claim",revision:before.revision});
  const claimed=(await staff.fetch(path)).body;
  assert.equal(claimed.assignee_id,support1.userId);
  assert.equal(claimed.state,before.state);
  return claimed;
}

test("T69-5 (COM21): Same-org merge, cross-org merge block, controlled reopen, config governance, 55000 triggers & i18n keys", async () => {
  const a1 = await custA.client.fetch("/me/support/cases", { subject: "Primary Case", message: "Main ticket body" }, "POST", 201);
  const a2 = await custA.client.fetch("/me/support/cases", { subject: "Duplicate Case", message: "Duplicate ticket body" }, "POST", 201);
  const b1 = await custB.client.fetch("/me/support/cases", { subject: "Foreign Org Case", message: "Belongs to custB" }, "POST", 201);

  // Cross-org merge MUST fail 403 CROSS_TENANT_MERGE_FORBIDDEN
  await support1.client.fetch(
    `/staff/support/tickets/${b1.body.id}/merge`,
    { target_ticket_id: a1.body.id, reason: "Invalid cross org" },
    "POST",
    403,
  );

  const sourcePath="/staff/support/tickets/"+a2.body.id;
  const mergeRequest={target_ticket_id:a1.body.id,reason:"Customer submitted duplicate inquiry"};
  for (const client of [support1.client,superAdmin.client]) {
    const before=(await client.fetch(sourcePath)).body;
    assert.equal(before.assignee_id,null);
    assert.equal(before.state,"open");
    assert.ok(!before.duplicate_candidates.some((t:{id:string})=>t.id===a1.body.id));
    await client.fetch(sourcePath+"/merge",mergeRequest,"POST",409);
    const after=(await client.fetch(sourcePath)).body;
    assert.equal(after.revision,before.revision);
    assert.equal(after.state,"open");
    assert.equal(after.merged_into_ticket_id,null);
    assert.deepEqual(after.lifecycle_history,before.lifecycle_history);
  }
  // An owned primary is not permission for ordinary support to close a queue entry.
  await support1.client.fetch(`/staff/tickets/${a1.body.id}/events`, { kind: "claim", revision: 1 }, "POST", 200);
  assert.deepEqual((await support1.client.fetch(sourcePath)).body.duplicate_candidates,[]);
  await support1.client.fetch(sourcePath+"/merge",mergeRequest,"POST",409);
  const claimed=await claimForMerge(a2.body.id);
  assert.ok(claimed.duplicate_candidates.some((t:{id:string})=>t.id===a1.body.id));

  // Same-org merge succeeds, preserves history & blocks reopening merged duplicate (409 TICKET_REOPEN_FORBIDDEN)
  const merged = await support1.client.fetch(
    `/staff/support/tickets/${a2.body.id}/merge`,
    { target_ticket_id: a1.body.id, reason: "Customer submitted duplicate inquiry" },
    "POST",
    200,
  );
  assert.equal(merged.body.merged, true);
  const mergedCaseView = await custA.client.fetch(`/cases/${a2.body.id}`);
  assert.equal(mergedCaseView.body.merged_into_ticket_id, a1.body.id);
  await support1.client.fetch(`/staff/support/tickets/${a2.body.id}/reopen`, { reason: "Should fail on merged" }, "POST", 409);

  // Resolve and controlled-reopen non-merged primary case a1
  await support1.client.fetch(`/staff/tickets/${a1.body.id}/events`, { kind: "resolve", revision: 2, body: "Initial fix" }, "POST", 200);
  const reopened = await support1.client.fetch(`/staff/support/tickets/${a1.body.id}/reopen`, { reason: "Additional QA question" }, "POST", 200);
  assert.equal(reopened.body.state, "waiting_internal");
  assert.equal(reopened.body.reopen_count, 1);

  // Categories & Quick Replies CRUD + receiver role RBAC block
  await receiverStaff.client.fetch("/staff/support/tickets", { source_channel: "staff_proactive", org_id: custA.orgId, subject: "No perm", body: "x" }, "POST", 403);
  const qr = await support1.client.fetch(
    "/staff/support/quick-replies",
    {
      code: "QR.CUSTOM.GREETING",
      category_code: "presales",
      title_en: "Custom Greeting",
      title_zh: "自定义问候",
      body_en: "Hello {case_no}, checking now.",
      body_zh: "您好 {case_no}，正在核实。",
      variables: ["case_no"],
      high_risk: false,
    },
    "POST",
    201,
  );
  assert.equal(qr.body.version, 1);

  // 55000 append-only triggers on ticket_merge_links & ticket_lifecycle_history
  await assert.rejects(
    () => pool.query(`DELETE FROM ticket_merge_links`),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE ticket_lifecycle_history SET event_type = 'tampered'`),
    (err: { code?: string }) => err.code === "55000",
  );

  // All 10 Wave 69 bilingual error codes resolve cleanly in en-US and zh-CN
  for (const errCode of [
    "HIGH_RISK_REPLY_CONFIRMATION_REQUIRED",
    "SUPPORT_TRANSLATION_UNAVAILABLE",
    "INTERNAL_NOTE_TRANSLATION_FORBIDDEN",
    "TICKET_ALREADY_MERGED",
    "CROSS_TENANT_MERGE_FORBIDDEN",
    "TICKET_REOPEN_FORBIDDEN",
    "SUPPORT_BATCH_LIMIT_EXCEEDED",
    "ASSIGNEE_INVALID",
    "CASE_CONTACT_REQUIRED",
    "SUPPORT_OUTBOUND_RETEST_UNAVAILABLE",
  ]) {
    const en = localizeErrorCode(errCode, "en-US");
    const zh = localizeErrorCode(errCode, "zh-CN");
    assert(en && en !== errCode && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US for ${errCode}`);
    assert(zh && zh !== errCode && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN for ${errCode}`);
    assert.notEqual(en, zh, `en-US and zh-CN must differ for ${errCode}`);
  }
});

test("QC-AUD-030.05: verified context, real evidence, delivered text, customer confirmation and linked follow-up", async () => {
  const own = await seedOrderWithReport(custA.orgId, custA.userId, "stored");
  const unrelated = await seedOrderWithReport(custA.orgId, custA.userId, "stored");
  const other = await seedOrderWithReport(custB.orgId, custB.userId, "stored");
  const c = custA.client, staff = support1.client;
  const content = { subject:"Workspace report question", message:"请确认这份报告所附照片。", taxonomy_code:"report_revision" };
  const entry = "/me/support/cases";
  const choices = (await c.fetch("/me/support/overview?include_sources=1")).body.sources;
  const ownReport = choices.reports.find((r:{id:string})=>r.id===own.reportId);
  assert.equal(ownReport.order_no, own.publicNo);
  assert(!choices.reports.some((r:{id:string})=>r.id===other.reportId));
  await c.fetch(entry,{...content,item_id:other.itemId},"POST",404);
  await c.fetch(entry,{...content,order_id:unrelated.orderId,item_id:own.itemId},"POST",409);
  await c.fetch(entry,{...content,report_id:other.reportId},"POST",404);
  await c.fetch(entry,{...content,order_id:unrelated.orderId,report_id:own.reportId},"POST",409);
  await c.fetch(entry,{...content,order_id:own.orderId,category:"receipt_mismatch"},"POST",409);

  const {default:sharp} = await import("sharp");
  const png = await sharp({create:{height:37,width:43,channels:3,background:"#215696"}}).png().toBuffer();
  const key = randomUUID();
  async function submitPhoto() {
    const form = new FormData();
    for(const [k,v] of Object.entries({...content,report_id:own.reportId,item_id:own.itemId}))form.set(k,v);
    form.set("photo",new Blob([new Uint8Array(png)],{type:"image/png"}),"inspection.png");
    const res=await handle(new Request(appOrigin+"/api/v1"+entry,{
      method:"POST",body:form,
      headers:{origin:appOrigin,cookie:[...c.jar].map(([k,v])=>k+"="+v).join("; "),
        "x-csrf-token":c.jar.get("qcw_csrf")!,"idempotency-key":key},
    }),entry);
    assert.equal(res.status,201);
    return res.json();
  }
  const created=await submitPhoto();
  assert.deepEqual(await submitPhoto(),created);
  const api="/cases/"+created.id;
  const events="/staff/tickets/"+created.id+"/events";
  const detail=(await c.fetch(api+"?order="+own.publicNo)).body;
  assert.equal(detail.order_number,own.publicNo);
  assert.equal(detail.source.report_code,ownReport.report_code);
  const code=(await pool.query("select code from warehouse_items where id=$1",[own.itemId])).rows[0].code;
  assert.equal(detail.source.item_code,code);
  const focus="/me/support/overview?include_sources=1&source_item="+code+"&source_order="+own.publicNo+"&source_report="+own.reportId;
  const prefilled=(await c.fetch(focus)).body.sources;
  assert.equal(prefilled.order.id,own.orderId);
  assert.equal(prefilled.item.item_id,own.itemId);
  assert.equal(prefilled.reports[0].id,own.reportId);
  assert.doesNotMatch(JSON.stringify((await custB.client.fetch(focus)).body.sources),new RegExp(code+"|"+own.publicNo));
  assert.equal((await staff.fetch("/staff/support/tickets/"+created.id)).body.source.item_code,code);
  assert.equal((await c.fetch("/me/support/overview?q="+created.public_no+"&category=report_revision")).body.rows[0].id,created.id);
  assert.deepEqual((await c.fetch("/me/support/overview?q="+created.public_no+"&category=logistics_shipping")).body.rows,[]);
  assert.equal(detail.events.length,1);
  assert.equal(detail.events[0].original_locale,"zh-CN");
  assert.equal(detail.events[0].body,content.message);
  const photo="/media/"+detail.events[0].media_ids[0];
  const proof=await c.fetchRaw(photo);
  assert.equal((await sharp(proof.buffer).metadata()).width,43);
  await custB.client.fetchRaw(photo,undefined,"GET",404);
  await custB.client.fetch(api,undefined,"GET",404);
  await c.fetch(api+"?order="+unrelated.publicNo,undefined,"GET",404);
  const claimed=(await staff.fetch(events,{kind:"claim",revision:detail.revision})).body;
  async function assertPublishedTeam(en:string,zh:string) {
    const [current,overview,history]=await Promise.all([
      c.fetch(api),c.fetch("/me/support/overview?q="+created.public_no),c.fetch("/me/cases?q="+created.public_no),
    ]);
    for(const row of [current.body,overview.body.rows[0],history.body.rows[0]]) {
      assert.equal(row.id,created.id);
      assert.equal(row.handling_team,en);assert.equal(row.handling_team_zh,zh);
      assert.equal(row.support_team,undefined);assert.equal(row.assignee_id,undefined);
      assert.doesNotMatch(JSON.stringify(row),/qc_qa|super_admin|sup1-232/);
    }
  }
  await assertPublishedTeam("Quality team","质检与复核");
  const routed=(await staff.fetch("/staff/support/tickets/"+created.id+"/metadata",{
    revision:claimed.revision,support_team:"super_admin",
  },"PATCH")).body;
  assert.equal(routed.support_team,"super_admin");
  await assertPublishedTeam("Operations","运营管理");
  const note=(await staff.fetch(events,{kind:"internal_note",revision:routed.revision,body:"Staff-only fixture note."})).body;
  const delivered="请回复确认相关照片编号。";
  await staff.fetch("/staff/support/tickets/"+created.id+"/reply-translated",{
    revision:note.revision,source_body:"Private English rendering source only.",source_locale:"en-US",
    translated_body:delivered,target_locale:"zh-CN",confirm_high_risk:true,
  },"POST",201);
  const incoming=(await c.fetch(api)).body;
  assert.equal(incoming.state,"waiting_customer");
  assert.equal(incoming.events.at(-1).body,delivered);
  assert.equal(incoming.events.at(-1).delivered_locale,"zh-CN");
  const list=(await c.fetch("/me/support/overview?state=waiting_customer&q="+created.public_no)).body;
  assert.equal(list.rows[0].latest_message,delivered);
  assert.doesNotMatch(JSON.stringify([list,incoming]),/Staff-only fixture|Private English rendering|source_text_snapshot|translation_confirmed_by/);
  const replied=(await c.fetch(api+"/messages",{revision:incoming.revision,body:"Photo A, please."})).body;
  assert.equal(replied.state,"waiting_internal");
  assert.equal(incoming.review_result_required,true);
  assert.equal(incoming.review_result_event_id,null);
  await staff.fetch(events,{kind:"resolve",revision:replied.revision,body:"Internal only."},"POST",409);
  const resultRoute="/staff/support/tickets/"+created.id+"/reply-translated";
  const firstResult=(await staff.fetch(resultRoute,{
    revision:replied.revision,source_body:"Photo A shows the label from the original inspection.",source_locale:"en-US",
    translated_body:"原检验照片 A 显示了所附标签。",target_locale:"zh-CN",confirm_high_risk:true,review_result:true,
  },"POST",201)).body;
  const resolved=(await staff.fetch(events,{kind:"resolve",revision:firstResult.revision,body:"Internal case conclusion."})).body;
  const confirm=api+"/confirm-or-reopen";
  await custB.client.fetch(confirm,{action:"reopen",revision:resolved.revision,reason:"Wrong organization"},"POST",404);
  const reopened=(await c.fetch(confirm,{action:"reopen",revision:resolved.revision,reason:"请再看一下第一张照片。"})).body;
  assert.equal(reopened.id,created.id);
  assert.equal(reopened.state,"waiting_internal");
  await c.fetch(confirm,{action:"confirm_resolved",revision:resolved.revision},"POST",409);
  await staff.fetch(events,{kind:"resolve",revision:reopened.revision,body:"Previous reply only."},"POST",409);
  const secondResult=(await staff.fetch(resultRoute,{
    revision:reopened.revision,source_body:"The label on photo A confirms size M. No retest was performed.",source_locale:"en-US",
    translated_body:"复核照片 A，标签尺码为 M。本次只核对原图，未进行实物复测。",target_locale:"zh-CN",confirm_high_risk:true,review_result:true,
  },"POST",201)).body;
  const reviewed=(await staff.fetch(events,{kind:"resolve",revision:secondResult.revision,body:"Private second review."})).body;
  const closed=(await c.fetch(confirm,{action:"confirm_resolved",revision:reviewed.revision})).body;
  const again={action:"reopen",revision:closed.revision,reason:"New question about a second photograph."};
  const followKey=randomUUID();
  const next=(await c.fetch(confirm,again,"POST",200,followKey)).body;
  assert.deepEqual((await c.fetch(confirm,again,"POST",200,followKey)).body,next);
  assert.notEqual(next.id,created.id);
  const parent=(await c.fetch(api)).body,child=(await c.fetch("/cases/"+next.id)).body;
  assert.equal(parent.state,"closed");
  assert.equal(parent.review_result_event_id,secondResult.event_id);
  assert.equal(parent.events.at(-1).body,secondResult.delivered_body_snapshot);
  assert.doesNotMatch(JSON.stringify(parent),/Private second review|Internal case conclusion|The label on photo A/);
  assert.equal(child.review_result_event_id,null);
  assert.equal(parent.related_cases.filter((row:{id:string})=>row.id===next.id).length,1);
  assert.equal(child.related_cases[0].id,created.id);
  assert.equal(child.source.report_code,ownReport.report_code);
  assert.equal(child.source.item_code,code);
  assert.equal(child.events[0].body,again.reason);
  // This historical unversioned inquiry is not an authorization to retest,
  // either directly or via an editorial correction and a later promotion.
  assert.equal(child.source.report_release.intent,null);
  const route="/staff/support/tickets/"+next.id;
  const operator=superAdmin.client;
  assert.equal((await operator.fetch(route)).body.follow_up_requires_reinspection_approval,true);
  const action={title:"Review original photos",instructions:"Check only the written evidence."};
  await operator.fetch(route+"/collaborations",{...action,collab_type:"reinspection_retest"},"POST",409);
  const editorial=(await operator.fetch(route+"/collaborations",{
    ...action,collab_type:"report_correction",correction_kind:"editorial_errata",
  },"POST",201)).body;
  const visit="/staff/reports/corrections/"+editorial.linked_entity_id+"/reinspection/start";
  assert.equal((await operator.fetch(visit,{},"POST",409)).body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  await custB.client.fetch("/cases/"+next.id,undefined,"GET",404);
});

async function followClosedCase(ticket:{id:string;revision:number},overrides:Record<string,unknown>,result?:string) {
  const c=custA.client;
  let revision=ticket.revision;
  if(result) {
    const path="/staff/support/tickets/"+ticket.id+"/reply-translated";
    const delivered=(await superAdmin.client.fetch(path,{
      revision,source_body:result,source_locale:"en-US",target_locale:"en-US",confirm_high_risk:true,review_result:true,
    },"POST",201)).body;
    revision=delivered.revision;
    const visible=(await c.fetch("/cases/"+ticket.id)).body;
    assert.equal(visible.review_result_event_id,delivered.event_id);
    assert.equal(visible.events.at(-1).body,result);
  }
  const resolve=(await superAdmin.client.fetch("/staff/tickets/"+ticket.id+"/events",{
    kind:"resolve",revision,body:"Review is complete.",
  })).body;
  const confirm="/cases/"+ticket.id+"/confirm-or-reopen";
  const closed=(await c.fetch(confirm,{action:"confirm_resolved",revision:resolve.revision})).body;
  const input={action:"reopen",revision:closed.revision,reason:"A further question about this same request.",...overrides};
  await custB.client.fetch(confirm,input,"POST",404);
  const key=randomUUID();
  const child=(await c.fetch(confirm,input,"POST",200,key)).body;
  assert.deepEqual((await c.fetch(confirm,input,"POST",200,key)).body,child);
  assert.notEqual(child.id,ticket.id);
  assert.equal((await c.fetch("/cases/"+ticket.id)).body.state,"closed");
  await custB.client.fetch("/cases/"+child.id,undefined,"GET",404);
  return child;
}

test("QC-AUD-030.05: new follow-ups use the enabled exact category, not a sibling or a hardcoded queue", async () => {
  const c=custA.client, operator=support1.client, categories="/staff/support/categories";
  const first={code:"followup_fit",legacy_category:"measurement_dispute",name_en:"Fit question",name_zh:"尺码咨询",
    default_team:"warehouse_ops",default_priority:"normal",response_sla_minutes:95,enabled:true};
  const current={...first,default_team:"qc_qa",default_priority:"urgent",response_sla_minutes:37};
  const issue={taxonomy_code:first.code,subject:"Confirm jacket size",message:"Which size was recorded?"};
  const staffView=async(id:string)=>(await operator.fetch("/staff/support/tickets/"+id)).body;
  const customerView=async(id:string)=>(await c.fetch("/cases/"+id)).body;
  const verify=async(id:string,team:string,priority:string,sla:number,label:string,zh:string)=>{
    const record=await staffView(id);
    assert.equal(record.support_team,team);
    assert.equal(record.priority,priority);
    assert.equal(record.taxonomy_code,first.code);
    assert.equal(record.category,first.legacy_category);
    assert.equal(Math.round((Date.parse(record.next_action_at)-Date.parse(record.created_at))/60000),sla);
    const customer=await customerView(id);
    assert.equal(customer.handling_team,label);
    assert.equal(customer.handling_team_zh,zh);
    assert.equal(customer.next_action_at,record.next_action_at);
    assert(!("support_team" in customer));
    const list=(await c.fetch("/me/support/overview?q="+record.public_no)).body;
    assert.equal(list.rows.find((r:{id:string})=>r.id===id).handling_team,label);
    return record;
  };

  await receiverStaff.client.fetch(categories,first,"POST",403);
  await c.fetch(categories,first,"POST",403);
  await operator.fetch(categories,first,"POST",201);
  const original=(await c.fetch("/me/support/cases",issue,"POST",201)).body;
  await verify(original.id,"warehouse_ops","normal",95,"Warehouse operations","仓储运营");
  await operator.fetch(categories,current,"POST",201);

  // Reopening the same resolved ticket is not creating a new case.
  const fixed=(await superAdmin.client.fetch("/staff/tickets/"+original.id+"/events",{
    kind:"resolve",revision:original.revision,body:"The size was M.",
  })).body;
  const same=(await c.fetch("/cases/"+original.id+"/confirm-or-reopen",{
    action:"reopen",revision:fixed.revision,reason:"Could you check the original label?",
  })).body;
  assert.equal(same.id,original.id);
  const retained=await staffView(same.id);
  assert.equal(retained.support_team,first.default_team);
  assert.equal(retained.priority,first.default_priority);
  assert.equal(retained.reopen_count,1);

  const child=await followClosedCase(same,{support_team:"finance",priority:"low",taxonomy_code:"inspection_retest"});
  const routed=await verify(child.id,"qc_qa","urgent",37,"Quality team","质检与复核");
  assert.equal(routed.state,"waiting_internal");
  const parent=await staffView(original.id);
  assert.equal(parent.state,"closed");
  assert.equal(parent.support_team,first.default_team);
  assert.equal(parent.priority,first.default_priority);
  await c.fetch("/staff/support/tickets/"+child.id,undefined,"GET",403);

  // While disabled, original history remains actionable. Other live
  // measurement_dispute categories and the disabled defaults cannot take over.
  await operator.fetch(categories,{...first,enabled:false},"POST",201);
  await c.fetch("/me/support/cases",issue,"POST",404);
  const historical=await followClosedCase(routed,{});
  await verify(historical.id,"qc_qa","urgent",720,"Quality team","质检与复核");
  await operator.fetch(categories,{...first,legacy_category:"payment_refund"},"POST",201);
  const changed=await followClosedCase(await staffView(historical.id),{});
  const baseline=await verify(changed.id,"qc_qa","urgent",720,"Quality team","质检与复核");

  const {supportIssueLabel}=await import("../app/customer-support");
  const {followUpChanges}=await import("../app/support-operator");
  const history=(await c.fetch("/me/support/overview?q="+changed.public_no)).body;
  const row=history.rows.find((r:{id:string})=>r.id===changed.id);
  assert.equal(supportIssueLabel(row,history.history_categories,false),"Inspection results");
  assert.equal(supportIssueLabel(row,history.history_categories,true),"质检异议");
  assert.equal(supportIssueLabel(row,[first],false),first.name_en);
  assert.equal(supportIssueLabel(row,[first],true),first.name_zh);

  // The form displays local minutes. Editing a note must not move either
  // server deadline or accept a new definition for the old taxonomy code.
  const api="/staff/support/tickets/"+changed.id+"/metadata",admin=superAdmin.client;
  const due="2031-07-18T06:23:46.123Z",next="2031-07-18T06:15:39.745Z";
  const planned=(await admin.fetch(api,{
    revision:baseline.revision,next_action_at:due,next_follow_up_at:next,
  },"PATCH")).body;
  const localMinute=(value:string)=>{
    const dt=new Date(value);
    return new Date(dt.getTime()-dt.getTimezoneOffset()*60000).toISOString().slice(0,16);
  };
  const form=new FormData();
  for(const [key,value] of Object.entries({team:planned.support_team,priority:planned.priority,category:"",escalation:"",
    reason:planned.waiting_reason??"",due:localMinute(due),next:localMinute(next)}))form.set(key,value);
  assert.deepEqual(followUpChanges(planned,form),{});
  form.set("reason","Review the original inspection");
  const changes=followUpChanges(planned,form);
  assert.deepEqual(changes,{waiting_reason:"Review the original inspection"});
  const patch={revision:planned.revision,...changes};
  await c.fetch(api,patch,"PATCH",403);
  await receiverStaff.client.fetch(api,patch,"PATCH",403);
  await operator.fetch(api,patch,"PATCH",409);
  const saved=(await admin.fetch(api,patch,"PATCH")).body;
  const oldClient=(await admin.fetch(api,{
    revision:saved.revision,taxonomy_code:first.code,waiting_reason:"Review original label",
  },"PATCH")).body;
  for(const record of [saved,oldClient,await staffView(changed.id)]){
    assert.equal(record.taxonomy_code,first.code);
    assert.equal(record.category,first.legacy_category);
    assert.equal(record.next_action_at,due);
    assert.equal(record.next_follow_up_at,next);
  }
  assert.equal(oldClient.waiting_reason,"Review original label");

  await operator.fetch(categories,{...first,enabled:false},"POST",201);
  const disabled=(await admin.fetch(api,{
    revision:oldClient.revision,taxonomy_code:first.code,waiting_reason:"Review disabled history",
  },"PATCH")).body;
  assert.equal(disabled.category,first.legacy_category);
  assert.equal(disabled.next_action_at,due);
  form.set("reason",disabled.waiting_reason);
  form.set("category","billing_refund");
  form.set("next","");
  const deliberate=followUpChanges(disabled,form);
  assert.deepEqual(deliberate,{taxonomy_code:"billing_refund",next_follow_up_at:null});
  const reclassified=(await admin.fetch(api,{revision:disabled.revision,...deliberate},"PATCH")).body;
  assert.equal(reclassified.category,"payment_refund");
  assert.equal(reclassified.taxonomy_code,"billing_refund");
  assert.equal(reclassified.next_action_at,due);
  assert.equal(reclassified.next_follow_up_at,null);
  await admin.fetch(api,{revision:reclassified.revision,taxonomy_code:first.code},"PATCH",404);
});

test("COM21: merge only a live duplicate of the same review, preserving its history and primary result gate", async () => {
  const c=custA.client, staff=support1.client, admin=superAdmin.client;
  const pair=await seedOrderWithReport(custA.orgId,custA.userId,"stored","amended");
  const sibling=await seedOrderWithReport(custA.orgId,custA.userId,"stored","single",false,pair);
  const report=(await c.fetch("/me/business-reports/"+pair.reportId)).body;
  const review={
    subject:"Check my sleeve photo", message:"Please verify this sleeve from the original photo only.",
    taxonomy_code:"report_revision", order_id:pair.orderId, report_id:pair.reportId, item_id:pair.itemId,
    report_review_intent:"evidence_only", affected_release_id:report.review_release.release_id,
  };
  const create=async(overrides:Record<string,unknown>={})=>
    (await c.fetch("/me/support/cases",{...review,...overrides},"POST",201)).body;
  const source=await create(), primary=await create({subject:"Duplicate question about the same photo"});
  const old=await create({affected_release_id:pair.releaseId});
  const other=await create({item_id:sibling.itemId,report_id:sibling.reportId,affected_release_id:sibling.releaseId});
  const physical=await create({report_review_intent:"reinspection_request",taxonomy_code:"inspection_retest",
    message:"Please remeasure this sample in the warehouse."});
  // Sharing a queue and category after a routing edit must not erase the original intent.
  const routed=(await admin.fetch("/staff/support/tickets/"+physical.id+"/metadata",{
    revision:physical.revision,taxonomy_code:review.taxonomy_code,
  },"PATCH")).body;
  assert.equal(routed.taxonomy_code,review.taxonomy_code);
  const plain=await create({report_id:undefined,report_review_intent:undefined,affected_release_id:undefined});
  const work=(id:string)=>"/staff/support/tickets/"+id;
  const read=async(id:string)=>(await c.fetch("/cases/"+id)).body;
  const candidates=async(id:string,client=staff)=>
    (await client.fetch(work(id))).body.duplicate_candidates.map((t:{id:string})=>t.id);
  const dedupe=(id:string)=>({target_ticket_id:id,reason:"Same customer request and original photograph."});
  const deny=async(from:string,to:string,client=staff)=>{
    assert.ok(!(await candidates(from,client)).includes(to));
    const denied=await client.fetch(work(from)+"/merge",dedupe(to),"POST",409);
    assert.equal(denied.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  };

  await staff.fetch("/staff/tickets/"+source.id+"/events",{kind:"claim",revision:source.revision});
  const original=await read(source.id);
  assert.deepEqual(await candidates(source.id),[primary.id]);
  for(const incorrect of [old,other,physical,plain]) await deny(source.id,incorrect.id);
  await claimForMerge(plain.id);
  await deny(plain.id,source.id);
  await deny(source.id,primary.id,support2.client);
  assert.deepEqual(await read(source.id),original);

  // A once-valid selection can become terminal before staff submit the form.
  const prior=await claimForMerge((await create()).id);
  assert.ok((await candidates(source.id)).includes(prior.id));
  const delivered=(await admin.fetch(work(prior.id)+"/reply-translated",{
    revision:prior.revision,source_body:"We verified the original photo; it shows a 61 cm sleeve. No retest took place.",
    source_locale:"en-US",target_locale:"en-US",confirm_high_risk:true,review_result:true,
  },"POST",201)).body;
  const solved=(await admin.fetch("/staff/tickets/"+prior.id+"/events",{
    kind:"resolve",revision:delivered.revision,body:"Verified the requested evidence.",
  })).body;
  await deny(source.id,prior.id);
  await c.fetch("/cases/"+prior.id+"/confirm-or-reopen",{action:"confirm_resolved",revision:solved.revision});
  const closed=await read(prior.id);
  await deny(source.id,prior.id);
  await deny(prior.id,primary.id);
  assert.deepEqual(await read(prior.id),closed);

  const jobs=work(source.id)+"/collaborations";
  const job=(await staff.fetch(jobs,{collab_type:"general_internal",title:"Verify original photo",
    instructions:"Check the source before merging.",assigned_user_id:support1.userId},"POST",201)).body;
  await deny(source.id,primary.id);
  await staff.fetch(jobs+"/"+job.id+"/complete",{status:"completed",outcome_summary:"Verified same original photo."});
  assert.deepEqual(await candidates(source.id),[primary.id]);
  const key=randomUUID();
  const merge=async()=>(await staff.fetch(work(source.id)+"/merge",dedupe(primary.id),"POST",200,key)).body;
  const [merged,again]=await Promise.all([merge(),merge()]);
  assert.deepEqual(merged,again);
  assert.equal(merged.merged,true);
  const duplicate=await read(source.id), kept=await read(primary.id);
  assert.equal(duplicate.state,"closed");
  assert.equal(duplicate.related_cases.find((t:{relation:string})=>t.relation==="primary").id,primary.id);
  assert.deepEqual(duplicate.events,original.events);
  assert.equal(kept.state,"open");
  assert.equal(kept.assigned,true);
  assert.equal(kept.events.length,1);
  const handoff=(await staff.fetch(work(primary.id))).body;
  assert.equal(handoff.assignee_id,support1.userId);
  assert.equal(handoff.revision,primary.revision+1);
  const assigned=handoff.lifecycle_history.filter((h:{event_type:string})=>h.event_type==="staff_assign");
  assert.equal(assigned.length,1);
  assert.equal(assigned[0].from_assignee_id,null);
  assert.equal(assigned[0].to_assignee_id,support1.userId);
  assert.equal(kept.review_result_required,true);
  assert.equal(kept.review_result_event_id,null);
  await admin.fetch("/staff/tickets/"+primary.id+"/events",{
    kind:"resolve",revision:kept.revision,body:"Internal merge note is not a result.",
  },"POST",409);
  const history=(await staff.fetch(work(source.id))).body;
  assert.equal(history.collaborations.find((j:{id:string})=>j.id===job.id).status,"completed");
  assert.equal(history.lifecycle_history.filter((h:{event_type:string})=>h.event_type==="merged_into").length,1);
  const successor=await create();
  await deny(primary.id,successor.id);
  const follow=await followClosedCase(kept,{},"We checked the original photo: 61 cm. No retest was performed.");
  assert.equal((await read(primary.id)).state,"closed");
  assert.equal((await read(source.id)).merged_into_ticket_id,primary.id);
  await claimForMerge(follow.id);
  await deny(follow.id,successor.id);
});

test("COM21: dedicated decisions and unknown business scopes cannot be closed by a duplicate merge", async () => {
  const c=custA.client, staff=support1.client;
  const work=(id:string)=>"/staff/support/tickets/"+id;
  const verifySeparate=async(first:string,second:string)=>{
    assert.notEqual(first,second);
    await claimForMerge(first);
    await claimForMerge(second);
    for(const [from,to] of [[first,second],[second,first]]) {
      const original=(await staff.fetch(work(from))).body;
      assert.ok(!original.duplicate_candidates.some((row:{id:string})=>row.id===to));
      const denied=await staff.fetch(work(from)+"/merge",{
        target_ticket_id:to,reason:"Checking duplicate eligibility.",
      },"POST",409);
      assert.equal(denied.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
      const current=(await staff.fetch(work(from))).body;
      assert.equal(current.merged_into_ticket_id,null);
      assert.equal(current.revision,original.revision);
      assert.equal(current.state,original.state);
      assert.deepEqual(current.lifecycle_history,original.lifecycle_history);
    }
  };
  const claim=async()=>photoPost(c,"/me/intake-claims",{
    tracking_no:"QCW69"+randomUUID().slice(0,8).toUpperCase(),carrier_code:"zto",
  });
  const a=await claim(), b=await claim();
  const ownership=async(id:string)=>(await c.fetch("/cases/"+id)).body.ownership_review;
  const first=await ownership(a.id), second=await ownership(b.id);
  assert.notEqual(first.proof_id,second.proof_id);
  await verifySeparate(a.id,b.id);
  assert.deepEqual(await ownership(a.id),first);
  assert.deepEqual(await ownership(b.id),second);

  const order=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const instruction=async(body:string)=>
    (await c.fetch("/orders/"+order.orderId+"/inspection-instructions",{body},"POST",201)).body;
  const sleeve=await instruction("请确认袖口的缝线。"),zip=await instruction("请确认拉链的缝线。");
  assert.notEqual(sleeve.instruction_id,zip.instruction_id);
  await verifySeparate(sleeve.id,zip.id);
  assert.equal((await c.fetch("/cases/"+sleeve.id)).body.order_instruction.decision,null);

  // Isolated historical intake and legacy records, not a new intake or a decision.
  const historical=async(details:Record<string,unknown>)=>{
    const id=randomUUID();
    await pool.query(`INSERT INTO tickets(id,public_no,org_id,order_id,category,state,subject,details)
      VALUES($1,$2,$3,$4,'receipt_mismatch','waiting_customer','Check the parcel',$5)`,
      [id,"C-69-"+id.slice(0,8),custA.orgId,order.orderId,details]);
    return id;
  };
  const late=()=>historical({late_comparison_parcel:true,package_id:randomUUID(),scope_revision_id:randomUUID()});
  await verifySeparate(await late(),await late());
  const ordinary=await historical({});
  await verifySeparate(ordinary,await historical({proof_id:first.proof_id}));
  await verifySeparate(ordinary,await historical({unmapped_case_id:randomUUID()}));
});

test("COM21: an incident's ticket link protects both merge directions even when historical details are empty", async () => {
  const order=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const incident=randomUUID(),linked=randomUUID(),ordinary=randomUUID(),duplicate=randomUUID();
  // Mirror W77's persisted shape. The tickets differ only by their relational link.
  for (const id of [linked,ordinary,duplicate]) {
    await pool.query(`INSERT INTO tickets(id,public_no,org_id,order_id,category,state,subject,details)
      VALUES($1,$2,$3,$4,'damage_or_loss','open','Check the damaged sample','{}'::jsonb)`,
      [id,"C-69-"+id.slice(0,8),custA.orgId,order.orderId]);
  }
  await pool.query(`INSERT INTO incident_cases(id,item_id,ticket_id,evidence,state,resolution)
    VALUES($1,$2,$3,'{}'::jsonb,'open','{}'::jsonb)`,[incident,order.itemId,linked]);
  const staff=support1.client,work=(id:string)=>"/staff/support/tickets/"+id;
  const read=async(id:string)=>(await staff.fetch(work(id))).body;
  const merge=(from:string,to:string,status:number)=>staff.fetch(work(from)+"/merge",{
    target_ticket_id:to,reason:"Same damaged sample inquiry.",
  },"POST",status);
  assert.equal((await read(ordinary)).assignee_id,null);
  await merge(duplicate,ordinary,409);
  await claimForMerge(linked);
  await claimForMerge(ordinary);
  await claimForMerge(duplicate);
  const original=await read(linked);
  assert.equal(original.incident.id,incident);
  assert.deepEqual(original.duplicate_candidates,[]);
  assert.deepEqual((await read(ordinary)).duplicate_candidates.map((t:{id:string})=>t.id),[duplicate]);
  for (const [from,to] of [[linked,ordinary],[ordinary,linked]]) {
    assert.equal((await merge(from,to,409)).body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  }
  await merge(duplicate,ordinary,200);
  const after=await read(linked),primary=await read(ordinary);
  assert.deepEqual(after.incident,original.incident);
  assert.deepEqual(after.lifecycle_history,original.lifecycle_history);
  assert.equal(after.state,"open");
  assert.equal(after.revision,original.revision);
  assert.equal(after.merged_into_ticket_id,null);
  assert.equal(primary.assignee_id,support1.userId);
  assert.equal(primary.state,"open");
  assert.equal(primary.merged_children.length,1);
  assert.equal(primary.merged_children[0].id,duplicate);
});

test("COM21: a merge preserves an existing primary owner and inherits the source owner, not the supervising admin", async () => {
  const c=custA.client, admin=superAdmin.client;
  const create=async(owner?:Client)=>{
    const t=(await c.fetch("/me/support/cases",{subject:"Same shipping question",message:"Please check my shipping date."},"POST",201)).body;
    if(owner)await owner.fetch("/staff/tickets/"+t.id+"/events",{revision:t.revision,kind:"claim"});
    return "/staff/support/tickets/"+t.id;
  };
  for(const owner of [undefined,support2.client]){
    const source=await create(support1.client),primary=await create(owner);
    const before=(await admin.fetch(primary)).body;
    await admin.fetch(source+"/merge",{target_ticket_id:before.id,reason:"Same shipping question confirmed."});
    const after=(await admin.fetch(primary)).body;
    assert.equal(after.assignee_id,owner?support2.userId:support1.userId);
    assert.equal(after.revision,before.revision+(owner?0:1));
    assert.equal(after.state,before.state);
    assert.equal(after.lifecycle_history.filter((h:{event_type:string})=>h.event_type==="staff_assign").length,owner?0:1);
  }
});

test("COM21: order reinspection merges compare the original sample set, not today's entire order", async () => {
  const first=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const c=custA.client, staff=support1.client;
  const request=async()=>(await c.fetch("/orders/"+first.orderId+"/after-sales",{
    resolution_type:"re_inspect",reason:"Please review my original stored samples.",
  },"POST",201)).body.ticket_id;
  const from=await request(), primary=await request();
  await seedOrderWithReport(custA.orgId,custA.userId,"stored","single",false,first);
  const expanded=await request();
  const work="/staff/support/tickets/"+from;
  await claimForMerge(from);
  await claimForMerge(expanded);
  const view=(await staff.fetch(work)).body;
  assert.deepEqual(view.duplicate_candidates.map((r:{id:string})=>r.id),[primary]);
  const reason="Repeated request for the same stored sample.";
  await staff.fetch(work+"/merge",{target_ticket_id:expanded,reason},"POST",409);
  await staff.fetch("/staff/support/tickets/"+expanded+"/merge",{target_ticket_id:primary,reason},"POST",409);
  await staff.fetch(work+"/merge",{target_ticket_id:primary,reason},"POST",200);
  assert.equal((await c.fetch("/cases/"+from)).body.merged_into_ticket_id,primary);
  assert.equal((await c.fetch("/cases/"+expanded)).body.state,"open");
});

test("QC-AUD-030.05: only a delivered public result in this review round permits confirmation",async()=>{
  const own=await seedOrderWithReport(custA.orgId,custA.userId,"outbound");
  const c=custA.client,staff=support1.client;
  const report=(await c.fetch("/me/business-reports/"+own.reportId)).body;
  const request={subject:"Review a report photo",message:"Please check the original photo of the label.",
    taxonomy_code:"report_revision",order_id:own.orderId,report_id:own.reportId,item_id:own.itemId,
    report_review_intent:"evidence_only",affected_release_id:report.review_release.release_id};
  const ticket=(await c.fetch("/me/support/cases",request,"POST",201)).body;
  const other=(await c.fetch("/me/support/cases",request,"POST",201)).body;
  const api="/cases/"+ticket.id,events="/staff/tickets/"+ticket.id+"/events";
  const work="/staff/support/tickets/"+ticket.id,post=work+"/reply-translated",confirm=api+"/confirm-or-reopen";
  const read=async()=>(await c.fetch(api)).body;
  const noticeCount=async()=>Number((await pool.query(
    "SELECT count(*) FROM notification_masters WHERE event_type='ticket.reply' AND entity_id=$1",[ticket.id])).rows[0].count);
  const resolve={kind:"resolve",body:"Internal review note, not customer-facing."};
  const result={review_result:true,confirm_high_risk:true,source_locale:"zh-CN",target_locale:"en-US",
    source_body:"核对原图，标签显示 M。实物已出库，无法复测。",translated_body:"The photo shows size M. The sample has shipped and cannot be retested."};
  const plain=(await c.fetch("/me/support/cases",{subject:request.subject,message:request.message,taxonomy_code:request.taxonomy_code},"POST",201)).body;
  assert.equal((await c.fetch("/cases/"+plain.id)).body.review_result_required,undefined);
  await superAdmin.client.fetch("/staff/support/tickets/"+plain.id+"/reply-translated",{...result,revision:plain.revision},"POST",409);
  const claimed=(await staff.fetch(events,{kind:"claim",revision:ticket.revision})).body;
  const privateNote=(await staff.fetch(events,{kind:"internal_note",body:resolve.body,revision:claimed.revision})).body;
  const message={...result,revision:privateNote.revision};
  await c.fetch(post,message,"POST",403);
  await receiverStaff.client.fetch(post,message,"POST",403);
  await support2.client.fetch(post,message,"POST",409);
  await staff.fetch(post,{...message,confirm_high_risk:false},"POST",409);
  await staff.fetch(post,{...message,reply_by:"2031-01-01T00:00:00Z"},"POST",409);
  await staff.fetch(events,{...resolve,revision:privateNote.revision,review_result:true},"POST",409);
  await c.fetch(confirm,{action:"confirm_resolved",revision:privateNote.revision},"POST",409);
  assert.equal((await read()).events.length,1);
  assert.equal(await noticeCount(),0);

  const key=randomUUID();
  const send=async()=>(await staff.fetch(post,message,"POST",201,key)).body;
  const [first,replay]=await Promise.all([send(),send()]);
  assert.deepEqual(first,replay);
  const visible=await read();
  assert.equal(visible.review_result_event_id,first.event_id);
  assert.equal(visible.events.length,2);
  assert.equal(visible.events.at(-1).body,result.translated_body);
  assert.equal(await noticeCount(),1);
  assert.doesNotMatch(JSON.stringify(visible),/核对原图|Internal review note|source_text_snapshot/);
  await custB.client.fetch(api,undefined,"GET",404);
  await superAdmin.client.fetch("/staff/tickets/"+other.id+"/events",{
    ...resolve,revision:other.revision,review_result_event_id:first.event_id,
  },"POST",409);

  // A customer addition, an ordinary staff question and a staff reopen
  // without a new customer message must each invalidate the earlier result.
  const more=(await c.fetch(api+"/messages",{revision:first.revision,body:"Which side of the label?"})).body;
  assert.equal((await read()).review_result_event_id,null);
  await staff.fetch(events,{...resolve,revision:first.revision},"POST",409);
  await staff.fetch(events,{...resolve,revision:more.revision},"POST",409);
  const next=(await staff.fetch(post,{...result,revision:more.revision},"POST",201)).body;
  const query=(await staff.fetch(post,{revision:next.revision,source_body:"Which image do you mean?",
    source_locale:"en-US",target_locale:"en-US",confirm_high_risk:true},"POST",201)).body;
  assert.equal((await read()).review_result_event_id,null);
  await staff.fetch(events,{...resolve,revision:query.revision},"POST",409);
  const reply=(await staff.fetch(post,{...result,revision:query.revision},"POST",201)).body;
  const solved=(await staff.fetch(events,{...resolve,revision:reply.revision})).body;
  const reopened=(await staff.fetch(work+"/reopen",{reason:"Double-check the item number."})).body;
  assert.equal((await read()).review_result_event_id,null);
  await staff.fetch(events,{...resolve,revision:reopened.revision},"POST",409);
  await c.fetch(confirm,{action:"confirm_resolved",revision:solved.revision},"POST",409);

  const form=new FormData();
  for(const [key,value] of Object.entries({...result,revision:reopened.revision}))form.set(key,String(value));
  const {default:sharp}=await import("sharp");
  const image=await sharp({create:{height:41,width:49,channels:3,background:"#427963"}}).png().toBuffer();
  form.append("photo",new Blob([new Uint8Array(image)],{type:"image/png"}),"photo.png");
  const res=await handle(new Request(appOrigin+"/api/v1"+post,{method:"POST",body:form,headers:{
    origin:appOrigin,cookie:[...staff.jar].map(([k,v])=>k+"="+v).join("; "),
    "x-csrf-token":staff.jar.get("qcw_csrf")!,"idempotency-key":randomUUID(),
  }}),post);
  assert.equal(res.status,201);
  const final=await res.json();
  assert.notEqual(final.event_id,reply.event_id);
  const prepared=await read();
  assert.equal(prepared.review_result_event_id,final.event_id);
  assert.equal(prepared.events.at(-1).media_ids.length,1);
  const finalResolved=(await staff.fetch(events,{...resolve,revision:final.revision})).body;
  const close={action:"confirm_resolved",revision:finalResolved.revision};
  await custB.client.fetch(confirm,close,"POST",404);
  const confirmKey=randomUUID();
  const complete=async()=>(await c.fetch(confirm,close,"POST",200,confirmKey)).body;
  const [closed,again]=await Promise.all([complete(),complete()]);
  assert.deepEqual(closed,again);
  assert.equal(closed.state,"closed");
  assert.equal((await read()).review_result_event_id,final.event_id);
  const history=(await staff.fetch(work)).body.lifecycle_history;
  for(const action of ["staff_resolve","customer_confirmed_closed"]){
    const events=history.filter((h:{event_type:string})=>h.event_type===action);
    assert.equal(events.at(-1).details.review_result_event_id,final.event_id);
    if(action==="customer_confirmed_closed")assert.equal(events.length,1);
  }
});

test("QC-AUD-030.05: an item can link its own selected release, not a sibling line or an inferred amendment",async()=>{
  const pair=await seedOrderWithReport(custA.orgId,custA.userId,"stored","amended");
  const sibling=await seedOrderWithReport(custA.orgId,custA.userId,"stored","single",false,pair);
  const c=custA.client;
  const code="ITM69-"+pair.itemId.slice(0,6).toUpperCase();
  const path="/me/support/overview?include_sources=1&source_item="+encodeURIComponent(code);
  const entries=(await c.fetch(path)).body.sources;
  assert.equal(entries.item.item_id,pair.itemId);
  assert.deepEqual(entries.reports.map((r:{id:string})=>r.id),[pair.reportId]);
  assert.deepEqual((await custB.client.fetch(path)).body.sources.reports,[]);
  const detail=(await c.fetch("/me/business-reports/"+entries.reports[0].id)).body;
  assert.equal(detail.review_release.fact_version,2);
  assert.equal(detail.review_items[0].item_id,pair.itemId);
  assert.equal(detail.review_items[0].can_request_reinspection,true);
  const cases="/me/support/cases";
  const generic={subject:"Question about this piece",message:"Can you check this piece?",order_id:pair.orderId,item_id:pair.itemId};
  const inquiry=(await c.fetch(cases,generic,"POST",201)).body;
  assert.equal((await c.fetch("/cases/"+inquiry.id)).body.source.item_code,code);
  await c.fetch(cases,{...generic,report_id:pair.reportId},"POST",409);
  const selected={...generic,report_id:pair.reportId,taxonomy_code:"inspection_retest",
    affected_release_id:detail.review_release.release_id,report_review_intent:"reinspection_request"};
  await c.fetch(cases,{...selected,item_id:sibling.itemId},"POST",409);
  await c.fetch(cases,{...selected,affected_release_id:pair.releaseId},"POST",409);
  const original=(await c.fetch(cases,selected,"POST",201)).body;
  const otherWarehouse=randomUUID();
  await pool.query(`INSERT INTO warehouses (id,warehouse_code,name_zh,name_en,status,timezone)
    VALUES ($1,'BJ69','北京69测试仓','Beijing 69 Test Hub','active','Asia/Shanghai')`,[otherWarehouse]);
  const next=await followClosedCase(original,{report_review_intent:"evidence_only",affected_release_id:pair.releaseId,
    item_id:sibling.itemId,warehouse_id:otherWarehouse},"Version 2 covers this sample. No new physical work was authorized.");
  const preserved=(await c.fetch("/cases/"+next.id)).body.source;
  assert.equal(preserved.item_code,code);
  assert.deepEqual(preserved.report_release,{fact_version:2,release_code:detail.review_release.release_code,intent:"reinspection_request"});
  const operator=(await superAdmin.client.fetch("/staff/support/tickets/"+next.id)).body;
  assert.equal(operator.follow_up_requires_reinspection_approval,false);
  assert.deepEqual(operator.eligible_reports.map((r:{affected_release_id:string})=>r.affected_release_id),[detail.review_release.release_id]);
  assert(!("review_context" in operator));
  assert.equal(operator.warehouse_id,warehouseId);
  assert.equal(operator.warehouse_id,(await superAdmin.client.fetch("/staff/support/tickets/"+original.id)).body.warehouse_id);
  const local=await createStaff(["receiver"],"local69",true,warehouseId);
  const outside=await createStaff(["receiver"],"outside69",true,otherWarehouse);
  const work="/staff/support/tickets/"+next.id+"/collaborations";
  const job=(await superAdmin.client.fetch(work,{collab_type:"warehouse_verification",assigned_role:"receiver",
    title:"Check original handover",instructions:"Check only the linked warehouse's intake records."},"POST",201)).body;
  const finish=work+"/"+job.id+"/complete",outcome={status:"completed",outcome_summary:"Original intake checked."};
  await support1.client.fetch(finish,outcome,"POST",403);
  assert.equal((await outside.client.fetch(finish,outcome,"POST",403)).body.error.code,"WAREHOUSE_SCOPE_DENIED");
  assert.equal((await local.client.fetch(finish,outcome,"POST",200)).body.completed_by,local.userId);
});

test("QC-AUD-030.05: shipment support only follows an owned handover and its actual items",async()=>{
  // Historical shipping fixtures only. Ticket creation, authorization and reads use normal handlers.
  const shipped=await seedOrderWithReport(custA.orgId,custA.userId,"outbound");
  const other=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const batch=randomUUID(),shipment=randomUUID(),pending=randomUUID();
  const tracking="SFW69"+shipment.slice(0,8).toUpperCase();
  await pool.query(`INSERT INTO dispatch_batches(id,org_id,destination_snapshot,action,revision,state)
    VALUES ($1,$2,'{"recipient":"Private recipient 69"}','to_forwarder',1,'shipped')`,[batch,custA.orgId]);
  await pool.query(`INSERT INTO dispatch_batch_items(batch_id,item_id,org_id) VALUES ($1,$2,$3)`,
    [batch,shipped.itemId,custA.orgId]);
  await pool.query(`INSERT INTO shipments(id,batch_id,weight_g,state,packed_media_ids,handed_by,carrier_code,tracking_norm,shipped_at)
    VALUES ($1,$2,800,'shipped','{}',$3,'sf',$4,now()),($5,$2,300,'packed','{}',null,null,null,null)`,
    [shipment,batch,superAdmin.userId,tracking,pending]);
  await pool.query("INSERT INTO shipment_items(shipment_id,batch_id,item_id) VALUES ($1,$2,$3)",[shipment,batch,shipped.itemId]);
  const c=custA.client, path="/me/support/cases";
  const query="/me/support/overview?include_sources=1&source_shipment=";
  const context=(await c.fetch(query+shipment)).body.sources;
  assert.equal(context.shipment.tracking_norm,tracking);
  assert.equal((await c.fetch(query+pending)).body.sources.shipment,undefined);
  assert.equal((await custB.client.fetch(query+shipment)).body.sources.shipment,undefined);
  const input={subject:"Where is my shipment?",message:"Please check the carrier handover.",taxonomy_code:"logistics_shipping",shipment_id:shipment};
  await custB.client.fetch(path,input,"POST",404);
  await c.fetch(path,{...input,shipment_id:pending},"POST",404);
  await c.fetch(path,{...input,item_id:other.itemId},"POST",409);
  await c.fetch(path,{...input,order_id:other.orderId},"POST",409);
  const created=(await c.fetch(path,{...input,item_id:shipped.itemId},"POST",201)).body;
  const record=(await c.fetch("/cases/"+created.id)).body;
  assert.equal(record.order_number,shipped.publicNo);
  assert.equal(record.source.shipment.id,shipment);
  assert.equal(record.source.shipment.tracking_norm,tracking);
  assert.equal((await support1.client.fetch("/staff/support/tickets/"+created.id)).body.source.shipment.id,shipment);
  assert.doesNotMatch(JSON.stringify([context,record]),/Private recipient 69|destination_snapshot|handed_by/);

  // Do not manufacture a custody change in SQL. Receive the very same carrier
  // return with its own uploaded evidence, then retry both real staff paths.
  const report="/me/business-reports/"+shipped.reportId;
  const beforeReturn=(await c.fetch(report)).body.review_items[0];
  assert.equal(beforeReturn.custody,"outbound");
  assert.equal(beforeReturn.can_request_reinspection,false);
  const review={subject:"Check evidence",message:"Please explain this report from the existing photos.",
    order_id:shipped.orderId,report_id:shipped.reportId,affected_release_id:shipped.releaseId,
    item_id:shipped.itemId,taxonomy_code:"report_revision",report_review_intent:"evidence_only"};
  await c.fetch(path,{...review,report_review_intent:"reinspection_request",taxonomy_code:"inspection_retest"},"POST",409);
  const ticket=(await c.fetch(path,review,"POST",201)).body;
  const prior=(await c.fetch(path,review,"POST",201)).body;
  const next=await followClosedCase(prior,{report_review_intent:"reinspection_request",
    affected_release_id:other.releaseId,report_id:other.reportId,item_id:other.itemId},
    "The carrier received this item. Only the published photos can be reviewed; physical retesting is unavailable.");
  const staff=superAdmin.client;
  const media=await photoPost(staff,"/staff/media",{kind:"intake_open"});
  await staff.fetch("/staff/shipments/"+shipment+"/return-received",{
    revision:1,item_ids:[shipped.itemId],location_id:locId,evidence_ids:[media.id],
    responsibility:"pending_review",return_reason:"Forwarder rejected the original carton.",
  },"POST",200);
  const afterReturn=(await c.fetch(report)).body.review_items[0];
  assert.equal(afterReturn.item_id,shipped.itemId);
  assert.equal(afterReturn.custody,"in_warehouse");
  assert.equal(afterReturn.can_request_reinspection,true);
  const customerSource=(await c.fetch("/cases/"+ticket.id)).body.source;
  const employeeSource=(await staff.fetch("/staff/support/tickets/"+ticket.id)).body.source;
  assert.equal(customerSource.report_release.intent,"evidence_only");
  assert.equal(customerSource.report_release.release_code,(await c.fetch(report)).body.review_release.release_code);
  assert.deepEqual(employeeSource.report_release,customerSource.report_release);
  assert.doesNotMatch(JSON.stringify(customerSource.report_release),new RegExp(shipped.releaseId+"|"+shipped.itemId));
  const followContext=(await staff.fetch("/staff/support/tickets/"+next.id)).body;
  assert.deepEqual((await c.fetch("/cases/"+next.id)).body.source,customerSource);
  assert.deepEqual(followContext.source,customerSource);
  assert.equal(followContext.follow_up_requires_reinspection_approval,true);
  assert.equal(followContext.taxonomy_code,"report_revision");
  assert.equal(followContext.support_team,"qc_qa");
  assert.equal(followContext.priority,"high");
  assert.equal((Date.parse(followContext.next_action_at)-Date.parse(followContext.created_at))/60000,480);
  assert.equal((await c.fetch("/cases/"+next.id)).body.handling_team,"Quality team");
  assert.deepEqual(followContext.eligible_reports.map((r:{affected_release_id:string})=>r.affected_release_id),[shipped.releaseId]);
  const actions="/staff/support/tickets/"+ticket.id+"/collaborations";
  const collab={collab_type:"report_correction",title:"Check sleeve",instructions:"Review the existing photos only."};
  for(const escalation of [{collab_type:"reinspection_retest"},{correction_kind:"reinspection_required"}]) {
    const childDenied=await staff.fetch("/staff/support/tickets/"+next.id+"/collaborations",{...collab,...escalation},"POST",409);
    assert.equal(childDenied.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
    const denied=await staff.fetch(actions,{...collab,...escalation},"POST",409);
    assert.equal(denied.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  }
  const correction=(await staff.fetch(actions,{...collab,correction_kind:"editorial_errata"},"POST",201)).body;
  const start="/staff/reports/corrections/"+correction.linked_entity_id+"/reinspection/start";
  assert.equal((await staff.fetch(start,{},"POST",409)).body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  assert.equal((await pool.query("select status from report_correction_cases where id=$1",[correction.linked_entity_id])).rows[0].status,"open");
});

test("QC-AUD-030.04: physical re-inspection requires the customer's active sample custody, not just publication",async()=>{
  const c=custA.client;
  const preview=(id:string)=>`/orders/${id}/refund-preview`;
  const sales=(id:string)=>`/orders/${id}/after-sales`;
  const request={resolution_type:"re_inspect",reason:"Please check the sleeve on the sample still in storage."};
  const ledger=async()=> (await pool.query(`select
      (select count(*) from refunds) refunds,(select count(*) from payments) payments,
      (select count(*) from receivable_obligations) charges`)).rows[0];
  const initial=await ledger();
  for(const [custody,variant,state,count] of [
    ["outbound","single","fully_outbound",1],
    ["stored","historical_link","unknown",0],
    ["disposed","single","unavailable",1],
  ] as const) {
    const {orderId}=await seedOrderWithReport(custA.orgId,custA.userId,custody,variant);
    const {stage}=(await c.fetch(preview(orderId))).body;
    assert.equal(stage.stage,"report_published");
    assert.equal(stage.refund_rate_pct,0);
    assert.equal(stage.can_request_reinspection,false);
    assert.deepEqual(stage.reinspection_scope,{state,available:0,total:count});
    assert.doesNotMatch(stage.policy_summary,/re-inspection .*available/i);
    const denied=await c.fetch(sales(orderId),request,"POST",409);
    assert.equal(denied.body.error.code,"REINSPECT_UNAVAILABLE");
    const legacy=await c.fetch(sales(orderId),{kind:"re_inspect",reason:request.reason},"POST",409);
    assert.equal(legacy.body.error.code,"REINSPECT_UNAVAILABLE");
    assert.equal((await pool.query("select id from tickets where order_id=$1",[orderId])).rowCount,0);
  }
  for(const [variant,state] of [["single","fully_outbound"],["also_stored","partial"]] as const) {
    const closed=await seedOrderWithReport(custA.orgId,custA.userId,"outbound",variant,true);
    const {stage}=(await c.fetch(preview(closed.orderId))).body;
    assert.equal(stage.state,"closed");
    assert.equal(stage.reinspection_scope.state,state);
    assert.equal(stage.can_request_reinspection,false);
    await c.fetch(sales(closed.orderId),request,"POST",409);
  }
  const {orderId,itemId:shippedId}=await seedOrderWithReport(custA.orgId,custA.userId,"outbound","also_stored");
  await custB.client.fetch(preview(orderId),undefined,"GET",404);
  await custB.client.fetch(sales(orderId),request,"POST",404);
  const {stage}=(await c.fetch(preview(orderId))).body;
  assert.equal(stage.can_request_reinspection,true);
  assert.deepEqual(stage.reinspection_scope,{state:"partial",available:1,total:2});
  const {rows:stored}=await pool.query<{id:string}>(`select w.id from warehouse_items w
    join order_line_item_links a on a.item_id=w.id and a.unlinked_at is null
    join order_lines l on a.order_line_id=l.id
    where l.order_id=$1 and w.custody_state='stored'`,[orderId]);
  assert.equal(stored.length,1);
  const storedId=stored[0].id;

  // Two real connections: a warehouse change and an unlink must conflict with the ticket's
  // FOR SHARE through the samples view. Neither transaction changes stock for this check.
  const {requestOrderAfterSales}=await import("../packages/core/operations");
  const creator=await pool.connect(),warehouse=await pool.connect();
  const review=()=>requestOrderAfterSales(creator,{id:custA.userId,kind:"customer",org:custA.orgId,roles:[]},
    orderId,{kind:"re_inspect",reason:request.reason});
  try {
    await creator.query("begin");
    await review();
    for(const sql of [
      "select id from warehouse_items where id=$1 for no key update nowait",
      "select id from order_line_item_links where item_id=$1 and unlinked_at is null for no key update nowait",
    ]) await assert.rejects(warehouse.query(sql,[storedId]),{code:"55P03"});
    await creator.query("rollback");
    await warehouse.query("begin");
    await warehouse.query("select id from warehouse_items where id=$1 for no key update",[storedId]);
    await creator.query("begin");
    await creator.query("set local lock_timeout='300ms'");
    await assert.rejects(review(),{code:"55P03"});
  } finally {
    await creator.query("rollback");
    await warehouse.query("rollback");
    creator.release();
    warehouse.release();
  }
  assert.equal((await pool.query("select id from tickets where order_id=$1",[orderId])).rowCount,0);
  const key=randomUUID();
  const result=(await c.fetch(sales(orderId),request,"POST",201,key)).body;
  const replay=(await c.fetch(sales(orderId),request,"POST",201,key)).body;
  assert.equal(replay.ticket_id,result.ticket_id);
  const rows=(await pool.query("select details from tickets where order_id=$1",[orderId])).rows;
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].details.reinspection_scope,stage.reinspection_scope);
  assert.deepEqual(rows[0].details.reinspection_item_ids,[storedId]);
  assert(!rows[0].details.reinspection_item_ids.includes(shippedId));
  const customerCase=(await c.fetch("/cases/"+result.ticket_id)).body;
  assert.equal(customerCase.events[0].body,request.reason);
  assert(!JSON.stringify([stage,result,customerCase]).includes(storedId));
  await custB.client.fetch("/cases/"+result.ticket_id,undefined,"GET",404);
  const child=await followClosedCase(customerCase,{reinspection_item_ids:[shippedId]},
    "We confirmed the request applies only to the sample still in custody. No physical work was authorized.");
  const inherited=(await pool.query("select details from tickets where id=$1",[child.id])).rows[0].details;
  assert.equal(inherited.after_sales_kind,"re_inspect");
  assert.deepEqual(inherited.reinspection_item_ids,[storedId]);
  assert(!("refundable_ratio" in inherited));
  assert(!JSON.stringify((await c.fetch("/cases/"+child.id)).body).includes(storedId));
  assert.deepEqual(await ledger(),initial);
});

async function photoPost(c:Client,path:string,input:Record<string,string>,key=randomUUID()) {
  const {default:sharp}=await import("sharp");
  const png=await sharp({create:{height:35,width:48,channels:3,background:"#a07b51"}}).png().toBuffer();
  const form=new FormData();
  for(const [k,v] of Object.entries(input))form.set(k,v);
  form.set("photo",new Blob([new Uint8Array(png)],{type:"image/png"}),"sleeve.png");
  const res=await handle(new Request(appOrigin+"/api/v1"+path,{method:"POST",body:form,
    headers:{origin:appOrigin,cookie:[...c.jar].map(([k,v])=>k+"="+v).join("; "),
      "x-csrf-token":c.jar.get("qcw_csrf")!,"idempotency-key":key},
  }),path);
  assert.equal(res.status,201);
  return res.json();
}

test("Report center: a published sample, order and release travel together; opening a case does not start work",async()=>{
  const first=await seedOrderWithReport(custA.orgId,custA.userId,"stored");
  const adjacent=await seedOrderWithReport(custA.orgId,custA.userId,"stored","single",false,first);
  const foreign=await seedOrderWithReport(custB.orgId,custB.userId,"stored");
  const ambiguous=await seedOrderWithReport(custA.orgId,custA.userId,"stored","also_stored");
  const closed=await seedOrderWithReport(custA.orgId,custA.userId,"stored","single",true);
  const c=custA.client,path="/me/support/cases",report=(id:string)=>"/me/business-reports/"+id;
  const detail=(await c.fetch(report(first.reportId))).body;
  const item=detail.review_items[0];
  assert.equal(detail.review_items.length,1);
  assert.equal(item.item_id,first.itemId);
  assert.equal(item.can_request_reinspection,true);
  assert.deepEqual((await c.fetch(report(ambiguous.reportId))).body.review_items,[]);
  assert.equal((await c.fetch(report(closed.reportId))).body.review_items[0].can_request_reinspection,false);
  await custB.client.fetch(report(first.reportId),undefined,"GET",404);
  const body={
    subject:"Check sleeve measurement",message:"Review the sleeve evidence for this sample only.",
    order_id:detail.order_id,report_id:detail.business_report_id,affected_release_id:detail.review_release.release_id,
    item_id:item.item_id,taxonomy_code:"inspection_retest",report_review_intent:"reinspection_request",
  };
  await custB.client.fetch(path,body,"POST",404);
  for(const invalid of [
    {item_id:adjacent.itemId},{affected_release_id:adjacent.releaseId},{affected_release_id:foreign.releaseId},
    {item_id:undefined},{affected_release_id:undefined},{report_id:undefined},{report_review_intent:undefined},
    {taxonomy_code:"report_revision"},{report_review_intent:"evidence_only"},
    {order_id:closed.orderId,item_id:closed.itemId,report_id:closed.reportId,affected_release_id:closed.releaseId},
    {item_id:adjacent.itemId,affected_release_id:undefined,report_review_intent:undefined},
  ])await c.fetch(path,{...body,...invalid},"POST",409);
  assert.equal((await pool.query("select id from tickets where order_id=$1",[first.orderId])).rowCount,0);
  const key=randomUUID();
  const submitted=await photoPost(c,path,body,key);
  assert.deepEqual(await photoPost(c,path,body,key),submitted);
  const cases=(await pool.query("select details from tickets where order_id=$1",[first.orderId])).rows;
  assert.deepEqual(cases,[{details:{
    warehouse_item_id:first.itemId,business_report_id:first.reportId,affected_release_id:first.releaseId,
    report_review_intent:"reinspection_request",
  }}]);
  assert.equal((await pool.query("select id from report_correction_cases where order_id=$1",[first.orderId])).rowCount,0);
  const received=(await c.fetch("/cases/"+submitted.id)).body;
  assert.equal(received.source.item_code,item.code);
  assert.equal(received.source.report_code,detail.report_code);
  assert.equal(received.events[0].media_ids.length,1);
  const staff=superAdmin.client;
  const actions="/staff/support/tickets/"+submitted.id+"/collaborations";
  const collaboration={collab_type:"reinspection_retest",title:"Check this sleeve",instructions:"Only the item linked by the customer."};
  await staff.fetch(actions,{...collaboration,affected_release_id:adjacent.releaseId},"POST",409);
  await staff.fetch(actions,{...collaboration,business_report_id:adjacent.reportId},"POST",409);
  const desk="/staff/support/tickets/"+submitted.id;
  const originalResult={source_body:"The existing photo was reviewed. No new measurement has been taken.",
    source_locale:"en-US",target_locale:"en-US",confirm_high_risk:true,review_result:true};
  const sent=(await staff.fetch(desk+"/reply-translated",{...originalResult,revision:received.revision},"POST",201)).body;
  assert.equal((await c.fetch("/cases/"+submitted.id)).body.review_result_event_id,sent.event_id);
  const opened=(await staff.fetch(actions,collaboration,"POST",201)).body;
  const pending=(await staff.fetch(desk)).body;
  assert.equal(pending.review_result_pending,true);
  assert.equal(pending.review_result_event_id,null);
  assert(pending.revision>sent.revision);
  await staff.fetch(desk+"/reply-translated",{...originalResult,revision:pending.revision},"POST",409);
  await staff.fetch("/staff/tickets/"+submitted.id+"/events",{
    kind:"resolve",revision:pending.revision,body:"This earlier public reply predates the physical visit.",
  },"POST",409);
  assert.equal((await c.fetch("/cases/"+submitted.id)).body.review_result_event_id,null);
  assert.deepEqual((await pool.query(
    "select affected_release_id,frozen_item_ids from report_correction_cases where id=$1",[opened.linked_entity_id],
  )).rows,[{affected_release_id:first.releaseId,frozen_item_ids:[first.itemId]}]);
  assert.equal((await c.fetch(report(first.reportId))).body.review_items[0].can_request_reinspection,false);
  await c.fetch(path,body,"POST",409);
});

test("WH-02 / C08: only the published receiving photos on this order are deliverable", async () => {
  const owner = await createCustomer("receiving69");
  const c = owner.client, staff = receiverStaff.client;
  const seed = () => seedOrderWithReport(owner.orgId, owner.userId, "stored");
  const order = await seed(), other = await seed();
  const parcel = async (itemId: string) => (await pool.query<{id:string;revision:number}>(
    "SELECT p.id,p.revision FROM packages p JOIN warehouse_items w ON w.package_id=p.id WHERE w.id=$1",
    [itemId],
  )).rows[0]!;
  const current = await parcel(order.itemId), adjacent = await parcel(other.itemId);
  const upload = () => photoPost(staff, "/staff/media", { kind: "label_photo" });
  const first = await upload(), second = await upload(), third = await upload(), fourth = await upload(), fifth = await upload();
  const ids: string[] = [first.id, second.id, third.id, fourth.id, fifth.id];
  const deny = async (client: Client, mediaId: string) => {
    for (const suffix of ["", "?variant=thumb", "/url"]) {
      await client.fetchRaw("/media/" + mediaId + suffix, undefined, "GET", 404);
    }
  };
  await deny(c, first.id);

  const {body: incident} = await staff.fetch(`/staff/receiving/packages/${current.id}/exceptions`, {
    revision: current.revision, exception_type: "damaged_item", scope_level: "item_level",
    order_id: order.orderId, item_id: order.itemId, note: "Torn seam on the received sleeve.",
    evidence_media_ids: ids,
  }, "POST", 201);
  const path = (id: string, ref = order.publicNo) => `/orders/${ref}/exceptions/${id}`;
  const verifyPublished = async (expected: string[]) => {
    for (const id of [incident.id, incident.ticket_id]) {
      const {body} = await c.fetch(path(id));
      assert.equal(body.order.id, order.orderId);
      assert.equal(body.exception.order_id, order.orderId);
      assert.deepEqual(body.evidence_media.map((m: {id: string}) => m.id), expected);
      for (const excluded of ids.filter(id => !expected.includes(id))) {
        assert(!JSON.stringify(body).includes(excluded), "Do not expose private IDs through nested ticket details");
      }
    }
  };
  await verifyPublished(ids);
  const remoteWarehouse=randomUUID();
  await pool.query(`INSERT INTO warehouses(id,warehouse_code,name_zh,name_en,status,created_by)
    VALUES($1,$2,'异地验证库','Separate QA warehouse','active',$3)`,
    [remoteWarehouse,"QA69-"+remoteWarehouse.slice(0,8),superAdmin.userId]);
  const sameSite=await createStaff(["receiver"],"photo69-own-site",true,warehouseId);
  const otherSite=await createStaff(["receiver"],"photo69-remote-site",true,remoteWarehouse);
  await sameSite.client.fetchRaw("/media/"+first.id);
  await deny(otherSite.client,first.id);
  const visible = (await c.fetch("/cases/" + incident.ticket_id)).body;
  assert.deepEqual(visible.events[0].media_ids, ids);
  await c.fetch(path(incident.id, other.publicNo), undefined, "GET", 404);
  await c.fetch(path(incident.ticket_id, other.publicNo), undefined, "GET", 404);
  await custB.client.fetch(path(incident.id), undefined, "GET", 404);
  await deny(custB.client, first.id);

  const {default:sharp} = await import("sharp");
  const original = await c.fetchRaw("/media/" + first.id);
  assert.equal(original.headers.get("cache-control"), "private, no-store");
  assert.equal(original.headers.get("content-type"), "image/jpeg");
  assert.equal(sha256(original.buffer), first.processed_sha256);
  const thumb = await c.fetchRaw("/media/" + first.id + "?variant=thumb");
  assert.equal((await sharp(thumb.buffer).metadata()).width, 48);
  const urls = (await c.fetch("/media/" + first.id + "/url")).body;
  const signed = (url: string) => handle(new Request(url, {
    headers: {cookie: [...c.jar].map(([k,v]) => k + "=" + v).join("; ")},
  }), "/media/" + first.id);
  assert.equal(sha256(Buffer.from(await (await signed(urls.url)).arrayBuffer())), first.processed_sha256);
  assert.equal((await signed(urls.thumb_url)).status, 200);

  // Isolated history fixtures: keep the same broad legacy evidence list and
  // invalidate one publication edge at a time, never changing the reader.
  await pool.query("UPDATE media_assets SET package_id=$2 WHERE id=$1", [second.id, adjacent.id]);
  await pool.query("UPDATE media_assets SET order_id=$2 WHERE id=$1", [third.id, other.orderId]);
  await pool.query(`INSERT INTO package_claims(id,package_id,applicant_id,evidence_ids,state)
    VALUES (gen_random_uuid(),$1,$2,$3,'pending')`, [current.id, owner.userId, [fourth.id]]);
  await pool.query("UPDATE ticket_events SET media_ids=array_remove(media_ids,$2::uuid) WHERE id=$1",
    [visible.events[0].id, fifth.id]);
  await pool.query(`INSERT INTO ticket_events(id,ticket_id,actor_type,actor_id,kind,visibility,body,media_ids)
    VALUES (gen_random_uuid(),$1,'staff',$2,'message','internal','Private recheck',$3)`,
    [incident.ticket_id, receiverStaff.userId, [fifth.id]]);
  await verifyPublished([first.id]);
  for (const id of ids.slice(1)) await deny(c, id);
  await staff.fetchRaw("/media/" + fifth.id);

  // A previously issued signature cannot survive removal of the exception's
  // own evidence link, even though its staff message remains public.
  await pool.query("UPDATE receiving_exceptions SET evidence_media_ids=array_remove(evidence_media_ids,$2::uuid) WHERE id=$1",
    [incident.id, first.id]);
  await verifyPublished([]);
  await deny(c, first.id);
  await deny(otherSite.client,first.id);
  await sameSite.client.fetchRaw("/media/"+first.id);
  for (const url of [urls.url, urls.thumb_url]) assert.equal((await signed(url)).status, 404);
});
