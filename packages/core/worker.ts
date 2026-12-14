import { pool, transaction } from "../db";
import { publishReport } from "./inspection";
import { executeRefund, expireCheckout, scheduleCheckoutExpirations } from "./payments";
import { cleanupExpiredOcrJobs, runOcrJobIsolated } from "./ocr";
import { consumeTrackingCallback, subscribeTrackingOnce, syncTrackingOnce } from "./logistics";
import { consumeEmailWebhook, deliverEmailOnce } from "./email";
import { emitCommunicationEvent } from "./communications";
import { cleanupStaleMediaUploads } from "./media";
import { cleanupExpiredUnfinishedUploads, processMediaJob } from "./capture-evidence";
import { processTranslationJob } from "./ai-translation-service";
import { categoryLabelEntity } from "./category-label-source";
import { executeReportRenderJobIsolated } from "./report-renderer";
import { QUEUE_EXECUTION_POOLS, type QueuePoolName } from "./queue-contract";
import { audit, guard, isDemo, lock, one, Problem, role, type Actor } from "./common";
import { requireStaffMfa } from "./auth";
import { eligibleManualQuoteOrderSql } from "./orders";
import { pendingDispatchQuote, pendingStorageQuote } from "./dispatch";
import { importStripeSettlementJob, scheduleStripeSettlements, stripeSettlementJob } from "./stripe-settlements";
import { runStorageAccrualAndReminderCycle } from "./ordinary-storage";
import { runGoldenCustodyExpiryAndReminderSweep } from "./golden-custody";
import { closeSecondaryStripeCheckout, executeSecondaryBillingRefund } from "./unified-receivables";
import { executeBillingPaymentReminderOutbox } from "./payment-links";
import { processDueScheduledCampaigns } from "./notifications-center";
import { dispatchNextQueuedWhatsAppForWorker } from "./whatsapp-cloud";
import { workNextPrivacyExportFromPool } from "./privacy-closure";
import { evaluateAndDispatchScheduledBackups } from "./backup-recovery-center";
import { runScheduledMonitoringDispatch, runScheduledMonitoringSweep, runScheduledPeriodicOpsCheck } from "./monitoring-center";
import {
  ALL_MANAGED_OUTBOX_EVENTS,
  catalogDeliveryFields,
  catalogDeliveryStatusSql,
  claimNextOutboxJobForPool,
  deferOutboxJobFenced,
  failOutboxJobFenced,
  guardCatalogDeliveryReset,
  isGlobalMaintenancePaused,
  POOL_PRIORITY_ORDER,
  recordWorkerHeartbeat,
  resolveOutboxPool,
  runScheduledJobCheckpoints,
  sanitizeJobPayloadSummary,
  type ClaimedOutboxJob,
  type ScheduledJobHandler,
} from "./worker-runtime";
import type { DB } from "../db";

const maxJobAttempts = 10;

