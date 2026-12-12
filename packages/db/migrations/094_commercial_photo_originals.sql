ALTER TABLE media_assets
  DROP CONSTRAINT media_assets_kind_check,
  ADD CONSTRAINT media_assets_kind_check CHECK (
    kind IN ('intake_outer','intake_open','shot','defect','attachment','label_photo','dispatch','commercial_photo')
  ),
  ADD CONSTRAINT media_assets_commercial_photo_scope_check CHECK (
    kind <> 'commercial_photo' OR (
      task_id IS NOT NULL AND item_id IS NOT NULL AND component = 'main' AND component IS NOT NULL
      AND point_code IS NULL AND result_id IS NULL AND mime LIKE 'image/%'
      AND (shot_code IS NULL OR shot_code ~ '^m09_[1-9][0-9]*$')
    )
  );

CREATE UNIQUE INDEX media_assets_commercial_photo_slot_idx
  ON media_assets(task_id,shot_code) WHERE kind='commercial_photo' AND shot_code IS NOT NULL;
