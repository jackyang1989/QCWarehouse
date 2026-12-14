"use client";

import { useState } from "react";
import { useLocale } from "./locale-context";
import { Action, Form, Panel, RequestError, Table, Tag, request, stamp, text, useLoad, type Row } from "./ui";
import { CopyId, StatusBanner } from "./admin-labels";
import type { Actor } from "../packages/core/common";

const LIFECYCLE_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "blue" | "yellow" | "gray" }> = {
  active: { label_zh: "已启用写入", label_en: "Active (writes on)", tone: "green" },
  verified: { label_zh: "探针已通过", label_en: "Probe verified", tone: "blue" },
  draft: { label_zh: "草稿待验证", label_en: "Draft", tone: "yellow" },
  read_only_legacy: { label_zh: "历史只读停写", label_en: "Read-only legacy", tone: "yellow" },
  disabled: { label_zh: "已停用", label_en: "Disabled", tone: "gray" },
};

const WATERMARK_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "yellow" | "red" | "gray" }> = {
  ok: { label_zh: "磁盘空间正常", label_en: "Disk Healthy", tone: "green" },
  warning: { label_zh: "低水位预警", label_en: "Low Disk Warning", tone: "yellow" },
  critical: { label_zh: "磁盘严重告急", label_en: "Disk Critical", tone: "red" },
  unavailable: { label_zh: "目录不可用", label_en: "Directory Unavailable", tone: "red" },
  unconfigured: { label_zh: "未配置目录", label_en: "Not Configured", tone: "gray" },
};

const HEALTH_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "yellow" | "red" | "gray" }> = {
  verified: { label_zh: "真实读写与CORS通过", label_en: "RW + CORS verified", tone: "green" },
  unconfigured: { label_zh: "缺加密密钥", label_en: "Missing keys", tone: "yellow" },
  degraded: { label_zh: "降级", label_en: "Degraded", tone: "yellow" },
  error: { label_zh: "探针失败", label_en: "Probe failed", tone: "red" },
  unknown: { label_zh: "未验证", label_en: "Unverified", tone: "gray" },
};

