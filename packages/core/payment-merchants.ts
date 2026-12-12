import Stripe from "stripe";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { emitActiveSuperAdminEvent } from "./communications";
import { decryptSecret, encryptSecret } from "./crypto";
import { maskSecret, recordIntegrationEvent } from "./integrations-admin";
import { stripeSettingsFromDb, stripeSettlementCredentials } from "./integrations";
import { requireStaffPermission } from "./rbac-admin";

export type StripeClientFactory = (
  apiKey: string,
  options?: Stripe.StripeConfig,
) => Stripe;

let testStripeFactory: StripeClientFactory | null = null;

/**
 * Registers an isolated Stripe client factory for NODE_ENV === "test" multi-merchant suites.
 * Production and staging builds ignore custom factories completely.
 */
export function registerStripeClientFactory(factory: StripeClientFactory | null): void {
  testStripeFactory = process.env.NODE_ENV === "test" ? factory : null;
}

export function createStripeClient(apiKey: string, options: Stripe.StripeConfig = {}): Stripe {
  if (process.env.NODE_ENV === "test" && testStripeFactory) {
    return testStripeFactory(apiKey, options);
  }
  return new Stripe(apiKey, {
    timeout: 10_000,
    maxNetworkRetries: 1,
    ...options,
  });
}

export const saveMerchantSecretSchema = z.object({
  secret_name: z.enum(["secret_key", "webhook_secret", "publishable_key", "client_id", "client_secret"]),
  secret_value: z.string().trim().min(6).max(4000),
  grace_hours: z.number().int().min(1).max(336).default(72),
});

export const revokeMerchantSecretSchema = z.object({
  secret_name: z.enum(["secret_key", "webhook_secret", "publishable_key", "client_id", "client_secret"]),
  reason: z.string().trim().min(4).max(300),
});

export const switchPrimaryMerchantSchema = z.object({
  demote_previous_to: z.enum(["legacy_only", "paused"]).default("legacy_only"),
  reason: z.string().trim().min(4).max(400),
});

export const transitionPaymentMerchantSchema = z.object({
  status: z.enum(["accepting_new", "legacy_only", "paused", "revoked", "retired"]),
  force_with_open_obligations: z.boolean().default(false),
  reason: z.string().trim().min(4).max(400),
});

