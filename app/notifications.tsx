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

// Translate only interface text and known protocol values. A notification is a historical
// snapshot: its subject, body, identifiers and provider responses must not be rewritten.
type StaffCopy = readonly [en: string, zh: string];
const staffTerms: Record<string, StaffCopy> = {
  orders: ["Orders & inspections", "订单与质检"], reports: ["Reports", "报告"],
  parcels: ["Parcels & tracking", "包裹与物流"], billing: ["Billing & quotes", "账单与报价"],
  support: ["Support cases", "客服工单"], system: ["System & governance", "系统与主体治理"],
  whatsapp: ["WhatsApp", "WhatsApp"], auto_event: ["Automatic event", "自动事件"],
  manual_targeted: ["Targeted message", "定向消息"], group_targeted: ["Group message", "分组消息"],
  security_alert: ["Security alert", "安全提醒"], announcement: ["Announcement", "公告"],
  correction: ["Correction", "更正通知"], template_snapshot: ["Template snapshot", "模板快照"],
  explicit_snapshot: ["Message snapshot", "内容快照"], legacy_unknown: ["Legacy source unknown", "历史来源未知"],
  all_staff: ["All staff", "全体员工"], all_customers: ["All customers", "全体客户"],
  explicit_users: ["Selected users", "指定用户"], customer_group: ["Customer group", "客户分组"],
  staff_role_warehouse: ["Staff by role or warehouse", "指定岗位或仓库的员工"],
  draft: ["Draft", "草稿"], scheduled: ["Scheduled", "已定时"], sending: ["Sending", "发送中"],
  published: ["Published", "已发布"], delivering: ["In progress", "投递中"], completed: ["Completed", "已完成"],
  partial_failure: ["Partially failed", "部分失败"], failed: ["Failed", "失败"], cancelled: ["Cancelled", "已取消"],
  suppressed: ["Suppressed", "已抑制"], retired: ["Retired", "已停用"], unknown: ["Unknown", "未知"],
  queued: ["Queued", "排队中"], submitted: ["Submitted", "已提交"], delivered: ["Delivered", "已送达"],
  read: ["Read", "已读"], deferred: ["Deferred", "已延后"], bounced: ["Bounced", "退信"], complained: ["Complaint", "已投诉"],
  sandbox: ["Sandbox", "沙盒"], live: ["Live", "正式环境"], verified: ["Verified", "已核验"],
  unconfigured: ["Not configured", "未配置"], pending_verification: ["Verification pending", "待核验"],
  suspended: ["Suspended", "已暂停"], APPROVED: ["Approved", "已批准"], PENDING: ["Pending", "待批准"],
  REJECTED: ["Rejected", "已拒绝"], PAUSED: ["Paused", "已暂停"], DISABLED: ["Disabled", "已停用"],
  UTILITY: ["Utility", "事务"], AUTHENTICATION: ["Authentication", "身份验证"], MARKETING: ["Marketing", "营销"],
};

function staffTerm(locale: EnabledLocale, value: unknown) {
  if (value == null || value === "") return locale === "zh-CN" ? "未知" : "Unknown";
  const code = String(value);
  if (code === "security") return t(locale, "inbox.securityCategory");
  if (code === "announcements") return t(locale, "inbox.announcementsCategory");
  if (code === "in_app") return t(locale, "inbox.channelInApp");
  if (code === "email") return t(locale, "inbox.channelEmail");
  return Object.hasOwn(staffTerms, code) ? staffTerms[code][locale === "zh-CN" ? 1 : 0] : code;
}

function useStaffWords() {
  const { locale } = useLocale();
  const copy = (en: string, zh: string) => locale === "zh-CN" ? zh : en;
  const term = (value: unknown) => staffTerm(locale, value);
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? String(value) : term(null);
  return { locale, copy, term, count };
}

