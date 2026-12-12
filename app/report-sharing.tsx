"use client";

import { Fragment, useRef, useState } from "react";
import Link from "next/link";
import { ContactSupport } from "./customer-support";
import { useSearchParams } from "next/navigation";
import { Action, checked, Empty, ErrorBlock, Form, Panel, request, Select, stamp, useWorkspaceStamp, Table, Tag, text, useLoad, type Row } from "./ui";

export function PublishedReports() {
  const stamp=useWorkspaceStamp();
  const search=useSearchParams(),params=new URLSearchParams();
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
  const {data,error,reload}=useLoad("/me/reports?"+apiParams);
  function pageHref(target:number) {
    const next=new URLSearchParams(params);
    if(target>1)next.set("page",String(target));
    return "/reports"+(next.size?"?"+next:"");
  }
  const inProgress:Row[]=data?.in_progress_orders??[];
  const progressLabels:Record<string,{label:string;tone:"yellow"|"blue"|"red"|"gray"}>={
    awaiting_samples:{label:"Awaiting warehouse check-in",tone:"yellow"},
    on_hold:{label:"On hold · review needed",tone:"red"},
    samples_ready:{label:"Samples ready",tone:"blue"},
    queued:{label:"Queued for inspection",tone:"blue"},
    inspecting:{label:"Inspection underway",tone:"blue"},
    qa_review:{label:"Independent QA review",tone:"yellow"},
  };
  const {data:bizData,error:bizError,reload:reloadBiz}=useLoad("/me/business-reports");
  const [selectedBizId,setSelectedBizId]=useState<string|null>(null);
  const {data:bizDetail,reload:reloadBizDetail}=useLoad(selectedBizId?"/me/business-reports/"+selectedBizId:null);
  const [createdBizShare,setCreatedBizShare]=useState<{url:string;token:string}|null>(null);
  const bizItems:Row[]=bizData?.items??[];
  return <>
    <div className="page-head"><h1>Reports</h1>
      <p className="muted">Find a published report, search by SKU or product name, verify authenticity via QR, or track active inspections in progress.</p></div>
    <Panel title={`Official Bilingual Business Reports (${bizItems.length})`} subtitle="Published, QA-verified reports. Unpublished drafts remain strictly hidden; downloaded HTML/PDF match the exact approved snapshot.">
      {bizError&&<ErrorBlock error={bizError}/>}
      {bizData&&<Table headers={["Report Code","Order","Service","Delivered Locales","Published","Free Storage","Actions"]} rows={bizItems.map((item:Row)=>[
        <span key="rc" className="code">{item.report_code}</span>,
        <Link key="ord" href={"/orders/"+item.order_public_no}>{item.order_public_no}</Link>,
        String(item.report_kind??"product_inspection").replace(/_/g," "),
        <div key="locs" className="actions">{(item.delivered_locales??[]).map((loc:string)=><Tag key={loc} tone="blue">{loc}</Tag>)}{(item.available_additional_locales??[]).map((loc:string)=><Action key={"req-"+loc} sm run={async()=>{
          await request("/me/business-reports/"+item.business_report_id+"/locale-requests","POST",{locale:loc},crypto.randomUUID());
          reloadBiz();
          if(selectedBizId===item.business_report_id)reloadBizDetail();
        }}>Request {loc}</Action>)}</div>,
        stamp(item.latest_release?.published_at),
        item.free_storage_until?stamp(item.free_storage_until):<span className="small muted">—</span>,
        <div key="acts" className="actions">
          {(item.delivered_locales??[]).map((loc:string)=><Fragment key={"dl-"+loc}>
            <a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/file?locale=${encodeURIComponent(loc)}&format=pdf`} target="_blank" rel="noreferrer">{loc} PDF</a>
            <a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/file?locale=${encodeURIComponent(loc)}&format=html`} target="_blank" rel="noreferrer">{loc} Online</a>
          </Fragment>)}
          <a className="button sm" href={`/api/v1/me/business-reports/${item.business_report_id}/export.csv`}>CSV</a>
          <Link className="button sm" href={`/verify/report/${encodeURIComponent(String(item.report_code))}`}>QR Verify</Link>
          <Action sm run={async()=>{setSelectedBizId(selectedBizId===item.business_report_id?null:item.business_report_id);setCreatedBizShare(null);}}>
            {selectedBizId===item.business_report_id?"Hide Details":"Shares & Actions"}
          </Action>
        </div>,
      ])} empty="Published bilingual reports will appear here once QA approves and releases them."/>}
      {bizDetail&&<div className="panel" style={{marginTop:12}}>
        <div className="row between flexwrap" style={{gap:12}}>
          <div><strong>{bizDetail.report_code}</strong> · Order {bizDetail.order_public_no} · Fact v{bizDetail.current_fact_version}</div>
          <div className="actions">
            <ContactSupport kind="report" reference={bizDetail.business_report_id} order={bizDetail.order_public_no}/>
            {(bizDetail.downstream_actions??[]).map((da:Row)=><Link key={da.action} className="button sm" href={da.href}>{da.label_en}</Link>)}
            <Action sm run={async()=>{
              const res=await request("/me/business-reports/"+bizDetail.business_report_id+"/shares","POST",{
                allowed_locales:bizDetail.delivered_locales,allow_pdf_download:true,ttl_hours:168,
              },crypto.randomUUID());
              setCreatedBizShare({url:res.share_url,token:res.token});
              reloadBizDetail();
            }}>Create Controlled Share Link</Action>
          </div>
        </div>
        {Boolean(bizDetail.purchased_video_clips?.length) && <ul className="stack-xs">
          {(bizDetail.purchased_video_clips as Row[]).map(clip => <li key={clip.evidence_id}>
            <a href={clip.url} target="_blank" rel="noreferrer">{clip.item_code} · {clip.demonstration} · {clip.duration_ms / 1000}s</a>
          </li>)}
        </ul>}
        {createdBizShare&&<div className="notice" style={{marginTop:8}}>
          <label>One-time Share Link<input readOnly value={createdBizShare.url} onFocus={e=>e.currentTarget.select()}/></label>
        </div>}
        <Table headers={["Token Preview","Locales","PDF Allowed","Expires","Views","Status",""]} rows={(bizDetail.shares??[]).map((s:Row)=>[
          <span key="tp" className="code">{s.token_preview}</span>,
          (s.allowed_locales??[]).join(", "),
          s.allow_pdf_download?"Yes":"No",
          stamp(s.expires_at),
          String(s.access_count??0),
          s.revoked_at?<Tag tone="red">Revoked</Tag>:<Tag tone="green">Active</Tag>,
          !s.revoked_at&&<Action key="rev" sm run={async()=>{
            await request("/me/business-report-shares/"+s.id+"/revoke","POST",{reason:"revoked_in_portal"},crypto.randomUUID());
            reloadBizDetail();
          }}>Revoke</Action>,
        ])} empty="No controlled share links created yet."/>
      </div>}
    </Panel>
    {inProgress.length>0&&<Panel title={`Inspections In Progress (${inProgress.length})`} subtitle="Reports are published automatically after inspection and independent QA approval.">
      <Table headers={["Order","Service","Stage","Units","Estimated / SLA",""]} rows={inProgress.map((o:Row)=>{
        const st=progressLabels[o.state]??{label:String(o.state).replace(/_/g," "),tone:"gray" as const};
        return [
          <Link key="o" className="code" href={"/orders/"+o.order_number}>{o.order_number}</Link>,
          o.service_title??"Inspection",
          <Tag tone={st.tone}>{st.label}</Tag>,
          `${o.unit_count} unit(s)`,
          o.eta_at?stamp(o.eta_at):<span className="small muted">Starts once samples arrive &amp; verified</span>,
          <Link key="go" className="button sm" href={"/orders/"+o.order_number}>View order →</Link>,
        ];
      })}/>
    </Panel>}
    <Panel title="Published inspections">
      <form action="/reports" method="get" className="form inline-form" key={query}>
        <label>Order, report, SKU, or product name<input name="reference" defaultValue={params.get("reference")??""} maxLength={120}/></label>
        <label>Version<input name="version" type="number" min={1} step={1} max={2147483647} defaultValue={params.get("version")??""}/></label>
        <label className="check"><input type="checkbox" name="history" value="1" defaultChecked={history}/>Include historical versions</label>
        <button className="primary" type="submit">Find reports</button>
        {query&&<Link href="/reports">Clear filters</Link>}
      </form>
      {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>Try again</button></>}
      {!data&&!error&&<p role="status">Loading published reports…</p>}
      {data&&!error&&<Table headers={["Report","Order","Service","Units / Issues","Version","Published",""]} rows={data.rows.map((row:Row)=>[
        <Link className="code" href={"/orders/"+row.order_number+"/report/versions/"+row.version}>{row.report_number}</Link>,
        <Link href={"/orders/"+row.order_number}>{row.order_number}</Link>,
        row.service_title??"Inspection",
        `${row.unit_count??1} unit(s)${Number(row.issue_count??0)>0?` · ${row.issue_count} issue(s)`:""}`,
        <><span>v{row.version} </span><Tag>{row.is_current?"Current":"Historical"}</Tag></>,
        stamp(row.published_at),<div className="actions">
          <Action sm run={async()=>{
            const {url}=await request("/orders/"+row.order_id+"/report/versions/"+row.version+"/pdf");
            location.assign(url);
          }}>Download PDF</Action>
          <Link href={"/orders/"+row.order_number+"/dispositions"}>Related items</Link>
        </div>,
      ])} empty={page>1?"No published reports on this page.":query?"No matching published reports.":"Published inspection reports will appear here."}/>}
      {data&&!error&&(page>1||data.has_more)&&<nav className="actions" aria-label="Report pages">
        {page>1&&<Link className="button" href={pageHref(page-1)}>Previous page</Link>}
        <span>Page {page}</span>
        {data.has_more&&<Link className="button" href={pageHref(page+1)}>Next page</Link>}
      </nav>}
    </Panel>
  </>;
}

