-- PKG-9 Wave 59 (TASK-230 · E544–E546 · PAGE-C27)
-- Signed No-Login Payment Links, Stop-Reminder Lifecycle & Rate-Limited Public Access Audit

CREATE TABLE billing_payment_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_code text NOT NULL UNIQUE CHECK (char_length(link_code) >= 8 AND char_length(link_code) <= 48),
  org_id uuid NOT NULL REFERENCES organizations(id),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  statement_version integer NOT NULL DEFAULT 1 CHECK (statement_version > 0),
  purpose text NOT NULL DEFAULT 'statement_checkout' CHECK (purpose IN ('statement_checkout', 'quote_payment')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  token_prefix text NOT NULL CHECK (char_length(token_prefix) >= 6 AND char_length(token_prefix) <= 16),
  token_hmac text NOT NULL CHECK (token_hmac ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked', 'superseded', 'expired', 'paid')),
  expires_at timestamptz NOT NULL,
  issued_by uuid REFERENCES users(id),
  issued_via text NOT NULL DEFAULT 'customer_portal' CHECK (issued_via IN ('customer_portal', 'staff_billing', 'email_reminder', 'system_outbox')),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoke_reason text,
  superseded_by_link_id uuid REFERENCES billing_payment_links(id),
  paid_at timestamptz,
  paid_intent_id uuid REFERENCES billing_payment_intents(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_billing_payment_links_active_stmt
  ON billing_payment_links (statement_id)
  WHERE state = 'active';

CREATE INDEX idx_billing_payment_links_org_stmt
  ON billing_payment_links (org_id, statement_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_billing_payment_links()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_payment_links rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.statement_id <> OLD.statement_id
    OR NEW.statement_version <> OLD.statement_version
    OR NEW.purpose <> OLD.purpose
    OR NEW.token_hash <> OLD.token_hash
    OR NEW.token_prefix <> OLD.token_prefix
    OR NEW.token_hmac <> OLD.token_hmac
    OR NEW.expires_at <> OLD.expires_at
    OR NEW.created_at <> OLD.created_at
  THEN
    RAISE EXCEPTION 'billing_payment_links cryptographic binding and identity fields are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.state = 'paid' AND NEW.state <> 'paid' THEN
    RAISE EXCEPTION 'billing_payment_links paid state is terminal'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_billing_payment_links_guard
  BEFORE UPDATE OR DELETE ON billing_payment_links
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_payment_links();


CREATE TABLE billing_payment_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  statement_id uuid NOT NULL REFERENCES billing_statements(id),
  payment_link_id uuid REFERENCES billing_payment_links(id),
  stage_code text NOT NULL CHECK (char_length(stage_code) >= 2 AND char_length(stage_code) <= 64),
  dedupe_key text NOT NULL UNIQUE CHECK (char_length(dedupe_key) >= 4 AND char_length(dedupe_key) <= 160),
  state text NOT NULL DEFAULT 'scheduled' CHECK (
    state IN (
      'scheduled',
      'queued',
      'sent',
      'stopped_paid',
      'stopped_canceled',
      'stopped_expired',
      'stopped_superseded',
      'failed'
    )
  ),
  scheduled_for timestamptz NOT NULL,
  sent_at timestamptz,
  stopped_at timestamptz,
  stop_reason text,
  outbox_event_id bigint REFERENCES outbox_events(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_billing_payment_reminders_due
  ON billing_payment_reminders (state, scheduled_for)
  WHERE state = 'scheduled';

CREATE INDEX idx_billing_payment_reminders_stmt
  ON billing_payment_reminders (statement_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_billing_payment_reminders_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing_payment_reminders rows cannot be deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_billing_payment_reminders_no_delete
  BEFORE DELETE ON billing_payment_reminders
  FOR EACH ROW
  EXECUTE FUNCTION guard_billing_payment_reminders_no_delete();


CREATE TABLE public_payment_link_access_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash_prefix text NOT NULL CHECK (char_length(token_hash_prefix) >= 6 AND char_length(token_hash_prefix) <= 16),
  payment_link_id uuid REFERENCES billing_payment_links(id),
  client_key_hash text NOT NULL CHECK (client_key_hash ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('view', 'checkout', 'rate_limited')),
  outcome text NOT NULL CHECK (char_length(outcome) >= 2 AND char_length(outcome) <= 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_public_payment_link_access_rate
  ON public_payment_link_access_log (client_key_hash, action, created_at DESC);

CREATE INDEX idx_public_payment_link_access_link
  ON public_payment_link_access_log (payment_link_id, created_at DESC)
  WHERE payment_link_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_public_payment_link_access_log_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'public_payment_link_access_log is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_public_payment_link_access_log_append_only
  BEFORE UPDATE OR DELETE ON public_payment_link_access_log
  FOR EACH ROW
  EXECUTE FUNCTION guard_public_payment_link_access_log_append_only();
