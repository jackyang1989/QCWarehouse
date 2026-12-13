import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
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
const { dispatchWhatsAppDelivery, evaluateWhatsAppSendEligibility } = await import("../packages/core/whatsapp-cloud");
const { workOnce } = await import("../packages/core/worker");
const { localizeErrorCode } = await import("../packages/core/i18n/messages");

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

async function createStaff(roles: string[], prefix: string, withMfa = true) {
  const userId = randomUUID();
  const email = `${prefix}-${userId.slice(0, 8)}@qcw.test`;
  await pool.query(`INSERT INTO users (id, display_name, locale, status) VALUES ($1, $2, 'zh-CN', 'active')`, [userId, `${prefix} Staff`]);
  await createEmailLogin(userId, email);
  for (const r of roles) {
    await pool.query(`INSERT INTO staff_roles (user_id, role) VALUES ($1, $2)`, [userId, r]);
  }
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
    [orgId, userId, `RCW68${userId.slice(0, 6).toUpperCase()}`],
  );
  await createEmailLogin(userId, email);
  const client = new Client();
  await client.loginEmail(email, false);
  return { client, userId, orgId };
}

let superAdmin1: Awaited<ReturnType<typeof createStaff>>;
let superAdmin2: Awaited<ReturnType<typeof createStaff>>;
let supportStaff: Awaited<ReturnType<typeof createStaff>>;
let receiverStaff: Awaited<ReturnType<typeof createStaff>>;
let custA: Awaited<ReturnType<typeof createCustomer>>;
let custB: Awaited<ReturnType<typeof createCustomer>>;

const WA_APP_SECRET = "wa_test_app_secret_w68_999";
const WA_VERIFY_TOKEN = "wa_verify_tok_w68_777";
const WA_ACCESS_TOKEN = "EAAG_sandbox_wa_access_token_w68";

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

  superAdmin1 = await createStaff(["super_admin"], "sa1-231", true);
  superAdmin2 = await createStaff(["super_admin"], "sa2-231", true);
  supportStaff = await createStaff(["support"], "sup-231", true);
  receiverStaff = await createStaff(["receiver"], "rcv-231", true);
  custA = await createCustomer("custA-231", "en-US");
  custB = await createCustomer("custB-231", "zh-CN");
});

after(async () => {
  await pool.end();
});

test("T68-1: Customer WhatsApp E.164 contact isolation, verification gate & consent withdrawal suppresses queued optional sends", async () => {
  const initProf = await custA.client.fetch("/me/whatsapp");
  assert.equal(initProf.body.channel_available, false);
  assert.equal(initProf.body.isolated_from_address_book, true);
  assert.equal(initProf.body.required_for_ordering, false);
  assert.equal(initProf.body.contact, null);

  // Invalid phone rejected 422 INVALID_WHATSAPP_PHONE
  const badPhone = await custA.client.fetch("/me/whatsapp", { phone_e164: "13800138000" }, "PUT", 422);
  assert.equal(badPhone.body.error.code, "INVALID_WHATSAPP_PHONE");

  // Save valid phone without verification proof -> stays unverified; consent grant blocked
  const unverifiedSave = await custA.client.fetch("/me/whatsapp", { phone_e164: "+1 415 555 0199" }, "PUT", 200);
  assert.equal(unverifiedSave.body.verification_status, "unverified");
  assert.equal(unverifiedSave.body.masked_phone, "+1****0199");

  const grantBeforeVerify = await custA.client.fetch("/me/whatsapp/consent", { action: "grant", purpose: "order_and_billing" }, "POST", 409);
  assert.equal(grantBeforeVerify.body.error.code, "WHATSAPP_CONTACT_UNVERIFIED");

  // Verify with sandbox proof -> verified -> grant consent
  const verifiedSave = await custA.client.fetch(
    "/me/whatsapp",
    { phone_e164: "+14155550199", verification_proof_code: "SANDBOX-WA-OK" },
    "PUT",
    200,
  );
  assert.equal(verifiedSave.body.verification_status, "verified");
  const granted = await custA.client.fetch(
    "/me/whatsapp/consent",
    { action: "grant", purpose: "order_and_billing", policy_version: "privacy-v5.1" },
    "POST",
    200,
  );
  assert.equal(granted.body.consent_status, "granted");
  assert.equal(granted.body.consent_policy_version, "privacy-v5.1");

  // Phone change on custB resets verification, consent, 24h inbound window, appends consent history, and blocks SQL tamper
  await custB.client.fetch("/me/whatsapp", { phone_e164: "+447700900123", verification_proof_code: "SANDBOX-WA-OK" }, "PUT", 200);
  await custB.client.fetch("/me/whatsapp/consent", { action: "grant", purpose: "transactional_alerts" }, "POST", 200);
  await pool.query(`UPDATE customer_whatsapp_contacts SET last_inbound_message_at = now() WHERE user_id = $1`, [custB.userId]);
  const changedB = await custB.client.fetch("/me/whatsapp", { phone_e164: "+447700900999" }, "PUT", 200);
  assert.equal(changedB.body.verification_status, "unverified");
  assert.equal(changedB.body.consent_status, "not_granted");
  const profB = await custB.client.fetch("/me/whatsapp");
  assert.equal(profB.body.contact.last_inbound_message_at, null);
  assert(profB.body.consent_history.some((ev: { action: string }) => ev.action === "reset_on_phone_change"));
  await assert.rejects(
    () => pool.query(`DELETE FROM whatsapp_consent_events WHERE user_id = $1`, [custB.userId]),
    (err: { code?: string }) => err.code === "55000",
  );

  // Seed a queued optional WhatsApp delivery for custA, then withdraw -> immediately suppressed
  const nmId = randomUUID();
  const nrId = randomUUID();
  const waDelivId = randomUUID();
  await pool.query(
    `INSERT INTO notification_masters (id, source_kind, event_type, entity_type, entity_id, template_code, locale, dedupe_key, status)
     VALUES ($1, 'manual_targeted', 'billing.payment_reminder', 'orders', $2, 'billing.payment_reminder', 'en-US', $3, 'delivering')`,
    [nmId, randomUUID(), `t68-1-wa:${nmId}`],
  );
  await pool.query(
    `INSERT INTO notification_recipients (id, notification_id, recipient_user_id, recipient_kind, org_id, category, locale)
     VALUES ($1, $2, $3, 'customer', $4, 'billing', 'en-US')`,
    [nrId, nmId, custA.userId, custA.orgId],
  );
  await pool.query(
    `INSERT INTO notification_channel_deliveries (
       id, notification_id, recipient_id, recipient_user_id, channel, template_code, rendered_locale, state, queued_at
     ) VALUES ($1, $2, $3, $4, 'whatsapp', 'billing.payment_reminder', 'en-US', 'queued', now())`,
    [waDelivId, nmId, nrId, custA.userId],
  );

  const withdrawn = await custA.client.fetch("/me/whatsapp/consent", { action: "withdraw" }, "POST", 200);
  assert.equal(withdrawn.body.consent_status, "withdrawn");
  assert.equal(withdrawn.body.suppressed_queued_deliveries, 1);

  const dAfter = (await pool.query<{ state: string; error_code: string }>(`SELECT state, error_code FROM notification_channel_deliveries WHERE id = $1`, [waDelivId])).rows[0]!;
  assert.equal(dAfter.state, "suppressed");
  assert.equal(dAfter.error_code, "WHATSAPP_CONSENT_WITHDRAWN");

  // Re-grant for downstream tests
  await custA.client.fetch("/me/whatsapp/consent", { action: "grant", purpose: "order_and_billing" }, "POST", 200);
});

