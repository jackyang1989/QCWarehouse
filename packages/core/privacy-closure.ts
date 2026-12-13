import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { pool, transaction } from "../db";
import { invalidateTenantTranslationCacheInternal } from "./ai-translation-service";
import { requireCustomerReauth, requireStaffMfa } from "./auth";
import { audit, code, guard, hash, lock, one, organization, Problem, role, uuid, type Actor } from "./common";
import { recordRevocationTombstone } from "./media-center";
import { verifiedOnSiteSql } from "./customer-shipment-read";
import { openStorageLedgers } from "./ordinary-storage";

export const PRIVACY_REQUEST_KINDS = [
  "access_export",
  "rectification",
  "erasure_closure",
  "consent_withdrawal",
] as const;
export type PrivacyRequestKind = (typeof PRIVACY_REQUEST_KINDS)[number];

export const PRIVACY_REQUEST_STATUSES = [
  "received",
  "identity_verification_pending",
  "investigating",
  "obligations_blocking",
  "approval_pending",
  "processing",
  "completed",
  "partially_retained",
  "withdrawn",
  "failed_retryable",
] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];

export const PRIVACY_TASK_CATEGORIES = [
  "sessions_and_tokens",
  "report_shares_and_payment_links",
  "anonymous_drafts_and_claims",
  "notifications_and_whatsapp",
  "ai_cache_and_queues",
  "profile_and_pii_deidentification",
  "media_and_ocr_retention_check",
  "external_processors_manual_checklist",
] as const;
export type PrivacyTaskCategory = (typeof PRIVACY_TASK_CATEGORIES)[number];

export type BlockingObligationItem = {
  category: string;
  count: number;
  reason_code: string;
  summary_en: string;
  summary_zh: string;
  sample_ids: string[];
};

export type CustomerClosureObligationsReport = {
  user_id: string;
  org_id: string;
  service_restriction_status: string;
  evaluated_at: string;
  can_close_immediately: boolean;
  blocking_obligations: BlockingObligationItem[];
  zero_fee_authorized_count: number;
  counts: {
    active_orders: number;
    stored_items: number;
    open_package_claims_or_exceptions: number;
    active_golden_benchmarks: number;
    in_transit_or_unclosed_outbound: number;
    unpaid_charges: number;
    storage_ledgers_pending_review: number;
    pending_refunds: number;
    unallocated_receipts: number;
    open_disputes: number;
    open_corrections_and_incidents: number;
    open_after_sales_tickets: number;
    legal_hold_assets: number;
  };
  retained_legal_categories: Array<{
    category_code: string;
    title_en: string;
    title_zh: string;
    erasable_mode: string;
    default_retention_days: number | null;
    policy_basis_note: string;
    requires_legal_approval: boolean;
  }>;
  retention_exceptions: {
    active_orders: number;
    stored_items: number;
    unpaid_charges: number;
    storage_ledgers_pending_review: number;
    active_golden_benchmarks: number;
    zero_fee_authorized_count: number;
    can_close_immediately: boolean;
    financial_and_audit_retained: boolean;
    policy_note: string;
  };
};

/**
 * Single authoritative obligation engine shared across customer exports, privacy requests,
 * account restriction/closure, and staff pre-closure reviews.
 */