function eventDedupeKey(j: { id: string; type: string; payload: Record<string, unknown> }): string {
  if (typeof j.payload?.dedupe_key === "string" && j.payload.dedupe_key.trim()) return j.payload.dedupe_key.trim();
  switch (j.type) {
    case "package.received":
      return j.payload?.package_id ? `package.received:${j.payload.package_id}` : `outbox:${j.id}`;
    case "order.ready":
      return j.payload?.order_id ? `order.ready:${j.payload.order_id}` : `outbox:${j.id}`;
    case "order.identity_mismatch":
      return j.payload?.order_id && j.payload?.expected_item_id
        ? `order.identity_mismatch:${j.payload.order_id}:${j.payload.expected_item_id}`
        : `outbox:${j.id}`;
    case "order.cancelled":
      return j.payload?.order_id ? `order.cancelled:${j.payload.order_id}` : `outbox:${j.id}`;
    case "payment.confirmed":
      return j.payload?.charge_id ? `payment.confirmed:${j.payload.charge_id}` : `outbox:${j.id}`;
    case "refund.succeeded":
    case "refund.failed":
      return j.payload?.refund_id ? `${j.type}:${j.payload.refund_id}` : `outbox:${j.id}`;
    case "billing.statement_paid":
      return j.payload?.payment_intent_id ? `billing.statement_paid:${j.payload.payment_intent_id}` : `outbox:${j.id}`;
    case "billing.payment_reminder":
      return j.payload?.reminder_id ? `billing.payment_reminder:${j.payload.reminder_id}` : `outbox:${j.id}`;
    case "billing.refund_execute":
      return j.payload?.billing_refund_id ? `billing.refund_execute:${j.payload.billing_refund_id}` : `outbox:${j.id}`;
    case "billing.dispute_opened":
      return j.payload?.provider_dispute_id ? `billing.dispute_opened:${j.payload.provider_dispute_id}` : `outbox:${j.id}`;
    case "quote.offered":
    case "dispatch.quoted":
    case "storage.quoted":
      return j.payload?.quote_id ? `${j.type}:${j.payload.quote_id}` : `outbox:${j.id}`;
    case "storage.clock_notice":
      return j.payload?.clock_id && j.payload?.stage_code
        ? `storage.clock_notice:${j.payload.clock_id}:${j.payload.stage_code}`
        : `outbox:${j.id}`;
    case "golden.custody_activated":
      return j.payload?.contract_id ? `golden.custody_activated:${j.payload.contract_id}` : `outbox:${j.id}`;
    case "golden.custody_reminder":
      return j.payload?.contract_id && j.payload?.stage_code
        ? `golden.custody_reminder:${j.payload.contract_id}:${j.payload.stage_code}`
        : `outbox:${j.id}`;
    case "golden.custody_expired":
      return j.payload?.benchmark_id && j.payload?.contract_id
        ? `golden.custody_expired:${j.payload.benchmark_id}:${j.payload.contract_id}`
        : `outbox:${j.id}`;
    case "golden.custody_frozen":
    case "golden.custody_retired":
      return j.payload?.benchmark_id ? `${j.type}:${j.payload.benchmark_id}` : `outbox:${j.id}`;
    case "report.published":
      return j.payload?.order_id ? `report.published:${j.payload.order_id}:${j.payload.version ?? 1}` : `outbox:${j.id}`;
    case "report.amended":
      return j.payload?.order_id && j.payload?.version
        ? `report.amended:${j.payload.order_id}:${j.payload.version}`
        : `outbox:${j.id}`;
    case "report.business_published":
    case "report.supplemental_locale_published":
      return j.payload?.release_id ? `${j.type}:${j.payload.release_id}` : `outbox:${j.id}`;
    case "report.correction_opened":
    case "report.revoked":
    case "report.correction_closed_limitation":
      return j.payload?.case_id ? `${j.type}:${j.payload.case_id}` : `outbox:${j.id}`;
    case "shipment.handed_over":
      return j.payload?.shipment_id ? `shipment.handed_over:${j.payload.shipment_id}` : `outbox:${j.id}`;
    case "shipment.return_received":
      return j.payload?.receipt_id ? `shipment.return_received:${j.payload.receipt_id}` : `outbox:${j.id}`;
    case "tracking.exception_opened":
      return j.payload?.tracker_id
        ? `tracking.exception_opened:${j.payload.tracker_id}:${j.payload.kind ?? "exception"}:${j.payload.episode ?? 1}`
        : `outbox:${j.id}`;
    default:
      return `outbox:${j.id}`;
  }
}

const activeLeaseSql = "lease_token is not null and coalesce(lease_expires_at > clock_timestamp(), false)";