test("T68-2: Meta WhatsApp Cloud API config/secret/template governance, 24h window guard, signed webhook, cost ledger & 55000 triggers", async () => {
  const initial = await superAdmin1.client.fetch("/staff/admin/whatsapp/config");
  assert.equal(initial.body.config.enabled, false);
  assert.equal(initial.body.config.environment, "sandbox");
  assert.equal(initial.body.config.public_support_contact_enabled, false);
  assert.equal(initial.body.configured_secrets.length, 0);
  // Support staff cannot change WhatsApp config (403); super_admin cannot enable without verification & access_token
  await supportStaff.client.fetch("/staff/admin/whatsapp/config", { enabled: true }, "PUT", 403);
  await superAdmin1.client.fetch("/staff/admin/whatsapp/config", { enabled: true, verification_status: "unconfigured" }, "PUT", 409);

  // public_support_contact_enabled requires verified + non-empty masked support phone
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/config",
    { public_support_contact_enabled: true, verification_status: "verified", public_support_phone_masked: null },
    "PUT",
    409,
  );

  // Store encrypted secrets
  for (const [secret_name, secret_value] of [
    ["access_token", WA_ACCESS_TOKEN],
    ["app_secret", WA_APP_SECRET],
    ["verify_token", WA_VERIFY_TOKEN],
  ] as const) {
    await superAdmin1.client.fetch("/staff/admin/whatsapp/secrets", { environment: "sandbox", secret_name, secret_value }, "POST", 201);
  }

  // Missing WABA/phone_number_id still blocks enable even with access_token
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/config",
    { enabled: true, verification_status: "verified", business_account_id: null, phone_number_id: null },
    "PUT",
    409,
  );

  // Complete verified config & enable
  const enabledCfg = await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/config",
    {
      enabled: true,
      environment: "sandbox",
      business_account_id: "waba_68_test",
      phone_number_id: "pn_68_test",
      api_version: "v21.0",
      display_phone_masked: "+852****8868",
      verification_status: "verified",
      rate_limit_per_minute: 60,
    },
    "PUT",
    200,
  );
  assert.equal(enabledCfg.body.enabled, true);

  // Canonical locale normalization: zh-CN PENDING followed by zh_CN APPROVED upserts single canonical zh_CN row
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/templates",
    { template_name: "locale_norm_test", locale: "zh-CN", category: "UTILITY", meta_status: "PENDING", body_preview: "Test {{1}}" },
    "POST",
    201,
  );
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/templates",
    { template_name: "locale_norm_test", locale: "zh_CN", category: "UTILITY", meta_status: "APPROVED", body_preview: "Test {{1}}" },
    "POST",
    201,
  );
  const normRows = (
    await pool.query<{ locale: string; meta_status: string }>(
      `SELECT locale, meta_status FROM whatsapp_approved_templates WHERE template_name = 'locale_norm_test'`,
    )
  ).rows;
  assert.equal(normRows.length, 1);
  assert.equal(normRows[0]!.locale, "zh_CN");
  assert.equal(normRows[0]!.meta_status, "APPROVED");

  // Template not yet approved -> dispatchWhatsAppDelivery fails with WHATSAPP_TEMPLATE_UNAPPROVED (no fake success or free-text fallback)
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/templates",
    {
      template_name: "dispatch_unlocked",
      locale: "en-US",
      category: "UTILITY",
      meta_status: "PENDING",
      variable_count: 2,
      body_preview: "Dispatch unlocked for {{1}}",
    },
    "POST",
    201,
  );
  const eligPending = await transaction((db) =>
    evaluateWhatsAppSendEligibility(db, custA.userId, { templateName: "dispatch.unlocked", locale: "en-US", allowFreeText: false }),
  );
  assert.equal(eligPending.eligible, false);
  assert.equal(eligPending.reason_code, "WHATSAPP_TEMPLATE_UNAPPROVED");

  // Approve template -> eligible & dispatches in sandbox, recording attempt + cost_basis='unknown' (null amount_cents, no fake zero)
  await superAdmin1.client.fetch(
    "/staff/admin/whatsapp/templates",
    {
      template_name: "dispatch_unlocked",
      locale: "en-US",
      category: "UTILITY",
      meta_status: "APPROVED",
      variable_count: 2,
      body_preview: "Dispatch unlocked for {{1}}",
    },
    "POST",
    201,
  );
  const nmId = randomUUID();
  const nrId = randomUUID();
  const waDelivId = randomUUID();
  await pool.query(
    `INSERT INTO notification_masters (id, source_kind, event_type, entity_type, entity_id, template_code, locale, dedupe_key, status)
     VALUES ($1, 'auto_event', 'dispatch.unlocked', 'orders', $2, 'dispatch.unlocked', 'en-US', $3, 'delivering')`,
    [nmId, randomUUID(), `t68-2-wa:${nmId}`],
  );
  await pool.query(
    `INSERT INTO notification_recipients (id, notification_id, recipient_user_id, recipient_kind, org_id, category, locale)
     VALUES ($1, $2, $3, 'customer', $4, 'parcels', 'en-US')`,
    [nrId, nmId, custA.userId, custA.orgId],
  );
  await pool.query(
    `INSERT INTO notification_channel_deliveries (
       id, notification_id, recipient_id, recipient_user_id, channel, template_code, rendered_locale, rendered_body, state, queued_at
     ) VALUES ($1, $2, $3, $4, 'whatsapp', 'dispatch.unlocked', 'en-US', 'Ready for handover', 'queued', now())`,
    [waDelivId, nmId, nrId, custA.userId],
  );

  const sent = await transaction((db) => dispatchWhatsAppDelivery(db, waDelivId));
  assert.equal(sent.state, "submitted");
  assert(sent.provider_message_id?.startsWith("wamid.sandbox."));

  const costRow = (
    await pool.query<{ cost_basis: string; amount_cents: number | null; is_test: boolean }>(
      `SELECT cost_basis, amount_cents, is_test FROM notification_channel_cost_ledger WHERE channel_delivery_id = $1`,
      [waDelivId],
    )
  ).rows[0]!;
  assert.equal(costRow.cost_basis, "unknown");
  assert.equal(costRow.amount_cents, null);
  assert.equal(costRow.is_test, true);

  // Free text blocked outside 24h inbound window
  const freeBlocked = await transaction((db) =>
    evaluateWhatsAppSendEligibility(db, custA.userId, { allowFreeText: true }),
  );
  assert.equal(freeBlocked.eligible, false);
  assert.equal(freeBlocked.reason_code, "WHATSAPP_24H_WINDOW_CLOSED");

  // GET /webhooks/whatsapp challenge verification
  const chRes = await superAdmin1.client.fetchRaw(
    `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(WA_VERIFY_TOKEN)}&hub.challenge=CHALLENGE_68`,
    undefined,
    "GET",
    200,
  );
  assert.equal(chRes.buffer.toString("utf8"), "CHALLENGE_68");

  // POST /webhooks/whatsapp rejects forged HMAC-SHA256 (401), processes signed delivery receipt + inbound customer message -> unlocks 24h window
  const whPayload = JSON.stringify({
    entry: [
      {
        changes: [
          {
            value: {
              statuses: [{ id: sent.provider_message_id, status: "delivered", timestamp: String(Math.floor(Date.now() / 1000)) }],
              messages: [{ from: "14155550199", id: "wamid.inbound.68", timestamp: String(Math.floor(Date.now() / 1000)) }],
            },
          },
        ],
      },
    ],
  });
  const badSigReq = new Request(`${appOrigin}/api/v1/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    body: whPayload,
  });
  const badSigResp = await handle(badSigReq, "/webhooks/whatsapp");
  assert.equal(badSigResp.status, 401);

  const validSig = "sha256=" + createHmac("sha256", WA_APP_SECRET).update(whPayload, "utf8").digest("hex");
  const goodSigReq = new Request(`${appOrigin}/api/v1/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
    body: whPayload,
  });
  const goodSigResp = await handle(goodSigReq, "/webhooks/whatsapp");
  assert.equal(goodSigResp.status, 200);
  const goodJson = await goodSigResp.json();
  assert.equal(goodJson.updated_deliveries, 1);
  assert.equal(goodJson.inbound_windows_refreshed, 1);

  // Replay deduplicated
  const replayResp = await handle(
    new Request(`${appOrigin}/api/v1/webhooks/whatsapp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
      body: whPayload,
    }),
    "/webhooks/whatsapp",
  );
  assert.equal((await replayResp.json()).duplicate, true);

  // Monotonic webhook state guard: advance delivered -> read, then late delivered must NOT regress state from read
  const readWhPayload = JSON.stringify({
    entry: [{ changes: [{ value: { statuses: [{ id: sent.provider_message_id, status: "read", timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }],
  });
  await handle(
    new Request(`${appOrigin}/api/v1/webhooks/whatsapp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", WA_APP_SECRET).update(readWhPayload, "utf8").digest("hex") },
      body: readWhPayload,
    }),
    "/webhooks/whatsapp",
  );
  const lateDeliveredPayload = JSON.stringify({
    entry: [{ changes: [{ value: { statuses: [{ id: sent.provider_message_id, status: "delivered", timestamp: String(Math.floor(Date.now() / 1000) - 30) }] } }] }],
  });
  const lateResp = await handle(
    new Request(`${appOrigin}/api/v1/webhooks/whatsapp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", WA_APP_SECRET).update(lateDeliveredPayload, "utf8").digest("hex") },
      body: lateDeliveredPayload,
    }),
    "/webhooks/whatsapp",
  );
  assert.equal((await lateResp.json()).updated_deliveries, 0);
  const finalWaState = (await pool.query<{ state: string }>(`SELECT state FROM notification_channel_deliveries WHERE id = $1`, [waDelivId])).rows[0]!.state;
  assert.equal(finalWaState, "read");

  // WhatsApp template upsert requires fresh MFA (staff without MFA rejected 403)
  const noMfaAdmin = await createStaff(["super_admin"], "nomfa-231", false);
  await noMfaAdmin.client.fetch(
    "/staff/admin/whatsapp/templates",
    {
      template_name: "mfa_blocked_tpl",
      locale: "zh_CN",
      category: "UTILITY",
      meta_status: "APPROVED",
      body_preview: "Test MFA gate",
    },
    "POST",
    403,
  );

  // 24h free-text window now active after verified inbound message
  const freeAllowed = await transaction((db) =>
    evaluateWhatsAppSendEligibility(db, custA.userId, { allowFreeText: true }),
  );
  assert.equal(freeAllowed.eligible, true);
  assert.equal(freeAllowed.send_mode, "customer_service_window_24h");

  // DB 55000 triggers on whatsapp_webhook_events & notification_channel_cost_ledger
  await assert.rejects(
    () => pool.query(`DELETE FROM whatsapp_webhook_events`),
    (err: { code?: string }) => err.code === "55000",
  );
  await assert.rejects(
    () => pool.query(`UPDATE notification_channel_cost_ledger SET amount_cents = 0, cost_basis = 'estimated_rate' WHERE channel_delivery_id = $1`, [waDelivId]),
    (err: { code?: string }) => err.code === "55000",
  );
});

test("T68-3: Admin Notification Center overview, mandatory rule protection, SoD/MFA rule publish & isolated customer broadcast", async () => {
  // Cannot create disabled mandatory rule OR strip is_mandatory_transactional from an existing mandatory rule_code
  await superAdmin1.client.fetch(
    "/staff/admin/notifications/rules",
    {
      rule_code: "RULE.SEC.DISABLE",
      event_type: "account.security_alert",
      is_mandatory_transactional: true,
      audience_resolver: "order_owner_customer",
      channels: ["in_app"],
      template_code: "email.delivery_failed",
      enabled: false,
    },
    "POST",
    409,
  );
  await superAdmin1.client.fetch(
    "/staff/admin/notifications/rules",
    {
      rule_code: "RULE.ACCOUNT.REGISTERED",
      event_type: "account.registered",
      is_mandatory_transactional: false,
      audience_resolver: "order_owner_customer",
      channels: ["in_app"],
      template_code: "account.registered",
      enabled: false,
    },
    "POST",
    409,
  );
  await assert.rejects(
    () =>
      pool.query(
        `UPDATE notification_automation_rules SET status = 'retired' WHERE rule_code = 'RULE.ACCOUNT.REGISTERED' AND status = 'published'`,
      ),
    (err: { code?: string }) => err.code === "55000",
  );

  // Draft + SoD enforcement + second super_admin publish
  const ruleDraft = await superAdmin1.client.fetch(
    "/staff/admin/notifications/rules",
    {
      rule_code: "RULE.ORDER.INSPECTION_STARTED",
      event_type: "order.inspection_started",
      is_mandatory_transactional: false,
      audience_resolver: "order_owner_customer",
      channels: ["in_app", "email"],
      template_code: "order.inspection_started",
      delay_minutes: 0,
      enabled: true,
    },
    "POST",
    201,
  );
  await superAdmin1.client.fetch(`/staff/admin/notifications/rules/${ruleDraft.body.id}/publish`, {}, "POST", 403);
  const pubRule = await superAdmin2.client.fetch(`/staff/admin/notifications/rules/${ruleDraft.body.id}/publish`, {}, "POST", 200);
  assert.equal(pubRule.body.status, "published");

  // Support cannot bypass notifications.broadcast via unfiltered customer_group / staff_role_warehouse or announcement source_kind
  await supportStaff.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "group_targeted",
      audience_mode: "customer_group",
      channels: ["in_app"],
      subject_en: "Bypass Attempt",
      subject_zh: "绕过测试",
      body_en: "Unfiltered group",
      body_zh: "未过滤群体",
    },
    "POST",
    422,
  );
  await supportStaff.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "group_targeted",
      audience_mode: "staff_role_warehouse",
      channels: ["in_app"],
      subject_en: "Staff Bypass Attempt",
      subject_zh: "员工绕过测试",
      body_en: "Unfiltered staff",
      body_zh: "未过滤员工",
    },
    "POST",
    422,
  );
  await supportStaff.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "announcement",
      audience_mode: "all_customers",
      channels: ["in_app"],
      subject_en: "Holiday Cutoff",
      subject_zh: "节假日截单公告",
      body_en: "Warehouse cutoff notice.",
      body_zh: "仓库节假日作业安排通知。",
    },
    "POST",
    403,
  );

  // WhatsApp-only campaign must NOT silently inject in_app or inflate unread_count in /me/notifications
  const inboxBeforeWaOnly = await custA.client.fetch("/me/notifications");
  const waOnlyDraft = await superAdmin1.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "manual_targeted",
      audience_mode: "explicit_users",
      recipient_user_ids: [custA.userId],
      channels: ["whatsapp"],
      category: "parcels",
      template_code: "dispatch.unlocked",
      subject_en: "WA Only Secret Notice",
      subject_zh: "仅WA通知",
      body_en: "WhatsApp only body.",
      body_zh: "仅WA正文。",
    },
    "POST",
    201,
  );
  await superAdmin1.client.fetch(`/staff/admin/notifications/campaigns/${waOnlyDraft.body.campaign.id}/publish`, {}, "POST", 200);
  const inboxWaCheck = await custA.client.fetch("/me/notifications");
  assert(!inboxWaCheck.body.rows.some((r: { title_snapshot?: string }) => r.title_snapshot === "WA Only Secret Notice"));
  assert.equal(inboxWaCheck.body.unread_count, inboxBeforeWaOnly.body.unread_count);

  const cmpDraft = await superAdmin1.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "announcement",
      audience_mode: "all_customers",
      channels: ["in_app", "email"],
      category: "announcements",
      subject_en: "Service Schedule Update",
      subject_zh: "服务排期调整公告",
      body_en: "New warehouse hours take effect Monday.",
      body_zh: "下周一起仓库启用新排期。",
    },
    "POST",
    201,
  );
  assert(cmpDraft.body.preview.eligible_count >= 2);
  const cmpPub = await superAdmin1.client.fetch(`/staff/admin/notifications/campaigns/${cmpDraft.body.campaign.id}/publish`, {}, "POST", 200);
  assert.equal(cmpPub.body.campaign.status, "completed");

  // Verify custA and custB each received their own localized isolated announcement without exposing recipient lists
  const inboxA = await custA.client.fetch("/me/notifications?category=announcements");
  const inboxB = await custB.client.fetch("/me/notifications?category=announcements");
  assert(inboxA.body.rows.some((r: { title_snapshot?: string }) => r.title_snapshot === "Service Schedule Update"));
  assert(inboxB.body.rows.some((r: { title_snapshot?: string }) => r.title_snapshot === "服务排期调整公告"));

  const overview = await superAdmin1.client.fetch("/staff/admin/notifications/overview");
  assert(overview.body.summary.logical_notifications >= 2);
  assert(overview.body.summary.total_recipients >= 2);
});

test("T68-4: Scheduled batch frozen-audience skip, retract in-app, correction notification, channel-scoped retry & worker execution", async () => {
  // Create a scheduled campaign for [custA, custB], publish as scheduled in the past-about-to-fire,
  // then disable custB and register a brand-new custC before worker runs.
  const custC = await createCustomer("custC-231-late", "en-US");
  const schedAt = new Date(Date.now() + 2000).toISOString();
  const schedDraft = await superAdmin1.client.fetch(
    "/staff/admin/notifications/campaigns",
    {
      source_kind: "manual_targeted",
      audience_mode: "explicit_users",
      recipient_user_ids: [custA.userId, custB.userId],
      channels: ["in_app"],
      category: "support",
      subject_en: "Scheduled Frozen Batch",
      subject_zh: "定时冻结批次测试",
      body_en: "Frozen batch body EN",
      body_zh: "定时冻结批次正文",
      scheduled_at: schedAt,
    },
    "POST",
    201,
  );
  const schedRes = await superAdmin1.client.fetch(`/staff/admin/notifications/campaigns/${schedDraft.body.campaign.id}/publish`, {}, "POST", 200);
  assert.equal(schedRes.body.scheduled, true);

  // Disable custB & advance scheduled_at so worker picks it up right away without sleep
  await pool.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [custB.userId]);
  await pool.query(`UPDATE notification_campaigns SET scheduled_at = now() - interval '1 second' WHERE id = $1`, [schedDraft.body.campaign.id]);

  for (let i = 0; i < 10; i++) {
    await workOnce();
  }

  const cmpAfter = (
    await pool.query<{ status: string; actual_sent_count: number; skipped_count: number }>(
      `SELECT status, actual_sent_count, skipped_count FROM notification_campaigns WHERE id = $1`,
      [schedDraft.body.campaign.id],
    )
  ).rows[0]!;
  assert.equal(cmpAfter.status, "completed");
  assert.equal(cmpAfter.actual_sent_count, 1);
  assert.equal(cmpAfter.skipped_count, 1);

  // Restore custB status & ensure custC was NOT silently pulled into the frozen batch
  await pool.query(`UPDATE users SET status = 'active' WHERE id = $1`, [custB.userId]);
  const custCInbox = await custC.client.fetch("/me/notifications");
  assert(!custCInbox.body.rows.some((r: { title_snapshot?: string }) => r.title_snapshot === "Scheduled Frozen Batch"));

  // Retract in-app + send correction notice
  const targetMaster = (
    await pool.query<{ id: string }>(
      `SELECT notification_id AS id FROM notification_recipients WHERE recipient_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [custA.userId],
    )
  ).rows[0]!;
  const corrected = await superAdmin1.client.fetch(
    `/staff/admin/notifications/${targetMaster.id}/correct`,
    {
      channels: ["in_app"],
      subject_en: "Corrected Frozen Notice",
      subject_zh: "更正通知",
      body_en: "Updated accurate text.",
      body_zh: "更正后准确内容。",
      retract_original_in_app: true,
      retract_reason: "Typo correction",
    },
    "POST",
    200,
  );
  assert.equal(corrected.body.campaign.status, "completed");

  const inboxAAfterCorrect = await custA.client.fetch("/me/notifications");
  assert(!inboxAAfterCorrect.body.rows.some((r: { id: string; title_snapshot?: string }) => r.id === targetMaster.id || r.title_snapshot === "Scheduled Frozen Batch"));
  assert(inboxAAfterCorrect.body.rows.some((r: { title_snapshot?: string }) => r.title_snapshot === "Corrected Frozen Notice"));

  // Channel-scoped retry on a failed WhatsApp delivery retries only WhatsApp
  const failedWaId = randomUUID();
  const anyRec = (await pool.query<{ id: string; notification_id: string }>(`SELECT id, notification_id FROM notification_recipients WHERE recipient_user_id = $1 LIMIT 1`, [custA.userId])).rows[0]!;
  await pool.query(
    `INSERT INTO notification_channel_deliveries (
       id, notification_id, recipient_id, recipient_user_id, channel, template_code, rendered_locale, state, error_code, failed_at
     ) VALUES ($1, $2, $3, $4, 'whatsapp', 'dispatch.unlocked', 'en-US', 'failed', 'WHATSAPP_TEMPORARY_ERROR', now())`,
    [failedWaId, anyRec.notification_id, anyRec.id, custA.userId],
  );
  // Retract & Retry enforce SCOPED_SUPPORT_FILTER_SQL on security_alert, and reject invalid retry state 'submitted'
  const secMasterId = randomUUID();
  await pool.query(
    `INSERT INTO notification_masters (id, source_kind, event_type, entity_type, entity_id, template_code, locale, dedupe_key, status)
     VALUES ($1, 'security_alert', 'account.security_alert', 'users', $2, 'email.delivery_failed', 'en-US', $3, 'completed')`,
    [secMasterId, custA.userId, `sec-68:${secMasterId}`],
  );
  await supportStaff.client.fetch(`/staff/admin/notifications/${secMasterId}/retract`, { reason: "Try retract security alert" }, "POST", 404);
  await supportStaff.client.fetch(`/staff/admin/notifications/${secMasterId}/correct`, {
    channels: ["in_app"],
    subject_en: "Hack",
    subject_zh: "拦截",
    body_en: "x",
    body_zh: "x",
  }, "POST", 404);

  const retryRes = await superAdmin1.client.fetch(
    `/staff/admin/notifications/deliveries/${failedWaId}/retry`,
    { reason: "Retry after channel recovery" },
    "POST",
    200,
  );
  assert.equal(retryRes.body.state, "submitted");
  await superAdmin1.client.fetch(
    `/staff/admin/notifications/deliveries/${failedWaId}/retry`,
    { reason: "Should reject retrying already submitted" },
    "POST",
    409,
  );
});

