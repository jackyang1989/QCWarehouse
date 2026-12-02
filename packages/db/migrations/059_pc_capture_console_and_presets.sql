-- 059: Embedded PC Multi-Phone Capture Console, Extended Camera Presets, Bounded Burst Batches,
-- and Authorized Phone Gallery Import Requests (TASK-213 / PKG-7 Wave 51 · E475-E482)

ALTER TABLE measurement_camera_presets
  ADD COLUMN IF NOT EXISTS recommended_camera_role text NOT NULL DEFAULT 'A_overhead'
    CHECK (recommended_camera_role IN ('A_overhead', 'B_detail_macro', 'C_mobile_handheld')),
  ADD COLUMN IF NOT EXISTS capture_kind text NOT NULL DEFAULT 'photo'
    CHECK (capture_kind IN ('photo', 'burst', 'video')),
  ADD COLUMN IF NOT EXISTS default_countdown_sec int NOT NULL DEFAULT 0
    CHECK (default_countdown_sec IN (0, 3, 5, 10, 15)),
  ADD COLUMN IF NOT EXISTS max_burst_count int NOT NULL DEFAULT 5
    CHECK (max_burst_count BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS burst_interval_ms int NOT NULL DEFAULT 1000
    CHECK (burst_interval_ms BETWEEN 300 AND 10000),
  ADD COLUMN IF NOT EXISTS max_video_duration_sec int NOT NULL DEFAULT 60
    CHECK (max_video_duration_sec BETWEEN 5 AND 600),
  ADD COLUMN IF NOT EXISTS orientation_hint text NOT NULL DEFAULT 'landscape'
    CHECK (orientation_hint IN ('landscape', 'portrait', 'auto'));

UPDATE measurement_camera_presets
SET recommended_camera_role = 'B_detail_macro',
    default_countdown_sec = 3
WHERE view_key = 'detail'
  AND recommended_camera_role = 'A_overhead'
  AND default_countdown_sec = 0;

CREATE TABLE IF NOT EXISTS capture_console_layout_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  workstation_scope text NOT NULL DEFAULT '*',
  layout_mode text NOT NULL DEFAULT 'collapsed'
    CHECK (layout_mode IN ('collapsed', 'docked', 'enlarged')),
  docked_width_px int NOT NULL DEFAULT 420
    CHECK (docked_width_px BETWEEN 320 AND 720),
  default_countdown_sec int NOT NULL DEFAULT 5
    CHECK (default_countdown_sec IN (0, 3, 5, 10, 15)),
  sound_feedback_enabled boolean NOT NULL DEFAULT true,
  grid_overlay_enabled boolean NOT NULL DEFAULT false,
  preferred_camera_role text
    CHECK (preferred_camera_role IS NULL OR preferred_camera_role IN ('A_overhead', 'B_detail_macro', 'C_mobile_handheld')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workstation_scope)
);

CREATE TABLE IF NOT EXISTS capture_burst_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_key text NOT NULL UNIQUE,
  session_id uuid NOT NULL REFERENCES capture_control_sessions(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  parent_command_id uuid NOT NULL REFERENCES capture_commands(id),
  target_count int NOT NULL CHECK (target_count BETWEEN 2 AND 10),
  interval_ms int NOT NULL CHECK (interval_ms BETWEEN 300 AND 10000),
  completed_count int NOT NULL DEFAULT 0 CHECK (completed_count >= 0 AND completed_count <= target_count),
  batch_status text NOT NULL DEFAULT 'running' CHECK (batch_status IN ('running', 'completed', 'stopped', 'failed')),
  created_by uuid NOT NULL REFERENCES users(id),
  stopped_by uuid REFERENCES users(id),
  stopped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_running_burst_per_device
  ON capture_burst_batches (device_id) WHERE batch_status = 'running';

CREATE TABLE IF NOT EXISTS capture_gallery_import_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_key text NOT NULL UNIQUE,
  command_id uuid NOT NULL REFERENCES capture_commands(id),
  session_id uuid NOT NULL REFERENCES capture_control_sessions(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  requested_by uuid NOT NULL REFERENCES users(id),
  allowed_file_kinds text[] NOT NULL DEFAULT ARRAY['photo','video']::text[]
    CHECK (allowed_file_kinds <@ ARRAY['photo','video']::text[] AND cardinality(allowed_file_kinds) >= 1),
  max_files int NOT NULL DEFAULT 3 CHECK (max_files BETWEEN 1 AND 10),
  request_status text NOT NULL DEFAULT 'requested' CHECK (
    request_status IN ('requested', 'picker_opened', 'selected', 'uploaded', 'declined_permission', 'cancelled', 'expired')
  ),
  selected_files_count int NOT NULL DEFAULT 0 CHECK (selected_files_count >= 0 AND selected_files_count <= max_files),
  device_response_note text,
  expires_at timestamptz NOT NULL,
  responded_by uuid REFERENCES users(id),
  responded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS capture_gallery_import_req_dev_idx
  ON capture_gallery_import_requests (device_id, request_status, created_at DESC);

CREATE TABLE IF NOT EXISTS capture_camera_control_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,
  session_id uuid NOT NULL REFERENCES capture_control_sessions(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  control_type text NOT NULL CHECK (
    control_type IN ('tap_focus', 'autofocus_reset', 'torch_toggle', 'exposure_bias', 'select_lens', 'zoom_ratio')
  ),
  params_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS capture_camera_control_events_session_seq_idx
  ON capture_camera_control_events (session_id, seq);
