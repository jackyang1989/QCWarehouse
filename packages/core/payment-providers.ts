import Stripe from "stripe";
import { reservePaypalReference } from "./paypal-receipt";
import { audit, event, guard, idempotent, lock, one, organization, role, uuid, type Actor, isDemo, paymentAwaitingResolution, paypalCanceledReceiptAwaitingReview } from "./common";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { stripeCheckoutMode, stripeCheckoutReady, stripeSettingsFromDb, stripeSettlementCredentials } from "./integrations";
import {
  assertSafeExternalUrl,
  ensureIntegrationProvidersSeeded,
  recordIntegrationEvent,
  resolveProviderSecret,
  type EnvMode,
  type ProviderRow,
} from "./integrations-admin";
import { adjustmentBacklog, applyPayment, assertAdjustmentClear, prepareDisputeRecheck, requireCurrentFinance, recordRefundOutcome, stripePaymentIntentId } from "./payments";
import { requireProductionCommerce } from "./production-commerce";
import { createStripeClient, resolveMerchantStripeCredentials, resolvePrimaryActiveMerchant } from "./payment-merchants";
import type { DB } from "../db";

export interface CustomerPaymentChannelDTO {
  provider_key: string;
  label: string;
  channel_type: "auto_checkout" | "manual_invoice";
  environment: EnvMode;
  available: boolean;
  recommended: boolean;
  badge: string;
  unavailable_reason: string | null;
  instructions: string | null;
}

export async function listCustomerPaymentChannels(db: DB): Promise<CustomerPaymentChannelDTO[]> {
  await ensureIntegrationProvidersSeeded(db);
  const providers = (
    await db.query<ProviderRow>(
      `select id, provider_key, domain, display_name, lifecycle_state, environment, enabled, priority,
              is_primary, is_fallback, requires_icp, compliance_status, config, health_status,
              last_checked_at, last_check_summary, last_error, updated_at
       from integration_providers
       where domain = 'payment'
       order by priority, provider_key`,
    )
  ).rows;

  const stripeCfg = await stripeSettingsFromDb(db);
  const vaultedPrimary = await resolveMerchantStripeCredentials(db, { forNewCheckout: true });
  const out: CustomerPaymentChannelDTO[] = [];

  for (const p of providers) {
    if (p.provider_key === "stripe") {
      const vaultReady =
        vaultedPrimary.source === "merchant_vault" &&
        vaultedPrimary.available &&
        (vaultedPrimary.mode !== "live" || stripeCfg.liveEnabled);
      const available = p.enabled && (isDemo() || stripeCheckoutReady(stripeCfg) || vaultReady);
      out.push({
        provider_key: "stripe",
        label: "Card / Apple Pay / Google Pay (Stripe)",
        channel_type: "auto_checkout",
        environment: p.environment,
        available,
        recommended: p.is_primary,
        badge: p.environment === "live" ? (available ? "Instant Checkout" : "Live Verification Pending") : "Sandbox / Instant",
        unavailable_reason: !p.enabled
          ? "Temporarily disabled by platform finance."
          : available?null:"Stripe Checkout and payment confirmation are not ready in this environment.",
        instructions: null,
      });
      continue;
    }

    if (p.provider_key === "paypal_manual") {
      out.push({
        provider_key: "paypal_manual",
        label: "PayPal Invoice (Manual Finance Verification)",
        channel_type: "manual_invoice",
        environment: p.environment,
        available: p.enabled && p.lifecycle_state !== "disabled",
        recommended: false,
        badge: "Manual Invoice · Verified by Finance",
        unavailable_reason: p.enabled ? null : "Temporarily disabled by platform finance.",
        instructions: String(
          p.config?.instructions_en ??
            "Request a PayPal Invoice; our finance team issues an INV2 invoice to your PayPal email and activates your order after independent two-person payment verification.",
        ),
      });
      continue;
    }

    if (p.provider_key === "paypal_auto") {
      const bizOk = p.config?.business_account_verified === true;
      const clientId = await resolveProviderSecret(db, "paypal_auto", p.environment, "client_id");
      const clientSecret = await resolveProviderSecret(db, "paypal_auto", p.environment, "client_secret");
      const available = p.enabled && bizOk && Boolean(clientId && clientSecret);
      out.push({
        provider_key: "paypal_auto",
        label: "PayPal Orders v2 (Instant Checkout)",
        channel_type: "auto_checkout",
        environment: p.environment,
        available,
        recommended: false,
        badge: available ? "Instant PayPal" : "Business Upgrade Required",
        unavailable_reason: available
          ? null
          : String(p.config?.block_reason ?? "PayPal Auto Checkout is reserved until upgraded to a Business account."),
        instructions: null,
      });
    }
  }

  return out;
}

export async function assertStripeCheckoutAllowed(db: DB) {
  await ensureIntegrationProvidersSeeded(db);
  const s = await stripeSettingsFromDb(db);
  guard(s.enabled, "CHANNEL_DISABLED", "Stripe Checkout is currently disabled by administrator.", 409);
  if (s.environment === "live" && !isDemo()) {
    guard(
      s.liveEnabled,
      "STRIPE_LIVE_NOT_VERIFIED",
      "HK Stripe account KYC & ZA Bank are linked, but Live Checkout/Webhook verification must complete before taking live payments.",
      409,
    );
  }
  return s;
}

/**
 * Future PayPal Orders v2 Adapter (strictly gated off until PayPal Business upgrade + Live credentials).
 */
