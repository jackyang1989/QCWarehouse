"use client";

import { useEffect, useState } from "react";
import {
  Action,
  ErrorBlock,
  Form,
  Panel,
  request,
  RequestError,
  stamp,
  Table,
  Tag,
  text,
  useLoad,
  type Row,
} from "./ui";
import { StatusBanner } from "./admin-labels";
import type { Actor } from "../packages/core/common";

const STATE_TONE: Record<string, { label: string; tone: "green" | "blue" | "yellow" | "red" | "gray" }> = {
  enabled: { label: "已启用", tone: "green" },
  verified: { label: "已验证", tone: "blue" },
  configured: { label: "已配置", tone: "blue" },
  degraded: { label: "降级告警", tone: "yellow" },
  requires_approval: { label: "待合规批准", tone: "yellow" },
  disabled: { label: "已停用", tone: "gray" },
};

const HEALTH_TONE: Record<string, { label: string; tone: "green" | "yellow" | "red" | "gray" }> = {
  healthy: { label: "正常", tone: "green" },
  degraded: { label: "降级", tone: "yellow" },
  unconfigured: { label: "缺密钥/配置", tone: "yellow" },
  blocked: { label: "合规阻断", tone: "red" },
  error: { label: "异常", tone: "red" },
  unknown: { label: "未测试", tone: "gray" },
};

