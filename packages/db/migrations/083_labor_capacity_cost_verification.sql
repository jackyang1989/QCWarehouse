-- PKG-8 Wave 78 (TASK-199B · E514–E516): Real Labor, Dynamic Load & Cost Verification Engine
-- (§10, §11, §31, §43, §82, §89, PAGE-M36, RUX08, R06, AT-53, T31, T118)
-- Strictly separates isolated_benchmark from real_physical_trial so software fixtures can never
-- fabricate real physical warehouse trials or bypass TASK-197B commercial approval.

CREATE TABLE IF NOT EXISTS labor_verification_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_code text NOT NULL UNIQUE CHECK (campaign_code ~ '^[A-Z0-9_-]{4,64}$'),
  title_zh text NOT NULL,
  title_en text NOT NULL,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  evidence_mode text NOT NULL CHECK (evidence_mode IN ('isolated_benchmark', 'real_physical_trial')),
  target_sample_size int NOT NULL DEFAULT 10 CHECK (target_sample_size >= 1 AND target_sample_size <= 10000),
  min_samples_per_activity int NOT NULL DEFAULT 3 CHECK (min_samples_per_activity >= 1 AND min_samples_per_activity <= 1000),
  required_activities text[] NOT NULL DEFAULT ARRAY[
    'garment_prep',
    'photo_capture',
    'file_upload',
    'remeasurement',
    'qa_review',
    'repack_putaway',
    'outbound_prep'
  ]::text[],
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('draft', 'running', 'completed', 'superseded')),
  readiness_verdict text NOT NULL DEFAULT 'PENDING_REAL_WAREHOUSE_TRIALS' CHECK (
    readiness_verdict IN ('PENDING_REAL_WAREHOUSE_TRIALS', 'READY_FOR_197B_BUSINESS_REVIEW', 'DRIFT_ALERT')
  ),
  commercial_approval_owner text NOT NULL DEFAULT 'TASK-197B' CHECK (commercial_approval_owner = 'TASK-197B'),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Anti-fabrication DB invariant: isolated_benchmark can NEVER claim READY_FOR_197B_BUSINESS_REVIEW!
  CONSTRAINT chk_labor_verif_campaign_no_fake_ready CHECK (
    evidence_mode = 'real_physical_trial' OR readiness_verdict <> 'READY_FOR_197B_BUSINESS_REVIEW'
  )
);

CREATE INDEX IF NOT EXISTS idx_labor_verif_campaigns_wh_created
  ON labor_verification_campaigns (warehouse_id, created_at DESC);

CREATE TABLE IF NOT EXISTS labor_verification_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES labor_verification_campaigns(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  labor_time_event_id uuid REFERENCES labor_time_events(id),
  activity_code text NOT NULL CHECK (activity_code IN (
    'order_prep',
    'parcel_intake',
    'unbox_count',
    'sku_label',
    'garment_prep',
    'visual_inspect',
    'module_inspect',
    'measurement_point',
    'remeasurement',
    'photo_capture',
    'photo_retake',
    'video_capture',
    'video_retake',
    'file_upload',
    'transcode_process',
    'upload_retry',
    'exception_log',
    'qa_review',
    'qa_rework',
    'report_compile',
    'repack_putaway',
    'outbound_prep',
    'support'
  )),
  complexity_code text NOT NULL DEFAULT 'L2' CHECK (complexity_code IN ('ALL', 'L1', 'L2', 'L3', 'L4', 'L5')),
  provenance text NOT NULL CHECK (provenance IN ('simulated_software', 'measured_system', 'measured_field')),
  active_labor_seconds int NOT NULL CHECK (active_labor_seconds >= 0),
  non_parallel_wait_seconds int NOT NULL DEFAULT 0 CHECK (non_parallel_wait_seconds >= 0),
  background_system_seconds int NOT NULL DEFAULT 0 CHECK (background_system_seconds >= 0),
  total_lead_seconds int NOT NULL CHECK (
    total_lead_seconds >= active_labor_seconds + non_parallel_wait_seconds
  ),
  is_rework boolean NOT NULL DEFAULT false,
  transfer_blocked boolean NOT NULL DEFAULT false,
  device_id uuid REFERENCES warehouse_devices(id),
  workstation_id uuid REFERENCES workstations(id),
  physical_sample_ref text,
  operator_id uuid NOT NULL REFERENCES users(id),
  recorded_by uuid NOT NULL REFERENCES users(id),
  note text,
  observed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Real field trial provenance requires real physical sample reference & approved device or workstation
  CONSTRAINT chk_labor_verif_field_evidence CHECK (
    provenance <> 'measured_field'
    OR (
      physical_sample_ref IS NOT NULL
      AND char_length(trim(physical_sample_ref)) >= 3
      AND (device_id IS NOT NULL OR workstation_id IS NOT NULL)
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_labor_verif_obs_campaign_event
  ON labor_verification_observations (campaign_id, labor_time_event_id)
  WHERE labor_time_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_labor_verif_obs_campaign_act
  ON labor_verification_observations (campaign_id, activity_code, complexity_code);

CREATE OR REPLACE FUNCTION guard_labor_verification_observations_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'labor_verification_observations rows are append-only verification evidence and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_labor_verification_observations_immutable ON labor_verification_observations;
CREATE TRIGGER trg_guard_labor_verification_observations_immutable
  BEFORE UPDATE OR DELETE ON labor_verification_observations
  FOR EACH ROW EXECUTE FUNCTION guard_labor_verification_observations_immutable();

CREATE TABLE IF NOT EXISTS labor_verification_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES labor_verification_campaigns(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  snapshot_seq int NOT NULL CHECK (snapshot_seq >= 1),
  total_observations int NOT NULL CHECK (total_observations >= 0),
  field_observations int NOT NULL CHECK (field_observations >= 0),
  readiness_verdict text NOT NULL CHECK (
    readiness_verdict IN ('PENDING_REAL_WAREHOUSE_TRIALS', 'READY_FOR_197B_BUSINESS_REVIEW', 'DRIFT_ALERT')
  ),
  bucket_percentiles_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  activity_breakdown_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  baseline_comparison_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  capacity_sla_comparison_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_variance_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  unverified_gaps_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  computed_by uuid NOT NULL REFERENCES users(id),
  computed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, snapshot_seq)
);

CREATE INDEX IF NOT EXISTS idx_labor_verif_snapshots_campaign_seq
  ON labor_verification_snapshots (campaign_id, snapshot_seq DESC);

CREATE OR REPLACE FUNCTION guard_labor_verification_snapshots_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'labor_verification_snapshots rows are immutable verification records and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_labor_verification_snapshots_immutable ON labor_verification_snapshots;
CREATE TRIGGER trg_guard_labor_verification_snapshots_immutable
  BEFORE UPDATE OR DELETE ON labor_verification_snapshots
  FOR EACH ROW EXECUTE FUNCTION guard_labor_verification_snapshots_immutable();
