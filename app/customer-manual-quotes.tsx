"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { manualQuoteServiceLabel, quoteTurnaround } from "./public-manual-quote";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, Tag, useLoad, useWorkspaceStamp, type Row } from "./ui";

function fmtMoney(cents: number | null | undefined, currency = "USD") {
  if (cents == null) return "—";
  const cur = String(currency || "USD").toUpperCase();
  return `${cur === "CNY" ? "¥" : "$"}${(Number(cents) / 100).toFixed(2)} ${cur}`;
}

const QUOTE_LABELS = new Map<string, readonly [string, string]>([
  ["sent", ["Ready for your review", "待您核对"]],
  ["claimed", ["Claimed", "已认领"]],
  ["declined", ["Declined", "已拒绝"]],
  ["expired", ["Expired", "已过期"]],
  ["superseded", ["Replaced by a newer quote", "已由新版替代"]],
  ["withdrawn", ["Withdrawn", "已撤回"]],
]);
const PAYMENT_LABELS = new Map<string, readonly [string, string]>([
  ["awaiting_payment", ["Awaiting payment", "待付款"]],
  ["requires_payment", ["Awaiting payment", "待付款"]],
  ["processing", ["Payment processing", "付款处理中"]],
  ["canceled", ["Cancelled", "已取消"]],
  ["paid", ["Paid", "已付款"]],
  ["cancelled", ["Cancelled", "已取消"]],
  ["expired", ["Expired", "已过期"]],
]);

// The editor is not proof of what was reviewed. Resolve only the query
// which supplied this verified preview, never an unsubmitted token edit.
export function verifiedQuoteSelection(query: string, quote?: Row, terms?: {primaryTermsId: string | null; termsVersionIds: string[]}) {
  if (!quote?.can_accept || !quote.id || !quote.snapshot_hash || !Number.isSafeInteger(quote.version)) return null;
  const primary = terms?.primaryTermsId, versions = terms?.termsVersionIds;
  if (!primary || !Array.isArray(versions) || !versions.includes(primary) ||
      versions.some(id => typeof id !== "string" || !id) || new Set(versions).size !== versions.length) return null;
  const ids = [...versions].sort();
  const byToken = "/me/manual-quotes/preview?token=";
  const token = query.startsWith(byToken) ? new URLSearchParams(query.split("?")[1]).get("token") : null;
  if (!token && query !== "/me/manual-quotes/" + encodeURIComponent(quote.id) &&
      query !== "/me/manual-quotes/preview?quote_no=" + encodeURIComponent(quote.quote_no)) return null;
  return {
    identity: JSON.stringify([query, quote.id, quote.version, quote.snapshot_hash, primary, ids]),
    payload: {
      ...(token ? { token } : { quote_id: quote.id }), expected_version: quote.version,
      terms_version_id: primary, terms_version_ids: ids,
    },
  };
}

export function CustomerQuoteScope({ quote: activeQuote, zh }: { quote: Row; zh: boolean }) {
  const tr = (en: string, cn: string) => zh ? cn : en;
  const terms = zh ? activeQuote.terms_conditions_zh || activeQuote.terms_conditions_en
    : activeQuote.terms_conditions_en || activeQuote.terms_conditions_zh;
  return <>
    {Array.isArray(activeQuote.line_items) && <ol className="stack-xs">
      {activeQuote.line_items.map((item: Row, index: number) => <li key={index}>
        <strong>{(zh ? item.product_name_zh : item.product_name_en) || item.product_type_code ||
          tr("Product not verified", "商品待核实")}</strong>
        {" · "}{manualQuoteServiceLabel(item.service_type, zh)}
        <div>{zh ? item.label_zh : item.label_en}</div>
        <div>{item.quantity} × {fmtMoney(item.unit_cents, activeQuote.currency)} = {fmtMoney(item.amount_cents, activeQuote.currency)}</div>
        {item.fulfillment_checks?.map((check: Row, n: number) => <div className="small" key={n}>
          {zh ? check.label_zh : check.label_en}: {zh ? check.method_zh : check.method_en}
          {check.unit ? " · " + check.unit : ""}{check.requires_photo && tr(" · Photo required", " · 须拍照")}
        </div>)}
      </li>)}
    </ol>}
    <p>{tr("Turnaround", "承诺交期")}: {quoteTurnaround(activeQuote.turnaround_business_days, zh, activeQuote.status === "sent")}</p>
    <div style={{ marginBottom: 12 }}>
      <strong>{tr("Scope summary:", "服务范围：")}</strong>{" "}{zh ? activeQuote.scope_summary_zh : activeQuote.scope_summary_en}
      {(zh ? activeQuote.exclusions_zh : activeQuote.exclusions_en) && (
        <div className="small muted" style={{ marginTop: 4 }}>
          {tr("Exclusions:", "不含范围：")} {zh ? activeQuote.exclusions_zh : activeQuote.exclusions_en}
        </div>
      )}
    </div>
    {terms && <div style={{whiteSpace:"pre-wrap", marginBottom:12}}>
      <strong>{tr("Quote terms:", "报价条款：")}</strong>{" "}{terms}
    </div>}
  </>;
}

