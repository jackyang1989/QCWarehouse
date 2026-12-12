import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, one, role, uuid, type Actor } from "./common";
import { transitionStorageClockState } from "./ordinary-storage";
import { syncOutboundDispatchBatchReleaseFromItems } from "./outbound-packing";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { invalidatePaymentLinksAndRemindersForStatement } from "./unified-receivables";

export const RECONCILIATION_DIMENSIONS = [
  "scope_coverage",
  "physical_custody",
  "region_address",
  "finance_merchant",
  "evidence_device",
  "clocks_leases",
] as const;
export type ReconciliationDimension = (typeof RECONCILIATION_DIMENSIONS)[number];

export const DISCREPANCY_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type DiscrepancySeverity = (typeof DISCREPANCY_SEVERITIES)[number];

export const DISCREPANCY_STATUSES = [
  "open",
  "acknowledged",
  "compensating",
  "pending_reverification",
  "verified_resolved",
  "superseded_exception",
] as const;
export type DiscrepancyStatus = (typeof DISCREPANCY_STATUSES)[number];

export const COMPENSATION_ACTION_KINDS = [
  "reverify_only",
  "expire_stale_lease_or_session",
  "stop_orphan_storage_clock",
  "revoke_stale_payment_link",
  "expire_stale_export_bundle",
  "sync_receivable_paid_state",
  "sync_batch_release_eligibility",
  "open_order_block",
  "create_support_escalation_ticket",
  "record_manual_exception",
] as const;
export type CompensationActionKind = (typeof COMPENSATION_ACTION_KINDS)[number];

export type DetectedDiscrepancy = {
  dimension: ReconciliationDimension;
  anomaly_code: string;
  severity: DiscrepancySeverity;
  primary_entity_type: string;
  primary_entity_id: string;
  primary_entity_ref: string | null;
  org_id: string | null;
  warehouse_id: string | null;
  related_links: Array<{ type: string; id: string; ref?: string | null; path?: string | null }>;
  title_en: string;
  title_zh: string;
  expected_fact: Record<string, unknown>;
  actual_fact: Record<string, unknown>;
  recommended_action: CompensationActionKind;
};

