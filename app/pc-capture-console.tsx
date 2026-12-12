"use client";

import { useEffect, useRef, useState } from "react";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";
import { PcBrowserPreview } from "./capture-browser-preview";
import { useLocale } from "./locale-context";

const captureLabels:Record<string,[string,string]>={
  A_overhead:["A 俯拍","A Overhead"], B_detail_macro:["B 微距","B Macro"], C_mobile_handheld:["C 手持","C Handheld"],
  connected:["已连接","Connected"], degraded:["连接不稳","Unstable"], disconnected:["已断开","Disconnected"],
  idle:["空闲","Idle"], negotiating:["连接中","Connecting"], lan_direct:["局域网直连","Direct LAN"], turn_relay:["中继连接","Relay"],
  granted:["已允许","Granted"], denied:["已拒绝","Denied"], revoked:["已撤销","Revoked"], unknown:["未知","Unknown"],
  paused:["已暂停","Paused"], storage_low:["空间不足","Low storage"], blocked:["已阻断","Blocked"],
  photo:["照片","Photo"], burst:["连拍","Burst"], video:["视频","Video"], import:["导入","Import"], device_test:["设备测试","Device test"],
  local_persisted:["本地已存","Saved locally"], upload_authorized:["已授权上传","Upload authorized"],
  uploading:["上传中","Uploading"], upload_paused:["上传暂停","Upload paused"], upload_failed:["上传失败","Upload failed"],
  server_verifying:["服务端核验中","Verifying"], ready_verified:["已核验","Verified"], quarantined:["已隔离","Quarantined"],
  cleanup_eligible:["可清理本地副本","Eligible for cleanup"], cleaned_on_device:["本地副本已清理","Local copy removed"],
  awaiting_upload:["待上传","Awaiting upload"], uploaded_unverified:["已上传待核验","Awaiting verification"],
  scanning:["扫描中","Scanning"], processing:["处理中","Processing"], ready:["已就绪","Ready"],
  failed:["失败","Failed"], cancelled:["已取消","Cancelled"],
};

type ConsoleLayoutMode = "collapsed" | "docked" | "enlarged";

