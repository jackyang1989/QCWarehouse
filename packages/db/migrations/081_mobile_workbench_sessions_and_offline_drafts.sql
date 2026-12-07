-- PKG-7 Wave 76 (TASK-214): Mobile Terminal Mode Separation (Fixed Capture vs Handheld Personal),
-- Auth-Generation Revocation Guard & Idempotent Offline Draft Sync (PAGE-H23 / §87.5 / §114.4 / T41)

CREATE TABLE IF NOT EXISTS mobile_terminal_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  mode text NOT NULL CHECK (mode IN ('fixed_capture_station', 'handheld_mobile')),
  device_id uuid REFERENCES warehouse_devices(id),
  warehouse_id uuid REFERENCES warehouses(id),
  auth_generation int NOT NULL DEFAULT 1 CHECK (auth_generation >= 1),
  active_lease_id uuid REFERENCES device_control_leases(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'handed_off', 'revoked')),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mobile_terminal_active_user
  ON mobile_terminal_sessions (user_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_mobile_terminal_user_started
  ON mobile_terminal_sessions (user_id, started_at DESC);

CREATE OR REPLACE FUNCTION guard_mobile_terminal_sessions_no_delete() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mobile_terminal_sessions rows are immutable audit evidence and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_mobile_terminal_sessions_no_delete ON mobile_terminal_sessions;
CREATE TRIGGER trg_guard_mobile_terminal_sessions_no_delete
  BEFORE DELETE ON mobile_terminal_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_mobile_terminal_sessions_no_delete();

CREATE TABLE IF NOT EXISTS mobile_offline_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  client_draft_id text NOT NULL CHECK (char_length(client_draft_id) BETWEEN 4 AND 120),
  warehouse_id uuid REFERENCES warehouses(id),
  draft_kind text NOT NULL CHECK (draft_kind IN ('scan_note', 'receiving_intake', 'exception_report')),
  expected_revision int,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('committed', 'rejected_permission', 'conflict_needs_pc')),
  committed_entity_type text,
  committed_entity_id text,
  pc_handoff_url text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_draft_id)
);

CREATE INDEX IF NOT EXISTS idx_mobile_offline_drafts_user_synced
  ON mobile_offline_drafts (user_id, synced_at DESC);

CREATE OR REPLACE FUNCTION guard_mobile_offline_drafts_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'mobile_offline_drafts sync records are append-only audit evidence and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_mobile_offline_drafts_immutable ON mobile_offline_drafts;
CREATE TRIGGER trg_guard_mobile_offline_drafts_immutable
  BEFORE UPDATE OR DELETE ON mobile_offline_drafts
  FOR EACH ROW EXECUTE FUNCTION guard_mobile_offline_drafts_immutable();
