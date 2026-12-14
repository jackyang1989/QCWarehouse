"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { useState } from "react";
import {
  Action,
  checked,
  CodeButton,
  Empty,
  ErrorBlock,
  Field,
  Form,
  MediaButton,
  ModalDrawer,
  Panel,
  request,
  Select,
  StaffObjectDrawer,
  type StaffObjectTarget,
  stamp,
  Table,
  Tag,
  text,
  upload,
  usd,
  useLoad,
  type Row,
} from "./ui";
import {
  AdminTabs,
  auditActionLabel,
  BATCH_STATE_ZH,
  BizTag,
  CopyId,
  DISPOSAL_STATE_ZH,
  dispositionActionLabel,
  EmptyState,
  formatAuditSnapshotSummary,
  INCIDENT_STATE_ZH,
  incidentKindLabel,
  Money,
  ORDER_STATE_ZH,
  REPORT_STATE_ZH,
  serviceCodeLabel,
  SlaCountdownBadge,
  StatusBanner,
  STOCKTAKE_STATE_ZH,
  TASK_STATE_ZH,
  WarehouseItemLifecycleTags,
} from "./admin-labels";
import { hasStaffAccess, staffAccess } from "../packages/core/staff-access";

export function AdminOverviewDashboard({
  deskData,
  error,
  reload,
  actor,
}: {
  deskData?: Row;
  error: string;
  reload: () => void;
  actor: Row;
}) {
  const [jumpNo, setJumpNo] = useState("");
  const m = deskData?.overviewMetrics;
  const defaultScope: "production" | "all" =
    m && Number(m.production_orders ?? 0) === 0 && Number(m.test_orders ?? 0) > 0 ? "all" : "production";
  const [scope, setScope] = useState<"production" | "all">(defaultScope);
  const trend: Row[] = deskData?.dailyTrend ?? [];
  const maxTrend = Math.max(1, ...trend.map(t => Number(t.total ?? 0)));
  const isFinance = hasStaffAccess(actor.roles ?? [], staffAccess.finance);
  const isOrders = hasStaffAccess(actor.roles ?? [], staffAccess.orders);
  const isTracking = hasStaffAccess(actor.roles ?? [], staffAccess.tracking);
  const isSuper = (actor.roles ?? []).includes("super_admin");
  const opening = useLoad(isSuper ? "/staff/admin/setup" : null);
  const monitoring = useLoad(isSuper ? "/staff/admin/monitoring/overview" : null);
  const mon = monitoring.data;
  const monStatus = String(mon?.overall_status ?? "unknown");
  const monTone: "green" | "yellow" | "red" | "gray" =
    monStatus === "healthy" ? "green" : monStatus === "critical" || monStatus === "degraded" ? "red" : "yellow";
  const pending = opening.error ? undefined : opening.data?.commercial?.missing?.length;
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const setupLabel = copy("开业准备清单", "Opening checklist");
  const isTemplates = hasStaffAccess(actor.roles ?? [], staffAccess.templates);

  const awaitingSamplesCount = scope === "all" ? Number(m?.awaiting_samples_all ?? m?.awaiting_samples ?? 0) : Number(m?.awaiting_samples ?? 0);
  const queuedOrInspectingCount = scope === "all" ? Number(m?.queued_or_inspecting_all ?? m?.queued_or_inspecting ?? 0) : Number(m?.queued_or_inspecting ?? 0);
  const qaReviewCount = scope === "all" ? Number(m?.qa_review_all ?? m?.qa_review ?? 0) : Number(m?.qa_review ?? 0);
  const exceptionOrdersCount = scope === "all" ? Number(m?.exception_orders_all ?? m?.sla_overdue_all ?? 0) : Number(m?.exception_orders ?? m?.sla_overdue ?? 0);
  const slaOverdueCount = scope === "all" ? Number(m?.sla_overdue_all ?? m?.sla_overdue ?? 0) : Number(m?.sla_overdue ?? 0);
  const scopeLabel = scope === "all" ? copy("含测试单全量口径", "All orders (incl. test)") : copy("正式业务单口径", "Production orders only");
  const scopeShort = scope === "all" ? copy("全量", "All") : copy("正式单", "Prod");

  const todoCards: {
    show: boolean;
    label: string;
    count: number;
    hint: string;
    href: string;
    urgency?: "urgent" | "danger";
  }[] = [
    {
      show: isFinance,
      label: copy("待独立审批退款", "Refunds pending independent approval"),
      count: Number(m?.pending_refunds ?? 0),
      hint: copy("全库待审申请 · 须复核执行阶段与余额", "Pending review · verify stage and refundable balance"),
      href: "/admin/refunds",
      urgency: Number(m?.pending_refunds ?? 0) > 0 ? "urgent" : undefined,
    },
    {
      show: isOrders,
      label: copy("待人工核定非标报价", "Pending manual quotes"),
      count: Number(m?.pending_manual_quotes ?? 0),
      hint: copy("全库待报价 · 复杂件数等待人工核价", "Awaiting custom quote pricing"),
      href: "/admin/dispositions",
      urgency: Number(m?.pending_manual_quotes ?? 0) > 0 ? "urgent" : undefined,
    },
    {
      show: isOrders || hasStaffAccess(actor.roles ?? [], staffAccess.inspection),
      label: copy("待 QA 复核报告版本", "Reports pending QA review"),
      count: Number(m?.pending_report_reviews ?? 0),
      hint: copy("全库已提交报告 · 待独立复核生成 PDF", "Submitted reports awaiting independent review & PDF"),
      href: "/admin/inspections",
      urgency: Number(m?.pending_report_reviews ?? 0) > 0 ? "urgent" : undefined,
    },
    {
      show: isTracking,
      label: copy("承运商已签收未实收", "Delivered but not checked in"),
      count: Number(m?.delivered_unreceived ?? 0),
      hint: copy("入仓运单显示签收但仓库未扫码实收", "Inbound tracking shows delivered without warehouse scan"),
      href: "/admin/logistics",
      urgency: Number(m?.delivered_unreceived ?? 0) > 0 ? "danger" : undefined,
    },
    {
      show: isOrders,
      label: copy("未认领/无主待核验包裹", "Unmatched / unclaimed parcels"),
      count: Number(m?.unmatched_packages ?? 0),
      hint: copy("全仓无主件 · 缺少专属码待绑定客户", "Missing receiving code · awaiting customer binding"),
      href: "/admin/orders?tab=claims",
      urgency: Number(m?.unmatched_packages ?? 0) > 0 ? "urgent" : undefined,
    },
    {
      show: isOrders,
      label: copy("待跟进客服工单", "Open support tickets"),
      count: Number(m?.open_tickets ?? 0),
      hint: copy("全库未结案工单 · 收货差异/异议/咨询", "Open cases · discrepancies, disputes & inquiries"),
      href: "/admin/tickets",
    },
    {
      show: isFinance,
      label: copy("支付争议 / 拒付冻结", "Payment disputes / frozen holds"),
      count: Number(m?.open_disputes ?? 0),
      hint: copy("全库未决争议 · 关联订单已冻结待核销", "Open disputes · linked orders frozen pending resolution"),
      href: "/admin/payments?tab=reconciliation_issues",
      urgency: Number(m?.open_disputes ?? 0) > 0 ? "danger" : undefined,
    },
    {
      show: isOrders,
      label: copy("阻塞 / 异常 / SLA 超期订单", "Blocked / exception / SLA overdue orders"),
      count: exceptionOrdersCount,
      hint: copy(`${scopeLabel}（其中 SLA 超期 ${slaOverdueCount} 单）`, `${scopeLabel} (${slaOverdueCount} SLA overdue)`),
      href: `/admin/orders?tab=exceptions&test=${scope}`,
      urgency: exceptionOrdersCount > 0 ? "danger" : undefined,
    },
    {
      show: isOrders || isFinance,
      label: copy("未结案库内事故 / 盘点复核", "Open warehouse incidents / stocktake reviews"),
      count: Number(m?.open_incidents ?? 0) + Number(m?.submitted_stocktakes ?? 0),
      hint: copy(`事故 ${m?.open_incidents ?? 0} 起 · 盘点差异 ${m?.submitted_stocktakes ?? 0} 单`, `${m?.open_incidents ?? 0} incidents · ${m?.submitted_stocktakes ?? 0} stocktake variances`),
      href: "/admin/incidents",
      urgency: Number(m?.open_incidents ?? 0) > 0 ? "urgent" : undefined,
    },
    {
      show: isSuper,
      label: copy("异常失败后台作业", "Failed background jobs"),
      count: Number(m?.failed_jobs ?? 0),
      hint: copy("含报告渲染、自动退款或邮件重试队列", "Includes PDF rendering, refund, or email retries"),
      href: "/admin/operations",
      urgency: Number(m?.failed_jobs ?? 0) > 0 ? "danger" : undefined,
    },
  ];

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("运营管理指挥台", "Operations Command Desk")}</h1>
          <p className="muted">{copy("集中呈现待审批、待核验、异常告警与在途质检负荷；每张卡片统计口径与点击进入的目标队列严格一致。", "Centralized view of pending approvals, verifications, alerts, and active QC workload; each card links to its exact filtered queue.")}</p>
        </div>
        <div className="head-actions">
          <div className="quick-switch" role="group" aria-label={copy("订单统计口径切换", "Switch order metrics scope")}>
            <button
              type="button"
              className={scope === "production" ? "on" : ""}
              onClick={() => setScope("production")}
            >
              {copy("仅正式单", "Production only")} ({m?.production_orders ?? 0})
            </button>
            <button
              type="button"
              className={scope === "all" ? "on" : ""}
              onClick={() => setScope("all")}
            >
              {copy("含测试单全量", "All incl. test")} ({Number(m?.production_orders ?? 0) + Number(m?.test_orders ?? 0)})
            </button>
          </div>
          {deskData&&<Tag tone={deskData.effectiveLaunchMode === "production" ? "green" : "yellow"}>
            {deskData.effectiveLaunchMode === "production" ? copy("正式生产运行模式", "Production mode") : copy("预发布隔离模式 (staging_only)", "Staging isolated (staging_only)")}
          </Tag>}
          {isSuper && <Link href="/admin/setup" className="button sm">
            {setupLabel} · {pending == null
              ? copy("核对进度", "Check status")
              : copy(`商业前置待处理 ${pending} 项`, `${pending} business prerequisites open`)}
          </Link>}
          <button type="button" className="button sm" onClick={() => { reload(); if (isSuper) { opening.reload(); monitoring.reload(); } }}>{copy("刷新全景状态", "Refresh overview")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}

      {m && (
        <>
          <Panel
            title={copy("优先待办与异常处理队列", "Priority Pending & Exception Queues")}
            subtitle={copy(`当前订单类指标口径：${scopeLabel}（正式单 ${m.production_orders} 笔 · 隔离测试单 ${m.test_orders} 笔）。点击卡片直达对应筛选队列。`, `Order scope: ${scopeLabel} (${m.production_orders} production · ${m.test_orders} isolated test). Click any card to open its filtered queue.`)}
          >
            <div className="todo-grid">
              {todoCards.filter(c => c.show).map(card => (
                <Link key={card.label} href={card.href} className={`todo-card${card.urgency ? ` ${card.urgency}` : ""}`}>
                  <span className="small muted">{card.label}</span>
                  <strong>{card.count}</strong>
                  <small className="muted">{card.hint} →</small>
                </Link>
              ))}
            </div>
          </Panel>

          <div className="metric-strip" aria-label={copy("订单阶段负荷指标", "Order stage workload metrics")}>
            <Link className="metric" href={`/admin/orders?state=awaiting_samples&test=${scope}`} style={{ textDecoration: "none", color: "inherit" }}>
              <span>{copy(`待样件到仓（${scopeShort}）`, `Awaiting samples (${scopeShort})`)}</span>
              <strong>{awaitingSamplesCount}</strong>
              <small>{copy("点击查看待到仓订单队列 →", "View orders awaiting arrival →")}</small>
            </Link>
            <Link className="metric" href={`/admin/orders?state=inspecting&test=${scope}`} style={{ textDecoration: "none", color: "inherit" }}>
              <span>{copy(`排队及质检中（${scopeShort}）`, `Queued & inspecting (${scopeShort})`)}</span>
              <strong>{queuedOrInspectingCount}</strong>
              <small>{copy(`其中 QA 复核中 ${qaReviewCount} 单 →`, `Incl. ${qaReviewCount} in QA review →`)}</small>
            </Link>
            <Link className="metric" href="/admin/dispositions" style={{ textDecoration: "none", color: "inherit" }}>
              <span>{copy("待处理发运批次（全库）", "Pending dispatch batches (all)")}</span>
              <strong>{m.dispatch_pending}</strong>
              <small>{copy("含待称重、待付款与待打包交接 →", "Awaiting weighing, payment, or handover →")}</small>
            </Link>
            <Link className="metric" href={`/admin/orders?tab=exceptions&test=${scope}`} style={{ textDecoration: "none", color: "inherit" }}>
              <span>{copy(`阻塞 / 异常 / SLA 超期（${scopeShort}）`, `Blocked / exception / overdue (${scopeShort})`)}</span>
              <strong>{exceptionOrdersCount}</strong>
              <small>{copy(`SLA 逾期 ${slaOverdueCount} 单 · 拒付 ${m.open_disputes} · 签收未入库 ${m.delivered_unreceived} →`, `${slaOverdueCount} overdue · ${m.open_disputes} disputes · ${m.delivered_unreceived} unreceived →`)}</small>
            </Link>
          </div>
        </>
      )}

      {isSuper && (
        <Panel
          title={copy("系统健康与运维脉搏", "System Health & Ops Pulse")}
          subtitle={copy("按 §73.1 原则：未知、过期或未验证检查严禁标为绿色正常。", "Per operational rules: unknown, stale, or failed probes never display as green healthy.")}
          badge={<div className="actions">
            <Link className="button sm" href="/admin/monitoring">{copy("监控详情", "Monitoring")}</Link>
            <Link className="button sm" href="/admin/operations">{copy("后台任务", "Jobs")}</Link>
            <Link className="button sm" href="/admin/backups">{copy("备份恢复", "Backups")}</Link>
          </div>}
        >
          {mon ? (
            <div className="metric-strip">
              <div className="metric">
                <span>{copy("实时探针健康度", "Observed health")}</span>
                <strong><Tag tone={monTone}>{monStatus === "healthy" ? copy("正常", "Healthy") : monStatus === "critical" ? copy("严重告警", "Critical") : monStatus === "degraded" ? copy("降级", "Degraded") : copy("待验证/未知", "Unknown / Stale")}</Tag></strong>
                <small>{copy(`过期检查项 ${mon.stale_domains_count ?? 0} / 13`, `${mon.stale_domains_count ?? 0} / 13 stale domains`)}</small>
              </div>
              <div className="metric">
                <span>{copy("未关闭 / 严重告警", "Open / Critical alerts")}</span>
                <strong>{mon.open_alerts_count ?? 0} / {mon.critical_alerts_count ?? 0}</strong>
                <small>{copy("未关闭告警均须探针恢复关闭", "Alerts close only after probe recovery")}</small>
              </div>
              <div className="metric">
                <span>{copy("主机临时磁盘", "Host Temp Disk")}</span>
                <strong>{mon.host_runtime?.tmp_disk_measured === true ? `${mon.host_runtime.tmp_free_mb} MiB (${mon.host_runtime.tmp_free_pct}%)` : copy("未实测", "Not measured")}</strong>
                <small>RSS {mon.host_runtime?.rss_mb ?? "—"} MiB · load1={mon.host_runtime?.load_avg_1m ?? 0}</small>
              </div>
              <div className="metric">
                <span>{copy("业务控制域快捷入口", "Operational Control Links")}</span>
                <div className="actions" style={{ marginTop: 4 }}>
                  <Link className="button sm" href="/admin/exceptions">{copy("异常与利润", "Exceptions")}</Link>
                  <Link className="button sm" href="/admin/finance">{copy("财务分析", "Finance")}</Link>
                  <Link className="button sm" href="/admin/storage/locations">{copy("库位容量", "Storage")}</Link>
                  <Link className="button sm" href="/admin/dispatch">{copy("调度复验", "Dispatch")}</Link>
                </div>
              </div>
            </div>
          ) : (
            <p className="muted small" role="status">{monitoring.error ? copy(`运维监控读取受限：${monitoring.error}`, `Monitoring probe error: ${monitoring.error}`) : copy("正在加载系统健康探针…", "Loading system health probes…")}</p>
          )}
        </Panel>
      )}

      <form
        className="admin-toolbar"
        onSubmit={e => {
          e.preventDefault();
          const raw = jumpNo.trim();
          const clean = raw.toUpperCase();
          if (!raw) return;
          if (/^QW-?[A-Z0-9]{4,16}$/.test(clean)) {
            location.assign(`/admin/orders/${clean}`);
          } else if (/@|^QCW/i.test(raw)) {
            location.assign(`/admin/customers?q=${encodeURIComponent(raw)}`);
          } else if (/^(?:S[A-Z0-9-]{4,}|DSP-?)/i.test(clean)) {
            location.assign(`/admin/media?q=${encodeURIComponent(clean)}`);
          } else {
            location.assign(`/admin/orders?query=${encodeURIComponent(raw)}`);
          }
        }}
      >
        <label>
          {copy("全局业务对象直达检索", "Universal Business Object Lookup")}
          <input
            value={jumpNo}
            onChange={e => setJumpNo(e.target.value)}
            placeholder={copy("输入订单号 QW-、客户邮箱/QCW 码、实物 S- 或关键词", "Enter order QW-, customer email/QCW, sample S-, or keyword")}
          />
        </label>
        <div className="actions">
          <button type="submit" className="button primary sm" disabled={!jumpNo.trim()}>{copy("直达查询", "Lookup")}</button>
          {isOrders && <Link className="button sm" href="/admin/customers">{copy("客户档案", "Customers")} ({m?.active_customers ?? "—"})</Link>}
          {isFinance && <Link className="button sm" href="/admin/payments">{copy("支付流水与对账", "Payments & recon")}</Link>}
          {isFinance && <Link className="button sm" href="/admin/refunds">{copy("退款审批台", "Refund approvals")}</Link>}
          {isTemplates && <Link className="button sm" href="/admin/templates">{copy("检查模板配置", "Inspection templates")}</Link>}
        </div>
      </form>

      {trend.length > 0 && (
        <Panel title={copy("近 9 日正式订单建单趋势（UTC · 已排除测试单）", "9-Day Production Order Creation Trend (UTC · Test Orders Excluded)")}>
          <div className="bars" aria-label={copy("近 9 日订单柱状图", "9-day order trend chart")}>
            {trend.map(day => {
              const h = Math.max(8, Math.round((Number(day.total ?? 0) / maxTrend) * 100));
              return (
                <span
                  key={day.day}
                  style={{ height: `${h}%` }}
                  data-v={copy(`${day.day}: ${day.total}单(完结${day.completed})`, `${day.day}: ${day.total} (${day.completed} closed)`)}
                  title={copy(`${day.day}: 总计 ${day.total} 单，完结 ${day.completed} 单`, `${day.day}: ${day.total} total, ${day.completed} closed`)}
                />
              );
            })}
          </div>
          <div className="row between flexwrap" style={{ marginTop: 6, gap: 4 }}>
            {trend.map(day => <small key={day.day} className="code">{day.day}</small>)}
          </div>
        </Panel>
      )}
    </>
  );
}

