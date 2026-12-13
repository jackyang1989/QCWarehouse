import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Stripe from "stripe";
import { acceptanceReceipt } from "../packages/core/production-acceptance";
import { isolatedCIRun, isolatedReleaseReport } from "./_helpers/isolated-release-report";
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

const { pool, transaction } = await import("../packages/db");
const { importVerifiedTask240Shift } = await import("../packages/core/task240-shift-evidence");
const { appOrigin, encryptSecret } = await import("../packages/core/auth");
const { consumeEmailWebhook } = await import("../packages/core/email");
const { calculatePublicMultiGroupEstimate } = await import("../packages/core/public-estimator");
const { requireProductionCommerce } = await import("../packages/core/production-commerce");
const { handle } = await import("../packages/core/http");
const { FIXED_I18N_RESOURCES } = await import("../packages/core/i18n/messages");
const { staffTabs } = await import("../packages/core/portal-routes");

function sha256(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

const origin = appOrigin();

class Client {
  jar = new Map<string, string>();

  async fetch(reqPath: string, body?: unknown, method = body === undefined ? "GET" : "POST", expected = 200, key = randomUUID()) {
    const csrf = this.jar.get("qcw_csrf");
    const req = new Request(`${origin}/api/v1${reqPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.jar.size ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method !== "GET" && csrf ? { "x-csrf-token": csrf } : {}),
        ...(method !== "GET" ? { "idempotency-key": key } : {}),
        origin,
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
    assert.equal(res.status, expected, `${method} ${reqPath}: expected ${expected}, got ${res.status} (${text.slice(0, 600)})`);
    return { status: res.status, headers: res.headers, body: data };
  }

  async loginEmail(email: string, withMfa = true) {
    const start = await this.fetch("/auth/otp/request", { email }, "POST", 202);
    await this.fetch("/auth/otp/verify", { challenge_id: start.body.challenge_id, code: start.body.demo_code });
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

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
  await pool.query(
    `INSERT INTO staff_profiles (user_id, employee_no, work_email, employment_status, account_security_status, allowed_warehouse_ids)
     VALUES ($1, $2, $3, 'active', 'active', '{}'::text[])`,
    [userId, `EMP81-${prefix.toUpperCase()}-${userId.slice(0, 6)}`, email],
  );
  const client = new Client();
  await client.loginEmail(email, withMfa);
  return { id: userId, email, client };
}

let ownerA: Awaited<ReturnType<typeof createStaff>>;
let ownerB: Awaited<ReturnType<typeof createStaff>>;
let otherAdmin: Awaited<ReturnType<typeof createStaff>>;
let ownerNoMfa: Awaited<ReturnType<typeof createStaff>>;
let financeStaff: Awaited<ReturnType<typeof createStaff>>;
let reviewerStaff: Awaited<ReturnType<typeof createStaff>>;
let inspectorStaff: Awaited<ReturnType<typeof createStaff>>;
let whId = "";
let r06CampId = "";
let rux10RunId = "";
let r06SnapshotId = "";
let verifiedShiftId = "";
let releaseBookId = "";
let releasePricingVersionId = "";
let releasePolicyId = "";
let releaseSlaVersionId = "";
let trialReport = "";
const sandboxMerchantId = randomUUID();
const releaseMerchantId = randomUUID();
const localSecrets = { sandbox: "whsec_isolated_" + randomUUID(), live: "whsec_isolated_" + randomUUID() };
const previousWebhook = "whsec_isolated_" + randomUUID();
let preRotationReceipt: Awaited<ReturnType<typeof checkoutReceipt>>;

// Local signature exercise only. Both labels identify synthetic rows in
// qcw_test; no usable key, live account, network, payment or provider is used.
async function checkoutReceipt(environment: "sandbox" | "live", signingSecret = localSecrets[environment]) {
  const live = environment === "live";
  const merchant = live ? releaseMerchantId : sandboxMerchantId;
  const { legal_entity_id: entity, instance_code: code, external_account_id: account } = (await pool.query(
    "SELECT legal_entity_id,instance_code,external_account_id FROM merchant_instances WHERE id=$1", [merchant],
  )).rows[0];
  const [org, statement, intent] = [randomUUID(), randomUUID(), randomUUID()];
  const session = (live ? "cs_live_" : "cs_test_") + "isolated_" + randomUUID();
  await pool.query("INSERT INTO organizations(id,name) VALUES ($1,'W81 isolated fixture')", [org]);
  await pool.query(`INSERT INTO billing_statements(id,statement_no,org_id,currency,legal_entity_id,merchant_instance_id,total_cents,expires_at)
    VALUES ($1,$2,$3,'USD',$4,$5,300,now()+interval '1 hour')`, [statement, "W81-" + statement, org, entity, merchant]);
  for (const [purpose, amount] of [["overdue_storage", 100], ["domestic_freight", 200]]) {
    const obligation = randomUUID();
    await pool.query(`INSERT INTO receivable_obligations(id,obligation_no,org_id,purpose,currency,amount_cents,
        legal_entity_id,merchant_instance_id,source_ref_type,source_ref_id,description_en,description_zh)
      VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,'isolated',$8,'W81 fixture','隔离夹具')`,
    [obligation, "W81-" + obligation, org, purpose, amount, entity, merchant, obligation]);
    await pool.query(`INSERT INTO billing_statement_items(statement_id,obligation_id,org_id,amount_cents)
      VALUES ($1,$2,$3,$4)`, [statement, obligation, org, amount]);
  }
  await pool.query(`INSERT INTO billing_payment_intents(id,statement_id,org_id,provider,environment,merchant_instance_id,
      legal_entity_id,currency,amount_cents,provider_ref,idempotency_key)
    VALUES ($1,$2,$3,'stripe',$4,$5,$6,'USD',300,$7,$8)`, [intent, statement, org, environment, merchant, entity, session, randomUUID()]);
  const event = "evt_isolated_" + randomUUID();
  const payload = JSON.stringify({
    id: event, type: "checkout.session.completed", livemode: live, created: Math.floor(Date.now() / 1000), account,
    data: { object: {
      id: session, payment_status: "paid", payment_intent: "pi_isolated_" + randomUUID(), amount_total: 300, currency: "usd",
      metadata: { billing_intent_id: intent, billing_statement_id: statement, merchant_instance_id: merchant },
    } },
  });
  const path = "/webhooks/stripe/" + code;
  const request = (secret: string) => handle(new Request(origin + "/api/v1" + path, {
    method: "POST", body: payload, headers: {
      "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload, secret }),
    },
  }), path);
  try {
    process.env.QCW_DEMO = "0";
    assert.equal((await request(localSecrets[live ? "sandbox" : "live"])).status, 401);
    const response = await request(signingSecret);
    assert.equal(response.status, 200, await response.text());
  } finally {
    process.env.QCW_DEMO = "1";
  }
  const row = (await pool.query(`SELECT ev.id AS payment_event_id, paid.id::int AS payment_audit_id,
      encode(sha256(convert_to(ev.payload::text,'UTF8')),'hex') AS payment_summary_sha256,
      ARRAY(SELECT allocated_cents FROM billing_payment_allocations WHERE payment_intent_id=$3 ORDER BY 1) AS allocated_cents
    FROM payment_events ev JOIN audit_events paid ON paid.entity_id=$2 AND paid.action='billing_statement_paid'
    WHERE ev.event_id=$1 AND ev.processed_at IS NOT NULL`, [event, statement, intent])).rows[0];
  assert.deepEqual(row?.allocated_cents, [100, 200]);
  return { provider: "stripe", environment, merchant_instance_id: merchant, ...row,
    billing_intent_id: intent, statement_id: statement, currency: "USD", amount_cents: 300 };
}

async function isolatedChannelEvidence() {
  const [notice, delivery, message, inbox] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const address = "isolated-w81@example.invalid";
  await pool.query(`INSERT INTO notifications(id,user_id,template,locale,payload,dedupe_key)
    VALUES ($1,$2,'isolated_delivery','en-US','{}',$3)`, [notice, inspectorStaff.id, randomUUID()]);
  await pool.query(`INSERT INTO email_deliveries(id,notification_id,address_snapshot,provider_message_id,attempt,state,updated_at,provider)
    VALUES ($1,$2,$3,$4,1,'submitted',now(),'resend')`, [delivery, notice, encryptSecret(address), message]);
  await pool.query(`INSERT INTO email_webhook_inbox(id,provider,event_key,payload_ciphertext,received_at)
    VALUES ($1,'resend',$2,$3,now())`, [inbox, randomUUID(), encryptSecret(JSON.stringify({
    type: "email.delivered", data: { email_id: message, to: [address] },
  }))]);
  assert.equal(await transaction(consumeEmailWebhook), true);
  const emailRow = (await pool.query(`SELECT d.id AS delivery_id, a.id AS attempt_id FROM notification_channel_deliveries d
    JOIN notification_delivery_attempts a ON a.channel_delivery_id=d.id AND a.state='delivered'
    WHERE d.legacy_email_delivery_id=$1`, [delivery])).rows[0];
  assert.ok(emailRow);

  const [instance, model, invocation, request] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await pool.query(`INSERT INTO ai_provider_instances(id,instance_key,display_name,adapter_type,api_protocol,environment,
      base_url,data_region_policy,allowed_purposes,status,created_by,approved_by,approved_at)
    VALUES ($1,'W81_fixture','Isolated W81','openai_compatible','openai_chat_completions','production',
      'https://local.invalid','fixture',ARRAY['KNOWLEDGE_TRANSLATION_DRAFT'],'approved',$2,$3,now())`,
  [instance, ownerA.id, reviewerStaff.id]);
  await pool.query(`INSERT INTO ai_models(id,instance_id,requested_model_id,approved,enabled,created_by,approved_by,approved_at)
    VALUES ($1,$2,'isolated-w81',true,true,$3,$4,now())`, [model, instance, ownerA.id, reviewerStaff.id]);
  await pool.query(`INSERT INTO ai_invocations(id,attempt_key,instance_id,model_id,purpose_code,invocation_kind,environment,
      cost_center,provider_request_id,status,usage_source,cost_status)
    VALUES ($1,$2,$3,$4,'KNOWLEDGE_TRANSLATION_DRAFT','production_translation','production',
      'operating_expense',$5,'succeeded','provider_reported','estimated')`, [invocation, randomUUID(), instance, model, request]);
  return {
    sandbox: await checkoutReceipt("sandbox"), live: await checkoutReceipt("live"),
    email: { provider: "resend", environment: "live", ...emailRow, webhook_id: inbox, message_sha256: sha256(message) },
    ai: { environment: "production", instance_id: instance, invocation_id: invocation, model_id: model, request_sha256: sha256(request) },
  };
}

before(async () => {
  await resetTestPublicSchema(pool);
  for (const args of [
    ["scripts/migrate.mjs"],
    ["--import", "tsx", "scripts/demo.ts"],
  ]) {
    execFileSync(process.execPath, args, { env: { ...process.env, DATABASE_URL: target }, stdio: "pipe" });
  }

  ownerA = await createStaff(["super_admin"], "own81a", true);
  ownerB = await createStaff(["super_admin"], "own81b", true);
  otherAdmin = await createStaff(["super_admin"], "alt81", true);
  ownerNoMfa = await createStaff(["super_admin"], "own81nomfa", false);
  financeStaff = await createStaff(["finance"], "fin81", true);
  reviewerStaff = await createStaff(["reviewer"], "rev81", true);
  inspectorStaff = await createStaff(["inspector"], "ins81", true);

  whId = randomUUID();
  await pool.query(
    `INSERT INTO warehouses (id, warehouse_code, name_zh, name_en, status, accept_new_orders, accept_inbound_transit, allow_fulfillment, allow_dispatch)
     VALUES ($1, 'WH81-MAIN', '深圳81正式仓', 'Shenzhen W81 Hub', 'active', true, true, true, true)`,
    [whId],
  );
});

after(async () => {
  await pool.end();
});

test("T81-1: incomplete prerequisites honestly report PENDING_BUSINESS_OWNER_APPROVAL and block BUSINESS_APPROVED (409)", async () => {
  const ov = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ov.body.effective_commercial_status, "PENDING_BUSINESS_OWNER_APPROVAL");
  assert.equal(ov.body.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(ov.body.production_approval_owner, "TASK-243");
  assert.equal(ov.body.all_prerequisites_met, false);
  const codes = ov.body.missing_prerequisites.map((m: { code: string }) => m.code);
  assert(codes.includes("MISSING_REAL_R06_PHYSICAL_TRIAL"));
  assert(codes.includes("MISSING_DESIGNATED_BUSINESS_OWNER"));
  assert(codes.includes("MISSING_VERIFIED_TASK240_SHIFT"));
  assert(codes.includes("MISSING_PASSING_RUX10_PREFLIGHT"));

  // Preparing a DRAFT_CANDIDATE works even before real trials (does not block isolated prep!)
  const draft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    { package_code: "COMM_DRAFT_INCOMPLETE" },
    "POST",
    201,
  );
  assert.equal(draft.body.package.decision_state, "DRAFT_CANDIDATE");
  assert.equal(draft.body.package.production_release_state, "PRODUCTION_NOT_READY");

  // Attempting to approve while prerequisites are incomplete MUST fail 409 COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE
  const blocked = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${draft.body.package.id}/decide`,
    {
      decision: "approve",
      shift_trial_evidence_ref: randomUUID(),
      business_owner_attestation: "Business owner reviewed all real warehouse figures.",
    },
    "POST",
    409,
  );
  assert.equal(blocked.body.error.code, "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE");

  // Rejecting the incomplete draft succeeds with decision_note
  const rej = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${draft.body.package.id}/decide`,
    { decision: "reject", decision_note: "Missing real R06 and RUX10 evidence" },
    "POST",
    200,
  );
  assert.equal(rej.body.package.decision_state, "REJECTED");
});

test("T81-2: seeding all 8 commercial domains + real R06 + passing RUX10 enables MFA+SoD BUSINESS_APPROVED while keeping PRODUCTION_NOT_READY", async () => {
  // Seed all 8 commercial domains cleanly (matching exact CHECK constraints)
  const leId = randomUUID();
  await pool.query(
    `INSERT INTO legal_entities (id, entity_code, entity_type, public_trade_name, legal_name, jurisdiction, service_address, contact_email, status, is_default_for_new_orders, created_by)
     VALUES ($1, 'LE-W81-HK', 'company', 'QC Warehouse', 'QC Warehouse HK Limited', 'HK', 'Room 1201, Central, Hong Kong', 'ops@qcw.test', 'active', true, $2)
     ON CONFLICT (entity_code) DO NOTHING`,
    [leId, ownerA.id],
  );
  const activeLeId = (await pool.query<{ id: string }>(`SELECT id FROM legal_entities WHERE status = 'active' LIMIT 1`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id, settlement_account_masked, status, is_primary_for_new_orders, created_by)
     VALUES ($1, 'MERCH-W81-STRIPE', 'stripe', 'sandbox', $2, 'acct_w81_sandbox', 'HK****8899', 'accepting_new', true, $3)
     ON CONFLICT (instance_code) DO NOTHING`,
    [sandboxMerchantId, activeLeId, ownerA.id],
  );
  // Reset qcw_test only: no real API keys, accounts, production switches,
  // payment calls or external authorization.
  await pool.query(
    `INSERT INTO merchant_instances (id, instance_code, provider, environment, legal_entity_id, external_account_id,
       settlement_account_masked, status, is_primary_for_new_orders, created_by)
     VALUES ($1, 'W81-ISOLATED-RELEASE', 'stripe', 'live', $2, 'w81_isolated_not_an_account',
       'TEST-ONLY', 'accepting_new', true, $3)`,
    [releaseMerchantId, activeLeId, ownerA.id],
  );
  const saveWebhook = async (id: string, secret: string) => {
    await ownerA.client.fetch("/staff/admin/payments/merchants/" + id + "/secrets", {
      secret_name: "webhook_secret", secret_value: secret,
    });
  };
  await saveWebhook(sandboxMerchantId, localSecrets.sandbox);
  // Save the isolated placeholder before approval: a real credential change
  // after approval must invalidate the commercial snapshot, not be bypassed.
  await ownerA.client.fetch("/staff/admin/payments/merchants/" + releaseMerchantId + "/secrets", {
    secret_name: "secret_key", secret_value: ["sk", "live", "isolated_invalid", randomUUID()].join("_"),
  });
  await saveWebhook(releaseMerchantId, previousWebhook);
  preRotationReceipt = await checkoutReceipt("live", previousWebhook);
  await saveWebhook(releaseMerchantId, localSecrets.live);

  await ownerA.client.fetch("/staff/admin/knowledge/seed-init", {});
  await ownerA.client.fetch("/staff/admin/pricing/seed-init", {});
  const ptList = await ownerA.client.fetch("/staff/admin/knowledge/entities/product_type");
  const apparelIds = ptList.body.items.filter((p: { category_slug: string; status: string }) =>
    p.category_slug === "apparel" && p.status !== "published").map((p: { id: string }) => p.id);
  if (apparelIds.length) await reviewerStaff.client.fetch("/staff/admin/knowledge/entities/product_type/batch-publish", {
    ids: apparelIds, public_sellable: true, note: "Isolated estimator catalog",
  });
  const { body: books } = await ownerA.client.fetch("/staff/admin/pricing/books");
  releaseBookId = books.books.find((book: { code: string }) => book.code === "apparel_modular_usd").id;
  await ownerA.client.fetch(`/staff/admin/pricing/books/${releaseBookId}/submit`, {});
  const price = await reviewerStaff.client.fetch(`/staff/admin/pricing/books/${releaseBookId}/publish`, {
    publication_scope: "production_pending_197b",
  });
  releasePricingVersionId = price.body.version.id;
  assert.equal(price.body.version.business_approved, false);
  await pool.query(
    `INSERT INTO cost_models (code, name_zh, name_en, currency, labor_hourly_rate_cents, qa_hourly_rate_cents, status, published_at, created_by)
     VALUES ('cost_w81_pub', 'W81成本模型', 'W81 Cost Model', 'USD', 1800, 2400, 'published', now(), $1)
     ON CONFLICT (code) DO UPDATE SET status = 'published'`,
    [ownerA.id],
  );

  releasePolicyId = randomUUID();
  releaseSlaVersionId = randomUUID();
  await pool.query(
    `INSERT INTO capacity_sla_policies (id, policy_code, name_zh, name_en, status, model_provenance, created_by, published_at)
     VALUES ($1, 'CAP-W81-MAIN', 'W81产能SLA', 'W81 Capacity SLA', 'published', 'field_calibrated', $2, now())`,
    [releasePolicyId, ownerA.id],
  );
  await pool.query(
    `INSERT INTO capacity_sla_policy_versions
       (id, policy_id, policy_code, version, snapshot, content_hash, author_id, reviewer_id)
     VALUES ($1,$2,'CAP-W81-MAIN',1,$3,$4,$5,$6)`,
    [releaseSlaVersionId, releasePolicyId, JSON.stringify({ warehouse_id: null, model_provenance: "field_calibrated" }),
      sha256("w81-sla"), ownerA.id, reviewerStaff.id],
  );
  await pool.query("UPDATE capacity_sla_policies SET latest_published_version_id = $1 WHERE id = $2",
    [releaseSlaVersionId, releasePolicyId]);
  // Ordinary & Golden storage policies (published)
  await pool.query(
    `INSERT INTO storage_policy_versions (id, policy_code, version_no, semantic_version, status, rate_schedule, reminder_schedule, config_hash, created_by, published_by, published_at)
     VALUES ($1, 'STG-W81-ORD', 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, $2, $3, $4, now())
     ON CONFLICT (policy_code, version_no) DO NOTHING`,
    [randomUUID(), sha256("stg-w81"), ownerA.id, ownerB.id],
  );
  await pool.query(
    `INSERT INTO golden_sample_storage_policies (id, policy_code, version_no, semantic_version, status, term_rates, reminder_schedule, config_hash, created_by, published_by, published_at)
     VALUES ($1, 'GOLD-W81-POL', 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, $2, $3, $4, now())
     ON CONFLICT (policy_code, version_no) DO NOTHING`,
    [randomUUID(), sha256("gold-w81"), ownerA.id, ownerB.id],
  );

  // A running template and a future version alone must not count as effective freight.
  const freightTemplateId = randomUUID();
  await pool.query(
    `INSERT INTO freight_rate_templates (id, code, name_zh, name_en, carrier_code, carrier_name_zh, carrier_name_en, service_tier, billing_mode, parcel_scope, status, created_by, updated_by)
     VALUES ($1, 'frt_w81_sf', 'W81顺丰模板', 'W81 SF Template', 'shunfeng', '顺丰', 'SF Express', 'standard_express', 'actual_weight_kg', 'per_parcel', 'active', $2, $2)
     ON CONFLICT (code) DO NOTHING`,
    [freightTemplateId, ownerA.id],
  );
  const futureFreightId = randomUUID();
  await pool.query(
    `INSERT INTO freight_rate_template_versions (id, template_id, version, status, billing_mode, effective_at, created_by, published_by, published_at)
     VALUES ($1, $2, 2, 'published', 'actual_weight_kg', now() + interval '2 days', $3, $4, now())`,
    [futureFreightId, freightTemplateId, ownerA.id, ownerB.id],
  );
  const freightBlocked = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert(freightBlocked.body.missing_prerequisites.some((m: { code: string }) => m.code === "MISSING_EFFECTIVE_FREIGHT_VERSION"));
  const currentFreightId = randomUUID();
  await pool.query(
    `INSERT INTO freight_rate_template_versions (id, template_id, version, status, billing_mode, effective_at, created_by, published_by, published_at)
     VALUES ($1, $2, 1, 'published', 'actual_weight_kg', now() - interval '1 day', $3, $4, now())`,
    [currentFreightId, freightTemplateId, ownerA.id, ownerB.id],
  );

  // Published report template version
  const rtId = randomUUID();
  await pool.query(
    `INSERT INTO report_templates (id, template_code, template_kind, name_zh, name_en, created_by)
     VALUES ($1, 'rpt-w81-std', 'product_inspection', 'W81标准报告', 'W81 Standard Report', $2)
     ON CONFLICT (template_code) DO NOTHING`,
    [rtId, ownerA.id],
  );
  const realRtId = (await pool.query<{ id: string }>(`SELECT id FROM report_templates WHERE template_code = 'rpt-w81-std'`)).rows[0]!.id;
  await pool.query(
    `INSERT INTO report_template_versions (id, template_id, version_no, semantic_version, status, page_config, sections_config, copy_bundle, config_hash, created_by, reviewed_by, published_at)
     VALUES ($1, $2, 1, '1.0.0', 'published', '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, $3, $4, $5, now())
     ON CONFLICT (template_id, version_no) DO NOTHING`,
    [randomUUID(), realRtId, sha256("rpt-w81"), ownerA.id, ownerB.id],
  );

  // Terms & Privacy documents + active privacy retention policy
  for (const kind of ["terms", "privacy"]) {
    await pool.query(
      `INSERT INTO terms_versions (id, kind, version, effective_at, content_md, content_hash)
       VALUES ($1, $2, 99, now(), $3, $4)
       ON CONFLICT (kind, version) DO NOTHING`,
      [randomUUID(), kind, `# W81 ${kind}`, sha256(`w81:${kind}`)],
    );
  }
  await pool.query(
    `INSERT INTO privacy_retention_policies (id, category_code, title_en, title_zh, exportable, erasable_mode, default_retention_days, policy_basis_note, version, status)
     VALUES ($1, 'w81_orders', 'Order Records', '订单记录', true, 'deidentify', 2555, 'Statutory accounting retention', 1, 'active')
     ON CONFLICT DO NOTHING`,
    [randomUUID()],
  );

  await pool.query(
    `INSERT INTO terms_versions (id, kind, version, effective_at, content_md, content_hash)
     VALUES ($1, 'terms', 'zz-draft', NULL, 'Unpublished draft', $3),
            ($2, 'privacy', 'zz-future', now() + interval '1 day', 'Future policy', $4)`,
    [randomUUID(), randomUUID(), sha256("draft-81"), sha256("future-81")],
  );
  const configKey = "commercial.business_owner_user_id";
  const ownerDraft = await ownerA.client.fetch(`/staff/admin/config/${configKey}`, {
    value: ownerB.id, change_reason: "Designate the independent business owner for the warehouse rollout",
  }, "PUT", 200);
  assert.equal(ownerDraft.body.published_immediately, false);
  const ownerApprovalPath = `/staff/admin/config/${configKey}/versions/${ownerDraft.body.version.id}/approve`;
  await ownerA.client.fetch(ownerApprovalPath, {}, "POST", 403);
  await otherAdmin.client.fetch(ownerApprovalPath, { note: "Verify designated owner identity" }, "POST", 200);

  // Real R06 physical trial campaign (READY_FOR_197B_BUSINESS_REVIEW) + Passing RUX10 preflight
  r06CampId = randomUUID();
  await pool.query(
    `INSERT INTO labor_verification_campaigns (
       id, campaign_code, title_zh, title_en, warehouse_id, evidence_mode,
       target_sample_size, min_samples_per_activity, status, readiness_verdict, commercial_approval_owner, created_by
     ) VALUES ($1, 'R06_REAL_W81', 'W81实仓样品计时', 'W81 Real Physical Trial', $2, 'real_physical_trial',
               10, 3, 'running', 'READY_FOR_197B_BUSINESS_REVIEW', 'TASK-197B', $3)`,
    [r06CampId, whId, ownerA.id],
  );
  const beforeSnapshot = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert(beforeSnapshot.body.missing_prerequisites.some((m: { code: string }) => m.code === "MISSING_REAL_R06_PHYSICAL_TRIAL"));
  assert.deepEqual(beforeSnapshot.body.domain_summary.privacy_and_legal_terms.terms_versions.map((p: { version: string }) => p.version), ["99", "99"]);
  assert.deepEqual(beforeSnapshot.body.domain_summary.freight_and_warehouses.freight_rate_template_versions.map((p: { id: string }) => p.id), [currentFreightId]);

  // Synthetic fixture in the isolated test DB exercises the real evidence constraints and signature verifier.
  const shiftId = randomUUID();
  const stationId = randomUUID();
  const startedAt = new Date(Date.now() - 9 * 3600_000).toISOString();
  const endedAt = new Date(Date.now() - 3600_000).toISOString();
  const reviewedAt = new Date(Date.now() - 10_000).toISOString();
  await pool.query(
    `INSERT INTO workstations (id, warehouse_id, station_code, station_type, name_zh, name_en, status)
     VALUES ($1,$2,'W81-TEST','B_inspection_shoot','隔离夹具工位','Isolated Test Station','active')`,
    [stationId, whId],
  );
  await pool.query(
    `INSERT INTO staff_work_shifts (id, warehouse_id, user_id, workstation_id, shift_date, shift_code,
       start_time, end_time, available_minutes, status)
     VALUES ($1,$2,$3,$4,($5::timestamptz AT TIME ZONE 'Asia/Shanghai')::date,'W81-FIXTURE','08:00','16:00',480,'completed')`,
    [shiftId, whId, inspectorStaff.id, stationId, startedAt],
  );
  await pool.query(
    `INSERT INTO labor_verification_observations (campaign_id, warehouse_id, workstation_id, operator_id, recorded_by,
       activity_code, provenance, physical_sample_ref, active_labor_seconds, total_lead_seconds, observed_at, created_at)
     VALUES ($1,$2,$3,$4,$5,'photo_capture','measured_field','W81-ISOLATED-FIXTURE',120,120,$6,$6)`,
    [r06CampId, whId, stationId, inspectorStaff.id, ownerA.id, startedAt],
  );
  r06SnapshotId = randomUUID();
  await pool.query(
    `INSERT INTO labor_verification_snapshots (id,campaign_id,warehouse_id,snapshot_seq,total_observations,field_observations,readiness_verdict,computed_by,computed_at)
     VALUES ($1,$2,$3,1,1,1,'READY_FOR_197B_BUSINESS_REVIEW',$4,$5)`,
    [r06SnapshotId, r06CampId, whId, ownerA.id, reviewedAt],
  );
  trialReport = JSON.stringify({ isolated: true, shiftId, r06SnapshotId, startedAt, endedAt, reviewedAt });
  const signer = generateKeyPairSync("ed25519");
  const manifest = {
    task: "TASK-240", verdict: "verified_real_shift", shift_id: shiftId, r06_snapshot_id: r06SnapshotId,
    reviewer_user_id: reviewerStaff.id, trial_report_sha256: sha256(trialReport),
    candidate_git_sha: "a".repeat(40), started_at: startedAt, ended_at: endedAt, reviewed_at: reviewedAt,
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const originalKey = process.env.TASK240_REVIEW_PUBLIC_KEY;
  const originalReviewer = process.env.TASK240_INDEPENDENT_REVIEWER_ID;
  process.env.TASK240_REVIEW_PUBLIC_KEY = signer.publicKey.export({ type: "spki", format: "pem" }).toString();
  process.env.TASK240_INDEPENDENT_REVIEWER_ID = reviewerStaff.id;
  try {
    const detached = sign(null, bytes, signer.privateKey).toString("base64url");
    await assert.rejects(() => transaction((db) => importVerifiedTask240Shift(db,
      Buffer.from(JSON.stringify({ ...manifest, candidate_git_sha: "b".repeat(40) })), detached)),
      (e: { code?: string }) => e.code === "TASK240_EVIDENCE_INVALID");
    const wrongShift = Buffer.from(JSON.stringify({ ...manifest, shift_id: randomUUID() }));
    await assert.rejects(() => transaction((db) => importVerifiedTask240Shift(db, wrongShift,
      sign(null, wrongShift, signer.privateKey).toString("base64url"))), (e: { code?: string }) => e.code === "TASK240_EVIDENCE_INVALID");
    const record = await transaction((db) => importVerifiedTask240Shift(db, bytes, detached));
    verifiedShiftId = record.id;
    assert.equal((await transaction((db) => importVerifiedTask240Shift(db, bytes, detached))).id, verifiedShiftId);
  } finally {
    if (originalKey === undefined) delete process.env.TASK240_REVIEW_PUBLIC_KEY;
    else process.env.TASK240_REVIEW_PUBLIC_KEY = originalKey;
    if (originalReviewer === undefined) delete process.env.TASK240_INDEPENDENT_REVIEWER_ID;
    else process.env.TASK240_INDEPENDENT_REVIEWER_ID = originalReviewer;
  }
  const preRes = await financeStaff.client.fetch(
    "/staff/admin/profit-analytics/preflight-rux10",
    {
      run_code: "RUX10_W81_PASS",
      standard_unit_price_cents: 1800,
      compare_3_bundle_price_cents: 5500,
      partial_batch_declared_qty: 50,
      partial_batch_inspected_qty: 30,
    },
    "POST",
    201,
  );
  assert.equal(preRes.body.run.verdict, "PASS_PREFLIGHT_DRAFT_ONLY");
  rux10RunId = preRes.body.run.id;

  // Negative check: isolated_benchmark R06 campaign MUST NOT satisfy BUSINESS_APPROVED!
  const isoCampId = randomUUID();
  await pool.query(
    `INSERT INTO labor_verification_campaigns (
       id, campaign_code, title_zh, title_en, warehouse_id, evidence_mode,
       target_sample_size, min_samples_per_activity, status, readiness_verdict, commercial_approval_owner, created_by
     ) VALUES ($1, 'R06_ISO_W81', 'W81隔离基准', 'W81 Isolated Benchmark', $2, 'isolated_benchmark',
               10, 3, 'running', 'PENDING_REAL_WAREHOUSE_TRIALS', 'TASK-197B', $3)`,
    [isoCampId, whId, ownerA.id],
  );
  const isoDraft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_ISO",
      r06_campaign_id: isoCampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: verifiedShiftId,
    },
    "POST",
    201,
  );
  assert(
    isoDraft.body.missing_prerequisites.some((m: { code: string }) => m.code === "MISSING_REAL_R06_PHYSICAL_TRIAL"),
    "isolated_benchmark campaign must flag MISSING_REAL_R06_PHYSICAL_TRIAL",
  );
  const isoApprove = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${isoDraft.body.package.id}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Attempting approval with isolated benchmark must fail.",
    },
    "POST",
    409,
  );
  assert.equal(isoApprove.body.error.code, "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE");

  // Prepare candidate package by ownerA
  const pkgRes = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_V1",
      r06_campaign_id: r06CampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: verifiedShiftId,
    },
    "POST",
    201,
  );
  const pkgId = pkgRes.body.package.id;
  assert.equal(pkgRes.body.missing_prerequisites.length, 0);

  // Self-approval (ownerA === prepared_by) MUST fail 403 COMMERCIAL_APPROVAL_SOD_VIOLATION
  const selfApp = await ownerA.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Self approval attempt must be rejected by SoD.",
    },
    "POST",
    403,
  );
  assert.equal(selfApp.body.error.code, "COMMERCIAL_APPROVAL_SOD_VIOLATION");

  // Missing MFA (ownerNoMfa) MUST fail 403
  await ownerNoMfa.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Approval without fresh MFA must be blocked.",
    },
    "POST",
    403,
  );

  const wrongOwner = await otherAdmin.client.fetch(`/staff/admin/commercial-approval/packages/${pkgId}/decide`, {
    decision: "approve", business_owner_attestation: "An unrelated super administrator cannot approve.",
  }, "POST", 403);
  assert.equal(wrongOwner.body.error.code, "COMMERCIAL_APPROVAL_DESIGNATED_OWNER_REQUIRED");
  const swapped = await ownerB.client.fetch(`/staff/admin/commercial-approval/packages/${pkgId}/decide`, {
    decision: "approve", shift_trial_evidence_ref: randomUUID(), business_owner_attestation: "Evidence cannot be swapped on this package.",
  }, "POST", 409);
  assert.equal(swapped.body.error.code, "COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE");
  // Distinct Owner (ownerB) with fresh MFA approves -> BUSINESS_APPROVED, production remains PRODUCTION_NOT_READY!
  const appRes = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${pkgId}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Business Owner verified R06 physical times, RUX10 margins, and 8h shift trial.",
    },
    "POST",
    200,
  );
  assert.equal(appRes.body.package.decision_state, "BUSINESS_APPROVED");
  assert.equal(appRes.body.package.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(appRes.body.production_release_state, "PRODUCTION_NOT_READY");
  assert.equal(appRes.body.production_approval_owner, "TASK-243");

  const ovAfter = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ovAfter.body.effective_commercial_status, "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG");
  assert.equal(ovAfter.body.config_drift_detected, false);
  assert.equal(ovAfter.body.active_approved_package.business_owner_user_id, ownerB.id);
  assert.equal(ovAfter.body.active_approved_package.r06_snapshot_id, r06SnapshotId);
  assert.equal(ovAfter.body.active_approved_package.task240_shift_verification_id, verifiedShiftId);
  await pool.query(
    `INSERT INTO commercial_approval_packages(package_code, config_capability_fingerprint, domain_snapshots_json, prepared_by, created_at)
     SELECT 'HISTORY_DRAFT_' || seq, repeat('a',64), '{}'::jsonb, $1, now() + make_interval(secs => seq)
     FROM generate_series(1, 26) seq`, [ownerA.id],
  );
  const afterHistory = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(afterHistory.body.packages.length, 25);
  assert(!afterHistory.body.packages.some((p: { id: string }) => p.id === pkgId));
  assert.equal(afterHistory.body.active_approved_package.id, pkgId);
  assert.equal(afterHistory.body.effective_commercial_status, "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG");

  const readiness = await ownerB.client.fetch("/staff/admin/launch-readiness");
  assert.equal(readiness.body.effective_mode, "staging_only");
  assert.ok(readiness.body.missing_gates.includes("task_243_production_approval"));
  const blocked = await ownerB.client.fetch(
    "/staff/admin/launch-signoff",
    {
      target_mode: "production",
      rollback_contact: "ops-oncall@qcw.test",
      notes: "Commercial approval is present in the fixture. TASK-243 has no acceptance record.",
    },
    "POST",
    409,
  );
  assert.equal(blocked.body.error.code, "LAUNCH_GATES_INCOMPLETE");
  assert.deepEqual(
    (await ownerB.client.fetch("/staff/admin/launch-readiness")).body.signoff,
    readiness.body.signoff,
  );
});

