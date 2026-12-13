-- TASK-207A / 229B. Keep the immutable checkout terms and record independently
-- proved cash as a separate, refund-only leg. No automatic historical backfill.
-- On rollback stop producers and retain posted cash, refunds and review holds.
ALTER TABLE billing_payment_intents
  ADD COLUMN discrepant_checkout_id uuid REFERENCES billing_payment_intents(id),
  ADD CONSTRAINT billing_discrepant_cash_only CHECK (discrepant_checkout_id IS NULL OR (
    discrepant_checkout_id<>id AND provider='stripe' AND confirmed_by_server AND confirmed_at IS NOT NULL
    AND state IN ('succeeded','partially_refunded','refunded')
    AND received_amount_cents IS NOT DISTINCT FROM amount_cents
    AND reconciliation_reason IS NOT DISTINCT FROM 'stripe_amount_discrepancy'
    AND coalesce(provider_payment_intent_id ~ '^pi_[a-zA-Z0-9_-]+$',false)
    AND coalesce(provider_ref ~ '^cs_(test|live)_[a-zA-Z0-9_-]+$',false)
    AND coalesce(provider_data->>'charge_id' ~ '^ch_[a-zA-Z0-9_-]+$',false)
    AND coalesce(provider_data->>'event_id' ~ '^evt_[a-zA-Z0-9_-]+$',false)
    AND NOT (provider_data ?| ARRAY['checkout_url','checkout_request_enc','demo'])
  ));
CREATE UNIQUE INDEX uq_billing_discrepant_original ON billing_payment_intents(discrepant_checkout_id)
  WHERE discrepant_checkout_id IS NOT NULL;
CREATE UNIQUE INDEX uq_billing_discrepant_pi ON billing_payment_intents(merchant_instance_id,environment,provider_payment_intent_id)
  WHERE discrepant_checkout_id IS NOT NULL;
CREATE UNIQUE INDEX uq_billing_discrepant_session ON billing_payment_intents(merchant_instance_id,environment,provider_ref)
  WHERE discrepant_checkout_id IS NOT NULL;
CREATE UNIQUE INDEX uq_billing_discrepant_charge ON billing_payment_intents(merchant_instance_id,environment,(provider_data->>'charge_id'))
  WHERE discrepant_checkout_id IS NOT NULL;

