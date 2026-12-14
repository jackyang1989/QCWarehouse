"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { useLocale } from "./locale-context";
import { Empty, ErrorBlock, Field, Panel, stamp, Table, Tag, type Row, useLoad } from "./ui";
import { auditActionLabel, CopyId, roleLabel, StatusBanner } from "./admin-labels";

const actorLabels: Record<string, readonly [string, string]> = {
  customer: ["客户", "Customer"],
  staff: ["员工", "Staff"],
  system: ["系统", "System"],
};
const ENTITY_LABELS: Record<string, readonly [string, string]> = {
  orders: ["质检订单", "Inspection order"],
  tickets: ["客服工单", "Support ticket"],
  payments: ["收款流水", "Payment"],
  refunds: ["退款单", "Refund"],
  disposal_cases: ["处置案", "Disposal case"],
  incident_cases: ["库存事故", "Incident case"],
  users: ["用户账号", "User account"],
  package_advices: ["包裹预报", "Parcel pre-alert"],
  packages: ["仓内包裹", "Warehouse parcel"],
  warehouse_items: ["实物样品", "Physical unit"],
  report_versions: ["检查报告", "Report version"],
  reports: ["质检报告", "Inspection report"],
  warehouse_addresses: ["公仓地址", "Warehouse address"],
  terms_versions: ["合规条款", "Terms version"],
  templates: ["检查模板", "Inspection template"],
  template_versions: ["模板版本", "Template version"],
  shipping_rate_versions: ["运费版本", "Shipping rate version"],
  app_config: ["平台配置", "Platform config"],
  media_assets: ["媒体凭证文件", "Media asset"],
  http_request: ["接口权限守卫", "HTTP access guard"],
  dispatch_batches: ["出库发运批次", "Dispatch batch"],
  disposition_requests: ["检后处置指令", "Disposition instruction"],
  inspection_tasks: ["单件质检任务", "Inspection task"],
  charge_items: ["应收费用项", "Charge item"],
  storage_locations: ["仓库库位", "Storage location"],
  stocktakes: ["库存盘点单", "Stocktake"],
  tracking_records: ["物流运单", "Tracking record"],
  service_offers: ["服务目录项", "Service offer"],
  categories: ["商品品类", "Category"],
  capabilities: ["品类作业能力", "Capability"],
  order_blocks: ["订单阻塞项", "Order block"],
  manual_quote_requests: ["非标人工询价", "Manual quote request"],
  dispatch_quote_versions: ["出库运费报价", "Dispatch quote version"],
  reference_samples: ["确认样档案", "Golden Sample"],
  shipments: ["出库发运单", "Shipment"],
  tracking_alerts: ["物流异常告警", "Tracking alert"],
  tracking_translations: ["物流轨迹译文", "Tracking translation"],
  recovery_runs: ["灾备恢复演练", "Recovery drill"],
  recovery_requests: ["账号找回申请", "Account recovery request"],
  auth_identities: ["第三方身份绑定", "Auth identity"],
  sessions: ["登录设备会话", "Session"],
  user_emails: ["用户登录邮箱", "User email"],
  report_shares: ["报告分享链接", "Report share"],
  outbox_events: ["异步出站作业", "Outbox job"],
};
const VALUE_KEY_LABELS: Record<string, readonly [string, string]> = {
  reason: ["操作依据/原因", "Reason"],
  status: ["状态", "Status"],
  state: ["阶段状态", "State"],
  decision: ["核验决定", "Decision"],
  roles: ["角色集合", "Roles"],
  amount_cents: ["金额(分)", "Amount (cents)"],
  provider_ref: ["渠道凭据号", "Provider reference"],
  receiving_code: ["客户收件码", "Receiving code"],
  revision: ["版本号", "Revision"],
  enabled: ["启用", "Enabled"],
  service_refund_cents: ["退服务费(分)", "Service refund (cents)"],
  compensation_cents: ["货值赔偿(分)", "Compensation (cents)"],
  payout_reference: ["打款水单号", "Payout reference"],
  method: ["处置方式", "Method"],
  location_id: ["目标库位 ID", "Location ID"],
  code: ["编码", "Code"],
  zone: ["库区", "Zone"],
  capacity: ["库位容量", "Capacity"],
  active: ["启用状态", "Active"],
  count: ["记录条数", "Count"],
  task_count: ["关联任务数", "Task count"],
  base_version: ["基准版本", "Base version"],
  version: ["版本号", "Version"],
  days: ["天数", "Days"],
  job_id: ["作业 ID", "Job ID"],
  type: ["类型", "Type"],
  previous_attempts: ["已重试次数", "Previous attempts"],
  previous_error: ["上次错误", "Previous error"],
  event_id: ["关联事件 ID", "Event ID"],
  assignment_id: ["期望位置绑定 ID", "Assignment ID"],
  quote_id: ["报价 ID", "Quote ID"],
  tracking_id: ["运单记录 ID", "Tracking ID"],
  carrier: ["承运商", "Carrier"],
  previous_status: ["变更前状态", "Previous status"],
  kind: ["类别", "Kind"],
  is_default: ["默认地址", "Default address"],
};
const fields = [
  ["actor_id", "操作人 ID", "Actor ID"],
  ["action", "动作编码", "Action code"],
  ["entity_type", "对象类型", "Entity type"],
  ["entity_id", "对象 ID", "Entity ID"],
] as const;

