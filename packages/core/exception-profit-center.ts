import { FINANCE_PERIOD_CTES, financePeriodBounds, getPeriodFinanceFacts, inFinancePeriod } from "./finance-period";
import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { categoryLabelEntity } from "./category-label-source";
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
  include_test: z.union([
    z.boolean(),
    z.enum(["true", "false", "1", "0"]).transform((flag) => flag === "true" || flag === "1"),
  ]).default(false),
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
  title_zh?: string;
  summary_zh?: string;
  next_action_hint_zh?: string;
  customer_impact_zh?: string;
  assigned_to_name?: string | null;
};

const MONITORING_DOMAIN_ZH: Record<string, string> = {
  database: "数据库与事务锁",
  object_storage: "对象存储与凭证目录",
  payments: "支付渠道与对账",
  email: "事务邮件投递",
  whatsapp: "WhatsApp 通知通道",
  ai_translation: "AI 与专业翻译服务",
  ocr: "OCR 运单识别",
  logistics_tracking: "快递物流追踪",
  capture_devices: "无线采集与硬件设备",
  worker_pools: "后台 Worker 任务池",
  pdf_rendering: "PDF 报告渲染引擎",
  temp_disk_runtime: "宿主机临时磁盘与内存",
  backup_recovery: "数据库备份与恢复",
};

