"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";
import { CAPTURE_HEARTBEAT_MAX_AGE_MS, formatRecDuration, PcBrowserPreview, playCaptureFeedbackTone } from "./capture-browser-preview";
import { renderQrSvg } from "../packages/core/qr-code";
import { useLocale } from "./locale-context";

const captureLabels: Record<string, [string, string]> = {
  A_overhead: ["A 高位俯拍", "A Overhead"],
  B_detail_macro: ["B 低位微距", "B Detail Macro"],
  C_mobile_handheld: ["C 移动手持", "C Mobile Handheld"],
  connected: ["在线", "Online"],
  degraded: ["连接不稳", "Unstable"],
  disconnected: ["已断开", "Offline"],
  idle: ["空闲", "Idle"],
  negotiating: ["连接中", "Connecting"],
  lan_direct: ["局域网直连", "Direct LAN"],
  turn_relay: ["中继连接", "Relay"],
  granted: ["相机已授权", "Camera granted"],
  denied: ["权限被拒", "Denied"],
  revoked: ["已撤销", "Revoked"],
  unknown: ["未知", "Unknown"],
  paused: ["已暂停", "Paused"],
  storage_low: ["空间不足", "Low storage"],
  blocked: ["已阻断", "Blocked"],
  photo: ["拍照", "Photo"],
  burst: ["连拍", "Burst"],
  video: ["视频", "Video"],
  import: ["相册导入", "Import"],
  gallery_import: ["相册导入", "Gallery import"],
  device_test: ["设备测试", "Device test"],
  local_persisted: ["本地已存", "Saved locally"],
  upload_authorized: ["已授权上传", "Upload authorized"],
  uploading: ["上传中", "Uploading"],
  upload_paused: ["上传暂停", "Upload paused"],
  upload_failed: ["上传失败", "Upload failed"],
  server_verifying: ["服务端核验中", "Verifying"],
  ready_verified: ["已核验", "Verified"],
  quarantined: ["已隔离", "Quarantined"],
  cleanup_eligible: ["可清理本地副本", "Cleanup eligible"],
  cleaned_on_device: ["本地副本已清理", "Local copy removed"],
  awaiting_upload: ["待上传", "Awaiting upload"],
  uploaded_unverified: ["已上传待核验", "Awaiting verification"],
  scanning: ["扫描中", "Scanning"],
  processing: ["处理中", "Processing"],
  ready: ["已就绪 READY", "Ready"],
  failed: ["失败", "Failed"],
  cancelled: ["已取消", "Cancelled"],
};

export type CaptureConsoleLayoutMode = "collapsed" | "docked" | "enlarged";

