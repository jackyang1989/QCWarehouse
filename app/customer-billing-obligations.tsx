"use client";

import Link from "next/link";
import { useState } from "react";
import { Action, Empty, ErrorBlock, Panel, Table, Tag, request, useLoad, type Row } from "./ui";

export function CustomerUnifiedBillingObligationsPanel({ demo = false }: { demo?: boolean }) {
  const { data, error, reload } = useLoad("/me/billing/unified");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [provider, setProvider] = useState<"stripe" | "paypal_manual">("stripe");
  const [busyMsg, setBusyMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");
  const [issuedPayUrl, setIssuedPayUrl] = useState("");
  const [issuedLinkId, setIssuedLinkId] = useState("");

  const obligations: Row[] = data?.obligations ?? [];
  const statements: Row[] = data?.statements ?? [];
  const summary = data?.summary ?? {};

  function toggleId(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  return (
    <div id="unified-receivables-panel" style={{ marginTop: 18 }}>
      <Panel
        title="Unified Receivables & Consolidated Statements · PAGE-C22"
        subtitle="Independent obligations across inspection, freight, packing/handling, and overdue storage; consolidate compatible same-currency obligations on one merchant."
        badge={<button type="button" className="button sm" onClick={reload}>Refresh</button>}
      >
        {error && <ErrorBlock error={error} />}
        {errMsg && <ErrorBlock error={errMsg} />}
        {busyMsg && <p role="status" className="notice">{busyMsg}</p>}
        {issuedPayUrl && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <div className="row flexwrap" style={{ gap: 8, alignItems: "center" }}>
              <span className="small">Scoped No-Login Pay Link:</span>
              <code className="code">{issuedPayUrl}</code>
              {issuedLinkId && (
                <Action
                  sm
                  run={async () => {
                    await request(`/me/billing/payment-links/${issuedLinkId}/revoke`, "POST", { reason: "Customer revoked payment link" });
                    setIssuedPayUrl("");
                    setIssuedLinkId("");
                    setBusyMsg("Payment link revoked.");
                    reload();
                  }}
                >
                  Revoke Link
                </Action>
              )}
            </div>
          </div>
        )}

        {data && (
          <div className="row flexwrap" style={{ gap: 16, marginBottom: 12 }}>
            <Tag tone="yellow">Open Receivables: ${(Number(summary.open_receivables_cents ?? 0) / 100).toFixed(2)}</Tag>
            <Tag tone="green">Settled Paid: ${(Number(summary.paid_total_cents ?? 0) / 100).toFixed(2)}</Tag>
            <Tag tone="blue">Free-Authorized / Rework $0: ${(Number(summary.free_authorized_cents ?? 0) / 100).toFixed(2)}</Tag>
          </div>
        )}

        {obligations.length === 0 ? (
          <Empty>No secondary billing obligations recorded yet.</Empty>
        ) : (
          <>
            <Table
              headers={["Select", "Obligation", "Purpose", "Order", "Amount", "Settled / Status"]}
              rows={obligations.map((ob) => {
                const payable = ob.state === "open" && !ob.free_authorization && !ob.active_statement_id;
                const isFree = Boolean(ob.free_authorization) || Boolean(ob.rework_zero_fee);
                return [
                  <input
                    key="sel"
                    type="checkbox"
                    disabled={!payable}
                    checked={selectedIds.includes(ob.id)}
                    onChange={() => toggleId(ob.id)}
                    aria-label={`Select obligation ${ob.obligation_no}`}
                  />,
                  <div key="id" className="cell-stack">
                    <strong className="code">{ob.obligation_no}</strong>
                    <small>{ob.description_en}</small>
                  </div>,
                  <span key="p">{ob.purpose}</span>,
                  ob.order_public_no ? (
                    <Link key="ord" className="code" href={`/orders/${ob.order_public_no}`}>{ob.order_public_no}</Link>
                  ) : (
                    "—"
                  ),
                  <strong key="amt">{ob.currency} {(Number(ob.amount_cents) / 100).toFixed(2)}</strong>,
                  <div key="st" className="cell-stack">
                    <Tag tone={isFree ? "blue" : ob.state === "paid" ? "green" : ob.state === "disputed" ? "red" : "yellow"}>
                      {isFree ? "FREE-AUTH / $0 REWORK" : ob.state}
                    </Tag>
                    <small>{ob.instance_code ?? "primary"}</small>
                  </div>,
                ];
              })}
            />

            {selectedIds.length > 0 && (
              <div className="row flexwrap" style={{ gap: 10, marginTop: 12 }}>
                <label className="small">
                  Channel:&nbsp;
                  <select value={provider} onChange={(e) => setProvider(e.target.value as "stripe" | "paypal_manual")}>
                    <option value="stripe">Stripe Checkout</option>
                    <option value="paypal_manual">PayPal Manual Invoice</option>
                  </select>
                </label>
                <Action
                  primary
                  run={async () => {
                    setErrMsg("");
                    setBusyMsg("");
                    try {
                      const created = await request("/me/billing/statements", "POST", { obligation_ids: selectedIds });
                      setSelectedIds([]);
                      setBusyMsg(`Consolidated statement ${created.statement.statement_no} created.`);
                      reload();
                    } catch (e) {
                      setErrMsg(e instanceof Error ? e.message : "Failed to consolidate statement.");
                    }
                  }}
                >
                  Consolidate {selectedIds.length} Selected Into Statement
                </Action>
              </div>
            )}
          </>
        )}

        {statements.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <h3>Consolidated Statements</h3>
            <Table
              headers={["Statement", "Merchant", "Total", "Status", "Actions"]}
              rows={statements.map((st) => [
                <strong key="no" className="code">{st.statement_no}</strong>,
                <span key="m" className="code">{st.instance_code}</span>,
                <strong key="tot">{st.currency} {(Number(st.total_cents) / 100).toFixed(2)}</strong>,
                <Tag key="s" tone={st.state === "paid" ? "green" : st.state === "disputed" ? "red" : "yellow"}>{st.state}</Tag>,
                st.state === "open" ? (
                  <div key="pay-actions" className="row flexwrap" style={{ gap: 6 }}>
                    <Action
                      primary
                      sm
                      run={async () => {
                        setErrMsg("");
                        try {
                          const co = await request(`/me/billing/statements/${st.id}/checkout`, "POST", { provider });
                          if (demo && co.intent?.id && provider === "stripe") {
                            await request(`/me/billing/intents/${co.intent.id}/demo-pay`, "POST", {});
                            setBusyMsg(`Statement ${st.statement_no} settled in sandbox.`);
                            reload();
                          } else if (co.checkout_url) {
                            window.location.href = co.checkout_url;
                          } else {
                            setBusyMsg(`Payment intent initialized for ${st.statement_no}.`);
                            reload();
                          }
                        } catch (e) {
                          setErrMsg(e instanceof Error ? e.message : "Checkout initiation failed.");
                        }
                      }}
                    >
                      {demo ? "Demo Pay Statement" : "Pay Statement"}
                    </Action>
                    <Action
                      sm
                      run={async () => {
                        setErrMsg("");
                        try {
                          const res = await request(`/me/billing/statements/${st.id}/payment-links`, "POST", { purpose: "statement_checkout" });
                          setIssuedPayUrl(res.payment_url ?? "");
                          setIssuedLinkId(res.link?.id ?? "");
                          setBusyMsg(`Signed payment link ${res.link?.link_code ?? ""} generated for ${st.statement_no}.`);
                        } catch (e) {
                          setErrMsg(e instanceof Error ? e.message : "Failed to issue payment link.");
                        }
                      }}
                    >
                      Get Shareable Pay Link
                    </Action>
                  </div>
                ) : (
                  <span key="done" className="small muted">{st.paid_at ? "Receipt Ready (Non-Tax)" : st.state}</span>
                ),
              ])}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}
