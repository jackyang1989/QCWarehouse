"use client";

import { useEffect, useRef, useState } from "react";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";
import { PcBrowserPreview } from "./capture-browser-preview";
import { useLocale } from "./locale-context";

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
      setBanner(`已向 ${activeSession.camera_role} 下发相机控制：${label}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to adjust camera control");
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
          <strong>PC 摄影控制台</strong>
          <Tag tone={sessions.length > 0 ? "green" : "gray"}>在线机位 {sessions.length}</Tag>
          {activeRecordings.length > 0 && <Tag tone="red">正在录像 ({activeRecordings.length} 台)</Tag>}
          <Tag tone={failedUploadCount > 0 ? "red" : pendingUploadCount > 0 ? "yellow" : "green"}>
            待传 {pendingUploadCount} · 失败 {failedUploadCount}
          </Tag>
        </div>
        <div className="actions">
          <Action sm run={async () => persistLayout("collapsed")}>
            {layoutMode === "collapsed" ? "● 收起" : "收起"}
          </Action>
          <Action sm run={async () => persistLayout("docked")}>
            {layoutMode === "docked" ? "● 停靠展开" : "停靠展开"}
          </Action>
          <Action sm run={async () => persistLayout("enlarged")}>
            {layoutMode === "enlarged" ? "● 放大取景" : "放大取景"}
          </Action>
        </div>
      </div>

      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      {/* Always surface active video recordings on OTHER cameras so switching views never hides live recordings */}
      {activeRecordings.length > 0 && (
        <div className="notice" style={{ borderColor: "#dc2626" }}>
          <strong>进行中录像提醒（切换机位不隐藏）：</strong>{" "}
          {activeRecordings.map((rec) => `${rec.camera_role ?? "camera"} (${rec.command_key})`).join(" · ")}
        </div>
      )}

      {layoutMode !== "collapsed" && (
        <Panel
          title={`嵌入式多机位控制${layoutMode === "enlarged" ? "（放大精细对焦视图）" : `（侧边停靠 ${dockedWidthPx}px）`}`}
          subtitle="仅控制当前有权工位已绑定设备；网格与旋转仅为预览辅助，绝不写入原图。"
        >
          {layoutMode === "docked" && (
            <label className="small" style={{ display: "block", marginBottom: 8 }}>
              控制台宽度调节 ({dockedWidthPx}px)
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
              <strong>检查点推荐机位 ({presetRec.preset.code})：</strong>
              {presetRec.reason}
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
                {s.camera_role} · {s.device_code} ({s.preview_channel_state})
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
                  <span>目标机位：{activeSession.camera_role} · {activeSession.device_code}</span>
                </div>
                <p className="small" style={{ marginTop: 6, color: "#cbd5e1" }}>
                  权限：{activeSession.camera_permission_state} · 控制：{activeSession.control_channel_state} · 上传：{activeSession.upload_channel_state}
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
                        setBanner(`已向 ${activeSession.camera_role} 发送 ${sec}s 鼠标快门指令 (${res.command.id})。`);
                        ctxLoad.reload();
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : "Failed to trigger shutter");
                      }
                    }}
                  >
                    {sec === 0 ? "立即拍照" : `延时 ${sec}s`}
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
                      setBanner(`已启动有限连拍批次 (${res.burst_batch?.target_count} 张)。`);
                      ctxLoad.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : "Failed to start burst");
                    }
                  }}
                >
                  有限连拍 ({burstCount}张)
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
                      setErr(e instanceof Error ? e.message : "Failed to start video");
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
                      setBanner(`已请求手机人工授权选择相册文件 (${res.import_request?.id})，严禁无授权浏览相册。`);
                      ctxLoad.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : "Failed to request gallery import");
                    }
                  }}
                >
                  请手机授权选图导入
                </Action>
              </div>

              <div className="actions" style={{ marginBottom: 8 }}>
                <label className="check">
                  <input type="checkbox" checked={previewGrid} onChange={(e) => setPreviewGrid(e.target.checked)} />
                  <span>预览九宫格辅助（不改原图）</span>
                </label>
                <Action sm run={async () => setPreviewRotationDeg((((previewRotationDeg + 90) % 360) as 0 | 90 | 180 | 270))}>
                  预览旋转 {previewRotationDeg}°
                </Action>
                <label className="check">
                  <input type="checkbox" checked={soundEnabled} onChange={(e) => setSoundEnabled(e.target.checked)} />
                  <span>提示音反馈</span>
                </label>
                <label className="small">
                  连拍张数 <input type="number" min={2} max={10} value={burstCount} onChange={(e) => setBurstCount(e.target.value)} style={{ width: 56 }} />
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
                  run={async () => adjustCameraControl({ control_type: "tap_focus", focus_x: 0.5, focus_y: 0.5 }, "中心点按对焦")}
                >
                  {activeCaps.supports_tap_focus ? "点按对焦" : "点按对焦(设备不支持)"}
                </Action>
                <Action sm run={async () => adjustCameraControl({ control_type: "autofocus_reset" }, "重置自动对焦")}>
                  重置对焦
                </Action>
                <Action
                  sm
                  disabled={!activeCaps.supports_torch}
                  run={async () => adjustCameraControl({ control_type: "torch_toggle", torch_enabled: true }, "开启补光灯")}
                >
                  {activeCaps.supports_torch ? "开启补光灯" : "补光灯(设备不支持)"}
                </Action>
                <Action
                  sm
                  disabled={!activeCaps.supports_exposure_comp}
                  run={async () => adjustCameraControl({ control_type: "exposure_bias", exposure_ev: 0.5 }, "曝光 +0.5 EV")}
                >
                  {activeCaps.supports_exposure_comp ? "曝光 +0.5EV" : "曝光(设备不支持)"}
                </Action>
                {availableLenses.map((lens) => (
                  <Action
                    key={lens}
                    sm
                    run={async () => adjustCameraControl({ control_type: "select_lens", lens_code: lens }, `切换镜头 ${lens}`)}
                  >
                    镜头 {lens}
                  </Action>
                ))}
                <Action
                  sm
                  disabled={!activeCaps.supports_optical_zoom}
                  run={async () => adjustCameraControl({ control_type: "zoom_ratio", zoom_factor: 2, optical_zoom_claimed: true }, "光学 2x")}
                >
                  {activeCaps.supports_optical_zoom ? "光学 2x 变焦" : "无光学变焦(仅预览辅助)"}
                </Action>
              </div>
            </>
          ) : (
            <div className="notice">当前工位暂无已配对在线相机，请先在「媒体与证据 → 无线三通道协议 (189)」配对连接。</div>
          )}

          {pendingCommands.map((cmd) => (
            <div key={cmd.id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="yellow">
                待拍倒计时 · {cmd.camera_role} · {cmd.capture_mode}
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
                    setBanner(`已取消待拍指令 (${cmd.command_key})。`);
                    ctxLoad.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : "Failed to cancel command");
                  }
                }}
              >
                取消待拍/倒计时
              </Action>
            </div>
          ))}

          {activeBursts.map((b) => (
            <div key={b.id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="blue">连拍中 {b.completed_count}/{b.target_count}</Tag>
              <Action
                sm
                run={async () => {
                  await request(`/staff/capture/console/bursts/${b.id}/stop`, "POST", {});
                  ctxLoad.reload();
                }}
              >
                停止连拍
              </Action>
            </div>
          ))}

          {activeRecordings.map((r) => (
            <div key={r.command_id} className="actions" style={{ marginBottom: 6 }}>
              <Tag tone="red">录像进行中：{r.camera_role} · {r.command_key}</Tag>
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
                  停止录像并保存原件
                </Action>
              )}
            </div>
          ))}

          {pendingImports.length > 0 && (
            <p className="small muted">待手机系统选择器确认导入请求：{pendingImports.length} 条</p>
          )}

          <div className="grid two" style={{ marginTop: 8 }}>
            <div>
              <strong className="small">本机待传 / 本地已保存队列（不冒充云端 READY）</strong>
              {localQueue.slice(0, 5).map((q) => (
                <div key={q.id} className="small muted">
                  <code>{q.capture_key}</code> · {q.queue_state} ({q.uploaded_chunks}/{q.chunk_count})
                </div>
              ))}
            </div>
            <div>
              <strong className="small">已核验服务端原件（可直接关联测量/缺陷）</strong>
              {readyMedia.slice(0, 5).map((m) => (
                <div key={m.id} className="small actions">
                  <code>{m.capture_key}</code>
                  <Tag tone={m.processing_state === "ready" ? "green" : "yellow"}>{m.processing_state}</Tag>
                  {onSelectEvidence && m.processing_state === "ready" && (
                    <Action sm run={async () => onSelectEvidence(m.id)}>选用证据</Action>
                  )}
                  {onOpenEditor && m.media_kind === "photo" && m.original_ready && (
                    <Action sm run={async () => onOpenEditor(m.id, readyMedia)}>标注编辑</Action>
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
