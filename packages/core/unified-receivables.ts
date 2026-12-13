import Stripe from "stripe";
import { paypalReference, reservePaypalReference } from "./paypal-receipt";
import { z } from "zod";
import { transaction, type DB } from "../db";
import { appOrigin, requireCustomerActive, requireStaffMfa } from "./auth";
import { Problem, audit, code, event, guard, hash, idempotent, isDemo, lock, one, organization, uuid, type Actor } from "./common";
import { seal, unseal } from "./crypto";
import { stripeCheckoutMode, stripeSettingsFromDb } from "./integrations";
import {
  acceptStripeDisputeTransition, assertAdjustmentClear, claimStripeReceipt, finalizeDisputeReview, isProviderDisputeClosed,
  lockDisputeDecision, receiptHasConflict, resumeStripeAdjustments, secondaryAdjustmentTarget, stripePaymentIntentId,
} from "./payments";
import {
  createStripeClient,
  resolveMerchantStripeCredentials,
  resolvePrimaryActiveMerchant,
  type MerchantStripeCredentialResolution,
} from "./payment-merchants";
import { requireStaffPermission } from "./rbac-admin";
import {
  assertOriginalMerchantRefund,
  assertOutboundFinancialReleaseAuthorized,
  assertPaymentSettlementInvariant,
  assertReworkChargeZero,
  RECEIVABLE_PURPOSES,
  RECEIVABLE_STATES,
  validateConsolidatedCheckout,
  type PaymentIntentContract,
  type ReceivableObligationContract,
  type ReceivablePurpose,
  type ReceivableState,
} from "./receivables-contract";
import { canonicalJson } from "./report-facts";
import { assertStorageLedgerVerified, openStorageLedgers } from "./ordinary-storage";
import { recordPostClosureEventInternal } from "./post-closure-events";

export const createObligationSchema = z.object({
  org_id: z.string().uuid(),
  purpose: z.enum(RECEIVABLE_PURPOSES),
  currency: z.enum(["USD", "CNY"]).default("USD"),
  amount_cents: z.number().int().min(0).max(50_000_000),
  rework_zero_fee: z.boolean().default(false),
  legal_entity_id: z.string().uuid().optional(),
  merchant_instance_id: z.string().uuid().optional(),
  order_id: z.string().uuid().optional(),
  service_group_id: z.string().uuid().optional(),
  warehouse_item_id: z.string().uuid().optional(),
  storage_clock_id: z.string().uuid().optional(),
  dispatch_batch_id: z.string().uuid().optional(),
  quote_version_id: z.string().uuid().optional(),
  quote_expires_at: z.string().datetime().optional(),
  rate_policy_snapshot: z.record(z.string(), z.unknown()).default({}),
  source_ref_type: z.string().trim().min(2).max(64).default("manual_obligation"),
  source_ref_id: z.string().trim().min(1).max(128).optional(),
  description_en: z.string().trim().min(2).max(500),
  description_zh: z.string().trim().min(2).max(500),
});

export const grantFreeAuthSchema = z.object({
  kind: z.enum(["goodwill_waiver", "platform_rework", "contract_credit"]).default("goodwill_waiver"),
  reason: z.string().trim().min(3).max(500),
});

export const createStatementSchema = z.object({
  org_id: z.string().uuid().optional(),
  obligation_ids: z.array(z.string().uuid()).min(1).max(100),
  expires_in_hours: z.number().int().min(1).max(720).default(72),
  note: z.string().trim().max(400).optional(),
});

export const statementCheckoutSchema = z.object({
  provider: z.enum(["stripe", "paypal_manual"]).default("stripe"),
  payer_email: z.string().trim().email().optional(),
});

const invoiceNumber = z.string().trim().min(2).max(120);
const receiptNotes = z.string().trim().min(2).max(500);
const receivedMinor = z.number().int().min(1).max(50_000_000);
export const recordPaypalReceiptSchema = z.union([
  z.strictObject({
    action: z.literal("issue_invoice"),
    external_invoice_no: invoiceNumber,
    issued_at: z.iso.datetime({ offset: true }),
    notes: receiptNotes,
  }),
  z.object({
    action: z.literal("record_receipt").optional(),
    expected_receipt_version: z.uuid().optional(),
    external_invoice_no: invoiceNumber.optional(),
    external_transaction_id: z.string().trim().min(3).max(128),
    payer_email: z.string().trim().email().optional(),
    received_amount_cents: receivedMinor,
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
    received_at: z.iso.datetime({ offset: true }).optional(),
    notes: receiptNotes,
  }),
]);

export const verifyPaypalReceiptSchema = z.object({
  decision: z.enum(["confirm_paid", "flag_discrepancy", "reject_receipt"]),
  received_amount_cents: receivedMinor.optional(),
  expected_receipt_version: z.uuid().optional(),
  notes: receiptNotes,
});

export const requestBillingRefundSchema = z.object({
  amount_cents: z.number().int().min(1).max(50_000_000),
  target_merchant_instance_id: z.string().uuid().optional(),
  reason: z.string().trim().min(3).max(500),
  allocations: z
    .array(
      z.object({
        obligation_id: z.string().uuid(),
        amount_cents: z.number().int().min(1),
      }),
    )
    .optional(),
});

export const decideBillingRefundSchema = z.object({
  decision: z.enum(["approve", "reject", "retry_original"]),
  revision: z.number().int().min(1),
  reason: z.string().trim().min(3).max(500),
  handover_review_token: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export const openDisputeSchema = z.object({
  provider_dispute_id: z.string().trim().min(3).max(128),
  amount_cents: z.number().int().min(1).max(50_000_000).optional(),
  state: z.string().trim().min(2).max(64).default("needs_response"),
  evidence_due_at: z.string().datetime().optional(),
});

export const resolveDisputeSchema = z.object({
  decision: z.enum(["release_freeze", "maintain_hold"]),
  reason: z.string().trim().min(3).max(500),
});

const HANDED_OVER_CUSTODY_STATES = new Set(["outbound", "disposed", "shipped", "dispatched", "handed_over"]);

function stripeBillingRefundState(status: Stripe.Refund["status"]): "succeeded" | "failed" | "approved" | null {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "failed":
    case "canceled":
      return "failed";
    case "pending":
    case "requires_action":
      return "approved";
    default:
      return null;
  }
}

export const costLedgerEntrySchema = z.object({
  cost_kind: z.enum(["carrier_freight", "packing_material", "gateway_fee", "fx_spread", "incident_compensation"]),
  org_id: z.string().uuid().optional(),
  order_id: z.string().uuid().optional(),
  dispatch_batch_id: z.string().uuid().optional(),
  merchant_instance_id: z.string().uuid().optional(),
  external_channel: z.string().trim().min(2).max(64),
  external_ref: z.string().trim().min(2).max(128).optional(),
  currency: z.enum(["USD", "CNY"]).default("USD"),
  cost_cents: z.number().int().min(1).max(50_000_000),
  voucher_note: z.string().trim().min(2).max(500),
});

export const manualAdjustmentSchema = z.object({
  adjustment_kind: z.enum(["reconciliation_writeoff", "fee_adjustment", "fx_variance", "goodwill_credit"]),
  org_id: z.string().uuid().optional(),
  obligation_id: z.string().uuid().optional(),
  payment_intent_id: z.string().uuid().optional(),
  merchant_instance_id: z.string().uuid().optional(),
  currency: z.enum(["USD", "CNY"]).default("USD"),
  delta_cents: z.number().int().refine((n) => n !== 0, "Adjustment delta cannot be 0."),
  reason: z.string().trim().min(3).max(500),
});

type ObligationDbRow = {
  id: string;
  obligation_no: string;
  org_id: string;
  purpose: ReceivablePurpose;
  state: ReceivableState;
  currency: "USD" | "CNY";
  amount_cents: number;
  paid_cents: number;
  refunded_cents: number;
  waived_cents: number;
  rework_zero_fee: boolean;
  legal_entity_id: string | null;
  merchant_instance_id: string | null;
  order_id: string | null;
  service_group_id: string | null;
  warehouse_item_id: string | null;
  storage_clock_id: string | null;
  dispatch_batch_id: string | null;
  quote_version_id: string | null;
  quote_expires_at: Date | null;
  rate_policy_snapshot: Record<string, unknown>;
  source_ref_type: string;
  source_ref_id: string;
  applied_payment_intent_id: string | null;
  free_authorization: Record<string, unknown> | null;
  voided_at: Date | null;
  description_en: string;
  description_zh: string;
  created_at: Date;
};

function toObligationContract(row: ObligationDbRow): ReceivableObligationContract {
  return {
    id: row.id,
    orgId: row.org_id,
    purpose: row.purpose,
    amountCents: row.amount_cents,
    currency: row.currency,
    state: row.state,
    merchantInstanceId: row.merchant_instance_id ?? "",
    legalEntityId: row.legal_entity_id ?? "",
    quoteVersionId: row.quote_version_id,
    quoteExpiresAt: row.quote_expires_at ? row.quote_expires_at.toISOString() : null,
    appliedPaymentId: row.applied_payment_intent_id,
    freeAuthorizationRef: row.free_authorization ? String(row.free_authorization.kind ?? "free_auth") : null,
    voidedAt: row.voided_at ? row.voided_at.toISOString() : null,
    reworkZeroFee: Boolean(row.rework_zero_fee),
  };
}

async function resolveDefaultMerchantBinding(
  db: DB,
  merchantInstanceId?: string | null,
  legalEntityId?: string | null,
): Promise<{ merchantInstanceId: string; legalEntityId: string }> {
  if (merchantInstanceId) {
    const m = (
      await db.query<{ id: string; legal_entity_id: string }>(
        `SELECT id, legal_entity_id FROM merchant_instances WHERE id = $1`,
        [merchantInstanceId],
      )
    ).rows[0];
    guard(m, "NOT_FOUND", `Merchant instance '${merchantInstanceId}' not found.`, 404);
    guard(
      !legalEntityId || m.legal_entity_id === legalEntityId,
      "MERCHANT_INSTANCE_MISMATCH",
      "Specified legal entity does not match merchant instance.",
      409,
    );
    return { merchantInstanceId: m.id, legalEntityId: m.legal_entity_id };
  }
  const primary = await resolvePrimaryActiveMerchant(db, "stripe");
  guard(
    primary,
    "MERCHANT_NOT_CONFIGURED",
    "No active Stripe primary merchant instance is configured for receivable obligations.",
    503,
  );
  return { merchantInstanceId: primary.id, legalEntityId: legalEntityId ?? primary.legal_entity_id };
}

// ---------- 1. Unified Receivable Obligations, Rework $0 Guard & Storage Materialization ----------

export async function createReceivableObligation(db: DB, actor: Actor, rawInput: unknown) {
  return createObligationFromSource(db,actor,rawInput,"general");
}

// Storage clock identities and reserved source tags come only from the
// locked materializer below, never from a staff request, even with MFA.
async function createObligationFromSource(db: DB, actor: Actor, rawInput: unknown, source:"general"|"storage") {
  await requireStaffPermission(db, actor, "billing.obligations_manage");
  const input = createObligationSchema.parse(rawInput ?? {});
  guard(source==="storage" || (!input.storage_clock_id &&
      !["storage_clock_batch","storage_fee_accrual"].includes(input.source_ref_type.toLowerCase())),
    "STORAGE_LEDGER_REVIEW_REQUIRED","Use the original storage periods to issue this receivable.",409);
  await lock(db, `org:${input.org_id}`);

  const draftContract: ReceivableObligationContract = {
    id: "new",
    orgId: input.org_id,
    purpose: input.purpose,
    amountCents: input.amount_cents,
    currency: input.currency,
    state: input.rework_zero_fee ? "paid" : "open",
    merchantInstanceId: input.merchant_instance_id ?? "pending",
    legalEntityId: input.legal_entity_id ?? "pending",
    quoteVersionId: input.quote_version_id ?? null,
    quoteExpiresAt: input.quote_expires_at ?? null,
    appliedPaymentId: null,
    freeAuthorizationRef: input.rework_zero_fee ? "platform_rework_zero_fee" : null,
    voidedAt: null,
    reworkZeroFee: input.rework_zero_fee,
  };
  assertReworkChargeZero(draftContract);
  if (!input.rework_zero_fee) {
    guard(input.amount_cents > 0, "INVALID_REQUEST", "Non-rework receivable obligation amount_cents must be > 0.", 422);
  }

  if (input.order_id) {
    const ord = (
      await db.query<{ id: string }>(`SELECT id FROM orders WHERE id = $1 AND org_id = $2`, [input.order_id, input.org_id])
    ).rows[0];
    guard(ord, "NOT_FOUND", "Referenced order not found in this organization.", 404);
  }
  if (input.warehouse_item_id) {
    const itm = (
      await db.query<{ id: string }>(`SELECT id FROM warehouse_items WHERE id = $1 AND org_id = $2`, [
        input.warehouse_item_id,
        input.org_id,
      ])
    ).rows[0];
    guard(itm, "NOT_FOUND", "Referenced warehouse item not found in this organization.", 404);
  }
  if (input.storage_clock_id) {
    const clk = (
      await db.query<{ id: string }>(`SELECT id FROM storage_custody_clocks WHERE id = $1 AND org_id = $2`, [
        input.storage_clock_id,
        input.org_id,
      ])
    ).rows[0];
    guard(clk, "NOT_FOUND", "Referenced storage clock not found in this organization.", 404);
  }

  const binding = await resolveDefaultMerchantBinding(db, input.merchant_instance_id, input.legal_entity_id);
  const sourceRefId = input.source_ref_id ?? uuid();
  const obligationId = uuid();
  const obligationNo = `OBL-${uuid().slice(0, 10).toUpperCase()}`;
  const state: ReceivableState = input.rework_zero_fee ? "paid" : "open";
  const freeAuth = input.rework_zero_fee
    ? { kind: "platform_rework_zero_fee", authorized_by: actor.id, authorized_at: new Date().toISOString() }
    : null;

  const row = await one<ObligationDbRow>(
    db,
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       legal_entity_id, merchant_instance_id, order_id, service_group_id, warehouse_item_id,
       storage_clock_id, dispatch_batch_id, quote_version_id, quote_expires_at,
       rate_policy_snapshot, source_ref_type, source_ref_id, free_authorization,
       description_en, description_zh, created_by
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,
       $9,$10,$11,$12,$13,
       $14,$15,$16,$17::timestamptz,
       $18::jsonb,$19,$20,$21::jsonb,
       $22,$23,$24
     )
     RETURNING *`,
    [
      obligationId,
      obligationNo,
      input.org_id,
      input.purpose,
      state,
      input.currency,
      input.amount_cents,
      input.rework_zero_fee,
      binding.legalEntityId,
      binding.merchantInstanceId,
      input.order_id ?? null,
      input.service_group_id ?? null,
      input.warehouse_item_id ?? null,
      input.storage_clock_id ?? null,
      input.dispatch_batch_id ?? null,
      input.quote_version_id ?? null,
      input.quote_expires_at ?? null,
      canonicalJson(input.rate_policy_snapshot),
      input.source_ref_type,
      sourceRefId,
      freeAuth ? canonicalJson(freeAuth) : null,
      input.description_en,
      input.description_zh,
      actor.id,
    ],
  );

  await audit(db, actor, "create_receivable_obligation", "receivable_obligation", row.id, {
    purpose: row.purpose,
    amount_cents: row.amount_cents,
    currency: row.currency,
    merchant_instance_id: row.merchant_instance_id,
    rework_zero_fee: row.rework_zero_fee,
  });
  if (row.state === "open" && (input.dispatch_batch_id || input.warehouse_item_id)) {
    const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
    await syncOutboundDispatchBatchReleaseFromObligations(db, [row.id]);
  }
  return row;
}

export async function issueGoldenCustodyReceivableObligation(
  db: DB,
  actor: Actor,
  input: {
    org_id: string;
    purpose: "reference_sealing" | "reference_renewal";
    currency: "USD" | "CNY";
    amount_cents: number;
    order_id?: string | null;
    warehouse_item_id: string;
    rate_policy_snapshot: Record<string, unknown>;
    source_ref_id: string;
    description_en: string;
    description_zh: string;
  },
) {
  const binding = await resolveDefaultMerchantBinding(db);
  const obligationId = uuid();
  const obligationNo = `OBL-${uuid().slice(0, 10).toUpperCase()}`;
  const draftContract: ReceivableObligationContract = {
    id: obligationId,
    orgId: input.org_id,
    purpose: input.purpose,
    amountCents: input.amount_cents,
    currency: input.currency,
    state: "open",
    merchantInstanceId: binding.merchantInstanceId,
    legalEntityId: binding.legalEntityId,
    quoteVersionId: null,
    quoteExpiresAt: null,
    appliedPaymentId: null,
    freeAuthorizationRef: null,
    voidedAt: null,
    reworkZeroFee: false,
  };
  assertReworkChargeZero(draftContract);
  guard(
    Number.isInteger(input.amount_cents) && input.amount_cents > 0,
    "INVALID_REQUEST",
    "Golden Sample custody receivable obligation amount_cents must be a positive integer.",
    422,
  );

  const row = await one<ObligationDbRow>(
    db,
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       legal_entity_id, merchant_instance_id, order_id, warehouse_item_id,
       rate_policy_snapshot, source_ref_type, source_ref_id,
       description_en, description_zh, created_by
     ) VALUES (
       $1,$2,$3,$4,'open',$5,$6,false,
       $7,$8,$9,$10,
       $11::jsonb,'golden_sample_custody_contract',$12,
       $13,$14,$15
     )
     RETURNING *`,
    [
      obligationId,
      obligationNo,
      input.org_id,
      input.purpose,
      input.currency,
      input.amount_cents,
      binding.legalEntityId,
      binding.merchantInstanceId,
      input.order_id ?? null,
      input.warehouse_item_id,
      canonicalJson(input.rate_policy_snapshot),
      input.source_ref_id,
      input.description_en,
      input.description_zh,
      actor.id,
    ],
  );

  await audit(db, actor, "create_receivable_obligation", "receivable_obligation", row.id, {
    purpose: row.purpose,
    amount_cents: row.amount_cents,
    currency: row.currency,
    merchant_instance_id: row.merchant_instance_id,
    source_ref_type: "golden_sample_custody_contract",
    source_ref_id: input.source_ref_id,
  });
  return row;
}

/** Internal domain helper for platform-error rework: enforces $0 rework invariant without requiring billing role. */
export async function createPlatformReworkZeroObligation(
  db: DB,
  actor: Actor,
  input: {
    org_id: string;
    order_id: string;
    source_ref_type: string;
    source_ref_id: string;
    currency?: "USD" | "CNY";
    description_en: string;
    description_zh: string;
  },
) {
  const currency = input.currency ?? "USD";
  const primary = await resolvePrimaryActiveMerchant(db, "stripe");
  const draftContract: ReceivableObligationContract = {
    id: "new",
    orgId: input.org_id,
    purpose: "customer_reinspection",
    amountCents: 0,
    currency,
    state: "paid",
    merchantInstanceId: primary?.id ?? "",
    legalEntityId: primary?.legal_entity_id ?? "",
    quoteVersionId: null,
    quoteExpiresAt: null,
    appliedPaymentId: null,
    freeAuthorizationRef: "platform_rework_zero_fee",
    voidedAt: null,
    reworkZeroFee: true,
  };
  assertReworkChargeZero(draftContract);

  const obligationId = uuid();
  const obligationNo = `OBL-${uuid().slice(0, 10).toUpperCase()}`;
  const freeAuth = {
    kind: "platform_rework_zero_fee",
    authorized_by: actor.id,
    authorized_at: new Date().toISOString(),
  };

  const row = await one<ObligationDbRow>(
    db,
    `INSERT INTO receivable_obligations (
       id, obligation_no, org_id, purpose, state, currency, amount_cents, rework_zero_fee,
       legal_entity_id, merchant_instance_id, order_id,
       rate_policy_snapshot, source_ref_type, source_ref_id, free_authorization,
       description_en, description_zh, created_by
     ) VALUES (
       $1,$2,$3,'customer_reinspection','paid',$4,0,true,
       $5,$6,$7,
       $8::jsonb,$9,$10,$11::jsonb,
       $12,$13,$14
     )
     RETURNING *`,
    [
      obligationId,
      obligationNo,
      input.org_id,
      currency,
      primary?.legal_entity_id ?? null,
      primary?.id ?? null,
      input.order_id,
      canonicalJson({ rework_zero_fee: true, reason: input.source_ref_type }),
      input.source_ref_type,
      input.source_ref_id,
      canonicalJson(freeAuth),
      input.description_en,
      input.description_zh,
      actor.id,
    ],
  );

  await audit(db, actor, "create_platform_rework_zero_obligation", "receivable_obligation", row.id, {
    purpose: row.purpose,
    amount_cents: 0,
    rework_zero_fee: true,
    source_ref_type: input.source_ref_type,
    source_ref_id: input.source_ref_id,
  });
  return row;
}

export async function materializeStorageObligationsForClock(db: DB, actor: Actor, clockId: string) {
  await requireStaffPermission(db, actor, "billing.obligations_manage");
  // Same lock prefix as the worker, quote and scan. Another transaction may
  // have materialized this exact ledger while we waited: select sources last.
  const owner = (await db.query<{ org_id: string; warehouse_item_id: string }>(
    "SELECT org_id, warehouse_item_id FROM storage_custody_clocks WHERE id=$1", [clockId],
  )).rows[0];
  guard(owner, "NOT_FOUND", "Storage clock not found.", 404);
  await lock(db, "org:" + owner.org_id);
  await db.query("SELECT id FROM warehouse_items WHERE id=$1 FOR UPDATE", [owner.warehouse_item_id]);
  const clock = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_item_id: string;
      order_id: string | null;
      locked_policy_snapshot: Record<string, unknown>;
    }>(
      `SELECT id, org_id, warehouse_item_id, order_id, locked_policy_snapshot
       FROM storage_custody_clocks WHERE id = $1 FOR UPDATE`,
      [clockId],
    )
  ).rows[0];
  guard(clock, "NOT_FOUND", `Storage clock '${clockId}' not found.`, 404);

  const [ledger] = await openStorageLedgers(db,{clockIds:[clock.id]});
  assertStorageLedgerVerified(ledger);
  const accruals = ledger?.sources ?? [];
  const netCents = ledger?.net_cents ?? 0;
  if (!accruals.length || netCents<=0) {
    return { created: false, net_cents: netCents, accrual_count: accruals.length, obligation: null };
  }

  let orderMerchantId: string | null = null;
  let orderLegalEntityId: string | null = null;
  if (clock.order_id) {
    const ord = (
      await db.query<{ merchant_instance_id: string | null; legal_entity_id: string | null }>(
        `SELECT merchant_instance_id, legal_entity_id FROM orders WHERE id = $1`,
        [clock.order_id],
      )
    ).rows[0];
    orderMerchantId = ord?.merchant_instance_id ?? null;
    orderLegalEntityId = ord?.legal_entity_id ?? null;
  }

  const currency = accruals[0]!.currency === "CNY" ? "CNY" : "USD";
  guard(accruals.every(a => a.currency === currency), "STORAGE_CLOCK_INVALID_STATE",
    "Storage entries with different currencies require separate review.", 409);
  const ob = await createObligationFromSource(db, actor, {
    org_id: clock.org_id,
    purpose: "overdue_storage",
    currency,
    amount_cents: netCents,
    rework_zero_fee: false,
    merchant_instance_id: orderMerchantId ?? undefined,
    legal_entity_id: orderLegalEntityId ?? undefined,
    order_id: clock.order_id ?? undefined,
    warehouse_item_id: clock.warehouse_item_id,
    storage_clock_id: clock.id,
    rate_policy_snapshot: clock.locked_policy_snapshot ?? {},
    source_ref_type: "storage_clock_batch",
    source_ref_id: `${clock.id}:${accruals[0]!.id}`,
    description_en: `Overdue ordinary storage fees (${accruals.length} ledger entries)`,
    description_zh: `超期普通仓储应收费用（共 ${accruals.length} 笔周期计提）`,
  },"storage");

  for (const a of accruals) {
    await db.query(
      `INSERT INTO receivable_obligation_sources (obligation_id, org_id, source_kind, source_id, amount_cents)
       VALUES ($1, $2, 'storage_fee_accrual', $3, $4)`,
      [ob.id, clock.org_id, a.id, a.amount_cents],
    );
  }
  return { created: true, net_cents: netCents, accrual_count: accruals.length, obligation: ob };
}

