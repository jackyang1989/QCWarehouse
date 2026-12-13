-- Older batch deadlines were not necessarily tied to a verified start.
-- Preserve them byte for byte; only the new verified scheduling path fills
-- the start fact for new batches. Unresolved timing remains NULL.
ALTER TABLE compiled_task_batches ADD COLUMN batch_sla_started_at timestamptz;

-- These are the real last delivery gates, not outer scans or the latest
-- unrelated edit to the order or parcel. Leave older rows untouched.
ALTER TABLE packages ADD COLUMN contents_mapped_at timestamptz;
ALTER TABLE order_send_items_configs ADD COLUMN tracking_pending_resolved_at timestamptz;

ALTER TABLE compiled_task_batches ADD CONSTRAINT batch_sla_verified_start_order
 CHECK (batch_sla_started_at IS NULL OR
   (isfinite(batch_sla_started_at) AND
    (batch_sla_due_at IS NULL OR batch_sla_due_at >= batch_sla_started_at)));

CREATE FUNCTION freeze_verified_batch_sla_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.batch_sla_started_at IS NOT NULL
     AND NEW.batch_sla_started_at IS DISTINCT FROM OLD.batch_sla_started_at THEN
    RAISE EXCEPTION 'verified batch SLA start is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER verified_batch_sla_start_immutable
  BEFORE UPDATE OF batch_sla_started_at ON compiled_task_batches
  FOR EACH ROW EXECUTE FUNCTION freeze_verified_batch_sla_start();