test("T81-6: production publication and checkout require matching TASK-197B and TASK-243 evidence", async () => {
  const approval = (await ownerA.client.fetch("/staff/admin/commercial-approval/overview")).body.active_approved_package;
  const pricePath = `/staff/admin/pricing/books/${releaseBookId}/publish`;
  const slaPath = `/staff/admin/capacity/policies/${releasePolicyId}/publish`;
  const request = { publication_scope: "production" };
  const estimate = () => transaction(db => calculatePublicMultiGroupEstimate(db, {
    service_groups: [{ group_id: "test", service_type: "inspection", product_type_code: "t_shirt", base_qty: 1, preset: "basic", modules: [] }],
  }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const candidate = sha256("isolated-release-candidate").slice(0, 40);
  const graceReceipt = await checkoutReceipt("live", previousWebhook);
  const channels = await isolatedChannelEvidence();
  // All three events really settled the isolated bills. The credential
  // window, not a failure to allocate or sign, disqualifies the first two.
  for (const [receipt, grace, beforeRotation] of [
    [preRotationReceipt, false, true], [graceReceipt, true, false], [channels.live, false, false],
  ] as const) {
    const fact = (await pool.query(`SELECT ev.matched_via_grace_secret, ev.received_at < signing.created_at AS old
      FROM payment_events ev JOIN merchant_instance_secrets signing ON signing.merchant_instance_id = ev.merchant_instance_id
        AND signing.secret_name = 'webhook_secret' AND signing.status = 'active' AND signing.key_version = 2
      WHERE ev.id = $1 AND ev.processed_at IS NOT NULL`, [receipt.payment_event_id])).rows[0];
    assert.deepEqual(fact, { matched_via_grace_secret: grace, old: beforeRotation });
  }
  const identity = {
    candidate_git_sha: candidate, commercial_approval_id: approval.id,
    pricing_version_id: releasePricingVersionId, sla_version_id: releaseSlaVersionId,
    reviewer_user_id: reviewerStaff.id, reviewed_at: new Date().toISOString(),
  };
  const ci = isolatedCIRun(identity);
  const ciKeys = generateKeyPairSync("ed25519");
  const ciPublic = String(ciKeys.publicKey.export({ type: "spki", format: "pem" }));
  const tree = ci.manifest.candidate_git_tree;
  const fixture = (run: typeof ci, key = ciKeys.privateKey) =>
    isolatedReleaseReport(identity, ownerB.id, inspectorStaff.id, verifiedShiftId, trialReport, releaseMerchantId, channels, run, key);
  const report = fixture(ci);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "qcw-acceptance-test-"));
  const checkout = process.cwd();
  const buildId = join(directory, ".next", "BUILD_ID");
  const evidenceFor = (r: typeof report, id: string) =>
    r.objects[r.records.find(row => row.id === id)!.attempts.at(-1)!.evidence_sha256];
  const storeReport = (value: typeof report) => {
    const raw = JSON.stringify(value);
    const digest = sha256(raw);
    writeFileSync(join(directory, digest + ".json"), raw, { mode: 0o600 });
    return digest;
  };
  const signedResponse = {
    task: "TASK-243", verdict: "PRODUCTION_APPROVED", ...identity, report_sha256: storeReport(report),
  };
  const envKeys = ["QCW_RELEASE_GIT_SHA", "TASK243_ACCEPTANCE_BASE64URL", "TASK243_ACCEPTANCE_SIGNATURE",
    "TASK243_REVIEWER_USER_ID", "TASK243_REVIEW_PUBLIC_KEY", "TASK243_EVIDENCE_DIR",
    "TASK243_CI_REPOSITORY_ID", "TASK243_CI_ATTESTATION_PUBLIC_KEY"] as const;
  const runtime = globalThis as typeof globalThis & { QCW_BUILT_RELEASE_SHA?: string; QCW_BUILT_RELEASE_TREE?: string };
  const priorTree = runtime.QCW_BUILT_RELEASE_TREE;
  const priorBuild = runtime.QCW_BUILT_RELEASE_SHA;
  const saved = envKeys.map(key => process.env[key]);
  const setAcceptance = (overrides: Partial<typeof signedResponse> = {}) => {
    const bytes = Buffer.from(JSON.stringify({ ...signedResponse, ...overrides }));
    process.env.TASK243_ACCEPTANCE_BASE64URL = bytes.toString("base64url");
    process.env.TASK243_ACCEPTANCE_SIGNATURE = sign(null, bytes, privateKey).toString("base64url");
  };
  try {
    for (const key of envKeys) delete process.env[key];
    for (const path of [pricePath, slaPath]) {
      const result = await ownerA.client.fetch(path, request, "POST", 403);
      assert.equal(result.body.error.code, "PRODUCTION_APPROVAL_REQUIRED");
    }
    const pendingEstimate = await estimate();
    assert.equal(pendingEstimate.can_checkout_online, false);
    assert.match(pendingEstimate.turnaround_note_en, /No production turnaround/);

    process.env.QCW_RELEASE_GIT_SHA = candidate;
    process.env.TASK243_REVIEWER_USER_ID = reviewerStaff.id;
    process.env.TASK243_REVIEW_PUBLIC_KEY = String(publicKey.export({ type: "spki", format: "pem" }));
    process.env.TASK243_EVIDENCE_DIR = directory;
    process.env.TASK243_CI_REPOSITORY_ID = ci.manifest.repository_id;
    process.env.TASK243_CI_ATTESTATION_PUBLIC_KEY = ciPublic;
    setAcceptance();
    // A runtime SHA + signature alone must not confer release eligibility.
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    // Test the running Next identity in our temporary directory, never
    // creating or modifying anything in a developer's actual .next.
    process.chdir(directory);
    mkdirSync(".next");
    runtime.QCW_BUILT_RELEASE_SHA = candidate;
    runtime.QCW_BUILT_RELEASE_TREE = tree;
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    writeFileSync(buildId, "e".repeat(40));
    await ownerA.client.fetch(slaPath, request, "POST", 403);
    writeFileSync(buildId, candidate);
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    for (const [name, data] of Object.entries(ci.files)) writeFileSync(join(".next", name), data);
    // Fresh CI and reviewer signatures, recalculated object and ledger hashes:
    // these must fail on evidence semantics, not merely stale signatures.
    for (const mutate of [
      (run: typeof ci) => { run.manifest.stages.pop(); },
      (run: typeof ci) => { run.manifest.stages[0].job_id = run.manifest.stages[1].job_id; },
      (run: typeof ci) => { run.manifest.stages[0].run_attempt++; },
      (run: typeof ci) => { run.manifest.stages[2].run_id = "2"; },
      (run: typeof ci) => { run.manifest.stages[1].candidate_git_sha = "c".repeat(40); },
      (run: typeof ci) => { run.manifest.stages[3].command = "npm run check"; },
      (run: typeof ci) => { run.manifest.stages[0].finished_at = "2999-01-01T00:00:00Z"; },
      (run: typeof ci) => { run.manifest.attested_at = "2999-01-01T00:00:00Z"; },
      (run: typeof ci) => { run.manifest.candidate_git_tree = "d".repeat(40); },
      (run: typeof ci) => { run.manifest.build_id = "e".repeat(40); },
      (run: typeof ci) => { run.manifest.stages[4].tests!.total++; },
      (run: typeof ci) => { run.manifest.stages[4].tests!.skip_reasons.push("unavailable"); },
      (run: typeof ci) => { Object.assign(run.manifest.stages[0], { exit_code: 1 }); },
      (run: typeof ci) => { Object.assign(run.manifest, { event_name: "pull_request" }); },
      (run: typeof ci) => {
        run.logs["python-contracts"] = run.logs["python-contracts"].replace("OK", "FAILED (failures=1)");
        run.manifest.stages[0].output_sha256 = sha256(run.logs["python-contracts"]);
      },
      (run: typeof ci) => {
        run.logs.integration = run.logs.integration.replace("# skipped 0", "# skipped 1");
        run.manifest.stages[4].output_sha256 = sha256(run.logs.integration);
      },
      (run: typeof ci) => {
        run.logs.integration = run.logs.integration.replace("ok 1 -", "not ok 1 -");
        run.manifest.stages[4].output_sha256 = sha256(run.logs.integration);
      },
      (run: typeof ci) => {
        run.logs.integration = JSON.stringify({ passed: true, tests: 1 });
        run.manifest.stages[4].output_sha256 = sha256(run.logs.integration);
      },
      (run: typeof ci) => { run.manifest.artifacts["build-manifest.json"] = sha256("missing file"); },
    ]) {
      const invalid = structuredClone(ci);
      mutate(invalid);
      setAcceptance({ report_sha256: storeReport(fixture(invalid)) });
      await ownerA.client.fetch(pricePath, request, "POST", 403);
    }
    // Reusing the review key, even with both signatures valid, is not independent.
    process.env.TASK243_CI_ATTESTATION_PUBLIC_KEY = process.env.TASK243_REVIEW_PUBLIC_KEY;
    setAcceptance({ report_sha256: storeReport(fixture(ci, privateKey)) });
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    process.env.TASK243_CI_ATTESTATION_PUBLIC_KEY = ciPublic;
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    for (const mutate of [
      (r: typeof report) => { Object.assign(r, { format: 1 }); },
      (r: typeof report) => { evidenceFor(r, "INTEGRATION_VERIFIED").source = "db"; },
      (r: typeof report) => { delete r.objects[ci.manifest.stages[2].output_sha256]; },
      (r: typeof report) => { r.objects[ci.manifest.stages[2].output_sha256].operation = "unrelated"; },
      (r: typeof report) => { r.records = r.records.filter(row => row.id !== "32-A"); },
      (r: typeof report) => { r.records = r.records.filter(row => row.id !== "PRODUCTION_APPROVED"); },
      (r: typeof report) => { r.records[0].id = r.records[1].id; },
      (r: typeof report) => {
        const [first, second] = r.records;
        const original = acceptanceReceipt(first, r);
        first.assertion_sha256 = second.assertion_sha256;
        r.ledger = r.ledger.replace(original, acceptanceReceipt(first, r));
      },
      (r: typeof report) => { Object.values(r.objects)[0].covered_ids = ["AT-82"]; },
      (r: typeof report) => { r.scope_sha256 = "c".repeat(64); },
      (r: typeof report) => { r.candidate_git_sha = "d".repeat(40); },
      (r: typeof report) => { r.ledger = r.ledger.replace("| 已验收 |", "| 未验收 |"); },
      (r: typeof report) => { r.ledger = r.ledger.replace("Isolated protocol actor", "待核"); },
      (r: typeof report) => { r.ledger = r.ledger.replace("| TASK-175 | Isolated protocol actor", "| TASK-999 | Isolated protocol actor"); },
      (r: typeof report) => { r.ledger = r.ledger.replace("TASK-197B / PKG-11", "TASK-197B / PKG-4"); },
      (r: typeof report) => { r.ledger += "\n |32-A| 已通过 | hidden duplicate |\n"; },
      (r: typeof report) => { r.task240.trial_report_utf8 += " mismatched physical record"; },
      (r: typeof report) => { r.objects[r.task240.assessment_evidence_sha256].observed_at = "2020-01-01T00:00:00Z"; },
      (r: typeof report) => { evidenceFor(r, "32-A").runtime_build_id = "e".repeat(40); },
      (r: typeof report) => { evidenceFor(r, "32-A").role = "finance"; },
      (r: typeof report) => { evidenceFor(r, "CAP14").source = "browser"; },
      (r: typeof report) => { evidenceFor(r, "LBL-01").source = "command"; },
      (r: typeof report) => { evidenceFor(r, "NTF-01").source = "command"; },
      (r: typeof report) => { evidenceFor(r, "BILLING_NOTIFICATION_VERIFIED").source = "command"; },
      (r: typeof report) => { delete evidenceFor(r, "BILLING_NOTIFICATION_VERIFIED").merchant_instance_id; },
      (r: typeof report) => { evidenceFor(r, "BILLING_NOTIFICATION_VERIFIED").merchant_instance_id = sandboxMerchantId; },
      (r: typeof report) => { delete evidenceFor(r, "BILL-01").merchant_instance_id; },
      (r: typeof report) => { evidenceFor(r, "BILL-01").merchant_instance_id = sandboxMerchantId; },
      (r: typeof report) => { evidenceFor(r, "BILL-01").environment = "live"; },
      (r: typeof report) => { evidenceFor(r, "BILLING_NOTIFICATION_VERIFIED").environment = "sandbox"; },
      (r: typeof report) => { evidenceFor(r, "NTF-01").environment = "qcw_test isolated"; },
      (r: typeof report) => { evidenceFor(r, "AI24").environment = "test"; },
      (r: typeof report) => { evidenceFor(r, "WHATSAPP_CHANNEL_LIVE_VERIFIED").source = "external"; },
      (r: typeof report) => {
        // Upstream evidence exists but its independent *review* is not yet complete.
        // The old two-axis check accepted this when both observations were early.
        evidenceFor(r, "TASK-175").observed_at = "2020-01-01T00:00:00Z";
        evidenceFor(r, "TASK-176").observed_at = "2020-01-02T00:00:00Z";
      },
      (r: typeof report) => { evidenceFor(r, "PRODUCTION_APPROVED").observed_at = "2020-01-01T00:00:00Z"; },
      (r: typeof report) => {
        const row = r.records.find(entry => entry.id === "PKG-11")!;
        const receipt = acceptanceReceipt(row, r);
        evidenceFor(r, row.id).observed_at = row.reviewed_at = "2020-01-01T00:00:00Z";
        r.ledger = r.ledger.replace(receipt, acceptanceReceipt(row, r));
      },
      (r: typeof report) => { Object.values(r.objects)[0].output_utf8 += " tampered"; },
      (r: typeof report) => { Object.values(r.objects)[0].executor_user_id = reviewerStaff.id; },
      (r: typeof report) => { r.records[0].attempts[0].result = "FAIL"; },
      (r: typeof report) => {
        const live = r.records.find(row => row.id === "AI_TRANSLATION_LIVE_VERIFIED")!;
        r.objects[live.attempts[0].evidence_sha256].source = "command";
      },
      (r: typeof report) => { r.records[0].attempts[0].result = "PENDING_EXTERNAL_VALIDATION"; },
      (r: typeof report) => { r.records[0].reviewed_at = "2020-01-01T00:00:00Z"; },
      (r: typeof report) => {
        const business = r.records.find(row => row.id === "BUSINESS_APPROVED")!;
        r.objects[business.attempts[0].evidence_sha256].observed_at = "2020-01-01T00:00:00Z";
      },
    ]) {
      const invalid = structuredClone(report);
      mutate(invalid);
      assert.notEqual(sha256(JSON.stringify(invalid)), signedResponse.report_sha256);
      setAcceptance({ report_sha256: storeReport(invalid) });
      const rejected = await ownerA.client.fetch(pricePath, request, "POST", 403);
      assert.equal(rejected.body.error.code, "PRODUCTION_APPROVAL_REQUIRED");
    }
    // Every mutated report is freshly hashed, re-ledgered and signed by the
    // isolated reviewer. These are not merely hash/signature failure tests.
    for (const id of ["BILL-01", "WHATSAPP_CHANNEL_LIVE_VERIFIED"]) {
      const invalid = structuredClone(report);
      const row = invalid.records.find(record => record.id === id)!;
      const old = acceptanceReceipt(row, invalid);
      const attempt = row.attempts.at(-1)!;
      const obj = invalid.objects[attempt.evidence_sha256];
      delete invalid.objects[attempt.evidence_sha256];
      if (id === "BILL-01") {
        // A different release receipt under BILL-01 cannot borrow the aggregate's pass.
        obj.output_utf8 = JSON.stringify({
          checkout: channels.sandbox, release_checkout: { ...channels.live, payment_event_id: randomUUID() },
        });
      } else {
        // An unconfigured optional adapter may stay pending but cannot claim delivery.
        obj.environment = "live";
        obj.source = "external";
        obj.output_utf8 = JSON.stringify({ ...channels.email, provider: "whatsapp_cloud" });
        attempt.result = "PASS";
        invalid.ledger = invalid.ledger.replace("PENDING_EXTERNAL_VALIDATION | " + old, "已验收 | " + old);
      }
      attempt.evidence_sha256 = sha256(obj.output_utf8);
      invalid.objects[attempt.evidence_sha256] = obj;
      invalid.ledger = invalid.ledger.replace(old, acceptanceReceipt(row, invalid));
      setAcceptance({ report_sha256: storeReport(invalid) });
      await ownerA.client.fetch(pricePath, request, "POST", 403);
    }
    for (const bad of [
      { ...channels, live: preRotationReceipt },
      { ...channels, live: graceReceipt },
      { ...channels, live: { result: "isolated free-text claim" } },
      { ...channels, live: { ...channels.live, payment_event_id: randomUUID() } },
      { ...channels, live: { ...channels.live, payment_audit_id: channels.sandbox.payment_audit_id } },
      { ...channels, live: { ...channels.live, allocated_cents: [150, 150] } },
      { ...channels, live: { ...channels.live, payment_summary_sha256: sha256("unrelated payment") } },
      { ...channels, sandbox: { ...channels.sandbox, payment_event_id: randomUUID() } },
      { ...channels, sandbox: { ...channels.sandbox, allocated_cents: [300] } },
      { ...channels, email: { ...channels.email, webhook_id: randomUUID() } },
      { ...channels, email: { ...channels.email, provider: "whatsapp_cloud" } },
      { ...channels, ai: { ...channels.ai, invocation_id: randomUUID() } },
      { ...channels, ai: { ...channels.ai, request_sha256: sha256("not the approved request") } },
    ]) {
      const invalid = isolatedReleaseReport(identity, ownerB.id, inspectorStaff.id, verifiedShiftId, trialReport, releaseMerchantId, bad, ci, ciKeys.privateKey);
      setAcceptance({ report_sha256: storeReport(invalid) });
      await ownerA.client.fetch(pricePath, request, "POST", 403);
    }
    assert.equal((await pool.query("SELECT count(*)::int AS total FROM production_commercial_publications")).rows[0].total, 0);
    for (const overrides of [
      { report_sha256: sha256("isolated report") },
      { commercial_approval_id: randomUUID() },
      { sla_version_id: randomUUID() },
      { candidate_git_sha: "f".repeat(40) },
      { reviewer_user_id: ownerB.id },
      { reviewed_at: "2020-01-01T00:00:00Z" },
    ]) {
      setAcceptance(overrides);
      const result = await ownerA.client.fetch(pricePath, request, "POST", 403);
      assert.equal(result.body.error.code, "PRODUCTION_APPROVAL_REQUIRED");
    }
    setAcceptance();
    const checkLedger = (input: string, sourceTree = tree) => execFileSync(process.execPath,
      ["--import", "tsx", "scripts/verify-release-acceptance.mts", candidate, sourceTree],
      { input, cwd: checkout, stdio: "pipe", env: { ...process.env } }).toString();
    assert.match(checkLedger(report.ledger), /Signed ledger matches/);
    assert.throws(() => checkLedger(report.ledger, "f".repeat(40)), /does not match/);
    // Preserve a failed attempt; its remedy and a later full run are both mandatory.
    const retry = structuredClone(report);
    const row = retry.records.find(r => r.id === "INTEGRATION_VERIFIED")!;
    const priorReceipt = acceptanceReceipt(row, retry);
    const log = "Earlier isolated integration: a prerequisite was missing, one test skipped.";
    retry.objects[sha256(log)] = { ...evidenceFor(retry, row.id), output_utf8: log,
      observed_at: new Date(Date.parse(identity.reviewed_at) - 120000).toISOString() };
    row.attempts.unshift({ result: "FAIL", observed: "Required integration skipped", evidence_sha256: sha256(log),
      remediation: "Restored prerequisite and ran the entire suite again" });
    const corrected = acceptanceReceipt(row, retry);
    retry.ledger = retry.ledger.replace(priorReceipt, corrected);
    const otherValidReport = storeReport(retry);
    setAcceptance({ report_sha256: otherValidReport });
    assert.match(checkLedger(retry.ledger), /Signed ledger matches/);
    const failedAt = retry.objects[sha256(log)].observed_at;
    retry.objects[sha256(log)].observed_at = new Date(Date.parse(identity.reviewed_at) - 1000).toISOString();
    setAcceptance({ report_sha256: storeReport(retry) });
    assert.throws(() => checkLedger(retry.ledger), /does not match/);
    retry.objects[sha256(log)].observed_at = failedAt;
    delete row.attempts[0].remediation;
    retry.ledger = retry.ledger.replace(corrected, acceptanceReceipt(row, retry));
    setAcceptance({ report_sha256: storeReport(retry) });
    assert.throws(() => checkLedger(retry.ledger), /does not match/);
    setAcceptance();
    assert.throws(() => checkLedger(report.ledger.replace("| 已通过 |", "| 未通过 |")), /does not match/);
    const signature = process.env.TASK243_ACCEPTANCE_SIGNATURE;
    process.env.TASK243_ACCEPTANCE_SIGNATURE = Buffer.alloc(64).toString("base64url");
    await ownerA.client.fetch(slaPath, request, "POST", 403);
    process.env.TASK243_ACCEPTANCE_SIGNATURE = signature;
    await ownerNoMfa.client.fetch(pricePath, request, "POST", 403);
    await reviewerStaff.client.fetch(slaPath, request, "POST", 403);
    assert.equal((await estimate()).can_checkout_online, false, "Signed but not released must stay closed");
    await assert.rejects(transaction(db => requireProductionCommerce(db, releasePricingVersionId)),
      (error: { code?: string }) => error.code === "PRODUCTION_APPROVAL_REQUIRED");

    // Model vault unavailability without changing the approved merchant or
    // its version: a valid webhook alone must not authorize new checkout.
    const apiKey = (await pool.query(`SELECT id FROM merchant_instance_secrets WHERE merchant_instance_id=$1
      AND secret_name='secret_key' AND status='active'`, [releaseMerchantId])).rows[0];
    assert.ok(apiKey);
    await pool.query("UPDATE merchant_instance_secrets SET status='revoked' WHERE id=$1", [apiKey.id]);
    try {
      await ownerA.client.fetch(slaPath, request, "POST", 403);
      assert.equal((await pool.query("SELECT count(*)::int AS total FROM production_commercial_publications")).rows[0].total, 0);
    } finally {
      await pool.query("UPDATE merchant_instance_secrets SET status='active' WHERE id=$1", [apiKey.id]);
    }
    const priceKey = randomUUID(), slaKey = randomUUID();
    const [published, concurrent] = await Promise.all([
      ownerA.client.fetch(slaPath, request, "POST", 200, slaKey),
      ownerA.client.fetch(slaPath, request, "POST", 200, slaKey),
    ]);
    assert.deepEqual(concurrent.body, published.body);
    const replay = await ownerA.client.fetch(pricePath, request, "POST", 200, priceKey);
    assert.equal(replay.body.publication_id, published.body.publication_id);
    assert.equal(published.body.pricing_version_id, releasePricingVersionId);
    assert.equal(published.body.sla_version_id, releaseSlaVersionId);
    assert.equal(published.body.publication_scope, "production");
    const online = await estimate();
    assert.equal(online.status, "priced");
    assert.equal(online.can_checkout_online, true);
    assert.equal(online.book_version_id, releasePricingVersionId);
    assert.match(online.turnaround_note_en, /released capacity policy/);
    const release = await transaction(db => requireProductionCommerce(db, releasePricingVersionId));
    assert.equal(release.sla_version_id, releaseSlaVersionId);
    await assert.rejects(transaction(db => requireProductionCommerce(db, randomUUID())),
      (error: { code?: string }) => error.code === "PRODUCTION_APPROVAL_REQUIRED");
    await assert.rejects(pool.query("UPDATE production_commercial_publications SET published_at = now() WHERE id = $1",
      [published.body.publication_id]), (error: { code?: string }) => error.code === "55000");

    // Reuse the original actor, route, payload AND key. An ordinary request
    // with a fresh key exercises the domain, but not the HTTP replay branch.
    const receipts = async () => (await pool.query(
      `SELECT scope, key, request_hash, response, created_at::text FROM idempotency_keys
         WHERE (scope=$1 AND key=$2) OR (scope=$3 AND key=$4) ORDER BY scope`,
      [ownerA.id + ":" + pricePath, priceKey, ownerA.id + ":" + slaPath, slaKey],
    )).rows;
    const savedReceipts = await receipts();
    assert.equal(savedReceipts.length, 2);
    const replayBoth = async (status: number, code?: string) => {
      for (const [route, key] of [[pricePath, priceKey], [slaPath, slaKey]] as const) {
        const result = await ownerA.client.fetch(route, request, "POST", status, key);
        if (status === 200) assert.deepEqual(result.body, published.body);
        else assert.equal(result.body.error.code, code);
      }
    };
    await replayBoth(200);
    const conflict = await ownerA.client.fetch(pricePath, { ...request, note: "different" }, "POST", 409, priceKey);
    assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
    const tokenHash = sha256(ownerA.client.jar.get("session")!);
    const originalMfa = (await pool.query("SELECT mfa_at::text FROM sessions WHERE token_hash=$1", [tokenHash])).rows[0].mfa_at;
    await pool.query("UPDATE sessions SET mfa_at=now()-interval '16 minutes' WHERE token_hash=$1", [tokenHash]);
    try {
      await replayBoth(403, "STAFF_REAUTH_REQUIRED");
    } finally {
      await pool.query("UPDATE sessions SET mfa_at=$2 WHERE token_hash=$1", [tokenHash, originalMfa]);
    }
    await pool.query("UPDATE sessions SET revoked_at=now() WHERE token_hash=$1", [tokenHash]);
    try {
      await replayBoth(401, "SIGN_IN_REQUIRED");
    } finally {
      await pool.query("UPDATE sessions SET revoked_at=NULL WHERE token_hash=$1", [tokenHash]);
    }
    await pool.query("UPDATE staff_profiles SET account_security_status='disabled' WHERE user_id=$1", [ownerA.id]);
    try {
      await replayBoth(403, "FORBIDDEN");
    } finally {
      await pool.query("UPDATE staff_profiles SET account_security_status='active' WHERE user_id=$1", [ownerA.id]);
    }
    await pool.query("UPDATE staff_roles SET role='support' WHERE user_id=$1 AND role='super_admin'", [ownerA.id]);
    try {
      await replayBoth(403, "FORBIDDEN");
    } finally {
      await pool.query("UPDATE staff_roles SET role='super_admin' WHERE user_id=$1 AND role='support'", [ownerA.id]);
    }
    await replayBoth(200);
    // This other isolated report has already passed the independent CLI
    // checks for the same candidate and versions. It was never published.
    setAcceptance({ report_sha256: otherValidReport });
    await replayBoth(403, "PRODUCTION_APPROVAL_REQUIRED");
    setAcceptance();
    await replayBoth(200);

    // A valid publication is not a perpetual grant: revoked evidence,
    // disabled reviewers and mismatched deployments close all new reads.
    await pool.query("UPDATE merchant_instances SET last_checked_at = now(), updated_at = now() WHERE id = $1", [releaseMerchantId]);
    assert.equal((await estimate()).can_checkout_online, true, "health check timestamps are not credential changes");
    for (const [table, field, id, blocked] of [
      ["payment_events", "processed_at", channels.sandbox.payment_event_id, null],
      ["payment_events", "processed_at", channels.live.payment_event_id, null],
      ["email_webhook_inbox", "processed_at", channels.email.webhook_id, null],
      ["notification_channel_deliveries", "is_test", channels.email.delivery_id, true],
      ["ai_models", "enabled", channels.ai.model_id, false],
      ["merchant_instance_secrets", "status", apiKey.id, "revoked"],
      ["merchant_instance_secrets", "revoked_at", apiKey.id, identity.reviewed_at],
      ["merchant_instance_secrets", "rotated_at", apiKey.id, identity.reviewed_at],
      ["merchant_instance_secrets", "created_at", apiKey.id, identity.reviewed_at],
    ] as const) {
      const sql = `UPDATE ${table} SET ${field}=$2 WHERE id=$1`;
      const saved = (await pool.query(`SELECT ${field}::text AS value FROM ${table} WHERE id=$1`, [id])).rows[0].value;
      await pool.query(sql, [id, blocked]);
      try {
        assert.equal((await estimate()).can_checkout_online, false);
        await ownerA.client.fetch(pricePath, request, "POST", 403);
      } finally {
        await pool.query(sql, [id, saved]);
      }
      assert.equal((await estimate()).can_checkout_online, true);
    }
    // Warm-cache reads must revalidate the current pins and actual deployment.
    delete process.env.TASK243_CI_ATTESTATION_PUBLIC_KEY;
    assert.equal((await estimate()).can_checkout_online, false);
    await replayBoth(403, "PRODUCTION_APPROVAL_REQUIRED");
    process.env.TASK243_CI_ATTESTATION_PUBLIC_KEY = ciPublic;
    process.env.TASK243_CI_REPOSITORY_ID = "1234568";
    assert.equal((await estimate()).can_checkout_online, false);
    process.env.TASK243_CI_REPOSITORY_ID = ci.manifest.repository_id;
    runtime.QCW_BUILT_RELEASE_TREE = "b".repeat(40);
    assert.equal((await estimate()).can_checkout_online, false);
    runtime.QCW_BUILT_RELEASE_TREE = tree;
    for (const [name, data] of Object.entries(ci.files)) {
      const artifact = join(".next", name);
      writeFileSync(artifact, data + "\n");
      assert.equal((await estimate()).can_checkout_online, false);
      unlinkSync(artifact);
      writeFileSync(artifact + ".copy", data);
      symlinkSync(name + ".copy", artifact);
      assert.equal((await estimate()).can_checkout_online, false);
      unlinkSync(artifact);
      writeFileSync(artifact, data);
      assert.equal((await estimate()).can_checkout_online, true);
    }
    const path = join(directory, signedResponse.report_sha256 + ".json");
    writeFileSync(path, JSON.stringify({ changed: true }));
    assert.equal((await estimate()).can_checkout_online, false);
    unlinkSync(path);
    await assert.rejects(transaction(db => requireProductionCommerce(db, releasePricingVersionId)),
      (error: { code?: string }) => error.code === "PRODUCTION_APPROVAL_REQUIRED");
    await ownerA.client.fetch(pricePath, request, "POST", 403);
    assert.equal(storeReport(report), signedResponse.report_sha256);
    await pool.query("UPDATE staff_profiles SET account_security_status = 'disabled' WHERE user_id = $1", [reviewerStaff.id]);
    try {
      assert.equal((await estimate()).can_checkout_online, false);
    } finally {
      await pool.query("UPDATE staff_profiles SET account_security_status = 'active' WHERE user_id = $1", [reviewerStaff.id]);
    }
    assert.equal((await estimate()).can_checkout_online, true);
    writeFileSync(buildId, "b".repeat(40));
    assert.equal((await estimate()).can_checkout_online, false);
    await replayBoth(403, "PRODUCTION_APPROVAL_REQUIRED");
    await assert.rejects(transaction(db => requireProductionCommerce(db, releasePricingVersionId)),
      (error: { code?: string }) => error.code === "PRODUCTION_APPROVAL_REQUIRED");
    await ownerA.client.fetch(slaPath, request, "POST", 403);
    writeFileSync(buildId, candidate);
    await pool.query("UPDATE staff_work_shifts SET available_minutes = 481 WHERE id = (SELECT shift_id FROM task240_shift_verifications WHERE id = $1)", [verifiedShiftId]);
    try {
      assert.equal((await estimate()).can_checkout_online, false);
    } finally {
      await pool.query("UPDATE staff_work_shifts SET available_minutes = 480 WHERE id = (SELECT shift_id FROM task240_shift_verifications WHERE id = $1)", [verifiedShiftId]);
    }
    assert.equal((await estimate()).can_checkout_online, true);
    await pool.query("UPDATE warehouses SET allow_dispatch = false WHERE id = $1", [whId]);
    try {
      assert.equal((await estimate()).can_checkout_online, false);
      await ownerA.client.fetch(pricePath, request, "POST", 403);
      await replayBoth(403, "PRODUCTION_APPROVAL_REQUIRED");
    } finally {
      await pool.query("UPDATE warehouses SET allow_dispatch = true WHERE id = $1", [whId]);
    }
    await replayBoth(200);
    process.env.QCW_RELEASE_GIT_SHA = "e".repeat(40);
    assert.equal((await estimate()).can_checkout_online, false);
    await replayBoth(403, "PRODUCTION_APPROVAL_REQUIRED");
    assert.deepEqual(await receipts(), savedReceipts);
    assert.deepEqual((await pool.query("SELECT id FROM production_commercial_publications")).rows,
      [{ id: published.body.publication_id }]);
    assert.deepEqual((await pool.query("SELECT entity_id FROM audit_events WHERE action='publish_production_commerce'")).rows,
      [{ entity_id: published.body.publication_id }]);
  } finally {
    process.chdir(checkout);
    if (priorBuild === undefined) delete runtime.QCW_BUILT_RELEASE_SHA;
    else runtime.QCW_BUILT_RELEASE_SHA = priorBuild;
    if (priorTree === undefined) delete runtime.QCW_BUILT_RELEASE_TREE;
    else runtime.QCW_BUILT_RELEASE_TREE = priorTree;
    rmSync(directory, { recursive: true, force: true });
    for (const [index, key] of envKeys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
  }
});

test("T81-7: CI binds the exact Next build to a clean checkout, not an override, symlink or hidden edit", () => {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), "qcw-build-proof-"));
  const script = join(process.cwd(), "scripts/release-candidate.mjs");
  const env = { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" }).toString().trim();
  const probe = (sha: string, build = true) => execFileSync(process.execPath,
    [script, "--require-ci", ...(build ? ["--require-build"] : [])], {
      cwd: repo, stdio: "pipe", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_SHA: sha, QCW_RELEASE_GIT_SHA: sha },
    }).toString();
  try {
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), ".next/\n");
    writeFileSync(join(repo, "input.txt"), "isolated CI exercise");
    git("add", "--", ".gitignore", "input.txt");
    git("-c", "user.name=QCW isolated test", "-c", "user.email=isolated@example.invalid", "commit", "-qm", "fixture");
    const sha = git("rev-parse", "HEAD");
    assert.equal(probe(sha, false), sha);
    const identity = () => JSON.parse(execFileSync(process.execPath, [script, "--identity"],
      { cwd: repo, stdio: "pipe", env }).toString());
    assert.deepEqual(identity(), { candidate: sha, tree: git("rev-parse", sha + "^{tree}") });
    assert.throws(() => probe("e".repeat(40), false), /clean and match/);
    assert.throws(() => probe(sha), /build identity/);
    const next = join(repo, ".next");
    const file = join(next, "BUILD_ID");
    mkdirSync(next);
    writeFileSync(file, "e".repeat(40));
    assert.throws(() => probe(sha), /build identity/);
    writeFileSync(file, sha + "\n");
    assert.throws(() => probe(sha), /build identity/);
    unlinkSync(file);
    writeFileSync(join(next, "other"), sha);
    symlinkSync("other", file);
    assert.throws(() => probe(sha), /build identity/);
    unlinkSync(file);
    writeFileSync(file, sha);
    assert.equal(probe(sha), sha);
    git("update-index", "--assume-unchanged", "input.txt");
    writeFileSync(join(repo, "input.txt"), "edited after the freeze");
    assert.equal(git("status", "--porcelain=v1"), "");
    assert.deepEqual(identity(), { candidate: "", tree: "" });
    assert.throws(() => probe(sha), /clean and match/);
    git("update-index", "--no-assume-unchanged", "input.txt");
    assert.throws(() => probe(sha), /clean and match/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T81-3: config or capability change automatically invalidates BUSINESS_APPROVED into REAPPROVAL_REQUIRED_CONFIG_DRIFT & blocks stale candidate approval", async () => {
  // Prepare a fresh candidate package BEFORE changing warehouse capability
  const staleDraft = await ownerA.client.fetch(
    "/staff/admin/commercial-approval/packages",
    {
      package_code: "COMM_CAND_W81_STALE",
      r06_campaign_id: r06CampId,
      rux10_preflight_id: rux10RunId,
      shift_trial_evidence_ref: verifiedShiftId,
    },
    "POST",
    201,
  );

  // Mutate warehouse capability (allow_dispatch -> false) -> fingerprint MUST drift!
  await pool.query(`UPDATE warehouses SET allow_dispatch = false WHERE id = $1`, [whId]);

  const ovDrift = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(ovDrift.body.effective_commercial_status, "REAPPROVAL_REQUIRED_CONFIG_DRIFT");
  assert.equal(ovDrift.body.config_drift_detected, true);
  assert.notEqual(ovDrift.body.live_fingerprint, ovDrift.body.approved_fingerprint);

  // Approving the stale pre-drift candidate MUST fail 409 COMMERCIAL_CONFIG_DRIFT_DETECTED!
  const driftReject = await ownerB.client.fetch(
    `/staff/admin/commercial-approval/packages/${staleDraft.body.package.id}/decide`,
    {
      decision: "approve",
      business_owner_attestation: "Attempting approval after warehouse capability drifted.",
    },
    "POST",
    409,
  );
  assert.equal(driftReject.body.error.code, "COMMERCIAL_CONFIG_DRIFT_DETECTED");
  await pool.query(`UPDATE warehouses SET allow_dispatch = true WHERE id = $1`, [whId]);
  const overviewRestored = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(overviewRestored.body.effective_commercial_status, "BUSINESS_APPROVED_READY_FOR_OFFICIAL_CONFIG");
  await pool.query(
    `INSERT INTO labor_verification_snapshots (campaign_id, warehouse_id, snapshot_seq, total_observations, field_observations, readiness_verdict, computed_by)
     SELECT campaign_id, warehouse_id, 2, total_observations, field_observations, readiness_verdict, computed_by
     FROM labor_verification_snapshots WHERE id = $1`, [r06SnapshotId],
  );
  const recomputed = await ownerA.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(recomputed.body.active_approved_package.r06_snapshot_id, r06SnapshotId);
  assert.equal(recomputed.body.effective_commercial_status, "REAPPROVAL_REQUIRED_CONFIG_DRIFT");
  assert(recomputed.body.missing_prerequisites.some((m: { code: string }) => m.code === "MISSING_VERIFIED_TASK240_SHIFT"));
  const staleSnapshot = await ownerB.client.fetch(`/staff/admin/commercial-approval/packages/${staleDraft.body.package.id}/decide`, {
    decision: "approve", business_owner_attestation: "The candidate cannot use a superseded snapshot.",
  }, "POST", 409);
  assert.equal(staleSnapshot.body.error.code, "COMMERCIAL_CONFIG_DRIFT_DETECTED");
});

