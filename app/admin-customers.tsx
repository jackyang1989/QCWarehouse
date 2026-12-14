"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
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
import {
  AdminTabs,
  BizTag,
  CopyId,
  DISPOSITION_ACTION_ZH,
  EmptyState,
  INCIDENT_KIND_ZH,
  INCIDENT_STATE_ZH,
  Money,
  ORDER_STATE_ZH,
  PAYMENT_STATE_ZH,
  PURPOSE_ZH,
  REFUND_STATE_ZH,
  StatusBanner,
  TICKET_CATEGORY_ZH,
  TICKET_STATE_ZH,
  USER_STATUS_ZH,
  WarehouseItemLifecycleTags,
} from "./admin-labels";

const DISPOSITION_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  ship_outbound: { label_zh: "发往客户/集运仓", label_en: "Ship outbound / forwarder" },
  return_seller: { label_zh: "退回卖家", label_en: "Return to seller" },
  keep_golden_sample: { label_zh: "留作确认样", label_en: "Keep as golden sample" },
  retain_storage: { label_zh: "继续仓储留存", label_en: "Retain in storage" },
  abandon_dispose: { label_zh: "放弃并销毁处置", label_en: "Abandon & dispose" },
};

const PURPOSE_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  inspection: { label_zh: "质检服务费", label_en: "Inspection fee" },
  dispatch: { label_zh: "出库/退货代收运费", label_en: "Dispatch / return shipping" },
  storage: { label_zh: "延期仓储费", label_en: "Extended storage" },
};

const TICKET_CATEGORY_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  receiving: { label_zh: "收货与签收", label_en: "Receiving & check-in" },
  inspection: { label_zh: "质检范围与执行", label_en: "Inspection scope & execution" },
  report: { label_zh: "报告解读与争议", label_en: "Report & dispute" },
  payment: { label_zh: "账单、付款与退款", label_en: "Billing, payment & refund" },
  logistics: { label_zh: "物流、打包与交接", label_en: "Logistics, packing & handover" },
  storage: { label_zh: "仓储期与留样", label_en: "Storage & golden sample" },
  account: { label_zh: "账号与隐私", label_en: "Account & privacy" },
  other: { label_zh: "其他咨询", label_en: "Other inquiry" },
};

const INCIDENT_KIND_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  damage: { label_zh: "库内损坏", label_en: "In-warehouse damage" },
  loss: { label_zh: "丢失短少", label_en: "Loss / shortage" },
  misroute: { label_zh: "错分错发", label_en: "Misrouted item" },
  expiry_disposal: { label_zh: "逾期处置", label_en: "Overdue disposal" },
};

