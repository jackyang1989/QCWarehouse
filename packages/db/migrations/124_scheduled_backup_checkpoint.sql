-- Append-only migration: register scheduled backup schedule evaluator & dispatcher checkpoint
INSERT INTO scheduled_job_checkpoints (job_key, pool, description, interval_seconds, timezone)
VALUES (
  'controlled_backup_schedule',
  'scheduler',
  'Evaluate enabled backup policies, dispatch due controlled backup runner when configured, and emit honest overdue alerts',
  60,
  'Asia/Shanghai'
)
ON CONFLICT (job_key) DO NOTHING;
