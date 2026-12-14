"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  AdminTabs,
  BizTag,
  CopyId,
  EmptyState,
  INCIDENT_STATE_ZH,
  ORDER_STATE_ZH,
  PAYMENT_STATE_ZH,
  SlaCountdownBadge,
  TICKET_LIFECYCLE_EVENT_ZH,
  WHATSAPP_STATUS_ZH,
} from "./admin-labels";
import { BilingualEntityPanel } from "./bilingual-editor";
import { inquiryHref } from "./inquiry-reference";
import { useLocale } from "./locale-context";
import {
  Collaboration,
  Composer,
  EventHistory,
  NewCase,
  categoryOptions,
  date,
  money,
  options,
  priorities,
  teams,
  titles,
  type Language,
} from "./support-actions";
import { Action, ErrorBlock, Field, Form, Panel, Select, Table, Tag, checked, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const states: [string, string, string][] = [
  ["open", "待处理", "Open"],
  ["waiting_customer", "等待客户", "Waiting for customer"],
  ["waiting_internal", "内部跟进", "Waiting for staff"],
  ["resolved", "已解决", "Resolved"],
  ["closed", "已关闭", "Closed"],
];
const categories: [string, string, string][] = [
  ["identity_unclear", "包裹认领", "Identification"],
  ["receipt_mismatch", "实物不符", "Receipt mismatch"],
  ["measurement_dispute", "质检异议", "Inspection dispute"],
  ["return_info_incomplete", "退货资料", "Return details"],
  ["damage_or_loss", "丢损", "Damage or loss"],
  ["payment_refund", "付款与退款", "Billing"],
  ["privacy_share", "隐私与分享", "Privacy"],
  ["non_standard_quote", "非标咨询", "Inquiry"],
  ["recovery", "账号恢复", "Recovery"],
  ["delivery_issue", "运送问题", "Delivery"],
  ["tracking_exception", "物流异常", "Tracking"],
  ["disposal", "处置", "Disposition"],
];
const channels: [string, string, string][] = [
  ["portal", "客户中心", "Portal"],
  ["staff_proactive", "主动跟进", "Proactive"],
  ["whatsapp_manual", "WhatsApp 人工登记", "WhatsApp log"],
  ["email_manual", "邮件人工登记", "Email log"],
  ["system_exception", "系统异常", "System exception"],
  ["public_inquiry", "公开询价", "Public inquiry"],
];

const support = "/staff/support";
const ticket = (id: string) => support + "/tickets/" + id;
const isOpen = (state: string) => !["resolved", "closed"].includes(state);
const status = (l: Language, state: string) => <Tag key={state}>{titles(l, states, state)}</Tag>;
const priority = (l: Language, level: string) => (
  <Tag tone={level === "urgent" ? "red" : level === "high" ? "yellow" : "gray"}>{titles(l, priorities, level)}</Tag>
);
const link = (id: string) => "/admin/tickets/" + id;
const staffOptions = (people: Row[]) => people.map((p) => ({ id: p.id, label: p.display_name }));

function formatSlaDuration(minutes: number | null | undefined, l: Language) {
  const n = Number(minutes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 60 && n % 60 === 0) return l(`${n / 60} 小时`, `${n / 60}h`);
  return l(`${n} 分钟`, `${n}m`);
}

function useWords(): Language {
  const { locale } = useLocale();
  return (zh, en) => (locale === "zh-CN" ? zh : en);
}

function localInput(d: string | null) {
  if (!d) return "";
  const time = new Date(d);
  return new Date(time.getTime() - time.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

// Compare local minute inputs to what was rendered, never to a lossy
// round-trip of the server's timestamp. Omitted fields remain untouched.
export function followUpChanges(d: Row, f: FormData) {
  const patch: Row = {};
  const category = text(f, "category");
  const escalation = text(f, "escalation");
  if (category && category !== d.taxonomy_code) patch.taxonomy_code = category;
  if (escalation && escalation !== d.escalation_user_id) patch.escalation_user_id = escalation === "clear" ? null : escalation;
  if (f.has("priority") && text(f, "priority") !== d.priority) patch.priority = text(f, "priority");
  if (f.has("team") && text(f, "team") !== d.support_team) patch.support_team = text(f, "team");
  if (f.has("reason") && text(f, "reason") !== (d.waiting_reason ?? "").trim()) patch.waiting_reason = text(f, "reason") || null;
  if (f.has("next") && text(f, "next") !== localInput(d.next_follow_up_at)) patch.next_follow_up_at = date(f, "next") ?? null;
  if (f.has("due") && text(f, "due") !== localInput(d.next_action_at)) patch.next_action_at = date(f, "due") ?? null;
  return patch;
}

function Governance({ data: d, l, refresh }: { data: Row; l: Language; refresh: () => void }) {
  const [message, setMessage] = useState("");
  const category = d.categories.find((c: Row) => c.code === d.taxonomy_code && c.legacy_category === d.category && c.enabled);
  const categoryLabel = category ? l(category.name_zh, category.name_en) : titles(l, categories, d.category) + l("（原分类）", " (original category)");
  const owner = d.staff_candidates.find((p: Row) => p.id === d.escalation_user_id);
  return (
    <Panel title={l("分类、SLA 与时限调整", "Category, SLA & Escalation")}>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      <Form
        key={d.revision}
        label={l("保存跟进安排", "Update follow-up")}
        idempotent
        run={async (f, key) => {
          const changes = followUpChanges(d, f);
          if (!Object.keys(changes).length) {
            setMessage(l("跟进安排没有更改。", "No follow-up changes to save."));
            return;
          }
          await request(ticket(d.id) + "/metadata", "PATCH", { revision: d.revision, ...changes }, key);
          setMessage(l("跟进安排已保存。", "Follow-up saved."));
          refresh();
        }}
      >
        <div className="grid two">
          <Select name="priority" label={l("优先级", "Priority")} choices={options(l, priorities)} value={d.priority} />
          <Select name="team" label={l("责任协作组", "Team")} choices={options(l, teams)} value={d.support_team} />
        </div>
        <label>
          {l("业务分类", "Category")}
          <select name="category" defaultValue="">
            <option value="">
              {l("保留：", "Keep: ")}
              {categoryLabel}
            </option>
            {categoryOptions(l, d.categories)
              .filter((c) => c.id !== d.taxonomy_code)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
          </select>
        </label>
        <label>
          {l("升级督办负责人", "Escalate to")}
          <select name="escalation" defaultValue="">
            <option value="">
              {l("保留：", "Keep: ")}
              {owner?.display_name ?? (d.escalation_user_id ? l("现有负责人", "Existing owner") : l("未指定", "None"))}
            </option>
            {d.escalation_user_id && <option value="clear">{l("取消指定", "Remove owner")}</option>}
            {staffOptions(d.staff_candidates)
              .filter((p) => p.id !== d.escalation_user_id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
          </select>
        </label>
        <label>
          {l("等待原因", "Waiting reason")}
          <input name="reason" maxLength={200} defaultValue={d.waiting_reason || ""} />
        </label>
        <div className="grid two">
          <label>
            {l("下次跟进（本机时区）", "Follow-up (local)")}
            <input name="next" type="datetime-local" defaultValue={localInput(d.next_follow_up_at)} />
          </label>
          <label>
            {l("响应截止（本机时区）", "Due (local)")}
            <input name="due" type="datetime-local" defaultValue={localInput(d.next_action_at)} />
          </label>
        </div>
      </Form>
      {d.duplicate_candidates.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary>{l("合并本客户重复工单", "Merge duplicate case")}</summary>
          <Form
            idempotent
            label={l("合并本单", "Merge this case")}
            run={async (f, key) => {
              await request(ticket(d.id) + "/merge", "POST", { target_ticket_id: text(f, "primary"), reason: text(f, "reason") }, key);
              refresh();
            }}
          >
            <Select
              name="primary"
              label={l("保留的主工单", "Keep this case")}
              choices={d.duplicate_candidates.map((r: Row) => ({ id: r.id, label: r.public_no + " · " + r.subject }))}
            />
            <Field name="reason" label={l("确认重复的依据", "Reason")} />
            <label className="check">
              <input type="checkbox" required />
              {l("已确认本单重复，合并后保留历史且不再重开", "I verified this duplicate. Its history remains; it cannot reopen.")}
            </label>
          </Form>
        </details>
      )}
    </Panel>
  );
}

function CustomerContext({ data, l }: { data: Row; l: Language }) {
  const stamp = useWorkspaceStamp();
  const ctx = data.customer_360;
  const inquiryLink = data.inquiry && inquiryHref(data.public_no, data.id);
  const incidentState = String(data.incident?.status ?? "");

  return (
    <Panel title={l("客户 360 与关联业务", "Customer 360 & Linked Business")}>
      <dl className="support-kv-list">
        <div className="support-kv-row">
          <dt>{l("客户身份", "Customer")}</dt>
          <dd>
            {data.customer?.user_id ? (
              <Link href={"/admin/customers/" + data.customer.user_id}>
                {data.customer.receiving_code} · {data.customer.display_name || data.customer.email}
              </Link>
            ) : (
              <span>
                {l("未注册访客", "Guest")} · {data.inquiry?.contact_email || l("未留邮箱", "No email")}
              </span>
            )}
          </dd>
        </div>
        {data.order_number && (
          <div className="support-kv-row">
            <dt>{l("关联质检单", "Linked order")}</dt>
            <dd>
              <Link href={"/admin/orders/" + data.order_number}>{data.order_number}</Link>{" "}
              {data.order_state && <BizTag dict={ORDER_STATE_ZH} value={String(data.order_state)} />}
            </dd>
          </div>
        )}
        {data.parcel?.tracking_norm && (
          <div className="support-kv-row">
            <dt>{l("关联包裹", "Linked parcel")}</dt>
            <dd className="code">{data.parcel.tracking_norm}</dd>
          </div>
        )}
        {data.source?.item_code && (
          <div className="support-kv-row">
            <dt>{l("关联实物", "Linked item")}</dt>
            <dd className="code">{data.source.item_code}</dd>
          </div>
        )}
        {data.source?.shipment && (
          <div className="support-kv-row">
            <dt>{l("关联发运", "Linked shipment")}</dt>
            <dd>{data.source.shipment.tracking_norm ?? stamp(data.source.shipment.shipped_at)}</dd>
          </div>
        )}
        {data.source?.report_code && (
          <div className="support-kv-row">
            <dt>{l("关联报告", "Linked report")}</dt>
            <dd className="code">{data.source.report_code}</dd>
          </div>
        )}
        {data.source?.report_release && (
          <div className="support-kv-row">
            <dt>{l("原发布版本", "Original release")}</dt>
            <dd>
              v{data.source.report_release.fact_version} · <span className="code">{data.source.report_release.release_code}</span>
            </dd>
          </div>
        )}
        {data.source?.statement_no && (
          <div className="support-kv-row">
            <dt>{l("关联账单", "Linked bill")}</dt>
            <dd className="code">{data.source.statement_no}</dd>
          </div>
        )}
        {data.incident?.id && (
          <div className="support-kv-row">
            <dt>{l("库存事故", "Incident")}</dt>
            <dd>
              <Link href={"/admin/incidents/" + data.incident.id}>{data.incident.item_code}</Link>{" "}
              {incidentState && <BizTag dict={INCIDENT_STATE_ZH} value={incidentState} />}
            </dd>
          </div>
        )}
        {data.order_instruction && (
          <div className="support-kv-row">
            <dt>{l("追加指令", "Instructions")}</dt>
            <dd>
              <Link href="/admin/instructions">{data.linked_instruction?.public_no || l("查看授权队列", "Instructions")}</Link>
            </dd>
          </div>
        )}
        {data.inquiry && (
          <div className="support-kv-row">
            <dt>{l("官网询价", "Inquiry")}</dt>
            <dd>
              {inquiryLink ? (
                <Link href={inquiryLink}>{l("查看咨询详情", "View inquiry")}</Link>
              ) : (
                l("无法核实关联询价", "Inquiry unverified")
              )}
            </dd>
          </div>
        )}
        {ctx && (
          <>
            <div className="support-kv-row">
              <dt>{l("当前在库实物", "Items in custody")}</dt>
              <dd>{ctx.active_items_count ?? 0}</dd>
            </div>
            {ctx.whatsapp && (
              <div className="support-kv-row">
                <dt>WhatsApp</dt>
                <dd>
                  <span className="code">{ctx.whatsapp.masked_phone}</span>{" "}
                  <BizTag dict={WHATSAPP_STATUS_ZH} value={String(ctx.whatsapp.verification_status ?? "unverified")} />{" "}
                  <BizTag dict={WHATSAPP_STATUS_ZH} value={String(ctx.whatsapp.consent_status ?? "not_granted")} />
                </dd>
              </div>
            )}
          </>
        )}
      </dl>

      {data.source?.report_release?.intent === "evidence_only" && (
        <p className="notice" style={{ marginTop: 10 }}>
          {l(
            "仅复核已有证据。即使实物重新入库，也不得将本申请直接升级为实物复测。",
            "Evidence only. Returning the item to stock does not authorize a physical retest on this case.",
          )}
        </p>
      )}
      {data.source?.report_release?.intent === "reinspection_request" && (
        <p className="notice" style={{ marginTop: 10 }}>
          {l("客户申请单件复检，须经独立审核与授权。", "One-sample reinspection requested. Independent approval is required.")}
        </p>
      )}

      {ctx && (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #e6edf5" }}>
          <strong style={{ fontSize: 12.5 }}>{l("近期关联订单、账单、报告与发运", "Recent Orders, Bills, Reports & Shipments")}</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 16, fontSize: 12.5, display: "grid", gap: 4 }}>
            {ctx.recent_orders.map((o: Row) => (
              <li key={o.id}>
                <Link href={"/admin/orders/" + o.public_no}>{o.public_no}</Link> ·{" "}
                <BizTag dict={ORDER_STATE_ZH} value={String(o.state ?? "")} />
              </li>
            ))}
            {ctx.open_statements.map((s: Row) => (
              <li key={s.id}>
                <span className="code">{s.statement_no}</span> · {money(s.total_cents, s.currency)} ·{" "}
                <BizTag dict={PAYMENT_STATE_ZH} value={String(s.state ?? "")} />
              </li>
            ))}
            {ctx.recent_reports.map((r: Row) => (
              <li key={r.id}>
                <span className="code">{r.report_code}</span> · v{r.current_fact_version}
              </li>
            ))}
            {ctx.recent_shipments.map((s: Row) => (
              <li key={s.id}>
                {s.tracking_norm || l("待填运单", "Tracking pending")} · <Tag tone="gray">{String(s.state ?? "")}</Tag>
              </li>
            ))}
            {ctx.recent_orders.length === 0 &&
              ctx.open_statements.length === 0 &&
              ctx.recent_reports.length === 0 &&
              ctx.recent_shipments.length === 0 && <li className="muted">{l("该客户暂无更多近期记录。", "No additional recent activity.")}</li>}
          </ul>
        </div>
      )}
    </Panel>
  );
}

export function StaffTicketQueue({ actor }: { actor?: Row } = {}) {
  const l = useWords();
  const stamp = useWorkspaceStamp();
  const [workspaceTab, setWorkspaceTab] = useState<"queue" | "create" | "categories" | "templates" | "stats">("queue");
  const [filters, filter] = useState({
    tab: "all",
    q: "",
    state: "",
    priority: "",
    taxonomy_code: "",
    source_channel: "",
    sort: "sla_asc",
    page: 1,
  });
  const [ids, select] = useState<string[]>([]);
  const [message, notice] = useState("");
  const [createdId, setCreatedId] = useState<string | null>(null);

  const params = new URLSearchParams(
    Object.entries(filters)
      .filter(([, v]) => v !== "")
      .map(([k, v]) => [k, String(v)]),
  );
  const list = useLoad(support + "/queue?" + params);
  const overview = useLoad(support + "/overview");
  const cfg = useLoad(support + "/config");

  const k = overview.data?.kpis;
  const rows: Row[] = useMemo(() => (Array.isArray(list.data?.rows) ? list.data.rows : []), [list.data?.rows]);

  const refresh = () => {
    list.reload();
    overview.reload();
    cfg.reload();
  };
  const change = (next: Partial<typeof filters>) => {
    filter({ ...filters, page: 1, ...next });
    select([]);
    notice("");
  };

  const tabs = [
    ["all", l("全部工单", "All")],
    ["mine", l("我的工单", "Mine")],
    ["unassigned", l("待认领 / 待分配", "Unassigned")],
    ["waiting_customer", l("等待客户", "Customer")],
    ["waiting_internal", l("内部跟进", "Internal")],
    ["overdue", l("已超时", "Overdue")],
    ["resolved", l("已解决", "Resolved")],
  ];

  const stats = k
    ? [
        [l("开放工单", "Open"), k.total_open],
        [l("待分配", "Unassigned"), k.unassigned_count],
        [l("我在处理", "Mine"), k.my_open_count],
        [l("等客户 / 等内部", "Customer / Staff"), k.waiting_customer_count + " / " + k.waiting_internal_count],
        [l("已超时", "Overdue"), k.overdue_count],
        [l("首次人工回复均时（分）", "First Reply (min)"), k.avg_first_human_reply_minutes ?? "—"],
      ]
    : [];

  const mainTabs = [
    { id: "queue", label: l("工单队列", "Case Queue"), count: rows.length },
    { id: "create", label: l("主动建单与外部登记", "Proactive Case / Log") },
    { id: "categories", label: l("分类与 SLA 规则", "Categories & SLA"), count: cfg.data?.categories?.length },
    { id: "templates", label: l("快捷回复模板", "Quick Replies"), count: cfg.data?.quick_replies?.length },
    { id: "stats", label: l("统计与 SLA 口径", "Metrics & Definitions") },
  ];

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{l("客服工作台", "Support Center")}</h1>
          <p className="muted">
            {l(
              "统一受理客户咨询、质检异议、包裹认领、外部沟通留痕与售后协作，点击任意工单进入三栏工作台处理双语回复与跨部门任务。",
              "Manage customer inquiries, inspection disputes, parcel claims, external correspondence logs, and 3-column bilingual case resolution.",
            )}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="button primary sm" onClick={() => setWorkspaceTab("create")}>
            {l("+ 主动建单 / 外部登记", "+ New Case / Log")}
          </button>
          <Link className="button sm" href="/admin/customers">
            {l("客户目录", "Customers")}
          </Link>
          <Link className="button sm" href="/admin/privacy">
            {l("隐私与关户", "Privacy")}
          </Link>
          <Link className="button sm" href="/admin/golden-samples">
            {l("确认样合同", "Golden Samples")}
          </Link>
          <Link className="button sm" href="/admin/notifications">
            {l("通知中心", "Notifications")}
          </Link>
          <button type="button" className="button sm" onClick={refresh}>
            {l("刷新工作台", "Refresh")}
          </button>
        </div>
      </div>

      {(overview.error || cfg.error) && <ErrorBlock error={overview.error || cfg.error} />}

      {stats.length > 0 && (
        <>
          <dl className="admin-kv-grid">
            {stats.map(([name, value]) => (
              <div className="admin-kv-item" key={String(name)}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="support-kpi-caption">
            {l(
              "统计口径说明：自动确认回执不计入「首次人工回复均时」；当前若无已完成人工首回样本则显示「—」，未知从不按 0 填报。",
              "Metric basis: auto-acknowledgements are excluded from average first human reply; '—' indicates no completed sample yet.",
            )}
          </p>
        </>
      )}

      {createdId && (
        <p className="notice" role="status">
          {l("工单已新建。", "Case created.")}{" "}
          <Link className="link" href={link(createdId)}>
            {l("立即打开三栏工单详情 →", "Open 3-Column Workbench →")}
          </Link>
        </p>
      )}

      <AdminTabs tabs={mainTabs} active={workspaceTab} onChange={(next) => setWorkspaceTab(next as typeof workspaceTab)} />

      {workspaceTab === "queue" && (
        <Panel
          title={l("工单队列与协作分派", "Support Case Queue & Triage")}
          subtitle={l("优先处理已超时与待认领工单；勾选多个开放工单可批量指派负责人或释放回队列。", "Handle overdue and unassigned cases first; select open cases for controlled batch assignment.")}
        >
          <div className="actions" style={{ marginBottom: 12 }}>
            {tabs.map(([id, name]) => (
              <button
                type="button"
                key={id}
                className={"button sm" + (filters.tab === id ? " primary" : "")}
                onClick={() => change({ tab: id, state: "" })}
              >
                {name}
              </button>
            ))}
          </div>

          <form
            key={filters.tab + ":" + filters.sort}
            className="ops-toolbar"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              change({
                q: text(f, "q"),
                taxonomy_code: text(f, "category"),
                state: text(f, "state"),
                priority: text(f, "priority"),
                source_channel: text(f, "source_channel"),
                sort: text(f, "sort") || "sla_asc",
              });
            }}
          >
            <label className="ops-field">
              <span>{l("关键词搜索", "Search")}</span>
              <input name="q" type="search" maxLength={100} defaultValue={filters.q} placeholder={l("单号 / 客户码 / 订单号 / 主题", "Case, customer code, order or subject")} />
            </label>
            <label className="ops-field">
              <span>{l("业务分类", "Category")}</span>
              <select name="category" defaultValue={filters.taxonomy_code}>
                <option value="">{l("全部分类", "All")}</option>
                {categoryOptions(l, cfg.data?.categories || []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ops-field">
              <span>{l("工单状态", "Status")}</span>
              <select name="state" defaultValue={filters.state}>
                <option value="">{l("全部状态", "All")}</option>
                {options(l, states).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ops-field">
              <span>{l("优先级", "Priority")}</span>
              <select name="priority" defaultValue={filters.priority}>
                <option value="">{l("全部优先级", "All")}</option>
                {options(l, priorities).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ops-field">
              <span>{l("来源渠道", "Channel")}</span>
              <select name="source_channel" defaultValue={filters.source_channel}>
                <option value="">{l("全部渠道", "All")}</option>
                {options(l, channels).map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="ops-field">
              <span>{l("排序方式", "Sort")}</span>
              <select name="sort" defaultValue={filters.sort}>
                <option value="sla_asc">{l("响应截止优先", "SLA due soonest")}</option>
                <option value="priority_desc">{l("优先级从高到低", "Highest priority")}</option>
                <option value="created_desc">{l("最新创建优先", "Newest first")}</option>
              </select>
            </label>
            <div className="ops-actions">
              <button type="submit" className="button primary sm">
                {l("筛选工单", "Filter cases")}
              </button>
              {(filters.q || filters.state || filters.priority || filters.taxonomy_code || filters.source_channel) && (
                <button
                  type="button"
                  className="button sm"
                  onClick={() =>
                    filter({
                      tab: filters.tab,
                      q: "",
                      state: "",
                      priority: "",
                      taxonomy_code: "",
                      source_channel: "",
                      sort: "sla_asc",
                      page: 1,
                    })
                  }
                >
                  {l("清空", "Reset")}
                </button>
              )}
            </div>
          </form>

          {message && (
            <p className="notice" role="status">
              {message}
            </p>
          )}

          {ids.length > 0 && cfg.data && !list.error && (
            <Form
              idempotent
              inline
              label={l("执行批量分配", "Batch assign") + " · " + ids.length}
              run={async (f, key) => {
                const r = await request(
                  support + "/tickets/batch-assign",
                  "POST",
                  { ticket_ids: ids, assignee_id: text(f, "owner") === "release" ? null : text(f, "owner"), reason: text(f, "reason") },
                  key,
                );
                notice(l(`已更新 ${r.updated_ids.length} 条，跳过 ${r.skipped_ids.length} 条。`, `Updated ${r.updated_ids.length}, skipped ${r.skipped_ids.length}.`));
                select([]);
                refresh();
              }}
            >
              <label>
                {l("转派至员工 / 释放队列", "Assign or release")}
                <select name="owner" required defaultValue="">
                  <option value="">{l("请选择负责人", "Choose assignee")}</option>
                  <option value="release">{l("释放回待分配队列", "Release to queue")}</option>
                  {staffOptions(cfg.data.assignees).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <Field name="reason" label={l("交接说明", "Reason")} />
            </Form>
          )}

          {list.error && <ErrorBlock error={list.error} />}
          {!list.data && !list.error && <p role="status">{l("正在加载工单队列…", "Loading cases…")}</p>}
          {list.data && !list.error && rows.length === 0 && (
            <EmptyState
              kind={filters.q || filters.state || filters.priority || filters.taxonomy_code || filters.source_channel || filters.tab !== "all" ? "filtered" : "empty"}
              title={l("当前筛选条件下暂无工单", "No matching support cases")}
              description={l(
                "尚未收到客户发起的异步工单；如需主动联系客户或补录邮箱 / WhatsApp 外部沟通，请直接新建工单。",
                "No customer cases matched. Use Proactive Case Creation to contact a customer or log external email/WhatsApp correspondence.",
              )}
              actionLabel={l("+ 主动建单 / 外部沟通登记", "+ Create Proactive Case")}
              onAction={() => setWorkspaceTab("create")}
            />
          )}

          {list.data && !list.error && rows.length > 0 && (
            <>
              <Table
                headers={[
                  l("选择", "Select"),
                  l("工单号 · 主题与最新摘要", "Case & Latest Message"),
                  l("客户 · 关联订单 · 来源", "Customer · Order · Source"),
                  l("分类 · 协作组", "Category · Team"),
                  l("优先级 · 状态", "Priority · State"),
                  l("负责人", "Assignee"),
                  l("响应时限 · 进入工作台", "SLA & Open"),
                ]}
                rows={rows.map((r: Row) => [
                  <input
                    key="select"
                    type="checkbox"
                    aria-label={r.public_no}
                    disabled={!isOpen(r.state)}
                    checked={ids.includes(r.id)}
                    onChange={(e) => select(e.target.checked ? [...ids, r.id] : ids.filter((id) => id !== r.id))}
                  />,
                  <div className="cell-stack" key="open">
                    <Link href={link(r.id)}>
                      <strong className="code">{r.public_no}</strong> · {r.subject}
                    </Link>
                    <small className="muted">{r.latest_message || titles(l, channels, r.source_channel)}</small>
                  </div>,
                  <div className="cell-stack" key="customer">
                    {r.receiving_code && r.customer_user_id ? (
                      <Link href={"/admin/customers/" + r.customer_user_id}>
                        {r.receiving_code} · {r.customer_name}
                      </Link>
                    ) : (
                      <span>{l("访客咨询", "Guest")}</span>
                    )}
                    <div className="actions" style={{ gap: 6 }}>
                      {r.order_number && (
                        <Link className="code" href={"/admin/orders/" + r.order_number}>
                          {r.order_number}
                        </Link>
                      )}
                      <small className="muted">{titles(l, channels, r.source_channel)}</small>
                    </div>
                  </div>,
                  <div className="cell-stack nowrap-cell" key="cat">
                    <span>{titles(l, categories, r.category)}</span>
                    <small className="muted">{titles(l, teams, r.support_team)}</small>
                  </div>,
                  <div key="status" className="cell-stack nowrap-cell">
                    {priority(l, r.priority)}
                    {status(l, r.state)}
                  </div>,
                  <span key="assignee" className="nowrap-cell">
                    {r.assignee || (isOpen(r.state) ? l("待认领", "Unassigned") : "—")}
                  </span>,
                  <div key="due" className="cell-stack nowrap-cell">
                    <SlaCountdownBadge dueAt={r.next_action_at} active={isOpen(r.state)} />
                    <Link className="button sm primary" href={link(r.id)}>
                      {l("进入三栏工作台", "Open Workbench")}
                    </Link>
                  </div>,
                ])}
                empty={l("当前筛选条件下暂无工单。", "No matching cases.")}
              />
              <div className="actions" style={{ marginTop: 10 }}>
                {filters.page > 1 && (
                  <button type="button" className="button sm" onClick={() => change({ page: filters.page - 1 })}>
                    {l("上一页", "Previous")}
                  </button>
                )}
                {list.data.has_more && (
                  <button type="button" className="button sm" onClick={() => change({ page: filters.page + 1 })}>
                    {l("下一页", "Next")}
                  </button>
                )}
              </div>
            </>
          )}
        </Panel>
      )}

      {workspaceTab === "create" && cfg.data && !cfg.error && (
        <NewCase
          l={l}
          config={cfg.data}
          refresh={refresh}
          expanded
          onOpenTicket={(tid) => {
            setCreatedId(tid);
            setWorkspaceTab("queue");
            refresh();
          }}
        />
      )}

      {(workspaceTab === "categories" || workspaceTab === "templates") && cfg.data && !cfg.error && (
        <SupportConfig l={l} config={cfg.data} refresh={refresh} actor={actor} mode={workspaceTab === "categories" ? "category" : "template"} />
      )}

      {workspaceTab === "stats" && overview.data && (
        <Panel
          title={l("客服响应效率与工单全量统计", "Support Center KPI & SLA Definitions")}
          subtitle={l("全部指标直接来源于真实工单数据库，系统自动确认消息不计入首回人效。", "All figures derive directly from live ticket telemetry; auto-acknowledgements are excluded.")}
        >
          <dl className="admin-kv-grid">
            {[
              [l("当前开放工单", "Total Open"), k.total_open],
              [l("待分配工单", "Unassigned"), k.unassigned_count],
              [l("我当前负责", "My Open"), k.my_open_count],
              [l("等待客户回复", "Waiting Customer"), k.waiting_customer_count],
              [l("等待内部协作", "Waiting Internal"), k.waiting_internal_count],
              [l("已超 SLA 时限", "Overdue"), k.overdue_count],
              [l("已解决待确认", "Resolved"), k.resolved_count],
              [l("已关闭归档", "Closed"), k.closed_count],
              [l("累计重开次数", "Reopened Cases"), k.reopened_tickets_count],
              [l("已人工首回单数", "Human Replied"), k.human_replied_count],
              [l("首次人工回复均时", "Avg First Human Reply"), formatSlaDuration(k.avg_first_human_reply_minutes, l)],
              [l("工单平均解决耗时", "Avg Resolution Time"), formatSlaDuration(k.avg_resolution_minutes, l)],
            ].map(([name, value]) => (
              <div className="admin-kv-item" key={String(name)}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      )}
    </>
  );
}

function SupportConfig({
  l,
  config,
  refresh,
  actor,
  mode,
}: {
  l: Language;
  config: Row;
  refresh: () => void;
  actor?: Row;
  mode: "category" | "template";
}) {
  const [selected, select] = useState("");
  const [notice, show] = useState("");
  const category = mode === "category";
  const records: Row[] = category ? config.categories : config.quick_replies;
  const record = records.find((r) => r.id === selected);

  const lang = (field: string, labelText: string) => (
    <div className="grid two">
      {["zh", "en"].map((s) => {
        const name = field + "_" + s;
        return (
          <label key={name}>
            {labelText} · {s === "zh" ? l("中文", "Chinese") : "English"}
            {field === "body" ? (
              <textarea name={name} required minLength={4} maxLength={2000} defaultValue={record?.[name]} />
            ) : (
              <input name={name} required minLength={2} maxLength={category ? 80 : 120} defaultValue={record?.[name]} />
            )}
          </label>
        );
      })}
    </div>
  );

  return (
    <div className="grid two" style={{ alignItems: "start" }}>
      <Panel
        title={category ? l("工单分类与响应时限规则", "Support Categories & SLA") : l("双语快捷回复模板库", "Bilingual Quick Replies")}
        badge={
          <button
            type="button"
            className="button sm"
            onClick={() => {
              select("");
              show("");
            }}
          >
            {l("+ 新建配置项", "+ New Item")}
          </button>
        }
      >
        <Table
          headers={[
            l("编码", "Code"),
            l("名称 / 标题", "Title"),
            category ? l("默认团队 · SLA", "Team · SLA") : l("版本 · 风险标记", "Version · Risk"),
            l("状态", "State"),
          ]}
          rows={records.map((r: Row) => [
            <button
              type="button"
              key="code"
              className={`button sm${selected === r.id ? " primary" : ""}`}
              onClick={() => {
                select(String(r.id));
                show("");
              }}
            >
              {r.code}
            </button>,
            category ? l(r.name_zh, r.name_en) : l(r.title_zh, r.title_en),
            category ? `${titles(l, teams, r.default_team)} · ${formatSlaDuration(r.response_sla_minutes, l)}` : `v${r.version}${r.high_risk ? " · " + l("高风险", "High risk") : ""}`,
            <Tag key="en" tone={r.enabled ? "green" : "gray"}>
              {r.enabled ? l("已启用", "Enabled") : l("已停用", "Disabled")}
            </Tag>,
          ])}
          empty={l("暂无配置记录。", "No records configured.")}
        />
      </Panel>

      <div style={{ display: "grid", gap: 14 }}>
        <Panel title={record ? l("编辑选中配置项：", "Editing: ") + record.code : category ? l("新增工单分类", "New Support Category") : l("发布新版快捷回复", "New Quick Reply Version")}>
          {notice && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
          <Form
            key={mode + selected}
            label={category ? l("保存分类规则", "Save category") : l("发布新版快捷回复", "Publish reply version")}
            idempotent
            run={async (f, key) => {
              const body = category
                ? {
                    legacy_category: text(f, "legacy"),
                    default_priority: text(f, "priority"),
                    default_team: text(f, "team"),
                    response_sla_minutes: Number(text(f, "minutes")),
                    sort_order: record?.sort_order ?? 100,
                    name_en: text(f, "name_en"),
                    name_zh: text(f, "name_zh"),
                  }
                : {
                    title_zh: text(f, "title_zh"),
                    title_en: text(f, "title_en"),
                    body_zh: text(f, "body_zh"),
                    body_en: text(f, "body_en"),
                    category_code: text(f, "category") || null,
                    high_risk: checked(f, "risk"),
                    variables: record?.variables || [],
                  };
              const saved = await request(support + (category ? "/categories" : "/quick-replies"), "POST", { ...body, code: text(f, "code"), enabled: checked(f, "enabled") }, key);
              show(l("已保存生效，刷新后可在新建/回复表单调用。", "Saved. Verify in the refreshed workbench."));
              refresh();
              select(saved.id);
            }}
          >
            <label>
              {l("业务编码", "Code")}
              <input
                name="code"
                defaultValue={record?.code ?? ""}
                readOnly={Boolean(record)}
                required
                placeholder={category ? "support_case" : "SUPPORT.CASE"}
                pattern={category ? "[a-z0-9_]{2,48}" : "[A-Z0-9._\\-]{3,48}"}
              />
            </label>
            {category ? (
              <>
                {lang("name", l("分类名称", "Name"))}
                <div className="grid three">
                  <Select name="legacy" label={l("归属业务域", "Business area")} choices={options(l, categories)} value={record?.legacy_category} />
                  <Select name="priority" label={l("默认优先级", "Priority")} choices={options(l, priorities)} value={record?.default_priority || "normal"} />
                  <Select name="team" label={l("默认责任组", "Team")} choices={options(l, teams)} value={record?.default_team || "customer_support"} />
                </div>
                <Field name="minutes" type="number" min={15} max={43200} value={record?.response_sla_minutes ?? 1440} label={l("首次响应时限（分钟）", "First response SLA (minutes)")} />
              </>
            ) : (
              <>
                <Select name="category" label={l("适用分类", "Category")} choices={categoryOptions(l, config.categories)} required={false} value={record?.category_code} />
                {lang("title", l("模板标题", "Title"))}
                {lang("body", l("模板正文", "Body"))}
                <label className="check">
                  <input name="risk" type="checkbox" defaultChecked={record?.high_risk} />
                  {l("标记为高风险模板（发送前强制人工逐项核对）", "Require high-risk review")}
                </label>
              </>
            )}
            <label className="check">
              <input type="checkbox" name="enabled" defaultChecked={record?.enabled ?? true} />
              {l("启用本规则/模板", "Enabled")}
            </label>
            <label className="check">
              <input type="checkbox" required />
              {l("已核对以上设置，保存后即用于新建工单与客服回复", "I verified these settings for future cases or replies.")}
            </label>
          </Form>
        </Panel>

        {record && (
          <BilingualEntityPanel
            key={`${mode}:${String(record.id)}`}
            entityType={category ? "support_category" : "support_macro"}
            entityId={String(record.id)}
            entityLabel={
              category
                ? `${String(record.code ?? "")} · ${String(record.name_zh ?? record.name_en ?? "")}`
                : `${String(record.code ?? "")} · ${String(record.title_zh ?? record.title_en ?? "")}`
            }
            purposeCode="KNOWLEDGE_TRANSLATION_DRAFT"
            actor={actor}
            fields={
              category
                ? [{ field_key: "name", label: l("分类名称", "Category name"), source_text: String(record.name_zh ?? "") }]
                : [
                    { field_key: "title", label: l("回复标题", "Reply title"), source_text: String(record.title_zh ?? "") },
                    { field_key: "body", label: l("回复正文", "Reply body"), source_text: String(record.body_zh ?? "") },
                  ]
            }
          />
        )}
      </div>
    </div>
  );
}

export function StaffTicket({ id, actor }: { id: string; actor: Row }) {
  const l = useWords();
  const stamp = useWorkspaceStamp();
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [queueFilter, setQueueFilter] = useState("all");
  const [queueSearch, setQueueSearch] = useState("");
  const [sideTab, setSideTab] = useState<"customer360" | "governance" | "collaboration">("customer360");

  const { data, error, reload } = useLoad(ticket(id));
  const queueParams = new URLSearchParams({ tab: queueFilter });
  if (queueSearch.trim()) queueParams.set("q", queueSearch.trim());
  const queue = useLoad(support + "/queue?" + queueParams.toString());

  const refresh = () => {
    reload();
    queue.reload();
  };

  if (error) {
    return (
      <Panel title={l("读取工单失败", "Failed to Load Case")}>
        <ErrorBlock error={error} />
        <button type="button" className="button" onClick={refresh}>
          {l("重试", "Retry")}
        </button>
      </Panel>
    );
  }
  if (!data || data.id !== id) {
    return (
      <p role="status" className="muted">
        {l("正在打开三栏工单工作台…", "Opening 3-column workbench…")}
      </p>
    );
  }

  const open = isOpen(data.state);
  const canWork = open && (data.assignee_id === actor.id || actor.roles.includes("super_admin"));
  const ctx = { l, data, actor, refresh };
  const publishedResult = data.events.find((e: Row) => e.id === data.review_result_event_id)?.delivered_body_snapshot;
  const update = async (body: Row, key?: string) => {
    await request("/staff/tickets/" + id + "/events", "POST", { revision: data.revision, ...body }, key);
    refresh();
  };

  const queueRows: Row[] = Array.isArray(queue.data?.rows) ? queue.data.rows : [];
  const sideTabs = [
    { id: "customer360", label: l("客户 360", "Customer 360") },
    { id: "governance", label: l("治理与 SLA", "SLA & Rules") },
    { id: "collaboration", label: l("内部协作", "Team Work"), count: Array.isArray(data.collaborations) ? data.collaborations.length : 0 },
  ];

  return (
    <>
      <div className="page-head row">
        <div style={{ overflowWrap: "anywhere" }}>
          <Link href="/admin/tickets">← {l("返回客服队列总览", "Support Queue Overview")}</Link>
          <h1>{data.subject}</h1>
          <div className="actions">
            <CopyId value={data.public_no} short={false} />
            <Tag tone="blue">{titles(l, categories, data.category)}</Tag>
            {status(l, data.state)}
            {priority(l, data.priority)}
            <SlaCountdownBadge dueAt={data.next_action_at} active={open} />
          </div>
        </div>
        <div className="actions">
          {open && !data.assignee_id && (
            <Action primary sm idempotent run={(key) => update({ kind: "claim" }, key)}>
              {l("领取工单", "Claim case")}
            </Action>
          )}
          {data.linked_payment_id && actor.roles.some((role: string) => ["finance", "super_admin"].includes(role)) && (
            <Link className="button sm" href={"/admin/payments/" + data.linked_payment_id}>
              {l("关联付款", "Payment details")}
            </Link>
          )}
          <button type="button" className="button sm" onClick={refresh}>
            {l("刷新工单", "Refresh case")}
          </button>
        </div>
      </div>

      <div className="support-workbench-3col">
        <aside className="support-pane-queue">
          <Panel title={l("同队列快速切换", "Switch Case") + ` (${queueRows.length})`}>
            <div style={{ display: "grid", gap: 8, marginBottom: 10 }}>
              <select value={queueFilter} onChange={(e) => setQueueFilter(e.target.value)} aria-label={l("队列视图", "Queue view")}>
                <option value="all">{l("全部工单", "All cases")}</option>
                <option value="mine">{l("我负责的", "My cases")}</option>
                <option value="unassigned">{l("待认领", "Unassigned")}</option>
                <option value="waiting_customer">{l("等待客户", "Waiting customer")}</option>
                <option value="waiting_internal">{l("内部跟进", "Waiting internal")}</option>
                <option value="overdue">{l("已超时", "Overdue")}</option>
                <option value="resolved">{l("已解决", "Resolved")}</option>
              </select>
              <input
                type="search"
                value={queueSearch}
                onChange={(e) => setQueueSearch(e.target.value)}
                placeholder={l("搜索单号 / 主题…", "Filter by code / subject…")}
              />
            </div>
            <small className="muted" style={{ display: "block", marginBottom: 8 }}>
              {l("切换前请先保存文字草稿；未上传附件不会跨单保留。", "Save text drafts before switching cases.")}
            </small>
            {queue.error && <ErrorBlock error={queue.error} />}
            <div className="support-queue-list">
              {queueRows.map((r: Row) => (
                <Link key={r.id} href={link(r.id)} aria-current={id === r.id ? "page" : undefined} className={`support-queue-card${id === r.id ? " active" : ""}`}>
                  <div className="support-queue-card-top">
                    <strong className="code">{r.public_no}</strong>
                    {status(l, r.state)}
                  </div>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>{r.subject}</div>
                  <div className="support-queue-snippet">{r.latest_message || titles(l, channels, r.source_channel)}</div>
                  <small className="muted">{isOpen(r.state) ? r.assignee || l("待认领", "Unassigned") : stamp(r.next_action_at)}</small>
                </Link>
              ))}
            </div>
          </Panel>
        </aside>

        <section className="support-pane-main">
          <EventHistory {...ctx} />

          {canWork ? (
            <Composer key={id} {...ctx} />
          ) : (
            open && (
              <Panel title={l("回复操作受限", "Reply Locked")}>
                <p role="status" className="notice">
                  {data.assignee
                    ? l(`当前由「${data.assignee}」负责处理，如需接手请在右侧「治理与 SLA」中转派。`, `Assigned to ${data.assignee}. Reassign before replying.`)
                    : l("请先点击右上角「领取工单」，随后可回复客户或记录内部备注。", "Claim this case first before posting replies.")}
                </p>
              </Panel>
            )
          )}

          {data.account_recovery && (
            <Panel title={l("账号恢复与双人独立审批", "Account recovery and independent approval")}>
              <dl className="support-kv-list">
                <div className="support-kv-row">
                  <dt>{l("恢复状态", "Recovery status")}</dt>
                  <dd>
                    <Tag>{data.account_recovery.state}</Tag>
                  </dd>
                </div>
                <div className="support-kv-row">
                  <dt>{l("专属收件码", "Receiving code")}</dt>
                  <dd className="code">{data.account_recovery.receiving_code ?? "—"}</dd>
                </div>
                <div className="support-kv-row">
                  <dt>{l("账号状态", "Account status")}</dt>
                  <dd>{data.account_recovery.user_status ?? "—"}</dd>
                </div>
                <div className="support-kv-row">
                  <dt>{l("可最终执行时间", "Earliest execution")}</dt>
                  <dd>{stamp(data.account_recovery.executable_after)}</dd>
                </div>
              </dl>
              {(data.account_recovery.state === "pending_review" ||
                (actor.roles.includes("super_admin") && data.account_recovery.state === "awaiting_approval")) && (
                <Form
                  label={data.account_recovery.state === "pending_review" ? l("客服初审通过并提交超管审批", "Submit support review") : l("超管独立复核批准", "Submit administrator review")}
                  run={async (f) => {
                    const decision = text(f, "decision");
                    await request("/staff/account-recoveries/" + data.account_recovery.id + "/" + decision, "POST", {
                      reason: text(f, "reason"),
                      ...(f.get("emergency") === "on" ? { emergency: true } : {}),
                    });
                    refresh();
                  }}
                >
                  <label>
                    {l("审批结论", "Decision")}
                    <select name="decision" defaultValue="approve">
                      <option value="approve">{l("通过", "Approve")}</option>
                      <option value="reject">{l("驳回", "Reject")}</option>
                    </select>
                  </label>
                  <Field name="reason" label={l("核验依据与审批说明", "Review evidence and grounds")} />
                  {actor.roles.includes("super_admin") && data.account_recovery.state === "awaiting_approval" && (
                    <label className="check">
                      <input type="checkbox" name="emergency" />{" "}
                      {l("紧急跳过 24 小时冷静期（仅超管经核实后勾选）", "Emergency only: bypass the 24-hour waiting period after verification")}
                    </label>
                  )}
                </Form>
              )}
              {data.account_recovery.state === "approved" && actor.roles.includes("super_admin") && (
                <Action
                  primary
                  run={async () => {
                    await request("/staff/account-recoveries/" + data.account_recovery.id + "/execute", "POST", {});
                    refresh();
                  }}
                >
                  {l("执行账号恢复换绑并撤销旧会话", "Recover account and revoke old sessions")}
                </Action>
              )}
            </Panel>
          )}
        </section>

        <aside className="support-pane-side">
          <AdminTabs tabs={sideTabs} active={sideTab} onChange={(next) => setSideTab(next as typeof sideTab)} />

          {sideTab === "customer360" && <CustomerContext data={data} l={l} />}

          {sideTab === "governance" && (
            <>
              <Panel title={l("跟进安排与负责人交接", "Ownership & Follow-up")}>
                <dl className="support-kv-list" style={{ marginBottom: 10 }}>
                  <div className="support-kv-row">
                    <dt>{l("当前负责人", "Assignee")}</dt>
                    <dd>{data.assignee || (open ? l("待领取", "Unassigned") : titles(l, states, data.state))}</dd>
                  </div>
                  <div className="support-kv-row">
                    <dt>{l("责任协作组", "Team")}</dt>
                    <dd>{titles(l, teams, data.support_team)}</dd>
                  </div>
                  {open && (
                    <>
                      <div className="support-kv-row">
                        <dt>{l("下次跟进", "Next follow-up")}</dt>
                        <dd>{stamp(data.next_follow_up_at)}</dd>
                      </div>
                      <div className="support-kv-row">
                        <dt>{l("响应截止", "Response due")}</dt>
                        <dd>{stamp(data.next_action_at)}</dd>
                      </div>
                    </>
                  )}
                </dl>
                {open && !data.assignee_id && (
                  <div style={{ marginBottom: 10 }}>
                    <Action primary idempotent run={(key) => update({ kind: "claim" }, key)}>
                      {l("领取工单", "Claim case")}
                    </Action>
                  </div>
                )}
                {open && data.staff_candidates.length > 0 && (
                  <Form
                    key={data.revision}
                    idempotent
                    label={l("保存转派 / 释放", "Save handoff")}
                    run={(f, key) => update({ kind: "assign", assignee_id: text(f, "owner") || null, body: text(f, "reason") || undefined }, key)}
                  >
                    <label>
                      {l("指派员工", "Assignee")}
                      <select name="owner" defaultValue={data.assignee_id || ""}>
                        <option value="">{l("释放回待分配队列", "Release to queue")}</option>
                        {staffOptions(data.staff_candidates).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Field name="reason" label={l("交接说明", "Reason for reassignment")} />
                  </Form>
                )}
                {data.waiting_reason && <p className="notice">{data.waiting_reason}</p>}
                {data.merged_into_ticket_id && (
                  <p>
                    <Link href={link(data.merged_into_ticket_id)}>{l("已合并至主工单", "Merged into primary case")}</Link>
                  </p>
                )}
                {data.merged_children.map((c: Row) => (
                  <p key={c.id}>
                    <Link href={link(c.id)}>{c.public_no}</Link> · {c.reason}
                  </p>
                ))}
              </Panel>

              {canWork && <Governance data={data} l={l} refresh={refresh} />}

              {canWork && data.category !== "identity_unclear" && !data.order_instruction && (
                <Panel title={l("结案管理", "Resolution")}>
                  {data.review_result_pending ? (
                    <p role="status" className="notice">
                      {l(
                        "请先核对原工单每件样品的独立复核与报告修订结案或出库限制，协作备注不能替代业务结果。",
                        "Check independent review closure or verified outbound limitations first.",
                      )}
                    </p>
                  ) : data.review_result_required && !publishedResult ? (
                    <p role="status" className="notice warning">
                      {l("请先在中间回复区向客户发送本轮公开处理结论后再结案。", "Send this round’s public review result before resolving.")}
                    </p>
                  ) : (
                    <>
                      {publishedResult && (
                        <div className="notice" style={{ marginBottom: 10 }}>
                          <strong>{l("已发送给客户的公开结论：", "Result visible to customer:")}</strong>
                          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "4px 0 0" }}>{publishedResult}</p>
                        </div>
                      )}
                      <Form label={l("解决工单", "Resolve case")} idempotent run={(f, key) => update({ kind: "resolve", body: text(f, "reason") }, key)}>
                        <label>
                          {publishedResult
                            ? l("内部解决归档说明（不会发给客户）", "Internal resolution summary")
                            : l("内部解决归档说明（如未发结论请先单独发公开回复）", "Internal summary")}
                          <textarea name="reason" required minLength={2} maxLength={2000} />
                        </label>
                      </Form>
                    </>
                  )}
                </Panel>
              )}

              {!open && !data.merged_into_ticket_id && (
                <Panel title={l("受控重开工单", "Reopen Case")}>
                  <Form
                    label={l("重开并继续跟进", "Reopen for follow-up")}
                    idempotent
                    run={async (f, key) => {
                      await request(ticket(id) + "/reopen", "POST", { reason: text(f, "reason") }, key);
                      refresh();
                    }}
                  >
                    <Field name="reason" label={l("重开依据", "Reason for reopening")} />
                  </Form>
                </Panel>
              )}

              <Panel title={l("生命周期变更记录", "Change Log") + ` (${data.lifecycle_history.length})`}>
                <ol style={{ margin: 0, paddingLeft: 16, fontSize: 12, display: "grid", gap: 4 }}>
                  {data.lifecycle_history.map((e: Row) => {
                    const evDict = TICKET_LIFECYCLE_EVENT_ZH[String(e.event_type ?? "")];
                    const evName = evDict ? (zh ? evDict.zh : evDict.en) : String(e.event_type ?? "");
                    return (
                      <li key={e.id}>
                        {stamp(e.created_at)} · <strong>{e.actor_name}</strong> · {evName}
                      </li>
                    );
                  })}
                </ol>
              </Panel>
            </>
          )}

          {sideTab === "collaboration" && <Collaboration {...ctx} canWork={canWork} />}
        </aside>
      </div>
    </>
  );
}
