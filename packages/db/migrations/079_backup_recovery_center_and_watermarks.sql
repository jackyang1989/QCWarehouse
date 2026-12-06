-- PKG-11 Wave 74 (TASK-236): System Backup & Recovery Center, Independent Copy Verification, Tombstone Anti-Resurrection & SoD Production Approvals

CREATE TABLE IF NOT EXISTS backup_policies (
  policy_key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  schedule_cron text NOT NULL DEFAULT '0 3 * * *',
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  retention_daily_count int NOT NULL DEFAULT 30 CHECK (retention_daily_count >= 1 AND retention_daily_count <= 3650),
  retention_weekly_count int NOT NULL DEFAULT 12 CHECK (retention_weekly_count >= 0 AND retention_weekly_count <= 520),
  backup_target_instance_id uuid REFERENCES storage_instances(id),
  db_backup_mode text NOT NULL DEFAULT 'logical_pg_dump' CHECK (db_backup_mode IN ('logical_pg_dump', 'physical_wal_pitr')),
  pitr_verified boolean NOT NULL DEFAULT false,
  encryption_key_version text NOT NULL DEFAULT 'kms-v1',
  target_rpo_seconds int NOT NULL DEFAULT 86400 CHECK (target_rpo_seconds >= 60),
  target_rto_seconds int NOT NULL DEFAULT 14400 CHECK (target_rto_seconds >= 60),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO backup_policies (policy_key)
VALUES ('primary_system_backup')
ON CONFLICT (policy_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS backup_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (char_length(run_code) BETWEEN 6 AND 64),
  policy_key text REFERENCES backup_policies(policy_key),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual', 'pre_migration', 'pre_release')),
  status text NOT NULL CHECK (
    status IN (
      'queued',
      'running',
      'uploaded',
      'integrity_verified',
      'awaiting_restore_drill',
      'restore_verified',
      'failed',
      'expired'
    )
  ),
  git_sha text,
  latest_migration text,
  migrations_count int NOT NULL DEFAULT 0 CHECK (migrations_count >= 0),
  db_dump_uri text,
  db_dump_bytes bigint CHECK (db_dump_bytes IS NULL OR db_dump_bytes >= 0),
  db_dump_sha256 text CHECK (db_dump_sha256 IS NULL OR db_dump_sha256 ~ '^[a-f0-9]{64}$'),
  independent_copy_storage_instance_id uuid REFERENCES storage_instances(id),
  independent_copy_verified boolean NOT NULL DEFAULT false,
  object_manifest_count int NOT NULL DEFAULT 0 CHECK (object_manifest_count >= 0),
  missing_objects_count int NOT NULL DEFAULT 0 CHECK (missing_objects_count >= 0),
  manifest_sha256 text CHECK (manifest_sha256 IS NULL OR manifest_sha256 ~ '^[a-f0-9]{64}$'),
  manifest_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  encryption_key_version text,
  error_code text,
  error_summary text,
  triggered_by uuid REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    status NOT IN ('integrity_verified', 'awaiting_restore_drill', 'restore_verified')
    OR (db_dump_sha256 IS NOT NULL AND manifest_sha256 IS NOT NULL AND missing_objects_count = 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_backup_runs_status_created
  ON backup_runs (status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_backup_runs_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Backup runs are immutable audit evidence and cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('integrity_verified', 'awaiting_restore_drill', 'restore_verified') THEN
    IF NEW.run_code IS DISTINCT FROM OLD.run_code
       OR NEW.trigger_kind IS DISTINCT FROM OLD.trigger_kind
       OR NEW.git_sha IS DISTINCT FROM OLD.git_sha
       OR NEW.latest_migration IS DISTINCT FROM OLD.latest_migration
       OR NEW.migrations_count IS DISTINCT FROM OLD.migrations_count
       OR NEW.db_dump_uri IS DISTINCT FROM OLD.db_dump_uri
       OR NEW.db_dump_bytes IS DISTINCT FROM OLD.db_dump_bytes
       OR NEW.db_dump_sha256 IS DISTINCT FROM OLD.db_dump_sha256
       OR NEW.independent_copy_storage_instance_id IS DISTINCT FROM OLD.independent_copy_storage_instance_id
       OR NEW.independent_copy_verified IS DISTINCT FROM OLD.independent_copy_verified
       OR NEW.object_manifest_count IS DISTINCT FROM OLD.object_manifest_count
       OR NEW.missing_objects_count IS DISTINCT FROM OLD.missing_objects_count
       OR NEW.manifest_sha256 IS DISTINCT FROM OLD.manifest_sha256
       OR NEW.manifest_json IS DISTINCT FROM OLD.manifest_json
       OR NEW.encryption_key_version IS DISTINCT FROM OLD.encryption_key_version THEN
      RAISE EXCEPTION 'Verified backup manifest and checksums are strictly immutable' USING ERRCODE = '55000';
    END IF;
  END IF;

  IF OLD.status = 'restore_verified' AND NEW.status NOT IN ('restore_verified', 'expired') THEN
    RAISE EXCEPTION 'Restore-verified backup run status cannot regress backward' USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'expired' AND NEW.status <> 'expired' THEN
    RAISE EXCEPTION 'Expired backup run status is terminal' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_backup_runs_immutable ON backup_runs;
CREATE TRIGGER trg_guard_backup_runs_immutable
  BEFORE UPDATE OR DELETE ON backup_runs
  FOR EACH ROW EXECUTE FUNCTION guard_backup_runs_immutable();

CREATE TABLE IF NOT EXISTS restore_verification_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (char_length(run_code) BETWEEN 6 AND 64),
  backup_run_id uuid NOT NULL REFERENCES backup_runs(id),
  environment_kind text NOT NULL CHECK (environment_kind IN ('isolated_empty_db', 'staging_clone', 'dr_rehearsal')),
  source_db_fingerprint text NOT NULL,
  target_db_fingerprint text NOT NULL,
  outbound_side_effects_disabled boolean NOT NULL CHECK (outbound_side_effects_disabled = true),
  status text NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
  measured_rpo_seconds int CHECK (measured_rpo_seconds IS NULL OR measured_rpo_seconds >= 0),
  measured_rto_ms int CHECK (measured_rto_ms IS NULL OR measured_rto_ms >= 0),
  corrupt_backup_rejected boolean NOT NULL DEFAULT false,
  tombstone_replay_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  watermark_reconciliation jsonb NOT NULL DEFAULT '{}'::jsonb,
  domain_integrity_checks jsonb NOT NULL DEFAULT '{}'::jsonb,
  failure_reason text,
  executed_by uuid REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_db_fingerprint <> target_db_fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_restore_verification_runs_backup
  ON restore_verification_runs (backup_run_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_restore_verification_runs_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Restore verification runs are immutable evidence and cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('passed', 'failed') THEN
    RAISE EXCEPTION 'Completed restore verification runs cannot be modified' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_restore_verification_runs_immutable ON restore_verification_runs;
CREATE TRIGGER trg_guard_restore_verification_runs_immutable
  BEFORE UPDATE OR DELETE ON restore_verification_runs
  FOR EACH ROW EXECUTE FUNCTION guard_restore_verification_runs_immutable();

CREATE TABLE IF NOT EXISTS production_restore_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_run_id uuid NOT NULL REFERENCES backup_runs(id),
  restore_verification_run_id uuid NOT NULL REFERENCES restore_verification_runs(id),
  target_environment text NOT NULL CHECK (char_length(target_environment) BETWEEN 2 AND 120),
  status text NOT NULL CHECK (status IN ('pending_approval', 'approved_for_ops_runbook', 'rejected', 'superseded')),
  maintenance_mode_confirmed boolean NOT NULL DEFAULT false,
  rollback_plan text NOT NULL CHECK (char_length(rollback_plan) BETWEEN 8 AND 2000),
  external_watermark_plan text NOT NULL CHECK (char_length(external_watermark_plan) BETWEEN 8 AND 2000),
  requested_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  rejection_reason text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR approved_by <> requested_by),
  CHECK (
    status <> 'approved_for_ops_runbook'
    OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND maintenance_mode_confirmed = true)
  )
);

CREATE INDEX IF NOT EXISTS idx_prod_restore_approvals_status
  ON production_restore_approvals (status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_production_restore_approvals() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Production restore approvals are immutable and cannot be deleted' USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('approved_for_ops_runbook', 'rejected') THEN
    RAISE EXCEPTION 'Terminal production restore approval decisions are immutable' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_production_restore_approvals ON production_restore_approvals;
CREATE TRIGGER trg_guard_production_restore_approvals
  BEFORE UPDATE OR DELETE ON production_restore_approvals
  FOR EACH ROW EXECUTE FUNCTION guard_production_restore_approvals();