export async function failedJobs(db: DB, actor: Actor) {
  role(actor, "super_admin");
  const { rows } = await db.query<{
    id: string;
    type: string;
    pool: string;
    attempts: number;
    outcome_state: string;
    last_error: string | null;
    next_attempt_at: Date;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    created_at: Date;
    payload: Record<string, unknown>;
    order_number: string | null;
    lease_active: boolean;
    catalog_status: string | null;
  }>(
    `select e.id, e.type, e.pool, e.attempts, e.outcome_state, e.last_error, e.next_attempt_at,
       e.lease_owner, e.lease_expires_at, e.created_at, e.payload,
       (${activeLeaseSql}) lease_active, ${catalogDeliveryStatusSql} catalog_status,
       (select o.public_no from report_versions v join reports r on r.id=v.report_id join orders o on o.id=r.order_id
         where v.id::text=e.payload->>'version_id' and e.type='report.render') order_number
     from outbox_events e
     where e.processed_at is null
       and e.cancelled_at is null
       and (e.attempts > 0 or e.outcome_state = 'unknown_outcome')
       and e.type = any($2::text[])
     order by (e.outcome_state = 'unknown_outcome') desc, e.attempts >= $3 desc, e.next_attempt_at, e.id
     limit 100`,
    [categoryLabelEntity, ALL_MANAGED_OUTBOX_EVENTS, maxJobAttempts],
  );
  return {
    rows: rows.map((r) => {
      const sanitized = sanitizeJobPayloadSummary(r.type, r.payload);
      const resolvedPool = resolveOutboxPool(r.type);
      return {
        id: r.id,
        type: r.type,
        pool: resolvedPool,
        max_attempts: QUEUE_EXECUTION_POOLS[resolvedPool].maxAttempts,
        attempts: r.attempts,
        outcome_state: r.outcome_state,
        last_error: r.last_error,
        next_attempt_at: r.next_attempt_at,
        lease_owner: r.lease_owner,
        lease_expires_at: r.lease_expires_at,
        lease_active: r.lease_active,
        created_at: r.created_at,
        order_number: r.order_number,
        payload_summary: sanitized.summary,
        business_link: sanitized.business_link,
        ...catalogDeliveryFields(r.catalog_status),
      };
    }),
    max_attempts: maxJobAttempts,
  };
}

export async function retryFailedJob(
  db: DB,
  actor: Actor,
  id: string,
  attempts: number,
  reason: string,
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
    lease_active: boolean;
  }>(db, `select id, type, attempts, processed_at, cancelled_at, outcome_state, last_error, (${activeLeaseSql}) lease_active
           from outbox_events where id=$1 for update`, [id]);

  guard(!job.cancelled_at, "JOB_ALREADY_CANCELLED", "Cancelled jobs cannot be retried.", 409);
  guard(
    job.outcome_state !== "unknown_outcome",
    "UNKNOWN_OUTCOME_REQUIRES_RECONCILE",
    "External outcome is unknown; reconcile the external status before retrying.",
    409,
  );
  guard(
    !job.processed_at && job.attempts > 0 && ALL_MANAGED_OUTBOX_EVENTS.includes(job.type),
    "JOB_NOT_RETRYABLE",
    "This job is already processed, pending, or requires a separate recovery procedure.",
  );
  await guardCatalogDeliveryReset(db, job);
  guard(!job.lease_active, "JOB_NOT_RETRYABLE", "The current worker still owns this job. Reload after its lease ends.", 409);
  guard(job.attempts === attempts, "VERSION_CONFLICT", "Reload the job queue and review the current failure.");
  await db.query(
    `update outbox_events
     set attempts = 0,
         last_error = null,
         lease_owner = null,
         lease_token = null,
         lease_expires_at = null,
         next_attempt_at = now()
     where id = $1`,
    [id],
  );
  await db.query(
    `insert into worker_execution_audit_logs (outbox_event_id, pool, event_type, actor_id, details)
     values ($1, $2, 'operator_retried', $3, $4::jsonb)`,
    [id, resolveOutboxPool(job.type), actor.id, JSON.stringify({ previous_attempts: attempts, reason })],
  );
  await audit(db, actor, "retry_outbox", "outbox_events", null, {
    job_id: id,
    type: job.type,
    previous_attempts: attempts,
    previous_error: job.last_error,
    reason,
  });
  return { id, state: "pending" };
}

