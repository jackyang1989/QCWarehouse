"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
import {
  Action,
  Empty,
  ErrorBlock,
  Field,
  Form,
  Panel,
  request,
  Select,
  stamp,
  Table,
  Tag,
  text,
  useLoad,
  type Row,
} from "./ui";
import { CopyId, Money, StatusBanner } from "./admin-labels";

const DIM_LABELS: Record<string, readonly [string, string]> = {
  scope_coverage: ["1. 服务范围与任务", "1. Scope & Inspection Tasks"],
  physical_custody: ["2. 实物状态与库位", "2. Physical Custody & Storage"],
  region_address: ["3. 地区版本与地址", "3. Region Dataset & Addresses"],
  finance_merchant: ["4. 资金与多商户币种", "4. Finance & Multi-Merchant"],
  evidence_device: ["5. 证据与摄影设备", "5. Evidence & Capture Devices"],
  clocks_leases: ["6. 计时租约与出箱", "6. Clocks, Leases & Outbound"],
};

const HEALTH_TONE: Record<string, "green" | "yellow" | "red" | "gray"> = {
  healthy: "green",
  degraded: "yellow",
  critical: "red",
  unknown: "gray",
};

const SEV_TONE: Record<string, "red" | "yellow" | "blue" | "gray"> = {
  critical: "red",
  high: "red",
  medium: "yellow",
  low: "gray",
};

