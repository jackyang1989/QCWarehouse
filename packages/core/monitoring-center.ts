import { deploymentHealth, recoveryObjective } from "./deployment-health";
import { statfsSync } from "node:fs";
import os from "node:os";
import { z } from "zod";
import { pool, transaction, type DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, isDemo, lock, one, role, uuid, type Actor } from "./common";
import { seal, unseal } from "./crypto";
import { assertSafeStorageEndpoint, assertSafeStorageEndpointDns } from "./object-storage";
import { inspectLocalStorageDisk, LOCAL_STORAGE_PROVIDER_KEY, resolveValidatedLocalStorageRoot } from "./local-object-storage";
import { getStorageRuntimeSettings } from "./storage-hub";

export const MONITORING_DOMAINS = [
  { key: "database", label_en: "PostgreSQL & Locks", label_zh: "数据库与锁健康", critical: true },
  { key: "object_storage", label_en: "Object Storage Hub", label_zh: "对象存储与校验", critical: true },
  { key: "payments", label_en: "Payments & Outbox", label_zh: "支付通道与结算", critical: true },
  { key: "email", label_en: "Transactional Email", label_zh: "事务邮件投递", critical: true },
  { key: "whatsapp", label_en: "WhatsApp Channel", label_zh: "WhatsApp 通道", critical: false },
  { key: "ai_translation", label_en: "AI & Translation", label_zh: "AI 与翻译服务", critical: false },
  { key: "ocr", label_en: "OCR Extraction", label_zh: "OCR 识别队列", critical: false },
  { key: "logistics_tracking", label_en: "Logistics Tracking", label_zh: "物流轨迹订阅", critical: false },
  { key: "capture_devices", label_en: "Capture Devices", label_zh: "摄影扫码设备", critical: false },
  { key: "worker_pools", label_en: "Worker Pools & Schedules", label_zh: "Worker 池与定时", critical: true },
  { key: "pdf_rendering", label_en: "PDF Rendering Queue", label_zh: "PDF 渲染队列", critical: true },
  { key: "temp_disk_runtime", label_en: "Host Temp Disk & Runtime", label_zh: "主机临时盘与内存", critical: true },
  { key: "backup_recovery", label_en: "Backup & Restore Proof", label_zh: "备份与隔离恢复", critical: true },
] as const;

export type MonitoringDomainKey = (typeof MONITORING_DOMAINS)[number]["key"];
export type MonitoringStatus = "operational" | "degraded" | "unavailable" | "unknown" | "disabled";

const DOMAIN_META = new Map<string, (typeof MONITORING_DOMAINS)[number]>(
  MONITORING_DOMAINS.map((d) => [d.key, d]),
);

const probeSweepSchema = z.object({
  domains: z.array(z.string().trim().min(2).max(64)).optional(),
  freshness_ttl_seconds: z.number().int().min(10).max(86400).default(300),
}).strict();

const ackAlertSchema = z.object({
  note: z.string().trim().min(2).max(1000).optional(),
}).strict();

const resolveAlertSchema = z.object({
  note: z.string().trim().min(2).max(1000).optional(),
}).strict();

const updateChannelSchema = z.object({
  enabled: z.boolean(),
  endpoint_url: z.string().trim().min(8).max(600).nullable().optional(),
  min_severity: z.enum(["info", "warning", "critical"]).optional(),
}).strict();

const periodicCheckSchema = z.object({
  cadence: z.string().trim().min(2).max(24),
}).strict();

const inspectionPeriods = { daily: "day", weekly: "week", monthly: "month" } as const;
type InspectionCadence = keyof typeof inspectionPeriods;
const monitoringTimeZone = "Asia/Shanghai";
const maxAlertDispatchAttempts = 3;
const alertDispatchTimeoutMs = 5000;
const abandonDispatchAfterSeconds = 300;

function assertValidDomainKeys(keys: string[] | undefined): MonitoringDomainKey[] {
  if (!keys || keys.length === 0) return MONITORING_DOMAINS.map((d) => d.key);
  const unique: MonitoringDomainKey[] = [];
  for (const k of keys) {
    guard(DOMAIN_META.has(k), "MONITORING_PROBE_DOMAIN_INVALID", `Unknown monitoring domain: ${k}`, 422);
    const dk = k as MonitoringDomainKey;
    if (!unique.includes(dk)) unique.push(dk);
  }
  return unique;
}

const SEVERITY_RANK: Record<string, number> = {
  info: 1,
  warning: 2,
  critical: 3,
};

function severityMeetsMinimum(alertSeverity: string, minSeverity: string): boolean {
  return (SEVERITY_RANK[alertSeverity] ?? 0) >= (SEVERITY_RANK[minSeverity] ?? 99);
}

function validateAndMaskExternalWebhookUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = assertSafeStorageEndpoint(rawUrl, { allowInsecureLoopbackForTest: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid or unsafe external alert webhook URL.";
    guard(false, "MONITORING_CHANNEL_UNSAFE_URL", msg, 422);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  guard(
    host !== "metadata.google.internal" && host !== "metadata",
    "MONITORING_CHANNEL_UNSAFE_URL",
    "Cloud metadata endpoints are forbidden for external alert channels.",
    422,
  );
  // Strip credentials, query string, and hash so webhook secrets are never stored or echoed in endpoint_masked
  const pathPart = parsed.pathname.length > 40 ? `${parsed.pathname.slice(0, 40)}...` : parsed.pathname;
  return `https://${parsed.host}${pathPart}`;
}

export function getPublicLiveness() {
  return {
    status: "ok" as const,
    probe: "liveness" as const,
    checked_at: new Date().toISOString(),
  };
}

export async function getPublicReadiness(db: Pick<DB, "query">): Promise<{
  httpStatus: 200 | 503;
  body: { status: "operational" | "degraded" | "unavailable"; probe: "readiness"; checked_at: string };
}> {
  const checkedAt = new Date().toISOString();
  try {
    if (!(await deploymentHealth(db)).ready) {
      return {
        httpStatus: 503,
        body: { status: "unavailable", probe: "readiness", checked_at: checkedAt },
      };
    }
    return {
      httpStatus: 200,
      body: { status: "operational", probe: "readiness", checked_at: checkedAt },
    };
  } catch {
    return {
      httpStatus: 503,
      body: { status: "unavailable", probe: "readiness", checked_at: checkedAt },
    };
  }
}


export function classifyTempDisk(host: { tmp_free_mb: number; tmp_total_mb: number; tmp_free_pct: number }) {
  const { tmp_free_mb: free, tmp_total_mb: total, tmp_free_pct: percent } = host;
  if (![free, total, percent].every(Number.isFinite) || total <= 0 || free < 0 || free > total ||
      percent < 0 || percent > 100) {
    return { status: "unknown", code: "TEMP_DISK_UNVERIFIED", severity: "warning" } as const;
  }
  if (percent < 5 || free < 512) return { status: "unavailable", code: "TEMP_DISK_CRITICAL", severity: "critical" } as const;
  if (percent < 12 || free < 1024) return { status: "degraded", code: "TEMP_DISK_LOW", severity: "warning" } as const;
  return { status: "operational", code: null, severity: null } as const;
}

export function getHostRuntimeMetrics() {
  const mem = process.memoryUsage();
  const tmpDir = os.tmpdir();
  let diskFreeBytes = 0;
  let diskTotalBytes = 0;
  let diskFreePct = 0;
  try {
    const st = statfsSync(tmpDir);
    const bsize = Number(st.bsize || 4096);
    diskFreeBytes = Number(st.bavail) * bsize;
    diskTotalBytes = Number(st.blocks) * bsize;
    diskFreePct = diskTotalBytes > 0 ? Number(((diskFreeBytes / diskTotalBytes) * 100).toFixed(2)) : 0;
  } catch {
    diskFreeBytes = 0;
    diskTotalBytes = 0;
    diskFreePct = 0;
  }
  return {
    node_version: process.version,
    uptime_seconds: Math.round(process.uptime()),
    rss_mb: Math.round(mem.rss / 1048576),
    heap_used_mb: Math.round(mem.heapUsed / 1048576),
    load_avg_1m: Number(os.loadavg()[0]?.toFixed(2) ?? 0),
    free_mem_mb: Math.round(os.freemem() / 1048576),
    total_mem_mb: Math.round(os.totalmem() / 1048576),
    tmp_free_mb: Math.round(diskFreeBytes / 1048576),
    tmp_total_mb: Math.round(diskTotalBytes / 1048576),
    tmp_free_pct: diskFreePct,
    tmp_disk_measured: classifyTempDisk({ tmp_free_mb: Math.round(diskFreeBytes / 1048576), tmp_total_mb: Math.round(diskTotalBytes / 1048576), tmp_free_pct: diskFreePct }).status !== "unknown",
  };
}

type ProbeResult = {
  domain_key: MonitoringDomainKey;
  probe_kind: "passive_metrics" | "active_safe_probe" | "external_heartbeat";
  status: MonitoringStatus;
  latency_ms: number;
  summary_en: string;
  summary_zh: string;
  error_code: string | null;
  alert_code: string | null;
  alert_severity: "info" | "warning" | "critical" | null;
  runbook_hint: string;
  metrics: Record<string, unknown>;
  evidence_ttl_seconds?: number;
};

async function runSingleDomainProbe(db: Pick<DB, "query">, domainKey: MonitoringDomainKey, ttl = 300): Promise<ProbeResult> {
  const t0 = Date.now();
  if (domainKey === "database") {
    const schema = await deploymentHealth(db);
    const ping = await db.query<{ active_conns: number; waiting_locks: number; db_bytes: string }>(
      `SELECT
         (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle') AS active_conns,
         (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting_locks,
         pg_database_size(current_database())::bigint::text AS db_bytes`,
    );
    const r = { ...ping.rows[0], migs: schema.applied, trigs: schema.triggers.length, expected_migrations: schema.expected, migrations_match: schema.migrations_match };
    const latency = Math.max(1, Date.now() - t0);
    if (!schema.ready) {
      return {
        domain_key: domainKey,
        probe_kind: "active_safe_probe",
        status: "unavailable",
        latency_ms: latency,
        summary_en: `Core DB schema/triggers incomplete (migrations=${r.migs}, immutable_triggers=${r.trigs}/6).`,
        summary_zh: `核心数据库迁移或不可变触发器不完整（迁移=${r.migs}，触发器=${r.trigs}/6）。`,
        error_code: "DB_INTEGRITY_DEGRADED",
        alert_code: "DB_SCHEMA_OR_TRIGGERS_MISSING",
        alert_severity: "critical",
        runbook_hint: "Inspect qc_migrations and pg_trigger immediately; do not serve traffic until 6/6 core triggers are enabled.",
        metrics: r,
      };
    }
    const status: MonitoringStatus = r.waiting_locks >= 5 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "active_safe_probe",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `PostgreSQL healthy (${latency}ms, ${r.migs} migrations, ${r.waiting_locks} lock waits).` : `Elevated DB lock waits (${r.waiting_locks}).`,
      summary_zh: status === "operational" ? `PostgreSQL 正常（${latency}ms，迁移 ${r.migs}，锁等待 ${r.waiting_locks}）。` : `数据库存在锁等待升高（${r.waiting_locks}）。`,
      error_code: status === "degraded" ? "DB_LOCK_CONTENTION" : null,
      alert_code: status === "degraded" ? "DB_LOCK_CONTENTION" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Check pg_stat_activity for long-running locks and terminate blocking idle-in-transaction sessions.",
      metrics: r,
    };
  }

  if (domainKey === "object_storage") {
    const runtimeSettings = await getStorageRuntimeSettings(db);
    const res = await db.query<{
      unverified: number;
      active_primary: number;
      ready_cnt: number;
      local_ready_cnt: number;
      failed_or_quarantined: number;
      ready_bytes: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM storage_instances WHERE storage_role = 'primary' AND lifecycle_state = 'active') AS active_primary,
         (SELECT COUNT(*)::int FROM storage_instances s WHERE storage_role = 'primary' AND lifecycle_state = 'active'
          AND (s.health_status <> 'verified' OR NOT s.allow_reads OR NOT s.allow_new_writes OR NOT EXISTS (
            SELECT 1 FROM storage_probe_runs p WHERE p.instance_id = s.id AND p.probe_kind = 'full_rw' AND p.ok
              AND p.created_at BETWEEN now() - make_interval(secs => $1) AND now()
              AND NOT EXISTS (SELECT 1 FROM storage_probe_runs bad WHERE bad.instance_id = s.id
                AND bad.probe_kind = 'full_rw' AND NOT bad.ok AND bad.created_at >= p.created_at)
          ))) AS unverified,
         (SELECT COUNT(*)::int FROM storage_objects WHERE status = 'ready') AS ready_cnt,
         (SELECT COUNT(*)::int FROM storage_objects WHERE status = 'ready' AND storage_provider_key = $2) AS local_ready_cnt,
         (SELECT COUNT(*)::int FROM storage_objects WHERE status IN ('failed', 'quarantined')) AS failed_or_quarantined,
         COALESCE((SELECT SUM(size_bytes) FROM storage_objects WHERE status = 'ready'), 0)::bigint::text AS ready_bytes`,
      [ttl, LOCAL_STORAGE_PROVIDER_KEY],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.active_primary === 0) {
      if (runtimeSettings.external_storage_enabled) {
        return {
          domain_key: domainKey,
          probe_kind: "passive_metrics",
          status: "unavailable",
          latency_ms: latency,
          summary_en: "External object storage is enabled without an active primary instance (silent local fallback prohibited).",
          summary_zh: "已开启外部对象存储但缺少活跃主实例（严禁静默回退本地盘）。",
          error_code: "EXTERNAL_STORAGE_PRIMARY_MISSING",
          alert_code: "EXTERNAL_STORAGE_PRIMARY_MISSING",
          alert_severity: "critical",
          runbook_hint: "Restore or activate a verified R2/S3 primary instance on /admin/integrations/storage, or auditably switch back to controlled local mode.",
          metrics: { ...r, external_storage_enabled: true },
        };
      }

      const localRoot = resolveValidatedLocalStorageRoot(undefined, { allowTempRootForTest: true });
      const disk = inspectLocalStorageDisk(localRoot, {
        warningFreePct: runtimeSettings.local_warning_free_pct,
        criticalFreePct: runtimeSettings.local_critical_free_pct,
        warningFreeMb: runtimeSettings.local_warning_free_mb,
        criticalFreeMb: runtimeSettings.local_critical_free_mb,
      });

      if (disk.configured) {
        const metrics = {
          ...r,
          external_storage_enabled: false,
          storage_mode: "local_filesystem",
          local_root_dir: disk.root_dir,
          local_writable: disk.writable,
          local_free_mb: disk.free_mb,
          local_total_mb: disk.total_mb,
          local_free_pct: disk.free_pct,
          local_watermark_status: disk.watermark_status,
        };
        if (!disk.writable || disk.watermark_status === "unavailable" || disk.watermark_status === "critical") {
          return {
            domain_key: domainKey,
            probe_kind: "passive_metrics",
            status: "unavailable",
            latency_ms: latency,
            summary_en: !disk.writable
              ? `Controlled local storage directory unavailable: ${disk.error ?? "unwritable"}.`
              : `Controlled local storage disk critically low (${disk.free_mb} MiB / ${disk.free_pct}% free).`,
            summary_zh: !disk.writable
              ? `受控私有本地目录不可用：${disk.error ?? "不可写"}。`
              : `受控私有本地存储磁盘空间严重不足（剩余 ${disk.free_mb} MiB / ${disk.free_pct}%）。`,
            error_code: "LOCAL_STORAGE_DISK_CRITICAL",
            alert_code: "LOCAL_STORAGE_DISK_CRITICAL",
            alert_severity: "critical",
            runbook_hint: "Expand server storage or enable Cloudflare R2/S3 and execute local-to-external zero-downtime migration on /admin/integrations/storage.",
            metrics,
          };
        }
        if (disk.watermark_status === "warning" || r.failed_or_quarantined > 0) {
          const isDiskLow = disk.watermark_status === "warning";
          return {
            domain_key: domainKey,
            probe_kind: "passive_metrics",
            status: "degraded",
            latency_ms: latency,
            summary_en: isDiskLow
              ? `Controlled local storage disk low watermark warning (${disk.free_mb} MiB / ${disk.free_pct}% free).`
              : `${r.failed_or_quarantined} failed or quarantined storage objects in controlled local mode.`,
            summary_zh: isDiskLow
              ? `受控私有本地存储磁盘触发低水位告警（剩余 ${disk.free_mb} MiB / ${disk.free_pct}%）。`
              : `受控私有本地模式下存在 ${r.failed_or_quarantined} 个失败或隔离对象。`,
            error_code: isDiskLow ? "LOCAL_STORAGE_DISK_LOW" : "STORAGE_OBJECT_ERRORS",
            alert_code: isDiskLow ? "LOCAL_STORAGE_DISK_LOW" : "STORAGE_OBJECT_ERRORS",
            alert_severity: "warning",
            runbook_hint: isDiskLow
              ? "Monitor disk growth or migrate to Cloudflare R2/S3 via /admin/integrations/storage."
              : "Inspect quarantined storage_objects on /admin/integrations/storage.",
            metrics,
          };
        }
        return {
          domain_key: domainKey,
          probe_kind: "passive_metrics",
          status: "operational",
          latency_ms: latency,
          summary_en: `Controlled local private storage operational (${r.ready_cnt} objects; ${disk.free_mb} MiB / ${disk.free_pct}% disk free).`,
          summary_zh: `受控私有本地目录运行正常（已就绪 ${r.ready_cnt} 个对象；磁盘可用 ${disk.free_mb} MiB / ${disk.free_pct}%）。`,
          error_code: null,
          alert_code: null,
          alert_severity: null,
          runbook_hint: "Ensure single-instance persistent directory is included in server backups; enable R2/S3 before multi-instance scaling.",
          metrics,
        };
      }

      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "unknown",
        latency_ms: latency,
        summary_en: "No active primary object storage instance configured (cannot report operational).",
        summary_zh: "未配置活跃主对象存储实例（未知状态，不得伪装绿色）。",
        error_code: "STORAGE_PRIMARY_UNCONFIGURED",
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Configure and verify an active primary storage instance on /admin/integrations/storage.",
        metrics: r,
      };
    }
    if (r.unverified && !r.failed_or_quarantined) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "unknown", latency_ms: latency,
        summary_zh: "主存储缺少有效期内的读写实测，请检查实例并重新验证。",
        summary_en: "Active storage lacks a current successful read/write probe.",
        error_code: "STORAGE_PROOF_MISSING", alert_code: "STORAGE_PROOF_MISSING", alert_severity: "warning",
        runbook_hint: "Verify active storage permissions and the most recent full read/write probe.", metrics: r,
      };
    }
    const status: MonitoringStatus = r.failed_or_quarantined > 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `Object storage ready (${r.ready_cnt} objects).` : `${r.failed_or_quarantined} failed or quarantined storage objects.`,
      summary_zh: status === "operational" ? `对象存储正常（就绪对象 ${r.ready_cnt} 个）。` : `存在 ${r.failed_or_quarantined} 个失败或隔离存储对象。`,
      error_code: status === "degraded" ? "STORAGE_OBJECT_ERRORS" : null,
      alert_code: status === "degraded" ? "STORAGE_OBJECT_ERRORS" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Inspect failed/quarantined storage_objects and bucket CORS/presign permissions.",
      metrics: r,
    };
  }


  if (domainKey === "payments") {
    const res = await db.query<{
      live_primary: number; proof_ttl: number; failed_payments: number;
      pay_outbox_dead: number; pay_unknown: number; unresolved_secondary: number; recent_rejected: boolean;
    }>(
      `WITH active_primary AS (
         SELECT m.*,greatest(sk.created_at,wh.created_at) AS credential_active_at
         FROM merchant_instances m
         JOIN merchant_instance_secrets sk ON sk.merchant_instance_id=m.id AND sk.secret_name='secret_key'
           AND sk.status='active' AND sk.revoked_at IS NULL AND sk.rotated_at IS NULL
         JOIN merchant_instance_secrets wh ON wh.merchant_instance_id=m.id AND wh.secret_name='webhook_secret'
           AND wh.status='active' AND wh.revoked_at IS NULL AND wh.rotated_at IS NULL
         WHERE m.status='accepting_new' AND m.provider='stripe' AND m.environment='live' AND m.is_primary_for_new_orders
       ), current_live_events AS (
         SELECT e.*,m.id AS primary_id
         FROM payment_events e JOIN active_primary m ON m.id=e.merchant_instance_id
         WHERE e.provider='stripe' AND e.environment='live'
           AND e.external_account_id=m.external_account_id AND e.encrypted_raw_payload IS NOT NULL
           AND NOT e.matched_via_grace_secret AND e.received_at>=m.credential_active_at
           AND e.processed_at BETWEEN now()-make_interval(secs => $1) AND now()
       ), rejected_receipts AS (
         SELECT e.event_id,e.processed_at FROM current_live_events e
         WHERE EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='payments'
           AND a.action IN ('payment_amount_mismatch','webhook_merchant_mismatch') AND a.after->>'event_id'=e.event_id)
       ), live_receipt AS (
         SELECT max(e.processed_at) AS observed_at FROM current_live_events e
         WHERE e.type IN ('checkout.session.completed','checkout.session.async_payment_succeeded')
           AND e.payload #>> '{data,object,payment_status}'='paid'
           AND NOT EXISTS (SELECT 1 FROM rejected_receipts r WHERE r.event_id=e.event_id)
           AND (
             EXISTS (SELECT 1 FROM payments p JOIN charge_items c ON c.id=p.charge_item_id
               LEFT JOIN inspection_quotes q ON q.id=c.inspection_quote_id
               LEFT JOIN orders o ON o.id=q.order_id
               WHERE p.provider='stripe' AND p.merchant_instance_id=e.primary_id
                 AND p.provider_ref=e.payload #>> '{data,object,id}'
                 AND p.id::text=e.payload #>> '{data,object,metadata,payment_id}'
                 AND p.funds_received_at IS NOT NULL AND NOT coalesce(o.is_test,false)
                 AND p.state IN ('succeeded','partially_refunded','refunded'))
             OR EXISTS (SELECT 1 FROM billing_payment_intents b WHERE b.provider='stripe' AND b.environment='live'
               AND b.merchant_instance_id=e.primary_id AND b.provider_ref=e.payload #>> '{data,object,id}'
               AND b.id::text=e.payload #>> '{data,object,metadata,billing_intent_id}'
               AND b.confirmed_by_server AND b.state IN ('succeeded','partially_refunded','refunded'))
           )
       )
       SELECT
         (SELECT count(*)::int FROM active_primary) AS live_primary,
         EXISTS (SELECT 1 FROM rejected_receipts r CROSS JOIN live_receipt p
           WHERE p.observed_at IS NULL OR r.processed_at>=p.observed_at) AS recent_rejected,
         (SELECT GREATEST(0,floor(EXTRACT(EPOCH FROM (observed_at + make_interval(secs => $1) - clock_timestamp())))::int - 1)
             FROM live_receipt) AS proof_ttl,
         (SELECT count(*)::int FROM payments WHERE state='failed') AS failed_payments,
         (SELECT count(*)::int FROM outbox_events WHERE pool='payment_settlement' AND processed_at IS NULL AND cancelled_at IS NULL AND attempts>=8) AS pay_outbox_dead,
         (SELECT count(*)::int FROM outbox_events WHERE pool='payment_settlement' AND processed_at IS NULL AND cancelled_at IS NULL AND outcome_state='unknown_outcome') AS pay_unknown,
         (SELECT count(*)::int FROM billing_payment_intents b
          JOIN merchant_instances bm ON bm.id=b.merchant_instance_id AND bm.provider='stripe' AND bm.environment='live'
          WHERE b.provider='stripe' AND b.environment='live' AND NOT b.confirmed_by_server
            AND NOT (b.provider_data ? 'checkout_unpaid_event_id')
            AND NOT (b.provider_data @> '{"demo":true}'::jsonb)
            AND (EXISTS (SELECT 1 FROM tickets t WHERE t.org_id=b.org_id AND t.category='payment_refund'
              AND t.details->>'payment_intent_id'=b.id::text
              AND t.details->>'reason' IN ('checkout_creation_unknown','completed_pending_webhook')
              AND t.state NOT IN ('resolved','closed'))
              OR (b.provider_ref IS NULL AND b.provider_data ? 'checkout_submitted_at'
                AND NOT CASE WHEN jsonb_typeof(b.provider_data->'checkout_lease_until')='number'
                    THEN (b.provider_data->>'checkout_lease_until')::numeric > extract(epoch FROM clock_timestamp())*1000
                    ELSE false END))) AS unresolved_secondary`, [ttl],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    const degraded = Boolean(r.pay_outbox_dead || r.pay_unknown || r.unresolved_secondary || r.recent_rejected);
    if (degraded) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "degraded", latency_ms: latency,
        summary_en: `Payments require attention: ${r.pay_outbox_dead} dead jobs, ${r.pay_unknown} unknown jobs and ${r.unresolved_secondary} secondary intents awaiting reconciliation; recent payment callback rejection: ${r.recent_rejected ? "yes" : "no"}.`,
        summary_zh: `支付需要核对：死信 ${r.pay_outbox_dead}，未知作业 ${r.pay_unknown}，待核二次账单 ${r.unresolved_secondary}，近期回执拒收：${r.recent_rejected ? "是" : "否"}。`,
        error_code: "PAYMENT_OUTBOX_DEGRADED", alert_code: "PAYMENT_SETTLEMENT_FAULT", alert_severity: "critical",
        runbook_hint: "Verify original merchant and actual receipt before any manual recovery.", metrics: r,
      };
    }
    if (r.live_primary !== 1 || r.proof_ttl < 10) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "unknown", latency_ms: latency,
        summary_en: "Missing current verified paid checkout evidence from the active Stripe live primary merchant. Sandbox evidence does not qualify.",
        summary_zh: "现用 Stripe 正式主商户缺少有效期内的已验真收款回执，沙盒记录不作替代。",
        error_code: r.live_primary === 0 ? "MERCHANT_UNCONFIGURED" : "PAYMENT_PROOF_MISSING",
        alert_code: null, alert_severity: null,
        runbook_hint: "Review the live primary configuration and verified receipt evidence; do not initiate a payment here.", metrics:r,
      };
    }
    return {
      domain_key: domainKey, probe_kind: "passive_metrics", status: "operational", latency_ms:latency,
      evidence_ttl_seconds:r.proof_ttl,
      summary_en: "Verified recent paid checkout receipt from the active Stripe live primary; no current reconciliation fault.",
      summary_zh: "现用 Stripe 正式主商户有新近已验真收款回执，当前未检出待核对故障。",
      error_code:null,alert_code:null,alert_severity:null,
      runbook_hint:"Review payment settlements and independently approved release evidence separately.",metrics:r,
    };
  }

  if (domainKey === "email") {
    const res = await db.query<{
      enabled_providers: number;
      proven_providers: number; proven_ttl: number; unhealthy_providers: number;
      failed_24h: number; current_faults: number;
      submitted_24h: number;
      delivered_24h: number;
      dead_notify_outbox: number;
    }>(
      `WITH enabled AS (
         SELECT * FROM integration_providers WHERE domain = 'email' AND enabled
           AND lifecycle_state IN ('configured', 'verified', 'enabled')
       ), live_delivery AS (
         SELECT e.provider,e.state,e.provider_message_id,e.updated_at,
           (e.state IN ('failed','unknown','bounced','complained') OR
            (e.state='deferred' AND nullif(e.error_code,'') IS NOT NULL)) AS delivery_fault
         FROM email_deliveries e JOIN notifications n ON n.id=e.notification_id
         JOIN enabled p ON p.provider_key=e.provider AND p.environment='live' AND n.created_at>=p.updated_at
         LEFT JOIN orders o ON o.id=n.order_id
         WHERE NOT coalesce(o.is_test,false)
           AND coalesce(e.provider_message_id,'') NOT LIKE 'demo-%'
           AND coalesce(e.delivery_evidence_note,'') NOT LIKE 'routed_to_test_inbox:%'
           AND coalesce(e.delivery_evidence_note,'') <> 'test_order_prefix_applied'
           AND e.updated_at <= now()
       ), proof AS (
         SELECT e.provider, max(e.updated_at) AS proven_at FROM live_delivery e
         WHERE e.state='delivered' AND nullif(e.provider_message_id,'') IS NOT NULL
           AND e.updated_at >= now() - make_interval(secs => $1)
           AND NOT EXISTS (SELECT 1 FROM live_delivery newer WHERE newer.provider=e.provider
               AND newer.delivery_fault AND newer.updated_at >= e.updated_at)
         GROUP BY e.provider
       )
       SELECT
         (SELECT count(*)::int FROM enabled) AS enabled_providers,
         (SELECT count(*)::int FROM proof) AS proven_providers,
         (SELECT GREATEST(0,floor(EXTRACT(EPOCH FROM (min(proven_at) + make_interval(secs => $1) - clock_timestamp())))::int - 1)
            FROM proof) AS proven_ttl,
         (SELECT count(*)::int FROM integration_providers p WHERE p.domain='email' AND p.enabled
          AND (p.lifecycle_state='degraded' OR p.health_status IN ('error','degraded','blocked'))) AS unhealthy_providers,
         (SELECT count(*)::int FROM live_delivery WHERE delivery_fault AND updated_at >= now() - interval '24 hours') AS failed_24h,
         (SELECT count(DISTINCT f.provider)::int FROM live_delivery f WHERE f.delivery_fault
            AND f.updated_at >= now() - make_interval(secs => $1)
            AND NOT EXISTS (SELECT 1 FROM proof pr WHERE pr.provider=f.provider AND pr.proven_at>f.updated_at)) AS current_faults,
         (SELECT count(*)::int FROM live_delivery WHERE state='submitted' AND updated_at >= now() - interval '24 hours') AS submitted_24h,
         (SELECT count(*)::int FROM live_delivery WHERE state='delivered' AND updated_at >= now() - interval '24 hours') AS delivered_24h,
         (SELECT count(*)::int FROM outbox_events WHERE pool='delivery_notification' AND processed_at IS NULL AND cancelled_at IS NULL AND attempts >= 8) AS dead_notify_outbox`, [ttl],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.unhealthy_providers > 0 || r.dead_notify_outbox > 0 || r.failed_24h >= 5 || r.current_faults > 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "degraded",
        latency_ms: latency,
        summary_en: `Email delivery faults (current_fault_providers=${r.current_faults}, failed_24h=${r.failed_24h}, dead_outbox=${r.dead_notify_outbox}, unhealthy_providers=${r.unhealthy_providers}).`,
        summary_zh: `邮件投递异常（当前投递异常通道=${r.current_faults}，24h 失败/拒收/未知=${r.failed_24h}，死信=${r.dead_notify_outbox}，异常通道=${r.unhealthy_providers}）。`,
        error_code: "EMAIL_DELIVERY_FAULT",
        alert_code: "EMAIL_DELIVERY_FAULT",
        alert_severity: "warning",
        runbook_hint: "Check Postmark/Resend suppression list, provider API health, and failed email deliveries.",
        metrics: r,
      };
    }
    if (r.enabled_providers === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "unknown",
        latency_ms: latency,
        summary_en: "No enabled email provider configured yet (unknown, not green).",
        summary_zh: "尚未启用任何邮件服务商（未知状态，禁止标绿）。",
        error_code: "EMAIL_PROVIDER_UNCONFIGURED",
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Configure and enable Postmark or Resend on /admin/integrations/email.",
        metrics: r,
      };
    }

    if (r.proven_providers !== r.enabled_providers || r.proven_ttl < 10) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "unknown", latency_ms: latency,
        summary_en: "Enabled transactional email providers lack current delivery confirmation. Submission is not delivery.",
        summary_zh: "已启用的事务邮件通道缺少有效期内的送达回执。通道受理不等于送达。",
        error_code: "EMAIL_DELIVERY_PROOF_MISSING", alert_code: "EMAIL_DELIVERY_PROOF_MISSING", alert_severity: "warning",
        runbook_hint: "Check a current verified delivery receipt for the active provider configuration. Do not send a test without authorization.",
        metrics: r,
      };
    }
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status: "operational",
      evidence_ttl_seconds: r.proven_ttl,
      latency_ms: latency,
      summary_en: `Email pipeline operational (${r.enabled_providers} enabled provider(s), 24h delivered=${r.delivered_24h}, submitted=${r.submitted_24h}).`,
      summary_zh: `邮件通道正常（${r.enabled_providers} 个启用通道，24h 送达=${r.delivered_24h}，已提交=${r.submitted_24h}）。`,
      error_code: null,
      alert_code: null,
      alert_severity: null,
      runbook_hint: "Check Postmark/Resend suppression list, provider API health, and failed email deliveries.",
      metrics: r,
    };
  }

  if (domainKey === "whatsapp") {
    const res = await db.query<{ enabled_cnt: number; verified_cnt: number; failed_wa: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM whatsapp_channel_config WHERE enabled = true) AS enabled_cnt,
         (SELECT COUNT(*)::int FROM whatsapp_channel_config WHERE enabled = true AND verification_status = 'verified') AS verified_cnt,
         (SELECT COUNT(*)::int FROM notification_channel_deliveries WHERE channel = 'whatsapp' AND state = 'failed') AS failed_wa`,
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.enabled_cnt === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "disabled",
        latency_ms: latency,
        summary_en: "Optional WhatsApp channel is disabled (does not degrade site readiness).",
        summary_zh: "可选 WhatsApp 通道未启用（不影响整站可用性）。",
        error_code: null,
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Optional capability; configure only when WhatsApp Business API credentials are approved.",
        metrics: r,
      };
    }
    const status: MonitoringStatus = r.verified_cnt === 0 || r.failed_wa > 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? "WhatsApp Business channel operational." : `WhatsApp channel degraded (verified=${r.verified_cnt}, failed=${r.failed_wa}).`,
      summary_zh: status === "operational" ? "WhatsApp 通道运行正常。" : `WhatsApp 通道降级（已认证=${r.verified_cnt}，失败投递=${r.failed_wa}）。`,
      error_code: status === "degraded" ? "WHATSAPP_CHANNEL_DEGRADED" : null,
      alert_code: status === "degraded" ? "WHATSAPP_CHANNEL_DEGRADED" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Verify Meta webhook token & customer opt-in status.",
      metrics: r,
    };
  }

  if (domainKey === "ai_translation") {
    const res = await db.query<{ unverified: number; approved_cnt: number; unhealthy_cnt: number; failed_jobs: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM ai_provider_instances WHERE status = 'approved') AS approved_cnt,
         (SELECT COUNT(*)::int FROM ai_provider_instances a WHERE a.status = 'approved'
          AND (a.last_health_status <> 'verified' OR NOT EXISTS (
            SELECT 1 FROM ai_invocations i WHERE i.instance_id = a.id AND i.environment = a.environment
              AND i.status = 'succeeded' AND NOT i.cache_hit AND NOT i.used_fallback_route
              AND i.invocation_kind IN ('synthetic_translation_test','production_translation')
              AND i.created_at BETWEEN now() - make_interval(secs => $1) AND now()
              AND NOT EXISTS (SELECT 1 FROM ai_invocations bad WHERE bad.instance_id = i.instance_id
                AND bad.environment = i.environment AND bad.created_at >= i.created_at
                AND bad.invocation_kind IN ('synthetic_translation_test','production_translation')
                AND bad.status <> 'succeeded' AND NOT bad.cache_hit)
          ))) AS unverified,
         (SELECT COUNT(*)::int FROM ai_provider_instances WHERE status = 'approved' AND last_health_status IN ('error', 'degraded')) AS unhealthy_cnt,
         (SELECT COUNT(*)::int FROM ai_translation_jobs WHERE status IN ('failed', 'unknown_outcome')) AS failed_jobs`, [ttl],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.approved_cnt === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "disabled",
        latency_ms: latency,
        summary_en: "AI translation provider is not active; manual human translation fallback active.",
        summary_zh: "AI 翻译暂未启用已批准供应商，已自动保持人工翻译兜底。",
        error_code: null,
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Approve an OpenAI/Compatible instance in /admin/integrations/ai when needed.",
        metrics: r,
      };
    }
    if (r.unverified && !r.unhealthy_cnt && !r.failed_jobs) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "unknown", latency_ms: latency,
        summary_zh: "已批准的 AI 实例缺少有效期内的实际翻译成功记录。",
        summary_en: "Approved AI instances lack current successful translation evidence.",
        error_code: "AI_PROOF_MISSING", alert_code: "AI_PROOF_MISSING", alert_severity: "warning",
        runbook_hint: "Review recent translation invocations; verify externally only when authorized.", metrics: r,
      };
    }
    const status: MonitoringStatus = r.unhealthy_cnt > 0 || r.failed_jobs > 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `AI translation healthy (${r.approved_cnt} approved instances).` : `AI translation degraded (unhealthy_providers=${r.unhealthy_cnt}, failed_jobs=${r.failed_jobs}).`,
      summary_zh: status === "operational" ? `AI 翻译服务正常（${r.approved_cnt} 个已批准实例）。` : `AI 翻译降级（异常实例=${r.unhealthy_cnt}，失败任务=${r.failed_jobs}）。`,
      error_code: status === "degraded" ? "AI_TRANSLATION_DEGRADED" : null,
      alert_code: status === "degraded" ? "AI_TRANSLATION_DEGRADED" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Inspect AI provider quota/probe status on /admin/integrations/ai; human draft path stays operational.",
      metrics: r,
    };
  }

  if (domainKey === "ocr") {
    const res = await db.query<{ enabled_providers: number; proven_providers: number; proven_ttl: number; unhealthy_providers: number; failed_ocr: number; stuck_ocr: number; total_ocr: number }>(
      `WITH enabled AS (
         SELECT * FROM integration_providers WHERE domain='ocr' AND enabled
           AND lifecycle_state IN ('configured','verified','enabled')
       ), live_job AS (
         SELECT j.* FROM ocr_jobs j JOIN enabled p ON p.provider_key=j.provider_key AND p.environment='live'
         WHERE NOT j.is_test AND coalesce(j.started_at,j.created_at)>=p.updated_at
       ), proof AS (
         SELECT j.provider_key,max(j.completed_at) AS proven_at FROM live_job j
         WHERE j.state IN ('completed','needs_review') AND j.error_code IS NULL AND j.latency_ms>=0
           AND j.completed_at BETWEEN now() - make_interval(secs => $1) AND now()
           AND NOT EXISTS (SELECT 1 FROM live_job newer WHERE newer.provider_key=j.provider_key
             AND newer.state='failed' AND coalesce(newer.completed_at,newer.started_at,newer.created_at)>j.completed_at
             AND coalesce(newer.completed_at,newer.started_at,newer.created_at)<=now())
         GROUP BY j.provider_key
       )
       SELECT
         (SELECT count(*)::int FROM enabled) AS enabled_providers,
         (SELECT count(*)::int FROM proof) AS proven_providers,
         (SELECT GREATEST(0,floor(EXTRACT(EPOCH FROM (min(proven_at) + make_interval(secs => $1) - clock_timestamp())))::int - 1)
            FROM proof) AS proven_ttl,
         (SELECT count(*)::int FROM integration_providers p WHERE p.domain='ocr' AND p.enabled
          AND (p.lifecycle_state='degraded' OR p.health_status IN ('error','degraded','blocked'))) AS unhealthy_providers,
         (SELECT count(*)::int FROM live_job j WHERE j.state='failed'
          AND coalesce(j.completed_at,j.started_at,j.created_at) BETWEEN now() - interval '24 hours' AND now()
          AND NOT EXISTS (SELECT 1 FROM proof p WHERE p.provider_key=j.provider_key AND
            p.proven_at>coalesce(j.completed_at,j.started_at,j.created_at))) AS failed_ocr,
         (SELECT count(*)::int FROM live_job WHERE state='processing'
           AND coalesce(started_at,created_at)<now() - interval '10 minutes') AS stuck_ocr,
         (SELECT count(*)::int FROM ocr_jobs) AS total_ocr`, [ttl],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.unhealthy_providers > 0 || r.failed_ocr > 0 || r.stuck_ocr > 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "degraded",
        latency_ms: latency,
        summary_en: `OCR degraded (failed=${r.failed_ocr}, stuck=${r.stuck_ocr}, unhealthy_providers=${r.unhealthy_providers}).`,
        summary_zh: `OCR 异常（失败=${r.failed_ocr}，超时=${r.stuck_ocr}，异常通道=${r.unhealthy_providers}）；手工录入仍可用。`,
        error_code: "OCR_QUEUE_DEGRADED",
        alert_code: "OCR_QUEUE_DEGRADED",
        alert_severity: "warning",
        runbook_hint: "Check OCR provider credentials on /admin/integrations/ocr; customer manual entry bypasses OCR.",
        metrics: r,
      };
    }
    if (r.enabled_providers === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "disabled",
        latency_ms: latency,
        summary_en: "Optional OCR provider is disabled; manual form entry remains available.",
        summary_zh: "可选 OCR 服务未启用，手工表单录入正常可用。",
        error_code: null,
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Enable an OCR provider on /admin/integrations/ocr when needed.",
        metrics: r,
      };
    }

    if (!r.enabled_providers || r.proven_providers !== r.enabled_providers || r.proven_ttl < 10) {
      return {
        domain_key: domainKey, probe_kind: "passive_metrics", status: "unknown", latency_ms: latency,
        summary_en: "No current extraction proof for the active OCR configuration. Manual entry remains available.",
        summary_zh: "现用 OCR 配置缺少有效期内的真实提取证据。手工录入仍可用。",
        error_code: "OCR_EXTRACTION_PROOF_MISSING", alert_code: null, alert_severity: null,
        runbook_hint: "Check recent completed extraction from the active provider. Continue with manual entry when necessary.",
        metrics: r,
      };
    }
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status: "operational",
      evidence_ttl_seconds: r.proven_ttl,
      latency_ms: latency,
      summary_en: `OCR queue nominal (${r.enabled_providers} enabled provider(s), failed=${r.failed_ocr}, stuck=${r.stuck_ocr}).`,
      summary_zh: `OCR 队列正常（${r.enabled_providers} 个启用通道，失败=${r.failed_ocr}，超时=${r.stuck_ocr}）。`,
      error_code: null,
      alert_code: null,
      alert_severity: null,
      runbook_hint: "Check OCR provider credentials on /admin/integrations/ocr; customer manual entry bypasses OCR.",
      metrics: r,
    };
  }


  if (domainKey === "logistics_tracking") {
    const res = await db.query<{ active_subs: number; failed_subs: number; open_alerts: number; open_abort_alerts: number; invalid_pushes: number; proof_ttl: number }>(
      `WITH callbacks AS (
         SELECT i.*,t.id AS tracker_id FROM tracking_inbox i
         JOIN tracking_subscriptions s ON s.id=i.subscription_id AND s.provider='kuaidi100' AND s.status='active'
         JOIN tracking_records t ON t.id=s.tracker_id AND t.closed_at IS NULL AND t.sync_state<>'stopped'
         WHERE i.verified_at IS NOT NULL AND i.encrypted_payload IS NOT NULL
           AND i.processed_at BETWEEN now()-make_interval(secs => $1) AND now()
           AND EXISTS (SELECT 1 FROM integration_providers p WHERE p.domain='logistics' AND p.provider_key='kuaidi100'
             AND p.enabled AND p.environment='live' AND p.updated_at<=i.received_at)
       ), usable_callbacks AS (
         SELECT i.* FROM callbacks i WHERE i.error_code IS NULL
           AND EXISTS (SELECT 1 FROM tracking_snapshots snap WHERE snap.tracker_id=i.tracker_id AND snap.source='kuaidi100_push'
             AND snap.fetched_at BETWEEN i.received_at AND i.processed_at)
       ), valid_push AS (SELECT max(processed_at) AS observed_at FROM usable_callbacks)
       SELECT
         (SELECT count(*)::int FROM tracking_subscriptions s JOIN tracking_records t ON t.id=s.tracker_id
              WHERE t.closed_at IS NULL AND s.status='active' AND s.provider='kuaidi100') AS active_subs,
         (SELECT count(DISTINCT t.id)::int FROM tracking_subscriptions s JOIN tracking_records t ON t.id=s.tracker_id
              WHERE t.closed_at IS NULL AND s.provider='kuaidi100'
                AND ((s.status IN ('failed','unknown') AND NOT EXISTS (SELECT 1 FROM tracking_subscriptions r
                      WHERE r.tracker_id=t.id AND r.provider=s.provider AND r.status='active'))
                     OR t.sync_state='stopped')) AS failed_subs,
         (SELECT count(*)::int FROM tracking_alerts WHERE state <> 'resolved') AS open_alerts,
         (SELECT count(*)::int FROM tracking_alerts a JOIN tracking_records t ON t.id=a.tracker_id
             WHERE a.state <> 'resolved' AND a.kind='subscription_aborted' AND t.closed_at IS NULL) AS open_abort_alerts,
         (SELECT count(DISTINCT i.subscription_id)::int FROM callbacks i WHERE i.error_code IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM usable_callbacks u WHERE u.subscription_id=i.subscription_id
              AND u.processed_at>i.processed_at)) AS invalid_pushes,
         (SELECT GREATEST(0,floor(EXTRACT(EPOCH FROM (observed_at + make_interval(secs => $1) - clock_timestamp())))::int - 1)
            FROM valid_push) AS proof_ttl`, [ttl],
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.failed_subs > 0 || r.open_abort_alerts > 0 || r.invalid_pushes > 0) return {
      domain_key:domainKey, probe_kind:"passive_metrics", status:"degraded", latency_ms:latency,
      summary_en:`Tracking requires attention: ${r.failed_subs} open tracker faults, ${r.open_abort_alerts} abort alerts, ${r.invalid_pushes} recent invalid pushes.`,
      summary_zh:`当前物流需核对：未关闭运单的订阅故障 ${r.failed_subs}，中止告警 ${r.open_abort_alerts}，近期无效推送 ${r.invalid_pushes}。`,
      error_code:"TRACKING_SUB_FAILED", alert_code:"TRACKING_SUB_FAILED", alert_severity:"warning",
      runbook_hint:"Review only current carrier subscriptions and their verified events.", metrics:r,
    };
    if (r.proof_ttl < 10) return {
      domain_key:domainKey, probe_kind:"passive_metrics", status:"unknown", latency_ms:latency,
      summary_en:"No current verified push from the enabled live carrier route. Registration alone is not proof.",
      summary_zh:"当前启用的生产物流通道缺少有效期内的验真推送；订阅登记不等于通道已验证。",
      error_code:"TRACKING_PROOF_MISSING", alert_code:null, alert_severity:null,
      runbook_hint:"Continue authorized manual shipping if needed; verify a current callback when available.", metrics:r,
    };
    return {
      domain_key:domainKey, probe_kind:"passive_metrics", status:"operational", latency_ms:latency,
      evidence_ttl_seconds:r.proof_ttl,
      summary_en:`Recent verified carrier push on an open tracker (${r.active_subs} active subscriptions).`,
      summary_zh:`当前运单有新近验真物流推送（活跃订阅 ${r.active_subs}）。`,
      error_code:null,alert_code:null,alert_severity:null,
      runbook_hint:"Check the individual tracker for its last verified event.",metrics:r,
    };
  }

  if (domainKey === "capture_devices") {
    const res = await db.query<{ approved_cnt: number; online_cnt: number; fault_cnt: number; active_leases: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM warehouse_devices WHERE approval_status = 'approved') AS approved_cnt,
         (SELECT COUNT(*)::int FROM warehouse_devices WHERE approval_status = 'approved' AND online_status = 'online') AS online_cnt,
         (SELECT COUNT(*)::int FROM warehouse_devices WHERE approval_status = 'approved' AND online_status IN ('fault', 'calibration_expired')) AS fault_cnt,
         (SELECT COUNT(*)::int FROM device_control_leases WHERE status = 'active' AND expires_at > now()) AS active_leases`,
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.approved_cnt === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "passive_metrics",
        status: "unknown",
        latency_ms: latency,
        summary_en: "No approved warehouse capture/scan devices registered yet (unknown, not green).",
        summary_zh: "尚无已批准在用摄影/扫码设备（未知状态，不伪装绿色）。",
        error_code: "NO_APPROVED_CAPTURE_DEVICES",
        alert_code: null,
        alert_severity: null,
        runbook_hint: "Approve warehouse devices in Workstation & Device console prior to warehouse shift.",
        metrics: r,
      };
    }
    const status: MonitoringStatus = r.fault_cnt > 0 || r.online_cnt === 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `Capture devices online (${r.online_cnt}/${r.approved_cnt}).` : `Capture device warning: online=${r.online_cnt}/${r.approved_cnt}, faults=${r.fault_cnt}.`,
      summary_zh: status === "operational" ? `摄影设备在线（${r.online_cnt}/${r.approved_cnt}）。` : `摄影设备降级：在线 ${r.online_cnt}/${r.approved_cnt}，故障/超期校准 ${r.fault_cnt}。`,
      error_code: status === "degraded" ? "CAPTURE_DEVICE_OFFLINE_OR_FAULT" : null,
      alert_code: status === "degraded" ? "CAPTURE_DEVICE_OFFLINE_OR_FAULT" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Check warehouse Wi-Fi pairing & PC capture camera leases.",
      metrics: r,
    };
  }

  if (domainKey === "worker_pools") {
    const res = await db.query<{ fresh_workers: number; pending_cnt: number; dead_cnt: number; unknown_cnt: number; paused_schedules: number; missed_runs: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM worker_heartbeats WHERE last_heartbeat_at >= now() - interval '90 seconds' AND status IN ('running', 'draining')) AS fresh_workers,
         (SELECT COUNT(*)::int FROM outbox_events WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state = 'normal' AND attempts < 8) AS pending_cnt,
         (SELECT COUNT(*)::int FROM outbox_events WHERE processed_at IS NULL AND cancelled_at IS NULL AND attempts >= 8) AS dead_cnt,
         (SELECT COUNT(*)::int FROM outbox_events WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state = 'unknown_outcome') AS unknown_cnt,
         (SELECT COUNT(*)::int FROM scheduled_job_checkpoints WHERE paused = true) AS paused_schedules,
         COALESCE((SELECT SUM(missed_runs_detected)::int FROM scheduled_job_checkpoints), 0) AS missed_runs`,
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    if (r.fresh_workers === 0) {
      return {
        domain_key: domainKey,
        probe_kind: "external_heartbeat",
        status: "unavailable",
        latency_ms: latency,
        summary_en: `No active Worker heartbeat within 90s (pending_jobs=${r.pending_cnt}, dead=${r.dead_cnt}).`,
        summary_zh: `90 秒内未检测到活跃 Worker 心跳（待处理任务=${r.pending_cnt}，死信=${r.dead_cnt}）。`,
        error_code: "WORKER_HEARTBEAT_STALE",
        alert_code: "WORKER_DOWN_NO_HEARTBEAT",
        alert_severity: "critical",
        runbook_hint: "Restart `npm run worker` service, verify DB pool connectivity, and check /admin/operations for stuck leases.",
        metrics: r,
      };
    }
    const status: MonitoringStatus = r.dead_cnt > 0 || r.unknown_cnt > 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "external_heartbeat",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `Worker pools active (${r.fresh_workers} lanes alive, pending=${r.pending_cnt}).` : `Worker queues have dead=${r.dead_cnt}, unknown_outcome=${r.unknown_cnt}.`,
      summary_zh: status === "operational" ? `Worker 执行池活跃（${r.fresh_workers} 通道在线，待处理=${r.pending_cnt}）。` : `Worker 队列存在死信=${r.dead_cnt} 或未知外部状态=${r.unknown_cnt}。`,
      error_code: status === "degraded" ? "WORKER_DEAD_OR_UNKNOWN_JOBS" : null,
      alert_code: status === "degraded" ? "WORKER_DEAD_OR_UNKNOWN_JOBS" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Inspect dead/unknown_outcome jobs in /admin/operations and reconcile before safe-retry.",
      metrics: r,
    };
  }

  if (domainKey === "pdf_rendering") {
    const res = await db.query<{ failed_cnt: number; stale_claimed: number; queued_cnt: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM report_render_jobs WHERE status = 'failed') AS failed_cnt,
         (SELECT COUNT(*)::int FROM report_render_jobs WHERE status = 'claimed' AND lease_expires_at < now()) AS stale_claimed,
         (SELECT COUNT(*)::int FROM report_render_jobs WHERE status = 'queued') AS queued_cnt`,
    );
    const r = res.rows[0];
    const latency = Math.max(1, Date.now() - t0);
    const status: MonitoringStatus = r.failed_cnt > 0 || r.stale_claimed > 0 ? "degraded" : "operational";
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status,
      latency_ms: latency,
      summary_en: status === "operational" ? `PDF rendering queue healthy (queued=${r.queued_cnt}).` : `PDF rendering faults (failed=${r.failed_cnt}, stale_claimed=${r.stale_claimed}).`,
      summary_zh: status === "operational" ? `PDF 渲染队列正常（排队=${r.queued_cnt}）。` : `PDF 渲染异常（失败=${r.failed_cnt}，过期锁=${r.stale_claimed}）。`,
      error_code: status === "degraded" ? "PDF_RENDER_FAULT" : null,
      alert_code: status === "degraded" ? "PDF_RENDER_FAULT" : null,
      alert_severity: status === "degraded" ? "warning" : null,
      runbook_hint: "Inspect failed report_render_jobs and verify Chromium/font assets + temp disk space.",
      metrics: r,
    };
  }


  if (domainKey === "temp_disk_runtime") {
    const host = getHostRuntimeMetrics();
    const latency = Math.max(1, Date.now() - t0);
    const assessment = classifyTempDisk(host);
    return {
      domain_key: domainKey,
      probe_kind: "active_safe_probe",
      status: assessment.status,
      latency_ms: latency,
      summary_en: assessment.status === "unknown" ? "Temporary disk capacity could not be measured (unknown, not green)." :
        `Tmp disk free ${host.tmp_free_mb} MiB (${host.tmp_free_pct}%), Node RSS ${host.rss_mb} MiB, load1=${host.load_avg_1m}.`,
      summary_zh: assessment.status === "unknown" ? "无法测量临时盘容量（未知状态，不得显示正常）。" :
        `临时盘可用 ${host.tmp_free_mb} MiB（${host.tmp_free_pct}%），Node RSS ${host.rss_mb} MiB，负载 ${host.load_avg_1m}。`,
      error_code: assessment.code,
      alert_code: assessment.code,
      alert_severity: assessment.severity,
      runbook_hint: "Verify the worker's temporary filesystem and use only approved cleanup or capacity procedures.",
      metrics: assessment.status === "unknown" ? { ...host, tmp_free_mb: null, tmp_total_mb: null, tmp_free_pct: null } : host,
    };
  }

  // backup_recovery
  const res = await db.query<{
    latest_id: string | null;
    latest_status: string | null;
    independent_copy_verified: boolean | null;
    latest_created_at: Date | null;
    passed_ver_cnt: number;
  }>(
    `SELECT
       (SELECT id FROM backup_runs ORDER BY created_at DESC LIMIT 1) AS latest_id,
       (SELECT status FROM backup_runs ORDER BY created_at DESC LIMIT 1) AS latest_status,
       EXISTS (SELECT 1 FROM trusted_restore_verifications WHERE backup_run_id = (SELECT id FROM backup_runs ORDER BY created_at DESC LIMIT 1)) AS independent_copy_verified,
       (SELECT created_at FROM backup_runs ORDER BY created_at DESC LIMIT 1) AS latest_created_at,
       (SELECT COUNT(*)::int FROM trusted_restore_verifications v
        WHERE v.backup_run_id = (SELECT id FROM backup_runs ORDER BY created_at DESC LIMIT 1)) AS passed_ver_cnt`,
  );
  const r = res.rows[0];
  const latency = Math.max(1, Date.now() - t0);
  if (!r.latest_id) {
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status: "unknown",
      latency_ms: latency,
      summary_en: "No backup & restore verification run recorded yet (unknown, not green).",
      summary_zh: "尚无系统备份与隔离恢复验证记录（未知状态，禁止标绿）。",
      error_code: "BACKUP_UNVERIFIED",
      alert_code: null,
      alert_severity: null,
      runbook_hint: "Run backup and isolated restore verification on /admin/backups.",
      metrics: r,
    };
  }
  if (r.latest_status === "failed") {
    return {
      domain_key: domainKey,
      probe_kind: "passive_metrics",
      status: "degraded",
      latency_ms: latency,
      summary_en: "Latest backup run failed integrity check.",
      summary_zh: "最近一次系统备份完整性校验失败。",
      error_code: "BACKUP_RUN_FAILED",
      alert_code: "BACKUP_RUN_FAILED",
      alert_severity: "critical",
      runbook_hint: "Open /admin/backups, inspect missing object error summary, and re-run backup + restore verification.",
      metrics: r,
    };
  }
  const proof = await recoveryObjective(db, false);
  const verifiedOk = r.latest_status === "restore_verified" && r.independent_copy_verified === true && r.passed_ver_cnt > 0
    && proof?.backup_run_id === r.latest_id && proof.meets_target === true;
  const overdue = proof?.backup_run_id === r.latest_id && !proof.meets_target;
  return {
    domain_key: domainKey,
    probe_kind: "passive_metrics",
    status: verifiedOk ? "operational" : "degraded",
    latency_ms: latency,
    summary_en: overdue ? "Backup age or measured RPO/RTO exceeds the configured recovery objective." : verifiedOk ? "Latest backup has distinct copy and zero-resurrection restore proof." : `Latest backup is '${r.latest_status}' awaiting independent copy / restore verification.`,
    summary_zh: overdue ? "备份时效或实测 RPO/RTO 未满足现行恢复目标。" : verifiedOk ? "最近一次备份已完成独立副本核验与零复活隔离恢复验证。" : `最近备份处于 ${r.latest_status}，尚未闭环独立副本或隔离恢复演练。`,
    error_code: verifiedOk ? null : overdue ? "BACKUP_OBJECTIVE_MISSED" : "BACKUP_DRILL_INCOMPLETE",
    alert_code: verifiedOk ? null : overdue ? "BACKUP_OBJECTIVE_MISSED" : "BACKUP_DRILL_INCOMPLETE",
    alert_severity: verifiedOk ? null : overdue ? "critical" : "warning",
    runbook_hint: "Execute isolated restore drill via /admin/backups.",
    metrics: { ...r, proof },
  };
}

