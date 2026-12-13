-- The legacy timestamp sometimes meant "first batch queued." Preserve it,
-- and store the separately evidenced receipt of all commissioned positions.
ALTER TABLE orders ADD COLUMN sampled_receipt_verified_at timestamptz;

CREATE FUNCTION freeze_sampled_order_receipt_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.sampled_receipt_verified_at IS NOT NULL
     AND NEW.sampled_receipt_verified_at IS DISTINCT FROM OLD.sampled_receipt_verified_at THEN
    RAISE EXCEPTION 'sampled order receipt evidence is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sampled_order_receipt_evidence_immutable
  BEFORE UPDATE OF sampled_receipt_verified_at ON orders
  FOR EACH ROW EXECUTE FUNCTION freeze_sampled_order_receipt_evidence();
