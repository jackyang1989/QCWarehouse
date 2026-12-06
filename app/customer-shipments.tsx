"use client";

import { ErrorBlock, Panel, Table, Tag, stamp, useLoad, type Row } from "./ui";

export function CustomerShipmentsDesk() {
  const { data, error, reload } = useLoad("/me/outbound-shipments");
  const rows: Row[] = data?.items ?? [];

  return (
    <div className="stack">
      <div className="page-head row">
        <div>
          <h1>Outbound Shipments & Consolidation</h1>
          <p className="muted">
            Track your consolidated outbound batches, sealed parcel weights and dimensions, formal quotes, and pending payment obligations before warehouse handover.
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>Refresh</button>
        </div>
      </div>
      {error && <ErrorBlock error={error} />}
      <Panel title="Outbound Consolidation & Packing Jobs">
        <Table
          headers={["Job Code", "Channel", "Items", "Carton Measurements", "Quote Breakdown", "Status", "Created"]}
          rows={rows.map((entry: Row) => {
            const cartons: Row[] = (entry.cartons ?? []).filter((c: Row) => c.status !== "voided");
            const receivables: Row[] = entry.receivables ?? [];
            const quote: Row | null = entry.active_quote ?? null;
            const cartonSummary =
              cartons.length > 0
                ? cartons
                    .map(
                      (c: Row) =>
                        `${c.carton_no} (${c.status}): ${c.actual_weight_g}g · ${c.length_cm}×${c.width_cm}×${c.height_cm}cm (${Number(c.volume_cbm ?? 0).toFixed(4)} cbm)`,
                    )
                    .join("; ")
                : "Not packed yet";
            const quoteSummary = quote
              ? `Quote v${quote.revision} $${(Number(quote.amount_cents) / 100).toFixed(2)} (exp ${stamp(quote.expires_at)}) — ${
                  receivables.map((r: Row) => `${r.purpose}: $${(Number(r.amount_cents) / 100).toFixed(2)} [${r.state}]`).join(", ") || "Pending receivables"
                }`
              : receivables.map((r: Row) => `${r.purpose}: $${(Number(r.amount_cents) / 100).toFixed(2)} (${r.state})`).join("; ") || "Pending formal quote";
            return [
              <span key="jc" className="code">{entry.job.job_code}</span>,
              entry.job.exit_channel,
              String(entry.item_count ?? 0),
              cartonSummary,
              quoteSummary,
              <Tag key="st" tone={entry.job.status === "quoted_pending_payment" ? "green" : "yellow"}>{entry.job.status}</Tag>,
              stamp(entry.job.created_at),
            ];
          })}
          empty="No consolidated outbound shipments yet."
        />
      </Panel>
    </div>
  );
}