async function runOutboxJobTransactionalBody(db: DB, j: ClaimedOutboxJob): Promise<{ deferred: boolean }> {
  if (j.type === "report.render") await publishReport(db, j.payload.version_id);
  else if (j.type === "media.process") await processMediaJob(db, j.payload.job_id);
  else if (j.type === "refund.approved") await executeRefund(db, j.payload.refund_id);
  else if (j.type === "billing.refund_execute") await executeSecondaryBillingRefund(db, j.payload.billing_refund_id);
  else if (j.type === "billing.payment_reminder") await executeBillingPaymentReminderOutbox(db, j.payload);
  else if (j.type === "payment.checkout_expire") {
    if (j.payload.billing_intent_id) await closeSecondaryStripeCheckout(db, j.payload.billing_intent_id);
    else await expireCheckout(db, j.payload.payment_id);
  }
  else if (j.type === stripeSettlementJob) {
    const retryAt = await importStripeSettlementJob(db, j.payload, j.created_at);
    if (retryAt) {
      await db.query(
        `update outbox_events
         set next_attempt_at = $2,
             attempts = 0,
             last_error = null,
             lease_owner = null,
             lease_token = null,
             lease_expires_at = null
         where id = $1`,
        [j.id, retryAt],
      );
      return { deferred: true };
    }
  } else {
    if (j.type === "account.registered" && j.payload.warehouse_address_status === "pending") {
      const admins = (
        await db.query<{ user_id: string }>(
          `select u.id as user_id from users u join staff_roles s on s.user_id=u.id and s.role='super_admin'
           where u.status='active' and not exists(select 1 from warehouse_addresses where is_default and active)`,
        )
      ).rows;
      for (const adm of admins) {
        await emitCommunicationEvent(db, {
          sourceKind: "security_alert",
          eventType: "warehouse.address_required",
          entityType: "warehouse_addresses",
          dedupeKey: `missing-warehouse-address:${adm.user_id}`,
          resetReadOnConflict: true,
          channels: ["in_app"],
          recipients: [{ userId: adm.user_id, kind: "staff" }],
        });
      }
    }
    if (j.type === "quote.offered") {
      const current = (
        await db.query<{ id: string }>(
          `select q.id from orders o
           join manual_quote_requests m on m.order_id=o.id and m.revision=o.revision
           join inspection_quotes q on q.id=m.accepted_quote_id and q.order_id=o.id
           where o.id=$1 and ($2::uuid is null or q.id=$2) and ${eligibleManualQuoteOrderSql}
             and m.state='offered' and q.accepted_at is null and q.expires_at>now()`,
          [j.payload.order_id, j.payload.quote_id ?? null],
        )
      ).rows[0];
      j.payload = { ...j.payload, quote_id: current?.id };
    }
    let deliver = j.type !== "reference.sealed" && (j.type !== "quote.offered" || Boolean(j.payload.quote_id));
    if (j.type === "refund.succeeded" || j.type === "refund.failed") {
      const result = (
        await db.query(
          `select c.id charge_id,q.order_id from refunds r
           join payments p on p.id=r.payment_id join charge_items c on c.id=p.charge_item_id
           left join inspection_quotes q on q.id=c.inspection_quote_id
           where r.id=$1 and r.state=$2 for update of r`,
          [j.payload.refund_id, j.type.slice(7)],
        )
      ).rows[0];
      deliver = Boolean(result);
      if (result) j.payload = { refund_id: j.payload.refund_id, ...result };
    }
    if (j.payload.quote_id && (j.type === "dispatch.quoted" || j.type === "storage.quoted")) {
      const source =
        j.type === "dispatch.quoted"
          ? `dispatch_quote_versions q join dispatch_batches b on b.id=q.batch_id where ${pendingDispatchQuote}`
          : `storage_quotes q join disposition_requests d on d.id=q.disposition_id where ${pendingStorageQuote}`;
      deliver = Boolean((await db.query(`select 1 from ${source} and q.id=$1`, [j.payload.quote_id])).rowCount);
    }
    if (j.type === "golden.custody_reminder" && j.payload?.reminder_id) {
      const liveRem = (
        await db.query<{ id: string }>(
          `SELECT id FROM golden_sample_reminder_deliveries WHERE id = $1 AND status = 'queued' FOR UPDATE`,
          [j.payload.reminder_id],
        )
      ).rows[0];
      deliver = Boolean(liveRem);
      if (liveRem) {
        await db.query(
          `UPDATE golden_sample_reminder_deliveries SET status = 'sent', updated_at = now() WHERE id = $1`,
          [liveRem.id],
        );
      }
    }
    const recipient = !deliver
      ? null
      : (
          await db.query<{ user_id: string; org_id: string }>(
            `select p.user_id,p.org_id from customer_receiving_profiles p where org_id=coalesce(
              (select org_id from orders where id=$1),(select org_id from packages where id=$2),
              (select org_id from dispatch_batches where id=$3),(select b.org_id from shipments s join dispatch_batches b on b.id=s.batch_id where s.id=$4),
              (select org_id from charge_items where id=$5),(select org_id from tracking_records where id=$6),
              (select org_id from tickets where id=$8),$7::uuid)`,
            [
              j.payload.order_id ?? null,
              j.payload.package_id ?? null,
              j.payload.batch_id ?? null,
              j.payload.shipment_id ?? null,
              j.payload.charge_id ?? null,
              j.payload.tracker_id ?? null,
              j.payload.org_id ?? null,
              j.payload.ticket_id ?? null,
            ],
          )
        ).rows[0];
    if (recipient) {
      const dedupeKey = eventDedupeKey(j);
      const orderMeta = j.payload.order_id
        ? (
            await db.query<{ public_no: string; is_test: boolean }>(
              "select public_no,coalesce(is_test,false) is_test from orders where id=$1",
              [j.payload.order_id],
            )
          ).rows[0]
        : undefined;
      await emitCommunicationEvent(db, {
        sourceKind: j.type === "order.identity_mismatch" ? "security_alert" : "auto_event",
        eventType: j.type,
        eventId: String(j.id),
        entityType: j.payload.order_id
          ? "orders"
          : j.payload.ticket_id
            ? "tickets"
            : j.payload.shipment_id
              ? "shipments"
              : j.payload.package_id
                ? "packages"
                : "notifications",
        entityId: String(
          j.payload.order_id ?? j.payload.ticket_id ?? j.payload.shipment_id ?? j.payload.package_id ?? j.payload.charge_id ?? j.id,
        ),
        orderId: j.payload.order_id ?? null,
        orderPublicNo: orderMeta?.public_no ?? null,
        isTest: Boolean(orderMeta?.is_test),
        dedupeKey,
        metadata: j.payload,
        channels: ["in_app", "email"],
        recipients: [{ userId: recipient.user_id, kind: "customer", orgId: recipient.org_id }],
      });
    }
  }
  return { deferred: false };
}

