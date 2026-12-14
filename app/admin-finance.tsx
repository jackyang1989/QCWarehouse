"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { AiReservationReview } from "./ai-reservation-review";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Action,
  Empty,
  ErrorBlock,
  Field,
  Form,
  Panel,
  request,
  RequestError,
  stamp,
  Table,
  Tag,
  text,
  upload,
  useLoad,
  type Row,
} from "./ui";
import type { Actor } from "../packages/core/common";
import { AdminUnifiedReceivablesPanel, stripeCheckWarning, useFinanceRead } from "./admin-receivables-billing";
import {
  AdminTabs,
  AUDIT_ACTION_ZH,
  auditActionLabel,
  BizTag,
  CopyId,
  EmptyState,
  Money,
  ORDER_STATE_ZH,
  PAYMENT_STATE_ZH,
  RECON_STATE_ZH,
  REFUND_STATE_ZH,
  StatusBanner,
  USER_STATUS_ZH,
} from "./admin-labels";

function formatBalanceAmount(amount:number|string,currency:string,locale="en-US") {
  const formatter=new Intl.NumberFormat(locale,{style:"currency",currency,currencyDisplay:"code"});
  const decimals=currency==="ISK"||currency==="UGX"?2:formatter.resolvedOptions().maximumFractionDigits??2;
  return formatter.format(Number(amount)/10**decimals);
}

function useFinanceText() {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  return { locale, zh, l: (cn: string, en: string) => zh ? cn : en };
}

function FinanceSubNav({ active }: { active: "payments" | "refunds" | "finance" }) {
  const { l } = useFinanceText();
  return (
    <div className="actions" style={{ marginBottom: 14 }}>
      <Link className={`button sm${active === "payments" ? " primary" : ""}`} href="/admin/payments">{l("支付流水与对账", "Payments & reconciliation")}</Link>
      <Link className={`button sm${active === "refunds" ? " primary" : ""}`} href="/admin/refunds">{l("退款审批工作台", "Refund approvals")}</Link>
      <Link className={`button sm${active === "finance" ? " primary" : ""}`} href="/admin/finance">{l("财务收入与毛利分析", "Revenue & margins")}</Link>
      <Link className="button sm" href="/admin/reconciliation">{l("六维守恒对账中心 (PAGE-M39) →", "Six-way reconciliation (PAGE-M39) →")}</Link>
      <Link className="button sm" href="/admin/pricing">{l("统一定价、成本与毛利沙盘 (PAGE-M22) →", "Pricing, costs & margins (PAGE-M22) →")}</Link>
    </div>
  );
}

const MANUAL_PAYPAL_STATE_ZH: Record<string, { label: string; labelEn: string; tone: "green" | "blue" | "yellow" | "red" | "gray" }> = {
  requested: { label: "待开具发票", labelEn: "Invoice requested", tone: "yellow" },
  invoice_sent: { label: "已发发票 · 待付款", labelEn: "Invoice sent, awaiting payment", tone: "blue" },
  receipt_recorded: { label: "已录收款 · 待独立核销", labelEn: "Recorded, awaiting independent review", tone: "blue" },
  underpaid: { label: "实收少付 · 阻断激活", labelEn: "Underpaid, activation blocked", tone: "red" },
  overpaid: { label: "实收超付 · 待财务确认", labelEn: "Overpaid, awaiting finance review", tone: "yellow" },
  verified: { label: "收款已复核", labelEn: "Receipt verified", tone: "green" },
  rejected: { label: "核销退回", labelEn: "Rejected", tone: "red" },
  canceled: { label: "已作废取消", labelEn: "Voided", tone: "gray" },
};

const PURPOSE_PAIRS: Record<string, [string, string]> = {
  inspection: ["质检服务费", "Inspection fee"],
  dispatch: ["出库/退货代收运费", "Dispatch / return shipping"],
  storage: ["延期仓储费", "Extended storage"],
};
const SERVICE_CODE_PAIRS: Record<string, [string, string]> = {
  inspection: ["标准单品/多件质检", "Single or multi-item inspection"],
  std: ["标准质检", "Standard inspection"],
  compare: ["样品横向对比 (2–3件)", "Compare 2–3 samples"],
  reference_match: ["确认样一致核对", "Reference sample check"],
};

