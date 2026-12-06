-- 066_unified_receivables_secondary_billing_and_reconciliation.sql
-- PKG-9 Wave 58 (TASK-229 · E533–E538): Unified Receivable Obligations, Consolidated Secondary Billing Statements,
-- Server-Verified Payment Intents & Cent-Exact Allocations, Original-Merchant Refunds & Disputes,
-- Carrier/Packing Cost Ledger, and MFA-Audited Financial Adjustments.
-- Strictly additive migration; historical 001–065 remain untouched.

CREATE TABLE receivable_obligations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  obligation_no text NOT NULL UNIQUE CHECK (char_length(obligation_no) >= 6 AND char_length(obligation_no) <= 64),
  org_id uuid NOT NULL REFERENCES organizations(id),
  purpose text NOT NULL CHECK (
    purpose IN (
      'inspection',
      'scope_addition',
      'domestic_freight',
      'seller_return',
      'packing_handling',
      'overdue_storage',
      'reference_sealing',
      'reference_renewal',
      'customer_reinspection'
    )
  ),
  state text NOT NULL DEFAULT 'open' CHECK (
    state IN (
      'estimated',
      'pending_confirmation',
      'open',
      'processing',
      'partially_paid',
      'paid',
      'failed',
      'cancelled',
      'expired',
      'superseded',
      'refunding',
      'partially_refunded',
      'refunded',
      'disputed'
    )
  ),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  paid_cents integer NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  refunded_cents integer NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  waived_cents integer NOT NULL DEFAULT 0 CHECK (waived_cents >= 0),
  rework_zero_fee boolean NOT NULL DEFAULT false,
  legal_entity_id uuid REFERENCES legal_entities(id),
  merchant_instance_id uuid REFERENCES merchant_instances(id),
  order_id uuid REFERENCES orders(id),
  service_group_id uuid REFERENCES commerce_service_groups(id),
  warehouse_item_id uuid REFERENCES warehouse_items(id),
  storage_clock_id uuid REFERENCES storage_custody_clocks(id),
  dispatch_batch_id uuid REFERENCES dispatch_batches(id),
  quote_version_id uuid,
  quote_expires_at timestamptz,
  rate_policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_ref_type text NOT NULL CHECK (char_length(source_ref_type) >= 2 AND char_length(source_ref_type) <= 64),
  source_ref_id text NOT NULL CHECK (char_length(source_ref_id) >= 1 AND char_length(source_ref_id) <= 128),
  applied_payment_intent_id uuid,
  free_authorization jsonb,
  voided_at timestamptz,
  void_reason text CHECK (void_reason IS NULL OR char_length(void_reason) <= 500),
  description_en text NOT NULL CHECK (char_length(description_en) >= 2 AND char_length(description_en) <= 500),
  description_zh text NOT NULL CHECK (char_length(description_zh) >= 2 AND char_length(description_zh) <= 500),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT rework_zero_fee OR amount_cents = 0),
  CHECK (paid_cents + waived_cents <= amount_cents OR paid_cents = amount_cents),
  CHECK (refunded_cents <= paid_cents)
);

CREATE UNIQUE INDEX uq_receivable_obligations_source_active
  ON receivable_obligations (org_id, source_ref_type, source_ref_id)
  WHERE voided_at IS NULL AND state NOT IN ('cancelled', 'superseded');

CREATE INDEX idx_receivable_obligations_org_state
  ON receivable_obligations (org_id, state, created_at DESC);

CREATE INDEX idx_receivable_obligations_merchant
  ON receivable_obligations (merchant_instance_id, state, created_at DESC);

CREATE OR REPLACE FUNCTION guard_receivable_obligations()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receivable_obligations rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.purpose <> OLD.purpose
    OR NEW.currency <> OLD.currency
    OR NEW.amount_cents <> OLD.amount_cents
    OR NEW.rework_zero_fee <> OLD.rework_zero_fee
    OR NEW.merchant_instance_id IS DISTINCT FROM OLD.merchant_instance_id
    OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
    OR NEW.rate_policy_snapshot IS DISTINCT FROM OLD.rate_policy_snapshot
    OR NEW.source_ref_type <> OLD.source_ref_type
    OR NEW.source_ref_id <> OLD.source_ref_id
  THEN
    RAISE EXCEPTION 'receivable_obligations immutable core terms cannot be modified'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.paid_cents < OLD.paid_cents OR NEW.refunded_cents < OLD.refunded_cents THEN
    RAISE EXCEPTION 'receivable_obligations paid_cents and refunded_cents are monotonic'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_receivable_obligations_guard
  BEFORE UPDATE OR DELETE ON receivable_obligations
  FOR EACH ROW
  EXECUTE FUNCTION guard_receivable_obligations();