export async function runMonitoringProbeSweep(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  return probeMonitoringDomains(db, actor, probeSweepSchema.parse(rawInput ?? {}));
}

export async function runScheduledMonitoringSweep() {
  return transaction((db) => probeMonitoringDomains(db, null, probeSweepSchema.parse({})));
}

// Use the runner's explicit source connection, never the web pool or a dispatch endpoint.
export async function recordBackupProbe(db: DB) {
  return probeMonitoringDomains(db, null, probeSweepSchema.parse({ domains: ["backup_recovery"] }));
}

async function probeMonitoringDomains(db: DB, actor: Actor | null, input: z.output<typeof probeSweepSchema>) {
  await lock(db, "monitoring:probe_sweep");
  const domainKeys = assertValidDomainKeys(input.domains);

  const channelsRes = await db.query<{ channel_key: string; enabled: boolean; min_severity: string; has_target: boolean }>(
    `SELECT channel_key, enabled, min_severity, (endpoint_ciphertext IS NOT NULL) AS has_target
     FROM monitoring_alert_channels
     WHERE enabled = true`,
  );

  const insertedSnapshots: unknown[] = [];
  for (const dk of domainKeys) {
    const res = await runSingleDomainProbe(db, dk, input.freshness_ttl_seconds);
    const snap = await one(
      db,
      `INSERT INTO monitoring_probe_snapshots (
         id, domain_key, probe_kind, status, latency_ms, freshness_ttl_seconds, observed_at,
         summary_en, summary_zh, error_code, metrics_json, triggered_by
       ) VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10::jsonb, $11)
       RETURNING *`,
      [
        uuid(),
        res.domain_key,
        res.probe_kind,
        res.status,
        res.latency_ms,
        Math.min(input.freshness_ttl_seconds, res.evidence_ttl_seconds ?? input.freshness_ttl_seconds),
        res.summary_en,
        res.summary_zh,
        res.error_code,
        JSON.stringify(res.metrics),
        actor?.id ?? null,
      ],
    );
    insertedSnapshots.push(snap);

    if ((res.status === "unavailable" || res.status === "degraded" || res.status === "unknown") && res.alert_code && res.alert_severity) {
      const dedupKey = `${res.domain_key}:${res.alert_code}`;
      const existing = (
        await db.query<{ id: string }>(
          `SELECT id FROM monitoring_alerts WHERE dedup_key = $1 AND status IN ('open', 'acknowledged') LIMIT 1`,
          [dedupKey],
        )
      ).rows[0];
      const matchingChannels = channelsRes.rows.filter(
        (ch) => ch.has_target && severityMeetsMinimum(res.alert_severity!, ch.min_severity),
      );
      const extStatus = matchingChannels.length > 0 ? "queued" : "not_configured";
      if (existing) {
        await db.query(
          `UPDATE monitoring_alerts
           SET last_seen_at = now(),
               occurrence_count = occurrence_count + 1,
               severity = $2,
               summary = $3,
               external_channel_status = CASE
                 WHEN external_channel_status IN ('dispatching', 'delivered', 'unknown')
                   OR external_dispatch_attempts >= $5
                   OR (external_channel_status = 'failed' AND external_dispatch_attempts = 0)
                 THEN external_channel_status ELSE $4 END,
               updated_at = now()
           WHERE id = $1 AND status IN ('open', 'acknowledged')`,
          [existing.id, res.alert_severity, res.summary_en, extStatus, maxAlertDispatchAttempts],
        );
      } else {
        await db.query(
          `INSERT INTO monitoring_alerts (
             id, dedup_key, domain_key, severity, status, alert_code, title_en, title_zh, summary, runbook_hint,
             external_channel_status, linked_entity_type, linked_entity_id
           ) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, $8, $9, $10, 'monitoring_domain', $3)`,
          [
            uuid(),
            dedupKey,
            res.domain_key,
            res.alert_severity,
            res.alert_code,
            `${DOMAIN_META.get(res.domain_key)?.label_en ?? res.domain_key}: ${res.alert_code}`,
            `${DOMAIN_META.get(res.domain_key)?.label_zh ?? res.domain_key}: ${res.alert_code}`,
            res.summary_en,
            res.runbook_hint,
            extStatus,
          ],
        );
      }
    } else if (res.status === "operational" || res.status === "disabled") {
      await db.query(
        `UPDATE monitoring_alerts
         SET status = 'resolved',
             resolved_at = now(),
             resolution_source = 'probe_recovery',
             updated_at = now()
         WHERE domain_key = $1 AND status IN ('open', 'acknowledged')`,
        [res.domain_key],
      );
    }
  }

  await audit(db, actor, "run_monitoring_probe_sweep", "monitoring_probe_snapshots", actor?.id ?? null, {
    domains_probed: domainKeys.length,
    freshness_ttl_seconds: input.freshness_ttl_seconds,
  });

  return { probed_count: insertedSnapshots.length, snapshots: insertedSnapshots };
}

