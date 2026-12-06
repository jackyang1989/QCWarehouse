"use client";

import Link from "next/link";
import { useState } from "react";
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

const DIM_LABELS_ZH: Record<string, string> = {
  scope_coverage: "1. 服务范围与任务",
  physical_custody: "2. 实物状态与库位",
  region_address: "3. 地区版本与地址",
  finance_merchant: "4. 资金与多商户币种",
  evidence_device: "5. 证据与摄影设备",
  clocks_leases: "6. 计时租约与出箱",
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
          <h1>四端六维事实守恒与业务对账中心 (PAGE-M39)</h1>
          <p className="muted">只读不变量扫描、去重差异队列、合法受控补偿与自动再次核验（严格禁止无核验伪装已解决）。</p>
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
            setNotice(`完成对账扫描：检出 ${res.total_discrepancies_found} 条，新增 ${res.new_discrepancies_opened} 条，复验结案 ${res.discrepancies_reverified_resolved} 条。`);
            overview.reload();
            discList.reload();
          }}>{canFinance ? "立即执行全六维只读扫描" : "执行本仓四维只读扫描"}</Action>
          {canFinance && <Link className="button sm" href="/admin/finance">财务分析 →</Link>}
        </div>
      </div>

      {notice && <StatusBanner tone="success" title="对账核验已执行">{notice}</StatusBanner>}
      {overview.error && <ErrorBlock error={overview.error} />}

      <Panel
        title="六维实时核验概览"
        subtitle={`整站总体态势：${overview.data?.overall_health ?? "unknown"}（未实际运行扫描的维度恒显示 unknown，不伪绿）`}
      >
        <div className="metric-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          {(overview.data?.dimensions ?? []).map((d: Row) => (
            <div key={d.dimension} className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong>{DIM_LABELS_ZH[d.dimension] ?? d.dimension}</strong>
                <Tag tone={HEALTH_TONE[String(d.health)] ?? "gray"}>{d.health}</Tag>
              </div>
              <p className="small muted" style={{ marginTop: 6 }}>
                待处理 <strong>{d.open_count}</strong> 条（严重 {d.critical_count} · 高 {d.high_count}）
              </p>
              <p className="small muted">
                最近核验：{d.last_verified_at ? stamp(d.last_verified_at) : "尚未核验"}
              </p>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="去重差异队列与合法补偿" subtitle={`共匹配 ${discList.data?.total ?? 0} 条异常差异记录`}>
        <div className="admin-toolbar">
          <label>
            对账维度
            <select value={dimFilter} onChange={e => setDimFilter(e.target.value)}>
              <option value="all">全部六维</option>
              {Object.entries(DIM_LABELS_ZH).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
            </select>
          </label>
          <label>
            状态筛选
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
              <option value="all">全部状态</option>
              <option value="open">待处理 (open)</option>
              <option value="acknowledged">已认领 (acknowledged)</option>
              <option value="compensating">补偿中 (compensating)</option>
              <option value="pending_reverification">待复验</option>
              <option value="verified_resolved">已复验解决</option>
              <option value="superseded_exception">例外终结</option>
            </select>
          </label>
          <label>
            严重度
            <select value={severityFilter} onChange={e => setSeverityFilter(e.target.value)}>
              <option value="all">全部严重度</option>
              <option value="critical">critical</option>
              <option value="high">high</option>
              <option value="medium">medium</option>
              <option value="low">low</option>
            </select>
          </label>
          <label>
            检索编号 / 异常码
            <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="DISC- / 异常码" />
          </label>
        </div>

        {discList.error && <ErrorBlock error={discList.error} />}
        <Table
          headers={["差异编号", "维度 / 异常码", "严重度", "目标对象", "状态", "检出次数", "最近检出", "操作"]}
          rows={(discList.data?.rows ?? []).map((row: Row) => [
            <CopyId key="id" value={row.discrepancy_code} />,
            <div key="dim" className="cell-stack">
              <strong>{DIM_LABELS_ZH[row.dimension] ?? row.dimension}</strong>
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
            <button key="btn" type="button" className="button sm" onClick={() => setSelectedId(String(row.id))}>详情与补偿</button>,
          ])}
          empty="当前筛选条件下暂无异常差异记录。"
        />

        {detail.data?.discrepancy && (() => {
          const disc = detail.data.discrepancy;
          const allowedActions: string[] = detail.data.allowed_actions ?? ["reverify_only"];
          return (
            <div style={{ marginTop: 16 }}>
              <hr className="divider" />
              <h3>{disc.discrepancy_code} · {disc.title_zh}</h3>
              <p className="small muted">{disc.title_en}</p>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
                <div className="card">
                  <strong>期望事实 (Expected)</strong>
                  <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{JSON.stringify(disc.expected_fact, null, 2)}</pre>
                </div>
                <div className="card">
                  <strong>实际现状 (Actual)</strong>
                  <pre className="small" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{JSON.stringify(disc.actual_fact, null, 2)}</pre>
                </div>
              </div>
              {Array.isArray(disc.related_links) && disc.related_links.length > 0 && (
                <div className="actions" style={{ marginBottom: 12 }}>
                  <span className="small muted">双向定位：</span>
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
                      setNotice(`已认领差异 ${disc.discrepancy_code}。`);
                      detail.reload();
                      discList.reload();
                    }}>认领差异 (Acknowledge)</Action>
                  </div>
                  <Form
                    label="执行合法补偿并自动复验 (需 MFA 认证)"
                    run={async f => {
                      const approvedBy = text(f, "approved_by").trim();
                      const res = await request(`/staff/admin/reconciliation/discrepancies/${disc.id}/compensate`, "POST", {
                        action_kind: text(f, "action_kind"),
                        reason: text(f, "reason"),
                        ...(approvedBy ? { approved_by: approvedBy } : {}),
                      });
                      setNotice(`补偿执行结果：${res.outcome}（当前状态：${res.discrepancy?.status}）`);
                      overview.reload();
                      detail.reload();
                      discList.reload();
                    }}
                  >
                    <Select
                      name="action_kind"
                      label="合法补偿动作"
                      required
                      choices={allowedActions.map(a => ({ id: a, label: a }))}
                      value={allowedActions.includes(String(disc.recommended_action)) ? String(disc.recommended_action) : allowedActions[0]}
                    />
                    <Field name="reason" label="核验与补偿说明（审计留痕）" required />
                    <Field name="approved_by" label="复核/批准人 Staff UUID（仅 record_manual_exception 必填第二名在岗管理员）" />
                  </Form>
                </div>
              )}
              {(detail.data.actions ?? []).length > 0 && (
                <Table
                  headers={["时间", "补偿动作", "执行人", "结果", "复验批次", "说明"]}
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

      <Panel title="跨端全链路双向追溯检索 (UX-A02 / §52 / §81)">
        <Form
          label="按业务编号或 UUID 双向查询关联对象"
          run={async f => {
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
            label="起点对象类型"
            value={traceType}
            choices={[
              { id: "order", label: "order (订单)" },
              { id: "item", label: "item (样品/实物)" },
              { id: "customer", label: "customer (客户/收件码)" },
              { id: "report", label: "report (报告)" },
              { id: "statement", label: "statement (账单)" },
              { id: "dispatch_batch", label: "dispatch_batch (出库批次)" },
              { id: "device", label: "device (摄影/仓库设备)" },
              { id: "discrepancy", label: "discrepancy (对账差异)" },
            ]}
          />
          <Field name="entity_id" label="对象编号 / UUID (例 QW-... / S-... / QCW...)" value={traceId} required />
        </Form>
        {traceResult && (
          <div style={{ marginTop: 12 }}>
            <pre className="small" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(traceResult, null, 2)}</pre>
          </div>
        )}
      </Panel>

      {canFinance && (
        <Panel title="多主体 × 收款商户 × 分币种资金守恒核对 (F04 / T56)" subtitle="按主体、商户实例与币种严格分栏对账，默认剔除测试订单。">
          {merchantSummary.error && <ErrorBlock error={merchantSummary.error} />}
          {!merchantSummary.data ? <Empty>正在加载分商户币种守恒台账…</Empty> : (
            <Table
              headers={["主体", "商户实例 / 渠道", "币种", "实收总计", "已分摊", "已退款", "未结应收", "待解争议", "分摊守恒"]}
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
              empty="暂无已配置收款商户实例。"
            />
          )}
        </Panel>
      )}
    </>
  );
}