export async function grantReceivableFreeAuthorization(
  db: DB,
  actor: Actor,
  obligationId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "billing.waiver_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = grantFreeAuthSchema.parse(rawInput ?? {});

  const preOrg = (
    await db.query<{ org_id: string }>(`SELECT org_id FROM receivable_obligations WHERE id = $1`, [obligationId])
  ).rows[0];
  guard(preOrg, "NOT_FOUND", `Receivable obligation '${obligationId}' not found.`, 404);
  await lock(db, `org:${preOrg.org_id}`);

  const ob = (
    await db.query<ObligationDbRow>(`SELECT * FROM receivable_obligations WHERE id = $1 FOR UPDATE`, [obligationId])
  ).rows[0];
  guard(ob, "NOT_FOUND", `Receivable obligation '${obligationId}' not found.`, 404);
  guard(
    !ob.voided_at && ["open", "estimated", "pending_confirmation", "failed", "expired"].includes(ob.state),
    "STATEMENT_NOT_PAYABLE",
    `Obligation in state '${ob.state}' cannot receive free authorization.`,
    409,
  );
  guard(!ob.applied_payment_intent_id && !ob.free_authorization, "ALREADY_SETTLED", "Obligation is already settled.", 409);

  // If this waived obligation sits inside any open statement, supersede that statement so sibling obligations can re-bundle cleanly
  const openStmtIds = (
    await db.query<{ statement_id: string }>(
      `SELECT DISTINCT bsi.statement_id
       FROM billing_statement_items bsi
       JOIN billing_statements bs ON bs.id = bsi.statement_id
       WHERE bsi.obligation_id = $1 AND bsi.is_active = true AND bs.state = 'open'`,
      [ob.id],
    )
  ).rows.map((r) => r.statement_id);
  if (openStmtIds.length > 0) {
    await db.query(
      `UPDATE billing_statements SET state = 'superseded', updated_at = now() WHERE id = ANY($1::uuid[]) AND state = 'open'`,
      [openStmtIds],
    );
    await db.query(
      `UPDATE billing_statement_items SET is_active = false WHERE statement_id = ANY($1::uuid[])`,
      [openStmtIds],
    );
    await db.query(
      `UPDATE billing_payment_intents SET state = 'canceled', updated_at = now()
       WHERE statement_id = ANY($1::uuid[]) AND state = 'requires_payment'`,
      [openStmtIds],
    );
  }
  await db.query(
    `UPDATE billing_statement_items SET is_active = false WHERE obligation_id = $1 AND is_active = true`,
    [ob.id],
  );

  const authPayload = {
    kind: input.kind,
    reason: input.reason,
    authorized_by: actor.id,
    authorized_at: new Date().toISOString(),
  };
  const updated = await one<ObligationDbRow>(
    db,
    `UPDATE receivable_obligations
     SET state = 'paid',
         waived_cents = amount_cents - paid_cents,
         free_authorization = $2::jsonb,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [ob.id, canonicalJson(authPayload)],
  );
  await audit(db, actor, "grant_receivable_free_authorization", "receivable_obligation", ob.id, authPayload);
  if (ob.purpose === "reference_sealing" || ob.purpose === "reference_renewal") {
    const { applyGoldenCustodyContractPaymentSettlement } = await import("./golden-custody");
    await applyGoldenCustodyContractPaymentSettlement(db, [ob.id], null, null);
  }
  const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
  await syncOutboundDispatchBatchReleaseFromObligations(db, [ob.id]);
  for (const sId of openStmtIds) {
    await invalidatePaymentLinksAndRemindersForStatement(db, sId, "superseded", {
      actorId: actor.id,
      reason: `obligation_waived:${input.reason}`,
    });
  }
  return updated;
}

export async function invalidatePaymentLinksAndRemindersForStatement(
  db: DB,
  statementId: string,
  outcome: "paid" | "canceled" | "expired" | "superseded",
  opts: { paidIntentId?: string; actorId?: string; reason?: string } = {},
) {
  if (outcome === "paid") {
    await db.query(
      `UPDATE billing_payment_links
       SET state = 'paid',
           paid_at = COALESCE(paid_at, now()),
           paid_intent_id = COALESCE(paid_intent_id, $2),
           updated_at = now()
       WHERE statement_id = $1 AND state = 'active'`,
      [statementId, opts.paidIntentId ?? null],
    );
  } else {
    const linkState = outcome === "canceled" ? "revoked" : outcome;
    await db.query(
      `UPDATE billing_payment_links
       SET state = $2,
           revoked_at = CASE WHEN $2 = 'revoked' THEN COALESCE(revoked_at, now()) ELSE revoked_at END,
           revoked_by = CASE WHEN $2 = 'revoked' THEN COALESCE(revoked_by, $3::uuid) ELSE revoked_by END,
           revoke_reason = COALESCE(revoke_reason, $4),
           updated_at = now()
       WHERE statement_id = $1 AND state = 'active'`,
      [statementId, linkState, opts.actorId ?? null, opts.reason ?? `statement_${outcome}`],
    );
  }

  const stopState =
    outcome === "paid"
      ? "stopped_paid"
      : outcome === "canceled"
        ? "stopped_canceled"
        : outcome === "expired"
          ? "stopped_expired"
          : "stopped_superseded";

  await db.query(
    `UPDATE billing_payment_reminders
     SET state = $2,
         stopped_at = COALESCE(stopped_at, now()),
         stop_reason = COALESCE(stop_reason, $3),
         updated_at = now()
     WHERE statement_id = $1 AND state IN ('scheduled', 'queued')`,
    [statementId, stopState, opts.reason ?? `statement_${outcome}`],
  );
}

export async function verifyOutboundFinancialReleaseForObligations(
  db: DB,
  orderState: string,
  obligationIds: string[],
) {
  guard(obligationIds.length > 0, "MISSING_DISPATCH_OBLIGATIONS", "At least one obligation ID is required.", 409);
  const rows = (
    await db.query<ObligationDbRow>(
      `SELECT * FROM receivable_obligations WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [obligationIds],
    )
  ).rows;
  guard(
    rows.length === obligationIds.length,
    "MISSING_DISPATCH_OBLIGATIONS",
    "One or more required receivable obligations were not found.",
    409,
  );
  return assertOutboundFinancialReleaseAuthorized(orderState, rows.map(toObligationContract));
}

async function resolveObligationCustodyAndOrders(
  db: DB,
  obligationIds: string[],
): Promise<{ anyHandedOver: boolean; orderIds: string[]; dispatchBatchIds: string[] }> {
  if (!obligationIds.length) {
    return { anyHandedOver: false, orderIds: [], dispatchBatchIds: [] };
  }
  const directRows = (
    await db.query<{
      order_id: string | null;
      dispatch_batch_id: string | null;
      custody_state: string | null;
    }>(
      `SELECT o.order_id, o.dispatch_batch_id, w.custody_state
       FROM receivable_obligations o
       LEFT JOIN warehouse_items w ON w.id = o.warehouse_item_id
       WHERE o.id = ANY($1::uuid[])`,
      [obligationIds],
    )
  ).rows;
  const orderIdSet = new Set<string>();
  const batchIdSet = new Set<string>();
  let anyHandedOver = false;
  for (const r of directRows) {
    if (r.order_id) orderIdSet.add(r.order_id);
    if (r.dispatch_batch_id) batchIdSet.add(r.dispatch_batch_id);
    if (HANDED_OVER_CUSTODY_STATES.has(r.custody_state ?? "")) anyHandedOver = true;
  }

  const batchIds = [...batchIdSet];
  if (batchIds.length > 0) {
    const batchLinked = (
      await db.query<{
        released_at: string | null;
        custody_state: string | null;
        order_id: string | null;
      }>(
        `SELECT bi.released_at::text, w.custody_state, ol.order_id
         FROM dispatch_batch_items bi
         JOIN warehouse_items w ON w.id = bi.item_id
         LEFT JOIN order_line_item_links l ON l.item_id = bi.item_id AND l.unlinked_at IS NULL
         LEFT JOIN order_lines ol ON ol.id = l.order_line_id
         WHERE bi.batch_id = ANY($1::uuid[])`,
        [batchIds],
      )
    ).rows;
    for (const r of batchLinked) {
      if (r.released_at || HANDED_OVER_CUSTODY_STATES.has(r.custody_state ?? "")) {
        anyHandedOver = true;
      }
      if (r.order_id) orderIdSet.add(r.order_id);
    }
  }
  return {
    anyHandedOver,
    orderIds: [...orderIdSet],
    dispatchBatchIds: batchIds,
  };
}

// ---------- 2. Consolidatable Secondary Billing Statements & Server-Verified Checkout ----------

export async function createSecondaryBillingStatement(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  options?: { bypassStaffBillingPermission?: boolean },
) {
  const input = createStatementSchema.parse(rawInput ?? {});
  let targetOrgId: string;
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    targetOrgId = organization(actor)!;
    guard(targetOrgId, "FORBIDDEN", "Customer organization context required.", 403);
    guard(
      !input.org_id || input.org_id === targetOrgId,
      "CROSS_TENANT_CHECKOUT_FORBIDDEN",
      "Customers can only consolidate billing obligations within their own account.",
      403,
    );
  } else {
    if (!options?.bypassStaffBillingPermission) {
      await requireStaffPermission(db, actor, "billing.obligations_manage");
    }
    guard(input.org_id, "INVALID_REQUEST", "Staff statement creation requires org_id.", 422);
    targetOrgId = input.org_id!;
  }

  await lock(db, `org:${targetOrgId}`);
  const obs = (
    await db.query<ObligationDbRow>(
      `SELECT * FROM receivable_obligations WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [input.obligation_ids],
    )
  ).rows;
  guard(obs.length === input.obligation_ids.length, "NOT_FOUND", "One or more obligations were not found.", 404);

  const contracts = obs.map((r) => ({
    ...toObligationContract(r),
    merchantInstanceId: r.merchant_instance_id ?? "",
    legalEntityId: r.legal_entity_id ?? "",
  }));

  // If caller passed duplicates in array, preserve duplicate guard before validateConsolidatedCheckout
  const byId = new Map(contracts.map((c) => [c.id, c]));
  const orderedContracts = input.obligation_ids.map((id) => byId.get(id)!);
  const summary = validateConsolidatedCheckout(orderedContracts, new Date());
  guard(
    summary.orgId === targetOrgId,
    "CROSS_TENANT_CHECKOUT_FORBIDDEN",
    "Obligations belong to another customer organization.",
    403,
  );

  const firstEntity = obs[0]!.legal_entity_id;
  for (const r of obs) {
    guard(
      r.legal_entity_id && r.legal_entity_id === firstEntity && r.merchant_instance_id === summary.merchantInstanceId,
      "MERCHANT_INSTANCE_MISMATCH",
      "Consolidated statements require the exact same legal entity and merchant instance.",
      409,
    );
  }

  const existingActiveItem = (
    await db.query<{ obligation_id: string }>(
      `SELECT obligation_id FROM billing_statement_items
       WHERE obligation_id = ANY($1::uuid[]) AND is_active = true
       LIMIT 1`,
      [input.obligation_ids],
    )
  ).rows[0];
  guard(
    !existingActiveItem,
    "OBLIGATION_ALREADY_BILLED",
    `Obligation '${existingActiveItem?.obligation_id}' is already attached to an active billing statement.`,
    409,
  );

  const statementId = uuid();
  const statementNo = `STM-${uuid().slice(0, 10).toUpperCase()}`;
  const requestedExpiryMs = Date.now() + input.expires_in_hours * 3600_000;
  const quoteExpiries = obs
    .map((o) => (o.quote_expires_at ? o.quote_expires_at.getTime() : null))
    .filter((ms): ms is number => ms !== null);
  const expiresAt = new Date(Math.min(requestedExpiryMs, ...quoteExpiries)).toISOString();

  const statement = await one(
    db,
    `INSERT INTO billing_statements (
       id, statement_no, org_id, currency, legal_entity_id, merchant_instance_id,
       total_cents, state, expires_at, snapshot, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8::timestamptz,$9::jsonb,$10)
     RETURNING *`,
    [
      statementId,
      statementNo,
      targetOrgId,
      summary.currency,
      firstEntity,
      summary.merchantInstanceId,
      summary.totalCents,
      expiresAt,
      canonicalJson({
        obligation_ids: summary.obligationIds,
        note: input.note ?? null,
        item_breakdown: obs.map((o) => ({
          obligation_id: o.id,
          obligation_no: o.obligation_no,
          purpose: o.purpose,
          amount_cents: o.amount_cents,
          order_id: o.order_id,
        })),
      }),
      actor.id,
    ],
  );

  for (const o of obs) {
    await db.query(
      `INSERT INTO billing_statement_items (statement_id, obligation_id, org_id, amount_cents, is_active)
       VALUES ($1,$2,$3,$4,true)`,
      [statementId, o.id, targetOrgId, o.amount_cents],
    );
  }

  await audit(db, actor, "create_secondary_billing_statement", "billing_statement", statementId, {
    total_cents: summary.totalCents,
    currency: summary.currency,
    merchant_instance_id: summary.merchantInstanceId,
    obligation_ids: summary.obligationIds,
  });

  return { statement, items: obs };
}

/** Expire reservations atomically with their links and reminders. Do not call Stripe
 * while holding this multi-tenant sweep transaction; the outbox owns remote closure. */
export async function expireDueSecondaryStatements(db: DB): Promise<boolean> {
  const due = await db.query<{ id: string; org_id: string }>(
    `SELECT id, org_id FROM billing_statements
     WHERE state = 'open' AND expires_at <= clock_timestamp() ORDER BY expires_at, id LIMIT 100`,
  );
  let changed = false;
  for (const st of due.rows) {
    const held = await one<{ ok: boolean }>(db,
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) ok", ["org:" + st.org_id]);
    if (!held.ok) continue;
    const closed = await db.query(
      `UPDATE billing_statements SET state='expired', updated_at=now()
       WHERE id=$1 AND state='open' AND expires_at <= clock_timestamp()`, [st.id]);
    if (!closed.rowCount) continue;
    changed = true;
    await db.query("UPDATE billing_statement_items SET is_active=false WHERE statement_id=$1", [st.id]);
    await invalidatePaymentLinksAndRemindersForStatement(db, st.id, "expired");
    await audit(db, null, "secondary_statement_expired", "billing_statement", st.id);
  }
  // A worker crash may leave an external submission without a response.
  // Sweep only abandoned leases; no session is reissued on a timer.
  const abandoned = await db.query<{id:string;org_id:string}>(`
    SELECT id,org_id FROM billing_payment_intents WHERE provider='stripe' AND provider_ref IS NULL
      AND provider_data ? 'checkout_submitted_at' AND provider_data ? 'checkout_lease_until'
      AND (provider_data->>'checkout_lease_until')::bigint<=extract(epoch FROM clock_timestamp())*1000
      ORDER BY created_at,id LIMIT 100`);
  for (const item of abandoned.rows) {
    const held = await one<{ok:boolean}>(db,
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) ok", ["org:" + item.org_id]);
    if (!held.ok) continue;
    const row = await reservedIntent(db,item.id,item.org_id);
    if (!row.provider_ref && row.provider_data.checkout_lease_until && row.provider_data.checkout_lease_until <= Date.now()) {
      await noteUnknownCheckout(db,row);
      changed = true;
    }
  }
  // A Stripe session lasts at most 24h; the statement itself may remain valid longer.
  const sessions = await db.query(
    `UPDATE billing_payment_intents SET state='canceled', checkout_stop_reason='session_deadline', updated_at=now()
     WHERE id IN (SELECT id FROM billing_payment_intents WHERE provider='stripe'
       AND checkout_expires_at <= clock_timestamp() AND state='requires_payment'
       ORDER BY checkout_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED)`);
  return changed || Boolean(sessions.rowCount);
}

// Resolve only untouched system confirmations. An assigned or edited case belongs to
// support, and a separate late/duplicate cash case must survive this transition.
async function resolveProviderConfirmation(db: DB, org: string, evidence:
    { payment_intent_id: string; reason: "completed_pending_webhook" | "checkout_creation_unknown" } |
    { billing_refund_id: string; reason: "ORIGINAL_MERCHANT_SECRET_MISSING" }, providerRef: string) {
  const resolved = await db.query<{id: string}>(
    `UPDATE tickets SET state='resolved', resolved_at=now(), next_action_at=null, revision=revision+1
     WHERE org_id=$1 AND category='payment_refund' AND assignee_id IS NULL AND state='open' AND revision=1
       AND merged_into_ticket_id IS NULL AND details @> $2::jsonb
       AND NOT EXISTS (SELECT 1 FROM ticket_events WHERE ticket_id=tickets.id)
     RETURNING id`, [org, evidence]);
  for (const item of resolved.rows) {
    const proof = { ...evidence, provider_ref: providerRef };
    await db.query(
      `INSERT INTO ticket_lifecycle_history(ticket_id,event_type,from_state,to_state,details)
       VALUES ($1,'confirmed_by_original_merchant','open','resolved',$2::jsonb)`, [item.id, proof]);
    await audit(db, null, "secondary_provider_confirmation", "tickets", item.id, proof);
  }
}

// Pre-114 Checkout mismatches had a processed, signed paid event and an
// amount audit but no review marker. Derive an *unresolved* hold only from
// their exact original binding. A ticket, summary amount or local expiry is
// not proof of cash; never backfill money or infer it from these records.
export const legacySecondaryReviewSql = `
  SELECT p.id, array_agg(DISTINCT e.event_id) AS event_ids, min(e.received_at) AS reported_at,
    array_remove(array_agg(DISTINCT e.payload#>>'{data,object,payment_intent}'),NULL) AS pi_ids
  FROM billing_payment_intents p
  JOIN billing_statements s ON s.id=p.statement_id AND s.org_id=p.org_id
    AND s.merchant_instance_id=p.merchant_instance_id AND s.legal_entity_id=p.legal_entity_id
    AND s.currency=p.currency AND s.total_cents=p.amount_cents AND s.applied_payment_intent_id IS DISTINCT FROM p.id
  JOIN merchant_instances m ON m.id=p.merchant_instance_id AND m.provider='stripe'
    AND m.environment=p.environment AND m.legal_entity_id=p.legal_entity_id
  JOIN payment_events e ON e.provider='stripe' AND e.merchant_instance_id=p.merchant_instance_id
    AND e.environment=p.environment AND e.external_account_id=m.external_account_id
    AND e.type IN ('checkout.session.completed','checkout.session.async_payment_succeeded')
    AND e.processed_at IS NOT NULL AND e.payload#>>'{data,object,payment_status}'='paid'
    AND e.payload#>>'{data,object,id}'=p.provider_ref
    AND e.payload#>>'{data,object,metadata,billing_intent_id}'=p.id::text
    AND e.payload#>>'{data,object,metadata,payment_id}' IS NULL
  JOIN audit_events a ON a.entity_id=p.id AND a.action='payment_amount_mismatch'
    AND a.actor_type='system' AND a.entity_type='payments' AND a.after->>'event_id'=e.event_id
    AND a.after->>'expected_cents'=p.amount_cents::text AND a.after ? 'actual_cents'
  WHERE p.provider='stripe' AND p.discrepant_checkout_id IS NULL AND NOT p.confirmed_by_server
    AND p.provider_payment_intent_id IS NULL AND p.state IN ('requires_payment','processing','canceled','failed')
    AND p.provider_ref ~ '^cs_(test|live)_' AND (p.environment='live')=(p.provider_ref ~ '^cs_live_')
    AND NOT (p.provider_data ? 'stripe_amount_review')
    AND NOT EXISTS (SELECT 1 FROM billing_payment_intents cash WHERE cash.discrepant_checkout_id=p.id)
  GROUP BY p.id`;

async function legacySecondaryReview(db:DB, id:string) {
  return (await db.query<{event_ids:string[];pi_ids:string[]}>(`SELECT * FROM (${legacySecondaryReviewSql}) h
    WHERE h.id=$1`,[id])).rows[0];
}

export async function closeSecondaryStripeCheckout(db: DB, id: string) {
  const row = await one(db, "SELECT * FROM billing_payment_intents WHERE id=$1", [id]);
  if (row.state !== "canceled" || row.confirmed_by_server || row.provider_data.checkout_unpaid_event_id ||
      row.provider_data.stripe_amount_review || await legacySecondaryReview(db,id)) return;
  const mode = stripeCheckoutMode(row.provider_ref);
  guard(!isDemo() && !row.provider_data.demo && row.provider === "stripe" &&
    mode && (mode === "live") === (row.environment === "live"),
    "PAYMENT_MODE_MISMATCH", "Checkout and original provider environment do not match.", 409);
  const creds = await resolveMerchantStripeCredentials(db, {
    merchantInstanceId: row.merchant_instance_id, mode, forNewCheckout: false,
  });
  guard(creds.available && creds.key && creds.mode === mode && creds.merchantInstanceId === row.merchant_instance_id,
    "ORIGINAL_MERCHANT_UNAVAILABLE", "Original checkout merchant unavailable.", 503);
  const stripe = createStripeClient(creds.key);
  const session = await stripe.checkout.sessions.retrieve(row.provider_ref);
  guard(session.id === row.provider_ref && session.livemode === (mode === "live") &&
    session.metadata?.billing_intent_id === id && session.metadata.billing_statement_id === row.statement_id &&
    session.metadata.merchant_instance_id === row.merchant_instance_id && session.metadata.org_id === row.org_id &&
    (!session.metadata.legal_entity_id || session.metadata.legal_entity_id === row.legal_entity_id) &&
    session.amount_total === row.amount_cents && session.currency?.toUpperCase() === row.currency,
    "PAYMENT_MISMATCH", "The provider session does not match the original secondary payment.", 409);
  if (session.status === "complete") {
    // Never invent a receipt timestamp from the worker clock. A verified paid
    // event (not a browser return or a completed-but-unpaid session) must decide.
    // The original merchant may have confirmed payment or nonpayment
    // while the worker awaited retrieval. Recheck both under settlement locks.
    const current = await reservedIntent(db, id, row.org_id);
    if (current.state !== "canceled" || current.provider_ref !== row.provider_ref ||
        current.confirmed_by_server || current.provider_data.checkout_unpaid_event_id) return;
    const pending = await db.query(
      `INSERT INTO tickets (id, public_no, org_id, category, subject, details)
       SELECT $1,$2,$3,'payment_refund','Completed checkout awaiting provider confirmation',$4::jsonb
       WHERE NOT EXISTS (SELECT 1 FROM tickets WHERE org_id=$3 AND category='payment_refund'
           AND details->>'reason'='completed_pending_webhook' AND details->>'payment_intent_id'=$5::uuid::text)`,
      [uuid(), code("PAY-"), row.org_id, { payment_intent_id: id, statement_id: row.statement_id,
        merchant_instance_id: row.merchant_instance_id, amount_cents: row.amount_cents, currency: row.currency,
        reason: "completed_pending_webhook" }, id]);
    if (pending.rowCount) await audit(db, null, "secondary_checkout_pending_webhook", "billing_payment_intent", id);
    return;
  }
  guard(session.status === "open" || session.status === "expired",
    "CHECKOUT_EXPIRY_UNCONFIRMED", "Cannot verify the checkout status.", 503);
  const closed = session.status === "expired" ? session :
    await stripe.checkout.sessions.expire(session.id, {}, { idempotencyKey: "billing-checkout-expire:" + id });
  guard(closed.id === session.id && closed.status === "expired",
    "CHECKOUT_EXPIRY_UNCONFIRMED", "Provider checkout closure not confirmed.", 503);
  await audit(db, null, "secondary_checkout_closed", "billing_payment_intent", id, { provider_ref: session.id });
}

export async function cancelOrExpireSecondaryStatement(
  db: DB,
  actor: Actor,
  statementId: string,
  reason: string,
  nextState: "cancelled" | "expired" = "cancelled",
) {
  await requireStaffPermission(db, actor, "billing.obligations_manage");
  const owner = await one<{org_id:string}>(db, "SELECT org_id FROM billing_statements WHERE id=$1", [statementId]);
  await lock(db, "org:" + owner.org_id);
  const st = (
    await db.query<{ id: string; org_id: string; state: string }>(
      `SELECT id, org_id, state FROM billing_statements WHERE id = $1 FOR UPDATE`,
      [statementId],
    )
  ).rows[0];
  guard(st, "NOT_FOUND", `Billing statement '${statementId}' not found.`, 404);
  guard(
    st.state === "open",
    "STATEMENT_NOT_PAYABLE",
    `Cannot cancel statement in '${st.state}' state.`,
    409,
  );
  const updated = await one(
    db,
    `UPDATE billing_statements SET state = $2, updated_at = now() WHERE id = $1 RETURNING *`,
    [st.id, nextState],
  );
  await db.query(`UPDATE billing_statement_items SET is_active = false WHERE statement_id = $1`, [st.id]);
  await db.query(
    `UPDATE billing_payment_intents SET state = 'canceled', updated_at = now()
     WHERE statement_id = $1 AND state = 'requires_payment'`,
    [st.id],
  );
  await invalidatePaymentLinksAndRemindersForStatement(
    db,
    st.id,
    nextState === "expired" ? "expired" : "canceled",
    { actorId: actor.id, reason },
  );
  await audit(db, actor, `secondary_statement_${nextState}`, "billing_statement", st.id, { reason });
  return updated;
}

// A cancelled statement is not evidence that an already reported payment
// disappeared. Carry a pending receipt or unresolved cash over to replacements.
const manualReceiptHold = `(p.provider='paypal_manual' AND (
  (NOT p.confirmed_by_server AND (p.external_transaction_id IS NOT NULL OR
      (p.state='requires_payment' AND p.manual_state='invoice_sent' AND EXISTS (
        SELECT 1 FROM billing_statements active WHERE active.id=p.statement_id AND active.state='open'
          AND active.expires_at>clock_timestamp()))))
  OR (p.confirmed_by_server AND p.reconciliation_reason IS NOT NULL
      AND p.state IN ('succeeded','partially_refunded'))))`;

type PaymentReviewTarget = { id:string; org_id:string };

// Resolve one authorized page of statements in one read, never one query per
// displayed line. The checkout path retains its own ordinary processing/replay
// semantics, while issue/reminders and the public summary also suppress those.
export async function secondaryPaymentReviewIds(db:DB, targets:readonly PaymentReviewTarget[], includeProcessing=true) {
  if (!targets.length) return new Set<string>();
  const matches = await db.query<{id:string}>(`
    WITH requested AS (
      SELECT * FROM unnest($1::uuid[],$2::uuid[]) AS scoped(id,org_id)
    ), legacy AS (${legacySecondaryReviewSql})
    SELECT DISTINCT s.id
    FROM requested s JOIN billing_payment_intents p ON p.org_id=s.org_id
    LEFT JOIN legacy old ON old.id=p.id
    WHERE ($3::boolean AND p.statement_id=s.id AND p.state='processing') OR
      ((p.provider='stripe' AND (
        old.id IS NOT NULL OR
        (p.provider_ref IS NULL AND p.provider_data ? 'checkout_submitted_at'
          AND NOT (p.statement_id=s.id AND p.state='requires_payment' AND p.checkout_expires_at>clock_timestamp()))
        OR (p.provider_data ? 'stripe_amount_review' AND NOT EXISTS (
          SELECT 1 FROM billing_payment_intents cash WHERE cash.discrepant_checkout_id=p.id
            AND cash.state='refunded' AND cash.amount_cents=(SELECT sum(r.amount_cents) FROM billing_refunds r
              WHERE r.payment_intent_id=cash.id AND r.state='succeeded' AND r.currency=cash.currency
                AND r.merchant_instance_id=cash.merchant_instance_id AND r.provider_ref IS NOT NULL)
        ))) OR ${manualReceiptHold})
        AND (p.statement_id=s.id OR EXISTS (
          SELECT 1 FROM billing_statement_items prev
          JOIN receivable_obligations o ON o.id=prev.obligation_id AND o.org_id=s.org_id
          JOIN billing_statement_items cur ON cur.statement_id=s.id AND cur.is_active
          JOIN receivable_obligations n ON n.id=cur.obligation_id AND n.org_id=s.org_id
          WHERE prev.statement_id=p.statement_id AND (n.id=o.id OR
            (o.dispatch_batch_id=n.dispatch_batch_id AND o.source_ref_type=n.source_ref_type
              AND n.source_ref_type IN ('dispatch_pack_freight','dispatch_pack_material_handling')))
        )))`,[targets.map(t=>t.id),targets.map(t=>t.org_id),includeProcessing]);
  return new Set(matches.rows.map(row=>row.id));
}

export async function hasUnresolvedSecondaryCheckout(db: DB, orgId: string, statementId: string, includeProcessing=true) {
  return (await secondaryPaymentReviewIds(db,[{id:statementId,org_id:orgId}],includeProcessing)).has(statementId);
}

async function withPaymentReview<T extends PaymentReviewTarget & {state:string}>(db:DB, statements:T[]) {
  const reviewing=await secondaryPaymentReviewIds(db,statements.filter(s=>s.state==="open"));
  return statements.map(s=>({...s,payment_review_required:reviewing.has(s.id)}));
}

export async function initiateSecondaryStatementCheckout(
  db: DB,
  actor: Actor,
  statementId: string,
  rawInput: unknown,
  idempotencyKey: string,
  options?: {
    returnUrls?: { successUrl: string; cancelUrl: string };
    demoCheckoutUrl?: string;
    bypassCustomerSessionCheck?: boolean;
    sourceLinkId?: string;
    expectedIntentId?: string;
  },
) {
  if (!options?.bypassCustomerSessionCheck) {
    guard(actor.kind === "customer", "FORBIDDEN", "Customer checkout session required.", 403);
    await requireCustomerActive(db, actor);
  }
  const orgId = organization(actor)!;
  const input = statementCheckoutSchema.parse(rawInput ?? {});
  await lock(db, `org:${orgId}`);

  const st = (
    await db.query<{
      id: string;
      statement_no: string;
      org_id: string;
      currency: "USD" | "CNY";
      legal_entity_id: string;
      merchant_instance_id: string;
      total_cents: number;
      state: string;
      expires_at: Date;
    }>(`SELECT * FROM billing_statements WHERE id = $1 AND org_id = $2 FOR UPDATE`, [statementId, orgId])
  ).rows[0];
  guard(st, "NOT_FOUND", `Billing statement '${statementId}' not found.`, 404);
  guard(st.state === "open", "STATEMENT_NOT_PAYABLE", `Statement '${st.statement_no}' is in state '${st.state}'.`, 409);
  guard(st.expires_at.getTime() > Date.now(), "STATEMENT_EXPIRED", "This billing statement has expired; request a new statement.", 409);
  const expiredQuoteOb = (
    await db.query<{ id: string }>(
      `SELECT o.id
       FROM receivable_obligations o
       JOIN billing_statement_items bsi ON bsi.obligation_id = o.id
       WHERE bsi.statement_id = $1 AND o.quote_expires_at IS NOT NULL AND o.quote_expires_at <= now()
       LIMIT 1`,
      [st.id],
    )
  ).rows[0];
  guard(!expiredQuoteOb, "QUOTE_EXPIRED", "An underlying quote in this statement has expired; issue a fresh statement.", 409);

  const nonOpenOb = (
    await db.query<{ id: string }>(
      `SELECT o.id
       FROM receivable_obligations o
       JOIN billing_statement_items bsi ON bsi.obligation_id = o.id
       WHERE bsi.statement_id = $1 AND bsi.is_active = true
         AND (o.state <> 'open' OR o.voided_at IS NOT NULL)
       LIMIT 1`,
      [st.id],
    )
  ).rows[0];
  guard(!nonOpenOb, "STATEMENT_NOT_PAYABLE", "Statement contains obligations that are no longer open for payment.", 409);

  const stalePackOb = (
    await db.query<{ id: string }>(
      `SELECT o.id
       FROM receivable_obligations o
       JOIN billing_statement_items bsi ON bsi.obligation_id = o.id
       JOIN outbound_pick_pack_jobs j
         ON j.dispatch_batch_id = o.dispatch_batch_id
        AND j.status NOT IN ('cancelled', 'superseded')
       WHERE bsi.statement_id = $1
         AND bsi.is_active = true
         AND o.dispatch_batch_id IS NOT NULL
         AND (
           o.quote_version_id IS NOT NULL
           OR o.source_ref_type IN ('dispatch_pack_freight', 'dispatch_pack_material_handling')
         )
         AND NOT (o.id = ANY(j.active_receivable_ids))
       LIMIT 1`,
      [st.id],
    )
  ).rows[0];
  guard(
    !stalePackOb,
    "STALE_PACK_QUOTE_SUPERSEDED",
    "This statement includes a superseded packing quote after repack or address change; generate a fresh statement.",
    409,
  );

  let manualEnvironment: "sandbox" | "live" = "sandbox";
  if (input.provider === "paypal_manual") {
    const ppProvider = (await db.query<{ enabled: boolean; lifecycle_state: string; environment: "sandbox" | "live" }>(
      `SELECT enabled, lifecycle_state, environment FROM integration_providers WHERE provider_key = 'paypal_manual'`,
    )).rows[0];
    guard(ppProvider?.enabled && ppProvider.lifecycle_state === "enabled",
      "CHANNEL_DISABLED", "PayPal Manual Invoice is disabled by finance configuration.", 409);
    manualEnvironment = isDemo() ? "sandbox" : ppProvider.environment;
  }

  await db.query(
    `UPDATE billing_payment_intents SET state='canceled', checkout_stop_reason='session_deadline', updated_at=now()
     WHERE statement_id=$1 AND provider='stripe' AND state='requires_payment'
       AND checkout_expires_at <= clock_timestamp()`, [st.id]);
  if (!options?.sourceLinkId) {
    const held = await db.query(`SELECT 1 FROM billing_payment_intents p
      WHERE p.statement_id=$1 AND ${manualReceiptHold} LIMIT 1`, [st.id]);
    guard(!held.rowCount, "MANUAL_RECEIPT_PENDING", "Finance must review the existing PayPal invoice before payment.", 409);
  }
  guard(!await hasUnresolvedSecondaryCheckout(db,orgId,st.id,false),
    "CHECKOUT_UNAVAILABLE","Confirm the previous checkout with the original merchant before paying.",409);
  let existingOpen: Record<string,unknown> | undefined = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM billing_payment_intents WHERE statement_id = $1 AND state IN ('requires_payment', 'processing') LIMIT 1 FOR UPDATE`,
      [st.id],
    )
  ).rows[0];
  // Only a fresh, separately authorized request can release an abandoned
  // *local* reservation. Dispatch commits its marker before leaving the same
  // org/statement/intent locks. An unknown outcome is never a non-submission.
  if (!options?.expectedIntentId && existingOpen?.provider === "stripe" && !existingOpen.provider_ref) {
    const released = await db.query(`
      UPDATE billing_payment_intents p SET state='canceled',checkout_stop_reason='unsubmitted_link_inactive',
        provider_data=provider_data-'checkout_request_enc',updated_at=now()
      WHERE p.id=$1 AND p.org_id=$2 AND p.statement_id=$3 AND p.provider='stripe'
        AND p.state='requires_payment' AND p.provider_ref IS NULL AND p.provider_payment_intent_id IS NULL
        AND NOT p.confirmed_by_server AND p.provider_data ? 'checkout_request_enc'
        AND NOT (p.provider_data ?| ARRAY['checkout_submitted_at','checkout_lease_until','checkout_url'])
        AND EXISTS (SELECT 1 FROM billing_payment_links l
          WHERE l.id::text=p.provider_data->>'checkout_link_id' AND l.org_id=p.org_id
            AND l.statement_id=p.statement_id AND l.id IS DISTINCT FROM $4::uuid
            AND (l.state IN ('revoked','superseded','expired') OR (l.state='active' AND l.expires_at<=clock_timestamp()))
          FOR UPDATE)`,[existingOpen.id,orgId,st.id,options?.sourceLinkId ?? null]);
    if (released.rowCount) {
      await audit(db,actor,"secondary_unsubmitted_link_released","billing_payment_intent",String(existingOpen.id),
        {statement_id:st.id});
      existingOpen=undefined;
    }
  }
  // Never turn a stale request, a switched channel or a final read into
  // authorization for a replacement. An idempotency receipt stores no URL.
  const boundKey = st.id + ":" + idempotencyKey;
  const prior = (await db.query<{id:string;provider:string}>(
    "SELECT id,provider FROM billing_payment_intents WHERE idempotency_key=$1", [boundKey])).rows[0];
  guard(!prior || (prior.id === existingOpen?.id && prior.provider === input.provider),
    "IDEMPOTENCY_CONFLICT", "This checkout attempt is no longer current.", 409);
  guard(!options?.expectedIntentId || (options.expectedIntentId === existingOpen?.id && existingOpen.provider === input.provider),
    "STATEMENT_NOT_PAYABLE", "The original checkout is no longer available.", 409);
  const bind = async (intentId: string) => {
    const receipt = await idempotent(db, "secondary-checkout:" + st.id, idempotencyKey,
      { input, link: options?.sourceLinkId ?? null, actor: actor.id }, async () => ({ intentId }));
    guard(receipt.intentId === intentId,"IDEMPOTENCY_CONFLICT","Checkout already belongs to a different attempt.",409);
  };
  if (existingOpen && existingOpen.provider === input.provider) {
    const saved = existingOpen.provider_data as Record<string, unknown>;
    await bind(String(existingOpen.id));
    if (input.provider === "stripe") {
      guard(existingOpen.state === "requires_payment", "STATEMENT_NOT_PAYABLE", "Payment confirmation is pending.", 409);
      guard(!saved.checkout_link_id || saved.checkout_link_id === options?.sourceLinkId || existingOpen.provider_ref,
        "CHECKOUT_UNAVAILABLE","Confirm the original signed checkout before continuing.",409);
      guard(!existingOpen.provider_ref || saved.checkout_url, "CHECKOUT_UNAVAILABLE", "Checkout is awaiting confirmation.", 409);
    }
    return {
      intent: existingOpen,
      checkout_url: input.provider === "stripe" && saved.checkout_url ? String(saved.checkout_url) : null,
    };
  }
  guard(
    !existingOpen || existingOpen.state !== "processing",
    "CONCURRENT_DOUBLE_PAYMENT_DETECTED",
    "Another payment intent is already processing for this statement.",
    409,
  );
  if (existingOpen) {
    guard(existingOpen.provider !== "stripe" || existingOpen.provider_ref ||
      !(existingOpen.provider_data as Record<string, unknown>).checkout_submitted_at,
      "CONCURRENT_DOUBLE_PAYMENT_DETECTED", "Confirm the original checkout before switching payment channels.",409);
    guard(
      existingOpen.provider !== "paypal_manual" ||
        (!existingOpen.external_transaction_id &&
          !["receipt_recorded", "underpaid", "overpaid"].includes(String(existingOpen.manual_state ?? ""))),
      "MANUAL_RECEIPT_PENDING",
      "A recorded PayPal manual receipt is awaiting finance verification for this statement.",
      409,
    );
    await db.query(`UPDATE billing_payment_intents SET state = 'canceled', checkout_stop_reason = 'method_switched', updated_at = now() WHERE id = $1`, [
      existingOpen.id,
    ]);
  }

  const intentId = uuid();
  let checkoutUrl: string | null = null;
  let checkoutExpirySec: number | null = null;
  let providerRef: string | null = null;
  let envLabel: "sandbox" | "live" = "sandbox";
  let providerData: Record<string, unknown> = {};

  if (input.provider === "stripe") {
    if (isDemo()) {
      checkoutUrl = options?.demoCheckoutUrl ?? `${appOrigin()}/checkout/demo-billing/${intentId}`;
      providerRef = `demo_bill_${intentId}`;
      providerData = { demo: true, checkout_url: checkoutUrl };
    } else {
      const globalCfg = await stripeSettingsFromDb(db);
      guard(globalCfg.enabled !== false, "CHANNEL_DISABLED", "Stripe Checkout is currently disabled by administrator.", 409);
      const creds: MerchantStripeCredentialResolution = await resolveMerchantStripeCredentials(db, {
        merchantInstanceId: st.merchant_instance_id,
        forNewCheckout: false,
      });
      guard(
        creds.source !== "unavailable" && creds.available && creds.key,
        "STRIPE_UNAVAILABLE",
        creds.reason ?? "Original statement merchant Stripe credentials unavailable.",
        503,
      );
      guard(
        creds.mode !== "live" || globalCfg.liveEnabled,
        "LIVE_PAYMENTS_DISABLED",
        "Live payments have not been enabled.",
        503,
      );
      envLabel = creds.environment ?? "sandbox";
      checkoutExpirySec = Math.min(Math.floor(st.expires_at.getTime() / 1000), Math.floor(Date.now() / 1000) + 86400);
      guard(checkoutExpirySec >= Math.ceil(Date.now() / 1000) + 1830, "QUOTE_EXPIRED",
        "Too little time remains for a Stripe checkout; request a fresh billing statement.", 409);
      const params: Stripe.Checkout.SessionCreateParams = {
          mode: "payment",
          client_reference_id: st.id,
          expires_at: checkoutExpirySec,
          metadata: {
            billing_intent_id: intentId,
            billing_statement_id: st.id,
            org_id: st.org_id,
            merchant_instance_id: st.merchant_instance_id,
            legal_entity_id: st.legal_entity_id,
          },
          payment_intent_data: {
            metadata: {
              billing_intent_id: intentId,
              billing_statement_id: st.id,
              org_id: st.org_id,
              merchant_instance_id: st.merchant_instance_id,
              legal_entity_id: st.legal_entity_id,
            },
          },
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: st.currency.toLowerCase(),
                unit_amount: st.total_cents,
                product_data: { name: `QC Warehouse Statement ${st.statement_no}` },
              },
            },
          ],
          success_url: options?.returnUrls?.successUrl ?? `${appOrigin()}/account/billing?statement=${st.id}&checkout=returned`,
          cancel_url: options?.returnUrls?.cancelUrl ?? `${appOrigin()}/account/billing?statement=${st.id}`,
      };
      // Encrypt the exact request template. Bearer links contain a placeholder,
      // never the token itself (not even inside the ciphertext).
      providerData = {
        checkout_mode: creds.mode, checkout_request_enc: seal(canonicalJson(params)).toString("base64url"),
        ...(options?.sourceLinkId ? { checkout_link_id: options.sourceLinkId } : {}),
      };
    }
  }

  if (input.provider === "paypal_manual") {
    // The obligation's immutable accounting merchant is not necessarily the
    // PayPal payee. Never infer that account from a Stripe statement.
    envLabel = manualEnvironment;
    const merchant = await resolvePrimaryActiveMerchant(db, "paypal_manual", envLabel);
    guard(merchant ? merchant.legal_entity_id === st.legal_entity_id && merchant.entity_status === "active" &&
      merchant.external_account_id.trim() : envLabel === "sandbox",
      "ORIGINAL_MERCHANT_UNAVAILABLE", "No PayPal recipient is available for this legal entity.", 409);
    providerData = { paypal_merchant_id: merchant?.id ?? null };
  }

  const intent = await one(
    db,
    `INSERT INTO billing_payment_intents (
       id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id,
       currency, amount_cents, state, provider_ref, manual_state, payer_email, idempotency_key, provider_data, checkout_expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'requires_payment',$10,$11,$12,$13,$14::jsonb,to_timestamp($15))
     RETURNING *`,
    [
      intentId,
      st.id,
      st.org_id,
      input.provider,
      envLabel,
      st.merchant_instance_id,
      st.legal_entity_id,
      st.currency,
      st.total_cents,
      providerRef,
      input.provider === "paypal_manual" ? "invoice_requested" : null,
      input.payer_email ?? null,
      boundKey,
      canonicalJson(providerData),
      checkoutExpirySec,
    ],
  );

  await bind(intentId);
  await audit(db, actor, "initiate_secondary_statement_checkout", "billing_payment_intent", intentId, {
    statement_id: st.id,
    provider: input.provider,
    amount_cents: st.total_cents,
    merchant_instance_id: st.merchant_instance_id,
  });

  return { intent, checkout_url: checkoutUrl };
}

