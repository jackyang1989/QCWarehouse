"use client";

import type { SpecialInspectionCheck } from "../packages/core/special-inspection";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { hasStaffAccess, staffAccess } from "../packages/core/staff-access";
import { t } from "../packages/core/i18n/messages";
import { useLocale } from "./locale-context";
import { manualQuoteServiceLabel } from "./public-manual-quote";
import { inquiryHref, inquirySource, linkedInquiry, sameInquiry } from "./inquiry-reference";
import type { Actor } from "../packages/core/common";
import { Empty, ErrorBlock, Panel, request, RequestError, Table, Tag, useLoad, useWorkspaceStamp } from "./ui";

type InquiryRow = {
  id: string;
  public_no: string;
  ticket_id: string;
  ticket_public_no: string;
  inquiry_type: string;
  status: string;
  priority: string;
  source_route: string;
  locale: string;
  contact_email_masked: string;
  contact_company: string | null;
  verification_status: string;
  subject: string;
  sample_count: number;
  assignee_name: string | null;
  revision: number;
  created_at: string;
  latest_quote_id: string | null;
  latest_quote_no: string | null;
  latest_quote_status: string | null;
  latest_quote_version: number | null;
  latest_quote_currency: string | null;
  latest_quote_total_cents: number | null;
  latest_quote_valid_until: string | null;
  latest_order_public_no?: string | null;
  latest_claim_payment_status?: string | null;
};

type InquiryListResp = {
  summary: {
    total: number;
    awaiting_verification: number;
    open_queue: number;
    quote_drafting: number;
    quote_sent: number;
    declined_or_expired: number;
  };
  inquiries: InquiryRow[];
};

type QuoteTerms = {
  quote_no: string;
  line_items: Array<{
    code: string;
    group_id?: string | null;
    product_type_code?: string | null;
    product_name_en?: string;
    product_name_zh?: string;
    service_type?: string;
    label_en: string;
    label_zh: string;
    quantity: number;
    unit_cents: number;
    amount_cents: number;
    fulfillment_checks?: SpecialInspectionCheck[];
  }>;
  exclusions_en: string;
  exclusions_zh: string;
  executable_capabilities: string[];
  turnaround_business_days: number | null;
  terms_conditions_en: string;
  terms_conditions_zh: string;
  currency: string;
  total_cents: number;
  subtotal_cents: number;
  discount_cents: number;
  valid_until: string | null;
  scope_summary_en: string;
  scope_summary_zh: string;
};

type QuoteRecord = QuoteTerms & {
  id: string;
  inquiry_id: string;
  ticket_id: string;
  status: string;
  current_version: number;
  revision: number;
  submitted_by: string | null;
  updated_by: string;
  approved_by: string | null;
  sent_at: string | null;
  declined_reason: string | null;
  withdrawn_reason: string | null;
  converted_order_id?: string | null;
  converted_order_public_no?: string | null;
  converted_order_state?: string | null;
  claim_payment_status?: string | null;
};

type InquiryDetailResp = {
  inquiry: InquiryRow & {
    contact_email?: string;
    description: string;
    internal_notes: string | null;
    closed_reason: string | null;
    service_groups_snapshot: InquiryGroup[];
    estimate_summary_snapshot: Record<string, unknown> | null;
  };
  quotes: QuoteRecord[];
  versions: Array<{
    id: string;
    quote_id: string;
    quote_no: string;
    snapshot: QuoteTerms & { inquiry_public_no: string; version: number };
    version: number;
    currency: string;
    total_cents: number;
    valid_until: string;
    snapshot_hash: string;
    sent_at: string;
  }>;
};

function fmtMoney(cents: number | null, currency: string | null) {
  if (cents === null || cents === undefined) return "—";
  const cur = currency ?? "USD";
  return `${cur === "CNY" ? "¥" : "$"}${(cents / 100).toFixed(2)} ${cur}`;
}

type Words = [string, string];
const inquiryStates: Record<string, Words> = {
  new: ["新咨询", "New"], awaiting_verification: ["待邮箱验证", "Awaiting email verification"],
  assigned: ["已分配", "Assigned"], clarification_needed: ["待澄清", "Needs clarification"],
  quote_drafting: ["报价起草中", "Drafting quote"], quote_sent: ["报价已发出", "Quote issued"],
  accepted: ["已接受", "Accepted"], declined: ["客户已拒绝", "Declined"], expired: ["已过期", "Expired"],
  converted: ["已转单", "Converted to order"], closed: ["已关闭", "Closed"],
};
const labels: Record<string, Words> = {
  ...inquiryStates,
  unverified: ["邮箱未验证", "Email unverified"], verified_guest_email: ["访客邮箱已验证", "Guest email verified"],
  authenticated_customer: ["已登录客户", "Signed-in customer"],
  draft: ["草稿", "Draft"], in_review: ["待独立审批", "In review"], sent: ["已签发", "Issued"],
  superseded: ["已被替代", "Superseded"], withdrawn: ["已撤回", "Withdrawn"], claimed: ["已认领", "Claimed"],
  awaiting_payment: ["待付款", "Awaiting payment"], paid: ["已付款", "Paid"], cancelled: ["已取消", "Cancelled"],
  on_hold: ["暂停", "On hold"], action_pending: ["待客户处置", "Customer action required"],
  visual_workmanship: ["外观工艺核验", "Visual workmanship"], flat_measurement: ["平铺尺寸实测", "Flat measurement"],
};

function useWords() {
  const { locale } = useLocale();
  const l = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const state = (value?: string | null) => {
    if (value && Object.hasOwn(labels, value)) return l(...labels[value]);
    const key = "state." + value, label = t(locale, key);
    return label === key ? l("尚未确认", "Unconfirmed") : label;
  };
  return { l, state, isZh: locale === "zh-CN" };
}

