-- PKG-6 Wave 40 (TASK-209 · E451–E453): Customer Instruction Submission,
-- Bidirectional Translation, Clarification, Scope Assessment & Authorization.
-- Strictly separates `approved` (authorized/paid) from `applied` (reserved for TASK-209B task-version binding).
-- Strictly additive migration; historical migrations 001–047 remain untouched.

CREATE TABLE IF NOT EXISTS order_inspection_instructions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  public_no text NOT NULL UNIQUE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  ticket_id uuid UNIQUE REFERENCES tickets(id),
  scope_revision_id uuid REFERENCES scope_revisions(id),
  superseded_by_id uuid REFERENCES order_inspection_instructions(id),

  category text NOT NULL CHECK (
    category IN (
      'general_note',
      'material_supplement',
      'spec_correction',
      'paid_scope_change',
      'benchmark_change',
      'platform_correction'
    )
  ),
  target_scope_type text NOT NULL DEFAULT 'order' CHECK (
    target_scope_type IN (
      'order',
      'service_group',
      'order_line',
      'expected_item',
      'comparison_group',
      'module'
    )
  ),
  service_group_id uuid REFERENCES commerce_service_groups(id) ON DELETE SET NULL,
  order_line_id uuid REFERENCES order_lines(id) ON DELETE SET NULL,
  expected_item_id uuid REFERENCES expected_items(id) ON DELETE SET NULL,
  target_sku_ref text,
  target_module_code text,
  previous_measurement_spec_version_id uuid REFERENCES measurement_spec_versions(id) ON DELETE SET NULL,
  measurement_spec_version_id uuid REFERENCES measurement_spec_versions(id) ON DELETE SET NULL,
  spec_diff_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  attachment_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],

  original_text text NOT NULL,
  original_locale text NOT NULL CHECK (original_locale IN ('en-US', 'zh-CN')),

  staff_translation_locale text CHECK (staff_translation_locale IN ('en-US', 'zh-CN')),
  staff_translation_text text,
  staff_translation_source text CHECK (staff_translation_source IN ('ai', 'manual', 'same_locale')),
  staff_translation_status text NOT NULL DEFAULT 'pending' CHECK (
    staff_translation_status IN ('same_locale', 'pending', 'ai_draft', 'manual_required', 'confirmed', 'failed')
  ),
  staff_translation_job_id uuid,
  staff_translation_fact_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  staff_translation_confirmed_by uuid REFERENCES users(id),
  staff_translation_confirmed_at timestamptz,

  customer_assessment_locale text CHECK (customer_assessment_locale IN ('en-US', 'zh-CN')),
  customer_assessment_translation text,
  customer_assessment_translation_status text NOT NULL DEFAULT 'none' CHECK (
    customer_assessment_translation_status IN ('none', 'same_locale', 'pending', 'ai_draft', 'manual_required', 'confirmed', 'failed')
  ),
  customer_assessment_translation_job_id uuid,
  customer_assessment_translation_confirmed_by uuid REFERENCES users(id),
  customer_assessment_translation_confirmed_at timestamptz,

  clarification_reasons text[] NOT NULL DEFAULT ARRAY[]::text[],
  clarification_prompt_en text,
  clarification_prompt_zh text,
  clarification_requested_by uuid REFERENCES users(id),
  clarification_requested_at timestamptz,
  clarification_response text,
  clarification_responded_at timestamptz,
  objective_measurement_only boolean NOT NULL DEFAULT false,
  destructive_test_risk boolean NOT NULL DEFAULT false,

  status text NOT NULL DEFAULT 'requested' CHECK (
    status IN (
      'requested',
      'clarification',
      'assessed',
      'awaiting_acceptance',
      'awaiting_payment',
      'approved',
      'applied',
      'rejected',
      'superseded',
      'cancelled'
    )
  ),
  execution_stage_at_assessment text NOT NULL DEFAULT 'pre_inspection' CHECK (
    execution_stage_at_assessment IN ('pre_inspection', 'inspection_started', 'qa_submitted', 'report_published')
  ),
  executable_assessment text CHECK (
    executable_assessment IN (
      'executable_as_is',
      'executable_with_fee',
      'requires_new_retest',
      'post_publish_revision_only',
      'not_executable_out_of_capability'
    )
  ),
  responsibility_party text NOT NULL DEFAULT 'customer_requested' CHECK (
    responsibility_party IN ('customer_requested', 'platform_error', 'shared_clarification')
  ),
  retest_required boolean NOT NULL DEFAULT false,
  post_publish_revision_required boolean NOT NULL DEFAULT false,
  original_scope_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  proposed_scope_delta jsonb NOT NULL DEFAULT '{}'::jsonb,
  fee_delta_cents int NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  fee_waiver_approved_by uuid REFERENCES users(id),
  fee_waiver_reason text,
  sla_impact_business_days int NOT NULL DEFAULT 0,
  high_risk_flags text[] NOT NULL DEFAULT ARRAY[]::text[],
  risk_summary_en text,
  risk_summary_zh text,
  assessment_note_en text,
  assessment_note_zh text,
  quote_expires_at timestamptz,

  assessed_by uuid REFERENCES users(id),
  assessed_at timestamptz,
  authorized_by uuid REFERENCES users(id),
  authorized_at timestamptz,
  customer_acknowledgements jsonb NOT NULL DEFAULT '{}'::jsonb,
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,

  supplemental_charge_item_id uuid REFERENCES charge_items(id),
  paid_payment_id uuid REFERENCES payments(id),
  payment_confirmed_at timestamptz,
  refund_ticket_id uuid REFERENCES tickets(id),
  decline_exit_action text CHECK (
    decline_exit_action IN (
      'keep_original_scope',
      'cancel_affected_scope',
      'request_return_exit',
      'withdraw_request'
    )
  ),
  decline_reason text,
  declined_at timestamptz,

  applied_binding_snapshot jsonb,
  applied_by uuid REFERENCES users(id),
  applied_at timestamptz,

  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_instructions_order_created
  ON order_inspection_instructions(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_instructions_org_status
  ON order_inspection_instructions(org_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_instructions_ticket
  ON order_inspection_instructions(ticket_id)
  WHERE ticket_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_instruction_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instruction_id uuid NOT NULL REFERENCES order_inspection_instructions(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  version int NOT NULL CHECK (version >= 1),
  event_type text NOT NULL,
  status_snapshot text NOT NULL,
  actor_id uuid REFERENCES users(id),
  actor_role text,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (instruction_id, version)
);

CREATE INDEX IF NOT EXISTS idx_order_instruction_versions_lookup
  ON order_instruction_versions(instruction_id, version DESC);

CREATE TABLE IF NOT EXISTS order_instruction_translations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instruction_id uuid NOT NULL REFERENCES order_inspection_instructions(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  direction text NOT NULL CHECK (direction IN ('customer_to_staff', 'staff_to_customer')),
  source_version int NOT NULL CHECK (source_version >= 1),
  source_locale text NOT NULL CHECK (source_locale IN ('en-US', 'zh-CN')),
  target_locale text NOT NULL CHECK (target_locale IN ('en-US', 'zh-CN')),
  source_text text NOT NULL,
  translated_text text NOT NULL,
  translation_source text NOT NULL CHECK (translation_source IN ('ai', 'manual')),
  ai_job_id uuid,
  fact_check_passed boolean NOT NULL DEFAULT false,
  fact_check_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  high_risk boolean NOT NULL DEFAULT false,
  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_instruction_translations_lookup
  ON order_instruction_translations(instruction_id, created_at DESC);

ALTER TABLE charge_items
  ADD COLUMN IF NOT EXISTS instruction_id uuid REFERENCES order_inspection_instructions(id);

CREATE INDEX IF NOT EXISTS idx_charge_items_instruction_id
  ON charge_items(instruction_id)
  WHERE instruction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_order_instruction_applied_and_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_inspection_instructions rows are append-only/status-tracked and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'applied' THEN
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Cannot insert order_inspection_instructions directly as applied; approval and task binding (TASK-209B) are required'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.status IS DISTINCT FROM 'approved' AND OLD.status IS DISTINCT FROM 'applied' THEN
      RAISE EXCEPTION 'Cannot transition order_inspection_instructions to applied from status %; must be approved first', OLD.status
        USING ERRCODE = '55000';
    END IF;
    IF NEW.approved_at IS NULL
       OR NEW.applied_at IS NULL
       OR NEW.applied_binding_snapshot IS NULL
       OR NOT (NEW.applied_binding_snapshot ? 'task_id')
       OR NOT (NEW.applied_binding_snapshot ? 'task_revision') THEN
      RAISE EXCEPTION 'Transition to applied requires non-null approved_at, applied_at, and TASK-209B binding snapshot (task_id, task_revision)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'applied' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.original_text IS DISTINCT FROM OLD.original_text
       OR NEW.fee_delta_cents IS DISTINCT FROM OLD.fee_delta_cents THEN
      RAISE EXCEPTION 'Applied order_inspection_instructions commercial/scope facts cannot be reverted or overwritten'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_instructions_guard_applied ON order_inspection_instructions;
CREATE TRIGGER trg_order_instructions_guard_applied
BEFORE INSERT OR UPDATE OR DELETE ON order_inspection_instructions
FOR EACH ROW EXECUTE FUNCTION guard_order_instruction_applied_and_delete();

CREATE OR REPLACE FUNCTION prevent_order_instruction_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order_instruction_versions is append-only immutable history'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_order_instruction_versions_immutable ON order_instruction_versions;
CREATE TRIGGER trg_order_instruction_versions_immutable
BEFORE UPDATE OR DELETE ON order_instruction_versions
FOR EACH ROW EXECUTE FUNCTION prevent_order_instruction_version_mutation();

CREATE OR REPLACE FUNCTION guard_order_instruction_translation_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_instruction_translations is append-only and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Confirmed order_instruction_translations record is immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.instruction_id IS DISTINCT FROM OLD.instruction_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.direction IS DISTINCT FROM OLD.direction
     OR NEW.source_version IS DISTINCT FROM OLD.source_version
     OR NEW.source_locale IS DISTINCT FROM OLD.source_locale
     OR NEW.target_locale IS DISTINCT FROM OLD.target_locale
     OR NEW.source_text IS DISTINCT FROM OLD.source_text
     OR NEW.translated_text IS DISTINCT FROM OLD.translated_text
     OR NEW.translation_source IS DISTINCT FROM OLD.translation_source
     OR NEW.fact_check_passed IS DISTINCT FROM OLD.fact_check_passed
     OR NEW.fact_check_issues IS DISTINCT FROM OLD.fact_check_issues THEN
    RAISE EXCEPTION 'order_instruction_translations content cannot be mutated after creation'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_instruction_translations_immutable ON order_instruction_translations;
CREATE TRIGGER trg_order_instruction_translations_immutable
BEFORE UPDATE OR DELETE ON order_instruction_translations
FOR EACH ROW EXECUTE FUNCTION guard_order_instruction_translation_immutability();
