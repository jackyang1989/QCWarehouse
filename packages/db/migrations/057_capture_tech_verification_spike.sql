-- 057: Early Wireless Capture Technical Verification Runs & Web-vs-Native Route Decision Gate (TASK-189A / PKG-1 Wave 49)

CREATE TABLE IF NOT EXISTS capture_tech_verification_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid REFERENCES warehouses(id),
  workstation_id uuid REFERENCES workstations(id),
  device_id uuid REFERENCES warehouse_devices(id),
  probe_command_id uuid REFERENCES capture_commands(id),
  run_label text NOT NULL,
  device_platform text NOT NULL CHECK (device_platform IN (
    'ios_safari',
    'ios_native_capture',
    'android_chrome',
    'android_native_capture',
    'desktop_browser'
  )),
  device_model text NOT NULL,
  os_version text NOT NULL,
  browser_or_app_version text NOT NULL,
  network_topology text NOT NULL CHECK (network_topology IN (
    'warehouse_wifi_lan',
    'warehouse_wifi_ap_isolated',
    'cross_nat_turn',
    'isolated_lab_harness'
  )),
  is_real_hardware boolean NOT NULL DEFAULT false,
  camera_permission_ok boolean NOT NULL DEFAULT false,
  still_capture_mode text NOT NULL CHECK (still_capture_mode IN (
    'image_capture_api',
    'native_avfoundation',
    'native_camerax',
    'canvas_preview_rejected',
    'unsupported'
  )),
  still_is_canvas_fallback boolean NOT NULL DEFAULT false,
  still_original_width int CHECK (still_original_width IS NULL OR still_original_width > 0),
  still_original_height int CHECK (still_original_height IS NULL OR still_original_height > 0),
  still_original_sha256 text,
  still_media_evidence_id uuid REFERENCES media_evidence_records(id),
  video_recording_ok boolean NOT NULL DEFAULT false,
  video_mime_type text,
  video_duration_sec int CHECK (video_duration_sec IS NULL OR video_duration_sec >= 0),
  video_media_evidence_id uuid REFERENCES media_evidence_records(id),
  preview_transport text NOT NULL CHECK (preview_transport IN ('webrtc_lan', 'webrtc_turn', 'unavailable')),
  preview_webrtc_latency_ms int CHECK (preview_webrtc_latency_ms IS NULL OR preview_webrtc_latency_ms >= 0),
  control_ws_rtt_ms int CHECK (control_ws_rtt_ms IS NULL OR control_ws_rtt_ms >= 0),
  local_persistence_backend text NOT NULL CHECK (local_persistence_backend IN (
    'opfs',
    'indexeddb',
    'native_sandbox',
    'localstorage_rejected',
    'none'
  )),
  storage_direct_upload_ok boolean NOT NULL DEFAULT false,
  context_freeze_late_upload_ok boolean NOT NULL DEFAULT false,
  reconnect_resume_ok boolean NOT NULL DEFAULT false,
  wake_lock_supported boolean NOT NULL DEFAULT false,
  soak_duration_minutes int NOT NULL DEFAULT 0 CHECK (soak_duration_minutes >= 0),
  verdict text NOT NULL CHECK (verdict IN (
    'passed_real_hardware',
    'passed_isolated_harness',
    'failed_capability',
    'pending_real_hardware'
  )),
  limitations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_notes text,
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_capture_verif_real_hw CHECK (
    verdict <> 'passed_real_hardware' OR (
      is_real_hardware = true
      AND network_topology <> 'isolated_lab_harness'
      AND camera_permission_ok = true
      AND still_is_canvas_fallback = false
      AND still_capture_mode IN ('image_capture_api', 'native_avfoundation', 'native_camerax')
      AND local_persistence_backend IN ('opfs', 'indexeddb', 'native_sandbox')
      AND storage_direct_upload_ok = true
      AND context_freeze_late_upload_ok = true
      AND reconnect_resume_ok = true
    )
  ),
  CONSTRAINT chk_capture_verif_no_canvas_pass CHECK (
    (NOT still_is_canvas_fallback AND still_capture_mode NOT IN ('canvas_preview_rejected', 'unsupported'))
    OR verdict IN ('failed_capability', 'pending_real_hardware')
  ),
  CONSTRAINT chk_capture_verif_no_ls_pass CHECK (
    local_persistence_backend NOT IN ('localstorage_rejected', 'none')
    OR verdict IN ('failed_capability', 'pending_real_hardware')
  ),
  CONSTRAINT chk_capture_verif_platform_mode_align CHECK (
    verdict IN ('failed_capability', 'pending_real_hardware')
    OR (
      (device_platform = 'ios_safari' AND still_capture_mode = 'image_capture_api' AND local_persistence_backend IN ('opfs', 'indexeddb'))
      OR (device_platform = 'ios_native_capture' AND still_capture_mode = 'native_avfoundation' AND local_persistence_backend = 'native_sandbox')
      OR (device_platform = 'android_chrome' AND still_capture_mode = 'image_capture_api' AND local_persistence_backend IN ('opfs', 'indexeddb'))
      OR (device_platform = 'android_native_capture' AND still_capture_mode = 'native_camerax' AND local_persistence_backend = 'native_sandbox')
      OR (device_platform = 'desktop_browser' AND still_capture_mode = 'image_capture_api' AND local_persistence_backend IN ('opfs', 'indexeddb'))
    )
  )
);

