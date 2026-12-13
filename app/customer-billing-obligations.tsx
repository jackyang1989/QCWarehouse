"use client";

import Link from "next/link";
import { ContactSupport } from "./customer-support";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { billingStatementRowId, ownedBillingStatementTarget } from "./billing-statement-navigation";
import { useLocale } from "./i18n-client";
import { formatCurrencyFact,localizeErrorCode } from "../packages/core/i18n/messages";
import { Action, Empty, ErrorBlock, Panel, RequestError, Table, Tag, request, useLoad, type Row } from "./ui";

const purposes:Record<string,[string,string]>={
  inspection:["质检","Inspection"], scope_addition:["追加范围","Additional scope"], domestic_freight:["国内运费","Domestic freight"],
  seller_return:["退商运费","Seller return freight"], packing_handling:["打包与作业费","Packing and handling"],
  overdue_storage:["逾期仓储费","Overdue storage"], reference_sealing:["确认样封存","Sample sealing"],
  reference_renewal:["确认样续存","Sample renewal"], customer_reinspection:["客户申请复检","Customer-requested reinspection"],
};
const statuses:Record<string,[string,string]>={
  estimated:["估算","Estimate"], pending_confirmation:["待确认","Pending confirmation"], open:["待付款","Awaiting payment"],
  processing:["付款处理中","Payment processing"], partially_paid:["部分已付","Partially paid"], paid:["已结清","Settled"],
  failed:["付款未完成","Payment failed"], cancelled:["已取消","Cancelled"], expired:["已过期","Expired"],
  superseded:["已替代","Replaced"], refunding:["退款中","Refund pending"], partially_refunded:["部分退款","Partially refunded"],
  refunded:["已退款","Refunded"], disputed:["款项争议待核","Payment disputed"],
};
export function CustomerUnifiedBillingObligationsPanel({ demo = false }: { demo?: boolean }) {
  const { locale }=useLocale();
  const requestedStatement = useSearchParams().get("statement");
  const focusedStatement = useRef<string | null>(null);
  const l=(zh:string,en:string)=>locale==="zh-CN"?zh:en;
  const label=(map:Record<string,[string,string]>,key:unknown)=>{
    const names=typeof key==="string"&&Object.hasOwn(map,key)?map[key]:null;
    return names?l(...names):l("待核实","Not confirmed");
  };
  const money=(value:number|string|null|undefined,currency:string="USD")=>value==null?"—":formatCurrencyFact(Number(value),currency==="CNY"?"CNY":"USD",locale);
  const failure=(error:unknown,fallback:string)=>error instanceof RequestError?localizeErrorCode(error.code,locale,locale==="zh-CN"?fallback:error.message):fallback;
  const { data, error, denied, interrupted, refreshing, reload } = useLoad("/me/billing/unified");
  const paymentChannels=useLoad("/me/payment-channels");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [provider, setProvider] = useState<"stripe" | "paypal_manual">("stripe");
  const [busyMsg, setBusyMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");
  const [issuedPayUrl, setIssuedPayUrl] = useState("");
  const [issuedLinkId, setIssuedLinkId] = useState("");
  const [issuedStatementId, setIssuedStatementId] = useState("");

  const obligations: Row[] = data?.obligations ?? [];
  const statements: Row[] = data?.statements ?? [];
  const mayPay = (st: Row) => !refreshing && !error && !denied && !interrupted &&
    st.state === "open" && st.payment_review_required === false;
  const showIssuedPayUrl = Boolean(issuedPayUrl && statements.some(s => s.id === issuedStatementId && mayPay(s)));
  const statementListReady = Boolean(data && Array.isArray(data.statements) && !refreshing && !error && !denied && !interrupted);
  const targetRow = statementListReady ? ownedBillingStatementTarget(requestedStatement, statements) : undefined;
  useEffect(() => {
    if (!requestedStatement) { focusedStatement.current = null; return; }
    if (!targetRow || focusedStatement.current === targetRow) return;
    const row = document.getElementById(targetRow);
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    focusedStatement.current = targetRow;
  }, [requestedStatement, targetRow]);
  const reviewingStatements = new Set(statements.filter(s => s.payment_review_required === true).map(s => s.id));
  const currencyTotals=(["USD","CNY"] as const).flatMap(currency=>{
    const rows=obligations.filter(ob=>ob.currency===currency);
    if(!rows.length)return [];
    const openRows = rows.filter(ob => ["open", "partially_paid"].includes(ob.state) && !ob.free_authorization);
    const balance = (ob: Row) => Math.max(0, Number(ob.amount_cents ?? 0) - Number(ob.paid_cents ?? 0) - Number(ob.waived_cents ?? 0));
    return [{
      currency,
      open:openRows.reduce((sum, ob) => sum + balance(ob), 0),
      reviewing:openRows.filter(ob => reviewingStatements.has(ob.active_statement_id))
        .reduce((sum, ob) => sum + balance(ob), 0),
      netPaid:rows.reduce((sum,ob)=>sum+Math.max(0,Number(ob.paid_cents??0)-Number(ob.refunded_cents??0)),0),
      waived:rows.reduce((sum,ob)=>sum+Number(ob.waived_cents??0),0),
    }];
  });
  const channelRows:Row[]=paymentChannels.data?.channels??[];
  const stripeAvailable=channelRows.some(c=>c.provider_key==="stripe"&&c.available===true)&&!paymentChannels.error;
  const paypalAvailable=channelRows.some(c=>c.provider_key==="paypal_manual"&&c.available===true)&&!paymentChannels.error;
  const effectiveProvider=provider==="paypal_manual"&&paypalAvailable?"paypal_manual":"stripe";
  const paymentAvailable=effectiveProvider==="paypal_manual"?paypalAvailable:stripeAvailable;
  const currentlySelected=obligations.filter(ob=>selectedIds.includes(ob.id)&&ob.state==="open"&&!ob.free_authorization&&!ob.active_statement_id);


  function toggleId(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  return (
    <div id="unified-receivables-panel" style={{ marginTop: 18 }}>
      <Panel
        title={l("账单与付款","Billing and payments")}
        subtitle={l("查看质检、运费、打包与仓储应收。相同收款主体和币种的待付款项可合成账单。","Review inspection, freight, packing and storage charges. Combine open charges only if their currency and merchant match.")}
        badge={<button type="button" className="button sm" onClick={()=>{reload();paymentChannels.reload();}}>{l("刷新","Refresh")}</button>}
      >
        {error && <ErrorBlock error={error} />}
        {errMsg && <ErrorBlock error={errMsg} />}
        {requestedStatement !== null && statementListReady && !targetRow &&
          <p role="status" className="notice">{l("在当前账户的账单列表中找不到所链接的账单。",
            "The linked statement is not in this account’s current billing list.")}</p>}
        {busyMsg && <p role="status" className="notice">{busyMsg}</p>}
        {!error && !denied && !interrupted && (showIssuedPayUrl || issuedLinkId) && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <div className="row flexwrap" style={{ gap: 8, alignItems: "center" }}>
              {showIssuedPayUrl && <>
                <span className="small">{l("无需登录的限用途付款链接","Limited-use payment link (no sign-in required)")}:</span>
                <code className="code" style={{overflowWrap:"anywhere",minWidth:0}}>{issuedPayUrl}</code>
              </>}
              {issuedLinkId && (
                <Action
                  sm
                  run={async () => {
                    await request(`/me/billing/payment-links/${issuedLinkId}/revoke`, "POST", { reason: "Customer revoked payment link" });
                    setIssuedPayUrl("");
                    setIssuedLinkId("");
                    setIssuedStatementId("");
                    setBusyMsg(l("付款链接已撤销。","Payment link revoked."));
                    reload();
                  }}
                >
                  {l("撤销付款链接","Revoke payment link")}
                </Action>
              )}
            </div>
          </div>
        )}

        {currencyTotals.length>0&&<div className="stack" style={{gap:8,marginBottom:12}}>
          <small className="muted">{l("当前列表汇总，按币种分别计算","Visible charges, totals shown separately by currency")}</small>
          {currencyTotals.map(t=><div key={t.currency} className="row flexwrap" style={{gap:8}}>
            <strong>{t.currency}</strong>
            <Tag tone="yellow">{l("未结应收","Outstanding charges")} · {money(t.open,t.currency)}</Tag>
            {t.reviewing > 0 && <Tag tone="yellow">{l("其中付款待核","Of which: payment under review")} · {money(t.reviewing,t.currency)}</Tag>}
            <Tag tone="green">{l("扣除退款后实收","Received after refunds")} · {money(t.netPaid,t.currency)}</Tag>
            <Tag tone="blue">{l("已免金额","Waived amount")} · {money(t.waived,t.currency)}</Tag>
          </div>)}
        </div>}

        {obligations.length === 0 ? (
          <Empty>{error?l("暂无法读取应收记录。","Charges are not available right now."):!data?l("正在读取账单…","Loading billing…"):l("暂无额外应收记录。","No additional billing charges yet.")}</Empty>
        ) : (
          <>
            <Table
              headers={[l("选择","Select"),l("应收编号","Charge"),l("费用用途","Purpose"),l("关联委托","Order"),l("金额","Amount"),l("账款状态","Payment status")]}
              rows={obligations.map((ob) => {
                const payable = ob.state === "open" && !ob.free_authorization && !ob.active_statement_id;
                const isRework=ob.rework_zero_fee===true;
                const isFree = Boolean(ob.free_authorization) || isRework;
                const purpose=isRework?l("平台承担的复检或报告重出","Platform-funded reinspection or report reissue"):
                  ob.purpose==="customer_reinspection"&&ob.source_ref_type==="support_ticket"
                    ?l("客服工单补充服务","Supplemental support service")
                    :label(purposes,ob.purpose);
                return [
                  <input
                    key="sel"
                    type="checkbox"
                    disabled={!payable}
                    checked={payable&&selectedIds.includes(ob.id)}
                    onChange={() => toggleId(ob.id)}
                    aria-label={l(`选择应收 ${ob.obligation_no}`,`Select charge ${ob.obligation_no}`)}
                  />,
                  <div key="id" className="cell-stack">
                    <strong className="code">{ob.obligation_no}</strong>
                    <small>{locale==="zh-CN"?ob.description_zh??"":ob.description_en??""}</small>
                  </div>,
                  <span key="p">{purpose}</span>,
                  ob.order_public_no ? (
                    <Link key="ord" className="code" href={`/orders/${ob.order_public_no}`}>{ob.order_public_no}</Link>
                  ) : (
                    "—"
                  ),
                  <strong key="amt">{money(ob.amount_cents,ob.currency)}</strong>,
                  <div key="st" className="cell-stack">
                    <Tag tone={isFree ? "blue" : ob.state === "paid" ? "green" : ob.state === "disputed" ? "red" : "yellow"}>
                      {isFree ? l("不向您收费","No charge to you") :
                        ob.state === "open" && reviewingStatements.has(ob.active_statement_id)
                          ? l("付款待核","Payment under review")
                          : ob.state === "open" ? l("未结应收","Outstanding charge") : label(statuses,ob.state)}
                    </Tag>
                    {ob.instance_code&&<small>{ob.instance_code}</small>}
                  </div>,
                ];
              })}
            />

            {currentlySelected.length > 0 && (
              <div className="row flexwrap" style={{ gap: 10, marginTop: 12 }}>
                <Action
                  primary
                  run={async () => {
                    setErrMsg("");
                    setBusyMsg("");
                    try {
                      const created = await request("/me/billing/statements", "POST", { obligation_ids: currentlySelected.map(ob=>ob.id) });
                      setSelectedIds([]);
                      setBusyMsg(l(`已创建合并账单 ${created.statement.statement_no}。`,`Created consolidated statement ${created.statement.statement_no}.`));
                      reload();
                    } catch (e) {
                      setErrMsg(failure(e,l("无法合并账单，请检查币种和收款主体。","Could not combine the charges. Check currency and merchant.")));
                    }
                  }}
                >
                  {l(`合并所选 ${currentlySelected.length} 笔应收`,`Combine ${currentlySelected.length} selected charges`)}
                </Action>
              </div>
            )}
          </>
        )}

        {statements.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <h3>{l("合并账单","Consolidated statements")}</h3>
            {statements.some(st=>st.state==="open")&&<div className="actions" style={{marginBottom:10}}>
              <label>{l("付款方式","Payment method")}{" "}
                <select value={effectiveProvider} onChange={e=>setProvider(e.target.value as "stripe"|"paypal_manual")}>
                  <option value="stripe" disabled={!stripeAvailable}>{l("银行卡或电子钱包（Stripe）","Card or wallet (Stripe)")}</option>
                  {paypalAvailable&&<option value="paypal_manual">{l("PayPal 人工账单（备用）","PayPal manual invoice (backup)")}</option>}
                </select>
              </label>
              {!paymentAvailable&&<span className="muted">{paymentChannels.data||paymentChannels.error?l("当前付款方式不可用。","The selected payment method is unavailable."):l("正在核对付款方式…","Checking payment methods…")}</span>}
            </div>}
            <Table
              headers={[l("账单","Statement"),l("收款主体","Merchant"),l("总额","Total"),l("状态","Status"),l("可用操作","Actions")]}
              rows={statements.map((st) => [
                <div key="no" id={billingStatementRowId(st.id)} tabIndex={-1} className="cell-stack">
                  <strong className="code">{st.statement_no}</strong>
                  <ContactSupport kind="statement" reference={st.id}/></div>,
                <span key="m" className="code">{st.instance_code}</span>,
                <strong key="tot">{money(st.total_cents,st.currency)}</strong>,
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "disputed" ? "red" : "yellow"}>
                  {st.state === "open" && st.payment_review_required === true ? l("付款待核", "Payment under review") : label(statuses,st.state)}
                </Tag>,
                mayPay(st) ? (
                  <div key="pay-actions" className="row flexwrap" style={{ gap: 6 }}>
                    <Action
                      primary
                      sm
                      disabled={!paymentAvailable}
                      run={async () => {
                        if(!paymentAvailable)return;
                        setErrMsg("");
                        try {
                          const co = await request(`/me/billing/statements/${st.id}/checkout`, "POST", { provider:effectiveProvider });
                          if (demo && co.intent?.id && effectiveProvider === "stripe") {
                            await request(`/me/billing/intents/${co.intent.id}/demo-pay`, "POST", {});
                            setBusyMsg(l(`测试账单 ${st.statement_no} 已结清。`,`Statement ${st.statement_no} settled in the sandbox.`));
                            reload();
                          } else if (co.checkout_url) {
                            window.location.href = co.checkout_url;
                          } else {
                            setBusyMsg(effectiveProvider==="paypal_manual"?l("已申请备用 PayPal 账单，请等待财务开具。","Backup PayPal invoice requested. Wait for finance to issue it."):l(`已建立 ${st.statement_no} 的付款请求。`,`Payment request created for ${st.statement_no}.`));
                            reload();
                          }
                        } catch (e) {
                          setErrMsg(failure(e,l("无法开始付款，请刷新后重试。","Could not start payment. Refresh and try again.")));
                        }
                      }}
                    >
                      {demo ? l("测试付款","Test payment") : effectiveProvider==="paypal_manual"?l("申请 PayPal 账单","Request PayPal invoice"):l("支付账单","Pay statement")}
                    </Action>
                    <Action
                      sm
                      disabled={!stripeAvailable}
                      run={async () => {
                        if(!stripeAvailable)return;
                        setErrMsg("");
                        try {
                          const res = await request(`/me/billing/statements/${st.id}/payment-links`, "POST", { purpose: "statement_checkout" });
                          setIssuedStatementId(st.id);
                          setIssuedPayUrl(res.payment_url ?? "");
                          setIssuedLinkId(res.link?.id ?? "");
                          setBusyMsg(l(`已生成 ${st.statement_no} 的限用途付款链接。`,`Generated a limited-use payment link for ${st.statement_no}.`));
                        } catch (e) {
                          setErrMsg(failure(e,l("无法生成付款链接。","Could not create a payment link.")));
                        }
                      }}
                    >
                      {l("生成可分享的付款链接","Create a shareable payment link")}
                    </Action>
                  </div>
                ) : (
                  <span key="done" className="small muted">{st.state === "open"
                    ? st.payment_review_required === true
                      ? l("付款正在核对，请勿重复支付。","We’re checking this payment. Do not pay again.")
                      : l("正在确认可付款状态","Checking payment availability")
                    : st.paid_at ? l("收据可用（非税务发票）","Receipt ready (not a tax invoice)") : label(statuses,st.state)}</span>
                ),
              ])}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}
