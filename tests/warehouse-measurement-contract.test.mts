import assert from "node:assert/strict";
import { test } from "node:test";
import {
  confirmedInspectionDraft, inspectionBindings, inspectionDraftReading, inspectionFocusTarget, sameInspectionTarget,
} from "../app/warehouse-inspection-focus";
import {
  advanceInspectionQueue, correctedInspectionHead, inspectionCommand, inspectionReadbackReady, readOfflineQueue,
  recheckOfflineWrite, reviewableInspectionHead, saveInspectionItem, stageInspectionCorrection,
  validInspectionAttempt, validInspectionReason, verifiedInspectionReplay, writeOfflineQueue,
  type OfflineQueueItem, type OfflineQueueStore,
} from "../app/warehouse-inspection-queue";
import { idempotent } from "../packages/core/common";
import { autosaveWorkbenchSchema } from "../packages/core/inspection-workbench";
import { legacySymmetricTolerance } from "../packages/core/inspection";
import type { DB } from "../packages/db";
import { evaluateBenchmarkMeasurement, parseMeasurementSelection } from "../packages/core/measurement-execution";

test("RP-04: legacy PDF shows only exact symmetric measurement tolerances without floating-point tails", () => {
  const label = (min: number, target: number, max: number, unit: string|null = "cm") =>
    legacySymmetricTolerance({ tolerance_min:min, target, tolerance_max:max, unit });
  assert.equal(label(52,52.1,52.2), " ±0.1 cm");
  assert.equal(label(53.7,53.9,54.1), " ±0.2 cm");
  assert.equal(label(52,52.5,53), " ±0.5 cm");
  assert.equal(label(0.000001,0.000002,0.000003,"mm"), " ±0.000001 mm");
  assert.equal(label(52,52.1,52.2000001), "");
  assert.equal(label(52,52.1,52.3), "");
  assert.equal(label(52,52,52), "");
  assert.equal(label(52,52.5,53,null), "");
  assert.equal(legacySymmetricTolerance({ tolerance_min:52, target:52.5, unit:"cm" }), "");
});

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

test("H09: enforce the server's 20-attempt cap before sending or queueing", async () => {
  for (const attempt of [0, 1, 2, 20, 21, 1.5]) {
    const entry = queueItem(7, "width");
    entry.results[0].attempt = attempt;
    delete entry.results[0].evidence_ids;
    assert.equal(validInspectionAttempt(attempt), autosaveWorkbenchSchema.safeParse(inspectionCommand(entry)).success);
    if (!validInspectionAttempt(attempt)) {
      assert.equal(await saveInspectionItem({ next_seq: 7, pending: [] }, entry,
        async () => assert.fail("no send"), () => assert.fail("no enqueue")), "attempt-limit");
    }
  }
});

function retainedWinner(attempt: 2 | 3) {
  const entry = queueItem(7, "chest");
  entry.request_id = crypto.randomUUID();
  const photo = crypto.randomUUID();
  const expected = { ...entry.results[0], attempt, is_final: true, typed_value: 54.5, evidence_ids: [photo] };
  entry.results = [expected];
  const submitted = { ...expected, id: "submitted", task_id: "task", is_final: false,
    recorded_by: "inspector", evidence_ids: [] as string[] };
  const winner = { ...submitted, id: "winner", attempt: 1, typed_value: 54.6, is_final: true, evidence_ids: [photo] };
  const middle = { ...submitted, id: "middle", attempt: 2, typed_value: 56 };
  const receipt = { ok: true, idempotent: false, last_sync_client_seq: 7, workbench_autosave_at: "2026-12-13T00:07:00Z",
    task: { id: "task", revision: 5, template_version_id: "v1" } };
  const task = { ...receipt.task, workbench_autosave_at: receipt.workbench_autosave_at, last_sync_client_seq: "7",
    assignee_id: "inspector", state: "IN_PROGRESS", can_resume: true,
    results: attempt === 2 ? [winner, submitted] : [winner, middle, submitted] };
  return { entry, photo, winner, submitted, receipt, task };
}