test("T81-4: DB invariants block fake PRODUCTION_APPROVED, self-approval, and immutable mutations (55000)", async () => {
  const activePkg = (
    await pool.query<{ id: string }>(`SELECT id FROM commercial_approval_packages WHERE decision_state = 'BUSINESS_APPROVED' LIMIT 1`)
  ).rows[0]!;

  // DB CHECK forbids flipping production_release_state away from PRODUCTION_NOT_READY
  await assert.rejects(
    pool.query(`UPDATE commercial_approval_packages SET production_release_state = 'PRODUCTION_APPROVED' WHERE id = $1`, [activePkg.id]),
  );

  // 55000 trigger blocks tampering with attestation, decision_note on supersession, or deleting approved package
  for (const sql of [
    `UPDATE commercial_approval_packages SET business_owner_attestation = 'tampered attestation text' WHERE id = $1`,
    `UPDATE commercial_approval_packages SET decision_state = 'SUPERSEDED', decision_note = 'tampered note' WHERE id = $1`,
    `UPDATE commercial_approval_packages SET r06_snapshot_id = NULL WHERE id = $1`,
    `DELETE FROM commercial_approval_packages WHERE id = $1`,
  ]) {
    await assert.rejects(pool.query(sql, [activePkg.id]), (e: { code?: string }) => e.code === "55000");
  }
  await assert.rejects(
    pool.query(`UPDATE task240_shift_verifications SET trial_report_sha256 = repeat('1', 64) WHERE id = $1`, [verifiedShiftId]),
    (e: { code?: string }) => e.code === "55000",
  );
});

