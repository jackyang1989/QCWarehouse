"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Action, Empty, ErrorBlock, Form, Panel, RequestError, Table, Tag, request, useLoad, type Row } from "./ui";
import { useLocale } from "./locale-context";

type BillingLabels = Record<string, [string, string]>;

const purposes: BillingLabels = {
  inspection: ["质检", "Inspection"], scope_addition: ["追加范围", "Additional scope"],
  domestic_freight: ["国内运费", "Domestic freight"], seller_return: ["退商运费", "Seller return freight"],
  packing_handling: ["打包与作业费", "Packing and handling"], overdue_storage: ["逾期仓储费", "Overdue storage"],
  reference_sealing: ["确认样封存", "Sample sealing"], reference_renewal: ["确认样续存", "Sample renewal"],
  customer_reinspection: ["客户申请复检", "Customer-requested reinspection"],
};
const billingStates: BillingLabels = {
  estimated: ["估算", "Estimated"], pending_confirmation: ["待确认", "Pending confirmation"],
  open: ["待付款", "Awaiting payment"], requires_payment: ["待付款", "Awaiting payment"],
  processing: ["付款处理中", "Payment processing"], partially_paid: ["部分已付", "Partially paid"],
  paid: ["已结清", "Settled"], succeeded: ["收款成功", "Payment received"], failed: ["付款失败", "Payment failed"],
  canceled: ["已取消", "Canceled"], cancelled: ["已取消", "Canceled"], expired: ["已过期", "Expired"],
  superseded: ["已替代", "Replaced"], refunding: ["退款中", "Refund pending"],
  partially_refunded: ["部分退款", "Partially refunded"], refunded: ["已退款", "Refunded"],
  disputed: ["款项争议待核", "Payment disputed"],
};
const refundStates: BillingLabels = {
  requested: ["待独立审批", "Awaiting review"], approved: ["已批待渠道退款", "Approved, awaiting provider"],
  succeeded: ["退款成功", "Refunded"], failed: ["退款失败", "Refund failed"], rejected: ["已驳回", "Rejected"],
};

// useLoad can retain a previous response after a failed refresh. A financial read
// must not reuse those rows, amounts, or action flags as the current response.
export function useFinanceRead(path: string, section: string) {
  const load = useLoad(path);
  const zh = useLocale().locale === "zh-CN";
  if (!load.error && !load.denied && !load.interrupted) return load;

  const reason = load.denied
    ? (zh ? "访问受限，请核对权限后刷新。" : "Access restricted. Check your permissions and refresh.")
    : (zh ? "数据暂不可用，请刷新重试。" : "Data unavailable. Refresh to try again.");
  const error = [section + (zh ? "：" : ": ") + reason, load.error].filter(Boolean).join(" ");
  return { ...load, data: undefined, error };
}

export function stripeCheckWarning(result: Row, zh: boolean) {
  if (result.ok && result.configured) return;
  // checked counts selected candidates, not successful merchant lookups.
  const paid = result.reconciled;
  const unpaid = result.confirmed_unpaid ?? 0;
  const pending = result.still_pending;
  if (zh) {
    const reason = result.configured ? "Stripe 核对未完成。" : "Stripe 未能查询原商户。";
    return `${reason}已核实实收 ${paid} 笔、确定未付 ${unpaid} 笔，仍待核 ${pending} 笔。未确认的款项请保留工单。`;
  }
  const reason = result.configured ? "Stripe reconciliation incomplete." : "Could not check the original Stripe merchant.";
  return `${reason} Confirmed paid ${paid}, confirmed unpaid ${unpaid}, still pending ${pending}. Keep unresolved cases open.`;
}

