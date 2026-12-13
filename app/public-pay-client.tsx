"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ErrorBlock, Panel, Table, Tag, request, stamp, useLoad, type Row } from "./ui";
import { useLocale, WorkspaceLanguageSwitcher } from "./i18n-client";

const TONE_BY_STATUS: Record<string, "green" | "yellow" | "red" | "gray"> = {
  payable: "yellow",
  payment_review: "yellow",
  paid: "green",
  expired: "gray",
  quote_expired: "gray",
  revoked: "red",
  superseded: "gray",
  canceled: "red",
  in_dispute: "red",
};

const STATUS_LABELS: Record<string, [string, string]> = {
  payable: ["待付款", "Awaiting payment"], payment_review: ["付款待核", "Payment under review"],
  paid: ["已付款", "Paid"], expired: ["已过期", "Expired"], quote_expired: ["报价已过期", "Quote expired"],
  revoked: ["已撤销", "Revoked"], superseded: ["已替换", "Replaced"], canceled: ["已取消", "Canceled"],
  in_dispute: ["有争议", "In dispute"],
};

export function PublicPayClient({ token }: { token: string }) {
  const { locale } = useLocale();
  const copy = (cn: string, en: string) => locale === "zh-CN" ? cn : en;
  const { data: loaded, error, denied, interrupted, refreshing, reload } = useLoad(`/public/pay/${encodeURIComponent(token)}`);
  // A failed refresh must not keep an earlier offer actionable.
  const unavailable = Boolean(error || denied || interrupted);
  const data = unavailable ? undefined : loaded;
  const [checkoutOutcome, setCheckoutOutcome] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [payErr, setPayErr] = useState("");
  const [notice, setNotice] = useState("");
  const clickKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("checkout") ?? "";
      setCheckoutOutcome(q);
    }
  }, []);

  const stmt = data?.statement as Row | undefined;
  const items: Row[] = data?.items ?? [];
  const status = String(data?.status ?? "");
  const availableProviders: string[] = data?.available_providers ?? [];
  const mayRequestFreshQuote = ["expired", "quote_expired", "revoked", "superseded", "canceled"].includes(status);
  const fmtMoney = (currency: string | undefined, cents: unknown) =>
    `${currency ?? "USD"} ${(Number(cents ?? 0) / 100).toFixed(2)}`;

  async function handleCheckout() {
    if (submitting || refreshing || status !== "payable" || data?.processing_payment ||
        !availableProviders.includes("stripe")) return;
    setPayErr("");
    setNotice("");
    setSubmitting(true);
    const idempotencyKey = clickKeyRef.current ?? crypto.randomUUID();
    clickKeyRef.current = idempotencyKey;
    try {
      const res = await request(
        `/public/pay/${encodeURIComponent(token)}/checkout`,
        "POST",
        { provider: "stripe" },
        idempotencyKey,
      );
      if (res?.checkout_url) {
        window.location.href = String(res.checkout_url);
        return;
      }
      setNotice(copy("收银台已启动。", "Checkout session initialized."));
      reload();
    } catch (e) {
      setPayErr(e instanceof Error ? e.message : copy("无法打开收银台。", "Failed to start payment checkout."));
      clickKeyRef.current = null;
      reload();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main id="main-content" className="shell public-shell">
      <div className="page-head">
        <div className="row between flexwrap">
          <p className="eyebrow">{copy("QC WAREHOUSE / 查看与支付 · PAGE-C27", "QC WAREHOUSE / LIMITED REVIEW & PAY · PAGE-C27")}</p>
          <WorkspaceLanguageSwitcher />
        </div>
        <h1>{copy("账单核对与安全支付", "Statement Review & Secure Payment")}</h1>
        <p className="muted">
          {copy("此页只读。查看账单不会扣款，也不会公开私人账户记录、质检报告或收件街道地址。",
            "Viewing this summary does not start payment or expose private account records, inspection reports, or shipping street addresses.")}
        </p>
      </div>

      {unavailable && (
        <Panel title={copy("付款链接暂不可用", "Payment link unavailable")}>
          <ErrorBlock error={error ?? copy("无法读取当前付款状态，请刷新重试。", "The current payment status is unavailable. Refresh to try again.")} />
          <div className="row flexwrap" style={{ gap: 10, marginTop: 12 }}>
            <Link className="button primary" href="/login">{copy("登录 QC Warehouse", "Sign in to QC Warehouse")}</Link>
            <button type="button" className="button" onClick={reload}>{copy("重试", "Retry")}</button>
          </div>
        </Panel>
      )}

      {!data && !unavailable && <p role="status">{copy("正在加载账单…", "Loading billing statement…")}</p>}

      {data && stmt && (
        <Panel
          title={copy(`账单 ${stmt.statement_no}`, `Statement ${stmt.statement_no}`)}
          subtitle={copy(`链接 ${data.link_code} · 商户 ${stmt.merchant_label}`, `Link ${data.link_code} · Merchant ${stmt.merchant_label}`)}
          badge={<Tag tone={TONE_BY_STATUS[status] ?? "gray"}>
            {copy(...(STATUS_LABELS[status] ?? ["状态待确认", "Status unconfirmed"]))}
          </Tag>}
        >
          {status === "payment_review" && (
            <p role="status" className="notice">
              {copy("付款正在核对，请勿重复支付。请刷新查看进展，或登录账单页面跟进。",
                "We’re checking this payment. Do not pay again. Refresh for an update or sign in to view your billing history.")}
            </p>
          )}
          {checkoutOutcome === "success" && status === "payable" && (
            <p role="status" className="notice">
              {copy("已提交收银台操作。入账确认前不会解锁服务。可稍后刷新，或登录查看账单状态。",
                "Checkout submitted. Services remain locked until payment is confirmed. Refresh shortly or sign in to view the billing status.")}
            </p>
          )}
          {checkoutOutcome === "cancelled" && status === "payable" && (
            <p role="status" className="notice">
              {copy("你已离开 Stripe 收银台。若仍显示可付，可在到期前核对并付款。",
                "You left Stripe Checkout. If payment is still available below, you can review and pay before the link expires.")}
            </p>
          )}
          {payErr && <ErrorBlock error={payErr} />}
          {notice && <p role="status" className="notice">{notice}</p>}

          <dl className="grid cols3" style={{ marginTop: 10 }}>
            <div>
              <dt>{copy("账单金额", "Statement total")}</dt>
              <dd className="code">{fmtMoney(stmt.currency, stmt.total_cents)}</dd>
            </div>
            <div>
              <dt>{copy("有效期至", "Valid until")}</dt>
              <dd>{stamp(data.expires_at)}</dd>
            </div>
            <div>
              <dt>{copy("目的地城市", "Destination city")}</dt>
              <dd>{data.destination_city ?? "—"}</dd>
            </div>
          </dl>

          {items.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <h3>{copy("费用明细", "Fee breakdown")}</h3>
              <Table
                headers={[copy("用途", "Purpose"), copy("说明", "Description"), copy("订单号", "Order ref"), copy("金额", "Amount")]}
                rows={items.map((item, idx) => [
                  <span key={`p-${idx}`} className="code">{item.purpose}</span>,
                  <span key={`d-${idx}`}>{locale === "zh-CN" ? (item.description_zh ?? item.description_en) : item.description_en}</span>,
                  <span key={`o-${idx}`} className="code">{item.order_public_no ?? "—"}</span>,
                  fmtMoney(item.currency, item.amount_cents),
                ])}
              />
            </div>
          )}

          <div className="row flexwrap" style={{ gap: 10, marginTop: 16 }}>
            {status === "payable" && availableProviders.includes("stripe") && (
              <button
                type="button"
                className="button primary"
                disabled={submitting || refreshing || Boolean(data.processing_payment)}
                onClick={handleCheckout}
              >
                {submitting ? copy("正在打开 Stripe…", "Opening Stripe…") :
                  copy(`通过 Stripe 支付 ${fmtMoney(stmt.currency, stmt.total_cents)}`, `Pay ${fmtMoney(stmt.currency, stmt.total_cents)} via Stripe`)}
              </button>
            )}
            {status === "paid" && (
              <Tag tone="green">{copy("已付款，提醒已停止", "Paid; reminders stopped")}{stmt.paid_at ? ` (${stamp(stmt.paid_at)})` : ""}</Tag>
            )}
            {mayRequestFreshQuote && (
              <Link className="button primary" href="/account/billing">
                {copy("登录查看账单或申请新报价", "Sign in to view billing or request a fresh quote")}
              </Link>
            )}
            <Link className="button" href="/login">{copy("客户登录", "Customer sign in")}</Link>
            <button type="button" className="button" onClick={reload}>{copy("刷新状态", "Refresh status")}</button>
          </div>
        </Panel>
      )}
    </main>
  );
}
