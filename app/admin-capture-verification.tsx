"use client";

import { useEffect, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";

export function AdminCaptureVerificationPanel() {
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
      title="早期无线摄影技术验证与路线门禁（TASK-189A · §113.3）"
      subtitle="严格隔离于 device_test 探针上下文，不触发任何真实客户订单/报告业务；未完成真机矩阵前真实硬件状态保持 PENDING_REAL_HARDWARE。"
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
          <h3>当前 PC 浏览器原生摄影探针能力检测</h3>
          <div className="actions">
            <Tag tone={browserCaps.imageCapture ? "green" : "yellow"}>ImageCapture: {browserCaps.imageCapture ? "支持" : "不支持"}</Tag>
            <Tag tone={browserCaps.mediaRecorder ? "green" : "yellow"}>MediaRecorder: {browserCaps.mediaRecorder ? "支持" : "不支持"}</Tag>
            <Tag tone={browserCaps.opfs ? "green" : "yellow"}>OPFS: {browserCaps.opfs ? "支持" : "不支持"}</Tag>
            <Tag tone={browserCaps.indexedDb ? "green" : "red"}>IndexedDB: {browserCaps.indexedDb ? "支持" : "不支持"}</Tag>
            <Tag tone={browserCaps.webrtc ? "green" : "red"}>WebRTC: {browserCaps.webrtc ? "支持" : "不支持"}</Tag>
            <Tag tone={browserCaps.wakeLock ? "green" : "yellow"}>WakeLock: {browserCaps.wakeLock ? "支持" : "不支持"}</Tag>
          </div>
        </div>
      )}

      {inv && (
        <div className="grid three">
          <div className="card">
            <strong>仓库与工位盘点</strong>
            <p className="muted">活跃仓 {inv.warehouses?.length ?? 0} 个 · 工位 {inv.workstations?.length ?? 0} 个</p>
          </div>
          <div className="card">
            <strong>登记设备与探针命令</strong>
            <p className="muted">已登记设备 {inv.devices?.length ?? 0} 台 · device_test 命令 {(inv.device_test_commands_by_status ?? []).reduce((s: number, r: Row) => s + Number(r.count || 0), 0)} 条</p>
          </div>
          <div className="card">
            <strong>目标对象存储就绪度</strong>
            <p className="muted">
              {(inv.storage_targets ?? []).length > 0
                ? `${inv.storage_targets.length} 个已就绪存储实例 (${inv.storage_targets[0].provider_type})`
                : "未检测到活跃存储实例"}
            </p>
          </div>
        </div>
      )}

      {gate && (
        <div className="notice">
          <strong>推荐分支状态：</strong> iOS = <code>{gate.ios_track}</code> · Android = <code>{gate.android_track}</code>
          {" · "}真机核验：iPhone={gate.has_real_ios_pass ? "已通过" : "待真机"} / Android={gate.has_real_android_pass ? "已通过" : "待真机"} / PC={gate.has_real_pc_pass ? "已通过" : "待真机"}
        </div>
      )}

      <div className="panel">
        <h3>1. 下发隔离测试探针指令（仅 device_test，零客户关联）</h3>
        <div className="grid four">
          <label>
            探针指令键
            <input value={probeKey} onChange={(e) => setProbeKey(e.target.value)} placeholder="PROBE-..." />
          </label>
          <label>
            所属仓库（可选）
            <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              <option value="">不限/按工位设备</option>
              {(inv?.warehouses ?? []).map((w: Row) => (
                <option key={w.id} value={w.id}>{w.warehouse_code} · {w.name_zh}</option>
              ))}
            </select>
          </label>
          <label>
            所属工位（可选）
            <select value={workstationId} onChange={(e) => setWorkstationId(e.target.value)}>
              <option value="">未指定工位</option>
              {(inv?.workstations ?? []).map((s: Row) => (
                <option key={s.id} value={s.id}>{s.station_code} · {s.name_zh}</option>
              ))}
            </select>
          </label>
          <label>
            登记设备（可选）
            <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              <option value="">未指定设备</option>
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
                setBanner(`已签发隔离测试探针指令 ${res.command.id}（evidence_purpose=${res.command.evidence_purpose}）。`);
                setProbeKey(`PROBE-${Date.now().toString(36).toUpperCase()}`);
                overview.reload();
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Failed to issue probe command");
              }
            }}
          >
            下发 device_test 探针命令
          </Action>
        </div>
      </div>

      <div className="panel">
        <h3>2. 登记设备探测验证记录（禁将 Canvas 截图或隔离演示冒充真机）</h3>
        <div className="grid four">
          <label>测试标签<input value={runLabel} onChange={(e) => setRunLabel(e.target.value)} /></label>
          <label>
            设备平台
            <select value={devicePlatform} onChange={(e) => setDevicePlatform(e.target.value)}>
              <option value="ios_safari">iOS Safari 网页</option>
              <option value="ios_native_capture">iOS 原生 AVFoundation Capture</option>
              <option value="android_chrome">Android Chrome 网页</option>
              <option value="android_native_capture">Android 原生 CameraX Capture</option>
              <option value="desktop_browser">PC 桌面浏览器</option>
            </select>
          </label>
          <label>型号<input value={deviceModel} onChange={(e) => setDeviceModel(e.target.value)} /></label>
          <label>系统版本<input value={osVersion} onChange={(e) => setOsVersion(e.target.value)} /></label>
        </div>
        <div className="grid four">
          <label>浏览器/App版本<input value={browserVer} onChange={(e) => setBrowserVer(e.target.value)} /></label>
          <label>
            网络拓扑
            <select value={networkTopology} onChange={(e) => setNetworkTopology(e.target.value)}>
              <option value="isolated_lab_harness">isolated_lab_harness（本地隔离夹具）</option>
              <option value="warehouse_wifi_lan">warehouse_wifi_lan（实仓 Wi-Fi 直连）</option>
              <option value="warehouse_wifi_ap_isolated">warehouse_wifi_ap_isolated（AP 隔离）</option>
              <option value="cross_nat_turn">cross_nat_turn（跨 NAT + TURN）</option>
            </select>
          </label>
          <label>
            静态拍照接口
            <select value={stillMode} onChange={(e) => setStillMode(e.target.value)}>
              <option value="image_capture_api">ImageCapture API</option>
              <option value="native_avfoundation">Native AVFoundation</option>
              <option value="native_camerax">Native CameraX</option>
              <option value="canvas_preview_rejected">Canvas Preview（禁止通过）</option>
              <option value="unsupported">Unsupported</option>
            </select>
          </label>
          <label>
            本地持久化方案
            <select value={persistenceBackend} onChange={(e) => setPersistenceBackend(e.target.value)}>
              <option value="indexeddb">IndexedDB</option>
              <option value="opfs">OPFS</option>
              <option value="native_sandbox">Native App Sandbox</option>
              <option value="localstorage_rejected">localStorage（禁止通过）</option>
              <option value="none">None</option>
            </select>
          </label>
        </div>
        <div className="grid four">
          <label>
            预览传输方式
            <select value={previewTransport} onChange={(e) => setPreviewTransport(e.target.value)}>
              <option value="unavailable">unavailable（未确认）</option>
              <option value="webrtc_lan">webrtc_lan（实仓局域网）</option>
              <option value="webrtc_turn">webrtc_turn（TURN 中继）</option>
            </select>
          </label>
          <label>探针指令 ID（可选）<input value={probeCommandId} onChange={(e) => setProbeCommandId(e.target.value)} placeholder="UUID" /></label>
          <label>静态原图证据 ID（可选）<input value={stillEvidenceId} onChange={(e) => setStillEvidenceId(e.target.value)} placeholder="device_test evidence UUID" /></label>
          <label>实证 SHA-256（可选）<input value={stillSha256} onChange={(e) => setStillSha256(e.target.value)} placeholder="64 位 hex" /></label>
        </div>
        <div className="actions">
          <label className="check">
            <input type="checkbox" checked={isRealHardware} onChange={(e) => setIsRealHardware(e.target.checked)} />
            <span>确认为物理真机 (is_real_hardware)</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={cameraPermissionOk} onChange={(e) => setCameraPermissionOk(e.target.checked)} />
            <span>相机权限通过</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={stillIsCanvasFallback} onChange={(e) => setStillIsCanvasFallback(e.target.checked)} />
            <span>触发 Canvas 回退</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={storageDirectUploadOk} onChange={(e) => setStorageDirectUploadOk(e.target.checked)} />
            <span>真机直传存储通过</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={contextFreezeLateUploadOk} onChange={(e) => setContextFreezeLateUploadOk(e.target.checked)} />
            <span>上下文冻结后迟传通过</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={reconnectResumeOk} onChange={(e) => setReconnectResumeOk(e.target.checked)} />
            <span>断线重连断点续传通过</span>
          </label>
        </div>
        <div className="grid three">
          <label>
            判定结果
            <select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
              <option value="pending_real_hardware">pending_real_hardware（待真机补验）</option>
              <option value="passed_isolated_harness">passed_isolated_harness（夹具通过）</option>
              <option value="passed_real_hardware">passed_real_hardware（真机通过·需MFA）</option>
              <option value="failed_capability">failed_capability（能力不足·转必要原生）</option>
            </select>
          </label>
          <label>备注与限制<input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="设备限制或失败原因" /></label>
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
                  setBanner(`已登记验证运行记录 ${res.id}（${res.device_platform} · ${res.verdict}）。`);
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to record run");
                }
              }}
            >
              写入探测记录
            </Action>
          </div>
        </div>
      </div>

      <div className="panel">
        <h3>3. 路线决策与正式签收（需管理员 MFA + 双人职责分离）</h3>
        <div className="grid four">
          <label>
            iOS 技术路线
            <select value={iosTrack} onChange={(e) => setIosTrack(e.target.value)}>
              <option value="pending_real_device_verification">pending_real_device_verification（待真机核验）</option>
              <option value="web_safari">web_safari（纯 Safari 网页）</option>
              <option value="native_ios_avfoundation">native_ios_avfoundation（必要轻量 iOS 原生 Capture）</option>
            </select>
          </label>
          <label>
            Android 技术路线
            <select value={androidTrack} onChange={(e) => setAndroidTrack(e.target.value)}>
              <option value="pending_real_device_verification">pending_real_device_verification（待真机核验）</option>
              <option value="web_chrome">web_chrome（纯 Chrome 网页）</option>
              <option value="native_android_camerax">native_android_camerax（必要轻量 Android CameraX）</option>
            </select>
          </label>
          <label>
            决策状态
            <select value={decisionStatus} onChange={(e) => setDecisionStatus(e.target.value)}>
              <option value="pending_real_hardware">pending_real_hardware（待物理真机）</option>
              <option value="provisional_harness_verified">provisional_harness_verified（夹具预验证）</option>
              <option value="approved_with_real_devices">approved_with_real_devices（真机齐备正式签收）</option>
            </select>
          </label>
          <label>
            必建原生端（按路线自动推导）
            <input value={derivedNativePlatforms.join(", ") || "无（纯网页或待定）"} readOnly />
          </label>
        </div>
        <div className="grid four">
          <label>
            iOS 真机依据记录
            <select value={iosRunId} onChange={(e) => setIosRunId(e.target.value)}>
              <option value="">未选择</option>
              {runs
                .filter((r) => ["ios_safari", "ios_native_capture"].includes(r.device_platform))
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.device_platform} · {r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            Android 真机依据记录
            <select value={androidRunId} onChange={(e) => setAndroidRunId(e.target.value)}>
              <option value="">未选择</option>
              {runs
                .filter((r) => ["android_chrome", "android_native_capture"].includes(r.device_platform))
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.device_platform} · {r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            PC 真机依据记录
            <select value={pcRunId} onChange={(e) => setPcRunId(e.target.value)}>
              <option value="">未选择</option>
              {runs
                .filter((r) => r.device_platform === "desktop_browser")
                .map((r) => (
                  <option key={r.id} value={r.id}>{r.run_label} ({r.verdict})</option>
                ))}
            </select>
          </label>
          <label>
            路线结论说明
            <input value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="记录设备限制、保留网页端或立项必要轻量原生理由" />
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
                setBanner(`已写入路线决策版本 v${res.decision_version}（${res.decision_status}）。`);
                setRationale("");
                overview.reload();
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Failed to record decision");
              }
            }}
          >
            提交路线决策版本 (MFA)
          </Action>
        </div>
      </div>

      <Table
        headers={["设备平台", "型号 / 系统", "真机", "网络", "静态/持久化", "结论"]}
        rows={runs.map((r) => [
          r.device_platform,
          `${r.device_model} / ${r.os_version} (${r.browser_or_app_version})`,
          r.is_real_hardware ? "真机" : "夹具",
          r.network_topology,
          `${r.still_capture_mode} · ${r.local_persistence_backend}`,
          <Tag key={r.id} tone={r.verdict === "passed_real_hardware" ? "green" : r.verdict === "failed_capability" ? "red" : "yellow"}>{r.verdict}</Tag>,
        ])}
        empty="暂无无线摄影探测运行记录。"
      />

      {decisions.length === 0 ? (
        <Empty>尚未登记正式技术路线决策版本。</Empty>
      ) : (
        <Table
          headers={["决策版本", "iOS 路线", "Android 路线", "状态", "必建原生端", "说明"]}
          rows={decisions.map((dec) => [
            `v${dec.decision_version}`,
            dec.ios_track,
            dec.android_track,
            <Tag key={dec.id} tone={dec.decision_status === "approved_with_real_devices" ? "green" : "yellow"}>{dec.decision_status}</Tag>,
            (dec.required_native_platforms ?? []).join(", ") || "无（全网页或待定）",
            dec.rationale,
          ])}
        />
      )}
    </Panel>
  );
}
