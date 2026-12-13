-- R07 / RUX07. A pre-existing request without physical scope remains a
-- support record. Do not infer or backfill permission from text or status.
ALTER TABLE pre_report_exit_requests
  DROP CONSTRAINT pre_report_exit_requests_reason_check,
  ADD CONSTRAINT pre_report_exit_requests_reason_check CHECK (reason IN (
    'wrong_item','cancelled_before_inspection','uncommissioned_extra',
    'seller_return_deadline','cannot_inspect','scope_change_declined'
  )),
  ADD CONSTRAINT pre_report_exit_request_org UNIQUE (id,org_id);

CREATE TABLE pre_report_exit_scopes (
  request_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  item_ids uuid[] NOT NULL CHECK (cardinality(item_ids) BETWEEN 1 AND 100 AND array_position(item_ids,NULL) IS NULL),
  unit_evidence jsonb NOT NULL CHECK (jsonb_typeof(unit_evidence)='array' AND jsonb_array_length(unit_evidence)=cardinality(item_ids)),
  fee_obligations jsonb NOT NULL CHECK (jsonb_typeof(fee_obligations)='array'),
  return_deadline_at timestamptz CHECK (isfinite(return_deadline_at)),
  FOREIGN KEY(request_id,org_id) REFERENCES pre_report_exit_requests(id,org_id),
  UNIQUE (request_id,org_id)
);
CREATE INDEX pre_report_exit_wh ON pre_report_exit_scopes(warehouse_id,request_id);
CREATE INDEX pre_report_exit_units ON pre_report_exit_scopes USING gin(item_ids);

-- An address change needs a *new* reviewed customer request. Keep every
-- consumed authorization; never repoint an approval or a previous shipment.
CREATE TABLE pre_report_exit_dispatches (
  request_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  authorized_by uuid NOT NULL REFERENCES users(id),
  bound_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(request_id,org_id) REFERENCES pre_report_exit_scopes(request_id,org_id),
  FOREIGN KEY(batch_id,org_id) REFERENCES dispatch_batches(id,org_id),
  UNIQUE(batch_id,revision)
);
CREATE TABLE pre_report_exit_withdrawals (
  request_id uuid PRIMARY KEY REFERENCES pre_report_exit_requests(id),
  withdrawn_by uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 2 AND 500),
  withdrawn_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION protect_pre_report_exit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='pre_report_exit_requests' THEN
    IF OLD.status='pending_warehouse_review' AND NEW.status IN ('rejected','approved_for_exit')
      AND NEW.reviewed_by IS NOT NULL AND NEW.reviewed_by<>OLD.created_by
      AND NEW.reviewed_at IS NOT NULL AND length(trim(NEW.review_note))>=2
      AND (to_jsonb(NEW)-ARRAY['status','reviewed_by','reviewed_at','review_note','updated_at'])
        = (to_jsonb(OLD)-ARRAY['status','reviewed_by','reviewed_at','review_note','updated_at'])
      AND NOT EXISTS (SELECT FROM pre_report_exit_withdrawals WHERE request_id=OLD.id)
      AND (NEW.status='rejected' OR OLD.exit_action='hold_uncommissioned'
        OR EXISTS(SELECT FROM pre_report_exit_scopes WHERE request_id=OLD.id)) THEN
      RETURN NEW;
    END IF;
    IF OLD.status='approved_for_exit' AND NEW.status='completed'
      AND (to_jsonb(NEW)-ARRAY['status','updated_at'])=(to_jsonb(OLD)-ARRAY['status','updated_at'])
      AND EXISTS (
        SELECT FROM pre_report_exit_dispatches d JOIN dispatch_batches b ON b.id=d.batch_id
        JOIN pre_report_exit_scopes s ON s.request_id=d.request_id
        WHERE d.request_id=OLD.id AND b.state='completed' AND b.org_id=OLD.org_id
          AND NOT EXISTS (SELECT FROM pre_report_exit_dispatches n WHERE n.batch_id=d.batch_id AND n.revision>d.revision)
          AND s.item_ids=ARRAY(SELECT i.item_id FROM dispatch_batch_items i JOIN disposition_requests r ON r.id=i.disposition_id
            WHERE i.batch_id=b.id AND i.released_at IS NOT NULL AND r.state='completed' ORDER BY i.item_id)
      ) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Immutable pre-report exit scope or decision' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER protect_pre_report_exit_scope BEFORE UPDATE OR DELETE ON pre_report_exit_scopes
  FOR EACH ROW EXECUTE FUNCTION protect_pre_report_exit();
CREATE TRIGGER protect_pre_report_exit_decision BEFORE UPDATE OR DELETE ON pre_report_exit_requests
  FOR EACH ROW EXECUTE FUNCTION protect_pre_report_exit();
CREATE TRIGGER protect_pre_report_exit_dispatch BEFORE UPDATE OR DELETE ON pre_report_exit_dispatches
  FOR EACH ROW EXECUTE FUNCTION protect_pre_report_exit();
CREATE TRIGGER protect_pre_report_exit_withdrawal BEFORE UPDATE OR DELETE ON pre_report_exit_withdrawals
  FOR EACH ROW EXECUTE FUNCTION protect_pre_report_exit();