function quoteError(error: RequestError): Words {
  if (error.code === "STAFF_REAUTH_REQUIRED") return ["请重新登录并完成 MFA 验证后再审批。", "Sign in again and complete MFA before approving."];
  if (error.code === "SELF_REVIEW_FORBIDDEN") return ["不能审批本人拟定或提交的报价。", "You cannot approve a quote you drafted or submitted."];
  if (error.code === "MANUAL_QUOTE_PREVIOUS_ORDER_UNRESOLVED") return ["须先取消原订单并核清其付款状态，才能继续替换报价。", "The earlier order must be cancelled and its payment status verified before issuing a replacement quote."];
  if (error.code === "QUOTE_TURNAROUND_UNVERIFIED") return ["请核实交期，撤回待审批稿后重新报价。", "Confirm the turnaround, withdraw the draft under review and reissue the quote."];
  if (error.code === "QUOTE_PRODUCT_UNVERIFIED") return ["请核对原咨询的商品、组别和可用服务模板。撤回有误的送审稿，按实际范围重新报价。", "Check the inquiry’s products, groups and available templates. Withdraw the incorrect draft and issue a corrected quote."];
  if (error.code === "QUOTE_STALE") return ["定价依据已变更，签发前请重新核价。", "Pricing has changed. Review the current rates before issuing this quote."];
  if (error.code === "INQUIRY_CLOSED") return ["咨询已关闭或转单，不能再起草或签发报价。", "This inquiry is closed or converted. No new quote can be drafted or issued."];
  if (error.code === "INVALID_VALID_UNTIL") return ["请检查报价有效期，提交或审批时须至少剩余 5 分钟。", "Check the expiry date. More than five minutes must remain for submission or approval."];
  if (error.status === 401 || error.status === 403) return ["无法执行该操作。请核对登录状态及权限。", "Action denied. Check your sign-in and permissions."];
  if (error.status === 409 || error.status === 404) return ["无法按当前版本操作，请刷新后核对报价。", "This version is no longer actionable. Refresh and check the quote."];
  if (error.status === 400 || error.status === 422) return ["请核对中英文内容、数量、价格、交期和专项检查。", "Check both languages, quantity, price, turnaround and special checks."];
  return ["未能确认操作结果，请先刷新核对，避免重复提交。", "The result could not be confirmed. Refresh and check before retrying."];
}

function hasTerms(q: QuoteTerms) {
  return Array.isArray(q?.line_items) && q.line_items.length > 0 && q.line_items.every(line =>
    typeof line.label_en === "string" && typeof line.label_zh === "string"
    && [line.quantity, line.unit_cents, line.amount_cents].every(Number.isSafeInteger))
    && [q.scope_summary_en, q.scope_summary_zh, q.exclusions_en, q.exclusions_zh, q.terms_conditions_en, q.terms_conditions_zh]
      .every(value => typeof value === "string")
    && [q.subtotal_cents, q.discount_cents, q.total_cents].every(Number.isSafeInteger)
    && Array.isArray(q.executable_capabilities) && (q.turnaround_business_days === null || Number.isInteger(q.turnaround_business_days));
}

// For approval use only the selected quote revision. For history use only the issued snapshot.
export function ReadOnlyQuoteTerms({quote: q}: {quote: QuoteTerms}) {
  const { l, isZh } = useWords();
  if (!hasTerms(q)) return <ErrorBlock error={l("报价明细不完整，请重新读取。", "Quote details are incomplete. Reload the inquiry.")} />;
  const pair = (en: string, zh: string) => <>
    <div lang="en" style={{whiteSpace:"pre-wrap"}}>EN · {en || "—"}</div>
    <div lang="zh-CN" style={{whiteSpace:"pre-wrap"}}>ZH · {zh || "—"}</div>
  </>;
  return <div className="small" style={{display:"grid", gap:8, minWidth:0}}>
    {q.line_items.map((line, index) => <div key={index}>
      <strong>{l("服务项目", "Service")} {index + 1} · {line.code}</strong>
      <div>{l("服务类型", "Service type")}: {manualQuoteServiceLabel(line.service_type, isZh)}</div>
      <div>{l("商品", "Product")}: {line.product_type_code
        ? [l(line.product_name_zh ?? "", line.product_name_en ?? ""), line.product_type_code].filter(Boolean).join(" · ")
        : l("未核实，须补正后方可转单", "Unverified. Reissue before conversion.")}
        {line.group_id && <> · {l("组", "Group")} {line.group_id}</>}
      </div>
      {pair(line.label_en, line.label_zh)}
      <div>{l("件数", "Quantity")}: {line.quantity} · {l("单价", "Unit price")}: {fmtMoney(line.unit_cents, q.currency)} · {l("金额", "Line total")}: {fmtMoney(line.amount_cents, q.currency)}</div>
      {line.fulfillment_checks?.map((check, n) => <div key={n}>
        <strong>{l("专项检查", "Special check")} {n + 1}</strong>
        {pair(check.label_en, check.label_zh)}
        {pair(check.method_en, check.method_zh)}
        {check.result_type === "measurement" ? l("实测数值", "Measurement") + " · " + (check.unit === "count" ? l("个", "count") : check.unit) : l("文字观察", "Observation")}
        {" · "}{check.requires_photo ? l("须拍原件照片", "Original photo required") : l("照片非必需", "Photo optional")}
      </div>)}
    </div>)}
    <div>{l("小计", "Subtotal")}: {fmtMoney(q.subtotal_cents, q.currency)} · {l("折扣", "Discount")}: {fmtMoney(q.discount_cents, q.currency)} · <strong>{l("总额", "Total")}: {fmtMoney(q.total_cents, q.currency)}</strong></div>
    <div><strong>{l("服务范围", "Scope")}</strong>{pair(q.scope_summary_en, q.scope_summary_zh)}</div>
    {q.executable_capabilities.length > 0 && <div>{l("可执行项目", "Capabilities")}: {q.executable_capabilities.map(code =>
      Object.hasOwn(labels, code) ? l(...labels[code]) : code).join(" · ")}</div>}
    <div><strong>{l("不含项目", "Exclusions")}</strong>{pair(q.exclusions_en, q.exclusions_zh)}</div>
    <div><strong>{l("交期（工作日）", "Turnaround (business days)")}: {q.turnaround_business_days ?? "—"}</strong></div>
    <div><strong>{l("报价条款", "Terms and conditions")}</strong>{pair(q.terms_conditions_en, q.terms_conditions_zh)}</div>
  </div>;
}

