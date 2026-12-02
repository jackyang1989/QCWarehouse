-- PKG-7 Wave 45 (TASK-212 · E469–E474): Three-Column Professional Inspection Workbench,
-- Bilingual Finding Pre-Translation Ledger (I18N10), Workbench Exceptions (WK-02),
-- Camera Preset Selection & Offline Sequence Autosave (WK-01 / 32-M).
-- Strictly additive migration; historical migrations 001–052 remain untouched.

-- 1. Versioned Bilingual Pre-Translation Ledger for Inspection Findings & Defect Notes
CREATE TABLE IF NOT EXISTS inspection_result_translations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE RESTRICT,
  result_id uuid NOT NULL REFERENCES inspection_results(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  is_current boolean NOT NULL DEFAULT true,

  source_locale text NOT NULL DEFAULT 'zh-CN' CHECK (source_locale IN ('zh-CN', 'en-US')),
  target_locale text NOT NULL DEFAULT 'en-US' CHECK (target_locale IN ('en-US', 'zh-CN')),
  source_text text NOT NULL,
  translated_text text,
  translation_source text CHECK (translation_source IN ('ai', 'manual', 'glossary', 'same_locale')),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('same_locale', 'pending', 'ai_draft', 'manual_required', 'confirmed', 'failed')
  ),
  ai_job_id uuid REFERENCES ai_translation_jobs(id),
  fact_check_passed boolean NOT NULL DEFAULT false,
  fact_check_issues jsonb NOT NULL DEFAULT '[]'::jsonb,

  defect_code text,
  part_code text,
  severity text CHECK (severity IS NULL OR severity IN ('attention', 'material_issue', 'uncertain')),

  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (result_id, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_irt_current
  ON inspection_result_translations (result_id)
  WHERE is_current = true;

CREATE INDEX IF NOT EXISTS idx_irt_task_current
  ON inspection_result_translations (task_id, is_current, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_irt_ai_job
  ON inspection_result_translations (ai_job_id)
  WHERE ai_job_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_inspection_result_translations_protect()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'inspection_result_translations is append-only/audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.result_id IS DISTINCT FROM OLD.result_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.source_locale IS DISTINCT FROM OLD.source_locale
     OR NEW.target_locale IS DISTINCT FROM OLD.target_locale
     OR NEW.source_text IS DISTINCT FROM OLD.source_text
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Core immutable fields on inspection_result_translations cannot be mutated'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.confirmed_at IS NOT NULL THEN
    -- Confirmed finding translations cannot alter wording/facts/audit; only `is_current` may transition true -> false upon new version
    IF NEW.translated_text IS DISTINCT FROM OLD.translated_text
       OR NEW.translation_source IS DISTINCT FROM OLD.translation_source
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.fact_check_passed IS DISTINCT FROM OLD.fact_check_passed
       OR NEW.fact_check_issues IS DISTINCT FROM OLD.fact_check_issues
       OR NEW.defect_code IS DISTINCT FROM OLD.defect_code
       OR NEW.part_code IS DISTINCT FROM OLD.part_code
       OR NEW.severity IS DISTINCT FROM OLD.severity
       OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
       OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
       OR (OLD.is_current = false AND NEW.is_current = true) THEN
      RAISE EXCEPTION 'Confirmed inspection_result_translations text and semantic facts are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_inspection_result_translations_protect ON inspection_result_translations;
CREATE TRIGGER trg_inspection_result_translations_protect
  BEFORE UPDATE OR DELETE ON inspection_result_translations
  FOR EACH ROW EXECUTE FUNCTION guard_inspection_result_translations_protect();

-- 2. In-Workbench Abnormal Findings & Blocking Exceptions (WK-02)
CREATE TABLE IF NOT EXISTS inspection_task_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  warehouse_id uuid REFERENCES warehouses(id),

  exception_type text NOT NULL CHECK (
    exception_type IN (
      'uninspectable',
      'missing_spec_or_tolerance',
      'tool_calibration_issue',
      'late_evidence_conflict',
      'sample_damage_discovered',
      'destructive_test_blocked',
      'other'
    )
  ),
  check_key text,
  component text,
  note_zh text NOT NULL CHECK (char_length(note_zh) >= 2),
  note_en text,
  evidence_media_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'escalated')),
  ticket_id uuid REFERENCES tickets(id),

  reported_by uuid NOT NULL REFERENCES users(id),
  reported_at timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution_note text,

  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_ite_task_status
  ON inspection_task_exceptions (task_id, status, reported_at DESC);

-- 3. Additive Workbench Telemetry & Camera Preset Columns on inspection_tasks
ALTER TABLE inspection_tasks
  ADD COLUMN IF NOT EXISTS active_camera_preset_code text,
  ADD COLUMN IF NOT EXISTS workbench_autosave_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sync_client_seq bigint NOT NULL DEFAULT 0
    CHECK (last_sync_client_seq >= 0);
