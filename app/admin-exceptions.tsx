"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { formatAiBillingMinor } from "./ai-billing-money";
import { useLocale } from "./i18n-client";
import { ErrorBlock, Field, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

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

export function AdminExceptionsProfitDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const copy = (english: string, chinese: string) => locale === "zh-CN" ? chinese : english;
  const roles: string[] = Array.isArray(actor?.roles) ? actor.roles.map(String) : [];
  const canTriage = roles.some((r) => ["super_admin", "warehouse_admin", "support", "finance"].includes(r));
  const canProfit = roles.includes("super_admin") || roles.includes("finance");
  const canStorage = roles.some((r) => ["super_admin", "finance", "warehouse_admin", "support", "reviewer"].includes(r));

  const [domainFilter, setDomainFilter] = useState("");
  const [severityFilter, setSeverityFilter] = useState("");
  const [includeClosed, setIncludeClosed] = useState(false);
  const [financeQuery, setFinanceQuery] = useState("");

  const excParams = new URLSearchParams();
  if (domainFilter) excParams.set("domain", domainFilter);
  if (severityFilter) excParams.set("severity", severityFilter);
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
  const aiExpenses = profit?.direct_variable_costs?.ai_services;
  const aiMetricReady = typeof aiExpenses?.unknown_reservation_count === "number";
  useEffect(() => {
    if (!canProfit || !aiMetricReady || window.location.hash !== "#ai-profit-costs") return;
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
      setNotice(copy(
        `${label} completed (${dedupKey}, triage: ${res.assignment?.triage_status}, live source: ${res.live_source_status}).`,
        `${label}已完成（${dedupKey}，当前状态：${res.assignment?.triage_status}，业务源：${res.live_source_status}）。`,
      ));
      excLoad.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>{copy("Unified Exception Operations & True Profit Analytics (PAGE-M30 · TASK-239)", "统一异常运营中心与真实经营利润分析（PAGE-M30 · TASK-239）")}</h1>
        <p className="muted">
          {copy(
            "Aggregates 10 real operational exception domains (excluding customer product defects) with no manual fake closure; separates multi-currency USD/CNY revenue from labor, packing, actual shipping, AI, notifications, and deduplicated physical storage costs without masking unknown costs as zero. Commercial approval belongs to TASK-197B.",
            "聚合十类真实业务源异常（严格剔除客户商品缺陷），禁止手工伪关闭；多币种 USD/CNY 收入与人工/包材/实付运费/AI/通知/去重物理存储字节分开核算，未知成本绝不伪装 0，商业审批归口 TASK-197B。",
          )}
        </p>
      </div>

      {!canProfit && (
        <p className="notice" role="status">
          {copy(
            "Your role cannot view financial profit metrics (costs and contribution margins are redacted; finance or super admin only). Exception items are scoped by your warehouse/role permissions.",
            "当前角色无财务利润明细查看权（成本与贡献毛利已脱敏，仅财务或超级管理员可见）；运营异常队列按当前岗位及仓库权限范围展示。",
          )}
        </p>
      )}
      {excLoad.error && <ErrorBlock error={excLoad.error} />}
      {storageLoad.error && <ErrorBlock error={storageLoad.error} />}
      {profitLoad.error && <ErrorBlock error={profitLoad.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}

      {exc && (
        <Panel title={copy(`Unified Exceptions Queue (${exc.total_matching ?? 0} matching · driven by live source state)`, `统一异常队列（匹配 ${exc.total_matching ?? 0} 项 · 状态由真实业务源驱动）`)}>
          <p className="muted">{exc.excluded_customer_product_defects_note}</p>
          <div className="grid three" style={{ marginBottom: "12px" }}>
            <label>{copy("Source Domain", "来源域筛选")}
              <select value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)}>
                <option value="">{copy("All authorized domains (10)", "全部授权来源域（十类）")}</option>
                <option value="receiving_exception">{copy("receiving_exception (Intake Exception)", "receiving_exception（入库异常）")}</option>
                <option value="incident_case">{copy("incident_case (Warehouse Incident)", "incident_case（库存事故）")}</option>
                <option value="inspection_exception">{copy("inspection_exception (QC Ops Exception)", "inspection_exception（质检作业异常）")}</option>
                <option value="media_anomaly">{copy("media_anomaly (Media Integrity Anomaly)", "media_anomaly（媒体完整性异常）")}</option>
                <option value="reconciliation_discrepancy">{copy("reconciliation_discrepancy (6-Dim Discrepancy)", "reconciliation_discrepancy（六维对账差异）")}</option>
                <option value="monitoring_alert">{copy("monitoring_alert (System Alert)", "monitoring_alert（系统监控告警）")}</option>
                <option value="billing_dispute">{copy("billing_dispute (Secondary Billing Dispute)", "billing_dispute（二次账单拒付争议）")}</option>
                <option value="payment_dispute">{copy("payment_dispute (Primary Payment Dispute)", "payment_dispute（主支付渠道争议）")}</option>
                <option value="outbox_dead_letter">{copy("outbox_dead_letter (Dead Letter / Unknown)", "outbox_dead_letter（异步死信/未知结果）")}</option>
                <option value="storage_overdue">{copy("storage_overdue (Overdue Storage Review)", "storage_overdue（超期仓储人工复核）")}</option>
              </select>
            </label>
            <label>{copy("Severity", "严重度筛选")}
              <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)}>
                <option value="">{copy("All severities", "全部严重度")}</option>
                <option value="critical">critical</option>
                <option value="high">high</option>
                <option value="medium">medium</option>
                <option value="low">low</option>
              </select>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <input type="checkbox" checked={includeClosed} onChange={(e) => setIncludeClosed(e.target.checked)} />
              {copy("Include records verified closed by source", "包含已由业务源核验关闭记录")}
            </label>
          </div>
          <Table
            headers={[
              copy("Dedup Key", "去重键"),
              copy("Domain", "来源域"),
              copy("Severity", "严重度"),
              copy("Title & Summary", "标题与影响"),
              copy("Owner / Assignee", "责任方/分派"),
              copy("Triage State", "处置态"),
              copy("Link", "对象跳转"),
              ...(canTriage ? [copy("Governance Actions", "治理动作")] : []),
            ]}
            rows={(exc.items ?? []).map((item: Row) => {
              const cells = [
                <span key={item.dedup_key} className="code">{item.dedup_key}</span>,
                <Tag key="dom" tone="blue">{item.source_domain}</Tag>,
                <Tag key="sev" tone={item.severity === "critical" || item.severity === "high" ? "red" : "gray"}>{item.severity}</Tag>,
                <div key="title">
                  <strong>{item.title}</strong>
                  <div className="muted">{typeof item.summary === "string" ? item.summary : JSON.stringify(item.summary)}</div>
                </div>,
                `${item.responsibility_party}${item.escalation_level > 0 ? ` (L${item.escalation_level})` : ""}`,
                <Tag key="st" tone={item.triage_status === "escalated" ? "red" : "blue"}>{item.triage_status}</Tag>,
                <Link key="link" href={String(item.deep_link || "/admin")} className="link">{copy("Open", "前往处理")}</Link>,
              ];
              if (canTriage) {
                const busy = busyKey === item.dedup_key;
                cells.push(
                  <div key="ops" style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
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
                      className="button sm"
                      disabled={busy}
                      onClick={() => runTriage(String(item.dedup_key), { action: "escalate" }, copy("Escalate exception", "升级异常"))}
                    >
                      {copy("Escalate", "升级")}
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={busy}
                      onClick={() => runTriage(String(item.dedup_key), { action: "verify_source_closed" }, copy("Verify source closed", "核验源关闭"))}
                    >
                      {copy("Verify Closed", "核验源关闭")}
                    </button>
                    {(item.triage_status === "verified_closed_by_source" || item.triage_status === "escalated") && (
                      <button
                        type="button"
                        className="button sm"
                        disabled={busy}
                        onClick={() => runTriage(String(item.dedup_key), { action: "reopen" }, copy("Reopen exception", "重开异常"))}
                      >
                        {copy("Reopen", "重开")}
                      </button>
                    )}
                  </div>,
                );
              }
              return cells;
            })}
            empty={copy("No active operational exceptions within your access scope.", "当前权限范围内暂无活跃运营异常。")}
          />
        </Panel>
      )}

      {canTriage && (
        <Panel title={copy("Exception Reassignment & Triage Note", "异常转派与补录处理备注")}>
          <Form
            label={copy("Submit Triage Action", "提交治理动作")}
            run={async (f) => {
              const key = text(f, "dedup_key").trim();
              const action = text(f, "action") || "note";
              const body: Record<string, unknown> = { action };
              const assigned = text(f, "assigned_to").trim();
              if (assigned) body.assigned_to = assigned;
              const resp = text(f, "responsibility_party").trim();
              if (resp) body.responsibility_party = resp;
              const note = text(f, "note").trim();
              if (note) body.note = note;
              await runTriage(key, body, action === "reassign" ? copy("Reassign exception", "转派异常") : copy("Append note", "追加备注"));
            }}
          >
            <div className="grid two">
              <label>{copy("Exception Dedup Key", "异常去重键")}<input name="dedup_key" placeholder={copy("e.g. recv_exc:<uuid>", "如 recv_exc:<uuid>")} required /></label>
              <label>{copy("Action", "治理动作")}
                <select name="action" defaultValue="note">
                  <option value="note">{copy("note (append triage note)", "note（追加处置备注）")}</option>
                  <option value="reassign">{copy("reassign (assign to active staff)", "reassign（转派至指定在职员工）")}</option>
                </select>
              </label>
            </div>
            <div className="grid two">
              <label>{copy("Target Staff UUID (required for reassign)", "目标员工 UUID（转派必填）")}<input name="assigned_to" /></label>
              <label>{copy("Responsibility Party", "责任方")}
                <select name="responsibility_party" defaultValue="">
                  <option value="">{copy("Keep unchanged", "保持不变")}</option>
                  <option value="warehouse_ops">warehouse_ops</option>
                  <option value="qa_team">qa_team</option>
                  <option value="customer_support">customer_support</option>
                  <option value="finance">finance</option>
                  <option value="platform_engineering">platform_engineering</option>
                  <option value="customer_action">customer_action</option>
                  <option value="external_carrier">external_carrier</option>
                </select>
              </label>
            </div>
            <label>{copy("Note Content", "备注内容")}<input name="note" placeholder={copy("Record verified facts or reassignment rationale", "记录真实核验事实或转派原因")} /></label>
          </Form>
        </Panel>
      )}

      {storage && (
        <Panel title={copy("Object Storage Physical Bytes & Deduplicated Logical Links (R10)", "对象存储物理字节与逻辑引用去重核算（R10）")}>
          <div className="metric-strip">
            <div className="metric">
              <span>{copy("Originals Physical Bytes (Deduped)", "原件物理字节（去重）")}</span>
              <strong>{fmtBytes(storage.physical_bytes?.originals)}</strong>
              <small>{copy("Billed by unique object_key, never duplicated across reports", "按唯一 object_key 核算，不随多报告重复计费")}</small>
            </div>
            <div className="metric">
              <span>{copy("Variants / PDFs / Exports Bytes", "派生/PDF/导出物理字节")}</span>
              <strong>
                {fmtBytes(
                  (storage.physical_bytes?.derivatives ?? 0) +
                    (storage.physical_bytes?.report_pdfs ?? 0) +
                    (storage.physical_bytes?.exports ?? 0),
                )}
              </strong>
              <small>{copy(
                `Quarantined ${fmtBytes(storage.physical_bytes?.quarantined)} · Staging ${fmtBytes(storage.physical_bytes?.staging_incomplete)}`,
                `隔离 ${fmtBytes(storage.physical_bytes?.quarantined)} · 暂存 ${fmtBytes(storage.physical_bytes?.staging_incomplete)}`,
              )}</small>
            </div>
            <div className="metric">
              <span>{copy("Logical Refs / Shared Dedup Savings", "逻辑引用量 / 共享去重节省")}</span>
              <strong>{fmtBytes(storage.logical_references?.logical_reference_bytes)}</strong>
              <small>{copy("Dedup savings ", "共享节省 ")}{fmtBytes(storage.logical_references?.shared_dedup_savings_bytes)}</small>
            </div>
            <div className="metric">
              <span>{copy("Monthly Storage Cost Basis", "月度存储成本口径")}</span>
              <strong>
                {storage.cost_estimate?.redacted
                  ? copy("Redacted", "已脱敏")
                  : storage.cost_estimate?.cost_basis === "unknown"
                    ? "unknown"
                    : `${storage.cost_estimate?.currency} ${(Number(storage.cost_estimate?.estimated_monthly_storage_cents ?? 0) / 100).toFixed(2)}`}
              </strong>
              <small>{copy("Basis: ", "口径：")}{storage.cost_estimate?.redacted ? copy("Finance / Super Admin only", "仅财务/超管可见") : storage.cost_estimate?.cost_basis}</small>
            </div>
          </div>
        </Panel>
      )}

      {canProfit && (
        <Panel title={copy("Financial Period (UTC)", "财务期间（UTC）")}>
          <Form label={copy("Apply Period", "应用期间")} run={async (fields) => {
            const params = new URLSearchParams();
            const from = text(fields, "from");
            const to = text(fields, "to");
            if (from && to && from > to) throw new Error(copy("End date cannot precede start date.", "结束日期不能早于开始日期。"));
            if (from) params.set("from", from);
            if (to) params.set("to", to);
            setFinanceQuery(params.size ? `?${params}` : "");
          }}>
            <Field name="from" label={copy("Start Date", "开始日期")} type="date" required={false} />
            <Field name="to" label={copy("End Date", "结束日期")} type="date" required={false} />
          </Form>
        </Panel>
      )}

      {canProfit && profit && (
        <>
          <Panel title={copy("True Operating Profit Analytics (Test Orders Excluded · Multi-Currency Separated · Estimated vs Actual vs Unknown Explicit)", "真实经营利润分析（默认剔除测试单 · 多币种分离 · 估算/真实/未知明确）")}>
            <div className="metric-strip">
              <div className="metric">
                <span>{copy("Net Revenue (by Currency)", "净收入（分币种）")}</span>
                <strong>{fmtMoneyMap(profit.revenue?.net_by_currency)}</strong>
                <small>{copy(
                  `Excluded test orders: ${profit.test_orders_excluded_count ?? 0} · Undated financial events: ${profit.revenue?.undated_event_count ?? 0}`,
                  `已剔除测试单：${profit.test_orders_excluded_count ?? 0} 单 · 日期未知资金及减免记录：${profit.revenue?.undated_event_count ?? 0}`,
                )}</small>
              </div>
              <div className="metric">
                <span>{copy("Ending Receivables (by Currency)", "期末应收（分币种）")}</span>
                <strong>{fmtMoneyMap(profit.receivables?.outstanding_by_currency)}</strong>
                <small>{copy(`Missing historical basis: ${profit.receivables?.unknown_obligation_count ?? 0}`, `缺历史依据：${profit.receivables?.unknown_obligation_count ?? 0} 笔`)}</small>
              </div>
              <div className="metric">
                <span>{copy("Actual Shipping / Packing (CNY)", "实付运费 / 包材（CNY）")}</span>
                <strong>
                  ¥{((profit.direct_variable_costs?.outbound_shipping_cny?.actual_cny_cents ?? 0) / 100).toFixed(2)} / ¥
                  {((profit.direct_variable_costs?.packing_materials_cny?.actual_cny_cents ?? 0) / 100).toFixed(2)}
                </strong>
                <small>
                  {copy(
                    `Unknown shipping cartons: ${profit.direct_variable_costs?.outbound_shipping_cny?.unknown_cartons ?? 0} · Unknown packing cartons: ${profit.direct_variable_costs?.packing_materials_cny?.unknown_cartons ?? 0}`,
                    `未知运费箱 ${profit.direct_variable_costs?.outbound_shipping_cny?.unknown_cartons ?? 0} · 未知包材箱 ${profit.direct_variable_costs?.packing_materials_cny?.unknown_cartons ?? 0}`,
                  )}
                </small>
              </div>
              {aiExpenses && typeof aiExpenses.unknown_reservation_count === "number" && (
                <div className="metric" id="ai-profit-costs" tabIndex={-1} style={{ scrollMarginTop: 110 }}>
                  <span>{copy("Reconciled category translation expenses", "已核销的类目翻译费用")}</span>
                  <strong>{Object.keys(aiExpenses.reconciled_by_currency ?? {}).length
                    ? Object.entries(aiExpenses.reconciled_by_currency).map(([currency, amount]) =>
                        formatAiBillingMinor(amount, currency, copy)).join(" / ")
                    : copy("No verified amount", "暂无已核实金额")}</strong>
                  {Object.keys(aiExpenses.linked_invocation_reconciled_by_currency ?? {}).length > 0 && <small>
                    {copy("Linked invoice adjustments (separate source)", "关联调用的人工核销（另列来源）")}{": "}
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
                    `待核费用：${aiExpenses.unknown_reservation_count} 笔无回执预占 · ${aiExpenses.unknown_invocation_count ?? 0} 次已有调用记录`,
                  )}</small>
                  <small><Link href="/admin/finance#ai-reservations" style={{ display: "inline-block", maxWidth: "100%", whiteSpace: "normal" }}>{copy("Review reservation billing records", "查看预占与核销明细")}</Link></small>
                </div>
              )}
              <div className="metric">
                <span>{copy("Profit Accounting Completeness", "利润核算完整度")}</span>
                <strong>
                  <Tag tone={profit.profitability?.has_unknown_costs || profit.profitability?.has_unassigned_cash ? "red" : "green"}>
                    {profit.profitability?.status}
                  </Tag>
                </strong>
                <small>{copy("FX Source: ", "汇率来源：")}{profit.fx?.fx_source ?? "unknown"}</small>
              </div>
              <div className="metric">
                <span>{copy("Contribution Margin (USD)", "贡献利润（USD）")}</span>
                <strong>
                  {profit.profitability?.contribution_margin_usd_cents === null
                    ? copy("Accounting Evidence Pending", "待补齐核算证据")
                    : `$${(profit.profitability.contribution_margin_usd_cents / 100).toFixed(2)}`}
                </strong>
                <small>
                  <a href={`/api/v1/staff/admin/finance/orders.csv${financeQuery}`} className="link">{copy("Export Orders CSV (MFA)", "导出订单明细 CSV（需 MFA）")}</a>
                </small>
              </div>
            </div>
          </Panel>

          <Panel title={copy("RUX10 Pre-Release Rate Simulation (Min Order / 3-Sample Compare / 10-Unit / 50-Unit Partial / Add-on Dedup)", "RUX10 费率发布前试算（最小单/3件比较/10件/50件部分未检/附加模块防重收费）")}>
            <Form
              label={copy("Run RUX10 Draft Simulation", "运行 RUX10 草稿试算")}
              run={async (f) => {
                setErr(undefined);
                const addonCodes = text(f, "addon_module_codes")
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .map((code) => ({
                    code,
                    price_cents: Number(text(f, "addon_unit_price_cents") || 500),
                    extra_minutes: 5,
                  }));
                const res = await request("/staff/admin/profit-analytics/preflight-rux10", "POST", {
                  run_code: text(f, "run_code").trim().toUpperCase(),
                  standard_unit_price_cents: Number(text(f, "standard_unit_price_cents") || 1200),
                  compare_3_bundle_price_cents: Number(text(f, "compare_3_bundle_price_cents") || 5000),
                  partial_batch_declared_qty: Number(text(f, "partial_batch_declared_qty") || 50),
                  partial_batch_inspected_qty: Number(text(f, "partial_batch_inspected_qty") || 30),
                  addon_modules: addonCodes,
                });
                setNotice(copy(
                  `RUX10 simulation complete (${res.run?.run_code}, verdict: ${res.run?.verdict}, commercial approval owner: ${res.commercial_approval_owner}, at ${stamp(res.run?.created_at)}).`,
                  `RUX10 试算完成（${res.run?.run_code}，结论：${res.run?.verdict}，正式审批归口：${res.commercial_approval_owner}，试算时间：${stamp(res.run?.created_at)}）。`,
                ));
                profitLoad.reload();
              }}
            >
              <div className="grid two">
                <label>{copy("Simulation Code", "试算编号")}<input name="run_code" placeholder={copy("e.g. RUX10_2026_Q4", "如 RUX10_2026_Q4")} required /></label>
                <label>{copy("Standard Unit Price (cents)", "标准单件报价（美分）")}<input name="standard_unit_price_cents" type="number" defaultValue={1200} min={1} /></label>
              </div>
              <div className="grid two">
                <label>{copy("3-Sample Compare Price (cents)", "3 件比较报价（美分）")}<input name="compare_3_bundle_price_cents" type="number" defaultValue={5000} min={1} /></label>
                <label>{copy("Partial Batch Declared Qty", "部分抽检批申报总件数")}<input name="partial_batch_declared_qty" type="number" defaultValue={50} min={10} max={500} /></label>
              </div>
              <div className="grid two">
                <label>{copy("Partial Batch Inspected Qty", "部分抽检批实检件数")}<input name="partial_batch_inspected_qty" type="number" defaultValue={30} min={1} max={500} /></label>
                <label>{copy("Add-on Module Codes (comma-separated, dedup guard)", "附加模块代码（逗号分隔，防重校验）")}<input name="addon_module_codes" placeholder={copy("e.g. fabric_gsm,wash_test", "如 fabric_gsm,wash_test")} /></label>
              </div>
            </Form>
          </Panel>
        </>
      )}
    </>
  );
}