CREATE TABLE receivable_obligation_sources (
  id bigserial PRIMARY KEY,
  obligation_id uuid NOT NULL REFERENCES receivable_obligations(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  source_kind text NOT NULL CHECK (
    source_kind IN ('storage_fee_accrual', 'manual_cost', 'dispatch_quote', 'scope_addition', 'golden_sample', 'other')
  ),
  source_id uuid NOT NULL,
  amount_cents integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_kind, source_id)
);

CREATE OR REPLACE FUNCTION guard_receivable_obligation_sources_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'receivable_obligation_sources is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_receivable_obligation_sources_append_only
  BEFORE UPDATE OR DELETE ON receivable_obligation_sources
  FOR EACH ROW
  EXECUTE FUNCTION guard_receivable_obligation_sources_append_only();


CREATE TABLE billing_statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_no text NOT NULL UNIQUE CHECK (char_length(statement_no) >= 6 AND char_length(statement_no) <= 64),
  org_id uuid NOT NULL REFERENCES organizations(id),
  currency text NOT NULL CHECK (currency IN ('USD', 'CNY')),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  total_cents integer NOT NULL CHECK (total_cents > 0),
  state text NOT NULL DEFAULT 'open' CHECK (
    state IN (
      'open',
      'processing',
      'paid',
      'partially_refunded',
      'refunded',
      'disputed',
      'expired',
      'cancelled',
      'superseded'
    )
  ),
  expires_at timestamptz NOT NULL,
  applied_payment_intent_id uuid,
  paid_at timestamptz,
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_billing_statements_org_state
  ON billing_statements (org_id, state, created_at DESC);

CREATE OR REPLACE FUNCTION guard_billing_statements()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_statements rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.currency <> OLD.currency
    OR NEW.merchant_instance_id <> OLD.merchant_instance_id
    OR NEW.legal_entity_id <> OLD.legal_entity_id
    OR NEW.total_cents <> OLD.total_cents
    OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
  THEN
    RAISE EXCEPTION 'billing_statements immutable commercial snapshot and merchant binding cannot change'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_billing_statements_guard
  BEFORE UPDATE OR DELETE ON billing_statements
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_statements();


CREATE TABLE billing_statement_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  obligation_id uuid NOT NULL REFERENCES receivable_obligations(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (statement_id, obligation_id)
);

CREATE UNIQUE INDEX uq_billing_statement_items_active_obligation
  ON billing_statement_items (obligation_id)
  WHERE is_active = true;


CREATE TABLE billing_payment_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  provider text NOT NULL CHECK (provider IN ('stripe', 'paypal_manual', 'paypal_auto')),
  environment text NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'live')),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  currency text NOT NULL CHECK (currency IN ('USD', 'CNY')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  state text NOT NULL DEFAULT 'requires_payment' CHECK (
    state IN ('requires_payment', 'processing', 'succeeded', 'failed', 'canceled', 'partially_refunded', 'refunded')
  ),
  provider_ref text,
  provider_payment_intent_id text,
  manual_state text,
  external_invoice_no text,
  external_transaction_id text,
  payer_email text,
  received_amount_cents integer,
  recorded_by uuid REFERENCES users(id),
  verified_by uuid REFERENCES users(id),
  confirmed_by_server boolean NOT NULL DEFAULT false,
  confirmed_at timestamptz,
  idempotency_key text NOT NULL UNIQUE,
  provider_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (verified_by IS NULL OR recorded_by IS DISTINCT FROM verified_by)
);

CREATE UNIQUE INDEX uq_billing_payment_intents_open_statement
  ON billing_payment_intents (statement_id)
  WHERE state IN ('requires_payment', 'processing');

CREATE INDEX idx_billing_payment_intents_statement
  ON billing_payment_intents (statement_id, created_at DESC);

CREATE INDEX idx_billing_payment_intents_provider_pi
  ON billing_payment_intents (provider_payment_intent_id)
  WHERE provider_payment_intent_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_billing_payment_intents()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_payment_intents rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.statement_id <> OLD.statement_id
    OR NEW.org_id <> OLD.org_id
    OR NEW.merchant_instance_id <> OLD.merchant_instance_id
    OR NEW.legal_entity_id <> OLD.legal_entity_id
    OR NEW.currency <> OLD.currency
    OR NEW.amount_cents <> OLD.amount_cents
  THEN
    RAISE EXCEPTION 'billing_payment_intents merchant/currency/amount binding is immutable'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_billing_payment_intents_guard
  BEFORE UPDATE OR DELETE ON billing_payment_intents
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_payment_intents();


CREATE TABLE billing_payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id uuid NOT NULL REFERENCES billing_payment_intents(id),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  obligation_id uuid NOT NULL REFERENCES receivable_obligations(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  currency text NOT NULL CHECK (currency IN ('USD', 'CNY')),
  allocated_cents integer NOT NULL CHECK (allocated_cents > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_intent_id, obligation_id)
);

