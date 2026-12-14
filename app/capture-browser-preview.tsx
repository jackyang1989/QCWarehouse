"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, request, Tag } from "./ui";
import { BrowserPhotoReceiver } from "./capture-browser-photo";

const SIGNAL_POLL_MS = 800;
const HEARTBEAT_MS = 5000;
const ICE_GATHER_MS = 5000;
const PREVIEW_TIMEOUT_MS = 20000;
export const CAPTURE_HEARTBEAT_MAX_AGE_MS = 15000;

type PeerSide = "pc_controller" | "mobile_camera";
type BrowserSignal = {
  seq: string;
  signal_type: string;
  payload_json: { negotiation_id?: string; description?: RTCSessionDescriptionInit };
};

// Keep both messages with the failure: switching language should never
// restart an active stream, request new camera access or send a signal.
class PreviewError extends Error {
  constructor(readonly cn: string, en: string) { super(en); }
}
function message(error: unknown) {
  return error instanceof Error ? error : new PreviewError("无线预览失败，请重试。", "Preview failed. Try again.");
}

function sessionPath(id: string) {
  return `/staff/capture/sessions/${id}`;
}

export function playCaptureFeedbackTone(kind: "tick" | "shutter" | "saved" | "error", enabled = true) {
  if (!enabled || typeof window === "undefined") return;
  try {
    const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    const now = ctx.currentTime;
    if (kind === "tick") {
      osc.frequency.setValueAtTime(660, now);
      gain.gain.setValueAtTime(0.06, now);
      osc.start(now);
      osc.stop(now + 0.06);
    } else if (kind === "shutter") {
      osc.frequency.setValueAtTime(1040, now);
      gain.gain.setValueAtTime(0.1, now);
      osc.start(now);
      osc.stop(now + 0.11);
    } else if (kind === "saved") {
      osc.frequency.setValueAtTime(587, now);
      osc.frequency.setValueAtTime(880, now + 0.08);
      gain.gain.setValueAtTime(0.08, now);
      osc.start(now);
      osc.stop(now + 0.18);
    } else {
      osc.frequency.setValueAtTime(240, now);
      gain.gain.setValueAtTime(0.09, now);
      osc.start(now);
      osc.stop(now + 0.2);
    }
    osc.onended = () => { void ctx.close().catch(() => {}); };
  } catch {
    // Ignore browser autoplay / audio context restrictions
  }
}

export function formatRecDuration(startedAt: string | null | undefined, nowMs: number): string {
  if (!startedAt) return "00:00";
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(startedAt)) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function postSignal(id: string, sender: PeerSide, kind: "offer" | "answer" | "bye",
  negotiationId: string, description?: RTCSessionDescriptionInit) {
  return request(`${sessionPath(id)}/rtc-signals`, "POST", {
    sender_side: sender, signal_type: kind,
    payload: { negotiation_id: negotiationId, description },
  });
}

function collectCandidates(peer: RTCPeerConnection) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timeout);
      peer.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (peer.iceGatheringState === "complete") finish();
    };
    const timeout = window.setTimeout(finish, ICE_GATHER_MS);
    peer.addEventListener("icegatheringstatechange", onChange);
  });
}

async function createPeer(sessionId: string) {
  if (!window.isSecureContext || typeof RTCPeerConnection !== "function") {
    throw new PreviewError("请通过 HTTPS 在支持 WebRTC 的浏览器中打开本页。", "Open this page over HTTPS in a browser that supports WebRTC.");
  }
  const { ice_servers } = await request(`${sessionPath(sessionId)}/rtc-credentials`, "POST", {});
  return new RTCPeerConnection({ iceServers: ice_servers });
}

function pollSignals(sessionId: string, sender: PeerSide, handle: (signals: BrowserSignal[]) => Promise<void>,
  failed: (error: unknown) => void) {
  const controller = new AbortController();
  let cursor = "0";
  let timer: number | undefined;
  async function poll() {
    try {
      const query = new URLSearchParams({ sender, after: cursor });
      const { signals } = await request(`${sessionPath(sessionId)}/rtc-signals?${query}`, "GET",
        undefined, undefined, controller.signal) as { signals: BrowserSignal[] };
      if (controller.signal.aborted) return;
      if (signals.length) {
        cursor = String(signals[signals.length - 1].seq);
        await handle(signals);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, SIGNAL_POLL_MS);
    } catch (error) {
      if (!controller.signal.aborted) failed(error);
    }
  }
  void poll();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}