export async function evaluateCustomerClosureObligations(
  db: DB,
  userId: string,
  orgId: string,
): Promise<CustomerClosureObligationsReport> {
  const [
    b2bRestrictionRow,
    activeOrders,
    storedItems,
    openPkgClaims,
    openRecExceptions,
    activeGoldenBenchmarks,
    activeGoldenContracts,
    openBatches,
    openPackJobs,
    openCartonDispatches,
    inTransitShipments,
    unpaidLegacyCharges,
    unpaidReceivables,
    openStatements,
    processingIntents,
    storageLedgers,
    zeroFeeLegacy,
    zeroFeeReceivables,
    pendingBillingRefunds,
    pendingLegacyRefunds,
    unallocatedReceipts,
    openBillingDisputes,
    openLegacyDisputes,
    openCorrections,
    openPostClosure,
    openOrderBlocks,
    openDisposals,
    openIncidents,
    openTickets,
    legalHoldObjects,
    legalHoldEvidence,
    policies,
  ] = await Promise.all([
    db.query<{ service_restriction_status: string }>(
      `SELECT service_restriction_status FROM customer_b2b_profiles WHERE org_id = $1 LIMIT 1`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM orders WHERE org_id = $1 AND state NOT IN ('closed', 'cancelled')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM warehouse_items WHERE org_id = $1 AND custody_state IN ('received', 'stored')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT pc.id FROM package_claims pc
       JOIN packages p ON p.id = pc.package_id
       WHERE (pc.applicant_id = $1 OR p.org_id = $2) AND pc.state = 'pending'`,
      [userId, orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM receiving_exceptions WHERE org_id = $1 AND status IN ('open', 'waiting_customer', 'quarantined')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM golden_sample_benchmarks
       WHERE org_id = $1 AND state IN ('candidate', 'qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM golden_sample_custody_contracts
       WHERE org_id = $1 AND state IN ('pending_payment', 'active', 'expired')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM dispatch_batches WHERE org_id = $1 AND state NOT IN ('cancelled', 'superseded', 'completed')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT j.id FROM outbound_pick_pack_jobs j
       JOIN dispatch_batches db ON db.id = j.dispatch_batch_id
       WHERE j.org_id = $1
         AND j.status NOT IN ('cancelled', 'superseded')
         AND db.state NOT IN ('cancelled', 'superseded', 'completed')
         AND (
           NOT EXISTS (SELECT 1 FROM outbound_carton_dispatches ocd WHERE ocd.job_id = j.id)
           OR EXISTS (
             SELECT 1 FROM outbound_carton_dispatches ocd
             WHERE ocd.job_id = j.id
               AND ocd.dispatch_state NOT IN ('handed_over', 'return_received', 'booking_cancelled')
           )
         )`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM outbound_carton_dispatches
       WHERE org_id = $1 AND dispatch_state NOT IN ('handed_over', 'return_received', 'booking_cancelled')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT s.id FROM shipments s
       JOIN dispatch_batches db ON db.id = s.batch_id
       WHERE db.org_id = $1 AND s.state = 'shipped'
         AND NOT ${verifiedOnSiteSql("s", "db.org_id")}`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM charge_items
       WHERE org_id = $1 AND voided_at IS NULL AND applied_payment_id IS NULL AND free_authorization IS NULL`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM receivable_obligations
       WHERE org_id = $1 AND voided_at IS NULL
         AND rework_zero_fee = false AND free_authorization IS NULL
         AND state NOT IN ('paid', 'cancelled', 'superseded', 'refunded', 'partially_refunded')
         AND GREATEST(0, amount_cents - paid_cents - waived_cents) > 0`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM billing_statements WHERE org_id = $1 AND state IN ('open', 'processing', 'disputed')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM billing_payment_intents WHERE org_id = $1 AND state IN ('requires_payment', 'processing')`,
      [orgId],
    ),
    openStorageLedgers(db, { orgId, allItems: true }),
    db.query<{ id: string }>(
      `SELECT id FROM charge_items WHERE org_id = $1 AND voided_at IS NULL AND free_authorization IS NOT NULL`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM receivable_obligations
       WHERE org_id = $1 AND voided_at IS NULL AND (rework_zero_fee = true OR free_authorization IS NOT NULL)`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM billing_refunds WHERE org_id = $1 AND state IN ('requested', 'approved')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT r.id FROM refunds r
       JOIN payments p ON p.id = r.payment_id
       JOIN charge_items c ON c.id = p.charge_item_id
       WHERE c.org_id = $1 AND r.state IN ('requested', 'approved')`,
      [orgId],
    ),
    // A ticket can be resolved independently of the money. Never treat it as
    // proof that a late or competing receipt was allocated or fully refunded.
    db.query<{ id: string }>(
      `SELECT p.id FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id
       WHERE p.org_id=$1 AND p.confirmed_by_server AND p.state IN ('succeeded','partially_refunded')
         AND s.applied_payment_intent_id IS DISTINCT FROM p.id
       UNION ALL
       SELECT p.id FROM payments p JOIN charge_items c ON c.id=p.charge_item_id
       WHERE c.org_id=$1 AND p.state IN ('succeeded','partially_refunded')
         AND c.applied_payment_id IS DISTINCT FROM p.id`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM billing_disputes WHERE org_id = $1 AND state NOT IN ('won', 'warning_closed', 'resolved_by_staff')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT pd.provider_id AS id FROM payment_disputes pd
       JOIN payments p ON p.id = pd.payment_id
       JOIN charge_items c ON c.id = p.charge_item_id
       WHERE c.org_id = $1 AND pd.state <> 'resolved_by_staff'`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM report_correction_cases
       WHERE org_id = $1 AND status NOT IN ('superseded', 'closed_with_limitations')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM order_post_closure_events WHERE org_id = $1 AND status <> 'resolved'`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT ob.id FROM order_blocks ob JOIN orders o ON o.id = ob.order_id WHERE o.org_id = $1 AND ob.resolved_at IS NULL`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM disposal_cases WHERE org_id = $1 AND state NOT IN ('executed', 'rejected', 'cancelled')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT DISTINCT ic.id FROM incident_cases ic
       LEFT JOIN warehouse_items wi ON wi.id = ic.item_id
       LEFT JOIN tickets tk ON tk.id = ic.ticket_id
       WHERE (wi.org_id = $1 OR tk.org_id = $1) AND ic.state NOT IN ('resolved', 'closed', 'rejected')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM tickets
       WHERE org_id = $1 AND category <> 'privacy_share' AND merged_into_ticket_id IS NULL
         AND state NOT IN ('resolved', 'closed')`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT id FROM storage_objects WHERE org_id = $1 AND legal_hold = true`,
      [orgId],
    ),
    db.query<{ id: string }>(
      `SELECT DISTINCT m.id FROM media_evidence_records m
       JOIN media_evidence_links l ON l.evidence_id = m.id AND l.status = 'active'
       WHERE l.org_id = $1 AND m.legal_hold = true`,
      [orgId],
    ),
    db.query<{
      category_code: string;
      title_en: string;
      title_zh: string;
      erasable_mode: string;
      default_retention_days: number | null;
      policy_basis_note: string;
      requires_legal_approval: boolean;
    }>(
      `SELECT category_code, title_en, title_zh, erasable_mode, default_retention_days, policy_basis_note, requires_legal_approval
       FROM privacy_retention_policies
       WHERE status = 'active'
       ORDER BY category_code`,
    ),
  ]);

  const countIds = (rows: Array<{ id: string }>) => rows.map((r) => String(r.id));
  const mergeIds = (...lists: Array<Array<{ id: string }>>) => [...new Set(lists.flatMap(countIds))];

  const counts = {
    active_orders: activeOrders.rowCount ?? activeOrders.rows.length,
    stored_items: storedItems.rowCount ?? storedItems.rows.length,
    open_package_claims_or_exceptions: mergeIds(openPkgClaims.rows, openRecExceptions.rows).length,
    active_golden_benchmarks: mergeIds(activeGoldenBenchmarks.rows, activeGoldenContracts.rows).length,
    in_transit_or_unclosed_outbound:
      openBatches.rows.length + openPackJobs.rows.length + openCartonDispatches.rows.length + inTransitShipments.rows.length,
    unpaid_charges:
      unpaidLegacyCharges.rows.length +
      unpaidReceivables.rows.length +
      openStatements.rows.length +
      processingIntents.rows.length +
      Number(storageLedgers.some((entry) => !entry.review && entry.net_cents > 0)),
    storage_ledgers_pending_review: storageLedgers.filter((entry) => entry.review).length,
    pending_refunds: pendingBillingRefunds.rows.length + pendingLegacyRefunds.rows.length,
    unallocated_receipts: unallocatedReceipts.rows.length,
    open_disputes: openBillingDisputes.rows.length + openLegacyDisputes.rows.length,
    open_corrections_and_incidents:
      openCorrections.rows.length +
      openPostClosure.rows.length +
      openOrderBlocks.rows.length +
      openDisposals.rows.length +
      openIncidents.rows.length,
    open_after_sales_tickets: openTickets.rows.length,
    legal_hold_assets: mergeIds(legalHoldObjects.rows, legalHoldEvidence.rows).length,
  };

  const zeroFeeAuthorizedCount = zeroFeeLegacy.rows.length + zeroFeeReceivables.rows.length;
  const blocking: BlockingObligationItem[] = [];
  const push = (
    category: string,
    ids: string[],
    reasonCode: string,
    summaryEn: string,
    summaryZh: string,
    countOverride?: number,
  ) => {
    const cnt = countOverride ?? ids.length;
    if (cnt > 0) {
      blocking.push({
        category,
        count: cnt,
        reason_code: reasonCode,
        summary_en: summaryEn,
        summary_zh: summaryZh,
        sample_ids: ids.slice(0, 10),
      });
    }
  };

  push("active_orders", countIds(activeOrders.rows), "OPEN_ORDERS", "Active non-closed orders remain.", "存在未结案订单。");
  push("stored_items", countIds(storedItems.rows), "ITEMS_IN_CUSTODY", "Physical samples remain in warehouse custody.", "仓库内仍有在管实物。");
  push(
    "package_claims_and_exceptions",
    mergeIds(openPkgClaims.rows, openRecExceptions.rows),
    "RECEIVING_EXCEPTION_OPEN",
    "Unresolved parcel claim or receiving exception exists.",
    "存在未决包裹认领或收货异常。",
  );
  push(
    "golden_sample_custody",
    mergeIds(activeGoldenBenchmarks.rows, activeGoldenContracts.rows),
    "GOLDEN_SAMPLE_CUSTODY_ACTIVE",
    "Independent Golden Sample benchmark/custody obligation persists.",
    "存在持续中的确认样基准或保管合同义务。",
    counts.active_golden_benchmarks,
  );
  push(
    "outbound_and_in_transit",
    mergeIds(openBatches.rows, openPackJobs.rows, openCartonDispatches.rows, inTransitShipments.rows),
    "OUTBOUND_OR_IN_TRANSIT",
    "Packing, unhanded outbound dispatch, or shipped parcel delivery is incomplete.",
    "存在未交接打包批次或在途物流未确认。",
    counts.in_transit_or_unclosed_outbound,
  );
  push(
    "unpaid_fees_and_statements",
    mergeIds(unpaidLegacyCharges.rows, unpaidReceivables.rows, openStatements.rows, processingIntents.rows),
    "UNPAID_OBLIGATIONS",
    "Unpaid fees, open billing statements, processing payments, or unbilled storage accruals remain.",
    "存在未结实际应收费用、账单、处理中付款或未出账仓储费。",
    counts.unpaid_charges,
  );
  push(
    "storage_ledgers_pending_review",
    [],
    "STORAGE_LEDGER_REVIEW_REQUIRED",
    "Storage billing periods or adjustments need verification before account closure. This is not a payment request.",
    "关户前需核对仓储计费期间或调整记录。待核不代表欠费。",
    counts.storage_ledgers_pending_review,
  );
  push(
    "unallocated_receipts",
    countIds(unallocatedReceipts.rows),
    "UNALLOCATED_RECEIPTS",
    "Received funds still need reconciliation or an original-merchant refund.",
    "存在未分配到账，需先完成财务核对或原商户退款。",
  );
  push(
    "pending_refunds",
    mergeIds(pendingBillingRefunds.rows, pendingLegacyRefunds.rows),
    "PENDING_REFUNDS",
    "Refund execution has not settled yet.",
    "存在尚未完成结算的退款申请。",
  );
  push(
    "open_disputes",
    mergeIds(openBillingDisputes.rows, openLegacyDisputes.rows),
    "ACTIVE_PAYMENT_DISPUTES",
    "Chargeback or payment dispute remains open.",
    "存在尚未解决的支付争议或拒付。",
  );
  push(
    "corrections_disposals_and_incidents",
    mergeIds(openCorrections.rows, openPostClosure.rows, openOrderBlocks.rows, openDisposals.rows, openIncidents.rows),
    "OPEN_OPERATIONAL_CASES",
    "Open report correction, post-closure event, disposal, hold, or incident remains unresolved.",
    "存在未完结报告纠偏、结案后事件、销毁、锁定或事故。",
    counts.open_corrections_and_incidents,
  );
  push(
    "open_after_sales_tickets",
    countIds(openTickets.rows),
    "OPEN_AFTER_SALES_TICKETS",
    "Active non-privacy customer support tickets remain open.",
    "存在尚未完结的业务或售后工单。",
  );
  push(
    "legal_hold",
    mergeIds(legalHoldObjects.rows, legalHoldEvidence.rows),
    "LEGAL_HOLD_ACTIVE",
    "Evidence or archive records are locked under an active legal hold.",
    "存在法律保全锁定证据，依法冻结删除与关户。",
  );

  const canClose = blocking.length === 0;
  return {
    user_id: userId,
    org_id: orgId,
    service_restriction_status: b2bRestrictionRow.rows[0]?.service_restriction_status ?? "active",
    evaluated_at: new Date().toISOString(),
    can_close_immediately: canClose,
    blocking_obligations: blocking,
    zero_fee_authorized_count: zeroFeeAuthorizedCount,
    counts,
    retained_legal_categories: policies.rows,
    retention_exceptions: {
      active_orders: counts.active_orders,
      stored_items: counts.stored_items,
      unpaid_charges: counts.unpaid_charges,
      storage_ledgers_pending_review: counts.storage_ledgers_pending_review,
      active_golden_benchmarks: counts.active_golden_benchmarks,
      zero_fee_authorized_count: zeroFeeAuthorizedCount,
      can_close_immediately: canClose,
      financial_and_audit_retained: true,
      policy_note:
        "Published financial settlements, payment/refund ledgers, report integrity hashes, active Golden Sample contracts, legal-hold items, and security audit logs follow approved statutory retention categories (never blanket non-expiring retention).",
    },
  };
}

/**
 * Redacted comprehensive customer privacy archive preserving legacy export fields while adding
 * full §107.1 inventory, obligations summary, and explicit exclusions notice.
 */
export async function buildCustomerPrivacyExport(db: DB, actor: Actor, opts?: { skipAudit?: boolean }) {
  const org = organization(actor);
  const obligations = await evaluateCustomerClosureObligations(db, actor.id, org);

  const user = await one<{
    id: string;
    display_name: string | null;
    locale: string;
    timezone: string | null;
    ui_locale: string | null;
    notification_locale: string | null;
    report_locale: string | null;
    status: string;
    created_at: Date;
  }>(
    db,
    `SELECT id, display_name, locale, timezone, ui_locale, notification_locale, report_locale, status, created_at
     FROM users WHERE id = $1`,
    [actor.id],
  );

  const [
    emails,
    identities,
    receivingProfile,
    receivingAliases,
    addressBook,
    whatsappContact,
    orders,
    items,
    charges,
    payments,
    refunds,
    consents,
    accountConsents,
    reports,
    tickets,
    publicTicketEvents,
    drafts,
    carts,
    notifications,
    privacyRequests,
    formalRequests,
  ] = await Promise.all([
    db.query(
      `SELECT id, original_email, is_primary, login_enabled, verified_at, delivery_state
       FROM user_emails WHERE user_id = $1 ORDER BY is_primary DESC, id`,
      [actor.id],
    ),
    db.query(
      `SELECT id, provider, status, linked_at, last_authenticated_at
       FROM auth_identities WHERE user_id = $1 ORDER BY linked_at`,
      [actor.id],
    ),
    db.query(
      `SELECT receiving_code, created_at FROM customer_receiving_profiles WHERE user_id = $1 AND org_id = $2`,
      [actor.id, org],
    ),
    db.query(
      `SELECT receiving_code, status, in_transit_grace_until, rotation_reason, created_at, retired_at
       FROM customer_receiving_code_history WHERE user_id = $1 AND org_id = $2 ORDER BY created_at DESC`,
      [actor.id, org],
    ),
    db.query(
      `SELECT id, address_type, nickname, recipient_name, detail_address, postal_code, status, created_at
       FROM customer_address_book WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, masked_phone, country_code, verification_status, consent_status, consent_purpose, consent_policy_version, consent_granted_at, consent_withdrawn_at
       FROM customer_whatsapp_contacts WHERE user_id = $1 AND org_id = $2`,
      [actor.id, org],
    ),
    db.query(
      `SELECT id, public_no, state, price_cents, currency, created_at, paid_at, sla_due_at, closed_at
       FROM orders WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, code, custody_state, identity_state, received_at, storage_until
       FROM warehouse_items WHERE org_id = $1 ORDER BY received_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, purpose, amount_cents, currency, applied_payment_id, voided_at, (free_authorization IS NOT NULL) AS zero_fee_authorized
       FROM charge_items WHERE org_id = $1 ORDER BY id DESC`,
      [org],
    ),
    db.query(
      `SELECT id, obligation_no, purpose, state, currency, amount_cents, paid_cents, waived_cents, refunded_cents, rework_zero_fee, created_at
       FROM receivable_obligations WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, currency, amount_cents, state, reason, created_at FROM billing_refunds WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, order_id, terms_version_ids, acknowledgements, created_at FROM consents WHERE user_id = $1 ORDER BY created_at DESC`,
      [actor.id],
    ),
    db.query(
      `SELECT id, terms_version_id, accepted_at, source FROM account_consents WHERE user_id = $1 ORDER BY accepted_at DESC`,
      [actor.id],
    ),
    db.query(
      `SELECT r.id, r.public_no, r.order_id, r.published_version, r.created_at
       FROM reports r JOIN orders o ON o.id = r.order_id
       WHERE o.org_id = $1 ORDER BY r.created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, public_no, category, state, subject, created_at, resolved_at
       FROM tickets WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT e.id, e.ticket_id, e.actor_type, e.kind, e.delivered_locale, COALESCE(e.delivered_body_snapshot, e.body) AS message_body, e.created_at
       FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
       WHERE t.org_id = $1 AND e.visibility = 'public' AND e.kind = 'message'
       ORDER BY e.created_at DESC LIMIT 200`,
      [org],
    ),
    db.query(
      `SELECT id, locale, mode, status, last_currency, last_total_cents, expires_at, created_at
       FROM anonymous_estimate_drafts WHERE claimed_by_user_id = $1 OR claimed_org_id = $2 ORDER BY created_at DESC`,
      [actor.id, org],
    ),
    db.query(
      `SELECT id, status, ui_locale_at_creation, primary_report_locale, converted_order_id, created_at
       FROM commerce_carts WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, template, locale, payload, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [actor.id],
    ),
    db.query(
      `SELECT id, public_no, state, subject, details, created_at, resolved_at
       FROM tickets WHERE org_id = $1 AND category = 'privacy_share' ORDER BY created_at DESC`,
      [org],
    ),
    db.query(
      `SELECT id, public_no, request_kind, status, obligations_snapshot, created_at, approved_at, executed_at, withdrawn_at
       FROM privacy_requests WHERE org_id = $1 ORDER BY created_at DESC`,
      [org],
    ),
  ]);

  if (!opts?.skipAudit) {
    await audit(db, actor, "export_privacy_data", "users", actor.id, {
      count: orders.rows.length,
    });
  }

  return {
    exported_at: new Date().toISOString(),
    user,
    emails: emails.rows,
    identities: identities.rows,
    receiving_profile: receivingProfile.rows[0] ?? null,
    receiving_code_aliases: receivingAliases.rows,
    address_book: addressBook.rows,
    whatsapp_contact: whatsappContact.rows[0] ?? null,
    orders: orders.rows,
    items: items.rows,
    charges: charges.rows,
    receivables: payments.rows,
    refunds: refunds.rows,
    consents: consents.rows,
    account_consents: accountConsents.rows,
    reports: reports.rows,
    tickets: tickets.rows,
    public_ticket_messages: publicTicketEvents.rows,
    anonymous_drafts: drafts.rows,
    carts: carts.rows,
    notifications: notifications.rows,
    privacy_requests: privacyRequests.rows,
    formal_privacy_requests: formalRequests.rows,
    obligations,
    retention_exceptions: obligations.retention_exceptions,
    excluded_categories_notice: [
      "Internal staff operational notes (ticket_events.visibility != 'public'), staff identities, and internal support drafts are excluded.",
      "Authentication credentials, password hashes, MFA secrets, provider vault keys, and raw bearer share/payment tokens are excluded.",
      "Internal supplier/provider fee margins, cost-ledger accounting internals, and other customer organizations' data are strictly excluded.",
    ],
  };
}

