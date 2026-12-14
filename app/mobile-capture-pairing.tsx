"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { MobileBrowserCamera } from "./capture-browser-preview";
import { ErrorBlock, Form, Panel, request, Tag, text, useLoad, type Row } from "./ui";

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
};

function extractCapturePairingInput(raw: string): { token?: string; manual_code?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed, window.location.origin);
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
    const hashToken = hashParams.get("capture") || u.searchParams.get("capture");
    if (hashToken && /^[\w-]{43}$/.test(hashToken)) {
      return { token: hashToken };
    }
  } catch {
    // Not a URL; check raw token or 8-char backup code
  }
  if (/^[\w-]{43}$/.test(trimmed)) return { token: trimmed };
  if (/^[A-Za-z0-9]{6,8}$/.test(trimmed)) return { manual_code: trimmed.toUpperCase() };
  return null;
}

export function MobileCapturePairing({ actorId }: { actorId: string }) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn: string, en: string) => (zh ? cn : en);
  const inventory = useLoad("/staff/capture/browser-devices");
  const devices: Row[] = inventory.data?.devices ?? [];
  const storageKey = `qcw_capture_device:${actorId}`;
  const [remembered, setRemembered] = useState("");
  const [token, setToken] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const [qrErr, setQrErr] = useState<string | null>(null);
  const [previousSession, setPreviousSession] = useState<string | null>(null);
  const qrVideoRef = useRef<HTMLVideoElement>(null);

  // Auto-select single approved device so one-phone start takes 1 tap
  const resolvedRemembered = devices.some((d) => d.id === remembered)
    ? remembered
    : devices.length === 1
      ? String(devices[0].id)
      : "";
  const selectedDeviceRow = devices.find((d) => String(d.id) === resolvedRemembered) ?? null;

  useEffect(() => {
    setRemembered(window.sessionStorage.getItem(storageKey) ?? "");
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const value = fragment.get("capture");
    if (value && /^[\w-]{43}$/.test(value)) {
      setToken(value);
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [storageKey]);

  const challenge = useLoad(challengeId ? `/staff/capture/pairing-challenges/${challengeId}` : null);
  const sessionQuery = new URLSearchParams({ device_id: resolvedRemembered });
  if (challengeId) sessionQuery.set("challenge_id", challengeId);
  sessionQuery.set("with_meta", "1");
  const current = useLoad(resolvedRemembered ? `/staff/capture/browser-session?${sessionQuery}` : null);
  const { reload: reloadChallenge } = challenge;
  const { reload: reloadSession } = current;
  const status = challenge.data?.status;
  const discoveredSession = current.data?.session_id;
  const sessionId =
    current.error || token || (challengeId && (status !== "confirmed" || discoveredSession === previousSession))
      ? null
      : discoveredSession;

  useEffect(() => {
    if (!resolvedRemembered) return;
    const timer = window.setInterval(() => {
      if (challengeId && (!status || status === "claimed")) reloadChallenge();
      reloadSession();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [resolvedRemembered, challengeId, status, reloadChallenge, reloadSession]);

  // Built-in QR scanner using browser BarcodeDetector when available
  useEffect(() => {
    if (!qrOpen || !resolvedRemembered) return;
    const Detector = (window as Window & { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (!Detector || !navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
      setQrErr(
        say(
          "当前浏览器不支持网页内连续识别二维码。请直接使用手机系统相机扫电脑二维码打开链接，或在下方输入 8 位备用配对码。",
          "In-page QR scanning is unavailable in this browser. Scan the PC QR with your phone camera app or enter the 8-char backup code below.",
        ),
      );
      setQrOpen(false);
      return;
    }
    let stopped = false;
    let stream: MediaStream | undefined;
    let scanTimer: number | undefined;
    const player = qrVideoRef.current;

    async function runScanner() {
      const detector = new Detector!({ formats: ["qr_code"] });
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (stopped || !player) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      player.srcObject = stream;
      await player.play();

      const tick = async () => {
        if (stopped || !player) return;
        try {
          if (player.readyState >= 2) {
            const hits = await detector.detect(player);
            for (const h of hits) {
              const parsed = extractCapturePairingInput(String(h.rawValue ?? ""));
              if (parsed) {
                if (parsed.token) {
                  setToken(parsed.token);
                  setQrOpen(false);
                  return;
                }
                if (parsed.manual_code) {
                  const response = await request("/staff/capture/pairing-challenges/claim", "POST", {
                    device_id: resolvedRemembered,
                    manual_code: parsed.manual_code,
                  });
                  setPreviousSession(discoveredSession ?? null);
                  setChallengeId(response.id);
                  setQrOpen(false);
                  return;
                }
              }
            }
          }
        } catch {
          // Continue scanning frames
        }
        if (!stopped) scanTimer = window.setTimeout(() => void tick(), 400);
      };
      void tick();
    }

    void runScanner().catch((err) => {
      if (!stopped) {
        setQrErr(err instanceof Error ? err.message : String(err));
        setQrOpen(false);
      }
    });

    return () => {
      stopped = true;
      window.clearTimeout(scanTimer);
      stream?.getTracks().forEach((t) => t.stop());
      if (player) player.srcObject = null;
    };
  }, [qrOpen, resolvedRemembered, discoveredSession]);

  return (
    <div className="stack-sm">
      <div className="page-head">
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h1>{say("QC Capture 无线摄影端", "QC Capture Wireless Phone Station")}</h1>
            <p className="muted">
              {say(
                "连接仓库工位 PC 摄影控制台，接收远程取景、倒计时拍照、连拍、录像与相册授权导入指令。",
                "Pair with the PC Inspection Console for live framing, timed shutter, burst, video & gallery imports.",
              )}
            </p>
          </div>
          <Link className="button sm" href="/wh/mobile-capture">
            ← {say("返回移动作业中心", "Mobile Workbench")}
          </Link>
        </div>
      </div>

      {!inventory.data && !inventory.error && <p role="status">{say("正在核对已批准的摄影设备…", "Checking approved camera devices…")}</p>}
      {inventory.error && <ErrorBlock error={inventory.error} />}
      {current.error && <ErrorBlock error={current.error} />}
      {challenge.error && <ErrorBlock error={challenge.error} />}
      {qrErr && <ErrorBlock error={qrErr} />}

      {inventory.data && devices.length === 0 && (
        <Panel title={say("暂无已批准设备", "No approved device found")}>
          <p>{say("请让管理员或主管在后台 / PC 控制台先为本仓工位登记并批准这台手机。", "Ask an administrator to register and approve this phone for your warehouse station first.")}</p>
        </Panel>
      )}

      {/* Live Fullscreen Viewfinder HUD once paired & confirmed (§114.4) */}
      {sessionId && (
        <MobileBrowserCamera
          key={sessionId}
          sessionId={sessionId}
          deviceId={resolvedRemembered}
          actorId={actorId}
          deviceCode={current.data?.device_code ?? selectedDeviceRow?.device_code}
          cameraRole={current.data?.camera_role}
          workstationCode={current.data?.workstation_code}
        />
      )}

      {/* Device Card Selector + Pairing Flow when not yet in active session */}
      {devices.length > 0 && (
        <Panel
          title={say("1. 选择本机设备并配对 PC 工位", "1. Select Phone & Pair with PC")}
          subtitle={say("首次配对请在电脑与手机使用同一员工账号；确认后刷新/重连无需每次扫码。", "Sign in with the same operator account on both devices. Paired devices reconnect automatically.")}
        >
          <div className="capture-role-grid" style={{ marginBottom: 12 }}>
            {devices.map((d) => {
              const selected = String(d.id) === resolvedRemembered;
              return (
                <button
                  key={d.id}
                  type="button"
                  className={`capture-role-card${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    window.sessionStorage.setItem(storageKey, String(d.id));
                    setRemembered(String(d.id));
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                    <strong>{d.device_code}</strong>
                    <Tag tone={selected ? "blue" : "outline"}>{selected ? say("已选本机", "Selected") : d.warehouse_code}</Tag>
                  </div>
                  <span className="small muted">{say("所属仓库", "Warehouse")}: {d.warehouse_code}</span>
                </button>
              );
            })}
          </div>

          {challengeId && status === "claimed" && !sessionId && (
            <div className="notice" role="status" style={{ marginBottom: 10 }}>
              <strong>{say("已向电脑发送配对申请", "Pairing request sent")}</strong> ·{" "}
              {say("请在 PC 质检工作台的摄影控制台点击「确认接入设备」，确认后将自动进入取景模式。", "Click “Confirm Device” in the PC Capture Console to activate the camera view.")}
            </div>
          )}
          {status === "expired" && !sessionId && (
            <p role="alert" className="notice error">{say("配对码已过期，请在电脑重新生成。", "Pairing code expired. Generate a new one on PC.")}</p>
          )}

          {resolvedRemembered && !sessionId && (
            <div className="stack-sm">
              <div className="actions">
                {selectedDeviceRow?.pairing_id && (
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={async () => {
                      setQrErr(null);
                      try {
                        await request("/staff/capture/sessions/reconnect", "POST", {
                          pairing_id: String(selectedDeviceRow.pairing_id),
                        });
                        reloadSession();
                      } catch (ex) {
                        setQrErr(ex instanceof Error ? ex.message : say("一键重连失败，请改用扫码配对。", "One-tap reconnect failed. Try scanning the PC QR code."));
                      }
                    }}
                  >
                    {say(
                      `一键重连上次工位${selectedDeviceRow.paired_station_code ? ` (${selectedDeviceRow.paired_station_code})` : ""}`,
                      `One-Tap Reconnect${selectedDeviceRow.paired_station_code ? ` (${selectedDeviceRow.paired_station_code})` : ""}`,
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className={`button sm ${selectedDeviceRow?.pairing_id ? "" : "primary"}`}
                  onClick={() => {
                    setQrErr(null);
                    setQrOpen(!qrOpen);
                  }}
                >
                  {qrOpen ? say("关闭扫码取景", "Close QR scanner") : say("📷 扫码配对 PC 二维码", "📷 Scan PC pairing QR")}
                </button>
              </div>

              {qrOpen && (
                <div className="capture-stage">
                  <div className="capture-hud-top">
                    <strong>{say("将手机摄像头对准电脑屏幕上的配对二维码", "Point camera at the QR code on PC")}</strong>
                  </div>
                  <div className="capture-video-box" style={{ minHeight: 200 }}>
                    <video ref={qrVideoRef} autoPlay playsInline muted />
                  </div>
                </div>
              )}

              <Form
                label={token ? say("确认二维码配对", "Submit Scanned QR Pairing") : say("输入电脑 8 位备用配对码", "Submit 8-Char Backup Pairing Code")}
                run={async (f) => {
                  const response = await request("/staff/capture/pairing-challenges/claim", "POST", {
                    device_id: resolvedRemembered,
                    ...(token ? { challenge_token: token } : { manual_code: text(f, "manual_code").trim() }),
                  });
                  setPreviousSession(discoveredSession ?? null);
                  setChallengeId(response.id);
                  setToken("");
                }}
              >
                {token ? (
                  <p className="notice">{say("已读取电脑二维码令牌，点击上方按钮提交配对申请。", "QR token loaded from PC. Submit to request confirmation.")}</p>
                ) : (
                  <label>
                    {say("电脑显示的 8 位备用配对码", "8-char backup code on PC")}
                    <input name="manual_code" inputMode="text" maxLength={8} placeholder={say("例如 AB12CD34", "e.g. AB12CD34")} required />
                  </label>
                )}
              </Form>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}