const HIGH_RISK_ACTIONS = new Set([
  "approve_refund", "reject_refund", "request_refund", "refund_executed",
  "resolve_payment_dispute", "approve_incident_resolution", "resolve_incident_compensation",
  "approve_disposal_case", "execute_disposal_case", "update_user_roles", "update_user_status",
  "staff_update_user_roles", "staff_update_user_status", "approve_account_recovery",
  "publish_terms_version", "publish_template", "publish_sku_price", "publish_shipping_rate",
  "set_default_address", "record_launch_signoff",
]);

function classifyAuditRisk(action: string, isZh: boolean): { label: string; tone: "red" | "yellow" | "blue" | "gray" } {
  if (action === "rejected_forbidden" || action.startsWith("rejected_")) {
    return { label: isZh ? "安全拦截" : "Blocked", tone: "red" };
  }
  if (HIGH_RISK_ACTIONS.has(action)) {
    return { label: isZh ? "高风险资金/权限" : "High-risk finance/auth", tone: "yellow" };
  }
  if (["publish_report", "approve_report", "return_report", "hold_order", "resume_order", "bind_unmatched_owner", "bind_unmatched_package"].includes(action)) {
    return { label: isZh ? "核心履约审批" : "Core fulfillment", tone: "blue" };
  }
  return { label: isZh ? "常规业务" : "Standard", tone: "gray" };
}

function entityHref(
  entityType?: string,
  entityId?: string | null,
  orderPublicNo?: string | null,
  entityLabel?: string | null,
  relatedPaymentId?: string | null,
): string | null {
  if (!entityType || !entityId) return null;
  if (entityType === "orders" && orderPublicNo) return `/admin/orders/${orderPublicNo}`;
  if (entityType === "tickets") return `/admin/tickets/${entityId}`;
  if (entityType === "payments") return `/admin/payments/${entityId}`;
  if (entityType === "charge_items") {
    if (relatedPaymentId) return `/admin/payments/${relatedPaymentId}`;
    if (orderPublicNo) return `/admin/orders/${orderPublicNo}`;
    return null;
  }
  if (entityType === "refunds") return `/admin/refunds/${entityId}`;
  if (entityType === "disposal_cases") return `/admin/disposals/${entityId}`;
  if (entityType === "incident_cases") return `/admin/incidents/${entityId}`;
  if (entityType === "storage_locations") return `/admin/storage/locations`;
  if (entityType === "users" && entityLabel && /^QCW-?[A-Z0-9]/i.test(entityLabel)) return `/admin/customers/${entityId}`;
  if (entityType === "packages" && entityLabel && /^P(?:\d{5,8}|-[A-Z0-9])/i.test(entityLabel)) return `/wh/packages/${encodeURIComponent(entityLabel)}`;
  if (entityType === "warehouse_items" && entityLabel && /^(?:S\d{5,8}|S-[A-Z0-9]|DSP-?[A-Z0-9])/i.test(entityLabel)) return `/wh/samples/${encodeURIComponent(entityLabel)}`;
  if (entityType === "inspection_tasks") return `/admin/inspections/tasks/${entityId}`;
  return null;
}

