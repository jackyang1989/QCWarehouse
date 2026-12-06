-- PKG-11 Wave 71 (TASK-234 · E609–E613): Six-Dimension Read-Only Conservation Verification,
-- Deduplicated Discrepancy Queue, Anti-Fake-Resolve DB Guards & Lawful Compensation Actions
-- Strictly additive migration. Does NOT modify 001–075 or docs/contracts/*.

-- ============================================================================
-- 1. Reconciliation Scan Runs
-- ============================================================================
CREATE TABLE IF NOT EXISTS reconciliation_scan_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (run_code ~ '^REC-[A-Z0-9-]{6,48}$'),
  run_mode text NOT NULL CHECK (
    run_mode IN ('manual_full', 'manual_targeted', 'scheduled', 'post_compensation_reverify')
  ),
  scope_dimensions text[] NOT NULL CHECK (cardinality(scope_dimensions) >= 1),
  scope_org_id uuid REFERENCES organizations(id),
  scope_warehouse_id uuid REFERENCES warehouses(id),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  overall_health text NOT NULL DEFAULT 'unknown' CHECK (
    overall_health IN ('healthy', 'degraded', 'critical', 'unknown')
  ),
  dimension_summaries jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_discrepancies_found integer NOT NULL DEFAULT 0 CHECK (total_discrepancies_found >= 0),
  new_discrepancies_opened integer NOT NULL DEFAULT 0 CHECK (new_discrepancies_opened >= 0),
  discrepancies_reverified_resolved integer NOT NULL DEFAULT 0 CHECK (discrepancies_reverified_resolved >= 0),
  triggered_by uuid REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  error_summary text
);

CREATE INDEX IF NOT EXISTS idx_recon_scan_runs_started
  ON reconciliation_scan_runs (started_at DESC, status);

CREATE OR REPLACE FUNCTION guard_reconciliation_scan_runs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reconciliation_scan_runs cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.run_code IS DISTINCT FROM OLD.run_code
    OR NEW.run_mode IS DISTINCT FROM OLD.run_mode
    OR NEW.scope_dimensions IS DISTINCT FROM OLD.scope_dimensions
    OR NEW.scope_org_id IS DISTINCT FROM OLD.scope_org_id
    OR NEW.scope_warehouse_id IS DISTINCT FROM OLD.scope_warehouse_id
    OR NEW.triggered_by IS DISTINCT FROM OLD.triggered_by
    OR NEW.started_at IS DISTINCT FROM OLD.started_at
  THEN
    RAISE EXCEPTION 'reconciliation_scan_runs identity and scope columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reconciliation_scan_runs_guard ON reconciliation_scan_runs;
CREATE TRIGGER trg_reconciliation_scan_runs_guard
  BEFORE UPDATE OR DELETE ON reconciliation_scan_runs
  FOR EACH ROW
  EXECUTE FUNCTION guard_reconciliation_scan_runs();

-- ============================================================================
-- 2. Deduplicated Discrepancy Queue (Zero Fake-Resolve Guard)
-- ============================================================================
CREATE TABLE IF NOT EXISTS reconciliation_discrepancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  discrepancy_code text NOT NULL UNIQUE CHECK (discrepancy_code ~ '^DISC-[A-Z0-9-]{6,48}$'),
  dimension text NOT NULL CHECK (
    dimension IN (
      'scope_coverage',
      'physical_custody',
      'region_address',
      'finance_merchant',
      'evidence_device',
      'clocks_leases'
    )
  ),
  anomaly_code text NOT NULL CHECK (char_length(anomaly_code) >= 3 AND char_length(anomaly_code) <= 96),
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  primary_entity_type text NOT NULL CHECK (char_length(primary_entity_type) >= 2 AND char_length(primary_entity_type) <= 64),
  primary_entity_id uuid NOT NULL,
  primary_entity_ref text,
  org_id uuid REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  related_links jsonb NOT NULL DEFAULT '[]'::jsonb,
  title_en text NOT NULL,
  title_zh text NOT NULL,
  expected_fact jsonb NOT NULL DEFAULT '{}'::jsonb,
  actual_fact jsonb NOT NULL DEFAULT '{}'::jsonb,
  recommended_action text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (
    status IN (
      'open',
      'acknowledged',
      'compensating',
      'pending_reverification',
      'verified_resolved',
      'superseded_exception'
    )
  ),
  owner_user_id uuid REFERENCES users(id),
  first_detected_run_id uuid NOT NULL REFERENCES reconciliation_scan_runs(id),
  last_detected_run_id uuid NOT NULL REFERENCES reconciliation_scan_runs(id),
  detection_count integer NOT NULL DEFAULT 1 CHECK (detection_count >= 1),
  first_detected_at timestamptz NOT NULL DEFAULT now(),
  last_detected_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_by uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  resolution_run_id uuid REFERENCES reconciliation_scan_runs(id),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_recon_disc_open_dedup
  ON reconciliation_discrepancies (dimension, anomaly_code, primary_entity_type, primary_entity_id)
  WHERE status IN ('open', 'acknowledged', 'compensating', 'pending_reverification');

CREATE INDEX IF NOT EXISTS idx_recon_disc_status_dim
  ON reconciliation_discrepancies (status, dimension, severity, last_detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_recon_disc_org_wh
  ON reconciliation_discrepancies (org_id, warehouse_id, status);

CREATE OR REPLACE FUNCTION guard_reconciliation_discrepancies()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reconciliation_discrepancies cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.discrepancy_code IS DISTINCT FROM OLD.discrepancy_code
    OR NEW.dimension IS DISTINCT FROM OLD.dimension
    OR NEW.anomaly_code IS DISTINCT FROM OLD.anomaly_code
    OR NEW.primary_entity_type IS DISTINCT FROM OLD.primary_entity_type
    OR NEW.primary_entity_id IS DISTINCT FROM OLD.primary_entity_id
    OR NEW.first_detected_run_id IS DISTINCT FROM OLD.first_detected_run_id
    OR NEW.first_detected_at IS DISTINCT FROM OLD.first_detected_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'reconciliation_discrepancies immutable origin fields cannot change'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'verified_resolved' AND NEW.status IS DISTINCT FROM 'verified_resolved' THEN
    RAISE EXCEPTION 'verified_resolved discrepancy rows are immutable; recurring anomalies open a new record'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'verified_resolved' AND (NEW.resolution_run_id IS NULL OR NEW.resolved_at IS NULL) THEN
    RAISE EXCEPTION 'reconciliation_discrepancies cannot transition to verified_resolved without resolution_run_id and resolved_at'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reconciliation_discrepancies_guard ON reconciliation_discrepancies;
CREATE TRIGGER trg_reconciliation_discrepancies_guard
  BEFORE UPDATE OR DELETE ON reconciliation_discrepancies
  FOR EACH ROW
  EXECUTE FUNCTION guard_reconciliation_discrepancies();

-- ============================================================================
-- 3. Lawful Compensation Audit Trail (Append-Only + DB-Enforced SoD)
-- ============================================================================
CREATE TABLE IF NOT EXISTS reconciliation_compensation_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  discrepancy_id uuid NOT NULL REFERENCES reconciliation_discrepancies(id),
  action_kind text NOT NULL CHECK (
    action_kind IN (
      'reverify_only',
      'expire_stale_lease_or_session',
      'stop_orphan_storage_clock',
      'revoke_stale_payment_link',
      'expire_stale_export_bundle',
      'sync_receivable_paid_state',
      'sync_batch_release_eligibility',
      'open_order_block',
      'create_support_escalation_ticket',
      'record_manual_exception'
    )
  ),
  executed_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  reason text NOT NULL CHECK (char_length(reason) >= 2 AND char_length(reason) <= 1000),
  before_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  after_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  reverify_run_id uuid REFERENCES reconciliation_scan_runs(id),
  outcome text NOT NULL CHECK (
    outcome IN (
      'compensated_and_verified',
      'compensated_still_open',
      'no_op_already_clean',
      'rejected',
      'exception_recorded'
    )
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR approved_by <> executed_by)
);

CREATE INDEX IF NOT EXISTS idx_recon_comp_disc
  ON reconciliation_compensation_actions (discrepancy_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_reconciliation_compensation_actions()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'reconciliation_compensation_actions is append-only and cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_reconciliation_compensation_actions_append_only ON reconciliation_compensation_actions;
CREATE TRIGGER trg_reconciliation_compensation_actions_append_only
  BEFORE UPDATE OR DELETE ON reconciliation_compensation_actions
  FOR EACH ROW
  EXECUTE FUNCTION guard_reconciliation_compensation_actions();
