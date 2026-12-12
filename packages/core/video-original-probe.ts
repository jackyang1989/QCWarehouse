import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { guard, Problem } from "./common";
import type { CommercialVideoSpec } from "./commercial-video";

const runFile = promisify(execFile);
const DEFAULT_VIDEO_LIMIT_BYTES = 120_000_000;

export async function measureVideoOriginal(
  body: ReadableStream<Uint8Array>, originalSha256: string, spec?: CommercialVideoSpec,
) {
  const directory = await mkdtemp(join(tmpdir(), "qcw-video-"));
  try {
    const file = join(directory, "video.mp4");
    const sha = createHash("sha256");
    let bytes = 0;
    await pipeline(
      Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > (spec?.max_size_bytes ?? DEFAULT_VIDEO_LIMIT_BYTES)) {
            callback(new Problem("VIDEO_ORIGINAL_TOO_LARGE", "The video original exceeds the permitted file size.", 422));
            return;
          }
          sha.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(file, { mode: 0o600, flags: "wx" }),
      { signal: AbortSignal.timeout(90_000) },
    );
    guard(sha.digest("hex") === originalSha256, "ORIGINAL_DIGEST_MISMATCH", "The video original failed SHA-256 verification.", 422);
    let stdout: string;
    try {
      // Disable external data references and accept only the ISO BMFF demuxer.
      ({ stdout } = await runFile(process.env.QCW_FFPROBE_PATH || "ffprobe", [
        "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0",
        "-select_streams", "v:0", "-show_entries",
        "stream=width,height:format=duration,start_time:packet=pts_time,duration_time", "-of", "json", file,
      ], { timeout: 20_000, maxBuffer: 8_000_000 }));
    } catch (error) {
      throw new Problem((error as NodeJS.ErrnoException).code === "ENOENT" ? "VIDEO_PROBE_UNAVAILABLE" : "VIDEO_ORIGINAL_INVALID",
        "The video original could not be independently measured.", 422);
    }
    const result = JSON.parse(stdout) as {
      streams?: { width?: number; height?: number }[];
      format?: { duration?: string };
      packets?: { pts_time?: string; duration_time?: string }[];
    };
    const stream = result.streams?.[0];
    let first = Infinity;
    let last = -Infinity;
    for (const packet of result.packets ?? []) {
      const pts = Number(packet.pts_time);
      const duration = Number(packet.duration_time);
      if (!Number.isFinite(pts)) continue;
      first = Math.min(first, pts);
      last = Math.max(last, pts + (Number.isFinite(duration) && duration > 0 ? duration : 0));
    }
    const packetDuration = last - first;
    const formatDuration = Number(result.format?.duration);
    const durationMs = Math.round(Math.max(packetDuration, Number.isFinite(formatDuration) ? formatDuration : 0) * 1000);
    const width = stream?.width ?? 0;
    const height = stream?.height ?? 0;
    guard(packetDuration > 0 && Number.isSafeInteger(durationMs) && durationMs > 0 && width > 0 && height > 0,
      "VIDEO_ORIGINAL_INVALID", "The original contains no measurable video track.", 422);
    if (spec) {
      guard(durationMs <= spec.max_duration_sec * 1000, "VIDEO_DURATION_EXCEEDED", "The measured clip exceeds the purchased duration limit.", 422);
      guard(Math.min(width,height) >= Math.min(spec.min_width,spec.min_height) &&
        Math.max(width,height) >= Math.max(spec.min_width,spec.min_height), "VIDEO_RESOLUTION_TOO_LOW",
      "The measured resolution is below the purchased minimum.", 422);
    }
    return { measured_video_duration_ms: durationMs, width, height, original_preserved: true };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