export const createPrivacyRequestInputSchema = z.object({
  kind: z.enum(["export", "deletion", "access_export", "rectification", "erasure_closure", "consent_withdrawal"]),
  note: z.string().trim().max(1000).optional(),
  target_fields: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
});

function normalizePrivacyKind(raw: z.infer<typeof createPrivacyRequestInputSchema>["kind"]): PrivacyRequestKind {
  if (raw === "export") return "access_export";
  if (raw === "deletion") return "erasure_closure";
  return raw;
}

export async function createPrivacyRequestRecord(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  const input = createPrivacyRequestInputSchema.parse(rawInput ?? {});
  const org = organization(actor);
  await lock(db, "org:" + org);

  const canonicalKind = normalizePrivacyKind(input.kind);
  const obligations = await evaluateCustomerClosureObligations(db, actor.id, org);

  // Check if customer completed recent reauth inside the active session without blocking legacy submission
  let recentReauth = false;
  try {
    await requireCustomerReauth(db, actor, sessionHash, 15);
    recentReauth = true;
  } catch (error) {
    if (!(error instanceof Problem) || error.code !== "AUTH_REAUTH_REQUIRED") throw error;
  }

  const requestId = uuid();
  const ticketId = uuid();
  const publicNo = code("PRV-");
  const subjectByKind: Record<PrivacyRequestKind, string> = {
    access_export: "Personal data export archive request",
    rectification: "Personal data rectification request",
    erasure_closure: "Account deletion and data erasure request",
    consent_withdrawal: "Optional messaging & processing consent withdrawal",
  };
  const subject = subjectByKind[canonicalKind];
  const initialStatus: PrivacyRequestStatus =
    canonicalKind === "erasure_closure" && !obligations.can_close_immediately
      ? "obligations_blocking"
      : recentReauth
        ? "received"
        : "identity_verification_pending";

  const details = {
    privacy_kind: input.kind,
    canonical_kind: canonicalKind,
    privacy_request_id: requestId,
    note: input.note?.trim() ?? null,
    target_fields: input.target_fields ?? [],
    active_orders: obligations.counts.active_orders,
    stored_items: obligations.counts.stored_items,
    unpaid_charges: obligations.counts.unpaid_charges,
    storage_ledgers_pending_review: obligations.counts.storage_ledgers_pending_review,
    active_golden_benchmarks: obligations.counts.active_golden_benchmarks,
    can_close_immediately: obligations.can_close_immediately,
    financial_and_audit_retained: true,
  };

  await db.query(
    `INSERT INTO tickets (id, public_no, org_id, category, state, subject, details, next_action_at)
     VALUES ($1, $2, $3, 'privacy_share', 'open', $4, $5::jsonb, now() + interval '24 hours')`,
    [ticketId, publicNo, org, subject, JSON.stringify(details)],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body)
     VALUES ($1, $2, 'customer', $3, 'message', $4)`,
    [uuid(), ticketId, actor.id, input.note?.trim() || subject],
  );

  await db.query(
    `INSERT INTO privacy_requests (
       id, public_no, user_id, org_id, linked_ticket_id, request_kind, status,
       identity_verified_at, identity_verification_method, requested_note,
       obligations_snapshot, requested_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $3)`,
    [
      requestId,
      publicNo,
      actor.id,
      org,
      ticketId,
      canonicalKind,
      initialStatus,
      recentReauth ? new Date().toISOString() : null,
      recentReauth ? "customer_reauth" : null,
      input.note?.trim() ?? null,
      JSON.stringify(obligations),
    ],
  );

  await audit(db, actor, "request_privacy_action", "tickets", ticketId, {
    request_id: requestId,
    kind: input.kind,
    canonical_kind: canonicalKind,
    active: obligations.can_close_immediately,
    active_golden_benchmarks: obligations.counts.active_golden_benchmarks,
  });

  return {
    ticket_id: ticketId,
    request_id: requestId,
    public_no: publicNo,
    kind: input.kind,
    request_kind: canonicalKind,
    state: "open",
    privacy_status: initialStatus,
    obligations,
    retention_exceptions: obligations.retention_exceptions,
  };
}

export async function listCustomerPrivacyRequests(db: DB, actor: Actor) {
  const org = organization(actor);
  const requests = (
    await db.query(
      `SELECT pr.id,pr.public_no,pr.request_kind,pr.status,pr.requested_note,pr.identity_verified_at,
              pr.linked_ticket_id,pr.created_at,pr.updated_at,pr.approved_at,pr.executed_at,pr.withdrawn_at,
              pr.retention_summary,t.state AS linked_ticket_state
       FROM privacy_requests pr
       LEFT JOIN tickets t ON t.id = pr.linked_ticket_id
       WHERE pr.org_id = $1 AND pr.user_id = $2
       ORDER BY pr.created_at DESC LIMIT 100`,
      [org, actor.id],
    )
  ).rows;
  const tasksByReq = new Map<string, Record<string, unknown>[]>();
  if (requests.length > 0) {
    const tRows = (
      await db.query<{ request_id: string } & Record<string, unknown>>(
        `SELECT id, request_id, task_category, status, affected_count, retained_count, updated_at
         FROM privacy_request_tasks WHERE request_id = ANY($1::uuid[]) ORDER BY task_category`,
        [requests.map((r) => String(r.id))],
      )
    ).rows;
    for (const tr of tRows) {
      const arr = tasksByReq.get(tr.request_id) ?? [];
      arr.push(tr);
      tasksByReq.set(tr.request_id, arr);
    }
  }
  const exportsList = (
    await db.query(
      `SELECT id, request_id, CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=now() THEN 'expired'
                ELSE status END AS status, payload_sha256, byte_size, included_categories, excluded_categories_notice,
              expires_at, revoked_at, download_count, last_downloaded_at, created_at
       FROM privacy_export_bundles
       WHERE org_id = $1 AND user_id = $2
       ORDER BY created_at DESC LIMIT 50`,
      [org, actor.id],
    )
  ).rows;
  return {
    requests: requests.map((r) => ({ ...r, tasks: tasksByReq.get(String(r.id)) ?? [] })),
    export_bundles: exportsList,
  };
}

export async function verifyPrivacyRequestIdentity(db: DB, actor: Actor, requestId: string, sessionHash: string) {
  await requireCustomerReauth(db, actor, sessionHash);
  const org = organization(actor);
  const reqRow = await one<{
    id: string;
    user_id: string;
    org_id: string;
    request_kind: PrivacyRequestKind;
    status: PrivacyRequestStatus;
  }>(db, `SELECT id, user_id, org_id, request_kind, status FROM privacy_requests WHERE id = $1 FOR UPDATE`, [requestId]);
  guard(reqRow.org_id === org && reqRow.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "Not your privacy request.", 403);
  guard(
    ["received", "identity_verification_pending", "obligations_blocking", "investigating"].includes(reqRow.status),
    "PRIVACY_REQUEST_TERMINAL",
    "This privacy request is already finalized.",
    409,
  );
  const obligations = await evaluateCustomerClosureObligations(db, actor.id, org);
  const nextStatus: PrivacyRequestStatus =
    reqRow.status === "identity_verification_pending"
      ? reqRow.request_kind === "erasure_closure" && !obligations.can_close_immediately
        ? "obligations_blocking"
        : "received"
      : reqRow.status;
  const updated = await one(
    db,
    `UPDATE privacy_requests
     SET identity_verified_at = COALESCE(identity_verified_at, now()),
         identity_verification_method = COALESCE(identity_verification_method, 'customer_reauth'),
         status = $2,
         obligations_snapshot = $3::jsonb,
         updated_at = now()
     WHERE id = $1 RETURNING id,public_no,request_kind,status,identity_verified_at,created_at,updated_at`,
    [requestId, nextStatus, JSON.stringify(obligations)],
  );
  await audit(db, actor, "verify_privacy_request_identity", "privacy_requests", requestId, { status: nextStatus });
  return updated;
}

export async function withdrawCustomerPrivacyRequest(db: DB, actor: Actor, requestId: string, reason?: string) {
  const org = organization(actor);
  const reqRow = await one<{
    id: string;
    user_id: string;
    org_id: string;
    status: PrivacyRequestStatus;
  }>(db, `SELECT id, user_id, org_id, status FROM privacy_requests WHERE id = $1 FOR UPDATE`, [requestId]);
  guard(reqRow.org_id === org && reqRow.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "Not your privacy request.", 403);
  guard(
    !["completed", "partially_retained", "withdrawn", "processing", "failed_retryable"].includes(reqRow.status),
    "PRIVACY_REQUEST_TERMINAL",
    "Privacy request cannot be withdrawn once processing or finalized.",
    409,
  );
  const updated = await one(
    db,
    `UPDATE privacy_requests
     SET status = 'withdrawn',
         withdrawn_at = now(),
         withdraw_reason = $2,
         updated_at = now()
     WHERE id = $1 RETURNING id,public_no,request_kind,status,withdrawn_at,withdraw_reason,updated_at`,
    [requestId, reason?.trim() || "Withdrawn by customer"],
  );
  await audit(db, actor, "withdraw_privacy_request", "privacy_requests", requestId, {});
  return updated;
}

export async function createPrivacyExportBundle(
  db: DB,
  actor: Actor,
  rawInput?: { request_id?: string; expires_hours?: number },
) {
  const org = organization(actor);
  if (rawInput?.request_id) {
    const reqRow = (
      await db.query<{ id: string; org_id: string; user_id: string; request_kind: string; status: string }>(
        `SELECT id, org_id, user_id, request_kind, status FROM privacy_requests WHERE id = $1`, [rawInput.request_id])
    ).rows[0];
    guard(reqRow, "NOT_FOUND", "Privacy request not found.", 404);
    guard(reqRow.org_id === org && reqRow.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "Cross-tenant access denied.", 403);
    guard(reqRow.request_kind === "access_export" && reqRow.status !== "withdrawn",
      "INVALID_STATE", "This privacy request is not an active access request.", 409);
  }
  return queuePrivateArchive(db, actor, actor.id, org, rawInput);
}

// The owner and the staff member who authorized the work are distinct. The
// customer portal, never the staff workspace, is the archive delivery point.
async function queuePrivateArchive(db: DB, actor: Actor, owner: string, org: string,
  rawInput?: { request_id?: string; expires_hours?: number }) {
  const bundleId = uuid();
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hash(rawToken);
  const hours = Math.min(168, Math.max(1, rawInput?.expires_hours ?? 24));
  const row = await one(
    db,
    `INSERT INTO privacy_export_bundles (
       id, request_id, user_id, org_id, status, token_hash, expires_at, created_by
     ) VALUES ($1, $2, $3, $4, 'queued', $5, now() + make_interval(hours => $6), $7)
     RETURNING id, request_id, user_id, org_id, status, expires_at, created_at`,
    [bundleId, rawInput?.request_id ?? null, owner, org, tokenHash, hours, actor.id],
  );
  await db.query(`INSERT INTO outbox_events (type, payload) VALUES ('privacy.export', $1::jsonb)`, [
    JSON.stringify({ bundle_id: bundleId, user_id: owner, org_id: org }),
  ]);
  await audit(db, actor, "queue_privacy_export_bundle", "privacy_export_bundles", bundleId, {});
  return { bundle: row, download_token: rawToken };
}

export async function processPrivacyExportBundleIsolated(bundleId: string, opts?: { simulateFailure?: string }) {
  return transaction(async (db) => {
    const bundle = (
      await db.query<{
        id: string;
        user_id: string;
        org_id: string;
        status: string;
        revoked_at: string | null;
      }>(`SELECT id, user_id, org_id, status, revoked_at::text FROM privacy_export_bundles WHERE id = $1 FOR UPDATE`, [bundleId])
    ).rows[0];
    if (!bundle || bundle.revoked_at || ["ready", "revoked", "expired"].includes(bundle.status)) {
      return { skipped: true, status: bundle?.status ?? "missing" };
    }
    await db.query(`SAVEPOINT sp_priv_bundle_gen`);
    try {
      if (opts?.simulateFailure) {
        throw new Error(opts.simulateFailure);
      }
      const actor: Actor = { id: bundle.user_id, kind: "customer", org: bundle.org_id, roles: [] };
      const payload = await buildCustomerPrivacyExport(db, actor, { skipAudit: true });
      const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
      const sha = hash(buf);
      const fileKey = `privacy-export/${bundle.org_id}/${bundle.id}.json`;
      const storageObjId = uuid();

      await db.query(
        `INSERT INTO private_files (key, data, mime) VALUES ($1, $2, 'application/json')
         ON CONFLICT (key) DO UPDATE SET data = excluded.data, mime = excluded.mime`,
        [fileKey, buf],
      );
      await db.query(
        `INSERT INTO storage_objects (
           id, storage_provider_key, bucket, object_key, org_id, owner_user_id, purpose,
           visibility, original_filename, declared_mime, detected_mime, size_bytes,
           expected_sha256, verified_sha256, status, is_immutable, variant_kind, created_by, verified_at
         ) VALUES ($1, 'local_postgres_fallback', 'qcw-private', $2, $3, $4, 'customer_privacy_export',
                   'private', $5, 'application/json', 'application/json', $6,
                   $7, $7, 'ready', true, 'export', $4, now())`,
        [storageObjId, fileKey, bundle.org_id, bundle.user_id, `${bundle.id}.json`, buf.length, sha],
      );

      const updated = await one(
        db,
        `UPDATE privacy_export_bundles
         SET status = 'ready',
             storage_object_id = $2,
             private_file_key = $3,
             payload_sha256 = $4,
             byte_size = $5,
             included_categories = $6::text[],
             excluded_categories_notice = $7::jsonb,
             error_summary = null,
             updated_at = now()
         WHERE id = $1
         RETURNING id, status, payload_sha256, byte_size, expires_at`,
        [
          bundle.id,
          storageObjId,
          fileKey,
          sha,
          buf.length,
          [
            "user",
            "emails",
            "identities",
            "receiving_profile",
            "address_book",
            "whatsapp_contact",
            "orders",
            "items",
            "charges",
            "receivables",
            "refunds",
            "consents",
            "reports",
            "public_ticket_messages",
            "anonymous_drafts",
            "carts",
            "notifications",
            "privacy_requests",
            "obligations",
          ],
          JSON.stringify(payload.excluded_categories_notice),
        ],
      );
      await db.query(`RELEASE SAVEPOINT sp_priv_bundle_gen`);
      return { skipped: false, bundle: updated };
    } catch (err) {
      await db.query(`ROLLBACK TO SAVEPOINT sp_priv_bundle_gen`);
      await db.query(`RELEASE SAVEPOINT sp_priv_bundle_gen`);
      const msg = err instanceof Error ? err.message.slice(0, 400) : "Export generation failed";
      const failed = await one(
        db,
        `UPDATE privacy_export_bundles
         SET status = 'failed', error_summary = $2, updated_at = now()
         WHERE id = $1 RETURNING id, status, error_summary`,
        [bundle.id, msg],
      );
      return { skipped: false, failed: true, bundle: failed };
    }
  });
}

export async function downloadPrivacyExportBundle(db: DB, actor: Actor, bundleId: string, token?: string) {
  const org = organization(actor);
  const precheck = (
    await db.query<{
      id: string;
      org_id: string;
      user_id: string;
      status: string;
      expires_at: Date;
      revoked_at: Date | null;
    }>(`SELECT id, org_id, user_id, status, expires_at, revoked_at FROM privacy_export_bundles WHERE id = $1`, [bundleId])
  ).rows[0];
  guard(precheck, "NOT_FOUND", "Privacy export bundle not found.", 404);
  guard(precheck.org_id === org && precheck.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "Cannot download another customer export.", 403);
  guard(!precheck.revoked_at && precheck.status !== "revoked", "PRIVACY_EXPORT_REVOKED", "This export archive has been revoked.", 410);
  if (new Date(precheck.expires_at).getTime() <= Date.now()) {
    await pool.query(
      `UPDATE privacy_export_bundles SET status = 'expired', updated_at = now() WHERE id = $1 AND status NOT IN ('expired', 'revoked')`,
      [precheck.id],
    );
    guard(false, "PRIVACY_EXPORT_EXPIRED", "This export archive link has expired.", 410);
  }
  const bundle = (
    await db.query<{
      id: string;
      org_id: string;
      user_id: string;
      status: string;
      private_file_key: string | null;
      token_hash: string | null;
      payload_sha256: string | null;
      expires_at: Date;
      revoked_at: Date | null;
    }>(`SELECT id, org_id, user_id, status, private_file_key, token_hash, payload_sha256, expires_at, revoked_at FROM privacy_export_bundles WHERE id = $1 FOR UPDATE`, [
      bundleId,
    ])
  ).rows[0];
  guard(bundle, "NOT_FOUND", "Privacy export bundle not found.", 404);
  guard(!bundle.revoked_at && bundle.status !== "revoked", "PRIVACY_EXPORT_REVOKED", "This export archive has been revoked.", 410);
  guard(bundle.org_id === org && bundle.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "This archive belongs to another account.", 403);
  guard(bundle.expires_at.getTime() > Date.now(), "PRIVACY_EXPORT_EXPIRED", "This export archive link has expired.", 410);
  guard(bundle.status === "ready" && bundle.private_file_key, "PRIVACY_EXPORT_NOT_READY", "Export archive is not ready yet.", 409);
  if (token) {
    guard(hash(token) === bundle.token_hash, "INVALID_REQUEST", "Invalid export download token.", 403);
  }
  const file = await one<{ data: Buffer; mime: string }>(db, `SELECT data, mime FROM private_files WHERE key = $1`, [bundle.private_file_key]);
  await db.query(
    `UPDATE privacy_export_bundles SET download_count = download_count + 1, last_downloaded_at = now(), updated_at = now() WHERE id = $1`,
    [bundle.id],
  );
  await audit(db, actor, "download_privacy_export_bundle", "privacy_export_bundles", bundle.id, {
    sha256: bundle.payload_sha256,
  });
  return { filename: `${bundle.id}.json`, mime: file.mime, data: file.data, payload_sha256: bundle.payload_sha256 };
}

export async function revokePrivacyExportBundle(db: DB, actor: Actor, bundleId: string) {
  const org = actor.kind === "customer" ? organization(actor) : null;
  if (org === null) role(actor, "super_admin", "support");
  const row = await one<{ id: string; org_id: string; user_id: string }>(
    db,
    `SELECT id, org_id, user_id FROM privacy_export_bundles WHERE id = $1 FOR UPDATE`,
    [bundleId],
  );
  if (org !== null) {
    guard(row.org_id === org && row.user_id === actor.id, "CROSS_TENANT_FORBIDDEN", "Cannot revoke another customer export.", 403);
  }
  const updated = await one(
    db,
    `UPDATE privacy_export_bundles
     SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $2), updated_at = now()
     WHERE id = $1 RETURNING id, status, revoked_at`,
    [bundleId, actor.id],
  );
  await audit(db, actor, "revoke_privacy_export_bundle", "privacy_export_bundles", bundleId, {});
  return updated;
}

/**
 * Shared revocation + cache/queue/share/WA purge + tombstone writer called by BOTH
 * immediate customer account closure and formal SoD privacy erasure execution.
 */
export async function executeAccountRevocationsAndTombstones(
  db: DB,
  actor: Actor,
  params: {
    userId: string;
    orgId: string;
    nextAuthVersion: number;
    reason: string;
    deidentifyProfile?: boolean;
  },
) {
  const { userId, orgId, nextAuthVersion, reason } = params;
  const stats = {
    sessions_revoked: 0,
    challenges_revoked: 0,
    report_shares_revoked: 0,
    business_shares_revoked: 0,
    payment_links_revoked: 0,
    export_bundles_revoked: 0,
    drafts_revoked: 0,
    carts_cancelled: 0,
    whatsapp_withdrawn: 0,
    reminders_suppressed: 0,
    ai_jobs_cancelled: 0,
    ai_caches_invalidated: 0,
  };

  // 1. Sessions, OTP challenges, pending registrations, recovery requests & auth identities
  const sessRes = await db.query(`UPDATE sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
  stats.sessions_revoked = sessRes.rowCount ?? 0;

  const chRes = await db.query(
    `UPDATE verification_challenges SET consumed_at = COALESCE(consumed_at, now())
     WHERE consumed_at IS NULL AND (
       initiator_user_id = $1
       OR target_email IN (SELECT normalized_email FROM user_emails WHERE user_id = $1)
     )`,
    [userId],
  );
  stats.challenges_revoked = chRes.rowCount ?? 0;

  await db.query(
    `DELETE FROM pending_registrations
     WHERE completed_user_id = $1 OR email IN (SELECT normalized_email FROM user_emails WHERE user_id = $1)`,
    [userId],
  );
  await db.query(
    `UPDATE recovery_requests SET state = 'rejected' WHERE user_id = $1 AND state NOT IN ('executed', 'rejected')`,
    [userId],
  );
  await db.query(
    `UPDATE auth_identities SET status = 'revoked', email_id = NULL${params.deidentifyProfile ? ", provider_email = NULL" : ""} WHERE user_id = $1 AND status <> 'revoked'`,
    [userId],
  );
  await db.query(`UPDATE user_emails SET is_primary = false, login_enabled = false WHERE user_id = $1`, [userId]);

  await recordRevocationTombstone(db, {
    entityType: "customer_account_closure",
    entityId: userId,
    minAuthGeneration: nextAuthVersion,
    revokedBy: actor.id,
    reason,
    details: { min_auth_version: nextAuthVersion },
  });
  await recordRevocationTombstone(db, {
    entityType: "customer_session_revocation",
    entityId: userId,
    minAuthGeneration: nextAuthVersion,
    revokedBy: actor.id,
    reason,
    details: { min_auth_version: nextAuthVersion },
  });

  // 2. Public report share tokens & payment links & private export bundles
  const rsRes = await db.query<{ id: string }>(
    `UPDATE report_shares rs SET revoked_at = COALESCE(rs.revoked_at, now())
     FROM reports r JOIN orders o ON o.id = r.order_id
     WHERE rs.report_id = r.id AND o.org_id = $1 AND rs.revoked_at IS NULL
     RETURNING rs.id`,
    [orgId],
  );
  stats.report_shares_revoked = rsRes.rows.length;
  for (const r of rsRes.rows) {
    await recordRevocationTombstone(db, {
      entityType: "report_share_revocation",
      entityId: String(r.id),
      revokedBy: actor.id,
      reason,
      details: { table: "report_shares", org_id: orgId },
    });
  }

  const brsRes = await db.query<{ id: string }>(
    `UPDATE business_report_shares
     SET revoked_at = COALESCE(revoked_at, now()),
         revoked_by = COALESCE(revoked_by, $2),
         revoke_reason = COALESCE(revoke_reason, $3)
     WHERE org_id = $1 AND revoked_at IS NULL
     RETURNING id`,
    [orgId, actor.id, reason],
  );
  stats.business_shares_revoked = brsRes.rows.length;
  for (const r of brsRes.rows) {
    await recordRevocationTombstone(db, {
      entityType: "report_share_revocation",
      entityId: String(r.id),
      revokedBy: actor.id,
      reason,
      details: { table: "business_report_shares", org_id: orgId },
    });
  }

  const plRes = await db.query<{ id: string }>(
    `UPDATE billing_payment_links
     SET state = 'revoked', revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $2),
         revoke_reason = COALESCE(revoke_reason, $3), updated_at = now()
     WHERE org_id = $1 AND state = 'active'
     RETURNING id`,
    [orgId, actor.id, reason],
  );
  stats.payment_links_revoked = plRes.rows.length;
  for (const l of plRes.rows) {
    await recordRevocationTombstone(db, {
      entityType: "payment_link_revocation",
      entityId: String(l.id),
      revokedBy: actor.id,
      reason,
      details: { org_id: orgId },
    });
  }

  const expRes = await db.query(
    `UPDATE privacy_export_bundles
     SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $2), updated_at = now()
     WHERE org_id = $1 AND status IN ('queued', 'generating', 'ready')`,
    [orgId, actor.id],
  );
  stats.export_bundles_revoked = expRes.rowCount ?? 0;

  // 3. Anonymous drafts & open unconverted carts
  const draftRes = await db.query(
    `UPDATE anonymous_estimate_drafts
     SET status = 'expired', updated_at = now()
     WHERE (claimed_by_user_id = $1 OR claimed_org_id = $2) AND status IN ('active', 'claimed')`,
    [userId, orgId],
  );
  stats.drafts_revoked = draftRes.rowCount ?? 0;
  const cartRes = await db.query(
    `UPDATE commerce_carts SET status = 'abandoned', updated_at = now()
     WHERE org_id = $1 AND converted_order_id IS NULL AND status NOT IN ('abandoned', 'converted', 'expired')`,
    [orgId],
  );
  stats.carts_cancelled = cartRes.rowCount ?? 0;

  // 4. WhatsApp contact withdrawal + reminder suppression
  const waRows = (
    await db.query<{ id: string; phone_hash: string; consent_purpose: string | null; consent_policy_version: string | null }>(
      `UPDATE customer_whatsapp_contacts
       SET verification_status = 'revoked',
           consent_status = 'withdrawn',
           consent_withdrawn_at = COALESCE(consent_withdrawn_at, now()),
           ${params.deidentifyProfile ? "masked_phone = '****'," : ""}
           updated_at = now()
       WHERE user_id = $1 AND org_id = $2
         AND (verification_status <> 'revoked' OR consent_status <> 'withdrawn')
       RETURNING id, phone_hash, consent_purpose, consent_policy_version`,
      [userId, orgId],
    )
  ).rows;
  for (const w of waRows) {
    await db.query(
      `INSERT INTO whatsapp_consent_events (contact_id, user_id, org_id, action, purpose, policy_version, source, phone_hash)
       VALUES ($1, $2, $3, 'withdrawn', $4, $5, $6, $7)`,
      [w.id, userId, orgId, w.consent_purpose, w.consent_policy_version, "privacy_closure_revocation", w.phone_hash],
    );
  }
  stats.whatsapp_withdrawn = waRows.length;

  const ncdRes = await db.query(
    `UPDATE notification_channel_deliveries
     SET state = 'suppressed', error_code = 'ACCOUNT_CLOSED_SUPPRESSED', updated_at = now()
     WHERE recipient_user_id = $1 AND channel IN ('email', 'whatsapp') AND state IN ('queued', 'deferred')`,
    [userId],
  );
  const bprRes = await db.query(
    `UPDATE billing_payment_reminders
     SET state = 'stopped_canceled', stopped_at = COALESCE(stopped_at, now()), stop_reason = $2, updated_at = now()
     WHERE org_id = $1 AND state IN ('scheduled', 'queued')`,
    [orgId, reason.slice(0, 120)],
  );
  const gsrRes = await db.query(
    `UPDATE golden_sample_reminder_deliveries
     SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, now()), cancel_reason = $2, updated_at = now()
     WHERE org_id = $1 AND status = 'queued'`,
    [orgId, reason.slice(0, 280)],
  );
  stats.reminders_suppressed = (ncdRes.rowCount ?? 0) + (bprRes.rowCount ?? 0) + (gsrRes.rowCount ?? 0);

  await recordRevocationTombstone(db, {
    entityType: "whatsapp_consent_revocation",
    entityId: userId,
    revokedBy: actor.id,
    reason,
    details: { org_id: orgId },
  });

  // 5. AI translation queues & tenant cache invalidation
  const aiJobsRes = await db.query<{ id: string }>(
    `UPDATE ai_translation_jobs
     SET status = 'cancelled', last_error_code = 'ACCOUNT_CLOSED', last_error_summary = $2, updated_at = now()
     WHERE tenant_scope_key = $1 AND status IN ('queued', 'retry_wait', 'running')
     RETURNING id`,
    [`org:${orgId}`, reason.slice(0, 200)],
  );
  if (aiJobsRes.rows.length > 0) {
    await db.query(
      `UPDATE ai_translation_job_items SET status = 'cancelled', updated_at = now()
       WHERE job_id = ANY($1::uuid[]) AND status IN ('queued', 'failed')`,
      [aiJobsRes.rows.map((r) => String(r.id))],
    );
  }
  stats.ai_jobs_cancelled = aiJobsRes.rows.length;
  const cachePurge = await invalidateTenantTranslationCacheInternal(db, `org:${orgId}`);
  stats.ai_caches_invalidated = cachePurge.invalidated_count;

  await recordRevocationTombstone(db, {
    entityType: "ai_cache_purge",
    entityId: orgId,
    revokedBy: actor.id,
    reason,
    details: { tenant_scope_key: `org:${orgId}`, cancelled_job_count: stats.ai_jobs_cancelled },
  });

  // 6. Optional PII de-identification (keeping financial/order/receiving-code immutability intact)
  if (params.deidentifyProfile) {
    await db.query(
      `UPDATE users SET display_name = NULL, updated_at = now() WHERE id = $1 AND display_name IS NOT NULL`,
      [userId],
    );
    await db.query(
      `UPDATE customer_address_book
       SET recipient_name = 'REDACTED',
           contact_phone_raw = 'REDACTED',
           contact_phone_normalized = NULL,
           detail_address = 'REDACTED',
           raw_input_text = NULL,
           status = 'archived',
           archived_at = COALESCE(archived_at, now()),
           updated_by = $2,
           updated_at = now()
       WHERE org_id = $1 AND status <> 'archived'`,
      [orgId, actor.id],
    );
    await db.query(
      `UPDATE customer_receiving_code_history SET status = 'revoked', rotation_reason = $2, retired_at = COALESCE(retired_at, now())
       WHERE user_id = $1 AND org_id = $3 AND status = 'active'`,
      [userId, reason, orgId],
    );
    await recordRevocationTombstone(db, {
      entityType: "privacy_deidentification",
      entityId: userId,
      minAuthGeneration: nextAuthVersion,
      revokedBy: actor.id,
      reason,
      details: { org_id: orgId, mode: "controlled_deidentify" },
    });
  }

  return stats;
}

