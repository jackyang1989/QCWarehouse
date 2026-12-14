"use client";

import { Fragment, useRef, useState, useEffect } from "react";
import { useLocale } from "./locale-context";
import { reportCheckDimension, reportCheckName, reportResultStatus, reportTitleOrFallback } from "../packages/core/report-localization";
import Link from "next/link";
import { customerLinks, customerOrderQuery, fromOrders, isPublishedOrderReport, scopedReportOrder } from "./order-navigation";
import { ContactSupport, ReportSampleSupport } from "./customer-support";
import { useSearchParams } from "next/navigation";
import { Action, checked, Empty, ErrorBlock, Form, Panel, request, Select, stamp, useWorkspaceStamp, Table, Tag, text, useLoad, type Row } from "./ui";

function useReportCopy() {
  const zh = useLocale().locale === "zh-CN";
  return {zh, say:(en:string,cn:string)=>zh?cn:en};
}

function DeliveryState({status}:{status:string}) {
  const {say}=useReportCopy();
  const states:Record<string,string>={
    valid:say("Current","当前有效"),
    under_revision:say("Under review","修订核查中"),
    revoked:say("Revoked · do not use","已撤销，请勿使用"),
    closed_with_limitations:say("Closed without physical reinspection","受限结案，未实物复检"),
    superseded:say("Superseded","已被替代"),
  };
  return <Tag tone={status==="valid"?"green":status==="revoked"?"red":"yellow"}>
    {states[status]??say("Check status","请核实状态")}
  </Tag>;
}

// The historical order-level action does not identify a publication. Resolve
// it explicitly within this customer's order, never by taking all its stock.
export function OrderReportReview({orderId}:{orderId:string}) {
  const {say}=useReportCopy();
  const list=useLoad("/me/business-reports");
  const [choice,choose]=useState("");
  const reports:Row[]=list.data?.items?.filter((item:Row)=>item.order_id===orderId)??[];
  const chosen=reports.length===1?reports[0]:reports.find(row=>row.business_report_id===choice);
  const detail=useLoad(chosen?"/me/business-reports/"+chosen.business_report_id:null);
  const report=detail.data;
  return <Panel title={say("Review a published report","复核已发布报告")}>
    {list.error||detail.error&&!detail.interrupted?<><ErrorBlock error={list.error||detail.error}/>
      <button type="button" onClick={()=>{list.reload();detail.reload();}}>{say("Try again","重试")}</button></>:
      !list.data?<p role="status">{say("Loading reports…","正在读取报告…")}</p>:
      !reports.length?<p>{say("No published report is available for this order.","本单尚无正式发布的报告。")}</p>:<>
        {reports.length>1&&<label>{say("Report for this order","本单报告")}
          <select value={choice} onChange={event=>choose(event.target.value)}>
            <option value="">{say("Choose a report","请选择报告")}</option>
            {reports.map(row=><option key={row.business_report_id} value={row.business_report_id}>{row.report_code}</option>)}
          </select>
        </label>}
        {chosen&&!report&&<p role="status">{say("Checking sample availability…","正在核对实物状态…")}</p>}
        {report&&report.order_id===orderId&&report.business_report_id===chosen?.business_report_id&&
          <ReportSampleSupport key={report.business_report_id} report={report} reload={detail.reload}
            checking={list.refreshing||detail.refreshing} interrupted={detail.interrupted}/>}
      </>}
  </Panel>;
}

