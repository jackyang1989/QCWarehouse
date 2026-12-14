"use client";

import Link from "next/link";
import { orderActionTarget } from "./order-action-targets";
import { customerLinks, customerOrderQuery, fromOrders, orderNumberFrom } from "./order-navigation";
import { ContactSupport, CustomerSupport } from "./customer-support";
import { ScopeReview } from "./scope-review";
import { OrderReportReview, ReportShares } from "./report-sharing";
import { RecentUpdates } from "./notifications";
import { useLocale } from "./i18n-client";
import { storageClockDisplay } from "./storage-clock-display";
import { customerFulfillmentCopy } from "./customer-fulfillment-copy";
import { CustomerShipmentHandover, CustomerShipmentLink, shipmentPresentation } from "./customer-shipment-receipt";
import {commonChannels,enteredSeller} from "./customer-delivery-options";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { formatCurrencyFact, localizeErrorCode, t } from "../packages/core/i18n/messages";
import { ParcelOwnershipReviews } from "./ticket-desk";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CustomerMultiChannelPaymentPanel, paypalInvoiceStatus } from "./customer-payments";
import { CustomerUnifiedBillingObligationsPanel } from "./customer-billing-obligations";
import { CustomerOrderInstructionsPanel } from "./customer-instructions";
import { CustomerSendItemsPanel } from "./customer-send-items";
import { billingChargePath, billingQuotePath, customerDestination, inspectionScopePath, legalPages, orderSections, type OrderSection, sampleCodePattern } from "../packages/core/portal-routes";
import { Action, checked, CodeButton, Empty, ErrorBlock, Field, FileInput, Form, MediaLightbox, ModalDrawer, Panel, QuoteCountdown, request, RequestError, Select, useWorkspaceStamp, Table, Tabs, Tag, text, useLoad, usd, type Row } from "./ui";

const states:Record<string,string>={
  checked_in:"Received at warehouse",awaiting_warehouse:"Awaiting warehouse check-in",samples_ready:"Samples ready",
  pending_safe_storage:"Pending safe storage",draft:"Draft",awaiting_payment:"Awaiting payment",awaiting_samples:"Awaiting items",
  queued:"In inspection queue",inspecting:"Inspection underway",qa_review:"Under review",report_ready:"Report ready",
  action_pending:"Awaiting disposition",cancelled:"Cancelled",closed:"Closed",on_hold:"On hold",stored:"In storage",
  waiting_customer:"Awaiting your reply",waiting_internal:"With support",identity_unclear:"Parcel ownership review",
  non_standard_quote:"General inquiry",not_due:"Not due",needs_verification:"Verification needed",needs_carrier:"Carrier needed",
  reconciliation:"Payment status to verify",
};
const label=(state:string|null|undefined)=>state?states[state]??(state.charAt(0).toUpperCase()+state.slice(1).replaceAll("_"," ")):"—";
const itemInspectionLabel=(item:Row)=>{
  if(item.identity_state==="quarantined") return "Quarantined — review required";
  if(item.identity_state==="mismatch") return "Identity mismatch — awaiting confirmation";
  if(item.identity_state==="pending") return "Pending SKU verification";
  if(item.inspection_stage==="inspected") return "Inspection complete";
  if(item.inspection_stage==="in_inspection") return "Inspection underway";
  if(item.inspection_stage==="pending"||["awaiting_samples","samples_ready","queued","inspecting","qa_review"].includes(item.order_state)) return "Awaiting inspection";
  return item.order_no?"No active inspection":"Not commissioned";
};
const parcelLinkStates=["draft","awaiting_payment","awaiting_samples","on_hold"];
const orderNext:Record<string,string>={
  draft:"Use this archived draft to review your scope in the inspection cart.",
  awaiting_payment:"Review or resume the inspection payment.",
  awaiting_samples:"Inspection starts after all commissioned items are received and identified.",
  samples_ready:"All commissioned samples are received and identified, waiting in the warehouse inspection queue.",
  queued:"A batch is in the inspection queue. Check the receipt and identification progress for the order.",
  inspecting:"The warehouse is checking the commissioned items.",
  qa_review:"The report is undergoing independent review.",
  report_ready:"Review the published report, then choose what happens to each item.",
  action_pending:"Review your warehouse items and outstanding handling instructions.",
  on_hold:"Review any open support cases for this order.",
  cancelled:"Inspection has ended. Any items still held by the warehouse remain available for handling instructions.",
};

const legalTitles:Record<string,string>={terms:"Terms of Service",privacy:"Privacy Policy",restricted_items:"Restricted Items",report_notice:"Report Limitations"};
function PolicyLinks({policies}:{policies:Row[]}) {
  return <ul>{policies.map(t=>{
    const page=Object.entries(legalPages).find(([,kind])=>kind===t.kind)?.[0];
    return page&&<li key={t.kind}><Link href={page+"?"+new URLSearchParams({version:t.version})}
      target="_blank" rel="noreferrer">{legalTitles[t.kind]} · {t.version} <span className="muted">(new tab)</span></Link></li>;
  })}</ul>;
}
export function Legal({path}:{path:string}) {
  const kind=legalPages[path as keyof typeof legalPages];
  const query=useSearchParams();
  const versions=query.getAll("version");
  const suffix=versions.length?"?"+new URLSearchParams(versions.map(v=>["version",v])):"";
  const {data,error,reload}=useLoad("/public/terms"+(kind?"/"+kind+suffix:""));
  const terms:Row[]=data?.terms??[];
  const title=kind?legalTitles[kind]:"Terms & Privacy";
  return <>
    <div className="breadcrumb"><Link href="/">QC Warehouse</Link> &nbsp; › &nbsp; <b>{title}</b></div>
    <div className="page-head">
      <div>
        <p className="eyebrow">QC WAREHOUSE / POLICIES</p>
        <h1>{title}</h1>
        <p className="muted">Historical customer consents and the exact policy version at the point of order remain retrievable.</p>
      </div>
      <div className="head-actions">
        <Link className="button sm" href="/orders/new">Return to order</Link>
      </div>
    </div>
    <Tabs path={path} links={Object.entries(legalPages).map(([href,key]):[string,string]=>[href,legalTitles[key]])}/>
    {kind&&versions.length>0&&<p><Link href={path}>View the current version</Link></p>}
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>Try again</button></>}
    {!data&&!error&&<p role="status">Loading policies…</p>}
    {data&&terms.length===0&&<Empty>No current version is available.</Empty>}
    {terms.map(t=><Panel key={t.id} title={legalTitles[t.kind]} badge={<span className="tag yellow">Version {t.version}</span>}>
      <p className="muted">Version {t.version} · Effective <time dateTime={t.effective_at}>{t.effective_at.slice(0,10)} UTC</time></p>
      <div className="policy-content">{t.content_md}</div>
    </Panel>)}
  </>;
}
const customerSteps=[
  ["Register & get your receiving code","Every account receives a permanent personal parcel code and the current common receiving address."],
  ["Buy from your supplier","Purchase yourself; share the receiving details with a domestic Chinese seller or factory."],
  ["Track and identify parcels","Record the seller’s actual carrier tracking number. Warehouse receipt is confirmed independently from carrier delivery."],
  ["Inspection & quality review","Inspect by approved category template; attach evidence to exact samples and run independent review."],
  ["Review report & direct handling","Receive a versioned report; tell us exactly which items to store, consolidate, forward or return."],
];
export function HowItWorks() {
  return <>
    <div className="breadcrumb"><Link href="/">QC Warehouse</Link> &nbsp; › &nbsp; <b>How It Works</b></div>
    <div className="page-head">
      <div>
        <p className="eyebrow">QC WAREHOUSE / INSPECTION</p>
        <h1>How It Works</h1>
        <p className="muted">A clear chain of custody from a seller’s parcel to a documented inspection report.</p>
      </div>
      <div className="head-actions">
        <Link className="button primary" href="/orders/new">Create Inspection</Link>
      </div>
    </div>
    <section className="card">
      <div className="grid cols5">
        {customerSteps.map(([title,body],index)=><div key={title}>
          <span className="number-tile">{String(index+1).padStart(2,"0")}</span>
          <h3 style={{margin:"13px 0 8px"}}>{title}</h3>
          <p className="small">{body}</p>
        </div>)}
      </div>
    </section>
    <section className="card">
      <div className="card-head"><div><h3>Who is responsible?</h3></div></div>
      <div className="tablewrap">
        <table className="tbl">
          <thead><tr><th>Action</th><th>Customer</th><th>QC Warehouse</th></tr></thead>
          <tbody>
            <tr><td>Purchase &amp; supplier payment</td><td><span className="tag blue">Responsible</span></td><td>Not provided</td></tr>
            <tr><td>Initial domestic shipment</td><td><span className="tag blue">Provide tracking</span></td><td>Track / receive</td></tr>
            <tr><td>Physical inspection</td><td>Specify requested scope</td><td><span className="tag green">Executes approved checks</span></td></tr>
            <tr><td>Return authorization</td><td>Obtain address / request return</td><td><span className="tag green">Ship upon instruction</span></td></tr>
            <tr><td>International shipping</td><td>Arrange with your forwarder</td><td>Domestic handoff only when authorized</td></tr>
          </tbody>
        </table>
      </div>
    </section>
    <div className="line-note" style={{marginBottom:18}}>
      The inspection start date is calculated only after the agreed samples are physically received, identified, and the service scope and payment are confirmed.
    </div>
    <div className="actions"><Link className="button primary" href="/catalog">Find an inspection service</Link><Link className="button" href="/faq">Read frequently asked questions</Link></div>
  </>;
}
function OrderOrdinaryStoragePanel({orderNo}:{orderNo:string}) {
  const stamp=useWorkspaceStamp();
  const {locale}=useLocale();
  const {copy,pending,review,clock,money}=storageClockDisplay(locale);
  const result=useLoad(`/orders/${encodeURIComponent(orderNo)}/storage`);
  const error=result.error||(result.denied?copy("无法读取仓储记录。","Storage records are unavailable."):"");
  const data=error||result.refreshing?undefined:result.data;
  const items:Row[]=data?.items??[];
  const reviews:Row[]=data?.pending_reviews??[];
  const currency=items[0]?.currency;
  const singleCurrency=currency&&items.every(it=>it.currency===currency);
  return <Panel
    title={copy("普通仓储与费用","Ordinary storage and fees")}
    subtitle={copy("报告后免费期从正式报告发布且可查看时起算。平台延误不占用免费期。",
      "Post-report free storage starts once the approved report is published and accessible. Platform delays do not count against it.")}
  >
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{copy("正在加载仓储记录…","Loading storage records…")}</p>}
    {reviews.length>0&&<div className="notice" role="status">
      <strong>{copy("仓储记录待核对","Storage records under review")}</strong>
      <ul>{reviews.map((r,index)=><li key={`${r.item_code}-${r.reason}-${index}`}>{r.item_code}: {review(r.reason)}</li>)}</ul>
    </div>}
    {data&&items.length>0&&<p>
      <strong>{copy("未结金额合计","Total outstanding")}: </strong>
      {singleCurrency ? money(data.total_outstanding_cents,currency) : copy("待核对，请按原币种查看各项金额。","Under review. See each entry in its original currency.")}
    </p>}
    {data&&<Table
      headers={[copy("实物","Item"),copy("阶段","Stage"),copy("状态","Status"),copy("原约定政策","Locked policy"),
        copy("免费期截止","Free until"),copy("剩余免费天数","Free days left"),copy("日费率","Daily rate"),
        copy("累计 / 减免 / 未结","Accrued / Waived / Outstanding")]}
      rows={items.map(it=>{
        const display=clock(it);
        const windowDays=it.free_window_days==null?pending:it.free_window_days+copy(" 天","d");
        return [
          <span key="c" className="code">{it.item_code}</span>,
          display.kind,
          <Tag key="s" tone={display.tone}>{display.status}</Tag>,
          display.waitingReview?pending:`${it.locked_policy_version??pending} (${windowDays} · ${it.policy_timezone??pending})`,
          it.free_until_at?stamp(it.free_until_at):pending,
          it.remaining_free_days??pending,
          display.mode?`${display.mode} · ${display.rate(it.daily_rate_cents)}`:"—",
          <span key="amounts">
            {[it.accrued_gross_cents,it.waived_cents,it.outstanding_cents].map(cents=>money(cents,it.currency)).join(" / ")}
            {it.last_accrued_cycle_end&&<small><br />{copy("累计至","Through")} {stamp(it.last_accrued_cycle_end)}</small>}
          </span>,
        ];
      })}
      empty={reviews.length?copy("请先核对以上仓储记录。","See the storage records under review above."):
        copy("本订单暂无普通仓储计时记录。","No ordinary storage records for this order.")}
    />}
  </Panel>;
}

type CustomerTrackingTarget={kind:"parcels"|"shipments";id:string;code?:string};

function CustomerTrackingDrawer({target,onClose,origin}:{target:CustomerTrackingTarget|null;onClose:()=>void;origin?:{number:string;filters:string}}) {
  const {locale}=useLocale();
  const {copy}=customerFulfillmentCopy(locale);
  if(!target) return null;
  const outbound=target.kind==="shipments";
  const fullHref=origin&&target.kind==="parcels"?customerLinks(origin.number,origin.filters).parcel(target.id):`/${target.kind}/${target.id}`;
  return <ModalDrawer
    open={Boolean(target)}
    onClose={onClose}
    title={`${outbound?copy("物流详情","Tracking Details"):"Tracking Details"}${target.code?` · ${target.code}`:""}`}
    subtitle={outbound?copy("发出包裹的承运商交接与配送轨迹","Outbound carrier handover & delivery tracking"):"Inbound seller delivery & warehouse check-in status"}
    footer={<div className="actions"><Link className="button sm" href={fullHref} onClick={onClose}>{outbound?copy("打开发运详情","Open shipment details"):"Open full tracking page"} →</Link></div>}
  >
    <TrackView kind={target.kind} id={target.id} fullHref={fullHref} embedded fulfillmentLocale={outbound?locale:undefined}/>
  </ModalDrawer>;
}

function CustomerItemDrawer({
  item,onClose,onOpenTracking,onOpenBatch,orderHref,reportHref,
}:{
  orderHref?:string;reportHref?:string;
  item:Row|null;onClose:()=>void;onOpenTracking?:(t:CustomerTrackingTarget)=>void;onOpenBatch?:(batchId:string)=>void;
}) {
  const stamp=useWorkspaceStamp();
  const {locale:itemLocale}=useLocale();
  if(!item) return null;
  const disp=item.active_disposition??item.instruction;
  const exitOrder=item.exit_order_no??item.order_no;
  const declared=[
    ["Product",item.declared_fields?.name],["SKU",item.declared_fields?.sku_code],["Item code",item.declared_fields?.sample_code],
    ["Supplier",item.declared_fields?.supplier_alias??item.declared_fields?.supplier_ref],
    ["Color",item.declared_fields?.color_declared],["Size",item.declared_fields?.size_label],
    ["Seller tracking",item.declared_fields?.tracking_no],
  ].filter(([,value])=>typeof value==="string"&&value);
  return <ModalDrawer
    open={Boolean(item)}
    onClose={onClose}
    title={`Warehouse Item · ${item.code??"Pending"}`}
    subtitle="Custody status, linked parcels, storage window and active handling instructions"
    footer={<div className="actions">
      {item.code&&<ContactSupport kind="item" reference={item.code} order={item.order_no}/>}
      <Link className="button sm" href="/items" onClick={onClose}>Open Warehouse Items →</Link>
      {reportHref&&<Link className="button sm" href={reportHref} onClick={onClose}>{itemLocale==="zh-CN"?"本单已发布的报告":"Published reports for this order"} →</Link>}
      {exitOrder&&item.code&&!disp&&["received","stored"].includes(item.custody_state)&&item.inspection_stage!=="inspected"&&
        <Link className="button sm" href={`/orders/${encodeURIComponent(exitOrder)}/send-items?exitItem=${encodeURIComponent(item.code)}#early-exit`}
          onClick={onClose}>{itemLocale==="zh-CN"?"申请报告前退寄":"Request an early return or forwarding"}</Link>}
      {item.order_no&&<Link className="button sm" href={`/orders/${item.order_no}/dispositions`} onClick={onClose}>Order item instructions →</Link>}
    </div>}
  >
    <div className="panel" style={{margin:0}}>
      <div className="row">
        <div><strong className="code">{item.code??"Awaiting assignment"}</strong></div>
        <div className="actions">
          {item.custody_state&&<Tag>{label(item.custody_state)}</Tag>}
          {item.identity_state&&<Tag tone={item.identity_state==="quarantined"?"red":"outline"}>{label(item.identity_state)}</Tag>}
        </div>
      </div>
      <div className="grid cols2" style={{marginTop:12}}>
        <dl className="def"><dt>Warehouse package</dt><dd className="mono">{item.package_code??"—"}</dd></dl>
        <dl className="def"><dt>Inbound tracking</dt><dd>
          {item.inbound_advice_id&&item.inbound_tracking_norm&&onOpenTracking
            ?<CodeButton code={item.inbound_tracking_norm} onClick={()=>{onClose();onOpenTracking({kind:"parcels",id:item.inbound_advice_id,code:item.inbound_tracking_norm});}}/>
            :(item.inbound_tracking_norm?<span className="code">{item.inbound_tracking_norm}</span>:"—")}
        </dd></dl>
        <dl className="def"><dt>Inspection order</dt><dd>{item.order_no?<Link className="code-btn" href={orderHref??`/orders/${item.order_no}`} onClick={onClose}>{item.order_no}</Link>:"Uncommissioned"}</dd></dl>
        <dl className="def"><dt>Inspection status</dt><dd>{itemInspectionLabel(item)}</dd></dl>
        <dl className="def"><dt>Reference sample</dt><dd>{item.reference_sample?`${item.reference_sample.state==="active"?(item.reference_sample.expired?"Expired":"Active"):label(item.reference_sample.state)}${item.reference_sample.in_use?" · In comparison":""}`:"—"}</dd></dl>
        <dl className="def"><dt>Free storage through</dt><dd>{stamp(item.storage_until)}</dd></dl>
        <dl className="def"><dt>Paid storage through</dt><dd>{stamp(item.paid_storage_until)}</dd></dl>
        <dl className="def"><dt>Active instruction</dt><dd>{disp?`${label(disp.action)} (${label(disp.state)})`:"None"}</dd></dl>
        <dl className="def"><dt>Dispatch / Outbound</dt><dd className="actions">
          {item.active_batch_id&&onOpenBatch&&<CodeButton code={`Batch #${String(item.active_batch_id).slice(0,8)}`} onClick={()=>{onClose();onOpenBatch(item.active_batch_id);}}/>}
          {item.outbound_shipment?.id&&<CustomerShipmentLink shipment={item.outbound_shipment} locale={itemLocale} onNavigate={onClose}
            onPreview={onOpenTracking&&((target)=>{onClose();onOpenTracking(target);})}/>}
          {!item.active_batch_id&&!item.outbound_shipment?.id&&"—"}
        </dd></dl>
      </div>
      {item.handling_hold&&<p className="notice">{handlingHoldLabel[item.handling_hold]}</p>}
      {Array.isArray(item.components)&&item.components.length>0&&<p className="small muted" style={{marginTop:10}}>
        <strong>Sub-components:</strong> {item.components.map((c:Row)=>`${c.code}${c.label?` (${c.label})`:""}`).join(", ")}
      </p>}
      {declared.length>0&&<div style={{marginTop:10}}>
        <small className="muted">Declared attributes</small>
        <div className="actions" style={{marginTop:4}}>
          {declared.map(([key,value])=><Tag key={key} tone="outline">{key} · {value}</Tag>)}
        </div>
      </div>}
    </div>
  </ModalDrawer>;
}

function ConfirmedForwarder({amend=false}:{amend?:boolean}) {
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const addresses=useLoad("/me/addresses");
  const books:Row[]=addresses.error||addresses.denied?[]:(addresses.data?.items??[]).filter((a:Row)=>
    a.status==="active"&&a.address_type==="freight_forwarder"&&a.market_scope==="cn_mainland"&&
    a.domestic_deliverable&&a.latest_snapshot_id);
  return <>
    <label>{zh?"已确认的集运仓地址":"Confirmed freight forwarder address"}
      <select name="forwarder_snapshot" required={!amend} defaultValue="">
        <option value="">{amend?(zh?"保留原收件信息":"Keep the original destination"):(zh?"请选择集运仓地址":"Select a forwarder address")}</option>
        {books.map(a=><option key={a.latest_snapshot_id} value={a.id+":"+a.latest_snapshot_id}>{a.nickname} · {a.recipient_name} · {a.phone_masked} · {a.address_summary}</option>)}
      </select>
    </label>
    {addresses.error&&<ErrorBlock error={addresses.error}/>}
    <p className="small">{zh?"按集运仓原文保留姓名和地址内的编号，不要重复填写。":"Keep any identification exactly where the forwarder supplied it. Do not repeat it."}
      {" "}<Link href="/addresses">{zh?"核对或添加地址":"Review or add an address"}</Link></p>
  </>;
}

function CustomerBatchDrawer({
  batchId,onClose,onOpenTracking,onSaved,
}:{
  batchId:string|null;onClose:()=>void;onOpenTracking?:(t:CustomerTrackingTarget)=>void;onSaved?:()=>void;
}) {
  const stamp=useWorkspaceStamp();
  const {locale}=useLocale();
  const {copy}=customerFulfillmentCopy(locale);
  const view=useLoad(batchId?`/dispatch-batches/${batchId}`:null,{clearOnDenied:true});
  const [removeIds,setRemoveIds]=useState<string[]>([]);
  const [amendNotice,setAmendNotice]=useState<string>();
  const [batchItemPage,setBatchItemPage]=useState(1);
  useEffect(()=>{setRemoveIds([]);setAmendNotice(undefined);setBatchItemPage(1);},[batchId]);
  if(!batchId) return null;
  const d=view.data;
  const activeItems:Row[]=(d?.items??[]).filter((i:Row)=>!i.released_at);
  const unshippedItems=activeItems.filter((i:Row)=>!i.shipped);
  const hasShipped=(d?.items??[]).some((i:Row)=>Boolean(i.shipped));
  const pickup=typeof d?.pickup_channel==="string" && Boolean(d.pickup_channel);
  const canAmend=Boolean(d&&!pickup&&["draft","confirmed","quoted","paid"].includes(d.state)&&unshippedItems.length>0);
  const dest=d?.destination_snapshot??{};
  const signedShipment=d?.shipments?.find((shipment:Row)=>shipment.pickup_receipt);
  const allBatchItems:Row[]=d?.items??[];
  const BATCH_PER_PAGE=10;
  const batchTotalPages=Math.max(1,Math.ceil(allBatchItems.length/BATCH_PER_PAGE));
  const safeBatchPage=Math.min(batchItemPage,batchTotalPages);
  const batchItemSlice=allBatchItems.slice((safeBatchPage-1)*BATCH_PER_PAGE,safeBatchPage*BATCH_PER_PAGE);
  return <ModalDrawer
    open={Boolean(batchId)}
    wide
    onClose={onClose}
    title={`${copy("发运批次","Dispatch Batch")} · #${batchId.slice(0,8)}`}
    subtitle={copy("查看本批次的实物、报价和仓库交接记录。","Review batch items, quotes and warehouse handovers.")}
    footer={<div className="actions">
      <Link className="button sm" href="/account/billing" onClick={onClose}>Open Billing &amp; Quotes →</Link>
      <Link className="button sm" href="/items" onClick={onClose}>Open Warehouse Items →</Link>
    </div>}
  >
    {view.error&&<><ErrorBlock error={view.error}/><button type="button" onClick={view.reload}>Retry batch details</button></>}
    {!d&&!view.error&&<p role="status">Loading dispatch batch details…</p>}
    {d&&<>
      <div className="panel" style={{margin:0}}>
        <div className="row">
          <div><strong>{signedShipment?shipmentPresentation(signedShipment,locale).method:pickup?copy("预约取件","Scheduled pickup"):label(d.action)}</strong> <span className="code">#{d.id.slice(0,8)}</span></div>
          <Tag>{label(d.state)}</Tag>
        </div>
        {!signedShipment&&!pickup&&<p className="small muted" style={{marginTop:8}}>
          <strong>{copy("目的地","Destination")}:</strong> {dest.recipient??"—"} · {dest.phone??"—"} · {dest.address??"—"}{dest.member_code?` · ${copy("会员号","Member")} ${dest.member_code}`:""}
        </p>}
        {pickup&&!["completed","cancelled","superseded"].includes(d.state)&&<p className="small">
          {copy("请从待取件预约管理取件人、授权或取消未取实物。不在这里改寄送地址。",
            "Manage collectors, authorization or cancellation of uncollected items from your pickup bookings, not from the shipping address form.")}
          {" "}<Link href="/shipments" onClick={onClose}>{copy("发运与取件","Shipments and pickup")}</Link>
        </p>}
        {!pickup&&d.state==="draft"&&<Action primary run={async()=>{
          await request(`/dispatch-batches/${d.id}/confirm`,"POST",{revision:d.revision});
          view.reload();onSaved?.();
        }}>Confirm batch for warehouse quoting</Action>}
      </div>
      <div className="panel" style={{margin:0}}>
        <h3>Items in this batch ({allBatchItems.length})</h3>
        <Table headers={["Item","Order","Status"]} rows={batchItemSlice.map((i:Row)=>[
          <span className="code">{i.code}</span>,
          i.order_no?<Link className="code-btn" href={`/orders/${i.order_no}`} onClick={onClose}>{i.order_no}</Link>:"Uncommissioned",
          i.shipped?<Tag tone="green">{copy("已交接","Handed over")}</Tag>:i.released_at?<Tag tone="outline">{copy("已移出","Removed")}</Tag>:<Tag tone="blue">{label(i.custody_state)}</Tag>,
        ])} empty="No items in this batch."/>
        {batchTotalPages>1&&<div className="actions" style={{marginTop:8}}>
          <button type="button" className="button sm" disabled={safeBatchPage<=1} onClick={()=>setBatchItemPage(p=>Math.max(1,p-1))}>Previous</button>
          <span className="small muted">Page {safeBatchPage} of {batchTotalPages}</span>
          <button type="button" className="button sm" disabled={safeBatchPage>=batchTotalPages} onClick={()=>setBatchItemPage(p=>Math.min(batchTotalPages,p+1))}>Next</button>
        </div>}
      </div>
      {(d.quotes??[]).length>0&&<div className="panel" style={{margin:0}}>
        <h3>Shipping quotes</h3>
        <Table headers={["Version","Amount","Expires","Status"]} rows={(d.quotes??[]).map((q:Row)=>[
          `v${q.revision}`,usd(q.amount_cents),stamp(q.expires_at),
          q.applied_payment_id?<Tag tone="green">Paid</Tag>:q.voided_at?<Tag tone="outline">Superseded</Tag>:q.accepted_at?<Tag tone="blue">Accepted</Tag>:<Tag>Open</Tag>,
        ])}/>
      </div>}
      {(d.shipments??[]).length>0&&<div className="panel" style={{margin:0}}>
        <h3>{copy("发出包裹","Outbound parcels")}</h3>
        <Table headers={locale==="zh-CN"?["签收记录或运单","承运商","重量","仓库交接时间"]:["Receipt or waybill","Carrier","Weight","Warehouse handover"]} rows={(d.shipments??[]).map((s:Row)=>{
          const view=shipmentPresentation(s,locale);
          return [
            <CustomerShipmentLink shipment={s} locale={locale} onNavigate={onClose} withMethod={false}
              onPreview={onOpenTracking&&((target)=>{onClose();onOpenTracking(target);})}/>,
            view.onsite?"—":s.carrier_code??"—",
            s.weight_g?`${s.weight_g} g`:"—",
            stamp(view.handedAt),
          ];
        })}/>
      </div>}
      {canAmend&&<details className="card">
        <summary>Amend destination or remove unshipped items before carrier handover</summary>
        <p className="small muted">Changes expire unaccepted quotes so the warehouse can re-weigh and re-quote. If already paid, a finance reconciliation case is opened automatically.</p>
        <Form label="Save batch amendment" run={async f=>{
          const [book,snapshot]=(!hasShipped&&d.action==="to_forwarder"?text(f,"forwarder_snapshot"):"").split(":");
          const nextDest=!hasShipped&&d.action!=="to_forwarder"?{
            recipient:text(f,"recipient"),
            phone:text(f,"phone"),
            address:text(f,"address"),
          }:undefined;
          if(snapshot&&!checked(f,"confirm_forwarder"))throw new Error("Confirm that the forwarder accepts third-party shipments.");
          const res=await request(`/dispatch-batches/${d.id}/amend`,"POST",{
            revision:d.revision,
            ...(snapshot?{address_book_id:book,address_snapshot_id:snapshot}:nextDest?{destination:nextDest}:{}),
            ...(removeIds.length?{remove_item_ids:removeIds}:{}),
            reason:text(f,"reason")||"Customer updated dispatch batch before shipment",
          });
          setRemoveIds([]);
          setAmendNotice(res.refund_ticket_no?`Batch updated. Reconciliation case ${res.refund_ticket_no} opened.`:`Batch updated (${label(res.state)}).`);
          view.reload();onSaved?.();
        }}>
          {!hasShipped&&d.action==="to_forwarder"&&<>
            <ConfirmedForwarder amend/>
            <label className="check"><input type="checkbox" name="confirm_forwarder"/>I checked the replacement address and confirmed the forwarder accepts third-party shipments.</label>
          </>}
          {!hasShipped&&d.action!=="to_forwarder"&&<>
            <Field name="recipient" label="Recipient" value={dest.recipient??""}/>
            <Field name="phone" label="Destination phone" value={dest.phone??""}/>
            <label>Shipping address<textarea name="address" defaultValue={dest.address??""} required/></label>
          </>}
          {unshippedItems.length>0&&<div>
            <small className="muted">Optional: select unshipped items to remove from this batch</small>
            <div className="role-grid" style={{marginTop:6}}>
              {unshippedItems.map((i:Row)=><label key={i.item_id} className={"role-chip"+(removeIds.includes(i.item_id)?" on":"")}>
                <input type="checkbox" checked={removeIds.includes(i.item_id)} onChange={e=>setRemoveIds(xs=>e.target.checked?[...xs,i.item_id]:xs.filter(x=>x!==i.item_id))}/>
                <span><strong className="code">{i.code}</strong> <small>Remove from batch</small></span>
              </label>)}
            </div>
          </div>}
          <Field name="reason" label="Reason for change" value="Updated shipping details before dispatch"/>
        </Form>
        {amendNotice&&<p className="notice" role="status">{amendNotice}</p>}
      </details>}
    </>}
  </ModalDrawer>;
}

function ParcelResponse({parcel,order,reload,disabled}:{parcel:Row;order:Row;reload:()=>void;disabled:boolean}) {
  const {locale}=useLocale();
  const copy=(en:string,cn:string)=>locale==="zh-CN"?cn:en;
  const [pending,setPending]=useState(false);
  const [receipt,setReceipt]=useState<Row>();
  const record=parcel.discrepancy_case??receipt;
  const issue=parcel.discrepancy_kind==="damaged_outer"?copy("Damaged outer carton","外箱破损"):
    parcel.discrepancy_kind==="shortage"?copy("Fewer items received","实收数量不足"):
    parcel.discrepancy_kind==="overage"?copy("Extra items received","实收数量超出"):null;
  const choices=[
    ["proceed_with_received","Request inspection of received items","申请先检已收实物","proceed"],
    ["wait_remaining","Request a wait for remaining items","申请等其余货到齐","wait"],
    ["replace_or_dispute","Request replacement or review","申请换样或复核","case"],
  ] as const;
  const choice=choices.find(([key])=>key===record?.discrepancy_resolution);
  return <div className="card flat discrepancy-action-panel" data-testid="order-discrepancy-action-card"
    id={"parcel-discrepancy-"+parcel.id} style={{marginBottom:12,scrollMarginTop:88}}>
    <strong>{copy("Intake discrepancy","收货异常")} · {parcel.package_code} · {parcel.tracking_norm}</strong>
    <p>{copy("Logged for this order","本单登记件数")}：{parcel.logged_item_count}
      {parcel.outer_condition&&parcel.outer_condition!=="intact"&&<> · {copy("Outer carton","外箱")}：{locale==="zh-CN"?({torn:"撕裂",wet:"受潮",crushed:"挤压变形"} as Record<string,string>)[parcel.outer_condition]??label(parcel.outer_condition):label(parcel.outer_condition)}</>}</p>
    {record?<div className="line-note" role="status" data-testid="discrepancy-recorded-resolution">
      {choice?copy("Request recorded: ","已登记请求：")+copy(choice[1],choice[2]):copy("Review case","核查工单")} · {" "}
      <Link className="code-btn" href={"/support/cases/"+record.id}>{record.public_no}</Link> · {locale==="zh-CN"?({open:"待处理",waiting_internal:"等待内部处理",waiting_customer:"待您回复",closed:"已关闭",resolved:"已解决"} as Record<string,string>)[record.state]??label(record.state):label(record.state)}
    </div>:parcel.discrepancy_response_due&&<>
      <p role="status">{issue??copy("Refresh this order before responding.","请刷新订单后再处理。")}</p>
      <p className="small">{copy("This sends a request to support for this parcel only. It does not change your inspection scope, fees or deadline.",
        "仅就此包裹向客服提交请求，不会直接改变质检范围、费用或时限。")}</p>
      <div className="actions">{choices.map(([resolution,en,cn,test])=><span key={resolution} data-testid={"discrepancy-action-"+test}>
        <Action idempotent sm disabled={pending||disabled||!issue} run={async key=>{
          setPending(true);
          try {
            const saved=await request("/me/cases","POST",{
              order_id:order.id,parcel_id:parcel.id,category:"receipt_mismatch",
              subject:`${order.public_no} · ${parcel.package_code}: ${issue}`,
              message:`${en} for parcel ${parcel.package_code}, tracking ${parcel.tracking_norm}. Please review before changing scope or timing.`,
              discrepancy_resolution:resolution,discrepancy_kind:parcel.discrepancy_kind,
            },key);
            setReceipt({...saved,discrepancy_resolution:resolution});
          } catch(error) {
            if(error instanceof RequestError&&error.code==="SUPPORT_CONTEXT_MISMATCH")
              throw new Error(copy("This parcel changed. Review the latest discrepancy before replying.","包裹状态已变更，请查看最新异常再回复。"));
            throw error;
          } finally {setPending(false);reload();}
        }}>{copy(en,cn)}</Action>
      </span>)}</div>
    </>}
  </div>;
}