CREATE FUNCTION guard_secondary_discrepant_cash() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.discrepant_checkout_id IS DISTINCT FROM OLD.discrepant_checkout_id
      OR (OLD.discrepant_checkout_id IS NOT NULL AND
          (to_jsonb(NEW)-'state'-'updated_at' IS DISTINCT FROM to_jsonb(OLD)-'state'-'updated_at'
           OR (OLD.state='refunded' AND NEW.state<>'refunded')
           OR (OLD.state='partially_refunded' AND NEW.state='succeeded')))
      OR (OLD.provider_data ? 'stripe_amount_review' AND
          (NEW.provider_data->'stripe_amount_review' IS DISTINCT FROM OLD.provider_data->'stripe_amount_review'
           OR (OLD.provider_data ? 'verified_nonbookable_cash' AND
               NEW.provider_data->'verified_nonbookable_cash' IS DISTINCT FROM OLD.provider_data->'verified_nonbookable_cash')
           OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref
           OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.environment IS DISTINCT FROM OLD.environment
           OR NEW.provider_payment_intent_id IS DISTINCT FROM OLD.provider_payment_intent_id
           OR NEW.confirmed_by_server OR NEW.provider_data ? 'checkout_url'
           OR NEW.state NOT IN ('processing','failed','canceled'))) THEN
      RAISE EXCEPTION 'Secondary receipt or reviewed checkout is immutable' USING ERRCODE='55000';
    END IF;
  END IF;
  IF NEW.discrepant_checkout_id IS NOT NULL THEN
    IF TG_OP='INSERT' AND (NEW.state<>'succeeded' OR NOT EXISTS (
      SELECT 1 FROM billing_payment_intents p JOIN billing_statements s ON s.id=p.statement_id
      JOIN merchant_instances m ON m.id=p.merchant_instance_id
       WHERE p.id=NEW.discrepant_checkout_id AND p.discrepant_checkout_id IS NULL
         AND p.provider='stripe' AND p.provider_data ? 'stripe_amount_review' AND NOT p.confirmed_by_server
         AND p.state IN ('processing','failed','canceled') AND p.provider_ref=NEW.provider_ref
         AND p.environment=NEW.environment AND p.statement_id=NEW.statement_id AND p.org_id=NEW.org_id
         AND p.merchant_instance_id=NEW.merchant_instance_id AND p.legal_entity_id=NEW.legal_entity_id
         AND (p.amount_cents<>NEW.amount_cents OR p.currency<>NEW.currency)
         AND p.provider_payment_intent_id IS NULL AND NOT (p.provider_data ? 'verified_nonbookable_cash')
         AND (p.provider_data#>>'{stripe_amount_review,pi}' IS NULL OR
           p.provider_data#>>'{stripe_amount_review,pi}'=NEW.provider_payment_intent_id)
         AND NEW.confirmed_at BETWEEN date_trunc('second',p.created_at) AND clock_timestamp()
         AND (NEW.environment='live')=(NEW.provider_ref ~ '^cs_live_')
         AND NOT EXISTS (SELECT 1 FROM receivable_obligations o WHERE o.applied_payment_intent_id IN (p.id,NEW.id))
         AND s.org_id=p.org_id AND s.merchant_instance_id=p.merchant_instance_id AND s.legal_entity_id=p.legal_entity_id
         AND s.applied_payment_intent_id IS DISTINCT FROM p.id AND s.applied_payment_intent_id IS DISTINCT FROM NEW.id
         AND s.total_cents=p.amount_cents AND s.currency=p.currency
         AND m.provider='stripe' AND m.environment=p.environment AND m.legal_entity_id=p.legal_entity_id
         AND m.external_account_id=NEW.provider_data->>'account_id'
         AND NOT EXISTS (SELECT 1 FROM billing_payment_allocations a WHERE a.payment_intent_id=p.id)
         FOR SHARE OF p,m
    )) THEN
      RAISE EXCEPTION 'Unbound secondary cash receipt' USING ERRCODE='55000';
    END IF;
    IF TG_OP='UPDATE' AND OLD.state IS DISTINCT FROM NEW.state AND NOT EXISTS (
      SELECT 1 FROM billing_refunds r WHERE r.payment_intent_id=NEW.id AND r.state='succeeded'
        AND r.provider=NEW.provider AND r.merchant_instance_id=NEW.merchant_instance_id
        AND r.org_id=NEW.org_id AND r.statement_id=NEW.statement_id AND r.currency=NEW.currency
        AND r.legal_entity_id=NEW.legal_entity_id AND r.provider_ref IS NOT NULL
      HAVING CASE WHEN NEW.state='refunded' THEN sum(r.amount_cents)=NEW.amount_cents
        ELSE sum(r.amount_cents) BETWEEN 1 AND NEW.amount_cents-1 END
    ) THEN
      RAISE EXCEPTION 'Unproved secondary cash refund' USING ERRCODE='55000';
    END IF;
  END IF;
  -- Serialize against ordinary secondary receipts too; never presume historical
  -- ordinary payments are duplicate-free when applying this additive migration.
  IF NEW.provider='stripe' AND NEW.provider_payment_intent_id IS NOT NULL AND
     (TG_OP='INSERT' OR OLD.provider_payment_intent_id IS DISTINCT FROM NEW.provider_payment_intent_id) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('secondary-pi:' || NEW.merchant_instance_id::text || ':' ||
      NEW.environment || ':' || NEW.provider_payment_intent_id,0));
    IF EXISTS (SELECT 1 FROM billing_payment_intents x WHERE x.id<>NEW.id AND x.provider='stripe'
        AND x.merchant_instance_id=NEW.merchant_instance_id AND x.environment=NEW.environment
        AND x.provider_payment_intent_id=NEW.provider_payment_intent_id
        AND (x.discrepant_checkout_id IS NOT NULL OR NEW.discrepant_checkout_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'Captured Stripe PI is already recorded' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_secondary_discrepant_cash BEFORE INSERT OR UPDATE ON billing_payment_intents
  FOR EACH ROW EXECUTE FUNCTION guard_secondary_discrepant_cash();

CREATE FUNCTION reject_secondary_cash_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  receipt uuid;
BEGIN
  IF TG_TABLE_NAME='billing_payment_allocations' THEN
    receipt:=NEW.payment_intent_id;
  ELSIF TG_TABLE_NAME='billing_refund_allocations' THEN
    SELECT payment_intent_id INTO receipt FROM billing_refunds WHERE id=NEW.refund_id;
  ELSIF TG_TABLE_NAME='billing_payment_links' THEN
    receipt:=NEW.paid_intent_id;
  ELSE
    receipt:=NEW.applied_payment_intent_id;
  END IF;
  IF receipt IS NOT NULL AND EXISTS (
    SELECT 1 FROM billing_payment_intents p WHERE p.id=receipt AND
      (p.discrepant_checkout_id IS NOT NULL OR p.provider_data ? 'stripe_amount_review')
  ) THEN
    RAISE EXCEPTION 'Unapplied discrepancy cannot satisfy an obligation' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_billing_discrepant_allocation BEFORE INSERT ON billing_payment_allocations
  FOR EACH ROW EXECUTE FUNCTION reject_secondary_cash_allocation();
CREATE TRIGGER trg_billing_discrepant_refund_allocation BEFORE INSERT ON billing_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION reject_secondary_cash_allocation();
CREATE TRIGGER trg_billing_discrepant_obligation BEFORE INSERT OR UPDATE OF applied_payment_intent_id ON receivable_obligations
  FOR EACH ROW EXECUTE FUNCTION reject_secondary_cash_allocation();
CREATE TRIGGER trg_billing_discrepant_statement BEFORE INSERT OR UPDATE OF applied_payment_intent_id ON billing_statements
  FOR EACH ROW EXECUTE FUNCTION reject_secondary_cash_allocation();
CREATE TRIGGER trg_billing_discrepant_link BEFORE INSERT OR UPDATE OF paid_intent_id ON billing_payment_links
  FOR EACH ROW EXECUTE FUNCTION reject_secondary_cash_allocation();
