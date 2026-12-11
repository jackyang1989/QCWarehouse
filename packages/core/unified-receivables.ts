import Stripe from "stripe";
import { z } from "zod";
import type { DB } from "../db";
import { appOrigin, requireCustomerActive, requireStaffMfa } from "./auth";
import { audit, code, guard, isDemo, lock, one, organization, uuid, type Actor } from "./common";
import { stripeSettingsFromDb } from "./integrations";
import { isProviderDisputeClosed } from "./payments";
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

export const recordPaypalReceiptSchema = z.object({
  external_invoice_no: z.string().trim().min(2).max(120).optional(),
  external_transaction_id: z.string().trim().min(3).max(128),
  payer_email: z.string().trim().email().optional(),
  received_amount_cents: z.number().int().min(1).max(50_000_000),
  received_at: z.iso.datetime({ offset: true }).optional(),
  notes: z.string().trim().min(2).max(500),
});

export const verifyPaypalReceiptSchema = z.object({
  decision: z.enum(["confirm_paid", "flag_discrepancy"]),
  received_amount_cents: z.number().int().min(1).max(50_000_000).optional(),
  notes: z.string().trim().min(2).max(500),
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
  decision: z.enum(["approve", "reject"]),
  revision: z.number().int().min(1),
  reason: z.string().trim().min(3).max(500),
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
  await requireStaffPermission(db, actor, "billing.obligations_manage");
  const input = createObligationSchema.parse(rawInput ?? {});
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

  const accruals = (
    await db.query<{ id: string; amount_cents: number; currency: "USD" | "CNY"; cycle_index: number }>(
      `SELECT a.id, a.amount_cents, a.currency, a.cycle_index
       FROM storage_fee_accruals a
       WHERE a.clock_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM receivable_obligation_sources s
           WHERE s.source_kind = 'storage_fee_accrual' AND s.source_id = a.id
         )
       ORDER BY a.created_at ASC, a.cycle_index ASC`,
      [clockId],
    )
  ).rows;

  const netCents = accruals.reduce((sum, a) => sum + Number(a.amount_cents), 0);
  if (accruals.length === 0 || netCents <= 0) {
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
  const ob = await createReceivableObligation(db, actor, {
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
  });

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

export async function cancelOrExpireSecondaryStatement(
  db: DB,
  actor: Actor,
  statementId: string,
  reason: string,
  nextState: "cancelled" | "expired" = "cancelled",
) {
  await requireStaffPermission(db, actor, "billing.obligations_manage");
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

  if (input.provider === "paypal_manual") {
    const ppProvider = (
      await db.query<{ enabled: boolean; lifecycle_state: string }>(
        `SELECT enabled, lifecycle_state FROM integration_providers WHERE provider_key = 'paypal_manual' LIMIT 1`,
      )
    ).rows[0];
    guard(
      ppProvider && ppProvider.enabled && ppProvider.lifecycle_state !== "disabled",
      "CHANNEL_DISABLED",
      "PayPal Manual Invoice is disabled by finance configuration.",
      409,
    );
  }

  const existingOpen = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM billing_payment_intents WHERE statement_id = $1 AND state IN ('requires_payment', 'processing') LIMIT 1`,
      [st.id],
    )
  ).rows[0];
  if (existingOpen && existingOpen.provider === input.provider) {
    return {
      intent: existingOpen,
      checkout_url:
        input.provider === "stripe"
          ? String((existingOpen.provider_data as Record<string, unknown>)?.checkout_url ?? `/checkout/demo-billing/${existingOpen.id}`)
          : null,
    };
  }
  guard(
    !existingOpen || existingOpen.state !== "processing",
    "CONCURRENT_DOUBLE_PAYMENT_DETECTED",
    "Another payment intent is already processing for this statement.",
    409,
  );
  if (existingOpen) {
    guard(
      existingOpen.provider !== "paypal_manual" ||
        (!existingOpen.external_transaction_id &&
          !["receipt_recorded", "underpaid", "overpaid"].includes(String(existingOpen.manual_state ?? ""))),
      "MANUAL_RECEIPT_PENDING",
      "A recorded PayPal manual receipt is awaiting finance verification for this statement.",
      409,
    );
    await db.query(`UPDATE billing_payment_intents SET state = 'canceled', updated_at = now() WHERE id = $1`, [
      existingOpen.id,
    ]);
  }

  const intentId = uuid();
  let checkoutUrl: string | null = null;
  let providerRef: string | null = null;
  let envLabel: "sandbox" | "live" = "sandbox";
  let providerData: Record<string, unknown> = {};

  if (input.provider === "stripe") {
    if (isDemo()) {
      checkoutUrl = options?.demoCheckoutUrl ?? `${appOrigin()}/checkout/demo-billing/${intentId}`;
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
      const stripe = createStripeClient(creds.key, { timeout: 10_000, maxNetworkRetries: 1 });
      const sess = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          client_reference_id: st.id,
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
        },
        { idempotencyKey: intentId },
      );
      providerRef = sess.id;
      checkoutUrl = sess.url ?? null;
      providerData = { checkout_url: checkoutUrl, checkout_mode: creds.mode };
    }
  }

  const intent = await one(
    db,
    `INSERT INTO billing_payment_intents (
       id, statement_id, org_id, provider, environment, merchant_instance_id, legal_entity_id,
       currency, amount_cents, state, provider_ref, manual_state, payer_email, idempotency_key, provider_data
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'requires_payment',$10,$11,$12,$13,$14::jsonb)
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
      `${st.id}:${idempotencyKey}`,
      canonicalJson(providerData),
    ],
  );

  await audit(db, actor, "initiate_secondary_statement_checkout", "billing_payment_intent", intentId, {
    statement_id: st.id,
    provider: input.provider,
    amount_cents: st.total_cents,
    merchant_instance_id: st.merchant_instance_id,
  });

  return { intent, checkout_url: checkoutUrl };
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
    provider_data: Record<string, unknown>;
  }>(db, `SELECT * FROM billing_payment_intents WHERE id = $1 FOR UPDATE`, [params.paymentIntentId]);

  if (["succeeded", "partially_refunded", "refunded"].includes(intent.state)) {
    return { idempotent: true, intent_id: intent.id, reconciled_only: false };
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
      `SELECT state FROM billing_payment_intents WHERE statement_id = $1 AND id <> $2`,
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

  const hasExpiredQuote = obs.some((o) => o.quote_expires_at && o.quote_expires_at.getTime() <= Date.now());
  const isExpired = st.expires_at.getTime() <= Date.now() || hasExpiredQuote;
  const competingSucceeded = siblingStates.some((s) => ["succeeded", "partially_refunded", "refunded"].includes(s));
  const anySettled = obs.some(
    (o) => !o.item_is_active || Boolean(o.applied_payment_intent_id) || Boolean(o.free_authorization) || o.state !== "open",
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
      params.confirmedAtSec ?? null,
      params.verifiedBy ?? null,
      canonicalJson(params.details ?? {}),
    ],
  );

  if (st.state !== "open" || isExpired || competingSucceeded || anySettled) {
    const reasonCode = isExpired
      ? "statement_expired_late_payment"
      : competingSucceeded || anySettled
        ? "concurrent_duplicate_payment"
        : `statement_in_${st.state}_state`;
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
     SET state = 'paid', applied_payment_intent_id = $2, paid_at = now(), updated_at = now()
     WHERE id = $1`,
    [st.id, intent.id],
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

export async function recordSecondaryPaypalManualReceipt(
  db: DB,
  actor: Actor,
  intentId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "finance.manual_receipt_record");
  const input = recordPaypalReceiptSchema.parse(rawInput ?? {});
  const intent = (
    await db.query<{ id: string; org_id: string; provider: string; state: string; amount_cents: number }>(
      `SELECT id, org_id, provider, state, amount_cents FROM billing_payment_intents WHERE id = $1 FOR UPDATE`,
      [intentId],
    )
  ).rows[0];
  guard(intent, "NOT_FOUND", `Billing payment intent '${intentId}' not found.`, 404);
  guard(intent.provider === "paypal_manual", "INVALID_REQUEST", "Receipt recording applies only to PayPal Manual invoices.", 422);
  guard(intent.state === "requires_payment", "STATEMENT_NOT_PAYABLE", "PayPal attempt is not awaiting receipt recording.", 409);

  const receivedAt = input.received_at ? new Date(input.received_at) : null;
  guard(!receivedAt || receivedAt.getTime() <= Date.now(), "INVALID_REQUEST", "Receipt time cannot be in the future.", 422);

  const manualState =
    input.received_amount_cents < intent.amount_cents
      ? "underpaid"
      : input.received_amount_cents > intent.amount_cents
        ? "overpaid"
        : "receipt_recorded";

  const updated = await one(
    db,
    `UPDATE billing_payment_intents
     SET manual_state = $2,
         external_invoice_no = COALESCE($3, external_invoice_no),
         external_transaction_id = $4,
         payer_email = COALESCE($5, payer_email),
         received_amount_cents = $6,
         recorded_by = $7,
         provider_data = provider_data || $8::jsonb,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      intent.id,
      manualState,
      input.external_invoice_no ?? null,
      input.external_transaction_id,
      input.payer_email ?? null,
      input.received_amount_cents,
      actor.id,
      canonicalJson({ receipt_notes: input.notes, paypal_received_at: receivedAt?.toISOString() ?? null }),
    ],
  );
  await audit(db, actor, "record_secondary_paypal_receipt", "billing_payment_intent", intent.id, {
    external_transaction_id: input.external_transaction_id,
    received_amount_cents: input.received_amount_cents,
    manual_state: manualState,
    received_at: receivedAt?.toISOString() ?? null,
  });
  return updated;
}

