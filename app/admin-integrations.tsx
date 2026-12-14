"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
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
import { CopyId, StatusBanner } from "./admin-labels";
import { AdminAiDesk } from "./admin-ai";
import { AdminOcrDesk } from "./admin-ocr";
import { AdminPaymentsMerchantsHub } from "./admin-payments-hub";
import { AdminStorageDesk } from "./admin-storage";
import { AdminWhatsAppDesk } from "./admin-whatsapp-desk";
import type { Actor } from "../packages/core/common";

const DOMAIN_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  all: { label_zh: "全部接入", label_en: "All Integrations" },
  payment: { label_zh: "支付渠道", label_en: "Payment Channels" },
  ocr: { label_zh: "OCR / 文档识别", label_en: "OCR / Document Recognition" },
  logistics: { label_zh: "物流查询", label_en: "Logistics Tracking" },
  email: { label_zh: "邮件服务", label_en: "Email Delivery" },
  storage: { label_zh: "对象存储", label_en: "Object Storage" },
  webhook: { label_zh: "Webhook", label_en: "Webhooks" },
};

const STATE_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "blue" | "yellow" | "red" | "gray" }> = {
  enabled: { label_zh: "已启用", label_en: "Enabled", tone: "green" },
  verified: { label_zh: "已验证", label_en: "Verified", tone: "blue" },
  configured: { label_zh: "已配置", label_en: "Configured", tone: "blue" },
  degraded: { label_zh: "降级告警", label_en: "Degraded", tone: "yellow" },
  requires_approval: { label_zh: "待合规批准", label_en: "Approval Required", tone: "yellow" },
  disabled: { label_zh: "已停用", label_en: "Disabled", tone: "gray" },
};

const HEALTH_TONE: Record<string, { label_zh: string; label_en: string; tone: "green" | "yellow" | "red" | "gray" }> = {
  healthy: { label_zh: "正常", label_en: "Healthy", tone: "green" },
  degraded: { label_zh: "降级", label_en: "Degraded", tone: "yellow" },
  unconfigured: { label_zh: "缺密钥/配置", label_en: "Unconfigured", tone: "yellow" },
  blocked: { label_zh: "合规阻断", label_en: "Blocked", tone: "red" },
  error: { label_zh: "异常", label_en: "Error", tone: "red" },
  unknown: { label_zh: "未测试", label_en: "Untested", tone: "gray" },
};

const COMPLIANCE_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  approved: { label_zh: "可用", label_en: "Approved" },
  manual_only: { label_zh: "人工开票/人工核验可用", label_en: "Manual invoicing / verification" },
  requires_review: { label_zh: "需升级商户或补充审核", label_en: "Merchant upgrade / review required" },
  prohibited_aup: { label_zh: "暂未启用", label_en: "Unavailable (AUP)" },
  disabled_future: { label_zh: "暂未启用", label_en: "Reserved" },
  pending: { label_zh: "待评估", label_en: "Pending review" },
};

const HIDDEN_UNINTEGRATED_PROVIDERS = new Set(["creem", "dodo_payments", "airwallex", "oceanpayment"]);

export function AdminIntegrationsDesk({ path, actor, demo = false }: { path: string; actor: Actor; demo?: boolean }) {
  if (path === "/admin/integrations/whatsapp") return <AdminWhatsAppDesk demo={demo}/>;
  if (path === "/admin/integrations/storage") {
    return <AdminStorageDesk actor={actor} />;
  }
  if (path === "/admin/integrations/ai") {
    return <AdminAiDesk actor={actor} />;
  }
  if (path === "/admin/integrations/ocr") {
    return <AdminOcrDesk actor={actor} />;
  }
  return <SharedIntegrationDesk path={path} actor={actor} demo={demo} />;
}

