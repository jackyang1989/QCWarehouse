"use client";

import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { Action, Empty, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";
import { renderQrSvg } from "../packages/core/qr-code";
import { CAPTURE_HEARTBEAT_MAX_AGE_MS, PcBrowserPreview } from "./capture-browser-preview";

export function AdminCaptureChannelsPanel() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const overview = useLoad("/staff/capture/channels/overview");
  const spikeOverview = useLoad("/staff/admin/capture-verification/overview");

  const [warehouseId, setWarehouseId] = useState("");
  const [workstationId, setWorkstationId] = useState("");
  const [cameraRole, setCameraRole] = useState("A_overhead");
  const [issuedChallenge, setIssuedChallenge] = useState<{
    challengeId: string;
    manualCode: string;
    qr: string | null;
  } | null>(null);
  const [previewSessionId, setPreviewSessionId] = useState<string>();
  const pairingStatus = useLoad(issuedChallenge ? `/staff/capture/pairing-challenges/${issuedChallenge.challengeId}` : null);

  const [turnWhId, setTurnWhId] = useState("*");
  const [turnUrlsText, setTurnUrlsText] = useState("turns:turn.qcwarehouse.internal:5349");
  const [stunUrlsText, setStunUrlsText] = useState("stun:stun.qcwarehouse.internal:3478");
  const [turnRealm, setTurnRealm] = useState("turn.qcwarehouse.internal");
  const [turnSecret, setTurnSecret] = useState("");
  const [turnTtl, setTurnTtl] = useState("180");
  const [turnEnabled, setTurnEnabled] = useState(true);

  const [relPlatform, setRelPlatform] = useState("ios_avfoundation");
  const [relVersion, setRelVersion] = useState("0.2.0");
  const [relBuild, setRelBuild] = useState("2");
  const [relMinOs, setRelMinOs] = useState("iOS 17.0");
  const [relSha, setRelSha] = useState("");
  const [relSig, setRelSig] = useState("");
  const [relCert, setRelCert] = useState("");
  const [relChannel, setRelChannel] = useState("mdm_enterprise");
  const [relNotes, setRelNotes] = useState("");

  const [err, setErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const ch = overview.data;
  const inv = spikeOverview.data?.inventory;
  const pairings: Row[] = ch?.pairings ?? [];
  const sessions: Row[] = ch?.sessions ?? [];
  const queueItems: Row[] = ch?.local_upload_queue ?? [];
  const turnConfigs: Row[] = ch?.turn_configs ?? [];
  const releases: Row[] = ch?.native_releases ?? [];
  const pairingState = pairingStatus.data?.status;
  const { reload: reloadPairingStatus } = pairingStatus;
  const { reload: reloadOverview } = overview;
  const shouldPollPairing = Boolean(issuedChallenge) && !["confirmed", "expired", "cancelled", "locked"].includes(pairingState);
  useEffect(() => {
    if (!shouldPollPairing) return;
    const timer = window.setInterval(reloadPairingStatus, 1600);
    return () => window.clearInterval(timer);
  }, [shouldPollPairing, reloadPairingStatus]);
  const hasSessions = sessions.length > 0;
  useEffect(() => {
    if (!hasSessions) return;
    const timer = window.setInterval(reloadOverview, 5000);
    return () => window.clearInterval(timer);
  }, [hasSessions, reloadOverview]);

  return (
    <Panel
      title={copy("无线摄影三通道控制与原生组件治理（TASK-189 · §115.1–§115.5）", "Wireless Capture 3-Channel Control & Native App Releases (TASK-189 · §115.1–§115.5)")}
      subtitle={copy(
        "控制通道、WebRTC 实时预览与短效 TURN 中继、OPFS/IndexedDB 原件直传队列（未验证不删除），以及必要轻量原生签名发布回滚。",
        "Manages control channel, WebRTC preview with short-TTL TURN relay, OPFS/IndexedDB direct-upload queue (never purges unverified originals), and signed lightweight native releases.",
      )}
    >
      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      <div className="panel">
        <h3>{copy("1. 签发一次性无线机位配对挑战（QR + 8位备用码）", "1. Issue One-Time Wireless Station Pairing Challenge (QR + 8-Char Code)")}</h3>
        <div className="grid three">
          <label>
            {copy("所属仓库", "Warehouse")}
            <select
              value={warehouseId}
              onChange={(e) => {
                const nextWh = e.target.value;
                setWarehouseId(nextWh);
                const curWs = (inv?.workstations ?? []).find((s: Row) => s.id === workstationId);
                if (nextWh && curWs && curWs.warehouse_id !== nextWh) {
                  setWorkstationId("");
                }
              }}
            >
              <option value="">{copy("请选择仓库", "Choose warehouse")}</option>
              {(inv?.warehouses ?? []).map((w: Row) => (
                <option key={w.id} value={w.id}>{w.warehouse_code} · {isZh ? w.name_zh : (w.name_en ?? w.name_zh)}</option>
              ))}
            </select>
          </label>
          <label>
            {copy("绑定工位", "Workstation")}
            <select value={workstationId} onChange={(e) => setWorkstationId(e.target.value)}>
              <option value="">{copy("请选择工位", "Choose station")}</option>
              {(inv?.workstations ?? [])
                .filter((s: Row) => !warehouseId || s.warehouse_id === warehouseId)
                .map((s: Row) => (
                  <option key={s.id} value={s.id}>{s.station_code} · {isZh ? s.name_zh : (s.name_en ?? s.name_zh)}</option>
                ))}
            </select>
          </label>
          <label>
            {copy("机位角色", "Camera role")}
            <select value={cameraRole} onChange={(e) => setCameraRole(e.target.value)}>
              <option value="A_overhead">{copy("A_overhead（全景俯拍）", "A_overhead (Overhead overview)")}</option>
              <option value="B_detail_macro">{copy("B_detail_macro（细节微距/刻度）", "B_detail_macro (Detail / ruler macro)")}</option>
              <option value="C_mobile_handheld">{copy("C_mobile_handheld（手持机动）", "C_mobile_handheld (Mobile handheld)")}</option>
            </select>
          </label>
        </div>
        <div className="actions">
          <Action
            primary
            run={async () => {
              setErr(null);
              setBanner(null);
              try {
                const res = await request("/staff/capture/pairing-challenges", "POST", {
                  warehouse_id: warehouseId,
                  workstation_id: workstationId,
                  camera_role: cameraRole,
                });
                const url = new URL("/wh/camera", window.location.origin);
                url.hash = new URLSearchParams({ capture: res.qr_payload.token }).toString();
                const svg = renderQrSvg(url.toString(), { pxSize: 240, label: copy("手机工位配对二维码", "Mobile workstation pairing QR") });
                setIssuedChallenge({
                  challengeId: res.challenge.id,
                  manualCode: res.manual_code,
                  qr: svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null,
                });
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Failed to issue pairing challenge");
              }
            }}
          >
            {copy("签发单次配对挑战", "Issue Pairing Challenge")}
          </Action>
        </div>
        {issuedChallenge && (
          <div className="notice">
            {pairingStatus.error && <ErrorBlock error={pairingStatus.error} />}
            {(!pairingState || pairingState === "pending") && <>
              <p>{copy("请先在手机登录同一操作员账号，然后扫描二维码，或在移动工作台输入备用码。", "Sign into the same operator account on your phone, then scan the QR code or enter the backup code in the mobile desk.")}</p>
              {issuedChallenge.qr && <img src={issuedChallenge.qr} alt={copy("手机工位配对二维码", "Mobile workstation pairing QR")} width={240} height={240} />}
              <p>{copy("备用码", "Backup code")} <code>{issuedChallenge.manualCode}</code></p>
            </>}
            {pairingState === "claimed" && <Action primary run={async () => {
              const result = await request(`/staff/capture/pairing-challenges/${issuedChallenge.challengeId}/confirm`, "POST", {});
              setIssuedChallenge(null);
              setBanner(copy("配对已确认。请在手机端开启相机，再打开电脑预览。", "Pairing confirmed. Start the camera on the phone, then open PC preview."));
              setPreviewSessionId(result.session.id);
              reloadOverview();
            }}>{copy(`确认设备 ${pairingStatus.data?.device_code}`, `Confirm Device ${pairingStatus.data?.device_code}`)}</Action>}
            {["expired", "cancelled", "locked"].includes(pairingState) && <p role="status">{copy("配对码已失效，请重新签发。", "Pairing code is no longer valid. Issue a new one.")}</p>}
          </div>
        )}
      </div>

      <div className="panel">
        <h3>{copy("2. 实时三通道会话状态（控制 / 预览 / 相机权限 / 上传 独立监测）", "2. Live 3-Channel Sessions (Control / Preview / Camera / Upload)")}</h3>
        <Table
          headers={[copy("设备", "Device"), copy("机位", "Role"), copy("会话", "Session"), copy("控制通道", "Control Channel"), copy("相机/存储", "Camera / Upload"), copy("操作", "Action")]}
          rows={sessions.map((s) => [
            s.device_code,
            s.camera_role,
            <Tag key={s.id} tone={s.session_status === "active" ? "green" : "red"}>{s.session_status}</Tag>,
            s.session_status === "active" && s.control_channel_state === "connected" &&
              s.camera_permission_state === "granted" && Date.now() - Date.parse(s.last_control_ack_at) < CAPTURE_HEARTBEAT_MAX_AGE_MS
              ? copy("手机在线", "Phone online")
              : copy("等待手机或心跳已过期", "Waiting for phone or stale heartbeat"),
            `${s.camera_permission_state} / ${s.upload_channel_state}`,
            <div key={s.id} className="actions">
              {s.session_status === "active" && <Action sm run={async () => setPreviewSessionId(s.id)}>{copy("选择预览", "Select Preview")}</Action>}
              <Action
              key={`unp-${s.pairing_id}`}
              sm
              run={async () => {
                setErr(null);
                setBanner(null);
                try {
                  const res = await request(`/staff/capture/pairings/${s.pairing_id}/unpair`, "POST", {
                    reason: "Operator manual unpair from console",
                  });
                  setBanner(
                    copy(
                      `已解除配对（保留未上传队列 ${res.pending_upload_count} 条）。`,
                      `Unpaired device (${res.pending_upload_count} pending upload(s) preserved).`,
                    ),
                  );
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to unpair");
                }
              }}
            >
              {copy("安全解绑", "Safe Unpair")}
              </Action>
            </div>,
          ])}
          empty={copy("暂无活跃无线摄影控制会话。", "No active wireless capture sessions.")}
        />
        {previewSessionId && sessions.some(s => s.id === previewSessionId && s.session_status === "active") &&
          <div className="stack">
            <PcBrowserPreview key={previewSessionId} sessionId={previewSessionId} />
            <Action sm idempotent run={async key => {
              await request("/staff/capture/console/shutter", "POST", {
                command_key: key ?? crypto.randomUUID(), session_id: previewSessionId,
                action_mode: "still", evidence_purpose: "device_test", countdown_sec: 0, expires_in_seconds: 30,
              }, key);
              setBanner(copy("已发送工位测试快门。请核对手机的拍摄和原件归档状态。", "Sent station test shutter. Verify phone capture and original upload status."));
            }}>{copy("拍一张工位测试照片", "Take Station Test Photo")}</Action>
          </div>}
        <p className="small muted">{copy(`历史及活跃持久配对共 ${pairings.length} 条（刷新页面无需重新扫码即可重连已批准且代次一致设备）。`, `${pairings.length} persistent pairing(s) total (approved devices reconnect across page refreshes without re-scanning).`)}</p>
      </div>

      <div className="panel">
        <h3>{copy("3. 通道二 · 受控 TURN 中继配置（MFA + AES-GCM 加密，短效 30–300s 凭证）", "3. Channel 2 · Controlled TURN Relay (MFA + AES-GCM, 30–300s Short TTL)")}</h3>
        <div className="grid four">
          <label>{copy("作用范围（* 或 warehouse_id）", "Scope (* or warehouse_id)")}<input value={turnWhId} onChange={(e) => setTurnWhId(e.target.value)} /></label>
          <label>{copy("TURN URLs（逗号分隔）", "TURN URLs (comma-separated)")}<input value={turnUrlsText} onChange={(e) => setTurnUrlsText(e.target.value)} /></label>
          <label>{copy("STUN URLs（逗号分隔）", "STUN URLs (comma-separated)")}<input value={stunUrlsText} onChange={(e) => setStunUrlsText(e.target.value)} /></label>
          <label>Realm<input value={turnRealm} onChange={(e) => setTurnRealm(e.target.value)} /></label>
        </div>
        <div className="grid three">
          <label>{copy("共享密钥（仅加密写入，不回显）", "Shared secret (encrypted write-only)")}<input type="password" value={turnSecret} onChange={(e) => setTurnSecret(e.target.value)} /></label>
          <label>{copy("凭证 TTL（秒，30–300）", "Credential TTL (sec, 30–300)")}<input type="number" min={30} max={300} value={turnTtl} onChange={(e) => setTurnTtl(e.target.value)} /></label>
          <div className="actions">
            <label className="check">
              <input type="checkbox" checked={turnEnabled} onChange={(e) => setTurnEnabled(e.target.checked)} />
              <span>{copy("启用 TURN 中继", "Enable TURN relay")}</span>
            </label>
            <Action
              run={async () => {
                setErr(null);
                setBanner(null);
                try {
                  await request("/staff/admin/capture/turn-config", "PUT", {
                    warehouse_id: turnWhId,
                    turn_urls: turnUrlsText.split(",").map((v) => v.trim()).filter(Boolean),
                    stun_urls: stunUrlsText.split(",").map((v) => v.trim()).filter(Boolean),
                    realm: turnRealm,
                    shared_secret: turnSecret,
                    credential_ttl_seconds: Number(turnTtl || 180),
                    enabled: turnEnabled,
                  });
                  setTurnSecret("");
                  setBanner(copy("已加密保存 TURN 中继配置。", "Encrypted and saved TURN relay configuration."));
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to save TURN config");
                }
              }}
            >
              {copy("保存 TURN 配置 (MFA)", "Save TURN Config (MFA)")}
            </Action>
          </div>
        </div>
        {turnConfigs.length > 0 && (
          <Table
            headers={[copy("范围", "Scope"), "Realm", copy("TURN 地址", "TURN URLs"), "TTL", copy("状态", "Status")]}
            rows={turnConfigs.map((cfg) => [
              cfg.warehouse_id,
              cfg.realm,
              (cfg.turn_urls ?? []).join(", "),
              `${cfg.credential_ttl_seconds}s`,
              <Tag key={cfg.id} tone={cfg.enabled ? "green" : "gray"}>{cfg.enabled ? "enabled" : "disabled"}</Tag>,
            ])}
          />
        )}
      </div>

      <div className="panel">
        <h3>{copy("4. 通道三 · 本地持久化直传队列与受控清理门禁（服务端核验未 READY 禁删原件）", "4. Channel 3 · Persistent Direct Upload Queue & Safe Cleanup Gate")}</h3>
        <Table
          headers={["Capture Key", copy("设备", "Device"), copy("本地载体", "Storage"), copy("状态", "State"), copy("分片/字节", "Chunks / Bytes"), copy("操作", "Action")]}
          rows={queueItems.map((q) => [
            <code key={q.id} className="code">{q.capture_key}</code>,
            q.device_code,
            q.local_storage_backend,
            <Tag key={`st-${q.id}`} tone={q.queue_state === "ready_verified" || q.queue_state === "cleanup_eligible" ? "green" : q.queue_state === "quarantined" || q.queue_state === "upload_failed" ? "red" : "yellow"}>{q.queue_state}</Tag>,
            `${q.uploaded_chunks}/${q.chunk_count} · ${q.bytes_uploaded}/${q.file_size_bytes}`,
            q.queue_state === "ready_verified" ? (
              <Action
                key={`cl-${q.id}`}
                sm
                run={async () => {
                  setErr(null);
                  setBanner(null);
                  try {
                    await request(`/staff/capture/local-queue/${q.id}/authorize-cleanup`, "POST", {});
                    setBanner(
                      copy(
                        `已核验原件与校验和，授权清理设备本地副本 (${q.capture_key})。`,
                        `Verified original & checksum; authorized local cleanup for ${q.capture_key}.`,
                      ),
                    );
                    overview.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : "Failed to authorize cleanup");
                  }
                }}
              >
                {copy("授权清理本地副本", "Authorize Local Cleanup")}
              </Action>
            ) : (
              <span key={`na-${q.id}`} className="small muted">{q.last_error_code ?? "-"}</span>
            ),
          ])}
          empty={copy("当前无待传或已登记的本地摄影原件队列。", "No pending or registered local capture queue entries.")}
        />
      </div>

      <div className="panel">
        <h3>{copy("5. 必要平台轻量原生 Capture 构建、签名、激活与回滚（MFA + 双人 SoD）", "5. Signed Lightweight Native Capture Releases & Rollback (MFA + SoD)")}</h3>
        <div className="grid four">
          <label>
            {copy("目标平台", "Target platform")}
            <select value={relPlatform} onChange={(e) => setRelPlatform(e.target.value)}>
              <option value="ios_avfoundation">ios_avfoundation</option>
              <option value="android_camerax">android_camerax</option>
            </select>
          </label>
          <label>{copy("版本号", "Version")}<input value={relVersion} onChange={(e) => setRelVersion(e.target.value)} /></label>
          <label>{copy("Build 号", "Build number")}<input type="number" min={1} value={relBuild} onChange={(e) => setRelBuild(e.target.value)} /></label>
          <label>{copy("最低系统", "Min OS version")}<input value={relMinOs} onChange={(e) => setRelMinOs(e.target.value)} /></label>
        </div>
        <div className="grid four">
          <label>{copy("安装包 SHA-256", "Bundle SHA-256")}<input value={relSha} onChange={(e) => setRelSha(e.target.value)} placeholder={copy("64 位 hex", "64-char hex")} /></label>
          <label>{copy("签名指纹", "Signature fingerprint")}<input value={relSig} onChange={(e) => setRelSig(e.target.value)} placeholder={copy(">=16 字符证书指纹", ">=16 char cert fingerprint")} /></label>
          <label>{copy("签名证书主体", "Signing cert subject")}<input value={relCert} onChange={(e) => setRelCert(e.target.value)} placeholder="Enterprise Signing Cert" /></label>
          <label>
            {copy("分发渠道", "Distribution channel")}
            <select value={relChannel} onChange={(e) => setRelChannel(e.target.value)}>
              <option value="mdm_enterprise">mdm_enterprise</option>
              <option value="testflight_internal">testflight_internal</option>
              <option value="signed_apk_internal">signed_apk_internal</option>
            </select>
          </label>
        </div>
        <div className="grid two">
          <label>{copy("版本说明", "Release notes")}<input value={relNotes} onChange={(e) => setRelNotes(e.target.value)} placeholder={copy("相机与直传权限说明、回滚策略", "Camera/upload scope and rollback notes")} /></label>
          <div className="actions">
            <Action
              run={async () => {
                setErr(null);
                setBanner(null);
                try {
                  const res = await request("/staff/admin/capture/native-releases", "POST", {
                    platform: relPlatform,
                    version_semver: relVersion,
                    build_number: Number(relBuild),
                    min_os_version: relMinOs,
                    bundle_sha256: relSha,
                    signature_fingerprint: relSig || null,
                    signing_cert_subject: relCert || null,
                    distribution_channel: relChannel,
                    release_notes: relNotes,
                  });
                  setBanner(copy(`已登记原生包版本 ${res.platform} v${res.version_semver} (${res.release_status})。`, `Registered native release ${res.platform} v${res.version_semver} (${res.release_status}).`));
                  setRelNotes("");
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to register native release");
                }
              }}
            >
              {copy("登记原生版本 (MFA)", "Register Native Release (MFA)")}
            </Action>
          </div>
        </div>
        {releases.length === 0 ? (
          <Empty>{copy("尚未登记轻量原生 Capture 发布版本。", "No lightweight native Capture releases registered.")}</Empty>
        ) : (
          <Table
            headers={[copy("平台", "Platform"), copy("版本 / Build", "Version / Build"), copy("分发渠道", "Channel"), copy("状态", "Status"), copy("操作", "Action")]}
            rows={releases.map((r) => [
              r.platform,
              `${r.version_semver} (#${r.build_number})`,
              r.distribution_channel,
              <Tag key={r.id} tone={r.release_status === "active" ? "green" : r.release_status === "rolled_back" ? "red" : "yellow"}>{r.release_status}</Tag>,
              r.release_status === "verified_signed" ? (
                <Action
                  key={`act-${r.id}`}
                  sm
                  run={async () => {
                    setErr(null);
                    setBanner(null);
                    try {
                      await request(`/staff/admin/capture/native-releases/${r.id}/activate`, "POST", {});
                      setBanner(copy(`已正式激活 ${r.platform} v${r.version_semver}。`, `Activated native release ${r.platform} v${r.version_semver}.`));
                      overview.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : "Failed to activate release");
                    }
                  }}
                >
                  {copy("激活发布 (SoD+MFA)", "Activate (SoD+MFA)")}
                </Action>
              ) : (
                <span key={`st2-${r.id}`} className="small muted">{r.signing_cert_subject ?? copy("未签名", "Unsigned")}</span>
              ),
            ])}
          />
        )}
      </div>
    </Panel>
  );
}
