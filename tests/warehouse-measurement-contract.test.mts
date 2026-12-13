import assert from "node:assert/strict";
import { test } from "node:test";
import {
  confirmedInspectionDraft, inspectionBindings, inspectionDraftReading, inspectionFocusTarget, sameInspectionTarget,
} from "../app/warehouse-inspection-focus";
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

test("H08: navigation uses the exact sample and check, including distinct SVG IDs and reinspection keys", () => {
  const groups = ["main", "measurement", "sample-b"].map(id => ({
    member: { id }, checks: [{ key: "chest_width" }, { key: "sleeve_width" }],
  }));
  for (const [component, point_id] of [["main", "P01"], ["measurement", "chest_width"], ["sample-b", "P02"]]) {
    const point = { component, point_id, check_key: "chest_width" };
    assert.deepEqual(inspectionFocusTarget(true, point, groups),
      { pointId: point_id, rowKey: component + ":chest_width" });
  }
});

test("H08: a read-only, unavailable or ambiguous binding cannot redirect to a sibling reading", () => {
  const target = { point_id: "front", component: "sample-b", check_key: "width" };
  const sample = { member: { id: "sample-b" }, checks: [{ key: "width" }] };
  const other = { member: { id: "sample-a" }, checks: [{ key: "width" }] };
  assert.equal(inspectionFocusTarget(false, target, [sample, other]), null);
  assert.equal(inspectionFocusTarget(true, undefined, [sample]), null);
  assert.equal(inspectionFocusTarget(true, { ...target, component: "" }, [sample]), null);
  assert.equal(inspectionFocusTarget(true, { ...target, component: "sample-b:top" }, [
    { ...sample, checks: [{ key: "top:width" }] },
    { ...sample, member: { id: "sample-b:top" } },
  ]), null);
  for (const groups of [
    [other], [sample, sample],
    [other, { ...sample, checks: [{ key: "front" }] }],
    [other, { ...sample, checks: [{ key: "width" }, { key: "width" }] }],
    [other, { ...sample, member: { ...sample.member, is_reference: true } }],
    [other, { ...sample, checks: [{ key: "width", limit_en: "visual check" }] }],
  ]) assert.equal(inspectionFocusTarget(true, target, groups), null);
});

test("H08: reverse focus and camera selection match one task, component, check and diagram point", () => {
  const groups = ["main", "sample-b"].map(id => ({ member: { id }, checks: [{ key: "width" }, { key: "length" }] }));
  const a = { component: "main", check_key: "width", point_id: "P01" };
  const b = { ...a, component: "sample-b", point_id: "P02" };
  const points = [a, b];
  const bindings = inspectionBindings("task-1", true, points, groups);
  const first = bindings.get("main:width"), second = bindings.get("sample-b:width");
  assert.equal(first?.pointId, "P01");
  assert.equal(second?.pointId, "P02");
  assert.equal(sameInspectionTarget(first, second), false);
  assert.equal(sameInspectionTarget(first, inspectionBindings("task-1", true, [b, a], groups).get("main:width")), true);
  for (const replacement of [
    inspectionBindings("task-2", true, points, groups),
    inspectionBindings("task-1", false, points, groups),
    inspectionBindings("task-1", true, [{ ...a, point_id: "P03" }], groups),
    inspectionBindings("task-1", true, [a, { ...a, point_id: "P04" }], groups),
    inspectionBindings("task-1", true, [a, { ...b, point_id: "P01" }], groups),
    inspectionBindings("task-1", true, [a, a], groups),
  ]) assert.equal(sameInspectionTarget(first, replacement.get("main:width")), false);
  assert.equal(sameInspectionTarget(undefined, undefined), false);
});

test("H08: only a fresh server measurement confirms a draft, not an old value, receipt or cleared field", () => {
  const target = { taskId: "task-1", pointId: "P01", rowKey: "measurement:width", component: "measurement", checkKey: "width" };
  const draft = { value: "54.50", target, submitted: { attempt: 2, seq: 8 } };
  const saved = { point_id: "P01", component: "measurement", check_key: "width", status: "RECORDED",
    actual_value: 54.5, attempt: 2, result_id: "new" };
  assert.equal(confirmedInspectionDraft(draft, "task-1", "8", [saved]), true);
  assert.equal(confirmedInspectionDraft(draft, "task-1", 9, [saved]), true);
  assert.equal(confirmedInspectionDraft(draft, "task-2", 8, [saved]), false);
  assert.equal(confirmedInspectionDraft(draft, "task-1", 7, [saved]), false);
  assert.equal(confirmedInspectionDraft({ ...draft, submitted: undefined }, "task-1", 8, [saved]), false);
  assert.equal(confirmedInspectionDraft({ ...draft, value: "54.6" }, "task-1", 8, [saved]), false);
  for (const change of [
    { attempt: 1 }, { result_id: null }, { status: "PENDING" }, { actual_value: null },
    { component: "other" }, { point_id: "P02" }, { check_key: "length" },
  ]) assert.equal(confirmedInspectionDraft(draft, "task-1", 8, [{ ...saved, ...change }]), false);
  const zero = [{ ...saved, actual_value: 0 }];
  assert.equal(confirmedInspectionDraft({ ...draft, value: "0" }, "task-1", 8, zero), true);
  assert.equal(confirmedInspectionDraft({ ...draft, value: "" }, "task-1", 8, zero), false);
});

test("H08: preview only the bound edit, preserving typed precision, zero and a cleared draft", () => {
  const target = { taskId: "task", pointId: "P02", rowKey: "b:width", component: "b", checkKey: "width" };
  const draft = { target, value: "22.60" };
  assert.equal(inspectionDraftReading(target, draft, "cm"), "22.60 cm");
  assert.equal(inspectionDraftReading(target, { ...draft, value: "0" }, "cm"), "0 cm");
  assert.equal(inspectionDraftReading(target, { ...draft, value: "" }, "cm"), "—");
  assert.equal(inspectionDraftReading(target, undefined, "cm"), null);
  assert.equal(inspectionDraftReading(undefined, draft, "cm"), null);
  for (const mismatch of [{ taskId: "new" }, { pointId: "P03" }, { component: "a" }, { checkKey: "height" }]) {
    assert.equal(inspectionDraftReading({ ...target, ...mismatch }, draft, "cm"), null);
  }
});