test("H09: retained winner needs an exact keyed receipt, current attempt and unique same-sample originals", () => {
  for (const attempt of [2, 3] as const) {
    const { entry, photo, winner, submitted, receipt, task } = retainedWinner(attempt);
    const verify = (snapshot: typeof task) => verifiedInspectionReplay(entry, "task", "inspector", snapshot, receipt);
    assert.equal(verify(task), true);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", task), false);
    assert.equal(verifiedInspectionReplay({ ...entry, request_id: undefined }, "task", "inspector", task, receipt), false);
    for (const mismatch of [
      { idempotent: true }, { ok: false }, { last_sync_client_seq: 6 }, { workbench_autosave_at: "older" },
      { task: { ...receipt.task, template_version_id: "old" } }, { task: { ...receipt.task, revision: 4 } },
    ]) assert.equal(verifiedInspectionReplay(entry, "task", "inspector", task, { ...receipt, ...mismatch }), false);
    assert.equal(verify({ ...task, assignee_id: "other" }), false);
    assert.equal(verify({ ...task, can_resume: false }), false);
    assert.equal(verify({ ...task, results: task.results.concat(submitted) }), false);
    const swap = (row: typeof submitted, fields: Record<string, unknown>) =>
      ({ ...task, results: task.results.map(record => record === row ? { ...record, ...fields } : record) });
    for (const bad of [
      { current_round: false }, { component: "other" }, { task_id: "other" }, { recorded_by: "other" },
      { evidence_ids: ["other"] }, { evidence_ids: [photo, "other"] }, { is_final: false }, { method: "other" },
    ]) assert.equal(verify(swap(winner, bad)), false);
    for (const bad of [
      { current_round: false }, { recorded_by: "other" }, { typed_value: 54.6 }, { evidence_ids: [photo] },
      { evidence_ids: ["other"] }, { unit: "mm" }, { details: { note_zh: "已修改" } },
    ]) assert.equal(verify(swap(submitted, bad)), false);
    const reinspection = { ...task, reinspection: {}, results: task.results.map(row => ({ ...row, current_round: true })) };
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", reinspection, receipt), false);
    const unchanged = { ...reinspection, results: reinspection.results.map(row =>
      ({ ...row, evidence_ids: row.id === submitted.id ? [photo] : [] })) };
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", unchanged, receipt), true);
  }
});

test("H09: lost correction response uses the same persisted command, key and actual hash cache; no cache is not proof", async () => {
  const { entry, receipt, task } = retainedWinner(2);
  const original = { ...entry, request_id: crypto.randomUUID(), revision: 3,
    results: [{ ...entry.results[0], typed_value: 52.0 }] };
  const tail = queueItem(8, "sleeve");
  const queue = { next_seq: 9, pending: [original, tail] };
  const staged = stageInspectionCorrection(queue, entry, () => entry.request_id!);
  let raw = JSON.stringify(queue);
  const open = () => ({ getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; } });
  assert.equal(writeOfflineQueue("actor-task", queue, staged, open), true);
  const persisted = readOfflineQueue("actor-task", open)!;
  const head = persisted.pending[0];
  assert.deepEqual(head.corrected_from?.results, original.results);
  assert.deepEqual(head.results, entry.results);
  const broken = structuredClone(persisted);
  broken.pending[0].corrected_from!.results[0].evidence_ids = ["different"];
  assert.equal(readOfflineQueue("actor-task", () => ({ ...open(), getItem: () => JSON.stringify(broken) })), null);
  assert.equal(head.request_id, entry.request_id);
  assert.equal(stageInspectionCorrection(persisted, head, () => assert.fail("a replay cannot rotate keys")).pending[0].request_id, head.request_id);
  assert.deepEqual(advanceInspectionQueue(persisted).pending, [tail]);
  assert.equal("corrected_from" in inspectionCommand(head), false);
  assert.equal("request_id" in inspectionCommand(head), false);

  // The same schema and idempotency implementation as extraWrite, with an
  // in-memory transaction store in place of PostgreSQL for this unit test.
  const cache = new Map<string, { request_hash: string; response: unknown }>();
  const db = { query: async (sql: string, params: string[]) => {
    if (sql.startsWith("select pg_advisory")) return { rows: [] };
    const id = params[0] + ":" + params[1];
    if (sql.startsWith("select request_hash")) return { rows: cache.has(id) ? [cache.get(id)] : [] };
    assert(sql.startsWith("insert into idempotency_keys"));
    cache.set(id, { request_hash: params[2], response: JSON.parse(params[3]) });
    return { rows: [] };
  } } as unknown as DB;
  let writes = 0;
  const send = (command: OfflineQueueItem, scope = "inspector:/staff/inspection-tasks/task/autosave") =>
    idempotent(db, scope, command.request_id!, autosaveWorkbenchSchema.parse(inspectionCommand(command)), async () =>
      writes++ === 0 ? receipt : { ...receipt, idempotent: true });
  await send(staged.pending[0]); // Success response never reaches the caller.
  const replay = await send(head);
  assert.equal(writes, 1);
  assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, replay), true);
  await assert.rejects(send({ ...head, results: original.results }), { code: "IDEMPOTENCY_CONFLICT" });
  for (const scope of ["other:/staff/inspection-tasks/task/autosave", "inspector:/staff/inspection-tasks/other/autosave"]) {
    assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, await send(head, scope)), false);
  }
  cache.clear();
  assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, await send(head)), false);
  assert.deepEqual(readOfflineQueue("actor-task", open), persisted);
});

