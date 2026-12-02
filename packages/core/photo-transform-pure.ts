export interface NormPoint {
  x: number;
  y: number;
}

export interface CropNormBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PhotoTransformSpec {
  rotation_deg: 0 | 90 | 180 | 270;
  crop_norm?: CropNormBox | null;
}

export function rotateNormPoint(pt: NormPoint, deg: 0 | 90 | 180 | 270): NormPoint {
  if (deg === 90) return { x: 1 - pt.y, y: pt.x };
  if (deg === 180) return { x: 1 - pt.x, y: 1 - pt.y };
  if (deg === 270) return { x: pt.y, y: 1 - pt.x };
  return { x: pt.x, y: pt.y };
}

export function inverseRotateNormPoint(pt: NormPoint, deg: 0 | 90 | 180 | 270): NormPoint {
  if (deg === 90) return { x: pt.y, y: 1 - pt.x };
  if (deg === 180) return { x: 1 - pt.x, y: 1 - pt.y };
  if (deg === 270) return { x: 1 - pt.y, y: pt.x };
  return { x: pt.x, y: pt.y };
}

/** Map a normalized point `[0, 1]` on the EXIF-oriented original into the rendered (rotated + cropped) frame. */
export function transformOriginalNormToRendered(pt: NormPoint, transform: PhotoTransformSpec): NormPoint {
  const rotPt = rotateNormPoint(pt, transform.rotation_deg);
  const crop = transform.crop_norm;
  if (!crop) return rotPt;
  return {
    x: (rotPt.x - crop.x) / crop.w,
    y: (rotPt.y - crop.y) / crop.h,
  };
}

/** Inverse mapping from a normalized point `[0, 1]` in the rendered frame back to the EXIF-oriented original frame. */
export function transformRenderedNormToOriginal(pt: NormPoint, transform: PhotoTransformSpec): NormPoint {
  const crop = transform.crop_norm;
  const rotPt = crop
    ? { x: crop.x + pt.x * crop.w, y: crop.y + pt.y * crop.h }
    : { x: pt.x, y: pt.y };
  return inverseRotateNormPoint(rotPt, transform.rotation_deg);
}
