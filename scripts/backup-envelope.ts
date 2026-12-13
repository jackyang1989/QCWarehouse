import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { guard, Problem } from "../packages/core/common";
import type { ObjectStorageProvider } from "../packages/core/object-storage";

export type BackupReader = Pick<ObjectStorageProvider, "getObjectStream">;
export const archiveLimit = 128 * 1024 * 1024;
const magic = Buffer.from("QCWBA01");
const overhead = magic.length + 12 + 16;

export async function readBounded(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      guard(received <= maxBytes, "BACKUP_SIZE_LIMIT", "Archive item exceeds the runner's bounded upload limit.", 422);
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// Never store these credentials in the database being backed up. Require the
// external secret store to supply the exact key version selected by policy.
export function backupEnvelope(version: string) {
  const encoded = process.env.QCW_BACKUP_KEY_BASE64 ?? "";
  const key = Buffer.from(encoded, "base64");
  guard(version && version === process.env.QCW_BACKUP_KEY_VERSION && key.length === 32 && key.toString("base64") === encoded,
    "BACKUP_ENCRYPTION_KEY_REQUIRED", "A matching external backup key version is required.", 422);
  function aad(path: string) {
    return Buffer.from(JSON.stringify(["QCWBA01", version, path]));
  }
  return {
    encrypt(path: string, bytes: Buffer) {
      guard(bytes.length <= archiveLimit, "BACKUP_SIZE_LIMIT", "Archive item exceeds the runner's bounded upload limit.", 422);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(path));
      const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([magic, iv, cipher.getAuthTag(), ciphertext]);
    },
    reader(provider: BackupReader): BackupReader {
      return {
        async getObjectStream(path: string) {
          const result = await provider.getObjectStream(path);
          const bytes = await readBounded(result.body, archiveLimit + overhead);
          guard(bytes.length >= overhead && bytes.subarray(0, magic.length).equals(magic),
            "BACKUP_INTEGRITY_MISMATCH", "Encrypted archive header mismatch.", 422);
          let plaintext: Buffer;
          try {
            const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(magic.length, magic.length + 12));
            decipher.setAAD(aad(path));
            decipher.setAuthTag(bytes.subarray(overhead - 16, overhead));
            plaintext = Buffer.concat([decipher.update(bytes.subarray(overhead)), decipher.final()]);
          } catch {
            // The initial tag cannot distinguish a wrong key from altered bytes.
            throw new Problem("BACKUP_AUTHENTICATION_UNCONFIRMED", "Archive authentication was not confirmed.", 422);
          }
          return { ...result, contentLength: plaintext.length, body: new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(plaintext); controller.close(); },
          }) };
        },
      };
    },
  };
}
