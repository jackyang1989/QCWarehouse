import { pool, transaction, type DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { QUEUE_EXECUTION_POOLS, resolveUnknownOutcomeJob, type QueuePoolName, type ReliableQueueJob } from "./queue-contract";
import { startWorkerLeaseHeartbeat } from "./worker-lease";
import { staffTrackingRecordPath } from "./tracking-path";
import { categoryLabelEntity } from "./category-label-source";

export const POOL_PRIORITY_ORDER: readonly QueuePoolName[] = [
  "payment_settlement",
  "delivery_notification",
  "report_render",
  "media_processing",
  "translation_batch",
] as const;

export const POOL_EVENT_TYPES: Record<QueuePoolName, readonly string[]> = {
  payment_settlement: [
    "payment.checkout_expire",
    "payment.stripe_settlement",
    "refund.approved",
    "billing.refund_execute",
    "billing.statement_paid",
    "billing.dispute_opened",
    "payment.confirmed",
  ],
  delivery_notification: [
    "account.registered",
    "package.received",
    "order.ready",
    "order.identity_mismatch",
    "order.cancelled",
    "order.held",
    "order.resumed",
    "dispatch.quoted",
    "storage.quoted",
    "storage.clock_notice",
    "quote.offered",
    "shipment.handed_over",
    "shipment.return_received",
    "report.published",
    "report.amended",
    "report.business_published",
    "report.supplemental_locale_published",
    "report.correction_opened",
    "report.revoked",
    "report.correction_closed_limitation",
    "ticket.reply",
    "tracking.exception_opened",
    "reference.sealed",
    "golden.custody_activated",
    "golden.custody_reminder",
    "golden.custody_expired",
    "golden.custody_frozen",
    "golden.custody_retired",
    "incident.resolved",
    "refund.succeeded",
    "refund.failed",
    "billing.payment_reminder",
  ],
  report_render: ["report.render"],
  media_processing: ["media.process", "ocr.extract"],
  translation_batch: ["ai.translate"],
};

export const ALL_MANAGED_OUTBOX_EVENTS = Object.values(POOL_EVENT_TYPES).flat();

export const PERMANENT_OUTBOX_ERROR_CODES = new Set([
  "UNSUPPORTED_PAYLOAD",
  "RECORD_NOT_FOUND",
  "INVALID_STATE_TRANSITION",
  "PERMISSION_REVOKED",
  "BUSINESS_OBLIGATION_CLOSED",
  "NOT_FOUND",
]);

export const IRREVERSIBLE_EXTERNAL_EVENT_TYPES = new Set([
  "refund.approved",
  "billing.refund_execute",
  "payment.checkout_expire",
  "billing.payment_reminder",
]);

export const UNKNOWN_OUTCOME_ERROR_CODES = new Set([
  "EXTERNAL_OUTCOME_UNKNOWN",
  "STRIPE_TIMEOUT",
  "EMAIL_PROVIDER_TIMEOUT",
  "WHATSAPP_TIMEOUT",
  "UPSTREAM_AMBIGUOUS_TIMEOUT",
]);

export function resolveOutboxPool(eventType: string): QueuePoolName {
  for (const poolName of POOL_PRIORITY_ORDER) {
    if (POOL_EVENT_TYPES[poolName].includes(eventType)) return poolName;
  }
  return "delivery_notification";
}

const SENSITIVE_KEY_PATTERN = /(secret|token|password|credential|api_key|webhook|authorization|email|phone|address|recipient|raw_body|body|signed_url)/i;

export function sanitizeJobPayloadSummary(
  eventType: string,
  payload: Record<string, unknown> | null | undefined,
): {
  summary: Record<string, string | number | boolean | null>;
  business_link: string | null;
} {
  const safe: Record<string, string | number | boolean | null> = {};
  const src = payload && typeof payload === "object" ? payload : {};
  const allowedKeys = [
    "order_id",
    "charge_id",
    "payment_id",
    "refund_id",
    "billing_refund_id",
    "payment_intent_id",
    "batch_id",
    "shipment_id",
    "package_id",
    "ticket_id",
    "job_id",
    "version_id",
    "reminder_id",
    "tracker_id",
    "contract_id",
    "reference_id",
    "bundle_id",
    "quote_id",
    "case_id",
    "stage_code",
    "channel",
    "reason_code",
  ];
  for (const key of allowedKeys) {
    const val = src[key];
    if (val !== undefined && val !== null && !SENSITIVE_KEY_PATTERN.test(key)) {
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        safe[key] = typeof val === "string" ? val.slice(0, 120) : val;
      }
    }
  }

  let businessLink: string | null = null;
  if (typeof safe.order_id === "string") {
    businessLink = `/admin/orders`;
  } else if (typeof safe.payment_id === "string" || typeof safe.refund_id === "string" || typeof safe.billing_refund_id === "string" || eventType.startsWith("billing.") || eventType.startsWith("payment.")) {
    businessLink = `/admin/finance`;
  } else if (typeof safe.ticket_id === "string") {
    businessLink = `/admin/tickets`;
  } else if (typeof safe.tracker_id === "string" || typeof safe.shipment_id === "string") {
    businessLink = staffTrackingRecordPath(safe.tracker_id) ?? "/admin/logistics";
  } else if (typeof safe.version_id === "string" || eventType === "report.render") {
    businessLink = `/admin/inspections`;
  }

  return { summary: safe, business_link: businessLink };
}

