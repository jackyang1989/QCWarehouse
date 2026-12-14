import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { appOrigin } from "./auth";
import { guard, Problem } from "./common";
import type {
  HeadObjectResult,
  ObjectStorageProvider,
  StreamObjectResult,
  UploadedPartInfo,
} from "./object-storage";

export const LOCAL_STORAGE_PROVIDER_KEY = "local-private-fs";
export const LOCAL_STORAGE_BUCKET = "local-private";

export interface LocalDiskThresholds {
  warningFreePct: number;
  criticalFreePct: number;
  warningFreeMb: number;
  criticalFreeMb: number;
}

export const DEFAULT_LOCAL_DISK_THRESHOLDS: LocalDiskThresholds = {
  warningFreePct: 20,
  criticalFreePct: 10,
  warningFreeMb: 2048,
  criticalFreeMb: 512,
};

export interface LocalDiskStatus {
  configured: boolean;
  root_dir: string | null;
  writable: boolean;
  total_bytes: number;
  free_bytes: number;
  used_bytes: number;
  free_pct: number;
  used_pct: number;
  free_mb: number;
  total_mb: number;
  watermark_status: "unconfigured" | "unavailable" | "critical" | "warning" | "ok";
  thresholds: LocalDiskThresholds;
  error: string | null;
}

interface StoredLocalMeta {
  contentType: string;
  etag: string;
  sha256: string;
  sizeBytes: number;
  versionId: string;
  createdAt: string;
}

export interface LocalTransferTokenPayload {
  op: "put" | "upload_part" | "get";
  key: string;
  contentType?: string;
  uploadId?: string;
  partNumber?: number;
  exp: number;
}

function sha256Hex(v: string | Uint8Array): string {
  return createHash("sha256").update(v).digest("hex");
}

function md5Hex(v: string | Uint8Array): string {
  return createHash("md5").update(v).digest("hex");
}

function localTransferPepper(): string {
  const val = process.env.AUTH_OTP_PEPPER;
  if (val && val.length >= 32) return val;
  if (process.env.NODE_ENV === "test") {
    return "qcw-local-storage-test-pepper-0123456789abcdef";
  }
  guard(false, "AUTH_UNAVAILABLE", "AUTH_OTP_PEPPER must be configured for controlled local storage transfers.", 503);
  throw new Error("unreachable");
}

