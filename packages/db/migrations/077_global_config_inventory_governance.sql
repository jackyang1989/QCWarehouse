-- PKG-11 Wave 72 (TASK-235): Global Config Inventory Versioning, SoD Governance, Audit Runs & Warehouse Address Region Reference

CREATE TABLE IF NOT EXISTS app_config_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  config_key text NOT NULL CHECK (char_length(config_key) BETWEEN 3 AND 120),
  domain_id text NOT NULL CHECK (char_length(domain_id) BETWEEN 2 AND 64),
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (
    status IN ('draft', 'pending_approval', 'published', 'superseded', 'rejected', 'rolled_back')
  ),
  value_json jsonb NOT NULL,
  previous_value_json jsonb,
  change_reason text NOT NULL CHECK (char_length(change_reason) BETWEEN 2 AND 600),
  requires_sod boolean NOT NULL DEFAULT false,
  authored_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  rolled_back_from_version_id uuid REFERENCES app_config_versions(id),
  cache_generation bigint NOT NULL DEFAULT 1 CHECK (cache_generation >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  published_at timestamptz,
  UNIQUE (config_key, version),
  CHECK (NOT requires_sod OR approved_by IS NULL OR approved_by <> authored_by),
  CHECK (status <> 'published' OR (published_at IS NOT NULL AND published_by IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_app_config_versions_key_created
  ON app_config_versions (config_key, version DESC);

CREATE INDEX IF NOT EXISTS idx_app_config_versions_pending
  ON app_config_versions (status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_app_config_versions() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Config versions are immutable history and cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('published', 'superseded', 'rolled_back') THEN
    IF NEW.config_key IS DISTINCT FROM OLD.config_key
       OR NEW.domain_id IS DISTINCT FROM OLD.domain_id
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.value_json IS DISTINCT FROM OLD.value_json
       OR NEW.previous_value_json IS DISTINCT FROM OLD.previous_value_json
       OR NEW.change_reason IS DISTINCT FROM OLD.change_reason
       OR NEW.requires_sod IS DISTINCT FROM OLD.requires_sod
       OR NEW.authored_by IS DISTINCT FROM OLD.authored_by
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.published_by IS DISTINCT FROM OLD.published_by
       OR NEW.rolled_back_from_version_id IS DISTINCT FROM OLD.rolled_back_from_version_id
       OR NEW.cache_generation IS DISTINCT FROM OLD.cache_generation
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.published_at IS DISTINCT FROM OLD.published_at THEN
      RAISE EXCEPTION 'Committed app_config_versions records are immutable' USING ERRCODE = '55000';
    END IF;
    IF OLD.status = 'superseded' AND NEW.status IS DISTINCT FROM 'superseded' THEN
      RAISE EXCEPTION 'Superseded config version cannot revert status in-place; create a rollback version instead' USING ERRCODE = '55000';
    END IF;
    IF OLD.status = 'rolled_back' AND NEW.status IS DISTINCT FROM 'rolled_back' THEN
      RAISE EXCEPTION 'Rolled-back config version cannot change status in-place' USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.status = 'published' AND NEW.requires_sod THEN
    IF NEW.approved_by IS NULL OR NEW.approved_by = NEW.authored_by THEN
      RAISE EXCEPTION 'Sensitive config changes requiring SoD cannot publish without distinct approved_by' USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_app_config_versions ON app_config_versions;
CREATE TRIGGER trg_guard_app_config_versions
  BEFORE UPDATE OR DELETE ON app_config_versions
  FOR EACH ROW EXECUTE FUNCTION guard_app_config_versions();

CREATE TABLE IF NOT EXISTS config_consistency_audit_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (char_length(run_code) BETWEEN 6 AND 64),
  triggered_by uuid REFERENCES users(id),
  total_domains integer NOT NULL CHECK (total_domains >= 1),
  domains_configured integer NOT NULL DEFAULT 0 CHECK (domains_configured >= 0),
  domains_draft_only integer NOT NULL DEFAULT 0 CHECK (domains_draft_only >= 0),
  domains_drift_or_incomplete integer NOT NULL DEFAULT 0 CHECK (domains_drift_or_incomplete >= 0),
  overall_status text NOT NULL CHECK (overall_status IN ('verified_consistent', 'drift_detected', 'incomplete_setup')),
  domain_results jsonb NOT NULL DEFAULT '[]'::jsonb,
  cache_generation bigint NOT NULL DEFAULT 1 CHECK (cache_generation >= 1),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION guard_config_consistency_audit_runs() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Config consistency audit runs are strictly append-only' USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_config_consistency_audit_runs ON config_consistency_audit_runs;
CREATE TRIGGER trg_guard_config_consistency_audit_runs
  BEFORE UPDATE OR DELETE ON config_consistency_audit_runs
  FOR EACH ROW EXECUTE FUNCTION guard_config_consistency_audit_runs();

ALTER TABLE warehouse_addresses
  ADD COLUMN IF NOT EXISTS region_id uuid REFERENCES regions(id),
  ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id);

CREATE INDEX IF NOT EXISTS idx_warehouse_addresses_region_id
  ON warehouse_addresses (region_id) WHERE region_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_warehouse_addresses_warehouse_id
  ON warehouse_addresses (warehouse_id) WHERE warehouse_id IS NOT NULL;
