"use client";

import type { SpecialInspectionCheck } from "../packages/core/special-inspection";
import Link from "next/link";
import { useState } from "react";
import { localizePublicPath, type EnabledLocale } from "../packages/core/locale-contract";
import { useLocale } from "./locale-context";
import { ErrorBlock, Panel, request, Tag, useLoad } from "./ui";

type ManualQuoteLine = {
  code: string;
  group_id?: string | null;
  service_type: string;
  product_type_code?: string | null;
  product_name_zh?: string;
  product_name_en?: string;
  label_en: string;
  label_zh: string;
  quantity: number;
  unit_cents: number;
  amount_cents: number;
  fulfillment_checks?: SpecialInspectionCheck[];
};

const QUOTE_STATUS = {
  sent: ["待您核对", "Ready for your review"],
  expired: ["已过期", "Expired"],
  declined: ["已拒绝", "Declined"],
  superseded: ["已由新版替代", "Replaced by a newer quote"],
  withdrawn: ["已撤回", "Withdrawn"],
  claimed: ["已认领", "Claimed"],
} as const;

type PublicManualQuotePayload = {
  quote_no: string;
  inquiry_public_no: string;
  contact_email_masked: string;
  version: number;
  status: keyof typeof QUOTE_STATUS;
  can_decline: boolean;
  can_claim_into_order: boolean;
  is_formal_order: boolean;
  payment_required_now: boolean;
  currency: string;
  locale: string;
  line_items: ManualQuoteLine[];
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  scope_summary_en: string;
  scope_summary_zh: string;
  exclusions_en: string;
  exclusions_zh: string;
  turnaround_business_days: number | null;
  terms_conditions_en: string;
  terms_conditions_zh: string;
  valid_until: string | null;
  sent_at: string | null;
  declined_at: string | null;
  declined_reason: string | null;
  withdrawn_at: string | null;
  snapshot_hash: string | null;
};

function fmtMoney(cents: number, currency: string) {
  const sym = currency === "CNY" ? "¥" : "$";
  return `${sym}${(cents / 100).toFixed(2)} ${currency}`;
}

function statusTone(status: string): "green" | "yellow" | "red" | "blue" | "outline" {
  if (status === "sent") return "green";
  if (status === "declined" || status === "withdrawn") return "red";
  if (status === "expired" || status === "superseded") return "yellow";
  if (status === "claimed") return "blue";
  return "outline";
}

// Use only the service on the selected revision / issued line. A product
// name, description or quantity cannot distinguish comparison from inspection.
export function manualQuoteServiceLabel(service: unknown, isZh: boolean) {
  switch (service) {
    case "inspection": return isZh ? "逐件质检" : "Item inspection";
    case "compare": return isZh ? "横向对比" : "Side-by-side comparison";
    case "reference_match": return isZh ? "确认样对照" : "Reference matching";
    case "custom_manual": return isZh ? "定制质检" : "Custom inspection";
    default: return isZh ? "服务类型待核实" : "Service not verified";
  }
}

export function PublicQuoteRows({lines, currency, isZh}: {
  lines: ManualQuoteLine[]; currency: string; isZh: boolean;
}) {
  return (
    <tbody>
      {lines.map((li, idx) => (
        <tr key={`${li.code}-${idx}`}>
          <td className="code">{li.code}</td>
          <td>
            <strong>{(isZh ? li.product_name_zh : li.product_name_en) || li.product_type_code ||
              (isZh ? "商品待核实" : "Product not verified")}</strong>
            <div>{manualQuoteServiceLabel(li.service_type, isZh)}</div>
            <div>{isZh ? li.label_zh : li.label_en}</div>
            {Boolean(li.fulfillment_checks?.length) && <ul>
              {li.fulfillment_checks!.map((check,index) => <li key={index}>
                <strong>{isZh ? check.label_zh : check.label_en}</strong>
                <div className="small">{isZh ? check.method_zh : check.method_en}
                {check.unit ? ` · ${check.unit}` : ""}{check.requires_photo ? (isZh ? " · 需原件照片" : " · Original photo required") : ""}</div>
              </li>)}
            </ul>}
          </td>
          <td>{li.quantity}</td>
          <td>{fmtMoney(li.unit_cents, currency)}</td>
          <td><strong>{fmtMoney(li.amount_cents, currency)}</strong></td>
        </tr>
      ))}
    </tbody>
  );
}