export const paypalAutoAdapter = {
  providerKey: "paypal_auto" as const,
  async assertEligible(db: DB, environment: EnvMode) {
    await ensureIntegrationProvidersSeeded(db);
    const p = await one<ProviderRow>(db, "select * from integration_providers where provider_key='paypal_auto'");
    guard(
      p.enabled && p.config?.business_account_verified === true,
      "PAYPAL_BUSINESS_UPGRADE_REQUIRED",
      "PayPal Auto Checkout (Orders v2) cannot be used with a personal mainland account; upgrade to a verified Business account first.",
      409,
    );
    const clientId = await resolveProviderSecret(db, "paypal_auto", environment, "client_id");
    const clientSecret = await resolveProviderSecret(db, "paypal_auto", environment, "client_secret");
    guard(Boolean(clientId && clientSecret), "PAYPAL_CREDENTIALS_MISSING", "PayPal Business client_id/client_secret missing.", 503);
    const apiBase = String(
      environment === "live" ? (p.config?.api_base_live ?? "https://api-m.paypal.com") : (p.config?.api_base_sandbox ?? "https://api-m.sandbox.paypal.com"),
    );
    assertSafeExternalUrl(apiBase, ["api-m.paypal.com", "api-m.sandbox.paypal.com"]);
    return { apiBase, clientId: clientId!, clientSecret: clientSecret! };
  },
  async createOrder(db: DB, amountCents: number, currency: string, referenceId: string, environment: EnvMode) {
    const { apiBase, clientId, clientSecret } = await this.assertEligible(db, environment);
    const tokenRes = await fetch(`${apiBase}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(15000),
    });
    guard(tokenRes.ok, "PAYPAL_AUTH_FAILED", `PayPal OAuth failed (${tokenRes.status}).`, 502);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    const orderRes = await fetch(`${apiBase}/v2/checkout/orders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            reference_id: referenceId,
            amount: { currency_code: currency.toUpperCase(), value: (amountCents / 100).toFixed(2) },
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    guard(orderRes.ok, "PAYPAL_ORDER_FAILED", `PayPal createOrder failed (${orderRes.status}).`, 502);
    return orderRes.json();
  },
};

// Separate charge invoices are not an alternate payment route for a packed shipment.
// Both writers hold the charge owner's org lock. Use the quote's actual batch, never
// a cached provider snapshot or a job's current status, to resolve the billing model.
async function requireLegacyDispatchInvoice(db: DB, orgId: string, quoteId: string | null) {
  if (!quoteId) return;
  const { batch_id } = await one<{ batch_id: string }>(db,
    `SELECT q.batch_id FROM dispatch_quote_versions q
       JOIN dispatch_batches b ON b.id = q.batch_id AND b.org_id = $2
      WHERE q.id = $1 FOR UPDATE OF q, b`, [quoteId, orgId]);
  const { hasPackingJob } = await import("./dispatch");
  guard(!await hasPackingJob(db, batch_id), "DISPATCH_UNIFIED_BILLING_REQUIRED",
    "Use the shipment's billing statement instead of a separate freight invoice.", 409);
}

export async function requestPaypalManualInvoice(
  db: DB,
  actor: Actor,
  chargeItemId: string,
  idempotencyKey: string,
  payerEmail?: string,
) {
  await requireCustomerActive(db, actor);
  const org = organization(actor);
  await ensureIntegrationProvidersSeeded(db);

  const provider = await one<ProviderRow>(db, "select * from integration_providers where provider_key='paypal_manual'");
  guard(provider.enabled && provider.lifecycle_state !== "disabled", "CHANNEL_DISABLED", "PayPal Manual Invoice is disabled.", 409);

  await lock(db, "org:" + org);

  const charge = await one<{
    id: string;
    org_id: string;
    purpose: string;
    amount_cents: number;
    currency: string;
    voided_at: string | null;
    applied_payment_id: string | null;
    free_authorization: object | null;
    inspection_quote_id: string | null;
    scope_revision_id: string | null;
    instruction_id: string | null;
    snapshot: { book_version_id?: string } | null;
    dispatch_quote_id: string | null;
    storage_quote_id: string | null;
    iq_expires_at: string | null;
    dq_expires_at: string | null;
    sq_expires_at: string | null;
    order_id: string | null;
    batch_id: string | null;
    disposition_id: string | null;
  }>(
    db,
    `select c.id, c.org_id, c.purpose, c.amount_cents, c.currency, c.voided_at, c.applied_payment_id, c.free_authorization,
            c.inspection_quote_id, c.scope_revision_id, c.instruction_id, c.snapshot, c.dispatch_quote_id, c.storage_quote_id,
            iq.expires_at iq_expires_at, iq.order_id,
            dq.expires_at dq_expires_at, dq.batch_id,
            sq.expires_at sq_expires_at, sq.disposition_id
     from charge_items c
     left join inspection_quotes iq on iq.id = c.inspection_quote_id
     left join dispatch_quote_versions dq on dq.id = c.dispatch_quote_id
     left join storage_quotes sq on sq.id = c.storage_quote_id
     where c.id = $1
     for update of c`,
    [chargeItemId],
  );

  guard(charge.org_id === org, "FORBIDDEN", "This charge item belongs to another workspace.", 403);
  guard(charge.voided_at === null, "CHARGE_VOIDED", "This charge has been voided.", 409);
  guard(charge.applied_payment_id === null && charge.free_authorization === null, "ALREADY_PAID", "This charge has already been settled.", 409);
  await requireLegacyDispatchInvoice(db, org, charge.dispatch_quote_id);
  guard(!(await db.query(`select 1 from payments p where p.charge_item_id=$1 and ${paymentAwaitingResolution}
    and (p.provider<>'paypal_manual' or p.state in ('succeeded','partially_refunded') or ${paypalCanceledReceiptAwaitingReview})`,[chargeItemId])).rowCount,
    "PAYMENT_PROCESSING","An existing payment must be resolved before starting a new payment attempt.",409);

  const expiresAt = charge.iq_expires_at ?? charge.dq_expires_at ?? charge.sq_expires_at;
  guard(!expiresAt || new Date(expiresAt).getTime() > Date.now(), "QUOTE_EXPIRED", "This quote has expired. Generate a fresh quote first.", 409);

  const existingStripeProcessing = (
    await db.query(`select 1 from payments where charge_item_id=$1 and provider='stripe'
      and (state='processing' or (state='requires_payment' and (provider_ref is not null or provider_data ? 'checkout_params'))) limit 1`, [
      chargeItemId,
    ])
  ).rowCount;
  guard(!existingStripeProcessing, "PAYMENT_PROCESSING", "An existing Stripe checkout must finish or expire before switching payment methods.", 409);

  await db.query(
    `update payments
     set state = 'canceled',
         manual_notes = coalesce(manual_notes || ' | ', '') || 'Superseded by PayPal manual invoice request',
         updated_at = now()
     where charge_item_id = $1 and provider <> 'paypal_manual' and state = 'requires_payment'`,
    [chargeItemId],
  );

  const existingOpen = (
    await db.query<{
      id: string;
      state: string;
      manual_state: string;
      external_invoice_no: string | null;
      invoice_url: string | null;
      payer_email: string | null;
      amount_cents: number;
      currency: string;
    }>(
      `select id, state, manual_state, external_invoice_no, invoice_url, payer_email, amount_cents, currency
       from payments
       where charge_item_id = $1 and provider = 'paypal_manual'
         and state in ('requires_payment','processing')
       order by created_at desc
       limit 1`,
      [chargeItemId],
    )
  ).rows[0];

  if (existingOpen) {
    return {
      payment_id: existingOpen.id,
      charge_item_id: chargeItemId,
      provider: "paypal_manual",
      channel: "paypal_manual_invoice",
      state: existingOpen.state,
      manual_state: existingOpen.manual_state,
      external_invoice_no: existingOpen.external_invoice_no,
      invoice_url: existingOpen.invoice_url,
      payer_email: existingOpen.payer_email,
      amount_cents: existingOpen.amount_cents,
      currency: existingOpen.currency,
      reused: true,
    };
  }

  // Existing invoices remain accessible. Only a newly issued first-order
  // instrument needs production approval; demo receipts never bind live funds.
  const environment = isDemo() ? "sandbox" : provider.environment;
  if (environment === "live" && charge.inspection_quote_id && !charge.scope_revision_id && !charge.instruction_id) {
    await requireProductionCommerce(db, charge.snapshot?.book_version_id);
  }
  let resolvedEmail = payerEmail?.trim() || null;
  if (!resolvedEmail) {
    resolvedEmail =
      (
        await db.query<{ original_email: string }>(
          "select original_email from user_emails where user_id=$1 and is_primary limit 1",
          [actor.id],
        )
      ).rows[0]?.original_email ?? null;
  }

  const primaryPpMerchant = await resolvePrimaryActiveMerchant(db, "paypal_manual", environment);
  const paymentId = uuid();
  await db.query(
    `insert into payments (
       id, charge_item_id, provider, channel, environment, merchant_instance_id, legal_entity_id,
       amount_cents, expected_amount_cents, currency, state, manual_state, payer_email, idempotency_key, provider_data
     ) values ($1,$2,'paypal_manual','paypal_manual_invoice',$3,$4,$5,$6,$6,$7,'requires_payment','requested',$8,$9,$10::jsonb)`,
    [
      paymentId,
      chargeItemId,
      environment,
      primaryPpMerchant?.id ?? null,
      primaryPpMerchant?.legal_entity_id ?? null,
      charge.amount_cents,
      charge.currency,
      resolvedEmail,
      "ppman:" + chargeItemId + ":" + idempotencyKey,
      JSON.stringify({
        customer_requested_at: new Date().toISOString(),
        customer_user_id: actor.id,
        purpose: charge.purpose,
        order_id: charge.order_id,
        batch_id: charge.batch_id,
      }),
    ],
  );

  await audit(db, actor, "paypal_manual_invoice_requested", "payments", paymentId, {
    charge_item_id: chargeItemId,
    amount_cents: charge.amount_cents,
    payer_email: resolvedEmail,
  });
  await recordIntegrationEvent(db, {
    provider_key: "paypal_manual",
    environment,
    event_kind: "payment_sync",
    status: "ok",
    summary: `Customer requested manual PayPal invoice for charge ${chargeItemId} ($${(charge.amount_cents / 100).toFixed(2)}).`,
    actor_id: actor.id,
  });

  return {
    payment_id: paymentId,
    charge_item_id: chargeItemId,
    provider: "paypal_manual",
    channel: "paypal_manual_invoice",
    state: "requires_payment",
    manual_state: "requested",
    external_invoice_no: null,
    invoice_url: null,
    payer_email: resolvedEmail,
    amount_cents: charge.amount_cents,
    currency: charge.currency,
    reused: false,
  };
}

export async function customerReportPaypalPaid(
  db: DB,
  actor: Actor,
  paymentId: string,
  input: {
    transaction_ref?: string;
    payer_email?: string;
    evidence_media_id?: string;
    note?: string;
  },
) {
  await requireCustomerActive(db, actor);
  const org = organization(actor);
  await lock(db,"org:"+org);
  const p = await one<{
    id: string;
    org_id: string;
    provider: string;
    state: string;
    manual_state: string | null;
    payer_email: string | null;
    evidence_media_id: string | null;
    provider_data: Record<string, unknown>;
  }>(
    db,
    `select p.*, c.org_id
     from payments p join charge_items c on c.id=p.charge_item_id
     where p.id=$1 for update of p`,
    [paymentId],
  );
  guard(p.org_id === org, "FORBIDDEN", "This payment belongs to another workspace.", 403);
  guard(p.provider === "paypal_manual", "INVALID_PROVIDER", "Self-reported transfer applies only to PayPal Manual Invoice.", 400);
  guard(["requires_payment","processing"].includes(p.state), "PAYMENT_FINALIZED", "This payment can no longer be modified.", 409);
  guard(input.transaction_ref?.trim()||input.evidence_media_id,
    "PAYPAL_EVIDENCE_REQUIRED","Enter the PayPal transaction ID or attach your transfer receipt.",422);

  if (input.evidence_media_id) {
    const asset = await one<{ org_id: string | null; kind: string; status: string }>(
      db,
      "select org_id, kind, status from media_assets where id=$1",
      [input.evidence_media_id],
    );
    guard(asset.org_id === org, "FORBIDDEN", "Evidence file does not belong to your workspace.", 403);
    guard(asset.kind === "attachment" && asset.status === "ready", "INVALID_EVIDENCE", "Evidence attachment is not ready.", 422);
  }

  const nextData = {
    ...(p.provider_data ?? {}),
    customer_reported_paid_at: new Date().toISOString(),
    customer_reported_tx_ref: input.transaction_ref?.trim() || null,
    customer_reported_note: input.note?.trim() || null,
    customer_evidence_media_id: input.evidence_media_id ?? null,
  };

  await db.query(
    `update payments
     set payer_email = coalesce($2, payer_email),
         evidence_media_id = coalesce(evidence_media_id, $3),
         provider_data = $4::jsonb,
         updated_at = now()
     where id = $1`,
    [paymentId, input.payer_email?.trim() || null, input.evidence_media_id ?? null, JSON.stringify(nextData)],
  );

  await audit(db, actor, "paypal_manual_customer_reported", "payments", paymentId, {
    transaction_ref: input.transaction_ref?.trim() || null,
    has_evidence: Boolean(input.evidence_media_id),
  });

  return { payment_id: paymentId, reported: true, manual_state: p.manual_state, state: p.state };
}

export async function issuePaypalManualInvoice(
  db: DB,
  actor: Actor,
  sessionHash: string,
  paymentId: string,
  input: {
    external_invoice_no: string;
    invoice_url?: string;
    payer_email?: string;
    notes?: string;
  },
) {
  role(actor, "finance", "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  if (input.invoice_url?.trim()) {
    assertSafeExternalUrl(input.invoice_url.trim(), ["paypal.com", "www.paypal.com", "sandbox.paypal.com"]);
  }

  const owner = await one<{ org_id: string }>(db,
    "select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1", [paymentId]);
  await lock(db, "org:" + owner.org_id);
  const p = await one<{
    id: string;
    provider: string;
    state: string;
    manual_state: string | null;
    environment: EnvMode;
    dispatch_quote_id: string | null;
  }>(db, `select p.id, p.provider, p.state, p.manual_state, p.environment, c.dispatch_quote_id
           from payments p join charge_items c on c.id=p.charge_item_id
          where p.id=$1 and c.org_id=$2 for update of p,c`, [paymentId, owner.org_id]);
  guard(p.provider === "paypal_manual", "INVALID_PROVIDER", "Only paypal_manual payments support manual invoice issuance.", 400);
  guard(!["succeeded", "partially_refunded", "refunded", "canceled"].includes(p.state), "INVALID_PAYMENT_STATE", "Cannot issue invoice on settled or canceled payment.", 409);
  await requireLegacyDispatchInvoice(db, owner.org_id, p.dispatch_quote_id);

  await db.query(
    `update payments
     set external_invoice_no = $2,
         invoice_url = coalesce($3, invoice_url),
         payer_email = coalesce($4, payer_email),
         issued_by = $5,
         issued_at = now(),
         manual_state = case when manual_state in ('receipt_recorded','underpaid','overpaid','verified') then manual_state else 'invoice_sent' end,
         manual_notes = coalesce($6, manual_notes),
         updated_at = now()
     where id = $1`,
    [
      paymentId,
      input.external_invoice_no.trim(),
      input.invoice_url?.trim() || null,
      input.payer_email?.trim() || null,
      actor.id,
      input.notes?.trim() || null,
    ],
  );

  await audit(db, actor, "paypal_manual_invoice_issued", "payments", paymentId, {
    external_invoice_no: input.external_invoice_no.trim(),
  });
  await recordIntegrationEvent(db, {
    provider_key: "paypal_manual",
    environment: p.environment,
    event_kind: "payment_sync",
    status: "ok",
    summary: `Issued PayPal Invoice ${input.external_invoice_no.trim()} for payment ${paymentId}.`,
    actor_id: actor.id,
  });

  return { payment_id: paymentId, external_invoice_no: input.external_invoice_no.trim(), manual_state: "invoice_sent" };
}

export async function recordPaypalManualReceipt(
  db: DB,
  actor: Actor,
  sessionHash: string,
  paymentId: string,
  input: {
    external_transaction_id: string;
    received_amount_cents: number;
    received_at?: string;
    fee_amount_cents?: number;
    payer_email?: string;
    evidence_media_id?: string;
    notes?: string;
  },
) {
  role(actor, "finance", "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);

  const txId = input.external_transaction_id.trim().toUpperCase();
  guard(txId.length >= 4 && txId.length <= 128, "INVALID_TRANSACTION_ID", "Provide a valid PayPal Transaction ID.", 422);
  guard(Number.isInteger(input.received_amount_cents) && input.received_amount_cents > 0, "INVALID_AMOUNT", "Received amount must be positive.", 422);
  const feeCents = input.fee_amount_cents ?? 0;
  guard(Number.isInteger(feeCents) && feeCents >= 0 && feeCents <= input.received_amount_cents, "INVALID_FEE", "Fee must be non-negative and at most received amount.", 422);

  const owner=await one<{org_id:string}>(db,`select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[paymentId]);
  await lock(db,"org:"+owner.org_id);

  const p = await one<{
    id: string;
    provider: string;
    state: string;
    amount_cents: number;
    expected_amount_cents: number | null;
    environment: EnvMode;
    created_at: Date;
    external_invoice_no:string|null;
  }>(db, "select id, provider, state, amount_cents, expected_amount_cents, environment, created_at, external_invoice_no from payments where id=$1 for update", [paymentId]);
  guard(p.provider === "paypal_manual", "INVALID_PROVIDER", "Receipt recording applies only to paypal_manual.", 400);
  const canceled=p.state==="canceled";
  guard(!["succeeded", "partially_refunded", "refunded"].includes(p.state) && (!canceled||p.external_invoice_no),
    "PAYMENT_ALREADY_FINAL", "Payment is already settled or canceled without an issued invoice.", 409);
  guard(!canceled||input.received_at&&input.evidence_media_id,
    "CANCELED_INVOICE_PROOF_REQUIRED","Provide the confirmed receipt time and a PayPal receipt for this canceled invoice.",422);
  const receivedAt=input.received_at===undefined?null:new Date(input.received_at);
  if(receivedAt)guard(Number.isFinite(receivedAt.valueOf())&&receivedAt.valueOf()<=Date.now()&&
    Math.floor(receivedAt.valueOf()/1000)>=Math.floor(p.created_at.valueOf()/1000),
    "INVALID_RECEIVED_AT","Enter the PayPal receipt time between the invoice request and the present.",422);

  await reservePaypalReference(db, "primary", paymentId, txId);
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");

  if (input.evidence_media_id) {
    const asset = await one<{kind:string;status:string;uploaded_by:string}>(db,"select kind,status,uploaded_by from media_assets where id=$1",[input.evidence_media_id]);
    guard(asset.kind === "attachment" && asset.status === "ready" && (!canceled||asset.uploaded_by===actor.id),
      "INVALID_EVIDENCE", "Provide a ready PayPal receipt attachment.", 422);
  }

  const expected = p.expected_amount_cents ?? p.amount_cents;
  const netCents = input.received_amount_cents - feeCents;
  const manualState =
    input.received_amount_cents < expected
      ? "underpaid"
      : input.received_amount_cents > expected
        ? "overpaid"
        : "receipt_recorded";

  await db.query(
    `update payments
     set external_transaction_id = $2,
         received_amount_cents = $3,
         fee_amount_cents = $4,
         net_amount_cents = $5,
         payer_email = coalesce($6, payer_email),
         evidence_media_id = coalesce($7, evidence_media_id),
         recorded_by = $8,
         recorded_at = now(),
         verified_by = null,
         verified_at = null,
         state = case when state='canceled' then state else 'processing' end,
         manual_state = $9,
         manual_notes = coalesce($10, manual_notes),
         provider_data = (provider_data - 'paypal_received_at') || $11::jsonb,
         updated_at = now()
     where id = $1`,
    [
      paymentId,
      txId,
      input.received_amount_cents,
      feeCents,
      netCents,
      input.payer_email?.trim() || null,
      input.evidence_media_id ?? null,
      actor.id,
      manualState,
      input.notes?.trim() || null,
      receivedAt?{paypal_received_at:receivedAt.toISOString()}:{},
    ],
  );

  await audit(db, actor, "paypal_manual_receipt_recorded", "payments", paymentId, {
    external_transaction_id: txId,
    expected_amount_cents: expected,
    received_amount_cents: input.received_amount_cents,
    fee_amount_cents: feeCents,
    net_amount_cents: netCents,
    received_at: receivedAt?.toISOString()??null,
    manual_state: manualState,
  });

  await recordIntegrationEvent(db, {
    provider_key: "paypal_manual",
    environment: p.environment,
    event_kind: "payment_sync",
    status: manualState === "receipt_recorded" ? "ok" : "warn",
    summary: `Recorded PayPal receipt ${txId}: received $${(input.received_amount_cents / 100).toFixed(2)} vs expected $${(expected / 100).toFixed(2)} (${manualState}).`,
    actor_id: actor.id,
  });

  return {
    payment_id: paymentId,
    external_transaction_id: txId,
    expected_amount_cents: expected,
    received_amount_cents: input.received_amount_cents,
    fee_amount_cents: feeCents,
    net_amount_cents: netCents,
    received_at: receivedAt?.toISOString()??null,
    manual_state: manualState,
    state: canceled?"canceled":"processing",
  };
}

export async function verifyPaypalManualPayment(
  db: DB,
  actor: Actor,
  sessionHash: string,
  paymentId: string,
  input: {
    decision: "approve" | "reject";
    note?: string;
    accept_overpayment?: boolean;
    expected_recorded_at?: string;
  },
) {
  role(actor, "finance", "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);

  const owner=await one<{org_id:string}>(db,`select c.org_id from payments p join charge_items c on c.id=p.charge_item_id where p.id=$1`,[paymentId]);
  await lock(db,"org:"+owner.org_id);

  const p = await one<{
    id: string;
    charge_item_id: string;
    provider: string;
    state: string;
    manual_state: string | null;
    environment: EnvMode;
    amount_cents: number;
    expected_amount_cents: number | null;
    received_amount_cents: number | null;
    fee_amount_cents: number | null;
    net_amount_cents: number | null;
    currency: string;
    external_invoice_no: string | null;
    external_transaction_id: string | null;
    payer_email: string | null;
    recorded_by: string | null;
    recorded_at: Date | null;
    evidence_media_id:string|null;
    provider_data: Record<string, unknown>;
  }>(db, "select * from payments where id=$1 for update", [paymentId]);

  guard(p.provider === "paypal_manual", "INVALID_PROVIDER", "Verification applies only to paypal_manual payments.", 400);
  const canceled=p.state==="canceled";
  guard(!canceled||Boolean(p.external_invoice_no&&p.recorded_by&&p.evidence_media_id),
    "PAYMENT_CANCELED", "Register documented receipts for an issued canceled invoice before verification.", 409);

  guard(Boolean(p.recorded_by && p.external_transaction_id), "RECEIPT_NOT_RECORDED", "Record PayPal transaction ID and received amount before verification.", 409);
  guard(
    p.recorded_by !== actor.id,
    "SOD_VERIFICATION_FORBIDDEN",
    "Separation of duties violation: the verifier must be a different finance/super_admin staff member than who recorded receipt.",
    403,
  );
  const application=async()=>{
    const {applied_payment_id}=await one<{applied_payment_id:string|null}>(db,"select applied_payment_id from charge_items where id=$1",[p.charge_item_id]);
    return {applied:applied_payment_id===p.id,reconciliation_required:applied_payment_id!==p.id};
  };
  if (["succeeded","partially_refunded","refunded"].includes(p.state) && p.manual_state === "verified") {
    return {payment_id:paymentId,state:p.state,manual_state:"verified",idempotent:true,...await application()};
  }
  guard(input.expected_recorded_at===undefined||p.recorded_at?.valueOf()===Date.parse(input.expected_recorded_at),
    "RECEIPT_CHANGED","The receipt changed. Reload and review the current receipt before verifying.",409);

  if (input.decision === "reject") {
    const history = Array.isArray(p.provider_data?.rejected_history) ? (p.provider_data.rejected_history as unknown[]) : [];
    const nextData = {
      ...(p.provider_data ?? {}),
      rejected_history: [
        ...history,
        {
          rejected_at: new Date().toISOString(),
          rejected_by: actor.id,
          external_transaction_id: p.external_transaction_id,
          received_amount_cents: p.received_amount_cents,
          received_at: p.provider_data.paypal_received_at??null,
          note: input.note?.trim() || "Rejected by finance verifier",
        },
      ],
    };
    await db.query(
      `update payments
       set external_transaction_id = null,
           received_amount_cents = null,
           recorded_by = null,
           recorded_at = null,
           verified_by = null,
           verified_at = null,
           state = case when state='canceled' then state else 'requires_payment' end,
           manual_state = case when state='canceled' then 'canceled' else 'rejected' end,
           manual_notes = coalesce($2, manual_notes),
           provider_data = $3::jsonb - 'paypal_received_at' - 'customer_reported_paid_at',
           updated_at = now()
       where id = $1`,
      [paymentId, input.note?.trim() || null, JSON.stringify(nextData)],
    );
    await audit(db, actor, "paypal_manual_rejected", "payments", paymentId, { note: input.note?.trim() || null });
    return {payment_id:paymentId,state:canceled?"canceled":"requires_payment",manual_state:canceled?"canceled":"rejected"};
  }

  const expected = p.expected_amount_cents ?? p.amount_cents;
  const received = p.received_amount_cents ?? 0;
  guard(
    canceled ? received>0 : received>=expected,
    "UNDERPAYMENT_CANNOT_ACTIVATE",
    `Received amount ($${(received / 100).toFixed(2)}) is below invoice total ($${(expected / 100).toFixed(2)}). Collect remaining balance before verification.`,
    409,
  );
  if (!canceled && received > expected) {
    guard(
      input.accept_overpayment === true,
      "OVERPAYMENT_CONFIRMATION_REQUIRED",
      `Received amount ($${(received / 100).toFixed(2)}) exceeds expected ($${(expected / 100).toFixed(2)}). Explicitly confirm overpayment acceptance.`,
      409,
    );
  }

  const receivedAt=typeof p.provider_data.paypal_received_at==="string"?Date.parse(p.provider_data.paypal_received_at):NaN;
  guard(Number.isFinite(receivedAt)&&receivedAt>0,"RECEIPT_TIME_REQUIRED","Record the PayPal receipt time before verification.",409);
  // Legacy receipts may already exist on both ledgers. Registration alone
  // cannot protect those rows. A rejection above must remain possible.
  await reservePaypalReference(db, "primary", paymentId, p.external_transaction_id!);
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  const receivedTimestamp=new Date(receivedAt).toISOString();

  await db.query(
    `update payments
     set verified_by = $2,
         verified_at = now(),
         manual_state = 'verified',
         manual_notes = coalesce($3, manual_notes),
         updated_at = now()
     where id = $1`,
    [paymentId, actor.id, input.note?.trim() || null],
  );

  await db.query(
    `insert into payment_events (id, provider, event_id, type, payload, processed_at)
     values ($1, 'paypal_manual', $2, 'manual_invoice.verified', $3::jsonb, now())
     on conflict (provider, event_id) do nothing`,
    [
      uuid(),
      "verify:" + paymentId,
      JSON.stringify({
        payment_id: paymentId,
        external_invoice_no: p.external_invoice_no,
        external_transaction_id: p.external_transaction_id,
        received_amount_cents: received,
        received_at: receivedTimestamp,
        verified_by: actor.id,
      }),
    ],
  );

  await db.query(
    `insert into payment_settlements (
       provider_transaction_id, payment_id, gross_minor, fee_minor, net_minor, currency, settled_at
     ) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (provider_transaction_id) do nothing`,
    [
      p.external_transaction_id!,
      paymentId,
      received,
      p.fee_amount_cents ?? 0,
      p.net_amount_cents ?? received,
      p.currency,
      receivedTimestamp,
    ],
  );

  await applyPayment(
    db,
    paymentId,
    p.external_transaction_id!,
    {
      channel: "paypal_manual_invoice",
      external_invoice_no: p.external_invoice_no,
      payer_email: p.payer_email,
      received_amount_cents: received,
      verified_by: actor.id,
    },
    Math.floor(receivedAt / 1000),
    new Date(receivedAt),
    canceled?"canceled_paypal_invoice_receipt":undefined,
  );

  const result=await application();

  await audit(db, actor, "paypal_manual_verified", "payments", paymentId, {
    external_transaction_id: p.external_transaction_id,
    received_amount_cents: received,
    recorded_by: p.recorded_by,
    verified_by: actor.id,
    received_at: receivedTimestamp,
    ...result,
  });

  await recordIntegrationEvent(db, {
    provider_key: "paypal_manual",
    environment: p.environment,
    event_kind: "payment_sync",
    status: result.applied?"ok":"warn",
    summary: `Verified PayPal receipt ${p.external_transaction_id} ($${(received / 100).toFixed(2)}); ${result.applied?"applied to charge":"requires reconciliation"}.`,
    actor_id: actor.id,
  });

  return {payment_id:paymentId,state:"succeeded",manual_state:"verified",external_transaction_id:p.external_transaction_id,...result};
}

export async function cancelPaypalManualInvoice(
  db: DB,
  actor: Actor,
  sessionHash: string,
  paymentId: string,
  reason: string,
) {
  role(actor, "finance", "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const p = await one<{ id: string; provider: string; state: string; external_transaction_id: string | null; provider_data: Record<string, unknown> }>(
    db,
    "select id, provider, state, external_transaction_id, provider_data from payments where id=$1 for update",
    [paymentId],
  );
  guard(p.provider === "paypal_manual", "INVALID_PROVIDER", "Cancel applies only to paypal_manual payments.", 400);
  guard(!["succeeded", "partially_refunded", "refunded"].includes(p.state), "CANNOT_CANCEL_SETTLED", "Cannot cancel an already verified/settled payment.", 409);
  guard(!p.external_transaction_id,"MANUAL_RECEIPT_PENDING","Resolve the recorded receipt before cancelling its invoice.",409);

  const nextData = {
    ...(p.provider_data ?? {}),
    canceled_snapshot: {
      at: new Date().toISOString(),
      by: actor.id,
      reason: reason.trim(),
      previous_tx_id: p.external_transaction_id,
    },
  };

  await db.query(
    `update payments
     set state = 'canceled',
         manual_state = 'canceled',
         external_transaction_id = null,
         manual_notes = $2,
         provider_data = $3::jsonb,
         updated_at = now()
     where id = $1`,
    [paymentId, reason.trim(), JSON.stringify(nextData)],
  );

  await audit(db, actor, "paypal_manual_canceled", "payments", paymentId, { reason: reason.trim() });
  return { payment_id: paymentId, state: "canceled", manual_state: "canceled" };
}

export async function listPaypalManualQueue(db: DB, actor: Actor) {
  role(actor, "finance", "super_admin", "support");
  return (
    await db.query(
      `select p.id, p.charge_item_id, p.provider, p.channel, p.environment, p.state, p.manual_state,
              p.amount_cents, p.expected_amount_cents, p.received_amount_cents, p.fee_amount_cents, p.net_amount_cents,
              p.currency, p.external_invoice_no, p.external_transaction_id, p.payer_email, p.invoice_url,
              p.evidence_media_id, p.issued_by, p.issued_at, p.recorded_by, p.recorded_at, p.verified_by, p.verified_at,
              p.manual_notes, p.provider_data, p.created_at, p.updated_at,
              c.purpose, c.org_id, coalesce(c.applied_payment_id=p.id,false) applied,
              p.provider_data->>'paypal_received_at' received_at,
              crp.receiving_code, cust.display_name customer_name, ue.original_email customer_email,
              ib.display_name issued_by_name, rb.display_name recorded_by_name, vb.display_name verified_by_name,
              coalesce(iq_ord.public_no, (
                select string_agg(distinct o2.public_no, ', ')
                from dispatch_batch_items bi2
                join warehouse_items wi2 on wi2.id = bi2.item_id
                left join order_line_item_links li2 on li2.item_id = wi2.id and li2.unlinked_at is null
                left join order_lines ol2 on ol2.id = li2.order_line_id
                left join orders o2 on o2.id = ol2.order_id
                where bi2.batch_id = dq.batch_id
              )) order_public_no
       from payments p
       join charge_items c on c.id = p.charge_item_id
       left join inspection_quotes iq on iq.id = c.inspection_quote_id
       left join orders iq_ord on iq_ord.id = iq.order_id
       left join dispatch_quote_versions dq on dq.id = c.dispatch_quote_id
       left join customer_receiving_profiles crp on crp.org_id = c.org_id
       left join users cust on cust.id = crp.user_id
       left join user_emails ue on ue.user_id = cust.id and ue.is_primary
       left join users ib on ib.id = p.issued_by
       left join users rb on rb.id = p.recorded_by
       left join users vb on vb.id = p.verified_by
       where p.provider = 'paypal_manual'
       order by
         case when p.manual_state in ('receipt_recorded','underpaid','overpaid') then 0
              when p.manual_state in ('requested','invoice_sent') then 1
              else 2 end,
         p.updated_at desc
       limit 200`,
    )
  ).rows;
}

export async function executeManualRefund(
  db: DB,
  actor: Actor,
  sessionHash: string,
  refundId: string,
  input: {
    manual_refund_ref: string;
    evidence_media_id?: string;
    notes?: string;
  },
) {
  role(actor, "finance", "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const ref = input.manual_refund_ref.trim().toUpperCase();
  guard(ref.length >= 4 && ref.length <= 128, "INVALID_REFUND_REF", "Provide a valid external refund transaction reference.", 422);
  const owner=await one<{org_id:string}>(db,`select c.org_id from refunds r join payments p on p.id=r.payment_id
    join charge_items c on c.id=p.charge_item_id where r.id=$1`,[refundId]);
  await lock(db,"org:"+owner.org_id);

  const row = await one<{
    id: string;
    payment_id: string;
    amount_cents: number;
    state: string;
    revision: number;
    provider: string;
    payment_amount_cents: number;
    environment: EnvMode;
    manual_followup_required: boolean;
  }>(
    db,
    `select r.id, r.payment_id, r.amount_cents, r.state, r.revision, p.provider, p.amount_cents payment_amount_cents, p.environment,
            r.manual_followup_required
     from refunds r join payments p on p.id = r.payment_id
     where r.id = $1 for update of r, p`,
    [refundId],
  );
  guard(
    row.provider !== "stripe" || row.manual_followup_required === true,
    "USE_STRIPE_REFUND",
    "Stripe refunds execute automatically through Stripe API unless original merchant manual follow-up is required.",
    400,
  );
  if(row.provider==="stripe")await assertAdjustmentClear(db,row.payment_id,false);
  guard(row.state === "approved", "REFUND_NOT_APPROVED", "Only Finance-approved refunds can be marked manually executed.", 409);

  if (input.evidence_media_id) {
    const asset = await one<{ kind: string; status: string }>(db, "select kind, status from media_assets where id=$1", [input.evidence_media_id]);
    guard(asset.kind === "attachment" && asset.status === "ready", "INVALID_EVIDENCE", "Proof file must be a ready attachment.", 422);
  }

  await db.query(
    `update refunds
     set state = 'succeeded',
         succeeded_at = now(),
         channel = $2,
         provider_ref = $3,
         manual_refund_ref = $3,
         manual_followup_required = false,
         evidence_media_id = coalesce($4, evidence_media_id),
         executed_by = $5,
         executed_at = now(),
         notes = coalesce($6, notes),
         revision = revision + 1
     where id = $1`,
    [refundId, row.provider, ref, input.evidence_media_id ?? null, actor.id, input.notes?.trim() || null],
  );

  await recordRefundOutcome(db,refundId,row.payment_id,"succeeded");
  const updatedPay = await one<{ state: string }>(db, "select state from payments where id=$1", [row.payment_id]);
  const nextPayState = updatedPay.state;

  await audit(db, actor, "manual_refund_executed", "refunds", refundId, {
    payment_id: row.payment_id,
    channel: row.provider,
    manual_refund_ref: ref,
    amount_cents: row.amount_cents,
    manual_followup_cleared: row.manual_followup_required,
  });
  await recordIntegrationEvent(db, {
    provider_key: row.provider === "paypal_manual" ? "paypal_manual" : "stripe",
    environment: row.environment,
    event_kind: "payment_sync",
    status: "ok",
    summary: `Executed manual refund ${ref} ($${(row.amount_cents / 100).toFixed(2)}) for payment ${row.payment_id}.`,
    actor_id: actor.id,
  });

  return { refund_id: refundId, payment_id: row.payment_id, state: "succeeded", payment_state: nextPayState, manual_refund_ref: ref };
}

export async function reconcileStripeStatus(db: DB, actor: Actor, sessionHash: string,
  request?: {scope:string;key:string;payload:unknown}) {
  // Do not keep any finance, idempotency or organization lock during a
  // merchant round trip. An already cached receipt needs no provider call.
  await requireCurrentFinance(db,actor,sessionHash,false,false);
  const cached=request && (await db.query("SELECT 1 FROM idempotency_keys WHERE scope=$1 AND key=$2",
    [request.scope,request.key])).rowCount;
  const commit=cached ? null : await prepareStripeReconciliation(db,actor,sessionHash);
  if(request)await lock(db,request.scope+":"+request.key);
  await requireCurrentFinance(db,actor,sessionHash,false);
  const write=async()=>{
    guard(commit,"IDEMPOTENCY_CONFLICT","The original reconciliation receipt is no longer available.",409);
    return commit();
  };
  const result=request ? await idempotent(db,request.scope,request.key,request.payload,write) : await write();
  // A settlement lock can outlive MFA as well: roll back all writes,
  // including the protected receipt, if authority expired during the wait.
  await requireCurrentFinance(db,actor,sessionHash,false);
  return result;
}

async function prepareStripeReconciliation(db: DB, actor: Actor, sessionHash: string) {
  const settings = await stripeSettingsFromDb(db);
  const {legacySecondaryReviewSql,verifySecondaryCapture,reconcileStripeSecondaryBillingWebhook}=
    await import("./unified-receivables");
  // Keep separate bounded windows: unresolved sessions must not crowd out the
  // other payment family, or the same fifty sessions starve older receipts.
  const pending = (await db.query<{
    id:string; provider_ref:string|null; amount_cents:number; currency:string; charge_item_id:string; org_id:string; merchant_instance_id:string|null;
    checkout_expires_at:Date|null; legacy_event_ids:string[]|null;
    secondary:boolean; legal_entity_id:string|null; environment:string|null; lookup_key:string; total:number;
  }>(`
    with last_check as (
      select after from audit_events where action='stripe_active_reconcile' and entity_type='integration_providers'
      order by at desc,id desc limit 1
    ), awaiting as (
      select distinct org_id, details->>'payment_intent_id' as intent
      from tickets where category='payment_refund' and details->>'reason' in ('completed_pending_webhook','checkout_creation_unknown')
        and state not in ('closed','resolved')
    ), legacy as (${legacySecondaryReviewSql}), candidates as (
      select p.id,p.provider_ref,p.amount_cents,p.currency,p.charge_item_id,c.org_id,p.merchant_instance_id,
             false secondary,p.legal_entity_id,p.environment,p.id::text lookup_key,
             null::timestamptz checkout_expires_at,null::text[] legacy_event_ids
      from payments p join charge_items c on c.id=p.charge_item_id
      where p.provider='stripe' and p.state in ('requires_payment','processing') and p.provider_ref ~ '^cs_(test|live)_'
      union all
      select b.id,b.provider_ref,b.amount_cents,b.currency,b.statement_id,b.org_id,b.merchant_instance_id,
             true,b.legal_entity_id,b.environment,(case when q.intent is null and old.id is null then '1:' else '0:' end)||b.id::text,
             b.checkout_expires_at,old.event_ids
      from billing_payment_intents b left join awaiting q on q.org_id=b.org_id and q.intent=b.id::text
      left join legacy old on old.id=b.id
      where b.provider='stripe' and not b.confirmed_by_server
        and (old.id is not null or not (b.provider_data ? 'checkout_unpaid_event_id') or b.provider_data ? 'stripe_amount_review')
        and not exists(select 1 from billing_payment_intents x where x.discrepant_checkout_id=b.id)
        and ((b.provider_ref ~ '^cs_(test|live)_' and (b.state in ('requires_payment','processing') or q.intent is not null
            or b.provider_data ? 'stripe_amount_review' or old.id is not null))
          or (b.provider_ref is null and b.provider_data ? 'checkout_submitted_at'
            and not (b.provider_data ? 'checkout_lease_until')))
    ), ranked as (
      select c.*,count(*) over()::int as total,row_number() over(partition by secondary order by
        lookup_key <= coalesce(l.after->>(case when secondary then 'secondary_cursor' else 'primary_cursor' end),''),
        lookup_key) as position_in_batch
      from candidates c left join last_check l on true
    )
    select * from ranked where position_in_batch<=50 order by secondary,position_in_batch
  `)).rows;
  const totalPending = pending[0]?.total ?? 0;
  const primaryCursor = pending.filter(r => !r.secondary).at(-1)?.lookup_key;
  const secondaryCursor = pending.filter(r => r.secondary).at(-1)?.lookup_key;
  const eventsByRow=new Map<(typeof pending)[number],Stripe.Event>();
  const unpaidByRow=new Map<(typeof pending)[number],Stripe.Event>();
  const ambiguousUnpaid=new Set<(typeof pending)[number]>();
  const errors:string[]=[];
  let configured=false;
  let reconciled=0,confirmedUnpaid=0;
  let instancesChecked=0;

  if (!isDemo()) {
    const groups=new Map<string,{merchantInstanceId:string|null;mode:"test"|"live";rows:typeof pending}>();
    for(const row of pending) {
      const m=row.secondary && !row.provider_ref ? (row.environment==="live" ? "live" : "test") : stripeCheckoutMode(row.provider_ref);
      if(!m) continue;
      if((row.secondary && !row.merchant_instance_id) || (row.environment==="live")!==(m==="live")) {
        errors.push(`${row.id}: original merchant or environment does not match the checkout`);
        continue;
      }
      const gk=`${row.merchant_instance_id??"legacy"}:${m}`;
      const existing=groups.get(gk)??{merchantInstanceId:row.merchant_instance_id,mode:m,rows:[]};
      existing.rows.push(row);
      groups.set(gk,existing);
    }

    if (groups.size === 0) {
      for (const mode of ["test", "live"] as const) {
        const legacy = await stripeSettlementCredentials(db, mode);
        if (legacy.key) configured = true;
      }
      const primaryAny = await resolveMerchantStripeCredentials(db, { forNewCheckout: true });
      if (primaryAny.available && primaryAny.key) configured = true;
    }

    for (const grp of groups.values()) {
      const creds = await resolveMerchantStripeCredentials(db, {
        merchantInstanceId: grp.merchantInstanceId,
        mode: grp.mode,
        forNewCheckout: false,
      });
      if (!creds.available || !creds.key || creds.mode!==grp.mode ||
          (grp.merchantInstanceId && creds.merchantInstanceId!==grp.merchantInstanceId)) {
        errors.push(`Credentials unavailable for ${grp.merchantInstanceId ?? grp.mode} (${creds.reason ?? "unconfigured"}).`);
        continue;
      }
      configured = true;
      instancesChecked++;
      // Never repeat an uncertain creation here. Only the same merchant's
      // authenticated checkout events can identify a missing session reference.
      const unknown = new Map(grp.rows.filter(r=>r.secondary && !r.provider_ref).map(r=>[r.id,r]));
      const references = new Set(grp.rows.map((r) => r.provider_ref).filter(Boolean));
      const client = createStripeClient(creds.key, { timeout: 10000, maxNetworkRetries: 1 });
      // Expired checkouts must not displace any part of the bounded paid
      // window, including receipts for primary orders on the same merchant.
      const collect = async (types:string[]) => {
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 3; page++) {
          const result: Stripe.ApiList<Stripe.Event> = await client.events.list({
            types,
            limit: 100,
            starting_after: cursor,
          });
          // Exact receipts stand on their own. To infer an unpaid outcome,
          // both streams must end explicitly, without missing/repeated pages.
          let partial = result.data.length > 100 || (cursor !== undefined && !result.data.length);
          for (const evt of result.data) {
            if (typeof evt.id !== "string" || !evt.id || evt.id.trim() !== evt.id || seen.has(evt.id)) {
              partial = true;
              continue;
            }
            seen.add(evt.id);
            if (!types.includes(evt.type) || (creds.externalAccountId && evt.account && evt.account !== creds.externalAccountId)) continue;
            const session = evt.data.object as Stripe.Checkout.Session;
            const terminal=evt.type==="checkout.session.expired" || evt.type==="checkout.session.async_payment_failed";
            const paid=(evt.type==="checkout.session.completed" || evt.type==="checkout.session.async_payment_succeeded")
              && session.payment_status==="paid";
            if (
              (paid || terminal) &&
              evt.livemode === (grp.mode === "live") &&
              session.livemode === evt.livemode &&
              (references.has(session.id) || unknown.has(session.metadata?.billing_intent_id ?? "")) &&
              Number.isSafeInteger(evt.created) &&
              evt.created > 0
            ) {
              const candidate = unknown.get(session.metadata?.billing_intent_id ?? "");
              const matchedRow = candidate && candidate.legal_entity_id === creds.legalEntityId &&
                candidate.legal_entity_id === session.metadata?.legal_entity_id &&
                candidate.charge_item_id === session.client_reference_id &&
                candidate.checkout_expires_at && Math.floor(candidate.checkout_expires_at.getTime()/1000) === session.expires_at &&
                stripeCheckoutMode(session.id) === grp.mode && (!evt.account || evt.account===creds.externalAccountId)
                  ? candidate : grp.rows.find((r) => r.provider_ref === session.id &&
                    (!r.secondary || (r.legal_entity_id === creds.legalEntityId && (!evt.account || evt.account===creds.externalAccountId) &&
                      r.id === session.metadata?.billing_intent_id)));
              if (matchedRow?.legacy_event_ids && !matchedRow.legacy_event_ids.includes(evt.id)) continue;
              if (matchedRow && paid) {
                const previous = eventsByRow.get(matchedRow);
                if (!previous || evt.created < previous.created) eventsByRow.set(matchedRow, evt);
              } else if (matchedRow?.secondary && terminal) {
                const previous=unpaidByRow.get(matchedRow);
                if (previous && ((previous.data.object as Stripe.Checkout.Session).id!==session.id || previous.type!==evt.type)) {
                  ambiguousUnpaid.add(matchedRow);
                } else {
                  unpaidByRow.set(matchedRow,evt);
                }
              }
            }
          }
          if (partial) break;
          if (result.has_more === false) return;
          cursor = result.data.at(-1)?.id;
          if (!cursor || result.has_more !== true) break;
        }
        // Includes the bounded third page still advertising more results.
        throw new Error("Incomplete Stripe event scan; pending payments require further review.");
      };
      try {
        await collect(["checkout.session.completed","checkout.session.async_payment_succeeded"]);
        if(grp.rows.some(r=>r.secondary && !eventsByRow.has(r))) {
          await collect(["checkout.session.expired","checkout.session.async_payment_failed"]);
        }
      } catch (error) {
        // Do not release a charge on partial/error results.
        for (const row of grp.rows) unpaidByRow.delete(row);
        errors.push(`Could not read Stripe ${creds.instanceCode ?? grp.merchantInstanceId ?? grp.mode} events: ${error instanceof Error ? error.message.slice(0, 120) : "lookup error"}`);
      }
    }
  }

  // Complete provider reads before taking the first organization lock.
  const confirmations=new Map<string,Awaited<ReturnType<typeof verifySecondaryCapture>>>();
  for (const [row,evt] of eventsByRow) {
    if (!row.secondary) continue;
    const s=evt.data.object as Stripe.Checkout.Session;
    if (s.amount_total!==row.amount_cents || s.currency?.toUpperCase()!==row.currency) {
      confirmations.set(row.id,await verifySecondaryCapture(db,evt,row.merchant_instance_id));
    }
  }
  const applyDisputeChecks=await prepareDisputeRecheck(db,actor,sessionHash);
  return async()=>{
    for(const row of pending.sort((a,b)=>a.org_id.localeCompare(b.org_id)||a.id.localeCompare(b.id))) {
      const evt=eventsByRow.get(row);
      // A paid event has priority regardless of listing order. Never turn
      // absence, an unfinished payment or conflicting terminal events into a
      // cancellation. Settlement remains possible through the signed webhook.
      if(!evt) {
        const terminal=unpaidByRow.get(row);
        if(!terminal)continue;
        const {confirmSecondaryUnpaidEvent}=await import("./unified-receivables");
        const outcome=ambiguousUnpaid.has(row) ? "mismatch" : await confirmSecondaryUnpaidEvent(db,actor,row,terminal);
        if(outcome==="confirmed")confirmedUnpaid++;
        if(outcome==="mismatch")errors.push(`${row.id}: Stripe unpaid event does not match the original checkout`);
        continue;
      }
      const session=evt.data.object as Stripe.Checkout.Session;
      const pi = stripePaymentIntentId(session.payment_intent);
      if (row.secondary) {
        const meta = session.metadata;
        const mismatch=session.amount_total!==row.amount_cents || session.currency?.toUpperCase()!==row.currency;
        if (!evt.id || (!mismatch && !pi) || (mismatch && !row.provider_ref) || meta?.payment_id ||
            meta?.billing_intent_id !== row.id || meta.billing_statement_id !== row.charge_item_id ||
            meta.org_id !== row.org_id || meta.merchant_instance_id !== row.merchant_instance_id ||
            (meta.legal_entity_id && meta.legal_entity_id !== row.legal_entity_id) ||
            (session.client_reference_id && session.client_reference_id !== row.charge_item_id)) {
          errors.push(`${row.id}: Stripe payment event does not match the billing statement`);
          continue;
        }
        // This is an authenticated provider read, not proof of webhook delivery or signing-key health.
        // Share receipt rules, not the signed webhook journal or merchant verification flag.
        const receipt = await reconcileStripeSecondaryBillingWebhook(db, evt, row.merchant_instance_id, "reconciliation",confirmations.get(row.id));
        const facts = receipt.result as { intent_id?:string; idempotent?:boolean; reconciled_only?:boolean;
          mismatch?:string; receipt_id?:string } | undefined;
        if (!receipt.handled || facts?.intent_id !== row.id || (facts.mismatch && !facts.receipt_id)) {
          errors.push(`${row.id}: no matching secondary receipt confirmed`);
          continue;
        }
        if (facts.idempotent && facts.mismatch) continue;
        await audit(db, actor, "secondary_active_reconcile", "billing_payment_intent", row.id, {
          unapplied_receipt:facts.receipt_id,
          event_id: evt.id, merchant_instance_id: row.merchant_instance_id, statement_id: row.charge_item_id,
          received_at: evt.created, unallocated: Boolean(facts.reconciled_only), already_recorded: Boolean(facts.idempotent),
        });
        reconciled++;
        continue;
      }
      if(!pi || session.metadata?.billing_intent_id ||
        (session.metadata?.merchant_instance_id && session.metadata.merchant_instance_id!==row.merchant_instance_id) ||
        (session.metadata?.legal_entity_id && session.metadata.legal_entity_id!==row.legal_entity_id) ||
        session.amount_total!==row.amount_cents||session.currency?.toLowerCase()!==row.currency.toLowerCase()||
        session.metadata?.payment_id!==row.id||session.metadata?.charge_item_id!==row.charge_item_id||session.metadata?.org_id!==row.org_id) {
        errors.push(`${row.id}: Stripe payment event does not match the charge`);
        continue;
      }
      await applyPayment(db,row.id,session.id,{
        payment_intent:pi,stripe_account_id:evt.account,
        reconciled:true,stripe_event_id:evt.id,
      },evt.created);
      reconciled++;
    }
    // The receipt loop owns the only blocking organization lock order.
    // A transaction-level dispute try-lock also survives until commit:
    // take those locks only after every receipt, never before the next one.
    const probes=await applyDisputeChecks();
    if(!configured)errors.push("Stripe credentials are unavailable for reconciliation.");
    const adjustments={...probes,...await adjustmentBacklog(db)};
    if(adjustments.unverified)errors.push(`${adjustments.unverified} Stripe dispute review(s) still require original merchant confirmation.`);
    if(adjustments.awaiting_release)errors.push(`${adjustments.awaiting_release} Stripe dispute outcome(s) verified. Financial holds still require authorized staff review.`);
    if(adjustments.refund_review)errors.push(`${adjustments.refund_review} Stripe refund conflict(s) require original return evidence.`);

    await recordIntegrationEvent(db, {
      provider_key: "stripe",
      environment: settings.environment,
      event_kind: "payment_sync",
      status: errors.length > 0 ? "warn" : "ok",
      summary: `Stripe active reconcile (${settings.environment}): checked ${pending.length} across ${instancesChecked} merchant scope(s), reconciled ${reconciled}, confirmed unpaid ${confirmedUnpaid}, errors ${errors.length}.`,
      actor_id: actor.id,
    });

    await audit(db, actor, "stripe_active_reconcile", "integration_providers", null, {
      environment: settings.environment,
      checked: pending.length,
      adjustments, total_pending: totalPending, primary_cursor: primaryCursor, secondary_cursor: secondaryCursor,
      instances_checked: instancesChecked,
      reconciled,
      confirmed_unpaid: confirmedUnpaid,
      error_count: errors.length,
    });

    return {
      ok: errors.length === 0,
      configured,
      environment: settings.environment,
      checked: pending.length,
      reconciled,
      confirmed_unpaid: confirmedUnpaid,
      adjustments, still_pending: Math.max(0, totalPending - reconciled - confirmedUnpaid),
      errors,
    };
  };
}