test("T68-5: Staff inbox parity, cross-tenant/RBAC isolation & Wave 68 bilingual error keys", async () => {
  // Receiver staff inbox reachable without admin center permissions, but blocked from /staff/admin/notifications/overview
  const rcvInbox = await receiverStaff.client.fetch("/staff/me/notifications");
  assert(Array.isArray(rcvInbox.body.notifications));
  await receiverStaff.client.fetch("/staff/admin/notifications/overview", undefined, "GET", 403);
  await custA.client.fetch("/staff/admin/notifications/overview", undefined, "GET", 403);

  // Verify all 10 Wave 68 bilingual error codes resolve cleanly in en-US and zh-CN
  for (const code of [
    "INVALID_WHATSAPP_PHONE",
    "WHATSAPP_CHANNEL_DISABLED",
    "WHATSAPP_CHANNEL_UNVERIFIED",
    "WHATSAPP_CONFIG_INCOMPLETE",
    "WHATSAPP_SECRET_MISSING",
    "WHATSAPP_CONTACT_UNVERIFIED",
    "WHATSAPP_CONSENT_WITHDRAWN",
    "WHATSAPP_TEMPLATE_UNAPPROVED",
    "WHATSAPP_24H_WINDOW_CLOSED",
    "MANDATORY_NOTIFICATION_RULE",
  ]) {
    const en = localizeErrorCode(code, "en-US");
    const zh = localizeErrorCode(code, "zh-CN");
    assert(en && en !== code && en !== localizeErrorCode("SERVER_ERROR", "en-US"), `Missing en-US localization for ${code}`);
    assert(zh && zh !== code && zh !== localizeErrorCode("SERVER_ERROR", "zh-CN"), `Missing zh-CN localization for ${code}`);
    assert.notEqual(en, zh, `en-US and zh-CN must differ for ${code}`);
  }
});

