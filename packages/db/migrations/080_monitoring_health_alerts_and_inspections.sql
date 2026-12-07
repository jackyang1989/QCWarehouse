-- PKG-11 Wave 75 (TASK-237): 13-Domain Real Health Probes, Alert Dedup/Anti-Fake-Recovery,
-- External Alert Channels, Daily/Weekly/Monthly Periodic Ops Checks

CREATE TABLE IF NOT EXISTS monitoring_probe_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_key text NOT NULL CHECK (
    domain_key IN (
      'database',
      'object_storage',
      'payments',
      'email',
      'whatsapp',
      'ai_translation',
      'ocr',
      'logistics_tracking',
      'capture_devices',
      'worker_pools',
      'pdf_rendering',
      'temp_disk_runtime',
      'backup_recovery'
    )
  ),
  probe_kind text NOT NULL CHECK (probe_kind IN ('passive_metrics', 'active_safe_probe', 'external_heartbeat')),
  status text NOT NULL CHECK (status IN ('operational', 'degraded', 'unavailable', 'unknown', 'disabled')),
  latency_ms int CHECK (latency_ms IS NULL OR latency_ms >= 0),
  freshness_ttl_seconds int NOT NULL DEFAULT 300 CHECK (freshness_ttl_seconds BETWEEN 10 AND 86400),
  observed_at timestamptz NOT NULL DEFAULT now(),
  summary_en text NOT NULL,
  summary_zh text NOT NULL,
  error_code text,
  metrics_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  triggered_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_monitoring_probe_domain_obs
  ON monitoring_probe_snapshots (domain_key, observed_at DESC);

CREATE OR REPLACE FUNCTION guard_monitoring_probe_snapshots_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'monitoring_probe_snapshots is append-only audit evidence and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_monitoring_probe_snapshots_immutable ON monitoring_probe_snapshots;
CREATE TRIGGER trg_guard_monitoring_probe_snapshots_immutable
  BEFORE UPDATE OR DELETE ON monitoring_probe_snapshots
  FOR EACH ROW EXECUTE FUNCTION guard_monitoring_probe_snapshots_immutable();

CREATE TABLE IF NOT EXISTS monitoring_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedup_key text NOT NULL CHECK (char_length(dedup_key) BETWEEN 3 AND 160),
  domain_key text NOT NULL CHECK (
    domain_key IN (
      'database',
      'object_storage',
      'payments',
      'email',
      'whatsapp',
      'ai_translation',
      'ocr',
      'logistics_tracking',
      'capture_devices',
      'worker_pools',
      'pdf_rendering',
      'temp_disk_runtime',
      'backup_recovery'
    )
  ),
  severity text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  status text NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  alert_code text NOT NULL,
  title_en text NOT NULL,
  title_zh text NOT NULL,
  summary text NOT NULL,
  runbook_hint text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  occurrence_count int NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  assigned_to uuid REFERENCES users(id),
  acknowledged_by uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  ack_note text,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution_source text CHECK (resolution_source IS NULL OR resolution_source IN ('probe_recovery', 'operator_verified_recovery')),
  external_channel_status text NOT NULL DEFAULT 'not_configured' CHECK (
    external_channel_status IN ('not_configured', 'queued', 'delivered', 'failed')
  ),
  external_notified_at timestamptz,
  linked_entity_type text,
  linked_entity_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'resolved' OR (resolved_at IS NOT NULL AND resolution_source IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_monitoring_alerts_open_dedup
  ON monitoring_alerts (dedup_key)
  WHERE status IN ('open', 'acknowledged');

CREATE INDEX IF NOT EXISTS idx_monitoring_alerts_status_seen
  ON monitoring_alerts (status, severity, last_seen_at DESC);

CREATE OR REPLACE FUNCTION guard_monitoring_alerts_no_delete() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'monitoring_alerts rows are immutable audit evidence and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'resolved' THEN
    RAISE EXCEPTION 'Resolved monitoring alerts are immutable' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_monitoring_alerts_no_delete ON monitoring_alerts;
CREATE TRIGGER trg_guard_monitoring_alerts_no_delete
  BEFORE UPDATE OR DELETE ON monitoring_alerts
  FOR EACH ROW EXECUTE FUNCTION guard_monitoring_alerts_no_delete();

CREATE TABLE IF NOT EXISTS monitoring_alert_channels (
  channel_key text PRIMARY KEY CHECK (char_length(channel_key) BETWEEN 2 AND 80),
  channel_type text NOT NULL CHECK (channel_type IN ('webhook', 'email', 'pager')),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 2 AND 120),
  endpoint_masked text,
  endpoint_ciphertext bytea,
  enabled boolean NOT NULL DEFAULT false,
  min_severity text NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('info', 'warning', 'critical')),
  last_delivery_status text NOT NULL DEFAULT 'unconfigured' CHECK (
    last_delivery_status IN ('unconfigured', 'untested', 'delivered', 'failed')
  ),
  last_delivery_at timestamptz,
  last_error_code text,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO monitoring_alert_channels (channel_key, channel_type, display_name, enabled, last_delivery_status)
VALUES ('primary_ops_webhook', 'webhook', 'Primary External Ops Webhook', false, 'unconfigured')
ON CONFLICT (channel_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS ops_periodic_check_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_code text NOT NULL UNIQUE CHECK (char_length(run_code) BETWEEN 6 AND 64),
  cadence text NOT NULL CHECK (cadence IN ('daily', 'weekly', 'monthly')),
  status text NOT NULL CHECK (status IN ('passed', 'degraded', 'failed')),
  open_critical_alerts int NOT NULL DEFAULT 0 CHECK (open_critical_alerts >= 0),
  stale_domains_count int NOT NULL DEFAULT 0 CHECK (stale_domains_count >= 0),
  checks_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  executed_by uuid REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ops_periodic_check_cadence_created
  ON ops_periodic_check_runs (cadence, created_at DESC);

CREATE OR REPLACE FUNCTION guard_ops_periodic_check_runs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ops_periodic_check_runs is append-only operational evidence and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_ops_periodic_check_runs_immutable ON ops_periodic_check_runs;
CREATE TRIGGER trg_guard_ops_periodic_check_runs_immutable
  BEFORE UPDATE OR DELETE ON ops_periodic_check_runs
  FOR EACH ROW EXECUTE FUNCTION guard_ops_periodic_check_runs_immutable();
