"use client";

import { useEffect, useRef, useState } from "react";
import { Action, ErrorBlock, request, Tag } from "./ui";
import { useLocale } from "./locale-context";
import { playCaptureFeedbackTone } from "./capture-browser-preview";
import {
  clearPendingBrowserPhoto, getPendingBrowserPhoto, persistOriginalCaptureLocally, readPersistedCapture,
  sha256HexOfBlob, type BrowserPhotoCommand, type BrowserPhotoState, type PersistedCaptureBlobMeta,
} from "./capture-local-store";

type SavedPhoto = BrowserPhotoState & { meta: PersistedCaptureBlobMeta };
type StillCamera = { takePhoto(): Promise<Blob> };
type PendingGalleryImport = {
  id: string;
  command_id: string;
  checkpoint_code?: string | null;
  evidence_purpose?: string | null;
  max_files?: number;
};
const CAPTURE_POLL_MS = 1000;

function event(session: string, command: string, eventType: string, details: Record<string, unknown> = {}) {
  return request(`/staff/capture/commands/${command}/events`, "POST", {
    session_id: session, event_type: eventType, details,
  });
}

const BROWSER_VIDEO_MIME = "video/mp4";
const VIDEO_STOP_POLL_MS = 500;

async function recordOriginalVideo(track: MediaStreamTrack, command: BrowserPhotoCommand, endpoint: string,
  session: string, signal: AbortSignal, say: (cn: string, en: string) => string) {
  if (signal.aborted || track.readyState !== "live") throw new Error(say("相机已停止。", "Camera has stopped."));
  const recorder = new MediaRecorder(new MediaStream([track]), { mimeType: BROWSER_VIDEO_MIME });
  const chunks: Blob[] = [];
  const maxSec = Number(command.capture_params.max_duration_sec);
  if (!Number.isInteger(maxSec) || maxSec < 5 || maxSec > 600) {
    throw new Error(say("录像指令缺少有效时长。", "Recording command is missing a valid duration."));
  }

  const maxBytes = command.commercial_video?.max_size_bytes ?? 120_000_000;
  let bytes = 0;
  let started = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: Error | undefined;
  const stop = () => {
    if (recorder.state !== "inactive") recorder.stop();
  };
  const abort = () => { failure = new Error(say("录像中断。", "Recording interrupted.")); stop(); };
  try {
    await event(session, command.id, "recording_started");
    if (signal.aborted || track.readyState !== "live") throw new Error(say("相机已停止。", "Camera has stopped."));
    const actualCapturedAt = new Date().toISOString();
    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => {
        bytes += data.size;
        if (bytes > maxBytes) { failure = new Error(say("录像超过文件体积上限。", "Recording exceeded the maximum file size.")); stop(); }
        else if (data.size) chunks.push(data);
      };
      recorder.onerror = () => {
        failure = new Error(say("相机无法生成视频原件。", "Camera could not produce an original video file."));
        stop();
        reject(failure);
      };
      recorder.onstop = () => {
        if (failure || track.readyState !== "live") {
          reject(failure ?? new Error(say("录像因相机断开而中断。", "Recording interrupted because the camera disconnected.")));
          return;
        }
        const video = new Blob(chunks, { type: BROWSER_VIDEO_MIME });
        if (!video.size) { reject(new Error(say("没有生成可归档的视频原件。", "No archivable original video was produced."))); return; }
        resolve(video);
      };
      signal.addEventListener("abort", abort, { once: true });
      async function pollStop() {
        if (recorder.state === "inactive") return;
        try {
          const status = await request(`${endpoint}?recording=${command.id}`, "GET", undefined, undefined, signal);
          if (status.cancelled) { abort(); return; }
          if (status.stop_requested) { stop(); return; }
        } catch {
          // A temporary network interruption does not end the local recording.
        }
        if (recorder.state === "recording") pollTimer = setTimeout(pollStop, VIDEO_STOP_POLL_MS);
      }
      started = performance.now();
      recorder.start(500);
      timer = setTimeout(stop, maxSec * 1000);
      pollTimer = setTimeout(pollStop, VIDEO_STOP_POLL_MS);
    });
    return { blob, actualCapturedAt, video: { endedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started) } };
  } finally {
    clearTimeout(timer);
    clearTimeout(pollTimer);
    signal.removeEventListener("abort", abort);
    stop();
  }
}