export function ReportShares({orderId,version}:{orderId:string;version:number}) {
  const stamp=useWorkspaceStamp();
  const path="/orders/"+orderId+"/report/versions/"+version+"/shares";
  const {data,error,reload}=useLoad(path);
  const pending=useRef<{days:number;key:string}>(null);
  const [created,setCreated]=useState<{id:string;url:string}>();
  return <Panel title={"Sharing · Version "+version}>
    {error&&<><ErrorBlock error={error}/><button type="button" onClick={reload}>Retry loading links</button></>}
    {!data&&!error&&<p role="status">Loading sharing settings…</p>}
    {data&&!error&&<>
      {data.enabled?<Form label="Create read-only link" run={async fields=>{
        if(!checked(fields,"confirm"))throw new Error("Confirm what the link will share.");
        const days=Number(text(fields,"days"));
        if(pending.current?.days!==days)pending.current={days,key:crypto.randomUUID()};
        const share=await request(path,"POST",{days},pending.current.key);
        pending.current=null;
        setCreated(share);reload();
      }}>
        <Select name="days" label="Link expires in" value="7" choices={[1,7,30].map(days=>({id:String(days),label:days+" day"+(days===1?"":"s")}))}/>
        <label className="check"><input type="checkbox" name="confirm" required/>Anyone with the link can see this version’s inspection results and evidence photos.</label>
      </Form>:<Empty>New share links are currently unavailable.</Empty>}
      {created&&<div className="notice">
        <label>Copy your new link<input readOnly value={created.url} onFocus={e=>e.currentTarget.select()}/></label>
        <Action run={async()=>navigator.clipboard.writeText(created.url)}>Copy link</Action>
      </div>}
      <Table headers={["Created","Expires","Status",""]} rows={data.shares.map((s:Row)=>[
        stamp(s.created_at),stamp(s.expires_at),({active:"Active",revoked:"Revoked",expired:"Expired"} as Row)[s.state],
        s.state==="active"&&<Action run={async()=>{
          if(!window.confirm("Revoke access for everyone using this link?"))return;
          await request("/me/report-shares/"+s.id,"DELETE",{});
          if(created?.id===s.id)setCreated(undefined);
          reload();
        }}>Revoke link</Action>,
      ])} empty="No links have been created for this version."/>
    </>}
  </Panel>;
}

