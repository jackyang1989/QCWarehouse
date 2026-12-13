-- TASK-191: a staff submission is not evidence. A second person must
-- independently check the provider original; no raw statement is stored.
CREATE TABLE ai_billing_evidence_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES ai_budget_reservations(id),
  instance_id uuid NOT NULL REFERENCES ai_provider_instances(id),
  recovery_audit_id bigint NOT NULL REFERENCES audit_events(id),
  provider_invoice_ref text NOT NULL CHECK (provider_invoice_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider_line_ref text NOT NULL CHECK (provider_line_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider_attempt_sha256 text NOT NULL CHECK (provider_attempt_sha256 ~ '^[a-f0-9]{64}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('provider_statement','provider_confirmation')),
  source_line_sha256 text NOT NULL CHECK (source_line_sha256 ~ '^[a-f0-9]{64}$'),
  billing_period text NOT NULL CHECK (billing_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency text NOT NULL CHECK (currency='USD'),
  outcome text NOT NULL CHECK (outcome IN ('charged','confirmed_no_charge')),
  billed_cents integer NOT NULL,
  CHECK ((outcome='charged' AND billed_cents>0) OR (outcome='confirmed_no_charge' AND billed_cents=0)),
  submitted_by uuid NOT NULL REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','manual_verified','rejected')),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  reason_code text CHECK (reason_code IN ('ambiguous_attempt','source_mismatch','amount_mismatch','invalid_evidence')),
  evidence_id uuid UNIQUE REFERENCES ai_reservation_billing_evidence(id),
  CHECK (
    (status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND reason_code IS NULL AND evidence_id IS NULL)
    OR (reviewed_by IS NOT NULL AND reviewed_by<>submitted_by AND reviewed_at IS NOT NULL AND reviewed_at>=submitted_at
        AND ((status='manual_verified' AND evidence_id IS NOT NULL AND reason_code IS NULL)
          OR (status='rejected' AND evidence_id IS NULL AND reason_code IS NOT NULL)))
  )
);
-- Only a rejected submission can be superseded. Its original content and
-- review remain available for audit.
CREATE UNIQUE INDEX ai_billing_submission_hold_idx ON ai_billing_evidence_submissions(reservation_id)
  WHERE status<>'rejected';
CREATE UNIQUE INDEX ai_billing_submission_line_idx ON ai_billing_evidence_submissions
  (instance_id,lower(provider_invoice_ref),lower(provider_line_ref)) WHERE status<>'rejected';
CREATE UNIQUE INDEX ai_billing_submission_attempt_idx ON ai_billing_evidence_submissions
  (instance_id,provider_attempt_sha256) WHERE status<>'rejected';
CREATE UNIQUE INDEX ai_billing_submission_digest_idx ON ai_billing_evidence_submissions(source_line_sha256)
  WHERE status<>'rejected';

CREATE FUNCTION guard_ai_billing_submission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  review_fields text[] := ARRAY['status','reviewed_by','reviewed_at','reason_code','evidence_id'];
BEGIN
  IF TG_OP='INSERT' AND NEW.status='pending' THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR OLD.status<>'pending' OR NEW.status='pending' OR
     (to_jsonb(OLD)-review_fields) IS DISTINCT FROM (to_jsonb(NEW)-review_fields) THEN
    RAISE EXCEPTION 'Immutable AI billing submission' USING ERRCODE='23514';
  END IF;
  IF NEW.status='manual_verified' AND NOT EXISTS (
    SELECT 1 FROM ai_reservation_billing_evidence e
    WHERE e.id=NEW.evidence_id AND e.reservation_id=NEW.reservation_id AND e.instance_id=NEW.instance_id
      AND e.recovery_audit_id=NEW.recovery_audit_id AND e.provider_invoice_ref=NEW.provider_invoice_ref
      AND e.provider_line_ref=NEW.provider_line_ref AND e.line_sha256=NEW.source_line_sha256
      AND e.billing_period=NEW.billing_period AND e.currency=NEW.currency
      AND e.outcome=NEW.outcome AND e.billed_cents=NEW.billed_cents
  ) THEN
    RAISE EXCEPTION 'AI billing review does not match the original line' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_billing_submission_review_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ai_billing_evidence_submissions
  FOR EACH ROW EXECUTE FUNCTION guard_ai_billing_submission();