export function OrderView({number,section,demo=false}:{number:string;section?:OrderSection;demo?:boolean}) {
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const copy=(chinese:string,english:string)=>zh?chinese:english;
  const handlingSection=section==="dispositions"||section==="storage";
  const orderStateLabel=(state:string)=>{
    if(handlingSection&&zh) {
      if(state==="action_pending") return "待处置";
      if(state==="on_hold") return "已暂停";
      if(state==="cancelled") return "已取消";
    }
    const key="state."+state;
    const translated=t(locale,key);
    return translated===key?label(state):translated;
  };
  const stamp=useWorkspaceStamp();
  const search=useSearchParams();
  const orderFilters=customerOrderQuery(fromOrders(search));
  const returnedFromCheckout=search.get("checkout")==="returned";
  const reportReview=search.getAll("disposition").length===1&&search.get("disposition")==="reinspect";
  const lookup=useLoad("/orders/by-number/"+number);
  const id=lookup.data?.id;
  const orderNo=lookup.data?.public_no??number;
  const links=customerLinks(orderNo,orderFilters);
  const detail=useLoad(id?"/orders/"+id:null);
  const closureSummary=useLoad(id&&!section?"/orders/"+id+"/closure-summary":null);
  const payment=useLoad(id&&(!section||section==="payment")?"/orders/"+id+"/payment":null);
  const paymentContext=useLoad(id&&(!section||section==="payment")?"/orders/"+id+"/payment-context":null);
  const receiving=useLoad(section==="parcels"?"/me/receiving-address":null);
  const carriers=useLoad(section==="parcels"?"/carriers":null);
  const desk=useLoad(section==="parcels"?"/me/desk":null);
  const base="/orders/"+orderNo;
  const zhSections:Record<OrderSection,string>={payment:"付款","send-items":"寄送样品",parcels:"包裹",dispositions:"处置指令",storage:"保管","after-sales":"售后服务"};
  const sectionLinks:[string,string][]=[[links.detail,copy("概况","Overview")],
    ...Object.entries(orderSections).map(([key,title]):[string,string]=>[links.onOrder(base+"/"+key),zh?zhSections[key as OrderSection]:title])];
  const [checkoutNotice,setCheckoutNotice]=useState<{text:string;error?:boolean;expired?:boolean}>();
  const [renewPriceConfirm,setRenewPriceConfirm]=useState(false);
  const [renewNotice,setRenewNotice]=useState("");
  const [openedCase,setOpenedCase]=useState<string>();
  const [instructionCase,setInstructionCase]=useState<Row>();
  const [unitSearch,setUnitSearch]=useState("");
  const [unitFilter,setUnitFilter]=useState<"all"|"identified"|"pending"|"discrepancy">("all");
  const [unitPage,setUnitPage]=useState(1);
  const [draftPage,setDraftPage]=useState(1);
  const [trackTarget,setTrackTarget]=useState<CustomerTrackingTarget|null>(null);
  const [itemTarget,setItemTarget]=useState<Row|null>(null);
  const [batchTarget,setBatchTarget]=useState<string|null>(null);
  const o=lookup.denied||detail.denied?undefined:detail.data;
  const published=o?.business_report_state==="partial"?copy("部分报告已发布","Partial report ready"):
    o?.business_report_state==="published"?copy("已发布报告","Published reports"):null;
  const reportHref=published?links.businessReports:o?.report_version?links.legacyReport:undefined;
  const manualRenewal=o?.manual_quote_renewable;
  const paymentState=payment.data?.previous_checkout_expired?"reconciliation":payment.data?.state;
  const scopePayment=o?.scope_payment;
  const scopePaymentHref=scopePayment?inspectionScopePath(number,scopePayment.id):undefined;
  const refreshPayment=()=>{detail.reload();payment.reload();paymentContext.reload();};
  useEffect(()=>{
    const target=location.hash.slice(1);
    if(o?.id&&(target==="manual-quote-request"||target==="inspection-quote"||
      o.parcels?.some((p:Row)=>target==="parcel-discrepancy-"+p.id))) document.getElementById(target)?.scrollIntoView({block:"start"});
  },[o?.id]);
  useEffect(()=>{
    if(paymentState!=="open"||!payment.data?.charge?.expires_at) return;
    const remaining=Date.parse(payment.data.charge.expires_at)-Date.now();
    if(!Number.isFinite(remaining)||remaining<=0) return;
    const timer=setTimeout(()=>{payment.reload();detail.reload();},Math.min(remaining,2_147_483_647));
    return ()=>clearTimeout(timer);
  },[paymentState,payment.data?.charge?.expires_at,payment.reload,detail.reload]);
  useEffect(()=>{
    if(paymentState!=="processing"&&!((returnedFromCheckout||checkoutNotice&&!checkoutNotice.error)&&o?.state==="awaiting_payment"))return;
    const timer=setInterval(()=>{detail.reload();payment.reload();},15000);
    return ()=>clearInterval(timer);
  },[paymentState,returnedFromCheckout,checkoutNotice,o?.state,detail.reload,payment.reload]);
  async function continuePayment(chargeId:string,quoteRevision:number) {
    setCheckoutNotice(undefined);
    try {
      const result=await request("/charges/"+chargeId+"/checkout","POST",{quote_revision:quoteRevision});
      if(result.checkout_url) location.assign(result.checkout_url);
      else if(result.state==="processing") setCheckoutNotice({text:"Payment is processing. Refresh this order for the confirmed status."});
    } catch(error) {
      const fallback=copy("无法打开付款页，请重试。","Checkout could not start. Try again.");
      setCheckoutNotice({text:error instanceof RequestError?localizeErrorCode(error.code,locale,zh?fallback:error.message):fallback,error:true,
        expired:error instanceof RequestError&&error.code==="QUOTE_EXPIRED"});
    } finally {
      refreshPayment();
    }
  }
  const unlinkedAdvices:Row[]=(desk.data?.advices??[]).filter((a:Row)=>!(a.order_numbers??[]).includes(number));
  const reconSummary=o?.expected_lines_summary;
  const hasOutstandingSamples=Number(reconSummary?.outstanding_units_total??0)>0;
  const allSamplesReceipt=!hasOutstandingSamples && o?.samples_ready_confirmed_at;
  const orderTasks:Row[]=Array.isArray(o?.tasks)?o.tasks:[];
  const tasksSummary=o?.tasks_summary;
  const rawUnits:Row[]=Array.isArray(o?.items)?o.items:[];
  const unitByCode=new Map<string,Row|null>();
  for(const unit of rawUnits) if(unit.item_id&&unit.code)
    unitByCode.set(unit.code,unitByCode.has(unit.code)?null:unit);
  function physicalUnit(code:string) {
    const unit=unitByCode.get(code);
    return unit?<CodeButton key={code} code={code} onClick={()=>setItemTarget({...unit,order_no:number,order_state:o?.state})}/>
      :<span className="mono" key={code}>{code}</span>;
  }
  function sampleCodes(codes:string[]) {
    return <div className="actions">{codes.slice(0,4).map(physicalUnit)}
      {codes.length>4&&<details><summary>{copy(`另有 ${codes.length-4} 件`,`${codes.length-4} more`)}</summary>
        <div className="actions">{codes.slice(4).map(physicalUnit)}</div></details>}</div>;
  }
  const uSearch=unitSearch.trim().toLowerCase();
  const filteredUnits=rawUnits.filter((it:Row)=>{
    if(unitFilter==="identified" && !it.item_id) return false;
    if(unitFilter==="pending" && Boolean(it.item_id)) return false;
    if(unitFilter==="discrepancy" && !["quarantined","mismatch"].includes(String(it.identity_state??""))) return false;
    if(!uSearch) return true;
    return [it.code,it.package_code,it.title?.en,it.position,it.declared_fields?.sku_code,it.declared_fields?.name].some(v=>String(v??"").toLowerCase().includes(uSearch));
  });
  const UNIT_PER_PAGE=15;
  const unitTotalPages=Math.max(1,Math.ceil(filteredUnits.length/UNIT_PER_PAGE));
  const safeUnitPage=Math.min(unitPage,unitTotalPages);
  const unitSlice=filteredUnits.slice((safeUnitPage-1)*UNIT_PER_PAGE,safeUnitPage*UNIT_PER_PAGE);

  return <><div className="page-head row"><div><Link href={links.list}>{copy("返回质检委托", "← Inspection orders")}</Link><h1 className="order-number">{number}</h1></div>
    <div className="actions">
      {o?.state==="draft"&&<Link className="button sm" href={"/orders/new?draft="+encodeURIComponent(number)}>{copy("带入购物车核对", "Review in cart →")}</Link>}
      {o&&!section&&o.paid_at&&!o.report_published_at&&
        <Link className="button sm" href={links.onOrder(base+"/send-items")+"#early-exit"}>
          {copy("申请报告前退寄","Request an early return or forwarding")}</Link>}
      {o&&!section&&<ContactSupport kind="order" reference={number}/>}
      {o&&<Tag>{orderStateLabel(o.state)}</Tag>}
    </div>
  </div>
    {(lookup.error||detail.error)&&<><ErrorBlock error={handlingSection?(lookup.denied||detail.denied?copy("订单不存在或无权查看。","Order not found or access denied."):copy("未能加载订单，请重试。","The order could not be loaded. Try again.")):lookup.error||detail.error}/>
      <button type="button" onClick={()=>{lookup.reload();detail.reload();}}>{copy("重新载入订单", "Retry order")}</button></>}
    {!o&&!lookup.error&&!detail.error&&<p role="status">{copy("正在载入质检委托…", "Loading inspection order…")}</p>}
    {o&&<>
      <Tabs path={section?links.onOrder(base+"/"+section):links.detail} links={sectionLinks}/>
      {!section&&reportReview&&<OrderReportReview key={o.id} orderId={o.id}/>}
      {o.state==="on_hold"&&<div className="notice" role="status"><strong>{handlingSection?copy("本单已暂停","This order is currently on hold"):"This order is currently on hold"}</strong>{o.hold_reason?`: ${o.hold_reason}`:""}{handlingSection&&zh?"。":"."}{paymentState==="paid"?" Your payment is recorded and will be applied when the hold is lifted.":""}</div>}
      {section==="send-items"&&id&&<CustomerSendItemsPanel orderId={id} orderPublicNo={number} focusCode={search.get("exitItem")??undefined} onUpdated={()=>{detail.reload();desk.reload();}}/>}
      {section==="parcels"&&parcelLinkStates.includes(o.state)&&<>
        {desk.error&&<><ErrorBlock error={desk.error}/><button type="button" onClick={desk.reload}>Retry registered parcels</button></>}
        {!desk.data&&!desk.error&&<p role="status">Loading registered parcels…</p>}
        {unlinkedAdvices.length>0&&<Panel title="Link an already-registered parcel" subtitle="Registered a tracking number earlier? Link it to this order in one click.">
          <Form label="Link selected parcel to order" run={async f=>{
            await request(`/me/parcels/${text(f,"advice_id")}/link-order`,"POST",{order_id:o.id});
            detail.reload();desk.reload();
          }}>
            <Select name="advice_id" label="Registered inbound tracking" choices={unlinkedAdvices.map((a:Row)=>({
              id:a.id,
              label:`${a.tracking_norm} (${label(a.warehouse_state??a.transport_state??"registered")})`,
            }))}/>
          </Form>
        </Panel>}
        <Panel title="Register new seller tracking for this order">
          {receiving.error||carriers.error?<><ErrorBlock error={receiving.error||carriers.error}/>
            <button type="button" onClick={()=>{receiving.reload();carriers.reload();}}>Retry parcel registration</button></>:
            !receiving.data||!carriers.data?<p role="status">Loading parcel registration…</p>:<>
              {Array.isArray(o.unregistered_waybills)&&o.unregistered_waybills.length>0&&receiving.data?.warehouse_address?.id&&(
                <div className="notice" style={{marginBottom:12}}>
                  <div className="row between flexwrap" style={{gap:8}}>
                    <span>
                      <strong>{o.unregistered_waybills.length} pre-declared waybill(s) awaiting parcel registration:</strong>{" "}
                      <span className="mono">{o.unregistered_waybills.map((w:Row)=>`${w.tracking_no} (${w.item_count>0?w.item_count:"Contents unknown"})`).join(", ")}</span>
                    </span>
                    <Action primary run={async()=>{
                      const addrId=receiving.data?.warehouse_address?.id;
                      if(!addrId) throw new Error("Warehouse address unavailable.");
                      const plannedList:Row[]=o.expected_lines_summary?.planned_parcels??[];
                      const breakdownList:Row[]=o.expected_lines_summary?.lines_breakdown??[];
                      for(const wb of o.unregistered_waybills) {
                        const match=plannedList.find((p:Row)=>String(p.tracking_no??"").toUpperCase()===String(wb.tracking_no).toUpperCase())
                          ??breakdownList.find((b:Row)=>String(b.tracking_no??"").toUpperCase()===String(wb.tracking_no).toUpperCase());
                      const rawCarrier=match?.carrier_code?String(match.carrier_code).trim().toLowerCase():undefined;
                      const carrierCode=rawCarrier&&rawCarrier!=="other"?rawCarrier:undefined;
                      await request("/me/parcels","POST",{
                        address_id:addrId,
                        tracking_no:wb.tracking_no,
                        ...(carrierCode?{carrier_code:carrierCode}:{}),
                        order_ids:[o.id],
                      });
                      }
                      detail.reload();desk.reload();
                    }}>Register all declared waybills ({o.unregistered_waybills.length})</Action>
                  </div>
                </div>
              )}
              <InboundParcelForm address={receiving.data.warehouse_address} carriers={carriers.data.carriers} orderId={o.id}
                pendingWaybills={o.unregistered_waybills} onSave={()=>{detail.reload();desk.reload();}}/>
            </>}
        </Panel>
      </>}
      {section==="parcels"&&!parcelLinkStates.includes(o.state)&&o.late_sample_registration&&<Panel title="Register a late comparison sample"
        subtitle="Enter the late seller tracking number so the warehouse can check the parcel against this order.">
        {receiving.error||carriers.error?<ErrorBlock error={receiving.error||carriers.error}/>:
          !receiving.data||!carriers.data?<p role="status">Loading parcel registration…</p>:
            <InboundParcelForm address={receiving.data.warehouse_address} carriers={carriers.data.carriers} orderId={o.id} lateComparison
              onSave={()=>{detail.reload();desk.reload();}}/>}
      </Panel>}
      {section==="storage"&&<OrderOrdinaryStoragePanel orderNo={number}/>}
      {(section==="dispositions"||section==="storage")&&<OrderHandling
        order={o}
        storage={section==="storage"}
        onSave={detail.reload}
        onOpenTracking={setTrackTarget}
        onOpenItem={setItemTarget}
        onOpenBatch={setBatchTarget}
      />}
      {!section&&scopePaymentHref&&<div className="order-next">
        <div><strong>{copy("下一步", "Next Step")}</strong><p>{scopePayment.state==="processing"?"We're waiting for confirmation of your supplemental payment.":
          scopePayment.state==="expired"?"Renew the supplemental quote for your accepted scope change.":"Complete the supplemental payment before the scope change takes effect."}</p></div>
        <div className="actions"><Link className="button primary sm" href={scopePaymentHref}>Review scope charge</Link></div>
      </div>}
      {!section&&!scopePayment&&orderNext[o.state]&&<div className="order-next"><div><strong>{copy("下一步", "Next Step")}</strong><p>
        {o.state==="awaiting_samples"
          ? copy("请将样品寄往仓库，运单可稍后补充。","Send the samples to the warehouse. You can add tracking later.")
          : o.state==="queued" ? copy("已有批次排队待检，请查看本单收货与核身进度。",orderNext.queued)
          : o.state==="awaiting_payment" ? copy("查看报价与付款状态，或继续付款。",orderNext[o.state]) : orderNext[o.state]}
      </p></div>
        <div className="actions">
          {o.state==="awaiting_payment"&&<Link className="button primary sm" href={links.onOrder(base+"/payment")}>{copy("查看付款", "Review payment")}</Link>}
          {o.state==="draft"&&<Link className="button primary sm" href={"/orders/new?draft="+encodeURIComponent(number)}>{copy("带入购物车核对","Review in cart")}</Link>}
          {(o.state==="awaiting_samples"||(hasOutstandingSamples&&["queued","inspecting"].includes(o.state)))&&<>
            <Link className="button primary sm" href={links.onOrder(base+"/send-items")}>{copy("寄送样品", "Send Your Items")}</Link>
            <Link className="button sm" href={links.onOrder(base+"/parcels")}>{copy("跟踪入仓包裹", "Track inbound parcels")}</Link>
          </>}
          {["report_ready","action_pending","cancelled"].includes(o.state)&&<Link className="button primary sm" href={links.onOrder(base+"/dispositions")}>Open item instructions</Link>}
        </div>
      </div>}

      {/* LAYER 1: Order Overall Progress & Timeline */}
      {!section&&<>
        <div className="metric-strip" aria-label="Order progress summary">
          {scopePaymentHref?<Link className="metric" href={scopePaymentHref}><span>Supplemental payment</span><strong>{scopePaymentLabels[scopePayment.state]}</strong><small>{usd(scopePayment.amount_cents)}</small></Link>:
            <Link className="metric" href={links.onOrder(base+"/payment")}><span>1. Payment</span><strong>{paymentState?label(paymentState):label(o.state)}</strong><small>{payment.data?.charge?usd(payment.data.charge.amount_cents):"Inspection fee"}</small></Link>}
          <Link className="metric" href={links.onOrder(base+"/parcels")}><span>2. Arrival &amp; Logging</span><strong>{reconSummary?.logged_units_total??o.parcels.filter((p:Row)=>p.warehouse_state).length} logged</strong><small>{o.parcels.filter((p:Row)=>p.warehouse_state).length} of {o.parcels.length} parcel(s) checked in</small></Link>
          <Link className="metric" href={links.onOrder(base+"/dispositions")}><span>3. Identification</span><strong>{reconSummary?.identified_units_total??o.items.filter((i:Row)=>i.item_id).length} / {reconSummary?.expected_units_total??o.items.length}</strong><small>{(reconSummary?.unidentified_units_total??0)>0?`${reconSummary.unidentified_units_total} awaiting SKU scan`:"Identified vs commissioned"}</small></Link>
          <Link className="metric" href={reportHref??links.detail}><span>4. Report &amp; Handling</span><strong>{published??(o.report_version?`v${o.report_version} Ready`:"Pending")}</strong><small>{published?copy("查看本单已发布报告","View published reports for this order"):o.report_version?"Report published · choose handling":o.sla_due_at?`SLA target ${stamp(o.sla_due_at)}`:"Starts once samples identified"}</small></Link>
        </div>
        <Panel title="1. Order progress &amp; timeline">
          <div className="actions" style={{marginBottom:10,flexWrap:"wrap"}}>
            <Tag tone={o.paid_at?"green":"yellow"}>Payment: {o.paid_at?"Confirmed":label(paymentState??o.state)}</Tag>
            <Tag tone={(reconSummary?.logged_units_total??0)>0?"blue":"gray"}>Warehouse Arrival: {reconSummary?.logged_units_total??0}/{reconSummary?.expected_units_total??o.items.length} logged</Tag>
            <Tag tone={(reconSummary?.identified_units_total??0)>=(reconSummary?.expected_units_total??1)&&reconSummary?.expected_units_total>0?"green":(reconSummary?.unidentified_units_total??0)>0?"yellow":"gray"}>
              SKU Identification: {reconSummary?.identified_units_total??0}/{reconSummary?.expected_units_total??o.items.length}
            </Tag>
            <Tag tone={tasksSummary?.completed>0&&tasksSummary?.completed===tasksSummary?.total?"green":tasksSummary?.in_progress>0?"blue":"gray"}>
              Inspection: {tasksSummary?.completed??reconSummary?.inspected_units_total??0}/{tasksSummary?.total??reconSummary?.expected_units_total??0} task(s)
            </Tag>
            <Tag tone={published||o.report_version?"green":"gray"}>Report: {published??(o.report_version?`v${o.report_version}`:"Pending")}</Tag>
            <Tag tone={o.closed_at?"green":["report_ready","action_pending"].includes(o.state)?"yellow":"gray"}>
              Next: {o.closed_at?"Closed":["report_ready","action_pending"].includes(o.state)?"Disposition instructions":"Follow milestones"}
            </Tag>
          </div>
          <ol className="timeline">
            <li>Order created <small>{stamp(o.created_at)}</small></li>
            {o.paid_at&&<li>Payment confirmed <small>{stamp(o.paid_at)}</small></li>}
            {allSamplesReceipt&&<li>{copy("全部委托样件首次完成核身", "All commissioned samples first verified")} <small>{stamp(allSamplesReceipt)}</small></li>}
            {o.report_published_at&&<li>{reportHref?<Link href={reportHref}>Report published</Link>:"Report published"} <small>{stamp(o.report_published_at)}</small></li>}
            {o.closed_at&&<li>Order closed <small>{stamp(o.closed_at)}</small></li>}
          </ol>
          {closureSummary.data&&(
            <div style={{marginTop:10}}>
              <div className="actions" style={{flexWrap:"wrap"}}>
                <Tag tone={closureSummary.data.eligible?"green":"yellow"}>
                  Closure Status: {o.state==="closed"?closureSummary.data.closure_mode:closureSummary.data.eligible?"Ready for Closure":"Ongoing Obligations"}
                </Tag>
                {(closureSummary.data.ongoing_obligations?.active_golden_benchmarks??[]).map((g:Row)=>(
                  <Tag key={g.benchmark_id} tone="blue">Independent Golden Sample: {g.benchmark_code} ({g.state})</Tag>
                ))}
                {(closureSummary.data.ongoing_obligations?.active_shipments??[]).map((s:Row)=>(
                  <Tag key={s.id} tone="blue">Shipment in transit: {s.carrier_code??"carrier"} {s.tracking_norm??""}</Tag>
                ))}
                {(closureSummary.data.post_closure_events??[]).filter((e:Row)=>e.status!=="resolved").map((e:Row)=>(
                  <Tag key={e.id} tone="red">Post-closure follow-up: {e.event_kind} ({e.reopened_scope})</Tag>
                ))}
              </div>
              {!closureSummary.data.eligible&&(closureSummary.data.blockers??[]).length>0&&(
                <p className="small muted" style={{marginTop:6}}>
                  Remaining before closure: {(closureSummary.data.blockers??[]).map((b:Row)=>b.message).join(" · ")}
                </p>
              )}
            </div>
          )}
          {o.sla_due_at&&["queued","inspecting","qa_review"].includes(o.state)&&<p className="small muted">Estimated report by {stamp(o.sla_due_at)}.</p>}
        </Panel>
      </>}

      {(section==="payment"||!section&&o.state==="awaiting_payment")&&<Panel title={copy("质检付款", "Inspection payment")}>
        {payment.error?<><ErrorBlock error={payment.error}/><button type="button" onClick={payment.reload}>{copy("重新载入付款状态", "Retry payment status")}</button></>:!payment.data?<p role="status">{copy("正在载入付款金额…", "Loading the current charge…")}</p>:<>
          {payment.data.charge&&<p><strong>{formatCurrencyFact(payment.data.charge.amount_cents,"USD",locale)}</strong> · {copy("报价版本", "Quote")} {payment.data.charge.quote_revision}</p>}
          {paymentState==="open"&&<p className="small muted">{copy("报价有效期至", "Valid until")} {stamp(payment.data.charge?.expires_at)}.<br/>
            <QuoteCountdown expiresAt={payment.data.charge?.expires_at}/></p>}
          {(paymentState==="open"||paymentState==="reconciliation"||paymentState==="processing")&&!checkoutNotice?.expired&&payment.data?.charge&&(
            <CustomerMultiChannelPaymentPanel
              chargeId={payment.data.charge.id}
              quoteRevision={payment.data.charge.quote_revision}
              amountCents={payment.data.charge.amount_cents}
              demo={demo}
              paymentLocked={paymentState==="processing"}
              onStripePay={continuePayment}
              onUpdated={refreshPayment}
            />
          )}
          {paymentState==="reconciliation"&&!checkoutNotice?.expired&&<p>{copy("报价已过期。获取新报价前，请先核对上一笔付款。", "The quote has expired. Check the previous checkout before requesting a new quote.")}</p>}
          {paymentState==="processing"&&<p role="status">{payment.data.reconciliation_required?
            <>{copy("已收到付款记录，核验通过后安排质检。","Payment was received and needs review before inspection can start.")} <Link href={"/support?order="+encodeURIComponent(number)+"&category=payment_refund"}>{copy("查看客服工单", "View support cases")}</Link>.</>:
            copy("付款处理中，核实到账后会更新订单。", "Payment is processing. We will update the order after confirmation.")}</p>}
          {(paymentState==="expired"||checkoutNotice?.expired)&&<>
            <p>{copy("报价已过期，请查看新报价。", "The quote has expired. Review a new quote for this order.")}</p>
            {renewNotice&&<p className="notice" role="status">{renewNotice}</p>}
            {paymentContext.data?.commercial_snapshot?.source==="structured_manual_quote"?<Link className="button primary sm" href="/quotes">{copy("重新申请人工报价", "Request refreshed manual quote →")}</Link>:paymentContext.data?.order?.commerce_cart_id?<Action primary run={async()=>{
              setRenewNotice("");
              try {
                await request("/orders/"+id+"/payment/renew-cart-quote","POST",{confirm_price_change:renewPriceConfirm});
                setRenewPriceConfirm(false);
                setCheckoutNotice(undefined);
                refreshPayment();
              } catch (e) {
                if (e instanceof RequestError && e.code==="PRICE_CHANGED_RECONFIRM_REQUIRED") {
                  setRenewPriceConfirm(true);
                  setRenewNotice(copy("价格已变更。请确认更新后重新核价。","The price has changed. Confirm the updated price to renew the quote."));
                  return;
                }
                throw e;
              }
            }}>{renewPriceConfirm?copy("确认新价格并续期","Confirm updated price and renew quote"):copy("重新核价并继续付款","Renew quote and continue payment")}</Action>:<Link className="button primary sm" href="/quotes">
              {copy("查看人工报价或联系支持团队", "Review manual quotes or contact support")}
            </Link>}
          </>}
          {returnedFromCheckout&&paymentState==="open"&&<p role="status">{copy("正在等待付款确认。", "Waiting for payment confirmation.")}</p>}
          {paymentState==="paid"&&<div className="actions"><Tag>{copy("已核验到账", "Payment confirmed")}</Tag>
            {o.state==="awaiting_samples"&&<Link className="button primary" href={links.onOrder(base+"/send-items")}>{copy("寄送样品", "Send Your Items & seller tracking")}</Link>}
            {o.state==="awaiting_samples"&&<Link className="button" href={links.onOrder(base+"/parcels")}>{copy("入仓包裹", "Inbound parcels")}</Link>}
            {payment.data?.charge?.id&&paymentContext.data?.attempts?.some((a:Row)=>a.receipt_available)&&<Action run={async()=>{
              const cid=payment.data?.charge?.id;
              if(!cid)return;
              const r=await request(`/charges/${cid}/receipt`);
              if(r.receipt_url) window.open(r.receipt_url,"_blank","noopener,noreferrer");
            }}>{copy("查看 Stripe 收据", "View Stripe receipt")}</Action>}
          </div>}
          {paymentState==="not_due"&&<p>{o.state==="draft"?copy("历史草稿只读，请在购物车核对并提交新委托。","Review the archived draft in your cart to submit new work."):copy("此订单暂无待付款项。","This order has no payable charge.")}</p>}
          {paymentContext.data&&<div className="card flat stack-xs" style={{padding:12,marginTop:10}}>
            <strong>{copy("订单付款明细","Order payment details")}</strong>
            {paymentContext.data.commercial_snapshot?.source==="structured_manual_quote"&&<div className="small">
              <Tag tone="blue">{copy("人工报价","Manual quote")} {paymentContext.data.commercial_snapshot.manual_quote_no} v{paymentContext.data.commercial_snapshot.manual_quote_version}</Tag>{" · "}
              {copy("咨询单","Inquiry")} <span className="code">{paymentContext.data.commercial_snapshot.inquiry_public_no}</span>
            </div>}
            <div className="small muted">
              {paymentContext.data.merchant_binding?.legal_name && <>{copy("收款商户","Merchant")} {paymentContext.data.merchant_binding.legal_name} · </>}
              {copy("报告交付语言", "Report languages")}{" "}
              {(paymentContext.data.report_delivery?.report_locale_set??["en-US"]).map((language:string)=>
                language==="zh-CN"?copy("简体中文","Simplified Chinese"):copy("英文","English")).join(copy("、",", "))}
            </div>
            {paymentContext.data.storage_policy_snapshot&&<div className="small muted">
              {copy(`报告发布后免费保管 ${paymentContext.data.storage_policy_snapshot.free_days??15} 天`,
                `${paymentContext.data.storage_policy_snapshot.free_days??15} days of free storage after report publication`)}
            </div>}
            {Array.isArray(paymentContext.data.allocations)&&paymentContext.data.allocations.length>0&&<ul className="small" style={{margin:0,paddingLeft:18}}>
              {paymentContext.data.allocations.map((al:Row)=><li key={al.id}>
                {al.allocation_kind==="minimum_topup" ? copy("最低消费差额","Minimum order top-up") :
                  al.allocation_kind==="order_fixed_fee" ? copy("受理费","Preparation fee") : copy("质检委托费用","Inspection service")} ·
                {" "}{formatCurrencyFact(al.allocated_cents,al.currency??"USD",locale)}
              </li>)}
            </ul>}
          </div>}
        </>}
        {checkoutNotice&&(checkoutNotice.error?<ErrorBlock error={checkoutNotice.text}/>:<p role="status">{checkoutNotice.text}</p>)}
        <div className="actions"><button type="button" onClick={refreshPayment}>{copy("刷新付款状态", "Refresh payment status")}</button>
          <Link href={payment.data?.charge?billingChargePath(payment.data.charge.id):"/account/billing"}>{copy("查看账单", "Open billing")}</Link></div>
      </Panel>}

      {/* LAYERS 2, 3, 4, 5, 6: Issues/Reconciliation -> SKU Summary -> Parcel Summary -> Tasks Summary -> Individual Units */}
      {!section&&<Panel title="2–6. Intake Reconciliation, SKU Summary, Parcels, Tasks &amp; Individual Units">
      {o.customer_notes&&<div className="line-note" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}><strong>Inspection instructions for this order</strong><p>{o.customer_notes}</p></div>}
      {o.sla_due_at&&<p className="muted small">Inspection SLA target · {stamp(o.sla_due_at)}</p>}
      {!section&&o.parcels.length>0&&<div className="actions" style={{marginBottom:10}}>
        <small className="muted">Linked seller waybills:</small>
        {o.parcels.map((p:Row)=><CodeButton key={p.id} code={p.tracking_norm} title="Preview carrier & warehouse tracking" onClick={()=>setTrackTarget({kind:"parcels",id:p.id,code:p.tracking_norm})}/>)}
      </div>}
      {Array.isArray(o.lines)&&o.lines.some((l:Row)=>l.options?.reference_id||l.attributes?.reference_sample_meta)&&(
        <div className="line-note" data-testid="order-golden-reference-card" style={{marginBottom:12}}>
          {o.lines.filter((l:Row)=>l.options?.reference_id||l.attributes?.reference_sample_meta).map((l:Row,idx:number)=>{
            const meta=l.attributes?.reference_sample_meta;
            return <div key={l.id??idx}>
              <strong>Golden Sample Reference Mapping:</strong>{" "}
              Reference ID <span className="mono">{meta?.reference_id??l.options?.reference_id}</span>
              {meta?.code?<> · Vault Item <strong>{meta.code}</strong></>:""}
              {meta?.seal_code?<> · Seal <span className="mono">{meta.seal_code}</span></>:""}
              {meta?.safe_location_code?<> · Vault <span className="mono">{meta.safe_location_code}</span></>:""}
              {" "}vs <strong>{meta?.candidate_qty??l.quantity} candidate unit{(meta?.candidate_qty??l.quantity)===1?"":"s"}</strong>.
            </div>;
          })}
        </div>
      )}

      {o.expected_lines_summary&&(()=>{
        const s=o.expected_lines_summary;
        const parcelRecs:Row[]=Array.isArray(s.parcel_reconciliation)?s.parcel_reconciliation:[];
        const confirmedShort=Number(s.confirmed_short_units_total??0);
        const unverifiedShort=Number(s.unverified_short_units_total??0);
        const unarrivedUnits=Number(s.unarrived_units_total??0);
        const unidentifiedUnits=Number(s.unidentified_units_total??0);
        const reconStatus=String(s.reconciliation_status??"");
        return <div id="intake-reconciliation" data-testid="order-intake-reconciliation" style={{marginBottom:16}}>
          {/* LAYER 2: Issues / Reconciliation Metrics & Discrepancy Decision */}
          <div className="row between flexwrap" style={{marginBottom:8}}>
            <strong>2. Intake Status &amp; Issues Requiring Input</strong>
            <div className="row flexwrap" style={{gap:6}}>
              <Tag tone="blue">{s.expected_lines_count} SKU group(s)</Tag>
              <Tag tone={reconStatus==="matched"?"green":confirmedShort>0?"red":"yellow"}>
                Logged {s.logged_units_total??s.arrived_units_total}/{s.expected_units_total} · Identified {s.identified_units_total}/{s.expected_units_total} · Inspected {s.inspected_units_total}
              </Tag>
            </div>
          </div>

          <div className="metric-strip" style={{marginBottom:12}}>
            <div className="metric"><span>Expected</span><strong>{s.expected_units_total}</strong><small>{s.expected_lines_count} SKU groups</small></div>
            <div className="metric"><span>Physically Logged</span><strong>{s.logged_units_total??s.arrived_units_total}</strong><small>{s.checked_in_parcels_count??0} parcel(s) checked in</small></div>
            <div className="metric"><span>SKU-Identified</span><strong>{s.identified_units_total}</strong><small>Matched to SKU &amp; size</small></div>
            <div className="metric"><span>Pending SKU Scan</span><strong>{unidentifiedUnits}</strong><small>In warehouse, awaiting bind</small></div>
            <div className="metric">
              <span>{confirmedShort>0?"Confirmed Short":unverifiedShort>0?"Unverified Delta":"Awaiting Arrival"}</span>
              <strong>{confirmedShort>0?confirmedShort:unverifiedShort>0?unverifiedShort:unarrivedUnits}</strong>
              <small>{confirmedShort>0?"Warehouse confirmed missing":unverifiedShort>0?"Parcel vs declared delta":unarrivedUnits>0?"Remaining parcel(s) in transit":"No shortage"}</small>
            </div>
            <div className="metric"><span>Extra / Damaged</span><strong>{(s.extra_units_total??0)+(s.damaged_units_total??0)}</strong><small>{s.extra_units_total??0} extra · {s.damaged_units_total??0} damaged</small></div>
          </div>

          {unidentifiedUnits>0&&(
            <div className="notice" data-testid="unidentified-physical-items-notice" style={{marginBottom:10}}>
              <strong>Physical Items Logged — Pending SKU Identification ({unidentifiedUnits} of {s.logged_units_total} logged unit(s)):</strong> Warehouse staff have physically received and tagged {s.logged_units_total} unit(s). {unidentifiedUnits} unit(s) are awaiting individual SKU/color/size barcode assignment, so per-SKU columns below reflect <em>Pending SKU scan</em> rather than confirmed missing items.
            </div>
          )}

          {o.parcels.filter((p:Row)=>p.discrepancy_response_due||p.discrepancy_case).map((p:Row)=>
            <ParcelResponse key={o.id+":"+p.id+":"+p.package_id+":"+p.discrepancy_kind} parcel={p} order={o} reload={detail.reload}
              disabled={!!detail.error||detail.refreshing}/>)}
          {s.has_intake_discrepancy&&!o.parcels.some((p:Row)=>p.discrepancy_response_due||p.discrepancy_case)&&
            <p className="notice">{copy("收货差异待核。请查阅下方具体实物或联系订单客服。","Intake under review. Check the affected items below or contact support for this order.")}</p>}

          {/* LAYER 3: SKU / Color / Size Summary Reconciliation Table (BEFORE parcels & individual units) */}
          {Array.isArray(s.lines_breakdown)&&s.lines_breakdown.length>0&&(
            <div data-testid="sku-level-reconciliation" style={{marginBottom:14}}>
              <div className="label" style={{marginBottom:6}}>3. SKU / COLOR / SIZE SUMMARY RECONCILIATION ({s.lines_breakdown.length} GROUPS)</div>
              <Table
                headers={["SKU / Product","Color / Size","Supplier & Waybill","Expected","Identified / Logged","Reconciliation Status","Damaged","Sample Codes"]}
                rows={s.lines_breakdown.map((b:Row)=>{
                  const confShort=Number(b.confirmed_short_qty??b.missing_qty??0);
                  const unvShort=Number(b.unverified_short_qty??0);
                  const pendingScan=Number(b.unidentified_pending_qty??0);
                  const awaitQty=Number(b.outstanding_qty??0);
                  return [
                    <div className="cell-stack"><strong>{b.product_name||b.sku_code||"—"}</strong>{b.sku_code&&<small className="mono">{b.sku_code}</small>}</div>,
                    [b.color_declared,b.size_label].filter(Boolean).join(" / ")||"—",
                    <div className="cell-stack"><span>{b.supplier_alias||"—"}</span>{b.tracking_no&&<small className="mono">{b.tracking_no}</small>}</div>,
                    <strong>{b.expected_qty}</strong>,
                    `${b.identified_qty} identified (${b.inspected_qty} inspected)`,
                    confShort>0
                      ?<Tag tone="red">{confShort} confirmed short</Tag>
                      :pendingScan>0
                        ?<Tag tone="yellow">{pendingScan} pending SKU scan</Tag>
                        :unvShort>0
                          ?<Tag tone="yellow">{unvShort} unverified delta</Tag>
                          :awaitQty>0
                            ?<Tag tone="gray">{awaitQty} awaiting arrival</Tag>
                            :<Tag tone="green">Matched (0)</Tag>,
                    b.damaged_qty>0?<Tag tone="red">{b.damaged_qty}</Tag>:"0",
                    Array.isArray(b.linked_item_codes)&&b.linked_item_codes.length>0
                      ?sampleCodes(b.linked_item_codes)
                      :"—",
                  ];
                })}
              />
            </div>
          )}

          {/* LAYER 4: Parcel-by-Parcel Summary */}
          {parcelRecs.length>0&&(
            <div style={{marginBottom:14}} data-testid="parcel-level-reconciliation">
              <div className="label" style={{marginBottom:6}}>4. PARCEL-BY-PARCEL INTAKE SUMMARY ({parcelRecs.length})</div>
              <Table
                headers={["Tracking / Package","Supplier","Expected in Parcel","Logged at Warehouse","Identified / Pending","Outer Condition & Time","Sample Codes"]}
                rows={parcelRecs.map((pr:Row)=>[
                  <div className="cell-stack">
                    <CodeButton code={pr.tracking_norm} onClick={()=>setTrackTarget({kind:"parcels",id:pr.advice_id,code:pr.tracking_norm})}/>
                    {pr.package_code&&<small className="mono">{pr.package_code} · {label(pr.warehouse_state)}</small>}
                  </div>,
                  pr.supplier_alias||"—",
                  pr.contents_unknown?<Tag tone="gray">Contents unknown</Tag>:pr.declared_qty>0?<strong>{pr.declared_qty}</strong>:"Order-level",
                  pr.warehouse_state?<><strong>{pr.logged_item_count}</strong>{pr.confirmed_short_qty>0?<> <Tag tone="red">{pr.confirmed_short_qty} confirmed short</Tag></>:pr.unverified_short_qty>0?<> <Tag tone="yellow">{pr.unverified_short_qty} delta unverified</Tag></>:null}{pr.extra_qty>0&&<> <Tag tone="yellow">+{pr.extra_qty} extra</Tag></>}</>:"Awaiting check-in",
                  pr.warehouse_state?`${pr.identified_item_count} identified · ${pr.unidentified_item_count} pending ID`:"—",
                  pr.received_at?<div className="cell-stack"><span>{pr.outer_condition||"Intact"}</span><small>{stamp(pr.received_at)}</small></div>:"—",
                  Array.isArray(pr.item_codes)&&pr.item_codes.length>0
                    ?sampleCodes(pr.item_codes)
                    :"—",
                ])}
              />
            </div>
          )}

          {/* LAYER 5: Inspection Tasks Summary */}
          {(tasksSummary?.total??orderTasks.length)>0&&(
            <div style={{marginBottom:14}} data-testid="order-tasks-summary">
              <div className="row between flexwrap" style={{marginBottom:6}}>
                <span className="label">5. INSPECTION TASKS SUMMARY</span>
                <div className="actions" style={{gap:6}}>
                  <Tag tone="gray">Total {tasksSummary?.total??orderTasks.length}</Tag>
                  <Tag tone="blue">Ready {tasksSummary?.ready??0}</Tag>
                  <Tag tone="blue">In Progress {tasksSummary?.in_progress??0}</Tag>
                  <Tag tone="yellow">Submitted/QA {tasksSummary?.submitted??0}</Tag>
                  <Tag tone="green">Completed {tasksSummary?.completed??0}</Tag>
                  {(tasksSummary?.returned??0)>0&&<Tag tone="red">Returned {tasksSummary.returned}</Tag>}
                </div>
              </div>
              {orderTasks.length>0&&<details className="card" open={orderTasks.length<=6}>
                <summary>Task assignments by item ({orderTasks.length})</summary>
                <Table
                  headers={["Item Code","Product / Variant","Service","Task Status","Updated"]}
                  rows={orderTasks.map((t:Row)=>[
                    t.item_code?physicalUnit(t.item_code):<span className="muted">Comparison</span>,
                    [t.product_name??t.sku_code,t.color_declared,t.size_label].filter(Boolean).join(" · ")||"—",
                    t.service_title??t.service??"—",
                    <Tag tone={t.state==="APPROVED"||t.state==="COMPLETED"?"green":t.returned?"red":t.state==="SUBMITTED"?"yellow":"blue"}>{label(t.state)}{t.returned?" · Revision":null}</Tag>,
                    stamp(t.updated_at??t.submitted_at),
                  ])}
                />
              </details>}
            </div>
          )}

          {Array.isArray(s.purchase_evidences)&&s.purchase_evidences.length>0&&(
            <div className="row flexwrap" style={{gap:10,marginTop:8,marginBottom:12}}>
              {s.purchase_evidences.map((ev:Row,idx:number)=>(
                <div key={ev.id??idx} className="evidence-chip">
                  {ev.media_id&&<img src={`/api/v1/media/${ev.media_id}`} alt={ev.file_name??"Evidence"} style={{width:36,height:36,objectFit:"cover",borderRadius:6}}/>}
                  <div className="cell-stack">
                    <span className="small"><strong>{ev.file_name??"Purchase record"}</strong></span>
                    <small className="muted">{[ev.supplier_alias,ev.purchase_order_ref].filter(Boolean).join(" · ")||ev.platform_source||"Attached evidence"}</small>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>;
      })()}

      {/* LAYER 6: Individual Physical Units & Draft Declarations (Collapsed by default when >5 units, searchable & paginated 15/page) */}
      {(!["draft","awaiting_payment"].includes(o.state)||rawUnits.some((i:Row)=>i.item_id))&&(
        <details className="card" open={rawUnits.length<=5} data-testid="individual-units-section">
          <summary style={{cursor:"pointer"}}>
            <strong>6. Individual Physical Units &amp; Declarations ({rawUnits.length} commissioned positions · {rawUnits.filter(i=>i.item_id).length} SKU-identified)</strong>
          </summary>
          <div className="row between flexwrap" style={{gap:8,marginBlock:10}}>
            <input className="input" type="search" value={unitSearch} onChange={e=>{setUnitSearch(e.target.value);setUnitPage(1);}} placeholder="Filter item code, SKU, or parcel…" style={{width:280,maxWidth:"100%",height:34,minHeight:34}}/>
            <div className="actions">
              {([["all","All"],["identified","Identified"],["pending","Pending SKU ID"],["discrepancy","Discrepancy"]] as const).map(([fId,fLabel])=>(
                <button key={fId} type="button" className={"button sm"+(unitFilter===fId?" primary":"")} onClick={()=>{setUnitFilter(fId);setUnitPage(1);}}>{fLabel}</button>
              ))}
            </div>
          </div>
          <Table headers={["Service","Position","Warehouse item","Package","Custody / Status"]} rows={unitSlice.map((i:Row)=>[
            i.title.en,
            i.position??i.quantity,
            i.code
              ?<CodeButton code={i.code} onClick={()=>setItemTarget({...i,order_no:number,order_state:o.state})}/>
              :<span className="muted">{(reconSummary?.unidentified_units_total??0)>0?"Pending SKU assignment":"Awaiting parcel arrival"}</span>,
            i.package_code?<div className="cell-stack"><span className="code">{i.package_code}</span>
              {i.inbound_advice_id&&i.inbound_tracking_norm&&<Link className="code-btn" href={links.parcel(i.inbound_advice_id)}>{i.inbound_tracking_norm}</Link>}
            </div>:"—",
            i.custody_state?label(i.custody_state):"—",
          ])} empty="No physical unit rows match this filter."/>
          {unitTotalPages>1&&<div className="actions" style={{marginTop:8}}>
            <button type="button" className="button sm" disabled={safeUnitPage<=1} onClick={()=>setUnitPage(p=>Math.max(1,p-1))}>Previous</button>
            <span className="small muted">Page {safeUnitPage} of {unitTotalPages} ({filteredUnits.length} unit rows)</span>
            <button type="button" className="button sm" disabled={safeUnitPage>=unitTotalPages} onClick={()=>setUnitPage(p=>Math.min(unitTotalPages,p+1))}>Next</button>
          </div>}
        </details>
      )}
      {o.state==="draft"&&Array.isArray(o.lines)&&o.lines.length>0&&(()=>{
        const allDraftRows=(o.lines as Row[]).flatMap(l=>(Array.isArray(l.draft_items)?l.draft_items:[]).map((item:Row,idx:number)=>({
          service:l.title?.en??l.sku_code,
          sample_code:item.sample_code??`P-${idx+1}`,
          size_label:item.size_label??l.attributes?.size_label??"—",
          color_declared:item.color_declared??l.attributes?.color_declared??"—",
          tolerance:Array.isArray(l.attributes?.tolerances)?`${l.attributes.tolerances.length} point-specific ranges`:"Measured values",
        })));
        const declaredTotal=o.expected_lines_summary?.expected_units_total??allDraftRows.length;
        const D_PER_PAGE=15;
        const dTotalPages=Math.max(1,Math.ceil(allDraftRows.length/D_PER_PAGE));
        const safeDraftPage=Math.min(draftPage,dTotalPages);
        const draftSlice=allDraftRows.slice((safeDraftPage-1)*D_PER_PAGE,safeDraftPage*D_PER_PAGE);
        return <details className="card" open={declaredTotal<=5}>
          <summary>Draft item declarations ({declaredTotal} {declaredTotal===1?"item":"items"})</summary>
          <Table headers={["Service","Sample code","Size","Color","Tolerance"]} rows={draftSlice.map(row=>[
            row.service,
            <span className="code">{row.sample_code}</span>,
            row.size_label,
            row.color_declared,
            row.tolerance,
          ])}/>
          {dTotalPages>1&&<div className="actions" style={{marginTop:8}}>
            <button type="button" className="button sm" disabled={safeDraftPage<=1} onClick={()=>setDraftPage(p=>Math.max(1,p-1))}>Previous</button>
            <span className="small muted">Page {safeDraftPage} of {dTotalPages}</span>
            <button type="button" className="button sm" disabled={safeDraftPage>=dTotalPages} onClick={()=>setDraftPage(p=>Math.min(dTotalPages,p+1))}>Next</button>
          </div>}
        </details>;
      })()}
      {published&&<Link className="button primary" href={links.businessReports}>{copy("查看本单已发布报告","View published reports for this order")}</Link>}
      {o.report_version&&<Link className="button primary" href={links.legacyReport}>Open inspection report</Link>}
      {(o.state==="draft"||manualRenewal)&&<section id="manual-quote-request" className="card">
        <h3 id="inspection-quote">{copy("历史委托记录","Historical order record")}</h3>
        <p>{copy("原始明细和已确认费用保留不变。新委托请使用购物车重新核价，旧报价不可直接转为新订单。",
          "The original details and accepted fees are preserved. Use the cart for new work. Previous quotes cannot be submitted as new orders.")}</p>
        {o.manual_quote?.amount_cents!=null&&<p>{copy("历史报价（仅供查阅）","Previous quote (read-only)")}: {formatCurrencyFact(o.manual_quote.amount_cents,"USD",locale)}</p>}
        <div className="actions">
          {o.state==="draft"&&<Link className="button primary" href={"/orders/new?draft="+encodeURIComponent(number)}>{copy("带入购物车核对","Review in cart")}</Link>}
          <Link className="button" href="/quotes">{copy("查看人工报价","View manual quotes")}</Link>
        </div>
      </section>}
    </Panel>}
    {section==="payment"&&o.consents.length>0&&<Panel title="Policies accepted for this order">
      {o.consents.map((consent:Row)=><details key={consent.id} className="card">
        <summary>Accepted {stamp(consent.created_at)}</summary><PolicyLinks policies={consent.policies}/>
      </details>)}
    </Panel>}
    {section==="parcels"&&<Panel title="Inbound parcels linked to this order">
      <Table headers={["Seller tracking","Carrier","Sync status","Carrier status","Warehouse intake"]} rows={o.parcels.map((p:Row)=>{
        const logged=p.logged_item_count??p.received_quantity;
        return [
          <div className="cell-stack">
            <CodeButton code={p.tracking_norm} onClick={()=>setTrackTarget({kind:"parcels",id:p.id,code:p.tracking_norm})}/>
            <Link className="small nowrap" href={links.parcel(p.id)}>View parcel</Link>
          </div>,
          p.carrier_name??"—",
          p.sync_state?label(p.sync_state):"—",
          label(p.transport_state),
          p.warehouse_state?<div className="cell-stack"><span>{label(p.warehouse_state)}{p.package_code?` (${p.package_code})`:""}</span>
            {logged!=null&&<small>{logged} item(s) logged</small>}</div>:"Awaiting physical receipt",
        ];
      })} empty="No seller waybills are linked to this order."/>
      <div className="actions"><Link href="/account">View your warehouse address</Link><Link href="/parcels">Open all parcels</Link></div>
    </Panel>}
    {!section&&<ScopeReview key={o.revision} orderId={id} onSave={detail.reload}/>}
    {!section&&<CustomerOrderInstructionsPanel key={id} orderId={id} orderState={o.state} lines={o.lines??[]} items={o.items??[]} onChanged={detail.reload}/>}
    {!section&&(o.state!=="draft"||o.cases.length>0)&&<Panel title="Support, after-sales &amp; order actions">
      {(o.state!=="draft"||o.cases.length>0)&&<Table headers={["Case","Subject","Status"]} rows={o.cases.map((c:Row)=>[<Link className="code" href={base+"/cases/"+c.id}>{c.public_no}</Link>,c.subject,label(c.state)])} empty="No support cases are linked to this order."/>}
      {!['draft','closed','cancelled'].includes(o.state)&&<details className="card">
        <summary>Send additional inspection instructions</summary>
        <p className="muted">Support will review your request and reply here. Requests sent after inspection starts are handled through support.</p>
        <Form key={instructionCase?.id??id} label="Send for review" idempotent run={async(fields,key)=>{
          const result=await request(`/orders/${id}/inspection-instructions`,"POST",{body:text(fields,"body")},key);
          setInstructionCase(result);
          detail.reload();
        }}>
          <label>Additional instructions (required)<textarea name="body" minLength={2} maxLength={500} required/></label>
        </Form>
        {instructionCase&&<p role="status">Request sent. <Link href={`${base}/cases/${instructionCase.id}`}>View {instructionCase.public_no}</Link></p>}
      </details>}
      {o.state!=="draft"&&<details className="card"><summary>Open a support case for this order</summary>
        <Form key={openedCase} label="Submit support case" run={async f=>{
          const result=await request("/me/cases","POST",{order_id:id,category:text(f,"category"),subject:text(f,"subject"),message:text(f,"message")});
          setOpenedCase(result.public_no);
          detail.reload();
        }}>
          <Select name="category" label="Issue" choices={[
            {id:"receipt_mismatch",label:"Received items do not match"},
            {id:"measurement_dispute",label:"Question about inspection results"},
            {id:"return_info_incomplete",label:"Return or forwarding information"},
            {id:"damage_or_loss",label:"Item damage or loss"},
            {id:"payment_refund",label:"Payment or refund"},
          ]}/>
          <Field name="subject" label="Subject"/>
          <label>Describe the issue<textarea name="message" required maxLength={2000}/></label>
        </Form>
        {openedCase&&<p role="status">Case <strong className="code">{openedCase}</strong> is open.</p>}
      </details>}
      {id&&o.state!=="draft"&&<Link className="button" href={links.onOrder(base+"/after-sales")}>
        {copy("查看售后、复检及退款规则","Open after-sales, re-inspection and refunds")}
      </Link>}
      {!["closed","cancelled","report_ready","action_pending"].includes(o.state)&&<div className="actions" style={{marginTop:10}}>
        <Action key={id} idempotent onSettled={detail.reload} run={async key=>{
          if(!window.confirm("Cancel this inspection? Warehouse items remain available for disposition."))return;
          await request("/orders/"+id+"/cancel","POST",{revision:o.revision},key);
        }}>Cancel inspection</Action>
      </div>}
    </Panel>}
    {section==="after-sales"&&<Panel title={copy("订单售后","Order after-sales")}>
      {o.state==="draft"
        ? <p className="muted">{copy("正式提交订单后才可提出售后请求。","Submit this order before opening an after-sales request.")}</p>
        : <OrderAfterSalesAndRefundPanel orderId={id} orderNumber={number} orderState={o.state} onSaved={detail.reload}/>}
      <Table headers={[copy("工单","Case"),copy("主题","Subject"),copy("状态","Status")]}
        rows={o.cases.map((c:Row)=>[<Link className="code" href={base+"/cases/"+c.id}>{c.public_no}</Link>,c.subject,label(c.state)])}
        empty={copy("此订单还没有关联工单。","No support cases are linked to this order.")}/>
    </Panel>}
    {!section&&o.state==="draft"&&o.cases.length===0&&<div className="actions" style={{marginTop:10}}>
      <Action key={id} idempotent onSettled={detail.reload} run={async key=>{
        if(!window.confirm("Cancel this inspection? Warehouse items remain available for disposition."))return;
        await request("/orders/"+id+"/cancel","POST",{revision:o.revision},key);
      }}>Cancel inspection</Action>
    </div>}
    </>}
    <CustomerTrackingDrawer target={trackTarget} origin={{number:orderNo,filters:orderFilters}} onClose={()=>setTrackTarget(null)}/>
    <CustomerItemDrawer item={o?itemTarget:null} orderHref={links.detail} reportHref={reportHref} onClose={()=>setItemTarget(null)} onOpenTracking={setTrackTarget} onOpenBatch={setBatchTarget}/>
    <CustomerBatchDrawer batchId={batchTarget} onClose={()=>setBatchTarget(null)} onOpenTracking={setTrackTarget} onSaved={detail.reload}/>
  </>;
}
function OrderAfterSalesAndRefundPanel({orderId,orderNumber,orderState,onSaved}:{orderId:string;orderNumber:string;orderState:string;onSaved:()=>void}) {
  const { locale }=useLocale();
  const copy=(zh:string,en:string)=>locale==="zh-CN"?zh:en;
  const preview=useLoad(!["draft","awaiting_payment"].includes(orderState)?`/orders/${orderId}/refund-preview`:null);
  const [ticketNo,setTicketNo]=useState<string>();
  // An unsuccessful refresh can retain old data in useLoad. Do not offer a stale entitlement.
  const stage=preview.error?undefined:preview.data?.stage;
  const canReinspect=stage?.can_request_reinspection===true;
  const scope=stage?.reinspection_scope;
  const unavailable=copy("仅在报告已发布且订单仍处于可复检阶段时可申请复检。","Re-inspection requires a published report and an eligible order.");
  const custodyNote=scope?.state==="fully_outbound"?copy(
    "此订单的样品均已出库，无法实物复检。可联系客户服务复核现有照片和报告。",
    "All samples have left the warehouse. Physical re-inspection is unavailable. Contact support to review the existing photos and report.",
  ):orderState==="closed"&&scope?copy(
    "此订单已结案，不能直接申请实物复检。仍可请客服核对样品和原报告，或提出售后异议。",
    "This order is closed. You cannot request physical re-inspection directly, but support can still review the samples and report or help with a claim.",
  ):scope?.state==="partial"?copy(
    `关联样品中仅 ${scope.available} 件仍在库（共 ${scope.total} 件）。仅可申请复检在库样品，其他样品可请客服复核已有证据。`,
    `Only ${scope.available} of ${scope.total} linked samples remain in the warehouse. Only those samples can be re-inspected. Ask support to review the existing evidence for the others.`,
  ):scope?.state==="unavailable"?copy(
    "此订单已没有可供复检的在库样品。可联系客户服务复核已有证据。",
    "No samples remain available for physical re-inspection. Contact support to review existing evidence.",
  ):scope?.state==="unknown"?copy(
    "暂时无法确认原样品是否仍在库。请联系客户服务核对样品或复核已有证据。",
    "We cannot confirm whether the original samples remain in the warehouse. Ask support to check the samples or review existing evidence.",
  ):null;
  const stageZh:Record<string,string>={
    before_receipt:"尚未到仓", received_before_inspection:"已到仓、尚未开始质检",
    inspecting:"质检中", report_published:"已发布报告", restricted_item:"受限物品",
  };
  return <section className="card">
    {preview.error&&<><ErrorBlock error={copy("暂时无法读取退款估算和复检资格，请重试。",preview.error)}/><button type="button" onClick={preview.reload}>{copy("重试读取退款规则","Retry refund policy")}</button></>}
    {!["draft","awaiting_payment"].includes(orderState)&&!preview.data&&!preview.error&&<p role="status">{copy("正在读取退款规则…","Loading refund policy…")}</p>}
    {stage&&<p className="muted small">
      {copy("阶段：","Current stage: ")}<strong>{copy(stageZh[stage.stage]??"正在确认",label(stage.stage))}</strong> · {copy("标准退款比例：","Standard refund rate: ")}<strong>{stage.refund_rate_pct}%</strong> · {copy("已支付：","Paid: ")}{usd(stage.paid_cents)} · {copy("已退款：","Refunded: ")}{usd(stage.already_refunded_cents)} · {copy("标准可退估算：","Standard refundable estimate: ")}<strong>{usd(stage.recommended_refund_cents)}</strong>{locale==="zh-CN"?(stage.stage==="received_before_inspection"?"（出库运费另计）":""):` (${stage.policy_summary})`}
    </p>}
    {custodyNote?<div className="stack">
      <p className="muted small">{custodyNote}</p>
      <div><ContactSupport kind="order" reference={orderNumber}/></div>
    </div>:!canReinspect&&(stage||orderState==="awaiting_payment")&&<p className="muted small">{unavailable}</p>}
    <p className="muted small">{copy("提交后将生成客服工单，不会自动退款。","Submitting opens a support case. It does not issue a refund.")}</p>
    <Form key={ticketNo} label={copy("提交售后请求","Submit after-sales request")} idempotent run={async (f,key)=>{
      const res=await request(`/orders/${orderId}/after-sales`,"POST",{
        resolution_type:text(f,"resolution_type"),
        reason:text(f,"reason"),
      },key).catch(error=>{
        if(error instanceof RequestError&&error.code==="REINSPECT_UNAVAILABLE") {
          preview.reload();
          onSaved();
          throw new Error(copy("复检资格已变化，请核对最新阶段和在库样品。","Re-inspection availability changed. Check the latest stage and samples still in the warehouse."));
        }
        if(locale!=="zh-CN") throw error;
        if(error instanceof RequestError&&error.code==="NETWORK_ERROR") {
          throw new Error("网络连接中断，请保留已填内容并重试，以核对同一次请求。");
        }
        throw new Error(localizeErrorCode(error instanceof RequestError?error.code:undefined,locale,"未能提交售后工单，请检查填写内容后重试。"));
      });
      setTicketNo(res.ticket_no);
      preview.reload();
      onSaved();
    }}>
      <Select name="resolution_type" label={copy("希望的处理方式","Requested resolution")} choices={[
        ...(canReinspect?[{id:"re_inspect",label:scope?.state==="partial"
          ?copy("仅复检在库样品","Request re-inspection of samples still in storage")
          :copy("复检实际样品","Request re-inspection of physical samples")}]:[]),
        {id:"service_refund",label:copy("申请退还质检服务费","Request inspection service fee refund")},
      ]}/>
      <label>{copy("原因和详情","Reason and details")}<input name="reason" required minLength={2} maxLength={1000}/></label>
    </Form>
    {ticketNo&&<p className="notice" role="status">{copy("售后工单已提交：","After-sales case submitted: ")}<strong className="code">{ticketNo}</strong></p>}
  </section>;
}
async function goCheckout(id:string,revision:number,fallback="/account/billing") {
  const c=await request("/charges/"+id+"/checkout","POST",{quote_revision:revision});
  if(c.checkout_url)location.assign(c.checkout_url);
  else location.assign(fallback);
}
export function DemoCheckout({id}:{id:string}) {
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const {data,error,reload}=useLoad("/auth/providers");
  return <div className="narrow panel"><h1>{zh?"演示付款":"Sandbox checkout"}</h1>
    {data?.demo?<>
      <div className="demo-address-alert" role="note" style={{marginBottom:14}}>
        <strong>{zh?"演示付款不会产生真实扣款":"This sandbox checkout does not charge a card."}</strong>
        <p className="small" style={{margin:"4px 0 0"}}>
          {zh?"确认后，测试订单会进入下一步。":"Confirm to advance your test order."}
        </p>
      </div>
      <div className="actions">
        <Action primary idempotent run={async key=>{
          const result=await request("/checkout/demo/"+id,"POST",{},key);
          location.assign(result.order_number&&result.scope_revision_id?inspectionScopePath(result.order_number,result.scope_revision_id):
            result.order_number?"/orders/"+result.order_number:"/account/billing");
        }}>{zh?"确认测试付款":"Confirm test payment"}</Action>
        <Link className="button" href="/account/billing">{zh?"返回账单":"Back to billing"}</Link>
      </div>
    </>:error?<><ErrorBlock error={error}/><button type="button" onClick={reload}>{zh?"重新载入付款页":"Reload checkout"}</button></>:data?<Empty>{zh?"付款暂不可用。":"Checkout is unavailable."}</Empty>:<p role="status">{zh?"正在载入付款页…":"Loading checkout…"}</p>}
  </div>;
}
export function ReportView({number,version}:{number:string;version?:number}) {
  const stamp=useWorkspaceStamp();
  const l=useLoad("/orders/by-number/"+number),id=l.data?.id;
  const base=id?"/orders/"+id+"/report":null;
  const r=useLoad(base&&version?base+"/versions/"+version:base);
  const [lightbox,setLightbox]=useState<{ids:string[];labels:string[];annotations?:Row[];index:number}|null>(null);
  const [disputeTicket,setDisputeTicket]=useState<string>();
  const reportPath="/orders/"+(l.data?.public_no??number)+"/report";
  const links=customerLinks(l.data?.public_no??number,customerOrderQuery(fromOrders(useSearchParams())));
  const report=l.denied||r.denied?undefined:r.data;
  function showPhoto(ids:string[],labels:string[],index:number,annotations?:Row[]) {
    setLightbox({ids,labels,annotations,index});
  }
  const allCheckpoints:Row[]=report?.snapshot?.sections?.flatMap((s:Row)=>s.results??[])??[];
  return <>
    <div className="page-head"><Link href={links.detail}>← Order {number}</Link>
      <h1 className="order-number">{report?.snapshot.report_no??"Inspection report"}</h1>
      {report&&<p className="muted">Version {report.version} · Published {stamp(report.published_at)}</p>}
    </div>
    {(l.error||r.error)&&<><ErrorBlock error={l.error||r.error}/>
      <button type="button" onClick={()=>{l.reload();r.reload();}}>Retry report</button></>}
    {!report&&!l.error&&!r.error&&<p role="status">Loading report evidence…</p>}
    {report&&<>
      {report.state==="superseded"&&<div className="notice">This is a historical report. <Link href={links.legacyReport}>View the latest published version</Link>.</div>}
      <div className="actions">
        <Action primary run={async()=>{
          const {url}=await request(base+"/versions/"+report.version+"/pdf");
          location.assign(url);
        }}>Download version {report.version} PDF</Action>
        <Link className="button" href={"/orders/"+number+"/dispositions"}>Choose item handling →</Link>
      </div>
      <Panel title="Published versions">
        <Table headers={["Version","Status","Published","Revision reason"]} rows={report.versions.map((v:Row)=>[
          <Link aria-current={v.version===report.version?"page":undefined} href={links.onOrder(reportPath+"/versions/"+v.version)}>Version {v.version}</Link>,
          v.state==="superseded"?"Historical":"Current",stamp(v.published_at),v.amend_reason??"—",
        ])}/>
      </Panel>
      {id&&<ReportShares key={report.version} orderId={id} version={report.version}/>}
      {report.snapshot.sections.map((s:Row)=><Panel key={s.task_id} title={s.title}>
        <div className="actions">{[...new Set<string>((s.results??[]).map((result:Row)=>result.item).filter((code:string)=>sampleCodePattern.test(code??"")))]
          .map(code=><Link className="code-btn" key={code} href={links.item(code)}>{code}</Link>)}</div>
        {s.summary&&<p className="muted small">Expected items: {s.summary.expected_count} · Inspected: {s.summary.checked_count} · Observed issues: {s.summary.issue_count}</p>}
        <ReportSection section={s} results={s.results} grouped={["compare","reference_match"].includes(s.service)} showPhoto={showPhoto}/>
      </Panel>)}
      <Panel title="Scope &amp; what we do not inspect">
        <p className="muted">{report.snapshot.scope_notice??"Findings apply only to the physical samples received and the checks listed in this report."}</p>
        {Array.isArray(report.snapshot.not_inspected)&&report.snapshot.not_inspected.length>0&&<ul>
          {report.snapshot.not_inspected.map((line:string,idx:number)=><li key={idx}>{line}</li>)}
        </ul>}
      </Panel>
      {id&&allCheckpoints.length>0&&<Panel title="Question or dispute a checkpoint in this report">
        <Form key={disputeTicket} label="Submit report dispute" run={async f=>{
          const target=text(f,"checkpoint");
          const [item_code,item_key]=target.split("::");
          const res=await request("/orders/"+id+"/report/disputes","POST",{
            version:report.version,
            item_code,
            item_key,
            subject:text(f,"subject")||undefined,
            message:text(f,"message"),
          });
          setDisputeTicket(res.public_no);
        }}>
          <Select name="checkpoint" label="Checkpoint" choices={allCheckpoints.map((c:Row)=>({
            id:`${c.item}::${c.item_key}`,
            label:`${c.item} · ${c.label} (${c.status})`,
          }))}/>
          <Field name="subject" label="Summary (optional)" required={false}/>
          <label>Details of your question or dispute<textarea name="message" required maxLength={2000}/></label>
        </Form>
        {disputeTicket&&<p className="notice" role="status">Report dispute case <strong className="code">{disputeTicket}</strong> is open and linked to version {report.version}.</p>}
      </Panel>}
    </>}
    {lightbox&&<MediaLightbox ids={lightbox.ids} labels={lightbox.labels} annotations={lightbox.annotations as any} initialIndex={lightbox.index} onClose={()=>setLightbox(null)}/>}
  </>;
}
function ReportSection({section,results,grouped,showPhoto}:{section:Row;results:Row[];grouped:boolean;showPhoto:(ids:string[],labels:string[],index:number,annotations?:Row[])=>void}) {
  const result=(x:Row)=>{
    const base=[x.typed_value!=null?String(x.typed_value):label(x.status.toLowerCase()),x.unit,x.reason].filter(Boolean).join(" · ");
    const circ=typeof x.derived_circumference==="number"?` (Circumference: ${x.derived_circumference} cm)`:"";
    const hasBounds=typeof x.tolerance_min==="number"||typeof x.tolerance_max==="number";
    const devText=typeof x.deviation==="number"?` · Dev ${x.deviation>0?"+":""}${x.deviation}${x.unit?" "+x.unit:""}`:"";
    const boundsText=hasBounds?` [Target ${x.target??"—"} · Range ${x.tolerance_min??"—"}–${x.tolerance_max??"—"}${x.unit?" "+x.unit:""}${devText}]`:"";
    const tol=typeof x.within_tolerance==="boolean"?`${boundsText} · ${x.within_tolerance?"Within stated tolerance":"Outside stated tolerance"}`:boundsText;
    const attemptsText=Array.isArray(x.attempts)&&x.attempts.length>1
      ?` · Attempts (${x.attempts.map((a:Row)=>`#${a.attempt}: ${a.typed_value??a.status}${a.unit?" "+a.unit:""}`).join(", ")})`
      :"";
    const ann=Array.isArray(x.annotations)&&x.annotations.length>0?` · [Annotated regions: ${x.annotations.map((a:Row)=>a.label||"Defect").join(", ")}]`:"";
    return base+circ+tol+attemptsText+ann;
  };
  const evidence=(x:Row)=>{
    const ids:string[]=x.evidence_ids??[];
    const labels=ids.map(()=>`${x.label} · ${x.item}`);
    const anns=Array.isArray(x.annotations)?x.annotations:[];
    return ids.map((m:string,idx:number)=><button className="evidence-open" type="button" key={m}
      aria-label={`View ${x.label} evidence for ${x.item}`} onClick={()=>showPhoto(ids,labels,idx,anns)}>
      <img className="thumb" src={"/api/v1/media/"+m} alt="" loading="lazy"/></button>);
  };
  const shotsBlock=(section.shots?.length??0)>0&&<div className="card" style={{marginTop:12}}>
    <strong>Standard Camera Angle Photos ({section.shots.length})</strong>
    <div className="actions" style={{marginTop:8,flexWrap:"wrap"}}>
      {section.shots.map((sh:Row,idx:number)=>{
        const allIds=section.shots.map((s:Row)=>s.media_id);
        const allLabels=section.shots.map((s:Row)=>`${s.item??""} · ${s.label??s.shot_code??s.code}`);
        return <button key={sh.media_id+"-"+idx} type="button" className="evidence-open" onClick={()=>showPhoto(allIds,allLabels,idx)}>
          <img className="thumb" src={"/api/v1/media/"+sh.media_id} alt={sh.label??sh.shot_code??sh.code} loading="lazy"/>
          <small className="code" style={{display:"block"}}>{sh.item?`${sh.item} · `:""}{sh.label??sh.shot_code??sh.code}</small>
        </button>;
      })}
    </div>
  </div>;
  const orderShotsBlock=(section.comparison?.order_shots?.length??0)>0&&<div className="card" style={{marginTop:12}}>
    <strong>Side-by-Side Comparison Photos ({section.comparison.order_shots.length})</strong>
    <div className="actions" style={{marginTop:8,flexWrap:"wrap"}}>
      {section.comparison.order_shots.map((sh:Row,idx:number)=>{
        const allIds=section.comparison.order_shots.map((s:Row)=>s.media_id);
        const allLabels=section.comparison.order_shots.map((s:Row)=>`Side-by-Side · ${s.shot_code??s.code}`);
        return <button key={sh.media_id+"-"+idx} type="button" className="evidence-open" onClick={()=>showPhoto(allIds,allLabels,idx)}>
          <img className="thumb" src={"/api/v1/media/"+sh.media_id} alt={sh.shot_code??sh.code} loading="lazy"/>
          <small className="code" style={{display:"block"}}>{sh.shot_code??sh.code}</small>
        </button>;
      })}
    </div>
  </div>;
  if(!grouped) return <>
    <Table headers={["Item","Check","Result","Method","Evidence"]}
      rows={results.map(x=>[x.item,x.label,result(x),x.method,evidence(x)])}/>
    {shotsBlock}
    {orderShotsBlock}
  </>;
  const items=[...new Set(results.map(x=>String(x.item)))];
  const checks=new Map<string,Row>();
  for(const x of results) checks.set(x.item_key,x);
  const diffMap=new Map<string,Row>((section.comparison?.diffs??[]).map((d:Row)=>[d.point_code,d]));
  return <div className="report-comparison">
    <Table headers={["Check",...items,"Diff (max - min)"]} rows={[...checks.values()].map(check=>{
      const d=diffMap.get(check.item_key);
      const diffLabel=d?`${d.display_diff}${d.max_minus_min!=null&&d.unit?" "+d.unit:""}`:"—";
      return [
        <div>{check.label}<small className="muted"><br/>{check.method}</small></div>,
        ...items.map(item=>{
          const x=results.find(r=>r.item===item&&r.item_key===check.item_key);
          return x?<div>{result(x)}<div>{evidence(x)}</div></div>:"—";
        }),
        <span className="code">{diffLabel}</span>,
      ];
    })}/>
    {shotsBlock}
    {orderShotsBlock}
  </div>;
}
export function TrackView({kind,id,embedded=false,fullHref,fulfillmentLocale}:{fullHref?:string;kind:"parcels"|"shipments";id:string;embedded?:boolean;fulfillmentLocale?:EnabledLocale}) {
  const stamp=useWorkspaceStamp();
  const path=kind==="parcels"?"/me/parcels/":"/shipments/";
  const {data,error,reload}=useLoad(path+id+"/tracking?locale=en");
  const parcelCtx=useLoad(kind==="parcels"?"/me/parcels/"+id+"/context":null);
  const [lightbox,setLightbox]=useState<{ids:string[];labels:string[];index:number}|null>(null);
  const [loggedSearch,setLoggedSearch]=useState("");
  const [loggedPage,setLoggedPage]=useState(1);
  const canVerify=kind==="parcels"&&!embedded&&data?.allowed_actions.includes("verify_tracking");
  const canCorrect=kind==="parcels"&&!embedded&&Boolean(data&&!data.warehouse_state);
  const verificationPath=path+id+"/tracking-verification";
  const verification=useLoad(canVerify||canCorrect?verificationPath:null),carriers=useLoad(canVerify||canCorrect?"/carriers":null);
  const [nextManualRefresh,setNextManualRefresh]=useState<string>();
  const [correctedTracking,setCorrectedTracking]=useState<string>();
  const [correctionCarrier,setCorrectionCarrier]=useState("");
  const selectedCarrier=correctionCarrier||verification.data?.carrier_code||"";
  const labelPhoneHint=carriers.data?.carriers.find((carrier:Row)=>carrier.code===selectedCarrier)?.format_hint;
  const receipt=data?.warehouse_receipt;
  const ctx=parcelCtx.denied?undefined:parcelCtx.data;
  const loggedItems:Row[]=Array.isArray(ctx?.logged_items)?ctx.logged_items:[];
  const openMediaIds:string[]=Array.isArray(ctx?.open_media_ids)?ctx.open_media_ids:[];
  const linkedOrders:string[]=Array.isArray(ctx?.order_numbers)?ctx.order_numbers:[];
  const search=useSearchParams();
  const source=orderNumberFrom(search);
  const origin=linkedOrders.includes(source)?source:"";
  const relatedOrder=origin||(linkedOrders.length===1?linkedOrders[0]:"");
  const orderLinks=(no:string)=>customerLinks(no,origin===no?customerOrderQuery(fromOrders(search)):"");
  const nextQueryAt=[data?.next_allowed_at,nextManualRefresh].filter(Boolean).sort().at(-1);
  const manualRefresh=data?.allowed_actions.includes("refresh_tracking");
  const rawOuter=receipt?.outer_condition??ctx?.outer_condition;
  const outerCondition=rawOuter&&({intact:"Intact",crushed:"Crushed",torn:"Torn",wet:"Wet"} as Record<string,string>)[rawOuter];
  const isDamagedOuter=Boolean(rawOuter&&["crushed","torn","wet"].includes(String(rawOuter)));
  const qLogged=loggedSearch.trim().toLowerCase();
  const filteredLogged=loggedItems.filter((li:Row)=>!qLogged||[li.code,li.order_no,li.declared_fields?.name,li.declared_fields?.sku_code].some(v=>String(v??"").toLowerCase().includes(qLogged)));
  const LOGGED_PER_PAGE=15;
  const loggedTotalPages=Math.max(1,Math.ceil(filteredLogged.length/LOGGED_PER_PAGE));
  const safeLoggedPage=Math.min(loggedPage,loggedTotalPages);
  const loggedSlice=filteredLogged.slice((safeLoggedPage-1)*LOGGED_PER_PAGE,safeLoggedPage*LOGGED_PER_PAGE);
  useEffect(()=>{const timer=setInterval(()=>{reload();if(kind==="parcels")parcelCtx.reload();},60000);return ()=>clearInterval(timer);},[reload,parcelCtx.reload,kind]);

  if(embedded) {
    // Fulfillment localizes controls, not the carrier's English customer record.
    const {copy,tracking}=customerFulfillmentCopy(fulfillmentLocale??"en-US");
    const status=fulfillmentLocale?tracking:label;
    return <>
      {error&&<><ErrorBlock error={fulfillmentLocale?copy("未能读取承运商轨迹。","Carrier tracking could not be loaded."):error}/><button type="button" onClick={reload}>{copy("重新加载轨迹","Retry tracking")}</button></>}
      {!data&&!error&&<p role="status">{copy("正在加载包裹概况…","Loading parcel preview…")}</p>}
      {data&&(!fulfillmentLocale||!error)&&<Panel title={data.carrier??copy("承运商待确认","Carrier pending")}>
        <p className="code">{data.tracking_no}</p>
        <div className="actions" style={{marginBottom:10}}>
          <Tag>{status(data.transport_state)}</Tag>
          <Tag>{status(data.sync_state)}</Tag>
          {data.warehouse_state&&<Tag tone="green">{copy("仓库","Warehouse")} · {status(data.warehouse_state)}</Tag>}
          {outerCondition&&<Tag tone={isDamagedOuter?"red":"green"}>Outer box · {outerCondition}</Tag>}
        </div>
        {isDamagedOuter&&<div className="notice warning" role="status" style={{marginBottom:10}}>
          <strong>Outer Carton Alert ({outerCondition}):</strong> Open the full parcel page to view inspection photos.
        </div>}
        {(receipt||ctx)&&<ul className="summary-list-compact" style={{marginBottom:12}}>
          {ctx?.package_code&&<li><span>Warehouse Parcel</span><strong className="code">{ctx.package_code}</strong></li>}
          {(receipt?.logged_item_count!=null||loggedItems.length>0)&&<li><span>Logged Items</span><strong>{receipt?.logged_item_count??loggedItems.length}{(ctx?.declared_item_count??0)>0?` / ${ctx?.declared_item_count} expected`:""}</strong></li>}
          {ctx?.weight_g!=null&&<li><span>Measured Weight</span><strong>{ctx.weight_g} g</strong></li>}
          {openMediaIds.length>0&&<li><span>Open-Box Photos</span><strong>{openMediaIds.length} photo(s) attached</strong></li>}
          {linkedOrders.length>0&&<li><span>Linked Order(s)</span><strong className="code">{linkedOrders.join(", ")}</strong></li>}
        </ul>}
        <h3 style={{margin:"12px 0 6px",fontSize:14}}>{copy("最新承运商轨迹（英文）","Latest Carrier Events")} ({data.events.length})</h3>
        {data.events.length?<ol className="timeline">{data.events.slice(0,5).map((e:Row)=><li key={e.id}><small>{stamp(e.occurred_at)}</small><br/>{e.text}</li>)}</ol>:<Empty>{fulfillmentLocale?copy("暂无可显示的英文轨迹。","No English tracking events are available yet."):"No carrier events yet."}</Empty>}
        {data.events.length>5&&<p className="small muted">{copy(`共 ${data.events.length} 条轨迹，显示最近 5 条。`,`Showing latest 5 of ${data.events.length} events.`)}</p>}
        <div className="actions" style={{marginTop:12}}>
          <Link className="button primary sm" href={fullHref??`/${kind}/${id}`}>{fulfillmentLocale?copy("查看发运详情","View shipment details"):`Open full parcel & logged items (${loggedItems.length||receipt?.logged_item_count||0})`} →</Link>
        </div>
      </Panel>}
    </>;
  }

  return <>{<div className="page-head"><h1>Parcel &amp; Tracking Details</h1><p className="muted">Carrier delivery milestones and warehouse physical intake are tracked independently.</p></div>}
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>Retry tracking</button></>}
    {!data&&!error&&<p role="status">Loading carrier tracking…</p>}
    {data&&<>
      <Panel title={`1. Carrier Delivery Status · ${data.carrier??"Carrier pending"}`}>
        <p className="code">{data.tracking_no}</p>
        <div className="actions"><Tag>{label(data.transport_state)}</Tag><Tag>{label(data.sync_state)}</Tag>
        {kind==="parcels"&&<ContactSupport kind="parcel" reference={id}/>}
        <button type="button" onClick={()=>{reload();if(kind==="parcels")parcelCtx.reload();}}>Reload tracking status</button>
        {manualRefresh&&<Action disabled={!!nextQueryAt&&Date.parse(nextQueryAt)>Date.now()} run={async()=>{
          const result=await request(path+id+"/tracking/refresh","POST",{});
          setNextManualRefresh(result.next_allowed_at);
          reload();
        }}>Request carrier update</Action>}</div>
        {data.direction==="inbound"&&data.transport_state==="delivered"&&!data.warehouse_state&&<p className="notice" role="status"><strong>Delivered by carrier · Warehouse check-in pending.</strong> Physical receipt is confirmed only after warehouse check-in.</p>}
        {data.direction==="outbound_forward"&&data.transport_state==="delivered"&&<p className="notice" role="status"><strong>Delivered to domestic freight forwarder.</strong> International forwarding is managed by your forwarder.</p>}
        {data.direction==="outbound_return"&&data.transport_state==="delivered"&&<p className="notice" role="status"><strong>Delivered to seller.</strong> Seller refund depends on your seller platform confirmation.</p>}
        {(data.translation_status==="updating"||data.translation_status==="pending")&&<p className="muted small" role="status">English details are being updated{data.latest_event_at?` · Latest carrier event ${stamp(data.latest_event_at)}`:""}.</p>}
        {(data.sync_state==="needs_verification"||data.sync_state==="needs_carrier")&&<p className="notice" role="status">Verification needed — confirm the carrier or shipping label phone number to continue tracking.</p>}
        {data.sync_state==="no_record"&&<p className="muted small" role="status">No carrier events reported yet — the carrier may not have scanned the parcel yet.</p>}
        {(data.sync_state==="delayed"||data.sync_state==="provider_error")&&<p className="muted small" role="status">Carrier updates are temporarily delayed — showing the last known snapshot from {stamp(data.last_success_at)}.</p>}
        {data.sync_state==="unsupported"&&<p className="muted small" role="status">Automatic tracking is not supported for this carrier; warehouse check-in and handover updates will still appear here.</p>}
        {nextManualRefresh&&<p className="muted small" role="status">Carrier update requested. Tracking will refresh when the warehouse system receives a response.</p>}
        {manualRefresh&&nextQueryAt&&Date.parse(nextQueryAt)>Date.now()&&<p className="muted small">Next carrier update request available at {stamp(nextQueryAt)}.</p>}
        {(canVerify||canCorrect)&&<>
          {verification.error&&<><ErrorBlock error={verification.error}/><button type="button" onClick={verification.reload}>Retry tracking verification</button></>}
          {!verification.data&&!verification.error&&<p role="status">Loading tracking verification…</p>}
          {carriers.error&&<><ErrorBlock error={carriers.error}/><button type="button" onClick={carriers.reload}>Retry carriers</button></>}
          {!carriers.data&&!carriers.error&&<p role="status">Loading carriers…</p>}
        </>}
        {canVerify&&verification.data&&!verification.error&&(verification.data.carrier_code||carriers.data&&!carriers.error)&&<Form label="Verify carrier tracking" run={async f=>{
          const phone=text(f,"phone");
          await request(verificationPath,"POST",{revision:verification.data?.revision,carrier_code:verification.data?.carrier_code??text(f,"carrier_code"),...(phone?{phone}:{})});
          verification.reload();reload();
        }}>
          {!verification.data.carrier_code&&<Select name="carrier_code" label="Carrier" choices={(carriers.data?.carriers??[]).map((c:Row)=>({id:c.code,label:c.labels.en}))}/>}
          <Field name="phone" label="Phone used on this shipping label, if required by the carrier" required={false} type="tel"/>
        </Form>}
        {canCorrect&&verification.data&&!verification.error&&carriers.data&&!carriers.error&&<details className="top-gap"><summary>Correct tracking number or carrier before check-in</summary>
          <Form key={data.tracking_id} label="Save corrected tracking" run={async f=>{
            const phone=text(f,"phone");
            const corrected=await request(path+id+"/correct","POST",{
              revision:verification.data?.revision,
              carrier_code:text(f,"carrier_code"),
              tracking_no:text(f,"tracking_no"),
              reason:text(f,"reason"),
              ...(phone?{phone}:{}),
            });
            setCorrectedTracking(corrected.tracking_no);
            setCorrectionCarrier("");
            verification.reload();reload();
          }}>
            <label>Carrier<select name="carrier_code" value={selectedCarrier} required onChange={e=>setCorrectionCarrier(e.target.value)}>
              <option value="">Choose a carrier</option>
              {carriers.data.carriers.map((carrier:Row)=><option key={carrier.code} value={carrier.code}>{carrier.labels.en}</option>)}
            </select></label>
            <Field name="tracking_no" label="Corrected tracking number" value={data.tracking_no}/>
            <Field name="reason" label="Reason for correction"/>
            {labelPhoneHint&&<Field key={selectedCarrier} name="phone" label={labelPhoneHint} type="tel"/>}
          </Form>
          {correctedTracking&&<p className="notice ok" role="status">Tracking updated to <strong className="code">{correctedTracking}</strong>.</p>}
        </details>}
        <p className="muted small">Carrier data updated {stamp(data.last_success_at)}</p>
        {data.events.length?<ol className="timeline">{data.events.map((e:Row)=><li key={e.id}><small>{stamp(e.occurred_at)}</small><br/>{e.text}</li>)}</ol>:<Empty>English carrier events will appear when verified tracking data is available.</Empty>}
      </Panel>
      {(receipt||ctx||data.warehouse_state)&&<Panel title={`2. Warehouse Physical Receipt · ${data.warehouse_state?label(data.warehouse_state):"Pending"}`} badge={outerCondition?<Tag tone={isDamagedOuter?"red":"green"}>Outer box · {outerCondition}</Tag>:undefined}>
        {isDamagedOuter&&<div className="notice warning" role="status" style={{marginBottom:12}}>
          <strong>Outer Carton Condition Alert ({outerCondition}):</strong> Warehouse intake recorded external carton damage at check-in. Open-box photos and individual item conditions are listed below.
        </div>}
        {(ctx?.declared_item_count??0)>0&&(receipt?.logged_item_count??loggedItems.length)!==ctx?.declared_item_count&&(
          <div className="notice" role="status" style={{marginBottom:12}}>
            <strong>Parcel Receipt Delta:</strong> Warehouse logged {receipt?.logged_item_count??loggedItems.length} item(s) vs {ctx?.declared_item_count} expected in this parcel.{" "}
            {relatedOrder&&<Link href={orderLinks(relatedOrder).detail+"#intake-reconciliation"}>Review order reconciliation →</Link>}
          </div>
        )}
        <dl className="location-facts">
          {receipt?.received_at&&<div><dt>Warehouse check-in</dt><dd>{stamp(receipt.received_at)}</dd></div>}
          {(ctx?.package_code||loggedItems[0]?.package_code)&&<div><dt>Warehouse parcel code</dt><dd className="code">{ctx?.package_code??loggedItems[0]?.package_code}</dd></div>}
          {ctx?.weight_g!=null&&<div><dt>Check-in weight</dt><dd>{ctx.weight_g} g</dd></div>}
          {(receipt?.logged_item_count!=null||loggedItems.length>0)&&<div><dt>Items logged by warehouse</dt><dd>{receipt?.logged_item_count??loggedItems.length}{(ctx?.declared_item_count??0)>0?` (Expected ${ctx?.declared_item_count})`:""}</dd></div>}
          {outerCondition&&<div><dt>Outer carton condition</dt><dd>{outerCondition}</dd></div>}
          {linkedOrders.length>0&&<div><dt>Linked order(s)</dt><dd className="actions">{linkedOrders.map((no:string)=><Link key={no} className="code-btn" href={orderLinks(no).detail}>{no}</Link>)}</dd></div>}
          {Array.isArray(ctx?.bindings)&&ctx.bindings.length>0&&<div><dt>Bound service groups</dt><dd className="actions flexwrap">{ctx.bindings.map((b:Row,i:number)=><Tag key={b.id??i} tone="blue">{b.group_short_code??b.group_label}</Tag>)}</dd></div>}
          {ctx?.address_snapshot&&<div><dt>Receiving address snapshot</dt><dd className="small">{ctx.address_snapshot.recipient??ctx.address_snapshot.contact_name} · {ctx.address_snapshot.phone??ctx.address_snapshot.contact_phone} · {ctx.address_snapshot.address_zh} {ctx.address_snapshot_is_historical&&<Tag tone="yellow">Historical address</Tag>}</dd></div>}
          {Array.isArray(ctx?.declared_suppliers)&&ctx.declared_suppliers.length>0&&<div><dt>Declared supplier(s)</dt><dd>{ctx.declared_suppliers.join(", ")}</dd></div>}
        </dl>
        {Array.isArray(ctx?.pending_attribution_requests)&&ctx.pending_attribution_requests.length>0&&(
          <div className="notice warning" role="status" style={{marginTop:12}}>
            <strong>Same-Category Multi-Order Attribution Needed ({ctx.pending_attribution_requests.length}):</strong>{" "}
            Warehouse took open-box photos to confirm order/group assignment.{" "}
            {relatedOrder&&<Link href={orderLinks(relatedOrder).onOrder(`/orders/${relatedOrder}/send-items`)}>Resolve in Send Your Items →</Link>}
          </div>
        )}
        {openMediaIds.length>0&&(
          <div id="open-box-photos" className="card flat" style={{marginTop:12}}>
            <strong>Warehouse Open-Box Intake Photos ({openMediaIds.length})</strong>
            <div className="actions" style={{marginTop:8,flexWrap:"wrap"}}>
              {openMediaIds.map((mid:string,idx:number)=>{
                const labels=openMediaIds.map((_,i)=>`${data.tracking_no} · Open-box photo #${i+1}`);
                return <button key={mid} type="button" className="evidence-open" onClick={()=>setLightbox({ids:openMediaIds,labels,index:idx})}>
                  <img className="thumb" src={"/api/v1/media/"+mid} alt={`Open-box photo ${idx+1}`} loading="lazy"/>
                </button>;
              })}
            </div>
          </div>
        )}
        {loggedItems.length>0&&(
          <div style={{marginTop:12}}>
            <div className="row between flexwrap" style={{marginBottom:6}}>
              <strong className="small">Physically Logged Warehouse Items ({loggedItems.length})</strong>
              <div className="actions">
                <input className="input" type="search" value={loggedSearch} onChange={e=>{setLoggedSearch(e.target.value);setLoggedPage(1);}} placeholder="Filter S39204 / SKU / order…" style={{width:240,maxWidth:"100%",height:34,minHeight:34}}/>
                {relatedOrder&&<Link className="button sm" href={orderLinks(relatedOrder).detail+"#intake-reconciliation"}>Order Reconciliation →</Link>}
              </div>
            </div>
            <Table
              headers={["Item Code","SKU / Product","Order","Identity","Custody","Inspection"]}
              rows={loggedSlice.map((li:Row)=>[
                <Link className="code-btn" href={origin&&origin===li.order_no?orderLinks(origin).item(li.code):"/items?item="+encodeURIComponent(li.code)}>{li.code}</Link>,
                <div className="cell-stack">
                  <span>{li.declared_fields?.name??li.declared_fields?.product_name??"—"}</span>
                  {(li.declared_fields?.sku_code||li.declared_fields?.color_declared||li.declared_fields?.size_label)&&<small className="muted">
                    {[li.declared_fields?.sku_code,li.declared_fields?.color_declared,li.declared_fields?.size_label].filter(Boolean).join(" · ")}
                  </small>}
                </div>,
                li.order_no?<Link className="code-btn" href={orderLinks(li.order_no).detail}>{li.order_no}</Link>:"Pending ID",
                <Tag tone={li.identity_state==="quarantined"?"red":li.identity_state==="identified"?"green":"yellow"}>{li.identity_state==="pending"?"Pending SKU ID":label(li.identity_state)}</Tag>,
                label(li.custody_state),
                <Tag tone={li.identity_state!=="identified"?"yellow":li.inspection_stage==="inspected"?"green":li.inspection_stage==="in_inspection"?"blue":"outline"}>{itemInspectionLabel(li)}</Tag>,
              ])}
              empty="No logged items match your filter."
            />
            {loggedTotalPages>1&&<div className="actions" style={{marginTop:8}}>
              <button type="button" className="button sm" disabled={safeLoggedPage<=1} onClick={()=>setLoggedPage(p=>Math.max(1,p-1))}>Previous</button>
              <span className="small muted">Page {safeLoggedPage} of {loggedTotalPages}</span>
              <button type="button" className="button sm" disabled={safeLoggedPage>=loggedTotalPages} onClick={()=>setLoggedPage(p=>Math.min(loggedTotalPages,p+1))}>Next</button>
            </div>}
          </div>
        )}
      </Panel>}
    </>}
    {lightbox&&<MediaLightbox ids={lightbox.ids} labels={lightbox.labels} initialIndex={lightbox.index} onClose={()=>setLightbox(null)}/>}
  </>;
}
const scopePaymentLabels:Record<string,string>={open:"Payment due",expired:"Quote expired",processing:"Processing"};
function orderNextAction(o:Row):{label:string;href:string} {
  const base="/orders/"+o.public_no;
  if(o.scope_payment) return {label:"Review scope charge",href:inspectionScopePath(o.public_no,o.scope_payment.id)};
  switch(o.state) {
    case "draft": return {label:"Review in cart",href:"/orders/new?draft="+encodeURIComponent(o.public_no)};
    case "awaiting_payment": return {label:o.payment_state==="expired"?"Review expired quote":o.payment_state==="reconciliation"?
      "Check previous payment status":o.payment_state==="processing"?"Track payment confirmation":"Complete payment",href:base+"/payment"};
    case "awaiting_samples": return {label:o.parcel_registration_due?"Register seller tracking":"Track inbound parcels",href:base+"/parcels"};
    case "report_ready":
    case "action_pending": return {label:"Choose item handling",href:base+"/dispositions"};
    case "on_hold": return {label:"Review hold reason",href:base};
    default: return {label:"View progress",href:base};
  }
}
// /orders display labels only. Keep continuation URLs owned by orderNextAction
// and preserve the configured service title even when a category is known.
const orderListStateZh:Record<string,string>={
  draft:"草稿",awaiting_payment:"待付款",awaiting_samples:"待收货",samples_ready:"样品已齐备",
  queued:"待质检",inspecting:"质检中",qa_review:"复核中",report_ready:"报告已发布",
  action_pending:"待处置",on_hold:"已暂停",cancelled:"已取消",closed:"已关闭",
};
const orderListServiceZh:Record<string,string>={
  inspection:"商品质检",std:"标准质检",compare:"样品横向对比",reference_match:"确认样一致性核对",
};
const orderListSupplementZh:Record<string,string>={open:"待补款",expired:"补款报价已过期",processing:"补款处理中"};
const orderListActionZh:Record<string,string>={
  "Review scope charge":"查看范围变更补款","Review in cart":"在购物车中继续",
  "Review expired quote":"查看已过期报价","Check previous payment status":"核对上次付款状态",
  "Track payment confirmation":"查看付款确认进度","Complete payment":"继续付款",
  "Register seller tracking":"登记卖家运单号","Track inbound parcels":"跟踪到仓包裹",
  "Choose item handling":"选择实物处置方式","Review hold reason":"查看暂停原因","View progress":"查看进度",
};
const billingNames:Record<string,[string,string]>={
  inspection:["Inspection","质检"],dispatch:["Shipping","发运"],storage:["Storage","仓储"],
  open:["Awaiting payment","待付款"],paid:["Paid","已付款"],processing:["Processing","处理中"],void:["Voided","已作废"],
  reconciliation:["Payment under review","付款待核验"],not_due:["Not due","无需付款"],expired:["Expired","已过期"],
  requires_payment:["Awaiting payment","待付款"],succeeded:["Payment confirmed","已确认付款"],failed:["Payment failed","付款未完成"],
  canceled:["Cancelled","已取消"],refunded:["Refunded","已退款"],partially_refunded:["Partially refunded","部分退款"],
  requested:["Awaiting review","待审核"],approved:["Approved · refund pending","已批准，待退款"],rejected:["Declined","未批准"],
  platform:["QC Warehouse","QC Warehouse"],provider_dashboard:["Payment provider","支付渠道"],stripe:["Stripe","Stripe"],
  paypal_manual:["PayPal","PayPal"],
};

export function CustomerDesk({path,demo=false}:{path:string;demo?:boolean}) {
  const stamp=useWorkspaceStamp();
  const search=useSearchParams();
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const billLabel=(value:string)=>Object.hasOwn(billingNames,value)?copy(...billingNames[value]):copy("Pending verification","待核实");
  const billAmount=(cents:number)=>formatCurrencyFact(cents,"USD",locale);
  const router=useRouter();
  const orderFilters=customerOrderQuery(search);
  const orderParams=new URLSearchParams();
  for(const key of ["q","state","page"]) {
    const value=search.get(key);
    if(value) orderParams.set(key,value);
  }
  const orderList=useLoad(path==="/orders"?"/me/orders?"+orderParams:null);
  const isItems=path==="/items",isBills=path==="/account/billing";
  const itemFilter=search.get("filter")??"in_warehouse";
  const itemPage=Number(search.get("page")??1);
  const inventory=useLoad(isItems?`/me/inventory?${new URLSearchParams({filter:itemFilter,page:String(itemPage)})}`:null);
  const [legacyItem,setLegacyItem]=useState<string|null>(null);
  const [legacyCharge,setLegacyCharge]=useState<string|null>(null);
  const requestedItem=search.get("item")??legacyItem;
  const focusedItem=useLoad(isItems&&requestedItem?"/me/inventory?code="+encodeURIComponent(requestedItem):null);
  const [handlingItems,setHandlingItems]=useState<Row[]>([]);
  const [handlingNotice,setHandlingNotice]=useState("");
  const parcelTabs=[["all","All"],["incoming","Incoming"],["received","Received"],["attention","Needs Attention"],["outgoing","Outgoing"]];
  const parcelTab=parcelTabs.find(([id])=>id===search.get("tab"))?.[0]??"all";
  const claimPage=Number(search.get("claim_page")??1);
  const parcelPage=Number(search.get("page")??1);
  const parcelList=useLoad(path==="/parcels"?"/me/parcels?"+new URLSearchParams({tab:parcelTab,page:String(parcelPage)}):null);
  function parcelPageHref(page:number) {
    const params=new URLSearchParams(search);
    if(page>1)params.set("page",String(page));
    else params.delete("page");
    return "/parcels"+(params.size?"?"+params:"");
  }
  function selectParcelTab(tab:string) {
    const params=new URLSearchParams(search);
    params.delete("claim_page");
    params.delete("page");
    if(tab==="all")params.delete("tab");
    else params.set("tab",tab);
    router.push("/parcels"+(params.size?"?"+params:""),{scroll:false});
  }
  const [addressCopied,setAddressCopied]=useState(false);
  const requestedCharge=isBills?(search.get("charge")??legacyCharge)?.toLowerCase():undefined;
  const requestedQuote=isBills?search.get("quote")?.toLowerCase():undefined;
  const chargePage=Number(search.get("charge_page")??1);
  const refundPage=Number(search.get("refund_page")??1);
  function billingPageHref(section:"charge"|"refund",page:number) {
    const params=new URLSearchParams(search);
    if(requestedCharge)params.set("charge",requestedCharge);
    const key=section+"_page";
    if(page>1)params.set(key,String(page));
    else params.delete(key);
    return "/account/billing"+(params.size?"?"+params:"")+"#"+(section==="charge"?"billing-charges":"billing-refunds");
  }
  const focusedQuote=useLoad(requestedQuote?"/quotes/"+encodeURIComponent(requestedQuote):null);
  const {data,error,reload}=useLoad("/me/desk?include_items=0"+(path==="/account"?"":"&include_activity=0")+
    (isBills?"&"+new URLSearchParams({charge_page:String(chargePage),refund_page:String(refundPage)}):"")+
    (requestedCharge?"&charge="+encodeURIComponent(requestedCharge):"")),carriers=useLoad("/carriers");
  const focusedCharge=requestedCharge?data?.bills.find((bill:Row)=>bill.charge_item_id===requestedCharge):undefined;
  const focusedChargeAvailable=Boolean(focusedCharge);
  const focusedQuoteAvailable=Boolean(data&&requestedQuote&&focusedQuote.data?.id===requestedQuote);
  const homeActions=useLoad(path==="/account"?"/actions":null);
  const [next,setNext]=useState<string|null>(null);
  const parcelOrder=search.get("order");
  const [orderSearchInput,setOrderSearchInput]=useState("");
  const [orderSearch,setOrderSearch]=useState<{query:string;page:number}|null>(null);
  const parcelOrderLookup=useLoad(path==="/parcels"&&orderSearch?"/me/orders?"+new URLSearchParams({q:orderSearch.query,page:String(orderSearch.page)}):null);
  const preferredParcelOrder=useLoad(path==="/parcels"&&parcelOrder?"/orders/"+encodeURIComponent(parcelOrder):null);
  const [foundOrderOptions,setFoundOrderOptions]=useState<{owner:string;rows:Row[]}>({owner:"",rows:[]});
  useEffect(()=>{
    const owner=data?.profile.receiving_code;
    if(path!=="/parcels"||!owner)return;
    const incoming=[...(parcelOrderLookup.data?.rows??[]),...(preferredParcelOrder.data?[preferredParcelOrder.data]:[])];
    setFoundOrderOptions(previous=>({owner,rows:[...new Map([...(previous.owner===owner?previous.rows:[]),...incoming].map(order=>[order.id,order])).values()]}));
  },[path,data?.profile.receiving_code,parcelOrderLookup.data,preferredParcelOrder.data]);
  const [trackTarget,setTrackTarget]=useState<CustomerTrackingTarget|null>(null);
  const [itemTarget,setItemTarget]=useState<Row|null>(null);
  const [batchTarget,setBatchTarget]=useState<string|null>(null);
  useEffect(()=>{
    const params=new URLSearchParams(location.search);
    setNext(customerDestination(params.get("next")));
  },[path]);
  const [batchIds,setBatchIds]=useState<string[]>([]);
  useEffect(()=>{
    if(!isItems) return;
    function readHash() {setLegacyItem(location.hash.match(/^#item-(S-?[a-zA-Z0-9-]+)$/)?.[1]??null);}
    readHash();
    window.addEventListener("hashchange",readHash);
    return ()=>window.removeEventListener("hashchange",readHash);
  },[isItems]);
  useEffect(()=>{
    if(!isBills) return;
    function readHash() {setLegacyCharge(location.hash.match(/^#charge-([a-f0-9-]{36})$/i)?.[1]??null);}
    readHash();
    window.addEventListener("hashchange",readHash);
    return ()=>window.removeEventListener("hashchange",readHash);
  },[isBills]);
  useEffect(()=>{
    if(focusedChargeAvailable&&location.hash==="#billing-payment")
      document.getElementById("billing-payment")?.focus();
    else if(focusedChargeAvailable&&!["#billing-charges","#billing-refunds"].includes(location.hash))
      document.getElementById("charge-"+requestedCharge)?.focus();
  },[focusedChargeAvailable,requestedCharge]);
  useEffect(()=>{
    if(focusedQuoteAvailable) document.getElementById("quote-"+requestedQuote)?.focus();
  },[focusedQuoteAvailable,requestedQuote]);
  useEffect(()=>{
    if(!isBills||!data) return;
    const now=Date.now();
    const expiry=Math.min(...data.bills.filter((bill:Row)=>bill.state==="open")
      .map((bill:Row)=>Date.parse(bill.expires_at)).filter((time:number)=>time>now));
    if(!Number.isFinite(expiry)) return;
    const timer=setTimeout(reload,Math.min(expiry-now+50,2_147_483_647));
    return ()=>clearTimeout(timer);
  },[data,isBills,reload]);
  useEffect(()=>{
    const item=focusedItem.data?.rows[0];
    if(item) setItemTarget(item);
  },[focusedItem.data]);
  useEffect(()=>{
    if(!data)return;
    const id=location.hash.slice(1);
    if(/^(case|quote|charge|item)-[a-zA-Z0-9-]{1,64}$/.test(id)||id==="billing-charges"||id==="billing-refunds")
      document.getElementById(id)?.scrollIntoView({block:"start"});
  },[data,path]);
  if(error)return <><ErrorBlock error={error}/><button type="button" onClick={reload}>{copy("Retry workspace", "重试加载工作台")}</button></>;
  if(!data)return <p role="status">{copy("Loading your account…", "正在加载账户…")}</p>;
  const addr=data.profile.warehouse_address;
  const isHome=path==="/account",isSecurity=path==="/account/security",isParcels=path==="/parcels",isOrders=path==="/orders",isHelp=path==="/support";
  const orders:Row[]=data.orders;
  const otherQuotes:Row[]=isBills?data.quotes.filter((quote:Row)=>quote.id!==requestedQuote):[];
  const linkableOrders=[...new Map([...(foundOrderOptions.owner===data.profile.receiving_code?foundOrderOptions.rows:[]),...orders].map(order=>[order.id,order])).values()]
    .filter(order=>parcelLinkStates.includes(order.state));
  const visibleOrders:Row[]=isHome?orders.slice(0,5):orderList.data?.rows??[];
  const page=Number(orderParams.get("page")??1);
  function ordersHref(target:number) {
    const params=new URLSearchParams(orderParams);
    if(target<=1) params.delete("page");
    else params.set("page",String(target));
    return "/orders"+(params.size?"?"+params:"");
  }
  function inventoryHref(page:number,filter=itemFilter,item?:string) {
    const params=new URLSearchParams();
    if(page>1) params.set("page",String(page));
    if(filter!=="in_warehouse") params.set("filter",filter);
    if(item) params.set("item",item);
    return "/items"+(params.size?"?"+params:"");
  }
  function refreshInventory() {inventory.reload();reload();}
  const visibleItems:Row[]=inventory.data?.rows??[];
  const itemCounts=inventory.data?.summary;
  const parcelRows:Row[]=parcelList.data?.rows??[];
  return <>
    {data.email_delivery?.banner_message&&<div className="notice" role="alert"><strong>{data.email_delivery.banner_message}</strong>{data.email_delivery.masked_email?` (${data.email_delivery.masked_email})`:""}. {copy("Updates are available in your notifications.", "可在消息通知中查看最新动态。")} <Link href="/account/security">{copy("Update account email →", "更新账户邮箱 →")}</Link></div>}
    {isHome&&<>
      <div className="page-head row">
        <div><h1>{copy("Workspace Overview", "客户工作台")}</h1><p className="muted">{copy("Priority actions, active inspections, completed reports and your China warehouse receiving address.", "查看待办、质检进度、已发布报告和仓库收件地址。")}</p></div>
        <div className="head-actions">
          <Link className="button sm" href="/parcels">{copy("Register Parcel", "登记包裹")}</Link>
          <Link className="button sm" href="/reports">{copy("Published Reports", "已发布报告")}</Link>
          <Link className="button sm" href="/account/security">{copy("Profile & security", "账户与安全")}</Link>
          <Link className="button primary sm" href="/orders/new">{copy("+ Create Inspection", "新建质检委托")}</Link>
        </div>
      </div>
      {homeActions.error&&<><ErrorBlock error={homeActions.error}/><button type="button" onClick={homeActions.reload}>{copy("Retry actions", "重试加载待办")}</button></>}
      {!homeActions.data&&!homeActions.error&&<p role="status">{copy("Loading actions…", "正在加载待办…")}</p>}
      {(homeActions.data?.rows?.length??0)>0&&<div className="order-next" role="status">
        <div><h2>{copy(`Action required (${homeActions.data!.rows.length})`, `待办事项（${homeActions.data!.rows.length}）`)}</h2><ul className="workspace-actions-list">{homeActions.data!.rows.slice(0,4).map((action:Row)=>
          <li key={action.kind+action.id+action.order_public_no}><Link href={customerActionHref(action)}><strong>{locale==="zh-CN"?"查看待办":actionTitles[action.state]??"Review action"}</strong></Link>
            {action.order_public_no&&<span className="code"> · {action.order_public_no}</span>}
            {action.summary&&<span className="small muted"> — {action.summary}</span>}
            {action.amount_cents!=null&&<span className="small"> ({usd(action.amount_cents)})</span>}
            {action.reference&&action.reference!==action.order_public_no&&<span className="code"> · {action.reference}</span>}</li>)}</ul></div>
        <div className="actions"><Link className="button primary sm" href="/actions">{copy("Review actions →", "查看待办 →")}</Link></div>
      </div>}
      <div className="metric-strip" aria-label={copy("Account summary", "账户概览")}>
        <Link className="metric" href="/orders"><span>{copy("Active Inspections", "进行中的质检")}</span><strong>{data.summary.active_inspections}</strong><small>{copy("Submitted inspections still open", "已提交且尚未结案")}</small></Link>
        <Link className="metric" href="/parcels"><span>{copy("Parcels", "待签收包裹")}</span><strong>{data.summary.awaiting_check_in}</strong><small>{copy(`Awaiting check-in · ${data.summary.checked_in} received`, `待仓库签收 · 已签收 ${data.summary.checked_in} 件`)}</small></Link>
        <Link className="metric" href="/items"><span>{copy("Items Awaiting Instructions", "待处置实物")}</span><strong>{data.summary.awaiting_instructions}</strong><small>{copy(`${data.summary.in_custody} items in storage`, `在库保管 ${data.summary.in_custody} 件`)}</small></Link>
        <Link className="metric" href="/account/billing"><span>{copy("Quotes Awaiting Approval", "待确认报价")}</span><strong>{data.summary.pending_quotes}</strong><small>{copy("Inspection, shipping and storage quotes", "质检、运输和仓储报价")}</small></Link>
      </div>
    </>}
    {isSecurity&&<AccountSecurity receivingCode={data.profile.receiving_code}/>}
    {isOrders&&<div className="page-head row"><div><h1>{copy("Inspection orders","质检订单")}</h1>
      <p className="muted">{copy("Search by order number, SKU or seller tracking, monitor intake reconciliation, or continue an existing draft.",
        "按订单号、SKU 或卖家运单号搜索，查看收货核对进度，或继续填写草稿。")}</p></div>
      <Link className="button primary" href="/orders/new">{copy("New inspection","新建质检委托")} <span aria-hidden="true">→</span></Link></div>}
    {isHome&&(()=>{
      const inProgress=orders.filter((o:Row)=>!["closed","cancelled","report_ready","action_pending"].includes(o.state));
      const completed=orders.filter((o:Row)=>["report_ready","action_pending","closed"].includes(o.state));
      const renderHomeRow=(o:Row)=>{
        const nextAction=orderNextAction(o);
        const lineSummary=[
          o.item_count!=null?`${o.item_count} units`:null,
          o.arrived_item_count>0?`${o.arrived_item_count}/${o.item_count} logged`:null,
          o.identified_item_count>0?`${o.identified_item_count} identified`:null,
        ].filter(Boolean).join(" · ");
        return [
          <Link className="code" href={"/orders/"+o.public_no}>{o.public_no}</Link>,
          <div className="cell-stack"><span>{o.service_title??"—"}</span>{lineSummary&&<small>{lineSummary}</small>}</div>,
          <div className="cell-stack">
            <Tag tone={o.state==="on_hold"?"red":["report_ready","action_pending"].includes(o.state)?"green":o.state==="draft"?"gray":"blue"}>{label(o.state)}</Tag>
            {o.has_intake_discrepancy&&<small className="bad">{copy("Intake discrepancy", "收货差异")}</small>}
          </div>,
          <Link className="small" href={nextAction.href}>{nextAction.label} →</Link>,
        ];
      };
      return <>
        <Panel title={copy(`In-progress orders (${inProgress.length})`, `进行中的订单（${inProgress.length}）`)}>
          {inProgress.length?<Table headers={locale==="zh-CN"?["订单","服务与数量","质检状态","下一步"]:["Order","Service & counts","Inspection status","Next action"]} rows={inProgress.slice(0,5).map(renderHomeRow)}/>:<Empty>{copy("No active inspections right now. Start one from New Inspection.", "暂无进行中的质检，可新建质检委托。")}</Empty>}
          <Link href="/orders">{copy("View all orders →", "查看全部订单 →")}</Link>
        </Panel>
        {completed.length>0&&<Panel title={copy(`Recently completed (${completed.length})`, `近期完成（${completed.length}）`)}>
          <Table headers={locale==="zh-CN"?["订单","服务与数量","状态","下一步"]:["Order","Service & counts","Status","Next action"]} rows={completed.slice(0,3).map(renderHomeRow)}/>
        </Panel>}
      </>;
    })()}
    {isOrders&&<Panel title={copy("Your orders","我的订单")}>
      <>
        <div className="actions" style={{marginBottom:10}}>
          <Link className="button sm" href="/quotes">{copy("Structured Manual Quotes & Claims →","人工报价与认领 →")}</Link>
        </div>
        <div className="actions workspace-filters" style={{marginTop:0,marginBottom:12}} role="group" aria-label={copy("Quick order status presets","按订单状态快速筛选")}>
          {[
            ["","All orders"],
            ["awaiting_payment","Awaiting payment"],
            ["awaiting_samples","Awaiting items"],
            ["samples_ready","Samples ready"],
            ["inspecting","Inspecting"],
            ["qa_review","Under review"],
            ["report_ready","Report ready"],
            ["on_hold","On hold"],
          ].map(([st,lbl])=>{
            const active=(orderParams.get("state")??"")===st;
            const nextParams=new URLSearchParams(orderParams);
            nextParams.delete("page");
            if(st) nextParams.set("state",st); else nextParams.delete("state");
            return <Link key={st||"all"} aria-current={active?"true":undefined} className={active?"button sm primary":"button sm"} href={"/orders"+(nextParams.size?"?"+nextParams:"")}>{st?copy(lbl,orderListStateZh[st]):copy(lbl,"全部订单")}</Link>;
          })}
        </div>
        <form className="form inline-form" key={orderParams.toString()} onSubmit={event=>{
          event.preventDefault();
          const fields=new FormData(event.currentTarget);
          const params=new URLSearchParams();
          for(const key of ["q","state"]) {
            const value=text(fields,key);
            if(value) params.set(key,value);
          }
          router.push("/orders"+(params.size?"?"+params:""));
        }}>
          <label>{copy("Order, SKU, or tracking","订单号、SKU 或运单号")}<input name="q" type="search" maxLength={68} defaultValue={orderParams.get("q")??""} placeholder={copy("QW-..., SKU, or tracking…","输入订单号、SKU 或运单号…")}/></label>
          <label>{copy("Status","订单状态")}<select name="state" defaultValue={orderParams.get("state")??""}><option value="">{copy("All statuses","全部状态")}</option>
            {Object.keys(orderNext).map(state=><option key={state} value={state}>{copy(label(state),orderListStateZh[state])}</option>)}
            <option value="closed">{copy("Closed",orderListStateZh.closed)}</option>
          </select></label>
          <button type="submit" className="button">{copy("Apply filters","应用筛选")}</button>
          {orderParams.size>0&&<Link href="/orders">{copy("Clear filters","清除筛选")}</Link>}
        </form>
      </>
      {orderList.denied||orderList.error?<><ErrorBlock error={orderList.denied
        ?copy("Cannot access orders. Check your sign-in and account permissions.","无法查看订单，请检查登录状态和账户权限。")
        :copy(orderList.error,orderList.interrupted||orderList.error==="Connection interrupted. Check your connection and try again."
          ?"网络连接中断，未能加载订单。请检查网络后重试。":"未能加载订单，请稍后重试。")}/>
        <button type="button" onClick={orderList.reload}>{copy("Retry orders","重新加载订单")}</button></>
        :!orderList.data?<p role="status">{copy("Loading orders…","正在加载订单…")}</p>:<>
      {visibleOrders.length?<Table headers={locale==="zh-CN"?["订单号","服务与收货数量","质检状态","付款","报告","更新时间","下一步"]:
        ["Order","Service & intake counts","Inspection status","Payment","Report","Updated","Next action"]} rows={visibleOrders.map(o=>{
        const nextAction=orderNextAction(o),links=customerLinks(o.public_no,orderFilters);
        const logged=o.arrived_item_count??0;
        const identified=o.identified_item_count??0;
        const expected=o.item_count??0;
        const lineSummary=[
          o.expected_lines_count>1?copy(`${o.expected_lines_count} lines`,`${o.expected_lines_count} 行明细`):null,
          expected?copy(`Expected ${expected}`,`预计 ${expected} 件`):null,
          o.parcel_count>0?copy(`${o.parcel_count} ${o.parcel_count===1?"parcel":"parcels"}`,`${o.parcel_count} 个包裹`):null,
          logged>0||identified>0?copy(`${logged} logged · ${identified} identified`,`已登记 ${logged} 件 · 已核对 ${identified} 件`):null,
        ].filter(Boolean).join(" · ");
        const serviceType=locale==="zh-CN"&&Object.hasOwn(orderListServiceZh,o.service_code)?orderListServiceZh[o.service_code]:null;
        const service=<div className="cell-stack"><span>{serviceType??o.service_title??"—"}</span>
          {serviceType&&o.service_title&&o.service_title!==serviceType&&<small>{o.service_title}</small>}
          {lineSummary&&<small>{lineSummary}</small>}</div>;
        const statusCell=<div className="cell-stack">
          <Tag tone={o.state==="on_hold"?"red":["report_ready","action_pending"].includes(o.state)?"green":o.state==="draft"?"gray":"blue"}>{Object.hasOwn(orderListStateZh,o.state)?copy(label(o.state),orderListStateZh[o.state]):copy("Pending verification","状态待核实")}</Tag>
          {o.has_intake_discrepancy&&<Tag tone="yellow">{copy("Discrepancy","收货差异")}</Tag>}
        </div>;
        return [
          <Link className="code" href={links.detail}>{o.public_no}</Link>,
          service,
          statusCell,
          o.scope_payment?<Tag tone="yellow">{Object.hasOwn(scopePaymentLabels,o.scope_payment.state)?copy(scopePaymentLabels[o.scope_payment.state],orderListSupplementZh[o.scope_payment.state]):copy("Pending verification","补款状态待核实")}</Tag>:
            o.payment_state?<Tag tone={o.payment_state==="paid"?"green":o.payment_state==="processing"?"yellow":"outline"}>{copy(label(o.payment_state),billLabel(o.payment_state))}</Tag>:o.state==="draft"?<span className="muted small">{copy("Not submitted","未提交")}</span>:"—",
          o.business_report_state?<Link className="code-btn" href={links.businessReports}>
            {o.business_report_state==="partial"?copy("Partial report ready","部分报告已发布"):copy("Published reports","已发布报告")}</Link>:
            o.report_version?<Link className="code-btn" href={links.legacyReport}>v{o.report_version}</Link>:<span className="muted small">{copy("Pending","待发布")}</span>,
          stamp(o.updated_at??o.created_at),
          <Link className="small" href={o.state==="draft"&&!o.scope_payment?nextAction.href:links.onOrder(nextAction.href)}>{copy(nextAction.label,orderListActionZh[nextAction.label]??"查看订单")} →</Link>,
        ];
      })}/>:<Empty>{orderParams.size?copy("No orders match your filters.","没有符合筛选条件的订单。"):
        copy("You haven't created an inspection yet. Start one from New Inspection.","暂无质检订单。点击上方「新建质检委托」即可开始。")}</Empty>}
      {(page>1||orderList.data.has_more)&&<nav className="actions" aria-label={copy("Order pages","订单分页")}>
        {page>1&&<Link className="button" href={ordersHref(page-1)}>{copy("Previous page","上一页")}</Link>}
        <span>{copy(`Page ${page}`,`第 ${page} 页`)}</span>
        {orderList.data.has_more&&<Link className="button" href={ordersHref(page+1)}>{copy("Next page","下一页")}</Link>}
      </nav>}
      </>}
    </Panel>}
    {isHome&&<Panel title={copy("China warehouse receiving address","中国仓库收件地址")} subtitle={copy("Include your permanent receiving code on the seller’s shipping label.","请在卖家运单上保留您的专属收件码。")}
      badge={demo?<Tag tone="yellow">{copy("Test address", "测试地址")}</Tag>:addr?<Tag tone="green">{copy("Current address", "当前地址")}</Tag>:undefined}>
      {demo&&<div className="demo-address-alert" role="note">
        <strong>{copy("Sandbox / Test Warehouse Address — Do Not Ship Real Commercial Cargo", "测试仓库地址，请勿用于真实发货")}</strong>
        <p className="small" style={{margin:"4px 0 0"}}>
          {copy("This address is for the test workspace.", "此地址仅供测试工作区使用。")} <span className="mono">{data.profile.receiving_code}</span>
        </p>
      </div>}
      {data.warehouse_address_changed_at&&<p className="notice" role="status">{copy(`The warehouse address changed on ${stamp(data.warehouse_address_changed_at)}. Use the address below for new shipments.`, `仓库地址已于 ${stamp(data.warehouse_address_changed_at)} 更新，新寄送请使用下方地址。`)}</p>}
      <div className="receiving-code"><span className="small muted">{copy("Permanent Personal Receiving Code", "永久专属收件码")}</span><strong className="code">{data.profile.receiving_code}</strong></div>
      {addr?(()=>{
        const fullAddrZh=`${addr.address_zh}@${data.profile.receiving_code}@【QCW质检仓·勿删】`;
        const fullCopyLine=`${addr.recipient}，${addr.phone}，${fullAddrZh}`;
        return <>
        <dl className="def" style={{marginBottom:12}}>
          <dt>{copy("Chinese Shipping Address (Paste Directly into 1688 / Taobao / Seller Order)", "中文收件地址，可直接复制到卖家订单")}</dt>
          <dd style={{fontSize:"1rem",lineHeight:1.6}}>{fullCopyLine}</dd>
          <dd className="small muted" style={{marginTop:6,fontWeight:400}}>
            {copy("Recipient", "收件人")} · <strong style={{color:"var(--ink)"}}>{addr.recipient}</strong> &nbsp;·&nbsp; {copy("Phone", "电话")} · <strong style={{color:"var(--ink)"}}>{addr.phone}</strong> &nbsp;·&nbsp; {copy("Address", "地址")} · <strong style={{color:"var(--ink)"}}>{fullAddrZh}</strong>
          </dd>
        </dl>
        <div className="actions">
          <Action primary run={async()=>{
            await navigator.clipboard.writeText(fullCopyLine);
            setAddressCopied(true);
          }}>{copy("Copy Chinese shipping address", "复制中文收件地址")}</Action>
          {addressCopied&&<span role="status">{copy("Address copied.", "地址已复制。")}</span>}
          <Link className="button sm" href="/parcels">{copy("Register seller tracking →", "登记卖家运单 →")}</Link>
          <Link className="button sm" href="/items">{copy("Manage warehouse items →", "查看在库实物 →")}</Link>
        </div>
      </>;
      })():<Empty>{copy("The warehouse address is awaiting configuration.", "仓库收件地址待配置。")}</Empty>}
      {next&&<Link className="button primary" href={next}>{copy("Continue to your selected page", "继续前往选定页面")}</Link>}
    </Panel>}
    {isHome&&<RecentUpdates notices={data.notices} onRead={reload}/>}
    {isHome&&<ProfilePreferences/>}
    {isHome&&<B2bCompanyProfile/>}
    {isParcels&&<><div className="page-head"><h1>Parcels</h1><p className="muted">Register the seller’s tracking number, link parcels to orders, and inspect carrier events vs warehouse check-in status.</p></div>
    <details className="card" open={Boolean(parcelOrder)||undefined}>
      <summary>Register incoming parcel</summary>
      {parcelOrder&&preferredParcelOrder.error&&<><ErrorBlock error={preferredParcelOrder.error}/><button type="button" onClick={preferredParcelOrder.reload}>Retry requested order</button></>}
      {parcelOrder&&!preferredParcelOrder.data&&!preferredParcelOrder.error&&<p role="status">Loading the requested order…</p>}
      {preferredParcelOrder.data&&!parcelLinkStates.includes(preferredParcelOrder.data.state)&&(
        parcelOrder&&["queued","inspecting"].includes(preferredParcelOrder.data.state)
          ? <p className="notice"><Link href={"/orders/"+encodeURIComponent(parcelOrder)+"/send-items"}>{copy("在此订单继续登记入仓包裹", "Continue registering inbound parcels on this order")}</Link></p>
          : <p className="notice">{copy("此订单不再接收入仓包裹。", "The requested order is no longer accepting parcels.")}</p>
      )}
      {carriers.error?<><ErrorBlock error={carriers.error}/><button type="button" onClick={carriers.reload}>Retry carriers</button></>:
        !carriers.data?<p role="status">Loading carriers…</p>:
        <InboundParcelForm address={addr} carriers={carriers.data.carriers} orders={linkableOrders} preferredOrder={parcelOrder}
          onSave={()=>{if((parcelTab!=="all"&&parcelTab!=="incoming")||parcelPage>1)selectParcelTab("all");parcelList.reload();reload();}}/>}
    </details>
    <details className="card">
      <summary>Find an older order to link</summary>
      <div className="form">
        <label>Order number to find<input type="search" maxLength={68} value={orderSearchInput} onChange={event=>setOrderSearchInput(event.target.value)}
          onKeyDown={event=>{if(event.key==="Enter"&&orderSearchInput.trim()){event.preventDefault();setOrderSearch({query:orderSearchInput.trim(),page:1});}}}/></label>
        <button type="button" className="button" disabled={!orderSearchInput.trim()} onClick={()=>setOrderSearch({query:orderSearchInput.trim(),page:1})}>Find order</button>
        {parcelOrderLookup.error&&<><ErrorBlock error={parcelOrderLookup.error}/><button type="button" onClick={parcelOrderLookup.reload}>Retry order search</button></>}
        {orderSearch&&!parcelOrderLookup.data&&!parcelOrderLookup.error&&<p role="status">Loading matching orders…</p>}
        {parcelOrderLookup.data&&!parcelOrderLookup.error&&<>
          <p role="status">{parcelOrderLookup.data.rows.filter((order:Row)=>parcelLinkStates.includes(order.state)).length} matching orders on this page are available in the order choices below.</p>
          {(orderSearch!.page>1||parcelOrderLookup.data.has_more)&&<nav className="actions" aria-label="Order match pages">
            {orderSearch!.page>1&&<button type="button" onClick={()=>setOrderSearch(current=>current&&({...current,page:current.page-1}))}>Previous order matches</button>}
            <span>Page {orderSearch!.page}</span>
            {parcelOrderLookup.data.has_more&&<button type="button" onClick={()=>setOrderSearch(current=>current&&({...current,page:current.page+1}))}>Next order matches</button>}
          </nav>}
        </>}
      </div>
    </details>
    <div className="actions workspace-filters" aria-label="Parcel filters">
      {parcelTabs.map(([key,title])=>{
        const count=parcelList.data?.counts?.[key];
        return <button type="button" key={key} aria-pressed={parcelTab===key} className={parcelTab===key?"button primary":"button"}
          onClick={()=>selectParcelTab(key)}>{title}{count!=null?` (${count})`:""}</button>;
      })}
    </div>
    {parcelList.error&&<><ErrorBlock error={parcelList.error}/><button className="button sm" onClick={parcelList.reload}>Retry parcels</button></>}
    {!parcelList.data&&!parcelList.error&&<p role="status">Loading parcels…</p>}
    {parcelList.data&&parcelTab!=="outgoing"&&<Panel title={parcelTab==="received"?"Warehouse receipts":parcelTab==="attention"?"Parcels needing attention":parcelTab==="all"?"All inbound parcels":"Incoming parcels"}>
      <Table headers={["Inbound tracking","Linked orders","Warehouse status","Carrier status"]} rows={parcelRows.map((a:Row)=>{
        const linkedNos:string[]=a.order_numbers??[];
        const candidates=linkableOrders.filter(o=>!linkedNos.includes(o.public_no));
        return [
          <div className="actions">
            <CodeButton code={a.tracking_norm} title="Preview tracking timeline" onClick={()=>setTrackTarget({kind:"parcels",id:a.id,code:a.tracking_norm})}/>
            <Link className="small muted" href={"/parcels/"+a.id}>Page →</Link>
          </div>,
          <div className="cell-stack">
            <div className="actions">{linkedNos.length?linkedNos.map((no:string)=><Link key={no} className="code-btn" href={"/orders/"+no}>{no}</Link>):<span className="muted">Unlinked</span>}</div>
            {a.declared_item_count>0&&<small>{a.declared_item_count} expected {a.declared_item_count===1?"item":"items"}{a.declared_suppliers?.length?` · ${a.declared_suppliers.join(", ")}`:""}</small>}
            {Array.isArray(a.declared_line_breakdown)&&a.declared_line_breakdown.length>0&&<div className="small muted">
              {a.declared_line_breakdown.slice(0,4).map((line:Row)=>[line.sku_code||line.product_name,line.color_declared,line.size_label].filter(Boolean).join("/")+` ×${line.qty}`).join(" · ")}
              {a.declared_line_breakdown.length>4&&` +${a.declared_line_breakdown.length-4} more`}
            </div>}
            {candidates.length>0&&<details className="small">
              <summary style={{cursor:"pointer"}}>+ Link to order</summary>
              <Form label="Link" run={async f=>{
                await request(`/me/parcels/${a.id}/link-order`,"POST",{order_id:text(f,"order_id")});
                parcelList.reload();
                reload();
              }}>
                <Select name="order_id" label="Order" choices={candidates.map(o=>({id:o.id,label:`${o.public_no} (${label(o.state)})`}))}/>
              </Form>
            </details>}
          </div>,
          <div className="cell-stack">
            <span>{label(a.warehouse_state??"awaiting_warehouse")}{a.package_code?` · ${a.package_code}`:""}</span>
            {(a.logged_item_count!=null||a.received_quantity!=null)&&(()=>{
              const logged=a.logged_item_count??a.received_quantity;
              const mismatch=a.declared_item_count>0&&logged!==a.declared_item_count;
              const outerTag=a.outer_condition?String(a.outer_condition).toLowerCase():null;
              const openPhotos:string[]=Array.isArray(a.open_media_ids)?a.open_media_ids:[];
              return <>
                <small>{logged} logged at warehouse{a.declared_item_count>0?` vs ${a.declared_item_count} expected`:""}</small>
                {mismatch&&<Tag tone="yellow">Quantity discrepancy ({logged}/{a.declared_item_count})</Tag>}
                {outerTag&&outerTag!=="intact"&&<Tag tone="red">Outer box: {label(outerTag)}</Tag>}
                {openPhotos.length>0&&<Link className="small" href={`/parcels/${a.id}#open-box-photos`}>Open-box photos ({openPhotos.length}) →</Link>}
                {mismatch&&linkedNos[0]&&<Link className="small" href={`/orders/${linkedNos[0]}#intake-reconciliation`}>Resolve discrepancy →</Link>}
              </>;
            })()}
          </div>,
          label(a.transport_state),
        ];
      })} empty="No parcels match this view."/>
    </Panel>}
    {parcelList.data&&parcelTab==="outgoing"&&<Panel title={copy("Outbound parcels","发出包裹")}>
      <Table headers={locale==="zh-CN"?["签收记录或运单","批次","处置方式","仓库交接时间",""]:["Receipt or waybill","Batch","Handling","Warehouse handover",""]} rows={parcelRows.map(s=>{
        const view=shipmentPresentation(s,locale);
        return [
          <CustomerShipmentLink shipment={s} locale={locale} onPreview={setTrackTarget} withMethod={false}/>,
          s.batch_id?<CodeButton code={`#${String(s.batch_id).slice(0,8)}`} onClick={()=>setBatchTarget(s.batch_id)}/>:"—",
          view.method,
          stamp(view.handedAt),
          <Link className="small" href={"/shipments/"+s.id}>{copy("Details","详情")} →</Link>,
        ];
      })} empty={copy("No outbound shipments yet.","暂无发出包裹。")}/>
    </Panel>}
    {parcelList.data&&(parcelPage>1||parcelList.data.has_more)&&<nav className="actions" aria-label="Parcel pages">
      {parcelPage>1&&<Link className="button" href={parcelPageHref(parcelPage-1)}>Previous page</Link>}
      <span>Page {parcelPage}</span>
      {parcelList.data.has_more&&<Link className="button" href={parcelPageHref(parcelPage+1)}>Next page</Link>}
    </nav>}
    {parcelTab==="attention"&&<ParcelOwnershipReviews carriers={carriers.data?.carriers} carrierError={carriers.error}
      onReloadCarriers={carriers.reload} page={claimPage}/>}
    </>}
    {isItems&&<><div className="page-head"><h1>Warehouse items</h1><p className="muted">Click any item code, tracking number or dispatch batch to inspect details, or submit batch handling instructions below.</p>
      <Link className="button primary sm" href="/shipments">{copy("Request shipment or consolidation","提交出库 / 合箱申请")}</Link></div>
    <div className="metric-strip" aria-label="Items summary">
      {[
        ["In warehouse custody",inventory.data?.custody_summary?.in_warehouse??itemCounts?.total??"—",inventory.data?.custody_summary?.pending_identification?`${inventory.data.custody_summary.pending_identification} pending SKU scan`:"Physically held in warehouse"],
        ["Awaiting or in inspection",itemCounts?.inspection??"—","SKU-identified & scheduled"],
        ["Awaiting instructions",itemCounts?.handling??"—","Ready for return / forward / retain"],
        ["Active reference samples",itemCounts?.reference??"—","Sealed Golden Samples"],
      ].map(([name,value,hint])=><div className="metric" key={String(name)}><span>{name}</span><strong>{value}</strong><small>{hint}</small></div>)}
    </div>
    {handlingItems.length>0&&<div className="customer-selection-tools" role="region" aria-label="Selected item actions">
      <strong>{handlingItems.length} selected</strong><a className="button primary" href="#item-instructions">Review instructions</a>
    </div>}
    {(inventory.data?.awaiting_arrival_orders?.length??0)>0&&<Panel title="Awaiting warehouse arrival" subtitle="Paid orders whose items have not yet completed physical warehouse intake check-in.">
      <Table
        headers={["Order","Status","Physically received / Expected","Action"]}
        rows={(inventory.data?.awaiting_arrival_orders??[]).map((ord:Row)=>[
          <Link className="code" href={"/orders/"+ord.public_no}>{ord.public_no}</Link>,
          <Tag tone={ord.state==="on_hold"?"red":"blue"}>{label(ord.state)}</Tag>,
          <div className="cell-stack">
            <span>{ord.physically_received_units??ord.arrived_units??0} / {ord.expected_units??0} received</span>
            {(ord.identified_units??0)>0&&<small className="muted">{ord.identified_units} SKU-identified</small>}
          </div>,
          ord.parcel_registration_due
            ?<Link className="button sm primary" href={`/orders/${ord.public_no}/parcels`}>Register seller waybill →</Link>
            :<Link className="small" href={`/orders/${ord.public_no}`}>View order →</Link>,
        ])}
      />
    </Panel>}
    <Panel title="Your items">
      <div className="row between flexwrap" style={{gap:10,marginBottom:8}}>
        <label>Show items <select value={itemFilter} onChange={event=>router.push(inventoryHref(1,event.target.value),{scroll:false})}>
          <option value="in_warehouse">In warehouse custody ({inventory.data?.custody_summary?.in_warehouse??itemCounts?.total??0})</option>
          <option value="all">All items incl. shipped &amp; closed ({itemCounts?.total??0})</option>
          <option value="inspection">Awaiting or in inspection ({itemCounts?.inspection??0})</option>
          <option value="inspected">Inspection complete ({itemCounts?.inspected??0})</option>
          <option value="handling">Awaiting instructions ({itemCounts?.handling??0})</option>
          <option value="reference">Active Golden Samples ({itemCounts?.reference??0})</option>
        </select></label>
        {(inventory.data?.custody_summary?.shipped_or_closed??0)>0&&itemFilter==="in_warehouse"&&(
          <Link className="small" href={inventoryHref(1,"all")} scroll={false}>
            View {inventory.data?.custody_summary?.shipped_or_closed} shipped or closed item(s) →
          </Link>
        )}
      </div>
      {itemCounts&&<p className="small muted">{itemCounts.inspected} {itemCounts.inspected===1?"item has":"items have"} completed inspection. Free 30-day storage begins after report publication.</p>}
      {focusedItem.error&&<><ErrorBlock error={focusedItem.error}/><button type="button" onClick={focusedItem.reload}>Retry item details</button></>}
      {requestedItem&&!focusedItem.data&&!focusedItem.error&&<p role="status">Loading selected item…</p>}
      {inventory.error&&<><ErrorBlock error={inventory.error}/><button className="button sm" onClick={inventory.reload}>Retry inventory</button></>}
      {!inventory.data&&!inventory.error&&<p role="status">Loading items…</p>}
      {!!visibleItems.length&&<div className="customer-inventory-table"><Table headers={["Item","Inbound / Package","Order & inspection","Custody & identity","Storage through","Reference / Dispatch","Next action"]} rows={visibleItems.map((w:Row)=>[
        <div className="row" style={{gap:8,alignItems:"center"}}>
          {w.thumbnail_media_id&&<img src={"/api/v1/media/"+w.thumbnail_media_id} alt={w.code} className="thumb" style={{width:38,height:38,objectFit:"cover",borderRadius:6,flexShrink:0}} loading="lazy"/>}
          <div className="cell-stack">
            <div id={"item-"+w.code}><CodeButton code={w.code} onClick={()=>setItemTarget(w)}/></div>
            {(w.product_name||w.declared_fields?.name||w.sku_code)&&<small>
              <strong>{w.product_name??w.declared_fields?.name??w.sku_code}</strong>{" "}
              {[w.sku_code&&w.product_name?w.sku_code:null,w.declared_fields?.color_declared,w.declared_fields?.size_label].filter(Boolean).join(" · ")}
            </small>}
            {(w.supplier_alias||w.declared_fields?.supplier_alias)&&<small className="muted">Supplier: {w.supplier_alias??w.declared_fields?.supplier_alias}</small>}
            {w.components?.length>0&&<small className="muted">Components: {w.components.map((c:Row)=>c.code).join(", ")}</small>}
          </div>
        </div>,
        <div className="cell-stack">
          <span className="code">{w.package_code??"—"}</span>
          {w.inbound_advice_id&&w.inbound_tracking_norm&&<small><CodeButton code={w.inbound_tracking_norm} onClick={()=>setTrackTarget({kind:"parcels",id:w.inbound_advice_id,code:w.inbound_tracking_norm})}/></small>}
        </div>,
        <div className="cell-stack">{w.order_no?<Link className="code-btn" href={"/orders/"+w.order_no}>{w.order_no}</Link>:<span>Uncommissioned</span>}
          <Tag tone={w.identity_state==="quarantined"?"red":w.identity_state==="mismatch"||w.identity_state==="pending"?"yellow":w.inspection_stage==="inspected"?"green":w.inspection_stage==="in_inspection"?"blue":"outline"}>{itemInspectionLabel(w)}</Tag>
          {w.order_no&&<small>Order: {label(w.order_state)}</small>}</div>,
        <div className="cell-stack">
          <span>{w.identity_state==="quarantined"?"Quarantined":label(w.custody_state)}</span>
          {w.identity_state&&w.identity_state!=="identified"&&<small className="muted">{w.identity_state==="pending"?"Pending SKU verification":label(w.identity_state)}</small>}
        </div>,
        w.storage_until?stamp(w.storage_until):<span className="small muted">{copy("No expiry date yet. After report publication, the storage policy confirmed for this order applies.","暂无到期日。正式报告发布后，以本单已确认的仓储政策为准。")}</span>,
        <div className="cell-stack">
          {w.reference_sample&&<span>{
            w.reference_sample.state==="pending_safe_storage"
              ?`Pending safe storage${w.reference_sample.seal_code?` · Seal ${w.reference_sample.seal_code}`:""}`
              :`${w.reference_sample.state==="active"?(w.reference_sample.expired?"Expired":"Active"):"Released"}${w.reference_sample.seal_code?` · Seal ${w.reference_sample.seal_code}`:""}${w.reference_sample.in_use?" · In comparison":""}`
          }</span>}
          {w.active_batch_id&&<small><CodeButton code={`Batch #${String(w.active_batch_id).slice(0,8)}`} onClick={()=>setBatchTarget(w.active_batch_id)}/></small>}
          {w.outbound_shipment?.id&&<small><CustomerShipmentLink shipment={w.outbound_shipment} locale={locale} onPreview={setTrackTarget}/></small>}
          {!w.reference_sample&&!w.active_batch_id&&!w.outbound_shipment?.id&&"—"}
        </div>,
        w.handling_hold?<Tag tone="yellow">{handlingHoldLabel[w.handling_hold]}</Tag>:
          w.instructions.length>0?w.instructions.map((i:string)=><label key={i} className="small"><input type="checkbox" checked={batchIds.includes(i)} onChange={e=>setBatchIds(xs=>e.target.checked?[...xs,i]:xs.filter(x=>x!==i))}/> Select for shipping</label>):
          w.active_disposition?<Tag tone="outline">{label(w.active_disposition.action)}</Tag>:
          w.needs_exit_review&&["stored","received"].includes(w.custody_state)?
            (w.exit_order_no||w.order_no?<Link className="button sm" href={`/orders/${encodeURIComponent(w.exit_order_no??w.order_no)}/send-items?exitItem=${encodeURIComponent(w.code)}#early-exit`}>
              {copy("Request an early return or forwarding","申请报告前退寄")}</Link>:<ContactSupport kind="item" reference={w.code}/>):
          canChooseHandling(w)?<label className="small">
            <input type="checkbox" aria-label={`Select ${w.code} for handling`} checked={handlingItems.some(row=>row.item_id===w.item_id)}
              onChange={e=>setHandlingItems(rows=>e.target.checked?[...rows,w]:rows.filter(row=>row.item_id!==w.item_id))}/> Select for handling
          </label>:w.identity_state==="pending"&&w.order_no?<small className="muted">Pending intake verification</small>:"—",
      ])}/></div>}
      {inventory.data&&!visibleItems.length&&<Empty>{itemCounts?.total?"No items match this view.":"Items will appear after physical warehouse intake and ownership verification."}</Empty>}
      {inventory.data&&(itemPage>1||inventory.data.has_more)&&<nav className="actions" aria-label="Inventory pages">
        {itemPage>1&&<Link className="button sm" href={inventoryHref(itemPage-1)} scroll={false}>Previous</Link>}
        <span>Page {itemPage}</span>
        {inventory.data.has_more&&<Link className="button sm" href={inventoryHref(itemPage+1)} scroll={false}>Next</Link>}
      </nav>}
      {!!batchIds.length&&<Action primary run={async()=>{
        let batch:Row|undefined;
        try {
          const created=await request("/dispatch-batches","POST",{disposition_ids:batchIds});
          batch=created;
          setBatchIds(current=>current.filter(id=>!batchIds.includes(id)));
          await request("/dispatch-batches/"+created.batch_id+"/confirm","POST",{revision:created.revision});
        } catch(error) {
          if(batch) setBatchTarget(batch.batch_id);
          throw error;
        } finally {refreshInventory();}
      }}>Confirm selected items for quoting ({batchIds.length})</Action>}
      {data.batches.map((b:Row)=><div key={b.id} className="notice row"><span>Draft shipping batch <strong className="code">#{b.id.slice(0,8)}</strong></span><div className="actions"><CodeButton code="Inspect / Amend" onClick={()=>setBatchTarget(b.id)}/><Action run={async()=>{await request("/dispatch-batches/"+b.id+"/confirm","POST",{revision:b.revision});refreshInventory();}}>Confirm draft batch</Action></div></div>)}
    </Panel>
    {(data.active_batches??[]).length>0&&<Panel title={copy("Dispatch batches","发运批次")} subtitle={copy("Open a batch for its items, quotes and warehouse handovers.","打开批次查看实物、报价和仓库交接记录。")}>
      <Table headers={locale==="zh-CN"?["批次","处置方式","状态","实物","目的地","最新报价","签收记录或运单"]:["Batch","Handling","Status","Items","Destination","Latest quote","Receipts or waybills"]} rows={(data.active_batches??[]).map((b:Row)=>{
        const signedShipment=b.outbound_shipments.find((shipment:Row)=>shipment.pickup_receipt);
        return [
          <CodeButton code={`#${String(b.id).slice(0,8)}`} onClick={()=>setBatchTarget(b.id)}/>,
          signedShipment?shipmentPresentation(signedShipment,locale).method:label(b.action),
          <Tag>{label(b.state)}</Tag>,
          <span className="code">{(b.item_codes??[]).join(", ")||"—"}</span>,
          signedShipment?"—":<small>{b.destination_snapshot?.recipient??"—"} · {b.destination_snapshot?.address??"—"}</small>,
          b.quote_id?usd(b.quote_amount_cents):copy("Awaiting quote","待报价"),
          b.outbound_shipments.length>0?<div className="actions">{b.outbound_shipments.map((shipment:Row)=>
            <CustomerShipmentLink key={shipment.id} shipment={shipment} locale={locale} onPreview={setTrackTarget} withMethod={false}/>
          )}</div>:"—",
        ];
      })}/>
    </Panel>}
    <Panel id="reference-samples" title="Reference samples">
      <Table headers={["Item","Revision","Status","Valid through",""]} rows={(data.references??[]).map((r:Row)=>[
        <Link className="code-btn" href={inventoryHref(itemPage,itemFilter,r.code)} scroll={false}>{r.code}</Link>,`v${r.revision??1}`,
        <Tag>{r.in_use?"Locked in comparison":r.state==="active"&&r.expired?"Expired":label(r.state)}</Tag>,
        stamp(r.expires_at),
        r.state==="active"&&!r.in_use?<Action key={r.reference_id} idempotent onSettled={refreshInventory} run={async key=>{
          const t=await request("/public/terms");
          const termsId=t.terms?.find((x:Row)=>x.kind==="terms")?.id;
          if(!termsId) throw new Error("Service terms are unavailable.");
          await request("/me/reference-samples/"+r.reference_id+"/release","POST",{terms_version_id:termsId,reason:"Customer released reference sample"},key);
        }}>Release reference</Action>:r.in_use?<small>In active comparison</small>:null,
      ])} empty="No reference samples reserved yet. Use the instruction form below to reserve a stored item as a reference sample."/>
    </Panel>
    <Panel id="item-instructions" title="Request handling for items">
      {handlingNotice&&<div className="notice ok"><p role="status">{handlingNotice}</p>
        {itemFilter==="handling"&&<Link href={inventoryHref(1,"all")} scroll={false}>View items with saved instructions</Link>}
      </div>}
      {handlingItems.length?<>
        <button className="button sm" type="button" onClick={()=>setHandlingItems([])}>Clear selection</button>
        <ItemInstructionForm items={handlingItems} preselected recentDestinations={data.recent_destinations??[]}
          onSave={recorded=>{
            const ids=new Set(recorded.map(item=>item.item_id));
            setHandlingItems(rows=>rows.filter(row=>!ids.has(row.item_id)));
            setHandlingNotice("Instructions recorded for "+recorded.map(item=>item.code).join(", ")+".");
            refreshInventory();
          }}/>
      </>:<Empty>Select eligible items above to request handling.</Empty>}
    </Panel></>}
    {isBills&&<><div className="page-head"><h1>{copy("Billing","费用账单")}</h1><p className="muted">{copy("Review shipping quotes, charges and refunds for your inspections.","查看质检、发运和仓储报价、费用与退款记录。")}</p></div>
      {demo&&<div className="demo-address-alert" role="note" style={{marginBottom:12}}>
        <strong>{copy("Sandbox / Demo Billing & Checkout Mode","测试账单与模拟付款")}</strong>
        <p className="small" style={{margin:"4px 0 0"}}>{copy("Payments and receipts here are for testing. A zero-dollar authorization","此环境的付款与收据仅供测试。零金额授权")} (<code>FREE-AUTH</code>) {copy("does not charge your card.","不会扣款。")}</p>
      </div>}
      {requestedQuote&&<Panel title={copy("Fulfillment quote","发运或仓储报价")}>
        {focusedQuote.error?<><ErrorBlock error={focusedQuote.error}/><button type="button" onClick={focusedQuote.reload}>{copy("Retry","重试")}</button></>:
          !focusedQuote.data?<p role="status">{copy("Loading fulfillment quote…","正在加载报价…")}</p>:
          <FulfillmentQuote quote={focusedQuote.data} focused onUpdate={()=>{reload();focusedQuote.reload();}} onOpenBatch={setBatchTarget}/>}
      </Panel>}
    <Panel title={copy("Quotes awaiting your approval","待确认报价")}>
      {otherQuotes.map(quote=><FulfillmentQuote key={quote.id} quote={quote} onUpdate={reload} onOpenBatch={setBatchTarget}/>)}
      {data.inspectionQuotes.map((quote:Row)=><div className="card row" key={quote.id}>
        <div><strong>{copy("Inspection","质检")} · {quote.order_number}</strong><p>{billAmount(quote.amount_cents)} · {copy("Valid until","有效期至")} {stamp(quote.expires_at)}</p></div>
        <Link className="button" href={"/orders/"+quote.order_number+"#inspection-quote"}>{copy("Review inspection quote","查看质检报价")}</Link>
      </div>)}
      {!otherQuotes.length&&!data.inspectionQuotes.length&&<Empty>{focusedQuote.data?.state==="open"?copy("No other quotes to approve.","暂无其他待确认报价。"):copy("No new quotes.","暂无新报价。")}</Empty>}
    </Panel>
    {focusedCharge&&["open","processing"].includes(focusedCharge.state)&&<div id="billing-payment" className="billing-charge-anchor" tabIndex={-1}><Panel title={billLabel(focusedCharge.purpose)+copy(" payment","付款")}>
      <p className="small">{copy("Quote expires","报价有效期至")} {stamp(focusedCharge.expires_at)}</p>
      {focusedCharge.unified_dispatch_billing
        ? <p className="notice" role="status">{copy("This shipment uses unified billing. Do not pay the older quote again.","该发运使用统一账单，请勿再支付旧报价。")}{" "}
            <Link href="/shipments">{copy("Review shipment charges","查看发运费用")}</Link></p>
        : <CustomerMultiChannelPaymentPanel key={focusedCharge.charge_item_id} chargeId={focusedCharge.charge_item_id}
            quoteRevision={focusedCharge.quote_revision} amountCents={focusedCharge.amount_cents} demo={demo} onUpdated={reload}
            paymentLocked={focusedCharge.state==="processing"||Date.parse(focusedCharge.expires_at)<=Date.now()}
            onStripePay={(id,revision)=>goCheckout(id,revision,billingPaymentHref(id))}/>}
    </Panel></div>}
    <div id="billing-charges" className="billing-charge-anchor"><Panel title={copy("Payments & charges","付款与费用记录")} subtitle={copy("Inspection, shipping and storage charges. Payment is confirmed only after verification.","质检、发运和仓储费用。款项核实后才会显示为已付款。")}>
      {requestedCharge&&chargePage===1&&!focusedChargeAvailable&&<p role="status">{copy("This charge is unavailable.","此项费用暂不可用。")}</p>}
      <Table headers={locale==="zh-CN"?["费用用途","委托或批次","金额","已退款","状态","日期","详情","操作"]:["Purpose","Order / Batch","Amount","Refunded","Status","Date","Details",""]} rows={data.bills.map((b:Row)=>{
        const quoteExpired=b.state==="open"&&b.expires_at&&Date.parse(b.expires_at)<=Date.now();
        const shownState=b.inspection_payment_state??(quoteExpired?(b.unresolved_payment?"processing":"expired"):b.state);
        const inspectionPaymentLabel=({
          reconciliation:copy("Check previous payment status","核对上次付款"),expired:copy("Review expired quote","查看过期报价"),processing:copy("Track payment confirmation","跟踪付款确认"),
        } as Record<string,string>)[b.inspection_payment_state];
        const inspectionPaymentHref=b.inspection_order_number?"/orders/"+b.inspection_order_number+"/payment":null;
        const isFreeAuth=b.amount_cents===0||String(b.paid_ref??"").toUpperCase().includes("FREE-AUTH");
        const isDemoCharge=/^demo_/.test(String(b.paid_ref??""))||demo;
        return [
          <span id={"charge-"+b.charge_item_id} className="billing-charge-anchor" tabIndex={b.charge_item_id===requestedCharge?-1:undefined}>{b.scope_revision_id?copy("Supplemental inspection","追加质检"):billLabel(b.purpose)}</span>,
          (b.order_numbers??[]).length?b.order_numbers.map((no:string)=><Link key={no} className="code-btn" href={"/orders/"+no}>{no}</Link>):b.batch_id?<CodeButton code={copy("Batch #","批次 #")+b.batch_id.slice(0,8)} onClick={()=>setBatchTarget(b.batch_id)}/>:"—",
          <div className="cell-stack"><span>{billAmount(b.amount_cents)}</span>{isFreeAuth&&<small className="code muted">FREE-AUTH · {copy("No charge","免收")}</small>}</div>,
          <div className="cell-stack">
            <span>{b.refunded_cents?billAmount(b.refunded_cents):"—"}</span>
            {(b.pending_refund_cents??0)>0&&<Tag tone="yellow">{copy("Refund pending: ","待退款：")}{billAmount(b.pending_refund_cents)}</Tag>}
          </div>,
          <Tag tone={shownState==="paid"?"green":shownState==="open"?"yellow":["void","expired"].includes(shownState)?"gray":"blue"}>{
            b.refunded_cents>0?(b.refunded_cents>=(b.gross_paid_cents||b.amount_cents)?copy("Refunded","已退款"):copy("Partially refunded","部分退款")):
              isFreeAuth&&shownState==="paid"?copy("Free auth confirmed","已确认免收"):
              /^(demo_|cs_test_)/.test(b.paid_ref??"")?(b.paid_ref?.startsWith("demo_")?copy("Demo checkout confirmed","模拟付款已确认"):copy("Stripe test confirmed","Stripe 测试付款已确认")):
                shownState==="processing"&&["succeeded","partially_refunded","refunded"].includes(b.latest_attempt_state)?copy("Payment received · under review","已收到付款，待核验"):billLabel(shownState)
          }</Tag>,
          stamp(b.posted_at),
          b.receipt_available?<Action run={async()=>{
            const {receipt_url}=await request("/charges/"+b.charge_item_id+"/receipt");
            location.assign(receipt_url);
          }}>{b.paid_ref?.startsWith("cs_test_")?copy("View test receipt","查看测试收据"):demo?copy("View demo receipt","查看模拟收据"):copy("View payment receipt","查看付款收据")}</Action>:
            b.paid_ref?.startsWith("demo_")?<Tag tone="yellow">{copy("Demo checkout","模拟付款")}</Tag>:
            b.paid_ref?<span className="code mono-wrap">{b.paid_ref}</span>:
            b.latest_attempt_provider==="paypal_manual"?<div className="cell-stack">
              <Tag tone="blue">{b.latest_customer_reported_at&&b.latest_attempt_state==="requires_payment"?copy("PayPal transfer under review","PayPal 付款核验中"):
                "PayPal · "+paypalInvoiceStatus(b.latest_manual_state??b.latest_attempt_state,locale)}</Tag>
              {b.latest_external_invoice_no&&<small className="code mono-wrap">{copy("Invoice: ","账单：")}{b.latest_external_invoice_no}</small>}
            </div>:
            b.latest_attempt_state?billLabel(b.latest_attempt_state):isDemoCharge&&shownState==="open"?<Tag tone="yellow">{copy("Demo checkout","模拟付款")}</Tag>:"—",
          b.unified_dispatch_billing&&["open","processing","expired"].includes(shownState)
            ?<Link href="/shipments">{copy("Review shipment charges","查看统一发运账单")}</Link>:
          b.latest_attempt_provider==="paypal_manual"&&["requires_payment","processing","succeeded","partially_refunded"].includes(b.latest_attempt_state)
            &&["open","processing","expired"].includes(shownState)
            ?<Link href={billingPaymentHref(b.charge_item_id)}>{copy("View PayPal invoice","查看 PayPal 账单")}</Link>:
          inspectionPaymentHref&&inspectionPaymentLabel?<Link href={inspectionPaymentHref}>{inspectionPaymentLabel}</Link>:
          quoteExpired
            ?(b.unresolved_payment?<span>{copy("Payment confirmation pending","等待付款确认")}</span>:
              b.purpose==="dispatch"&&b.batch_id?<CodeButton code={copy("Review dispatch batch","查看发运批次")} onClick={()=>setBatchTarget(b.batch_id)}/>:
              b.purpose==="storage"&&b.storage_item_code?<Link href={"/items?item="+encodeURIComponent(b.storage_item_code)}>{copy("Review stored item","查看在库实物")}</Link>:<span>{copy("Quote expired","报价已过期")}</span>)
            :shownState==="open"?<Link href={billingPaymentHref(b.charge_item_id)}>{copy("Payment options","付款方式")}</Link>:
            b.scope_revision_id&&b.order_numbers?.[0]?<Link href={inspectionScopePath(b.order_numbers[0],b.scope_revision_id)}>{copy("Review scope charge","查看追加费用")}</Link>:null
        ];
      })} empty={copy("No charges yet.","暂无费用记录。")}/>
      {(chargePage>1||data.has_more_charges)&&<nav className="actions" aria-label={copy("Charge pages","费用记录分页")}>
        {chargePage>1&&<Link className="button" href={billingPageHref("charge",chargePage-1)}>{copy("Previous page","上一页")}</Link>}
        <span>{copy("Page ","第 ")}{chargePage}{copy(""," 页")}</span>
        {data.has_more_charges&&<Link className="button" href={billingPageHref("charge",chargePage+1)}>{copy("Next page","下一页")}</Link>}
      </nav>}
    </Panel></div><div id="billing-refunds" className="billing-charge-anchor"><Panel title={copy("Refunds","退款记录")} subtitle={copy("Platform fee refunds issued by QC Warehouse. Seller refunds are handled on your seller's platform and are not shown here.","仅显示 QC Warehouse 服务费用的退款。商品退款请在卖家平台查看。")}>
      <Table headers={locale==="zh-CN"?["申请时间","费用用途","委托","原因","来源及参考号","金额","状态"]:["Requested","Purpose","Order","Reason","Source / reference","Amount","Status"]} rows={(data.refunds??[]).map((r:Row)=>{
        const isDemoRefund=r.source==="demo"||/^(demo_|re_test_)/.test(String(r.provider_ref??""));
        return [
          stamp(r.created_at),
          billLabel(r.purpose),
          r.order_numbers?.length?r.order_numbers.map((number:string)=><Link key={number} className="code-btn" href={"/orders/"+number}>{number}</Link>):"—",
          <span className="small">{r.reason??"—"}</span>,
          <div className="cell-stack">
            {isDemoRefund?<Tag tone="yellow">{copy("Demo / Test","演示或测试")}</Tag>:<span className="small">{r.source?billLabel(r.source):"—"}</span>}
            {r.provider_ref&&<small className="code">…{String(r.provider_ref).slice(-8)}</small>}
          </div>,
          billAmount(r.amount_cents),
          <Tag tone={r.state==="succeeded"?"green":["failed","rejected"].includes(r.state)?"red":"yellow"}>{r.state==="succeeded"?copy("Refunded","已退款"):r.state==="failed"?copy("Refund failed","退款未完成"):billLabel(r.state)}</Tag>,
        ];
      })} empty={copy("No refunds have been issued.","暂无退款记录。")}/>
      {(refundPage>1||data.has_more_refunds)&&<nav className="actions" aria-label={copy("Refund pages","退款记录分页")}>
        {refundPage>1&&<Link className="button" href={billingPageHref("refund",refundPage-1)}>{copy("Previous page","上一页")}</Link>}
        <span>{copy("Page ","第 ")}{refundPage}{copy(""," 页")}</span>
        {data.has_more_refunds&&<Link className="button" href={billingPageHref("refund",refundPage+1)}>{copy("Next page","下一页")}</Link>}
      </nav>}
    </Panel></div>
    <CustomerUnifiedBillingObligationsPanel demo={demo} />
    </>}
    {isHelp&&<CustomerSupport orders={orders} parcels={data.advices}/>}
    <CustomerTrackingDrawer target={trackTarget} onClose={()=>setTrackTarget(null)}/>
    <CustomerItemDrawer item={itemTarget} orderHref={itemTarget?.order_no&&itemTarget.order_no===orderNumberFrom(search)
      ?customerLinks(itemTarget.order_no,customerOrderQuery(fromOrders(search))).detail:undefined} onClose={()=>{
      setItemTarget(null);
      if(requestedItem&&isItems) {
        setLegacyItem(null);
        router.replace(inventoryHref(itemPage),{scroll:false});
      }
    }} onOpenTracking={setTrackTarget} onOpenBatch={setBatchTarget}/>
    <CustomerBatchDrawer batchId={batchTarget} onClose={()=>setBatchTarget(null)} onOpenTracking={setTrackTarget} onSaved={reload}/>
  </>;
}

function ProfilePreferences() {
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const {data,error,reload}=useLoad("/me");
  const router=useRouter();
  const [saved,setSaved]=useState(false);
  return <Panel title={zh?"个人资料与时区":"Profile and time zone"}>
    {error&&<><ErrorBlock error={error}/><button className="button sm" onClick={reload}>{zh?"重试":"Retry"}</button></>}
    {!data&&!error&&<p role="status">{zh?"正在加载个人资料…":"Loading profile…"}</p>}
    {data?.profile&&<Form key={JSON.stringify(data.profile)} label={zh?"保存显示设置":"Save display preferences"} run={async fields=>{
      setSaved(false);
      await request("/me","PATCH",{display_name:text(fields,"display_name")||null,timezone:text(fields,"timezone")||null});
      reload();
      router.refresh();
      setSaved(true);
    }}>
      <label>{zh?"显示名称":"Profile name"}<input name="display_name" defaultValue={data.profile.display_name??""} maxLength={120} aria-describedby="profile-name-hint"/></label>
      <small id="profile-name-hint"><Link href="/account/security">{zh?"登录方式与账户安全":"Sign-in methods & security"}</Link></small>
      <label>{zh?"显示时区":"Display time zone"}<input name="timezone" list="workspace-timezones" defaultValue={data.profile.timezone??""}
        placeholder={zh?"浏览器时区":"Browser time zone"} maxLength={80} aria-describedby="display-timezone-hint"/></label>
      <datalist id="workspace-timezones"><option value="UTC"/>{Intl.supportedValuesOf("timeZone").map(zone=><option key={zone} value={zone}/>)}</datalist>
      <small id="display-timezone-hint">{zh?"留空时使用浏览器时区。":"Leave blank to use your browser’s time zone."}</small>
    </Form>}
    {saved&&<p className="notice ok" role="status">{zh?"显示设置已保存。":"Display preferences saved."}</p>}
  </Panel>;
}

function B2bCompanyProfile() {
  const {locale}=useLocale();
  const zh=locale==="zh-CN";
  const copy=(cn:string,en:string)=>zh?cn:en;
  const {data,error,reload}=useLoad("/me/b2b-profile");
  const [saved,setSaved]=useState(false);
  const p=(data?.profile??null) as Row|null;
  const opt=(f:FormData,key:string)=>{const v=text(f,key).trim();return v?v:undefined;};
  const buildContact=(f:FormData,prefix:string)=>{
    const out:Record<string,string>={};
    for(const k of ["name","email","phone","role_label"]){const v=opt(f,`${prefix}_${k}`);if(v)out[k]=v;}
    return out;
  };
  const buildBilling=(f:FormData)=>{
    const out:Record<string,string>={};
    for(const k of ["billing_name","tax_id","billing_address","invoice_email","country"]){const v=opt(f,`bill_${k}`);if(v)out[k]=v;}
    return out;
  };
  return <Panel
    title={copy("企业资质与开票主体档案（选填）","Company & B2B Billing Profile (Optional)")}
    subtitle={copy("独立维护企业名称、税号、账单开票抬头、商务对接人与常用供应商别名；不会影响个人专属收件码与订单隔离。","Optional company details, tax ID, billing recipient, contacts, and supplier aliases. Receiving code isolation stays unchanged.")}
    badge={<button type="button" className="button sm" onClick={reload}>{copy("刷新","Refresh")}</button>}
  >
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status" className="small muted">{copy("正在读取企业资料…","Loading company profile…")}</p>}
    {p&&<Form key={String(p.profile_version??1)} label={copy("保存企业资料","Save Company Profile")} run={async f=>{
      setSaved(false);
      await request("/me/b2b-profile","PUT",{
        business_name:text(f,"business_name").trim()||null,
        brand_or_store_name:text(f,"brand_or_store_name").trim()||null,
        business_country:text(f,"business_country").trim()||null,
        billing_details:buildBilling(f),
        primary_business_contact:buildContact(f,"pri"),
        logistics_aftersales_contact:buildContact(f,"log"),
        preferred_supplier_aliases:text(f,"preferred_supplier_aliases").split(/[,，]/).map(s=>s.trim()).filter(Boolean),
        ...(typeof p.profile_version==="number"?{expected_version:p.profile_version}:{}),
      });
      setSaved(true);
      reload();
    }}>
      <div className="grid two">
        <label>{copy("企业名称 / 主体全称","Legal / Business Name")}<input name="business_name" defaultValue={String(p.business_name??"")} maxLength={160}/></label>
        <label>{copy("品牌或店铺名称","Brand or Store Name")}<input name="brand_or_store_name" defaultValue={String(p.brand_or_store_name??"")} maxLength={160}/></label>
      </div>
      <div className="grid two">
        <label>{copy("所在国家 / 地区","Country / Region")}<input name="business_country" defaultValue={String(p.business_country??"")} maxLength={80}/></label>
        <label>{copy("常用供应商别名（逗号分隔）","Preferred Supplier Aliases (comma separated)")}<input name="preferred_supplier_aliases" defaultValue={Array.isArray(p.preferred_supplier_aliases)?p.preferred_supplier_aliases.join(", "):""} maxLength={300}/></label>
      </div>
      <div className="grid two">
        <label>{copy("发票抬头名称","Billing Name")}<input name="bill_billing_name" defaultValue={String(p.billing_details?.billing_name??"")} maxLength={160}/></label>
        <label>{copy("税号 / VAT 编号","Tax ID / VAT")}<input name="bill_tax_id" defaultValue={String(p.billing_details?.tax_id??"")} maxLength={80}/></label>
      </div>
      <div className="grid two">
        <label>{copy("收票邮箱","Invoice Email")}<input name="bill_invoice_email" type="email" defaultValue={String(p.billing_details?.invoice_email??"")} maxLength={160}/></label>
        <label>{copy("开票地址","Billing Address")}<input name="bill_billing_address" defaultValue={String(p.billing_details?.billing_address??"")} maxLength={240}/></label>
      </div>
      <div className="grid two">
        <label>{copy("首要商务对接人","Primary Business Contact")}<input name="pri_name" defaultValue={String(p.primary_business_contact?.name??"")} maxLength={100}/></label>
        <label>{copy("商务对接邮箱","Business Contact Email")}<input name="pri_email" type="email" defaultValue={String(p.primary_business_contact?.email??"")} maxLength={160}/></label>
      </div>
      <div className="grid two">
        <label>{copy("物流与售后对接人","Logistics / After-sales Contact")}<input name="log_name" defaultValue={String(p.logistics_aftersales_contact?.name??"")} maxLength={100}/></label>
        <label>{copy("物流对接电话","Logistics Phone")}<input name="log_phone" defaultValue={String(p.logistics_aftersales_contact?.phone??"")} maxLength={40}/></label>
      </div>
    </Form>}
    {saved&&<p className="notice ok" role="status">{copy("企业与开票档案已保存。","Company and billing profile saved.")}</p>}
  </Panel>;
}

function AccountSecurity({receivingCode}:{receivingCode:string}) {
  const router=useRouter();
  const search=useSearchParams();
  const oauth=search.get("oauth");
  const stamp=useWorkspaceStamp();
  const identities=useLoad("/me/identities");
  const sessions=useLoad("/me/sessions");
  const methods=useLoad("/auth/providers");
  const obligations=useLoad("/me/privacy/obligations");
  const privQueue=useLoad("/me/privacy/requests");
  const {locale}=useLocale();
  const {copy,privacy,obligation,error:privacyError}=customerFulfillmentCopy(locale);
  const onPrivacyFailure=(e:unknown):never=>{throw new Error(privacyError(e instanceof RequestError?e.code:undefined));};
  const closure=obligations.error||obligations.denied||obligations.refreshing?undefined:obligations.data;
  const blockers:Row[]=closure?.blocking_obligations??[];
  const history=privQueue.error||privQueue.denied||privQueue.refreshing?undefined:privQueue.data;
  const [pendingLink,setPendingLink]=useState<"google"|"microsoft">();
  const [reauthChallenge,setReauthChallenge]=useState<{challenge_id:string;demo_code?:string;email?:string}>();
  const [backupChallenge,setBackupChallenge]=useState<{email:string;challenge_id:string;demo_code?:string}>();
  const [editingBackup,setEditingBackup]=useState(false);
  const [backupAddress,setBackupAddress]=useState("");
  const [backupNeedsReauth,setBackupNeedsReauth]=useState(false);
  const [backupRequestError,setBackupRequestError]=useState("");
  const [securityStatus,setSecurityStatus]=useState("");
  const [primaryTarget,setPrimaryTarget]=useState<string>();
  const [emailChange,setEmailChange]=useState<{
    new_email:string;verification_email:string;current_challenge_id?:string;current_demo_code?:string;new_challenge_id:string;new_demo_code?:string;
  }>();
  const [removal,setRemoval]=useState<{identity:Row;address?:string;challenge?:{challenge_id:string;demo_code?:string;verification_email:string}}>();
  const refreshAll=()=>{identities.reload();sessions.reload();obligations.reload();privQueue.reload();};
  const info=identities.data;
  const activeIdentities:Row[]=info?.identities??[];
  const emails:Row[]=info?.emails??[];
  const primary=emails.find(e=>e.is_primary);
  const primaryEmail=primary?.original_email??"—";
  const backup=emails.find(e=>!e.is_primary&&e.login_enabled&&e.verified_at);
  const linkedProviders=activeIdentities.filter(identity=>identity.provider==="google"||identity.provider==="microsoft");
  const mailAvailable=methods.data?.email||methods.data?.demo;
  const availableProviders=linkedProviders.filter(identity=>methods.data?.[identity.provider]);
  const emailSignIns=activeIdentities.filter(identity=>identity.provider==="email_otp");
  const primarySignIn=emailSignIns.find(identity=>identity.email===primaryEmail);
  const backupSignIn=emailSignIns.find(identity=>identity.email===backup?.original_email);
  const contactRows=new Map<string,{email?:string;contact?:Row;methods:Row[]}>();
  for(const contact of [primary,backup]) {
    if(contact) contactRows.set(contact.normalized_email,{email:contact.original_email,contact,methods:[]});
  }
  for(const identity of linkedProviders) {
    const address=identity.provider_email;
    const key=address?.toLowerCase()??identity.id;
    const row=contactRows.get(key)??{email:address,methods:[] as Row[]};
    row.methods.push(identity);
    contactRows.set(key,row);
  }
  const signInNames=[...new Set(availableProviders.map(i=>i.provider==="google"?"Google":"Microsoft"))];
  const hasEmailBackup=Boolean(mailAvailable&&backupSignIn);
  const backupStatus=signInNames.length===2?"Backup sign-in is ready. Use Google or Microsoft to access this workspace.":
    hasEmailBackup&&(signInNames.length>0||primarySignIn)?"Backup sign-in is ready. You can also use a code sent to your backup email.":
    "Connect a second account to keep access if your usual sign-in stops working.";
  function verificationDestination(excludingEmail?:string) {
    const choices=[primary,backup].filter((contact):contact is Row=>Boolean(contact?.verified_at&&
      contact.normalized_email!==excludingEmail?.toLowerCase()));
    if(choices.length!==2)return null;
    return <label>Send a code to<select name="verification_email_id" required>
      {choices.map(contact=><option key={contact.id} value={contact.id}>{contact.original_email} {contact.is_primary?"(primary)":"(backup)"}</option>)}
    </select></label>;
  }
  const linkMessage=oauth==="link_cancelled"?"Sign-in method linking was cancelled. You can try again here.":
    oauth==="link_conflict"?"This sign-in method is already linked to another account.":
    oauth==="link_wrong_account"?"Choose the account that is already linked to this workspace, then try again.":
    oauth==="link_failed"?"We couldn't complete the connection. Start again below.":
    oauth==="account_refreshed"?"Linked account email updated.":
    oauth==="account_email_unavailable"?"The provider did not share an email address for this account.":
    oauth==="account_refresh_failed"?"Couldn't read the linked account email. Try again.":
    oauth==="account_refresh_cancelled"?"Updating the linked account email was cancelled.":"";
  function resetEmailEditor() {
    setEditingBackup(false);setBackupChallenge(undefined);setBackupNeedsReauth(false);setBackupRequestError("");
    setPrimaryTarget(undefined);setEmailChange(undefined);setRemoval(undefined);
    setPendingLink(undefined);setReauthChallenge(undefined);setSecurityStatus("");
  }
  function removeSignIn(identity:Row,address?:string) {
    const label=identity.provider==="email_otp"?"Remove backup email":identity.provider==="google"?"Disconnect Google":"Disconnect Microsoft";
    return <button key={identity.id} className="button sm" type="button" onClick={()=>{
      resetEmailEditor();setRemoval({identity,address});
    }}>{label}</button>;
  }
  function linkUrl(provider:"google"|"microsoft") {
    return request("/me/identities/"+provider+"/link","POST",{}).then(result=>{
      if(!result.authorization_url) throw new Error("Couldn't open the sign-in provider. Try again.");
      location.assign(result.authorization_url);
    });
  }
  async function sendBackupCode(email:string) {
    const challenge=await request("/me/backup-email/request","POST",{email});
    setBackupChallenge({email,...challenge});
    setBackupNeedsReauth(false);
  }
  const verifyByEmail=reauthChallenge?<div className="code-step">
    {reauthChallenge.email&&<p>Enter the code sent to <strong>{reauthChallenge.email}</strong>.</p>}
    {reauthChallenge.demo_code&&<p>Test code: <strong className="code">{reauthChallenge.demo_code}</strong></p>}
    <Form key={reauthChallenge.challenge_id} label={pendingLink||backupNeedsReauth?"Verify and continue":"Confirm verification code"} run={async f=>{
      await request("/auth/reauth/verify","POST",{challenge_id:reauthChallenge.challenge_id,code:text(f,"code")});
      setReauthChallenge(undefined);refreshAll();
      if(pendingLink)await linkUrl(pendingLink);
      if(backupNeedsReauth) {
        try{
          await sendBackupCode(backupAddress);
        }catch(error){
          setBackupNeedsReauth(false);
          setBackupRequestError(error instanceof Error?error.message:"Couldn't send the backup email code. Try again.");
        }
      }
    }}>
      <label>Verification code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>
    </Form>
    <button className="button" type="button" onClick={()=>setReauthChallenge(undefined)}>Choose email or request another code</button>
  </div>:<Form label="Send verification code" run={async f=>{
    const emailId=text(f,"verification_email_id")||undefined;
    const challenge=await request("/auth/reauth/start","POST",{email_id:emailId});
    setReauthChallenge({...challenge,email:(emailId?emails.find(e=>e.id===emailId):primary)?.original_email});
  }}>{verificationDestination()}</Form>;
  if(identities.error||sessions.error) return <><h1>Sign-in methods &amp; security</h1>
    <ErrorBlock error={identities.error||sessions.error}/><button type="button" onClick={refreshAll}>Retry security</button></>;
  if(!info||!sessions.data||(!methods.data&&!methods.error)) return <><h1>Sign-in methods &amp; security</h1><p role="status">Loading account security…</p></>;
  return <>
    <div className="page-head row">
      <div><Link href="/account">← Account overview</Link>
        <h1>Sign-in methods &amp; security</h1>
        <p className="muted">Manage linked sign-in methods, primary contact email, active device sessions, and account status. Your permanent receiving code <span className="code">{receivingCode}</span> never changes.</p>
      </div>
    </div>
    {info?.status==="restricted"&&<div className="notice" role="alert"><strong>Account restricted:</strong> New orders, payments, and outbound instructions are temporarily paused while your existing orders and support cases remain accessible.</div>}
    <Panel id="linked-sign-in" title="Email addresses and sign-in methods" subtitle={backupStatus}>
      {linkMessage&&<p className="notice" role="status">{linkMessage}</p>}
      <Table headers={["Email address","Sign-in method","Actions"]} rows={[...contactRows.values()].map(row=>[
        <>{row.email??"Email unavailable"} {row.contact?.is_primary?<Tag tone="blue">Primary email</Tag>:row.contact?<Tag tone="green">Backup email</Tag>:null}</>,
        row.methods.map<string>(identity=>identity.provider==="google"?"Google":"Microsoft")
          .concat(mailAvailable&&row.contact?.login_enabled?["Email code"]:[]).join(" · ")||"—",
        <div className="actions">
          {!row.contact?.is_primary&&row.email&&<button className="button sm" type="button" onClick={()=>{
            resetEmailEditor();setPrimaryTarget(row.email);
          }}>Set as primary</button>}
          {!row.email&&row.methods.filter(identity=>methods.data?.[identity.provider]).map(identity=><Action key={identity.id} sm run={async()=>{
            const result=await request("/me/identities/"+identity.id+"/refresh-account","POST",{});
            location.assign(result.authorization_url);
          }}>Show account email</Action>)}
          {!row.contact?.is_primary&&row.methods.map(identity=>removeSignIn(identity,row.email))}
          {row.contact&&!row.contact.is_primary&&backupSignIn&&removeSignIn(backupSignIn,row.email)}
        </div>,
      ])} empty="No email address is available."/>
      {securityStatus&&<p className="notice ok" role="status">{securityStatus}</p>}
      {pendingLink?<div className="code-step">
        <p>Confirm your email to continue connecting {pendingLink==="google"?"Google":"Microsoft"}.</p>
        {verifyByEmail}
        <button className="button" type="button" onClick={()=>{setPendingLink(undefined);setReauthChallenge(undefined);}}>Cancel</button>
      </div>:<div className="actions">
        {(["google","microsoft"] as const).filter(p=>methods.data?.[p]&&!linkedProviders.some(i=>i.provider===p)).map(provider=>
          <Action key={provider} primary run={async()=>{
            try{
              await linkUrl(provider);
            }catch(error){
              if(!(error instanceof RequestError)||error.code!=="AUTH_REAUTH_REQUIRED")throw error;
              if(!mailAvailable)throw new Error("Email verification is unavailable. A connected sign-in account is needed to verify this change.");
              resetEmailEditor();setPendingLink(provider);
            }
          }}>Link {provider==="google"?"Google":"Microsoft"}</Action>)}
      </div>}
      <div className="top-gap" id="email-actions">
      {!mailAvailable&&<p className="muted small" role="status">Email delivery is temporarily unavailable. You can request verification codes once it is restored.</p>}
      {emailChange?<div className="code-step">
        <h3>Confirm primary email change</h3>
        {emailChange.current_challenge_id?<p>Check <strong>{emailChange.verification_email}</strong> and <strong>{emailChange.new_email}</strong> for the two codes.</p>:
          <p>Enter the code sent to <strong>{emailChange.new_email}</strong>.</p>}
        {emailChange.current_demo_code&&<p className="small">Current test code: <span className="code">{emailChange.current_demo_code}</span></p>}
        {emailChange.new_demo_code&&<p className="small">New email test code: <span className="code">{emailChange.new_demo_code}</span></p>}
        <Form key={emailChange.new_challenge_id} label="Confirm email change" run={async f=>{
          await request("/me/email-change/confirm","POST",{
            current_challenge_id:emailChange.current_challenge_id,
            current_code:emailChange.current_challenge_id?text(f,"current_code"):undefined,
            new_challenge_id:emailChange.new_challenge_id,
            new_code:text(f,"new_code"),
          });
          resetEmailEditor();setSecurityStatus("Primary email updated.");refreshAll();router.refresh();
        }}>
          {emailChange.current_challenge_id&&<label>Code sent to your existing email<input name="current_code" inputMode="numeric" pattern="[0-9]{6}" required/></label>}
          <label>Code sent to your new primary email<input name="new_code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>
        </Form>
        <button type="button" className="button" onClick={resetEmailEditor}>Cancel</button>
      </div>:primaryTarget!==undefined?<div className="code-step">
        <h3>Change primary email</h3>
        <p><strong>{primaryTarget}</strong></p>
        <Form label="Send verification code" submitDisabled={!mailAvailable} run={async f=>{
          const res=await request("/me/email-change/request","POST",{new_email:primaryTarget,verification_email_id:text(f,"verification_email_id")||undefined});
          setEmailChange({new_email:primaryTarget,...res});
        }}>
          {mailAvailable&&primaryTarget.toLowerCase()!==backup?.normalized_email&&verificationDestination(primaryTarget)}
        </Form>
        <button type="button" className="button" onClick={resetEmailEditor}>Cancel</button>
      </div>:editingBackup?
        <>
          <h3>{backup?"Change backup email":"Add backup email"}</h3>
          {backupChallenge?<div className="code-step">
            <p>Enter the code sent to <strong>{backupChallenge.email}</strong>.</p>
            {backupChallenge.demo_code&&<p>Test code: <strong className="code">{backupChallenge.demo_code}</strong></p>}
            <Form label="Verify backup email" idempotent run={async(f,key)=>{
              await request("/me/backup-email/confirm","POST",{challenge_id:backupChallenge.challenge_id,code:text(f,"code")},key);
              resetEmailEditor();setSecurityStatus("Your backup email is ready to use for sign-in.");refreshAll();
            }}>
              <label>Verification code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required/></label>
            </Form>
            <button className="button" type="button" onClick={()=>setBackupChallenge(undefined)}>Change email or request another code</button>
          </div>:backupNeedsReauth?<div className="code-step">
            <p>Confirm your identity to add <strong>{backupAddress}</strong> as a backup email.</p>
            {verifyByEmail}
          </div>:<Form label="Send verification code" submitDisabled={!mailAvailable} run={async f=>{
            const address=text(f,"email");
            setBackupRequestError("");
            setBackupAddress(address);
            try{
              await sendBackupCode(address);
            }catch(error){
              if(!(error instanceof RequestError)||error.code!=="AUTH_REAUTH_REQUIRED")throw error;
              setPendingLink(undefined);setReauthChallenge(undefined);setBackupNeedsReauth(true);
            }
          }}>
            <label>Backup email address<input name="email" type="email" autoComplete="email" maxLength={254}
              value={backupAddress} onChange={e=>setBackupAddress(e.target.value)} required/></label>
            {backupRequestError&&<ErrorBlock error={backupRequestError}/>}
          </Form>}
          <button type="button" className="button" onClick={resetEmailEditor}>Cancel</button>
        </>:!pendingLink&&
          <button type="button" className="button" onClick={()=>{
            resetEmailEditor();setBackupAddress("");setEditingBackup(true);
          }}>{backup?"Change backup email":"Add backup email"}</button>
        }
      </div>
    </Panel>
    {removal&&<ModalDrawer open centered compact
      title={removal.identity.provider==="email_otp"?"Remove backup email":removal.identity.provider==="google"?"Disconnect Google":"Disconnect Microsoft"}
      subtitle={removal.address&&<span className="security-removal-address">{removal.address}</span>} onClose={resetEmailEditor}>
      <div className="security-removal">
        {removal.challenge?<Form key={removal.challenge.challenge_id} label="Confirm removal" idempotent
          secondaryActions={<button type="button" className="button" onClick={resetEmailEditor}>Cancel</button>}
          run={async(f,key)=>{
          await request("/me/identities/"+removal.identity.id,"DELETE",{
            challenge_id:removal.challenge!.challenge_id,code:text(f,"code"),
          },key);
          resetEmailEditor();setSecurityStatus("Sign-in method removed.");refreshAll();
        }}>
          <p id="security-removal-recipient">We sent a 6-digit code to <strong>{removal.challenge.verification_email}</strong>.</p>
          <div className="security-removal-code">
            <label>Verification code
              <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
                required autoFocus aria-describedby="security-removal-recipient security-removal-effect"/>
            </label>
            <div className="security-removal-code-help">
              <button className="security-removal-resend" type="button" onClick={()=>setRemoval({...removal,challenge:undefined})}>Request a new code</button>
              {removal.challenge.demo_code&&<span>Demo code <strong className="code">{removal.challenge.demo_code}</strong></span>}
            </div>
          </div>
          <p className="security-removal-effect" id="security-removal-effect">You’ll also be signed out on other devices.</p>
        </Form>:<Form key="request" label="Send code" submitDisabled={!mailAvailable}
          secondaryActions={<button type="button" className="button" onClick={resetEmailEditor}>Cancel</button>}
          run={async f=>{
            const challenge=await request("/me/identities/"+removal.identity.id+"/removal-code","POST",{
              verification_email_id:text(f,"verification_email_id")||undefined,
            });
            setRemoval(current=>current===removal?{...removal,challenge}:current);
          }}>
          {verificationDestination(removal.address)??<p>We’ll send a verification code to your primary email.</p>}
        </Form>}
      </div>
    </ModalDrawer>}
    {mailAvailable&&!pendingLink&&!backupNeedsReauth&&primaryTarget===undefined&&<Panel id="verify-identity" title="Verify for account changes">
      {info.reauthenticated?<p className="notice" role="status">Identity verified.</p>:
        <><p className="muted">Verify your identity before signing out other devices or closing your account.</p>{verifyByEmail}</>}
    </Panel>}
    <Panel title="Active device sessions">
      <Table headers={["Session","Created","Last active","Expires",""]} rows={(sessions.data?.sessions??[]).map((s:Row)=>[
        s.current?<strong>Current device</strong>:"Signed-in device",
        stamp(s.created_at),stamp(s.last_seen_at),stamp(s.expires_at),
        !s.current?<Action run={async()=>{await request("/me/sessions/"+s.id,"DELETE",{});sessions.reload();}}>Revoke</Action>:null
      ])} empty="No active sessions."/>
      {(sessions.data?.sessions??[]).some((s:Row)=>!s.current)&&<Action run={async()=>{
        await request("/me/sessions/revoke-others","POST",{});sessions.reload();
      }}>Sign out all other devices</Action>}
    </Panel>
    <Panel title={copy("隐私、数据导出与保留政策","Privacy, data export & retention policy")}>
      <p className="muted">{copy("可下载经过脱敏的账号、订单、实物、费用和授权记录，申请生成私密导出档案，或管理正式隐私请求。",
        "Download a redacted archive of your account, orders, items, charges, and consent records, queue a private export bundle, or manage formal privacy requests.")}</p>
      {obligations.error||obligations.denied?<><ErrorBlock error={copy("暂时无法核对关户条件。","Closure eligibility could not be checked.")}/>
        <button type="button" onClick={obligations.reload}>{copy("重新核对关户条件","Retry eligibility check")}</button></>:
        !closure?<p role="status">{copy("正在核对关户条件…","Checking closure eligibility…")}</p>:
        <div style={{marginBottom:12}}>
        <p className="small">
          <strong>{copy("关户条件：","Closure readiness:")}</strong>{" "}
          {blockers.length>0?copy(`关户前还有 ${blockers.length} 类事项需要处理。`,`Resolve the following categories before closing your account (${blockers.length}).`)
            :closure.can_close_immediately===true?copy("当前无阻断事项，可申请关闭账号。","Eligible to close immediately (0 blocking obligations).")
            :copy("关户条件有待核实。","Closure eligibility has not been confirmed.")}
          {closure.zero_fee_authorized_count>0&&copy(` 已授权的 ${closure.zero_fee_authorized_count} 条零费用记录不影响关户。`,
            ` (${closure.zero_fee_authorized_count} zero-fee authorized record(s) do not block closure.)`)}
        </p>
        {blockers.length>0&&<ul>
          {blockers.map(b=>{
            const summary=locale==="zh-CN"?b.summary_zh:b.summary_en;
            return <li key={b.category}>{obligation(b.category)}: <strong>{b.count}</strong> · {summary?.trim()
              ?summary:copy("暂无中文说明，待核对。","English details are not available yet.")}</li>;
          })}
        </ul>}
      </div>}
      <div className="actions">
        <a className="button" href="/api/v1/me/privacy/export" target="_blank" rel="noreferrer">{copy("下载个人数据 JSON","Download personal data JSON")}</a>
        <Action run={async()=>{
          await request("/me/privacy/exports","POST",{}).catch(onPrivacyFailure);
          refreshAll();
        }}>{copy("申请生成私密导出档案","Queue private export archive")}</Action>
        <Action run={async()=>{
          await request("/me/privacy/requests","POST",{kind:"export",note:"Customer requested personal data archive"}).catch(onPrivacyFailure);
          refreshAll();
        }}>{copy("提交正式数据导出申请","Request formal data export")}</Action>
        <Action run={async()=>{
          await request("/me/privacy/requests","POST",{kind:"deletion",note:"Customer requested account deletion review"}).catch(onPrivacyFailure);
          refreshAll();
        }}>{copy("申请审核数据删除请求","Request data deletion review")}</Action>
        {info.status==="active"&&closure?.service_restriction_status==="active"&&info.reauthenticated&&<Action run={async()=>{
          await request("/me/account/restrict","POST",{reason:"Freeze new orders while settling active obligations"}).catch(onPrivacyFailure);
          refreshAll();
        }}>{copy("关户前暂停新订单","Freeze new orders before closure")}</Action>}
        {closure?.service_restriction_status==="restricted"&&<p className="notice" role="status">{copy("已暂停新订单。你仍可处理未完事项或关闭账号。","New commerce orders are frozen while you settle remaining obligations or close your account.")}</p>}
      </div>
      {privQueue.error||privQueue.denied?<><ErrorBlock error={copy("暂时无法读取导出档案和隐私请求。","Export archives and privacy requests could not be loaded.")}/>
        <button type="button" onClick={privQueue.reload}>{copy("重新加载隐私记录","Retry privacy history")}</button></>:
        !history?<p role="status">{copy("正在加载隐私记录…","Loading privacy history…")}</p>:
        !history.export_bundles?.length&&!history.requests?.length&&<Empty>{copy("暂无私密导出档案或正式隐私请求。","No private export archives or formal privacy requests.")}</Empty>}
      {history&&history.export_bundles?.length>0&&<div style={{marginTop:12}}>
        <strong className="small">{copy("私密导出档案","Private export archives")}</strong>
        <Table
          headers={locale==="zh-CN"?["档案","状态","大小","到期时间","操作"]:["Archive","Status","Size","Expires","Actions"]}
          rows={history.export_bundles.map((b:Row)=>[
            <span key="id" className="code">{String(b.id).slice(0,8)}</span>,
            <Tag key="st" tone={b.status==="ready"?"green":b.status==="failed"?"red":"yellow"}>{privacy(b.status)}</Tag>,
            b.byte_size!=null?`${Math.round(Number(b.byte_size)/1024)} KB`:"—",
            stamp(b.expires_at),
            <div key="act" className="actions">
              {b.status==="ready"&&<a className="button sm" href={`/api/v1/me/privacy/exports/${b.id}/download`} target="_blank" rel="noreferrer">{copy("下载","Download")}</a>}
              {!["revoked","expired"].includes(b.status)&&<Action sm run={async()=>{await request(`/me/privacy/exports/${b.id}/revoke`,"POST",{}).catch(onPrivacyFailure);privQueue.reload();}}>{copy("撤销","Revoke")}</Action>}
            </div>,
          ])}
        />
      </div>}
      {history&&history.requests?.length>0&&<div style={{marginTop:12}}>
        <strong className="small">{copy("正式隐私请求","Formal privacy requests")}</strong>
        <Table
          headers={locale==="zh-CN"?["请求编号","类型","状态","提交时间","操作"]:["Ref","Kind","Status","Submitted","Actions"]}
          rows={history.requests.map((r:Row)=>[
            <span key="no" className="code">{r.public_no}</span>,
            privacy(r.request_kind),
            <Tag key="st" tone={r.status==="completed"?"green":r.status==="withdrawn"?"gray":r.status==="failed_retryable"?"red":"yellow"}>{privacy(r.status)}</Tag>,
            stamp(r.created_at),
            <div key="act" className="actions">
              {r.status==="identity_verification_pending"&&info.reauthenticated&&<Action sm run={async()=>{await request(`/me/privacy/requests/${r.id}/verify-identity`,"POST",{}).catch(onPrivacyFailure);privQueue.reload();}}>{copy("验证身份","Verify identity")}</Action>}
              {!["completed","partially_retained","withdrawn","processing"].includes(r.status)&&<Action sm run={async()=>{await request(`/me/privacy/requests/${r.id}/withdraw`,"POST",{reason:"Customer withdrew request"}).catch(onPrivacyFailure);privQueue.reload();}}>{copy("撤回","Withdraw")}</Action>}
            </div>,
          ])}
        />
      </div>}
    </Panel>
    <Panel title={copy("关闭账号","Close account")}>
      <p className="muted">{copy("请先处理未结订单、在库实物、确认样、费用、退款、争议或未结工单等事项。提交时将重新核对关户条件，依法需保留的记录按各类保留政策处理。",
        "Resolve open orders, stored items, Golden Samples, fees, refunds, disputes or open tickets first. Eligibility is checked again when you submit. Records required by law are retained under the applicable category policies.")}</p>
      <Action run={async()=>{
        await request("/me/account/close","POST",{}).catch(onPrivacyFailure);
        location.assign("/login");
      }}>{copy("关闭我的账号","Close my account")}</Action>
    </Panel>
  </>;
}

function billingPaymentHref(id:string) {
  return "/account/billing?charge="+encodeURIComponent(id)+"#billing-payment";
}

function FulfillmentQuote({quote,onUpdate,onOpenBatch,focused=false}:{quote:Row;onUpdate?:()=>void;onOpenBatch?:(batchId:string)=>void;focused?:boolean}) {
  const stamp=useWorkspaceStamp();
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const amount=(cents:number)=>formatCurrencyFact(cents,"USD",locale);
  const [expiredId,setExpiredId]=useState<string>();
  useEffect(()=>{
    if(quote.state!==undefined&&quote.state!=="open"&&quote.state!=="accepted") return;
    const remaining=Date.parse(quote.expires_at)-Date.now();
    if(remaining<=0||remaining>2_147_483_647) return;
    const timer=setTimeout(()=>setExpiredId(quote.id),remaining);
    return ()=>clearTimeout(timer);
  },[quote.expires_at,quote.id,quote.state]);
  const initialState=quote.state??"open";
  const state=["open","accepted"].includes(initialState)&&(expiredId===quote.id||Date.parse(quote.expires_at)<=Date.now())?"expired":initialState;
  const shipping=quote.purpose==="dispatch";
  const usesUnifiedBilling=shipping&&quote.unified_dispatch_billing===true;
  const {snapshot}=quote;
  const purpose=shipping?({
    return_to_seller:copy("Return to seller","退回卖家"),to_forwarder:copy("Send to freight forwarder","寄往集运仓"),
    to_domestic_address:copy("Domestic delivery","境内配送"),
  } as Record<string,string>)[quote.action]??copy("Shipping","发运"):copy("Extend storage","延长仓储");
  return <article id={"quote-"+quote.id} className="card fulfillment-quote" tabIndex={focused?-1:undefined}>
    <div className="row"><div><h3>{purpose}</h3><small>{copy("Quote","报价版本")} {quote.revision} · {copy("expires","到期时间")} {stamp(quote.expires_at)}</small></div>
      <div className="actions">
        {shipping&&quote.batch_id&&onOpenBatch&&<CodeButton code={copy("Batch #","批次 #")+String(quote.batch_id).slice(0,8)+copy(" · Inspect / Amend"," · 查看或修改")} onClick={()=>onOpenBatch(quote.batch_id)}/>}
        <strong>{amount(quote.amount_cents)}</strong>
      </div>
    </div>
    {!usesUnifiedBilling&&["open","accepted"].includes(state)&&<QuoteCountdown expiresAt={quote.expires_at}/>}
    {shipping?<>
      <p><strong>{copy("Destination","目的地")}</strong> · {snapshot.destination.recipient} · {snapshot.destination.address}
        {snapshot.destination.member_code&&<> · {copy("Member","会员号")} {snapshot.destination.member_code}</>}</p>
      <Table headers={locale==="zh-CN"?["包裹","实物编号","重量","运费"]:["Parcel","Warehouse item codes","Weight","Shipping"]} rows={snapshot.parcels.map((parcel:Row,i:number)=>[
        i+1,<span className="code">{parcel.item_ids.map((id:string)=>quote.item_codes?.[id]??id).join(", ")}</span>,
        parcel.weight_g+" g",amount(parcel.amount_cents),
      ])}/>
      {!usesUnifiedBilling&&Number.isSafeInteger(snapshot.handling_cents)&&
        <p>{copy("Handling","作业费")} · {amount(snapshot.handling_cents)}</p>}
    </>:<p>{copy(String(snapshot.days)+" additional days","续存 "+snapshot.days+" 天")} · <span className="code">{Object.values(quote.item_codes).join(", ")}</span></p>}
    {usesUnifiedBilling?<p className="notice" role="status">{copy("Review this shipment’s current charges and payment status in Shipments. Do not pay a separate quote.","该发运使用统一账单。请在发运页查看本批费用与付款状态，不要另付旧报价。")}{" "}
      <Link href="/shipments">{copy("Open shipment billing","查看发运账单")}</Link></p>:<>
    {state==="open"&&<Action primary run={async()=>{
      const charge=await request("/quotes/"+quote.id+"/accept","POST",{revision:quote.revision});
      onUpdate?.();
      location.assign(billingPaymentHref(charge.charge_item_id));
    }}>{copy("Accept and choose payment","接受报价并选择付款方式")}</Action>}
    {(state==="accepted"||state==="processing")&&quote.charge_id&&<Link className="button" href={billingPaymentHref(quote.charge_id)}>
      {state==="accepted"?copy("Payment options","付款方式"):copy("Track payment confirmation","跟踪付款确认")}
    </Link>}
    {state==="paid"&&<Tag>{copy("Settled","已结清")}</Tag>}
    {state==="expired"&&<p className="notice">{copy("This quote has expired. Check ","此报价已过期，请到")}<Link href="/account/billing">{copy("Billing","费用账单")}</Link>{copy(" for a new quote from the warehouse.","查看仓库的新报价。")}</p>}
    {state==="inactive"&&<Empty>{copy("This quote is closed. Check ","此报价已关闭，请到")}<Link href="/account/billing">{copy("Billing","费用账单")}</Link>{copy(" for current quotes.","查看当前报价。")}</Empty>}
    </>}
  </article>;
}

const handlingStates=["report_ready","action_pending","cancelled","closed"];
const handlingHoldLabel:Record<string,string>={stocktake:"Warehouse inventory check in progress",incident:"Warehouse incident under review",quarantine:"Item held for warehouse verification"};
function canChooseHandling(item:Row) {
  if(item.identity_state==="quarantined") return false;
  if(item.identity_state==="pending"&&item.order_no&&!handlingStates.includes(item.order_state)) return false;
  return !item.handling_hold&&item.allowed_actions.includes("request_disposition")&&(!item.order_state||handlingStates.includes(item.order_state))&&
    !item.active_disposition&&!item.reference_sample?.in_use&&item.reference_sample?.state!=="pending_safe_storage";
}

const actionTitles:Record<string,string>={
  identity_mismatch:"Review sample discrepancy",instruction_clarification:"Clarify inspection specifications",
  instruction_authorization:"Review inspection changes",instruction_authorization_expired:"Review expired assessment",instruction_payment_due:"Pay inspection difference",
  instruction_payment_expired:"Review expired instruction quote",instruction_payment_review:"Check supplemental payment status",
  manual_quote_ready:"Review your inspection quote",manual_quote_expired:"Request an updated inspection quote",
  report_ready:"Choose how to handle inspected items",action_pending:"Choose how to handle inspected items",
  draft:"Continue inspection draft",awaiting_payment:"Review inspection payment",awaiting_samples:"Register seller tracking",
  inspection_quote_expired:"Review expired inspection quote",inspection_payment_reconciliation:"Check previous inspection payment",
  return_to_seller:"Review seller return quote",to_forwarder:"Review forwarding quote",to_domestic_address:"Review domestic shipping quote",
  retain:"Review storage extension",needs_carrier:"Confirm parcel carrier",needs_verification:"Verify parcel tracking",waiting_customer:"Review support case",
  quantity_discrepancy:"Resolve inbound quantity discrepancy",condition_discrepancy:"Resolve parcel condition discrepancy",
  incident_decision:"Review warehouse incident proposal",
  dispatch:"Review shipping payment",storage:"Review storage payment",
  bounced:"We couldn't deliver email to this address",complained:"We couldn't deliver email to this address",
  reference_expired:"Update expired reference sample",reference_conflict:"Resolve reference sample in use before shipping",
  storage_expiring:"Storage expiring soon — choose handling or extend",storage_expired:"Storage expired — choose handling or extend",
  scope_review:"Review inspection scope",scope_payment_due:"Review supplemental inspection payment",scope_payment_expired:"Renew supplemental inspection quote",
};
function customerActionHref(row:Row) {
  const base="/orders/"+row.reference;
  if(row.kind==="inspection_quote") return base+(row.state==="manual_quote_expired"?"#manual-quote-request":"#inspection-quote");
  if(row.kind==="order") {
    if(row.state==="draft") return "/orders/new?draft="+encodeURIComponent(row.reference);
    if(["awaiting_payment","inspection_quote_expired","inspection_payment_reconciliation"].includes(row.state)) return base+"/payment";
    if(row.state==="awaiting_samples") return base+"/parcels";
    return base+"/dispositions";
  }
  if(row.kind==="parcel") return "/parcels/"+row.id;
  const exact=orderActionTarget(row);
  if(exact) return exact;
  if(row.kind==="charge") return billingChargePath(row.id);
  if(row.kind==="quote") return billingQuotePath(row.id);
  if(row.kind==="scope") return inspectionScopePath(row.reference,row.id);
  if(row.kind==="reference"||row.kind==="storage") return "/items?item="+encodeURIComponent(row.reference);
  if(row.kind==="email") return "/account/security";
  return "/support/cases/"+row.id+(row.state==="incident_decision"?"#incident-decision":"");
}

function actionUrgencyBadge(row:Row) {
  if(row.urgency_rank===1) return <Tag tone="red">Urgent</Tag>;
  if(row.urgency_rank===2) return <Tag tone="yellow">Action needed</Tag>;
  return <Tag tone="gray">Upcoming</Tag>;
}

function formatActionDelta(row:Row) {
  if(row.amount_cents!=null) return usd(row.amount_cents);
  if(row.expected_units==null||row.received_units==null) return row.kind==="parcel_discrepancy"&&row.outer_condition?"Outer box: "+label(row.outer_condition):"—";
  const shortUnits=Math.max(0,Number(row.short_units??0));
  const extraUnits=Math.max(0,Number(row.extra_units??0));
  const unidUnits=Math.max(0,Number(row.unidentified_units??0));
  const legacyDiff=Number(row.discrepancy_units??0);
  const absShort=row.state==="condition_discrepancy"?0:shortUnits>0?shortUnits:(legacyDiff<0?Math.abs(legacyDiff):legacyDiff>0&&row.received_units<row.expected_units?legacyDiff:0);
  const absExtra=row.state==="condition_discrepancy"?0:extraUnits>0?extraUnits:(legacyDiff>0&&row.received_units>row.expected_units?legacyDiff:0);
  const details=[
    absShort>0?`${absShort} missing`:null,
    absExtra>0?`+${absExtra} extra`:null,
    unidUnits>0?`${unidUnits} pending SKU scan`:null,
    row.outer_condition&&["crushed","torn","wet"].includes(String(row.outer_condition))?`outer box ${row.outer_condition}`:null,
  ].filter(Boolean);
  return `${row.received_units}/${row.expected_units} logged${details.length?` · ${details.join(", ")}`:""}`;
}

const orderActionZh:Record<string,[string,string,string]>={
  identity_mismatch:["核对样品差异","实物与申报不符","请只对这件实物确认如何处理。"],
  quantity_discrepancy:["核对收货数量","包裹实收数量与申报有差异","请向客服说明这个包裹的处理意向。"],
  condition_discrepancy:["核对到货外箱","收货时发现外箱破损","请向客服说明这个包裹的处理意向。"],
  instruction_clarification:["补充质检规格","补充质检要求","请在本条要求中正式提交说明或已确认的规格，直接跟帖不能替代。"],
  instruction_authorization:["审核质检变更","等待授权","请核对费用和范围后选择接受或拒绝。"],
  instruction_authorization_expired:["评估已过期","无法直接接受","请联系客服重新评估或拒绝本次变更。"],
  instruction_payment_due:["支付质检差价","待付差价","请按已授权的变更支付差价。"],
  instruction_payment_expired:["核对过期报价","差价报价已过期","请联系关联工单的客服复核，暂勿支付。"],
  instruction_payment_review:["核对差价状态","无法确认当前报价","请先联系客服，暂勿支付。"],
};
export function CustomerActions() {
  const zh=useLocale().locale==="zh-CN";
  const stamp=useWorkspaceStamp();
  const page=Number(useSearchParams().get("page")??1);
  const {data,error,reload}=useLoad("/actions?page="+page);
  return <>
    <div className="page-head row"><div><h1>Action required</h1>
      <p className="muted">Prioritized by deadline and impact. Respond to quotes with deadlines and warehouse intake discrepancies first.</p></div>
      <button type="button" onClick={reload}>Refresh actions</button></div>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">Loading actions…</p>}
    {data&&!error&&<Panel title="Your prioritized action queue"><Table headers={["Action","Order & Impact","Amount / Count","Reference","Due / Countdown",""]} rows={data.rows.map((row:Row)=>{
      const href=customerActionHref(row);
      const localized=zh?orderActionZh[row.state]:undefined;
      return [
        <div className="cell-stack">
          <div className="actions" style={{gap:6}}>{actionUrgencyBadge(row)}<strong>{localized?.[0]??actionTitles[row.state]??"Review action"}</strong></div>
          <small className="muted">{label(row.kind)}</small>
        </div>,
        <div className="cell-stack">
          {row.order_public_no?<Link className="code-btn" href={"/orders/"+row.order_public_no}>{row.order_public_no}</Link>:null}
          {row.summary&&<span className="small">{localized?.[1]??row.summary}</span>}
          {row.impact&&<small className="muted">{localized?.[2]??row.impact}</small>}
          {!row.order_public_no&&!row.summary&&"—"}
        </div>,
        <span className="small">{formatActionDelta(row)}</span>,
        <div className="cell-stack">
          {row.reference?<span className="code">{row.reference}</span>:"—"}
          {row.parcel_code&&row.parcel_code!==row.reference&&<small className="code muted">{row.parcel_code}</small>}
        </div>,
        <div className="cell-stack">
          <span>{row.due_at?stamp(row.due_at):"When ready"}</span>
          {row.due_at&&Date.parse(row.due_at)>Date.now()&&<QuoteCountdown expiresAt={row.due_at}/>}
        </div>,
        <Link className="button sm primary" href={href}>{zh?"去处理 →":"Take action →"}</Link>,
      ];
    })} empty={page>1?"No more actions on this page.":"You’re all caught up. New actions will appear here when an order, parcel, quote or case needs your input."}/>
      {(page>1||data.has_more)&&<nav className="actions" aria-label="Action pages">
        {page>1&&<Link className="button" href={page===2?"/actions":"/actions?page="+(page-1)}>Previous page</Link>}
        <span>Page {page}</span>
        {data.has_more&&<Link className="button" href={"/actions?page="+(page+1)}>Next page</Link>}
      </nav>}
    </Panel>}
  </>;
}

function InboundParcelForm({address,carriers,orderId,orders=[],preferredOrder,pendingWaybills=[],lateComparison,onSave}:{
  address:Row|null;carriers:Row[];orderId?:string;orders?:Row[];preferredOrder?:string|null;
  pendingWaybills?:{tracking_no:string;item_count:number}[];lateComparison?:boolean;onSave:()=>void;
}) {
  const [saved,setSaved]=useState<string>();
  const [trackingInput,setTrackingInput]=useState("");
  if(!address)return <Empty>The warehouse address is awaiting configuration.</Empty>;
  return <>
    <Form key={saved} label="Add inbound parcel" run={async f=>{
      const carrier=text(f,"carrier"),order=orderId??text(f,"order");
      const tracking=text(f,"tracking");
      await request("/me/parcels","POST",{address_id:address.id,tracking_no:tracking,
        ...(carrier?{carrier_code:carrier}:{}),order_ids:order?[order]:[],...(lateComparison&&order?{late_comparison_order_id:order}:{})});
      setSaved(tracking);setTrackingInput("");onSave();
    }}>
      {pendingWaybills.length>0&&<label>Use a tracking number declared in this order
        <select value={pendingWaybills.some(entry=>entry.tracking_no===trackingInput)?trackingInput:""} onChange={e=>setTrackingInput(e.target.value)}>
          <option value="">Enter tracking manually</option>
          {pendingWaybills.map(entry=><option key={entry.tracking_no} value={entry.tracking_no}>
            {entry.tracking_no} · {entry.item_count>0?`${entry.item_count} ${entry.item_count===1?"item":"items"}`:"Contents unknown"}
          </option>)}
        </select>
      </label>}
      <label>Seller’s tracking number<input name="tracking" required value={trackingInput} onChange={e=>setTrackingInput(e.target.value)}/></label>
      <Select name="carrier" label="Carrier (if known)" required={false} choices={carriers.map(c=>({id:c.code,label:c.labels.en}))}/>
      {!orderId&&<Select key={(preferredOrder??"")+":"+orders.some(o=>o.id===preferredOrder)} name="order" label="Associate an order (optional)" required={false}
        value={orders.some(o=>o.id===preferredOrder)?preferredOrder??undefined:undefined}
        choices={orders.map(o=>({id:o.id,label:o.public_no}))}/>}
      <small className="muted">Linked orders show suppliers and expected items when the tracking number matches the item declarations.</small>
    </Form>
    {saved&&<p className="notice" role="status">Registered seller tracking <strong className="code">{saved}</strong>.</p>}
  </>;
}

const instructionRequestTimeoutMs=20_000;
function ItemInstructionForm({items,orderId,orderLocale,storage=false,preselected=false,recentDestinations=[],onSave}:{
  items:Row[];orderId?:string;orderLocale?:EnabledLocale;storage?:boolean;preselected?:boolean;recentDestinations?:Row[];onSave:(recorded:Row[])=>void;
}) {
  const terms=useLoad("/public/terms");
  const {copy,error:failureText}=customerFulfillmentCopy(orderLocale??"en-US");
  const [action,setAction]=useState(storage?"retain":"return_to_seller");
  const [selectedIds,setSelectedIds]=useState<string[]>(()=>items[0]?.item_id?[items[0].item_id]:[]);
  const [recipient,setRecipient]=useState("");
  const [phone,setPhone]=useState("");
  const [address,setAddress]=useState("");
  const [saved,setSaved]=useState<{codes:string[];partial:boolean}>();
  const codes=saved?.codes.join(", ");
  const savedNotice=saved&&(saved.partial
    ? copy(`已记录以下实物的指令：${codes}。`,`Instructions recorded for ${codes}.`)
    : copy(`已记录 ${saved.codes.length} 件实物的指令（${codes}）。`,`Recorded instruction for ${saved.codes.length} ${saved.codes.length===1?"item":"items"} (${codes}).`));
  const [formKey,setFormKey]=useState(0);
  type PlannedInstruction={path:string;body:Row;key:string;item:Row};
  const instructionKeys=useRef(new Map<string,{fingerprint:string;key:string}>());
  const [pendingPlan,setPendingPlan]=useState<PlannedInstruction[]|null>(null);
  const [recoveryError,setRecoveryError]=useState("");
  const [errorVersion,setErrorVersion]=useState(0);
  async function submitInstructions(plan:PlannedInstruction[],recovering=false) {
    const recorded:Row[]=[];
    for(const [index,entry] of plan.entries()) {
      try {await request(entry.path,"POST",entry.body,entry.key,AbortSignal.timeout(instructionRequestTimeoutMs));recorded.push(entry.item);}
      catch(error) {
        const failure=error instanceof DOMException&&["AbortError","TimeoutError"].includes(error.name)
          ?new RequestError("The request timed out. Check the previous instructions before starting a new request.","NETWORK_ERROR"):error;
        const uncertain=failure instanceof RequestError&&(failure.code==="NETWORK_ERROR"||failure.status===undefined||failure.status>=500);
        if(uncertain)setPendingPlan(plan.slice(index));
        const message=orderLocale?failureText(failure instanceof RequestError?failure.code:undefined)
          :failure instanceof Error?failure.message:"Instruction could not be confirmed.";
        if(!uncertain&&recovering){setPendingPlan(null);setRecoveryError(message);setErrorVersion(value=>value+1);}
        if(recorded.length){setSaved({codes:recorded.map(item=>item.code),partial:true});onSave(recorded);}
        throw orderLocale?new Error(message):failure;
      }
    }
    setPendingPlan(null);setRecoveryError("");
    setSaved({codes:recorded.map(item=>item.code),partial:false});
    instructionKeys.current.clear();setFormKey(value=>value+1);onSave(recorded);
  }
  useEffect(()=>{
    setSelectedIds(prev=>{
      const valid=prev.filter(id=>items.some(row=>row.item_id===id));
      return valid;
    });
  },[items.map(i=>i.item_id).join(",")]);
  const chosen=preselected?items:items.filter(row=>selectedIds.includes(row.item_id));
  const originalReturn=chosen.length===1&&chosen[0].original_return_review_available===true;
  const channels=originalReturn?["return_to_seller"]:commonChannels(chosen);
  const currentAction=storage?"retain":(["retain","reserve_reference",...channels].includes(action)?action:"");
  const needsDestination=!!currentAction&&!["retain","reserve_reference","to_forwarder"].includes(currentAction);
  const termsId=terms.data?.terms.find((t:Row)=>t.kind==="terms")?.id;
  if(!items.length&&!pendingPlan)return <>
    {recoveryError&&<ErrorBlock error={recoveryError}/>}{savedNotice&&<p className="notice" role="status">{savedNotice}</p>}
    <Empty>{copy("目前没有可提交新处置指令的实物。","No items are available for a new instruction.")}</Empty>
  </>;
  if(terms.error)return <><ErrorBlock error={orderLocale?copy("未能读取服务条款。","Service terms could not be loaded."):terms.error}/><button type="button" onClick={terms.reload}>{copy("重新加载服务条款","Retry service terms")}</button></>;
  if(!terms.data)return <p role="status">{copy("正在加载服务条款…","Loading service terms…")}</p>;
  if(!termsId)return <Empty>{copy("当前服务条款不可用，暂时无法提交处置指令。","Current service terms are unavailable. Handling instructions cannot be submitted yet.")}</Empty>;
  return <>
    <Form key={formKey} idempotent submitDisabled={!currentAction} disabled={Boolean(pendingPlan)} clearErrorKey={errorVersion} label={(storage?copy("申请延长保管","Request storage extension"):copy("保存处置指令","Save handling instruction"))+(chosen.length>1?copy(`（${chosen.length} 件）`,` (${chosen.length} items)`):"")} run={async f=>{
      setSaved(undefined);setRecoveryError("");
      if(!chosen.length||!checked(f,"agree"))throw new Error(copy("请至少选择一件实物并确认处置指令。","Select at least one item and confirm the instruction."));
      const destination=needsDestination?{
        recipient:recipient.trim()||text(f,"recipient"),
        phone:phone.trim()||text(f,"phone"),
        address:address.trim()||text(f,"address"),
      }:undefined;
      const deadline=text(f,"deadline");
      const sellerName=text(f,"seller_name"),sellerId=text(f,"seller_id");
      const [book,snapshot]=(currentAction==="to_forwarder"?text(f,"forwarder_snapshot"):"").split(":");
      if(!currentAction||currentAction==="to_forwarder"&&!snapshot)throw new Error(copy("请选择可用的寄送方式和地址。","Choose an available route and address."));
      const retainDays=currentAction==="retain"?Number(text(f,"days")):undefined;
      if(retainDays!==undefined&&(!Number.isInteger(retainDays)||retainDays<1||retainDays>365))
        throw new Error(copy("延长保管天数须为 1 至 365 的整数。","Choose between 1 and 365 additional storage days."));
      const plan=chosen.map(item=>{
        const path=snapshot?"/me/dispositions":orderId?"/orders/"+orderId+"/dispositions":"/me/items/"+item.item_id+"/dispositions";
        const body={...(orderId||snapshot?{item_id:item.item_id}:{}),action:currentAction,terms_version_id:termsId,...(destination?{destination}:{}),
          ...(snapshot?{address_book_id:book,address_snapshot_id:snapshot,...(orderId?{order_id:orderId}:{})}:{}),
          ...(retainDays!==undefined?{days:retainDays}:{}),
          ...(currentAction==="return_to_seller"?{return_info:{requested_from_seller:true,customer_pays_shipping:true,
            ...enteredSeller(sellerId,sellerName),
            ...(deadline?{deadline:new Date(deadline).toISOString()}:{})}}:{})};
        const identity=path+":"+item.item_id,fingerprint=JSON.stringify(body);
        if(instructionKeys.current.get(identity)?.fingerprint!==fingerprint)instructionKeys.current.set(identity,{fingerprint,key:crypto.randomUUID()});
        return {path,body,key:instructionKeys.current.get(identity)!.key,item};
      });
      await submitInstructions(plan);
    }}>
      {preselected?<p><strong>{copy(`已选 ${items.length} 件`,`${items.length} selected`)}</strong> · <span className="code">{items.map(item=>item.code).join(", ")}</span></p>:items.length===1?(
        <label className="check"><input type="checkbox" checked={selectedIds.includes(items[0].item_id)}
          onChange={event=>setSelectedIds(event.target.checked?[items[0].item_id]:[])}/><span>{copy("选择","Select")} <strong className="code">{items[0].code}</strong></span></label>
      ):(
        <div>
          <div className="row">
            <span className="small"><strong>{copy(`实物（已选 ${selectedIds.length} / ${items.length} 件）`,`Items (${selectedIds.length} of ${items.length} selected)`)}</strong></span>
            <div className="actions">
              <button type="button" className="button sm" onClick={()=>setSelectedIds(items.map(i=>i.item_id))}>{copy("全选","Select all")} ({items.length})</button>
              <button type="button" className="button sm" onClick={()=>setSelectedIds(items[0]?.item_id?[items[0].item_id]:[])}>{copy("只选第一件","Select first only")}</button>
            </div>
          </div>
          <div className="role-grid" style={{marginTop:6}}>
            {items.map(item=><label key={item.item_id} className={"role-chip"+(selectedIds.includes(item.item_id)?" on":"")}>
              <input
                type="checkbox"
                checked={selectedIds.includes(item.item_id)}
                onChange={e=>setSelectedIds(cur=>e.target.checked?[...cur,item.item_id]:cur.filter(x=>x!==item.item_id))}
              />
              <span><strong className="code">{item.code}</strong><small>{item.order_no?copy("订单 ","Order ")+item.order_no:copy("未委托","Uncommissioned")}</small></span>
            </label>)}
          </div>
        </div>
      )}
      {!storage&&<label>{copy("处置方式","Requested action")}<select name="action" value={action} onChange={e=>setAction(e.target.value)}>
        <option value="">{copy("请选择可用方式","Choose an available option")}</option>
        {channels.includes("return_to_seller")&&<option value="return_to_seller">{copy("退回卖家","Return to seller")}</option>}
        {channels.includes("to_forwarder")&&<option value="to_forwarder">{copy("寄往集运仓","Send to freight forwarder")}</option>}
        {channels.includes("to_domestic_address")&&<option value="to_domestic_address">{copy("寄往境内地址","Send to a domestic address")}</option>}<option value="retain">{copy("延长仓储","Extend storage")}</option>
        <option value="reserve_reference">{copy("留作参考样（90 天）","Reserve as reference sample (90 days)")}</option></select></label>}
      {!storage&&originalReturn&&<p className="notice">{copy("此历史包裹须按原收货凭证核对仓库和实物后，方可单件退回。","This historical parcel requires the original warehouse receipt and item to be checked before a single-item return.")}</p>}
      {!storage&&chosen.length>0&&!channels.length&&<p className="notice">{copy("暂无共同可用寄送方式，请核实收货仓或分开选择。","No shared shipping option. Check the warehouse or select items separately.")}</p>}
      {currentAction==="retain"&&<Field name="days" label={copy("延长保管天数","Additional storage days")} type="number" min={1} max={365} step={1} value={30}/>}
      {needsDestination&&<>
        {recentDestinations.length>0&&<label>{copy("从已保存或最近使用的地址填入（选填）","Quick-fill from saved / recent addresses (optional)")}
          <select defaultValue="" onChange={e=>{
            const idx=Number(e.target.value);
            const picked=Number.isInteger(idx)&&idx>=0?recentDestinations[idx]:null;
            if(!picked) return;
            setRecipient(String(picked.recipient??""));
            setPhone(String(picked.phone??""));
            setAddress(String(picked.address??""));
          }}>
            <option value="">{copy("选择最近使用的收件人及地址","— Choose a recent recipient & address —")}</option>
            {recentDestinations.map((d:Row,idx:number)=><option key={idx} value={String(idx)}>
              {d.recipient} · {d.phone} · {String(d.address??"").slice(0,48)}{d.member_code?copy(`（会员号 ${d.member_code}）`,` (Member ${d.member_code})`):""}
            </option>)}
          </select>
        </label>}
        <label>{copy("收件人","Recipient")}<input name="recipient" required value={recipient} onChange={e=>setRecipient(e.target.value)}/></label>
        <label>{copy("收件电话","Destination phone")}<input name="phone" required value={phone} onChange={e=>setPhone(e.target.value)}/></label>
        <label>{currentAction==="return_to_seller"?copy("卖家提供的退货地址","Return address supplied by your seller"):copy("收件地址","Destination address")}<textarea name="address" required value={address} onChange={e=>setAddress(e.target.value)}/></label>
      </>}
      {currentAction==="to_forwarder"&&<ConfirmedForwarder/>}
      {currentAction==="return_to_seller"&&<>
        <Field name="deadline" label={copy("卖家退货截止时间（本地时间）","Seller’s return deadline (your local time)")} type="datetime-local" required={false}/>
        <details className="card">
          <summary>{copy("合并退货的卖家信息","Seller details for a combined return")}</summary>
          <p className="small muted">{copy("如需合并不同订单或入仓包裹的退货，请为每件实物填写同一卖家的店铺名称或编号。仓库须核对申报的供应商后才可合并。",
            "If you plan to combine returns from different orders and inbound parcels, enter the same seller’s shop name or shop ID for each return. The warehouse checks the items’ declared supplier before they can be combined.")}</p>
          <label>{copy("卖家店铺名称（选填）","Seller’s shop name (optional)")}<input name="seller_name" maxLength={120}/></label>
          <label>{copy("卖家店铺编号（选填）","Seller’s shop ID (optional)")}<input name="seller_id" maxLength={120}/></label>
        </details>
      </>}
      <label className="check"><input name="agree" required type="checkbox"/>{currentAction==="return_to_seller"?
        copy("我已与卖家商定退货，并由我承担退货运费。","I have arranged the return with my seller and will pay the return shipping fee."):
        currentAction==="to_forwarder"?copy("我已核对完整地址，确认集运仓接受第三方寄件，并同意按现行条款办理。","I checked the full address, confirmed the forwarder accepts third-party shipments and agree to the terms."):
          copy("我同意依据当前条款和报价授权此申请。","I authorize this request subject to the current terms and quote.")}</label>
    </Form>
    {pendingPlan&&<div className="notice">
      <p role="status">{copy("这些实物的先前指令可能已保存：","Previous instructions for ")}<span className="code">{pendingPlan.map(entry=>entry.item.code).join(", ")}</span>{copy("。提交新指令前，请先核对当前请求。"," may already be saved. Check these requests before starting new instructions.")}</p>
      <Action primary run={()=>submitInstructions(pendingPlan,true)}>{copy("核对先前指令","Check previous instructions")}</Action>
    </div>}
    {recoveryError&&<ErrorBlock error={recoveryError}/>}
    {savedNotice&&<p className="notice" role="status">{savedNotice}</p>}
  </>;
}

function OrderHandling({
  order,storage,onSave,onOpenTracking,onOpenItem,onOpenBatch,
}:{
  order:Row;storage:boolean;onSave:()=>void;
  onOpenTracking?:(t:CustomerTrackingTarget)=>void;
  onOpenItem?:(item:Row)=>void;
  onOpenBatch?:(batchId:string)=>void;
}) {
  const stamp=useWorkspaceStamp();
  const {locale}=useLocale();
  const {copy,handling,error:failure}=customerFulfillmentCopy(locale);
  const desk=useLoad("/me/desk");
  const [selected,setSelected]=useState<string[]>([]);
  const items:Row[]=order.items.filter((item:Row)=>item.item_id);
  const allowed=handlingStates.includes(order.state);
  const eligible=allowed?items.filter(item=>!item.instruction&&!item.handling_hold&&item.identity_state!=="quarantined"&&["stored","received"].includes(item.custody_state)):[];
  const awaiting=items.filter(item=>!item.handling_hold&&item.instruction?.awaiting_batch);
  const selection=selected.filter(id=>awaiting.some(item=>item.instruction.id===id));
  return <>
    {desk.error&&<><ErrorBlock error={copy("无法读取已保存的收件地址。","Saved destinations could not be loaded.")}/>
      <button type="button" onClick={desk.reload}>{copy("重新加载收件地址","Retry saved destinations")}</button></>}
    {!desk.data&&!desk.error&&<p role="status">{copy("正在加载收件地址…","Loading saved destinations…")}</p>}
    <Panel title={storage?copy("逐件保管状态","Storage by item"):copy("逐件处置指令","Instructions by item")}>
      <Table headers={locale==="zh-CN"?["实物","仓储状态","保管到期","已付费至","当前指令"]:["Item","Warehouse status","Storage through","Paid through","Active instruction"]} rows={items.map(item=>[
        onOpenItem?<CodeButton code={item.code} onClick={()=>onOpenItem({...item,order_no:order.public_no})}/>:<span className="code">{item.code}</span>,
        handling(item.custody_state),stamp(item.storage_until),stamp(item.paid_storage_until),
        <div className="actions">{item.handling_hold&&<Tag tone="yellow">{handling(item.handling_hold)}</Tag>}
        {item.instruction?<><Tag>{handling(item.instruction.action)}</Tag>{!storage&&!item.handling_hold&&item.instruction.awaiting_batch&&
          <label className="small"><input type="checkbox" checked={selection.includes(item.instruction.id)} onChange={e=>
            setSelected(current=>e.target.checked?[...current,item.instruction.id]:current.filter(id=>id!==item.instruction.id))}/> {copy("选入发运批次","Select for shipping")}</label>}
          {item.instruction.can_cancel===true&&<Action key={item.instruction.id} idempotent onSettled={onSave} run={async key=>{
            await request("/me/dispositions/"+item.instruction.id+"/cancel","POST",{},key)
              .catch(e=>{throw new Error(failure(e instanceof RequestError?e.code:undefined));});
          }}>{locale==="zh-CN"?"撤回申请":"Cancel"}</Action>}</>:!item.handling_hold?"—":null}</div>,
      ])} empty={copy("本单尚未关联在库实物。","No warehouse items are linked to this inspection.")}/>
      {!storage&&selection.length>0&&<Action primary run={async()=>{
        let batch:Row|undefined;
        try {
          const created=await request("/dispatch-batches","POST",{disposition_ids:selection});
          batch=created;
          setSelected(current=>current.filter(id=>!selection.includes(id)));
          await request("/dispatch-batches/"+created.batch_id+"/confirm","POST",{revision:created.revision});
        } catch(error) {
          if(batch) onOpenBatch?.(batch.batch_id);
          throw new Error(failure(error instanceof RequestError?error.code:undefined));
        } finally {onSave();desk.reload();}
      }}>{copy("确认所选实物并申请报价","Confirm selected items for quoting")} ({selection.length})</Action>}
      <p><Link href={storage?"/orders/"+order.public_no+"/dispositions":"/account/billing"}>{storage?copy("查看其他处置方式","Review other handling options"):copy("查看发运和仓储报价","Open shipping and storage quotes")}</Link></p>
      {!storage&&<p className="muted"><Link href="/items">{copy("查看发运批次和在库实物","Review shipping batches and warehouse items")}</Link>
        {copy("，可继续处理未确认的批次、跨单合并符合条件的实物，或修改尚未发运的信息。"," to resume an unconfirmed batch, combine eligible items across orders, or amend unshipped details.")}</p>}
    </Panel>
    <Panel title={storage?copy("仓储报价","Storage quotes"):copy("发运和仓储报价","Shipping and storage quotes")}>
      <Table headers={locale==="zh-CN"?["处置方式","批次","报价版本","金额","状态","到期时间"]:["Action","Batch","Quote version","Amount","Status","Expires"]} rows={order.quotes.filter((q:Row)=>!storage||q.purpose==="storage").map((q:Row)=>[
        handling(q.action),
        q.batch_id&&onOpenBatch?<CodeButton code={`#${String(q.batch_id).slice(0,8)}`} onClick={()=>onOpenBatch(q.batch_id)}/>:"—",
        <Link href={"/orders/"+order.public_no+"/quotes/"+q.id}>{copy("版本","Version")} {q.revision}</Link>,
        Number.isSafeInteger(q.amount_cents)?formatCurrencyFact(q.amount_cents,"USD",locale):copy("待核对","Under review"),
        q.unified_dispatch_billing?<Link href="/shipments">{locale==="zh-CN"?"查看发运账单":"Open shipment billing"}</Link>:<Tag>{handling(q.state)}</Tag>,
        stamp(q.expires_at),
      ])} empty={storage?copy("本单暂无仓储报价。","No storage quotes are linked to this inspection."):copy("本单暂无发运或仓储报价。","No fulfillment quotes are linked to this inspection.")}/>
    </Panel>
    <Panel title={storage?copy("申请延长保管时间","Request more storage time"):copy("向仓库提交处置指令","Give the warehouse an instruction")}>
      {!allowed?<Empty>{copy("质检完成或取消后方可提交处置指令。","Item handling becomes available after the inspection is complete or cancelled.")}</Empty>:
        <ItemInstructionForm
          key={String(storage)}
          items={eligible.map(i=>({...i,order_no:order.public_no}))}
          orderId={order.id}
          orderLocale={locale}
          storage={storage}
          recentDestinations={desk.error?[]:desk.data?.recent_destinations??[]}
          onSave={onSave}
        />}
    </Panel>
    {!storage&&<Panel title={copy("仓库已交接的包裹","Parcels handed over by the warehouse")}>
      <Table headers={locale==="zh-CN"?["处置方式","签收记录或运单","批次","仓库交接时间",""]:["Handling","Receipt or waybill","Batch","Warehouse handover",""]} rows={order.shipments.map((shipment:Row)=>{
        const view=shipmentPresentation(shipment,locale);
        const href="/orders/"+order.public_no+"/shipments/"+shipment.id;
        return [
          view.method,
          <CustomerShipmentLink shipment={shipment} locale={locale} href={href} onPreview={onOpenTracking} withMethod={false}/>,
          shipment.batch_id&&onOpenBatch?<CodeButton code={`#${String(shipment.batch_id).slice(0,8)}`} onClick={()=>onOpenBatch(shipment.batch_id)}/>:"—",
          stamp(view.handedAt),
          <Link className="small" href={href}>{copy("详情","Details")} →</Link>,
        ];
      })} empty={copy("本单暂无仓库已交接的包裹。","The warehouse has not handed over any parcels linked to this order.")}/>
    </Panel>}
  </>;
}

export function OrderFulfillment({order,id,kind}:{order?:string;id:string;kind:"quotes"|"shipments"}) {
  const stamp=useWorkspaceStamp();
  const {locale}=useLocale();
  const {copy}=customerFulfillmentCopy(locale);
  const lookup=useLoad(order?"/orders/by-number/"+order:null,{clearOnDenied:true});
  const record=useLoad(order?(lookup.data?"/orders/"+lookup.data.id+"/"+kind+"/"+id:null):"/"+kind+"/"+id,{clearOnDenied:true});
  const error=lookup.error||record.error;
  const data=error?undefined:record.data;
  return <>
    <div className="page-head"><Link href={order?"/orders/"+order+"/dispositions":"/parcels?tab=outgoing"}>{order?copy("← 订单处置指令","← Order item instructions"):copy("← 发出包裹","← Outgoing parcels")}</Link>
      <h1>{kind==="quotes"?copy("履约报价","Fulfillment quote"):copy("发运详情","Shipment details")}</h1>{order&&<p className="code">{order}</p>}</div>
    {error&&<><ErrorBlock error={lookup.denied||record.denied?copy("记录不存在或无权查看。","Record not found or access denied."):copy("未能加载履约详情。","The fulfillment record could not be loaded.")}/><button type="button" onClick={()=>{lookup.reload();record.reload();}}>{copy("重新加载详情","Retry details")}</button></>}
    {!data&&!error&&<p role="status">{copy("正在加载订单记录…","Loading the order record…")}</p>}
    {data&&kind==="quotes"&&<FulfillmentQuote quote={data} onUpdate={record.reload}/>}
    {data&&kind==="shipments"&&<CustomerShipmentHandover shipment={data} locale={locale} stamp={stamp}
      support={<ContactSupport kind="shipment" reference={id} order={order}/>}
      renderTracking={()=><TrackView kind="shipments" id={id} embedded fulfillmentLocale={locale}/>}>
      <Table headers={locale==="zh-CN"?["实物编号","退回仓库时间"]:["Item code","Returned to warehouse"]} empty={copy("本次发运暂无可查看的实物记录。","No item records are available for this shipment.")} rows={(data.items??[]).map((item:Row)=>[
        <Link className="code" href={"/items?item="+encodeURIComponent(item.code)}>{item.code}</Link>,stamp(item.returned_at),
      ])}/>
    </CustomerShipmentHandover>}
  </>;
}