export function AdminReconciliationDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const dimLabel = (key: string) => DIM_LABELS[key] ? copy(DIM_LABELS[key][0], DIM_LABELS[key][1]) : key;

  const overview = useLoad("/staff/admin/reconciliation/overview");
  const [dimFilter, setDimFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("open");
  const [severityFilter, setSeverityFilter] = useState("all");
  const [q, setQ] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [traceType, setTraceType] = useState("order");
  const [traceId, setTraceId] = useState("");
  const [traceResult, setTraceResult] = useState<Row | null>(null);

  const canFinance = Array.isArray(actor?.roles) && (actor.roles.includes("super_admin") || actor.roles.includes("finance"));
  const qParams = new URLSearchParams({
    dimension: dimFilter,
    status: statusFilter,
    severity: severityFilter,
    limit: "40",
  });
  if (q.trim()) qParams.set("q", q.trim());

  const discList = useLoad(`/staff/admin/reconciliation/discrepancies?${qParams.toString()}`);
  const detail = useLoad(selectedId ? `/staff/admin/reconciliation/discrepancies/${selectedId}` : null);
  const merchantSummary = useLoad(canFinance ? "/staff/admin/reconciliation/merchant-currency" : null);

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("四端六维事实守恒与业务对账中心 (PAGE-M39)", "6-Dimension Fact Conservation & Reconciliation (PAGE-M39)")}</h1>
          <p className="muted">{copy("只读不变量扫描、去重差异队列、合法受控补偿与自动再次核验（严格禁止无核验伪装已解决）。", "Read-only invariant scans, deduplicated discrepancy queue, controlled compensation, and automatic re-verification.")}</p>
        </div>
        <div className="head-actions">
          <Action primary sm run={async () => {
            const payload = canFinance
              ? { run_mode: "manual_full" }
              : {
                  run_mode: "manual_targeted",
                  dimensions: ["scope_coverage", "physical_custody", "evidence_device", "clocks_leases"],
                };
            const res = await request("/staff/admin/reconciliation/scan", "POST", payload);
            setNotice(copy(
              `完成对账扫描：检出 ${res.total_discrepancies_found} 条，新增 ${res.new_discrepancies_opened} 条，复验结案 ${res.discrepancies_reverified_resolved} 条。`,
              `Scan completed: ${res.total_discrepancies_found} found, ${res.new_discrepancies_opened} opened, ${res.discrepancies_reverified_resolved} reverified & resolved.`,
            ));
            overview.reload();
            discList.reload();
          }}>{canFinance ? copy("立即执行全六维只读扫描", "Run full 6-dim scan") : copy("执行本仓四维只读扫描", "Run 4-dim ops scan")}</Action>
          {canFinance && <Link className="button sm" href="/admin/finance">{copy("财务分析 →", "Finance →")}</Link>}
        </div>
      </div>

      {notice && <StatusBanner tone="success" title={copy("对账核验已执行", "Reconciliation scan complete")}>{notice}</StatusBanner>}
      {overview.error && <ErrorBlock error={overview.error} />}

      <Panel
        title={copy("六维实时核验概览", "6-Dimension Live Verification Overview")}
        subtitle={copy(
          `整站总体态势：${overview.data?.overall_health ?? "unknown"}（未实际运行扫描的维度恒显示 unknown，不伪绿）`,
          `Overall health: ${overview.data?.overall_health ?? "unknown"} (unscanned dimensions remain unknown)`,
        )}
      >
        <div className="metric-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          {(overview.data?.dimensions ?? []).map((d: Row) => (
            <div key={d.dimension} className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong>{dimLabel(d.dimension)}</strong>
                <Tag tone={HEALTH_TONE[String(d.health)] ?? "gray"}>{d.health}</Tag>
              </div>
              <p className="small muted" style={{ marginTop: 6 }}>
                {copy("待处理", "Open")} <strong>{d.open_count}</strong> ({copy(`严重 ${d.critical_count} · 高 ${d.high_count}`, `critical ${d.critical_count} · high ${d.high_count}`)})
              </p>
              <p className="small muted">
                {copy("最近核验：", "Last verified: ")}{d.last_verified_at ? stamp(d.last_verified_at) : copy("尚未核验", "Not yet verified")}
              </p>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title={copy("去重差异队列与合法补偿", "Deduplicated Discrepancies & Compensation")} subtitle={copy(`共匹配 ${discList.data?.total ?? 0} 条异常差异记录`, `${discList.data?.total ?? 0} matching discrepancies`)}>
        <div className="admin-toolbar">
          <label>
            {copy("对账维度", "Dimension")}
            <select value={dimFilter} onChange={(e) => setDimFilter(e.target.value)}>
              <option value="all">{copy("全部六维", "All 6 dimensions")}</option>
              {Object.keys(DIM_LABELS).map((k) => <option key={k} value={k}>{dimLabel(k)}</option>)}
            </select>
          </label>
          <label>
            {copy("状态筛选", "Status")}
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="all">{copy("全部状态", "All statuses")}</option>
              <option value="open">{copy("待处理 (open)", "Open")}</option>
              <option value="acknowledged">{copy("已认领 (acknowledged)", "Acknowledged")}</option>
              <option value="compensating">{copy("补偿中 (compensating)", "Compensating")}</option>
              <option value="pending_reverification">{copy("待复验", "Pending reverification")}</option>
              <option value="verified_resolved">{copy("已复验解决", "Verified resolved")}</option>
              <option value="superseded_exception">{copy("例外终结", "Manual exception")}</option>
            </select>
          </label>
          <label>
            {copy("严重度", "Severity")}
            <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)}>
              <option value="all">{copy("全部严重度", "All severities")}</option>
              <option value="critical">critical</option>
              <option value="high">high</option>
              <option value="medium">medium</option>
              <option value="low">low</option>
            </select>
          </label>
          <label>
            {copy("检索编号 / 异常码", "Search code / anomaly")}
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={copy("DISC- / 异常码", "DISC- / anomaly code")} />
          </label>
        </div>

        {discList.error && <ErrorBlock error={discList.error} />}
        <Table
          headers={[
            copy("差异编号", "Code"),
            copy("维度 / 异常码", "Dimension / Anomaly"),
            copy("严重度", "Severity"),
            copy("目标对象", "Target Entity"),
            copy("状态", "Status"),
            copy("检出次数", "Hits"),
            copy("最近检出", "Last Seen"),
            copy("操作", "Action"),
          ]}
          rows={(discList.data?.rows ?? []).map((row: Row) => [
            <CopyId key="id" value={row.discrepancy_code} />,
            <div key="dim" className="cell-stack">
              <strong>{dimLabel(row.dimension)}</strong>
              <small className="code">{row.anomaly_code}</small>
            </div>,
            <Tag key="sev" tone={SEV_TONE[String(row.severity)] ?? "gray"}>{row.severity}</Tag>,
            <div key="ent" className="cell-stack">
              <span>{row.primary_entity_type}</span>
              <small className="code">{row.primary_entity_ref ?? String(row.primary_entity_id).slice(0, 12)}</small>
            </div>,
            <Tag key="st" tone={row.status === "verified_resolved" ? "green" : row.status === "superseded_exception" ? "gray" : "yellow"}>{row.status}</Tag>,
            row.detection_count,
            stamp(row.last_detected_at, true),
            <button key="btn" type="button" className="button sm" onClick={() => setSelectedId(String(row.id))}>{copy("详情与补偿", "Inspect & fix")}</button>,
          ])}
          empty={copy("当前筛选条件下暂无异常差异记录。", "No matching discrepancy records.")}
        />

        {detail.data?.discrepancy && (() => {
          const disc = detail.data.discrepancy;
          const allowedActions: string[] = detail.data.allowed_actions ?? ["reverify_only"];
          return (
            <div style={{ marginTop: 16 }}>
              <hr className="divider" />
              <h3>{disc.discrepancy_code} · {isZh ? disc.title_zh : (disc.title_en ?? disc.title_zh)}</h3>
              <p className="small muted">{isZh ? disc.title_en : disc.title_zh}</p>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
                <div className="card">
                  <strong>{copy("期望事实 (Expected)", "Expected Fact")}</strong>
                  <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{JSON.stringify(disc.expected_fact, null, 2)}</pre>
                </div>
                <div className="card">
                  <strong>{copy("实际现状 (Actual)", "Actual State")}</strong>
                  <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{JSON.stringify(disc.actual_fact, null, 2)}</pre>
                </div>
              </div>
              {Array.isArray(disc.related_links) && disc.related_links.length > 0 && (
                <div className="actions" style={{ marginBottom: 12 }}>
                  <span className="small muted">{copy("双向定位：", "Cross-links: ")}</span>
                  {disc.related_links.map((lnk: Row, idx: number) => lnk.path
                    ? <Link key={idx} className="button sm" href={String(lnk.path)}>{lnk.type}: {lnk.ref ?? String(lnk.id).slice(0, 8)} →</Link>
                    : <span key={idx} className="tag gray">{lnk.type}: {lnk.ref ?? String(lnk.id).slice(0, 8)}</span>
                  )}
                </div>
              )}
              {["open", "acknowledged", "compensating", "pending_reverification"].includes(String(disc.status)) && (
                <div style={{ display: "grid", gap: 10 }}>
                  <div className="actions">
                    <Action sm run={async () => {
                      await request(`/staff/admin/reconciliation/discrepancies/${disc.id}/acknowledge`, "POST", {});
                      setNotice(copy(`已认领差异 ${disc.discrepancy_code}。`, `Acknowledged discrepancy ${disc.discrepancy_code}.`));
                      detail.reload();
                      discList.reload();
                    }}>{copy("认领差异 (Acknowledge)", "Acknowledge discrepancy")}</Action>
                  </div>
                  <Form
                    label={copy("执行合法补偿并自动复验 (需 MFA 认证)", "Execute controlled compensation & reverify (MFA)")}
                    run={async (f) => {
                      const approvedBy = text(f, "approved_by").trim();
                      const res = await request(`/staff/admin/reconciliation/discrepancies/${disc.id}/compensate`, "POST", {
                        action_kind: text(f, "action_kind"),
                        reason: text(f, "reason"),
                        ...(approvedBy ? { approved_by: approvedBy } : {}),
                      });
                      setNotice(copy(`补偿执行结果：${res.outcome}（当前状态：${res.discrepancy?.status}）`, `Compensation outcome: ${res.outcome} (status: ${res.discrepancy?.status})`));
                      overview.reload();
                      detail.reload();
                      discList.reload();
                    }}
                  >
                    <Select
                      name="action_kind"
                      label={copy("合法补偿动作", "Compensation action")}
                      required
                      choices={allowedActions.map((a) => ({ id: a, label: a }))}
                      value={allowedActions.includes(String(disc.recommended_action)) ? String(disc.recommended_action) : allowedActions[0]}
                    />
                    <Field name="reason" label={copy("核验与补偿说明（审计留痕）", "Verification & compensation reason")} required />
                    <Field name="approved_by" label={copy("复核/批准人 Staff UUID（仅 record_manual_exception 必填第二名在岗管理员）", "Approver Staff UUID (required for record_manual_exception)")} />
                  </Form>
                </div>
              )}
              {(detail.data.actions ?? []).length > 0 && (
                <Table
                  headers={[copy("时间", "Time"), copy("补偿动作", "Action"), copy("执行人", "Actor"), copy("结果", "Outcome"), copy("复验批次", "Reverify Run"), copy("说明", "Reason")]}
                  rows={(detail.data.actions ?? []).map((a: Row) => [
                    stamp(a.created_at),
                    <span key="ak" className="code">{a.action_kind}</span>,
                    a.executed_by_name ?? "Staff",
                    <Tag key="oc" tone={a.outcome === "compensated_and_verified" ? "green" : "yellow"}>{a.outcome}</Tag>,
                    a.reverify_run_id ? <span key="rv" className="code">{String(a.reverify_run_id).slice(0, 8)}</span> : "—",
                    a.reason,
                  ])}
                />
              )}
            </div>
          );
        })()}
      </Panel>

      <Panel title={copy("跨端全链路双向追溯检索 (UX-A02 / §52 / §81)", "Cross-Portal Bidirectional Entity Trace (UX-A02 / §52 / §81)")}>
        <Form
          label={copy("按业务编号或 UUID 双向查询关联对象", "Trace linked objects by code or UUID")}
          run={async (f) => {
            const et = text(f, "entity_type");
            const eid = text(f, "entity_id");
            setTraceType(et);
            setTraceId(eid);
            const res = await request(`/staff/admin/reconciliation/cross-links?entity_type=${encodeURIComponent(et)}&entity_id=${encodeURIComponent(eid)}`, "GET");
            setTraceResult(res);
          }}
        >
          <Select
            name="entity_type"
            label={copy("起点对象类型", "Starting entity type")}
            value={traceType}
            choices={[
              { id: "order", label: copy("order (订单)", "order") },
              { id: "item", label: copy("item (样品/实物)", "item (physical unit)") },
              { id: "customer", label: copy("customer (客户/收件码)", "customer / receiving code") },
              { id: "report", label: copy("report (报告)", "report") },
              { id: "statement", label: copy("statement (账单)", "statement") },
              { id: "dispatch_batch", label: copy("dispatch_batch (出库批次)", "dispatch_batch") },
              { id: "device", label: copy("device (摄影/仓库设备)", "device") },
              { id: "discrepancy", label: copy("discrepancy (对账差异)", "discrepancy") },
            ]}
          />
          <Field name="entity_id" label={copy("对象编号 / UUID (例 QW-... / S-... / QCW...)", "Code / UUID (e.g. QW-... / S-... / QCW...)")} value={traceId} required />
        </Form>
        {traceResult && (
          <div style={{ marginTop: 12 }}>
            <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(traceResult, null, 2)}</pre>
          </div>
        )}
      </Panel>

      {canFinance && (
        <Panel title={copy("多主体 × 收款商户 × 分币种资金守恒核对 (F04 / T56)", "Entity × Merchant × Currency Parity (F04 / T56)")} subtitle={copy("按主体、商户实例与币种严格分栏对账，默认剔除测试订单。", "Strictly separated by legal entity, merchant instance, and currency (excludes test orders by default).")}>
          {merchantSummary.error && <ErrorBlock error={merchantSummary.error} />}
          {!merchantSummary.data ? <Empty>{copy("正在加载分商户币种守恒台账…", "Loading merchant currency parity ledger…")}</Empty> : (
            <Table
              headers={[
                copy("主体", "Entity"),
                copy("商户实例 / 渠道", "Merchant / Provider"),
                copy("币种", "Currency"),
                copy("实收总计", "Gross Paid"),
                copy("已分摊", "Allocated"),
                copy("已退款", "Refunded"),
                copy("未结应收", "Open Receivable"),
                copy("待解争议", "Disputes"),
                copy("分摊守恒", "Parity"),
              ]}
              rows={(merchantSummary.data.buckets ?? []).map((b: Row) => [
                `${b.entity_code} · ${b.legal_name}`,
                `${b.instance_code} (${b.provider})`,
                <Tag key="c" tone="blue">{b.currency}</Tag>,
                <Money key="g" cents={b.total_gross_cents} />,
                <Money key="a" cents={b.secondary_allocated_cents} />,
                <Money key="r" cents={b.refunded_cents} />,
                <Money key="o" cents={b.open_receivable_cents} />,
                b.open_disputes,
                <Tag key="ok" tone={b.allocation_parity_ok ? "green" : "red"}>{b.allocation_parity_ok ? "OK" : "DRIFT"}</Tag>,
              ])}
              empty={copy("暂无已配置收款商户实例。", "No merchant instances configured yet.")}
            />
          )}
        </Panel>
      )}
    </>
  );
}