type SecondaryStripeReservation = {
  id: string; statement_id: string; org_id: string; provider_ref: string|null;
  merchant_instance_id: string; legal_entity_id: string; amount_cents: number;
  currency: string; environment: string; state: string; checkout_expires_at: Date;
  confirmed_by_server:boolean; provider_payment_intent_id:string|null; discrepant_checkout_id:string|null;
  provider_data: { checkout_request_enc?:string; checkout_submitted_at?:string; checkout_mode?:string;
    checkout_lease_until?:number; checkout_link_id?:string; checkout_unpaid_event_id?:string;
    stripe_amount_review?:{event:string;pi:string|null}; verified_nonbookable_cash?:unknown };
};

// All recovery paths, including a signed webhook delivered before the POST
// response, must identify the very same reservation and the original account.
function matchesCreatedCheckout(row:SecondaryStripeReservation, session:Stripe.Checkout.Session) {
  const meta = session.metadata;
  const live = row.environment === "live";
  return Boolean(row.provider_data.checkout_submitted_at && stripeCheckoutMode(session.id) === (live ? "live" : "test") &&
    session.livemode === live && session.expires_at === Math.floor(row.checkout_expires_at.getTime()/1000) &&
    session.amount_total === row.amount_cents && session.currency?.toUpperCase() === row.currency &&
    session.client_reference_id === row.statement_id && meta?.billing_intent_id === row.id &&
    meta.billing_statement_id === row.statement_id && meta.org_id === row.org_id &&
    meta.merchant_instance_id === row.merchant_instance_id && meta.legal_entity_id === row.legal_entity_id);
}

async function reservedIntent(db:DB,id:string,org:string) {
  await lock(db,"org:"+org);
  return one<SecondaryStripeReservation>(db,
    "SELECT * FROM billing_payment_intents WHERE id=$1 AND org_id=$2 AND provider='stripe' FOR UPDATE",[id,org]);
}

async function bindCreatedCheckout(db:DB,row:SecondaryStripeReservation,s:Stripe.Checkout.Session,
  source:"response"|"webhook"|"reconciliation"="response") {
  if(row.provider_ref) {
    guard(row.provider_ref===s.id,"PAYMENT_MISMATCH","Conflicting confirmation for this checkout.",409);
    return;
  }
  guard(matchesCreatedCheckout(row,s),"PAYMENT_MISMATCH","The original merchant checkout does not match this reservation.",409);
  const canPresent=source==="response" && row.state==="requires_payment" && s.status==="open" &&
    row.checkout_expires_at.getTime()>Date.now();
  await db.query(`UPDATE billing_payment_intents SET provider_ref=$2,
      provider_data=(provider_data-'checkout_request_enc'-'checkout_lease_until') || $3::jsonb, updated_at=now()
    WHERE id=$1`,[row.id,s.id,canPresent&&s.url?{checkout_url:s.url}:{}]);
  // 097 queues closure on a state change *with* a known session. If a
  // supersession won the race before the response, close this session now.
  if(row.state==="canceled" && source==="response" && s.status!=="expired") {
    await event(db,"payment.checkout_expire",{billing_intent_id:row.id});
  }
  await resolveProviderConfirmation(db,row.org_id,{payment_intent_id:row.id,reason:"checkout_creation_unknown"},s.id);
  await audit(db,null,"secondary_checkout_bound","billing_payment_intent",row.id,
    {statement_id:row.statement_id,provider_ref:s.id,from_webhook:source==="webhook",source});
}

async function noteUnknownCheckout(db:DB,row:SecondaryStripeReservation) {
  if(row.provider_ref||!row.provider_data.checkout_submitted_at)return;
  const recorded=await db.query(`INSERT INTO tickets(id,public_no,org_id,category,subject,details)
      SELECT $1,$2,$3,'payment_refund','Confirm checkout creation with original merchant',$4::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM tickets WHERE org_id=$3 AND category='payment_refund'
        AND details->>'reason'='checkout_creation_unknown' AND details->>'payment_intent_id'=$5::uuid::text)`,
    [uuid(),code("PAY-"),row.org_id,{reason:"checkout_creation_unknown",payment_intent_id:row.id,
      statement_id:row.statement_id,merchant_instance_id:row.merchant_instance_id,
      amount_cents:row.amount_cents,currency:row.currency},row.id]);
  await db.query(`UPDATE billing_payment_intents SET provider_data=provider_data-'checkout_lease_until',
    updated_at=now() WHERE id=$1`,[row.id]);
  if(recorded.rowCount)await audit(db,null,"secondary_checkout_awaiting_confirmation","billing_payment_intent",row.id);
}

// The caller supplies a complete authorization, not merely an intent ID. The
// public entry verifies its own signed link and scope again before dispatch and
// before delivery. Neither locks nor a DB transaction span the network call.
export async function runSecondaryCheckout<T extends {intent:Record<string,unknown>;checkout_url:string|null}>(
  authorize:(db:DB,expectedIntentId?:string)=>Promise<T>, signedToken?:string
):Promise<T> {
  const first=await transaction(db=>authorize(db));
  if(first.intent.provider!=="stripe"||first.intent.provider_ref)return first;
  const id=String(first.intent.id),org=String(first.intent.org_id);
  const prepared=await transaction(async db=>{
    const current=await authorize(db,id);
    guard(current.intent.org_id===org && current.intent.id===id,"PAYMENT_MISMATCH","Checkout ownership changed.",409);
    const row=await reservedIntent(db,id,org);
    if(row.provider_ref)return null;
    const saved=row.provider_data;
    guard(!isDemo() && row.state==="requires_payment" && saved.checkout_request_enc && row.checkout_expires_at.getTime()>Date.now(),
      "CHECKOUT_UNAVAILABLE","The original checkout requires review.",409);
    guard(!saved.checkout_lease_until || saved.checkout_lease_until<=Date.now(),
      "CONCURRENT_DOUBLE_PAYMENT_DETECTED","The original checkout is being confirmed.",409);
    const mode=row.environment==="live"?"live":"test";
    const globalCfg=await stripeSettingsFromDb(db);
    const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:row.merchant_instance_id,mode,forNewCheckout:false});
    guard(globalCfg.enabled!==false && (mode!=="live"||globalCfg.liveEnabled) && creds.available&&creds.key &&
      creds.mode===mode && saved.checkout_mode===mode && creds.legalEntityId===row.legal_entity_id &&
      creds.merchantInstanceId===row.merchant_instance_id,
      "ORIGINAL_MERCHANT_UNAVAILABLE","The original merchant cannot currently confirm checkout.",503);
    const params:Stripe.Checkout.SessionCreateParams=JSON.parse(unseal(Buffer.from(saved.checkout_request_enc,"base64url")));
    if (saved.checkout_link_id) {
      guard(signedToken && params.success_url && params.cancel_url &&
        params.success_url.endsWith("/pay/__qcw_payment_link__?checkout=success") &&
        params.cancel_url.endsWith("/pay/__qcw_payment_link__?checkout=cancelled"),
        "CHECKOUT_UNAVAILABLE","The original signed payment link is required.",409);
      params.success_url=params.success_url.replace("__qcw_payment_link__",signedToken);
      params.cancel_url=params.cancel_url.replace("__qcw_payment_link__",signedToken);
    }
    const meta=params.metadata;
    const price=params.line_items?.[0]?.price_data;
    guard(params.client_reference_id===row.statement_id && meta?.billing_intent_id===id &&
      meta.billing_statement_id===row.statement_id && meta.merchant_instance_id===row.merchant_instance_id &&
      meta.legal_entity_id===row.legal_entity_id && meta.org_id===org &&
      price?.unit_amount===row.amount_cents && price.currency.toUpperCase()===row.currency &&
      params.expires_at===Math.floor(row.checkout_expires_at.getTime()/1000),
      "PAYMENT_MISMATCH","Frozen checkout request no longer matches this statement.",409);
    await db.query(`UPDATE billing_payment_intents SET provider_data=provider_data||$2::jsonb,updated_at=now()
      WHERE id=$1`,[id,{checkout_submitted_at:saved.checkout_submitted_at??new Date().toISOString(),checkout_lease_until:Date.now()+45000}]);
    return {params,key:creds.key};
  });
  if(prepared) {
    try {
      const stripe=createStripeClient(prepared.key,{timeout:10000,maxNetworkRetries:1});
      const session=await stripe.checkout.sessions.create(prepared.params,{idempotencyKey:id});
      await transaction(async db=>bindCreatedCheckout(db,await reservedIntent(db,id,org),session));
    } catch(err) {
      await transaction(async db=>noteUnknownCheckout(db,await reservedIntent(db,id,org)));
      if(err instanceof Problem)throw err;
      throw new Problem("CHECKOUT_UNAVAILABLE","The original checkout is pending confirmation. Retry this statement only.",503);
    }
  }
  const fresh=await transaction(db=>authorize(db,id));
  guard(fresh.intent.id===id && fresh.intent.org_id===org && fresh.intent.provider_ref && fresh.checkout_url,
    "CHECKOUT_UNAVAILABLE","This checkout cannot currently be displayed.",409);
  return {...first,intent:fresh.intent,checkout_url:fresh.checkout_url};
}