export function AdminPaymentsWorkbench({ demo = false, actor }: { demo?: boolean; actor?: Row }) {
  const { zh, l } = useFinanceText();
  const paypalTag = (key: string | undefined) => {
    const entry = key ? MANUAL_PAYPAL_STATE_ZH[key] : undefined;
    return entry ? { label: zh ? entry.label : entry.labelEn, tone: entry.tone } : undefined;
  };
  const searchParams = useSearchParams();
  const initTab = searchParams.get("tab") ?? "all";
  const [tab, setTab] = useState(initTab);
  useEffect(() => {
    setTab(searchParams.get("tab") ?? "all");
  }, [searchParams]);
  const [q, setQ] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [purpose, setPurpose] = useState("all");
  const [testMode, setTestMode] = useState("all");
  const [page, setPage] = useState(1);
  const [channelNotice, setChannelNotice] = useState<{
    source: "stripe" | "paypal"; tone: "info" | "success" | "warning" | "error"; text: string;
  }>();
  const [billingRefreshVersion, setBillingRefreshVersion] = useState(0);
  const [activeManualId, setActiveManualId] = useState<string | null>(null);

  const params = new URLSearchParams({ tab, purpose, test: testMode, page: String(page), limit: "25" });
  if (q) params.set("q", q);
  const { data: d, error, reload } = useFinanceRead("/staff/admin/payments?" + params.toString(), l("支付流水", "Payments"));
  const disputes = useFinanceRead("/staff/admin/desk", l("渠道争议", "Provider disputes"));
  const paypalQueue = useFinanceRead("/staff/finance/paypal-invoices", l("PayPal 发票", "PayPal invoices"));
  const feedbackError = channelNotice?.source === "stripe" ? error : paypalQueue.error;
  useEffect(() => {
    if (feedbackError && channelNotice) setChannelNotice(undefined);
  }, [feedbackError, channelNotice]);
  const counts = d?.counts ?? {};
  const summary = d?.summary ?? {};
  const rows: Row[] = d?.rows ?? [];
  const disputeRows: Row[] = disputes.data?.disputes ?? [];
  const paypalRows: Row[] = paypalQueue.data?.rows ?? [];
  const selectedPaypal = paypalRows.find((r) => r.id === activeManualId) ?? paypalRows.find((r) => r.state !== "canceled" && r.state !== "succeeded") ?? paypalRows[0];
  const paypalEvidenceAttempt=useRef<{key:string;mediaId:string}|null>(null);

  function reloadAll() {
    reload();
    disputes.reload();
    paypalQueue.reload();
  }

  function refreshReconciliation() {
    reloadAll();
    setBillingRefreshVersion(v => v + 1);
  }

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{l("支付与渠道对账工作台", "Payments and provider reconciliation")}</h1>
          <p className="muted">{l("统一处理 Stripe HK 与 PayPal Manual Invoice 人工开票/录收款/双人核销/主动对账，所有状态直接展示。", "Review Stripe HK payments and PayPal manual invoices. Record receipts, verify them with a second reviewer and reconcile payments.")}</p>
        </div>
        <div className="head-actions">
          <Link className="button sm" href="/admin/integrations/payments">{l("支付渠道设置 →", "Payment settings →")}</Link>
          {d && <Action
            sm
            run={async () => {
              setChannelNotice(undefined);
              try {
                const res = await request("/staff/finance/stripe/reconcile", "POST", {});
                const warning = stripeCheckWarning(res, zh);
                setChannelNotice({
                  source: "stripe",
                  tone: warning ? "warning" : "success",
                  text: warning ?? (zh
                    ? `Stripe 已核查 ${res.checked} 笔，实收 ${res.reconciled} 笔、确定未付 ${res.confirmed_unpaid ?? 0} 笔，${res.still_pending} 笔仍待核对。`
                    : `Stripe: checked ${res.checked}, paid ${res.reconciled}, confirmed unpaid ${res.confirmed_unpaid ?? 0}, still pending ${res.still_pending}.`),
                });
                refreshReconciliation();
              } catch (e) {
                const message = e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED"
                  ? l("请重新登录员工账号并完成 MFA 验证，在 15 分钟内再次核对收款。",
                    "Sign in again with staff MFA, then check payments within 15 minutes.")
                  : e instanceof Error ? e.message : l("主动对账失败", "Stripe reconciliation failed.");
                setChannelNotice({ source: "stripe", tone: "error", text: message });
              }
            }}
          >
            {zh ? "Stripe 主动对账" : "Reconcile Stripe"}
          </Action>}
          <button type="button" className="button sm" onClick={refreshReconciliation}>{l("刷新数据", "Refresh data")}</button>
        </div>
      </div>

      <FinanceSubNav active="payments" />

      {demo && (
        <StatusBanner tone="warning" title={l("演示环境账本边界提醒", "Demo ledger")}>
          {l("当前运行在本地演示模式（", "Local demo mode (")}<code>QCW_DEMO=1</code>{l("），标记为", "). Transactions marked")} <code>demo_</code> {l("的交易使用本地模拟结账，PayPal 人工开票与双人核销全程走真实数据库 SoD 约束与统一", "use simulated checkout. PayPal manual invoices still enforce separate finance reviewers in the database and the standard")} <code>applyPayment</code> {l("激活规则。", "activation rules.")}
        </StatusBanner>
      )}
      {!feedbackError && channelNotice && (channelNotice.tone === "error"
        ? <ErrorBlock error={channelNotice.text} />
        : <StatusBanner tone={channelNotice.tone} title={l("渠道核销结果", "Reconciliation result")}>{channelNotice.text}</StatusBanner>)}

      {error && <ErrorBlock error={error} />}
      {disputes.error && <ErrorBlock error={disputes.error} />}
      {paypalQueue.error && <ErrorBlock error={paypalQueue.error} />}

      {d && (
        <div className="metric-strip" aria-label={l("主支付流水统计（不含二次账单）", "Primary payment summary, excluding secondary bills")}>
          <div className="metric">
            <span>{l("主支付累计收款", "Primary payments collected")}</span>
            <strong><Money cents={summary.succeeded_cents ?? 0} align="left" /></strong>
            <small>{l("含后来退款的原收款；二次账单见下方。", "Includes later-refunded receipts. Secondary bills appear below.")}</small>
          </div>
          <div className="metric">
            <span>{l("主支付已完成退款", "Completed primary refunds")}</span>
            <strong><Money cents={summary.refunded_cents ?? 0} align="left" /></strong>
            <small>{l("受原交易可退余额与独立审批约束", "Limited to the refundable balance and subject to independent approval")}</small>
          </div>
          <div className="metric">
            <span>{l("主支付待确认", "Pending primary payments")}</span>
            <strong><Money cents={summary.pending_cents ?? 0} align="left" /></strong>
            <small>{l("尚未收到最终入账确认", "Awaiting final confirmation")}</small>
          </div>
          <div className="metric">
            <span>{l("主支付待核笔数", "Primary reconciliation issues")}</span>
            <strong>{summary.reconciliation_issue_count ?? 0}</strong>
            <small>{l("争议冻结、迟到回调或账目待核销", "Dispute holds, late callbacks or unresolved entries")}</small>
          </div>
        </div>
      )}

      <AdminTabs
        active={tab}
        onChange={next => { setTab(next); setPage(1); }}
        tabs={[
          { id: "all", label: l("全部支付", "All payments"), count: counts.all },
          { id: "pending", label: l("待确认 / 处理中", "Pending / processing"), count: counts.pending },
          { id: "succeeded", label: l("支付成功", "Successful"), count: counts.succeeded },
          { id: "failed", label: l("失败 / 取消", "Failed / canceled"), count: counts.failed },
          { id: "refund_related", label: l("退款相关", "Refunds"), count: counts.refund_related },
          { id: "reconciliation_issues", label: l("对账异常 / 争议", "Issues / disputes"), count: counts.reconciliation_issues },
        ]}
      />

      <form
        className="admin-toolbar"
        onSubmit={e => {
          e.preventDefault();
          setQ(searchInput.trim());
          setPage(1);
        }}
      >
        <label>
          {l("搜索单号 / 客户 / 渠道凭据", "Payment, customer or provider reference")}
          <input
            type="search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder={l("PAY-... / QW-... / QCW-... / 邮箱 / cs_...", "PAY-... / QW-... / QCW-... / email / cs_...")}
          />
        </label>
        <label>
          {l("收费类型", "Charge type")}
          <select value={purpose} onChange={e => { setPurpose(e.target.value); setPage(1); }}>
            <option value="all">{l("全部用途", "All purposes")}</option>
            <option value="inspection">{l("质检服务费", "Inspection fee")}</option>
            <option value="dispatch">{l("出库/退货运费", "Dispatch / return shipping")}</option>
            <option value="storage">{l("延期仓储费", "Extended storage")}</option>
          </select>
        </label>
        <label>
          {l("环境范围", "Environment")}
          <select value={testMode} onChange={e => { setTestMode(e.target.value); setPage(1); }}>
            <option value="all">{l("全部订单 (含测试单)", "All orders, including tests")}</option>
            <option value="production">{l("仅正式业务订单", "Production only")}</option>
            <option value="test">{l("仅测试订单", "Test orders only")}</option>
          </select>
        </label>
        <div className="actions">
          <button type="submit" className="button primary sm">{l("筛选查询", "Apply filters")}</button>
          <button
            type="button"
            className="button sm"
            onClick={() => { setSearchInput(""); setQ(""); setPurpose("all"); setTestMode("all"); setTab("all"); setPage(1); }}
          >
            {l("重置条件", "Reset")}
          </button>
        </div>
      </form>

      <Panel title={l("支付交易明细", "Payment transactions")} subtitle={d && (zh ? `当前视图共 ${d.total ?? 0} 笔记录（第 ${page} 页）` : `Records: ${d.total ?? 0} · Page ${page}`)}>
        {!d && !error && <p role="status">{l("正在加载支付流水…", "Loading payments…")}</p>}
        {d && rows.length === 0 && (
          <EmptyState
            kind={q || purpose !== "all" || tab !== "all" ? "filtered" : "empty"}
            title={q || purpose !== "all" || tab !== "all" ? l("当前筛选条件下没有支付记录", "No payments match these filters") : l("尚无支付交易记录", "No payments yet")}
            description={q || purpose !== "all" || tab !== "all"
              ? l("请尝试清空关键词、切换全部状态页签或包含测试订单范围。", "Clear your search, select all statuses or include test orders.")
              : l("客户确认报价并发起结账后，系统会自动记录每笔收费单与支付尝试。", "Charges and payment attempts appear here once a customer accepts a quote and starts checkout.")}
            onAction={() => { setSearchInput(""); setQ(""); setPurpose("all"); setTestMode("all"); setTab("all"); setPage(1); }}
            actionLabel={l("查看全部支付记录", "View all payments")}
          />
        )}
        {d && rows.length > 0 && (
          <>
            <Table
              headers={[
                l("支付单号", "Payment ID"), l("客户", "Customer"), l("关联订单 / 批次", "Order / batch"), l("收费类型", "Charge type"),
                l("金额 (USD)", "Amount (USD)"), l("支付渠道", "Payment provider"), l("支付状态", "Payment status"),
                l("退款情况", "Refund status"), l("对账状态", "Reconciliation"), l("付款/创建时间", "Paid / created"),
                l("操作", "Action"),
              ]}
              rows={rows.map(r => {
                const orders: Row[] = r.linked_orders ?? [];
                return [
                  <div key="ref" className="cell-stack">
                    <Link href={`/admin/payments/${r.id}`}>
                      <strong className="code nowrap">{r.display_ref}</strong>
                    </Link>
                    {r.is_test && <Tag tone="gray">{l("测试单", "Test")}</Tag>}
                  </div>,
                  <div key="cust" className="cell-stack">
                    {r.customer_user_id ? (
                      <Link href={`/admin/customers/${r.customer_user_id}`}>
                        <strong className="code nowrap">{r.receiving_code ?? l("查看客户", "View customer")}</strong>
                      </Link>
                    ) : <span className="muted">{l("未关联客户", "No linked customer")}</span>}
                    <small>{r.customer_email ?? r.customer_name ?? "—"}</small>
                  </div>,
                  <div key="ord" className="cell-stack">
                    {orders.length > 0
                      ? orders.map(o => <Link key={o.id} className="code nowrap" href={`/admin/orders/${o.public_no}`}>{o.public_no}</Link>)
                      : <span className="muted">{r.purpose === "dispatch" && r.dispatch_batch_id ? l("未分摊出库批次", "Unallocated dispatch batch") : l("未直接绑单", "No direct order link")}</span>}
                    {r.dispatch_batch_id && <Link className="small code" href={`/wh/dispatch/${r.dispatch_batch_id}`}>{l("批次 #", "Batch #")}{String(r.dispatch_batch_id).slice(0, 8)}</Link>}
                  </div>,
                  <div key="purp" className="cell-stack">
                    <span className="nowrap">{PURPOSE_PAIRS[r.purpose] ? l(...PURPOSE_PAIRS[r.purpose]) : r.purpose}</span>
                    {r.scope_revision_id && <small>{l("增补检测范围费用", "Additional inspection scope")}</small>}
                  </div>,
                  <Money key="amt" cents={r.amount_cents} currency={r.currency} />,
                  <div key="ch" className="cell-stack">
                    <span className="nowrap">
                      {r.is_demo_tx ? l("Stripe (模拟)", "Stripe (simulated)") : r.provider === "paypal_manual" ? l("PayPal 人工发票", "PayPal manual invoice") : String(r.provider).toUpperCase()}
                    </span>
                    <small className="code mono-wrap">
                      {r.external_invoice_no ?? r.external_transaction_id ?? (r.provider_ref ? (r.provider_ref.length > 20 ? `${r.provider_ref.slice(0, 16)}…` : r.provider_ref) : l("待外部凭据", "Awaiting reference"))}
                    </small>
                    {r.manual_state && (
                      <Tag tone={(paypalTag(r.manual_state)?.tone ?? "gray")}>{paypalTag(r.manual_state)?.label ?? r.manual_state}</Tag>
                    )}
                  </div>,
                  <BizTag key="st" dict={PAYMENT_STATE_ZH} value={r.state} />,
                  <div key="rf" className="cell-stack">
                    <BizTag dict={REFUND_STATE_ZH} value={r.refund_status} />
                    {r.refunded_cents > 0 && <small>{l("已退", "Refunded")} <Money cents={r.refunded_cents} align="left" /></small>}
                  </div>,
                  <div key="rc" className="cell-stack">
                    <BizTag dict={RECON_STATE_ZH} value={r.reconciliation_status} />
                    {r.recon_ticket_id && r.recon_ticket_no && (
                      <Link className="small code" href={`/admin/tickets/${r.recon_ticket_id}`}>{l("异常工单", "Issue ticket")} {r.recon_ticket_no}</Link>
                    )}
                  </div>,
                  <div key="tm" className="cell-stack nowrap">
                    <span>{stamp(r.paid_at ?? r.created_at, zh)}</span>
                    {r.paid_at && <small>{l("创建", "Created")} {stamp(r.created_at, zh)}</small>}
                  </div>,
                  <Link key="act" className="button sm nowrap" href={`/admin/payments/${r.id}`}>{l("支付详情 →", "Payment details →")}</Link>,
                ];
              })}
            />
            {(page > 1 || d.has_more) && (
              <div className="actions" style={{ marginTop: 12 }}>
                <button type="button" className="button sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{l("上一页", "Previous")}</button>
                <span className="small">{zh ? `第 ${page} 页` : `Page ${page}`}</span>
                <button type="button" className="button sm" disabled={!d.has_more} onClick={() => setPage(p => p + 1)}>{l("下一页", "Next")}</button>
              </div>
            )}
          </>
        )}
      </Panel>

      {paypalRows.length > 0 && <Panel
        title={zh ? `PayPal 人工开票与双人核销队列 (${paypalRows.length})` : `PayPal manual invoices and independent verification (${paypalRows.length})`}
        subtitle={l("所有待处理与历史 PayPal Manual Invoice 直接展开可见：客户申请后不可自激活，必须由财务开票录实收并由另一位财务/超管 MFA 独立核销。", "Review open and past invoices. A customer request cannot activate an order. Finance must issue the invoice and record receipt, then a different finance user or super admin must verify it with MFA.")}
      >
        {paypalRows.length === 0 ? (
          <p className="muted">{l("当前暂无 PayPal 人工开票申请。", "No PayPal invoice requests.")}</p>
        ) : (
          <Table
            headers={[
              l("关联订单 / 客户", "Order / customer"), l("应收金额", "Amount due"), l("实收 / 手续费 / 净额", "Received / fee / net"),
              l("发票号 / PayPal 交易号", "Invoice / PayPal transaction ID"),
              l("经办人与 SoD 状态", "Staff / separation of duties"), l("当前阶段", "Stage"), l("操作", "Action"),
            ]}
            rows={paypalRows.map((pr) => {
              const st = pr.manual_state==="verified"&&!pr.applied
                ? {label:l("实收已核实 · 待对账", "Payment verified · reconciliation pending"),tone:"yellow" as const}
                : paypalTag(pr.manual_state ?? pr.state) ?? { label: pr.manual_state ?? pr.state, tone: "gray" as const };
              const sameRecorder = Boolean(actor && pr.recorded_by && pr.recorded_by === actor.id);
              return [
                <div key="o" className="cell-stack">
                  <strong className="code">{pr.order_public_no ?? `PAY-${String(pr.id).slice(0, 8)}`}</strong>
                  <small>{pr.receiving_code ?? "—"} · {pr.payer_email ?? pr.customer_email ?? "—"}</small>
                </div>,
                <Money key="exp" cents={pr.expected_amount_cents ?? pr.amount_cents} currency={pr.currency} />,
                <div key="rec" className="cell-stack">
                  <span>{l("实收：", "Received: ")}{pr.received_amount_cents != null ? <Money cents={pr.received_amount_cents} currency={pr.currency} align="left" /> : "—"}</span>
                  <small>{l("净额：", "Net: ")}{pr.net_amount_cents != null ? <Money cents={pr.net_amount_cents} currency={pr.currency} align="left" /> : "—"}</small>
                  {pr.received_at&&<small>{l("到账：", "Received at: ")}{stamp(pr.received_at, zh)}</small>}
                </div>,
                <div key="ref" className="cell-stack">
                  <span className="code mono-wrap">{l("发票:", "Invoice:")} {pr.external_invoice_no ?? l("待开具", "Not issued")}</span>
                  <small className="code mono-wrap">TX: {pr.external_transaction_id ?? (pr.provider_data?.customer_reported_tx_ref ? (zh ? `客户自报 ${pr.provider_data.customer_reported_tx_ref}` : `Reported by customer: ${pr.provider_data.customer_reported_tx_ref}`) : l("待录实收", "Receipt not recorded"))}</small>
                </div>,
                <div key="sod" className="cell-stack">
                  <small>{l("开票：", "Invoiced by: ")}{pr.issued_by_name ?? "—"} {l("· 录款：", "· Recorded by: ")}{pr.recorded_by_name ?? "—"}</small>
                  <small>{l("核销：", "Verified by: ")}{pr.verified_by_name ?? (sameRecorder ? l("⚠️ 需换另一人核销", "A different reviewer is required") : l("待第二人核销", "Awaiting a second reviewer"))}</small>
                </div>,
                <Tag key="st" tone={st.tone}>{st.label}</Tag>,
                <button
                  key="sel"
                  type="button"
                  className={`button sm${selectedPaypal?.id === pr.id ? " primary" : ""}`}
                  onClick={() => setActiveManualId(pr.id)}
                >
                  {selectedPaypal?.id === pr.id ? l("处理中", "Selected") : l("打开处理台", "Open")}
                </button>,
              ];
            })}
          />
        )}

        {selectedPaypal && (
          <div key={selectedPaypal.id} className="split-grid" style={{ marginTop: 14 }}>
            <div className="panel" style={{ padding: 14 }}>
              <h3>{l("1. 开具发票 & 2. 登记实收 ·", "1. Issue invoice & 2. Record receipt ·")} {selectedPaypal.order_public_no ?? selectedPaypal.id.slice(0, 8)}</h3>
              <p className="small muted">
                {l("客户申请金额：", "Requested amount: ")}<Money cents={selectedPaypal.expected_amount_cents ?? selectedPaypal.amount_cents} currency={selectedPaypal.currency} align="left" /> {l("· 客户 PayPal 邮箱：", "· Customer PayPal email: ")}<code className="code">{selectedPaypal.payer_email ?? selectedPaypal.customer_email ?? "—"}</code>
                {selectedPaypal.provider_data?.customer_reported_tx_ref ? (zh ? ` · 客户自报交易号：${selectedPaypal.provider_data.customer_reported_tx_ref}` : ` · Customer-reported transaction: ${selectedPaypal.provider_data.customer_reported_tx_ref}`) : ""}
              </p>

              {!['succeeded','partially_refunded','refunded'].includes(selectedPaypal.state) &&
                (selectedPaypal.state!=="canceled"||selectedPaypal.external_invoice_no) && (
                <>
                  {selectedPaypal.state!=="canceled"&&<Form
                    label={l("步骤 A：记录已发送的 PayPal Invoice 编号", "A. Save the sent PayPal invoice number")}
                    idempotent
                    run={async (f, key) => {
                      setChannelNotice(undefined);
                      try {
                        await request(`/staff/finance/paypal-invoices/${selectedPaypal.id}/issue`, "POST", {
                          external_invoice_no: text(f, "external_invoice_no"),
                          ...(text(f, "invoice_url") ? { invoice_url: text(f, "invoice_url") } : {}),
                          ...(text(f, "payer_email") ? { payer_email: text(f, "payer_email") } : {}),
                          ...(text(f, "notes") ? { notes: text(f, "notes") } : {}),
                        }, key);
                        setChannelNotice({ source: "paypal", tone: "success", text: l("已记录发票号并标记为“已发发票”。", "Invoice number saved and invoice marked as sent.") });
                        reloadAll();
                      } catch (e) {
                        setChannelNotice({ source: "paypal", tone: "error", text: e instanceof Error ? e.message : l("记录发票失败", "Could not save the invoice.") });
                        throw e;
                      }
                    }}
                  >
                    <div className="filters-grid">
                      <label>
                        {l("PayPal 发票号 (如 INV2-XXXX)", "PayPal invoice number (e.g. INV2-XXXX)")}
                        <input name="external_invoice_no" required defaultValue={selectedPaypal.external_invoice_no ?? ""} placeholder="INV2-2026-0001" />
                      </label>
                      <label>
                        {l("发票链接 (可选，必须为 paypal.com HTTPS)", "Invoice URL (optional, HTTPS on paypal.com)")}
                        <input name="invoice_url" type="url" defaultValue={selectedPaypal.invoice_url ?? ""} placeholder="https://www.paypal.com/invoice/p/..." />
                      </label>
                    </div>
                  </Form>}

                  <hr className="sep" />

                  <Form
                    label={selectedPaypal.state==="canceled"?l("登记作废发票的实际到账", "Record payment on a void invoice"):l("步骤 B：登记到账实收（PayPal TX ID 与净额）", "B. Record receipt and net amount using the PayPal transaction ID")}
                    idempotent
                    run={async (f, key) => {
                      setChannelNotice(undefined);
                      try {
                        const fileEntry = f.get("proof");
                        let evidenceId: string | undefined;
                        if (fileEntry instanceof File && fileEntry.size > 0) {
                          const prior=paypalEvidenceAttempt.current;
                          evidenceId=key&&prior?.key===key?prior.mediaId:await upload(fileEntry,"attachment");
                          if(key)paypalEvidenceAttempt.current={key,mediaId:evidenceId};
                        }
                        const recCents = Math.round(Number(text(f, "received_usd")) * 100);
                        const feeCents = Math.round(Number(text(f, "fee_usd") || "0") * 100);
                        const receivedAt=new Date(text(f,"received_at")+"Z");
                        if(!Number.isFinite(receivedAt.valueOf()))throw new Error(l("请填写 PayPal 凭证上的到账时间（UTC）。", "Enter the payment time shown on the PayPal receipt in UTC."));
                        const res = await request(`/staff/finance/paypal-invoices/${selectedPaypal.id}/record-receipt`, "POST", {
                          external_transaction_id: text(f, "external_transaction_id"),
                          received_amount_cents: recCents,
                          fee_amount_cents: feeCents,
                          received_at: receivedAt.toISOString(),
                          ...(evidenceId ? { evidence_media_id: evidenceId } : {}),
                          ...(text(f, "notes") ? { notes: text(f, "notes") } : {}),
                        }, key);
                        paypalEvidenceAttempt.current=null;
                        setChannelNotice({
                          source: "paypal",
                          tone: res.manual_state === "receipt_recorded" ? "success" : "warning",
                          text: (zh ? `已录入交易 ${res.external_transaction_id}（阶段：${paypalTag(res.manual_state)?.label ?? res.manual_state}），现等待另一位财务/超管独立核销。` : `Transaction ${res.external_transaction_id} recorded (${paypalTag(res.manual_state)?.label ?? res.manual_state}). A different finance user or super admin must verify it.`),
                        });
                        reloadAll();
                      } catch (e) {
                        setChannelNotice({ source: "paypal", tone: "error", text: e instanceof Error ? e.message : l("录入实收失败", "Could not record this payment.") });
                        throw e;
                      }
                    }}
                  >
                    <div className="filters-grid">
                      <label>
                        {l("PayPal 交易号 (唯一防重)", "PayPal transaction ID (unique)")}
                        <input name="external_transaction_id" required defaultValue={selectedPaypal.external_transaction_id ?? selectedPaypal.provider_data?.customer_reported_tx_ref ?? ""} placeholder={l("例如 9AB12345CD678901E", "e.g. 9AB12345CD678901E")} />
                      </label>
                      <label>
                        {l("实收总金额 (USD)", "Gross receipt (USD)")}
                        <input name="received_usd" type="number" step="0.01" min="0.01" required defaultValue={((selectedPaypal.received_amount_cents ?? selectedPaypal.expected_amount_cents ?? selectedPaypal.amount_cents) / 100).toFixed(2)} />
                      </label>
                      <label>
                        {l("PayPal 手续费 (USD)", "PayPal fee (USD)")}
                        <input name="fee_usd" type="number" step="0.01" min="0" defaultValue={((selectedPaypal.fee_amount_cents ?? 0) / 100).toFixed(2)} />
                      </label>
                      <label>
                        {l("凭证到账时间（UTC）", "Receipt time (UTC)")}
                        <input name="received_at" type="datetime-local" step="1" required defaultValue={selectedPaypal.received_at?.slice(0,19)??""}/>
                      </label>
                    </div>
                    <label>
                      {l("上传收款截图或凭证 PDF（", "Upload a payment screenshot or PDF (")}{selectedPaypal.state==="canceled"?l("必填", "required"):l("可选", "optional")}{zh ? "）" : ")"}
                      <input type="file" name="proof" required={selectedPaypal.state==="canceled"} accept="image/jpeg,image/png,image/webp,application/pdf" />
                    </label>
                    <label>
                      {l("财务对账备注", "Reconciliation notes")}
                      <input name="notes" defaultValue={selectedPaypal.manual_notes ?? ""} placeholder={l("核实汇款人、货币与 PayPal 到账状态", "Verify the sender, currency and PayPal payment status")} />
                    </label>
                  </Form>
                </>
              )}
            </div>

            <div className="panel" style={{ padding: 14 }}>
              <h3>{l("3. 独立二次核销激活 (SoD) / 作废取消", "3. Independent verification and activation, or cancellation")}</h3>
              <p className="small muted">
                {l("服务端强制校验：", "Server rule: ")}<code>verified_by !== recorded_by</code>{l("。少付（Underpaid）严禁激活订单。", ". An underpaid order cannot be activated.")}
              </p>
              {['succeeded','partially_refunded','refunded'].includes(selectedPaypal.state) ? (
                <StatusBanner tone={selectedPaypal.applied?"success":"warning"} title={selectedPaypal.applied?l("收款已应用到收费项", "Payment applied to the charge"):l("实收已核实，等待人工对账", "Payment verified, awaiting manual reconciliation")}>
                  {l("交易号", "Transaction")} <code className="code">{selectedPaypal.external_transaction_id}</code> {l("已由独立审核人完成复核：", "verified by reviewer:")} {selectedPaypal.verified_by_name ?? l("独立审核人", "independent reviewer")}
                </StatusBanner>
              ) : selectedPaypal.state === "canceled" && !selectedPaypal.recorded_by ? (
                <StatusBanner tone="info" title={l("该发票申请已作废", "Invoice request voided")}>{l("已发发票若确认到账，可登记凭证后独立复核，转人工对账。", "If a payment arrives for an issued invoice, record the evidence for independent review and manual reconciliation.")}</StatusBanner>
              ) : (
                <>
                  {selectedPaypal.recorded_by&&<p className="small">{l("凭证到账时间（UTC）：", "Receipt time (UTC): ")}{selectedPaypal.received_at??l("缺失，请根据原凭证补录", "Missing. Enter the time shown on the receipt.")}</p>}
                  {selectedPaypal.evidence_media_id&&<a className="button sm" href={`/api/v1/media/${selectedPaypal.evidence_media_id}`} target="_blank" rel="noreferrer">{l("查看实收凭证", "View payment evidence")}</a>}
                  {actor && selectedPaypal.recorded_by === actor.id && (
                    <StatusBanner tone="warning" title={l("职责分离提醒 (SoD)", "Separate reviewers required")}>
                      {l("该笔实收由您本人（", "You recorded this payment (")}{actor.id.slice(0, 8)}{l("）录入，无法自录自核；请由另一位财务或超管账号登录验证并核销。", "). You cannot verify your own entry. A different finance user or super admin must sign in to verify it.")}
                    </StatusBanner>
                  )}
                  <div className="actions" style={{ flexWrap: "wrap", marginTop: 8 }}>
                    <Action
                      primary
                      disabled={!selectedPaypal.received_at || !selectedPaypal.recorded_by || (Boolean(actor) && selectedPaypal.recorded_by === actor?.id)}
                      run={async () => {
                        setChannelNotice(undefined);
                        const acceptOver = selectedPaypal.state!=="canceled"&&selectedPaypal.manual_state === "overpaid"
                          ? window.confirm(l("检测到实收大于应收（超付），是否明确确认接受超付并激活关联订单/发运？", "The amount received exceeds the amount due. Accept the overpayment and activate the linked order or shipment?"))
                          : false;
                        const result=await request(`/staff/finance/paypal-invoices/${selectedPaypal.id}/verify`, "POST", {
                          decision: "approve",
                          accept_overpayment: acceptOver,
                          note: "Independent finance verification passed",
                          expected_recorded_at:selectedPaypal.recorded_at,
                        });
                        setChannelNotice(result.applied
                          ? {source:"paypal",tone:"success",text:l("已复核实收并应用到收费项。", "Payment verified and applied to the charge.")}
                          : {source:"paypal",tone:"warning",text:l("实收已复核，暂未应用到收费项。请处理关联的对账工单。", "Payment verified but not applied. Review the linked reconciliation ticket.")});
                        reloadAll();
                      }}
                    >
                      {l("复核并确认实收", "Verify receipt")}
                    </Action>
                    <Action
                      disabled={!selectedPaypal.recorded_by || (Boolean(actor) && selectedPaypal.recorded_by === actor?.id)}
                      run={async () => {
                        const note = window.prompt(l("填写驳回退回原因（将清空待核实收以便重录）：", "Reason for rejection (clears the pending receipt for re-entry):"), "Transaction details mismatch");
                        if (!note) return;
                        await request(`/staff/finance/paypal-invoices/${selectedPaypal.id}/verify`, "POST", { decision: "reject", note,expected_recorded_at:selectedPaypal.recorded_at });
                        setChannelNotice({ source: "paypal", tone: "warning", text: l("已驳回该条收款登记，等待重新核对。", "Receipt rejected. A new review is required.") });
                        reloadAll();
                      }}
                    >
                      {l("核销驳回退回", "Reject receipt")}
                    </Action>
                    <Action
                      run={async () => {
                        const reason = window.prompt(l("填写取消发票原因：", "Reason for canceling the invoice:"), "Customer canceled manual invoice");
                        if (!reason) return;
                        await request(`/staff/finance/paypal-invoices/${selectedPaypal.id}/cancel`, "POST", { reason });
                        setChannelNotice({ source: "paypal", tone: "info", text: l("已作废该笔 PayPal 人工发票申请。", "PayPal invoice request voided.") });
                        reloadAll();
                      }}
                    >
                      {l("作废取消发票", "Void invoice")}
                    </Action>
                    <Link className="button sm" href={`/admin/payments/${selectedPaypal.id}`}>{l("查看完整支付详情 →", "Full payment details →")}</Link>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </Panel>}

      {disputeRows.length > 0 && (
        <Panel title={zh ? `渠道争议与拒付冻结队列 (${disputeRows.length})` : `Disputes and chargeback holds (${disputeRows.length})`} subtitle={l("涉及支付争议的订单会自动进入暂停（on_hold）并冻结关联出库批次，需在外部争议完结后人工核销解冻。", "A dispute puts orders on hold and freezes linked dispatch batches. After the provider closes the dispute, staff must review it before releasing the hold.")}>
          <Table
            headers={[
              l("争议单号", "Dispute ID"), l("关联支付", "Payment"), l("关联订单", "Order"), l("争议金额", "Disputed amount"),
              l("当前状态", "Status"), l("举证截止", "Evidence due"), l("人工处理结果", "Staff review"),
            ]}
            rows={disputeRows.map(dp => [
              <CopyId key="id" value={dp.provider_dispute_id} />,
              <Link key="p" className="code nowrap" href={`/admin/payments/${dp.payment_id}`}>{l("查看支付单 →", "View payment →")}</Link>,
              dp.public_no ? <Link key="o" className="code nowrap" href={`/admin/orders/${dp.public_no}`}>{dp.public_no}</Link> : "—",
              <Money key="a" cents={dp.amount_cents} currency={dp.currency} />,
              <Tag key="s" tone={dp.status === "resolved_by_staff" ? "green" : "red"}>{dp.status === "resolved_by_staff" ? l("已人工核销", "Resolved by staff") : dp.status}</Tag>,
              stamp(dp.evidence_due_at, zh),
              <div key="review" className="cell-stack">
                {dp.staff_decision&&<span>{dp.staff_decision==="release_freeze"?l("上次复核：解除冻结", "Last review: hold released"):l("上次复核：维持冻结", "Last review: hold maintained")} · {dp.staff_note}</span>}
                {dp.can_review?<details>
                  <summary>{l("复核争议", "Review dispute")}</summary>
                  <Form key={dp.updated_at} idempotent label={l("保存复核决定", "Save review")} run={async(f,key)=>{
                    await request(`/staff/disputes/${encodeURIComponent(dp.provider_dispute_id)}/resolve`,"POST",{
                      decision:text(f,"decision"),reason:text(f,"reason").trim(),
                    },key);
                    reloadAll();
                  }}>
                    <label>{l("复核决定", "Decision")}<select name="decision" defaultValue="" required>
                      <option value="" disabled>{l("选择复核决定", "Select a decision")}</option>
                      <option value="maintain_hold">{l("维持冻结", "Keep hold")}</option>
                      <option value="release_freeze">{l("解除冻结", "Release hold")}</option>
                    </select></label>
                    <label>{l("核验依据（必填）", "Evidence for decision (required)")}<textarea name="reason" required minLength={2} maxLength={1000}/></label>
                  </Form>
                </details>:dp.status!=="resolved_by_staff"?<small>{l("等待渠道结案后复核", "Review after the provider closes the dispute")}</small>:null}
              </div>,
            ])}
          />
        </Panel>
      )}
      <AdminUnifiedReceivablesPanel refreshVersion={billingRefreshVersion} onRefreshPayments={reloadAll} />
    </>
  );
}

export function AdminPaymentDetail({ id, demo = false }: { id: string; demo?: boolean }) {
  const { locale, zh, l } = useFinanceText();
  const { data, error, reload } = useLoad(`/staff/admin/payments/${id}`);
  const p = data?.payment;
  const cust = data?.customer;
  const charge = data?.charge;
  const quote = data?.quote;
  const refundSummary = data?.refund_summary;
  const recon = data?.reconciliation;

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/payments">{l("← 返回支付流水与对账工作台", "← Back to payments & reconciliation")}</Link>
          <h1 style={{ marginTop: 6 }}>
            {l("支付交易详情 ·", "Payment details ·")} <span className="code">{p?.display_ref ?? `#${id.slice(0, 8)}`}</span>
          </h1>
          {p && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={PAYMENT_STATE_ZH} value={p.state} />
              <BizTag dict={RECON_STATE_ZH} value={recon?.status} />
              {p.is_demo_tx && <Tag tone="yellow">{l("本地模拟结账 (QCW_DEMO)", "Local demo checkout (QCW_DEMO)")}</Tag>}
              {p.is_test && <Tag tone="gray">{l("测试订单交易", "Test order payment")}</Tag>}
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{l("刷新交易与回调状态", "Refresh payment & callbacks")}</button>
          {data?.primary_order_no && (
            <Link className="button sm primary" href={`/admin/orders/${data.primary_order_no}`}>{l("打开所属订单", "Open order")} {data.primary_order_no}</Link>
          )}
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{l("正在加载完整支付交易与对账上下文…", "Loading payment details and reconciliation context…")}</p>}

      {data && p && (
        <>
          {demo && p.is_demo_tx && (
            <StatusBanner tone="warning" title={l("模拟支付数据边界", "Demo payment scope")}>
              {l("本笔交易通过本机测试结算端点（", "This payment was confirmed via local test settlement (")}<code>demo_</code>{l("）完成确认，内部收费状态机、退款余额扣减及对账工单规则与生产一致，但未经过外部银行清算。", "); ledger state, refundable balances and reconciliation rules match production without live bank clearing.")}
            </StatusBanner>
          )}

          {recon?.notes?.length > 0 && (
            <StatusBanner tone={recon.status === "issue" || recon.status === "disputed" ? "error" : "info"} title={l("对账检查提示", "Reconciliation notice")}>
              {recon.notes.join(zh ? "；" : "; ")}
            </StatusBanner>
          )}

          {/* A. 交易概览 */}
          <Panel title={l("A. 交易概览", "A. Payment overview")}>
            <div className="metric-strip">
              <div className="metric">
                <span>{l("本次实付金额", "Amount paid")}</span>
                <strong><Money cents={p.amount_cents} currency={p.currency} align="left" /></strong>
                <small>{l("原收费单金额", "Original charge")} <Money cents={charge?.amount_cents} currency={charge?.currency} align="left" /></small>
              </div>
              <div className="metric">
                <span>{l("支付状态 / 对账状态", "Payment / reconciliation status")}</span>
                <strong style={{ fontSize: 18 }}>{PAYMENT_STATE_ZH[p.state] ? l(PAYMENT_STATE_ZH[p.state].label, PAYMENT_STATE_ZH[p.state].labelEn ?? p.state) : p.state}</strong>
                <small>{RECON_STATE_ZH[recon?.status] ? l(RECON_STATE_ZH[recon?.status].label, RECON_STATE_ZH[recon?.status].labelEn ?? String(recon?.status ?? "—")) : recon?.status}</small>
              </div>
              <div className="metric">
                <span>{l("已退 / 剩余可退余额", "Refunded / remaining refundable")}</span>
                <strong><Money cents={refundSummary?.remaining_refundable_cents ?? 0} currency={p.currency} align="left" /></strong>
                <small>{l("已成功退", "Refunded")} <Money cents={refundSummary?.refunded_succeeded_cents ?? 0} align="left" /> · {l("审批中", "Pending")} <Money cents={refundSummary?.refund_pending_cents ?? 0} align="left" /></small>
              </div>
              <div className="metric">
                <span>{l("收费用途", "Charge purpose")}</span>
                <strong style={{ fontSize: 18 }}>{PURPOSE_PAIRS[charge?.purpose] ? l(...PURPOSE_PAIRS[charge?.purpose]) : charge?.purpose}</strong>
                <small>{p.paid_at ? `${l("确认时间", "Confirmed")} ${stamp(p.paid_at, zh)}` : `${l("发起时间", "Created")} ${stamp(p.created_at, zh)}`}</small>
              </div>
            </div>
            <dl className="admin-kv-grid">
              <div className="admin-kv-item"><dt>{l("可读支付编号", "Payment reference")}</dt><dd><CopyId value={p.display_ref} short={false} /></dd></div>
              <div className="admin-kv-item"><dt>{l("支付渠道", "Provider")}</dt><dd>{p.is_demo_tx ? l("Stripe (Demo 模拟)", "Stripe (Demo simulated)") : `Stripe (${p.checkout_mode ?? "live/test"})`}</dd></div>
              <div className="admin-kv-item"><dt>{l("币种", "Currency")}</dt><dd>{p.currency}</dd></div>
              <div className="admin-kv-item"><dt>{l("发起创建时间", "Created at")}</dt><dd>{stamp(p.created_at, zh)}</dd></div>
              <div className="admin-kv-item"><dt>{l("到账确认时间", "Confirmed at")}</dt><dd>{p.paid_at ? stamp(p.paid_at, zh) : l("尚未收到到账确认", "Awaiting confirmation")}</dd></div>
              <div className="admin-kv-item"><dt>{l("最近状态更新", "Last updated")}</dt><dd>{stamp(p.updated_at, zh)}</dd></div>
            </dl>
          </Panel>

          {/* B. 客户、订单与收费明细 */}
          <Panel title={l("B. 客户、关联订单、原始报价与收费项目", "B. Customer, linked orders, quote & charge")}>
            <div className="ops-columns">
              <div>
                <h3 style={{ marginTop: 0 }}>{l("付款客户资料", "Customer profile")}</h3>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item">
                    <dt>{l("专属收件码", "Receiving code")}</dt>
                    <dd>{cust?.user_id ? <Link className="code" href={`/admin/customers/${cust.user_id}`}>{cust.receiving_code ?? l("查看客户档案", "View profile")}</Link> : "—"}</dd>
                  </div>
                  <div className="admin-kv-item"><dt>{l("客户账号状态", "Account status")}</dt><dd><BizTag dict={USER_STATUS_ZH} value={cust?.status} /></dd></div>
                  <div className="admin-kv-item"><dt>{l("客户邮箱 / 名称", "Email / name")}</dt><dd>{cust?.email ?? cust?.display_name ?? "—"}</dd></div>
                  <div className="admin-kv-item"><dt>{l("客户组织 ID", "Organization ID")}</dt><dd><CopyId value={cust?.org_id} /></dd></div>
                </dl>
              </div>
              <div>
                <h3 style={{ marginTop: 0 }}>{l("关联报价与收费项目快照", "Linked quote & charge snapshot")}</h3>
                {quote ? (
                  <dl className="admin-kv-grid">
                    <div className="admin-kv-item"><dt>{l("报价版本 / 金额", "Quote version / amount")}</dt><dd>v{quote.revision ?? 1} · <Money cents={quote.amount_cents} currency={p.currency} align="left" /></dd></div>
                    <div className="admin-kv-item"><dt>{l("客户确认报价时间", "Accepted at")}</dt><dd>{quote.accepted_at ? stamp(quote.accepted_at, zh) : l("尚未确认", "Not yet accepted")}</dd></div>
                    <div className="admin-kv-item"><dt>{l("报价有效期", "Expires at")}</dt><dd>{stamp(quote.expires_at, zh)}</dd></div>
                    <div className="admin-kv-item">
                      <dt>{l("收费入账绑定", "Charge binding")}</dt>
                      <dd>{charge?.is_applied_payment ? <Tag tone="green">{l("当前交易已入账抵扣本收费单", "Applied to this charge")}</Tag> : charge?.voided_at ? <Tag tone="red">{l("收费单已作废", "Charge voided")}</Tag> : <Tag tone="yellow">{l("尚未绑定生效入账", "Not yet applied")}</Tag>}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">{l("当前收费项目未绑定历史报价版本（人工直接建账或无需单独确认）。", "No quote snapshot bound to this charge (manual invoice or no separate confirmation required).")}</p>
                )}
              </div>
            </div>
            <h3 style={{ marginTop: 8 }}>{l("关联订单", "Linked orders")} ({(data.orders ?? []).length})</h3>
            <Table
              headers={[l("订单号", "Order #"), l("订单阶段", "Stage"), l("服务类型", "Service"), l("样件数", "Units"), l("订单总额", "Order total"), l("订单付款时间", "Paid at")]}
              rows={(data.orders ?? []).map((o: Row) => [
                <Link key="no" className="code nowrap" href={`/admin/orders/${o.public_no}`}>{o.public_no}</Link>,
                <BizTag key="st" dict={ORDER_STATE_ZH} value={o.state} />,
                <span key="svc">{o.service_title ?? (SERVICE_CODE_PAIRS[o.service_code] ? l(...SERVICE_CODE_PAIRS[o.service_code]) : (o.service_code ?? "—"))}</span>,
                <span key="cnt" className="nowrap">{o.sample_count ?? 0} {l("件", "pcs")}</span>,
                <Money key="pr" cents={o.price_cents} />,
                <span key="pt" className="nowrap">{stamp(o.paid_at, zh)}</span>,
              ])}
              empty={l("该笔收费未直接绑定单个质检订单（如独立仓储/合并出库批次收费，可查看下方分摊记录）。", "This charge is not tied to a single inspection order (see allocation breakdown below).")}
            />
          </Panel>

          {/* C. 支付渠道与回调技术信息 */}
          <Panel title={l("C. 支付渠道对象与 Webhook 回调记录", "C. Provider objects & webhook events")} subtitle={l("保留完整底层技术标识供客服与财务对账排障使用，支持一键复制。", "Preserves provider technical identifiers for support & finance reconciliation.")}>
            <dl className="admin-kv-grid" style={{ marginBottom: 14 }}>
              <div className="admin-kv-item"><dt>{l("支付记录 UUID", "Payment UUID")}</dt><dd><CopyId value={p.id} /></dd></div>
              <div className="admin-kv-item"><dt>{l("收费项目 UUID", "Charge UUID")}</dt><dd><CopyId value={charge?.id} /></dd></div>
              <div className="admin-kv-item"><dt>{l("渠道会话 / 凭据 (provider_ref)", "Provider ref")}</dt><dd><CopyId value={p.provider_ref} short={false} /></dd></div>
              <div className="admin-kv-item"><dt>PaymentIntent ID</dt><dd><CopyId value={p.payment_intent} short={false} /></dd></div>
              <div className="admin-kv-item"><dt>{l("幂等键 (Idempotency Key)", "Idempotency Key")}</dt><dd><CopyId value={p.idempotency_key} /></dd></div>
            </dl>
            <Table
              headers={[l("回调事件 ID", "Event ID"), l("事件类型", "Event type"), l("渠道付款状态", "Provider status"), l("接收时间", "Received at"), l("处理完成时间", "Processed at")]}
              rows={(data.provider_events ?? []).map((ev: Row) => [
                <CopyId key="id" value={ev.event_id} short={false} />,
                <span className="code">{ev.type}</span>,
                ev.payment_status || ev.object_status || "—",
                stamp(ev.received_at, zh),
                ev.processed_at ? stamp(ev.processed_at, zh) : <Tag tone="yellow">{l("待处理", "Pending")}</Tag>,
              ])}
              empty={p.is_demo_tx ? l("本笔为本地模拟结算（demo_），未经过外部 Stripe Webhook。", "Simulated local settlement (demo_); no external Stripe webhook.") : l("暂未检索到匹配的 Stripe Webhook 事件记录。", "No matching Stripe webhook events found.")}
            />
          </Panel>

          {/* D. 退款明细 */}
          <Panel
            title={`${l("D. 退款明细与余额核对", "D. Refunds & balance check")} (${(data.refunds ?? []).length})`}
            badge={refundSummary?.remaining_refundable_cents > 0 && data.primary_order_no ? (
              <Link className="button sm" href={`/admin/orders/${data.primary_order_no}#tab-billing`}>{l("前往所属订单发起退款申请 →", "Request refund on order →")}</Link>
            ) : undefined}
          >
            <Table
              headers={[l("退款单号", "Refund #"), l("申请来源", "Source"), l("申请金额", "Amount"), l("审批状态", "Status"), l("申请原因", "Reason"), l("申请人 / 审批人", "Requester / Approver"), l("渠道退款凭据", "Provider ref"), l("发起时间", "Requested at"), l("操作", "Action")]}
              rows={(data.refunds ?? []).map((rf: Row) => [
                <Link key="r" className="code nowrap" href={`/admin/refunds/${rf.id}`}>{rf.display_ref}</Link>,
                rf.source === "provider_dashboard" ? l("渠道后台发起", "Provider dashboard") : l("平台内部申请", "Platform request"),
                <Money key="amt" cents={rf.amount_cents} currency={p.currency} />,
                <BizTag key="st" dict={REFUND_STATE_ZH} value={rf.state} />,
                rf.reason,
                <span>{rf.requested_by_name ?? "—"} / {rf.approved_by_name ?? l("待审批", "Pending")}</span>,
                <CopyId key="pr" value={rf.provider_ref} />,
                <span key="dt" className="nowrap">{stamp(rf.created_at, zh)}</span>,
                <Link key="go" className="button sm nowrap" href={`/admin/refunds/${rf.id}`}>{l("审批详情 →", "Review →")}</Link>,
              ])}
              empty={l("该笔支付名下尚未发生任何退款申请或退款执行记录。", "No refund requests or executions recorded for this payment.")}
            />
          </Panel>

          {/* E. 财务对账 */}
          <Panel title={l("E. 内部账本分摊、渠道结算与异常工单", "E. Ledger allocations, provider settlement & tickets")}>
            <div className="ops-columns">
              <div>
                <h3 style={{ marginTop: 0 }}>{l("收费分摊明细", "Charge allocations")} ({(recon?.allocations ?? []).length})</h3>
                <Table
                  headers={[l("关联订单", "Order"), l("订单状态", "Order status"), l("分摊金额", "Allocated amount")]}
                  rows={(recon?.allocations ?? []).map((a: Row) => [
                    <Link key="o" className="code" href={`/admin/orders/${a.public_no}`}>{a.public_no}</Link>,
                    <BizTag key="s" dict={ORDER_STATE_ZH} value={a.order_state} />,
                    <Money key="m" cents={a.amount_cents} currency={p.currency} />,
                  ])}
                  empty={charge?.purpose === "inspection" ? l("单笔质检收费直接归属原质检订单。", "Inspection charge belongs directly to the original order.") : l("暂无跨单分摊记录（多笔合批出库分摊将在结算分账时写入）。", "No cross-order allocations recorded yet.")}
                />
                {recon?.settlement ? (
                  <dl className="admin-kv-grid" style={{ marginTop: 12 }}>
                    <div className="admin-kv-item"><dt>{l("渠道结算毛额", "Gross settlement")}</dt><dd>{formatBalanceAmount(recon.settlement.gross_minor,recon.settlement.currency.toUpperCase(),locale)}</dd></div>
                    <div className="admin-kv-item"><dt>{l("渠道手续费", "Provider fee")}</dt><dd>{formatBalanceAmount(recon.settlement.fee_minor,recon.settlement.currency.toUpperCase(),locale)}</dd></div>
                    <div className="admin-kv-item"><dt>{p.provider==="stripe"?l("Stripe 余额净额", "Stripe net balance"):l("渠道净结算金额", "Net settlement")}</dt><dd>{formatBalanceAmount(recon.settlement.net_minor,recon.settlement.currency.toUpperCase(),locale)}</dd></div>
                    <div className="admin-kv-item"><dt>{p.provider==="stripe"?l("Stripe 余额可用时间", "Stripe available on"):l("凭证到账时间", "Settled at")}</dt>
                      <dd>{recon.settlement.settled_at?stamp(recon.settlement.settled_at,zh):l("等待渠道余额可用", "Awaiting settlement availability")}</dd>
                    </div>
                    {recon.settlement.exchange_rate&&<div className="admin-kv-item"><dt>{l("渠道汇兑率", "Exchange rate")}</dt>
                      <dd>{recon.settlement.exchange_rate} <small>{l("（渠道最小货币单位）", "(provider minor units)")}</small></dd>
                    </div>}
                    <div className="admin-kv-item"><dt>{l("渠道流水编号", "Provider transaction ID")}</dt><dd><CopyId value={recon.settlement.provider_transaction_id}/></dd></div>
                  </dl>
                ) : (
                  <p className="muted" style={{ marginTop: 10 }}>{recon?.settlement_job?.last_error?
                    l("结算同步异常，等待管理员重试。", "Settlement sync error; awaiting retry."):
                    p.provider==="stripe"&&["succeeded","partially_refunded","refunded"].includes(p.state)&&!p.is_demo_tx?
                    l("等待 Stripe 提供可核对的结算流水。", "Awaiting Stripe balance transaction settlement."):l("暂无渠道结算流水。", "No provider settlement transaction.")}</p>
                )}
              </div>
              <div>
                <h3 style={{ marginTop: 0 }}>{l("关联对账异常工单与争议", "Linked reconciliation tickets & disputes")} ({(recon?.related_tickets ?? []).length})</h3>
                <Table
                  headers={[l("工单号", "Ticket #"), l("分类", "Category"), l("状态", "Status"), l("摘要", "Subject"), l("关联订单", "Order")]}
                  rows={(recon?.related_tickets ?? []).map((k: Row) => [
                    <Link key="id" className="code nowrap" href={`/admin/tickets/${k.id}`}>{k.public_no}</Link>,
                    l("财务/退款", "Finance / Refund"),
                    <Tag key="st">{k.state}</Tag>,
                    k.subject,
                    k.order_no ? <Link key="o" className="code" href={`/admin/orders/${k.order_no}`}>{k.order_no}</Link> : "—",
                  ])}
                  empty={l("当前未产生对账异常工单。", "No reconciliation exception tickets.")}
                />
              </div>
            </div>
          </Panel>

          {/* F. 交易事件时间线 */}
          <Panel title={l("F. 真实交易事件时间线", "F. Payment event timeline")}>
            {(data.timeline ?? []).length === 0 ? <Empty>{l("暂无事件时间线记录。", "No timeline events recorded.")}</Empty> : (
              <ol className="timeline">
                {(data.timeline as Row[]).map((ev, idx) => (
                  <li key={idx}>
                    <div className="row" style={{ gap: 8 }}>
                      <strong>{ev.title}</strong>
                      <small className="muted">{ev.source} · {stamp(ev.at, zh)}</small>
                    </div>
                    <p style={{ margin: "2px 0 0" }}>{ev.detail}</p>
                  </li>
                ))}
              </ol>
            )}
          </Panel>
        </>
      )}
    </>
  );
}

export function AdminRefundsWorkbench() {
  const { zh, l } = useFinanceText();
  const [state, setState] = useState("all");
  const [q, setQ] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [page, setPage] = useState(1);

  const params = new URLSearchParams({ state, page: String(page), limit: "25" });
  if (q) params.set("q", q);
  const { data: d, error, reload } = useFinanceRead("/staff/admin/refunds?" + params.toString(), l("退款队列", "Refund requests"));
  const counts = d?.counts ?? {};
  const summary = d?.summary ?? {};
  const rows: Row[] = d?.rows ?? [];

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{l("退款审批与执行工作台", "Refund approvals and processing")}</h1>
          <p className="muted">{l("每笔退款申请必须进入完整详情工作台核对客户、原始订单、报告交付状态、剩余可退余额及职责分离要求后，方可由独立复核人批准或驳回。", "Open each request to check the customer, original order, report delivery, refundable balance and separation of duties. Only an independent reviewer can approve or reject a refund.")}</p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{l("刷新队列", "Refresh queue")}</button>
        </div>
      </div>

      <FinanceSubNav active="refunds" />

      {error && <ErrorBlock error={error} />}

      {d && (
        <div className="metric-strip" aria-label={l("退款审批概览", "Refund summary")}>
          <div className="metric">
            <span>{l("待独立审批笔数", "Awaiting independent approval")}</span>
            <strong>{summary.pending_count ?? 0}</strong>
            <small>{l("需 super_admin + 近 15 分钟 MFA 确认", "Requires a super admin with MFA verified in the last 15 minutes")}</small>
          </div>
          <div className="metric">
            <span>{l("待审申请金额合计", "Amount awaiting approval")}</span>
            <strong><Money cents={summary.requested_cents ?? 0} align="left" /></strong>
            <small>{l("批准后才触发后台原路退款作业", "Refunds to the original payment method are queued only after approval")}</small>
          </div>
          <div className="metric">
            <span>{l("已执行成功退款总额", "Completed refunds")}</span>
            <strong><Money cents={summary.succeeded_cents ?? 0} align="left" /></strong>
            <small>{l("已原路结算并同步客户账单", "Settled to the original payment method and reflected on the customer statement")}</small>
          </div>
          <div className="metric">
            <span>{l("驳回 / 执行失败", "Rejected / failed")}</span>
            <strong>{(counts.rejected ?? 0) + (counts.failed ?? 0)}</strong>
            <small>{zh ? `驳回 ${counts.rejected ?? 0} 笔 · 失败 ${counts.failed ?? 0} 笔` : `Rejected: ${counts.rejected ?? 0} · Failed: ${counts.failed ?? 0}`}</small>
          </div>
        </div>
      )}

      <AdminTabs
        active={state}
        onChange={next => { setState(next); setPage(1); }}
        tabs={[
          { id: "all", label: l("全部退款", "All refunds"), count: counts.all },
          { id: "requested", label: l("待独立审批", "Awaiting approval"), count: counts.requested },
          { id: "approved", label: l("已批待渠道退款", "Approved, awaiting provider"), count: counts.approved },
          { id: "succeeded", label: l("退款已成功", "Refunded"), count: counts.succeeded },
          { id: "rejected", label: l("已驳回", "Rejected"), count: counts.rejected },
          { id: "failed", label: l("渠道失败", "Provider failed"), count: counts.failed },
        ]}
      />

      <form
        className="admin-toolbar"
        onSubmit={e => {
          e.preventDefault();
          setQ(searchInput.trim());
          setPage(1);
        }}
      >
        <label>
          {l("检索退款号 / 订单号 / 客户 / 原因", "Refund, order, customer or reason")}
          <input
            type="search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder={l("RFD-... / QW-... / QCW-... / 邮箱 / 退款原因", "RFD-... / QW-... / QCW-... / email / reason")}
          />
        </label>
        <div className="actions">
          <button type="submit" className="button primary sm">{l("查询退款", "Search refunds")}</button>
          <button type="button" className="button sm" onClick={() => { setSearchInput(""); setQ(""); setState("all"); setPage(1); }}>{l("重置", "Reset")}</button>
        </div>
      </form>

      <Panel title={l("退款申请及处理列表", "Refund requests and processing")} subtitle={l("安全门禁：列表仅展示完整上下文并引导进入决策工作台，禁止未核对订单与余额的盲目快捷审批。", "Review the order and refundable balance in the request details before making a decision. Refunds cannot be approved from this list.")}>
        {!d && !error && <p role="status">{l("正在加载退款队列…", "Loading refund requests…")}</p>}
        {d && rows.length === 0 && (
          <EmptyState
            kind={q || state !== "all" ? "filtered" : "empty"}
            title={q || state !== "all" ? l("当前筛选条件下没有退款记录", "No refunds match these filters") : l("当前没有待处理的退款申请", "No pending refund requests")}
            description={q || state !== "all" ? l("尝试切换为全部状态或清除搜索关键词。", "Select all statuses or clear your search.") : l("需发起退款时，可前往对应订单详情的「报价与账本」区块依据服务阶段发起申请。", "To request a refund, open the order’s quote and ledger section and check the current service stage.")}
            onAction={() => { setSearchInput(""); setQ(""); setState("all"); setPage(1); }}
            actionLabel={l("查看全部退款", "View all refunds")}
          />
        )}
        {d && rows.length > 0 && (
          <Table
            headers={[
              l("退款单号", "Refund ID"), l("客户", "Customer"), l("原订单", "Original order"), l("原收费 / 实付", "Charge / paid"),
              l("申请退款金额", "Refund requested"), l("当前可退余额", "Refundable balance"), l("原因摘要", "Reason"),
              l("审批状态", "Approval status"), l("渠道执行", "Provider status"), l("申请人 / 审批人", "Requester / reviewer"),
              l("申请时间", "Requested at"), l("决策入口", "Action"),
            ]}
            rows={rows.map(r => {
              const orders: Row[] = r.linked_orders ?? [];
              return [
                <div key="id" className="cell-stack">
                  <Link href={`/admin/refunds/${r.id}`}><strong className="code nowrap">{r.display_ref}</strong></Link>
                  <small>{r.source === "provider_dashboard" ? l("渠道后台", "Provider dashboard") : l("平台申请", "Platform request")}</small>
                </div>,
                <div key="c" className="cell-stack">
                  {r.customer_user_id ? <Link className="code nowrap" href={`/admin/customers/${r.customer_user_id}`}>{r.receiving_code ?? l("客户档案", "Customer profile")}</Link> : "—"}
                  <small>{r.customer_email ?? r.customer_name ?? "—"}</small>
                </div>,
                <div key="o" className="cell-stack">
                  {orders.length > 0 ? orders.map(o => <Link key={o.id} className="code nowrap" href={`/admin/orders/${o.public_no}`}>{o.public_no}</Link>) : "—"}
                </div>,
                <div key="chg" className="cell-stack">
                  <span className="nowrap">{PURPOSE_PAIRS[r.purpose] ? l(...PURPOSE_PAIRS[r.purpose]) : r.purpose}</span>
                  <small>{l("实付", "Paid")} <Money cents={r.payment_amount_cents} currency={r.currency} align="left" /></small>
                </div>,
                <Money key="amt" cents={r.amount_cents} currency={r.currency} />,
                <Money key="rem" cents={r.remaining_refundable_cents} currency={r.currency} />,
                <span key="rsn" title={r.reason}>{r.reason.length > 40 ? `${r.reason.slice(0, 40)}…` : r.reason}</span>,
                <BizTag key="st" dict={REFUND_STATE_ZH} value={r.state} />,
                <span key="ch" className="nowrap">
                  {r.channel_status === "settled" ? l("渠道已退款", "Refunded by provider") : r.channel_status === "queued" ? l("待后台下发", "Queued for submission") : r.channel_status === "failed" ? l("渠道执行失败", "Provider failed") : r.channel_status === "cancelled" ? l("未发送渠道", "Not sent to provider") : l("等待审批通过", "Awaiting approval")}
                </span>,
                <div key="actr" className="cell-stack">
                  <span>{l("申：", "Requested by: ")}{r.requested_by_name ?? "—"}</span>
                  <small>{l("审：", "Reviewed by: ")}{r.approved_by_name ?? (r.state === "requested" ? l("待独立复核", "Awaiting independent review") : "—")}</small>
                </div>,
                <span key="tm" className="nowrap">{stamp(r.created_at, zh)}</span>,
                <Link key="go" className={`button sm nowrap${r.state === "requested" ? " primary" : ""}`} href={`/admin/refunds/${r.id}`}>
                  {r.state === "requested" ? l("核对与审批", "Review request") : l("查看详情", "View details")}
                </Link>,
              ];
            })}
          />
        )}
      </Panel>
      <AdminUnifiedReceivablesPanel />
    </>
  );
}

export function AdminRefundDetail({ id, demo = false, actor: _actor }: { id: string; demo?: boolean; actor?: Actor }) {
  const { locale, zh, l } = useFinanceText();
  const { data, error, reload } = useLoad(`/staff/admin/refunds/${id}`);
  const [notice, setNotice] = useState("");
  const [reauthNeeded, setReauthNeeded] = useState(false);

  const rf = data?.refund;
  const cust = data?.customer;
  const p = data?.payment;
  const funds = data?.funds_check;
  const oc = data?.order_context;
  const ctrl = data?.decision_controls;

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/refunds">{l("← 返回退款审批列表", "← Back to refund approvals")}</Link>
          <h1 style={{ marginTop: 6 }}>
            {l("退款审批决策台 ·", "Refund decision desk ·")} <span className="code">{rf?.display_ref ?? `#${id.slice(0, 8)}`}</span>
          </h1>
          {rf && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={REFUND_STATE_ZH} value={rf.state} />
              <span className="code">{l("申请金额：", "Requested: ")}<Money cents={rf.amount_cents} currency={rf.currency} align="left" /></span>
              {p && <Link className="button sm" href={`/admin/payments/${p.id}`}>{l("查看原支付单", "View payment")} {p.display_ref}</Link>}
              {oc?.public_no && <Link className="button sm" href={`/admin/orders/${oc.public_no}`}>{l("查看原订单", "View order")} {oc.public_no}</Link>}
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{l("刷新审批状态", "Refresh status")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{l("正在加载退款完整上下文与资金余额…", "Loading refund context and refundable balance…")}</p>}

      {data && rf && (
        <>
          <StatusBanner tone="info" title={l("退款与执行语义区分", "Approval vs provider execution")}>
            {l("流程链条：", "Workflow: ")}<strong>{l("提交退款申请 → 独立审批通过/驳回 → 后台任务异步调用原路退款 → 渠道确认成功 → 原支付单与客户账单更新", "Request submitted → Independent decision → Background provider refund → Provider confirmed → Payment & statement updated")}</strong>{l("。批准申请成功（", ". Approving (")}<code>202 Accepted</code>{l("）仅完成审核授权，若渠道或后台队列暂未执行，列表与本页会明确区分「已批待渠道退款」与「退款已成功」。", ") records authorization only; pending provider execution stays separated from settled refunds.")}
          </StatusBanner>

          {notice && <StatusBanner tone="success" title={l("操作已提交", "Action submitted")}>{notice}</StatusBanner>}
          {reauthNeeded && (
            <StatusBanner tone="warning" title={l("需要高风险操作二次验证", "Recent staff MFA required")}>
              {l("退款审批与驳回属于敏感资金操作，要求管理员最近 15 分钟内完成员工身份校验。", "Approving or rejecting refunds requires staff MFA verified within the last 15 minutes.")}{" "}
              <Link href={`/staff/login?next=${encodeURIComponent(`/admin/refunds/${id}`)}`}>{l("立即重新验证员工身份 →", "Re-verify identity now →")}</Link>
            </StatusBanner>
          )}

          <div className="admin-split-detail">
            <div className="admin-detail-main">
              <Panel title={l("1. 客户资料与原始订单履约上下文", "1. Customer & original order context")}>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item">
                    <dt>{l("客户专属收件码", "Receiving code")}</dt>
                    <dd>{cust?.user_id ? <Link className="code" href={`/admin/customers/${cust.user_id}`}>{cust.receiving_code ?? l("客户详情", "Customer profile")}</Link> : "—"}</dd>
                  </div>
                  <div className="admin-kv-item"><dt>{l("客户邮箱", "Customer email")}</dt><dd>{cust?.email ?? cust?.display_name ?? "—"}</dd></div>
                  <div className="admin-kv-item"><dt>{l("原收费项目", "Charge purpose")}</dt><dd>{PURPOSE_PAIRS[data.charge?.purpose] ? l(...PURPOSE_PAIRS[data.charge?.purpose]) : data.charge?.purpose}</dd></div>
                  <div className="admin-kv-item"><dt>{l("原支付时间", "Payment created")}</dt><dd>{p?.created_at ? stamp(p.created_at, zh) : "—"}</dd></div>
                </dl>

                {oc ? (
                  <div style={{ marginTop: 14 }}>
                    <dl className="admin-kv-grid">
                      <div className="admin-kv-item"><dt>{l("原始订单", "Original order")}</dt><dd><Link className="code" href={`/admin/orders/${oc.public_no}`}>{oc.public_no}</Link></dd></div>
                      <div className="admin-kv-item"><dt>{l("当前订单阶段", "Order stage")}</dt><dd><BizTag dict={ORDER_STATE_ZH} value={oc.state} /></dd></div>
                      <div className="admin-kv-item"><dt>{l("购买服务与委托件数", "Service & units")}</dt><dd>{oc.service_title ?? (SERVICE_CODE_PAIRS[oc.service_code] ? l(...SERVICE_CODE_PAIRS[oc.service_code]) : oc.service_code)} · {oc.expected_units ?? 0} {l("件", "pcs")}</dd></div>
                      <div className="admin-kv-item">
                        <dt>{l("质检报告交付状态", "Report release status")}</dt>
                        <dd>{oc.report_version ? <Tag tone="green">{l("正式报告", "Published report")} v{oc.report_version} ({stamp(oc.report_published_at, zh)})</Tag> : <Tag tone="yellow">{l("正式报告尚未发布", "Report not yet published")}</Tag>}</dd>
                      </div>
                    </dl>
                    {oc.refund_stage && (
                      <div className="notice" style={{ marginTop: 12 }}>
                        <strong>{l("系统阶段退费规则参考：", "Stage refund policy reference: ")}</strong> {oc.refund_stage.policy_summary ?? oc.refund_stage.stage}{l("（标准退费比例 ", " (standard rate ")}{oc.refund_stage.refund_rate_pct ?? 0}%{l("，参考建议金额 ", ", suggested refund ")}<Money cents={oc.refund_stage.recommended_refund_cents} align="left" />{zh ? "）" : ")"}
                      </div>
                    )}
                    {(oc.related_tickets ?? []).length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <strong className="small">{l("关联客服工单与纠纷：", "Related support cases & disputes:")}</strong>
                        <Table
                          headers={[l("工单号", "Case #"), l("分类", "Category"), l("状态", "Status"), l("摘要", "Subject")]}
                          rows={oc.related_tickets.map((k: Row) => [
                            <Link key="id" className="code" href={`/admin/tickets/${k.id}`}>{k.public_no}</Link>,
                            k.category,
                            <Tag key="st">{k.state}</Tag>,
                            k.subject,
                          ])}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="muted" style={{ marginTop: 12 }}>{l("该笔付款为出库批次或跨单收费（可点击上方原支付单查看分摊明细）。", "Dispatch batch or multi-order payment (open the payment link above to view allocations).")}</p>
                )}
              </Panel>

              <Panel title={l("2. 退款申请内容与同笔支付历史退款记录", "2. Refund request & payment refund history")}>
                <dl className="admin-kv-grid" style={{ marginBottom: 14 }}>
                  <div className="admin-kv-item"><dt>{l("退款单完整 UUID", "Refund UUID")}</dt><dd><CopyId value={rf.id} /></dd></div>
                  <div className="admin-kv-item"><dt>{l("申请发起人", "Requested by")}</dt><dd>{rf.requested_by_name}</dd></div>
                  <div className="admin-kv-item"><dt>{l("申请时间", "Requested at")}</dt><dd>{stamp(rf.created_at, zh)}</dd></div>
                  <div className="admin-kv-item"><dt>{l("乐观锁版本", "Revision")}</dt><dd>v{rf.revision}</dd></div>
                  <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}><dt>{l("申请退款原因与依据", "Reason & basis")}</dt><dd>{rf.reason}</dd></div>
                  {rf.provider_ref && <div className="admin-kv-item"><dt>{l("渠道退款凭据", "Provider reference")}</dt><dd><CopyId value={rf.provider_ref} short={false} /></dd></div>}
                </dl>

                <h3>{l("同笔支付下的全部历史退款事件", "All refund events on this payment")} ({(data.history ?? []).length})</h3>
                <Table
                  headers={[l("退款单号", "Refund #"), l("申请金额", "Amount"), l("状态", "Status"), l("原因", "Reason"), l("申请人 / 审批人", "Requester / Approver"), l("时间", "Time")]}
                  rows={(data.history ?? []).map((h: Row) => [
                    h.id === rf.id ? <strong key="c" className="code">{h.display_ref} ({l("当前", "Current")})</strong> : <Link key="c" className="code" href={`/admin/refunds/${h.id}`}>{h.display_ref}</Link>,
                    <Money key="a" cents={h.amount_cents} currency={rf.currency} />,
                    <BizTag key="s" dict={REFUND_STATE_ZH} value={h.state} />,
                    h.reason,
                    `${h.requested_by_name ?? "—"} / ${h.approved_by_name ?? "—"}`,
                    stamp(h.created_at, zh),
                  ])}
                />
              </Panel>

              <Panel title={l("3. 退款审批与执行审计记录", "3. Refund approval & execution audit log")}>
                <Table
                  headers={[l("时间", "Time"), l("操作人", "Actor"), l("业务动作", "Action"), l("审批理由 / 详情", "Rationale / Details")]}
                  rows={(data.audit_events ?? []).map((a: Row) => [
                    stamp(a.at, zh),
                    a.actor_name ?? (a.actor_type === "system" ? l("后台系统作业", "Background worker") : l("员工", "Staff")),
                    auditActionLabel(a.action, locale),
                    a.after?.reason ?? a.after?.provider_ref ?? "—",
                  ])}
                  empty={l("暂无该退款单后续审批或执行审计日志。", "No approval or execution audit entries yet.")}
                />
              </Panel>
            </div>

            <div className="admin-detail-side">
              <Panel title={l("资金可退余额核对", "Refundable balance check")}>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item"><dt>{l("原收费单金额", "Original charge")}</dt><dd><Money cents={funds.original_charge_cents} currency={rf.currency} align="left" /></dd></div>
                  <div className="admin-kv-item"><dt>{l("客户实付金额", "Customer paid")}</dt><dd><Money cents={funds.paid_cents} currency={rf.currency} align="left" /></dd></div>
                  <div className="admin-kv-item"><dt>{l("已成功退款累计", "Settled refunds")}</dt><dd><Money cents={funds.succeeded_refunds_cents} currency={rf.currency} align="left" /></dd></div>
                  <div className="admin-kv-item"><dt>{l("已批待执行退款", "Approved pending")}</dt><dd><Money cents={funds.approved_pending_cents} currency={rf.currency} align="left" /></dd></div>
                  <div className="admin-kv-item"><dt>{l("当前可退余额上限", "Remaining refundable")}</dt><dd><Money cents={funds.remaining_refundable_cents} currency={rf.currency} align="left" /></dd></div>
                  <div className="admin-kv-item"><dt>{l("本次申请退款金额", "This request")}</dt><dd><strong style={{ color: "#1d4ed8" }}><Money cents={funds.requested_cents} currency={rf.currency} align="left" /></strong></dd></div>
                  {rf.state === "requested" && (
                    <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}>
                      <dt>{l("批准后剩余余额", "Balance after approval")}</dt>
                      <dd>
                        {funds.amount_within_balance
                          ? <span className="ok"><Money cents={funds.post_approval_remaining_cents} currency={rf.currency} align="left" />{l("（未超可退上限）", " (within limit)")}</span>
                          : <span className="danger">{l("超出余额上限，服务端将拒绝批准", "Exceeds limit; server will reject")}</span>}
                      </dd>
                    </div>
                  )}
                </dl>
              </Panel>

              <Panel title={l("独立审批与风控决策", "Independent review & SoD decision")} subtitle={l("严格执行服务端 SoD 职责分离（申请人 ≠ 审批人）、乐观锁版本校验及 15 分钟 MFA 认证。", "Enforces requester ≠ reviewer SoD, optimistic revision lock, and 15-minute staff MFA.")}>
                {ctrl?.block_reasons?.length > 0 && (
                  <StatusBanner tone={rf.state === "requested" ? "warning" : "info"} title={l("当前不可审批原因", "Blocked reasons")}>
                    {ctrl.block_reasons.join(zh ? "；" : "; ")}
                  </StatusBanner>
                )}

                {ctrl?.can_decide && (
                  <>
                    <Form
                      label={l("批准退款并提交后台原路退款", "Approve and queue provider refund")}
                      idempotent
                      run={async (f, key) => {
                        if (!window.confirm(zh
                          ? `确认独立批准 ${rf.display_ref}（$${(rf.amount_cents / 100).toFixed(2)}）并触发原路退款？`
                          : `Approve ${rf.display_ref} ($${(rf.amount_cents / 100).toFixed(2)}) and trigger refund to original payment method?`)) return;
                        try {
                          const reason = text(f, "reason");
                          await request(`/staff/admin/refunds/${rf.id}/approve`, "POST", {
                            revision: rf.revision,
                            ...(reason ? { reason } : {}),
                          }, key);
                          setReauthNeeded(false);
                          setNotice(demo
                            ? l("已通过独立复核并加入退款执行队列（当前处于本地模拟模式，将在后台作业执行后完成 demo_refund 核销）。", "Independently approved and queued (local demo mode: worker settles as demo_refund).")
                            : l("已通过独立复核并加入退款执行队列，请稍后刷新查看渠道退款结果。", "Independently approved and queued; refresh shortly to confirm provider status."));
                          reload();
                        } catch (e) {
                          if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
                          throw e;
                        }
                      }}
                    >
                      <label>
                        {l("财务/超管审核批准备注（计入审计日志）", "Approval note (recorded in audit log)")}
                        <textarea name="reason" rows={2} placeholder={l("例如：已核对原收费单、未发现重复申请及报告争议，同意退还对应金额", "e.g. Verified original charge, no duplicate request or open report dispute")} />
                      </label>
                    </Form>

                    <hr className="sep" />

                    <Form
                      label={l("驳回该退款申请", "Reject refund request")}
                      idempotent
                      run={async (f, key) => {
                        try {
                          const reason = text(f, "reason");
                          await request(`/staff/admin/refunds/${rf.id}/reject`, "POST", {
                            revision: rf.revision,
                            reason,
                          }, key);
                          setReauthNeeded(false);
                          setNotice(l("已驳回该退款申请并记录完整审核理由（资金余额已自动释放，未调用任何渠道打款）。", "Refund request rejected and reason logged (balance released; no payout sent)."));
                          reload();
                        } catch (e) {
                          if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
                          throw e;
                        }
                      }}
                    >
                      <label>
                        {l("驳回原因（必填，至少 4 字）", "Rejection reason (required, min 4 chars)")}
                        <textarea name="reason" required minLength={4} maxLength={1000} rows={2} placeholder={l("明确说明拒绝理由，例如：报告已发布且非平台原因，改为重检处理", "Explain clearly, e.g. Report already published without platform error; routed to reinspection")} />
                      </label>
                    </Form>
                  </>
                )}

                {!ctrl?.can_decide && rf.state !== "requested" && (
                  <p className="muted" style={{ marginTop: 8 }}>
                    {l("审批结论：", "Decision: ")}<strong>{REFUND_STATE_ZH[rf.state] ? l(REFUND_STATE_ZH[rf.state].label, REFUND_STATE_ZH[rf.state].labelEn ?? rf.state) : rf.state}</strong>
                    {rf.approved_by_name ? (zh ? `（由 ${rf.approved_by_name} 处理）` : ` (by ${rf.approved_by_name})`) : ""}{zh ? "。" : "."}
                  </p>
                )}

                {rf.state === "approved" && p?.provider && p.provider !== "stripe" && (
                  <div style={{ marginTop: 14 }}>
                    <hr className="sep" />
                    <Form
                      label={l("线下/人工通道退款执行回执（PayPal / 非 Stripe 渠道）", "Manual / offline refund execution receipt (PayPal / non-Stripe)")}
                      idempotent
                      run={async (f, key) => {
                        try {
                          const fileEntry = f.get("proof");
                          let evidenceId: string | undefined;
                          if (fileEntry instanceof File && fileEntry.size > 0) {
                            evidenceId = await upload(fileEntry, "attachment");
                          }
                          await request(`/staff/finance/refunds/${rf.id}/execute-manual`, "POST", {
                            manual_refund_ref: text(f, "manual_refund_ref"),
                            ...(evidenceId ? { evidence_media_id: evidenceId } : {}),
                            ...(text(f, "notes") ? { notes: text(f, "notes") } : {}),
                          }, key);
                          setReauthNeeded(false);
                          setNotice(l("已登记人工退款交易号与凭证并完成支付账本退款状态同步。", "Recorded manual refund reference & proof and synced ledger."));
                          reload();
                        } catch (e) {
                          if (e instanceof RequestError && e.code === "STAFF_REAUTH_REQUIRED") setReauthNeeded(true);
                          throw e;
                        }
                      }}
                    >
                      <label>
                        {l("外部退款流水号 / PayPal Refund TX ID", "External refund ID / PayPal Refund TX ID")}
                        <input name="manual_refund_ref" required placeholder={l("例如 RF-PP-987654321", "e.g. RF-PP-987654321")} />
                      </label>
                      <label>
                        {l("上传打款凭证截图或 PDF（可选）", "Upload refund receipt image or PDF (optional)")}
                        <input type="file" name="proof" accept="image/jpeg,image/png,image/webp,application/pdf" />
                      </label>
                      <label>
                        {l("退款执行说明", "Execution notes")}
                        <input name="notes" placeholder={l("已通过 PayPal 原路/全额退回客户账号", "Refunded to customer account via PayPal")} />
                      </label>
                    </Form>
                  </div>
                )}
              </Panel>
            </div>
          </div>
        </>
      )}
    </>
  );
}

