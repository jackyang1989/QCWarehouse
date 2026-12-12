"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, request } from "./ui";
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

export function PcBrowserPreview({ sessionId }: { sessionId: string }) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn:string,en:string) => zh ? cn : en;
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<Error>();
  const video = useRef<HTMLVideoElement>(null);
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
      "No video received. Keep this page open on the phone, check camera access and verify connectivity between both devices."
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

  return <div>
    <button type="button" className="button sm" onClick={() => {
      setError(undefined);
      setPlaying(false);
      setOpen(!open);
    }}>{open ? say("关闭实时预览", "Close live preview") : say("打开实时预览", "Open live preview")}</button>
    {error && <ErrorBlock error={zh && error instanceof PreviewError ? error.cn : error.message} />}
    {open && <>
      <p role="status">{playing ? say("实时预览已连接", "Live preview connected") : say("正在等待手机画面…", "Waiting for video from the phone…")}</p>
      <video ref={video} aria-label={say("手机实时预览", "Live phone preview")} autoPlay playsInline muted
        style={{ display: "block", width: "100%", maxHeight: "50vh", background: "#111827" }} />
    </>}
  </div>;
}

export function MobileBrowserCamera({ sessionId, deviceId, actorId }: { sessionId: string; deviceId: string; actorId: string }) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn:string,en:string) => zh ? cn : en;
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState(false);
  const [captureTrack, setCaptureTrack] = useState<MediaStreamTrack>();
  const [error, setError] = useState<Error>();
  const video = useRef<HTMLVideoElement>(null);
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
    const telemetry = (online: boolean) => request(`${sessionPath(sessionId)}/telemetry`, "POST", {
      control_channel_state: online ? "connected" : "disconnected",
      camera_permission_state: online ? "granted" : "unknown",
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
        // Only the newest request needs a connection. Earlier offers may come from a refreshed PC.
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

  return <div>
    <button type="button" className="button primary" onClick={() => {
      setError(undefined);
      setLive(false);
      setCaptureTrack(undefined);
      setOpen(!open);
    }}>{open ? say("关闭相机", "Turn off camera") : say("开启相机供电脑取景", "Enable camera for desktop preview")}</button>
    {error && <ErrorBlock error={zh && error instanceof PreviewError ? error.cn : error.message} />}
    {open && <>
      <p role="status">{live ? say("相机已开启，请在电脑打开实时预览。", "Camera is on. Open the live preview on the computer.") : say("正在等待相机权限…", "Waiting for camera permission…")}</p>
      <video ref={video} aria-label={say("本机相机预览", "Local camera preview")} autoPlay playsInline muted
        style={{ display: "block", width: "100%", maxHeight: "40vh", background: "#111827" }} />
      {live && captureTrack && <BrowserPhotoReceiver sessionId={sessionId} deviceId={deviceId} actorId={actorId} track={captureTrack} />}
    </>}
  </div>;
}
