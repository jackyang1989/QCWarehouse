-- PKG-6 Wave 35 (TASK-206 · E439-E441): Structured Size-Chart Spec Versions & Optional Purchase Materials

-- 1. Versioned structured measurement specifications per org / service group / order (§13 L659-688)
CREATE TABLE IF NOT EXISTS measurement_spec_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  service_group_id uuid,
  order_id uuid,
  parent_spec_version_id uuid,
  spec_code text NOT NULL CHECK (char_length(spec_code) BETWEEN 2 AND 100),
  version_no int NOT NULL DEFAULT 1 CHECK (version_no >= 1),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'superseded', 'archived')),
  source_kind text NOT NULL CHECK (source_kind IN ('manual', 'csv_paste', 'ocr_assisted', 'history_reuse', 'template_default')),
  source_media_id uuid REFERENCES media_assets(id),
  source_storage_object_id uuid REFERENCES storage_objects(id),
  source_ocr_job_id uuid REFERENCES ocr_jobs(id),
  measurement_template_id uuid REFERENCES measurement_templates(id),
  evaluation_mode text NOT NULL DEFAULT 'spec_with_tolerance' CHECK (evaluation_mode IN ('record_actual_only', 'spec_with_tolerance')),
  unit text NOT NULL DEFAULT 'cm' CHECK (unit IN ('cm', 'inch')),
  measurement_basis text NOT NULL DEFAULT 'garment_flat' CHECK (measurement_basis IN ('garment_flat', 'garment_full_circumference', 'body_size_reference')),
  body_size_conversion_confirmed boolean NOT NULL DEFAULT false,
  stretch_state text NOT NULL DEFAULT 'natural_relaxed' CHECK (stretch_state IN ('natural_relaxed', 'stretched', 'both_recorded')),
  tolerance_source text NOT NULL DEFAULT 'customer_provided' CHECK (tolerance_source IN ('none', 'customer_provided', 'platform_suggested_confirmed')),
  suggested_tolerance_confirmed boolean NOT NULL DEFAULT false,
  rows jsonb NOT NULL DEFAULT '[]'::jsonb,
  semantic_warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  spec_sha256 text,
  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  UNIQUE (org_id, spec_code, version_no),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id) ON DELETE SET NULL (service_group_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id) ON DELETE SET NULL (order_id),
  FOREIGN KEY (parent_spec_version_id, org_id) REFERENCES measurement_spec_versions(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_measurement_spec_versions_org_status
  ON measurement_spec_versions (org_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_measurement_spec_versions_group_ver
  ON measurement_spec_versions (service_group_id, org_id, version_no DESC);

CREATE OR REPLACE FUNCTION lock_confirmed_measurement_spec_version() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('confirmed', 'superseded', 'archived') THEN
      RAISE EXCEPTION 'Confirmed or historical measurement spec version cannot be deleted'
        USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status IN ('confirmed', 'superseded', 'archived') THEN
    IF (OLD.status = 'confirmed' AND NEW.status NOT IN ('confirmed', 'superseded', 'archived'))
       OR (OLD.status IN ('superseded', 'archived') AND NEW.status IS DISTINCT FROM OLD.status)
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
       OR (NEW.service_group_id IS DISTINCT FROM OLD.service_group_id AND NOT (OLD.service_group_id IS NOT NULL AND NEW.service_group_id IS NULL))
       OR (NEW.order_id IS DISTINCT FROM OLD.order_id AND NOT (OLD.order_id IS NOT NULL AND NEW.order_id IS NULL))
       OR NEW.parent_spec_version_id IS DISTINCT FROM OLD.parent_spec_version_id
       OR NEW.spec_code IS DISTINCT FROM OLD.spec_code
       OR NEW.version_no IS DISTINCT FROM OLD.version_no
       OR NEW.title IS DISTINCT FROM OLD.title
       OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
       OR NEW.source_media_id IS DISTINCT FROM OLD.source_media_id
       OR NEW.source_storage_object_id IS DISTINCT FROM OLD.source_storage_object_id
       OR NEW.source_ocr_job_id IS DISTINCT FROM OLD.source_ocr_job_id
       OR NEW.measurement_template_id IS DISTINCT FROM OLD.measurement_template_id
       OR NEW.evaluation_mode IS DISTINCT FROM OLD.evaluation_mode
       OR NEW.unit IS DISTINCT FROM OLD.unit
       OR NEW.measurement_basis IS DISTINCT FROM OLD.measurement_basis
       OR NEW.body_size_conversion_confirmed IS DISTINCT FROM OLD.body_size_conversion_confirmed
       OR NEW.stretch_state IS DISTINCT FROM OLD.stretch_state
       OR NEW.tolerance_source IS DISTINCT FROM OLD.tolerance_source
       OR NEW.suggested_tolerance_confirmed IS DISTINCT FROM OLD.suggested_tolerance_confirmed
       OR NEW.rows IS DISTINCT FROM OLD.rows
       OR NEW.semantic_warnings IS DISTINCT FROM OLD.semantic_warnings
       OR NEW.spec_sha256 IS DISTINCT FROM OLD.spec_sha256
       OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
       OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'Confirmed measurement spec version facts are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_measurement_spec_versions_lock_confirmed ON measurement_spec_versions;
CREATE TRIGGER trg_measurement_spec_versions_lock_confirmed
  BEFORE UPDATE OR DELETE ON measurement_spec_versions
  FOR EACH ROW
  EXECUTE FUNCTION lock_confirmed_measurement_spec_version();

-- 2. Optional purchase materials & confirmed human text annotations (§54 L3282-3292)
CREATE TABLE IF NOT EXISTS optional_purchase_materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  service_group_id uuid,
  order_id uuid,
  material_kind text NOT NULL CHECK (material_kind IN ('screenshot', 'pdf', 'text_note', 'multi_supplier_bundle')),
  media_id uuid REFERENCES media_assets(id),
  storage_object_id uuid REFERENCES storage_objects(id),
  ocr_job_id uuid REFERENCES ocr_jobs(id),
  original_filename text,
  customer_note text CHECK (customer_note IS NULL OR char_length(customer_note) <= 2000),
  extracted_text_candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  confirmation_status text NOT NULL DEFAULT 'unreviewed'
    CHECK (confirmation_status IN ('unreviewed', 'confirmed', 'manual_only', 'ocr_failed_manual_fallback')),
  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  warehouse_visible boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id) ON DELETE SET NULL (order_id)
);

CREATE INDEX IF NOT EXISTS idx_optional_purchase_materials_group
  ON optional_purchase_materials (org_id, service_group_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_optional_purchase_materials_order
  ON optional_purchase_materials (org_id, order_id, created_at DESC);

-- 3. Additive binding on commerce_service_groups (defaults to record_actual_only, never blocking cart)
ALTER TABLE commerce_service_groups
  ADD COLUMN IF NOT EXISTS active_measurement_spec_version_id uuid,
  ADD COLUMN IF NOT EXISTS measurement_spec_mode text NOT NULL DEFAULT 'record_actual_only'
    CHECK (measurement_spec_mode IN ('record_actual_only', 'confirmed_spec'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_csg_active_spec_org'
  ) THEN
    ALTER TABLE commerce_service_groups
      ADD CONSTRAINT fk_csg_active_spec_org
      FOREIGN KEY (active_measurement_spec_version_id, org_id)
      REFERENCES measurement_spec_versions(id, org_id)
      ON DELETE SET NULL (active_measurement_spec_version_id);
  END IF;
END $$;
