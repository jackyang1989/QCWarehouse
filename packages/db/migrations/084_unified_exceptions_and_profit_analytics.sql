-- Migration 084: Unified Operational Exception Center & Real Business Profit/Storage Analytics (TASK-239 · PKG-11 Wave 79 · E626-E628)
-- Authoritative refs: 01-116 §10/§69/§71/§71.2/§112, PAGE-M01/M08/M19/M30, UX-A01/Z23/RUX10/R06/R10/T56.
-- Append-only migration; never mutates 001..083.

CREATE TABLE exception_center_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL UNIQUE CHECK (char_length(dedup_key) BETWEEN 4 AND 160),
  source_domain text NOT NULL CHECK (source_domain IN (
    'receiving_exception',
    'incident_case',
    'inspection_exception',
    'media_anomaly',
    'reconciliation_discrepancy',
    'monitoring_alert',
    'billing_dispute',
    'payment_dispute',
    'outbox_dead_letter',
    'storage_overdue'
  )),
  source_entity_id text NOT NULL CHECK (char_length(source_entity_id) BETWEEN 1 AND 128),
  warehouse_id uuid REFERENCES warehouses(id),
  org_id uuid REFERENCES organizations(id),
  responsibility_party text NOT NULL DEFAULT 'unassigned' CHECK (responsibility_party IN (
    'unassigned',
    'warehouse_ops',
    'qa_team',
    'customer_support',
    'finance',
    'platform_engineering',
    'customer_action',
    'external_carrier'
  )),
  assigned_to uuid REFERENCES users(id),
  escalation_level int NOT NULL DEFAULT 0 CHECK (escalation_level BETWEEN 0 AND 3),
  sla_due_at timestamptz,
  triage_status text NOT NULL DEFAULT 'open' CHECK (triage_status IN (
    'open',
    'claimed',
    'in_progress',
    'escalated',
    'verified_closed_by_source'
  )),
  note text CHECK (note IS NULL OR char_length(note) <= 1000),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_exception_center_assignments_domain_status
  ON exception_center_assignments (source_domain, triage_status, updated_at DESC);

CREATE INDEX idx_exception_center_assignments_warehouse
  ON exception_center_assignments (warehouse_id, triage_status)
  WHERE warehouse_id IS NOT NULL;

CREATE TABLE exception_center_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL CHECK (char_length(dedup_key) BETWEEN 4 AND 160),
  action text NOT NULL CHECK (action IN (
    'claim',
    'reassign',
    'escalate',
    'note',
    'verify_source_closed',
    'reopen'
  )),
  actor_user_id uuid NOT NULL REFERENCES users(id),
  from_assigned_to uuid REFERENCES users(id),
  to_assigned_to uuid REFERENCES users(id),
  responsibility_party text CHECK (responsibility_party IS NULL OR responsibility_party IN (
    'unassigned',
    'warehouse_ops',
    'qa_team',
    'customer_support',
    'finance',
    'platform_engineering',
    'customer_action',
    'external_carrier'
  )),
  escalation_level int CHECK (escalation_level IS NULL OR escalation_level BETWEEN 0 AND 3),
  note text CHECK (note IS NULL OR char_length(note) <= 1000),
  source_state_snapshot text NOT NULL CHECK (char_length(source_state_snapshot) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_exception_center_events_dedup
  ON exception_center_events (dedup_key, created_at DESC);

CREATE OR REPLACE FUNCTION guard_exception_center_events_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'exception_center_events rows are append-only immutable audit records'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_exception_center_events_immutable
  BEFORE UPDATE OR DELETE ON exception_center_events
  FOR EACH ROW EXECUTE FUNCTION guard_exception_center_events_immutable();

CREATE TABLE profit_preflight_rux10_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (run_code ~ '^[A-Z0-9_-]{4,64}$'),
  cost_model_id uuid REFERENCES cost_models(id),
  pricing_version_ref text CHECK (pricing_version_ref IS NULL OR char_length(pricing_version_ref) <= 120),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  fx_cny_per_usd numeric(10, 4) NOT NULL CHECK (fx_cny_per_usd > 0),
  fx_source text NOT NULL CHECK (char_length(fx_source) BETWEEN 2 AND 120),
  scenarios_json jsonb NOT NULL,
  duplicate_charge_detected boolean NOT NULL,
  negative_margin_detected boolean NOT NULL,
  unknown_cost_items_count int NOT NULL DEFAULT 0 CHECK (unknown_cost_items_count >= 0),
  verdict text NOT NULL CHECK (verdict IN (
    'PASS_PREFLIGHT_DRAFT_ONLY',
    'BLOCK_DUPLICATE_CHARGE',
    'BLOCK_NEGATIVE_MARGIN',
    'INCOMPLETE_UNKNOWN_COSTS'
  )),
  commercial_approval_owner text NOT NULL DEFAULT 'TASK-197B' CHECK (commercial_approval_owner = 'TASK-197B'),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_profit_preflight_rux10_created
  ON profit_preflight_rux10_runs (created_at DESC);

CREATE OR REPLACE FUNCTION guard_profit_preflight_rux10_runs_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'profit_preflight_rux10_runs rows are append-only immutable preflight audit records'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_profit_preflight_rux10_runs_immutable
  BEFORE UPDATE OR DELETE ON profit_preflight_rux10_runs
  FOR EACH ROW EXECUTE FUNCTION guard_profit_preflight_rux10_runs_immutable();