export function quoteTurnaround(days: number | null, isZh: boolean, pending: boolean) {
  if (days != null && Number.isSafeInteger(days) && days > 0 && days <= 120) {
    return isZh ? `${days} 个工作日` : `${days} business day${days === 1 ? "" : "s"}`;
  }
  if (!pending) return isZh ? "未确认" : "Not confirmed";
  return isZh ? "交期未确认。请先联系客服补正并重新报价，接受前请核实交期。"
    : "Turnaround unconfirmed. Ask support to reissue the quote and verify the turnaround before accepting.";
}

export function PublicManualQuotePage({ token, locale }: { token: string; locale: EnabledLocale }) {
  const { locale: ctxLocale } = useLocale();
  const activeLocale = locale ?? ctxLocale;
  const isZh = activeLocale === "zh-CN";
  const hrefFor = (base: string) => localizePublicPath(base, activeLocale);
  const { data, error, reload } = useLoad(`/public/manual-quotes/${encodeURIComponent(token)}`);
  const quote = data as PublicManualQuotePayload | undefined;

  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [declinedBanner, setDeclinedBanner] = useState<string | null>(null);

  async function handleDecline() {
    if (declineReason.trim().length < 2) {
      setActionError(isZh ? "请至少输入 2 个字的拒绝原因。" : "Please enter a brief decline reason (at least 2 characters).");
      return;
    }
    setSubmitting(true);
    setActionError(null);
    try {
      await request(
        `/public/manual-quotes/${encodeURIComponent(token)}/decline`,
        "POST",
        { reason: declineReason.trim() },
        crypto.randomUUID(),
      );
      setDeclinedBanner(
        isZh
          ? "您已明确拒绝该报价。本次操作已通知客服团队，不会产生任何订单或费用。"
          : "You have declined this quote. Our support desk has been notified; no order or charge was created.",
      );
      setDeclineOpen(false);
      reload();
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <div className="breadcrumb">
        <Link href={hrefFor("/")}>QC Warehouse</Link>
        <span aria-hidden="true">›</span>
        <strong>{isZh ? "结构化人工报价单（受控只读）" : "Structured Manual Quote (Read-Only)"}</strong>
      </div>

      {error && (
        <Panel title={isZh ? "无法打开报价链接" : "Quote Link Unavailable"}>
          <ErrorBlock error={error} />
          <p className="muted">
            {isZh
              ? "此链接可能无效、已失效或已被撤回。如需重新核价，请通过公开询价入口联系客服。"
              : "This quote link may be invalid, expired, or withdrawn. Contact support to request a fresh quote."}
          </p>
          <div className="actions">
            <Link className="button primary sm" href={hrefFor("/contact")}>
              {isZh ? "重新提交询价" : "Submit a New Inquiry"}
            </Link>
          </div>
        </Panel>
      )}

      {!quote && !error && (
        <Panel title={isZh ? "正在加载报价详情…" : "Loading Structured Quote…"}>
          <p className="muted" role="status">
            {isZh ? "只读加载中，打开此页面不会产生订单、扣款或消耗一次性授权。" : "Loading read-only quote. Viewing this page never creates an order, charge, or consumes authorization."}
          </p>
        </Panel>
      )}

      {quote && (
        <>
          <section className="pub-page-hero">
            <div className="pub-page-hero-split">
              <div>
                <p className="pub-eyebrow">
                  {isZh ? "查看正式报价" : "Your inspection quote"}
                </p>
                <h1>
                  {quote.quote_no} <span className="muted" style={{ fontSize: "0.6em" }}>v{quote.version}</span>
                </h1>
                <div className="row flexwrap" style={{ gap: 8, marginBottom: 12 }}>
                  <Tag tone={statusTone(quote.status)}>{QUOTE_STATUS[quote.status]?.[isZh ? 0 : 1] ?? (isZh ? "请查看报价状态" : "Check quote status")}</Tag>
                  <Tag tone="outline">{isZh ? `关联咨询 ${quote.inquiry_public_no}` : `Inquiry ${quote.inquiry_public_no}`}</Tag>
                  <Tag tone="outline">{quote.contact_email_masked}</Tag>
                </div>
                <p>{isZh ? quote.scope_summary_zh : quote.scope_summary_en}</p>
              </div>
              <div className="pub-meta-grid" style={{ margin: 0 }}>
                <div className="pub-meta-cell">
                  <span>{isZh ? "报价总额" : "Quoted Total"}</span>
                  <strong>{fmtMoney(quote.total_cents, quote.currency)}</strong>
                </div>
                <div className="pub-meta-cell">
                  <span>{isZh ? "正式有效期至" : "Valid Until"}</span>
                  <strong>{quote.valid_until ? new Date(quote.valid_until).toLocaleString() : "—"}</strong>
                </div>
                <div className="pub-meta-cell">
                  <span>{isZh ? "预计工期" : "Estimated Turnaround"}</span>
                  <strong>
                    {quoteTurnaround(quote.turnaround_business_days, isZh, quote.status === "sent")}
                  </strong>
                </div>
                <div className="pub-meta-cell">
                  <span>{isZh ? "查看此报价" : "Viewing this quote"}</span>
                  <strong>{isZh ? "不会下单或扣款" : "Does not place an order or charge you"}</strong>
                </div>
              </div>
            </div>
          </section>

          {declinedBanner && (
            <div className="line-note" role="status" style={{ marginBottom: 16 }}>
              <strong>{declinedBanner}</strong>
            </div>
          )}

          {quote.status !== "sent" && (
            <div className="line-note" style={{ marginBottom: 16 }}>
              <strong>
                {quote.status === "expired"
                  ? (isZh
                    ? "该报价单已过正式有效期，不可继续操作；如需检验请重新询价。"
                    : "This quote has passed its formal validity deadline. Submit a new inquiry if you need updated pricing.")
                  : quote.status === "superseded"
                    ? (isZh
                      ? "该报价版本已被运营团队发布的新版本替代，旧版本已自动失效。"
                      : "This quote version has been superseded by a newer revision from our team.")
                    : quote.status === "declined"
                      ? (isZh
                        ? `该报价单已拒绝${quote.declined_reason ? `（原因：${quote.declined_reason}）` : ""}。`
                        : `This quote was declined${quote.declined_reason ? ` (Reason: ${quote.declined_reason})` : ""}.`)
                      : quote.status === "withdrawn"
                        ? (isZh
                          ? "该报价单已被运营团队撤回，不再有效。"
                          : "This quote has been withdrawn by our operations team.")
                        : (isZh
                          ? "该报价单已进入后续认领流程。"
                          : "This quote has already progressed.")}
              </strong>
            </div>
          )}

          <div className="detail-layout">
            <div style={{ display: "grid", gap: 16 }}>
              <Panel title={isZh ? "结构化费用明细" : "Itemized Quote Breakdown"}>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>{isZh ? "项目编码" : "Code"}</th>
                        <th>{isZh ? "服务内容" : "Description"}</th>
                        <th>{isZh ? "数量" : "Qty"}</th>
                        <th>{isZh ? "单价" : "Unit"}</th>
                        <th>{isZh ? "小计" : "Amount"}</th>
                      </tr>
                    </thead>
                    <PublicQuoteRows lines={quote.line_items} currency={quote.currency} isZh={isZh} />
                  </table>
                </div>
                <div style={{ marginTop: 12, display: "grid", gap: 4, textAlign: "right" }}>
                  <div>{isZh ? "小计：" : "Subtotal: "}{fmtMoney(quote.subtotal_cents, quote.currency)}</div>
                  {quote.discount_cents > 0 && (
                    <div>{isZh ? "优惠减免：" : "Discount: "}-{fmtMoney(quote.discount_cents, quote.currency)}</div>
                  )}
                  <div style={{ fontSize: "1.1em" }}>
                    <strong>{isZh ? "报价合计：" : "Total Quoted: "}{fmtMoney(quote.total_cents, quote.currency)}</strong>
                  </div>
                </div>
              </Panel>

              <Panel title={isZh ? "不包含项与条款" : "Exclusions & Terms"}>
                {(isZh ? quote.exclusions_zh : quote.exclusions_en) && (
                  <p>
                    <strong>{isZh ? "不包含范围：" : "Exclusions: "}</strong>
                    {isZh ? quote.exclusions_zh : quote.exclusions_en}
                  </p>
                )}
                {(isZh ? quote.terms_conditions_zh : quote.terms_conditions_en) && (
                  <p>
                    <strong>{isZh ? "条款与前提条件：" : "Terms & Conditions: "}</strong>
                    {isZh ? quote.terms_conditions_zh : quote.terms_conditions_en}
                  </p>
                )}
              </Panel>
            </div>

            <aside style={{ display: "grid", gap: 16 }}>
              <Panel title={isZh ? "下一步说明" : "Next Steps"}>
                <p className="small">
                  {quote.status === "sent"
                    ? (isZh ? "请使用接收报价的邮箱登录，核对内容并查看能否接受。仅查看不会下单或扣款。"
                      : "Sign in with the email that received this quote to review the details and check whether you can accept. Viewing it does not place an order or charge you.")
                    : quote.status === "claimed"
                      ? (isZh ? "请登录客户工作区查看关联订单和付款状态。" : "Sign in to your workspace to see the associated order and payment status.")
                      : (isZh ? "此报价已不可接受。如需更新报价，请联系支持团队。"
                        : "This quote is no longer available to accept. Contact support if you need an updated quote.")}
                </p>
                <div className="actions" style={{ marginTop: 12 }}>
                  <Link
                    className="button primary sm"
                    href={
                      quote.status === "sent"
                        ? `/login?next=${encodeURIComponent(`/quotes/claim?quote=${quote.quote_no}`)}`
                        : "/login"
                    }
                  >
                    {quote.status === "sent"
                      ? (isZh ? "登录后核对报价" : "Sign in to review quote")
                      : (isZh ? "登录客户工作区" : "Sign In to Workspace")}
                  </Link>
                  <Link className="button sm" href={hrefFor("/contact")}>
                    {isZh ? "联系客服调整范围" : "Contact Support to Adjust"}
                  </Link>
                </div>
              </Panel>

              {quote.can_decline && (
                <Panel title={isZh ? "明确拒绝此报价" : "Decline This Quote"}>
                  <p className="small muted">
                    {isZh
                      ? "如您暂不需要执行本次检验，可显式提交拒绝。拒绝后不会产生任何费用或预留产能。"
                      : "If you choose not to proceed, you can explicitly decline this quote. No order or fee will be created."}
                  </p>
                  {!declineOpen ? (
                    <button type="button" className="button sm" onClick={() => setDeclineOpen(true)}>
                      {isZh ? "拒绝此报价" : "Decline Quote"}
                    </button>
                  ) : (
                    <div style={{ display: "grid", gap: 10 }}>
                      <label>
                        {isZh ? "拒绝原因（将同步给客服团队）" : "Reason for declining"}
                        <textarea
                          value={declineReason}
                          onChange={(e) => setDeclineReason(e.target.value)}
                          maxLength={1000}
                          placeholder={isZh ? "例如：交期调整 / 预算变动 / 暂不采购" : "e.g. Timeline changed / budget / sourcing paused"}
                        />
                      </label>
                      {actionError && <p className="error-text" role="alert">{actionError}</p>}
                      <div className="actions">
                        <button type="button" className="button primary sm" disabled={submitting} onClick={() => void handleDecline()}>
                          {submitting ? (isZh ? "提交中…" : "Submitting…") : (isZh ? "确认拒绝报价" : "Confirm Decline")}
                        </button>
                        <button type="button" className="button sm" disabled={submitting} onClick={() => setDeclineOpen(false)}>
                          {isZh ? "取消" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </Panel>
              )}
            </aside>
          </div>
        </>
      )}
    </>
  );
}