export async function verifySecondaryPaypalManualPayment(
  db: DB,
  actor: Actor,
  intentId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "finance.manual_receipt_verify");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = verifyPaypalReceiptSchema.parse(rawInput ?? {});

  const intent = (
    await db.query<{
      id: string;
      org_id: string;
      provider: string;
      state: string;
      amount_cents: number;
      received_amount_cents: number | null;
      recorded_by: string | null;
      external_transaction_id: string | null;
      provider_data: { paypal_received_at?: string | null };
    }>(`SELECT * FROM billing_payment_intents WHERE id = $1 FOR UPDATE`, [intentId])
  ).rows[0];
  guard(intent, "NOT_FOUND", `Billing payment intent '${intentId}' not found.`, 404);
  guard(intent.provider === "paypal_manual", "INVALID_REQUEST", "Only PayPal Manual attempts use finance SoD verification.", 422);
  guard(intent.state === "requires_payment", "STATEMENT_NOT_PAYABLE", "PayPal payment attempt is no longer open for verification.", 409);
  guard(intent.recorded_by, "PAYMENT_NOT_SERVER_CONFIRMED", "PayPal receipt must be recorded before independent verification.", 409);
  guard(
    intent.recorded_by !== actor.id,
    "SELF_REVIEW_FORBIDDEN",
    "Independent two-person finance SoD required: verifier cannot be the receipt recorder.",
    403,
  );
  guard(
    input.received_amount_cents === undefined || input.received_amount_cents === intent.received_amount_cents,
    "PAYMENT_AMOUNT_MISMATCH",
    "Verifier cannot silently override the recorded PayPal receipt amount.",
    409,
  );

  const actualReceived = intent.received_amount_cents ?? 0;
  if (input.decision === "flag_discrepancy" || actualReceived !== intent.amount_cents) {
    await db.query(
      `UPDATE billing_payment_intents
       SET state = 'failed', manual_state = 'discrepancy_flagged', verified_by = $2,
           provider_data = provider_data || $3::jsonb, updated_at = now()
       WHERE id = $1`,
      [
        intent.id,
        actor.id,
        canonicalJson({ verification_notes: input.notes, verified_amount_cents: actualReceived }),
      ],
    );
    await audit(db, actor, "flag_secondary_paypal_discrepancy", "billing_payment_intent", intent.id, {
      expected_cents: intent.amount_cents,
      actual_cents: actualReceived,
    });
    return { status: "discrepancy_flagged", intent_id: intent.id };
  }

  return settleSecondaryBillingIntent(db, {
    paymentIntentId: intent.id,
    providerRef: intent.external_transaction_id ?? `pp_manual_${intent.id}`,
    confirmedByServerWebhookOrFinance: true,
    confirmedAtSec: Math.floor(Date.now() / 1000),
    verifiedBy: actor.id,
    details: {
      verified_by: actor.id,
      verification_notes: input.notes,
      verified_received_at: intent.provider_data.paypal_received_at ?? null,
    },
  });
}

