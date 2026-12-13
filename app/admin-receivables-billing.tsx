"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Action, Empty, ErrorBlock, Form, Panel, RequestError, Table, Tag, request, useLoad, type Row } from "./ui";
import { useLocale } from "./locale-context";

export function AdminUnifiedReceivablesPanel({ refreshVersion = 0, onRefreshPayments }: {
  refreshVersion?: number;
  onRefreshPayments?: () => void;
}) {
  const { locale } = useLocale();
  const label = (zh: string, en: string) => locale.startsWith("zh") ? zh : en;
  const obLoad = useLoad("/staff/billing/obligations");
  const recLoad = useLoad("/staff/billing/reconciliation");
  const rfLoad = useLoad("/staff/billing/refunds");
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");
  const [stripeCheck, setStripeCheck] = useState<{ status: string } | { error: string }>();
  const [costChannel, setCostChannel] = useState("cainiao_manual");
  const [costRef, setCostRef] = useState("");
  const [costCents, setCostCents] = useState("1200");
  const [costNote, setCostNote] = useState("Actual domestic parcel freight voucher");
  const [staffPayUrl, setStaffPayUrl] = useState("");

  const obligations: Row[] = obLoad.data?.obligations ?? [];
  const statements: Row[] = obLoad.data?.statements ?? [];
  const byMerchant: Row[] = recLoad.data?.by_merchant ?? [];
  const agingByCur: Row[] = recLoad.data?.receivables_aging_by_currency ?? [];
  const aging = recLoad.data?.receivables_aging ?? {};
  const receipts: Row[] = rfLoad.data?.receipts ?? [];
  const refunds: Row[] = rfLoad.data?.refunds ?? [];
  const pending: Row[] = rfLoad.error ? [] : rfLoad.data?.pending ?? [];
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
        subtitle="按收款商户实例与币种核对毛收入、平台网关手续费、渠道实结、人工录得快递/包材成本、原商户退款、争议冻结与账龄分布。"
        badge={<button type="button" className="button sm" onClick={refreshReconciliation}>刷新账务</button>}
      >
        {(obLoad.error || recLoad.error || rfLoad.error) && (
          <ErrorBlock error={obLoad.error ?? recLoad.error ?? rfLoad.error} />
        )}
        {err && <ErrorBlock error={err} />}
        {notice && <p role="status" className="notice">{notice}</p>}
        {staffPayUrl && (
          <p className="notice">
            已签发免登录账单链接（仅展示一次）：<code className="code">{staffPayUrl}</code>
          </p>
        )}

        {/* Keep the action and its single announcement ahead of rows that change on refresh. */}
        {(pending.length > 0 || stripeCheck) && <section style={{ marginTop: 14 }}>
          <h4>{pending.length > 0
            ? label("待原商户确认的收银台", "Checkouts awaiting original merchant confirmation")
            : label("上次 Stripe 对账结果", "Last Stripe reconciliation")}</h4>
          <p className="muted">{label("待核款项不计入实收。核对只读取原商户事件，不会扣款。已证实未付款的过期或失败会话不计入收款。已撤销、过期或重复的到账需另行处理。",
            "Pending payments are not booked as receipts. Checking reads the original merchant’s events without charging. Confirmed unpaid expirations or failures are not receipts. Canceled, late or duplicate receipts require separate review.")}</p>
          <div role="status" aria-atomic="true" className={stripeCheck && "status" in stripeCheck ? "notice" : undefined}>
            {stripeCheck && "status" in stripeCheck && stripeCheck.status}
          </div>
          {stripeCheck && "error" in stripeCheck && <ErrorBlock error={stripeCheck.error} />}
          {pending.length > 0 && rfLoad.data?.can_reconcile && <Action sm disabled={rfLoad.refreshing} run={async () => {
            setStripeCheck(undefined);
            try {
              const result = await request("/staff/finance/stripe/reconcile", "POST", {});
              setStripeCheck({ status: label(`本次共核查 ${result.checked} 笔，核实实收 ${result.reconciled} 笔、确定未付 ${result.confirmed_unpaid ?? 0} 笔，仍待核 ${result.still_pending} 笔。未确认的款项请保留工单。`,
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
                <small>{p.reason === "checkout_creation_unknown"
                  ? label("创建结果待核，请勿重复收款", "Creation unconfirmed. Do not charge again.")
                  : label("收银台已完成，待确认到账", "Checkout completed. Payment not yet confirmed.")}</small></div>,
              p.instance_code, fmtCur(p.currency, p.amount_cents), p.ticket_no,
            ])} />
        </section>}

        {recLoad.data && (agingByCur.length > 0 ? agingByCur : [aging]).map((ag, idx) => (
          <div key={String(ag.currency ?? idx)} className="row flexwrap" style={{ gap: 12, marginBottom: 10 }}>
            <Tag tone="gray">{ag.currency ?? "USD"}</Tag>
            <Tag tone="blue">0–7天待收: {fmtCur(ag.currency, ag.bucket_0_7d_cents)}</Tag>
            <Tag tone="yellow">8–30天待收: {fmtCur(ag.currency, ag.bucket_8_30d_cents)}</Tag>
            <Tag tone="yellow">31–60天逾期: {fmtCur(ag.currency, ag.bucket_31_60d_cents)}</Tag>
            <Tag tone="red">60天+逾期: {fmtCur(ag.currency, ag.bucket_over_60d_cents)}</Tag>
            <Tag tone="green">已核准零费/豁免: {fmtCur(ag.currency, ag.total_free_authorized_cents)}</Tag>
          </div>
        ))}

        {byMerchant.length > 0 && (
          <Table
            headers={["商户实例", "币种", "毛收入", "网关手续费", "实结净额", "直采快递/包材成本", "原商户已退", "争议冻结"]}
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
                {r.reconciliation_reason && <div><Tag tone="yellow">{label("未分配款", "Unapplied")}</Tag></div>}</div>,
              <div key="source">{r.instance_code}<br/><small>{r.confirmed_at ? new Date(r.confirmed_at).toLocaleString(locale) : label("日期待核", "Date pending")}</small></div>,
              <div key="amount">{fmtCur(r.currency, r.amount_cents)}<br/>{fmtCur(r.currency, r.refundable_cents)}</div>,
              <div key="balance">{fmtCur(r.currency, r.fee_cents)}<br/>{fmtCur(r.currency, r.net_cents)}
                {r.settled_at && r.settlement_currency !== r.currency && <small><br/>{label("原币实结", "Settled")} {fmtCur(r.settlement_currency, r.net_minor)}</small>}</div>,
              r.refundable_cents > 0 && rfLoad.data?.can_request_refund ? (
                <details key={r.id + ":" + r.refundable_cents}>
                  <summary>{label("申请原路退回", "Request refund")}</summary>
                  <Form idempotent label={label("提交复核", "Submit for review")} run={async (data, key) => {
                    await request(`/staff/billing/intents/${r.id}/refunds`, "POST",
                      { amount_cents: Math.round(Number(data.get("amount")) * 100), reason: String(data.get("reason")).trim(),
                        target_merchant_instance_id: r.merchant_instance_id }, key);
                    setNotice(label("申请已提交，等待另一位授权人员复核。", "Submitted for independent review."));
                    reloadAll();
                  }}>
                    <label>{label("退款金额", "Refund")} ({r.currency})
                      <input name="amount" type="number" required min="0.01" step="0.01" max={r.refundable_cents / 100}
                        defaultValue={(r.refundable_cents / 100).toFixed(2)} /></label>
                    <label>{label("退款依据", "Reason")}<textarea name="reason" minLength={3} maxLength={500} required /></label>
                  </Form>
                </details>
              ) : <span key="state">{r.state}</span>,
            ])}/>
          </section>
        )}

        <div className="card" style={{ padding: 12, marginTop: 14 }}>
          <strong>补录外部实际承运商/包材成本凭证（禁止将毛收等同现金/净利润）</strong>
          <div className="row flexwrap" style={{ gap: 8, marginTop: 8 }}>
            <input value={costChannel} onChange={(e) => setCostChannel(e.target.value)} placeholder="渠道 (cainiao_manual)" />
            <input value={costRef} onChange={(e) => setCostRef(e.target.value)} placeholder="外部运单/账单号（防重）" />
            <input value={costCents} onChange={(e) => setCostCents(e.target.value)} placeholder="金额(分 cents)" />
            <input value={costNote} onChange={(e) => setCostNote(e.target.value)} placeholder="凭证说明" />
            <Action
              primary
              sm
              run={async () => {
                setErr("");
                setNotice("");
                try {
                  await request("/staff/billing/costs", "POST", {
                    cost_kind: "carrier_freight",
                    external_channel: costChannel.trim(),
                    ...(costRef.trim() ? { external_ref: costRef.trim() } : {}),
                    cost_cents: Number(costCents),
                    voucher_note: costNote.trim(),
                  });
                  setNotice("已记录实际外部成本流水。");
                  setCostRef("");
                  reloadAll();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "录入成本失败。");
                }
              }}
            >
              登记成本
            </Action>
          </div>
        </div>

        <div style={{ marginTop: 14 }}>
          <h4>统一应收义务流水 ({obligations.length})</h4>
          {obligations.length === 0 ? (
            <Empty>暂无独立应收义务记录。</Empty>
          ) : (
            <Table
              headers={["义务编号", "用途", "商户实例", "金额", "已付 / 豁免", "状态"]}
              rows={obligations.slice(0, 20).map((o) => [
                <span key="no" className="code">{o.obligation_no}</span>,
                <span key="p">{o.purpose}{o.rework_zero_fee ? " (平台返工$0)" : ""}</span>,
                <span key="m" className="code">{o.instance_code ?? "—"}</span>,
                `${o.currency} ${(Number(o.amount_cents) / 100).toFixed(2)}`,
                `付 ${(Number(o.paid_cents ?? 0) / 100).toFixed(2)} · 豁 ${(Number(o.waived_cents ?? 0) / 100).toFixed(2)}`,
                <Tag key="st" tone={o.state === "paid" ? "green" : o.state === "disputed" ? "red" : "yellow"}>{o.state}</Tag>,
              ])}
            />
          )}
        </div>

        {statements.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <h4>二次合并账单与免登录链接 ({statements.length})</h4>
            <Table
              headers={["账单号", "商户", "金额", "状态", "免登录链接操作"]}
              rows={statements.slice(0, 12).map((st) => [
                <span key="no" className="code">{st.statement_no}</span>,
                <span key="m" className="code">{st.instance_code}</span>,
                fmtCur(st.currency, st.total_cents),
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "open" ? "yellow" : "gray"}>{st.state}</Tag>,
                st.state === "open" ? (
                  <Action
                    key="lnk"
                    sm
                    run={async () => {
                      setErr("");
                      try {
                        const res = await request(`/staff/billing/statements/${st.id}/payment-links`, "POST", { purpose: "statement_checkout" });
                        setStaffPayUrl(res.payment_url ?? "");
                        setNotice(`已为 ${st.statement_no} 生成签名免登录链接 ${res.link?.link_code ?? ""}。`);
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : "生成免登录链接失败。");
                      }
                    }}
                  >
                    生成付款链接
                  </Action>
                ) : (
                  <span key="done" className="small muted">{st.state}</span>
                ),
              ])}
            />
          </div>
        )}

        {(refunds.length > 0 || disputes.length > 0) && (
          <div style={{ marginTop: 14 }}>
            <h4>二次账单原商户退款（{refunds.length}）与争议（{disputes.length}）</h4>
            <Table
              headers={["账单 / 争议", "原商户", "金额", "状态", "实物交接风险", label("复核 / 实结净额", "Review / settled net")]}
              rows={[
                ...refunds.map((r) => [
                  <div key="ref"><strong>{r.statement_no}</strong><br/>{r.customer}
                    <br/><small>{r.source === "provider_dashboard" ? label("渠道发起", "Provider initiated") : r.reason}</small></div>,
                  <span key="m" className="code">{r.instance_code}</span>,
                  `${r.currency} ${(Number(r.amount_cents) / 100).toFixed(2)}`,
                  <Tag key="st" tone={r.state === "succeeded" ? "green" : r.state === "rejected" ? "red" : "yellow"}>{r.state}</Tag>,
                  r.requires_manual_risk_review ? "实物已出库：人工风险复核" : r.reconciliation_reason ? "未分配款" : "未标记交接风险",
                  r.state === "requested" && rfLoad.data?.can_approve_refund && !r.is_requester ?
                    <details key={r.id}>
                      <summary>{label("独立复核", "Review")}</summary>
                      <Form idempotent label={label("确认决定", "Confirm decision")} run={async (data, key) => {
                        await request(`/staff/billing/refunds/${r.id}/decision`, "POST", {
                          decision: data.get("decision"), revision: r.revision, reason: String(data.get("reason")).trim(),
                        }, key);
                        setNotice(label("复核决定已保存。批准的退款须等待渠道确认。", "Decision saved. Approved refunds await provider confirmation."));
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
                            setNotice(label("退款已排队，仍待原商户确认。", "Refund queued, awaiting original merchant confirmation."));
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
                  <Tag key="st" tone={d.state === "resolved_by_staff" ? "green" : "red"}>{d.state}</Tag>,
                  d.requires_manual_risk_review ? "实物已出库：人工风险复核" : "在仓冻结",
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