export function AdminCustomersDirectory({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const searchParams = useSearchParams();
  const urlQ = (searchParams?.get("q") ?? searchParams?.get("query") ?? "").trim();
  const [q, setQ] = useState(urlQ);
  const [searchInput, setSearchInput] = useState(urlQ);
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [resolveResult, setResolveResult] = useState<Row | null>(null);
  const [resolveErr, setResolveErr] = useState("");

  useEffect(() => {
    setQ(urlQ);
    setSearchInput(urlQ);
    setPage(1);
  }, [urlQ]);

  const params = new URLSearchParams({ status: statusFilter, page: String(page), limit: "30" });
  if (q) params.set("q", q);
  const { data, error, reload } = useLoad(`/staff/admin/customers?${params.toString()}`);
  const rows: Row[] = data?.rows ?? [];

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("客户档案与业务全景中心", "Customer Directory & Account Overview")}</h1>
          <p className="muted">
            {copy(
              "按专属收件码、邮箱、昵称或关联订单号查询客户；点击进入完整客户工作台查看全部订单、在库样品、确认样、财务账单与客服记录。",
              "Search customers by receiving code, email, name, or order number; open any customer workspace to view orders, stored items, golden samples, billing, and support records.",
            )}
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{copy("刷新客户列表", "Refresh list")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}

      <form
        className="admin-toolbar"
        onSubmit={e => {
          e.preventDefault();
          setQ(searchInput.trim());
          setPage(1);
        }}
      >
        <label>
          {copy("检索收件码 / 邮箱 / 昵称 / 订单号", "Search receiving code / email / name / order")}
          <input
            type="search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder={copy("例如 QCW56084 / @ / QW261121835", "e.g. QCW56084 / @ / QW261121835")}
          />
        </label>
        <label>
          {copy("账号状态", "Account status")}
          <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value); setPage(1); }}>
            <option value="all">{copy("全部状态", "All statuses")}</option>
            <option value="active">{copy("正常启用", "Active")}</option>
            <option value="restricted">{copy("受限管控", "Restricted")}</option>
            <option value="disabled">{copy("已停用", "Disabled")}</option>
            <option value="closed">{copy("已注销", "Closed")}</option>
          </select>
        </label>
        <div className="actions">
          <button type="submit" className="button primary sm">{copy("查找客户", "Search")}</button>
          <button type="button" className="button sm" onClick={() => { setSearchInput(""); setQ(""); setStatusFilter("all"); setPage(1); }}>{copy("重置", "Reset")}</button>
        </div>
      </form>

      <Panel
        title={copy("专属收件码归属与宽限期核查", "Receiving Code Attribution & Grace Lookup")}
        subtitle={copy("核查在途包裹或旧收件码是否仍在归属宽限期内（收件码仅用于物流归属识别，不构成客户登录凭证）。", "Check whether a receiving code is active or within its rotated in-transit grace window (physical attribution only; never grants sign-in access).")}
      >
        <Form
          inline
          label={copy("核查收件码", "Resolve Code")}
          run={async (f) => {
            setResolveErr("");
            try {
              const res = await request(`/staff/admin/receiving-codes/resolve?code=${encodeURIComponent(text(f, "code"))}`);
              setResolveResult(res);
            } catch (e) {
              setResolveErr(e instanceof Error ? e.message : copy("查询失败", "Lookup failed"));
              setResolveResult(null);
            }
          }}
        >
          <label>{copy("客户收件码", "Receiving Code")}<input name="code" required minLength={4} maxLength={64} placeholder="QCW56084" /></label>
        </Form>
        {resolveErr && <ErrorBlock error={resolveErr} />}
        {resolveResult && (
          <div className="row wrap small" style={{ marginTop: 8, gap: 8 }}>
            <Tag tone={resolveResult.matched ? (resolveResult.accepts_in_transit_parcel ? "green" : "yellow") : "gray"}>
              {resolveResult.matched
                ? copy(`已匹配 · 状态: ${String(resolveResult.status ?? "active")}`, `Matched · Status: ${String(resolveResult.status ?? "active")}`)
                : copy("未匹配到该收件码", "No matching receiving code")}
            </Tag>
            {resolveResult.matched && (
              <>
                <Tag tone={resolveResult.accepts_in_transit_parcel ? "green" : "red"}>
                  {resolveResult.accepts_in_transit_parcel ? copy("允许签收在途件", "Accepts in-transit parcels") : copy("拒收在途件", "In-transit grace closed")}
                </Tag>
                <span className="code">{copy("组织", "Org")}: {String(resolveResult.org_id ?? "—")}</span>
                {resolveResult.in_transit_grace_until && (
                  <span>{copy("宽限截止", "Grace until")}: {stamp(String(resolveResult.in_transit_grace_until))}</span>
                )}
              </>
            )}
          </div>
        )}
      </Panel>

      <Panel title={copy("注册客户台账", "Registered Customers")} subtitle={copy(`共匹配 ${data?.total ?? 0} 位客户`, `Matched ${data?.total ?? 0} customer(s)`)}>
        {!data && !error && <p role="status">{copy("正在读取客户档案…", "Loading customer records…")}</p>}
        {data && rows.length === 0 && (
          <EmptyState
            kind={q || statusFilter !== "all" ? "filtered" : "empty"}
            title={copy("未匹配到符合条件的客户", "No matching customers")}
            description={copy("请确认收件码（QCW56084）或邮箱拼写，或清除过滤条件查看全部客户。", "Check the receiving code (e.g. QCW56084) or email, or clear filters to show all customers.")}
            actionLabel={copy("查看全部客户", "View all customers")}
            onAction={() => { setSearchInput(""); setQ(""); setStatusFilter("all"); setPage(1); }}
          />
        )}
        {data && rows.length > 0 && (
          <>
            <Table
              headers={[
                copy("专属收件码", "Receiving Code"),
                copy("邮箱与名称", "Email & Name"),
                copy("账号状态", "Status"),
                copy("订单 / 在办", "Orders / Active"),
                copy("在库样品 / 确认样", "Stored / Samples"),
                copy("待处理工单", "Open Tickets"),
                copy("累计实付 / 已退", "Paid / Refunded"),
                copy("最近下单", "Last Order"),
                copy("详情", "Details"),
              ]}
              rows={rows.map(c => [
                <Link key="rc" href={`/admin/customers/${c.id}`}><strong className="code nowrap">{c.receiving_code}</strong></Link>,
                <div key="em" className="cell-stack">
                  <span>{c.email ?? copy("未绑定邮箱", "No email bound")}</span>
                  <small>{c.display_name ?? "—"} · {copy("邮件状态：", "Email delivery: ")}{c.email_delivery_state ?? copy("正常", "normal")}</small>
                </div>,
                <BizTag key="st" dict={USER_STATUS_ZH} value={c.status} />,
                <div key="ord" className="cell-stack nowrap">
                  <strong>{copy(`总 ${c.order_count} 单`, `${c.order_count} total`)}</strong>
                  <small>{c.active_order_count > 0 ? copy(`进行中 ${c.active_order_count}`, `${c.active_order_count} active`) : copy("无进行中", "None active")}</small>
                </div>,
                <span key="it" className="nowrap">{copy(`在库 ${c.stored_item_count} · 确认样 ${c.reference_count}`, `Stored ${c.stored_item_count} · Ref ${c.reference_count}`)}</span>,
                c.open_ticket_count > 0 ? <Tag key="tk" tone="yellow">{copy(`${c.open_ticket_count} 条待处理`, `${c.open_ticket_count} open`)}</Tag> : <span key="tk" className="muted">{copy("无", "None")}</span>,
                data.financial_restricted
                  ? <span key="fin" className="muted">{copy("仅财务/超管可见", "Finance / Super Admin only")}</span>
                  : (
                    <div key="fin" className="cell-stack">
                      <Money cents={c.total_paid_cents} align="left" />
                      {c.total_refunded_cents > 0 && <small>{copy("已退", "Refunded")} <Money cents={c.total_refunded_cents} align="left" /></small>}
                    </div>
                  ),
                <span key="lo" className="nowrap">{c.last_order_at ? stamp(c.last_order_at, true) : stamp(c.created_at, true)}</span>,
                <Link key="go" className="button sm nowrap" href={`/admin/customers/${c.id}`}>{copy("客户工作台 →", "Workspace →")}</Link>,
              ])}
            />
            {(page > 1 || data.has_more) && (
              <div className="actions" style={{ marginTop: 12 }}>
                <button type="button" className="button sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{copy("上一页", "Previous")}</button>
                <span className="small">{copy(`第 ${page} 页`, `Page ${page}`)}</span>
                <button type="button" className="button sm" disabled={!data.has_more} onClick={() => setPage(p => p + 1)}>{copy("下一页", "Next")}</button>
              </div>
            )}
          </>
        )}
      </Panel>

      {actor.roles?.some((role: string) => role === "support" || role === "super_admin") &&
        <Panel title={copy("隐私请求与关户", "Privacy Requests & Account Closure")} subtitle={copy("由客服核验身份与未结义务，独立审批后按类别执行。", "Support verifies identity and open obligations before independent approval by category.")}>
          <Link className="button sm" href="/admin/privacy">{copy("进入隐私工作台", "Open Privacy Desk")}</Link>
        </Panel>}
    </>
  );
}