export function AdminInspectionsWorkbench({ actor }: { actor?: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [tab, setTab] = useState<"tasks" | "qa" | "reports">("tasks");
  const [q, setQ] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [stateFilter, setStateFilter] = useState("");

  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (stateFilter) params.set("state", stateFilter);
  const { data, error, reload } = useLoad(`/staff/admin/inspections${params.size ? `?${params.toString()}` : ""}`);
  const s = data?.summary ?? {};
  const tasks: Row[] = data?.tasks ?? [];
  const qaReviews: Row[] = data?.qa_reviews ?? [];
  const reports: Row[] = data?.reports ?? [];
  const isInspector = Boolean(actor?.roles?.includes("inspector"));
  const canReviewReport = Boolean(actor?.roles?.some((r: string) => ["reviewer", "warehouse_admin", "super_admin"].includes(r)));

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("质检任务、QA 复核与报告运营监督", "QC Tasks, QA Review & Reports Supervision")}</h1>
          <p className="muted">{copy("全局监控所有检查任务推进、独立 QA 复核队列与客户可见正式报告发布状态（严格保留检查员与独立复核员职责分离）。", "Monitor inspection task progress, independent QA review queues, and published customer report states (preserving inspector vs. reviewer separation of duties).")}</p>
        </div>
        <div className="head-actions">
          {isInspector && <Link className="button sm" href="/wh/inspection">{copy("仓库检查队列", "Warehouse QC queue")}</Link>}
          {canReviewReport && <Link className="button sm" href="/wh/review">{copy("QA 复核与修订工作台", "QA review & revision desk")}</Link>}
          <button type="button" className="button sm" onClick={reload}>{copy("刷新数据", "Refresh")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}

      {data && (
        <div className="metric-strip" aria-label={copy("质检与 QA 统计", "QC & QA metrics")}>
          <div className="metric"><span>{copy("待检 / 进行中任务", "Pending / active tasks")}</span><strong>{s.pending_tasks ?? 0}</strong><small>{copy("仓库现场检查任务", "Warehouse bench tasks")}</small></div>
          <div className="metric"><span>{copy("已提交待 QA 审核任务", "Submitted for QA")}</span><strong>{s.submitted_for_qa ?? 0}</strong><small>{copy("等待汇总或独立 QA 检查", "Awaiting compilation or independent QA")}</small></div>
          <div className="metric"><span>{copy("待复核报告版本", "Reports awaiting QA review")}</span><strong>{s.awaiting_report_review ?? 0}</strong><small>{copy(`已批待出 PDF：${s.awaiting_pdf ?? 0} 份`, `Approved pending PDF: ${s.awaiting_pdf ?? 0}`)}</small></div>
          <div className="metric"><span>{copy("已正式发布报告", "Published reports")}</span><strong>{s.published_reports ?? 0}</strong><small>{copy("含历史修订快照版本", "Includes revision snapshots")}</small></div>
        </div>
      )}

      <AdminTabs
        active={tab}
        onChange={next => setTab(next as "tasks" | "qa" | "reports")}
        tabs={[
          { id: "tasks", label: copy("质检任务监督队列", "QC tasks queue"), count: tasks.length },
          { id: "qa", label: copy("QA 复核与待发布报告", "QA review & pending publish"), count: qaReviews.length },
          { id: "reports", label: copy("已发布报告版本台账", "Published report ledger"), count: reports.length },
        ]}
      />

      <form
        className="admin-toolbar"
        onSubmit={e => {
          e.preventDefault();
          setQ(searchInput.trim());
        }}
      >
        <label>
          {copy("检索订单号 / 客户收件码 / 实物编号", "Search order / receiving code / item code")}
          <input type="search" value={searchInput} onChange={e => setSearchInput(e.target.value)} placeholder="QW-... / QCW-... / S-..." />
        </label>
        {tab === "tasks" && (
          <label>
            {copy("任务状态", "Task state")}
            <select value={stateFilter} onChange={e => setStateFilter(e.target.value)}>
              <option value="">{copy("全部非作废任务", "All non-void tasks")}</option>
              {Object.entries(TASK_STATE_ZH).filter(([k]) => k !== "VOID").map(([k, v]) => <option key={k} value={k}>{isZh ? v.label : (v.labelEn ?? v.label)}</option>)}
            </select>
          </label>
        )}
        <div className="actions">
          <button type="submit" className="button primary sm">{copy("筛选", "Filter")}</button>
          <button type="button" className="button sm" onClick={() => { setSearchInput(""); setQ(""); setStateFilter(""); }}>{copy("重置", "Reset")}</button>
        </div>
      </form>

      {tab === "tasks" && (
        <Panel title={`${copy("质检任务明细", "Inspection tasks")} (${tasks.length})`} subtitle={copy("点击「监督详情」打开管理后台只读监督工作台，核验模板版本、逐项实测数据与证据照；现场录入仅限检查员在仓库工作台执行。", "Open Supervision to inspect locked template versions, measurements, and evidence photos read-only; field recording stays restricted to inspectors on the warehouse bench.")}>
          <Table
            headers={[
              copy("任务编号", "Task"),
              copy("所属订单", "Order"),
              copy("客户码", "Customer code"),
              copy("实物 / 对比组", "Item / group"),
              copy("服务与品类", "Service & category"),
              copy("锁定模板", "Locked template"),
              copy("执行检查员", "Inspector"),
              copy("任务状态", "State"),
              copy("已录结果 / 照片", "Results / photos"),
              copy("SLA 时限", "SLA due"),
              copy("监督与执行", "Actions"),
            ]}
            rows={tasks.map(t => [
              <Link key="id" className="code nowrap" href={`/admin/inspections/tasks/${t.id}`}><strong>TSK-{t.id.slice(0, 8).toUpperCase()}</strong></Link>,
              <Link key="o" className="code nowrap" href={`/admin/orders/${t.order_no}`}>{t.order_no}</Link>,
              <span key="c" className="code nowrap">{t.receiving_code ?? "—"}</span>,
              <div key="it" className="cell-stack">
                <span className="code">{t.item_codes ?? "—"}</span>
                {t.is_group_task && <small>{copy("横向对比 / 确认样组", "Comparison / Golden group")}</small>}
              </div>,
              `${isZh ? (t.service_label ?? serviceCodeLabel(t.service_code, locale)) : serviceCodeLabel(t.service_code, locale)} · ${(isZh ? t.category_label : (t.category_slug ?? t.category_label)) ?? ""}`,
              <span key="tp" className="code nowrap">{t.template_key} v{t.template_version}</span>,
              t.assignee_name ?? <Tag tone="yellow">{copy("待检查员领取", "Unclaimed")}</Tag>,
              <BizTag key="st" dict={TASK_STATE_ZH} value={t.state} />,
              copy(`${t.result_count} 项 / ${t.evidence_count} 图`, `${t.result_count} items / ${t.evidence_count} photos`),
              <div key="sla" className="cell-stack">
                <span className="nowrap">{stamp(t.sla_due_at, true)}</span>
                <SlaCountdownBadge dueAt={t.sla_due_at} active={!["SUBMITTED", "QA_APPROVED", "VOID"].includes(t.state)} />
              </div>,
              <div key="go" className="actions">
                <Link className="button sm primary nowrap" href={`/admin/inspections/tasks/${t.id}`}>{copy("监督详情 →", "Supervise →")}</Link>
                {isInspector && <Link className="button sm nowrap" href={`/wh/task/${t.id}`}>{copy("现场录入", "Bench entry")}</Link>}
              </div>,
            ])}
            empty={copy("当前筛选条件下暂无质检任务。", "No inspection tasks match the current filters.")}
          />
        </Panel>
      )}

      {tab === "qa" && (
        <Panel title={`${copy("QA 复核与 PDF 生成队列", "QA Review & PDF Queue")} (${qaReviews.length})`} subtitle={copy("强制职责分离：检查员及提交人不可对自己提交的报告执行英文校对批准。", "Strict separation of duties: inspectors/submitters cannot QA-approve their own reports.")}>
          <Table
            headers={[
              copy("报告编号", "Report"),
              copy("所属订单", "Order"),
              copy("客户码", "Customer code"),
              copy("版本", "Version"),
              copy("当前状态", "State"),
              copy("提交人 / 复核人", "Author / reviewer"),
              copy("修订原因", "Revision reason"),
              copy("建立时间", "Created"),
              copy("复核工作台", "Review desk"),
            ]}
            rows={qaReviews.map(r => [
              <span key="r" className="code nowrap">{r.report_no}</span>,
              <Link key="o" className="code nowrap" href={`/admin/orders/${r.order_no}`}>{r.order_no}</Link>,
              <span key="c" className="code nowrap">{r.receiving_code ?? "—"}</span>,
              `v${r.version}`,
              <BizTag key="st" dict={REPORT_STATE_ZH} value={r.state} />,
              `${r.created_by_name ?? "—"} / ${r.reviewed_by_name ?? copy("待独立复核", "Pending QA")}`,
              r.amend_reason ?? copy("首次提交", "Initial submission"),
              stamp(r.created_at, true),
              <Link key="go" className="button sm primary nowrap" href={`/wh/review/${r.id}`}>
                {canReviewReport ? copy("QA 校对与审批 →", "QA review & approve →") : copy("只读查看报告 →", "View report →")}
              </Link>,
            ])}
            empty={copy("当前没有待独立 QA 复核或待生成 PDF 的报告。", "No reports currently pending QA review or PDF generation.")}
          />
        </Panel>
      )}

      {tab === "reports" && (
        <Panel title={`${copy("已发布正式报告台账", "Published Reports Ledger")} (${reports.length})`}>
          <Table
            headers={[
              copy("报告编号", "Report"),
              copy("所属订单", "Order"),
              copy("客户码", "Customer code"),
              copy("版本", "Version"),
              copy("版本状态", "State"),
              copy("提交人 / QA 审批人", "Author / QA approver"),
              copy("正式发布时间", "Published"),
              copy("查看与修订", "View & revise"),
            ]}
            rows={reports.map(r => [
              <span key="r" className="code nowrap">{r.report_no}</span>,
              <Link key="o" className="code nowrap" href={`/admin/orders/${r.order_no}`}>{r.order_no}</Link>,
              <span key="c" className="code nowrap">{r.receiving_code ?? "—"}</span>,
              `v${r.version}`,
              <BizTag key="st" dict={REPORT_STATE_ZH} value={r.state} />,
              `${r.created_by_name ?? "—"} / ${r.reviewed_by_name ?? "—"}`,
              stamp(r.published_at ?? r.created_at, true),
              <Link key="go" className="button sm nowrap" href={`/wh/review/${r.id}`}>{copy("查看报告快照 →", "View snapshot →")}</Link>,
            ])}
            empty={copy("尚未发布正式质检报告。", "No published inspection reports yet.")}
          />
        </Panel>
      )}
    </>
  );
}