export interface ClaimedOutboxJob {
  id: string;
  type: string;
  pool: QueuePoolName;
  payload: Record<string, any>;
  attempts: number;
  created_at: Date;
  lease_token: string;
  reclaimed: boolean;
}

export async function claimNextOutboxJobForPool(
  poolName: QueuePoolName,
  workerId: string,
  opts?: { isDemoMode?: boolean; leaseSecondsOverride?: number },
): Promise<ClaimedOutboxJob | null> {
  const poolCfg = QUEUE_EXECUTION_POOLS[poolName];
  const eventTypes = POOL_EVENT_TYPES[poolName];
  const demoMode = opts?.isDemoMode ?? false;
  const leaseSeconds = opts?.leaseSecondsOverride ?? poolCfg.defaultLeaseSeconds;

  return transaction(async (db) => {
    await lock(db, `pool-claim:${poolName}`);
    if (await isGlobalMaintenancePaused(db)) return null;

    let activeCount =
      (
        await db.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM outbox_events
           WHERE processed_at IS NULL
             AND cancelled_at IS NULL
             AND outcome_state <> 'unknown_outcome'
             AND lease_token IS NOT NULL
             AND lease_expires_at > now()
             AND (type = ANY($1::text[]) OR pool = $2)`,
          [eventTypes, poolName],
        )
      ).rows[0]?.cnt ?? 0;

    if (poolName === "media_processing") {
      const activeOcr =
        (await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM ocr_jobs WHERE state = 'processing'`)).rows[0]?.cnt ?? 0;
      activeCount = Math.max(activeCount, activeOcr);
    }

    if (activeCount >= poolCfg.maxConcurrency) {
      return null;
    }

    const row = (
      await db.query<{
        id: string;
        type: string;
        payload: Record<string, any>;
        attempts: number;
        created_at: Date;
        lease_token: string | null;
        lease_owner: string | null;
        lease_expires_at: Date | null;
      }>(
        `SELECT id, type, payload, attempts, created_at, lease_token, lease_owner, lease_expires_at
         FROM outbox_events
         WHERE processed_at IS NULL
           AND cancelled_at IS NULL
           AND outcome_state <> 'unknown_outcome'
           AND attempts < $1
           AND next_attempt_at <= now()
           AND (lease_token IS NULL OR lease_expires_at <= now())
           AND type = ANY($2::text[])
           AND (NOT $3::boolean OR (
             type <> 'payment.stripe_settlement'
             AND (
               type <> 'payment.checkout_expire'
               OR EXISTS (
                 SELECT 1 FROM payments p
                 WHERE p.id::text = outbox_events.payload->>'payment_id'
                   AND p.state <> 'requires_payment'
               )
             )
           ))
         ORDER BY (type = 'payment.checkout_expire') DESC, (type = 'payment.stripe_settlement') ASC, next_attempt_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [poolCfg.maxAttempts, eventTypes, demoMode],
      )
    ).rows[0];

    if (!row) return null;

    const reclaimed = Boolean(row.lease_token && row.lease_expires_at);
    const leaseToken = uuid();
    await db.query(
      `UPDATE outbox_events
       SET pool = $2,
           lease_owner = $3,
           lease_token = $4,
           lease_expires_at = now() + make_interval(secs => $5),
           heartbeat_at = now(),
           started_at = COALESCE(started_at, now())
       WHERE id = $1`,
      [row.id, poolName, workerId, leaseToken, leaseSeconds],
    );

    await db.query(
      `INSERT INTO worker_execution_audit_logs (
         outbox_event_id, pool, event_type, worker_id, lease_token, details
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        row.id,
        poolName,
        reclaimed ? "lease_reclaimed" : "leased",
        workerId,
        leaseToken,
        JSON.stringify({
          outbox_type: row.type,
          attempt_no: row.attempts + 1,
          previous_lease_owner: reclaimed ? row.lease_owner : null,
        }),
      ],
    );

    return {
      id: String(row.id),
      type: row.type,
      pool: poolName,
      payload: row.payload ?? {},
      attempts: row.attempts,
      created_at: row.created_at,
      lease_token: leaseToken,
      reclaimed,
    };
  });
}

