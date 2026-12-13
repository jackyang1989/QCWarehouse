export type OfflineQueueItem = {
  client_seq: number;
  revision: number;
  active_camera_preset_code?: string | null;
  results: Array<Record<string, unknown>>;
  created_at: string;
  request_id?: string;
  corrected_from?: { revision: number; results: Array<Record<string, unknown>>; request_id?: string };
};

export type OfflineQueueStore = {
  next_seq: number;
  pending: OfflineQueueItem[];
};

type QueueStorage = Pick<Storage, "getItem" | "setItem">;
const browserStorage = () => window.localStorage;
const validRequestId = (id: unknown) => typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);

// An inaccessible or malformed queue is not an empty queue. Never overwrite
// it with a later sequence or let a fresh request bypass its pending work.
export function readOfflineQueue(key: string, open: () => QueueStorage = browserStorage): OfflineQueueStore | null {
  try {
    const raw = open().getItem(key);
    if (raw === null) return { next_seq: 1, pending: [] };
    const queue: OfflineQueueStore = JSON.parse(raw);
    if (!Number.isSafeInteger(queue.next_seq) || queue.next_seq < 1 || !Array.isArray(queue.pending)) return null;
    let prior = 0;
    const attempts = new Set<string>();
    for (const item of queue.pending) {
      if ((item.request_id !== undefined && !validRequestId(item.request_id)) ||
          !Number.isSafeInteger(item.client_seq) || item.client_seq <= prior || item.client_seq >= queue.next_seq ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 || !Array.isArray(item.results) || !item.results.length) return null;
      for (const row of item.results) {
        if (typeof row.component !== "string" || !row.component || typeof row.item_key !== "string" || !row.item_key ||
            typeof row.attempt !== "number" || !Number.isSafeInteger(row.attempt) || row.attempt < 1) return null;
        const attempt = JSON.stringify([row.component, row.item_key, row.attempt]);
        if (attempts.has(attempt)) return null;
        attempts.add(attempt);
      }
      if (item.corrected_from !== undefined) {
        const backup = item.corrected_from;
        if (!item.request_id || !Number.isSafeInteger(backup.revision) || backup.revision < 1 ||
            backup.revision > item.revision || (backup.request_id !== undefined && !validRequestId(backup.request_id)) ||
            !Array.isArray(backup.results) || backup.results.length !== 1 || item.results.length !== 1) return null;
        const before = backup.results[0], after = item.results[0];
        if (["component", "item_key", "attempt", "method"].some(field => before[field] !== after[field])) return null;
        const photos = after.evidence_ids;
        if (before.evidence_ids !== undefined && (!Array.isArray(before.evidence_ids) ||
            !before.evidence_ids.every(id => Array.isArray(photos) && photos.includes(id)))) return null;
      }
      prior = item.client_seq;
    }
    return queue;
  } catch {
    return null;
  }
}

export function writeOfflineQueue(key: string, expected: OfflineQueueStore, next: OfflineQueueStore,
  open: () => QueueStorage = browserStorage) {
  try {
    const storage = open();
    if (JSON.stringify(readOfflineQueue(key, () => storage)) !== JSON.stringify(expected)) return false;
    const raw = JSON.stringify(next);
    storage.setItem(key, raw);
    return storage.getItem(key) === raw;
  } catch {
    return false;
  }
}

export type UnverifiedQueueWrite = { key: string; before: OfflineQueueStore; after: OfflineQueueStore };

// A failed read after setItem is not proof the write failed. Resolve only
// these exact snapshots, without sending a command or rewriting storage.
export function recheckOfflineWrite(key: string, write: UnverifiedQueueWrite,
  open: () => QueueStorage = browserStorage) {
  if (key !== write.key) return null;
  const queue = readOfflineQueue(key, open);
  if (!queue) return null;
  const raw = JSON.stringify(queue);
  if (raw === JSON.stringify(write.before)) return { queue, applied: false };
  if (raw === JSON.stringify(write.after)) return { queue, applied: true };
  return null;
}