export async function settleSecondaryBillingIntent(
  db: DB,
  params: {
    paymentIntentId: string;
    providerRef: string;
    providerPaymentIntentId?: string | null;
    confirmedByServerWebhookOrFinance: boolean;
    confirmedAtSec?: number | null;
    verifiedBy?: string | null;
    details?: Record<string, unknown>;
  },
) {
  const pre = await one<{ org_id: string; statement_id: string }>(
    db,
    `SELECT org_id, statement_id FROM billing_payment_intents WHERE id = $1`,
    [params.paymentIntentId],
  );
  await lock(db, `org:${pre.org_id}`);

  const intent = await one<{
    id: string;
    statement_id: string;
    org_id: string;
    provider: "stripe" | "paypal_manual" | "paypal_auto";
    merchant_instance_id: string;
    legal_entity_id: string;
    currency: "USD" | "CNY";
    amount_cents: number;
    state: PaymentIntentContract["state"];
    checkout_stop_reason: string | null;
    checkout_expires_at: Date | null;
    environment: string;
    provider_ref: string | null;
    provider_payment_intent_id: string | null;
    reconciliation_reason: string | null; discrepant_checkout_id: string | null;
    provider_data: Record<string, unknown>;
  }>(db, `SELECT * FROM billing_payment_intents WHERE id = $1 FOR UPDATE`, [params.paymentIntentId]);

  guard(!intent.discrepant_checkout_id && !intent.provider_data.stripe_amount_review &&
    (intent.provider!=="stripe" || !await legacySecondaryReview(db,intent.id)),
    "PAYMENT_MISMATCH", "Unapplied cash cannot be used to settle this statement.",409);
  if (intent.provider==="stripe" && params.providerPaymentIntentId && !params.details?.demo)
    await claimStripeReceipt(db,params.providerPaymentIntentId,true,intent);
  if (["succeeded", "partially_refunded", "refunded"].includes(intent.state)) {
    guard(intent.provider_ref === params.providerRef &&
      (!params.providerPaymentIntentId || intent.provider_payment_intent_id === params.providerPaymentIntentId),
      "PAYMENT_MISMATCH", "A different transaction cannot replace a confirmed receipt.", 409);
    return { idempotent: true, intent_id: intent.id, reconciled_only: Boolean(intent.reconciliation_reason) };
  }

  guard(
    params.confirmedByServerWebhookOrFinance,
    "PAYMENT_NOT_SERVER_CONFIRMED",
    "Client redirect cannot confirm billing payment; server webhook or two-person finance verification required.",
    409,
  );

  const st = await one<{
    id: string;
    statement_no: string;
    org_id: string;
    currency: "USD" | "CNY";
    merchant_instance_id: string;
    legal_entity_id: string;
    total_cents: number;
    state: string;
    expires_at: Date;
  }>(db, `SELECT * FROM billing_statements WHERE id = $1 FOR UPDATE`, [intent.statement_id]);

  const siblingStates = (
    await db.query<{ state: PaymentIntentContract["state"] }>(
      `SELECT state FROM billing_payment_intents p WHERE statement_id = $1 AND id <> $2
         AND EXISTS (SELECT 1 FROM billing_payment_allocations a WHERE a.payment_intent_id = p.id)`,
      [st.id, intent.id],
    )
  ).rows.map((r) => r.state);

  const obs = (
    await db.query<ObligationDbRow & { item_is_active: boolean }>(
      `SELECT o.*, bsi.is_active AS item_is_active
       FROM receivable_obligations o
       JOIN billing_statement_items bsi ON bsi.obligation_id = o.id
       WHERE bsi.statement_id = $1
       ORDER BY o.id FOR UPDATE OF o`,
      [st.id],
    )
  ).rows;

  const receivedSec = params.confirmedAtSec ?? Math.floor(Date.now() / 1000);
  guard(Number.isFinite(receivedSec) && receivedSec > 0, "PAYMENT_MISMATCH", "Invalid receipt time.", 409);
  const receivedMs = receivedSec * 1000;
  const isExpired = st.expires_at.getTime() <= receivedMs ||
    (intent.checkout_expires_at && intent.checkout_expires_at.getTime() <= receivedMs) ||
    obs.some((o) => o.quote_expires_at && o.quote_expires_at.getTime() <= receivedMs);
  // A delayed webhook may follow the automatic expiry sweep. Recover only the
  // exact original reservation, never a cancelled/replaced/voided obligation.
  const historicalReview = intent.provider === "paypal_manual" && Boolean(intent.provider_data.historical_recorded_by);
  const recoverExpired = !historicalReview && st.state === "expired" && st.expires_at.getTime() <= Date.now() && !isExpired &&
    !(await db.query(`SELECT 1 FROM billing_statement_items
      WHERE obligation_id=ANY($1::uuid[]) AND statement_id<>$2 AND is_active LIMIT 1`,
      [obs.map((o) => o.id), st.id])).rowCount;
  const canceledAttempt = intent.state === "canceled" &&
    !["provider_expired", "session_deadline", "expired"].includes(intent.checkout_stop_reason ?? "");
  const competingSucceeded = siblingStates.some((s) => ["succeeded", "partially_refunded", "refunded"].includes(s));
  const anySettled = obs.some(
    (o) => (!o.item_is_active && !recoverExpired) || Boolean(o.applied_payment_intent_id) || Boolean(o.free_authorization) || Boolean(o.voided_at) || o.state !== "open",
  );

  await db.query(
    `UPDATE billing_payment_intents
     SET state = 'succeeded',
         provider_ref = $2,
         provider_payment_intent_id = COALESCE($3, provider_payment_intent_id),
         confirmed_by_server = true,
         confirmed_at = COALESCE(to_timestamp($4), now()),
         verified_by = COALESCE($5, verified_by),
         provider_data = provider_data || $6::jsonb,
         updated_at = now()
     WHERE id = $1`,
    [
      intent.id,
      params.providerRef,
      params.providerPaymentIntentId ?? null,
      receivedSec,
      params.verifiedBy ?? null,
      canonicalJson(params.details ?? {}),
    ],
  );

  if (intent.provider === "stripe") {
    await resolveProviderConfirmation(db, intent.org_id,
      { payment_intent_id: intent.id, reason: "completed_pending_webhook" }, params.providerRef);
  }
  if (historicalReview || (st.state !== "open" && !recoverExpired) || canceledAttempt || isExpired || competingSucceeded || anySettled) {
    const reasonCode = historicalReview ? "historical_manual_receipt" : isExpired
      ? "statement_expired_late_payment"
      : competingSucceeded || anySettled
        ? "concurrent_duplicate_payment"
        : canceledAttempt && st.state === "open" ? "canceled_attempt_paid" : `statement_in_${st.state}_state`;
    await db.query("UPDATE billing_payment_intents SET reconciliation_reason=$2 WHERE id=$1", [intent.id, reasonCode]);
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, details)
       VALUES ($1, $2, $3, $4, 'payment_refund', 'Reconcile late or competing secondary billing payment', $5::jsonb)`,
      [
        uuid(),
        code("PAY-"),
        st.org_id,
        obs[0]?.order_id ?? null,
        canonicalJson({
          payment_intent_id: intent.id,
          statement_id: st.id,
          statement_no: st.statement_no,
          merchant_instance_id: intent.merchant_instance_id,
          reason: reasonCode,
          amount_cents: intent.amount_cents,
        }),
      ],
    );
    await audit(db, null, "billing_reconciliation_required", "billing_payment_intent", intent.id, {
      statement_id: st.id,
      reason: reasonCode,
    });
    return { idempotent: false, intent_id: intent.id, reconciled_only: true, reason: reasonCode };
  }

  if (recoverExpired) {
    await db.query("UPDATE billing_statement_items SET is_active=true WHERE statement_id=$1", [st.id]);
    await audit(db, null, "secondary_ontime_payment_recovered", "billing_statement", st.id, { received_at: receivedSec });
  }
  const intentContract: PaymentIntentContract = {
    id: intent.id,
    orgId: intent.org_id,
    merchantInstanceId: intent.merchant_instance_id,
    currency: intent.currency,
    provider: intent.provider,
    amountCents: intent.amount_cents,
    state: "succeeded",
    confirmedByServerWebhookOrFinance: true,
  };

  let allocatedSum = 0;
  for (const ob of obs) {
    assertPaymentSettlementInvariant(toObligationContract(ob), intentContract, siblingStates);
    await db.query(
      `INSERT INTO billing_payment_allocations (
         payment_intent_id, statement_id, obligation_id, org_id,
         merchant_instance_id, legal_entity_id, currency, allocated_cents
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        intent.id,
        st.id,
        ob.id,
        st.org_id,
        intent.merchant_instance_id,
        intent.legal_entity_id,
        intent.currency,
        ob.amount_cents,
      ],
    );
    allocatedSum += ob.amount_cents;
    await db.query(
      `UPDATE receivable_obligations
       SET paid_cents = amount_cents,
           state = 'paid',
           applied_payment_intent_id = $2,
           updated_at = now()
       WHERE id = $1`,
      [ob.id, intent.id],
    );
  }
  guard(
    allocatedSum === intent.amount_cents,
    "ALLOCATION_MISMATCH",
    `Cent-exact allocation sum (${allocatedSum}) !== payment amount (${intent.amount_cents}).`,
    500,
  );

  await db.query(
    `UPDATE billing_statements
     SET state = 'paid', applied_payment_intent_id = $2, paid_at = to_timestamp($3), updated_at = now()
     WHERE id = $1`,
    [st.id, intent.id, receivedSec],
  );
  await db.query(
    `UPDATE billing_payment_intents SET state = 'canceled', updated_at = now()
     WHERE statement_id = $1 AND id <> $2 AND state = 'requires_payment'`,
    [st.id, intent.id],
  );
  await invalidatePaymentLinksAndRemindersForStatement(db, st.id, "paid", {
    paidIntentId: intent.id,
    reason: "statement_settled",
  });
  if (obs.some((o) => o.purpose === "reference_sealing" || o.purpose === "reference_renewal")) {
    const { applyGoldenCustodyContractPaymentSettlement } = await import("./golden-custody");
    await applyGoldenCustodyContractPaymentSettlement(
      db,
      obs.map((o) => o.id),
      intent.id,
      st.id,
    );
  }
  const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
  await syncOutboundDispatchBatchReleaseFromObligations(
    db,
    obs.map((o) => o.id),
  );
  await db.query(
    `INSERT INTO outbox_events (type, payload)
     VALUES ('billing.statement_paid', $1::jsonb)`,
    [
      canonicalJson({
        statement_id: st.id,
        statement_no: st.statement_no,
        payment_intent_id: intent.id,
        org_id: st.org_id,
        order_id: obs[0]?.order_id ?? null,
        amount_cents: intent.amount_cents,
        currency: intent.currency,
      }),
    ],
  );
  await audit(db, null, "billing_statement_paid", "billing_statement", st.id, {
    payment_intent_id: intent.id,
    amount_cents: intent.amount_cents,
    merchant_instance_id: intent.merchant_instance_id,
  });
  return { idempotent: false, intent_id: intent.id, reconciled_only: false, allocated_cents: allocatedSum };
}

