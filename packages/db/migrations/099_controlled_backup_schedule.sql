-- TASK-236: authenticated archive envelopes and replay-safe, local-time schedule slots.
-- Existing manifests are not re-labelled or rewritten. No expiry destroys archive data.
ALTER TABLE backup_runs ADD COLUMN schedule_slot text,
    ADD COLUMN execution_format text CHECK (execution_format = 'aes256gcm-v1'),
    ADD CONSTRAINT scheduled_execution_slot CHECK (schedule_slot IS NULL OR
      (trigger_kind = 'scheduled' AND execution_format IS NOT NULL AND policy_key IS NOT NULL));
CREATE UNIQUE INDEX uq_backup_schedule_slot ON backup_runs(policy_key, schedule_slot) WHERE schedule_slot IS NOT NULL;

CREATE FUNCTION protect_backup_execution_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.schedule_slot IS DISTINCT FROM OLD.schedule_slot OR
     (NEW.execution_format IS DISTINCT FROM OLD.execution_format AND NOT
       (OLD.status = 'queued' AND OLD.execution_format IS NULL AND NEW.execution_format IS NOT NULL)) THEN
    RAISE EXCEPTION 'Backup execution identity cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_backup_execution_identity BEFORE UPDATE ON backup_runs
  FOR EACH ROW EXECUTE FUNCTION protect_backup_execution_identity();

-- Protect the latest trusted archive per day and ISO week, in the policy's timezone.
-- Releases outside the retention windows are candidates for *review*, not deletion:
-- a legal hold or irreversible expiry needs a separate approved disposal procedure.
CREATE VIEW backup_retention_review AS
  WITH verified AS (
    SELECT b.id, b.policy_key, b.finished_at,
      timezone(p.timezone, (b.manifest_json->>'archived_at')::timestamptz) AS local_time,
      p.retention_daily_count, p.retention_weekly_count
    FROM backup_runs b JOIN backup_policies p ON p.policy_key = b.policy_key
    JOIN trusted_restore_verifications v ON v.backup_run_id = b.id
    WHERE b.schedule_slot IS NOT NULL
  ), ranked AS (
    SELECT *,
      dense_rank() OVER (PARTITION BY policy_key ORDER BY local_time::date DESC) AS day_rank,
      dense_rank() OVER (PARTITION BY policy_key ORDER BY date_trunc('week', local_time) DESC) AS week_rank,
      row_number() OVER (PARTITION BY policy_key, local_time::date ORDER BY finished_at DESC, id) AS day_number,
      row_number() OVER (PARTITION BY policy_key, date_trunc('week', local_time) ORDER BY finished_at DESC, id) AS week_number
    FROM verified
  )
  SELECT id AS backup_run_id, day_number = 1 AND day_rank <= retention_daily_count AS keep_daily,
    week_number = 1 AND week_rank <= retention_weekly_count AS keep_weekly,
    CASE WHEN day_number = 1 AND day_rank <= retention_daily_count THEN 'keep_daily'
         WHEN week_number = 1 AND week_rank <= retention_weekly_count THEN 'keep_weekly'
         ELSE 'review_before_expiry' END AS disposition
  FROM ranked;