export function classifyOutboxWorkerErrorCode(error: unknown, eventType: string): string {
  if (error instanceof Problem && error.code) {
    return error.code;
  }
  const errObj = error && typeof error === "object" ? (error as Record<string, any>) : null;
  const rawType = typeof errObj?.type === "string" ? errObj.type : "";
  const rawName = typeof errObj?.name === "string" ? errObj.name : "";
  const nestedCode =
    (typeof errObj?.code === "string" && errObj.code) ||
    (typeof errObj?.cause?.code === "string" && errObj.cause.code) ||
    (typeof errObj?.detail?.code === "string" && errObj.detail.code) ||
    "";

  const isAmbiguousTransportTimeout =
    rawType === "StripeConnectionError" ||
    rawType === "StripeAPIError" ||
    rawName === "TimeoutError" ||
    rawName === "AbortError" ||
    ["ETIMEDOUT", "ECONNRESET", "EPIPE", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ABORT_ERR"].includes(nestedCode);

  if (isAmbiguousTransportTimeout) {
    if (
      eventType === "refund.approved" ||
      eventType === "billing.refund_execute" ||
      eventType === "payment.checkout_expire" ||
      eventType.startsWith("payment.")
    ) {
      return "STRIPE_TIMEOUT";
    }
    if (eventType === "billing.payment_reminder") {
      return "EMAIL_PROVIDER_TIMEOUT";
    }
    return "UPSTREAM_AMBIGUOUS_TIMEOUT";
  }

  return typeof errObj?.code === "string" && errObj.code.trim() ? errObj.code.trim() : "JOB_FAILED";
}

async function executeClaimedOutboxJob(claimed: ClaimedOutboxJob, workerId: string): Promise<boolean> {
  const startedMs = Date.now();
  await recordWorkerHeartbeat(claimed.pool, workerId, {
    status: "running",
    activeJobs: 1,
    lastJobId: claimed.id,
  });

  try {
    if (claimed.type === "ocr.extract") {
      if (claimed.payload?.job_id) {
        await runOcrJobIsolated(claimed.payload.job_id, { managedByOutboxWorker: true });
      }
      const durationMs = Math.max(0, Date.now() - startedMs);
      await transaction(async (db) => {
        const res = await db.query(
          `update outbox_events
           set processed_at = now(), finished_at = now(), duration_ms = $3, last_error = null,
               lease_owner = null, lease_token = null, lease_expires_at = null
           where id = $1 and lease_token = $2 and processed_at is null and cancelled_at is null`,
          [claimed.id, claimed.lease_token, durationMs],
        );
        if (!res.rowCount) {
          throw new Problem("STALE_QUEUE_LEASE", "Worker lease expired or reclaimed before OCR completion commit.", 409);
        }
        await db.query(
          `insert into worker_execution_audit_logs (outbox_event_id, pool, event_type, worker_id, lease_token, duration_ms, details)
           values ($1, $2, 'completed', $3, $4, $5, $6::jsonb)`,
          [claimed.id, claimed.pool, workerId, claimed.lease_token, durationMs, JSON.stringify({ outbox_type: "ocr.extract" })],
        );
      });
      return true;
    }

    if (claimed.type === "ai.translate") {
      if (claimed.payload?.job_id) {
        const result = await processTranslationJob(claimed.payload.job_id, workerId, claimed);
        if ("outboxHandled" in result) {
          // The receipt is already durable. A lost lease cannot roll it
          // back, acknowledge the event, or schedule a replay.
          if (!result.outboxHandled) {
            throw new Problem("STALE_QUEUE_LEASE", "Queue lease lost before category outcome review.", 409);
          }
          return true;
        }
      }
      const durationMs = Math.max(0, Date.now() - startedMs);
      await transaction(async (db) => {
        // The business receipt commits independently. Lock before rechecking
        // wall time: a late catalog worker must leave acknowledgement to the
        // next owner even when its old queue token has not yet been replaced.
        const res = await db.query(
          `with delivery as materialized (
             select e.id, e.pool, e.lease_owner, e.lease_expires_at, e.payload->>'job_id' job_id,
                    ${catalogDeliveryStatusSql} catalog_status
             from outbox_events e
             where e.id=$2 and e.type='ai.translate' and e.lease_token=$3
               and e.processed_at is null and e.cancelled_at is null and e.outcome_state<>'unknown_outcome'
             for update of e
           )
           update outbox_events e
           set processed_at = now(), finished_at = now(), duration_ms = $4, last_error = null,
               lease_owner = null, lease_token = null, lease_expires_at = null
           from delivery d where e.id=d.id and (d.catalog_status is null or (
             d.catalog_status not in ('running','unknown_outcome') and d.pool='translation_batch'
             and d.job_id=$5 and d.lease_owner=$6 and d.lease_expires_at>clock_timestamp()))`,
          [categoryLabelEntity, claimed.id, claimed.lease_token, durationMs, claimed.payload?.job_id, workerId],
        );
        if (!res.rowCount) {
          throw new Problem("STALE_QUEUE_LEASE", "Worker lease expired or reclaimed before AI completion commit.", 409);
        }
        await db.query(
          `insert into worker_execution_audit_logs (outbox_event_id, pool, event_type, worker_id, lease_token, duration_ms, details)
           values ($1, $2, 'completed', $3, $4, $5, $6::jsonb)`,
          [claimed.id, claimed.pool, workerId, claimed.lease_token, durationMs, JSON.stringify({ outbox_type: "ai.translate" })],
        );
      });
      return true;
    }

    // Standard transactional outbox jobs: verify lease token inside the SAME transaction as domain mutations
    // so any stale worker whose lease was reclaimed cleanly rolls back side effects instead of double-applying.
    await transaction(async (db) => {
      const locked = (
        await db.query<{ id: string }>(
          `select id from outbox_events
           where id = $1 and lease_token = $2 and processed_at is null and cancelled_at is null and outcome_state <> 'unknown_outcome'
           for update`,
          [claimed.id, claimed.lease_token],
        )
      ).rows[0];
      if (!locked) {
        throw new Problem("STALE_QUEUE_LEASE", "Worker lease reclaimed or invalidated before commit.", 409);
      }

      const bodyRes = await runOutboxJobTransactionalBody(db, claimed);
      if (bodyRes.deferred) return;

      const durationMs = Math.max(0, Date.now() - startedMs);
      const upd = await db.query(
        `update outbox_events
         set processed_at = now(), finished_at = now(), duration_ms = $3, last_error = null,
             lease_owner = null, lease_token = null, lease_expires_at = null
         where id = $1 and lease_token = $2 and processed_at is null and cancelled_at is null`,
        [claimed.id, claimed.lease_token, durationMs],
      );
      if (!upd.rowCount) {
        throw new Problem("STALE_QUEUE_LEASE", "Worker lease expired before completion commit.", 409);
      }
      await db.query(
        `insert into worker_execution_audit_logs (outbox_event_id, pool, event_type, worker_id, lease_token, duration_ms, details)
         values ($1, $2, 'completed', $3, $4, $5, $6::jsonb)`,
        [claimed.id, claimed.pool, workerId, claimed.lease_token, durationMs, JSON.stringify({ outbox_type: claimed.type })],
      );
    });

    return true;
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const errCode = classifyOutboxWorkerErrorCode(error, claimed.type);
    if (errCode !== "STALE_QUEUE_LEASE") {
      await failOutboxJobFenced(claimed.id, claimed.lease_token, claimed.pool, workerId, errCode, durationMs);
    }
    throw error;
  } finally {
    await recordWorkerHeartbeat(claimed.pool, workerId, {
      status: "running",
      activeJobs: 0,
      lastJobId: claimed.id,
    });
  }
}

export async function workPoolOnce(
  poolName: QueuePoolName,
  opts?: { workerId?: string; leaseSecondsOverride?: number },
): Promise<boolean> {
  const workerId = opts?.workerId ?? `worker:${poolName}`;
  const paused = await isGlobalMaintenancePaused(pool);
  await recordWorkerHeartbeat(poolName, workerId, { status: paused ? "draining" : "running", activeJobs: 0 });
  if (paused) return false;

  const claimed = await claimNextOutboxJobForPool(poolName, workerId, {
    isDemoMode: isDemo(),
    leaseSecondsOverride: opts?.leaseSecondsOverride,
  });
  if (claimed) {
    return await executeClaimedOutboxJob(claimed, workerId);
  }

  // Secondary pool-scoped queues (non-outbox or pool-isolated async sweeps)
  if (poolName === "delivery_notification") {
    const consumers = [
      () => transaction(consumeEmailWebhook),
      deliverEmailOnce,
      () => transaction(processDueScheduledCampaigns),
      workOneQueuedWhatsApp,
      () => transaction(consumeTrackingCallback),
    ];
    for (const consume of consumers) {
      if (await isGlobalMaintenancePaused(pool)) return false;
      if (await consume()) return true;
    }
  } else if (poolName === "report_render") {
    if (await executeReportRenderJobIsolated(null, { workerId })) return true;
    if (await isGlobalMaintenancePaused(pool)) return false;
    if (await workNextPrivacyExportFromPool()) return true;
  }
  return false;
}

export async function workOnce(): Promise<boolean> {
  for (const poolName of POOL_PRIORITY_ORDER) {
    if (await workPoolOnce(poolName, { workerId: `worker:${poolName}` })) {
      return true;
    }
  }
  return false;
}

async function workOneQueuedWhatsApp(): Promise<boolean> {
  return dispatchNextQueuedWhatsAppForWorker(QUEUE_EXECUTION_POOLS.delivery_notification.maxAttempts);
}

export function buildScheduledHandlers(
  onWork?: () => void,
  opts?: {
    backupExecutor?: (
      policyKey: string,
      scheduleSlot: string,
    ) => Promise<{ executed?: boolean; run_id?: string | null; status?: string; error?: string } | void>;
  },
): Record<string, ScheduledJobHandler> {
  const mark = (worked: boolean) => {
    if (worked) onWork?.();
    return { affected: worked ? 1 : 0 };
  };
  const inspect = async (cadence: Parameters<typeof runScheduledPeriodicOpsCheck>[0]) => {
    const result = await runScheduledPeriodicOpsCheck(cadence);
    if (result.affected) onWork?.();
    return result;
  };
  return {
    checkout_expiration: async () => mark(await scheduleCheckoutExpirations()),
    stripe_settlement: async () => mark(await scheduleStripeSettlements()),
    tracking_subscribe: async () => mark(await subscribeTrackingOnce()),
    tracking_sync: async () => mark(await syncTrackingOnce()),
    stale_media_cleanup: async () => {
      const res = await transaction(cleanupStaleMediaUploads);
      if (res.cleaned > 0) onWork?.();
      return { affected: res.cleaned };
    },
    expired_upload_cleanup: async () => {
      const res = await transaction(cleanupExpiredUnfinishedUploads);
      if (res.cleaned > 0) onWork?.();
      return { affected: res.cleaned };
    },
    expired_ocr_cleanup: async () => {
      const res = await transaction(cleanupExpiredOcrJobs);
      if (res.cleaned > 0) onWork?.();
      return { affected: res.cleaned };
    },
    ordinary_storage_cycle: async () => {
      const res = await transaction((db) => runStorageAccrualAndReminderCycle(db));
      const count = res.accrued_entries_created + res.reminders_queued;
      if (count > 0) onWork?.();
      return { affected: count };
    },
    golden_custody_sweep: async () => {
      const res = await transaction((db) => runGoldenCustodyExpiryAndReminderSweep(db));
      const count = res.expired_count + res.reminders_queued;
      if (count > 0) onWork?.();
      return { affected: count };
    },
    scheduled_campaigns: async () => {
      const count = await transaction(processDueScheduledCampaigns);
      if (count > 0) onWork?.();
      return { affected: count };
    },
    monitoring_probe_sweep: async () => {
      const { probed_count } = await runScheduledMonitoringSweep();
      if (probed_count > 0) onWork?.();
      return { affected: probed_count };
    },
    monitoring_daily_check: () => inspect("daily"),
    monitoring_weekly_check: () => inspect("weekly"),
    monitoring_monthly_check: () => inspect("monthly"),
    monitoring_alert_dispatch: async () => {
      const { queued_count, abandoned_count } = await runScheduledMonitoringDispatch();
      const affected = queued_count + abandoned_count;
      if (affected > 0) onWork?.();
      return { affected };
    },
    controlled_backup_schedule: async () => {
      const res = await evaluateAndDispatchScheduledBackups(pool, { executeBackup: opts?.backupExecutor });
      if (res.affected > 0) onWork?.();
      return { affected: res.affected };
    },
  };
}

export async function trackingTick(opts?: {
  workerId?: string;
  forceDue?: boolean;
  backupExecutor?: (
    policyKey: string,
    scheduleSlot: string,
  ) => Promise<{ executed?: boolean; run_id?: string | null; status?: string; error?: string } | void>;
}): Promise<boolean> {
  let anyWorkDone = false;
  const handlers = buildScheduledHandlers(
    () => {
      anyWorkDone = true;
    },
    { backupExecutor: opts?.backupExecutor },
  );
  await runScheduledJobCheckpoints(opts?.workerId ?? "worker:scheduler", handlers, {
    forceDue: opts?.forceDue ?? true,
  });
  return anyWorkDone;
}

export async function triggerScheduledJobNow(
  actor: Actor,
  jobKey: string,
  reason: string,
  sessionHash: string,
) {
  role(actor, "super_admin");
  await transaction((db) => requireStaffMfa(db, actor, sessionHash));
  const handlers = buildScheduledHandlers();
  guard(Boolean(handlers[jobKey]), "SCHEDULE_JOB_NOT_FOUND", `Scheduled job '${jobKey}' not found.`, 404);
  const pausedRow = await transaction(async (db) =>
    (await db.query<{ paused: boolean }>(`select paused from scheduled_job_checkpoints where job_key = $1`, [jobKey])).rows[0],
  );
  guard(!pausedRow?.paused, "SCHEDULE_JOB_PAUSED", `Scheduled job '${jobKey}' is paused; resume it before manual run.`, 409);

  const res = await runScheduledJobCheckpoints(`manual:${actor.id.slice(0, 8)}`, handlers, {
    onlyJobKey: jobKey,
    forceDue: true,
  });
  await transaction((db) =>
    audit(db, actor, "run_scheduled_job_now", "scheduled_job_checkpoints", null, {
      job_key: jobKey,
      reason,
      executed: res.executed,
      skipped_paused: res.skipped_paused,
      failed: res.failed,
    }),
  );
  const updated = await transaction(async (db) =>
    (
      await db.query(
        `select job_key, pool, description, interval_seconds, timezone, paused, pause_reason, paused_by, paused_at,
                lease_owner, lease_expires_at, last_run_started_at, last_run_finished_at, last_status, last_error,
                last_duration_ms, last_affected_count, missed_runs_detected, consecutive_failures, next_due_at, updated_at
         from scheduled_job_checkpoints where job_key = $1`,
        [jobKey],
      )
    ).rows[0],
  );
  return { result: res, checkpoint: updated };
}

export { deferOutboxJobFenced };