const RESULT_STATUS_ZH: Record<string, { label: string; labelEn: string; tone: "green" | "yellow" | "red" | "gray" }> = {
  RECORDED: { label: "正常已记录", labelEn: "Recorded", tone: "green" },
  OBSERVED_ISSUE: { label: "发现异常/瑕疵", labelEn: "Issue observed", tone: "red" },
  NOT_OBSERVED: { label: "未观察到异常", labelEn: "No issue observed", tone: "green" },
  NOT_TESTED: { label: "未测试", labelEn: "Not tested", tone: "yellow" },
  NOT_APPLICABLE: { label: "不适用 (N/A)", labelEn: "N/A", tone: "gray" },
  BLOCKED: { label: "受阻待解除", labelEn: "Blocked", tone: "red" },
};

export function AdminInspectionTaskDetail({ id, actor }: { id: string; actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const { data, error, reload } = useLoad(`/staff/admin/inspections/tasks/${id}`);
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);
  const meta = data?.meta ?? {};
  const checks: Row[] = data?.content?.checks ?? [];
  const tplShots: Row[] = data?.content?.shots ?? [];
  const results: Row[] = data?.results ?? [];
  const shots: Row[] = data?.shots ?? [];
  const componentsList: Row[] = data?.components ?? [{ id: "main", code: meta.item_code ?? "Item" }];
  const completeness = data?.completeness;
  const reports: Row[] = data?.reports ?? [];
  const canExecute = Boolean(data?.permissions?.can_execute_in_warehouse || actor?.roles?.includes("inspector"));
  const totalEvidenceCount = shots.length + results.reduce((n, r) => n + (r.evidence_ids?.length ?? 0), 0);
  const resultEvidenceCount = results.reduce((n, r) => n + (r.evidence_ids?.length ?? 0), 0);

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/inspections">{copy("← 返回质检与报告监督台", "← Back to QC supervision")}</Link>
          <h1 style={{ marginTop: 6 }}>
            {copy("质检任务监督工作台", "Inspection Task Supervision")} · <span className="code">TSK-{id.slice(0, 8).toUpperCase()}</span>
          </h1>
          {data && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={TASK_STATE_ZH} value={data.state} />
              <Tag tone="blue">{isZh ? (meta.service_label ?? serviceCodeLabel(meta.service_code, locale)) : serviceCodeLabel(meta.service_code, locale)} · {isZh ? (meta.category_label ?? meta.category_slug) : (meta.category_slug ?? meta.category_label)}</Tag>
              <span className="code">{copy("模板：", "Template: ")}{meta.template_key} v{meta.template_version}</span>
              {data.public_no && <Link className="button sm" href={`/admin/orders/${data.public_no}`}>{copy("所属订单", "Order")} {data.public_no}</Link>}
              {meta.customer_user_id && <Link className="button sm" href={`/admin/customers/${meta.customer_user_id}`}>{copy("客户", "Customer")} {meta.receiving_code}</Link>}
            </div>
          )}
        </div>
        <div className="head-actions">
          {canExecute ? (
            <Link className="button sm primary" href={`/wh/task/${id}`}>{copy("进入仓库现场执行工作台 →", "Open warehouse bench →")}</Link>
          ) : (
            <Tag tone="outline">{copy("只读监督模式（现场录入仅限检查员 inspector）", "Read-only supervision (field entry restricted to inspector)")}</Tag>
          )}
          <button type="button" className="button sm" onClick={reload}>{copy("刷新任务数据", "Refresh task")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在加载质检任务监督详情、实测结果与证据照…", "Loading task supervision details, measurements, and evidence photos…")}</p>}

      {data && (
        <>
          {data.review_feedback && (
            <StatusBanner tone="warning" title={copy("QA 复核退回补正意见", "QA Review Revision Feedback")}>
              {data.review_feedback}
            </StatusBanner>
          )}

          <div className="metric-strip" aria-label={copy("任务执行关键指标", "Task execution metrics")}>
            <div className="metric">
              <span>{copy("执行检查员", "Assigned inspector")}</span>
              <strong>{meta.assignee_name ?? copy("待领取", "Unclaimed")}</strong>
              <small>{copy("状态：", "State: ")}{isZh ? (TASK_STATE_ZH[data.state]?.label ?? data.state) : (TASK_STATE_ZH[data.state]?.labelEn ?? TASK_STATE_ZH[data.state]?.label ?? data.state)}</small>
            </div>
            <div className="metric">
              <span>{copy("检查项完成度", "Checks completion")}</span>
              <strong>{results.filter(r => r.is_final).length} / {checks.length * componentsList.length}</strong>
              <small>{completeness?.ok ? copy("所有必测项与必拍图已齐备", "All required checks & shots complete") : copy(`尚缺 ${completeness?.missing?.length ?? 0} 项待补`, `${completeness?.missing?.length ?? 0} required item(s) missing`)}</small>
            </div>
            <div className="metric">
              <span>{copy("已上传机位与证据照", "Uploaded shot & evidence photos")}</span>
              <strong>{copy(`${totalEvidenceCount} 张`, `${totalEvidenceCount} photos`)}</strong>
              <small>{copy(`机位照 ${shots.length} 张 · 检查项证据 ${resultEvidenceCount} 张`, `${shots.length} standard shots · ${resultEvidenceCount} check evidence`)}</small>
            </div>
            <div className="metric">
              <span>{copy("订单 SLA 截止", "Order SLA due")}</span>
              <strong style={{ fontSize: 17 }}>{data.sla_due_at ? stamp(data.sla_due_at, true) : "—"}</strong>
              <small><SlaCountdownBadge dueAt={data.sla_due_at} active={!["SUBMITTED", "QA_APPROVED", "VOID"].includes(data.state)} /></small>
            </div>
          </div>

          <div className="admin-split-detail">
            <div className="admin-detail-main">
              <Panel title={copy("1. 任务关联业务档案与锁定模板规范", "1. Linked Records & Locked Template Spec")}>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item"><dt>{copy("任务完整 UUID", "Task UUID")}</dt><dd><CopyId value={data.id} /></dd></div>
                  <div className="admin-kv-item"><dt>{copy("所属订单 / 阶段", "Order / stage")}</dt><dd><Link className="code" href={`/admin/orders/${data.public_no}`}>{data.public_no}</Link> · <BizTag dict={ORDER_STATE_ZH} value={data.order_state} /></dd></div>
                  <div className="admin-kv-item"><dt>{copy("所属客户", "Customer")}</dt><dd>{meta.customer_user_id ? <Link className="code" href={`/admin/customers/${meta.customer_user_id}`}>{meta.receiving_code} ({meta.customer_email ?? meta.customer_name ?? "—"})</Link> : (meta.receiving_code ?? "—")}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("服务套餐", "Service offer")}</dt><dd>{meta.offer_title ?? (isZh ? meta.service_label : serviceCodeLabel(meta.service_code, locale))} (<span className="code">{meta.offer_sku_code}</span>)</dd></div>
                  <div className="admin-kv-item">
                    <dt>{copy("检验对象（实物 / 组件）", "Subjects (items / components)")}</dt>
                    <dd className="actions">
                      {meta.item_code ? <CodeButton code={meta.item_code} onClick={() => setDrawer({ kind: "item", ref: meta.item_code })} /> : componentsList.map(c => <Tag key={c.id} tone="blue">{c.code}</Tag>)}
                    </dd>
                  </div>
                  <div className="admin-kv-item">
                    <dt>{copy("实物当前库位与状态", "Current location & custody")}</dt>
                    <dd>{meta.location_code ?? "—"} · {meta.item_code ? <WarehouseItemLifecycleTags item={meta} compact /> : copy("对比/确认样任务", "Comparison / Golden Sample task")}</dd>
                  </div>
                  <div className="admin-kv-item"><dt>{copy("锁定检验模板版本", "Locked template version")}</dt><dd><span className="code">{meta.template_key} v{meta.template_version}</span></dd></div>
                  <div className="admin-kv-item"><dt>{copy("绑定获批检验能力", "Bound approved capabilities")}</dt><dd>{(meta.capability_codes ?? []).join(", ") || copy("标准检验", "Standard inspection")}</dd></div>
                  {data.content?.measure_conditions && (
                    <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}>
                      <dt>{copy("锁定测量环境与工器具条件", "Locked measurement conditions & tools")}</dt>
                      <dd>{data.content.measure_conditions}</dd>
                    </div>
                  )}
                  {(meta.customer_notes || data.customer_notes) && (
                    <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}>
                      <dt>{copy("客户订单特别说明", "Customer special instructions")}</dt>
                      <dd>{meta.customer_notes ?? data.customer_notes}</dd>
                    </div>
                  )}
                  {(meta.declared_fields || data.declared_fields) && (
                    <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}>
                      <dt>{copy("委托商品申报与参考附件", "Declared item info & reference files")}</dt>
                      <dd className="stack" style={{ gap: 4 }}>
                        <span>
                          {copy("品名：", "Name: ")}{(meta.declared_fields ?? data.declared_fields).name ?? "—"} · {copy("款号：", "SKU: ")}{(meta.declared_fields ?? data.declared_fields).sku_code ?? (meta.declared_fields ?? data.declared_fields).sample_code ?? "—"} · {copy("颜色：", "Color: ")}{(meta.declared_fields ?? data.declared_fields).color_declared ?? (meta.declared_fields ?? data.declared_fields).color ?? "—"} · {copy("尺码：", "Size: ")}{(meta.declared_fields ?? data.declared_fields).size_label ?? (meta.declared_fields ?? data.declared_fields).size ?? "—"}
                        </span>
                        {(meta.declared_fields ?? data.declared_fields).notes && <small className="muted">{copy("单品备注：", "Item notes: ")}{(meta.declared_fields ?? data.declared_fields).notes}</small>}
                        {(data.attachment_ids?.length ?? 0) > 0 && <MediaButton ids={data.attachment_ids} label={copy(`查看客户参考附件 (${data.attachment_ids.length})`, `View customer attachments (${data.attachment_ids.length})`)} />}
                      </dd>
                    </div>
                  )}
                  {(data.tolerances?.length ?? 0) > 0 && (
                    <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}>
                      <dt>{copy(`客户设定测量目标与公差范围 (${data.tolerances.length} 项)`, `Customer target & tolerance specs (${data.tolerances.length})`)}</dt>
                      <dd className="actions" style={{ flexWrap: "wrap" }}>
                        {data.tolerances.map((t: Row) => (
                          <Tag key={t.point_code} tone="blue">
                            {t.point_code}: {copy("目标", "Target")} {t.target ?? "—"} · {copy("允许", "Allowed")} [{t.min ?? "—"} ~ {t.max ?? "—"}] {t.unit ?? ""}
                          </Tag>
                        ))}
                      </dd>
                    </div>
                  )}
                </dl>
              </Panel>

              <Panel
                title={copy(`2. 逐项检验标准与实测记录 (${checks.length} 项标准 × ${componentsList.length} 个对象)`, `2. Checklist Criteria & Recorded Measurements (${checks.length} checks × ${componentsList.length} subjects)`)}
                subtitle={copy("展示该任务锁定的全部检查项、测量方法、公差比对、多次复测尝试及现场证据照片。", "Shows all locked check items, methods, tolerance checks, re-measurement attempts, and field evidence photos.")}
              >
                <Table
                  headers={[
                    copy("对象/部位", "Subject"),
                    copy("检查项名称", "Check item"),
                    copy("方法与单位", "Method & unit"),
                    copy("要求 / 客户公差", "Requirements / tolerance"),
                    copy("当前结论", "Status"),
                    copy("实测值 / 多次复测", "Measured / rechecks"),
                    copy("客观说明", "Objective note"),
                    copy("证据照片", "Evidence"),
                  ]}
                  rows={componentsList.flatMap(comp =>
                    checks.map(chk => {
                      const attempts = results.filter(r => r.component === comp.id && r.item_key === chk.key);
                      const finalRes = attempts.find(r => r.is_final) ?? attempts.at(-1);
                      const tol = (data.tolerances ?? []).find((x: Row) => x.point_code === chk.key);
                      const allEvidenceIds = [...new Set(attempts.flatMap(a => a.evidence_ids ?? []))];
                      return [
                        <span key="c" className="code nowrap">{comp.code}</span>,
                        <div key="nm" className="cell-stack">
                          <strong>{isZh ? (chk.zh ?? chk.label) : chk.label}</strong>
                          <small className="muted">{isZh ? chk.label : ""} (<span className="code">{chk.key}</span>)</small>
                        </div>,
                        <div key="m" className="cell-stack">
                          <span>{chk.method}</span>
                          {chk.unit && <small className="code">{copy("单位:", "Unit:")} {chk.unit}</small>}
                        </div>,
                        <div key="req" className="cell-stack">
                          <div className="actions">
                            {chk.required ? <Tag tone="blue">{copy("必检", "Required")}</Tag> : <Tag tone="gray">{copy("选检", "Optional")}</Tag>}
                            {chk.evidence && <Tag tone="yellow">{copy("必拍图", "Photo req.")}</Tag>}
                          </div>
                          {tol && <small className="muted">{copy("公差", "Tolerance")} [{tol.min ?? "—"}~{tol.max ?? "—"}] {tol.unit ?? chk.unit ?? ""}</small>}
                        </div>,
                        finalRes ? <BizTag key="st" dict={RESULT_STATUS_ZH} value={finalRes.status} /> : <Tag key="st" tone="gray">{copy("尚未录入", "Not entered")}</Tag>,
                        finalRes ? (
                          <div key="val" className="cell-stack">
                            <strong>
                              {finalRes.typed_value !== null && finalRes.typed_value !== undefined
                                ? `${String(finalRes.typed_value)}${finalRes.unit ? ` ${finalRes.unit}` : ""}`
                                : "—"}
                            </strong>
                            {attempts.length > 1 && (
                              <small className="muted">
                                {attempts.map(a => `#${a.attempt}: ${a.typed_value ?? a.status}`).join(" | ")}
                              </small>
                            )}
                          </div>
                        ) : "—",
                        finalRes?.reason || (finalRes?.details?.note as string) || <span className="muted">—</span>,
                        allEvidenceIds.length > 0 ? <MediaButton key="ev" ids={allEvidenceIds} label={copy(`照片 (${allEvidenceIds.length})`, `Photos (${allEvidenceIds.length})`)} /> : <span className="muted">—</span>,
                      ];
                    })
                  )}
                  empty={copy("该模板未配置检查项。", "No check items configured in this template.")}
                />
              </Panel>

              <Panel title={copy(`3. 必拍标准机位与对比组照片 (${shots.length} 张已上传)`, `3. Required Standard Camera Shots (${shots.length} uploaded)`)}>
                <Table
                  headers={[
                    copy("适用对象", "Subject"),
                    copy("机位编码", "Shot code"),
                    copy("机位要求", "Shot specification"),
                    copy("上传状态", "Upload status"),
                    copy("拍摄时间", "Captured at"),
                    copy("查看原图", "View originals"),
                  ]}
                  rows={componentsList.flatMap(comp =>
                    tplShots.map(sh => {
                      const uploaded = shots.filter(s => s.shot_code === sh.code && (s.component ?? "main") === comp.id);
                      return [
                        <span key="c" className="code">{comp.code}</span>,
                        <span key="cd" className="code">{sh.code}</span>,
                        isZh ? `${sh.zh ?? sh.name} (${sh.name})` : sh.name,
                        uploaded.length > 0 ? <Tag key="st" tone="green">{copy(`已上传 (${uploaded.length})`, `Uploaded (${uploaded.length})`)}</Tag> : <Tag key="st" tone="yellow">{copy("待拍摄上传", "Pending upload")}</Tag>,
                        uploaded[0]?.created_at ? stamp(uploaded[0].created_at, true) : "—",
                        uploaded.length > 0 ? <MediaButton key="m" ids={uploaded.map(u => u.id)} label={copy("查看机位照片", "View shot photos")} /> : "—",
                      ];
                    })
                  )}
                  empty={copy("该模板无独立机位要求。", "No separate shot slots required for this template.")}
                />
              </Panel>
            </div>

            <div className="admin-detail-side">
              <Panel title={copy("提交前完整性校验结果", "Pre-submission Completeness Check")}>
                {completeness?.ok ? (
                  <StatusBanner tone="success" title={copy("完整性核验通过", "Completeness verified")}>
                    {copy("所有必检项、测量复测规则、异常取证照及标准机位照均已齐备。", "All required checks, re-measurement rules, issue evidence photos, and standard shots are complete.")}
                  </StatusBanner>
                ) : (
                  <>
                    <StatusBanner tone="warning" title={copy(`尚有 ${completeness?.missing?.length ?? 0} 项未满足提交条件`, `${completeness?.missing?.length ?? 0} requirement(s) still missing`)}>
                      {copy("检查员需在仓库执行台补齐以下项目后方可提交至 QA 复核：", "Inspectors must complete the following items on the warehouse bench before submitting to QA:")}
                    </StatusBanner>
                    <ul style={{ paddingLeft: 18, margin: "8px 0 0", fontSize: 13 }}>
                      {(completeness?.missing ?? []).map((m: Row, idx: number) => (
                        <li key={idx} style={{ marginBottom: 4 }}>
                          <strong>{m.sample_id} · {m.label}</strong>：{m.hint}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </Panel>

              <Panel title={`${copy("同订单关联报告版本", "Order Report Versions")} (${reports.length})`}>
                <Table
                  headers={[copy("版本", "Version"), copy("状态", "State"), copy("复核人", "Reviewer"), copy("操作", "Action")]}
                  rows={reports.map(r => [
                    `v${r.version}`,
                    <BizTag key="st" dict={REPORT_STATE_ZH} value={r.state} />,
                    r.reviewed_by_name ?? copy("待复核", "Pending QA"),
                    <Link key="go" className="button sm nowrap" href={`/wh/review/${r.version_id}`}>{copy("打开报告 →", "Open report →")}</Link>,
                  ])}
                  empty={copy("订单内全部质检任务提交后生成报告版本。", "Report versions are created once all tasks in the order are submitted.")}
                />
              </Panel>

              <Panel title={`${copy("同订单全部质检任务", "All Order QC Tasks")} (${(data.sibling_tasks ?? []).length})`}>
                <Table
                  headers={[copy("任务", "Task"), copy("实物", "Item"), copy("状态", "State")]}
                  rows={(data.sibling_tasks ?? []).map((st: Row) => [
                    st.id === id ? <strong key="id" className="code">{copy("当前任务", "Current")}</strong> : <Link key="id" className="code" href={`/admin/inspections/tasks/${st.id}`}>TSK-{st.id.slice(0, 8).toUpperCase()}</Link>,
                    <span key="it" className="code">{st.item_code ?? (st.position ? `#${st.position}` : copy("对比组", "Group"))}</span>,
                    <BizTag key="s" dict={TASK_STATE_ZH} value={st.state} />,
                  ])}
                />
              </Panel>
            </div>
          </div>
        </>
      )}

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}

export function AdminDispositionsWorkbench({
  reloadDesk,
  actor,
}: {
  deskData?: Row;
  reloadDesk: () => void;
  actor?: Row;
  terms?: Row[];
}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [tab, setTab] = useState<"dispatch" | "manual_quotes" | "disposals">("dispatch");
  const overview = useLoad("/staff/admin/dispositions-overview");
  const disposals = useLoad("/staff/disposals");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);

  const batches: Row[] = overview.data?.batches ?? [];
  const storageReqs: Row[] = overview.data?.storage_requests ?? [];
  const manualQuotes: Row[] = overview.data?.manual_quotes ?? [];
  const d = disposals.data;
  const prodEnabled = Boolean(d?.production_execution_switch?.enabled);
  const canOpenDispatch = Boolean(actor?.roles?.some((r: string) => ["warehouse_admin", "super_admin"].includes(r)));
  const candidates: Row[] = d?.candidate_items ?? [];
  const activeCaseItemIds = new Set<string>(
    (d?.cases ?? []).filter((c: Row) => c.state !== "cancelled").flatMap((c: Row) => c.item_ids ?? [])
  );
  const firstSelected = candidates.find(c => selectedIds.includes(c.id));
  const lockedOrgKey = firstSelected ? (firstSelected.org_id ?? "__unassigned__") : null;

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("处置发运、人工询价与特殊处置台", "Dispositions, Manual Quotes & Special Disposals")}</h1>
          <p className="muted">{copy("按业务职责严格拆分三类工作流：正常检后发运/留存批次监控、非标质检人工报价核定，以及逾期/违禁件双人审批特殊处置。", "Separated workflows across post-QC dispatch/storage monitoring, legacy manual quote review, and dual-approval special disposal cases.")}</p>
        </div>
        <div className="head-actions">
          {canOpenDispatch && <Link className="button sm" href="/wh/dispatch">{copy("仓库称重打包出库队列", "Warehouse dispatch queue")}</Link>}
          <button type="button" className="button sm" onClick={() => { overview.reload(); disposals.reload(); reloadDesk(); }}>{copy("刷新数据", "Refresh")}</button>
        </div>
      </div>

      <AdminTabs
        active={tab}
        onChange={next => setTab(next as "dispatch" | "manual_quotes" | "disposals")}
        tabs={[
          { id: "dispatch", label: copy("正常发运与保管处置监控", "Dispatch & storage monitoring"), count: batches.length + storageReqs.length },
          { id: "manual_quotes", label: copy("历史人工询价", "Historical manual quotes"), count: manualQuotes.length },
          { id: "disposals", label: copy("逾期/违禁双人审批处置", "Dual-approval disposals"), count: (d?.cases ?? []).length },
        ]}
      />

      {tab === "dispatch" && (
        <>
          {overview.error && <ErrorBlock error={overview.error} />}
          <Panel title={`${copy("客户检后发运与退货批次监控", "Customer Dispatch & Seller Return Batches")} (${batches.length})`} subtitle={copy("展示全部转寄集运仓、国内快递或退回卖家的出库批次、关联订单、报价支付状态与物流单号。", "Shows outbound forwarder, domestic shipping, and seller return batches with order links, quote/payment state, and tracking.")}>
            <Table
              headers={[
                copy("出库批次", "Batch"),
                copy("客户", "Customer"),
                copy("处置方式", "Action"),
                copy("含实物与原订单", "Items & orders"),
                copy("报价与付款", "Quote & payment"),
                copy("状态", "State"),
                copy("出库运单", "Waybills"),
                copy("仓库工作台", "Warehouse"),
              ]}
              rows={batches.map(b => {
                const items: Row[] = b.items ?? [];
                const ships: Row[] = b.shipments ?? [];
                const freightNote = b.freight_status === "review_required"
                  ? copy("需财务核对", "Finance review required")
                  : b.paid
                    ? copy("运费已结清", "Freight paid")
                    : b.quote_id
                      ? copy(`截止 ${stamp(b.expires_at, true)}`, `Expires ${stamp(b.expires_at, true)}`)
                      : copy("尚未报价", "Unquoted");
                return [
                  <Link key="id" className="code nowrap" href={`/admin/dispositions/${b.id}`}>{copy("出库批次", "Batch")} #{String(b.id).slice(0, 8)}</Link>,
                  <span key="c" className="code nowrap">{b.receiving_code ?? "—"}</span>,
                  dispositionActionLabel(b.action, locale),
                  <div key="it" className="cell-stack">
                    <span>{copy(`${items.length} 件实物`, `${items.length} item(s)`)}</span>
                    <small>{[...new Set(items.map(i => i.order_no).filter(Boolean))].join(", ") || "—"}</small>
                  </div>,
                  b.financial_restricted
                    ? <span key="f" className="muted">{copy("仅财务/超管可见", "Finance / admin only")}</span>
                    : (
                      <div key="f" className="cell-stack">
                        <span>{b.amount_cents != null ? <Money cents={b.amount_cents} align="left" /> : copy("待称重计价", "Awaiting weighing")}</span>
                        <small>{freightNote}</small>
                      </div>
                    ),
                  <BizTag key="st" dict={BATCH_STATE_ZH} value={b.state} />,
                  <div key="sh" className="cell-stack">
                    {ships.length > 0
                      ? ships.map(sh => sh.tracking_norm ? <CodeButton key={sh.id} code={sh.tracking_norm} onClick={() => setDrawer({ kind: "tracking", ref: sh.tracking_norm })} /> : <span key={sh.id}>{copy("已打包待填单", "Packed, waybill pending")}</span>)
                      : <span className="muted">{copy("未打包", "Not packed")}</span>}
                  </div>,
                  canOpenDispatch
                    ? <Link key="go" className="button sm nowrap" href={`/wh/dispatch/${b.id}`}>{copy("打开出库详情 →", "Open dispatch →")}</Link>
                    : <span key="go" className="muted small">{copy("仓库出库权限受限", "Dispatch role required")}</span>,
                ];
              })}
              empty={copy("暂无客户提交的发运或退回卖家批次。", "No customer dispatch or return batches yet.")}
            />
          </Panel>

          <Panel title={`${copy("延长保管申请与付费记录", "Extended Storage Requests & Payments")} (${storageReqs.length})`}>
            <Table
              headers={[
                copy("实物编码", "Item code"),
                copy("客户码", "Customer code"),
                copy("申请状态", "Request state"),
                copy("申请延长期限", "Requested extension"),
                copy("保管报价", "Storage quote"),
                copy("支付状态", "Payment"),
                copy("当前保管到期", "Storage until"),
              ]}
              rows={storageReqs.map(sr => [
                <CodeButton key="it" code={sr.item_code} onClick={() => setDrawer({ kind: "item", ref: sr.item_code })} />,
                <span key="c" className="code">{sr.receiving_code ?? "—"}</span>,
                <Tag key="st">{sr.state}</Tag>,
                sr.return_info?.days ? copy(`${sr.return_info.days} 天`, `${sr.return_info.days} days`) : "—",
                sr.financial_restricted ? copy("金额受限", "Restricted") : sr.amount_cents != null ? <Money key="a" cents={sr.amount_cents} /> : copy("待报价", "Pending quote"),
                sr.paid ? <Tag key="p" tone="green">{copy("已付款延展", "Paid & extended")}</Tag> : <Tag key="p" tone="yellow">{copy("待确认/付款", "Pending payment")}</Tag>,
                stamp(sr.storage_until, true),
              ])}
              empty={copy("暂无客户提交的延期仓储处置请求。", "No extended storage requests submitted.")}
            />
          </Panel>
        </>
      )}

      {tab === "manual_quotes" && (
        <Panel title={`${copy("历史人工询价", "Historical Manual Quotes")} (${manualQuotes.length})`} subtitle={copy("仅供核对原委托、已报金额和历史范围。新询价必须独立审批，原单不重复收费。", "Read-only reference for original order scope and amounts. New inquiries must go through structured independent quote review.")}>
          {actor?.roles?.some((role:string)=>["super_admin","reviewer"].includes(role)) &&
            <Link className="button primary sm" href="/admin/inquiries">{copy("进入咨询与结构化报价", "Open inquiries & structured quotes")}</Link>}
          {manualQuotes.length === 0 ? (
            <EmptyState title={copy("没有历史询价", "No historical inquiries")} description={copy("新询价、审批及转单进度请在咨询与报价工作台查看。", "Manage new inquiries, approvals, and claim conversions in the Inquiries desk.")} />
          ) : (
            manualQuotes.map(q => (
              <div className="card" key={q.id} style={{ marginBottom: 14 }}>
                <div className="row between flexwrap" style={{ marginBottom: 10 }}>
                  <div className="actions">
                    <Link className="code" href={`/admin/orders/${q.public_no}`}><strong>{q.public_no}</strong></Link>
                    {q.receiving_code && <Link className="code" href={`/admin/customers/${q.customer_user_id}`}>{q.receiving_code}</Link>}
                    <Tag tone={q.state === "offered" ? "blue" : "yellow"}>{q.state === "offered" ? copy("历史已报价", "Legacy quoted") : copy("历史询价", "Legacy inquiry")}</Tag>
                    <small className="muted">{copy("客户：", "Customer: ")}{q.customer_email ?? "—"} · {copy("截止：", "Due: ")}{stamp(q.due_at, true)}</small>
                  </div>
                  <Link className="button sm" href={`/admin/orders/${q.public_no}`}>{copy("打开订单完整信息 →", "Open order detail →")}</Link>
                </div>
                <p className="muted" style={{ marginBottom: 8 }}><strong>{copy("询价依据与范围说明：", "Basis & scope: ")}</strong>{q.reason}</p>
                <div className="actions" style={{ marginBottom: 10 }}>
                  {(q.lines ?? []).map((line: Row) => (
                    <Tag key={line.id} tone="outline">{line.title} × {copy(`${line.quantity} 件 (${line.sku_count} SKU 组)`, `${line.quantity} pcs (${line.sku_count} SKU group(s))`)}</Tag>
                  ))}
                  {q.offered_amount_cents != null && (
                    <Tag tone="green">{copy("原报价", "Original quote")} <Money cents={q.offered_amount_cents} align="left" /> · {copy("有效至", "Valid until")} {stamp(q.offered_expires_at, true)}</Tag>
                  )}
                </div>
                {q.assignee_name && <p className="small muted">{copy("原经办人：", "Original handler: ")}{q.assignee_name}</p>}
              </div>
            ))
          )}
        </Panel>
      )}

      {tab === "disposals" && (
        <>
          {disposals.error && <ErrorBlock error={disposals.error} />}
          {d && (
            <>
              <div className="row between flexwrap" style={{ marginBottom: 14, padding: "12px 16px", background: "#fff", border: "1px solid var(--border)", borderRadius: 10 }}>
                <div>
                  <strong>{copy("生产物理处置执行门禁：", "Production physical disposal execution gate: ")}</strong>
                  <Tag tone={prodEnabled ? "green" : "yellow"}>{prodEnabled ? copy("已开启物理处置执行", "Execution enabled") : copy("默认关闭（仅预演立项与审批）", "Disabled by default (approval & rehearsal only)")}</Tag>
                  <span className="muted"> · {copy(`逾期在库 ${d.overdue_items.length} 件 · 违禁隔离 ${d.restricted_items.length} 件`, `${d.overdue_items.length} overdue · ${d.restricted_items.length} quarantined`)}</span>
                </div>
                <button type="button" className="button sm" onClick={() => setSwitchOpen(true)}>
                  {prodEnabled ? copy("关闭生产处置执行开关", "Disable disposal execution") : copy("开启生产处置执行开关", "Enable disposal execution")}
                </button>
              </div>

              <Panel title={`${copy("01 / 特殊处置审批单队列", "01 / Special Disposal Approval Queue")} (${(d.cases ?? []).length})`} subtitle={copy("每张处置单须经独立复核人审批，且点击进入完整审批详情台核验清单快照（list_hash）、通知取证与现场销毁证据。", "Each disposal case requires independent SoD approval and detail verification of list_hash, notice proof, and execution evidence.")}>
                <Table
                  headers={[
                    copy("处置单号", "Case"),
                    copy("客户码", "Customer"),
                    copy("审批状态", "Approval state"),
                    copy("涉及实物", "Items"),
                    copy("清单摘要哈希", "List hash"),
                    copy("条款版本", "Legal basis"),
                    copy("申请人 / 审批人", "Requester / approver"),
                    copy("详细审批", "Review detail"),
                  ]}
                  rows={(d.cases ?? []).map((c: Row) => {
                    const auth = c.authorization_snapshot ?? {};
                    const pol = c.policy_snapshot ?? {};
                    const codes: string[] = c.item_codes ?? [];
                    return [
                      <Link key="id" href={`/admin/disposals/${c.id}`}><strong className="code">DSP-{String(c.id).replace(/-/g, "").slice(0, 8).toUpperCase()}</strong></Link>,
                      <span key="rc" className="code">{c.receiving_code ?? copy("未归属组织", "Unassigned org")}</span>,
                      <BizTag key="st" dict={DISPOSAL_STATE_ZH} value={c.state} />,
                      <div key="it" className="actions">
                        <span>{copy(`${codes.length || (c.item_ids ?? []).length} 件`, `${codes.length || (c.item_ids ?? []).length} pc(s)`)}</span>
                        {codes.slice(0, 3).map(cd => <CodeButton key={cd} code={cd} onClick={() => setDrawer({ kind: "item", ref: cd })} />)}
                      </div>,
                      <code key="hash" className="code">{(auth.list_hash ?? pol.list_hash ?? "").slice(0, 12)}</code>,
                      pol.legal_basis_version ?? pol.legal_basis ?? "TOS-2026-V2",
                      <span>{c.approved_by ? copy("已完成独立审批", "Independently approved") : copy("待独立审批", "Pending approval")}</span>,
                      <Link key="go" className="button sm primary nowrap" href={`/admin/disposals/${c.id}`}>{copy("进入审批详情 →", "Open case →")}</Link>,
                    ];
                  })}
                  empty={copy("暂无逾期或违禁隔离特殊处置单。", "No overdue or quarantined disposal cases.")}
                />
              </Panel>

              <Panel title={copy(`02 / 勾选逾期或隔离在库实物立项 (已选 ${selectedIds.length} 件)`, `02 / Select Overdue or Quarantined Items (${selectedIds.length} selected)`)}>
                <Table
                  headers={[
                    copy("选择", "Select"),
                    copy("实物编码", "Item code"),
                    copy("来源包裹 / 客户", "Source parcel / customer"),
                    copy("触发规则与保管截止", "Rule & storage cutoff"),
                    copy("当前库位", "Location"),
                  ]}
                  rows={candidates.map((it: Row) => {
                    const inCase = activeCaseItemIds.has(it.id);
                    const itemOrgKey = it.org_id ?? "__unassigned__";
                    const orgMismatch = Boolean(lockedOrgKey && lockedOrgKey !== itemOrgKey && !selectedIds.includes(it.id));
                    const checkTitle = inCase
                      ? copy("已在处置单中", "Already in a disposal case")
                      : orgMismatch
                        ? copy("同一处置单仅限同一客户组织实物", "All items in one case must belong to the same customer")
                        : copy("选择该实物", "Select item");
                    return [
                      <input
                        key={it.id}
                        type="checkbox"
                        checked={selectedIds.includes(it.id)}
                        disabled={inCase || orgMismatch}
                        title={checkTitle}
                        onChange={() => setSelectedIds(prev => prev.includes(it.id) ? prev.filter(x => x !== it.id) : [...prev, it.id])}
                      />,
                      <CodeButton key="code" code={it.code} onClick={() => setDrawer({ kind: "item", ref: it.code })} />,
                      <div key="pkg" className="cell-stack">
                        {it.package_code ? <CodeButton code={it.package_code} onClick={() => setDrawer({ kind: "package", ref: it.package_code })} /> : "—"}
                        <small>{it.receiving_code ?? copy("未绑定客户", "Unassigned customer")}</small>
                      </div>,
                      <div key="due" className="cell-stack">
                        <div className="actions">
                          {it.quarantined && <Tag tone="red">{copy("违禁隔离件", "Quarantined")}</Tag>}
                          {it.overdue && <Tag tone="yellow">{copy("保管逾期", "Overdue storage")}</Tag>}
                          {inCase && <Tag tone="outline">{copy("已立项", "In case")}</Tag>}
                        </div>
                        <small>{copy("免费保管截止：", "Storage cutoff: ")}{stamp(it.storage_until, true)}</small>
                      </div>,
                      it.location_code ?? "—",
                    ];
                  })}
                  empty={copy("当前仓库中无保管逾期或违禁隔离的待处置实物。", "No overdue or quarantined items pending disposal.")}
                />
                {selectedIds.length > 0 && (
                  <Form label={copy(`为已选 ${selectedIds.length} 件实物创建特殊处置审批单`, `Create disposal case for ${selectedIds.length} item(s)`)} run={async f => {
                    await request("/staff/disposals", "POST", {
                      ...(firstSelected?.org_id ? { org_id: firstSelected.org_id } : {}),
                      item_ids: selectedIds,
                      reason: text(f, "reason"),
                      legal_basis_version: text(f, "legal_basis_version") || "TOS-2026-V2",
                      customer_authorized: checked(f, "customer_authorized"),
                    });
                    setSelectedIds([]);
                    disposals.reload();
                  }}>
                    <div className="fields">
                      <Field label={copy("适用协议条款版本号", "Legal terms version")} name="legal_basis_version" value="TOS-2026-V2" required={false} />
                      <Field label={copy("立项理由与客户通知取证说明", "Reason & customer notice evidence")} name="reason" />
                    </div>
                    <label className="check"><input type="checkbox" name="customer_authorized" /> {copy("已确认客户书面弃货授权或届满催告留证完备", "Customer written abandonment or final notice proof verified")}</label>
                  </Form>
                )}
              </Panel>
            </>
          )}

          <ModalDrawer
            open={switchOpen}
            onClose={() => setSwitchOpen(false)}
            centered
            title={prodEnabled ? copy("关闭生产处置执行门禁", "Disable Disposal Execution Gate") : copy("开启生产处置执行门禁", "Enable Disposal Execution Gate")}
            subtitle={copy("物理销毁/变卖属于不可逆高危操作，须核验正式协议条款版本与审计原因。", "Physical destruction/liquidation is irreversible and requires legal terms verification and audit reason.")}
          >
            <Form label={prodEnabled ? copy("确认关闭执行开关", "Confirm disable") : copy("确认开启执行开关", "Confirm enable")} run={async f => {
              await request("/staff/admin/disposal-execution-switch", "POST", {
                enabled: !prodEnabled,
                legal_basis_version: text(f, "legal_basis_version") || "TOS-2026-V2",
                reason: text(f, "reason"),
              });
              setSwitchOpen(false);
              disposals.reload();
            }}>
              <Field label={copy("正式条款版本号", "Terms version")} name="legal_basis_version" value="TOS-2026-V2" />
              <Field label={copy("审计原因", "Audit reason")} name="reason" value={prodEnabled ? copy("临时关闭生产物理处置执行开关", "Temporarily disable physical disposal execution") : copy("法务条款与通知留证已就绪，开启物理处置执行", "Legal terms & notice evidence ready; enable disposal execution")} />
            </Form>
          </ModalDrawer>
        </>
      )}

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}

