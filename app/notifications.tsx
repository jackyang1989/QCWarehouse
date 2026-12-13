"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { useSearchParams } from "next/navigation";
import { useId, useRef, useState } from "react";
import { PlatformIcon } from "./chrome";
import type { Actor } from "../packages/core/common";
import { t } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { billingChargePath, billingQuotePath } from "../packages/core/portal-routes";
import { Action, Empty, ErrorBlock, Field, Form, Panel, request, Tag, Table, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const noticeTitles: Record<string, string> = {
  "account.registered": "Your workspace is ready",
  "reference.sealed": "Your Golden Sample is active",
  "ticket.reply": "Support has replied to your case",
  "ticket.created": "New support case created",
  "ticket.customer_replied": "Customer replied on support case",
  "report.published": "Your inspection report is ready",
  "report.amended": "An updated report has been published",
  "payment.confirmed": "Payment confirmed",
  "refund.succeeded": "Your refund was processed",
  "refund.failed": "Your refund requires follow-up",
  "package.received": "The warehouse received your parcel",
  "order.ready": "Your items are ready for inspection",
  "order.held": "Order placed on hold for confirmation",
  "order.resumed": "Inspection order resumed",
  "incident.resolved": "Warehouse incident resolved",
  "order.identity_mismatch": "Action required: Sample identity mismatch detected",
  "order.cancelled": "Inspection cancelled",
  "dispatch.quoted": "Your shipping quote is ready",
  "storage.quoted": "Your storage extension quote is ready",
  "quote.offered": "A manual inspection quote is ready",
  "shipment.handed_over": "Your parcel has been handed to the carrier",
  "shipment.return_received": "Returned items have been received at the warehouse",
  "tracking.exception_opened": "Carrier reported a delivery exception",
  "email.delivery_failed": "We couldn't deliver email to this address",
  "email.channel_degraded": "Transactional email channel alert",
  "owner.legal_entity_activated": "Default legal entity activated",
  "owner.legal_entity_retired": "Legal entity retired",
  "owner.merchant_instance_changed": "Merchant instance configuration updated",
  "staff.invited": "Staff activation invitation sent",
  "staff.activated": "Staff account activated",
  "staff.sessions_revoked": "Staff active sessions revoked",
  "staff.offboarded": "Staff offboarding completed",
  "staff.handover_assigned": "Work handover assigned",
  "staff.role_changed": "Staff role permissions updated",
};

function customerHrefForNotice(notice: Row): string | null {
  if (typeof notice.cta_path === "string" && notice.cta_path.startsWith("/") && !notice.cta_path.startsWith("/admin")) {
    return notice.cta_path;
  }
  return notice.case_id
    ? "/support/cases/" + notice.case_id
    : notice.report_version && notice.order_number
      ? "/orders/" + notice.order_number + "/report/versions/" + notice.report_version
      : notice.quote_id
        ? billingQuotePath(notice.quote_id)
        : notice.template === "storage.quoted"
          ? "/account/billing"
          : notice.item_code
            ? "/items?item=" + encodeURIComponent(notice.item_code)
            : notice.shipment_id
              ? "/shipments/" + notice.shipment_id
              : notice.advice_id
                ? "/parcels/" + notice.advice_id
                : notice.charge_id
                  ? billingChargePath(notice.charge_id)
                  : notice.order_number
                    ? "/orders/" + notice.order_number + (notice.template === "quote.offered" ? "#manual-quote-request" : "")
                    : notice.template === "account.registered" || notice.template === "email.delivery_failed"
                      ? "/account"
                      : notice.template === "payment.confirmed" || notice.template === "dispatch.quoted"
                        ? "/account/billing"
                        : null;
}

function channelTone(state: string): "green" | "yellow" | "red" | "blue" | "outline" {
  if (state === "read" || state === "delivered") return "green";
  if (state === "bounced" || state === "complained" || state === "failed") return "red";
  if (state === "unknown" || state === "deferred" || state === "suppressed") return "yellow";
  return "blue";
}

function UpdatesTable({
  notices,
  onRead,
  onSelect,
}: {
  notices: Row[];
  onRead: () => void;
  onSelect?: (id: string) => void;
}) {
  const { locale } = useLocale();
  const copy = (en:string, zh:string)=>locale==="zh-CN"?zh:en;
  const stamp = useWorkspaceStamp();
  return (
    <>
      {notices.length ? (
        <Table
          headers={locale==="zh-CN"?["消息","渠道","收到时间","状态",""]:["Update","Channels","Received","Status",""]}
          rows={notices.map((notice) => {
            const href = customerHrefForNotice(notice);
            const title = (notice.title_snapshot as string | null) ?? noticeTitles[notice.template] ?? "Account update";
            const channels = Array.isArray(notice.channel_deliveries) ? (notice.channel_deliveries as Row[]) : [];
            return [
              <span className="cell-stack" key={notice.id}>
                <span style={{ fontWeight: notice.read_at ? 500 : 750 }}>
                  {notice.is_test ? <Tag tone="yellow">[TEST]</Tag> : null} {title}
                </span>
                {notice.body_snapshot && <small className="muted">{String(notice.body_snapshot)}</small>}
                {notice.item_code && <small className="code">{notice.item_code}</small>}
                {notice.parcel_tracking_number && (
                  <small>
                    Tracking <span className="code">{notice.parcel_tracking_number}</span>
                  </small>
                )}
                {notice.case_number && (
                  <small>
                    Case <span className="code">{notice.case_number}</span>
                  </small>
                )}
                {notice.order_number && (
                  <small>
                    Order <span className="code">{notice.order_number}</span>
                    {notice.report_version ? ` · Report v${notice.report_version}` : ""}
                  </small>
                )}
              </span>,
              <div className="actions" style={{ flexWrap: "wrap", gap: 4 }}>
                {channels.length > 0 ? (
                  channels.map((ch) => (
                    <Tag key={`${notice.id}-${ch.channel}`} tone={channelTone(String(ch.state))}>
                      {String(ch.channel)}: {String(ch.state)}
                    </Tag>
                  ))
                ) : (
                  <Tag tone="outline">in_app: {notice.read_at ? "read" : "delivered"}</Tag>
                )}
              </div>,
              stamp(notice.created_at),
              notice.read_at ? copy("Read", "已读") : copy("Unread", "未读"),
              <div className="actions">
                {onSelect && (
                  <button type="button" className="button sm" onClick={() => onSelect(String(notice.id))}>
                    Details
                  </button>
                )}
                {href && (
                  <Link
                    href={href}
                    onClick={() => {
                      if (!notice.read_at) {
                        void request("/me/notifications/" + notice.id + "/read", "POST", {}).then(onRead).catch(() => {});
                      }
                    }}
                  >
                    Open
                  </Link>
                )}
                {!notice.read_at && (
                  <Action
                    run={async () => {
                      await request("/me/notifications/" + notice.id + "/read", "POST", {});
                      onRead();
                    }}
                  >
                    Mark as read
                  </Action>
                )}
              </div>,
            ];
          })}
        />
      ) : (
        <Empty>{copy("No updates yet.", "暂无消息。")}</Empty>
      )}
    </>
  );
}

export function RecentUpdates({ notices, onRead }: { notices: Row[]; onRead: () => void }) {
  const { locale } = useLocale();
  return (
    <Panel title={locale==="zh-CN"?"最近动态":"Recent activity"}>
      <UpdatesTable notices={notices.slice(0, 5)} onRead={onRead} />
      <Link href="/account/notifications">{locale==="zh-CN"?"查看全部消息 →":"View all notifications →"}</Link>
    </Panel>
  );
}

export function NotificationInbox() {
  const search = useSearchParams();
  const params = new URLSearchParams();
  const cat = search.get("category") ?? "all";
  const unread = search.get("unread") === "1";
  const before = search.get("before");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Row | null>(null);

  if (unread) params.set("unread", "1");
  if (cat !== "all") params.set("category", cat);
  if (before) params.set("before", before);
  const { data, error, reload } = useLoad("/me/notifications" + (params.size ? "?" + params : ""));
  const whatsapp = useLoad("/me/whatsapp");
  const [waNotice, setWaNotice] = useState("");

  function firstPage(category: string, onlyUnread: boolean) {
    const first = new URLSearchParams();
    if (category !== "all") first.set("category", category);
    if (onlyUnread) first.set("unread", "1");
    return "/account/notifications" + (first.size ? "?" + first : "");
  }

  async function openDetail(id: string) {
    setSelectedId(id);
    const res = await request("/me/notifications/" + id);
    setDetail(res as Row);
  }

  const next = new URLSearchParams(params);
  if (data?.next_before) next.set("before", data.next_before);

  return (
    <>
      <div className="page-head">
        <Link href="/account">← Account</Link>
        <h1>Notifications</h1>
        <p className="muted">
          Find updates about reports, payments, parcels, security notices, and support cases. Marking a message as read does not close{" "}
          <Link href="/actions">Action Required</Link>.
        </p>
      </div>
      <Panel title={unread ? "Unread updates" : "All updates"}>
        <div className="actions" style={{ flexWrap: "wrap" }}>
          <Link className="button sm" href={firstPage(cat, false)} aria-current={!unread ? "page" : undefined}>
            All
          </Link>
          <Link className="button sm" href={firstPage(cat, true)} aria-current={unread ? "page" : undefined}>
            Unread{data ? ` (${data.unread_count})` : ""}
          </Link>
          {(data?.unread_count ?? 0) > 0 && (
            <Action
              sm
              primary
              run={async () => {
                await request("/me/notifications/read-all", "POST", {});
                reload();
              }}
            >
              Mark all read
            </Action>
          )}
          <button className="button sm" type="button" onClick={reload}>
            Refresh
          </button>
        </div>
        <div className="actions" style={{ marginTop: 8, flexWrap: "wrap" }}>
          {(
            [
              ["all", "All Categories"],
              ["orders", "Orders"],
              ["reports", "Reports"],
              ["parcels", "Parcels & Tracking"],
              ["billing", "Billing & Quotes"],
              ["support", "Support & Account"],
              ["security", "Security"],
              ["announcements", "Announcements"],
            ] as const
          ).map(([cid, clabel]) => (
            <Link
              key={cid}
              href={firstPage(cid, unread)}
              aria-current={cat === cid ? "page" : undefined}
              className={"button sm" + (cat === cid ? " primary" : "")}
            >
              {clabel}
            </Link>
          ))}
        </div>
        {error && <ErrorBlock error={error} />}
        {!data && !error && <p role="status">Loading updates…</p>}
        {data && !error && <UpdatesTable notices={data.rows} onRead={reload} onSelect={(id) => void openDetail(id)} />}
        <div className="actions">
          {before && <Link href={firstPage(cat, unread)}>Back to first page</Link>}
          {!error && data?.next_before && <Link href={"/account/notifications?" + next}>Older updates →</Link>}
        </div>
      </Panel>

      <Panel
        title="WhatsApp Notifications (Optional · Isolated from Shipping Phones)"
        subtitle="Only verified opt-in WhatsApp numbers receive approved Meta notifications. Withdrawal stops future optional sends immediately."
      >
        {whatsapp.error && <ErrorBlock error={whatsapp.error} />}
        {waNotice && <p className="notice" role="status">{waNotice}</p>}
        {whatsapp.data && (
          <>
            <div className="actions" style={{ marginBottom: 10, flexWrap: "wrap" }}>
              <Tag tone={whatsapp.data.channel_available ? "green" : "yellow"}>
                Platform Channel: {String(whatsapp.data.channel_status ?? "unconfigured")}
              </Tag>
              <Tag tone={whatsapp.data.contact?.verification_status === "verified" ? "green" : "gray"}>
                Phone: {whatsapp.data.contact ? `${whatsapp.data.contact.masked_phone} (${whatsapp.data.contact.verification_status})` : "Not registered"}
              </Tag>
              <Tag tone={whatsapp.data.contact?.consent_status === "granted" ? "green" : "gray"}>
                Consent: {String(whatsapp.data.contact?.consent_status ?? "not_granted")}
              </Tag>
            </div>
            <Form
              label="Save / update WhatsApp phone (E.164)"
              run={async (f) => {
                await request("/me/whatsapp", "PUT", { phone_e164: text(f, "phone_e164") });
                setWaNotice("WhatsApp number saved (unverified until verification completes).");
                whatsapp.reload();
              }}
            >
              <Field label="International WhatsApp number (+E.164)" name="phone_e164" />
            </Form>
            {whatsapp.data.contact && (
              <div className="actions" style={{ marginTop: 8 }}>
                {whatsapp.data.contact.verification_status === "verified" && whatsapp.data.contact.consent_status !== "granted" && (
                  <Action
                    primary
                    sm
                    run={async () => {
                      await request("/me/whatsapp/consent", "POST", { action: "grant", purpose: "order_and_billing" });
                      setWaNotice("WhatsApp notification consent granted.");
                      whatsapp.reload();
                    }}
                  >
                    Enable WhatsApp notifications
                  </Action>
                )}
                {whatsapp.data.contact.consent_status === "granted" && (
                  <Action
                    sm
                    run={async () => {
                      await request("/me/whatsapp/consent", "POST", { action: "withdraw" });
                      setWaNotice("WhatsApp notification consent withdrawn and queued optional messages suppressed.");
                      whatsapp.reload();
                    }}
                  >
                    Withdraw WhatsApp consent
                  </Action>
                )}
              </div>
            )}
          </>
        )}
      </Panel>

      {selectedId && detail && (
        <Panel title={`Notification Detail: ${String(detail.title ?? detail.template)}`}>
          <p>{String(detail.body_snapshot ?? "")}</p>
          <p className="muted small">
            Template: <code className="code">{String(detail.template)}</code> · Locale:{" "}
            <code className="code">{String(detail.locale)}</code> · Action Required stays open until resolved in workflow.
          </p>
          <div className="actions">
            {detail.action_path && (
              <Link className="button primary sm" href={String(detail.action_path)}>
                Open target record
              </Link>
            )}
            <button type="button" className="button sm" onClick={() => setSelectedId(null)}>
              Close
            </button>
          </div>
        </Panel>
      )}
    </>
  );
}

/**
 * Top-bar personal notification bell rendered across customer, warehouse, and admin workspaces (§65.5).
 * Opening the preview popover NEVER auto-marks notifications as read.
 */
export function WorkspaceNotificationBell({
  area,
  actor,
  locale,
}: {
  area: "customer" | "warehouse" | "admin";
  actor: Actor;
  locale: EnabledLocale;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialogId = useId();
  const endpoint = area === "customer" ? "/me/notifications" : "/staff/me/notifications";
  const inboxHref = area === "customer" ? "/account/notifications" : area === "warehouse" ? "/wh/notifications" : "/admin/notifications";
  const { data, error, refreshing, reload } = useLoad(endpoint);
  const source = data?.rows ?? data?.notifications;
  const count = data?.unread_count;
  const available = !error && Array.isArray(source) && Number.isSafeInteger(count) && count >= 0;
  const unreadCount: number | null = available ? count : null;
  const rows: Row[] = available ? source.slice(0, 5) : [];
  const label = t(locale, "bell.label");
  const status = unreadCount === null ? t(locale,refreshing?"bell.loading":"bell.unavailable")
    : t(locale, "bell.unreadCount", { count: unreadCount });

  function close() {
    setOpen(false);
    trigger.current?.focus({preventScroll:true});
  }

  if (!actor) return null;
  return (
    <div className="workspace-bell"
      onBlur={event=>{
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event=>{
        if (open && event.key==="Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      <button type="button" className="button sm" ref={trigger}
        aria-expanded={open} aria-haspopup="dialog" aria-controls={open?dialogId:undefined}
        aria-label={label+": "+status} title={status}
        onClick={() => {
          if (!open) reload();
          setOpen(!open);
        }}>
        <PlatformIcon name="notifications"/>
        <span className="workspace-bell-label">{label}</span>
        {unreadCount !== null && unreadCount > 0 && <Tag tone="yellow">{unreadCount>99?"99+":unreadCount}</Tag>}
      </button>
      {open && (
        <div className="panel workspace-notice-preview" id={dialogId} role="dialog" aria-label={label}>
          <div className="row">
            <strong>{label}{unreadCount!==null && " ("+unreadCount+")"}</strong>
            <button type="button" className="button sm" autoFocus ref={closeButton}
              aria-label={t(locale,"bell.close")} onClick={close}>×</button>
          </div>
          {unreadCount===null ? refreshing ? <p role="status">{status}</p> : <>
            <p role="alert">{status}</p>
            <button type="button" className="button sm" onClick={()=>{
              closeButton.current?.focus({preventScroll:true});
              reload();
            }}>{t(locale,"workspace.retry")}</button>
          </> : rows.length === 0 ? (
            <p className="muted small">{t(locale, "bell.empty")}</p>
          ) : (
            <ul>
              {rows.map(r=>{
                const path=r.action_path ?? (area==="customer" ? customerHrefForNotice(r) : null);
                const href=typeof path==="string" && path.startsWith("/") && !path.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(path)
                  ? path : inboxHref;
                const original=r.title || r.title_snapshot;
                const title=original || noticeTitles[r.template] || t(locale,"bell.untitled");
                const language=original ? r.locale : noticeTitles[r.template] ? "en-US" : locale;
                return <li key={String(r.id)}>
                  <div lang={language==="zh-CN"||language==="en-US"?language:undefined} className={r.read_at?"":"strong"}>{String(title)}</div>
                  {href!==inboxHref && <Link href={href} onClick={()=>setOpen(false)}>{t(locale,"bell.openRecord")}</Link>}
                </li>;
              })}
            </ul>
          )}
          <Link className="button primary sm" href={inboxHref} onClick={()=>setOpen(false)}>
            {t(locale, "bell.openInbox")}
          </Link>
        </div>
      )}
    </div>
  );
}

export function StaffNotificationInbox({
  actor,
  area,
}: {
  actor: Actor;
  area: "warehouse" | "admin";
}) {
  const stamp = useWorkspaceStamp();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [category, setCategory] = useState("all");
  const [selected, setSelected] = useState<Row | null>(null);
  const [historyFilterChannel, setHistoryFilterChannel] = useState("all");
  const [commDetail, setCommDetail] = useState<Row | null>(null);

  const isSuperAdmin = actor.roles.includes("super_admin");
  const canReadScopedHistory = isSuperAdmin || actor.roles.includes("support");

  const params = new URLSearchParams();
  if (unreadOnly) params.set("unread", "1");
  if (category !== "all") params.set("category", category);
  const { data, error, reload } = useLoad("/staff/me/notifications" + (params.size ? "?" + params : ""));
  const historyUrl = canReadScopedHistory ? `/staff/admin/communications/history?channel=${historyFilterChannel}` : null;
  const historyLoad = useLoad(historyUrl);
  const overviewLoad = useLoad(canReadScopedHistory && area === "admin" ? "/staff/admin/notifications/overview" : null);
  const rulesLoad = useLoad(canReadScopedHistory && area === "admin" ? "/staff/admin/notifications/rules" : null);
  const campaignsLoad = useLoad(canReadScopedHistory && area === "admin" ? "/staff/admin/notifications/campaigns" : null);
  const waCfgLoad = useLoad(isSuperAdmin && area === "admin" ? "/staff/admin/whatsapp/config" : null);
  const [centerNotice, setCenterNotice] = useState("");

  const rows = (data?.notifications ?? []) as Row[];
  const homeHref = area === "warehouse" ? "/wh" : "/admin";

  return (
    <>
      <div className="page-head">
        <Link href={homeHref}>← {area === "warehouse" ? "仓库总览" : "运营总览"}</Link>
        <h1>{area === "warehouse" ? "仓库个人收件箱" : "员工收件箱与通信中心"}</h1>
        <p className="muted">
          按实际员工账号、角色、工单/任务与管理员安全事件精准投递；已读状态仅记录当前本人读取，不关闭未完成业务待办。
        </p>
      </div>

      <Panel title={`个人收件箱 (${Number(data?.unread_count ?? 0)} 条未读)`}>
        <div className="actions" style={{ flexWrap: "wrap" }}>
          <button type="button" className={"button sm" + (!unreadOnly ? " primary" : "")} onClick={() => setUnreadOnly(false)}>
            全部
          </button>
          <button type="button" className={"button sm" + (unreadOnly ? " primary" : "")} onClick={() => setUnreadOnly(true)}>
            仅未读
          </button>
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="消息类别">
            <option value="all">全部类别</option>
            <option value="security">安全与权限</option>
            <option value="support">客服工单</option>
            <option value="orders">订单与质检</option>
            <option value="system">系统与主体治理</option>
            <option value="announcements">公告</option>
          </select>
          {(data?.unread_count ?? 0) > 0 && (
            <Action
              sm
              primary
              run={async () => {
                await request("/staff/me/notifications/read-all", "POST", {});
                reload();
              }}
            >
              全部标为已读
            </Action>
          )}
          <button type="button" className="button sm" onClick={reload}>
            刷新
          </button>
        </div>

        {error && <ErrorBlock error={error} />}
        {!data && !error && <p role="status">加载个人通知…</p>}
        {data && rows.length === 0 && <Empty>暂无通知消息。</Empty>}
        {data && rows.length > 0 && (
          <Table
            headers={["标题 / 事件", "类别", "时间", "已读", "操作"]}
            rows={rows.map((n) => [
              <span className="cell-stack" key={String(n.id)}>
                <strong style={{ fontWeight: n.read_at ? 500 : 750 }}>
                  {n.is_test ? <Tag tone="yellow">[TEST]</Tag> : null}{" "}
                  {String(n.title ?? n.title_snapshot ?? noticeTitles[n.template] ?? n.template)}
                </strong>
                {n.body_snapshot && <small className="muted">{String(n.body_snapshot)}</small>}
              </span>,
              <Tag tone="blue">{String(n.category ?? "system")}</Tag>,
              stamp(n.created_at),
              n.read_at ? "已读" : "未读",
              <div className="actions">
                <button
                  type="button"
                  className="button sm"
                  onClick={async () => {
                    const res = await request(`/staff/me/notifications/${n.id}`);
                    setSelected(res as Row);
                  }}
                >
                  详情
                </button>
                {n.action_path && <Link href={String(n.action_path)}>跳转对象</Link>}
                {!n.read_at && (
                  <Action
                    sm
                    run={async () => {
                      await request(`/staff/me/notifications/${n.id}/read`, "POST", {});
                      reload();
                    }}
                  >
                    已读
                  </Action>
                )}
              </div>,
            ])}
          />
        )}
      </Panel>

      {selected && (
        <Panel title={`消息详情 · ${String(selected.template)}`}>
          <p>{String(selected.body_snapshot ?? "")}</p>
          <pre style={{ fontSize: "0.8rem" }}>{JSON.stringify(selected.payload ?? {}, null, 2)}</pre>
          <button type="button" className="button sm" onClick={() => setSelected(null)}>
            关闭
          </button>
        </Panel>
      )}

      {canReadScopedHistory && area === "admin" && (
        <Panel title="运营通信主记录与多渠道投递台账（范围受控）">
          <div className="actions" style={{ marginBottom: 8 }}>
            <select value={historyFilterChannel} onChange={(e) => setHistoryFilterChannel(e.target.value)} aria-label="渠道筛选">
              <option value="all">全部渠道</option>
              <option value="in_app">站内 (in_app)</option>
              <option value="email">邮件 (email)</option>
              <option value="whatsapp">WhatsApp (whatsapp)</option>
            </select>
            {isSuperAdmin && (
              <Action
                sm
                run={async () => {
                  await request("/staff/admin/communications/reconcile-legacy", "POST", {});
                  historyLoad.reload();
                }}
              >
                对账同步存量通知
              </Action>
            )}
          </div>
          {historyLoad.data && (
            <>
              <p className="muted small">
                主记录：{String(historyLoad.data.summary?.master_count ?? 0)} · 接收人次：
                {String(historyLoad.data.summary?.recipient_count ?? 0)} · 渠道投递：
                {String(historyLoad.data.summary?.channel_delivery_count ?? 0)} · 尝试数：
                {String(historyLoad.data.summary?.attempt_count ?? 0)}（失败{" "}
                {String(historyLoad.data.summary?.failed_channel_count ?? 0)}，未知/延后{" "}
                {String(historyLoad.data.summary?.unknown_channel_count ?? 0)}）
              </p>
              <Table
                headers={["事件 / 来源", "对象", "语言", "状态", "渠道明细", ""]}
                rows={((historyLoad.data.rows ?? []) as Row[]).map((m) => [
                  <span className="cell-stack" key={String(m.id)}>
                    <strong>{String(m.event_type)}</strong>
                    <small className="muted">
                      {String(m.source_kind)} · {String(m.content_origin)}
                    </small>
                  </span>,
                  <span className="code">{`${String(m.entity_type)}:${String(m.entity_id ?? "-")}`}</span>,
                  String(m.locale),
                  <Tag tone={channelTone(String(m.status))}>{String(m.status)}</Tag>,
                  <small>
                    接收 {String(m.recipient_count)} · 投递 {String(m.channel_delivery_count)} · 尝试 {String(m.attempt_count)}
                  </small>,
                  <button
                    type="button"
                    className="button sm"
                    onClick={async () => {
                      const d = await request(`/staff/admin/communications/${m.id}`);
                      setCommDetail(d as Row);
                    }}
                  >
                    追溯详情
                  </button>,
                ])}
              />
            </>
          )}
        </Panel>
      )}

      {commDetail && (
        <Panel title={`通信追溯详情 · ${String(commDetail.master?.event_type ?? "")}`}>
          <p className="muted small">
            Dedupe: <code className="code">{String(commDetail.master?.dedupe_key ?? "")}</code> · Status:{" "}
            <strong>{String(commDetail.master?.status ?? "")}</strong>
          </p>
          {area === "admin" && canReadScopedHistory && (
            <div className="actions" style={{ marginBottom: 8 }}>
              <Action
                sm
                run={async () => {
                  await request(`/staff/admin/notifications/${commDetail.master.id}/retract`, "POST", {
                    reason: "Admin retracted in-app visibility via notification center.",
                  });
                  setCenterNotice("已撤回该通知的站内可见性，审计与投递快照保留。");
                  historyLoad.reload();
                  overviewLoad.reload();
                }}
              >
                撤回站内展示
              </Action>
            </div>
          )}
          <pre style={{ fontSize: "0.8rem" }}>{JSON.stringify(commDetail.deliveries ?? [], null, 2)}</pre>
          <button type="button" className="button sm" onClick={() => setCommDetail(null)}>
            关闭追溯
          </button>
        </Panel>
      )}

      {canReadScopedHistory && area === "admin" && (
        <>
          {centerNotice && <p className="notice" role="status">{centerNotice}</p>}

          <Panel title="运营通知中心总览与渠道成本口径" subtitle="严格区分逻辑通知数、接收人次、渠道投递数与尝试次数；未知费用明确标为 unknown，绝不伪造零元。">
            {overviewLoad.data && (
              <div className="metric-strip">
                <div className="metric">
                  <span>逻辑通知 / 接收人次</span>
                  <strong>{overviewLoad.data.summary?.logical_notifications ?? 0} / {overviewLoad.data.summary?.total_recipients ?? 0}</strong>
                  <small>站内及多渠道独立投递总数：{overviewLoad.data.summary?.total_channel_deliveries ?? 0}</small>
                </div>
                <div className="metric">
                  <span>累计投递尝试 / 退信失败</span>
                  <strong>{overviewLoad.data.summary?.total_attempts ?? 0} / {overviewLoad.data.summary?.failed_backlog ?? 0}</strong>
                  <small>已抑制(suppressed)：{overviewLoad.data.summary?.suppressed_count ?? 0} · 未知状态：{overviewLoad.data.summary?.unknown_count ?? 0}</small>
                </div>
                <div className="metric">
                  <span>WhatsApp Cloud API 状态</span>
                  <strong>{overviewLoad.data.whatsapp_health?.enabled ? "已启用" : "未启用 / 受控关闭"}</strong>
                  <small>认证：{overviewLoad.data.whatsapp_health?.verification_status ?? "unconfigured"} ({overviewLoad.data.whatsapp_health?.environment ?? "sandbox"})</small>
                </div>
              </div>
            )}
          </Panel>

          <Panel title="定向发送、群组与公告草稿 / 定时批次" subtitle="支持指定用户、客户群或员工公告；逐收件人隔离生成投递，严禁跨客户泄漏名单。">
            <Form
              label="新建定向 / 公告通知草稿"
              run={async (f) => {
                const res = await request("/staff/admin/notifications/campaigns", "POST", {
                  source_kind: text(f, "source_kind") || "announcement",
                  audience_mode: text(f, "audience_mode") || "all_staff",
                  channels: ["in_app"],
                  category: text(f, "category") || "announcements",
                  subject_en: text(f, "subject_en"),
                  subject_zh: text(f, "subject_zh"),
                  body_en: text(f, "body_en"),
                  body_zh: text(f, "body_zh"),
                });
                setCenterNotice(`已创建草稿 ${res.campaign.campaign_code}（预览受众 ${res.preview.eligible_count} 人）。`);
                campaignsLoad.reload();
              }}
            >
              <Field label="来源类型 (manual_targeted / group_targeted / announcement)" name="source_kind" value="announcement" />
              <Field label="受众范围 (all_staff / all_customers / customer_group)" name="audience_mode" value="all_staff" />
              <Field label="分类 (announcements / system / support)" name="category" value="announcements" />
              <Field label="英文标题" name="subject_en" />
              <Field label="中文标题" name="subject_zh" />
              <Field label="英文正文" name="body_en" />
              <Field label="中文正文" name="body_zh" />
            </Form>
            <Table
              headers={["批次编号", "受众 / 渠道", "状态", "预览 / 实发 / 跳过", "操作"]}
              rows={((campaignsLoad.data?.campaigns ?? []) as Row[]).map((cmp) => [
                <span className="code" key={cmp.id}>{cmp.campaign_code}</span>,
                `${cmp.audience_mode} · ${(cmp.channels ?? []).join(",")}`,
                <Tag key="st" tone={cmp.status === "completed" ? "green" : cmp.status === "cancelled" ? "gray" : "yellow"}>{cmp.status}</Tag>,
                `${cmp.preview_recipient_count} / ${cmp.actual_sent_count} / ${cmp.skipped_count}`,
                <div className="actions" key="acts">
                  {cmp.status === "draft" && (
                    <Action
                      sm
                      primary
                      run={async () => {
                        await request(`/staff/admin/notifications/campaigns/${cmp.id}/publish`, "POST", {});
                        setCenterNotice(`批次 ${cmp.campaign_code} 已正式执行发送。`);
                        campaignsLoad.reload();
                        historyLoad.reload();
                        overviewLoad.reload();
                      }}
                    >
                      正式发布
                    </Action>
                  )}
                  {["draft", "scheduled"].includes(cmp.status) && (
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/admin/notifications/campaigns/${cmp.id}/cancel`, "POST", {});
                        setCenterNotice(`批次 ${cmp.campaign_code} 已取消。`);
                        campaignsLoad.reload();
                      }}
                    >
                      取消
                    </Action>
                  )}
                </div>,
              ])}
            />
          </Panel>

          <Panel title="事件触发规则与必达交易保护" subtitle="必达安全与交易通知受 DB/服务双约束禁止全局停用，规则变更遵循草稿-独立审批（SoD+MFA）发布。">
            <Table
              headers={["规则编号", "事件", "版本 / 状态", "必达", "渠道"]}
              rows={((rulesLoad.data?.rules ?? []) as Row[]).map((r) => [
                <span className="code" key={r.id}>{r.rule_code}</span>,
                r.event_type,
                `v${r.version} · ${r.status}`,
                r.is_mandatory_transactional ? <Tag key="m" tone="red">必达不可关</Tag> : <Tag key="o" tone="gray">可配置</Tag>,
                (r.channels ?? []).join(", "),
              ])}
            />
          </Panel>

          {isSuperAdmin && waCfgLoad.data?.config && (
            <Panel title="Meta WhatsApp Cloud API 渠道适配与模板核验"
              badge={<Link className="button sm" href="/admin/integrations/whatsapp">管理渠道与投递回执</Link>}
              subtitle="未完成商业账户/号码认证与加密令牌配置时通道保持关闭，禁止伪造启用状态。">
              <div className="actions" style={{ marginBottom: 8 }}>
                <Tag tone={waCfgLoad.data.config.enabled ? "green" : "yellow"}>
                  启用：{String(waCfgLoad.data.config.enabled)}
                </Tag>
                <Tag tone="blue">环境：{waCfgLoad.data.config.environment}</Tag>
                <Tag tone="blue">认证：{waCfgLoad.data.config.verification_status}</Tag>
                <Tag tone="gray">API：{waCfgLoad.data.config.api_version}</Tag>
              </div>
              <Table
                headers={["Meta 模板名", "语言", "分类", "Meta 审批状态"]}
                rows={((waCfgLoad.data.templates ?? []) as Row[]).map((tpl) => [
                  <span className="code" key={tpl.id}>{tpl.template_name}</span>,
                  tpl.locale,
                  tpl.category,
                  <Tag key="ms" tone={tpl.meta_status === "APPROVED" ? "green" : "red"}>{tpl.meta_status}</Tag>,
                ])}
                empty="尚未同步 Meta WhatsApp 批准模板。"
              />
            </Panel>
          )}
        </>
      )}
    </>
  );
}