export async function demoConfirmSecondaryStatementPayment(db: DB, actor: Actor, intentId: string) {
  guard(isDemo(), "NOT_FOUND", "Demo billing confirmation is only enabled in demo/test mode.", 404);
  const orgId = organization(actor);
  const intent = (
    await db.query<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM billing_payment_intents WHERE id = $1 AND ($2::uuid IS NULL OR org_id = $2)`,
      [intentId, actor.kind === "customer" ? orgId : null],
    )
  ).rows[0];
  guard(intent, "NOT_FOUND", `Billing payment intent '${intentId}' not found.`, 404);
  return settleSecondaryBillingIntent(db, {
    paymentIntentId: intent.id,
    providerRef: `demo_bill_${intent.id}`,
    providerPaymentIntentId: `pi_demo_bill_${intent.id}`,
    confirmedByServerWebhookOrFinance: true,
    confirmedAtSec: Math.floor(Date.now() / 1000),
    details: { demo: true },
  });
}

type ManualIntent = {
  id: string; provider: string; state: string; statement_state: string; statement_open: boolean; created_at: Date;
  amount_cents: number; currency: string; manual_state: string; confirmed_by_server: boolean;
  external_invoice_no: string | null; external_transaction_id: string | null;
  recorded_by: string | null; verified_by: string | null; received_amount_cents: number | null;
  payer_email: string | null; provider_data: {
    paypal_issued_by?: string; paypal_issued_at?: string; invoice_notes?: string;
    paypal_received_at?: string | null; paypal_received_currency?: string; receipt_notes?: string;
    receipt_version?: string; receipt_superseded?: boolean; verification_notes?: string;
    historical_recorded_by?: string; historical_rejected_by?: string;
  };
};

async function lockedSecondaryPaypal(db: DB, id: string) {
  const owner = await one<{org_id:string;statement_id:string}>(db,
    "SELECT org_id, statement_id FROM billing_payment_intents WHERE id=$1", [id]);
  await lock(db, "org:" + owner.org_id);
  await one(db, "SELECT id FROM billing_statements WHERE id=$1 AND org_id=$2 FOR UPDATE",
    [owner.statement_id, owner.org_id]);
  const intent = await one<ManualIntent>(db, `SELECT p.*, s.state AS statement_state,
    (s.state='open' AND s.expires_at>clock_timestamp()) AS statement_open
    FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id AND s.org_id=p.org_id
    WHERE p.id=$1 FOR UPDATE OF p`, [id]);
  guard(intent.provider === "paypal_manual", "INVALID_REQUEST", "A PayPal Manual invoice is required.", 422);
  return intent;
}

function receiptEvidence(intent: ManualIntent) {
  const saved = intent.provider_data;
  return {
    // Old rows predate the token and cannot be superseded without a rejection.
    receipt_version: saved.receipt_version ?? intent.id,
    external_invoice_no: intent.external_invoice_no, external_transaction_id: intent.external_transaction_id,
    received_amount_cents: intent.received_amount_cents, currency: saved.paypal_received_currency ?? intent.currency,
    received_at: saved.paypal_received_at ?? null, recorded_by: intent.recorded_by, notes: saved.receipt_notes,
    payer_email: intent.payer_email, issued_by: saved.paypal_issued_by, issued_at: saved.paypal_issued_at,
  };
}

export async function recordSecondaryPaypalManualReceipt(
  db: DB, actor: Actor, intentId: string, rawInput: unknown, sessionHash: string,
) {
  const input = recordPaypalReceiptSchema.parse(rawInput ?? {});
  const intent = await lockedSecondaryPaypal(db, intentId);
  await requireStaffPermission(db, actor, "finance.manual_receipt_record");
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  const saved = intent.provider_data;
  guard(!intent.confirmed_by_server && ["requires_payment", "canceled"].includes(intent.state),
    "STATEMENT_NOT_PAYABLE", "This receipt is no longer editable.", 409);

  if (input.action === "issue_invoice") {
    const issuedAt = new Date(input.issued_at);
    guard(intent.statement_open && intent.state === "requires_payment" && !intent.external_transaction_id,
      "STATEMENT_NOT_PAYABLE", "Only an open request can be issued.", 409);
    guard(issuedAt.getTime() <= Date.now() &&
      Math.floor(issuedAt.getTime()/1000) >= Math.floor(intent.created_at.getTime()/1000),
      "INVALID_RECEIVED_AT", "The invoice issue time must fall between request and now.", 422);
    if (intent.external_invoice_no) {
      guard(intent.external_invoice_no === input.external_invoice_no && saved.paypal_issued_by === actor.id &&
        saved.paypal_issued_at === issuedAt.toISOString() && saved.invoice_notes === input.notes,
        "PAYPAL_INVOICE_MISMATCH", "An issued invoice cannot be replaced.", 409);
    } else {
      const issue = { paypal_issued_by: actor.id, paypal_issued_at: issuedAt.toISOString(), invoice_notes: input.notes };
      await db.query(`UPDATE billing_payment_intents SET manual_state='invoice_sent', external_invoice_no=$2,
        provider_data=provider_data||$3::jsonb, updated_at=now() WHERE id=$1`,
        [intent.id, input.external_invoice_no, issue]);
      await audit(db, actor, "issue_secondary_paypal_invoice", "billing_payment_intent", intent.id, {
        ...issue, external_invoice_no: input.external_invoice_no,
      });
    }
    return { id: intent.id, manual_state: "invoice_sent", external_invoice_no: input.external_invoice_no };
  }

  const proof = receiptEvidence(intent);
  const tx = paypalReference(input.external_transaction_id);
  const currency = input.currency ?? intent.currency;
  const invoice = input.external_invoice_no ?? intent.external_invoice_no;
  const receivedAt = input.received_at ? new Date(input.received_at) : null;
  const recovering = intent.manual_state === "historical_review";
  guard(recovering || !intent.external_invoice_no || invoice === intent.external_invoice_no,
    "PAYPAL_INVOICE_MISMATCH", "Use the number on the original PayPal invoice.", 409);
  if (recovering) {
    guard(saved.historical_rejected_by && saved.historical_rejected_by !== actor.id,
      "SELF_REVIEW_FORBIDDEN", "A different finance user must correct the historical proof.", 403);
    guard(input.expected_receipt_version === proof.receipt_version && intent.external_transaction_id &&
      paypalReference(intent.external_transaction_id) === tx, "RECEIPT_CHANGED", "Review the original transaction.", 409);
    guard(input.external_invoice_no && receivedAt && input.currency, "CANCELED_INVOICE_PROOF_REQUIRED",
      "Provide the original invoice, currency and dated historical receipt.", 409);
  } else if (intent.external_transaction_id || intent.recorded_by) {
    guard(intent.recorded_by === actor.id && intent.external_transaction_id &&
      paypalReference(intent.external_transaction_id) === tx && invoice === intent.external_invoice_no &&
      (input.payer_email ?? intent.payer_email) === intent.payer_email &&
      proof.received_amount_cents === input.received_amount_cents && proof.currency === currency &&
      proof.received_at === (receivedAt?.toISOString() ?? null) && proof.notes === input.notes,
      "RECEIPT_CHANGED", "Have another finance user reject the old evidence before correcting it.", 409);
    return { id: intent.id, manual_state: intent.manual_state, receipt_version: proof.receipt_version };
  }
  if (!recovering && (!intent.statement_open || intent.state === "canceled")) {
    guard(saved.paypal_issued_by && saved.paypal_issued_at && intent.external_invoice_no &&
      input.external_invoice_no === intent.external_invoice_no && receivedAt,
      "CANCELED_INVOICE_PROOF_REQUIRED", "Provide the original issued invoice and receipt time.", 409);
  }
  guard(!receivedAt || (receivedAt.getTime() > 0 && receivedAt.getTime() <= Date.now() &&
    (!saved.paypal_issued_at || receivedAt.getTime() >= Date.parse(saved.paypal_issued_at))),
    "INVALID_RECEIVED_AT", "Receipt time cannot precede invoice issue or be in the future.", 422);

  await reservePaypalReference(db, "secondary", intent.id, tx);
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  const manualState = currency !== intent.currency ? "discrepancy_flagged"
    : input.received_amount_cents < intent.amount_cents ? "underpaid"
    : input.received_amount_cents > intent.amount_cents ? "overpaid" : "receipt_recorded";
  const version = uuid();
  await db.query(`UPDATE billing_payment_intents SET manual_state=$2, external_invoice_no=$3,
    external_transaction_id=$4, payer_email=coalesce($5,payer_email), received_amount_cents=$6,
    recorded_by=$7, verified_by=NULL, provider_data=provider_data||$8::jsonb, updated_at=now() WHERE id=$1`,
    [intent.id, manualState, invoice, tx, input.payer_email ?? null, input.received_amount_cents, actor.id, {
      receipt_notes: input.notes, paypal_received_at: receivedAt?.toISOString() ?? null,
      paypal_received_currency: currency, receipt_version: version,
    }]);
  await audit(db, actor, "record_secondary_paypal_receipt", "billing_payment_intent", intent.id, {
    external_invoice_no: invoice, external_transaction_id: tx, received_amount_cents: input.received_amount_cents,
    currency, manual_state: manualState, received_at: receivedAt?.toISOString() ?? null, receipt_version: version,
    ...(recovering ? { historical_review_version: proof.receipt_version, evidence: input.notes } : {}),
  });
  return { id: intent.id, manual_state: manualState, receipt_version: version };
}

export async function verifySecondaryPaypalManualPayment(
  db: DB, actor: Actor, intentId: string, rawInput: unknown, sessionHash: string,
) {
  const input = verifyPaypalReceiptSchema.parse(rawInput ?? {});
  const intent = await lockedSecondaryPaypal(db, intentId);
  await requireStaffPermission(db, actor, "finance.manual_receipt_verify");
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  const proof = receiptEvidence(intent);
  guard(intent.recorded_by && intent.external_transaction_id,
    "PAYMENT_NOT_SERVER_CONFIRMED", "Record a receipt before verification.", 409);
  guard(intent.manual_state !== "historical_review", "RECEIPT_CHANGED",
    "A corrected historical receipt is required before verification.", 409);
  guard(intent.recorded_by !== actor.id && proof.issued_by !== actor.id &&
    intent.provider_data.historical_recorded_by !== actor.id, "SELF_REVIEW_FORBIDDEN",
    "The verifier must not be the invoice issuer or receipt recorder.", 403);
  guard(input.expected_receipt_version === proof.receipt_version ||
    (!input.expected_receipt_version && !intent.provider_data.receipt_superseded &&
      !proof.issued_by && input.decision !== "reject_receipt"),
    "RECEIPT_CHANGED", "Refresh and review the current PayPal receipt.", 409);
  guard(input.received_amount_cents === undefined || input.received_amount_cents === proof.received_amount_cents,
    "PAYMENT_AMOUNT_MISMATCH", "The verifier cannot override the receipt amount.", 409);

  if (intent.confirmed_by_server) {
    guard(input.decision === "confirm_paid" && actor.id === intent.verified_by &&
      intent.provider_data.verification_notes === input.notes,
      "RECEIPT_CHANGED", "A verified receipt cannot be replaced.", 409);
    return settleSecondaryBillingIntent(db, { paymentIntentId: intent.id, providerRef: intent.external_transaction_id,
      confirmedByServerWebhookOrFinance: true, verifiedBy: actor.id });
  }
  guard(["requires_payment", "canceled", "failed"].includes(intent.state),
    "STATEMENT_NOT_PAYABLE", "This payment is not awaiting review.", 409);

  if (input.decision === "reject_receipt") {
    // A closed legacy invoice has no independently recorded issuance. Preserve
    // its claim and rotate the token: never convert the old number into issue proof.
    const issued = Boolean(proof.issued_by && proof.issued_at && intent.external_invoice_no);
    const historical = !issued && (!intent.statement_open || intent.state === "canceled" || intent.state === "failed");
    const reviewVersion = historical ? uuid() : null;
    await audit(db, actor, "reject_secondary_paypal_receipt", "billing_payment_intent", intent.id, {
      reason: input.notes, proof, manual_state: intent.manual_state, flagged_by: intent.verified_by,
      previous_review: intent.provider_data.verification_notes, historical_review_version: reviewVersion,
    });
    if (historical) {
      await db.query(`UPDATE billing_payment_intents SET manual_state='historical_review',
        state=CASE WHEN state='failed' THEN 'canceled' ELSE state END, verified_by=NULL,
        provider_data=provider_data||$2::jsonb, updated_at=now() WHERE id=$1`, [intent.id, {
          receipt_superseded: true, receipt_version: reviewVersion, verification_notes: input.notes,
          historical_recorded_by: intent.provider_data.historical_recorded_by ?? intent.recorded_by,
          historical_rejected_by: actor.id,
        }]);
      return { status: "historical_review", intent_id: intent.id, receipt_version: reviewVersion };
    }
    await db.query(`UPDATE billing_payment_intents SET
        state=CASE WHEN state='failed' THEN 'canceled' ELSE state END,
        manual_state=CASE WHEN $2 THEN 'invoice_sent' ELSE 'invoice_requested' END,
        external_invoice_no=CASE WHEN $2 THEN external_invoice_no END,
        external_transaction_id=NULL, received_amount_cents=NULL, recorded_by=NULL, verified_by=NULL,
        provider_data=(provider_data-ARRAY['receipt_notes','paypal_received_at','paypal_received_currency',
          'receipt_version','verification_notes','verified_amount_cents'])||'{"receipt_superseded":true}'::jsonb,
        updated_at=now() WHERE id=$1`, [intent.id, issued]);
    return { status: "receipt_rejected", intent_id: intent.id };
  }

  if (input.decision === "flag_discrepancy" || proof.received_amount_cents !== intent.amount_cents ||
      proof.currency !== intent.currency || intent.manual_state === "discrepancy_flagged") {
    if (!intent.verified_by) {
      await db.query(`UPDATE billing_payment_intents SET manual_state='discrepancy_flagged', verified_by=$2,
        provider_data=provider_data||$3::jsonb, updated_at=now() WHERE id=$1`,
        [intent.id, actor.id, { verification_notes: input.notes, verified_amount_cents: proof.received_amount_cents }]);
      await audit(db, actor, "flag_secondary_paypal_discrepancy", "billing_payment_intent", intent.id, {
        expected_cents: intent.amount_cents, expected_currency: intent.currency, proof, reason: input.notes,
      });
    }
    return { status: "discrepancy_flagged", intent_id: intent.id };
  }

  const receivedMs = proof.received_at ? Date.parse(proof.received_at) : NaN;
  guard(receivedMs > 0 && receivedMs <= Date.now() &&
    (!proof.issued_at || receivedMs >= Date.parse(proof.issued_at)),
    "INVALID_RECEIVED_AT", "Review the original dated receipt before confirming payment.", 409);
  await reservePaypalReference(db, "secondary", intent.id, intent.external_transaction_id);
  await requireStaffMfa(db, actor, sessionHash, 15, "statement");
  const settlement = await settleSecondaryBillingIntent(db, {
    paymentIntentId: intent.id, providerRef: intent.external_transaction_id,
    confirmedByServerWebhookOrFinance: true, confirmedAtSec: receivedMs / 1000, verifiedBy: actor.id,
    details: { verified_by: actor.id, verification_notes: input.notes, verified_received_at: proof.received_at },
  });
  await db.query("UPDATE billing_payment_intents SET manual_state='verified' WHERE id=$1", [intent.id]);
  await audit(db, actor, "verify_secondary_paypal_receipt", "billing_payment_intent", intent.id, {
    receipt_version: proof.receipt_version, decision: input.decision, reason: input.notes,
    statement_state: intent.statement_state, reconciled_only: settlement.reconciled_only === true,
  });
  return settlement;
}

// ---------- 3. Original-Merchant Refunds, Disputes & Physical Custody Risk Flag ----------

// Refund risk follows the refunded cents, not all payments on the same bill.
// A shipment_item is created at pack time on the legacy route, so the actual
// handover (shipped_at + operator) is essential. A returned item can travel again.
type RefundHandoverFact = {
  refund_id: string | null;
  obligation_id: string;
  obligation_no: string;
  allocated_cents: number;
  item_id: string | null;
  shipment_id: string | null;
  handed_at: string | null;
  recorded_after_request: boolean;
  evidence: "handed" | "pending" | "legacy" | "unknown";
};

type ReviewableRefund = {
  id: string;
  revision: number;
  physical_custody_already_handed_over: boolean;
  requires_manual_risk_review: boolean;
};

async function refundHandoverFacts(db: DB, scope:
  | { paymentIntentId: string; obligationIds: string[] }
  | { refundIds: string[] }
  | { orgId: string; shipmentId: string },
) {
  if (("refundIds" in scope && !scope.refundIds.length) ||
      ("obligationIds" in scope && !scope.obligationIds.length)) return [];
  const targets = "paymentIntentId" in scope
    ? `SELECT NULL::uuid AS refund_id, NULL::timestamptz AS requested_at, a.org_id, a.obligation_id, a.allocated_cents
       FROM billing_payment_allocations a
       WHERE a.payment_intent_id=$1 AND a.obligation_id=ANY($2::uuid[])`
    : `SELECT r.id AS refund_id, r.created_at AS requested_at, a.org_id, a.obligation_id, ra.allocated_cents
       FROM billing_refunds r
       JOIN billing_refund_allocations ra ON ra.refund_id=r.id AND ra.org_id=r.org_id
       JOIN billing_payment_allocations a ON a.org_id=r.org_id AND a.payment_intent_id=r.payment_intent_id
         AND a.obligation_id=ra.obligation_id AND a.statement_id=r.statement_id
       WHERE r.state='requested' AND ${"shipmentId" in scope ? "r.org_id=$1" : "r.id=ANY($1::uuid[])"}`;
  const args = "paymentIntentId" in scope ? [scope.paymentIntentId, scope.obligationIds]
    : "shipmentId" in scope ? [scope.orgId, scope.shipmentId] : [scope.refundIds];
  const statesArg = args.push([...HANDED_OVER_CUSTODY_STATES]);

  // An explicit batch survives charges posted after dispatch. An item-only
  // charge belongs to the physical cycle between two verified item returns.
  // The operator may post it either before or after this cycle's shipment.
  return (await db.query<RefundHandoverFact>(
    `WITH target AS (${targets})
     SELECT t.refund_id,t.obligation_id,t.allocated_cents,o.obligation_no,i.item_id,h.shipment_id,h.handed_at,
       coalesce(h.recorded_at>t.requested_at,false) AS recorded_after_request,
       CASE WHEN h.shipment_id IS NOT NULL THEN 'handed'
         WHEN i.custody_state=ANY($${statesArg}::text[]) AND NOT EXISTS (
           SELECT 1 FROM shipment_items si JOIN shipments s ON s.id=si.shipment_id
           WHERE si.item_id=i.item_id AND s.shipped_at IS NOT NULL) THEN 'legacy'
         WHEN NOT i.released AND i.custody_state IN ('stored','received') THEN 'pending'
         ELSE 'unknown' END AS evidence
     FROM target t JOIN receivable_obligations o ON o.id=t.obligation_id AND o.org_id=t.org_id
     LEFT JOIN LATERAL (
       SELECT w.id AS item_id,w.custody_state,false AS released
       FROM warehouse_items w
       WHERE o.dispatch_batch_id IS NULL AND w.id=o.warehouse_item_id AND w.org_id=o.org_id
       UNION ALL
       SELECT bi.item_id,w.custody_state,bi.released_at IS NOT NULL
       FROM dispatch_batch_items bi
       JOIN warehouse_items w ON w.id=bi.item_id AND w.org_id=bi.org_id
       JOIN disposition_requests d ON d.id=bi.disposition_id AND d.item_id=bi.item_id AND d.org_id=bi.org_id
       WHERE bi.batch_id=o.dispatch_batch_id AND bi.org_id=o.org_id AND d.state<>'cancelled'
         AND (o.warehouse_item_id IS NULL OR o.warehouse_item_id=bi.item_id)
     ) i ON true
     LEFT JOIN LATERAL (
       SELECT s.id AS shipment_id,
         to_char(s.shipped_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS handed_at,
         coalesce((SELECT max(e.at) FROM audit_events e WHERE e.entity_type='shipments'
           AND e.entity_id=s.id AND e.action='handover'),s.shipped_at) AS recorded_at
       FROM shipment_items si
       JOIN shipments s ON s.batch_id=si.batch_id AND s.id=si.shipment_id
       JOIN dispatch_batches b ON b.id=si.batch_id AND b.org_id=o.org_id
       WHERE si.item_id=i.item_id AND s.state<>'packed' AND s.shipped_at IS NOT NULL AND s.handed_by IS NOT NULL
         AND (o.dispatch_batch_id=si.batch_id OR (o.dispatch_batch_id IS NULL AND NOT EXISTS (
           SELECT 1 FROM shipment_return_items rr
           JOIN shipment_items prior ON prior.shipment_id=rr.shipment_id AND prior.item_id=rr.item_id
           JOIN dispatch_batches rb ON rb.id=prior.batch_id AND rb.org_id=o.org_id
           WHERE rr.item_id=si.item_id AND (
             (rr.shipment_id=s.id AND rr.received_at<=o.created_at) OR
             (rr.shipment_id<>s.id AND rr.received_at>o.created_at AND rr.received_at<=s.shipped_at)))))
     ) h ON true
     ${"shipmentId" in scope ? "WHERE h.shipment_id=$2" : ""}
     ORDER BY t.refund_id,t.obligation_id,i.item_id,h.shipment_id`, args,
  )).rows;
}

function hasHandoverRisk(facts: RefundHandoverFact[]) {
  return facts.some(f => f.evidence === "handed" || f.evidence === "legacy");
}

// Both dispatch writers already hold org:<id>. One real parcel can touch
// multiple lines of one request: invalidate its revision just once.
export async function noteSecondaryRefundHandover(db: DB, actor: Actor, orgId: string, shipmentId: string) {
  const facts = await refundHandoverFacts(db, { orgId, shipmentId });
  for (const id of new Set(facts.map(f => f.refund_id))) {
    if (!id) continue;
    const changed = (await db.query<{ revision: number }>(
      `UPDATE billing_refunds r SET physical_custody_already_handed_over=true,requires_manual_risk_review=true,
         revision=revision+1,updated_at=now()
       WHERE r.id=$1 AND r.org_id=$2 AND r.state='requested' AND NOT EXISTS (
         SELECT 1 FROM audit_events e WHERE e.entity_id=r.id AND e.entity_type='billing_refund'
           AND e.action='secondary_refund_handover' AND e.after->>'shipment_id'=$3)
       RETURNING revision`, [id, orgId, shipmentId],
    )).rows[0];
    if (changed) await audit(db, actor, "secondary_refund_handover", "billing_refund", id, {
      shipment_id: shipmentId, revision: changed.revision,
      obligation_ids: [...new Set(facts.filter(f => f.refund_id === id).map(f => f.obligation_id))],
    });
  }
}

function handoverReview(r: ReviewableRefund, facts: RefundHandoverFact[], actor: Actor) {
  const flagged = r.requires_manual_risk_review || r.physical_custody_already_handed_over || hasHandoverRisk(facts);
  // Older pending rows may have missed the handover event entirely. Never
  // mutate a GET, or update then throw inside a transaction that will roll back.
  const changed = flagged && (!r.requires_manual_risk_review || !r.physical_custody_already_handed_over ||
    r.revision > 1 || facts.some(f => f.recorded_after_request));
  const handed = facts.filter(f => f.evidence === "handed");
  const pending = facts.filter(f => f.evidence === "pending");
  const unknown = facts.some(f => f.evidence === "unknown" || f.evidence === "legacy") || (flagged && !handed.length);
  // Charges can overlap the same parcel and several items can share it. Never
  // present the number of allocation joins as a number of dispatched parcels.
  const summary = {
    charges: [...new Map(facts.map(f => [f.obligation_id, {
      obligation_no: f.obligation_no, amount_cents: f.allocated_cents,
    }])).values()],
    coverage: unknown ? "unknown" : !facts.length ? "unallocated" : !handed.length ? "pending" :
      pending.length ? "partial" : "handed",
    shipment_count: unknown && !handed.length ? null : new Set(handed.map(f => f.shipment_id)).size,
    handed_item_count: unknown && !handed.length ? null : new Set(handed.map(f => f.item_id)).size,
    pending_item_count: unknown ? null : new Set(pending.map(f => f.item_id)).size,
    latest_handover_at: handed.map(f => f.handed_at).sort().at(-1) ?? null,
  };
  const token = flagged ? hash(canonicalJson({ refund: r.id, revision: r.revision, reviewer: actor.id, facts, summary })) : null;
  return { flagged, changed, token, summary };
}

export async function requestSecondaryBillingRefund(
  db: DB,
  actor: Actor,
  paymentIntentId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "finance.refund_request");
  const input = requestBillingRefundSchema.parse(rawInput ?? {});
  return reserveSecondaryRefund(db, actor, paymentIntentId, input);
}

// Provider-originated refunds are already external facts. They reserve the same
// cents, but never masquerade as a staff decision or enqueue a second refund.
async function reserveSecondaryRefund(
  db: DB,
  actor: Actor | null,
  paymentIntentId: string,
  input: z.infer<typeof requestBillingRefundSchema>,
  providerRef?: string,
) {
  guard(Boolean(actor) !== Boolean(providerRef), "REFUND_NOT_ALLOWED", "A single refund source is required.", 409);

  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM billing_payment_intents WHERE id = $1`, [paymentIntentId]);
  await lock(db, `org:${pre.org_id}`);

  const intent = (
    await db.query<{
      id: string;
      statement_id: string;
      org_id: string;
      merchant_instance_id: string;
      legal_entity_id: string;
      provider: "stripe" | "paypal_manual" | "paypal_auto";
      currency: "USD" | "CNY";
      amount_cents: number;
      state: string;
    }>(`SELECT * FROM billing_payment_intents WHERE id = $1 FOR UPDATE`, [paymentIntentId])
  ).rows[0];
  guard(intent, "NOT_FOUND", `Billing payment intent '${paymentIntentId}' not found.`, 404);
  guard(
    ["succeeded", "partially_refunded"].includes(intent.state),
    "REFUND_NOT_ALLOWED",
    `Payment intent in state '${intent.state}' cannot be refunded.`,
    409,
  );

  if(actor && intent.provider==="stripe")await assertAdjustmentClear(db,intent.id,true);
  const refTotals = (
    await db.query<{ succeeded_cents: number; pending_cents: number }>(
      `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE state = 'succeeded'), 0)::int AS succeeded_cents,
              COALESCE(SUM(amount_cents) FILTER (WHERE state IN ('requested', 'approved')), 0)::int AS pending_cents
       FROM billing_refunds WHERE payment_intent_id = $1`,
      [intent.id],
    )
  ).rows[0]!;

  const allocs = (
    await db.query<{
      obligation_id: string;
      allocated_cents: number;
      already_refunded_cents: number;
    }>(
      `SELECT bpa.obligation_id, bpa.allocated_cents,
              COALESCE((
                SELECT SUM(bra.allocated_cents)::int
                FROM billing_refund_allocations bra
                JOIN billing_refunds br ON br.id = bra.refund_id
                WHERE bra.obligation_id = bpa.obligation_id AND br.state IN ('requested','approved','succeeded')
              ), 0) AS already_refunded_cents
       FROM billing_payment_allocations bpa
       WHERE bpa.payment_intent_id = $1
       ORDER BY bpa.created_at ASC, bpa.obligation_id ASC`,
      [intent.id],
    )
  ).rows;

  // Resolve exact per-obligation refund allocations (never allocate more than paid - prior refunded/pending)
  const resolvedAllocations: Array<{ obligation_id: string; amount_cents: number }> = [];
  if (!allocs.length) {
    // A late or competing receipt is a real cash liability, NOT payment of an
    // obligation. Refunding it cannot create an allocation or touch the winner.
    const unapplied = await db.query(
      `SELECT 1 FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id
       WHERE p.id=$1 AND p.confirmed_by_server AND s.applied_payment_intent_id IS DISTINCT FROM p.id
       AND NOT EXISTS (SELECT 1 FROM receivable_obligations o WHERE o.applied_payment_intent_id=p.id)`,
      [intent.id]);
    guard(unapplied.rowCount && !input.allocations?.length, "ALLOCATION_MISMATCH",
      "An unapplied receipt cannot be refunded against an obligation.", 409);
  } else if (input.allocations && input.allocations.length > 0) {
    guard(new Set(input.allocations.map((a) => a.obligation_id)).size === input.allocations.length,
      "ALLOCATION_MISMATCH", "Each obligation may appear only once in this refund.", 422);
    const sum = input.allocations.reduce((acc, a) => acc + a.amount_cents, 0);
    guard(sum === input.amount_cents, "ALLOCATION_MISMATCH", "Refund allocations must equal total refund amount.", 422);
    for (const reqAlloc of input.allocations) {
      const target = allocs.find((a) => a.obligation_id === reqAlloc.obligation_id);
      guard(target, "INVALID_REQUEST", `Obligation '${reqAlloc.obligation_id}' is not part of this payment.`, 422);
      const rem = target!.allocated_cents - target!.already_refunded_cents;
      guard(reqAlloc.amount_cents <= rem, "REFUND_EXCEEDS_PAID", "Obligation refund allocation exceeds paid balance.", 409);
      resolvedAllocations.push(reqAlloc);
    }
  } else {
    let left = input.amount_cents;
    for (const row of allocs) {
      if (left <= 0) break;
      const avail = Math.max(0, row.allocated_cents - row.already_refunded_cents);
      if (avail <= 0) continue;
      const take = Math.min(avail, left);
      resolvedAllocations.push({ obligation_id: row.obligation_id, amount_cents: take });
      left -= take;
    }
    guard(left === 0, "REFUND_EXCEEDS_PAID", "Insufficient refundable obligation allocations.", 409);
  }

  const physicalCustodyAlreadyHandedOver = hasHandoverRisk(await refundHandoverFacts(db, {
    paymentIntentId: intent.id, obligationIds: resolvedAllocations.map(a => a.obligation_id),
  }));
  const checkRes = assertOriginalMerchantRefund({
    payment: {
      id: intent.id,
      merchantInstanceId: intent.merchant_instance_id,
      paidCents: intent.amount_cents,
      refundedCents: refTotals.succeeded_cents,
      pendingRefundCents: refTotals.pending_cents,
    },
    targetMerchantInstanceId: input.target_merchant_instance_id ?? intent.merchant_instance_id,
    requestedRefundCents: input.amount_cents,
    physicalCustodyAlreadyHandedOver,
  });

  const refundId = uuid();
  const refundRow = await one(
    db,
    `INSERT INTO billing_refunds (
       id, payment_intent_id, statement_id, org_id, merchant_instance_id, legal_entity_id,
       provider, currency, amount_cents, state, source, reason, requested_by,
       physical_custody_already_handed_over, requires_manual_risk_review, provider_ref
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
       CASE WHEN $14::text IS NULL THEN 'requested' ELSE 'approved' END,
       CASE WHEN $14::text IS NULL THEN 'platform' ELSE 'provider_dashboard' END,$10,$11,$12,$13,$14)
     RETURNING *`,
    [
      refundId,
      intent.id,
      intent.statement_id,
      intent.org_id,
      intent.merchant_instance_id,
      intent.legal_entity_id,
      intent.provider,
      intent.currency,
      input.amount_cents,
      input.reason,
      actor?.id ?? null,
      physicalCustodyAlreadyHandedOver,
      checkRes.requiresManualRiskReview,
      providerRef ?? null,
    ],
  );

  for (const ra of resolvedAllocations) {
    await db.query(
      `INSERT INTO billing_refund_allocations (refund_id, obligation_id, org_id, allocated_cents)
       VALUES ($1,$2,$3,$4)`,
      [refundId, ra.obligation_id, intent.org_id, ra.amount_cents],
    );
  }

  await audit(db, actor, providerRef ? "record_external_secondary_refund" : "request_secondary_billing_refund", "billing_refund", refundId, {
    payment_intent_id: intent.id,
    merchant_instance_id: intent.merchant_instance_id,
    amount_cents: input.amount_cents,
    requires_manual_risk_review: checkRes.requiresManualRiskReview,
  });

  return { refund: refundRow, allocations: resolvedAllocations };
}

// There is no automatic replay. Only a proven pre-submission credential outage
// may be recovered. A timeout, reclaimed lease or an existing provider reference
// must instead go through external reconciliation, even if a queue was reset.
const canResumeOriginalRefund = `(
  r.state='approved' AND r.source='platform' AND r.provider='stripe'
  AND r.manual_followup_required AND r.manual_followup_reason='ORIGINAL_MERCHANT_SECRET_MISSING'
  AND r.provider_ref IS NULL AND r.approved_by IS NOT NULL AND r.requested_by<>r.approved_by
  AND p.confirmed_by_server AND p.state IN ('succeeded','partially_refunded')
  AND p.provider='stripe' AND p.provider_payment_intent_id LIKE 'pi\\_%' AND p.statement_id=r.statement_id
  AND p.merchant_instance_id=r.merchant_instance_id AND p.legal_entity_id=r.legal_entity_id
  AND p.org_id=r.org_id AND p.currency=r.currency
  AND NOT EXISTS (SELECT 1 FROM billing_refunds br WHERE br.payment_intent_id=p.id AND br.id<>r.id
    AND br.state='approved')
  AND NOT EXISTS (SELECT 1 FROM billing_statements bs WHERE bs.id=p.statement_id AND bs.state='disputed')
  AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.org_id=r.org_id AND t.category='payment_refund'
    AND t.details->>'payment_intent_id'=p.id::text AND t.details->>'reason' LIKE 'refund_%'
    AND t.state NOT IN ('closed','resolved'))
  AND EXISTS (SELECT 1 FROM audit_events a WHERE a.action='billing_refund_manual_followup'
    AND a.entity_type='billing_refund' AND a.entity_id=r.id AND a.after->>'submission'='not_attempted'
    AND a.after->>'revision'=r.revision::text AND a.after->>'merchant_instance_id'=r.merchant_instance_id::text)
  AND (SELECT bool_and(o.processed_at IS NOT NULL AND o.cancelled_at IS NULL AND o.outcome_state='normal'
    AND o.attempts=0 AND coalesce(o.payload->>'merchant_instance_id','')=r.merchant_instance_id::text
    AND NOT EXISTS (SELECT 1 FROM worker_execution_audit_logs l WHERE l.outbox_event_id=o.id
      AND l.event_type NOT IN ('leased','completed')))
    FROM outbox_events o WHERE o.type='billing.refund_execute' AND o.payload->>'billing_refund_id'=r.id::text)
)`;

async function verifyRefundRecoveryBalance(db: DB, refundId: string, stripe: Stripe, mode: "test" | "live") {
  const row = await one(db, `SELECT p.*, r.amount_cents AS requested,
    (SELECT coalesce(sum(f.amount_cents),0)::int FROM billing_refunds f
      WHERE f.payment_intent_id=p.id AND f.state='succeeded') AS already_refunded,
    EXISTS (SELECT 1 FROM billing_refunds f WHERE f.payment_intent_id=p.id AND f.id<>r.id AND f.state='approved')
      AS other_in_flight
    FROM billing_refunds r JOIN billing_payment_intents p ON p.id=r.payment_intent_id WHERE r.id=$1`, [refundId]);
  const pi = await stripe.paymentIntents.retrieve(row.provider_payment_intent_id, { expand: ["latest_charge"] });
  const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  guard(!row.other_in_flight && pi.id === row.provider_payment_intent_id && pi.status === "succeeded" &&
    pi.livemode === (mode === "live") && pi.amount_received === row.amount_cents &&
    pi.currency?.toUpperCase() === row.currency && pi.metadata?.billing_intent_id === (row.discrepant_checkout_id ?? row.id) &&
    pi.metadata.merchant_instance_id === row.merchant_instance_id && pi.metadata.org_id === row.org_id &&
    pi.metadata.legal_entity_id === row.legal_entity_id && pi.metadata.billing_statement_id === row.statement_id &&
    charge?.paid && !charge.disputed && charge.livemode === pi.livemode &&
    (row.discrepant_checkout_id ? charge.id===row.provider_data.charge_id && charge.captured &&
      charge.status==="succeeded" && charge.amount_captured===row.amount_cents && charge.disputed===false :
      charge.amount === row.amount_cents) && charge.currency.toUpperCase() === row.currency &&
    (typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id) === pi.id &&
    charge.amount_refunded === row.already_refunded && row.already_refunded + row.requested <= row.amount_cents,
    "REFUND_NOT_ALLOWED", "Verify the original payment, disputes and provider refund balance before retrying.", 409);
}

export async function executeSecondaryBillingRefund(db: DB, refundId: string) {
  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM billing_refunds WHERE id = $1`, [refundId]);
  await lock(db, `org:${pre.org_id}`);

  const r = await one<{
    id: string;
    payment_intent_id: string;
    statement_id: string;
    org_id: string;
    merchant_instance_id: string;
    provider: string;
    currency: string;
    amount_cents: number;
    state: string;
    provider_ref: string | null;
    manual_followup_required: boolean;
    intent_provider_pi: string | null;
    discrepant_checkout_id: string | null;
    intent_provider_ref: string | null;
    intent_provider_data: Record<string, unknown>;
    legal_entity_id: string;
    intent_environment: string;
    revision: number;
    resumed: boolean;
  }>(
    db,
    `SELECT r.*, bpi.environment AS intent_environment,
            EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='billing_refund' AND a.entity_id=r.id
              AND a.action='resume_secondary_billing_refund' AND a.after->>'revision'=r.revision::text) AS resumed,
            bpi.provider_payment_intent_id AS intent_provider_pi, bpi.discrepant_checkout_id,
            bpi.provider_ref AS intent_provider_ref, bpi.provider_data AS intent_provider_data
     FROM billing_refunds r
     JOIN billing_payment_intents bpi ON bpi.id = r.payment_intent_id
     WHERE r.id = $1 FOR UPDATE OF r`,
    [refundId],
  );
  if (r.state !== "approved" || r.provider_ref || r.manual_followup_required) {
    return r;
  }

  if(r.provider==="stripe")await assertAdjustmentClear(db,r.payment_intent_id,true);
  let providerRef: string | null = null;
  let nextRefundState: "succeeded" | "failed" | "approved" = "succeeded";
  let providerEventTime: number | undefined;
  if (r.provider !== "stripe") {
    await db.query(
      `UPDATE billing_refunds SET manual_followup_required = true,
         manual_followup_reason = 'Manual PayPal refund execution recorded by finance team', updated_at = now()
       WHERE id = $1`,
      [r.id],
    );
    return r;
  }

  if (isDemo() && Boolean(r.intent_provider_data?.demo)) {
    providerRef = `demo_bill_refund_${r.id}`;
  } else {
    const creds = await resolveMerchantStripeCredentials(db, {
      merchantInstanceId: r.merchant_instance_id,
      forNewCheckout: false,
    });
    if (!creds.available || !creds.key) {
      const reasonText = creds.reason ?? "ORIGINAL_MERCHANT_UNAVAILABLE";
      await db.query(
        `UPDATE billing_refunds
         SET manual_followup_required = true, manual_followup_reason = $2, revision = revision + 1, updated_at = now()
         WHERE id = $1`,
        [r.id, reasonText],
      );
      await db.query(
        `INSERT INTO tickets (id, public_no, org_id, category, subject, details)
         VALUES ($1, $2, $3, 'payment_refund', 'Manual refund follow-up: original merchant unavailable', $4::jsonb)`,
        [
          uuid(),
          code("PAY-"),
          r.org_id,
          canonicalJson({
            billing_refund_id: r.id,
            payment_intent_id: r.payment_intent_id,
            merchant_instance_id: r.merchant_instance_id,
            reason: reasonText,
          }),
        ],
      );
      await audit(db, null, "billing_refund_manual_followup", "billing_refund", r.id, {
        merchant_instance_id: r.merchant_instance_id,
        reason: reasonText, submission: "not_attempted", revision: r.revision + 1,
      });
      return one(db, `SELECT * FROM billing_refunds WHERE id = $1`, [r.id]);
    }
    guard(creds.merchantInstanceId === r.merchant_instance_id && creds.legalEntityId === r.legal_entity_id &&
      creds.mode && creds.mode === stripeCheckoutMode(r.intent_provider_ref) && creds.environment === r.intent_environment,
      "ORIGINAL_MERCHANT_UNAVAILABLE", "Original merchant or payment environment no longer matches.", 409);
    const pi = r.intent_provider_pi;
    guard(typeof pi === "string" && pi.startsWith("pi_"), "PAYMENT_REFERENCE_MISSING", "Missing original Stripe payment_intent.", 409);
    const stripe = createStripeClient(creds.key, { timeout: 10_000, maxNetworkRetries: 1 });
    if (r.discrepant_checkout_id) {
      guard(creds.externalAccountId && creds.externalAccountId===r.intent_provider_data.account_id &&
        (await stripe.accounts.retrieve(null)).id===creds.externalAccountId, "ORIGINAL_MERCHANT_UNAVAILABLE",
        "The original capture account is not verified.",409);
    }
    if (r.resumed || r.discrepant_checkout_id) await verifyRefundRecoveryBalance(db, r.id, stripe, creds.mode);
    const created = await stripe.refunds.create(
      {
        payment_intent: pi,
        amount: r.amount_cents,
        metadata: { billing_refund_id: r.id, merchant_instance_id: r.merchant_instance_id },
      },
      { idempotencyKey: r.id },
    );
    const mappedState = stripeBillingRefundState(created.status);
    guard(
      created.id &&
        mappedState &&
        created.amount === r.amount_cents &&
        created.currency?.toUpperCase() === r.currency.toUpperCase() &&
        (!created.payment_intent ||
          (typeof created.payment_intent === "string" ? created.payment_intent : created.payment_intent.id) === pi),
      "REFUND_MISMATCH",
      "Stripe refund response does not match the approved secondary billing refund.",
      409,
    );
    providerRef = created.id;
    nextRefundState = mappedState;
    if (mappedState === "succeeded" && Number.isSafeInteger(created.created) && created.created > 0) providerEventTime = created.created;
  }

  return applySecondaryRefundOutcome(db, r.id, r.payment_intent_id, r.statement_id, nextRefundState, providerRef, r.merchant_instance_id, r.amount_cents, providerEventTime);
}

async function applySecondaryRefundOutcome(
  db: DB,
  refundId: string,
  paymentIntentId: string,
  statementId: string,
  nextState: "succeeded" | "failed" | "approved",
  providerRef: string | null,
  merchantInstanceId: string,
  amountCents: number,
  providerEventTime?: number,
) {
  const updated = await one(
    db,
    `UPDATE billing_refunds
     SET state = $2, provider_ref = COALESCE($3, provider_ref), revision = revision + 1, updated_at = now(),
         succeeded_at = coalesce(succeeded_at, case when $2 = 'succeeded' then coalesce(to_timestamp($4), now()) end)
     WHERE id = $1 RETURNING *`,
    [refundId, nextState, providerRef, providerEventTime ?? null],
  );

  if (nextState !== "succeeded") {
    await audit(db, null, `secondary_billing_refund_${nextState}`, "billing_refund", refundId, {
      merchant_instance_id: merchantInstanceId,
      provider_ref: providerRef,
    });
    if (nextState === "failed" || nextState === "approved") {
      const failAllocs = (
        await db.query<{ obligation_id: string }>(
          `SELECT obligation_id FROM billing_refund_allocations WHERE refund_id = $1 ORDER BY obligation_id`,
          [refundId],
        )
      ).rows;
      if (failAllocs.length > 0) {
        const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
        await syncOutboundDispatchBatchReleaseFromObligations(
          db,
          failAllocs.map((fa) => fa.obligation_id),
        );
      }
    }
    return updated;
  }

  if (providerRef) {
    await resolveProviderConfirmation(db, updated.org_id,
      { billing_refund_id: refundId, reason: "ORIGINAL_MERCHANT_SECRET_MISSING" }, providerRef);
  }
  const refAllocs = (
    await db.query<{ obligation_id: string; allocated_cents: number }>(
      `SELECT obligation_id, allocated_cents FROM billing_refund_allocations WHERE refund_id = $1 ORDER BY obligation_id`,
      [refundId],
    )
  ).rows;
  for (const ra of refAllocs) {
    const changed = await db.query(
      `UPDATE receivable_obligations
       SET refunded_cents = refunded_cents + $2,
           state = CASE WHEN state='disputed' THEN state
             WHEN refunded_cents + $2 >= paid_cents THEN 'refunded' ELSE 'partially_refunded' END,
           updated_at = now()
       WHERE id = $1 AND applied_payment_intent_id = $3 AND refunded_cents + $2 <= paid_cents`,
      [ra.obligation_id, ra.allocated_cents, paymentIntentId],
    );
    guard(changed.rowCount, "ALLOCATION_MISMATCH", "Refund cannot be applied to another receipt.", 409);
  }

  const intentSums = await one<{ amount_cents: number; refunded_total: number }>(
    db,
    `SELECT bpi.amount_cents,
            COALESCE((SELECT SUM(br.amount_cents)::int FROM billing_refunds br WHERE br.payment_intent_id = bpi.id AND br.state = 'succeeded'), 0) AS refunded_total
     FROM billing_payment_intents bpi WHERE bpi.id = $1`,
    [paymentIntentId],
  );
  const nextTermState = intentSums.refunded_total >= intentSums.amount_cents ? "refunded" : "partially_refunded";
  await db.query(`UPDATE billing_payment_intents SET state = $2, updated_at = now() WHERE id = $1`, [
    paymentIntentId,
    nextTermState,
  ]);
  if(nextTermState==="refunded") {
    await db.query(`UPDATE billing_payment_intents p SET state='canceled',checkout_stop_reason='discrepancy_refunded',updated_at=now()
       FROM billing_payment_intents cash WHERE cash.id=$1 AND cash.discrepant_checkout_id=p.id
         AND p.state='processing' AND p.provider_data ? 'stripe_amount_review'`,[paymentIntentId]);
  }
  await db.query(`UPDATE billing_statements SET state = $2, updated_at = now()
    WHERE id = $1 AND applied_payment_intent_id = $3 AND state <> 'disputed'`,
    [statementId, nextTermState, paymentIntentId]);
  await audit(db, null, "execute_secondary_billing_refund", "billing_refund", refundId, {
    merchant_instance_id: merchantInstanceId,
    provider_ref: providerRef,
    amount_cents: amountCents,
  });
  const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
  await syncOutboundDispatchBatchReleaseFromObligations(
    db,
    refAllocs.map((ra) => ra.obligation_id),
  );
  return updated;
}

export async function approveOrRejectSecondaryBillingRefund(
  db: DB,
  actor: Actor,
  refundId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "finance.refund_approve");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = decideBillingRefundSchema.parse(rawInput ?? {});

  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM billing_refunds WHERE id = $1`, [refundId]);
  await lock(db, `org:${pre.org_id}`);

  const r = await one<{
    id: string;
    payment_intent_id: string;
    org_id: string;
    merchant_instance_id: string;
    amount_cents: number;
    state: string;
    requested_by: string | null;
    revision: number;
    physical_custody_already_handed_over: boolean;
    requires_manual_risk_review: boolean;
    can_retry_original: boolean;
    legal_entity_id: string;
    intent_environment: string;
    intent_session: string;
  }>(db, `SELECT r.*, p.environment AS intent_environment, p.provider_ref AS intent_session,
           ${canResumeOriginalRefund} AS can_retry_original
    FROM billing_refunds r JOIN billing_payment_intents p ON p.id=r.payment_intent_id
    WHERE r.id=$1 FOR UPDATE OF r`, [refundId]);

  if(input.decision!=="reject")await assertAdjustmentClear(db,r.payment_intent_id,true);
  const resume = input.decision === "retry_original";
  guard(resume ? r.can_retry_original : r.state === "requested", "REFUND_NOT_ALLOWED",
    `Refund in state '${r.state}' cannot be reviewed or resumed.`, 409);
  guard(r.revision === input.revision, "VERSION_CONFLICT", "Refund record changed; reload and retry.", 409);
  guard(
    r.requested_by !== actor.id,
    "SELF_REVIEW_FORBIDDEN",
    "Independent two-person SoD required: approver cannot equal requester.",
    403,
  );

  if (input.decision === "reject") {
    const rejected = await one(
      db,
      `UPDATE billing_refunds SET state = 'rejected', approved_by = $2, revision = revision + 1, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [r.id, actor.id],
    );
    await audit(db, actor, "reject_secondary_billing_refund", "billing_refund", r.id, { reason: input.reason });
    return rejected;
  }

  const review = resume ? null : handoverReview(r, await refundHandoverFacts(db, { refundIds: [r.id] }), actor);
  if (review && (review.changed || input.handover_review_token !== undefined)) {
    guard(review.token && input.handover_review_token === review.token, "VERSION_CONFLICT",
      "Handover evidence changed. Reload the refund and review the current dispatch risk before approval.", 409);
  }

  const intent = await one<{ amount_cents: number; state: string; discrepant_checkout_id: string | null }>(
    db,
    `SELECT amount_cents, state, discrepant_checkout_id FROM billing_payment_intents WHERE id = $1 FOR UPDATE`,
    [r.payment_intent_id],
  );
  const { committed: otherCommitted, in_flight } = await one<{committed:number;in_flight:boolean}>(
    db,`SELECT COALESCE(SUM(amount_cents), 0)::int AS committed,
         COUNT(*) FILTER (WHERE state='approved')>0 AS in_flight
       FROM billing_refunds WHERE payment_intent_id=$1 AND id<>$2 AND state IN ('approved','succeeded')`,
    [r.payment_intent_id,r.id]);
  // Keep the next request reviewable. Two approved attempts would each
  // block the other's mandatory original-merchant balance check.
  guard(!intent.discrepant_checkout_id || !in_flight,"SECONDARY_REFUND_IN_PROGRESS",
    "Wait for the prior refund on this receipt to finish, then review again.",409);
  guard(
    otherCommitted + r.amount_cents <= intent.amount_cents,
    "REFUND_EXCEEDS_PAID",
    "Refund exceeds remaining paid balance on original merchant.",
    409,
  );

  if (resume) {
    const creds = await resolveMerchantStripeCredentials(db, {
      merchantInstanceId: r.merchant_instance_id, forNewCheckout: false,
    });
    guard(!isDemo() && creds.available && creds.key && creds.mode && creds.merchantInstanceId === r.merchant_instance_id &&
      creds.legalEntityId === r.legal_entity_id && creds.mode === stripeCheckoutMode(r.intent_session) &&
      creds.environment === r.intent_environment,
      "ORIGINAL_MERCHANT_UNAVAILABLE", "Restore original merchant access before resuming the refund.", 409);
    await verifyRefundRecoveryBalance(db, r.id,
      createStripeClient(creds.key, { timeout: 10_000, maxNetworkRetries: 1 }), creds.mode);
  }
  const approved = resume ? await one(db,
    `UPDATE billing_refunds SET manual_followup_required=false,manual_followup_reason=null,
       revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`, [r.id]) : await one(
    db,
    `UPDATE billing_refunds SET state = 'approved', approved_by = $2, revision = revision + 1, updated_at = now(),
       physical_custody_already_handed_over=physical_custody_already_handed_over OR $3,
       requires_manual_risk_review=requires_manual_risk_review OR $3
     WHERE id = $1 RETURNING *`,
    [r.id, actor.id, review!.flagged],
  );
  await db.query(
    `INSERT INTO outbox_events (type, payload) VALUES ('billing.refund_execute', $1::jsonb)`,
    [canonicalJson({ billing_refund_id: r.id, merchant_instance_id: r.merchant_instance_id })],
  );
  await audit(db, actor, resume ? "resume_secondary_billing_refund" : "approve_secondary_billing_refund", "billing_refund", r.id, {
    merchant_instance_id: r.merchant_instance_id,
    reason: input.reason, revision: approved.revision,
    ...(review?.flagged ? { requires_manual_risk_review: true, reviewed_revision: r.revision,
      handover_summary: review.summary,
      handover_evidence_confirmed: input.handover_review_token === review.token } : {}),
  });
  const allocObs = (
    await db.query<{ obligation_id: string }>(
      `SELECT obligation_id FROM billing_refund_allocations WHERE refund_id = $1 ORDER BY obligation_id`,
      [r.id],
    )
  ).rows;
  if (allocObs.length > 0) {
    const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
    await syncOutboundDispatchBatchReleaseFromObligations(
      db,
      allocObs.map((a) => a.obligation_id),
    );
  }
  return approved;
}

// A conflict is a risk hold, not a provider dispute, allocation or refund.
// Restrict the hold to obligations actually settled by this exact receipt.
export async function holdSecondaryAdjustment(db:DB,receipt:string,key:string) {
  const ids=(await db.query<{id:string}>(`UPDATE receivable_obligations o SET state='disputed',updated_at=now()
    FROM billing_payment_allocations a WHERE a.payment_intent_id=$1 AND a.obligation_id=o.id
      AND o.applied_payment_intent_id=$1 RETURNING o.id`,[receipt])).rows.map(r=>r.id);
  if(!ids.length)return [];
  await db.query("UPDATE billing_statements SET state='disputed',updated_at=now() WHERE applied_payment_intent_id=$1",[receipt]);
  const {orderIds}=await resolveObligationCustodyAndOrders(db,ids);
  for(const orderId of orderIds)await db.query(`INSERT INTO order_blocks(id,order_id,reason,object_key,opened_at)
      VALUES($1,$2,'payment_dispute',$3,now()) ON CONFLICT(order_id,reason,object_key) WHERE resolved_at IS NULL DO NOTHING`,
    [uuid(),orderId,key]);
  await (await import("./golden-custody")).freezeGoldenBenchmarksForBillingDispute(db,ids,key);
  await (await import("./outbound-packing")).syncOutboundDispatchBatchReleaseFromObligations(db,ids);
  return orderIds;
}

export async function openOrUpdateSecondaryBillingDispute(
  db: DB,
  actor: Actor | null,
  paymentIntentId: string,
  rawInput: unknown,
  merchantFromWebhook?: string | null,
  providerEvent?: Stripe.Event,
) {
  if (actor) {
    await requireStaffPermission(db, actor, "finance.dispute");
  }
  const input = openDisputeSchema.parse(rawInput ?? {});
  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM billing_payment_intents WHERE id = $1`, [paymentIntentId]);
  await lock(db, `org:${pre.org_id}`);

  const intent = await one<{
    provider: string;
    id: string;
    statement_id: string;
    org_id: string;
    merchant_instance_id: string;
    currency: "USD" | "CNY";
    amount_cents: number;
  }>(db, `SELECT * FROM billing_payment_intents WHERE id = $1 FOR UPDATE`, [paymentIntentId]);

  if (merchantFromWebhook) {
    guard(
      intent.merchant_instance_id === merchantFromWebhook,
      "MERCHANT_INSTANCE_MISMATCH",
      "Dispute merchant instance does not match payment.",
      409,
    );
  }

  // Dispute IDs are provider-global in our ledger, not editable by a later
  // event for another payment. Serialize even the first insert across tenants.
  await lock(db, "secondary-dispute:" + input.provider_dispute_id);
  const previous = (await db.query(
    "SELECT * FROM billing_disputes WHERE provider_dispute_id=$1 FOR UPDATE", [input.provider_dispute_id])).rows[0];
  guard(!previous || (previous.payment_intent_id === intent.id && previous.org_id === intent.org_id &&
    previous.merchant_instance_id === intent.merchant_instance_id && previous.currency === intent.currency &&
    (!input.amount_cents || input.amount_cents === previous.amount_cents)),
    "PAYMENT_MISMATCH", "The dispute is already bound to another payment or amount.", 409);
  guard(!(await db.query("SELECT 1 FROM payment_disputes WHERE provider_id=$1",[input.provider_dispute_id])).rowCount,
    "PAYMENT_MISMATCH","Dispute is already bound to the primary ledger.",409);
  // A manual risk report is not a provider snapshot. A free-text status
  // must never replace a Stripe decision or supply a release credential.
  if(actor && intent.provider==="stripe") {
    guard(!previous && ["needs_response","under_review","lost"].includes(input.state),
      "DISPUTE_STILL_OPEN","Only evidence from the original merchant can change a Stripe dispute.",409);
    guard(!(await db.query(`SELECT 1 FROM payment_events WHERE provider='stripe'
      AND type LIKE 'charge.dispute.%' AND payload#>>'{data,object,id}'=$1 LIMIT 1`,
      [input.provider_dispute_id])).rowCount,"PAYMENT_MISMATCH","An original dispute already exists.",409);
  }
  if (providerEvent) {
    const dispute = providerEvent.data.object as Stripe.Dispute;
    const transition = await acceptStripeDisputeTransition(db, providerEvent, dispute,
      previous ? { state: previous.state } : undefined);
    if (previous && (!transition.accepted || (isProviderDisputeClosed(previous.state) &&
      isProviderDisputeClosed(dispute.status) && previous.state !== dispute.status))) {
      await audit(db, null, "secondary_dispute_superseded_event", "billing_dispute", previous.id,
        { event_id: providerEvent.id, state: previous.state });
      return previous;
    }
  }
  const linked = (
    await db.query<{ obligation_id: string; order_id: string | null; custody_state: string | null }>(
      `SELECT o.id AS obligation_id, o.order_id, w.custody_state
       FROM billing_payment_allocations bpa
       JOIN receivable_obligations o ON o.id = bpa.obligation_id
       LEFT JOIN warehouse_items w ON w.id = o.warehouse_item_id
       WHERE bpa.payment_intent_id = $1`,
      [intent.id],
    )
  ).rows;
  const custodyInfo = await resolveObligationCustodyAndOrders(
    db,
    linked.map((l) => l.obligation_id),
  );
  const handedOver = custodyInfo.anyHandedOver;

  const disp = await one(
    db,
    `INSERT INTO billing_disputes (
       provider_dispute_id, payment_intent_id, statement_id, org_id, merchant_instance_id,
       currency, amount_cents, state, evidence_due_at, physical_custody_already_handed_over, requires_manual_risk_review
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10,$10)
     ON CONFLICT (provider_dispute_id) DO UPDATE
       SET state = EXCLUDED.state,
           evidence_due_at = COALESCE(EXCLUDED.evidence_due_at, billing_disputes.evidence_due_at),
           physical_custody_already_handed_over = (billing_disputes.physical_custody_already_handed_over OR EXCLUDED.physical_custody_already_handed_over),
           requires_manual_risk_review = (billing_disputes.requires_manual_risk_review OR EXCLUDED.requires_manual_risk_review),
           updated_at = now()
     RETURNING *`,
    [
      input.provider_dispute_id,
      intent.id,
      intent.statement_id,
      intent.org_id,
      intent.merchant_instance_id,
      intent.currency,
      input.amount_cents ?? intent.amount_cents,
      input.state,
      input.evidence_due_at ?? null,
      handedOver,
    ],
  );

  if (!["won", "warning_closed", "prevented", "resolved_by_staff"].includes(input.state)) {
    await db.query(`UPDATE billing_statements SET state = 'disputed', updated_at = now()
      WHERE id = $1 AND applied_payment_intent_id = $2`, [intent.statement_id, intent.id]);
    await db.query(
      `UPDATE receivable_obligations SET state = 'disputed', updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      [linked.map((l) => l.obligation_id)],
    );
    if (linked.length > 0) {
      const { freezeGoldenBenchmarksForBillingDispute } = await import("./golden-custody");
      await freezeGoldenBenchmarksForBillingDispute(
        db,
        linked.map((l) => l.obligation_id),
        input.provider_dispute_id,
      );
      const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
      await syncOutboundDispatchBatchReleaseFromObligations(
        db,
        linked.map((l) => l.obligation_id),
      );
    }
    const uniqueOrders = custodyInfo.orderIds;
    for (const orderId of uniqueOrders) {
      await db.query(
        `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
         VALUES ($1, $2, 'payment_dispute', $3, now())
         ON CONFLICT (order_id, reason, object_key) WHERE resolved_at IS NULL DO NOTHING`,
        [uuid(), orderId, input.provider_dispute_id],
      );
      const ordState = (
        await db.query<{ state: string }>(`SELECT state FROM orders WHERE id = $1`, [orderId])
      ).rows[0]?.state;
      if (ordState === "closed") {
        await recordPostClosureEventInternal(db, {
          orderId,
          orgId: intent.org_id,
          eventKind: "payment_dispute",
          affectedDimensions: ["financial", "after_sales"],
          sourceEntityType: "billing_dispute",
          sourceEntityId: String(disp.id),
          reopenedScope: "financial_only",
          summary: `Post-closure payment dispute '${input.provider_dispute_id}' (${input.state}) opened for settlement.`,
          actorId: actor?.id ?? null,
        });
      }
    }
    await db.query(
      `INSERT INTO tickets (id, public_no, org_id, order_id, category, subject, details)
       SELECT $1, $2, $3, $4, 'payment_refund', 'Secondary billing payment dispute opened', $5::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM tickets WHERE org_id = $3 AND category = 'payment_refund' AND details->>'provider_dispute_id' = $6
       )`,
      [
        uuid(),
        code("DSP-"),
        intent.org_id,
        uniqueOrders[0] ?? null,
        canonicalJson({
          provider_dispute_id: input.provider_dispute_id,
          payment_intent_id: intent.id,
          statement_id: intent.statement_id,
          requires_manual_risk_review: handedOver,
        }),
        input.provider_dispute_id,
      ],
    );
  }
  await audit(db, actor, "open_secondary_billing_dispute", "billing_dispute", String(disp.id), {
    provider_dispute_id: input.provider_dispute_id,
    requires_manual_risk_review: handedOver,
  });
  return disp;
}

// An individual decision is complete even when a sibling dispute or a
// refund conflict still owns the financial hold on this same receipt.
export async function restoreSecondaryIfUnblocked(db:DB,paymentIntentId:string,statementId:string) {
  if(await receiptHasConflict(db,paymentIntentId,true))return;
  await db.query(
    `UPDATE billing_statements s
     SET state = CASE
           WHEN COALESCE((SELECT SUM(br.amount_cents) FROM billing_refunds br WHERE br.payment_intent_id = s.applied_payment_intent_id AND br.state = 'succeeded'), 0) >= s.total_cents
             THEN 'refunded'
           WHEN COALESCE((SELECT SUM(br.amount_cents) FROM billing_refunds br WHERE br.payment_intent_id = s.applied_payment_intent_id AND br.state = 'succeeded'), 0) > 0
             THEN 'partially_refunded'
           ELSE 'paid'
         END,
         updated_at = now()
     WHERE s.id = $1 AND s.state = 'disputed' AND s.applied_payment_intent_id = $2`,
    [statementId, paymentIntentId],
  );
  await db.query(
    `UPDATE receivable_obligations o
     SET state = CASE
           WHEN o.refunded_cents >= o.paid_cents AND o.paid_cents > 0 THEN 'refunded'
           WHEN o.refunded_cents > 0 THEN 'partially_refunded'
           ELSE 'paid'
         END,
         updated_at = now()
     FROM billing_payment_allocations bpa
     WHERE bpa.payment_intent_id = $1 AND bpa.obligation_id = o.id AND o.applied_payment_intent_id=$1 AND o.state = 'disputed'`,
    [paymentIntentId],
  );
  const disputeObIds = (
    await db.query<{ obligation_id: string }>(
      `SELECT a.obligation_id FROM billing_payment_allocations a JOIN receivable_obligations o ON o.id=a.obligation_id WHERE a.payment_intent_id=$1 AND o.applied_payment_intent_id=$1`,
      [paymentIntentId],
    )
  ).rows.map((r) => r.obligation_id);
  if (disputeObIds.length > 0) {
    const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
    await syncOutboundDispatchBatchReleaseFromObligations(db, disputeObIds);
  }
}

export async function resolveSecondaryBillingDispute(
  db: DB,
  actor: Actor,
  disputeId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  const input = resolveDisputeSchema.parse(rawInput ?? {});
  await lockDisputeDecision(db,actor,sessionHash,disputeId,true);

  const d = (
    await db.query<{
      id: string;
      provider_dispute_id: string;
      payment_intent_id: string;
      statement_id: string;
      org_id: string;
      state: string;
    }>(`SELECT * FROM billing_disputes WHERE id = $1 FOR UPDATE`, [disputeId])
  ).rows[0];
  guard(d, "NOT_FOUND", `Billing dispute '${disputeId}' not found.`, 404);
  guard(
    isProviderDisputeClosed(d.state) || d.state === "resolved_by_staff",
    "DISPUTE_STILL_OPEN",
    "Wait for the provider dispute webhook to close before resolving financial hold.",
    409,
  );
  if (input.decision === "release_freeze") {
    guard(
      d.state !== "lost",
      "DISPUTE_STILL_OPEN",
      "A lost chargeback cannot automatically release financial holds.",
      409,
    );
    await finalizeDisputeReview(db,actor,d.payment_intent_id,true,d.provider_dispute_id);
  }

  const updated = await one(
    db,
    `UPDATE billing_disputes
     SET state = $2, resolved_by = $3, resolution_notes = $4, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [d.id, input.decision === "release_freeze" ? "resolved_by_staff" : d.state, actor.id, input.reason],
  );
  if (input.decision === "release_freeze") {
    await db.query(
      `UPDATE order_blocks SET resolved_at = now() WHERE reason = 'payment_dispute' AND object_key = $1
        AND resolved_at IS NULL AND order_id IN (SELECT id FROM orders WHERE org_id=$2)`,
      [d.provider_dispute_id,d.org_id],
    );
    await db.query(`UPDATE tickets SET state='resolved',resolved_at=clock_timestamp(),next_action_at=NULL,revision=revision+1
        WHERE org_id=$1 AND category='payment_refund' AND details->>'provider_dispute_id'=$2
          AND details->>'payment_intent_id'=$3 AND state NOT IN ('resolved','closed') AND merged_into_ticket_id IS NULL`,
      [d.org_id,d.provider_dispute_id,d.payment_intent_id]);
    await restoreSecondaryIfUnblocked(db,d.payment_intent_id,d.statement_id);
  }
  await audit(db, actor, "resolve_secondary_billing_dispute", "billing_dispute", d.id, {
    decision: input.decision,
    reason: input.reason,
  });
  return updated;
}