export async function renewOutboxLease(
  jobId: string,
  leaseToken: string,
  extendSeconds?: number,
): Promise<boolean> {
  const secs = Math.max(5, Math.min(600, extendSeconds ?? 60));
  const res = await pool.query(
    `UPDATE outbox_events
     SET heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => $3)
     WHERE id = $1
       AND lease_token = $2
       AND processed_at IS NULL
       AND cancelled_at IS NULL
       AND outcome_state <> 'unknown_outcome'
     RETURNING id`,
    [jobId, leaseToken, secs],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function completeOutboxJobFenced(
  jobId: string,
  leaseToken: string,
  poolName: QueuePoolName,
  workerId: string,
  durationMs: number,
  externalRequestId?: string | null,
): Promise<{ committed: boolean }> {
  return transaction(async (db) => {
    const res = await db.query<{ id: string; type: string }>(
      `UPDATE outbox_events
       SET processed_at = now(),
           finished_at = now(),
           duration_ms = $3,
           last_error = NULL,
           lease_owner = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           external_request_id = COALESCE($4, external_request_id)
       WHERE id = $1
         AND lease_token = $2
         AND processed_at IS NULL
         AND cancelled_at IS NULL
         AND outcome_state <> 'unknown_outcome'
       RETURNING id, type`,
      [jobId, leaseToken, Math.max(0, Math.round(durationMs)), externalRequestId ?? null],
    );
    if (!res.rows[0]) {
      return { committed: false };
    }
    await db.query(
      `INSERT INTO worker_execution_audit_logs (
         outbox_event_id, pool, event_type, worker_id, lease_token, duration_ms, details
       ) VALUES ($1, $2, 'completed', $3, $4, $5, $6::jsonb)`,
      [
        jobId,
        poolName,
        workerId,
        leaseToken,
        Math.max(0, Math.round(durationMs)),
        JSON.stringify({ outbox_type: res.rows[0].type }),
      ],
    );
    return { committed: true };
  });
}

export async function deferOutboxJobFenced(
  jobId: string,
  leaseToken: string,
  nextAttemptAt: Date,
): Promise<boolean> {
  const res = await pool.query(
    `UPDATE outbox_events
     SET next_attempt_at = $3,
         attempts = 0,
         last_error = NULL,
         lease_owner = NULL,
         lease_token = NULL,
         lease_expires_at = NULL
     WHERE id = $1
       AND lease_token = $2
       AND processed_at IS NULL
       AND cancelled_at IS NULL
     RETURNING id`,
    [jobId, leaseToken, nextAttemptAt.toISOString()],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function failOutboxJobFenced(
  jobId: string,
  leaseToken: string,
  poolName: QueuePoolName,
  workerId: string,
  errorCode: string,
  durationMs: number,
  jitterUnit?: number,
): Promise<{ recorded: boolean; outcome: "retry_scheduled" | "dead_lettered" | "unknown_outcome" | "stale_lease" }> {
  return transaction(async (db) => {
    const row = (
      await db.query<{ id: string; type: string; attempts: number }>(
        `SELECT id, type, attempts
         FROM outbox_events
         WHERE id = $1
           AND lease_token = $2
           AND processed_at IS NULL
           AND cancelled_at IS NULL
         FOR UPDATE`,
        [jobId, leaseToken],
      )
    ).rows[0];
    if (!row) {
      return { recorded: false, outcome: "stale_lease" };
    }

    const poolCfg = QUEUE_EXECUTION_POOLS[poolName];
    const normalizedCode = (errorCode || "JOB_FAILED").trim().slice(0, 120) || "JOB_FAILED";
    const isUnknownOutcome =
      IRREVERSIBLE_EXTERNAL_EVENT_TYPES.has(row.type) && UNKNOWN_OUTCOME_ERROR_CODES.has(normalizedCode);

    if (isUnknownOutcome) {
      await db.query(
        `UPDATE outbox_events
         SET outcome_state = 'unknown_outcome',
             attempts = attempts + 1,
             last_error = $2,
             finished_at = now(),
             duration_ms = $3,
             lease_owner = NULL,
             lease_token = NULL,
             lease_expires_at = NULL
         WHERE id = $1`,
        [jobId, normalizedCode, Math.max(0, Math.round(durationMs))],
      );
      await db.query(
        `INSERT INTO worker_execution_audit_logs (
           outbox_event_id, pool, event_type, worker_id, lease_token, error_code, duration_ms, details
         ) VALUES ($1, $2, 'unknown_outcome_marked', $3, $4, $5, $6, $7::jsonb)`,
        [
          jobId,
          poolName,
          workerId,
          leaseToken,
          normalizedCode,
          Math.max(0, Math.round(durationMs)),
          JSON.stringify({ outbox_type: row.type, auto_replay_blocked: true }),
        ],
      );
      return { recorded: true, outcome: "unknown_outcome" };
    }

    const isPermanent = PERMANENT_OUTBOX_ERROR_CODES.has(normalizedCode);
    const nextAttempts = isPermanent ? poolCfg.maxAttempts : row.attempts + 1;
    const isExhausted = isPermanent || nextAttempts >= poolCfg.maxAttempts;
    const unit = jitterUnit ?? Math.random();
    const clampedJitter = 0.75 + Math.max(0, Math.min(1, unit)) * 0.5;
    const baseSec = Math.min(900, 10 * 2 ** Math.min(Math.max(0, nextAttempts - 1), 6));
    const delaySec = Math.max(1, Math.round(baseSec * clampedJitter));

    await db.query(
      `UPDATE outbox_events
       SET attempts = $2,
           last_error = $3,
           finished_at = now(),
           duration_ms = $4,
           lease_owner = NULL,
           lease_token = NULL,
           lease_expires_at = NULL,
           next_attempt_at = now() + make_interval(secs => $5)
       WHERE id = $1`,
      [jobId, nextAttempts, normalizedCode, Math.max(0, Math.round(durationMs)), delaySec],
    );

    const logType = isExhausted ? "dead_lettered" : "retry_scheduled";
    await db.query(
      `INSERT INTO worker_execution_audit_logs (
         outbox_event_id, pool, event_type, worker_id, lease_token, error_code, duration_ms, details
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        jobId,
        poolName,
        logType,
        workerId,
        leaseToken,
        normalizedCode,
        Math.max(0, Math.round(durationMs)),
        JSON.stringify({
          outbox_type: row.type,
          attempts: nextAttempts,
          max_attempts: poolCfg.maxAttempts,
          permanent_error: isPermanent,
          backoff_seconds: delaySec,
        }),
      ],
    );

    return { recorded: true, outcome: isExhausted ? "dead_lettered" : "retry_scheduled" };
  });
}

export async function recordWorkerHeartbeat(
  poolName: QueuePoolName | "scheduler",
  workerId: string,
  opts: {
    status: "running" | "draining" | "degraded" | "stopped";
    activeJobs: number;
    lastJobId?: string | null;
    eventLoopLagMs?: number;
  },
): Promise<void> {
  const mem = process.memoryUsage();
  const rssMb = Math.round((mem.rss / (1024 * 1024)) * 100) / 100;
  const heapMb = Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100;
  const maxConc = poolName === "scheduler" ? 1 : QUEUE_EXECUTION_POOLS[poolName].maxConcurrency;

  await pool.query(
    `INSERT INTO worker_heartbeats (
       worker_id, pool, status, pid, active_jobs, max_concurrency, last_job_id,
       rss_mb, heap_used_mb, event_loop_lag_ms, last_heartbeat_at, started_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now(), now())
     ON CONFLICT (worker_id) DO UPDATE
     SET pool = excluded.pool,
         status = excluded.status,
         pid = excluded.pid,
         active_jobs = excluded.active_jobs,
         max_concurrency = excluded.max_concurrency,
         last_job_id = COALESCE(excluded.last_job_id, worker_heartbeats.last_job_id),
         rss_mb = excluded.rss_mb,
         heap_used_mb = excluded.heap_used_mb,
         event_loop_lag_ms = excluded.event_loop_lag_ms,
         last_heartbeat_at = now(),
         updated_at = now()`,
    [
      workerId,
      poolName,
      opts.status,
      process.pid,
      Math.max(0, Math.round(opts.activeJobs)),
      maxConc,
      opts.lastJobId ?? null,
      rssMb,
      heapMb,
      Math.round((opts.eventLoopLagMs ?? 0) * 100) / 100,
    ],
  );
}

export type ScheduledJobHandler = () => Promise<{ affected: number; nextDueAt?: Date }>;

const scheduledLeaseSeconds = 120;

export async function isGlobalMaintenancePaused(db: Pick<DB, "query">): Promise<boolean> {
  const row = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'site.maintenance_mode'`)).rows[0];
  return row?.value === true;
}

export async function runScheduledJobCheckpoints(
  workerId: string,
  handlers: Record<string, ScheduledJobHandler>,
  opts?: { onlyJobKey?: string; forceDue?: boolean; leaseSecondsOverride?: number },
): Promise<{ executed: string[]; skipped_paused: string[]; failed: Array<{ job_key: string; error: string }> }> {
  const executed: string[] = [];
  const skippedPaused: string[] = [];
  const failed: Array<{ job_key: string; error: string }> = [];

  const keysToCheck = opts?.onlyJobKey ? [opts.onlyJobKey] : Object.keys(handlers);
  const leaseSeconds = opts?.leaseSecondsOverride ?? scheduledLeaseSeconds;
  const maintenancePaused = await isGlobalMaintenancePaused(pool);

  await recordWorkerHeartbeat("scheduler", workerId, { status: maintenancePaused ? "draining" : "running", activeJobs: 0 });

  for (const jobKey of keysToCheck) {
    const handler = handlers[jobKey];
    if (!handler) continue;

    const claimToken = uuid();
    const claim = await transaction(async (db) => {
      const row = (
        await db.query<{
          job_key: string;
          pool: string;
          interval_seconds: number;
          paused: boolean;
          active_lease: boolean;
          next_due_at: Date;
          consecutive_failures: number;
        }>(
          `SELECT job_key, pool, interval_seconds, paused, next_due_at, consecutive_failures,
                  coalesce(lease_token IS NOT NULL AND lease_expires_at > clock_timestamp(), false) AS active_lease
           FROM scheduled_job_checkpoints
           WHERE job_key = $1
           FOR UPDATE SKIP LOCKED`,
          [jobKey],
        )
      ).rows[0];
      if (!row) return { state: "locked_elsewhere" as const };
      if (row.active_lease) return { state: "locked_elsewhere" as const };
      if (row.paused || await isGlobalMaintenancePaused(db)) {
        await db.query(
          `UPDATE scheduled_job_checkpoints SET last_status = 'skipped_paused', updated_at = now() WHERE job_key = $1`,
          [jobKey],
        );
        return { state: "paused" as const };
      }
      const nowMs = Date.now();
      const dueMs = row.next_due_at ? new Date(row.next_due_at).getTime() : nowMs;
      if (!opts?.forceDue && dueMs > nowMs) {
        return { state: "not_due" as const };
      }

      const overdueMs = Math.max(0, nowMs - dueMs);
      const missedRuns = Math.floor(overdueMs / (row.interval_seconds * 1000));

      await db.query(
        `UPDATE scheduled_job_checkpoints
         SET lease_owner = $2,
             lease_token = $3,
             lease_expires_at = clock_timestamp() + make_interval(secs => $4),
             last_status = 'running',
             last_run_started_at = now(),
             updated_at = now()
         WHERE job_key = $1`,
        [jobKey, workerId, claimToken, leaseSeconds],
      );

      return {
        state: "claimed" as const,
        pool: row.pool,
        intervalSeconds: row.interval_seconds,
        missedRuns,
        consecutiveFailures: row.consecutive_failures,
      };
    });

    if (claim.state === "paused") {
      skippedPaused.push(jobKey);
      continue;
    }
    if (claim.state !== "claimed") {
      continue;
    }

    const startedMs = Date.now();
    const stopHeartbeat = startWorkerLeaseHeartbeat(leaseSeconds, async () => Boolean((await pool.query(
      `UPDATE scheduled_job_checkpoints
       SET lease_expires_at = clock_timestamp() + make_interval(secs => $3), updated_at = now()
       WHERE job_key = $1 AND lease_token = $2 AND lease_expires_at > clock_timestamp()`,
      [jobKey, claimToken, leaseSeconds],
    )).rowCount));
    try {
      await recordWorkerHeartbeat("scheduler", workerId, { status: "running", activeJobs: 1, lastJobId: jobKey });
      const result = await handler();
      const durationMs = Math.max(0, Date.now() - startedMs);
      const completed = await transaction(async (db) => {
        const res = await db.query(
          `UPDATE scheduled_job_checkpoints
           SET lease_owner = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               last_run_finished_at = now(),
               last_status = 'ok',
               last_error = NULL,
               last_duration_ms = $3,
               last_affected_count = $4,
               missed_runs_detected = missed_runs_detected + $5,
               consecutive_failures = 0,
               next_due_at = coalesce($7::timestamptz, now() + make_interval(secs => $6)),
               updated_at = now()
           WHERE job_key = $1 AND lease_token = $2 AND lease_expires_at > clock_timestamp()
           RETURNING job_key`,
          [jobKey, claimToken, durationMs, Math.max(0, result.affected ?? 0), claim.missedRuns, claim.intervalSeconds, result.nextDueAt ?? null],
        );
        if (res.rowCount) {
          await db.query(
            `INSERT INTO worker_execution_audit_logs (
               scheduled_job_key, pool, event_type, worker_id, lease_token, duration_ms, details
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
            [
              jobKey,
              claim.pool,
              claim.missedRuns > 0 ? "schedule_catchup" : "schedule_executed",
              workerId,
              claimToken,
              durationMs,
              JSON.stringify({ missed_runs_detected: claim.missedRuns, affected: result.affected ?? 0 }),
            ],
          );
        }
        return Boolean(res.rowCount);
      });
      if (completed) executed.push(jobKey);
      else failed.push({ job_key: jobKey, error: "STALE_QUEUE_LEASE" });
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const errCode = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : error instanceof Error ? error.message.slice(0, 120) : "SCHEDULE_FAILED";
      const nextRetryDelay = Math.min(900, 15 * (claim.consecutiveFailures + 1));
      const recorded = await pool.query(
        `UPDATE scheduled_job_checkpoints
         SET lease_owner = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             last_run_finished_at = now(),
             last_status = 'failed',
             last_error = $3,
             last_duration_ms = $4,
             consecutive_failures = consecutive_failures + 1,
             next_due_at = now() + make_interval(secs => $5),
             updated_at = now()
         WHERE job_key = $1 AND lease_token = $2 AND lease_expires_at > clock_timestamp()`,
        [jobKey, claimToken, errCode, durationMs, nextRetryDelay],
      );
      failed.push({ job_key: jobKey, error: recorded.rowCount ? errCode : "STALE_QUEUE_LEASE" });
    } finally {
      await stopHeartbeat();
      await recordWorkerHeartbeat("scheduler", workerId, { status: "running", activeJobs: 0, lastJobId: jobKey });
    }
  }

  return { executed, skipped_paused: skippedPaused, failed };
}

// The envelope references a logical job. Use the same authoritative subtype
// for operator controls and writes, without exposing draft content or relying
// on an untrusted payload flag. A malformed id must not break the overview.
export const catalogDeliveryStatusSql = `(
  select j.status from ai_translation_jobs j where j.entity_type=$1
    and j.id=case when e.type='ai.translate' and pg_input_is_valid(e.payload->>'job_id','uuid')
      then (e.payload->>'job_id')::uuid end
)`;

export function catalogDeliveryFields(status: string | null) {
  return status ? { translation_entity_type: categoryLabelEntity, translation_status: status } : {};
}

export async function getWorkerOperationsOverview(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const poolStats = await Promise.all(
    POOL_PRIORITY_ORDER.map(async (poolName) => {
      const cfg = QUEUE_EXECUTION_POOLS[poolName];
      const eventTypes = POOL_EVENT_TYPES[poolName];
      const row = (
        await db.query<{
          pending_count: number;
          leased_active_count: number;
          retry_wait_count: number;
          exhausted_count: number;
          unknown_outcome_count: number;
          cancelled_count: number;
          completed_last_24h: number;
          oldest_pending_age_seconds: number | null;
          avg_duration_ms: number | null;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state <> 'unknown_outcome' AND attempts = 0)::int AS pending_count,
             COUNT(*) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state <> 'unknown_outcome' AND lease_token IS NOT NULL AND lease_expires_at > now())::int AS leased_active_count,
             COUNT(*) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state <> 'unknown_outcome' AND attempts > 0 AND attempts < $2)::int AS retry_wait_count,
             COUNT(*) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state <> 'unknown_outcome' AND attempts >= $2)::int AS exhausted_count,
             COUNT(*) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND outcome_state = 'unknown_outcome')::int AS unknown_outcome_count,
             COUNT(*) FILTER (WHERE cancelled_at IS NOT NULL)::int AS cancelled_count,
             COUNT(*) FILTER (WHERE processed_at >= now() - interval '24 hours')::int AS completed_last_24h,
             ROUND(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE processed_at IS NULL AND cancelled_at IS NULL AND attempts < $2 AND outcome_state <> 'unknown_outcome'))))::int AS oldest_pending_age_seconds,
             ROUND(AVG(duration_ms) FILTER (WHERE processed_at IS NOT NULL AND duration_ms IS NOT NULL))::int AS avg_duration_ms
           FROM outbox_events
           WHERE type = ANY($1::text[]) OR pool = $3`,
          [eventTypes, cfg.maxAttempts, poolName],
        )
      ).rows[0];
      return {
        pool: poolName,
        priority: cfg.priority,
        max_concurrency: cfg.maxConcurrency,
        default_lease_seconds: cfg.defaultLeaseSeconds,
        max_attempts: cfg.maxAttempts,
        ...row,
      };
    }),
  );

  const [heartbeatsRes, schedulesRes, recentOutboxRes, auditRes, secondaryRes] = await Promise.all([
    db.query(`SELECT * FROM worker_heartbeats ORDER BY last_heartbeat_at DESC, worker_id ASC LIMIT 50`),
    db.query(
      `SELECT job_key, pool, description, interval_seconds, timezone, paused, pause_reason, paused_by, paused_at,
              lease_owner, lease_expires_at, last_run_started_at, last_run_finished_at, last_status, last_error,
              last_duration_ms, last_affected_count, missed_runs_detected, consecutive_failures, next_due_at, updated_at
       FROM scheduled_job_checkpoints ORDER BY pool ASC, job_key ASC`,
    ),
    db.query<{
      id: string;
      type: string;
      pool: string;
      attempts: number;
      outcome_state: string;
      last_error: string | null;
      lease_owner: string | null;
      lease_expires_at: Date | null;
      next_attempt_at: Date;
      created_at: Date;
      payload: Record<string, unknown>;
      catalog_status: string | null;
    }>(
      `SELECT id, type, pool, attempts, outcome_state, last_error, lease_owner, lease_expires_at, next_attempt_at, created_at, payload,
              ${catalogDeliveryStatusSql} AS catalog_status
       FROM outbox_events e
       WHERE processed_at IS NULL AND cancelled_at IS NULL
         AND (attempts > 0 OR outcome_state = 'unknown_outcome' OR lease_token IS NOT NULL)
       ORDER BY (outcome_state = 'unknown_outcome') DESC, attempts DESC, next_attempt_at ASC, id ASC
       LIMIT 60`, [categoryLabelEntity],
    ),
    db.query(
      `SELECT l.id, l.outbox_event_id, l.scheduled_job_key, l.pool, l.event_type, l.worker_id, l.error_code, l.duration_ms, l.details, l.created_at
       FROM worker_execution_audit_logs l
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT 50`,
    ),
    db.query<{
      render_pending: number;
      ocr_pending: number;
      ai_pending: number;
      privacy_pending: number;
      wa_queued: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM report_render_jobs WHERE status IN ('queued', 'claimed')) AS render_pending,
         (SELECT COUNT(*)::int FROM ocr_jobs WHERE state IN ('queued', 'processing')) AS ocr_pending,
         (SELECT COUNT(*)::int FROM outbox_events WHERE type = 'ai.translate' AND processed_at IS NULL AND cancelled_at IS NULL) AS ai_pending,
         (SELECT COUNT(*)::int FROM privacy_export_bundles WHERE status IN ('queued', 'generating')) AS privacy_pending,
         (SELECT COUNT(*)::int FROM notification_channel_deliveries WHERE channel = 'whatsapp' AND state IN ('queued', 'deferred')) AS wa_queued`,
    ),
  ]);

  const maintenanceRow = (await db.query<{ value: unknown }>(`SELECT value FROM app_config WHERE key = 'site.maintenance_mode'`)).rows[0];

  return {
    maintenance_mode: maintenanceRow?.value === true,
    pools: poolStats,
    heartbeats: heartbeatsRes.rows,
    scheduled_jobs: schedulesRes.rows,
    secondary_queues: secondaryRes.rows[0] ?? {
      render_pending: 0,
      ocr_pending: 0,
      ai_pending: 0,
      privacy_pending: 0,
      wa_queued: 0,
    },
    actionable_jobs: recentOutboxRes.rows.map((r) => {
      const sanitized = sanitizeJobPayloadSummary(r.type, r.payload);
      return {
        id: String(r.id),
        type: r.type,
        pool: resolveOutboxPool(r.type),
        attempts: r.attempts,
        outcome_state: r.outcome_state,
        last_error: r.last_error,
        lease_owner: r.lease_owner,
        lease_expires_at: r.lease_expires_at,
        next_attempt_at: r.next_attempt_at,
        created_at: r.created_at,
        payload_summary: sanitized.summary,
        business_link: sanitized.business_link,
        ...catalogDeliveryFields(r.catalog_status),
      };
    }),
    recent_audit_logs: auditRes.rows,
  };
}

// Outbox operators hold the event row. Only read the business state here:
// workers take their locks in the opposite order (job, then event).
async function catalogDeliveryStatus(db: DB, job: { type: string; id: string }) {
  if (job.type !== "ai.translate") return null;
  const result = await db.query<{ status: string | null }>(
    `select ${catalogDeliveryStatusSql} as status from outbox_events e where e.id=$2`,
    [categoryLabelEntity, job.id],
  );
  return result.rows[0]?.status ?? null;
}

// An expired or deferred outer delivery can coexist with a live or
// unverified business attempt. Neither operator action may bypass that fence.
export async function guardCatalogDeliveryReset(db: DB, job: { type: string; id: string }) {
  const status = await catalogDeliveryStatus(db, job);
  guard(status !== "running" && status !== "unknown_outcome",
    "UNKNOWN_OUTCOME_REQUIRES_RECONCILE", "An in-flight or unverified catalog delivery cannot be cancelled or retried.", 409);
}

export async function cancelOutboxJob(
  db: DB,
  actor: Actor,
  id: string,
  reason: string,
  sessionHash: string,
  expectedAttempts?: number,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash);
  const job = await one<{
    id: string;
    type: string;
    attempts: number;
    processed_at: Date | null;
    cancelled_at: Date | null;
    outcome_state: string;
  }>(db, `SELECT id, type, attempts, processed_at, cancelled_at, outcome_state FROM outbox_events WHERE id = $1 FOR UPDATE`, [id]);

  guard(!job.cancelled_at, "JOB_ALREADY_CANCELLED", "This background job has already been cancelled.", 409);
  guard(!job.processed_at, "JOB_NOT_RETRYABLE", "Processed jobs cannot be cancelled.", 409);
  guard(
    job.outcome_state !== "unknown_outcome",
    "UNKNOWN_OUTCOME_REQUIRES_RECONCILE",
    "External outcome is unknown; reconcile the external status instead of blind cancellation.",
    409,
  );
  await guardCatalogDeliveryReset(db, job);
  if (expectedAttempts !== undefined) {
    guard(job.attempts === expectedAttempts, "VERSION_CONFLICT", "Reload the job queue before cancelling.", 409);
  }

  await db.query(
    `UPDATE outbox_events
     SET cancelled_at = now(),
         cancelled_by = $2,
         cancel_reason = $3,
         lease_owner = NULL,
         lease_token = NULL,
         lease_expires_at = NULL
     WHERE id = $1`,
    [id, actor.id, reason],
  );
  const poolName = resolveOutboxPool(job.type);
  await db.query(
    `INSERT INTO worker_execution_audit_logs (
       outbox_event_id, pool, event_type, actor_id, details
     ) VALUES ($1, $2, 'operator_cancelled', $3, $4::jsonb)`,
    [id, poolName, actor.id, JSON.stringify({ reason, outbox_type: job.type })],
  );
  await audit(db, actor, "cancel_outbox_job", "outbox_events", null, { job_id: id, type: job.type, reason });
  return { id: String(id), state: "cancelled" };
}

export async function reconcileUnknownOutcomeOutboxJob(
  db: DB,
  actor: Actor,
  id: string,
  input: {
    external_status: "confirmed_applied" | "confirmed_not_sent" | "still_unknown";
    operator_approved_replay?: boolean;
    evidence_note: string;
  },
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash);
  const job = await one<{
    id: string;
    type: string;
    attempts: number;
    processed_at: Date | null;
    cancelled_at: Date | null;
    outcome_state: string;
    last_error: string | null;
    next_attempt_at: Date;
    payload: Record<string, unknown>;
  }>(
    db,
    `SELECT id, type, attempts, processed_at, cancelled_at, outcome_state, last_error, next_attempt_at, payload
     FROM outbox_events WHERE id = $1 FOR UPDATE`,
    [id],
  );

  guard(!job.processed_at && !job.cancelled_at, "INVALID_STATE_TRANSITION", "Only unfinished jobs can be reconciled.", 409);
  const poolName = resolveOutboxPool(job.type);
  const poolCfg = QUEUE_EXECUTION_POOLS[poolName];
  const contractJob: ReliableQueueJob = {
    id: String(job.id),
    pool: poolName,
    type: job.type,
    idempotencyKey: `outbox:${job.id}`,
    attempts: job.attempts,
    maxAttempts: poolCfg.maxAttempts,
    state: job.outcome_state === "unknown_outcome" ? "unknown_outcome" : "retry_wait",
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    nextAttemptAt: job.next_attempt_at.toISOString(),
    lastErrorCode: job.last_error,
  };

  const catalogDelivery = (await catalogDeliveryStatus(db, job)) !== null;
  guard(!catalogDelivery || !input.operator_approved_replay, "AI_UNKNOWN_OUTCOME_RETRY_REQUIRES_CONFIRMATION",
    "Verify this delivery without replay. Approve any new attempt on the translation job.", 409);
  const decision = resolveUnknownOutcomeJob(
    contractJob,
    input.external_status,
    Boolean(input.operator_approved_replay),
  );

  // A verified non-delivery can close this technical event, not enqueue
  // another paid call. The business job (and budget) are separate decisions.
  const resolved = catalogDelivery && decision.state === "pending"
    ? { ...decision, state: "completed" as const } : decision;
  if (resolved.state === "completed") {
    await db.query(
      `UPDATE outbox_events
       SET processed_at = now(),
           finished_at = now(),
           outcome_state = 'reconciled',
           reconciled_by = $2,
           reconciled_at = now(),
           reconcile_note = $3,
           last_error = NULL,
           lease_owner = NULL,
           lease_token = NULL,
           lease_expires_at = NULL
       WHERE id = $1`,
      [id, actor.id, input.evidence_note],
    );
  } else {
    await db.query(
      `UPDATE outbox_events
       SET outcome_state = 'reconciled',
           reconciled_by = $2,
           reconciled_at = now(),
           reconcile_note = $3,
           attempts = 0,
           last_error = NULL,
           next_attempt_at = now(),
           lease_owner = NULL,
           lease_token = NULL,
           lease_expires_at = NULL
       WHERE id = $1`,
      [id, actor.id, input.evidence_note],
    );
  }

  await db.query(
    `INSERT INTO worker_execution_audit_logs (
       outbox_event_id, pool, event_type, actor_id, details
     ) VALUES ($1, $2, 'unknown_outcome_reconciled', $3, $4::jsonb)`,
    [
      id,
      poolName,
      actor.id,
      JSON.stringify({
        external_status: input.external_status,
        operator_approved_replay: Boolean(input.operator_approved_replay),
        resulting_state: resolved.state,
        ...(catalogDelivery ? { delivery_only: true, auto_replay_blocked: true } : {}),
        evidence_note: input.evidence_note,
      }),
    ],
  );
  await audit(db, actor, "reconcile_unknown_outbox", "outbox_events", null, {
    job_id: id,
    external_status: input.external_status,
    resulting_state: resolved.state,
  });

  return {
    id: String(id),
    outcome_state: "reconciled",
    state: resolved.state,
  };
}

export async function pauseScheduledJob(
  db: DB,
  actor: Actor,
  jobKey: string,
  reason: string,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash);
  const row = (
    await db.query<{ job_key: string; pool: string }>(
      `UPDATE scheduled_job_checkpoints
       SET paused = true,
           pause_reason = $2,
           paused_by = $3,
           paused_at = now(),
           last_status = 'skipped_paused',
           updated_at = now()
       WHERE job_key = $1
       RETURNING job_key, pool`,
      [jobKey, reason, actor.id],
    )
  ).rows[0];
  guard(row, "SCHEDULE_JOB_NOT_FOUND", `Scheduled job '${jobKey}' not found.`, 404);
  await db.query(
    `INSERT INTO worker_execution_audit_logs (
       scheduled_job_key, pool, event_type, actor_id, details
     ) VALUES ($1, $2, 'schedule_paused', $3, $4::jsonb)`,
    [row.job_key, row.pool, actor.id, JSON.stringify({ reason })],
  );
  await audit(db, actor, "pause_scheduled_job", "scheduled_job_checkpoints", null, { job_key: jobKey, reason });
  return { job_key: jobKey, paused: true };
}

export async function resumeScheduledJob(
  db: DB,
  actor: Actor,
  jobKey: string,
  reason: string,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await requireStaffMfa(db, actor, sessionHash);
  const row = (
    await db.query<{ job_key: string; pool: string }>(
      `UPDATE scheduled_job_checkpoints
       SET paused = false,
           pause_reason = NULL,
           paused_by = NULL,
           paused_at = NULL,
           next_due_at = now(),
           updated_at = now()
       WHERE job_key = $1
       RETURNING job_key, pool`,
      [jobKey],
    )
  ).rows[0];
  guard(row, "SCHEDULE_JOB_NOT_FOUND", `Scheduled job '${jobKey}' not found.`, 404);
  await db.query(
    `INSERT INTO worker_execution_audit_logs (
       scheduled_job_key, pool, event_type, actor_id, details
     ) VALUES ($1, $2, 'schedule_resumed', $3, $4::jsonb)`,
    [row.job_key, row.pool, actor.id, JSON.stringify({ reason })],
  );
  await audit(db, actor, "resume_scheduled_job", "scheduled_job_checkpoints", null, { job_key: jobKey, reason });
  return { job_key: jobKey, paused: false };
}