export async function getMonitoringOverview(db: DB, actor: Actor) {
  role(actor, "super_admin");
  return readMonitoringOverview(db);
}

async function readMonitoringOverview(db: DB) {
  const snapRows = (
    await db.query<{
      id: string;
      domain_key: MonitoringDomainKey;
      probe_kind: string;
      status: MonitoringStatus;
      latency_ms: number | null;
      freshness_ttl_seconds: number;
      observed_at: Date;
      summary_en: string;
      summary_zh: string;
      error_code: string | null;
      metrics_json: Record<string, unknown>;
    }>(
      `SELECT DISTINCT ON (domain_key)
         id, domain_key, probe_kind, status, latency_ms, freshness_ttl_seconds, observed_at,
         summary_en, summary_zh, error_code, metrics_json
       FROM monitoring_probe_snapshots
       ORDER BY domain_key ASC, observed_at DESC`,
    )
  ).rows;
  const byDomain = new Map(snapRows.map((r) => [r.domain_key, r]));

  const alertsRes = await db.query(
    `SELECT * FROM monitoring_alerts
     ORDER BY (status = 'open') DESC, (status = 'acknowledged') DESC, last_seen_at DESC LIMIT 40`,
  );
  const channelsRes = await db.query(
    `SELECT channel_key, channel_type, display_name, endpoint_masked, enabled, min_severity,
            last_delivery_status, last_delivery_at, last_error_code, updated_by, updated_at,
            (endpoint_ciphertext IS NOT NULL) AS has_endpoint_secret
     FROM monitoring_alert_channels ORDER BY channel_key ASC`,
  );
  const checksRes = await db.query(
    `SELECT * FROM ops_periodic_check_runs ORDER BY created_at DESC LIMIT 20`,
  );

  const nowMs = Date.now();
  let staleCount = 0;
  let hasCriticalUnavailable = false;
  let hasCriticalDegraded = false;
  let hasCriticalUnknownOrStale = false;

  const domains = MONITORING_DOMAINS.map((meta) => {
    const snap = byDomain.get(meta.key) ?? null;
    if (!snap) {
      staleCount += 1;
      if (meta.critical) hasCriticalUnknownOrStale = true;
      return {
        domain_key: meta.key,
        label_en: meta.label_en,
        label_zh: meta.label_zh,
        critical: meta.critical,
        effective_status: "unknown" as const,
        raw_status: "unknown" as const,
        is_stale: true,
        age_seconds: null,
        freshness_ttl_seconds: 300,
        latency_ms: null,
        observed_at: null,
        summary_en: "No probe snapshot recorded yet (unknown, not green).",
        summary_zh: "尚无真实探针样本（未知状态，不显示绿色正常）。",
        error_code: null,
        metrics: {},
      };
    }

    const ageSeconds = Math.max(0, Math.round((nowMs - new Date(snap.observed_at).getTime()) / 1000));
    const isStale = ageSeconds > snap.freshness_ttl_seconds;
    if (isStale) staleCount += 1;

    const effectiveStatus = isStale ? ("stale_unknown" as const) : snap.status;
    if (meta.critical) {
      if (effectiveStatus === "unavailable") hasCriticalUnavailable = true;
      else if (effectiveStatus === "degraded") hasCriticalDegraded = true;
      else if (effectiveStatus === "unknown" || effectiveStatus === "stale_unknown") hasCriticalUnknownOrStale = true;
    }

    return {
      domain_key: meta.key,
      label_en: meta.label_en,
      label_zh: meta.label_zh,
      critical: meta.critical,
      effective_status: effectiveStatus,
      raw_status: snap.status,
      is_stale: isStale,
      age_seconds: ageSeconds,
      freshness_ttl_seconds: snap.freshness_ttl_seconds,
      latency_ms: snap.latency_ms,
      observed_at: snap.observed_at,
      summary_en: isStale ? `Stale telemetry (${ageSeconds}s > ${snap.freshness_ttl_seconds}s TTL): ${snap.summary_en}` : snap.summary_en,
      summary_zh: isStale ? `指标已过期陈旧（${ageSeconds}s > ${snap.freshness_ttl_seconds}s TTL）：${snap.summary_zh}` : snap.summary_zh,
      error_code: snap.error_code,
      metrics: snap.metrics_json ?? {},
    };
  });

  let overallStatus: "operational" | "degraded" | "unavailable" | "unknown" = "operational";
  if (hasCriticalUnavailable) overallStatus = "unavailable";
  else if (hasCriticalDegraded) overallStatus = "degraded";
  else if (hasCriticalUnknownOrStale) overallStatus = "unknown";

  const alerts = alertsRes.rows as Array<{ status: string; severity: string }>;
  const openAlertsCount = alerts.filter((a) => a.status !== "resolved").length;
  const criticalAlertsCount = alerts.filter((a) => a.status !== "resolved" && a.severity === "critical").length;

  return {
    overall_status: overallStatus,
    stale_domains_count: staleCount,
    open_alerts_count: openAlertsCount,
    critical_alerts_count: criticalAlertsCount,
    domains,
    alerts: alertsRes.rows,
    channels: channelsRes.rows,
    periodic_checks: checksRes.rows,
    host_runtime: getHostRuntimeMetrics(),
  };
}