CREATE INDEX IF NOT EXISTS capture_tech_verif_runs_platform_idx
  ON capture_tech_verification_runs (device_platform, is_real_hardware, verdict, created_at DESC);

CREATE OR REPLACE FUNCTION guard_capture_tech_verification_runs_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'capture_tech_verification_runs rows are append-only immutable probe records'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_capture_tech_verification_runs_immutable ON capture_tech_verification_runs;
CREATE TRIGGER trg_capture_tech_verification_runs_immutable
  BEFORE UPDATE OR DELETE ON capture_tech_verification_runs
  FOR EACH ROW EXECUTE FUNCTION guard_capture_tech_verification_runs_immutable();

CREATE TABLE IF NOT EXISTS capture_route_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_version int NOT NULL UNIQUE CHECK (decision_version >= 1),
  ios_track text NOT NULL CHECK (ios_track IN ('web_safari', 'native_ios_avfoundation', 'pending_real_device_verification')),
  android_track text NOT NULL CHECK (android_track IN ('web_chrome', 'native_android_camerax', 'pending_real_device_verification')),
  decision_status text NOT NULL CHECK (decision_status IN (
    'pending_real_hardware',
    'provisional_harness_verified',
    'approved_with_real_devices'
  )),
  required_native_platforms text[] NOT NULL DEFAULT ARRAY[]::text[],
  ios_run_id uuid REFERENCES capture_tech_verification_runs(id),
  android_run_id uuid REFERENCES capture_tech_verification_runs(id),
  pc_run_id uuid REFERENCES capture_tech_verification_runs(id),
  supported_device_matrix jsonb NOT NULL DEFAULT '[]'::jsonb,
  known_limitations jsonb NOT NULL DEFAULT '[]'::jsonb,
  rationale text NOT NULL,
  proposed_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_capture_decision_native_platforms CHECK (
    required_native_platforms <@ ARRAY['ios', 'android']::text[]
    AND cardinality(required_native_platforms) <= 2
  ),
  CONSTRAINT chk_capture_decision_native_consistency CHECK (
    required_native_platforms = (
      CASE WHEN ios_track = 'native_ios_avfoundation' THEN ARRAY['ios']::text[] ELSE ARRAY[]::text[] END
      || CASE WHEN android_track = 'native_android_camerax' THEN ARRAY['android']::text[] ELSE ARRAY[]::text[] END
    )
  ),
  CONSTRAINT chk_capture_decision_real_refs CHECK (
    decision_status <> 'approved_with_real_devices' OR (
      ios_run_id IS NOT NULL
      AND android_run_id IS NOT NULL
      AND pc_run_id IS NOT NULL
      AND ios_track <> 'pending_real_device_verification'
      AND android_track <> 'pending_real_device_verification'
      AND approved_by IS NOT NULL
      AND approved_at IS NOT NULL
    )
  )
);

CREATE OR REPLACE FUNCTION guard_capture_route_decisions_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'capture_route_decisions rows are append-only immutable governance records'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_capture_route_decisions_immutable ON capture_route_decisions;
CREATE TRIGGER trg_capture_route_decisions_immutable
  BEFORE UPDATE OR DELETE ON capture_route_decisions
  FOR EACH ROW EXECUTE FUNCTION guard_capture_route_decisions_immutable();
