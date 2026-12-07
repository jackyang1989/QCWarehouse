import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { staffAccess } from "./staff-access";

export const EXCEPTION_SOURCE_DOMAINS = [
  "receiving_exception",
  "incident_case",
  "inspection_exception",
  "media_anomaly",
  "reconciliation_discrepancy",
  "monitoring_alert",
  "billing_dispute",
  "payment_dispute",
  "outbox_dead_letter",
  "storage_overdue",
] as const;

export type ExceptionSourceDomain = (typeof EXCEPTION_SOURCE_DOMAINS)[number];

const RESPONSIBILITY_PARTIES = [
  "unassigned",
  "warehouse_ops",
  "qa_team",
  "customer_support",
  "finance",
  "platform_engineering",
  "customer_action",
  "external_carrier",
] as const;

const DOMAIN_PREFIX: Record<ExceptionSourceDomain, string> = {
  receiving_exception: "recv_exc",
  incident_case: "incident",
  inspection_exception: "insp_exc",
  media_anomaly: "media_anom",
  reconciliation_discrepancy: "recon_disc",
  monitoring_alert: "mon_alert",
  billing_dispute: "billing_disp",
  payment_dispute: "payment_disp",
  outbox_dead_letter: "outbox_dlq",
  storage_overdue: "storage_overdue",
};

const PREFIX_TO_DOMAIN = new Map<string, ExceptionSourceDomain>(
  Object.entries(DOMAIN_PREFIX).map(([d, p]) => [p, d as ExceptionSourceDomain]),
);

const FINANCE_DOMAINS = new Set<ExceptionSourceDomain>([
  "billing_dispute",
  "payment_dispute",
  "reconciliation_discrepancy",
  "storage_overdue",
]);

const SUPPORT_DOMAINS = new Set<ExceptionSourceDomain>([
  "receiving_exception",
  "incident_case",
  "inspection_exception",
  "storage_overdue",
  "billing_dispute",
  "payment_dispute",
]);

const WAREHOUSE_ADMIN_DOMAINS = new Set<ExceptionSourceDomain>([
  "receiving_exception",
  "incident_case",
  "inspection_exception",
  "media_anomaly",
  "reconciliation_discrepancy",
  "storage_overdue",
]);

const CLOSED_DISPUTE_STATES = ["won", "lost", "closed", "warning_closed", "prevented", "resolved_by_staff"] as const;
const ACTIVE_RECON_STATES = ["open", "acknowledged", "compensating", "pending_reverification"] as const;
const PAID_PAYMENT_STATES = ["succeeded", "partially_refunded", "refunded"] as const;

const listExceptionsQuerySchema = z.object({
  domain: z.enum(EXCEPTION_SOURCE_DOMAINS).optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  warehouse_id: z.string().uuid().optional(),
  triage_status: z.enum(["open", "claimed", "in_progress", "escalated", "verified_closed_by_source"]).optional(),
  assigned_to: z.string().uuid().optional(),
  include_closed: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(200).default(100),
}).strict();

const triageExceptionSchema = z.object({
  action: z.enum(["claim", "reassign", "escalate", "note", "verify_source_closed", "reopen"]),
  assigned_to: z.string().uuid().optional(),
  responsibility_party: z.enum(RESPONSIBILITY_PARTIES).optional(),
  escalation_level: z.number().int().min(0).max(3).optional(),
  sla_due_at: z.string().datetime().optional(),
  note: z.string().trim().max(1000).optional(),
}).strict();

const analyticsQuerySchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  org_id: z.string().uuid().optional(),
  include_test: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(500).default(100),
}).strict().refine((v) => !v.from || !v.to || v.from <= v.to, "End date cannot be earlier than start date.");

const preflightRux10Schema = z.object({
  run_code: z.string().trim().regex(/^[A-Z0-9_-]{4,64}$/),
  cost_model_id: z.string().uuid().optional(),
  pricing_version_ref: z.string().trim().max(120).optional(),
  standard_unit_price_cents: z.number().int().min(1).max(1_000_000),
  compare_3_bundle_price_cents: z.number().int().min(1).max(1_000_000),
  addon_modules: z.array(z.object({
    code: z.string().trim().min(2).max(64),
    price_cents: z.number().int().min(0).max(500_000),
    extra_minutes: z.number().min(0).max(600).default(5),
  }).strict()).max(30).default([]),
  partial_batch_declared_qty: z.number().int().min(10).max(500).default(50),
  partial_batch_inspected_qty: z.number().int().min(1).max(500).default(30),
  base_minutes_per_unit: z.number().min(1).max(240).default(12),
}).strict().refine(
  (v) => v.partial_batch_inspected_qty <= v.partial_batch_declared_qty,
  "partial_batch_inspected_qty cannot exceed partial_batch_declared_qty.",
);

export type UnifiedExceptionItem = {
  dedup_key: string;
  source_domain: ExceptionSourceDomain;
  source_entity_id: string;
  source_status: string;
  source_is_active: boolean;
  severity: "low" | "medium" | "high" | "critical";
  title: string;
  summary: string;
  warehouse_id: string | null;
  org_id: string | null;
  deep_link: string;
  next_action_hint: string;
  customer_impact: string;
  created_at: string;
  responsibility_party: string;
  assigned_to: string | null;
  escalation_level: number;
  sla_due_at: string | null;
  triage_status: string;
  triage_note: string | null;
  financial_exposure_cents?: number | null;
  financial_currency?: string | null;
};

function normalizeMonitoringSeverity(raw: string): "low" | "medium" | "high" | "critical" {
  if (raw === "critical") return "critical";
  if (raw === "warning" || raw === "high") return "high";
  if (raw === "medium") return "medium";
  return "low";
}

function formatIncidentResolutionSummary(resolution: unknown, state: string): string {
  if (typeof resolution === "string" && resolution.trim()) return resolution.trim();
  if (resolution && typeof resolution === "object") {
    const rec = resolution as Record<string, unknown>;
    const candidate = rec.summary ?? rec.note ?? rec.reason ?? rec.kind ?? rec.outcome;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    return `Incident case (${state}): ${JSON.stringify(resolution).slice(0, 200)}`;
  }
  return `Incident case in state '${state}'`;
}

function allowedReadDomainsForRoles(roles: readonly string[]): Set<ExceptionSourceDomain> {
  if (roles.includes("super_admin") || roles.includes("reviewer")) {
    return new Set(EXCEPTION_SOURCE_DOMAINS);
  }
  const out = new Set<ExceptionSourceDomain>();
  if (roles.includes("warehouse_admin")) {
    for (const d of WAREHOUSE_ADMIN_DOMAINS) out.add(d);
  }
  if (roles.includes("support")) {
    for (const d of SUPPORT_DOMAINS) out.add(d);
  }
  if (roles.includes("finance")) {
    for (const d of FINANCE_DOMAINS) out.add(d);
  }
  return out;
}

function rolesCanTriageDomain(roles: readonly string[], domain: ExceptionSourceDomain): boolean {
  return (
    roles.includes("super_admin") ||
    (roles.includes("warehouse_admin") && WAREHOUSE_ADMIN_DOMAINS.has(domain)) ||
    (roles.includes("finance") && FINANCE_DOMAINS.has(domain)) ||
    (roles.includes("support") && SUPPORT_DOMAINS.has(domain))
  );
}

function parseDedupKey(dedupKey: string): { domain: ExceptionSourceDomain; entityId: string } {
  const idx = dedupKey.indexOf(":");
  guard(idx > 0 && idx < dedupKey.length - 1, "INVALID_REQUEST", "Invalid exception dedup_key format.", 422);
  const prefix = dedupKey.slice(0, idx);
  const entityId = dedupKey.slice(idx + 1);
  const domain = PREFIX_TO_DOMAIN.get(prefix);
  guard(domain, "INVALID_REQUEST", `Unknown exception domain prefix '${prefix}'.`, 422);
  if (domain === "payment_dispute" || domain === "outbox_dead_letter") {
    guard(entityId.length >= 1 && entityId.length <= 128, "INVALID_REQUEST", "Invalid exception source entity id.", 422);
  } else {
    guard(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entityId), "INVALID_REQUEST", "Invalid UUID entity id in dedup_key.", 422);
  }
  return { domain, entityId };
}