export async function restrictCustomerAccountForClosure(db: DB, actor: Actor, sessionHash: string, rawInput?: unknown) {
  await requireCustomerReauth(db, actor, sessionHash);
  const input = z.object({ reason: z.string().trim().min(2).max(500).optional() }).parse(rawInput ?? {});
  const org = organization(actor);
  await lock(db, "org:" + org);
  const u = await one<{ id: string; status: string }>(db, `SELECT id, status FROM users WHERE id = $1 FOR UPDATE`, [actor.id]);
  guard(u.status !== "closed", "ACCOUNT_CLOSED", "This account is already closed.", 409);

  await lock(db, `customer_b2b_profile:${org}`);
  const existingProfile = (
    await db.query<{ profile_version: number; service_restriction_status: string }>(
      `SELECT profile_version, service_restriction_status FROM customer_b2b_profiles WHERE org_id = $1`,
      [org],
    )
  ).rows[0];
  const reasonText = input.reason ?? "Customer froze new orders while settling obligations before closure";
  const currentRestriction = existingProfile?.service_restriction_status ?? "active";
  let resultStatus = currentRestriction;

  if (currentRestriction === "active") {
    const nextVersion = existingProfile ? existingProfile.profile_version + 1 : 1;
    const savedProfile = await one<Record<string, unknown>>(
      db,
      `INSERT INTO customer_b2b_profiles (
         org_id, service_restriction_status, service_restriction_reason, profile_version, updated_by, updated_at
       ) VALUES ($1, 'restricted', $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE SET
         service_restriction_status = 'restricted',
         service_restriction_reason = EXCLUDED.service_restriction_reason,
         profile_version = EXCLUDED.profile_version,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [org, reasonText, nextVersion, actor.id],
    );
    await db.query(
      `INSERT INTO customer_profile_audit_snapshots (
         org_id, snapshot_kind, profile_version, snapshot_payload, actor_user_id, reason
       ) VALUES ($1, 'service_restriction_change', $2, $3::jsonb, $4, $5)`,
      [org, nextVersion, JSON.stringify(savedProfile), actor.id, reasonText],
    );
    await db.query(
      `INSERT INTO account_security_events (user_id, actor_id, kind, outcome, request_id)
       VALUES ($1, $1, 'customer_restricted_for_closure', 'succeeded', $2)`,
      [actor.id, uuid()],
    );
    resultStatus = "restricted";
  }

  const obligations = await evaluateCustomerClosureObligations(db, actor.id, org);
  await audit(db, actor, "restrict_customer_for_closure", "users", actor.id, {
    reason: reasonText,
    service_restriction_status: resultStatus,
    can_close_immediately: obligations.can_close_immediately,
  });
  return { status: resultStatus, service_restriction_status: resultStatus, user_status: u.status, obligations };
}

export async function listStaffPrivacyRequests(db: DB, actor: Actor, filters?: { status?: string; q?: string; page?: number }) {
  role(actor, "super_admin", "support");
  const conds: string[] = [];
  const args: unknown[] = [];
  if (filters?.status && filters.status !== "all") {
    args.push(filters.status);
    conds.push(`pr.status = $${args.length}`);
  }
  if (filters?.q?.trim()) {
    args.push(`%${filters.q.trim()}%`);
    conds.push(`(pr.public_no ILIKE $${args.length} OR crp.receiving_code ILIKE $${args.length})`);
  }
  const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const page = filters?.page ?? 1;
  guard(Number.isSafeInteger(page) && page > 0 && page <= 1000000, "INVALID_REQUEST", "Invalid queue page.", 422);
  const limit = filters?.page ? 25 : 100;
  args.push(limit, (page - 1) * limit);
  const rows = (
    await db.query(
      `SELECT pr.id, pr.public_no, pr.user_id, pr.org_id, pr.linked_ticket_id, pr.request_kind, pr.status,
              pr.identity_verified_at, pr.reviewed_by, pr.approved_by, pr.approved_at, pr.executed_at,
              pr.created_at, pr.updated_at, crp.receiving_code, t.state AS linked_ticket_state,
              pr.created_at + interval '30 days' AS reply_due_at, count(*) OVER()::int AS full_count
       FROM privacy_requests pr
       LEFT JOIN customer_receiving_profiles crp ON crp.user_id = pr.user_id
       LEFT JOIN tickets t ON t.id = pr.linked_ticket_id
       ${whereSql}
       ORDER BY (pr.status IN ('completed','withdrawn','partially_retained')),pr.created_at,pr.id
       LIMIT $${args.length - 1} OFFSET $${args.length}`,
      args,
    )
  ).rows;
  return { rows, total: rows[0]?.full_count ?? 0, page, limit };
}

export async function getStaffPrivacyRequestDetail(db: DB, actor: Actor, requestId: string) {
  role(actor, "super_admin", "support");
  const request = (
    await db.query(
      `SELECT pr.*, crp.receiving_code, t.state AS linked_ticket_state, t.public_no AS linked_ticket_public_no,
              pr.created_at + interval '30 days' AS reply_due_at, u.status AS account_status
       FROM privacy_requests pr JOIN users u ON u.id=pr.user_id
       LEFT JOIN customer_receiving_profiles crp ON crp.user_id = pr.user_id
       LEFT JOIN tickets t ON t.id = pr.linked_ticket_id
       WHERE pr.id = $1`,
      [requestId],
    )
  ).rows[0];
  guard(request, "NOT_FOUND", "Privacy request not found.", 404);
  const liveObligations = await evaluateCustomerClosureObligations(db, String(request.user_id), String(request.org_id));
  const tasks = (
    await db.query(`SELECT * FROM privacy_request_tasks WHERE request_id = $1 ORDER BY task_category`, [requestId])
  ).rows;
  const policies = (await db.query(`SELECT * FROM privacy_retention_policies WHERE status = 'active' ORDER BY category_code`)).rows;
  const archives = (await db.query(
    `SELECT CASE WHEN status<>'revoked' AND expires_at<=now() THEN 'expired' ELSE status END AS status,
            byte_size,created_at,expires_at,download_count,revoked_at
     FROM privacy_export_bundles WHERE request_id=$1 AND user_id=$2 AND org_id=$3 ORDER BY created_at DESC`,
    [requestId, request.user_id, request.org_id])).rows;
  const revocations = (await db.query(
    `SELECT entity_type, count(*)::int AS affected, max(revoked_at) AS recorded_at,
            count(last_replayed_at)::int AS replayed
     FROM recovery_revocation_tombstones WHERE reason=ANY($1::text[])
     GROUP BY entity_type ORDER BY entity_type`, [[`Privacy request ${requestId}`, `Privacy erasure request ${requestId}`]])).rows;
  return { request, live_obligations: liveObligations, tasks, policies, archives, revocations };
}

export async function reviewPrivacyRequest(
  db: DB,
  actor: Actor,
  requestId: string,
  rawInput?: unknown,
) {
  role(actor, "super_admin", "support");
  const input = z
    .object({
      note: z.string().trim().min(2).max(1000).optional(),
      mark_identity_verified: z.boolean().default(false),
      identity_verification_method: z.string().trim().min(2).max(80).optional(),
      allow_partial_retention_review: z.boolean().default(false),
    })
    .parse(rawInput ?? {});

  const reqRow = await one<{
    id: string;
    user_id: string;
    org_id: string;
    request_kind: PrivacyRequestKind;
    status: PrivacyRequestStatus;
    approved_by: string | null;
    identity_verified_at: string | null;
  }>(
    db,
    `SELECT id, user_id, org_id, request_kind, status, approved_by, identity_verified_at::text
     FROM privacy_requests WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  guard(
    !reqRow.approved_by &&
      !["completed", "partially_retained", "withdrawn", "processing", "failed_retryable"].includes(reqRow.status),
    "PRIVACY_REQUEST_TERMINAL",
    "This privacy request cannot be re-reviewed in its current state.",
    409,
  );

  const obligations = await evaluateCustomerClosureObligations(db, reqRow.user_id, reqRow.org_id);
  const impactCounts = (
    await db.query<{
      sessions: number;
      report_shares: number;
      business_shares: number;
      payment_links: number;
      drafts: number;
      wa_contacts: number;
      ai_jobs: number;
      storage_objects_total: number;
      report_cited_objects: number;
      legal_hold_objects: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM sessions WHERE user_id = $1 AND revoked_at IS NULL) AS sessions,
         (SELECT count(*)::int FROM report_shares rs JOIN reports r ON r.id = rs.report_id JOIN orders o ON o.id = r.order_id WHERE o.org_id = $2 AND rs.revoked_at IS NULL) AS report_shares,
         (SELECT count(*)::int FROM business_report_shares WHERE org_id = $2 AND revoked_at IS NULL) AS business_shares,
         (SELECT count(*)::int FROM billing_payment_links WHERE org_id = $2 AND state = 'active') AS payment_links,
         (SELECT count(*)::int FROM anonymous_estimate_drafts WHERE (claimed_by_user_id = $1 OR claimed_org_id = $2) AND status IN ('active', 'claimed')) AS drafts,
         (SELECT count(*)::int FROM customer_whatsapp_contacts WHERE user_id = $1 AND org_id = $2 AND consent_status = 'granted') AS wa_contacts,
         (SELECT count(*)::int FROM ai_translation_jobs WHERE tenant_scope_key = $3 AND status IN ('queued', 'retry_wait', 'running')) AS ai_jobs,
         (SELECT count(*)::int FROM storage_objects WHERE org_id = $2 AND status <> 'archived') AS storage_objects_total,
         (SELECT count(DISTINCT so.id)::int FROM storage_objects so
          WHERE so.org_id = $2 AND (
            EXISTS (SELECT 1 FROM report_render_artifacts rra WHERE rra.storage_object_id = so.id)
            OR EXISTS (
              SELECT 1 FROM media_evidence_records mer
              JOIN media_evidence_links mel ON mel.evidence_id = mer.id AND mel.status = 'active'
              WHERE (mer.original_object_id = so.id OR so.parent_object_id = mer.original_object_id)
                AND (mel.entity_type = 'report_version' OR mel.link_role = 'report_citation')
            )
          )) AS report_cited_objects,
         (SELECT count(*)::int FROM storage_objects WHERE org_id = $2 AND legal_hold = true) AS legal_hold_objects`,
      [reqRow.user_id, reqRow.org_id, `org:${reqRow.org_id}`],
    )
  ).rows[0]!;

  guard(!input.mark_identity_verified || input.identity_verification_method,
    "PRIVACY_IDENTITY_UNVERIFIED", "Record the identity verification method, not identity documents.", 409);
  const verifiedAt = reqRow.identity_verified_at || (input.mark_identity_verified ? new Date().toISOString() : null);
  const blockedByObligations =
    reqRow.request_kind === "erasure_closure" && !obligations.can_close_immediately && !input.allow_partial_retention_review;
  const nextStatus: PrivacyRequestStatus = blockedByObligations
    ? "obligations_blocking"
    : !verifiedAt
      ? "identity_verification_pending"
      : "approval_pending";

  const categoriesToSeed: PrivacyTaskCategory[] =
    reqRow.request_kind === "access_export"
      ? ["sessions_and_tokens", "external_processors_manual_checklist"]
      : reqRow.request_kind === "consent_withdrawal"
        ? ["notifications_and_whatsapp", "ai_cache_and_queues"]
        : reqRow.request_kind === "rectification"
          ? ["profile_and_pii_deidentification"]
          : [...PRIVACY_TASK_CATEGORIES];

  for (const cat of categoriesToSeed) {
    await db.query(
      `INSERT INTO privacy_request_tasks (request_id, task_category, status)
       VALUES ($1, $2, 'pending')
       ON CONFLICT (request_id, task_category) DO NOTHING`,
      [requestId, cat],
    );
  }

  const updated = await one(
    db,
    `UPDATE privacy_requests
     SET status = $2,
         identity_verified_at = COALESCE(identity_verified_at, $3::timestamptz),
         identity_verification_method = COALESCE(identity_verification_method, $4),
         obligations_snapshot = $5::jsonb,
         impact_snapshot = $6::jsonb,
         reviewed_by = $7,
         reviewed_at = now(),
         review_note = $8,
         updated_at = now()
     WHERE id = $1 RETURNING *`,
    [
      requestId,
      nextStatus,
      verifiedAt,
      input.mark_identity_verified ? (input.identity_verification_method ?? "staff_verified") : null,
      JSON.stringify(obligations),
      JSON.stringify({ ...impactCounts, retention_only: reqRow.request_kind === "erasure_closure" && !obligations.can_close_immediately }),
      actor.id,
      input.note ?? null,
    ],
  );
  await audit(db, actor, "review_privacy_request", "privacy_requests", requestId, {
    status: nextStatus,
    blocking_count: obligations.blocking_obligations.length,
  });
  return { request: updated, live_obligations: obligations, impact_snapshot: impactCounts };
}

export async function approvePrivacyRequest(
  db: DB,
  actor: Actor,
  requestId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = z.object({ note: z.string().trim().min(2).max(1000).optional() }).parse(rawInput ?? {});

  const reqRow = await one<{
    id: string;
    user_id: string;
    org_id: string;
    request_kind: PrivacyRequestKind;
    status: PrivacyRequestStatus;
    reviewed_by: string | null;
    approved_by: string | null;
    identity_verified_at: string | null;
    retention_only: boolean;
  }>(
    db,
    `SELECT id, user_id, org_id, request_kind, status, reviewed_by, approved_by, identity_verified_at::text,
            coalesce((impact_snapshot->>'retention_only')::boolean,
              (obligations_snapshot->>'can_close_immediately')::boolean IS FALSE) AS retention_only
     FROM privacy_requests WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  guard(!reqRow.approved_by, "INVALID_STATE", "Approval is already recorded.", 409);
  guard(reqRow.reviewed_by, "PRIVACY_REVIEW_REQUIRED", "Privacy request must be reviewed before final approval.", 409);
  guard(reqRow.reviewed_by !== actor.id, "SELF_REVIEW_FORBIDDEN", "An independent super_admin must approve privacy execution.", 403);
  guard(reqRow.identity_verified_at, "PRIVACY_IDENTITY_UNVERIFIED", "Customer identity verification is required before approval.", 409);
  guard(reqRow.status === "approval_pending", "INVALID_STATE", `Cannot approve privacy request in status '${reqRow.status}'.`, 409);

  const obligations = await evaluateCustomerClosureObligations(db, reqRow.user_id, reqRow.org_id);
  guard(reqRow.request_kind !== "erasure_closure" || reqRow.retention_only || obligations.can_close_immediately,
    "PRIVACY_REVIEW_REQUIRED", "New obligations require a fresh review before approval.", 409);
  const updated = await one(
    db,
    `UPDATE privacy_requests
     SET approved_by = $2,
         impact_snapshot = impact_snapshot || jsonb_build_object('retention_only',$5::boolean),
         approved_at = now(),
         approval_note = $3,
         obligations_snapshot = $4::jsonb,
         updated_at = now()
     WHERE id = $1 RETURNING *`,
    [requestId, actor.id, input.note ?? "Approved for controlled execution", JSON.stringify(obligations),
      reqRow.request_kind === "erasure_closure" && reqRow.retention_only],
  );
  await audit(db, actor, "approve_privacy_request", "privacy_requests", requestId, {
    can_close_immediately: obligations.can_close_immediately,
  });
  return updated;
}

export async function executePrivacyRequest(
  db: DB,
  actor: Actor,
  requestId: string,
  rawInput: unknown,
  sessionHash: string,
  internalOpts?: { failTaskCategory?: PrivacyTaskCategory },
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = z
    .object({
      close_account_if_eligible: z.boolean().default(true),
    })
    .parse(rawInput ?? {});

  const reqRow = await one<{
    id: string;
    user_id: string;
    org_id: string;
    request_kind: PrivacyRequestKind;
    status: PrivacyRequestStatus;
    reviewed_by: string | null;
    approved_by: string | null;
    retention_only: boolean;
  }>(
    db,
    `SELECT id, user_id, org_id, request_kind, status, reviewed_by, approved_by,
            coalesce((impact_snapshot->>'retention_only')::boolean,
              (obligations_snapshot->>'can_close_immediately')::boolean IS FALSE) AS retention_only
     FROM privacy_requests WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  guard(reqRow.approved_by && reqRow.reviewed_by && reqRow.approved_by !== reqRow.reviewed_by, "PRIVACY_NOT_APPROVED", "Independent SoD approval is required before execution.", 409);
  guard(
    ["approval_pending", "processing", "failed_retryable"].includes(reqRow.status),
    "PRIVACY_REQUEST_TERMINAL",
    `Cannot execute privacy request in status '${reqRow.status}'.`,
    409,
  );

  await lock(db, "org:" + reqRow.org_id);
  const live = await evaluateCustomerClosureObligations(db, reqRow.user_id, reqRow.org_id);
  // A review permitting partial retention does not become a deletion approval
  // because a payment or shipment settled between review and execution.
  const obligations = { ...live, can_close_immediately: live.can_close_immediately &&
    !reqRow.retention_only && input.close_account_if_eligible };
  await db.query(`UPDATE privacy_requests SET status = 'processing', failure_reason = NULL, updated_at = now() WHERE id = $1`, [requestId]);

  const tasks = (
    await db.query<{ id: string; task_category: PrivacyTaskCategory; status: string }>(
      `SELECT id, task_category, status FROM privacy_request_tasks WHERE request_id = $1 ORDER BY task_category`,
      [requestId],
    )
  ).rows;

  const uRow = await one<{ id: string; auth_version: number; status: string }>(
    db,
    `SELECT id, auth_version, status FROM users WHERE id = $1 FOR UPDATE`,
    [reqRow.user_id],
  );
  const nextAuthVersion = uRow.auth_version + 1;

  if (reqRow.request_kind === "access_export") {
    guard(uRow.status !== "closed", "INVALID_STATE", "Cannot prepare a private archive for a closed account.", 409);
    const existing = await db.query(
      `SELECT 1 FROM privacy_export_bundles WHERE request_id=$1 AND user_id=$2 AND org_id=$3
       AND status IN ('queued','generating','ready') AND revoked_at IS NULL AND expires_at>now() LIMIT 1`,
      [requestId, reqRow.user_id, reqRow.org_id]);
    if (!existing.rowCount) await queuePrivateArchive(db, actor, reqRow.user_id, reqRow.org_id, {request_id:requestId});
  }

  for (const t of tasks) {
    if (["completed", "retained_legal_exception", "skipped"].includes(t.status)) continue;
    const sp = `sp_priv_${uuid().replace(/-/g, "").slice(0, 12)}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      if (internalOpts?.failTaskCategory === t.task_category) {
        throw new Error(`Simulated execution failure for ${t.task_category}`);
      }
      let nextTaskStatus: "completed" | "retained_legal_exception" | "manual_action_required" | "skipped" = "completed";
      let affected = 0;
      let retained = 0;
      let evidence: Record<string, unknown> = {};

      if (t.task_category === "sessions_and_tokens") {
        if (reqRow.request_kind === "erasure_closure" && obligations.can_close_immediately) {
          const s = await db.query(`UPDATE sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1 AND revoked_at IS NULL`, [reqRow.user_id]);
          const ch = await db.query(
            `UPDATE verification_challenges SET consumed_at = COALESCE(consumed_at, now()) WHERE consumed_at IS NULL AND initiator_user_id = $1`,
            [reqRow.user_id],
          );
          await recordRevocationTombstone(db, {
            entityType: "customer_session_revocation",
            entityId: reqRow.user_id,
            minAuthGeneration: nextAuthVersion,
            revokedBy: actor.id,
            reason: `Privacy request ${requestId}`,
            details: { request_id: requestId },
          });
          affected = (s.rowCount ?? 0) + (ch.rowCount ?? 0);
          evidence = { sessions_revoked: s.rowCount ?? 0, challenges_revoked: ch.rowCount ?? 0 };
        } else if (reqRow.request_kind === "access_export") {
          nextTaskStatus = "skipped";
          evidence = { reason: "Access export does not revoke active customer sessions." };
        } else {
          nextTaskStatus = "retained_legal_exception";
          retained = obligations.blocking_obligations.length;
          evidence = { reason: "Active fulfillment/billing obligations remain; restricted settlement access preserved." };
        }
      } else if (t.task_category === "report_shares_and_payment_links") {
        const rs = await db.query<{ id: string }>(
          `UPDATE report_shares rs SET revoked_at = COALESCE(rs.revoked_at, now())
           FROM reports r JOIN orders o ON o.id = r.order_id
           WHERE rs.report_id = r.id AND o.org_id = $1 AND rs.revoked_at IS NULL RETURNING rs.id`,
          [reqRow.org_id],
        );
        const brs = await db.query<{ id: string }>(
          `UPDATE business_report_shares
           SET revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $2), revoke_reason = 'Privacy erasure request'
           WHERE org_id = $1 AND revoked_at IS NULL RETURNING id`,
          [reqRow.org_id, actor.id],
        );
        const pl = obligations.can_close_immediately
          ? await db.query<{ id: string }>(
              `UPDATE billing_payment_links
               SET state = 'revoked', revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $2),
                   revoke_reason = 'Privacy erasure request', updated_at = now()
               WHERE org_id = $1 AND state = 'active' RETURNING id`,
              [reqRow.org_id, actor.id],
            )
          : { rows: [] };
        for (const r of [...rs.rows, ...brs.rows]) {
          await recordRevocationTombstone(db, {
            entityType: "report_share_revocation",
            entityId: String(r.id),
            revokedBy: actor.id,
            reason: `Privacy request ${requestId}`,
            details: { request_id: requestId, org_id: reqRow.org_id },
          });
        }
        for (const l of pl.rows) {
          await recordRevocationTombstone(db, {
            entityType: "payment_link_revocation",
            entityId: String(l.id),
            revokedBy: actor.id,
            reason: `Privacy request ${requestId}`,
            details: { request_id: requestId, org_id: reqRow.org_id },
          });
        }
        affected = rs.rows.length + brs.rows.length + pl.rows.length;
        evidence = { report_shares_revoked: rs.rows.length, business_shares_revoked: brs.rows.length, payment_links_revoked: pl.rows.length };
      } else if (t.task_category === "anonymous_drafts_and_claims") {
        const d = await db.query(
          `UPDATE anonymous_estimate_drafts SET status = 'expired', updated_at = now()
           WHERE (claimed_by_user_id = $1 OR claimed_org_id = $2) AND status IN ('active', 'claimed')`,
          [reqRow.user_id, reqRow.org_id],
        );
        const c = await db.query(
          `UPDATE commerce_carts SET status = 'abandoned', updated_at = now()
           WHERE org_id = $1 AND converted_order_id IS NULL AND status NOT IN ('abandoned', 'converted', 'expired')`,
          [reqRow.org_id],
        );
        affected = (d.rowCount ?? 0) + (c.rowCount ?? 0);
        evidence = { drafts_expired: d.rowCount ?? 0, carts_abandoned: c.rowCount ?? 0 };
      } else if (t.task_category === "notifications_and_whatsapp") {
        const wa = (
          await db.query<{ id: string; phone_hash: string; consent_purpose: string | null; consent_policy_version: string | null }>(
            `UPDATE customer_whatsapp_contacts
             SET verification_status = 'revoked', consent_status = 'withdrawn',
                 consent_withdrawn_at = COALESCE(consent_withdrawn_at, now()), updated_at = now()
             WHERE user_id = $1 AND org_id = $2 AND (verification_status <> 'revoked' OR consent_status <> 'withdrawn')
             RETURNING id, phone_hash, consent_purpose, consent_policy_version`,
            [reqRow.user_id, reqRow.org_id],
          )
        ).rows;
        for (const w of wa) {
          await db.query(
            `INSERT INTO whatsapp_consent_events (contact_id, user_id, org_id, action, purpose, policy_version, source, phone_hash)
             VALUES ($1, $2, $3, 'withdrawn', $4, $5, 'privacy_request_execution', $6)`,
            [w.id, reqRow.user_id, reqRow.org_id, w.consent_purpose, w.consent_policy_version, w.phone_hash],
          );
        }
        const sup = await db.query(
          `UPDATE notification_channel_deliveries
           SET state = 'suppressed', error_code = 'PRIVACY_CONSENT_WITHDRAWN', updated_at = now()
           WHERE recipient_user_id = $1 AND channel = 'whatsapp' AND state IN ('queued', 'deferred')`,
          [reqRow.user_id],
        );
        await recordRevocationTombstone(db, {
          entityType: "whatsapp_consent_revocation",
          entityId: reqRow.user_id,
          revokedBy: actor.id,
          reason: `Privacy request ${requestId}`,
          details: { org_id: reqRow.org_id },
        });
        affected = wa.length + (sup.rowCount ?? 0);
        evidence = { whatsapp_withdrawn: wa.length, whatsapp_queued_suppressed: sup.rowCount ?? 0 };
      } else if (t.task_category === "ai_cache_and_queues") {
        const jobs = await db.query<{ id: string }>(
          `UPDATE ai_translation_jobs
           SET status = 'cancelled', last_error_code = 'PRIVACY_ERASURE', last_error_summary = 'Cancelled by privacy request', updated_at = now()
           WHERE tenant_scope_key = $1 AND status IN ('queued', 'retry_wait', 'running') RETURNING id`,
          [`org:${reqRow.org_id}`],
        );
        if (jobs.rows.length > 0) {
          await db.query(
            `UPDATE ai_translation_job_items SET status = 'cancelled', updated_at = now()
             WHERE job_id = ANY($1::uuid[]) AND status IN ('queued', 'failed')`,
            [jobs.rows.map((r) => String(r.id))],
          );
        }
        const cache = await invalidateTenantTranslationCacheInternal(db, `org:${reqRow.org_id}`);
        await recordRevocationTombstone(db, {
          entityType: "ai_cache_purge",
          entityId: reqRow.org_id,
          revokedBy: actor.id,
          reason: `Privacy request ${requestId}`,
          details: { tenant_scope_key: `org:${reqRow.org_id}` },
        });
        affected = jobs.rows.length + cache.invalidated_count;
        evidence = { ai_jobs_cancelled: jobs.rows.length, ai_cache_invalidated: cache.invalidated_count };
      } else if (t.task_category === "profile_and_pii_deidentification") {
        if (reqRow.request_kind === "rectification") {
          affected = 0;
          evidence = { mode: "rectification_verified_no_erasure", archived_addresses: 0 };
        } else if (!obligations.can_close_immediately) {
          nextTaskStatus = "retained_legal_exception";
          retained = obligations.blocking_obligations.length;
          evidence = { reason: "Blocked by active business/custody obligations; profile retained until settled." };
        } else {
          const addr = await db.query(
            `UPDATE customer_address_book
             SET recipient_name = 'REDACTED', contact_phone_raw = 'REDACTED', contact_phone_normalized = NULL,
                 detail_address = 'REDACTED', raw_input_text = NULL, status = 'archived',
                 archived_at = COALESCE(archived_at, now()), updated_by = $2, updated_at = now()
             WHERE org_id = $1 AND status <> 'archived'`,
            [reqRow.org_id, actor.id],
          );
          await db.query(`UPDATE users SET display_name = NULL, updated_at = now() WHERE id = $1`, [reqRow.user_id]);
          await db.query(`UPDATE auth_identities SET status = 'revoked', email_id = NULL, provider_email = NULL WHERE user_id = $1`, [
            reqRow.user_id,
          ]);
          await db.query(`UPDATE user_emails SET is_primary = false, login_enabled = false WHERE user_id = $1`, [reqRow.user_id]);
          await recordRevocationTombstone(db, {
            entityType: "privacy_deidentification",
            entityId: reqRow.user_id,
            minAuthGeneration: nextAuthVersion,
            revokedBy: actor.id,
            reason: `Privacy request ${requestId}`,
            details: { org_id: reqRow.org_id },
          });
          affected = addr.rowCount ?? 0;
          evidence = { archived_addresses: addr.rowCount ?? 0, mode: "deidentified" };
        }
      } else if (t.task_category === "media_and_ocr_retention_check") {
        if (reqRow.request_kind === "erasure_closure" && !obligations.can_close_immediately) {
          nextTaskStatus = "retained_legal_exception";
          retained = obligations.blocking_obligations.length;
          evidence = {
            reason: "Blocked by active business/custody obligations; media and OCR evidence retained until settled.",
          };
        } else {
          // Protect ANY storage object on legal hold, Golden Sample seal photos, or cited by reports (including superseded/qa_approved versions).
          const protectedRows = (
            await db.query<{ id: string }>(
              `SELECT DISTINCT so.id FROM storage_objects so
               WHERE so.org_id = $1 AND so.status <> 'archived'
                 AND (
                   so.legal_hold = true
                   OR EXISTS (SELECT 1 FROM report_render_artifacts rra WHERE rra.storage_object_id = so.id)
                   OR EXISTS (
                     SELECT 1 FROM media_evidence_records mer
                     JOIN media_evidence_links mel ON mel.evidence_id = mer.id AND mel.status = 'active'
                     WHERE (mer.original_object_id = so.id OR so.parent_object_id = mer.original_object_id)
                       AND (mel.entity_type = 'report_version' OR mel.link_role = 'report_citation' OR mer.legal_hold = true)
                   )
                   OR EXISTS (
                     SELECT 1 FROM media_assets ma
                     JOIN report_versions rv ON rv.state IN ('published', 'superseded', 'qa_approved')
                       AND rv.snapshot::text LIKE '%' || ma.id::text || '%'
                     WHERE (ma.storage_object_id = so.id OR ma.thumb_storage_object_id = so.id) AND ma.org_id = $1
                   )
                   OR EXISTS (
                     SELECT 1 FROM media_assets ma
                     JOIN golden_sample_benchmarks gsb ON gsb.seal_photo_media_id = ma.id
                     WHERE (ma.storage_object_id = so.id OR ma.thumb_storage_object_id = so.id) AND ma.org_id = $1
                   )
                 )`,
              [reqRow.org_id],
            )
          ).rows;
          const protectedSet = new Set(protectedRows.map((r) => String(r.id)));

          const unreferencedObjs = (
            await db.query<{ id: string; object_key: string }>(
              `SELECT so.id, so.object_key FROM storage_objects so
               WHERE so.org_id = $1 AND so.status <> 'archived' AND so.legal_hold = false
                 AND NOT (so.id = ANY($2::uuid[]))`,
              [reqRow.org_id, [...protectedSet]],
            )
          ).rows;

          for (const uo of unreferencedObjs) {
            await db.query(`UPDATE storage_objects SET status = 'archived', updated_at = now() WHERE id = $1`, [uo.id]);
            await db.query(`DELETE FROM private_files WHERE key = $1`, [uo.object_key]);
          }
          const evDelete = (
            await db.query<{ id: string }>(
              `UPDATE media_evidence_records m
               SET processing_state = 'cancelled', original_ready = false, derivatives_ready = false,
                   customer_visible = false, quarantine_reason = 'privacy_erasure_executed', updated_at = now()
               WHERE m.legal_hold = false
                 AND NOT (m.original_object_id = ANY($2::uuid[]))
                 AND EXISTS (
                   SELECT 1 FROM media_evidence_links l WHERE l.evidence_id = m.id AND l.org_id = $1
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM media_evidence_links l WHERE l.evidence_id = m.id AND (l.entity_type = 'report_version' OR l.link_role = 'report_citation') AND l.status = 'active'
                 )
               RETURNING m.id`,
              [reqRow.org_id, [...protectedSet]],
            )
          ).rows;
          for (const ev of evDelete) {
            await recordRevocationTombstone(db, {
              entityType: "media_controlled_delete",
              entityId: String(ev.id),
              revokedBy: actor.id,
              reason: `Privacy request ${requestId}`,
              details: { org_id: reqRow.org_id },
            });
          }
          const ocrRedacted = await db.query(
            `UPDATE ocr_jobs SET raw_text = NULL, parsed_summary = '{}'::jsonb WHERE org_id = $1 AND raw_text IS NOT NULL`,
            [reqRow.org_id],
          );

          affected = unreferencedObjs.length + (ocrRedacted.rowCount ?? 0);
          retained = protectedSet.size;
          if (retained > 0) {
            nextTaskStatus = "retained_legal_exception";
          }
          evidence = {
            archived_unreferenced_objects: unreferencedObjs.length,
            protected_report_or_hold_objects: protectedSet.size,
            tombstoned_evidence_ids: evDelete.length,
            redacted_ocr_jobs: ocrRedacted.rowCount ?? 0,
          };
        }
      } else if (t.task_category === "external_processors_manual_checklist") {
        nextTaskStatus = "manual_action_required";
        retained = 1;
        evidence = {
          checklist: [
            { processor: "stripe", action: "Retain regulated transaction receipts; verify no saved off-session mandate remains.", owner: "finance" },
            { processor: "resend", action: "Ensure suppression list updated if all emails unsubscribed.", owner: "support" },
            { processor: "kuaidi100", action: "Raw webhook payloads auto-expire after 30d unless under legal hold.", owner: "ops" },
            { processor: "backups", action: "Immutable point-in-time backups expire naturally and replay tombstones on restore.", owner: "super_admin" },
          ],
        };
      }

      await db.query(
        `UPDATE privacy_request_tasks
         SET status = $2,
             attempts = attempts + 1,
             affected_count = $3,
             retained_count = $4,
             verification_evidence = $5::jsonb,
             error_summary = NULL,
             executed_by = $6,
             executed_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [t.id, nextTaskStatus, affected, retained, JSON.stringify(evidence), actor.id],
      );
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await db.query(`RELEASE SAVEPOINT ${sp}`);
      const msg = err instanceof Error ? err.message.slice(0, 400) : "Execution step failed";
      await db.query(
        `UPDATE privacy_request_tasks
         SET status = 'failed', attempts = attempts + 1, error_summary = $2, updated_at = now()
         WHERE id = $1`,
        [t.id, msg],
      );
    }
  }

  // If erasure_closure requested, obligations clear, no task failed, and close_account_if_eligible -> perform real account closure
  const latestTasks = (
    await db.query<{ id: string; status: string; task_category: string }>(
      `SELECT id, status, task_category FROM privacy_request_tasks WHERE request_id = $1 ORDER BY task_category`,
      [requestId],
    )
  ).rows;
  const hasFailed = latestTasks.some((x) => x.status === "failed");
  const hasRetention = latestTasks.some((x) => x.status === "retained_legal_exception" || x.status === "manual_action_required");

  if (!hasFailed && reqRow.request_kind === "erasure_closure" && input.close_account_if_eligible && obligations.can_close_immediately) {
    await executeAccountRevocationsAndTombstones(db, actor, {
      userId: reqRow.user_id,
      orgId: reqRow.org_id,
      nextAuthVersion,
      reason: `Privacy erasure request ${requestId}`,
      deidentifyProfile: true,
    });
    if (uRow.status !== "closed") {
      await db.query(`UPDATE users SET status = 'closed', auth_version = auth_version + 1, updated_at = now() WHERE id = $1`, [
        reqRow.user_id,
      ]);
      await db.query(
        `INSERT INTO account_security_events (user_id, actor_id, kind, outcome, request_id)
         VALUES ($1, $2, 'account_closed_by_privacy_erasure', 'succeeded', $3)`,
        [reqRow.user_id, actor.id, uuid()],
      );
    }
  }

  const finalStatus: PrivacyRequestStatus = hasFailed
    ? "failed_retryable"
    : hasRetention
      ? "partially_retained"
      : "completed";

  const retentionSummary = latestTasks.map((x) => ({ task_category: x.task_category, status: x.status }));
  const updated = await one(
    db,
    `UPDATE privacy_requests
     SET status = $2,
         executed_by = CASE WHEN $2 IN ('completed', 'partially_retained') THEN $3 ELSE executed_by END,
         executed_at = CASE WHEN $2 IN ('completed', 'partially_retained') THEN now() ELSE executed_at END,
         retention_summary = $4::jsonb,
         failure_reason = CASE WHEN $2 = 'failed_retryable' THEN 'One or more category cleanup tasks failed; safe to retry.' ELSE NULL END,
         updated_at = now()
     WHERE id = $1 RETURNING *`,
    [requestId, finalStatus, actor.id, JSON.stringify(retentionSummary)],
  );

  await audit(db, actor, "execute_privacy_request", "privacy_requests", requestId, {
    status: finalStatus,
    closed: !hasFailed && reqRow.request_kind === "erasure_closure" && obligations.can_close_immediately,
  });
  return { request: updated, tasks: latestTasks };
}

export async function completeManualPrivacyTask(
  db: DB,
  actor: Actor,
  requestId: string,
  taskId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin", "support", "finance");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = z.object({ completion_note: z.string().trim().min(4).max(800), external_ref: z.string().trim().max(120).optional() }).parse(rawInput ?? {});
  const task = await one<{ id: string; request_id: string; status: string }>(
    db,
    `SELECT id, request_id, status FROM privacy_request_tasks WHERE id = $1 AND request_id = $2 FOR UPDATE`,
    [taskId, requestId],
  );
  guard(task.status === "manual_action_required", "INVALID_STATE", "Task is not awaiting manual action.", 409);
  const updated = await one(
    db,
    `UPDATE privacy_request_tasks
     SET status = 'completed',
         verification_evidence = verification_evidence || $2::jsonb,
         executed_by = $3,
         executed_at = now(),
         updated_at = now()
     WHERE id = $1 RETURNING *`,
    [taskId, JSON.stringify({ completion_note: input.completion_note, external_ref: input.external_ref ?? null }), actor.id],
  );
  await audit(db, actor, "complete_manual_privacy_task", "privacy_request_tasks", taskId, { request_id: requestId });
  return updated;
}

export async function listPrivacyRetentionPolicies(db: DB, actor: Actor) {
  role(actor, "super_admin", "support", "finance");
  return {
    policies: (await db.query(`SELECT * FROM privacy_retention_policies ORDER BY category_code`)).rows,
  };
}

export async function workNextPrivacyExportFromPool(): Promise<boolean> {
  const row = await transaction(async (db) => {
    const claimed = (
      await db.query<{ id: string }>(
        `SELECT id FROM privacy_export_bundles
         WHERE status = 'queued' AND revoked_at IS NULL AND expires_at > now()
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
      )
    ).rows[0];
    if (!claimed) return null;
    await db.query(`UPDATE privacy_export_bundles SET status = 'generating', updated_at = now() WHERE id = $1`, [claimed.id]);
    return claimed.id;
  });
  if (!row) return false;
  await processPrivacyExportBundleIsolated(row);
  await pool.query(
    `UPDATE outbox_events SET processed_at = now(), last_error = NULL
     WHERE type = 'privacy.export' AND processed_at IS NULL AND payload->>'bundle_id' = $1`,
    [row],
  );
  return true;
}
