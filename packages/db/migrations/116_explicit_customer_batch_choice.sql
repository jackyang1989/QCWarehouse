-- Defaults and updated_by also come from payment, parcel registration and notes.
-- Existing rows intentionally have no evidence of an explicit customer decision.
ALTER TABLE order_send_items_configs
  ADD COLUMN batch_choice_at timestamptz,
  ADD COLUMN batch_choice_by uuid REFERENCES users(id),
  ADD COLUMN batch_choice_revision integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT order_send_items_batch_choice_complete CHECK (
    -- A restrictive legacy update can withdraw an opt-in without signing a new choice.
    (batch_choice_at IS NULL AND batch_choice_by IS NULL AND batch_choice_revision >= 0)
    OR (
      batch_choice_at IS NOT NULL AND isfinite(batch_choice_at) AND batch_choice_by IS NOT NULL
      AND batch_choice_revision > 0
      AND allow_partial_batch_inspection = (batch_delivery_mode = 'independent_first')
    )
  );