function StaffReadout({ load, valid, children }: {
  load: ReturnType<typeof useLoad>;
  valid: (row: Row) => boolean;
  children: (row: Row) => import("react").ReactNode;
}) {
  const { locale, copy } = useStaffWords();
  if (load.refreshing) return <p role="status">{copy("Loading…", "正在加载…")}</p>;
  if (load.error || !load.data || !valid(load.data)) {
    return <>
      <ErrorBlock error={load.denied
        ? copy("This record is unavailable or outside your access scope.", "记录不可用或不在您的权限范围内。")
        : copy("Could not load these records. Check your connection and try again.", "暂时无法加载记录，请检查连接后重试。")} />
      <button type="button" className="button sm" onClick={load.reload}>{t(locale, "workspace.retry")}</button>
    </>;
  }
  return children(load.data);
}

// Keep feedback in both languages so changing the UI language never resubmits a command.
function useStaffFeedback() {
  const { copy } = useStaffWords();
  const [result, setResult] = useState<{ error: boolean; message: StaffCopy } | null>(null);
  async function run(action: () => Promise<StaffCopy>) {
    setResult(null);
    try {
      setResult({ error: false, message: await action() });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : null;
      const explain = (locale: EnabledLocale) => {
        if (code === "NETWORK_ERROR") return locale === "zh-CN"
          ? "连接中断，操作结果尚未确认。请先刷新核对，避免重复提交。"
          : "Connection lost. Refresh and check the result before submitting again.";
        if (code === "INVALID_STATE") return locale === "zh-CN"
          ? "当前状态不允许此操作，请刷新后核对。" : "This action is unavailable in the current state. Refresh to check.";
        const key = "error." + code;
        const message = t(locale, key);
        return message !== key ? message : t(locale, "error.SERVER_ERROR");
      };
      setResult({ error: true, message: [explain("en-US"), explain("zh-CN")] });
    }
  }
  const feedback = result && (result.error ? <ErrorBlock error={copy(...result.message)} />
    : <p className="notice" role="status">{copy(...result.message)}</p>);
  return { run, feedback };
}