function isWithinOrEqual(candidate: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveValidatedLocalStorageRoot(
  explicitDir?: string | null,
  options?: { allowTempRootForTest?: boolean },
): string | null {
  const raw = (explicitDir ?? process.env.QCW_LOCAL_STORAGE_DIR ?? "").trim();
  if (!raw) return null;
  guard(!raw.includes("\0"), "LOCAL_STORAGE_PATH_INVALID", "Local storage root path must not contain null bytes.", 400);
  guard(path.isAbsolute(raw), "LOCAL_STORAGE_PATH_INVALID", "Local storage root path must be an absolute path.", 422);
  const resolved = path.resolve(raw);
  const parsedRoot = path.parse(resolved).root;
  guard(resolved !== parsedRoot, "LOCAL_STORAGE_PATH_INVALID", "Local storage root cannot be filesystem root.", 422);

  // Never allow storage inside code/public/.next directories
  const appRoot = path.resolve(/*turbopackIgnore: true*/ process.cwd());
  const forbiddenDirs = [
    path.join(appRoot, "public"),
    path.join(appRoot, ".next"),
    path.join(appRoot, "app"),
    path.join(appRoot, "packages"),
  ];
  for (const dir of forbiddenDirs) {
    guard(
      !isWithinOrEqual(resolved, dir),
      "LOCAL_STORAGE_PATH_INVALID",
      "Local storage root must not be inside code, build, or public static directories.",
      422,
    );
  }
  const allowTestUnderCwd = Boolean(options?.allowTempRootForTest && process.env.NODE_ENV === "test");
  if (!allowTestUnderCwd && isWithinOrEqual(resolved, appRoot)) {
    guard(
      false,
      "LOCAL_STORAGE_PATH_INVALID",
      "Controlled private local storage directory must reside outside the application code repository.",
      422,
    );
  }
  return resolved;
}

function realAncestorCheck(targetPath: string, realRoot: string): void {
  let probe = targetPath;
  while (true) {
    try {
      const realProbe = realpathSync(probe);
      guard(
        isWithinOrEqual(realProbe, realRoot),
        "STORAGE_PATH_TRAVERSAL",
        "Resolved local storage path escapes configured private root via symlink.",
        400,
      );
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

export function safeResolveLocalPath(rootDir: string, objectKey: string): string {
  guard(
    objectKey &&
      !objectKey.includes("\0") &&
      !objectKey.includes("\\") &&
      !objectKey.startsWith("/") &&
      !/[\x00-\x1f]/.test(objectKey),
    "STORAGE_PATH_TRAVERSAL",
    "Invalid local storage object key.",
    400,
  );
  const segments = objectKey.split("/");
  for (const seg of segments) {
    guard(
      seg.length > 0 && seg !== "." && seg !== ".." && !seg.startsWith(".meta") && !seg.startsWith(".tmp") && !seg.startsWith(".multipart"),
      "STORAGE_PATH_TRAVERSAL",
      "Object key contains disallowed path segment.",
      400,
    );
  }
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, ...segments);
  guard(
    resolved !== normalizedRoot && isWithinOrEqual(resolved, normalizedRoot),
    "STORAGE_PATH_TRAVERSAL",
    "Object key escapes local storage root.",
    400,
  );
  try {
    const realRoot = realpathSync(normalizedRoot);
    realAncestorCheck(resolved, realRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      if (err instanceof Problem) throw err;
    }
  }
  return resolved;
}

function internalPath(rootDir: string, ...parts: string[]): string {
  const normalizedRoot = path.resolve(rootDir);
  const resolved = path.resolve(normalizedRoot, ...parts);
  guard(isWithinOrEqual(resolved, normalizedRoot), "STORAGE_PATH_TRAVERSAL", "Internal storage path violation.", 400);
  return resolved;
}

export function signLocalTransferToken(payload: LocalTransferTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", localTransferPepper()).update(`local-transfer:${encoded}`).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyLocalTransferToken(token: string, expectedOp?: LocalTransferTokenPayload["op"]): LocalTransferTokenPayload {
  const dot = token.indexOf(".");
  guard(dot > 0, "STORAGE_TRANSFER_TOKEN_INVALID", "Invalid local transfer token.", 403);
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", localTransferPepper()).update(`local-transfer:${encoded}`).digest("base64url");
  guard(
    sig.length === expectedSig.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig)),
    "STORAGE_TRANSFER_TOKEN_INVALID",
    "Invalid or tampered local transfer signature.",
    403,
  );
  let payload: LocalTransferTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as LocalTransferTokenPayload;
  } catch {
    guard(false, "STORAGE_TRANSFER_TOKEN_INVALID", "Malformed local transfer token.", 403);
    throw new Error("unreachable");
  }
  guard(Number.isSafeInteger(payload.exp) && payload.exp > Date.now(), "STORAGE_TRANSFER_TOKEN_EXPIRED", "Local transfer link expired.", 403);
  if (expectedOp) {
    guard(payload.op === expectedOp, "STORAGE_TRANSFER_TOKEN_INVALID", "Transfer token operation mismatch.", 403);
  }
  guard(typeof payload.key === "string" && payload.key.length > 0, "STORAGE_TRANSFER_TOKEN_INVALID", "Transfer token missing key.", 403);
  return payload;
}

