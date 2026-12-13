import assert from "node:assert/strict";
import { test } from "node:test";
import {
  confirmedInspectionDraft, inspectionBindings, inspectionDraftReading, inspectionFocusTarget, sameInspectionTarget,
} from "../app/warehouse-inspection-focus";
import {
  advanceInspectionQueue, correctedInspectionHead, inspectionReadbackReady, readOfflineQueue,
  reviewableInspectionHead, saveInspectionItem,
  validInspectionReason, verifiedInspectionReplay, writeOfflineQueue,
  type OfflineQueueItem, type OfflineQueueStore,
} from "../app/warehouse-inspection-queue";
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

function queueItem(client_seq: number, item_key: string): OfflineQueueItem {
  return { client_seq, revision: 4, created_at: "2026-12-13T00:00:00Z", results: [
    { component: "measurement", item_key, attempt: 2, method: "Flat tape", status: "RECORDED",
      typed_value: 54.5, unit: "cm", evidence_ids: ["new-photo"], details: { note_zh: "平铺" } },
  ] };
}

test("H09: unavailable, damaged, changed and non-persistent storage must not report a saved draft", async () => {
  const denied = () => { throw new Error("denied"); };
  const empty: OfflineQueueStore = { next_seq: 1, pending: [] };
  const entry = queueItem(1, "chest");
  const next = { next_seq: 2, pending: [entry] };
  let raw: string | null = null;
  const storage = { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; } };
  assert.deepEqual(readOfflineQueue("task", () => storage), empty);
  assert.equal(readOfflineQueue("task", denied), null);
  for (const invalid of ["", "{", "{}", "null", JSON.stringify({ next_seq: 2, pending: [entry, entry] }),
    JSON.stringify({ next_seq: 1, pending: [entry] }), JSON.stringify({ next_seq: 2, pending: [{}] }),
    JSON.stringify({ next_seq: 3, pending: [entry, { ...entry, client_seq: 2 }] })]) {
    raw = invalid;
    assert.equal(readOfflineQueue("task", () => storage), null);
    assert.equal(writeOfflineQueue("task", empty, next, () => storage), false);
    assert.equal(raw, invalid);
  }
  raw = null;
  for (const fail of [denied, () => undefined]) {
    const status = await saveInspectionItem(empty, entry, async () => "unavailable",
      updated => writeOfflineQueue("task", empty, updated, () => ({ ...storage, setItem: fail })));
    assert.equal(status, "storage-failed");
    assert.deepEqual(entry.results[0].evidence_ids, ["new-photo"]);
  }
  assert.equal(writeOfflineQueue("task", empty, next, () => storage), true);
  assert.equal(writeOfflineQueue("task", empty, empty, () => storage), false);
  assert.deepEqual(readOfflineQueue("task", () => storage), next);
});

test("H09: a failed first upload keeps later saves behind it, even after transport recovers", async () => {
  let queue: OfflineQueueStore = { next_seq: 1, pending: [] };
  const sent: number[] = [];
  const persist = (next: OfflineQueueStore) => { queue = next; return true; };
  const original = queueItem(1, "chest");
  await saveInspectionItem(queue, original, async entry => { sent.push(entry.client_seq); return "unavailable"; }, persist);
  const online = async (entry: OfflineQueueItem) => { sent.push(entry.client_seq); return "accepted" as const; };
  await saveInspectionItem(queue, queueItem(2, "sleeve"), online, persist);
  assert.equal(await saveInspectionItem(queue, queueItem(3, "chest"), online, persist), "blocked");
  assert.equal(await saveInspectionItem(queue, queueItem(3, "length"), online, () => false), "storage-failed");
  assert.deepEqual(sent, [1]);
  assert.deepEqual(queue.pending.map(item => item.client_seq), [1, 2]);
  assert.deepEqual(queue.pending[0], original);
  const tail = advanceInspectionQueue(queue);
  assert.deepEqual(tail.pending.map(item => [item.client_seq, item.revision]), [[2, 5]]);
  assert.equal(queue.pending[1].revision, 4);
  assert.deepEqual(advanceInspectionQueue(tail), { next_seq: 3, pending: [] });
});