const staffSnapshotStyle = { fontSize: "0.8rem", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;
const snapshotLanguage = (row: Row) => row.locale === "zh-CN" || row.locale === "en-US" ? row.locale : undefined;

export function StaffNotificationInbox({ actor, area }: { actor: Actor; area: "warehouse" | "admin" }) {
  const { locale, copy } = useStaffWords();
  const warehouse = area === "warehouse";
  const isSuperAdmin = actor.roles.includes("super_admin");
  const canReadScopedHistory = isSuperAdmin || actor.roles.includes("support");
  return (
    <>
      <div className="page-head">
        <Link href={warehouse ? "/wh" : "/admin"}>← {warehouse
          ? copy("Warehouse overview", "仓库总览") : copy("Operations overview", "运营总览")}</Link>
        <h1>{warehouse ? copy("Warehouse inbox", "仓库个人收件箱") : copy("Staff inbox & notification center", "员工收件箱与通知中心")}</h1>
        <p className="muted">{copy(
          "Your inbox reflects your account, roles, assigned tasks, support cases and security events.",
          "通知按员工账号、角色、分配的任务、客服工单和安全事件投递。"
        )} {t(locale, "bell.todoNotice")}</p>
      </div>
      <StaffPersonalInbox key={actor.id} />
      {!warehouse && canReadScopedHistory && <StaffCommunicationCenter key={actor.id + ":" + isSuperAdmin} isSuperAdmin={isSuperAdmin} />}
    </>
  );
}

function StaffPersonalInbox() {
  const { locale, copy, term } = useStaffWords();
  const stamp = useWorkspaceStamp();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [category, setCategory] = useState("all");
  const [selectedId, select] = useState<string | null>(null);
  const params = new URLSearchParams();
  if (unreadOnly) params.set("unread", "1");
  if (category !== "all") params.set("category", category);
  const inbox = useLoad("/staff/me/notifications" + (params.size ? "?" + params : ""));
  const read = useStaffFeedback();
  const valid = (data: Row) => Array.isArray(data.notifications) && Number.isSafeInteger(data.unread_count) && data.unread_count >= 0;
  const unread = !inbox.error && !inbox.refreshing && inbox.data && valid(inbox.data) ? inbox.data.unread_count : null;
  const categories = ["security", "support", "orders", "reports", "parcels", "billing", "system", "announcements"];
  const showUnread = (only: boolean) => { setUnreadOnly(only); select(null); };
  return <>
    <Panel title={copy("Personal inbox", "个人收件箱") + (unread === null ? "" : copy(" (" + unread + " unread)", "（" + unread + " 条未读）"))}>
      <div className="actions">
        <button type="button" className={"button sm" + (!unreadOnly ? " primary" : "")} aria-pressed={!unreadOnly} onClick={() => showUnread(false)}>
          {copy("All", "全部")}
        </button>
        <button type="button" className={"button sm" + (unreadOnly ? " primary" : "")} aria-pressed={unreadOnly} onClick={() => showUnread(true)}>
          {copy("Unread only", "仅未读")}
        </button>
        <select value={category} onChange={e => { setCategory(e.target.value); select(null); }} aria-label={copy("Notification category", "消息类别")}>
          <option value="all">{copy("All categories", "全部类别")}</option>
          {categories.map(code => <option value={code} key={code}>{term(code)}</option>)}
        </select>
        {unread > 0 && <Action sm primary run={() => read.run(async () => {
          await request("/staff/me/notifications/read-all", "POST", {});
          inbox.reload();
          return ["All notifications marked as read.", "全部通知已标为已读。"];
        })}>{copy("Mark all as read", "全部标为已读")}</Action>}
        <button type="button" className="button sm" onClick={inbox.reload}>{copy("Refresh", "刷新")}</button>
      </div>
      {read.feedback}
      <StaffReadout load={inbox} valid={valid}>{data =>
        <Table
          headers={[copy("Title / event", "标题 / 事件"), copy("Category", "类别"), copy("Received", "收到时间"), copy("Status", "状态"), copy("Actions", "操作")]}
          empty={unreadOnly || category !== "all" ? copy("No matching notifications.", "没有符合筛选条件的通知。") : t(locale, "bell.empty")}
          rows={data.notifications.map((n: Row) => [
            <span className="cell-stack" key={n.id}>
              <strong style={{ fontWeight: n.read_at ? 500 : 750 }}>
                {n.is_test && <Tag tone="yellow">{copy("[TEST]", "[测试]")}</Tag>}{" "}
                <span lang={snapshotLanguage(n)}>{n.title ?? n.title_snapshot ?? n.template ?? t(locale, "bell.untitled")}</span>
              </strong>
              {n.body_snapshot && <small className="muted" lang={snapshotLanguage(n)}>{String(n.body_snapshot)}</small>}
            </span>,
            <Tag tone="blue">{term(n.category)}</Tag>, stamp(n.created_at),
            n.read_at ? term("read") : copy("Unread", "未读"),
            <div className="actions">
              <button type="button" className="button sm" aria-expanded={selectedId === n.id} onClick={() => select(n.id)}>
                {copy("Details", "详情")}
              </button>
              {n.action_path && <Link href={String(n.action_path)}>{copy("Open record", "跳转对象")}</Link>}
              {!n.read_at && <Action sm run={() => read.run(async () => {
                await request("/staff/me/notifications/" + n.id + "/read", "POST", {});
                inbox.reload();
                return ["Notification marked as read.", "通知已标为已读。"];
              })}>{copy("Mark as read", "标为已读")}</Action>}
            </div>,
          ])}
        />
      }</StaffReadout>
    </Panel>
    {selectedId && !inbox.error && <StaffNoticeDetail key={selectedId} id={selectedId} close={() => select(null)} />}
  </>;
}

function StaffNoticeDetail({ id, close }: { id: string; close: () => void }) {
  const { copy } = useStaffWords();
  const detail = useLoad("/staff/me/notifications/" + id);
  return <Panel title={copy("Notification details", "消息详情")}>
    <StaffReadout load={detail} valid={row => row.id === id}>{row => <>
      <p className="muted">{copy("Template", "模板")} · <code className="code">{row.template}</code></p>
      <div lang={snapshotLanguage(row)} style={{ overflowWrap: "anywhere" }}>
        <strong>{row.title ?? row.title_snapshot}</strong>
        <p style={{ whiteSpace: "pre-wrap" }}>{row.body_snapshot}</p>
      </div>
      <h3>{copy("Event data", "事件数据")}</h3>
      <pre style={staffSnapshotStyle}>{JSON.stringify(row.payload ?? {}, null, 2)}</pre>
    </>}</StaffReadout>
    <button type="button" className="button sm" onClick={close}>{copy("Close", "关闭")}</button>
  </Panel>;
}

function StaffCommunicationCenter({ isSuperAdmin }: { isSuperAdmin: boolean }) {
  const { copy, term, count } = useStaffWords();
  const [channel, filterChannel] = useState("all");
  const [traceId, selectTrace] = useState<string | null>(null);
  const history = useLoad("/staff/admin/communications/history?channel=" + channel);
  const overview = useLoad("/staff/admin/notifications/overview");
  const reconcile = useStaffFeedback();
  const reload = () => { history.reload(); overview.reload(); };
  return <>
    <Panel title={copy("Communication history & deliveries", "运营通信主记录与多渠道投递台账")}
      subtitle={copy("Totals cover all records you can access. The channel filter applies to the list only.", "汇总统计您有权查看的全部记录，渠道筛选仅作用于列表。")}>
      <div className="actions">
        <select value={channel} onChange={e => { filterChannel(e.target.value); selectTrace(null); }} aria-label={copy("Filter by channel", "渠道筛选")}>
          <option value="all">{copy("All channels", "全部渠道")}</option>
          {["in_app", "email", "whatsapp"].map(code => <option value={code} key={code}>{term(code)}</option>)}
        </select>
        {isSuperAdmin && <Action sm run={() => reconcile.run(async () => {
          await request("/staff/admin/communications/reconcile-legacy", "POST", {});
          reload();
          return ["Legacy records reconciled. No messages were resent.", "存量通知已对账，未重新发送。"];
        })}>{copy("Reconcile legacy records", "对账同步存量通知")}</Action>}
      </div>
      {reconcile.feedback}
      <StaffReadout load={history} valid={row => Array.isArray(row.rows)}>{({ summary, rows }) => <>
        <p className="muted small">
          {copy("Notifications", "主记录")} {count(summary?.master_count)} · {copy("Recipients", "接收人次")} {count(summary?.recipient_count)} ·{" "}
          {copy("Channel deliveries", "渠道投递")} {count(summary?.channel_delivery_count)} · {copy("Attempts", "尝试次数")} {count(summary?.attempt_count)} ·{" "}
          {copy("Failed deliveries", "失败投递")} {count(summary?.failed_channel_count)} · {copy("Unknown or deferred", "未知或延后")} {count(summary?.unknown_channel_count)}
        </p>
        <Table
          headers={[copy("Event / source", "事件 / 来源"), copy("Record", "对象"), copy("Language", "语言"), copy("Status", "状态"), copy("Delivery details", "渠道明细"), copy("Actions", "操作")]}
          empty={copy("No matching communication records.", "暂无符合条件的通信记录。")}
          rows={rows.map((m: Row) => [
            <span className="cell-stack" key={m.id}>
              <strong>{m.event_type}</strong>
              <small className="muted">{term(m.source_kind)} · {term(m.content_origin)}</small>
            </span>,
            <span className="code">{m.entity_type}:{m.entity_id ?? "—"}</span>, m.locale,
            <Tag tone={channelTone(m.status)}>{term(m.status)}</Tag>,
            <small>{copy("Recipients", "接收人次")} {count(m.recipient_count)} · {copy("Deliveries", "投递")} {count(m.channel_delivery_count)} · {copy("Attempts", "尝试")} {count(m.attempt_count)}</small>,
            <button type="button" className="button sm" aria-expanded={traceId === m.id} onClick={() => selectTrace(m.id)}>
              {copy("View trace", "追溯详情")}
            </button>,
          ])}
        />
      </>}</StaffReadout>
    </Panel>
    {traceId && !history.error && <StaffCommunicationTrace key={traceId} id={traceId} close={() => selectTrace(null)} reload={reload} />}
    <Panel title={copy("Notification totals & channel health", "通知总览与渠道状态")}
      subtitle={copy("Notifications, recipients, deliveries and attempts are counted separately. Unknown costs are not zero.",
        "逻辑通知、接收人次、渠道投递与尝试次数分别统计。未知费用不计为零。")}>
      <StaffReadout load={overview} valid={row => !!row.summary}>{({ summary, whatsapp_health: health }) =>
        <div className="metric-strip" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 14rem), 1fr))", overflowWrap: "anywhere" }}>
          <div className="metric">
            <span>{copy("Notifications / recipients", "逻辑通知 / 接收人次")}</span>
            <strong>{count(summary.logical_notifications)} / {count(summary.total_recipients)}</strong>
            <small>{copy("Channel deliveries", "渠道投递总数")} · {count(summary.total_channel_deliveries)}</small>
          </div>
          <div className="metric">
            <span>{copy("Attempts / failed deliveries", "尝试次数 / 失败投递")}</span>
            <strong>{count(summary.total_attempts)} / {count(summary.failed_backlog)}</strong>
            <small>{term("suppressed")} {count(summary.suppressed_count)} · {term("unknown")} {count(summary.unknown_count)}</small>
          </div>
          <div className="metric">
            <span>{copy("WhatsApp Cloud API status", "WhatsApp Cloud API 状态")}</span>
            <strong>{health?.enabled === true ? copy("Enabled", "已启用") : health?.enabled === false ? copy("Disabled", "未启用") : term(null)}</strong>
            <small>{copy("Verification", "认证")} · {term(health?.verification_status)} ({term(health?.environment)})</small>
          </div>
        </div>
      }</StaffReadout>
    </Panel>
    <StaffCampaigns reload={reload} />
    <StaffRules />
    {isSuperAdmin && <StaffChannelConfig />}
  </>;
}

