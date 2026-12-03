-- 062: Five professional report templates, versioned visual config, and same-source async HTML/PDF render artifacts
-- (TASK-218 / PKG-8 Wave 54 · E502–E507 · §44, §45, §46, §47, §48 · PAGE-M24)
--
-- Strictly additive: migrations 001–061 and legacy reports/report_versions are untouched.

CREATE TABLE IF NOT EXISTS report_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_code text NOT NULL UNIQUE CHECK (template_code ~ '^[a-z0-9][a-z0-9_-]{2,60}$'),
  template_kind text NOT NULL
    CHECK (template_kind IN (
      'product_inspection',
      'sample_comparison',
      'golden_sample_matching',
      'measurement_supplement',
      'reinspection_revision'
    )),
  name_en text NOT NULL CHECK (char_length(trim(name_en)) BETWEEN 2 AND 120),
  name_zh text NOT NULL CHECK (char_length(trim(name_zh)) BETWEEN 2 AND 120),
  category_scope text NOT NULL DEFAULT 'all' CHECK (char_length(trim(category_scope)) BETWEEN 1 AND 80),
  supported_locales text[] NOT NULL DEFAULT ARRAY['en-US', 'zh-CN']::text[]
    CHECK (cardinality(supported_locales) BETWEEN 1 AND 2
       AND supported_locales <@ ARRAY['en-US', 'zh-CN']::text[]),
  active_version_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_report_templates_kind_scope
  ON report_templates (template_kind, category_scope, status);

CREATE OR REPLACE FUNCTION guard_report_templates_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_templates rows cannot be deleted; archive logically instead'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.template_code IS DISTINCT FROM OLD.template_code
     OR NEW.template_kind IS DISTINCT FROM OLD.template_kind
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_templates identity columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_templates_guard ON report_templates;
CREATE TRIGGER trg_report_templates_guard
  BEFORE UPDATE OR DELETE ON report_templates
  FOR EACH ROW EXECUTE FUNCTION guard_report_templates_no_delete();

CREATE TABLE IF NOT EXISTS report_template_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES report_templates(id),
  version_no integer NOT NULL CHECK (version_no >= 1),
  semantic_version text NOT NULL CHECK (char_length(trim(semantic_version)) BETWEEN 3 AND 80),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_review', 'published', 'superseded', 'retired')),
  page_config jsonb NOT NULL,
  sections_config jsonb NOT NULL,
  copy_bundle jsonb NOT NULL,
  config_hash text NOT NULL CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  change_summary text CHECK (change_summary IS NULL OR char_length(change_summary) <= 500),
  created_by uuid NOT NULL REFERENCES users(id),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  reviewed_by uuid REFERENCES users(id),
  published_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version_no),
  CHECK (reviewed_by IS NULL OR (reviewed_by <> created_by AND (submitted_by IS NULL OR reviewed_by <> submitted_by))),
  CHECK (status <> 'published' OR (reviewed_by IS NOT NULL AND published_at IS NOT NULL)),
  CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_report_template_versions_published
  ON report_template_versions (template_id)
  WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_report_template_versions_tpl
  ON report_template_versions (template_id, version_no DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_report_templates_active_version'
      AND conrelid = 'report_templates'::regclass
  ) THEN
    ALTER TABLE report_templates
      ADD CONSTRAINT fk_report_templates_active_version
      FOREIGN KEY (active_version_id) REFERENCES report_template_versions(id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_report_template_versions_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_template_versions rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.template_id IS DISTINCT FROM OLD.template_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_template_versions identity columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('published', 'superseded', 'retired') THEN
    IF NEW.page_config IS DISTINCT FROM OLD.page_config
       OR NEW.sections_config IS DISTINCT FROM OLD.sections_config
       OR NEW.copy_bundle IS DISTINCT FROM OLD.copy_bundle
       OR NEW.config_hash IS DISTINCT FROM OLD.config_hash
       OR NEW.semantic_version IS DISTINCT FROM OLD.semantic_version
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.published_at IS DISTINCT FROM OLD.published_at THEN
      RAISE EXCEPTION 'published or historical report_template_versions snapshots are immutable'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.status IN ('superseded', 'retired') AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'terminal report_template_versions status cannot change'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_template_versions_immutable ON report_template_versions;
CREATE TRIGGER trg_report_template_versions_immutable
  BEFORE UPDATE OR DELETE ON report_template_versions
  FOR EACH ROW EXECUTE FUNCTION guard_report_template_versions_immutable();

CREATE TABLE IF NOT EXISTS report_render_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid REFERENCES report_business_reports(id),
  fact_version_id uuid REFERENCES report_fact_versions(id),
  variant_id uuid REFERENCES report_language_variants(id),
  render_job_id uuid REFERENCES report_render_jobs(id),
  template_version_id uuid NOT NULL REFERENCES report_template_versions(id),
  locale text NOT NULL CHECK (locale IN ('en-US', 'zh-CN')),
  artifact_kind text NOT NULL CHECK (artifact_kind IN ('pdf', 'online_document')),
  source_document_hash text NOT NULL CHECK (source_document_hash ~ '^[a-f0-9]{64}$'),
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[a-f0-9]{64}$'),
  storage_object_id uuid NOT NULL REFERENCES storage_objects(id),
  byte_length integer NOT NULL CHECK (byte_length > 0),
  page_count integer NOT NULL CHECK (page_count >= 1),
  conditional_sections_included text[] NOT NULL DEFAULT '{}'::text[],
  conditional_sections_omitted text[] NOT NULL DEFAULT '{}'::text[],
  render_warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  renderer_version text NOT NULL CHECK (char_length(trim(renderer_version)) BETWEEN 2 AND 80),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_report_render_artifacts_variant
  ON report_render_artifacts (variant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_render_artifacts_org
  ON report_render_artifacts (org_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_report_render_artifacts_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'report_render_artifacts rows are append-only and immutable'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_report_render_artifacts_immutable ON report_render_artifacts;
CREATE TRIGGER trg_report_render_artifacts_immutable
  BEFORE UPDATE OR DELETE ON report_render_artifacts
  FOR EACH ROW EXECUTE FUNCTION guard_report_render_artifacts_immutable();

CREATE TABLE IF NOT EXISTS report_template_seed_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seed_key text NOT NULL UNIQUE,
  template_count integer NOT NULL CHECK (template_count >= 1),
  seeded_by uuid REFERENCES users(id),
  seeded_at timestamptz NOT NULL DEFAULT now()
);
