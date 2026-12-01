-- PKG-6 Wave 36 (TASK-207A · E313-E318): Multi-Merchant Payment Instance Secrets, Routing, Audits & Protection

-- 1. Encrypted per-merchant payment credential vault (supports key version & webhook rotating grace window)
CREATE TABLE IF NOT EXISTS merchant_instance_secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id) ON DELETE CASCADE,
  secret_name text NOT NULL CHECK (secret_name IN ('secret_key', 'webhook_secret', 'publishable_key', 'client_id', 'client_secret')),
  ciphertext bytea NOT NULL,
  masked_hint text NOT NULL,
  key_version int NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotating_grace', 'rotated', 'revoked')),
  grace_until timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  rotated_by uuid REFERENCES users(id),
  rotated_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS merchant_instance_secrets_active_uniq
  ON merchant_instance_secrets (merchant_instance_id, secret_name)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS merchant_instance_secrets_grace_idx
  ON merchant_instance_secrets (merchant_instance_id, secret_name, grace_until)
  WHERE status = 'rotating_grace';

-- 2. Extend merchant_instances with webhook path & live health probes (zero plaintext credentials)
ALTER TABLE merchant_instances
  ADD COLUMN IF NOT EXISTS webhook_endpoint_path text,
  ADD COLUMN IF NOT EXISTS webhook_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_health_status text NOT NULL DEFAULT 'unknown'
    CHECK (last_health_status IN ('unknown', 'healthy', 'degraded', 'unconfigured', 'error', 'blocked')),
  ADD COLUMN IF NOT EXISTS last_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_check_summary text,
  ADD COLUMN IF NOT EXISTS capabilities jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 3. Bind financial records permanently to originating merchant_instance & legal_entity
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id),
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid REFERENCES legal_entities(id),
  ADD COLUMN IF NOT EXISTS credential_version int;

CREATE INDEX IF NOT EXISTS idx_payments_merchant_state
  ON payments (merchant_instance_id, state, updated_at DESC);

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id),
  ADD COLUMN IF NOT EXISTS manual_followup_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS manual_followup_reason text;

CREATE INDEX IF NOT EXISTS idx_refunds_merchant_state
  ON refunds (merchant_instance_id, state, created_at DESC);

ALTER TABLE payment_events
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id),
  ADD COLUMN IF NOT EXISTS environment text CHECK (environment IS NULL OR environment IN ('sandbox', 'live')),
  ADD COLUMN IF NOT EXISTS external_account_id text,
  ADD COLUMN IF NOT EXISTS encrypted_raw_payload bytea,
  ADD COLUMN IF NOT EXISTS raw_payload_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS matched_via_grace_secret boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_payment_events_merchant_env
  ON payment_events (merchant_instance_id, environment, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_events_raw_expiry
  ON payment_events (raw_payload_expires_at)
  WHERE encrypted_raw_payload IS NOT NULL;

ALTER TABLE payment_disputes
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id);

ALTER TABLE payment_settlements
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id),
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid REFERENCES legal_entities(id);

CREATE INDEX IF NOT EXISTS idx_payment_settlements_merchant
  ON payment_settlements (merchant_instance_id, settled_at DESC);

-- 4. Immutability trigger: once a payment is bound to a merchant instance or legal entity, prevent silent reassignment
CREATE OR REPLACE FUNCTION lock_payment_merchant_binding() RETURNS trigger AS $$
BEGIN
  IF OLD.merchant_instance_id IS NOT NULL AND NEW.merchant_instance_id IS DISTINCT FROM OLD.merchant_instance_id THEN
    RAISE EXCEPTION 'Payment merchant_instance_id cannot be reassigned once bound'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.legal_entity_id IS NOT NULL AND NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id THEN
    RAISE EXCEPTION 'Payment legal_entity_id cannot be reassigned once bound'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_payments_merchant_immutable ON payments;
CREATE TRIGGER trg_payments_merchant_immutable
  BEFORE UPDATE ON payments
  FOR EACH ROW
  EXECUTE FUNCTION lock_payment_merchant_binding();