export async function acknowledgeMonitoringAlert(
  db: DB,
  actor: Actor,
  alertId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = ackAlertSchema.parse(rawInput ?? {});

  const current = (
    await db.query<{ id: string; status: string; domain_key: string; alert_code: string }>(
      `SELECT id, status, domain_key, alert_code FROM monitoring_alerts WHERE id = $1 FOR UPDATE`,
      [alertId],
    )
  ).rows[0];
  guard(current, "MONITORING_ALERT_NOT_FOUND", "Monitoring alert not found.", 404);
  guard(current.status !== "resolved", "INVALID_STATE_TRANSITION", "Resolved alerts cannot be re-acknowledged.", 409);

  const updated = await one(
    db,
    `UPDATE monitoring_alerts
     SET status = 'acknowledged',
         acknowledged_by = $2,
         acknowledged_at = coalesce(acknowledged_at, now()),
         ack_note = coalesce($3, ack_note),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [alertId, actor.id, input.note ?? null],
  );
  await audit(db, actor, "acknowledge_monitoring_alert", "monitoring_alerts", alertId, {
    domain_key: current.domain_key,
    alert_code: current.alert_code,
  });
  return { alert: updated };
}

export async function resolveMonitoringAlert(
  db: DB,
  actor: Actor,
  alertId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = resolveAlertSchema.parse(rawInput ?? {});

  const current = (
    await db.query<{ id: string; status: string; domain_key: MonitoringDomainKey; alert_code: string }>(
      `SELECT id, status, domain_key, alert_code FROM monitoring_alerts WHERE id = $1 FOR UPDATE`,
      [alertId],
    )
  ).rows[0];
  guard(current, "MONITORING_ALERT_NOT_FOUND", "Monitoring alert not found.", 404);
  guard(current.status !== "resolved", "INVALID_STATE_TRANSITION", "Alert is already resolved.", 409);

  // Re-evaluate the actual live domain probe so operators cannot fake recovery while the fault remains!
  const liveProbe = await runSingleDomainProbe(db, current.domain_key);
  await db.query(
    `INSERT INTO monitoring_probe_snapshots (
       id, domain_key, probe_kind, status, latency_ms, freshness_ttl_seconds, observed_at,
       summary_en, summary_zh, error_code, metrics_json, triggered_by
     ) VALUES ($1, $2, $3, $4, $5, 300, now(), $6, $7, $8, $9::jsonb, $10)`,
    [
      uuid(),
      liveProbe.domain_key,
      liveProbe.probe_kind,
      liveProbe.status,
      liveProbe.latency_ms,
      liveProbe.summary_en,
      liveProbe.summary_zh,
      liveProbe.error_code,
      JSON.stringify(liveProbe.metrics),
      actor.id,
    ],
  );

  guard(
    liveProbe.status === "operational" || liveProbe.status === "disabled",
    "MONITORING_ALERT_FAULT_STILL_ACTIVE",
    `Cannot resolve alert while domain '${current.domain_key}' live probe status is '${liveProbe.status}'.`,
    409,
  );

  const updated = await one(
    db,
    `UPDATE monitoring_alerts
     SET status = 'resolved',
         resolved_by = $2,
         resolved_at = now(),
         resolution_source = 'operator_verified_recovery',
         ack_note = coalesce($3, ack_note),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [alertId, actor.id, input.note ?? null],
  );
  await audit(db, actor, "resolve_monitoring_alert", "monitoring_alerts", alertId, {
    domain_key: current.domain_key,
    live_probe_status: liveProbe.status,
  });
  return { alert: updated, verified_probe_status: liveProbe.status };
}