export const reconcileByMerchantFilterSchema = z.object({
  merchant_instance_id: z.uuid().optional(),
  provider: z.enum(["stripe", "paypal_manual", "paypal_auto"]).optional(),
  environment: z.enum(["sandbox", "live"]).optional(),
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

interface MerchantRow {
  id: string;
  instance_code: string;
  provider: "stripe" | "paypal_manual" | "paypal_auto";
  environment: "sandbox" | "live";
  legal_entity_id: string;
  external_account_id: string;
  supported_currencies: string[];
  settlement_account_masked: string;
  status: "accepting_new" | "legacy_only" | "paused" | "revoked" | "retired";
  is_primary_for_new_orders: boolean;
  config_version: number;
  webhook_endpoint_path: string | null;
  webhook_verified_at: string | null;
  last_health_status: string;
  last_checked_at: string | null;
  last_check_summary: string | null;
  entity_code?: string;
  legal_name?: string;
  entity_status?: string;
}

export interface MerchantStripeCredentialResolution {
  available: boolean;
  source: "merchant_vault" | "legacy_global" | "unavailable";
  reason?: string;
  merchantInstanceId: string | null;
  instanceCode: string | null;
  legalEntityId: string | null;
  externalAccountId: string | null;
  credentialVersion: number | null;
  mode: "test" | "live" | null;
  environment: "sandbox" | "live" | null;
  key?: string;
  webhook?: string;
}

export interface WebhookVerificationCandidate {
  merchantInstanceId: string | null;
  instanceCode: string | null;
  legalEntityId: string | null;
  externalAccountId: string | null;
  environment: "sandbox" | "live";
  mode: "test" | "live";
  secret: string;
  matchedViaGraceSecret: boolean;
}

function validateMerchantSecretFormat(
  provider: string,
  environment: "sandbox" | "live",
  secretName: string,
  value: string,
) {
  if (provider === "stripe") {
    if (secretName === "secret_key") {
      const ok = environment === "live" ? /^(sk|rk)_live_\S+$/.test(value) : /^(sk|rk)_test_\S+$/.test(value);
      guard(
        ok,
        "SECRET_FORMAT_INVALID",
        `Stripe secret_key must start with ${environment === "live" ? "sk_live_ / rk_live_" : "sk_test_ / rk_test_"} matching ${environment}.`,
        400,
      );
    } else if (secretName === "webhook_secret") {
      guard(/^whsec_\S+$/.test(value), "SECRET_FORMAT_INVALID", "Stripe webhook_secret must start with whsec_.", 400);
    } else if (secretName === "publishable_key") {
      const ok = environment === "live" ? /^pk_live_\S+$/.test(value) : /^pk_test_\S+$/.test(value);
      guard(
        ok,
        "SECRET_FORMAT_INVALID",
        `Stripe publishable_key must start with ${environment === "live" ? "pk_live_" : "pk_test_"}.`,
        400,
      );
    }
  }
}

async function resolveActiveMerchantSecretValue(
  db: Pick<DB, "query">,
  merchantInstanceId: string,
  secretName: string,
): Promise<{ value: string; keyVersion: number } | null> {
  const row = (
    await db.query<{ ciphertext: Buffer; key_version: number }>(
      `select ciphertext, key_version
       from merchant_instance_secrets
       where merchant_instance_id = $1 and secret_name = $2 and status = 'active'
       limit 1`,
      [merchantInstanceId, secretName],
    )
  ).rows[0];
  if (!row) return null;
  return {
    value: decryptSecret(row.ciphertext),
    keyVersion: row.key_version,
  };
}

export async function resolvePrimaryActiveMerchant(
  db: Pick<DB, "query">,
  provider: "stripe" | "paypal_manual" | "paypal_auto",
  environment?: "sandbox" | "live",
): Promise<MerchantRow | null> {
  if (environment) {
    return (
      (
        await db.query<MerchantRow>(
          `select m.*, le.entity_code, le.legal_name, le.status as entity_status
           from merchant_instances m
           join legal_entities le on le.id = m.legal_entity_id
           where m.provider = $1 and m.environment = $2
             and m.status = 'accepting_new' and m.is_primary_for_new_orders = true
           limit 1`,
          [provider, environment],
        )
      ).rows[0] ?? null
    );
  }
  return (
    (
      await db.query<MerchantRow>(
        `select m.*, le.entity_code, le.legal_name, le.status as entity_status
         from merchant_instances m
         join legal_entities le on le.id = m.legal_entity_id
         where m.provider = $1
           and m.status = 'accepting_new' and m.is_primary_for_new_orders = true
         order by (m.environment = 'live') desc, m.updated_at desc
         limit 1`,
        [provider],
      )
    ).rows[0] ?? null
  );
}

/**
 * Authoritative multi-merchant Stripe credential resolver (replaces single global-env fallback when merchant vaults exist).
 * - If `merchantInstanceId` is provided: resolves STRICTLY from that instance (accepting_new, legacy_only, paused), never falling back across merchants.
 * - If omitted and `forNewCheckout` is true: resolves the active primary Stripe merchant_instance (if vaulted) or falls back cleanly to legacy single-merchant settings.
 */
export async function resolveMerchantStripeCredentials(
  db: Pick<DB, "query">,
  opts: {
    merchantInstanceId?: string | null;
    mode?: "test" | "live" | null;
    forNewCheckout?: boolean;
  },
): Promise<MerchantStripeCredentialResolution> {
  if (opts.merchantInstanceId) {
    const inst = (
      await db.query<MerchantRow>(
        `select * from merchant_instances where id = $1 limit 1`,
        [opts.merchantInstanceId],
      )
    ).rows[0];
    if (!inst) {
      return {
        available: false,
        source: "unavailable",
        reason: "ORIGINAL_MERCHANT_UNAVAILABLE",
        merchantInstanceId: opts.merchantInstanceId,
        instanceCode: null,
        legalEntityId: null,
        externalAccountId: null,
        credentialVersion: null,
        mode: null,
        environment: null,
      };
    }
    const mode: "test" | "live" = inst.environment === "live" ? "live" : "test";
    if (inst.provider !== "stripe") {
      return {
        available: false,
        source: "unavailable",
        reason: "ORIGINAL_MERCHANT_PROVIDER_MISMATCH",
        merchantInstanceId: inst.id,
        instanceCode: inst.instance_code,
        legalEntityId: inst.legal_entity_id,
        externalAccountId: inst.external_account_id,
        credentialVersion: inst.config_version,
        mode,
        environment: inst.environment,
      };
    }
    if (inst.status === "revoked" || inst.status === "retired") {
      return {
        available: false,
        source: "unavailable",
        reason: `ORIGINAL_MERCHANT_${inst.status.toUpperCase()}`,
        merchantInstanceId: inst.id,
        instanceCode: inst.instance_code,
        legalEntityId: inst.legal_entity_id,
        externalAccountId: inst.external_account_id,
        credentialVersion: inst.config_version,
        mode,
        environment: inst.environment,
      };
    }
    const [secKey, secWh] = await Promise.all([
      resolveActiveMerchantSecretValue(db, inst.id, "secret_key"),
      resolveActiveMerchantSecretValue(db, inst.id, "webhook_secret"),
    ]);
    if (!secKey) {
      return {
        available: false,
        source: "unavailable",
        reason: "ORIGINAL_MERCHANT_SECRET_MISSING",
        merchantInstanceId: inst.id,
        instanceCode: inst.instance_code,
        legalEntityId: inst.legal_entity_id,
        externalAccountId: inst.external_account_id,
        credentialVersion: inst.config_version,
        mode,
        environment: inst.environment,
      };
    }
    return {
      available: true,
      source: "merchant_vault",
      merchantInstanceId: inst.id,
      instanceCode: inst.instance_code,
      legalEntityId: inst.legal_entity_id,
      externalAccountId: inst.external_account_id,
      credentialVersion: secKey.keyVersion,
      mode,
      environment: inst.environment,
      key: secKey.value,
      webhook: secWh?.value,
    };
  }

  if (opts.forNewCheckout) {
    const globalCfg = await stripeSettingsFromDb(db);
    const [primary, anyVaultSecrets] = await Promise.all([
      resolvePrimaryActiveMerchant(db, "stripe", globalCfg.environment),
      db.query<{ c: number }>(
        `select count(*)::int as c
         from merchant_instance_secrets mis
         join merchant_instances mi on mi.id = mis.merchant_instance_id
         where mi.provider = 'stripe' and mi.environment = $1`,
        [globalCfg.environment],
      ),
    ]);
    const hasVaultSecretsInEnv = (anyVaultSecrets.rows[0]?.c ?? 0) > 0;
    if (primary) {
      const [secKey, secWh] = await Promise.all([
        resolveActiveMerchantSecretValue(db, primary.id, "secret_key"),
        resolveActiveMerchantSecretValue(db, primary.id, "webhook_secret"),
      ]);
      const mode: "test" | "live" = primary.environment === "live" ? "live" : "test";
      if (secKey && secWh) {
        return {
          available: true,
          source: "merchant_vault",
          merchantInstanceId: primary.id,
          instanceCode: primary.instance_code,
          legalEntityId: primary.legal_entity_id,
          externalAccountId: primary.external_account_id,
          credentialVersion: secKey.keyVersion,
          mode,
          environment: primary.environment,
          key: secKey.value,
          webhook: secWh.value,
        };
      }
      // If any Stripe vault secrets exist in this environment, do NOT silently spill over to global env keys!
      if (hasVaultSecretsInEnv) {
        return {
          available: false,
          source: "unavailable",
          reason: "PRIMARY_MERCHANT_SECRETS_INCOMPLETE",
          merchantInstanceId: primary.id,
          instanceCode: primary.instance_code,
          legalEntityId: primary.legal_entity_id,
          externalAccountId: primary.external_account_id,
          credentialVersion: primary.config_version,
          mode,
          environment: primary.environment,
        };
      }
      // Legacy single-merchant setup where merchant_instances metadata exists without vault rows yet
      const globalMode = globalCfg.mode === "live" || globalCfg.mode === "test" ? globalCfg.mode : null;
      return {
        available: Boolean(globalCfg.key && globalCfg.webhook && globalMode),
        source: "legacy_global",
        merchantInstanceId: primary.id,
        instanceCode: primary.instance_code,
        legalEntityId: primary.legal_entity_id,
        externalAccountId: primary.external_account_id,
        credentialVersion: primary.config_version,
        mode: globalMode ?? mode,
        environment: globalCfg.environment,
        key: globalCfg.key,
        webhook: globalCfg.webhook,
      };
    }

    if (hasVaultSecretsInEnv) {
      return {
        available: false,
        source: "unavailable",
        reason: "NO_ACTIVE_PRIMARY_MERCHANT",
        merchantInstanceId: null,
        instanceCode: null,
        legalEntityId: null,
        externalAccountId: null,
        credentialVersion: null,
        mode: globalCfg.environment === "live" ? "live" : "test",
        environment: globalCfg.environment,
      };
    }

    const globalMode = globalCfg.mode === "live" || globalCfg.mode === "test" ? globalCfg.mode : null;
    return {
      available: Boolean(globalCfg.key && globalCfg.webhook && globalMode),
      source: "legacy_global",
      merchantInstanceId: null,
      instanceCode: null,
      legalEntityId: null,
      externalAccountId: null,
      credentialVersion: null,
      mode: globalMode,
      environment: globalCfg.environment,
      key: globalCfg.key,
      webhook: globalCfg.webhook,
    };
  }

  // Legacy historical lookup by mode ('test' | 'live')
  const mode = opts.mode ?? "test";
  const creds = await stripeSettlementCredentials(db, mode);
  return {
    available: Boolean(creds.key),
    source: creds.key ? "legacy_global" : "unavailable",
    merchantInstanceId: null,
    instanceCode: null,
    legalEntityId: null,
    externalAccountId: null,
    credentialVersion: null,
    mode,
    environment: mode === "live" ? "live" : "sandbox",
    key: creds.key,
    webhook: creds.webhook,
  };
}

/**
 * Returns active and non-expired rotating_grace webhook secrets ordered cleanly.
 * When `targetInstanceCode` is provided (`/webhooks/stripe/:instanceCode`), restricts strictly to that instance.
 */
export async function listWebhookVerificationCandidates(
  db: Pick<DB, "query">,
  targetInstanceCode?: string,
): Promise<WebhookVerificationCandidate[]> {
  const out: WebhookVerificationCandidate[] = [];

  if (targetInstanceCode) {
    const inst = (
      await db.query<MerchantRow>(
        `select * from merchant_instances where provider = 'stripe' and lower(instance_code) = lower($1) limit 1`,
        [targetInstanceCode],
      )
    ).rows[0];
    if (!inst || inst.status === "revoked" || inst.status === "retired") {
      return [];
    }
    const secrets = (
      await db.query<{ ciphertext: Buffer; status: string }>(
        `select ciphertext, status
         from merchant_instance_secrets
         where merchant_instance_id = $1
           and secret_name = 'webhook_secret'
           and (status = 'active' or (status = 'rotating_grace' and grace_until > clock_timestamp()))
         order by (status = 'active') desc, key_version desc`,
        [inst.id],
      )
    ).rows;
    const mode: "test" | "live" = inst.environment === "live" ? "live" : "test";
    for (const s of secrets) {
      const secret = decryptSecret(s.ciphertext);
      if (/^whsec_\S+$/.test(secret)) {
        out.push({
          merchantInstanceId: inst.id,
          instanceCode: inst.instance_code,
          legalEntityId: inst.legal_entity_id,
          externalAccountId: inst.external_account_id,
          environment: inst.environment,
          mode,
          secret,
          matchedViaGraceSecret: s.status === "rotating_grace",
        });
      }
    }
    return out;
  }

  const rows = (
    await db.query<{
      merchant_instance_id: string;
      instance_code: string;
      legal_entity_id: string;
      external_account_id: string;
      environment: "sandbox" | "live";
      secret_status: string;
      ciphertext: Buffer;
    }>(
      `select m.id as merchant_instance_id, m.instance_code, m.legal_entity_id,
              m.external_account_id, m.environment, s.status as secret_status, s.ciphertext
       from merchant_instance_secrets s
       join merchant_instances m on m.id = s.merchant_instance_id
       where m.provider = 'stripe'
         and m.status in ('accepting_new', 'legacy_only', 'paused')
         and s.secret_name = 'webhook_secret'
         and (s.status = 'active' or (s.status = 'rotating_grace' and s.grace_until > clock_timestamp()))
       order by (m.is_primary_for_new_orders) desc, (s.status = 'active') desc, s.key_version desc`,
    )
  ).rows;

  for (const r of rows) {
    const secret = decryptSecret(r.ciphertext);
    if (/^whsec_\S+$/.test(secret)) {
      out.push({
        merchantInstanceId: r.merchant_instance_id,
        instanceCode: r.instance_code,
        legalEntityId: r.legal_entity_id,
        externalAccountId: r.external_account_id,
        environment: r.environment,
        mode: r.environment === "live" ? "live" : "test",
        secret,
        matchedViaGraceSecret: r.secret_status === "rotating_grace",
      });
    }
  }

  for (const mode of ["test", "live"] as const) {
    const legacy = await stripeSettlementCredentials(db, mode);
    if (legacy.webhook) {
      out.push({
        merchantInstanceId: null,
        instanceCode: null,
        legalEntityId: null,
        externalAccountId: null,
        environment: mode === "live" ? "live" : "sandbox",
        mode,
        secret: legacy.webhook,
        matchedViaGraceSecret: false,
      });
    }
  }

  return out;
}

export async function listActiveCheckoutModesWithCredentials(
  db: Pick<DB, "query">,
): Promise<Array<{ mode: "test" | "live"; merchantInstanceId: string | null; key: string }>> {
  const out: Array<{ mode: "test" | "live"; merchantInstanceId: string | null; key: string }> = [];
  const rows = (
    await db.query<{ id: string; environment: "sandbox" | "live"; ciphertext: Buffer }>(
      `select m.id, m.environment, s.ciphertext
       from merchant_instance_secrets s
       join merchant_instances m on m.id = s.merchant_instance_id
       where m.provider = 'stripe'
         and m.status in ('accepting_new', 'legacy_only', 'paused')
         and s.secret_name = 'secret_key'
         and s.status = 'active'`,
    )
  ).rows;
  for (const r of rows) {
    out.push({
      mode: r.environment === "live" ? "live" : "test",
      merchantInstanceId: r.id,
      key: decryptSecret(r.ciphertext),
    });
  }
  for (const mode of ["test", "live"] as const) {
    const leg = await stripeSettlementCredentials(db, mode);
    if (leg.key) {
      out.push({ mode, merchantInstanceId: null, key: leg.key });
    }
  }
  return out;
}

export async function computeImpactCounts(db: Pick<DB, "query">, instanceId: string) {
  const [payCounts, refCounts, dispCount, settleCount, evtCount, secretRows] = await Promise.all([
    db.query<{ pending_checkouts: number; unsettled_succeeded: number }>(
      `select
         count(*) filter (where p.state in ('requires_payment', 'processing'))::int as pending_checkouts,
         count(*) filter (
           where p.provider = 'stripe'
             and p.state in ('succeeded', 'partially_refunded')
             and not exists(select 1 from payment_settlements ps where ps.payment_id = p.id and ps.settled_at is not null)
         )::int as unsettled_succeeded
       from payments p
       where p.merchant_instance_id = $1`,
      [instanceId],
    ),
    db.query<{ open_refunds: number }>(
      `select count(*)::int as open_refunds
       from refunds r
       join payments p on p.id = r.payment_id
       where coalesce(r.merchant_instance_id, p.merchant_instance_id) = $1
         and (r.state in ('requested', 'approved') or r.manual_followup_required = true)`,
      [instanceId],
    ),
    db.query<{ open_disputes: number }>(
      `select count(*)::int as open_disputes
       from payment_disputes d
       join payments p on p.id = d.payment_id
       where coalesce(d.merchant_instance_id, p.merchant_instance_id) = $1
         and d.state not in ('won', 'lost', 'warning_closed', 'prevented', 'resolved_by_staff')`,
      [instanceId],
    ),
    db.query<{ total_settlements: number }>(
      `select count(*)::int as total_settlements from payment_settlements where merchant_instance_id = $1`,
      [instanceId],
    ),
    db.query<{ unprocessed_events: number }>(
      `select count(*)::int as unprocessed_events from payment_events where merchant_instance_id = $1 and processed_at is null`,
      [instanceId],
    ),
    db.query<{ secret_name: string; status: string; masked_hint: string; key_version: number; grace_until: string | null }>(
      `select secret_name, status, masked_hint, key_version, grace_until
       from merchant_instance_secrets
       where merchant_instance_id = $1 and status in ('active', 'rotating_grace')
       order by secret_name, key_version desc`,
      [instanceId],
    ),
  ]);

  const secondary = (await db.query(
    `SELECT
      (SELECT count(*)::int FROM billing_payment_intents p WHERE p.merchant_instance_id=$1 AND
        (p.state IN ('requires_payment','processing') OR EXISTS (
          SELECT 1 FROM outbox_events j WHERE j.type='payment.checkout_expire'
          AND j.payload->>'billing_intent_id'=p.id::text AND j.processed_at IS NULL AND j.cancelled_at IS NULL))) AS checkouts,
      (SELECT count(*)::int FROM payment_cash_movements WHERE merchant_instance_id=$1 AND provider='stripe'
        AND settled_at IS NULL AND (secondary OR source_kind='refund_id')) AS outstanding,
      (SELECT count(*)::int FROM billing_refunds WHERE merchant_instance_id=$1 AND
        (state IN ('requested','approved') OR manual_followup_required)) AS refunds,
      (SELECT count(*)::int FROM billing_disputes WHERE merchant_instance_id=$1 AND
        state NOT IN ('won','lost','warning_closed','prevented','resolved_by_staff')) AS disputes`, [instanceId])).rows[0];
  const pendingCheckouts = (payCounts.rows[0]?.pending_checkouts ?? 0) + secondary.checkouts;
  const unsettledPayments = (payCounts.rows[0]?.unsettled_succeeded ?? 0) + secondary.outstanding;
  const pendingRefunds = (refCounts.rows[0]?.open_refunds ?? 0) + secondary.refunds;
  const openDisputes = (dispCount.rows[0]?.open_disputes ?? 0) + secondary.disputes;
  const unprocessedEvents = evtCount.rows[0]?.unprocessed_events ?? 0;
  const blockingReasons: string[] = [];
  if (unprocessedEvents > 0) blockingReasons.push(`${unprocessedEvents} unprocessed webhook(s)`);
  if (pendingCheckouts > 0) blockingReasons.push(`${pendingCheckouts} pending checkout(s)`);
  if (pendingRefunds > 0) blockingReasons.push(`${pendingRefunds} pending/manual-followup refund(s)`);
  if (openDisputes > 0) blockingReasons.push(`${openDisputes} open dispute(s)`);
  if (unsettledPayments > 0) blockingReasons.push(`${unsettledPayments} unsettled payment(s)`);

  return {
    pending_checkouts: pendingCheckouts,
    pending_refunds: pendingRefunds,
    open_disputes: openDisputes,
    unsettled_payments: unsettledPayments,
    total_settlements: settleCount.rows[0]?.total_settlements ?? 0,
    unprocessed_events: unprocessedEvents,
    secrets: secretRows.rows,
    has_active_secret_key: secretRows.rows.some((s) => s.secret_name === "secret_key" && s.status === "active"),
    has_active_webhook_secret: secretRows.rows.some((s) => s.secret_name === "webhook_secret" && s.status === "active"),
    can_safely_retire: blockingReasons.length === 0,
    blocking_reasons: blockingReasons,
  };
}

export async function listPaymentMerchantInstances(db: Pick<DB, "query">, actor: Actor) {
  role(actor, "super_admin", "finance");
  await requireStaffPermission(db, actor, "payments.read");
  const rows = (
    await db.query<MerchantRow>(
      `select m.*, le.entity_code, le.legal_name, le.status as entity_status
       from merchant_instances m
       join legal_entities le on le.id = m.legal_entity_id
       order by m.provider, m.environment, m.is_primary_for_new_orders desc, m.created_at desc`,
    )
  ).rows;

  const instances = [];
  for (const r of rows) {
    const impact = await computeImpactCounts(db, r.id);
    instances.push({
      id: r.id,
      instance_code: r.instance_code,
      provider: r.provider,
      environment: r.environment,
      legal_entity_id: r.legal_entity_id,
      entity_code: r.entity_code,
      legal_name: r.legal_name,
      entity_status: r.entity_status,
      external_account_id: r.external_account_id,
      supported_currencies: r.supported_currencies,
      settlement_account_masked: r.settlement_account_masked,
      status: r.status,
      is_primary_for_new_orders: r.is_primary_for_new_orders,
      config_version: r.config_version,
      webhook_endpoint_path: r.webhook_endpoint_path ?? `/api/v1/webhooks/stripe/${r.instance_code}`,
      webhook_verified_at: r.webhook_verified_at,
      last_health_status: r.last_health_status,
      last_checked_at: r.last_checked_at,
      last_check_summary: r.last_check_summary,
      secrets: impact.secrets,
      has_active_secret_key: impact.has_active_secret_key,
      has_active_webhook_secret: impact.has_active_webhook_secret,
      pending_checkouts: impact.pending_checkouts,
      pending_refunds: impact.pending_refunds,
      open_disputes: impact.open_disputes,
      unsettled_payments: impact.unsettled_payments,
      can_safely_retire: impact.can_safely_retire,
    });
  }
  return { instances };
}

export async function getMerchantInstanceImpact(db: Pick<DB, "query">, actor: Actor, instanceId: string) {
  role(actor, "super_admin", "finance");
  await requireStaffPermission(db, actor, "payments.read");
  const inst = await one<MerchantRow>(
    db,
    `select m.*, le.entity_code, le.legal_name, le.status as entity_status
     from merchant_instances m join legal_entities le on le.id = m.legal_entity_id
     where m.id = $1`,
    [instanceId],
  );
  const impact = await computeImpactCounts(db, instanceId);
  return { instance: inst, impact };
}

export async function listMerchantInstanceObligations(
  db: Pick<DB, "query">,
  actor: Actor,
  instanceId: string,
  limit = 50,
) {
  role(actor, "super_admin", "finance");
  await requireStaffPermission(db, actor, "payments.read");
  await one(db, "select id from merchant_instances where id = $1", [instanceId]);
  const cap = Math.min(Math.max(1, Number(limit) || 50), 200);

  const [payments, refunds, disputes] = await Promise.all([
    db.query(
      `select p.id, p.charge_item_id, p.provider, p.environment, p.amount_cents, p.currency, p.state,
              p.provider_ref, p.credential_version, p.created_at, p.updated_at, c.org_id, c.purpose
       from payments p join charge_items c on c.id = p.charge_item_id
       where p.merchant_instance_id = $1
       order by p.created_at desc limit $2`,
      [instanceId, cap],
    ),
    db.query(
      `select r.id, r.payment_id, r.source, r.amount_cents, r.reason, r.state, r.provider_ref,
              r.manual_followup_required, r.manual_followup_reason, r.created_at
       from refunds r join payments p on p.id = r.payment_id
       where coalesce(r.merchant_instance_id, p.merchant_instance_id) = $1
       order by r.created_at desc limit $2`,
      [instanceId, cap],
    ),
    db.query(
      `select d.provider_id, d.payment_id, d.state, d.evidence_due_at, d.updated_at
       from payment_disputes d join payments p on p.id = d.payment_id
       where coalesce(d.merchant_instance_id, p.merchant_instance_id) = $1
       order by d.updated_at desc limit $2`,
      [instanceId, cap],
    ),
  ]);

  return {
    merchant_instance_id: instanceId,
    payments: payments.rows,
    refunds: refunds.rows,
    disputes: disputes.rows,
  };
}

export async function saveMerchantInstanceSecret(
  db: DB,
  actor: Actor,
  sessionHash: string,
  instanceId: string,
  rawInput: z.input<typeof saveMerchantSecretSchema>,
) {
  role(actor, "super_admin");
  await requireStaffPermission(db, actor, "payments.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = saveMerchantSecretSchema.parse(rawInput);

  await lock(db, `merchant_secret:${instanceId}:${input.secret_name}`);
  const inst = await one<MerchantRow>(db, "select * from merchant_instances where id = $1 for update", [instanceId]);
  guard(inst.status !== "retired", "MERCHANT_RETIRED", "Cannot store credentials on a retired merchant instance.", 409);

  validateMerchantSecretFormat(inst.provider, inst.environment, input.secret_name, input.secret_value);
  const hint = maskSecret(input.secret_value);
  const cipher = encryptSecret(input.secret_value);

  const priorMax = (
    await db.query<{ mv: number }>(
      `select coalesce(max(key_version), 0)::int as mv
       from merchant_instance_secrets
       where merchant_instance_id = $1 and secret_name = $2`,
      [instanceId, input.secret_name],
    )
  ).rows[0]?.mv ?? 0;

  if (input.secret_name === "webhook_secret") {
    await db.query(
      `update merchant_instance_secrets
       set status = 'rotating_grace',
           grace_until = now() + ($3::int * interval '1 hour'),
           rotated_by = $4,
           rotated_at = now()
       where merchant_instance_id = $1 and secret_name = $2 and status = 'active'`,
      [instanceId, input.secret_name, input.grace_hours, actor.id],
    );
  } else {
    await db.query(
      `update merchant_instance_secrets
       set status = 'rotated',
           rotated_by = $3,
           rotated_at = now()
       where merchant_instance_id = $1 and secret_name = $2 and status = 'active'`,
      [instanceId, input.secret_name, actor.id],
    );
  }

  const nextVersion = priorMax + 1;
  const secretId = uuid();
  await db.query(
    `insert into merchant_instance_secrets (
       id, merchant_instance_id, secret_name, ciphertext, masked_hint, key_version, status, created_by
     ) values ($1, $2, $3, $4, $5, $6, 'active', $7)`,
    [secretId, instanceId, input.secret_name, cipher, hint, nextVersion, actor.id],
  );

  await db.query(
    `update merchant_instances
     set config_version = config_version + 1,
         last_health_status = 'unknown',
         webhook_endpoint_path = coalesce(webhook_endpoint_path, $2),
         updated_at = now()
     where id = $1`,
    [instanceId, `/api/v1/webhooks/stripe/${inst.instance_code}`],
  );

  await audit(db, actor, "merchant_instance_secret_saved", "merchant_instances", instanceId, {
    instance_code: inst.instance_code,
    secret_name: input.secret_name,
    masked_hint: hint,
    key_version: nextVersion,
    rotated: priorMax > 0,
    ...(input.secret_name === "webhook_secret" && priorMax > 0 ? { grace_hours: input.grace_hours } : {}),
  });

  await recordIntegrationEvent(db, {
    provider_key: inst.provider,
    environment: inst.environment,
    event_kind: priorMax > 0 ? "secret_rotated" : "secret_saved",
    status: "ok",
    summary: `Saved ${input.secret_name} v${nextVersion} (${hint}) on merchant ${inst.instance_code}.`,
    actor_id: actor.id,
  });

  return {
    merchant_instance_id: instanceId,
    instance_code: inst.instance_code,
    secret_name: input.secret_name,
    masked_hint: hint,
    key_version: nextVersion,
    rotated: priorMax > 0,
  };
}

export async function revokeMerchantInstanceSecret(
  db: DB,
  actor: Actor,
  sessionHash: string,
  instanceId: string,
  rawInput: z.input<typeof revokeMerchantSecretSchema>,
) {
  role(actor, "super_admin");
  await requireStaffPermission(db, actor, "payments.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = revokeMerchantSecretSchema.parse(rawInput);

  await lock(db, `merchant_secret:${instanceId}:${input.secret_name}`);
  const inst = await one<MerchantRow>(db, "select * from merchant_instances where id = $1 for update", [instanceId]);

  const res = await db.query(
    `update merchant_instance_secrets
     set status = 'revoked', revoked_by = $3, revoked_at = now(), grace_until = null
     where merchant_instance_id = $1 and secret_name = $2 and status in ('active', 'rotating_grace')`,
    [instanceId, input.secret_name, actor.id],
  );

  await db.query(
    `update merchant_instances
     set config_version = config_version + 1,
         last_health_status = case when $2 in ('secret_key', 'webhook_secret') then 'unconfigured' else last_health_status end,
         updated_at = now()
     where id = $1`,
    [instanceId, input.secret_name],
  );

  await audit(db, actor, "merchant_instance_secret_revoked", "merchant_instances", instanceId, {
    instance_code: inst.instance_code,
    secret_name: input.secret_name,
    revoked_count: res.rowCount ?? 0,
    reason: input.reason,
  });

  await recordIntegrationEvent(db, {
    provider_key: inst.provider,
    environment: inst.environment,
    event_kind: "secret_revoked",
    status: "warn",
    summary: `Revoked ${input.secret_name} on merchant ${inst.instance_code} (${input.reason}).`,
    actor_id: actor.id,
  });

  return {
    merchant_instance_id: instanceId,
    instance_code: inst.instance_code,
    secret_name: input.secret_name,
    revoked_count: res.rowCount ?? 0,
  };
}

export async function switchPrimaryMerchantInstance(
  db: DB,
  actor: Actor,
  sessionHash: string,
  instanceId: string,
  rawInput: z.input<typeof switchPrimaryMerchantSchema>,
) {
  role(actor, "super_admin");
  await requireStaffPermission(db, actor, "payments.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = switchPrimaryMerchantSchema.parse(rawInput);

  const target = await one<MerchantRow>(
    db,
    `select m.*, le.status as entity_status
     from merchant_instances m join legal_entities le on le.id = m.legal_entity_id
     where m.id = $1 for update of m`,
    [instanceId],
  );
  guard(target.entity_status === "active", "ENTITY_NOT_ACTIVE", "Target merchant's legal entity must be active.", 409);
  guard(
    !["revoked", "retired"].includes(target.status),
    "MERCHANT_NOT_ACCEPTING_NEW",
    `Cannot switch primary to ${target.status} merchant instance.`,
    409,
  );

  await lock(db, `merchant_instances:${target.provider}:${target.environment}`);

  if (target.provider === "stripe") {
    const [secKey, secWh] = await Promise.all([
      resolveActiveMerchantSecretValue(db, target.id, "secret_key"),
      resolveActiveMerchantSecretValue(db, target.id, "webhook_secret"),
    ]);
    guard(
      Boolean(secKey && secWh),
      "PRIMARY_MERCHANT_SECRETS_INCOMPLETE",
      "Configure active Stripe secret_key and webhook_secret before promoting this instance to primary.",
      409,
    );
  }

  const prevPrimary = (
    await db.query<MerchantRow>(
      `select * from merchant_instances
       where provider = $1 and environment = $2 and is_primary_for_new_orders = true and id <> $3
       for update`,
      [target.provider, target.environment, target.id],
    )
  ).rows[0];

  let previousImpact = null;
  if (prevPrimary) {
    previousImpact = await computeImpactCounts(db, prevPrimary.id);
    await db.query(
      `update merchant_instances
       set status = $2,
           is_primary_for_new_orders = false,
           config_version = config_version + 1,
           updated_at = now()
       where id = $1`,
      [prevPrimary.id, input.demote_previous_to],
    );
  }

  const updated = await one<MerchantRow>(
    db,
    `update merchant_instances
     set status = 'accepting_new',
         is_primary_for_new_orders = true,
         config_version = config_version + 1,
         updated_at = now()
     where id = $1
     returning *`,
    [target.id],
  );

  await audit(db, actor, "merchant_instance_switched_primary", "merchant_instances", target.id, {
    new_primary_code: target.instance_code,
    previous_primary_id: prevPrimary?.id ?? null,
    previous_primary_code: prevPrimary?.instance_code ?? null,
    demoted_to: prevPrimary ? input.demote_previous_to : null,
    previous_open_obligations: previousImpact
      ? {
          pending_checkouts: previousImpact.pending_checkouts,
          pending_refunds: previousImpact.pending_refunds,
          open_disputes: previousImpact.open_disputes,
          unsettled_payments: previousImpact.unsettled_payments,
        }
      : null,
    reason: input.reason,
  });

  await emitActiveSuperAdminEvent(db, {
    sourceKind: "auto_event",
    eventType: "owner.merchant_instance_changed",
    entityType: "merchant_instances",
    entityId: target.id,
    entityVersion: Number(updated.config_version),
    dedupeKey: `owner.merchant_instance_changed:switch:${target.id}:v${String(updated.config_version)}`,
    metadata: {
      action: "switch_primary",
      instance_code: target.instance_code,
      previous_primary_code: prevPrimary?.instance_code ?? null,
      reason: input.reason,
    },
    createdBy: actor.id,
  });

  return {
    primary_instance: updated,
    previous_primary_id: prevPrimary?.id ?? null,
    demoted_to: prevPrimary ? input.demote_previous_to : null,
    previous_impact: previousImpact,
  };
}

export async function transitionPaymentMerchantStatus(
  db: DB,
  actor: Actor,
  sessionHash: string,
  instanceId: string,
  rawInput: z.input<typeof transitionPaymentMerchantSchema>,
) {
  role(actor, "super_admin");
  await requireStaffPermission(db, actor, "payments.configure");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = transitionPaymentMerchantSchema.parse(rawInput);

  const current = await one<MerchantRow>(db, "select * from merchant_instances where id = $1 for update", [instanceId]);
  await lock(db, `merchant_instances:${current.provider}:${current.environment}`);

  const impact = await computeImpactCounts(db, instanceId);
  if ((input.status === "retired" || input.status === "revoked") && !impact.can_safely_retire) {
    guard(
      input.force_with_open_obligations && input.reason.length >= 8,
      "MERCHANT_HAS_OPEN_OBLIGATIONS",
      `Merchant ${current.instance_code} still has open obligations (${impact.blocking_reasons.join(", ")}). Switch to legacy_only/paused instead, or confirm force override with an >=8 char audit reason.`,
      409,
    );
  }

  const nextPrimary = input.status === "accepting_new" ? current.is_primary_for_new_orders : false;
  const updated = await one<MerchantRow>(
    db,
    `update merchant_instances
     set status = $2,
         is_primary_for_new_orders = $3,
         config_version = config_version + 1,
         updated_at = now()
     where id = $1
     returning *`,
    [instanceId, input.status, nextPrimary],
  );

  await audit(db, actor, "merchant_instance_status_transitioned", "merchant_instances", instanceId, {
    instance_code: current.instance_code,
    previous_status: current.status,
    next_status: input.status,
    forced_with_open_obligations: Boolean(input.force_with_open_obligations && !impact.can_safely_retire),
    reason: input.reason,
  });

  await emitActiveSuperAdminEvent(db, {
    sourceKind: "auto_event",
    eventType: "owner.merchant_instance_changed",
    entityType: "merchant_instances",
    entityId: instanceId,
    entityVersion: Number(updated.config_version),
    dedupeKey: `owner.merchant_instance_changed:status:${instanceId}:v${String(updated.config_version)}`,
    metadata: {
      instance_code: current.instance_code,
      previous_status: current.status,
      next_status: input.status,
    },
    createdBy: actor.id,
  });

  return { instance: updated, impact };
}

export async function testMerchantInstanceConnection(
  db: DB,
  actor: Actor,
  sessionHash: string,
  instanceId: string,
) {
  role(actor, "super_admin", "finance");
  await requireStaffPermission(db, actor, "payments.reconcile");
  await requireStaffMfa(db, actor, sessionHash, 15);

  const inst = await one<MerchantRow>(db, "select * from merchant_instances where id = $1", [instanceId]);
  guard(inst.provider === "stripe", "INVALID_PROVIDER", "Connection test applies to Stripe merchant instances.", 400);

  const startedAt = Date.now();
  const secKey = await resolveActiveMerchantSecretValue(db, instanceId, "secret_key");
  if (!secKey) {
    const msg = "No active Stripe secret_key stored in vault for this merchant instance.";
    await db.query(
      `update merchant_instances
       set last_health_status = 'unconfigured', last_checked_at = now(), last_check_summary = $2, updated_at = now()
       where id = $1`,
      [instanceId, msg],
    );
    return { ok: false, merchant_instance_id: instanceId, health_status: "unconfigured", latency_ms: 0, summary: msg };
  }

  try {
    const api = createStripeClient(secKey.value, { timeout: 10_000, maxNetworkRetries: 0 });
    const account = await api.accounts.retrieve(null);
    if (inst.external_account_id.startsWith("acct_") && account?.id && account.id !== inst.external_account_id) {
      throw new Error(`MERCHANT_ACCOUNT_MISMATCH: expected ${inst.external_account_id}, got ${account.id}`);
    }
    const latency = Date.now() - startedAt;
    const summary = `Verified Stripe account ${account?.id ?? inst.external_account_id} (${inst.environment}) in ${latency}ms.`;
    await db.query(
      `update merchant_instances
       set last_health_status = 'healthy',
           last_checked_at = now(),
           last_check_summary = $2,
           webhook_endpoint_path = coalesce(webhook_endpoint_path, $3),
           updated_at = now()
       where id = $1`,
      [instanceId, summary, `/api/v1/webhooks/stripe/${inst.instance_code}`],
    );
    await recordIntegrationEvent(db, {
      provider_key: inst.provider,
      environment: inst.environment,
      event_kind: "connection_tested",
      status: "ok",
      latency_ms: latency,
      summary,
      actor_id: actor.id,
    });
    return {
      ok: true,
      merchant_instance_id: instanceId,
      account_id: account?.id ?? inst.external_account_id,
      health_status: "healthy",
      latency_ms: latency,
      summary,
    };
  } catch (err) {
    const latency = Date.now() - startedAt;
    const errMsg = err instanceof Error ? err.message.slice(0, 240) : "Stripe probe error";
    await db.query(
      `update merchant_instances
       set last_health_status = 'error', last_checked_at = now(), last_check_summary = $2, updated_at = now()
       where id = $1`,
      [instanceId, errMsg],
    );
    await recordIntegrationEvent(db, {
      provider_key: inst.provider,
      environment: inst.environment,
      event_kind: "connection_tested",
      status: "error",
      latency_ms: latency,
      summary: `${inst.instance_code}: ${errMsg}`,
      actor_id: actor.id,
    });
    return {
      ok: false,
      merchant_instance_id: instanceId,
      health_status: "error",
      latency_ms: latency,
      summary: errMsg,
    };
  }
}

export async function reconcileByMerchant(
  db: Pick<DB, "query">,
  actor: Actor,
  rawFilter: z.input<typeof reconcileByMerchantFilterSchema> = {},
) {
  role(actor, "super_admin", "finance");
  await requireStaffPermission(db, actor, "payments.read");
  const filter = reconcileByMerchantFilterSchema.parse(rawFilter);

  const params: unknown[] = [];
  const conds: string[] = [];
  if (filter.merchant_instance_id) {
    params.push(filter.merchant_instance_id);
    conds.push(`p.merchant_instance_id = $${params.length}`);
  }
  if (filter.provider) {
    params.push(filter.provider);
    conds.push(`p.provider = $${params.length}`);
  }
  if (filter.environment) {
    params.push(filter.environment);
    conds.push(`p.environment = $${params.length}`);
  }
  if (filter.from_date) {
    params.push(filter.from_date);
    conds.push(`p.event_at >= ($${params.length}::date::timestamp AT TIME ZONE 'UTC')`);
  }
  if (filter.to_date) {
    params.push(filter.to_date);
    conds.push(`p.event_at < (($${params.length}::date + 1)::timestamp AT TIME ZONE 'UTC')`);
  }
  const whereSql = conds.length ? `where ${conds.join(" and ")}` : "";

  const rows = (
    await db.query(
      `WITH attempts AS (
         SELECT false AS secondary, id, merchant_instance_id, legal_entity_id, currency, environment, provider, state, created_at
         FROM payments UNION ALL
         SELECT true, id, merchant_instance_id, legal_entity_id, currency, environment, provider, state, created_at
         FROM billing_payment_intents
       ), movements AS (
         SELECT a.*, c.movement_cents, c.fee_cents, c.net_cents, c.settled_at,
           CASE WHEN c.source_id IS NOT NULL THEN c.movement_at ELSE a.created_at END AS event_at,
           c.movement_cents IS NULL OR c.movement_cents>0 AS is_attempt
         FROM attempts a LEFT JOIN payment_cash_movements c ON c.id=a.id AND c.secondary=a.secondary
       ), followups AS (
         SELECT false AS secondary,payment_id,count(*)::int AS n FROM refunds WHERE manual_followup_required GROUP BY payment_id
         UNION ALL SELECT true,payment_intent_id,count(*)::int FROM billing_refunds WHERE manual_followup_required GROUP BY payment_intent_id
       ), disputes AS (
         SELECT false AS secondary,payment_id,count(*)::int AS n FROM payment_disputes
           WHERE state NOT IN ('won','lost','warning_closed','prevented','resolved_by_staff') GROUP BY payment_id
         UNION ALL SELECT true,payment_intent_id,count(*)::int FROM billing_disputes
           WHERE state NOT IN ('won','lost','warning_closed','prevented','resolved_by_staff') GROUP BY payment_intent_id
       )
       SELECT
         p.merchant_instance_id,
         coalesce(m.instance_code, 'legacy_unassigned') as instance_code,
         coalesce(p.legal_entity_id, m.legal_entity_id) as legal_entity_id,
         coalesce(le.entity_code, 'LEGACY') as entity_code,
         coalesce(le.legal_name, 'Legacy Single-Merchant Environment') as legal_name,
         p.provider, p.environment, upper(p.currency) as currency,
         count(*) filter (where p.is_attempt)::int as payment_count,
         count(*) filter (where p.state in ('requires_payment','processing'))::int as pending_count,
         count(*) filter (where p.movement_cents>0)::int as settled_payment_count,
         coalesce(sum(p.movement_cents) filter (where p.movement_cents>0),0) as gross_collected_cents,
         coalesce(sum(-p.movement_cents) filter (where p.movement_cents<0),0) as refunded_cents,
         coalesce(sum(f.n),0)::int as manual_followup_refunds,
         sum(p.fee_cents)::bigint as provider_fees_cents,
         sum(p.net_cents)::bigint as settled_net_cents,
         count(*) filter (where p.movement_cents is not null and p.settled_at is null)::int as pending_settlements,
         coalesce(sum(d.n),0)::int as open_disputes
       from movements p
       left join merchant_instances m on m.id = p.merchant_instance_id
       left join legal_entities le on le.id = coalesce(p.legal_entity_id, m.legal_entity_id)
       left join followups f on f.payment_id=p.id and f.secondary=p.secondary and p.is_attempt
       left join disputes d on d.payment_id=p.id and d.secondary=p.secondary and p.is_attempt
       ${whereSql}
       group by
         p.merchant_instance_id, coalesce(m.instance_code, 'legacy_unassigned'),
         coalesce(p.legal_entity_id, m.legal_entity_id),
         coalesce(le.entity_code, 'LEGACY'),
         coalesce(le.legal_name, 'Legacy Single-Merchant Environment'),
         p.provider, p.environment, upper(p.currency)
       order by instance_code, p.provider, p.environment, currency`,
      params,
    )
  ).rows.map((r) => {
    const gross = Number(r.gross_collected_cents ?? 0);
    const refunded = Number(r.refunded_cents ?? 0);
    return {
      ...r,
      gross_collected_cents: gross,
      refunded_cents: refunded,
      net_collected_cents: gross - refunded,
      provider_fees_cents: r.provider_fees_cents == null ? null : Number(r.provider_fees_cents),
      settled_net_cents: r.settled_net_cents == null ? null : Number(r.settled_net_cents),
    };
  });

  return { rows, filters: filter };
}

function csvSafeCell(v: unknown): string {
  const s = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function reconcileByMerchantCsv(
  db: Pick<DB, "query">,
  actor: Actor,
  rawFilter: z.input<typeof reconcileByMerchantFilterSchema> = {},
): Promise<string> {
  role(actor, "finance", "super_admin");
  await requireStaffPermission(db, actor, "finance.export");
  const { rows } = await reconcileByMerchant(db, actor, rawFilter);
  const header = [
    "merchant_instance_id",
    "instance_code",
    "legal_entity_id",
    "entity_code",
    "legal_name",
    "provider",
    "environment",
    "currency",
    "payment_count",
    "pending_count",
    "settled_payment_count",
    "gross_collected_cents",
    "refunded_cents",
    "net_collected_cents",
    "provider_fees_cents",
    "settled_net_cents",
    "pending_settlements",
    "manual_followup_refunds",
    "open_disputes",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(header.map((k) => csvSafeCell((r as Record<string, unknown>)[k])).join(","));
  }
  return lines.join("\n") + "\n";
}

export async function purgeExpiredRawWebhookPayloads(db: DB, actor?: Actor, sessionHash?: string) {
  if (actor) {
    role(actor, "super_admin", "finance");
    await requireStaffPermission(db, actor, "payments.reconcile");
    if (sessionHash) {
      await requireStaffMfa(db, actor, sessionHash, 15);
    }
  }
  const res = await db.query(
    `update payment_events
     set encrypted_raw_payload = null
     where encrypted_raw_payload is not null AND NOT legal_hold
       and raw_payload_expires_at is not null
       and raw_payload_expires_at <= clock_timestamp() RETURNING id`,
  );
  for (const { id } of res.rows) await audit(db, actor ?? null, "expired_webhook_raw_purged", "payment_events", id);
  return { purged: res.rowCount ?? 0 };
}