export function SharedReport({token}:{token:string}) {
  const path="/public/report-shares/"+token;
  const {data,error,reload}=useLoad(path);
  const labels:Record<string,string>={RECORDED:"Recorded",OBSERVED_ISSUE:"Issue observed",NOT_OBSERVED:"Not observed",
    NOT_TESTED:"Not tested",NOT_APPLICABLE:"Not applicable",BLOCKED:"Blocked"};
  return <main id="main-content" className="shell public-shell">
    <div className="page-head"><p className="eyebrow">QC WAREHOUSE / SHARED INSPECTION</p>
      <h1>{data&&!error?data.report_number:"Shared inspection report"}</h1>
      {data&&!error&&<p>Order {data.order_number} · Version {data.version} · Published {stamp(data.published_at)}</p>}
    </div>
    {error&&<><ErrorBlock error="This shared report is unavailable."/><button type="button" onClick={reload}>Try again</button></>}
    {!data&&!error&&<p role="status">Loading shared report…</p>}
      {data&&!error&&data.sections.map((section:Row,s:number)=><Panel title={section.title} key={s}>
      <Table headers={["Item","Check","Result","Evidence"]} rows={section.results.map((result:Row,r:number)=>[
        result.item,result.label,[labels[result.status]??result.status,result.value,result.unit].filter(v=>v!==null&&v!==undefined).map(String).join(" · "),
        <div className="actions">{Array.from({length:result.photo_count},(_,p)=><a key={p} className="evidence-open"
          href={"/api/v1"+path+"/photos/"+s+"/"+r+"/"+p} target="_blank" rel="noreferrer">
          <img className="thumb" src={"/api/v1"+path+"/photos/"+s+"/"+r+"/"+p} alt={result.label+" evidence "+(p+1)} loading="lazy"/>
        </a>)}</div>,
      ])}/>
    </Panel>)}
  </main>;
}