export async function updateMonitoringAlertChannel(
  db: DB,
  actor: Actor,
  channelKey: string,
  rawInput: unknown,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = updateChannelSchema.parse(rawInput ?? {});

  const current = (
    await db.query<{
      channel_key: string;
      channel_type: string;
      endpoint_masked: string | null;
      endpoint_ciphertext: Buffer | null;
      min_severity: string;
    }>(
      `SELECT channel_key, channel_type, endpoint_masked, endpoint_ciphertext, min_severity
       FROM monitoring_alert_channels WHERE channel_key = $1 FOR UPDATE`,
      [channelKey],
    )
  ).rows[0];
  guard(current, "NOT_FOUND", "Monitoring alert channel not found.", 404);

  let nextMasked = current.endpoint_masked;
  let nextCiphertext = current.endpoint_ciphertext;
  if (input.endpoint_url === null) {
    nextMasked = null;
    nextCiphertext = null;
  } else if (input.endpoint_url !== undefined) {
    nextMasked = current.channel_type === "webhook" ? validateAndMaskExternalWebhookUrl(input.endpoint_url) : input.endpoint_url.trim();
    nextCiphertext = seal(input.endpoint_url.trim());
  }

  if (input.enabled) {
    guard(
      Boolean(nextMasked && nextCiphertext),
      "VALIDATION_FAILED",
      "Endpoint URL must be configured before enabling an external alert channel.",
      422,
    );
  }

  const nextDeliveryStatus = !input.enabled || !nextMasked ? "unconfigured" : "untested";
  const updated = await one(
    db,
    `UPDATE monitoring_alert_channels
     SET enabled = $2,
         endpoint_masked = $3,
         endpoint_ciphertext = $4,
         min_severity = $5,
         last_delivery_status = $6,
         updated_by = $7,
         updated_at = now()
     WHERE channel_key = $1
     RETURNING channel_key, channel_type, display_name, endpoint_masked, enabled, min_severity,
               last_delivery_status, last_delivery_at, last_error_code, updated_by, updated_at,
               (endpoint_ciphertext IS NOT NULL) AS has_endpoint_secret`,
    [channelKey, input.enabled, nextMasked, nextCiphertext, input.min_severity ?? current.min_severity, nextDeliveryStatus, actor.id],
  );
  await audit(db, actor, "update_monitoring_alert_channel", "monitoring_alert_channels", null, {
    channel_key: channelKey,
    enabled: input.enabled,
    min_severity: input.min_severity ?? current.min_severity,
    endpoint_masked: nextMasked,
  });
  return { channel: updated };
}

