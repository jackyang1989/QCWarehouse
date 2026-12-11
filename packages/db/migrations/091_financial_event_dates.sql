ALTER TABLE payments ADD COLUMN funds_received_at timestamptz;
ALTER TABLE refunds ADD COLUMN succeeded_at timestamptz;
ALTER TABLE billing_refunds ADD COLUMN succeeded_at timestamptz;

-- Existing verification evidence is authoritative. Attempt, request and mutable update dates are not.
WITH paypal_receipts AS (
  SELECT payload->>'payment_id' AS payment_id, min((payload->>'received_at')::timestamptz) AS received_at
  FROM payment_events
  WHERE provider = 'paypal_manual' AND type = 'manual_invoice.verified' AND processed_at IS NOT NULL
    AND pg_input_is_valid(payload->>'received_at', 'timestamp with time zone')
  GROUP BY payload->>'payment_id'
)
UPDATE payments p SET funds_received_at = ev.received_at
FROM paypal_receipts ev
WHERE p.id::text = ev.payment_id AND p.provider = 'paypal_manual'
  AND p.state IN ('succeeded', 'partially_refunded', 'refunded');

UPDATE payments
SET funds_received_at = to_timestamp((provider_data->>'confirmed_at')::double precision)
WHERE funds_received_at IS NULL AND state IN ('succeeded', 'partially_refunded', 'refunded')
  AND provider_data->>'confirmed_at' ~ '^[1-9][0-9]{0,10}$';

-- Prefer the successful provider event where available, otherwise the recorded execution evidence.
WITH successful_refunds AS (
  SELECT payload #>> '{data,object,id}' AS provider_ref, merchant_instance_id,
         min(to_timestamp((payload->>'created')::double precision)) AS succeeded_at
  FROM payment_events
  WHERE provider = 'stripe' AND processed_at IS NOT NULL
    AND type IN ('refund.created', 'refund.updated') AND payload #>> '{data,object,status}' = 'succeeded'
    AND payload->>'created' ~ '^[1-9][0-9]{0,10}$'
  GROUP BY payload #>> '{data,object,id}', merchant_instance_id
)
UPDATE refunds r SET succeeded_at = e.succeeded_at
FROM successful_refunds e
WHERE r.provider_ref = e.provider_ref AND r.merchant_instance_id IS NOT DISTINCT FROM e.merchant_instance_id
  AND r.state = 'succeeded';

WITH successful_refunds AS (
  SELECT payload #>> '{data,object,id}' AS provider_ref, merchant_instance_id,
         min(to_timestamp((payload->>'created')::double precision)) AS succeeded_at
  FROM payment_events
  WHERE provider = 'stripe' AND processed_at IS NOT NULL
    AND type IN ('refund.created', 'refund.updated') AND payload #>> '{data,object,status}' = 'succeeded'
    AND payload->>'created' ~ '^[1-9][0-9]{0,10}$'
  GROUP BY payload #>> '{data,object,id}', merchant_instance_id
)
UPDATE billing_refunds r SET succeeded_at = e.succeeded_at
FROM successful_refunds e
WHERE r.provider = 'stripe' AND r.provider_ref = e.provider_ref AND r.merchant_instance_id = e.merchant_instance_id
  AND r.state = 'succeeded';

WITH recorded_refunds AS (
  SELECT payload->>'refund_id' AS refund_id, min(created_at) AS executed_at
  FROM outbox_events WHERE type = 'refund.succeeded' GROUP BY payload->>'refund_id'
)
UPDATE refunds r SET succeeded_at = COALESCE(r.executed_at, e.executed_at)
FROM recorded_refunds e
WHERE r.id::text = e.refund_id AND r.state = 'succeeded' AND r.succeeded_at IS NULL;

UPDATE refunds SET succeeded_at = executed_at
WHERE state = 'succeeded' AND succeeded_at IS NULL AND executed_at IS NOT NULL;

WITH recorded_refunds AS (
  SELECT entity_id, min(at) AS executed_at FROM audit_events
  WHERE entity_type = 'billing_refund' AND action = 'execute_secondary_billing_refund'
  GROUP BY entity_id
)
UPDATE billing_refunds r SET succeeded_at = e.executed_at FROM recorded_refunds e
WHERE r.id = e.entity_id AND r.state = 'succeeded' AND r.succeeded_at IS NULL;

CREATE INDEX idx_finance_payments_received ON payments (funds_received_at)
WHERE state IN ('succeeded', 'partially_refunded', 'refunded');
CREATE INDEX idx_finance_refunds_succeeded ON refunds (succeeded_at) WHERE state = 'succeeded';
CREATE INDEX idx_finance_billing_refunds_succeeded ON billing_refunds (succeeded_at) WHERE state = 'succeeded';
