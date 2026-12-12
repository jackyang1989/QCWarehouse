-- TASK-225 / T73. Do not backfill decisions on legacy waybills.
-- A pending correction is not a tracking_record; workers, customers and carrier
-- callbacks continue to see exactly the original transport until publication.
CREATE TABLE waybill_correction_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tracker_id uuid NOT NULL REFERENCES tracking_records,
  source_revision integer NOT NULL CHECK (source_revision > 0),
  shipment_id uuid NOT NULL REFERENCES shipments,
  shipment_revision integer NOT NULL CHECK (shipment_revision > 0),
  org_id uuid NOT NULL REFERENCES organizations,
  dispatch_id uuid REFERENCES outbound_carton_dispatches,
  dispatch_revision integer CHECK (dispatch_revision > 0),
  carrier_code text NOT NULL REFERENCES carriers(code),
  tracking_norm text NOT NULL,
  source_phone_ciphertext bytea,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 4 AND 1000),
  evidence_ids uuid[] NOT NULL CHECK (cardinality(evidence_ids) BETWEEN 1 AND 20),
  evidence_sha256 text[] NOT NULL CHECK (cardinality(evidence_sha256)=cardinality(evidence_ids)),
  submitted_by uuid NOT NULL REFERENCES users,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  review_state text NOT NULL DEFAULT 'pending' CHECK (review_state IN ('pending','approved','rejected')),
  revision integer NOT NULL DEFAULT 1,
  reviewed_by uuid REFERENCES users,
  reviewed_at timestamptz,
  review_note text CHECK (length(btrim(review_note)) BETWEEN 4 AND 1000),
  successor_id uuid UNIQUE REFERENCES tracking_records DEFERRABLE INITIALLY DEFERRED,
  CHECK ((dispatch_id IS NULL) = (dispatch_revision IS NULL)),
  CHECK (submitted_by IS DISTINCT FROM reviewed_by),
  CHECK ((review_state='approved')=(successor_id IS NOT NULL)),
  CHECK ((review_state='pending' AND revision=1 AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL)
    OR (review_state<>'pending' AND revision=2 AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL))
);
CREATE UNIQUE INDEX waybill_correction_pending ON waybill_correction_requests(tracker_id) WHERE review_state='pending';
CREATE INDEX waybill_correction_history ON waybill_correction_requests(tracker_id,submitted_at DESC);

CREATE FUNCTION guard_waybill_correction_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.review_state<>'pending' OR NEW.review_state='pending'
     OR (to_jsonb(NEW) - ARRAY['review_state','revision','reviewed_by','reviewed_at','review_note','successor_id'])
        IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['review_state','revision','reviewed_by','reviewed_at','review_note','successor_id']) THEN
    RAISE EXCEPTION 'Waybill proposals are immutable and can only be decided once.' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER immutable_waybill_correction BEFORE UPDATE OR DELETE ON waybill_correction_requests
  FOR EACH ROW EXECUTE FUNCTION guard_waybill_correction_request();

-- A rolled-back or concurrent older application must not publish a one-person
-- outbound correction. The new application records both actors in the same tx.
CREATE FUNCTION require_outbound_waybill_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.shipment_id IS NOT NULL AND OLD.direction<>'carrier_return' AND OLD.closed_at IS NULL
     AND NEW.closed_at IS NOT NULL AND NEW.sync_state='superseded' AND NOT EXISTS (
       SELECT 1 FROM waybill_correction_requests r WHERE r.tracker_id=OLD.id AND r.shipment_id=OLD.shipment_id
         AND r.org_id=OLD.org_id AND r.source_revision=OLD.revision AND r.review_state='approved'
     ) THEN
    RAISE EXCEPTION 'Independent waybill review is required before superseding a handed-over tracker.' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER protect_outbound_correction BEFORE UPDATE OF closed_at ON tracking_records
  FOR EACH ROW EXECUTE FUNCTION require_outbound_waybill_review();
