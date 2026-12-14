"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { formatAiBillingMinor } from "./ai-billing-money";
import {
  AdminTabs,
  BizTag,
  COST_BASIS_ZH,
  CopyId,
  EXCEPTION_DOMAIN_ZH,
  EXCEPTION_PARTY_ZH,
  EXCEPTION_SEVERITY_ZH,
  EXCEPTION_TRIAGE_ZH,
  EmptyState,
  PROFIT_STATUS_ZH,
  StatusBanner,
} from "./admin-labels";
import { useLocale } from "./i18n-client";
import { ErrorBlock, Field, Form, Panel, request, stamp, Tag, text, useLoad, type Row } from "./ui";

function fmtMoneyMap(map: Record<string, number> | undefined | null) {
  if (!map || Object.keys(map).length === 0) return "0";
  return Object.entries(map)
    .map(([cur, cents]) => `${cur} ${(cents / 100).toFixed(2)}`)
    .join(" / ");
}

function fmtBytes(bytes: number | undefined | null) {
  if (bytes === undefined || bytes === null) return "—";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function inferExceptionCopy(item: Row, zh: boolean) {
  if (!zh) {
    return {
      title: String(item.title ?? ""),
      summary: typeof item.summary === "string" ? item.summary : JSON.stringify(item.summary ?? ""),
      action: String(item.next_action_hint ?? ""),
      impact: String(item.customer_impact ?? ""),
    };
  }
  const copy = (english: string, chinese: string) => (zh ? chinese : english);
  const rawTitle = String(item.title ?? "");
  const rawSummary = typeof item.summary === "string" ? item.summary : JSON.stringify(item.summary ?? "");
  let fallbackTitle = String(item.title_zh ?? "");
  let fallbackSummary = String(item.summary_zh ?? "");
  let fallbackAction = String(item.next_action_hint_zh ?? "");
  let fallbackImpact = String(item.customer_impact_zh ?? "");

  if (!fallbackTitle) {
    if (rawTitle.includes("DB_SCHEMA_OR_TRIGGERS_MISSING")) {
      fallbackTitle = copy("[Database] DB migrations/triggers need calibration", "[数据库与事务锁] 数据库迁移或核心防篡改触发器待校准");
      fallbackSummary ||= rawSummary;
    } else if (rawTitle.includes("TEMP_DISK_CRITICAL") || rawTitle.includes("TEMP_DISK_LOW")) {
      fallbackTitle = rawTitle.includes("CRITICAL") ? copy("[Host Disk] Temp disk critical", "[宿主机磁盘] 临时磁盘空间严重不足") : copy("[Host Disk] Temp disk low", "[宿主机磁盘] 临时磁盘可用空间偏低");
      fallbackSummary ||= rawSummary;
    } else if (rawTitle.includes("EMAIL_DELIVERY_PROOF_MISSING")) {
      fallbackTitle = copy("[Email] Delivery receipt missing", "[事务邮件] 已启用邮件通道缺近期真实投递回执");
      fallbackSummary ||= rawSummary;
    } else if (rawTitle.toLowerCase().includes("backup")) {
      fallbackTitle = copy("[Backup] Backup RPO incomplete", "[备份与恢复] 数据库未在 RPO 目标内完成验证备份");
      fallbackSummary ||= rawSummary;
    } else {
      fallbackTitle = rawTitle;
    }
  }
  if (!fallbackSummary) fallbackSummary = rawSummary;
  if (!fallbackAction) fallbackAction = String(item.next_action_hint ?? copy("Inspect live business source.", "请前往对应业务页面核查真实业务源。"));
  if (!fallbackImpact) fallbackImpact = String(item.customer_impact ?? copy("Impact pending assessment", "影响范围待确认"));
  return {
    title: fallbackTitle,
    summary: fallbackSummary,
    action: fallbackAction,
    impact: fallbackImpact,
  };
}

const FX_SOURCE_LABELS: Record<string, [string, string]> = {
  unknown: ["Unknown / FX source not configured", "未知 / 尚未配置权威汇率源"],
  configured_manual: ["Admin configured FX", "后台核定汇率"],
  ecb_daily: ["ECB daily reference", "欧洲央行日常牌价"],
  provider_settlement: ["PSP settlement rate", "支付渠道实结汇率"],
};

export function AdminExceptionsProfitDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (english: string, chinese: string) => (zh ? chinese : english);
  const roles: string[] = Array.isArray(actor?.roles) ? actor.roles.map(String) : [];
  const canTriage = roles.some((r) => ["super_admin", "warehouse_admin", "support", "finance"].includes(r));
  const canProfit = roles.includes("super_admin") || roles.includes("finance");
  const canStorage = roles.some((r) => ["super_admin", "finance", "warehouse_admin", "support", "reviewer"].includes(r));

  const [tab, setTab] = useState<"exceptions" | "profit" | "simulation">("exceptions");
  const [domainFilter, setDomainFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState("");
  const [triageFilter, setTriageFilter] = useState("");
  const [includeClosed, setIncludeClosed] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [financeQuery, setFinanceQuery] = useState("");

  const excParams = new URLSearchParams();
  if (domainFilter) excParams.set("domain", domainFilter);
  if (severityFilter) excParams.set("severity", severityFilter);
  if (triageFilter) excParams.set("triage_status", triageFilter);
  if (includeClosed) excParams.set("include_closed", "true");
  const excUrl = `/staff/admin/exceptions${excParams.toString() ? `?${excParams.toString()}` : ""}`;

  const excLoad = useLoad(excUrl);
  const storageLoad = useLoad(canStorage ? "/staff/admin/storage-accounting" : null);
  const profitLoad = useLoad(canProfit ? `/staff/admin/profit-analytics${financeQuery}` : null);

  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const exc = excLoad.data;
  const storage = storageLoad.data;
  const profit = profitLoad.data;
  const items: Row[] = useMemo(() => (Array.isArray(exc?.items) ? exc.items : []), [exc?.items]);
  const staffCandidates: Row[] = useMemo(() => (Array.isArray(exc?.staff_candidates) ? exc.staff_candidates : []), [exc?.staff_candidates]);

  const selectedItem = useMemo(
    () => items.find((it) => it.dedup_key === selectedKey) ?? items[0] ?? null,
    [items, selectedKey],
  );

  const summary = useMemo(() => {
    if (exc?.summary_counts) return exc.summary_counts;
    return {
      total_active: items.filter((i) => i.source_is_active).length,
      critical: items.filter((i) => i.source_is_active && i.severity === "critical").length,
      high: items.filter((i) => i.source_is_active && i.severity === "high").length,
      unassigned: items.filter((i) => i.source_is_active && !i.assigned_to && i.responsibility_party === "unassigned").length,
      escalated: items.filter((i) => i.source_is_active && (i.triage_status === "escalated" || Number(i.escalation_level ?? 0) > 0)).length,
    };
  }, [exc?.summary_counts, items]);

  const aiExpenses = profit?.direct_variable_costs?.ai_services;
  const aiMetricReady = typeof aiExpenses?.unknown_reservation_count === "number";
  useEffect(() => {
    if (!canProfit || !aiMetricReady || window.location.hash !== "#ai-profit-costs") return;
    setTab("profit");
    const frame = requestAnimationFrame(() => {
      const metric = document.getElementById("ai-profit-costs");
      metric?.focus({ preventScroll: true });
      metric?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [canProfit, aiMetricReady]);

  async function runTriage(dedupKey: string, body: Record<string, unknown>, label: string) {
    if (busyKey === dedupKey) return;
    setBusyKey(dedupKey);
    setErr(undefined);
    try {
      const res = await request(`/staff/admin/exceptions/${encodeURIComponent(dedupKey)}/triage`, "POST", body);
      const triageEntry = EXCEPTION_TRIAGE_ZH[String(res.assignment?.triage_status ?? "")];
      setNotice(copy(
        `${label} completed (${dedupKey}, triage: ${res.assignment?.triage_status}, live source: ${res.live_source_status}).`,
        `${label}已执行（当前处置态：${triageEntry?.label ?? res.assignment?.triage_status}，业务源状态：${res.live_source_status}）。`,
      ));
      excLoad.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }

  const pageTabs = [
    { id: "exceptions", label: copy("Unified Exceptions", "统一异常中心"), count: exc?.total_matching ?? items.length },
    ...(canProfit || canStorage ? [{ id: "profit", label: copy("Profit & Cost Analytics", "经营利润与成本分析") }] : []),
    ...(canProfit ? [{ id: "simulation", label: copy("Rate Preflight Simulation", "费率发布前试算") }] : []),
  ];

  const profitStatus = String(profit?.profitability?.status ?? "pending");
  const profitStatusEntry = PROFIT_STATUS_ZH[profitStatus] ?? { label: profitStatus, labelEn: profitStatus, tone: "gray" as const };
  const storageCostBasis = String(storage?.cost_estimate?.cost_basis ?? "unknown");
  const storageBasisLabel = COST_BASIS_ZH[storageCostBasis]
    ? copy(COST_BASIS_ZH[storageCostBasis].en, COST_BASIS_ZH[storageCostBasis].zh)
    : storageCostBasis;
  const fxSource = String(profit?.fx?.fx_source ?? "unknown");

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("Operational Exceptions & True Profit Console", "异常与经营分析中心")}</h1>
          <p className="muted">
            {copy(
              "Live-source operational exceptions (excluding garment inspection defects) paired with multi-currency revenue, reconciled AI/shipping/storage costs, and tariff preflight.",
              "聚合十类真实业务源运营异常（严格与服装瑕疵缺陷隔离），并与多币种真实收入、运费/包材/AI/物理存储成本及费率发布前试算统一管理。",
            )}
          </p>
        </div>
        <div className="actions">
          <Link className="button sm" href="/admin/monitoring">{copy("System Health", "系统监控与健康")}</Link>
          <Link className="button sm" href="/admin/reconciliation">{copy("Reconciliation", "资金与状态对账")}</Link>
          {canProfit && (
            <a href={`/api/v1/staff/admin/finance/orders.csv${financeQuery}`} className="button sm">
              {copy("Export Orders CSV (MFA)", "导出订单明细 CSV")}
            </a>
          )}
          <button
            type="button"
            className="button sm"
            onClick={() => {
              excLoad.reload();
              storageLoad.reload();
              profitLoad.reload();
            }}
          >
            {copy("Refresh", "刷新数据")}
          </button>
        </div>
      </div>

      <AdminTabs tabs={pageTabs} active={tab} onChange={(next) => setTab(next as typeof tab)} />

      {!canProfit && (
        <StatusBanner tone="info" title={copy("Financial Access Notice", "财务权限说明")}>
          {copy(
            "Your role cannot view financial profit metrics (costs and contribution margins are redacted; finance or super admin only). Exception items are scoped to your authorized warehouses.",
            "当前岗位无财务成本与利润查看权（相关财务数据已自动脱敏）；下方异常队列按当前岗位的授权仓库范围展示。",
          )}
        </StatusBanner>
      )}
      {excLoad.error && <ErrorBlock error={excLoad.error} />}
      {storageLoad.error && <ErrorBlock error={storageLoad.error} />}
      {profitLoad.error && <ErrorBlock error={profitLoad.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}

      {tab === "exceptions" && (
        <>
          <dl className="admin-kv-grid" style={{ marginBottom: 14 }}>
            <div className="admin-kv-item">
              <dt>{copy("Active Exceptions", "当前活跃异常")}</dt>
              <dd>{summary.total_active ?? 0}</dd>
            </div>
            <div className="admin-kv-item">
              <dt>{copy("Critical Blockers", "严重阻断")}</dt>
              <dd className="danger">{summary.critical ?? 0}</dd>
            </div>
            <div className="admin-kv-item">
              <dt>{copy("Unassigned", "待分派认领")}</dt>
              <dd>{summary.unassigned ?? 0}</dd>
            </div>
            <div className="admin-kv-item">
              <dt>{copy("Escalated", "已升级督办")}</dt>
              <dd>{summary.escalated ?? 0}</dd>
            </div>
          </dl>

          <Panel
            title={copy(
              `Unified Exceptions Queue (${exc?.total_matching ?? items.length} matching)`,
              `统一异常队列（当前匹配 ${exc?.total_matching ?? items.length} 项）`,
            )}
            subtitle={copy(
              "Customer garment/product defects belong strictly to inspection reports and are excluded here. Exceptions close only when their live business source resolves.",
              "客户商品瑕疵归属质检报告缺陷结论，已与本队列严格隔离；运维及履约异常仅在真实业务源核验解决后方可关闭，禁止人工伪关闭。",
            )}
          >
            <div className="ops-toolbar">
              <label className="ops-field">
                <span>{copy("Source Domain", "异常来源域")}</span>
                <select value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)}>
                  <option value="">{copy("All authorized domains (10)", "全部授权来源域（十类）")}</option>
                  {Object.entries(EXCEPTION_DOMAIN_ZH).map(([code, meta]) => (
                    <option key={code} value={code}>{copy(meta.labelEn ?? code, meta.label)}</option>
                  ))}
                </select>
              </label>

              <label className="ops-field">
                <span>{copy("Severity", "严重程度")}</span>
                <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)}>
                  <option value="">{copy("All severities", "全部严重度")}</option>
                  {Object.entries(EXCEPTION_SEVERITY_ZH).map(([code, meta]) => (
                    <option key={code} value={code}>{copy(meta.labelEn ?? code, meta.label)}</option>
                  ))}
                </select>
              </label>

              <label className="ops-field">
                <span>{copy("Triage State", "处置状态")}</span>
                <select value={triageFilter} onChange={(e) => setTriageFilter(e.target.value)}>
                  <option value="">{copy("All triage states", "全部处置态")}</option>
                  {Object.entries(EXCEPTION_TRIAGE_ZH).map(([code, meta]) => (
                    <option key={code} value={code}>{copy(meta.labelEn ?? code, meta.label)}</option>
                  ))}
                </select>
              </label>

              <label className="ops-check">
                <input type="checkbox" checked={includeClosed} onChange={(e) => setIncludeClosed(e.target.checked)} />
                <span>{copy("Include source-verified closed", "显示业务源已核验关闭记录")}</span>
              </label>
            </div>

            {items.length === 0 ? (
              <EmptyState
                kind={domainFilter || severityFilter || triageFilter ? "filtered" : "empty"}
                title={copy("No active operational exceptions", "当前筛选条件下暂无异常")}
                description={copy(
                  "All monitored domains within your access scope currently have no unresolved exceptions.",
                  "权限范围内的十类真实业务源与监控探针当前均无未关闭异常。",
                )}
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{copy("Severity", "严重度")}</th>
                      <th>{copy("Domain", "来源域")}</th>
                      <th>{copy("Issue Details & Next Step", "异常详情与建议处理")}</th>
                      <th>{copy("Owner", "责任方 / 负责人")}</th>
                      <th>{copy("Triage State", "处置态")}</th>
                      {canTriage && <th>{copy("Actions", "快捷处置")}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item: Row) => {
                      const info = inferExceptionCopy(item, zh);
                      const partyKey = String(item.responsibility_party ?? "unassigned");
                      const partyObj = EXCEPTION_PARTY_ZH[partyKey];
                      const partyLabel = partyObj ? copy(partyObj.en, partyObj.zh) : partyKey;
                      const ownerDisplay = item.assigned_to_name ? `${partyLabel} · ${item.assigned_to_name}` : partyLabel;
                      const isSelected = selectedItem?.dedup_key === item.dedup_key;
                      const busy = busyKey === item.dedup_key;
                      return (
                        <tr key={item.dedup_key} className={isSelected ? "exc-row-selected" : undefined}>
                          <td className="nowrap-cell">
                            <BizTag dict={EXCEPTION_SEVERITY_ZH} value={String(item.severity ?? "")} />
                          </td>
                          <td className="nowrap-cell">
                            <BizTag dict={EXCEPTION_DOMAIN_ZH} value={String(item.source_domain ?? "")} />
                          </td>
                          <td>
                            <div className="cell-stack" style={{ gap: 4 }}>
                              <strong>{info.title}</strong>
                              <div className="muted" style={{ fontSize: 12.5, overflowWrap: "anywhere" }}>{info.summary}</div>
                              <div className="actions" style={{ gap: 8, marginTop: 2 }}>
                                <CopyId value={String(item.dedup_key)} />
                                <small className="muted">{copy("Discovered ", "首次发现：")}{stamp(item.created_at)}</small>
                                {item.financial_exposure_cents !== null && item.financial_exposure_cents !== undefined && (
                                  <Tag tone="red">
                                    {copy("Exposure ", "风险金额：")}{item.financial_currency ?? "USD"} {(Number(item.financial_exposure_cents) / 100).toFixed(2)}
                                  </Tag>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="nowrap-cell">
                            <div className="cell-stack" style={{ gap: 3 }}>
                              <span>{ownerDisplay}</span>
                              {Number(item.escalation_level ?? 0) > 0 && (
                                <Tag tone="red">{copy(`Escalated L${item.escalation_level}`, `升级督办 L${item.escalation_level}`)}</Tag>
                              )}
                            </div>
                          </td>
                          <td className="nowrap-cell">
                            <BizTag dict={EXCEPTION_TRIAGE_ZH} value={String(item.triage_status ?? "open")} />
                          </td>
                          {canTriage && (
                            <td className="nowrap-cell">
                              <div className="actions" style={{ flexWrap: "nowrap", gap: 6 }}>
                                <button
                                  type="button"
                                  className="button sm"
                                  disabled={busy}
                                  onClick={() => runTriage(String(item.dedup_key), { action: "claim" }, copy("Claim exception", "认领异常"))}
                                >
                                  {copy("Claim", "认领")}
                                </button>
                                <button
                                  type="button"
                                  className={`button sm${isSelected ? " primary" : ""}`}
                                  onClick={() => setSelectedKey(String(item.dedup_key))}
                                >
                                  {copy("Triage", "转派/备注")}
                                </button>
                                <Link href={String(item.deep_link || "/admin")} className="button sm">
                                  {copy("Open Source", "前往处理")}
                                </Link>
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {canTriage && selectedItem && (() => {
            const info = inferExceptionCopy(selectedItem, zh);
            const busy = busyKey === selectedItem.dedup_key;
            return (
              <Panel
                title={copy("Selected Exception Governance & Reassignment", "选中异常处置、转派与核验闭环")}
                subtitle={copy(
                  "Reassign to active staff without entering raw UUIDs; source verification rejects active faults automatically.",
                  "直接选择在职员工进行转派与备注登记，无需手填员工 UUID；点击「核验源关闭」时后台将强制核验业务源是否已真实恢复。",
                )}
              >
                <div className="exc-detail-box">
                  <div className="actions" style={{ marginBottom: 8 }}>
                    <BizTag dict={EXCEPTION_SEVERITY_ZH} value={String(selectedItem.severity ?? "")} />
                    <BizTag dict={EXCEPTION_DOMAIN_ZH} value={String(selectedItem.source_domain ?? "")} />
                    <BizTag dict={EXCEPTION_TRIAGE_ZH} value={String(selectedItem.triage_status ?? "open")} />
                    <CopyId value={String(selectedItem.dedup_key)} short={false} />
                  </div>
                  <p><strong>{info.title}</strong></p>
                  <p className="muted">{info.summary}</p>
                  <p style={{ marginTop: 6 }}>
                    <strong>{copy("Customer Impact: ", "业务影响：")}</strong>{info.impact}
                    {" · "}
                    <strong>{copy("Next Step: ", "建议排查：")}</strong>{info.action}
                  </p>
                  {selectedItem.triage_note && (
                    <p className="notice" style={{ marginTop: 8 }}>
                      <strong>{copy("Latest Triage Note: ", "最近处置备注：")}</strong>{String(selectedItem.triage_note)}
                    </p>
                  )}
                  <div className="actions" style={{ marginTop: 10 }}>
                    <button
                      type="button"
                      className="button sm primary"
                      disabled={busy}
                      onClick={() => runTriage(String(selectedItem.dedup_key), { action: "claim" }, copy("Claim exception", "认领异常"))}
                    >
                      {copy("Claim to Me", "我来认领处理")}
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={busy}
                      onClick={() => runTriage(String(selectedItem.dedup_key), { action: "escalate" }, copy("Escalate exception", "升级督办"))}
                    >
                      {copy("Escalate (+1 Level)", "升级督办")}
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={busy}
                      onClick={() => runTriage(String(selectedItem.dedup_key), { action: "verify_source_closed" }, copy("Verify source closed", "核验业务源关闭"))}
                    >
                      {copy("Verify Source Closed", "核验源关闭")}
                    </button>
                    {(selectedItem.triage_status === "verified_closed_by_source" || selectedItem.triage_status === "escalated") && (
                      <button
                        type="button"
                        className="button sm"
                        disabled={busy}
                        onClick={() => runTriage(String(selectedItem.dedup_key), { action: "reopen" }, copy("Reopen exception", "重新打开异常"))}
                      >
                        {copy("Reopen", "重开异常")}
                      </button>
                    )}
                    <Link href={String(selectedItem.deep_link || "/admin")} className="button sm">
                      {copy("Jump to Source Workbench", "进入业务源处理页")}
                    </Link>
                  </div>
                </div>

                <Form
                  key={String(selectedItem.dedup_key)}
                  label={copy("Save Reassignment / Triage Note", "保存转派或追加处置备注")}
                  run={async (f) => {
                    const action = text(f, "action") || "note";
                    const body: Record<string, unknown> = { action };
                    const assigned = text(f, "assigned_to").trim();
                    if (assigned) body.assigned_to = assigned;
                    const resp = text(f, "responsibility_party").trim();
                    if (resp) body.responsibility_party = resp;
                    const note = text(f, "note").trim();
                    if (note) body.note = note;
                    await runTriage(
                      String(selectedItem.dedup_key),
                      body,
                      action === "reassign" ? copy("Reassign exception", "转派异常") : copy("Append note", "追加处置备注"),
                    );
                  }}
                >
                  <div className="grid three">
                    <label>{copy("Selected Exception", "当前处理异常")}
                      <select
                        value={String(selectedItem.dedup_key)}
                        onChange={(e) => setSelectedKey(e.target.value)}
                      >
                        {items.map((it) => {
                          const itInfo = inferExceptionCopy(it, zh);
                          return (
                            <option key={it.dedup_key} value={String(it.dedup_key)}>
                              {itInfo.title}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    <label>{copy("Action", "治理动作")}
                      <select name="action" defaultValue="note">
                        <option value="note">{copy("Append triage note", "追加处置备注")}</option>
                        <option value="reassign">{copy("Reassign to active staff", "转派至指定在职员工")}</option>
                      </select>
                    </label>
                    <label>{copy("Responsibility Party", "责任归口团队")}
                      <select name="responsibility_party" defaultValue="">
                        <option value="">{copy("Keep current", "保持当前不变")}</option>
                        {Object.entries(EXCEPTION_PARTY_ZH).map(([code, meta]) => (
                          <option key={code} value={code}>{copy(meta.en, meta.zh)}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="grid two">
                    <label>{copy("Assign Staff Member (required for reassign)", "指派在职员工（选择转派时必选）")}
                      <select name="assigned_to" defaultValue={String(selectedItem.assigned_to ?? "")}>
                        <option value="">{copy("Choose active staff member…", "请选择在职员工…")}</option>
                        {staffCandidates.map((staff) => (
                          <option key={String(staff.id)} value={String(staff.id)}>
                            {String(staff.display_name)} ({Array.isArray(staff.roles) ? staff.roles.join(", ") : ""})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>{copy("Triage Note / Verified Facts", "核验事实或交接说明")}
                      <input name="note" placeholder={copy("Record verified facts or reassignment rationale", "输入已核验事实、排查进度或转派交接说明")} />
                    </label>
                  </div>
                </Form>
              </Panel>
            );
          })()}
        </>
      )}

      {tab === "profit" && (
        <>
          {canProfit && (
            <Panel title={copy("Financial Period Filter (UTC)", "经营核算期间筛选（UTC）")}>
              <Form
                inline
                label={copy("Apply Period", "应用期间筛选")}
                run={async (fields) => {
                  const params = new URLSearchParams();
                  const from = text(fields, "from");
                  const to = text(fields, "to");
                  if (from && to && from > to) throw new Error(copy("End date cannot precede start date.", "结束日期不能早于开始日期。"));
                  if (from) params.set("from", from);
                  if (to) params.set("to", to);
                  setFinanceQuery(params.size ? `?${params}` : "");
                }}
              >
                <Field name="from" label={copy("Start Date", "开始日期")} type="date" required={false} />
                <Field name="to" label={copy("End Date", "结束日期")} type="date" required={false} />
              </Form>
            </Panel>
          )}

          {canProfit && profit && (
            <Panel
              title={copy("True Operating Profit Analytics", "真实经营利润与成本核算")}
              subtitle={copy(
                "Test orders excluded by default; USD/CNY revenues separated; actual vs estimated vs unknown costs explicitly flagged.",
                "默认剔除演示/测试订单；USD 与 CNY 收入分币种列示；未知成本绝不伪装为 0。",
              )}
            >
              <div className="metric-strip">
                <div className="metric">
                  <span>{copy("Net Revenue (by Currency)", "净收入（分币种）")}</span>
                  <strong>{fmtMoneyMap(profit.revenue?.net_by_currency)}</strong>
                  <small>{copy(
                    `Excluded test orders: ${profit.test_orders_excluded_count ?? 0} · Undated events: ${profit.revenue?.undated_event_count ?? 0}`,
                    `已剔除测试单：${profit.test_orders_excluded_count ?? 0} 单 · 日期未知资金记录：${profit.revenue?.undated_event_count ?? 0} 笔`,
                  )}</small>
                </div>
                <div className="metric">
                  <span>{copy("Ending Receivables (by Currency)", "期末未收应收（分币种）")}</span>
                  <strong>{fmtMoneyMap(profit.receivables?.outstanding_by_currency)}</strong>
                  <small>{copy(`Missing historical basis: ${profit.receivables?.unknown_obligation_count ?? 0}`, `缺历史凭证依据：${profit.receivables?.unknown_obligation_count ?? 0} 笔`)}</small>
                </div>
                <div className="metric">
                  <span>{copy("Actual Shipping / Packing (CNY)", "实付运费 / 包材耗材（CNY）")}</span>
                  <strong>
                    ¥{((profit.direct_variable_costs?.outbound_shipping_cny?.actual_cny_cents ?? 0) / 100).toFixed(2)} / ¥
                    {((profit.direct_variable_costs?.packing_materials_cny?.actual_cny_cents ?? 0) / 100).toFixed(2)}
                  </strong>
                  <small>
                    {copy(
                      `Unknown shipping cartons: ${profit.direct_variable_costs?.outbound_shipping_cny?.unknown_cartons ?? 0} · Unknown packing cartons: ${profit.direct_variable_costs?.packing_materials_cny?.unknown_cartons ?? 0}`,
                      `未知运费出库箱：${profit.direct_variable_costs?.outbound_shipping_cny?.unknown_cartons ?? 0} · 未知包材箱：${profit.direct_variable_costs?.packing_materials_cny?.unknown_cartons ?? 0}`,
                    )}
                  </small>
                </div>
                {aiExpenses && typeof aiExpenses.unknown_reservation_count === "number" && (
                  <div className="metric" id="ai-profit-costs" tabIndex={-1} style={{ scrollMarginTop: 110 }}>
                    <span>{copy("Reconciled AI Translation Expenses", "已核销 AI 翻译成本")}</span>
                    <strong>{Object.keys(aiExpenses.reconciled_by_currency ?? {}).length
                      ? Object.entries(aiExpenses.reconciled_by_currency).map(([currency, amount]) =>
                          formatAiBillingMinor(amount, currency, copy)).join(" / ")
                      : copy("No verified amount", "暂无已核实金额")}</strong>
                    {Object.keys(aiExpenses.linked_invocation_reconciled_by_currency ?? {}).length > 0 && <small>
                      {copy("Linked invoice adjustments", "关联调用人工核销（单列）")}{": "}
                      {Object.entries(aiExpenses.linked_invocation_reconciled_by_currency).map(([currency, amount]) =>
                        formatAiBillingMinor(amount, currency, copy)).join(" / ")}
                    </small>}
                    {Object.keys(aiExpenses.estimated_by_currency ?? {}).length > 0 && <small>
                      {copy("Separate call estimates", "调用估算（单列）")}{": "}
                      {Object.entries(aiExpenses.estimated_by_currency).map(([currency, amount]) =>
                        formatAiBillingMinor(amount, currency, copy)).join(" / ")}
                    </small>}
                    <small>{copy(
                      `Unknown costs: ${aiExpenses.unknown_reservation_count} without a receipt · ${aiExpenses.unknown_invocation_count ?? 0} recorded ${aiExpenses.unknown_invocation_count === 1 ? "call" : "calls"}`,
                      `待核费用：${aiExpenses.unknown_reservation_count} 笔无回执预占 · ${aiExpenses.unknown_invocation_count ?? 0} 次调用待确认`,
                    )}</small>
                    <small><Link href="/admin/finance#ai-reservations">{copy("Review AI billing records", "查看预占与核销明细")}</Link></small>
                  </div>
                )}
                <div className="metric">
                  <span>{copy("Accounting Completeness", "利润核算完整度")}</span>
                  <strong>
                    <Tag tone={profitStatusEntry.tone}>{copy(profitStatusEntry.labelEn ?? profitStatus, profitStatusEntry.label)}</Tag>
                  </strong>
                  <small>{copy("FX Source: ", "汇率口径：")}{FX_SOURCE_LABELS[fxSource] ? copy(FX_SOURCE_LABELS[fxSource][0], FX_SOURCE_LABELS[fxSource][1]) : fxSource}</small>
                </div>
                <div className="metric">
                  <span>{copy("Contribution Margin (USD)", "贡献利润（USD）")}</span>
                  <strong>
                    {profit.profitability?.contribution_margin_usd_cents === null
                      ? copy("Accounting Evidence Pending", "待补齐核算证据")
                      : `$${(profit.profitability.contribution_margin_usd_cents / 100).toFixed(2)}`}
                  </strong>
                  <small>
                    <a href={`/api/v1/staff/admin/finance/orders.csv${financeQuery}`} className="link">
                      {copy("Export Orders CSV (MFA)", "导出订单明细 CSV（需 MFA）")}
                    </a>
                  </small>
                </div>
              </div>
            </Panel>
          )}

          {storage && (
            <Panel title={copy("Object Storage Physical Bytes & Deduplicated Logical Links", "对象存储物理字节与逻辑引用去重核算")}>
              <div className="metric-strip">
                <div className="metric">
                  <span>{copy("Originals Physical Bytes (Deduped)", "原件物理字节（去重）")}</span>
                  <strong>{fmtBytes(storage.physical_bytes?.originals)}</strong>
                  <small>{copy("Billed by unique object_key, never duplicated across reports", "按唯一存储对象键核算，同一证据跨多份报告引用不重复计费")}</small>
                </div>
                <div className="metric">
                  <span>{copy("Variants / PDFs / Exports Bytes", "派生图 / PDF / 导出物理字节")}</span>
                  <strong>
                    {fmtBytes(
                      (storage.physical_bytes?.derivatives ?? 0) +
                        (storage.physical_bytes?.report_pdfs ?? 0) +
                        (storage.physical_bytes?.exports ?? 0),
                    )}
                  </strong>
                  <small>{copy(
                    `Quarantined ${fmtBytes(storage.physical_bytes?.quarantined)} · Staging ${fmtBytes(storage.physical_bytes?.staging_incomplete)}`,
                    `隔离区 ${fmtBytes(storage.physical_bytes?.quarantined)} · 未完成暂存 ${fmtBytes(storage.physical_bytes?.staging_incomplete)}`,
                  )}</small>
                </div>
                <div className="metric">
                  <span>{copy("Logical Refs / Shared Dedup Savings", "逻辑引用总量 / 共享去重节省")}</span>
                  <strong>{fmtBytes(storage.logical_references?.logical_reference_bytes)}</strong>
                  <small>{copy("Dedup savings ", "共享去重节省 ")}{fmtBytes(storage.logical_references?.shared_dedup_savings_bytes)}</small>
                </div>
                <div className="metric">
                  <span>{copy("Monthly Storage Cost Estimate", "月度存储成本估算")}</span>
                  <strong>
                    {storage.cost_estimate?.redacted
                      ? copy("Redacted", "仅财务/超管可见")
                      : storageCostBasis === "unknown"
                        ? copy("Not configured", "待配置存储费率")
                        : `${storage.cost_estimate?.currency} ${(Number(storage.cost_estimate?.estimated_monthly_storage_cents ?? 0) / 100).toFixed(2)}`}
                  </strong>
                  <small>{copy("Basis: ", "核算口径：")}{storage.cost_estimate?.redacted ? copy("Finance / Super Admin only", "已脱敏") : storageBasisLabel}</small>
                </div>
              </div>
            </Panel>
          )}
        </>
      )}

      {tab === "simulation" && canProfit && (
        <Panel
          title={copy("Pre-Release Rate Simulation", "商业费率发布前试算")}
          subtitle={copy(
            "Validates 1-unit minimum order, 3-sample comparison, 10-unit order, 50-unit partial inspection, and add-on duplicate guards before publishing pricing.",
            "发布正式商业价目表前，按美元口径验证最小起订、3 件对比、10 件标准单、50 件整批抽检及附加模块防重收费规则。",
          )}
        >
          <Form
            label={copy("Run Draft Rate Simulation", "执行费率发布前试算")}
            run={async (f) => {
              setErr(undefined);
              const unitCents = Math.round(Number(text(f, "standard_unit_price_usd") || "12") * 100);
              const compareCents = Math.round(Number(text(f, "compare_3_bundle_price_usd") || "50") * 100);
              const addonCents = Math.round(Number(text(f, "addon_unit_price_usd") || "5") * 100);
              const addonCodes = text(f, "addon_module_codes")
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
                .map((code) => ({
                  code,
                  price_cents: addonCents,
                  extra_minutes: 5,
                }));
              const res = await request("/staff/admin/profit-analytics/preflight-rux10", "POST", {
                run_code: text(f, "run_code").trim().toUpperCase(),
                standard_unit_price_cents: unitCents,
                compare_3_bundle_price_cents: compareCents,
                partial_batch_declared_qty: Number(text(f, "partial_batch_declared_qty") || 50),
                partial_batch_inspected_qty: Number(text(f, "partial_batch_inspected_qty") || 30),
                addon_modules: addonCodes,
              });
              setNotice(copy(
                `Rate preflight simulation complete (${res.run?.run_code}, verdict: ${res.run?.verdict}, commercial approval owner: ${res.commercial_approval_owner}, at ${stamp(res.run?.created_at)}).`,
                `费率发布前试算完成（编号：${res.run?.run_code}，结论：${res.run?.verdict}，正式审批归口：${res.commercial_approval_owner}，试算时间：${stamp(res.run?.created_at)}）。`,
              ));
              profitLoad.reload();
            }}
          >
            <div className="grid three">
              <label>{copy("Simulation Run Code", "试算编号")}<input name="run_code" placeholder={copy("e.g. RUX10_2026_Q4", "如 RUX10_2026_Q4")} required /></label>
              <label>{copy("Standard Unit Price (USD)", "标准单件报价（美元 USD）")}<input name="standard_unit_price_usd" type="number" step="0.01" defaultValue="12.00" min="0.01" /></label>
              <label>{copy("3-Sample Compare Price (USD)", "3 件横向比较报价（美元 USD）")}<input name="compare_3_bundle_price_usd" type="number" step="0.01" defaultValue="50.00" min="0.01" /></label>
            </div>
            <div className="grid three">
              <label>{copy("Partial Batch Declared Qty", "部分抽检批申报到仓件数")}<input name="partial_batch_declared_qty" type="number" defaultValue={50} min={10} max={500} /></label>
              <label>{copy("Partial Batch Inspected Qty", "部分抽检批实际质检件数")}<input name="partial_batch_inspected_qty" type="number" defaultValue={30} min={1} max={500} /></label>
              <label>{copy("Add-on Unit Price (USD)", "附加模块演示单价（美元 USD）")}<input name="addon_unit_price_usd" type="number" step="0.01" defaultValue="5.00" min="0" /></label>
            </div>
            <label>{copy("Add-on Module Codes (comma-separated, dedup guard)", "附加模块代码（逗号分隔，验证重复模块防重计费）")}
              <input name="addon_module_codes" placeholder={copy("e.g. M02, M07", "如 M02, M07")} />
            </label>
          </Form>
        </Panel>
      )}
    </>
  );
}