export function AdminFinanceAnalytics({ demo = false, actor }: { demo?: boolean; actor: Row }) {
  const canReviewAiReservations = actor.kind === "staff" && Array.isArray(actor.roles) && (actor.roles.includes("finance") || actor.roles.includes("super_admin"));
  const aiCostLedger = useLoad(canReviewAiReservations ? "/staff/admin/ai/costs" : null);
  const { locale, zh, l } = useFinanceText();
  const hasAnchoredAiReview = Boolean(aiCostLedger.data || aiCostLedger.error);
  const returnFocusApplied = useRef(false);
  useEffect(() => {
    if (!canReviewAiReservations || !hasAnchoredAiReview || returnFocusApplied.current ||
      window.location.hash !== "#ai-reservations") return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById("ai-reservations");
      if (!target) return;
      returnFocusApplied.current = true;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [canReviewAiReservations, hasAnchoredAiReview]);
  const [includeTest, setIncludeTest] = useState(false);
  const [limit, setLimit] = useState(50);
  const [orderSearch, setOrderSearch] = useState("");
  const [purposeFilter, setPurposeFilter] = useState("all");
  const [chargePage,setChargePage]=useState(1);

  const recon=useLoad("/staff/admin/reconciliation?"+new URLSearchParams({
    include_test:includeTest?"1":"0",q:orderSearch.trim(),purpose:purposeFilter,page:String(chargePage),
  }));
  const ledger = useLoad(`/staff/admin/finance/ledger?include_test=${includeTest ? "1" : "0"}&limit=${limit}`);
  const summary = recon.data?.summary;
  const rows:Row[]=recon.data?.rows??[];
  const ld = ledger.data;
  const ldOrders: Row[] = (ld?.orders ?? []).filter((o: Row) =>
    !orderSearch.trim() || o.public_no.toUpperCase().includes(orderSearch.trim().toUpperCase()) || String(o.receiving_code ?? "").toUpperCase().includes(orderSearch.trim().toUpperCase())
  );

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{l("业务财务对账与订单贡献毛利", "Reconciliation and order contribution margin")}</h1>
          <p className="muted">{l("严格区分平台服务收入、代收代付运费（Pass-through）、已退款支出及估算检查工时成本（显式标记估算口径）。", "Service revenue, pass-through shipping, refunds and estimated inspection labor costs are shown separately.")}</p>
        </div>
        <div className="head-actions">
          <a className="button sm primary" href={`/api/v1/staff/admin/finance/ledger.csv?include_test=${includeTest ? "1" : "0"}&limit=${limit}`}>{l("导出订单账本 CSV", "Export order ledger CSV")}</a>
        </div>
      </div>

      <FinanceSubNav active="finance" />
      {canReviewAiReservations && <div id="ai-reservations" role="region" aria-label={locale === "zh-CN" ? "AI 费用预占与核销" : "AI reservation billing"} tabIndex={-1} style={{ scrollMarginTop: 110 }}><AiReservationReview ledger={aiCostLedger} returnTo="/admin/finance" /></div>}

      {demo && (
        <StatusBanner tone="warning" title={l("口径与演示边界", "Demo calculations")}>
          {l("人工工时成本当前按计件模型", "The per-item model estimates labor at")} <strong>{l("每小时 $15.00 USD 费率估算", "USD 15.00 per hour")}</strong>{l("（标记为估算值，并非实际工资发放账单）；代收运费按外部承运商实报代收口径独立列示，不计入平台质检毛收入。", ". This is not a payroll record. Carrier charges are reported separately and excluded from gross inspection revenue.")}
        </StatusBanner>
      )}

      {(recon.error || ledger.error) && <ErrorBlock error={recon.error || ledger.error} />}

      <div className="admin-toolbar">
        <label>
          {l("订单 / 客户收件码过滤", "Filter by order or receiving code")}
          <input type="search" value={orderSearch} maxLength={80} onChange={e=>{setOrderSearch(e.target.value);setChargePage(1);}} placeholder={l("订单号或客户收件码", "Order number or receiving code")} />
        </label>
        <label>
          {l("费用类型筛选", "Charge type")}
          <select value={purposeFilter} onChange={e=>{setPurposeFilter(e.target.value);setChargePage(1);}}>
            <option value="all">{l("全部收费类型", "All charge types")}</option>
            <option value="inspection">{l("质检服务费", "Inspection fee")}</option>
            <option value="dispatch">{l("发运代收运费", "Pass-through shipping")}</option>
            <option value="storage">{l("延期仓储费", "Extended storage")}</option>
          </select>
        </label>
        <label>
          {l("账本统计样本上限", "Order sample limit")}
          <select value={String(limit)} onChange={e => setLimit(Number(e.target.value))}>
            <option value="30">{l("最近 30 单", "Latest 30 orders")}</option>
            <option value="50">{l("最近 50 单", "Latest 50 orders")}</option>
            <option value="100">{l("最近 100 单", "Latest 100 orders")}</option>
            <option value="200">{l("最近 200 单", "Latest 200 orders")}</option>
          </select>
        </label>
        <div className="actions">
          <label className="check" style={{ margin: 0 }}>
            <input type="checkbox" checked={includeTest} onChange={e=>{setIncludeTest(e.target.checked);setChargePage(1);}} />
            <span>{l("包含测试交易", "Include test transactions")}</span>
          </label>
          <button type="button" className="button sm" onClick={() => { recon.reload(); ledger.reload(); }}>{l("刷新", "Refresh")}</button>
        </div>
      </div>

      {summary && (
        <div className="metric-strip" aria-label={l("对账财务汇总", "Reconciliation summary")}>
          <div className="metric">
            <span>{l("质检服务实收", "Inspection fees received")}</span>
            <strong><Money cents={summary.inspection_paid_cents ?? 0} align="left" /></strong>
            <small>{l("不含待付及已作废收费", "Excludes unpaid and voided charges")}</small>
          </div>
          <div className="metric">
            <span>{l("代收发运运费 (Pass-through)", "Pass-through shipping")}</span>
            <strong><Money cents={summary.dispatch_paid_cents ?? 0} align="left" /></strong>
            <small>{l("待分摊余款", "Unallocated")} <Money cents={summary.unallocated_dispatch_cents ?? 0} align="left" /></small>
          </div>
          <div className="metric">
            <span>{l("延期仓储服务收入", "Extended storage revenue")}</span>
            <strong><Money cents={summary.storage_paid_cents ?? 0} align="left" /></strong>
            <small>{l("按实际入账周期核算", "Based on the posting period")}</small>
          </div>
          <div className="metric">
            <span>{l("全渠道净收款（扣减退款后）", "Net receipts after refunds")}</span>
            <strong><Money cents={summary.net_received_cents ?? 0} align="left" /></strong>
            <small>{l("总实收", "Received")} <Money cents={summary.paid_cents ?? 0} align="left" /> {l("· 已退", "· Refunded")} <Money cents={summary.refunded_cents ?? 0} align="left" /></small>
            {(summary.pending_refund_cents??0)>0&&<small>{l("已批准待结算", "Approved, awaiting settlement")} <Money cents={summary.pending_refund_cents} align="left" /></small>}
          </div>
        </div>
      )}

      {ld && (
        <Panel title={zh ? `订单盈利能力与估算工时核算（共 ${ldOrders.length} / ${ld.summary.order_count} 单）` : `Order profitability and estimated labor costs (${ldOrders.length} of ${ld.summary.order_count} orders)`}>
          <div className="metric-strip" style={{ marginBottom: 14 }}>
            <div className="metric"><span>{l("质检净收入", "Net inspection revenue")}</span><strong><Money cents={ld.summary.net_inspection_cents} align="left" /></strong><small>{l("实收扣减退款", "Receipts less refunds")}</small></div>
            <div className="metric"><span>{l("估算工时成本（费率模型）", "Estimated labor cost")}</span><strong><Money cents={ld.summary.total_labor_cost_cents} align="left" /></strong><small>{l("总工时", "Total time:")} {(ld.summary.total_inspection_seconds / 60).toFixed(1)} {l("分钟", "minutes")}</small></div>
            <div className="metric"><span>{l("订单估算贡献毛利", "Estimated order contribution margin")}</span><strong><Money cents={ld.summary.total_contribution_cents} align="left" /></strong>
              <small>{l("已记录渠道手续费", "Recorded provider fees")} <Money cents={ld.summary.channel_fee_cents??0} align="left"/></small>
              {(ld.summary.orders_pending_stripe_settlement??0)>0&&<small>{ld.summary.orders_pending_stripe_settlement} {l("单待 Stripe 结算", "orders awaiting Stripe settlement")}</small>}
              {!ld.summary.recomputable_balanced&&<small>{l("勾稽差异告警", "Reconciliation discrepancy")}</small>}
            </div>
            <div className="metric"><span>{l("渠道流水对账率", "Provider reconciliation")}</span><strong>{ld.summary.all_channel_reconciled ? l("全部齐备", "Complete") : l("存在待补凭据", "Missing references")}</strong><small>{ld.summary.include_test ? l("含测试单", "Test orders included") : l("已隔离测试单", "Test orders excluded")}</small></div>
          </div>

          <Table
            headers={[
              l("品类", "Category"), l("服务类型", "Service type"), l("订单数", "Orders"), l("样件数", "Samples"),
              l("实录工时 (分)", "Recorded minutes"), l("单件平均秒数", "Seconds per sample"),
              l("质检净收入", "Net inspection revenue"), l("估算工时成本(估)", "Est. labor cost"), l("贡献毛利", "Contribution margin"),
            ]}
            rows={(ld.by_category_service ?? []).map((g: Row) => [
              g.category_slug,
              SERVICE_CODE_PAIRS[g.service_code] ? l(...SERVICE_CODE_PAIRS[g.service_code]) : g.service_code,
              g.order_count,
              g.sample_count,
              (g.inspection_seconds / 60).toFixed(1),
              `${g.avg_seconds_per_sample}s`,
              <Money key="ni" cents={g.net_inspection_cents} />,
              <Money key="lc" cents={g.labor_cost_cents} />,
              <Money key="c" cents={g.contribution_cents} />,
            ])}
            empty={l("当前口径下尚无订单盈利数据。", "No order profitability data for this selection.")}
          />

          <details className="card" style={{ marginTop: 14 }} open={ldOrders.length <= 20}>
            <summary>{l("查看单笔订单收入、退款与估算毛利明细 (", "Order revenue, refunds and estimated margin (")}{ldOrders.length} {l("单)", "orders)")}</summary>
            <Table
              headers={[
                l("订单编号", "Order ID"), l("客户", "Customer"), l("状态", "Status"), l("品类/服务", "Category / service"),
                l("件数", "Units"), l("应收报价", "Quoted amount"), l("实收质检", "Inspection paid"), l("退款", "Refunds"),
                l("质检净收", "Net inspection"), l("代收运费", "Pass-through shipping"), l("估算工时(估)", "Est. labor cost"),
                l("渠道手续费", "Provider fees"), l("贡献毛利", "Contribution margin"), l("渠道对账", "Reconciliation"),
              ]}
              rows={ldOrders.map((o: Row) => [
                <div key="n" className="cell-stack">
                  <Link className="code nowrap" href={`/admin/orders/${o.public_no}`}>{o.public_no}</Link>
                  {o.is_test && <Tag tone="gray">{l("测试", "Test")}</Tag>}
                </div>,
                <span key="c" className="code nowrap">{o.receiving_code ?? "—"}</span>,
                <BizTag key="st" dict={ORDER_STATE_ZH} value={o.state} />,
                `${o.category_slug} / ${SERVICE_CODE_PAIRS[o.service_code] ? l(...SERVICE_CODE_PAIRS[o.service_code]) : o.service_code}`,
                o.sample_count,
                <Money key="rec" cents={o.receivable_cents} />,
                <Money key="p" cents={o.inspection_paid_cents} />,
                <Money key="r" cents={o.inspection_refunded_cents} mutedZero />,
                <Money key="n2" cents={o.net_inspection_cents} />,
                <Money key="d" cents={o.pass_through_shipping_cents} mutedZero />,
                <span key="l" className="nowrap"><Money cents={o.labor_cost_cents} align="left" /> <Tag tone="outline">{l("估", "Est.")}</Tag></span>,
                <div key="fee" className="cell-stack"><Money cents={o.channel_fee_cents??0} mutedZero/>
                  {o.stripe_settlement_pending_count>0&&<small>{l("Stripe 待结算", "Stripe settlement pending")}</small>}
                </div>,
                <Money key="co" cents={o.contribution_cents} />,
                <Tag key="ch" tone={o.channel_reconciled ? "green" : "red"}>{o.channel_reconciled ? l("已齐备", "Complete") : l("待核对", "Needs review")}</Tag>,
              ])}
            />
          </details>
        </Panel>
      )}

      <Panel title={l("收费项分摊与收支勾稽明细", "Charge allocations and reconciliation")} subtitle={l("按订单或收件码筛选明细。上方总额统计当前环境的全部收费项。", "Filter by order or receiving code. The summary above includes all charges in the selected environment.")}>
        {!recon.data&&!recon.error&&<p role="status">{l("正在加载收费明细…", "Loading charges…")}</p>}
        {recon.data&&<Table
          headers={[
            l("收费编号", "Charge ID"), l("类型", "Type"), l("客户", "Customer"),
            l("原订单 / 分摊订单", "Original / allocated order"), l("应收金额", "Amount due"), l("实收", "Received"),
            l("已退款", "Refunded"), l("净额", "Net"), l("状态", "Status"), l("关联支付单", "Payment"),
          ]}
          rows={rows.map(r => [
            <CopyId key="id" value={r.charge_item_id} />,
            PURPOSE_PAIRS[r.purpose] ? l(...PURPOSE_PAIRS[r.purpose]) : r.purpose,
            <span key="rc" className="code nowrap">{r.receiving_code ?? "—"}</span>,
            <div key="ord" className="cell-stack">
              {r.order_public_no && <Link className="code nowrap" href={`/admin/orders/${r.order_public_no}`}>{r.order_public_no}</Link>}
              {(r.allocations ?? []).filter((a: Row) => a.public_no !== r.order_public_no).map((a: Row) => (
                <small key={a.order_id}>
                  {l("分摊", "Allocated")} <Link className="code" href={`/admin/orders/${a.public_no}`}>{a.public_no}</Link> (<Money cents={a.amount_cents} align="left" />)
                </small>
              ))}
              {!r.order_public_no && !(r.allocations ?? []).length && <span className="muted">{l("待分摊", "Unallocated")}</span>}
            </div>,
            <Money key="a" cents={r.amount_cents} currency={r.currency} />,
            <Money key="p" cents={r.paid_cents} currency={r.currency} />,
            <div key="rf" className="cell-stack"><Money cents={r.refunded_cents} currency={r.currency} mutedZero />
              {(r.pending_refund_cents??0)>0&&<small>{l("待结算", "Pending settlement")} <Money cents={r.pending_refund_cents} currency={r.currency} align="left" /></small>}
            </div>,
            <Money key="nt" cents={r.net_cents} currency={r.currency} />,
            <BizTag key="st" dict={PAYMENT_STATE_ZH} value={r.state} />,
            r.payment_id ? <Link key="pay" className="button sm nowrap" href={`/admin/payments/${r.payment_id}`}>{r.payment_display_ref}</Link> : "—",
          ])}
          empty={l("当前筛选条件下暂无收费分摊记录。", "No charge allocations match these filters.")}
        />}
        {(chargePage>1||recon.data?.has_more)&&<nav className="actions" aria-label={l("收费明细分页", "Charge pagination")}>
          <button type="button" className="button sm" disabled={chargePage===1} onClick={()=>setChargePage(page=>page-1)}>{l("上一页", "Previous")}</button>
          <span>{zh ? `第 ${chargePage} 页` : `Page ${chargePage}`}</span>
          <button type="button" className="button sm" disabled={!recon.data?.has_more} onClick={()=>setChargePage(page=>page+1)}>{l("下一页", "Next")}</button>
        </nav>}
      </Panel>
    </>
  );
}
