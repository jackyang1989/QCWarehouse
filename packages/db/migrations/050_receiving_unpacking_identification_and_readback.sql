-- 050: Continuous Receiving Sessions, Package Unpacking State, Physical Unit vs Set Component
-- Identification Batches, Label Readback Gates & WH-02 Exception Ledger (PKG-7 Wave 42 / TASK-211 · E454–E459)

BEGIN;

-- 1. Continuous receiving sessions
CREATE TABLE IF NOT EXISTS receiving_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid REFERENCES warehouses(id),
  workstation_id uuid REFERENCES workstations(id),
  operator_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  scanned_count int NOT NULL DEFAULT 0 CHECK (scanned_count >= 0),
  checked_in_count int NOT NULL DEFAULT 0 CHECK (checked_in_count >= 0),
  unmatched_count int NOT NULL DEFAULT 0 CHECK (unmatched_count >= 0),
  duplicate_blocked_count int NOT NULL DEFAULT 0 CHECK (duplicate_blocked_count >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000)
);

CREATE INDEX IF NOT EXISTS idx_receiving_sessions_operator_status
  ON receiving_sessions (operator_id, status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_receiving_sessions_warehouse
  ON receiving_sessions (warehouse_id, started_at DESC);

-- 2. Additive columns on packages
ALTER TABLE packages
  ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id),
  ADD COLUMN IF NOT EXISTS unpack_status text NOT NULL DEFAULT 'pending'
    CHECK (unpack_status IN ('pending', 'in_progress', 'contents_mapped', 'quarantined')),
  ADD COLUMN IF NOT EXISTS outer_condition text NOT NULL DEFAULT 'intact'
    CHECK (outer_condition IN ('intact', 'crushed', 'torn', 'wet')),
  ADD COLUMN IF NOT EXISTS declared_parcel_count int
    CHECK (declared_parcel_count IS NULL OR declared_parcel_count > 0),
  ADD COLUMN IF NOT EXISTS weight_purpose text NOT NULL DEFAULT 'logistics_receiving'
    CHECK (weight_purpose = 'logistics_receiving'),
  ADD COLUMN IF NOT EXISTS receiving_session_id uuid REFERENCES receiving_sessions(id);

UPDATE packages p
SET warehouse_id = sl.warehouse_id
FROM storage_locations sl
WHERE p.location_id = sl.id
  AND p.warehouse_id IS NULL
  AND sl.warehouse_id IS NOT NULL;

UPDATE packages
SET outer_condition = COALESCE(substring(condition_note FROM '^\[outer:(intact|crushed|torn|wet)\]'), 'intact'),
    unpack_status = CASE
      WHEN state = 'quarantined' THEN 'quarantined'
      WHEN COALESCE(received_quantity, 0) > 0 THEN 'in_progress'
      ELSE 'pending'
    END;