export function PcCaptureConsole({
  inspectionTaskId,
  workstationId,
  warehouseId,
  orderPublicNo,
  itemCode,
  checkpointCode,
  checkpointLabel,
  presetCode,
  onSelectEvidence,
  onOpenEditor,
  onLayoutChange,
}: {
  inspectionTaskId: string;
  workstationId?: string | null;
  warehouseId?: string | null;
  orderPublicNo?: string | null;
  itemCode?: string | null;
  checkpointCode?: string | null;
  checkpointLabel?: string | null;
  presetCode?: string | null;
  onSelectEvidence?: (evidenceId: string) => void | Promise<void>;
  onOpenEditor?: (evidenceId: string, readyMediaList: Row[]) => void;
  onLayoutChange?: (mode: CaptureConsoleLayoutMode, dockedWidthPx: number) => void;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const say = (cn: string, en: string) => (zh ? cn : en);
  const labelFor = (key: string) => captureLabels[key]?.[zh ? 0 : 1] ?? key;

  const qs = new URLSearchParams({ inspection_task_id: inspectionTaskId });
  if (workstationId) qs.set("workstation_id", workstationId);
  if (presetCode) qs.set("preset_code", presetCode);
  const ctxLoad = useLoad(`/staff/capture/console/context?${qs.toString()}`);

  const scopeKey = workstationId || "*";
  const hydratedScopeRef = useRef<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<CaptureConsoleLayoutMode>("docked");
  const [dockedWidthPx, setDockedWidthPx] = useState<number>(420);
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");
  const [countdownSec, setCountdownSec] = useState<0 | 3 | 5 | 10 | 15>(5);
  const [previewGrid, setPreviewGrid] = useState(false);
  const [previewRotationDeg, setPreviewRotationDeg] = useState<0 | 90 | 180 | 270>(0);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [burstCount, setBurstCount] = useState("4");
  const [videoMaxSec, setVideoMaxSec] = useState("60");
  const [videoSlotCode, setVideoSlotCode] = useState("");
  const [videoProbe, setVideoProbe] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  // Inline pairing & pending device approval drawer state (§114.1, §115.6)
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairWsId, setPairWsId] = useState("");
  const [pairRole, setPairRole] = useState<"A_overhead" | "B_detail_macro" | "C_mobile_handheld">("A_overhead");
  const [issuedChallenge, setIssuedChallenge] = useState<{
    challengeId: string;
    manualCode: string;
    qr: string | null;
  } | null>(null);
  const pairingStatus = useLoad(issuedChallenge ? `/staff/capture/pairing-challenges/${issuedChallenge.challengeId}` : null);
  const devReqLoad = useLoad(pairingOpen ? "/staff/device-requests" : null);
  const syncQueueLoad = useLoad("/staff/sync/queue");

  // Lightbox preview modal for recent captured media
  const [lightboxMedia, setLightboxMedia] = useState<Row | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const d = ctxLoad.data;
  const pairings: Row[] = d?.pairings ?? [];
  const sessions: Row[] = d?.sessions ?? [];
  const availableWorkstations: Row[] = d?.available_workstations ?? [];
  const taskCtx: Row | null = d?.task_context ?? null;
  const pendingCommands: Row[] = d?.pending_commands ?? [];
  const activeRecordings: Row[] = d?.active_recordings ?? [];
  const videoSlots: Row[] = d?.commercial_video_slots ?? [];
  const videoSlot = videoSlots.find((slot) => slot.code === videoSlotCode);
  const effectiveVideoLimit = Number(videoSlot?.max_duration_sec ?? videoMaxSec);
  const activeBursts: Row[] = d?.active_bursts ?? [];
  const pendingImports: Row[] = d?.pending_gallery_imports ?? [];
  const localQueue: Row[] = d?.local_upload_queue ?? [];
  const readyMedia: Row[] = d?.recent_task_media ?? [];
  const syncItems: Row[] = syncQueueLoad.data?.items ?? [];
  const offlinePairings = pairings.filter(
    (p) => !sessions.some((s) => s.device_id === p.device_id && isSessionHeartbeatFresh(s)),
  );
  const presetRec = d?.preset_recommendation;

  const { reload: reloadCtx } = ctxLoad;
  const { reload: reloadPairingStatus } = pairingStatus;

  const layoutCbRef = useRef(onLayoutChange);
  layoutCbRef.current = onLayoutChange;

  useEffect(() => {
    if (!d?.preferences || hydratedScopeRef.current === scopeKey) return;
    hydratedScopeRef.current = scopeKey;
    const nextMode = (d.preferences.layout_mode ?? "docked") as CaptureConsoleLayoutMode;
    const nextWidth = Number(d.preferences.docked_width_px ?? 420);
    setLayoutMode(nextMode);
    setDockedWidthPx(nextWidth);
    setCountdownSec((d.preferences.default_countdown_sec ?? 5) as 0 | 3 | 5 | 10 | 15);
    setSoundEnabled(Boolean(d.preferences.sound_feedback_enabled));
    setPreviewGrid(Boolean(d.preferences.grid_overlay_enabled));
    layoutCbRef.current?.(nextMode, nextWidth);
  }, [d?.preferences, scopeKey]);

  useEffect(() => {
    if (!pairWsId && (workstationId || d?.workstation_id || availableWorkstations.length > 0)) {
      setPairWsId(String(workstationId ?? d?.workstation_id ?? availableWorkstations[0]?.id ?? ""));
    }
  }, [pairWsId, workstationId, d?.workstation_id, availableWorkstations]);

  useEffect(() => {
    if (sessions.length === 0) {
      setSelectedSessionId("");
      return;
    }
    if (!selectedSessionId || !sessions.some((s) => s.id === selectedSessionId)) {
      setSelectedSessionId(presetRec?.recommended_session_id ?? sessions[0].id);
    }
  }, [selectedSessionId, sessions, presetRec?.recommended_session_id]);

  // Automatic live polling for status/countdowns/recordings/uploads when active
  const pendingUploadCount = localQueue.filter(
    (q) => !["ready_verified", "cleanup_eligible", "cleaned_on_device"].includes(q.queue_state),
  ).length;
  const failedUploadCount = localQueue.filter((q) => q.queue_state === "upload_failed").length;
  const shouldPollContext =
    layoutMode !== "collapsed" ||
    pendingCommands.length > 0 ||
    activeRecordings.length > 0 ||
    activeBursts.length > 0 ||
    pendingUploadCount > 0;

  useEffect(() => {
    if (!shouldPollContext) return;
    const timer = window.setInterval(() => reloadCtx(), 2200);
    return () => window.clearInterval(timer);
  }, [shouldPollContext, reloadCtx]);

  // Recording clock tick (1s) when any camera is recording
  useEffect(() => {
    if (activeRecordings.length === 0) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [activeRecordings.length]);

  // Play saved feedback tone cleanly when new READY media count increases
  const prevReadyCountRef = useRef<number | null>(null);
  const currentReadyCount = readyMedia.filter((m) => m.processing_state === "ready").length;
  useEffect(() => {
    if (prevReadyCountRef.current !== null && currentReadyCount > prevReadyCountRef.current) {
      playCaptureFeedbackTone("saved", soundEnabled);
    }
    prevReadyCountRef.current = currentReadyCount;
  }, [currentReadyCount, soundEnabled]);

  const pairingState = pairingStatus.data?.status;
  const shouldPollPairing =
    Boolean(issuedChallenge) && !["confirmed", "expired", "cancelled", "locked"].includes(pairingState);
  useEffect(() => {
    if (!shouldPollPairing) return;
    const timer = window.setInterval(() => reloadPairingStatus(), 1500);
    return () => window.clearInterval(timer);
  }, [shouldPollPairing, reloadPairingStatus]);

  const activeSession = sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null;
  const activeCaps = (activeSession?.spec_meta ?? {}) as Record<string, any>;
  const availableLenses = Array.isArray(activeCaps.available_lenses) ? activeCaps.available_lenses.map(String) : [];
  const activeRecForSelected = activeSession
    ? activeRecordings.find((r) => r.device_id === activeSession.device_id || r.session_id === activeSession.id)
    : undefined;

  function isSessionHeartbeatFresh(s: Row): boolean {
    if (s.session_status !== "active" || s.control_channel_state !== "connected") return false;
    if (!s.last_control_ack_at) return false;
    return Date.now() - Date.parse(String(s.last_control_ack_at)) < CAPTURE_HEARTBEAT_MAX_AGE_MS;
  }

  async function adjustCameraControl(payload: Record<string, unknown>, label: string) {
    if (!activeSession) return;
    setErr(null);
    setBanner(null);
    try {
      await request(`/staff/capture/console/sessions/${activeSession.id}/camera-controls`, "POST", payload);
      setBanner(say(`已向 ${labelFor(activeSession.camera_role)} 下发相机控制：${label}`, `Sent to ${labelFor(activeSession.camera_role)}: ${label}`));
    } catch (e) {
      setErr(e instanceof Error ? e.message : say("相机控制失败", "Failed to adjust camera control"));
    }
  }

  async function persistLayout(nextMode: CaptureConsoleLayoutMode, nextWidth = dockedWidthPx) {
    setLayoutMode(nextMode);
    setDockedWidthPx(nextWidth);
    layoutCbRef.current?.(nextMode, nextWidth);
    try {
      await request("/staff/capture/console/preferences", "PUT", {
        workstation_scope: workstationId || "*",
        layout_mode: nextMode,
        docked_width_px: nextWidth,
        default_countdown_sec: countdownSec,
        sound_feedback_enabled: soundEnabled,
        grid_overlay_enabled: previewGrid,
        preferred_camera_role: activeSession?.camera_role ?? null,
      });
    } catch {
      // Layout preference persistence failure does not interrupt measurement capture
    }
  }

  async function triggerShutter(delaySec: 0 | 3 | 5 | 10 | 15) {
    if (!activeSession) return;
    setErr(null);
    setBanner(null);
    setCountdownSec(delaySec);
    try {
      const res = await request("/staff/capture/console/shutter", "POST", {
        command_key: `PC-STILL-${Date.now().toString(36)}`,
        session_id: activeSession.id,
        action_mode: "still",
        countdown_sec: delaySec,
        evidence_purpose: "inspection_measurement",
        inspection_task_id: inspectionTaskId,
        checkpoint_code: checkpointCode ?? null,
        preset_code: presetCode ?? null,
      });
      playCaptureFeedbackTone("tick", soundEnabled);
      setBanner(
        say(
          `已向 ${labelFor(activeSession.camera_role)} (${activeSession.device_code}) 下发${delaySec === 0 ? "立即拍照" : `延时 ${delaySec} 秒拍照`}指令 (${res.command.command_key})。`,
          `Shutter sent to ${labelFor(activeSession.camera_role)} (${activeSession.device_code}), ${delaySec === 0 ? "immediate" : `${delaySec}s delay`} (${res.command.command_key}).`,
        ),
      );
      reloadCtx();
    } catch (e) {
      playCaptureFeedbackTone("error", soundEnabled);
      setErr(e instanceof Error ? e.message : say("快门指令失败", "Failed to trigger shutter"));
    }
  }

  const displayStation = taskCtx?.workstation_code ?? sessions[0]?.station_code ?? null;
  const displayWarehouse = taskCtx?.warehouse_code ?? null;
  const displayOrder = orderPublicNo ?? taskCtx?.order_public_no ?? null;
  const displayItem = itemCode ?? taskCtx?.item_code ?? null;
  const pendingDeviceReqs: Row[] = (devReqLoad.data?.requests ?? []).filter((r: Row) => r.status === "pending");

  const freshOnlineCount = sessions.filter(isSessionHeartbeatFresh).length;
  return (
    <div className="stack-xs">
      {/* Compact Always-Visible Status & Layout Switch Bar (§114.1) */}
      <div className={`capture-bar${layoutMode === "enlarged" ? " is-enlarged" : ""}`}>
        <div className="actions" style={{ alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <strong>{say("无线摄影控制台", "Wireless Camera Console")}</strong>
          {d ? (
            <Tag tone={ctxLoad.error ? "gray" : freshOnlineCount > 0 ? "green" : sessions.length > 0 ? "yellow" : "gray"}>
              {ctxLoad.error
                ? `${say("上次机位", "Last paired")} ${sessions.length}`
                : freshOnlineCount > 0
                  ? `${say("在线机位", "Live cameras")} ${freshOnlineCount}`
                  : sessions.length > 0
                    ? `${say("已配对", "Paired")} ${sessions.length} · ${say("待手机心跳", "Waiting phone")}`
                    : `${say("在线机位", "Cameras")} 0`}
            </Tag>
          ) : (
            <Tag tone="gray">{ctxLoad.error ? say("机位状态未知", "Status unknown") : say("读取中…", "Loading…")}</Tag>
          )}
          {activeSession && (
            <Tag tone="blue">{labelFor(activeSession.camera_role)} · {activeSession.device_code}</Tag>
          )}
          {activeRecordings.map((r) => (
            <span key={r.command_id} className="action-wrap" style={{ gap: 4 }}>
              <Tag tone="red">
                ● {say("录像", "REC")} {labelFor(r.camera_role)} {formatRecDuration(r.server_issued_at, nowMs)}
              </Tag>
              {(r.session_id || activeSession?.id) && (
                <Action
                  sm
                  run={async () => {
                    await request(`/staff/capture/console/videos/${r.command_id}/stop`, "POST", {
                      session_id: r.session_id ?? activeSession?.id,
                    });
                    reloadCtx();
                  }}
                >
                  {say("停止录像", "Stop REC")}
                </Action>
              )}
            </span>
          ))}
          {d && !ctxLoad.error && (
            <Tag tone={failedUploadCount > 0 ? "red" : pendingUploadCount > 0 ? "yellow" : "green"}>
              {say("待传", "Pending")} {pendingUploadCount} · {say("失败", "Failed")} {failedUploadCount}
            </Tag>
          )}
        </div>

        <div className="actions" style={{ gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`button sm ${pairingOpen ? "primary" : "ghost"}`}
            onClick={() => setPairingOpen(!pairingOpen)}
          >
            {pairingOpen ? say("收起配对", "Hide pairing") : say("+ 连接手机", "+ Pair phone")}
          </button>
          <button
            type="button"
            className={`button sm ${layoutMode === "collapsed" ? "primary" : "ghost"}`}
            onClick={() => void persistLayout("collapsed")}
          >
            {say("收起", "Collapse")}
          </button>
          <button
            type="button"
            className={`button sm ${layoutMode === "docked" ? "primary" : "ghost"}`}
            onClick={() => void persistLayout("docked")}
          >
            {say("右侧停靠", "Dock right")}
          </button>
          <button
            type="button"
            className={`button sm ${layoutMode === "enlarged" ? "primary" : "ghost"}`}
            onClick={() => void persistLayout(layoutMode === "enlarged" ? "docked" : "enlarged")}
          >
            {layoutMode === "enlarged" ? say("退出放大取景", "Exit enlarge") : say("放大取景", "Enlarge")}
          </button>
        </div>
      </div>

      {ctxLoad.error && (
        <div role="alert" className="panel">
          <ErrorBlock error={ctxLoad.error} />
          <Action sm run={async () => ctxLoad.reload()}>{say("重新读取机位", "Refresh cameras")}</Action>
        </div>
      )}
      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      {/* Inline Connect Phone / QR Pairing & Device Approval Drawer (§114.1 & §115.6) */}
      {pairingOpen && (
        <Panel
          title={say("连接工位无线手机 / 生成一次性配对码", "Pair Wireless Phone to Workstation")}
          subtitle={say(
            "生成一次性二维码与 8 位备用码后，在手机端 /wh/camera 用同一员工账号扫码或输入备用码，并在本面板确认接入。",
            "Generate a one-time QR + 8-char backup code, claim it on /wh/camera with the same staff account, then confirm here.",
          )}
        >
          <div className="grid three">
            <label>
              {say("绑定工位", "Workstation")}
              <select value={pairWsId} onChange={(e) => setPairWsId(e.target.value)}>
                <option value="">{say("请选择工位", "Choose station")}</option>
                {availableWorkstations.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.warehouse_code} · {w.station_code} · {zh ? w.name_zh : w.name_en}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {say("机位角色", "Camera role")}
              <select
                value={pairRole}
                onChange={(e) => setPairRole(e.target.value as typeof pairRole)}
              >
                <option value="A_overhead">{say("A 高位俯拍（全景/尺寸图）", "A Overhead (Full garment / POM)")}</option>
                <option value="B_detail_macro">{say("B 低位微距（刻度/细节/洗标）", "B Detail Macro (Ruler / stitches)")}</option>
                <option value="C_mobile_handheld">{say("C 移动手持（收货/包装/辅拍）", "C Mobile Handheld (Receiving / flex)")}</option>
              </select>
            </label>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <Action
                primary
                disabled={!pairWsId}
                run={async () => {
                  setErr(null);
                  setBanner(null);
                  const wsRow = availableWorkstations.find((w) => w.id === pairWsId);
                  const wh = String(wsRow?.warehouse_id ?? warehouseId ?? d?.warehouse_id ?? "");
                  if (!wh || !pairWsId) {
                    setErr(say("当前任务未关联可用仓库工位，请先选择工位。", "Select an active workstation first."));
                    return;
                  }
                  const res = await request("/staff/capture/pairing-challenges", "POST", {
                    warehouse_id: wh,
                    workstation_id: pairWsId,
                    camera_role: pairRole,
                  });
                  const url = new URL("/wh/camera", window.location.origin);
                  url.hash = new URLSearchParams({ capture: res.qr_payload.token }).toString();
                  const svg = renderQrSvg(url.toString(), { pxSize: 220, label: say("手机工位配对二维码", "Phone pairing QR") });
                  setIssuedChallenge({
                    challengeId: res.challenge.id,
                    manualCode: res.manual_code,
                    qr: svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null,
                  });
                }}
              >
                {say("生成配对二维码", "Generate Pairing QR")}
              </Action>
            </div>
          </div>

          {issuedChallenge && (
            <div className="notice stack-xs" style={{ marginTop: 10 }}>
              {pairingStatus.error && <ErrorBlock error={pairingStatus.error} />}
              {(!pairingState || pairingState === "pending") && (
                <div className="row" style={{ gap: 16, alignItems: "center", flexWrap: "wrap" }}>
                  {issuedChallenge.qr && (
                    <img
                      src={issuedChallenge.qr}
                      alt={say("手机工位配对二维码", "Phone pairing QR")}
                      width={180}
                      height={180}
                      style={{ background: "#fff", padding: 6, borderRadius: 8, border: "1px solid var(--border)" }}
                    />
                  )}
                  <div className="stack-xs">
                    <strong>{say("等待手机端扫码或输入备用码…", "Waiting for phone to scan QR or enter backup code…")}</strong>
                    <div>
                      {say("8 位备用配对码：", "Backup code: ")}
                      <code style={{ fontSize: 18, fontWeight: 700, letterSpacing: 2 }}>{issuedChallenge.manualCode}</code>
                    </div>
                    <span className="small muted">{say("手机访问 /wh/camera 扫码后，此面板将立即弹出确认接入按钮。", "Once claimed on /wh/camera, confirmation appears here automatically.")}</span>
                  </div>
                </div>
              )}
              {pairingState === "claimed" && (
                <div className="actions">
                  <strong>{say(`手机已请求接入：${pairingStatus.data?.device_code}`, `Phone requested pairing: ${pairingStatus.data?.device_code}`)}</strong>
                  <Action
                    primary
                    run={async () => {
                      const result = await request(`/staff/capture/pairing-challenges/${issuedChallenge.challengeId}/confirm`, "POST", {});
                      setIssuedChallenge(null);
                      setPairingOpen(false);
                      if (layoutMode === "collapsed") await persistLayout("docked");
                      if (result?.session?.id) setSelectedSessionId(result.session.id);
                      setBanner(say(`已确认接入 ${pairingStatus.data?.device_code}，请在手机端点击「开启相机」。`, `Confirmed ${pairingStatus.data?.device_code}. Enable camera on the phone.`));
                      reloadCtx();
                    }}
                  >
                    {say(`确认接入设备 ${pairingStatus.data?.device_code}`, `Confirm Device ${pairingStatus.data?.device_code}`)}
                  </Action>
                </div>
              )}
              {["expired", "cancelled", "locked"].includes(pairingState) && (
                <p role="alert" style={{ margin: 0 }}>{say("配对码已失效或超时，请重新生成。", "Pairing code expired or cancelled. Generate a new one.")}</p>
              )}
            </div>
          )}

          {pendingDeviceReqs.length > 0 && (
            <div className="stack-xs" style={{ marginTop: 10 }}>
              <strong className="small">{say(`待审批新设备接入申请 (${pendingDeviceReqs.length})`, `Pending Device Approvals (${pendingDeviceReqs.length})`)}</strong>
              {pendingDeviceReqs.map((reqRow) => (
                <div key={reqRow.id} className="row" style={{ justifyContent: "space-between", gap: 8, padding: 8, border: "1px solid var(--border)", borderRadius: 8 }}>
                  <span className="small">
                    <strong>{reqRow.device_code}</strong> · {reqRow.device_name ?? reqRow.requested_role}
                  </span>
                  <div className="actions">
                    <Action
                      sm
                      primary
                      run={async () => {
                        await request(`/staff/device-requests/${reqRow.id}/decide`, "POST", { decision: "approve", reason: "Approved inline from PC workstation" });
                        devReqLoad.reload();
                        reloadCtx();
                      }}
                    >
                      {say("批准接入", "Approve")}
                    </Action>
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/device-requests/${reqRow.id}/decide`, "POST", { decision: "reject", reason: "Rejected from PC workstation" });
                        devReqLoad.reload();
                      }}
                    >
                      {say("拒绝", "Reject")}
                    </Action>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {/* Expanded / Side-Docked Full Multi-Phone Studio Panel (§114.1–§114.3) */}
      {layoutMode !== "collapsed" && (
        <div className="capture-dock-panel">
          {/* 1. Frozen Task & Station Context Strip (never fabricates unknown values) */}
          <div className="capture-context-strip">
            <span><strong>{say("工位", "Station")}:</strong> {displayWarehouse ? `${displayWarehouse} / ` : ""}{displayStation ?? say("未绑定工位", "Unassigned")}</span>
            <span><strong>{say("委托", "Order")}:</strong> {displayOrder ?? say("未知", "Unknown")}</span>
            <span><strong>{say("实物", "Item")}:</strong> {displayItem ?? say("未知", "Unknown")}</span>
            <span><strong>{say("当前测点/项", "Point")}:</strong> {checkpointLabel ?? checkpointCode ?? say("未选定", "Unselected")}</span>
          </div>

          {layoutMode === "docked" && (
            <label className="small" style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ whiteSpace: "nowrap" }}>{say("停靠宽度", "Dock width")} ({dockedWidthPx}px)</span>
              <input
                type="range"
                min={340}
                max={640}
                step={20}
                value={dockedWidthPx}
                onChange={(e) => void persistLayout("docked", Number(e.target.value))}
                style={{ height: "auto", minHeight: 0 }}
              />
            </label>
          )}

          {/* Preset Recommendation Feedback (§114.3) */}
          {presetRec && (
            <div className="notice" style={{ margin: 0 }}>
              <strong>{say("点位推荐机位", "Recommended")} ({presetRec.preset.code}): </strong>
              {labelFor(presetRec.recommended_camera_role)} ·{" "}
              {presetRec.recommended_camera_available
                ? say(`已就绪 (${sessions.find((s) => s.id === presetRec.recommended_session_id)?.device_code})`, `Ready (${sessions.find((s) => s.id === presetRec.recommended_session_id)?.device_code})`)
                : say("推荐机位未在线，请连接对应手机或明确选用备用机位。", "Recommended role offline. Reconnect or select a fallback camera.")}
            </div>
          )}

          {/* 2. Camera Role Cards */}
          {sessions.length > 0 ? (
            <div className="capture-role-grid">
              {sessions.map((s) => {
                const selected = activeSession?.id === s.id;
                const fresh = isSessionHeartbeatFresh(s);
                const recommended = presetRec?.recommended_camera_role === s.camera_role;
                return (
                  <div
                    key={s.id}
                    className={`capture-role-card${selected ? " is-selected" : ""}`}
                    onClick={() => setSelectedSessionId(s.id)}
                  >
                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                      <strong>{labelFor(s.camera_role)}</strong>
                      <Tag tone={fresh ? "green" : "yellow"}>{fresh ? say("● 在线", "● Live") : say("待确认", "Stale")}</Tag>
                    </div>
                    <div className="small muted">{s.device_code} · {labelFor(s.camera_permission_state)}</div>
                    <div className="actions" style={{ marginTop: 2 }}>
                      {recommended && <Tag tone="blue">{say("★ 推荐", "★ Rec")}</Tag>}
                      {!fresh && s.pairing_id && (
                        <button
                          type="button"
                          className="button sm primary"
                          onClick={async (e) => {
                            e.stopPropagation();
                            setErr(null);
                            try {
                              await request("/staff/capture/sessions/reconnect", "POST", { pairing_id: s.pairing_id });
                              setBanner(say(`已发送 ${s.device_code} 会话重连。`, `Reconnected session for ${s.device_code}.`));
                              reloadCtx();
                            } catch (ex) {
                              setErr(ex instanceof Error ? ex.message : say("重连失败", "Reconnect failed"));
                            }
                          }}
                        >
                          {say("重连", "Reconnect")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="button sm ghost"
                        onClick={async (e) => {
                          e.stopPropagation();
                          setErr(null);
                          try {
                            const res = await request(`/staff/capture/pairings/${s.pairing_id}/unpair`, "POST", {
                              reason: "Operator manual unpair from PC console",
                            });
                            setBanner(say(`已安全解绑 ${s.device_code}（待传队列保留 ${res.pending_upload_count} 条）。`, `Unpaired ${s.device_code} (${res.pending_upload_count} pending uploads kept).`));
                            reloadCtx();
                          } catch (ex) {
                            setErr(ex instanceof Error ? ex.message : say("解绑失败", "Failed to unpair"));
                          }
                        }}
                      >
                        {say("解绑", "Unpair")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            d && !ctxLoad.error && (
              <div className="notice" style={{ margin: 0 }}>
                {say(
                  "当前工位暂无已配对在线手机。请点击上方「+ 连接手机」生成一次性配对二维码，用仓库手机扫码确认接入。",
                  "No wireless phone camera connected to this workstation. Click “+ Pair phone” above to pair via QR code.",
                )}
              </div>
            )
          )}

          {offlinePairings.length > 0 && (
            <div className="panel stack-xs" style={{ margin: 0, padding: 10 }}>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <strong className="small">{say(`已记住配对设备 (${offlinePairings.length})`, `Saved paired devices (${offlinePairings.length})`)}</strong>
                <span className="small muted">{say("免重扫码一键恢复工位控制会话", "1-click session restore without re-scanning QR")}</span>
              </div>
              <div className="actions">
                {offlinePairings.map((p) => (
                  <button
                    key={String(p.id)}
                    type="button"
                    className="button sm"
                    onClick={async () => {
                      setErr(null);
                      try {
                        await request("/staff/capture/sessions/reconnect", "POST", { pairing_id: p.id });
                        setBanner(say(`已重连 ${p.device_code} (${labelFor(String(p.camera_role ?? ""))}).`, `Reconnected ${p.device_code} (${labelFor(String(p.camera_role ?? ""))}).`));
                        reloadCtx();
                      } catch (ex) {
                        setErr(ex instanceof Error ? ex.message : say("重连失败", "Reconnect failed"));
                      }
                    }}
                  >
                    {p.device_code} · {p.station_code ?? labelFor(String(p.camera_role ?? ""))} ({say("重连", "Reconnect")})
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 3. Live Viewfinder Stage (rotation transforms ONLY the <video>, never UI controls) */}
          {activeSession && (
            <>
              <PcBrowserPreview
                key={activeSession.id}
                sessionId={activeSession.id}
                rotationDeg={previewRotationDeg}
                showGrid={previewGrid}
                enlarged={layoutMode === "enlarged"}
                cameraLabel={`${labelFor(activeSession.camera_role)} · ${activeSession.device_code}`}
                recordingStartedAt={activeRecForSelected?.server_issued_at ?? null}
                supportsTapFocus={Boolean(activeCaps.supports_tap_focus)}
                onTapFocus={(x, y) => {
                  void adjustCameraControl({ control_type: "tap_focus", focus_x: x, focus_y: y }, `${say("对焦", "Focus")} (${x}, ${y})`);
                }}
              />

              <div className="actions" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <div className="actions">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={previewGrid}
                      onChange={(e) => {
                        setPreviewGrid(e.target.checked);
                      }}
                    />
                    <span className="small">{say("九宫格辅助", "Grid overlay")}</span>
                  </label>
                  <button
                    type="button"
                    className="button sm ghost"
                    onClick={() => setPreviewRotationDeg((((previewRotationDeg + 90) % 360) as 0 | 90 | 180 | 270))}
                  >
                    {say("旋转取景", "Rotate")} {previewRotationDeg}°
                  </button>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={soundEnabled}
                      onChange={(e) => setSoundEnabled(e.target.checked)}
                    />
                    <span className="small">{say("声音提示", "Sound")}</span>
                  </label>
                </div>
              </div>

              {/* 4. Prominent Mouse Shutter, Timer Pills, Bounded Burst, Video & Gallery Import (§114.2) */}
              <div className="capture-shutter-bar">
                <div className="actions" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div className="actions">
                    <span className="small muted">{say("快门延时：", "Delay:")}</span>
                    {([0, 3, 5, 10, 15] as const).map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        className={`button sm ${countdownSec === sec ? "primary" : "ghost"}`}
                        onClick={() => setCountdownSec(sec)}
                      >
                        {sec === 0 ? say("立即", "0s") : `${sec}s`}
                      </button>
                    ))}
                  </div>
                  <Action primary run={() => triggerShutter(countdownSec)}>
                    {countdownSec === 0
                      ? say("📷 立即拍照", "📷 Take photo now")
                      : say(`⏱ 延时 ${countdownSec}s 拍照`, `⏱ Shoot after ${countdownSec}s`)}
                  </Action>
                </div>

                {/* Active Countdowns with Cancel */}
                {pendingCommands.map((cmd) => (
                  <div key={cmd.id} className="actions" style={{ justifyContent: "space-between" }}>
                    <Tag tone="yellow">
                      {say("待拍倒计时", "Countdown")} · {labelFor(cmd.camera_role)} · {labelFor(cmd.capture_mode)}
                      {cmd.countdown_remaining_ms != null ? ` (${Math.ceil(Number(cmd.countdown_remaining_ms) / 1000)}s)` : ""}
                    </Tag>
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/capture/commands/${cmd.id}/cancel`, "POST", { reason: "operator_cancelled_countdown" });
                        setBanner(say(`已取消待拍指令 (${cmd.command_key})。`, `Cancelled (${cmd.command_key}).`));
                        reloadCtx();
                      }}
                    >
                      {say("取消倒计时", "Cancel countdown")}
                    </Action>
                  </div>
                ))}

                {/* Burst, Video & Gallery Import Row */}
                <div className="actions" style={{ flexWrap: "wrap", alignItems: "center" }}>
                  <span className="action-wrap" style={{ gap: 4 }}>
                    <input
                      type="number"
                      min={2}
                      max={10}
                      aria-label={say("连拍张数", "Burst size")}
                      value={burstCount}
                      onChange={(e) => setBurstCount(e.target.value)}
                      style={{ width: 64 }}
                    />
                    <Action
                      sm
                      run={async () => {
                        setErr(null);
                        const res = await request("/staff/capture/console/shutter", "POST", {
                          command_key: `PC-BURST-${Date.now().toString(36)}`,
                          session_id: activeSession.id,
                          action_mode: "burst",
                          countdown_sec: 0,
                          burst_count: Math.max(2, Math.min(10, Number(burstCount || 4))),
                          burst_interval_ms: 800,
                          evidence_purpose: "inspection_shot",
                          inspection_task_id: inspectionTaskId,
                          checkpoint_code: checkpointCode ?? null,
                        });
                        setBanner(say(`已启动连拍批次 (${res.burst_batch?.target_count} 张)。`, `Burst started (${res.burst_batch?.target_count} shots).`));
                        reloadCtx();
                      }}
                    >
                      {say(`连拍 ${burstCount} 张`, `Burst (${burstCount})`)}
                    </Action>
                  </span>

                  <Action
                    sm
                    disabled={videoSlots.length > 0 && !videoSlot && !videoProbe}
                    run={async () => {
                      setErr(null);
                      await request("/staff/capture/console/shutter", "POST", {
                        command_key: `PC-VID-${Date.now().toString(36)}`,
                        session_id: activeSession.id,
                        action_mode: "video_start",
                        countdown_sec: 0,
                        max_duration_sec: effectiveVideoLimit,
                        browser_video: true,
                        evidence_purpose: videoProbe ? "device_test" : "inspection_shot",
                        inspection_task_id: videoProbe ? null : inspectionTaskId,
                        checkpoint_code: videoProbe ? null : videoSlot?.code ?? checkpointCode ?? null,
                      });
                      setBanner(say(`已开始录像（最长 ${effectiveVideoLimit} 秒）。`, `Recording started (limit ${effectiveVideoLimit}s).`));
                      reloadCtx();
                    }}
                  >
                    {say(`● 开始录像 (${effectiveVideoLimit}s)`, `● Record (${effectiveVideoLimit}s)`)}
                  </Action>

                  <Action
                    sm
                    run={async () => {
                      setErr(null);
                      const res = await request("/staff/capture/console/gallery-imports", "POST", {
                        request_key: `PC-GAL-${Date.now().toString(36)}`,
                        session_id: activeSession.id,
                        evidence_purpose: "inspection_shot",
                        inspection_task_id: inspectionTaskId,
                        checkpoint_code: checkpointCode ?? null,
                      });
                      setBanner(say(`已请求手机人工授权选取相册文件 (${res.import_request?.id})。`, `Gallery import requested (${res.import_request?.id}). Select files on phone.`));
                      reloadCtx();
                    }}
                  >
                    {say("请手机选图导入", "Import from phone gallery")}
                  </Action>
                </div>

                {/* Purchased video slot & device test controls */}
                {(videoSlots.length > 0 || activeBursts.length > 0 || pendingImports.length > 0) && (
                  <div className="stack-xs">
                    {videoSlots.length > 0 && (
                      <div className="actions">
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={videoProbe}
                            onChange={(e) => {
                              setVideoProbe(e.target.checked);
                              setVideoSlotCode("");
                            }}
                          />
                          <span className="small">{say("设备录像测试", "Device test clip")}</span>
                        </label>
                        {!videoProbe && (
                          <select
                            aria-label={say("加购视频段", "Purchased video slot")}
                            value={videoSlotCode}
                            onChange={(e) => setVideoSlotCode(e.target.value)}
                          >
                            <option value="">{say("选择加购录像拍摄要求", "Choose purchased video requirement")}</option>
                            {videoSlots.map((slot) => (
                              <option key={slot.code} value={slot.code}>
                                {slot.demonstration} · {slot.delivered ? say("已交付原件", "Verified") : say("待录制", "Required")}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    )}
                    {activeBursts.map((b) => (
                      <div key={b.id} className="actions">
                        <Tag tone="blue">{say("连拍中", "Burst")} {b.completed_count}/{b.target_count}</Tag>
                        <Action sm run={async () => { await request(`/staff/capture/console/bursts/${b.id}/stop`, "POST", {}); reloadCtx(); }}>
                          {say("停止连拍", "Stop burst")}
                        </Action>
                      </div>
                    ))}
                    {pendingImports.length > 0 && (
                      <p className="small muted" style={{ margin: 0 }}>
                        {say(`等待手机端选图授权中：${pendingImports.length} 条`, `Waiting for phone gallery authorization: ${pendingImports.length}`)}
                      </p>
                    )}
                  </div>
                )}

                {/* Collapsible Camera Lens/Exposure/Torch Controls (strictly capability-gated) */}
                <details>
                  <summary className="small muted" style={{ cursor: "pointer" }}>
                    {say("更多相机参数（对焦 / 补光灯 / 曝光 / 镜头 · 依设备真实能力）", "Camera controls (Focus / Torch / Exposure / Lens · Capability-gated)")}
                  </summary>
                  <div className="actions" style={{ marginTop: 8, flexWrap: "wrap" }}>
                    <Action sm disabled={!activeCaps.supports_tap_focus} run={async () => adjustCameraControl({ control_type: "tap_focus", focus_x: 0.5, focus_y: 0.5 }, say("中心对焦", "Center focus"))}>
                      {activeCaps.supports_tap_focus ? say("中心点按对焦", "Center tap focus") : say("点按对焦(不支持)", "Tap focus N/A")}
                    </Action>
                    <Action sm run={async () => adjustCameraControl({ control_type: "autofocus_reset" }, say("重置对焦", "Reset AF"))}>
                      {say("重置对焦", "Reset AF")}
                    </Action>
                    <Action sm disabled={!activeCaps.supports_torch} run={async () => adjustCameraControl({ control_type: "torch_toggle", torch_enabled: true }, say("补光灯", "Torch"))}>
                      {activeCaps.supports_torch ? say("开启补光灯", "Torch on") : say("补光灯(不支持)", "Torch N/A")}
                    </Action>
                    <Action sm disabled={!activeCaps.supports_exposure_comp} run={async () => adjustCameraControl({ control_type: "exposure_bias", exposure_ev: 0.5 }, "+0.5 EV")}>
                      {activeCaps.supports_exposure_comp ? say("曝光 +0.5EV", "Exposure +0.5EV") : say("曝光(不支持)", "Exposure N/A")}
                    </Action>
                    {availableLenses.map((lens) => (
                      <Action key={lens} sm run={async () => adjustCameraControl({ control_type: "select_lens", lens_code: lens }, lens)}>
                        {say("镜头", "Lens")} {lens}
                      </Action>
                    ))}
                    <Action sm disabled={!activeCaps.supports_optical_zoom} run={async () => adjustCameraControl({ control_type: "zoom_ratio", zoom_factor: 2, optical_zoom_claimed: true }, "2×")}>
                      {activeCaps.supports_optical_zoom ? say("光学 2x 变焦", "2× optical") : say("无光学变焦", "No optical zoom")}
                    </Action>
                    <label className="small" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span>{say("默认录像上限(秒)", "Max video(s)")}</span>
                      <input
                        type="number"
                        min={5}
                        max={600}
                        disabled={Boolean(videoSlot && !videoProbe)}
                        value={videoSlot && !videoProbe ? videoSlot.max_duration_sec : videoMaxSec}
                        onChange={(e) => setVideoMaxSec(e.target.value)}
                        style={{ width: 72 }}
                      />
                    </label>
                  </div>
                </details>
              </div>
            </>
          )}

          {/* 5. Recent Task Media Thumbnails + Lightbox + Queue */}
          <div className="stack-xs">
            <strong className="small">
              {say(`本任务实拍原件 (${readyMedia.length})`, `Task originals (${readyMedia.length})`)}
            </strong>
            {readyMedia.length > 0 ? (
              <div className="capture-thumb-grid">
                {readyMedia.slice(0, 12).map((m) => (
                  <div key={m.id} className="capture-thumb-card">
                    {m.media_kind === "photo" && m.original_object_id ? (
                      <img
                        src={`/api/v1/storage/objects/${m.original_object_id}/stream`}
                        alt={String(m.capture_key)}
                        className="capture-thumb-img"
                        onClick={() => setLightboxMedia(m)}
                        style={{ cursor: "zoom-in" }}
                      />
                    ) : (
                      <div className="capture-thumb-img" style={{ display: "grid", placeItems: "center", color: "#cbd5e1", fontSize: 12 }}>
                        {labelFor(String(m.media_kind ?? "video"))}
                      </div>
                    )}
                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                      <code className="small" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.capture_key}</code>
                      <Tag tone={m.processing_state === "ready" ? "green" : m.processing_state === "failed" ? "red" : "yellow"}>
                        {labelFor(String(m.processing_state))}
                      </Tag>
                    </div>
                    <div className="actions" style={{ flexWrap: "wrap" }}>
                      {m.media_kind === "photo" && m.original_object_id && (
                        <button type="button" className="button sm ghost" onClick={() => setLightboxMedia(m)}>
                          {say("放大", "Zoom")}
                        </button>
                      )}
                      {onSelectEvidence && m.processing_state === "ready" && (
                        <Action sm run={async () => onSelectEvidence(m.id)}>{say("选用证据", "Use")}</Action>
                      )}
                      {onOpenEditor && m.media_kind === "photo" && m.original_ready && (
                        <Action sm run={async () => onOpenEditor(m.id, readyMedia)}>{say("标注", "Annotate")}</Action>
                      )}
                      {m.processing_state === "failed" && (
                        <Action sm run={async () => { await request(`/evidence/${m.id}/retry-processing`, "POST", {}); reloadCtx(); }}>
                          {say("重试", "Retry")}
                        </Action>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <span className="small muted">{say("暂无关联本任务的拍摄原件。", "No captured originals linked to this task yet.")}</span>
            )}

            {localQueue.length > 0 && (
              <details>
                <summary className="small muted" style={{ cursor: "pointer" }}>
                  {say(`设备上传队列明细 (${localQueue.length})`, `Device upload queue (${localQueue.length})`)}
                </summary>
                <div className="stack-xs" style={{ marginTop: 6 }}>
                  {localQueue.slice(0, 8).map((q) => (
                    <div key={q.id} className="small muted">
                      <code>{q.capture_key}</code> · {labelFor(String(q.queue_state))} ({q.uploaded_chunks}/{q.chunk_count})
                    </div>
                  ))}
                </div>
              </details>
            )}

            <details>
              <summary className="small muted" style={{ cursor: "pointer" }}>
                {say(
                  `待传与证据同步队列 (${syncItems.length}) · 就绪 ${syncItems.filter((i) => i.processing_state === "ready").length} / 处理中 ${syncItems.filter((i) => ["processing", "awaiting_upload", "pending"].includes(String(i.processing_state))).length} / 异常 ${syncItems.filter((i) => ["failed", "quarantined"].includes(String(i.processing_state))).length}`,
                  `Evidence sync queue (${syncItems.length}) · Ready ${syncItems.filter((i) => i.processing_state === "ready").length} / Pending ${syncItems.filter((i) => ["processing", "awaiting_upload", "pending"].includes(String(i.processing_state))).length} / Issues ${syncItems.filter((i) => ["failed", "quarantined"].includes(String(i.processing_state))).length}`,
                )}
              </summary>
              <div className="stack-xs" style={{ marginTop: 6 }}>
                <div className="actions">
                  <button type="button" className="button sm" onClick={syncQueueLoad.reload}>
                    {say("刷新队列", "Refresh queue")}
                  </button>
                  <Link className="button sm" href="/wh/sync">
                    {say("打开完整同步队列 →", "Open Sync Queue →")}
                  </Link>
                </div>
                {syncItems.slice(0, 6).map((item) => (
                  <div key={String(item.id)} className="small muted">
                    <code>{item.capture_key}</code> · {labelFor(String(item.processing_state))} ({item.media_kind})
                  </div>
                ))}
              </div>
            </details>
          </div>
        </div>
      )}

      {/* Zoom Lightbox Modal for Original Preview */}
      {lightboxMedia && (
        <div
          className="capture-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxMedia(null)}
        >
          <div className="capture-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <strong>{lightboxMedia.capture_key} · {labelFor(String(lightboxMedia.camera_role ?? ""))}</strong>
              <button type="button" className="button sm ghost" onClick={() => setLightboxMedia(null)}>
                {say("关闭", "Close")}
              </button>
            </div>
            {lightboxMedia.original_object_id && (
              <img
                src={`/api/v1/storage/objects/${lightboxMedia.original_object_id}/stream`}
                alt={String(lightboxMedia.capture_key)}
                style={{ maxWidth: "100%", maxHeight: "70vh", objectFit: "contain", background: "#0f172a", borderRadius: 8 }}
              />
            )}
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <span className="small muted">
                {lightboxMedia.pixel_width && lightboxMedia.pixel_height ? `${lightboxMedia.pixel_width}×${lightboxMedia.pixel_height} · ` : ""}
                {labelFor(String(lightboxMedia.processing_state))}
              </span>
              <div className="actions">
                {onOpenEditor && lightboxMedia.original_ready && (
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={() => {
                      const idToOpen = lightboxMedia.id;
                      setLightboxMedia(null);
                      onOpenEditor(idToOpen, readyMedia);
                    }}
                  >
                    {say("进入无损标注编辑", "Open photo editor")}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