CREATE INDEX idx_billing_payment_allocations_org_ob
  ON billing_payment_allocations (org_id, obligation_id);

CREATE OR REPLACE FUNCTION guard_billing_payment_allocations_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing_payment_allocations is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_billing_payment_allocations_append_only
  BEFORE UPDATE OR DELETE ON billing_payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_payment_allocations_append_only();


CREATE TABLE billing_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id uuid NOT NULL REFERENCES billing_payment_intents(id),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  provider text NOT NULL CHECK (provider IN ('stripe', 'paypal_manual', 'paypal_auto')),
  currency text NOT NULL CHECK (currency IN ('USD', 'CNY')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  state text NOT NULL DEFAULT 'requested' CHECK (state IN ('requested', 'approved', 'succeeded', 'failed', 'rejected')),
  source text NOT NULL DEFAULT 'platform' CHECK (source IN ('platform', 'provider_dashboard')),
  reason text NOT NULL CHECK (char_length(reason) >= 2 AND char_length(reason) <= 500),
  requested_by uuid REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  provider_ref text,
  physical_custody_already_handed_over boolean NOT NULL DEFAULT false,
  requires_manual_risk_review boolean NOT NULL DEFAULT false,
  manual_followup_required boolean NOT NULL DEFAULT false,
  manual_followup_reason text,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR requested_by IS DISTINCT FROM approved_by)
);

CREATE INDEX idx_billing_refunds_payment
  ON billing_refunds (payment_intent_id, created_at DESC);


CREATE TABLE billing_refund_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL REFERENCES billing_refunds(id),
  obligation_id uuid NOT NULL REFERENCES receivable_obligations(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  allocated_cents integer NOT NULL CHECK (allocated_cents > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (refund_id, obligation_id)
);

CREATE OR REPLACE FUNCTION guard_billing_refund_allocations_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing_refund_allocations is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_billing_refund_allocations_append_only
  BEFORE UPDATE OR DELETE ON billing_refund_allocations
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_refund_allocations_append_only();


CREATE TABLE billing_disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_dispute_id text NOT NULL UNIQUE CHECK (char_length(provider_dispute_id) >= 3 AND char_length(provider_dispute_id) <= 128),
  payment_intent_id uuid NOT NULL REFERENCES billing_payment_intents(id),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  currency text NOT NULL CHECK (currency IN ('USD', 'CNY')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  state text NOT NULL CHECK (char_length(state) >= 2 AND char_length(state) <= 64),
  evidence_due_at timestamptz,
  physical_custody_already_handed_over boolean NOT NULL DEFAULT false,
  requires_manual_risk_review boolean NOT NULL DEFAULT false,
  resolved_by uuid REFERENCES users(id),
  resolution_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);


CREATE TABLE finance_cost_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cost_kind text NOT NULL CHECK (
    cost_kind IN ('carrier_freight', 'packing_material', 'gateway_fee', 'fx_spread', 'incident_compensation')
  ),
  org_id uuid REFERENCES organizations(id),
  order_id uuid REFERENCES orders(id),
  dispatch_batch_id uuid REFERENCES dispatch_batches(id),
  merchant_instance_id uuid REFERENCES merchant_instances(id),
  external_channel text NOT NULL CHECK (char_length(external_channel) >= 2 AND char_length(external_channel) <= 64),
  external_ref text CHECK (external_ref IS NULL OR char_length(external_ref) <= 128),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  cost_cents integer NOT NULL CHECK (cost_cents > 0),
  voucher_note text NOT NULL CHECK (char_length(voucher_note) >= 2 AND char_length(voucher_note) <= 500),
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_finance_cost_external_ref
  ON finance_cost_ledger_entries (external_channel, external_ref)
  WHERE external_ref IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_finance_cost_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'finance_cost_ledger_entries is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_finance_cost_ledger_append_only
  BEFORE UPDATE OR DELETE ON finance_cost_ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION guard_finance_cost_ledger_append_only();


CREATE TABLE finance_manual_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_kind text NOT NULL CHECK (
    adjustment_kind IN ('reconciliation_writeoff', 'fee_adjustment', 'fx_variance', 'goodwill_credit')
  ),
  org_id uuid REFERENCES organizations(id),
  obligation_id uuid REFERENCES receivable_obligations(id),
  payment_intent_id uuid REFERENCES billing_payment_intents(id),
  merchant_instance_id uuid REFERENCES merchant_instances(id),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  delta_cents integer NOT NULL CHECK (delta_cents <> 0),
  reason text NOT NULL CHECK (char_length(reason) >= 3 AND char_length(reason) <= 500),
  approved_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION guard_finance_manual_adjustments_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'finance_manual_adjustments is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_finance_manual_adjustments_append_only
  BEFORE UPDATE OR DELETE ON finance_manual_adjustments
  FOR EACH ROW
  EXECUTE FUNCTION guard_finance_manual_adjustments_append_only();
