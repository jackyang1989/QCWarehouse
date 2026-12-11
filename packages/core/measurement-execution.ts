import type { DB } from "../db";
import { guard } from "./common";
import { resolvePublishedMeasurementForProductType, type MeasurementPoint } from "./measurement-templates";

const pointCounts: Record<string, number> = { points_3: 3, points_5: 5, points_8: 8 };

export type PurchasedMeasurement = {
  option_code: string;
  template_version_id: string;
  points: Pick<MeasurementPoint,
    "point_id" | "name_en" | "name_zh" | "method_en" | "unit" | "requires_photo" | "retest_threshold" | "precision_decimals"
  >[];
};

export async function resolvePurchasedMeasurement(
  db: DB, productCode: string, optionCode: string, extraPoints: number,
): Promise<PurchasedMeasurement> {
  const baseCount = pointCounts[optionCode];
  guard(Number.isInteger(baseCount), "MEASUREMENT_SCOPE_UNAVAILABLE",
    "This measurement option needs an approved executable point list.", 422);
  const template = await resolvePublishedMeasurementForProductType(db, productCode, null, false);
  const points = (template?.points ?? []).filter(point => point.report_visible && point.value_type === "numeric");
  const count = baseCount + extraPoints;
  const selected = points.slice(0, count);
  guard(template && "measurement_template_version_id" in template &&
    selected.length === count && selected.every(point => point.method_en.length <= 200), "MEASUREMENT_SCOPE_UNAVAILABLE",
    "The published measurement template does not provide enough applicable points for this option.", 422);
  return {
    option_code: optionCode,
    template_version_id: template.measurement_template_version_id,
    points: selected.map(({ point_id, name_en, name_zh, method_en, unit, requires_photo, retest_threshold, precision_decimals }) =>
      ({ point_id, name_en, name_zh, method_en, unit, requires_photo, retest_threshold, precision_decimals })),
  };
}

export function purchasedMeasurement(attributes: unknown): PurchasedMeasurement | undefined {
  return attributes && typeof attributes === "object" && "measurement_execution" in attributes
    ? attributes.measurement_execution as PurchasedMeasurement
    : undefined;
}