type Identity = Pick<InquiryRow, "id" | "public_no" | "ticket_id" | "ticket_public_no">;

export function AdminInquiriesDesk({ actor }: { actor: Actor }) {
  const source = inquirySource(useSearchParams());
  const key = source ? source.ticket_public_no + source.ticket_id : String(source);
  return <InquiryQueue key={[actor.id, actor.org, ...actor.roles, key].join(":")} actor={actor} source={source} />;
}

function InquiryQueue({ actor, source }: { actor: Actor; source: ReturnType<typeof inquirySource> }) {
  const { l, state } = useWords();
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<(Identity & {pin?: boolean}) | null>(null);
  const listQuery = new URLSearchParams();
  if (statusFilter) listQuery.set("status", statusFilter);
  if (source) listQuery.set("q", source.ticket_public_no);
  else if (search.trim()) listQuery.set("q", search.trim());
  const listUrl = "/staff/admin/inquiries" + (listQuery.size ? "?" + listQuery : "");
  const listLoad = useLoad(source === false ? null : listUrl);
  const data = !listLoad.error && !listLoad.denied && !listLoad.interrupted && Array.isArray(listLoad.data?.inquiries)
    ? listLoad.data as InquiryListResp : undefined;
  const rows = data?.inquiries ?? [];
  const match = source ? linkedInquiry(rows, source) : selected && linkedInquiry(rows, selected);
  // A write can move the case out of the active status filter. Keep only its original
  // identifiers while changing the query. A conflicting identity is never followed.
  const retarget = !!(selected && statusFilter && data && !listLoad.refreshing && !rows.some(r =>
    r.id === selected.id || r.public_no === selected.public_no || r.ticket_id === selected.ticket_id || r.ticket_public_no === selected.ticket_public_no));
  useEffect(() => {
    if (retarget && selected) {
      setSearch(selected.ticket_public_no);
      setStatusFilter("");
      setSelected({...selected, pin:true});
    }
  }, [retarget, selected]);
  const checking = retarget || listLoad.refreshing;
  const verified = match && (!selected || sameInquiry(selected, match)) ? match : null;
  const chosen = selected && checking && !listLoad.denied && !listLoad.error && !listLoad.interrupted ? selected : verified;
  const canOpenCase = hasStaffAccess(actor.roles, staffAccess.orders);
  const linked = source !== null;

  return <div style={{display:"grid", gap:16, gridTemplateColumns:"minmax(0, 1fr)", overflowWrap:"anywhere"}}>
    <Panel title={l("咨询与人工报价", "Inquiries and manual quotes")}>
      <p className="muted small">{l(
        "先核对需求和报价明细，再提交另一位授权人员通过 MFA 审批。签发报价不代表已下单或付款。",
        "Check the requirements and pricing before submitting to a different approver with MFA. Issuing a quote does not place or pay for an order."
      )}</p>
      {linked ? <p><Link href="/admin/inquiries">{l("查看全部咨询", "View all inquiries")}</Link></p> :
        data?.summary && !listLoad.refreshing && <div className="pub-meta-grid" style={{marginBlock:12}}>
          <div className="pub-meta-cell"><span>{l("总咨询数", "All inquiries")}</span><strong>{data.summary.total}</strong></div>
          <div className="pub-meta-cell"><span>{l("待邮箱验证", "Awaiting email verification")}</span><strong>{data.summary.awaiting_verification}</strong></div>
          <div className="pub-meta-cell"><span>{l("待跟进", "Needs follow-up")}</span><strong>{data.summary.open_queue}</strong></div>
          <div className="pub-meta-cell"><span>{l("起草中 / 已签发", "Drafting / issued")}</span><strong>{data.summary.quote_drafting} / {data.summary.quote_sent}</strong></div>
        </div>}
      <div className="row flexwrap" style={{gap:8, marginBottom:12}}>
        {!linked && <>
          <select aria-label={l("咨询状态", "Inquiry status")} style={{maxWidth:"100%"}} value={statusFilter}
            onChange={e => {setSelected(null); setStatusFilter(e.target.value);}}>
            <option value="">{l("全部状态", "All statuses")}</option>
            {Object.keys(inquiryStates).map(key => <option key={key} value={key}>{state(key)}</option>)}
          </select>
          <input type="search" aria-label={l("搜索咨询", "Search inquiries")} value={search}
            onChange={e => {setSelected(null); setSearch(e.target.value);}}
            placeholder={l("咨询编号、工单号、主题、脱敏邮箱…", "Inquiry or case number, subject, masked email…")}
            style={{minWidth:0, maxWidth:"100%", flex:"1 1 260px"}} />
        </>}
        {source !== false && <button type="button" className="button sm" disabled={listLoad.refreshing}
          onClick={listLoad.reload}>{l("刷新列表", "Refresh list")}</button>}
      </div>
      {checking ? <p role="status">{l("正在读取咨询…", "Loading inquiries…")}</p>
        : (linked || selected) && !chosen ? <ErrorBlock error={l("无法确认唯一的关联咨询，请核对原工单和访问权限。", "The linked inquiry could not be verified. Check the case and your access.")} />
        : !data ? <ErrorBlock error={l("无法读取咨询列表，请检查权限或刷新重试。", "Cannot load inquiries. Check your access or refresh the list.")} />
        : <Table headers={[l("咨询编号", "Inquiry"), l("状态 / 验证", "Status / verification"), l("主题与联系", "Subject and contact"), l("件数", "Samples"), l("最新报价", "Latest quote"), l("操作", "Action")]}
          empty={l("当前筛选条件下暂无咨询。", "No inquiries match these filters.")}
          rows={(linked || selected?.pin ? (verified ? [verified] : []) : rows).map(row => [
            <><div className="code">{row.public_no}</div>
              {canOpenCase ? <Link className="small" href={"/admin/tickets/" + row.ticket_id}>{row.ticket_public_no}</Link> : row.ticket_public_no}</>,
            <div className="row flexwrap" style={{gap:4}}>
              <Tag tone={row.status === "quote_sent" ? "green" : row.status === "declined" ? "red" : "blue"}>{state(row.status)}</Tag>
              <Tag tone={row.verification_status === "unverified" ? "yellow" : "outline"}>{state(row.verification_status)}</Tag>
            </div>,
            <><strong>{row.subject}</strong>
              <div className="small muted">{row.contact_email_masked}{row.contact_company ? " · " + row.contact_company : ""}</div></>,
            row.sample_count,
            row.latest_quote_no ? <>
              <span className="code">{row.latest_quote_no}</span> v{row.latest_quote_version} · {state(row.latest_quote_status)}
              <div className="small muted">{fmtMoney(row.latest_quote_total_cents, row.latest_quote_currency)}</div>
              {row.latest_order_public_no && <div className="small">
                {l("订单", "Order")} {canOpenCase ? <Link className="code" href={"/admin/orders/" + row.latest_order_public_no}>{row.latest_order_public_no}</Link> : row.latest_order_public_no}
                {" · "}{state(row.latest_claim_payment_status)}
              </div>}
            </> : "—",
            chosen?.id === row.id ? <a className="small" href="#inquiry-detail">{l("查看详情", "View details")}</a> :
              <button type="button" className="button sm" onClick={() => setSelected({
                id:row.id, public_no:row.public_no, ticket_id:row.ticket_id, ticket_public_no:row.ticket_public_no,
              })}>{l("打开报价", "Open quote")}</button>,
          ])} />}
    </Panel>
    {chosen && <InquiryDetail key={[chosen.id, chosen.public_no, chosen.ticket_id, chosen.ticket_public_no].join(":")} actor={actor} row={chosen} refreshing={checking} reload={listLoad.reload} />}
  </div>;
}

