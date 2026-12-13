-- Read-only; works both before and after 122. Empty result required for release.
-- Do not infer authorization or settlement from the diagnostic classification.
WITH pending AS (
  SELECT j.id AS job_id,b.id AS batch_id,j.warehouse_id,b.state AS batch_state,
    count(*) FILTER (WHERE i.released_at IS NULL)::int AS pending_count,
    count(*) FILTER (WHERE EXISTS(SELECT FROM shipment_items si JOIN shipments s ON s.id=si.shipment_id
       WHERE si.batch_id=b.id AND si.item_id=i.item_id AND s.shipped_at IS NOT NULL))::int AS handed_count,
    EXISTS(SELECT FROM receivable_obligations o WHERE o.dispatch_batch_id=b.id AND o.paid_cents>0) AS paid,
    EXISTS(SELECT FROM receivable_obligations o JOIN billing_statement_items line ON line.obligation_id=o.id
      JOIN billing_payment_intents pi ON pi.statement_id=line.statement_id
      WHERE o.dispatch_batch_id=b.id AND pi.state IN ('requires_payment','processing')) OR
    EXISTS(SELECT FROM receivable_obligations o WHERE o.dispatch_batch_id=b.id AND o.state IN
       ('processing','partially_paid','disputed','refunding','refunded','partially_refunded')) AS financial_hold
  FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
  JOIN dispatch_batch_items i ON i.batch_id=b.id AND i.org_id=b.org_id
  WHERE j.exit_channel IN ('customer_self_pickup','customer_courier_pickup','forwarder_pickup')
    AND NOT EXISTS(SELECT FROM audit_events e WHERE e.entity_id=j.id AND e.actor_type='customer'
      AND e.actor_id=j.created_by AND e.action='authorize_pickup' AND e.after->>'batch_id'=b.id::text
      AND e.after->>'channel'=j.exit_channel AND e.after->>'appointment_id' IS NOT NULL)
  GROUP BY j.id,b.id,j.warehouse_id,b.state
)
SELECT job_id,batch_id,warehouse_id,batch_state,pending_count,handed_count,
  CASE WHEN handed_count>0 THEN 'partial_custody_review_required'
       WHEN financial_hold THEN 'financial_hold'
       WHEN paid OR batch_state='paid' THEN 'paid_review_required'
       ELSE 'owner_review_required' END AS risk
FROM pending WHERE pending_count>0 ORDER BY warehouse_id,job_id;