test("T68-6 PAGE-M44: signed inbound event time controls the window, not webhook arrival, reordering or replay", async () => {
  const beforeA = (await custA.client.fetch("/me/whatsapp")).body.contact.last_inbound_message_at;
  assert(beforeA);
  await custB.client.fetch("/me/whatsapp", {phone_e164:"+447700900999",verification_proof_code:"SANDBOX-WA-OK"},"PUT",200);
  await custB.client.fetch("/me/whatsapp/consent",{action:"grant",purpose:"support_follow_up"},"POST",200);
  const now = Math.floor(Date.now()/1000);
  const signedInbound = async (from:string, id:string, timestamp?:number) => {
    const msg = {from,id,timestamp:timestamp===undefined ? undefined : String(timestamp)};
    const raw = JSON.stringify({entry:[{changes:[{value:{messages:[msg]}}]}]});
    const reply = await handle(new Request(appOrigin+"/api/v1/webhooks/whatsapp", {
      method:"POST", body:raw,
      headers:{"content-type":"application/json","x-hub-signature-256":"sha256="+createHmac("sha256",WA_APP_SECRET).update(raw).digest("hex")},
    }),"/webhooks/whatsapp");
    assert.equal(reply.status,200);
    return reply.json();
  };
  for(const [id,stamp] of [["older",now-26*3600],["missing",undefined],["future",now+3600]] as const) {
    const event=await signedInbound("14155550199","wamid.synthetic."+id,stamp);
    assert.equal(event.inbound_windows_refreshed,0);
  }
  assert.equal((await custA.client.fetch("/me/whatsapp")).body.contact.last_inbound_message_at,beforeA);
  const past = now-26*3600;
  const delayed = await signedInbound("447700900999","wamid.synthetic.delayed",past);
  assert.equal(delayed.inbound_windows_refreshed,1);
  const delayedAt = (await custB.client.fetch("/me/whatsapp")).body.contact.last_inbound_message_at;
  assert.equal(Date.parse(delayedAt),past*1000);
  const eligibility = () => transaction(db=>evaluateWhatsAppSendEligibility(db,custB.userId,{allowFreeText:true}));
  assert.equal((await eligibility()).reason_code,"WHATSAPP_24H_WINDOW_CLOSED");
  assert.equal((await signedInbound("447700900999","wamid.synthetic.recent",now-3600)).inbound_windows_refreshed,1);
  assert.equal((await signedInbound("447700900999","wamid.synthetic.recent",now-3600)).duplicate,true);
  assert.equal((await eligibility()).send_mode,"customer_service_window_24h");
  await custB.client.fetch("/me/whatsapp/consent",{action:"withdraw"},"POST",200);
  assert.equal((await eligibility()).reason_code,"WHATSAPP_CONSENT_WITHDRAWN");
});

