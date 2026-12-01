-- 046: Send Your Items, Group Short Codes, Historical Address Snapshot Protection,
-- Multi-Parcel Attribution Disambiguation & Pre-Report Exit Requests (PKG-6 Wave 38 / TASK-208 · E445–E447)

BEGIN;

-- 1. Service-group short codes (immutable once assigned for a converted paid order)
ALTER TABLE commerce_service_groups
  ADD COLUMN IF NOT EXISTS group_short_code text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_csg_order_short_code_uniq
  ON commerce_service_groups (converted_order_id, group_short_code)
  WHERE converted_order_id IS NOT NULL AND group_short_code IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_csg_short_code_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.group_short_code IS NOT NULL
     AND NEW.group_short_code IS DISTINCT FROM OLD.group_short_code THEN
    RAISE EXCEPTION 'commerce_service_groups.group_short_code is immutable once assigned'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_csg_short_code_immutable ON commerce_service_groups;
CREATE TRIGGER trg_csg_short_code_immutable
  BEFORE UPDATE ON commerce_service_groups
  FOR EACH ROW
  EXECUTE FUNCTION enforce_csg_short_code_immutability();

-- 2. Post-payment Send Your Items order config & immutable historical Chinese warehouse address snapshot
CREATE TABLE IF NOT EXISTS order_send_items_configs (
  order_id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  warehouse_address_id uuid REFERENCES warehouse_addresses(id),
  receiving_address_snapshot jsonb NOT NULL,
  allow_partial_batch_inspection boolean NOT NULL DEFAULT true,
  batch_delivery_mode text NOT NULL DEFAULT 'independent_first'
    CHECK (batch_delivery_mode IN ('independent_first', 'wait_for_all')),
  tracking_pending_declared boolean NOT NULL DEFAULT false,
  customer_shipping_note text
    CHECK (customer_shipping_note IS NULL OR char_length(customer_shipping_note) <= 1000),
  unlocked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_order_send_items_configs_org
  ON order_send_items_configs (org_id, unlocked_at DESC);

CREATE OR REPLACE FUNCTION enforce_order_send_items_addr_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_send_items_configs cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.receiving_address_snapshot IS DISTINCT FROM OLD.receiving_address_snapshot THEN
    RAISE EXCEPTION 'Frozen receiving_address_snapshot on order_send_items_configs is immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_send_items_addr_snapshot_immutable ON order_send_items_configs;
CREATE TRIGGER trg_order_send_items_addr_snapshot_immutable
  BEFORE UPDATE OR DELETE ON order_send_items_configs
  FOR EACH ROW
  EXECUTE FUNCTION enforce_order_send_items_addr_immutability();

-- 3. Multi-parcel & multi-group binding (supports 1 waybill -> N service groups/orders & post-link of pre-order parcels)
CREATE TABLE IF NOT EXISTS parcel_group_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  advice_id uuid NOT NULL,
  order_id uuid NOT NULL,
  service_group_id uuid,
  order_line_id uuid,
  expected_parcel_qty int CHECK (expected_parcel_qty IS NULL OR expected_parcel_qty > 0),
  supplier_alias text CHECK (supplier_alias IS NULL OR char_length(supplier_alias) <= 120),
  po_ref text CHECK (po_ref IS NULL OR char_length(po_ref) <= 120),
  declared_return_deadline_at timestamptz,
  purchase_material_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  customer_note text CHECK (customer_note IS NULL OR char_length(customer_note) <= 1000),
  binding_source text NOT NULL DEFAULT 'customer_predeclare'
    CHECK (binding_source IN ('customer_predeclare', 'customer_post_link', 'customer_attribution_confirm', 'staff_verified')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (advice_id, org_id) REFERENCES package_advices(id, org_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pgb_advice_order_group_uniq
  ON parcel_group_bindings (advice_id, order_id, service_group_id)
  WHERE service_group_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pgb_advice_order_nullgroup_uniq
  ON parcel_group_bindings (advice_id, order_id)
  WHERE service_group_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_pgb_org_order
  ON parcel_group_bindings (org_id, order_id, created_at DESC);

-- 4. Same-category multi-order parcel disambiguation (warehouse photo + candidate groups -> customer click-to-confirm)
CREATE TABLE IF NOT EXISTS parcel_attribution_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  package_id uuid NOT NULL,
  advice_id uuid,
  ticket_id uuid REFERENCES tickets(id),
  status text NOT NULL DEFAULT 'pending_customer'
    CHECK (status IN ('pending_customer', 'resolved_assigned', 'resolved_uncommissioned_hold', 'resolved_exit_requested', 'cancelled_by_staff')),
  observed_qty int NOT NULL CHECK (observed_qty >= 0),
  observed_summary text NOT NULL CHECK (char_length(observed_summary) BETWEEN 2 AND 1000),
  photo_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  candidate_targets jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolution_action text
    CHECK (resolution_action IS NULL OR resolution_action IN ('assign_targets', 'hold_as_uncommissioned', 'request_pre_report_exit')),
  resolution_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (package_id, org_id) REFERENCES packages(id, org_id),
  FOREIGN KEY (advice_id, org_id) REFERENCES package_advices(id, org_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_par_one_pending_per_package
  ON parcel_attribution_requests (package_id)
  WHERE status = 'pending_customer';

CREATE INDEX IF NOT EXISTS idx_par_org_status
  ON parcel_attribution_requests (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_parcel_attribution_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'parcel_attribution_requests is audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'pending_customer' THEN
    RAISE EXCEPTION 'Resolved parcel_attribution_requests are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_parcel_attribution_resolved_immutable ON parcel_attribution_requests;
CREATE TRIGGER trg_parcel_attribution_resolved_immutable
  BEFORE UPDATE OR DELETE ON parcel_attribution_requests
  FOR EACH ROW
  EXECUTE FUNCTION enforce_parcel_attribution_immutability();

-- 5. Controlled pre-report exception exit requests (wrong item / cancelled / uncommissioned extra / seller deadline / cannot inspect)
CREATE TABLE IF NOT EXISTS pre_report_exit_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  package_id uuid,
  advice_id uuid,
  service_group_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  reason text NOT NULL
    CHECK (reason IN ('wrong_item', 'cancelled_before_inspection', 'uncommissioned_extra', 'seller_return_deadline', 'cannot_inspect')),
  exit_action text NOT NULL
    CHECK (exit_action IN ('return_to_seller', 'forward_domestic', 'hold_uncommissioned')),
  destination_snapshot jsonb,
  customer_note text NOT NULL CHECK (char_length(customer_note) BETWEEN 2 AND 1000),
  status text NOT NULL DEFAULT 'pending_warehouse_review'
    CHECK (status IN ('pending_warehouse_review', 'approved_for_exit', 'rejected', 'completed')),
  ticket_id uuid REFERENCES tickets(id),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (package_id, org_id) REFERENCES packages(id, org_id),
  FOREIGN KEY (advice_id, org_id) REFERENCES package_advices(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_pre_report_exit_org_order
  ON pre_report_exit_requests (org_id, order_id, created_at DESC);

COMMIT;
