-- 058: Three-Channel Wireless Capture Protocol (Control/Command Events, WebRTC Preview + Scoped TURN,
-- Local-Persisted Direct Upload Queue & Controlled Cleanup Gate) + Lightweight Native Capture Release Governance
-- (TASK-189 / PKG-2 Wave 50 · E362-E369)

CREATE TABLE IF NOT EXISTS capture_pairing_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  workstation_id uuid NOT NULL REFERENCES workstations(id),
  camera_role text NOT NULL CHECK (camera_role IN ('A_overhead', 'B_detail_macro', 'C_mobile_handheld')),
  challenge_hash text NOT NULL UNIQUE CHECK (challenge_hash ~ '^[a-f0-9]{64}$'),
  manual_code_hash text NOT NULL UNIQUE CHECK (manual_code_hash ~ '^[a-f0-9]{64}$'),
  issued_by uuid NOT NULL REFERENCES users(id),
  claimed_device_id uuid REFERENCES warehouse_devices(id),
  claimed_by uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'confirmed', 'expired', 'cancelled', 'locked')),
  failed_attempts int NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  max_attempts int NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS capture_pairing_challenges_ws_idx
  ON capture_pairing_challenges (workstation_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS capture_device_pairings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  workstation_id uuid NOT NULL REFERENCES workstations(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  camera_role text NOT NULL CHECK (camera_role IN ('A_overhead', 'B_detail_macro', 'C_mobile_handheld')),
  pairing_version int NOT NULL DEFAULT 1 CHECK (pairing_version >= 1),
  device_auth_generation int NOT NULL CHECK (device_auth_generation >= 1),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'unpaired', 'revoked')),
  paired_by uuid NOT NULL REFERENCES users(id),
  last_connected_at timestamptz,
  unpaired_by uuid REFERENCES users(id),
  unpaired_at timestamptz,
  unpair_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_pairing_per_device
  ON capture_device_pairings (device_id) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS capture_device_pairings_ws_idx
  ON capture_device_pairings (workstation_id, status, camera_role);

