-- PKG-7 Wave 44 (TASK-209B · E466–E468): Instruction Task-Version Binding,
-- Bilingual Task-Level Read & Acknowledgement, Staff Supplemental Complexity Proposals (32-P / CART-04),
-- and Immutable Post-Publish Revision Queuing.
-- Strictly additive migration; historical migrations 001–051 remain untouched.

-- 1. Extend order_inspection_instructions with origination side and bound obligation link
ALTER TABLE order_inspection_instructions
  ADD COLUMN IF NOT EXISTS initiated_by_side text NOT NULL DEFAULT 'customer'
    CHECK (initiated_by_side IN ('customer', 'staff')),
  ADD COLUMN IF NOT EXISTS applied_obligation_id uuid REFERENCES charge_items(id);

-- 2. Immutable task-level instruction bindings (per instruction x task_id)
CREATE TABLE IF NOT EXISTS order_instruction_task_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instruction_id uuid NOT NULL REFERENCES order_inspection_instructions(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL REFERENCES order_lines(id),
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE RESTRICT,
  warehouse_id uuid REFERENCES warehouses(id),

  source_version int NOT NULL CHECK (source_version >= 1),
  approved_version int NOT NULL CHECK (approved_version >= 1),
  task_revision_before int NOT NULL CHECK (task_revision_before >= 1),
  task_revision_after int NOT NULL CHECK (task_revision_after >= 1),

  binding_mode text NOT NULL CHECK (
    binding_mode IN (
      'in_place_pre_inspection',
      'in_progress_append_only',
      'retest_attempt_required',
      'post_publish_revision_pending'
    )
  ),
  requires_retest_attempt boolean NOT NULL DEFAULT false,
  retest_responsibility text CHECK (
    retest_responsibility IN ('customer_requested', 'platform_error', 'shared_clarification')
  ),
  published_report_version_id uuid REFERENCES report_versions(id),

  obligation_id uuid REFERENCES charge_items(id),
  paid_payment_id uuid REFERENCES payments(id),
  approved_scope_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,

  original_locale text NOT NULL CHECK (original_locale IN ('en-US', 'zh-CN')),
  original_text text NOT NULL,
  staff_translation_locale text CHECK (staff_translation_locale IN ('en-US', 'zh-CN')),
  staff_translation_text text,
  staff_translation_source text CHECK (staff_translation_source IN ('ai', 'manual', 'same_locale')),
  staff_translation_confirmed_at timestamptz,
  measurement_spec_version_id uuid REFERENCES measurement_spec_versions(id),
  attachment_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],

  applied_by uuid NOT NULL REFERENCES users(id),
  applied_at timestamptz NOT NULL DEFAULT now(),

  acknowledged_by uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  acknowledged_task_revision int CHECK (acknowledged_task_revision IS NULL OR acknowledged_task_revision >= 1),

  UNIQUE (instruction_id, task_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_oitb_task_applied
  ON order_instruction_task_bindings (task_id, applied_at DESC);

CREATE INDEX IF NOT EXISTS idx_oitb_instruction
  ON order_instruction_task_bindings (instruction_id, applied_at DESC);

CREATE INDEX IF NOT EXISTS idx_oitb_order
  ON order_instruction_task_bindings (order_id, applied_at DESC);

-- 3. Strict Immutability & Single-Use Read-Acknowledgement Trigger (SQLSTATE '55000')
CREATE OR REPLACE FUNCTION guard_order_instruction_task_binding_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_instruction_task_bindings rows are append-only immutable audit bindings and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.acknowledged_at IS NOT NULL THEN
    RAISE EXCEPTION 'Acknowledged order_instruction_task_bindings row is completely immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.instruction_id IS DISTINCT FROM OLD.instruction_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.source_version IS DISTINCT FROM OLD.source_version
     OR NEW.approved_version IS DISTINCT FROM OLD.approved_version
     OR NEW.task_revision_before IS DISTINCT FROM OLD.task_revision_before
     OR NEW.task_revision_after IS DISTINCT FROM OLD.task_revision_after
     OR NEW.binding_mode IS DISTINCT FROM OLD.binding_mode
     OR NEW.requires_retest_attempt IS DISTINCT FROM OLD.requires_retest_attempt
     OR NEW.retest_responsibility IS DISTINCT FROM OLD.retest_responsibility
     OR NEW.published_report_version_id IS DISTINCT FROM OLD.published_report_version_id
     OR NEW.obligation_id IS DISTINCT FROM OLD.obligation_id
     OR NEW.paid_payment_id IS DISTINCT FROM OLD.paid_payment_id
     OR NEW.approved_scope_snapshot IS DISTINCT FROM OLD.approved_scope_snapshot
     OR NEW.original_locale IS DISTINCT FROM OLD.original_locale
     OR NEW.original_text IS DISTINCT FROM OLD.original_text
     OR NEW.staff_translation_locale IS DISTINCT FROM OLD.staff_translation_locale
     OR NEW.staff_translation_text IS DISTINCT FROM OLD.staff_translation_text
     OR NEW.staff_translation_source IS DISTINCT FROM OLD.staff_translation_source
     OR NEW.staff_translation_confirmed_at IS DISTINCT FROM OLD.staff_translation_confirmed_at
     OR NEW.measurement_spec_version_id IS DISTINCT FROM OLD.measurement_spec_version_id
     OR NEW.attachment_media_ids IS DISTINCT FROM OLD.attachment_media_ids
     OR NEW.applied_by IS DISTINCT FROM OLD.applied_by
     OR NEW.applied_at IS DISTINCT FROM OLD.applied_at THEN
    RAISE EXCEPTION 'order_instruction_task_bindings binding/scope/translation/audit fields are immutable after creation'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.acknowledged_by IS NULL
     OR NEW.acknowledged_at IS NULL
     OR NEW.acknowledged_task_revision IS NULL THEN
    RAISE EXCEPTION 'Updating order_instruction_task_bindings may only set non-null read-acknowledgement fields once'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_instruction_task_bindings_immutable ON order_instruction_task_bindings;
CREATE TRIGGER trg_order_instruction_task_bindings_immutable
  BEFORE UPDATE OR DELETE ON order_instruction_task_bindings
  FOR EACH ROW EXECUTE FUNCTION guard_order_instruction_task_binding_immutability();

-- 4. Additive task-level generation & active instruction tracking on inspection_tasks
ALTER TABLE inspection_tasks
  ADD COLUMN IF NOT EXISTS instruction_generation int NOT NULL DEFAULT 0
    CHECK (instruction_generation >= 0),
  ADD COLUMN IF NOT EXISTS applied_measurement_spec_version_id uuid REFERENCES measurement_spec_versions(id),
  ADD COLUMN IF NOT EXISTS active_instruction_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[];

CREATE INDEX IF NOT EXISTS idx_inspection_tasks_instruction_gen
  ON inspection_tasks (order_line_id, instruction_generation)
  WHERE instruction_generation > 0;