-- 3. Identification batches (append-only same-scope batch identification & billing/component ledger)
CREATE TABLE IF NOT EXISTS identification_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  package_id uuid NOT NULL REFERENCES packages(id),
  order_id uuid REFERENCES orders(id),
  order_line_id uuid REFERENCES order_lines(id),
  service_group_id uuid REFERENCES commerce_service_groups(id),
  batch_mode text NOT NULL
    CHECK (batch_mode IN ('same_scope_batch', 'single_item', 'uncommissioned_extra', 'wrong_item_exception')),
  item_ids uuid[] NOT NULL,
  physical_unit_count int NOT NULL CHECK (physical_unit_count >= 0),
  component_count int NOT NULL DEFAULT 0 CHECK (component_count >= 0),
  billing_unit_count int NOT NULL CHECK (billing_unit_count >= 0),
  observed_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  requires_label_readback boolean NOT NULL DEFAULT true,
  operator_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_identification_batches_package
  ON identification_batches (package_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_identification_batches_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'identification_batches is append-only and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_identification_batches_immutable ON identification_batches;
CREATE TRIGGER trg_identification_batches_immutable
  BEFORE UPDATE OR DELETE ON identification_batches
  FOR EACH ROW EXECUTE FUNCTION guard_identification_batches_immutable();

-- 4. Additive columns & guards on warehouse_items
ALTER TABLE warehouse_items
  ADD COLUMN IF NOT EXISTS service_group_id uuid REFERENCES commerce_service_groups(id),
  ADD COLUMN IF NOT EXISTS item_kind text NOT NULL DEFAULT 'physical_unit'
    CHECK (item_kind IN ('physical_unit', 'set_component')),
  ADD COLUMN IF NOT EXISTS component_role text
    CHECK (component_role IS NULL OR component_role IN ('top', 'bottom', 'accessory', 'inner_part')),
  ADD COLUMN IF NOT EXISTS commission_state text NOT NULL DEFAULT 'uncommissioned'
    CHECK (commission_state IN ('uncommissioned', 'assigned_to_order', 'extra_overage', 'wrong_item_hold', 'unmatched_isolated')),
  ADD COLUMN IF NOT EXISTS label_readback_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS label_readback_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS label_readback_verified_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS label_readback_job_id uuid REFERENCES label_print_jobs(id),
  ADD COLUMN IF NOT EXISTS identified_at timestamptz,
  ADD COLUMN IF NOT EXISTS identified_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS identification_batch_id uuid REFERENCES identification_batches(id),
  ADD COLUMN IF NOT EXISTS actual_attributes jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Backfill existing rows cleanly BEFORE enforcing kind/parent constraint
UPDATE warehouse_items
SET item_kind = 'set_component'
WHERE parent_item_id IS NOT NULL;

UPDATE warehouse_items
SET commission_state = 'unmatched_isolated'
WHERE org_id IS NULL;

UPDATE warehouse_items w
SET commission_state = 'assigned_to_order'
WHERE w.org_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM order_line_item_links l
    WHERE l.item_id = w.id AND l.unlinked_at IS NULL
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_warehouse_items_kind_parent'
  ) THEN
    ALTER TABLE warehouse_items
      ADD CONSTRAINT chk_warehouse_items_kind_parent
      CHECK (
        (item_kind = 'physical_unit' AND parent_item_id IS NULL AND component_role IS NULL)
        OR (item_kind = 'set_component' AND parent_item_id IS NOT NULL)
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_warehouse_items_service_group_org()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_group_org_id uuid;
BEGIN
  IF NEW.service_group_id IS NOT NULL THEN
    IF NEW.parent_item_id IS NOT NULL OR NEW.item_kind <> 'physical_unit' THEN
      RAISE EXCEPTION 'Set components cannot be independently commissioned to a service group'
        USING ERRCODE = '55000';
    END IF;
    SELECT org_id INTO v_group_org_id
    FROM commerce_service_groups
    WHERE id = NEW.service_group_id;
    IF NEW.org_id IS NULL OR v_group_org_id IS NULL OR NEW.org_id <> v_group_org_id THEN
      RAISE EXCEPTION 'warehouse_items.org_id must match commerce_service_groups.org_id'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_warehouse_items_service_group_org_guard ON warehouse_items;
CREATE TRIGGER trg_warehouse_items_service_group_org_guard
  BEFORE INSERT OR UPDATE ON warehouse_items
  FOR EACH ROW EXECUTE FUNCTION guard_warehouse_items_service_group_org();

CREATE INDEX IF NOT EXISTS idx_warehouse_items_pkg_kind_commission
  ON warehouse_items (package_id, item_kind, commission_state);

CREATE INDEX IF NOT EXISTS idx_warehouse_items_service_group
  ON warehouse_items (service_group_id)
  WHERE service_group_id IS NOT NULL;

-- 5. Append-only receiving scan audit ledger
CREATE TABLE IF NOT EXISTS receiving_scan_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid REFERENCES receiving_sessions(id) ON DELETE RESTRICT,
  warehouse_id uuid REFERENCES warehouses(id),
  operator_id uuid NOT NULL REFERENCES users(id),
  raw_code text NOT NULL,
  normalized_code text NOT NULL,
  detected_kind text NOT NULL
    CHECK (detected_kind IN ('tracking', 'package', 'item', 'location', 'order', 'test_label_blocked', 'invalid')),
  outcome text NOT NULL
    CHECK (outcome IN (
      'matched',
      'user_only',
      'unmatched',
      'ambiguous',
      'duplicate_waybill',
      'duplicate_item_code',
      'wrong_context',
      'blocked_test_label',
      'checked_in',
      'readback_verified',
      'readback_mismatch',
      'invalid_code'
    )),
  package_id uuid REFERENCES packages(id),
  item_id uuid REFERENCES warehouse_items(id),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_receiving_scan_events_session
  ON receiving_scan_events (session_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_receiving_scan_events_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'receiving_scan_events is append-only and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_receiving_scan_events_immutable ON receiving_scan_events;
CREATE TRIGGER trg_receiving_scan_events_immutable
  BEFORE UPDATE OR DELETE ON receiving_scan_events
  FOR EACH ROW EXECUTE FUNCTION guard_receiving_scan_events_immutable();

-- 6. Unified WH-02 exception ledger
CREATE TABLE IF NOT EXISTS receiving_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  package_id uuid NOT NULL REFERENCES packages(id),
  item_id uuid REFERENCES warehouse_items(id),
  order_id uuid REFERENCES orders(id),
  service_group_id uuid REFERENCES commerce_service_groups(id),
  exception_type text NOT NULL
    CHECK (exception_type IN (
      'unmatched_parcel',
      'wrong_item',
      'overage_uncommissioned',
      'shortage_confirmed',
      'damaged_outer',
      'damaged_item',
      'missing_component',
      'duplicate_waybill_scan',
      'mislabelled_item'
    )),
  scope_level text NOT NULL DEFAULT 'item_level'
    CHECK (scope_level IN ('parcel_level', 'sku_level', 'item_level')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'waiting_customer', 'resolved', 'quarantined')),
  expected_qty int CHECK (expected_qty IS NULL OR expected_qty >= 0),
  actual_qty int CHECK (actual_qty IS NULL OR actual_qty >= 0),
  observed_summary text NOT NULL CHECK (char_length(observed_summary) BETWEEN 2 AND 1000),
  evidence_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  ticket_id uuid REFERENCES tickets(id),
  attribution_request_id uuid REFERENCES parcel_attribution_requests(id),
  customer_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolution_note text,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_receiving_exceptions_package_status
  ON receiving_exceptions (package_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_receiving_exceptions_org_status
  ON receiving_exceptions (org_id, status)
  WHERE org_id IS NOT NULL;

COMMIT;