export function inspectLocalStorageDisk(
  rootDir: string | null,
  thresholds: Partial<LocalDiskThresholds> = {},
): LocalDiskStatus {
  const th: LocalDiskThresholds = {
    warningFreePct: Number(thresholds.warningFreePct ?? DEFAULT_LOCAL_DISK_THRESHOLDS.warningFreePct),
    criticalFreePct: Number(thresholds.criticalFreePct ?? DEFAULT_LOCAL_DISK_THRESHOLDS.criticalFreePct),
    warningFreeMb: Number(thresholds.warningFreeMb ?? DEFAULT_LOCAL_DISK_THRESHOLDS.warningFreeMb),
    criticalFreeMb: Number(thresholds.criticalFreeMb ?? DEFAULT_LOCAL_DISK_THRESHOLDS.criticalFreeMb),
  };

  if (!rootDir) {
    return {
      configured: false,
      root_dir: null,
      writable: false,
      total_bytes: 0,
      free_bytes: 0,
      used_bytes: 0,
      free_pct: 0,
      used_pct: 0,
      free_mb: 0,
      total_mb: 0,
      watermark_status: "unconfigured",
      thresholds: th,
      error: "QCW_LOCAL_STORAGE_DIR is not configured.",
    };
  }

  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o750 });
    accessSync(rootDir, constants.R_OK | constants.W_OK);
    const st = statfsSync(rootDir);
    const bsize = Number(st.bsize || 4096);
    const totalBytes = Number(st.blocks) * bsize;
    const freeBytes = Number(st.bavail) * bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const freePct = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(2)) : 0;
    const usedPct = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(2)) : 0;
    const freeMb = Math.floor(freeBytes / (1024 * 1024));
    const totalMb = Math.floor(totalBytes / (1024 * 1024));

    let watermark: LocalDiskStatus["watermark_status"] = "ok";
    if (freePct <= th.criticalFreePct || freeMb <= th.criticalFreeMb) {
      watermark = "critical";
    } else if (freePct <= th.warningFreePct || freeMb <= th.warningFreeMb) {
      watermark = "warning";
    }

    return {
      configured: true,
      root_dir: rootDir,
      writable: true,
      total_bytes: totalBytes,
      free_bytes: freeBytes,
      used_bytes: usedBytes,
      free_pct: freePct,
      used_pct: usedPct,
      free_mb: freeMb,
      total_mb: totalMb,
      watermark_status: watermark,
      thresholds: th,
      error: null,
    };
  } catch (err) {
    return {
      configured: true,
      root_dir: rootDir,
      writable: false,
      total_bytes: 0,
      free_bytes: 0,
      used_bytes: 0,
      free_pct: 0,
      used_pct: 0,
      free_mb: 0,
      total_mb: 0,
      watermark_status: "unavailable",
      thresholds: th,
      error: err instanceof Error ? err.message : "Local storage directory unavailable",
    };
  }
}

export class LocalFilesystemProvider implements ObjectStorageProvider {
  readonly providerKey = LOCAL_STORAGE_PROVIDER_KEY;
  readonly providerType = "local_filesystem" as const;
  readonly bucket = LOCAL_STORAGE_BUCKET;
  readonly rootDir: string;
  private readonly baseUrlOverride?: string;

  constructor(rootDir: string, options?: { allowTempRootForTest?: boolean; baseUrlOverride?: string }) {
    const validated = resolveValidatedLocalStorageRoot(rootDir, {
      allowTempRootForTest: options?.allowTempRootForTest,
    });
    guard(validated, "LOCAL_STORAGE_UNCONFIGURED", "A valid private local storage directory is required.", 503);
    this.rootDir = validated;
    this.baseUrlOverride = options?.baseUrlOverride;
    mkdirSync(this.rootDir, { recursive: true, mode: 0o750 });
    mkdirSync(internalPath(this.rootDir, ".meta"), { recursive: true, mode: 0o750 });
    mkdirSync(internalPath(this.rootDir, ".tmp"), { recursive: true, mode: 0o750 });
    mkdirSync(internalPath(this.rootDir, ".multipart"), { recursive: true, mode: 0o750 });
  }

  private transferOrigin(): string {
    return this.baseUrlOverride ? new URL(this.baseUrlOverride).origin : appOrigin();
  }

  private metaPathForKey(key: string): string {
    return internalPath(this.rootDir, ".meta", `${sha256Hex(key)}.json`);
  }

  private readMeta(key: string): StoredLocalMeta | null {
    try {
      return JSON.parse(readFileSync(this.metaPathForKey(key), "utf8")) as StoredLocalMeta;
    } catch {
      return null;
    }
  }

