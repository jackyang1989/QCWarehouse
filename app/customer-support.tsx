"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, FileInput, Form, Panel, RequestError, Table, Tag, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const statusNames:Record<string,[string,string]>={
  open:["Open","待处理"],waiting_customer:["Awaiting your reply","待您回复"],
  waiting_internal:["With support","处理中"],resolved:["Resolved","已解决"],closed:["Closed","已关闭"],
};
const orderIssues:Record<string,[string,string]>={
  receipt_mismatch:["Received items do not match","实收不符"],measurement_dispute:["Inspection results","质检异议"],
  return_info_incomplete:["Return or forwarding information","退货或转寄资料"],
  damage_or_loss:["Item damage or loss","物品丢损"],payment_refund:["Payment or refund","付款或退款"],
};
// Customer history can include cases opened before category configuration.
// A reused code is not evidence that an older case changed business domain.
const historicalIssues:Record<string,[string,string]>={
  ...orderIssues,identity_unclear:["Parcel ownership","包裹认领"],privacy_share:["Privacy and sharing","隐私与分享"],
  non_standard_quote:["Inquiry","咨询与报价"],recovery:["Account recovery","账号恢复"],
  delivery_issue:["Delivery issue","运送问题"],tracking_exception:["Tracking issue","物流异常"],disposal:["Disposition","物品处置"],
};
export function supportIssueLabel(row:Row,categories:Row[],zh:boolean) {
  const match=categories.find(c=>c.code===row.taxonomy_code&&c.legacy_category===row.category);
  if(match)return zh?match.name_zh:match.name_en;
  return historicalIssues[row.category]?.[zh?1:0]??(zh?"一般咨询":"General inquiry");
}
const recordKeys=["order","parcel","report","statement","item","shipment"] as const;
const sourceKeys=[...recordKeys,"subject","category"] as const;
const helpLabels:Record<typeof recordKeys[number],[string,string]>={
  order:["Get help with this order","咨询此订单"],parcel:["Get help with this parcel","咨询此包裹"],
  report:["Ask about this report","咨询此报告"],statement:["Ask about this bill","咨询此账单"],
  item:["Ask about this item","咨询此实物"],shipment:["Get help with this shipment","咨询此发运"],
};
export function ContactSupport({kind,reference,order}:{kind:typeof recordKeys[number];reference:string;order?:string}) {
  const {locale}=useLocale();
  const query=new URLSearchParams({[kind]:reference});
  if(order)query.set("order",order);
  return <Link className="button sm" href={"/support?"+query}>{helpLabels[kind][locale==="zh-CN"?1:0]}</Link>;
}
const option=(rows:Row[],value:string,field:string)=>rows.find(row=>row.id===value||row[field]===value);
const readable=(name:string)=>name.replaceAll("_"," ");

async function submitSupportCase(form:FormData,key:string|undefined,zh:boolean) {
  const intent=form.get("report_review_intent");
  if(form.get("affected_release_id")&&!intent)
    throw new Error(zh?"请确认本件的申请类型。":"Confirm the request type for this sample.");
  if(intent) {
    form.delete("category");
    form.set("taxonomy_code",intent==="reinspection_request"?"inspection_retest":"report_revision");
  }
  const photos=form.getAll("photo").filter((file):file is File=>file instanceof File&&file.size>0);
  if(photos.length>4)throw new Error(zh?"每条消息最多可附四张照片。":"Attach up to four photos per message.");
  try {
    const payload=photos.length?form:Object.fromEntries([...form].filter(([,value])=>typeof value==="string"&&value));
    return await request("/me/support/cases","POST",payload,key);
  } catch(e) {
    if(e instanceof RequestError&&e.code==="SUPPORT_CONTEXT_MISMATCH") {
      if(form.has("report_review_intent") || form.get("item_id")&&form.get("report_id"))
        throw new Error(zh?"请刷新报告，核对所选实物、发布版本和当前在库状态。":"Refresh the report to check the selected sample, release and current availability.");
      throw new Error(zh?"请选择属于同一订单的资料。":"Select records for the same order.");
    }
    if(!zh)throw e;
    throw new Error(
      e instanceof RequestError&&e.code==="NETWORK_ERROR"
        ? (zh ? "连接中断，请保留已填内容并重试同一请求。" : "Connection interrupted. Keep your inputs and retry.")
        : (zh ? "提交失败，请核对关联资料和附件后重试。" : "Submission failed. Check linked details and attachments and retry."),
    );
  }
}