function inspectionSavePath(queue: OfflineQueueStore, item: OfflineQueueItem) {
  if (!queue.pending.length) return "send";
  // Until a queued attempt is read back, another save to the same row
  // would reuse its attempt number and can overwrite the old reading.
  return queue.pending.some(entry => entry.results.some(old => item.results.some(row =>
    old.component === row.component && old.item_key === row.item_key))) ? "blocked" : "enqueue";
}

function includesFields(expected: unknown, actual: unknown): boolean {
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== "object" || typeof actual !== "object") return false;
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length &&
    expected.every((value, i) => includesFields(value, actual[i]));
  return Object.entries(expected).every(([key, value]) =>
    Object.hasOwn(actual, key) && includesFields(value, (actual as Record<string, unknown>)[key]));
}

type ResultRow = Record<string, unknown>;
type TaskReadback = {
  id?: unknown; revision?: unknown; last_sync_client_seq?: unknown; results?: ResultRow[];
  assignee_id?: unknown; can_resume?: unknown; state?: unknown; reinspection?: unknown;
  template_version_id?: unknown; workbench_autosave_at?: unknown;
};
type AutosaveReceipt = {
  ok?: unknown; idempotent?: unknown; last_sync_client_seq?: unknown; workbench_autosave_at?: unknown;
  task?: { id?: unknown; revision?: unknown; template_version_id?: unknown };
};

export function validInspectionAttempt(attempt: unknown) {
  return typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= 20;
}

export function inspectionCommand(entry: OfflineQueueItem) {
  return { revision: entry.revision, client_seq: entry.client_seq,
    active_camera_preset_code: entry.active_camera_preset_code, results: entry.results };
}

// A corrected command is made durable BEFORE sending it. The rejected
// original stays in this same actor/task queue; it is never part of the POST.
export function stageInspectionCorrection(queue: OfflineQueueStore, corrected: OfflineQueueItem,
  makeKey: () => string = () => crypto.randomUUID()): OfflineQueueStore {
  const [head, ...tail] = queue.pending;
  const same = JSON.stringify(inspectionCommand(head)) === JSON.stringify(inspectionCommand(corrected));
  const entry: OfflineQueueItem = { ...corrected,
    request_id: same && head.request_id ? head.request_id : makeKey(),
    corrected_from: head.corrected_from ?? { revision: head.revision, results: head.results, request_id: head.request_id },
  };
  return { ...queue, pending: [entry, ...tail] };
}

function samePhotos(left: unknown[], right: unknown) {
  return Array.isArray(right) && new Set(left).size === left.length &&
    left.every(id => typeof id === "string" && !!id) && includesFields([...left].sort(), [...right].sort());
}

// recordResults decides the winner using only the first three numeric
// readings. Check its archived decision, never select a new final reading
// from the fourth or subsequent submissions.
function matchesPriorDecision(readings: ResultRow[], winner: ResultRow) {
  const details = winner.details as ResultRow | null;
  const threshold = details?.threshold;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) return false;
  const first = readings.slice().sort((a, b) => Number(a.attempt) - Number(b.attempt)).slice(0, 3);
  const [a, b, c] = first;
  const distance = (x: ResultRow, y: ResultRow) =>
    Math.round(Math.abs(Number(x.typed_value) - Number(y.typed_value)) * 1e6) / 1e6;
  const ab = distance(a, b), ac = distance(a, c), bc = distance(b, c);
  const min = Math.min(ab, ac, bc);
  if (details?.min_diff !== min) return false;
  if (min <= threshold) return details.retry_required === false && winner === (ab === min || ac === min ? a : b);
  return details.uncertain === true && details.median_selected === true &&
    winner === first.sort((x, y) => Number(x.typed_value) - Number(y.typed_value) || Number(x.attempt) - Number(y.attempt))[1];
}

