-- PKG-9 Wave 61 (TASK-224 · E539–E543 · SHP-01 / FRT / UX-W09 / R07)
-- Actual Picking, Cross-Order Consolidation, Double-Lock / Freeze Protection,
-- Per-Warehouse Dispatch Channel Policies, Actual Cartonization / Weighing,
-- Formal Freight Quote Snapshot & Recomputable Receivables.
-- Strictly additive migration; historical 001–068 remain untouched.

CREATE TABLE warehouse_dispatch_channel_policies (
  warehouse_id uuid PRIMARY KEY REFERENCES warehouses(id),
  to_forwarder boolean NOT NULL DEFAULT true,
  return_to_seller boolean NOT NULL DEFAULT true,
  to_domestic_address boolean NOT NULL DEFAULT true,
  customer_courier_pickup boolean NOT NULL DEFAULT false,
  forwarder_pickup boolean NOT NULL DEFAULT false,
  customer_self_pickup boolean NOT NULL DEFAULT false,
  international_direct boolean NOT NULL DEFAULT false CHECK (international_direct = false),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE warehouse_dispatch_channel_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  previous_policy jsonb NOT NULL,
  new_policy jsonb NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) >= 2 AND char_length(reason) <= 600),
  changed_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_wh_dispatch_channel_audits_wh
  ON warehouse_dispatch_channel_audits (warehouse_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_warehouse_dispatch_channel_audits_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'warehouse_dispatch_channel_audits is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_warehouse_dispatch_channel_audits_append_only
  BEFORE UPDATE OR DELETE ON warehouse_dispatch_channel_audits
  FOR EACH ROW
  EXECUTE FUNCTION guard_warehouse_dispatch_channel_audits_append_only();


CREATE TABLE packing_carton_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid REFERENCES warehouses(id),
  code text NOT NULL UNIQUE CHECK (char_length(code) >= 2 AND char_length(code) <= 48),
  name_zh text NOT NULL CHECK (char_length(name_zh) >= 2 AND char_length(name_zh) <= 120),
  name_en text NOT NULL CHECK (char_length(name_en) >= 2 AND char_length(name_en) <= 120),
  length_cm numeric(8,2) NOT NULL CHECK (length_cm > 0),
  width_cm numeric(8,2) NOT NULL CHECK (width_cm > 0),
  height_cm numeric(8,2) NOT NULL CHECK (height_cm > 0),
  tare_weight_g integer NOT NULL CHECK (tare_weight_g >= 0),
  material_cost_cny_cents integer NOT NULL DEFAULT 0 CHECK (material_cost_cny_cents >= 0),
  material_sell_cny_cents integer NOT NULL DEFAULT 0 CHECK (material_sell_cny_cents >= 0),
  handling_sell_cny_cents integer NOT NULL DEFAULT 0 CHECK (handling_sell_cny_cents >= 0),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);


CREATE TABLE outbound_pick_pack_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_code text NOT NULL UNIQUE CHECK (job_code ~ '^PKJ-[A-Z0-9-]{4,48}$'),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  dispatch_batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  exit_channel text NOT NULL CHECK (
    exit_channel IN (
      'to_forwarder',
      'return_to_seller',
      'to_domestic_address',
      'customer_courier_pickup',
      'forwarder_pickup',
      'customer_self_pickup'
    )
  ),
  pre_report_exit_reason text CHECK (
    pre_report_exit_reason IS NULL OR pre_report_exit_reason IN (
      'cancelled_before_inspection',
      'wrong_item_received',
      'over_received_surplus',
      'uncommissioned_item',
      'uninspectable_item',
      'scope_change_declined'
    )
  ),
  prepaid_label_info jsonb,
  address_snapshot_id uuid REFERENCES address_snapshots(id),
  destination_snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pick_queued' CHECK (
    status IN (
      'pick_queued',
      'picking',
      'packing',
      'weighed_ready_for_quote',
      'quoted_pending_payment',
      'repack_required',
      'cancelled',
      'superseded'
    )
  ),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  active_quote_version_id uuid REFERENCES dispatch_quote_versions(id),
  active_receivable_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_outbound_pick_pack_jobs_active_batch
  ON outbound_pick_pack_jobs (dispatch_batch_id)
  WHERE status NOT IN ('cancelled', 'superseded');