export function AdminCustomerDetail({ id, actor }: { id: string; actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const { data, error, reload } = useLoad(`/staff/admin/customers/${id}`);
  const [tab, setTab] = useState("orders");
  const [notice, setNotice] = useState("");
  const p = data?.profile;
  const s = data?.summary;
  const isSuperAdmin = Boolean(actor.roles?.includes("super_admin"));

  const pickLabel = (
    biMap: Record<string, { label_zh: string; label_en: string }>,
    zhFallbackMap: Record<string, string>,
    key?: string | null,
  ) => {
    if (!key) return "—";
    const entry = biMap[key];
    if (entry) return isZh ? entry.label_zh : entry.label_en;
    return isZh ? (zhFallbackMap[key] ?? key) : key;
  };

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href="/admin/customers">{copy("← 返回客户档案目录", "← Back to customer directory")}</Link>
          <h1 style={{ marginTop: 6 }}>
            {copy("客户详情工作台", "Customer Workspace")} · <span className="code">{p?.receiving_code ?? `#${id.slice(0, 8)}`}</span>
          </h1>
          {p && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={USER_STATUS_ZH} value={p.status} />
              <span>{p.email ?? "—"}</span>
              {p.email_delivery_state && ["bounced", "complained"].includes(p.email_delivery_state) && (
                <Tag tone="red">{copy(`邮箱投递抑制：${p.email_delivery_state}`, `Email suppressed: ${p.email_delivery_state}`)}</Tag>
              )}
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{copy("刷新档案", "Refresh")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在聚合并加载客户全链路业务数据…", "Aggregating customer account history…")}</p>}

      {data && p && (
        <>
          {notice && <StatusBanner tone="success" title={copy("账号变更已记录", "Account update recorded")}>{notice}</StatusBanner>}

          <div className="metric-strip" aria-label={copy("客户业务摘要", "Customer summary")}>
            <div className="metric">
              <span>{copy("累计质检订单 / 在办", "Inspection Orders / Active")}</span>
              <strong>{s.order_count} / {s.active_inspection_count}</strong>
              <small>{copy(`已发布报告 ${s.published_report_count} 份`, `Published reports: ${s.published_report_count}`)}</small>
            </div>
            <div className="metric">
              <span>{copy("当前在库样品 / 确认样", "Stored Items / Golden Samples")}</span>
              <strong>{s.stored_item_count} / {s.reference_count}</strong>
              <small>{copy(`包裹记录 ${(data.parcels ?? []).length} 个`, `${(data.parcels ?? []).length} parcel(s)`)}</small>
            </div>
            <div className="metric">
              <span>{copy("累计实付 / 已退款", "Total Paid / Refunded")}</span>
              <strong>
                {data.financial_restricted ? copy("受限", "Restricted") : <Money cents={s.paid_cents} align="left" />}
              </strong>
              <small>
                {data.financial_restricted ? copy("仅财务与超管可见资金明细", "Visible to Finance & Super Admin only") : <>{copy("已退", "Refunded")} <Money cents={s.refunded_cents} align="left" /></>}
              </small>
            </div>
            <div className="metric">
              <span>{copy("待处理工单 / 历史通知", "Open Tickets / Notifications")}</span>
              <strong>{s.open_ticket_count} / {(data.notifications ?? []).length}</strong>
              <small>{copy(`库内事故 ${(data.incidents ?? []).length} 起`, `${(data.incidents ?? []).length} incident(s)`)}</small>
            </div>
          </div>

          <Panel title={copy("身份资料、收件编码与登录绑定", "Identity, Receiving Code & Sign-In Bindings")}>
            <dl className="admin-kv-grid">
              <div className="admin-kv-item"><dt>{copy("用户 UUID", "User UUID")}</dt><dd><CopyId value={p.id} /></dd></div>
              <div className="admin-kv-item"><dt>{copy("组织 UUID / 类型", "Organization UUID / Name")}</dt><dd><CopyId value={p.org_id} /> · {p.org_name}</dd></div>
              <div className="admin-kv-item"><dt>{copy("永久专属收件码", "Permanent Receiving Code")}</dt><dd><CopyId value={p.receiving_code} short={false} /></dd></div>
              <div className="admin-kv-item"><dt>{copy("主登录邮箱与认证", "Primary Email & Verification")}</dt><dd>{p.email ?? "—"} ({p.email_verified_at ? copy("已验证", "Verified") : copy("未验证", "Unverified")})</dd></div>
              <div className="admin-kv-item"><dt>{copy("已绑定登录方式", "Sign-In Providers")}</dt><dd>{(p.auth_identities ?? []).map((ai: Row) => ai.provider).join(" / ") || "email_otp"}</dd></div>
              <div className="admin-kv-item"><dt>{copy("注册与时区偏好", "Registered & Timezone")}</dt><dd>{stamp(p.created_at, true)} · {p.timezone ?? "UTC"}</dd></div>
            </dl>
            {isSuperAdmin && p.status !== "closed" && (
              <>
                <hr className="divider" />
                <Form
                  inline
                  key={`cust-status-${p.id}-${p.status}`}
                  label={copy("更新客户账号状态", "Update Customer Status")}
                  run={async f => {
                    const nextStatus = text(f, "status");
                    const reason = text(f, "reason");
                    await request(`/staff/users/${p.id}/status`, "POST", { status: nextStatus, reason });
                    setNotice(
                      nextStatus === "disabled"
                        ? copy("客户账号已停用并吊销所有活跃登录会话。", "Customer account disabled and all active sessions revoked.")
                        : nextStatus === "restricted"
                          ? copy("客户账号已限制新建订单与付款，保留在途订单查收。", "Customer account restricted: new orders and payments blocked while in-transit inspection access remains.")
                          : copy("客户账号状态已恢复为正常启用。", "Customer account status restored to active.")
                    );
                    reload();
                  }}
                >
                  <Select
                    name="status"
                    label={copy("目标风控状态", "Target Risk Status")}
                    value={p.status}
                    choices={[
                      { id: "active", label: copy("正常启用 (active)", "Active (active)") },
                      { id: "restricted", label: copy("限制新单与付款，保留查收 (restricted)", "Restricted: block new orders/payments (restricted)") },
                      { id: "disabled", label: copy("停用并撤销全部会话 (disabled)", "Disabled: revoke all sessions (disabled)") },
                    ]}
                  />
                  <Field name="reason" label={copy("变更依据与审批原因（审计必填）", "Audit reason (required)")} />
                </Form>
                <hr className="divider" />
                <Form
                  inline
                  key={`rec-rotate-${p.id}-${p.receiving_code}`}
                  label={copy("受控更换专属收件码 (MFA)", "Controlled Receiving Code Rotation (MFA)")}
                  run={async f => {
                    const res = await request(`/staff/admin/customers/${p.org_id}/receiving-code/rotate`, "POST", {
                      reason: text(f, "rotate_reason"),
                      in_transit_grace_days: 180,
                    });
                    setNotice(
                      copy(
                        `收件码已从 ${res.previous_code?.receiving_code ?? p.receiving_code} 更换为 ${res.active_code?.receiving_code ?? "新码"}，旧码已保留 180 天在途识别并永不复用于他人。`,
                        `Receiving code rotated from ${res.previous_code?.receiving_code ?? p.receiving_code} to ${res.active_code?.receiving_code ?? "new code"}; legacy code retains 180-day in-transit matching and is never reassigned.`,
                      ),
                    );
                    reload();
                  }}
                >
                  <Field name="rotate_reason" label={copy("更换原因（如疑泄露/改名）", "Rotation reason (e.g. suspected leak/rename)")} required />
                </Form>
              </>
            )}
          </Panel>

          <AdminTabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: "orders", label: copy("全部订单与质检", "Orders & QC"), count: (data.orders ?? []).length },
              { id: "items", label: copy("包裹与在库实物", "Parcels & Items"), count: (data.items ?? []).length },
              { id: "references", label: copy("确认样 (Golden Samples)", "Golden Samples"), count: (data.reference_samples ?? []).length },
              { id: "reports", label: copy("已发布报告", "Published Reports"), count: (data.reports ?? []).length },
              { id: "billing", label: copy("支付与退款明细", "Payments & Refunds"), count: (data.payments ?? []).length + (data.refunds ?? []).length },
              { id: "support", label: copy("工单、事故与通知", "Tickets, Incidents & Notices"), count: (data.tickets ?? []).length },
            ]}
          />

          {tab === "orders" && (
            <Panel title={copy("客户全部订单", "All Customer Orders")}>
              <Table
                headers={[
                  copy("订单编号", "Order No."),
                  copy("服务类型", "Service"),
                  copy("委托件数", "Units"),
                  copy("当前阶段", "State"),
                  copy("订单总额", "Total"),
                  copy("报告版本", "Report"),
                  copy("SLA 截止", "SLA Due"),
                  copy("创建时间", "Created"),
                  copy("详情", "Details"),
                ]}
                rows={(data.orders ?? []).map((o: Row) => [
                  <Link key="no" className="code nowrap" href={`/admin/orders/${o.public_no}`}>{o.public_no}</Link>,
                  o.service_title ?? copy("质检服务", "Inspection service"),
                  o.expected_units ?? 0,
                  <BizTag key="st" dict={ORDER_STATE_ZH} value={o.state} />,
                  <Money key="pr" cents={o.price_cents} />,
                  o.report_version ? `v${o.report_version}` : "—",
                  stamp(o.sla_due_at, true),
                  stamp(o.created_at, true),
                  <Link key="go" className="button sm nowrap" href={`/admin/orders/${o.public_no}`}>{copy("订单工作台 →", "Order Desk →")}</Link>,
                ])}
                empty={copy("该客户尚无任何订单。", "This customer has no orders yet.")}
              />
            </Panel>
          )}

          {tab === "items" && (
            <div className="ops-columns">
              <Panel title={copy(`物流预报与入库包裹 (${(data.parcels ?? []).length})`, `Pre-Alerts & Inbound Parcels (${(data.parcels ?? []).length})`)}>
                <Table
                  headers={[copy("入库包裹", "Parcel"), copy("运单号", "Tracking"), copy("承运商", "Carrier"), copy("实收件数", "Received Qty"), copy("关联订单", "Orders"), copy("到货时间", "Arrived")]}
                  rows={(data.parcels ?? []).map((pk: Row) => [
                    pk.package_code ? <Link key="p" className="code" href={`/wh/packages/${pk.package_code}`}>{pk.package_code}</Link> : copy("在途未到仓", "In transit"),
                    <span key="t" className="code">{pk.tracking_norm ?? "—"}</span>,
                    pk.carrier_code ?? "—",
                    pk.received_quantity ?? "—",
                    (pk.order_numbers ?? []).map((no: string) => <Link key={no} className="code" href={`/admin/orders/${no}`}>{no}</Link>),
                    stamp(pk.received_at, true),
                  ])}
                  empty={copy("暂无包裹预报或实收记录。", "No parcel pre-alerts or receiving records.")}
                />
              </Panel>
              <Panel title={copy(`在库及历史实物 (${(data.items ?? []).length})`, `Stored & Historical Items (${(data.items ?? []).length})`)}>
                <Table
                  headers={[copy("实物编码", "Item Code"), copy("来源包裹", "Parcel"), copy("绑定订单", "Order"), copy("保管与核身状态", "Custody & ID State"), copy("库位", "Bin"), copy("活跃处置", "Disposition")]}
                  rows={(data.items ?? []).map((it: Row) => [
                    <Link key="c" className="code" href={`/wh/samples/${it.code}`}>{it.code}</Link>,
                    it.package_code,
                    it.order_no ? <Link key="o" className="code" href={`/admin/orders/${it.order_no}`}>{it.order_no}</Link> : copy("未委托件", "Uncommissioned"),
                    <WarehouseItemLifecycleTags key="s" item={it} compact />,
                    it.location_code ?? "—",
                    it.active_disposition ? pickLabel(DISPOSITION_LABELS, DISPOSITION_ACTION_ZH, it.active_disposition.split(":")[0]) : "—",
                  ])}
                  empty={copy("暂无实物记录。", "No item records.")}
                />
              </Panel>
            </div>
          )}

          {tab === "references" && (
            <Panel title={copy("客户确认样档案 (Golden Samples)", "Golden Sample Custody Records")}>
              <Table
                headers={[copy("实物编号", "Item Code"), copy("确认样状态", "State"), copy("铅封编号", "Seal Code"), copy("确认样专柜库位", "Safe Bin"), copy("有效期至", "Expires"), copy("保管说明", "Condition Note")]}
                rows={(data.reference_samples ?? []).map((rs: Row) => [
                  <Link key="c" className="code" href={`/wh/samples/${rs.item_code}`}>{rs.item_code}</Link>,
                  <Tag key="s" tone={rs.state === "active" ? "green" : "yellow"}>{rs.state}</Tag>,
                  <span key="sl" className="code">{rs.seal_code ?? copy("待铅封", "Pending seal")}</span>,
                  rs.safe_location_code ?? "—",
                  stamp(rs.expires_at, true),
                  rs.condition_note ?? "—",
                ])}
                empty={copy("该客户未保留过任何确认样（Golden Sample）。", "No golden samples retained for this customer.")}
              />
            </Panel>
          )}

          {tab === "reports" && (
            <Panel title={copy("已发布正式质检报告", "Published Inspection Reports")}>
              <Table
                headers={[copy("报告编号", "Report No."), copy("所属订单", "Order"), copy("最新发布版本", "Version"), copy("发布时间", "Published"), copy("操作", "Action")]}
                rows={(data.reports ?? []).map((rp: Row) => [
                  <span key="no" className="code">{rp.public_no}</span>,
                  <Link key="o" className="code" href={`/admin/orders/${rp.order_no}`}>{rp.order_no}</Link>,
                  `v${rp.published_version}`,
                  stamp(rp.published_at, true),
                  <Link key="go" className="button sm" href={`/wh/review/${rp.version_id}`}>{copy("查看/复核报告 →", "Open Report →")}</Link>,
                ])}
                empty={copy("暂无已发布的正式质检报告。", "No published inspection reports.")}
              />
            </Panel>
          )}

          {tab === "billing" && (
            data.financial_restricted ? (
              <EmptyState kind="forbidden" title={copy("财务敏感数据已权限隔离", "Financial details restricted")} description={copy("当前员工账号未分配 finance 或 super_admin 角色，故隐藏客户详细支付与退款流水金额。", "Detailed payment and refund amounts require the finance or super_admin role.")} />
            ) : (
              <div className="ops-columns">
                <Panel title={copy(`客户支付记录 (${(data.payments ?? []).length})`, `Payments (${(data.payments ?? []).length})`)}>
                  <Table
                    headers={[copy("支付单号", "Payment"), copy("用途", "Purpose"), copy("关联订单", "Order"), copy("金额", "Amount"), copy("状态", "State"), copy("已退", "Refunded"), copy("时间", "Time"), copy("详情", "Details")]}
                    rows={(data.payments ?? []).map((py: Row) => [
                      <Link key="id" className="code" href={`/admin/payments/${py.id}`}>{py.display_ref}</Link>,
                      pickLabel(PURPOSE_LABELS, PURPOSE_ZH, py.purpose),
                      py.order_no ? <Link key="o" className="code" href={`/admin/orders/${py.order_no}`}>{py.order_no}</Link> : "—",
                      <Money key="a" cents={py.amount_cents} currency={py.currency} />,
                      <BizTag key="st" dict={PAYMENT_STATE_ZH} value={py.state} />,
                      <Money key="rf" cents={py.refunded_cents} mutedZero />,
                      stamp(py.created_at, true),
                      <Link key="go" className="button sm" href={`/admin/payments/${py.id}`}>{copy("支付详情", "Payment")}</Link>,
                    ])}
                    empty={copy("无支付流水。", "No payments recorded.")}
                  />
                </Panel>
                <Panel title={copy(`客户退款记录 (${(data.refunds ?? []).length})`, `Refunds (${(data.refunds ?? []).length})`)}>
                  <Table
                    headers={[copy("退款单号", "Refund"), copy("原订单", "Order"), copy("退款金额", "Amount"), copy("状态", "State"), copy("原因", "Reason"), copy("时间", "Time"), copy("详情", "Details")]}
                    rows={(data.refunds ?? []).map((rf: Row) => [
                      <Link key="id" className="code" href={`/admin/refunds/${rf.id}`}>{rf.display_ref}</Link>,
                      rf.order_no ? <Link key="o" className="code" href={`/admin/orders/${rf.order_no}`}>{rf.order_no}</Link> : "—",
                      <Money key="a" cents={rf.amount_cents} />,
                      <BizTag key="s" dict={REFUND_STATE_ZH} value={rf.state} />,
                      rf.reason,
                      stamp(rf.created_at, true),
                      <Link key="go" className="button sm" href={`/admin/refunds/${rf.id}`}>{copy("审批详情", "Review")}</Link>,
                    ])}
                    empty={copy("无退款记录。", "No refunds recorded.")}
                  />
                </Panel>
              </div>
            )
          )}

          {tab === "support" && (
            <div className="ops-columns">
              <Panel title={copy(`工单与库存事故 (${(data.tickets ?? []).length} / ${(data.incidents ?? []).length})`, `Tickets & Incidents (${(data.tickets ?? []).length} / ${(data.incidents ?? []).length})`)}>
                <Table
                  headers={[copy("工单号", "Ticket No."), copy("分类", "Category"), copy("主题", "Subject"), copy("状态", "State"), copy("关联订单", "Order"), copy("操作", "Action")]}
                  rows={(data.tickets ?? []).map((k: Row) => [
                    <Link key="id" className="code" href={`/admin/tickets/${k.id}`}>{k.public_no}</Link>,
                    pickLabel(TICKET_CATEGORY_LABELS, TICKET_CATEGORY_ZH, k.category),
                    k.subject,
                    <BizTag key="st" dict={TICKET_STATE_ZH} value={k.state} />,
                    k.order_no ? <Link key="o" className="code" href={`/admin/orders/${k.order_no}`}>{k.order_no}</Link> : "—",
                    <Link key="go" className="button sm" href={`/admin/tickets/${k.id}`}>{copy("进入工单", "Open Ticket")}</Link>,
                  ])}
                  empty={copy("该客户无客服工单。", "No support tickets for this customer.")}
                />
                {(data.incidents ?? []).length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <strong className="small">{copy(`库内丢损与事故 (${data.incidents.length})：`, `Warehouse Incidents (${data.incidents.length}):`)}</strong>
                    <Table
                      headers={[copy("工单号", "Incident No."), copy("实物", "Item"), copy("类型", "Kind"), copy("状态", "State"), copy("操作", "Action")]}
                      rows={data.incidents.map((ic: Row) => [
                        <span key="no" className="code">{ic.ticket_no}</span>,
                        ic.item_code,
                        pickLabel(INCIDENT_KIND_LABELS, INCIDENT_KIND_ZH, ic.kind),
                        <BizTag key="st" dict={INCIDENT_STATE_ZH} value={ic.state} />,
                        <Link key="go" className="button sm" href={`/admin/incidents/${ic.id}`}>{copy("事故详情 →", "Incident →")}</Link>,
                      ])}
                    />
                  </div>
                )}
              </Panel>
              <Panel title={copy(`客户站内通知历史 (${(data.notifications ?? []).length})`, `Notification History (${(data.notifications ?? []).length})`)}>
                <Table
                  headers={[copy("通知模板", "Template"), copy("关联订单", "Order"), copy("已读状态", "Read Status"), copy("发送时间", "Sent At")]}
                  rows={(data.notifications ?? []).map((n: Row) => [
                    <span key="t" className="code">{n.template}</span>,
                    n.order_no ? <Link key="o" className="code" href={`/admin/orders/${n.order_no}`}>{n.order_no}</Link> : "—",
                    n.read_at ? <Tag key="r" tone="green">{copy("已读", "Read")}</Tag> : <Tag key="r" tone="yellow">{copy("未读", "Unread")}</Tag>,
                    stamp(n.created_at, true),
                  ])}
                  empty={copy("暂无站内通知。", "No in-app notifications.")}
                />
              </Panel>
            </div>
          )}
        </>
      )}
    </>
  );
}
