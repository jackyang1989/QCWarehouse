-- Migration 085: Commercial Approval & Official Configuration Readiness Gate (TASK-197B · PKG-11 Wave 81 · E629-E631)
-- Authoritative refs: 01-116 §10/§11/§43/§85/§108.1-108.4/§112.2, R06, BUSINESS_APPROVED vs PRODUCTION_APPROVED.
-- Append-only migration; never mutates 001..084.

CREATE TABLE commercial_approval_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_code text NOT NULL UNIQUE CHECK (package_code ~ '^[A-Z0-9_-]{4,64}$'),
  decision_state text NOT NULL DEFAULT 'DRAFT_CANDIDATE' CHECK (decision_state IN (
    'DRAFT_CANDIDATE',
    'BUSINESS_APPROVED',
    'REJECTED',
    'SUPERSEDED'
  )),
  -- Hard DB invariant: TASK-197B ONLY records commercial configuration approval; PRODUCTION_APPROVED belongs strictly to TASK-243.
  production_release_state text NOT NULL DEFAULT 'PRODUCTION_NOT_READY' CHECK (
    production_release_state = 'PRODUCTION_NOT_READY'
  ),
  config_capability_fingerprint text NOT NULL CHECK (char_length(config_capability_fingerprint) = 64),
  domain_snapshots_json jsonb NOT NULL,
  r06_campaign_id uuid REFERENCES labor_verification_campaigns(id),
  rux10_preflight_id uuid REFERENCES profit_preflight_rux10_runs(id),
  shift_trial_evidence_ref text CHECK (shift_trial_evidence_ref IS NULL OR char_length(trim(shift_trial_evidence_ref)) BETWEEN 6 AND 200),
  missing_prerequisites_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  prepared_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  business_owner_attestation text CHECK (business_owner_attestation IS NULL OR char_length(trim(business_owner_attestation)) BETWEEN 12 AND 1000),
  decision_note text CHECK (decision_note IS NULL OR char_length(trim(decision_note)) <= 1000),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_commercial_approval_business_requirements CHECK (
    decision_state <> 'BUSINESS_APPROVED'
    OR (
      approved_by IS NOT NULL
      AND approved_at IS NOT NULL
      AND r06_campaign_id IS NOT NULL
      AND rux10_preflight_id IS NOT NULL
      AND shift_trial_evidence_ref IS NOT NULL
      AND business_owner_attestation IS NOT NULL
      AND jsonb_typeof(missing_prerequisites_json) = 'array'
      AND jsonb_array_length(missing_prerequisites_json) = 0
    )
  ),
  CONSTRAINT chk_commercial_approval_sod CHECK (
    approved_by IS NULL OR approved_by <> prepared_by
  )
);

CREATE INDEX idx_commercial_approval_state_created
  ON commercial_approval_packages (decision_state, created_at DESC);

CREATE UNIQUE INDEX uq_commercial_approval_single_active
  ON commercial_approval_packages (decision_state)
  WHERE decision_state = 'BUSINESS_APPROVED';

CREATE OR REPLACE FUNCTION guard_commercial_approval_packages_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'commercial_approval_packages rows are immutable audit records and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  -- Immutable identity, fingerprint, snapshots, and preparer once created
  IF NEW.id <> OLD.id
     OR NEW.package_code <> OLD.package_code
     OR NEW.config_capability_fingerprint <> OLD.config_capability_fingerprint
     OR NEW.domain_snapshots_json IS DISTINCT FROM OLD.domain_snapshots_json
     OR NEW.r06_campaign_id IS DISTINCT FROM OLD.r06_campaign_id
     OR NEW.rux10_preflight_id IS DISTINCT FROM OLD.rux10_preflight_id
     OR NEW.missing_prerequisites_json IS DISTINCT FROM OLD.missing_prerequisites_json
     OR NEW.prepared_by <> OLD.prepared_by
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'commercial_approval_packages snapshot, evidence references, and preparer are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.decision_state IN ('REJECTED', 'SUPERSEDED') THEN
    RAISE EXCEPTION 'Terminal commercial_approval_packages state (%) cannot be modified', OLD.decision_state
      USING ERRCODE = '55000';
  END IF;

  IF OLD.decision_state = 'DRAFT_CANDIDATE' AND NEW.decision_state = 'SUPERSEDED' THEN
    RAISE EXCEPTION 'DRAFT_CANDIDATE package cannot transition directly to SUPERSEDED'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.decision_state = 'BUSINESS_APPROVED' THEN
    IF NEW.decision_state <> 'SUPERSEDED'
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.business_owner_attestation IS DISTINCT FROM OLD.business_owner_attestation
       OR NEW.shift_trial_evidence_ref IS DISTINCT FROM OLD.shift_trial_evidence_ref
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
      RAISE EXCEPTION 'BUSINESS_APPROVED package can only transition to SUPERSEDED without altering approval metadata'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_commercial_approval_packages_immutable
  BEFORE UPDATE OR DELETE ON commercial_approval_packages
  FOR EACH ROW EXECUTE FUNCTION guard_commercial_approval_packages_immutable();
