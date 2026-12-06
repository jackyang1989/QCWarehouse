import type { DB } from "../db";

export const POST_CLOSURE_EVENT_KINDS = [
  "shipment_return_reintake",
  "carrier_loss",
  "payment_dispute",
  "customer_complaint",
  "report_correction",
  "golden_sample_anomaly",
  "late_parcel_after_cancel",
  "scope_decline_exit",
] as const;
export type PostClosureEventKind = (typeof POST_CLOSURE_EVENT_KINDS)[number];

export const REOPENED_SCOPES = [
  "none",
  "disposition_only",
  "after_sales_only",
  "financial_only",
  "report_revision_only",
  "custody_and_after_sales",
] as const;
export type ReopenedScope = (typeof REOPENED_SCOPES)[number];

export async function recordPostClosureEventInternal(
  db: DB,
  params: {
    orderId: string;
    orgId: string;
    eventKind: PostClosureEventKind;
    affectedDimensions: string[];
    sourceEntityType: string;
    sourceEntityId: string;
    reopenedScope: ReopenedScope;
    summary: string;
    actorId?: string | null;
  },
) {
  const order = (
    await db.query<{ id: string; state: string; closed_at: string | null }>(
      `SELECT id, state, closed_at::text FROM orders WHERE id = $1 FOR UPDATE`,
      [params.orderId],
    )
  ).rows[0];
  if (!order) return null;

  const evRow = (
    await db.query<{ id: string; reopened_scope: string }>(
      `INSERT INTO order_post_closure_events (
         order_id, org_id, event_kind, affected_dimensions, source_entity_type, source_entity_id,
         status, reopened_scope, summary, original_closed_at, opened_by
       ) VALUES ($1,$2,$3,$4::text[],$5,$6,'open',$7,$8,$9::timestamptz,$10)
       ON CONFLICT (order_id, event_kind, source_entity_id) WHERE status <> 'resolved'
       DO UPDATE SET updated_at = now()
       RETURNING id, reopened_scope`,
      [
        params.orderId,
        params.orgId,
        params.eventKind,
        params.affectedDimensions,
        params.sourceEntityType,
        params.sourceEntityId,
        params.reopenedScope,
        params.summary.slice(0, 600),
        order.closed_at,
        params.actorId ?? null,
      ],
    )
  ).rows[0] ?? null;

  if (
    order.state === "closed" &&
    ["disposition_only", "custody_and_after_sales"].includes(params.reopenedScope)
  ) {
    // Controlled reopen to action_pending ONLY: never clears closed_at or resets QA_APPROVED tasks.
    await db.query(
      `UPDATE orders SET state = 'action_pending', revision = revision + 1 WHERE id = $1 AND state = 'closed'`,
      [params.orderId],
    );
  }

  return evRow;
}
