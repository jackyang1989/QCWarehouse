"use client";

import { useState } from "react";
import { useLocale } from "./locale-context";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import type { Actor } from "../packages/core/common";
import { Action, Form, Panel, request, RequestError, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

const MERCHANT_STATUS_TONE: Record<string, "green" | "blue" | "yellow" | "red" | "gray"> = {
  accepting_new: "green",
  legacy_only: "blue",
  paused: "yellow",
  revoked: "red",
  retired: "gray",
};

const HEALTH_TONE: Record<string, "green" | "yellow" | "red" | "gray"> = {
  healthy: "green",
  degraded: "yellow",
  unconfigured: "yellow",
  blocked: "red",
  error: "red",
  unknown: "gray",
};

export function AdminPaymentsMerchantsHub({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);

  const isSuperAdmin = actor.roles.includes("super_admin");
  const canRead = isSuperAdmin || actor.roles.includes("finance");
  const { data, reload } = useLoad(canRead ? "/staff/admin/payments/merchants" : null);
  const { data: recData, reload: reloadRec } = useLoad(canRead ? "/staff/admin/payments/reconciliation-by-merchant" : null);

  const [selectedId, setSelectedId] = useState<string>("");
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "error" | "success"; text: string }>();
  const [err, setErr] = useState<string>();

  const instances: Row[] = data?.instances ?? [];
  const selected: Row | undefined = instances.find((m) => m.id === selectedId) ?? instances[0];
  const impactLoad = useLoad(canRead && selected?.id ? `/staff/admin/payments/merchants/${selected.id}/impact` : null);
  const obligLoad = useLoad(canRead && selected?.id ? `/staff/admin/payments/merchants/${selected.id}/obligations` : null);
  const recRows: Row[] = recData?.rows ?? [];

  if (!canRead) return null;

  function showError(e: unknown) {
    if (e instanceof RequestError) {
      setErr(localizeErrorCode(e.code, isZh ? "zh-CN" : "en-US", e.message));
      return;
    }
    setErr(e instanceof Error ? e.message : copy("操作失败", "Operation failed"));
  }

  return (
    <div className="stack">
      <Panel
        title={copy("多商户支付账户实例治理与原商户路由", "Multi-Merchant Payment Governance & Original Routing")}
        subtitle={copy(
          "历史订单/退款/争议/结算永久绑定原收款商户实例；切换新单主商户不会改写或跨商户误路由历史款项，私钥密文仅后端保管永不回显。",
          "Historical orders, refunds, disputes, and settlements stay permanently bound to their original merchant instance; switching the primary channel for new orders never re-routes existing funds, and secrets are stored encrypted server-side only.",
        )}
        badge={
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="button sm"
              onClick={() => {
                reload();
                reloadRec();
                impactLoad.reload();
                obligLoad.reload();
              }}
            >
              {copy("刷新商户与对账", "Refresh merchants")}
            </button>
            <a className="button sm" href="/api/v1/staff/admin/payments/reconciliation-by-merchant.csv">
              {copy("导出分商户对账 CSV", "Export merchant CSV")}
            </a>
            {isSuperAdmin && (
              <Action sm run={async () => {
                setErr(undefined);
                try {
                  const res = await request("/staff/admin/payments/webhooks/purge-expired", "POST", {});
                  setNotice({
                    tone: "success",
                    text: copy(
                      `已清理 ${res.purged ?? 0} 条过期 Webhook 原始载荷（保留法定保全记录）。`,
                      `Purged ${res.purged ?? 0} expired webhook raw payload(s) (legal-hold items retained).`,
                    ),
                  });
                  reload();
                  reloadRec();
                } catch (e) { showError(e); }
              }}>
                {copy("清理过期 Webhook 载荷 (MFA)", "Purge expired webhook payloads (MFA)")}
              </Action>
            )}
          </div>
        }
      >
        {err && <div className="banner error small">{err}</div>}
        {notice && <div className={`banner ${notice.tone} small`}>{notice.text}</div>}

        {instances.length === 0 ? (
          <p className="muted small">
            {copy(
              "当前尚未配置独立商户实例（`merchant_instances`），系统处于单全局通道兼容模式。可在经营主体与商户管理中注册多主体 Stripe 实例后，在此配置加密密钥与新单主路由。",
              "No separate merchant instances (`merchant_instances`) are configured yet; operating in single global channel compatibility mode.",
            )}
          </p>
        ) : (
          <div className="stack">
            <Table
              headers={[
                copy("实例编码", "Instance"),
                copy("主体 / 环境", "Entity / Env"),
                copy("外部账号", "Account"),
                copy("路由状态", "Status"),
                copy("健康探测", "Health"),
                copy("存量未结/争议/退款", "Open / Disputes / Refunds"),
                copy("操作", "Action"),
              ]}
              rows={instances.map((m) => [
                <button
                  key="c"
                  type="button"
                  className={`button sm ${selected?.id === m.id ? "primary" : "ghost"}`}
                  onClick={() => {
                    setSelectedId(String(m.id));
                    setErr(undefined);
                  }}
                >
                  {m.instance_code}
                  {m.is_primary_for_new_orders ? copy(" ★主收款", " ★Primary") : ""}
                </button>,
                <span key="e" className="small">
                  <strong>{m.entity_code}</strong> · {m.provider} ({m.environment})
                </span>,
                <span key="a" className="small">
                  <code>{m.external_account_id}</code> · {m.settlement_account_masked}
                </span>,
                <Tag key="s" tone={MERCHANT_STATUS_TONE[m.status] ?? "gray"}>
                  {m.status} (v{m.config_version})
                </Tag>,
                <Tag key="h" tone={HEALTH_TONE[m.last_health_status] ?? "gray"}>
                  {m.last_health_status}
                </Tag>,
                <span key="o" className="small">
                  {copy(
                    `待结 ${m.pending_checkouts ?? 0} / 退款 ${m.pending_refunds ?? 0} / 争议 ${m.open_disputes ?? 0} / 未结算 ${m.unsettled_payments ?? 0}`,
                    `open ${m.pending_checkouts ?? 0} / refunds ${m.pending_refunds ?? 0} / disputes ${m.open_disputes ?? 0} / unsettled ${m.unsettled_payments ?? 0}`,
                  )}
                </span>,
                <div key="act" className="row" style={{ gap: 6 }}>
                  {m.provider === "stripe" && (
                    <Action
                      sm
                      run={async () => {
                        setErr(undefined);
                        try {
                          const res = await request(`/staff/admin/payments/merchants/${m.id}/test`, "POST", {});
                          setNotice({
                            tone: res.ok ? "success" : "warning",
                            text: `[${m.instance_code}] ${res.summary}`,
                          });
                          reload();
                          impactLoad.reload();
                        } catch (e) {
                          showError(e);
                        }
                      }}
                    >
                      {copy("连接测试", "Test connection")}
                    </Action>
                  )}
                </div>,
              ])}
            />

            {selected && (
              <div className="split-grid">
                <div className="card flat stack-xs" style={{ padding: 12 }}>
                  <div className="card-head">
                    <strong>
                      {copy("商户详情", "Merchant details")} · {selected.instance_code} ({selected.environment})
                    </strong>
                    <Tag tone={MERCHANT_STATUS_TONE[selected.status] ?? "gray"}>{selected.status}</Tag>
                  </div>
                  <p className="small muted">
                    {copy("Webhook 专属端点：", "Webhook endpoint: ")}<code>{selected.webhook_endpoint_path}</code>
                    {selected.webhook_verified_at ? ` · ${copy("最近验签", "Last verified")} ${stamp(selected.webhook_verified_at, true)}` : copy(" · 尚未收到验签回调", " · No verified webhook yet")}
                  </p>
                  {selected.last_check_summary && <p className="small">{selected.last_check_summary}</p>}

                  {(selected.secrets ?? []).length > 0 ? (
                    <Table
                      headers={[copy("密钥字段", "Secret"), copy("版本", "Ver"), copy("状态", "Status"), copy("脱敏摘要", "Masked"), copy("宽限截止", "Grace Until")]}
                      rows={(selected.secrets as Row[]).map((s) => [
                        <code key="n">{s.secret_name}</code>,
                        `v${s.key_version}`,
                        <Tag key="st" tone={s.status === "active" ? "green" : "yellow"}>{s.status}</Tag>,
                        <code key="h">{s.masked_hint}</code>,
                        <span key="g" className="small">{s.grace_until ? stamp(s.grace_until, true) : "—"}</span>,
                      ])}
                    />
                  ) : (
                    <p className="small muted">{copy("当前商户实例尚未存入加密凭证。", "No encrypted secrets saved for this instance yet.")}</p>
                  )}

                  {isSuperAdmin && (
                    <div className="stack-xs" style={{ marginTop: 8 }}>
                      <Form
                        key={`ms-${selected.id}-${selected.config_version}`}
                        label={copy("配置或轮换该商户密钥（Webhook 支持 72h 双密钥轮换宽限期）", "Configure or rotate merchant secrets (72h dual-key webhook grace)")}
                        run={async (f) => {
                          setErr(undefined);
                          try {
                            const secretName = text(f, "secret_name");
                            const secretValue = text(f, "secret_value");
                            const graceHours = Number(text(f, "grace_hours") || "72");
                            const res = await request(`/staff/admin/payments/merchants/${selected.id}/secrets`, "POST", {
                              secret_name: secretName,
                              secret_value: secretValue,
                              grace_hours: graceHours,
                            });
                            setNotice({
                              tone: "success",
                              text: copy(`已加密保存 ${selected.instance_code}.${secretName} v${res.key_version}（${res.masked_hint}）`, `Saved ${selected.instance_code}.${secretName} v${res.key_version} (${res.masked_hint})`),
                            });
                            reload();
                            impactLoad.reload();
                          } catch (e) {
                            showError(e);
                            throw e;
                          }
                        }}
                      >
                        <div className="filters-grid">
                          <label className="small">
                            {copy("密钥类型", "Secret type")}
                            <select name="secret_name" defaultValue="secret_key">
                              <option value="secret_key">secret_key (Stripe Secret)</option>
                              <option value="webhook_secret">{copy("webhook_secret (Webhook 签名)", "webhook_secret (Webhook signing)")}</option>
                              <option value="publishable_key">publishable_key</option>
                            </select>
                          </label>
                          <label className="small">
                            {copy("密钥明文", "Secret value")}
                            <input name="secret_value" type="password" required autoComplete="off" placeholder="sk_test_... / whsec_..." />
                          </label>
                          <label className="small">
                            {copy("Webhook 轮换宽限(小时)", "Webhook grace (hours)")}
                            <input name="grace_hours" type="number" min={1} max={336} defaultValue={72} />
                          </label>
                        </div>
                      </Form>

                      <Form
                        key={`switch-${selected.id}-${selected.config_version}`}
                        label={copy("切换为主收款商户（旧主商户自动降级 legacy_only 保留原单退款/对账）", "Switch primary merchant (demotes prior primary to legacy_only)")}
                        run={async (f) => {
                          setErr(undefined);
                          try {
                            const demote = text(f, "demote_previous_to") as "legacy_only" | "paused";
                            const reason = text(f, "reason");
                            const res = await request(`/staff/admin/payments/merchants/${selected.id}/switch-primary`, "POST", {
                              demote_previous_to: demote,
                              reason,
                            });
                            setNotice({
                              tone: "success",
                              text: copy(`已将 ${selected.instance_code} 设为主收款通道；原主商户已切换为 ${res.demoted_to ?? "N/A"}。`, `Set ${selected.instance_code} as primary; previous demoted to ${res.demoted_to ?? "N/A"}.`),
                            });
                            reload();
                            impactLoad.reload();
                          } catch (e) {
                            showError(e);
                            throw e;
                          }
                        }}
                      >
                        <div className="filters-grid">
                          <label className="small">
                            {copy("原主商户降级方式", "Demote prior primary to")}
                            <select name="demote_previous_to" defaultValue="legacy_only">
                              <option value="legacy_only">{copy("legacy_only（停接新单，继续处理原单退款/对账）", "legacy_only (stop new orders, keep refunds/recon)")}</option>
                              <option value="paused">{copy("paused（暂停收款）", "paused")}</option>
                            </select>
                          </label>
                          <label className="small">
                            {copy("变更说明（写入不可变审计日志）", "Reason (logged immutably)")}
                            <input name="reason" required minLength={4} placeholder={copy("例如：切换至香港公司 B 主商户收款", "e.g. Switch new checkout routing to HK entity B")} />
                          </label>
                        </div>
                      </Form>
                    </div>
                  )}
                </div>

                <div className="card flat stack-xs" style={{ padding: 12 }}>
                  <strong>{copy("影响面核查与存量义务明细", "Impact & open obligations")} ({selected.instance_code})</strong>
                  {impactLoad.data?.impact && (
                    <div className="small">
                      {copy("可安全停用/退役：", "Safe to retire: ")}
                      <Tag tone={impactLoad.data.impact.can_safely_retire ? "green" : "yellow"}>
                        {impactLoad.data.impact.can_safely_retire ? copy("无阻断义务", "No blocking obligations") : impactLoad.data.impact.blocking_reasons.join("; ")}
                      </Tag>
                    </div>
                  )}
                  <Table
                    headers={[copy("付款 ID", "Payment ID"), copy("金额", "Amount"), copy("状态", "State"), copy("外部引用", "Provider Ref")]}
                    rows={((obligLoad.data?.payments as Row[]) ?? []).slice(0, 8).map((p) => [
                      <code key="id" className="small">{String(p.id).slice(0, 8)}</code>,
                      `$${(Number(p.amount_cents) / 100).toFixed(2)} ${p.currency}`,
                      <Tag key="st" tone={p.state === "succeeded" ? "green" : p.state === "failed" ? "red" : "yellow"}>{p.state}</Tag>,
                      <code key="ref" className="small">{p.provider_ref ?? "—"}</code>,
                    ])}
                  />
                  {((obligLoad.data?.refunds as Row[]) ?? []).length > 0 && (
                    <Table
                      headers={[copy("退款 ID", "Refund ID"), copy("金额", "Amount"), copy("状态", "State"), copy("人工兜底", "Manual Followup")]}
                      rows={((obligLoad.data?.refunds as Row[]) ?? []).slice(0, 6).map((r) => [
                        <code key="id" className="small">{String(r.id).slice(0, 8)}</code>,
                        `$${(Number(r.amount_cents) / 100).toFixed(2)}`,
                        <Tag key="st" tone={r.state === "succeeded" ? "green" : "yellow"}>{r.state}</Tag>,
                        r.manual_followup_required ? <Tag key="mf" tone="red">{r.manual_followup_reason ?? copy("需人工退款", "Manual refund required")}</Tag> : copy("自动/正常", "Auto"),
                      ])}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel title={copy("按商户实例 / 经营主体 / 币种财务对账汇总", "Reconciliation Summary by Merchant / Entity / Currency")} subtitle={copy("所有总收款、已退金额、手续费、净结算与人工兜底退款严格按原商户隔离汇总", "Gross collections, refunds, fees, net settlements, and manual refunds isolated per original merchant")}>
        <Table
          headers={[
            copy("商户实例", "Merchant"),
            copy("主体", "Entity"),
            copy("渠道/环境", "Provider/Env"),
            copy("币种", "Curr"),
            copy("总笔数", "Count"),
            copy("实收总额", "Gross"),
            copy("已退总额", "Refunded"),
            copy("净额", "Net"),
            copy("平台费/净结算", "Fee / Net Settled"),
            copy("待兜底/争议", "Manual / Disputes"),
          ]}
          rows={recRows.map((r) => [
            <code key="ic">{r.instance_code}</code>,
            <span key="le" className="small">{r.entity_code} · {r.legal_name}</span>,
            <span key="pe" className="small">{r.provider} · {r.environment}</span>,
            r.currency,
            `${r.payment_count} (${copy("待", "pend")} ${r.pending_count})`,
            `${r.currency} ${(Number(r.gross_collected_cents) / 100).toFixed(2)}`,
            `${r.currency} ${(Number(r.refunded_cents) / 100).toFixed(2)}`,
            `${r.currency} ${(Number(r.net_collected_cents) / 100).toFixed(2)}`,
            <span key="fee" className="small">
              {copy("费", "Fee")} {r.provider_fees_cents == null ? copy("待核", "Pending") : (Number(r.provider_fees_cents) / 100).toFixed(2)}
              {" / "}{copy("结", "Net")} {r.settled_net_cents == null ? copy("待核", "Pending") : (Number(r.settled_net_cents) / 100).toFixed(2)}
              {r.pending_settlements > 0 && <small> · {copy(`${r.pending_settlements} 笔待核`, `${r.pending_settlements} pending`)}</small>}
            </span>,
            <span key="d" className="small">
              {copy("兜底", "Manual")} {r.manual_followup_refunds} / {copy("争议", "Disputes")} {r.open_disputes}
            </span>,
          ])}
        />
      </Panel>
    </div>
  );
}