test("T68-7 PAGE-M44: real role and MFA checks, redacted local receipts, rotation, limits, stale edit and controlled disable",async()=>{
  const {resolvePortalRoute,canOpenStaffPage,staffTabs} = await import("../packages/core/portal-routes");
  const path="/admin/integrations/whatsapp";
  const route=resolvePortalRoute(path);
  assert(route && route.area==="admin" && route.view==="admin-integrations");
  assert(canOpenStaffPage(path,route,["super_admin"]));
  assert(staffTabs("admin",["super_admin"]).some(([p])=>p===path));
  for(const role of ["support","receiver","finance","warehouse_admin"]) assert(!canOpenStaffPage(path,route,[role]));
  const root="/staff/admin/whatsapp";
  const snapshot=async()=>(await superAdmin1.client.fetch(root+"/config")).body;
  for(const staff of [supportStaff,receiverStaff]) await staff.client.fetch(root+"/config",undefined,"GET",403);
  const noMfa=await createStaff(["super_admin"],"nomfa-44",false);
  const rotation={environment:"sandbox",secret_name:"access_token",secret_value:"synthetic-rotation-only-68"};
  await noMfa.client.fetch(root+"/secrets",rotation,"POST",403);
  await noMfa.client.fetch(root+"/config",{enabled:false},"PUT",403);
  const data=await snapshot();
  assert.equal(data.config.environment,"sandbox");
  assert.equal(data.config.enabled,true);
  assert.equal(data.audience.opted_in,1);
  assert.equal(data.audience.in_window,1);
  assert(data.events.processed>0);
  assert(data.receipts.some((r:any)=>r.scope==="sandbox" && r.state==="read"));
  assert(data.spend.length && data.spend.every((r:any)=>r.test_scope && r.pending>0 && r.actual_cents===null));
  assert(data.templates.some((r:any)=>r.locale==="zh_CN" && r.meta_status==="APPROVED"));
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {WhatsAppFacts}=await import("../app/admin-whatsapp-desk");
  const markup=renderToStaticMarkup(createElement(WhatsAppFacts,{data,l:(zh:string)=>zh}));
  assert.match(markup,/合成/); assert.match(markup,/金额待核/); assert.match(markup,/已读/);
  for(const value of [WA_ACCESS_TOKEN,WA_APP_SECRET,WA_VERIFY_TOKEN,"14155550199","447700900999","ciphertext","wamid."]) {
    assert(!JSON.stringify(data).includes(value)); assert(!markup.includes(value));
  }
  await superAdmin1.client.fetch(root+"/secrets",rotation,"POST",201);
  const fresh=await snapshot();
  assert.equal(fresh.configured_secrets.length,3);
  assert(!JSON.stringify(fresh).includes(rotation.secret_value));
  const versions=await pool.query("SELECT status FROM integration_secrets WHERE provider_key='whatsapp_cloud' AND environment='sandbox' AND secret_name='access_token' ORDER BY status");
  assert.deepEqual(versions.rows.map(r=>r.status),["active","rotated"]);
  await superAdmin1.client.fetch(root+"/config",{phone_number_id:"new_identity_68"},"PUT",409);
  await superAdmin1.client.fetch(root+"/config",{public_support_phone_masked:"+14155550199",public_support_contact_enabled:true},"PUT",422);
  await superAdmin1.client.fetch(root+"/config",{
    expected_updated_at:data.config.updated_at,monthly_budget_cents:500,rate_limit_per_minute:23,
    public_support_contact_enabled:true,public_support_phone_masked:"+1****0182",
  },"PUT",200);
  const stale=await superAdmin2.client.fetch(root+"/config",{expected_updated_at:data.config.updated_at,monthly_budget_cents:0},"PUT",409);
  assert.equal(stale.body.error.code,"VERSION_CONFLICT");
  const saved=(await snapshot()).config;
  assert.equal(saved.monthly_budget_cents,500);
  assert.equal(saved.rate_limit_per_minute,23);
  assert.equal(saved.public_support_contact_enabled,true);
  await superAdmin1.client.fetch(root+"/config",{enabled:false,public_support_contact_enabled:false,expected_updated_at:saved.updated_at},"PUT",200);
  const renamed=await superAdmin1.client.fetch(root+"/config",{phone_number_id:"new_identity_68"},"PUT",200);
  assert.equal(renamed.body.verification_status,"pending_verification");
  assert.equal(renamed.body.last_verified_at,null);
  assert.equal(renamed.body.public_support_contact_enabled,false);
  assert.equal(renamed.body.enabled,false);
  assert.equal((await transaction(db=>evaluateWhatsAppSendEligibility(db,custA.userId,{allowFreeText:true}))).reason_code,"WHATSAPP_CHANNEL_DISABLED");
  assert((await snapshot()).receipts.some((r:any)=>r.state==="read"));
});