type AlertDispatchOptions = { fetchImpl?: typeof fetch; skipDnsForTest?: boolean };

export async function dispatchQueuedMonitoringAlerts(actor: Actor, sessionHash: string, options?: AlertDispatchOptions) {
  role(actor, "super_admin");
  await transaction((db) => requireStaffMfa(db, actor, sessionHash, 15));
  return dispatchMonitoringAlerts(actor, options);
}

export async function runScheduledMonitoringDispatch() {
  return dispatchMonitoringAlerts(null);
}

async function dispatchMonitoringAlerts(actor: Actor | null, options?: AlertDispatchOptions) {
  const fetchFn = options?.fetchImpl ?? fetch;
  const skipDns = process.env.NODE_ENV === "test" && options?.skipDnsForTest;
  const counts = { queued_count: 0, delivered_count: 0, failed_count: 0, unknown_count: 0 };

  const abandoned = await pool.query(
    `UPDATE monitoring_alerts SET external_channel_status = 'unknown', updated_at = now()
     WHERE status IN ('open', 'acknowledged') AND external_channel_status = 'dispatching'
       AND external_dispatch_started_at <= now() - make_interval(secs => $1)`,
    [abandonDispatchAfterSeconds],
  );
  const abandonedCount = abandoned.rowCount ?? 0;
  counts.unknown_count += abandonedCount;

  for (let i = 0; i < 20; i += 1) {
    const alert = (await pool.query<{
      id: string;
      domain_key: string;
      severity: string;
      alert_code: string;
      title_en: string;
      summary: string;
      external_dispatch_attempts: number;
    }>(
      `WITH next_alert AS (
         SELECT id FROM monitoring_alerts
         WHERE status IN ('open', 'acknowledged') AND external_channel_status = 'queued'
           AND external_dispatch_attempts < $1
         ORDER BY last_seen_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       UPDATE monitoring_alerts AS a
       SET external_channel_status = 'dispatching', external_dispatch_started_at = now(),
           external_dispatch_attempts = external_dispatch_attempts + 1, updated_at = now()
       FROM next_alert WHERE a.id = next_alert.id
       RETURNING a.id, a.domain_key, a.severity, a.alert_code, a.title_en, a.summary, a.external_dispatch_attempts`,
      [maxAlertDispatchAttempts],
    )).rows[0];
    if (!alert) break;
    counts.queued_count += 1;

    const targets = (await pool.query<{ channel_key: string; min_severity: string; endpoint_ciphertext: Buffer }>(
      `SELECT channel_key, min_severity, endpoint_ciphertext FROM monitoring_alert_channels
       WHERE enabled AND channel_type = 'webhook' AND endpoint_ciphertext IS NOT NULL ORDER BY channel_key`,
    )).rows.filter((ch) => severityMeetsMinimum(alert.severity, ch.min_severity));

    let delivered = false;
    let uncertain = false;
    for (const channel of targets) {
      let errorCode: string | null = null;
      let requestStarted = false;
      try {
        const targetUrl = unseal(channel.endpoint_ciphertext);
        if (skipDns) validateAndMaskExternalWebhookUrl(targetUrl);
        else await assertSafeStorageEndpointDns(targetUrl, { allowInsecureLoopbackForTest: false });
        requestStarted = true;
        const response = await fetchFn(targetUrl, {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "user-agent": "QC-Warehouse-Monitoring/1.0",
            "idempotency-key": `${alert.id}:${channel.channel_key}`,
          },
          body: JSON.stringify({
            alert_id: alert.id,
            domain_key: alert.domain_key,
            severity: alert.severity,
            alert_code: alert.alert_code,
            title: alert.title_en,
            summary: alert.summary,
          }),
          signal: AbortSignal.timeout(alertDispatchTimeoutMs),
        });
        if (response.ok) delivered = true;
        else {
          errorCode = `HTTP_${response.status}`;
          uncertain ||= response.status >= 500 || response.status === 408;
        }
      } catch (error) {
        uncertain ||= requestStarted;
        errorCode = error instanceof Error ? error.name : "WEBHOOK_DELIVERY_ERROR";
      }
      await pool.query(
        `UPDATE monitoring_alert_channels
         SET last_delivery_status = $2, last_delivery_at = now(), last_error_code = $3, updated_at = now()
         WHERE channel_key = $1`,
        [channel.channel_key, errorCode === null ? "delivered" : "failed", errorCode?.slice(0, 80) ?? null],
      );
    }

    const status = delivered ? "delivered" : uncertain ? "unknown" : targets.length > 0 ? "failed" : "not_configured";
    if (status === "delivered") counts.delivered_count += 1;
    if (status === "unknown") counts.unknown_count += 1;
    if (status === "failed") counts.failed_count += 1;
    await pool.query(
      `UPDATE monitoring_alerts SET external_channel_status = $3,
          external_notified_at = CASE WHEN $3 = 'delivered' THEN now() ELSE external_notified_at END,
          updated_at = now()
       WHERE id = $1 AND external_dispatch_attempts = $2
         AND status IN ('open', 'acknowledged') AND external_channel_status = 'dispatching'`,
      [alert.id, alert.external_dispatch_attempts, status],
    );
  }

  if (actor || counts.queued_count || counts.unknown_count) {
    await audit(pool, actor, "dispatch_queued_monitoring_alerts", "monitoring_alerts", actor?.id ?? null, counts);
  }
  return { ...counts, abandoned_count: abandonedCount };
}

