import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { audit, guard, hash, isDemo, lock, one, organization, role, uuid, type Actor } from "./common";
import { seal, unseal } from "./crypto";
import { requireStaffPermission } from "./rbac-admin";

export const normalizeE164Phone = (raw: string) => {
  const cleaned = raw.trim().replace(/[\s()-]+/g, "");
  guard(
    /^\+[1-9][0-9]{6,14}$/.test(cleaned),
    "INVALID_WHATSAPP_PHONE",
    "WhatsApp number must be a valid international E.164 phone number (e.g. +14155550123).",
    422,
  );
  const ccMatch = cleaned.match(/^(\+(?:1|7|[2-9][0-9]{0,2}))/);
  const countryCode = ccMatch ? ccMatch[1]! : cleaned.slice(0, 3);
  const tail = cleaned.slice(-4);
  const maskedPhone = `${countryCode}****${tail}`;
  return {
    e164: cleaned,
    country_code: countryCode,
    masked_phone: maskedPhone,
    phone_hash: hash(`whatsapp-e164:${cleaned}`),
  };
};

export const customerWhatsAppContactSchema = z.object({
  phone_e164: z.string().trim().min(7).max(24),
  verification_proof_code: z.string().trim().min(4).max(32).optional(),
});

export const customerWhatsAppConsentSchema = z.object({
  action: z.enum(["grant", "withdraw"]),
  purpose: z.enum(["transactional_alerts", "order_and_billing", "support_follow_up"]).default("order_and_billing"),
  policy_version: z.string().trim().min(1).max(40).default("privacy-v5.1"),
});

export const adminWhatsAppConfigSchema = z.object({
  expected_updated_at: z.string().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
  environment: z.enum(["sandbox", "live"]).optional(),
  business_account_id: z.string().trim().min(3).max(80).nullable().optional(),
  phone_number_id: z.string().trim().min(3).max(80).nullable().optional(),
  api_version: z.string().regex(/^v[0-9]{2}\.[0-9]$/).optional(),
  display_phone_masked: z.string().trim().min(4).max(32).nullable().optional(),
  public_support_contact_enabled: z.boolean().optional(),
  public_support_phone_masked: z.string().trim().min(4).max(32).nullable().optional(),
  verification_status: z.enum(["unconfigured", "pending_verification", "verified", "suspended"]).optional(),
  monthly_budget_cents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  rate_limit_per_minute: z.number().int().min(1).max(6000).optional(),
});

export const adminWhatsAppSecretSchema = z.object({
  environment: z.enum(["sandbox", "live"]),
  secret_name: z.enum(["access_token", "app_secret", "verify_token"]),
  secret_value: z.string().trim().min(4).max(2048),
});

export const adminWhatsAppTemplateSchema = z.object({
  template_name: z.string().regex(/^[a-z0-9_]{2,120}$/),
  locale: z.enum(["en-US", "zh-CN", "en_US", "zh_CN"]),
  category: z.enum(["UTILITY", "AUTHENTICATION", "MARKETING"]).default("UTILITY"),
  meta_status: z.enum(["PENDING", "APPROVED", "REJECTED", "PAUSED", "DISABLED"]),
  variable_count: z.number().int().min(0).max(20).default(0),
  body_preview: z.string().trim().min(2).max(1024),
  meta_template_id: z.string().trim().max(120).optional(),
});

