-- SHP-04. No default changes and no inferred authorization for legacy jobs.
-- A booking is an explicit customer instruction, not evidence of collection.
CREATE TABLE outbound_pickup_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs,
  org_id uuid NOT NULL REFERENCES organizations,
  warehouse_id uuid NOT NULL REFERENCES warehouses,
  batch_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  channel text NOT NULL CHECK(channel IN ('customer_courier_pickup','forwarder_pickup','customer_self_pickup')),
  customer_id uuid NOT NULL REFERENCES users,
  item_ids uuid[] NOT NULL CHECK(cardinality(item_ids) BETWEEN 1 AND 100 AND array_position(item_ids,NULL) IS NULL),
  contact_ciphertext bytea NOT NULL CHECK(octet_length(contact_ciphertext)>28),
  carrier_code text REFERENCES carriers(code),
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  policy_updated_at timestamptz NOT NULL,
  UNIQUE(job_id,revision),
  UNIQUE(id,job_id),
  FOREIGN KEY(batch_id,org_id) REFERENCES dispatch_batches(id,org_id),
  CHECK(isfinite(starts_at) AND isfinite(expires_at) AND starts_at < expires_at AND accepted_at < expires_at),
  CHECK((channel='customer_courier_pickup')=(carrier_code IS NOT NULL))
);

-- Issue, rotation and revocation each add a new row. No bearer credential,
-- ID photograph or government identifier is stored in the receipt or audit.
CREATE TABLE outbound_pickup_passes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL,
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs,
  carton_id uuid NOT NULL REFERENCES outbound_pick_pack_cartons,
  quote_id uuid NOT NULL REFERENCES dispatch_quote_versions,
  customer_id uuid NOT NULL REFERENCES users,
  item_ids uuid[] NOT NULL CHECK(cardinality(item_ids) BETWEEN 1 AND 100),
  revision integer NOT NULL CHECK(revision>0),
  action text NOT NULL CHECK(action IN ('issue','revoke')),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(appointment_id,job_id) REFERENCES outbound_pickup_appointments(id,job_id),
  UNIQUE(carton_id,revision),
  UNIQUE(id,carton_id)
);

CREATE TABLE outbound_pickup_handoffs (
  pass_id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL UNIQUE REFERENCES shipments,
  carton_id uuid NOT NULL UNIQUE REFERENCES outbound_pick_pack_cartons,
  handed_by uuid NOT NULL REFERENCES users,
  handed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  counted_items integer NOT NULL CHECK(counted_items>0),
  identity_checked boolean NOT NULL CHECK(identity_checked),
  signature_confirmed boolean NOT NULL CHECK(signature_confirmed),
  evidence_ids uuid[] NOT NULL CHECK(cardinality(evidence_ids)>0 AND array_position(evidence_ids,NULL) IS NULL),
  FOREIGN KEY(pass_id,carton_id) REFERENCES outbound_pickup_passes(id,carton_id),
  UNIQUE(pass_id,shipment_id),
  UNIQUE(pass_id,carton_id,shipment_id)
);

CREATE FUNCTION protect_pickup_records() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Pickup authorization and evidence are append-only' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER pickup_appointment_history BEFORE UPDATE OR DELETE ON outbound_pickup_appointments
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_records();
CREATE TRIGGER pickup_pass_history BEFORE UPDATE OR DELETE ON outbound_pickup_passes
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_records();
CREATE TRIGGER pickup_receipt_history BEFORE UPDATE OR DELETE ON outbound_pickup_handoffs
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_records();

-- Preserve the historic waybill checks verbatim. The sole alternative is a
-- terminal shipment linked to a specific signed pickup in this transaction.
ALTER TABLE shipments ADD COLUMN pickup_pass_id uuid UNIQUE,
  ADD FOREIGN KEY(pickup_pass_id,id) REFERENCES outbound_pickup_handoffs(pass_id,shipment_id)
    DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE outbound_carton_dispatches ADD COLUMN pickup_pass_id uuid UNIQUE,
  ADD FOREIGN KEY(pickup_pass_id,carton_id,shipment_id) REFERENCES outbound_pickup_handoffs(pass_id,carton_id,shipment_id)
    DEFERRABLE INITIALLY DEFERRED;