function SharedIntegrationDesk({ path, actor, demo }: { path: string; actor: Actor; demo: boolean }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const pickDomain = (key: string) => {
    const entry = DOMAIN_LABELS[key];
    return entry ? (isZh ? entry.label_zh : entry.label_en) : key;
  };
  const pickCompliance = (key: string) => {
    const entry = COMPLIANCE_LABELS[key];
    return entry ? (isZh ? entry.label_zh : entry.label_en) : key;
  };
  const isPaymentsView = path === "/admin/integrations/payments";
  const isEmailView = path === "/admin/integrations/email";
  const initialDomain = isPaymentsView ? "payment" : isEmailView ? "email" : "all";
  const [domain, setDomain] = useState<string>(initialDomain);
  useEffect(() => {
    setDomain(initialDomain);
  }, [initialDomain]);

  const query = domain === "all" ? "" : `?domain=${encodeURIComponent(domain)}`;
  const { data, error, reload } = useLoad(`/staff/admin/integrations${query}`);
  const [selectedKey, setSelectedKey] = useState<string>(isEmailView ? "resend" : "stripe");
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();
  const [actionError, setActionError] = useState<string>();
  const [reauthNeeded, setReauthNeeded] = useState(false);

  useEffect(() => {
    if (isPaymentsView) setSelectedKey("stripe");
    else if (isEmailView) setSelectedKey("resend");
  }, [isPaymentsView, isEmailView]);

  const isSuperAdmin = actor.roles.includes("super_admin");
  const providers: Row[] = data?.providers ?? [];
  const visibleProviders = providers.filter((p) => !HIDDEN_UNINTEGRATED_PROVIDERS.has(p.provider_key));
  const events: Row[] = data?.events ?? [];
  // Official WhatsApp settings and receipts belong to the channel desk, not generic webhook controls.
  const sharedProviders = visibleProviders.filter((p) => p.provider_key !== "whatsapp_cloud");
  const selected: Row | undefined = sharedProviders.find((p) => p.provider_key === selectedKey) ?? sharedProviders[0];
  const resendSelected = selected?.provider_key === "resend";
  const resendSecretLabels: Record<string, string> = {
    api_key: copy("发信 API 密钥", "Sending API key"),
    webhook_secret: copy("Webhook 签名密钥", "Webhook signing secret"),
  };
  const paypalManualRow = providers.find((p) => p.provider_key === "paypal_manual");
  const paypalManualEnabled = Boolean(paypalManualRow?.enabled && paypalManualRow?.lifecycle_state !== "disabled");

  function handleActionError(e: unknown) {
    if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
    setActionError(e instanceof Error ? e.message : copy("操作失败", "Operation failed"));
  }

  async function runValidate(key: string, env: string) {
    setActionError(undefined);
    try {
      const res = await request(`/staff/admin/integrations/${key}/validate`, "POST", { environment: env });
      setNotice({
        tone: res.ok ? "success" : "warning",
        text: res.ok
          ? copy(
              `[配置校验通过] ${key} (${env}) 参数完整、URL 合规，已就绪可执行真实连接测试。`,
              `[Validation passed] ${key} (${env}) configuration and URLs are valid and ready for a connection probe.`,
            )
          : copy(
              `[配置校验提示] ${key} (${env}) 缺项: ${(res.missing_fields ?? []).join(", ") || "无"}；合规/警告: ${[...(res.compliance_blockers ?? []), ...(res.warnings ?? [])].join("；")}`,
              `[Validation notices] ${key} (${env}) missing: ${(res.missing_fields ?? []).join(", ") || "none"}; blockers/warnings: ${[...(res.compliance_blockers ?? []), ...(res.warnings ?? [])].join("; ")}`,
            ),
      });
      reload();
    } catch (e) {
      handleActionError(e);
    }
  }

  async function runConnectionTest(key: string, env: string, idempotencyKey?: string) {
    setActionError(undefined);
    try {
      const res = await request(`/staff/admin/integrations/${key}/test`, "POST", { environment: env }, idempotencyKey);
      setNotice({
        tone: res.ok ? "success" : res.health_status === "blocked" ? "error" : "warning",
        text: copy(
          `[真实连接探测 · ${res.latency_ms ?? 0}ms] ${res.summary}${res.error ? `（详情：${res.error}）` : ""}`,
          `[Connection probe · ${res.latency_ms ?? 0}ms] ${res.summary}${res.error ? ` (${res.error})` : ""}`,
        ),
      });
      reload();
    } catch (e) {
      handleActionError(e);
      if (key === "resend") throw e;
    }
  }

  return (
    <div className="stack">
      <section className="page-head">
        <div>
          {!isEmailView && <p className="eyebrow">INTEGRATIONS</p>}
          <h1>
            {isEmailView
              ? copy("邮件服务配置", "Email Service Settings")
              : isPaymentsView
                ? copy("支付渠道配置", "Payment Channels")
                : copy("第三方集成", "Third-Party Integrations")}
          </h1>
          <p className="subhead">
            {isEmailView
              ? copy("管理验证码和交易邮件的发件地址、投递回调与密钥。", "Manage sender address, delivery callbacks, and encrypted keys for OTP and transactional emails.")
              : copy(
                  "统一管理 Stripe HK、PayPal 人工开票/自动预留、自托管 PaddleOCR ONNX、Google Cloud Vision 与运维接口；密钥经服务端 AES-256-GCM 密文库保管，永不向前端透出明文。",
                  "Manage Stripe HK, PayPal manual invoicing/reserved auto, self-hosted PaddleOCR ONNX, Google Cloud Vision, and webhook integrations; secrets are stored encrypted with AES-256-GCM on the server and never exposed to clients.",
                )}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="button sm" onClick={reload}>{copy("刷新集成状态", "Refresh Status")}</button>
          {!isEmailView && <Link className="button sm" href="/admin/payments">{copy("前往支付流水与人工核对 →", "Open Payments & Verification →")}</Link>}
        </div>
      </section>

      {reauthNeeded && (
        <StatusBanner tone="warning" title={copy("需要员工二次身份认证（MFA）", "Staff MFA Re-Authentication Required")}>
          {copy("修改集成开关、存取/轮换加密密钥及发起真实连接探针需 15 分钟内有效 MFA。", "Updating integration flags, storing/rotating secrets, and running live connection probes require MFA verified within 15 minutes.")}{" "}
          <Link href={`/staff/login?next=${encodeURIComponent(path)}`}>{copy("立即重新验证身份 →", "Re-verify identity →")}</Link>
        </StatusBanner>
      )}
      {error && <ErrorBlock error={error} />}
      {actionError && <ErrorBlock error={actionError} />}
      {notice && <StatusBanner tone={notice.tone} title={copy("操作结果", "Result")}>{notice.text}</StatusBanner>}

      {!isSuperAdmin && (
        <StatusBanner tone="info" title={copy("当前为只读/受限查看权限", "Read-Only / Restricted Access")}>
          {copy("当前岗位可查看服务状态、日志与人工通道状态；仅超级管理员（super_admin）可执行密钥写入/轮换与通道切换。", "Your role can inspect provider statuses and logs; only super_admin may write/rotate secrets or toggle channels.")}
        </StatusBanner>
      )}

      {isPaymentsView && (
        <div className="split-grid">
          <Panel title={copy("主渠道 · Stripe (HK 个人商户)", "Primary · Stripe (HK Individual Merchant)")} subtitle={copy("身份与收款账户状态真实核验", "Verified identity and payout account")}>
            <ul className="plain-list">
              <li>✅ <strong>{copy("香港商户 KYC", "HK Merchant KYC")}</strong>：{copy("已收到 Stripe 可开始收款通知，已验证通过（勿回退为未完成）。", "Stripe payment onboarding verified (do not revert to incomplete).")}</li>
              <li>✅ <strong>{copy("结算银行", "Settlement Bank")}</strong>：{copy("已绑定香港", "Bound to HK")} <strong>ZA Bank</strong></li>
              <li>⏳ <strong>{copy("Live 生产放行门禁", "Live Go-Live Gate")}</strong>：{copy("需分别完成 Live Secret/Webhook Vault 入库并实测 Checkout + Webhook + 首笔入账。", "Requires storing Live Secret/Webhook keys in Vault and verifying Checkout + Webhook + first payout.")}</li>
            </ul>
            <div className="actions" style={{ marginTop: 10 }}>
              <Action
                run={async () => {
                  const res = await request("/staff/finance/stripe/reconcile", "POST", {});
                  setNotice({
                    tone: res.ok ? "success" : "warning",
                    text: res.configured
                      ? copy(`Stripe 主动对账完成：核查 ${res.checked} 笔，补单 ${res.reconciled} 笔。`, `Stripe reconciliation checked ${res.checked} session(s) and reconciled ${res.reconciled}.`)
                      : copy(`Stripe 主动对账：当前未配置 Live/Test Secret Key（待核查会话 ${res.checked} 笔），未伪造对账结果。`, `Stripe reconciliation: no Live/Test Secret Key configured (${res.checked} open session(s)); no synthetic results produced.`),
                  });
                  reload();
                }}
              >
                {copy("触发 Stripe 主动对账", "Run Stripe Reconciliation")}
              </Action>
            </div>
          </Panel>

          {paypalManualEnabled ? (
            <Panel title={copy("人工备用 · PayPal Manual Invoice", "Manual Fallback · PayPal Invoice")} subtitle={copy("2026-06-30 前注册中国大陆个人账户可用", "Eligible for Mainland China personal accounts registered before 2026-06-30")}>
              <ul className="plain-list">
                <li>✅ <strong>{copy("业务可用状态", "Workflow")}</strong>：{copy("客户选择 PayPal Invoice 申请付款 → 财务线下开票记录 INV2 编号。", "Customer requests PayPal Invoice → Finance issues offline invoice and records INV2 reference.")}</li>
                <li>✅ <strong>{copy("双人职责分离 (SoD)", "Separation of Duties (SoD)")}</strong>：{copy("财务录入交易号/实收净额与凭证，需另一位财务/超管 MFA 独立核销后方可激活订单。", "Finance records transaction ID, net amount, and evidence; a second Finance/Super Admin reviewer with MFA clears the receipt before activation.")}</li>
                <li>✅ <strong>{copy("安全不强迫升级", "Account Guard")}</strong>：{copy("未升级企业前不开启 PayPal 自动 Orders v2 Checkout。", "PayPal Orders v2 automatic checkout remains disabled until upgraded to a Business account.")}</li>
              </ul>
              <div className="actions" style={{ marginTop: 10 }}>
                <Link className="button sm primary" href="/admin/payments">{copy("打开 PayPal 人工开票/核销工作台 →", "Open Manual Invoice Desk →")}</Link>
              </div>
            </Panel>
          ) : (
            <Panel title={copy("备用渠道 · PayPal（当前已停用）", "Fallback · PayPal (Currently Disabled)")} subtitle={copy("个人账户暂不支持 Live 自动 API，人工开票默认关闭", "Live REST API unsupported on personal accounts; manual invoicing disabled by default")}>
              <ul className="plain-list">
                <li>⏸️ <strong>{copy("PayPal 人工开票（paypal_manual）默认已停用", "PayPal manual invoicing (paypal_manual) is disabled by default")}</strong>：{copy("客户结账页当前仅展示 Stripe，不再显示人工发票选项；若日后确需应急人工收款，可在下方列表重新启用。", "Customer checkout currently displays Stripe only. Re-enable paypal_manual below only if manual fallback is required.")}</li>
                <li>🔒 <strong>{copy("PayPal Orders v2 自动结账（paypal_auto）", "PayPal Orders v2 automatic checkout (paypal_auto)")}</strong>：{copy("因个人账户无法在 Live 模式获取 REST API 凭证，保持门禁锁定，待升级 PayPal Business 企业账户后解锁启用。", "Locked until upgraded to a PayPal Business account with Live REST API credentials.")}</li>
              </ul>
            </Panel>
          )}
        </div>
      )}

      {!isPaymentsView && !isEmailView && (
        <div className="actions" style={{ flexWrap: "wrap" }}>
          {Object.entries(DOMAIN_LABELS).map(([k, entry]) => (
            <button key={k} type="button" className={`button sm${domain === k ? " primary" : ""}`} onClick={() => setDomain(k)}>
              {isZh ? entry.label_zh : entry.label_en}
            </button>
          ))}
        </div>
      )}

      <Panel
        title={isEmailView ? copy("邮件服务商", "Email Providers") : copy("服务提供商注册表与生命周期状态", "Provider Registry & Lifecycle States")}
        subtitle={isEmailView ? undefined : copy("点击任意服务商查看安全配置、AES-256-GCM 密钥库与实时连接测试", "Select any provider to inspect config, AES-256-GCM secret vault, and connection probes")}
      >
        {visibleProviders.length === 0 ? (
          <p className="muted">{copy("正在加载第三方服务商列表…", "Loading integration providers…")}</p>
        ) : (
          <Table
            headers={[copy("服务商", "Provider"), copy("领域 / 环境", "Domain / Env"), copy("状态", "State"), copy("健康度", "Health"), copy("24h 指标", "24h Metrics"), copy("操作", "Action")]}
            rows={visibleProviders.map((p) => {
              const st = STATE_TONE[p.lifecycle_state];
              const hl = HEALTH_TONE[p.health_status];
              const m = p.metrics ?? {};
              return [
                <div key="n" className="cell-stack" style={{ minWidth: 165 }}>
                  <strong>{p.display_name}</strong>
                  <small className="code">{p.provider_key} · {pickCompliance(p.compliance_status)}</small>
                </div>,
                <div key="de" className="cell-stack">
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <Tag tone="gray">{pickDomain(p.domain)}</Tag>
                    <Tag tone={p.environment === "live" ? "blue" : "outline"}>{p.environment.toUpperCase()}</Tag>
                  </div>
                  <small className="muted">
                    {p.domain === "email"
                      ? (p.sending_active ? copy("当前发信", "Active sender") : p.provider_key === "postmark" ? copy("手动备用", "Manual backup") : copy("待启用", "Standby"))
                      : p.is_primary ? copy("主用 ", "Primary ") : p.is_fallback ? copy("备选 ", "Fallback ") : copy("备用 ", "Standby ")}#{p.priority}
                  </small>
                </div>,
                <div key="s" className="cell-stack">
                  <Tag tone={st?.tone ?? "gray"}>{st ? (isZh ? st.label_zh : st.label_en) : p.lifecycle_state}</Tag>
                  {!p.enabled && <small className="muted">{copy("未激活", "Inactive")}</small>}
                </div>,
                <div key="h" className="cell-stack">
                  <Tag tone={hl?.tone ?? "gray"}>{hl ? (isZh ? hl.label_zh : hl.label_en) : p.health_status}</Tag>
                  {p.last_checked_at && <small>{stamp(p.last_checked_at, true)}</small>}
                </div>,
                p.provider_key === "whatsapp_cloud" ? copy("授权、费用及回执见渠道页", "See WhatsApp channel desk") : <div key="m" className="cell-stack small">
                  <span>{copy(`${m.calls_24h ?? 0} 次 / ${m.errors_24h ?? 0} 错`, `${m.calls_24h ?? 0} calls / ${m.errors_24h ?? 0} err`)}</span>
                  <small className="muted">{m.avg_latency_ms ?? "—"}ms · ${Number(m.cost_30d_usd ?? 0).toFixed(4)}</small>
                </div>,
                p.provider_key === "whatsapp_cloud" ?
                  <Link key="act" className="button sm" href="/admin/integrations/whatsapp">{copy("管理 WhatsApp 渠道", "Manage WhatsApp")}</Link> :
                  <div key="act" className="actions" style={{ flexWrap: "wrap", gap: 6 }}>
                  <button
                    type="button"
                    className={`button sm nowrap${selected?.provider_key === p.provider_key ? " primary" : ""}`}
                    onClick={() => setSelectedKey(p.provider_key)}
                  >
                    {selected?.provider_key === p.provider_key ? copy("编辑中", "Editing") : copy("管理 / 测试", "Manage / Test")}
                  </button>
                  <button type="button" className="button sm nowrap" onClick={() => void runValidate(p.provider_key, p.environment)}>
                    {copy("校验配置", "Validate")}
                  </button>
                  {p.provider_key === "resend" ? isSuperAdmin && (
                    <Action sm idempotent run={(key) => runConnectionTest(p.provider_key, p.environment, key)}>{copy("发送模拟测试", "Send Test Email")}</Action>
                  ) : (
                    <button type="button" className="button sm nowrap" onClick={() => void runConnectionTest(p.provider_key, p.environment)}>
                      {copy("连接测试", "Test Probe")}
                    </button>
                  )}
                </div>,
              ];
            })}
          />
        )}
      </Panel>

      {selected && (
        <div className={isEmailView || resendSelected ? "stack" : "split-grid"}>
          <Panel
            title={`${resendSelected ? copy("发信设置", "Email Settings") : copy("配置管理", "Configuration")} · ${selected.display_name}`}
            subtitle={resendSelected
              ? copy("用于登录验证码、账号安全验证和交易通知。", "Used for OTP sign-in codes, security verification, and transactional notifications.")
              : `${copy("标识", "key")}: ${selected.provider_key} · ${copy("合规策略", "Compliance")}: ${pickCompliance(selected.compliance_status)}`}
          >
            {selected.last_check_summary && (
              <p className="small" style={{ marginBottom: 10 }}>
                <strong>{copy("最近检测摘要：", "Last check summary: ")}</strong> {selected.last_check_summary}
                {selected.last_error && selected.last_error !== selected.last_check_summary ? <span className="muted"> ({selected.last_error})</span> : null}
              </p>
            )}
            {resendSelected ? (
              <div className="resend-settings">
                {isSuperAdmin && (
                  <Form
                    key={`resend-settings-${selected.updated_at}`}
                    label={copy("保存发信设置", "Save Email Settings")}
                    run={async (f) => {
                      const enabled = f.get("enabled") === "on";
                      const from = text(f, "from_email");
                      try {
                        await request("/staff/admin/integrations/resend", "POST", {
                          enabled,
                          lifecycle_state: enabled ? "enabled" : "configured",
                          config: { from_email: from },
                        });
                        setActionError(undefined);
                        setNotice({ tone: "success", text: copy("Resend 发信设置已保存。", "Resend settings saved.") });
                        reload();
                      } catch (e) {
                        handleActionError(e);
                        throw e;
                      }
                    }}
                  >
                    <label>
                      {copy("发件地址（使用 Resend 已验证的域名）", "From address (verified Resend domain)")}
                      <input name="from_email" defaultValue={String(selected.config?.from_email ?? "")}
                        placeholder="support@example.com" maxLength={254} required />
                    </label>
                    <label className="check">
                      <input type="checkbox" name="enabled" defaultChecked={Boolean(selected.enabled)} />
                      <span>{copy("启用 Resend 发信", "Enable Resend delivery")}</span>
                    </label>
                  </Form>
                )}
                <div className="resend-webhook">
                  <h3>{copy("投递回调地址", "Delivery Webhook URL")}</h3>
                  <CopyId value={selected.webhook_url} short={false} copyTitle={copy("复制完整回调地址", "Copy full webhook URL")} />
                  <p className="small muted">{copy("在 Resend 订阅 Sent、Delivered、Delivery Delayed、Bounced、Complained、Failed 和 Suppressed。", "Subscribe in Resend to Sent, Delivered, Delivery Delayed, Bounced, Complained, Failed, and Suppressed events.")}</p>
                  <p className="small">
                    {selected.config?.webhook_verified_at
                      ? `${copy("已收到签名投递回调", "Signed webhook verified")} · ${stamp(selected.config.webhook_verified_at, true)}`
                      : selected.config?.connection_test_id
                        ? copy("等待模拟测试的签名投递回调。刷新后可查看结果。", "Awaiting signed delivery callback from test email. Refresh to check.")
                        : copy("发送模拟测试后可检查签名回调。", "Send a test email to verify signed delivery callbacks.")}
                  </p>
                </div>
              </div>
            ) : (
              <>
            <dl className="admin-kv-grid" style={{ marginBottom: 14 }}>
              {Object.entries(selected.config ?? {})
                .filter(([k]) => k !== "no_icp_required")
                .map(([k, v]) => (
                  <div key={k} className="admin-kv-item">
                    <dt className="code">{k}</dt>
                    <dd className="mono">{typeof v === "object" ? JSON.stringify(v) : String(v)}</dd>
                  </div>
                ))}
            </dl>
            {isSuperAdmin && (
              <Form
                label={copy("更新环境、启用开关与优先级", "Update Environment, Status & Priority")}
                run={async (f) => {
                  try {
                    const nextEnv = text(f, "environment") as "sandbox" | "live";
                    const nextState = text(f, "lifecycle_state");
                    const nextEnabled = f.get("enabled") === "on";
                    const nextPriority = Number(text(f, "priority") || selected.priority);
                    const nextConfig: Record<string, unknown> = {};
                    if (selected.provider_key === "stripe") {
                      nextConfig.live_checkout_verified = f.get("live_checkout_verified") === "on";
                      nextConfig.live_webhook_verified = f.get("live_webhook_verified") === "on";
                      nextConfig.live_payout_verified = f.get("live_payout_verified") === "on";
                    }
                    if (selected.provider_key === "paypal_auto") {
                      nextConfig.business_account_verified = f.get("business_account_verified") === "on";
                    }
                    if (selected.provider_key === "outbound_webhooks") {
                      const u = text(f, "target_url");
                      if (u) nextConfig.target_url = u;
                    }
                    await request(`/staff/admin/integrations/${selected.provider_key}`, "POST", {
                      environment: nextEnv,
                      lifecycle_state: nextState,
                      enabled: nextEnabled,
                      priority: nextPriority,
                      config: nextConfig,
                    });
                    setActionError(undefined);
                    setNotice({ tone: "success", text: copy(`已保存 ${selected.display_name} 运行参数。`, `Saved settings for ${selected.display_name}.`) });
                    reload();
                  } catch (e) {
                    handleActionError(e);
                    throw e;
                  }
                }}
              >
                <div className="filters-grid">
                  <label>
                    {copy("当前环境", "Environment")}
                    <select name="environment" defaultValue={selected.environment}>
                      <option value="sandbox">{copy("Sandbox 沙盒测试", "Sandbox")}</option>
                      <option value="live">{copy("Live 生产环境", "Live")}</option>
                    </select>
                  </label>
                  <label>
                    {copy("生命周期状态", "Lifecycle State")}
                    <select name="lifecycle_state" defaultValue={selected.lifecycle_state}>
                      <option value="configured">{copy("Configured 已配置", "Configured")}</option>
                      <option value="verified">{copy("Verified 已验证", "Verified")}</option>
                      <option value="enabled">{copy("Enabled 已启用", "Enabled")}</option>
                      <option value="degraded">{copy("Degraded 降级", "Degraded")}</option>
                      <option value="requires_approval">{copy("Requires Approval 待合规批准", "Requires Approval")}</option>
                      <option value="disabled">{copy("Disabled 已停用", "Disabled")}</option>
                    </select>
                  </label>
                  <label>
                    {copy("路由优先级 (越小越优先)", "Routing priority (lower = higher)")}
                    <input type="number" name="priority" min={1} max={999} defaultValue={selected.priority} />
                  </label>
                </div>
                <label className="check-row">
                  <input type="checkbox" name="enabled" defaultChecked={Boolean(selected.enabled)} />
                  <span>{copy("启用该服务渠道（受合规与 Live 验证门禁校验）", "Enable provider channel (subject to compliance and Live gate checks)")}</span>
                </label>
                {selected.provider_key === "stripe" && (
                  <div className="stack-tight" style={{ marginTop: 8 }}>
                    <label className="check-row">
                      <input type="checkbox" name="live_checkout_verified" defaultChecked={Boolean(selected.config?.live_checkout_verified)} />
                      <span>{copy("已实测验证 Stripe Live Checkout 支付会话创建与回跳", "Verified Stripe Live Checkout session creation and return flow")}</span>
                    </label>
                    <label className="check-row">
                      <input type="checkbox" name="live_webhook_verified" defaultChecked={Boolean(selected.config?.live_webhook_verified)} />
                      <span>{copy("已实测验证 Stripe Live Webhook 签名回调入账", "Verified Stripe Live Webhook signature delivery and settlement")}</span>
                    </label>
                    <label className="check-row">
                      <input type="checkbox" name="live_payout_verified" defaultChecked={Boolean(selected.config?.live_payout_verified)} />
                      <span>{copy("已核实首笔款项结算至香港 ZA Bank", "Verified first payout settled to HK ZA Bank")}</span>
                    </label>
                  </div>
                )}
                {selected.provider_key === "paypal_auto" && (
                  <label className="check-row" style={{ marginTop: 8 }}>
                    <input type="checkbox" name="business_account_verified" defaultChecked={Boolean(selected.config?.business_account_verified)} />
                    <span>{copy("已完成 PayPal 商业/企业账户升级并核准 Orders v2 权限", "Upgraded to PayPal Business account with approved Orders v2 access")}</span>
                  </label>
                )}
                {selected.provider_key === "outbound_webhooks" && (
                  <label>
                    {copy("HTTPS Webhook 目标地址（受 SSRF 防护校验）", "HTTPS Webhook Target URL (SSRF-guarded)")}
                    <input name="target_url" type="url" defaultValue={String(selected.config?.target_url ?? "")} placeholder="https://example.com/webhooks/qcw" />
                  </label>
                )}
              </Form>
            )}
              </>
            )}
          </Panel>

          <Panel
            title={`${copy("加密密钥库", "Encrypted Secret Vault")}${isEmailView || resendSelected ? "" : " (AES-256-GCM)"} · ${selected.display_name}`}
            subtitle={isEmailView || resendSelected
              ? copy("密钥加密保存。下表展示脱敏摘要、版本和状态。", "Secrets are encrypted at rest; only masked hints, versions, and statuses appear below.")
              : copy("密钥加密写入 integration_secrets；页面仅展示脱敏后缀与版本号。", "Secrets are stored encrypted in integration_secrets; only masked hints and key versions are shown.")}
          >
            {(selected.secrets ?? []).length === 0 ? (
              <p className="muted">
                {copy("当前 Vault 无记录密钥。", "No secrets stored in Vault.")}
                {(selected.env_fallback_secrets ?? []).length > 0
                  ? copy(` 检测到环境变量已提供 [${(selected.env_fallback_secrets as string[]).join(", ")}]。`, ` Environment fallback keys detected: [${(selected.env_fallback_secrets as string[]).join(", ")}].`)
                  : copy(" 若该服务需要 API 密钥，请在下方录入。", " Add required API keys below.")}
              </p>
            ) : (
              <Table
                headers={[copy("环境", "Env"), copy("密钥键名", "Key Name"), copy("脱敏摘要", "Masked Hint"), copy("版本", "Version"), copy("状态", "Status"), copy("更新时间", "Updated"), copy("操作", "Action")]}
                rows={(selected.secrets as Row[]).map((s) => [
                  <Tag key="e" tone={s.environment === "live" ? "blue" : "gray"}>{s.environment}</Tag>,
                  <span key="n">{resendSelected ? (resendSecretLabels[s.secret_name] ?? s.secret_name) : s.secret_name}</span>,
                  <code key="m" className="code">{s.masked_hint}</code>,
                  `v${s.key_version}`,
                  <Tag key="st" tone={s.status === "active" ? "green" : s.status === "rotated" ? "yellow" : "red"}>{s.status}</Tag>,
                  <span key="t" className="small">{stamp(s.revoked_at ?? s.rotated_at ?? s.created_at, true)}</span>,
                  s.status === "active" && isSuperAdmin ? (
                    <Action
                      key="rev"
                      run={async () => {
                        await request(`/staff/admin/integrations/${selected.provider_key}/secrets/revoke`, "POST", {
                          environment: s.environment,
                          secret_name: s.secret_name,
                        });
                        setNotice({ tone: "warning", text: copy(`已吊销 ${selected.provider_key} ${s.environment}.${s.secret_name}`, `Revoked ${selected.provider_key} ${s.environment}.${s.secret_name}`) });
                        reload();
                      }}
                    >
                      {copy("吊销", "Revoke")}
                    </Action>
                  ) : (
                    "—"
                  ),
                ])}
              />
            )}

            {isSuperAdmin && (selected.supported_secrets ?? []).length > 0 && (
              <div style={{ marginTop: 14 }}>
                <Form
                  key={`vault-${selected.provider_key}-${selected.updated_at}`}
                  label={copy("写入或轮换加密密钥", "Store or Rotate Encrypted Secret")}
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
                        text: copy(
                          `已安全加密保存 ${selected.provider_key} ${env}.${secretName}（v${res.key_version}，脱敏：${res.masked_hint}）`,
                          `Encrypted and saved ${selected.provider_key} ${env}.${secretName} (v${res.key_version}, hint: ${res.masked_hint})`,
                        ),
                      });
                      reload();
                    } catch (e) {
                      handleActionError(e);
                      throw e;
                    }
                  }}
                >
                  <div className={isEmailView || resendSelected ? "email-secret-fields" : "filters-grid"}>
                    <label>
                      {copy("目标环境", "Environment")}
                      <select name="environment" defaultValue={selected.environment}>
                        {!resendSelected && <option value="sandbox">sandbox</option>}
                        <option value="live">live</option>
                      </select>
                    </label>
                    <label>
                      {copy("密钥字段", "Secret Key")}
                      <select name="secret_name">
                        {(selected.supported_secrets as string[]).map((sn) => (
                          <option key={sn} value={sn}>{resendSelected ? (resendSecretLabels[sn] ?? sn) : sn}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {copy("新密钥明文（加密入库后立即清空）", "New secret plaintext (cleared immediately after save)")}
                      <input name="secret_value" type="password" required autoComplete="off" placeholder={resendSelected ? "re_… / whsec_…" : "sk_test_... / whsec_... / API Key"} />
                    </label>
                  </div>
                </Form>
              </div>
            )}
          </Panel>
        </div>
      )}

      <Panel title={copy("近期集成调用与配置审计事件 (Top 50)", "Recent Integration Calls & Audit Events (Top 50)")} subtitle={copy("脱敏展示实时调用延迟、密钥生命周期变化与异常摘要", "Redacted live call latency, secret lifecycle changes, and error summaries")}>
        <Table
          headers={[copy("时间", "Time"), copy("服务商", "Provider"), copy("环境", "Env"), copy("事件", "Event"), copy("结果", "Status"), copy("耗时", "Latency"), copy("成本", "Cost"), copy("摘要", "Summary")]}
          rows={events.map((ev) => [
            <span key="t" className="small nowrap">{stamp(ev.created_at, true)}</span>,
            <code key="p" className="code">{ev.provider_key}</code>,
            <Tag key="e" tone="gray">{ev.environment}</Tag>,
            <span key="k" className="small">{ev.event_kind}</span>,
            <Tag key="s" tone={ev.status === "ok" ? "green" : ev.status === "warn" ? "yellow" : "red"}>{ev.status}</Tag>,
            ev.latency_ms != null ? `${ev.latency_ms}ms` : "—",
            `$${Number(ev.cost_estimate_usd ?? 0).toFixed(4)}`,
            <span key="sum" className="small">{ev.summary}</span>,
          ])}
        />
      </Panel>

      {isPaymentsView && <AdminPaymentsMerchantsHub actor={actor} />}
    </div>
  );
}
