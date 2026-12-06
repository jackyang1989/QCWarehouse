-- PKG-10 Wave 67 (TASK-226 · E569–E573 · C01–C09)
-- Six-Dimension Order Closure Governance, Append-Only Closure Audit Records,
-- Controlled Post-Closure Events & Reopen, and Scope Revision Decline Columns.
-- Strictly additive migration; historical 001–071 remain untouched.

ALTER TABLE scope_revisions
  ADD COLUMN IF NOT EXISTS declined_at timestamptz,
  ADD COLUMN IF NOT EXISTS declined_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS decline_reason text CHECK (decline_reason IS NULL OR char_length(decline_reason) <= 600);

CREATE INDEX IF NOT EXISTS idx_scope_revisions_open_order
  ON scope_revisions (order_id)
  WHERE accepted_at IS NULL AND declined_at IS NULL;


CREATE TABLE order_closure_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_code text NOT NULL UNIQUE CHECK (policy_code ~ '^[A-Z0-9_-]{3,40}$'),
  auto_close_enabled boolean NOT NULL DEFAULT false,
  allow_manual_close boolean NOT NULL DEFAULT true,
  allow_hard_gate_bypass boolean NOT NULL DEFAULT false CHECK (allow_hard_gate_bypass = false),
  unarrived_cancel_reminder_days integer NOT NULL DEFAULT 14 CHECK (unarrived_cancel_reminder_days BETWEEN 1 AND 180),
  scope_decline_expiry_days integer NOT NULL DEFAULT 7 CHECK (scope_decline_expiry_days BETWEEN 1 AND 90),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO order_closure_policies (
  policy_code, auto_close_enabled, allow_manual_close, allow_hard_gate_bypass,
  unarrived_cancel_reminder_days, scope_decline_expiry_days, note
) VALUES (
  'ORDER-CLOSURE-DEFAULT',
  false,
  true,
  false,
  14,
  7,
  'Default six-dimension order closure policy: manual closure enabled, hard gates strictly non-bypassable.'
) ON CONFLICT (policy_code) DO NOTHING;


CREATE TABLE order_closure_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  closure_sequence integer NOT NULL CHECK (closure_sequence >= 1),
  closure_mode text NOT NULL CHECK (
    closure_mode IN ('normal_complete', 'legal_cancelled', 'partial_completed', 'reclosed_after_event')
  ),
  policy_code text NOT NULL REFERENCES order_closure_policies(policy_code),
  dimensions_snapshot jsonb NOT NULL,
  active_golden_benchmark_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz NOT NULL DEFAULT now(),
  note text CHECK (note IS NULL OR char_length(note) <= 600),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, closure_sequence)
);

CREATE INDEX idx_order_closure_records_order_seq
  ON order_closure_records (order_id, closure_sequence DESC);

CREATE INDEX idx_order_closure_records_org_closed
  ON order_closure_records (org_id, closed_at DESC);

CREATE OR REPLACE FUNCTION guard_order_closure_records_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order_closure_records is append-only; historical closure snapshots cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_order_closure_records_append_only
  BEFORE UPDATE OR DELETE ON order_closure_records
  FOR EACH ROW
  EXECUTE FUNCTION guard_order_closure_records_append_only();


CREATE TABLE order_post_closure_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  event_kind text NOT NULL CHECK (
    event_kind IN (
      'shipment_return_reintake',
      'carrier_loss',
      'payment_dispute',
      'customer_complaint',
      'report_correction',
      'golden_sample_anomaly',
      'late_parcel_after_cancel',
      'scope_decline_exit'
    )
  ),
  affected_dimensions text[] NOT NULL CHECK (cardinality(affected_dimensions) >= 1),
  source_entity_type text NOT NULL CHECK (char_length(source_entity_type) >= 2 AND char_length(source_entity_type) <= 64),
  source_entity_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  reopened_scope text NOT NULL CHECK (
    reopened_scope IN (
      'none',
      'disposition_only',
      'after_sales_only',
      'financial_only',
      'report_revision_only',
      'custody_and_after_sales'
    )
  ),
  summary text NOT NULL CHECK (char_length(summary) >= 2 AND char_length(summary) <= 600),
  resolution_note text CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 600),
  original_closed_at timestamptz,
  opened_by uuid REFERENCES users(id),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_order_post_closure_events_active_source
  ON order_post_closure_events (order_id, event_kind, source_entity_id)
  WHERE status <> 'resolved';

CREATE INDEX idx_order_post_closure_events_order
  ON order_post_closure_events (order_id, status, created_at DESC);

CREATE INDEX idx_order_post_closure_events_org
  ON order_post_closure_events (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_order_post_closure_events()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_post_closure_events rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.event_kind IS DISTINCT FROM OLD.event_kind
    OR NEW.source_entity_type IS DISTINCT FROM OLD.source_entity_type
    OR NEW.source_entity_id IS DISTINCT FROM OLD.source_entity_id
    OR NEW.original_closed_at IS DISTINCT FROM OLD.original_closed_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'order_post_closure_events immutable identity/source/original_closed_at cannot change'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'resolved' THEN
    IF NEW.status <> OLD.status
      OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
      OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by
      OR NEW.resolution_note IS DISTINCT FROM OLD.resolution_note
      OR NEW.summary IS DISTINCT FROM OLD.summary
      OR NEW.reopened_scope IS DISTINCT FROM OLD.reopened_scope
      OR NEW.affected_dimensions IS DISTINCT FROM OLD.affected_dimensions
    THEN
      RAISE EXCEPTION 'resolved order_post_closure_events row is immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_order_post_closure_events_guard
  BEFORE UPDATE OR DELETE ON order_post_closure_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_order_post_closure_events();