function hasCaseDraft(form:HTMLFormElement) {
  const fields=new FormData(form);
  const subject=form.elements.namedItem("subject");
  return !!fields.get("message") || fields.getAll("photo").some(value=>value instanceof File&&value.size>0) ||
    !!form.querySelector<HTMLSelectElement>("select[name=report_review_intent]")?.value ||
    !!form.querySelector<HTMLSelectElement>("select[name=affected_release_id]")?.value ||
    subject instanceof HTMLInputElement && subject.type!=="hidden" && subject.value!==subject.defaultValue;
}

function ReviewIntent({sample,setBlocked}:{sample:Row;setBlocked:(next:boolean)=>void}) {
  const zh=useLocale().locale==="zh-CN";
  const say=(en:string,cn:string)=>zh?cn:en;
  const available=sample.can_request_reinspection===true;
  // An already outbound sample is evidence-only from the outset. A draft
  // started while physical work was available must not silently change intent.
  const [choice,choose]=useState(available?"":"evidence_only");
  const mustConfirm=!available&&choice!=="evidence_only";
  const expired=choice==="expired"||mustConfirm;
  useEffect(()=>{
    if(mustConfirm&&choice==="reinspection_request")choose("expired");
    setBlocked(expired);
    return ()=>setBlocked(false);
  },[mustConfirm,expired,choice,setBlocked]);
  const physical=say("Request a physical reinspection","申请实物复检");
  const evidence=say("Review existing evidence only","仅复核已有证据");
  return <>
    <p className="small" role="status" style={{overflowWrap:"anywhere"}}>
      {sample.code} · {sample.custody==="in_warehouse"?say("In warehouse","在库"):say("Shipped","已出库")}
      {!expired&&available&&choice?" · "+(choice==="reinspection_request"?physical:evidence):null}
    </p>
    {expired&&<p className="notice" role="alert">{mustConfirm?say(
      "Physical reinspection is no longer available. Your draft has not been sent. Confirm an evidence review to continue.",
      "当前实物复检已不可用，草稿尚未发送。仅在您确认改为复核已有证据后才能继续。",
    ):say("Availability changed. Select your request again.","实物状态已变化，请重新选择申请类型。")}</p>}
    {available||mustConfirm?<><label>{say("How can we help?","需要客服协助的事项")}
      <select name="report_review_intent" required value={expired?"":choice} onChange={event=>{
        const next=event.target.value;
        if(mustConfirm&&(next!=="evidence_only"||!window.confirm(say(
          "Keep your message and photos and request only a review of existing evidence? This will not request a physical reinspection.",
          "确认保留本件说明和照片，仅申请复核已有证据？本次不会申请实物复检。",
        ))))return;
        choose(next);
      }}>
        <option value="" disabled>{say("Choose a request","请选择申请类型")}</option>
        {available&&<option value="reinspection_request">{physical}</option>}
        <option value="evidence_only">{evidence}</option>
      </select>
    </label>
    <p className="small muted">{say("This opens a case for one sample. It does not schedule work or confirm a charge or waiver.",
      "这里只为所选单件提交申请，不会直接派工、收费或承诺免费。")}</p></>:<>
      <input type="hidden" name="report_review_intent" value="evidence_only"/>
      <p className="notice" role="status">{sample.custody==="outbound"
        ?say("This sample has left the warehouse. Support can review existing evidence, not re-inspect the physical item.",
          "该件已出库，客服只能复核已有证据，不能进行实物复检。")
        :say("The current order or release is not eligible for physical reinspection. Only an evidence review is available.",
          "当前订单或报告状态不可申请实物复检，仅可复核已有证据。")}</p>
    </>}
  </>;
}