function ControlledShares({report,reload,checking}:{report:Row;reload:()=>void;checking:boolean}) {
  const {zh,say}=useReportCopy();
  const stamp=useWorkspaceStamp();
  const [issued,setIssued]=useState<{id:string;url:string}|null>(null);
  const [revoked,setRevoked]=useState<string[]>([]);
  const [now,setNow]=useState(()=>Date.now());
  const [copied,setCopied]=useState(false);
  const locales:string[]=report.delivered_locales??[];
  const preferred=locales.find(loc=>loc===(zh?"zh-CN":"en-US"))??locales[0];
  const releaseId=report.releases?.[0]?.release_id;
  const available=report.release_lifecycle_status==="valid" && !!releaseId;
  const shares:Row[]=report.shares??[];
  useEffect(()=>{
    const onFocus=()=>{setNow(Date.now());reload();};
    window.addEventListener("focus",onFocus);
    const expiry=shares.filter(s=>!s.revoked_at).map(s=>Date.parse(s.expires_at)).filter(t=>t>now);
    const timer=expiry.length ? window.setTimeout(()=>setNow(Date.now()),Math.min(2_147_000_000, Math.max(0, Math.min(...expiry)-Date.now()))) : undefined;
    return ()=>{window.removeEventListener("focus",onFocus);window.clearTimeout(timer);};
  },[shares,now,reload]);
  const active=(s:Row)=>!s.revoked_at && !revoked.includes(s.id) && Date.parse(s.expires_at)>now;
  const current=!checking && available && issued && shares.some(s=>s.id===issued.id&&active(s)) ? issued : null;
  return <div className="stack" style={{gap:12,marginTop:14,minWidth:0}}>
    <h3>{say("Controlled sharing","受控分享")}</h3>
    {available && locales.length>0 ? <Form disabled={checking} idempotent label={say("Create read-only link","创建只读链接")} run={async (f,key)=>{
      const selected=f.getAll("allowed_locales").map(String);
      if (!selected.length) throw new Error(say("Select at least one delivered language.","请至少选择一个已交付语种。"));
      if (!checked(f,"consent")) throw new Error(say("Confirm who can view the report.","请确认分享范围。"));
      const label=text(f,"label");
      const result=await request("/me/business-reports/"+report.business_report_id+"/shares","POST",{
        release_id:releaseId,allowed_locales:selected,allow_pdf_download:checked(f,"pdf"),
        ttl_hours:Number(text(f,"hours")),...(label?{recipient_label:label}:{}),
      },key);
      setCopied(false);
      setIssued(result.share_url?{id:result.share.id,url:result.share_url}:null);
      reload();
      if (!result.share_url) throw new Error(say("The link has already been issued. Revoke it before requesting a replacement.",
        "此链接已签发且不能再次显示。请先撤销，再重新创建。"));
    }}>
      <div className="grid cols2">
        <label>{say("Recipient label (visible to link holders)","接收方标记（持链接者可见）")}<input name="label" maxLength={120} placeholder={say("Optional · avoid personal details","选填，请勿填写个人信息")}/></label>
        <label>{say("Lifetime in hours (1–720)","有效小时数（1–720）")}<input type="number" name="hours" defaultValue={24} min={1} max={720} step={1} required/></label>
      </div>
      <div className="actions">
        {locales.map(loc=><label key={loc} className="check"><input type="checkbox" name="allowed_locales" value={loc} defaultChecked={preferred===loc}/>{loc}</label>)}
        <label className="check"><input type="checkbox" name="pdf"/>{say("Allow PDF download","允许下载 PDF")}</label>
      </div>
      <label className="check"><input type="checkbox" name="consent" required/>
        {say("Anyone with the link can read the selected report and its evidence. Revoking a link cannot recall saved copies.",
          "持链接者均可查阅所选报告和证据。撤销链接无法收回已保存的副本。")}</label>
    </Form>:<p className="notice">{say("This release cannot currently be shared.","此发布版本当前不可分享。")}</p>}
    {current&&<div className="notice">
      <label>{say("Copy now. The full link will not be shown again.","请立即复制。完整链接仅展示一次。")}
        <input readOnly value={current.url} onFocus={e=>e.currentTarget.select()}/></label>
      <Action run={async()=>{await navigator.clipboard.writeText(current.url);setCopied(true);}}>
        {copied?say("Copied","已复制"):say("Copy link","复制链接")}
      </Action>
    </div>}
    <Table headers={zh?["接收方 / 链接标记","语种","PDF 下载","失效时间","查看次数","状态","操作"]:
      ["Recipient / link","Languages","PDF download","Expires","Views","Status","Action"]} rows={shares.map(s=>{
      const wasRevoked=!!s.revoked_at||revoked.includes(s.id);
      return [
        <div key="preview" className="cell-stack">{s.recipient_label}<small className="code">{s.token_preview}</small></div>,
        (s.allowed_locales??[]).join(", "),s.allow_pdf_download?say("Allowed","允许"):say("Not allowed","不允许"),
        stamp(s.expires_at),String(s.access_count??0),
        <Tag tone={wasRevoked?"red":active(s)?"green":"gray"} key="st">
          {wasRevoked?say("Revoked","已撤销"):active(s)?say("Active","有效"):say("Expired","已失效")}</Tag>,
        active(s)&&<Action key="rev" sm disabled={checking} run={async()=>{
          if(!window.confirm(say("Revoke this link for everyone? Saved copies cannot be recalled.","撤销所有人对此链接的访问？已保存的副本无法收回。")))return;
          await request("/me/business-report-shares/"+s.id+"/revoke","POST",{reason:"revoked_in_portal"},crypto.randomUUID());
          setRevoked(prev=>[...prev,s.id]);
          if(issued?.id===s.id)setIssued(null);
          reload();
        }}>{say("Revoke","撤销")}</Action>,
      ];
    })} empty={say("No controlled links yet.","尚未创建受控分享链接。")}/>
  </div>;
}

