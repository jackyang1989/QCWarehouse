import { guard } from "./common";

export function normalizeMeasurementUnit(unit: string | null | undefined): {
  group: "length" | "mass" | "count" | "percent";
  factorToBase: number;
  canonical: string;
} | null {
  if (!unit) return null;
  const u = unit.trim().toLowerCase();
  if (u === "mm" || u === "millimeter" || u === "millimeters") return { group: "length", factorToBase: 0.1, canonical: "mm" };
  if (u === "cm" || u === "centimeter" || u === "centimeters") return { group: "length", factorToBase: 1, canonical: "cm" };
  if (u === "m" || u === "meter" || u === "meters") return { group: "length", factorToBase: 100, canonical: "m" };
  if (u === "in" || u === "inch" || u === "inches" || u === "\"") return { group: "length", factorToBase: 2.54, canonical: "in" };
  if (u === "g" || u === "gram" || u === "grams") return { group: "mass", factorToBase: 1, canonical: "g" };
  if (u === "kg" || u === "kilogram" || u === "kilograms") return { group: "mass", factorToBase: 1000, canonical: "kg" };
  if (u === "oz" || u === "ounce" || u === "ounces") return { group: "mass", factorToBase: 28.349523125, canonical: "oz" };
  if (u === "lb" || u === "lbs" || u === "pound" || u === "pounds") return { group: "mass", factorToBase: 453.59237, canonical: "lb" };
  if (u === "%" || u === "pct" || u === "percent") return { group: "percent", factorToBase: 1, canonical: "%" };
  if (u === "pcs" || u === "pc" || u === "piece" || u === "pieces" || u === "count") return { group: "count", factorToBase: 1, canonical: "pcs" };
  return null;
}

export function convertMeasurementUnit(
  value: number,
  fromUnit: string | null | undefined,
  toUnit: string | null | undefined,
): number {
  const fromClean = fromUnit?.trim() || null;
  const toClean = toUnit?.trim() || null;
  if (!fromClean || !toClean) {
    if (fromClean !== toClean) {
      guard(
        false,
        "REPORT_MEASUREMENT_UNIT_MISMATCH",
        `Recorded unit '${fromClean ?? "missing"}' is incompatible with target unit '${toClean ?? "missing"}'.`,
        422,
      );
    }
    return value;
  }
  if (fromClean.toLowerCase() === toClean.toLowerCase()) return value;
  const fromNorm = normalizeMeasurementUnit(fromClean);
  const toNorm = normalizeMeasurementUnit(toClean);
  if (fromNorm && toNorm && fromNorm.group === toNorm.group) {
    return Math.round(value * fromNorm.factorToBase / toNorm.factorToBase * 10000) / 10000;
  }
  guard(
    false,
    "REPORT_MEASUREMENT_UNIT_MISMATCH",
    `Measurement unit '${fromClean}' cannot be converted to '${toClean}'.`,
    422,
  );
  throw new Error("unreachable");
}
