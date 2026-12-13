export type OfflineQueueItem = {
  client_seq: number;
  revision: number;
  active_camera_preset_code?: string | null;
  results: Array<Record<string, unknown>>;
  created_at: string;
};

export type OfflineQueueStore = {
  next_seq: number;
  pending: OfflineQueueItem[];
};

type QueueStorage = Pick<Storage, "getItem" | "setItem">;
const browserStorage = () => window.localStorage;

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
      if (!Number.isSafeInteger(item.client_seq) || item.client_seq <= prior || item.client_seq >= queue.next_seq ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 || !Array.isArray(item.results) || !item.results.length) return null;
      for (const row of item.results) {
        if (typeof row.component !== "string" || !row.component || typeof row.item_key !== "string" || !row.item_key ||
            typeof row.attempt !== "number" || !Number.isSafeInteger(row.attempt) || row.attempt < 1) return null;
        const attempt = JSON.stringify([row.component, row.item_key, row.attempt]);
        if (attempts.has(attempt)) return null;
        attempts.add(attempt);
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

// The server reports idempotence for *any* older sequence. Require a real
// readback of this actor's current attempt before removing a replayed item.
export function verifiedInspectionReplay(entry: OfflineQueueItem, taskId: string, actorId: string, task: {
  id?: unknown; revision?: unknown; last_sync_client_seq?: unknown; results?: Record<string, unknown>[];
}) {
  const results = task.results;
  return !!actorId && task.id === taskId && Number(task.last_sync_client_seq) === entry.client_seq &&
    task.revision === entry.revision + 1 && entry.results.length > 0 && Array.isArray(results) &&
    entry.results.every(expected => results.some(row => {
      if (row.current_round === false || row.recorded_by !== actorId || !row.id) return false;
      const { evidence_ids: evidence, ...fields } = expected;
      const saved = row.evidence_ids;
      return includesFields(fields, row) && Array.isArray(saved) &&
        includesFields([...(Array.isArray(evidence) ? evidence : [])].sort(), [...saved].sort());
    }));
}

// Only advance the revision of drafts captured against the same base after
// the preceding write was verified. Never rebase a stale first write on GET.
export function advanceInspectionQueue(queue: OfflineQueueStore): OfflineQueueStore {
  const [head, ...tail] = queue.pending;
  return { next_seq: queue.next_seq, pending: tail.map(item => item.revision === head.revision
    ? { ...item, revision: head.revision + 1 } : item) };
}

export type SaveReceipt = "accepted" | "unavailable" | "conflict";

export async function saveInspectionItem(queue: OfflineQueueStore, item: OfflineQueueItem,
  send: (entry: OfflineQueueItem) => Promise<SaveReceipt>, persist: (next: OfflineQueueStore) => boolean) {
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
  if (entry.results.length !== 1 || !context.writable || !context.sameTask || !context.sameSample ||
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
  if (!confirmed || !Number.isSafeInteger(approvedRevision) || approvedRevision < rejected.revision ||
      JSON.stringify(queue.pending[0]) !== JSON.stringify(rejected) || rejected.results.length !== 1) return null;
  const original = rejected.results[0];
  if (["component", "item_key", "attempt", "method"].some(field => corrected[field] !== original[field]) ||
      !validInspectionReason(corrected.status, corrected.reason, corrected.typed_value)) return null;
  const photos = corrected.evidence_ids;
  if (Array.isArray(original.evidence_ids) && !original.evidence_ids.every(id =>
      Array.isArray(photos) && photos.includes(id))) return null;
  return { ...rejected, revision: approvedRevision, results: [corrected] };
}
