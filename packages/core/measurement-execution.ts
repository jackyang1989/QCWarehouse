import { z } from "zod";
import type { DB } from "../db";
import { guard } from "./common";
import { convertMeasurementUnit } from "./measurement-units";
import type { MeasurementPoint } from "./measurement-templates";

const pointCounts: Readonly<Record<string, number>> = { points_3: 3, points_5: 5, points_8: 8 };

export function isFixedMeasurementOption(option: unknown): option is string {
  return typeof option === "string" && Object.hasOwn(pointCounts, option);
}

export const measurementSelectionSchema = z.object({
  mode: z.enum(["specified", "all"]),
  template_version_id: z.string().uuid(),
  point_ids: z.array(z.string().regex(/^[a-z0-9_]{2,64}$/)).min(1).max(58),
}).strict();

export type MeasurementSelection = z.infer<typeof measurementSelectionSchema>;

export function parseMeasurementSelection(value: unknown): MeasurementSelection | undefined {
  if (value === undefined) return undefined;
  const parsed = measurementSelectionSchema.safeParse(value);
  guard(parsed.success && new Set(parsed.data.point_ids).size === parsed.data.point_ids.length,
    "MEASUREMENT_SCOPE_UNAVAILABLE", "Choose distinct points from the published measurement template.", 422);
  return parsed.data;
}

export function eligibleMeasurementPoints(points: MeasurementPoint[]) {
  return points.filter(point => point.report_visible && point.value_type === "numeric");
}

export type PurchasedMeasurement = {
  option_code: string;
  template_version_id: string;
  selection_mode?: MeasurementSelection["mode"];
  reference?: {
    benchmark_id: string;
    snapshot_hash: string;
    values: Record<string, number>;
    points?: Record<string, ArchivedMeasurement>;
  };
  points: Pick<MeasurementPoint,
    "point_id" | "name_en" | "name_zh" | "method_en" | "unit" | "requires_photo" | "retest_threshold" | "precision_decimals"
  >[];
};

export async function resolvePurchasedMeasurement(
  db: DB, productCode: string, optionCode: string, extraPoints: number, requestedSelection?: unknown,
): Promise<PurchasedMeasurement> {
  guard(Number.isInteger(extraPoints) && extraPoints >= 0 && extraPoints <= 50, "MEASUREMENT_SCOPE_UNAVAILABLE",
    "Enter a valid number of extra measurement points.", 422);
  const baseCount = pointCounts[optionCode];
  guard(Number.isInteger(baseCount), "MEASUREMENT_SCOPE_UNAVAILABLE",
    "This measurement option needs an approved executable point list.", 422);
  const { resolvePublishedMeasurementForProductType } = await import("./measurement-templates");
  const template = await resolvePublishedMeasurementForProductType(db, productCode, null, false);
  const points = eligibleMeasurementPoints(template?.points ?? []);
  const byId = new Map(points.map(point => [point.point_id, point]));
  guard(template && "measurement_template_version_id" in template && byId.size === points.length,
    "MEASUREMENT_SCOPE_UNAVAILABLE", "This product requires one unambiguous published measurement template.", 422);
  const count = baseCount + extraPoints;
  const selection = parseMeasurementSelection(requestedSelection);
  if (selection) {
    guard(selection.template_version_id === template.measurement_template_version_id &&
      selection.point_ids.length === count && selection.point_ids.every(id => byId.has(id)) &&
      (selection.mode !== "all" || count === points.length),
      "MEASUREMENT_SCOPE_UNAVAILABLE", "Review the current points and select a matching tier and extra points.", 422);
  }
  // Preserve the original fixed-pack contract, but do not substitute a prefix for named points.
  const selected = selection ? selection.point_ids.map(id => byId.get(id)!) : points.slice(0, count);
  guard(selected.length === count && selected.every(point => point.method_en?.trim() && point.method_en.length <= 200), "MEASUREMENT_SCOPE_UNAVAILABLE",
    "The published measurement template does not provide enough applicable points for this option.", 422);
  return {
    option_code: optionCode,
    ...(selection ? { selection_mode: selection.mode } : {}),
    template_version_id: template.measurement_template_version_id,
    points: selected.map(({ point_id, name_en, name_zh, method_en, unit, requires_photo, retest_threshold, precision_decimals }) =>
      ({ point_id, name_en, name_zh, method_en, unit, requires_photo, retest_threshold, precision_decimals })),
  };
}

