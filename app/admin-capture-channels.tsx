"use client";

import { useEffect, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, Table, Tag, useLoad, type Row } from "./ui";
import { renderQrSvg } from "../packages/core/qr-code";
import { CAPTURE_HEARTBEAT_MAX_AGE_MS, PcBrowserPreview } from "./capture-browser-preview";

export function AdminCaptureChannelsPanel() {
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
      title="无线摄影三通道控制与原生组件治理（TASK-189 · §115.1–§115.5）"
      subtitle="控制通道、WebRTC 实时预览与短效 TURN 中继、OPFS/IndexedDB 原件直传队列（未验证不删除），以及必要轻量原生签名发布回滚。"
    >
      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {banner && <div className="notice">{banner}</div>}

      <div className="panel">
        <h3>1. 签发一次性无线机位配对挑战（QR + 8位备用码）</h3>
        <div className="grid three">
          <label>
            所属仓库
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
              <option value="">请选择仓库</option>
              {(inv?.warehouses ?? []).map((w: Row) => (
                <option key={w.id} value={w.id}>{w.warehouse_code} · {w.name_zh}</option>
              ))}
            </select>
          </label>
          <label>
            绑定工位
            <select value={workstationId} onChange={(e) => setWorkstationId(e.target.value)}>
              <option value="">请选择工位</option>
              {(inv?.workstations ?? [])
                .filter((s: Row) => !warehouseId || s.warehouse_id === warehouseId)
                .map((s: Row) => (
                  <option key={s.id} value={s.id}>{s.station_code} · {s.name_zh}</option>
                ))}
            </select>
          </label>
          <label>
            机位角色
            <select value={cameraRole} onChange={(e) => setCameraRole(e.target.value)}>
              <option value="A_overhead">A_overhead（全景俯拍）</option>
              <option value="B_detail_macro">B_detail_macro（细节微距/刻度）</option>
              <option value="C_mobile_handheld">C_mobile_handheld（手持机动）</option>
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
                const svg = renderQrSvg(url.toString(), { pxSize: 240, label: "手机工位配对二维码" });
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
            签发单次配对挑战
          </Action>
        </div>
        {issuedChallenge && (
          <div className="notice">
            {pairingStatus.error && <ErrorBlock error={pairingStatus.error} />}
            {(!pairingState || pairingState === "pending") && <>
              <p>请先在手机登录同一操作员账号，然后扫描二维码，或在移动工作台输入备用码。</p>
              {issuedChallenge.qr && <img src={issuedChallenge.qr} alt="手机工位配对二维码" width={240} height={240} />}
              <p>备用码 <code>{issuedChallenge.manualCode}</code></p>
            </>}
            {pairingState === "claimed" && <Action primary run={async () => {
              const result = await request(`/staff/capture/pairing-challenges/${issuedChallenge.challengeId}/confirm`, "POST", {});
              setIssuedChallenge(null);
              setBanner("配对已确认。请在手机端开启相机，再打开电脑预览。");
              setPreviewSessionId(result.session.id);
              reloadOverview();
            }}>确认设备 {pairingStatus.data?.device_code}</Action>}
            {["expired", "cancelled", "locked"].includes(pairingState) && <p role="status">配对码已失效，请重新签发。</p>}
          </div>
        )}
      </div>

      <div className="panel">
        <h3>2. 实时三通道会话状态（控制 / 预览 / 相机权限 / 上传 独立监测）</h3>
        <Table
          headers={["设备", "机位", "会话", "控制通道", "相机/存储", "操作"]}
          rows={sessions.map((s) => [
            s.device_code,
            s.camera_role,
            <Tag key={s.id} tone={s.session_status === "active" ? "green" : "red"}>{s.session_status}</Tag>,
            s.session_status === "active" && s.control_channel_state === "connected" &&
              s.camera_permission_state === "granted" && Date.now() - Date.parse(s.last_control_ack_at) < CAPTURE_HEARTBEAT_MAX_AGE_MS
              ? "手机在线" : "等待手机或心跳已过期",
            `${s.camera_permission_state} / ${s.upload_channel_state}`,
            <div key={s.id} className="actions">
              {s.session_status === "active" && <Action sm run={async () => setPreviewSessionId(s.id)}>选择预览</Action>}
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
                  setBanner(`已解除配对（保留未上传队列 ${res.pending_upload_count} 条）。`);
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to unpair");
                }
              }}
            >
              安全解绑
              </Action>
            </div>,
          ])}
          empty="暂无活跃无线摄影控制会话。"
        />
        {previewSessionId && sessions.some(s => s.id === previewSessionId && s.session_status === "active") &&
          <div className="stack">
            <PcBrowserPreview key={previewSessionId} sessionId={previewSessionId} />
            <Action sm idempotent run={async key => {
              await request("/staff/capture/console/shutter", "POST", {
                command_key: key ?? crypto.randomUUID(), session_id: previewSessionId,
                action_mode: "still", evidence_purpose: "device_test", countdown_sec: 0, expires_in_seconds: 30,
              }, key);
              setBanner("已发送工位测试快门。请核对手机的拍摄和原件归档状态。");
            }}>拍一张工位测试照片</Action>
          </div>}
        <p className="small muted">历史及活跃持久配对共 {pairings.length} 条（刷新页面无需重新扫码即可重连已批准且代次一致设备）。</p>
      </div>

      <div className="panel">
        <h3>3. 通道二 · 受控 TURN 中继配置（MFA + AES-GCM 加密，短效 30–300s 凭证）</h3>
        <div className="grid four">
          <label>作用范围（* 或 warehouse_id）<input value={turnWhId} onChange={(e) => setTurnWhId(e.target.value)} /></label>
          <label>TURN URLs（逗号分隔）<input value={turnUrlsText} onChange={(e) => setTurnUrlsText(e.target.value)} /></label>
          <label>STUN URLs（逗号分隔）<input value={stunUrlsText} onChange={(e) => setStunUrlsText(e.target.value)} /></label>
          <label>Realm<input value={turnRealm} onChange={(e) => setTurnRealm(e.target.value)} /></label>
        </div>
        <div className="grid three">
          <label>共享密钥（仅加密写入，不回显）<input type="password" value={turnSecret} onChange={(e) => setTurnSecret(e.target.value)} /></label>
          <label>凭证 TTL（秒，30–300）<input type="number" min={30} max={300} value={turnTtl} onChange={(e) => setTurnTtl(e.target.value)} /></label>
          <div className="actions">
            <label className="check">
              <input type="checkbox" checked={turnEnabled} onChange={(e) => setTurnEnabled(e.target.checked)} />
              <span>启用 TURN 中继</span>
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
                  setBanner("已加密保存 TURN 中继配置。");
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to save TURN config");
                }
              }}
            >
              保存 TURN 配置 (MFA)
            </Action>
          </div>
        </div>
        {turnConfigs.length > 0 && (
          <Table
            headers={["范围", "Realm", "TURN 地址", "TTL", "状态"]}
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
        <h3>4. 通道三 · 本地持久化直传队列与受控清理门禁（服务端核验未 READY 禁删原件）</h3>
        <Table
          headers={["Capture Key", "设备", "本地载体", "状态", "分片/字节", "操作"]}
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
                    setBanner(`已核验原件与校验和，授权清理设备本地副本 (${q.capture_key})。`);
                    overview.reload();
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : "Failed to authorize cleanup");
                  }
                }}
              >
                授权清理本地副本
              </Action>
            ) : (
              <span key={`na-${q.id}`} className="small muted">{q.last_error_code ?? "-"}</span>
            ),
          ])}
          empty="当前无待传或已登记的本地摄影原件队列。"
        />
      </div>

      <div className="panel">
        <h3>5. 必要平台轻量原生 Capture 构建、签名、激活与回滚（MFA + 双人 SoD）</h3>
        <div className="grid four">
          <label>
            目标平台
            <select value={relPlatform} onChange={(e) => setRelPlatform(e.target.value)}>
              <option value="ios_avfoundation">ios_avfoundation</option>
              <option value="android_camerax">android_camerax</option>
            </select>
          </label>
          <label>版本号<input value={relVersion} onChange={(e) => setRelVersion(e.target.value)} /></label>
          <label>Build 号<input type="number" min={1} value={relBuild} onChange={(e) => setRelBuild(e.target.value)} /></label>
          <label>最低系统<input value={relMinOs} onChange={(e) => setRelMinOs(e.target.value)} /></label>
        </div>
        <div className="grid four">
          <label>安装包 SHA-256<input value={relSha} onChange={(e) => setRelSha(e.target.value)} placeholder="64 位 hex" /></label>
          <label>签名指纹<input value={relSig} onChange={(e) => setRelSig(e.target.value)} placeholder=">=16 字符证书指纹" /></label>
          <label>签名证书主体<input value={relCert} onChange={(e) => setRelCert(e.target.value)} placeholder="Enterprise Signing Cert" /></label>
          <label>
            分发渠道
            <select value={relChannel} onChange={(e) => setRelChannel(e.target.value)}>
              <option value="mdm_enterprise">mdm_enterprise</option>
              <option value="testflight_internal">testflight_internal</option>
              <option value="signed_apk_internal">signed_apk_internal</option>
            </select>
          </label>
        </div>
        <div className="grid two">
          <label>版本说明<input value={relNotes} onChange={(e) => setRelNotes(e.target.value)} placeholder="相机与直传权限说明、回滚策略" /></label>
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
                  setBanner(`已登记原生包版本 ${res.platform} v${res.version_semver} (${res.release_status})。`);
                  setRelNotes("");
                  overview.reload();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "Failed to register native release");
                }
              }}
            >
              登记原生版本 (MFA)
            </Action>
          </div>
        </div>
        {releases.length === 0 ? (
          <Empty>尚未登记轻量原生 Capture 发布版本。</Empty>
        ) : (
          <Table
            headers={["平台", "版本 / Build", "分发渠道", "状态", "操作"]}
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
                      setBanner(`已正式激活 ${r.platform} v${r.version_semver}。`);
                      overview.reload();
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : "Failed to activate release");
                    }
                  }}
                >
                  激活发布 (SoD+MFA)
                </Action>
              ) : (
                <span key={`st2-${r.id}`} className="small muted">{r.signing_cert_subject ?? "未签名"}</span>
              ),
            ])}
          />
        )}
      </div>
    </Panel>
  );
}