CREATE TABLE IF NOT EXISTS capture_control_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pairing_id uuid NOT NULL REFERENCES capture_device_pairings(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  workstation_id uuid NOT NULL REFERENCES workstations(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  camera_role text NOT NULL CHECK (camera_role IN ('A_overhead', 'B_detail_macro', 'C_mobile_handheld')),
  control_lease_id uuid NOT NULL REFERENCES device_control_leases(id),
  operator_user_id uuid NOT NULL REFERENCES users(id),
  device_auth_generation int NOT NULL CHECK (device_auth_generation >= 1),
  session_version int NOT NULL DEFAULT 1 CHECK (session_version >= 1),
  session_status text NOT NULL DEFAULT 'active' CHECK (session_status IN ('active', 'reconnecting', 'disconnected', 'closed', 'revoked')),
  control_channel_state text NOT NULL DEFAULT 'connected' CHECK (control_channel_state IN ('connected', 'degraded', 'disconnected')),
  preview_channel_state text NOT NULL DEFAULT 'idle' CHECK (preview_channel_state IN ('idle', 'negotiating', 'lan_direct', 'turn_relay', 'failed', 'disconnected')),
  camera_permission_state text NOT NULL DEFAULT 'unknown' CHECK (camera_permission_state IN ('granted', 'denied', 'revoked', 'unknown')),
  upload_channel_state text NOT NULL DEFAULT 'idle' CHECK (upload_channel_state IN ('idle', 'uploading', 'paused', 'degraded', 'storage_low', 'blocked')),
  preview_width int CHECK (preview_width IS NULL OR preview_width > 0),
  preview_height int CHECK (preview_height IS NULL OR preview_height > 0),
  preview_fps int CHECK (preview_fps IS NULL OR preview_fps > 0),
  device_storage_free_bytes bigint CHECK (device_storage_free_bytes IS NULL OR device_storage_free_bytes >= 0),
  device_storage_quota_bytes bigint CHECK (device_storage_quota_bytes IS NULL OR device_storage_quota_bytes >= 0),
  battery_pct int CHECK (battery_pct IS NULL OR battery_pct BETWEEN 0 AND 100),
  thermal_state text NOT NULL DEFAULT 'unknown' CHECK (thermal_state IN ('nominal', 'fair', 'serious', 'critical', 'unknown')),
  clock_offset_ms bigint,
  last_control_ack_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  close_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_control_session_per_device
  ON capture_control_sessions (device_id) WHERE session_status IN ('active', 'reconnecting');

CREATE INDEX IF NOT EXISTS capture_control_sessions_ws_idx
  ON capture_control_sessions (workstation_id, session_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS capture_command_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,
  command_id uuid NOT NULL REFERENCES capture_commands(id),
  session_id uuid REFERENCES capture_control_sessions(id),
  device_id uuid REFERENCES warehouse_devices(id),
  event_type text NOT NULL CHECK (event_type IN (
    'created',
    'delivered',
    'countdown_started',
    'capturing',
    'recording_started',
    'recording_stopped',
    'file_generated',
    'local_persisted',
    'preview_ready',
    'upload_queued',
    'uploading',
    'upload_verified',
    'ready',
    'cancelled',
    'expired',
    'failed',
    'quarantined'
  )),
  countdown_remaining_ms int CHECK (countdown_remaining_ms IS NULL OR countdown_remaining_ms >= 0),
  device_event_at timestamptz,
  server_recorded_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid REFERENCES users(id),
  details_json jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS capture_command_events_cmd_seq_idx
  ON capture_command_events (command_id, seq);

CREATE INDEX IF NOT EXISTS capture_command_events_session_seq_idx
  ON capture_command_events (session_id, seq) WHERE session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_capture_command_events_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'capture_command_events rows are append-only immutable telemetry records'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_capture_command_events_immutable ON capture_command_events;
CREATE TRIGGER trg_capture_command_events_immutable
  BEFORE UPDATE OR DELETE ON capture_command_events
  FOR EACH ROW EXECUTE FUNCTION guard_capture_command_events_immutable();

CREATE TABLE IF NOT EXISTS capture_webrtc_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL UNIQUE,
  session_id uuid NOT NULL REFERENCES capture_control_sessions(id),
  sender_side text NOT NULL CHECK (sender_side IN ('pc_controller', 'mobile_camera')),
  sender_user_id uuid NOT NULL REFERENCES users(id),
  signal_type text NOT NULL CHECK (signal_type IN ('offer', 'answer', 'ice_candidate', 'renegotiate', 'bye')),
  payload_json jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '5 minutes'),
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS capture_webrtc_signals_session_seq_idx
  ON capture_webrtc_signals (session_id, seq);

CREATE TABLE IF NOT EXISTS capture_turn_relay_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id text NOT NULL UNIQUE,
  turn_urls text[] NOT NULL CHECK (cardinality(turn_urls) >= 1),
  stun_urls text[] NOT NULL DEFAULT ARRAY[]::text[],
  realm text NOT NULL,
  shared_secret_enc bytea NOT NULL,
  credential_ttl_seconds int NOT NULL DEFAULT 180 CHECK (credential_ttl_seconds BETWEEN 30 AND 300),
  max_concurrent_relays int NOT NULL DEFAULT 20 CHECK (max_concurrent_relays BETWEEN 1 AND 500),
  enabled boolean NOT NULL DEFAULT false,
  updated_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS capture_local_upload_queue_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_key text NOT NULL UNIQUE,
  command_id uuid REFERENCES capture_commands(id),
  session_id uuid REFERENCES capture_control_sessions(id),
  device_id uuid NOT NULL REFERENCES warehouse_devices(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  device_auth_generation int NOT NULL CHECK (device_auth_generation >= 1),
  local_storage_backend text NOT NULL CHECK (local_storage_backend IN ('opfs', 'indexeddb', 'native_sandbox')),
  capture_source_kind text NOT NULL CHECK (capture_source_kind IN (
    'sensor_still_image_capture',
    'sensor_still_native',
    'sensor_video_recording',
    'authorized_gallery_import'
  )),
  file_kind text NOT NULL CHECK (file_kind IN ('photo', 'video')),
  mime_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0),
  expected_sha256 text NOT NULL CHECK (expected_sha256 ~ '^[a-f0-9]{64}$'),
  pixel_width int CHECK (pixel_width IS NULL OR pixel_width > 0),
  pixel_height int CHECK (pixel_height IS NULL OR pixel_height > 0),
  duration_ms int CHECK (duration_ms IS NULL OR duration_ms >= 0),
  chunk_count int NOT NULL DEFAULT 1 CHECK (chunk_count >= 1),
  uploaded_chunks int NOT NULL DEFAULT 0 CHECK (uploaded_chunks >= 0 AND uploaded_chunks <= chunk_count),
  bytes_uploaded bigint NOT NULL DEFAULT 0 CHECK (bytes_uploaded >= 0 AND bytes_uploaded <= file_size_bytes),
  queue_state text NOT NULL DEFAULT 'local_persisted' CHECK (queue_state IN (
    'local_persisted',
    'upload_authorized',
    'uploading',
    'upload_paused',
    'upload_failed',
    'server_verifying',
    'ready_verified',
    'quarantined',
    'cleanup_eligible',
    'cleaned_on_device'
  )),
  storage_free_bytes bigint CHECK (storage_free_bytes IS NULL OR storage_free_bytes >= 0),
  low_storage_warning boolean NOT NULL DEFAULT false,
  retry_count int NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  last_error_code text,
  last_error_message text,
  evidence_id uuid REFERENCES media_evidence_records(id),
  cleanup_authorized_at timestamptz,
  cleaned_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_capture_queue_cleanup_requires_verified CHECK (
    queue_state NOT IN ('cleanup_eligible', 'cleaned_on_device')
    OR (evidence_id IS NOT NULL AND cleanup_authorized_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS capture_local_upload_queue_dev_state_idx
  ON capture_local_upload_queue_items (device_id, queue_state, created_at DESC);

CREATE TABLE IF NOT EXISTS capture_native_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL CHECK (platform IN ('ios_avfoundation', 'android_camerax')),
  version_semver text NOT NULL,
  build_number int NOT NULL CHECK (build_number >= 1),
  min_os_version text NOT NULL,
  bundle_sha256 text NOT NULL CHECK (bundle_sha256 ~ '^[a-f0-9]{64}$'),
  signature_fingerprint text,
  signing_cert_subject text,
  distribution_channel text NOT NULL CHECK (distribution_channel IN ('mdm_enterprise', 'testflight_internal', 'signed_apk_internal')),
  package_object_id uuid REFERENCES storage_objects(id),
  privacy_permissions_json jsonb NOT NULL DEFAULT '{"camera_only":true,"microphone_opt_in":true,"no_full_photo_library":true,"no_location_contacts":true}'::jsonb,
  release_status text NOT NULL DEFAULT 'draft' CHECK (release_status IN ('draft', 'verified_signed', 'active', 'rolled_back', 'revoked')),
  rollback_to_release_id uuid REFERENCES capture_native_releases(id),
  release_notes text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  activated_at timestamptz,
  rolled_back_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, version_semver, build_number),
  CONSTRAINT chk_capture_native_privacy_scope CHECK (
    (privacy_permissions_json->>'camera_only')::boolean = true
    AND (privacy_permissions_json->>'no_full_photo_library')::boolean = true
    AND (privacy_permissions_json->>'no_location_contacts')::boolean = true
  ),
  CONSTRAINT chk_capture_native_active_signed CHECK (
    release_status <> 'active' OR (
      signature_fingerprint IS NOT NULL
      AND length(trim(signature_fingerprint)) >= 16
      AND signing_cert_subject IS NOT NULL
      AND approved_by IS NOT NULL
      AND activated_at IS NOT NULL
      AND approved_by <> created_by
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_native_capture_release_per_platform
  ON capture_native_releases (platform) WHERE release_status = 'active';
