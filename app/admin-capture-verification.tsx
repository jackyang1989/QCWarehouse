"use client";

import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { Action, Empty, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";

export function AdminCaptureVerificationPanel() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const overview = useLoad("/staff/admin/capture-verification/overview");
  const [browserCaps, setBrowserCaps] = useState<{
    imageCapture: boolean;
    mediaRecorder: boolean;
    opfs: boolean;
    indexedDb: boolean;
    webrtc: boolean;
    wakeLock: boolean;
  } | null>(null);

  const [probeKey, setProbeKey] = useState(() => `PROBE-${Date.now().toString(36).toUpperCase()}`);
  const [warehouseId, setWarehouseId] = useState("");
  const [workstationId, setWorkstationId] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [probeCommandId, setProbeCommandId] = useState("");
  const [stillEvidenceId, setStillEvidenceId] = useState("");
  const [stillSha256, setStillSha256] = useState("");

  const [runLabel, setRunLabel] = useState("Warehouse Wi-Fi Probe");
  const [devicePlatform, setDevicePlatform] = useState("ios_safari");
  const [deviceModel, setDeviceModel] = useState("iPhone 15 Pro");
  const [osVersion, setOsVersion] = useState("iOS 18.x");
  const [browserVer, setBrowserVer] = useState("Safari 18.x");
  const [networkTopology, setNetworkTopology] = useState("isolated_lab_harness");
  const [isRealHardware, setIsRealHardware] = useState(false);
  const [cameraPermissionOk, setCameraPermissionOk] = useState(false);
  const [stillMode, setStillMode] = useState("image_capture_api");
  const [stillIsCanvasFallback, setStillIsCanvasFallback] = useState(false);
  const [previewTransport, setPreviewTransport] = useState("unavailable");
  const [persistenceBackend, setPersistenceBackend] = useState("indexeddb");
  const [storageDirectUploadOk, setStorageDirectUploadOk] = useState(false);
  const [contextFreezeLateUploadOk, setContextFreezeLateUploadOk] = useState(false);
  const [reconnectResumeOk, setReconnectResumeOk] = useState(false);
  const [verdict, setVerdict] = useState("pending_real_hardware");
  const [notes, setNotes] = useState("");

  const [iosTrack, setIosTrack] = useState("pending_real_device_verification");
  const [androidTrack, setAndroidTrack] = useState("pending_real_device_verification");
  const [decisionStatus, setDecisionStatus] = useState("pending_real_hardware");
  const [iosRunId, setIosRunId] = useState("");
  const [androidRunId, setAndroidRunId] = useState("");
  const [pcRunId, setPcRunId] = useState("");
  const [rationale, setRationale] = useState("");

  const [err, setErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  useEffect(() => {
    setBrowserCaps({
      imageCapture: typeof (window as any).ImageCapture === "function",
      mediaRecorder: typeof window.MediaRecorder === "function",
      opfs: Boolean(navigator.storage && typeof navigator.storage.getDirectory === "function"),
      indexedDb: typeof window.indexedDB !== "undefined",
      webrtc: typeof window.RTCPeerConnection === "function",
      wakeLock: Boolean((navigator as any).wakeLock),
    });
  }, []);

  const d = overview.data;
  const gate = d?.real_hardware_gate;
  const runs: Row[] = d?.runs ?? [];
  const decisions: Row[] = d?.decisions ?? [];
  const inv = d?.inventory;
  const derivedNativePlatforms = [
    ...(iosTrack === "native_ios_avfoundation" ? ["ios"] : []),
    ...(androidTrack === "native_android_camerax" ? ["android"] : []),
  ];

  return (
    <Panel
      title={copy("早期无线摄影技术验证与路线门禁（TASK-189A · §113.3）", "Wireless Capture Verification & Track Gate (TASK-189A · §113.3)")}
      subtitle={copy(
        "严格隔离于 device_test 探针上下文，不触发任何真实客户订单/报告业务；未完成真机矩阵前真实硬件状态保持 PENDING_REAL_HARDWARE。",
        "Isolated under device_test probe context without affecting real customer orders or reports; hardware readiness remains PENDING_REAL_HARDWARE until real-device verification passes.",
      )}
      badge={
        gate ? (
          <Tag tone={gate.ready_for_final_selection ? "green" : "yellow"}>
            {gate.status_badge}
          </Tag>
        ) : undefined
      }
    >
      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      {browserCaps && (
        <div className="panel">
          <h3>{copy("当前 PC 浏览器原生摄影探针能力检测", "Current Browser Native Capture Capabilities")}</h3>
          <div className="actions">
            <Tag tone={browserCaps.imageCapture ? "green" : "yellow"}>ImageCapture: {browserCaps.imageCapture ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
            <Tag tone={browserCaps.mediaRecorder ? "green" : "yellow"}>MediaRecorder: {browserCaps.mediaRecorder ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
            <Tag tone={browserCaps.opfs ? "green" : "yellow"}>OPFS: {browserCaps.opfs ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
            <Tag tone={browserCaps.indexedDb ? "green" : "red"}>IndexedDB: {browserCaps.indexedDb ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
            <Tag tone={browserCaps.webrtc ? "green" : "red"}>WebRTC: {browserCaps.webrtc ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
            <Tag tone={browserCaps.wakeLock ? "green" : "yellow"}>WakeLock: {browserCaps.wakeLock ? copy("支持", "Supported") : copy("不支持", "Unsupported")}</Tag>
          </div>
        </div>
      )}

      {inv && (
        <div className="grid three">
          <div className="card">
            <strong>{copy("仓库与工位盘点", "Warehouses & Workstations")}</strong>
            <p className="muted">{copy(`活跃仓 ${inv.warehouses?.length ?? 0} 个 · 工位 ${inv.workstations?.length ?? 0} 个`, `${inv.warehouses?.length ?? 0} active warehouse(s) · ${inv.workstations?.length ?? 0} station(s)`)}</p>
          </div>
          <div className="card">
            <strong>{copy("登记设备与探针命令", "Registered Devices & Probe Commands")}</strong>
            <p className="muted">
              {copy(
                `已登记设备 ${inv.devices?.length ?? 0} 台 · device_test 命令 ${(inv.device_test_commands_by_status ?? []).reduce((s: number, r: Row) => s + Number(r.count || 0), 0)} 条`,
                `${inv.devices?.length ?? 0} device(s) · ${(inv.device_test_commands_by_status ?? []).reduce((s: number, r: Row) => s + Number(r.count || 0), 0)} device_test command(s)`,
              )}
            </p>
          </div>
          <div className="card">
            <strong>{copy("目标对象存储就绪度", "Object Storage Readiness")}</strong>
            <p className="muted">
              {(inv.storage_targets ?? []).length > 0
                ? copy(`${inv.storage_targets.length} 个已就绪存储实例 (${inv.storage_targets[0].provider_type})`, `${inv.storage_targets.length} ready storage target(s) (${inv.storage_targets[0].provider_type})`)
                : copy("未检测到活跃存储实例", "No active storage target detected")}
            </p>
          </div>
        </div>
      )}

      {gate && (
        <div className="notice">
          <strong>{copy("推荐分支状态：", "Track status: ")}</strong> iOS = <code>{gate.ios_track}</code> · Android = <code>{gate.android_track}</code>
          {" · "}{copy("真机核验：", "Real-device check: ")}iPhone={gate.has_real_ios_pass ? copy("已通过", "Passed") : copy("待真机", "Pending hardware")} / Android={gate.has_real_android_pass ? copy("已通过", "Passed") : copy("待真机", "Pending hardware")} / PC={gate.has_real_pc_pass ? copy("已通过", "Passed") : copy("待真机", "Pending hardware")}
        </div>
      )}

      <div className="panel">
        <h3>{copy("1. 下发隔离测试探针指令（仅 device_test，零客户关联）", "1. Issue Isolated Probe Command (device_test Only)")}</h3>
        <div className="grid four">
          <label>
            {copy("探针指令键", "Probe Command Key")}
            <input value={probeKey} onChange={(e) => setProbeKey(e.target.value)} placeholder="PROBE-..." />
          </label>
          <label>
            {copy("所属仓库（可选）", "Warehouse (optional)")}
            <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              <option value="">{copy("不限/按工位设备", "Any / match station or device")}</option>
              {(inv?.warehouses ?? []).map((w: Row) => (
                <option key={w.id} value={w.id}>{w.warehouse_code} · {isZh ? w.name_zh : (w.name_en ?? w.name_zh)}</option>
              ))}
            </select>
          </label>
          <label>
            {copy("所属工位（可选）", "Workstation (optional)")}
            <select value={workstationId} onChange={(e) => setWorkstationId(e.target.value)}>
              <option value="">{copy("未指定工位", "Unassigned")}</option>
              {(inv?.workstations ?? []).map((s: Row) => (
                <option key={s.id} value={s.id}>{s.station_code} · {isZh ? s.name_zh : (s.name_en ?? s.name_zh)}</option>
              ))}
            </select>
          </label>
          <label>
            {copy("登记设备（可选）", "Device (optional)")}
            <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              <option value="">{copy("未指定设备", "Unassigned")}</option>
              {(inv?.devices ?? []).map((dev: Row) => (
                <option key={dev.id} value={dev.id}>{dev.device_code} · {dev.approval_status}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="actions">
          <Action
            run={async () => {
              setErr(null);
              setBanner(null);
              try {
                const res = await request("/staff/admin/capture-verification/probe-command", "POST", {
                  command_key: probeKey,
                  warehouse_id: warehouseId || null,
                  workstation_id: workstationId || null,
                  device_id: deviceId || null,
                });
                setProbeCommandId(res.command.id);
                setBanner(
                  copy(
                    `已签发隔离测试探针指令 ${res.command.id}（evidence_purpose=${res.command.evidence_purpose}）。`,
                    `Issued isolated probe command ${res.command.id} (evidence_purpose=${res.command.evidence_purpose}).`,
                  ),
                );
                setProbeKey(`PROBE-${Date.now().toString(36).toUpperCase()}`);
                overview.reload();
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Failed to issue probe command");
              }
            }}
          >
            {copy("下发 device_test 探针命令", "Issue device_test Probe")}
          </Action>
        </div>
      </div>

      <div className="panel">
        <h3>{copy("2. 登记设备探测验证记录（禁将 Canvas 截图或隔离演示冒充真机）", "2. Record Device Probe Run (Canvas/Simulator Cannot Count as Real Hardware)")}</h3>
        <div className="grid four">
          <label>{copy("测试标签", "Run label")}<input value={runLabel} onChange={(e) => setRunLabel(e.target.value)} /></label>
          <label>
            {copy("设备平台", "Platform")}
            <select value={devicePlatform} onChange={(e) => setDevicePlatform(e.target.value)}>
              <option value="ios_safari">{copy("iOS Safari 网页", "iOS Safari Web")}</option>
              <option value="ios_native_capture">{copy("iOS 原生 AVFoundation Capture", "iOS Native AVFoundation")}</option>
              <option value="android_chrome">{copy("Android Chrome 网页", "Android Chrome Web")}</option>
              <option value="android_native_capture">{copy("Android 原生 CameraX Capture", "Android Native CameraX")}</option>
              <option value="desktop_browser">{copy("PC 桌面浏览器", "PC Desktop Browser")}</option>
            </select>
          </label>
          <label>{copy("型号", "Device model")}<input value={deviceModel} onChange={(e) => setDeviceModel(e.target.value)} /></label>
          <label>{copy("系统版本", "OS version")}<input value={osVersion} onChange={(e) => setOsVersion(e.target.value)} /></label>
        </div>
        <div className="grid four">
          <label>{copy("浏览器/App版本", "Browser / app version")}<input value={browserVer} onChange={(e) => setBrowserVer(e.target.value)} /></label>
          <label>
            {copy("网络拓扑", "Network topology")}
            <select value={networkTopology} onChange={(e) => setNetworkTopology(e.target.value)}>
              <option value="isolated_lab_harness">{copy("isolated_lab_harness（本地隔离夹具）", "isolated_lab_harness (Local lab harness)")}</option>
              <option value="warehouse_wifi_lan">{copy("warehouse_wifi_lan（实仓 Wi-Fi 直连）", "warehouse_wifi_lan (Warehouse Wi-Fi LAN)")}</option>
              <option value="warehouse_wifi_ap_isolated">{copy("warehouse_wifi_ap_isolated（AP 隔离）", "warehouse_wifi_ap_isolated (AP client isolation)")}</option>
              <option value="cross_nat_turn">{copy("cross_nat_turn（跨 NAT + TURN）", "cross_nat_turn (Cross-NAT + TURN)")}</option>
            </select>
          </label>
          <label>
            {copy("静态拍照接口", "Still capture API")}
            <select value={stillMode} onChange={(e) => setStillMode(e.target.value)}>
              <option value="image_capture_api">ImageCapture API</option>
              <option value="native_avfoundation">Native AVFoundation</option>
              <option value="native_camerax">Native CameraX</option>
              <option value="canvas_preview_rejected">{copy("Canvas Preview（禁止通过）", "Canvas Preview (rejected)")}</option>
              <option value="unsupported">Unsupported</option>
            </select>
          </label>
          <label>
            {copy("本地持久化方案", "Local persistence")}
            <select value={persistenceBackend} onChange={(e) => setPersistenceBackend(e.target.value)}>
              <option value="indexeddb">IndexedDB</option>
              <option value="opfs">OPFS</option>
              <option value="native_sandbox">Native App Sandbox</option>
              <option value="localstorage_rejected">{copy("localStorage（禁止通过）", "localStorage (rejected)")}</option>
              <option value="none">None</option>
            </select>
          </label>
        </div>
        <div className="grid four">
          <label>
            {copy("预览传输方式", "Preview transport")}
            <select value={previewTransport} onChange={(e) => setPreviewTransport(e.target.value)}>
              <option value="unavailable">{copy("unavailable（未确认）", "unavailable (Unverified)")}</option>
              <option value="webrtc_lan">{copy("webrtc_lan（实仓局域网）", "webrtc_lan (Warehouse LAN)")}</option>
              <option value="webrtc_turn">{copy("webrtc_turn（TURN 中继）", "webrtc_turn (TURN relay)")}</option>
            </select>
          </label>
          <label>{copy("探针指令 ID（可选）", "Probe command ID (optional)")}<input value={probeCommandId} onChange={(e) => setProbeCommandId(e.target.value)} placeholder="UUID" /></label>
          <label>{copy("静态原图证据 ID（可选）", "Still evidence ID (optional)")}<input value={stillEvidenceId} onChange={(e) => setStillEvidenceId(e.target.value)} placeholder="device_test evidence UUID" /></label>
          <label>{copy("实证 SHA-256（可选）", "Evidence SHA-256 (optional)")}<input value={stillSha256} onChange={(e) => setStillSha256(e.target.value)} placeholder={copy("64 位 hex", "64-char hex")} /></label>
        </div>
        <div className="actions">
          <label className="check">
            <input type="checkbox" checked={isRealHardware} onChange={(e) => setIsRealHardware(e.target.checked)} />
            <span>{copy("确认为物理真机 (is_real_hardware)", "Real physical device (is_real_hardware)")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={cameraPermissionOk} onChange={(e) => setCameraPermissionOk(e.target.checked)} />
            <span>{copy("相机权限通过", "Camera permission granted")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={stillIsCanvasFallback} onChange={(e) => setStillIsCanvasFallback(e.target.checked)} />
            <span>{copy("触发 Canvas 回退", "Canvas fallback triggered")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={storageDirectUploadOk} onChange={(e) => setStorageDirectUploadOk(e.target.checked)} />
            <span>{copy("真机直传存储通过", "Direct storage upload passed")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={contextFreezeLateUploadOk} onChange={(e) => setContextFreezeLateUploadOk(e.target.checked)} />
            <span>{copy("上下文冻结后迟传通过", "Context-frozen late upload passed")}</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={reconnectResumeOk} onChange={(e) => setReconnectResumeOk(e.target.checked)} />
            <span>{copy("断线重连断点续传通过", "Reconnect resume passed")}</span>
          </label>
        </div>
        <div className="grid three">
          <label>
            {copy("判定结果", "Verdict")}
            <select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
              <option value="pending_real_hardware">{copy("pending_real_hardware（待真机补验）", "pending_real_hardware (Awaiting real device)")}</option>
              <option value="passed_isolated_harness">{copy("passed_isolated_harness（夹具通过）", "passed_isolated_harness (Harness passed)")}</option>
              <option value="passed_real_hardware">{copy("passed_real_hardware（真机通过·需MFA）", "passed_real_hardware (Real hardware · MFA)")}</option>
              <option value="failed_capability">{copy("failed_capability（能力不足·转必要原生）", "failed_capability (Needs native capture)")}</option>
            </select>
          </label>
          <label>{copy("备注与限制", "Notes & limitations")}<input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={copy("设备限制或失败原因", "Device limitations or failure details")} /></label>
          <div className="actions">
            <Action
              primary
              run={async () => {
                setErr(null);
                setBanner(null);
                try {
                  const res = await request("/staff/admin/capture-verification/runs", "POST", {
                    warehouse_id: warehouseId || null,
                    workstation_id: workstationId || null,
                    device_id: deviceId || null,
                    probe_command_id: probeCommandId || null,
                    still_media_evidence_id: stillEvidenceId || null,
                    still_original_sha256: stillSha256 || null,
                    run_label: runLabel,
                    device_platform: devicePlatform,
                    device_model: deviceModel,
                    os_version: osVersion,
                    browser_or_app_version: browserVer,
                    network_topology: networkTopology,
                    is_real_hardware: isRealHardware,
                    camera_permission_ok: cameraPermissionOk,
                    still_capture_mode: stillMode,
                    still_is_canvas_fallback: stillIsCanvasFallback,
                    preview_transport: previewTransport,
                    local_persistence_backend: persistenceBackend,
                    storage_direct_upload_ok: storageDirectUploadOk,
                    context_freeze_late_upload_ok: contextFreezeLateUploadOk,
                    reconnect_resume_ok: reconnectResumeOk,
                    verdict,
                    evidence_notes: notes || null,
                  });
                  setBanner(
                    copy(
                      `已登记验证运行记录 ${res.id}（${res.device_platform} · ${res.verdict}）。`,
                      `Recorded verification run ${res.id} (${res.device_platform} · ${res.verdict}).`,
                    ),
                  );
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to record run");
                }
              }}
            >
              {copy("写入探测记录", "Record Probe Run")}
            </Action>
          </div>
        </div>
      </div>

      <div className="panel">
        <h3>{copy("3. 路线决策与正式签收（需管理员 MFA + 双人职责分离）", "3. Track Decision & Formal Sign-Off (Admin MFA + SoD)")}</h3>
        <div className="grid four">
          <label>
            {copy("iOS 技术路线", "iOS Track")}
            <select value={iosTrack} onChange={(e) => setIosTrack(e.target.value)}>
              <option value="pending_real_device_verification">{copy("pending_real_device_verification（待真机核验）", "pending_real_device_verification (Pending verification)")}</option>
              <option value="web_safari">{copy("web_safari（纯 Safari 网页）", "web_safari (Safari Web)")}</option>
              <option value="native_ios_avfoundation">{copy("native_ios_avfoundation（必要轻量 iOS 原生 Capture）", "native_ios_avfoundation (Native iOS Capture)")}</option>
            </select>
          </label>
          <label>
            {copy("Android 技术路线", "Android Track")}
            <select value={androidTrack} onChange={(e) => setAndroidTrack(e.target.value)}>
              <option value="pending_real_device_verification">{copy("pending_real_device_verification（待真机核验）", "pending_real_device_verification (Pending verification)")}</option>
              <option value="web_chrome">{copy("web_chrome（纯 Chrome 网页）", "web_chrome (Chrome Web)")}</option>
              <option value="native_android_camerax">{copy("native_android_camerax（必要轻量 Android CameraX）", "native_android_camerax (Native Android CameraX)")}</option>
            </select>
          </label>
          <label>
            {copy("决策状态", "Decision Status")}
            <select value={decisionStatus} onChange={(e) => setDecisionStatus(e.target.value)}>
              <option value="pending_real_hardware">{copy("pending_real_hardware（待物理真机）", "pending_real_hardware (Pending hardware)")}</option>
              <option value="provisional_harness_verified">{copy("provisional_harness_verified（夹具预验证）", "provisional_harness_verified (Provisional harness)")}</option>
              <option value="approved_with_real_devices">{copy("approved_with_real_devices（真机齐备正式签收）", "approved_with_real_devices (Approved with real devices)")}</option>
            </select>
          </label>
          <label>
            {copy("必建原生端（按路线自动推导）", "Required Native Apps (derived)")}
            <input value={derivedNativePlatforms.join(", ") || copy("无（纯网页或待定）", "None (web-only or pending)")} readOnly />
          </label>
        </div>
        <div className="grid four">
          <label>
            {copy("iOS 真机依据记录", "iOS Verification Run")}
            <select value={iosRunId} onChange={(e) => setIosRunId(e.target.value)}>
              <option value="">{copy("未选择", "Not selected")}</option>
              {runs
                .filter((r) => ["ios_safari", "ios_native_capture"].includes(r.device_platform))
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.device_platform} · {r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            {copy("Android 真机依据记录", "Android Verification Run")}
            <select value={androidRunId} onChange={(e) => setAndroidRunId(e.target.value)}>
              <option value="">{copy("未选择", "Not selected")}</option>
              {runs
                .filter((r) => ["android_chrome", "android_native_capture"].includes(r.device_platform))
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.device_platform} · {r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            {copy("PC 真机依据记录", "PC Verification Run")}
            <select value={pcRunId} onChange={(e) => setPcRunId(e.target.value)}>
              <option value="">{copy("未选择", "Not selected")}</option>
              {runs
                .filter((r) => r.device_platform === "desktop_browser")
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            {copy("路线结论说明", "Decision Rationale")}
            <input value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder={copy("记录设备限制、保留网页端或立项必要轻量原生理由", "Record device limits or rationale for web vs native capture")} />
          </label>
        </div>
        <div className="actions">
          <Action
            primary
            run={async () => {
              setErr(null);
              setBanner(null);
              try {
                const res = await request("/staff/admin/capture-verification/decisions", "POST", {
                  ios_track: iosTrack,
                  android_track: androidTrack,
                  decision_status: decisionStatus,
                  required_native_platforms: derivedNativePlatforms,
                  ios_run_id: iosRunId || null,
                  android_run_id: androidRunId || null,
                  pc_run_id: pcRunId || null,
                  rationale,
                });
                setBanner(
                  copy(
                    `已写入路线决策版本 v${res.decision_version}（${res.decision_status}）。`,
                    `Recorded track decision v${res.decision_version} (${res.decision_status}).`,
                  ),
                );
                setRationale("");
                overview.reload();
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Failed to record decision");
              }
            }}
          >
            {copy("提交路线决策版本 (MFA)", "Submit Track Decision (MFA)")}
          </Action>
        </div>
      </div>

      <Table
        headers={[copy("设备平台", "Platform"), copy("型号 / 系统", "Model / OS"), copy("真机", "Hardware"), copy("网络", "Network"), copy("静态/持久化", "Still / Storage"), copy("结论", "Verdict")]}
        rows={runs.map((r) => [
          r.device_platform,
          `${r.device_model} / ${r.os_version} (${r.browser_or_app_version})`,
          r.is_real_hardware ? copy("真机", "Real") : copy("夹具", "Harness"),
          r.network_topology,
          `${r.still_capture_mode} · ${r.local_persistence_backend}`,
          <Tag key={r.id} tone={r.verdict === "passed_real_hardware" ? "green" : r.verdict === "failed_capability" ? "red" : "yellow"}>{r.verdict}</Tag>,
        ])}
        empty={copy("暂无无线摄影探测运行记录。", "No wireless capture verification runs recorded.")}
      />

      {decisions.length === 0 ? (
        <Empty>{copy("尚未登记正式技术路线决策版本。", "No formal capture track decisions recorded.")}</Empty>
      ) : (
        <Table
          headers={[copy("决策版本", "Version"), copy("iOS 路线", "iOS Track"), copy("Android 路线", "Android Track"), copy("状态", "Status"), copy("必建原生端", "Required Native"), copy("说明", "Rationale")]}
          rows={decisions.map((dec) => [
            `v${dec.decision_version}`,
            dec.ios_track,
            dec.android_track,
            <Tag key={dec.id} tone={dec.decision_status === "approved_with_real_devices" ? "green" : "yellow"}>{dec.decision_status}</Tag>,
            (dec.required_native_platforms ?? []).join(", ") || copy("无（全网页或待定）", "None (web-only or pending)"),
            dec.rationale,
          ])}
        />
      )}
    </Panel>
  );
}
