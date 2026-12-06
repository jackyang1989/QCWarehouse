-- PKG-11 Wave 73 (TASK-238): Multi-Pool Worker Runtime, Fenced Leases, Heartbeats, Reliable Scheduler & Execution Audit Logs

ALTER TABLE outbox_events
  ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS finished_at timestamptz,
  ADD COLUMN IF NOT EXISTS duration_ms int CHECK (duration_ms IS NULL OR duration_ms >= 0),
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS reconciled_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS reconciled_at timestamptz,
  ADD COLUMN IF NOT EXISTS reconcile_note text,
  ADD COLUMN IF NOT EXISTS external_request_id text;

CREATE INDEX IF NOT EXISTS outbox_events_pool_sched_idx
  ON outbox_events (pool, next_attempt_at, id)
  WHERE processed_at IS NULL AND cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS outbox_events_lease_active_idx
  ON outbox_events (pool, lease_expires_at)
  WHERE processed_at IS NULL AND cancelled_at IS NULL AND lease_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id text PRIMARY KEY,
  pool text NOT NULL CHECK (pool IN (
    'payment_settlement',
    'delivery_notification',
    'report_render',
    'media_processing',
    'translation_batch',
    'scheduler'
  )),
  status text NOT NULL CHECK (status IN ('running', 'draining', 'degraded', 'stopped')),
  pid int NOT NULL CHECK (pid >= 0),
  active_jobs int NOT NULL DEFAULT 0 CHECK (active_jobs >= 0),
  max_concurrency int NOT NULL CHECK (max_concurrency > 0),
  last_job_id text,
  rss_mb numeric(10, 2) NOT NULL DEFAULT 0,
  heap_used_mb numeric(10, 2) NOT NULL DEFAULT 0,
  event_loop_lag_ms numeric(10, 2) NOT NULL DEFAULT 0,
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scheduled_job_checkpoints (
  job_key text PRIMARY KEY,
  pool text NOT NULL CHECK (pool IN (
    'payment_settlement',
    'delivery_notification',
    'report_render',
    'media_processing',
    'translation_batch',
    'scheduler'
  )),
  description text NOT NULL,
  interval_seconds int NOT NULL CHECK (interval_seconds >= 10),
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  paused boolean NOT NULL DEFAULT false,
  pause_reason text,
  paused_by uuid REFERENCES users(id),
  paused_at timestamptz,
  lease_owner text,
  lease_token text,
  lease_expires_at timestamptz,
  last_run_started_at timestamptz,
  last_run_finished_at timestamptz,
  last_status text NOT NULL DEFAULT 'never_run' CHECK (
    last_status IN ('never_run', 'running', 'ok', 'degraded', 'failed', 'skipped_paused')
  ),
  last_error text,
  last_duration_ms int CHECK (last_duration_ms IS NULL OR last_duration_ms >= 0),
  last_affected_count int NOT NULL DEFAULT 0,
  missed_runs_detected int NOT NULL DEFAULT 0,
  consecutive_failures int NOT NULL DEFAULT 0,
  next_due_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO scheduled_job_checkpoints (job_key, pool, description, interval_seconds, timezone)
VALUES
  ('checkout_expiration', 'payment_settlement', 'Expire overdue payment checkout sessions safely', 60, 'Asia/Shanghai'),
  ('stripe_settlement', 'payment_settlement', 'Reconcile settled Stripe balance transactions', 300, 'Asia/Shanghai'),
  ('tracking_subscribe', 'delivery_notification', 'Subscribe outbound/inbound waybills to Kuaidi100', 60, 'Asia/Shanghai'),
  ('tracking_sync', 'delivery_notification', 'Poll due domestic carrier tracking trajectories', 120, 'Asia/Shanghai'),
  ('stale_media_cleanup', 'media_processing', 'Clean stale uncommitted media asset uploads', 300, 'Asia/Shanghai'),
  ('expired_upload_cleanup', 'media_processing', 'Clean expired unfinished capture evidence chunks', 300, 'Asia/Shanghai'),
  ('expired_ocr_cleanup', 'media_processing', 'Purge expired temporary OCR extract jobs', 300, 'Asia/Shanghai'),
  ('ordinary_storage_cycle', 'payment_settlement', 'Accrue daily ordinary storage charges and queue expiry notices', 3600, 'Asia/Shanghai'),
  ('golden_custody_sweep', 'payment_settlement', 'Sweep expired golden sample custody contracts and queue notices', 3600, 'Asia/Shanghai'),
  ('scheduled_campaigns', 'delivery_notification', 'Dispatch due scheduled customer notification campaigns', 60, 'Asia/Shanghai')
ON CONFLICT (job_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS worker_execution_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_event_id bigint REFERENCES outbox_events(id),
  scheduled_job_key text REFERENCES scheduled_job_checkpoints(job_key),
  pool text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'leased',
    'lease_reclaimed',
    'completed',
    'retry_scheduled',
    'dead_lettered',
    'unknown_outcome_marked',
    'unknown_outcome_reconciled',
    'operator_retried',
    'operator_cancelled',
    'schedule_executed',
    'schedule_catchup',
    'schedule_paused',
    'schedule_resumed'
  )),
  worker_id text,
  lease_token text,
  actor_id uuid REFERENCES users(id),
  error_code text,
  duration_ms int,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_worker_exec_audit_outbox_created
  ON worker_execution_audit_logs (outbox_event_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_worker_exec_audit_sched_created
  ON worker_execution_audit_logs (scheduled_job_key, created_at DESC);

CREATE OR REPLACE FUNCTION guard_worker_execution_audit_logs() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Worker execution audit logs are strictly append-only' USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_worker_execution_audit_logs ON worker_execution_audit_logs;
CREATE TRIGGER trg_guard_worker_execution_audit_logs
  BEFORE UPDATE OR DELETE ON worker_execution_audit_logs
  FOR EACH ROW EXECUTE FUNCTION guard_worker_execution_audit_logs();