// Opened only inside an authenticated business report. No customer, item,
// order or release identifier needs to travel in the browser's navigation URL.
export function ReportSampleSupport({report,reload,checking=false,interrupted=false}:{
  report:Row;reload:()=>void;checking?:boolean;interrupted?:boolean;
}) {
  const zh=useLocale().locale==="zh-CN";
  const say=(en:string,cn:string)=>zh?cn:en;
  // Reloading a delivery in another language must not discard a draft. If
  // the primary publication or selected membership really changed, keep the
  // previous draft visible but never submit it against the replacement.
  const current={release:report.review_release,items:(report.review_items??[]) as Row[]};
  const [bound,bind]=useState(current);
  const [selected,choose]=useState<string>(current.items.length===1?current.items[0].item_id:"");
  const [created,markCreated]=useState<Row>();
  const [blocked,setBlocked]=useState(false);
  const changed=bound.release?.release_id!==current.release?.release_id ||
    !!selected&&!current.items.some(row=>row.item_id===selected);
  const {items,release}=changed?bound:current;
  const sample=items.find(row=>row.item_id===selected);
  const transition=changed&&<div className="notice" role="alert">
    <p>{say("The release or its sample list changed. Your earlier request cannot be sent. Check the new version before starting again.",
      "主发布版或实物范围已变更，旧申请不能提交。请核对新版本后重新选择。")}</p>
    {current.release&&current.items.length>0&&<button type="button" data-change-release="confirm" onClick={()=>{
      bind(current);choose("");
    }}>{say("Clear this draft and review ","清空旧稿并查看 ")}v{current.release.fact_version} · {current.release.release_code}</button>}
  </div>;
  if(created)return <p className="notice" role="status">{say("Case submitted","工单已提交")} · {created.public_no} · {created.item_code}{" "}
    <Link href="/support">{say("View my support cases","查看我的工单")}</Link></p>;
  if(!items.length||!release)return <div className="notice">
    {transition}
    {say("We cannot verify which samples are covered by this release. Ask support about the report before requesting a physical check.",
      "暂时无法确认此发布版对应的实物，请先咨询客服核对报告，不能直接申请实物复检。")}{" "}
    <ContactSupport kind="report" reference={report.report_code}/>
  </div>;
  const status=(item:Row)=>item.custody==="outbound"?say("Shipped · evidence only","已出库 · 仅复核证据"):
    item.can_request_reinspection?say("In warehouse","在库"):say("In warehouse · evidence only","在库 · 仅复核证据");
  return <div className="stack" style={{marginTop:10}}>
    <div className="row between flexwrap"><strong style={{overflowWrap:"anywhere"}}>{report.order_public_no} · {report.report_code} · v{release.fact_version} · {release.release_code}</strong>
      <button type="button" className="button sm" disabled={checking} onClick={reload}>{say("Refresh availability","刷新在库状态")}</button>
    </div>
    {checking?<p role="status">{say("Checking this release and sample…","正在核对发布版和实物…")}</p>
      :interrupted&&<p role="alert" className="notice">{say(
        "Your draft is still here. Refresh availability before submitting.",
        "已保留本页草稿，请刷新在库状态后再提交。",
      )}</p>}
    {!checking&&!interrupted&&transition}
    <Form key={release.release_id+":"+selected} disabled={checking||interrupted||changed} label={say("Submit support case","提交客服工单")} idempotent submitDisabled={!sample||blocked} run={async(f,key)=>{
      if(!sample||changed||checking||interrupted)return;
      const result=await submitSupportCase(f,key,zh);
      markCreated({...result,item_code:sample.code});
    }}>
      <input type="hidden" name="order_id" value={report.order_id}/>
      <input type="hidden" name="report_id" value={report.business_report_id}/>
      <input type="hidden" name="affected_release_id" value={release.release_id}/>
      <label>{say("Sample in this report","本报告中的实物")}
        <select required name="item_id" value={sample?.item_id??""} onChange={event=>{
          const target=event.currentTarget;
          if(target.value===selected)return;
          if(target.form&&hasCaseDraft(target.form)&&!window.confirm(say(
            "Change sample? This clears the current message, photos and request type.",
            "确认切换实物？将清除当前说明、照片和申请类型。",
          )))return;
          bind(current);choose(target.value);
        }}>
          <option value="">{say("Choose one sample","请选择一件实物")}</option>
          {items.map(row=><option value={row.item_id} key={row.item_id}>{row.code} · {status(row)}</option>)}
        </select>
      </label>
      {sample&&<ReviewIntent sample={sample} setBlocked={setBlocked}/>}
      <input type="hidden" name="subject" value={say("Report review: ","报告复核：")+report.report_code+" · "+(sample?.code??"")}/>
      <label>{say("What should we check?","希望核查什么？")}<textarea name="message" disabled={!sample} required minLength={2} maxLength={2000}/></label>
      {sample&&<label>{say("Evidence photos (up to 4, optional)","照片证据（选填，最多四张）")}<FileInput name="photo" multiple/></label>}
    </Form>
  </div>;
}

