"use client";

/**
 * Browser-side local original capture persistence store (Channel 3 · §115.4).
 * Uses OPFS (when available) or IndexedDB ONLY — never localStorage/sessionStorage.
 */

export interface PersistedCaptureBlobMeta {
  captureKey: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
  backend: "opfs" | "indexeddb";
  createdAtIso: string;
}

export type BrowserPhotoCommand = {
  id: string;
  device_id: string;
  source_type: string;
  evidence_purpose: string;
  capture_mode?: "photo" | "video";
  capture_params: { countdown_sec?: number; max_duration_sec?: number };
  commercial_video?: { max_size_bytes:number } | null;
};

export type BrowserPhotoState = {
  command: BrowserPhotoCommand;
  actualCapturedAt: string;
  video?: { endedAt: string; durationMs: number };
};
type StoredBrowserPhoto = BrowserPhotoState & { scope: string };
type IndexedCaptureRow = Omit<PersistedCaptureBlobMeta, "backend"> & {
  blob: Blob;
  browserPhotoScope?: string;
  browserPhoto?: BrowserPhotoState;
};

const DB_NAME = "qcw_capture_originals_v1";
const STORE_NAME = "blobs";

function openCaptureIndexedDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const store = db.objectStoreNames.contains(STORE_NAME)
        ? req.transaction!.objectStore(STORE_NAME)
        : db.createObjectStore(STORE_NAME, { keyPath: "captureKey" });
      if (!store.indexNames.contains("browserPhotoScope")) {
        store.createIndex("browserPhotoScope", "browserPhotoScope", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

export async function estimateDeviceStorageQuota(): Promise<{
  freeBytes: number | null;
  quotaBytes: number | null;
  opfsAvailable: boolean;
}> {
  const opfsAvailable = Boolean(navigator.storage && typeof navigator.storage.getDirectory === "function");
  if (!navigator.storage || typeof navigator.storage.estimate !== "function") {
    return { freeBytes: null, quotaBytes: null, opfsAvailable };
  }
  const est = await navigator.storage.estimate();
  const quotaBytes = typeof est.quota === "number" ? est.quota : null;
  const usageBytes = typeof est.usage === "number" ? est.usage : null;
  const freeBytes = quotaBytes !== null && usageBytes !== null ? Math.max(0, quotaBytes - usageBytes) : null;
  return { freeBytes, quotaBytes, opfsAvailable };
}

export async function sha256HexOfBlob(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function persistOriginalCaptureLocally(
  captureKey: string, blob: Blob, browserPhoto?: StoredBrowserPhoto,
): Promise<PersistedCaptureBlobMeta> {
  const sha256Hex = await sha256HexOfBlob(blob);
  const createdAtIso = new Date().toISOString();

  if (!browserPhoto && navigator.storage && typeof navigator.storage.getDirectory === "function") {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("qcw-captures", { create: true });
      const file = await dir.getFileHandle(`${captureKey}.bin`, { create: true });
      const writable = await file.createWritable();
      await writable.write(blob);
      await writable.close();
      return {
        captureKey,
        mimeType: blob.type || "application/octet-stream",
        sizeBytes: blob.size,
        sha256Hex,
        backend: "opfs",
        createdAtIso,
      };
    } catch {
      // Fall through cleanly to IndexedDB if OPFS directory write is blocked on this browser profile
    }
  }

  const db = await openCaptureIndexedDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put({
        captureKey,
        blob,
        mimeType: blob.type || "application/octet-stream",
        sizeBytes: blob.size,
        sha256Hex,
        createdAtIso,
        ...(browserPhoto ? {
          browserPhotoScope: browserPhoto.scope,
          browserPhoto: { command: browserPhoto.command, actualCapturedAt: browserPhoto.actualCapturedAt },
        } : {}),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
    });
  } finally {
    db.close();
  }

  return {
    captureKey,
    mimeType: blob.type || "application/octet-stream",
    sizeBytes: blob.size,
    sha256Hex,
    backend: "indexeddb",
    createdAtIso,
  };
}

export async function deleteVerifiedLocalCapture(
  captureKey: string,
  backend: "opfs" | "indexeddb",
  serverCleanupAuthorized: boolean,
): Promise<void> {
  if (!serverCleanupAuthorized) {
    throw new Error("CLEANUP_NOT_VERIFIED: refusing to delete local original copy before server authorization.");
  }
  if (backend === "opfs" && navigator.storage && typeof navigator.storage.getDirectory === "function") {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("qcw-captures", { create: true });
    await dir.removeEntry(`${captureKey}.bin`);
    return;
  }
  const db = await openCaptureIndexedDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(captureKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
    });
  } finally {
    db.close();
  }
}

export async function readPersistedCapture(meta: PersistedCaptureBlobMeta): Promise<Blob> {
  if (meta.backend === "opfs") {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("qcw-captures");
    return (await dir.getFileHandle(`${meta.captureKey}.bin`)).getFile();
  }
  const db = await openCaptureIndexedDb();
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(meta.captureKey);
      req.onsuccess = () => req.result?.blob instanceof Blob
        ? resolve(req.result.blob) : reject(new Error("本地原件未找到，请核对设备存储。"));
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function getPendingBrowserPhoto(scope: string): Promise<(BrowserPhotoState & { meta: PersistedCaptureBlobMeta }) | undefined> {
  const db = await openCaptureIndexedDb();
  try {
    const row = await new Promise<IndexedCaptureRow | undefined>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).index("browserPhotoScope").get(scope);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (!row?.browserPhoto) return;
    const { captureKey, mimeType, sizeBytes, sha256Hex, createdAtIso } = row;
    return { ...row.browserPhoto, meta: { captureKey, mimeType, sizeBytes, sha256Hex, createdAtIso, backend: "indexeddb" } };
  } finally {
    db.close();
  }
}

export async function clearPendingBrowserPhoto(captureKey: string) {
  const db = await openCaptureIndexedDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const read = store.get(captureKey);
      read.onsuccess = () => {
        const row = read.result as IndexedCaptureRow | undefined;
        if (!row) return;
        delete row.browserPhotoScope;
        delete row.browserPhoto;
        store.put(row);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB update failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB update aborted"));
    });
  } finally {
    db.close();
  }
}