function StaffCommunicationTrace({ id, close, reload }: { id: string; close: () => void; reload: () => void }) {
  const { copy, term, count } = useStaffWords();
  const trace = useLoad("/staff/admin/communications/" + id);
  const retract = useStaffFeedback();
  return <Panel title={copy("Communication trace", "通信追溯详情")}>
    {retract.feedback}
    <StaffReadout load={trace} valid={row => row.master?.id === id && Array.isArray(row.deliveries)}>{({ master, deliveries }) => <>
      <p className="muted small">
        {copy("Event", "事件")} · <code className="code">{master.event_type}</code> ·{" "}
        {copy("Deduplication key", "去重键")} · <code className="code">{master.dedupe_key}</code> ·{" "}
        {copy("Status", "状态")} · <strong>{term(master.status)}</strong>
      </p>
      <div className="actions">
        <Action sm run={() => retract.run(async () => {
          await request("/staff/admin/notifications/" + master.id + "/retract", "POST", {
            reason: "Admin retracted in-app visibility via notification center.",
          });
          trace.reload();
          reload();
          return ["In-app visibility withdrawn. Audit and delivery snapshots remain available.", "已撤回该通知的站内展示，审计与投递快照保留。"];
        })}>{copy("Withdraw in-app notice", "撤回站内展示")}</Action>
      </div>
      <Table
        headers={[copy("Channel", "渠道"), copy("Delivery status", "投递状态"), copy("Attempts", "尝试次数"), copy("Provider message ID", "渠道消息编号")]}
        empty={copy("No channel deliveries recorded.", "暂无渠道投递记录。")}
        rows={deliveries.map((d: Row) => [
          term(d.channel), <Tag key={d.id} tone={channelTone(d.state)}>{term(d.state)}</Tag>,
          count(d.attempts?.length), <span className="code">{d.provider_message_id ?? "—"}</span>,
        ])}
      />
      <h3>{copy("Original delivery records and attempts", "原始投递与尝试记录")}</h3>
      <pre style={staffSnapshotStyle}>{JSON.stringify(deliveries, null, 2)}</pre>
    </>}</StaffReadout>
    <button type="button" className="button sm" onClick={close}>{copy("Close trace", "关闭追溯")}</button>
  </Panel>;
}