async function resolveLiveExceptionSource(
  db: DB,
  domain: ExceptionSourceDomain,
  entityId: string,
): Promise<{
  exists: boolean;
  isActive: boolean;
  status: string;
  warehouseId: string | null;
  orgId: string | null;
}> {
  switch (domain) {
    case "receiving_exception": {
      const r = (
        await db.query<{ status: string; warehouse_id: string | null; org_id: string | null }>(
          `SELECT status, warehouse_id, org_id FROM receiving_exceptions WHERE id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: r.status !== "resolved",
        status: r.status,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
    case "incident_case": {
      const r = (
        await db.query<{ state: string; warehouse_id: string | null; org_id: string | null }>(
          `SELECT ic.state, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id, wi.org_id
           FROM incident_cases ic
           JOIN warehouse_items wi ON wi.id = ic.item_id
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           LEFT JOIN packages p ON p.id = wi.package_id
           WHERE ic.id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: r.state !== "closed" && r.state !== "resolved",
        status: r.state,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
    case "inspection_exception": {
      const r = (
        await db.query<{ status: string; warehouse_id: string | null; org_id: string | null }>(
          `SELECT status, warehouse_id, org_id FROM inspection_task_exceptions WHERE id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: r.status !== "resolved",
        status: r.status,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
    case "media_anomaly": {
      const r = (
        await db.query<{ status: string; warehouse_id: string | null; org_id: string | null }>(
          `SELECT m.status, mer.warehouse_id, so.org_id
           FROM media_reconciliation_anomalies m
           LEFT JOIN media_evidence_records mer ON mer.id = m.evidence_id
           LEFT JOIN storage_objects so ON so.id = coalesce(m.storage_object_id, mer.original_object_id)
           WHERE m.id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: r.status !== "resolved",
        status: r.status,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
    case "reconciliation_discrepancy": {
      const r = (
        await db.query<{ status: string; warehouse_id: string | null; org_id: string | null }>(
          `SELECT status, warehouse_id, org_id FROM reconciliation_discrepancies WHERE id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: (ACTIVE_RECON_STATES as readonly string[]).includes(r.status),
        status: r.status,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
    case "monitoring_alert": {
      const r = (
        await db.query<{ status: string }>(
          `SELECT status FROM monitoring_alerts WHERE id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: r.status !== "resolved",
        status: r.status,
        warehouseId: null,
        orgId: null,
      };
    }
    case "billing_dispute": {
      const r = (
        await db.query<{ state: string; org_id: string }>(
          `SELECT state, org_id FROM billing_disputes WHERE id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: !(CLOSED_DISPUTE_STATES as readonly string[]).includes(r.state),
        status: r.state,
        warehouseId: null,
        orgId: r.org_id,
      };
    }
    case "payment_dispute": {
      const r = (
        await db.query<{ state: string; org_id: string | null }>(
          `SELECT pd.state, ci.org_id
           FROM payment_disputes pd
           LEFT JOIN payments p ON p.id = pd.payment_id
           LEFT JOIN charge_items ci ON ci.id = p.charge_item_id
           WHERE pd.provider_id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      return {
        exists: true,
        isActive: !(CLOSED_DISPUTE_STATES as readonly string[]).includes(r.state),
        status: r.state,
        warehouseId: null,
        orgId: r.org_id,
      };
    }
    case "outbox_dead_letter": {
      const numId = Number(entityId);
      if (!Number.isInteger(numId) || numId <= 0) {
        return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      }
      const r = (
        await db.query<{ processed_at: Date | null; cancelled_at: Date | null; outcome_state: string | null; attempts: number; last_error: string | null }>(
          `SELECT processed_at, cancelled_at, outcome_state, attempts, last_error FROM outbox_events WHERE id = $1`,
          [numId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      const isDeadLetter = r.processed_at === null && r.cancelled_at === null && r.attempts >= 5 && r.last_error !== null;
      const isActive =
        r.processed_at === null && r.cancelled_at === null && (r.outcome_state === "unknown_outcome" || isDeadLetter);
      return {
        exists: true,
        isActive,
        status: r.processed_at
          ? "processed"
          : r.cancelled_at
            ? "cancelled"
            : r.outcome_state === "unknown_outcome"
              ? "unknown_outcome"
              : isDeadLetter
                ? "dead_letter"
                : (r.outcome_state ?? "normal"),
        warehouseId: null,
        orgId: null,
      };
    }
    case "storage_overdue": {
      const r = (
        await db.query<{ status: string; disposal_review_flagged_at: Date | null; warehouse_id: string | null; org_id: string }>(
          `SELECT sc.status, sc.disposal_review_flagged_at, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id, sc.org_id
           FROM storage_custody_clocks sc
           JOIN warehouse_items wi ON wi.id = sc.warehouse_item_id
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           LEFT JOIN packages p ON p.id = wi.package_id
           WHERE sc.id = $1`,
          [entityId],
        )
      ).rows[0];
      if (!r) return { exists: false, isActive: false, status: "missing", warehouseId: null, orgId: null };
      const isActive =
        r.status !== "dispatched_stopped" &&
        r.status !== "cancelled_stopped" &&
        r.disposal_review_flagged_at !== null;
      return {
        exists: true,
        isActive,
        status: isActive ? "overdue_review_required" : r.status,
        warehouseId: r.warehouse_id,
        orgId: r.org_id,
      };
    }
  }
}

export async function listUnifiedExceptions(db: DB, actor: Actor, rawQuery: unknown = {}) {
  role(actor, "super_admin", "warehouse_admin", "support", "finance", "reviewer");
  const q = listExceptionsQuerySchema.parse(rawQuery ?? {});
  if (q.warehouse_id) {
    await assertWarehouseAccess(db, actor, q.warehouse_id);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const eff = await computeEffectiveStaffPermissions(db, actor);
  const canCost = eff.permissions.includes("finance.read_cost_profit");
  const allowedDomains = allowedReadDomainsForRoles(actor.roles);

  const rawItems: Array<{
    dedup_key: string;
    source_domain: ExceptionSourceDomain;
    source_entity_id: string;
    source_status: string;
    source_is_active: boolean;
    severity: "low" | "medium" | "high" | "critical";
    title: string;
    summary: string;
    warehouse_id: string | null;
    org_id: string | null;
    deep_link: string;
    next_action_hint: string;
    customer_impact: string;
    created_at: string;
    financial_exposure_cents?: number | null;
    financial_currency?: string | null;
  }> = [];

  // 1. Receiving exceptions
  const recvRows = (
    await db.query<{
      id: string;
      exception_type: string;
      status: string;
      observed_summary: string;
      warehouse_id: string | null;
      org_id: string | null;
      public_no: string | null;
      created_at: Date;
    }>(
      `SELECT re.id, re.exception_type, re.status, re.observed_summary, re.warehouse_id, re.org_id, o.public_no, re.created_at
       FROM receiving_exceptions re
       LEFT JOIN orders o ON o.id = re.order_id
       WHERE re.status IN ('open', 'waiting_customer', 'quarantined')
       ORDER BY re.created_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of recvRows) {
    rawItems.push({
      dedup_key: `recv_exc:${r.id}`,
      source_domain: "receiving_exception",
      source_entity_id: r.id,
      source_status: r.status,
      source_is_active: true,
      severity: r.exception_type === "unmatched_parcel" || r.exception_type === "shortage_confirmed" ? "high" : "medium",
      title: `Receiving exception: ${r.exception_type}`,
      summary: r.observed_summary,
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: r.public_no ? `/admin/orders/${r.public_no}` : "/wh/receiving",
      next_action_hint: "Verify physical parcel/item identity and resolve via receiving/attribution workbench.",
      customer_impact: r.status === "waiting_customer" ? "Awaiting customer confirmation" : "Inbound fulfillment paused",
      created_at: r.created_at.toISOString(),
    });
  }

  // 2. Incident cases (resolution is jsonb — always serialize cleanly to string!)
  const incRows = (
    await db.query<{
      id: string;
      state: string;
      resolution: unknown;
      warehouse_id: string | null;
      org_id: string | null;
      item_code: string;
      created_at: Date;
    }>(
      `SELECT ic.id, ic.state, ic.resolution, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id,
              wi.org_id, wi.code AS item_code, coalesce(t.created_at, now()) AS created_at
       FROM incident_cases ic
       JOIN warehouse_items wi ON wi.id = ic.item_id
       LEFT JOIN storage_locations sl ON sl.id = wi.location_id
       LEFT JOIN packages p ON p.id = wi.package_id
       LEFT JOIN tickets t ON t.id = ic.ticket_id
       WHERE ic.state NOT IN ('closed', 'resolved')
       ORDER BY created_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of incRows) {
    rawItems.push({
      dedup_key: `incident:${r.id}`,
      source_domain: "incident_case",
      source_entity_id: r.id,
      source_status: r.state,
      source_is_active: true,
      severity: "high",
      title: `Inventory incident on item ${r.item_code}`,
      summary: formatIncidentResolutionSummary(r.resolution, r.state),
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: `/admin/incidents/${r.id}`,
      next_action_hint: "Review custody evidence, confirm customer resolution, and complete independent approval.",
      customer_impact: "Item frozen from outbound until incident resolved",
      created_at: r.created_at.toISOString(),
    });
  }

  // 3. Inspection operational exceptions (both 'open' and 'escalated'; garment product defects strictly excluded!)
  const inspRows = (
    await db.query<{
      id: string;
      task_id: string;
      exception_type: string;
      status: string;
      note_zh: string | null;
      note_en: string | null;
      warehouse_id: string | null;
      org_id: string | null;
      reported_at: Date;
    }>(
      `SELECT id, task_id, exception_type, status, note_zh, note_en, warehouse_id, org_id, reported_at
       FROM inspection_task_exceptions
       WHERE status IN ('open', 'escalated')
       ORDER BY reported_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of inspRows) {
    rawItems.push({
      dedup_key: `insp_exc:${r.id}`,
      source_domain: "inspection_exception",
      source_entity_id: r.id,
      source_status: r.status,
      source_is_active: true,
      severity: r.status === "escalated" ? "high" : "medium",
      title: `Inspection task exception: ${r.exception_type}`,
      summary: r.note_en ?? r.note_zh ?? `Inspection operational exception (${r.exception_type}, ${r.status})`,
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: `/admin/inspections/tasks/${r.task_id}`,
      next_action_hint: "Resolve operational task blocker on inspection workbench (distinct from garment defect findings).",
      customer_impact: "Inspection task progress paused",
      created_at: r.reported_at.toISOString(),
    });
  }

  // 4. Media reconciliation anomalies
  const mediaRows = (
    await db.query<{
      id: string;
      anomaly_type: string;
      severity: "low" | "medium" | "high" | "critical";
      status: string;
      warehouse_id: string | null;
      org_id: string | null;
      created_at: Date;
    }>(
      `SELECT m.id, m.anomaly_type, m.severity, m.status, mer.warehouse_id, so.org_id, m.created_at
       FROM media_reconciliation_anomalies m
       LEFT JOIN media_evidence_records mer ON mer.id = m.evidence_id
       LEFT JOIN storage_objects so ON so.id = coalesce(m.storage_object_id, mer.original_object_id)
       WHERE m.status IN ('open', 'acknowledged')
       ORDER BY m.created_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of mediaRows) {
    rawItems.push({
      dedup_key: `media_anom:${r.id}`,
      source_domain: "media_anomaly",
      source_entity_id: r.id,
      source_status: r.status,
      source_is_active: true,
      severity: r.severity,
      title: `Media integrity anomaly: ${r.anomaly_type}`,
      summary: `Media evidence reconciliation anomaly '${r.anomaly_type}' (${r.status})`,
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: "/admin/media",
      next_action_hint: "Inspect media evidence/object integrity and execute controlled remediation.",
      customer_impact: "Media evidence verification or report rendering at risk",
      created_at: r.created_at.toISOString(),
    });
  }

  // 5. Six-dimension reconciliation discrepancies (all 4 active states per migration 076!)
  const reconRows = (
    await db.query<{
      id: string;
      discrepancy_code: string;
      dimension: string;
      severity: "low" | "medium" | "high" | "critical";
      status: string;
      title_en: string;
      recommended_action: string;
      warehouse_id: string | null;
      org_id: string | null;
      first_detected_at: Date;
    }>(
      `SELECT id, discrepancy_code, dimension, severity, status, title_en, recommended_action, warehouse_id, org_id, first_detected_at
       FROM reconciliation_discrepancies
       WHERE status = ANY($1::text[])
       ORDER BY first_detected_at DESC
       LIMIT 100`,
      [ACTIVE_RECON_STATES],
    )
  ).rows;
  for (const r of reconRows) {
    rawItems.push({
      dedup_key: `recon_disc:${r.id}`,
      source_domain: "reconciliation_discrepancy",
      source_entity_id: r.id,
      source_status: r.status,
      source_is_active: true,
      severity: r.severity,
      title: `[${r.dimension}] ${r.title_en}`,
      summary: `${r.discrepancy_code}: ${r.recommended_action}`,
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: "/admin/reconciliation",
      next_action_hint: "Execute MFA + SoD controlled compensation and re-run reconciliation scan.",
      customer_impact: "Cross-domain state or accounting invariant requires controlled compensation",
      created_at: r.first_detected_at.toISOString(),
    });
  }

  // 6. Monitoring alerts (normalize info/warning/critical -> low/high/critical!)
  const alertRows = (
    await db.query<{
      id: string;
      domain_key: string;
      severity: string;
      status: string;
      title_en: string;
      summary: string;
      runbook_hint: string;
      first_seen_at: Date;
    }>(
      `SELECT id, domain_key, severity, status, title_en, summary, runbook_hint, first_seen_at
       FROM monitoring_alerts
       WHERE status IN ('open', 'acknowledged')
       ORDER BY first_seen_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of alertRows) {
    rawItems.push({
      dedup_key: `mon_alert:${r.id}`,
      source_domain: "monitoring_alert",
      source_entity_id: r.id,
      source_status: r.status,
      source_is_active: true,
      severity: normalizeMonitoringSeverity(r.severity),
      title: `[${r.domain_key}] ${r.title_en}`,
      summary: r.summary,
      warehouse_id: null,
      org_id: null,
      deep_link: "/admin/monitoring",
      next_action_hint: r.runbook_hint,
      customer_impact: "Infrastructure or external integration degradation",
      created_at: r.first_seen_at.toISOString(),
    });
  }

  // 7. Billing disputes & legacy payment disputes (exclude all closed/resolved dispute states)
  const bDispRows = (
    await db.query<{ id: string; state: string; org_id: string; currency: string; amount_cents: number; created_at: Date }>(
      `SELECT id, state, org_id, currency, amount_cents, created_at
       FROM billing_disputes
       WHERE state <> ALL($1::text[])
       ORDER BY created_at DESC
       LIMIT 100`,
      [CLOSED_DISPUTE_STATES],
    )
  ).rows;
  for (const r of bDispRows) {
    rawItems.push({
      dedup_key: `billing_disp:${r.id}`,
      source_domain: "billing_dispute",
      source_entity_id: r.id,
      source_status: r.state,
      source_is_active: true,
      severity: "critical",
      title: `Billing chargeback/dispute (${r.state})`,
      summary: "Active secondary billing payment dispute requiring evidence submission or finance resolution.",
      warehouse_id: null,
      org_id: r.org_id,
      deep_link: "/admin/payments",
      next_action_hint: "Inspect payment dispute evidence, hold unshipped custody, and submit chargeback response.",
      customer_impact: "Associated outbound release frozen pending dispute outcome",
      created_at: r.created_at.toISOString(),
      financial_exposure_cents: canCost ? r.amount_cents : null,
      financial_currency: canCost ? r.currency : null,
    });
  }

  const pDispRows = (
    await db.query<{ provider_id: string; state: string; org_id: string | null; currency: string | null; amount_cents: number | null; updated_at: Date }>(
      `SELECT pd.provider_id, pd.state, ci.org_id, p.currency, p.amount_cents, pd.updated_at
       FROM payment_disputes pd
       LEFT JOIN payments p ON p.id = pd.payment_id
       LEFT JOIN charge_items ci ON ci.id = p.charge_item_id
       WHERE pd.state <> ALL($1::text[])
       ORDER BY pd.updated_at DESC
       LIMIT 100`,
      [CLOSED_DISPUTE_STATES],
    )
  ).rows;
  for (const r of pDispRows) {
    rawItems.push({
      dedup_key: `payment_disp:${r.provider_id}`,
      source_domain: "payment_dispute",
      source_entity_id: r.provider_id,
      source_status: r.state,
      source_is_active: true,
      severity: "critical",
      title: `Payment dispute ${r.provider_id} (${r.state})`,
      summary: "Active payment provider dispute requiring finance review and evidence.",
      warehouse_id: null,
      org_id: r.org_id,
      deep_link: "/admin/payments",
      next_action_hint: "Review chargeback evidence and coordinate custody hold.",
      customer_impact: "Order fulfillment/outbound locked until dispute resolved",
      created_at: r.updated_at.toISOString(),
      financial_exposure_cents: canCost ? r.amount_cents : null,
      financial_currency: canCost ? r.currency : null,
    });
  }

  // 8. Worker outbox dead letters & unknown_outcome
  const dlqRows = (
    await db.query<{ id: string; type: string; pool: string | null; outcome_state: string; attempts: number; last_error: string | null; created_at: Date }>(
      `SELECT id::text, type, pool, outcome_state, attempts, left(coalesce(last_error, ''), 180) AS last_error, created_at
       FROM outbox_events
       WHERE processed_at IS NULL
         AND cancelled_at IS NULL
         AND (outcome_state = 'unknown_outcome' OR (attempts >= 5 AND last_error IS NOT NULL))
       ORDER BY created_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of dlqRows) {
    const effState = r.outcome_state === "unknown_outcome" ? "unknown_outcome" : "dead_letter";
    rawItems.push({
      dedup_key: `outbox_dlq:${r.id}`,
      source_domain: "outbox_dead_letter",
      source_entity_id: r.id,
      source_status: effState,
      source_is_active: true,
      severity: effState === "unknown_outcome" ? "critical" : "high",
      title: `Async job ${effState}: ${r.type} (${r.pool ?? "default"})`,
      summary: r.last_error || "Background job requires safe external reconciliation or controlled retry.",
      warehouse_id: null,
      org_id: null,
      deep_link: "/admin/operations",
      next_action_hint:
        effState === "unknown_outcome"
          ? "Reconcile external provider outcome first; never blindly replay uncertain payment/external writes."
          : "Inspect error cause on Worker Operations desk and run safe retry.",
      customer_impact: "Asynchronous notification, translation, or rendering delayed",
      created_at: r.created_at.toISOString(),
    });
  }

  // 9. Overdue storage clocks flagged for manual disposal review (real 065 status values!)
  const stgRows = (
    await db.query<{ id: string; org_id: string; warehouse_id: string | null; item_code: string; outstanding_cents: number; disposal_review_flagged_at: Date }>(
      `SELECT sc.id, sc.org_id, coalesce(sl.warehouse_id, p.warehouse_id) AS warehouse_id,
              wi.code AS item_code, sc.outstanding_cents, sc.disposal_review_flagged_at
       FROM storage_custody_clocks sc
       JOIN warehouse_items wi ON wi.id = sc.warehouse_item_id
       LEFT JOIN storage_locations sl ON sl.id = wi.location_id
       LEFT JOIN packages p ON p.id = wi.package_id
       WHERE sc.status NOT IN ('dispatched_stopped', 'cancelled_stopped')
         AND sc.disposal_review_flagged_at IS NOT NULL
       ORDER BY sc.disposal_review_flagged_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of stgRows) {
    rawItems.push({
      dedup_key: `storage_overdue:${r.id}`,
      source_domain: "storage_overdue",
      source_entity_id: r.id,
      source_status: "overdue_review_required",
      source_is_active: true,
      severity: "high",
      title: `Overdue storage manual review: ${r.item_code}`,
      summary: "Storage clock exceeded 60-day manual review threshold; automatic disposal/card charge is forbidden.",
      warehouse_id: r.warehouse_id,
      org_id: r.org_id,
      deep_link: "/admin/storage-policy",
      next_action_hint: "Contact customer for settlement/disposition or initiate dual-control overdue review.",
      customer_impact: "Accruing overdue storage fees; manual review required",
      created_at: r.disposal_review_flagged_at.toISOString(),
      financial_exposure_cents: canCost ? r.outstanding_cents : null,
      financial_currency: canCost ? "USD" : null,
    });
  }

  // Load triage assignments
  const dedupKeys = rawItems.map((i) => i.dedup_key);
  const assignRows = (
    await db.query<{
      dedup_key: string;
      source_domain: ExceptionSourceDomain;
      source_entity_id: string;
      warehouse_id: string | null;
      org_id: string | null;
      responsibility_party: string;
      assigned_to: string | null;
      escalation_level: number;
      sla_due_at: Date | null;
      triage_status: string;
      note: string | null;
      updated_at: Date;
    }>(
      q.include_closed
        ? `SELECT dedup_key, source_domain, source_entity_id, warehouse_id, org_id,
                  responsibility_party, assigned_to, escalation_level, sla_due_at, triage_status, note, updated_at
           FROM exception_center_assignments
           ORDER BY updated_at DESC
           LIMIT 300`
        : dedupKeys.length
          ? `SELECT dedup_key, source_domain, source_entity_id, warehouse_id, org_id,
                    responsibility_party, assigned_to, escalation_level, sla_due_at, triage_status, note, updated_at
             FROM exception_center_assignments
             WHERE dedup_key = ANY($1::text[])`
          : `SELECT dedup_key, source_domain, source_entity_id, warehouse_id, org_id,
                    responsibility_party, assigned_to, escalation_level, sla_due_at, triage_status, note, updated_at
             FROM exception_center_assignments WHERE false`,
      q.include_closed || !dedupKeys.length ? [] : [dedupKeys],
    )
  ).rows;
  const assignMap = new Map(assignRows.map((a) => [a.dedup_key, a]));

  const merged: UnifiedExceptionItem[] = rawItems.map((item) => {
    const a = assignMap.get(item.dedup_key);
    const effectiveTriageStatus =
      a && a.triage_status !== "verified_closed_by_source" ? a.triage_status : "open";
    return {
      ...item,
      responsibility_party: a?.responsibility_party ?? "unassigned",
      assigned_to: a?.assigned_to ?? null,
      escalation_level: a?.escalation_level ?? 0,
      sla_due_at: a?.sla_due_at ? a.sla_due_at.toISOString() : null,
      triage_status: effectiveTriageStatus,
      triage_note: a?.note ?? null,
    };
  });

  if (q.include_closed) {
    const activeKeys = new Set(merged.map((m) => m.dedup_key));
    for (const a of assignRows) {
      if (a.triage_status === "verified_closed_by_source" && !activeKeys.has(a.dedup_key)) {
        merged.push({
          dedup_key: a.dedup_key,
          source_domain: a.source_domain,
          source_entity_id: a.source_entity_id,
          source_status: "resolved",
          source_is_active: false,
          severity: "low",
          title: `[Closed] ${a.source_domain} (${a.source_entity_id.slice(0, 8)})`,
          summary: a.note ?? "Verified closed against authoritative business source.",
          warehouse_id: a.warehouse_id,
          org_id: a.org_id,
          deep_link: "/admin/exceptions",
          next_action_hint: "No further action required unless reopened by business event.",
          customer_impact: "Resolved",
          created_at: a.updated_at.toISOString(),
          responsibility_party: a.responsibility_party,
          assigned_to: a.assigned_to,
          escalation_level: a.escalation_level,
          sla_due_at: a.sla_due_at ? a.sla_due_at.toISOString() : null,
          triage_status: "verified_closed_by_source",
          triage_note: a.note,
        });
      }
    }
  }

  // Strict role-domain union, warehouse scope, and query filters
  const filtered = merged.filter((item) => {
    if (!allowedDomains.has(item.source_domain)) return false;
    if (scoped !== null) {
      if (!item.warehouse_id || !scoped.includes(item.warehouse_id)) return false;
    }
    if (q.warehouse_id && item.warehouse_id !== q.warehouse_id) return false;
    if (q.domain && item.source_domain !== q.domain) return false;
    if (q.severity && item.severity !== q.severity) return false;
    if (q.triage_status && item.triage_status !== q.triage_status) return false;
    if (q.assigned_to && item.assigned_to !== q.assigned_to) return false;
    return true;
  });

  const severityRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  filtered.sort((a, b) => {
    if (a.source_is_active !== b.source_is_active) return a.source_is_active ? -1 : 1;
    const sr = (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9);
    if (sr !== 0) return sr;
    return b.created_at.localeCompare(a.created_at);
  });

  const byDomain: Record<string, number> = {};
  for (const item of filtered) {
    if (item.source_is_active) {
      byDomain[item.source_domain] = (byDomain[item.source_domain] ?? 0) + 1;
    }
  }

  return {
    items: filtered.slice(0, q.limit),
    total_matching: filtered.length,
    active_by_domain: byDomain,
    can_view_financial_exposure: canCost,
    excluded_customer_product_defects_note:
      "Garment/product defects belong to inspection report findings and are strictly excluded from platform/warehouse operational exceptions.",
  };
}

export async function triageUnifiedException(
  db: DB,
  actor: Actor,
  rawDedupKey: string,
  rawInput: unknown,
) {
  role(actor, "super_admin", "warehouse_admin", "support", "finance");
  let dedupKey = "";
  try {
    dedupKey = decodeURIComponent(rawDedupKey).trim();
  } catch {
    guard(false, "INVALID_REQUEST", "Malformed URL-encoded exception dedup_key.", 422);
  }
  const { domain, entityId } = parseDedupKey(dedupKey);
  const input = triageExceptionSchema.parse(rawInput ?? {});
  await lock(db, "exc_triage:" + dedupKey);

  guard(
    rolesCanTriageDomain(actor.roles, domain),
    "FORBIDDEN",
    `Your role cannot triage exceptions in domain '${domain}'.`,
    403,
  );

  const live = await resolveLiveExceptionSource(db, domain, entityId);
  guard(live.exists, "NOT_FOUND", `Authoritative source record for '${dedupKey}' was not found.`, 404);

  const scoped = await resolveScopedWarehouses(db, actor);
  if (scoped !== null) {
    guard(
      Boolean(live.warehouseId && scoped.includes(live.warehouseId)),
      "WAREHOUSE_SCOPE_DENIED",
      "Exception is outside your authorized warehouse scope.",
      403,
    );
  }

  if (input.action === "verify_source_closed") {
    guard(
      !live.isActive,
      "EXCEPTION_SOURCE_STILL_ACTIVE",
      `Cannot verify exception '${dedupKey}' closed because its authoritative business source is still active (status='${live.status}'). Complete the real operational/financial action first.`,
      409,
    );
  }

  const existing = (
    await db.query<{
      id: string;
      responsibility_party: string;
      assigned_to: string | null;
      escalation_level: number;
      sla_due_at: Date | null;
      triage_status: string;
      note: string | null;
    }>(
      `SELECT id, responsibility_party, assigned_to, escalation_level, sla_due_at, triage_status, note
       FROM exception_center_assignments
       WHERE dedup_key = $1
       FOR UPDATE`,
      [dedupKey],
    )
  ).rows[0] ?? null;

  let nextAssignedTo = existing?.assigned_to ?? null;
  let nextTriageStatus = existing?.triage_status ?? "open";
  let nextEscalation = existing?.escalation_level ?? 0;
  let nextResponsibility = input.responsibility_party ?? existing?.responsibility_party ?? "unassigned";
  const nextSlaDue = input.sla_due_at ? new Date(input.sla_due_at) : (existing?.sla_due_at ?? null);
  const nextNote = input.note !== undefined ? input.note : (existing?.note ?? null);

  if (input.action === "claim") {
    nextAssignedTo = actor.id;
    nextTriageStatus = "claimed";
  } else if (input.action === "reassign") {
    guard(Boolean(input.assigned_to), "INVALID_REQUEST", "reassign requires assigned_to staff user UUID.", 422);
    const targetRow = (
      await db.query<{
        id: string;
        roles: string[];
        employment_status: string | null;
        account_security_status: string | null;
        allowed_warehouse_ids: string[] | null;
      }>(
        `SELECT u.id,
                array_agg(sr.role) AS roles,
                sp.employment_status,
                sp.account_security_status,
                sp.allowed_warehouse_ids
         FROM users u
         JOIN staff_roles sr ON sr.user_id = u.id
         LEFT JOIN staff_profiles sp ON sp.user_id = u.id
         WHERE u.id = $1 AND u.status = 'active'
         GROUP BY u.id, sp.employment_status, sp.account_security_status, sp.allowed_warehouse_ids`,
        [input.assigned_to],
      )
    ).rows[0];
    guard(targetRow, "INVALID_REQUEST", "assigned_to must reference an active staff user.", 422);
    if (targetRow.employment_status !== null) {
      guard(
        targetRow.employment_status === "active" && targetRow.account_security_status === "active",
        "INVALID_REQUEST",
        "Target staff member is not active or has restricted account security status.",
        422,
      );
    }
    guard(
      rolesCanTriageDomain(targetRow.roles, domain),
      "FORBIDDEN",
      `Target staff member's roles do not authorize triage in domain '${domain}'.`,
      403,
    );
    const targetScoped = await resolveScopedWarehouses(db, {
      id: targetRow.id,
      org: null,
      kind: "staff",
      roles: targetRow.roles,
    });
    if (targetScoped !== null) {
      guard(
        Boolean(live.warehouseId && targetScoped.includes(live.warehouseId)),
        "WAREHOUSE_SCOPE_DENIED",
        "Target staff member does not have warehouse scope for this exception.",
        403,
      );
    }
    nextAssignedTo = input.assigned_to!;
    nextTriageStatus = "in_progress";
  } else if (input.action === "escalate") {
    nextEscalation = input.escalation_level ?? Math.min(3, nextEscalation + 1);
    nextTriageStatus = "escalated";
  } else if (input.action === "note") {
    guard(Boolean(input.note && input.note.trim().length > 0), "INVALID_REQUEST", "note action requires non-empty note text.", 422);
  } else if (input.action === "verify_source_closed") {
    nextTriageStatus = "verified_closed_by_source";
  } else if (input.action === "reopen") {
    guard(
      existing !== null && (existing.triage_status === "verified_closed_by_source" || existing.triage_status === "escalated"),
      "INVALID_STATE",
      "Only verified_closed_by_source or escalated exceptions can be reopened via triage.",
      409,
    );
    nextTriageStatus = nextAssignedTo ? "claimed" : "open";
  }

  const assignment = await one<Record<string, unknown>>(
    db,
    `INSERT INTO exception_center_assignments (
       id, dedup_key, source_domain, source_entity_id, warehouse_id, org_id,
       responsibility_party, assigned_to, escalation_level, sla_due_at, triage_status, note, updated_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (dedup_key) DO UPDATE SET
       warehouse_id = COALESCE(EXCLUDED.warehouse_id, exception_center_assignments.warehouse_id),
       org_id = COALESCE(EXCLUDED.org_id, exception_center_assignments.org_id),
       responsibility_party = EXCLUDED.responsibility_party,
       assigned_to = EXCLUDED.assigned_to,
       escalation_level = EXCLUDED.escalation_level,
       sla_due_at = EXCLUDED.sla_due_at,
       triage_status = EXCLUDED.triage_status,
       note = EXCLUDED.note,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING *`,
    [
      existing?.id ?? uuid(),
      dedupKey,
      domain,
      entityId,
      live.warehouseId,
      live.orgId,
      nextResponsibility,
      nextAssignedTo,
      nextEscalation,
      nextSlaDue ? nextSlaDue.toISOString() : null,
      nextTriageStatus,
      nextNote,
      actor.id,
    ],
  );

  const event = await one<Record<string, unknown>>(
    db,
    `INSERT INTO exception_center_events (
       id, dedup_key, action, actor_user_id, from_assigned_to, to_assigned_to,
       responsibility_party, escalation_level, note, source_state_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      uuid(),
      dedupKey,
      input.action,
      actor.id,
      existing?.assigned_to ?? null,
      nextAssignedTo,
      nextResponsibility,
      nextEscalation,
      input.note ?? null,
      live.status,
    ],
  );

  await audit(db, actor, `exception_triage_${input.action}`, "exception_center_assignments", String(assignment.id), {
    dedup_key: dedupKey,
    source_domain: domain,
    triage_status: nextTriageStatus,
    source_state_snapshot: live.status,
  });

  return { assignment, event, live_source_status: live.status, live_source_active: live.isActive };
}

/** R10: Unique physical bytes accounting deduplicated strictly by storage_objects unique object_key/id. */
export async function getPhysicalStorageAccounting(
  db: DB,
  orgId: string | null = null,
  includeCostEstimate = true,
) {
  const phys = (
    await db.query<{
      originals_bytes: string;
      derivatives_bytes: string;
      report_pdfs_bytes: string;
      exports_bytes: string;
      quarantined_bytes: string;
      staging_incomplete_bytes: string;
      ready_archived_object_count: number;
      total_object_count: number;
    }>(
      `SELECT
         coalesce(sum(size_bytes) FILTER (WHERE status IN ('ready','archived') AND variant_kind = 'original'), 0)::text AS originals_bytes,
         coalesce(sum(size_bytes) FILTER (WHERE status IN ('ready','archived') AND variant_kind IN ('normalized','thumbnail','annotated','video_playback','video_poster')), 0)::text AS derivatives_bytes,
         coalesce(sum(size_bytes) FILTER (WHERE status IN ('ready','archived') AND variant_kind = 'report_pdf'), 0)::text AS report_pdfs_bytes,
         coalesce(sum(size_bytes) FILTER (WHERE status IN ('ready','archived') AND variant_kind = 'export'), 0)::text AS exports_bytes,
         coalesce(sum(size_bytes) FILTER (WHERE status = 'quarantined'), 0)::text AS quarantined_bytes,
         coalesce(sum(size_bytes) FILTER (WHERE status IN ('authorized','uploading','uploaded_unverified','failed')), 0)::text AS staging_incomplete_bytes,
         count(*) FILTER (WHERE status IN ('ready','archived'))::int AS ready_archived_object_count,
         count(*)::int AS total_object_count
       FROM storage_objects
       WHERE ($1::uuid IS NULL OR org_id = $1)`,
      [orgId],
    )
  ).rows[0]!;

  // Compute BOTH logical sum over active links AND distinct physical bytes of ONLY linked originals (accurate dedup savings!)
  const logical = (
    await db.query<{
      logical_reference_bytes: string;
      linked_physical_originals_bytes: string;
      active_link_count: number;
      distinct_physical_originals_linked: number;
    }>(
      `WITH linked AS (
         SELECT mel.id AS link_id, so.id AS obj_id, so.size_bytes
         FROM media_evidence_links mel
         JOIN media_evidence_records mer ON mer.id = mel.evidence_id
         JOIN storage_objects so ON so.id = mer.original_object_id
         WHERE mel.status = 'active'
           AND so.status IN ('ready', 'archived')
           AND ($1::uuid IS NULL OR so.org_id = $1)
       ),
       distinct_objs AS (
         SELECT DISTINCT obj_id, size_bytes FROM linked
       )
       SELECT
         coalesce((SELECT sum(size_bytes) FROM linked), 0)::text AS logical_reference_bytes,
         coalesce((SELECT sum(size_bytes) FROM distinct_objs), 0)::text AS linked_physical_originals_bytes,
         coalesce((SELECT count(*)::int FROM linked), 0) AS active_link_count,
         coalesce((SELECT count(*)::int FROM distinct_objs), 0) AS distinct_physical_originals_linked`,
      [orgId],
    )
  ).rows[0]!;

  const originalsBytes = Number(phys.originals_bytes);
  const derivativesBytes = Number(phys.derivatives_bytes);
  const reportPdfsBytes = Number(phys.report_pdfs_bytes);
  const exportsBytes = Number(phys.exports_bytes);
  const quarantinedBytes = Number(phys.quarantined_bytes);
  const stagingBytes = Number(phys.staging_incomplete_bytes);
  const totalReadyArchived = originalsBytes + derivativesBytes + reportPdfsBytes + exportsBytes;
  const totalAll = totalReadyArchived + quarantinedBytes + stagingBytes;
  const logicalRefBytes = Number(logical.logical_reference_bytes);
  const linkedPhysicalOriginalsBytes = Number(logical.linked_physical_originals_bytes);

  let costEstimate: Record<string, unknown>;
  if (!includeCostEstimate) {
    costEstimate = {
      redacted: true,
      commercial_approval_owner: "TASK-197B",
    };
  } else {
    const rateCard = (
      await db.query<{
        currency: string;
        rate_version: string;
        storage_gb_month_cents: number;
        egress_gb_cents: number;
      }>(
        `SELECT currency, rate_version, storage_gb_month_cents, egress_gb_cents
         FROM storage_cost_rate_cards
         ORDER BY effective_from DESC, created_at DESC
         LIMIT 1`,
      )
    ).rows[0] ?? null;

    const gib = totalReadyArchived / (1024 * 1024 * 1024);
    const estimatedMonthlyCents =
      rateCard && totalReadyArchived > 0
        ? Math.ceil(gib * rateCard.storage_gb_month_cents)
        : rateCard
          ? 0
          : null;

    costEstimate = rateCard
      ? {
          cost_basis: "estimated_rate_card",
          currency: rateCard.currency,
          rate_version: rateCard.rate_version,
          storage_gb_month_cents: rateCard.storage_gb_month_cents,
          estimated_monthly_storage_cents: estimatedMonthlyCents,
        }
      : {
          cost_basis: "unknown",
          currency: null,
          rate_version: null,
          storage_gb_month_cents: null,
          estimated_monthly_storage_cents: null,
        };
  }

  return {
    deduplication_method: "unique_storage_object_key_and_version",
    physical_bytes: {
      originals: originalsBytes,
      derivatives: derivativesBytes,
      report_pdfs: reportPdfsBytes,
      exports: exportsBytes,
      quarantined: quarantinedBytes,
      staging_incomplete: stagingBytes,
      total_ready_and_archived: totalReadyArchived,
      total_all: totalAll,
    },
    object_counts: {
      ready_and_archived: phys.ready_archived_object_count,
      total: phys.total_object_count,
    },
    logical_references: {
      logical_reference_bytes: logicalRefBytes,
      linked_physical_originals_bytes: linkedPhysicalOriginalsBytes,
      active_link_count: logical.active_link_count,
      distinct_physical_originals_linked: logical.distinct_physical_originals_linked,
      shared_dedup_savings_bytes: Math.max(0, logicalRefBytes - linkedPhysicalOriginalsBytes),
    },
    cost_estimate: costEstimate,
  };
}

export async function getStaffStorageAccounting(db: DB, actor: Actor, orgId: string | null = null) {
  role(actor, "super_admin", "finance", "warehouse_admin", "support", "reviewer");
  const eff = await computeEffectiveStaffPermissions(db, actor);
  const canCost = eff.permissions.includes("finance.read_cost_profit");
  return getPhysicalStorageAccounting(db, orgId, canCost);
}

async function assertFinanceProfitAccess(db: DB, actor: Actor) {
  role(actor, "super_admin", "finance");
  const eff = await computeEffectiveStaffPermissions(db, actor);
  guard(
    eff.permissions.includes("finance.read_cost_profit"),
    "FORBIDDEN",
    "Missing effective finance.read_cost_profit permission.",
    403,
  );
  return eff;
}

/** Shared SQL fragment checking whether a legacy charge_item links to ANY test order. */
const LEGACY_CHARGE_HAS_TEST_ORDER_SQL = `(
  EXISTS (SELECT 1 FROM inspection_quotes iq JOIN orders o ON o.id = iq.order_id WHERE iq.id = ci.inspection_quote_id AND o.is_test = true)
  OR EXISTS (SELECT 1 FROM charge_allocations ca JOIN orders o ON o.id = ca.order_id WHERE ca.charge_id = ci.id AND o.is_test = true)
  OR EXISTS (
    SELECT 1 FROM dispatch_quote_versions dqv
    JOIN dispatch_batch_items dbi ON dbi.batch_id = dqv.batch_id
    JOIN order_line_item_links l ON l.item_id = dbi.item_id
    JOIN order_lines ol ON ol.id = l.order_line_id
    JOIN orders o ON o.id = ol.order_id
    WHERE dqv.id = ci.dispatch_quote_id AND o.is_test = true
  )
  OR EXISTS (
    SELECT 1 FROM storage_quotes sqv
    JOIN disposition_requests dr ON dr.id = sqv.disposition_id
    JOIN order_line_item_links l ON l.item_id = dr.item_id
    JOIN order_lines ol ON ol.id = l.order_line_id
    JOIN orders o ON o.id = ol.order_id
    WHERE sqv.id = ci.storage_quote_id AND o.is_test = true
  )
)`;

/** Helper converting a currency-keyed cents map into USD cents using explicit fx_cny_per_usd; flags unsupported/missing FX! */
function convertCurrencyMapToUsd(
  map: Record<string, number>,
  fxCnyPerUsd: number | null,
): { usdCents: number; missingFx: boolean } {
  let usdCents = 0;
  let missingFx = false;
  for (const [rawCur, cents] of Object.entries(map)) {
    if (!cents) continue;
    const cur = rawCur.toUpperCase();
    if (cur === "USD") {
      usdCents += cents;
    } else if (cur === "CNY") {
      if (fxCnyPerUsd && fxCnyPerUsd > 0) {
        usdCents += Math.round(cents / fxCnyPerUsd);
      } else {
        missingFx = true;
      }
    } else {
      missingFx = true;
    }
  }
  return { usdCents, missingFx };
}

function convertSingleAmountToUsd(
  cents: number | null,
  currency: string | null,
  fxCnyPerUsd: number | null,
): { usdCents: number | null; missingFx: boolean } {
  if (cents === null) return { usdCents: null, missingFx: false };
  if (cents === 0) return { usdCents: 0, missingFx: false };
  const cur = (currency ?? "").toUpperCase();
  if (cur === "USD") return { usdCents: cents, missingFx: false };
  if (cur === "CNY") {
    if (fxCnyPerUsd && fxCnyPerUsd > 0) {
      return { usdCents: Math.round(cents / fxCnyPerUsd), missingFx: false };
    }
    return { usdCents: null, missingFx: true };
  }
  return { usdCents: null, missingFx: true };
}

/** §71.2 / Z23 / T56 / R06 / R10: Real business profit & multi-currency cost analytics (zero double-counting). */
export async function getRealProfitAnalytics(db: DB, actor: Actor, rawQuery: unknown = {}) {
  await assertFinanceProfitAccess(db, actor);
  const q = analyticsQuerySchema.parse(rawQuery ?? {});
  const fromTs = q.from ? `${q.from}T00:00:00.000Z` : null;
  const toTs = q.to ? `${q.to}T23:59:59.999Z` : null;

  const testCount = (
    await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM orders
       WHERE is_test = true
         AND ($1::uuid IS NULL OR org_id = $1)
         AND ($2::timestamptz IS NULL OR created_at >= $2)
         AND ($3::timestamptz IS NULL OR created_at <= $3)`,
      [q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]?.cnt ?? 0;

  // 1. Legacy payments (includes succeeded, partially_refunded, refunded; lateral settlement prevents row multiplication;
  //    Stripe fees known ONLY via payment_settlements with FX conversion if needed — never fake $0 from DEFAULT 0!)
  const legacyPay = (
    await db.query<{
      currency: string;
      gross_cents: string;
      actual_fee_cents: string;
      unknown_fee_count: number;
      payment_count: number;
    }>(
      `WITH settled AS (
         SELECT
           p.id,
           upper(p.currency) AS currency,
           coalesce(p.received_amount_cents, p.amount_cents) AS gross_cents,
           CASE
             WHEN ps.fee_minor IS NOT NULL AND upper(ps.currency) = upper(p.currency) THEN ps.fee_minor::bigint
             WHEN ps.fee_minor IS NOT NULL AND ps.exchange_rate IS NOT NULL AND ps.exchange_rate > 0 THEN round(ps.fee_minor / ps.exchange_rate)::bigint
             WHEN p.provider = 'paypal_manual' AND p.verified_at IS NOT NULL AND p.fee_amount_cents IS NOT NULL THEN p.fee_amount_cents::bigint
             WHEN p.provider = 'demo' THEN 0::bigint
             ELSE NULL
           END AS resolved_fee_cents
         FROM payments p
         JOIN charge_items ci ON ci.id = p.charge_item_id
         LEFT JOIN LATERAL (
           SELECT ps0.fee_minor, ps0.currency, ps0.exchange_rate
           FROM payment_settlements ps0
           WHERE ps0.payment_id = p.id
           ORDER BY ps0.settled_at DESC NULLS LAST
           LIMIT 1
         ) ps ON true
         WHERE p.state = ANY($1::text[])
           AND ($2::boolean OR NOT ${LEGACY_CHARGE_HAS_TEST_ORDER_SQL})
           AND ($3::uuid IS NULL OR ci.org_id = $3)
           AND ($4::timestamptz IS NULL OR p.created_at >= $4)
           AND ($5::timestamptz IS NULL OR p.created_at <= $5)
       )
       SELECT
         currency,
         coalesce(sum(gross_cents), 0)::text AS gross_cents,
         coalesce(sum(resolved_fee_cents), 0)::text AS actual_fee_cents,
         count(*) FILTER (WHERE resolved_fee_cents IS NULL)::int AS unknown_fee_count,
         count(*)::int AS payment_count
       FROM settled
       GROUP BY currency`,
      [PAID_PAYMENT_STATES, q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows;

  const legacyRef = (
    await db.query<{ currency: string; refunded_cents: string }>(
      `SELECT upper(p.currency) AS currency, coalesce(sum(r.amount_cents), 0)::text AS refunded_cents
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
       JOIN charge_items ci ON ci.id = p.charge_item_id
       WHERE r.state = 'succeeded'
         AND ($1::boolean OR NOT ${LEGACY_CHARGE_HAS_TEST_ORDER_SQL})
         AND ($2::uuid IS NULL OR ci.org_id = $2)
         AND ($3::timestamptz IS NULL OR r.created_at >= $3)
         AND ($4::timestamptz IS NULL OR r.created_at <= $4)
       GROUP BY upper(p.currency)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows;

  // 2. Unified receivable_obligations (independent subquery, grouped by currency & purpose)
  const unifiedRev = (
    await db.query<{
      currency: string;
      purpose: string;
      paid_cents: string;
      refunded_cents: string;
      waived_cents: string;
    }>(
      `SELECT upper(ro.currency) AS currency, ro.purpose,
              coalesce(sum(ro.paid_cents), 0)::text AS paid_cents,
              coalesce(sum(ro.refunded_cents), 0)::text AS refunded_cents,
              coalesce(sum(ro.waived_cents), 0)::text AS waived_cents
       FROM receivable_obligations ro
       LEFT JOIN orders o ON o.id = ro.order_id
       WHERE ro.voided_at IS NULL
         AND ro.state NOT IN ('cancelled', 'superseded')
         AND ($1::boolean OR coalesce(o.is_test, false) = false)
         AND ($2::uuid IS NULL OR ro.org_id = $2)
         AND ($3::timestamptz IS NULL OR ro.created_at >= $3)
         AND ($4::timestamptz IS NULL OR ro.created_at <= $4)
       GROUP BY upper(ro.currency), ro.purpose`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows;

  // Secondary billing intents (includes partially_refunded/refunded, excludes test-order statements!)
  const secondaryFeeRow = (
    await db.query<{ unknown_fee_intents: number }>(
      `SELECT count(*)::int AS unknown_fee_intents
       FROM billing_payment_intents bpi
       WHERE bpi.state = ANY($1::text[])
         AND ($2::boolean OR NOT EXISTS (
           SELECT 1 FROM billing_statement_items bsi
           JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
           JOIN orders o ON o.id = ro.order_id
           WHERE bsi.statement_id = bpi.statement_id AND o.is_test = true
         ))
         AND ($3::uuid IS NULL OR bpi.org_id = $3)
         AND ($4::timestamptz IS NULL OR bpi.created_at >= $4)
         AND ($5::timestamptz IS NULL OR bpi.created_at <= $5)`,
      [PAID_PAYMENT_STATES, q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]!;

  const grossByCurrency: Record<string, number> = {};
  const refundedByCurrency: Record<string, number> = {};
  const waivedByCurrency: Record<string, number> = {};
  const paymentFeesByCurrency: Record<string, number> = {};
  const revenueByPurpose: Record<string, Record<string, number>> = {};
  let unknownFeeCount = secondaryFeeRow.unknown_fee_intents;

  for (const r of legacyPay) {
    grossByCurrency[r.currency] = (grossByCurrency[r.currency] ?? 0) + Number(r.gross_cents);
    paymentFeesByCurrency[r.currency] = (paymentFeesByCurrency[r.currency] ?? 0) + Number(r.actual_fee_cents);
    unknownFeeCount += r.unknown_fee_count;
  }
  for (const r of legacyRef) {
    refundedByCurrency[r.currency] = (refundedByCurrency[r.currency] ?? 0) + Number(r.refunded_cents);
  }
  for (const r of unifiedRev) {
    grossByCurrency[r.currency] = (grossByCurrency[r.currency] ?? 0) + Number(r.paid_cents);
    refundedByCurrency[r.currency] = (refundedByCurrency[r.currency] ?? 0) + Number(r.refunded_cents);
    waivedByCurrency[r.currency] = (waivedByCurrency[r.currency] ?? 0) + Number(r.waived_cents);
    revenueByPurpose[r.purpose] = revenueByPurpose[r.purpose] ?? {};
    revenueByPurpose[r.purpose][r.currency] = (revenueByPurpose[r.purpose][r.currency] ?? 0) + Number(r.paid_cents);
  }

  const netByCurrency: Record<string, number> = {};
  for (const cur of new Set([...Object.keys(grossByCurrency), ...Object.keys(refundedByCurrency)])) {
    netByCurrency[cur] = (grossByCurrency[cur] ?? 0) - (refundedByCurrency[cur] ?? 0);
  }

  // 3. Actual Outbound Shipping Cost (CNY)
  const shipRow = (
    await db.query<{ actual_cny_cents: string; recorded_count: number; unknown_count: number }>(
      `SELECT
         coalesce(sum(d.actual_shipping_cost_cny_cents), 0)::text AS actual_cny_cents,
         count(*) FILTER (WHERE d.actual_shipping_cost_cny_cents IS NOT NULL)::int AS recorded_count,
         count(*) FILTER (WHERE d.actual_shipping_cost_cny_cents IS NULL)::int AS unknown_count
       FROM outbound_carton_dispatches d
       WHERE d.dispatch_state IN ('handed_over', 'in_transit', 'delivered', 'return_received')
         AND ($1::boolean OR NOT EXISTS (
           SELECT 1
           FROM dispatch_batch_items dbi
           JOIN order_line_item_links l ON l.item_id = dbi.item_id
           JOIN order_lines ol ON ol.id = l.order_line_id
           JOIN orders o ON o.id = ol.order_id
           WHERE dbi.batch_id = d.batch_id AND o.is_test = true
         ))
         AND ($2::uuid IS NULL OR d.org_id = $2)
         AND ($3::timestamptz IS NULL OR d.created_at >= $3)
         AND ($4::timestamptz IS NULL OR d.created_at <= $4)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]!;

  // 4. Actual Packing Material Cost (CNY) — NEVER fall back to customer sell price packing_material_cny_cents!
  //    Authoritative finance_cost_ledger_entries(packing_material) takes precedence FIRST to eliminate 2x double-counting
  //    with carton cost, and excludes test orders on both cartons and ledger entries.
  const packRow = (
    await db.query<{ actual_cny_cents: string; recorded_count: number; unknown_count: number }>(
      `WITH cartons AS (
         SELECT
           c.id,
           CASE
             WHEN EXISTS (
               SELECT 1 FROM finance_cost_ledger_entries fce
               WHERE fce.dispatch_batch_id = c.batch_id AND fce.cost_kind = 'packing_material' AND fce.currency = 'CNY' AND fce.cost_cents > 0
             ) THEN 0::bigint
             WHEN c.packing_material_cost_cny_cents > 0 THEN c.packing_material_cost_cny_cents::bigint
             ELSE NULL
           END AS resolved_cost_cny_cents
         FROM outbound_pick_pack_cartons c
         WHERE c.status IN ('sealed', 'handed_over', 'dispatched')
           AND ($1::boolean OR NOT EXISTS (
             SELECT 1
             FROM dispatch_batch_items dbi
             JOIN order_line_item_links l ON l.item_id = dbi.item_id
             JOIN order_lines ol ON ol.id = l.order_line_id
             JOIN orders o ON o.id = ol.order_id
             WHERE dbi.batch_id = c.batch_id AND o.is_test = true
           ))
           AND ($2::uuid IS NULL OR c.org_id = $2)
           AND ($3::timestamptz IS NULL OR c.created_at >= $3)
           AND ($4::timestamptz IS NULL OR c.created_at <= $4)
       ),
       ledger_pack AS (
         SELECT coalesce(sum(fce.cost_cents), 0)::bigint AS ledger_cny_cents
         FROM finance_cost_ledger_entries fce
         WHERE fce.cost_kind = 'packing_material'
           AND fce.currency = 'CNY'
           AND ($1::boolean OR (
             NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = fce.order_id AND o.is_test = true)
             AND NOT EXISTS (
               SELECT 1
               FROM dispatch_batch_items dbi
               JOIN order_line_item_links l ON l.item_id = dbi.item_id
               JOIN order_lines ol ON ol.id = l.order_line_id
               JOIN orders o ON o.id = ol.order_id
               WHERE dbi.batch_id = fce.dispatch_batch_id AND o.is_test = true
             )
           ))
           AND ($2::uuid IS NULL OR fce.org_id = $2)
           AND ($3::timestamptz IS NULL OR fce.created_at >= $3)
           AND ($4::timestamptz IS NULL OR fce.created_at <= $4)
       )
       SELECT
         (coalesce((SELECT sum(resolved_cost_cny_cents) FROM cartons), 0) + (SELECT ledger_cny_cents FROM ledger_pack))::text AS actual_cny_cents,
         (SELECT count(*) FILTER (WHERE resolved_cost_cny_cents IS NOT NULL)::int FROM cartons) AS recorded_count,
         (SELECT count(*) FILTER (WHERE resolved_cost_cny_cents IS NULL)::int FROM cartons) AS unknown_count`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]!;

  // 5. Real-clock Labor Time Events (completed/corrected, excluding estimated_baseline & test orders)
  const laborRow = (
    await db.query<{ total_seconds: string; event_count: number }>(
      `SELECT
         coalesce(sum(coalesce(l.effective_seconds, l.raw_elapsed_seconds, 0)), 0)::text AS total_seconds,
         count(*)::int AS event_count
       FROM labor_time_events l
       LEFT JOIN orders o ON o.id = l.order_id
       WHERE l.status IN ('completed', 'corrected')
         AND l.data_provenance <> 'estimated_baseline'
         AND ($1::boolean OR coalesce(o.is_test, false) = false)
         AND ($2::uuid IS NULL OR o.org_id = $2)
         AND ($3::timestamptz IS NULL OR l.started_at >= $3)
         AND ($4::timestamptz IS NULL OR l.started_at <= $4)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]!;

  // 6. AI Invocations Cost (real 025 enum 'unknown_pending', excludes environment='test' by default, scopes org_id!)
  const aiRows = (
    await db.query<{ currency: string; known_cents: string; known_count: number; unknown_count: number }>(
      `SELECT
         upper(coalesce(ai.currency, 'USD')) AS currency,
         coalesce(sum(ai.cost_cents) FILTER (WHERE ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending'), 0)::text AS known_cents,
         count(*) FILTER (WHERE ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending')::int AS known_count,
         count(*) FILTER (WHERE ai.cost_cents IS NULL OR ai.cost_status = 'unknown_pending')::int AS unknown_count
       FROM ai_invocations ai
       WHERE ($1::boolean OR ai.environment = 'production')
         AND ($2::uuid IS NULL OR (
           (ai.entity_type = 'order' AND EXISTS (SELECT 1 FROM orders o WHERE o.id::text = ai.entity_id::text AND o.org_id = $2))
           OR (ai.entity_type = 'ticket' AND EXISTS (SELECT 1 FROM tickets tk WHERE tk.id::text = ai.entity_id::text AND tk.org_id = $2))
           OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ai.actor_user_id AND m.org_id = $2)
         ))
         AND ($3::timestamptz IS NULL OR ai.created_at >= $3)
         AND ($4::timestamptz IS NULL OR ai.created_at <= $4)
       GROUP BY upper(coalesce(ai.currency, 'USD'))`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows;
  const aiCostByCurrency: Record<string, number> = {};
  let aiUnknownCount = 0;
  for (const r of aiRows) {
    aiCostByCurrency[r.currency] = (aiCostByCurrency[r.currency] ?? 0) + Number(r.known_cents);
    aiUnknownCount += r.unknown_count;
  }

  // 7. Notification Channel Cost Ledger (scopes org_id via recipient_user_id -> memberships!)
  const notifRows = (
    await db.query<{ currency: string; actual_cents: string; estimated_cents: string; unknown_count: number }>(
      `SELECT
         upper(nccl.currency) AS currency,
         coalesce(sum(nccl.amount_cents) FILTER (WHERE nccl.cost_basis = 'actual_provider_bill'), 0)::text AS actual_cents,
         coalesce(sum(nccl.amount_cents) FILTER (WHERE nccl.cost_basis = 'estimated_rate'), 0)::text AS estimated_cents,
         count(*) FILTER (WHERE nccl.cost_basis = 'unknown')::int AS unknown_count
       FROM notification_channel_cost_ledger nccl
       JOIN notification_channel_deliveries ncd ON ncd.id = nccl.channel_delivery_id
       WHERE ($1::boolean OR nccl.is_test = false)
         AND ($2::uuid IS NULL OR EXISTS (
           SELECT 1 FROM memberships m WHERE m.user_id = ncd.recipient_user_id AND m.org_id = $2
         ))
         AND ($3::timestamptz IS NULL OR nccl.recorded_at >= $3)
         AND ($4::timestamptz IS NULL OR nccl.recorded_at <= $4)
       GROUP BY upper(nccl.currency)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows;
  const notifActualByCurrency: Record<string, number> = {};
  const notifEstimatedByCurrency: Record<string, number> = {};
  let notifUnknownCount = 0;
  for (const r of notifRows) {
    notifActualByCurrency[r.currency] = (notifActualByCurrency[r.currency] ?? 0) + Number(r.actual_cents);
    notifEstimatedByCurrency[r.currency] = (notifEstimatedByCurrency[r.currency] ?? 0) + Number(r.estimated_cents);
    notifUnknownCount += r.unknown_count;
  }

  // 8. Physical Storage Bytes & Cost Accounting (deduplicated!)
  const storageAccounting = await getPhysicalStorageAccounting(db, q.org_id ?? null, true);

  // 9. Published Cost Model & Explicit FX Provenance
  const costModel = (
    await db.query<{
      id: string;
      code: string;
      currency: string;
      labor_hourly_rate_cents: number;
      warehouse_fixed_monthly_cents: number;
      expected_monthly_orders: number;
      fx_cny_per_usd: string;
      fx_source: string;
      data_source: string;
    }>(
      `SELECT id, code, upper(currency) AS currency, labor_hourly_rate_cents, warehouse_fixed_monthly_cents,
              expected_monthly_orders, fx_cny_per_usd::text, fx_source, data_source
       FROM cost_models
       WHERE status = 'published'
       ORDER BY published_at DESC NULLS LAST
       LIMIT 1`,
    )
  ).rows[0] ?? null;

  const laborSeconds = Number(laborRow.total_seconds);
  const estimatedLaborCents =
    costModel && laborSeconds > 0
      ? Math.round((laborSeconds / 3600) * costModel.labor_hourly_rate_cents)
      : costModel
        ? 0
        : null;

  const activeOrderCount = (
    await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM orders
       WHERE ($1::boolean OR is_test = false)
         AND state <> 'cancelled'
         AND ($2::uuid IS NULL OR org_id = $2)
         AND ($3::timestamptz IS NULL OR created_at >= $3)
         AND ($4::timestamptz IS NULL OR created_at <= $4)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]?.cnt ?? 0;

  const fixedOverheadAllocatedCents = costModel
    ? Math.round((costModel.warehouse_fixed_monthly_cents / Math.max(1, costModel.expected_monthly_orders)) * activeOrderCount)
    : null;

  const fxCnyPerUsd = costModel ? Number(costModel.fx_cny_per_usd) : null;
  const actualShippingCnyCents = Number(shipRow.actual_cny_cents);
  const actualPackingCnyCents = Number(packRow.actual_cny_cents);

  // Convert EVERY dimension explicitly to USD and detect missing FX or unsupported currency across ALL maps!
  const netConv = convertCurrencyMapToUsd(netByCurrency, fxCnyPerUsd);
  const feeConv = convertCurrencyMapToUsd(paymentFeesByCurrency, fxCnyPerUsd);
  const shipConv = convertSingleAmountToUsd(actualShippingCnyCents, "CNY", fxCnyPerUsd);
  const packConv = convertSingleAmountToUsd(actualPackingCnyCents, "CNY", fxCnyPerUsd);
  const aiConv = convertCurrencyMapToUsd(aiCostByCurrency, fxCnyPerUsd);
  const notifActConv = convertCurrencyMapToUsd(notifActualByCurrency, fxCnyPerUsd);
  const notifEstConv = convertCurrencyMapToUsd(notifEstimatedByCurrency, fxCnyPerUsd);
  const laborConv = convertSingleAmountToUsd(estimatedLaborCents, costModel?.currency ?? null, fxCnyPerUsd);
  const fixedConv = convertSingleAmountToUsd(fixedOverheadAllocatedCents, costModel?.currency ?? null, fxCnyPerUsd);
  const storageEst = storageAccounting.cost_estimate as {
    cost_basis?: string;
    currency?: string | null;
    estimated_monthly_storage_cents?: number | null;
  };
  const storageConv = convertSingleAmountToUsd(
    storageEst.estimated_monthly_storage_cents ?? null,
    storageEst.currency ?? null,
    fxCnyPerUsd,
  );

  const anyMissingFx =
    netConv.missingFx ||
    feeConv.missingFx ||
    shipConv.missingFx ||
    packConv.missingFx ||
    aiConv.missingFx ||
    notifActConv.missingFx ||
    notifEstConv.missingFx ||
    laborConv.missingFx ||
    fixedConv.missingFx ||
    storageConv.missingFx;

  const hasUnknownCosts =
    unknownFeeCount > 0 ||
    shipRow.unknown_count > 0 ||
    packRow.unknown_count > 0 ||
    aiUnknownCount > 0 ||
    notifUnknownCount > 0 ||
    (laborSeconds > 0 && estimatedLaborCents === null) ||
    storageEst.cost_basis === "unknown" ||
    anyMissingFx;

  let consolidatedContributionUsdCents: number | null = null;
  let consolidatedOperatingProfitUsdCents: number | null = null;
  if (!hasUnknownCosts) {
    const directVarUsd =
      feeConv.usdCents +
      (shipConv.usdCents ?? 0) +
      (packConv.usdCents ?? 0) +
      (laborConv.usdCents ?? 0) +
      aiConv.usdCents +
      notifActConv.usdCents +
      notifEstConv.usdCents +
      (storageConv.usdCents ?? 0);
    consolidatedContributionUsdCents = netConv.usdCents - directVarUsd;
    consolidatedOperatingProfitUsdCents =
      fixedConv.usdCents !== null ? consolidatedContributionUsdCents - fixedConv.usdCents : null;
  }

  return {
    period: { from: q.from ?? null, to: q.to ?? null, include_test: q.include_test },
    test_orders_excluded_count: q.include_test ? 0 : testCount,
    active_orders_count: activeOrderCount,
    fx: {
      cny_per_usd: fxCnyPerUsd,
      fx_source: costModel?.fx_source ?? "unknown",
      cost_model_code: costModel?.code ?? null,
      missing_fx_for_non_usd: anyMissingFx,
    },
    revenue: {
      gross_by_currency: grossByCurrency,
      refunds_by_currency: refundedByCurrency,
      waived_by_currency: waivedByCurrency,
      net_by_currency: netByCurrency,
      by_purpose: revenueByPurpose,
    },
    direct_variable_costs: {
      payment_fees: {
        cost_basis: unknownFeeCount > 0 ? "partial_unknown" : "actual",
        known_by_currency: paymentFeesByCurrency,
        unknown_payment_count: unknownFeeCount,
      },
      outbound_shipping_cny: {
        cost_basis: shipRow.unknown_count > 0 ? "partial_unknown" : shipRow.recorded_count > 0 ? "actual" : "none",
        actual_cny_cents: actualShippingCnyCents,
        recorded_cartons: shipRow.recorded_count,
        unknown_cartons: shipRow.unknown_count,
      },
      packing_materials_cny: {
        cost_basis: packRow.unknown_count > 0 ? "partial_unknown" : packRow.recorded_count > 0 ? "actual" : "none",
        actual_cny_cents: actualPackingCnyCents,
        recorded_cartons: packRow.recorded_count,
        unknown_cartons: packRow.unknown_count,
      },
      labor: {
        cost_basis:
          laborSeconds === 0
            ? "none"
            : costModel
              ? "estimated_from_published_cost_model"
              : "unknown",
        measured_seconds: laborSeconds,
        event_count: laborRow.event_count,
        currency: costModel?.currency ?? null,
        estimated_cost_cents: estimatedLaborCents,
        estimated_cost_usd_cents: laborConv.usdCents,
      },
      ai_services: {
        cost_basis: aiUnknownCount > 0 ? "partial_unknown" : "actual_or_rated",
        known_by_currency: aiCostByCurrency,
        unknown_invocation_count: aiUnknownCount,
      },
      notifications: {
        cost_basis: notifUnknownCount > 0 ? "partial_unknown" : "actual_or_estimated",
        actual_by_currency: notifActualByCurrency,
        estimated_by_currency: notifEstimatedByCurrency,
        unknown_delivery_count: notifUnknownCount,
      },
      physical_storage: storageAccounting,
    },
    fixed_overhead_allocation: {
      cost_basis: costModel ? "estimated_fixed_allocation" : "unknown",
      currency: costModel?.currency ?? null,
      allocated_cents: fixedOverheadAllocatedCents,
      allocated_usd_cents: fixedConv.usdCents,
    },
    profitability: {
      status: hasUnknownCosts
        ? "incomplete_unknown_costs"
        : costModel?.data_source === "field_calibrated"
          ? "verified_complete"
          : "estimated_partial",
      has_unknown_costs: hasUnknownCosts,
      contribution_margin_usd_cents: consolidatedContributionUsdCents,
      operating_profit_usd_cents: consolidatedOperatingProfitUsdCents,
      commercial_approval_owner: "TASK-197B",
    },
  };
}

/** PAGE-M08 / GET /staff/admin/finance/orders: Order-level revenue, cost, labor & contribution ledger (zero double-counting). */
export async function getAdminFinanceOrders(db: DB, actor: Actor, rawQuery: unknown = {}) {
  await assertFinanceProfitAccess(db, actor);
  const q = analyticsQuerySchema.parse(rawQuery ?? {});
  const fromTs = q.from ? `${q.from}T00:00:00.000Z` : null;
  const toTs = q.to ? `${q.to}T23:59:59.999Z` : null;

  const costModel = (
    await db.query<{ currency: string; labor_hourly_rate_cents: number; fx_cny_per_usd: string; fx_source: string; code: string }>(
      `SELECT upper(currency) AS currency, labor_hourly_rate_cents, fx_cny_per_usd::text, fx_source, code
       FROM cost_models WHERE status = 'published' ORDER BY published_at DESC NULLS LAST LIMIT 1`,
    )
  ).rows[0] ?? null;
  const fx = costModel ? Number(costModel.fx_cny_per_usd) : null;

  const rows = (
    await db.query<{
      order_id: string;
      public_no: string;
      state: string;
      is_test: boolean;
      org_id: string;
      created_at: Date;
      legacy_paid_usd: string;
      legacy_paid_cny: string;
      legacy_refunded_usd: string;
      legacy_refunded_cny: string;
      legacy_fee_usd: string;
      legacy_unknown_fee: number;
      unified_paid_usd: string;
      unified_paid_cny: string;
      unified_refunded_usd: string;
      unified_refunded_cny: string;
      secondary_unknown_fee: number;
      labor_seconds: string;
      actual_shipping_cny: string;
      unknown_shipping_count: number;
      actual_packing_cny: string;
      unknown_packing_count: number;
      ai_cost_usd: string;
      ai_cost_cny: string;
      ai_unknown: number;
    }>(
      `SELECT
         o.id AS order_id, o.public_no, o.state, o.is_test, o.org_id, o.created_at,
         coalesce((
           SELECT sum(round(coalesce(p.received_amount_cents, p.amount_cents) * oc.share_ratio))::bigint
           FROM (
             SELECT ci.id,
                    CASE
                      WHEN iq.order_id = o.id THEN 1.0::numeric
                      ELSE least(1.0::numeric, coalesce(ca.alloc_sum, 0)::numeric / nullif(ci.amount_cents, 0))
                    END AS share_ratio
             FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id AND iq.order_id = o.id
             LEFT JOIN (
               SELECT charge_id, sum(amount_cents) AS alloc_sum FROM charge_allocations WHERE order_id = o.id GROUP BY charge_id
             ) ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.charge_id IS NOT NULL
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND p.state = ANY($6::text[]) AND upper(p.currency) = 'USD'
         ), 0)::text AS legacy_paid_usd,
         coalesce((
           SELECT sum(round(coalesce(p.received_amount_cents, p.amount_cents) * oc.share_ratio))::bigint
           FROM (
             SELECT ci.id,
                    CASE
                      WHEN iq.order_id = o.id THEN 1.0::numeric
                      ELSE least(1.0::numeric, coalesce(ca.alloc_sum, 0)::numeric / nullif(ci.amount_cents, 0))
                    END AS share_ratio
             FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id AND iq.order_id = o.id
             LEFT JOIN (
               SELECT charge_id, sum(amount_cents) AS alloc_sum FROM charge_allocations WHERE order_id = o.id GROUP BY charge_id
             ) ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.charge_id IS NOT NULL
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND p.state = ANY($6::text[]) AND upper(p.currency) = 'CNY'
         ), 0)::text AS legacy_paid_cny,
         coalesce((
           SELECT sum(round(r.amount_cents * oc.share_ratio))::bigint
           FROM (
             SELECT ci.id,
                    CASE
                      WHEN iq.order_id = o.id THEN 1.0::numeric
                      ELSE least(1.0::numeric, coalesce(ca.alloc_sum, 0)::numeric / nullif(ci.amount_cents, 0))
                    END AS share_ratio
             FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id AND iq.order_id = o.id
             LEFT JOIN (
               SELECT charge_id, sum(amount_cents) AS alloc_sum FROM charge_allocations WHERE order_id = o.id GROUP BY charge_id
             ) ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.charge_id IS NOT NULL
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND upper(p.currency) = 'USD'
           JOIN refunds r ON r.payment_id = p.id AND r.state = 'succeeded'
         ), 0)::text AS legacy_refunded_usd,
         coalesce((
           SELECT sum(round(r.amount_cents * oc.share_ratio))::bigint
           FROM (
             SELECT ci.id,
                    CASE
                      WHEN iq.order_id = o.id THEN 1.0::numeric
                      ELSE least(1.0::numeric, coalesce(ca.alloc_sum, 0)::numeric / nullif(ci.amount_cents, 0))
                    END AS share_ratio
             FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id AND iq.order_id = o.id
             LEFT JOIN (
               SELECT charge_id, sum(amount_cents) AS alloc_sum FROM charge_allocations WHERE order_id = o.id GROUP BY charge_id
             ) ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.charge_id IS NOT NULL
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND upper(p.currency) = 'CNY'
           JOIN refunds r ON r.payment_id = p.id AND r.state = 'succeeded'
         ), 0)::text AS legacy_refunded_cny,
         coalesce((
           SELECT sum(round(
             CASE
               WHEN ps.fee_minor IS NOT NULL AND upper(ps.currency) = 'USD' THEN ps.fee_minor::numeric
               WHEN ps.fee_minor IS NOT NULL AND ps.exchange_rate IS NOT NULL AND ps.exchange_rate > 0 AND upper(p.currency) = 'USD' THEN (ps.fee_minor / ps.exchange_rate)::numeric
               WHEN p.provider = 'paypal_manual' AND p.verified_at IS NOT NULL AND upper(p.currency) = 'USD' THEN p.fee_amount_cents::numeric
               ELSE 0::numeric
             END * oc.share_ratio
           ))::bigint
           FROM (
             SELECT ci.id,
                    CASE
                      WHEN iq.order_id = o.id THEN 1.0::numeric
                      ELSE least(1.0::numeric, coalesce(ca.alloc_sum, 0)::numeric / nullif(ci.amount_cents, 0))
                    END AS share_ratio
             FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id AND iq.order_id = o.id
             LEFT JOIN (
               SELECT charge_id, sum(amount_cents) AS alloc_sum FROM charge_allocations WHERE order_id = o.id GROUP BY charge_id
             ) ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.charge_id IS NOT NULL
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND p.state = ANY($6::text[])
           LEFT JOIN LATERAL (
             SELECT ps0.fee_minor, ps0.currency, ps0.exchange_rate FROM payment_settlements ps0 WHERE ps0.payment_id = p.id ORDER BY ps0.settled_at DESC NULLS LAST LIMIT 1
           ) ps ON true
         ), 0)::text AS legacy_fee_usd,
         coalesce((
           SELECT count(*)::int
           FROM (
             SELECT DISTINCT ci.id FROM charge_items ci
             LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id
             LEFT JOIN charge_allocations ca ON ca.charge_id = ci.id
             WHERE iq.order_id = o.id OR ca.order_id = o.id
           ) oc
           JOIN payments p ON p.charge_item_id = oc.id AND p.state = ANY($6::text[])
           LEFT JOIN LATERAL (
             SELECT ps0.fee_minor, ps0.currency, ps0.exchange_rate FROM payment_settlements ps0 WHERE ps0.payment_id = p.id ORDER BY ps0.settled_at DESC NULLS LAST LIMIT 1
           ) ps ON true
           WHERE NOT (
             (ps.fee_minor IS NOT NULL AND (upper(ps.currency) = upper(p.currency) OR (ps.exchange_rate IS NOT NULL AND ps.exchange_rate > 0)))
             OR (p.provider = 'paypal_manual' AND p.verified_at IS NOT NULL AND p.fee_amount_cents IS NOT NULL)
             OR p.provider = 'demo'
           )
         ), 0) AS legacy_unknown_fee,
         coalesce((
           SELECT sum(ro.paid_cents) FROM receivable_obligations ro
           WHERE ro.order_id = o.id AND ro.voided_at IS NULL AND upper(ro.currency) = 'USD' AND ro.state NOT IN ('cancelled','superseded')
         ), 0)::text AS unified_paid_usd,
         coalesce((
           SELECT sum(ro.paid_cents) FROM receivable_obligations ro
           WHERE ro.order_id = o.id AND ro.voided_at IS NULL AND upper(ro.currency) = 'CNY' AND ro.state NOT IN ('cancelled','superseded')
         ), 0)::text AS unified_paid_cny,
         coalesce((
           SELECT sum(ro.refunded_cents) FROM receivable_obligations ro
           WHERE ro.order_id = o.id AND ro.voided_at IS NULL AND upper(ro.currency) = 'USD' AND ro.state NOT IN ('cancelled','superseded')
         ), 0)::text AS unified_refunded_usd,
         coalesce((
           SELECT sum(ro.refunded_cents) FROM receivable_obligations ro
           WHERE ro.order_id = o.id AND ro.voided_at IS NULL AND upper(ro.currency) = 'CNY' AND ro.state NOT IN ('cancelled','superseded')
         ), 0)::text AS unified_refunded_cny,
         coalesce((
           SELECT count(DISTINCT bpi.id)::int
           FROM billing_payment_allocations bpa
           JOIN receivable_obligations ro ON ro.id = bpa.obligation_id
           JOIN billing_payment_intents bpi ON bpi.id = bpa.payment_intent_id
           WHERE ro.order_id = o.id AND bpi.state = ANY($6::text[])
         ), 0) AS secondary_unknown_fee,
         coalesce((
           SELECT sum(coalesce(l.effective_seconds, l.raw_elapsed_seconds, 0))
           FROM labor_time_events l
           WHERE l.order_id = o.id AND l.status IN ('completed','corrected') AND l.data_provenance <> 'estimated_baseline'
         ), 0)::text AS labor_seconds,
         coalesce((
           SELECT sum(round(d.actual_shipping_cost_cny_cents * ob.batch_share))::bigint
           FROM (
             SELECT dbi.batch_id,
                    count(DISTINCT CASE WHEN ol.order_id = o.id THEN dbi.item_id END)::numeric
                    / nullif(count(DISTINCT dbi.item_id), 0) AS batch_share
             FROM dispatch_batch_items dbi
             LEFT JOIN order_line_item_links l ON l.item_id = dbi.item_id AND l.unlinked_at IS NULL
             LEFT JOIN order_lines ol ON ol.id = l.order_line_id
             WHERE dbi.batch_id IN (
               SELECT DISTINCT dbi2.batch_id
               FROM order_lines ol2
               JOIN order_line_item_links l2 ON l2.order_line_id = ol2.id AND l2.unlinked_at IS NULL
               JOIN dispatch_batch_items dbi2 ON dbi2.item_id = l2.item_id
               WHERE ol2.order_id = o.id
             )
             GROUP BY dbi.batch_id
           ) ob
           JOIN outbound_carton_dispatches d ON d.batch_id = ob.batch_id
           WHERE d.dispatch_state IN ('handed_over','in_transit','delivered','return_received')
             AND d.actual_shipping_cost_cny_cents IS NOT NULL
         ), 0)::text AS actual_shipping_cny,
         coalesce((
           SELECT count(*)::int
           FROM (
             SELECT DISTINCT dbi.batch_id
             FROM order_lines ol
             JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
             JOIN dispatch_batch_items dbi ON dbi.item_id = l.item_id
             WHERE ol.order_id = o.id
           ) ob
           JOIN outbound_carton_dispatches d ON d.batch_id = ob.batch_id
           WHERE d.dispatch_state IN ('handed_over','in_transit','delivered','return_received')
             AND d.actual_shipping_cost_cny_cents IS NULL
         ), 0) AS unknown_shipping_count,
         coalesce((
           SELECT sum(round(c.packing_material_cost_cny_cents * ob.batch_share))::bigint
           FROM (
             SELECT dbi.batch_id,
                    count(DISTINCT CASE WHEN ol.order_id = o.id THEN dbi.item_id END)::numeric
                    / nullif(count(DISTINCT dbi.item_id), 0) AS batch_share
             FROM dispatch_batch_items dbi
             LEFT JOIN order_line_item_links l ON l.item_id = dbi.item_id AND l.unlinked_at IS NULL
             LEFT JOIN order_lines ol ON ol.id = l.order_line_id
             WHERE dbi.batch_id IN (
               SELECT DISTINCT dbi2.batch_id
               FROM order_lines ol2
               JOIN order_line_item_links l2 ON l2.order_line_id = ol2.id AND l2.unlinked_at IS NULL
               JOIN dispatch_batch_items dbi2 ON dbi2.item_id = l2.item_id
               WHERE ol2.order_id = o.id
             )
             GROUP BY dbi.batch_id
           ) ob
           JOIN outbound_pick_pack_cartons c ON c.batch_id = ob.batch_id
           WHERE c.status IN ('sealed','handed_over','dispatched')
             AND c.packing_material_cost_cny_cents > 0
         ), 0)::text AS actual_packing_cny,
         coalesce((
           SELECT count(*)::int
           FROM (
             SELECT DISTINCT dbi.batch_id
             FROM order_lines ol
             JOIN order_line_item_links l ON l.order_line_id = ol.id AND l.unlinked_at IS NULL
             JOIN dispatch_batch_items dbi ON dbi.item_id = l.item_id
             WHERE ol.order_id = o.id
           ) ob
           JOIN outbound_pick_pack_cartons c ON c.batch_id = ob.batch_id
           WHERE c.status IN ('sealed','handed_over','dispatched')
             AND c.packing_material_cost_cny_cents <= 0
         ), 0) AS unknown_packing_count,
         coalesce((
           SELECT sum(ai.cost_cents) FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND upper(coalesce(ai.currency, 'USD')) = 'USD'
             AND ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending'
         ), 0)::text AS ai_cost_usd,
         coalesce((
           SELECT sum(ai.cost_cents) FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND upper(coalesce(ai.currency, 'USD')) = 'CNY'
             AND ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending'
         ), 0)::text AS ai_cost_cny,
         coalesce((
           SELECT count(*)::int FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND (ai.cost_cents IS NULL OR ai.cost_status = 'unknown_pending' OR upper(coalesce(ai.currency, 'USD')) NOT IN ('USD', 'CNY'))
         ), 0) AS ai_unknown
       FROM orders o
       WHERE ($1::boolean OR o.is_test = false)
         AND ($2::uuid IS NULL OR o.org_id = $2)
         AND ($3::timestamptz IS NULL OR o.created_at >= $3)
         AND ($4::timestamptz IS NULL OR o.created_at <= $4)
       ORDER BY o.created_at DESC
       LIMIT $5`,
      [q.include_test, q.org_id ?? null, fromTs, toTs, q.limit, PAID_PAYMENT_STATES],
    )
  ).rows;

  const orders = rows.map((r) => {
    const grossUsd = Number(r.legacy_paid_usd) + Number(r.unified_paid_usd);
    const refundedUsd = Number(r.legacy_refunded_usd) + Number(r.unified_refunded_usd);
    const netUsd = grossUsd - refundedUsd;
    const grossCny = Number(r.legacy_paid_cny) + Number(r.unified_paid_cny);
    const refundedCny = Number(r.legacy_refunded_cny) + Number(r.unified_refunded_cny);
    const netCny = grossCny - refundedCny;

    const laborSec = Number(r.labor_seconds);
    const rawLaborCents = costModel ? Math.round((laborSec / 3600) * costModel.labor_hourly_rate_cents) : null;
    const laborConv = convertSingleAmountToUsd(rawLaborCents, costModel?.currency ?? null, fx);

    const feeUsd = r.legacy_unknown_fee > 0 || r.secondary_unknown_fee > 0 ? null : Number(r.legacy_fee_usd);
    const shipCny = r.unknown_shipping_count > 0 ? null : Number(r.actual_shipping_cny);
    const packCny = r.unknown_packing_count > 0 ? null : Number(r.actual_packing_cny);
    const aiCnyConv = convertSingleAmountToUsd(Number(r.ai_cost_cny), "CNY", fx);
    const shipUsdConv = convertSingleAmountToUsd(shipCny, "CNY", fx);
    const packUsdConv = convertSingleAmountToUsd(packCny, "CNY", fx);
    const netCnyConv = convertSingleAmountToUsd(netCny, "CNY", fx);
    const aiUsd =
      r.ai_unknown > 0 || aiCnyConv.missingFx ? null : Number(r.ai_cost_usd) + (aiCnyConv.usdCents ?? 0);

    const hasUnknown =
      (laborSec > 0 && laborConv.usdCents === null) ||
      laborConv.missingFx ||
      feeUsd === null ||
      shipCny === null ||
      shipUsdConv.missingFx ||
      packCny === null ||
      packUsdConv.missingFx ||
      aiUsd === null ||
      netCnyConv.missingFx;

    const contributionUsd = hasUnknown
      ? null
      : netUsd +
        (netCnyConv.usdCents ?? 0) -
        (feeUsd ?? 0) -
        (laborConv.usdCents ?? 0) -
        (shipUsdConv.usdCents ?? 0) -
        (packUsdConv.usdCents ?? 0) -
        (aiUsd ?? 0);

    return {
      order_id: r.order_id,
      public_no: r.public_no,
      state: r.state,
      is_test: r.is_test,
      created_at: r.created_at.toISOString(),
      gross_usd_cents: grossUsd,
      refunded_usd_cents: refundedUsd,
      net_usd_cents: netUsd,
      gross_cny_cents: grossCny,
      refunded_cny_cents: refundedCny,
      net_cny_cents: netCny,
      payment_fee_usd_cents: feeUsd,
      labor_seconds: laborSec,
      estimated_labor_usd_cents: laborConv.usdCents,
      actual_shipping_cny_cents: shipCny,
      actual_packing_cny_cents: packCny,
      ai_cost_usd_cents: aiUsd,
      cost_completeness: hasUnknown ? "unknown" : laborSec > 0 ? "estimated" : "complete",
      contribution_usd_cents: contributionUsd,
    };
  });

  return {
    orders,
    fx_cny_per_usd: fx,
    fx_source: costModel?.fx_source ?? "unknown",
    cost_model_code: costModel?.code ?? null,
    include_test: q.include_test,
  };
}

function csvSafeCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export async function exportAdminFinanceOrdersCsv(
  db: DB,
  actor: Actor,
  sessionHash: string,
  rawQuery: unknown = {},
) {
  const eff = await assertFinanceProfitAccess(db, actor);
  guard(
    eff.permissions.includes("finance.export"),
    "FORBIDDEN",
    "Missing effective finance.export permission.",
    403,
  );
  await requireStaffMfa(db, actor, sessionHash, 15);

  const data = await getAdminFinanceOrders(db, actor, rawQuery);
  const header = [
    "public_no",
    "state",
    "is_test",
    "created_at",
    "gross_usd_cents",
    "refunded_usd_cents",
    "net_usd_cents",
    "net_cny_cents",
    "payment_fee_usd_cents",
    "labor_seconds",
    "estimated_labor_usd_cents",
    "actual_shipping_cny_cents",
    "actual_packing_cny_cents",
    "ai_cost_usd_cents",
    "cost_completeness",
    "contribution_usd_cents",
  ];
  const lines = [
    header.join(","),
    ...data.orders.map((o) =>
      [
        o.public_no,
        o.state,
        o.is_test,
        o.created_at,
        o.gross_usd_cents,
        o.refunded_usd_cents,
        o.net_usd_cents,
        o.net_cny_cents,
        o.payment_fee_usd_cents ?? "UNKNOWN",
        o.labor_seconds,
        o.estimated_labor_usd_cents ?? "UNKNOWN",
        o.actual_shipping_cny_cents ?? "UNKNOWN",
        o.actual_packing_cny_cents ?? "UNKNOWN",
        o.ai_cost_usd_cents ?? "UNKNOWN",
        o.cost_completeness,
        o.contribution_usd_cents ?? "UNKNOWN",
      ]
        .map(csvSafeCell)
        .join(","),
    ),
  ];

  await audit(db, actor, "export_admin_finance_orders_csv", "finance_orders_export", uuid(), {
    row_count: data.orders.length,
    include_test: data.include_test,
  });

  return lines.join("\n") + "\n";
}

/** RUX10: Pre-publication tariff & cost preflight check (draft-only, never auto-publishes pricing). */
export async function runProfitPreflightRux10(db: DB, actor: Actor, rawInput: unknown) {
  await assertFinanceProfitAccess(db, actor);
  const input = preflightRux10Schema.parse(rawInput ?? {});

  const costModel = input.cost_model_id
    ? (
        await db.query<{
          id: string;
          code: string;
          currency: string;
          labor_hourly_rate_cents: number;
          barcode_label_per_item_cents: number;
          packaging_consumable_per_item_cents: number;
          camera_lighting_per_item_cents: number;
          payment_fixed_fee_cents: number;
          payment_fee_rate_bps: number;
          fx_cny_per_usd: string;
          fx_source: string;
        }>(
          `SELECT id, code, upper(currency) AS currency, labor_hourly_rate_cents, barcode_label_per_item_cents,
                  packaging_consumable_per_item_cents, camera_lighting_per_item_cents,
                  payment_fixed_fee_cents, payment_fee_rate_bps, fx_cny_per_usd::text, fx_source
           FROM cost_models WHERE id = $1`,
          [input.cost_model_id],
        )
      ).rows[0] ?? null
    : (
        await db.query<{
          id: string;
          code: string;
          currency: string;
          labor_hourly_rate_cents: number;
          barcode_label_per_item_cents: number;
          packaging_consumable_per_item_cents: number;
          camera_lighting_per_item_cents: number;
          payment_fixed_fee_cents: number;
          payment_fee_rate_bps: number;
          fx_cny_per_usd: string;
          fx_source: string;
        }>(
          `SELECT id, code, upper(currency) AS currency, labor_hourly_rate_cents, barcode_label_per_item_cents,
                  packaging_consumable_per_item_cents, camera_lighting_per_item_cents,
                  payment_fixed_fee_cents, payment_fee_rate_bps, fx_cny_per_usd::text, fx_source
           FROM cost_models WHERE status = 'published' ORDER BY published_at DESC NULLS LAST LIMIT 1`,
        )
      ).rows[0] ?? null;

  if (input.cost_model_id) {
    guard(costModel, "NOT_FOUND", "Specified cost_model_id was not found.", 404);
  }

  const seenCodes = new Set<string>();
  const duplicateCodes: string[] = [];
  for (const mod of input.addon_modules) {
    const norm = mod.code.trim().toLowerCase();
    if (seenCodes.has(norm)) duplicateCodes.push(mod.code);
    seenCodes.add(norm);
  }
  const duplicateChargeDetected = duplicateCodes.length > 0;
  const addonPriceSum = input.addon_modules.reduce((acc, m) => acc + m.price_cents, 0);
  const addonMinutesSum = input.addon_modules.reduce((acc, m) => acc + m.extra_minutes, 0);

  let unknownCostItemsCount = 0;
  let negativeMarginDetected = false;

  const fx = costModel ? Number(costModel.fx_cny_per_usd) : null;
  const cmCurrency = costModel?.currency ?? null;
  const canConvertCostModelToUsd =
    costModel !== null && (cmCurrency === "USD" || (cmCurrency === "CNY" && fx !== null && fx > 0));
  const toUsd = (cents: number) =>
    cmCurrency === "CNY" && fx && fx > 0 ? Math.round(cents / fx) : cents;

  const evalScenario = (
    name: string,
    billedUnits: number,
    declaredUnits: number,
    grossRevenueCents: number,
    totalInspectionMinutes: number,
  ) => {
    const uninspectedUnits = Math.max(0, declaredUnits - billedUnits);
    if (!costModel || !canConvertCostModelToUsd) {
      unknownCostItemsCount += 1;
      return {
        scenario: name,
        declared_units: declaredUnits,
        billed_inspected_units: billedUnits,
        uninspected_units_count: uninspectedUnits,
        uninspected_units_charged_cents: 0,
        uninspected_handling_cost_cents: null,
        gross_revenue_cents: grossRevenueCents,
        direct_cost_cents: null,
        contribution_cents: null,
        cost_basis: "unknown",
      };
    }
    const hourlyUsd = toUsd(costModel.labor_hourly_rate_cents);
    const labelUsd = toUsd(costModel.barcode_label_per_item_cents);
    const pkgUsd = toUsd(costModel.packaging_consumable_per_item_cents);
    const camUsd = toUsd(costModel.camera_lighting_per_item_cents);
    const fixedPayUsd = toUsd(costModel.payment_fixed_fee_cents);

    const laborCents = Math.round((totalInspectionMinutes / 60) * hourlyUsd);
    const consumablesCents = billedUnits * (labelUsd + pkgUsd + camUsd);
    // Explicitly account for receiving/custody handling on uninspected units (~2 min + label/packaging per unit)
    const uninspectedHandlingCostCents =
      uninspectedUnits > 0
        ? Math.round(((uninspectedUnits * 2) / 60) * hourlyUsd) + uninspectedUnits * (labelUsd + pkgUsd)
        : 0;
    const paymentFeeCents =
      fixedPayUsd + Math.round((grossRevenueCents * costModel.payment_fee_rate_bps) / 10000);
    const directCostCents = laborCents + consumablesCents + uninspectedHandlingCostCents + paymentFeeCents;
    const contributionCents = grossRevenueCents - directCostCents;
    if (contributionCents < 0) negativeMarginDetected = true;
    return {
      scenario: name,
      declared_units: declaredUnits,
      billed_inspected_units: billedUnits,
      uninspected_units_count: uninspectedUnits,
      uninspected_units_charged_cents: 0,
      uninspected_handling_cost_cents: uninspectedHandlingCostCents,
      gross_revenue_cents: grossRevenueCents,
      labor_cost_cents: laborCents,
      consumables_cost_cents: consumablesCents,
      payment_fee_cents: paymentFeeCents,
      direct_cost_cents: directCostCents,
      contribution_cents: contributionCents,
      cost_basis: "published_cost_model",
    };
  };

  // Consistent order-level addon scaling across 1-unit, 3-unit compare, and 10-unit orders!
  const scenarios = [
    evalScenario(
      "min_1_unit_order",
      1,
      1,
      input.standard_unit_price_cents + addonPriceSum,
      input.base_minutes_per_unit * 1 + addonMinutesSum,
    ),
    evalScenario(
      "compare_3_units_bundle",
      3,
      3,
      input.compare_3_bundle_price_cents + addonPriceSum,
      input.base_minutes_per_unit * 3 + addonMinutesSum,
    ),
    evalScenario(
      "standard_10_units_order",
      10,
      10,
      input.standard_unit_price_cents * 10 + addonPriceSum,
      input.base_minutes_per_unit * 10 + addonMinutesSum,
    ),
    evalScenario(
      "partial_uninspected_batch",
      input.partial_batch_inspected_qty,
      input.partial_batch_declared_qty,
      input.standard_unit_price_cents * input.partial_batch_inspected_qty,
      input.base_minutes_per_unit * input.partial_batch_inspected_qty,
    ),
    {
      scenario: "addon_module_duplicate_charge_guard",
      duplicate_charge_detected: duplicateChargeDetected,
      duplicate_module_codes: duplicateCodes,
      checked_modules: input.addon_modules.length,
    },
  ];

  const verdict = duplicateChargeDetected
    ? "BLOCK_DUPLICATE_CHARGE"
    : unknownCostItemsCount > 0
      ? "INCOMPLETE_UNKNOWN_COSTS"
      : negativeMarginDetected
        ? "BLOCK_NEGATIVE_MARGIN"
        : "PASS_PREFLIGHT_DRAFT_ONLY";

  const run = await one<Record<string, unknown>>(
    db,
    `INSERT INTO profit_preflight_rux10_runs (
       id, run_code, cost_model_id, pricing_version_ref, currency, fx_cny_per_usd, fx_source,
       scenarios_json, duplicate_charge_detected, negative_margin_detected,
       unknown_cost_items_count, verdict, commercial_approval_owner, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,'TASK-197B',$13)
     RETURNING *`,
    [
      uuid(),
      input.run_code,
      costModel?.id ?? null,
      input.pricing_version_ref ?? null,
      "USD",
      costModel ? Number(costModel.fx_cny_per_usd) : 7.2,
      costModel?.fx_source ?? "unknown_uncalibrated_placeholder",
      JSON.stringify(scenarios),
      duplicateChargeDetected,
      negativeMarginDetected,
      unknownCostItemsCount,
      verdict,
      actor.id,
    ],
  );

  await audit(db, actor, "run_profit_preflight_rux10", "profit_preflight_rux10_runs", String(run.id), {
    run_code: input.run_code,
    verdict,
    duplicate_charge_detected: duplicateChargeDetected,
    negative_margin_detected: negativeMarginDetected,
    unknown_cost_items_count: unknownCostItemsCount,
  });

  return { run, commercial_approval_owner: "TASK-197B" };
}

/** PAGE-M01 / UX-A01: Real-time operational executive overview (zero fake greens or static cards). */
export async function getAdminExecutiveOverview(db: DB, actor: Actor) {
  role(actor, ...staffAccess.administration, "warehouse_admin", "reviewer");
  const scoped = await resolveScopedWarehouses(db, actor);
  const eff = await computeEffectiveStaffPermissions(db, actor);
  const canCost = eff.permissions.includes("finance.read_cost_profit");
  const canReadExceptions = actor.roles.some((r) =>
    ["super_admin", "warehouse_admin", "support", "finance", "reviewer"].includes(r),
  );

  const inspQueue = await db.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM inspection_tasks
     WHERE state IN ('PENDING', 'READY', 'ASSIGNED', 'IN_PROGRESS')
       AND ($1::uuid[] IS NULL OR warehouse_id = ANY($1::uuid[]))`,
    [scoped],
  );
  const qaQueue = await db.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM inspection_tasks
     WHERE state = 'SUBMITTED'
       AND ($1::uuid[] IS NULL OR warehouse_id = ANY($1::uuid[]))`,
    [scoped],
  );
  const packQueue = await db.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM outbound_pick_pack_jobs
     WHERE status IN ('pick_queued', 'picking', 'packing', 'weighed_ready_for_quote', 'quoted_pending_payment', 'repack_required')
       AND ($1::uuid[] IS NULL OR warehouse_id = ANY($1::uuid[]))`,
    [scoped],
  );
  const unpaid72h = await db.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM receivable_obligations ro
     LEFT JOIN orders o ON o.id = ro.order_id
     WHERE ro.voided_at IS NULL
       AND coalesce(o.is_test, false) = false
       AND ro.state IN ('open', 'pending_confirmation', 'partially_paid')
       AND ro.created_at <= now() - interval '72 hours'`,
  );
  const exceptions = canReadExceptions ? await listUnifiedExceptions(db, actor, { limit: 200 }) : null;
  const healthRow = await db.query<{
    total_domains: number;
    operational: number;
    degraded: number;
    unavailable: number;
    unknown_or_stale: number;
    disabled: number;
  }>(
    `WITH latest AS (
       SELECT DISTINCT ON (domain_key)
         domain_key,
         CASE
           WHEN status = 'disabled' THEN 'disabled'
           WHEN observed_at + make_interval(secs => freshness_ttl_seconds) < now() THEN 'stale_unknown'
           ELSE status
         END AS eff_status
       FROM monitoring_probe_snapshots
       ORDER BY domain_key, observed_at DESC
     )
     SELECT
       count(*)::int AS total_domains,
       count(*) FILTER (WHERE eff_status = 'operational')::int AS operational,
       count(*) FILTER (WHERE eff_status = 'degraded')::int AS degraded,
       count(*) FILTER (WHERE eff_status = 'unavailable')::int AS unavailable,
       count(*) FILTER (WHERE eff_status IN ('unknown', 'stale_unknown'))::int AS unknown_or_stale,
       count(*) FILTER (WHERE eff_status = 'disabled')::int AS disabled
     FROM latest`,
  );

  const h = healthRow.rows[0]!;
  const overallHealth =
    h.total_domains === 0
      ? "unknown"
      : h.unavailable > 0
        ? "unavailable"
        : h.degraded > 0
          ? "degraded"
          : h.unknown_or_stale > 0
            ? "unknown"
            : h.operational > 0
              ? "operational"
              : "unknown";

  const recentPreflights = canCost
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT id, run_code, verdict, duplicate_charge_detected, negative_margin_detected,
                  unknown_cost_items_count, commercial_approval_owner, created_at
           FROM profit_preflight_rux10_runs
           ORDER BY created_at DESC
           LIMIT 10`,
        )
      ).rows
    : [];

  return {
    actionable_queues: {
      pending_inspection_tasks: inspQueue.rows[0]?.cnt ?? 0,
      pending_qa_reports: qaQueue.rows[0]?.cnt ?? 0,
      pending_pack_handover_jobs: packQueue.rows[0]?.cnt ?? 0,
      unpaid_over_72h_obligations: canCost || actor.roles.includes("support") ? (unpaid72h.rows[0]?.cnt ?? 0) : null,
      open_operational_exceptions: exceptions ? exceptions.total_matching : null,
      open_exceptions_by_domain: exceptions ? exceptions.active_by_domain : { redacted: true },
    },
    monitoring_health: {
      overall_status: overallHealth,
      ...h,
    },
    can_view_finance_profit: canCost,
    recent_rux10_preflights: canCost ? recentPreflights : { redacted: true },
    commercial_approval_owner: "TASK-197B",
  };
}
