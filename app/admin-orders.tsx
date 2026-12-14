"use client";

import Link from "next/link";
import { fromOrders, staffOrderQuery, staffTrackerRef } from "./order-navigation";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { OperationNotes } from "./operation-notes";
import { useLocale } from "./locale-context";
import {
  Action,
  CodeButton,
  Empty,
  ErrorBlock,
  Field,
  FileInput,
  Form,
  MediaButton,
  ModalDrawer,
  Panel,
  request,
  StaffObjectDrawer,
  type StaffObjectTarget,
  stamp,
  Table,
  Tag,
  text,
  upload,
  useLoad,
  usd,
  type Row,
} from "./ui";
import {
  AdminTabs,
  auditActionLabel,
  BizTag,
  CopyId,
  describeOrderNextResponsibility,
  EmptyState,
  Money,
  ORDER_STATE_ZH,
  PAYMENT_STATE_ZH,
  REFUND_STATE_ZH,
  REPORT_STATE_ZH,
  SlaCountdownBadge,
  StatusBanner,
  SYNC_STATE_ZH,
  TASK_STATE_ZH,
  TICKET_STATE_ZH,
  TRANSPORT_STATE_ZH,
  USER_STATUS_ZH,
  WarehouseItemLifecycleTags,
} from "./admin-labels";

const PURPOSE_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  inspection: { label_zh: "质检服务费", label_en: "Inspection service fee" },
  dispatch: { label_zh: "出库/退货代收运费", label_en: "Dispatch / return shipping fee" },
  storage: { label_zh: "延期仓储费", label_en: "Extended storage fee" },
};

const SERVICE_CODE_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  inspection: { label_zh: "标准单品/多件质检", label_en: "Standard single / multi-unit QC" },
  std: { label_zh: "标准质检", label_en: "Standard QC" },
  compare: { label_zh: "样品横向对比 (2–3件)", label_en: "Side-by-side comparison (2–3 units)" },
  reference_match: { label_zh: "确认样一致核对", label_en: "Golden sample consistency match" },
};

const DISPOSITION_ACTION_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  to_forwarder: { label_zh: "发往集运仓", label_en: "Ship to forwarder" },
  to_domestic_address: { label_zh: "发往国内指定地址", label_en: "Ship to designated domestic address" },
  return_to_seller: { label_zh: "退回原卖家", label_en: "Return to original seller" },
  retain: { label_zh: "延长库内保管", label_en: "Extend warehouse storage" },
  reserve_reference: { label_zh: "留存为确认样", label_en: "Reserve as golden sample" },
};

const TICKET_CATEGORY_LABELS: Record<string, { label_zh: string; label_en: string }> = {
  identity_unclear: { label_zh: "未认领包裹审核", label_en: "Unclaimed parcel review" },
  receipt_mismatch: { label_zh: "收货数量/品类不符", label_en: "Intake count / category mismatch" },
  measurement_dispute: { label_zh: "质检结果异议", label_en: "Inspection result dispute" },
  return_info_incomplete: { label_zh: "退货资料待补", label_en: "Incomplete return details" },
  damage_or_loss: { label_zh: "库内丢损与赔付", label_en: "Warehouse loss / damage claim" },
  payment_refund: { label_zh: "付款/对账/退款", label_en: "Payment / reconciliation / refund" },
  privacy_share: { label_zh: "隐私与分享请求", label_en: "Privacy & sharing request" },
  non_standard_quote: { label_zh: "非标/超规询价", label_en: "Non-standard quote inquiry" },
  recovery: { label_zh: "账号找回双人审批", label_en: "Dual-approval account recovery" },
  delivery_issue: { label_zh: "派送/收件异常", label_en: "Delivery / receiving issue" },
  tracking_exception: { label_zh: "物流追踪异常", label_en: "Logistics tracking exception" },
  disposal: { label_zh: "逾期/违禁处置", label_en: "Overdue / prohibited item disposal" },
};

