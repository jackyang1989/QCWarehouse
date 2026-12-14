"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Action, Empty, ErrorBlock, Form, Panel, RequestError, Table, Tag, request, text, useLoad, type Row } from "./ui";
import { useLocale } from "./locale-context";
import { localizeErrorCode } from "../packages/core/i18n/messages";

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
const manualStates: BillingLabels = {
  historical_review: ["历史凭证待补证", "Historical evidence required"],
  invoice_requested: ["待登记已签发发票", "Awaiting invoice details"], invoice_sent: ["已签发，待凭证", "Issued, awaiting receipt"],
  receipt_recorded: ["待独立复核", "Awaiting independent review"], underpaid: ["少收待核", "Short payment"],
  overpaid: ["多收待核", "Overpayment"], discrepancy_flagged: ["差异未解决", "Unresolved discrepancy"],
};
const handoverCoverage: BillingLabels = {
  pending: ["尚未交接", "Not handed over"], partial: ["部分已交接", "Partially handed over"],
  handed: ["全部已交接", "All handed over"], unknown: ["交接范围待核", "Handover scope unverified"],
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
  const say = (cn: string, en: string) => zh ? cn : en;
  const paid = result.reconciled;
  const unpaid = result.confirmed_unpaid ?? 0;
  const pending = result.still_pending;
  const reason = result.configured
    ? say("Stripe 核对未完成。", "Stripe reconciliation incomplete.")
    : say("Stripe 未能查询原商户。", "Could not check the original Stripe merchant.");
  return `${reason} ${say(
    `已核实实收 ${paid} 笔、确定未付 ${unpaid} 笔，仍待核 ${pending} 笔。未确认的款项请保留工单。`,
    `Confirmed paid ${paid}, confirmed unpaid ${unpaid}, still pending ${pending}. Keep unresolved cases open.`,
  )}`;
}

function PaypalInvoiceActions({ row, disabled, onSaved }: {
  row: Row; disabled: boolean; onSaved: (status: string) => void;
}) {
  const { locale } = useLocale();
  const say = (cn: string, en: string) => locale.startsWith("zh") ? cn : en;
  const recovering = row.manual_state === "historical_review";
  const reviewing = !recovering && Boolean(row.receipt_version);
  if (reviewing ? !row.can_verify : !row.can_record) {
    return say("待其他授权财务处理", "Awaiting another finance user");
  }
  const issue = !reviewing && row.can_issue;
  const action = reviewing ? say("独立复核", "Review receipt")
    : recovering ? say("补正历史凭证", "Correct historical receipt")
    : issue ? say("登记已签发发票", "Record issued invoice") : say("登记到账凭证", "Record receipt");
  const confirmable = row.received_at && row.currency === row.received_currency &&
    row.amount_cents === row.received_amount_cents && row.manual_state !== "discrepancy_flagged";
  return <details>
    <summary>{action}</summary>
    <Form idempotent disabled={disabled} label={say("确认保存", "Save decision")} run={async (data, key) => {
      const notes = String(data.get("notes")).trim();
      const payload = reviewing ? {
        decision: data.get("decision"), expected_receipt_version: row.receipt_version, notes,
      } : issue ? {
        action: "issue_invoice", external_invoice_no: data.get("invoice"),
        issued_at: new Date(String(data.get("time"))).toISOString(), notes,
      } : {
        action: "record_receipt", external_invoice_no: recovering ? data.get("invoice") : row.external_invoice_no,
        ...(recovering ? { expected_receipt_version: row.receipt_version } : {}),
        external_transaction_id: data.get("transaction"), received_amount_cents: Number(data.get("amount")),
        currency: data.get("currency"), received_at: new Date(String(data.get("time"))).toISOString(), notes,
      };
      try {
        const result = await request(`/staff/billing/intents/${row.id}/paypal-${reviewing ? "verify" : "record"}`, "POST", payload, key);
        onSaved(result.reconciled_only
          ? say("已记未分配实收，未解锁履约。请处理对账工单。", "Unapplied receipt recorded. No release. Review the reconciliation case.")
          : result.status === "discrepancy_flagged"
          ? say("差异待核，未入账。", "Discrepancy on hold. No receipt booked.")
          : result.status === "historical_review"
          ? say("原交易已保留，待另一位财务补证。只可对账，不解锁履约。", "Original transaction held for correction by another finance user. Reconciliation only.")
          : result.status === "receipt_rejected"
          ? say("凭证已退回并留档，可重新登记。", "Evidence returned and retained. Record a corrected receipt.")
          : reviewing ? say("已核实到账并分配至原账单。", "Receipt verified and applied to the original statement.")
          : issue ? say("已登记原发票，未发送通知。", "Invoice recorded. No notification sent.")
          : say("已登记凭证，等待另一位财务复核。", "Evidence recorded for independent review."));
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        throw new Error(localizeErrorCode(error.code, locale,
          say("无法保存，请刷新核对后重试。", "Could not save. Refresh, review and retry.")));
      }
    }}>
      {reviewing ? <label>{say("复核决定", "Decision")}
        <select name="decision" required defaultValue="">
          <option value="" disabled>{say("请选择", "Choose")}</option>
          {confirmable && <option value="confirm_paid">{say("已核实到账", "Confirm receipt")}</option>}
          <option value="flag_discrepancy">{say("标记差异，暂停入账", "Flag discrepancy and hold")}</option>
          <option value="reject_receipt">{say("退回错误凭证，保留记录", "Return incorrect evidence and retain history")}</option>
        </select>
      </label> : <>
        {issue ? <label>{say("已签发的发票号", "Issued invoice number")}
          <input name="invoice" required minLength={2} maxLength={120} /></label> : <>
          {recovering && <label>{say("凭证上的原发票号", "Original invoice number on the receipt")}
            <input name="invoice" required minLength={2} maxLength={120} defaultValue={row.external_invoice_no ?? ""} /></label>}
          <label>{say("PayPal 原交易号", "PayPal transaction ID")}
            <input name="transaction" required minLength={3} maxLength={128} readOnly={recovering}
              defaultValue={recovering ? row.external_transaction_id : ""} /></label>
          <label>{say("实收币种（三字母代码）", "Received currency (3-letter code)")}
            <input name="currency" required pattern="[A-Za-z]{3}" maxLength={3} /></label>
          <label>{say("实收金额（最小单位，如美分）", "Amount in minor units, e.g. cents")}
            <input name="amount" type="number" min={1} max={50000000} step={1} required /></label>
        </>}
        <label>{issue ? say("签发时间（本地）", "Issue time (local)") : say("到账时间（本地）", "Receipt time (local)")}
          <input type="datetime-local" step={1} name="time" required /></label>
      </>}
      <label>{reviewing ? say("复核依据或退回原因", "Review evidence or rejection reason") : say("核对依据", "Evidence")}
        <textarea name="notes" minLength={2} maxLength={500} required /></label>
    </Form>
  </details>;
}

