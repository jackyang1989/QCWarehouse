"use client";

import { useState } from "react";
import Link from "next/link";
import { Action, ErrorBlock, Panel, Table, Tag, stamp, useWorkspaceStamp, useLoad, request, type Row } from "./ui";
import { BilingualEntityPanel } from "./bilingual-editor";
import { useLocale } from "./locale-context";
import { resolvePortalRoute } from "../packages/core/portal-routes";
import { storageClockDisplay } from "./storage-clock-display";

export function AdminStoragePolicyDesk({ actor }: { actor: Row }) {
  const { data: policyData, error: policyErr, reload: reloadPolicies } = useLoad("/staff/admin/storage-policy");
  const { locale } = useLocale();
  const { copy, pending, review, clock, money } = storageClockDisplay(locale);
  const clockStamp = useWorkspaceStamp();
  const { data, error, denied, refreshing, reload: reloadClocks } = useLoad("/staff/storage/clocks");
  const clockErr = error || (denied ? copy("无法读取仓储记录。", "Storage records are unavailable.") : "");
  const clockData = clockErr || refreshing ? undefined : data;
  const [busy, setBusy] = useState(false);
  const [bilingualVerId, setBilingualVerId] = useState("");
  const [actionNotice, setActionNotice] = useState("");

  const versions: Row[] = policyData?.versions ?? [];
  const clocks: Row[] = clockData?.items ?? [];
  const reviews: Row[] = clockData?.pending_reviews ?? [];

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{copy("仓储政策与计费配置", "Storage Policy & Custody Clocks")}</h1>
        <p className="muted">
          {copy(
            "管理普通/大货 15 自然日免费期、互斥按件/箱/体积日费率、独立 SoD 审核发布及实物托管计费状态；所有已锁定的历史订单保持原政策不变。",
            "Manage ordinary/bulk 15-calendar-day free storage, mutually exclusive unit/carton/volume daily rates, independent SoD publishing, and item custody clocks; locked historical orders retain their original policy.",
          )}
        </p>
      </div>

      <Panel
        title={`${copy("仓储政策版本", "Storage Policy Versions")} (${versions.length})`}
        subtitle={`${copy("当前登录：", "Signed in as ")}${actor.display_name ?? actor.email ?? actor.id}`}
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
            {copy("生成默认 15 天免租草稿", "Seed Default 15-Day Draft")}
          </Action>
          <Action
            sm
            run={async () => {
              setBusy(true);
              try {
                const res = await request("/staff/storage/run-accrual-cycle", "POST", {}, crypto.randomUUID());
                setActionNotice(copy(
                  `已完成仓储周期计费（处理 ${res.accrued_count ?? 0} 项）。`,
                  `Storage accrual cycle completed (${res.accrued_count ?? 0} processed).`,
                ));
                reloadClocks();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? copy("正在执行计费与提醒…", "Running…") : copy("立即执行计费与提醒周期", "Run Accrual & Reminder Cycle Now")}
          </Action>
          <Action
            sm
            run={async () => {
              setBusy(true);
              try {
                const res = await request("/staff/admin/storage/check-reminders", "POST", {}, crypto.randomUUID());
                setActionNotice(copy(
                  `已检查到期与逾期仓储物品并入队 ${res.reminded ?? res.sent_count ?? 0} 条提醒通知。`,
                  `Checked expiring storage items and queued ${res.reminded ?? res.sent_count ?? 0} reminder notification(s).`,
                ));
                reloadClocks();
              } finally {
                setBusy(false);
              }
            }}
          >
            {copy("检查并排队仓储到期提醒", "Check & Queue Storage Reminders")}
          </Action>
        </div>
        {actionNotice && <p className="notice ok" role="status">{actionNotice}</p>}
        {policyErr && <ErrorBlock error={policyErr} />}
        <Table
          headers={[
            copy("版本", "Version"),
            copy("状态", "Status"),
            copy("时区", "Timezone"),
            copy("免费天数（普通/大货/等待）", "Free Days (Ord/Bulk/Wait)"),
            copy("配置摘要", "Hash"),
            copy("发布时间", "Published"),
            copy("操作", "Actions"),
          ]}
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
                  {copy("提交审核", "Submit")}
                </Action>
              )}
              {v.status === "submitted" && (
                <Action sm run={async () => { await request(`/staff/admin/storage-policy/versions/${v.id}/publish`, "POST", {}, crypto.randomUUID()); reloadPolicies(); }}>
                  {copy("独立发布 (SoD)", "Publish (SoD)")}
                </Action>
              )}
            </div>,
          ])}
          empty={copy("暂未创建任何仓储政策版本。", "No storage policy versions created yet.")}
        />
      </Panel>

      {versions.length > 0 && (() => {
        const activeVer = versions.find((v) => String(v.id) === bilingualVerId)
          ?? versions.find((v) => v.status === "published")
          ?? versions[0];
        if (!activeVer) return null;
        const summarySource = String(
          activeVer.notes?.trim()
            || copy(
              `${activeVer.policy_code} ${activeVer.semantic_version}（普通 ${activeVer.ordinary_free_days} 天 / 批量 ${activeVer.bulk_free_days} 天 / 等待 ${activeVer.waiting_default_days} 天免租）`,
              `${activeVer.policy_code} ${activeVer.semantic_version} (Ord ${activeVer.ordinary_free_days}d / Bulk ${activeVer.bulk_free_days}d / Wait ${activeVer.waiting_default_days}d free)`,
            ),
        );
        return (
          <div className="stack" style={{ gap: 8 }}>
            <label className="row" style={{ gap: 8, alignItems: "center" }}>
              <span className="small muted">{copy("选择保管政策版本（双语译文）", "Policy version for bilingual overlay")}</span>
              <select value={String(activeVer.id)} onChange={(e) => setBilingualVerId(e.target.value)}>
                {versions.map((v) => (
                  <option key={String(v.id)} value={String(v.id)}>
                    {v.semantic_version} ({v.status})
                  </option>
                ))}
              </select>
            </label>
            <BilingualEntityPanel
              key={String(activeVer.id)}
              entityType="storage_policy_version"
              entityId={String(activeVer.id)}
              entityLabel={`${String(activeVer.policy_code)} · ${String(activeVer.semantic_version)}`}
              purposeCode="KNOWLEDGE_TRANSLATION_DRAFT"
              actor={actor}
              fields={[
                {
                  field_key: "notes",
                  label: copy("Policy summary & notes", "保管政策说明与备注"),
                  source_text: summarySource,
                },
              ]}
            />
          </div>
        );
      })()}

      {reviews.length > 0 && <Panel title={`${copy("仓储记录待核对", "Storage records under review")} (${reviews.length})`}
        subtitle={copy("请对照原协议和计费记录核实。不按现行政策追溯补算。", "Check the original agreement and entries. Do not apply current terms retroactively.")}>
        <Table headers={[copy("订单", "Order"), copy("实物", "Item"), copy("待核内容", "Review needed"), copy("操作", "Action")]}
          rows={reviews.map(r => {
            const order = typeof r.order_public_no === "string" ? r.order_public_no.trim() : "";
            const href = order && `/admin/orders/${encodeURIComponent(order)}`;
            return [
              order || "—", r.item_code, review(r.reason),
              href && resolvePortalRoute(href)?.view === "staff-order" ? <Link key="order" href={href}>{copy("核对原订单", "Review order")}</Link> : "—",
            ];
          })} />
      </Panel>}

      <Panel title={copy("实物仓储计时", "Storage clocks") + (clockData ? ` (${clocks.length})` : "")}
        subtitle={copy("各件仓储计时与订单状态分开记录。", "Each storage clock is tracked independently of the order status.")}>
        {clockErr && <ErrorBlock error={clockErr} />}
        {!clockData && !clockErr && <p role="status">{copy("正在加载仓储记录…", "Loading storage records…")}</p>}
        {clockData && <Table
          headers={[copy("实物", "Item"), copy("阶段", "Stage"), copy("状态", "Status"), copy("免费期截止", "Free until"),
            copy("计费方式 / 单价", "Basis / Unit rate"), copy("累计", "Accrued"), copy("减免", "Waived"), copy("未结", "Outstanding")]}
          rows={clocks.map(c => {
            const display = clock(c);
            return [
              <span key="ic" className="code">{c.item_code}</span>,
              display.kind,
              <Tag key="cs" tone={display.tone}>{display.status}</Tag>,
              c.free_until_at ? clockStamp(c.free_until_at) : pending,
              !display.mode ? "—" : <span key="basis">{display.mode}{c.tier_code && ` (${c.tier_code})`}<br />{display.rate(c.unit_rate_cents)}</span>,
              money(c.accrued_gross_cents, c.currency),
              money(c.waived_cents, c.currency),
              money(c.outstanding_cents, c.currency),
            ];
          })}
          empty={copy("暂无实物仓储计时记录。", "No storage clock records.")}
        />}
      </Panel>
    </div>
  );
}