export function AdminOrdersWorkbench({
  deskData,
  reloadDesk,
  actor,
}: {
  deskData?: Row;
  reloadDesk: () => void;
  actor?: Row;
}) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const canIntakeRoute = Boolean(actor?.roles?.some((r: string) => ["receiver", "warehouse_admin", "super_admin"].includes(r)));
  const searchParams = useSearchParams();
  const initQuery = (searchParams.get("query") ?? searchParams.get("q") ?? "").trim();
  const initial = staffOrderQuery(searchParams);
  const initState = initial.get("state") ?? "";
  const initException = initial.get("exception") === "1";
  const initFrom = initial.get("from") ?? "";
  const initTo = initial.get("to") ?? "";
  const initCursor = initial.get("cursor");
  const rawTest = initial.get("test");
  const initTest: "all" | "production" | "test" =
    rawTest === "production" || rawTest === "test" ? rawTest : "all";
  const initTab: "orders" | "exceptions" | "claims" =
    searchParams.get("tab") === "claims"
      ? "claims"
      : initException || searchParams.get("tab") === "exceptions"
        ? "exceptions"
        : "orders";

  const [sectionTab, setSectionTab] = useState<"orders" | "exceptions" | "claims">(initTab);
  const [searchText, setSearchText] = useState(initQuery);
  const [stateFilter, setStateFilter] = useState(initState);
  const [testFilter, setTestFilter] = useState<"all" | "production" | "test">(initTest);
  const [from, setFrom] = useState(initFrom);
  const [to, setTo] = useState(initTo);
  const [applied, setApplied] = useState<{
    query: string;
    state: string;
    exception: "all" | "1";
    test: "all" | "production" | "test";
    from: string;
    to: string;
    cursor: string | null;
  }>({
    query: initQuery,
    state: initState,
    exception: initTab === "exceptions" ? "1" : "all",
    test: initTest,
    from: initFrom,
    to: initTo,
    cursor: initCursor,
  });

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash.startsWith("#case-")) {
      setSectionTab("claims");
      return;
    }
    setSectionTab(initTab);
    setSearchText(initQuery);
    setStateFilter(initState);
    setTestFilter(initTest);
    setFrom(initFrom);
    setTo(initTo);
    setApplied(prev => ({
      ...prev,
      query: initQuery,
      state: initState,
      exception: initTab === "exceptions" ? "1" : "all",
      test: initTest,
      from: initFrom,
      to: initTo,
      cursor: initCursor,
    }));
  }, [initTab, initQuery, initState, initTest, initFrom, initTo, initCursor]);

  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);
  const [bindingPkg, setBindingPkg] = useState<Row | null>(null);
  const [claimNote, setClaimNote] = useState("");
  const [boundOrderNotice, setBoundOrderNotice] = useState("");

  const params = new URLSearchParams({ limit: "30", test: applied.test });
  if (applied.query) params.set("query", applied.query);
  if (applied.state) params.set("state", applied.state);
  if (sectionTab === "exceptions" || applied.exception === "1") params.set("exception", "1");
  if (applied.from) params.set("from", applied.from);
  if (applied.to) params.set("to", applied.to);
  if (applied.cursor) params.set("cursor", applied.cursor);

  const backQuery = staffOrderQuery(params).toString();
  const ordersRes = useLoad(sectionTab === "claims" ? null : `/staff/orders?${params.toString()}`);

  const claims: Row[] = deskData?.claims ?? [];
  const pendingClaimsCount = claims.filter((c: Row) => c.can_decide).length;
  const unmatchedPackages: Row[] = deskData?.unmatchedPackages ?? [];
  const rows: Row[] = ordersRes.data?.rows ?? [];

  function submitSearch(e?: React.FormEvent) {
    e?.preventDefault();
    setApplied({
      query: searchText.trim(),
      state: stateFilter,
      exception: sectionTab === "exceptions" ? "1" : "all",
      test: testFilter,
      from,
      to,
      cursor: null,
    });
  }

  function resetSearch() {
    setSearchText("");
    setStateFilter("");
    setTestFilter("all");
    setFrom("");
    setTo("");
    setApplied({ query: "", state: "", exception: sectionTab === "exceptions" ? "1" : "all", test: "all", from: "", to: "", cursor: null });
  }

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>{copy("订单中心与包裹认领核验", "Order Hub & Parcel Claim Verification")}</h1>
          <p className="muted">
            {copy(
              "按业务阶段、客户码、6 类数量口径（委托/预报/实收/核身/已检/差异）、下一步责任方、付款与 SLA 全面追踪每笔订单。",
              "Track every order across lifecycle stage, customer code, 6 unit counts (expected / advised / received / identified / inspected / diff), next owner, payment, and SLA.",
            )}
          </p>
        </div>
        <div className="head-actions">
          <Link className="button sm" href="/admin/customers">{copy("客户档案目录", "Customer Directory")}</Link>
          <Link className="button sm" href="/admin/inspections">{copy("质检与报告监督", "QC & Report Oversight")}</Link>
          <button type="button" className="button sm" onClick={() => { ordersRes.reload(); reloadDesk(); }}>{copy("刷新订单", "Refresh Orders")}</button>
        </div>
      </div>

      <AdminTabs
        active={sectionTab}
        onChange={next => {
          setSectionTab(next as "orders" | "exceptions" | "claims");
          setApplied(prev => ({ ...prev, exception: next === "exceptions" ? "1" : "all", cursor: null }));
        }}
        tabs={[
          { id: "orders", label: copy("全部订单工作队列", "All Orders Queue"), count: ordersRes.data && sectionTab === "orders" ? rows.length : undefined },
          {
            id: "exceptions",
            label: copy("阻塞 / 异常 / SLA 超时", "Blocked / Exception / SLA Overdue"),
            count: deskData?.overviewMetrics
              ? Number(applied.test === "production" ? (deskData.overviewMetrics.exception_orders ?? deskData.overviewMetrics.sla_overdue ?? 0) : (deskData.overviewMetrics.exception_orders_all ?? deskData.overviewMetrics.sla_overdue_all ?? 0))
              : undefined,
          },
          { id: "claims", label: copy("未认领包裹与客户申诉核验", "Unclaimed Parcels & Claims"), count: pendingClaimsCount || undefined },
        ]}
      />

      {sectionTab !== "claims" && (
        <>
          <form className="admin-toolbar" onSubmit={submitSearch}>
            <label>
              {copy("精确检索 (订单号 / 客户码 / 运单 / 实物 / 完整邮箱)", "Exact Search (Order # / Client Code / Tracking / Item / Email)")}
              <input
                type="search"
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                placeholder={copy("例如 QW-... / QCW-... / 完整运单号或邮箱", "e.g. QW-... / QCW-... / full tracking or email")}
              />
            </label>
            <label>
              {copy("业务阶段", "Lifecycle Stage")}
              <select value={stateFilter} onChange={e => setStateFilter(e.target.value)}>
                <option value="">{copy("全部阶段", "All stages")}</option>
                {Object.entries(ORDER_STATE_ZH).map(([k, v]) => <option key={k} value={k}>{isZh ? v.label : (v.labelEn ?? v.label)}</option>)}
              </select>
            </label>
            <label>
              {copy("环境隔离", "Environment Scope")}
              <select value={testFilter} onChange={e => setTestFilter(e.target.value as "all" | "production" | "test")}>
                <option value="all">{copy("全部订单 (含测试单)", "All orders (incl. test)")}</option>
                <option value="production">{copy("仅正式业务单", "Production only")}</option>
                <option value="test">{copy("仅测试单", "Test orders only")}</option>
              </select>
            </label>
            <label>
              {copy("创建起始日期", "Created From")}
              <input type="date" value={from} onChange={e => setFrom(e.target.value)} />
            </label>
            <label>
              {copy("创建截止日期", "Created To")}
              <input type="date" value={to} onChange={e => setTo(e.target.value)} />
            </label>
            <div className="actions">
              <button type="submit" className="button primary sm">{copy("查询队列", "Search Queue")}</button>
              <button type="button" className="button sm" onClick={resetSearch}>{copy("重置", "Reset")}</button>
            </div>
          </form>

          {ordersRes.error && <ErrorBlock error={ordersRes.error} />}
          {!ordersRes.data && !ordersRes.error && <p role="status">{copy("正在加载订单工作队列…", "Loading order work queue...")}</p>}

          {ordersRes.data && (
            <Panel
              title={sectionTab === "exceptions" ? copy("待介入处理异常订单", "Exception Orders Needing Action") : copy("订单业务队列", "Order Business Queue")}
              subtitle={copy(
                `本页展示 ${rows.length} 笔订单；点击订单号进入统一 7 分组详情工作台。`,
                `Showing ${rows.length} order(s) on this page; click an order number to open the unified 7-tab detail workbench.`,
              )}
            >
              {rows.length === 0 ? (
                <EmptyState
                  kind={applied.query || applied.state || sectionTab === "exceptions" ? "filtered" : "empty"}
                  title={sectionTab === "exceptions" ? copy("当前没有阻塞或 SLA 超时订单", "No blocked or SLA-overdue orders") : copy("没有符合筛选条件的订单", "No orders match the current filters")}
                  description={sectionTab === "exceptions"
                    ? copy("所有在途质检单均按正常流转推进，可切回「全部订单工作队列」查看完整台账。", "All active QC orders are progressing normally; switch back to All Orders Queue to view the full ledger.")
                    : copy("请核对订单号/客户码拼写（需至少 5 位字符或完整邮箱），或点击重置查看全部订单。", "Check order number / client code spelling (min 5 chars or full email), or click Reset to view all orders.")}
                  actionLabel={copy("查看全部订单", "View All Orders")}
                  onAction={() => { setSectionTab("orders"); resetSearch(); }}
                />
              ) : (
                <>
                  <Table
                    headers={[
                      copy("订单编号", "Order #"),
                      copy("客户", "Customer"),
                      copy("服务与品类", "Service & Category"),
                      copy("委托 / 预报包裹", "Expected / Advised"),
                      copy("实收 / 核身 / 已检 / 差异", "Received / ID'd / QC'd / Diff"),
                      copy("付款状态", "Payment"),
                      copy("当前阶段与责任方", "Stage & Next Owner"),
                      copy("异常与 SLA 时限", "Blocks & SLA"),
                      copy("最近更新", "Updated"),
                      copy("详情", "Open"),
                    ]}
                    rows={rows.map(o => {
                      const expected = Number(o.expected_units ?? 0);
                      const arrived = Number(o.arrived_units ?? 0);
                      const identified = Number(o.identified_units ?? 0);
                      const inspected = Number(o.qa_approved_tasks ?? 0);
                      const diff = arrived - expected;
                      const slaActive = ["queued", "inspecting", "qa_review"].includes(o.state);
                      const resp = describeOrderNextResponsibility(o, locale);
                      const detailHref = `/admin/orders/${o.public_no}${backQuery ? `?from_orders=${encodeURIComponent(backQuery)}` : ""}`;
                      const serviceLabel = SERVICE_CODE_LABELS[o.service_code]
                        ? (isZh ? SERVICE_CODE_LABELS[o.service_code].label_zh : SERVICE_CODE_LABELS[o.service_code].label_en)
                        : copy("质检委托", "QC Order");
                      return [
                        <div key="no" className="cell-stack">
                          <Link href={detailHref}><strong className="code nowrap">{o.public_no}</strong></Link>
                          <small>{o.is_test ? <Tag tone="gray">{copy("测试单", "Test")}</Tag> : copy("正式订单", "Production")}</small>
                        </div>,
                        <div key="cust" className="cell-stack">
                          {o.customer_user_id ? (
                            <Link href={`/admin/customers/${o.customer_user_id}`}><strong className="code nowrap">{o.receiving_code ?? copy("客户详情", "Customer")}</strong></Link>
                          ) : <span className="code">{o.receiving_code ?? "—"}</span>}
                          <small>{o.customer_name ?? copy("客户", "Customer")}</small>
                        </div>,
                        <div key="srv" className="cell-stack">
                          <span>{isZh ? (o.service_title ?? serviceLabel) : (o.service_title_en ?? serviceLabel)}</span>
                          <small>{isZh ? (o.category_label ?? copy("通用/服装", "General / Apparel")) : (o.category_label_en ?? copy("通用/服装", "General / Apparel"))}</small>
                        </div>,
                        <div key="sku" className="cell-stack nowrap">
                          <strong>{copy(`委托 ${expected} 件 (${o.sku_count ?? 1} 组 SKU)`, `Expected ${expected} unit(s) (${o.sku_count ?? 1} SKU)`)}</strong>
                          <small>{copy(`预报包裹 ${o.parcel_count ?? 0} 个（到仓 ${o.arrived_parcel_count ?? 0}）`, `Advised ${o.parcel_count ?? 0} parcel(s) (arrived ${o.arrived_parcel_count ?? 0})`)}</small>
                        </div>,
                        <div key="prog" className="cell-stack nowrap">
                          <span>
                            {copy("实收", "Rec'd")} <strong>{arrived}</strong> · {copy("核身", "ID'd")} <strong>{identified}</strong> · {copy("已检", "QC'd")} <strong>{inspected}</strong>
                          </span>
                          <small>
                            {arrived === 0 && Number(o.arrived_parcel_count ?? 0) === 0
                              ? copy("包裹未到仓", "Parcel not arrived")
                              : arrived === 0 && Number(o.arrived_parcel_count ?? 0) > 0
                                ? copy("包裹已到待拆包登记", "Parcel arrived; awaiting intake log")
                                : diff === 0 && identified === expected
                                  ? copy("账实核身一致", "Counts & SKU ID matched")
                                  : arrived > identified
                                    ? copy(
                                        `待核身 ${arrived - identified} 件${diff < 0 ? ` · 包差/在途 ${Math.abs(diff)} 件` : ""}`,
                                        `${arrived - identified} awaiting ID${diff < 0 ? ` · ${Math.abs(diff)} in transit/short` : ""}`,
                                      )
                                    : Number(o.parcel_count ?? 0) === 0 || Number(o.arrived_parcel_count ?? 0) < Number(o.parcel_count ?? 0)
                                      ? copy(
                                          `部分到仓（${o.arrived_parcel_count ?? 0}/${o.parcel_count ?? 0} 包）· 待到/待核 ${Math.max(0, expected - arrived)} 件`,
                                          `Partial arrival (${o.arrived_parcel_count ?? 0}/${o.parcel_count ?? 0} parcel(s)) · ${Math.max(0, expected - arrived)} pending`,
                                        )
                                      : diff < 0
                                        ? copy(`确认实少 ${Math.abs(diff)} 件`, `Confirmed short ${Math.abs(diff)}`)
                                        : diff > 0
                                          ? copy(`多收 +${diff} 件`, `Overage +${diff}`)
                                          : copy("待核对", "Pending verification")}
                            {o.business_report_state === "partial"
                              ? copy(" · 部分报告已发布", " · Partial report released")
                              : o.business_report_state === "published"
                                ? copy(" · 已发布报告", " · Report published")
                                : o.report_version
                                  ? copy(` · 已发报告 v${o.report_version}`, ` · Report v${o.report_version} released`)
                                  : ""}
                          </small>
                        </div>,
                        <div key="pay" className="cell-stack">
                          <BizTag dict={PAYMENT_STATE_ZH} value={o.payment_state ?? (o.paid_at ? "paid" : o.state === "draft" ? "open" : "paid")} />
                          {o.price_cents != null && <small><Money cents={o.price_cents} align="left" /></small>}
                        </div>,
                        <div key="st" className="cell-stack">
                          <BizTag dict={ORDER_STATE_ZH} value={o.state} />
                          <small className="muted" title={resp.action}>{copy("责任：", "Owner: ")}{resp.owner}</small>
                        </div>,
                        <div key="exc" className="cell-stack">
                          <div className="actions">
                            {o.open_block_count > 0 && <Tag tone="red">{copy(`阻塞 ${o.open_block_count} 项`, `${o.open_block_count} block(s)`)}</Tag>}
                            {o.open_ticket_count > 0 && <Tag tone="yellow">{copy(`工单 ${o.open_ticket_count}`, `Tickets ${o.open_ticket_count}`)}</Tag>}
                            <SlaCountdownBadge dueAt={o.sla_due_at} active={slaActive} />
                          </div>
                          {o.sla_due_at && <small className="nowrap">{copy("截止 ", "Due ")}{stamp(o.sla_due_at, true)}</small>}
                        </div>,
                        <span key="up" className="nowrap">{stamp(o.updated_at ?? o.created_at, true)}</span>,
                        <Link key="go" className="button sm nowrap" href={detailHref}>{copy("进入工作台 →", "Open Workbench →")}</Link>,
                      ];
                    })}
                  />
                  {(applied.cursor || ordersRes.data.next_cursor) && (
                    <div className="actions" style={{ marginTop: 12 }}>
                      {applied.cursor && (
                        <button type="button" className="button sm" onClick={() => setApplied(p => ({ ...p, cursor: null }))}>{copy("返回首页", "First Page")}</button>
                      )}
                      {(() => {
                        const nextCursor = ordersRes.data?.next_cursor;
                        return nextCursor ? (
                          <button type="button" className="button sm" onClick={() => setApplied(p => ({ ...p, cursor: nextCursor }))}>{copy("下一页 →", "Next Page →")}</button>
                        ) : null;
                      })()}
                    </div>
                  )}
                </>
              )}
            </Panel>
          )}
        </>
      )}

      {sectionTab === "claims" && (
        <>
          <Panel
            title={copy("客户未认领包裹认领审核", "Customer Unclaimed Parcel Claim Review")}
            subtitle={copy("核对客户提交的购买与快递运单凭证与仓库外箱实收照片，确认归属后才可绑定客户档案。", "Verify purchase/tracking proofs against warehouse intake outer-box photos before binding to the customer profile.")}
          >
            {claimNote && <StatusBanner tone="success" title={copy("核验结果", "Verification Outcome")}>{claimNote}</StatusBanner>}
            {claims.length === 0 ? (
              <EmptyState title={copy("暂无包裹认领申诉", "No parcel claim appeals")} description={copy("客户未在工作台发起认领申诉时队列为空。", "The queue is empty until a customer submits a claim appeal.")} />
            ) : (
              claims.map(claim => (
                <div className="card" id={"case-" + claim.id} key={claim.id} style={{ marginBottom: 12 }}>
                  <div className="row between flexwrap" style={{ marginBottom: 8 }}>
                    <div className="actions">
                      <Link className="code" href={`/admin/tickets/${claim.id}`}><strong>{claim.public_no}</strong></Link>
                      <BizTag dict={TICKET_STATE_ZH} value={claim.state} />
                      <span>{copy("运单：", "Tracking: ")}<CodeButton code={claim.tracking_no} onClick={() => setDrawer({ kind: "tracking", ref: claim.tracking_no })} /></span>
                      <span>{copy("承运商：", "Carrier: ")}{claim.carrier_code}</span>
                    </div>
                    <div className="actions">
                      {claim.proof_id && <MediaButton ids={[claim.proof_id]} label={copy("查看客户发货凭证", "View Customer Shipping Proof")} />}
                      {claim.outer_photo_ids?.length > 0 && <MediaButton ids={claim.outer_photo_ids} label={copy(`查看仓库外箱实拍照 (${claim.outer_photo_ids.length})`, `View Outer-Box Photos (${claim.outer_photo_ids.length})`)} />}
                    </div>
                  </div>
                  {claim.can_decide ? (
                    <div className="actions">
                      <Action primary sm run={async () => {
                        if (!claim.outer_photo_ids?.length) throw new Error(copy("先确认实物入库及外箱实收凭证后再确认归属。", "Verify physical intake and outer-box intake photos before confirming ownership."));
                        await request(`/staff/intake-claims/${claim.id}/decision`, "POST", {
                          decision: "approve",
                          reason: copy("核对发货凭证与仓库外箱实收匹配，确认归属", "Matched shipping proof with warehouse outer-box intake photos to confirm ownership"),
                        });
                        setClaimNote(copy(`已批准申诉 ${claim.public_no} 并将包裹绑定至客户档案。`, `Approved claim ${claim.public_no} and bound parcel to customer profile.`));
                        reloadDesk();
                      }}>{copy("批准归属并绑定客户", "Approve Ownership & Bind Client")}</Action>
                      <Action sm run={async () => {
                        const reason = window.prompt(
                          copy("请输入驳回申诉理由（至少 4 字）：", "Enter rejection reason (at least 4 characters):"),
                          copy("凭证运单或实物外箱核验不一致", "Tracking proof does not match outer-box intake verification"),
                        );
                        if (!reason || reason.trim().length < 4) return;
                        await request(`/staff/intake-claims/${claim.id}/decision`, "POST", { decision: "reject", reason: reason.trim() });
                        setClaimNote(copy(`已驳回申诉 ${claim.public_no}，保留原未认领件隔离状态。`, `Rejected claim ${claim.public_no}; parcel remains quarantined as unclaimed.`));
                        reloadDesk();
                      }}>{copy("驳回认领申诉", "Reject Claim")}</Action>
                    </div>
                  ) : (
                    <p className="muted">
                      {copy("审核决定：", "Decision: ")}
                      {claim.decision === "approve"
                        ? copy("已确认归属", "Ownership confirmed")
                        : claim.decision === "reject"
                          ? copy("已驳回", "Rejected")
                          : copy("已结案", "Closed")}
                    </p>
                  )}
                </div>
              ))
            )}
          </Panel>

          <Panel
            title={copy(`待人工绑定客户的无主实收包裹 (${unmatchedPackages.length})`, `Unmatched Received Parcels Pending Manual Binding (${unmatchedPackages.length})`)}
            subtitle={copy("仓库收到无收件码或未知客户包裹时，需核验或补拍外箱面单凭证后再绑定客户专属收件码。", "When parcels arrive without a receiving code or with an unknown owner, verify or capture outer-label photos before binding to a client code.")}
          >
            {boundOrderNotice && <StatusBanner tone="success" title={copy("绑定结果", "Binding Result")}>{boundOrderNotice}</StatusBanner>}
            <Table
              headers={[
                copy("包裹编号", "Parcel #"),
                copy("承运商 / 运单号", "Carrier / Tracking #"),
                copy("实收凭证与状况", "Intake Proof & Condition"),
                copy("实收时间", "Received At"),
                copy("人工核验操作", "Manual Action"),
              ]}
              rows={unmatchedPackages.map(pkg => [
                canIntakeRoute
                  ? <Link key="p" className="code nowrap" href={`/wh/packages/${pkg.code}`}>{pkg.code}</Link>
                  : <CodeButton key="p" code={pkg.code} onClick={() => setDrawer({ kind: "package", ref: pkg.code })} />,
                <span key="t" className="code nowrap">{pkg.tracking_norm ?? copy("无运单号", "No tracking")}</span>,
                <div key="m" className="cell-stack">
                  <span>{pkg.condition_note ?? copy("无异常备注", "No condition issues")}{pkg.location_code ? ` · ${pkg.location_code}` : ""}</span>
                  {(pkg.outer_photo_ids?.length ?? 0) > 0 && <MediaButton ids={pkg.outer_photo_ids} label={copy(`实收外箱照 (${pkg.outer_photo_ids.length})`, `Intake Outer Photos (${pkg.outer_photo_ids.length})`)} />}
                </div>,
                stamp(pkg.received_at, true),
                <button
                  key="bind"
                  type="button"
                  className="button sm primary nowrap"
                  onClick={() => setBindingPkg(pkg)}
                >{copy("核验并绑定客户 →", "Verify & Bind Client →")}</button>,
              ])}
              empty={copy("当前没有待认领归属的在库无主包裹。", "No unmatched parcels currently awaiting ownership binding.")}
            />
          </Panel>
        </>
      )}

      <ModalDrawer
        open={Boolean(bindingPkg)}
        onClose={() => setBindingPkg(null)}
        title={bindingPkg ? copy(`无主包裹人工绑定客户 · ${bindingPkg.code}`, `Bind Unmatched Parcel · ${bindingPkg.code}`) : ""}
        subtitle={bindingPkg ? copy(
          `运单号：${bindingPkg.tracking_norm ?? "无运单号"} · 库位：${bindingPkg.location_code ?? "未分配"}`,
          `Tracking: ${bindingPkg.tracking_norm ?? "None"} · Location: ${bindingPkg.location_code ?? "Unassigned"}`,
        ) : ""}
      >
        {bindingPkg && (
          <>
            {(bindingPkg.outer_photo_ids?.length ?? 0) > 0 && (
              <div className="actions" style={{ marginBottom: 12 }}>
                <MediaButton ids={bindingPkg.outer_photo_ids} label={copy(`核对仓库外箱实拍照 (${bindingPkg.outer_photo_ids.length})`, `Review Intake Outer Photos (${bindingPkg.outer_photo_ids.length})`)} />
              </div>
            )}
            <Form
              key={`bind-${bindingPkg.id}-${bindingPkg.revision}`}
              label={copy("确认绑定客户", "Confirm Client Binding")}
              run={async f => {
                const file = f.get("photo");
                if (!(file instanceof File) || file.size === 0) {
                  throw new Error(copy("请上传外箱/面单核验凭证照片 (label_photo) 后再确认归属绑定。", "Upload an outer-box/shipping-label verification photo (label_photo) before confirming binding."));
                }
                const proofId = await upload(file, "label_photo");
                const res = await request(`/staff/packages/${bindingPkg.id}/bind-owner`, "POST", {
                  revision: Number(bindingPkg.revision ?? 1),
                  receiving_code: text(f, "receiving_code").toUpperCase(),
                  reason: text(f, "reason"),
                  evidence_ids: [proofId],
                });
                setBoundOrderNotice(copy(`包裹 ${bindingPkg.code} 已安全绑定至 ${res.receiving_code}`, `Parcel ${bindingPkg.code} safely bound to ${res.receiving_code}`));
                setBindingPkg(null);
                reloadDesk();
              }}
            >
              <Field name="receiving_code" label={copy("客户收件码 (例如 QCW56084 或 @QCW56084@)", "Client Receiving Code (e.g. QCW56084 or @QCW56084@)")} />
              <Field
                name="reason"
                label={copy("核实依据说明（审计必填）", "Verification Basis (Audit Required)")}
                value={copy("人工核验客户凭证及卖家订单确认", "Manual verification of customer proof and seller order")}
              />
              <label>{copy("面单收件码核对照（必填）", "Shipping Label Photo (Required)")}<FileInput name="photo" accept="image/*" required /></label>
            </Form>
          </>
        )}
      </ModalDrawer>

      <StaffObjectDrawer target={drawer} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}