// ---------- 4. Stripe Webhook Delegation Hook ----------

// A Checkout total is a quote, not proof of a capture. Resolve the exact
// merchant and recross the Session -> PI -> charge chain before taking locks.
// This value is internal only: never accepted from the HTTP request body.
export type SecondaryCaptureProof = {
  original: string; session: string; merchant: string; entity: string; org: string; statement: string;
  account: string; event: string; occurred: number; pi: string; charge: string;
  minor: number; currency: string; environment: string;
};

const stripeRef = (s: string | { id: string } | null | undefined) => typeof s === "string" ? s : s?.id;
const providerId = (v: unknown, prefix: string): v is string =>
  typeof v === "string" && v.startsWith(prefix) && v.length > prefix.length && /^[A-Za-z0-9_-]{1,160}$/.test(v);
function originalMetadata(row: SecondaryStripeReservation, m: Stripe.Metadata | null) {
  return m?.billing_intent_id===row.id && !m.payment_id && m.billing_statement_id===row.statement_id &&
    m.legal_entity_id===row.legal_entity_id && m.merchant_instance_id===row.merchant_instance_id && m.org_id===row.org_id;
}
function matchingPaidSession(row: SecondaryStripeReservation, session: Stripe.Checkout.Session) {
  return row.provider_ref===session.id && session.livemode===(row.environment==="live") &&
    stripeCheckoutMode(session.id)===(session.livemode?"live":"test") && session.payment_status==="paid" &&
    session.client_reference_id===row.statement_id && originalMetadata(row,session.metadata);
}