async function recomputeNotificationMasterAfterWhatsApp(db: Pick<DB, "query">, notificationId: string) {
  const agg = (
    await db.query<{
      total: number;
      active_queued: number;
      failed_like: number;
      suppressed: number;
      succeeded: number;
    }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE state IN ('queued', 'submitted', 'deferred', 'unknown'))::int AS active_queued,
              count(*) FILTER (WHERE state IN ('bounced', 'complained', 'failed'))::int AS failed_like,
              count(*) FILTER (WHERE state = 'suppressed')::int AS suppressed,
              count(*) FILTER (WHERE state IN ('delivered', 'read'))::int AS succeeded
       FROM notification_channel_deliveries
       WHERE notification_id = $1`,
      [notificationId],
    )
  ).rows[0];
  if (!agg || agg.total === 0) return;

  let nextStatus = "published";
  if (agg.failed_like > 0 && agg.succeeded > 0) nextStatus = "partial_failure";
  else if (agg.failed_like > 0 && agg.succeeded === 0 && agg.active_queued === 0) nextStatus = "failed";
  else if (agg.suppressed === agg.total) nextStatus = "suppressed";
  else if (agg.active_queued > 0) nextStatus = "delivering";
  else nextStatus = "completed";

  await db.query(
    `UPDATE notification_masters SET status = $2, updated_at = now() WHERE id = $1 AND status <> 'cancelled'`,
    [notificationId, nextStatus],
  );
}

async function loadActiveWhatsAppSecret(
  db: Pick<DB, "query">,
  environment: "sandbox" | "live",
  secretName: "access_token" | "app_secret" | "verify_token",
): Promise<string | null> {
  const row = (
    await db.query<{ ciphertext: Buffer }>(
      `SELECT ciphertext FROM integration_secrets
       WHERE provider_key = 'whatsapp_cloud' AND environment = $1 AND secret_name = $2 AND status = 'active'
       LIMIT 1`,
      [environment, secretName],
    )
  ).rows[0];
  if (!row) return null;
  return unseal(row.ciphertext);
}

export async function getCustomerWhatsAppProfile(db: DB, actor: Actor) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  const contact = await db.query<{
    id: string;
    masked_phone: string;
    country_code: string;
    verification_status: string;
    consent_status: string;
    consent_purpose: string | null;
    consent_source: string | null;
    consent_policy_version: string | null;
    consent_granted_at: string | null;
    consent_withdrawn_at: string | null;
    last_inbound_message_at: string | null;
    verified_at: string | null;
    updated_at: string;
  }>(
    `SELECT id, masked_phone, country_code, verification_status, consent_status,
            consent_purpose, consent_source, consent_policy_version,
            consent_granted_at::text, consent_withdrawn_at::text,
            last_inbound_message_at::text, verified_at::text, updated_at::text
     FROM customer_whatsapp_contacts
     WHERE user_id = $1 AND org_id = $2`,
    [actor.id, orgId],
  );
  const channelCfg = await db.query<{
    enabled: boolean;
    verification_status: string;
    public_support_contact_enabled: boolean;
    public_support_phone_masked: string | null;
  }>(
    `SELECT enabled, verification_status, public_support_contact_enabled, public_support_phone_masked
     FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`,
  );
  const consentHistory = (
    await db.query<{
      id: string;
      action: string;
      purpose: string | null;
      policy_version: string | null;
      source: string | null;
      recorded_at: string;
    }>(
      `SELECT id, action, purpose, policy_version, source, recorded_at::text
       FROM whatsapp_consent_events
       WHERE user_id = $1 AND org_id = $2
       ORDER BY recorded_at DESC
       LIMIT 20`,
      [actor.id, orgId],
    )
  ).rows;

  const ch = channelCfg.rows[0];
  return {
    channel_available: Boolean(ch?.enabled && ch?.verification_status === "verified"),
    channel_status: ch?.verification_status ?? "unconfigured",
    public_support_contact: ch?.public_support_contact_enabled
      ? { enabled: true, masked_phone: ch.public_support_phone_masked }
      : { enabled: false, masked_phone: null },
    contact: contact.rows[0] ?? null,
    consent_history: consentHistory,
    isolated_from_address_book: true,
    required_for_ordering: false,
  };
}

export async function upsertCustomerWhatsAppContact(db: DB, actor: Actor, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  const parsed = customerWhatsAppContactSchema.parse(rawInput ?? {});
  const norm = normalizeE164Phone(parsed.phone_e164);

  const prev = (
    await db.query<{ id: string; phone_hash: string }>(
      `SELECT id, phone_hash FROM customer_whatsapp_contacts WHERE user_id = $1 AND org_id = $2 FOR UPDATE`,
      [actor.id, orgId],
    )
  ).rows[0];
  const phoneChanged = Boolean(prev && prev.phone_hash !== norm.phone_hash);

  // Verification stays unverified until an authoritative verification challenge completes; SANDBOX-WA-OK is strictly demo-only.
  const isVerifiedProof = Boolean(
    parsed.verification_proof_code &&
      isDemo() &&
      parsed.verification_proof_code === "SANDBOX-WA-OK",
  );
  const nextVerification = isVerifiedProof ? "verified" : "unverified";

  const row = await one(
    db,
    `INSERT INTO customer_whatsapp_contacts (
       user_id, org_id, e164_phone_ciphertext, masked_phone, country_code, phone_hash,
       verification_status, verified_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (user_id) DO UPDATE SET
       e164_phone_ciphertext = excluded.e164_phone_ciphertext,
       masked_phone = excluded.masked_phone,
       country_code = excluded.country_code,
       phone_hash = excluded.phone_hash,
       verification_status = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN excluded.verification_status
         ELSE COALESCE(NULLIF(excluded.verification_status, 'unverified'), customer_whatsapp_contacts.verification_status)
       END,
       verified_at = CASE
         WHEN excluded.verification_status = 'verified' THEN now()
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.verified_at
       END,
       consent_status = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN 'not_granted'
         ELSE customer_whatsapp_contacts.consent_status
       END,
       consent_purpose = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.consent_purpose
       END,
       consent_source = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.consent_source
       END,
       consent_policy_version = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.consent_policy_version
       END,
       consent_granted_at = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.consent_granted_at
       END,
       consent_withdrawn_at = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.consent_withdrawn_at
       END,
       last_inbound_message_at = CASE
         WHEN customer_whatsapp_contacts.phone_hash IS DISTINCT FROM excluded.phone_hash THEN NULL
         ELSE customer_whatsapp_contacts.last_inbound_message_at
       END,
       updated_at = now()
     RETURNING id, masked_phone, country_code, verification_status, consent_status, verified_at::text`,
    [
      actor.id,
      orgId,
      seal(norm.e164),
      norm.masked_phone,
      norm.country_code,
      norm.phone_hash,
      nextVerification,
      isVerifiedProof ? new Date().toISOString() : null,
    ],
  );

  if (phoneChanged) {
    const suppressed = (
      await db.query<{ notification_id: string }>(
        `UPDATE notification_channel_deliveries
         SET state = 'suppressed',
             error_code = 'WHATSAPP_CONTACT_UNVERIFIED',
             error_detail = 'Customer changed WhatsApp phone number; consent and verification reset.',
             updated_at = now()
         WHERE recipient_user_id = $1 AND channel = 'whatsapp' AND state IN ('queued', 'deferred', 'unknown')
         RETURNING notification_id`,
        [actor.id],
      )
    ).rows;
    for (const s of suppressed) {
      await recomputeNotificationMasterAfterWhatsApp(db, s.notification_id);
    }
    await db.query(
      `INSERT INTO whatsapp_consent_events (contact_id, user_id, org_id, action, source, phone_hash)
       VALUES ($1, $2, $3, 'reset_on_phone_change', 'customer_portal_account', $4)`,
      [String(row.id), actor.id, orgId, norm.phone_hash],
    );
  }

  await audit(db, actor, "upsert_customer_whatsapp_contact", "customer_whatsapp_contacts", String(row.id), {
    masked_phone: norm.masked_phone,
    verification_status: row.verification_status,
    phone_changed: phoneChanged,
  });
  return row;
}

export async function updateCustomerWhatsAppConsent(db: DB, actor: Actor, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  const parsed = customerWhatsAppConsentSchema.parse(rawInput ?? {});

  const existing = (
    await db.query<{ id: string; verification_status: string; masked_phone: string; phone_hash: string }>(
      `SELECT id, verification_status, masked_phone, phone_hash FROM customer_whatsapp_contacts WHERE user_id = $1 AND org_id = $2 FOR UPDATE`,
      [actor.id, orgId],
    )
  ).rows[0];
  guard(existing, "NOT_FOUND", "Register a WhatsApp phone number before updating notification consent.", 404);

  if (parsed.action === "grant") {
    guard(
      existing.verification_status === "verified",
      "WHATSAPP_CONTACT_UNVERIFIED",
      "Verify your WhatsApp contact before enabling WhatsApp notifications.",
      409,
    );
    const updated = await one(
      db,
      `UPDATE customer_whatsapp_contacts
       SET consent_status = 'granted',
           consent_purpose = $2,
           consent_source = 'customer_portal_account',
           consent_policy_version = $3,
           consent_granted_at = now(),
           consent_withdrawn_at = NULL,
           updated_at = now()
       WHERE id = $1
       RETURNING id, masked_phone, verification_status, consent_status, consent_purpose, consent_policy_version, consent_granted_at::text`,
      [existing.id, parsed.purpose, parsed.policy_version],
    );
    await db.query(
      `INSERT INTO whatsapp_consent_events (contact_id, user_id, org_id, action, purpose, policy_version, source, phone_hash)
       VALUES ($1, $2, $3, 'granted', $4, $5, 'customer_portal_account', $6)`,
      [existing.id, actor.id, orgId, parsed.purpose, parsed.policy_version, existing.phone_hash],
    );
    await audit(db, actor, "grant_whatsapp_consent", "customer_whatsapp_contacts", existing.id, {
      purpose: parsed.purpose,
      policy_version: parsed.policy_version,
    });
    return updated;
  }

  // Withdraw consent -> immediately suppress all queued/pending optional WhatsApp deliveries
  const updated = await one(
    db,
    `UPDATE customer_whatsapp_contacts
     SET consent_status = 'withdrawn',
         consent_withdrawn_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING id, masked_phone, verification_status, consent_status, consent_withdrawn_at::text`,
    [existing.id],
  );
  await db.query(
    `INSERT INTO whatsapp_consent_events (contact_id, user_id, org_id, action, source, phone_hash)
     VALUES ($1, $2, $3, 'withdrawn', 'customer_portal_account', $4)`,
    [existing.id, actor.id, orgId, existing.phone_hash],
  );
  const cancelled = (
    await db.query<{ notification_id: string }>(
      `UPDATE notification_channel_deliveries
       SET state = 'suppressed',
           error_code = 'WHATSAPP_CONSENT_WITHDRAWN',
           error_detail = 'Customer withdrew WhatsApp notification consent prior to delivery.',
           updated_at = now()
       WHERE recipient_user_id = $1
         AND channel = 'whatsapp'
         AND state IN ('queued', 'deferred', 'unknown')
       RETURNING notification_id`,
      [actor.id],
    )
  ).rows;
  for (const row of cancelled) {
    await recomputeNotificationMasterAfterWhatsApp(db, row.notification_id);
  }
  await audit(db, actor, "withdraw_whatsapp_consent", "customer_whatsapp_contacts", existing.id, {
    suppressed_queued_deliveries: cancelled.length,
  });
  return { ...updated, suppressed_queued_deliveries: cancelled.length };
}

export async function getWhatsAppChannelConfig(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "notifications.templates");
  const cfg = await one<{
    id: string;
    config_code: string;
    enabled: boolean;
    environment: "sandbox" | "live";
    business_account_id: string | null;
    phone_number_id: string | null;
    api_version: string;
    display_phone_masked: string | null;
    public_support_contact_enabled: boolean;
    public_support_phone_masked: string | null;
    verification_status: string;
    monthly_budget_cents: number | null;
    rate_limit_per_minute: number;
    docs_url: string;
    docs_verified_date: string;
    last_verified_at: string | null;
    updated_at: string;
  }>(db, `SELECT *, docs_verified_date::text, last_verified_at::text, updated_at::text FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`);

  const secrets = (
    await db.query<{ secret_name: string; environment: string; masked_hint: string }>(
      `SELECT secret_name, environment, masked_hint, created_at
       FROM integration_secrets
       WHERE provider_key = 'whatsapp_cloud' AND status = 'active'`,
    )
  ).rows;
  const templates = (
    await db.query(`SELECT * FROM whatsapp_approved_templates ORDER BY template_name ASC, locale ASC`)
  ).rows;

  // The desk reports actual channel facts without reading event payloads,
  // contact values, message bodies, secret material or provider tokens.
  const audience = await one(db, `
    SELECT count(*)::int AS registered,
      count(*) FILTER (WHERE c.verification_status='verified')::int AS verified,
      count(*) FILTER (WHERE c.verification_status='verified' AND c.consent_status='granted'
        AND u.status='active')::int AS opted_in,
      count(*) FILTER (WHERE c.verification_status='verified' AND c.consent_status='granted'
        AND u.status='active' AND c.last_inbound_message_at BETWEEN now()-interval '24 hours' AND now())::int AS in_window
    FROM customer_whatsapp_contacts c JOIN users u ON u.id=c.user_id`);
  const events = await one(db, `
    SELECT max(processed_at) AS last_processed_at, count(processed_at)::int AS processed,
      (SELECT count(*)::int FROM notification_delivery_attempts WHERE provider='whatsapp_cloud'
        AND state IN ('submitted','delivered','read','unknown')
        AND created_at>=now()-interval '1 minute') AS attempts_in_minute
    FROM whatsapp_webhook_events`);
  const spend = (await db.query(`
    SELECT c.currency,(c.is_test OR coalesce(d.provider_message_id LIKE 'wamid.sandbox.%',false)) AS test_scope,
       count(*)::int AS records, count(*) FILTER (WHERE c.cost_basis='unknown')::int AS pending,
       sum(c.amount_cents) FILTER (WHERE c.cost_basis='actual_provider_bill') AS actual_cents,
       sum(c.amount_cents) FILTER (WHERE c.cost_basis='estimated_rate') AS estimate_cents
    FROM notification_channel_cost_ledger c JOIN notification_channel_deliveries d ON d.id=c.channel_delivery_id
    WHERE c.channel='whatsapp' AND c.recorded_at>=date_trunc('month',now())
    GROUP BY 1,2 ORDER BY 2,1`)).rows;
  const receipts = (await db.query(`
    SELECT template_code,rendered_locale,state,error_code,submitted_at,delivered_at,read_at,updated_at,
      CASE WHEN is_test OR provider_message_id LIKE 'wamid.sandbox.%' THEN 'sandbox'
        WHEN provider_message_id IS NOT NULL THEN 'provider' ELSE 'unconfirmed' END AS scope
    FROM notification_channel_deliveries WHERE channel='whatsapp'
    ORDER BY updated_at DESC,id LIMIT 40`)).rows;
  return { config: cfg, configured_secrets: secrets, templates, audience, events, spend, receipts };
}

export async function saveWhatsAppChannelSecret(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const parsed = adminWhatsAppSecretSchema.parse(rawInput ?? {});
  await lock(db, "wa-secret:" + parsed.environment + ":" + parsed.secret_name);
  const val = parsed.secret_value.trim();
  const maskedHint = val.length <= 8 ? "****" : `${val.slice(0, 4)}****${val.slice(-4)}`;

  await db.query(
    `UPDATE integration_secrets
     SET status = 'rotated', rotated_by = $3, rotated_at = now()
     WHERE provider_key = 'whatsapp_cloud' AND environment = $1 AND secret_name = $2 AND status = 'active'`,
    [parsed.environment, parsed.secret_name, actor.id],
  );
  const inserted = await one<{ id: string; masked_hint: string }>(
    db,
    `INSERT INTO integration_secrets (
       provider_key, environment, secret_name, ciphertext, masked_hint, status, created_by
     ) VALUES ('whatsapp_cloud', $1, $2, $3, $4, 'active', $5)
     RETURNING id, masked_hint`,
    [parsed.environment, parsed.secret_name, seal(val), maskedHint, actor.id],
  );
  await audit(db, actor, "save_whatsapp_secret", "integration_secrets", inserted.id, {
    environment: parsed.environment,
    secret_name: parsed.secret_name,
    masked_hint: maskedHint,
  });
  return { secret_id: inserted.id, environment: parsed.environment, secret_name: parsed.secret_name, masked_hint: maskedHint };
}

export async function updateWhatsAppChannelConfig(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const parsed = adminWhatsAppConfigSchema.parse(rawInput ?? {});

  const current = await one<{
    id: string;
    enabled: boolean;
    environment: "sandbox" | "live";
    business_account_id: string | null;
    phone_number_id: string | null;
    verification_status: string;
    public_support_contact_enabled: boolean;
    public_support_phone_masked: string | null;
    updated_at: string;
  }>(db, `SELECT *, updated_at::text FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT' FOR UPDATE`);
  guard(!parsed.expected_updated_at || current.updated_at === parsed.expected_updated_at,
    "VERSION_CONFLICT", "Channel settings have changed. Refresh before saving.", 409);
  for (const masked of [parsed.display_phone_masked, parsed.public_support_phone_masked]) {
    guard(!masked || (/[*•]{2,}/.test(masked) && !/\d{5}/.test(masked)), "WHATSAPP_CONFIG_INCOMPLETE",
      "Only masked phone numbers can be displayed.", 422);
  }

  const nextEnv = parsed.environment ?? current.environment;
  const nextWaba = parsed.business_account_id !== undefined ? parsed.business_account_id : current.business_account_id;
  const nextPhoneId = parsed.phone_number_id !== undefined ? parsed.phone_number_id : current.phone_number_id;
  const identityChanged = current.environment !== nextEnv || current.business_account_id !== nextWaba ||
    current.phone_number_id !== nextPhoneId;
  const nextVerStatus = parsed.verification_status ?? (identityChanged ? "pending_verification" : current.verification_status);
  const nextEnabled = parsed.enabled !== undefined ? parsed.enabled : current.enabled;
  const nextPublicSupportEnabled =
    parsed.public_support_contact_enabled !== undefined
      ? parsed.public_support_contact_enabled
      : current.public_support_contact_enabled;
  const nextPublicSupportPhone =
    parsed.public_support_phone_masked !== undefined
      ? parsed.public_support_phone_masked
      : current.public_support_phone_masked;

  guard(!identityChanged || !current.enabled || (!nextEnabled && !nextPublicSupportEnabled),
    "WHATSAPP_CONFIG_INCOMPLETE", "Disable sending before changing the account, number or environment.", 409);
  if (nextPublicSupportEnabled) {
    guard(
      nextVerStatus === "verified" && Boolean(nextPublicSupportPhone?.trim()),
      "WHATSAPP_CONFIG_INCOMPLETE",
      "Public WhatsApp support contact can only be enabled when verified and a masked support phone is provided.",
      409,
    );
  }

  if (nextEnabled) {
    guard(
      nextVerStatus === "verified",
      "WHATSAPP_CHANNEL_UNVERIFIED",
      "WhatsApp Cloud API cannot be enabled until Business Account & Phone Number ID verification completes.",
      409,
    );
    guard(
      Boolean(nextWaba && nextPhoneId),
      "WHATSAPP_CONFIG_INCOMPLETE",
      "Meta Business Account ID and Phone Number ID are required before enabling WhatsApp.",
      409,
    );
    const hasToken = await loadActiveWhatsAppSecret(db, nextEnv, "access_token");
    guard(
      Boolean(hasToken),
      "WHATSAPP_SECRET_MISSING",
      "Encrypted Meta WhatsApp Cloud API access_token must be stored before enabling.",
      409,
    );
  }

  const updated = await one(
    db,
    `UPDATE whatsapp_channel_config
     SET enabled = $1,
         environment = $2,
         business_account_id = $3,
         phone_number_id = $4,
         api_version = COALESCE($5, api_version),
         display_phone_masked = COALESCE($6, display_phone_masked),
         public_support_contact_enabled = COALESCE($7, public_support_contact_enabled),
         public_support_phone_masked = COALESCE($8, public_support_phone_masked),
         verification_status = $9,
         monthly_budget_cents = COALESCE($10, monthly_budget_cents),
         rate_limit_per_minute = COALESCE($11, rate_limit_per_minute),
         last_verified_at = CASE WHEN $9 <> 'verified' THEN NULL WHEN $13 THEN now()
           ELSE COALESCE(last_verified_at, now()) END,
         updated_by = $12,
         updated_at = now()
     WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'
     RETURNING *`,
    [
      nextEnabled,
      nextEnv,
      nextWaba,
      nextPhoneId,
      parsed.api_version ?? null,
      parsed.display_phone_masked ?? null,
      parsed.public_support_contact_enabled ?? null,
      parsed.public_support_phone_masked ?? null,
      nextVerStatus,
      parsed.monthly_budget_cents ?? null,
      parsed.rate_limit_per_minute ?? null,
      actor.id,
      identityChanged,
    ],
  );

  await db.query(
    `UPDATE integration_providers
     SET enabled = $1,
         environment = $2,
         lifecycle_state = CASE WHEN $1 THEN 'enabled' WHEN $3 = 'verified' THEN 'verified' ELSE 'configured' END,
         health_status = CASE WHEN $1 THEN 'healthy' ELSE 'unconfigured' END,
         updated_at = now()
     WHERE provider_key = 'whatsapp_cloud'`,
    [nextEnabled, nextEnv, nextVerStatus],
  );

  await audit(db, actor, "update_whatsapp_channel_config", "whatsapp_channel_config", String(current.id), {
    enabled: nextEnabled,
    environment: nextEnv,
    verification_status: nextVerStatus,
  });
  return updated;
}

export async function upsertWhatsAppApprovedTemplate(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "notifications.templates");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const parsed = adminWhatsAppTemplateSchema.parse(rawInput ?? {});
  const canonicalLocale = parsed.locale.replace("-", "_") === "zh_CN" ? "zh_CN" : "en_US";
  const row = await one(
    db,
    `INSERT INTO whatsapp_approved_templates (
       template_name, locale, category, meta_status, variable_count, body_preview, meta_template_id, updated_by, last_synced_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (template_name, locale) DO UPDATE SET
       category = excluded.category,
       meta_status = excluded.meta_status,
       variable_count = excluded.variable_count,
       body_preview = excluded.body_preview,
       meta_template_id = COALESCE(excluded.meta_template_id, whatsapp_approved_templates.meta_template_id),
       updated_by = excluded.updated_by,
       last_synced_at = now(),
       updated_at = now()
     RETURNING *`,
    [
      parsed.template_name,
      canonicalLocale,
      parsed.category,
      parsed.meta_status,
      parsed.variable_count,
      parsed.body_preview,
      parsed.meta_template_id ?? null,
      actor.id,
    ],
  );
  await audit(db, actor, "sync_whatsapp_template", "whatsapp_approved_templates", String(row.id), {
    template_name: parsed.template_name,
    locale: canonicalLocale,
    meta_status: parsed.meta_status,
  });
  return row;
}