// ---------- 3. Original-Merchant Refunds, Disputes & Physical Custody Risk Flag ----------

export async function requestSecondaryBillingRefund(
  db: DB,
  actor: Actor,
  paymentIntentId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "finance.refund_request");
  const input = requestBillingRefundSchema.parse(rawInput ?? {});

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
      warehouse_item_id: string | null;
      custody_state: string | null;
      already_refunded_cents: number;
    }>(
      `SELECT bpa.obligation_id, bpa.allocated_cents, o.warehouse_item_id, w.custody_state,
              COALESCE((
                SELECT SUM(bra.allocated_cents)::int
                FROM billing_refund_allocations bra
                JOIN billing_refunds br ON br.id = bra.refund_id
                WHERE bra.obligation_id = bpa.obligation_id AND br.state IN ('requested','approved','succeeded')
              ), 0) AS already_refunded_cents
       FROM billing_payment_allocations bpa
       JOIN receivable_obligations o ON o.id = bpa.obligation_id
       LEFT JOIN warehouse_items w ON w.id = o.warehouse_item_id
       WHERE bpa.payment_intent_id = $1
       ORDER BY bpa.created_at ASC, bpa.obligation_id ASC`,
      [intent.id],
    )
  ).rows;

  const custodyInfo = await resolveObligationCustodyAndOrders(
    db,
    allocs.map((a) => a.obligation_id),
  );
  const physicalCustodyAlreadyHandedOver = custodyInfo.anyHandedOver;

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

  // Resolve exact per-obligation refund allocations (never allocate more than paid - prior refunded/pending)
  const resolvedAllocations: Array<{ obligation_id: string; amount_cents: number }> = [];
  if (input.allocations && input.allocations.length > 0) {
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

  const refundId = uuid();
  const refundRow = await one(
    db,
    `INSERT INTO billing_refunds (
       id, payment_intent_id, statement_id, org_id, merchant_instance_id, legal_entity_id,
       provider, currency, amount_cents, state, source, reason, requested_by,
       physical_custody_already_handed_over, requires_manual_risk_review
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'requested','platform',$10,$11,$12,$13)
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
      actor.id,
      physicalCustodyAlreadyHandedOver,
      checkRes.requiresManualRiskReview,
    ],
  );

  for (const ra of resolvedAllocations) {
    await db.query(
      `INSERT INTO billing_refund_allocations (refund_id, obligation_id, org_id, allocated_cents)
       VALUES ($1,$2,$3,$4)`,
      [refundId, ra.obligation_id, intent.org_id, ra.amount_cents],
    );
  }

  await audit(db, actor, "request_secondary_billing_refund", "billing_refund", refundId, {
    payment_intent_id: intent.id,
    merchant_instance_id: intent.merchant_instance_id,
    amount_cents: input.amount_cents,
    requires_manual_risk_review: checkRes.requiresManualRiskReview,
  });

  return { refund: refundRow, allocations: resolvedAllocations };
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
    intent_provider_ref: string | null;
    intent_provider_data: Record<string, unknown>;
  }>(
    db,
    `SELECT r.*, bpi.provider_payment_intent_id AS intent_provider_pi,
            bpi.provider_ref AS intent_provider_ref, bpi.provider_data AS intent_provider_data
     FROM billing_refunds r
     JOIN billing_payment_intents bpi ON bpi.id = r.payment_intent_id
     WHERE r.id = $1 FOR UPDATE OF r`,
    [refundId],
  );
  if (r.state !== "approved" || r.provider_ref || r.manual_followup_required) {
    return r;
  }

  let providerRef: string | null = null;
  let nextRefundState: "succeeded" | "failed" | "approved" = "succeeded";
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
        reason: reasonText,
      });
      return one(db, `SELECT * FROM billing_refunds WHERE id = $1`, [r.id]);
    }
    const pi = r.intent_provider_pi;
    guard(typeof pi === "string" && pi.startsWith("pi_"), "PAYMENT_REFERENCE_MISSING", "Missing original Stripe payment_intent.", 409);
    const stripe = createStripeClient(creds.key, { timeout: 10_000, maxNetworkRetries: 1 });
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
  }

  return applySecondaryRefundOutcome(db, r.id, r.payment_intent_id, r.statement_id, nextRefundState, providerRef, r.merchant_instance_id, r.amount_cents);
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
    if (nextState === "failed") {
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

  const refAllocs = (
    await db.query<{ obligation_id: string; allocated_cents: number }>(
      `SELECT obligation_id, allocated_cents FROM billing_refund_allocations WHERE refund_id = $1 ORDER BY obligation_id`,
      [refundId],
    )
  ).rows;
  for (const ra of refAllocs) {
    await db.query(
      `UPDATE receivable_obligations
       SET refunded_cents = refunded_cents + $2,
           state = CASE WHEN refunded_cents + $2 >= paid_cents THEN 'refunded' ELSE 'partially_refunded' END,
           updated_at = now()
       WHERE id = $1`,
      [ra.obligation_id, ra.allocated_cents],
    );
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
  await db.query(`UPDATE billing_statements SET state = $2, updated_at = now() WHERE id = $1`, [
    statementId,
    nextTermState,
  ]);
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
  }>(db, `SELECT * FROM billing_refunds WHERE id = $1 FOR UPDATE`, [refundId]);

  guard(r.state === "requested", "REFUND_NOT_ALLOWED", `Refund in state '${r.state}' cannot be reviewed.`, 409);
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

  const intent = await one<{ amount_cents: number; state: string }>(
    db,
    `SELECT amount_cents, state FROM billing_payment_intents WHERE id = $1 FOR UPDATE`,
    [r.payment_intent_id],
  );
  const otherCommitted = (
    await db.query<{ c: number }>(
      `SELECT COALESCE(SUM(amount_cents), 0)::int AS c FROM billing_refunds
       WHERE payment_intent_id = $1 AND id <> $2 AND state IN ('approved', 'succeeded')`,
      [r.payment_intent_id, r.id],
    )
  ).rows[0]!.c;
  guard(
    otherCommitted + r.amount_cents <= intent.amount_cents,
    "REFUND_EXCEEDS_PAID",
    "Refund exceeds remaining paid balance on original merchant.",
    409,
  );

  const approved = await one(
    db,
    `UPDATE billing_refunds SET state = 'approved', approved_by = $2, revision = revision + 1, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [r.id, actor.id],
  );
  await db.query(
    `INSERT INTO outbox_events (type, payload) VALUES ('billing.refund_execute', $1::jsonb)`,
    [canonicalJson({ billing_refund_id: r.id, merchant_instance_id: r.merchant_instance_id })],
  );
  await audit(db, actor, "approve_secondary_billing_refund", "billing_refund", r.id, {
    merchant_instance_id: r.merchant_instance_id,
    reason: input.reason,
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

export async function openOrUpdateSecondaryBillingDispute(
  db: DB,
  actor: Actor | null,
  paymentIntentId: string,
  rawInput: unknown,
  merchantFromWebhook?: string | null,
) {
  if (actor) {
    await requireStaffPermission(db, actor, "finance.dispute");
  }
  const input = openDisputeSchema.parse(rawInput ?? {});
  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM billing_payment_intents WHERE id = $1`, [paymentIntentId]);
  await lock(db, `org:${pre.org_id}`);

  const intent = await one<{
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

  if (!["won", "warning_closed", "resolved_by_staff"].includes(input.state)) {
    await db.query(`UPDATE billing_statements SET state = 'disputed', updated_at = now() WHERE id = $1`, [intent.statement_id]);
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

export async function resolveSecondaryBillingDispute(
  db: DB,
  actor: Actor,
  disputeId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "finance.dispute");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = resolveDisputeSchema.parse(rawInput ?? {});

  const preDispute = (
    await db.query<{ org_id: string }>(`SELECT org_id FROM billing_disputes WHERE id = $1`, [disputeId])
  ).rows[0];
  guard(preDispute, "NOT_FOUND", `Billing dispute '${disputeId}' not found.`, 404);
  await lock(db, `org:${preDispute.org_id}`);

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
      `UPDATE order_blocks SET resolved_at = now() WHERE reason = 'payment_dispute' AND object_key = $1 AND resolved_at IS NULL`,
      [d.provider_dispute_id],
    );
    await db.query(
      `UPDATE billing_statements s
       SET state = CASE
             WHEN COALESCE((SELECT SUM(br.amount_cents) FROM billing_refunds br WHERE br.statement_id = s.id AND br.state = 'succeeded'), 0) >= s.total_cents
               THEN 'refunded'
             WHEN COALESCE((SELECT SUM(br.amount_cents) FROM billing_refunds br WHERE br.statement_id = s.id AND br.state = 'succeeded'), 0) > 0
               THEN 'partially_refunded'
             ELSE 'paid'
           END,
           updated_at = now()
       WHERE s.id = $1 AND s.state = 'disputed'`,
      [d.statement_id],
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
       WHERE bpa.payment_intent_id = $1 AND bpa.obligation_id = o.id AND o.state = 'disputed'`,
      [d.payment_intent_id],
    );
    const disputeObIds = (
      await db.query<{ obligation_id: string }>(
        `SELECT obligation_id FROM billing_payment_allocations WHERE payment_intent_id = $1`,
        [d.payment_intent_id],
      )
    ).rows.map((r) => r.obligation_id);
    if (disputeObIds.length > 0) {
      const { syncOutboundDispatchBatchReleaseFromObligations } = await import("./outbound-packing");
      await syncOutboundDispatchBatchReleaseFromObligations(db, disputeObIds);
    }
  }
  await audit(db, actor, "resolve_secondary_billing_dispute", "billing_dispute", d.id, {
    decision: input.decision,
    reason: input.reason,
  });
  return updated;
}

// ---------- 4. Stripe Webhook Delegation Hook ----------

export async function reconcileStripeSecondaryBillingWebhook(
  db: DB,
  e: Stripe.Event,
  merchantInstanceId?: string | null,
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

    const row = (
      await db.query<{
        id: string;
        merchant_instance_id: string;
        amount_cents: number;
        currency: string;
      }>(`SELECT id, merchant_instance_id, amount_cents, currency FROM billing_payment_intents WHERE id = $1`, [
        billingIntentId,
      ])
    ).rows[0];
    if (!row) return { handled: false };

    if (
      (merchantInstanceId && row.merchant_instance_id !== merchantInstanceId) ||
      (s.metadata?.merchant_instance_id && s.metadata.merchant_instance_id !== row.merchant_instance_id)
    ) {
      throw new Error("MERCHANT_INSTANCE_MISMATCH_WEBHOOK");
    }

    if ((e.type === "checkout.session.completed" || e.type === "checkout.session.async_payment_succeeded") && s.payment_status === "paid") {
      if (s.amount_total !== row.amount_cents || s.currency?.toUpperCase() !== row.currency) {
        const intentFull = await one<{ org_id: string; statement_id: string }>(
          db,
          `SELECT org_id, statement_id FROM billing_payment_intents WHERE id = $1`,
          [row.id],
        );
        await db.query(
          `INSERT INTO tickets (id, public_no, org_id, category, subject, details)
           VALUES ($1, $2, $3, 'payment_refund', 'Reconcile secondary billing amount or currency mismatch', $4::jsonb)`,
          [
            uuid(),
            code("PAY-"),
            intentFull.org_id,
            canonicalJson({
              payment_intent_id: row.id,
              statement_id: intentFull.statement_id,
              expected_cents: row.amount_cents,
              actual_cents: s.amount_total ?? null,
              currency: s.currency ?? null,
              event_id: e.id,
            }),
          ],
        );
        await audit(db, null, "payment_amount_mismatch", "payments", row.id, {
          event_id: e.id,
          expected_cents: row.amount_cents,
          actual_cents: s.amount_total ?? null,
        });
        return { handled: true, result: { mismatch: "amount" } };
      }
      const pi = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id ?? null;
      const res = await settleSecondaryBillingIntent(db, {
        paymentIntentId: row.id,
        providerRef: s.id,
        providerPaymentIntentId: pi,
        confirmedByServerWebhookOrFinance: true,
        confirmedAtSec: e.created,
        details: { event_id: e.id, payment_intent: pi },
      });
      return { handled: true, result: res };
    }
    const nextState =
      e.type === "checkout.session.expired"
        ? "canceled"
        : e.type === "checkout.session.async_payment_failed"
          ? "failed"
          : "processing";
    await db.query(
      `UPDATE billing_payment_intents SET state = $2, provider_ref = $3, updated_at = now()
       WHERE id = $1 AND state IN ('requires_payment', 'processing')`,
      [row.id, nextState, s.id],
    );
    return { handled: true, result: { state: nextState } };
  }

  if (e.type === "refund.created" || e.type === "refund.updated" || e.type === "refund.failed") {
    const refund = e.data.object as Stripe.Refund;
    const pi = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
    if (!pi) return { handled: false };
    const bIntent = (
      await db.query<{
        id: string;
        statement_id: string;
        org_id: string;
        merchant_instance_id: string;
        currency: string;
        amount_cents: number;
      }>(
        `SELECT id, statement_id, org_id, merchant_instance_id, currency, amount_cents
         FROM billing_payment_intents WHERE provider_payment_intent_id = $1`,
        [pi],
      )
    ).rows[0];
    if (!bIntent) return { handled: false };
    if (merchantInstanceId && bIntent.merchant_instance_id !== merchantInstanceId) {
      throw new Error("MERCHANT_INSTANCE_MISMATCH_WEBHOOK");
    }
    const nextState = stripeBillingRefundState(refund.status);
    if (!nextState) return { handled: true };
    const existingRef = (
      await db.query<{ id: string; state: string; provider_ref: string | null; amount_cents: number }>(
        `SELECT id, state, provider_ref, amount_cents
         FROM billing_refunds
         WHERE provider_ref = $1 OR (payment_intent_id = $2 AND id::text = $3)
         ORDER BY (provider_ref = $1) DESC NULLS LAST LIMIT 1 FOR UPDATE`,
        [refund.id, bIntent.id, refund.metadata?.billing_refund_id ?? ""],
      )
    ).rows[0];
    if (existingRef) {
      if (existingRef.state === "succeeded" && nextState === "succeeded" && existingRef.provider_ref === refund.id &&
          refund.amount === existingRef.amount_cents && refund.currency?.toUpperCase() === bIntent.currency) {
        await db.query("UPDATE billing_refunds SET succeeded_at = least(succeeded_at, to_timestamp($2)) WHERE id = $1 AND $2::double precision > 0",
          [existingRef.id, e.created ?? null]);
      }
      if (existingRef.state === "succeeded" || existingRef.state === "failed" || existingRef.state === nextState) {
        return { handled: true, result: { refund_id: existingRef.id, state: existingRef.state } };
      }
      const outcome = await applySecondaryRefundOutcome(
        db,
        existingRef.id,
        bIntent.id,
        bIntent.statement_id,
        nextState,
        refund.id,
        bIntent.merchant_instance_id,
        existingRef.amount_cents,
        e.created,
      );
      return { handled: true, result: outcome };
    }
    return { handled: true };
  }

  if (e.type === "charge.dispute.created" || e.type === "charge.dispute.updated" || e.type === "charge.dispute.closed") {
    const dispute = e.data.object as Stripe.Dispute;
    const pi = typeof dispute.payment_intent === "string" ? dispute.payment_intent : dispute.payment_intent?.id;
    if (!pi) return { handled: false };
    const intent = (
      await db.query<{ id: string }>(`SELECT id FROM billing_payment_intents WHERE provider_payment_intent_id = $1`, [pi])
    ).rows[0];
    if (!intent) return { handled: false };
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
    await db.query(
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
    statements,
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
      `SELECT o.*, m.instance_code, ord.public_no AS order_public_no
       FROM receivable_obligations o
       LEFT JOIN merchant_instances m ON m.id = o.merchant_instance_id
       LEFT JOIN orders ord ON ord.id = o.order_id
       WHERE ($1::uuid IS NULL OR o.org_id = $1)
       ORDER BY o.created_at DESC LIMIT 200`,
      [orgId ?? null],
    )
  ).rows;
  const statements = (
    await db.query(
      `SELECT s.*, m.instance_code
       FROM billing_statements s
       JOIN merchant_instances m ON m.id = s.merchant_instance_id
       WHERE ($1::uuid IS NULL OR s.org_id = $1)
       ORDER BY s.created_at DESC LIMIT 100`,
      [orgId ?? null],
    )
  ).rows;
  return { obligations, statements };
}

