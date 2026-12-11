"use client";

import { useEffect, useState } from "react";
import { Action, ErrorBlock, request } from "./ui";
import {
  clearPendingBrowserPhoto, getPendingBrowserPhoto, persistOriginalCaptureLocally, readPersistedCapture,
  sha256HexOfBlob, type BrowserPhotoCommand, type BrowserPhotoState, type PersistedCaptureBlobMeta,
} from "./capture-local-store";

type SavedPhoto = BrowserPhotoState & { meta: PersistedCaptureBlobMeta };
type StillCamera = { takePhoto(): Promise<Blob> };
const CAPTURE_POLL_MS = 1000;

function event(session: string, command: string, eventType: string, details: Record<string, unknown> = {}) {
  return request(`/staff/capture/commands/${command}/events`, "POST", {
    session_id: session, event_type: eventType, details,
  });
}

async function archive(session: string, photo: SavedPhoto) {
  const { command, meta, actualCapturedAt } = photo;
  const blob = await readPersistedCapture(meta);
  if (blob.size !== meta.sizeBytes || await sha256HexOfBlob(blob) !== meta.sha256Hex) {
    throw new Error("本地原件完整性核对失败，已保留文件。");
  }
  const queued = await request("/staff/capture/local-queue", "POST", {
    capture_key: meta.captureKey, command_id: command.id, session_id: session,
    local_storage_backend: meta.backend, capture_source_kind: "sensor_still_image_capture",
    file_kind: "photo", mime_type: meta.mimeType, file_size_bytes: meta.sizeBytes,
    expected_sha256: meta.sha256Hex, device_event_at: actualCapturedAt,
  });
  if (["ready_verified", "cleanup_eligible", "cleaned_on_device"].includes(queued.item.queue_state)) return true;
  const authorized = await request("/evidence/uploads/authorize", "POST", {
    capture_key: meta.captureKey, command_id: command.id, source_type: command.source_type,
    evidence_purpose: command.evidence_purpose, media_kind: "photo", declared_mime: meta.mimeType,
    size_bytes: meta.sizeBytes, expected_sha256: meta.sha256Hex, device_id: command.device_id,
    actual_captured_at: actualCapturedAt, time_source: "device_wall_clock",
  });
  const evidenceId = authorized.evidence.id;
  if (authorized.storage) {
    const target = authorized.storage.upload;
    const response = await fetch(target.url, {
      method: "PUT", headers: target.headers, body: blob, signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error(`原件上传失败（HTTP ${response.status}）。`);
    await request(`/evidence/${evidenceId}/complete`, "POST", {});
  }
  const result = await request(`/staff/capture/local-queue/${queued.item.id}/verify-evidence`, "POST", { evidence_id: evidenceId });
  if (result.queue_state === "quarantined") throw new Error("服务端已隔离这份原件，请从证据中心核实。");
  return result.queue_state === "ready_verified";
}

export function BrowserPhotoReceiver({ sessionId, deviceId, actorId, track }: {
  sessionId: string; deviceId: string; actorId: string; track: MediaStreamTrack;
}) {
  const scope = `${actorId}:${deviceId}`;
  const [loaded, setLoaded] = useState(false);
  const [photo, setPhoto] = useState<SavedPhoto>();
  const [archiving, setArchiving] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let disposed = false;
    void getPendingBrowserPhoto(scope).then(saved => {
      if (disposed) return;
      setPhoto(saved);
      if (saved) setStatus("有本地原件待确认，可继续归档。");
      setLoaded(true);
    }).catch(() => {
      if (!disposed) setError("无法读取本地归档记录，暂不可拍照。");
    });
    return () => { disposed = true; };
  }, [scope]);

  async function submit(saved: SavedPhoto) {
    setError(undefined);
    setArchiving(true);
    try {
      const archived = await archive(sessionId, saved);
      if (archived) {
        await clearPendingBrowserPhoto(saved.meta.captureKey);
        setPhoto(undefined);
        setStatus("原件已归档并通过服务端校验。");
      } else {
        setPhoto(saved);
        setStatus("已上传原件，等待服务端处理。");
      }
    } finally {
      setArchiving(false);
    }
  }

  useEffect(() => {
    if (!loaded || photo) return;
    const Controller = (window as Window & {
      ImageCapture?: new (videoTrack: MediaStreamTrack) => StillCamera;
    }).ImageCapture;
    if (!Controller) {
      setStatus("此浏览器无法直接获取相机原件，请使用支持相机原件的设备。");
      return;
    }
    let stopped = false;
    let timer: number | undefined;
    const abort = new AbortController();
    const base = `/staff/capture/sessions/${sessionId}/browser-photo`;
    async function poll() {
      let claimed: BrowserPhotoCommand | undefined;
      let localSaved = false;
      try {
        const pending = await getPendingBrowserPhoto(scope);
        if (stopped) return;
        if (pending) {
          setPhoto(pending);
          setStatus("有本地原件待确认，可继续归档。");
          return;
        }
        const { command_id } = await request(base, "GET", undefined, undefined, abort.signal);
        if (!command_id || stopped) return;
        claimed = await request(base, "POST", { command_id });
        if (!claimed || stopped) return;
        const countdown = Number(claimed.capture_params.countdown_sec ?? 0);
        const commandId = claimed.id;
        setStatus(countdown ? `将在 ${countdown} 秒后拍照。` : "正在拍照…");
        await new Promise<void>(resolve => {
          const timeout = window.setTimeout(resolve, countdown * 1000);
          abort.signal.addEventListener("abort", () => { window.clearTimeout(timeout); resolve(); }, { once: true });
        });
        if (stopped) return;
        await event(sessionId, commandId, "capturing");
        if (stopped || track.readyState !== "live") throw new Error("相机已停止。");
        const camera = new Controller!(track);
        const blob = await camera.takePhoto();
        const actualCapturedAt = new Date().toISOString();
        const meta = await persistOriginalCaptureLocally(commandId, blob, { scope, command: claimed, actualCapturedAt });
        localSaved = true;
        const saved = { command: claimed, meta, actualCapturedAt };
        if (!stopped) {
          setPhoto(saved);
          await submit(saved);
        }
      } catch (reason) {
        if (stopped) return;
        if (claimed && !localSaved) {
          await event(sessionId, claimed.id, "failed").catch(() => {});
        }
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (!stopped) timer = window.setTimeout(poll, CAPTURE_POLL_MS);
      }
    }
    void poll();
    return () => {
      stopped = true;
      abort.abort();
      window.clearTimeout(timer);
    };
  // Restored captures are resubmitted explicitly and never trigger a second shutter.
  }, [loaded, photo, scope, sessionId, track]);

  return <div className="stack">
    {status && <p role="status">{status}</p>}
    {error && <ErrorBlock error={error} />}
    {photo && <Action disabled={archiving} run={() => submit(photo)}>核对或继续归档原件</Action>}
  </div>;
}
