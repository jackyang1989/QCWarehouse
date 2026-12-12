import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateBenchmarkMeasurement, parseMeasurementSelection } from "../packages/core/measurement-execution";

test("QC-AUD-010: archived methods and asymmetric limits determine the signed deviation in the actual unit", () => {
  const baseline = { value: 520, unit: "mm", method: "Relaxed flat tape", tolerance_plus: 5, tolerance_minus: 10 };
  const evaluate = (actual: number) => evaluateBenchmarkMeasurement({
    baseline, actual, actualMethod: "relaxed   flat tape", actualUnit: "cm",
  });
  const reading = evaluate(52.5);
  assert.deepEqual([reading.original_baseline_value, reading.baseline_unit, reading.unit, reading.baseline_value,
    reading.tolerance_plus, reading.tolerance_minus, reading.delta], [520, "mm", "cm", 52, 0.5, 1, 0.5]);
  assert.equal(reading.comparison_status, "within_tolerance");
  assert.equal(evaluate(51).comparison_status, "within_tolerance");
  assert.equal(evaluate(50.9).comparison_status, "outside_tolerance");
  assert.equal(evaluate(52.6).comparison_status, "outside_tolerance");
  const converted = evaluateBenchmarkMeasurement({
    baseline: { value: 20, unit: "inch", method_en: "flat" }, actual: 50.8, actualUnit: "cm", actualMethod: "flat",
  });
  assert.equal(converted.delta, 0);
  assert.equal(converted.comparison_status, "comparable");
  assert.equal(converted.tolerance_minus, null);
});

test("QC-AUD-010: a legacy scalar, changing method, partial tolerance or incompatible unit cannot certify a match", () => {
  for (const baseline of [52, { value: 52, method: "flat" }, { value: 52, unit: "cm" },
    { value: 52, unit: "cm", method: "stretched" }, { value: 52, unit: "cm", method: "flat", tolerance_plus: 3 },
    { value: 52, unit: "cm", method: "flat", tolerance: { unit: "inch", plus: 2, minus: 2 } },
    { value: 52, unit: "cm", method: "flat", tolerance: -9 }, { value: 52, unit: "kg", method: "flat" },
  ]) {
    const v = evaluateBenchmarkMeasurement({ baseline, actual: 52, actualUnit: "cm", actualMethod: "flat" });
    assert.equal(v.comparison_status, "review_required");
    assert.equal(v.delta, null);
    assert.equal(v.baseline_value, null);
    assert.equal(v.original_baseline_value, 52);
  }
});

test("QC-AUD-011: disallow ambiguous selection, customer-supplied method, empty or duplicated point names", () => {
  const s = { mode: "specified", template_version_id: "44ad69b0-b546-49cc-adcb-87c29d4aede9", point_ids: ["hem", "size", "hood"] };
  assert.deepEqual(parseMeasurementSelection(s), s);
  for (const invalid of [null, { ...s, mode: "prefix" }, { ...s, point_ids: [] }, { ...s, point_ids: ["a1", "a1", "a3"] },
    { ...s, method_en: "custom" }, { ...s, template_version_id: undefined },
  ]) assert.throws(() => parseMeasurementSelection(invalid), { code: "MEASUREMENT_SCOPE_UNAVAILABLE" });
});