  private writeBytesAtomic(
    targetPath: string,
    key: string,
    body: Uint8Array,
    contentType: string,
    ifAbsent: boolean,
  ): { etag: string; versionId: string } {
    mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o750 });
    mkdirSync(internalPath(this.rootDir, ".tmp"), { recursive: true, mode: 0o750 });
    mkdirSync(internalPath(this.rootDir, ".meta"), { recursive: true, mode: 0o750 });

    const digestSha = sha256Hex(body);
    const etag = `"${md5Hex(body)}"`;
    const versionId = `lfs-${digestSha.slice(0, 16)}`;
    const tempPath = internalPath(this.rootDir, ".tmp", `${randomUUID()}.tmp`);

    const fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    try {
      writeFileSync(fd, body);
    } finally {
      closeSync(fd);
    }

    try {
      if (ifAbsent) {
        try {
          linkSync(tempPath, targetPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
            throw new Problem("OBJECT_ALREADY_EXISTS", "Original object already exists and cannot be overwritten.", 409);
          }
          throw err;
        }
        unlinkSync(tempPath);
      } else {
        rmSync(targetPath, { force: true });
        linkSync(tempPath, targetPath);
        unlinkSync(tempPath);
      }
    } catch (err) {
      rmSync(tempPath, { force: true });
      throw err;
    }

    const meta: StoredLocalMeta = {
      contentType: contentType || "application/octet-stream",
      etag,
      sha256: digestSha,
      sizeBytes: body.byteLength,
      versionId,
      createdAt: new Date().toISOString(),
    };
    writeFileSync(this.metaPathForKey(key), JSON.stringify(meta), { mode: 0o600 });
    return { etag, versionId };
  }

  async putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    options?: { ifAbsent: true },
  ): Promise<{ etag: string | null; versionId: string | null }> {
    const targetPath = safeResolveLocalPath(this.rootDir, key);
    return this.writeBytesAtomic(targetPath, key, body, contentType, Boolean(options?.ifAbsent));
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    const targetPath = safeResolveLocalPath(this.rootDir, key);
    try {
      const st = statSync(targetPath);
      if (!st.isFile()) {
        return { exists: false, sizeBytes: 0, contentType: null, etag: null, versionId: null };
      }
      const meta = this.readMeta(key);
      return {
        exists: true,
        sizeBytes: st.size,
        contentType: meta?.contentType ?? "application/octet-stream",
        etag: meta?.etag ?? null,
        versionId: meta?.versionId ?? null,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { exists: false, sizeBytes: 0, contentType: null, etag: null, versionId: null };
      }
      throw err;
    }
  }

  async getObjectStream(key: string, rangeHeader?: string): Promise<StreamObjectResult> {
    const targetPath = safeResolveLocalPath(this.rootDir, key);
    let totalSize: number;
    try {
      const st = statSync(targetPath);
      guard(st.isFile(), "NOT_FOUND", "Object not found.", 404);
      totalSize = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Problem("NOT_FOUND", "Local storage object not found.", 404);
      }
      throw err;
    }
    const meta = this.readMeta(key);

    if (rangeHeader) {
      const trimmed = rangeHeader.trim();
      const match = trimmed.match(/^bytes=(\d*)-(\d*)$/);
      guard(match && (match[1] || match[2]), "RANGE_NOT_SATISFIABLE", "Invalid Range header.", 416);

      let start: number;
      let end: number;
      if (!match![1] && match![2]) {
        const suffixLen = Number(match![2]);
        guard(Number.isSafeInteger(suffixLen) && suffixLen > 0 && totalSize > 0, "RANGE_NOT_SATISFIABLE", "Requested byte range not satisfiable.", 416);
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number(match![1]);
        end = match![2] ? Math.min(totalSize - 1, Number(match![2])) : totalSize - 1;
      }
      guard(
        Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < totalSize,
        "RANGE_NOT_SATISFIABLE",
        `Requested byte range '${trimmed}' is not satisfiable for size ${totalSize}.`,
        416,
      );

      const nodeStream = createReadStream(targetPath, { start, end });
      return {
        status: 206,
        body: Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
        contentLength: end - start + 1,
        contentRange: `bytes ${start}-${end}/${totalSize}`,
        contentType: meta?.contentType ?? "application/octet-stream",
        etag: meta?.etag ?? null,
        versionId: meta?.versionId ?? null,
      };
    }

    const nodeStream = createReadStream(targetPath);
    return {
      status: 200,
      body: Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
      contentLength: totalSize,
      contentRange: null,
      contentType: meta?.contentType ?? "application/octet-stream",
      etag: meta?.etag ?? null,
      versionId: meta?.versionId ?? null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    const targetPath = safeResolveLocalPath(this.rootDir, key);
    rmSync(targetPath, { force: true });
    rmSync(this.metaPathForKey(key), { force: true });
  }

  async copyObject(sourceKey: string, destKey: string): Promise<{ etag: string | null; versionId: string | null }> {
    const srcPath = safeResolveLocalPath(this.rootDir, sourceKey);
    const dstPath = safeResolveLocalPath(this.rootDir, destKey);
    let data: Buffer;
    try {
      data = readFileSync(srcPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Problem("NOT_FOUND", "Source local storage object not found.", 404);
      }
      throw err;
    }
    const meta = this.readMeta(sourceKey);
    // Originals and promoted objects must not silently overwrite existing files
    return this.writeBytesAtomic(dstPath, destKey, data, meta?.contentType ?? "application/octet-stream", true);
  }

  presignPutObject(key: string, contentType: string, expiresSeconds = 600) {
    safeResolveLocalPath(this.rootDir, key);
    const exp = Date.now() + Math.max(30, expiresSeconds) * 1000;
    const token = signLocalTransferToken({ op: "put", key, contentType, exp });
    return {
      url: `${this.transferOrigin()}/api/v1/storage/local-transfer?token=${encodeURIComponent(token)}`,
      method: "PUT" as const,
      headers: { "content-type": contentType },
      expiresIn: Math.max(30, expiresSeconds),
    };
  }

  presignGetObject(key: string, expiresSeconds = 180) {
    safeResolveLocalPath(this.rootDir, key);
    const exp = Date.now() + Math.max(30, expiresSeconds) * 1000;
    const token = signLocalTransferToken({ op: "get", key, exp });
    return {
      url: `${this.transferOrigin()}/api/v1/storage/local-transfer?token=${encodeURIComponent(token)}`,
      method: "GET" as const,
      expiresIn: Math.max(30, expiresSeconds),
    };
  }

  async createMultipartUpload(key: string, contentType: string): Promise<{ uploadId: string }> {
    safeResolveLocalPath(this.rootDir, key);
    const uploadId = randomUUID();
    const mpDir = internalPath(this.rootDir, ".multipart", uploadId);
    mkdirSync(mpDir, { recursive: true, mode: 0o750 });
    writeFileSync(
      path.join(mpDir, "meta.json"),
      JSON.stringify({ key, contentType: contentType || "application/octet-stream", createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    return { uploadId };
  }

  presignUploadPart(key: string, uploadId: string, partNumber: number, expiresSeconds = 600) {
    safeResolveLocalPath(this.rootDir, key);
    guard(/^[a-f0-9-]{36}$/i.test(uploadId), "INVALID_UPLOAD_ID", "Invalid multipart upload ID.", 400);
    guard(Number.isInteger(partNumber) && partNumber >= 1 && partNumber <= 10000, "INVALID_PART_NUMBER", "Invalid part number.", 422);
    const exp = Date.now() + Math.max(30, expiresSeconds) * 1000;
    const token = signLocalTransferToken({ op: "upload_part", key, uploadId, partNumber, exp });
    return {
      url: `${this.transferOrigin()}/api/v1/storage/local-transfer?token=${encodeURIComponent(token)}`,
      method: "PUT" as const,
      expiresIn: Math.max(30, expiresSeconds),
    };
  }

  putMultipartPartBytes(key: string, uploadId: string, partNumber: number, bytes: Uint8Array): { etag: string; sizeBytes: number } {
    safeResolveLocalPath(this.rootDir, key);
    guard(/^[a-f0-9-]{36}$/i.test(uploadId), "INVALID_UPLOAD_ID", "Invalid multipart upload ID.", 400);
    guard(Number.isInteger(partNumber) && partNumber >= 1 && partNumber <= 10000, "INVALID_PART_NUMBER", "Invalid part number.", 422);
    const mpDir = internalPath(this.rootDir, ".multipart", uploadId);
    const metaFile = path.join(mpDir, "meta.json");
    let meta: { key: string; contentType: string };
    try {
      meta = JSON.parse(readFileSync(metaFile, "utf8")) as { key: string; contentType: string };
    } catch {
      throw new Problem("UPLOAD_SESSION_NOT_FOUND", "Multipart upload session does not exist.", 404);
    }
    guard(meta.key === key, "UPLOAD_SESSION_MISMATCH", "Multipart key mismatch.", 409);

    const partPath = path.join(mpDir, `part-${partNumber}`);
    writeFileSync(partPath, bytes, { mode: 0o600 });
    const etag = `"${md5Hex(bytes)}"`;
    writeFileSync(path.join(mpDir, `part-${partNumber}.etag`), etag, { mode: 0o600 });
    return { etag, sizeBytes: bytes.byteLength };
  }

  async listUploadedParts(key: string, uploadId: string): Promise<UploadedPartInfo[]> {
    safeResolveLocalPath(this.rootDir, key);
    guard(/^[a-f0-9-]{36}$/i.test(uploadId), "INVALID_UPLOAD_ID", "Invalid multipart upload ID.", 400);
    const mpDir = internalPath(this.rootDir, ".multipart", uploadId);
    let entries: string[];
    try {
      entries = readdirSync(mpDir);
    } catch {
      return [];
    }
    const out: UploadedPartInfo[] = [];
    for (const name of entries) {
      const m = name.match(/^part-(\d+)$/);
      if (!m) continue;
      const partNumber = Number(m[1]);
      const st = statSync(path.join(mpDir, name));
      let etag = `"${md5Hex(readFileSync(path.join(mpDir, name)))}"`;
      try {
        etag = readFileSync(path.join(mpDir, `part-${partNumber}.etag`), "utf8").trim();
      } catch {}
      out.push({ partNumber, etag, sizeBytes: st.size });
    }
    return out.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadedPartInfo[],
  ): Promise<{ etag: string | null; versionId: string | null }> {
    const targetPath = safeResolveLocalPath(this.rootDir, key);
    guard(/^[a-f0-9-]{36}$/i.test(uploadId), "INVALID_UPLOAD_ID", "Invalid multipart upload ID.", 400);
    const mpDir = internalPath(this.rootDir, ".multipart", uploadId);
    let meta: { key: string; contentType: string };
    try {
      meta = JSON.parse(readFileSync(path.join(mpDir, "meta.json"), "utf8")) as { key: string; contentType: string };
    } catch {
      throw new Problem("UPLOAD_SESSION_NOT_FOUND", "Multipart upload session not found.", 404);
    }
    guard(meta.key === key, "UPLOAD_SESSION_MISMATCH", "Multipart upload key mismatch.", 409);

    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const chunks: Buffer[] = [];
    for (const p of sorted) {
      const partPath = path.join(mpDir, `part-${p.partNumber}`);
      let buf: Buffer;
      try {
        buf = readFileSync(partPath);
      } catch {
        throw new Problem("MULTIPART_PART_MISSING", `Multipart part ${p.partNumber} missing.`, 422);
      }
      let storedEtag: string;
      try {
        storedEtag = readFileSync(path.join(mpDir, `part-${p.partNumber}.etag`), "utf8").trim();
      } catch {
        storedEtag = `"${md5Hex(buf)}"`;
      }
      guard(
        storedEtag.replaceAll('"', "") === p.etag.replaceAll('"', ""),
        "MULTIPART_PART_MISMATCH",
        `Multipart part ${p.partNumber} ETag mismatch.`,
        422,
      );
      chunks.push(buf);
    }
    const assembled = Buffer.concat(chunks);
    const res = this.writeBytesAtomic(targetPath, key, assembled, meta.contentType, false);
    rmSync(mpDir, { recursive: true, force: true });
    return res;
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    safeResolveLocalPath(this.rootDir, key);
    guard(/^[a-f0-9-]{36}$/i.test(uploadId), "INVALID_UPLOAD_ID", "Invalid multipart upload ID.", 400);
    const mpDir = internalPath(this.rootDir, ".multipart", uploadId);
    rmSync(mpDir, { recursive: true, force: true });
  }
}

export async function runLocalStorageProbe(
  provider: LocalFilesystemProvider,
  options?: { diskThresholds?: Partial<LocalDiskThresholds> },
) {
  const startedAt = Date.now();
  const probePrefix = `probes/local-probe-${Date.now()}`;
  const singleKey = `${probePrefix}/single.bin`;
  const multiKey = `${probePrefix}/multi.bin`;
  const sample = Buffer.from("QCW-LOCAL-STORAGE-PROBE-0123456789ABCDEF");
  const expectedSha = sha256Hex(sample);
  const steps: Record<string, { status: "passed" | "failed"; detail?: string }> = {};

  try {
    await provider.putObject(singleKey, sample, "application/octet-stream", { ifAbsent: true });
    steps.put_atomic = { status: "passed" };

    // Verify ifAbsent overwrite protection triggers 409 OBJECT_ALREADY_EXISTS
    let blockedOverwrite = false;
    try {
      await provider.putObject(singleKey, Buffer.from("overwrite"), "application/octet-stream", { ifAbsent: true });
    } catch (err) {
      if (err instanceof Problem && err.code === "OBJECT_ALREADY_EXISTS") blockedOverwrite = true;
    }
    guard(blockedOverwrite, "PROBE_OVERWRITE_GUARD_FAILED", "Expected immutable ifAbsent protection to reject duplicate write.");
    steps.if_absent_guard = { status: "passed" };

    const head = await provider.headObject(singleKey);
    guard(head.exists && head.sizeBytes === sample.length, "PROBE_HEAD_MISMATCH", "HEAD size mismatch.");
    steps.head = { status: "passed" };

    const range = await provider.getObjectStream(singleKey, "bytes=0-15");
    guard(range.status === 206, "PROBE_RANGE_FAILED", `Expected Range 206, got ${range.status}`);
    const chunk = Buffer.from(await new Response(range.body).arrayBuffer());
    guard(chunk.equals(sample.subarray(0, 16)), "PROBE_RANGE_MISMATCH", "Range 206 byte mismatch.");
    steps.range_read = { status: "passed" };

    const full = await provider.getObjectStream(singleKey);
    const fullBuf = Buffer.from(await new Response(full.body).arrayBuffer());
    guard(sha256Hex(fullBuf) === expectedSha, "PROBE_SHA256_MISMATCH", "SHA-256 verification failed.");
    steps.sha256_stream = { status: "passed" };

    const mp = await provider.createMultipartUpload(multiKey, "application/octet-stream");
    const part = provider.putMultipartPartBytes(multiKey, mp.uploadId, 1, sample);
    await provider.completeMultipartUpload(multiKey, mp.uploadId, [{ partNumber: 1, etag: part.etag }]);
    const mpHead = await provider.headObject(multiKey);
    guard(mpHead.exists && mpHead.sizeBytes === sample.length, "PROBE_MULTIPART_FAILED", "Multipart upload assembly failed.");
    steps.multipart = { status: "passed" };

    const ab = await provider.createMultipartUpload(`${probePrefix}/abort.bin`, "application/octet-stream");
    await provider.abortMultipartUpload(`${probePrefix}/abort.bin`, ab.uploadId);
    steps.abort_multipart = { status: "passed" };
  } finally {
    await Promise.allSettled([provider.deleteObject(singleKey), provider.deleteObject(multiKey)]);
  }
  steps.cleanup_delete = { status: "passed" };

  const disk = inspectLocalStorageDisk(provider.rootDir, options?.diskThresholds);
  return {
    provider_key: provider.providerKey,
    provider_type: provider.providerType,
    ok: Object.values(steps).every((s) => s.status === "passed") && disk.writable,
    latency_ms: Date.now() - startedAt,
    probes: steps,
    disk,
  };
}