export async function runPeriodicOpsCheck(db: DB, actor: Actor, rawInput: unknown, sessionHash: string) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = periodicCheckSchema.parse(rawInput ?? {});
  guard(
    input.cadence === "daily" || input.cadence === "weekly" || input.cadence === "monthly",
    "MONITORING_CHECK_CADENCE_INVALID",
    "Periodic check cadence must be one of: daily, weekly, monthly.",
    422,
  );
  return recordPeriodicOpsCheck(db, actor, input.cadence);
}

export async function runScheduledPeriodicOpsCheck(cadence: InspectionCadence) {
  return transaction(async (db) => {
    const period = await one<{ period_start: string; next_due_at: Date }>(db,
      `WITH boundary AS (SELECT date_trunc($1, now() AT TIME ZONE $2) AS local_start)
       SELECT local_start::date::text AS period_start,
              (local_start + ('1 ' || $1)::interval) AT TIME ZONE $2 AS next_due_at FROM boundary`,
      [inspectionPeriods[cadence], monitoringTimeZone],
    );
    await lock(db, `monitoring:inspection:${cadence}:${period.period_start}`);
    const existing = await db.query(
      `SELECT id FROM ops_periodic_check_runs WHERE cadence = $1 AND scheduled_period_start = $2`,
      [cadence, period.period_start],
    );
    if (existing.rowCount) return { affected: 0, nextDueAt: period.next_due_at };
    await recordPeriodicOpsCheck(db, null, cadence, period.period_start);
    return { affected: 1, nextDueAt: period.next_due_at };
  });
}

async function recordPeriodicOpsCheck(db: DB, actor: Actor | null, cadence: InspectionCadence, periodStart?: string) {
  const startedAt = new Date().toISOString();

  await probeMonitoringDomains(db, actor, probeSweepSchema.parse({}));
  const ov = await readMonitoringOverview(db);

  const extraRow = await one<{
    open_recon_discrepancies: number;
    latest_config_audit_age_hours: number | null;
    retention_policies_cnt: number;
    tombstones_cnt: number;
    unreplayed_tombstones_cnt: number;
  }>(
    db,
    `SELECT
       (SELECT COUNT(*)::int FROM reconciliation_discrepancies WHERE status IN ('open', 'acknowledged', 'compensating', 'pending_reverification')) AS open_recon_discrepancies,
       (SELECT CASE WHEN MAX(created_at) IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM (now() - MAX(created_at))) / 3600.0 END::int FROM config_consistency_audit_runs) AS latest_config_audit_age_hours,
       (SELECT COUNT(*)::int FROM privacy_retention_policies) AS retention_policies_cnt,
       (SELECT COUNT(*)::int FROM recovery_revocation_tombstones) AS tombstones_cnt,
       (SELECT COUNT(*)::int FROM recovery_revocation_tombstones WHERE last_replayed_at IS NULL) AS unreplayed_tombstones_cnt`,
  );

  const checkStatus: "passed" | "degraded" | "failed" =
    ov.overall_status === "unavailable" || ov.critical_alerts_count > 0
      ? "failed"
      : ov.overall_status === "degraded" || ov.overall_status === "unknown" || (cadence !== "daily" && extraRow.open_recon_discrepancies > 0)
        ? "degraded"
        : "passed";

  const runId = uuid();
  const runCode = `CHK-${cadence.toUpperCase()}-${Date.now()}-${runId.slice(0, 6).toUpperCase()}`;
  const runRow = await one(
    db,
    `INSERT INTO ops_periodic_check_runs (
       id, run_code, cadence, status, open_critical_alerts, stale_domains_count, checks_json, executed_by, started_at, finished_at,
       scheduled_period_start
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, now(), $10)
     RETURNING *`,
    [
      runId,
      runCode,
      cadence,
      checkStatus,
      ov.critical_alerts_count,
      ov.stale_domains_count,
      JSON.stringify({
        cadence,
        overall_status: ov.overall_status,
        open_alerts_count: ov.open_alerts_count,
        critical_alerts_count: ov.critical_alerts_count,
        is_demo: isDemo(),
        reconciliation_and_governance: extraRow,
      }),
      actor?.id ?? null,
      startedAt,
      periodStart ?? null,
    ],
  );
  await audit(db, actor, "run_periodic_ops_check", "ops_periodic_check_runs", runId, {
    cadence,
    status: checkStatus,
    open_critical_alerts: ov.critical_alerts_count,
  });
  return { periodic_check: runRow, overview_status: ov.overall_status };
}