// The original item inquiry remains usable without a report. Linking a report
// requires an explicit selection from this customer's published record. The
// server repeats that same scope check under lock when the case is opened.
function ItemReportLink({item,reports,initial,children,setBlocked,onDenied}:{
  item:Row;reports:Row[];initial?:Row;children:ReactNode;setBlocked:(next:boolean)=>void;onDenied:(itemId:string)=>void;
}) {
  const zh=useLocale().locale==="zh-CN";
  const say=(en:string,cn:string)=>zh?cn:en;
  const [reportId,setReportId]=useState<string>(initial?.id??"");
  const [releaseId,setReleaseId]=useState("");
  const detail=useLoad(reportId?"/me/business-reports/"+reportId:null);
  const report=detail.data;
  const verified=report&&report.business_report_id===reportId&&report.order_id===item.order_id;
  const release=verified?report.review_release:null;
  const sample=verified?(report.review_items as Row[])?.find(row=>row.item_id===item.item_id):null;
  const [intentBlocked,setIntentBlocked]=useState(false);
  const active=release&&sample&&(!detail.error||detail.interrupted);
  const verifying=detail.refreshing||detail.interrupted;
  const paused=!!reportId&&(!active||verifying||releaseId!==release.release_id||intentBlocked);
  useEffect(()=>{
    if(detail.denied)onDenied(item.item_id);
    setBlocked(paused);
    return ()=>setBlocked(false);
  },[detail.denied,item.item_id,onDenied,paused,setBlocked]);
  return <>
    <label>{say("Published report for this item","该实物的已发布报告")}
      <select name="report_id" value={reportId} onChange={event=>{
        const target=event.currentTarget;
        if(target.value===reportId)return;
        if(target.form&&hasCaseDraft(target.form)&&!window.confirm(say(
          "Change the report link for this item? Keep your message and photos for this item, and choose the request type again.",
          "确认更改这件实物的报告关联？将保留本件说明和照片，需要重新选择申请类型。",
        )))return;
        setReportId(target.value);setReleaseId("");
      }}>
        <option value="">{say("No report · ask about this item","不关联报告，仅咨询实物")}</option>
        {reports.map(row=><option key={row.id} value={row.id}>{row.report_code} · {row.order_no}</option>)}
      </select>
    </label>
    {!reportId?children:report&&active?<div className="stack">
      {releaseId&&releaseId!==release.release_id&&<p className="notice" role="alert">
        {say("A new version is available. Your earlier selection cannot be sent. Confirm this item's new version and request type.",
          "已有新的发布版。原选择不能提交，请重新确认本件的发布版和申请类型。")}
      </p>}
      {detail.refreshing?<p role="status">{say("Checking this release and sample…","正在核对发布版和实物…")}</p>
        :detail.interrupted&&<p role="alert" className="notice">{say(
          "Connection interrupted. Your draft is still here. Check availability again before submitting.",
          "网络中断，已保留本页草稿，请重新核实本件在库状态后再提交。",
        )}</p>}
      <fieldset disabled={verifying} style={{display:"contents"}}>
      <label>{say("Confirm the report version","确认报告发布版")}
        <select required name="affected_release_id" value={releaseId===release.release_id?releaseId:""}
          onChange={event=>{
            if(releaseId&&releaseId!==event.target.value&&!window.confirm(say(
              "Keep this item's message and photos for the new version? You will need to choose the request type again.",
              "确认保留本件说明和照片并关联新发布版？需要重新选择申请类型。",
            )))return;
            setReleaseId(event.target.value);
          }}>
          <option value="" disabled>{say("Choose the version","请选择发布版")}</option>
          <option value={release.release_id}>v{release.fact_version} · {release.release_code}</option>
        </select>
      </label>
      <p className="small" style={{overflowWrap:"anywhere"}}>{report.report_code} · v{release.fact_version} · {release.release_code}</p>
      {releaseId===release.release_id&&<ReviewIntent key={releaseId} sample={sample} setBlocked={setIntentBlocked}/>}
      </fieldset>
      <button type="button" className="button sm" disabled={detail.refreshing} onClick={detail.reload}>{say("Check current version and availability","刷新发布版和在库状态")}</button>
    </div>:<div className="notice" role="status">
      {!report&&!detail.error?say("Checking this sample against the report…","正在核对报告与实物…"):
        say("We cannot verify this version for this item. Try again or unlink the report to ask about the item.",
          "无法核实本报告与此件的关联。请重试，或取消报告关联后咨询实物。")}
      <button type="button" className="button sm" onClick={detail.reload}>{say("Retry","重试")}</button>
    </div>}
  </>;
}