export async function verifySecondaryCapture(db: Pick<DB, "query">, e: Stripe.Event, merchant: string | null)
  : Promise<SecondaryCaptureProof | undefined> {
  if (!merchant || !["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(e.type)) return;
  const s=e.data.object as Stripe.Checkout.Session;
  const id=s.metadata?.billing_intent_id, piId=stripeRef(s.payment_intent);
  if (!id || s.metadata?.payment_id || s.payment_status!=="paid" || !providerId(piId,"pi_") ||
      !providerId(e.id,"evt_") || !Number.isSafeInteger(e.created) || e.created<=0 ||
      e.created>Math.floor(Date.now()/1000) || !z.uuid().safeParse(id).success) return;
  const row = (await db.query<SecondaryStripeReservation>(`SELECT p.* FROM billing_payment_intents p
    WHERE p.id=$1 AND p.provider='stripe' AND p.merchant_instance_id=$2 AND p.provider_ref=$3
      AND p.discrepant_checkout_id IS NULL AND NOT p.confirmed_by_server
      AND NOT (p.provider_data ? 'verified_nonbookable_cash')
      AND NOT EXISTS (SELECT 1 FROM billing_payment_intents x WHERE x.discrepant_checkout_id=p.id)`,
    [id,merchant,s.id])).rows[0];
  if (!row || (s.amount_total===row.amount_cents && s.currency?.toUpperCase()===row.currency) ||
      e.livemode!==(row.environment==="live") || !originalMetadata(row,s.metadata) ||
      (s.client_reference_id && s.client_reference_id!==row.statement_id) ||
      (s.livemode!=null && s.livemode!==e.livemode) || stripeCheckoutMode(s.id)!==(e.livemode?"live":"test")) return;
  const submitted=Math.floor(Date.parse(row.provider_data.checkout_submitted_at??"")/1000);
  if (!Number.isSafeInteger(submitted) || e.created<submitted) return;
  const creds=await resolveMerchantStripeCredentials(db,{merchantInstanceId:merchant,forNewCheckout:false});
  if (!creds.available || !creds.key || creds.source!=="merchant_vault" || creds.merchantInstanceId!==merchant ||
      creds.mode!==(e.livemode?"live":"test") || creds.legalEntityId!==row.legal_entity_id ||
      !creds.externalAccountId || (e.account && e.account!==creds.externalAccountId)) return;
  try {
    const stripe=createStripeClient(creds.key,{timeout:5000,maxNetworkRetries:0});
    const [account,session,pi]=await Promise.all([
      stripe.accounts.retrieve(null), stripe.checkout.sessions.retrieve(s.id),
      stripe.paymentIntents.retrieve(piId,{expand:["latest_charge"]}),
    ]);
    const ch=typeof pi.latest_charge==="object" ? pi.latest_charge : null;
    const minor=pi.amount_received, currency=pi.currency?.toUpperCase();
    if (account.id!==creds.externalAccountId || !matchingPaidSession(row,session) || session.status!=="complete" ||
        stripeRef(session.payment_intent)!==piId || pi.id!==piId || pi.livemode!==e.livemode || pi.status!=="succeeded" ||
        !originalMetadata(row,pi.metadata) || !Number.isSafeInteger(minor) || minor<=0 || !/^[A-Z]{3}$/.test(currency) ||
        !ch || !providerId(ch.id,"ch_") || ch.livemode!==pi.livemode || ch.status!=="succeeded" ||
        !ch.paid || !ch.captured || ch.amount_captured!==minor || ch.currency?.toUpperCase()!==currency ||
        stripeRef(ch.payment_intent)!==piId || !Number.isSafeInteger(ch.created) ||
        ch.created<submitted || ch.created>e.created) return;
    return {original:id,session:s.id,merchant,entity:row.legal_entity_id,org:row.org_id,statement:row.statement_id,
      account:account.id,event:e.id,occurred:e.created,pi:piId,charge:ch.id,minor,currency,environment:row.environment};
  } catch {
    // A transport failure is an unresolved case, not a zero receipt.
    return;
  }
}

async function holdSecondaryDiscrepancy(db:DB, e:Stripe.Event, row:SecondaryStripeReservation,
  merchant:string|null, source:"webhook"|"reconciliation", proof?:SecondaryCaptureProof) {
  const s=e.data.object as Stripe.Checkout.Session;
  const pi=stripeRef(s.payment_intent);
  const current=await reservedIntent(db,row.id,row.org_id);
  const identity=merchant===current.merchant_instance_id && current.provider_ref===s.id &&
    originalMetadata(current,s.metadata) && e.livemode===(current.environment==="live") &&
    (s.livemode==null || s.livemode===e.livemode) && (!s.client_reference_id || s.client_reference_id===current.statement_id);
  const reviewed=current.provider_data.stripe_amount_review;
  const legacy=!reviewed && await legacySecondaryReview(db,current.id);
  // An unrelated success, a different PI, or incomplete evidence cannot
  // replace the historical event or convert a read-only hold into a receipt.
  if (legacy && (!proof || !legacy.event_ids.includes(e.id) || legacy.pi_ids.some(id=>id!==pi))) {
    return {handled:true,result:{mismatch:"amount",intent_id:current.id,reconciled_only:true}};
  }
  const existing=(await db.query(`SELECT id,provider_payment_intent_id,amount_cents,currency FROM billing_payment_intents
    WHERE discrepant_checkout_id=$1`,[current.id])).rows[0];
  const mayHold=identity && !current.confirmed_by_server && !current.provider_payment_intent_id &&
    !current.discrepant_checkout_id && ["requires_payment","processing","canceled","failed"].includes(current.state);
  const bound=mayHold && proof && proof.original===current.id && proof.session===current.provider_ref &&
    proof.merchant===current.merchant_instance_id && proof.entity===current.legal_entity_id && proof.org===current.org_id &&
    proof.statement===current.statement_id && proof.environment===current.environment && proof.pi===pi &&
    proof.event===e.id && proof.occurred===e.created && (!reviewed?.pi || reviewed.pi===pi);
  if (mayHold && !reviewed) {
    await db.query(`UPDATE billing_payment_intents SET
      state=CASE WHEN state='requires_payment' THEN 'processing' ELSE state END,
      provider_data=(provider_data-'checkout_url')||jsonb_build_object('stripe_amount_review',$2::jsonb),updated_at=now()
      WHERE id=$1`,[current.id,{event:e.id,pi:providerId(pi,"pi_")?pi:null}]);
  }
  let receipt:string|undefined;
  if (bound && proof && !existing && !current.provider_data.verified_nonbookable_cash) {
    // Other monetary scales stay in provider minor units for manual review.
    if (["USD","CNY"].includes(proof.currency) && proof.minor<=2147483647 &&
        (proof.minor!==current.amount_cents || proof.currency!==current.currency)) {
      await lock(db,"stripe-receipt:"+proof.pi);
      const posted=await db.query<{id:string}>(`INSERT INTO billing_payment_intents (
          discrepant_checkout_id,statement_id,org_id,provider,environment,merchant_instance_id,legal_entity_id,
          currency,amount_cents,received_amount_cents,state,provider_ref,provider_payment_intent_id,
          confirmed_by_server,confirmed_at,idempotency_key,provider_data,reconciliation_reason)
        SELECT p.id,p.statement_id,p.org_id,p.provider,p.environment,p.merchant_instance_id,p.legal_entity_id,
          $2,$3,$3,'succeeded',p.provider_ref,$4,true,to_timestamp($5),'stripe-discrepancy:'||p.id,$6::jsonb,'stripe_amount_discrepancy'
        FROM billing_payment_intents p JOIN merchant_instances m ON m.id=p.merchant_instance_id
        WHERE p.id=$1 AND m.external_account_id=$7 AND m.environment=p.environment AND m.legal_entity_id=p.legal_entity_id
          AND NOT EXISTS (SELECT 1 FROM billing_payment_intents x WHERE x.provider='stripe'
            AND x.merchant_instance_id=p.merchant_instance_id AND x.environment=p.environment AND x.provider_payment_intent_id=$4)
          AND NOT EXISTS (SELECT 1 FROM payments v WHERE v.provider='stripe' AND v.merchant_instance_id=p.merchant_instance_id
            AND v.environment=p.environment AND v.provider_data->>'payment_intent'=$4)
        ON CONFLICT DO NOTHING RETURNING id`,[current.id,proof.currency,proof.minor,proof.pi,proof.occurred,
          {event_id:e.id,charge_id:proof.charge,account_id:proof.account,source},proof.account]);
      receipt=posted.rows[0]?.id;
      if (receipt) {
        await audit(db,null,"billing_reconciliation_required","billing_payment_intent",receipt,{
          reason:"stripe_amount_discrepancy",original_intent_id:current.id,statement_id:current.statement_id,
          event_id:e.id,source,received_cents:proof.minor,currency:proof.currency,received_at:proof.occurred});
        await resolveProviderConfirmation(db,current.org_id,{payment_intent_id:current.id,reason:"completed_pending_webhook"},s.id);
        await resumeStripeAdjustments(db,proof.pi,receipt,true);
      }
    }
    // This also preserves PI-equals-contract / Checkout-disagrees evidence.
    // Neither the checkout total nor an inconsistent provider record can settle this statement.
    if (!receipt) {
      await db.query(`UPDATE billing_payment_intents SET provider_data=provider_data||$2::jsonb,updated_at=now()
        WHERE id=$1 AND NOT provider_data ? 'verified_nonbookable_cash'`,[current.id,{
          verified_nonbookable_cash:{currency:proof.currency,minor:proof.minor,occurred:proof.occurred,
            session_minor:s.amount_total,session_currency:s.currency,
            event_id:e.id,pi:proof.pi,charge_id:proof.charge,account_id:proof.account}}]);
    }
  }
  await db.query(`INSERT INTO tickets (id, public_no, org_id, category, subject, details)
      SELECT $1,$2,$3,'payment_refund','Reconcile secondary billing amount or currency mismatch',$4::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM tickets WHERE org_id=$3 AND category='payment_refund'
        AND details->>'payment_intent_id'=$5 AND (details->>'reason'='stripe_amount_review' OR
          (details->>'event_id'=$6 AND details->>'statement_id'=$7 AND NOT (details ? 'reason'))))`,
    [uuid(),code("PAY-"),current.org_id,{reason:"stripe_amount_review",payment_intent_id:current.id,
      statement_id:current.statement_id,expected_cents:current.amount_cents,currency:current.currency,event_id:e.id},
      current.id,reviewed?.event??e.id,current.statement_id]);
  if (source==="webhook" && !(await db.query(`SELECT 1 FROM audit_events WHERE action='payment_amount_mismatch'
      AND entity_type='payments' AND entity_id=$1 AND after->>'event_id'=$2`,[current.id,e.id])).rowCount)
    await audit(db,null,"payment_amount_mismatch","payments",current.id,{
    event_id:e.id,expected_cents:current.amount_cents,expected_currency:current.currency,
    session_amount_minor:s.amount_total,session_currency:s.currency,unapplied_receipt:receipt??existing?.id??null});
  return {handled:true,result:{mismatch:"amount",intent_id:current.id,reconciled_only:true,
    idempotent:Boolean(existing),receipt_id:receipt??existing?.id}};
}



// Invoked only after an authenticated read under the original merchant.
// A local timeout, an empty event list or an unpaid but open checkout is
// never sufficient to release a submitted attempt. Re-read under the same
// lock as receipt settlement so a concurrently recorded payment always wins.
export async function confirmSecondaryUnpaidEvent(db:DB,actor:Actor,
  expected:{id:string;org_id:string;merchant_instance_id:string|null},e:Stripe.Event) {
  const row=await reservedIntent(db,expected.id,expected.org_id);
  if(row.confirmed_by_server || row.provider_data.checkout_unpaid_event_id || row.provider_data.stripe_amount_review ||
    !["requires_payment","processing","canceled"].includes(row.state) || await legacySecondaryReview(db,row.id)) return "stale";
  const s=e.data.object as Stripe.Checkout.Session;
  const pi=typeof s.payment_intent==="string" ? s.payment_intent : s.payment_intent?.id;
  const submitted=Date.parse(row.provider_data.checkout_submitted_at ?? "");
  const terminal=(e.type==="checkout.session.expired" && s.status==="expired") ||
    (e.type==="checkout.session.async_payment_failed" && s.status==="complete" && pi?.startsWith("pi_"));
  if(!terminal || s.payment_status!=="unpaid" || !e.id || !Number.isSafeInteger(e.created) ||
    !Number.isFinite(submitted) || e.created<Math.floor(submitted/1000) || e.created>Math.floor(Date.now()/1000) ||
    row.merchant_instance_id!==expected.merchant_instance_id || s.metadata?.payment_id ||
    e.livemode!==s.livemode || !matchesCreatedCheckout(row,s) ||
    (row.provider_ref && row.provider_ref!==s.id) ||
    (row.provider_payment_intent_id && row.provider_payment_intent_id!==pi)) return "mismatch";

  await reconcileStripeSecondaryBillingWebhook(db,e,row.merchant_instance_id,"reconciliation");
  await db.query(`UPDATE billing_payment_intents SET provider_data=(provider_data-'checkout_url')||$2::jsonb
    WHERE id=$1`,[row.id,{checkout_unpaid_event_id:e.id}]);
  await resolveProviderConfirmation(db,row.org_id,{payment_intent_id:row.id,reason:"completed_pending_webhook"},s.id);
  await audit(db,actor,"secondary_unpaid_confirmed","billing_payment_intent",row.id,{
    event_id:e.id,event_type:e.type,occurred_at:e.created,provider_ref:s.id,
    statement_id:row.statement_id,merchant_instance_id:row.merchant_instance_id,
  });
  return "confirmed";
}

export async function reconcileStripeSecondaryBillingWebhook(
  db: DB,
  e: Stripe.Event,
  merchantInstanceId?: string | null,
  source: "webhook" | "reconciliation" = "webhook",
  capture?: SecondaryCaptureProof,
  adjustmentIntentId?: string,
): Promise<{ handled: boolean; result?: unknown }> {
  if (
    e.type === "checkout.session.completed" ||
    e.type === "checkout.session.async_payment_succeeded" ||
    e.type === "checkout.session.async_payment_failed" ||
    e.type === "checkout.session.expired"
  ) {
    const s = e.data.object as Stripe.Checkout.Session;
    const billingIntentId = s.metadata?.billing_intent_id;
    if (!billingIntentId) return { handled: false };

    const row = (await db.query<SecondaryStripeReservation>(
      `SELECT * FROM billing_payment_intents WHERE id=$1 AND provider='stripe' AND discrepant_checkout_id IS NULL`,
      [billingIntentId])).rows[0];
    if (!row) return { handled: false };

    if (
      (merchantInstanceId && row.merchant_instance_id !== merchantInstanceId) ||
      (s.metadata?.merchant_instance_id && s.metadata.merchant_instance_id !== row.merchant_instance_id) ||
      (s.metadata?.legal_entity_id && s.metadata.legal_entity_id !== row.legal_entity_id)
    ) {
      throw new Error("MERCHANT_INSTANCE_MISMATCH_WEBHOOK");
    }

    if(!row.provider_ref) {
      guard(merchantInstanceId===row.merchant_instance_id && e.livemode===(row.environment==="live"),
        "PAYMENT_MISMATCH","Checkout confirmation must come from the original merchant.",409);
      await bindCreatedCheckout(db,await reservedIntent(db,row.id,row.org_id),s,source);
      row.provider_ref=s.id;
    }
    guard(row.provider_ref === s.id && (row.environment === "live") === e.livemode &&
      (!s.client_reference_id || s.client_reference_id === row.statement_id) &&
      (!s.metadata?.org_id || s.metadata.org_id === row.org_id) &&
      (!s.metadata?.billing_statement_id || s.metadata.billing_statement_id === row.statement_id),
      "PAYMENT_MISMATCH", "Stripe session does not match this statement.", 409);
    if ((e.type === "checkout.session.completed" || e.type === "checkout.session.async_payment_succeeded") && s.payment_status === "paid") {
      if (s.amount_total !== row.amount_cents || s.currency?.toUpperCase() !== row.currency ||
          row.provider_data.stripe_amount_review) {
        return holdSecondaryDiscrepancy(db,e,row,merchantInstanceId ?? null,source,capture);
      }
      const pi = stripePaymentIntentId(s.payment_intent);
      guard(pi && Number.isSafeInteger(e.created) && e.created > 0,
        "PAYMENT_MISMATCH", "The provider receipt is missing its original transaction or event date.", 409);
      const res = await settleSecondaryBillingIntent(db, {
        paymentIntentId: row.id,
        providerRef: s.id,
        providerPaymentIntentId: pi,
        confirmedByServerWebhookOrFinance: true,
        confirmedAtSec: e.created,
        details: { event_id: e.id, payment_intent: pi, account_id:e.account },
      });
      await resumeStripeAdjustments(db,pi,row.id,true);
      return { handled: true, result: res };
    }
    if (await legacySecondaryReview(db,row.id)) return {handled:true,result:{state:row.state}};
    const nextState =
      e.type === "checkout.session.expired"
        ? "canceled"
        : e.type === "checkout.session.async_payment_failed"
          ? "failed"
          : "processing";
    await db.query(
      `UPDATE billing_payment_intents SET state = $2, provider_ref = $3, updated_at = now(),
         checkout_stop_reason=CASE WHEN $2='canceled' THEN 'provider_expired' ELSE checkout_stop_reason END
       WHERE id = $1 AND state IN ('requires_payment', 'processing') AND NOT (provider_data ? 'stripe_amount_review')`,
      [row.id, nextState, s.id],
    );
    return { handled: true, result: { state: nextState } };
  }

  adjustmentIntentId ??= await secondaryAdjustmentTarget(db,e,merchantInstanceId);
  if (!adjustmentIntentId) return { handled: false };
  if (e.type === "refund.created" || e.type === "refund.updated" || e.type === "refund.failed") {
    const refund = e.data.object as Stripe.Refund;
    const pi = stripePaymentIntentId(refund.payment_intent);
    if (!pi) return { handled: false };
    const bIntent = (await db.query<{
      id: string; statement_id: string; org_id: string; merchant_instance_id: string;
      currency: string; amount_cents: number; environment: string;
    }>(`SELECT id, statement_id, org_id, merchant_instance_id, currency, amount_cents, environment
        FROM billing_payment_intents WHERE provider='stripe' AND provider_payment_intent_id=$1
          AND confirmed_by_server AND id=$2`, [pi,adjustmentIntentId])).rows[0];
    if (!bIntent) return { handled: false };
    if (bIntent.merchant_instance_id !== merchantInstanceId ||
        (refund.metadata?.merchant_instance_id && refund.metadata.merchant_instance_id !== bIntent.merchant_instance_id) ||
        (bIntent.environment === "live") !== e.livemode) {
      throw new Error("MERCHANT_INSTANCE_MISMATCH_WEBHOOK");
    }
    await lock(db, "org:" + bIntent.org_id);
    const flag = async (reason: string) => {
      await db.query(
        `INSERT INTO tickets (id, public_no, org_id, category, subject, details)
         SELECT $1,$2,$3,'payment_refund','Reconcile Stripe secondary refund',$4::jsonb
         WHERE NOT EXISTS (SELECT 1 FROM tickets WHERE org_id=$3 AND category='payment_refund'
           AND details->>'payment_intent_id'=$5 AND details->>'provider_ref'=$6 AND details->>'reason'=$7)`,
        [uuid(), code("PAY-"), bIntent.org_id, {
          reason, event_id: e.id, provider_ref: refund.id, payment_intent_id: bIntent.id,
          statement_id: bIntent.statement_id, merchant_instance_id: bIntent.merchant_instance_id,
          amount_cents: refund.amount, currency: refund.currency, status: refund.status,
        }, bIntent.id, refund.id, reason]);
      await audit(db, null, "secondary_refund_reconciliation", "billing_payment_intent", bIntent.id,
        { reason, event_id: e.id, provider_ref: refund.id });
      return { handled: true, result: { reconciliation: reason } };
    };
    const nextState = stripeBillingRefundState(refund.status);
    if (!nextState || !refund.id || refund.currency?.toUpperCase() !== bIntent.currency ||
      !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.amount > bIntent.amount_cents ||
      !Number.isSafeInteger(e.created) || e.created <= 0) return flag("refund_contract_mismatch");
    const platformId = refund.metadata?.billing_refund_id;
    const existing = (await db.query<{
      id: string; state: string; provider_ref: string | null; amount_cents: number; currency: string; payment_intent_id: string;
    }>(
      `SELECT id,state,provider_ref,amount_cents,currency,payment_intent_id FROM billing_refunds
       WHERE merchant_instance_id=$1 AND provider='stripe' AND
         (provider_ref=$2 OR (id::text=$3 AND source='platform'))
       ORDER BY (provider_ref=$2) DESC NULLS LAST LIMIT 1 FOR UPDATE`,
      [bIntent.merchant_instance_id, refund.id, platformId ?? ""])).rows[0];
    let refundId: string;
    if (existing) {
      if (existing.payment_intent_id !== bIntent.id || existing.amount_cents !== refund.amount ||
          existing.currency !== bIntent.currency || (existing.provider_ref && existing.provider_ref !== refund.id) ||
          (platformId && existing.id !== platformId) || !["approved","succeeded","failed"].includes(existing.state)) {
        return flag("refund_contract_mismatch");
      }
      if (existing.state === "succeeded" && nextState === "succeeded") {
        await db.query("UPDATE billing_refunds SET succeeded_at=least(succeeded_at,to_timestamp($2)) WHERE id=$1",
          [existing.id, e.created]);
      }
      if (existing.state !== "approved" && nextState !== "approved" && existing.state !== nextState)
        return flag("refund_terminal_conflict");
      if (existing.state !== "approved" || (nextState === "approved" && existing.provider_ref))
        return { handled: true, result: { refund_id: existing.id, state: existing.state } };
      refundId = existing.id;
    } else {
      if (platformId) return flag("refund_reference_mismatch");
      try {
        const external = await reserveSecondaryRefund(db, null, bIntent.id,
          { amount_cents: refund.amount, reason: "Stripe dashboard refund" }, refund.id);
        refundId = external.refund.id;
      } catch (err) {
        if (err instanceof Problem && ["REFUND_NOT_ALLOWED","REFUND_EXCEEDS_PAID","ALLOCATION_MISMATCH"].includes(err.code))
          return flag("refund_balance_conflict");
        throw err;
      }
      await flag("provider_dashboard");
    }
    const outcome = await applySecondaryRefundOutcome(db, refundId, bIntent.id, bIntent.statement_id,
      nextState, refund.id, bIntent.merchant_instance_id, refund.amount, e.created);
    return { handled: true, result: outcome };
  }

  if (e.type === "charge.dispute.created" || e.type === "charge.dispute.updated" || e.type === "charge.dispute.closed") {
    const dispute = e.data.object as Stripe.Dispute;
    const pi = stripePaymentIntentId(dispute.payment_intent);
    if (!pi) return { handled: false };
    const intent = (
      await db.query(`SELECT id,environment,merchant_instance_id,legal_entity_id,currency,amount_cents FROM billing_payment_intents
        WHERE provider='stripe' AND provider_payment_intent_id=$1 AND confirmed_by_server AND id=$2`,
        [pi,adjustmentIntentId])
    ).rows[0];
    if (!intent) return { handled: false };
    guard((!merchantInstanceId || merchantInstanceId === intent.merchant_instance_id) &&
      (!dispute.metadata?.merchant_instance_id || dispute.metadata.merchant_instance_id === intent.merchant_instance_id) &&
      (!dispute.metadata?.legal_entity_id || dispute.metadata.legal_entity_id === intent.legal_entity_id) &&
      (intent.environment === "live") === e.livemode, "MERCHANT_INSTANCE_MISMATCH", "Dispute merchant mismatch.", 409);
    guard(Number.isSafeInteger(e.created) && e.created > 0 && Number.isSafeInteger(dispute.amount) &&
      dispute.amount > 0 && dispute.amount <= intent.amount_cents && dispute.currency?.toUpperCase() === intent.currency,
      "PAYMENT_MISMATCH", "Dispute does not match the original currency, amount or date.", 409);
    const res = await openOrUpdateSecondaryBillingDispute(
      db,
      null,
      intent.id,
      {
        provider_dispute_id: dispute.id,
        amount_cents: dispute.amount,
        state: dispute.status,
        evidence_due_at: dispute.evidence_details?.due_by
          ? new Date(dispute.evidence_details.due_by * 1000).toISOString()
          : undefined,
      },
      merchantInstanceId,
      e,
    );
    return { handled: true, result: res };
  }

  return { handled: false };
}

// ---------- 5. Finance Cost Ledger, Adjustments, Reconciliation & Customer/Staff Read Models ----------

export async function recordCarrierOrPackingCostEntry(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "finance.read_receivables");
  const input = costLedgerEntrySchema.parse(rawInput ?? {});
  const row = await one(
    db,
    `INSERT INTO finance_cost_ledger_entries (
       cost_kind, org_id, order_id, dispatch_batch_id, merchant_instance_id,
       external_channel, external_ref, currency, cost_cents, voucher_note, recorded_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *`,
    [
      input.cost_kind,
      input.org_id ?? null,
      input.order_id ?? null,
      input.dispatch_batch_id ?? null,
      input.merchant_instance_id ?? null,
      input.external_channel,
      input.external_ref ?? null,
      input.currency,
      input.cost_cents,
      input.voucher_note,
      actor.id,
    ],
  );
  await audit(db, actor, "record_finance_cost_entry", "finance_cost_ledger_entry", String(row.id), {
    cost_kind: input.cost_kind,
    cost_cents: input.cost_cents,
    external_ref: input.external_ref ?? null,
  });
  return row;
}

export async function importCarrierCostBatch(db: DB, actor: Actor, rows: unknown[]) {
  await requireStaffPermission(db, actor, "finance.read_receivables");
  const imported: Array<Record<string, unknown>> = [];
  const rejected: Array<{ index: number; error: string }> = [];

  for (let i = 0; i < rows.length; i++) {
    const parsed = costLedgerEntrySchema.safeParse(rows[i]);
    if (!parsed.success) {
      rejected.push({ index: i, error: parsed.error.issues[0]?.message ?? "INVALID_ROW" });
      continue;
    }
    const v = parsed.data;
    if (v.external_ref) {
      const dup = (
        await db.query(
          `SELECT id FROM finance_cost_ledger_entries WHERE external_channel = $1 AND external_ref = $2`,
          [v.external_channel, v.external_ref],
        )
      ).rows[0];
      if (dup) {
        rejected.push({ index: i, error: `DUPLICATE_EXTERNAL_REF:${v.external_ref}` });
        continue;
      }
    }
    const inserted = await recordCarrierOrPackingCostEntry(db, actor, v);
    imported.push(inserted);
  }
  return { imported_count: imported.length, rejected_count: rejected.length, imported, rejected };
}

export async function recordFinanceManualAdjustment(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "billing.reconcile_adjust");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = manualAdjustmentSchema.parse(rawInput ?? {});
  const row = await one(
    db,
    `INSERT INTO finance_manual_adjustments (
       adjustment_kind, org_id, obligation_id, payment_intent_id, merchant_instance_id,
       currency, delta_cents, reason, approved_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      input.adjustment_kind,
      input.org_id ?? null,
      input.obligation_id ?? null,
      input.payment_intent_id ?? null,
      input.merchant_instance_id ?? null,
      input.currency,
      input.delta_cents,
      input.reason,
      actor.id,
    ],
  );
  await audit(db, actor, "record_finance_manual_adjustment", "finance_manual_adjustment", String(row.id), {
    adjustment_kind: input.adjustment_kind,
    delta_cents: input.delta_cents,
  });
  return row;
}

export async function getCustomerUnifiedBillingOverview(db: DB, actor: Actor) {
  guard(actor.kind === "customer", "FORBIDDEN", "Customer organization context required.", 403);
  const orgId = organization(actor);
  guard(orgId, "FORBIDDEN", "Customer organization context required.", 403);

  const obligations = (
    await db.query(
      `SELECT o.*, m.instance_code, m.settlement_account_masked,
              ord.public_no AS order_public_no,
              bsi.statement_id AS active_statement_id
       FROM receivable_obligations o
       LEFT JOIN merchant_instances m ON m.id = o.merchant_instance_id
       LEFT JOIN orders ord ON ord.id = o.order_id
       LEFT JOIN billing_statement_items bsi ON bsi.obligation_id = o.id AND bsi.is_active = true
       WHERE o.org_id = $1 AND o.voided_at IS NULL
       ORDER BY o.created_at DESC
       LIMIT 200`,
      [orgId],
    )
  ).rows;

  const statements = (
    await db.query<PaymentReviewTarget & {state:string}>(
      `SELECT s.*, m.instance_code,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'obligation_id', o.id,
                  'obligation_no', o.obligation_no,
                  'purpose', o.purpose,
                  'amount_cents', bsi.amount_cents,
                  'description_en', o.description_en,
                  'description_zh', o.description_zh
                ) ORDER BY o.created_at ASC)
                FROM billing_statement_items bsi
                JOIN receivable_obligations o ON o.id = bsi.obligation_id
                WHERE bsi.statement_id = s.id
              ), '[]'::jsonb) AS line_items
       FROM billing_statements s
       JOIN merchant_instances m ON m.id = s.merchant_instance_id
       WHERE s.org_id = $1
       ORDER BY s.created_at DESC
       LIMIT 100`,
      [orgId],
    )
  ).rows;

  const openCents = obligations
    .filter((o) => o.state === "open" && !o.free_authorization)
    .reduce((sum, o) => sum + Math.max(0, Number(o.amount_cents) - Number(o.paid_cents) - Number(o.waived_cents)), 0);
  const paidCents = obligations.reduce((sum, o) => sum + Number(o.paid_cents ?? 0), 0);
  const waivedCents = obligations
    .filter((o) => Boolean(o.free_authorization))
    .reduce((sum, o) => sum + Number(o.waived_cents ?? 0), 0);

  return {
    obligations,
    statements:await withPaymentReview(db,statements),
    summary: {
      open_receivables_cents: openCents,
      paid_total_cents: paidCents,
      free_authorized_cents: waivedCents,
      open_count: obligations.filter((o) => o.state === "open").length,
      disputed_count: obligations.filter((o) => o.state === "disputed").length,
    },
  };
}

export async function getSecondaryStatementReceiptForCustomer(db: DB, actor: Actor, statementId: string) {
  guard(actor.kind === "customer", "FORBIDDEN", "Customer organization context required.", 403);
  const orgId = organization(actor);
  const row = (
    await db.query(
      `SELECT s.*, m.instance_code, m.settlement_account_masked,
              le.legal_name, le.entity_code, bpi.id AS payment_intent_id,
              bpi.provider, bpi.provider_ref, bpi.confirmed_at
       FROM billing_statements s
       JOIN merchant_instances m ON m.id = s.merchant_instance_id
       JOIN legal_entities le ON le.id = s.legal_entity_id
       LEFT JOIN billing_payment_intents bpi ON bpi.id = s.applied_payment_intent_id
       WHERE s.id = $1 AND s.org_id = $2`,
      [statementId, orgId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Billing statement '${statementId}' not found.`, 404);
  return {
    receipt_type: "commercial_payment_receipt_non_tax",
    statement: row,
  };
}