export function PcBrowserPreview({
  sessionId,
  rotationDeg = 0,
  showGrid = false,
  enlarged = false,
  cameraLabel,
  recordingStartedAt,
  supportsTapFocus = false,
  onTapFocus,
}: {
  sessionId: string;
  rotationDeg?: 0 | 90 | 180 | 270;
  showGrid?: boolean;
  enlarged?: boolean;
  cameraLabel?: string;
  recordingStartedAt?: string | null;
  supportsTapFocus?: boolean;
  onTapFocus?: (x: number, y: number) => void;
}) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => (zh ? cn : en);
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<Error>();
  const [focusPt, setFocusPt] = useState<{ x: number; y: number } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!recordingStartedAt) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [recordingStartedAt]);

  useEffect(() => {
    if (!open) return;
    const player = video.current;
    const negotiationId = crypto.randomUUID();
    let disposed = false;
    let offered = false;
    let peer: RTCPeerConnection | undefined;
    let stopPoll: (() => void) | undefined;
    function fail(reason: unknown) {
      if (disposed) return;
      setError(message(reason));
      setPlaying(false);
      setOpen(false);
    }
    const timer = window.setTimeout(() => fail(new PreviewError(
      "未收到手机画面。请确认相机已开启、页面保持前台，且两台设备网络互通。",
      "No video received. Keep this page open on the phone, check camera access and verify connectivity between both devices.",
    )), PREVIEW_TIMEOUT_MS);
    if (player) player.onplaying = () => {
      window.clearTimeout(timer);
      setPlaying(true);
    };

    async function start() {
      const connection = await createPeer(sessionId);
      if (disposed) {
        connection.close();
        return;
      }
      peer = connection;
      connection.ontrack = ({ track, streams }) => {
        if (disposed || !player) return;
        player.srcObject = streams[0] ?? new MediaStream([track]);
        void player.play().catch(fail);
      };
      connection.onconnectionstatechange = () => {
        if (["failed", "disconnected"].includes(connection.connectionState)) {
          fail(new PreviewError("预览连接已断开，请确认手机在线后重新打开。", "Preview disconnected. Check the phone is online and reopen the preview."));
        }
      };
      connection.addTransceiver("video", { direction: "recvonly" });
      await connection.setLocalDescription(await connection.createOffer());
      await collectCandidates(connection);
      if (disposed || !connection.localDescription) return;
      offered = true;
      await postSignal(sessionId, "pc_controller", "offer", negotiationId, connection.localDescription.toJSON());
      if (disposed) {
        void postSignal(sessionId, "pc_controller", "bye", negotiationId).catch(() => {});
        return;
      }
      stopPoll = pollSignals(sessionId, "mobile_camera", async (signals) => {
        for (const signal of signals) {
          const { negotiation_id, description } = signal.payload_json;
          if (negotiation_id !== negotiationId) continue;
          if (signal.signal_type === "bye") {
            fail(new PreviewError("手机已关闭相机。", "The phone camera is off."));
            return;
          }
          if (signal.signal_type === "answer" && description?.type === "answer" &&
              connection.signalingState === "have-local-offer") {
            await connection.setRemoteDescription(description);
          }
        }
      }, fail);
    }
    void start().catch(fail);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      stopPoll?.();
      peer?.close();
      if (player) {
        player.onplaying = null;
        player.srcObject = null;
      }
      if (offered) void postSignal(sessionId, "pc_controller", "bye", negotiationId).catch(() => {});
    };
  }, [open, sessionId]);

  return (
    <div className={`capture-stage${enlarged ? " is-enlarged" : ""}`}>
      <div className="capture-hud-top">
        <div className="actions" style={{ alignItems: "center", gap: 6 }}>
          {cameraLabel && <strong>{cameraLabel}</strong>}
          {!open && <Tag tone="gray">{say("预览未开启", "Preview off")}</Tag>}
          {open && !playing && <Tag tone="yellow">{say("连接实时画面中…", "Connecting…")}</Tag>}
          {open && playing && <Tag tone="green">● LIVE</Tag>}
          {recordingStartedAt && (
            <Tag tone="red">● REC {formatRecDuration(recordingStartedAt, nowMs)}</Tag>
          )}
          {rotationDeg !== 0 && <Tag tone="outline">{rotationDeg}°</Tag>}
        </div>
        <button
          type="button"
          className={`button sm ${open ? "ghost" : "primary"}`}
          onClick={() => {
            setError(undefined);
            setPlaying(false);
            setOpen(!open);
          }}
        >
          {open ? say("关闭实时预览", "Close live preview") : say("打开实时预览", "Open live preview")}
        </button>
      </div>

      {error && (
        <div style={{ padding: 10 }}>
          <ErrorBlock error={zh && error instanceof PreviewError ? error.cn : error.message} />
        </div>
      )}

      {open ? (
        <div
          className="capture-video-box"
          style={{ cursor: supportsTapFocus && onTapFocus ? "crosshair" : "default" }}
          onClick={(e) => {
            if (!supportsTapFocus || !onTapFocus) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const nx = Math.max(0, Math.min(1, Number(((e.clientX - rect.left) / rect.width).toFixed(3))));
            const ny = Math.max(0, Math.min(1, Number(((e.clientY - rect.top) / rect.height).toFixed(3))));
            setFocusPt({ x: nx, y: ny });
            window.setTimeout(() => setFocusPt(null), 1200);
            onTapFocus(nx, ny);
          }}
        >
          <video
            ref={video}
            aria-label={say("手机实时预览", "Live phone preview")}
            autoPlay
            playsInline
            muted
            style={{ transform: `rotate(${rotationDeg}deg)` }}
          />
          {showGrid && <div className="capture-grid-overlay" aria-hidden="true" />}
          {focusPt && (
            <div
              className="capture-focus-reticle"
              style={{ left: `${focusPt.x * 100}%`, top: `${focusPt.y * 100}%` }}
              aria-hidden="true"
            />
          )}
        </div>
      ) : (
        <div className="capture-video-box" style={{ minHeight: enlarged ? 240 : 120, padding: 16 }}>
          <span className="small" style={{ color: "#94a3b8", textAlign: "center" }}>
            {say(
              "按需点击右上角「打开实时预览」建立低延迟取景流；可直接下发拍照/延时/录像指令，预览断开不会阻断质检录入。",
              "Click “Open live preview” when framing is needed. Shutter, timer and video commands remain independent.",
            )}
          </span>
        </div>
      )}
    </div>
  );
}

