-- Batch 3O (TASK-185 / TASK-186 / TASK-188 / TASK-237):
-- Controlled private local persistence default mode (optional Cloudflare R2/S3 switch off by default),
-- disk watermark monitoring thresholds, and local-to-external non-destructive migration tracking.

CREATE TABLE IF NOT EXISTS storage_runtime_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id = true),
  external_storage_enabled boolean NOT NULL DEFAULT false,
  local_warning_free_pct numeric(5,2) NOT NULL DEFAULT 20.00 CHECK (local_warning_free_pct > 0 AND local_warning_free_pct < 100),
  local_critical_free_pct numeric(5,2) NOT NULL DEFAULT 10.00 CHECK (local_critical_free_pct > 0 AND local_critical_free_pct < local_warning_free_pct),
  local_warning_free_mb int NOT NULL DEFAULT 2048 CHECK (local_warning_free_mb >= 64),
  local_critical_free_mb int NOT NULL DEFAULT 512 CHECK (local_critical_free_mb >= 16 AND local_critical_free_mb < local_warning_free_mb),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO storage_runtime_settings (id, external_storage_enabled)
VALUES (true, false)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE storage_migration_jobs
  ADD COLUMN IF NOT EXISTS source_kind text NOT NULL DEFAULT 'legacy_private_files'
  CHECK (source_kind IN ('legacy_private_files', 'local_filesystem'));

ALTER TABLE storage_migration_items
  ADD COLUMN IF NOT EXISTS source_object_id uuid REFERENCES storage_objects(id);

CREATE INDEX IF NOT EXISTS storage_migration_items_source_obj_idx
  ON storage_migration_items (source_object_id, status)
  WHERE source_object_id IS NOT NULL;