test("T81-5: RBAC boundaries, bilingual approval errors, and protected admin tabs", async () => {
  // finance & reviewer can read overview, cannot prepare or decide
  const finOv = await financeStaff.client.fetch("/staff/admin/commercial-approval/overview");
  assert.equal(finOv.body.production_release_state, "PRODUCTION_NOT_READY");
  await reviewerStaff.client.fetch("/staff/admin/commercial-approval/overview");
  await financeStaff.client.fetch("/staff/admin/commercial-approval/packages", { package_code: "FIN_FORBID" }, "POST", 403);
  await reviewerStaff.client.fetch("/staff/admin/commercial-approval/packages", { package_code: "REV_FORBID" }, "POST", 403);
  await inspectorStaff.client.fetch("/staff/admin/commercial-approval/overview", undefined, "GET", 403);

  // Protected admin tabs untouched
  assert(!staffTabs("admin", ["finance"]).some((t) => t[0] === "/admin/commercial-approval"));
  assert(!staffTabs("admin", ["support"]).some((t) => t[0] === "/admin/commercial-approval"));
  assert(!staffTabs("admin", ["template_admin"]).some((t) => t[0] === "/admin/commercial-approval"));

  // Verify bilingual error codes registered
  for (const code of [
    "error.COMMERCIAL_APPROVAL_PREREQUISITES_INCOMPLETE",
    "error.COMMERCIAL_CONFIG_DRIFT_DETECTED",
    "error.COMMERCIAL_APPROVAL_SOD_VIOLATION",
  ]) {
    const entry = FIXED_I18N_RESOURCES.find((r) => r.key === code);
    assert(entry, `Missing FIXED_I18N_RESOURCES entry for ${code}`);
    assert(entry.values["zh-CN"].length > 0 && entry.values["en-US"].length > 0);
  }
});

