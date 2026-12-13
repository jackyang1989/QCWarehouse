import { z } from "zod";
import { type DB } from "../db";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import { Problem, audit, event, guard, lock, one, organization, revision, role, uuid, type Actor } from "./common";
import { assertWarehouseAccess } from "./label-templates";
import { cancelOrder } from "./operations";
import { verifiedOnSiteSql } from "./customer-shipment-read";
import { openStorageLedgers } from "./ordinary-storage";
import { requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import { itemHandlingHoldSql, itemQuarantineSql } from "./storage";
import {
  POST_CLOSURE_EVENT_KINDS,
  REOPENED_SCOPES,
  recordPostClosureEventInternal,
  type PostClosureEventKind,
  type ReopenedScope,
} from "./post-closure-events";
import { invalidatePaymentLinksAndRemindersForStatement } from "./unified-receivables";

export { POST_CLOSURE_EVENT_KINDS, REOPENED_SCOPES, recordPostClosureEventInternal };
export type { PostClosureEventKind, ReopenedScope };

export const CLOSURE_MODES = [
  "normal_complete",
  "legal_cancelled",
  "partial_completed",
  "reclosed_after_event",
] as const;
export type ClosureMode = (typeof CLOSURE_MODES)[number];

export type ClosureBlocker = {
  code: string;
  dimension:
    | "inspection"
    | "physical_custody"
    | "golden_custody"
    | "shipment"
    | "financial"
    | "blocks_and_after_sales";
  message: string;
  detail?: Record<string, unknown>;
};

export const closeOrderSchema = z.object({
  revision: z.number().int().min(1).optional(),
  note: z.string().trim().max(600).optional(),
});

export const openPostClosureEventSchema = z.object({
  event_kind: z.enum(POST_CLOSURE_EVENT_KINDS),
  affected_dimensions: z
    .array(z.enum(["inspection", "physical_custody", "golden_custody", "shipment", "financial", "after_sales"]))
    .min(1)
    .max(6)
    .optional(),
  source_entity_type: z.string().trim().min(2).max(64).default("order_after_sales"),
  source_entity_id: z.string().uuid().optional(),
  reopened_scope: z.enum(REOPENED_SCOPES).default("after_sales_only"),
  summary: z.string().trim().min(2).max(600),
});

export const resolvePostClosureEventSchema = z.object({
  resolution_note: z.string().trim().min(2).max(600),
  authorize_custody_retention: z.boolean().optional(),
});

export const declineScopeRevisionSchema = z.object({
  revision: z.number().int().min(1).optional(),
  scope_revision_id: z.string().uuid().optional(),
  exit_action: z.enum(["continue_original_scope", "cancel_order"]),
  reason: z.string().trim().min(2).max(600),
});

export const updateOrderClosurePolicySchema = z.object({
  auto_close_enabled: z.boolean().optional(),
  allow_manual_close: z.boolean().optional(),
  allow_hard_gate_bypass: z
    .boolean()
    .refine((v) => v === false, "Hard six-dimension closure gates can NEVER be bypassed.")
    .optional(),
  unarrived_cancel_reminder_days: z.number().int().min(1).max(180).optional(),
  scope_decline_expiry_days: z.number().int().min(1).max(90).optional(),
  note: z.string().trim().max(500).optional(),
});

export const consumeOrSubstituteConsumableSchema = z.object({
  mode: z.enum(["consume", "substitute", "restock"]),
  quantity: z.number().int().min(1).max(100_000),
  substitute_consumable_id: z.string().uuid().optional(),
  reference_id: z.string().trim().max(120).optional(),
  note: z.string().trim().min(2).max(300),
});

const TERMINAL_ORDER_CLOSABLE_STATES = new Set(["report_ready", "action_pending", "closed"]);

export async function evaluateOrderSixDimensionClosure(
  db: DB,
  orderId: string,
  opts?: { lockOrder?: boolean },
) {
  const lockSql = opts?.lockOrder ? " FOR UPDATE" : "";
  const order = (
    await db.query<{
      id: string;
      public_no: string;
      org_id: string;
      state: string;
      revision: number;
      paid_at: string | null;
      closed_at: string | null;
      report_published_at: string | null;
    }>(
      `SELECT id, public_no, org_id, state, revision, paid_at::text, closed_at::text, report_published_at::text
       FROM orders
       WHERE id = $1${lockSql}`,
      [orderId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", `Order '${orderId}' not found.`, 404);

  const blockers: ClosureBlocker[] = [];
  const pushBlocker = (b: ClosureBlocker) => {
    blockers.push(b);
  };

  // --- Dimension 1: Inspection & Scope ---
  const openTasks = (
    await db.query<{ id: string; state: string }>(
      `SELECT it.id, it.state
       FROM inspection_tasks it
       JOIN order_lines ol ON ol.id = it.order_line_id
       WHERE ol.order_id = $1 AND it.state NOT IN ('QA_APPROVED', 'VOID')`,
      [orderId],
    )
  ).rows;
  const openCorrections = (
    await db.query<{ id: string; case_code: string; status: string }>(
      `SELECT id, case_code, status
       FROM report_correction_cases
       WHERE order_id = $1 AND status NOT IN ('superseded', 'closed_with_limitations')`,
      [orderId],
    )
  ).rows;
  const openInstructions = (
    await db.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM order_inspection_instructions
       WHERE order_id = $1 AND status IN ('requested', 'clarification', 'assessed', 'awaiting_acceptance', 'awaiting_payment')`,
      [orderId],
    )
  ).rows;
  const openScopeRevisions = (
    await db.query<{ id: string; revision: number; adjustment_cents: number }>(
      `SELECT id, revision, adjustment_cents
       FROM scope_revisions
       WHERE order_id = $1 AND accepted_at IS NULL AND declined_at IS NULL`,
      [orderId],
    )
  ).rows;

  const isLegallyCancelled = order.state === "cancelled";
  if (!isLegallyCancelled && !TERMINAL_ORDER_CLOSABLE_STATES.has(order.state)) {
    pushBlocker({
      code: "ORDER_CLOSE_UNAVAILABLE",
      dimension: "inspection",
      message: "Only orders with published reports (or legally cancelled orders) can be closed.",
      detail: { order_state: order.state },
    });
  }
  if (openTasks.length > 0) {
    pushBlocker({
      code: "INSPECTION_INCOMPLETE",
      dimension: "inspection",
      message: `${openTasks.length} inspection task(s) are not yet QA_APPROVED or VOID.`,
      detail: { task_ids: openTasks.map((t) => t.id) },
    });
  }
  if (openCorrections.length > 0) {
    pushBlocker({
      code: "OPEN_REPORT_CORRECTION",
      dimension: "inspection",
      message: `Order has ${openCorrections.length} open post-publish report correction case(s).`,
      detail: { case_codes: openCorrections.map((c) => c.case_code) },
    });
  }
  if (openScopeRevisions.length > 0) {
    pushBlocker({
      code: "OPEN_SCOPE_REVISION",
      dimension: "inspection",
      message: "Order has an unresolved scope revision proposal awaiting acceptance or decline exit.",
      detail: { scope_revision_ids: openScopeRevisions.map((s) => s.id) },
    });
  }
  if (openInstructions.length > 0) {
    pushBlocker({
      code: "OPEN_INSTRUCTION_REQUEST",
      dimension: "inspection",
      message: "Order has active custom instruction assessment/payment requests awaiting resolution.",
      detail: { instruction_ids: openInstructions.map((i) => i.id) },
    });
  }

  // --- Dimension 2 & 3: Physical Custody & Independent Golden Sample Transfer ---
  const linkedItems = (
    await db.query<{
      item_id: string;
      code: string;
      custody_state: string;
      location_id: string | null;
      quarantined: boolean;
      hold_reason: string | null;
    }>(
      `SELECT DISTINCT w.id AS item_id, w.code, w.custody_state, w.location_id,
              (${itemQuarantineSql}) AS quarantined,
              (${itemHandlingHoldSql}) AS hold_reason
       FROM order_lines ol
       JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
       JOIN warehouse_items w ON w.id = l.item_id
       WHERE ol.order_id = $1`,
      [orderId],
    )
  ).rows;
  const allItemIds = linkedItems.map((it) => it.item_id);

  const goldenRows = allItemIds.length
    ? (
        await db.query<{
          id: string;
          benchmark_code: string;
          item_id: string;
          state: string;
          qa_approved_by: string | null;
          sealed_at: string | null;
          custody_contract_id: string | null;
          custody_expires_at: string | null;
        }>(
          `SELECT id, benchmark_code, item_id, state, qa_approved_by, sealed_at::text, custody_contract_id, expires_at::text AS custody_expires_at
           FROM golden_sample_benchmarks
           WHERE item_id = ANY($1::uuid[])
             AND state <> 'retired'`,
          [allItemIds],
        )
      ).rows
    : [];

  const transferredGoldenItemIds = new Set(
    goldenRows
      .filter(
        (g) =>
          Boolean(g.qa_approved_by) &&
          Boolean(g.sealed_at) &&
          Boolean(g.custody_contract_id?.trim()) &&
          ["active", "frozen", "expired"].includes(g.state),
      )
      .map((g) => g.item_id),
  );
  const incompleteGoldenBenchmarks = goldenRows.filter((g) =>
    ["candidate", "qa_approved", "sealed", "contract_pending_payment"].includes(g.state),
  );
  const transferredGoldenBenchmarks = goldenRows.filter((g) => transferredGoldenItemIds.has(g.item_id));

  const ordinaryItemsInStorage = linkedItems.filter(
    (it) =>
      ["received", "stored"].includes(it.custody_state) &&
      !transferredGoldenItemIds.has(it.item_id),
  );

  if (ordinaryItemsInStorage.length > 0) {
    pushBlocker({
      code: "ITEMS_STILL_IN_STORAGE",
      dimension: "physical_custody",
      message: "Cannot close an order while physical samples remain in warehouse storage.",
      detail: {
        item_ids: ordinaryItemsInStorage.map((it) => it.item_id),
        item_codes: ordinaryItemsInStorage.map((it) => it.code),
      },
    });
  }
  if (incompleteGoldenBenchmarks.length > 0) {
    pushBlocker({
      code: "GOLDEN_BENCHMARK_TRANSFER_INCOMPLETE",
      dimension: "golden_custody",
      message: "Pending Golden Sample benchmarks must be QA-approved and vault-sealed before transferring independent custody.",
      detail: { benchmark_codes: incompleteGoldenBenchmarks.map((g) => g.benchmark_code) },
    });
  }

  const openDisposals = allItemIds.length
    ? (
        await db.query<{ id: string; state: string }>(
          `SELECT DISTINCT dc.id, dc.state
           FROM disposal_cases dc
           JOIN disposal_items di ON di.case_id = dc.id
           WHERE di.item_id = ANY($1::uuid[])
             AND dc.state NOT IN ('executed', 'rejected', 'cancelled')`,
          [allItemIds],
        )
      ).rows
    : [];
  const openIncidents = allItemIds.length
    ? (
        await db.query<{ id: string; state: string }>(
          `SELECT id, state FROM incident_cases WHERE item_id = ANY($1::uuid[]) AND state NOT IN ('resolved', 'closed', 'rejected')`,
          [allItemIds],
        )
      ).rows
    : [];
  const heldOrdinaryItems = linkedItems.filter(
    (it) => !transferredGoldenItemIds.has(it.item_id) && (it.quarantined || it.hold_reason !== null),
  );
  const openRecExceptions = (
    await db.query<{ id: string }>(
      `SELECT id
       FROM receiving_exceptions
       WHERE status IN ('open', 'waiting_customer', 'quarantined')
         AND (
           order_id = $1
           OR (cardinality($2::uuid[]) > 0 AND item_id = ANY($2::uuid[]))
           OR package_id IN (
             SELECT DISTINCT package_id FROM warehouse_items WHERE cardinality($2::uuid[]) > 0 AND id = ANY($2::uuid[])
             UNION
             SELECT p.id FROM packages p JOIN advice_orders ao ON ao.advice_id = p.advice_id WHERE ao.order_id = $1
           )
         )`,
      [orderId, allItemIds],
    )
  ).rows;
  const openTaskExceptions = (
    await db.query<{ id: string }>(
      `SELECT id FROM inspection_task_exceptions WHERE order_id = $1 AND status IN ('open', 'escalated')`,
      [orderId],
    )
  ).rows;

  if (
    openDisposals.length > 0 ||
    openIncidents.length > 0 ||
    heldOrdinaryItems.length > 0 ||
    openRecExceptions.length > 0 ||
    openTaskExceptions.length > 0
  ) {
    pushBlocker({
      code: "PHYSICAL_EXCEPTION_OPEN",
      dimension: "physical_custody",
      message: "Unresolved disposal cases, warehouse incidents, holds, or exceptions block order closure.",
      detail: {
        open_disposal_count: openDisposals.length,
        open_incident_count: openIncidents.length,
        held_item_count: heldOrdinaryItems.length,
        open_receiving_exception_count: openRecExceptions.length,
        open_task_exception_count: openTaskExceptions.length,
      },
    });
  }

  // --- Dimension 4: Shipment & Handover ---
  const relatedBatches = allItemIds.length
    ? (
        await db.query<{
          batch_id: string;
          batch_state: string;
          unreleased_count: number;
          pre_handover_carton_count: number;
        }>(
          `SELECT db.id AS batch_id,
                  db.state AS batch_state,
                  (SELECT count(*)::int FROM dispatch_batch_items dbi2
                   WHERE dbi2.batch_id = db.id AND dbi2.item_id = ANY($1::uuid[]) AND dbi2.released_at IS NULL) AS unreleased_count,
                  (SELECT count(*)::int
                   FROM outbound_pick_pack_jobs j
                   JOIN outbound_pick_pack_cartons c ON c.job_id = j.id AND c.status <> 'voided'
                   LEFT JOIN outbound_carton_dispatches d ON d.carton_id = c.id
                   WHERE j.dispatch_batch_id = db.id
                     AND j.status NOT IN ('cancelled', 'superseded')
                     AND (c.item_ids && $1::uuid[])
                     AND COALESCE(d.dispatch_state, 'ready_to_book') NOT IN ('handed_over', 'return_received', 'booking_cancelled')) AS pre_handover_carton_count
           FROM dispatch_batches db
           WHERE EXISTS (
             SELECT 1 FROM dispatch_batch_items dbi WHERE dbi.batch_id = db.id AND dbi.item_id = ANY($1::uuid[])
           )
           AND db.state NOT IN ('cancelled', 'superseded', 'completed')`,
          [allItemIds],
        )
      ).rows
    : [];

  const incompleteShipmentBatches = relatedBatches.filter(
    (b) => b.unreleased_count > 0 || b.pre_handover_carton_count > 0,
  );
  if (incompleteShipmentBatches.length > 0) {
    pushBlocker({
      code: "SHIPMENT_HANDOVER_INCOMPLETE",
      dimension: "shipment",
      message: "Packing, quoting, waybill registration, or payment does not complete dispatch; cartons must be physically handed over.",
      detail: { batch_ids: incompleteShipmentBatches.map((b) => b.batch_id) },
    });
  }

  const activeShipments = allItemIds.length
    ? (
        await db.query<{ id: string; state: string; carrier_code: string | null; tracking_norm: string | null }>(
          `SELECT DISTINCT s.id, s.state, s.carrier_code, s.tracking_norm
           FROM shipments s
           JOIN shipment_items si ON si.shipment_id = s.id
           WHERE si.item_id = ANY($1::uuid[]) AND s.state = 'shipped'
             AND NOT ${verifiedOnSiteSql("s", "$2")}`,
          [allItemIds, order.org_id],
        )
      ).rows
    : [];

  // --- Dimension 5: Financial Obligations, Disputes & Refunds ---
  const batchIds = allItemIds.length
    ? (
        await db.query<{ batch_id: string }>(
          `SELECT DISTINCT batch_id FROM dispatch_batch_items WHERE item_id = ANY($1::uuid[])`,
          [allItemIds],
        )
      ).rows.map((r) => r.batch_id)
    : [];

  const unpaidLegacyCharges = (
    await db.query<{ id: string; purpose: string; amount_cents: number }>(
      `SELECT c.id, c.purpose, c.amount_cents
       FROM charge_items c
       LEFT JOIN inspection_quotes iq ON iq.id = c.inspection_quote_id
       LEFT JOIN dispatch_quote_versions dq ON dq.id = c.dispatch_quote_id
       LEFT JOIN dispatch_batches db ON db.id = dq.batch_id
       LEFT JOIN storage_quotes sq ON sq.id = c.storage_quote_id
       LEFT JOIN disposition_requests dr ON dr.id = sq.disposition_id
       WHERE c.voided_at IS NULL
         AND c.applied_payment_id IS NULL
         AND c.free_authorization IS NULL
         AND (
           (iq.order_id = $1 AND ($2::timestamptz IS NULL OR c.scope_revision_id IS NOT NULL))
           OR (dq.batch_id = ANY($3::uuid[]) AND db.state NOT IN ('cancelled', 'superseded')
               AND dq.revision = (SELECT max(revision) FROM dispatch_quote_versions WHERE batch_id = dq.batch_id))
           OR (dr.item_id = ANY($4::uuid[]) AND dr.state = 'requested')
         )`,
      [orderId, order.paid_at, batchIds, allItemIds],
    )
  ).rows;

  const unsettledReceivables = (
    await db.query<{
      id: string;
      purpose: string;
      state: string;
      amount_cents: number;
      currency: string;
      source_ref_type: string;
      source_ref_id: string;
    }>(
      `SELECT ro.id, ro.purpose, ro.state, ro.amount_cents, ro.currency, ro.source_ref_type, ro.source_ref_id
       FROM receivable_obligations ro
       WHERE ro.voided_at IS NULL
         AND ro.state NOT IN ('paid', 'cancelled', 'superseded', 'refunded', 'partially_refunded')
         AND (
           ro.order_id = $1
           OR (cardinality($2::uuid[]) > 0 AND ro.warehouse_item_id = ANY($2::uuid[]))
           OR (cardinality($3::uuid[]) > 0 AND ro.dispatch_batch_id = ANY($3::uuid[]))
         )
         AND NOT (
           ro.purpose = 'reference_renewal'
           AND ro.state IN ('estimated', 'pending_confirmation', 'open')
           AND EXISTS (
             SELECT 1 FROM golden_sample_benchmarks g
             WHERE (
               g.id::text = ro.source_ref_id
               OR (ro.warehouse_item_id IS NOT NULL AND g.item_id = ro.warehouse_item_id)
             )
               AND g.qa_approved_by IS NOT NULL
               AND g.sealed_at IS NOT NULL
               AND NULLIF(trim(COALESCE(g.custody_contract_id, '')), '') IS NOT NULL
               AND g.state IN ('active', 'frozen', 'expired')
           )
         )`,
      [orderId, allItemIds, batchIds],
    )
  ).rows;

  const ordinaryNonGoldenItemIds = linkedItems
    .filter((it) => !transferredGoldenItemIds.has(it.item_id))
    .map((it) => it.item_id);
  const storageLedgers = ordinaryNonGoldenItemIds.length
    ? await openStorageLedgers(db, { orgId: order.org_id, itemIds: ordinaryNonGoldenItemIds })
    : [];
  const storageReviewCount = storageLedgers.filter((entry) => entry.review).length;
  if (storageReviewCount) {
    pushBlocker({
      code: "STORAGE_LEDGER_REVIEW_REQUIRED",
      dimension: "financial",
      message: "Verify the original storage periods and adjustment records before closing this order.",
      detail: { pending_review_count: storageReviewCount },
    });
  }
  const unbilledAccruals = storageLedgers
    .filter((entry) => !entry.review && entry.net_cents > 0)
    .map((entry) => ({ warehouse_item_id: entry.warehouse_item_id, unbilled_cents: entry.net_cents }));

  const disputedReceivables = unsettledReceivables.filter((r) => r.state === "disputed");
  const openBillingDisputes = (
    await db.query<{ id: string; provider_dispute_id: string; state: string }>(
      `SELECT DISTINCT bd.id, bd.provider_dispute_id, bd.state
       FROM billing_disputes bd
       JOIN billing_payment_allocations bpa ON bpa.payment_intent_id = bd.payment_intent_id
       JOIN receivable_obligations ro ON ro.id = bpa.obligation_id
       WHERE bd.state NOT IN ('won', 'warning_closed', 'resolved_by_staff')
         AND (
           ro.order_id = $1
           OR (cardinality($2::uuid[]) > 0 AND ro.warehouse_item_id = ANY($2::uuid[]))
           OR (cardinality($3::uuid[]) > 0 AND ro.dispatch_batch_id = ANY($3::uuid[]))
         )`,
      [orderId, allItemIds, batchIds],
    )
  ).rows;
  const openLegacyDisputes = (
    await db.query<{ provider_id: string; state: string }>(
      `SELECT DISTINCT pd.provider_id, pd.state
       FROM payment_disputes pd
       JOIN payments p ON p.id = pd.payment_id
       JOIN charge_items c ON c.id = p.charge_item_id
       LEFT JOIN inspection_quotes iq ON iq.id = c.inspection_quote_id
       LEFT JOIN dispatch_quote_versions dq ON dq.id = c.dispatch_quote_id
       WHERE pd.state <> 'resolved_by_staff'
         AND (iq.order_id = $1 OR dq.batch_id = ANY($2::uuid[]))`,
      [orderId, batchIds],
    )
  ).rows;

  const pendingBillingRefunds = (
    await db.query<{ id: string; state: string }>(
      `SELECT DISTINCT br.id, br.state
       FROM billing_refunds br
       JOIN billing_refund_allocations bra ON bra.refund_id = br.id
       JOIN receivable_obligations ro ON ro.id = bra.obligation_id
       WHERE br.state IN ('requested', 'approved')
         AND (
           ro.order_id = $1
           OR (cardinality($2::uuid[]) > 0 AND ro.warehouse_item_id = ANY($2::uuid[]))
           OR (cardinality($3::uuid[]) > 0 AND ro.dispatch_batch_id = ANY($3::uuid[]))
         )`,
      [orderId, allItemIds, batchIds],
    )
  ).rows;
  const pendingLegacyRefunds = (
    await db.query<{ id: string; state: string }>(
      `SELECT DISTINCT r.id, r.state
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
       JOIN charge_items c ON c.id = p.charge_item_id
       LEFT JOIN inspection_quotes iq ON iq.id = c.inspection_quote_id
       LEFT JOIN dispatch_quote_versions dq ON dq.id = c.dispatch_quote_id
       WHERE r.state IN ('requested', 'approved')
         AND (iq.order_id = $1 OR dq.batch_id = ANY($2::uuid[]))`,
      [orderId, batchIds],
    )
  ).rows;

  const processingBillingIntents = (
    await db.query<{ id: string }>(
      `SELECT DISTINCT bpi.id
       FROM billing_payment_intents bpi
       JOIN billing_statement_items bsi ON bsi.statement_id = bpi.statement_id AND bsi.is_active = true
       JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
       WHERE bpi.state = 'processing'
         AND (
           ro.order_id = $1
           OR (cardinality($2::uuid[]) > 0 AND ro.warehouse_item_id = ANY($2::uuid[]))
           OR (cardinality($3::uuid[]) > 0 AND ro.dispatch_batch_id = ANY($3::uuid[]))
         )`,
      [orderId, allItemIds, batchIds],
    )
  ).rows;

  if (disputedReceivables.length > 0 || openBillingDisputes.length > 0 || openLegacyDisputes.length > 0) {
    pushBlocker({
      code: "ACTIVE_DISPUTE_BLOCKS_CLOSURE",
      dimension: "financial",
      message: "Unresolved payment disputes or chargebacks block order closure.",
      detail: {
        disputed_receivables: disputedReceivables.map((d) => d.id),
        open_billing_disputes: openBillingDisputes.map((d) => d.provider_dispute_id),
        open_legacy_disputes: openLegacyDisputes.map((d) => d.provider_id),
      },
    });
  }
  if (pendingBillingRefunds.length > 0 || pendingLegacyRefunds.length > 0) {
    pushBlocker({
      code: "PENDING_REFUND_BLOCKS_CLOSURE",
      dimension: "financial",
      message: "Pending or approved-not-yet-executed refunds block order closure.",
      detail: {
        pending_billing_refunds: pendingBillingRefunds.map((r) => r.id),
        pending_legacy_refunds: pendingLegacyRefunds.map((r) => r.id),
      },
    });
  }
  if (processingBillingIntents.length > 0) {
    pushBlocker({
      code: "PAYMENT_IN_PROGRESS_BLOCKS_CLOSURE",
      dimension: "financial",
      message: "Payment checkout or settlement is currently processing; wait for provider confirmation before closing.",
      detail: { processing_intent_ids: processingBillingIntents.map((p) => p.id) },
    });
  }
  const nonDisputedUnpaid = unsettledReceivables.filter((r) => r.state !== "disputed");
  if (unpaidLegacyCharges.length > 0 || nonDisputedUnpaid.length > 0 || unbilledAccruals.length > 0) {
    pushBlocker({
      code: "UNSETTLED_ORDER_OBLIGATIONS",
      dimension: "financial",
      message: "Unpaid receivables, charges, or unbilled overdue storage accruals block order closure.",
      detail: {
        unpaid_legacy_charges: unpaidLegacyCharges.map((c) => c.id),
        unsettled_receivables: nonDisputedUnpaid.map((r) => ({ id: r.id, purpose: r.purpose, state: r.state })),
        unbilled_storage_accruals: unbilledAccruals,
      },
    });
  }

  // --- Dimension 6: Order Blocks, Post-Closure Events & After-Sales Tickets ---
  const openBlocks = (
    await db.query<{ id: string; reason: string }>(
      `SELECT id, reason FROM order_blocks WHERE order_id = $1 AND resolved_at IS NULL`,
      [orderId],
    )
  ).rows;
  if (openBlocks.length > 0) {
    pushBlocker({
      code: "ORDER_BLOCKED",
      dimension: "blocks_and_after_sales",
      message: "Resolve all active order blocks before closing.",
      detail: { reasons: openBlocks.map((b) => b.reason) },
    });
  }

  const openPostClosureEvents = (
    await db.query<{
      id: string;
      event_kind: string;
      status: string;
      reopened_scope: string;
      summary: string;
      created_at: string;
    }>(
      `SELECT id, event_kind, status, reopened_scope, summary, created_at::text
       FROM order_post_closure_events
       WHERE order_id = $1 AND status <> 'resolved'
       ORDER BY created_at DESC`,
      [orderId],
    )
  ).rows;
  if (openPostClosureEvents.length > 0) {
    pushBlocker({
      code: "OPEN_POST_CLOSURE_EVENT",
      dimension: "blocks_and_after_sales",
      message: "Unresolved post-closure return, dispute, or after-sales events must be resolved before re-closing.",
      detail: { events: openPostClosureEvents },
    });
  }

  const openAfterSalesTickets = (
    await db.query<{ id: string; public_no: string; category: string; state: string }>(
      `SELECT id, public_no, category, state
       FROM tickets
       WHERE order_id = $1
         AND state NOT IN ('resolved', 'closed')
         AND category IN ('payment_refund', 'measurement_dispute', 'damage_or_loss', 'delivery_issue', 'tracking_exception', 'disposal', 'recovery')`,
      [orderId],
    )
  ).rows;
  if (openAfterSalesTickets.length > 0) {
    pushBlocker({
      code: "OPEN_AFTER_SALES_TICKET",
      dimension: "blocks_and_after_sales",
      message: "Open refund or after-sales tickets must be resolved before closing the order.",
      detail: { ticket_numbers: openAfterSalesTickets.map((t) => t.public_no) },
    });
  }

  const existingClosureCount = (
    await one<{ cnt: number }>(db, `SELECT count(*)::int AS cnt FROM order_closure_records WHERE order_id = $1`, [orderId])
  ).cnt;

  const closureMode: ClosureMode = isLegallyCancelled
    ? "legal_cancelled"
    : existingClosureCount > 0
      ? "reclosed_after_event"
      : blockers.length === 0 && transferredGoldenBenchmarks.length > 0 && linkedItems.length > transferredGoldenBenchmarks.length
        ? "partial_completed"
        : "normal_complete";

  const PRIORITY_ORDER: Record<string, number> = {
    ORDER_CLOSE_UNAVAILABLE: 1,
    ORDER_BLOCKED: 2,
    ITEMS_STILL_IN_STORAGE: 3,
    GOLDEN_BENCHMARK_TRANSFER_INCOMPLETE: 4,
    SHIPMENT_HANDOVER_INCOMPLETE: 5,
    ACTIVE_DISPUTE_BLOCKS_CLOSURE: 6,
    PENDING_REFUND_BLOCKS_CLOSURE: 7,
    PAYMENT_IN_PROGRESS_BLOCKS_CLOSURE: 8,
    STORAGE_LEDGER_REVIEW_REQUIRED: 9,
    UNSETTLED_ORDER_OBLIGATIONS: 9,
    INSPECTION_INCOMPLETE: 10,
    OPEN_REPORT_CORRECTION: 11,
    OPEN_SCOPE_REVISION: 12,
    OPEN_INSTRUCTION_REQUEST: 13,
    OPEN_POST_CLOSURE_EVENT: 14,
    OPEN_AFTER_SALES_TICKET: 15,
    PHYSICAL_EXCEPTION_OPEN: 16,
  };
  blockers.sort((a, b) => (PRIORITY_ORDER[a.code] ?? 99) - (PRIORITY_ORDER[b.code] ?? 99));

  const dimensions = {
    inspection: {
      passed:
        !blockers.some((b) => b.dimension === "inspection"),
      status: isLegallyCancelled ? "legally_cancelled" : openTasks.length ? "incomplete" : "complete",
      open_task_count: openTasks.length,
      open_correction_count: openCorrections.length,
      open_scope_revision_count: openScopeRevisions.length,
      open_instruction_count: openInstructions.length,
    },
    physical_custody: {
      passed: !blockers.some((b) => b.dimension === "physical_custody"),
      total_items: linkedItems.length,
      ordinary_in_storage_count: ordinaryItemsInStorage.length,
      transferred_golden_count: transferredGoldenItemIds.size,
      outbound_or_disposed_count: linkedItems.filter((it) => ["outbound", "disposed"].includes(it.custody_state)).length,
    },
    golden_custody: {
      passed: !blockers.some((b) => b.dimension === "golden_custody"),
      transferred_count: transferredGoldenBenchmarks.length,
      pending_transfer_count: incompleteGoldenBenchmarks.length,
    },
    shipment: {
      passed: !blockers.some((b) => b.dimension === "shipment"),
      incomplete_batch_count: incompleteShipmentBatches.length,
      in_transit_shipment_count: activeShipments.length,
    },
    financial: {
      passed: !blockers.some((b) => b.dimension === "financial"),
      storage_ledgers_pending_review: storageReviewCount,
      unpaid_legacy_count: unpaidLegacyCharges.length,
      unsettled_receivable_count: nonDisputedUnpaid.length,
      disputed_count: disputedReceivables.length + openBillingDisputes.length + openLegacyDisputes.length,
      pending_refund_count: pendingBillingRefunds.length + pendingLegacyRefunds.length,
    },
    blocks_and_after_sales: {
      passed: !blockers.some((b) => b.dimension === "blocks_and_after_sales"),
      open_block_count: openBlocks.length,
      open_post_closure_event_count: openPostClosureEvents.length,
      open_ticket_count: openAfterSalesTickets.length,
    },
  };

  return {
    eligible: blockers.length === 0,
    order,
    closure_mode: closureMode,
    dimensions,
    blockers,
    ongoing_obligations: {
      active_golden_benchmarks: transferredGoldenBenchmarks.map((g) => ({
        benchmark_id: g.id,
        benchmark_code: g.benchmark_code,
        item_id: g.item_id,
        state: g.state,
        custody_expires_at: g.custody_expires_at,
        independent_from_parent_order: true,
      })),
      active_shipments: activeShipments,
      in_storage_ordinary_items: ordinaryItemsInStorage.map((it) => ({
        item_id: it.item_id,
        code: it.code,
        custody_state: it.custody_state,
      })),
    },
  };
}

export async function getOrderClosurePrecheck(
  db: DB,
  actor: Actor,
  orderId: string,
  opts?: { staffOnly?: boolean },
) {
  if (opts?.staffOnly) {
    guard(actor.kind === "staff", "FORBIDDEN", "Staff access required.", 403);
  }
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    const orgId = organization(actor);
    const own = (await db.query(`SELECT id FROM orders WHERE id = $1 AND org_id = $2`, [orderId, orgId])).rows[0];
    guard(own, "NOT_FOUND", `Order '${orderId}' not found.`, 404);
  } else {
    await requireStaffPermission(db, actor, "orders.read");
  }

  const evalRes = await evaluateOrderSixDimensionClosure(db, orderId);
  const closureRecords = (
    await db.query<Record<string, unknown>>(
      `SELECT id, closure_sequence, closure_mode, policy_code, dimensions_snapshot,
              active_golden_benchmark_ids, closed_by, closed_at::text, note
       FROM order_closure_records
       WHERE order_id = $1
       ORDER BY closure_sequence DESC`,
      [orderId],
    )
  ).rows;
  const postClosureEvents = (
    await db.query<Record<string, unknown>>(
      `SELECT id, event_kind, affected_dimensions, source_entity_type, source_entity_id,
              status, reopened_scope, summary, resolution_note, original_closed_at::text,
              opened_by, resolved_by, resolved_at::text, created_at::text
       FROM order_post_closure_events
       WHERE order_id = $1
       ORDER BY created_at DESC`,
      [orderId],
    )
  ).rows;

  return {
    ...evalRes,
    closure_records: closureRecords,
    post_closure_events: postClosureEvents,
  };
}

export async function closeOrderWithSixDimensionGate(
  db: DB,
  actor: Actor,
  orderId: string,
  rawInput?: { revision?: number; note?: string },
) {
  role(actor, "warehouse_admin", "support", "super_admin", "finance");
  const parsed = closeOrderSchema.parse(rawInput ?? {});
  const initial = await one<{ org_id: string }>(db, `SELECT org_id FROM orders WHERE id = $1`, [orderId]);
  await lock(db, `org:${initial.org_id}`);

  const evalRes = await evaluateOrderSixDimensionClosure(db, orderId, { lockOrder: true });
  const o = evalRes.order;
  const policy = await one<{ allow_manual_close: boolean }>(
    db,
    `SELECT allow_manual_close FROM order_closure_policies WHERE policy_code = 'ORDER-CLOSURE-DEFAULT'`,
  );

  const latestRec = (
    await db.query<{ id: string; closure_mode: string; closed_at: string }>(
      `SELECT id, closure_mode, closed_at::text
       FROM order_closure_records
       WHERE order_id = $1
       ORDER BY closure_sequence DESC
       LIMIT 1`,
      [orderId],
    )
  ).rows[0];

  const newerResolvedEvents =
    latestRec?.closed_at
      ? (
          await one<{ cnt: number }>(
            db,
            `SELECT count(*)::int AS cnt
             FROM order_post_closure_events
             WHERE order_id = $1
               AND status = 'resolved'
               AND resolved_at > $2::timestamptz`,
            [orderId, latestRec.closed_at],
          )
        ).cnt
      : 0;

  // Idempotent replay if order is already closed (or legally cancelled + closed) cleanly with no newer resolved post-closure events
  if (
    (o.state === "closed" || (o.state === "cancelled" && latestRec?.closure_mode === "legal_cancelled")) &&
    evalRes.eligible &&
    newerResolvedEvents === 0
  ) {
    if (parsed.revision !== undefined) {
      revision(o.revision, parsed.revision);
    }
    return {
      id: o.id,
      state: o.state as "closed" | "cancelled",
      revision: o.revision,
      closed_at: o.closed_at ? new Date(o.closed_at) : null,
      idempotent_replay: true,
      closure_record_id: latestRec?.id ?? null,
      closure_mode: evalRes.closure_mode,
      dimensions: evalRes.dimensions,
      ongoing_obligations: evalRes.ongoing_obligations,
    };
  }

  guard(
    policy.allow_manual_close,
    "ORDER_CLOSE_UNAVAILABLE",
    "Manual order closure is disabled by order closure policy.",
    409,
  );

  if (parsed.revision !== undefined) {
    revision(o.revision, parsed.revision);
  }

  if (!evalRes.eligible) {
    const primary = evalRes.blockers[0]!;
    throw new Problem(primary.code, primary.message, 409);
  }

  const nextSeq =
    (
      await one<{ seq: number }>(
        db,
        `SELECT COALESCE(MAX(closure_sequence), 0)::int + 1 AS seq FROM order_closure_records WHERE order_id = $1`,
        [orderId],
      )
    ).seq;

  const targetState = o.state === "cancelled" ? "cancelled" : "closed";
  const effectiveClosureMode: ClosureMode =
    o.state === "cancelled"
      ? "legal_cancelled"
      : newerResolvedEvents > 0 || Boolean(latestRec)
        ? "reclosed_after_event"
        : evalRes.closure_mode;

  const updated = await one<{ id: string; state: string; revision: number; closed_at: Date }>(
    db,
    `UPDATE orders
     SET state = $2,
         closed_at = COALESCE(closed_at, now()),
         revision = revision + 1
     WHERE id = $1
     RETURNING id, state, revision, closed_at`,
    [orderId, targetState],
  );

  const rec = await one<{ id: string }>(
    db,
    `INSERT INTO order_closure_records (
       order_id, org_id, closure_sequence, closure_mode, policy_code,
       dimensions_snapshot, active_golden_benchmark_ids, closed_by, closed_at, note
     ) VALUES (
       $1, $2, $3, $4, 'ORDER-CLOSURE-DEFAULT',
       $5::jsonb, $6::uuid[], $7, COALESCE($8::timestamptz, now()), $9
     )
     RETURNING id`,
    [
      orderId,
      o.org_id,
      nextSeq,
      effectiveClosureMode,
      canonicalJson(evalRes.dimensions),
      evalRes.ongoing_obligations.active_golden_benchmarks.map((g) => g.benchmark_id),
      actor.id,
      updated.closed_at.toISOString(),
      parsed.note ?? null,
    ],
  );

  await audit(db, actor, "close_order", "orders", orderId, {
    closure_record_id: rec.id,
    closure_sequence: nextSeq,
    closure_mode: effectiveClosureMode,
    active_golden_count: evalRes.ongoing_obligations.active_golden_benchmarks.length,
  });
  await event(db, "order.closed", {
    order_id: orderId,
    closure_record_id: rec.id,
    closure_mode: effectiveClosureMode,
  });

  return {
    ...updated,
    idempotent_replay: false,
    closure_record_id: rec.id,
    closure_mode: effectiveClosureMode,
    dimensions: evalRes.dimensions,
    ongoing_obligations: evalRes.ongoing_obligations,
  };
}

export async function openOrderPostClosureEvent(
  db: DB,
  actor: Actor,
  orderId: string,
  rawInput: unknown,
) {
  const parsed = openPostClosureEventSchema.parse(rawInput ?? {});
  let orgId: string;
  let orderMeta: { id: string; org_id: string; state: string; closed_at: string | null };
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    guard(
      ["customer_complaint", "carrier_loss", "report_correction"].includes(parsed.event_kind),
      "FORBIDDEN",
      "Customers may only open post-closure complaint, carrier loss, or report correction events.",
      403,
    );
    orgId = organization(actor);
    const own = (
      await db.query<{ id: string; org_id: string; state: string; closed_at: string | null }>(
        `SELECT id, org_id, state, closed_at::text FROM orders WHERE id = $1 AND org_id = $2`,
        [orderId, orgId],
      )
    ).rows[0];
    guard(own, "NOT_FOUND", `Order '${orderId}' not found.`, 404);
    orderMeta = own;
  } else {
    role(actor, "support", "warehouse_admin", "finance", "super_admin", "reviewer");
    const row = await one<{ id: string; org_id: string; state: string; closed_at: string | null }>(
      db,
      `SELECT id, org_id, state, closed_at::text FROM orders WHERE id = $1`,
      [orderId],
    );
    orgId = row.org_id;
    orderMeta = row;
  }
  guard(
    orderMeta.closed_at !== null || ["closed", "cancelled"].includes(orderMeta.state),
    "INVALID_STATE",
    "Post-closure events can only be opened on closed or legally cancelled orders.",
    409,
  );

  await lock(db, `org:${orgId}`);
  const sourceId = parsed.source_entity_id ?? uuid();
  const dims = parsed.affected_dimensions ?? ["after_sales"];
  const effectiveScope: ReopenedScope = actor.kind === "customer" ? "after_sales_only" : parsed.reopened_scope;
  const created = await recordPostClosureEventInternal(db, {
    orderId,
    orgId,
    eventKind: parsed.event_kind,
    affectedDimensions: dims,
    sourceEntityType: parsed.source_entity_type,
    sourceEntityId: sourceId,
    reopenedScope: effectiveScope,
    summary: parsed.summary,
    actorId: actor.id,
  });
  await audit(db, actor, "open_post_closure_event", "order_post_closure_events", String(created?.id ?? sourceId), {
    order_id: orderId,
    event_kind: parsed.event_kind,
    reopened_scope: effectiveScope,
  });
  return created;
}

export async function resolveOrderPostClosureEvent(
  db: DB,
  actor: Actor,
  eventId: string,
  rawInput: unknown,
) {
  role(actor, "support", "warehouse_admin", "finance", "super_admin");
  const parsed = resolvePostClosureEventSchema.parse(rawInput ?? {});

  const pre = await one<{ org_id: string }>(db, `SELECT org_id FROM order_post_closure_events WHERE id = $1`, [eventId]);
  await lock(db, `org:${pre.org_id}`);

  const ev = await one<{
    id: string;
    order_id: string;
    org_id: string;
    event_kind: PostClosureEventKind;
    source_entity_type: string;
    source_entity_id: string;
    status: string;
  }>(db, `SELECT * FROM order_post_closure_events WHERE id = $1 FOR UPDATE`, [eventId]);
  guard(ev.status !== "resolved", "INVALID_STATE", "Post-closure event is already resolved.", 409);

  // Enforce real underlying resolution rather than blind manual close
  if (ev.event_kind === "payment_dispute") {
    if (ev.source_entity_type === "billing_dispute") {
      const bd = (
        await db.query<{ state: string }>(`SELECT state FROM billing_disputes WHERE id = $1`, [ev.source_entity_id])
      ).rows[0];
      guard(
        !bd || ["won", "warning_closed", "resolved_by_staff"].includes(bd.state),
        "ACTIVE_DISPUTE_BLOCKS_CLOSURE",
        "Linked payment dispute must be closed or resolved by finance before closing this post-closure event.",
        409,
      );
    } else if (ev.source_entity_type === "legacy_payment_dispute") {
      const openPd = (
        await db.query<{ provider_id: string }>(
          `SELECT provider_id FROM payment_disputes WHERE payment_id = $1 AND state <> 'resolved_by_staff' LIMIT 1`,
          [ev.source_entity_id],
        )
      ).rows[0];
      guard(
        !openPd,
        "ACTIVE_DISPUTE_BLOCKS_CLOSURE",
        "Linked legacy payment dispute must reach resolved_by_staff before closing this post-closure event.",
        409,
      );
    } else {
      const orderEval = await evaluateOrderSixDimensionClosure(db, ev.order_id);
      guard(
        !orderEval.blockers.some((b) => b.code === "ACTIVE_DISPUTE_BLOCKS_CLOSURE"),
        "ACTIVE_DISPUTE_BLOCKS_CLOSURE",
        "Active payment disputes block resolving this post-closure event.",
        409,
      );
    }
  }
  if (ev.event_kind === "report_correction") {
    if (ev.source_entity_type === "report_correction_case") {
      const rc = (
        await db.query<{ status: string }>(`SELECT status FROM report_correction_cases WHERE id = $1`, [ev.source_entity_id])
      ).rows[0];
      guard(
        !rc || ["superseded", "closed_with_limitations"].includes(rc.status),
        "OPEN_REPORT_CORRECTION",
        "Linked report correction case must be finalized before closing this post-closure event.",
        409,
      );
    } else {
      const openRc = (
        await db.query<{ id: string }>(
          `SELECT id FROM report_correction_cases WHERE order_id = $1 AND status NOT IN ('superseded', 'closed_with_limitations') LIMIT 1`,
          [ev.order_id],
        )
      ).rows[0];
      guard(
        !openRc,
        "OPEN_REPORT_CORRECTION",
        "Open report correction cases on this order must be finalized first.",
        409,
      );
    }
  }
  if (ev.event_kind === "late_parcel_after_cancel") {
    const openExc = (
      await db.query<{ id: string }>(
        `SELECT id FROM receiving_exceptions WHERE order_id = $1 AND status IN ('open', 'waiting_customer', 'quarantined') LIMIT 1`,
        [ev.order_id],
      )
    ).rows[0];
    guard(
      !openExc,
      "PHYSICAL_EXCEPTION_OPEN",
      "Resolve quarantined/open receiving exceptions for late cancelled-order parcels before resolving this event.",
      409,
    );
  }
  if (ev.event_kind === "shipment_return_reintake" && !parsed.authorize_custody_retention) {
    const remainingStored = (
      await db.query<{ item_id: string }>(
        `SELECT w.id AS item_id
         FROM order_lines ol
         JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
         JOIN warehouse_items w ON w.id = l.item_id
         WHERE ol.order_id = $1 AND w.custody_state IN ('received', 'stored')
           AND NOT EXISTS (
             SELECT 1 FROM golden_sample_benchmarks g
             WHERE g.item_id = w.id AND g.qa_approved_by IS NOT NULL AND g.sealed_at IS NOT NULL
               AND NULLIF(trim(COALESCE(g.custody_contract_id, '')), '') IS NOT NULL
               AND g.state IN ('active', 'frozen', 'expired')
           )`,
        [ev.order_id],
      )
    ).rows;
    guard(
      remainingStored.length === 0,
      "ITEMS_STILL_IN_STORAGE",
      "Returned physical items remain in warehouse custody; re-dispatch, dispose, transfer to Golden Sample, or explicitly authorize retention.",
      409,
    );
  }

  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE order_post_closure_events
     SET status = 'resolved',
         resolution_note = $2,
         resolved_by = $3,
         resolved_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [eventId, parsed.resolution_note, actor.id],
  );

  await audit(db, actor, "resolve_post_closure_event", "order_post_closure_events", eventId, {
    order_id: ev.order_id,
    event_kind: ev.event_kind,
    resolution_note: parsed.resolution_note,
  });

  return updated;
}

export async function declineScopeRevisionWithExit(
  db: DB,
  actor: Actor,
  orderId: string,
  rawInput: unknown,
) {
  const parsed = declineScopeRevisionSchema.parse(rawInput ?? {});
  let orgId: string;
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    orgId = organization(actor);
  } else {
    role(actor, "support", "super_admin");
    orgId = (await one<{ org_id: string }>(db, `SELECT org_id FROM orders WHERE id = $1`, [orderId])).org_id;
  }
  await lock(db, `org:${orgId}`);

  const order = await one<{
    id: string;
    org_id: string;
    state: string;
    held_from_state: string | null;
    revision: number;
  }>(db, `SELECT id, org_id, state, held_from_state, revision FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`, [
    orderId,
    orgId,
  ]);
  if (parsed.revision !== undefined) {
    revision(order.revision, parsed.revision);
  }
  guard(
    !["closed", "cancelled"].includes(order.state),
    "INVALID_STATE",
    `Cannot decline scope revision on terminal order (${order.state}).`,
    409,
  );

  const openRevs = (
    await db.query<{ id: string }>(
      `SELECT id FROM scope_revisions
       WHERE order_id = $1 AND accepted_at IS NULL AND declined_at IS NULL
         AND ($2::uuid IS NULL OR id = $2)
       ORDER BY revision ASC
       FOR UPDATE`,
      [orderId, parsed.scope_revision_id ?? null],
    )
  ).rows;
  guard(openRevs.length > 0, "NOT_FOUND", "No open scope revision found to decline.", 404);
  const revIds = openRevs.map((r) => r.id);

  await db.query(
    `UPDATE scope_revisions
     SET declined_at = now(), declined_by = $2, decline_reason = $3
     WHERE id = ANY($1::uuid[])`,
    [revIds, actor.id, parsed.reason],
  );

  // Void unapplied legacy scope charges so old quote cannot be paid
  await db.query(
    `UPDATE charge_items
     SET voided_at = COALESCE(voided_at, now())
     WHERE scope_revision_id = ANY($1::uuid[]) AND applied_payment_id IS NULL AND free_authorization IS NULL`,
    [revIds],
  );

  // Supersede open receivable_obligations for scope_addition on this order & invalidate statements/links
  const supersededObs = (
    await db.query<{ id: string }>(
      `UPDATE receivable_obligations
       SET state = 'superseded',
           voided_at = COALESCE(voided_at, now()),
           void_reason = $2,
           updated_at = now()
       WHERE order_id = $1
         AND purpose = 'scope_addition'
         AND state IN ('estimated', 'pending_confirmation', 'open', 'failed', 'expired')
       RETURNING id`,
      [orderId, `scope_declined:${parsed.reason.slice(0, 200)}`],
    )
  ).rows.map((r) => r.id);

  if (supersededObs.length > 0) {
    const openStmtIds = (
      await db.query<{ id: string }>(
        `SELECT bs.id
         FROM billing_statements bs
         WHERE bs.state = 'open'
           AND EXISTS (
             SELECT 1 FROM billing_statement_items bsi
             WHERE bsi.statement_id = bs.id AND bsi.obligation_id = ANY($1::uuid[])
           )
         FOR UPDATE`,
        [supersededObs],
      )
    ).rows.map((r) => r.id);
    if (openStmtIds.length > 0) {
      await db.query(`UPDATE billing_statements SET state = 'superseded', updated_at = now() WHERE id = ANY($1::uuid[])`, [
        openStmtIds,
      ]);
      await db.query(
        `UPDATE billing_statement_items SET is_active = false WHERE statement_id = ANY($1::uuid[]) AND is_active = true`,
        [openStmtIds],
      );
      for (const sId of openStmtIds) {
        await invalidatePaymentLinksAndRemindersForStatement(db, sId, "superseded", {
          actorId: actor.id,
          reason: `scope_declined:${parsed.reason}`,
        });
      }
    }
  }

  await db.query(
    `UPDATE order_blocks
     SET resolved_at = now()
     WHERE order_id = $1 AND resolved_at IS NULL
       AND reason IN ('scope_revision_pending', 'complexity_supplement', 'scope_payment_pending')`,
    [orderId],
  );

  if (parsed.exit_action === "cancel_order") {
    const cancelRes = await cancelOrder(
      db,
      actor,
      orderId,
      order.revision,
      actor.kind === "staff" ? { allowStaffOrgId: orgId } : undefined,
    );
    await audit(db, actor, "decline_scope_and_cancel_order", "orders", orderId, {
      declined_scope_revision_ids: revIds,
      superseded_obligation_ids: supersededObs,
      reason: parsed.reason,
    });
    return {
      order_id: orderId,
      exit_action: parsed.exit_action,
      declined_scope_revision_ids: revIds,
      superseded_obligation_ids: supersededObs,
      order_state: "cancelled",
      cancellation: cancelRes,
    };
  }

  // Continue executable original scope safely
  const resumeState =
    order.state === "on_hold"
      ? order.held_from_state && !["on_hold", "cancelled", "closed"].includes(order.held_from_state)
        ? order.held_from_state
        : "awaiting_samples"
      : order.state;
  await db.query(
    `UPDATE orders
     SET state = $2, held_at = NULL, held_from_state = NULL, hold_reason = NULL, revision = revision + 1
     WHERE id = $1`,
    [orderId, resumeState],
  );

  await audit(db, actor, "decline_scope_continue_original", "orders", orderId, {
    declined_scope_revision_ids: revIds,
    superseded_obligation_ids: supersededObs,
    resumed_state: resumeState,
    reason: parsed.reason,
  });

  return {
    order_id: orderId,
    exit_action: parsed.exit_action,
    declined_scope_revision_ids: revIds,
    superseded_obligation_ids: supersededObs,
    order_state: resumeState,
  };
}

export async function getOrderClosurePolicy(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "orders.read");
  return one(db, `SELECT * FROM order_closure_policies WHERE policy_code = 'ORDER-CLOSURE-DEFAULT'`);
}

export async function updateOrderClosurePolicy(
  db: DB,
  actor: Actor,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const parsed = updateOrderClosurePolicySchema.parse(rawInput ?? {});

  const row = await one(
    db,
    `UPDATE order_closure_policies
     SET auto_close_enabled = COALESCE($1, auto_close_enabled),
         allow_manual_close = COALESCE($2, allow_manual_close),
         unarrived_cancel_reminder_days = COALESCE($3, unarrived_cancel_reminder_days),
         scope_decline_expiry_days = COALESCE($4, scope_decline_expiry_days),
         note = COALESCE($5, note),
         updated_by = $6,
         updated_at = now()
     WHERE policy_code = 'ORDER-CLOSURE-DEFAULT'
     RETURNING *`,
    [
      parsed.auto_close_enabled ?? null,
      parsed.allow_manual_close ?? null,
      parsed.unarrived_cancel_reminder_days ?? null,
      parsed.scope_decline_expiry_days ?? null,
      parsed.note ?? null,
      actor.id,
    ],
  );
  await audit(db, actor, "update_order_closure_policy", "order_closure_policies", String(row.id), parsed);
  return row;
}

export async function consumeOrSubstituteConsumable(
  db: DB,
  actor: Actor,
  consumableId: string,
  rawInput: unknown,
) {
  role(actor, "warehouse_admin", "super_admin", "receiver");
  const parsed = consumeOrSubstituteConsumableSchema.parse(rawInput ?? {});

  const targetId = parsed.mode === "substitute" ? parsed.substitute_consumable_id : consumableId;
  guard(
    Boolean(targetId),
    "INVALID_REQUEST",
    "substitute_consumable_id is required when mode is 'substitute'.",
    422,
  );
  if (parsed.mode === "substitute") {
    role(actor, "warehouse_admin", "super_admin");
  }

  const row = (
    await db.query<{
      id: string;
      warehouse_id: string;
      sku_code: string;
      on_hand_qty: number;
      reorder_threshold_qty: number;
      unit_cost_cents: number;
      status: string;
    }>(`SELECT * FROM packaging_consumables WHERE id = $1 FOR UPDATE`, [targetId])
  ).rows[0];
  guard(row, "NOT_FOUND", `Packaging consumable '${targetId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, row.warehouse_id);
  guard(row.status === "active", "CONSUMABLE_DISABLED", "Disabled consumable SKU cannot be adjusted.", 409);

  if (parsed.mode === "substitute") {
    const orig = (
      await db.query<{ warehouse_id: string; sku_code: string }>(
        `SELECT warehouse_id, sku_code FROM packaging_consumables WHERE id = $1`,
        [consumableId],
      )
    ).rows[0];
    guard(orig && orig.warehouse_id === row.warehouse_id, "INVALID_REQUEST", "Substitute consumable must belong to the same warehouse.", 409);
  }

  const delta = parsed.mode === "restock" ? parsed.quantity : -parsed.quantity;
  const nextQty = row.on_hand_qty + delta;
  guard(
    nextQty >= 0,
    "CONSUMABLE_OUT_OF_STOCK",
    `Consumable '${row.sku_code}' has insufficient stock (${row.on_hand_qty} on hand, requested ${parsed.quantity}). Request supervisor substitution or restock.`,
    409,
  );

  const reasonCode = parsed.mode === "restock" ? "restock" : "pack_consume";
  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE packaging_consumables SET on_hand_qty = $2, updated_at = now() WHERE id = $1 RETURNING *`,
    [targetId, nextQty],
  );
  const fullNote =
    parsed.mode === "substitute" ? `[substitute_for:${consumableId}] ${parsed.note}` : parsed.note;
  await db.query(
    `INSERT INTO consumable_stock_ledger (consumable_id, delta_qty, balance_after, reason_code, reference_id, note, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [targetId, delta, nextQty, reasonCode, parsed.reference_id ?? null, fullNote, actor.id],
  );
  await audit(db, actor, `consumable_${parsed.mode}`, "packaging_consumables", targetId!, {
    original_consumable_id: consumableId,
    delta_qty: delta,
    balance_after: nextQty,
    unit_cost_cents: row.unit_cost_cents,
  });

  return {
    consumable: updated,
    low_stock_alert: nextQty <= row.reorder_threshold_qty,
    substituted_from_id: parsed.mode === "substitute" ? consumableId : null,
  };
}

export async function getWarehouseShiftHandoffSummary(db: DB, actor: Actor, warehouseId: string) {
  role(actor, "warehouse_admin", "super_admin", "receiver", "inspector", "reviewer");
  await assertWarehouseAccess(db, actor, warehouseId);

  const [unpackedPackages, unsealedGolden, activePackJobs, awaitingHandoverCartons, openReturnReceipts, lowStockConsumables] =
    await Promise.all([
      db.query(
        `SELECT p.id, p.code, p.state, p.location_id, l.code AS location_code, p.received_at::text
         FROM packages p
         LEFT JOIN storage_locations l ON l.id = p.location_id
         WHERE p.warehouse_id = $1 AND p.state IN ('received', 'quarantined', 'unmatched')
         ORDER BY p.received_at ASC LIMIT 50`,
        [warehouseId],
      ),
      db.query(
        `SELECT g.id, g.benchmark_code, g.state, g.item_id, w.code AS item_code, l.code AS location_code
         FROM golden_sample_benchmarks g
         JOIN warehouse_items w ON w.id = g.item_id
         JOIN packages p ON p.id = w.package_id
         LEFT JOIN storage_locations l ON l.id = w.location_id
         WHERE p.warehouse_id = $1 AND g.state IN ('candidate', 'qa_approved')
         ORDER BY g.created_at ASC LIMIT 50`,
        [warehouseId],
      ),
      db.query(
        `SELECT id, job_code, status, updated_at::text
         FROM outbound_pick_pack_jobs
         WHERE warehouse_id = $1 AND status IN ('pick_queued', 'picking', 'packing', 'weighed_ready_for_quote', 'repack_required')
         ORDER BY created_at ASC LIMIT 50`,
        [warehouseId],
      ),
      db.query(
        `SELECT d.carton_id, c.carton_no, d.dispatch_state, d.carrier_code, d.tracking_norm, d.job_id
         FROM outbound_carton_dispatches d
         JOIN outbound_pick_pack_cartons c ON c.id = d.carton_id
         WHERE d.warehouse_id = $1 AND d.dispatch_state IN ('ready_to_book', 'externally_booked', 'waybill_registered', 'awaiting_handover')
         ORDER BY d.created_at ASC LIMIT 50`,
        [warehouseId],
      ),
      db.query(
        `SELECT r.id, r.shipment_id, r.return_carrier_code, r.return_tracking_norm, r.responsibility,
                r.location_id, l.code AS location_code, r.received_at::text
         FROM outbound_shipment_return_receipts r
         LEFT JOIN storage_locations l ON l.id = r.location_id
         WHERE r.warehouse_id = $1
           AND EXISTS (
             SELECT 1 FROM warehouse_items w
             WHERE w.id = ANY(r.returned_item_ids) AND w.custody_state IN ('received', 'stored')
           )
         ORDER BY r.received_at DESC LIMIT 50`,
        [warehouseId],
      ),
      db.query(
        `SELECT id, sku_code, name_zh, name_en, on_hand_qty, reorder_threshold_qty
         FROM packaging_consumables
         WHERE warehouse_id = $1 AND status = 'active' AND on_hand_qty <= reorder_threshold_qty
         ORDER BY sku_code ASC`,
        [warehouseId],
      ),
    ]);

  return {
    warehouse_id: warehouseId,
    generated_at: new Date().toISOString(),
    queues: {
      unpacked_or_quarantined_packages: unpackedPackages.rows.map((r) => ({
        ...r,
        owner_role: "receiver",
        next_action: "unpack_or_verify_identity",
      })),
      unsealed_golden_benchmarks: unsealedGolden.rows.map((r) => ({
        ...r,
        owner_role: r.state === "candidate" ? "reviewer" : "warehouse_admin",
        next_action: r.state === "candidate" ? "qa_approve_benchmark" : "vault_seal_benchmark",
      })),
      unfinished_pack_jobs: activePackJobs.rows.map((r) => ({
        ...r,
        owner_role: "warehouse_admin",
        next_action: "complete_pick_weigh_quote",
      })),
      awaiting_handover_cartons: awaitingHandoverCartons.rows.map((r) => ({
        ...r,
        owner_role: "warehouse_admin",
        next_action: "scan_handover",
      })),
      returned_items_awaiting_redisposition: openReturnReceipts.rows.map((r) => ({
        ...r,
        owner_role: "warehouse_admin",
        next_action: "confirm_return_disposition",
      })),
      low_stock_consumables: lowStockConsumables.rows,
    },
  };
}
