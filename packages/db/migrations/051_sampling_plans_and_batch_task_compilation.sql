-- PKG-7 Wave 43 (TASK-210 · E460–E465): Physical Sampling Plans, Audited Replacements,
-- Uninspected Custody Separation & Independent Batch Task Compilation
-- Strictly additive migration. Does NOT modify 001–050 or docs/contracts/*.

-- ============================================================================
-- 1. Sampling Plan Versions (Immutable Frozen Snapshot of Candidate Selection)
-- ============================================================================
CREATE TABLE IF NOT EXISTS sampling_plan_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  service_group_id uuid,
  plan_version int NOT NULL CHECK (plan_version >= 1),
  batch_no int NOT NULL DEFAULT 1 CHECK (batch_no >= 1),
  selection_method text NOT NULL CHECK (
    selection_method IN ('full', 'per_sku', 'percentage', 'designated_samples', 'random_seeded')
  ),
  selection_seed text,
  expected_inbound_qty int NOT NULL CHECK (expected_inbound_qty >= 0),
  arrived_physical_qty int NOT NULL CHECK (arrived_physical_qty >= 0),
  identified_ready_qty int NOT NULL CHECK (identified_ready_qty >= 0),
  purchased_base_qty int NOT NULL CHECK (purchased_base_qty > 0),
  selected_qty int NOT NULL CHECK (selected_qty > 0 AND selected_qty <= purchased_base_qty),
  uninspected_qty int NOT NULL DEFAULT 0 CHECK (uninspected_qty >= 0),
  candidate_item_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  module_coverages_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  uninspected_custody_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'locked' CHECK (status IN ('locked', 'compiled', 'superseded', 'cancelled')),
  notes text,
  created_by uuid NOT NULL REFERENCES users(id),
  cancelled_by uuid REFERENCES users(id),
  cancelled_reason text,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_line_id, plan_version),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_sampling_plan_versions_order
  ON sampling_plan_versions (order_id, order_line_id, status, plan_version DESC);

CREATE OR REPLACE FUNCTION enforce_sampling_plan_versions_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sampling_plan_versions is audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
     OR NEW.service_group_id IS DISTINCT FROM OLD.service_group_id
     OR NEW.plan_version IS DISTINCT FROM OLD.plan_version
     OR NEW.selection_method IS DISTINCT FROM OLD.selection_method
     OR NEW.selection_seed IS DISTINCT FROM OLD.selection_seed
     OR NEW.purchased_base_qty IS DISTINCT FROM OLD.purchased_base_qty
     OR NEW.selected_qty IS DISTINCT FROM OLD.selected_qty
     OR NEW.candidate_item_ids IS DISTINCT FROM OLD.candidate_item_ids
     OR NEW.module_coverages_snapshot IS DISTINCT FROM OLD.module_coverages_snapshot THEN
    RAISE EXCEPTION 'Frozen snapshot columns on sampling_plan_versions cannot be modified'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sampling_plan_versions_immutable ON sampling_plan_versions;
CREATE TRIGGER trg_sampling_plan_versions_immutable
  BEFORE UPDATE OR DELETE ON sampling_plan_versions
  FOR EACH ROW EXECUTE FUNCTION enforce_sampling_plan_versions_immutability();

-- ============================================================================
-- 2. Sampling Plan Items (Physical Unit Assignment & Module Allocations)
-- ============================================================================
CREATE TABLE IF NOT EXISTS sampling_plan_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_version_id uuid NOT NULL REFERENCES sampling_plan_versions(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_item_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  expected_item_id uuid,
  assignment_id uuid REFERENCES order_line_item_links(id),
  selection_role text NOT NULL CHECK (
    selection_role IN ('selected_for_inspection', 'uninspected_custody_only', 'replaced_out', 'replacement_in')
  ),
  assigned_modules text[] NOT NULL DEFAULT ARRAY[]::text[],
  sku_key text,
  selection_rank int,
  selection_reason text,
  replaced_by_item_id uuid REFERENCES warehouse_items(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_version_id, warehouse_item_id),
  FOREIGN KEY (warehouse_item_id, org_id) REFERENCES warehouse_items(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_sampling_plan_items_role
  ON sampling_plan_items (plan_version_id, selection_role);

CREATE INDEX IF NOT EXISTS idx_sampling_plan_items_item
  ON sampling_plan_items (warehouse_item_id, selection_role);

-- ============================================================================
-- 3. Compiled Task Batches (Independent Batch Execution, SLA, Skill & Calibration)
-- ============================================================================
CREATE TABLE IF NOT EXISTS compiled_task_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_code text NOT NULL UNIQUE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  service_group_id uuid,
  plan_version_id uuid NOT NULL UNIQUE REFERENCES sampling_plan_versions(id) ON DELETE RESTRICT,
  warehouse_id uuid REFERENCES warehouses(id),
  service_type text NOT NULL CHECK (service_type IN ('inspection', 'compare', 'reference_match')),
  batch_no int NOT NULL CHECK (batch_no >= 1),
  is_partial_batch boolean NOT NULL DEFAULT false,
  purchased_qty int NOT NULL CHECK (purchased_qty > 0),
  compiled_qty int NOT NULL CHECK (compiled_qty > 0),
  uninspected_custody_qty int NOT NULL DEFAULT 0 CHECK (uninspected_custody_qty >= 0),
  required_skill_code text,
  required_device_roles text[] NOT NULL DEFAULT ARRAY[]::text[],
  calibration_ready boolean NOT NULL DEFAULT false,
  skill_ready boolean NOT NULL DEFAULT false,
  readiness_warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  batch_sla_days int NOT NULL DEFAULT 3 CHECK (batch_sla_days > 0),
  batch_sla_due_at timestamptz,
  batch_sla_paused_at timestamptz,
  status text NOT NULL DEFAULT 'compiled' CHECK (status IN ('compiled', 'in_progress', 'completed', 'cancelled')),
  compiled_by uuid NOT NULL REFERENCES users(id),
  compiled_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_compiled_task_batches_order
  ON compiled_task_batches (order_id, status, batch_no);

CREATE INDEX IF NOT EXISTS idx_compiled_task_batches_warehouse
  ON compiled_task_batches (warehouse_id, status, batch_sla_due_at);

-- ============================================================================
-- 4. Audited Physical Replacement Events (Strictly Append-Only)
-- ============================================================================
CREATE TABLE IF NOT EXISTS sampling_replacement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_version_id uuid NOT NULL REFERENCES sampling_plan_versions(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  original_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  replacement_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  original_task_id uuid REFERENCES inspection_tasks(id),
  replacement_task_id uuid REFERENCES inspection_tasks(id),
  reason_code text NOT NULL CHECK (reason_code IN ('damaged', 'lost', 'uninspectable', 'wrong_item')),
  reason_note text NOT NULL CHECK (char_length(reason_note) >= 4),
  same_approved_scope boolean NOT NULL,
  customer_approval_required boolean NOT NULL DEFAULT false,
  customer_approved_by uuid REFERENCES users(id),
  supervisor_approved_by uuid REFERENCES users(id),
  fee_delta_cents int NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (original_item_id <> replacement_item_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_sampling_replacement_events_plan
  ON sampling_replacement_events (plan_version_id, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_sampling_replacement_events_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'sampling_replacement_events is strictly append-only and cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_sampling_replacement_events_immutable ON sampling_replacement_events;
CREATE TRIGGER trg_sampling_replacement_events_immutable
  BEFORE UPDATE OR DELETE ON sampling_replacement_events
  FOR EACH ROW EXECUTE FUNCTION enforce_sampling_replacement_events_immutability();

-- ============================================================================
-- 5. Additive Columns on warehouse_items & inspection_tasks
-- ============================================================================
ALTER TABLE warehouse_items
  ADD COLUMN IF NOT EXISTS sampling_disposition text NOT NULL DEFAULT 'unspecified'
    CHECK (sampling_disposition IN ('unspecified', 'selected_for_inspection', 'uninspected_custody_only', 'replaced_out')),
  ADD COLUMN IF NOT EXISTS sampling_plan_version_id uuid REFERENCES sampling_plan_versions(id);

CREATE INDEX IF NOT EXISTS idx_warehouse_items_sampling_disp
  ON warehouse_items (package_id, sampling_disposition)
  WHERE parent_item_id IS NULL;

ALTER TABLE inspection_tasks
  ADD COLUMN IF NOT EXISTS sampling_plan_version_id uuid REFERENCES sampling_plan_versions(id),
  ADD COLUMN IF NOT EXISTS compiled_batch_id uuid REFERENCES compiled_task_batches(id),
  ADD COLUMN IF NOT EXISTS compiled_modules text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS required_device_roles text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS calibration_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS batch_sla_due_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_inspection_tasks_compiled_batch
  ON inspection_tasks (compiled_batch_id, state)
  WHERE compiled_batch_id IS NOT NULL;
