import type { DB } from "../db";
import { guard } from "./common";
import { resolvePublishedMeasurementForProductType, type MeasurementPoint } from "./measurement-templates";

const pointCounts: Readonly<Record<string, number>> = { points_3: 3, points_5: 5, points_8: 8 };

export function isFixedMeasurementOption(option: unknown): option is string {
  return typeof option === "string" && Object.hasOwn(pointCounts, option);
}

export type PurchasedMeasurement = {
  option_code: string;
  template_version_id: string;
  reference?: { benchmark_id:string; snapshot_hash:string; values:Record<string,number> };
  points: Pick<MeasurementPoint,
    "point_id" | "name_en" | "name_zh" | "method_en" | "unit" | "requires_photo" | "retest_threshold" | "precision_decimals"
  >[];
};

export async function resolvePurchasedMeasurement(
  db: DB, productCode: string, optionCode: string, extraPoints: number,
): Promise<PurchasedMeasurement> {
  guard(Number.isInteger(extraPoints) && extraPoints >= 0 && extraPoints <= 50, "MEASUREMENT_SCOPE_UNAVAILABLE",
    "Enter a valid number of extra measurement points.", 422);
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

export function purchasedMeasurement(attributes: unknown, paidSnapshot?: unknown): PurchasedMeasurement | undefined {
  if (!attributes || typeof attributes !== "object") return undefined;
  if ("measurement_execution" in attributes && attributes.measurement_execution) {
    return attributes.measurement_execution as PurchasedMeasurement;
  }
  if (!("service_group_id" in attributes) || typeof attributes.service_group_id !== "string" ||
    !paidSnapshot || typeof paidSnapshot !== "object" || !("groups" in paidSnapshot) || !Array.isArray(paidSnapshot.groups)) return undefined;
  return paidSnapshot.groups.find(group => group?.group_id === attributes.service_group_id)?.measurement_execution;
}

export function frozenModuleCoverage(attributes: unknown, moduleCode: string): number | undefined {
  if (!attributes || typeof attributes !== "object" || !("module_coverages" in attributes) ||
    !Array.isArray(attributes.module_coverages)) return undefined;
  const item = attributes.module_coverages.find(coverage => coverage?.module_code === moduleCode);
  const quantity = item?.coverage_qty;
  return typeof quantity === "number" && Number.isSafeInteger(quantity) && quantity > 0 ? quantity : undefined;
}


export function numericMeasurement(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entry = value as { value?:unknown; measured?:unknown };
    for (const reading of [entry.value,entry.measured]) {
      if (typeof reading === "number" && Number.isFinite(reading)) return reading;
    }
  }
  return null;
}

export async function freezeMeasurementReference(db: DB, orgId: string, referenceId: string, scope: PurchasedMeasurement) {
  const row = (await db.query<{ id:string; archived_measurement_spec_hash:string; measurement_snapshot:Record<string,unknown> }>(
    `select b.id,b.archived_measurement_spec_hash,b.measurement_snapshot
       from golden_sample_benchmarks b join reference_samples r on r.id=b.reference_sample_id and r.org_id=b.org_id and r.item_id=b.item_id
       where r.id=$1 and r.org_id=$2 and b.state='active' and b.qa_approved_by is not null
         and b.sealed_at is not null and b.custody_receivable_settled
         and (r.archived_measurement_spec_hash is null or b.archived_measurement_spec_hash=r.archived_measurement_spec_hash)
       order by b.version desc limit 1`, [referenceId,orgId])).rows[0];
  guard(row,"MEASUREMENT_SCOPE_UNAVAILABLE","The confirmed sample lacks an approved archived measurement reference.",422);
  const values: Record<string,number> = {};
  for (const point of scope.points) {
    const value = numericMeasurement(row.measurement_snapshot[point.point_id]);
    guard(value !== null, "MEASUREMENT_SCOPE_UNAVAILABLE", "The confirmed sample lacks a purchased baseline measurement point.",422);
    values[point.point_id] = value;
  }
  return { benchmark_id:row.id,snapshot_hash:row.archived_measurement_spec_hash,values };
}