export function purchasedMeasurement(attributes: unknown, paidSnapshot?: unknown): PurchasedMeasurement | undefined {
  if (!attributes || typeof attributes !== "object") return undefined;
  if ("paid_scope_blocked" in attributes && Array.isArray(attributes.paid_scope_blocked) && attributes.paid_scope_blocked.includes("M02")) return undefined;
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

type ArchivedMeasurement = {
  value: number;
  unit: string | null;
  method_en: string | null;
  tolerance_plus: number | null;
  tolerance_minus: number | null;
  invalid_tolerance?: boolean;
};

function textOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// Only sealed, point-local metadata can establish the old units/method/tolerances.
// Never borrow the current template defaults or infer units from a key suffix.
function archivedMeasurement(raw: unknown): ArchivedMeasurement | null {
  const value = numericMeasurement(raw);
  if (value === null) return null;
  const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const unit = textOrNull(entry.unit);
  const method = textOrNull(entry.method_en) ?? textOrNull(entry.method);
  const tolerance = entry.tolerance;
  const pair = tolerance && typeof tolerance === "object" ? tolerance as Record<string, unknown> : {};
  const symmetric = typeof tolerance === "number" ? tolerance : undefined;
  const upper = entry.tolerance_plus ?? pair.plus ?? symmetric;
  const lower = entry.tolerance_minus ?? pair.minus ?? symmetric;
  const validTolerance = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const invalid = entry.invalid_tolerance === true || (pair.unit != null && pair.unit !== unit) ||
    ((upper != null || lower != null || tolerance != null) && !(validTolerance(upper) && validTolerance(lower)));
  return {
    value, unit, method_en: method,
    tolerance_plus: validTolerance(upper) ? upper : null,
    tolerance_minus: validTolerance(lower) ? lower : null,
    ...(invalid ? { invalid_tolerance: true } : {}),
  };
}

type ComparisonStatus = "within_tolerance" | "outside_tolerance" | "comparable" | "review_required";
export type BenchmarkComparison = {
  original_baseline_value: number | null;
  baseline_unit: string | null;
  baseline_method: string | null;
  baseline_value: number | null;
  actual_value: number | null;
  unit: string | null;
  delta: number | null;
  tolerance_plus: number | null;
  tolerance_minus: number | null;
  comparison_status: ComparisonStatus;
  review_reason?: "measurement_missing" | "unit_unverified" | "method_unverified" | "tolerance_unverified";
};

export function evaluateBenchmarkMeasurement(input: {
  baseline: unknown; actual: unknown; actualUnit?: string | null; actualMethod?: string | null;
}): BenchmarkComparison {
  const base = archivedMeasurement(input.baseline);
  const actual = numericMeasurement(input.actual);
  const unit = textOrNull(input.actualUnit);
  const result: BenchmarkComparison = {
    original_baseline_value: base?.value ?? null, baseline_unit: base?.unit ?? null, baseline_method: base?.method_en ?? null,
    baseline_value: null, actual_value: actual, unit, delta: null, tolerance_plus: null, tolerance_minus: null,
    comparison_status: "review_required",
  };
  if (!base) return { ...result, review_reason: "measurement_missing" };
  const knownLength = /^(?:mm|cm|m|in|inch|inches|"|millimeters?|centimeters?|meters?)$/i;
  if (!unit || !base.unit || !knownLength.test(unit) || !knownLength.test(base.unit)) {
    return { ...result, review_reason: "unit_unverified" };
  }
  const normalizeMethod = (method: string | null) => method?.trim().toLowerCase().replace(/\s+/g, " ");
  if (!base.method_en || normalizeMethod(base.method_en) !== normalizeMethod(textOrNull(input.actualMethod))) {
    return { ...result, review_reason: "method_unverified" };
  }
  if (base.invalid_tolerance) return { ...result, review_reason: "tolerance_unverified" };
  const convert = (v: number) => convertMeasurementUnit(v, base.unit, unit);
  const target = convert(base.value);
  const plus = base.tolerance_plus === null ? null : convert(base.tolerance_plus);
  const minus = base.tolerance_minus === null ? null : convert(base.tolerance_minus);
  if (actual === null) {
    return { ...result, baseline_value: target, tolerance_plus: plus, tolerance_minus: minus, review_reason: "measurement_missing" };
  }
  const delta = Math.round((actual - target) * 10000) / 10000;
  if (![target, delta, plus ?? 0, minus ?? 0].every(Number.isFinite)) return { ...result, review_reason: "measurement_missing" };
  return {
    ...result, baseline_value: target, delta, tolerance_plus: plus, tolerance_minus: minus,
    comparison_status: plus === null || minus === null ? "comparable" :
      delta >= -minus && delta <= plus ? "within_tolerance" : "outside_tolerance",
  };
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
  const points: Record<string, ArchivedMeasurement> = {};
  for (const point of scope.points) {
    const raw = row.measurement_snapshot[point.point_id];
    const archived = archivedMeasurement(raw);
    guard(archived !== null, "MEASUREMENT_SCOPE_UNAVAILABLE", "The confirmed sample lacks a purchased baseline measurement point.",422);
    values[point.point_id] = archived.value;
    if (typeof raw === "object") points[point.point_id] = archived;
  }
  return { benchmark_id:row.id, snapshot_hash:row.archived_measurement_spec_hash, values,
    ...(Object.keys(points).length ? { points } : {}) };
}
