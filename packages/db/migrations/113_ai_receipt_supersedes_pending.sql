-- TASK-191. A real receipt retires an unreviewed manual proposal. It is
-- neither a finance rejection nor proof of any amount. Approved evidence
-- and previous adjustments are not rewritten.
ALTER TABLE ai_billing_evidence_submissions
  ADD COLUMN superseded_by_invocation_id uuid UNIQUE REFERENCES ai_invocations(id),
  ADD COLUMN superseded_at timestamptz,
  DROP CONSTRAINT ai_billing_evidence_submissions_status_check,
  DROP CONSTRAINT ai_billing_evidence_submissions_check1,
  ADD CONSTRAINT ai_billing_review_state CHECK (
    (status='superseded_by_receipt' AND superseded_by_invocation_id IS NOT NULL
     AND superseded_at IS NOT NULL AND superseded_at>=submitted_at
     AND reviewed_by IS NULL AND reviewed_at IS NULL AND reason_code IS NULL AND evidence_id IS NULL)
    OR (superseded_by_invocation_id IS NULL AND superseded_at IS NULL AND (
      (status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND reason_code IS NULL AND evidence_id IS NULL)
      OR (reviewed_by IS NOT NULL AND reviewed_by<>submitted_by AND reviewed_at IS NOT NULL AND reviewed_at>=submitted_at
        AND ((status='manual_verified' AND evidence_id IS NOT NULL AND reason_code IS NULL)
          OR (status='rejected' AND evidence_id IS NULL AND reason_code IS NOT NULL)))
    ))
  );

DROP INDEX ai_billing_submission_hold_idx, ai_billing_submission_line_idx,
           ai_billing_submission_attempt_idx, ai_billing_submission_digest_idx;
CREATE UNIQUE INDEX ai_billing_submission_hold_idx ON ai_billing_evidence_submissions(reservation_id)
  WHERE status IN ('pending','manual_verified');
CREATE UNIQUE INDEX ai_billing_submission_line_idx ON ai_billing_evidence_submissions
  (instance_id,lower(provider_invoice_ref),lower(provider_line_ref)) WHERE status IN ('pending','manual_verified');
CREATE UNIQUE INDEX ai_billing_submission_attempt_idx ON ai_billing_evidence_submissions
  (instance_id,provider_attempt_sha256) WHERE status IN ('pending','manual_verified');
CREATE UNIQUE INDEX ai_billing_submission_digest_idx ON ai_billing_evidence_submissions(source_line_sha256)
  WHERE status IN ('pending','manual_verified');

-- The canonical attempt key is unique. Never match by job alone, a time
-- range, a provider amount, or the job's *current* attempt after a retry.
CREATE VIEW ai_pending_submission_receipts AS
  SELECT s.id AS submission_id, v.id AS invocation_id
  FROM ai_billing_evidence_submissions s
  JOIN ai_budget_reservations r ON r.id=s.reservation_id AND r.instance_id=s.instance_id
  JOIN ai_provider_instances p ON p.id=r.instance_id
  JOIN audit_events a ON a.id=s.recovery_audit_id AND a.action='category_translation_outcome_unknown'
    AND a.actor_type='system' AND a.actor_id IS NULL AND a.entity_type='ai_translation_jobs'
    AND a.after->>'error_code'='AI_LEASE_OUTCOME_UNKNOWN'
    AND a.after->'held_reservation_ids' @> jsonb_build_array(r.id::text)
  JOIN ai_translation_jobs j ON j.id=a.entity_id AND j.entity_type='category_label_draft'
  JOIN ai_invocations v ON v.reservation_id=r.id AND v.attempt_key=r.reservation_key
    AND v.environment=p.environment AND v.logical_task_id=j.id AND v.instance_id=r.instance_id AND v.model_id=r.model_id
    AND v.rate_version_id IS NOT DISTINCT FROM r.rate_version_id
    AND v.purpose_code=r.purpose_code AND v.invocation_kind='production_translation'
    AND NOT v.cache_hit AND v.status<>'budget_blocked'
  WHERE s.status='pending' AND r.reservation_key IN (
    'job:'||j.id::text||':a'||(a.after->>'attempt')||':primary',
    'job:'||j.id::text||':a'||(a.after->>'attempt')||':fallback'
  );

CREATE OR REPLACE FUNCTION guard_ai_billing_submission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  review_fields text[] := ARRAY['status','reviewed_by','reviewed_at','reason_code','evidence_id',
                                'superseded_by_invocation_id','superseded_at'];
BEGIN
  IF TG_OP='INSERT' AND NEW.status='pending' THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR OLD.status<>'pending' OR NEW.status='pending' OR
     (to_jsonb(OLD)-review_fields) IS DISTINCT FROM (to_jsonb(NEW)-review_fields) THEN
    RAISE EXCEPTION 'Immutable AI billing submission' USING ERRCODE='23514';
  END IF;
  IF NEW.status='superseded_by_receipt' THEN
    IF NOT EXISTS (SELECT 1 FROM ai_pending_submission_receipts m
                   WHERE m.submission_id=OLD.id AND m.invocation_id=NEW.superseded_by_invocation_id) THEN
      RAISE EXCEPTION 'AI billing receipt does not match the original hold' USING ERRCODE='23514';
    END IF;
    INSERT INTO audit_events(actor_type,action,entity_type,entity_id,after)
    VALUES ('system','ai_billing_evidence_superseded','ai_billing_evidence_submissions',OLD.id,
      jsonb_build_object('reservation_id',OLD.reservation_id,'recovery_audit_id',OLD.recovery_audit_id::text,
                         'invocation_id',NEW.superseded_by_invocation_id,'status',NEW.status));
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

-- The receipt writer already owns the reservation. Acquire only the pending
-- submission here; never take the job, budget or provider locks in reverse.
CREATE FUNCTION supersede_ai_billing_on_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ai_billing_evidence_submissions s
     SET status='superseded_by_receipt', superseded_by_invocation_id=NEW.id, superseded_at=clock_timestamp()
    FROM ai_pending_submission_receipts m
   WHERE m.invocation_id=NEW.id AND m.submission_id=s.id AND s.status='pending';
  RETURN NULL;
END $$;
CREATE TRIGGER ai_billing_receipt_arrived AFTER INSERT ON ai_invocations FOR EACH ROW
  WHEN (NEW.reservation_id IS NOT NULL AND NEW.invocation_kind='production_translation'
        AND NOT NEW.cache_hit AND NEW.status<>'budget_blocked')
  EXECUTE FUNCTION supersede_ai_billing_on_receipt();

-- Repair pre-113 pending rows using the same exact linkage and audited guard.
UPDATE ai_billing_evidence_submissions s
   SET status='superseded_by_receipt', superseded_by_invocation_id=m.invocation_id, superseded_at=clock_timestamp()
  FROM ai_pending_submission_receipts m WHERE m.submission_id=s.id AND s.status='pending';