export function AdminDispositionReview({id,actor}:{id:string;actor?:Row}) {
  const {locale}=useLocale();
  const l=(zh:string,en:string)=>locale==="zh-CN"?zh:en;
  const {data,error,reload}=useLoad(`/staff/admin/dispositions/${id}`);
  if(error)return <section className="panel"><ErrorBlock error={error}/><Link href="/admin/dispositions">{l("返回处置监控","Back to dispositions")}</Link></section>;
  if(!data)return <p role="status">{l("正在读取指定处置记录…","Loading this disposition…")}</p>;
  if(data.kind==="special_case")return <AdminDisposalDetail id={data.id} actor={actor}/>;
  const b=data.batch;
  if(!b)return null;
  const fundingLabel = b.freight_status==="settled"
    ? l("运费已结清或获免单授权；交接以仓库状态为准","Freight settled or free authorization recorded; see warehouse status for handover")
    : b.freight_status==="review_required" ? l("退款或争议，需财务核对","Refund or dispute; finance review required")
      : b.freight_status==="unquoted" ? l("有效报价未签发","No active quote") : l("运费或打包应收尚未齐清","Freight or packing receivables are not fully settled");
  const canRelease=hasStaffAccess(actor?.roles??[],staffAccess.dispatch);
  return <>
    <div className="page-head row">
      <div><Link href="/admin/dispositions">{l("返回处置监控","Back to dispositions")}</Link>
        <h1>{l("发运处置详情","Shipment disposition")} · {b.receiving_code??l("无关联收件码","No receiving code")}</h1>
        <p>{dispositionActionLabel(b.action,locale)} · {locale==="zh-CN"?BATCH_STATE_ZH[b.state]?.label??b.state:BATCH_STATE_ZH[b.state]?.labelEn??b.state.replaceAll("_"," ")}</p>
      </div>
      <div className="actions"><button type="button" className="button sm" onClick={reload}>{l("刷新结果","Refresh")}</button>
        {canRelease&&<Link className="button sm" href={`/wh/dispatch/${b.id}`}>{l("打开授权仓库操作","Open warehouse operations")}</Link>}
      </div>
    </div>
    <Panel title={l("报价与付款授权","Quote and payment authorization")}>
      <p>{b.quote_id?l(`报价版本 v${b.quote_revision}`,`Quote version v${b.quote_revision}`):l("尚未签发运费报价","No freight quote issued")}</p>
      <p>{fundingLabel}</p>
      {!b.financial_restricted&&b.funding_lines?.length>0&&<Table
        headers={[l("应收用途","Receivable"),l("状态","State"),l("金额","Amount")]}
        rows={b.funding_lines.map((f:Row)=>[f.purpose,f.state,`${f.currency} ${(Number(f.amount_cents)/100).toFixed(2)}`])}/>}
      <p>{b.financial_restricted?l("金额仅财务与授权主管可见","Amounts are restricted to finance and the owner"):b.amount_cents==null?"—":<Money cents={b.amount_cents}/>}</p>
    </Panel>
    <Panel title={l("关联的实物和委托","Items and source orders")}>
      <Table headers={[l("样品","Sample"),l("原委托","Order"),l("处置状态","Disposition"),l("离开本批次","Released from batch")]} rows={(data.items??[]).map((i:Row)=>[
        i.code,i.public_no?<Link href={`/admin/orders/${i.public_no}`}>{i.public_no}</Link>:"—",i.state,i.released_at?stamp(i.released_at):"—",
      ])} empty={l("没有可读的关联实物","No related items")}/>
    </Panel>
    <Panel title={l("交接结果","Carrier handover")}>
      <Table headers={[l("承运商","Carrier"),l("运单","Waybill"),l("状态","State"),l("交接时间","Handover time")]} rows={(data.shipments??[]).map((sh:Row)=>[
        sh.carrier_code??"—",sh.tracking_norm??"—",sh.state,sh.shipped_at?stamp(sh.shipped_at):"—",
      ])} empty={l("尚未生成发运记录","No shipment recorded")}/>
    </Panel>
  </>;
}

