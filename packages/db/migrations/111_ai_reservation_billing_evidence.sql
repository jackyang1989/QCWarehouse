-- TASK-191. Only a trusted, separately approved source of verified statement
-- lines may populate this table. No staff reconciliation request can create a
-- line, supply the amount, or turn an elapsed lease into billing evidence.
-- No historical holds are backfilled. The digest identifies the verified
-- statement *line*, not the whole invoice, a prompt, or a worker log.
CREATE TABLE ai_reservation_billing_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL UNIQUE REFERENCES ai_budget_reservations(id),
  instance_id uuid NOT NULL REFERENCES ai_provider_instances(id),
  recovery_audit_id bigint NOT NULL REFERENCES audit_events(id),
  provider_invoice_ref text NOT NULL CHECK (provider_invoice_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider_line_ref text NOT NULL CHECK (provider_line_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  line_sha256 text NOT NULL UNIQUE CHECK (line_sha256 ~ '^[0-9a-f]{64}$'),
  billing_period text NOT NULL CHECK (billing_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  outcome text NOT NULL CHECK (outcome IN ('charged','confirmed_no_charge')),
  billed_cents int NOT NULL,
  verified_at timestamptz NOT NULL,
  CHECK ((outcome='charged' AND billed_cents>0) OR (outcome='confirmed_no_charge' AND billed_cents=0)),
  UNIQUE (id, reservation_id, instance_id)
);
CREATE UNIQUE INDEX ai_billing_evidence_line_idx
  ON ai_reservation_billing_evidence(instance_id, lower(provider_invoice_ref), lower(provider_line_ref));
CREATE TRIGGER immutable_ai_reservation_billing_evidence
  BEFORE UPDATE OR DELETE ON ai_reservation_billing_evidence
  FOR EACH ROW EXECUTE FUNCTION reject_history_write();

ALTER TABLE ai_cost_reconciliation_adjustments
  ADD COLUMN reservation_id uuid,
  ADD COLUMN evidence_id uuid,
  ADD CONSTRAINT ai_cost_proven_hold_fk FOREIGN KEY (evidence_id, reservation_id, instance_id)
    REFERENCES ai_reservation_billing_evidence(id, reservation_id, instance_id),
  ADD CONSTRAINT ai_cost_proven_hold_check CHECK (
    (reservation_id IS NULL AND evidence_id IS NULL) OR
    (reservation_id IS NOT NULL AND evidence_id IS NOT NULL AND invocation_id IS NULL
      AND provider_invoice_ref IS NOT NULL AND currency='USD' AND fx_rate_to_usd IS NOT DISTINCT FROM 1
      AND notes IS NULL)
  );
CREATE UNIQUE INDEX ai_cost_proven_hold_once_idx
  ON ai_cost_reconciliation_adjustments(reservation_id) WHERE reservation_id IS NOT NULL;
CREATE TRIGGER immutable_ai_proven_hold_adjustment
  BEFORE UPDATE OR DELETE ON ai_cost_reconciliation_adjustments
  FOR EACH ROW WHEN (OLD.evidence_id IS NOT NULL) EXECUTE FUNCTION reject_history_write();

CREATE INDEX ai_invocations_reservation_idx ON ai_invocations(reservation_id) WHERE reservation_id IS NOT NULL;
CREATE INDEX ai_cost_recovery_audit_idx ON audit_events(entity_id)
  WHERE action='category_translation_outcome_unknown' AND entity_type='ai_translation_jobs';