// extraWrite authenticates a cached command by actor + task path + UUID
// and the complete parsed request hash. Its original response has
// idempotent:false; a bare sequence replay has idempotent:true and is NOT a receipt.
export function verifiedInspectionReplay(entry: OfflineQueueItem, taskId: string, actorId: string,
  task: TaskReadback, receipt?: AutosaveReceipt) {
  const results = task.results;
  if (!actorId || task.id !== taskId || Number(task.last_sync_client_seq) !== entry.client_seq ||
      task.revision !== entry.revision + 1 || !entry.results.length || !Array.isArray(results)) return false;
  if (entry.request_id && (!validRequestId(entry.request_id) || receipt?.ok !== true || receipt.idempotent !== false ||
      receipt.task?.id !== taskId || receipt.task.revision !== task.revision ||
      !task.template_version_id || receipt.task.template_version_id !== task.template_version_id ||
      !task.workbench_autosave_at || task.workbench_autosave_at !== receipt.workbench_autosave_at ||
      receipt.last_sync_client_seq !== entry.client_seq || task.assignee_id !== actorId ||
      task.can_resume !== true || task.state !== "IN_PROGRESS")) return false;

  return entry.results.every(expected => {
    const family = results.filter(row => row.component === expected.component && row.item_key === expected.item_key);
    const matches = family.filter(row => row.attempt === expected.attempt);
    if (matches.length !== 1 || !validInspectionAttempt(expected.attempt)) return false;
    const row = matches[0];
    if (!row.id || row.current_round === false || (task.reinspection && row.current_round !== true) ||
        row.recorded_by !== actorId || (entry.request_id && row.task_id !== taskId)) return false;
    const { evidence_ids: evidence = [], is_final: requestedFinal, ...fields } = expected;
    if (!includesFields(fields, row) || !Array.isArray(evidence) || !Array.isArray(row.evidence_ids)) return false;
    const exactPhotos = samePhotos(evidence, row.evidence_ids);
    if (!entry.request_id) return exactPhotos &&
      (requestedFinal === undefined || requestedFinal === row.is_final);
    // No proof can use a photo duplicated on any other attempt or sample.
    if (evidence.some(id => results.filter(r => Array.isArray(r.evidence_ids) && r.evidence_ids.includes(id)).length !== 1)) return false;
    if (requestedFinal === row.is_final) return exactPhotos && (row.is_final !== true ||
      family.filter(r => r.current_round !== false && r.is_final === true).length === 1);

    // Numeric repeat policy may retain a prior winner. Do not confuse the
    // operator's submitted reading with the server's chosen final value.
    if (requestedFinal !== true || row.is_final !== false || row.status !== "RECORDED" ||
        typeof row.typed_value !== "number") return false;
    // Task detail includes the complete attempt history. A missing row or
    // unknown round could make a fourth reading look like a third.
    if (family.length !== row.attempt || new Set(family.map(r => r.attempt)).size !== family.length ||
        family.some(r => !validInspectionAttempt(r.attempt) || Number(r.attempt) > Number(row.attempt) ||
          (task.reinspection ? typeof r.current_round !== "boolean" : r.current_round === false))) return false;
    const current = family.filter(r => r.current_round !== false);
    const readings = current.filter(r => r.status === "RECORDED" && typeof r.typed_value === "number");
    const winners = current.filter(r => r.is_final === true);
    if (readings.length < 2 || winners.length !== 1 || !readings.includes(winners[0]) ||
        new Set(readings.map(r => r.id)).size !== readings.length ||
        readings.some(r => !r.id || !Number.isFinite(r.typed_value) || r.task_id !== taskId || r.recorded_by !== actorId ||
          r.unit !== row.unit || r.method !== row.method)) return false;
    // The server can move photos only among attempts in the winning trio.
    // A later reading must retain its own complete, uniquely linked set.
    if (readings.length > 3) return exactPhotos && matchesPriorDecision(readings, winners[0]);
    if (exactPhotos) return true;
    // Only ordinary measurements can move an entire evidence set onto
    // the unique winner. Never infer provenance from a subset or a suffix.
    return !task.reinspection && evidence.length > 0 && row.evidence_ids.length === 0 &&
      samePhotos(evidence, winners[0].evidence_ids);
  });
}