const ANOMALY_ACTION_ALLOWLIST: Record<string, readonly CompensationActionKind[]> = {
  SCOPE_PAID_ORDER_MISSING_TASKS: ["open_order_block", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  SCOPE_SAMPLING_PLAN_QTY_MISMATCH: ["open_order_block", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  SCOPE_CLOSED_ORDER_UNRESOLVED_REVISION: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  SCOPE_GOLDEN_BENCHMARK_ACTIVE_WITHOUT_SETTLED_CONTRACT: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],

  PHYSICAL_STORED_ITEM_MISSING_LOCATION: ["open_order_block", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  PHYSICAL_ITEM_DISPATCHED_WITHOUT_HANDOVER: ["sync_batch_release_eligibility", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  PHYSICAL_HANDED_OVER_CARTON_STILL_STORED: ["sync_batch_release_eligibility", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  PHYSICAL_BATCH_RELEASED_WITH_BLOCKING_OBLIGATION: ["sync_batch_release_eligibility", "open_order_block", "create_support_escalation_ticket", "reverify_only"],
  PHYSICAL_CLOSED_ORDER_REMAINING_STORED_ITEM: ["stop_orphan_storage_clock", "create_support_escalation_ticket", "record_manual_exception", "reverify_only"],

  REGION_NO_ACTIVE_DATASET: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  REGION_ORPHAN_PARENT_CHAIN: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  REGION_PENDING_CHANGE_MAPPING: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  REGION_FREIGHT_RULE_UNMAPPED_KEY: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  REGION_ADDRESS_SNAPSHOT_MISSING_STRUCTURE: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],

  FINANCE_ALLOCATION_EXCEEDS_PAYMENT_INTENT: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  FINANCE_RECEIVABLE_PAID_MISMATCH: ["sync_receivable_paid_state", "sync_batch_release_eligibility", "record_manual_exception", "reverify_only"],
  FINANCE_STATEMENT_CURRENCY_OR_MERCHANT_DRIFT: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  FINANCE_REFUND_EXCEEDS_PAYMENT: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  FINANCE_LEGACY_PAYMENT_UNAPPLIED: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],

  EVIDENCE_PUBLISHED_REPORT_MISSING_ARTIFACT_OBJECT: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  EVIDENCE_REVOKED_REPORT_ACTIVE_SHARE: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
  EVIDENCE_REVOKED_DEVICE_ACTIVE_PAIRING_OR_SESSION: ["expire_stale_lease_or_session", "record_manual_exception", "reverify_only"],
  EVIDENCE_MEDIA_CONSERVATION_OPEN: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],

  CLOCK_ACTIVE_STORAGE_FOR_DISPATCHED_OR_GOLDEN_ITEM: ["stop_orphan_storage_clock", "record_manual_exception", "reverify_only"],
  CLOCK_EXPIRED_PAYMENT_LINK_STILL_ACTIVE: ["revoke_stale_payment_link", "record_manual_exception", "reverify_only"],
  CLOCK_EXPIRED_EXPORT_BUNDLE_STILL_READY: ["expire_stale_export_bundle", "record_manual_exception", "reverify_only"],
  CLOCK_STALE_DEVICE_CONTROL_LEASE: ["expire_stale_lease_or_session", "record_manual_exception", "reverify_only"],
  CLOCK_EXHAUSTED_OUTBOX_JOBS: ["create_support_escalation_ticket", "record_manual_exception", "reverify_only"],
};

const FINANCE_OR_AUDIT_ROLES = ["super_admin", "finance"] as const;

const WAREHOUSE_SAFE_DIMENSIONS: readonly ReconciliationDimension[] = [
  "scope_coverage",
  "physical_custody",
  "evidence_device",
  "clocks_leases",
];

const ITEM_WAREHOUSE_EXPR = `COALESCE(
  sl.warehouse_id,
  (SELECT opj.warehouse_id FROM outbound_pick_pack_cartons opc
   JOIN outbound_pick_pack_jobs opj ON opj.id = opc.job_id
   WHERE wi.id = ANY(opc.item_ids)
   ORDER BY opc.created_at DESC LIMIT 1),
  psl.warehouse_id
)`;

function appendWarehouseCond(
  colExpr: string,
  warehouseId: string | null,
  allowedWarehouses: string[] | null,
  params: unknown[],
): string {
  if (warehouseId) {
    params.push(warehouseId);
    return `AND ${colExpr} = $${params.length}`;
  }
  if (allowedWarehouses !== null) {
    params.push(allowedWarehouses);
    return `AND ${colExpr} = ANY($${params.length}::uuid[])`;
  }
  return "";
}

async function resolveWarehouseRestriction(db: DB, actor: Actor): Promise<string[] | null> {
  if (actor.roles.includes("super_admin") || actor.roles.includes("finance")) {
    return null;
  }
  const eff = await computeEffectiveStaffPermissions(db, actor);
  return eff.allowed_warehouse_ids;
}

function assertStaffAllowedReconciliation(actor: Actor) {
  role(actor, "super_admin", "finance", "warehouse_admin");
}

function assertWarehouseAllowed(allowed: string[] | null, warehouseId: string | null) {
  if (allowed === null) return;
  if (!warehouseId || !allowed.includes(warehouseId)) {
    guard(false, "WAREHOUSE_SCOPE_DENIED", "You do not have access to this warehouse scope.", 403);
  }
}

async function detectScopeCoverage(
  db: DB,
  orgId: string | null,
  warehouseId: string | null,
  allowedWarehouses: string[] | null,
): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];

  // 1. Compiled sampling plan with selected_qty > 0 yet zero active inspection_tasks
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND spv.org_id = $${p.length}`) : "";
    const whSql = appendWarehouseCond("spv.warehouse_id", warehouseId, allowedWarehouses, p);
    const missingTasks = (
      await db.query<{ plan_id: string; order_id: string; order_line_id: string; org_id: string; warehouse_id: string | null; public_no: string; selected_qty: number }>(
        `SELECT spv.id AS plan_id, spv.order_id, spv.order_line_id, spv.org_id, spv.warehouse_id, o.public_no, spv.selected_qty
         FROM sampling_plan_versions spv
         JOIN orders o ON o.id = spv.order_id
         WHERE spv.status = 'compiled' AND spv.selected_qty > 0
           ${orgSql} ${whSql}
           AND NOT EXISTS (
             SELECT 1 FROM inspection_tasks it WHERE it.order_line_id = spv.order_line_id AND it.state <> 'VOID'
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of missingTasks) {
      out.push({
        dimension: "scope_coverage",
        anomaly_code: "SCOPE_PAID_ORDER_MISSING_TASKS",
        severity: "critical",
        primary_entity_type: "sampling_plan_version",
        primary_entity_id: r.plan_id,
        primary_entity_ref: r.public_no,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [
          { type: "order", id: r.order_id, ref: r.public_no, path: `/admin/orders/${r.public_no}` },
          { type: "order_line", id: r.order_line_id },
        ],
        title_en: `Compiled sampling plan ${r.public_no} has zero active inspection tasks`,
        title_zh: `已编译选样方案 ${r.public_no} 缺少有效检测任务`,
        expected_fact: { compiled_selected_qty: r.selected_qty, min_non_void_tasks: 1 },
        actual_fact: { active_inspection_tasks: 0 },
        recommended_action: "open_order_block",
      });
    }
  }

  // 2. Compiled sampling plan selected_qty vs selected items count mismatch
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND spv.org_id = $${p.length}`) : "";
    const whSql = appendWarehouseCond("spv.warehouse_id", warehouseId, allowedWarehouses, p);
    const qtyMismatch = (
      await db.query<{ plan_id: string; order_id: string; org_id: string; warehouse_id: string | null; public_no: string; selected_qty: number; actual_items: number }>(
        `SELECT spv.id AS plan_id, spv.order_id, spv.org_id, spv.warehouse_id, o.public_no, spv.selected_qty,
                (SELECT COUNT(*)::int FROM sampling_plan_items spi
                 WHERE spi.plan_version_id = spv.id AND spi.selection_role IN ('selected_for_inspection', 'replacement_in')) AS actual_items
         FROM sampling_plan_versions spv
         JOIN orders o ON o.id = spv.order_id
         WHERE spv.status IN ('locked', 'compiled')
           ${orgSql} ${whSql}
           AND spv.selected_qty <> (
             SELECT COUNT(*)::int FROM sampling_plan_items spi
             WHERE spi.plan_version_id = spv.id AND spi.selection_role IN ('selected_for_inspection', 'replacement_in')
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of qtyMismatch) {
      out.push({
        dimension: "scope_coverage",
        anomaly_code: "SCOPE_SAMPLING_PLAN_QTY_MISMATCH",
        severity: "high",
        primary_entity_type: "sampling_plan_version",
        primary_entity_id: r.plan_id,
        primary_entity_ref: r.public_no,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "order", id: r.order_id, ref: r.public_no, path: `/admin/orders/${r.public_no}` }],
        title_en: `Sampling plan quantity (${r.selected_qty}) differs from allocated items (${r.actual_items}) on ${r.public_no}`,
        title_zh: `订单 ${r.public_no} 选样计划件数（${r.selected_qty}）与已分配实物数（${r.actual_items}）不一致`,
        expected_fact: { selected_qty: r.selected_qty },
        actual_fact: { allocated_selected_items: r.actual_items },
        recommended_action: "open_order_block",
      });
    }
  }

  // 3. Closed order with unresolved open scope_revisions
  if (allowedWarehouses === null && !warehouseId) {
    const closedRevs = (
      await db.query<{ rev_id: string; order_id: string; org_id: string; public_no: string; adjustment_cents: number }>(
        `SELECT sr.id AS rev_id, sr.order_id, o.org_id, o.public_no, sr.adjustment_cents
         FROM scope_revisions sr
         JOIN orders o ON o.id = sr.order_id
         WHERE o.state = 'closed' AND sr.accepted_at IS NULL AND sr.declined_at IS NULL
           ${orgId ? "AND o.org_id = $1" : ""}
         LIMIT 200`,
        orgId ? [orgId] : [],
      )
    ).rows;
    for (const r of closedRevs) {
      out.push({
        dimension: "scope_coverage",
        anomaly_code: "SCOPE_CLOSED_ORDER_UNRESOLVED_REVISION",
        severity: "high",
        primary_entity_type: "scope_revision",
        primary_entity_id: r.rev_id,
        primary_entity_ref: r.public_no,
        org_id: r.org_id,
        warehouse_id: null,
        related_links: [{ type: "order", id: r.order_id, ref: r.public_no, path: `/admin/orders/${r.public_no}` }],
        title_en: `Closed order ${r.public_no} retains an unresolved scope revision`,
        title_zh: `已结案订单 ${r.public_no} 仍存在未决议的范围修订单`,
        expected_fact: { accepted_or_declined: true },
        actual_fact: { accepted_at: null, declined_at: null, adjustment_cents: r.adjustment_cents },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }

  // 4. Active Golden Sample benchmark without an active custody contract
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND gsb.org_id = $${p.length}`) : "";
    const whSql = appendWarehouseCond("gsb.warehouse_id", warehouseId, allowedWarehouses, p);
    const orphanGolden = (
      await db.query<{ benchmark_id: string; benchmark_code: string; org_id: string; warehouse_id: string | null; item_id: string }>(
        `SELECT gsb.id AS benchmark_id, gsb.benchmark_code, gsb.org_id, gsb.warehouse_id, gsb.item_id
         FROM golden_sample_benchmarks gsb
         WHERE gsb.state = 'active'
           ${orgSql} ${whSql}
           AND NOT EXISTS (
             SELECT 1 FROM golden_sample_custody_contracts c
             WHERE c.benchmark_id = gsb.id AND c.state = 'active'
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of orphanGolden) {
      out.push({
        dimension: "scope_coverage",
        anomaly_code: "SCOPE_GOLDEN_BENCHMARK_ACTIVE_WITHOUT_SETTLED_CONTRACT",
        severity: "high",
        primary_entity_type: "golden_sample_benchmark",
        primary_entity_id: r.benchmark_id,
        primary_entity_ref: r.benchmark_code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "warehouse_item", id: r.item_id }],
        title_en: `Active Golden Sample ${r.benchmark_code} has no active custody contract`,
        title_zh: `活跃确认样 ${r.benchmark_code} 缺少有效保管合同`,
        expected_fact: { active_custody_contract: true },
        actual_fact: { active_custody_contracts: 0 },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }
  return out;
}

async function detectPhysicalCustody(
  db: DB,
  orgId: string | null,
  warehouseId: string | null,
  allowedWarehouses: string[] | null,
): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];
  const whCond = (col: string, params: unknown[]) => appendWarehouseCond(col, warehouseId, allowedWarehouses, params);

  // 1. Stored warehouse_item with NULL location_id
  {
    const p: unknown[] = [];
    if (orgId) p.push(orgId);
    const missingLoc = (
      await db.query<{ id: string; code: string; org_id: string }>(
        `SELECT wi.id, wi.code, wi.org_id
         FROM warehouse_items wi
         WHERE wi.custody_state = 'stored' AND wi.location_id IS NULL
           ${orgId ? `AND wi.org_id = $1` : ""}
         LIMIT 200`,
        p,
      )
    ).rows;
    if (allowedWarehouses === null && !warehouseId) {
      for (const r of missingLoc) {
        out.push({
          dimension: "physical_custody",
          anomaly_code: "PHYSICAL_STORED_ITEM_MISSING_LOCATION",
          severity: "critical",
          primary_entity_type: "warehouse_item",
          primary_entity_id: r.id,
          primary_entity_ref: r.code,
          org_id: r.org_id,
          warehouse_id: null,
          related_links: [{ type: "warehouse_item", id: r.id, ref: r.code, path: `/wh/samples/${r.code}` }],
          title_en: `Stored sample ${r.code} has no assigned storage location`,
          title_zh: `在库样品 ${r.code} 缺少有效库位绑定`,
          expected_fact: { custody_state: "stored", location_id_present: true },
          actual_fact: { location_id: null },
          recommended_action: "open_order_block",
        });
      }
    }
  }

  // 2. Item custody_state IN ('outbound', 'dispatched') yet no handed_over carton dispatch OR shipment
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND wi.org_id = $${p.length}`) : "";
    const whSql = whCond(ITEM_WAREHOUSE_EXPR, p);
    const ghostDispatched = (
      await db.query<{ id: string; code: string; org_id: string; custody_state: string; warehouse_id: string | null }>(
        `SELECT wi.id, wi.code, wi.org_id, wi.custody_state, ${ITEM_WAREHOUSE_EXPR} AS warehouse_id
         FROM warehouse_items wi
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         WHERE wi.custody_state IN ('outbound', 'dispatched')
           ${orgSql} ${whSql}
           AND NOT EXISTS (
             SELECT 1 FROM outbound_pick_pack_cartons opc
             JOIN outbound_carton_dispatches ocd ON ocd.carton_id = opc.id
             WHERE wi.id = ANY(opc.item_ids) AND ocd.dispatch_state = 'handed_over'
           )
           AND NOT EXISTS (
             SELECT 1 FROM shipment_items si
             JOIN shipments s ON s.id = si.shipment_id
             WHERE si.item_id = wi.id AND s.state IN ('shipped', 'delivered')
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of ghostDispatched) {
      out.push({
        dimension: "physical_custody",
        anomaly_code: "PHYSICAL_ITEM_DISPATCHED_WITHOUT_HANDOVER",
        severity: "critical",
        primary_entity_type: "warehouse_item",
        primary_entity_id: r.id,
        primary_entity_ref: r.code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "warehouse_item", id: r.id, ref: r.code, path: `/wh/samples/${r.code}` }],
        title_en: `Item ${r.code} is marked ${r.custody_state} without a handed-over carton or shipment record`,
        title_zh: `实物 ${r.code} 已标出库（${r.custody_state}）但缺少实际交接发运记录`,
        expected_fact: { custody_state: "outbound", handover_record_exists: true },
        actual_fact: { custody_state: r.custody_state, handed_over_carton_or_shipment_exists: false },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }

  // 3. Handed-over outbound carton whose item is still in 'stored' state
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND wi.org_id = $${p.length}`) : "";
    const whSql = whCond("ocd.warehouse_id", p);
    const staleStored = (
      await db.query<{ item_id: string; item_code: string; org_id: string; warehouse_id: string; carton_no: string; dispatch_id: string; job_id: string }>(
        `SELECT wi.id AS item_id, wi.code AS item_code, wi.org_id, ocd.warehouse_id, opc.carton_no, ocd.id AS dispatch_id, ocd.job_id
         FROM outbound_carton_dispatches ocd
         JOIN outbound_pick_pack_cartons opc ON opc.id = ocd.carton_id
         JOIN warehouse_items wi ON wi.id = ANY(opc.item_ids)
         WHERE ocd.dispatch_state = 'handed_over' AND wi.custody_state = 'stored'
           ${orgSql} ${whSql}
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of staleStored) {
      out.push({
        dimension: "physical_custody",
        anomaly_code: "PHYSICAL_HANDED_OVER_CARTON_STILL_STORED",
        severity: "critical",
        primary_entity_type: "warehouse_item",
        primary_entity_id: r.item_id,
        primary_entity_ref: r.item_code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [
          { type: "warehouse_item", id: r.item_id, ref: r.item_code, path: `/wh/samples/${r.item_code}` },
          { type: "outbound_pick_pack_job", id: r.job_id, ref: r.carton_no },
        ],
        title_en: `Handed-over carton ${r.carton_no} contains item ${r.item_code} still marked stored`,
        title_zh: `已交接发运箱 ${r.carton_no} 内含仍标记在库的实物 ${r.item_code}`,
        expected_fact: { carton_dispatch_state: "handed_over", item_custody_state: "dispatched" },
        actual_fact: { item_custody_state: "stored", dispatch_id: r.dispatch_id },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }

  // 4. Dispatch batch state paid/completed while unpaid blocking receivable exists on its outbound job
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND db.org_id = $${p.length}`) : "";
    const whSql = whCond("opj.warehouse_id", p);
    const badRelease = (
      await db.query<{ batch_id: string; batch_state: string; job_id: string; job_code: string; org_id: string; warehouse_id: string }>(
        `SELECT db.id AS batch_id, db.state AS batch_state, opj.id AS job_id, opj.job_code, db.org_id, opj.warehouse_id
         FROM dispatch_batches db
         JOIN outbound_pick_pack_jobs opj ON opj.dispatch_batch_id = db.id
         WHERE db.state IN ('paid', 'completed')
           ${orgSql} ${whSql}
           AND EXISTS (
             SELECT 1 FROM receivable_obligations ro
             WHERE ro.id = ANY(opj.active_receivable_ids)
               AND ro.voided_at IS NULL AND ro.rework_zero_fee = false AND ro.free_authorization IS NULL
               AND ro.state IN ('open', 'disputed', 'partially_paid')
               AND GREATEST(0, ro.amount_cents - ro.paid_cents - ro.waived_cents) > 0
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of badRelease) {
      out.push({
        dimension: "physical_custody",
        anomaly_code: "PHYSICAL_BATCH_RELEASED_WITH_BLOCKING_OBLIGATION",
        severity: "critical",
        primary_entity_type: "dispatch_batch",
        primary_entity_id: r.batch_id,
        primary_entity_ref: r.job_code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [
          { type: "outbound_pick_pack_job", id: r.job_id, ref: r.job_code },
          { type: "dispatch_batch", id: r.batch_id, path: `/wh/dispatch/${r.batch_id}` },
        ],
        title_en: `Dispatch job ${r.job_code} is ${r.batch_state} despite unpaid receivable obligations`,
        title_zh: `拣货出库任务 ${r.job_code} 仍关联未结清应收却处于放行态（${r.batch_state}）`,
        expected_fact: { unpaid_blocking_receivables: 0 },
        actual_fact: { batch_state: r.batch_state, unpaid_receivables_present: true },
        recommended_action: "sync_batch_release_eligibility",
      });
    }
  }

  // 5. Closed order retaining active stored items not transferred to an active/frozen/expired Golden Sample benchmark
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND o.org_id = $${p.length}`) : "";
    const whSql = whCond("COALESCE(sl.warehouse_id, psl.warehouse_id)", p);
    const closedRemaining = (
      await db.query<{ item_id: string; item_code: string; order_id: string; public_no: string; org_id: string; warehouse_id: string | null }>(
        `SELECT DISTINCT wi.id AS item_id, wi.code AS item_code, o.id AS order_id, o.public_no, o.org_id,
                COALESCE(sl.warehouse_id, psl.warehouse_id) AS warehouse_id
         FROM warehouse_items wi
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         JOIN order_line_item_links l ON l.item_id = wi.id AND l.unlinked_at IS NULL
         JOIN order_lines ol ON ol.id = l.order_line_id
         JOIN orders o ON o.id = ol.order_id
         WHERE o.state = 'closed' AND wi.custody_state = 'stored'
           ${orgSql} ${whSql}
           AND NOT EXISTS (
             SELECT 1 FROM golden_sample_benchmarks gsb
             WHERE gsb.item_id = wi.id AND gsb.state IN ('qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired')
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of closedRemaining) {
      out.push({
        dimension: "physical_custody",
        anomaly_code: "PHYSICAL_CLOSED_ORDER_REMAINING_STORED_ITEM",
        severity: "high",
        primary_entity_type: "warehouse_item",
        primary_entity_id: r.item_id,
        primary_entity_ref: r.item_code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [
          { type: "order", id: r.order_id, ref: r.public_no, path: `/admin/orders/${r.public_no}` },
          { type: "warehouse_item", id: r.item_id, ref: r.item_code, path: `/wh/samples/${r.item_code}` },
        ],
        title_en: `Closed order ${r.public_no} leaves ordinary item ${r.item_code} in stored custody`,
        title_zh: `已结案订单 ${r.public_no} 仍有非确认样实物 ${r.item_code} 滞留在库`,
        expected_fact: { order_state: "closed", ordinary_item_custody: "dispatched_or_disposed" },
        actual_fact: { item_custody_state: "stored" },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }

  return out;
}

async function detectRegionAddress(db: DB, orgId: string | null): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];
  const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

  if (!orgId) {
    // 1. Check active region_dataset_versions presence (only flagged if region_dataset_versions has rows)
    const activeDataset = (
      await db.query<{ id: string; version_code: string }>(
        `SELECT id, version_code FROM region_dataset_versions WHERE status = 'active' LIMIT 1`,
      )
    ).rows[0];
    const anyDatasetCount = (await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM region_dataset_versions`)).rows[0]?.c ?? 0;
    if (anyDatasetCount > 0 && !activeDataset) {
      out.push({
        dimension: "region_address",
        anomaly_code: "REGION_NO_ACTIVE_DATASET",
        severity: "critical",
        primary_entity_type: "region_dataset_version",
        primary_entity_id: ZERO_UUID,
        primary_entity_ref: "NO-ACTIVE-REGION-DATASET",
        org_id: null,
        warehouse_id: null,
        related_links: [],
        title_en: "Region master data exists but no dataset version is currently active",
        title_zh: "存在行政区划数据集记录但当前无已激活版本",
        expected_fact: { active_dataset_count: 1 },
        actual_fact: { active_dataset_count: 0, total_versions: anyDatasetCount },
        recommended_action: "create_support_escalation_ticket",
      });
    }

    // 2. Orphan parent chain inside active region dataset
    if (activeDataset) {
      const orphans = (
        await db.query<{ id: string; official_code: string; name_zh: string; level: string }>(
          `SELECT r.id, r.official_code, r.name_zh, r.level
           FROM regions r
           WHERE r.version_id = $1 AND r.level <> 'province' AND r.parent_id IS NULL
           LIMIT 200`,
          [activeDataset.id],
        )
      ).rows;
      for (const r of orphans) {
        out.push({
          dimension: "region_address",
          anomaly_code: "REGION_ORPHAN_PARENT_CHAIN",
          severity: "high",
          primary_entity_type: "region",
          primary_entity_id: r.id,
          primary_entity_ref: r.official_code,
          org_id: null,
          warehouse_id: null,
          related_links: [{ type: "region_dataset_version", id: activeDataset.id, ref: activeDataset.version_code }],
          title_en: `Non-province region ${r.name_zh} (${r.official_code}) lacks parent_id`,
          title_zh: `行政区划 ${r.name_zh}（${r.official_code} / ${r.level}）缺少上级行政区父链`,
          expected_fact: { parent_id_required: true },
          actual_fact: { parent_id: null, version_code: activeDataset.version_code },
          recommended_action: "record_manual_exception",
        });
      }

      // 3. Freight region rules targeting a stable_region_key missing from the active region dataset
      const unmappedFreight = (
        await db.query<{ rule_id: string; template_version_id: string; target_key: string; match_scope: string }>(
          `SELECT frr.id AS rule_id, frr.template_version_id, frr.target_stable_region_key AS target_key, frr.match_scope
           FROM freight_rate_region_rules frr
           JOIN freight_rate_template_versions ftv ON ftv.id = frr.template_version_id
           WHERE ftv.status = 'published'
             AND frr.match_scope IN ('province', 'prefecture', 'county', 'township')
             AND frr.target_stable_region_key IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM regions rg
               WHERE rg.version_id = $1 AND rg.stable_region_key = frr.target_stable_region_key AND rg.status = 'active'
             )
           LIMIT 200`,
          [activeDataset.id],
        )
      ).rows;
      for (const r of unmappedFreight) {
        out.push({
          dimension: "region_address",
          anomaly_code: "REGION_FREIGHT_RULE_UNMAPPED_KEY",
          severity: "high",
          primary_entity_type: "freight_rate_region_rule",
          primary_entity_id: r.rule_id,
          primary_entity_ref: r.target_key,
          org_id: null,
          warehouse_id: null,
          related_links: [{ type: "freight_rate_template_version", id: r.template_version_id }],
          title_en: `Published freight rule targets unknown/abolished region key ${r.target_key}`,
          title_zh: `已发布运费规则引用了当前无效区划键 ${r.target_key}`,
          expected_fact: { active_region_key: r.target_key },
          actual_fact: { match_in_active_dataset: false, match_scope: r.match_scope },
          recommended_action: "create_support_escalation_ticket",
        });
      }
    }

    // 4. Unconfirmed region change mappings requiring manual confirmation
    const pendingMaps = (
      await db.query<{ id: string; from_official_code: string; to_official_code: string | null; change_type: string }>(
        `SELECT id, from_official_code, to_official_code, change_type
         FROM region_change_mappings
         WHERE requires_manual_confirm = true AND confirmed_at IS NULL
         LIMIT 200`,
      )
    ).rows;
    for (const r of pendingMaps) {
      out.push({
        dimension: "region_address",
        anomaly_code: "REGION_PENDING_CHANGE_MAPPING",
        severity: "medium",
        primary_entity_type: "region_change_mapping",
        primary_entity_id: r.id,
        primary_entity_ref: r.from_official_code,
        org_id: null,
        warehouse_id: null,
        related_links: [],
        title_en: `Region change ${r.from_official_code} -> ${r.to_official_code ?? "N/A"} (${r.change_type}) requires confirmation`,
        title_zh: `区划变更映射 ${r.from_official_code} → ${r.to_official_code ?? "废止"}（${r.change_type}）待人工确认`,
        expected_fact: { confirmed: true },
        actual_fact: { confirmed_at: null, change_type: r.change_type },
        recommended_action: "record_manual_exception",
      });
    }
  }

  // 5. Domestic mainland address_snapshots marked 'structured' without any province/county link (anonymized ref, zero PII)
  const brokenSnaps = (
    await db.query<{ id: string; org_id: string | null }>(
      `SELECT id, org_id
       FROM address_snapshots
       WHERE market_scope = 'cn_mainland' AND parse_status = 'structured'
         AND province_region_id IS NULL AND cardinality(region_path_codes) = 0
         ${orgId ? "AND org_id = $1" : ""}
       LIMIT 200`,
      orgId ? [orgId] : [],
    )
  ).rows;
  for (const r of brokenSnaps) {
    out.push({
      dimension: "region_address",
      anomaly_code: "REGION_ADDRESS_SNAPSHOT_MISSING_STRUCTURE",
      severity: "medium",
      primary_entity_type: "address_snapshot",
      primary_entity_id: r.id,
      primary_entity_ref: `ADDR-${r.id.slice(0, 8).toUpperCase()}`,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: r.org_id ? [{ type: "customer", id: r.org_id }] : [],
      title_en: "Structured domestic address snapshot lacks bound region hierarchy",
      title_zh: "已标结构化的国内地址快照缺少区划节点绑定",
      expected_fact: { province_or_path_codes_present: true },
      actual_fact: { province_region_id: null, region_path_codes_len: 0 },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  return out;
}

async function detectFinanceMerchant(db: DB, orgId: string | null): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];
  const orgParam = orgId ? [orgId] : [];

  // 1. Secondary billing payment allocations exceeding intent amount
  const overAlloc = (
    await db.query<{ intent_id: string; statement_id: string; org_id: string; currency: string; amount_cents: number; alloc_sum: number }>(
      `SELECT bpi.id AS intent_id, bpi.statement_id, bpi.org_id, bpi.currency, bpi.amount_cents,
              COALESCE(SUM(bpa.allocated_cents), 0)::int AS alloc_sum
       FROM billing_payment_intents bpi
       JOIN billing_payment_allocations bpa ON bpa.payment_intent_id = bpi.id
       WHERE 1=1 ${orgId ? "AND bpi.org_id = $1" : ""}
       GROUP BY bpi.id
       HAVING COALESCE(SUM(bpa.allocated_cents), 0) > bpi.amount_cents
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of overAlloc) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_ALLOCATION_EXCEEDS_PAYMENT_INTENT",
      severity: "critical",
      primary_entity_type: "billing_payment_intent",
      primary_entity_id: r.intent_id,
      primary_entity_ref: `${r.currency} ${r.amount_cents}`,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [{ type: "statement", id: r.statement_id }],
      title_en: `Payment intent allocations (${r.alloc_sum}) exceed payment amount (${r.amount_cents} ${r.currency})`,
      title_zh: `支付单分摊总额（${r.alloc_sum}）超出实付金额（${r.amount_cents} ${r.currency}）`,
      expected_fact: { max_alloc_cents: r.amount_cents },
      actual_fact: { allocated_cents: r.alloc_sum, currency: r.currency },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  // 2. Receivable obligation paid_cents vs actual succeeded allocations mismatch or stale open state when fully covered
  const recDrift = (
    await db.query<{ ro_id: string; obligation_no: string; org_id: string; state: string; amount_cents: number; paid_cents: number; waived_cents: number; alloc_cents: number }>(
      `SELECT ro.id AS ro_id, ro.obligation_no, ro.org_id, ro.state, ro.amount_cents, ro.paid_cents, ro.waived_cents,
              COALESCE((
                SELECT SUM(bpa.allocated_cents)::int FROM billing_payment_allocations bpa
                JOIN billing_payment_intents bpi ON bpi.id = bpa.payment_intent_id
                WHERE bpa.obligation_id = ro.id AND bpi.state IN ('succeeded', 'partially_refunded', 'refunded')
              ), 0) AS alloc_cents
       FROM receivable_obligations ro
       WHERE ro.voided_at IS NULL
         ${orgId ? "AND ro.org_id = $1" : ""}
         AND (
           (ro.state IN ('open', 'partially_paid') AND ro.amount_cents > 0 AND (ro.paid_cents + ro.waived_cents) >= ro.amount_cents)
           OR ro.paid_cents <> COALESCE((
             SELECT SUM(bpa.allocated_cents)::int FROM billing_payment_allocations bpa
             JOIN billing_payment_intents bpi ON bpi.id = bpa.payment_intent_id
             WHERE bpa.obligation_id = ro.id AND bpi.state IN ('succeeded', 'partially_refunded', 'refunded')
           ), 0)
         )
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of recDrift) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_RECEIVABLE_PAID_MISMATCH",
      severity: "high",
      primary_entity_type: "receivable_obligation",
      primary_entity_id: r.ro_id,
      primary_entity_ref: r.obligation_no,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [{ type: "receivable_obligation", id: r.ro_id, ref: r.obligation_no }],
      title_en: `Receivable ${r.obligation_no} state/paid_cents (${r.state}, ${r.paid_cents}) diverges from allocations (${r.alloc_cents})`,
      title_zh: `应收义务 ${r.obligation_no} 状态/已付金额（${r.state}, ${r.paid_cents}）与实收分摊（${r.alloc_cents}）不一致`,
      expected_fact: { synced_alloc_cents: r.alloc_cents, amount_cents: r.amount_cents, waived_cents: r.waived_cents },
      actual_fact: { state: r.state, paid_cents: r.paid_cents },
      recommended_action: "sync_receivable_paid_state",
    });
  }

  // 3. Cross-merchant or cross-currency drift between statement items and receivables
  const stmtDrift = (
    await db.query<{ statement_id: string; statement_no: string; org_id: string; stmt_currency: string; stmt_merchant: string; ob_id: string }>(
      `SELECT DISTINCT ON (bs.id)
              bs.id AS statement_id, bs.statement_no, bs.org_id, bs.currency AS stmt_currency,
              bs.merchant_instance_id AS stmt_merchant, ro.id AS ob_id
       FROM billing_statement_items bsi
       JOIN billing_statements bs ON bs.id = bsi.statement_id
       JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
       WHERE 1=1 ${orgId ? "AND bs.org_id = $1" : ""}
         AND (
           bs.currency <> ro.currency
           OR (ro.merchant_instance_id IS NOT NULL AND ro.merchant_instance_id <> bs.merchant_instance_id)
           OR (ro.legal_entity_id IS NOT NULL AND ro.legal_entity_id <> bs.legal_entity_id)
         )
       ORDER BY bs.id, ro.id
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of stmtDrift) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_STATEMENT_CURRENCY_OR_MERCHANT_DRIFT",
      severity: "critical",
      primary_entity_type: "billing_statement",
      primary_entity_id: r.statement_id,
      primary_entity_ref: r.statement_no,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [
        { type: "statement", id: r.statement_id, ref: r.statement_no },
        { type: "receivable_obligation", id: r.ob_id },
      ],
      title_en: `Statement ${r.statement_no} mixes currency/merchant across obligations`,
      title_zh: `二次账单 ${r.statement_no} 存在跨币种或跨收款商户实例混装`,
      expected_fact: { single_currency_and_merchant: true },
      actual_fact: { statement_currency: r.stmt_currency, statement_merchant_id: r.stmt_merchant },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  // 4. Refunds exceeding payment amount (legacy + secondary)
  const overRefundSec = (
    await db.query<{ intent_id: string; statement_id: string; org_id: string; currency: string; amount_cents: number; ref_sum: number }>(
      `SELECT bpi.id AS intent_id, bpi.statement_id, bpi.org_id, bpi.currency, bpi.amount_cents,
              COALESCE(SUM(br.amount_cents), 0)::int AS ref_sum
       FROM billing_payment_intents bpi
       JOIN billing_refunds br ON br.payment_intent_id = bpi.id AND br.state = 'succeeded'
       WHERE 1=1 ${orgId ? "AND bpi.org_id = $1" : ""}
       GROUP BY bpi.id
       HAVING COALESCE(SUM(br.amount_cents), 0) > bpi.amount_cents
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of overRefundSec) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_REFUND_EXCEEDS_PAYMENT",
      severity: "critical",
      primary_entity_type: "billing_payment_intent",
      primary_entity_id: r.intent_id,
      primary_entity_ref: `${r.currency} ${r.amount_cents}`,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [{ type: "statement", id: r.statement_id }],
      title_en: `Succeeded refunds (${r.ref_sum}) exceed payment intent amount (${r.amount_cents} ${r.currency})`,
      title_zh: `已成功退款累计（${r.ref_sum}）超出原收款金额（${r.amount_cents} ${r.currency}）`,
      expected_fact: { max_refund_cents: r.amount_cents },
      actual_fact: { refunded_cents: r.ref_sum },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  const overRefundLegacy = (
    await db.query<{ payment_id: string; charge_item_id: string; org_id: string; currency: string; amount_cents: number; ref_sum: number }>(
      `SELECT p.id AS payment_id, p.charge_item_id, ci.org_id, p.currency, p.amount_cents,
              COALESCE(SUM(rf.amount_cents), 0)::int AS ref_sum
       FROM payments p
       JOIN charge_items ci ON ci.id = p.charge_item_id
       JOIN refunds rf ON rf.payment_id = p.id AND rf.state = 'succeeded'
       WHERE 1=1 ${orgId ? "AND ci.org_id = $1" : ""}
       GROUP BY p.id, p.charge_item_id, ci.org_id, p.currency, p.amount_cents
       HAVING COALESCE(SUM(rf.amount_cents), 0) > p.amount_cents
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of overRefundLegacy) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_REFUND_EXCEEDS_PAYMENT",
      severity: "critical",
      primary_entity_type: "payment",
      primary_entity_id: r.payment_id,
      primary_entity_ref: `${r.currency} ${r.amount_cents}`,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [{ type: "charge_item", id: r.charge_item_id }],
      title_en: `Legacy succeeded refunds (${r.ref_sum}) exceed payment amount (${r.amount_cents} ${r.currency})`,
      title_zh: `历史订单退款累计（${r.ref_sum}）超出原收款金额（${r.amount_cents} ${r.currency}）`,
      expected_fact: { max_refund_cents: r.amount_cents },
      actual_fact: { refunded_cents: r.ref_sum },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  // 5. Legacy succeeded payment not applied back to its charge_item
  const unappliedLegacy = (
    await db.query<{ payment_id: string; charge_item_id: string; org_id: string; amount_cents: number; currency: string }>(
      `SELECT p.id AS payment_id, p.charge_item_id, ci.org_id, p.amount_cents, p.currency
       FROM payments p
       JOIN charge_items ci ON ci.id = p.charge_item_id
       WHERE p.state IN ('succeeded', 'partially_refunded', 'refunded')
         AND ci.applied_payment_id IS DISTINCT FROM p.id
         ${orgId ? "AND ci.org_id = $1" : ""}
       LIMIT 200`,
      orgParam,
    )
  ).rows;
  for (const r of unappliedLegacy) {
    out.push({
      dimension: "finance_merchant",
      anomaly_code: "FINANCE_LEGACY_PAYMENT_UNAPPLIED",
      severity: "high",
      primary_entity_type: "payment",
      primary_entity_id: r.payment_id,
      primary_entity_ref: `${r.currency} ${r.amount_cents}`,
      org_id: r.org_id,
      warehouse_id: null,
      related_links: [{ type: "charge_item", id: r.charge_item_id }],
      title_en: "Succeeded payment is not bound to charge_items.applied_payment_id",
      title_zh: "已到账收款未绑定至收费项 applied_payment_id（待财务核对）",
      expected_fact: { applied_payment_id: r.payment_id },
      actual_fact: { charge_item_id: r.charge_item_id, applied: false },
      recommended_action: "create_support_escalation_ticket",
    });
  }

  return out;
}

async function detectEvidenceDevice(
  db: DB,
  orgId: string | null,
  warehouseId: string | null,
  allowedWarehouses: string[] | null,
): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];
  const whCond = (col: string, params: unknown[]) => appendWarehouseCond(col, warehouseId, allowedWarehouses, params);

  // 1. Published report render artifact pointing to archived/missing storage object
  if (allowedWarehouses === null && !warehouseId) {
    const p: unknown[] = [];
    if (orgId) p.push(orgId);
    const badArtifacts = (
      await db.query<{ artifact_id: string; report_id: string; report_code: string; org_id: string; storage_object_id: string | null; status: string | null }>(
        `SELECT DISTINCT ON (rra.id)
                rra.id AS artifact_id, rbr.id AS report_id, rbr.report_code, rra.org_id, rra.storage_object_id, so.status
         FROM report_render_artifacts rra
         JOIN report_business_reports rbr ON rbr.id = rra.business_report_id
         JOIN report_publish_releases rpr ON rpr.business_report_id = rbr.id AND rpr.fact_version_id = rra.fact_version_id
         LEFT JOIN storage_objects so ON so.id = rra.storage_object_id
         WHERE (rra.storage_object_id IS NULL OR so.id IS NULL OR so.status = 'archived')
           ${orgId ? `AND rra.org_id = $1` : ""}
         ORDER BY rra.id
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of badArtifacts) {
      out.push({
        dimension: "evidence_device",
        anomaly_code: "EVIDENCE_PUBLISHED_REPORT_MISSING_ARTIFACT_OBJECT",
        severity: "critical",
        primary_entity_type: "report_render_artifact",
        primary_entity_id: r.artifact_id,
        primary_entity_ref: r.report_code,
        org_id: r.org_id,
        warehouse_id: null,
        related_links: [{ type: "report", id: r.report_id, ref: r.report_code }],
        title_en: `Published report ${r.report_code} references missing/archived render object`,
        title_zh: `已发布报告 ${r.report_code} 引用的渲染产物存储对象缺失或已归档`,
        expected_fact: { storage_object_ready: true },
        actual_fact: { storage_object_id: r.storage_object_id, storage_status: r.status },
        recommended_action: "create_support_escalation_ticket",
      });
    }

    // 2. Revoked report release still having non-revoked business_report_shares
    const staleShares = (
      await db.query<{ share_id: string; report_id: string; report_code: string; org_id: string; token_preview: string }>(
        `SELECT brs.id AS share_id, brs.business_report_id AS report_id, rbr.report_code, brs.org_id, brs.token_preview
         FROM business_report_shares brs
         JOIN report_business_reports rbr ON rbr.id = brs.business_report_id
         JOIN report_release_status_overrides ov ON ov.release_id = brs.release_id
         WHERE ov.status = 'revoked' AND brs.revoked_at IS NULL AND brs.expires_at > now()
           ${orgId ? `AND brs.org_id = $1` : ""}
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of staleShares) {
      out.push({
        dimension: "evidence_device",
        anomaly_code: "EVIDENCE_REVOKED_REPORT_ACTIVE_SHARE",
        severity: "critical",
        primary_entity_type: "business_report_share",
        primary_entity_id: r.share_id,
        primary_entity_ref: r.token_preview,
        org_id: r.org_id,
        warehouse_id: null,
        related_links: [{ type: "report", id: r.report_id, ref: r.report_code }],
        title_en: `Revoked report ${r.report_code} still has an active share link (${r.token_preview})`,
        title_zh: `已撤销报告 ${r.report_code} 仍存在未失效外部分享（${r.token_preview}）`,
        expected_fact: { share_revoked: true },
        actual_fact: { share_revoked_at: null },
        recommended_action: "create_support_escalation_ticket",
      });
    }

    // 3. Open media_reconciliation_anomalies propagated into six-dim queue (only in unscoped site-wide scans)
    if (!orgId) {
      const mediaAnoms = (
        await db.query<{ id: string; anomaly_key: string; anomaly_type: string; severity: DiscrepancySeverity; evidence_id: string | null }>(
          `SELECT id, anomaly_key, anomaly_type, severity, evidence_id
           FROM media_reconciliation_anomalies
           WHERE status = 'open'
           LIMIT 200`,
        )
      ).rows;
      for (const r of mediaAnoms) {
        out.push({
          dimension: "evidence_device",
          anomaly_code: "EVIDENCE_MEDIA_CONSERVATION_OPEN",
          severity: r.severity,
          primary_entity_type: "media_reconciliation_anomaly",
          primary_entity_id: r.id,
          primary_entity_ref: r.anomaly_key,
          org_id: null,
          warehouse_id: null,
          related_links: r.evidence_id ? [{ type: "media_evidence", id: r.evidence_id, path: `/admin/media/${r.evidence_id}` }] : [],
          title_en: `Open media conservation anomaly (${r.anomaly_type})`,
          title_zh: `存在未关闭媒体存储守恒异常（${r.anomaly_type}）`,
          expected_fact: { media_anomaly_resolved: true },
          actual_fact: { anomaly_type: r.anomaly_type, anomaly_key: r.anomaly_key },
          recommended_action: "create_support_escalation_ticket",
        });
      }
    }
  }

  // 4. Revoked/rejected warehouse device still holding active capture pairing or control session or lease
  if (!orgId) {
    const p: unknown[] = [];
    const whSql = whCond("wd.warehouse_id", p);
    const badDevices = (
      await db.query<{ id: string; device_code: string; warehouse_id: string; approval_status: string; active_pairings: number; active_sessions: number; active_leases: number }>(
        `SELECT wd.id, wd.device_code, wd.warehouse_id, wd.approval_status,
                (SELECT COUNT(*)::int FROM capture_device_pairings cdp WHERE cdp.device_id = wd.id AND cdp.status = 'active') AS active_pairings,
                (SELECT COUNT(*)::int FROM capture_control_sessions ccs WHERE ccs.device_id = wd.id AND ccs.session_status IN ('active', 'reconnecting')) AS active_sessions,
                (SELECT COUNT(*)::int FROM device_control_leases dcl WHERE dcl.device_id = wd.id AND dcl.status = 'active') AS active_leases
         FROM warehouse_devices wd
         WHERE (wd.approval_status IN ('revoked', 'rejected') OR EXISTS (
           SELECT 1 FROM device_control_leases dcl WHERE dcl.device_id = wd.id AND dcl.status = 'active' AND dcl.auth_generation <> wd.auth_generation
         ))
         ${whSql}
         AND (
           EXISTS (SELECT 1 FROM capture_device_pairings cdp WHERE cdp.device_id = wd.id AND cdp.status = 'active')
           OR EXISTS (SELECT 1 FROM capture_control_sessions ccs WHERE ccs.device_id = wd.id AND ccs.session_status IN ('active', 'reconnecting'))
           OR EXISTS (SELECT 1 FROM device_control_leases dcl WHERE dcl.device_id = wd.id AND dcl.status = 'active')
         )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of badDevices) {
      out.push({
        dimension: "evidence_device",
        anomaly_code: "EVIDENCE_REVOKED_DEVICE_ACTIVE_PAIRING_OR_SESSION",
        severity: "critical",
        primary_entity_type: "warehouse_device",
        primary_entity_id: r.id,
        primary_entity_ref: r.device_code,
        org_id: null,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "device", id: r.id, ref: r.device_code }],
        title_en: `Device ${r.device_code} (${r.approval_status}) still holds active pairing/session/lease`,
        title_zh: `设备 ${r.device_code}（状态 ${r.approval_status}）仍残留有效配对、控制会话或租约`,
        expected_fact: { active_pairings: 0, active_sessions: 0, active_leases: 0 },
        actual_fact: { active_pairings: r.active_pairings, active_sessions: r.active_sessions, active_leases: r.active_leases },
        recommended_action: "expire_stale_lease_or_session",
      });
    }
  }

  return out;
}

async function detectClocksLeases(
  db: DB,
  orgId: string | null,
  warehouseId: string | null,
  allowedWarehouses: string[] | null,
): Promise<DetectedDiscrepancy[]> {
  const out: DetectedDiscrepancy[] = [];
  const whCond = (col: string, params: unknown[]) => appendWarehouseCond(col, warehouseId, allowedWarehouses, params);

  // 1. Live storage clock for an already-outbound/dispatched/disposed item OR an active Golden Sample benchmark
  {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND scc.org_id = $${p.length}`) : "";
    const whSql = whCond(ITEM_WAREHOUSE_EXPR, p);
    const orphanClocks = (
      await db.query<{ id: string; org_id: string; warehouse_item_id: string; item_code: string; custody_state: string; status: string; warehouse_id: string | null }>(
        `SELECT scc.id, scc.org_id, scc.warehouse_item_id, wi.code AS item_code, wi.custody_state, scc.status,
                ${ITEM_WAREHOUSE_EXPR} AS warehouse_id
         FROM storage_custody_clocks scc
         JOIN warehouse_items wi ON wi.id = scc.warehouse_item_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         WHERE scc.status IN ('free_active', 'waiting_free', 'paused_platform', 'overdue_accruing', 'paused_manual_quote')
           ${orgSql} ${whSql}
           AND (
             wi.custody_state IN ('outbound', 'dispatched', 'disposed')
             OR EXISTS (
               SELECT 1 FROM golden_sample_benchmarks gsb
               WHERE gsb.item_id = wi.id AND gsb.state IN ('active', 'frozen', 'expired')
             )
           )
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of orphanClocks) {
      out.push({
        dimension: "clocks_leases",
        anomaly_code: "CLOCK_ACTIVE_STORAGE_FOR_DISPATCHED_OR_GOLDEN_ITEM",
        severity: "high",
        primary_entity_type: "storage_custody_clock",
        primary_entity_id: r.id,
        primary_entity_ref: r.item_code,
        org_id: r.org_id,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "warehouse_item", id: r.warehouse_item_id, ref: r.item_code, path: `/wh/samples/${r.item_code}` }],
        title_en: `Ordinary storage clock remains ${r.status} for ${r.custody_state} / Golden Sample item ${r.item_code}`,
        title_zh: `实物 ${r.item_code}（${r.custody_state} / 确认样）的普通仓储计时仍在运行（${r.status}）`,
        expected_fact: { clock_stopped: true },
        actual_fact: { clock_status: r.status, item_custody_state: r.custody_state },
        recommended_action: "stop_orphan_storage_clock",
      });
    }
  }

  // 2. Expired signed payment links still in 'active' state
  if (allowedWarehouses === null && !warehouseId) {
    const p: unknown[] = [];
    const orgSql = orgId ? (p.push(orgId), `AND org_id = $${p.length}`) : "";
    const staleLinks = (
      await db.query<{ id: string; link_code: string; statement_id: string; org_id: string; expires_at: Date }>(
        `SELECT id, link_code, statement_id, org_id, expires_at
         FROM billing_payment_links
         WHERE state = 'active' AND revoked_at IS NULL AND expires_at <= now()
           ${orgSql}
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of staleLinks) {
      out.push({
        dimension: "clocks_leases",
        anomaly_code: "CLOCK_EXPIRED_PAYMENT_LINK_STILL_ACTIVE",
        severity: "medium",
        primary_entity_type: "billing_payment_link",
        primary_entity_id: r.id,
        primary_entity_ref: r.link_code,
        org_id: r.org_id,
        warehouse_id: null,
        related_links: [{ type: "statement", id: r.statement_id }],
        title_en: `Signed payment link ${r.link_code} passed expires_at but remains active`,
        title_zh: `免登录付款链接 ${r.link_code} 已过期但状态仍为 active`,
        expected_fact: { state: "expired" },
        actual_fact: { state: "active", expires_at: r.expires_at },
        recommended_action: "revoke_stale_payment_link",
      });
    }

    // 3. Expired privacy export bundles still 'ready' or 'queued'
    const staleBundles = (
      await db.query<{ id: string; org_id: string; user_id: string; status: string; expires_at: Date }>(
        `SELECT id, org_id, user_id, status, expires_at
         FROM privacy_export_bundles
         WHERE status IN ('queued', 'ready') AND revoked_at IS NULL AND expires_at <= now()
           ${orgSql}
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of staleBundles) {
      out.push({
        dimension: "clocks_leases",
        anomaly_code: "CLOCK_EXPIRED_EXPORT_BUNDLE_STILL_READY",
        severity: "low",
        primary_entity_type: "privacy_export_bundle",
        primary_entity_id: r.id,
        primary_entity_ref: r.id.slice(0, 8),
        org_id: r.org_id,
        warehouse_id: null,
        related_links: [{ type: "customer", id: r.org_id }],
        title_en: `Privacy export bundle ${r.id.slice(0, 8)} expired without transitioning status`,
        title_zh: `私有导出归档 ${r.id.slice(0, 8)} 已过有效期但尚未标为 expired`,
        expected_fact: { status: "expired" },
        actual_fact: { status: r.status, expires_at: r.expires_at },
        recommended_action: "expire_stale_export_bundle",
      });
    }
  }

  // 4. Expired device_control_leases still 'active'
  if (!orgId) {
    const p: unknown[] = [];
    const whSql = whCond("wd.warehouse_id", p);
    const staleLeases = (
      await db.query<{ id: string; device_id: string; device_code: string; warehouse_id: string; expires_at: Date }>(
        `SELECT dcl.id, dcl.device_id, wd.device_code, wd.warehouse_id, dcl.expires_at
         FROM device_control_leases dcl
         JOIN warehouse_devices wd ON wd.id = dcl.device_id
         WHERE dcl.status = 'active' AND dcl.expires_at <= now()
           ${whSql}
         LIMIT 200`,
        p,
      )
    ).rows;
    for (const r of staleLeases) {
      out.push({
        dimension: "clocks_leases",
        anomaly_code: "CLOCK_STALE_DEVICE_CONTROL_LEASE",
        severity: "medium",
        primary_entity_type: "device_control_lease",
        primary_entity_id: r.id,
        primary_entity_ref: r.device_code,
        org_id: null,
        warehouse_id: r.warehouse_id,
        related_links: [{ type: "device", id: r.device_id, ref: r.device_code }],
        title_en: `Expired control lease for device ${r.device_code} remains active`,
        title_zh: `设备 ${r.device_code} 的过期控制租约尚未失效`,
        expected_fact: { lease_status: "expired" },
        actual_fact: { lease_status: "active", expires_at: r.expires_at },
        recommended_action: "expire_stale_lease_or_session",
      });
    }
  }

  // 5. Dead/exhausted outbox_events summary sentinel (attempts >= 5)
  if (!orgId && allowedWarehouses === null && !warehouseId) {
    const deadCount = (
      await db.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM outbox_events WHERE processed_at IS NULL AND attempts >= 5`,
      )
    ).rows[0]?.c ?? 0;
    if (deadCount > 0) {
      out.push({
        dimension: "clocks_leases",
        anomaly_code: "CLOCK_EXHAUSTED_OUTBOX_JOBS",
        severity: "high",
        primary_entity_type: "outbox_queue",
        primary_entity_id: "00000000-0000-0000-0000-000000000001",
        primary_entity_ref: `OUTBOX-DEAD-${deadCount}`,
        org_id: null,
        warehouse_id: null,
        related_links: [{ type: "operations", id: "00000000-0000-0000-0000-000000000001", path: "/admin/operations" }],
        title_en: `${deadCount} exhausted outbox job(s) require inspection/retry in /admin/operations`,
        title_zh: `存在 ${deadCount} 条重试耗尽后台任务需在运营后台核查重排`,
        expected_fact: { exhausted_outbox_jobs: 0 },
        actual_fact: { exhausted_outbox_jobs: deadCount },
        recommended_action: "create_support_escalation_ticket",
      });
    }
  }

  return out;
}

const scanInputSchema = z.object({
  dimensions: z.array(z.enum(RECONCILIATION_DIMENSIONS)).min(1).max(6).optional(),
  scope_org_id: z.string().uuid().optional(),
  scope_warehouse_id: z.string().uuid().optional(),
  run_mode: z.enum(["manual_full", "manual_targeted", "scheduled", "post_compensation_reverify"]).optional(),
});

async function executeReadOnlyRun(
  db: DB,
  actor: Actor | null,
  params: {
    dimensions: ReconciliationDimension[];
    scopeOrgId: string | null;
    scopeWarehouseId: string | null;
    allowedWarehouses: string[] | null;
    runMode: "manual_full" | "manual_targeted" | "scheduled" | "post_compensation_reverify";
  },
) {
  const runId = uuid();
  const runCode = `REC-${Date.now().toString(36).toUpperCase()}-${uuid().slice(0, 6).toUpperCase()}`;
  await db.query(
    `INSERT INTO reconciliation_scan_runs (
       id, run_code, run_mode, scope_dimensions, scope_org_id, scope_warehouse_id, status, triggered_by
     ) VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)`,
    [runId, runCode, params.runMode, params.dimensions, params.scopeOrgId, params.scopeWarehouseId, actor?.id ?? null],
  );

  const detected: DetectedDiscrepancy[] = [];
  for (const dim of params.dimensions) {
    if (dim === "scope_coverage") {
      detected.push(...(await detectScopeCoverage(db, params.scopeOrgId, params.scopeWarehouseId, params.allowedWarehouses)));
    } else if (dim === "physical_custody") {
      detected.push(...(await detectPhysicalCustody(db, params.scopeOrgId, params.scopeWarehouseId, params.allowedWarehouses)));
    } else if (dim === "region_address") {
      detected.push(...(await detectRegionAddress(db, params.scopeOrgId)));
    } else if (dim === "finance_merchant") {
      detected.push(...(await detectFinanceMerchant(db, params.scopeOrgId)));
    } else if (dim === "evidence_device") {
      detected.push(...(await detectEvidenceDevice(db, params.scopeOrgId, params.scopeWarehouseId, params.allowedWarehouses)));
    } else if (dim === "clocks_leases") {
      detected.push(...(await detectClocksLeases(db, params.scopeOrgId, params.scopeWarehouseId, params.allowedWarehouses)));
    }
  }

  const keyFor = (d: Pick<DetectedDiscrepancy, "dimension" | "anomaly_code" | "primary_entity_type" | "primary_entity_id">) =>
    `${d.dimension}:${d.anomaly_code}:${d.primary_entity_type}:${d.primary_entity_id}`;
  const uniqueDetectedMap = new Map<string, DetectedDiscrepancy>();
  for (const item of detected) {
    const k = keyFor(item);
    if (!uniqueDetectedMap.has(k)) {
      uniqueDetectedMap.set(k, item);
    }
  }
  const uniqueDetected = [...uniqueDetectedMap.values()];

  let newOpened = 0;
  const seenKeys = new Set<string>();

  for (const item of uniqueDetected) {
    const k = keyFor(item);
    seenKeys.add(k);
    const existing = (
      await db.query<{ id: string }>(
        `SELECT id FROM reconciliation_discrepancies
         WHERE dimension = $1 AND anomaly_code = $2 AND primary_entity_type = $3 AND primary_entity_id = $4
           AND status IN ('open', 'acknowledged', 'compensating', 'pending_reverification')
         LIMIT 1 FOR UPDATE`,
        [item.dimension, item.anomaly_code, item.primary_entity_type, item.primary_entity_id],
      )
    ).rows[0];
    if (existing) {
      await db.query(
        `UPDATE reconciliation_discrepancies
         SET last_detected_run_id = $2,
             detection_count = detection_count + 1,
             last_detected_at = now(),
             severity = $3,
             primary_entity_ref = COALESCE($4, primary_entity_ref),
             related_links = $5::jsonb,
             expected_fact = $6::jsonb,
             actual_fact = $7::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [
          existing.id,
          runId,
          item.severity,
          item.primary_entity_ref,
          JSON.stringify(item.related_links),
          JSON.stringify(item.expected_fact),
          JSON.stringify(item.actual_fact),
        ],
      );
    } else {
      newOpened += 1;
      await db.query(
        `INSERT INTO reconciliation_discrepancies (
           id, discrepancy_code, dimension, anomaly_code, severity, primary_entity_type, primary_entity_id,
           primary_entity_ref, org_id, warehouse_id, related_links, title_en, title_zh, expected_fact, actual_fact,
           recommended_action, status, first_detected_run_id, last_detected_run_id
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15::jsonb,
           $16, 'open', $17, $17
         )`,
        [
          uuid(),
          `DISC-${Date.now().toString(36).toUpperCase()}-${uuid().slice(0, 6).toUpperCase()}`,
          item.dimension,
          item.anomaly_code,
          item.severity,
          item.primary_entity_type,
          item.primary_entity_id,
          item.primary_entity_ref,
          item.org_id,
          item.warehouse_id,
          JSON.stringify(item.related_links),
          item.title_en,
          item.title_zh,
          JSON.stringify(item.expected_fact),
          JSON.stringify(item.actual_fact),
          item.recommended_action,
          runId,
        ],
      );
    }
  }

  // Only resolve discrepancies that were actually covered by this scan scope and are no longer detected!
  const candidateSqlArgs: unknown[] = [params.dimensions];
  const scopeFilterParts: string[] = [];
  if (params.scopeOrgId) {
    candidateSqlArgs.push(params.scopeOrgId);
    scopeFilterParts.push(`org_id = $${candidateSqlArgs.length}`);
  }
  if (params.scopeWarehouseId) {
    candidateSqlArgs.push(params.scopeWarehouseId);
    scopeFilterParts.push(`warehouse_id = $${candidateSqlArgs.length}`);
  } else if (params.allowedWarehouses !== null) {
    candidateSqlArgs.push(params.allowedWarehouses);
    scopeFilterParts.push(`warehouse_id = ANY($${candidateSqlArgs.length}::uuid[])`);
  }
  const extraScopeWhere = scopeFilterParts.length > 0 ? `AND ${scopeFilterParts.join(" AND ")}` : "";
  const openInScope = (
    await db.query<{
      id: string;
      dimension: ReconciliationDimension;
      anomaly_code: string;
      primary_entity_type: string;
      primary_entity_id: string;
    }>(
      `SELECT id, dimension, anomaly_code, primary_entity_type, primary_entity_id
       FROM reconciliation_discrepancies
       WHERE status IN ('open', 'acknowledged', 'compensating', 'pending_reverification')
         AND dimension = ANY($1::text[])
         ${extraScopeWhere}
       FOR UPDATE`,
      candidateSqlArgs,
    )
  ).rows;

  let resolvedCount = 0;
  for (const row of openInScope) {
    if (!seenKeys.has(keyFor(row))) {
      resolvedCount += 1;
      await db.query(
        `UPDATE reconciliation_discrepancies
         SET status = 'verified_resolved',
             resolution_run_id = $2,
             resolved_by = $3,
             resolved_at = now(),
             resolution_note = 'Verified clean by reconciliation scan',
             updated_at = now()
         WHERE id = $1`,
        [row.id, runId, actor?.id ?? null],
      );
    }
  }

  const summaries: Record<string, { detected_count: number; open_total: number; health: string }> = {};
  let overallHealth: "healthy" | "degraded" | "critical" | "unknown" = "healthy";
  for (const dim of params.dimensions) {
    const dimDetected = uniqueDetected.filter((d) => d.dimension === dim);
    const hasCriticalOrHigh = dimDetected.some((d) => d.severity === "critical" || d.severity === "high");
    const dimHealth = dimDetected.length === 0 ? "healthy" : hasCriticalOrHigh ? "critical" : "degraded";
    summaries[dim] = { detected_count: dimDetected.length, open_total: dimDetected.length, health: dimHealth };
    if (dimHealth === "critical") overallHealth = "critical";
    else if (dimHealth === "degraded" && overallHealth !== "critical") overallHealth = "degraded";
  }

  const completedRun = await one(
    db,
    `UPDATE reconciliation_scan_runs
     SET status = 'completed',
         overall_health = $2,
         dimension_summaries = $3::jsonb,
         total_discrepancies_found = $4,
         new_discrepancies_opened = $5,
         discrepancies_reverified_resolved = $6,
         completed_at = now()
     WHERE id = $1
     RETURNING *`,
    [runId, overallHealth, JSON.stringify(summaries), uniqueDetected.length, newOpened, resolvedCount],
  );

  return {
    run: completedRun,
    total_discrepancies_found: uniqueDetected.length,
    new_discrepancies_opened: newOpened,
    discrepancies_reverified_resolved: resolvedCount,
    dimension_summaries: summaries,
  };
}

export async function runSixDimReconciliationScan(db: DB, actor: Actor, rawInput?: unknown) {
  assertStaffAllowedReconciliation(actor);
  const input = scanInputSchema.parse(rawInput ?? {});
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  if (allowedWarehouses !== null) {
    guard(allowedWarehouses.length > 0, "WAREHOUSE_SCOPE_DENIED", "No warehouse scope assigned to this account.", 403);
  }
  if (input.scope_warehouse_id) {
    assertWarehouseAllowed(allowedWarehouses, input.scope_warehouse_id);
  }
  const dimensions = input.dimensions ?? (allowedWarehouses !== null ? [...WAREHOUSE_SAFE_DIMENSIONS] : [...RECONCILIATION_DIMENSIONS]);
  if (allowedWarehouses !== null) {
    for (const d of dimensions) {
      if (!WAREHOUSE_SAFE_DIMENSIONS.includes(d)) {
        guard(false, "FORBIDDEN", "Warehouse administrators cannot execute finance_merchant or region_address scans.", 403);
      }
    }
  }
  const effectiveWarehouseId =
    input.scope_warehouse_id ?? (allowedWarehouses !== null && allowedWarehouses.length === 1 ? allowedWarehouses[0] : null);
  const runMode =
    input.run_mode ??
    (input.dimensions || input.scope_org_id || effectiveWarehouseId || allowedWarehouses !== null ? "manual_targeted" : "manual_full");
  const result = await executeReadOnlyRun(db, actor, {
    dimensions,
    scopeOrgId: input.scope_org_id ?? null,
    scopeWarehouseId: effectiveWarehouseId,
    allowedWarehouses,
    runMode,
  });
  await audit(db, actor, "run_six_dim_reconciliation_scan", "reconciliation_scan_runs", String((result.run as { id: string }).id), {
    dimensions,
    total_discrepancies_found: result.total_discrepancies_found,
    new_discrepancies_opened: result.new_discrepancies_opened,
    discrepancies_reverified_resolved: result.discrepancies_reverified_resolved,
  });
  return result;
}

export async function getSixDimReconciliationOverview(db: DB, actor: Actor) {
  assertStaffAllowedReconciliation(actor);
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  const whParams: unknown[] = [];
  let whWhere = "";
  if (allowedWarehouses !== null) {
    whParams.push(allowedWarehouses, [...WAREHOUSE_SAFE_DIMENSIONS]);
    whWhere = `AND warehouse_id = ANY($1::uuid[]) AND dimension = ANY($2::text[])`;
  }

  const openCounts = (
    await db.query<{ dimension: ReconciliationDimension; severity: DiscrepancySeverity; c: number }>(
      `SELECT dimension, severity, COUNT(*)::int AS c
       FROM reconciliation_discrepancies
       WHERE status IN ('open', 'acknowledged', 'compensating', 'pending_reverification')
         ${whWhere}
       GROUP BY dimension, severity`,
      whParams,
    )
  ).rows;

  const runsSql =
    allowedWarehouses !== null
      ? `SELECT id, run_code, run_mode, scope_dimensions, scope_org_id, scope_warehouse_id, overall_health, dimension_summaries, completed_at, status
         FROM reconciliation_scan_runs
         WHERE status = 'completed' AND scope_warehouse_id = ANY($1::uuid[])
         ORDER BY completed_at DESC NULLS LAST, started_at DESC LIMIT 50`
      : `SELECT id, run_code, run_mode, scope_dimensions, scope_org_id, scope_warehouse_id, overall_health, dimension_summaries, completed_at, status
         FROM reconciliation_scan_runs
         WHERE status = 'completed'
         ORDER BY completed_at DESC NULLS LAST, started_at DESC LIMIT 50`;

  const latestRuns = (
    await db.query<{
      id: string;
      run_code: string;
      run_mode: string;
      scope_dimensions: string[];
      scope_org_id: string | null;
      scope_warehouse_id: string | null;
      overall_health: string;
      dimension_summaries: Record<string, { health?: string; detected_count?: number }>;
      completed_at: Date | null;
      status: string;
    }>(runsSql, allowedWarehouses !== null ? [allowedWarehouses] : [])
  ).rows;

  const dimensions: Record<
    string,
    {
      dimension: ReconciliationDimension;
      health: "healthy" | "degraded" | "critical" | "unknown";
      open_count: number;
      critical_count: number;
      high_count: number;
      last_verified_at: string | null;
      last_run_code: string | null;
    }
  > = {};

  let anyUnknown = false;
  let anyCritical = false;
  let anyDegraded = false;

  for (const dim of RECONCILIATION_DIMENSIONS) {
    const dimOpen = openCounts.filter((r) => r.dimension === dim);
    const openCount = dimOpen.reduce((s, r) => s + r.c, 0);
    const criticalCount = dimOpen.filter((r) => r.severity === "critical").reduce((s, r) => s + r.c, 0);
    const highCount = dimOpen.filter((r) => r.severity === "high").reduce((s, r) => s + r.c, 0);
    // Do not promote targeted (org-scoped / single-wh for global staff) or post-compensation reverify runs as baseline full-scope proof
    const lastRun = latestRuns.find(
      (r) =>
        Array.isArray(r.scope_dimensions) &&
        r.scope_dimensions.includes(dim) &&
        r.scope_org_id === null &&
        r.run_mode !== "post_compensation_reverify" &&
        (allowedWarehouses !== null ? Boolean(r.scope_warehouse_id && allowedWarehouses.includes(r.scope_warehouse_id)) : r.scope_warehouse_id === null),
    );

    let health: "healthy" | "degraded" | "critical" | "unknown" = "unknown";
    if (!lastRun) {
      health = "unknown";
      anyUnknown = true;
    } else if (criticalCount > 0 || highCount > 0) {
      health = "critical";
      anyCritical = true;
    } else if (openCount > 0) {
      health = "degraded";
      anyDegraded = true;
    } else {
      health = "healthy";
    }

    dimensions[dim] = {
      dimension: dim,
      health,
      open_count: openCount,
      critical_count: criticalCount,
      high_count: highCount,
      last_verified_at: lastRun?.completed_at ? new Date(lastRun.completed_at).toISOString() : null,
      last_run_code: lastRun?.run_code ?? null,
    };
  }

  const overallHealth = anyCritical ? "critical" : anyDegraded ? "degraded" : anyUnknown ? "unknown" : "healthy";
  return {
    overall_health: overallHealth,
    dimensions: RECONCILIATION_DIMENSIONS.map((d) => dimensions[d]),
    recent_runs: latestRuns.slice(0, 10),
  };
}

export async function listReconciliationScans(db: DB, actor: Actor, limitInput?: number) {
  assertStaffAllowedReconciliation(actor);
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  const limit = Math.min(100, Math.max(1, limitInput ?? 30));
  if (allowedWarehouses !== null) {
    const rows = (
      await db.query(
        `SELECT * FROM reconciliation_scan_runs
         WHERE scope_warehouse_id = ANY($2::uuid[])
         ORDER BY started_at DESC LIMIT $1`,
        [limit, allowedWarehouses],
      )
    ).rows;
    return { rows };
  }
  const rows = (
    await db.query(`SELECT * FROM reconciliation_scan_runs ORDER BY started_at DESC LIMIT $1`, [limit])
  ).rows;
  return { rows };
}

export async function listReconciliationDiscrepancies(
  db: DB,
  actor: Actor,
  filters?: { dimension?: string; status?: string; severity?: string; q?: string; page?: number; limit?: number },
) {
  assertStaffAllowedReconciliation(actor);
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  const conds: string[] = [];
  const args: unknown[] = [];
  if (allowedWarehouses !== null) {
    args.push(allowedWarehouses);
    conds.push(`d.warehouse_id = ANY($${args.length}::uuid[])`);
  }
  if (filters?.dimension && filters.dimension !== "all") {
    args.push(filters.dimension);
    conds.push(`d.dimension = $${args.length}`);
  }
  if (filters?.status && filters.status !== "all") {
    args.push(filters.status);
    conds.push(`d.status = $${args.length}`);
  }
  if (filters?.severity && filters.severity !== "all") {
    args.push(filters.severity);
    conds.push(`d.severity = $${args.length}`);
  }
  if (filters?.q?.trim()) {
    args.push(`%${filters.q.trim()}%`);
    conds.push(`(d.discrepancy_code ILIKE $${args.length} OR d.anomaly_code ILIKE $${args.length} OR d.primary_entity_ref ILIKE $${args.length})`);
  }
  const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const page = Math.max(1, filters?.page ?? 1);
  const limit = Math.min(100, Math.max(1, filters?.limit ?? 30));
  const offset = (page - 1) * limit;

  const total = (await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM reconciliation_discrepancies d ${whereSql}`, args)).rows[0]?.c ?? 0;
  args.push(limit, offset);
  const rows = (
    await db.query(
      `SELECT d.*, crp.receiving_code
       FROM reconciliation_discrepancies d
       LEFT JOIN LATERAL (
         SELECT receiving_code FROM customer_receiving_profiles WHERE org_id = d.org_id LIMIT 1
       ) crp ON true
       ${whereSql}
       ORDER BY CASE d.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 WHEN 'compensating' THEN 2 WHEN 'pending_reverification' THEN 3 ELSE 4 END,
                CASE d.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                d.last_detected_at DESC
       LIMIT $${args.length - 1} OFFSET $${args.length}`,
      args,
    )
  ).rows;
  return { rows, total, page, has_more: offset + rows.length < total };
}

export async function getReconciliationDiscrepancyDetail(db: DB, actor: Actor, discrepancyId: string) {
  assertStaffAllowedReconciliation(actor);
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  const discrepancy = (
    await db.query<{ warehouse_id: string | null; anomaly_code: string }>(
      `SELECT d.*, crp.receiving_code
       FROM reconciliation_discrepancies d
       LEFT JOIN LATERAL (
         SELECT receiving_code FROM customer_receiving_profiles WHERE org_id = d.org_id LIMIT 1
       ) crp ON true
       WHERE d.id = $1`,
      [discrepancyId],
    )
  ).rows[0];
  guard(discrepancy, "NOT_FOUND", "Reconciliation discrepancy not found.", 404);
  assertWarehouseAllowed(allowedWarehouses, discrepancy.warehouse_id);
  const actions = (
    await db.query(
      `SELECT a.*, u.display_name AS executed_by_name, au.display_name AS approved_by_name
       FROM reconciliation_compensation_actions a
       LEFT JOIN users u ON u.id = a.executed_by
       LEFT JOIN users au ON au.id = a.approved_by
       WHERE a.discrepancy_id = $1
       ORDER BY a.created_at DESC`,
      [discrepancyId],
    )
  ).rows;
  return {
    discrepancy,
    actions,
    allowed_actions: ANOMALY_ACTION_ALLOWLIST[discrepancy.anomaly_code] ?? ["reverify_only", "create_support_escalation_ticket", "record_manual_exception"],
  };
}

export async function acknowledgeReconciliationDiscrepancy(db: DB, actor: Actor, discrepancyId: string, rawInput?: unknown) {
  assertStaffAllowedReconciliation(actor);
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);
  const input = z.object({ owner_user_id: z.string().uuid().optional() }).parse(rawInput ?? {});
  const row = await one<{ id: string; status: DiscrepancyStatus; warehouse_id: string | null }>(
    db,
    `SELECT id, status, warehouse_id FROM reconciliation_discrepancies WHERE id = $1 FOR UPDATE`,
    [discrepancyId],
  );
  assertWarehouseAllowed(allowedWarehouses, row.warehouse_id);
  guard(["open", "acknowledged"].includes(row.status), "RECONCILIATION_DISCREPANCY_TERMINAL", "This discrepancy cannot be acknowledged in its current state.", 409);

  const ownerId = input.owner_user_id ?? actor.id;
  const updated = await one(
    db,
    `UPDATE reconciliation_discrepancies
     SET status = 'acknowledged',
         owner_user_id = $2,
         acknowledged_by = COALESCE(acknowledged_by, $3),
         acknowledged_at = COALESCE(acknowledged_at, now()),
         updated_at = now()
     WHERE id = $1 RETURNING *`,
    [discrepancyId, ownerId, actor.id],
  );
  await audit(db, actor, "acknowledge_reconciliation_discrepancy", "reconciliation_discrepancies", discrepancyId, { owner_user_id: ownerId });
  return updated;
}

const compensateSchema = z.object({
  action_kind: z.enum(COMPENSATION_ACTION_KINDS),
  reason: z.string().trim().min(2).max(1000),
  approved_by: z.string().uuid().optional(),
});

export async function executeDiscrepancyCompensation(
  db: DB,
  actor: Actor,
  discrepancyId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  assertStaffAllowedReconciliation(actor);
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = compensateSchema.parse(rawInput ?? {});
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);

  const disc = await one<{
    id: string;
    discrepancy_code: string;
    dimension: ReconciliationDimension;
    anomaly_code: string;
    primary_entity_type: string;
    primary_entity_id: string;
    primary_entity_ref: string | null;
    org_id: string | null;
    warehouse_id: string | null;
    status: DiscrepancyStatus;
    acknowledged_by: string | null;
    expected_fact: Record<string, unknown>;
    actual_fact: Record<string, unknown>;
  }>(db, `SELECT * FROM reconciliation_discrepancies WHERE id = $1 FOR UPDATE`, [discrepancyId]);

  assertWarehouseAllowed(allowedWarehouses, disc.warehouse_id);
  guard(
    ["open", "acknowledged", "compensating", "pending_reverification"].includes(disc.status),
    "RECONCILIATION_DISCREPANCY_TERMINAL",
    "Discrepancy is already verified resolved or superseded.",
    409,
  );
  if (disc.dimension === "finance_merchant") {
    role(actor, ...FINANCE_OR_AUDIT_ROLES);
  }
  const allowedActions = ANOMALY_ACTION_ALLOWLIST[disc.anomaly_code] ?? ["reverify_only", "create_support_escalation_ticket", "record_manual_exception"];
  guard(
    allowedActions.includes(input.action_kind),
    "RECONCILIATION_ACTION_INCOMPATIBLE",
    `Action '${input.action_kind}' is not valid for anomaly '${disc.anomaly_code}'.`,
    409,
  );

  const candidateApprover =
    input.approved_by && input.approved_by !== actor.id
      ? input.approved_by
      : disc.acknowledged_by && disc.acknowledged_by !== actor.id
        ? disc.acknowledged_by
        : null;

  if (input.action_kind === "record_manual_exception") {
    guard(
      candidateApprover && candidateApprover !== actor.id,
      "RECONCILIATION_SOD_REQUIRED",
      "Manual exception resolution requires a second active staff member as approved_by or prior acknowledger.",
      403,
    );
    const validApprover = (
      await db.query<{ id: string }>(
        `SELECT u.id
         FROM users u
         JOIN staff_roles sr ON sr.user_id = u.id
         WHERE u.id = $1 AND u.status = 'active'
           AND sr.role IN ('super_admin', 'finance', 'warehouse_admin')
         LIMIT 1`,
        [candidateApprover],
      )
    ).rows[0];
    guard(
      validApprover,
      "RECONCILIATION_SOD_REQUIRED",
      "Manual exception approver must be an active authorized staff user.",
      403,
    );
  }

  const beforeSnapshot: Record<string, unknown> = { status: disc.status, actual_fact: disc.actual_fact };
  let afterSnapshot: Record<string, unknown> = {};
  let nextDiscStatus: DiscrepancyStatus = "pending_reverification";

  if (input.action_kind === "reverify_only") {
    afterSnapshot = { action: "targeted_reverification_triggered" };
  } else if (input.action_kind === "expire_stale_lease_or_session") {
    if (disc.primary_entity_type === "device_control_lease") {
      await db.query(
        `UPDATE device_control_leases SET status = 'expired', ended_at = COALESCE(ended_at, now()), end_reason = $2 WHERE id = $1 AND status = 'active'`,
        [disc.primary_entity_id, input.reason.slice(0, 300)],
      );
    } else if (disc.primary_entity_type === "warehouse_device") {
      await db.query(
        `UPDATE device_control_leases SET status = 'revoked', ended_at = COALESCE(ended_at, now()), end_reason = $2 WHERE device_id = $1 AND status = 'active'`,
        [disc.primary_entity_id, input.reason.slice(0, 300)],
      );
      await db.query(
        `UPDATE capture_control_sessions SET session_status = 'revoked', closed_at = COALESCE(closed_at, now()), close_reason = $2, updated_at = now()
         WHERE device_id = $1 AND session_status IN ('active', 'reconnecting')`,
        [disc.primary_entity_id, input.reason.slice(0, 300)],
      );
      await db.query(
        `UPDATE capture_device_pairings SET status = 'revoked', unpaired_by = $2, unpaired_at = COALESCE(unpaired_at, now()), unpair_reason = $3, updated_at = now()
         WHERE device_id = $1 AND status = 'active'`,
        [disc.primary_entity_id, actor.id, input.reason.slice(0, 300)],
      );
    }
    afterSnapshot = { device_sessions_and_leases_revoked_for: disc.primary_entity_id };
  } else if (input.action_kind === "stop_orphan_storage_clock") {
    const clk = await one<{ id: string; status: string }>(
      db,
      `SELECT id, status FROM storage_custody_clocks WHERE id = $1 OR warehouse_item_id = $1 LIMIT 1`,
      [disc.primary_entity_id],
    );
    if (!["dispatched_stopped", "cancelled_stopped"].includes(clk.status)) {
      await transitionStorageClockState(db, actor, clk.id, { action: "stop_dispatched", reason: input.reason });
    }
    afterSnapshot = { clock_id: clk.id, stopped: true };
  } else if (input.action_kind === "revoke_stale_payment_link") {
    const link = await one<{ id: string; statement_id: string }>(
      db,
      `SELECT id, statement_id FROM billing_payment_links WHERE id = $1 FOR UPDATE`,
      [disc.primary_entity_id],
    );
    await db.query(
      `UPDATE billing_payment_links SET state = 'expired', updated_at = now() WHERE id = $1 AND state = 'active' AND expires_at <= now()`,
      [link.id],
    );
    await invalidatePaymentLinksAndRemindersForStatement(db, link.statement_id, "expired", {
      actorId: actor.id,
      reason: `Reconciliation ${disc.discrepancy_code}`,
    });
    afterSnapshot = { link_id: link.id, state: "expired" };
  } else if (input.action_kind === "expire_stale_export_bundle") {
    await db.query(
      `UPDATE privacy_export_bundles SET status = 'expired', updated_at = now() WHERE id = $1 AND status IN ('queued', 'ready') AND expires_at <= now()`,
      [disc.primary_entity_id],
    );
    afterSnapshot = { bundle_id: disc.primary_entity_id, status: "expired" };
  } else if (input.action_kind === "sync_receivable_paid_state") {
    const ro = await one<{ id: string; amount_cents: number; paid_cents: number; waived_cents: number }>(
      db,
      `SELECT id, amount_cents, paid_cents, waived_cents FROM receivable_obligations WHERE id = $1 FOR UPDATE`,
      [disc.primary_entity_id],
    );
    const allocSum = (
      await db.query<{ s: number }>(
        `SELECT COALESCE(SUM(bpa.allocated_cents), 0)::int AS s
         FROM billing_payment_allocations bpa
         JOIN billing_payment_intents bpi ON bpi.id = bpa.payment_intent_id
         WHERE bpa.obligation_id = $1 AND bpi.state IN ('succeeded', 'partially_refunded', 'refunded')`,
        [ro.id],
      )
    ).rows[0]?.s ?? 0;
    guard(
      allocSum >= ro.paid_cents,
      "RECONCILIATION_ACTION_INCOMPATIBLE",
      "Existing receivable paid_cents exceeds succeeded allocations and cannot be decremented due to ledger immutability; escalate via refund/ticket.",
      409,
    );
    const dueRemaining = Math.max(0, ro.amount_cents - allocSum - ro.waived_cents);
    const nextState = dueRemaining === 0 ? "paid" : allocSum > 0 ? "partially_paid" : "open";
    await db.query(
      `UPDATE receivable_obligations SET paid_cents = $2, state = $3, updated_at = now() WHERE id = $1`,
      [ro.id, allocSum, nextState],
    );
    afterSnapshot = { obligation_id: ro.id, paid_cents: allocSum, state: nextState };
  } else if (input.action_kind === "sync_batch_release_eligibility") {
    if (disc.primary_entity_type === "dispatch_batch") {
      await db.query(
        `UPDATE dispatch_batches SET state = 'quoted', revision = revision + 1 WHERE id = $1 AND state = 'paid'`,
        [disc.primary_entity_id],
      );
      const batchItems = (
        await db.query<{ item_id: string }>(`SELECT item_id FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`, [
          disc.primary_entity_id,
        ])
      ).rows.map((r) => String(r.item_id));
      if (batchItems.length > 0) {
        await syncOutboundDispatchBatchReleaseFromItems(db, batchItems);
      }
    }
    afterSnapshot = { resynced_entity_id: disc.primary_entity_id };
  } else if (input.action_kind === "open_order_block") {
    let targetOrderId: string | null = null;
    if (disc.primary_entity_type === "sampling_plan_version") {
      targetOrderId =
        (await db.query<{ order_id: string }>(`SELECT order_id FROM sampling_plan_versions WHERE id = $1`, [disc.primary_entity_id])).rows[0]
          ?.order_id ?? null;
    } else if (disc.primary_entity_type === "warehouse_item") {
      targetOrderId =
        (
          await db.query<{ order_id: string }>(
            `SELECT ol.order_id FROM order_line_item_links l JOIN order_lines ol ON ol.id = l.order_line_id
             WHERE l.item_id = $1 AND l.unlinked_at IS NULL LIMIT 1`,
            [disc.primary_entity_id],
          )
        ).rows[0]?.order_id ?? null;
    }
    if (targetOrderId) {
      await db.query(
        `INSERT INTO order_blocks (id, order_id, reason, object_key, opened_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT DO NOTHING`,
        [uuid(), targetOrderId, disc.anomaly_code.toLowerCase(), `recon:${disc.id}`],
      );
    }
    afterSnapshot = { order_block_opened_for: targetOrderId };
  } else if (input.action_kind === "create_support_escalation_ticket") {
    if (disc.org_id) {
      const tkId = uuid();
      await db.query(
        `INSERT INTO tickets (id, public_no, org_id, category, state, subject, details)
         VALUES ($1, $2, $3, 'privacy_share', 'open', $4, $5::jsonb)`,
        [
          tkId,
          `TKREC-${uuid().slice(0, 8).toUpperCase()}`,
          disc.org_id,
          `Reconciliation Escalation ${disc.discrepancy_code}: ${disc.anomaly_code}`.slice(0, 140),
          JSON.stringify({ discrepancy_id: disc.id, reason: input.reason, created_by_staff_id: actor.id }),
        ],
      );
      await db.query(
        `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body)
         VALUES ($1, $2, 'staff', $3, 'internal_note', $4)`,
        [uuid(), tkId, actor.id, `Reconciliation ${disc.discrepancy_code} (${disc.anomaly_code}): ${input.reason}`],
      );
      afterSnapshot = { ticket_id: tkId };
    } else {
      afterSnapshot = { escalated_without_org: true, reason: input.reason };
    }
  } else if (input.action_kind === "record_manual_exception") {
    nextDiscStatus = "superseded_exception";
    await db.query(
      `UPDATE reconciliation_discrepancies
       SET status = 'superseded_exception',
           resolved_by = $2,
           resolved_at = now(),
           resolution_note = $3,
           updated_at = now()
       WHERE id = $1`,
      [disc.id, actor.id, input.reason],
    );
    afterSnapshot = { status: "superseded_exception", approved_by: candidateApprover };
  }

  let reverifyRunId: string | null = null;
  let finalDiscStatus: DiscrepancyStatus = nextDiscStatus;
  let outcome: "compensated_and_verified" | "compensated_still_open" | "no_op_already_clean" | "exception_recorded" =
    input.action_kind === "record_manual_exception" ? "exception_recorded" : "compensated_still_open";

  if (input.action_kind !== "record_manual_exception") {
    await db.query(
      `UPDATE reconciliation_discrepancies SET status = 'pending_reverification', updated_at = now() WHERE id = $1`,
      [disc.id],
    );
    const reverify = await executeReadOnlyRun(db, actor, {
      dimensions: [disc.dimension],
      scopeOrgId: disc.org_id,
      scopeWarehouseId: disc.warehouse_id,
      allowedWarehouses: disc.warehouse_id ? [disc.warehouse_id] : allowedWarehouses,
      runMode: "post_compensation_reverify",
    });
    reverifyRunId = String((reverify.run as { id: string }).id);
    const refreshed = await one<{ status: DiscrepancyStatus }>(
      db,
      `SELECT status FROM reconciliation_discrepancies WHERE id = $1`,
      [disc.id],
    );
    finalDiscStatus = refreshed.status;
    outcome =
      finalDiscStatus === "verified_resolved"
        ? input.action_kind === "reverify_only"
          ? "no_op_already_clean"
          : "compensated_and_verified"
        : "compensated_still_open";
  }

  const effectiveApprover = candidateApprover;

  const actionRow = await one(
    db,
    `INSERT INTO reconciliation_compensation_actions (
       id, discrepancy_id, action_kind, executed_by, approved_by, reason,
       before_snapshot, after_snapshot, reverify_run_id, outcome
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
     RETURNING *`,
    [
      uuid(),
      disc.id,
      input.action_kind,
      actor.id,
      effectiveApprover,
      input.reason,
      JSON.stringify(beforeSnapshot),
      JSON.stringify(afterSnapshot),
      reverifyRunId,
      outcome,
    ],
  );

  await audit(db, actor, "compensate_reconciliation_discrepancy", "reconciliation_discrepancies", disc.id, {
    action_kind: input.action_kind,
    outcome,
    final_status: finalDiscStatus,
    reverify_run_id: reverifyRunId,
  });

  const finalDisc = await one(db, `SELECT * FROM reconciliation_discrepancies WHERE id = $1`, [disc.id]);
  return { discrepancy: finalDisc, compensation: actionRow, outcome, reverify_run_id: reverifyRunId };
}

export async function getEntityCrossLinkGraph(db: DB, actor: Actor, rawInput: unknown) {
  assertStaffAllowedReconciliation(actor);
  const input = z
    .object({
      entity_type: z.enum(["customer", "order", "item", "report", "statement", "dispatch_batch", "device", "discrepancy"]),
      entity_id: z.string().trim().min(1).max(64),
    })
    .parse(rawInput);

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.entity_id);
  const hasFinanceView = actor.roles.includes("super_admin") || actor.roles.includes("finance");
  const allowedWarehouses = await resolveWarehouseRestriction(db, actor);

  const links: Array<{ type: string; id: string; ref?: string | null; status?: string | null; path?: string | null }> = [];
  let summary: Record<string, unknown> = {};

  const isWhAllowed = (whId: string | null) => allowedWarehouses === null || Boolean(whId && allowedWarehouses.includes(whId));

  if (input.entity_type === "order") {
    const ord = (
      await db.query<{ id: string; public_no: string; org_id: string; state: string; price_cents: number }>(
        `SELECT id, public_no, org_id, state, price_cents FROM orders WHERE ${isUuid ? "id = $1::uuid" : "upper(public_no) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(ord, "NOT_FOUND", "Order not found.", 404);
    const items = (
      await db.query<{ id: string; code: string; custody_state: string; warehouse_id: string | null }>(
        `SELECT DISTINCT wi.id, wi.code, wi.custody_state, ${ITEM_WAREHOUSE_EXPR} AS warehouse_id
         FROM order_line_item_links l
         JOIN order_lines ol ON ol.id = l.order_line_id
         JOIN warehouse_items wi ON wi.id = l.item_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         WHERE ol.order_id = $1 AND l.unlinked_at IS NULL`,
        [ord.id],
      )
    ).rows;
    if (allowedWarehouses !== null) {
      guard(
        items.some((i) => isWhAllowed(i.warehouse_id)),
        "WAREHOUSE_SCOPE_DENIED",
        "You do not have access to this warehouse order.",
        403,
      );
    }
    summary = {
      id: ord.id,
      public_no: ord.public_no,
      org_id: ord.org_id,
      state: ord.state,
      ...(hasFinanceView ? { price_cents: ord.price_cents } : {}),
    };
    const cust = (
      await db.query<{ org_id: string; receiving_code: string | null }>(
        `SELECT o.id AS org_id, crp.receiving_code
         FROM organizations o
         LEFT JOIN customer_receiving_profiles crp ON crp.org_id = o.id
         WHERE o.id = $1 LIMIT 1`,
        [ord.org_id],
      )
    ).rows[0];
    if (cust) {
      links.push({ type: "customer", id: cust.org_id, ref: cust.receiving_code ?? cust.org_id.slice(0, 8) });
    }
    for (const it of items) {
      if (isWhAllowed(it.warehouse_id)) {
        links.push({ type: "item", id: it.id, ref: it.code, status: it.custody_state, path: `/wh/samples/${it.code}` });
      }
    }
    const reports = (
      await db.query<{ id: string; report_code: string; report_kind: string }>(`SELECT id, report_code, report_kind FROM report_business_reports WHERE order_id = $1`, [ord.id])
    ).rows;
    for (const rp of reports) {
      links.push({ type: "report", id: rp.id, ref: rp.report_code, status: rp.report_kind });
    }
    if (items.length > 0) {
      const batchJobs = (
        await db.query<{ batch_id: string; job_id: string; job_code: string; job_state: string; warehouse_id: string }>(
          `SELECT DISTINCT dbi.batch_id, opj.id AS job_id, opj.job_code, opj.status AS job_state, opj.warehouse_id
           FROM dispatch_batch_items dbi
           JOIN outbound_pick_pack_jobs opj ON opj.dispatch_batch_id = dbi.batch_id
           WHERE dbi.item_id = ANY($1::uuid[])`,
          [items.map((i) => i.id)],
        )
      ).rows;
      for (const bj of batchJobs) {
        if (isWhAllowed(bj.warehouse_id)) {
          links.push({ type: "dispatch_batch", id: bj.batch_id, ref: bj.job_code, status: bj.job_state, path: `/wh/dispatch/${bj.batch_id}` });
        }
      }
    }
    if (hasFinanceView) {
      const obs = (
        await db.query<{ id: string; obligation_no: string; state: string }>(
          `SELECT id, obligation_no, state FROM receivable_obligations WHERE order_id = $1`,
          [ord.id],
        )
      ).rows;
      for (const ob of obs) {
        links.push({ type: "receivable_obligation", id: ob.id, ref: ob.obligation_no, status: ob.state });
      }
    }
    const relatedIds = [ord.id, ...items.map((i) => i.id), ...reports.map((r) => r.id)];
    const discArgs: unknown[] = [ord.org_id, relatedIds];
    const discWhSql = allowedWarehouses !== null ? (discArgs.push(allowedWarehouses), `AND warehouse_id = ANY($3::uuid[])`) : "";
    const discs = (
      await db.query<{ id: string; discrepancy_code: string; dimension: string; status: string }>(
        `SELECT id, discrepancy_code, dimension, status
         FROM reconciliation_discrepancies
         WHERE org_id = $1 AND primary_entity_id = ANY($2::uuid[])
           ${discWhSql}`,
        discArgs,
      )
    ).rows;
    for (const d of discs) {
      if (hasFinanceView || WAREHOUSE_SAFE_DIMENSIONS.includes(d.dimension as ReconciliationDimension)) {
        links.push({ type: "discrepancy", id: d.id, ref: d.discrepancy_code, status: d.status });
      }
    }
  } else if (input.entity_type === "item") {
    const it = (
      await db.query<{ id: string; code: string; org_id: string | null; package_id: string; custody_state: string; warehouse_id: string | null }>(
        `SELECT wi.id, wi.code, wi.org_id, wi.package_id, wi.custody_state, ${ITEM_WAREHOUSE_EXPR} AS warehouse_id
         FROM warehouse_items wi
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         WHERE ${isUuid ? "wi.id = $1::uuid" : "upper(wi.code) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(it, "NOT_FOUND", "Warehouse item not found.", 404);
    assertWarehouseAllowed(allowedWarehouses, it.warehouse_id);
    summary = { id: it.id, code: it.code, org_id: it.org_id, custody_state: it.custody_state, warehouse_id: it.warehouse_id };
    links.push({ type: "package", id: it.package_id });
    if (it.org_id) {
      links.push({ type: "customer", id: it.org_id });
    }
    const orders = (
      await db.query<{ id: string; public_no: string; state: string }>(
        `SELECT DISTINCT o.id, o.public_no, o.state
         FROM order_line_item_links l
         JOIN order_lines ol ON ol.id = l.order_line_id
         JOIN orders o ON o.id = ol.order_id
         WHERE l.item_id = $1 AND l.unlinked_at IS NULL`,
        [it.id],
      )
    ).rows;
    for (const o of orders) {
      links.push({ type: "order", id: o.id, ref: o.public_no, status: o.state, path: `/admin/orders/${o.public_no}` });
    }
    const clocks = (
      await db.query<{ id: string; clock_kind: string; status: string }>(
        `SELECT id, clock_kind, status FROM storage_custody_clocks WHERE warehouse_item_id = $1`,
        [it.id],
      )
    ).rows;
    for (const clk of clocks) {
      links.push({ type: "storage_custody_clock", id: clk.id, ref: clk.clock_kind, status: clk.status });
    }
    const batches = (
      await db.query<{ batch_id: string; state: string; job_code: string | null }>(
        `SELECT dbi.batch_id, db.state, opj.job_code
         FROM dispatch_batch_items dbi
         JOIN dispatch_batches db ON db.id = dbi.batch_id
         LEFT JOIN outbound_pick_pack_jobs opj ON opj.dispatch_batch_id = db.id
         WHERE dbi.item_id = $1`,
        [it.id],
      )
    ).rows;
    for (const b of batches) {
      links.push({ type: "dispatch_batch", id: b.batch_id, ref: b.job_code, status: b.state, path: `/wh/dispatch/${b.batch_id}` });
    }
    const gsb = (
      await db.query<{ id: string; benchmark_code: string; state: string }>(
        `SELECT id, benchmark_code, state FROM golden_sample_benchmarks WHERE item_id = $1`,
        [it.id],
      )
    ).rows;
    for (const g of gsb) {
      links.push({ type: "golden_sample_benchmark", id: g.id, ref: g.benchmark_code, status: g.state });
    }
    const itemDiscs = (
      await db.query<{ id: string; discrepancy_code: string; status: string }>(
        `SELECT id, discrepancy_code, status FROM reconciliation_discrepancies WHERE primary_entity_id = $1`,
        [it.id],
      )
    ).rows;
    for (const d of itemDiscs) {
      links.push({ type: "discrepancy", id: d.id, ref: d.discrepancy_code, status: d.status });
    }
  } else if (input.entity_type === "statement") {
    guard(hasFinanceView, "FORBIDDEN", "Only finance or super_admin may inspect financial statement graphs.", 403);
    const st = (
      await db.query<{ id: string; statement_no: string; org_id: string; currency: string; total_cents: number; state: string }>(
        `SELECT id, statement_no, org_id, currency, total_cents, state
         FROM billing_statements
         WHERE ${isUuid ? "id = $1::uuid" : "upper(statement_no) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(st, "NOT_FOUND", "Billing statement not found.", 404);
    summary = st;
    links.push({ type: "customer", id: st.org_id });
    const items = (
      await db.query<{ obligation_id: string; obligation_no: string; amount_cents: number; order_id: string | null }>(
        `SELECT bsi.obligation_id, ro.obligation_no, bsi.amount_cents, ro.order_id
         FROM billing_statement_items bsi JOIN receivable_obligations ro ON ro.id = bsi.obligation_id WHERE bsi.statement_id = $1`,
        [st.id],
      )
    ).rows;
    for (const it of items) {
      links.push({ type: "receivable_obligation", id: it.obligation_id, ref: it.obligation_no });
      if (it.order_id) links.push({ type: "order", id: it.order_id });
    }
    const intents = (
      await db.query<{ id: string; state: string; amount_cents: number; currency: string }>(
        `SELECT id, state, amount_cents, currency FROM billing_payment_intents WHERE statement_id = $1`,
        [st.id],
      )
    ).rows;
    for (const pi of intents) {
      links.push({ type: "payment_intent", id: pi.id, ref: `${pi.currency} ${pi.amount_cents}`, status: pi.state });
    }
    const payLinks = (
      await db.query<{ id: string; link_code: string; state: string }>(
        `SELECT id, link_code, state FROM billing_payment_links WHERE statement_id = $1`,
        [st.id],
      )
    ).rows;
    for (const pl of payLinks) {
      links.push({ type: "billing_payment_link", id: pl.id, ref: pl.link_code, status: pl.state });
    }
    const refunds = (
      await db.query<{ id: string; state: string; amount_cents: number; currency: string }>(
        `SELECT id, state, amount_cents, currency FROM billing_refunds WHERE statement_id = $1`,
        [st.id],
      )
    ).rows;
    for (const rf of refunds) {
      links.push({ type: "billing_refund", id: rf.id, ref: `${rf.currency} ${rf.amount_cents}`, status: rf.state });
    }
    const disputes = (
      await db.query<{ id: string; provider_dispute_id: string; state: string }>(
        `SELECT id, provider_dispute_id, state FROM billing_disputes WHERE statement_id = $1`,
        [st.id],
      )
    ).rows;
    for (const dp of disputes) {
      links.push({ type: "billing_dispute", id: dp.id, ref: dp.provider_dispute_id, status: dp.state });
    }
  } else if (input.entity_type === "discrepancy") {
    const d = (
      await db.query<{ id: string; discrepancy_code: string; dimension: string; anomaly_code: string; status: string; warehouse_id: string | null; primary_entity_type: string; primary_entity_id: string; related_links: Array<{ type: string; id: string; ref?: string | null; path?: string | null }> }>(
        `SELECT * FROM reconciliation_discrepancies
         WHERE ${isUuid ? "id = $1::uuid" : "upper(discrepancy_code) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(d, "NOT_FOUND", "Discrepancy not found.", 404);
    assertWarehouseAllowed(allowedWarehouses, d.warehouse_id);
    if (!hasFinanceView && !WAREHOUSE_SAFE_DIMENSIONS.includes(d.dimension as ReconciliationDimension)) {
      guard(false, "FORBIDDEN", "Only finance or super_admin may inspect this discrepancy dimension.", 403);
    }
    summary = { id: d.id, discrepancy_code: d.discrepancy_code, dimension: d.dimension, anomaly_code: d.anomaly_code, status: d.status };
    links.push({ type: d.primary_entity_type, id: d.primary_entity_id });
    for (const l of Array.isArray(d.related_links) ? d.related_links : []) {
      if (!hasFinanceView && ["statement", "receivable_obligation", "billing_payment_intent", "payment"].includes(l.type)) {
        continue;
      }
      links.push(l);
    }
  } else if (input.entity_type === "device") {
    const dev = (
      await db.query<{ id: string; device_code: string; warehouse_id: string; approval_status: string; online_status: string }>(
        `SELECT id, device_code, warehouse_id, approval_status, online_status
         FROM warehouse_devices
         WHERE ${isUuid ? "id = $1::uuid" : "upper(device_code) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(dev, "NOT_FOUND", "Warehouse device not found.", 404);
    assertWarehouseAllowed(allowedWarehouses, dev.warehouse_id);
    summary = dev;
    const pairings = (
      await db.query<{ id: string; camera_role: string; status: string }>(
        `SELECT id, camera_role, status FROM capture_device_pairings WHERE device_id = $1 ORDER BY created_at DESC LIMIT 10`,
        [dev.id],
      )
    ).rows;
    for (const pr of pairings) {
      links.push({ type: "capture_device_pairing", id: pr.id, ref: pr.camera_role, status: pr.status });
    }
    const leases = (
      await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM device_control_leases WHERE device_id = $1 ORDER BY granted_at DESC LIMIT 10`,
        [dev.id],
      )
    ).rows;
    for (const ls of leases) {
      links.push({ type: "device_control_lease", id: ls.id, status: ls.status });
    }
    const evidences = (
      await db.query<{ id: string; capture_key: string; processing_state: string }>(
        `SELECT id, capture_key, processing_state FROM media_evidence_records WHERE device_id = $1 ORDER BY server_received_at DESC LIMIT 20`,
        [dev.id],
      )
    ).rows;
    for (const ev of evidences) {
      links.push({ type: "media_evidence", id: ev.id, ref: ev.capture_key, status: ev.processing_state, path: `/admin/media/${ev.id}` });
    }
  } else if (input.entity_type === "customer") {
    const org = (
      await db.query<{ id: string; name: string; receiving_code: string | null }>(
        `SELECT o.id, o.name, crp.receiving_code FROM organizations o
         LEFT JOIN customer_receiving_profiles crp ON crp.org_id = o.id
         WHERE ${isUuid ? "o.id = $1::uuid" : "upper(crp.receiving_code) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(org, "NOT_FOUND", "Customer organization not found.", 404);
    if (allowedWarehouses !== null) {
      const hasOrderInScope = (
        await db.query<{ n: number }>(
          `SELECT 1 AS n
           FROM warehouse_items wi
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           LEFT JOIN packages pk ON pk.id = wi.package_id
           LEFT JOIN storage_locations psl ON psl.id = pk.location_id
           WHERE wi.org_id = $1 AND ${ITEM_WAREHOUSE_EXPR} = ANY($2::uuid[])
           LIMIT 1`,
          [org.id, allowedWarehouses],
        )
      ).rows[0];
      guard(hasOrderInScope, "WAREHOUSE_SCOPE_DENIED", "Customer has no warehouse items within your warehouse scope.", 403);
    }
    summary = org;
    const orders = (
      await db.query<{ id: string; public_no: string; state: string }>(
        allowedWarehouses !== null
          ? `SELECT DISTINCT o.id, o.public_no, o.state
             FROM orders o
             JOIN order_lines ol ON ol.order_id = o.id
             JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
             JOIN warehouse_items wi ON wi.id = l.item_id
             LEFT JOIN storage_locations sl ON sl.id = wi.location_id
             LEFT JOIN packages pk ON pk.id = wi.package_id
             LEFT JOIN storage_locations psl ON psl.id = pk.location_id
             WHERE o.org_id = $1 AND ${ITEM_WAREHOUSE_EXPR} = ANY($2::uuid[])
             LIMIT 20`
          : `SELECT id, public_no, state FROM orders WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
        allowedWarehouses !== null ? [org.id, allowedWarehouses] : [org.id],
      )
    ).rows;
    for (const o of orders) {
      links.push({ type: "order", id: o.id, ref: o.public_no, status: o.state, path: `/admin/orders/${o.public_no}` });
    }
    const custDiscArgs: unknown[] = [org.id];
    const custDiscWh = allowedWarehouses !== null ? (custDiscArgs.push(allowedWarehouses), `AND warehouse_id = ANY($2::uuid[])`) : "";
    const custDiscs = (
      await db.query<{ id: string; discrepancy_code: string; dimension: string; status: string }>(
        `SELECT id, discrepancy_code, dimension, status FROM reconciliation_discrepancies WHERE org_id = $1 ${custDiscWh} ORDER BY last_detected_at DESC LIMIT 15`,
        custDiscArgs,
      )
    ).rows;
    for (const d of custDiscs) {
      if (hasFinanceView || WAREHOUSE_SAFE_DIMENSIONS.includes(d.dimension as ReconciliationDimension)) {
        links.push({ type: "discrepancy", id: d.id, ref: d.discrepancy_code, status: d.status });
      }
    }
  } else if (input.entity_type === "report") {
    const r = (
      await db.query<{ id: string; report_code: string; order_id: string; org_id: string }>(
        `SELECT id, report_code, order_id, org_id
         FROM report_business_reports
         WHERE ${isUuid ? "id = $1::uuid" : "upper(report_code) = upper($1)"} LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(r, "NOT_FOUND", "Report not found.", 404);
    if (allowedWarehouses !== null) {
      const inScope = (
        await db.query<{ n: number }>(
          `SELECT 1 AS n
           FROM order_lines ol
           JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
           JOIN warehouse_items wi ON wi.id = l.item_id
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           LEFT JOIN packages pk ON pk.id = wi.package_id
           LEFT JOIN storage_locations psl ON psl.id = pk.location_id
           WHERE ol.order_id = $1 AND ${ITEM_WAREHOUSE_EXPR} = ANY($2::uuid[])
           LIMIT 1`,
          [r.order_id, allowedWarehouses],
        )
      ).rows[0];
      guard(inScope, "WAREHOUSE_SCOPE_DENIED", "You do not have access to this warehouse report.", 403);
    }
    summary = r;
    links.push({ type: "order", id: r.order_id });
    links.push({ type: "customer", id: r.org_id });
    const rels = (
      await db.query<{ id: string; release_code: string; release_kind: string }>(
        `SELECT id, release_code, release_kind FROM report_publish_releases WHERE business_report_id = $1 ORDER BY published_at DESC LIMIT 5`,
        [r.id],
      )
    ).rows;
    for (const rl of rels) {
      links.push({ type: "report_publish_release", id: rl.id, ref: rl.release_code, status: rl.release_kind });
    }
  } else if (input.entity_type === "dispatch_batch") {
    const b = (
      await db.query<{ id: string; org_id: string; state: string; warehouse_id: string | null; job_id: string | null; job_code: string | null }>(
        isUuid
          ? `SELECT db.id, db.org_id, db.state, opj.warehouse_id, opj.id AS job_id, opj.job_code
             FROM dispatch_batches db
             LEFT JOIN outbound_pick_pack_jobs opj ON opj.dispatch_batch_id = db.id
             WHERE db.id = $1::uuid LIMIT 1`
          : `SELECT db.id, db.org_id, db.state, opj.warehouse_id, opj.id AS job_id, opj.job_code
             FROM dispatch_batches db
             JOIN outbound_pick_pack_jobs opj ON opj.dispatch_batch_id = db.id
             WHERE upper(opj.job_code) = upper($1) LIMIT 1`,
        [input.entity_id],
      )
    ).rows[0];
    guard(b, "NOT_FOUND", "Dispatch batch not found.", 404);
    const items = (
      await db.query<{ item_id: string; code: string; custody_state: string; warehouse_id: string | null }>(
        `SELECT dbi.item_id, wi.code, wi.custody_state, ${ITEM_WAREHOUSE_EXPR} AS warehouse_id
         FROM dispatch_batch_items dbi
         JOIN warehouse_items wi ON wi.id = dbi.item_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         LEFT JOIN packages pk ON pk.id = wi.package_id
         LEFT JOIN storage_locations psl ON psl.id = pk.location_id
         WHERE dbi.batch_id = $1`,
        [b.id],
      )
    ).rows;
    const effectiveBatchWh = b.warehouse_id ?? items.find((i) => i.warehouse_id)?.warehouse_id ?? null;
    assertWarehouseAllowed(allowedWarehouses, effectiveBatchWh);
    summary = { id: b.id, org_id: b.org_id, state: b.state, warehouse_id: effectiveBatchWh, job_code: b.job_code };
    links.push({ type: "customer", id: b.org_id });
    if (b.job_id) {
      links.push({ type: "outbound_pick_pack_job", id: b.job_id, ref: b.job_code, path: `/wh/dispatch/${b.id}` });
    }
    for (const it of items) {
      links.push({ type: "item", id: it.item_id, ref: it.code, status: it.custody_state, path: `/wh/samples/${it.code}` });
    }
    const shps = (
      await db.query<{ id: string; state: string }>(`SELECT id, state FROM shipments WHERE batch_id = $1`, [b.id])
    ).rows;
    for (const s of shps) {
      links.push({ type: "shipment", id: s.id, status: s.state });
    }
    if (items.length > 0) {
      const ordRows = (
        await db.query<{ id: string; public_no: string; state: string }>(
          `SELECT DISTINCT o.id, o.public_no, o.state
           FROM order_line_item_links l
           JOIN order_lines ol ON ol.id = l.order_line_id
           JOIN orders o ON o.id = ol.order_id
           WHERE l.item_id = ANY($1::uuid[]) AND l.unlinked_at IS NULL`,
          [items.map((i) => i.item_id)],
        )
      ).rows;
      for (const o of ordRows) {
        links.push({ type: "order", id: o.id, ref: o.public_no, status: o.state, path: `/admin/orders/${o.public_no}` });
      }
    }
  }

  return { entity_type: input.entity_type, entity_id: input.entity_id, summary, links };
}

export async function getMerchantCurrencyConservationSummary(
  db: DB,
  actor: Actor,
  opts?: { includeTest?: boolean },
) {
  role(actor, ...FINANCE_OR_AUDIT_ROLES);
  const includeTest = opts?.includeTest ?? false;
  const legacyOrderFilter = includeTest ? "TRUE" : "COALESCE(o.is_test, false) = false";
  const statementTestFilter = (stmtIdExpr: string) =>
    includeTest
      ? "TRUE"
      : `NOT EXISTS (
           SELECT 1
           FROM billing_statement_items bsi
           JOIN receivable_obligations ro_t ON ro_t.id = bsi.obligation_id
           JOIN orders o_t ON o_t.id = ro_t.order_id
           WHERE bsi.statement_id = ${stmtIdExpr} AND COALESCE(o_t.is_test, false) = true
         )`;

  const rows = (
    await db.query<{
      legal_entity_id: string;
      entity_code: string;
      legal_name: string;
      merchant_instance_id: string;
      instance_code: string;
      provider: string;
      environment: string;
      currency: string;
      legacy_gross_cents: number;
      secondary_gross_cents: number;
      secondary_allocated_cents: number;
      refunded_cents: number;
      gateway_fee_cents: number | null;
      settled_net_cents: number | null;
      pending_settlements: number;
      open_receivable_cents: number;
      open_disputes: number;
    }>(
      `WITH pay_settle AS (
         SELECT id AS payment_id, secondary, SUM(booked_fee_cents) AS fee_cents, SUM(booked_net_cents) AS net_cents,
                COUNT(*) FILTER (WHERE settled_at IS NULL) AS pending
         FROM payment_cash_movements GROUP BY id, secondary
       ),
       pay_ref AS (
         SELECT payment_id,
                COALESCE(SUM(amount_cents) FILTER (WHERE state = 'succeeded'), 0)::bigint AS refund_cents
         FROM refunds
         GROUP BY payment_id
       ),
       legacy_pay AS (
         SELECT p.merchant_instance_id, p.currency,
                COALESCE(SUM(p.amount_cents) FILTER (WHERE p.state IN ('succeeded', 'partially_refunded', 'refunded')), 0)::int AS gross_cents,
                SUM(ps.fee_cents)::int AS fee_cents, SUM(ps.net_cents)::int AS net_cents,
                SUM(ps.pending)::int AS pending,
                COALESCE(SUM(pr.refund_cents), 0)::int AS refund_cents
         FROM payments p
         JOIN charge_items ci ON ci.id = p.charge_item_id
         LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id
         LEFT JOIN orders o ON o.id = iq.order_id
         LEFT JOIN pay_settle ps ON ps.payment_id = p.id AND NOT ps.secondary
         LEFT JOIN pay_ref pr ON pr.payment_id = p.id
         WHERE p.merchant_instance_id IS NOT NULL AND (${legacyOrderFilter})
         GROUP BY p.merchant_instance_id, p.currency
       ),
       sec_pay AS (
         SELECT bpi.merchant_instance_id, bpi.currency,
                SUM(ps.fee_cents)::int AS fee_cents, SUM(ps.net_cents)::int AS net_cents,
                SUM(ps.pending)::int AS pending,
                COALESCE(SUM(bpi.amount_cents) FILTER (WHERE bpi.state IN ('succeeded', 'partially_refunded', 'refunded')), 0)::int AS gross_cents
         FROM billing_payment_intents bpi
         LEFT JOIN pay_settle ps ON ps.payment_id=bpi.id AND ps.secondary
         WHERE ${statementTestFilter("bpi.statement_id")}
         GROUP BY bpi.merchant_instance_id, bpi.currency
       ),
       sec_alloc AS (
         SELECT bpa.merchant_instance_id, bpa.currency,
                COALESCE(SUM(bpa.allocated_cents), 0)::int AS alloc_cents
         FROM billing_payment_allocations bpa
         JOIN billing_payment_intents bpi ON bpi.id = bpa.payment_intent_id
         JOIN receivable_obligations ro ON ro.id = bpa.obligation_id
         LEFT JOIN orders o ON o.id = ro.order_id
         WHERE bpi.state IN ('succeeded', 'partially_refunded', 'refunded')
           AND (${legacyOrderFilter})
         GROUP BY bpa.merchant_instance_id, bpa.currency
       ),
       sec_ref AS (
         SELECT br.merchant_instance_id, br.currency,
                COALESCE(SUM(br.amount_cents) FILTER (WHERE br.state = 'succeeded'), 0)::int AS refund_cents
         FROM billing_refunds br
         WHERE ${statementTestFilter("br.statement_id")}
         GROUP BY br.merchant_instance_id, br.currency
       ),
       sec_open_ob AS (
         SELECT ro.merchant_instance_id, ro.currency,
                COALESCE(SUM(GREATEST(0, ro.amount_cents - ro.paid_cents - ro.waived_cents))
                  FILTER (WHERE ro.voided_at IS NULL AND ro.rework_zero_fee = false AND ro.free_authorization IS NULL
                          AND ro.state IN ('open', 'partially_paid', 'disputed')), 0)::int AS open_cents
         FROM receivable_obligations ro
         LEFT JOIN orders o ON o.id = ro.order_id
         WHERE ro.merchant_instance_id IS NOT NULL AND (${legacyOrderFilter})
         GROUP BY ro.merchant_instance_id, ro.currency
       ),
       sec_disp AS (
         SELECT bd.merchant_instance_id, bd.currency,
                COUNT(*) FILTER (WHERE bd.state NOT IN ('won', 'lost', 'warning_closed', 'prevented', 'resolved_by_staff'))::int AS open_disputes
         FROM billing_disputes bd
         WHERE ${statementTestFilter("bd.statement_id")}
         GROUP BY bd.merchant_instance_id, bd.currency
       )
       SELECT le.id AS legal_entity_id, le.entity_code, le.legal_name,
              m.id AS merchant_instance_id, m.instance_code, m.provider, m.environment,
              cur.c AS currency,
              COALESCE(lp.gross_cents, 0) AS legacy_gross_cents,
              COALESCE(sp.gross_cents, 0) AS secondary_gross_cents,
              COALESCE(sa.alloc_cents, 0) AS secondary_allocated_cents,
              (COALESCE(lp.refund_cents, 0) + COALESCE(sr.refund_cents, 0))::int AS refunded_cents,
              CASE WHEN lp.fee_cents IS NOT NULL OR sp.fee_cents IS NOT NULL
                THEN COALESCE(lp.fee_cents,0)+COALESCE(sp.fee_cents,0) END AS gateway_fee_cents,
              CASE WHEN lp.net_cents IS NOT NULL OR sp.net_cents IS NOT NULL
                THEN COALESCE(lp.net_cents,0)+COALESCE(sp.net_cents,0) END AS settled_net_cents,
              COALESCE(lp.pending,0)+COALESCE(sp.pending,0) AS pending_settlements,
              COALESCE(oo.open_cents, 0) AS open_receivable_cents,
              COALESCE(sd.open_disputes, 0) AS open_disputes
       FROM merchant_instances m
       JOIN legal_entities le ON le.id = m.legal_entity_id
       CROSS JOIN (VALUES ('USD'), ('CNY')) AS cur(c)
       LEFT JOIN legacy_pay lp ON lp.merchant_instance_id = m.id AND lp.currency = cur.c
       LEFT JOIN sec_pay sp ON sp.merchant_instance_id = m.id AND sp.currency = cur.c
       LEFT JOIN sec_alloc sa ON sa.merchant_instance_id = m.id AND sa.currency = cur.c
       LEFT JOIN sec_ref sr ON sr.merchant_instance_id = m.id AND sr.currency = cur.c
       LEFT JOIN sec_open_ob oo ON oo.merchant_instance_id = m.id AND oo.currency = cur.c
       LEFT JOIN sec_disp sd ON sd.merchant_instance_id = m.id AND sd.currency = cur.c
       ORDER BY le.entity_code, m.instance_code, cur.c`,
    )
  ).rows;

  const byBucket = rows.map((r) => ({
    ...r,
    total_gross_cents: r.legacy_gross_cents + r.secondary_gross_cents,
    unallocated_secondary_cents: r.secondary_gross_cents - r.secondary_allocated_cents,
    allocation_parity_ok: r.secondary_gross_cents >= r.secondary_allocated_cents,
  }));

  const totalsByCurrency: Record<string, { gross_cents: number; refunded_cents: number; open_receivable_cents: number; open_disputes: number }> = {
    USD: { gross_cents: 0, refunded_cents: 0, open_receivable_cents: 0, open_disputes: 0 },
    CNY: { gross_cents: 0, refunded_cents: 0, open_receivable_cents: 0, open_disputes: 0 },
  };
  for (const b of byBucket) {
    const t = totalsByCurrency[b.currency];
    if (t) {
      t.gross_cents += b.total_gross_cents;
      t.refunded_cents += b.refunded_cents;
      t.open_receivable_cents += b.open_receivable_cents;
      t.open_disputes += b.open_disputes;
    }
  }

  return { include_test: includeTest, buckets: byBucket, totals_by_currency: totalsByCurrency };
}
