-- A missing or conflicting accepted line is unknown, not a three-day promise.
-- Do not rewrite any historical batch terms or deadlines.
ALTER TABLE compiled_task_batches
  ALTER COLUMN batch_sla_days DROP DEFAULT,
  ALTER COLUMN batch_sla_days DROP NOT NULL;