export function AdminOcrDesk({ actor }: { actor: Actor }) {
  const permsLoad = useLoad("/staff/me/effective-permissions");
  const effectivePerms = new Set<string>(permsLoad.data?.permissions ?? []);
  const isSuperAdmin = actor.roles.includes("super_admin");
  const canConfigureOcr = isSuperAdmin || effectivePerms.has("ocr.configure");
  const canTestOcr = isSuperAdmin || actor.roles.includes("warehouse_admin") || actor.roles.includes("finance") || effectivePerms.has("ocr.test_extract");
  const canDiagnoseOcr = isSuperAdmin || actor.roles.includes("warehouse_admin") || actor.roles.includes("finance") || effectivePerms.has("ocr.diagnose");

  const { data, error, reload } = useLoad("/staff/admin/integrations?domain=ocr");
  const diagLoad = useLoad(canDiagnoseOcr ? "/staff/admin/ocr/diagnostics" : null);
  const jobsLoad = useLoad("/staff/admin/ocr/jobs");

  const [selectedKey, setSelectedKey] = useState<string>("paddle_ocr");
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();
  const [actionError, setActionError] = useState<string>();
  const [reauthNeeded, setReauthNeeded] = useState(false);

  const [ocrFile, setOcrFile] = useState<File | null>(null);
  const [ocrEnginePick, setOcrEnginePick] = useState<string>("");
  const [ocrPreviewUrl, setOcrPreviewUrl] = useState<string | null>(null);
  const [ocrTestBusy, setOcrTestBusy] = useState(false);
  const [ocrResult, setOcrResult] = useState<Row | null>(null);

  useEffect(() => {
    if (!ocrFile) {
      setOcrPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(ocrFile);
    setOcrPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [ocrFile]);

  const providers: Row[] = data?.providers ?? [];
  const selected: Row | undefined = providers.find((p) => p.provider_key === selectedKey) ?? providers[0];
  const diag: Row | undefined = diagLoad.data ?? undefined;
  const diagSummary: Row | undefined = diag?.summary;
  const diagProviders: Row[] = diag?.providers ?? [];
  const selectedDiag: Row | undefined = diagProviders.find((p) => p.provider_key === selected?.provider_key);
  const errorBreakdown: Row[] = diag?.error_breakdown_7d ?? [];
  const recentFailures: Row[] = diag?.recent_failures ?? [];
  const jobs: Row[] = jobsLoad.data?.jobs ?? [];

  function reloadAll() {
    reload();
    diagLoad.reload();
    jobsLoad.reload();
  }

  function handleActionError(e: unknown) {
    if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
    setActionError(e instanceof Error ? e.message : "操作失败");
  }

  async function runValidate(key: string, env: string) {
    setActionError(undefined);
    try {
      const res = await request(`/staff/admin/integrations/${key}/validate`, "POST", { environment: env });
      setNotice({
        tone: res.ok ? "success" : "warning",
        text: res.ok
          ? `[配置校验通过] ${key} (${env}) 参数完整且无合规阻塞，可执行真实连接探测。`
          : `[配置校验提示] ${key} (${env}) 缺项: ${(res.missing_fields ?? []).join(", ") || "无"}；阻塞/提醒: ${[...(res.compliance_blockers ?? []), ...(res.warnings ?? [])].join("；")}`,
      });
      reloadAll();
    } catch (e) {
      handleActionError(e);
    }
  }

  async function runConnectionTest(key: string, env: string) {
    setActionError(undefined);
    try {
      const res = await request(`/staff/admin/integrations/${key}/test`, "POST", { environment: env });
      setNotice({
        tone: res.ok ? "success" : res.health_status === "blocked" ? "error" : "warning",
        text: `[真实探测完成 · ${res.latency_ms}ms] ${res.summary}`,
      });
      reloadAll();
    } catch (e) {
      handleActionError(e);
    }
  }

  async function runTestOcrExtract() {
    if (!ocrFile) return;
    setOcrTestBusy(true);
    setActionError(undefined);
    try {
      const fd = new FormData();
      fd.append("file", ocrFile);
      if (ocrEnginePick) fd.append("provider_key", ocrEnginePick);
      const res = await request("/staff/admin/ocr/test-extract", "POST", fd);
      setOcrResult(res);
      setNotice({
        tone: res.ok ? "success" : "error",
        text: res.ok
          ? `真实 OCR 识别完成（引擎：${res.provider_key}，耗时：${res.latency_ms}ms，候选：${res.candidates?.length ?? 0} 条）`
          : `OCR 识别失败 [${res.error_code ?? "ERROR"}]: ${res.error_message ?? "请检查文件或供应商状态"}`,
      });
      reloadAll();
    } catch (e) {
      handleActionError(e);
    } finally {
      setOcrTestBusy(false);
    }
  }

  const ocrAvailable = diagSummary ? Boolean(diagSummary.ocr_available) : providers.some((p) => p.enabled);

  return (
    <div className="stack">
      <StatusBanner
        tone={ocrAvailable ? "info" : "warning"}
        title={ocrAvailable ? "OCR 文档识别中心 · 辅助识别已启用" : "OCR 辅助识别已关闭 · 人工下单与尺码表确认保持畅通"}
      >
        {ocrAvailable
          ? "采购凭证与尺码表 OCR 仅生成可读文字候选，必须经人工确认后方可写入业务记录；若引擎配额耗尽或失败，客户仍可直接人工下单并手工确认尺码表。"
          : "当前无已启用的 OCR 引擎。所有标准目录三步购物车下单、人工尺码表填写及报价流程均正常可用，不会被 OCR 状态阻断。"}
      </StatusBanner>

      {reauthNeeded && (
        <StatusBanner tone="warning" title="需要重新验证 MFA">
          修改 OCR 参数、保存/吊销密钥、连接探测或管理重试/取消任务需要近期完成 MFA 重认证。
        </StatusBanner>
      )}
      {notice && (
        <StatusBanner tone={notice.tone} title="OCR 治理状态">
          {notice.text}
        </StatusBanner>
      )}
      {error && <ErrorBlock error={error} />}
      {actionError && <StatusBanner tone="error" title="操作受阻">{actionError}</StatusBanner>}

      {diagSummary && (
        <Panel title="OCR 引擎运行与限额预算总览" subtitle="所有文本识别仅读取已校验私有文件，原文与明文密钥永不写入审计摘要">
          <dl className="admin-kv-grid">
            <div className="admin-kv-item">
              <dt>已启用引擎数</dt>
              <dd className="mono">{String(diagSummary.enabled_provider_count ?? 0)} / {String(providers.length)}</dd>
            </div>
            <div className="admin-kv-item">
              <dt>今日 UTC 生产调用 / 24h 失败</dt>
              <dd className="mono">{String(diagSummary.calls_today ?? 0)} 次 / {String(diagSummary.errors_24h ?? 0)} 次失败</dd>
            </div>
            <div className="admin-kv-item">
              <dt>本月外部 API 估算支出</dt>
              <dd className="mono">${Number(diagSummary.spend_month_usd ?? 0).toFixed(4)} USD</dd>
            </div>
            <div className="admin-kv-item">
              <dt>队列积压（queued / processing / needs_review）</dt>
              <dd className="mono">
                {String(diagSummary.queue?.queued ?? 0)} / {String(diagSummary.queue?.processing ?? 0)} / {String(diagSummary.queue?.needs_review ?? 0)}
              </dd>
            </div>
          </dl>
        </Panel>
      )}

      <Panel title="OCR 供应商列表（PaddleOCR / Google Cloud Vision / Document AI）" subtitle="支持主备路由、并发与每日/月调用上限、月度预算封顶、凭证加密保管及失败诊断">
        <Table
          headers={["引擎", "主/备", "生命周期", "健康状态", "今日/当月调用", "预算上限", "操作"]}
          rows={providers.map((p) => {
            const st = STATE_TONE[p.lifecycle_state] ?? { label: p.lifecycle_state, tone: "gray" as const };
            const hl = HEALTH_TONE[p.health_status] ?? { label: p.health_status, tone: "gray" as const };
            const u = diagProviders.find((dp) => dp.provider_key === p.provider_key)?.usage;
            return [
              <div key="n" className="cell-stack">
                <strong>{p.display_name}</strong>
                <small className="code">{p.provider_key} · priority {p.priority}</small>
              </div>,
              <span key="r" className="small">{p.is_primary ? "主用" : p.is_fallback ? "备用" : "预留"}</span>,
              <Tag key="st" tone={st.tone}>{st.label}{p.enabled ? " · ON" : " · OFF"}</Tag>,
              <Tag key="hl" tone={hl.tone}>{hl.label}</Tag>,
              <span key="u" className="mono small">
                {u ? `${u.calls_today}/${p.config?.daily_call_limit ?? "—"} 今日 · ${u.calls_month}/${p.config?.monthly_call_limit ?? "—"} 月` : "—"}
              </span>,
              <span key="b" className="mono small">
                {Number(p.config?.unit_price_per_1k_usd ?? 0) > 0
                  ? `$${Number(p.config?.monthly_budget_usd ?? 0).toFixed(2)}/mo`
                  : "自托管无外部计费"}
              </span>,
              <div key="ops" className="actions">
                <button type="button" className="button sm" onClick={() => setSelectedKey(p.provider_key)}>
                  {selected?.provider_key === p.provider_key ? "当前选中" : "管理"}
                </button>
                <button type="button" className="button sm" onClick={() => void runValidate(p.provider_key, p.environment)}>
                  校验
                </button>
                {canTestOcr && (
                  <button type="button" className="button sm" onClick={() => void runConnectionTest(p.provider_key, p.environment)}>
                    探测
                  </button>
                )}
              </div>,
            ];
          })}
        />
      </Panel>

      {selected && (
        <div className="split-grid">
          <Panel
            title={`引擎治理与限流预算 · ${selected.display_name}`}
            subtitle={`key: ${selected.provider_key} · 超时/重试/并发/日限/月限/预算均在服务端强制校验`}
          >
            <dl className="admin-kv-grid" style={{ marginBottom: 12 }}>
              <div className="admin-kv-item">
                <dt>最近健康检查</dt>
                <dd>{selected.last_checked_at ? stamp(selected.last_checked_at, true) : "尚未测试"}</dd>
              </div>
              <div className="admin-kv-item">
                <dt>本月估算费用 / 均耗时</dt>
                <dd className="mono">
                  ${Number(selectedDiag?.usage?.spend_month_usd ?? 0).toFixed(4)} /{" "}
                  {selectedDiag?.usage?.avg_latency_ms ? `${selectedDiag.usage.avg_latency_ms}ms` : "—"}
                </dd>
              </div>
              {selected.config?.self_hosted_cost_note && (
                <div className="admin-kv-item">
                  <dt>自托管成本口径</dt>
                  <dd className="small">{String(selected.config.self_hosted_cost_note)}</dd>
                </div>
              )}
            </dl>

            {canConfigureOcr ? (
              <Form
                key={`cfg-${selected.provider_key}-${selected.updated_at}`}
                label="保存 OCR 供应商配置与配额（需 MFA）"
              run={async (f) => {
                try {
                  const nextConfig: Record<string, unknown> = {
                    timeout_ms: Number(text(f, "timeout_ms") || selected.config?.timeout_ms || 15000),
                    max_retries: Number(text(f, "max_retries") || selected.config?.max_retries || 1),
                    max_concurrency: Number(text(f, "max_concurrency") || selected.config?.max_concurrency || 4),
                    max_pages: Number(text(f, "max_pages") || selected.config?.max_pages || 10),
                    max_file_mb: Number(text(f, "max_file_mb") || selected.config?.max_file_mb || 15),
                    daily_quota_per_org: Number(text(f, "daily_quota_per_org") || selected.config?.daily_quota_per_org || 50),
                    concurrent_jobs_per_org: Number(text(f, "concurrent_jobs_per_org") || selected.config?.concurrent_jobs_per_org || 3),
                    daily_call_limit: Number(text(f, "daily_call_limit") || selected.config?.daily_call_limit || 500),
                    monthly_call_limit: Number(text(f, "monthly_call_limit") || selected.config?.monthly_call_limit || 10000),
                    monthly_budget_usd: Number(text(f, "monthly_budget_usd") || selected.config?.monthly_budget_usd || 0),
                    retention_days: Number(text(f, "retention_days") || selected.config?.retention_days || 90),
                    languages: text(f, "languages")
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  };
                  const ep = text(f, "endpoint");
                  if (selected.provider_key === "google_vision_ocr" && ep) nextConfig.endpoint = ep;
                  const pu = text(f, "processor_url");
                  if (selected.provider_key === "google_docai" && pu) nextConfig.processor_url = pu;

                  await request(`/staff/admin/integrations/${selected.provider_key}`, "POST", {
                    environment: text(f, "environment") as "sandbox" | "live",
                    lifecycle_state: text(f, "lifecycle_state"),
                    enabled: f.get("enabled") === "on",
                    is_primary: f.get("is_primary") === "on",
                    is_fallback: f.get("is_fallback") === "on",
                    priority: Number(text(f, "priority") || selected.priority),
                    config: nextConfig,
                  });
                  setActionError(undefined);
                  setNotice({ tone: "success", text: `已更新 ${selected.display_name} 配置与限额策略。` });
                  reloadAll();
                } catch (e) {
                  handleActionError(e);
                  throw e;
                }
              }}
            >
              <div className="filters-grid">
                <label>
                  环境
                  <select name="environment" defaultValue={selected.environment}>
                    <option value="live">live</option>
                    <option value="sandbox">sandbox</option>
                  </select>
                </label>
                <label>
                  状态
                  <select name="lifecycle_state" defaultValue={selected.lifecycle_state}>
                    <option value="enabled">enabled 已启用</option>
                    <option value="verified">verified 已验证</option>
                    <option value="configured">configured 已配置</option>
                    <option value="degraded">degraded 降级</option>
                    <option value="disabled">disabled 已停用</option>
                  </select>
                </label>
                <label>
                  优先级
                  <input type="number" name="priority" min={1} max={999} defaultValue={selected.priority} />
                </label>
              </div>
              <div className="actions" style={{ marginTop: 6, marginBottom: 8 }}>
                <label className="check-row">
                  <input type="checkbox" name="enabled" defaultChecked={Boolean(selected.enabled)} />
                  <span>启用引擎</span>
                </label>
                <label className="check-row">
                  <input type="checkbox" name="is_primary" defaultChecked={Boolean(selected.is_primary)} />
                  <span>主引擎</span>
                </label>
                <label className="check-row">
                  <input type="checkbox" name="is_fallback" defaultChecked={Boolean(selected.is_fallback)} />
                  <span>备选降级引擎</span>
                </label>
              </div>
              <div className="filters-grid">
                <label>
                  超时 (ms, 3000–60000)
                  <input type="number" name="timeout_ms" min={3000} max={60000} defaultValue={Number(selected.config?.timeout_ms ?? 15000)} />
                </label>
                <label>
                  最大重试次数 (0–5)
                  <input type="number" name="max_retries" min={0} max={5} defaultValue={Number(selected.config?.max_retries ?? 1)} />
                </label>
                <label>
                  引擎并发上限 (1–50)
                  <input type="number" name="max_concurrency" min={1} max={50} defaultValue={Number(selected.config?.max_concurrency ?? 4)} />
                </label>
                <label>
                  单文件最大页数 (1–30)
                  <input type="number" name="max_pages" min={1} max={30} defaultValue={Number(selected.config?.max_pages ?? 10)} />
                </label>
                <label>
                  单文件大小上限 (MB, 1–50)
                  <input type="number" name="max_file_mb" min={1} max={50} defaultValue={Number(selected.config?.max_file_mb ?? 15)} />
                </label>
                <label>
                  单客户每日上限 (1–10000)
                  <input type="number" name="daily_quota_per_org" min={1} max={10000} defaultValue={Number(selected.config?.daily_quota_per_org ?? 50)} />
                </label>
                <label>
                  单客户并发任务上限 (1–20)
                  <input type="number" name="concurrent_jobs_per_org" min={1} max={20} defaultValue={Number(selected.config?.concurrent_jobs_per_org ?? 3)} />
                </label>
                <label>
                  每日总调用上限 (UTC)
                  <input type="number" name="daily_call_limit" min={1} max={1000000} defaultValue={Number(selected.config?.daily_call_limit ?? 500)} />
                </label>
                <label>
                  每月总调用上限 (UTC)
                  <input type="number" name="monthly_call_limit" min={1} max={10000000} defaultValue={Number(selected.config?.monthly_call_limit ?? 10000)} />
                </label>
                <label>
                  月度预算上限 (USD)
                  <input type="number" step="0.01" name="monthly_budget_usd" min={0} max={100000} defaultValue={Number(selected.config?.monthly_budget_usd ?? 0)} />
                </label>
                <label>
                  文本保留天数 (1–365)
                  <input type="number" name="retention_days" min={1} max={365} defaultValue={Number(selected.config?.retention_days ?? 90)} />
                </label>
                <label>
                  识别语言提示 (逗号分隔)
                  <input
                    name="languages"
                    defaultValue={Array.isArray(selected.config?.languages) ? (selected.config.languages as string[]).join(", ") : "zh, en"}
                  />
                </label>
              </div>
              {selected.provider_key === "google_vision_ocr" && (
                <label>
                  HTTPS Endpoint（受 SSRF 与白名单保护）
                  <input name="endpoint" type="url" defaultValue={String(selected.config?.endpoint ?? "")} />
                </label>
              )}
              {selected.provider_key === "google_docai" && (
                <label>
                  HTTPS Processor URL（受 SSRF 与白名单保护）
                  <input name="processor_url" type="url" defaultValue={String(selected.config?.processor_url ?? "")} />
                </label>
              )}
              </Form>
            ) : (
              <p className="muted small">当前角色仅具备只读/诊断权限，如需变更 OCR 配置或限额请申请 <code className="code">ocr.configure</code> 权限。</p>
            )}
          </Panel>

          <Panel
            title={`加密凭证 Vault · ${selected.display_name}`}
            subtitle="密钥使用 AES-256-GCM 密文保管，支持轮换与立即吊销（吊销 Vision api_key 将自动关闭该引擎）"
          >
            {(selected.secrets ?? []).length === 0 ? (
              <p className="muted">
                当前 Vault 无记录密钥。
                {(selected.supported_secrets ?? []).length === 0
                  ? " 本引擎为本地/自托管 ONNX 运行时，无需外部 API 密钥。"
                  : " 请在下方写入有效密钥后再启用该引擎。"}
              </p>
            ) : (
              <Table
                headers={["环境", "字段", "脱敏摘要", "版本", "状态", "时间", "操作"]}
                rows={(selected.secrets as Row[]).map((s) => [
                  <Tag key="e" tone={s.environment === "live" ? "blue" : "gray"}>{s.environment}</Tag>,
                  <code key="n" className="code">{s.secret_name}</code>,
                  <code key="m" className="code">{s.masked_hint}</code>,
                  `v${s.key_version}`,
                  <Tag key="st" tone={s.status === "active" ? "green" : s.status === "rotated" ? "yellow" : "red"}>{s.status}</Tag>,
                  <span key="t" className="small">{stamp(s.revoked_at ?? s.rotated_at ?? s.created_at, true)}</span>,
                  s.status === "active" && canConfigureOcr ? (
                    <Action
                      key="rev"
                      run={async () => {
                        try {
                          await request(`/staff/admin/integrations/${selected.provider_key}/secrets/revoke`, "POST", {
                            environment: s.environment,
                            secret_name: s.secret_name,
                          });
                          setNotice({ tone: "warning", text: `已吊销 ${selected.provider_key} ${s.environment}.${s.secret_name}` });
                          reloadAll();
                        } catch (e) {
                          handleActionError(e);
                        }
                      }}
                    >
                      吊销
                    </Action>
                  ) : (
                    "—"
                  ),
                ])}
              />
            )}

            {canConfigureOcr && (selected.supported_secrets ?? []).length > 0 && (
              <div style={{ marginTop: 14 }}>
                <Form
                  key={`ocr-secret-${selected.provider_key}-${selected.updated_at}`}
                  label="写入或轮换 OCR 凭证"
                  run={async (f) => {
                    try {
                      const env = text(f, "environment") as "sandbox" | "live";
                      const secretName = text(f, "secret_name");
                      const secretValue = text(f, "secret_value");
                      const res = await request(`/staff/admin/integrations/${selected.provider_key}/secrets`, "POST", {
                        environment: env,
                        secret_name: secretName,
                        secret_value: secretValue,
                      });
                      setActionError(undefined);
                      setNotice({
                        tone: "success",
                        text: `已保存 ${selected.provider_key} ${env}.${secretName}（v${res.key_version}，脱敏：${res.masked_hint}）`,
                      });
                      reloadAll();
                    } catch (e) {
                      handleActionError(e);
                      throw e;
                    }
                  }}
                >
                  <div className="filters-grid">
                    <label>
                      目标环境
                      <select name="environment" defaultValue={selected.environment}>
                        <option value="live">live</option>
                        <option value="sandbox">sandbox</option>
                      </select>
                    </label>
                    <label>
                      凭证键名
                      <select name="secret_name">
                        {(selected.supported_secrets as string[]).map((sn) => (
                          <option key={sn} value={sn}>{sn}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      新凭证值（明文仅用于加密写入）
                      <input name="secret_value" type="password" required autoComplete="off" placeholder="AIza... / Service Account JSON" />
                    </label>
                  </div>
                </Form>
              </div>
            )}
          </Panel>
        </div>
      )}

      <Panel
        title="OCR 真实文件提取测试台 (Real PaddleOCR / Vision Testbench)"
        subtitle="上传 PNG / JPG / WebP 截图或 PDF 样张，实测 Stage 1 文本块提取与 Stage 2 候选解析"
      >
        <div className="filters-grid" style={{ alignItems: "end" }}>
          <label>
            选择测试图片或 PDF（最大 15MB）
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              onChange={(e) => setOcrFile(e.target.files?.[0] ?? null)}
            />
          </label>
          <label>
            指定引擎（或自动按优先级主备回落）
            <select value={ocrEnginePick} onChange={(e) => setOcrEnginePick(e.target.value)}>
              <option value="">自动策略（按启用优先级与备选回落）</option>
              <option value="paddle_ocr">仅自托管 PaddleOCR (PP-OCRv4 ONNX)</option>
              <option value="google_vision_ocr">Google Cloud Vision (DOCUMENT_TEXT_DETECTION)</option>
            </select>
          </label>
          <div className="actions">
            <button
              type="button"
              className="button primary"
              disabled={!ocrFile || ocrTestBusy || !canTestOcr}
              onClick={() => void runTestOcrExtract()}
            >
              {ocrTestBusy ? "正在执行真实 OCR 识别…" : "执行真实 OCR 识别测试"}
            </button>
          </div>
        </div>

        {ocrResult && (
          <div className="split-grid" style={{ marginTop: 16 }}>
            <div className="panel" style={{ padding: 14 }}>
              <h3>原件预览与耗时：{ocrResult.latency_ms} ms</h3>
              <p className="small muted">
                引擎：{ocrResult.provider_key} · 页数：{ocrResult.page_count} · 平均置信度：
                {ocrResult.confidence ? `${(Number(ocrResult.confidence) * 100).toFixed(1)}%` : "0%"}
              </p>
              {ocrPreviewUrl && ocrFile && !ocrFile.name.toLowerCase().endsWith(".pdf") && (
                <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden", marginBottom: 12 }}>
                  <img src={ocrPreviewUrl} alt="OCR 测试样张" style={{ width: "100%", height: "auto", display: "block" }} />
                </div>
              )}
              <label>
                Stage 1 原始识别文本
                <textarea readOnly rows={8} value={String(ocrResult.raw_text ?? "")} className="mono" style={{ width: "100%", fontSize: 12 }} />
              </label>
            </div>
            <div className="panel" style={{ padding: 14 }}>
              <h3>Stage 2 候选明细 ({(ocrResult.candidates ?? []).length} 条)</h3>
              {(ocrResult.warnings ?? []).length > 0 && (
                <StatusBanner tone="warning" title="解析提醒">
                  {(ocrResult.warnings as string[]).join("；")}
                </StatusBanner>
              )}
              {(ocrResult.candidates ?? []).length > 0 ? (
                <Table
                  headers={["平台/单号/运单", "商品描述", "SKU", "颜色/尺码", "数量", "置信度"]}
                  rows={(ocrResult.candidates as Row[]).map((c, idx) => [
                    <div key={idx} className="cell-stack">
                      <span className="small">{c.platform ?? "—"}</span>
                      <small className="code">{c.platform_order_no ?? "—"}</small>
                      <small className="code">{c.tracking_no ?? "—"}</small>
                    </div>,
                    <strong key="n">{c.item_name}</strong>,
                    <code key="sku" className="code">{c.sku_code ?? "—"}</code>,
                    <span key="v">{[c.color, c.size].filter(Boolean).join(" / ") || "—"}</span>,
                    <strong key="q">{c.quantity}</strong>,
                    <Tag key="cf" tone={Number(c.confidence) >= 0.8 ? "green" : Number(c.confidence) >= 0.72 ? "blue" : "yellow"}>
                      {(Number(c.confidence) * 100).toFixed(0)}%
                    </Tag>,
                  ])}
                />
              ) : (
                <p className="muted">未提取出明确商品候选，客户仍可通过人工输入继续。</p>
              )}
            </div>
          </div>
        )}
      </Panel>

      <div className="split-grid">
        <Panel title="近 7 天 OCR 错误与限流分布" subtitle="按引擎与错误码聚合（脱敏记录）">
          {errorBreakdown.length === 0 ? (
            <p className="muted">近 7 天无 OCR 异常或限流阻断。</p>
          ) : (
            <Table
              headers={["引擎", "错误码", "次数", "最近发生"]}
              rows={errorBreakdown.map((e, i) => [
                <code key={`p-${i}`} className="code">{e.provider_key}</code>,
                <Tag key={`c-${i}`} tone="red">{e.error_code}</Tag>,
                String(e.count),
                <span key={`t-${i}`} className="small">{stamp(e.last_seen_at, true)}</span>,
              ])}
            />
          )}
        </Panel>

        <Panel title="最近失败任务诊断摘要" subtitle="展示脱敏错误原因与受控重跑建议（不含采购原文本）">
          {recentFailures.length === 0 ? (
            <p className="muted">暂无失败状态的 OCR 任务。</p>
          ) : (
            <Table
              headers={["任务 ID", "用途", "引擎", "错误码", "摘要", "时间"]}
              rows={recentFailures.map((f) => [
                <code key="id" className="code">{String(f.id).slice(0, 8)}</code>,
                <span key="p" className="small">{f.purpose}</span>,
                <code key="pr" className="code">{f.provider_key}</code>,
                <Tag key="ec" tone="red">{f.error_code ?? "ERROR"}</Tag>,
                <span key="em" className="small">{f.error_message ?? "—"}</span>,
                <span key="tm" className="small">{stamp(f.created_at, true)}</span>,
              ])}
            />
          )}
        </Panel>
      </div>

      <Panel title="最近 OCR 作业队列（客户与测试任务治理）" subtitle="支持查看用途、耗时、估算成本及受权管理员重跑/取消（需 MFA）">
        <Table
          headers={["作业 ID", "用途/类型", "引擎", "状态", "候选", "耗时/成本", "错误", "创建时间", "操作"]}
          rows={jobs.slice(0, 25).map((j) => [
            <code key="id" className="code">{String(j.id).slice(0, 8)}</code>,
            <div key="t" className="cell-stack">
              <Tag tone={j.is_test ? "gray" : "blue"}>{j.is_test ? "管理测试" : "客户委托"}</Tag>
              <small className="small">{j.purpose ?? "purchase_evidence"}</small>
            </div>,
            <span key="e" className="code">{j.provider_key}{j.fallback_provider_key ? ` -> ${j.fallback_provider_key}` : ""}</span>,
            <Tag key="s" tone={j.state === "completed" ? "green" : j.state === "needs_review" ? "yellow" : j.state === "failed" ? "red" : "gray"}>{j.state}</Tag>,
            String(j.candidate_count ?? 0),
            <span key="lm" className="small mono">
              {j.latency_ms ? `${j.latency_ms}ms` : "—"} / ${Number(j.cost_estimate_usd ?? 0).toFixed(4)}
            </span>,
            <span key="err" className="small">{j.error_code ?? "—"}</span>,
            <span key="tm" className="small">{stamp(j.created_at, true)}</span>,
            <div key="ops" className="actions">
              {canDiagnoseOcr && (j.state === "failed" || j.state === "needs_review") && !j.is_test && (
                <Action
                  run={async () => {
                    try {
                      await request(`/staff/admin/ocr/jobs/${j.id}/retry`, "POST", {});
                      setNotice({ tone: "success", text: `已重新执行 OCR 任务 ${String(j.id).slice(0, 8)}。` });
                      reloadAll();
                    } catch (e) {
                      handleActionError(e);
                    }
                  }}
                >
                  重试
                </Action>
              )}
              {canDiagnoseOcr && ["queued", "processing", "failed", "needs_review"].includes(j.state) && (
                <Action
                  run={async () => {
                    try {
                      await request(`/staff/admin/ocr/jobs/${j.id}/cancel`, "POST", { reason: "Cancelled by OCR operator" });
                      setNotice({ tone: "warning", text: `已取消 OCR 任务 ${String(j.id).slice(0, 8)}。` });
                      reloadAll();
                    } catch (e) {
                      handleActionError(e);
                    }
                  }}
                >
                  取消
                </Action>
              )}
            </div>,
          ])}
        />
      </Panel>
    </div>
  );
}