export function PcCaptureConsole({
  inspectionTaskId,
  workstationId,
  checkpointCode,
  presetCode,
  onSelectEvidence,
  onOpenEditor,
}: {
  inspectionTaskId: string;
  workstationId?: string | null;
  checkpointCode?: string | null;
  presetCode?: string | null;
  onSelectEvidence?: (evidenceId: string) => void | Promise<void>;
  onOpenEditor?: (evidenceId: string, readyMediaList: Row[]) => void;
}) {
  const zh = useLocale().locale === "zh-CN";
  const say=(cn:string,en:string)=>zh?cn:en;
  const labelFor=(key:string)=>captureLabels[key]?.[zh?0:1]??key;
  const qs = new URLSearchParams({ inspection_task_id: inspectionTaskId });
  if (workstationId) qs.set("workstation_id", workstationId);
  if (presetCode) qs.set("preset_code", presetCode);
  const ctxLoad = useLoad(`/staff/capture/console/context?${qs.toString()}`);

  const scopeKey = workstationId || "*";
  const hydratedScopeRef = useRef<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<ConsoleLayoutMode>("collapsed");
  const [dockedWidthPx, setDockedWidthPx] = useState<number>(420);
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");
  const [countdownSec, setCountdownSec] = useState<0 | 3 | 5 | 10 | 15>(5);
  const [previewGrid, setPreviewGrid] = useState(false);
  const [previewRotationDeg, setPreviewRotationDeg] = useState<0 | 90 | 180 | 270>(0);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [burstCount, setBurstCount] = useState("4");
  const [videoMaxSec, setVideoMaxSec] = useState("60");
  const [videoSlotCode, setVideoSlotCode] = useState("");
  const [videoProbe,setVideoProbe] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const d = ctxLoad.data;
  const sessions: Row[] = d?.sessions ?? [];
  const pendingCommands: Row[] = d?.pending_commands ?? [];
  const activeRecordings: Row[] = d?.active_recordings ?? [];
  const videoSlots: Row[] = d?.commercial_video_slots ?? [];
  const videoSlot = videoSlots.find(slot => slot.code === videoSlotCode);
  const effectiveVideoLimit = Number(videoSlot?.max_duration_sec ?? videoMaxSec);
  const activeBursts: Row[] = d?.active_bursts ?? [];
  const pendingImports: Row[] = d?.pending_gallery_imports ?? [];
  const localQueue: Row[] = d?.local_upload_queue ?? [];
  const readyMedia: Row[] = d?.recent_task_media ?? [];
  const presetRec = d?.preset_recommendation;

  useEffect(() => {
    if (!d?.preferences || hydratedScopeRef.current === scopeKey) return;
    hydratedScopeRef.current = scopeKey;
    setLayoutMode(d.preferences.layout_mode ?? "collapsed");
    setDockedWidthPx(Number(d.preferences.docked_width_px ?? 420));
    setCountdownSec((d.preferences.default_countdown_sec ?? 5) as 0 | 3 | 5 | 10 | 15);
    setSoundEnabled(Boolean(d.preferences.sound_feedback_enabled));
    setPreviewGrid(Boolean(d.preferences.grid_overlay_enabled));
  }, [d?.preferences, scopeKey]);

  useEffect(() => {
    if (!selectedSessionId && sessions.length > 0) {
      setSelectedSessionId(presetRec?.recommended_session_id ?? sessions[0].id);
    }
  }, [selectedSessionId, sessions, presetRec?.recommended_session_id]);

  const activeSession = sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null;
  const activeCaps = (activeSession?.spec_meta ?? {}) as Record<string, any>;
  const availableLenses = Array.isArray(activeCaps.available_lenses) ? activeCaps.available_lenses.map(String) : [];
  const pendingUploadCount = localQueue.filter((q) => !["ready_verified", "cleanup_eligible", "cleaned_on_device"].includes(q.queue_state)).length;
  const failedUploadCount = localQueue.filter((q) => q.queue_state === "upload_failed").length;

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

  async function persistLayout(nextMode: ConsoleLayoutMode, nextWidth = dockedWidthPx) {
    setLayoutMode(nextMode);
    setDockedWidthPx(nextWidth);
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

  return (
    <div
      style={{
        display: "grid",
        gap: 8,
        ...(layoutMode === "docked" ? { maxWidth: `${dockedWidthPx}px`, width: "100%" } : {}),
        ...(layoutMode === "enlarged" ? { border: "2px solid #2563eb", padding: 12, borderRadius: 8, background: "#f8fafc" } : {}),
      }}
    >
      {/* Compact Top Status Bar — always preserves online / recording / pending counts */}
      <div className="panel" style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div className="actions" style={{ alignItems: "center" }}>
          <strong>{say("PC 摄影控制台", "Camera console")}</strong>
          {d ? <Tag tone={sessions.length > 0 && !ctxLoad.error ? "green" : "gray"}>{ctxLoad.error ? say("上次在线机位","Last known online") : say("在线机位","Online cameras")} {sessions.length}</Tag>
            : <Tag tone="gray">{ctxLoad.error ? say("机位状态未知","Camera status unknown") : say("正在读取机位…","Loading cameras…")}</Tag>}
          {activeRecordings.length > 0 && <Tag tone="red">{say("正在录像","Recording")} ({activeRecordings.length})</Tag>}
          {d && !ctxLoad.error && <Tag tone={failedUploadCount > 0 ? "red" : pendingUploadCount > 0 ? "yellow" : "green"}>
            {say("待传","Pending")} {pendingUploadCount} · {say("失败","Failed")} {failedUploadCount}
          </Tag>}
        </div>
        <div className="actions">
          <Action sm run={async () => persistLayout("collapsed")}>
            {layoutMode === "collapsed" && "● "}{say("收起","Collapse")}
          </Action>
          <Action sm run={async () => persistLayout("docked")}>
            {layoutMode === "docked" && "● "}{say("停靠展开","Dock")}
          </Action>
          <Action sm run={async () => persistLayout("enlarged")}>
            {layoutMode === "enlarged" && "● "}{say("放大取景","Enlarge")}
          </Action>
        </div>
      </div>

      {ctxLoad.error && <div role="alert">
        <ErrorBlock error={ctxLoad.error} />
        <p>{say("相机状态未能更新，请先重新核对设备状态。","Camera status could not be refreshed. Check the device again before use.")}</p>
        <Action sm run={async () => ctxLoad.reload()}>{say("重新读取机位","Refresh cameras")}</Action>
      </div>}
      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      {/* Always surface active video recordings on OTHER cameras so switching views never hides live recordings */}
      {activeRecordings.length > 0 && (
        <div className="notice" style={{ borderColor: "#dc2626" }}>
          <strong>{say("正在录像的机位：", "Recording on: ")}</strong>{" "}
          {activeRecordings.map((rec) => `${rec.camera_role ? labelFor(rec.camera_role) : say("机位","Camera")} (${rec.command_key})`).join(" · ")}
        </div>
      )}

      {layoutMode !== "collapsed" && (
        <Panel
          title={say(`嵌入式多机位控制${layoutMode === "enlarged" ? "（放大精细对焦视图）" : `（侧边停靠 ${dockedWidthPx}px）`}`, `Camera controls${layoutMode === "enlarged" ? " (enlarged)" : ` (docked, ${dockedWidthPx}px)`}`)}
          subtitle={say("仅控制当前有权工位已绑定设备；网格与旋转仅为预览辅助，绝不写入原图。", "Only paired devices on your authorized station can be controlled. Grid and rotation affect the preview, not the original.")}
        >
          {layoutMode === "docked" && (
            <label className="small" style={{ display: "block", marginBottom: 8 }}>
              {say("控制台宽度","Console width")} ({dockedWidthPx}px)
              <input
                type="range"
                min={320}
                max={720}
                step={20}
                value={dockedWidthPx}
                onChange={(e) => persistLayout("docked", Number(e.target.value))}
              />
            </label>
          )}

          {presetRec && (
            <div className="notice" style={{ marginBottom: 8 }}>
              <strong>{say("检查点推荐机位","Recommended camera")} ({presetRec.preset.code}): </strong>
              {labelFor(presetRec.recommended_camera_role)} · {presetRec.recommended_camera_available
                ? <>{say("匹配在线设备","Matched device")} {sessions.find(s=>s.id===presetRec.recommended_session_id)?.device_code}</>
                : say("当前没有匹配的在线设备，请重新连接或选择其他可用机位。","No matching camera is connected. Reconnect or choose another available camera.")}
            </div>
          )}

          {/* Camera Role Selector Cards */}
          <div className="actions" style={{ marginBottom: 8 }}>
            {sessions.map((s) => (
              <Action
                key={s.id}
                sm
                primary={activeSession?.id === s.id}
                run={async () => setSelectedSessionId(s.id)}
              >
                {labelFor(s.camera_role)} · {s.device_code} ({labelFor(s.preview_channel_state)})
              </Action>
            ))}
          </div>

          {activeSession ? (
            <>
              <div
                className="panel"
                style={{
                  marginBottom: 8,
                  padding: 12,
                  background: "#0f172a",
                  color: "#f8fafc",
                  transform: `rotate(${previewRotationDeg}deg)`,
                  backgroundImage: previewGrid
                    ? "linear-gradient(to right, rgba(255,255,255,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.12) 1px, transparent 1px)"
                    : undefined,
                  backgroundSize: previewGrid ? "33.3% 33.3%" : undefined,
                }}
              >
                <div className="actions" style={{ justifyContent: "space-between" }}>
                  <span>{say("目标机位","Selected camera")}: {labelFor(activeSession.camera_role)} · {activeSession.device_code}</span>
                </div>
                <p className="small" style={{ marginTop: 6, color: "#cbd5e1" }}>
                  {say("权限","Permission")}: {labelFor(activeSession.camera_permission_state)} · {say("控制","Control")}: {labelFor(activeSession.control_channel_state)} · {say("上传","Upload")}: {labelFor(activeSession.upload_channel_state)}
                </p>
                <PcBrowserPreview key={activeSession.id} sessionId={activeSession.id} />
              </div>

              {/* Mouse Shutter 0/3/5/10/15s, Bounded Burst, Video, Gallery Import */}
              <div className="actions" style={{ marginBottom: 8, flexWrap: "wrap" }}>
                {([0, 3, 5, 10, 15] as const).map((sec) => (
                  <Action
                    key={sec}
                    primary={countdownSec === sec}
                    run={async () => {
                      setErr(null);
                      setBanner(null);
                      setCountdownSec(sec);
                      try {
                        const res = await request("/staff/capture/console/shutter", "POST", {
                          command_key: `PC-STILL-${Date.now().toString(36)}`,
                          session_id: activeSession.id,
                          action_mode: "still",
                          countdown_sec: sec,
                          evidence_purpose: "inspection_measurement",
                          inspection_task_id: inspectionTaskId,
                          checkpoint_code: checkpointCode ?? null,
                          preset_code: presetCode ?? null,
                        });
                        setBanner(say(`已向 ${labelFor(activeSession.camera_role)} 发送 ${sec} 秒快门指令 (${res.command.id})。`, `Shutter request sent to ${labelFor(activeSession.camera_role)}, delay ${sec}s (${res.command.id}).`));
                        ctxLoad.reload();
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : say("快门指令失败", "Failed to trigger shutter"));
                      }
                    }}
                  >
                    {sec === 0 ? say("立即拍照", "Take photo") : say(`延时 ${sec}s`, `After ${sec}s`)}
                  </Action>
                ))}
                <Action
                  run={async () => {
                    setErr(null);
                    setBanner(null);
                    try {
                      const res = await request("/staff/capture/console/shutter", "POST", {
                        command_key: `PC-BURST-${Date.now().toString(36)}`,
                        session_id: activeSession.id,
                        action_mode: "burst",
                        countdown_sec: 0,
                        burst_count: Number(burstCount || 4),
                        burst_interval_ms: 800,
                        evidence_purpose: "inspection_shot",
                        inspection_task_id: inspectionTaskId,
                        checkpoint_code: checkpointCode ?? null,
                      });
                      setBanner(say(`已启动有限连拍批次 (${res.burst_batch?.target_count} 张)。`, `Burst requested (${res.burst_batch?.target_count} photos).`));
                      ctxLoad.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : say("无法启动连拍", "Failed to start burst"));
                    }
                  }}
                >
                  {say(`有限连拍 (${burstCount}张)`, `Burst (${burstCount} photos)`)}
                </Action>
                <Action
                  disabled={videoSlots.length > 0 && !videoSlot && !videoProbe}
                  run={async () => {
                    setErr(null);
                    setBanner(null);
                    try {
                      const res = await request("/staff/capture/console/shutter", "POST", {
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
                      setBanner(zh ? `已下发开始录像指令（上限 ${effectiveVideoLimit} 秒）。` : `Recording requested. Limit ${effectiveVideoLimit}s.`);
                      ctxLoad.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : say("无法启动录像", "Failed to start video"));
                    }
                  }}
                >
                  {zh ? `开始录像（上限 ${effectiveVideoLimit} 秒）` : `Start recording (up to ${effectiveVideoLimit}s)`}
                </Action>
                <label><input type="checkbox" checked={videoProbe} onChange={event => {
                  setVideoProbe(event.target.checked);
                  setVideoSlotCode("");
                }} /> {zh ? "设备录像验证" : "Device recording verification"}</label>
                {videoSlots.length > 0 && !videoProbe && <label>{zh ? "加购视频段" : "Purchased clip"}
                  <select value={videoSlotCode} onChange={event => setVideoSlotCode(event.target.value)}>
                    <option value="">{zh ? "请选择拍摄要求" : "Choose a recording instruction"}</option>
                    {videoSlots.map(slot => <option key={slot.code} value={slot.code}>
                      {slot.demonstration} · {slot.delivered ? (zh ? "原件已验证" : "Original verified") : (zh ? "待录制" : "Recording required")}
                    </option>)}
                  </select>
                </label>}

                <Action
                  run={async () => {
                    setErr(null);
                    setBanner(null);
                    try {
                      const res = await request("/staff/capture/console/gallery-imports", "POST", {
                        request_key: `PC-GAL-${Date.now().toString(36)}`,
                        session_id: activeSession.id,
                        evidence_purpose: "inspection_shot",
                        inspection_task_id: inspectionTaskId,
                        checkpoint_code: checkpointCode ?? null,
                      });
                      setBanner(say(`已请求手机人工授权选择相册文件 (${res.import_request?.id})，严禁无授权浏览相册。`, `Import requested (${res.import_request?.id}). Choose files on the phone; no gallery access is granted.`));
                      ctxLoad.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : say("相册导入请求失败", "Failed to request gallery import"));
                    }
                  }}
                >
                  {say("请手机授权选图导入", "Request gallery import on phone")}
                </Action>
              </div>

              <div className="actions" style={{ marginBottom: 8 }}>
                <label className="check">
                  <input type="checkbox" checked={previewGrid} onChange={(e) => setPreviewGrid(e.target.checked)} />
                  <span>{say("预览九宫格辅助（不改原图）", "Preview grid (original unchanged)")}</span>
                </label>
                <Action sm run={async () => setPreviewRotationDeg((((previewRotationDeg + 90) % 360) as 0 | 90 | 180 | 270))}>
                  {say("预览旋转","Rotate preview")} {previewRotationDeg}°
                </Action>
                <label className="check">
                  <input type="checkbox" checked={soundEnabled} onChange={(e) => setSoundEnabled(e.target.checked)} />
                  <span>{say("提示音反馈", "Sound feedback")}</span>
                </label>
                <label className="small">
                  {say("连拍张数","Burst size")} <input type="number" min={2} max={10} value={burstCount} onChange={(e) => setBurstCount(e.target.value)} style={{ width: 56 }} />
                </label>
                <label className="small">
                  {zh ? "录像上限（秒）" : "Recording limit (seconds)"} <input type="number" min={5} max={600} disabled={Boolean(videoSlot && !videoProbe)}
                    value={videoSlot && !videoProbe ? videoSlot.max_duration_sec : videoMaxSec} onChange={(e) => setVideoMaxSec(e.target.value)} />

                </label>
              </div>

              {/* CAP05: Capability-gated real camera controls (no digital zoom masquerading as optical) */}
              <div className="actions" style={{ marginBottom: 8, flexWrap: "wrap" }}>
                <Action
                  sm
                  disabled={!activeCaps.supports_tap_focus}
                  run={async () => adjustCameraControl({ control_type: "tap_focus", focus_x: 0.5, focus_y: 0.5 }, say("中心点按对焦", "Focus at center"))}
                >
                  {activeCaps.supports_tap_focus ? say("点按对焦", "Tap to focus") : say("点按对焦(设备不支持)", "Tap focus unavailable")}
                </Action>
                <Action sm run={async () => adjustCameraControl({ control_type: "autofocus_reset" }, say("重置自动对焦", "Reset autofocus"))}>
                  {say("重置对焦", "Reset focus")}
                </Action>
                <Action
                  sm
                  disabled={!activeCaps.supports_torch}
                  run={async () => adjustCameraControl({ control_type: "torch_toggle", torch_enabled: true }, say("开启补光灯","Turn on torch"))}
                >
                  {activeCaps.supports_torch ? say("开启补光灯","Turn on torch") : say("补光灯(设备不支持)", "Torch unavailable")}
                </Action>
                <Action
                  sm
                  disabled={!activeCaps.supports_exposure_comp}
                  run={async () => adjustCameraControl({ control_type: "exposure_bias", exposure_ev: 0.5 }, say("曝光 +0.5 EV", "Exposure +0.5 EV"))}
                >
                  {activeCaps.supports_exposure_comp ? say("曝光 +0.5EV", "Exposure +0.5 EV") : say("曝光(设备不支持)", "Exposure control unavailable")}
                </Action>
                {availableLenses.map((lens) => (
                  <Action
                    key={lens}
                    sm
                    run={async () => adjustCameraControl({ control_type: "select_lens", lens_code: lens }, say(`切换镜头 ${lens}`, `Switch lens: ${lens}`))}
                  >
                    {say("镜头","Lens")} {lens}
                  </Action>
                ))}
                <Action
                  sm
                  disabled={!activeCaps.supports_optical_zoom}
                  run={async () => adjustCameraControl({ control_type: "zoom_ratio", zoom_factor: 2, optical_zoom_claimed: true }, say("光学 2x", "2× optical"))}
                >
                  {activeCaps.supports_optical_zoom ? say("光学 2x 变焦", "2× optical zoom") : say("无光学变焦(仅预览辅助)", "No optical zoom (preview only)")}
                </Action>
              </div>
            </>
          ) : (
            d && !ctxLoad.error && <div className="notice">{say("当前工位没有在线相机。请在「媒体与证据」的无线配对页签签发配对码，使用已批准的手机扫码后在电脑上确认。", "No camera is online at this workstation. Use wireless pairing under Media and evidence, scan the code on an approved phone and confirm on the computer.")}</div>
          )}

          {pendingCommands.map((cmd) => (
            <div key={cmd.id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="yellow">
                {say("待拍倒计时","Countdown")} · {labelFor(cmd.camera_role)} · {labelFor(cmd.capture_mode)}
                {cmd.countdown_remaining_ms != null ? ` (${Math.ceil(Number(cmd.countdown_remaining_ms) / 1000)}s)` : ""}
              </Tag>
              <Action
                sm
                run={async () => {
                  setErr(null);
                  try {
                    await request(`/staff/capture/commands/${cmd.id}/cancel`, "POST", {
                      reason: "operator_cancelled_countdown",
                    });
                    setBanner(say(`已取消待拍指令 (${cmd.command_key})。`, `Capture cancelled (${cmd.command_key}).`));
                    ctxLoad.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : say("取消拍摄指令失败", "Failed to cancel command"));
                  }
                }}
              >
                {say("取消待拍/倒计时", "Cancel countdown")}
              </Action>
            </div>
          ))}

          {activeBursts.map((b) => (
            <div key={b.id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="blue">{say("连拍中","Burst in progress")} {b.completed_count}/{b.target_count}</Tag>
              <Action
                sm
                run={async () => {
                  await request(`/staff/capture/console/bursts/${b.id}/stop`, "POST", {});
                  ctxLoad.reload();
                }}
              >
                {say("停止连拍", "Stop burst")}
              </Action>
            </div>
          ))}

          {activeRecordings.map((r) => (
            <div key={r.command_id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="red">{say("录像进行中","Recording")}: {labelFor(r.camera_role)} · {r.command_key}</Tag>
              {(r.session_id || activeSession?.id) && (
                <Action
                  sm
                  run={async () => {
                    await request(`/staff/capture/console/videos/${r.command_id}/stop`, "POST", {
                      session_id: r.session_id ?? activeSession?.id,
                    });
                    ctxLoad.reload();
                  }}
                >
                  {say("停止录像并保存原件", "Stop recording and save original")}
                </Action>
              )}
            </div>
          ))}

          {pendingImports.length > 0 && (
            <p className="small muted">{say("等待手机选图确认","Waiting for confirmation on phone")}: {pendingImports.length}</p>
          )}

          <div className="grid two" style={{ marginTop: 8 }}>
            <div>
              <strong className="small">{say("本机上传队列（本地保存不代表服务端已核验）", "Device upload queue (local saves still require verification)")}</strong>
              {localQueue.slice(0, 5).map((q) => (
                <div key={q.id} className="small muted">
                  <code>{q.capture_key}</code> · {labelFor(q.queue_state)} ({q.uploaded_chunks}/{q.chunk_count})
                </div>
              ))}
            </div>
            <div>
              <strong className="small">{say("任务原件与核验状态", "Task originals and verification status")}</strong>
              {readyMedia.slice(0, 5).map((m) => (
                <div key={m.id} className="small actions">
                  <code>{m.capture_key}</code>
                  <Tag tone={m.processing_state === "ready" ? "green" : "yellow"}>{labelFor(m.processing_state)}</Tag>
                  {onSelectEvidence && m.processing_state === "ready" && (
                    <Action sm run={async () => onSelectEvidence(m.id)}>{say("选用证据", "Use as evidence")}</Action>
                  )}
                  {onOpenEditor && m.media_kind === "photo" && m.original_ready && (
                    <Action sm run={async () => onOpenEditor(m.id, readyMedia)}>{say("标注编辑", "Annotate photo")}</Action>
                  )}
                </div>
              ))}
            </div>
          </div>
        </Panel>
      )}
    </div>
  );
}