export function CustomerManualQuotesDesk() {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const tr = (en: string, cn: string) => zh ? cn : en;
  const quoteLabel = (value: unknown) =>
    QUOTE_LABELS.get(String(value))?.[zh ? 1 : 0] ?? tr("Check quote details", "请查看报价详情");
  const paymentLabel = (value: unknown) =>
    PAYMENT_LABELS.get(String(value))?.[zh ? 1 : 0] ?? tr("Check payment details", "请查看付款详情");
  const stamp = useWorkspaceStamp();
  const search = useSearchParams();
  const initialToken = search.get("token") ?? "";
  const initialQuoteNo = search.get("quote") ?? "";

  const listLoad = useLoad("/me/manual-quotes");
  const [tokenInput, setTokenInput] = useState(initialToken);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string>("");
  const [previewQuery, setPreviewQuery] = useState<string>(
    initialToken
      ? `/me/manual-quotes/preview?token=${encodeURIComponent(initialToken)}`
      : initialQuoteNo
        ? `/me/manual-quotes/preview?quote_no=${encodeURIComponent(initialQuoteNo)}`
        : "",
  );
  const previewLoad = useLoad(previewQuery || null);

  const [reportLocales, setReportLocales] = useState<Array<"en-US" | "zh-CN">>(["en-US"]);
  const [primaryLocale, setPrimaryLocale] = useState<"en-US" | "zh-CN">("en-US");
  const [cartChoice, setCartChoice] = useState<"keep_existing_separate" | "clear_existing_draft" | "none">("none");
  const [channel, setChannel] = useState<"stripe" | "paypal_manual">("stripe");
  const [notes, setNotes] = useState("");
  const [termsAck, setTermsAck] = useState(false);
  const [scopeAck, setScopeAck] = useState(false);
  const [storageAck, setStorageAck] = useState(false);
  const [aqlAck, setAqlAck] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [acceptResult, setAcceptResult] = useState<Row | null>(null);

  const quotes: Row[] = Array.isArray(listLoad.data?.quotes) ? listLoad.data.quotes : [];
  const preview = previewLoad.error || previewLoad.refreshing ? undefined : previewLoad.data;
  const activeQuote: Row | undefined = preview?.quote;
  const existingClaim: Row | undefined = preview?.existing_claim;
  const existingDraftCart: Row | undefined = preview?.existing_draft_cart;
  const availableChannels: Row[] = Array.isArray(preview?.available_channels) ? preview.available_channels : [];

  useEffect(() => {
    if (availableChannels.length === 0) return;
    const current = availableChannels.find((ch) => ch.provider_key === channel);
    if (!current || !current.available) {
      const fallback = availableChannels.find((ch) => ch.available);
      if (fallback && (fallback.provider_key === "stripe" || fallback.provider_key === "paypal_manual")) {
        setChannel(fallback.provider_key);
      }
    }
  }, [availableChannels, channel]);

  const selection = verifiedQuoteSelection(previewQuery, activeQuote, preview?.terms);
  const [reviewed, setReviewed] = useState<string>();
  useEffect(() => {
    setTermsAck(false); setScopeAck(false); setStorageAck(false); setAqlAck(false);
    setCartChoice("none"); setDeclineReason(""); setNotes("");
    setReviewed(selection?.identity);
  }, [previewQuery, selection?.identity]);
  const allAcksChecked = !!selection && selection.identity === reviewed && termsAck && scopeAck && storageAck && aqlAck;

  function openByQuoteId(qid: string) {
    setSelectedQuoteId(qid);
    setAcceptResult(null);
    setNotice(null);
    setPreviewQuery(`/me/manual-quotes/${encodeURIComponent(qid)}`);
  }

  return (
    <>
      <div className="page-head">
        <h1>{tr("Custom inspection quotes", "人工质检报价")}</h1>
        <p className="muted">{tr(
          "Review quotes sent to your verified email. Confirm the scope and terms, choose your report language, and accept the quote when you're ready to place an order.",
          "查看发往已验证邮箱的报价。确认范围与条款，选择报告语言，准备下单时再接受报价。",
        )}</p>
      </div>

      {notice && (
        <p className="notice" role="status" style={{ marginBottom: 12 }}>
          {notice}
        </p>
      )}

      {acceptResult && (
        <Panel
          title={tr(`Order ${acceptResult.order_public_no}`, `订单 ${acceptResult.order_public_no}`)}
          subtitle={
            acceptResult.already_claimed
              ? tr("This quote is already linked to this order. No duplicate order or charge was created.", "此报价已关联该订单，未重复下单或收费。")
              : tr("Your inspection order uses the quoted terms and original merchant.", "质检订单沿用报价条款和原收款主体。")
          }
          badge={<Tag tone={acceptResult.state === "paid" ? "green" : "blue"}>{paymentLabel(acceptResult.state)}</Tag>}
        >
          <div className="actions">
            {acceptResult.checkout_url && (
              <a className="button primary" href={acceptResult.checkout_url} target="_blank" rel="noreferrer">
                {tr("Proceed to Stripe Checkout", "前往 Stripe 付款")} →
              </a>
            )}
            <Link className="button primary sm" href={acceptResult.payment_page_path}>
              {tr("Open order payment page", "打开订单付款页")} →
            </Link>
            {acceptResult.state === "paid" && (
              <Link className="button sm" href={acceptResult.send_items_path}>
                {tr("Go to Send Your Items", "前往寄送样品")} →
              </Link>
            )}
          </div>
        </Panel>
      )}

      <Panel
        title={tr("Find your custom quote", "查找人工报价")}
        subtitle={tr("Previewing a quote does not place an order, charge you, or use up your one-time link.", "预览报价不会下单、扣款或消耗一次性链接。")}
      >
        <div className="grid2" style={{ gap: 10 }}>
          <label>
            {tr("Quote access token (optional if your quote appears below)", "报价访问令牌（若下方已有报价，可不填）")}
            <input
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder={tr("Paste the token from your email link…", "粘贴邮件链接中的令牌…")}
            />
          </label>
          <div className="actions" style={{ alignItems: "flex-end" }}>
            <button
              type="button"
              className="button primary sm"
              disabled={tokenInput.trim().length < 32}
              onClick={() => {
                setSelectedQuoteId("");
                setAcceptResult(null);
                setPreviewQuery(`/me/manual-quotes/preview?token=${encodeURIComponent(tokenInput.trim())}`);
              }}
            >
              {tr("Verify and preview quote", "验证并预览报价")}
            </button>
          </div>
        </div>
      </Panel>

      <Panel title={tr(`Your quotes (${quotes.length})`, `我的报价（${quotes.length}）`)}>
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
        {!listLoad.data && !listLoad.error && <p role="status">{tr("Loading your quotes…", "正在加载报价…")}</p>}
        {listLoad.data && quotes.length === 0 ? (
          <Empty>{tr("No quotes are linked to your verified account emails yet.", "已验证邮箱暂未关联任何人工报价。")}</Empty>
        ) : (
          <div className="grid2" style={{ gap: 10 }}>
            {quotes.map((q: Row) => (
              <div key={q.quote_id} className="card" style={{ padding: 12 }}>
                <div className="row between flexwrap" style={{ gap: 6 }}>
                  <strong>
                    {q.quote_no} · v{q.version}
                  </strong>
                  <Tag tone={q.status === "sent" ? "green" : q.status === "claimed" ? "blue" : "yellow"}>
                    {quoteLabel(q.status)}
                  </Tag>
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>
                  {tr("Inquiry", "咨询")} {q.inquiry_public_no} · {fmtMoney(q.total_cents, q.currency)} ·{" "}
                  {tr("Valid until", "有效期至")} {q.valid_until ? stamp(q.valid_until) : "—"}
                </div>
                <p className="small" style={{ margin: "6px 0" }}>
                  {zh ? q.scope_summary_zh : q.scope_summary_en}
                </p>
                <div className="actions">
                  <button
                    type="button"
                    className={`button sm ${selectedQuoteId === q.quote_id ? "primary" : ""}`}
                    onClick={() => openByQuoteId(String(q.quote_id))}
                  >
                    {tr("Review quote", "查看报价")}
                  </button>
                  {q.order_public_no && (
                    <Link className="button sm" href={`/orders/${q.order_public_no}/payment`}>
                      {tr("Order", "订单")} {q.order_public_no} ({paymentLabel(q.claim_payment_status)}) →
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {previewQuery && previewLoad.error && (
        <Panel title={tr("Could not verify the quote", "无法验证报价")}>
          <ErrorBlock error={previewLoad.error} />
        </Panel>
      )}

      {activeQuote && (
        <Panel
          title={tr(`Review ${activeQuote.quote_no} (v${activeQuote.version})`, `查看 ${activeQuote.quote_no}（v${activeQuote.version}）`)}
          subtitle={`${tr("Inquiry", "咨询")} ${activeQuote.inquiry_public_no} · ${tr("Valid until", "有效期至")} ${activeQuote.valid_until ? stamp(activeQuote.valid_until) : "—"}`}
          badge={<Tag tone={activeQuote.status === "sent" ? "green" : "blue"}>{quoteLabel(activeQuote.status)}</Tag>}
        >
          <dl className="grid" style={{ gap: 10, margin: "0 0 12px" }}>
            <div>
              <dt className="small muted">{tr("Subtotal", "小计")}</dt>
              <dd style={{ margin: 0 }}><strong>{fmtMoney(activeQuote.subtotal_cents, activeQuote.currency)}</strong></dd>
            </div>
            {Number(activeQuote.discount_cents) > 0 && (
              <div>
                <dt className="small muted">{tr("Discount", "优惠减免")}</dt>
                <dd style={{ margin: 0 }}><strong>−{fmtMoney(activeQuote.discount_cents, activeQuote.currency)}</strong></dd>
              </div>
            )}
            <div>
              <dt className="small muted">{tr("Quoted total", "报价合计")}</dt>
              <dd style={{ margin: 0 }}><strong>{fmtMoney(activeQuote.total_cents, activeQuote.currency)}</strong></dd>
            </div>
          </dl>

          <CustomerQuoteScope quote={activeQuote} zh={zh} />

          {existingClaim && (
            <div className="notice" role="status" style={{ marginBottom: 12 }}>
              <strong>{tr("Order", "订单")} {existingClaim.order_public_no}</strong> · {paymentLabel(existingClaim.payment_status)}{" "}
              <Link href={existingClaim.payment_page_path}>{tr("Open payment page", "打开付款页")} →</Link>
              {existingClaim.payment_status === "paid" && (
                <>
                  {" · "}
                  <Link href={existingClaim.send_items_path}>{tr("Send your items", "寄送样品")} →</Link>
                </>
              )}
            </div>
          )}

          {activeQuote.acceptance_block && (
            <div className="notice warning" role="status">
              {activeQuote.acceptance_block === "SITE_NOT_ACCEPTING_ORDERS"
                ? (zh ? "暂时停止接收新委托。已有订单不受影响，请稍后重试。" : "New orders are paused. Existing orders are unaffected. Please try again later.")
                : activeQuote.acceptance_block === "ACCOUNT_SERVICE_RESTRICTED"
                  ? (zh ? "当前账户暂不能创建新委托。请联系支持团队。" : "This account cannot place new orders. Contact support for help.")
                  : activeQuote.acceptance_block === "QUOTE_PRODUCT_UNVERIFIED" || activeQuote.acceptance_block === "QUOTE_TURNAROUND_UNVERIFIED"
                    ? <>
                      {activeQuote.acceptance_block === "QUOTE_TURNAROUND_UNVERIFIED"
                        ? tr("The turnaround isn’t confirmed. ", "交期尚未核实。")
                        : tr("A product, reference or service can’t be confirmed. ", "商品、确认样或服务无法核实。")}
                      <Link href="/support">{tr("Ask support for a corrected quote", "联系支持团队补正并重新报价")}</Link>
                      {" · "}{activeQuote.quote_no}
                    </>
                  : activeQuote.acceptance_block === "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED"
                    ? tr("An earlier order is still open or its payment has not been resolved. Contact support before accepting a replacement quote.",
                      "原订单仍未关闭或付款尚未核清。请先联系支持团队，再接受替换报价。")
                    : (zh ? "此报价缺少可核验的定价版本，请联系支持团队重新报价。" : "The pricing version could not be verified. Ask support for a new quote.")}
            </div>
          )}

          {activeQuote.can_accept && !selection && <div className="notice warning" role="status">
            {tr("Quote or checkout terms could not be verified. Reload before accepting.", "无法核对报价或结算条款，请刷新后再接受。")}
            {" "}<button type="button" className="button sm" onClick={previewLoad.reload}>{tr("Reload", "刷新")}</button>
          </div>}
          {activeQuote.can_accept && selection && (
            <div className="form" style={{ marginTop: 12 }}>
              {existingDraftCart && (
                <div className="notice warning" role="status">
                  <strong>{tr(`Existing draft cart (${existingDraftCart.group_count} groups)`, `已有草稿购物车（${existingDraftCart.group_count} 组）`)}</strong>
                  <div className="actions" style={{ marginTop: 6 }}>
                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="radio"
                        name="cartChoice"
                        checked={cartChoice === "keep_existing_separate"}
                        onChange={() => setCartChoice("keep_existing_separate")}
                      />
                      <span className="small">{tr("Keep the existing draft separate", "保留原草稿，单独处理本报价")}</span>
                    </label>
                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="radio"
                        name="cartChoice"
                        checked={cartChoice === "clear_existing_draft"}
                        onChange={() => setCartChoice("clear_existing_draft")}
                      />
                      <span className="small">{tr("Discard the existing draft and proceed with this quote", "放弃原草稿，继续处理此报价")}</span>
                    </label>
                  </div>
                </div>
              )}

              <div>
                <span className="small muted">{tr("Report languages:", "报告语言：")}</span>
                <div className="actions" style={{ marginTop: 4 }}>
                  {(["en-US", "zh-CN"] as const).map((loc) => (
                    <label key={loc} className="row" style={{ gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={reportLocales.includes(loc)}
                        onChange={() => {
                          setReportLocales((prev) => {
                            const next = prev.includes(loc) ? prev.filter((x) => x !== loc) : [...prev, loc];
                            const safe = next.length > 0 ? next : [loc];
                            if (!safe.includes(primaryLocale)) setPrimaryLocale(safe[0]);
                            return safe;
                          });
                        }}
                      />
                      <span className="small">{loc === "en-US" ? tr("English", "英文") : tr("Chinese", "中文")}</span>
                    </label>
                  ))}
                  <label className="small">
                    {tr("Primary language:", "主要语言：")}
                    <select
                      value={primaryLocale}
                      onChange={(e) => setPrimaryLocale(e.target.value as "en-US" | "zh-CN")}
                      style={{ marginLeft: 6 }}
                    >
                      {reportLocales.map((l) => (
                        <option key={l} value={l}>
                          {l === "en-US" ? tr("English", "英文") : tr("Chinese", "中文")}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              {availableChannels.length > 0 && (
                <label>
                  {tr("Payment method", "付款方式")}
                  <select value={channel} onChange={(e) => setChannel(e.target.value as "stripe" | "paypal_manual")}>
                    {availableChannels.map((ch: Row) => (
                      <option key={ch.provider_key} value={ch.provider_key} disabled={!ch.available}>
                        {ch.provider_key === "paypal_manual" ? tr("PayPal (manual confirmation)", "PayPal（人工核款）") : ch.label ?? ch.provider_key}
                        {!ch.available ? tr(" (Unavailable)", "（暂不可用）") : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label>
                {tr("Order note (optional)", "订单备注（选填）")}
                <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
              </label>

              <div className="card" style={{ padding: 10 }}>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={termsAck} onChange={(e) => setTermsAck(e.target.checked)} />
                  <span className="small">{tr("I accept the published Terms of Service and Privacy Policy.", "我接受已公布的服务条款和隐私政策。")}</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={scopeAck} onChange={(e) => setScopeAck(e.target.checked)} />
                  <span className="small">{tr("I confirm the scope, exclusions, turnaround and terms of this quote.", "我确认此版本报价所列的服务范围、不含项目、交期和报价条款。")}</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={storageAck} onChange={(e) => setStorageAck(e.target.checked)} />
                  <span className="small">{tr("I acknowledge the warehouse storage policies that apply after report delivery.", "我知悉报告交付后的仓储规则。")}</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={aqlAck} onChange={(e) => setAqlAck(e.target.checked)} />
                  <span className="small">{tr("I understand this service provides factual inspection evidence, not AQL certification.", "我理解本服务提供客观检验证据，不提供 AQL 认证。")}</span>
                </label>
              </div>

              <div className="actions flexwrap">
                <Action
                  primary idempotent
                  disabled={!allAcksChecked || (Boolean(existingDraftCart) && cartChoice === "none")}
                  run={async (key) => {
                    if (!allAcksChecked) return;
                    const res = await request(
                      "/me/manual-quotes/accept",
                      "POST",
                      {
                        ...selection.payload,
                        acknowledgements: {
                          terms_accepted: termsAck,
                          scope_limitations_accepted: scopeAck,
                          storage_policy_accepted: storageAck,
                          no_aql_certification_accepted: aqlAck,
                        },
                        report_locale_set: reportLocales,
                        primary_report_locale: primaryLocale,
                        ...(existingDraftCart ? { existing_cart_choice: cartChoice } : {}),
                        channel,
                        ...(notes.trim() ? { customer_notes: notes.trim() } : {}),
                      },
                      key,
                    );
                    setAcceptResult(res);
                    setNotice(tr(`Accepted quote ${activeQuote.quote_no}. Order: ${res.order_public_no}.`, `已接受报价 ${activeQuote.quote_no}。订单：${res.order_public_no}。`));
                    listLoad.reload();
                    previewLoad.reload();
                  }}
                >
                  {tr("Accept quote and continue to payment", "接受报价并前往付款")}
                </Action>
              </div>
            </div>
          )}

          {activeQuote.can_decline && (
            <div className="card" style={{ padding: 10, marginTop: 14 }}>
              <strong className="small">{tr("Decline this quote", "拒绝此报价")}</strong>
              <div className="actions" style={{ marginTop: 6 }}>
                <input
                  value={declineReason}
                  onChange={(e) => setDeclineReason(e.target.value)}
                  placeholder={tr("Reason for declining…", "请填写拒绝原因…")}
                  style={{ flex: 1, minWidth: 200 }}
                />
                <Action
                  sm
                  disabled={declineReason.trim().length < 2}
                  run={async (key) => {
                    await request(
                      `/me/manual-quotes/${encodeURIComponent(activeQuote.id)}/decline`,
                      "POST",
                      { reason: declineReason.trim() },
                      key,
                    );
                    setDeclineReason("");
                    setNotice(tr(`Declined quote ${activeQuote.quote_no}.`, `已拒绝报价 ${activeQuote.quote_no}。`));
                    listLoad.reload();
                    previewLoad.reload();
                  }}
                >
                  {tr("Decline quote", "拒绝报价")}
                </Action>
              </div>
            </div>
          )}
        </Panel>
      )}
    </>
  );
}
