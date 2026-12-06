-- PKG-9 Wave 66 (TASK-225 · E563–E568 · SHP-02..04 / UX-W10 / Z21)
-- Manual CaiNiao External Dispatch, Per-Carton Barcode + Waybill Scan Handover,
-- Independent Outbound & Return Tracking Records, Carrier Cost Linkage & Returns Re-Intake.
-- Strictly additive migration; historical 001–070 remain untouched.

CREATE TABLE outbound_carton_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs(id),
  batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  carton_id uuid NOT NULL UNIQUE REFERENCES outbound_pick_pack_cartons(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  dispatch_state text NOT NULL DEFAULT 'ready_to_book' CHECK (
    dispatch_state IN (
      'ready_to_book',
      'externally_booked',
      'waybill_registered',
      'awaiting_handover',
      'handed_over',
      'return_received',
      'booking_cancelled'
    )
  ),
  external_channel text NOT NULL DEFAULT 'cainiao_merchant' CHECK (
    external_channel IN ('cainiao_merchant', 'external_other', 'seller_prepaid_label', 'authorized_pickup')
  ),
  external_order_ref text CHECK (external_order_ref IS NULL OR char_length(external_order_ref) <= 128),
  carrier_code text REFERENCES carriers(code),
  tracking_norm text CHECK (tracking_norm IS NULL OR tracking_norm ~ '^[A-Z0-9-]{5,64}$'),
  external_label_media_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  handover_evidence_media_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  actual_shipping_cost_cny_cents integer CHECK (
    actual_shipping_cost_cny_cents IS NULL OR actual_shipping_cost_cny_cents >= 0
  ),
  cost_ledger_entry_id uuid REFERENCES finance_cost_ledger_entries(id),
  cost_voucher_media_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  shipment_id uuid REFERENCES shipments(id),
  outbound_tracker_id uuid REFERENCES tracking_records(id),
  booked_at timestamptz,
  booked_by uuid REFERENCES users(id),
  waybill_registered_at timestamptz,
  waybill_registered_by uuid REFERENCES users(id),
  handed_over_at timestamptz,
  handed_over_by uuid REFERENCES users(id),
  external_cancel_notice text CHECK (external_cancel_notice IS NULL OR char_length(external_cancel_notice) <= 600),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (dispatch_state IN ('handed_over', 'return_received')) =
    (shipment_id IS NOT NULL AND handed_over_at IS NOT NULL AND handed_over_by IS NOT NULL)
  ),
  CHECK (
    dispatch_state NOT IN ('waybill_registered', 'awaiting_handover', 'handed_over', 'return_received')
    OR (carrier_code IS NOT NULL AND tracking_norm IS NOT NULL)
  )
);

CREATE UNIQUE INDEX uq_outbound_carton_dispatches_active_waybill
  ON outbound_carton_dispatches (carrier_code, tracking_norm)
  WHERE tracking_norm IS NOT NULL AND dispatch_state <> 'booking_cancelled';

CREATE INDEX idx_outbound_carton_dispatches_job
  ON outbound_carton_dispatches (job_id, dispatch_state);

CREATE INDEX idx_outbound_carton_dispatches_shipment
  ON outbound_carton_dispatches (shipment_id)
  WHERE shipment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_outbound_carton_dispatches()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'outbound_carton_dispatches rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.job_id IS DISTINCT FROM OLD.job_id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.carton_id IS DISTINCT FROM OLD.carton_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'outbound_carton_dispatches immutable identity fields cannot change'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.dispatch_state IN ('handed_over', 'return_received') THEN
    IF NEW.dispatch_state NOT IN ('handed_over', 'return_received') THEN
      RAISE EXCEPTION 'handed-over carton dispatch cannot roll back to pre-handover state (% -> %)', OLD.dispatch_state, NEW.dispatch_state
        USING ERRCODE = '55000';
    END IF;
    IF OLD.dispatch_state = 'return_received' AND NEW.dispatch_state <> 'return_received' THEN
      RAISE EXCEPTION 'return_received carton dispatch cannot revert to %', NEW.dispatch_state
        USING ERRCODE = '55000';
    END IF;
    IF NEW.shipment_id IS DISTINCT FROM OLD.shipment_id
      OR NEW.handed_over_at IS DISTINCT FROM OLD.handed_over_at
      OR NEW.handed_over_by IS DISTINCT FROM OLD.handed_over_by
      OR NEW.handover_evidence_media_ids IS DISTINCT FROM OLD.handover_evidence_media_ids
    THEN
      RAISE EXCEPTION 'handed-over carton handover evidence, actor, timestamp, and shipment link are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_outbound_carton_dispatches_guard
  BEFORE UPDATE OR DELETE ON outbound_carton_dispatches
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_carton_dispatches();


CREATE TABLE outbound_handover_scan_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs(id),
  batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  carton_id uuid REFERENCES outbound_pick_pack_cartons(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  event_type text NOT NULL CHECK (
    event_type IN (
      'handover_scan_ok',
      'handover_rejected_unpaid',
      'handover_rejected_carton_mismatch',
      'handover_rejected_waybill_mismatch',
      'handover_rejected_duplicate_waybill',
      'handover_rejected_already_handed',
      'handover_rejected_item_blocked',
      'handover_rejected_pickup_disabled',
      'waybill_registered',
      'waybill_corrected',
      'external_booking_cancelled',
      'return_received'
    )
  ),
  scanned_carton_code text,
  scanned_waybill text,
  result_code text NOT NULL CHECK (char_length(result_code) >= 2 AND char_length(result_code) <= 80),
  note text CHECK (note IS NULL OR char_length(note) <= 600),
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbound_handover_scan_logs_job
  ON outbound_handover_scan_logs (job_id, created_at ASC);

CREATE OR REPLACE FUNCTION guard_outbound_handover_scan_logs_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'outbound_handover_scan_logs is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_outbound_handover_scan_logs_append_only
  BEFORE UPDATE OR DELETE ON outbound_handover_scan_logs
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_handover_scan_logs_append_only();


CREATE TABLE outbound_shipment_return_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES shipments(id),
  carton_id uuid REFERENCES outbound_pick_pack_cartons(id),
  job_id uuid REFERENCES outbound_pick_pack_jobs(id),
  batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  return_carrier_code text REFERENCES carriers(code),
  return_tracking_norm text CHECK (return_tracking_norm IS NULL OR return_tracking_norm ~ '^[A-Z0-9-]{5,64}$'),
  return_tracker_id uuid REFERENCES tracking_records(id),
  returned_item_ids uuid[] NOT NULL CHECK (cardinality(returned_item_ids) >= 1),
  location_id uuid NOT NULL REFERENCES storage_locations(id),
  evidence_media_ids uuid[] NOT NULL CHECK (cardinality(evidence_media_ids) >= 1),
  responsibility text NOT NULL CHECK (
    responsibility IN ('customer', 'carrier', 'platform', 'seller', 'pending_review')
  ),
  return_reason text NOT NULL CHECK (char_length(return_reason) >= 2 AND char_length(return_reason) <= 600),
  reintake_clock_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  received_at timestamptz NOT NULL,
  received_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbound_shipment_return_receipts_shipment
  ON outbound_shipment_return_receipts (shipment_id, created_at DESC);

CREATE INDEX idx_outbound_shipment_return_receipts_org
  ON outbound_shipment_return_receipts (org_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_outbound_shipment_return_receipts_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'outbound_shipment_return_receipts is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_outbound_shipment_return_receipts_append_only
  BEFORE UPDATE OR DELETE ON outbound_shipment_return_receipts
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_shipment_return_receipts_append_only();