CREATE INDEX idx_outbound_pick_pack_jobs_org_status
  ON outbound_pick_pack_jobs (org_id, status, created_at DESC);

CREATE INDEX idx_outbound_pick_pack_jobs_wh_status
  ON outbound_pick_pack_jobs (warehouse_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_outbound_pick_pack_jobs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'outbound_pick_pack_jobs rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.job_code IS DISTINCT FROM OLD.job_code
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
    OR NEW.dispatch_batch_id IS DISTINCT FROM OLD.dispatch_batch_id
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'outbound_pick_pack_jobs immutable identity fields cannot change'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_outbound_pick_pack_jobs_guard
  BEFORE UPDATE OR DELETE ON outbound_pick_pack_jobs
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_pick_pack_jobs();


CREATE TABLE outbound_pick_pack_cartons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs(id),
  batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  carton_no text NOT NULL UNIQUE CHECK (carton_no ~ '^OUT-[A-Z0-9-]{4,48}$'),
  carton_index integer NOT NULL CHECK (carton_index >= 1),
  carton_template_id uuid REFERENCES packing_carton_templates(id),
  item_ids uuid[] NOT NULL CHECK (cardinality(item_ids) >= 1),
  actual_weight_g integer NOT NULL CHECK (actual_weight_g > 0),
  tare_weight_g integer NOT NULL DEFAULT 0 CHECK (tare_weight_g >= 0),
  length_cm numeric(8,2) NOT NULL CHECK (length_cm > 0),
  width_cm numeric(8,2) NOT NULL CHECK (width_cm > 0),
  height_cm numeric(8,2) NOT NULL CHECK (height_cm > 0),
  volume_cbm numeric(10,6) NOT NULL CHECK (volume_cbm > 0),
  weigh_source text NOT NULL DEFAULT 'manual_verified' CHECK (
    weigh_source IN ('electronic_scale', 'manual_verified')
  ),
  weigh_confirmed_at timestamptz,
  weigh_confirmed_by uuid REFERENCES users(id),
  seal_photo_media_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  packing_material_cny_cents integer NOT NULL DEFAULT 0 CHECK (packing_material_cny_cents >= 0),
  packing_material_cost_cny_cents integer NOT NULL DEFAULT 0 CHECK (packing_material_cost_cny_cents >= 0),
  internal_label_code text NOT NULL CHECK (char_length(internal_label_code) >= 4 AND char_length(internal_label_code) <= 64),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sealed', 'voided')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, carton_index)
);

CREATE INDEX idx_outbound_pick_pack_cartons_job
  ON outbound_pick_pack_cartons (job_id, carton_index ASC);

CREATE OR REPLACE FUNCTION guard_outbound_pick_pack_cartons()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'outbound_pick_pack_cartons rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.job_id IS DISTINCT FROM OLD.job_id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.carton_no IS DISTINCT FROM OLD.carton_no
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'outbound_pick_pack_cartons immutable identity fields cannot change'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_outbound_pick_pack_cartons_guard
  BEFORE UPDATE OR DELETE ON outbound_pick_pack_cartons
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_pick_pack_cartons();


CREATE TABLE outbound_pick_scan_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs(id),
  batch_id uuid NOT NULL REFERENCES dispatch_batches(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  item_id uuid,
  carton_id uuid REFERENCES outbound_pick_pack_cartons(id),
  event_type text NOT NULL CHECK (
    event_type IN (
      'pick_scan_ok',
      'mis_pick_rejected',
      'carton_assigned',
      'carton_reassigned',
      'carton_sealed',
      'repack_reset'
    )
  ),
  scanned_code text NOT NULL CHECK (char_length(scanned_code) >= 1 AND char_length(scanned_code) <= 128),
  expected_location_code text,
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbound_pick_scan_events_job
  ON outbound_pick_scan_events (job_id, created_at ASC);

CREATE OR REPLACE FUNCTION guard_outbound_pick_scan_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'outbound_pick_scan_events is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_outbound_pick_scan_events_append_only
  BEFORE UPDATE OR DELETE ON outbound_pick_scan_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_outbound_pick_scan_events_append_only();