export function PublishedReports() {
  const {zh,say}=useReportCopy();
  const stamp=useWorkspaceStamp();
  const search=useSearchParams(),params=new URLSearchParams();
  // A link from an order is an exact view of the customer's authorized
  // deliveries. An invalid context cannot fall back to an unrestricted list.
  const scoped=search.has("exact_order"),origin=scopedReportOrder(search);
  const orderLinks=origin?customerLinks(origin,customerOrderQuery(fromOrders(search))):null;
  for(const name of ["reference","version"]) {
    const value=search.get(name)?.trim();
    if(value)params.set(name,value);
  }
  const history=search.get("history")==="1";
  if(history) params.set("history","1");
  const query=params.toString();
  const apiParams=new URLSearchParams(params);
  apiParams.delete("history");
  if(!history&&!params.has("version")) apiParams.set("latest","1");
  const page=Number(search.get("page")??1);
  apiParams.set("page",String(page));
  apiParams.set("include_progress","1");
  const {data,error,reload}=useLoad(scoped?null:"/me/reports?"+apiParams);
  function pageHref(target:number) {
    const next=new URLSearchParams(params);
    if(target>1)next.set("page",String(target));
    return "/reports"+(next.size?"?"+next:"");
  }
  const inProgress:Row[]=data?.in_progress_orders??[];
  const progressLabels:Record<string,{label:string;tone:"yellow"|"blue"|"red"|"gray"}>={
    awaiting_samples:{label:say("Awaiting warehouse check-in","待仓库收件"),tone:"yellow"},
    on_hold:{label:say("On hold · review needed","已暂停，待核对"),tone:"red"},
    samples_ready:{label:say("Samples ready","样品已齐"),tone:"blue"},
    queued:{label:say("Queued for inspection","排队待检"),tone:"blue"},
    inspecting:{label:say("Inspection underway","检测中"),tone:"blue"},
    qa_review:{label:say("Independent QA review","独立复核中"),tone:"yellow"},
  };
  const {data:bizData,error:bizError,reload:reloadBiz}=useLoad("/me/business-reports");
  const items:Row[]=bizError?[]:bizData?.items??[];
  const reference=(params.get("reference")??"").toLowerCase();
  const bizItems=items.filter(r=>scoped?isPublishedOrderReport(r,origin):
    [r.report_code,r.order_public_no].some(code=>String(code).toLowerCase().includes(reference)));
  const [selection,setSelectedBizId]=useState<string|null>(null);
  const selectedBizId=bizItems.some(r=>r.business_report_id===selection)?selection:null;
  const detail=useLoad(selectedBizId?"/me/business-reports/"+selectedBizId:null);
  const {data:bizDetail,error:detailError,reload:reloadBizDetail}=detail;
  const checking=detail.refreshing||detail.interrupted;
  if(detail.denied)return <Panel title={say("Reports","质检报告")}>
    <ErrorBlock error={say("This report is no longer available to this account.","当前账户已无法读取此份报告。")}/>
    <a href={orderLinks?.businessReports??"/reports"}>{say("Reload reports","重新读取报告")}</a>
  </Panel>;
  const services:Record<string,string>={
    product_inspection:say("Product inspection","商品质检"),sample_comparison:say("Sample comparison","样品对比"),
    golden_sample_matching:say("Golden sample matching","确认样比对"),
  };
  // The legacy report list exposes only the English offer title. Use exact
  // catalog pairs here, not ad-hoc translations of customer or supplier text.
  const legacyServices=new Map([
    ["Item inspection","逐件检查"],["Side-by-side comparison","横向对比"],["Reference comparison","确认样对照"],
  ]);
  const serviceTitle=(value:string|null)=>!value?say("Inspection","质检")
    :zh?legacyServices.get(value)??"服务详情见委托单":value;
  return <>
    <div className="page-head">
      {orderLinks&&<Link href={orderLinks.detail}>← {say("Return to order","返回委托单")} {origin}</Link>}
      <h1>{say("Reports","质检报告")}</h1>
      <p className="muted">{say("Review published findings, check a PDF or manage read-only sharing.","查看正式检测结果、核对 PDF 或管理只读分享。")}</p>
    </div>
    <Panel title={say("Published reports","正式报告")+" ("+bizItems.length+")"}
      subtitle={say("Online and PDF files match the versions approved by independent QA.","在线报告与 PDF 均来自经独立复核的发布版本。")}>
      <form className="form inline-form" method="get" action="/reports" key={reference}>
        <label>{say("Report or order number","报告编号或订单号")}<input name="reference" defaultValue={params.get("reference")??""} maxLength={120}/></label>
        <button className="primary" type="submit">{say("Find reports","查找报告")}</button>
        {query&&<Link href="/reports">{say("Clear filters","清除筛选")}</Link>}
      </form>
      {bizError && <><ErrorBlock error={bizError}/><button type="button" onClick={reloadBiz}>{say("Try again","重试")}</button></>}
      {!bizData&&!bizError&&<p role="status">{say("Loading published reports…","正在读取已发布报告…")}</p>}
      {bizData&&!bizError&&<Table headers={zh?["报告 / 发布状态","委托单号","服务","交付语种","发布时间","免费保管截止","操作"]:
        ["Report / status","Order","Service","Languages","Published","Free storage until","Actions"]} rows={bizItems.map((item:Row)=>{
        const revoked=item.release_lifecycle_status==="revoked";
        return [
          <div key="rc" className="cell-stack"><span className="code">{item.report_code}</span><DeliveryState status={item.release_lifecycle_status}/></div>,
          <Link key="ord" href={orderLinks?.detail??"/orders/"+item.order_public_no}>{item.order_public_no}</Link>,
          services[item.report_kind]??say("Inspection","质检"),
          <div key="locs" className="actions">{(item.delivered_locales??[]).map((loc:string)=><Tag key={loc} tone="blue">{loc}</Tag>)}
            {item.release_lifecycle_status==="valid" && (item.available_additional_locales??[]).map((loc:string)=>
              item.pending_locale_requests?.some((r:Row)=>r.requested_locale===loc)
                ? <Tag tone="yellow" key={loc}>{loc} · {say("Requested","已申请")}</Tag>
                : <Action key={loc} sm idempotent run={async key=>{
                  await request("/me/business-reports/"+item.business_report_id+"/locale-requests","POST",{locale:loc},key);
                  reloadBiz();
                  if(selectedBizId===item.business_report_id)reloadBizDetail();
                }}>{say("Request ","申请补充 ")}{loc}</Action>)}</div>,
          stamp(item.latest_release?.published_at),
          item.free_storage_until?stamp(item.free_storage_until):<span className="small muted">{say("Check item terms","按物件核实")}</span>,
          <div key="acts" className="actions">
            {!revoked&&(item.delivered_locales??[]).map((loc:string)=><Fragment key={loc}>
              <a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/file?locale=${encodeURIComponent(loc)}&format=pdf`} target="_blank" rel="noreferrer">{loc} PDF</a>
              <a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/file?locale=${encodeURIComponent(loc)}&format=html`} target="_blank" rel="noreferrer">{loc} {say("Online","在线查看")}</a>
            </Fragment>)}
            {!revoked&&<a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/export.csv`}>CSV</a>}
            <Link className="button sm" href={`/verify/report/${encodeURIComponent(String(item.report_code))}`}>{say("Verify report","验真")}</Link>
            <button type="button" className="button sm" aria-expanded={selectedBizId===item.business_report_id}
              onClick={()=>setSelectedBizId(selectedBizId===item.business_report_id?null:item.business_report_id)}>
              {selectedBizId===item.business_report_id?say("Hide details","收起详情"):say("Shares & actions","分享与处理")}
            </button>
          </div>,
        ];
      })} empty={scoped?say("No published reports match this order.","本单暂无匹配的已发布报告。"):reference?say("No matching reports.","没有匹配的报告。"):say("Your reports will appear here after publication.","报告发布后将在此显示。")}/>}
      {detailError&&<><ErrorBlock error={detail.interrupted?say("Connection interrupted. Check availability before continuing.",
        "网络中断，请重新核实报告与实物状态后继续。"):detailError}/>
        <button type="button" disabled={detail.refreshing} onClick={reloadBizDetail}>{say("Try again","重试")}</button></>}
      {selectedBizId&&!bizDetail&&!detailError&&<p role="status">{say("Loading report details…","正在读取报告详情…")}</p>}
      {bizDetail&&bizDetail.business_report_id===selectedBizId&&!bizError
        &&(!scoped||bizDetail.order_public_no===origin&&bizDetail.release_lifecycle_status!=="revoked")&&(!detailError||detail.interrupted)
        &&bizItems.some(r=>r.business_report_id===selectedBizId)&&<div className="panel" style={{marginTop:12}}>
        {!detailError&&<div className="row between flexwrap" style={{gap:12}}>
          <div><strong>{bizDetail.report_code}</strong> · {say("Order","委托单号")} {bizDetail.order_public_no} · {say("Inspection","检查版本")} v{bizDetail.current_fact_version}</div>
          <div className="actions">
            <ContactSupport kind="report" reference={bizDetail.report_code}/>
            {(bizDetail.downstream_actions??[]).filter((da:Row)=>da.action!=="request_reinspection").map((da:Row)=><Link key={da.action} className="button sm" href={da.href}>{say(da.label_en,da.label_zh)}</Link>)}
          </div>
        </div>}
        {(bizDetail.downstream_actions??[]).some((da:Row)=>da.action==="request_reinspection")&&
          <details key={bizDetail.business_report_id} style={{marginTop:12}}>
            <summary className="button sm">{bizDetail.review_items?.some((row:Row)=>row.can_request_reinspection)
              ?say("Request reinspection or review","申请复检或复核")
              :say("Review existing report evidence","复核已有报告证据")}</summary>
            <ReportSampleSupport report={bizDetail} reload={reloadBizDetail} checking={detail.refreshing} interrupted={detail.interrupted}/>
          </details>}
        {!detailError&&bizDetail.correction_summary && <p className="notice" role="status">
          {bizDetail.correction_summary.case_code} · {say(bizDetail.correction_summary.reason,bizDetail.correction_summary.reason_zh)}
        </p>}
        {!detailError&&Boolean(bizDetail.purchased_video_clips?.length) && <ul className="stack-xs">
          {(bizDetail.purchased_video_clips as Row[]).map(clip => <li key={clip.evidence_id}>
            <a href={clip.url} target="_blank" rel="noreferrer">{clip.item_code} · {clip.duration_ms / 1000}s · {say("Customer request as submitted","客户要求原文")}: {clip.demonstration}</a>
          </li>)}
        </ul>}
        {!detailError&&<ControlledShares key={bizDetail.business_report_id+":"+bizDetail.releases?.[0]?.release_id}
          report={bizDetail} reload={reloadBizDetail} checking={checking}/>}
      </div>}
    </Panel>
    {!scoped&&inProgress.length>0&&<Panel title={say("Inspections in progress","进行中的质检")+" ("+inProgress.length+")"} subtitle={say("Reports are released only after inspection and independent QA.","完成检测并通过独立 QA 后方可发布报告。")}>
      <Table headers={zh?["委托单号","服务","阶段","实物数","预计完成时间",""]:["Order","Service","Stage","Units","Estimated / SLA",""]} rows={inProgress.map((o:Row)=>{
        const st=progressLabels[o.state]??{label:String(o.state).replace(/_/g," "),tone:"gray" as const};
        return [
          <Link key="o" className="code" href={"/orders/"+o.order_number}>{o.order_number}</Link>,
          serviceTitle(o.service_title),
          <Tag tone={st.tone}>{st.label}</Tag>,
          o.unit_count+say(" unit(s)"," 件"),
          o.eta_at?stamp(o.eta_at):<span className="small muted">{say("Starts after receipt and check-in","到仓核实后起算")}</span>,
          <Link key="go" className="button sm" href={"/orders/"+o.order_number}>{say("View order →","查看委托 →")}</Link>,
        ];
      })}/>
    </Panel>}
    {!scoped&&<Panel title={say("Published inspections","其他历史质检报告")}>
      <form action="/reports" method="get" className="form inline-form" key={query}>
        <label>{say("Order, report, SKU or product name","订单号、报告号、SKU 或商品名称")}<input name="reference" defaultValue={params.get("reference")??""} maxLength={120}/></label>
        <label>{say("Version","版本")}<input name="version" type="number" min={1} step={1} max={2147483647} defaultValue={params.get("version")??""}/></label>
        <label className="check"><input type="checkbox" name="history" value="1" defaultChecked={history}/>{say("Include historical versions","包含历史版本")}</label>
        <button className="primary" type="submit">{say("Find reports","查找报告")}</button>
        {query&&<Link href="/reports">{say("Clear filters","清除筛选")}</Link>}
      </form>
      {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{say("Try again","重试")}</button></>}
      {!data&&!error&&<p role="status">{say("Loading published reports…","正在读取已发布报告…")}</p>}
      {data&&!error&&<Table headers={zh?["报告","订单","服务","实物 / 问题","版本","发布时间",""]:["Report","Order","Service","Units / Issues","Version","Published",""]} rows={data.rows.map((row:Row)=>[
        <Link className="code" href={"/orders/"+row.order_number+"/report/versions/"+row.version}>{row.report_number}</Link>,
        <Link href={"/orders/"+row.order_number}>{row.order_number}</Link>,
        serviceTitle(row.service_title),
        (row.unit_count??1)+say(" unit(s)"," 件")+(Number(row.issue_count??0)>0?" · "+row.issue_count+say(" issue(s)"," 项问题"):""),
        <><span>v{row.version} </span><Tag>{row.is_current?say("Current","当前版本"):say("Historical","历史版本")}</Tag></>,
        stamp(row.published_at),<div className="actions">
          <Action sm run={async()=>{
            const {url}=await request("/orders/"+row.order_id+"/report/versions/"+row.version+"/pdf");
            location.assign(url);
          }}>{say("Download PDF","下载 PDF")}</Action>
          <Link href={"/orders/"+row.order_number+"/dispositions"}>{say("Related items","关联实物")}</Link>
        </div>,
      ])} empty={page>1?say("No published reports on this page.","本页暂无正式报告。"):query?say("No matching published reports.","无匹配的正式报告。"):say("Published inspection reports will appear here.","质检报告发布后将在此显示。")}/>}
      {data&&!error&&(page>1||data.has_more)&&<nav className="actions" aria-label={say("Report pages","报告分页")}>
        {page>1&&<Link className="button" href={pageHref(page-1)}>{say("Previous page","上一页")}</Link>}
        <span>{zh?`第 ${page} 页`:`Page ${page}`}</span>
        {data.has_more&&<Link className="button" href={pageHref(page+1)}>{say("Next page","下一页")}</Link>}
      </nav>}
    </Panel>}
  </>;
}

export function ReportShares({orderId,version}:{orderId:string;version:number}) {
  const {zh,say}=useReportCopy();
  const stamp=useWorkspaceStamp();
  const path="/orders/"+orderId+"/report/versions/"+version+"/shares";
  const {data,error,reload}=useLoad(path);
  const pending=useRef<{days:number;key:string}>(null);
  const [created,setCreated]=useState<{id:string;url:string}>();
  return <Panel title={say("Sharing · Version ","分享 · 版本 ")+version}>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>{say("Retry loading links","重新读取链接")}</button></>}
    {!data&&!error&&<p role="status">{say("Loading sharing settings…","正在读取分享设置…")}</p>}
    {data&&!error&&<>
      {data.enabled?<Form label={say("Create read-only link","创建只读链接")} run={async fields=>{
        if(!checked(fields,"confirm"))throw new Error(say("Confirm what the link will share.","请确认分享范围。"));
        const days=Number(text(fields,"days"));
        if(pending.current?.days!==days)pending.current={days,key:crypto.randomUUID()};
        const share=await request(path,"POST",{days},pending.current.key);
        pending.current=null;
        setCreated(share);reload();
      }}>
        <Select name="days" label={say("Link expires in","链接有效期")} value="7" choices={[1,7,30].map(days=>({id:String(days),label:days+(zh?" 天":days===1?" day":" days")}))}/>
        <label className="check"><input type="checkbox" name="confirm" required/>{say("Anyone with the link can see this version’s inspection results and evidence photos.","持有链接者可查看此版本的质检结果与证据照片。")}</label>
      </Form>:<Empty>{say("New share links are currently unavailable.","暂时无法创建新链接。")}</Empty>}
      {created&&<div className="notice">
        <label>{say("Copy your new link","复制新链接")}<input readOnly value={created.url} onFocus={e=>e.currentTarget.select()}/></label>
        <Action run={async()=>navigator.clipboard.writeText(created.url)}>{say("Copy link","复制链接")}</Action>
      </div>}
      <Table headers={zh?["创建时间","失效时间","状态",""]:["Created","Expires","Status",""]} rows={data.shares.map((s:Row)=>[
        stamp(s.created_at),stamp(s.expires_at),({active:say("Active","有效"),revoked:say("Revoked","已撤销"),expired:say("Expired","已过期")} as Row)[s.state],
        s.state==="active"&&<Action run={async()=>{
          if(!window.confirm(say("Revoke access for everyone using this link?","撤销所有人对此链接的访问？")))return;
          await request("/me/report-shares/"+s.id,"DELETE",{});
          if(created?.id===s.id)setCreated(undefined);
          reload();
        }}>{say("Revoke link","撤销链接")}</Action>,
      ])} empty={say("No links have been created for this version.","此版本尚未创建分享链接。")}/>
    </>}
  </Panel>;
}

// A share can omit the frozen point title. A geometric key alone cannot
// distinguish the old standard point from a renamed customer measurement.
// Only fixed non-geometric checks have an unambiguous name and unit here.
function sharedReading(key:string, value:unknown, unit:unknown, zh:boolean, publishedTitle=false) {
  const seeReport=zh?"详见完整报告":"See full report";
  const dimension=reportCheckDimension(key);
  const fixedMass=dimension==="mass" || dimension==="mass-per-area";
  const title=publishedTitle ? reportTitleOrFallback(key,zh) : reportCheckName(key,zh) ?? seeReport;
  const numeric=typeof value==="number" || typeof value==="string" && /^-?\d+(\.\d+)?$/.test(value.trim());
  if (dimension==="length" || (!fixedMass && (numeric || unit) && (!publishedTitle || title!==key))) {
    if (publishedTitle) return {title:zh?"请向报告分享人确认该测量项":"Ask the person who shared this report to confirm the measurement.",
      value:null,unit:null};
    return {title:zh?"请在完整报告中查看该测量项":"See full report for this measurement",
      value:value==null ? null : seeReport,unit:null};
  }
  const display=typeof value==="boolean" ? (value ? (zh ? "是" : "Yes") : (zh ? "否" : "No"))
    : typeof value==="string" || typeof value==="number" ? String(value) : null;
  const known=dimension==="mass" ? unit==="g" : unit==="g/m²" || unit==="g/m2";
  return {title,value:display,unit:fixedMass && numeric && !known ? zh?"单位待核实":"Unit unverified"
    : typeof unit==="string" && unit ? unit : null};
}

export function SharedReport({token}:{token:string}) {
  const {zh,say}=useReportCopy();
  const path="/public/report-shares/"+token;
  const {data,error,reload}=useLoad(path);
  return <main id="main-content">
    <div className="page-head"><p className="eyebrow">{say("SHARED INSPECTION","质检报告分享")}</p>
      <h1>{data&&!error?data.report_number:say("Shared inspection report","分享的质检报告")}</h1>
      {data&&!error&&<p>{say("Order","委托单号")} {data.order_number} · {say("Version","版本")} {data.version} · {say("Published","发布时间")} {stamp(data.published_at,zh)}</p>}
    </div>
    {error&&<><ErrorBlock error={say("This shared report is unavailable.","此分享报告不可用。")}/><button type="button" onClick={reload}>{say("Try again","重试")}</button></>}
    {!data&&!error&&<p role="status">{say("Loading shared report…","正在读取分享报告…")}</p>}
      {data&&!error&&data.sections.map((section:Row,s:number)=><Panel title={section.title} key={s}>
      <Table headers={zh?["实物","检查项","结果","证据"]:["Item","Check","Result","Evidence"]} rows={section.results.map((result:Row,r:number)=>{
        const reading=sharedReading(result.label,result.value,result.unit,zh,true);
        return [result.item,reading.title,[reportResultStatus(result.status,zh),reading.value,reading.unit].filter(Boolean).join(" · "),
          <div className="actions">{Array.from({length:result.photo_count},(_,p)=><a key={p} className="evidence-open"
            href={"/api/v1"+path+"/photos/"+s+"/"+r+"/"+p} target="_blank" rel="noreferrer">
            <img className="thumb" src={"/api/v1"+path+"/photos/"+s+"/"+r+"/"+p} alt={reading.title+say(" evidence "," 证据 ")+(p+1)} loading="lazy"/>
          </a>)}</div>,
        ];
      })}/>
    </Panel>)}
  </main>;
}

export function SharedInspectionSummary({facts}:{facts:Row}) {
  const {zh,say}=useReportCopy();
  // Only labels are localized. Text values come from the server's approved,
  // release-pinned projection, never an alternative locale or a raw fact.
  const parts=new Map([
    ["main",say("Whole item","整件")],["visual",say("Visual check","外观检查")],
    ["measurement",say("Measurement","测量")],
  ]);
  const scope=facts.sampling_disclosure;
  const counts=[
    [say("Declared","申报数量"),scope?.declared_qty],
    [say("Received","到仓实物"),scope?.arrived_physical_qty],
    [say("Selected for inspection","本次选检"),scope?.selected_for_inspection_qty],
    [say("In custody only · not inspected","仅保管，未检"),scope?.uninspected_custody_only_qty],
  ] as const;
  const validCount=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
  const seeReport=say("See full report","详见完整报告");
  // Reuse the customer report table's stacked cells on narrow public views.
  return <div className="workspace-customer"><Panel title={say("Inspection records and sampling","检测记录与抽样说明")}
    subtitle={say("Results apply only to the inspected items. Open the published report for item-by-item details.",
      "检测记录仅适用于实际受检的物件。请打开已发布的在线报告查看逐件详情。")}>
    {counts.some(([,v])=>validCount(v)&&v>0)
      ? <div className="metric-strip">{counts.map(([label,n])=><div className="metric" key={label}>
        <span>{label}</span><strong>{validCount(n)?n:"—"}</strong>
      </div>)}</div>
      : <p className="muted">{say("See the published report for sampling details.","抽样范围请查看已发布的报告。")}</p>}
    <Table headers={zh?["检查项","部位 / 类型","状态","记录值","单位"]:["Check","Component / type","Status","Recorded value","Unit"]}
      rows={(facts.measurements??[]).map((m:Row)=>{
        const reading=sharedReading(m.item_key,m.typed_value,m.unit,zh);
        return [reading.title,parts.get(m.component)??seeReport,reportResultStatus(m.status,zh),
          reading.value??"—",reading.unit??"—"];
      })} empty={say("No measurement rows recorded.","没有已记录的测量项。")}/>
  </Panel></div>;
}

export function SharedBusinessReport({token}:{token:string}) {
  const {zh,say}=useReportCopy();
  const path="/public/business-report-shares/"+token;
  const {data,error,reload}=useLoad(path);
  return <main id="main-content">
    <div className="page-head">
      <p className="eyebrow">{say("CONTROLLED REPORT ACCESS","受控报告分享")}</p>
      <h1>{data&&!error?data.report_code:say("Shared inspection report","分享的质检报告")}</h1>
      {data&&!error&&<p>{say("Order","委托单号")} {data.order_public_no} · {say("Release","发布单")} {data.release_code} · {say("Inspection","检查版本")} v{data.fact_version}{data.is_superseded?say(" (Superseded by newer revision)","（已有修订版）"):""}</p>}
    </div>
    {error&&<><ErrorBlock error={say("This shared report link is unavailable, expired, or has been revoked.","该报告链接不可用、已过期或已被撤销。")}/><button type="button" onClick={reload}>{say("Try again","重试")}</button></>}
    {!data&&!error&&<p role="status">{say("Loading shared report…","正在读取分享报告…")}</p>}
    {data&&!error&&<>
      <Panel title={say("Published Artifacts & Verification","已发布的报告与验真")} subtitle={say("Access expires: ","有效期至：")+stamp(data.expires_at,zh)+" · "+(data.allow_pdf_download?say("PDF download allowed","可下载 PDF"):say("Online only","仅限在线查看"))}>
        <div className="actions">
          {(data.artifacts??[]).map((a:Row,idx:number)=><a key={idx} className="button sm" href={a.download_url} target="_blank" rel="noreferrer">
            {a.locale} {a.artifact_kind==="pdf"?"PDF":say("Online View","在线查看")}
          </a>)}
          <a className="button sm" href={data.verification_url} target="_blank" rel="noreferrer">{say("Verify Authenticity (QR)","报告验真")}</a>
        </div>
      </Panel>
      {data.sanitized_facts&&<SharedInspectionSummary facts={data.sanitized_facts}/>}
    </>}
  </main>;
}
