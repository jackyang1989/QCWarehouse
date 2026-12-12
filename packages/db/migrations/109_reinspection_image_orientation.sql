-- Original raster orientation only. Older media keeps its original semantics;
-- a missing EXIF tag is not equivalent to a confirmed orientation of 1.
ALTER TABLE media_assets
  ADD COLUMN exif_orientation smallint
  CHECK (exif_orientation IS NULL OR exif_orientation BETWEEN 1 AND 8);
