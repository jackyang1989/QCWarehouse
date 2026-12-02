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

const DB_NAME = "qcw_capture_originals_v1";
const STORE_NAME = "blobs";

function openCaptureIndexedDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "captureKey" });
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

export async function persistOriginalCaptureLocally(captureKey: string, blob: Blob): Promise<PersistedCaptureBlobMeta> {
  const sha256Hex = await sha256HexOfBlob(blob);
  const createdAtIso = new Date().toISOString();

  if (navigator.storage && typeof navigator.storage.getDirectory === "function") {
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