type Receipt = {
  quote: QuoteRecord;
  guest_view_url?: string;
  email_dispatch_state?: string;
  version_snapshot?: {version: number; snapshot_hash: string};
};

type InquiryProps = {actor: Actor; row: Identity; refreshing: boolean; reload: () => void};

function InquiryDetail(props: InquiryProps) {
  const { l } = useWords();
  const { row } = props;
  const detailLoad = useLoad("/staff/admin/inquiries/" + row.id);
  const detail = detailLoad.data as InquiryDetailResp | undefined;
  if (!detail && detailLoad.refreshing) return <p id="inquiry-detail" role="status">{l("正在核对咨询…", "Checking inquiry details…")}</p>;
  // Denial, loss of access or a mismatched response destroys all editor state,
  // including one-time guest links. An ordinary in-flight refresh only hides it.
  if (!detail || detailLoad.error || detailLoad.denied || detailLoad.interrupted || !sameInquiry(row, detail.inquiry)
    || !Array.isArray(detail.quotes) || !Array.isArray(detail.versions)
    || detail.quotes.some(q => q.inquiry_id !== row.id || q.ticket_id !== row.ticket_id)) {
    return <div id="inquiry-detail">
      <ErrorBlock error={l("无法核对咨询详情，请检查原工单和访问权限。", "Cannot verify the inquiry details. Check the case and your access.")} />
      <button className="button sm" type="button" onClick={detailLoad.reload}>{l("重新读取详情", "Reload details")}</button>
    </div>;
  }
  return <QuoteEditor {...props} detail={detail} detailLoad={detailLoad} />;
}

type InquiryGroup = {
  group_id: string; product_type_code: string; service_type: "inspection" | "compare" | "reference_match"; base_qty: number;
};
type CatalogProduct = { code: string; name_zh: string; name_en: string };
type DraftGroup = {
  product: string; service: InquiryGroup["service_type"]; quantity: string; unit: string;
  labelEn: string; labelZh: string; checks: SpecialInspectionCheck[];
};

export function inquiryQuoteGroups(groups: InquiryGroup[]): DraftGroup[] {
  return (groups.length ? groups : [null]).map(group => ({
    product: group?.product_type_code ?? "", service: group?.service_type ?? "inspection",
    quantity: String(group?.base_qty ?? 1), unit: "", labelEn: "", labelZh: "", checks: [],
  }));
}

export function draftQuoteItems(lines: DraftGroup[], groups: InquiryGroup[], catalog: CatalogProduct[]) {
  if (!lines.length || (groups.length && groups.length !== lines.length)) return null;
  const items = [];
  for (const [index, line] of lines.entries()) {
    const source = groups[index];
    const product = catalog.find(p => p.code === line.product);
    const qty = Number(line.quantity), unit = Number(line.unit);
    if (!product || !line.unit.trim() || !Number.isSafeInteger(qty) || qty < 1 ||
        !Number.isSafeInteger(unit) || unit < 0 || !Number.isSafeInteger(qty * unit) ||
        line.service === "reference_match" || (line.service === "compare" && (line.checks.length || ![2, 3].includes(qty))) ||
        (source && (!source.group_id || source.product_type_code !== product.code || source.service_type !== line.service))) return null;
    items.push({
      code: "CUSTOM_MANUAL_" + String(index + 1).padStart(2, "0"),
      group_id: source?.group_id ?? "manual-" + (index + 1),
      product_type_code: product.code,
      service_type: line.checks.length ? "custom_manual" : line.service,
      ...(line.checks.length ? { fulfillment_checks: line.checks } : {}),
      label_en: line.labelEn.trim() || product.name_en,
      label_zh: line.labelZh.trim() || product.name_zh,
      quantity: qty, unit_cents: unit, amount_cents: qty * unit, is_manual_override: false,
    });
  }
  return items.some(item => item.amount_cents > 0) ? items : null;
}