export function OrderRefundDesk({ number, onDone }: { number: string; onDone?: () => void }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const { data, error, reload } = useLoad(`/staff/orders/by-number/${number}/refund-options`);
  const [requested, setRequested] = useState<string>();
  const rows: Row[] = data?.rows ?? [];
  const stage = data?.stage_preview;

  return (
    <Panel
      title={copy("依据服务执行阶段发起退款申请", "Request Refund by Service Stage")}
      subtitle={copy("支持客服/运营按真实实付余额发起退款申请，提交后由独立超管审核批准（禁止自申自审）。", "Support/ops can request a refund against the verified paid balance; approval requires an independent super admin (no self-approval).")}
    >
      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在加载可退支付余额与服务阶段策略…", "Loading refundable balances and stage refund policy...")}</p>}
      {stage && (
        <div className="notice" style={{ marginBottom: 12 }}>
          <strong>{copy("当前服务阶段退费政策：", "Current Stage Refund Policy: ")}</strong>
          {stage.policy_summary} · {copy("建议退款比例 ", "Recommended rate ")}<strong>{stage.refund_rate_pct}%</strong>
          {copy("（参考可退 ", " (suggested ")}<Money cents={stage.recommended_refund_cents} align="left" />{copy("）", ")")}
        </div>
      )}
      {data && rows.length === 0 && <Empty>{copy("该订单尚无可用可退余额的成功付款记录。", "No settled payments with refundable balance for this order.")}</Empty>}
      {rows.map(payment => (
        <details className="card" key={payment.id} open={rows.length === 1}>
          <summary>
            <span>
              {copy("支付单 ", "Payment ")}<strong className="code">PAY-{String(payment.id).replace(/-/g, "").slice(0, 8).toUpperCase()}</strong>
              {" · "}{copy("实付 ", "Paid ")}<Money cents={payment.amount_cents} align="left" />
              {" · "}{copy("剩余可退 ", "Refundable ")}<Money cents={payment.refundable_cents} align="left" />
            </span>
            <BizTag dict={PAYMENT_STATE_ZH} value={payment.state} />
          </summary>
          {payment.refundable_cents > 0 ? (
            <Form
              label={copy("提交退款申请至独立审批队列", "Submit Refund Request to Approval Queue")}
              run={async fields => {
                const orderId = data?.order?.id;
                if (!orderId) return;
                const cents = Math.round(Number(text(fields, "dollars")) * 100);
                if (!Number.isFinite(cents) || cents <= 0 || cents > payment.refundable_cents) {
                  throw new Error(copy(
                    `退款金额须大于 $0.00 且不超过剩余可退余额 $${(payment.refundable_cents / 100).toFixed(2)}。`,
                    `Refund amount must be greater than $0.00 and at most remaining refundable balance $${(payment.refundable_cents / 100).toFixed(2)}.`,
                  ));
                }
                const result = await request(`/staff/orders/${orderId}/refunds`, "POST", {
                  payment_id: payment.id,
                  amount_cents: cents,
                  reason: text(fields, "reason"),
                });
                setRequested(result.refund_id);
                reload();
                onDone?.();
              }}
            >
              <div className="fields">
                <Field
                  label={copy("申请退款金额 (USD 美元，例如 29.00)", "Refund Amount (USD, e.g. 29.00)")}
                  name="dollars"
                  type="number"
                  step="0.01"
                  min={0.01}
                  max={payment.refundable_cents / 100}
                  value={(payment.refundable_cents / 100).toFixed(2)}
                />
                <Field label={copy("退款原因与证据说明", "Refund Reason & Evidence")} name="reason" />
              </div>
            </Form>
          ) : (
            <p className="muted">{copy("该笔支付的可退余额已全额用尽或已被批准中退款占用。", "Refundable balance for this payment is exhausted or reserved by pending refunds.")}</p>
          )}
        </details>
      ))}
      {requested && (
        <StatusBanner tone="success" title={copy("退款申请已登记", "Refund Request Recorded")}>
          {copy("退款单 ", "Refund ")}
          <Link className="code" href={`/admin/refunds/${requested}`}>RFD-{requested.replace(/-/g, "").slice(0, 8).toUpperCase()}</Link>
          {copy(" 已进入独立审批队列。", " queued for independent approval.")}{" "}
          <Link href={`/admin/refunds/${requested}`}>{copy("前往退款决策工作台查看 →", "Open Refund Decision Workbench →")}</Link>
        </StatusBanner>
      )}
    </Panel>
  );
}