test("T81-8: the legacy signoff replays staging only, never a production decision", async () => {
  const path = "/staff/admin/launch-signoff", key = randomUUID();
  const input = { target_mode: "staging_only", rollback_contact: "isolated-oncall@qcw.test", notes: "Isolated rehearsal" };
  const count = async () => (await pool.query(
    "SELECT count(*)::int AS n FROM audit_events WHERE action='record_launch_signoff'",
  )).rows[0].n;
  const before = await count();
  const first = await ownerB.client.fetch(path, input, "POST", 200, key);
  assert.equal(first.body.effective_mode, "staging_only");
  const replay = await ownerB.client.fetch(path, input, "POST", 200, key);
  assert.deepEqual(replay.body, first.body);
  const blocked = await ownerB.client.fetch(path, { ...input, target_mode: "production" }, "POST", 409, key);
  assert.equal(blocked.body.error.code, "LAUNCH_GATES_INCOMPLETE");
  await pool.query("UPDATE staff_profiles SET account_security_status='disabled' WHERE user_id=$1", [ownerB.id]);
  try {
    await ownerB.client.fetch(path, input, "POST", 403, key);
  } finally {
    await pool.query("UPDATE staff_profiles SET account_security_status='active' WHERE user_id=$1", [ownerB.id]);
  }
  assert.equal(await count(), before + 1);
  const readiness = await ownerB.client.fetch("/staff/admin/launch-readiness");
  assert.deepEqual(readiness.body.signoff, first.body.signoff);
  assert.equal(readiness.body.effective_mode, "staging_only");
});