test("H17: a failed local verification needs read-only reconciliation before any corrected draft can be sent", () => {
  const key = "operator:task";
  const original = queueItem(1, "chest");
  original.request_id = crypto.randomUUID();
  original.results[0].typed_value = 48.3;
  const before = { next_seq: 3, pending: [original, queueItem(2, "sleeve")] };
  const edit = { ...original.results[0], typed_value: 48.6, evidence_ids: ["new-photo", "detail"] };
  const approved = correctedInspectionHead(before, original, 5, true, edit)!;
  const after = stageInspectionCorrection(before, approved);
  const write = { key, before, after };
  for (const fault of ["before-read", "set", "after-read"]) {
    let raw = JSON.stringify(before), reads = 0, writes = 0;
    const open = () => ({
      getItem: (k: string) => {
        assert.equal(k, key);
        reads++;
        if ((fault === "before-read" && reads === 1) || (fault === "after-read" && reads === 2)) throw new Error("read failed");
        return raw;
      },
      setItem: (k: string, value: string) => {
        assert.equal(k, key);
        if (fault === "set") throw new Error("storage full");
        raw = value;
        writes++;
      },
    });
    assert.equal(writeOfflineQueue(key, before, after, open), false);
    const persisted = fault === "after-read";
    const readsBefore = reads;
    assert.equal(recheckOfflineWrite("other:task", write, open), null);
    assert.equal(reads, readsBefore);
    const checked = recheckOfflineWrite(key, write, open)!;
    assert.equal(reads, readsBefore + 1);
    assert.equal(writes, persisted ? 1 : 0, "a local check cannot retry a write");
    assert.equal(checked.applied, persisted);
    assert.deepEqual(checked.queue, persisted ? after : before);
    const [head, tail] = checked.queue.pending;
    assert.deepEqual(tail, before.pending[1]);
    assert.equal(correctedInspectionHead(checked.queue, original, 5, false, edit), null);
    if (persisted) {
      assert.equal(correctedInspectionHead(checked.queue, original, 5, true, edit), null);
      assert.equal(head.results[0].typed_value, 48.6);
      assert.equal(head.request_id, after.pending[0].request_id);
      assert.equal(head.corrected_from?.results[0].typed_value, 48.3);
      const nextEdit = { ...edit, typed_value: 48.7 };
      const next = stageInspectionCorrection(checked.queue, correctedInspectionHead(checked.queue, head, 6, true, nextEdit)!);
      assert.equal(next.pending[0].corrected_from?.results[0].typed_value, 48.3);
      assert.equal(next.pending[0].results[0].typed_value, 48.7);
    } else {
      assert.deepEqual(correctedInspectionHead(checked.queue, original, 5, true, edit), approved);
      assert.deepEqual(edit.evidence_ids, ["new-photo", "detail"]);
      assert.equal(edit.typed_value, 48.6);
    }
    for (raw of ["{", JSON.stringify({ ...after, next_seq: 5 }), JSON.stringify(advanceInspectionQueue(after))]) {
      assert.equal(recheckOfflineWrite(key, write, open), null);
    }
    assert.equal(writes, persisted ? 1 : 0);
  }
});