export function AdminDisposalDetail({ id, actor }: { id: string; actor?: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const { data, error, reload } = useLoad(`/staff/admin/disposals/${id}`);
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);
  const [notice, setNotice] = useState("");
  const dc = data?.case;
  const auth = dc?.authorization_snapshot ?? {};
  const pol = dc?.policy_snapshot ?? {};
  const listHash = auth.list_hash ?? pol.list_hash ?? "";
  const execMediaIds: string[] = dc?.execution_evidence?.media_ids ?? [];

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/dispositions">{copy("← 返回处置与报价工作台", "← Back to dispositions")}</Link>
          <h1 style={{ marginTop: 6 }}>{copy("特殊处置单详情", "Special Disposal Case")} · <span className="code">{dc?.display_ref ?? `#${id.slice(0, 8)}`}</span></h1>
          {dc && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={DISPOSAL_STATE_ZH} value={dc.state} />
              <Tag tone={dc.production_execution_enabled ? "green" : "yellow"}>
                {dc.production_execution_enabled ? copy("生产物理处置开关：已开启", "Physical execution gate: ON") : copy("生产物理处置开关：关闭", "Physical execution gate: OFF")}
              </Tag>
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{copy("刷新处置单", "Refresh case")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在加载处置单详情与快照…", "Loading disposal case and snapshot…")}</p>}

      {data && dc && (
        <>
          {notice && <StatusBanner tone="success" title={copy("处置状态更新", "Disposal status updated")}>{notice}</StatusBanner>}

          <div className="admin-split-detail">
            <div className="admin-detail-main">
              <Panel title={copy("立项规则依据、客户归属与不可变清单快照", "Legal Basis, Customer Binding & Immutable List Snapshot")}>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item"><dt>{copy("处置单 UUID", "Case UUID")}</dt><dd><CopyId value={dc.id} /></dd></div>
                  <div className="admin-kv-item"><dt>{copy("所属客户", "Customer")}</dt><dd>{data.customer?.user_id ? <Link className="code" href={`/admin/customers/${data.customer.user_id}`}>{data.customer.receiving_code} ({data.customer.email})</Link> : copy("未绑定客户/无主品", "Unbound customer / unclaimed")}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("适用协议条款版本", "Terms version")}</dt><dd>{pol.legal_basis_version ?? pol.legal_basis ?? "TOS-2026-V2"}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("清单快照哈希 (list_hash)", "List snapshot hash (list_hash)")}</dt><dd><CopyId value={listHash} /></dd></div>
                  <div className="admin-kv-item"><dt>{copy("立项发起人", "Requested by")}</dt><dd>{dc.requested_by_name ?? dc.requested_by}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("独立审批人", "Independent approver")}</dt><dd>{dc.approved_by_name ?? copy("待独立审批", "Pending approval")}</dd></div>
                  <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}><dt>{copy("立项说明与客户催告依据", "Reason & notice basis")}</dt><dd>{pol.reason ?? auth.reason ?? "—"}</dd></div>
                </dl>
              </Panel>

              <Panel title={`${copy("涉及在库/隔离实物清单", "Linked Items in Custody / Quarantine")} (${(data.items ?? []).length})`}>
                <Table
                  headers={[
                    copy("实物编号", "Item code"),
                    copy("关联订单", "Order"),
                    copy("来源包裹 / 运单", "Source parcel / waybill"),
                    copy("当前库位", "Location"),
                    copy("保管与核身状态", "Custody & ID state"),
                    copy("保管到期", "Storage until"),
                  ]}
                  rows={(data.items ?? []).map((it: Row) => [
                    <CodeButton key="c" code={it.code} onClick={() => setDrawer({ kind: "item", ref: it.code })} />,
                    it.order_no ? <Link key="o" className="code" href={`/admin/orders/${it.order_no}`}>{it.order_no}</Link> : copy("未绑单", "Unlinked"),
                    `${it.package_code}${it.tracking_norm ? ` · ${it.tracking_norm}` : ""}`,
                    it.location_code ?? copy("已出库/已处置", "Outbound / disposed"),
                    <WarehouseItemLifecycleTags key="id" item={it} compact />,
                    stamp(it.storage_until, true),
                  ])}
                />
              </Panel>

              <Panel title={copy("审批、执行证据与审计历史", "Approvals, Execution Evidence & Audit History")}>
                {execMediaIds.length > 0 && (
                  <div className="actions" style={{ marginBottom: 10 }}>
                    <MediaButton ids={execMediaIds} label={copy(`查看现场销毁/交接照片 (${execMediaIds.length})`, `View disposal / handover photos (${execMediaIds.length})`)} />
                  </div>
                )}
                {dc.execution_evidence && (
                  <div className="notice" style={{ marginBottom: 12 }}>
                    <strong>{copy("执行档案：", "Execution record: ")}</strong>{copy("方式", "Method")} {dc.execution_evidence.method} · {copy("现场见证人记录：", "Witness note: ")}{dc.execution_evidence.witness_note ?? dc.execution_evidence.execution_note ?? "—"}
                  </div>
                )}
                <Table
                  headers={[copy("时间", "Time"), copy("操作人", "Actor"), copy("动作", "Action"), copy("详情", "Details")]}
                  rows={(data.audit_events ?? []).map((a: Row) => [
                    stamp(a.at, true),
                    a.actor_name ?? copy("员工", "Staff"),
                    auditActionLabel(a.action, locale),
                    a.after?.reason ?? a.after?.method ?? "—",
                  ])}
                  empty={copy("暂无审计记录。", "No audit entries yet.")}
                />
              </Panel>
            </div>

            <div className="admin-detail-side">
              <Panel title={copy("双人审批与受控执行", "Dual Approval & Controlled Execution")} subtitle={copy("强制职责分离：立项创建人禁止自审批；物理销毁须在生产执行门禁开启后记录现场见证。", "Separation of duties: requesters cannot approve their own case; physical execution requires the production gate to be enabled with witness proof.")}>
                {dc.state === "pending_approval" && (
                  dc.can_approve_sod ? (
                    <Form label={copy("独立审批通过并锁定清单快照", "Approve & lock list snapshot")} run={async f => {
                      await request(`/staff/disposals/${dc.id}/approve`, "POST", {
                        revision: dc.revision,
                        list_hash: listHash,
                        reason: text(f, "reason"),
                      });
                      setNotice(copy("已完成独立审批通过，待授权执行归档。", "Independently approved; ready for authorized execution."));
                      reload();
                    }}>
                      <Field label={copy("独立审批意见与核验依据", "Approval note & verification basis")} name="reason" value={copy("独立复核逾期/隔离件清单与催告记录一致，批准处置", "Independently verified overdue/quarantined list and notice records; approved")} />
                    </Form>
                  ) : (
                    <StatusBanner tone="warning" title={copy("等待其他独立复核人审批", "Awaiting another independent approver")}>
                      {copy("当前账号为立项发起人或缺少审批角色权限，按双人职责分离规则不可自审。", "You are either the requester or lack approval permissions; separation of duties prevents self-approval.")}
                    </StatusBanner>
                  )
                )}

                {dc.state === "approved" && (
                  dc.production_execution_enabled ? (
                    <Form label={copy("登记完成物理处置并归档", "Record execution & close")} run={async f => {
                      const file = f.get("photo");
                      const mediaIds: string[] = [];
                      if (file instanceof File && file.size > 0) mediaIds.push(await upload(file, "attachment"));
                      await request(`/staff/disposals/${dc.id}/execute`, "POST", {
                        revision: dc.revision,
                        method: text(f, "method") || "destroy",
                        witness_note: text(f, "witness_note"),
                        execution_note: text(f, "witness_note"),
                        ...(mediaIds.length ? { media_ids: mediaIds } : {}),
                      });
                      setNotice(copy("已完成物理处置归档并同步更新实物保管状态。", "Physical disposal archived and item custody updated."));
                      reload();
                    }}>
                      <Select label={copy("物理处置方式", "Disposal method")} name="method" value="destroy" choices={[
                        { id: "destroy", label: copy("集中销毁 (destroy)", "Controlled destruction (destroy)") },
                        { id: "liquidate", label: copy("合规变卖折抵 (liquidate)", "Compliant liquidation (liquidate)") },
                        { id: "donate", label: copy("公益捐赠 (donate)", "Charitable donation (donate)") },
                      ]} />
                      <Field label={copy("双人现场见证记录", "Dual-witness record")} name="witness_note" value={copy("仓库主管与复核人现场核对清单并完成处置", "Warehouse supervisor and reviewer verified manifest on site and completed disposal")} />
                      <Field label={copy("现场处置照片（可选）", "On-site photo (optional)")} name="photo" type="file" required={false} />
                    </Form>
                  ) : (
                    <StatusBanner tone="warning" title={copy("生产执行门禁尚未开启", "Production execution gate is off")}>
                      {copy("处置单已批准，但系统级「生产处置执行门禁」当前处于关闭状态。请在「处置与报价」页签开启开关后执行。", "Case is approved, but the production disposal execution gate is currently off. Enable it under Special Disposals before executing.")}
                    </StatusBanner>
                  )
                )}

                {dc.state === "executed" && (
                  <p className="ok"><strong>{copy("该特殊处置单已执行归档完毕，无法重复执行。", "This disposal case is executed and closed.")}</strong></p>
                )}
              </Panel>
            </div>
          </div>
        </>
      )}

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}

