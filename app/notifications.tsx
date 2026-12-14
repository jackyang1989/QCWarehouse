"use client";

import Link from "next/link";
import { useLocale } from "./i18n-client";
import { useSearchParams } from "next/navigation";
import { useId, useRef, useState } from "react";
import { BilingualEntityPanel } from "./bilingual-editor";
import { PlatformIcon } from "./chrome";
import type { Actor } from "../packages/core/common";
import { t } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { billingChargePath, billingQuotePath } from "../packages/core/portal-routes";
import { Action, checked, Empty, ErrorBlock, Field, Form, ModalDrawer, Panel, request, RequestError, Tag, Table, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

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
      {!warehouse && canReadScopedHistory && <StaffCommunicationCenter key={actor.id + ":" + isSuperAdmin} actor={actor} isSuperAdmin={isSuperAdmin} viewerId={actor.id} />}
      {!warehouse && !canReadScopedHistory && <CustomStaffRules key={actor.id} viewerId={actor.id} />}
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

function StaffNotificationTemplatesTranslation({ actor }: { actor: Actor }) {
  const { copy } = useStaffWords();
  const list = useLoad("/staff/admin/notifications/templates");
  const [selectedId, setSelectedId] = useState("");
  const rows: Row[] = Array.isArray(list.data?.templates) ? list.data.templates : [];
  const activeTpl = rows.find((r) => String(r.id) === selectedId) ?? rows[0] ?? null;
  if (list.error || (!rows.length && !list.refreshing)) return null;
  if (!activeTpl) return null;
  const sourceLocale: EnabledLocale = activeTpl.locale === "zh-CN" ? "zh-CN" : "en-US";
  const targetLocale: EnabledLocale = sourceLocale === "en-US" ? "zh-CN" : "en-US";
  const placeholderMatches = [
    ...(Array.isArray(activeTpl.allowed_variables)
      ? activeTpl.allowed_variables.map((v: string) => String(v).replace(/^\{\{|\}\}$/g, "").replace(/^\{|\}$/g, "").trim()).filter(Boolean)
      : []),
    ...Array.from(String(activeTpl.subject_template ?? "").matchAll(/\{\{?([a-zA-Z0-9_]+)\}?\}/g), (m) => m[1]),
    ...Array.from(String(activeTpl.body_template ?? "").matchAll(/\{\{?([a-zA-Z0-9_]+)\}?\}/g), (m) => m[1]),
  ];
  const placeholders = [...new Set(placeholderMatches)];
  return (
    <Panel
      title={copy("Notification template localization", "通知模板多语种翻译与审校")}
      subtitle={copy(
        "Manage AI translation drafts or manual copy overlays while keeping {{placeholder}} tokens intact.",
        "为通知主题与正文生成多语种草稿或手工维护译文，保留 {{变量}} 占位符完整。",
      )}
    >
      <label className="row" style={{ gap: 8, alignItems: "center", marginBottom: 10 }}>
        <span className="small muted">{copy("Template version", "选择模板版本")}</span>
        <select value={String(activeTpl.id)} onChange={(e) => setSelectedId(e.target.value)}>
          {rows.map((r) => (
            <option key={String(r.id)} value={String(r.id)}>
              {r.template_code} v{r.version} ({r.locale} · {r.status})
            </option>
          ))}
        </select>
      </label>
      <BilingualEntityPanel
        key={String(activeTpl.id)}
        entityType="notification_template"
        entityId={String(activeTpl.id)}
        entityLabel={`${String(activeTpl.template_code)} v${activeTpl.version} (${String(activeTpl.locale)})`}
        purposeCode="NOTIFICATION_TRANSLATE"
        sourceLocale={sourceLocale}
        targetLocale={targetLocale}
        actor={actor}
        fields={[
          {
            field_key: "subject_template",
            label: copy("Subject template", "主题模板"),
            source_text: String(activeTpl.subject_template ?? ""),
            placeholders,
          },
          {
            field_key: "body_template",
            label: copy("Body template", "正文模板"),
            source_text: String(activeTpl.body_template ?? ""),
            placeholders,
          },
        ]}
      />
    </Panel>
  );
}

function StaffCommunicationCenter({ actor, isSuperAdmin, viewerId }: { actor: Actor; isSuperAdmin: boolean; viewerId: string }) {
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
    <StaffRules viewerId={viewerId} />
    {isSuperAdmin && <StaffChannelConfig />}
    {isSuperAdmin && <StaffNotificationTemplatesTranslation actor={actor} />}
    {isSuperAdmin && <StaffNotificationTemplatesPanel />}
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

const rulePath = "/staff/admin/notifications/rules";
const ruleAudiences: Record<string, StaffCopy> = {
  order_owner_customer: ["Order owner", "订单所属客户"],
  ticket_assignee_staff: ["Ticket assignee", "工单负责人"],
  support_queue_staff: ["Support queue", "客服队列"],
  warehouse_admins_scoped: ["Warehouse admins in scope", "授权范围内的仓库管理员"],
  active_super_admins: ["Active super admins", "在岗超级管理员"],
  target_staff_user: ["Assigned staff member", "指定员工"],
  finance_admins: ["Finance admins", "财务管理员"],
};
const ruleRoles: Record<string, StaffCopy> = {
  support: ["Support", "客服"], warehouse_admin: ["Warehouse admin", "仓库管理员"],
  finance: ["Finance", "财务"], super_admin: ["Super admin", "超级管理员"],
};
const ruleStops: Record<string, StaffCopy> = {
  statement_paid: ["Bill settled", "账单已结清"], statement_cancelled: ["Bill cancelled", "账单已取消"],
  statement_superseded: ["Bill replaced", "账单已替换"], task_approved: ["Task approved", "任务已通过审批"],
  carton_handed_over: ["Carton handed over", "箱件已交接"],
};

type RuleDialog = { mode: "new" } | { mode: "version" | "details"; id: string } | null;
type RuleSave = (body: Row, key?: string, publish?: Row) => Promise<void>;

function useRuleWords() {
  const words = useStaffWords();
  const describe = (items: Record<string, StaffCopy>, key: string) => Object.hasOwn(items, key) ? words.copy(...items[key]) : key;
  return { ...words, describe };
}

// Copy only editable fields. A new version keeps its code and class; a required
// notice also keeps its event and audience. Version, owner and approval come from the API.
export function notificationRuleInput(f: FormData, base?: Row) {
  const required = base ? base.is_mandatory_transactional : checked(f, "is_mandatory_transactional");
  const locked = base?.is_mandatory_transactional === true;
  return {
    rule_code: base?.rule_code ?? text(f, "rule_code"),
    event_type: locked ? base.event_type : text(f, "event_type"),
    is_mandatory_transactional: required,
    audience_resolver: locked ? base.audience_resolver : text(f, "audience_resolver"),
    channels: f.getAll("channels").map(String), template_code: text(f, "template_code"),
    locale_fallback: text(f, "locale_fallback"), delay_minutes: Number(text(f, "delay_minutes")),
    max_attempts: Number(text(f, "max_attempts")), merge_window_minutes: Number(text(f, "merge_window_minutes")),
    quiet_hours: { enabled: checked(f, "quiet_enabled"), start_hour: Number(text(f, "start_hour")),
      end_hour: Number(text(f, "end_hour")), timezone: text(f, "timezone") },
    stop_conditions: f.getAll("stop_conditions").map(String), escalation_role: text(f, "escalation_role") || null,
    rate_limit_per_hour: Number(text(f, "rate_limit_per_hour")), enabled: required || checked(f, "enabled"),
    note: text(f, "note") || undefined,
  };
}

function RuleEventWarning({ rows, event, code }: { rows: Row[]; event: string; code?: string }) {
  const { copy } = useStaffWords();
  const active = rows.filter(r => r.status === "published" && r.enabled === true && r.event_type === event.trim() && r.rule_code !== code);
  if (!active.length) return null;
  return <p className="notice" role="status">{copy(
    "This event already has an enabled rule. Prefer a new version of the existing rule. Multiple matches may not run together:",
    "该事件已有启用规则，建议从现行规则创建新版。多条规则不保证同时执行：")} {active.map(r => r.rule_code).join(", ")}</p>;
}

function RuleDraftForm({ base, data, save }: { base?: Row; data: Row; save: RuleSave }) {
  const { copy, term, describe } = useRuleWords();
  const events = useId();
  const [event, setEvent] = useState<string>(base?.event_type ?? "");
  const [enabled, setEnabled] = useState(base?.enabled !== false);
  const [mandatory, setMandatory] = useState(base?.is_mandatory_transactional === true);
  const locked = base?.is_mandatory_transactional === true;
  const quiet = base?.quiet_hours;
  const keepTemplate = base && !data.templates.some((tpl: Row) => tpl.template_code === base.template_code);
  const channels = [...new Set<string>([...(base?.channels ?? []), "in_app", "email", "whatsapp"])];
  const stops = [...new Set<string>([...(base?.stop_conditions ?? []), ...Object.keys(ruleStops)])];
  return <Form idempotent label={copy("Save rule draft", "保存规则草稿")} run={async (f, key) => {
    const body = notificationRuleInput(f, base);
    if (!base && data.rules.some((row: Row) => row.rule_code === body.rule_code)) {
      throw new Error(copy("This code exists. Open its current version to create a new draft.", "此编号已存在，请从当前版本新建草稿。"));
    }
    if (!body.channels.length) throw new Error(copy("Choose at least one channel.", "请至少选择一个渠道。"));
    if (body.is_mandatory_transactional && !body.channels.some(ch => ch === "in_app" || ch === "email")) {
      throw new Error(copy("Required notices need in-app delivery or email.", "必达通知须保留站内或邮件渠道。"));
    }
    if (body.stop_conditions.length > 16) throw new Error(copy("Choose up to 16 stop conditions.", "最多可选 16 个停止条件。"));
    try { new Intl.DateTimeFormat("en-US", { timeZone: body.quiet_hours.timezone }); }
    catch { throw new Error(copy("Enter a valid time zone, such as Asia/Shanghai.", "请输入有效时区，例如 Asia/Shanghai。")); }
    await save(body, key);
  }}>
    <div className="fields">
      <label>{copy("Rule code", "规则编号")}
        <input name="rule_code" required readOnly={!!base} pattern="[A-Z0-9._\-]{3,64}" minLength={3} maxLength={64} defaultValue={base?.rule_code} />
        <small>{copy("3–64: A–Z, 0–9, period, hyphen or underscore", "3–64 位大写字母、数字、点、连字符或下划线")}</small>
      </label>
      <label>{copy("Event code", "事件代码")}
        <input name="event_type" list={events} required readOnly={locked} minLength={2} maxLength={80} value={event} onChange={e => setEvent(e.target.value)} />
        <datalist id={events}>{[...new Set<string>(data.rules.map((r: Row) => r.event_type))].map(code => <option key={code} value={code} />)}</datalist>
        <small>{copy("Use an event emitted by the application.", "请使用业务系统实际触发的事件。")}</small>
      </label>
      <label>{copy("Audience", "接收对象")}
        <select name="audience_resolver" required disabled={locked} defaultValue={base?.audience_resolver ?? ""}>
          <option value="">{copy("Select audience", "选择接收对象")}</option>
          {Object.keys(ruleAudiences).map(key => <option key={key} value={key}>{describe(ruleAudiences, key)}</option>)}
        </select>
      </label>
      <label>{copy("Template / published languages", "模板 / 已发布语言")}
        <select name="template_code" required defaultValue={base?.template_code ?? ""}>
          <option value="">{copy("Select a published template", "选择已发布模板")}</option>
          {keepTemplate && <option value={base.template_code}>{base.template_code} · {copy("Current rule only", "仅沿用当前规则")}</option>}
          {data.templates.map((tpl: Row) => <option key={tpl.template_code} value={tpl.template_code}>{tpl.template_code} · {tpl.locales.join(" / ")}</option>)}
        </select>
      </label>
      <label>{copy("Fallback language", "回退语言")}
        <select name="locale_fallback" defaultValue={base?.locale_fallback ?? "en-US"}>
          <option value="en-US">{copy("English", "英语")}</option><option value="zh-CN">{copy("Simplified Chinese", "简体中文")}</option>
        </select>
      </label>
      <label>{copy("Escalation role", "升级处理岗位")}
        <select name="escalation_role" defaultValue={base?.escalation_role ?? ""}>
          <option value="">{copy("None", "无")}</option>
          {Object.keys(ruleRoles).map(key => <option key={key} value={key}>{describe(ruleRoles, key)}</option>)}
        </select>
      </label>
    </div>
    <RuleEventWarning rows={data.rules} event={event} code={base?.rule_code} />
    <div className="actions">
      <label className="check"><input type="checkbox" name="is_mandatory_transactional" disabled={!!base}
        checked={mandatory} onChange={e => setMandatory(e.target.checked)} />{copy("Required notice", "必达通知")}</label>
      <label className="check"><input type="checkbox" name="enabled" disabled={mandatory}
        checked={mandatory || enabled} onChange={e => setEnabled(e.target.checked)} />{copy("Enabled when published", "发布后启用")}</label>
    </div>
    <fieldset style={{ minWidth: 0 }}>
      <legend>{copy("Channels", "渠道")}</legend>
      <div className="actions">{channels.map(ch => <label className="check" key={ch}>
        <input type="checkbox" name="channels" value={ch} defaultChecked={base ? base.channels.includes(ch) : ch === "in_app"} />{term(ch)}
      </label>)}</div>
      <small>{copy("Required notices must keep in-app or email. WhatsApp still requires approval, consent and a verified channel.",
        "必达通知须保留站内或邮件。WhatsApp 仍须满足模板审批、收件人授权和渠道核验要求。")}</small>
    </fieldset>
    <div className="fields">
      <Field label={copy("Delay (minutes)", "延迟（分钟）")} name="delay_minutes" type="number" min={0} max={43200} value={base?.delay_minutes ?? 0} />
      <Field label={copy("Maximum attempts", "最多尝试次数")} name="max_attempts" type="number" min={1} max={20} value={base?.max_attempts ?? 5} />
      <Field label={copy("Merge window (minutes)", "合并窗口（分钟）")} name="merge_window_minutes" type="number" min={0} max={1440} value={base?.merge_window_minutes ?? 0} />
      <Field label={copy("Hourly limit", "每小时上限")} name="rate_limit_per_hour" type="number" min={1} max={10000} value={base?.rate_limit_per_hour ?? 60} />
    </div>
    <label className="check"><input type="checkbox" name="quiet_enabled" defaultChecked={quiet?.enabled ?? false} />{copy("Use quiet hours", "启用静默时段")}</label>
    <div className="fields three">
      <Field label={copy("Start hour (0–23)", "开始小时（0–23）")} name="start_hour" type="number" min={0} max={23} value={quiet?.start_hour ?? 22} />
      <Field label={copy("End hour (0–23)", "结束小时（0–23）")} name="end_hour" type="number" min={0} max={23} value={quiet?.end_hour ?? 8} />
      <label>{copy("Time zone", "时区")}<input name="timezone" required minLength={2} maxLength={64} defaultValue={quiet?.timezone ?? "Asia/Shanghai"} /></label>
    </div>
    <fieldset style={{ minWidth: 0 }}>
      <legend>{copy("Stop conditions", "停止条件")}</legend>
      <div className="actions">{stops.map(key => <label className="check" key={key}>
        <input type="checkbox" name="stop_conditions" value={key} defaultChecked={base?.stop_conditions.includes(key) ?? false} />
        {describe(ruleStops, key)}
      </label>)}</div>
    </fieldset>
    <label>{copy("Review note", "审核备注")}<textarea name="note" maxLength={500} defaultValue={base?.note ?? ""} /></label>
    <p className="muted small">{copy("Saving creates a separate draft. It does not send notices or change the published version.",
      "保存仅创建独立草稿，不发通知，也不替换已发布版本。")}</p>
  </Form>;
}

function RuleReview({ rule, current, publish, save }: { rule: Row; current?: Row; publish: boolean; save: RuleSave }) {
  const { copy, term, describe } = useRuleWords();
  const stamp = useWorkspaceStamp();
  const yes = (value: boolean) => value ? copy("Yes", "是") : copy("No", "否");
  const fields: [string, (r: Row) => string][] = [
    [copy("Event", "事件"), r => r.event_type],
    [copy("Audience", "接收对象"), r => describe(ruleAudiences, r.audience_resolver)],
    [copy("Required / enabled", "必达 / 启用"), r => yes(r.is_mandatory_transactional) + " / " + yes(r.enabled)],
    [copy("Channels", "渠道"), r => r.channels.map(term).join(", ")],
    [copy("Template / fallback", "模板 / 回退语言"), r => r.template_code + " · " + r.locale_fallback],
    [copy("Delay / merge (minutes)", "延迟 / 合并（分钟）"), r => r.delay_minutes + " / " + r.merge_window_minutes],
    [copy("Max attempts / hourly limit", "尝试次数 / 每小时上限"), r => r.max_attempts + " / " + r.rate_limit_per_hour],
    [copy("Quiet hours", "静默时段"), r => !r.quiet_hours ? term(null) :
      yes(r.quiet_hours.enabled) + " · " + r.quiet_hours.start_hour + ":00–" + r.quiet_hours.end_hour + ":00 · " + r.quiet_hours.timezone],
    [copy("Stop conditions", "停止条件"), r => r.stop_conditions.map((key: string) => describe(ruleStops, key)).join(", ") || "—"],
    [copy("Escalation role", "升级处理岗位"), r => r.escalation_role ? describe(ruleRoles, r.escalation_role) : "—"],
    [copy("Review note", "审核备注"), r => r.note || "—"],
    [copy("Created by", "创建人"), r => r.created_by || "—"],
    [copy("Created", "创建时间"), r => stamp(r.created_at)],
    [copy("Approved by", "批准人"), r => r.approved_by || "—"],
  ];
  const compare = current && current.id !== rule.id ? [current, rule] : [rule];
  return <>
    <Table headers={[copy("Setting", "设置"), ...compare.map(r => term(r.status) + " v" + r.version)]}
      rows={fields.map(([title, display]) => [title, ...compare.map(r => <span key={r.id} style={staffSnapshotStyle}>{display(r)}</span>)])} />
    {publish && <Form idempotent label={copy("Approve and publish", "批准并发布")} run={(_, key) => save({}, key, rule)}>
      <p className="notice">{copy("Publishing replaces the active version of this rule, if any. Delivery still depends on the event source, channel and recipient eligibility.",
        "发布将替换同编号的现行版本。实际投递仍取决于业务事件、渠道和收件资格。")}</p>
      <label className="check"><input type="checkbox" required name="confirmed" />
        {copy("I reviewed the audience, template and delivery settings for", "我已复核接收对象、模板及投递设置：")} {rule.rule_code} v{rule.version}
      </label>
    </Form>}
  </>;
}

function StaffRules({ viewerId }: { viewerId: string }) {
  const load = useLoad(rulePath);
  const [dialog, select] = useState<RuleDialog>(null);
  return <NotificationRuleDesk viewerId={viewerId} load={load} dialog={dialog} select={select} />;
}

function CustomStaffRules({ viewerId }: { viewerId: string }) {
  const access = useLoad("/staff/me/effective-permissions");
  if (access.refreshing || access.error || access.data?.user_id !== viewerId
    || !Array.isArray(access.data?.permissions) || !access.data.permissions.includes("notifications.read_scoped")) return null;
  return <StaffRules viewerId={viewerId} />;
}

function ruleFailure(code: string | undefined, status?: number): StaffCopy {
  if (code === "STAFF_REAUTH_REQUIRED") return ["Sign in with MFA again before publishing.", "请重新登录并完成多因素验证后再发布。"];
  if (code === "SELF_REVIEW_FORBIDDEN") return ["Another authorized reviewer must approve your draft.", "本人草稿须由另一位有权限的员工审批。"];
  if (code === "VERSION_CONFLICT" || code === "INVALID_STATE") return ["The rule version changed. Review the current version.", "规则版本已变化，请核对当前版本。"];
  if (code === "MANDATORY_NOTIFICATION_RULE") return ["Check the required notice class, event, audience and core channels.", "请核对必达属性、事件、受众与主渠道，不能跨级或改派必达通知。"];
  if (status === 401 || status === 403) return ["Your session or permission changed. Sign in and check your access.", "登录状态或权限已变化，请重新登录并核对权限。"];
  if (status === 400 || status === 422) return ["Check the rule fields and try again.", "请核对规则字段后重试。"];
  if (status === 409) return ["The update conflicted with another change. Check the rule history.", "提交发生冲突，请核对规则历史。"];
  return ["The result is unconfirmed. Check the refreshed versions before retrying.", "操作结果尚未确认，请先核对刷新后的版本，避免重复提交。"];
}

export function NotificationRuleDesk({ viewerId, load, dialog, select }: {
  viewerId: string; load: ReturnType<typeof useLoad>; dialog: RuleDialog; select: (next: RuleDialog) => void;
}) {
  const { copy, term } = useStaffWords();
  const [feedback, notify] = useState<{ message: StaffCopy; error?: boolean } | null>(null);
  const inFlight = useRef(false);
  function open(next: RuleDialog) {
    if (inFlight.current) return;
    select(next);
    notify(null);
  }
  const reload = () => { select(null); load.reload(); };
  const save: RuleSave = async (body, key, publish) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await request(publish ? rulePath + "/" + publish.id + "/publish" : rulePath, "POST", body, key);
      const confirmed = response?.id && Number.isInteger(response.version) && (publish
        ? response.status === "published" && response.id === publish.id && response.version === publish.version && response.approved_by === viewerId
        : response.status === "draft" && response.rule_code === body.rule_code && response.created_by === viewerId);
      if (!confirmed) throw new RequestError("Unconfirmed rule response.");
      const version = response.rule_code + " v" + response.version;
      notify({ message: publish ? ["Published " + version + ".", "已发布 " + version + "。"]
        : ["Draft " + version + " saved for independent approval.", "已保存草稿 " + version + "，待他人审批。"] });
    } catch (error) {
      const e = error instanceof RequestError ? error : undefined;
      const message = ruleFailure(e?.code, e?.status);
      if (e?.status === 400 || e?.status === 422) throw new Error(copy(...message));
      notify({ error: true, message });
    } finally { inFlight.current = false; }
    reload();
  };
  const cellButton = { maxWidth: "100%", whiteSpace: "normal", height: "auto", paddingBlock: 6 } as const;
  const valid = (d: Row) => !load.interrupted && !load.denied && d.viewer_id === viewerId
    && typeof d.can_create === "boolean" && typeof d.mfa_fresh === "boolean"
    && Array.isArray(d.templates) && d.templates.every((tpl: Row) => tpl?.template_code && Array.isArray(tpl.locales))
    && Array.isArray(d.rules) && d.rules.every((r: Row) => r?.id && r.rule_code && Number.isInteger(r.version)
      && typeof r.event_type === "string" && typeof r.enabled === "boolean" && typeof r.is_mandatory_transactional === "boolean"
      && Array.isArray(r.channels) && Array.isArray(r.stop_conditions));
  return <Panel id="notification-rules" title={copy("Event rules & required notifications", "事件触发规则与必达通知保护")}
    subtitle={copy("Required security and transaction notices cannot be disabled globally. Publishing requires independent review and MFA in the last 15 minutes.",
      "安全与交易必达通知不能全局停用。规则须由另一位有权限的员工审批，发布需在 15 分钟内完成过多因素验证。")}>
    {feedback && (feedback.error ? <ErrorBlock error={copy(...feedback.message)} /> : <p className="notice" role="status">{copy(...feedback.message)}</p>)}
    <StaffReadout load={load} valid={valid}>{data => {
      const rows: Row[] = data.rules;
      const canCreate = data.can_create === true;
      const canStart = canCreate && data.templates.length > 0;
      const canExtend = (r: Row) => canCreate && r.can_create_version === true && ["draft", "published"].includes(r.status);
      const canPublish = (r: Row) => canCreate && r.status === "draft" && data.mfa_fresh === true && r.can_publish === true
        && r.is_author === false && !!r.created_by && r.created_by !== viewerId && r.publish_blocker === null;
      const selected = dialog && dialog.mode !== "new" ? rows.find(r => r.id === dialog.id) : undefined;
      const editing = dialog?.mode === "new" ? canStart : dialog?.mode === "version" && selected && canExtend(selected);
      const show = dialog?.mode === "details" && selected;
      const publish = !!show && canPublish(show);
      return <>
        <div className="actions">
          {canStart && <button type="button" className="button sm primary" onClick={() => open({ mode: "new" })}>{copy("Create rule", "新建规则")}</button>}
          <button type="button" className="button sm" onClick={() => { notify(null); reload(); }}>{copy("Refresh rules", "刷新规则")}</button>
          {!canCreate && <small>{copy("Read-only access", "仅可查看")}</small>}
          {canCreate && !canStart && <small>{copy("Publish a template before creating a new rule.", "新建规则前请先发布模板。")}</small>}
          {canCreate && data.mfa_fresh === false && rows.some(r => r.publish_blocker === "STAFF_REAUTH_REQUIRED") && <Link className="button sm" style={cellButton} href="/staff/login?next=%2Fadmin%2Fnotifications">
            {copy("Sign in with MFA to publish", "重新登录并验证后发布")}</Link>}
        </div>
        <Table headers={[copy("Rule / event", "规则 / 事件"), copy("Version / status", "版本 / 状态"), copy("Delivery", "投递设置"),
          copy("Template / channels", "模板 / 渠道"), copy("Actions", "操作")]}
          empty={copy("No notification rules yet.", "暂无通知规则。")}
          rows={rows.map(r => [
            <span className="cell-stack" key={r.id}><strong className="code">{r.rule_code}</strong><small className="muted">{r.event_type}</small></span>,
            <span className="cell-stack"><strong>v{r.version} · {term(r.status)}</strong>
              {r.publish_blocker && <small>{copy(...ruleFailure(r.publish_blocker))}</small>}</span>,
            <span className="cell-stack"><Tag tone={r.is_mandatory_transactional ? "red" : "gray"}>
              {r.is_mandatory_transactional ? copy("Required", "必达不可关") : copy("Configurable", "可配置")}</Tag>
              <small>{r.enabled ? copy("Enabled", "启用") : copy("Disabled", "停用")}</small></span>,
            <span className="cell-stack"><span className="code">{r.template_code}</span><small>{r.channels.map(term).join(", ")}</small></span>,
            <div className="actions">
              <button type="button" style={cellButton} className={"button sm" + (canPublish(r) ? " primary" : "")} onClick={() => open({ mode: "details", id: r.id })}>
                {canPublish(r) ? copy("Review & publish", "审核并发布") : copy("Details", "详情")}</button>
              {canExtend(r) && <button type="button" style={cellButton} className="button sm" onClick={() => open({ mode: "version", id: r.id })}>
                {copy("New version", "新建版本")}</button>}
            </div>,
          ])} />
        {(show || editing) && <ModalDrawer open wide onClose={() => open(null)}
          title={editing ? selected ? copy("New version", "新建版本") : copy("Create rule", "新建规则")
            : publish ? copy("Review rule draft", "审核规则草稿") : copy("Rule details", "规则详情")}
          subtitle={selected && <span className="code">{selected.rule_code} v{selected.version} · {term(selected.status)}</span>}>
          <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {editing && <RuleDraftForm key={selected?.id ?? "new"} base={selected} data={data} save={save} />}
            {show && show.status === "draft" && <RuleEventWarning rows={rows} event={show.event_type} code={show.rule_code} />}
            {show && <RuleReview rule={show} current={rows.find(r => r.rule_code === show.rule_code && r.status === "published")} publish={publish} save={save} />}
          </div>
        </ModalDrawer>}
      </>;
    }}</StaffReadout>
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

function StaffNotificationTemplatesPanel() {
  const { copy, term, count } = useStaffWords();
  const tplLoad = useLoad("/staff/admin/notification-templates");
  const readinessLoad = useLoad("/staff/admin/email-readiness");
  const fb = useStaffFeedback();

  const reloadAll = () => {
    tplLoad.reload();
    readinessLoad.reload();
  };

  return (
    <Panel
      title={copy("Notification templates & email readiness", "通知模板发布与邮件就绪状态")}
      subtitle={copy(
        "Create draft templates with validated variables ({ref}, {link}), publish independently, and verify live email delivery channels.",
        "维护仅包含安全变量 ({ref}, {link}) 的通知模板草稿，独立审核发布并核对邮件投递通道真实送达状态。",
      )}
      badge={<button type="button" className="button sm" onClick={reloadAll}>{copy("Refresh", "刷新")}</button>}
    >
      {fb.feedback}
      <StaffReadout load={readinessLoad} valid={r => !!r.channels && !!r.delivery_stats}>{(readiness) => {
        const resend = readiness.channels?.resend ?? {};
        const postmark = readiness.channels?.postmark ?? {};
        const stats = readiness.delivery_stats ?? {};
        return (
          <div className="metric-grid" style={{ marginBottom: 12 }}>
            <div className="metric-card">
              <span>{copy("Resend primary channel", "Resend 发信通道")}</span>
              <strong>{resend.configured ? copy("Configured", "已配置") : copy("Not configured", "未配置")}</strong>
              <small>
                {resend.connection_tested ? copy("Conn OK", "连通正常") : copy("Unverified", "未测连通")} ·{" "}
                {resend.verified_live_delivery ? copy("Live delivered", "已有实发") : copy("No live receipts", "暂无实发回执")}
              </small>
            </div>
            <div className="metric-card">
              <span>{copy("Postmark backup channel", "Postmark 备用通道")}</span>
              <strong>{postmark.configured ? copy("Configured", "已配置") : copy("Not configured", "未配置")}</strong>
              <small>
                {postmark.connection_tested ? copy("Conn OK", "连通正常") : copy("Unverified", "未测连通")} ·{" "}
                {postmark.verified_live_delivery ? copy("Live delivered", "已有实发") : copy("No live receipts", "暂无实发回执")}
              </small>
            </div>
            <div className="metric-card">
              <span>{copy("Live deliveries / deferred", "真实送达 / 延迟重投")}</span>
              <strong>{count(stats.live_delivered_count ?? 0)} / {count(stats.live_deferred_count ?? 0)}</strong>
              <small>{copy("Submitted", "已提交")}: {count(stats.live_submitted_count ?? 0)} · {copy("Bounced", "退信")}: {count(stats.live_bounced_count ?? 0)}</small>
            </div>
          </div>
        );
      }}</StaffReadout>

      <StaffReadout load={tplLoad} valid={r => Array.isArray(r.templates)}>{({ templates }) => (
        <Table
          headers={[
            copy("Template code", "模板编码"),
            copy("Locale", "语言"),
            copy("Version", "版本"),
            copy("Status", "状态"),
            copy("Subject", "标题模板"),
            copy("Action", "操作"),
          ]}
          empty={copy("No notification templates created yet.", "尚未创建通知模板。")}
          rows={templates.map((tpl: Row) => [
            <span className="code" key="c">{String(tpl.template_code ?? "")}</span>,
            String(tpl.locale ?? ""),
            `v${tpl.version ?? 1}`,
            <Tag key="st" tone={tpl.status === "published" ? "green" : tpl.status === "draft" ? "yellow" : "gray"}>{term(String(tpl.status ?? ""))}</Tag>,
            String(tpl.subject_template ?? ""),
            tpl.status === "draft" ? (
              <Action sm key="pub" run={() => fb.run(async () => {
                await request(`/staff/admin/notification-templates/${tpl.id}/publish`, "POST", {});
                reloadAll();
                return [
                  `Published template ${tpl.template_code} (${tpl.locale}) v${tpl.version}.`,
                  `模板 ${tpl.template_code} (${tpl.locale}) v${tpl.version} 已发布。`,
                ];
              })}>{copy("Publish draft", "发布草稿")}</Action>
            ) : (
              <span key="done" className="small muted">{copy("Published", "已生效")}</span>
            ),
          ])}
        />
      )}</StaffReadout>

      <details style={{ marginTop: 12 }}>
        <summary className="button sm">{copy("New template draft", "新建通知模板草稿")}</summary>
        <Form
          label={copy("Save template draft", "保存模板草稿")}
          run={async (f) => {
            await fb.run(async () => {
              const allowed = ["ref", "link"].filter((v) => f.get(`var_${v}`) === "on");
              await request("/staff/admin/notification-templates", "POST", {
                template_code: text(f, "template_code"),
                locale: text(f, "locale"),
                subject_template: text(f, "subject_template"),
                body_template: text(f, "body_template"),
                allowed_variables: allowed,
              });
              reloadAll();
              return ["Notification template draft created.", "通知模板草稿已创建。"];
            });
          }}
        >
          <label>{copy("Template code", "模板编码")}<input name="template_code" required minLength={2} maxLength={80} placeholder="order.ready" /></label>
          <label>{copy("Locale", "语言")}
            <select name="locale" defaultValue="en-US">
              <option value="en-US">en-US</option>
              <option value="zh-CN">zh-CN</option>
            </select>
          </label>
          <label>{copy("Subject template", "邮件标题模板")}<input name="subject_template" required maxLength={200} /></label>
          <label>{copy("Body template", "邮件正文模板")}<textarea name="body_template" rows={3} required maxLength={2000} /></label>
          <div className="row wrap">
            <label><input type="checkbox" name="var_ref" defaultChecked /> {copy("Allow {ref}", "允许 {ref} 单号变量")}</label>
            <label><input type="checkbox" name="var_link" defaultChecked /> {copy("Allow {link}", "允许 {link} 跳转变量")}</label>
          </div>
        </Form>
      </details>
    </Panel>
  );
}
