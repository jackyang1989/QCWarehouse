CREATE TABLE task240_shift_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id uuid NOT NULL REFERENCES staff_work_shifts(id),
  r06_snapshot_id uuid NOT NULL REFERENCES labor_verification_snapshots(id),
  reviewed_by uuid NOT NULL REFERENCES users(id),
  manifest_sha256 text NOT NULL UNIQUE CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  trial_report_sha256 text NOT NULL CHECK (trial_report_sha256 ~ '^[0-9a-f]{64}$'),
  candidate_git_sha text NOT NULL CHECK (candidate_git_sha ~ '^[0-9a-f]{40}$'),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  reviewed_at timestamptz NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  CHECK (started_at < ended_at AND ended_at <= reviewed_at AND reviewed_at <= imported_at),
  UNIQUE (shift_id, r06_snapshot_id),
  UNIQUE (id, r06_snapshot_id)
);

CREATE FUNCTION prevent_task240_shift_verification_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'TASK-240 shift verifications are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_task240_shift_verifications_immutable
  BEFORE UPDATE OR DELETE ON task240_shift_verifications
  FOR EACH ROW EXECUTE FUNCTION prevent_task240_shift_verification_changes();

ALTER TABLE labor_verification_snapshots ADD CONSTRAINT uq_labor_snapshot_campaign UNIQUE (id, campaign_id);

ALTER TABLE commercial_approval_packages
  ADD COLUMN business_owner_user_id uuid REFERENCES users(id),
  ADD COLUMN r06_snapshot_id uuid,
  ADD COLUMN task240_shift_verification_id uuid,
  ADD FOREIGN KEY (r06_snapshot_id, r06_campaign_id) REFERENCES labor_verification_snapshots(id, campaign_id),
  ADD FOREIGN KEY (task240_shift_verification_id, r06_snapshot_id) REFERENCES task240_shift_verifications(id, r06_snapshot_id),
  ADD CONSTRAINT require_bound_commercial_evidence CHECK (decision_state <> 'BUSINESS_APPROVED' OR (
    business_owner_user_id IS NOT NULL AND approved_by = business_owner_user_id
    AND r06_snapshot_id IS NOT NULL AND task240_shift_verification_id IS NOT NULL
    AND shift_trial_evidence_ref = task240_shift_verification_id::text
  )) NOT VALID;

CREATE FUNCTION prevent_commercial_evidence_rebinding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_owner_user_id IS DISTINCT FROM OLD.business_owner_user_id
     OR NEW.r06_snapshot_id IS DISTINCT FROM OLD.r06_snapshot_id
     OR NEW.task240_shift_verification_id IS DISTINCT FROM OLD.task240_shift_verification_id THEN
    RAISE EXCEPTION 'The owner and verified evidence are frozen when the commercial package is prepared' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_commercial_evidence_binding_immutable BEFORE UPDATE ON commercial_approval_packages
  FOR EACH ROW EXECUTE FUNCTION prevent_commercial_evidence_rebinding();
