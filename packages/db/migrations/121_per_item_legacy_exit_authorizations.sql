-- Legacy dispatch batches may combine independent orders and uncommissioned
-- units. A reviewed *single unit* can follow its original disposition across
-- rebatching. Each destination change consumes a distinct customer request.
ALTER TABLE pre_report_exit_requests
  DROP CONSTRAINT pre_report_exit_requests_exit_action_check,
  ADD CONSTRAINT pre_report_exit_requests_exit_action_check CHECK
    (exit_action IN ('return_to_seller','forward_domestic','to_forwarder','hold_uncommissioned')),
  ADD COLUMN seller_identity jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(seller_identity)='object');

CREATE TABLE pre_report_exit_legacy_dispositions (
  request_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  item_id uuid NOT NULL,
  disposition_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  bound_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(request_id,org_id) REFERENCES pre_report_exit_scopes(request_id,org_id),
  FOREIGN KEY(disposition_id,item_id,org_id) REFERENCES disposition_requests(id,item_id,org_id),
  UNIQUE(disposition_id,revision)
);

-- Serialize both consumers on one authorization, including competing paths
-- outside the normal application organization lock.
CREATE FUNCTION lock_pre_report_exit_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM pre_report_exit_requests r
    WHERE r.id=NEW.request_id AND r.org_id=NEW.org_id AND r.status='approved_for_exit'
      AND r.reviewed_by IS NOT NULL AND r.created_by<>r.reviewed_by FOR UPDATE;
  IF NOT FOUND
    OR EXISTS(SELECT FROM pre_report_exit_withdrawals WHERE request_id=NEW.request_id)
    OR EXISTS(SELECT FROM pre_report_exit_dispatches WHERE request_id=NEW.request_id)
    OR EXISTS(SELECT FROM pre_report_exit_legacy_dispositions WHERE request_id=NEW.request_id)
    THEN RAISE EXCEPTION 'Exit authority unavailable' USING ERRCODE='55000'; END IF;
  IF TG_TABLE_NAME='pre_report_exit_legacy_dispositions' THEN
    IF NOT EXISTS (
      SELECT FROM pre_report_exit_requests r JOIN pre_report_exit_scopes s ON s.request_id=r.id
      JOIN disposition_requests d ON d.id=NEW.disposition_id AND d.org_id=r.org_id AND d.created_by=r.created_by
        AND d.item_id=NEW.item_id AND d.state='requested' AND d.destination=r.destination_snapshot
      WHERE r.id=NEW.request_id AND r.reason='cancelled_before_inspection' AND s.item_ids=ARRAY[d.item_id]
        AND d.action=CASE WHEN r.exit_action='forward_domestic' THEN 'to_domestic_address' ELSE r.exit_action END
    ) THEN RAISE EXCEPTION 'Exit disposition mismatch' USING ERRCODE='55000'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER bind_checked_legacy_exit BEFORE INSERT ON pre_report_exit_legacy_dispositions
  FOR EACH ROW EXECUTE FUNCTION lock_pre_report_exit_authorization();
CREATE TRIGGER bind_checked_exit BEFORE INSERT ON pre_report_exit_dispatches
  FOR EACH ROW EXECUTE FUNCTION lock_pre_report_exit_authorization();
CREATE TRIGGER immutable_legacy_exit BEFORE UPDATE OR DELETE ON pre_report_exit_legacy_dispositions
  FOR EACH ROW EXECUTE FUNCTION protect_pre_report_exit();

-- Preserve 120's decision protection and full-job proof. Alternatively a
-- single-unit legacy authorization ends on its own verified shipment, even
-- when other independent orders in that batch still await handover.
CREATE OR REPLACE FUNCTION protect_pre_report_exit() RETURNS trigger LANGUAGE plpgsql AS $$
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
      AND (EXISTS (
        SELECT FROM pre_report_exit_dispatches d JOIN dispatch_batches b ON b.id=d.batch_id
        JOIN pre_report_exit_scopes s ON s.request_id=d.request_id
        WHERE d.request_id=OLD.id AND b.state='completed' AND b.org_id=OLD.org_id
          AND NOT EXISTS (SELECT FROM pre_report_exit_dispatches n WHERE n.batch_id=d.batch_id AND n.revision>d.revision)
          AND s.item_ids=ARRAY(SELECT i.item_id FROM dispatch_batch_items i JOIN disposition_requests r ON r.id=i.disposition_id
            WHERE i.batch_id=b.id AND i.released_at IS NOT NULL AND r.state='completed' ORDER BY i.item_id)
      ) OR EXISTS (
        SELECT FROM pre_report_exit_legacy_dispositions x
        JOIN pre_report_exit_scopes s ON s.request_id=x.request_id AND s.item_ids=ARRAY[x.item_id]
        JOIN disposition_requests d ON d.id=x.disposition_id AND d.state='completed' AND d.destination=OLD.destination_snapshot
        JOIN dispatch_batch_items bi ON bi.disposition_id=d.id AND bi.item_id=x.item_id AND bi.released_at IS NOT NULL
        JOIN shipment_items si ON si.batch_id=bi.batch_id AND si.item_id=x.item_id
        JOIN shipments sh ON sh.id=si.shipment_id AND sh.state='shipped' AND sh.shipped_at IS NOT NULL
        WHERE x.request_id=OLD.id AND x.org_id=OLD.org_id AND NOT EXISTS (
          SELECT FROM pre_report_exit_legacy_dispositions n WHERE n.disposition_id=d.id AND n.revision>x.revision)
      )) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Immutable pre-report exit scope or decision' USING ERRCODE='55000';
END;
$$;