test("H09: a sequence replay alone cannot consume another actor's, round's or sample's evidence", async () => {
  const entry = queueItem(1, "chest");
  const row = { ...entry.results[0], id: "saved", recorded_by: "operator", current_round: true };
  const task = { id: "task", revision: 5, last_sync_client_seq: "1", results: [row] };
  assert.equal(verifiedInspectionReplay(entry, "task", "operator", task), true);
  for (const mismatch of [{ id: "sibling" }, { revision: 6 }, { last_sync_client_seq: "2" }, { results: [] }]) {
    assert.equal(verifiedInspectionReplay(entry, "task", "operator", { ...task, ...mismatch }), false);
  }
  for (const mismatch of [{ recorded_by: "other" }, { current_round: false }, { component: "sample-b" },
    { attempt: 1 }, { typed_value: 55 }, { evidence_ids: ["old-photo"] }, { details: { note_zh: "不同" } }]) {
    assert.equal(verifiedInspectionReplay(entry, "task", "operator", { ...task, results: [{ ...row, ...mismatch }] }), false);
  }
  assert.equal(await saveInspectionItem({ next_seq: 1, pending: [] }, entry, async () => "conflict",
    () => assert.fail("unverified receipt must not be treated as saved")), "conflict");
});

test("H09: a second edit waits until both the accepted sequence and revision are visible", () => {
  const accepted = { seq: 12, revision: 7 };
  assert.equal(inspectionReadbackReady(null, 0, 1), true);
  for (const [seq, rev] of [[11, 6], [11, 7], [12, 6], [undefined, 7], [12, undefined]]) {
    assert.equal(inspectionReadbackReady(accepted, seq, rev), false);
  }
  assert.equal(inspectionReadbackReady(accepted, "12", 7), true);
  assert.equal(inspectionReadbackReady(accepted, 13, 8), true);
});

test("H09: non-measurement exceptions require a reason and never a reading before enqueue", () => {
  for (const status of ["NOT_TESTED", "NOT_APPLICABLE", "BLOCKED"]) {
    for (const reason of ["", "  ", undefined, null, "a".repeat(1001)]) assert.equal(validInspectionReason(status, reason), false);
    assert.equal(validInspectionReason(status, "missing fixture", 0), false);
    assert.equal(validInspectionReason(status, "missing fixture"), true);
  }
  assert.equal(validInspectionReason("RECORDED", undefined, 12.5), true);
});

test("H09: a rejected draft can resume only at its current assigned sample, check and original attempt", () => {
  const entry = queueItem(5, "chest");
  const current = { sameTask: true, sameSample: true, writable: true, component: "measurement", checkKey: "chest",
    seq: "4", revision: 7, method: "Flat tape", unit: "cm", attempts: [{ attempt: 1 }] };
  assert.equal(reviewableInspectionHead(entry, current), true);
  for (const change of [
    { sameTask: false }, { sameSample: false }, { writable: false }, { component: "sibling" }, { checkKey: "sleeve" },
    { seq: 5 }, { seq: null }, { revision: 3 }, { method: "Stretch" }, { unit: "mm" }, { attempts: [] },
    { attempts: [{ attempt: 1 }, { attempt: 2 }] }, { attempts: [{ attempt: 2 }] },
  ]) assert.equal(reviewableInspectionHead(entry, { ...current, ...change }), false);
  assert.equal(reviewableInspectionHead({ ...entry, results: [...entry.results, ...entry.results] }, current), false);
});

test("H09: explicit correction retains the original queue, sequence, media and unsubmitted tail", () => {
  const original = queueItem(1, "chest"), next = queueItem(2, "sleeve");
  const queue = { next_seq: 3, pending: [original, next] };
  const snapshot = structuredClone(queue);
  const corrected = { ...original.results[0], typed_value: 53.6 };
  assert.equal(correctedInspectionHead(queue, original, 7, false, corrected), null);
  for (const change of [{ item_key: "sleeve" }, { component: "other" }, { method: "tension" }, { attempt: 3 },
    { evidence_ids: [] }, { evidence_ids: ["replacement"] }]) {
    assert.equal(correctedInspectionHead(queue, original, 7, true, { ...corrected, ...change }), null);
  }
  assert.equal(correctedInspectionHead(queue, next, 7, true, next.results[0]), null);
  assert.equal(correctedInspectionHead(queue, { ...original, revision: 6 }, 7, true, corrected), null);
  assert.deepEqual(correctedInspectionHead(queue, original, 7, true, corrected),
    { ...original, revision: 7, results: [corrected] });
  assert.deepEqual(queue, snapshot);
});

test("H09: a legacy rejected missing reason may be amended without changing its identity or clearing the original", () => {
  const original = queueItem(1, "chest");
  const row = original.results[0];
  row.status = "NOT_TESTED";
  delete row.typed_value;
  delete row.unit;
  const queue = { next_seq: 2, pending: [original] };
  assert.equal(correctedInspectionHead(queue, original, 4, true, row), null);
  const edited = { ...row, reason: "Measuring fixture unavailable" };
  assert.deepEqual(correctedInspectionHead(queue, original, 4, true, edited)?.results, [edited]);
  assert.equal(original.results[0].reason, undefined);
});