const ALERT_CODE_ZH: Record<string, { summary: string; action: string; impact: string }> = {
  DB_SCHEMA_OR_TRIGGERS_MISSING: {
    summary: "监测到数据库迁移版本或核心防篡改触发器与期望配置存在差异，请先核验空库迁移与触发器状态。",
    action: "前往系统监控与健康检查台核验迁移版本号及 6 项不可变触发器状态。",
    impact: "平台基础设施就绪门禁处于未放行状态",
  },
  TEMP_DISK_CRITICAL: {
    summary: "运行环境临时磁盘可用空间低于安全红线（可用空间不足），可能影响上传、转码与 PDF 渲染。",
    action: "清理过期临时文件及孤立缓存，并在监控中心重跑硬件健康探针。",
    impact: "大体积媒体上传、转码及高并发导出存在受阻风险",
  },
  TEMP_DISK_LOW: {
    summary: "运行环境临时磁盘可用空间偏低，建议及时清理构建或临时媒体缓存。",
    action: "检查宿主临时目录占用并安排维护清理。",
    impact: "高并发报告生成或批量图片处理性能可能下降",
  },
  LOCAL_STORAGE_DISK_CRITICAL: {
    summary: "本地存储目录空间严重不足，需立即扩容或清理安全历史临时分片。",
    action: "核对存储对象回收策略并在监控中心复查磁盘健康。",
    impact: "新增质检证据与 PDF 归档写入可能失败",
  },
  LOCAL_STORAGE_DISK_LOW: {
    summary: "本地存储目录可用空间偏低，请关注磁盘水位变化。",
    action: "检查待清理临时对象并规划对象存储容量。",
    impact: "长期持续写入存在触发空间告警风险",
  },
  EMAIL_DELIVERY_PROOF_MISSING: {
    summary: "已启用的事务邮件通道暂无近期真实投递回执；已提交发送不等同客户实际收达。",
    action: "在集成设置/邮件中心核验发件域名与测试投递回执。",
    impact: "订单确认、报价及取件提醒的邮件送达率待核实",
  },
  EMAIL_DELIVERY_FAULT: {
    summary: "事务邮件服务投递探针出现异常失败，请排查发件商配置或配额限制。",
    action: "前往系统监控与通知中心排查发件日志并重跑健康检测。",
    impact: "客户重要事务邮件通知可能延迟或投递失败",
  },
  BACKUP_OBJECTIVE_MISSED: {
    summary: "核心数据库最近一次已验证备份超出预设 RPO 恢复窗口，或尚未配置定时备份执行器。",
    action: "前往备份与恢复中心核对定时调度配置并执行可验证备份演练。",
    impact: "生产级灾备 RPO 合规门禁尚未满足",
  },
  BACKUP_RUN_FAILED: {
    summary: "最近一次数据库备份任务执行失败，请及时查看失败原因与存储空间。",
    action: "打开备份与恢复中心查看失败详情并重新发起备份验证。",
    impact: "数据容灾恢复链路待修复",
  },
  BACKUP_DRILL_INCOMPLETE: {
    summary: "数据库已有近期备份记录，但尚未完成独立可恢复性校验。",
    action: "在备份与恢复中心完成恢复校验演练。",
    impact: "灾备闭环演练记录待补全",
  },
  WORKER_DOWN_NO_HEARTBEAT: {
    summary: "后台 Worker 进程长时间无心跳响应，异步任务无法自动推进。",
    action: "检查后台 Worker 进程状态并恢复处理心跳。",
    impact: "PDF 渲染、通知发送及物流同步可能停滞",
  },
  WORKER_DEAD_OR_UNKNOWN_JOBS: {
    summary: "后台异步任务池存在多次重试失败的死信或结果未知任务。",
    action: "前往运维与任务台核对具体失败/未知任务并安全补偿。",
    impact: "部分异步外部通知或报告生成任务挂起",
  },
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
    title_zh?: string;
    summary_zh?: string;
    next_action_hint_zh?: string;
    customer_impact_zh?: string;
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
      title_zh: `入库收货异常（${r.exception_type}）`,
      summary_zh: r.observed_summary || "仓库收货核对发现包裹或件数与客户预报存在差异。",
      next_action_hint_zh: "前往订单或收货核身台核对包裹实物与归属后再放行开检。",
      customer_impact_zh: r.status === "waiting_customer" ? "需客户补充确认归属或处置方案" : "入库及后续质检流程已暂缓",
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
      title_zh: `库内实物丢损事故（实物 ${r.item_code}）`,
      summary_zh: formatIncidentResolutionSummary(r.resolution, r.state),
      next_action_hint_zh: "核对保管证据与事故定损方案，经财务独立审批及客户确认后结案。",
      customer_impact_zh: "关联实物已冻结出库，直至事故处置完结",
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
      title_zh: `质检作业执行异常（${r.exception_type}）`,
      summary_zh: r.note_zh ?? r.note_en ?? `质检作业发生执行阻塞（${r.exception_type}，当前状态：${r.status}）。`,
      next_action_hint_zh: "前往质检任务详情排除现场作业阻塞（注：商品服装瑕疵记录于质检报告，不属于运维异常）。",
      customer_impact_zh: "对应单件或批次质检任务暂时停滞",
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
      title_zh: `媒体证据完整性异常（${r.anomaly_type}）`,
      summary_zh: `媒体与存储对象对账检测到一致性异常（类型：${r.anomaly_type}，状态：${r.status}）。`,
      next_action_hint_zh: "前往全局媒体与证据中心核查原件校验与存储修复状态。",
      customer_impact_zh: "关联质检证据核验或 PDF 报告渲染存在受影响风险",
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
      title_zh: `[${r.dimension}] 六维对账差异（${r.discrepancy_code}）`,
      summary_zh: `${r.title_en} · 建议处理：${r.recommended_action}`,
      next_action_hint_zh: "前往六维对账台执行双人复核（MFA）受控补偿，并重跑全链路对账扫描。",
      customer_impact_zh: "跨领域账实状态存在偏差，需财务或运维核平",
    });
  }

  // 6. Monitoring alerts (normalize info/warning/critical -> low/high/critical!)
  const alertRows = (
    await db.query<{
      id: string;
      domain_key: string;
      alert_code: string;
      severity: string;
      status: string;
      title_en: string;
      title_zh: string;
      summary: string;
      runbook_hint: string;
      first_seen_at: Date;
    }>(
      `SELECT id, domain_key, alert_code, severity, status, title_en, title_zh, summary, runbook_hint, first_seen_at
       FROM monitoring_alerts
       WHERE status IN ('open', 'acknowledged')
       ORDER BY first_seen_at DESC
       LIMIT 100`,
    )
  ).rows;
  for (const r of alertRows) {
    const codeZh = ALERT_CODE_ZH[r.alert_code];
    const domainZh = MONITORING_DOMAIN_ZH[r.domain_key] ?? r.domain_key;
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
      title_zh: `[${domainZh}] ${r.title_zh || r.title_en}`,
      summary_zh: codeZh ? `${codeZh.summary}（明细：${r.summary}）` : r.summary,
      next_action_hint_zh: codeZh?.action ?? "前往系统监控中心查看最近健康探针日志并按指引排查。",
      customer_impact_zh: codeZh?.impact ?? "基础设施或外部集成通道稳定性降级",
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
      title_zh: `二次账单拒付争议（${r.state}）`,
      summary_zh: "二次应收账单存在未结支付争议或拒付申诉，须尽快提交交易与履约证据。",
      next_action_hint_zh: "前往财务与支付中心核查账单举证，并在结论明确前冻结未发运实物放行。",
      customer_impact_zh: "关联发运与实物放行已自动冻结待争议结案",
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
      title_zh: `主支付渠道争议（${r.provider_id} · ${r.state}）`,
      summary_zh: "支付渠道侧存在未结拒付争议，需财务复核交易证据与冻结放行状态。",
      next_action_hint_zh: "前往支付中心审查拒付举证材料并联动仓库冻结出库。",
      customer_impact_zh: "争议处置期间对应订单出库与履约保持锁定",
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
      title_zh: `异步任务${effState === "unknown_outcome" ? "结果未知" : "进入死信"}：${r.type}（${r.pool ?? "默认队列"}）`,
      summary_zh: r.last_error || "后台异步作业执行失败或状态不明，需在核验外部渠道结果后受控重试。",
      next_action_hint_zh:
        effState === "unknown_outcome"
          ? "务必先核对外方渠道结果，禁止盲目重放涉及资金或外部写入的不确定任务。"
          : "前往运维与任务台查看详细报错堆栈并执行安全重排。",
      customer_impact_zh: "关联异步通知、AI 翻译或 PDF 报告渲染存在延迟",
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
      title_zh: `超期仓储人工复核（实物 ${r.item_code}）`,
      summary_zh: "实物保管时长已超 60 天人工复核阈值；系统严格禁止自动销毁或自动扣卡。",
      next_action_hint_zh: "联系客户确认补款发运/处置意向，或按双人审批流程立项逾期处置。",
      customer_impact_zh: "持续累计超期仓储费，等待客户授权处置",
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

  const assigneeIds = [...new Set(merged.map((m) => m.assigned_to).filter((v): v is string => Boolean(v)))];
  const assigneeRows = assigneeIds.length
    ? (await db.query<{ id: string; display_name: string }>(`SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])`, [assigneeIds])).rows
    : [];
  const assigneeNameMap = new Map(assigneeRows.map((u) => [u.id, u.display_name]));
  for (const item of merged) {
    item.assigned_to_name = item.assigned_to ? (assigneeNameMap.get(item.assigned_to) ?? null) : null;
  }

  const candidateRows = (
    await db.query<{ id: string; display_name: string; roles: string[] }>(
      `SELECT u.id, u.display_name, array_agg(DISTINCT sr.role ORDER BY sr.role) AS roles
       FROM users u
       JOIN staff_roles sr ON sr.user_id = u.id
       WHERE u.status = 'active'
         AND sr.role IN ('super_admin', 'warehouse_admin', 'support', 'finance')
       GROUP BY u.id, u.display_name
       ORDER BY u.display_name ASC
       LIMIT 100`,
    )
  ).rows;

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
  const summaryCounts = {
    total_active: 0,
    critical: 0,
    high: 0,
    unassigned: 0,
    escalated: 0,
  };
  for (const item of filtered) {
    if (item.source_is_active) {
      byDomain[item.source_domain] = (byDomain[item.source_domain] ?? 0) + 1;
      summaryCounts.total_active += 1;
      if (item.severity === "critical") summaryCounts.critical += 1;
      if (item.severity === "high") summaryCounts.high += 1;
      if (item.responsibility_party === "unassigned" && !item.assigned_to) summaryCounts.unassigned += 1;
      if (item.triage_status === "escalated" || item.escalation_level > 0) summaryCounts.escalated += 1;
    }
  }

  return {
    items: filtered.slice(0, q.limit),
    total_matching: filtered.length,
    active_by_domain: byDomain,
    summary_counts: summaryCounts,
    staff_candidates: candidateRows,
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

/** Reject an out-of-range input or intermediate total before returning rounded cents. */
function sumProfitCents(...parts: number[]) {
  let total = 0;
  for (const part of parts) {
    guard(Number.isSafeInteger(part) && Number.isSafeInteger(total + part),
      "PROFIT_AMOUNT_OUT_OF_RANGE", "Profit amount exceeds safe integer cents.");
    total += part;
  }
  return total;
}

type AiProfitRow = {
  currency: string | null; cents: string | null; entries: number; catalog: boolean;
  source: "reconciled" | "linked_invocation_reconciled" | "estimated" | "other_known" | "unknown_invocation" | "unknown_reservation";
};

export function aggregateAiProfitCosts(aiRows: readonly AiProfitRow[]) {
  const aiCostByCurrency: Record<string, number> = {};
  const aiReconciled: Record<string, number> = {};
  const aiLinked: Record<string, number> = {};
  const aiEstimated: Record<string, number> = {};
  const aiOperating: Record<string, number> = {};
  const aiDirect: Record<string, number> = {};
  let aiUnknownInvocations = 0, aiUnknownReservations = 0;
  for (const row of aiRows) {
    if (row.source === "unknown_invocation") { aiUnknownInvocations += row.entries; continue; }
    if (row.source === "unknown_reservation") { aiUnknownReservations += row.entries; continue; }
    guard(row.currency && row.cents !== null, "AI_COST_UNVERIFIED", "Missing AI cost or currency.");
    guard(/^[0-9]+$/.test(row.cents), "AI_COST_UNVERIFIED", "Invalid AI cost in cents.");
    const currency = row.currency, cents = Number(row.cents);
    const add = (map: Record<string,number>) => { map[currency] = sumProfitCents(map[currency] ?? 0, cents); };
    add(aiCostByCurrency);
    add(row.catalog ? aiOperating : aiDirect);
    if (row.source === "reconciled") add(aiReconciled);
    if (row.source === "linked_invocation_reconciled") add(aiLinked);
    if (row.source === "estimated") add(aiEstimated);
  }
  const aiUnknownCount = aiUnknownInvocations + aiUnknownReservations;
  return { aiCostByCurrency, aiReconciled, aiLinked, aiEstimated, aiOperating, aiDirect,
    aiUnknownInvocations, aiUnknownReservations, aiUnknownCount };
}

/** Helper converting a currency-keyed cents map into USD cents using explicit fx_cny_per_usd; flags unsupported/missing FX! */
function convertCurrencyMapToUsd(
  map: Record<string, number>,
  fxCnyPerUsd: number | null,
): { usdCents: number; missingFx: boolean } {
  let usdCents = 0;
  let missingFx = false;
  for (const [rawCur, cents] of Object.entries(map)) {
    if (cents === 0) continue;
    const cur = rawCur.toUpperCase();
    if (cur === "USD") {
      usdCents = sumProfitCents(usdCents, cents);
    } else if (cur === "CNY") {
      if (fxCnyPerUsd && fxCnyPerUsd > 0) {
        usdCents = sumProfitCents(usdCents, Math.round(cents / fxCnyPerUsd));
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
  const [fromTs, toTs] = financePeriodBounds(q.from, q.to);

  const testCount = (
    await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM orders
       WHERE is_test = true
         AND ($1::uuid IS NULL OR org_id = $1)
         AND ($2::timestamptz IS NULL OR created_at >= $2)
         AND ($3::timestamptz IS NULL OR created_at < $3)`,
      [q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]?.cnt ?? 0;

  const facts = await getPeriodFinanceFacts(db, [q.include_test, q.org_id ?? null, fromTs, toTs]);
  const grossByCurrency: Record<string, number> = {};
  const refundedByCurrency: Record<string, number> = {};
  const waivedByCurrency: Record<string, number> = {};
  const paymentFeesByCurrency: Record<string, number> = {};
  const revenueByPurpose: Record<string, Record<string, number>> = {};
  let unknownFeeCount = 0;
  for (const row of facts.cash) {
    const { kind, currency, cents, fees, unknown_fees } = row;
    if (kind === "receipt" || kind === "legacy_receipt") grossByCurrency[currency] = (grossByCurrency[currency] ?? 0) + cents;
    if (kind === "refund") refundedByCurrency[currency] = cents;
    if (kind === "waiver") waivedByCurrency[currency] = cents;
    if (kind === "receipt" || kind === "refund") {
      paymentFeesByCurrency[currency] = (paymentFeesByCurrency[currency] ?? 0) + fees;
      unknownFeeCount += unknown_fees;
    }
  }
  for (const row of facts.purposes) (revenueByPurpose[row.purpose] ??= {})[row.currency] = row.cents;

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
         AND ($4::timestamptz IS NULL OR d.created_at < $4)`,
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
           AND ($4::timestamptz IS NULL OR c.created_at < $4)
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
           AND ($4::timestamptz IS NULL OR fce.created_at < $4)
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
         AND ($4::timestamptz IS NULL OR l.started_at < $4)`,
      [q.include_test, q.org_id ?? null, fromTs, toTs],
    )
  ).rows[0]!;

  // §53.12: a catalog reservation and its later receipt are the same
  // attempt. Anchor it to the original UTC event *before* period filtering.
  // A monthly invoice is evidence, not another expense on its posting date.
  const aiRows = (await db.query<AiProfitRow>(
    `WITH catalog AS (
       SELECT r.id,r.reservation_key,r.created_at,r.status,p.environment,
              r.instance_id,r.model_id,r.rate_version_id,r.purpose_code,
              j.id AS job_id,j.entity_id,j.cost_center,bill.currency,bill.billed_cents
       FROM ai_budget_reservations r
       JOIN ai_provider_instances p ON p.id=r.instance_id
       JOIN ai_translation_jobs j ON j.id::text=split_part(r.reservation_key,':',2)
         AND j.entity_type=$5 AND j.purpose_code=r.purpose_code
       LEFT JOIN (
         SELECT d.reservation_id,d.instance_id,d.currency,d.billed_cents
         FROM ai_cost_reconciliation_adjustments d
         JOIN ai_reservation_billing_evidence e ON e.id=d.evidence_id
           AND e.reservation_id=d.reservation_id AND e.instance_id=d.instance_id
           AND e.currency=d.currency AND e.billed_cents=d.billed_cents
           AND e.billing_period=d.billing_period AND e.provider_invoice_ref=d.provider_invoice_ref
       ) bill ON bill.reservation_id=r.id AND bill.instance_id=r.instance_id
       WHERE r.reservation_key ~ '^job:[0-9a-f-]{36}:a[1-9][0-9]*:(primary|fallback)$'
     ), linked AS (
       -- Count ALL adjustments before checking their scope. Filtering out
       -- conflicting rows first would make an ambiguous receipt look unique.
       SELECT d.invocation_id,
              CASE WHEN count(*)=1 THEN max(d.billed_cents) FILTER (WHERE
                d.instance_id=v.instance_id AND upper(d.currency)=upper(v.currency)
                AND d.currency ~ '^[a-zA-Z]{3}$' AND v.cost_status='reconciled'
                AND v.instance_id=c.instance_id AND v.environment=c.environment
                AND v.model_id=c.model_id AND v.rate_version_id IS NOT DISTINCT FROM c.rate_version_id
                AND v.logical_task_id=c.job_id AND v.attempt_key=c.reservation_key
                AND v.purpose_code=c.purpose_code AND v.entity_type=$5 AND v.entity_id=c.entity_id
                AND v.cost_center='operating_expense' AND c.cost_center='operating_expense'
                AND v.invocation_kind='production_translation' AND NOT v.cache_hit AND v.status<>'budget_blocked'
              ) END AS billed_cents
       FROM ai_cost_reconciliation_adjustments d
       JOIN ai_invocations v ON v.id=d.invocation_id
       LEFT JOIN catalog c ON c.id=v.reservation_id
       GROUP BY d.invocation_id
     ), receipts AS (
       SELECT upper(v.currency) AS currency,v.cost_cents,v.cost_status,l.billed_cents,
              (l.invocation_id IS NOT NULL OR v.cost_status='reconciled') AS has_reconciliation,
              (c.id IS NOT NULL OR v.entity_type IS NOT DISTINCT FROM $5 OR j.id IS NOT NULL) AS catalog,
              coalesce(c.created_at,v.created_at) AS event_at
       FROM ai_invocations v
       LEFT JOIN catalog c ON c.id=v.reservation_id
       LEFT JOIN ai_translation_jobs j ON j.id=v.logical_task_id AND j.entity_type=$5
       LEFT JOIN linked l ON l.invocation_id=v.id
       WHERE c.billed_cents IS NULL
         AND ($1::boolean OR (v.environment='production' AND coalesce(c.environment,'production')='production'))
         AND ($2::uuid IS NULL OR (c.id IS NULL AND v.entity_type IS DISTINCT FROM $5 AND j.id IS NULL AND (
           (v.entity_type='order' AND EXISTS (SELECT 1 FROM orders o WHERE o.id=v.entity_id AND o.org_id=$2))
           OR (v.entity_type='ticket' AND EXISTS (SELECT 1 FROM tickets tk WHERE tk.id=v.entity_id AND tk.org_id=$2))
           OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=v.actor_user_id AND m.org_id=$2)
         )))
     ), costs AS (
       SELECT currency,CASE WHEN catalog AND has_reconciliation THEN billed_cents ELSE cost_cents END AS cents,
              CASE WHEN catalog AND has_reconciliation THEN
                     CASE WHEN billed_cents IS NULL THEN 'unknown_invocation' ELSE 'linked_invocation_reconciled' END
                   WHEN cost_cents IS NULL OR cost_status='unknown_pending' THEN 'unknown_invocation'
                   WHEN cost_status='estimated' THEN 'estimated' ELSE 'other_known' END AS source,
              catalog,event_at
       FROM receipts
       UNION ALL
       SELECT c.currency,c.billed_cents,
              CASE WHEN c.billed_cents IS NULL THEN 'unknown_reservation' ELSE 'reconciled' END,
              true,c.created_at
       FROM catalog c
       WHERE $2::uuid IS NULL AND ($1::boolean OR c.environment='production')
         AND (c.billed_cents IS NOT NULL OR (c.status='unknown_pending'
           AND NOT EXISTS (SELECT 1 FROM ai_invocations v WHERE v.reservation_id=c.id)))
     )
     SELECT currency,source,catalog,count(*)::int AS entries,sum(cents)::text AS cents
     FROM costs WHERE ${inFinancePeriod("event_at")}
     GROUP BY currency,source,catalog`,
    [q.include_test, q.org_id ?? null, fromTs, toTs, categoryLabelEntity],
  )).rows;
  const { aiCostByCurrency, aiReconciled, aiLinked, aiEstimated, aiOperating, aiDirect,
    aiUnknownInvocations, aiUnknownReservations, aiUnknownCount } = aggregateAiProfitCosts(aiRows);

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
         AND ($4::timestamptz IS NULL OR nccl.recorded_at < $4)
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
         AND ($4::timestamptz IS NULL OR created_at < $4)`,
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
  const aiConv = convertCurrencyMapToUsd(aiDirect, fxCnyPerUsd);
  const aiOperatingConv = convertCurrencyMapToUsd(aiOperating, fxCnyPerUsd);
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
    aiOperatingConv.missingFx ||
    notifActConv.missingFx ||
    notifEstConv.missingFx ||
    laborConv.missingFx ||
    fixedConv.missingFx ||
    storageConv.missingFx;

  const hasUnassignedCash = Boolean((fromTs || toTs) && facts.undated_cash > 0);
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
  if (!hasUnknownCosts && !hasUnassignedCash) {
    const directVarUsd = sumProfitCents(
      feeConv.usdCents, shipConv.usdCents ?? 0, packConv.usdCents ?? 0, laborConv.usdCents ?? 0,
      aiConv.usdCents, notifActConv.usdCents, notifEstConv.usdCents, storageConv.usdCents ?? 0,
    );
    consolidatedContributionUsdCents = sumProfitCents(netConv.usdCents, -directVarUsd);
    consolidatedOperatingProfitUsdCents =
      fixedConv.usdCents !== null
        ? sumProfitCents(consolidatedContributionUsdCents, -fixedConv.usdCents, -aiOperatingConv.usdCents)
        : null;
  }

  return {
    period: { from: q.from ?? null, to: q.to ?? null, include_test: q.include_test, timezone: "UTC" },
    receivables: {
      as_of_exclusive: facts.cutoff.toISOString(),
      outstanding_by_currency: Object.fromEntries(facts.balances.map(row => [row.currency, row.cents])),
      unknown_obligation_count: facts.balances.reduce((sum, row) => sum + row.unknown_count, 0),
    },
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
      undated_event_count: facts.undated_cash,
    },
    direct_variable_costs: {
      payment_fees: {
        settlement_by_event: facts.cash.filter((r) => r.kind === "receipt" || r.kind === "refund").map(({ kind, currency, settled_net, pending_settlements }) => ({ kind, currency, settled_net_cents: settled_net, pending_settlements })),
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
        // Subsets of known_by_currency, not additional charges.
        known_by_currency: aiCostByCurrency,
        reconciled_by_currency: aiReconciled,
        linked_invocation_reconciled_by_currency: aiLinked,
        estimated_by_currency: aiEstimated,
        operating_expense_by_currency: aiOperating,
        unknown_invocation_count: aiUnknownInvocations,
        unknown_reservation_count: aiUnknownReservations,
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
      has_unassigned_cash: hasUnassignedCash,
      status: hasUnassignedCash ? "incomplete_undated_cash" : hasUnknownCosts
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
  const [fromTs, toTs] = financePeriodBounds(q.from, q.to);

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
      paid_usd: string;
      paid_cny: string;
      refunded_usd: string;
      refunded_cny: string;
      fee_usd: string;
      unknown_fees: number;
      undated_cash: number;
      labor_seconds: string;
      actual_shipping_cny: string;
      unknown_shipping_count: number;
      actual_packing_cny: string;
      unknown_packing_count: number;
      ai_cost_usd: string;
      ai_cost_cny: string;
      ai_unknown: number;
    }>(
      `WITH ${FINANCE_PERIOD_CTES},
       order_charges AS (
         SELECT c.id, q.order_id, 1::numeric AS share_ratio
         FROM eligible_charges c JOIN inspection_quotes q ON q.id = c.inspection_quote_id
         UNION ALL
         SELECT c.id, ca.order_id, least(1::numeric, sum(ca.amount_cents)::numeric / nullif(c.amount_cents, 0))
         FROM eligible_charges c JOIN charge_allocations ca ON ca.charge_id = c.id
         WHERE NOT EXISTS (
           SELECT 1 FROM inspection_quotes q WHERE q.id = c.inspection_quote_id AND q.order_id = ca.order_id
         )
         GROUP BY c.id, c.amount_cents, ca.order_id
       ),
       order_events AS (
         SELECT oc.order_id, e.kind, e.event_at, e.currency, round(e.cents * oc.share_ratio) AS cents,
           round(e.fee_cents * oc.share_ratio) AS fee_cents, e.provider_ref
         FROM order_charges oc JOIN legacy_events e ON e.charge_id = oc.id
         UNION ALL
         SELECT ob.order_id, l.kind, l.event_at, ob.currency, l.cents, l.fee_cents, l.provider_ref
         FROM (
           SELECT * FROM secondary_legs UNION ALL SELECT * FROM historical_legs
         ) l JOIN obligations ob ON ob.id = l.obligation_id WHERE ob.order_id IS NOT NULL
       ),
       order_cash AS (
         SELECT order_id,
           sum(cents) FILTER (WHERE kind IN ('receipt', 'legacy_receipt') AND currency = 'USD') AS paid_usd,
           sum(cents) FILTER (WHERE kind IN ('receipt', 'legacy_receipt') AND currency = 'CNY') AS paid_cny,
           sum(cents) FILTER (WHERE kind = 'refund' AND currency = 'USD') AS refunded_usd,
           sum(cents) FILTER (WHERE kind = 'refund' AND currency = 'CNY') AS refunded_cny,
           sum(fee_cents) FILTER (WHERE kind IN ('receipt','refund') AND currency = 'USD') AS fee_usd,
           count(*) FILTER (WHERE (kind='receipt' OR kind='refund' AND provider_ref IS NOT NULL)
             AND fee_cents IS NULL)::int AS unknown_fees
         FROM order_events WHERE ${inFinancePeriod("event_at")} GROUP BY order_id
       ),
       undated_order_cash AS (
         SELECT order_id, count(*)::int AS count FROM order_events
         WHERE event_at IS NULL GROUP BY order_id
       )
       SELECT
         o.id AS order_id, o.public_no, o.state, o.is_test, o.org_id, o.created_at,
         coalesce(oc.paid_usd, 0)::text AS paid_usd,
         coalesce(oc.paid_cny, 0)::text AS paid_cny,
         coalesce(oc.refunded_usd, 0)::text AS refunded_usd,
         coalesce(oc.refunded_cny, 0)::text AS refunded_cny,
         coalesce(oc.fee_usd, 0)::text AS fee_usd,
         coalesce(oc.unknown_fees, 0) AS unknown_fees,
         coalesce(uoc.count, 0) AS undated_cash,
         coalesce((
           SELECT sum(coalesce(l.effective_seconds, l.raw_elapsed_seconds, 0))
           FROM labor_time_events l
           WHERE l.order_id = o.id AND l.status IN ('completed','corrected') AND l.data_provenance <> 'estimated_baseline'
             AND ${inFinancePeriod("l.started_at")}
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
             AND ${inFinancePeriod("d.created_at")}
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
             AND ${inFinancePeriod("d.created_at")}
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
             AND ${inFinancePeriod("c.created_at")}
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
             AND ${inFinancePeriod("c.created_at")}
             AND c.packing_material_cost_cny_cents <= 0
         ), 0) AS unknown_packing_count,
         coalesce((
           SELECT sum(ai.cost_cents) FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND ${inFinancePeriod("ai.created_at")}
             AND upper(coalesce(ai.currency, 'USD')) = 'USD'
             AND ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending'
         ), 0)::text AS ai_cost_usd,
         coalesce((
           SELECT sum(ai.cost_cents) FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND ${inFinancePeriod("ai.created_at")}
             AND upper(coalesce(ai.currency, 'USD')) = 'CNY'
             AND ai.cost_cents IS NOT NULL AND ai.cost_status <> 'unknown_pending'
         ), 0)::text AS ai_cost_cny,
         coalesce((
           SELECT count(*)::int FROM ai_invocations ai
           WHERE ai.entity_type = 'order' AND ai.entity_id::text = o.id::text
             AND ($1::boolean OR ai.environment = 'production')
             AND ${inFinancePeriod("ai.created_at")}
             AND (ai.cost_cents IS NULL OR ai.cost_status = 'unknown_pending' OR upper(coalesce(ai.currency, 'USD')) NOT IN ('USD', 'CNY'))
         ), 0) AS ai_unknown
       FROM orders o
       LEFT JOIN order_cash oc ON oc.order_id = o.id
       LEFT JOIN undated_order_cash uoc ON uoc.order_id = o.id
       WHERE ($1::boolean OR o.is_test = false)
         AND ($2::uuid IS NULL OR o.org_id = $2)
         AND (oc.order_id IS NOT NULL OR (${inFinancePeriod("o.created_at")}))
       ORDER BY o.created_at DESC, o.id
       LIMIT $5`,
      [q.include_test, q.org_id ?? null, fromTs, toTs, q.limit],
    )
  ).rows;

  const orders = rows.map((r) => {
    const grossUsd = Number(r.paid_usd);
    const refundedUsd = Number(r.refunded_usd);
    const netUsd = grossUsd - refundedUsd;
    const grossCny = Number(r.paid_cny);
    const refundedCny = Number(r.refunded_cny);
    const netCny = grossCny - refundedCny;

    const laborSec = Number(r.labor_seconds);
    const rawLaborCents = costModel ? Math.round((laborSec / 3600) * costModel.labor_hourly_rate_cents) : null;
    const laborConv = convertSingleAmountToUsd(rawLaborCents, costModel?.currency ?? null, fx);

    const feeUsd = r.unknown_fees > 0 ? null : Number(r.fee_usd);
    const shipCny = r.unknown_shipping_count > 0 ? null : Number(r.actual_shipping_cny);
    const packCny = r.unknown_packing_count > 0 ? null : Number(r.actual_packing_cny);
    const aiCnyConv = convertSingleAmountToUsd(Number(r.ai_cost_cny), "CNY", fx);
    const shipUsdConv = convertSingleAmountToUsd(shipCny, "CNY", fx);
    const packUsdConv = convertSingleAmountToUsd(packCny, "CNY", fx);
    const netCnyConv = convertSingleAmountToUsd(netCny, "CNY", fx);
    const aiUsd =
      r.ai_unknown > 0 || aiCnyConv.missingFx ? null : Number(r.ai_cost_usd) + (aiCnyConv.usdCents ?? 0);

    const hasUnknown =
      Boolean((fromTs || toTs) && r.undated_cash > 0) ||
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
      undated_cash_event_count: r.undated_cash,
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
    period: { from: q.from ?? null, to: q.to ?? null, timezone: "UTC" },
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
    "gross_cny_cents",
    "refunded_cny_cents",
    "undated_cash_event_count",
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
        o.gross_cny_cents,
        o.refunded_cny_cents,
        o.undated_cash_event_count,
      ]
        .map(csvSafeCell)
        .join(","),
    ),
  ];

  await audit(db, actor, "export_admin_finance_orders_csv", "finance_orders_export", uuid(), {
    row_count: data.orders.length,
    include_test: data.include_test,
    period: data.period,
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