// Only advance the revision of drafts captured against the same base after
// the preceding write was verified. Never rebase a stale first write on GET.
export function advanceInspectionQueue(queue: OfflineQueueStore): OfflineQueueStore {
  const [head, ...tail] = queue.pending;
  if (head.corrected_from) return { next_seq: queue.next_seq, pending: tail };
  return { next_seq: queue.next_seq, pending: tail.map(item => item.revision === head.revision
    ? { ...item, revision: head.revision + 1 } : item) };
}

export type SaveReceipt = "accepted" | "unavailable" | "conflict";

export async function saveInspectionItem(queue: OfflineQueueStore, item: OfflineQueueItem,
  send: (entry: OfflineQueueItem) => Promise<SaveReceipt>, persist: (next: OfflineQueueStore) => boolean) {
  if (item.results.some(row => !validInspectionAttempt(row.attempt))) return "attempt-limit";
  const path = inspectionSavePath(queue, item);
  if (path === "blocked") return "blocked";
  if (path === "send") {
    const receipt = await send(item);
    if (receipt !== "unavailable") return receipt;
  }
  const next = { next_seq: item.client_seq + 1, pending: [...queue.pending, item] };
  return persist(next) ? next : "storage-failed";
}

export type InspectionWatermark = { seq: number; revision: number };

export function inspectionReadbackReady(accepted: InspectionWatermark | null, seq: unknown, revision: unknown) {
  return !accepted || (Number(seq) >= accepted.seq && Number(revision) >= accepted.revision);
}

export function validInspectionReason(status: unknown, reason: unknown, value?: unknown) {
  if (status !== "NOT_TESTED" && status !== "NOT_APPLICABLE" && status !== "BLOCKED") return true;
  return value == null && typeof reason === "string" && !!reason.trim() && reason.length <= 1000;
}

// Only a rejected, still-unconsumed, single-row action may be corrected in
// place. An old attempt cannot be rebound to another sample or a newer round.
export function reviewableInspectionHead(entry: OfflineQueueItem, context: {
  writable: boolean; sameTask: boolean; sameSample: boolean; seq: unknown; revision: unknown;
  component: unknown; checkKey: unknown; method: unknown; unit: unknown; attempts: readonly { attempt?: unknown }[];
}) {
  if (entry.results.length !== 1 || !validInspectionAttempt(entry.results[0].attempt) || !context.writable || !context.sameTask || !context.sameSample ||
      !Number.isSafeInteger(context.revision) || Number(context.revision) < entry.revision ||
      !Number.isSafeInteger(Number(context.seq)) || context.seq == null || Number(context.seq) >= entry.client_seq) return false;
  const row = entry.results[0];
  return row.component === context.component && row.item_key === context.checkKey && row.method === context.method &&
    (row.status !== "RECORDED" || (row.unit ?? null) === (context.unit ?? null)) &&
    row.attempt === context.attempts.length + 1 && context.attempts.every(record =>
      typeof record.attempt === "number" && record.attempt < Number(row.attempt));
}

export function correctedInspectionHead(queue: OfflineQueueStore, rejected: OfflineQueueItem, approvedRevision: number,
  confirmed: boolean, corrected: Record<string, unknown>) {
  if (!confirmed || !validInspectionAttempt(corrected.attempt) || !Number.isSafeInteger(approvedRevision) || approvedRevision < rejected.revision ||
      JSON.stringify(queue.pending[0]) !== JSON.stringify(rejected) || rejected.results.length !== 1) return null;
  const original = rejected.results[0];
  if (["component", "item_key", "attempt", "method"].some(field => corrected[field] !== original[field]) ||
      !validInspectionReason(corrected.status, corrected.reason, corrected.typed_value)) return null;
  const photos = corrected.evidence_ids;
  if (Array.isArray(original.evidence_ids) && !original.evidence_ids.every(id =>
      Array.isArray(photos) && photos.includes(id))) return null;
  return { ...rejected, revision: approvedRevision, results: [corrected] };
}
