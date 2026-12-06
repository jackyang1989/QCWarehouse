"use client";

import { useState } from "react";
import { Action, ErrorBlock, Panel, Table, Tag, stamp, useLoad, request, type Row } from "./ui";

export function AdminStoragePolicyDesk({ actor }: { actor: Row }) {
  const { data: policyData, error: policyErr, reload: reloadPolicies } = useLoad("/staff/admin/storage-policy");
  const { data: clockData, error: clockErr, reload: reloadClocks } = useLoad("/staff/storage/clocks");
  const [busy, setBusy] = useState(false);

  const versions: Row[] = policyData?.versions ?? [];
  const clocks: Row[] = clockData?.items ?? [];

  return (
    <div className="stack">
      <div className="page-head">
        <h1>仓储政策与计费配置 · Storage Policy &amp; Custody Clocks (PAGE-M26)</h1>
        <p className="muted">
          管理普通/大货 15 自然日免费期、互斥按件/箱/体积日费率、独立 SoD 审核发布及实物托管计费状态；所有已锁定的历史订单保持原政策不变。
        </p>
      </div>

      <Panel
        title={`Storage Policy Versions (${versions.length})`}
        subtitle={`Signed in as ${actor.display_name ?? actor.email ?? actor.id}`}
      >
        <div className="actions" style={{ marginBottom: 12 }}>
          <Action
            sm
            run={async () => {
              setBusy(true);
              try {
                await request("/staff/admin/storage-policy/seed", "POST", {}, crypto.randomUUID());
                reloadPolicies();
              } finally {
                setBusy(false);
              }
            }}
          >
            Seed Default 15-Day Draft
          </Action>
          <Action
            sm
            run={async () => {
              setBusy(true);
              try {
                await request("/staff/storage/run-accrual-cycle", "POST", {}, crypto.randomUUID());
                reloadClocks();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Running…" : "Run Accrual & Reminder Cycle Now"}
          </Action>
        </div>
        {policyErr && <ErrorBlock error={policyErr} />}
        <Table
          headers={["Version", "Status", "Timezone", "Free Days (Ord/Bulk/Wait)", "Hash", "Published", "Actions"]}
          rows={versions.map((v: Row) => [
            <span key="sv" className="code">{v.semantic_version}</span>,
            <Tag key="st" tone={v.status === "published" ? "green" : v.status === "submitted" ? "yellow" : "gray"}>{v.status}</Tag>,
            String(v.timezone),
            `${v.ordinary_free_days}d / ${v.bulk_free_days}d / ${v.waiting_default_days}d`,
            <span key="h" className="code">{String(v.config_hash ?? "").slice(0, 12)}</span>,
            v.published_at ? stamp(v.published_at) : "—",
            <div key="acts" className="actions">
              {v.status === "draft" && (
                <Action sm run={async () => { await request(`/staff/admin/storage-policy/versions/${v.id}/submit`, "POST", {}, crypto.randomUUID()); reloadPolicies(); }}>
                  Submit
                </Action>
              )}
              {v.status === "submitted" && (
                <Action sm run={async () => { await request(`/staff/admin/storage-policy/versions/${v.id}/publish`, "POST", {}, crypto.randomUUID()); reloadPolicies(); }}>
                  Publish (SoD)
                </Action>
              )}
            </div>,
          ])}
          empty="No storage policy versions created yet."
        />
      </Panel>

      <Panel title={`Active Custody Storage Clocks (${clocks.length})`} subtitle="Live item custody clocks tracked independently of order status.">
        {clockErr && <ErrorBlock error={clockErr} />}
        <Table
          headers={["Item Code", "Kind", "Status", "Free Until", "Billing Unit", "Accrued", "Waived", "Outstanding"]}
          rows={clocks.map((c: Row) => [
            <span key="ic" className="code">{c.item_code}</span>,
            String(c.clock_kind),
            <Tag key="cs" tone={c.status === "overdue_accruing" ? "red" : c.status === "paused_platform" ? "yellow" : "blue"}>{c.status}</Tag>,
            stamp(c.free_until_at),
            `${c.billing_mode ?? "—"} (${c.tier_code ?? "—"})`,
            `$${(Number(c.accrued_gross_cents ?? 0) / 100).toFixed(2)}`,
            `$${(Number(c.waived_cents ?? 0) / 100).toFixed(2)}`,
            `$${(Number(c.outstanding_cents ?? 0) / 100).toFixed(2)}`,
          ])}
          empty="No active storage custody clocks."
        />
      </Panel>
    </div>
  );
}