export function MobileBrowserCamera({
  sessionId,
  deviceId,
  actorId,
  deviceCode,
  cameraRole,
  workstationCode,
}: {
  sessionId: string;
  deviceId: string;
  actorId: string;
  deviceCode?: string;
  cameraRole?: string;
  workstationCode?: string;
}) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => (zh ? cn : en);
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState(false);
  const [captureTrack, setCaptureTrack] = useState<MediaStreamTrack>();
  const [error, setError] = useState<Error>();
  const [countdownLeft, setCountdownLeft] = useState<number | null>(null);
  const [recordingStartedAt, setRecordingStartedAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [online, setOnline] = useState(() => (typeof navigator !== "undefined" ? navigator.onLine : true));
  const [wakeStatus, setWakeStatus] = useState<"active" | "unsupported" | "released">("released");
  const [storageFreeLabel, setStorageFreeLabel] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const onNet = () => setOnline(navigator.onLine);
    window.addEventListener("online", onNet);
    window.addEventListener("offline", onNet);
    return () => {
      window.removeEventListener("online", onNet);
      window.removeEventListener("offline", onNet);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const refreshStorage = async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        if (active && est?.quota && est.usage !== undefined) {
          const freeMb = Math.max(0, Math.round((est.quota - est.usage) / (1024 * 1024)));
          setStorageFreeLabel(freeMb >= 1024 ? `${(freeMb / 1024).toFixed(1)} GB` : `${freeMb} MB`);
        }
      } catch {
        if (active) setStorageFreeLabel(null);
      }
    };
    void refreshStorage();
    const timer = window.setInterval(() => void refreshStorage(), 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  // Real Screen WakeLock while camera is open in foreground (§113.3 honest reporting)
  useEffect(() => {
    if (!open) {
      setWakeStatus("released");
      return;
    }
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void>; addEventListener(e: string, cb: () => void): void }> } };
    if (!nav.wakeLock) {
      setWakeStatus("unsupported");
      return;
    }
    let sentinel: { release(): Promise<void>; addEventListener(e: string, cb: () => void): void } | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible" || !nav.wakeLock) return;
      try {
        sentinel = await nav.wakeLock.request("screen");
        if (cancelled) {
          await sentinel.release();
          return;
        }
        setWakeStatus("active");
        sentinel.addEventListener("release", () => {
          if (!cancelled) setWakeStatus("released");
        });
      } catch {
        if (!cancelled) setWakeStatus("released");
      }
    };
    const onVis = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
      void sentinel?.release().catch(() => {});
    };
  }, [open]);

  useEffect(() => {
    if (!recordingStartedAt) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [recordingStartedAt]);

  useEffect(() => {
    if (!open) return;
    const player = video.current;
    let disposed = false;
    let stream: MediaStream | undefined;
    let peer: RTCPeerConnection | undefined;
    let negotiationId: string | undefined;
    let stopPoll: (() => void) | undefined;
    let heartbeat: number | undefined;
    let announced = false;
    const telemetry = (isOnline: boolean) => request(`${sessionPath(sessionId)}/telemetry`, "POST", {
      control_channel_state: isOnline ? "connected" : "disconnected",
      camera_permission_state: isOnline ? "granted" : "unknown",
    });
    function fail(reason: unknown) {
      if (disposed) return;
      setError(message(reason));
      setLive(false);
      setOpen(false);
    }
    async function sendHeartbeat() {
      await telemetry(true);
      if (disposed) {
        await telemetry(false);
        return;
      }
      heartbeat = window.setTimeout(() => void sendHeartbeat().catch(fail), HEARTBEAT_MS);
    }
    async function start() {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new PreviewError("相机需要可信的 HTTPS 连接，请核对网站证书和浏览器支持情况。", "Camera access requires a trusted HTTPS connection and a supported browser.");
      }
      const camera = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (disposed) {
        camera.getTracks().forEach(track => track.stop());
        return;
      }
      stream = camera;
      for (const track of camera.getVideoTracks()) {
        track.onended = () => fail(new PreviewError("相机已停用，请检查权限后重新开启。", "Camera stopped. Check permissions before reopening."));
      }
      if (player) player.srcObject = camera;
      announced = true;
      await sendHeartbeat();
      if (disposed) return;
      setLive(true);
      setCaptureTrack(camera.getVideoTracks()[0]);
      stopPoll = pollSignals(sessionId, "pc_controller", async (signals) => {
        let newest: BrowserSignal | undefined;
        for (const signal of signals) {
          const id = signal.payload_json.negotiation_id;
          if (id && (signal.signal_type === "offer" ||
              (signal.signal_type === "bye" && id === (newest?.payload_json.negotiation_id ?? negotiationId)))) {
            newest = signal;
          }
        }
        if (!newest || disposed) return;
        const { negotiation_id, description } = newest.payload_json;
        if (newest.signal_type === "bye") {
          peer?.close();
          peer = undefined;
          negotiationId = undefined;
          return;
        }
        if (newest.signal_type !== "offer" || description?.type !== "offer" || !negotiation_id) return;
        peer?.close();
        const connection = await createPeer(sessionId);
        if (disposed) {
          connection.close();
          return;
        }
        peer = connection;
        negotiationId = negotiation_id;
        await connection.setRemoteDescription(description);
        for (const track of camera.getVideoTracks()) connection.addTrack(track, camera);
        await connection.setLocalDescription(await connection.createAnswer());
        await collectCandidates(connection);
        if (!disposed && connection.localDescription) {
          await postSignal(sessionId, "mobile_camera", "answer", negotiation_id, connection.localDescription.toJSON());
        }
      }, fail);
    }
    void start().catch(fail);
    return () => {
      disposed = true;
      stopPoll?.();
      window.clearTimeout(heartbeat);
      peer?.close();
      stream?.getTracks().forEach(track => track.stop());
      if (player) player.srcObject = null;
      if (announced) void telemetry(false).catch(() => {});
      if (negotiationId) void postSignal(sessionId, "mobile_camera", "bye", negotiationId).catch(() => {});
    };
  }, [open, sessionId]);

  return (
    <div className="mobile-capture-fullscreen">
      <div className="mobile-capture-hud">
        <div className="actions" style={{ gap: 6, alignItems: "center" }}>
          <strong>{deviceCode ?? say("机位相机", "Camera")}{cameraRole ? ` · ${cameraRole}` : ""}</strong>
          {workstationCode && <Tag tone="blue">{workstationCode}</Tag>}
          <Tag tone={online ? "green" : "red"}>{online ? say("网络在线", "Online") : say("离线保存", "Offline")}</Tag>
          <Tag tone={wakeStatus === "active" ? "green" : "gray"}>
            {wakeStatus === "active"
              ? say("屏幕常亮中", "Wake lock on")
              : wakeStatus === "unsupported"
                ? say("常亮未支持", "Wake lock N/A")
                : say("保持前台运行", "Keep screen active")}
          </Tag>
          <Tag tone="outline">
            {storageFreeLabel ? say(`可用空间 ${storageFreeLabel}`, `Free ${storageFreeLabel}`) : say("容量未知", "Storage unknown")}
          </Tag>
        </div>
        <button
          type="button"
          className={`button sm ${open ? "danger" : "primary"}`}
          onClick={() => {
            setError(undefined);
            setLive(false);
            setCaptureTrack(undefined);
            setCountdownLeft(null);
            setRecordingStartedAt(null);
            setOpen(!open);
          }}
        >
          {open ? say("关闭相机", "Turn off camera") : say("开启相机供电脑取景", "Enable camera for desktop preview")}
        </button>
      </div>

      {error && <ErrorBlock error={zh && error instanceof PreviewError ? error.cn : error.message} />}

      {open ? (
        <>
          <div className="mobile-capture-viewfinder">
            <video ref={video} aria-label={say("本机相机预览", "Local camera preview")} autoPlay playsInline muted />
            {countdownLeft !== null && countdownLeft > 0 && (
              <div className="mobile-capture-countdown" role="status">
                <strong>{countdownLeft}</strong>
              </div>
            )}
            {recordingStartedAt && (
              <div style={{ position: "absolute", top: 10, left: 10 }}>
                <Tag tone="red">● {say("正在录像", "REC")} {formatRecDuration(recordingStartedAt, nowMs)}</Tag>
              </div>
            )}
          </div>
          <p role="status" className="small" style={{ color: "#cbd5e1", margin: 0 }}>
            {live
              ? say("相机已就绪，电脑可直接点击拍照/延时/录像；请保持此页面在前台并接通电源。", "Camera ready for remote shutter & video from PC. Keep page in foreground.")
              : say("正在等待相机权限…", "Waiting for camera permission…")}
          </p>
          {live && captureTrack && (
            <BrowserPhotoReceiver
              sessionId={sessionId}
              deviceId={deviceId}
              actorId={actorId}
              track={captureTrack}
              onCountdownTick={(sec) => {
                setCountdownLeft(sec);
                if (sec && sec > 0) playCaptureFeedbackTone("tick", true);
              }}
              onCaptured={() => playCaptureFeedbackTone("shutter", true)}
              onRecordingState={(startedAt) => setRecordingStartedAt(startedAt)}
            />
          )}
        </>
      ) : (
        <div className="capture-video-box" style={{ minHeight: 160, padding: 16, borderRadius: 10 }}>
          <span className="small" style={{ color: "#94a3b8", textAlign: "center" }}>
            {say(
              "配对会话已激活。点击右上角「开启相机供电脑取景」进入全屏取景模式，接收电脑快门与选图请求。",
              "Session active. Tap “Enable camera for desktop preview” to start full-screen capture.",
            )}
          </span>
        </div>
      )}
    </div>
  );
}
