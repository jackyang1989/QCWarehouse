ALTER TABLE restore_verification_runs ADD COLUMN evidence_source text NOT NULL DEFAULT 'legacy_registration'
  CHECK (evidence_source IN ('legacy_registration', 'controlled_cli'));

CREATE UNIQUE INDEX uq_restore_controlled_pass_per_backup
  ON restore_verification_runs (backup_run_id) WHERE evidence_source = 'controlled_cli' AND status = 'passed';

ALTER TABLE recovery_runs ADD COLUMN restore_verification_run_id uuid UNIQUE REFERENCES restore_verification_runs(id);

CREATE VIEW trusted_restore_verifications AS
  SELECT v.* FROM restore_verification_runs v JOIN backup_runs b ON b.id = v.backup_run_id
  JOIN storage_instances s ON s.id = b.independent_copy_storage_instance_id
  WHERE v.evidence_source = 'controlled_cli' AND v.status = 'passed'
    AND v.corrupt_backup_rejected AND v.domain_integrity_checks->'cap28_zero_resurrection' = 'true'::jsonb
    AND b.status = 'restore_verified' AND b.independent_copy_verified AND b.missing_objects_count = 0
    AND s.storage_role = 'independent_backup' AND s.lifecycle_state = 'active' AND s.allow_reads
    AND b.manifest_json->>'verified_storage_fingerprint' = encode(sha256(convert_to(
      concat_ws(E'\n', s.endpoint_url, s.region, s.bucket, s.key_prefix, s.environment), 'UTF8')), 'hex');

CREATE VIEW trusted_reviewed_recoveries AS
  SELECT r.* FROM recovery_runs r JOIN trusted_restore_verifications v ON v.id = r.restore_verification_run_id;

CREATE VIEW effective_recovery_runs AS
  SELECT r.id, r.restored_to, r.started_at, r.finished_at, r.approved_by,
    CASE WHEN v.id IS NULL AND r.reconciliation->>'evidence_mode' = 'real_isolated_restore'
      THEN r.reconciliation || '{"evidence_mode":"historical_unverified","verified":false,"production_verified":false}'::jsonb
      ELSE r.reconciliation END AS reconciliation
  FROM recovery_runs r LEFT JOIN trusted_restore_verifications v ON v.id = r.restore_verification_run_id;