function formatBytes(raw: unknown): string {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function AdminStorageDesk({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const isSuperAdmin = actor.roles.includes("super_admin");
  const { data, error, reload } = useLoad("/staff/admin/storage/instances");
  const migrationsLoad = useLoad("/staff/admin/storage/migrations");
  const [selectedId, setSelectedId] = useState<string>("");
  const [selectedJobId, setSelectedJobId] = useState<string>("");
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();
  const [actionError, setActionError] = useState<string>();
  const [reauthNeeded, setReauthNeeded] = useState(false);

  const jobDetailLoad = useLoad(selectedJobId ? `/staff/admin/storage/migrations/${selectedJobId}` : null);
  const instances: Row[] = data?.instances ?? [];
  const presets: Row[] = data?.presets ?? [];
  const usage: Row | undefined = data?.usage;
  const runtimeSettings: Row | undefined = data?.runtime_settings;
  const localStorageInfo: Row | undefined = data?.local_storage;
  const effectiveMode: string = data?.effective_mode ?? "unconfigured";
  const watermarkBadge = WATERMARK_TONE[String(localStorageInfo?.watermark_status ?? "unconfigured")];
  const migrationJobs: Row[] = migrationsLoad.data?.jobs ?? [];
  const selected: Row | undefined = instances.find((i) => i.id === selectedId) ?? instances[0];

  function handleError(e: unknown) {
    if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
    setActionError(e instanceof Error ? e.message : copy("操作失败", "Operation failed"));
  }

  return (
    <div className="stack">
      {reauthNeeded && (
        <StatusBanner tone="warning" title={copy("需要重新验证身份", "Re-Authentication Required")}>
          {copy("修改对象存储实例、保存加密密钥、运行探针或切换主存储需要近期 MFA 重认证。", "Modifying storage instances, saving secrets, running probes, or switching primary storage requires recent MFA re-authentication.")}
        </StatusBanner>
      )}
      {notice && (
        <StatusBanner tone={notice.tone} title={copy("对象存储控制中心", "Object Storage Control Center")}>
          {notice.text}
        </StatusBanner>
      )}
      {actionError && <StatusBanner tone="error" title={copy("操作受阻", "Action Blocked")}>{actionError}</StatusBanner>}
      {error && <StatusBanner tone="error" title={copy("加载失败", "Load Failed")}>{error}</StatusBanner>}

      <Panel
        title={copy("存储模式与受控私有本地目录控制", "Storage Mode & Controlled Private Local Persistence")}
        subtitle={copy(
          "单实例部署默认采用受控私有本地目录持久化（代码/构建/public 目录之外），Cloudflare R2 / S3 为可选开启项；启用外部对象存储后严禁失败静默回退本地盘",
          "Single-instance deployments default to controlled private local persistence outside code/build/public directories; Cloudflare R2 / S3 is optional and never silently falls back to local disk once enabled",
        )}
      >
        <div className="metric-grid" style={{ marginBottom: 14 }}>
          <div className="metric-card">
            <span className="muted small">{copy("当前生效存储模式", "Effective Storage Mode")}</span>
            <strong>
              {effectiveMode === "external_object_storage"
                ? copy("外部对象存储 (R2 / S3)", "External Object Storage (R2 / S3)")
                : effectiveMode === "local_filesystem"
                  ? copy("受控私有本地目录（单实例）", "Controlled Local Persistence (Single-Instance)")
                  : copy("未配置有效持久化存储", "Unconfigured")}
            </strong>
            <span className="small muted">
              {data?.multi_instance_enabled
                ? (data?.multi_instance_ready
                    ? copy("多实例横向扩展已就绪（外部存储已启用）", "Multi-instance scaling ready (external storage active)")
                    : copy("警告：多实例模式需先启用已验证的 R2/S3", "Warning: Multi-instance requires verified R2/S3"))
                : copy("单实例模式（横向扩展前须开启 R2/S3）", "Single-instance mode (enable R2/S3 before horizontal scaling)")}
            </span>
          </div>

          <div className="metric-card">
            <span className="muted small">{copy("外部对象存储总开关 (R2 / S3)", "External Object Storage Switch")}</span>
            <strong>
              {runtimeSettings?.external_storage_enabled
                ? copy("已开启（严禁回退本地盘）", "Enabled (No Local Fallback)")
                : copy("默认关闭（使用本地私有目录）", "Off by Default (Local Mode)")}
            </strong>
            <span className="small muted">
              {copy("开启前须先完成至少 1 个活跃且通过探针的 R2/S3 实例验证", "Requires >= 1 active, probe-verified private R2/S3 instance before enabling")}
            </span>
          </div>

          <div className="metric-card">
            <span className="muted small">{copy("本地私有目录与磁盘水位", "Local Directory & Disk Watermark")}</span>
            <strong>
              {localStorageInfo?.configured
                ? `${localStorageInfo?.free_mb ?? 0} MiB (${localStorageInfo?.free_pct ?? 0}%)`
                : copy("未配置 QCW_LOCAL_STORAGE_DIR", "QCW_LOCAL_STORAGE_DIR Unset")}
            </strong>
            <div className="actions" style={{ marginTop: 2 }}>
              <Tag tone={watermarkBadge?.tone ?? "gray"}>
                {watermarkBadge ? (isZh ? watermarkBadge.label_zh : watermarkBadge.label_en) : "unconfigured"}
              </Tag>
              <span className="small muted">
                {copy("本地就绪对象", "Local ready")}: {localStorageInfo?.ready_count ?? 0} ({formatBytes(localStorageInfo?.ready_bytes)})
              </span>
            </div>
          </div>

          <div className="metric-card">
            <span className="muted small">{copy("待迁往外部对象存储数", "Pending Local -> R2/S3 Migration")}</span>
            <strong>{localStorageInfo?.pending_migration_count ?? 0} {copy("个对象", "object(s)")}</strong>
            <span className="small muted">
              {localStorageInfo?.root_dir ? <code className="code">{String(localStorageInfo.root_dir)}</code> : copy("请配置代码库外绝对路径", "Set absolute path outside repo")}
            </span>
          </div>
        </div>

        <StatusBanner tone="info" title={copy("数据边界与不可逆安全红线", "Data Safety & Anti-Split-Brain Guardrails")}>
          {isZh
            ? String(localStorageInfo?.backup_notice_zh ?? "严禁新生产大文件写入 PostgreSQL private_files BYTEA；启用外部存储后若故障拒绝写入且绝不静默回退本地盘。")
            : String(localStorageInfo?.backup_notice_en ?? "Large production files never write to PostgreSQL private_files BYTEA; once external storage is enabled, failures refuse writes without silent local fallback.")}
        </StatusBanner>

        {isSuperAdmin && (
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="button-row" style={{ flexWrap: "wrap" }}>
              <Action
                run={async () => {
                  setActionError(undefined);
                  try {
                    const res = await request("/staff/admin/storage/local/probe", "POST", {});
                    setNotice({
                      tone: res.ok ? "success" : "error",
                      text: copy(
                        `[本地目录探针 · ${res.latency_ms ?? 0}ms] 原子写入/防覆盖/Range206/SHA-256 校验通过，可用磁盘 ${res.disk?.free_mb ?? 0} MiB (${res.disk?.free_pct ?? 0}%)。`,
                        `[Local Probe · ${res.latency_ms ?? 0}ms] Atomic write/ifAbsent/Range 206/SHA-256 passed; disk free ${res.disk?.free_mb ?? 0} MiB (${res.disk?.free_pct ?? 0}%).`,
                      ),
                    });
                    reload();
                  } catch (e) {
                    handleError(e);
                  }
                }}
              >
                {copy("运行本地私有目录读写/防覆盖/水位探针", "Run Local Storage RW / Anti-Overwrite / Disk Probe")}
              </Action>

              {!runtimeSettings?.external_storage_enabled ? (
                <Action
                  run={async () => {
                    setActionError(undefined);
                    try {
                      await request("/staff/admin/storage/runtime-settings", "PATCH", {
                        external_storage_enabled: true,
                        reason: "Enable verified external R2/S3 object storage via Storage Center",
                      });
                      setNotice({
                        tone: "success",
                        text: copy(
                          "已开启外部对象存储模式：新写入路由至已验证的 R2/S3，严禁静默回退本地盘；历史本地对象保持可读并可一键零停机迁移。",
                          "External object storage enabled: new writes route to verified R2/S3 with no local fallback; existing local objects remain readable and can migrate with zero downtime.",
                        ),
                      });
                      reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("开启外部对象存储 (R2 / S3)", "Enable External Object Storage (R2 / S3)")}
                </Action>
              ) : (
                <Action
                  run={async () => {
                    setActionError(undefined);
                    try {
                      await request("/staff/admin/storage/runtime-settings", "PATCH", {
                        external_storage_enabled: false,
                        reason: "Operator auditably switched storage mode back to single-instance local directory",
                      });
                      setNotice({
                        tone: "warning",
                        text: copy(
                          "已审计切换回单实例受控本地持久化模式（已写入审计台账）。",
                          "Auditably switched back to single-instance controlled local persistence mode.",
                        ),
                      });
                      reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("关闭外部对象存储（切回单实例本地目录）", "Switch Off External Storage (Return to Single-Instance Local Mode)")}
                </Action>
              )}
            </div>

            <Form
              label={copy("更新磁盘低水位监控与告警阈值（需要 MFA）", "Update Disk Low-Watermark Monitoring Thresholds (MFA)")}
              run={async (f) => {
                try {
                  await request("/staff/admin/storage/runtime-settings", "PATCH", {
                    local_warning_free_pct: Number(text(f, "local_warning_free_pct")),
                    local_critical_free_pct: Number(text(f, "local_critical_free_pct")),
                    local_warning_free_mb: Number(text(f, "local_warning_free_mb")),
                    local_critical_free_mb: Number(text(f, "local_critical_free_mb")),
                    reason: "Update local storage disk watermark thresholds",
                  });
                  setActionError(undefined);
                  setNotice({
                    tone: "success",
                    text: copy("磁盘低水位监控与告警阈值已更新。", "Local disk watermark alert thresholds updated."),
                  });
                  reload();
                } catch (e) {
                  handleError(e);
                  throw e;
                }
              }}
            >
              <div className="filters-grid">
                <label>
                  {copy("低水位预警比例 (%)", "Warning Free (%)")}
                  <input type="number" step="0.5" name="local_warning_free_pct" defaultValue={String(runtimeSettings?.local_warning_free_pct ?? 20)} required />
                </label>
                <label>
                  {copy("严重告警比例 (%)", "Critical Free (%)")}
                  <input type="number" step="0.5" name="local_critical_free_pct" defaultValue={String(runtimeSettings?.local_critical_free_pct ?? 10)} required />
                </label>
                <label>
                  {copy("预警剩余空间 (MiB)", "Warning Free (MiB)")}
                  <input type="number" name="local_warning_free_mb" defaultValue={String(runtimeSettings?.local_warning_free_mb ?? 2048)} required />
                </label>
                <label>
                  {copy("严重剩余空间 (MiB)", "Critical Free (MiB)")}
                  <input type="number" name="local_critical_free_mb" defaultValue={String(runtimeSettings?.local_critical_free_mb ?? 512)} required />
                </label>
              </div>
            </Form>
          </div>
        )}
      </Panel>

      <Panel
        title={copy("对象存储多实例中心", "Multi-Instance Object Storage Center")}
        subtitle={copy(
          "支持 R2 / S3 / B2 / 通用 S3 多实例分角色管理、AES-GCM 密文凭证、真实 RW+Range+Multipart+CORS 探针与无停机切换",
          "Role-scoped R2 / S3 / B2 / generic S3 instances with AES-GCM encrypted credentials, live RW+Range+Multipart+CORS probes, and zero-downtime switching",
        )}
      >
        <div className="split-grid" style={{ marginBottom: 14 }}>
          <div className="panel" style={{ padding: 12 }}>
            <strong>{copy("24h 请求与隔离统计", "24h Requests & Quarantine Stats")}</strong>
            <p className="small muted">
              {copy("预签名上传", "Presigned PUTs")} {usage?.requests_24h?.presign_puts ?? 0} · {copy("预签名下载", "Presigned GETs")} {usage?.requests_24h?.presign_gets ?? 0} ·{" "}
              {copy("流式读取", "Stream reads")} {usage?.requests_24h?.stream_reads ?? 0} · Range 206 {usage?.requests_24h?.range_reads ?? 0} ·{" "}
              {copy("安全隔离", "Quarantines")} {usage?.requests_24h?.quarantines ?? 0}
            </p>
          </div>
          <div className="panel" style={{ padding: 12 }}>
            <strong>{copy("历史 private_files 迁移盘点", "Legacy private_files Migration Inventory")}</strong>
            <p className="small muted">
              {copy("存量对象", "Legacy objects")} {usage?.legacy_private_files?.legacy_files ?? 0} ·{" "}
              {copy("容量", "Size")} {formatBytes(usage?.legacy_private_files?.legacy_bytes)} ·{" "}
              {copy("关联媒体", "Media refs")} {usage?.legacy_private_files?.media_asset_refs ?? 0} / {copy("PDF 报告", "Report PDFs")} {usage?.legacy_private_files?.report_pdf_refs ?? 0}
            </p>
          </div>
        </div>

        <Table
          headers={[copy("实例标识", "Instance"), copy("类型 / 角色", "Provider / Role"), copy("域隔离", "Visibility"), copy("环境", "Env"), copy("状态", "State"), copy("健康度", "Health"), "Bucket", copy("操作", "Action")]}
          rows={instances.map((inst) => {
            const lf = LIFECYCLE_TONE[inst.lifecycle_state];
            const hl = HEALTH_TONE[inst.health_status];
            return [
              <div key="k" className="cell-stack">
                <strong>{inst.display_name}</strong>
                <code className="code">{inst.instance_key}</code>
              </div>,
              <div key="r" className="cell-stack">
                <span>{inst.provider_type}</span>
                <small className="code">{inst.storage_role}</small>
              </div>,
              <Tag key="v" tone={inst.visibility_scope === "public_assets" ? "blue" : "green"}>
                {inst.visibility_scope === "public_assets" ? copy("公开素材桶", "Public assets bucket") : copy("私有证据桶", "Private evidence bucket")}
              </Tag>,
              <Tag key="e" tone={inst.environment === "live" ? "red" : "gray"}>{inst.environment}</Tag>,
              <Tag key="l" tone={lf?.tone ?? "gray"}>{lf ? (isZh ? lf.label_zh : lf.label_en) : inst.lifecycle_state}</Tag>,
              <Tag key="h" tone={hl?.tone ?? "gray"}>{hl ? (isZh ? hl.label_zh : hl.label_en) : inst.health_status}</Tag>,
              <code key="b" className="code">{inst.bucket}</code>,
              <Action key="sel" sm run={async () => setSelectedId(inst.id)}>
                {selected?.id === inst.id ? copy("当前选中", "Selected") : copy("管理", "Manage")}
              </Action>,
            ];
          })}
        />
      </Panel>

      {selected && (
        <Panel
          title={copy(`实例控制台：${selected.display_name} (${selected.instance_key})`, `Instance Console: ${selected.display_name} (${selected.instance_key})`)}
          subtitle={`Bucket: ${selected.bucket} · Endpoint: ${selected.endpoint_url} · ${copy("允许写入", "allow_writes")}=${String(selected.allow_new_writes)} · ${copy("允许读取", "allow_reads")}=${String(selected.allow_reads)}`}
        >
          {selected.last_probe_summary && (
            <p className="small" style={{ marginBottom: 10 }}>
              <strong>{copy("最近真实探针结论：", "Last probe summary: ")}</strong> {selected.last_probe_summary}
              {selected.last_error_class ? <Tag tone="red">{selected.last_error_class}</Tag> : null}
            </p>
          )}

          {isSuperAdmin && (
            <div className="button-row" style={{ marginBottom: 14, flexWrap: "wrap" }}>
              <Action
                run={async () => {
                  setActionError(undefined);
                  try {
                    const res = await request(`/staff/admin/storage/instances/${selected.id}/probe`, "POST", {});
                    setNotice({
                      tone: res.ok ? "success" : "error",
                      text: copy(`[真实探针 · ${res.latency_ms ?? 0}ms] ${res.summary}`, `[Live Probe · ${res.latency_ms ?? 0}ms] ${res.summary}`),
                    });
                    reload();
                  } catch (e) {
                    handleError(e);
                  }
                }}
              >
                {copy("运行真实读写 + 分片 + Range206 + CORS 探针", "Run Live RW + Multipart + Range 206 + CORS Probe")}
              </Action>
              {selected.storage_role === "primary" || selected.storage_role === "public_assets" ? (
                <Action
                  run={async () => {
                    setActionError(undefined);
                    try {
                      const res = await request("/staff/admin/storage/switch-primary", "POST", {
                        target_instance_id: selected.id,
                        reason: "Operator primary storage switch via Storage Center",
                      });
                      setNotice({
                        tone: "success",
                        text: copy(
                          `主存储切换完成：${res.active_instance?.instance_key} 已激活，旧实例已降为 read_only_legacy（历史可读）。`,
                          `Primary storage switched to ${res.active_instance?.instance_key}; previous primary set to read_only_legacy (historical reads preserved).`,
                        ),
                      });
                      reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("切换为当前环境主写入实例（原主保留只读）", "Promote to Primary Writer (Keep Legacy Read-Only)")}
                </Action>
              ) : null}
              <Action
                run={async () => {
                  setActionError(undefined);
                  try {
                    await request(`/staff/admin/storage/instances/${selected.id}/state`, "POST", {
                      lifecycle_state: "read_only_legacy",
                      allow_new_writes: false,
                      allow_reads: true,
                      reason: "Operator paused new writes while retaining historical reads",
                    });
                    setNotice({
                      tone: "info",
                      text: copy(`${selected.instance_key} 已停写，历史文件读取不受影响。`, `${selected.instance_key} set to read-only; historical reads remain active.`),
                    });
                    reload();
                  } catch (e) {
                    handleError(e);
                  }
                }}
              >
                {copy("停写保留历史读取 (read_only_legacy)", "Pause Writes / Keep Reads (read_only_legacy)")}
              </Action>
            </div>
          )}

          <h3>{copy("加密凭证管理（只写不读，仅展示掩码与版本）", "Encrypted Credentials (Write-Only; Masked Hints & Versions)")}</h3>
          <Table
            headers={[copy("凭证字段", "Credential"), copy("当前掩码", "Masked Hint"), copy("版本", "Version"), copy("状态", "Status"), copy("时间", "Updated"), copy("操作", "Action")]}
            rows={(selected.secrets ?? []).map((s: Row) => [
              <code key="n" className="code">{s.secret_name}</code>,
              <code key="m" className="code">{s.masked_hint}</code>,
              `v${s.key_version}`,
              <Tag key="st" tone={s.status === "active" ? "green" : s.status === "rotated" ? "blue" : "red"}>{s.status}</Tag>,
              <span key="t" className="small">{stamp(s.created_at, isZh)}</span>,
              isSuperAdmin ? (
                s.status === "active" ? (
                  <Action
                    key="rv"
                    sm
                    run={async () => {
                      setActionError(undefined);
                      try {
                        await request(`/staff/admin/storage/instances/${selected.id}/secrets/revoke`, "POST", {
                          secret_name: s.secret_name,
                        });
                        setNotice({
                          tone: "warning",
                          text: copy(`已吊销 ${s.secret_name}，关联实例写权限已安全阻断。`, `Revoked ${s.secret_name}; instance write capability blocked.`),
                        });
                        reload();
                      } catch (e) {
                        handleError(e);
                      }
                    }}
                  >
                    {copy("吊销", "Revoke")}
                  </Action>
                ) : s.status === "rotated" ? (
                  <Action
                    key="rb"
                    sm
                    run={async () => {
                      setActionError(undefined);
                      try {
                        await request(`/staff/admin/storage/instances/${selected.id}/secrets/rollback`, "POST", {
                          secret_name: s.secret_name,
                          target_version: s.key_version,
                        });
                        setNotice({
                          tone: "success",
                          text: copy(`已回滚 ${s.secret_name} 至版本 v${s.key_version}。`, `Rolled back ${s.secret_name} to v${s.key_version}.`),
                        });
                        reload();
                      } catch (e) {
                        handleError(e);
                      }
                    }}
                  >
                    {copy("回滚到此版本", "Rollback to Version")}
                  </Action>
                ) : (
                  "—"
                )
              ) : (
                "—"
              ),
            ])}
          />

          {isSuperAdmin && (
            <Form
              label={copy("录入或轮换实例密钥（Access Key ID / Secret Access Key）", "Store or Rotate Credentials (Access Key ID / Secret Access Key)")}
              run={async (f) => {
                try {
                  const res = await request(`/staff/admin/storage/instances/${selected.id}/secrets`, "POST", {
                    secret_name: text(f, "secret_name"),
                    secret_value: text(f, "secret_value"),
                  });
                  setActionError(undefined);
                  setNotice({
                    tone: "success",
                    text: copy(`已加密保存 ${res.secret_name} (${res.masked_hint}, v${res.key_version})。`, `Encrypted and saved ${res.secret_name} (${res.masked_hint}, v${res.key_version}).`),
                  });
                  reload();
                } catch (e) {
                  handleError(e);
                  throw e;
                }
              }}
            >
              <div className="filters-grid">
                <label>
                  {copy("凭证字段", "Credential key")}
                  <select name="secret_name" defaultValue="access_key_id">
                    <option value="access_key_id">access_key_id</option>
                    <option value="secret_access_key">secret_access_key</option>
                    <option value="session_token">{copy("session_token（可选临时凭证）", "session_token (optional temporary)")}</option>
                  </select>
                </label>
                <label>
                  {copy("密钥明文（加密后永不回显）", "Plaintext secret (never shown again)")}
                  <input type="password" name="secret_value" required placeholder={copy("输入凭证", "Enter credential")} />
                </label>
              </div>
            </Form>
          )}
        </Panel>
      )}

      {isSuperAdmin && (
        <Panel title={copy("新增对象存储实例", "Add Object Storage Instance")} subtitle={copy("业务 Bucket 默认私有；公开官网素材须单独配置 public_assets 实例", "Business evidence buckets default to private; public site assets require a separate public_assets instance")}>
          <p className="small muted">
            {copy("可用预设：", "Presets: ")}{presets.map((p) => `${p.display_name} (${p.default_addressing_style}, region=${p.default_region})`).join(" · ")}
          </p>
          <Form
            label={copy("创建存储实例草稿", "Create Storage Instance Draft")}
            run={async (f) => {
              try {
                const cors = text(f, "allowed_cors_origins")
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                const res = await request("/staff/admin/storage/instances", "POST", {
                  instance_key: text(f, "instance_key"),
                  display_name: text(f, "display_name"),
                  provider_type: text(f, "provider_type"),
                  storage_role: text(f, "storage_role"),
                  environment: text(f, "environment"),
                  endpoint_url: text(f, "endpoint_url"),
                  region: text(f, "region") || "auto",
                  bucket: text(f, "bucket"),
                  addressing_style: text(f, "addressing_style"),
                  allowed_cors_origins: cors,
                });
                setSelectedId(res.instance.id);
                setActionError(undefined);
                setNotice({
                  tone: "success",
                  text: copy(`已创建存储实例 ${res.instance.instance_key}（请保存密钥后运行真实探针）。`, `Created storage instance ${res.instance.instance_key} (save credentials then run probe).`),
                });
                reload();
              } catch (e) {
                handleError(e);
                throw e;
              }
            }}
          >
            <div className="filters-grid">
              <label>
                {copy("实例标识 (Key)", "Instance Key")}
                <input name="instance_key" placeholder="r2-live-primary" required />
              </label>
              <label>
                {copy("显示名称", "Display Name")}
                <input name="display_name" placeholder={copy("Cloudflare R2 主证据存储", "Cloudflare R2 Primary Evidence Store")} required />
              </label>
              <label>
                {copy("服务商类型", "Provider Type")}
                <select name="provider_type" defaultValue="cloudflare_r2">
                  <option value="cloudflare_r2">Cloudflare R2</option>
                  <option value="amazon_s3">Amazon S3</option>
                  <option value="backblaze_b2">Backblaze B2</option>
                  <option value="generic_s3">Generic S3</option>
                </select>
              </label>
              <label>
                {copy("存储角色", "Storage Role")}
                <select name="storage_role" defaultValue="primary">
                  <option value="primary">{copy("primary（正式主写入）", "primary (Active primary writer)")}</option>
                  <option value="secondary_failover">{copy("secondary_failover（备用实例）", "secondary_failover (Failover)")}</option>
                  <option value="independent_backup">{copy("independent_backup（独立异地备份）", "independent_backup (Independent backup)")}</option>
                  <option value="archive">{copy("archive（归档只读）", "archive (Archive read-only)")}</option>
                  <option value="public_assets">{copy("public_assets（公开官网素材库）", "public_assets (Public site assets)")}</option>
                  <option value="test_sandbox">{copy("test_sandbox（测试沙盒）", "test_sandbox (Test sandbox)")}</option>
                </select>
              </label>
              <label>
                {copy("环境隔离", "Environment")}
                <select name="environment" defaultValue="sandbox">
                  <option value="sandbox">{copy("sandbox（沙盒）", "sandbox (Sandbox)")}</option>
                  <option value="live">{copy("live（生产）", "live (Production)")}</option>
                </select>
              </label>
              <label>
                {copy("寻址风格", "Addressing Style")}
                <select name="addressing_style" defaultValue="path">
                  <option value="path">path-style</option>
                  <option value="virtual_hosted">virtual-hosted-style</option>
                </select>
              </label>
              <label>
                HTTPS Endpoint
                <input name="endpoint_url" placeholder="https://<account>.r2.cloudflarestorage.com" required />
              </label>
              <label>
                Region
                <input name="region" defaultValue="auto" required />
              </label>
              <label>
                {copy("Bucket 名称", "Bucket Name")}
                <input name="bucket" placeholder="qcw-evidence-private" required />
              </label>
              <label>
                {copy("明确 CORS 站点来源（逗号分隔，禁止 *）", "Explicit CORS Origins (comma-separated, no *)")}
                <input name="allowed_cors_origins" placeholder="https://app.qcwarehouse.com" />
              </label>
            </div>
          </Form>
        </Panel>
      )}

      <Panel
        title={copy("受控私有本地目录 / 历史 private_files 零停机迁移向导", "Zero-Downtime Migration Wizard (Local Persistence & Legacy private_files)")}
        subtitle={copy(
          "采用 expand -> migrate -> verify 非破坏模式，保留原始文件并保持报告 SHA-256 不变，支持逐条 SHA-256 校验、暂停/恢复、失败重试与回滚",
          "Non-destructive expand -> migrate -> verify workflow preserving source files and report SHA-256 hashes, with per-object checksum verification, pause/resume, retries, and rollback",
        )}
      >
        {isSuperAdmin && selected && selected.visibility_scope === "private_evidence" && selected.allow_new_writes && (
          <div className="button-row" style={{ marginBottom: 12, flexWrap: "wrap" }}>
            <Action
              run={async () => {
                setActionError(undefined);
                try {
                  const res = await request("/staff/admin/storage/migrations", "POST", {
                    target_instance_id: selected.id,
                    source_kind: "local_filesystem",
                    batch_size: 20,
                  });
                  setSelectedJobId(res.job.id);
                  setNotice({
                    tone: "success",
                    text: copy(
                      `已生成本地目录 → ${selected.instance_key} 零停机迁移清单 ${res.job.job_key}（共 ${res.job.total_objects} 个本地对象）。`,
                      `Staged zero-downtime local-to-${selected.instance_key} migration job ${res.job.job_key} (${res.job.total_objects} object(s)).`,
                    ),
                  });
                  migrationsLoad.reload();
                } catch (e) {
                  handleError(e);
                }
              }}
            >
              {copy(`生成本地目录 → (${selected.instance_key}) 零停机迁移清单`, `Stage Local -> ${selected.instance_key} Zero-Downtime Migration`)}
            </Action>
            <Action
              run={async () => {
                setActionError(undefined);
                try {
                  const res = await request("/staff/admin/storage/migrations", "POST", {
                    target_instance_id: selected.id,
                    source_kind: "legacy_private_files",
                    batch_size: 20,
                  });
                  setSelectedJobId(res.job.id);
                  setNotice({
                    tone: "success",
                    text: copy(
                      `已生成历史 private_files 迁移作业 ${res.job.job_key}（共 ${res.job.total_objects} 个对象 / 引用 ${res.job.source_reference_count} 次）。`,
                      `Created legacy migration job ${res.job.job_key} (${res.job.total_objects} object(s) / ${res.job.source_reference_count} reference(s)).`,
                    ),
                  });
                  migrationsLoad.reload();
                } catch (e) {
                  handleError(e);
                }
              }}
            >
              {copy(`生成历史 private_files → (${selected.instance_key}) 迁移清单`, `Stage Legacy private_files Migration for ${selected.instance_key}`)}
            </Action>
          </div>
        )}
        <Table
          headers={[copy("作业编号", "Job Key"), copy("来源 / 目标实例", "Source / Target"), copy("阶段/状态", "Phase / Status"), copy("对象进度", "Objects"), copy("引用核验", "References"), copy("创建时间", "Created"), copy("控制", "Controls")]}
          rows={migrationJobs.map((j) => [
            <CopyId key="k" value={j.job_key} />,
            <div key="t" className="cell-stack">
              <code className="code">{j.target_instance_key} ({j.target_bucket})</code>
              <small className="muted">{j.source_kind === "local_filesystem" ? copy("来源：受控本地目录", "Source: Local persistence dir") : copy("来源：历史 private_files", "Source: Legacy private_files")}</small>
            </div>,
            <Tag key="s" tone={j.status === "completed" ? "green" : j.status === "failed" || j.status === "completed_with_errors" ? "red" : "blue"}>
              {j.phase} · {j.status}
            </Tag>,
            `${j.verified_objects}/${j.total_objects} (${copy("失败", "failed")} ${j.failed_objects})`,
            `${j.verified_reference_count}/${j.source_reference_count}`,
            <span key="c" className="small">{stamp(j.created_at, isZh)}</span>,
            <div key="act" className="button-row" style={{ flexWrap: "wrap" }}>
              <Action sm run={async () => setSelectedJobId(j.id)}>
                {copy("详情", "Details")}
              </Action>
              {isSuperAdmin && ["planned", "running", "completed_with_errors"].includes(j.status) && (
                <Action
                  sm
                  run={async () => {
                    try {
                      await request(`/staff/admin/storage/migrations/${j.id}/run`, "POST", {});
                      setSelectedJobId(j.id);
                      migrationsLoad.reload();
                      jobDetailLoad.reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("执行批次", "Run Batch")}
                </Action>
              )}
              {isSuperAdmin && ["planned", "running"].includes(j.status) && (
                <Action
                  sm
                  run={async () => {
                    try {
                      await request(`/staff/admin/storage/migrations/${j.id}/pause`, "POST", {});
                      migrationsLoad.reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("暂停", "Pause")}
                </Action>
              )}
              {isSuperAdmin && j.status === "paused" && (
                <Action
                  sm
                  run={async () => {
                    try {
                      await request(`/staff/admin/storage/migrations/${j.id}/resume`, "POST", {});
                      migrationsLoad.reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("恢复", "Resume")}
                </Action>
              )}
              {isSuperAdmin && Number(j.failed_objects ?? 0) > 0 && j.status !== "rolled_back" && (
                <Action
                  sm
                  run={async () => {
                    try {
                      await request(`/staff/admin/storage/migrations/${j.id}/retry`, "POST", {});
                      migrationsLoad.reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("重试失败项", "Retry Failed")}
                </Action>
              )}
              {isSuperAdmin && j.status !== "rolled_back" && (
                <Action
                  sm
                  run={async () => {
                    try {
                      await request(`/staff/admin/storage/migrations/${j.id}/rollback`, "POST", {});
                      migrationsLoad.reload();
                    } catch (e) {
                      handleError(e);
                    }
                  }}
                >
                  {copy("回滚", "Rollback")}
                </Action>
              )}
            </div>,
          ])}
        />
        {jobDetailLoad.data?.job && (
          <p className="small muted" style={{ marginTop: 10 }}>
            {copy("当前迁移作业", "Active job")} {jobDetailLoad.data.job.job_key}：{copy("保留源副本", "retain_source_copy")}={String(jobDetailLoad.data.job.retain_source_copy)} · {copy("明细条数", "items")} {(jobDetailLoad.data.items ?? []).length}
          </p>
        )}
      </Panel>
    </div>
  );
}