function StaffCampaigns({ reload }: { reload: () => void }) {
  const { copy, term, count } = useStaffWords();
  const campaigns = useLoad("/staff/admin/notifications/campaigns");
  const command = useStaffFeedback();
  return <Panel title={copy("Targeted notifications, announcements & schedules", "定向通知、公告草稿与定时批次")}
    subtitle={copy("This form creates an in-app draft. Check the audience before publishing. Each recipient receives a separate copy.",
      "此表单创建站内通知草稿。发布前请核对受众，系统会为每位接收人单独生成通知。")}>
    <Form label={copy("Create notification draft", "新建通知草稿")} run={f => command.run(async () => {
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
      campaigns.reload();
      const code = res.campaign.campaign_code;
      const eligible = res.preview.eligible_count;
      return ["Draft " + code + " created. Eligible recipients: " + eligible + ".", "已创建草稿 " + code + "，符合条件的接收人数：" + eligible + "。"];
    })}>
      <Field label={copy("Source type", "来源类型") + " (manual_targeted / group_targeted / announcement)"} name="source_kind" value="announcement" />
      <Field label={copy("Audience", "受众范围") + " (all_staff / all_customers / customer_group)"} name="audience_mode" value="all_staff" />
      <Field label={copy("Category", "分类") + " (announcements / system / support)"} name="category" value="announcements" />
      <Field label={copy("English subject", "英文标题")} name="subject_en" />
      <Field label={copy("Chinese subject", "中文标题")} name="subject_zh" />
      <Field label={copy("English message", "英文正文")} name="body_en" />
      <Field label={copy("Chinese message", "中文正文")} name="body_zh" />
    </Form>
    {command.feedback}
    <StaffReadout load={campaigns} valid={data => Array.isArray(data.campaigns)}>{data =>
      <Table
        headers={[copy("Campaign", "批次编号"), copy("Audience / channels", "受众 / 渠道"), copy("Status", "状态"),
          copy("Preview / sent / skipped", "预览 / 实发 / 跳过"), copy("Actions", "操作")]}
        empty={copy("No notification campaigns yet.", "暂无通知批次。")}
        rows={data.campaigns.map((cmp: Row) => [
          <span className="code" key={cmp.id}>{cmp.campaign_code}</span>,
          term(cmp.audience_mode) + " · " + (cmp.channels ?? []).map(term).join(", "),
          <Tag tone={cmp.status === "completed" ? "green" : cmp.status === "cancelled" ? "gray" : cmp.status === "partial_failure" ? "red" : "yellow"}>{term(cmp.status)}</Tag>,
          [cmp.preview_recipient_count, cmp.actual_sent_count, cmp.skipped_count].map(count).join(" / "),
          <div className="actions">
            {cmp.status === "draft" && <Action sm primary run={() => command.run(async () => {
              const res = await request("/staff/admin/notifications/campaigns/" + cmp.id + "/publish", "POST", {});
              campaigns.reload();
              reload();
              const status = res.scheduled ? "scheduled" : res.campaign?.status;
              return ["Campaign " + cmp.campaign_code + ": " + staffTerm("en-US", status) + ".",
                "批次 " + cmp.campaign_code + "：" + staffTerm("zh-CN", status) + "。"];
            })}>{copy("Publish", "正式发布")}</Action>}
            {["draft", "scheduled"].includes(cmp.status) && <Action sm run={() => command.run(async () => {
              await request("/staff/admin/notifications/campaigns/" + cmp.id + "/cancel", "POST", {});
              campaigns.reload();
              return ["Campaign " + cmp.campaign_code + " cancelled.", "批次 " + cmp.campaign_code + " 已取消。"];
            })}>{copy("Cancel", "取消")}</Action>}
          </div>,
        ])}
      />
    }</StaffReadout>
  </Panel>;
}