export function AdminUnifiedReceivablesPanel({ refreshVersion = 0, onRefreshPayments }: {
  refreshVersion?: number;
  onRefreshPayments?: () => void;
}) {
  const { locale } = useLocale();
  const zh = locale.startsWith("zh");
  const label = (cn: string, en: string) => zh ? cn : en;
  const display = (names: BillingLabels, key: string) => Object.hasOwn(names, key) ? label(...names[key]) : key;
  const obLoad = useFinanceRead("/staff/billing/obligations", label("应收义务与账单", "Obligations and statements"));
  const recLoad = useFinanceRead("/staff/billing/reconciliation", label("商户对账与成本", "Merchant reconciliation and costs"));
  const rfLoad = useFinanceRead("/staff/billing/refunds", label("待核收款、退款与争议", "Pending receipts, refunds and disputes"));
  const [feedback, setFeedback] = useState<{ source: "statements" | "cost" | "refunds"; status?: string; error?: string }>();
  const [stripeCheck, setStripeCheck] = useState<{ status: string } | { warning: string } | { error: string }>();
  const [costChannel, setCostChannel] = useState("cainiao_manual");
  const [costRef, setCostRef] = useState("");
  const [costCents, setCostCents] = useState("1200");
  const [costNote, setCostNote] = useState("Actual domestic parcel freight voucher");
  const [staffPayUrl, setStaffPayUrl] = useState("");
  const [staffPayStatementId, setStaffPayStatementId] = useState("");

  const feedbackError = feedback?.source === "statements" ? obLoad.error
    : feedback?.source === "cost" ? recLoad.error : rfLoad.error;
  useEffect(() => {
    if (feedbackError && feedback) setFeedback(undefined);
    if (obLoad.error && staffPayUrl) setStaffPayUrl("");
    if (rfLoad.error && stripeCheck) setStripeCheck(undefined);
  }, [feedbackError, feedback, obLoad.error, staffPayUrl, rfLoad.error, stripeCheck]);

  const obligations: Row[] = obLoad.data?.obligations ?? [];
  const statements: Row[] = obLoad.data?.statements ?? [];
  const mayIssueLink = (st: Row) => !obLoad.refreshing && !obLoad.error &&
    st.state === "open" && st.payment_review_required === false;
  const showStaffPayUrl = staffPayUrl && statements.some(s => s.id === staffPayStatementId && mayIssueLink(s));
  const reviewingStatements = new Set(statements.filter(s => s.payment_review_required === true).map(s => s.id));
  const byMerchant: Row[] = recLoad.data?.by_merchant ?? [];
  const agingByCur: Row[] = recLoad.data?.receivables_aging_by_currency ?? [];
  const aging = recLoad.data?.receivables_aging ?? {};
  const receipts: Row[] = rfLoad.data?.receipts ?? [];
  const refunds: Row[] = rfLoad.data?.refunds ?? [];
  const pending: Row[] = rfLoad.data?.pending ?? [];
  const disputes: Row[] = rfLoad.data?.disputes ?? [];
  const fmtCur = (cur: string | undefined, cents: unknown) => cents == null ? label("待核", "Pending") :
    `${cur ?? "USD"} ${(Number(cents) / 100).toFixed(2)}`;

  const { reload: reloadObligations } = obLoad;
  const { reload: reloadReconciliation } = recLoad;
  const { reload: reloadRefunds } = rfLoad;
  const reloadAll = useCallback(() => {
    reloadObligations();
    reloadReconciliation();
    reloadRefunds();
  }, [reloadObligations, reloadReconciliation, reloadRefunds]);

  // A parent refresh only invalidates these reads. Never echo it back or remount drafts.
  const seenVersion = useRef(refreshVersion);
  useEffect(() => {
    if (seenVersion.current === refreshVersion) return;
    seenVersion.current = refreshVersion;
    reloadAll();
  }, [refreshVersion, reloadAll]);

  function refreshReconciliation() {
    reloadAll();
    onRefreshPayments?.();
  }

  return (
    <div style={{ marginTop: 18 }}>
      <Panel
        title={label("应收账单与商户对账", "Receivables and merchant reconciliation")}
        subtitle={label("按收款商户实例与币种核对毛收入、平台网关手续费、渠道实结、人工录得快递/包材成本、原商户退款、争议冻结与账龄分布。", "Review gross receipts, gateway fees, net settlements, carrier and packing costs, refunds, dispute holds and aging by merchant account and currency.")}
        badge={<button type="button" className="button sm" onClick={refreshReconciliation}>{label("刷新账务", "Refresh billing")}</button>}
      >
        {obLoad.error && <ErrorBlock error={obLoad.error} />}
        {recLoad.error && <ErrorBlock error={recLoad.error} />}
        {rfLoad.error && <ErrorBlock error={rfLoad.error} />}
        {!feedbackError && feedback?.error && <ErrorBlock error={feedback.error} />}
        {!feedbackError && feedback?.status && <p role="status" className="notice">{feedback.status}</p>}
        {showStaffPayUrl && (
          <p className="notice">
            {label("已签发免登录账单链接（仅展示一次）：", "Payment link issued. No sign-in needed. Shown once: ")}<code className="code">{staffPayUrl}</code>
          </p>
        )}

        {/* Keep the action and its single announcement ahead of rows that change on refresh. */}
        {rfLoad.data && (pending.length > 0 || stripeCheck) && <section style={{ marginTop: 14 }}>
          <h4>{pending.length > 0
            ? label("待原商户确认的收银台", "Checkouts awaiting original merchant confirmation")
            : label("上次 Stripe 对账结果", "Last Stripe reconciliation")}</h4>
          <p className="muted">{label("待核款项不计入实收。核对只读取原商户事件，不会扣款。已证实未付款的过期或失败会话不计入收款。已撤销、过期或重复的到账需另行处理。",
            "Pending payments are not booked as receipts. Checking reads the original merchant’s events without charging. Confirmed unpaid expirations or failures are not receipts. Canceled, late or duplicate receipts require separate review.")}</p>
          <div role="status" aria-atomic="true" className={stripeCheck && "status" in stripeCheck ? "notice" : undefined}>
            {stripeCheck && "status" in stripeCheck && stripeCheck.status}
          </div>
          {stripeCheck && "warning" in stripeCheck && <div className="notice warning" role="alert">{stripeCheck.warning}</div>}
          {stripeCheck && "error" in stripeCheck && <ErrorBlock error={stripeCheck.error} />}
          {pending.length > 0 && rfLoad.data?.can_reconcile && <Action sm disabled={rfLoad.refreshing} run={async () => {
            setStripeCheck(undefined);
            try {
              const result = await request("/staff/finance/stripe/reconcile", "POST", {});
              const warning = stripeCheckWarning(result, zh);
              setStripeCheck(warning ? { warning } : { status: label(`本次共核查 ${result.checked} 笔，核实实收 ${result.reconciled} 笔、确定未付 ${result.confirmed_unpaid ?? 0} 笔，仍待核 ${result.still_pending} 笔。未确认的款项请保留工单。`,
                `Checked ${result.checked}, paid ${result.reconciled}, confirmed unpaid ${result.confirmed_unpaid ?? 0}, still pending ${result.still_pending}. Keep unresolved cases open.`) });
              refreshReconciliation();
            } catch (error) {
              const message = error instanceof RequestError && error.code === "STAFF_REAUTH_REQUIRED"
                ? label("请重新登录员工账号并完成 MFA 验证，在 15 分钟内再次核对收款。",
                  "Sign in again with staff MFA, then check payments within 15 minutes.")
                : error instanceof Error && error.message ? error.message : label("主动核对未成功", "Could not reconcile");
              setStripeCheck({ error: message });
            }
          }}>{label("核对 Stripe 待确认收款（需 MFA）", "Check pending Stripe payments (MFA)")}</Action>}
          <Table headers={[label("客户 / 账单", "Customer / statement"), label("原商户", "Merchant"), label("待核金额", "Pending amount"), label("跟进工单", "Case")]}
            rows={pending.map((p) => [
              <div key={p.ticket_no}><strong>{p.statement_no}</strong><br/>{p.customer}<br/>
                <small>{p.reason === "stripe_amount_review"
                  ? label("金额或币种不一致，待原商户核对。请勿重复收款。", "Amount or currency differs. Check with the original merchant. Do not charge again.")
                  : p.reason === "checkout_creation_unknown"
                    ? label("创建结果待核，请勿重复收款", "Creation unconfirmed. Do not charge again.")
                    : label("收银台已完成，待确认到账", "Checkout completed. Payment not yet confirmed.")}</small></div>,
              p.instance_code, p.reason === "stripe_amount_review" ? (
                <div key="pending-amount">
                  {label("账单应收：", "Expected: ")}{fmtCur(p.currency, p.amount_cents)}
                  {Number.isSafeInteger(p.received_minor) && p.received_minor > 0 &&
                    typeof p.received_currency === "string" && /^[A-Z]{3}$/.test(p.received_currency) && (
                    <small><br/>{label("渠道原值（最小单位，未入账）：", "Provider amount (minor units, not booked): ")}
                      {p.received_minor} {p.received_currency}</small>
                  )}
                </div>
              ) : fmtCur(p.currency, p.amount_cents),
              p.ticket_no ?? label("未关联工单", "No linked case"),
            ])} />
        </section>}

        {recLoad.data && (agingByCur.length > 0 ? agingByCur : [aging]).map((ag, idx) => (
          <div key={String(ag.currency ?? idx)} className="row flexwrap" style={{ gap: 12, marginBottom: 10 }}>
            <Tag tone="gray">{ag.currency ?? "USD"}</Tag>
            <Tag tone="blue">{label("0–7天待收:", "Outstanding 0–7 days:")} {fmtCur(ag.currency, ag.bucket_0_7d_cents)}</Tag>
            <Tag tone="yellow">{label("8–30天待收:", "Outstanding 8–30 days:")} {fmtCur(ag.currency, ag.bucket_8_30d_cents)}</Tag>
            <Tag tone="yellow">{label("31–60天逾期:", "31–60 days overdue:")} {fmtCur(ag.currency, ag.bucket_31_60d_cents)}</Tag>
            <Tag tone="red">{label("60天+逾期:", "Over 60 days overdue:")} {fmtCur(ag.currency, ag.bucket_over_60d_cents)}</Tag>
            <Tag tone="green">{label("已核准零费/豁免:", "Approved zero fees / waivers:")} {fmtCur(ag.currency, ag.total_free_authorized_cents)}</Tag>
          </div>
        ))}

        {byMerchant.length > 0 && (
          <Table
            headers={[
              label("商户实例", "Merchant account"), label("币种", "Currency"), label("毛收入", "Gross receipts"),
              label("网关手续费", "Gateway fees"), label("实结净额", "Net settled"),
              label("直采快递/包材成本", "Carrier / packing costs"), label("原商户已退", "Original merchant refunds"),
              label("争议冻结", "Dispute holds"),
            ]}
            rows={byMerchant.map((m) => [
              <strong key="m" className="code">{m.instance_code} ({m.provider})</strong>,
              <span key="c">{m.currency}</span>,
              fmtCur(m.currency, m.total_gross_revenue_cents),
              fmtCur(m.currency, m.gateway_fee_cents),
              <span key="net">{fmtCur(m.currency, m.settled_cash_net_cents)}
                {m.pending_settlements > 0 && <small> · {m.pending_settlements} {label("笔待核", "pending")}</small>}
              </span>,
              fmtCur(m.currency, m.carrier_and_direct_cost_cents),
              fmtCur(m.currency, Number(m.legacy_refunded_cents) + Number(m.secondary_refunded_cents)),
              `${fmtCur(m.currency, m.dispute_cents)} (${m.open_disputes ?? 0})`,
            ])}
          />
        )}

        {receipts.length > 0 && (
          <section>
            <h4>{label("二次收款与原路退回", "Secondary receipts and refunds")}</h4>
            <p className="small muted">{label(
              "未分配款不会解锁出库。退款须由另一位授权人员复核，已出库的实物不会自动回库。",
              "Unapplied receipts do not unlock dispatch. Refunds require independent approval and never reverse physical handover.")}</p>
            <Table headers={[
              label("账单 / 客户", "Statement / customer"), label("原商户 / 到账", "Merchant / received"),
              label("实收 / 可退", "Received / available"), label("手续费 / 实结净额", "Fee / settled net"),
              label("处理", "Action"),
            ]} rows={receipts.map((r) => [
              <div key="account"><strong>{r.statement_no}</strong><br/>{r.customer}
                {r.reconciliation_reason && <div><Tag tone="yellow">
                  {r.reconciliation_reason === "stripe_amount_discrepancy"
                    ? label("差额实收 · 未分配", "Discrepant receipt · Unapplied")
                    : label("未分配款", "Unapplied")}
                </Tag></div>}</div>,
              <div key="source">{r.instance_code}<br/><small>{r.confirmed_at ? new Date(r.confirmed_at).toLocaleString(locale) : label("日期待核", "Date pending")}</small></div>,
              <div key="amount">{fmtCur(r.currency, r.amount_cents)}<br/>{fmtCur(r.currency, r.refundable_cents)}
                {r.reconciliation_reason === "stripe_amount_discrepancy" &&
                  Number.isSafeInteger(r.expected_amount_cents) && (r.expected_currency === "USD" || r.expected_currency === "CNY") && (
                  <small><br/>{label("账单应收：", "Expected: ")}{fmtCur(r.expected_currency, r.expected_amount_cents)}</small>
                )}
              </div>,
              <div key="balance">{fmtCur(r.currency, r.fee_cents)}<br/>{fmtCur(r.currency, r.net_cents)}
                {r.settled_at && r.settlement_currency !== r.currency && <small><br/>{label("原币实结", "Settled")} {fmtCur(r.settlement_currency, r.net_minor)}</small>}</div>,
              r.refundable_cents > 0 && rfLoad.data?.can_request_refund ? (
                <details key={r.id + ":" + r.refundable_cents}>
                  <summary>{label("申请原路退回", "Request refund")}</summary>
                  <Form idempotent label={label("提交复核", "Submit for review")} run={async (data, key) => {
                    await request(`/staff/billing/intents/${r.id}/refunds`, "POST",
                      { amount_cents: Math.round(Number(data.get("amount")) * 100), reason: String(data.get("reason")).trim(),
                        target_merchant_instance_id: r.merchant_instance_id }, key);
                    setFeedback({ source: "refunds", status: label("申请已提交，等待另一位授权人员复核。", "Submitted for independent review.") });
                    reloadAll();
                  }}>
                    <label>{label("退款金额", "Refund")} ({r.currency})
                      <input name="amount" type="number" required min="0.01" step="0.01" max={r.refundable_cents / 100}
                        defaultValue={(r.refundable_cents / 100).toFixed(2)} /></label>
                    <label>{label("退款依据", "Reason")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                  </Form>
                </details>
              ) : <span key="state">{display(billingStates, r.state)}</span>,
            ])}/>
          </section>
        )}

        {recLoad.data && <div className="card" style={{ padding: 12, marginTop: 14 }}>
          <strong>{label("补录外部实际承运商/包材成本凭证（禁止将毛收等同现金/净利润）", "Record actual carrier or packing costs. Gross receipts are not cash balances or net profit.")}</strong>
          <div className="row flexwrap" style={{ gap: 8, marginTop: 8 }}>
            <input value={costChannel} onChange={(e) => setCostChannel(e.target.value)} placeholder={label("渠道 (cainiao_manual)", "Channel (cainiao_manual)")} />
            <input value={costRef} onChange={(e) => setCostRef(e.target.value)} placeholder={label("外部运单/账单号（防重）", "Unique tracking or invoice number")} />
            <input value={costCents} onChange={(e) => setCostCents(e.target.value)} placeholder={label("金额(分 cents)", "Amount (cents)")} />
            <input value={costNote} onChange={(e) => setCostNote(e.target.value)} placeholder={label("凭证说明", "Evidence notes")} />
            <Action
              primary
              sm
              run={async () => {
                setFeedback(undefined);
                try {
                  await request("/staff/billing/costs", "POST", {
                    cost_kind: "carrier_freight",
                    external_channel: costChannel.trim(),
                    ...(costRef.trim() ? { external_ref: costRef.trim() } : {}),
                    cost_cents: Number(costCents),
                    voucher_note: costNote.trim(),
                  });
                  setFeedback({ source: "cost", status: label("已记录实际外部成本流水。", "External cost recorded.") });
                  setCostRef("");
                  reloadAll();
                } catch (e) {
                  setFeedback({ source: "cost", error: e instanceof Error ? e.message : label("录入成本失败。", "Could not record the cost.") });
                }
              }}
            >
              {label("登记成本", "Record cost")}
            </Action>
          </div>
        </div>}

        {obLoad.data && <div style={{ marginTop: 14 }}>
          <h4>{label("统一应收义务流水 (", "Receivable obligations (")}{obligations.length})</h4>
          {obligations.length === 0 ? (
            <Empty>{label("暂无独立应收义务记录。", "No separate receivable obligations.")}</Empty>
          ) : (
            <Table
              headers={[
                label("义务编号", "Obligation ID"), label("用途", "Purpose"), label("商户实例", "Merchant account"),
                label("金额", "Amount"), label("已付 / 豁免", "Paid / waived"), label("状态", "Status"),
              ]}
              rows={obligations.slice(0, 20).map((o) => [
                <span key="no" className="code">{o.obligation_no}</span>,
                <span key="p">{display(purposes, o.purpose)}{o.rework_zero_fee ? label(" (平台返工$0)", " (platform rework $0)") : ""}</span>,
                <span key="m" className="code">{o.instance_code ?? "—"}</span>,
                `${o.currency} ${(Number(o.amount_cents) / 100).toFixed(2)}`,
                `${label("付", "Paid")} ${(Number(o.paid_cents ?? 0) / 100).toFixed(2)} · ${label("豁", "Waived")} ${(Number(o.waived_cents ?? 0) / 100).toFixed(2)}`,
                <Tag key="st" tone={o.state === "paid" ? "green" : o.state === "disputed" ? "red" : "yellow"}>
                  {o.state === "open" && reviewingStatements.has(o.active_statement_id)
                    ? label("付款待核", "Payment under review")
                    : o.state === "open" ? label("未结应收", "Outstanding charge") : display(billingStates, o.state)}
                </Tag>,
              ])}
            />
          )}
        </div>}

        {statements.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <h4>{label("二次合并账单与免登录链接 (", "Consolidated secondary statements and payment links without sign-in (")}{statements.length})</h4>
            <Table
              headers={[
                label("账单号", "Statement ID"), label("商户", "Merchant"), label("金额", "Amount"), label("状态", "Status"),
                label("免登录链接操作", "No-sign-in payment link"),
              ]}
              rows={statements.slice(0, 12).map((st) => [
                <span key="no" className="code">{st.statement_no}</span>,
                <span key="m" className="code">{st.instance_code}</span>,
                fmtCur(st.currency, st.total_cents),
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "open" ? "yellow" : "gray"}>
                  {st.state === "open" && st.payment_review_required === true
                    ? label("付款待核", "Payment under review") : display(billingStates, st.state)}
                </Tag>,
                mayIssueLink(st) ? (
                  <Action
                    key="lnk"
                    sm
                    run={async () => {
                      setFeedback(undefined);
                      try {
                        const res = await request(`/staff/billing/statements/${st.id}/payment-links`, "POST", { purpose: "statement_checkout" });
                        setStaffPayStatementId(st.id);
                        setStaffPayUrl(res.payment_url ?? "");
                        setFeedback({ source: "statements", status: zh ? `已为 ${st.statement_no} 生成签名免登录链接 ${res.link?.link_code ?? ""}。` : `Signed payment link ${res.link?.link_code ?? ""} issued for ${st.statement_no}. No sign-in required.` });
                      } catch (e) {
                        setFeedback({ source: "statements", error: e instanceof Error ? e.message : label("生成免登录链接失败。", "Could not generate the payment link.") });
                      }
                    }}
                  >
                    {label("生成付款链接", "Create payment link")}
                  </Action>
                ) : (
                  <span key="done" className="small muted">{st.state === "open"
                    ? st.payment_review_required === true
                      ? label("核对既有付款，暂不签发新链接", "Check the existing payment before issuing another link")
                      : label("正在确认可付款状态", "Checking payment availability")
                    : display(billingStates, st.state)}</span>
                ),
              ])}
            />
          </div>
        )}

        {(refunds.length > 0 || disputes.length > 0) && (
          <div style={{ marginTop: 14 }}>
            <h4>{zh
              ? `二次账单原商户退款（${refunds.length}）与争议（${disputes.length}）`
              : `Secondary statements: original-merchant refunds (${refunds.length}) and disputes (${disputes.length})`}</h4>
            <Table
              headers={[
                label("账单 / 争议", "Statement / dispute"), label("原商户", "Original merchant"), label("金额", "Amount"),
                label("状态", "Status"), label("实物交接风险", "Handover risk"), label("复核 / 实结净额", "Review / settled net"),
              ]}
              rows={[
                ...refunds.map((r) => [
                  <div key="ref"><strong>{r.statement_no}</strong><br/>{r.customer}
                    <br/><small>{r.source === "provider_dashboard" ? label("渠道发起", "Provider initiated") : r.reason}</small></div>,
                  <span key="m" className="code">{r.instance_code}</span>,
                  `${r.currency} ${(Number(r.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={r.state === "succeeded" ? "green" : r.state === "rejected" ? "red" : "yellow"}>{display(refundStates, r.state)}</Tag>,
                  r.requires_manual_risk_review ? label("实物已出库：人工风险复核", "Already dispatched: manual risk review required") : r.reconciliation_reason ? label("未分配款", "Unapplied payment") : label("未标记交接风险", "No handover risk flagged"),
                  r.state === "requested" && rfLoad.data?.can_approve_refund && !r.is_requester ?
                    <details key={r.id}>
                      <summary>{label("独立复核", "Review")}</summary>
                      <Form idempotent label={label("确认决定", "Confirm decision")} run={async (data, key) => {
                        await request(`/staff/billing/refunds/${r.id}/decision`, "POST", {
                          decision: data.get("decision"), revision: r.revision, reason: String(data.get("reason")).trim(),
                        }, key);
                        setFeedback({ source: "refunds", status: label("复核决定已保存。批准的退款须等待渠道确认。", "Decision saved. Approved refunds await provider confirmation.") });
                        reloadAll();
                      }}>
                        <label>{label("复核决定", "Decision")}<select name="decision" defaultValue="" required>
                          <option value="" disabled>{label("请选择", "Choose")}</option>
                          <option value="approve">{label("批准并提交原商户", "Approve and submit to original merchant")}</option>
                          <option value="reject">{label("驳回", "Reject")}</option>
                        </select></label>
                        <label>{label("复核依据", "Decision reason")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                      </Form>
                    </details> : r.state === "requested" ? label("待他人复核", "Awaiting review") :
                      r.awaiting_provider_reconciliation ? <Tag key="pending" tone="red">{label("渠道结果未知，须对账，不可重发", "Unknown outcome. Reconcile, do not resend.")}</Tag> :
                      r.can_retry_original && rfLoad.data?.can_approve_refund && !r.is_requester ?
                        <details key={r.id}>
                          <summary>{label("原商户未提交，核对后恢复", "Not sent to merchant · review and resume")}</summary>
                          <p>{label("此前未取得原商户密钥，退款尚未提交。请先确认密钥恢复，且渠道没有其他在途退款。系统将复查原款余额，仅向原商户提交这笔已批准退款。",
                            "No original merchant key was available. Confirm access is restored and there is no pending refund at the provider. We’ll check the balance and submit the approved refund only to the original merchant.")}</p>
                          <Form idempotent label={label("核对并提交原退款（需 MFA）", "Verify and submit original refund (MFA)")} run={async (data, key) => {
                            await request(`/staff/billing/refunds/${r.id}/decision`, "POST", {
                              decision: "retry_original", revision: r.revision, reason: String(data.get("reason")).trim(),
                            }, key);
                            setFeedback({ source: "refunds", status: label("退款已排队，仍待原商户确认。", "Refund queued, awaiting original merchant confirmation.") });
                            reloadAll();
                          }}>
                            <label>{label("恢复依据", "Reason for resuming")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                          </Form>
                        </details> :
                      r.manual_followup_required ? label("需财务核对原商户，不可重复提交", "Finance review needed. Do not resubmit.") :
                      r.state === "succeeded" ? fmtCur(r.currency, r.net_cents) : "—",
                ]),
                ...disputes.slice(0, 10).map((d) => [
                  <span key="id" className="code">{d.provider_dispute_id}</span>,
                  <span key="m" className="code">{d.instance_code}</span>,
                  `${d.currency} ${(Number(d.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={d.state === "resolved_by_staff" ? "green" : "red"}>{d.state === "resolved_by_staff" ? label("已人工核销", "Resolved by staff") : d.state}</Tag>,
                  d.requires_manual_risk_review ? label("实物已出库：人工风险复核", "Already dispatched: manual risk review required") : label("在仓冻结", "Held in warehouse"),
                  "—",
                ]),
              ]}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}