export function CustomerSupport({orders:recentOrders,parcels:recentParcels}:{orders:Row[];parcels:Row[]}) {
  const {locale}=useLocale();
  const zh=locale==="zh-CN",index=zh?1:0;
  const say=(en:string,cn:string)=>zh?cn:en;
  const stamp=useWorkspaceStamp();
  const search=useSearchParams();
  const state=search.get("state")??"";
  const query=search.get("q")?.trim()??"";
  const topic=search.get("topic")??"";
  const source=(key:typeof sourceKeys[number])=>search.get(key)?.trim()??"";
  const filters=new URLSearchParams();
  if(topic)filters.set("category",topic);
  for(const key of recordKeys)if(source(key))filters.set("source_"+key,source(key));
  if(query)filters.set("q",query);
  if(state)filters.set("state",state);
  if(search.get("page"))filters.set("page",search.get("page")!);
  const {data,error,reload}=useLoad("/me/support/overview?include_sources=1&"+filters);
  const [created,setCreated]=useState<Row>();
  const [blocked,setBlocked]=useState(false);
  const [deniedItem,setDeniedItem]=useState<string>();
  const href=(to:string,page=1)=>{
    const p=new URLSearchParams(search);
    if(to)p.set("state",to);else p.delete("state");
    if(page>1)p.set("page",String(page));else p.delete("page");
    return "/support"+(p.size?"?"+p:"");
  };
  if(error)return <><ErrorBlock error={say("Support cases could not be loaded. Check your filters or try again.","客服工单暂时无法加载，请检查筛选条件或重试。")}/>
    <div className="actions"><button type="button" onClick={reload}>{say("Retry","重试")}</button>
      <Link href="/support">{say("Clear filters","清除筛选")}</Link></div></>;
  if(!data)return <p role="status">{say("Loading your support cases…","正在加载客服工单…")}</p>;

  const taxonomy:Row[]=data.categories;
  const reports:Row[]=data.sources?.reports??[],statements:Row[]=data.sources?.statements??[];
  const {item,shipment,order:draftOrder,parcel}=data.sources??{};
  if(deniedItem&&item?.item_id===deniedItem)return <>
    <ErrorBlock error={say("We can no longer verify this report for your account. Reopen the item to check access.",
      "无法继续确认当前账户的报告权限，请重新打开实物核实。")}/>
    <a href="/items">{say("Return to warehouse items","返回在库实物")}</a>
  </>;
  const report=option(reports,source("report"),"report_code");
  const orders=recentOrders.slice(),parcels=recentParcels.slice();
  if(parcel&&!parcels.some(row=>row.id===parcel.id))parcels.unshift(parcel);
  for(const record of [draftOrder,...(parcel?.orders??[]),...([report,item].filter(row=>row?.order_id)
    .map(row=>({id:row.order_id,public_no:row.order_no})))])
    if(record&&!orders.some(row=>row.id===record.id))orders.unshift(record);
  const statement=option(statements,source("statement"),"statement_no");
  const requestedCategory=source("category");
  const suggestion=shipment?"logistics_shipping":report?"report_revision":statement?"billing_refund":null;
  const issue=taxonomy.find(row=>row.code===(requestedCategory||suggestion));
  const issueValue=issue?.code??(Object.hasOwn(orderIssues,requestedCategory)?requestedCategory:"");
  const orderId=draftOrder?.id??item?.order_id??report?.order_id??(parcel?.order_ids?.length===1?parcel.order_ids[0]:undefined);
  const unknown=sourceKeys.some(key=>search.getAll(key).length>1||search.has(key)&&!source(key))
    ||source("order")&&!draftOrder||source("parcel")&&!parcel||source("report")&&!report||source("statement")&&!statement
    ||requestedCategory&&!issueValue||source("item")&&!item||source("shipment")&&!shipment
    ||orderId&&!orders.some(row=>row.id===orderId)||item?.order_id&&item.order_id!==orderId
    ||report&&report.order_id!==orderId||orderId&&parcel&&!parcel.order_ids?.includes(orderId)||source("subject").length>150;
  const tracking=shipment?.tracking_norm??stamp(shipment?.shipped_at);
  const subject=source("subject")||(
    item?say("Question about item ","实物咨询：")+item.code:
    shipment?say("Question about shipment ","发运咨询：")+tracking:
    report?say("Question about report ","报告咨询：")+report.report_code:
    statement?say("Question about bill ","账单咨询：")+statement.statement_no:
    draftOrder?say("Question about order ","订单咨询：")+draftOrder.public_no:"");
  const categoryName=(row:Row)=>zh?row.name_zh:row.name_en;
  const issueName=(row:Row)=>supportIssueLabel(row,data.history_categories??taxonomy,zh);
  const noSource=say("Not linked","不关联");
  const issueSelect=<label>{say("Issue type","问题类型")}<select name="issue" defaultValue={issueValue}>
    <option value="">{say("General inquiry","一般咨询")}</option>
    {taxonomy.map(row=><option key={row.code} value={row.code}>{categoryName(row)}</option>)}
    {Object.entries(orderIssues).filter(([key])=>key===issueValue||!taxonomy.some(row=>row.legacy_category===key))
      .map(([key,names])=><option key={key} value={key}>{names[index]}</option>)}
  </select></label>;
  return <>
    <div className="page-head"><h1>{say("Support","客服中心")}</h1>
      <p className="muted">{say("Choose a case to reply, or open one with the relevant order, parcel, report or bill.","可在原工单回复，也可关联订单、包裹、报告或账单新建工单。")}</p>
    </div>
    <nav className="actions" aria-label={say("Case status","工单状态")}>
      <Link className="button sm" href={href("")} aria-current={!state?"page":undefined}>{say("All","全部")}</Link>
      {Object.entries(statusNames).map(([key,names])=><Link key={key} aria-current={state===key?"page":undefined}
        className={"button sm"+(state===key?" primary":"")} href={href(key)}>{names[index]} · {data.counts[key+"_count"]}</Link>)}
    </nav>
    <Panel title={say("Open a support case","新建客服工单")}>
      {unknown?<div className="notice error" role="alert">
        {say("We couldn’t verify the linked records for this account. Return to the original record or clear the link to select again.","无法确认链接中的资料或关联关系。请从原业务页面重新进入，或清除关联后重新选择。")}
        {" "}<Link href="/support">{say("Clear linked records","清除关联")}</Link>
      </div>:<Form key={[created?.id,...sourceKeys.map(source)].join(":")} label={say("Submit case","提交工单")} idempotent submitDisabled={blocked} run={async(f,key)=>{
        const order=text(f,"order_id"),parcelId=text(f,"parcel_id"),reportId=text(f,"report_id"),type=text(f,"issue");
        if(item&&reportId&&(!text(f,"affected_release_id")||!text(f,"report_review_intent")))
          throw new Error(say("Choose a verified report version and request type for this item.","请为此件选择经核实的报告发布版和申请类型。"));
        const attachedParcel=parcels.find(row=>row.id===parcelId);
        const attachedReport=reports.find(row=>row.id===reportId);
        if((order&&attachedReport&&attachedReport.order_id!==order)||(order&&attachedParcel&&!attachedParcel.order_ids?.includes(order))||
            (item?.order_id&&order!==item.order_id))throw new Error(say("Select records for the same order.","请核对关联资料是否属于同一订单。"));
        if(Object.hasOwn(orderIssues,type)&&!order&&!reportId&&attachedParcel?.order_ids?.length!==1)
          throw new Error(say("Select the order for this issue.","请为该问题选择关联订单。"));
        f.delete("issue");
        if(type)f.set(Object.hasOwn(orderIssues,type)?"category":"taxonomy_code",type);
        setCreated(await submitSupportCase(f,key,zh));
        reload();
      }}>
        {(item||shipment)&&<div className="notice">
          {item&&<><input type="hidden" name="item_id" value={item.item_id}/>{say("Item: ","实物：")}{item.code} </>}
          {shipment&&<><input type="hidden" name="shipment_id" value={shipment.id}/>{say("Shipment: ","发运：")}{tracking} </>}
          <Link href="/support">{say("Clear linked records","清除关联")}</Link>
        </div>}
        {item&&reports.length>0?<ItemReportLink item={item} reports={reports} initial={report} setBlocked={setBlocked} onDenied={setDeniedItem}>{issueSelect}</ItemReportLink>:issueSelect}
        <div className="grid cols2">
          <label>{say("Related order","关联订单")}<select name="order_id" defaultValue={orderId??""}>
            <option value="">{noSource}</option>{orders.map(row=><option key={row.id} value={row.id}>{row.public_no}</option>)}
          </select></label>
          <label>{say("Inbound parcel","到仓包裹")}<select name="parcel_id" defaultValue={parcel?.id??""}>
            <option value="">{noSource}</option>{parcels.map(row=><option key={row.id} value={row.id}>{row.tracking_norm??row.package_code??stamp(row.created_at)}</option>)}
          </select></label>
          {!item&&reports.length>0&&<label>{say("Published report","已发布报告")}<select name="report_id" defaultValue={report?.id??""}>
            <option value="">{noSource}</option>{reports.map(row=><option key={row.id} value={row.id}>{row.report_code} · {row.order_no}</option>)}
          </select></label>}
          {statements.length>0&&<label>{say("Billing statement","账单")}<select name="statement_id" defaultValue={statement?.id??""}>
            <option value="">{noSource}</option>{statements.map(row=><option key={row.id} value={row.id}>{row.statement_no}</option>)}
          </select></label>}
        </div>
        <label>{say("Subject","主题")}<input name="subject" required minLength={2} maxLength={150} defaultValue={subject}/></label>
        <label>{say("Message","说明")}<textarea name="message" required minLength={2} maxLength={2000}/></label>
        <label>{say("Evidence photos (up to 4, optional)","照片证据（选填，最多四张）")}<FileInput name="photo" multiple/></label>
      </Form>}
      {created&&<p className="notice" role="status">{say("Case submitted. View ","工单已提交，查看 ")}
        <Link href={"/support/cases/"+created.id}>{created.public_no}</Link></p>}
    </Panel>
    <Panel title={say("My support cases","我的客服工单")}>
      <form action="/support" method="get" className="form inline-form" key={filters.toString()}>
        {sourceKeys.map(key=>source(key)&&<input key={key} type="hidden" name={key} value={source(key)}/>)}
        <label>{say("Case, order number or subject","工单号、订单号或主题")}<input name="q" defaultValue={query} maxLength={80}/></label>
        <label>{say("Case category","工单类别")}<select name="topic" defaultValue={topic}>
          <option value="">{say("All categories","全部类别")}</option>
          {(data.history_categories??taxonomy).map((row:Row)=><option key={row.code} value={row.code}>{categoryName(row)}</option>)}
        </select></label>
        <label>{say("Case status","工单状态")}<select name="state" defaultValue={state}>
          <option value="">{say("All statuses","全部状态")}</option>
          {Object.entries(statusNames).map(([key,names])=><option key={key} value={key}>{names[index]}</option>)}
        </select></label>
        <button type="submit" className="button">{say("Find cases","查找工单")}</button>
      </form>
      <Table headers={zh?["工单","主题与处理团队","问题类型","订单","状态与回复期限","最后更新"]:["Case","Subject & team","Issue type","Order","Status & response due","Last update"]}
        rows={data.rows.map((row:Row)=>[
          <Link key="case" className="code" id={"case-"+row.id} href={"/support/cases/"+row.id}>{row.public_no}</Link>,
          <div key="subject" className="cell-stack"><span>{row.subject}</span>
            <small className="muted">{say(row.handling_team,row.handling_team_zh)}</small>
            {row.latest_message&&<small>{row.latest_message.slice(0,120)}</small>}
          </div>,issueName(row),
          row.order_no?<Link key="order" className="code-btn" href={"/orders/"+row.order_no}>{row.order_no}</Link>:"—",
          <div key="state" className="cell-stack"><Tag tone={row.state==="waiting_customer"?"yellow":row.state==="closed"||row.state==="resolved"?"gray":"blue"}>
            {statusNames[row.state]?.[index]??readable(row.state)}</Tag>
            {row.next_action_at&&<small>{say("Due ","期限 ")}{stamp(row.next_action_at)}</small>}</div>,
          stamp(row.updated_at??row.created_at),
        ])} empty={query||state||topic?say("No cases match these filters.","没有符合筛选条件的工单。"):say("No support cases yet.","暂无客服工单。")}/>
      {(data.page>1||data.has_more)&&<nav className="actions" aria-label={say("Support case pages","工单分页")}>
        {data.page>1&&<Link className="button sm" href={href(state,data.page-1)}>{say("Previous","上一页")}</Link>}
        <span>{say("Page ","页码 ")}{data.page}</span>
        {data.has_more&&<Link className="button sm" href={href(state,data.page+1)}>{say("Next","下一页")}</Link>}
      </nav>}
    </Panel>
  </>;
}