async function archive(session: string, photo: SavedPhoto, say: (cn: string, en: string) => string) {
  const { command, meta, actualCapturedAt, video } = photo;
  const kind = video ? "video" : "photo";
  const blob = await readPersistedCapture(meta);
  if (blob.size !== meta.sizeBytes || await sha256HexOfBlob(blob) !== meta.sha256Hex) {
    throw new Error(say("本地原件完整性核对失败，已保留文件。", "Local original integrity check failed; file retained."));
  }
  const queued = await request("/staff/capture/local-queue", "POST", {
    capture_key: meta.captureKey, command_id: command.id, session_id: session,
    local_storage_backend: meta.backend, capture_source_kind: video ? "sensor_video_recording" : "sensor_still_image_capture",
    file_kind: kind, mime_type: meta.mimeType, file_size_bytes: meta.sizeBytes,
    expected_sha256: meta.sha256Hex, device_event_at: actualCapturedAt,
  });
  if (["ready_verified", "cleanup_eligible", "cleaned_on_device"].includes(queued.item.queue_state)) return true;
  const authorized = await request("/evidence/uploads/authorize", "POST", {
    capture_key: meta.captureKey, command_id: command.id, source_type: command.source_type,
    evidence_purpose: command.evidence_purpose, media_kind: kind, declared_mime: meta.mimeType,
    size_bytes: meta.sizeBytes, expected_sha256: meta.sha256Hex, device_id: command.device_id,
    actual_captured_at: actualCapturedAt, time_source: "device_wall_clock",
    ...(video ? { video_started_at: actualCapturedAt, video_ended_at: video.endedAt, actual_duration_ms: video.durationMs } : {}),
  });
  const evidenceId = authorized.evidence.id;
  if (authorized.storage) {
    const target = authorized.storage.upload;
    const response = await fetch(target.url, {
      method: "PUT", headers: target.headers, body: blob, signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error(say(`原件上传失败（HTTP ${response.status}）。`, `Original upload failed (HTTP ${response.status}).`));
    await request(`/evidence/${evidenceId}/complete`, "POST", {});
  }
  if (!authorized.storage && authorized.evidence.processing_state === "failed") {
    throw new Error(say("服务端未能验证视频原件，请在证据中心核对处理结果。", "Server failed to verify original video; check processing status in the evidence center."));
  }
  const result = await request(`/staff/capture/local-queue/${queued.item.id}/verify-evidence`, "POST", { evidence_id: evidenceId });
  if (result.queue_state === "quarantined") throw new Error(say("服务端已隔离这份原件，请从证据中心核实。", "Server quarantined this original file; verify in the evidence center."));
  return result.queue_state === "ready_verified";
}

export function BrowserPhotoReceiver({
  sessionId,
  deviceId,
  actorId,
  track,
  onCountdownTick,
  onCaptured,
  onRecordingState,
}: {
  sessionId: string;
  deviceId: string;
  actorId: string;
  track: MediaStreamTrack;
  onCountdownTick?: (secondsLeft: number | null) => void;
  onCaptured?: () => void;
  onRecordingState?: (startedAt: string | null) => void;
}) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => (zh ? cn : en);
  const scope = `${actorId}:${deviceId}`;
  const [loaded, setLoaded] = useState(false);
  const [photo, setPhoto] = useState<SavedPhoto>();
  const [archiving, setArchiving] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [galleryRequests, setGalleryRequests] = useState<PendingGalleryImport[]>([]);
  const [uploadingImport, setUploadingImport] = useState(false);
  const cbRef = useRef({ onCountdownTick, onCaptured, onRecordingState });
  cbRef.current = { onCountdownTick, onCaptured, onRecordingState };

  const canStillCapture = typeof window !== "undefined" && typeof (window as Window & { ImageCapture?: unknown }).ImageCapture === "function";

  useEffect(() => {
    let disposed = false;
    void getPendingBrowserPhoto(scope).then(saved => {
      if (disposed) return;
      setPhoto(saved);
      if (saved) setStatus(zh ? "有本地原件待确认，可继续归档。" : "Local original awaiting confirmation; resume archiving.");
      setLoaded(true);
    }).catch(() => {
      if (!disposed) setError(zh ? "无法读取本地归档记录，暂不可拍照。" : "Could not read local archive queue; capture disabled.");
    });
    return () => { disposed = true; };
  }, [scope, zh]);

  // Poll pending gallery import requests from PC (§114.2 & §114.4)
  useEffect(() => {
    let disposed = false;
    async function pollImports() {
      try {
        const res = await request(`/staff/capture/sessions/${sessionId}/events`);
        if (!disposed && Array.isArray(res?.pending_gallery_imports)) {
          setGalleryRequests(res.pending_gallery_imports);
        }
      } catch {
        // Non-blocking poll
      }
    }
    void pollImports();
    const timer = window.setInterval(() => void pollImports(), 2500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [sessionId]);

  async function submit(saved: SavedPhoto) {
    setError(undefined);
    setArchiving(true);
    try {
      const archived = await archive(sessionId, saved, say);
      if (archived) {
        await clearPendingBrowserPhoto(saved.meta.captureKey);
        setPhoto(undefined);
        playCaptureFeedbackTone("saved", true);
        setStatus(say("原件已归档并通过服务端校验。", "Original archived and verified by the server."));
      } else {
        setPhoto(saved);
        setStatus(say("已上传原件，等待服务端处理。", "Original uploaded; awaiting server processing."));
      }
    } catch (reason) {
      playCaptureFeedbackTone("error", true);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setArchiving(false);
    }
  }

  async function handleAuthorizedGalleryUpload(imp: PendingGalleryImport, file: File) {
    setUploadingImport(true);
    setError(undefined);
    try {
      await request(`/staff/capture/console/gallery-imports/${imp.id}/respond`, "POST", {
        session_id: sessionId,
        next_status: "selected",
        selected_files_count: 1,
      });
      const sha = await sha256HexOfBlob(file);
      const isVid = file.type.startsWith("video/");
      const captureKey = `GALLERY-${imp.id.slice(0, 8)}-${Date.now().toString(36)}`;
      const authorized = await request("/evidence/uploads/authorize", "POST", {
        capture_key: captureKey,
        command_id: imp.command_id,
        source_type: "gallery_import",
        evidence_purpose: imp.evidence_purpose ?? "inspection_shot",
        media_kind: isVid ? "video" : "photo",
        declared_mime: file.type || (isVid ? "video/mp4" : "image/jpeg"),
        size_bytes: file.size,
        expected_sha256: sha,
        device_id: deviceId,
        time_source: "gallery_import",
      });
      const evidenceId = authorized.evidence.id;
      if (authorized.storage?.upload?.url) {
        const putRes = await fetch(authorized.storage.upload.url, {
          method: "PUT",
          headers: authorized.storage.upload.headers,
          body: file,
          signal: AbortSignal.timeout(60000),
        });
        if (!putRes.ok) {
          throw new Error(say(`文件直传失败 (HTTP ${putRes.status})`, `Direct upload failed (HTTP ${putRes.status})`));
        }
        await request(`/evidence/${evidenceId}/complete`, "POST", {});
      }
      await request(`/staff/capture/console/gallery-imports/${imp.id}/respond`, "POST", {
        session_id: sessionId,
        next_status: "uploaded",
      });
      playCaptureFeedbackTone("saved", true);
      setGalleryRequests((prev) => prev.filter((x) => x.id !== imp.id));
      setStatus(say(`已授权导入并完成原件上传 (${file.name})。`, `Authorized import uploaded (${file.name}).`));
    } catch (reason) {
      playCaptureFeedbackTone("error", true);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setUploadingImport(false);
    }
  }

  useEffect(() => {
    if (!loaded || photo) return;
    const Controller = (window as Window & {
      ImageCapture?: new (videoTrack: MediaStreamTrack) => StillCamera;
    }).ImageCapture;
    const canRecord = typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(BROWSER_VIDEO_MIME);
    if (!Controller && !canRecord) {
      setStatus(zh ? "此浏览器无法直接获取照片或 MP4 视频原件，可使用下方原生相机/相册选图导入。" : "Use native camera or gallery picker below; direct Web ImageCapture is unavailable on this browser.");
      return;
    }
    let stopped = false;
    let timer: number | undefined;
    const abort = new AbortController();
    const base = `/staff/capture/sessions/${sessionId}/browser-photo`;
    const kind = canRecord ? (Controller ? "both" : "video") : "photo";
    const say = (cn: string, en: string) => (zh ? cn : en);
    async function poll() {
      let claimed: BrowserPhotoCommand | undefined;
      let localSaved = false;
      try {
        const pending = await getPendingBrowserPhoto(scope);
        if (stopped) return;
        if (pending) {
          setPhoto(pending);
          setStatus(say("有本地原件待确认，可继续归档。", "Local original awaiting confirmation; resume archiving."));
          return;
        }
        const { command_id } = await request(`${base}?kind=${kind}`, "GET", undefined, undefined, abort.signal);
        if (!command_id || stopped) return;
        claimed = await request(base, "POST", { command_id, kind });
        if (!claimed || stopped) return;
        const countdown = Number(claimed.capture_params.countdown_sec ?? 0);
        const commandId = claimed.id;
        const recording = claimed.capture_mode === "video";
        if (countdown > 0 && !recording) {
          for (let rem = countdown; rem > 0; rem--) {
            if (stopped) break;
            cbRef.current.onCountdownTick?.(rem);
            setStatus(say(`将在 ${rem} 秒后拍照。`, `Taking photo in ${rem}s.`));
            await new Promise<void>(resolve => {
              const t = window.setTimeout(resolve, 1000);
              abort.signal.addEventListener("abort", () => { window.clearTimeout(t); resolve(); }, { once: true });
            });
          }
          cbRef.current.onCountdownTick?.(null);
        } else {
          setStatus(recording ? say("准备录制视频…", "Preparing to record…") : say("正在拍照…", "Capturing photo…"));
        }
        if (stopped) return;
        let original: { blob: Blob; actualCapturedAt: string; video?: BrowserPhotoState["video"] };
        if (recording) {
          cbRef.current.onRecordingState?.(new Date().toISOString());
          setStatus(say("正在录制视频，电脑可提前停止。", "Recording. Use the computer to stop early."));
          original = await recordOriginalVideo(track, claimed, base, sessionId, abort.signal, say);
          cbRef.current.onRecordingState?.(null);
        } else {
          await event(sessionId, commandId, "capturing");
          if (stopped || track.readyState !== "live" || !Controller) throw new Error(say("相机已停止或不支持直接拍照。", "Camera stopped or ImageCapture unsupported."));
          const camera = new Controller(track);
          const blob = await camera.takePhoto();
          cbRef.current.onCaptured?.();
          original = { blob, actualCapturedAt: new Date().toISOString() };
        }
        const { blob, ...captureTime } = original;
        const capture = { command: claimed, ...captureTime };
        const meta = await persistOriginalCaptureLocally(commandId, blob, { scope, ...capture });
        localSaved = true;
        if (recording) await event(sessionId, commandId, "recording_stopped").catch(() => {});
        const saved = { ...capture, meta };
        if (!stopped) {
          setPhoto(saved);
          await archive(sessionId, saved, say).then(async archived => {
            if (archived) {
              await clearPendingBrowserPhoto(saved.meta.captureKey);
              setPhoto(undefined);
              playCaptureFeedbackTone("saved", true);
              setStatus(say("原件已归档并通过服务端校验。", "Original archived and verified by the server."));
            } else {
              setPhoto(saved);
              setStatus(say("已上传原件，等待服务端处理。", "Original uploaded; awaiting server processing."));
            }
          });
        }
      } catch (reason) {
        cbRef.current.onCountdownTick?.(null);
        cbRef.current.onRecordingState?.(null);
        if (stopped) return;
        if (claimed && !localSaved) {
          await event(sessionId, claimed.id, "failed").catch(() => {});
        }
        playCaptureFeedbackTone("error", true);
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (!stopped) timer = window.setTimeout(poll, CAPTURE_POLL_MS);
      }
    }
    void poll();
    return () => {
      stopped = true;
      cbRef.current.onCountdownTick?.(null);
      cbRef.current.onRecordingState?.(null);
      abort.abort();
      window.clearTimeout(timer);
    };
  // Restored captures are resubmitted explicitly and never trigger a second shutter.
  }, [loaded, photo, scope, sessionId, track, zh]);

  return (
    <div className="stack-xs">
      <div className="actions" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <Tag tone={canStillCapture ? "green" : "yellow"}>
          {canStillCapture ? say("支持高清原图直采", "HD still sensor ready") : say("浏览器无 ImageCapture，可用相册/系统相机导入", "Use native camera / gallery picker fallback")}
        </Tag>
        {photo && (
          <Action sm primary disabled={archiving} run={() => submit(photo)}>
            {say("继续上传待传原件", "Retry pending original upload")}
          </Action>
        )}
      </div>

      {status && <p role="status" className="small" style={{ color: "#e2e8f0", margin: 0 }}>{status}</p>}
      {error && <ErrorBlock error={error} />}

      {galleryRequests.map((imp) => (
        <div
          key={imp.id}
          className="panel stack-xs"
          style={{ background: "#1e293b", borderColor: "#3b82f6", color: "#f8fafc", padding: 10 }}
        >
          <strong className="small">
            {say("电脑请求授权选择相册文件上传", "PC requested authorized gallery file import")}
            {imp.checkpoint_code ? ` · ${imp.checkpoint_code}` : ""}
          </strong>
          <div className="actions">
            <label className="button sm primary" style={{ cursor: uploadingImport ? "wait" : "pointer" }}>
              {say("从系统相册选取照片/视频", "Pick photo/video from gallery")}
              <input
                type="file"
                accept="image/*,video/*"
                disabled={uploadingImport}
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleAuthorizedGalleryUpload(imp, f);
                  e.target.value = "";
                }}
              />
            </label>
            <button
              type="button"
              className="button sm ghost"
              disabled={uploadingImport}
              onClick={async () => {
                try {
                  await request(`/staff/capture/console/gallery-imports/${imp.id}/respond`, "POST", {
                    session_id: sessionId,
                    next_status: "declined_permission",
                    reason: "Operator cancelled gallery import on phone",
                  });
                  setGalleryRequests((prev) => prev.filter((x) => x.id !== imp.id));
                } catch {}
              }}
            >
              {say("暂不选择", "Decline")}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