test("H17: a fourth or later non-final reading requires its own receipt and photos, and the archived first-three decision", () => {
  for (const [first, index, min, median, count] of [
    [[50, 51, 50.1], 0, 0.1, false, 4],
    [[50, 51, 51.1], 1, 0.1, false, 4],
    [[50, 55, 52], 2, 2, true, 4],
    [[50, 50.2, 50.4], 0, 0.2, false, 5],
    [[50, 51, 50.1], 0, 0.1, false, 20],
  ] as const) {
    const { entry, task, receipt, photo } = retainedWinner(3);
    entry.revision = 5;
    entry.client_seq = count;
    const submitted = { ...entry.results[0], attempt: count, typed_value: 50.3 };
    entry.results = [submitted];
    assert.equal(autosaveWorkbenchSchema.safeParse(inspectionCommand(entry)).success, true);
    const decision = { min_diff: min, threshold: 0.5,
      ...(median ? { uncertain: true, median_selected: true } : { retry_required: false }) };
    const rows: Record<string, unknown>[] = Array.from({ length: count }, (_, i) => ({
      ...submitted, id: "r" + i, task_id: "task", recorded_by: "inspector", attempt: i + 1,
      typed_value: first[i] ?? 50.3, is_final: i === index,
      details: i === index ? decision : submitted.details,
      evidence_ids: i === count - 1 ? [photo] : i === index && !median ? ["old-photo"] : [],
    }));
    const ack = { ...receipt, last_sync_client_seq: count, task: { ...receipt.task, revision: 6 } };
    const snapshot = { ...task, revision: 6, last_sync_client_seq: String(count), results: rows };
    const verify = (results: typeof rows) => verifiedInspectionReplay(entry, "task", "inspector", { ...snapshot, results }, ack);
    const changed = (which: number, patch: Record<string, unknown>) =>
      rows.map((row, i) => i === which ? { ...row, ...patch } : row);
    assert.equal(verify([...rows].reverse()), true);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", snapshot), false);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", snapshot, { ...ack, idempotent: true }), false);
    assert.equal(verify(rows.slice(1)), false);
    for (const patch of [{ current_round: false }, { task_id: "wrong" }, { recorded_by: "other" },
      { details: null }, { details: { ...decision, min_diff: 10 } }, { evidence_ids: [photo] },
      { details: { ...decision, ...(median ? { median_selected: false } : { retry_required: true }) } }]) {
      assert.equal(verify(changed(index, patch)), false);
    }
    for (const patch of [{ current_round: false }, { recorded_by: "other" }, { typed_value: 50.2 },
      { evidence_ids: [] }, { evidence_ids: [photo, "foreign"] }, { is_final: true }]) {
      assert.equal(verify(changed(count - 1, patch)), false);
    }
    const wrongWinner = (index + 1) % 3;
    assert.equal(verify(changed(index, { is_final: false }).map((r, i) =>
      i === wrongWinner ? { ...r, is_final: true, details: decision } : r)), false);
    assert.equal(verify(changed(count - 1, { evidence_ids: [] }).map((r, i) =>
      i === index ? { ...r, evidence_ids: [photo] } : r)), false);
    if (count === 4) {
      const current = rows.map(r => ({ ...r, current_round: true, attempt: Number(r.attempt) + 1 }));
      const old = { ...rows[0], current_round: false, id: "historical", is_final: true, typed_value: 100, evidence_ids: ["old"] };
      const recheck = { ...entry, results: [{ ...submitted, attempt: 5 }] };
      const reinspection = { ...snapshot, reinspection: {}, results: [old, ...current] };
      assert.equal(verifiedInspectionReplay(recheck, "task", "inspector", reinspection, ack), true);
      assert.equal(verifiedInspectionReplay(recheck, "task", "inspector", { ...reinspection,
        results: [old, ...rows.map((r, i) => ({ ...r, attempt: i + 2 }))] }, ack), false);
    }
  }
});