function StaffRules() {
  const { copy, term } = useStaffWords();
  const rules = useLoad("/staff/admin/notifications/rules");
  return <Panel title={copy("Event rules & required notifications", "事件触发规则与必达通知保护")}
    subtitle={copy("Required security and transaction notices cannot be disabled globally. Publishing a rule requires independent approval and MFA.",
      "安全与交易必达通知不能全局停用。规则草稿发布前须独立审批并进行多因素认证。")}>
    <StaffReadout load={rules} valid={data => Array.isArray(data.rules)}>{data =>
      <Table
        headers={[copy("Rule ID", "规则编号"), copy("Event", "事件"), copy("Version / status", "版本 / 状态"), copy("Required", "必达"), copy("Channels", "渠道")]}
        empty={copy("No notification rules yet.", "暂无通知规则。")}
        rows={data.rules.map((r: Row) => [
          <span className="code" key={r.id}>{r.rule_code}</span>, r.event_type,
          "v" + r.version + " · " + term(r.status),
          r.is_mandatory_transactional ? <Tag tone="red">{copy("Required", "必达不可关")}</Tag> : <Tag tone="gray">{copy("Configurable", "可配置")}</Tag>,
          (r.channels ?? []).map(term).join(", "),
        ])}
      />
    }</StaffReadout>
  </Panel>;
}

