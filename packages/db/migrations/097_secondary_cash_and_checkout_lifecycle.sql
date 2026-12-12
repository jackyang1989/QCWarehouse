-- TASK-207A/229/229B/234. No provider calls, historical rewrites, or implicit backfill.
-- Deployment rollback: stop new producers before reverting the worker. Retain all
-- original/new ledger facts and queued closures for forward recovery.
ALTER TABLE payment_settlements
  ALTER COLUMN payment_id DROP NOT NULL,
  ADD COLUMN refund_id uuid REFERENCES refunds(id),
  ADD COLUMN billing_payment_intent_id uuid REFERENCES billing_payment_intents(id),
  ADD COLUMN billing_refund_id uuid REFERENCES billing_refunds(id),
  ADD CONSTRAINT payment_settlements_one_source CHECK
    (num_nonnulls(payment_id, refund_id, billing_payment_intent_id, billing_refund_id) = 1),
  ADD CONSTRAINT payment_settlements_signed_balance CHECK (
    payment_id IS NOT NULL OR
    ((refund_id IS NOT NULL OR (merchant_instance_id IS NOT NULL AND legal_entity_id IS NOT NULL))
      AND (CASE WHEN billing_payment_intent_id IS NOT NULL THEN gross_minor > 0 ELSE gross_minor < 0 END)
      AND net_minor = gross_minor - fee_minor AND currency ~ '^[A-Z]{3}$'
      AND (exchange_rate IS NULL OR exchange_rate > 0)));
CREATE UNIQUE INDEX uq_settlement_secondary_charge ON payment_settlements (billing_payment_intent_id)
  WHERE billing_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX uq_settlement_secondary_refund ON payment_settlements (billing_refund_id)
  WHERE billing_refund_id IS NOT NULL;
CREATE UNIQUE INDEX uq_settlement_primary_refund ON payment_settlements (refund_id)
  WHERE refund_id IS NOT NULL;

ALTER TABLE payment_events ADD COLUMN legal_hold boolean NOT NULL DEFAULT false;
ALTER TABLE billing_payment_intents ADD COLUMN reconciliation_reason text,
  ADD COLUMN checkout_expires_at timestamptz,
  ADD COLUMN checkout_stop_reason text;
CREATE INDEX idx_stripe_secondary_checkout_deadline ON billing_payment_intents(checkout_expires_at)
  WHERE state = 'requires_payment' AND provider = 'stripe';
CREATE INDEX idx_open_billing_deadlines ON billing_statements(expires_at) WHERE state = 'open';
CREATE INDEX idx_billing_refund_reference ON billing_refunds(merchant_instance_id,provider_ref)
  WHERE provider_ref IS NOT NULL;

-- All existing cancellation paths (including repack, changed address, waiver,
-- custody supersession and order close) converge on the same transactional outbox.
CREATE FUNCTION stop_statement_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE billing_payment_intents
     SET state = 'canceled', checkout_stop_reason = NEW.state, updated_at = now()
   WHERE statement_id = NEW.id AND provider = 'stripe' AND state = 'requires_payment'
     AND id IS DISTINCT FROM NEW.applied_payment_intent_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_stop_statement_checkout AFTER UPDATE OF state ON billing_statements
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state IN ('expired','cancelled','superseded','paid'))
  EXECUTE FUNCTION stop_statement_checkout();

CREATE FUNCTION queue_secondary_checkout_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO outbox_events(type, payload)
    VALUES ('payment.checkout_expire', jsonb_build_object('billing_intent_id', NEW.id));
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_queue_secondary_checkout_expiry AFTER UPDATE OF state ON billing_payment_intents
  FOR EACH ROW WHEN (OLD.state = 'requires_payment' AND NEW.state = 'canceled'
    AND NEW.provider = 'stripe' AND NEW.provider_ref IS NOT NULL
    AND NEW.checkout_stop_reason IS DISTINCT FROM 'provider_expired'
    AND coalesce(NEW.provider_data->>'demo','false') <> 'true')
  EXECUTE FUNCTION queue_secondary_checkout_expiry();