const stocktakeZones: Record<string, [string, string]> = {
  receiving: ["收货区", "Receiving"],
  queue: ["待检区", "Inspection queue"],
  inspecting: ["检查区", "Inspecting"],
  post_inspection: ["检后区", "Post-inspection"],
  reference: ["确认样区", "Golden Sample vault"],
  unmatched: ["未认领区", "Unmatched"],
  quarantine: ["隔离区", "Quarantine"],
};

export function AdminIncidentsWorkbench({ actor }: { actor?: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [tab, setTab] = useState<"incidents" | "create" | "stocktakes">("incidents");
  const canSeeStocktakes = Boolean(!actor?.roles || actor.roles.some((r: string) => ["receiver", "warehouse_admin", "super_admin"].includes(r)));
  const canApproveStocktake = Boolean(actor?.roles?.some((r: string) => ["warehouse_admin", "super_admin"].includes(r)));
  const canCreateIncident = Boolean(!actor?.roles || actor.roles.some((r: string) => ["receiver", "warehouse_admin", "support", "super_admin"].includes(r)));
  const incidents = useLoad("/staff/incidents");
  const stocktakes = useLoad(canSeeStocktakes ? "/staff/stocktakes" : null);
  const [reviewSt, setReviewSt] = useState<Row | null>(null);
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);
  const [notice, setNotice] = useState("");

  const incRows: Row[] = incidents.data?.rows ?? [];
  const eligibleItems: Row[] = incidents.data?.eligible_items ?? [];
  const stRows: Row[] = stocktakes.data?.rows ?? [];

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("库存事故赔付调查与盘点差异复核", "Inventory Incidents & Stocktake Variance Review")}</h1>
          <p className="muted">{copy("集中追踪库内破损、缺失及质检差错事故的调查、双人赔偿审批与打款结案，同时处理盘点提交的库位/数量差异独立复核。", "Track damage, loss, and QC error investigations, dual-approval compensation & payout settlement, plus independent supervisor stocktake variance reviews.")}</p>
        </div>
        <div className="head-actions">
          {canSeeStocktakes && <Link className="button sm" href="/wh/stocktakes">{copy("仓库盘点扫码工作台", "Warehouse stocktake scanner")}</Link>}
          <button type="button" className="button sm" onClick={() => { incidents.reload(); if (canSeeStocktakes) stocktakes.reload(); }}>{copy("刷新队列", "Refresh")}</button>
        </div>
      </div>

      <AdminTabs
        active={tab}
        onChange={next => setTab(next as "incidents" | "create" | "stocktakes")}
        tabs={[
          { id: "incidents", label: copy("库内事故调查与赔付队列", "Warehouse incidents queue"), count: incRows.length },
          ...(canCreateIncident ? [{ id: "create", label: copy("登记新库存事故", "Report new incident") }] : []),
          ...(canSeeStocktakes ? [{ id: "stocktakes", label: copy("盘点差异独立复核", "Stocktake variance review"), count: stRows.filter(s => s.state === "submitted").length }] : []),
        ]}
      />

      {notice && <StatusBanner tone="success" title={copy("操作已保存", "Saved")}>{notice}</StatusBanner>}
      {incidents.error && <ErrorBlock error={incidents.error} />}
      {stocktakes.error && <ErrorBlock error={stocktakes.error} />}

      {tab === "incidents" && (
        <Panel title={`${copy("库内事故队列", "Warehouse Incidents")} (${incRows.length})`} subtitle={copy("禁止仅靠弹窗草草结案：每起事故均须进入详情工作台核验实物历程、照片证据与双人赔付审批。", "Every incident must be reviewed in the full detail desk with item custody history, photos, and dual-approval payout proof.")}>
          <Table
            headers={[
              copy("事故编号", "Incident #"),
              copy("类型", "Kind"),
              copy("关联实物", "Item"),
              copy("所属订单", "Order"),
              copy("处理状态", "State"),
              copy("退服务费 / 货值赔付", "Service refund / compensation"),
              copy("证据 / 打款水单", "Evidence / payout proof"),
              copy("详情工作台", "Detail desk"),
            ]}
            rows={incRows.map(inc => {
              const evIds: string[] = inc.evidence?.media_ids ?? [];
              const proofIds: string[] = inc.payment_proof?.proof_media_ids ?? [];
              return [
                <Link key="id" href={`/admin/incidents/${inc.id}`}><strong className="code nowrap">{inc.ticket_no}</strong></Link>,
                incidentKindLabel(inc.resolution?.kind, locale) || "—",
                <CodeButton key="it" code={inc.item_code} onClick={() => setDrawer({ kind: "item", ref: inc.item_code })} />,
                inc.order_no ? <Link key="o" className="code nowrap" href={`/admin/orders/${inc.order_no}`}>{inc.order_no}</Link> : copy("未关联订单", "Unlinked"),
                <BizTag key="st" dict={INCIDENT_STATE_ZH} value={inc.state} />,
                inc.resolution?.financial_restricted
                  ? <span key="fin" className="muted">{copy("仅财务/超管可见", "Finance / admin only")}</span>
                  : (
                    <div key="fin" className="cell-stack">
                      <span>{copy("退费", "Refund")} <Money cents={inc.resolution?.service_refund_cents ?? 0} align="left" /> · {copy("赔货", "Comp.")} <Money cents={inc.resolution?.compensation_cents ?? 0} align="left" /></span>
                      <small>{inc.payment_proof ? copy(`已打款 (${inc.payment_proof.payout_reference ?? "已核销"})`, `Paid (${inc.payment_proof.payout_reference ?? "Verified"})`) : copy("待确认/待打款", "Pending confirmation / payout")}</small>
                    </div>
                  ),
                <div key="ev" className="actions">
                  {evIds.length > 0 && <MediaButton ids={evIds} label={copy(`事故照 (${evIds.length})`, `Photos (${evIds.length})`)} />}
                  {proofIds.length > 0 && <MediaButton ids={proofIds} label={copy(`水单 (${proofIds.length})`, `Payout proof (${proofIds.length})`)} />}
                  {!evIds.length && !proofIds.length && <span className="muted">—</span>}
                </div>,
                <Link key="go" className="button sm primary nowrap" href={`/admin/incidents/${inc.id}`}>{copy("进入事故工作台 →", "Open incident →")}</Link>,
              ];
            })}
            empty={copy("当前没有库内丢失、破损或重大差错事故记录。", "No warehouse loss, damage, or inspection error incidents.")}
          />
        </Panel>
      )}

      {tab === "create" && (
        <Panel title={copy("立项登记新库内异常事故", "Report New Warehouse Incident")} subtitle={copy("登记后会自动冻结相关订单发运并生成客户可见纠纷工单。", "Filing an incident automatically freezes related order outbound dispatch and creates a customer-visible ticket.")}>
          <Form label={copy("立项登记库存事故", "Create inventory incident")} run={async f => {
            const file = f.get("evidence_photo");
            const evidenceIds: string[] = [];
            if (file instanceof File && file.size > 0) evidenceIds.push(await upload(file, "attachment"));
            const res = await request("/staff/incidents", "POST", {
              item_code: text(f, "item_code").toUpperCase(),
              kind: text(f, "kind"),
              summary_en: text(f, "summary_en"),
              ...(text(f, "internal_note") ? { internal_note: text(f, "internal_note") } : {}),
              ...(evidenceIds.length ? { evidence_ids: evidenceIds } : {}),
            });
            setNotice(copy(`已立项事故 ${res.ticket_no}，请前往详情工作台进一步调查并拟定赔偿方案。`, `Created incident ${res.ticket_no}. Open detail desk to investigate and propose resolution.`));
            incidents.reload();
            setTab("incidents");
          }}>
            <div className="fields">
              <label>
                {copy("关联实物编码（支持扫码或搜索）", "Item code (scan or search)")}
                <input name="item_code" list="admin-incident-eligible-items" placeholder={copy("例如 S-1001", "e.g. S-1001")} required />
              </label>
              <datalist id="admin-incident-eligible-items">
                {eligibleItems.map(it => <option key={it.id} value={it.code}>{`${it.receiving_code ?? "—"} · ${it.order_no ?? copy("未委托", "Unlinked")} · ${it.custody_state}`}</option>)}
              </datalist>
              <Select label={copy("事故类型", "Incident kind")} name="kind" choices={[
                { id: "loss", label: copy("库内缺失 (loss)", "Warehouse loss (loss)") },
                { id: "damage", label: copy("库内物理破损 (damage)", "Physical damage (damage)") },
                { id: "wrong_inspection", label: copy("质检重大差错 (wrong_inspection)", "Major QC error (wrong_inspection)") },
              ]} />
            </div>
            <Field label={copy("对客英文说明与客观事实摘要 (English)", "Customer-facing English summary")} name="summary_en" />
            <Field label={copy("内部交接调查备注（仅员工可见，可选）", "Internal investigation note (staff-only, optional)")} name="internal_note" required={false} />
            <Field label={copy("现场破损/异常照片证据（强烈建议上传）", "On-site damage/issue photo evidence (recommended)")} name="evidence_photo" type="file" required={false} />
          </Form>
        </Panel>
      )}

      {tab === "stocktakes" && canSeeStocktakes && (
        <Panel title={`${copy("盘点差异独立复核队列", "Stocktake Variance Review Queue")} (${stRows.length})`} subtitle={copy("明确区分原始发现差异、已批准调整与当前冻结调查项；缺失调账后实物仍冻结于库内事故流，严禁直接洗白。", "Distinguishes original variances, approved adjustments, and frozen missing items remaining in incident workflows.")}>
          <Table
            headers={[
              copy("盘点编号", "Stocktake"),
              copy("盘点范围", "Scope"),
              copy("状态", "State"),
              copy("总数 / 原差异 / 已调账 / 待决", "Total / orig. var / adjusted / open"),
              copy("快照与审批人", "Snapshot & approver"),
              copy("独立主管复核", "Supervisor review"),
            ]}
            rows={stRows.map(st => {
              const items: Row[] = st.items ?? [];
              const origDisc = st.original_discrepancy_count ?? items.filter(i => i.state === "investigating" || i.state === "adjusted" || Boolean(i.adjustment_id)).length;
              const adjCount = st.approved_adjustment_count ?? items.filter(i => i.state === "adjusted" || Boolean(i.approved_by)).length;
              const openDisc = items.filter(i => i.state === "investigating" || i.state === "recount_required").length;
              const isSelf = Boolean(actor?.id && (st.operator_id === actor.id || items.some(i => i.requested_by === actor.id)));
              const zoneTuple = st.scope?.zone ? stocktakeZones[st.scope.zone] : undefined;
              const zoneDisplay = st.scope?.zone
                ? copy(`仓区：${zoneTuple ? zoneTuple[0] : st.scope.zone}`, `Zone: ${zoneTuple ? zoneTuple[1] : st.scope.zone}`)
                : copy("全仓范围", "Full warehouse");
              return [
                <strong key="id" className="code">#{String(st.id).slice(0, 8)}</strong>,
                zoneDisplay,
                <BizTag key="st" dict={STOCKTAKE_STATE_ZH} value={st.state} />,
                copy(`${items.length} 件 · 原始差异 ${origDisc} · 已调账 ${adjCount} · 待决 ${openDisc}`, `${items.length} pcs · ${origDisc} orig · ${adjCount} adj · ${openDisc} open`),
                <div key="tm" className="cell-stack">
                  <span>{stamp(st.snapshot_at, true)}</span>
                  <small className="muted">{copy("发起", "By")} {st.operator_name ?? "—"}{st.approved_by_name ? ` / ${copy("批", "Appr.")} ${st.approved_by_name}` : ""}</small>
                </div>,
                st.state === "submitted"
                  ? (canApproveStocktake && !isSelf
                    ? <button key="act" type="button" className="button sm primary" onClick={() => setReviewSt(st)}>{copy(`复核差异 (${openDisc})`, `Review (${openDisc})`)}</button>
                    : <span key="act" className="muted small">{isSelf ? copy("发起人不可自审", "Cannot self-approve") : copy("仅主管/超管可批", "Supervisor/admin only")}</span>)
                  : copy("已结案 / 作业中", "Closed / in progress"),
              ];
            })}
            empty={copy("暂无仓库盘点记录。", "No warehouse stocktake records.")}
          />
        </Panel>
      )}

      <ModalDrawer
        open={Boolean(reviewSt)}
        onClose={() => setReviewSt(null)}
        wide
        title={reviewSt ? `${copy("复核盘点差异", "Review Stocktake Variances")} · #${String(reviewSt.id).slice(0, 8)}` : ""}
        subtitle={copy("核对以下全部盘点差异实物及调整前后位置后，决定批准库存调整或退回现场重新盘点（禁止创建人自审）。", "Verify all variance items and expected vs. actual locations before approving adjustment or requesting recount (no self-approval).")}
      >
        {reviewSt && (
          <>
            <Panel title={copy("待复核差异实物清单", "Variance Items")}>
              <Table
                headers={[
                  copy("实物码", "Item"),
                  copy("订单 / 客户", "Order / customer"),
                  copy("原快照库位", "Snapshot loc."),
                  copy("实盘库位 / 拟调整", "Actual / proposed"),
                  copy("差异说明", "Notes"),
                ]}
                rows={(reviewSt.items ?? []).filter((i: Row) => i.state === "investigating" || i.adjustment_id).map((i: Row) => [
                  <CodeButton key={i.id} code={i.item_code} onClick={() => setDrawer({ kind: "item", ref: i.item_code })} />,
                  <div key="o" className="cell-stack"><span>{i.receiving_code ?? "—"}</span>{i.order_no && <small className="code">{i.order_no}</small>}</div>,
                  <span key="ex" className="code">{i.expected_location_code ?? "—"}</span>,
                  <span key="ac" className="code">{i.actual_location_code ?? copy("确认缺失（入事故冻结）", "Confirmed missing (frozen to incident)")}</span>,
                  i.adjustment_reason || "—",
                ])}
                empty={copy("无差异条目。", "No variance rows.")}
              />
            </Panel>
            <Form label={copy("提交复核决定", "Submit review decision")} run={async f => {
              await request(`/staff/stocktakes/${reviewSt.id}/approve`, "POST", {
                decision: text(f, "decision"),
                reason: text(f, "reason"),
              });
              setReviewSt(null);
              setNotice(copy("已提交盘点差异独立复核结论。", "Stocktake review decision recorded."));
              stocktakes.reload();
            }}>
              <Select label={copy("复核决定", "Decision")} name="decision" value="approve" choices={[
                { id: "approve", label: copy("批准差异调账并结案 (approve)", "Approve adjustment & close (approve)") },
                { id: "recount", label: copy("退回要求现场重新复盘 (recount)", "Return for recount (recount)") },
              ]} />
              <Field label={copy("复核核验依据", "Verification basis")} name="reason" value={copy("主管核对监控与库位记录后确认盘点结果", "Supervisor verified CCTV and location history")} />
            </Form>
          </>
        )}
      </ModalDrawer>

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}