export function AdminOrderDetailWorkbench({ number, actor }: { number: string; actor?: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const canIntakeRoute = Boolean(actor?.roles?.some((r: string) => ["receiver", "warehouse_admin", "super_admin"].includes(r)));
  const canDispatchRoute = Boolean(actor?.roles?.some((r: string) => ["warehouse_admin", "super_admin"].includes(r)));
  const searchParams = useSearchParams();
  const backQuery = staffOrderQuery(fromOrders(searchParams)).toString();
  const backHref = backQuery ? `/admin/orders?${backQuery}` : "/admin/orders";
  const { data, error, reload } = useLoad(`/staff/orders/by-number/${number}`);
  const [tab, setTab] = useState("overview");
  const [drawer, setDrawer] = useState<StaffObjectTarget | null>(null);
  const [actionNotice, setActionNotice] = useState("");

  useEffect(() => { setDrawer(null); }, [number]);
  const order = data?.order;
  const closurePrecheck = useLoad(order?.id ? `/staff/orders/${order.id}/closure-precheck` : null);
  const reloadAll = () => {
    reload();
    closurePrecheck.reload();
  };
  const cust = data?.customer;
  const skuSummary = data?.expected_lines_summary;
  const breakdown: Row[] = skuSummary?.lines_breakdown ?? [];
  const evidences: Row[] = skuSummary?.purchase_evidences ?? [];
  const parcelRecons: Row[] = skuSummary?.parcel_reconciliation ?? [];
  const tasks: Row[] = data?.tasks ?? [];
  const reports: Row[] = data?.reports ?? [];
  const legacyVersion = reports.find(r => r.published_version)?.published_version;
  const released = data?.business_report_state === "partial"
    ? copy("部分报告已发布", "Partial report published")
    : data?.business_report_state === "published"
      ? copy("已发布报告", "Report published")
      : legacyVersion
        ? copy(`已发布 v${legacyVersion}`, `Published v${legacyVersion}`)
        : null;
  const charges: Row[] = data?.charges ?? [];
  const payments: Row[] = data?.payments ?? [];
  const refunds: Row[] = data?.refunds ?? [];
  const openBlocks = (data?.blocks ?? []).filter((b: Row) => !b.resolved_at);
  const nextResp = order
    ? describeOrderNextResponsibility({
      state: order.state,
      open_block_count: openBlocks.length,
      arrived_units: skuSummary?.logged_units_total ?? 0,
      identified_units: skuSummary?.identified_units_total ?? 0,
      expected_units: skuSummary?.expected_units_total ?? 0,
    }, locale)
    : null;

  return (
    <>
      <div className="page-head row">
        <div>
          <Link href={backHref}>{copy("← 返回订单队列", "← Back to Orders Queue")}</Link>
          <h1 style={{ marginTop: 6 }}>
            {copy("订单详情工作台", "Order Detail Workbench")} · <span className="code">{order?.public_no ?? number}</span>
          </h1>
          {order && (
            <div className="actions" style={{ marginTop: 6 }}>
              <BizTag dict={ORDER_STATE_ZH} value={order.state} />
              {data.is_test && <Tag tone="gray">{copy("测试订单", "Test Order")}</Tag>}
              {openBlocks.length > 0 && <Tag tone="red">{copy(`当前阻塞 ${openBlocks.length} 项`, `${openBlocks.length} active block(s)`)}</Tag>}
              {nextResp && <Tag tone={nextResp.tone}>{copy("下一步责任方：", "Next owner: ")}{nextResp.owner} ({nextResp.action})</Tag>}
              {cust?.id && (
                <Link className="button sm" href={`/admin/customers/${cust.id}`} style={{whiteSpace:"normal",overflowWrap:"anywhere",maxWidth:"100%",minWidth:0}}>
                  {copy("客户 ", "Client ")}{cust.receiving_code} ({cust.display_name ?? cust.email})
                </Link>
              )}
            </div>
          )}
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reloadAll}>{copy("刷新订单事实", "Refresh Order Facts")}</button>
        </div>
      </div>

      {error && <ErrorBlock error={error} />}
      {!data && !error && <p role="status">{copy("正在加载订单全链路工作台数据…", "Loading end-to-end order workbench data...")}</p>}

      {data && order && (
        <>
          {actionNotice && <StatusBanner tone="success" title={copy("受控状态更新成功", "Controlled Update Applied")}>{actionNotice}</StatusBanner>}

          <div className="metric-strip" aria-label={copy("订单 6 维数量与执行关键指标", "Order 6-dimension count & execution metrics")}>
            <div className="metric">
              <span>{copy("① 委托 / ② 预报包裹", "1. Expected / 2. Advised Parcels")}</span>
              <strong>{copy(`${skuSummary?.expected_units_total ?? 0} 件 (${skuSummary?.expected_lines_count ?? 0} 组 SKU)`, `${skuSummary?.expected_units_total ?? 0} unit(s) (${skuSummary?.expected_lines_count ?? 0} SKU)`)}</strong>
              <small>{copy(
                `已预报包裹 ${data.parcels.length} 个（已到仓 ${data.parcels.filter((p: Row) => Boolean(p.code)).length} 个）`,
                `Advised ${data.parcels.length} parcel(s) (${data.parcels.filter((p: Row) => Boolean(p.code)).length} arrived)`,
              )}</small>
            </div>
            <div className="metric">
              <span>{copy("③ 实收 / ④ 核身 / ⑤ 已检 / ⑥ 差异", "3. Rec'd / 4. ID'd / 5. QC'd / 6. Diff")}</span>
              <strong>
                {copy("实收", "Rec'd")} {skuSummary?.logged_units_total ?? 0} · {copy("核身", "ID'd")} {skuSummary?.identified_units_total ?? 0} · {copy("已检", "QC'd")} {skuSummary?.inspected_units_total ?? 0}
              </strong>
              <small>
                {(skuSummary?.confirmed_short_units_total ?? 0) > 0
                  ? copy(`仓库确认实少 ${skuSummary.confirmed_short_units_total} 件`, `Confirmed short ${skuSummary.confirmed_short_units_total} unit(s)`)
                  : (skuSummary?.unidentified_units_total ?? 0) > 0
                    ? copy(
                        `待 SKU 核身 ${skuSummary.unidentified_units_total} 件${(skuSummary?.unverified_short_units_total ?? 0) > 0 ? ` · 包差/在途 ${skuSummary.unverified_short_units_total} 件` : ""}`,
                        `${skuSummary.unidentified_units_total} awaiting SKU ID${(skuSummary?.unverified_short_units_total ?? 0) > 0 ? ` · ${skuSummary.unverified_short_units_total} short/in transit` : ""}`,
                      )
                    : (skuSummary?.unverified_short_units_total ?? 0) > 0
                      ? copy(`未核实差异 ${skuSummary.unverified_short_units_total} 件`, `Unverified discrepancy ${skuSummary.unverified_short_units_total} unit(s)`)
                      : (skuSummary?.unarrived_units_total ?? 0) > 0
                        ? copy(`未到仓 ${skuSummary.unarrived_units_total} 件`, `${skuSummary.unarrived_units_total} not yet arrived`)
                        : copy("实收与核身口径无差异", "Received & identified counts match")}
              </small>
            </div>
            <div className="metric">
              <span>{copy("订单金额 / 实付", "Order Amount / Paid")}</span>
              <strong><Money cents={data.price_cents} align="left" /></strong>
              <small>{data.paid_at ? copy(`已付款 ${stamp(data.paid_at, true)}`, `Paid ${stamp(data.paid_at, true)}`) : copy("待付款确认", "Awaiting payment")}</small>
            </div>
            <div className="metric">
              <span>{copy("SLA 承诺与报告状态", "SLA & Report Status")}</span>
              <strong style={{ fontSize: 17 }}>{released ?? (data.sla_due_at ? stamp(data.sla_due_at, true) : copy("待排期", "Pending schedule"))}</strong>
              <small>{data.hold_reason ? copy(`阻塞原因：${data.hold_reason}`, `Hold reason: ${data.hold_reason}`) : copy(`当前版本 v${order.revision}`, `Current rev v${order.revision}`)}</small>
            </div>
          </div>

          <AdminTabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: "overview", label: copy("概览与受控流转", "Overview & Lifecycle"), count: openBlocks.length || undefined },
              { id: "items", label: copy("SKU 对账与采购凭证", "SKU Recon & Purchase Proofs"), count: breakdown.length },
              { id: "parcels", label: copy("包裹清点与实物", "Parcels & Items"), count: data.parcels.length },
              { id: "inspection", label: copy("质检任务与报告", "QC Tasks & Reports"), count: tasks.length },
              { id: "handling", label: copy("处置留样与出库", "Dispositions & Dispatch"), count: (data.dispositions ?? []).length + (data.shipments ?? []).length },
              { id: "billing", label: copy("报价与财务账本", "Quotes & Billing Ledger"), count: payments.length + refunds.length },
              { id: "support", label: copy("工单与操作时间线", "Tickets & Audit Timeline"), count: data.tickets.length },
            ]}
          />

          {tab === "overview" && (
            <div className="admin-split-detail">
              <div className="admin-detail-main">
                <Panel title={copy("订单基本信息与关键时间节点", "Order Summary & Key Milestones")}>
                  <dl className="admin-kv-grid">
                    <div className="admin-kv-item"><dt>{copy("订单编号", "Order #")}</dt><dd><CopyId value={order.public_no} short={false} /></dd></div>
                    <div className="admin-kv-item"><dt>{copy("当前业务阶段", "Current Stage")}</dt><dd><BizTag dict={ORDER_STATE_ZH} value={order.state} /></dd></div>
                    <div className="admin-kv-item"><dt>{copy("创建时间", "Created At")}</dt><dd>{stamp(data.created_at, true)}</dd></div>
                    <div className="admin-kv-item"><dt>{copy("付款确认时间", "Payment Confirmed")}</dt><dd>{data.paid_at ? stamp(data.paid_at, true) : "—"}</dd></div>
                    <div className="admin-kv-item"><dt>{copy("委托样件首次全部核身", "All Expected Samples ID'd")}</dt><dd>{data.samples_ready_confirmed_at && !(Number(skuSummary?.outstanding_units_total??0)>0) ? stamp(data.samples_ready_confirmed_at, true) : "—"}</dd></div>
                    {data.samples_ready_at&&!data.samples_ready_confirmed_at&&<div className="admin-kv-item"><dt>{copy("历史样件时间（未证实整单齐套）", "Legacy Samples-Ready Time (Unconfirmed)")}</dt><dd>{stamp(data.samples_ready_at,true)}</dd></div>}
                    <div className="admin-kv-item"><dt>{copy("SLA 截至时间", "SLA Due")}</dt><dd>{data.sla_due_at ? stamp(data.sla_due_at, true) : "—"}</dd></div>
                    <div className="admin-kv-item"><dt>{copy("报告发布时间", "Report Published")}</dt><dd>{data.report_published_at ? stamp(data.report_published_at, true) : "—"}</dd></div>
                    <div className="admin-kv-item"><dt>{copy("结案归档时间", "Closed At")}</dt><dd>{data.closed_at ? stamp(data.closed_at, true) : "—"}</dd></div>
                  </dl>
                  {data.customer_notes && (
                    <div className="notice" style={{ marginTop: 14 }}>
                      <strong>{copy("客户下单补充说明：", "Customer Order Notes: ")}</strong>{data.customer_notes}
                    </div>
                  )}
                </Panel>

                <OperationNotes notes={data.operation_notes??[]} writePath={`/staff/orders/${order.id}/operation-notes`} reload={reload}/>

                <Panel
                  title={copy("订单阻塞记录 (Order Blocks)", "Order Blocks")}
                  subtitle={copy("所有异常阻塞均由业务事件打开与关闭，禁止后台直接下拉覆盖订单状态。", "All blocks are opened and resolved strictly by domain events; direct status overrides are prohibited.")}
                >
                  <Table
                    headers={[copy("阻塞原因", "Block Reason"), copy("打开时间", "Opened At"), copy("解除时间", "Resolved At")]}
                    rows={(data.blocks ?? []).map((b: Row) => [
                      <Tag key="r" tone={b.resolved_at ? "gray" : "red"}>{b.reason}</Tag>,
                      stamp(b.opened_at, true),
                      b.resolved_at ? stamp(b.resolved_at, true) : <Tag key="o" tone="yellow">{copy("尚未解除", "Unresolved")}</Tag>,
                    ])}
                    empty={copy("当前订单无任何历史或未解决的阻塞记录。", "No active or historical block records for this order.")}
                  />
                </Panel>

                {closurePrecheck.data && (
                  <Panel
                    title={copy("六维结案完结门禁与结案后异常事件", "6-Dimension Closure Gate & Post-Closure Events")}
                    subtitle={copy("校验质检范围、实物退留弃、独立确认样转出、实仓发运交接、应收退款争议与工单全部清零，严禁强制绕过。", "Checks QC scope, dispositions, golden sample handoff, physical dispatch, receivables/refunds, and open tickets; forced bypasses are disabled.")}
                  >
                    <div className="actions" style={{ marginBottom: 10, flexWrap: "wrap" }}>
                      <Tag tone={closurePrecheck.data.eligible ? "green" : "red"}>
                        {closurePrecheck.data.eligible
                          ? copy("六维核查全部通过 · 允许结案", "All 6 dimensions passed · Ready to close")
                          : copy(`存在 ${closurePrecheck.data.blockers?.length ?? 0} 项阻塞`, `${closurePrecheck.data.blockers?.length ?? 0} blocker(s) remaining`)}
                      </Tag>
                      <Tag tone="blue">{copy("结案模式：", "Closure Mode: ")}{closurePrecheck.data.closure_mode}</Tag>
                      {closurePrecheck.data.dimensions && Object.entries(closurePrecheck.data.dimensions).map(([dim, info]: [string, any]) => (
                        <Tag key={dim} tone={info?.passed ? "green" : "red"}>
                          {dim}: {info?.passed ? "PASS" : "BLOCKED"}
                        </Tag>
                      ))}
                    </div>
                    {(closurePrecheck.data.blockers ?? []).length > 0 && (
                      <Table
                        headers={[copy("阻塞维度", "Dimension"), copy("错误码", "Code"), copy("说明", "Message")]}
                        rows={(closurePrecheck.data.blockers ?? []).map((b: Row) => [
                          b.dimension,
                          <Tag key={b.code} tone="red">{b.code}</Tag>,
                          b.message,
                        ])}
                      />
                    )}
                    {(closurePrecheck.data.ongoing_obligations?.active_golden_benchmarks ?? []).length > 0 && (
                      <div className="notice" style={{ marginTop: 10 }}>
                        <strong>{copy("已独立转出的确认样基准（不受母订单关闭影响）：", "Standalone Golden Sample Benchmarks (unaffected by parent closure): ")}</strong>
                        {(closurePrecheck.data.ongoing_obligations.active_golden_benchmarks ?? []).map((g: Row) => g.benchmark_code).join(", ")}
                      </div>
                    )}
                    {(closurePrecheck.data.post_closure_events ?? []).length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <h4>{copy("结案后重开 / 退件 / 争议 / 勘误事件", "Post-Closure Reopen / Return / Dispute / Errata Events")}</h4>
                        {(closurePrecheck.data.post_closure_events ?? []).map((ev: Row) => (
                          <div key={ev.id} className="notice" style={{ marginTop: 8 }}>
                            <div className="actions">
                              <Tag tone={ev.status === "resolved" ? "green" : "red"}>{ev.event_kind} · {ev.status}</Tag>
                              <Tag tone="gray">{copy("重开范围：", "Reopen Scope: ")}{ev.reopened_scope}</Tag>
                            </div>
                            <p>{ev.summary}</p>
                            {ev.status !== "resolved" && (
                              <Form
                                label={copy("核验实际解决并办结事件", "Verify Resolution & Close Event")}
                                run={async f => {
                                  await request(`/staff/order-post-closure-events/${ev.id}/resolve`, "POST", {
                                    resolution_note: text(f, "resolution_note"),
                                  });
                                  setActionNotice(copy("结案后事件已核验解决。", "Post-closure event verified and resolved."));
                                  reloadAll();
                                }}
                              >
                                <Field label={copy("办结依据说明", "Resolution Note")} name="resolution_note" />
                              </Form>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </Panel>
                )}
              </div>

              <div className="admin-detail-side">
                <Panel title={copy("所属客户信息", "Customer Info")}>
                  {cust ? (
                    <dl className="admin-kv-grid">
                      <div className="admin-kv-item"><dt>{copy("客户收件码", "Receiving Code")}</dt><dd><Link className="code" href={`/admin/customers/${cust.id}`}>{cust.receiving_code}</Link></dd></div>
                      <div className="admin-kv-item"><dt>{copy("账号状态", "Account Status")}</dt><dd><BizTag dict={USER_STATUS_ZH} value={cust.status} /></dd></div>
                      <div className="admin-kv-item"><dt>{copy("客户邮箱", "Email")}</dt><dd>{cust.email ?? "—"}</dd></div>
                      <div className="admin-kv-item"><dt>{copy("昵称", "Display Name")}</dt><dd>{cust.display_name ?? "—"}</dd></div>
                    </dl>
                  ) : <Empty>{copy("未查询到客户档案", "Customer profile not found")}</Empty>}
                </Panel>

                <Panel
                  title={copy("受控业务操作", "Controlled Order Actions")}
                  subtitle={copy("仅开放符合当前状态机的合法受控命令，记录审计原因与时间补偿。", "Only transitions permitted by the order state machine are exposed, recording audit reason and SLA compensation.")}
                >
                  {order.state === "on_hold" && (
                    <Form
                      label={copy("确认原因并恢复订单流转", "Confirm Reason & Resume Order")}
                      run={async f => {
                        await request(`/staff/orders/${order.id}/resume`, "POST", { reason: text(f, "reason") });
                        setActionNotice(copy("订单已恢复正常状态流转，SLA 顺延时间已记录。", "Order resumed and SLA extension recorded."));
                        reload();
                      }}
                    >
                      <Field label={copy("恢复流转依据", "Resume Reason")} name="reason" />
                    </Form>
                  )}
                  {["awaiting_payment", "awaiting_samples", "samples_ready", "queued", "inspecting", "qa_review"].includes(order.state) && (
                    <Form
                      label={copy("暂停订单并锁定出库 (Hold)", "Put Order on Hold & Lock Dispatch")}
                      run={async f => {
                        await request(`/staff/orders/${order.id}/hold`, "POST", { reason: text(f, "reason") });
                        setActionNotice(copy("订单已进入受控暂停（on_hold）并写入审计台账。", "Order moved to controlled hold (on_hold) and logged in audit ledger."));
                        reload();
                      }}
                    >
                      <Field label={copy("暂停原因（将冻结下游作业）", "Hold Reason (freezes downstream ops)")} name="reason" />
                    </Form>
                  )}
                  {(["report_ready", "action_pending"].includes(order.state) ||
                    (order.state === "cancelled" && (closurePrecheck.data?.closure_records ?? []).length === 0)) && (
                    <div className="actions" style={{ marginTop: 10 }}>
                      <Action primary run={async () => {
                        await request(`/staff/orders/${order.id}/close`, "POST", { revision: order.revision });
                        setActionNotice(copy("六维结案核查通过，所有件后处置与账务均已结清，订单已正式完结。", "6-dimension closure passed; all dispositions and billing settled, order closed."));
                        reloadAll();
                      }}>{copy("执行六维核查并完结关闭订单", "Run 6-Dim Check & Close Order")}</Action>
                    </div>
                  )}
                </Panel>
              </div>
            </div>
          )}

          {tab === "items" && (
            <>
              <Panel
                title={copy("SKU / 颜色 / 尺码双轨对账明细", "Dual-Track SKU / Color / Size Reconciliation")}
                subtitle={copy("对比客户申报预期明细（委托数量）与仓库实际清点、SKU 核身及检验结果，绝不覆盖原始申报数量。", "Compares customer-declared expectations against warehouse physical intake, SKU verification, and QC results without overwriting declarations.")}
              >
                {skuSummary?.has_intake_discrepancy && (
                  <StatusBanner tone="warning" title={copy("检测到收货数量或外箱异常差异", "Intake Quantity or Outer-Box Discrepancy Detected")}>
                    {copy(
                      `委托总计 ${skuSummary.expected_units_total} 件，仓库累计实收 ${skuSummary.logged_units_total} 件，已核身 ${skuSummary.identified_units_total} 件`,
                      `Expected ${skuSummary.expected_units_total} unit(s), received ${skuSummary.logged_units_total}, identified ${skuSummary.identified_units_total}`,
                    )}
                    {skuSummary.confirmed_short_units_total > 0
                      ? copy(`，仓库已确认短缺 ${skuSummary.confirmed_short_units_total} 件`, `, confirmed short ${skuSummary.confirmed_short_units_total}`)
                      : ""}
                    {(skuSummary.unverified_short_units_total ?? 0) > 0
                      ? copy(`，未核实包差/在途差 ${skuSummary.unverified_short_units_total} 件`, `, unverified short/in-transit ${skuSummary.unverified_short_units_total}`)
                      : ""}
                    {skuSummary.unidentified_units_total > 0
                      ? copy(`（尚有 ${skuSummary.unidentified_units_total} 件在库待 SKU 核身）`, ` (${skuSummary.unidentified_units_total} awaiting SKU ID in warehouse)`)
                      : ""}
                    {copy("。", ".")}
                  </StatusBanner>
                )}
                <Table
                  headers={[
                    copy("商品 / SKU", "Product / SKU"),
                    copy("颜色 / 尺码", "Color / Size"),
                    copy("供应商", "Supplier"),
                    copy("关联预报运单", "Linked Tracking"),
                    copy("委托数", "Expected"),
                    copy("已关联 / 核身", "Linked / ID'd"),
                    copy("待核身", "Pending ID"),
                    copy("确认短缺 / 未核实差", "Confirmed / Unverified Diff"),
                    copy("破损", "Damaged"),
                    copy("已检验", "QC'd"),
                    copy("关联实物码", "Linked Item Codes"),
                  ]}
                  rows={breakdown.map(b => [
                    <div key="sku" className="cell-stack">
                      <strong>{b.product_name || copy("标准商品", "Standard Item")}</strong>
                      <small className="code">{b.sku_code || b.expected_line_id}</small>
                    </div>,
                    `${b.color_declared || "—"} / ${b.size_label || "—"}`,
                    b.supplier_alias || "—",
                    b.tracking_no ? <CodeButton key="tr" code={b.tracking_no} onClick={() => setDrawer({ kind: "tracking", ref: b.tracking_no })} /> : copy("未拆分包裹", "Unassigned parcel"),
                    b.expected_qty,
                    b.identified_qty,
                    b.unidentified_pending_qty > 0 ? <Tag tone="yellow">{b.unidentified_pending_qty}</Tag> : 0,
                    b.confirmed_short_qty > 0
                      ? <Tag tone="red">{copy(`确认少 ${b.confirmed_short_qty}`, `Short ${b.confirmed_short_qty}`)}</Tag>
                      : b.unverified_short_qty > 0
                        ? <Tag tone="yellow">{copy(`差 ${b.unverified_short_qty} (待核)`, `Diff ${b.unverified_short_qty} (Pending)`)}</Tag>
                        : b.missing_qty > 0
                          ? <Tag tone="red">{b.missing_qty}</Tag>
                          : 0,
                    b.damaged_qty > 0 ? <Tag tone="red">{b.damaged_qty}</Tag> : 0,
                    b.inspected_qty,
                    <div key="itms" className="actions">
                      {(b.linked_item_codes ?? []).slice(0, 4).map((cd: string) => (
                        <CodeButton key={cd} code={cd} onClick={() => setDrawer({ kind: "item", ref: cd })} />
                      ))}
                      {(b.linked_item_codes ?? []).length > 4 && <details>
                        <summary>{copy(`另有 ${b.linked_item_codes.length - 4} 件`, `${b.linked_item_codes.length - 4} more item(s)`)}</summary>
                        <div className="actions">{b.linked_item_codes.slice(4).map((cd: string) => (
                          <CodeButton key={cd} code={cd} onClick={() => setDrawer({ kind: "item", ref: cd })} />
                        ))}</div>
                      </details>}
                      {!(b.linked_item_codes ?? []).length && <span className="muted">—</span>}
                    </div>,
                  ])}
                  empty={copy("暂无 SKU 明细行数据。", "No SKU line breakdown available.")}
                />
              </Panel>

              <Panel
                title={copy(`客户提交采购原始凭证与人工确认状态 (${evidences.length})`, `Customer Purchase Proofs & Confirmation (${evidences.length})`)}
                subtitle={copy("截图/PDF 仅作为原始采购证据留档，经客户结构化确认的 SKU 行方可用于报价与仓库核身。", "Screenshots/PDFs are archived as original purchase evidence; only structured SKU lines confirmed by the customer feed pricing and warehouse verification.")}
              >
                <Table
                  headers={[copy("文件 / 凭证编号", "File / Proof ID"), copy("采购平台 / 供应商", "Platform / Supplier"), copy("解析与确认状态", "Confirmation Status"), copy("附件证据", "Attachment")]}
                  rows={evidences.map((ev, idx) => [
                    <CopyId key="id" value={ev.media_id ?? `EV-${idx + 1}`} />,
                    `${ev.platform ?? copy("订单截图", "Order Screenshot")} · ${ev.supplier_alias ?? copy("未标注", "Unspecified")}`,
                    <Tag key="st" tone={ev.confirmed_by_customer ? "green" : "yellow"}>
                      {ev.confirmed_by_customer ? copy("客户已人工核对确认", "Confirmed by customer") : (ev.extraction_status ?? copy("仅作原始凭据附件", "Raw evidence attachment"))}
                    </Tag>,
                    ev.media_id ? <MediaButton key="m" ids={[ev.media_id]} label={copy("查看采购截图凭证", "View Purchase Proof")} /> : "—",
                  ])}
                  empty={copy("客户提交该订单时未附带采购截图文件（直接以结构化明细提交）。", "No purchase screenshot files attached (submitted directly via structured line items).")}
                />
              </Panel>
            </>
          )}

          {tab === "parcels" && (
            <>
              <Panel title={copy(`预报包裹与到货清点对账 (${data.parcels.length})`, `Advised Parcels & Intake Reconciliation (${data.parcels.length})`)}>
                <Table
                  headers={[
                    copy("运单号", "Tracking #"),
                    copy("承运商", "Carrier"),
                    copy("物流与同步状态", "Logistics & Sync"),
                    copy("实收包裹编号", "Received Parcel #"),
                    copy("实收件数 / 申报", "Received / Declared"),
                    copy("外箱 / 重量", "Outer Box / Weight"),
                    copy("收货时间", "Received At"),
                    copy("拆包/外箱照片", "Intake Photos"),
                  ]}
                  rows={data.parcels.map((p: Row) => {
                    const pr = p.id ? parcelRecons.find(x => x.advice_id === p.id) : undefined;
                    return [
                      p.tracker_id ? <CodeButton key="tr" code={p.tracking_norm} onClick={() => setDrawer({
                        kind: "tracking", ref: staffTrackerRef(order.id, p.id, p.tracker_id),
                      })} /> : <span className="code">{p.tracking_norm} · {copy("无法定位运单", "Unresolved tracking")}</span>,
                      p.carrier_name ?? p.carrier_code ?? "—",
                      <div key="ts" className="cell-stack">
                        <BizTag dict={TRANSPORT_STATE_ZH} value={p.transport_state} />
                        <BizTag dict={SYNC_STATE_ZH} value={p.sync_state} />
                      </div>,
                      p.code
                        ? (canIntakeRoute
                          ? <Link key="pk" className="code" href={`/wh/packages/${p.code}`}>{p.code}</Link>
                          : <CodeButton key="pk" code={p.code} onClick={() => setDrawer({ kind: "package", ref: p.code })} />)
                        : <Tag tone="yellow">{copy("尚未收货入库", "Not yet received")}</Tag>,
                      p.code ? copy(
                        `${p.logged_item_count ?? p.received_quantity ?? 0} 件 (${pr?.declared_qty ? `申报 ${pr.declared_qty}` : "多箱混装"})`,
                        `${p.logged_item_count ?? p.received_quantity ?? 0} unit(s) (${pr?.declared_qty ? `Declared ${pr.declared_qty}` : "Mixed parcel"})`,
                      ) : "—",
                      p.code ? `${p.outer_condition ?? "intact"} · ${p.weight_g ? `${p.weight_g}g` : copy("未称重", "Unweighed")}` : "—",
                      stamp(p.received_at, true),
                      p.media_ids?.length > 0 ? <MediaButton key="m" ids={p.media_ids} label={copy(`查看照片 (${p.media_ids.length})`, `View Photos (${p.media_ids.length})`)} /> : "—",
                    ];
                  })}
                  empty={copy("客户尚未登记卖家快递运单。", "Customer has not registered any seller tracking numbers.")}
                />
              </Panel>

              <Panel title={copy(`在单实物条码明细 (${data.items.length})`, `Physical Item Barcodes on Order (${data.items.length})`)}>
                <Table
                  headers={[
                    copy("实物编号", "Item Code"),
                    copy("序号", "Seq"),
                    copy("SKU / 颜色 / 尺码", "SKU / Color / Size"),
                    copy("来源包裹", "Source Parcel"),
                    copy("保管与核身状态", "Custody & ID Status"),
                    copy("检验阶段", "QC Stage"),
                    copy("当前库位", "Location"),
                  ]}
                  rows={data.items.map((item: Row) => {
                    const df = (item.declared_fields ?? {}) as Row;
                    return [
                      <div key="c" className="actions">
                        <CodeButton code={item.code} onClick={() => setDrawer({ kind: "item", ref: item.code })} />
                        {canIntakeRoute && <Link className="small" href={`/wh/samples/${item.code}`}>{copy("工作台", "Workbench")}</Link>}
                      </div>,
                      `#${item.position}`,
                      `${df.sku_code ?? df.sample_code ?? "—"} · ${df.color_declared ?? df.color ?? "—"} / ${df.size_label ?? "—"}`,
                      <div key="pk" className="cell-stack">
                        {item.package_code ? <CodeButton code={item.package_code} onClick={() => setDrawer({ kind: "package", ref: item.package_code })} /> : "—"}
                        {item.inbound_tracking_norm && item.inbound_tracker_id && <CodeButton code={item.inbound_tracking_norm}
                          onClick={() => setDrawer({ kind: "tracking", ref: staffTrackerRef(order.id, item.inbound_advice_id, item.inbound_tracker_id) })} />}
                      </div>,
                      <WarehouseItemLifecycleTags key="st" item={{ ...item, order_no: order.public_no }} compact />,
                      <Tag key="in" tone={item.inspection_stage === "inspected" ? "green" : "blue"}>
                        {item.inspection_stage === "inspected"
                          ? copy("已完成检验", "Inspected")
                          : item.inspection_stage === "in_inspection"
                            ? copy("检验进行中", "In inspection")
                            : copy("待检验", "Pending QC")}
                      </Tag>,
                      item.location ?? "—",
                    ];
                  })}
                  empty={copy("尚未分配实物入此订单。", "No physical items assigned to this order yet.")}
                />
              </Panel>
            </>
          )}

          {tab === "inspection" && (
            <div className="ops-columns">
              <Panel title={copy(`质检任务列表 (${tasks.length})`, `QC Task List (${tasks.length})`)}>
                <Table
                  headers={[
                    copy("任务监督入口", "Task Oversight"),
                    copy("关联实物", "Linked Item"),
                    copy("检查模板", "Template"),
                    copy("检查员", "Inspector"),
                    copy("状态", "State"),
                    copy("检查项 / 证据", "Checks / Media"),
                  ]}
                  rows={tasks.map(t => [
                    <Link key="id" className="code nowrap" href={`/admin/inspections/tasks/${t.id}`}><strong>TSK-{t.id.slice(0, 8).toUpperCase()}</strong></Link>,
                    t.item_code ? <CodeButton key="it" code={t.item_code} onClick={() => setDrawer({ kind: "item", ref: t.item_code })} /> : (t.is_group_task ? <Tag tone="blue">{copy("同框对比/留样组", "Comparison / Benchmark Group")}</Tag> : "—"),
                    `${t.template_key} v${t.template_version}`,
                    t.assignee_name ?? copy("未领取", "Unclaimed"),
                    <BizTag key="st" dict={TASK_STATE_ZH} value={t.state} />,
                    copy(`${t.result_count} 项 · ${t.evidence_count} 图`, `${t.result_count} check(s) · ${t.evidence_count} photo(s)`),
                  ])}
                  empty={copy("已付款且满足收货、核身及授权条件的批次可生成质检任务。", "QC tasks are generated once paid and eligible items are received, identified, and authorized.")}
                />
              </Panel>

              <Panel title={copy(`报告版本与 QA 复核历史 (${reports.length})`, `Report Versions & QA Review History (${reports.length})`)}>
                {data.business_report_state && (
                  <p>
                    {copy("客户可见：", "Client visibility: ")}{released}
                    {copy("。", ".")}
                    {data.business_report_state === "partial" && copy(" 未交付的部分仍待完成。", " Remaining items are still in progress.")}
                  </p>
                )}
                <Table
                  headers={[copy("报告编号", "Report #"), copy("版本", "Version"), copy("状态", "State"), copy("提交人 / QA 复核人", "Author / QA Reviewer"), copy("发布时间", "Published"), copy("详情", "Open")]}
                  rows={reports.map(r => [
                    <span key="no" className="code">{r.report_no}</span>,
                    `v${r.version}`,
                    <BizTag key="st" dict={REPORT_STATE_ZH} value={r.state} />,
                    `${r.created_by_name ?? "—"} / ${r.reviewed_by_name ?? copy("待复核", "Pending QA")}`,
                    stamp(r.published_at ?? r.created_at, true),
                    <Link key="go" className="button sm nowrap" href={`/wh/review/${r.version_id}`}>{copy("打开报告复核台", "Open QA Review")}</Link>,
                  ])}
                  empty={data.business_report_state ? copy("暂无旧版报告记录。", "No legacy report versions.") : copy("检查任务全部提交后由检查员生成报告草稿。", "Inspector prepares a report draft once inspection tasks are submitted.")}
                />
              </Panel>
            </div>
          )}

          {tab === "handling" && (
            <div className="ops-columns">
              <Panel title={copy(`检后客户处置指令 (${(data.dispositions ?? []).length})`, `Post-QC Customer Dispositions (${(data.dispositions ?? []).length})`)}>
                <Table
                  headers={[copy("实物编码", "Item Code"), copy("处置方向", "Action"), copy("处置状态", "State"), copy("发运批次", "Dispatch Batch")]}
                  rows={(data.dispositions ?? []).map((dp: Row) => [
                    <CodeButton key="it" code={dp.item_code} onClick={() => setDrawer({ kind: "item", ref: dp.item_code })} />,
                    DISPOSITION_ACTION_LABELS[dp.action]
                      ? (isZh ? DISPOSITION_ACTION_LABELS[dp.action].label_zh : DISPOSITION_ACTION_LABELS[dp.action].label_en)
                      : dp.action,
                    <Tag key="st">{dp.state}</Tag>,
                    dp.batch_id
                      ? (canDispatchRoute
                        ? <Link key="b" className="code" href={`/wh/dispatch/${dp.batch_id}`}>{copy("批次", "Batch")} #{String(dp.batch_id).slice(0, 8)} ({dp.batch_state})</Link>
                        : <CodeButton key="b" code={`${copy("批次", "Batch")} #${String(dp.batch_id).slice(0, 8)} (${dp.batch_state})`} onClick={() => setDrawer({ kind: "batch", ref: String(dp.batch_id) })} />)
                      : "—",
                  ])}
                  empty={copy("报告发布后客户暂未提交检后处置指令。", "No post-QC dispositions submitted by the customer yet.")}
                />
              </Panel>

              <Panel title={copy(`出库发运物流 (${(data.shipments ?? []).length})`, `Outbound Shipments (${(data.shipments ?? []).length})`)}>
                <Table
                  headers={[copy("出库运单号", "Outbound Tracking"), copy("承运商", "Carrier"), copy("用途", "Purpose"), copy("物流状态", "State"), copy("交接时间", "Handover Time"), copy("详情", "Open")]}
                  rows={(data.shipments ?? []).map((s: Row) => [
                    s.tracking_norm ? <CodeButton key="tr" code={s.tracking_norm} onClick={() => setDrawer({ kind: "tracking", ref: s.tracking_norm })} /> : copy("待填单", "Pending tracking"),
                    s.carrier_code ?? "—",
                    DISPOSITION_ACTION_LABELS[s.action]
                      ? (isZh ? DISPOSITION_ACTION_LABELS[s.action].label_zh : DISPOSITION_ACTION_LABELS[s.action].label_en)
                      : s.action,
                    <Tag key="st">{s.state}</Tag>,
                    stamp(s.shipped_at, true),
                    canDispatchRoute
                      ? <Link key="b" className="button sm" href={`/wh/dispatch/${s.batch_id}`}>{copy("出库工作台", "Dispatch Workbench")}</Link>
                      : <CodeButton key="b" code={`${copy("批次", "Batch")} #${String(s.batch_id).slice(0, 8)}`} onClick={() => setDrawer({ kind: "batch", ref: String(s.batch_id) })} />,
                  ])}
                  empty={copy("该订单尚未发生出库发运交接。", "No outbound shipments recorded for this order.")}
                />
              </Panel>
            </div>
          )}

          {tab === "billing" && (
            <>
              <div className="ops-columns">
                <Panel title={copy(`报价与收费单 (${charges.length})`, `Quotes & Charges (${charges.length})`)}>
                  <Table
                    headers={[copy("收费用途", "Purpose"), copy("报价版本", "Quote Rev"), copy("应收金额", "Amount"), copy("收费状态", "Status"), copy("关联支付单", "Payment")]}
                    rows={charges.map(c => [
                      PURPOSE_LABELS[c.purpose]
                        ? (isZh ? PURPOSE_LABELS[c.purpose].label_zh : PURPOSE_LABELS[c.purpose].label_en)
                        : c.purpose,
                      c.quote_revision ? `v${c.quote_revision}` : "—",
                      <Money key="amt" cents={c.amount_cents} currency={c.currency} />,
                      <BizTag key="st" dict={PAYMENT_STATE_ZH} value={c.voided_at ? "void" : (c.applied_payment_id || c.free_authorization) ? "paid" : "open"} />,
                      c.applied_payment_id ? <Link key="p" className="code" href={`/admin/payments/${c.applied_payment_id}`}>{copy("查看支付详情", "View Payment")}</Link> : "—",
                    ])}
                    empty={copy("尚未生成收费单。", "No charges generated yet.")}
                  />
                </Panel>

                <Panel title={copy(`支付流水与退款明细 (${payments.length} / ${refunds.length})`, `Payments & Refunds (${payments.length} / ${refunds.length})`)}>
                  <Table
                    headers={[copy("支付单", "Payment"), copy("用途", "Purpose"), copy("金额", "Amount"), copy("支付状态", "State"), copy("已成功退款", "Refunded"), copy("详情", "Open")]}
                    rows={payments.map(p => [
                      <Link key="id" className="code" href={`/admin/payments/${p.id}`}>{p.display_ref}</Link>,
                      PURPOSE_LABELS[p.purpose]
                        ? (isZh ? PURPOSE_LABELS[p.purpose].label_zh : PURPOSE_LABELS[p.purpose].label_en)
                        : p.purpose,
                      <Money key="amt" cents={p.amount_cents} currency={p.currency} />,
                      <BizTag key="st" dict={PAYMENT_STATE_ZH} value={p.state} />,
                      <Money key="rf" cents={p.refunded_cents} currency={p.currency} mutedZero />,
                      <Link key="go" className="button sm" href={`/admin/payments/${p.id}`}>{copy("支付详情", "Payment Detail")}</Link>,
                    ])}
                    empty={copy("尚无支付记录。", "No payment records yet.")}
                  />
                  {refunds.length > 0 && (
                    <div style={{ marginTop: 12 }}>
                      <strong className="small">{copy(`关联退款记录 (${refunds.length})：`, `Linked Refunds (${refunds.length}):`)}</strong>
                      <Table
                        headers={[copy("退款单", "Refund"), copy("申请金额", "Amount"), copy("审批状态", "Approval State"), copy("原因", "Reason"), copy("详情", "Open")]}
                        rows={refunds.map(rf => [
                          <Link key="id" className="code" href={`/admin/refunds/${rf.id}`}>{rf.display_ref}</Link>,
                          <Money key="a" cents={rf.amount_cents} />,
                          <BizTag key="s" dict={REFUND_STATE_ZH} value={rf.state} />,
                          rf.reason,
                          <Link key="go" className="button sm" href={`/admin/refunds/${rf.id}`}>{copy("审批详情", "Review Detail")}</Link>,
                        ])}
                      />
                    </div>
                  )}
                </Panel>
              </div>
              <div id="tab-billing">
                <OrderRefundDesk number={number} onDone={reload} />
              </div>
            </>
          )}

          {tab === "support" && (
            <div className="ops-columns">
              <Panel title={copy(`关联客服工单 (${data.tickets.length})`, `Linked Support Tickets (${data.tickets.length})`)}>
                <Table
                  headers={[copy("工单号", "Ticket #"), copy("分类", "Category"), copy("主题", "Subject"), copy("状态", "State"), copy("负责人", "Assignee"), copy("操作", "Open")]}
                  rows={data.tickets.map((k: Row) => [
                    <Link key="id" className="code" href={`/admin/tickets/${k.id}`}>{k.public_no}</Link>,
                    TICKET_CATEGORY_LABELS[k.category]
                      ? (isZh ? TICKET_CATEGORY_LABELS[k.category].label_zh : TICKET_CATEGORY_LABELS[k.category].label_en)
                      : k.category,
                    k.subject,
                    <BizTag key="st" dict={TICKET_STATE_ZH} value={k.state} />,
                    k.assignee_name ?? copy("未领取", "Unassigned"),
                    <Link key="go" className="button sm" href={`/admin/tickets/${k.id}`}>{copy("处理工单 →", "Handle Ticket →")}</Link>,
                  ])}
                  empty={copy("该订单无关联工单。", "No linked support tickets for this order.")}
                />
              </Panel>

              <Panel title={copy("订单状态与审计时间线", "Order Lifecycle & Audit Timeline")}>
                <Table
                  headers={[copy("时间", "Time"), copy("业务动作", "Action"), copy("操作人角色", "Actor Role"), copy("操作员", "Actor")]}
                  rows={(data.activity ?? []).map((a: Row) => [
                    stamp(a.at, true),
                    auditActionLabel(a.action, locale),
                    a.actor_type === "customer"
                      ? copy("客户", "Customer")
                      : a.actor_type === "staff"
                        ? copy("员工", "Staff")
                        : copy("系统", "System"),
                    a.display_name ?? "—",
                  ])}
                  empty={copy("暂无审计事件。", "No audit events recorded.")}
                />
              </Panel>
            </div>
          )}
        </>
      )}

      <StaffObjectDrawer key={number} target={!error&&order?drawer:null} actor={actor} onClose={() => setDrawer(null)} />
    </>
  );
}