export async function listStaffObligationsAndStatements(db: DB, actor: Actor, orgId?: string | null) {
  await requireStaffPermission(db, actor, "finance.read_receivables");
  const obligations = (
    await db.query(
      `SELECT o.*, m.instance_code, ord.public_no AS order_public_no, s.id AS active_statement_id
       FROM receivable_obligations o
       LEFT JOIN merchant_instances m ON m.id = o.merchant_instance_id
       LEFT JOIN orders ord ON ord.id = o.order_id
       LEFT JOIN billing_statement_items bsi ON bsi.obligation_id = o.id AND bsi.is_active
       LEFT JOIN billing_statements s ON s.id = bsi.statement_id AND s.org_id = o.org_id
       WHERE ($1::uuid IS NULL OR o.org_id = $1)
       ORDER BY o.created_at DESC LIMIT 200`,
      [orgId ?? null],
    )
  ).rows;
  const statements = (
    await db.query<PaymentReviewTarget & {state:string}>(
      `SELECT s.*, m.instance_code
       FROM billing_statements s
       JOIN merchant_instances m ON m.id = s.merchant_instance_id
       WHERE ($1::uuid IS NULL OR s.org_id = $1)
       ORDER BY s.created_at DESC LIMIT 100`,
      [orgId ?? null],
    )
  ).rows;
  return { obligations, statements:await withPaymentReview(db,statements) };
}

export async function listStaffSecondaryRefundsAndDisputes(db: DB, actor: Actor, manualPage = 1) {
  const access = await requireStaffPermission(db, actor, "finance.read_receivables");
  const receipts = (await db.query(
    `SELECT p.id, p.statement_id, s.statement_no, m.instance_code, p.merchant_instance_id,
        org.name AS customer, p.provider, p.currency, p.amount_cents, p.confirmed_at, p.state,
        CASE WHEN p.discrepant_checkout_id IS NOT NULL THEN s.total_cents END AS expected_amount_cents,
        CASE WHEN p.discrepant_checkout_id IS NOT NULL THEN s.currency END AS expected_currency,
        coalesce(p.reconciliation_reason, CASE WHEN s.applied_payment_intent_id IS DISTINCT FROM p.id
          THEN 'unapplied_receipt' END) AS reconciliation_reason,
        (p.amount_cents - reserved.cents)::int AS refundable_cents,
        cash.fee_cents, cash.net_cents, cash.settled_at,
        cash.settlement_currency, cash.fee_minor, cash.net_minor, cash.provider_transaction_id
     FROM billing_payment_intents p
     JOIN billing_statements s ON s.id=p.statement_id
     JOIN organizations org ON org.id=p.org_id
     JOIN merchant_instances m ON m.id=p.merchant_instance_id
     JOIN payment_cash_movements cash ON cash.source_kind='billing_payment_intent_id' AND cash.source_id=p.id
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(amount_cents),0) AS cents FROM billing_refunds
       WHERE payment_intent_id=p.id AND state IN ('requested','approved','succeeded')
     ) reserved
     ORDER BY (s.applied_payment_intent_id IS DISTINCT FROM p.id AND p.amount_cents>reserved.cents) DESC,
       p.confirmed_at DESC NULLS LAST, p.id LIMIT 200`)).rows;
  const refunds = (
    await db.query(
      `SELECT r.*, m.instance_code, s.statement_no, org.name AS customer,
              p.reconciliation_reason, cash.net_cents, cash.fee_cents, cash.settled_at,
              (r.requested_by=$1) AS is_requester,
              coalesce(${canResumeOriginalRefund}, false) AS can_retry_original,
              r.state='approved' AND r.provider_ref IS NULL AND EXISTS (
                SELECT 1 FROM outbox_events job WHERE job.type='billing.refund_execute'
                  AND job.payload->>'billing_refund_id'=r.id::text AND job.outcome_state='unknown_outcome'
              ) AS awaiting_provider_reconciliation
       FROM billing_refunds r
       JOIN billing_payment_intents p ON p.id=r.payment_intent_id
       JOIN organizations org ON org.id=r.org_id
       LEFT JOIN payment_cash_movements cash ON cash.source_kind='billing_refund_id' AND cash.source_id=r.id
       JOIN merchant_instances m ON m.id = r.merchant_instance_id
       JOIN billing_statements s ON s.id = r.statement_id
       ORDER BY awaiting_provider_reconciliation DESC,
         (r.state='requested' OR r.manual_followup_required) DESC, r.created_at DESC LIMIT 150`, [actor.id],
    )
  ).rows;
  const pendingReview = refunds.filter(r => r.state === "requested");
  const handovers = await refundHandoverFacts(db, { refundIds: pendingReview.map(r => r.id) });
  for (const row of pendingReview) {
    const review = handoverReview(row, handovers.filter(f => f.refund_id === row.id), actor);
    row.handover_summary = review.summary;
    if (!review.flagged) continue;
    row.requires_manual_risk_review = true;
    row.physical_custody_already_handed_over = true;
    if (access.permissions.includes("finance.refund_approve") && !row.is_requester) {
      row.handover_review_token = review.token;
    }
  }
  const disputes = (
    await db.query(
      `SELECT d.*, m.instance_code, s.statement_no
       FROM billing_disputes d
       JOIN merchant_instances m ON m.id = d.merchant_instance_id
       JOIN billing_statements s ON s.id = d.statement_id
       ORDER BY d.created_at DESC LIMIT 100`,
    )
  ).rows;
  const pending = (await db.query(
    `WITH legacy AS (${legacySecondaryReviewSql})
     SELECT s.statement_no,m.instance_code,org.name AS customer,p.currency,p.amount_cents,
            t.public_no AS ticket_no,t.created_at,coalesce(t.details->>'reason','stripe_amount_review') AS reason,
            p.provider_data#>'{verified_nonbookable_cash,minor}' AS received_minor,
            p.provider_data#>>'{verified_nonbookable_cash,currency}' AS received_currency
     FROM tickets t JOIN billing_payment_intents p ON t.details->>'payment_intent_id'=p.id::text AND t.org_id=p.org_id
     JOIN billing_statements s ON s.id=p.statement_id JOIN merchant_instances m ON m.id=p.merchant_instance_id
     JOIN organizations org ON org.id=p.org_id
     WHERE t.category='payment_refund' AND NOT p.confirmed_by_server
       AND NOT EXISTS (SELECT 1 FROM legacy old WHERE old.id=p.id) AND (
       (t.details->>'reason' IN ('completed_pending_webhook','checkout_creation_unknown')
         AND t.state NOT IN ('resolved','closed') AND NOT (p.provider_data ?| ARRAY['checkout_unpaid_event_id','stripe_amount_review']))
       OR (p.provider_data ? 'stripe_amount_review' AND (t.details->>'reason'='stripe_amount_review' OR
            (NOT (t.details ? 'reason') AND t.details->>'event_id'=p.provider_data#>>'{stripe_amount_review,event}'
             AND t.details->>'statement_id'=p.statement_id::text))
         AND NOT EXISTS (SELECT 1 FROM billing_payment_intents x WHERE x.discrepant_checkout_id=p.id)))
     UNION ALL
     SELECT s.statement_no,m.instance_code,org.name,p.currency,p.amount_cents,
       (SELECT t.public_no FROM tickets t WHERE t.category='payment_refund' AND t.org_id=p.org_id
         AND t.details->>'payment_intent_id'=p.id::text AND t.details->>'statement_id'=s.id::text
         AND t.details->>'event_id'=ANY(old.event_ids) ORDER BY t.created_at,t.id LIMIT 1),
       old.reported_at,'stripe_amount_review',NULL::jsonb,NULL::text
     FROM legacy old JOIN billing_payment_intents p ON p.id=old.id
     JOIN billing_statements s ON s.id=p.statement_id JOIN merchant_instances m ON m.id=p.merchant_instance_id
     JOIN organizations org ON org.id=p.org_id
     ORDER BY created_at DESC LIMIT 50`)).rows;
  const canRecord = access.permissions.includes("finance.manual_receipt_record");
  const canVerify = access.permissions.includes("finance.manual_receipt_verify");
  const pageSize = 25;
  const manualReceipts = !canRecord && !canVerify ? [] : (await db.query(
    `SELECT p.id, s.statement_no, s.state AS statement_state, org.name AS customer, p.environment,
       pp.instance_code AS paypal_account, p.currency, p.amount_cents, p.manual_state, p.external_invoice_no,
       p.provider_data->>'paypal_issued_at' AS issued_at, p.provider_data->>'invoice_notes' AS invoice_notes,
       p.external_transaction_id, p.received_amount_cents, p.provider_data->>'paypal_received_at' AS received_at,
       coalesce(p.provider_data->>'paypal_received_currency',p.currency) AS received_currency,
       p.provider_data->>'receipt_notes' AS receipt_notes, p.provider_data->>'verification_notes' AS review_notes,
       CASE WHEN p.recorded_by IS NOT NULL THEN coalesce(p.provider_data->>'receipt_version',p.id::text) END AS receipt_version,
       ($2::boolean AND p.external_invoice_no IS NULL AND p.recorded_by IS NULL AND p.state='requires_payment'
         AND s.state='open' AND s.expires_at>clock_timestamp()) AS can_issue,
       p.provider_data ? 'historical_recorded_by' AS reconciliation_only,
       ($2::boolean AND p.state IN ('requires_payment','canceled') AND
         (p.recorded_by IS NULL OR (p.manual_state='historical_review'
           AND p.provider_data->>'historical_rejected_by'<>$1::uuid::text))) AS can_record,
       ($3::boolean AND p.recorded_by IS NOT NULL AND p.recorded_by<>$1::uuid
         AND p.manual_state IS DISTINCT FROM 'historical_review'
         AND p.provider_data->>'historical_recorded_by' IS DISTINCT FROM $1::uuid::text
         AND p.provider_data->>'paypal_issued_by' IS DISTINCT FROM $1::uuid::text) AS can_verify
     FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id AND s.org_id=p.org_id
     JOIN organizations org ON org.id=p.org_id
     LEFT JOIN merchant_instances pp ON pp.id::text=coalesce(p.provider_data->>'paypal_merchant_id',p.merchant_instance_id::text)
       AND pp.provider='paypal_manual' AND pp.environment=p.environment
     WHERE p.provider='paypal_manual' AND NOT p.confirmed_by_server AND
       (p.recorded_by IS NOT NULL OR (p.external_invoice_no IS NOT NULL AND p.provider_data ? 'paypal_issued_at') OR
         (p.state='requires_payment' AND s.state='open' AND s.expires_at>clock_timestamp()))
     ORDER BY (p.recorded_by IS NOT NULL) DESC, (s.state='open') DESC, p.updated_at DESC, p.id LIMIT $4 OFFSET $5`,
    [actor.id, canRecord, canVerify, pageSize + 1, (manualPage - 1) * pageSize])).rows;
  return {
    receipts, refunds, disputes, pending, manual_receipts: manualReceipts.slice(0, pageSize),
    manual_page: manualPage, manual_has_more: manualReceipts.length > pageSize,
    can_reconcile: actor.roles.some(role => role === "finance" || role === "super_admin"),
    can_request_refund: access.permissions.includes("finance.refund_request"),
    can_approve_refund: access.permissions.includes("finance.refund_approve"),
  };
}

export async function getUnifiedFinanceReconciliation(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "finance.read_receivables");

  const byMerchant = (
    await db.query(
      `WITH secondary_pay AS (
         SELECT merchant_instance_id, currency,
                COALESCE(SUM(amount_cents) FILTER (WHERE state IN ('succeeded','partially_refunded','refunded')), 0)::bigint AS secondary_gross_cents
         FROM billing_payment_intents
         GROUP BY merchant_instance_id, currency
       ),
       legacy_pay AS (
         SELECT merchant_instance_id, currency,
                SUM(movement_cents) FILTER (WHERE NOT secondary AND movement_cents>0) AS legacy_gross_cents,
                SUM(-movement_cents) FILTER (WHERE NOT secondary AND movement_cents<0) AS legacy_refunded_cents,
                SUM(fee_cents) AS gateway_fee_cents, SUM(net_cents) AS settled_net_cents,
                COUNT(*) FILTER (WHERE settled_at IS NULL)::int AS pending_settlements
         FROM payment_cash_movements
         WHERE merchant_instance_id IS NOT NULL
         GROUP BY merchant_instance_id, currency
       ),
       sec_ref AS (
         SELECT merchant_instance_id, currency,
                COALESCE(SUM(amount_cents) FILTER (WHERE state = 'succeeded'), 0)::bigint AS secondary_refunded_cents
         FROM billing_refunds
         GROUP BY merchant_instance_id, currency
       ),
       sec_disp AS (
         SELECT merchant_instance_id, currency,
                COALESCE(SUM(amount_cents), 0)::bigint AS dispute_cents,
                COUNT(*) FILTER (WHERE state <> 'resolved_by_staff' AND state NOT IN ('won','lost','warning_closed','prevented'))::int AS open_disputes
         FROM billing_disputes
         GROUP BY merchant_instance_id, currency
       ),
       costs AS (
         SELECT merchant_instance_id, currency,
                COALESCE(SUM(cost_cents), 0)::bigint AS direct_cost_cents
         FROM finance_cost_ledger_entries
         WHERE merchant_instance_id IS NOT NULL
         GROUP BY merchant_instance_id, currency
       ),
       adj AS (
         SELECT merchant_instance_id, currency,
                COALESCE(SUM(delta_cents), 0)::bigint AS adjustment_cents
         FROM finance_manual_adjustments
         WHERE merchant_instance_id IS NOT NULL
         GROUP BY merchant_instance_id, currency
       )
       SELECT m.id AS merchant_instance_id, m.instance_code, m.provider, m.environment,
              le.legal_name, le.entity_code, c.cur AS currency,
              COALESCE(lp.legacy_gross_cents, 0)::int AS legacy_gross_cents,
              COALESCE(sp.secondary_gross_cents, 0)::int AS secondary_gross_cents,
              (COALESCE(lp.legacy_gross_cents, 0) + COALESCE(sp.secondary_gross_cents, 0))::int AS total_gross_revenue_cents,
              lp.gateway_fee_cents::int AS gateway_fee_cents,
              lp.settled_net_cents::int AS settled_cash_net_cents,
              COALESCE(lp.pending_settlements, 0) AS pending_settlements,
              COALESCE(lp.legacy_refunded_cents, 0)::int AS legacy_refunded_cents,
              COALESCE(sr.secondary_refunded_cents, 0)::int AS secondary_refunded_cents,
              COALESCE(sd.dispute_cents, 0)::int AS dispute_cents,
              COALESCE(sd.open_disputes, 0)::int AS open_disputes,
              COALESCE(co.direct_cost_cents, 0)::int AS carrier_and_direct_cost_cents,
              COALESCE(ad.adjustment_cents, 0)::int AS manual_adjustment_cents
       FROM merchant_instances m
       JOIN legal_entities le ON le.id = m.legal_entity_id
       CROSS JOIN (VALUES ('USD'), ('CNY')) AS c(cur)
       LEFT JOIN legacy_pay lp ON lp.merchant_instance_id = m.id AND lp.currency = c.cur
       LEFT JOIN secondary_pay sp ON sp.merchant_instance_id = m.id AND sp.currency = c.cur
       LEFT JOIN sec_ref sr ON sr.merchant_instance_id = m.id AND sr.currency = c.cur
       LEFT JOIN sec_disp sd ON sd.merchant_instance_id = m.id AND sd.currency = c.cur
       LEFT JOIN costs co ON co.merchant_instance_id = m.id AND co.currency = c.cur
       LEFT JOIN adj ad ON ad.merchant_instance_id = m.id AND ad.currency = c.cur
       WHERE COALESCE(lp.legacy_gross_cents, 0) > 0
          OR COALESCE(sp.secondary_gross_cents, 0) > 0
          OR COALESCE(sr.secondary_refunded_cents, 0) > 0
          OR COALESCE(sd.dispute_cents, 0) > 0
          OR COALESCE(co.direct_cost_cents, 0) > 0
          OR COALESCE(ad.adjustment_cents, 0) > 0
       ORDER BY m.instance_code ASC, c.cur ASC`,
    )
  ).rows;

  const agingRows = (
    await db.query<{
      currency: "USD" | "CNY";
      bucket_0_7d_cents: number;
      bucket_8_30d_cents: number;
      bucket_31_60d_cents: number;
      bucket_over_60d_cents: number;
      total_free_authorized_cents: number;
    }>(
      `SELECT currency,
              COALESCE(SUM(amount_cents - paid_cents - waived_cents) FILTER (WHERE state IN ('open','pending_confirmation') AND free_authorization IS NULL AND created_at >= now() - interval '7 days'), 0)::int AS bucket_0_7d_cents,
              COALESCE(SUM(amount_cents - paid_cents - waived_cents) FILTER (WHERE state IN ('open','pending_confirmation') AND free_authorization IS NULL AND created_at < now() - interval '7 days' AND created_at >= now() - interval '30 days'), 0)::int AS bucket_8_30d_cents,
              COALESCE(SUM(amount_cents - paid_cents - waived_cents) FILTER (WHERE state IN ('open','pending_confirmation') AND free_authorization IS NULL AND created_at < now() - interval '30 days' AND created_at >= now() - interval '60 days'), 0)::int AS bucket_31_60d_cents,
              COALESCE(SUM(amount_cents - paid_cents - waived_cents) FILTER (WHERE state IN ('open','pending_confirmation') AND free_authorization IS NULL AND created_at < now() - interval '60 days'), 0)::int AS bucket_over_60d_cents,
              COALESCE(SUM(waived_cents) FILTER (WHERE free_authorization IS NOT NULL), 0)::int AS total_free_authorized_cents
       FROM receivable_obligations
       WHERE voided_at IS NULL
       GROUP BY currency
       ORDER BY currency ASC`,
    )
  ).rows;
  const usdAging = agingRows.find((r) => r.currency === "USD") ?? {
    currency: "USD" as const,
    bucket_0_7d_cents: 0,
    bucket_8_30d_cents: 0,
    bucket_31_60d_cents: 0,
    bucket_over_60d_cents: 0,
    total_free_authorized_cents: 0,
  };

  const unlinkedCosts = (
    await db.query(
      `SELECT cost_kind, currency, COALESCE(SUM(cost_cents), 0)::int AS total_cost_cents, COUNT(*)::int AS entry_count
       FROM finance_cost_ledger_entries
       GROUP BY cost_kind, currency
       ORDER BY cost_kind, currency`,
    )
  ).rows;

  return {
    by_merchant: byMerchant,
    receivables_aging: usdAging,
    receivables_aging_by_currency: agingRows,
    cost_summary: unlinkedCosts,
  };
}
