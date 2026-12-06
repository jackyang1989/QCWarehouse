"use client";

import { useState } from "react";
import { Action, ErrorBlock, Panel, Table, Tag, request, stamp, useLoad, type Row } from "./ui";

const TERMS = [30, 90, 180, 365] as const;

export function CustomerGoldenSamplesDesk() {
  const { data, error, reload } = useLoad("/me/golden-samples");
  const [selectedTerms, setSelectedTerms] = useState<Record<string, number>>({});
  const [selectedTiers, setSelectedTiers] = useState<Record<string, "standard" | "large">>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const extractErr = (err: unknown) => (err instanceof Error ? err.message : typeof err === "string" ? err : "Request failed");
  const [detail, setDetail] = useState<Row | null>(null);

  const policy: Row | null = data?.policy ?? null;
  const rows: Row[] = data?.items ?? [];
  const termRates = policy?.term_rates ?? {
    standard: { "30": 500, "90": 1500, "180": 3000, "365": 6000 },
    large: { "30": 1000, "90": 3000, "180": 6000, "365": 12000 },
  };

  const stateTone = (state: string): "green" | "yellow" | "red" | "gray" => {
    if (state === "active") return "green";
    if (state === "frozen" || state === "expired") return "red";
    if (state === "retired" || state === "retrieved") return "gray";
    return "yellow";
  };

  return (
    <div className="stack">
      <div className="page-head row">
        <div>
          <h1>Golden Sample Benchmarks &amp; Independent Custody</h1>
          <p className="muted">
            Manage sealed Golden Sample versions, explicit 30/90/180/365-day paid custody contracts (no auto-renewal,
            no free 90-day trial), independent receivables, renewals, freeze alerts, retirement, and physical retrieval.
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>Refresh</button>
        </div>
      </div>

      {policy && (
        <Panel title={`Published Custody Policy (${policy.semantic_version})`}>
          <p className="muted">
            Standard archival fee: ${(Number(policy.archival_fee_standard_cents ?? 1500) / 100).toFixed(2)} ·
            Large archival fee: ${(Number(policy.archival_fee_large_cents ?? 2000) / 100).toFixed(2)} ·
            30/90/180/365d rates (Standard): $
            {(Number(termRates.standard["30"]) / 100).toFixed(0)} / $
            {(Number(termRates.standard["90"]) / 100).toFixed(0)} / $
            {(Number(termRates.standard["180"]) / 100).toFixed(0)} / $
            {(Number(termRates.standard["365"]) / 100).toFixed(0)} · Auto-renew: Disabled
          </p>
        </Panel>
      )}

      {(error || actionError) && <ErrorBlock error={actionError ?? error ?? ""} />}

      <Panel title="Golden Sample Benchmarks">
        <Table
          headers={[
            "Benchmark",
            "Item / Vault",
            "Lifecycle State",
            "Custody Term & Billing",
            "Matching Eligibility",
            "Select Term / Lifecycle Actions",
          ]}
          rows={rows.map((item: Row) => {
            const bid = String(item.id);
            const term = selectedTerms[bid] ?? 90;
            const tier = selectedTiers[bid] ?? (item.size_tier === "large" ? "large" : "standard");
            const activeContract: Row | null = item.active_contract ?? null;
            const pendingContract: Row | null = item.pending_contract ?? null;
            const canContract = ["sealed", "contract_pending_payment", "active", "expired"].includes(String(item.state));
            const canRetireOrRetrieve = ["sealed", "contract_pending_payment", "active", "expired", "frozen"].includes(String(item.state));
            const estFeeCents = Number(termRates?.[tier]?.[String(term)] ?? 0);

            return [
              <div key="bm" className="stack">
                <strong className="code">{item.benchmark_code}</strong>
                <span className="muted">v{item.version} · {item.category_slug} · {item.order_public_no ?? "Direct"}</span>
              </div>,
              <div key="iv" className="stack">
                <span className="code">{item.item_code}</span>
                <span className="muted">Seal: {item.seal_code ?? "Unsealed"} · Bin: {item.vault_location_code ?? "—"}</span>
              </div>,
              <div key="st" className="stack">
                <Tag tone={stateTone(String(item.state))}>{String(item.state)}</Tag>
                {item.frozen_reason && <span className="muted">{item.frozen_reason}</span>}
                {item.expires_at && <span className="muted">Exp: {stamp(item.expires_at)}</span>}
              </div>,
              <div key="ct" className="stack">
                {activeContract && (
                  <span>
                    Active {activeContract.contract_no} ({activeContract.term_days}d ·{" "}
                    ${(Number(activeContract.total_fee_cents) / 100).toFixed(2)})
                  </span>
                )}
                {pendingContract && (
                  <span>
                    Pending {pendingContract.contract_no} ({pendingContract.term_days}d ·{" "}
                    ${(Number(pendingContract.total_fee_cents) / 100).toFixed(2)} · {pendingContract.statement_no ?? "No statement"})
                  </span>
                )}
                {!activeContract && !pendingContract && <span className="muted">No active custody contract</span>}
              </div>,
              <Tag key="el" tone={item.callable_for_matching ? "green" : "gray"}>
                {item.callable_for_matching ? "Callable" : String(item.callable_blocked_reason ?? "Blocked")}
              </Tag>,
              <div key="act" className="stack">
                {canContract && (
                  <div className="row wrap">
                    <select
                      aria-label={`Size tier for ${item.benchmark_code}`}
                      value={tier}
                      onChange={(e) => setSelectedTiers((prev) => ({ ...prev, [bid]: e.target.value as "standard" | "large" }))}
                    >
                      <option value="standard">Standard</option>
                      <option value="large">Large</option>
                    </select>
                    <select
                      aria-label={`Term for ${item.benchmark_code}`}
                      value={term}
                      onChange={(e) => setSelectedTerms((prev) => ({ ...prev, [bid]: Number(e.target.value) }))}
                    >
                      {TERMS.map((d) => (
                        <option key={d} value={d}>{d} days (${(Number(termRates?.[tier]?.[String(d)] ?? 0) / 100).toFixed(2)})</option>
                      ))}
                    </select>
                    <Action
                      run={async () => {
                        setActionError(null);
                        try {
                          const endpoint =
                            item.state === "active" || item.state === "expired"
                              ? `/me/golden-samples/${bid}/extend`
                              : `/me/golden-samples/${bid}/contracts`;
                          await request(endpoint, "POST", { term_days: term, size_tier: tier, auto_renew: false });
                          reload();
                        } catch (err) {
                          setActionError(extractErr(err));
                        }
                      }}
                    >
                      {item.state === "active" || item.state === "expired"
                        ? `Renew ${term}d ($${(estFeeCents / 100).toFixed(2)})`
                        : `Select ${term}d`}
                    </Action>
                  </div>
                )}
                <div className="row wrap">
                  <button
                    type="button"
                    className="button sm"
                    onClick={async () => {
                      setActionError(null);
                      try {
                        setDetail(await request(`/me/golden-samples/${bid}`, "GET"));
                      } catch (err) {
                        setActionError(extractErr(err));
                      }
                    }}
                  >
                    History &amp; Bills
                  </button>
                  {canRetireOrRetrieve && (
                    <>
                      <Action
                        run={async () => {
                          setActionError(null);
                          try {
                            await request(`/me/golden-samples/${bid}/retire`, "POST", { reason: "Customer retired benchmark" });
                            reload();
                          } catch (err) {
                            setActionError(extractErr(err));
                          }
                        }}
                      >
                        Retire
                      </Action>
                      <Action
                        run={async () => {
                          setActionError(null);
                          try {
                            await request(`/me/golden-samples/${bid}/retrieve`, "POST", {
                              disposition_mode: "ship_to_forwarder",
                              reason: "Customer requested physical retrieval",
                            });
                            reload();
                          } catch (err) {
                            setActionError(extractErr(err));
                          }
                        }}
                      >
                        Retrieve Sample
                      </Action>
                    </>
                  )}
                </div>
              </div>,
            ];
          })}
        />
      </Panel>

      {detail && (
        <Panel title={`Benchmark Detail: ${detail.benchmark?.benchmark_code ?? ""}`}>
          <p className="muted">
            Spec SHA-256: <span className="code">{detail.benchmark?.archived_measurement_spec_hash}</span>
          </p>
          <p className="muted">
            Lifecycle events: {(detail.lifecycle_events ?? []).length} · Related reports: {(detail.related_reports ?? []).length}
          </p>
          <button type="button" className="button sm" onClick={() => setDetail(null)}>Close Detail</button>
        </Panel>
      )}
    </div>
  );
}