test("T68-8 PAGE-M27: replace one active rule atomically, preserve historical approvals and event versions", async () => {
  const { publishNotificationAutomationRule } = await import("../packages/core/notifications-center");
  const { emitCommunicationEvent } = await import("../packages/core/communications");
  const path = "/staff/admin/notifications/rules";
  const rule = { rule_code: "RULE.W68.REPLACEMENT", event_type: "fixture.rule_replacement",
    audience_resolver: "order_owner_customer", channels: ["in_app"], template_code: "order.inspection_started" };
  const draft = async (input: Record<string, unknown>) => (await superAdmin1.client.fetch(path, input, "POST", 201)).body;
  const publish = (id: string) => `${path}/${id}/publish`;
  const active = async () => (await pool.query(`SELECT id, version, approved_by, to_jsonb(published_at) AS published_at
    FROM notification_automation_rules WHERE rule_code=$1 AND status='published'`, [rule.rule_code])).rows;
  const emit = async () => {
    const event = await transaction(db => emitCommunicationEvent(db, {
      eventType: rule.event_type, entityType: "fixture", entityId: randomUUID(), isTest: true, dedupeKey: randomUUID(),
      recipients: [{ kind: "customer", userId: custA.userId, orgId: custA.orgId }],
    }));
    assert(event.created);
    return event.notification_id;
  };
  const snapshot = async (id: string | null) => (await pool.query(
    "SELECT metadata,title_snapshot,body_snapshot FROM notification_masters WHERE id=$1 AND is_test", [id])).rows[0];

  const first = await draft(rule);
  await superAdmin2.client.fetch(publish(first.id), {});
  const old = await active();
  assert.equal(old.length, 1);
  assert.equal(old[0].approved_by, superAdmin2.userId);
  assert(old[0].published_at);
  const oldEvent = await emit();
  const original = await snapshot(oldEvent);
  assert.equal(original.metadata.automation_rule_id, first.id);
  assert.equal(original.metadata.automation_rule_version, first.version);

  // A mandatory draft alone would engage 073's protection and strand the active optional rule.
  const firstRequired = { ...rule, rule_code: "RULE.W68.FIRST_REQUIRED", event_type: "fixture.first_required",
    is_mandatory_transactional: true };
  for (const invalid of [{ ...rule, is_mandatory_transactional: true },
    { ...firstRequired, channels: ["whatsapp"] }, { ...firstRequired, enabled: false }]) {
    assert.equal((await superAdmin1.client.fetch(path, invalid, "POST", 409)).body.error.code, "MANDATORY_NOTIFICATION_RULE");
  }
  assert.deepEqual((await pool.query(`SELECT id FROM notification_automation_rules
    WHERE rule_code IN ($1,$2)`, [rule.rule_code, firstRequired.rule_code])).rows, [{ id: first.id }]);
  const validFirst = await draft(firstRequired);
  assert.equal(validFirst.version, 1);
  assert.equal((await superAdmin2.client.fetch(publish(validFirst.id), {})).body.status, "published");
  assert.deepEqual(await active(), old);

  const drafts = await Promise.all([draft({ ...rule, delay_minutes: 10 }), draft({ ...rule, delay_minutes: 20 })]);
  const [stale, next] = drafts.sort((a, b) => a.version - b.version);
  assert.deepEqual([stale.version, next.version], [2, 3]);
  const noMfa = await createStaff(["super_admin"], "no-mfa-rule", false);
  for (const [client, reason] of [[superAdmin1.client, "SELF_REVIEW_FORBIDDEN"], [supportStaff.client, "FORBIDDEN"],
    [noMfa.client, "STAFF_REAUTH_REQUIRED"]] as const) {
    assert.equal((await client.fetch(publish(next.id), {}, "POST", 403)).body.error.code, reason);
  }
  // Even an error after the replacement statements must roll back both rows and both audit writes.
  await assert.rejects(transaction(async db => {
    const staged = await publishNotificationAutomationRule(db,
      { id: superAdmin2.userId, kind: "staff", roles: ["super_admin"], org: null }, next.id,
      sha256(superAdmin2.client.jar.get("session")!));
    assert.equal(staged.status, "published");
    throw new Error("fixture rollback after approval");
  }), /fixture rollback after approval/);
  assert.deepEqual(await active(), old);
  assert.equal((await snapshot(await emit())).metadata.automation_rule_id, first.id);
  const retirements = async () => (await pool.query(`SELECT actor_id,before,after FROM audit_events
    WHERE action='retire_notification_rule' AND entity_type='notification_automation_rules' AND entity_id=$1`, [first.id])).rows;
  assert.deepEqual(await retirements(), []);

  const key = randomUUID();
  const approvals = await Promise.all([1, 2].map(() => superAdmin2.client.fetch(publish(next.id), {}, "POST", 200, key)));
  for (const { body } of approvals) assert.equal(body.id, next.id);
  assert.equal((await superAdmin2.client.fetch(publish(stale.id), {}, "POST", 409)).body.error.code, "VERSION_CONFLICT");
  assert.deepEqual((await active()).map(r => r.id), [next.id]);
  const history = (await pool.query(`SELECT status,published_at,approved_by FROM notification_automation_rules
    WHERE rule_code=$1 ORDER BY version`, [rule.rule_code])).rows;
  assert.deepEqual(history.map(r => r.status), ["retired", "draft", "published"]);
  assert.equal(history[0].published_at, null);
  assert.equal(history[0].approved_by, superAdmin2.userId);
  const audit = await retirements();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_id, superAdmin2.userId);
  assert.equal(audit[0].before.published_at, old[0].published_at);
  assert.equal(audit[0].before.approved_by, superAdmin2.userId);
  assert.equal(audit[0].before.created_by, superAdmin1.userId);
  assert.equal(audit[0].before.version, first.version);
  assert.equal(audit[0].after.replacement_id, next.id);
  assert.deepEqual(await snapshot(oldEvent), original);
  const current = await snapshot(await emit());
  assert.equal(current.metadata.automation_rule_id, next.id);
  assert.equal(current.metadata.automation_rule_version, next.version);

  const mandatory = { rule_code: "RULE.ACCOUNT.REGISTERED", event_type: "account.registered", is_mandatory_transactional: true,
    audience_resolver: "order_owner_customer", template_code: "account.registered", channels: ["in_app", "email"] };
  for (const redirect of [{ event_type: "different.event" }, { audience_resolver: "active_super_admins" }]) {
    const bad = await draft({ ...mandatory, ...redirect });
    assert.equal((await superAdmin2.client.fetch(publish(bad.id), {}, "POST", 409)).body.error.code, "MANDATORY_NOTIFICATION_RULE");
  }
  const replacement = await draft(mandatory);
  await superAdmin2.client.fetch(publish(replacement.id), {});
  const currentRequired = (await pool.query(`SELECT id FROM notification_automation_rules
    WHERE rule_code=$1 AND status='published' AND enabled AND is_mandatory_transactional`, [mandatory.rule_code])).rows;
  assert.deepEqual(currentRequired, [{ id: replacement.id }]);

  // 073 allowed these historical drafts. Publishing must reject both before retirement,
  // preserving them for explicit review rather than automatically altering or deleting history.
  const beforeLegacy = await active();
  const legacy = (await pool.query(`INSERT INTO notification_automation_rules
    (rule_code, event_type, version, is_mandatory_transactional, audience_resolver, channels, template_code, created_by)
    VALUES ($1,$2,$3,true,$4,ARRAY['in_app'],$5,$6),
           ('RULE.W68.LEGACY_REQUIRED','fixture.legacy_required',1,true,$4,ARRAY['whatsapp'],$5,$6)
    RETURNING id`, [rule.rule_code, rule.event_type, next.version + 1, rule.audience_resolver, rule.template_code, superAdmin1.userId])).rows;
  assert.equal(legacy.length, 2);
  for (const { id } of legacy) {
    assert.equal((await superAdmin2.client.fetch(publish(id), {}, "POST", 409)).body.error.code, "MANDATORY_NOTIFICATION_RULE");
    assert.deepEqual((await pool.query(`SELECT status, approved_by, published_at FROM notification_automation_rules
      WHERE id=$1`, [id])).rows, [{ status: "draft", approved_by: null, published_at: null }]);
  }
  assert.deepEqual(await active(), beforeLegacy);
});

