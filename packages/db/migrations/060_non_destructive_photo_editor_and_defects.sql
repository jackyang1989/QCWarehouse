-- 060: Non-Destructive Evidence Photo Editor, Versioned Annotated Derivatives & D01 Defect Entities
-- (TASK-215 / PKG-7 Wave 52 · E494–E496 · §67.1–§67.5, IMG-01, IMG-02, CAP12)

CREATE TABLE IF NOT EXISTS inspection_defect_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  defect_no text NOT NULL CHECK (defect_no ~ '^D[0-9]{2,4}$'),
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  inspection_task_id uuid NOT NULL REFERENCES inspection_tasks(id),
  warehouse_item_id uuid REFERENCES warehouse_items(id),
  warehouse_id uuid REFERENCES warehouses(id),
  defect_type_code text REFERENCES knowledge_defect_types(code),
  part_code text REFERENCES knowledge_garment_parts(code),
  title_zh text NOT NULL,
  title_en text NOT NULL,
  quantity int NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  severity text NOT NULL DEFAULT 'ungraded' CHECK (severity IN ('ungraded', 'minor', 'major', 'critical')),
  description_zh text NOT NULL,
  description_en text NOT NULL,
  note_zh text,
  note_en text,
  translation_status text NOT NULL DEFAULT 'not_needed'
    CHECK (translation_status IN ('not_needed', 'draft', 'qa_confirmed')),
  qa_status text NOT NULL DEFAULT 'open'
    CHECK (qa_status IN ('open', 'returned_for_annotation', 'qa_approved', 'superseded')),
  qa_return_reason text,
  qa_reviewed_by uuid REFERENCES users(id),
  qa_reviewed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (inspection_task_id, defect_no)
);

CREATE INDEX IF NOT EXISTS idx_inspection_defect_findings_task
  ON inspection_defect_findings (inspection_task_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_inspection_defect_findings_item
  ON inspection_defect_findings (warehouse_item_id)
  WHERE warehouse_item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS evidence_photo_edit_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_id uuid NOT NULL REFERENCES media_evidence_records(id),
  org_id uuid REFERENCES organizations(id),
  inspection_task_id uuid REFERENCES inspection_tasks(id),
  warehouse_item_id uuid REFERENCES warehouse_items(id),
  warehouse_id uuid REFERENCES warehouses(id),
  edit_version int NOT NULL CHECK (edit_version >= 1),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'rendering', 'ready', 'failed', 'qa_returned', 'frozen')),
  base_original_sha256 text NOT NULL,
  base_pixel_width int NOT NULL CHECK (base_pixel_width > 0),
  base_pixel_height int NOT NULL CHECK (base_pixel_height > 0),
  exif_orientation int NOT NULL DEFAULT 1 CHECK (exif_orientation BETWEEN 1 AND 8),
  rotation_deg int NOT NULL DEFAULT 0 CHECK (rotation_deg IN (0, 90, 180, 270)),
  crop_norm jsonb,
  zoom_view jsonb NOT NULL DEFAULT '{"scale":1,"pan_x":0,"pan_y":0}'::jsonb,
  privacy_masks jsonb NOT NULL DEFAULT '[]'::jsonb,
  annotations jsonb NOT NULL DEFAULT '[]'::jsonb,
  rendered_variant_id uuid REFERENCES media_evidence_variants(id),
  rendered_sha256 text,
  rendered_width int CHECK (rendered_width IS NULL OR rendered_width > 0),
  rendered_height int CHECK (rendered_height IS NULL OR rendered_height > 0),
  render_error text,
  qa_return_reason text,
  qa_returned_by uuid REFERENCES users(id),
  qa_returned_at timestamptz,
  frozen_by_report_version_id uuid,
  client_draft_seq bigint NOT NULL DEFAULT 0 CHECK (client_draft_seq >= 0),
  created_by uuid NOT NULL REFERENCES users(id),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (evidence_id, edit_version)
);

CREATE INDEX IF NOT EXISTS idx_evidence_photo_edit_versions_ev
  ON evidence_photo_edit_versions (evidence_id, edit_version DESC);

CREATE INDEX IF NOT EXISTS idx_evidence_photo_edit_versions_task
  ON evidence_photo_edit_versions (inspection_task_id, status);

CREATE OR REPLACE FUNCTION guard_photo_edit_versions_frozen()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'frozen' THEN
    RAISE EXCEPTION 'evidence_photo_edit_versions frozen rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_photo_edit_versions_frozen_guard ON evidence_photo_edit_versions;
CREATE TRIGGER trg_photo_edit_versions_frozen_guard
  BEFORE UPDATE OR DELETE ON evidence_photo_edit_versions
  FOR EACH ROW EXECUTE FUNCTION guard_photo_edit_versions_frozen();

CREATE TABLE IF NOT EXISTS defect_evidence_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  defect_id uuid NOT NULL REFERENCES inspection_defect_findings(id),
  evidence_id uuid NOT NULL REFERENCES media_evidence_records(id),
  edit_version_id uuid REFERENCES evidence_photo_edit_versions(id),
  evidence_role text NOT NULL CHECK (
    evidence_role IN ('overall_position', 'closeup_annotated', 'ruler_scale', 'video_clip', 'color_original')
  ),
  org_id uuid NOT NULL REFERENCES organizations(id),
  linked_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (defect_id, evidence_id, evidence_role)
);

CREATE INDEX IF NOT EXISTS idx_defect_evidence_links_ev
  ON defect_evidence_links (evidence_id);

CREATE INDEX IF NOT EXISTS idx_defect_evidence_links_defect
  ON defect_evidence_links (defect_id);