-- Four cash legs share one immutable source identity. Refunds have their own
-- effective date and signed provider balance: never join them as extra charges.
CREATE VIEW payment_cash_movements AS
WITH receipts AS (
  SELECT false AS secondary, p.id, p.charge_item_id AS anchor_id, c.org_id, p.merchant_instance_id,
    p.legal_entity_id, p.provider, p.environment, upper(p.currency) AS currency,
    coalesce(p.received_amount_cents, p.amount_cents) AS amount_cents, p.funds_received_at AS event_at,
    p.provider_ref AS checkout_ref, p.provider_data->>'payment_intent' AS intent_ref,
    coalesce(p.provider_data->>'demo','false')='true' AS is_demo,
    CASE WHEN p.provider='paypal_manual' AND p.verified_at IS NOT NULL THEN p.fee_amount_cents
      WHEN p.provider='demo' THEN 0 END AS recorded_fee
  FROM payments p JOIN charge_items c ON c.id=p.charge_item_id
  WHERE p.state IN ('succeeded','partially_refunded','refunded')
  UNION ALL
  SELECT true, p.id, p.statement_id, p.org_id, p.merchant_instance_id, p.legal_entity_id, p.provider,
    p.environment, upper(p.currency), coalesce(p.received_amount_cents,p.amount_cents),
    CASE WHEN p.provider='paypal_manual' THEN
      CASE WHEN pg_input_is_valid(p.provider_data->>'verified_received_at','timestamp with time zone')
        THEN (p.provider_data->>'verified_received_at')::timestamptz END
    ELSE p.confirmed_at END, p.provider_ref, p.provider_payment_intent_id,
    coalesce(p.provider_data->>'demo','false')='true', NULL
  FROM billing_payment_intents p
  WHERE p.confirmed_by_server AND p.state IN ('succeeded','partially_refunded','refunded')
),
legs AS (
  SELECT p.*, l.source_kind, l.source_id, l.provider_ref, l.movement_cents, l.movement_at
  FROM receipts p CROSS JOIN LATERAL (
    SELECT CASE WHEN p.secondary THEN 'billing_payment_intent_id' ELSE 'payment_id' END AS source_kind,
      p.id AS source_id, p.intent_ref AS provider_ref, p.amount_cents AS movement_cents, p.event_at AS movement_at
    UNION ALL
    SELECT 'refund_id', r.id, r.provider_ref, -r.amount_cents, r.succeeded_at
    FROM refunds r WHERE NOT p.secondary AND r.payment_id=p.id AND r.state='succeeded'
      AND (r.merchant_instance_id IS NULL OR r.merchant_instance_id=p.merchant_instance_id)
    UNION ALL
    SELECT 'billing_refund_id', r.id, r.provider_ref, -r.amount_cents, r.succeeded_at
    FROM billing_refunds r WHERE p.secondary AND r.payment_intent_id=p.id AND r.state='succeeded'
      AND r.merchant_instance_id=p.merchant_instance_id AND r.legal_entity_id=p.legal_entity_id
      AND r.currency=p.currency
  ) l
)
SELECT l.*, s.provider_transaction_id, s.settled_at, s.currency AS settlement_currency, s.exchange_rate,
  s.gross_minor, s.fee_minor, s.net_minor,
  s.booked_fee_cents, s.booked_net_cents,
  CASE WHEN s.settled_at IS NOT NULL THEN s.booked_fee_cents
    WHEN l.movement_cents>0 THEN l.recorded_fee END AS fee_cents,
  CASE WHEN s.settled_at IS NOT NULL THEN s.booked_net_cents END AS net_cents
FROM legs l LEFT JOIN LATERAL (
  -- Historical primary transactions can have multiple settlement records.
  -- Aggregate each leg before combining with refunds, and distinguish booked
  -- movements from the balances actually available for use.
  SELECT CASE WHEN count(*)=1 THEN min(ps.provider_transaction_id) END AS provider_transaction_id,
    CASE WHEN bool_and(ps.settled_at IS NOT NULL) THEN max(ps.settled_at) END AS settled_at,
    CASE WHEN count(DISTINCT ps.currency)=1 THEN min(ps.currency) END AS currency,
    CASE WHEN count(*)=1 THEN min(ps.exchange_rate) END AS exchange_rate,
    CASE WHEN count(DISTINCT ps.currency)=1 THEN sum(ps.gross_minor)::bigint END AS gross_minor,
    CASE WHEN count(DISTINCT ps.currency)=1 THEN sum(ps.fee_minor)::bigint END AS fee_minor,
    CASE WHEN count(DISTINCT ps.currency)=1 THEN sum(ps.net_minor)::bigint END AS net_minor,
    CASE WHEN bool_and(upper(ps.currency)=l.currency OR coalesce(ps.exchange_rate,0)>0)
      THEN sum(CASE WHEN upper(ps.currency)=l.currency THEN ps.fee_minor
        ELSE round(ps.fee_minor/nullif(ps.exchange_rate,0)) END)::bigint END AS booked_fee_cents,
    CASE WHEN bool_and(upper(ps.currency)=l.currency OR coalesce(ps.exchange_rate,0)>0)
      THEN sum(CASE WHEN upper(ps.currency)=l.currency THEN ps.net_minor
        ELSE round(ps.net_minor/nullif(ps.exchange_rate,0)) END)::bigint END AS booked_net_cents
  FROM payment_settlements ps WHERE
    (ps.merchant_instance_id IS NULL OR ps.merchant_instance_id=l.merchant_instance_id)
    AND (ps.legal_entity_id IS NULL OR l.legal_entity_id IS NULL OR ps.legal_entity_id=l.legal_entity_id)
    AND ((l.source_kind='payment_id' AND ps.payment_id=l.source_id)
      OR (l.source_kind='refund_id' AND ps.refund_id=l.source_id)
      OR (l.source_kind='billing_payment_intent_id' AND ps.billing_payment_intent_id=l.source_id)
      OR (l.source_kind='billing_refund_id' AND ps.billing_refund_id=l.source_id))
) s ON true;

-- A held body cannot be removed in the same statement that releases a hold.
-- No raw event content is duplicated in the audit trail.
CREATE FUNCTION protect_payment_event_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.legal_hold AND (TG_OP = 'DELETE' OR OLD.encrypted_raw_payload IS DISTINCT FROM NEW.encrypted_raw_payload
      OR OLD.payload IS DISTINCT FROM NEW.payload) THEN
    RAISE EXCEPTION 'payment webhook is under legal hold' USING ERRCODE='55000';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF OLD.legal_hold IS DISTINCT FROM NEW.legal_hold THEN
    INSERT INTO audit_events(actor_type,action,entity_type,entity_id,before,after)
      VALUES ('system','webhook_legal_hold_transition','payment_events',NEW.id,
        jsonb_build_object('legal_hold',OLD.legal_hold),
        jsonb_build_object('legal_hold',NEW.legal_hold,'database_role',current_user));
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_protect_payment_event_hold BEFORE UPDATE OR DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION protect_payment_event_hold();