test("T68-9 PAGE-M27: bilingual rule desk follows effective access, author, live MFA and independently published versions", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup: render } = await import("react-dom/server");
  const { LocaleContext } = await import("../app/locale-context");
  const { NotificationRuleDesk, notificationRuleInput } = await import("../app/notifications");
  const path = "/staff/admin/notifications/rules";
  const get = async (client: Client) => (await client.fetch(path)).body;
  const desk = (data: any, dialog: Parameters<typeof NotificationRuleDesk>[0]["dialog"], locale: "en-US" | "zh-CN" = "en-US",
    state: Record<string, unknown> = {}) => render(h(LocaleContext.Provider, { value: { locale, saving: false, switchLocale: async () => {} } },
      h(NotificationRuleDesk, { viewerId: data.viewer_id, load: { data, refreshing: false, interrupted: false, denied: false,
        error: "", reload: () => assert.fail(), ...state }, dialog, select: () => assert.fail() })));
  const read = await get(supportStaff.client);
  assert.equal(read.can_create, false);
  assert.deepEqual(read.templates, []);
  assert(read.rules.length > 0 && read.rules.every((r: any) => !r.can_publish && !r.can_create_version));
  await receiverStaff.client.fetch(path, undefined, "GET", 403);
  const start = await get(superAdmin1.client);
  assert.equal(start.viewer_id, superAdmin1.userId);
  assert.equal(start.can_create, true);
  assert.equal(start.mfa_fresh, true);
  assert.deepEqual(start.templates.find((t: any) => t.template_code === "order.inspection_started"),
    { template_code: "order.inspection_started", locales: ["en-US", "zh-CN"] });
  assert(start.templates.every((row: any) => Object.keys(row).sort().join(",") === "locales,template_code"));
  assert(!JSON.stringify(start).includes(sha256(superAdmin1.client.jar.get("session")!)));
  for (const state of [{ error: "offline", interrupted: true }, { denied: true, error: "forbidden" }, { refreshing: true },
    { data: { ...start, viewer_id: superAdmin2.userId } }, { data: { ...start, can_create: "true" } }]) {
    assert.doesNotMatch(desk(start, { mode: "new" }, "en-US", state), /RULE\.ACCOUNT|Create rule|New version|<form/);
  }
  for (const locale of ["en-US", "zh-CN"] as const) {
    const zh = locale === "zh-CN";
    const readonly = desk(read, { mode: "version", id: read.rules[0].id }, locale);
    assert(readonly.includes(zh ? "仅可查看" : "Read-only access"));
    assert.doesNotMatch(readonly, /<form|Create rule|New version|Approve and publish|新建规则|新建版本|批准并发布/);
    const create = desk(start, { mode: "new" }, locale);
    assert(create.includes(zh ? "保存规则草稿" : "Save rule draft"));
    for (const field of ["rule_code", "event_type", "audience_resolver", "channels", "template_code", "locale_fallback",
      "is_mandatory_transactional", "enabled", "delay_minutes", "max_attempts", "merge_window_minutes", "rate_limit_per_hour",
      "quiet_enabled", "start_hour", "end_hour", "timezone", "stop_conditions", "escalation_role", "note"]) {
      assert(create.includes('name="' + field + '"'), field);
    }
    assert.match(create, /value="order.inspection_started"/);
  }

  const form = new FormData();
  for (const [key, value] of Object.entries({ rule_code: "RULE.W68.DESK", event_type: "fixture.rule_desk",
    audience_resolver: "order_owner_customer", channels: "in_app", template_code: "order.inspection_started",
    locale_fallback: "zh-CN", delay_minutes: "35", max_attempts: "4", merge_window_minutes: "12", rate_limit_per_hour: "30",
    quiet_enabled: "on", start_hour: "21", end_hour: "7", timezone: "Asia/Shanghai", stop_conditions: "statement_paid",
    escalation_role: "support", enabled: "on", note: "Review <draft> & retain" })) form.set(key, value);
  form.append("stop_conditions", "statement_cancelled");
  const body = notificationRuleInput(form);
  await supportStaff.client.fetch(path, body, "POST", 403);
  const draft = (await superAdmin1.client.fetch(path, body, "POST", 201)).body;
  assert.equal(draft.version, 1);
  assert.equal(draft.status, "draft");
  assert.deepEqual(draft.quiet_hours, { enabled: true, start_hour: 21, end_hour: 7, timezone: "Asia/Shanghai" });
  assert.deepEqual(draft.stop_conditions, ["statement_paid", "statement_cancelled"]);
  const details = { mode: "details", id: draft.id } as const;
  const owner = await get(superAdmin1.client);
  const row = (data: any, id = draft.id) => data.rules.find((r: any) => r.id === id);
  assert.equal(row(owner).is_author, true);
  assert.equal(row(owner).can_publish, false);
  assert.equal(row(owner).publish_blocker, "SELF_REVIEW_FORBIDDEN");
  assert.doesNotMatch(desk(owner, details), /Approve and publish/);
  const oldMfa = await createStaff(["super_admin"], "desk-stale", false);
  const stale = await get(oldMfa.client);
  assert.equal(stale.mfa_fresh, false);
  assert.equal(row(stale).can_publish, false);
  assert.equal(row(stale).publish_blocker, "STAFF_REAUTH_REQUIRED");
  assert.match(desk(stale, details), /\/staff\/login\?next=%2Fadmin%2Fnotifications/);
  assert.doesNotMatch(desk(stale, details), /Approve and publish/);
  const approval = await get(superAdmin2.client);
  assert.equal(row(approval).can_publish, true);
  assert.equal(row(approval).is_author, false);
  assert.match(desk(approval, details), /Approve and publish/);
  assert.match(desk(approval, details, "zh-CN"), /批准并发布/);
  await superAdmin2.client.fetch(path + "/" + draft.id + "/publish", {});
  const published = await get(superAdmin1.client);
  const current = row(published);
  assert.equal(current.status, "published");
  assert.equal(current.can_publish, false);
  const extension = desk(published, { mode: "version", id: draft.id });
  assert.match(extension, /name="delay_minutes"[^>]*value="35"/);
  assert.match(extension, /Review &lt;draft&gt; &amp; retain/);
  assert.match(extension, /name="quiet_enabled"[^>]*checked/);
  form.set("rule_code", "RULE.DIFFERENT");
  form.set("is_mandatory_transactional", "on");
  form.set("delay_minutes", "80");
  const next = (await superAdmin1.client.fetch(path, notificationRuleInput(form, current), "POST", 201)).body;
  assert.equal(next.rule_code, draft.rule_code);
  assert.equal(next.is_mandatory_transactional, false);
  assert.equal(next.delay_minutes, 80);
  assert.equal(next.version, 2);
  const comparison = desk(await get(superAdmin2.client), { mode: "details", id: next.id });
  assert.match(comparison, /Published v1/);
  assert.match(comparison, /Draft v2/);
  await superAdmin2.client.fetch(path + "/" + next.id + "/publish", {});
  const final = await get(superAdmin1.client);
  assert.equal(row(final).status, "retired");
  assert.equal(row(final).can_create_version, false);
  assert.equal(row(final, next.id).status, "published");
  assert.equal(row(final, next.id).approved_by, superAdmin2.userId);
});