DO $$
DECLARE old_name text; old_expression text;
BEGIN
  SELECT conname,pg_get_expr(conbin,conrelid) INTO STRICT old_name,old_expression FROM pg_constraint
    WHERE conrelid='shipments'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%tracking_norm%'
      AND pg_get_constraintdef(oid) LIKE '%handed_by%';
  EXECUTE format('ALTER TABLE shipments DROP CONSTRAINT %I, ADD CONSTRAINT shipment_requires_waybill_or_collection
    CHECK ((%s) OR (pickup_pass_id IS NOT NULL AND shipped_at IS NOT NULL AND handed_by IS NOT NULL
      AND carrier_code IS NULL AND tracking_norm IS NULL))',old_name,old_expression);
  SELECT conname,pg_get_expr(conbin,conrelid) INTO STRICT old_name,old_expression FROM pg_constraint
    WHERE conrelid='outbound_carton_dispatches'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%dispatch_state%' AND pg_get_constraintdef(oid) LIKE '%tracking_norm%';
  EXECUTE format('ALTER TABLE outbound_carton_dispatches DROP CONSTRAINT %I, ADD CONSTRAINT carton_requires_waybill_or_collection
    CHECK ((%s) OR (pickup_pass_id IS NOT NULL AND external_channel=''authorized_pickup''
      AND dispatch_state IN (''handed_over'',''return_received'') AND shipment_id IS NOT NULL
      AND carrier_code IS NULL AND tracking_norm IS NULL AND outbound_tracker_id IS NULL))',old_name,old_expression);
END;
$$;
CREATE FUNCTION keep_pickup_handover_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.pickup_pass_id IS NOT NULL AND (NEW.pickup_pass_id IS DISTINCT FROM OLD.pickup_pass_id OR
     (OLD.tracking_norm IS NULL AND (NEW.tracking_norm IS NOT NULL OR NEW.carrier_code IS NOT NULL))) THEN
    RAISE EXCEPTION 'Cannot replace pickup receipt or invent a carrier' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_pickup_shipment BEFORE UPDATE ON shipments
  FOR EACH ROW EXECUTE FUNCTION keep_pickup_handover_link();
CREATE TRIGGER preserve_pickup_dispatch BEFORE UPDATE ON outbound_carton_dispatches
  FOR EACH ROW EXECUTE FUNCTION keep_pickup_handover_link();

CREATE FUNCTION check_signed_pickup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM outbound_pickup_passes t JOIN outbound_pickup_appointments a ON a.id=t.appointment_id
    JOIN outbound_pick_pack_jobs j ON j.id=t.job_id AND j.org_id=a.org_id AND j.warehouse_id=a.warehouse_id
      AND j.dispatch_batch_id=a.batch_id AND j.exit_channel=a.channel AND j.created_by=a.customer_id
      AND j.active_quote_version_id=t.quote_id
    JOIN outbound_pick_pack_cartons c ON c.id=t.carton_id AND c.job_id=j.id AND c.status='sealed'
    JOIN outbound_carton_dispatches d ON d.carton_id=c.id AND d.job_id=j.id AND d.batch_id=a.batch_id
      AND d.pickup_pass_id=t.id AND d.external_channel='authorized_pickup' AND d.dispatch_state='handed_over'
      AND d.warehouse_id=a.warehouse_id AND d.org_id=a.org_id AND d.handed_over_at=NEW.handed_at
      AND d.handed_over_by=NEW.handed_by AND d.handover_evidence_media_ids=NEW.evidence_ids
      AND d.cost_ledger_entry_id IS NULL AND d.actual_shipping_cost_cny_cents IS NULL
      AND d.external_order_ref IS NULL AND d.booked_at IS NULL
    JOIN shipments s ON s.id=d.shipment_id AND s.pickup_pass_id=t.id AND s.batch_id=a.batch_id AND s.state='shipped'
      AND s.shipped_at=NEW.handed_at AND s.handed_by=NEW.handed_by
    WHERE t.id=NEW.pass_id AND t.action='issue' AND t.customer_id=a.customer_id
      AND s.id=NEW.shipment_id AND c.id=NEW.carton_id AND NEW.handed_by<>a.customer_id
      AND NEW.handed_at>=GREATEST(a.starts_at,t.issued_at) AND NEW.handed_at<a.expires_at
      AND NEW.verified_at>=a.starts_at AND NEW.verified_at<a.expires_at
      AND NEW.counted_items=cardinality(c.item_ids) AND a.item_ids@>c.item_ids
      AND t.item_ids=ARRAY(SELECT unnest(c.item_ids) ORDER BY 1)
      AND EXISTS (SELECT FROM dispatch_quote_versions q WHERE q.id=t.quote_id AND q.batch_id=a.batch_id
        AND q.snapshot->>'billing_mode'='authorized_pickup' AND q.snapshot->>'pickup_job_id'=j.id::text)
      AND a.item_ids=ARRAY(SELECT item_id FROM dispatch_batch_items WHERE batch_id=a.batch_id ORDER BY item_id)
      AND EXISTS (SELECT FROM users u JOIN customer_receiving_profiles p ON p.user_id=u.id
        WHERE u.id=a.customer_id AND p.org_id=a.org_id AND u.status='active')
      AND t.item_ids=ARRAY(SELECT item_id FROM shipment_items WHERE shipment_id=s.id ORDER BY item_id)
      AND NOT EXISTS (SELECT FROM outbound_pickup_appointments x WHERE x.job_id=j.id AND x.revision>a.revision)
      AND NOT EXISTS (SELECT FROM outbound_pickup_passes x WHERE x.carton_id=c.id AND x.revision>t.revision)
      AND NOT EXISTS (SELECT FROM unnest(NEW.evidence_ids) AS e(id) WHERE NOT EXISTS (
        SELECT FROM media_assets m WHERE m.id=e.id AND m.shipment_id=s.id AND m.org_id=a.org_id AND m.status='ready'
          AND m.kind='dispatch' AND m.uploaded_by=NEW.handed_by))
      AND ((a.channel='customer_courier_pickup' AND a.carrier_code=s.carrier_code AND d.carrier_code=s.carrier_code
          AND d.tracking_norm=s.tracking_norm AND d.outbound_tracker_id IS NOT NULL)
        OR (a.channel IN ('customer_self_pickup','forwarder_pickup') AND s.carrier_code IS NULL
          AND s.tracking_norm IS NULL AND d.carrier_code IS NULL AND d.tracking_norm IS NULL AND d.outbound_tracker_id IS NULL))
  ) THEN RAISE EXCEPTION 'Signed pickup evidence does not match the accepted appointment' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER verify_signed_pickup BEFORE INSERT ON outbound_pickup_handoffs
  FOR EACH ROW EXECUTE FUNCTION check_signed_pickup();