function shortUuid(value?: string | null): string {
  if (!value) return "—";
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

function AuditDiffTable({ before, after, isZh }: { before?: Record<string, unknown>; after?: Record<string, unknown>; isZh: boolean }) {
  const b = before ?? {};
  const a = after ?? {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])];
  if (keys.length === 0) return <Empty>{isZh ? "本次操作无附加字段快照。" : "No field-level diff attached to this entry."}</Empty>;
  return (
    <Table
      headers={[isZh ? "业务字段" : "Field", isZh ? "变更前 (Before)" : "Before", isZh ? "变更后 (After)" : "After"]}
      rows={keys.map((k) => [
        <strong key="k">{VALUE_KEY_LABELS[k] ? (isZh ? VALUE_KEY_LABELS[k][0] : VALUE_KEY_LABELS[k][1]) : k}</strong>,
        b[k] !== undefined && b[k] !== null ? <span key="b" className="code">{String(b[k])}</span> : <span key="b" className="muted">—</span>,
        a[k] !== undefined && a[k] !== null ? <strong key="a" className="code">{String(a[k])}</strong> : <span key="a" className="muted">—</span>,
      ])}
    />
  );
}

export function AuditDesk() {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const headers = [
    copy("操作时间", "Timestamp"),
    copy("风险与业务动作", "Risk & Action"),
    copy("操作人 / 岗位", "Actor / Role"),
    copy("客户 / 订单", "Customer / Order"),
    copy("目标业务对象", "Target Entity"),
    copy("变更对照", "Diff"),
  ] as const;

  const search = useSearchParams(), params = new URLSearchParams();
  for (const name of [...fields.map(([key]) => key), "actor_type", "from", "to", "before_id"]) {
    const value = search.get(name)?.trim();
    if (value) params.set(name, value);
  }
  const explicitActionFilter = params.get("action") ?? "";
  const [collapse403, setCollapse403] = useState(explicitActionFilter !== "rejected_forbidden");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const query = params.toString();
  const { data, error, reload } = useLoad("/staff/audit" + (query ? "?" + query : ""));
  const next = new URLSearchParams(params), first = new URLSearchParams(params);
  if (data?.next_before_id) next.set("before_id", data.next_before_id);
  first.delete("before_id");

  const allRows: Row[] = data?.rows ?? [];
  const forbiddenRows = allRows.filter((r) => r.action === "rejected_forbidden");
  const visibleRows = (collapse403 && explicitActionFilter !== "rejected_forbidden")
    ? allRows.filter((r) => r.action !== "rejected_forbidden")
    : allRows;

  return <>
    <div className="page-head row">
      <div>
        <h1>{copy("系统操作与风控审计日志", "System Audit & Security Ledger")}</h1>
        <p className="muted">{copy("不可变记录全部关键操作人、风险等级、业务对象、所属客户及字段级 Before/After 快照；支持聚合折叠高频 403 越权拦截噪音。", "Immutable record of actors, risk levels, target entities, customer scope, and Before/After snapshots, with optional 403 noise folding.")}</p>
      </div>
      <div className="head-actions">
        <div className="quick-switch" role="group" aria-label={copy("403 拦截折叠开关", "403 filter toggle")}>
          <button
            type="button"
            className={collapse403 ? "on" : ""}
            onClick={() => setCollapse403(true)}
          >
            {copy("业务视图 (折叠 403)", "Business view (hide 403)")}
          </button>
          <button
            type="button"
            className={!collapse403 ? "on" : ""}
            onClick={() => setCollapse403(false)}
          >
            {copy(`全量安全 (${forbiddenRows.length} 条 403)`, `All events (${forbiddenRows.length} × 403)`)}
          </button>
        </div>
        <button type="button" className="button sm" onClick={reload}>{copy("刷新日志", "Refresh")}</button>
      </div>
    </div>
    <Panel title={copy("筛选记录", "Filter records")}>
      <form className="form" action="/admin/audit" method="get" key={query}>
        <div className="inline-form">{fields.map(([name, zhLbl, enLbl]) => <label key={name}>{copy(zhLbl, enLbl)}
          <input name={name} maxLength={64} defaultValue={params.get(name) ?? ""} /></label>)}</div>
        <div className="inline-form">
          <label>{copy("操作者类型", "Actor type")}<select name="actor_type" defaultValue={params.get("actor_type") ?? ""}>
            <option value="">{copy("全部", "All")}</option>{Object.entries(actorLabels).map(([type, pair]) => <option value={type} key={type}>{copy(pair[0], pair[1])}</option>)}
          </select></label>
          <Field name="from" label={copy("日期从（UTC）", "From (UTC)")} type="date" required={false} value={params.get("from") ?? ""} />
          <Field name="to" label={copy("日期至（UTC）", "To (UTC)")} type="date" required={false} value={params.get("to") ?? ""} />
          <button type="submit" className="button primary">{copy("查审计", "Search audit")}</button><Link className="button" href="/admin/audit">{copy("清除筛选", "Clear")}</Link>
        </div>
      </form>
    </Panel>
    {collapse403 && forbiddenRows.length > 0 && explicitActionFilter !== "rejected_forbidden" && (
      <StatusBanner tone="info" title={copy(`已自动聚合折叠本页 ${forbiddenRows.length} 条权限守卫拦截事件 (rejected_forbidden)`, `Collapsed ${forbiddenRows.length} permission guard event(s) (rejected_forbidden) on this page`)}>
        {copy("这些记录来自自动化权限回归验证或越权拦截守卫（403），底层不可变审计表已 100% 保留。", "These entries came from authorization regression checks or 403 guards; the underlying immutable ledger retains all of them.")}{" "}
        <button type="button" className="button sm" style={{ marginLeft: 8 }} onClick={() => setCollapse403(false)}>
          {copy(`展开查看全部 ${forbiddenRows.length} 条 403 拦截明细`, `Show all ${forbiddenRows.length} 403 entries`)}
        </button>
      </StatusBanner>
    )}
    <Panel title={copy(`历史操作与变更溯源（当前展示 ${visibleRows.length} 条）`, `Audit Trail (${visibleRows.length} shown)`)} subtitle={copy("包含风险等级、业务操作人、动作定义、目标业务实体及字段级 Before → After 对照。", "Includes risk tier, actor, action definition, target entity, and Before → After field diffs.")}>
      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在查询不可变审计记录…", "Loading immutable audit ledger…")}</p>}
      {data && !error && (visibleRows.length === 0 ? (
        <Empty>{copy("当前过滤条件下无业务审计记录（可切换至全量安全视图查看 403 拦截记录）。", "No matching audit records (switch to All events to inspect collapsed 403 entries).")}</Empty>
      ) : (
        <div className="table-wrap responsive-table">
          <table className="tbl audit-tbl">
            <thead>
              <tr>{headers.map((h) => <th key={h}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {visibleRows.map((event: Row) => {
                const actionLabel = auditActionLabel(String(event.action ?? ""), locale);
                const href = entityHref(event.entity_type, event.entity_id, event.order_public_no, event.entity_label, event.related_payment_id);
                const risk = classifyAuditRisk(event.action, isZh);
                const rowId = String(event.id);
                const isOpen = expandedId === rowId;
                const diffCount = new Set([
                  ...Object.keys((event.before as Record<string, unknown>) ?? {}),
                  ...Object.keys((event.after as Record<string, unknown>) ?? {}),
                ]).size;
                const roleSummary = (event.actor_roles?.length ?? 0) > 0
                  ? (event.actor_roles as string[]).map((r) => roleLabel(r, locale)).join(" · ")
                  : "";
                const targetDisplay = event.entity_label ?? (event.entity_id ? shortUuid(event.entity_id) : null);
                const actorTypeLabel = actorLabels[event.actor_type] ? copy(actorLabels[event.actor_type][0], actorLabels[event.actor_type][1]) : event.actor_type;
                const entityTypeLabel = ENTITY_LABELS[event.entity_type] ? copy(ENTITY_LABELS[event.entity_type][0], ENTITY_LABELS[event.entity_type][1]) : event.entity_type;

                return (
                  <Fragment key={rowId}>
                    <tr>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[0]}</span>
                        <span className="nowrap audit-time">{stamp(event.at)}</span>
                        <span className="audit-subcode">#{rowId}</span>
                      </td>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[1]}</span>
                        <div className="audit-primary-line">
                          <strong>{actionLabel}</strong>
                          <Tag tone={risk.tone}>{risk.label}</Tag>
                        </div>
                        <span className="audit-subcode" title={event.action}>{event.action}</span>
                      </td>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[2]}</span>
                        <div className="audit-primary-line">
                          <Tag tone={event.actor_type === "staff" ? "blue" : event.actor_type === "customer" ? "green" : "gray"}>{actorTypeLabel}</Tag>
                          <strong>{event.actor_name ?? event.actor_receiving_code ?? (event.actor_id ? `#${String(event.actor_id).slice(0, 8)}` : copy("系统", "System"))}</strong>
                        </div>
                        {roleSummary && <span className="audit-roles-line">{roleSummary}</span>}
                      </td>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[3]}</span>
                        {event.order_public_no || event.receiving_code ? (
                          <div className="cell-stack">
                            {event.order_public_no && <Link className="code nowrap audit-link" href={`/admin/orders/${event.order_public_no}`}>{event.order_public_no}</Link>}
                            {event.receiving_code && <span className="audit-subcode">{event.receiving_code}</span>}
                          </div>
                        ) : <span className="muted">—</span>}
                      </td>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[4]}</span>
                        <span className="audit-entity-type">{entityTypeLabel}</span>
                        {href ? (
                          <Link className="code nowrap audit-link" href={href} title={event.entity_id ?? undefined}>{targetDisplay ?? `#${shortUuid(event.entity_id)}`}</Link>
                        ) : targetDisplay ? (
                          <span className={event.entity_label ? "audit-entity-label" : "audit-subcode"} title={event.entity_id ?? undefined}>{targetDisplay}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <span className="table-cell-label" aria-hidden="true">{headers[5]}</span>
                        <button
                          type="button"
                          className="audit-expand-btn"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedId((prev) => prev === rowId ? null : rowId)}
                        >
                          {isOpen ? copy("收起详情", "Collapse") : diffCount > 0 ? copy(`变更对照 (${diffCount})`, `Diff (${diffCount})`) : copy("技术编号", "IDs")}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="audit-detail-row">
                        <td colSpan={6}>
                          <div className="audit-detail-box">
                            <div className="audit-meta-strip">
                              <span><strong>{copy("审计事件", "Audit event")}</strong> #{rowId}</span>
                              <span><strong>{copy("动作编码", "Action")}</strong> <CopyId value={event.action} short={false} /></span>
                              {event.actor_id && <span><strong>{copy("操作人 UUID", "Actor UUID")}</strong> <CopyId value={event.actor_id} /></span>}
                              {event.entity_id && <span><strong>{copy("对象 UUID", "Entity UUID")}</strong> <CopyId value={event.entity_id} /></span>}
                            </div>
                            <AuditDiffTable before={event.before} after={event.after} isZh={isZh} />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
      <div className="actions" style={{ marginTop: 12 }}><button type="button" className="button sm" onClick={reload}>{copy("刷新", "Refresh")}</button>
        {params.has("before_id") && <Link className="button sm" href={"/admin/audit" + (first.size ? "?" + first : "")}>{copy("返回首批", "First page")}</Link>}
        {!error && data?.next_before_id && <Link className="button sm" href={"/admin/audit?" + next}>{copy("下一批 →", "Next →")}</Link>}
      </div>
    </Panel>
  </>;
}