export function AdminIncidentDetail({ id, actor }: { id: string; actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const { data, error, reload } = useLoad(`/staff/admin/incidents/${id}`);
  const [srvUsd, setSrvUsd] = useState("0.00");
  const [compUsd, setCompUsd] = useState("20.00");
  const [notice, setNotice] = useState("");
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);

  const inc = data?.incident;
  const cust = data?.customer;
  const item = data?.item;
  const res = inc?.resolution ?? {};
  const canFinance = hasStaffAccess(actor.roles ?? [], ["finance", "super_admin"]);
  const canPropose = hasStaffAccess(actor.roles ?? [], ["warehouse_admin", "support", "finance", "super_admin"]);

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/incidents">{copy("← 返回库存事故列表", "← Back to warehouse incidents")}</Link>
          <h1 style={{ marginTop: 6 }}>{copy("事故调查与赔偿工作台", "Incident Investigation & Compensation")} · <span className="code">{inc?.ticket_no ?? `#${id.slice(0, 8)}`}</span></h1>
          {inc && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={INCIDENT_STATE_ZH} value={inc.state} />
              <Tag tone="outline">{incidentKindLabel(res.kind, locale) || copy("库内事故", "Warehouse incident")}</Tag>
              {inc.ticket_id && <Link className="button sm" href={`/admin/tickets/${inc.ticket_id}`}>{copy("查看客户纠纷工单", "View customer ticket")} {inc.ticket_no}</Link>}
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{copy("刷新事故全貌", "Refresh")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在加载事故调查档案与赔偿核验上下文…", "Loading incident investigation record and compensation context…")}</p>}

      {data && inc && (
        <>
          {notice && <StatusBanner tone="success" title={copy("事故处理推进", "Incident updated")}>{notice}</StatusBanner>}

          <div className="admin-split-detail">
            <div className="admin-detail-main">
              <Panel title={copy("1. 关联客户、订单、包裹及实物档案", "1. Customer, Order, Parcel & Item Records")}>
                <dl className="admin-kv-grid">
                  <div className="admin-kv-item"><dt>{copy("所属客户", "Customer")}</dt><dd>{cust?.user_id ? <Link className="code" href={`/admin/customers/${cust.user_id}`}>{cust.receiving_code} ({cust.email})</Link> : "—"}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("关联订单", "Order")}</dt><dd>{item?.order_no ? <Link className="code" href={`/admin/orders/${item.order_no}`}>{item.order_no}</Link> : copy("未委托件", "Unlinked item")}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("涉事唯一实物编号", "Affected item code")}</dt><dd><CodeButton code={item?.code} onClick={() => setDrawer({ kind: "item", ref: item.code })} /></dd></div>
                  <div className="admin-kv-item"><dt>{copy("来源包裹 / 入库运单", "Source parcel / inbound tracking")}</dt><dd>{item?.package_code}{item?.inbound_tracking_norm ? ` · ${item.inbound_tracking_norm}` : ""}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("当前库位 / 保管状态", "Location / custody")}</dt><dd className="actions"><span>{item?.location_code ?? "—"}</span>{item && <WarehouseItemLifecycleTags item={item} compact />}</dd></div>
                  <div className="admin-kv-item"><dt>{copy("立项发起人员", "Reported by")}</dt><dd>{inc.created_by_name ?? "—"} ({stamp(inc.created_at, true)})</dd></div>
                  <div className="admin-kv-item" style={{ gridColumn: "1 / -1" }}><dt>{copy("对客英文事故说明", "Customer-facing English summary")}</dt><dd>{res.summary_en || inc.ticket_subject}</dd></div>
                </dl>

                <div className="actions" style={{ marginTop: 12 }}>
                  {(inc.evidence_ids ?? []).length > 0 && <MediaButton ids={inc.evidence_ids} label={copy(`查看事故现场照片 (${inc.evidence_ids.length})`, `View incident photos (${inc.evidence_ids.length})`)} />}
                  {(inc.payment_proof?.proof_media_ids ?? []).length > 0 && <MediaButton ids={inc.payment_proof.proof_media_ids} label={copy("查看赔偿打款水单", "View payout proof")} />}
                </div>
              </Panel>

              <Panel title={copy("2. 涉事物理实物库位移动历史与工单沟通记录", "2. Item Storage Movements & Ticket Timeline")}>
                <div className="ops-columns">
                  <div>
                    <h3 style={{ marginTop: 0 }}>{copy("库内移动流转历史", "Warehouse storage movements")}</h3>
                    <Table
                      headers={[copy("时间", "Time"), copy("动作", "Action"), copy("原库位 → 目标库位", "From → To location"), copy("操作员", "Operator")]}
                      rows={(data.storage_events ?? []).map((ev: Row) => [
                        stamp(ev.created_at, true),
                        ev.action,
                        `${ev.from_location ?? "—"} → ${ev.to_location ?? "—"}`,
                        ev.operator_name ?? "—",
                      ])}
                      empty={copy("暂无移库历史记录。", "No storage movement history.")}
                    />
                  </div>
                  <div>
                    <h3 style={{ marginTop: 0 }}>{copy("调查与沟通记录", "Investigation & messages")}</h3>
                    {(data.ticket_events ?? []).length === 0 ? <Empty>{copy("暂无工单对话。", "No ticket messages yet.")}</Empty> : (
                      <ol className="timeline">
                        {(data.ticket_events as Row[]).map(ev => (
                          <li key={ev.id}>
                            <div className="row" style={{ gap: 8 }}>
                              <strong>{ev.kind === "internal_note" ? copy("内部调查备注", "Internal investigation note") : ev.actor_type === "customer" ? copy("客户回应", "Customer reply") : copy("平台通知", "Platform update")}</strong>
                              <small className="muted">{ev.actor_name ?? ""} · {stamp(ev.created_at, true)}</small>
                            </div>
                            <p style={{ margin: "2px 0 0" }}>{ev.body}</p>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                </div>
              </Panel>

              <Panel title={copy("3. 事故处置与赔付审计轨迹", "3. Incident & Compensation Audit Trail")}>
                <Table
                  headers={[copy("时间", "Time"), copy("操作人", "Actor"), copy("业务动作", "Action"), copy("结构化变更记录", "Snapshot diff")]}
                  rows={(data.audit_events ?? []).map((a: Row) => [
                    stamp(a.at, true),
                    a.actor_name ?? copy("系统", "System"),
                    auditActionLabel(a.action, locale),
                    formatAuditSnapshotSummary(a.after, locale),
                  ])}
                  empty={copy("暂无审计轨迹。", "No audit trail entries.")}
                />
              </Panel>
            </div>

            <div className="admin-detail-side">
              <Panel title={copy("赔偿方案与资金核验", "Compensation Proposal & Financial Verification")}>
                {inc.financial_restricted ? (
                  <EmptyState kind="forbidden" title={copy("金额详情权限隔离", "Financial amounts restricted")} description={copy("仅财务（finance）与超级管理员可查看及审批服务费退回与货值赔付金额。", "Only finance and super_admin can view and approve service refund or compensation amounts.")} />
                ) : (
                  <>
                    <dl className="admin-kv-grid" style={{ marginBottom: 12 }}>
                      <div className="admin-kv-item"><dt>{copy("拟定人", "Proposed by")}</dt><dd>{inc.proposed_by_name ?? copy("尚未拟定方案", "Not proposed yet")}</dd></div>
                      <div className="admin-kv-item"><dt>{copy("独立审批人", "Approved by")}</dt><dd>{inc.approved_by_name ?? copy("待独立审批", "Pending approval")}</dd></div>
                      <div className="admin-kv-item"><dt>{copy("平台服务费退回", "Platform service refund")}</dt><dd><Money cents={res.service_refund_cents ?? 0} align="left" /></dd></div>
                      <div className="admin-kv-item"><dt>{copy("货值协商赔付", "Goods compensation")}</dt><dd><Money cents={res.compensation_cents ?? 0} align="left" /></dd></div>
                      <div className="admin-kv-item"><dt>{copy("原单可退服务费余额", "Order refundable cap")}</dt><dd>{data.order_refund_capacity ? <Money cents={data.order_refund_capacity.refundable} align="left" /> : copy("无适用付费单", "No eligible payment")}</dd></div>
                      <div className="admin-kv-item"><dt>{copy("客户确认决定", "Customer decision")}</dt><dd>{res.customer_decision ? `${res.customer_decision} (${res.customer_note ?? copy("无附言", "No note")})` : copy("待客户确认", "Awaiting customer")}</dd></div>
                    </dl>
                    {res.proposal_summary_en && <p className="muted">{copy("方案说明：", "Proposal summary: ")}{res.proposal_summary_en}</p>}
                  </>
                )}

                {canPropose && ["open", "proposed", "customer_rejected"].includes(inc.state) && (
                  <Form label={inc.state === "proposed" ? copy("修订赔偿方案", "Revise compensation proposal") : copy("拟定赔偿方案待独立审批", "Propose compensation for approval")} run={async f => {
                    const srvCents = Math.round(Number(srvUsd || "0") * 100);
                    const compCents = Math.round(Number(compUsd || "0") * 100);
                    await request(`/staff/incidents/${inc.id}/propose`, "POST", {
                      service_refund_cents: srvCents,
                      compensation_cents: compCents,
                      currency: "USD",
                      summary_en: text(f, "summary_en"),
                      ...(text(f, "internal_note") ? { internal_note: text(f, "internal_note") } : {}),
                    });
                    setNotice(copy("已提交赔偿方案，等待另一位独立财务/超管审批。", "Proposal submitted; awaiting independent finance/super_admin approval."));
                    reload();
                  }}>
                    <div className="fields">
                      <label>{copy("退还服务费 (USD)", "Service refund (USD)")}
                        <input type="number" min={0} step="0.01" value={srvUsd} onChange={e => setSrvUsd(e.target.value)} required />
                      </label>
                      <label>{copy("货值赔偿 (USD)", "Goods compensation (USD)")}
                        <input type="number" min={0} step="0.01" value={compUsd} onChange={e => setCompUsd(e.target.value)} required />
                      </label>
                    </div>
                    <Field label={copy("对客方案说明 (English)", "Customer-facing English summary")} name="summary_en" value={res.proposal_summary_en ?? "We sincerely apologize for the warehouse incident and propose this compensation resolution."} />
                    <Field label={copy("内部审批附注（可选）", "Internal note (optional)")} name="internal_note" required={false} />
                  </Form>
                )}

                {inc.state === "proposed" && (
                  inc.can_approve_sod ? (
                    <Form label={copy("独立复核并批准发送给客户确认", "Approve & send to customer")} run={async f => {
                      await request(`/staff/incidents/${inc.id}/approve`, "POST", { reason: text(f, "reason") });
                      setNotice(copy("已独立批准赔偿方案并推送客户工作台确认。", "Proposal approved independently and sent to customer workspace."));
                      reload();
                    }}>
                      <Field label={copy("独立财务审批依据", "Independent approval basis")} name="reason" value={copy("核实责任归属与可退上限无误，批准向客户发起确认", "Verified liability & refundable cap; approved for customer confirmation")} />
                    </Form>
                  ) : (
                    <StatusBanner tone="warning" title={copy("待另一位独立财务/超管审批", "Awaiting another finance/super_admin approver")}>
                      {copy("方案拟定人与审批人不得为同一员工账号（或当前角色非财务/超管）。", "Proposer and approver cannot be the same staff user (or finance/super_admin role is required).")}
                    </StatusBanner>
                  )
                )}

                {inc.awaiting_customer && (
                  <StatusBanner tone="info" title={copy("等待客户确认", "Awaiting customer confirmation")}>
                    {copy("方案已发送至客户 My Workspace 工单页面，须由客户点击接受后方可办理货值赔付打款。", "Sent to customer workspace; goods compensation payout proceeds only after customer acceptance.")}
                  </StatusBanner>
                )}

                {inc.state === "awaiting_payout" && canFinance && (
                  <Form label={copy("登记线下/银行赔付打款水单并结案", "Record payout proof & resolve incident")} run={async f => {
                    const file = f.get("proof_photo");
                    const proofIds: string[] = [];
                    if (file instanceof File && file.size > 0) proofIds.push(await upload(file, "attachment"));
                    const payoutRef = text(f, "payout_reference").trim();
                    const compCents = Number(res.compensation_cents ?? 0);
                    if (compCents > 0 && payoutRef.length < 4) {
                      throw new Error(copy("货值赔偿金额大于 $0 时，必须填写至少 4 位的银行/渠道真实打款水单号。", "Payout reference must be at least 4 characters when compensation > $0."));
                    }
                    if (compCents > 0 && proofIds.length === 0 && !checked(f, "verified_without_upload")) {
                      throw new Error(copy("请上传银行打款水单截图，或勾选已核验外部渠道凭证。", "Upload payout receipt or confirm external payment verification."));
                    }
                    await request(`/staff/incidents/${inc.id}/resolve`, "POST", {
                      payout_reference: payoutRef,
                      payout_method: text(f, "payout_method") || "bank_transfer",
                      paid_amount_cents: compCents,
                      currency: "USD",
                      ...(proofIds.length ? { proof_media_ids: proofIds } : {}),
                      ...(text(f, "note") ? { note: text(f, "note") } : {}),
                    });
                    setNotice(copy("打款凭证已归档，事故单与阻塞已正式结案。", "Payout proof archived and incident resolved."));
                    reload();
                  }}>
                    <Field label={copy("外部打款流水号 / 水单编号（必填）", "External payout reference (required)")} name="payout_reference" />
                    <Select label={copy("打款渠道", "Payout method")} name="payout_method" value="bank_transfer" choices={[
                      { id: "bank_transfer", label: copy("银行转账 (Bank Transfer)", "Bank transfer") },
                      { id: "wire", label: copy("跨境电汇 (Wire)", "International wire") },
                      { id: "paypal", label: copy("PayPal 企业打款", "PayPal payout") },
                      { id: "other", label: copy("其他约定渠道", "Other agreed channel") },
                    ]} />
                    <Field label={copy("银行水单截图（赔偿 > $0 强烈建议上传）", "Bank transfer receipt (recommended when > $0)")} name="proof_photo" type="file" required={false} />
                    <label className="check"><input type="checkbox" name="verified_without_upload" /> {copy("已在财务系统核对打款流水号与收款回执一致", "Verified payout reference and receipt in finance system")}</label>
                    <Field label={copy("财务核销备注", "Finance reconciliation note")} name="note" value={copy("已按客户同意方案金额完成货值打款", "Goods compensation paid per customer-accepted proposal")} required={false} />
                  </Form>
                )}

                {inc.state === "resolved" && inc.payment_proof && !inc.financial_restricted && (
                  <div className="notice success">
                    <strong>{copy("已赔付结案：", "Paid & resolved: ")}</strong>{copy("流水号", "Ref")} <code className="code">{inc.payment_proof.payout_reference}</code> · {copy("金额", "Amount")} <Money cents={inc.payment_proof.paid_amount_cents} align="left" /> · {stamp(inc.payment_proof.paid_at, true)}
                  </div>
                )}
              </Panel>
            </div>
          </div>
        </>
      )}

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}
