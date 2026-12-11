ALTER TABLE ops_periodic_check_runs ADD COLUMN scheduled_period_start date;

CREATE UNIQUE INDEX uq_ops_periodic_check_scheduled_period
  ON ops_periodic_check_runs (cadence, scheduled_period_start)
  WHERE scheduled_period_start IS NOT NULL;

ALTER TABLE monitoring_alerts
  DROP CONSTRAINT monitoring_alerts_external_channel_status_check,
  ADD CONSTRAINT monitoring_alerts_external_channel_status_check CHECK (
    external_channel_status IN ('not_configured', 'queued', 'dispatching', 'delivered', 'failed', 'unknown')
  ),
  ADD COLUMN external_dispatch_started_at timestamptz,
  ADD COLUMN external_dispatch_attempts int NOT NULL DEFAULT 0 CHECK (external_dispatch_attempts >= 0);

INSERT INTO scheduled_job_checkpoints (job_key, pool, description, interval_seconds, timezone) VALUES
  ('monitoring_probe_sweep', 'scheduler', 'Collect fresh health observations and open operational alerts', 180, 'Asia/Shanghai'),
  ('monitoring_daily_check', 'scheduler', 'Run the daily operational inspection', 86400, 'Asia/Shanghai'),
  ('monitoring_weekly_check', 'scheduler', 'Run the weekly operational inspection', 604800, 'Asia/Shanghai'),
  ('monitoring_monthly_check', 'scheduler', 'Run the monthly operational inspection', 2592000, 'Asia/Shanghai'),
  ('monitoring_alert_dispatch', 'scheduler', 'Deliver pending operational alerts to configured channels', 60, 'Asia/Shanghai');