export function AdminUnifiedReceivablesPanel({ refreshVersion = 0, onRefreshPayments }: {
  refreshVersion?: number;
  onRefreshPayments?: () => void;
}) {
  const { locale } = useLocale();
  const zh = locale.startsWith("zh");
  const say = (cn: string, en: string) => zh ? cn : en;
  const display = (names: BillingLabels, key: string) => Object.hasOwn(names, key) ? say(...names[key]) : key;
  const obLoad = useFinanceRead("/staff/billing/obligations", say("应收义务与账单", "Obligations and statements"));
  const recLoad = useFinanceRead("/staff/billing/reconciliation", say("商户对账与成本", "Merchant reconciliation and costs"));
  const [manualPage, setManualPage] = useState(1);
  const rfLoad = useFinanceRead(manualPage === 1 ? "/staff/billing/refunds" : `/staff/billing/refunds?manual_page=${manualPage}`, say("待核收款、退款与争议", "Pending receipts, refunds and disputes"));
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
  const manual: Row[] = rfLoad.data?.manual_receipts ?? [];
  const receipts: Row[] = rfLoad.data?.receipts ?? [];
  const refunds: Row[] = rfLoad.data?.refunds ?? [];
  const pending: Row[] = rfLoad.data?.pending ?? [];
  const disputes: Row[] = rfLoad.data?.disputes ?? [];
  const fmtCur = (cur: string | undefined, cents: unknown) => cents == null ? say("待核", "Pending") :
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
        title={say("应收账单与商户对账", "Receivables and merchant reconciliation")}
        subtitle={say("按收款商户实例与币种核对毛收入、平台网关手续费、渠道实结、人工录得快递/包材成本、原商户退款、争议冻结与账龄分布。", "Review gross receipts, gateway fees, net settlements, carrier and packing costs, refunds, dispute holds and aging by merchant account and currency.")}
        badge={<div className="row wrap" style={{ gap: 8 }}>
          <Action sm run={async () => {
            const res = await request("/staff/billing/reminders/run", "POST", {});
            setFeedback({
              source: "refunds",
              status: say(
                `催款提醒调度完成：入队 ${res.queued ?? 0} 条，停止 ${res.stopped ?? 0} 条。`,
                `Billing reminder dispatch finished: ${res.queued ?? 0} queued, ${res.stopped ?? 0} stopped.`,
              ),
            });
            refreshReconciliation();
          }}>{say("执行到期账单提醒", "Run billing reminders")}</Action>
          <button type="button" className="button sm" onClick={refreshReconciliation}>{say("刷新账务", "Refresh billing")}</button>
        </div>}
      >
        {obLoad.error && <ErrorBlock error={obLoad.error} />}
        {recLoad.error && <ErrorBlock error={recLoad.error} />}
        {rfLoad.error && <ErrorBlock error={rfLoad.error} />}
        {!feedbackError && feedback?.error && <ErrorBlock error={feedback.error} />}
        {!feedbackError && feedback?.status && <p role="status" className="notice">{feedback.status}</p>}
        {showStaffPayUrl && (
          <p className="notice">
            {say("已签发免登录账单链接（仅展示一次）：", "Payment link issued. No sign-in needed. Shown once: ")}<code className="code">{staffPayUrl}</code>
          </p>
        )}

        {rfLoad.data && (manual.length > 0 || manualPage > 1) && <section>
          <h4>{say("PayPal 备用发票与到账核对", "PayPal backup invoices and receipt review")}</h4>
          <p className="small muted">{say(
            "只登记渠道已签发的发票和实收凭证，不发送发票、不扣款。须近期完成 MFA。签发人和登记人不得复核。已取消账单的实收只进入对账。",
            "Record existing invoices and receipts only. No invoice is sent or charged. Recent MFA is required. Neither issuer nor recorder can verify. Cash on canceled statements goes to reconciliation only.")}</p>
          <Table headers={[say("账单 / 客户", "Statement / customer"), say("原发票 / 应收", "Invoice / expected"),
            say("到账凭证", "Receipt evidence"), say("处理", "Action")]}
            rows={manual.map(r => [
              <div key="statement"><strong>{r.statement_no}</strong><br/>{r.customer}<br/>{display(billingStates,r.statement_state)}
                <br/>{r.environment === "live" ? say("正式", "Live") : say("沙盒", "Sandbox")} · {r.paypal_account ?? say("账户待核", "Check account")}</div>,
              <div key="invoice">{r.external_invoice_no ?? say("待登记", "Not recorded")}<br/>{fmtCur(r.currency,r.amount_cents)}
                {r.issued_at && <><br/>{new Date(r.issued_at).toLocaleString(locale)}</>}
                {r.invoice_notes && <p>{r.invoice_notes}</p>}</div>,
              <div key="proof"><Tag tone="yellow">{display(manualStates,r.manual_state)}</Tag>
                {r.reconciliation_only && <p>{say("无签发记录，仅核对历史交易，不会解锁履约。", "No issuance record. Reconciliation only, no release.")}</p>}
                {r.external_transaction_id && <><p>{r.external_transaction_id}</p>
                  {r.received_currency} {r.received_amount_cents} {say("（最小单位）", "(minor units)")}<br/>
                  {r.received_at ? new Date(r.received_at).toLocaleString(locale) : say("缺少到账时间", "Receipt time missing")}
                  <p>{r.receipt_notes}</p>{r.review_notes && <p>{r.review_notes}</p>}</>}</div>,
              <PaypalInvoiceActions key={r.id+":"+(r.receipt_version ?? r.external_invoice_no ?? "")} row={r} disabled={rfLoad.refreshing}
                onSaved={status => { setFeedback({ source:"refunds",status }); refreshReconciliation(); }} />,
            ])}/>
          {(manualPage > 1 || rfLoad.data.manual_has_more) && <div className="form-actions">
            <button className="button sm" type="button" disabled={rfLoad.refreshing || manualPage <= 1}
              onClick={() => setManualPage(p => p - 1)}>{say("上一页", "Previous")}</button>
            <span>{say(`第 ${manualPage} 页`, `Page ${manualPage}`)}</span>
            <button className="button sm" type="button" disabled={rfLoad.refreshing || !rfLoad.data.manual_has_more}
              onClick={() => setManualPage(p => p + 1)}>{say("下一页", "Next")}</button>
          </div>}
        </section>}

        {/* Keep the action and its single announcement ahead of rows that change on refresh. */}
        {rfLoad.data && (pending.length > 0 || stripeCheck) && <section style={{ marginTop: 14 }}>
          <h4>{pending.length > 0
            ? say("待原商户确认的收银台", "Checkouts awaiting original merchant confirmation")
            : say("上次 Stripe 对账结果", "Last Stripe reconciliation")}</h4>
          <p className="muted">{say("待核款项不计入实收。核对只读取原商户事件，不会扣款。已证实未付款的过期或失败会话不计入收款。已撤销、过期或重复的到账需另行处理。",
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
              setStripeCheck(warning ? { warning } : { status: say(`本次共核查 ${result.checked} 笔，核实实收 ${result.reconciled} 笔、确定未付 ${result.confirmed_unpaid ?? 0} 笔，仍待核 ${result.still_pending} 笔。未确认的款项请保留工单。`,
                `Checked ${result.checked}, paid ${result.reconciled}, confirmed unpaid ${result.confirmed_unpaid ?? 0}, still pending ${result.still_pending}. Keep unresolved cases open.`) });
              refreshReconciliation();
            } catch (error) {
              const message = error instanceof RequestError && error.code === "STAFF_REAUTH_REQUIRED"
                ? say("请重新登录员工账号并完成 MFA 验证，在 15 分钟内再次核对收款。",
                  "Sign in again with staff MFA, then check payments within 15 minutes.")
                : error instanceof Error && error.message ? error.message : say("主动核对未成功", "Could not reconcile");
              setStripeCheck({ error: message });
            }
          }}>{say("核对 Stripe 待确认收款（需 MFA）", "Check pending Stripe payments (MFA)")}</Action>}
          <Table headers={[say("客户 / 账单", "Customer / statement"), say("原商户", "Merchant"), say("待核金额", "Pending amount"), say("跟进工单", "Case")]}
            rows={pending.map((p) => [
              <div key={p.ticket_no}><strong>{p.statement_no}</strong><br/>{p.customer}<br/>
                <small>{p.reason === "stripe_amount_review"
                  ? say("金额或币种不一致，待原商户核对。请勿重复收款。", "Amount or currency differs. Check with the original merchant. Do not charge again.")
                  : p.reason === "checkout_creation_unknown"
                    ? say("创建结果待核，请勿重复收款", "Creation unconfirmed. Do not charge again.")
                    : say("收银台已完成，待确认到账", "Checkout completed. Payment not yet confirmed.")}</small></div>,
              p.instance_code, p.reason === "stripe_amount_review" ? (
                <div key="pending-amount">
                  {say("账单应收：", "Expected: ")}{fmtCur(p.currency, p.amount_cents)}
                  {Number.isSafeInteger(p.received_minor) && p.received_minor > 0 &&
                    typeof p.received_currency === "string" && /^[A-Z]{3}$/.test(p.received_currency) && (
                    <small><br/>{say("渠道原值（最小单位，未入账）：", "Provider amount (minor units, not booked): ")}
                      {p.received_minor} {p.received_currency}</small>
                  )}
                </div>
              ) : fmtCur(p.currency, p.amount_cents),
              p.ticket_no ?? say("未关联工单", "No linked case"),
            ])} />
        </section>}

        {recLoad.data && (agingByCur.length > 0 ? agingByCur : [aging]).map((ag, idx) => (
          <div key={String(ag.currency ?? idx)} className="row flexwrap" style={{ gap: 12, marginBottom: 10 }}>
            <Tag tone="gray">{ag.currency ?? "USD"}</Tag>
            <Tag tone="blue">{say("0–7天待收:", "Outstanding 0–7 days:")} {fmtCur(ag.currency, ag.bucket_0_7d_cents)}</Tag>
            <Tag tone="yellow">{say("8–30天待收:", "Outstanding 8–30 days:")} {fmtCur(ag.currency, ag.bucket_8_30d_cents)}</Tag>
            <Tag tone="yellow">{say("31–60天逾期:", "31–60 days overdue:")} {fmtCur(ag.currency, ag.bucket_31_60d_cents)}</Tag>
            <Tag tone="red">{say("60天+逾期:", "Over 60 days overdue:")} {fmtCur(ag.currency, ag.bucket_over_60d_cents)}</Tag>
            <Tag tone="green">{say("已核准零费/豁免:", "Approved zero fees / waivers:")} {fmtCur(ag.currency, ag.total_free_authorized_cents)}</Tag>
          </div>
        ))}

        {byMerchant.length > 0 && (
          <Table
            headers={[
              say("商户实例", "Merchant account"), say("币种", "Currency"), say("毛收入", "Gross receipts"),
              say("网关手续费", "Gateway fees"), say("实结净额", "Net settled"),
              say("直采快递/包材成本", "Carrier / packing costs"), say("原商户已退", "Original merchant refunds"),
              say("争议冻结", "Dispute holds"),
            ]}
            rows={byMerchant.map((m) => [
              <strong key="m" className="code">{m.instance_code} ({m.provider})</strong>,
              <span key="c">{m.currency}</span>,
              fmtCur(m.currency, m.total_gross_revenue_cents),
              fmtCur(m.currency, m.gateway_fee_cents),
              <span key="net">{fmtCur(m.currency, m.settled_cash_net_cents)}
                {m.pending_settlements > 0 && <small> · {m.pending_settlements} {say("笔待核", "pending")}</small>}
              </span>,
              fmtCur(m.currency, m.carrier_and_direct_cost_cents),
              fmtCur(m.currency, Number(m.legacy_refunded_cents) + Number(m.secondary_refunded_cents)),
              `${fmtCur(m.currency, m.dispute_cents)} (${m.open_disputes ?? 0})`,
            ])}
          />
        )}

        {receipts.length > 0 && (
          <section>
            <h4>{say("二次收款与原路退回", "Secondary receipts and refunds")}</h4>
            <p className="small muted">{say(
              "未分配款不会解锁出库。退款须由另一位授权人员复核，已出库的实物不会自动回库。",
              "Unapplied receipts do not unlock dispatch. Refunds require independent approval and never reverse physical handover.")}</p>
            <Table headers={[
              say("账单 / 客户", "Statement / customer"), say("原商户 / 到账", "Merchant / received"),
              say("实收 / 可退", "Received / available"), say("手续费 / 实结净额", "Fee / settled net"),
              say("处理", "Action"),
            ]} rows={receipts.map((r) => [
              <div key="account"><strong>{r.statement_no}</strong><br/>{r.customer}
                {r.reconciliation_reason && <div><Tag tone="yellow">
                  {r.reconciliation_reason === "stripe_amount_discrepancy"
                    ? say("差额实收 · 未分配", "Discrepant receipt · Unapplied")
                    : say("未分配款", "Unapplied")}
                </Tag></div>}</div>,
              <div key="source">{r.instance_code}<br/><small>{r.confirmed_at ? new Date(r.confirmed_at).toLocaleString(locale) : say("日期待核", "Date pending")}</small></div>,
              <div key="amount">{fmtCur(r.currency, r.amount_cents)}<br/>{fmtCur(r.currency, r.refundable_cents)}
                {r.reconciliation_reason === "stripe_amount_discrepancy" &&
                  Number.isSafeInteger(r.expected_amount_cents) && (r.expected_currency === "USD" || r.expected_currency === "CNY") && (
                  <small><br/>{say("账单应收：", "Expected: ")}{fmtCur(r.expected_currency, r.expected_amount_cents)}</small>
                )}
              </div>,
              <div key="balance">{fmtCur(r.currency, r.fee_cents)}<br/>{fmtCur(r.currency, r.net_cents)}
                {r.settled_at && r.settlement_currency !== r.currency && <small><br/>{say("原币实结", "Settled")} {fmtCur(r.settlement_currency, r.net_minor)}</small>}</div>,
              r.refundable_cents > 0 && rfLoad.data?.can_request_refund ? (
                <details key={r.id + ":" + r.refundable_cents}>
                  <summary>{say("申请原路退回", "Request refund")}</summary>
                  <Form idempotent label={say("提交复核", "Submit for review")} run={async (data, key) => {
                    await request(`/staff/billing/intents/${r.id}/refunds`, "POST",
                      { amount_cents: Math.round(Number(data.get("amount")) * 100), reason: String(data.get("reason")).trim(),
                        target_merchant_instance_id: r.merchant_instance_id }, key);
                    setFeedback({ source: "refunds", status: say("申请已提交，等待另一位授权人员复核。", "Submitted for independent review.") });
                    reloadAll();
                  }}>
                    <label>{say("退款金额", "Refund")} ({r.currency})
                      <input name="amount" type="number" required min="0.01" step="0.01" max={r.refundable_cents / 100}
                        defaultValue={(r.refundable_cents / 100).toFixed(2)} /></label>
                    <label>{say("退款依据", "Reason")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                  </Form>
                </details>
              ) : <span key="state">{display(billingStates, r.state)}</span>,
            ])}/>
          </section>
        )}

        {recLoad.data && <div className="card" style={{ padding: 12, marginTop: 14 }}>
          <strong>{say("补录外部实际承运商/包材成本凭证（禁止将毛收等同现金/净利润）", "Record actual carrier or packing costs. Gross receipts are not cash balances or net profit.")}</strong>
          <div className="row flexwrap" style={{ gap: 8, marginTop: 8 }}>
            <input value={costChannel} onChange={(e) => setCostChannel(e.target.value)} placeholder={say("渠道 (cainiao_manual)", "Channel (cainiao_manual)")} />
            <input value={costRef} onChange={(e) => setCostRef(e.target.value)} placeholder={say("外部运单/账单号（防重）", "Unique tracking or invoice number")} />
            <input value={costCents} onChange={(e) => setCostCents(e.target.value)} placeholder={say("金额(分 cents)", "Amount (cents)")} />
            <input value={costNote} onChange={(e) => setCostNote(e.target.value)} placeholder={say("凭证说明", "Evidence notes")} />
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
                  setFeedback({ source: "cost", status: say("已记录实际外部成本流水。", "External cost recorded.") });
                  setCostRef("");
                  reloadAll();
                } catch (e) {
                  setFeedback({ source: "cost", error: e instanceof Error ? e.message : say("录入成本失败。", "Could not record the cost.") });
                }
              }}
            >
              {say("登记成本", "Record cost")}
            </Action>
          </div>
        </div>}

        {obLoad.data && <div style={{ marginTop: 14 }}>
          <h4>{say("统一应收义务流水 (", "Receivable obligations (")}{obligations.length})</h4>
          {obligations.length === 0 ? (
            <Empty>{say("暂无独立应收义务记录。", "No separate receivable obligations.")}</Empty>
          ) : (
            <Table
              headers={[
                say("义务编号", "Obligation ID"), say("用途", "Purpose"), say("商户实例", "Merchant account"),
                say("金额", "Amount"), say("已付 / 豁免", "Paid / waived"), say("状态", "Status"),
              ]}
              rows={obligations.slice(0, 20).map((o) => [
                <span key="no" className="code">{o.obligation_no}</span>,
                <span key="p">{display(purposes, o.purpose)}{o.rework_zero_fee ? say(" (平台返工$0)", " (platform rework $0)") : ""}</span>,
                <span key="m" className="code">{o.instance_code ?? "—"}</span>,
                `${o.currency} ${(Number(o.amount_cents) / 100).toFixed(2)}`,
                `${say("付", "Paid")} ${(Number(o.paid_cents ?? 0) / 100).toFixed(2)} · ${say("豁", "Waived")} ${(Number(o.waived_cents ?? 0) / 100).toFixed(2)}`,
                <Tag key="st" tone={o.state === "paid" ? "green" : o.state === "disputed" ? "red" : "yellow"}>
                  {o.state === "open" && reviewingStatements.has(o.active_statement_id)
                    ? say("付款待核", "Payment under review")
                    : o.state === "open" ? say("未结应收", "Outstanding charge") : display(billingStates, o.state)}
                </Tag>,
              ])}
            />
          )}
        </div>}

        {statements.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <h4>{say("二次合并账单与免登录链接 (", "Consolidated secondary statements and payment links without sign-in (")}{statements.length})</h4>
            <Table
              headers={[
                say("账单号", "Statement ID"), say("商户", "Merchant"), say("金额", "Amount"), say("状态", "Status"),
                say("免登录链接操作", "No-sign-in payment link"),
              ]}
              rows={statements.slice(0, 12).map((st) => [
                <span key="no" className="code">{st.statement_no}</span>,
                <span key="m" className="code">{st.instance_code}</span>,
                fmtCur(st.currency, st.total_cents),
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "open" ? "yellow" : "gray"}>
                  {st.state === "open" && st.payment_review_required === true
                    ? say("付款待核", "Payment under review") : display(billingStates, st.state)}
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
                        setFeedback({ source: "statements", status: say(`已为 ${st.statement_no} 生成签名免登录链接 ${res.link?.link_code ?? ""}。`, `Signed payment link ${res.link?.link_code ?? ""} issued for ${st.statement_no}. No sign-in required.`) });
                      } catch (e) {
                        setFeedback({ source: "statements", error: e instanceof Error ? e.message : say("生成免登录链接失败。", "Could not generate the payment link.") });
                      }
                    }}
                  >
                    {say("生成付款链接", "Create payment link")}
                  </Action>
                ) : (
                  <span key="done" className="small muted">{st.state === "open"
                    ? st.payment_review_required === true
                      ? say("核对既有付款，暂不签发新链接", "Check the existing payment before issuing another link")
                      : say("正在确认可付款状态", "Checking payment availability")
                    : display(billingStates, st.state)}</span>
                ),
              ])}
            />
          </div>
        )}

        {(refunds.length > 0 || disputes.length > 0) && (
          <div style={{ marginTop: 14 }}>
            <h4>{say(
              `二次账单原商户退款（${refunds.length}）与争议（${disputes.length}）`,
              `Secondary statements: original-merchant refunds (${refunds.length}) and disputes (${disputes.length})`)}</h4>
            <Table
              headers={[
                say("账单 / 争议", "Statement / dispute"), say("原商户", "Original merchant"), say("金额", "Amount"),
                say("状态", "Status"), say("实物交接风险", "Handover risk"), say("复核 / 实结净额", "Review / settled net"),
              ]}
              rows={[
                ...refunds.map((r) => [
                  <div key="ref"><strong>{r.statement_no}</strong><br/>{r.customer}
                    <br/><small>{r.source === "provider_dashboard" ? say("渠道发起", "Provider initiated") : r.reason}</small>
                    {r.state === "requested" && <div className="small" style={{ overflowWrap: "anywhere" }}>
                      {say("退款申请", "Refund request")}: {r.id}
                    </div>}
                  </div>,
                  <span key="m" className="code">{r.instance_code}</span>,
                  `${r.currency} ${(Number(r.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={r.state === "succeeded" ? "green" : r.state === "rejected" ? "red" : "yellow"}>{display(refundStates, r.state)}</Tag>,
                  <div key="risk">
                    {r.requires_manual_risk_review
                      ? <strong>{say("交接风险须人工复核", "Dispatch risk requires review")}</strong>
                      : r.reconciliation_reason ? say("未分配款", "Unapplied payment") : say("未标记交接风险", "No handover risk flagged")}
                    {r.handover_summary && r.handover_summary.coverage !== "unallocated" && <>
                      <div>{display(handoverCoverage, r.handover_summary.coverage)}</div>
                      {r.handover_summary.shipment_count != null && <div className="small">{say(
                        `已交 ${r.handover_summary.shipment_count} 箱，${r.handover_summary.handed_item_count} 件`,
                        `Handed over: ${r.handover_summary.shipment_count} parcel(s), ${r.handover_summary.handed_item_count} item(s)`,
                      )}</div>}
                      <div className="small">{say("未交件数", "Items awaiting handover")}: {r.handover_summary.pending_item_count ?? say("待核", "Unverified")}</div>
                      {r.requires_manual_risk_review && <div className="small">{say("最近交接", "Last handover")}: {r.handover_summary.latest_handover_at
                        ? new Date(r.handover_summary.latest_handover_at).toLocaleString(locale) : say("待核", "Unverified")}</div>}
                      {r.handover_summary.charges.length > 0 && <details>
                        <summary>{say("退款分摊", "Refund allocations")} ({r.handover_summary.charges.length})</summary>
                        {r.handover_summary.charges.map((charge: Row) => <div key={charge.obligation_no} className="small">
                          {charge.obligation_no} · {r.currency} {(charge.amount_cents / 100).toFixed(2)}
                        </div>)}
                      </details>}
                    </>}
                  </div>,
                  r.state === "requested" && rfLoad.data?.can_approve_refund && !r.is_requester ?
                    <details key={`${r.id}:${r.revision}:${r.handover_review_token ?? ""}`}>
                      <summary>{say("独立复核", "Review")}</summary>
                      <Form idempotent disabled={rfLoad.refreshing} label={say("确认决定", "Confirm decision")} run={async (data, key) => {
                        const confirmed = data.get("decision") === "approve_handover";
                        try {
                          await request(`/staff/billing/refunds/${r.id}/decision`, "POST", {
                            decision: confirmed ? "approve" : data.get("decision"),
                            revision: r.revision, reason: String(data.get("reason")).trim(),
                            ...(confirmed ? { handover_review_token: r.handover_review_token } : {}),
                          }, key);
                        } catch (error) {
                          if (!(error instanceof RequestError) || error.code !== "VERSION_CONFLICT") throw error;
                          setFeedback({ source: "refunds", error: say("退款或交接记录已更新。请核对最新出库风险后重新决定。",
                            "Refund or handover details changed. Review the latest dispatch risk before deciding again.") });
                          reloadRefunds();
                          return;
                        }
                        setFeedback({ source: "refunds", status: say("复核决定已保存。批准的退款须等待渠道确认。", "Decision saved. Approved refunds await provider confirmation.") });
                        reloadAll();
                      }}>
                        <label>{say("复核决定", "Decision")}<select name="decision" defaultValue="" required>
                          <option value="" disabled>{say("请选择", "Choose")}</option>
                          {r.requires_manual_risk_review
                            ? <option value="approve_handover" disabled={!r.handover_review_token}>{say(
                              "已复核实物出库风险，批准并提交原商户", "I reviewed the dispatch risk. Approve and submit to the original merchant.")}</option>
                            : <option value="approve">{say("批准并提交原商户", "Approve and submit to original merchant")}</option>}
                          <option value="reject">{say("驳回", "Reject")}</option>
                        </select></label>
                        <label>{say("复核依据", "Decision reason")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                      </Form>
                    </details> : r.state === "requested" ? say("待他人复核", "Awaiting review") :
                      r.awaiting_provider_reconciliation ? <Tag key="pending" tone="red">{say("渠道结果未知，须对账，不可重发", "Unknown outcome. Reconcile, do not resend.")}</Tag> :
                      r.can_retry_original && rfLoad.data?.can_approve_refund && !r.is_requester ?
                        <details key={r.id}>
                          <summary>{say("原商户未提交，核对后恢复", "Not sent to merchant · review and resume")}</summary>
                          <p>{say("此前未取得原商户密钥，退款尚未提交。请先确认密钥恢复，且渠道没有其他在途退款。系统将复查原款余额，仅向原商户提交这笔已批准退款。",
                            "No original merchant key was available. Confirm access is restored and there is no pending refund at the provider. We’ll check the balance and submit the approved refund only to the original merchant.")}</p>
                          <Form idempotent label={say("核对并提交原退款（需 MFA）", "Verify and submit original refund (MFA)")} run={async (data, key) => {
                            await request(`/staff/billing/refunds/${r.id}/decision`, "POST", {
                              decision: "retry_original", revision: r.revision, reason: String(data.get("reason")).trim(),
                            }, key);
                            setFeedback({ source: "refunds", status: say("退款已排队，仍待原商户确认。", "Refund queued, awaiting original merchant confirmation.") });
                            reloadAll();
                          }}>
                            <label>{say("恢复依据", "Reason for resuming")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                          </Form>
                        </details> :
                      r.manual_followup_required ? say("需财务核对原商户，不可重复提交", "Finance review needed. Do not resubmit.") :
                      r.state === "succeeded" ? fmtCur(r.currency, r.net_cents) : "—",
                ]),
                ...disputes.slice(0, 10).map((d) => [
                  <span key="id" className="code">{d.provider_dispute_id}</span>,
                  <span key="m" className="code">{d.instance_code}</span>,
                  `${d.currency} ${(Number(d.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={d.state === "resolved_by_staff" ? "green" : "red"}>{d.state === "resolved_by_staff" ? say("已人工核销", "Resolved by staff") : d.state}</Tag>,
                  d.requires_manual_risk_review ? say("实物已出库：人工风险复核", "Already dispatched: manual risk review required") : say("在仓冻结", "Held in warehouse"),
                  "—",
                ]),
              ]}
            />
          </div>
        )}
        <details style={{ marginTop: 14 }}>
          <summary className="button sm">{say("手工财务调账与冲销登记", "Manual Billing Adjustment & Write-off")}</summary>
          <Form
            label={say("提交调账凭证", "Record Billing Adjustment")}
            run={async (f) => {
              const delta = Number(text(f, "delta_cents"));
              await request("/staff/billing/adjustments", "POST", {
                adjustment_kind: text(f, "adjustment_kind"),
                currency: text(f, "currency"),
                delta_cents: delta,
                reason: text(f, "reason"),
                ...(text(f, "org_id") ? { org_id: text(f, "org_id") } : {}),
                ...(text(f, "obligation_id") ? { obligation_id: text(f, "obligation_id") } : {}),
                ...(text(f, "payment_intent_id") ? { payment_intent_id: text(f, "payment_intent_id") } : {}),
                ...(text(f, "merchant_instance_id") ? { merchant_instance_id: text(f, "merchant_instance_id") } : {}),
              });
              setFeedback({
                source: "refunds",
                status: say("手工调账分录已记入不可变账本。", "Manual billing adjustment recorded."),
              });
              refreshReconciliation();
            }}
          >
            <div className="grid two">
              <label>{say("调账类型", "Adjustment Kind")}
                <select name="adjustment_kind" defaultValue="reconciliation_writeoff">
                  <option value="reconciliation_writeoff">{say("对账平账核销", "Reconciliation write-off")}</option>
                  <option value="fee_adjustment">{say("网关手续费调整", "Fee adjustment")}</option>
                  <option value="fx_variance">{say("汇兑损益调整", "FX variance")}</option>
                  <option value="goodwill_credit">{say("商誉减免贷项", "Goodwill credit")}</option>
                </select>
              </label>
              <label>{say("币种", "Currency")}
                <select name="currency" defaultValue="USD">
                  <option value="USD">USD</option>
                  <option value="CNY">CNY</option>
                </select>
              </label>
            </div>
            <div className="grid two">
              <label>{say("变动金额（最小单位分，可正可负非零）", "Delta (minor cents, non-zero integer)")}
                <input name="delta_cents" type="number" required placeholder="-500" />
              </label>
              <label>{say("原因说明", "Reason")}<input name="reason" required minLength={4} maxLength={500} /></label>
            </div>
            <div className="grid two">
              <label>{say("客户组织 UUID（选填）", "Org UUID (optional)")}<input name="org_id" /></label>
              <label>{say("应收单 UUID（选填）", "Obligation UUID (optional)")}<input name="obligation_id" /></label>
            </div>
          </Form>
        </details>
        <details style={{ marginTop: 10 }}>
          <summary className="button sm">{say("批量导入物流/包材实付成本 (JSON)", "Batch Import Carrier & Packing Costs (JSON)")}</summary>
          <Form
            label={say("导入物流与包材成本", "Import Cost Rows")}
            run={async (f) => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(text(f, "rows_json"));
              } catch {
                throw new Error(say("请输入合法的 JSON 数组。", "Provide a valid JSON array."));
              }
              if (!Array.isArray(parsed) || parsed.length === 0) {
                throw new Error(say("JSON 必须为非空数组。", "JSON must be a non-empty array."));
              }
              const res = await request("/staff/billing/costs/import", "POST", { rows: parsed });
              setFeedback({
                source: "refunds",
                status: say(
                  `批量导入完成：成功 ${res.imported_count ?? 0} 条，拒绝 ${res.rejected_count ?? 0} 条。`,
                  `Cost batch import finished: ${res.imported_count ?? 0} imported, ${res.rejected_count ?? 0} rejected.`,
                ),
              });
              refreshReconciliation();
            }}
          >
            <label>
              {say("成本明细 JSON 数组（每项含 external_channel、external_ref、amount_cny_cents 等）", "Cost entries JSON array (external_channel, external_ref, amount_cny_cents, ...)")}
              <textarea name="rows_json" rows={4} required placeholder='[{"cost_kind":"carrier_shipping","external_channel":"cainiao_manual","external_ref":"SF-001","currency":"CNY","amount_cents":1200,"note":"Express batch"}]' />
            </label>
          </Form>
        </details>
      </Panel>
    </div>
  );
}