// No assumed turnaround, measurement count or capabilities. The actual
// fulfillment template is resolved from the selected product on the server.
export function draftQuoteScope(turnaround: string, en: string, zh: string) {
  const days = Number(turnaround);
  if (!Number.isSafeInteger(days) || days < 1 || days > 120 || en.trim().length < 4 || zh.trim().length < 2) return null;
  return {turnaround_business_days: days, scope_summary_en: en.trim(), scope_summary_zh: zh.trim()};
}

function QuoteEditor({actor, row, refreshing, reload, detail, detailLoad}: InquiryProps & {
  detail: InquiryDetailResp; detailLoad: ReturnType<typeof useLoad>;
}) {
  const { l, state } = useWords();
  const stamp = useWorkspaceStamp();
  const [banner, setBanner] = useState<Words | null>(null);
  const [actionError, setActionError] = useState<RequestError | null>(null);
  const [guestLink, setGuestLink] = useState<{url: string; quoteId: string; version: number} | null>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const selectedId = row.id;
  const canApprove = hasStaffAccess(actor.roles, ["super_admin", "reviewer"]);
  const canOpenCase = hasStaffAccess(actor.roles, staffAccess.orders);

  // Draft builder form state
  const catalogLoad = useLoad("/catalog");
  const products: CatalogProduct[] = !catalogLoad.error && !catalogLoad.refreshing &&
    Array.isArray(catalogLoad.data?.knowledge_catalog?.product_types) ? catalogLoad.data.knowledge_catalog.product_types : [];
  const groups = detail.inquiry.service_groups_snapshot;
  const [lines, setLines] = useState(() => inquiryQuoteGroups(groups));
  const draftItems = draftQuoteItems(lines, groups, products);
  const [turnaroundDays, setTurnaroundDays] = useState("");
  const [scopeEn, setScopeEn] = useState("");
  const [scopeZh, setScopeZh] = useState("");
  const terms = draftQuoteScope(turnaroundDays, scopeEn, scopeZh);
  const [validDays, setValidDays] = useState("7");
  const [internalCostNote, setInternalCostNote] = useState("");
  if (refreshing || detailLoad.refreshing) return <p id="inquiry-detail" role="status">{l("正在核对咨询…", "Checking inquiry details…")}</p>;
  const open = !["closed", "converted"].includes(detail.inquiry.status);

  async function runAction(status: "draft" | "in_review" | "sent" | "withdrawn", write: () => Promise<Receipt>, quote?: QuoteRecord) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError(null);
    setBanner(null);
    setGuestLink(null);
    try {
      const res = await write(), saved = res?.quote;
      if (!saved?.id || !saved.quote_no || saved.inquiry_id !== row.id || saved.ticket_id !== row.ticket_id || saved.status !== status
        || (quote && (saved.id !== quote.id || saved.quote_no !== quote.quote_no || saved.current_version !== quote.current_version))) {
        throw new RequestError("Unconfirmed quote response");
      }
      const no = saved.quote_no;
      if (status === "sent") {
        if (!res.version_snapshot?.snapshot_hash || res.version_snapshot.version !== saved.current_version) {
          throw new RequestError("Missing issued version");
        }
        if (res.guest_view_url) setGuestLink({url:res.guest_view_url, quoteId:saved.id, version:saved.current_version});
        const dispatch = res.email_dispatch_state;
        const delivery: Words = dispatch === "demo_simulated" ? ["仅模拟邮件，未实际发送。", "Simulated email only. No email was sent."]
          : dispatch === "submitted" ? ["邮件已提交，尚未确认送达。", "Email submitted. Delivery is not confirmed."]
          : dispatch === "deferred" ? ["邮件发送已延后，尚未确认送达。", "Email deferred. Delivery is not confirmed."]
          : ["尚未确认邮件发送状态。", "Email status unconfirmed."];
        const version = no + " v" + saved.current_version;
        setBanner(["已签发并固化报价 " + version + "。" + delivery[0], "Approved and issued " + version + ". The version is locked. " + delivery[1]]);
      } else if (status === "draft") setBanner(["已保存报价草稿 " + no + "。", "Saved quote draft " + no + "."]);
      else if (status === "in_review") setBanner(["报价 " + no + " 已提交独立审批。", "Submitted " + no + " for independent review."]);
      else setBanner(["报价 " + no + " 已撤回。", "Withdrew quote " + no + "."]);
      reload();
      detailLoad.reload();
    } catch (error) {
      const failure = error instanceof RequestError ? error : new RequestError("Unconfirmed response");
      setActionError(failure);
      if (failure.status !== 400 && failure.status !== 422) {
        reload();
        detailLoad.reload();
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function createQuoteDraft() {
    if (!draftItems || !terms) return;
    const days = Math.max(1, Math.min(60, Math.floor(Number(validDays) || 7)));
    const validUntil = new Date(Date.now() + days * 86_400_000).toISOString();
    await runAction("draft", () => request(
        `/staff/admin/inquiries/${selectedId}/quotes`,
        "POST",
        {
          currency: "USD",
          locale: "en-US",
          line_items: draftItems,
          discount_cents: 0,
          ...terms,
          exclusions_en: "Excludes destructive lab testing and international freight.",
          exclusions_zh: "不含破坏性实验室测试及国际段运费。",
          terms_conditions_en: "Turnaround begins after all parcels arrive and pass intake check-in.",
          terms_conditions_zh: "交期自全部包裹到仓完成点收建档后起算。",
          internal_cost_note: internalCostNote.trim() || null,
          valid_until: validUntil,
        },
        crypto.randomUUID(),
      ));
  }

  function changeQuote(quote: QuoteRecord, action: "submit" | "approve-send" | "withdraw") {
    const input = action === "withdraw" ? {reason:"Withdrawn for scope revision"} :
      {note: action === "submit" ? "Submitted for independent approval" : "Approved and issued guest quote link"};
    return runAction(action === "submit" ? "in_review" : action === "approve-send" ? "sent" : "withdrawn", () =>
      request("/staff/admin/manual-quotes/" + quote.id + "/" + action, "POST",
        {expected_revision:quote.revision, ...input}, crypto.randomUUID()), quote);
  }

  return <Panel id="inquiry-detail" title={l("咨询详情", "Inquiry details") + " · " + row.public_no + " · " + l("工单 ", "Case ") + row.ticket_public_no}>
    {busy && <p role="status">{l("正在提交…", "Submitting…")}</p>}
    {banner && <div className="line-note" role="status"><strong>{l(...banner)}</strong></div>}
    {guestLink && detail.quotes.some(q => q.id === guestLink.quoteId && q.current_version === guestLink.version && q.status === "sent") &&
      <div className="line-note">
        <strong>{l("访客受控只读报价链接（仅展示一次）：", "Read-only guest quote link (shown once):")}</strong>
        <div className="code" style={{wordBreak:"break-all", whiteSpace:"normal"}}>{guestLink.url}</div>
      </div>}
    {actionError && <>
      <ErrorBlock error={l(...quoteError(actionError))} />
      {actionError.code === "STAFF_REAUTH_REQUIRED" && <Link className="button sm" href={"/staff/login?next=" + encodeURIComponent(inquiryHref(row.ticket_public_no, row.ticket_id) ?? "/admin/inquiries")}>
        {l("重新登录", "Sign in again")}
      </Link>}
    </>}
    <div className="detail-layout">
      <div style={{display:"grid", gap:14, minWidth:0}}>
        <div>
          <p><strong>{l("主题", "Subject")}: </strong>{detail.inquiry.subject}</p>
          <p style={{whiteSpace:"pre-wrap"}}><strong>{l("需求描述", "Request")}: </strong>{detail.inquiry.description}</p>
          <p className="small muted">
            {l("联系邮箱", "Email")}: {canOpenCase && detail.inquiry.contact_email || detail.inquiry.contact_email_masked}
            {" · "}{l("来源", "Source")}: {detail.inquiry.source_route}
            {" · "}{l("验证", "Verification")}: {state(detail.inquiry.verification_status)}
          </p>
        </div>
        <div>
          <h3>{l("人工报价", "Manual quotes")} ({detail.quotes.length})</h3>
          {detail.quotes.length === 0 && <Empty>{l("此咨询尚无人工报价。", "No manual quote has been drafted for this inquiry.")}</Empty>}
          {detail.quotes.map(q => {
            const independent = !!q.submitted_by && !!q.updated_by && q.submitted_by !== actor.id && q.updated_by !== actor.id;
            const missingTurnaround = (groups.length > 0 || (Array.isArray(q.line_items) && q.line_items.some(item => item.group_id != null))) &&
              (!Number.isSafeInteger(q.turnaround_business_days) || !q.turnaround_business_days ||
                q.turnaround_business_days < 1 || q.turnaround_business_days > 120);
            const canIssue = canApprove && independent && open && hasTerms(q) && !missingTurnaround;
            return <div key={q.id} className="line-note" style={{display:"grid", gap:8}}>
              <div className="row flexwrap" style={{justifyContent:"space-between", gap:8}}>
                <strong>{q.quote_no} · v{q.current_version} · {l("修订", "Revision")} {q.revision}</strong>
                <Tag tone={q.status === "sent" ? "green" : ["declined", "withdrawn", "expired"].includes(q.status) ? "red" : "blue"}>{state(q.status)}</Tag>
              </div>
              <div className="small">
                {l("总额", "Total")}: <strong>{fmtMoney(q.total_cents, q.currency)}</strong> · {l("有效期至", "Valid until")}: {stamp(q.valid_until ?? undefined)}
              </div>
              {["draft", "in_review"].includes(q.status) ? <>
                <strong>{q.status === "in_review" ? l("本次送审内容（只读）", "Submitted for review (read-only)") : l("草稿明细（只读）", "Draft details (read-only)")}</strong>
                <ReadOnlyQuoteTerms quote={q} />
                {missingTurnaround && open && <p role="alert">
                  {l("尚无有效交期，不能签发。请先撤回此稿，核实后", "A confirmed turnaround is required. Withdraw this draft, verify it and ")}
                  <a href="#quote-product-editor">{l("重新报价", "prepare a corrected quote")}</a>{l("。", ".")}
                </p>}
              </> : <div className="small muted">{l(q.scope_summary_zh, q.scope_summary_en)}</div>}
              {open && !q.converted_order_public_no && q.status === "sent" && <p className="small">
                {l("若商品、模板或交期无法确认，请核实原咨询并", "If a product, template or turnaround is unconfirmed, verify the original inquiry and ")}
                <a href="#quote-product-editor">{l("起草替换报价", "draft a replacement quote")}</a>
              </p>}
              {q.converted_order_public_no && <div className="small">
                {l("关联订单", "Linked order")}: {canOpenCase ? <Link className="code" href={"/admin/orders/" + q.converted_order_public_no}>{q.converted_order_public_no}</Link> : q.converted_order_public_no}
                {" · "}{state(q.converted_order_state)} · {l("付款状态", "Payment")}: {state(q.claim_payment_status)}
              </div>}
              {q.declined_reason && <div className="small">{l("拒绝原因", "Reason for declining")}: {q.declined_reason}</div>}
              {q.withdrawn_reason && <div className="small">{l("撤回原因", "Withdrawal reason")}: {q.withdrawn_reason}</div>}
              {!open && ["in_review","draft"].includes(q.status) && <div>{l("咨询已关闭或转单，不能签发报价。", "This inquiry is closed or converted. The quote cannot be issued.")}</div>}
              {q.status === "in_review" && open && (!canApprove || !independent) &&
                <span className="small muted">{l("须由其他具备审批权限的人员通过 MFA 审批签发。", "A different authorized reviewer must approve and issue this quote with MFA.")}</span>}
              <div className="actions">
                {q.status === "draft" && open && hasTerms(q) && !missingTurnaround && <button type="button" disabled={busy} className="button sm primary" onClick={() => void changeQuote(q,"submit")}>
                  {l("提交非作者审批", "Submit for independent review")}
                </button>}
                {q.status === "in_review" && canIssue && <button type="button" disabled={busy} className="button sm primary" onClick={() => void changeQuote(q,"approve-send")}>
                  {l("审批并发送（MFA + SoD）", "Approve and send (MFA + SoD)")}
                </button>}
                {["draft", "in_review", "sent"].includes(q.status) && <button type="button" disabled={busy} className="button sm" onClick={() => void changeQuote(q,"withdraw")}>
                  {l("撤回", "Withdraw")}
                </button>}
              </div>
            </div>;
          })}
        </div>
        {detail.versions.length > 0 && <div>
          <h3>{l("已签发版本（不可修改）", "Issued versions (immutable)")} ({detail.versions.length})</h3>
          {detail.versions.map(v => <details key={v.id} className="line-note">
            <summary>{v.quote_no} v{v.version} · {fmtMoney(v.total_cents, v.currency)} · {l("签发于", "Issued")} {stamp(v.sent_at)}</summary>
            <p>{l("有效期至", "Valid until")}: {stamp(v.valid_until)}</p>
            {v.snapshot?.inquiry_public_no === row.public_no && v.snapshot.quote_no === v.quote_no && v.snapshot.version === v.version
              && v.snapshot.total_cents === v.total_cents && v.snapshot.currency === v.currency
              && detail.quotes.some(q => q.id === v.quote_id && q.quote_no === v.quote_no)
              ? <ReadOnlyQuoteTerms quote={v.snapshot} />
              : <ErrorBlock error={l("无法核对原版本明细。", "Cannot verify this version’s details.")} />}
            <p>{l("快照摘要", "Snapshot hash")}: <span className="code" style={{wordBreak:"break-all", whiteSpace:"normal"}}>{v.snapshot_hash}</span></p>
          </details>)}
        </div>}
      </div>
      {open && <aside id="quote-product-editor" style={{minWidth:0}}>
        <h3>{l("起草新结构化报价草稿", "New quote draft")}</h3>
        <p className="muted small">{l("此表单创建新报价，不修改送审稿或已签发版本。", "This form creates a new quote. It does not edit submitted or issued versions.")}</p>
        <div style={{ display: "grid", gap: 10, gridTemplateColumns:"minmax(0, 1fr)" }}>
          {catalogLoad.error && <div role="alert">
            {l("暂无法核实商品目录，不能保存新报价。", "Cannot verify the product catalog. Saving a new quote is unavailable.")}
            <button type="button" className="button sm" onClick={catalogLoad.reload}>{l("重新加载", "Reload")}</button>
          </div>}
          {lines.map((line, index) => {
            const source = groups[index];
            const product = products.find(p => p.code === line.product);
            const update = (patch: Partial<DraftGroup>) => setLines(current =>
              current.map((prior, i) => i === index ? { ...prior, ...patch } : prior));
            const fulfillmentChecks = line.checks;
            const setFulfillmentChecks = (edit: (checks: SpecialInspectionCheck[]) => SpecialInspectionCheck[]) =>
              update({checks: edit(fulfillmentChecks)});
            const updateCheck = (n: number, patch: Partial<SpecialInspectionCheck>) =>
              setFulfillmentChecks(checks => checks.map((check, i) => i === n ? { ...check, ...patch } : check));
            return <fieldset className="field stack-xs" style={{minWidth:0}} key={index} disabled={busy}>
              <legend>{l("服务组", "Service group")} {index + 1}{source && " · " + source.group_id}</legend>
              <label>{l("商品类型", "Product type")}
                <select value={line.product} disabled={!!source || !products.length}
                  onChange={e => update({product:e.target.value, labelEn:"", labelZh:"", checks:[], unit:""})}>
                  <option value="">{l("请先选择商品", "Select a product")}</option>
                  {line.product && !product && <option value={line.product}>{line.product}</option>}
                  {products.map(item => <option value={item.code} key={item.code}>{l(item.name_zh, item.name_en)} · {item.code}</option>)}
                </select>
              </label>
              <label>{l("服务", "Service")}
                <select value={line.service} disabled={!!source || !!line.checks.length}
                  onChange={e => update({service:e.target.value as DraftGroup["service"], unit:""})}>
                  <option value="inspection">{l("逐件质检", "Item inspection")}</option>
                  <option value="compare">{l("横向对比", "Side-by-side comparison")}</option>
                  {line.service === "reference_match" && <option value="reference_match">{l("确认样对照", "Reference matching")}</option>}
                </select>
              </label>
              {source && !product && !catalogLoad.refreshing && <p role="alert">
                {l("原商品已不可用。先通过工单核实品类及商品，不能代换其他商品。", "The requested product is unavailable. Clarify it in the case. Do not substitute another product.")}
              </p>}
              {line.service === "reference_match" && <p role="alert">
                {l("此咨询未绑定有效确认样。请通过工单核实基准并引导客户在购物车选择有效确认样。", "This inquiry has no verified reference. Confirm the benchmark in the case and ask the customer to select it in their cart.")}
              </p>}
              <label>{l("英文服务行描述", "Service description (English)")}
                <input value={line.labelEn} placeholder={product?.name_en} onChange={e => update({labelEn:e.target.value})} />
              </label>
              <label>{l("中文服务行描述", "Service description (Chinese)")}
                <input value={line.labelZh} placeholder={product?.name_zh} onChange={e => update({labelZh:e.target.value})} />
              </label>
              <div className="fields">
                <label>{line.service === "compare" ? l("对比件数（2 或 3）", "Comparison items (2 or 3)") : l("件数", "Quantity")}
                  <input type="number" min={1} value={line.quantity} onChange={e => update({quantity:e.target.value})} />
                </label>
                <label>{l("单价（美分）", "Unit price (US cents)")}
                  <input type="number" min={0} value={line.unit} onChange={e => update({unit:e.target.value})} />
                </label>
              </div>
                {line.service === "inspection" && <fieldset className="field stack-xs" style={{minWidth:0}}>
                  <legend>{l("逐件专项检查清单", "Per-item special checks")}</legend>
                  {fulfillmentChecks.map((check,index) => <div className="form card flat" key={index}>
                    <div className="fields">
                      <label>{l("中文项目名", "Check name (Chinese)")}<input maxLength={120} value={check.label_zh}
                        onChange={event => updateCheck(index,{label_zh:event.target.value})} /></label>
                      <label>{l("英文项目名", "Check name (English)")}<input maxLength={120} value={check.label_en}
                        onChange={event => updateCheck(index,{label_en:event.target.value})} /></label>
                    </div>
                    <label>{l("中文检查方法", "Method (Chinese)")}<textarea maxLength={200} value={check.method_zh}
                      onChange={event => updateCheck(index,{method_zh:event.target.value})} /></label>
                    <label>{l("英文检查方法", "Method (English)")}<textarea maxLength={200} value={check.method_en}
                      onChange={event => updateCheck(index,{method_en:event.target.value})} /></label>
                    <div className="fields">
                      <label>{l("结果类型", "Result type")}<select value={check.result_type} onChange={event => updateCheck(index,
                        event.target.value === "measurement" ? {result_type:"measurement",unit:"cm"} : {result_type:"observation",unit:undefined})}>
                        <option value="observation">{l("文字观察", "Observation")}</option>
                        <option value="measurement">{l("实测数值", "Measurement")}</option>
                      </select></label>
                      {check.result_type === "measurement" && <label>{l("实测单位", "Unit")}<select value={check.unit}
                        onChange={event => updateCheck(index,{unit:event.target.value as SpecialInspectionCheck["unit"]})}>
                        {["mm","cm","g","kg","count"].map(unit => <option key={unit} value={unit}>{unit === "count" ? l("个", "count") : unit}</option>)}
                      </select></label>}
                    </div>
                    <label className="check"><input type="checkbox" checked={check.requires_photo}
                      onChange={event => updateCheck(index,{requires_photo:event.target.checked})} /> {l("必须拍摄原件照片", "Original photo required")}</label>
                    <button type="button" className="button sm" onClick={() => setFulfillmentChecks(current =>
                      current.filter((_,position) => position !== index))}>{l("删除本项", "Remove check")}</button>
                  </div>)}
                  <button type="button" className="button sm" disabled={fulfillmentChecks.length >= 20} onClick={() =>
                    setFulfillmentChecks(current => [...current,{
                      label_zh:"",label_en:"",method_zh:"",method_en:"",result_type:"observation",requires_photo:true,
                    }])}>{l("添加专项检查", "Add special check")}</button>
                </fieldset>}
              {!groups.length && lines.length > 1 && <button type="button" className="button sm" onClick={() =>
                setLines(current => current.filter((_, i) => i !== index))}>{l("移除此组", "Remove group")}</button>}
            </fieldset>;
          })}
          {!groups.length && <button type="button" className="button sm" disabled={busy || lines.length >= 50}
            onClick={() => setLines(current => [...current, ...inquiryQuoteGroups([])])}>{l("添加服务组", "Add service group")}</button>}
          <div className="fields">
            <label>
              {l("有效天数", "Valid for (days)")}
              <input type="number" min={1} max={60} value={validDays} onChange={(e) => setValidDays(e.target.value)} />
            </label>
            <label>
              {l("已核实交期（工作日，必填）", "Confirmed turnaround (business days, required)")}
              <input required type="number" min={1} max={120} value={turnaroundDays} onChange={(e) => setTurnaroundDays(e.target.value)} />
            </label>
          </div>
          <label>
            {l("已核实范围（英文，必填）", "Confirmed scope (English, required)")}
            <textarea required value={scopeEn} onChange={(e) => setScopeEn(e.target.value)} />
          </label>
          <label>
            {l("已核实范围（中文，必填）", "Confirmed scope (Chinese, required)")}
            <textarea required value={scopeZh} onChange={(e) => setScopeZh(e.target.value)} />
          </label>
          <label>
            {l("内部成本备注（绝不向访客或客户暴露）", "Internal cost note (staff only)")}
            <input value={internalCostNote} onChange={(e) => setInternalCostNote(e.target.value)} placeholder={l("仅供内部核价备忘", "For internal pricing review")} />
          </label>
          <button type="button" className="button primary sm" disabled={busy || !draftItems || !terms} onClick={() => void createQuoteDraft()}>
            {l("保存报价草稿", "Save quote draft")}
          </button>
        </div>
      </aside>}
    </div>
  </Panel>;
}