export function SharedBusinessReport({token}:{token:string}) {
  const path="/public/business-report-shares/"+token;
  const {data,error,reload}=useLoad(path);
  return <main id="main-content" className="shell public-shell">
    <div className="page-head">
      <p className="eyebrow">QC WAREHOUSE / CONTROLLED SHARED REPORT</p>
      <h1>{data&&!error?data.report_code:"Shared inspection report"}</h1>
      {data&&!error&&<p>Order {data.order_public_no} · Release {data.release_code} · Fact v{data.fact_version}{data.is_superseded?" (Superseded by newer revision)":""}</p>}
    </div>
    {error&&<><ErrorBlock error="This shared report link is unavailable, expired, or has been revoked."/><button type="button" onClick={reload}>Try again</button></>}
    {!data&&!error&&<p role="status">Loading shared report…</p>}
    {data&&!error&&<>
      <Panel title="Published Artifacts & Verification">
        <div className="actions">
          {(data.artifacts??[]).map((a:Row,idx:number)=><a key={idx} className="button sm" href={a.download_url} target="_blank" rel="noreferrer">
            {a.locale} {a.artifact_kind==="pdf"?"PDF":"Online View"}
          </a>)}
          <a className="button sm" href={data.verification_url} target="_blank" rel="noreferrer">Verify Authenticity (QR)</a>
        </div>
      </Panel>
      {data.sanitized_facts&&<Panel title="Inspection Measurements & Sampling Disclosure">
        <Table headers={["Point","Component","Status","Actual","Unit"]} rows={(data.sanitized_facts.measurements??[]).map((m:Row,i:number)=>[
          <span key={"k"+i} className="code">{m.item_key}</span>,m.component,m.status,String(m.typed_value??"—"),String(m.unit??"—"),
        ])} empty="No measurement rows recorded."/>
      </Panel>}
    </>}
  </main>;
}
