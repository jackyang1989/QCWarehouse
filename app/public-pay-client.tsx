"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ErrorBlock, Panel, Table, Tag, request, stamp, useLoad, type Row } from "./ui";

const TONE_BY_STATUS: Record<string, "green" | "yellow" | "red" | "gray"> = {
  payable: "yellow",
  paid: "green",
  expired: "gray",
  quote_expired: "gray",
  revoked: "red",
  superseded: "gray",
  canceled: "red",
  in_dispute: "red",
};

export function PublicPayClient({ token }: { token: string }) {
  const { data, error, reload } = useLoad(`/public/pay/${encodeURIComponent(token)}`);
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
  const fmtMoney = (currency: string | undefined, cents: unknown) =>
    `${currency ?? "USD"} ${(Number(cents ?? 0) / 100).toFixed(2)}`;

  async function handleCheckout() {
    if (submitting || status !== "payable") return;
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
      setNotice("Checkout session initialized.");
      reload();
    } catch (e) {
      setPayErr(e instanceof Error ? e.message : "Failed to start payment checkout.");
      clickKeyRef.current = null;
      reload();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main id="main-content" className="shell public-shell">
      <div className="page-head">
        <p className="eyebrow">QC WAREHOUSE / LIMITED REVIEW &amp; PAY · PAGE-C27</p>
        <h1>Statement Review &amp; Secure Payment</h1>
        <p className="muted">
          Scoped, read-only payment summary. Viewing this page does not initiate payment or expose private account records, inspection reports, or shipping street addresses.
        </p>
      </div>

      {error && (
        <Panel title="Payment Link Unavailable">
          <ErrorBlock error={error} />
          <div className="row flexwrap" style={{ gap: 10, marginTop: 12 }}>
            <Link className="button primary" href="/login">Sign in to QC Warehouse</Link>
            <button type="button" className="button" onClick={reload}>Retry</button>
          </div>
        </Panel>
      )}

      {!data && !error && <p role="status">Loading scoped billing statement summary…</p>}

      {data && stmt && (
        <Panel
          title={`Statement ${stmt.statement_no}`}
          subtitle={`Link Ref ${data.link_code} · Merchant ${stmt.merchant_label}`}
          badge={<Tag tone={TONE_BY_STATUS[status] ?? "gray"}>{status.toUpperCase()}</Tag>}
        >
          {checkoutOutcome === "success" && status !== "paid" && (
            <p role="status" className="notice">
              Checkout submitted. Payment unlocking waits strictly for server-verified Stripe webhook confirmation — refresh shortly or sign in to view live settlement status.
            </p>
          )}
          {checkoutOutcome === "cancelled" && status === "payable" && (
            <p role="status" className="notice">
              Stripe checkout was cancelled. No charge was confirmed; you may review and pay below before expiration.
            </p>
          )}
          {payErr && <ErrorBlock error={payErr} />}
          {notice && <p role="status" className="notice">{notice}</p>}

          <dl className="grid cols3" style={{ marginTop: 10 }}>
            <div>
              <dt>Amount Due</dt>
              <dd className="code">{fmtMoney(stmt.currency, stmt.total_cents)}</dd>
            </div>
            <div>
              <dt>Valid Until</dt>
              <dd>{stamp(data.expires_at)}</dd>
            </div>
            <div>
              <dt>Destination City (Coarse)</dt>
              <dd>{data.destination_city ?? "—"}</dd>
            </div>
          </dl>

          {items.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <h3>Included Fee Breakdown</h3>
              <Table
                headers={["Purpose", "Description", "Order Ref", "Amount"]}
                rows={items.map((item, idx) => [
                  <span key={`p-${idx}`} className="code">{item.purpose}</span>,
                  <span key={`d-${idx}`}>{item.description_en}</span>,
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
                disabled={submitting || Boolean(data.processing_payment)}
                onClick={handleCheckout}
              >
                {submitting ? "Redirecting to Stripe…" : `Pay ${fmtMoney(stmt.currency, stmt.total_cents)} via Stripe`}
              </button>
            )}
            {status === "paid" && (
              <Tag tone="green">Paid{stmt.paid_at ? ` (${stamp(stmt.paid_at)})` : ""} — Reminders Stopped</Tag>
            )}
            {status !== "payable" && status !== "paid" && (
              <Link className="button primary" href="/account/billing">
                Sign in to Request Fresh Quote / Billing Portal
              </Link>
            )}
            <Link className="button" href="/login">Customer Sign In</Link>
            <button type="button" className="button" onClick={reload}>Refresh Status</button>
          </div>
        </Panel>
      )}
    </main>
  );
}
