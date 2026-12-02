-- PKG-6 Wave 39 (TASK-202B · E448–E450): Manual Quote Safe Claim, Order Conversion & Immutable Linkage
-- Strictly additive migration. Does NOT modify 001-046 or docs/contracts/*.

CREATE TABLE IF NOT EXISTS structured_manual_quote_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL UNIQUE REFERENCES structured_manual_quotes(id) ON DELETE RESTRICT,
  quote_version_id uuid NOT NULL REFERENCES structured_manual_quote_versions(id) ON DELETE RESTRICT,
  quote_version int NOT NULL CHECK (quote_version >= 1),
  inquiry_id uuid NOT NULL REFERENCES inquiry_requests(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  claimed_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  verified_email_hash text NOT NULL,
  claim_channel text NOT NULL CHECK (claim_channel IN ('token_link', 'workspace_inbox')),
  existing_cart_choice text NOT NULL DEFAULT 'none'
    CHECK (existing_cart_choice IN ('keep_existing_separate', 'clear_existing_draft', 'none')),
  converted_cart_id uuid REFERENCES commerce_carts(id) ON DELETE RESTRICT,
  converted_order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  inspection_quote_id uuid NOT NULL REFERENCES inspection_quotes(id) ON DELETE RESTRICT,
  initial_charge_item_id uuid NOT NULL REFERENCES charge_items(id) ON DELETE RESTRICT,
  terms_version_id uuid REFERENCES terms_versions(id),
  accepted_snapshot_hash text NOT NULL,
  accepted_scope_snapshot jsonb NOT NULL,
  report_locale_set text[] NOT NULL DEFAULT ARRAY['en-US']::text[],
  primary_report_locale text NOT NULL DEFAULT 'en-US',
  payment_status text NOT NULL DEFAULT 'awaiting_payment'
    CHECK (payment_status IN ('awaiting_payment', 'paid', 'cancelled', 'expired')),
  paid_at timestamptz,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (inquiry_id, quote_version_id)
);

CREATE INDEX IF NOT EXISTS idx_smq_claims_org_created
  ON structured_manual_quote_claims (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_smq_claims_inquiry_payment
  ON structured_manual_quote_claims (inquiry_id, payment_status);

CREATE INDEX IF NOT EXISTS idx_smq_claims_order
  ON structured_manual_quote_claims (converted_order_id);

CREATE OR REPLACE FUNCTION enforce_smq_claims_immutability()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'structured_manual_quote_claims is audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.quote_id IS DISTINCT FROM OLD.quote_id
     OR NEW.quote_version_id IS DISTINCT FROM OLD.quote_version_id
     OR NEW.quote_version IS DISTINCT FROM OLD.quote_version
     OR NEW.inquiry_id IS DISTINCT FROM OLD.inquiry_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.claimed_by_user_id IS DISTINCT FROM OLD.claimed_by_user_id
     OR NEW.verified_email_hash IS DISTINCT FROM OLD.verified_email_hash
     OR NEW.converted_order_id IS DISTINCT FROM OLD.converted_order_id
     OR NEW.inspection_quote_id IS DISTINCT FROM OLD.inspection_quote_id
     OR NEW.initial_charge_item_id IS DISTINCT FROM OLD.initial_charge_item_id
     OR NEW.accepted_snapshot_hash IS DISTINCT FROM OLD.accepted_snapshot_hash
     OR NEW.accepted_scope_snapshot IS DISTINCT FROM OLD.accepted_scope_snapshot THEN
    RAISE EXCEPTION 'Immutable acceptance fields on structured_manual_quote_claims cannot be modified'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.payment_status = 'paid' AND NEW.payment_status IS DISTINCT FROM 'paid' THEN
    RAISE EXCEPTION 'Paid structured_manual_quote_claims cannot revert payment_status'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_smq_claims_immutable ON structured_manual_quote_claims;
CREATE TRIGGER trg_smq_claims_immutable
  BEFORE UPDATE OR DELETE ON structured_manual_quote_claims
  FOR EACH ROW EXECUTE FUNCTION enforce_smq_claims_immutability();

ALTER TABLE structured_manual_quotes
  ADD COLUMN IF NOT EXISTS claimed_by_user_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS converted_order_id uuid REFERENCES orders(id),
  ADD COLUMN IF NOT EXISTS converted_cart_id uuid REFERENCES commerce_carts(id);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS structured_manual_quote_id uuid REFERENCES structured_manual_quotes(id),
  ADD COLUMN IF NOT EXISTS structured_manual_quote_version int;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_smq_unique
  ON orders (structured_manual_quote_id)
  WHERE structured_manual_quote_id IS NOT NULL;