export type WhatsAppEligibilityResult = {
  eligible: boolean;
  reason_code: string | null;
  reason_message: string | null;
  contact_id: string | null;
  masked_phone: string | null;
  recipient_e164: string | null;
  send_mode: "approved_template" | "customer_service_window_24h" | null;
  approved_template_name: string | null;
  approved_template_locale: string | null;
  channel_environment: "sandbox" | "live";
  phone_number_id: string | null;
  api_version: string;
};

export async function evaluateWhatsAppSendEligibility(
  db: Pick<DB, "query">,
  userId: string,
  opts: { templateName?: string | null; locale?: string | null; allowFreeText?: boolean; ignoreRateLimit?: boolean } = {},
): Promise<WhatsAppEligibilityResult> {
  const cfg = (
    await db.query<{
      enabled: boolean;
      environment: "sandbox" | "live";
      business_account_id: string | null;
      phone_number_id: string | null;
      api_version: string;
      verification_status: string;
      monthly_budget_cents: number | null;
      rate_limit_per_minute: number;
    }>(`SELECT * FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`)
  ).rows[0];

  const env = cfg?.environment ?? "sandbox";
  const baseFail = (code: string, msg: string, contactId: string | null = null, masked: string | null = null): WhatsAppEligibilityResult => ({
    eligible: false,
    reason_code: code,
    reason_message: msg,
    contact_id: contactId,
    masked_phone: masked,
    recipient_e164: null,
    send_mode: null,
    approved_template_name: null,
    approved_template_locale: null,
    channel_environment: env,
    phone_number_id: cfg?.phone_number_id ?? null,
    api_version: cfg?.api_version ?? "v21.0",
  });

  if (!cfg || !cfg.enabled || cfg.verification_status !== "verified" || !cfg.phone_number_id || !cfg.business_account_id) {
    return baseFail(
      "WHATSAPP_CHANNEL_DISABLED",
      "WhatsApp Cloud API channel is unverified or disabled.",
    );
  }

  const token = await loadActiveWhatsAppSecret(db, env, "access_token");
  if (!token) {
    return baseFail("WHATSAPP_SECRET_MISSING", "Meta WhatsApp Cloud API access_token is not configured.");
  }

  const userRow = (await db.query<{ status: string }>(`SELECT status FROM users WHERE id = $1`, [userId])).rows[0];
  if (!userRow || userRow.status !== "active") {
    return baseFail("RECIPIENT_INACTIVE", "Recipient user account is not active.");
  }

  const contact = (
    await db.query<{
      id: string;
      e164_phone_ciphertext: Buffer;
      masked_phone: string;
      verification_status: string;
      consent_status: string;
      last_inbound_message_at: Date | null;
    }>(
      `SELECT id, e164_phone_ciphertext, masked_phone, verification_status, consent_status, last_inbound_message_at
       FROM customer_whatsapp_contacts WHERE user_id = $1`,
      [userId],
    )
  ).rows[0];

  if (!contact) {
    return baseFail("WHATSAPP_NO_CONTACT", "Customer has not registered a WhatsApp contact number.");
  }
  if (contact.verification_status !== "verified") {
    return baseFail(
      "WHATSAPP_CONTACT_UNVERIFIED",
      "Customer WhatsApp number has not been verified.",
      contact.id,
      contact.masked_phone,
    );
  }
  if (contact.consent_status !== "granted") {
    return baseFail(
      "WHATSAPP_CONSENT_WITHDRAWN",
      "Customer has not granted active WhatsApp notification consent.",
      contact.id,
      contact.masked_phone,
    );
  }

  if (cfg.monthly_budget_cents !== null) {
    const spent = (
      await db.query<{ total: number }>(
        `SELECT COALESCE(SUM(amount_cents), 0)::int AS total
         FROM notification_channel_cost_ledger
         WHERE channel = 'whatsapp' AND is_test = false AND recorded_at >= date_trunc('month', now())`,
      )
    ).rows[0]!.total;
    if (spent >= cfg.monthly_budget_cents) {
      return baseFail(
        "WHATSAPP_BUDGET_EXCEEDED",
        "Monthly WhatsApp channel spend cap reached.",
        contact.id,
        contact.masked_phone,
      );
    }
  }

  if (!opts.ignoreRateLimit) {
    const recentCount = (
      await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt
         FROM notification_delivery_attempts
         WHERE provider = 'whatsapp_cloud'
           AND state IN ('submitted', 'delivered', 'read', 'unknown')
           AND created_at >= now() - interval '1 minute'`,
      )
    ).rows[0]?.cnt ?? 0;
    if (recentCount >= cfg.rate_limit_per_minute) {
      return baseFail(
        "WHATSAPP_RATE_LIMITED",
        `WhatsApp rate limit reached (${cfg.rate_limit_per_minute}/min); send deferred.`,
        contact.id,
        contact.masked_phone,
      );
    }
  }

  const e164 = unseal(contact.e164_phone_ciphertext);
  const waTemplateName = opts.templateName?.replace(/\./g, "_").toLowerCase();
  const localeCandidates = opts.locale?.replace("-", "_") === "zh_CN" ? ["zh-CN", "zh_CN"] : ["en-US", "en_US"];

  if (waTemplateName) {
    const tpl = (
      await db.query<{ template_name: string; locale: string; meta_status: string }>(
        `SELECT template_name, locale, meta_status
         FROM whatsapp_approved_templates
         WHERE template_name = $1 AND locale = ANY($2::text[])
         ORDER BY CASE WHEN locale IN ('zh_CN', 'en_US') THEN 0 ELSE 1 END, last_synced_at DESC
         LIMIT 1`,
        [waTemplateName, localeCandidates],
      )
    ).rows[0];
    if (tpl && tpl.meta_status === "APPROVED") {
      return {
        eligible: true,
        reason_code: null,
        reason_message: null,
        contact_id: contact.id,
        masked_phone: contact.masked_phone,
        recipient_e164: e164,
        send_mode: "approved_template",
        approved_template_name: tpl.template_name,
        approved_template_locale: tpl.locale,
        channel_environment: env,
        phone_number_id: cfg.phone_number_id,
        api_version: cfg.api_version,
      };
    }
    if (!opts.allowFreeText) {
      return baseFail(
        "WHATSAPP_TEMPLATE_UNAPPROVED",
        `Meta WhatsApp template '${waTemplateName}' is missing or not APPROVED (${tpl?.meta_status ?? "none"}).`,
        contact.id,
        contact.masked_phone,
      );
    }
  }

  // Free-text fallback strictly requires an active <=24h verified Meta inbound customer-service window.
  const inboundAge = contact.last_inbound_message_at
    ? Date.now() - new Date(contact.last_inbound_message_at).getTime() : Infinity;
  const within24h = inboundAge >= 0 && inboundAge <= 24 * 3600 * 1000;
  if (!within24h) {
    return baseFail(
      "WHATSAPP_24H_WINDOW_CLOSED",
      "Free-text WhatsApp messages require a verified customer inbound message within the past 24 hours; use an APPROVED Meta template instead.",
      contact.id,
      contact.masked_phone,
    );
  }

  return {
    eligible: true,
    reason_code: null,
    reason_message: null,
    contact_id: contact.id,
    masked_phone: contact.masked_phone,
    recipient_e164: e164,
    send_mode: "customer_service_window_24h",
    approved_template_name: null,
    approved_template_locale: null,
    channel_environment: env,
    phone_number_id: cfg.phone_number_id,
    api_version: cfg.api_version,
  };
}

type LiveWhatsAppClaim = {
  deliveryId: string;
  notificationId: string;
  attemptNo: number;
  endpoint: string;
  accessToken: string;
  bodyPayload: Record<string, unknown>;
  maskedPhone: string | null;
  sendMode: "approved_template" | "customer_service_window_24h";
  isTest: boolean;
};

type WhatsAppClaimOutcome =
  | { resolved: true; outcome: { delivery_id: string; state: string; provider_message_id?: string | null; send_mode?: string | null; error_code: string | null; error_message?: string | null } }
  | { resolved: false; claim: LiveWhatsAppClaim };

async function claimOrResolveWhatsAppDeliveryInTx(
  db: DB,
  channelDeliveryId: string,
  opts: { retryActorId?: string | null; retryReason?: string | null; allowFreeText?: boolean; externalCostCents?: number | null; deferLiveToWorker?: boolean } = {},
): Promise<WhatsAppClaimOutcome> {
  const row = await one<{
    id: string;
    notification_id: string;
    recipient_user_id: string;
    channel: string;
    template_code: string;
    rendered_locale: string | null;
    rendered_body: string | null;
    state: string;
    error_code: string | null;
    updated_at: Date;
    is_test: boolean;
  }>(db, `SELECT * FROM notification_channel_deliveries WHERE id = $1 FOR UPDATE`, [channelDeliveryId]);
  guard(row.channel === "whatsapp", "INVALID_STATE", "Expected a WhatsApp channel delivery.", 409);
  const canClaimState = opts.retryActorId
    ? ["failed", "deferred"].includes(row.state) ||
      (row.state === "unknown" &&
        (row.error_code !== "SUBMISSION_IN_PROGRESS" || Date.now() - new Date(row.updated_at).getTime() > 2 * 60 * 1000))
    : row.state === "queued";
  guard(
    canClaimState,
    "INVALID_STATE",
    `Cannot dispatch WhatsApp delivery in state '${row.state}'.`,
    409,
  );

  const nmRow = (
    await db.query<{ metadata: Record<string, unknown> | null }>(
      `SELECT metadata FROM notification_masters WHERE id = $1`,
      [row.notification_id],
    )
  ).rows[0];
  const allowFreeText = Boolean(opts.allowFreeText || nmRow?.metadata?.allow_whatsapp_free_text === true);

  const nextAttemptNo =
    (
      await one<{ n: number }>(
        db,
        `SELECT COALESCE(MAX(attempt_no), 0)::int + 1 AS n FROM notification_delivery_attempts WHERE channel_delivery_id = $1`,
        [row.id],
      )
    ).n;

  const elig = await evaluateWhatsAppSendEligibility(db, row.recipient_user_id, {
    templateName: row.template_code,
    locale: row.rendered_locale,
    allowFreeText,
  });

  if (!elig.eligible) {
    const nextState =
      elig.reason_code === "WHATSAPP_CONSENT_WITHDRAWN"
        ? "suppressed"
        : elig.reason_code === "WHATSAPP_RATE_LIMITED"
          ? "deferred"
          : "failed";
    await db.query(
      `UPDATE notification_channel_deliveries
       SET state = $2,
           provider = 'whatsapp_cloud',
           masked_contact = COALESCE($3, masked_contact),
           error_code = $4,
           error_detail = $5,
           failed_at = CASE WHEN $2 = 'failed' THEN now() ELSE failed_at END,
           updated_at = now()
       WHERE id = $1`,
      [row.id, nextState, elig.masked_phone, elig.reason_code, elig.reason_message],
    );
    await db.query(
      `INSERT INTO notification_delivery_attempts (
         channel_delivery_id, attempt_no, idempotency_key, provider, state, error_code, response_summary, retry_by, retry_reason
       ) VALUES ($1, $2, $3, 'whatsapp_cloud', $4, $5, $6, $7, $8)`,
      [
        row.id,
        nextAttemptNo,
        `wa:${row.id}:a${nextAttemptNo}`,
        nextState,
        elig.reason_code,
        elig.reason_message,
        opts.retryActorId ?? null,
        opts.retryReason ?? null,
      ],
    );
    await recomputeNotificationMasterAfterWhatsApp(db, row.notification_id);
    return {
      resolved: true,
      outcome: { delivery_id: row.id, state: nextState, error_code: elig.reason_code, error_message: elig.reason_message },
    };
  }

  // Strictly block real external Meta HTTP calls for sandbox, demo, or is_test deliveries.
  if (row.is_test || elig.channel_environment === "sandbox" || isDemo()) {
    const providerMsgId = `wamid.${row.is_test ? "test" : "sandbox"}.${row.id.replace(/-/g, "").slice(0, 16)}.a${nextAttemptNo}`;
    await db.query(
      `UPDATE notification_channel_deliveries
       SET state = 'submitted',
           provider = 'whatsapp_cloud',
           provider_message_id = $2,
           masked_contact = $3,
           error_code = NULL,
           error_detail = NULL,
           submitted_at = now(),
           updated_at = now()
       WHERE id = $1`,
      [row.id, providerMsgId, elig.masked_phone],
    );
    await db.query(
      `INSERT INTO notification_delivery_attempts (
         channel_delivery_id, attempt_no, idempotency_key, provider, state, provider_message_id, response_summary, retry_by, retry_reason
       ) VALUES ($1, $2, $3, 'whatsapp_cloud', 'submitted', $4, $5, $6, $7)`,
      [
        row.id,
        nextAttemptNo,
        `wa:${row.id}:a${nextAttemptNo}`,
        providerMsgId,
        `Accepted (${elig.send_mode}${row.is_test ? ", test" : ""})`,
        opts.retryActorId ?? null,
        opts.retryReason ?? null,
      ],
    );
    const costAmount = typeof opts.externalCostCents === "number" ? opts.externalCostCents : null;
    const costBasis = costAmount !== null ? "actual_provider_bill" : "unknown";
    await db.query(
      `INSERT INTO notification_channel_cost_ledger (
         channel_delivery_id, channel, provider, currency, amount_cents, cost_basis, pricing_category, is_test
       ) VALUES ($1, 'whatsapp', 'whatsapp_cloud', 'USD', $2, $3, $4, $5)`,
      // Local receipts never contribute to real provider spend, including demo deliveries.
      [row.id, costAmount, costBasis, elig.send_mode, true],
    );
    await recomputeNotificationMasterAfterWhatsApp(db, row.notification_id);
    return {
      resolved: true,
      outcome: {
        delivery_id: row.id,
        state: "submitted",
        provider_message_id: providerMsgId,
        send_mode: elig.send_mode,
        error_code: null,
      },
    };
  }

  // In caller-held DB transactions, never execute live HTTP fetch; ensure state = 'queued' for out-of-tx dispatch.
  if (opts.deferLiveToWorker) {
    await db.query(
      `UPDATE notification_channel_deliveries
       SET state = 'queued', provider = 'whatsapp_cloud', masked_contact = $2, error_code = NULL, error_detail = NULL, updated_at = now()
       WHERE id = $1`,
      [row.id, elig.masked_phone],
    );
    await recomputeNotificationMasterAfterWhatsApp(db, row.notification_id);
    return {
      resolved: true,
      outcome: { delivery_id: row.id, state: "queued", send_mode: elig.send_mode, error_code: null },
    };
  }

  const accessToken = await loadActiveWhatsAppSecret(db, "live", "access_token");
  guard(accessToken, "WHATSAPP_SECRET_MISSING", "Missing live WhatsApp Cloud API access_token.", 503);
  const endpoint = `https://graph.facebook.com/${elig.api_version}/${elig.phone_number_id}/messages`;
  const normalizedMetaLocale =
    elig.approved_template_locale?.replace("-", "_") === "zh_CN" ? "zh_CN" : "en_US";
  const bodyPayload =
    elig.send_mode === "approved_template"
      ? {
          messaging_product: "whatsapp",
          to: elig.recipient_e164!.replace(/^\+/, ""),
          type: "template",
          template: {
            name: elig.approved_template_name,
            language: { code: normalizedMetaLocale },
          },
        }
      : {
          messaging_product: "whatsapp",
          to: elig.recipient_e164!.replace(/^\+/, ""),
          type: "text",
          text: { body: (row.rendered_body ?? "").slice(0, 1024) },
        };

  await db.query(
    `UPDATE notification_channel_deliveries
     SET state = 'unknown',
         provider = 'whatsapp_cloud',
         masked_contact = $2,
         error_code = 'SUBMISSION_IN_PROGRESS',
         error_detail = NULL,
         updated_at = now()
     WHERE id = $1`,
    [row.id, elig.masked_phone],
  );
  await db.query(
    `INSERT INTO notification_delivery_attempts (
       channel_delivery_id, attempt_no, idempotency_key, provider, state, response_summary, retry_by, retry_reason
     ) VALUES ($1, $2, $3, 'whatsapp_cloud', 'unknown', 'Dispatching live Meta Graph request', $4, $5)`,
    [row.id, nextAttemptNo, `wa:${row.id}:a${nextAttemptNo}`, opts.retryActorId ?? null, opts.retryReason ?? null],
  );
  await recomputeNotificationMasterAfterWhatsApp(db, row.notification_id);

  return {
    resolved: false,
    claim: {
      deliveryId: row.id,
      notificationId: row.notification_id,
      attemptNo: nextAttemptNo,
      endpoint,
      accessToken: accessToken!,
      bodyPayload,
      maskedPhone: elig.masked_phone,
      sendMode: elig.send_mode!,
      isTest: row.is_test,
    },
  };
}

export async function dispatchWhatsAppDelivery(
  db: DB,
  channelDeliveryId: string,
  opts: { retryActorId?: string | null; retryReason?: string | null; allowFreeText?: boolean; externalCostCents?: number | null } = {},
) {
  const claimed = await claimOrResolveWhatsAppDeliveryInTx(db, channelDeliveryId, {
    ...opts,
    deferLiveToWorker: true,
  });
  return claimed.resolved ? claimed.outcome : { delivery_id: channelDeliveryId, state: "queued", error_code: null };
}

async function executeAndFinalizeLiveWhatsApp(
  claim: LiveWhatsAppClaim,
  externalCostCents?: number | null,
) {
  let deliveryState: "submitted" | "failed" = "submitted";
  let providerMsgId = "";
  let errCode: string | null = null;
  let errDetail: string | null = null;

  try {
    const resp = await fetch(claim.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${claim.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(claim.bodyPayload),
      signal: AbortSignal.timeout(10000),
    });
    const jsonResp = (await resp.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { code?: number; message?: string };
    };
    if (!resp.ok || !jsonResp.messages?.[0]?.id) {
      deliveryState = "failed";
      errCode = jsonResp.error?.code ? `META_${jsonResp.error.code}` : `HTTP_${resp.status}`;
      errDetail = jsonResp.error?.message ?? "WhatsApp Cloud API request failed.";
    } else {
      providerMsgId = jsonResp.messages[0].id;
    }
  } catch (err) {
    deliveryState = "failed";
    errCode = "WHATSAPP_NETWORK_ERROR";
    errDetail = err instanceof Error ? err.message.slice(0, 400) : "WhatsApp HTTP request failed.";
  }

  return await transaction(async (db) => {
    await db.query(
      `UPDATE notification_channel_deliveries
       SET state = $2,
           provider = 'whatsapp_cloud',
           provider_message_id = NULLIF($3, ''),
           masked_contact = $4,
           error_code = $5,
           error_detail = $6,
           submitted_at = CASE WHEN $2 = 'submitted' THEN now() ELSE submitted_at END,
           failed_at = CASE WHEN $2 = 'failed' THEN now() ELSE failed_at END,
           updated_at = now()
       WHERE id = $1`,
      [claim.deliveryId, deliveryState, providerMsgId, claim.maskedPhone, errCode, errDetail],
    );
    await db.query(
      `UPDATE notification_delivery_attempts
       SET state = $3,
           provider_message_id = NULLIF($4, ''),
           error_code = $5,
           response_summary = $6
       WHERE channel_delivery_id = $1 AND attempt_no = $2`,
      [
        claim.deliveryId,
        claim.attemptNo,
        deliveryState,
        providerMsgId,
        errCode,
        deliveryState === "submitted" ? `Accepted (${claim.sendMode})` : errDetail,
      ],
    );
    if (deliveryState === "submitted") {
      const costAmount = typeof externalCostCents === "number" ? externalCostCents : null;
      const costBasis = costAmount !== null ? "actual_provider_bill" : "unknown";
      await db.query(
        `INSERT INTO notification_channel_cost_ledger (
           channel_delivery_id, channel, provider, currency, amount_cents, cost_basis, pricing_category, is_test
         ) VALUES ($1, 'whatsapp', 'whatsapp_cloud', 'USD', $2, $3, $4, $5)`,
        [claim.deliveryId, costAmount, costBasis, claim.sendMode, claim.isTest],
      );
    }
    await recomputeNotificationMasterAfterWhatsApp(db, claim.notificationId);
    return {
      delivery_id: claim.deliveryId,
      state: deliveryState,
      provider_message_id: providerMsgId || null,
      send_mode: claim.sendMode,
      error_code: errCode,
    };
  });
}

export async function dispatchWhatsAppDeliveryOutOfTx(
  channelDeliveryId: string,
  opts: { retryActorId?: string | null; retryReason?: string | null; allowFreeText?: boolean; externalCostCents?: number | null } = {},
) {
  const claimed = await transaction((db) =>
    claimOrResolveWhatsAppDeliveryInTx(db, channelDeliveryId, { ...opts, deferLiveToWorker: false }),
  );
  if (claimed.resolved) return claimed.outcome;
  return executeAndFinalizeLiveWhatsApp(claimed.claim, opts.externalCostCents);
}

export async function dispatchNextQueuedWhatsAppForWorker(maxAttempts: number): Promise<boolean> {
  const claimed = await transaction(async (db) => {
    const row = (
      await db.query<{ id: string }>(
        `SELECT ncd.id
         FROM notification_channel_deliveries ncd
         WHERE ncd.channel = 'whatsapp'
           AND ncd.state = 'queued'
           AND (SELECT count(*)::int FROM notification_delivery_attempts a WHERE a.channel_delivery_id = ncd.id) < $1
         ORDER BY ncd.created_at ASC
         LIMIT 1 FOR UPDATE OF ncd SKIP LOCKED`,
        [maxAttempts],
      )
    ).rows[0];
    if (!row) return null;
    return claimOrResolveWhatsAppDeliveryInTx(db, row.id, { deferLiveToWorker: false });
  });
  if (!claimed) return false;
  if (!claimed.resolved) {
    await executeAndFinalizeLiveWhatsApp(claimed.claim);
  }
  return true;
}

export async function verifyMetaWebhookChallenge(
  db: Pick<DB, "query">,
  mode: string | null,
  token: string | null,
  challenge: string | null,
) {
  guard(mode === "subscribe" && Boolean(challenge), "INVALID_REQUEST", "Invalid WhatsApp webhook verification challenge.", 400);
  const cfg = (
    await db.query<{ environment: "sandbox" | "live" }>(
      `SELECT environment FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`,
    )
  ).rows[0];
  const expected = await loadActiveWhatsAppSecret(db, cfg?.environment ?? "sandbox", "verify_token");
  guard(Boolean(expected) && token === expected, "FORBIDDEN", "WhatsApp webhook verify_token mismatch.", 403);
  return challenge!;
}

export async function receiveMetaWhatsAppWebhook(
  db: DB,
  req: Request,
  rawBody: string,
) {
  const cfg = (
    await db.query<{ environment: "sandbox" | "live" }>(
      `SELECT environment FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`,
    )
  ).rows[0];
  const appSecret = await loadActiveWhatsAppSecret(db, cfg?.environment ?? "sandbox", "app_secret");
  guard(Boolean(appSecret), "WEBHOOK_SECRET_MISSING", "Meta WhatsApp app_secret is not configured.", 403);

  const sigHeader = req.headers.get("x-hub-signature-256")?.trim() ?? "";
  guard(sigHeader.startsWith("sha256="), "INVALID_SIGNATURE", "Missing x-hub-signature-256 header.", 401);
  const expectedHex = createHmac("sha256", appSecret!).update(rawBody, "utf8").digest("hex");
  const receivedHex = sigHeader.slice(7);
  const validSig =
    expectedHex.length === receivedHex.length &&
    timingSafeEqual(Buffer.from(expectedHex, "utf8"), Buffer.from(receivedHex, "utf8"));
  guard(validSig, "INVALID_SIGNATURE", "WhatsApp webhook signature verification failed.", 401);

  const eventHash = hash(rawBody);
  const payload = JSON.parse(rawBody) as {
    entry?: Array<{
      changes?: Array<{
        value?: {
          statuses?: Array<{ id?: string; status?: string; timestamp?: string; errors?: Array<{ code?: number; title?: string }> }>;
          messages?: Array<{ from?: string; id?: string; timestamp?: string }>;
        };
      }>;
    }>;
  };

  const inserted = (
    await db.query<{ id: string }>(
      `INSERT INTO whatsapp_webhook_events (event_hash, event_kind, payload)
       VALUES ($1, 'status', $2::jsonb)
       ON CONFLICT (event_hash) DO NOTHING
       RETURNING id`,
      [eventHash, rawBody],
    )
  ).rows[0];
  if (!inserted) {
    return { received: true, duplicate: true };
  }

  let updatedDeliveries = 0;
  let inboundWindowsRefreshed = 0;

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const val = change.value;
      for (const st of val?.statuses ?? []) {
        if (!st.id || !st.status) continue;
        const mappedState =
          st.status === "sent"
            ? "submitted"
            : st.status === "delivered"
              ? "delivered"
              : st.status === "read"
                ? "read"
                : st.status === "failed"
                  ? "failed"
                  : null;
        if (!mappedState) continue;
        const dRow = (
          await db.query<{ id: string; notification_id: string; state: string }>(
            `SELECT id, notification_id, state FROM notification_channel_deliveries
             WHERE channel = 'whatsapp' AND provider_message_id = $1 FOR UPDATE`,
            [st.id],
          )
        ).rows[0];
        if (!dRow) continue;
        const stateRank: Record<string, number> = {
          queued: 0,
          deferred: 0,
          unknown: 0,
          submitted: 1,
          failed: 2,
          delivered: 3,
          read: 4,
          suppressed: 5,
          cancelled: 5,
        };
        const currentRank = stateRank[dRow.state] ?? 0;
        const incomingRank = stateRank[mappedState] ?? 0;
        const allowTransition = incomingRank > currentRank;
        const errInfo = st.errors?.[0];
        if (allowTransition) {
          await db.query(
            `UPDATE notification_channel_deliveries
             SET state = $2,
                 error_code = COALESCE($3, error_code),
                 error_detail = COALESCE($4, error_detail),
                 delivered_at = CASE WHEN $2 IN ('delivered', 'read') THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
                 read_at = CASE WHEN $2 = 'read' THEN COALESCE(read_at, now()) ELSE read_at END,
                 failed_at = CASE WHEN $2 = 'failed' THEN COALESCE(failed_at, now()) ELSE failed_at END,
                 updated_at = now()
             WHERE id = $1`,
            [dRow.id, mappedState, errInfo?.code ? `META_${errInfo.code}` : null, errInfo?.title ?? null],
          );
          await recomputeNotificationMasterAfterWhatsApp(db, dRow.notification_id);
          updatedDeliveries += 1;
        }
        const attemptNo =
          (
            await one<{ n: number }>(
              db,
              `SELECT COALESCE(MAX(attempt_no), 0)::int + 1 AS n FROM notification_delivery_attempts WHERE channel_delivery_id = $1`,
              [dRow.id],
            )
          ).n;
        await db.query(
          `INSERT INTO notification_delivery_attempts (
             channel_delivery_id, attempt_no, idempotency_key, provider, state, provider_message_id, provider_event_id, error_code, response_summary
           ) VALUES ($1, $2, $3, 'whatsapp_cloud', $4, $5, $6, $7, $8)`,
          [
            dRow.id,
            attemptNo,
            `wa-wh:${eventHash}:${dRow.id}:${attemptNo}`,
            mappedState,
            st.id,
            eventHash.slice(0, 24),
            errInfo?.code ? `META_${errInfo.code}` : null,
            allowTransition
              ? `Meta webhook status: ${st.status}`
              : `Meta webhook stale status ignored (${st.status} while ${dRow.state})`,
          ],
        );
      }

      for (const msg of val?.messages ?? []) {
        // Only a signed provider message's original UTC timestamp opens this
        // window. A delayed batch must not buy another 24 hours on arrival.
        if (!msg.from || !msg.id || !/^\d{1,11}$/.test(msg.timestamp ?? "")) continue;
        const sentAt = Number(msg.timestamp);
        if (!Number.isSafeInteger(sentAt) || sentAt <= 0) continue;
        const rawFrom = msg.from.startsWith("+") ? msg.from : `+${msg.from}`;
        const pHash = hash(`whatsapp-e164:${rawFrom}`);
        const res = await db.query(
          `UPDATE customer_whatsapp_contacts
           SET last_inbound_message_at = to_timestamp($2), updated_at = now()
           WHERE phone_hash = $1 AND to_timestamp($2) <= clock_timestamp()
             AND (last_inbound_message_at IS NULL OR last_inbound_message_at < to_timestamp($2))`,
          [pHash, sentAt],
        );
        inboundWindowsRefreshed += res.rowCount ?? 0;
      }
    }
  }

  await db.query(`UPDATE whatsapp_webhook_events SET processed_at = now() WHERE id = $1`, [inserted.id]);
  return {
    received: true,
    duplicate: false,
    updated_deliveries: updatedDeliveries,
    inbound_windows_refreshed: inboundWindowsRefreshed,
  };
}
