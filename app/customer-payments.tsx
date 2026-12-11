"use client";

import { useState } from "react";
import { formatCurrencyFact, localizeErrorCode } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Form, request, RequestError, Tag, text, upload, useLoad, type Row } from "./ui";

export function CustomerMultiChannelPaymentPanel({
  chargeId,
  quoteRevision,
  amountCents,
  demo = false,
  latestAttempt,
  paymentLocked=false,
  onStripePay,
  onUpdated,
}: {
  chargeId: string;
  quoteRevision: number;
  amountCents: number;
  demo?: boolean;
  latestAttempt?: Row | null;
  paymentLocked?:boolean;
  onStripePay: (chargeId: string, quoteRevision: number) => Promise<void>;
  onUpdated?: () => void;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (chinese: string, english: string) => zh ? chinese : english;
  const amount = formatCurrencyFact(amountCents, "USD", locale);
  const channelsLoad = useLoad(`/me/payment-channels?charge_id=${encodeURIComponent(chargeId)}`);
  const channels: Row[] = channelsLoad.data?.channels ?? [];
  const stripeChannel = channels.find((c) => c.provider_key === "stripe");
  const paypalChannel = channels.find((c) => c.provider_key === "paypal_manual");
  const resolvedAttempt = channelsLoad.data ? channelsLoad.data.active_attempt : latestAttempt ?? null;

  const [payerEmail, setPayerEmail] = useState(String(resolvedAttempt?.payer_email ?? ""));
  const [notice, setNotice] = useState<string>("");
  const [err, setErr] = useState<string>("");

  const activeManual=resolvedAttempt?.provider==="paypal_manual"&&resolvedAttempt.state!=="canceled"?resolvedAttempt:null;
  const manualFinal=Boolean(activeManual&&["succeeded","partially_refunded","refunded"].includes(activeManual.state));
  const locked=paymentLocked||Boolean(activeManual?.reconciliation_required||activeManual?.customer_reported_at||activeManual?.state==="processing");
  const showPaypalCard = Boolean(paypalChannel?.available || activeManual);

  async function requestPaypal() {
    setErr("");
    setNotice("");
    try {
      const res = await request(`/charges/${chargeId}/paypal-invoice`, "POST", {
        ...(payerEmail.trim() ? { payer_email: payerEmail.trim() } : {}),
      });
      channelsLoad.reload();
      setNotice(
        res.external_invoice_no
          ? copy(`PayPal 账单 ${res.external_invoice_no} 已可付款。`, `PayPal invoice ${res.external_invoice_no} is ready to pay.`)
          : copy("已申请 PayPal 账单。财务开具账单后，您可在此付款。", "Invoice requested. You can pay here once finance issues it."),
      );
      onUpdated?.();
    } catch (e) {
      const fallback = copy("无法申请 PayPal 账单，请重试。", "Could not request the PayPal invoice. Try again.");
      setErr(e instanceof RequestError ? localizeErrorCode(e.code, locale, zh ? fallback : e.message) : fallback);
    }
  }

  return (
    <div className="payment-channel-box" style={{ marginTop: 12 }}>
      <div className="row between flexwrap" style={{ marginBottom: 8 }}>
        <strong>{copy("付款方式", "Payment methods")} · {amount}</strong>
        <span className="small muted">
          {copy("款项核实到账后会更新订单。", "Your order updates after payment is confirmed.")}
        </span>
      </div>

      {err && <ErrorBlock error={err} />}
      {channelsLoad.error&&<><ErrorBlock error={channelsLoad.error}/><button type="button" className="button sm" onClick={channelsLoad.reload}>
        {copy("重新载入付款方式", "Reload payment methods")}</button></>}
      {notice && <p role="status" className="notice">{notice}</p>}

      <div className="payment-channel-grid">
        <div className="card" style={{ padding: 14 }}>
          <div className="row between flexwrap" style={{ marginBottom: 6, gap: 6 }}>
            <strong>{copy("银行卡或电子钱包（Stripe）", "Card or wallet (Stripe)")}</strong>
            <Tag tone={stripeChannel?.available ? "green" : "yellow"}>
              {stripeChannel?.available
                ? demo ? copy("测试付款", "Test payment") : copy("可付款", "Available")
                : stripeChannel || channelsLoad.error ? copy("暂不可用", "Unavailable") : copy("正在检查", "Checking availability")}
            </Tag>
          </div>
          <p className="small muted" style={{ marginBottom: 10 }}>
            {!stripeChannel ? null : stripeChannel.available === false
              ? copy("当前无法通过 Stripe 付款。", stripeChannel.unavailable_reason ?? "Stripe payment is currently unavailable.")
              : demo
                ? copy("演示付款不会真实扣款。", "Test payments do not charge a card.")
                : copy("在 Stripe 收银台完成付款。", "Complete payment on Stripe Checkout.")}
          </p>
          <Action
            primary
            disabled={locked||!!channelsLoad.error||!stripeChannel?.available}
            run={async () => {
              setErr("");
              await onStripePay(chargeId, quoteRevision);
            }}
          >
            {demo ? copy("前往测试付款", "Continue to test payment") : copy("前往 Stripe 付款", "Pay with Stripe")}
          </Action>
        </div>

        {showPaypalCard && <div className="card" style={{ padding: 14 }}>
          <div className="row between flexwrap" style={{ marginBottom: 6, gap: 6 }}>
            <strong>{copy("PayPal 账单", "PayPal invoice")}</strong>
            <Tag tone={paypalChannel?.available === false ? "gray" : "blue"}>
              {copy("由财务核验", "Finance verification")}
            </Tag>
          </div>
          {!activeManual&&<p className="small muted" style={{ marginBottom: 10 }}>
            {copy("申请账单后可通过 PayPal 付款，财务核验后会更新订单。",
              "Request an invoice to pay via PayPal. Finance verifies the payment before updating your order.")}
          </p>}

          {!activeManual && (
            <div className="stack-tight">
              <label className="small">
                {copy("PayPal 账单邮箱（选填，默认使用账户邮箱）", "PayPal billing email (optional, defaults to your account email)")}
                <input
                  type="email"
                  value={payerEmail}
                  onChange={(e) => setPayerEmail(e.target.value)}
                  placeholder="billing@yourcompany.com"
                />
              </label>
              <Action
                disabled={locked||!!channelsLoad.error||!paypalChannel?.available}
                run={requestPaypal}
              >
                {copy("申请 PayPal 账单", "Request PayPal invoice")}
              </Action>
            </div>
          )}

          {activeManual && (
            <div className="stack-tight" style={{ borderTop: "1px solid var(--line)", paddingTop: 10 }}>
              <div className="row between flexwrap">
                <span className="small">
                  <strong>{copy("账单状态", "Invoice status")}</strong>{" "}
                  <Tag tone={activeManual.reconciliation_required?"yellow":activeManual.manual_state === "verified" ? "green" : activeManual.manual_state === "underpaid" ? "red" : "blue"}>
                    {activeManual.reconciliation_required ? copy("已收到款项，待核验", "Payment received, under review") :
                      activeManual.customer_reported_at&&!manualFinal ? copy("已提交付款资料，待核验", "Payment details submitted, under review") :
                      paypalInvoiceStatus(activeManual.manual_state??activeManual.state, locale)}
                  </Tag>
                </span>
                {activeManual.external_invoice_no && (
                  <code className="code mono-wrap">{copy("账单", "Invoice")} {activeManual.external_invoice_no}</code>
                )}
              </div>
              {activeManual.invoice_url&&activeManual.quote_payable!==false&&!manualFinal&&!locked&&(
                <p className="small">
                  <a href={activeManual.invoice_url} target="_blank" rel="noreferrer noopener" className="mono-wrap">
                    {copy("打开 PayPal 账单", "Open PayPal invoice")}
                  </a>
                </p>
              )}
              {activeManual.payer_email&&activeManual.external_invoice_no&&(
                <p className="small muted">{copy("账单邮箱", "Billing email")} <span className="mono">{activeManual.payer_email}</span></p>
              )}
              {activeManual.customer_reported_at && !manualFinal && (
                <p className="small">
                  {activeManual.customer_reported_tx_ref&&<>{copy("交易编号", "Transaction")} {activeManual.customer_reported_tx_ref} · </>}
                  {copy("等待财务独立核验。", "Awaiting independent finance verification.")}
                </p>
              )}
              {!manualFinal&&!activeManual.customer_reported_at&&(activeManual.external_invoice_no||activeManual.invoice_url)&&(
                <Form
                  label={copy("提交 PayPal 付款核验", "Submit PayPal payment for verification")}
                  run={async (f) => {
                    setErr("");
                    const pid = activeManual.payment_id ?? activeManual.id;
                    const proof = f.get("proof");
                    const transactionId=text(f,"tx_ref").trim();
                    let evidenceMediaId: string | undefined;
                    if (proof instanceof File && proof.size > 0) {
                      evidenceMediaId = await upload(proof, "attachment");
                    }
                    if(!transactionId&&!evidenceMediaId)throw new Error(copy("请填写 PayPal 交易编号或附上付款凭证。",
                      "Enter your PayPal transaction ID or attach the payment receipt."));
                    await request(`/me/payments/${pid}/report-paypal-paid`, "POST", {
                      ...(transactionId?{transaction_ref:transactionId}:{}),
                      ...(text(f, "note") ? { note: text(f, "note") } : {}),
                      ...(evidenceMediaId ? { evidence_media_id: evidenceMediaId } : {}),
                    });
                    setNotice(copy("已提交付款资料，等待财务核验。", "Payment details submitted for finance verification."));
                    channelsLoad.reload();
                    onUpdated?.();
                  }}
                >
                  <div className="filters-grid">
                    <label>
                      {copy("PayPal 交易编号", "PayPal transaction ID")}
                      <input name="tx_ref" />
                    </label>
                    <label>
                      {copy("付款凭证图片或 PDF（选填）", "Receipt image or PDF (optional)")}
                      <input type="file" name="proof" accept="image/jpeg,image/png,image/webp,application/pdf" />
                    </label>
                  </div>
                  <label>
                    {copy("给财务的备注", "Note for finance")}
                    <input name="note" />
                  </label>
                </Form>
              )}
            </div>
          )}
        </div>}
      </div>
    </div>
  );
}
export function paypalInvoiceStatus(state:string|undefined, locale: EnabledLocale = "en-US") {
  if (locale === "zh-CN") {
    const messages: Record<string, string> = {
      requested: "已申请账单", invoice_sent: "已开具账单", receipt_recorded: "已登记收款",
      underpaid: "付款低于账单金额", overpaid: "付款高于账单金额", verified: "已核验到账",
      rejected: "付款资料待修正", canceled: "账单已取消", processing: "核验中",
    };
    return state && messages[state] || "账单待处理";
  }
  const labels:Record<string,string>={
    requested:"Invoice requested",invoice_sent:"Invoice issued",receipt_recorded:"Receipt recorded",
    underpaid:"Amount below invoice",overpaid:"Amount above invoice",verified:"Receipt verified",
    rejected:"Receipt needs correction",canceled:"Invoice cancelled",processing:"Under review",
  };
  return (state&&labels[state])||"Invoice pending";
}
