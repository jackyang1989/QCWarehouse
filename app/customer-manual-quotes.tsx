"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Action, Empty, ErrorBlock, Panel, request, Tag, useLoad, useWorkspaceStamp, type Row } from "./ui";

function fmtMoney(cents: number | null | undefined, currency = "USD") {
  if (cents == null) return "—";
  const cur = String(currency || "USD").toUpperCase();
  return `${cur === "CNY" ? "¥" : "$"}${(Number(cents) / 100).toFixed(2)} ${cur}`;
}

export function CustomerManualQuotesDesk() {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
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
  const preview = previewLoad.data;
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

  const allAcksChecked = termsAck && scopeAck && storageAck && aqlAck;

  function openByQuoteId(qid: string) {
    setSelectedQuoteId(qid);
    setAcceptResult(null);
    setNotice(null);
    setPreviewQuery(`/me/manual-quotes/${encodeURIComponent(qid)}`);
  }

  return (
    <>
      <div className="page-head">
        <h1>Structured Manual Quotes &amp; Order Conversion</h1>
        <p className="muted">
          Review verified custom manual quotes bound to your verified email, choose report language preferences,
          confirm service scope &amp; terms, and convert directly into a formal inspection order for payment.
        </p>
      </div>

      {notice && (
        <p className="notice" role="status" style={{ marginBottom: 12 }}>
          {notice}
        </p>
      )}

      {acceptResult && (
        <Panel
          title={`Order ${acceptResult.order_public_no} Ready for Payment`}
          subtitle={
            acceptResult.already_claimed
              ? "Reused the existing formal order converted from this manual quote (no duplicate order or charge created)."
              : "Created formal inspection order and locked quoted terms & original merchant."
          }
          badge={<Tag tone={acceptResult.state === "paid" ? "green" : "blue"}>{String(acceptResult.state)}</Tag>}
        >
          <div className="actions">
            {acceptResult.checkout_url && (
              <a className="button primary" href={acceptResult.checkout_url} target="_blank" rel="noreferrer">
                Proceed to Stripe Checkout →
              </a>
            )}
            <Link className="button primary sm" href={acceptResult.payment_page_path}>
              Open Order Payment Page →
            </Link>
            {acceptResult.state === "paid" && (
              <Link className="button sm" href={acceptResult.send_items_path}>
                Go to Send Your Items →
              </Link>
            )}
          </div>
        </Panel>
      )}

      <Panel
        title="Claim Manual Quote by Secure Link / Token or Quote #"
        subtitle="Previewing a quote never creates an order, charge, or consumes your one-time quote token."
      >
        <div className="grid2" style={{ gap: 10 }}>
          <label>
            Manual Quote Access Token (optional if quote already appears below)
            <input
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste token from email link…"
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
              Verify &amp; Preview Quote (Read-Only)
            </button>
          </div>
        </div>
      </Panel>

      <Panel title={`Your Verified Manual Quotes (${quotes.length})`}>
        {listLoad.error && <ErrorBlock error={listLoad.error} />}
        {!listLoad.data && !listLoad.error && <p role="status">Loading your manual quotes…</p>}
        {listLoad.data && quotes.length === 0 ? (
          <Empty>No structured manual quotes are linked to your verified account emails yet.</Empty>
        ) : (
          <div className="grid2" style={{ gap: 10 }}>
            {quotes.map((q: Row) => (
              <div key={q.quote_id} className="card" style={{ padding: 12 }}>
                <div className="row between flexwrap" style={{ gap: 6 }}>
                  <strong>
                    {q.quote_no} · v{q.version}
                  </strong>
                  <Tag tone={q.status === "sent" ? "green" : q.status === "claimed" ? "blue" : "yellow"}>
                    {String(q.status)}
                  </Tag>
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>
                  Inquiry {q.inquiry_public_no} · {fmtMoney(q.total_cents, q.currency)} · Valid until{" "}
                  {q.valid_until ? stamp(q.valid_until) : "—"}
                </div>
                <p className="small" style={{ margin: "6px 0" }}>
                  {q.scope_summary_en}
                </p>
                <div className="actions">
                  <button
                    type="button"
                    className={`button sm ${selectedQuoteId === q.quote_id ? "primary" : ""}`}
                    onClick={() => openByQuoteId(String(q.quote_id))}
                  >
                    Review Quote
                  </button>
                  {q.order_public_no && (
                    <Link className="button sm" href={`/orders/${q.order_public_no}/payment`}>
                      Order {q.order_public_no} ({q.claim_payment_status}) →
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {previewQuery && previewLoad.error && (
        <Panel title="Quote Verification Error">
          <ErrorBlock error={previewLoad.error} />
        </Panel>
      )}

      {activeQuote && (
        <Panel
          title={`Review ${activeQuote.quote_no} (v${activeQuote.version})`}
          subtitle={`Inquiry ${activeQuote.inquiry_public_no} · Valid until ${activeQuote.valid_until ? stamp(activeQuote.valid_until) : "—"}`}
          badge={<Tag tone={activeQuote.status === "sent" ? "green" : "blue"}>{String(activeQuote.status)}</Tag>}
        >
          <div className="metrics" style={{ marginBottom: 12 }}>
            <div>
              <small className="muted">Subtotal</small>
              <strong>{fmtMoney(activeQuote.subtotal_cents, activeQuote.currency)}</strong>
            </div>
            <div>
              <small className="muted">Discount</small>
              <strong>-{fmtMoney(activeQuote.discount_cents, activeQuote.currency)}</strong>
            </div>
            <div>
              <small className="muted">Total Due on Order</small>
              <strong>{fmtMoney(activeQuote.total_cents, activeQuote.currency)}</strong>
            </div>
          </div>

          <div style={{ marginBottom: 12 }}>
            <strong>Scope Summary:</strong> {activeQuote.scope_summary_en}
            {activeQuote.exclusions_en && (
              <div className="small muted" style={{ marginTop: 4 }}>
                Exclusions: {activeQuote.exclusions_en}
              </div>
            )}
          </div>

          {existingClaim && (
            <div className="notice" role="status" style={{ marginBottom: 12 }}>
              <strong>Converted Order {existingClaim.order_public_no}</strong> ({existingClaim.payment_status}).{" "}
              <Link href={existingClaim.payment_page_path}>Open Payment Page →</Link>
              {existingClaim.payment_status === "paid" && (
                <>
                  {" · "}
                  <Link href={existingClaim.send_items_path}>Open Send Your Items →</Link>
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
                  : (zh ? "此报价缺少可核验的定价版本，请联系支持团队重新报价。" : "The pricing version could not be verified. Ask support for a new quote.")}
            </div>
          )}

          {activeQuote.can_accept && (
            <div className="form" style={{ marginTop: 12 }}>
              {existingDraftCart && (
                <div className="notice warning" role="status">
                  <strong>Active Draft Cart Detected ({existingDraftCart.group_count} group(s)):</strong>
                  <div className="actions" style={{ marginTop: 6 }}>
                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="radio"
                        name="cartChoice"
                        checked={cartChoice === "keep_existing_separate"}
                        onChange={() => setCartChoice("keep_existing_separate")}
                      />
                      <span className="small">Keep existing draft cart separate</span>
                    </label>
                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="radio"
                        name="cartChoice"
                        checked={cartChoice === "clear_existing_draft"}
                        onChange={() => setCartChoice("clear_existing_draft")}
                      />
                      <span className="small">Clear/abandon existing draft cart and proceed with this quote</span>
                    </label>
                  </div>
                </div>
              )}

              <div>
                <span className="small muted">Report Delivery Language Set:</span>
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
                      <span className="small">{loc === "en-US" ? "English Report" : "Chinese Report (中文报告)"}</span>
                    </label>
                  ))}
                  <label className="small">
                    Primary:
                    <select
                      value={primaryLocale}
                      onChange={(e) => setPrimaryLocale(e.target.value as "en-US" | "zh-CN")}
                      style={{ marginLeft: 6 }}
                    >
                      {reportLocales.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              {availableChannels.length > 0 && (
                <label>
                  Payment Channel
                  <select value={channel} onChange={(e) => setChannel(e.target.value as "stripe" | "paypal_manual")}>
                    {availableChannels.map((ch: Row) => (
                      <option key={ch.provider_key} value={ch.provider_key} disabled={!ch.available}>
                        {ch.label ?? ch.provider_key}
                        {!ch.available ? ` (Unavailable: ${ch.unavailable_reason})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label>
                Additional Order Note (Optional)
                <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
              </label>

              <div className="card" style={{ padding: 10 }}>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={termsAck} onChange={(e) => setTermsAck(e.target.checked)} />
                  <span className="small">I accept the published Terms of Service &amp; Privacy Policy.</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={scopeAck} onChange={(e) => setScopeAck(e.target.checked)} />
                  <span className="small">I confirm the quoted inspection scope, exclusions &amp; turnaround window.</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={storageAck} onChange={(e) => setStorageAck(e.target.checked)} />
                  <span className="small">I acknowledge post-report warehouse storage policies.</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={aqlAck} onChange={(e) => setAqlAck(e.target.checked)} />
                  <span className="small">I understand this service provides factual inspection evidence, not AQL certification.</span>
                </label>
              </div>

              <div className="actions flexwrap">
                <Action
                  primary
                  disabled={!allAcksChecked || (Boolean(existingDraftCart) && cartChoice === "none")}
                  run={async (key) => {
                    const res = await request(
                      "/me/manual-quotes/accept",
                      "POST",
                      {
                        ...(tokenInput.trim() && !selectedQuoteId
                          ? { token: tokenInput.trim() }
                          : { quote_id: activeQuote.id }),
                        expected_version: activeQuote.version,
                        acknowledgements: {
                          terms_accepted: termsAck,
                          scope_limitations_accepted: scopeAck,
                          storage_policy_accepted: storageAck,
                          no_aql_certification_accepted: aqlAck,
                        },
                        ...(preview?.terms?.primaryTermsId ? { terms_version_id: preview.terms.primaryTermsId } : {}),
                        report_locale_set: reportLocales,
                        primary_report_locale: primaryLocale,
                        ...(existingDraftCart ? { existing_cart_choice: cartChoice } : {}),
                        channel,
                        ...(notes.trim() ? { customer_notes: notes.trim() } : {}),
                      },
                      key,
                    );
                    setAcceptResult(res);
                    setNotice(`Converted ${activeQuote.quote_no} into formal order ${res.order_public_no}.`);
                    listLoad.reload();
                    previewLoad.reload();
                  }}
                >
                  Accept Quote &amp; Proceed to Payment
                </Action>
              </div>
            </div>
          )}

          {activeQuote.can_decline && (
            <div className="card" style={{ padding: 10, marginTop: 14 }}>
              <strong className="small">Decline Quote Explicitly</strong>
              <div className="actions" style={{ marginTop: 6 }}>
                <input
                  value={declineReason}
                  onChange={(e) => setDeclineReason(e.target.value)}
                  placeholder="Optional reason for declining…"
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
                    setNotice(`Explicitly declined manual quote ${activeQuote.quote_no}.`);
                    listLoad.reload();
                    previewLoad.reload();
                  }}
                >
                  Decline Quote
                </Action>
              </div>
            </div>
          )}
        </Panel>
      )}
    </>
  );
}