function StaffChannelConfig() {
  const { copy, term } = useStaffWords();
  const channel = useLoad("/staff/admin/whatsapp/config");
  return <Panel title={copy("Meta WhatsApp Cloud API & templates", "Meta WhatsApp Cloud API 渠道与模板核验")}
    badge={<Link className="button sm" href="/admin/integrations/whatsapp">{copy("Channel & receipts", "管理渠道与投递回执")}</Link>}
    subtitle={copy("The channel stays off until the business account and phone number are verified and encrypted credentials are configured.",
      "商业账户与号码完成认证并配置加密令牌后，才可启用该渠道。")}>
    <StaffReadout load={channel} valid={row => !!row.config && Array.isArray(row.templates)}>{({ config, templates }) => <>
      <div className="actions">
        <Tag tone={config.enabled ? "green" : "yellow"}>{config.enabled === true ? copy("Enabled", "已启用") : config.enabled === false ? copy("Disabled", "未启用") : term(null)}</Tag>
        <Tag tone="blue">{copy("Environment", "环境")}: {term(config.environment)}</Tag>
        <Tag tone="blue">{copy("Verification", "认证")}: {term(config.verification_status)}</Tag>
        <Tag tone="gray">API: {config.api_version ?? "—"}</Tag>
      </div>
      <Table
        headers={[copy("Meta template", "Meta 模板名"), copy("Language", "语言"), copy("Category", "分类"), copy("Meta approval", "Meta 审批状态")]}
        rows={templates.map((tpl: Row) => [
          <span className="code" key={tpl.id}>{tpl.template_name}</span>, tpl.locale, term(tpl.category),
          <Tag tone={tpl.meta_status === "APPROVED" ? "green" : "red"}>{term(tpl.meta_status)}</Tag>,
        ])}
        empty={copy("No Meta WhatsApp templates synced yet.", "尚未同步 Meta WhatsApp 模板。")}
      />
    </>}</StaffReadout>
  </Panel>;
}