export async function listStaffSecondaryRefundsAndDisputes(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "finance.read_receivables");
  const refunds = (
    await db.query(
      `SELECT r.*, m.instance_code, s.statement_no
       FROM billing_refunds r
       JOIN merchant_instances m ON m.id = r.merchant_instance_id
       JOIN billing_statements s ON s.id = r.statement_id
       ORDER BY r.created_at DESC LIMIT 150`,
    )
  ).rows;
  const disputes = (
    await db.query(
      `SELECT d.*, m.instance_code, s.statement_no
       FROM billing_disputes d
       JOIN merchant_instances m ON m.id = d.merchant_instance_id
       JOIN billing_statements s ON s.id = d.statement_id
       ORDER BY d.created_at DESC LIMIT 100`,
    )
  ).rows;
  return { refunds, disputes };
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
         SELECT p.merchant_instance_id, p.currency,
                COALESCE(SUM(p.amount_cents) FILTER (WHERE p.state IN ('succeeded','partially_refunded','refunded')), 0)::bigint AS legacy_gross_cents,
                COALESCE(SUM(ps.fee_minor), 0)::bigint AS gateway_fee_cents,
                COALESCE(SUM(ps.net_minor), 0)::bigint AS settled_net_cents
         FROM payments p
         LEFT JOIN payment_settlements ps ON ps.payment_id = p.id
         WHERE p.merchant_instance_id IS NOT NULL
         GROUP BY p.merchant_instance_id, p.currency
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
              COALESCE(lp.gateway_fee_cents, 0)::int AS gateway_fee_cents,
              COALESCE(lp.settled_net_cents, 0)::int AS settled_cash_net_cents,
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
