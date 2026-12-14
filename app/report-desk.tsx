"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Action, checked, CodeButton, Empty, ErrorBlock, Field, Form, MediaButton, Panel, request, Select, StaffObjectDrawer, type StaffObjectTarget, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import { BusinessReportQaDetail, BusinessReportQueue, ReportFactsPanel, useQaLabels } from "./report-facts-panel";
import { useLocale } from "./locale-context";

export function ReportDesk({actor}:{actor?:Row}={}) {
  useLocale();
  const {say,states,display}=useQaLabels();
  const query=useSearchParams().get("order")?.trim().toUpperCase()??"";
  const [stateFilter,setStateFilter]=useState<"all"|"submitted"|"qa_approved"|"published"|"draft">("all");
  const {data,error,reload}=useLoad("/staff/reports"+(query?"?"+new URLSearchParams({order:query}):""));
  const corrections=useLoad("/staff/reports/corrections");
  const correctionRows:Row[]=corrections.data?.items??[];
  const stageLabels:Record<string,string>={
    approval_required:say("Awaiting independent authorization","待异人核准"),
    source_required:say("Verify the original result and scope","原报告或实测范围待核实"),
    scope_required:say("Requires approved scope, payment and compilation","待正式范围确认、到账及编译"),
    outbound_review:say("Out of custody. Review alternatives.","已出库，需复核替代处理"),
    published:say("Amendment published. Verify closure.","修订版已发布，待核实结案"),
    reinspection_in_progress:say("Dispatched","已派工"),
  };
  const allRows:Row[]=data?.rows??[];
  const filteredRows=allRows.filter((v:Row)=>stateFilter==="all"?true:v.state===stateFilter);
  const canReviewRole=Boolean(actor?.roles?.some((r:string)=>r==="reviewer"||r==="super_admin"));
  return <>
    <div className="page-head row">
      <div><h1>{say("Report review and revisions","报告复核与修订工作台")}</h1>
        <p className="muted">{say("Compare measurements, translations and photo evidence. Inspectors cannot approve their own work. Drafts cannot overwrite published reports.","按复核状态分组核对实测数据、中英文译文及图片证据；严禁检验员自审，发布版本不可被后续草稿覆盖。")}</p></div>
      <div className="head-actions">
        <button type="button" className="button sm" onClick={()=>{reload();corrections.reload();}}>{say("Refresh queue","刷新报告队列")}</button>
      </div>
    </div>
    {actor&&!canReviewRole&&<div className="notice" style={{marginBottom:12}}><strong>{say("Read-only access: ","只读监督视图：")}</strong>{say("You can view reports and progress. Only independent reviewers can approve or return a report.","当前账号角色仅可查阅报告版本与复核进度；批准或退回重检仅限独立复核员（reviewer）。")}</div>}
    <BusinessReportQueue key={query} actor={actor} query={query}/>
    {correctionRows.length>0&&(
      <Panel title={say("Corrections, revocations and frozen benchmarks","发布后纠偏、撤销与标杆冻结工单")}>
        <Table
          headers={[say("Case","纠偏工单"),say("Report number","报告编号"),say("Correction / responsibility","纠偏类型 / 责任"),say("Custody","在库状态"),say("Status","状态"),say("Holds","关联冻结"),say("Work and review","派工与复核")]}
          rows={correctionRows.map((c:Row)=>[
            <span key="code" className="code">{c.case_code}</span>,
            <div key="rc" className="cell-stack"><span className="code">{c.report_code} · v{c.affected_version}</span>
              <small>{c.item_codes?.join(" · ")}</small></div>,
            `${display(c.correction_kind)} · ${display(c.responsibility)}`,
            display(c.physical_custody_at_open),
            <Tag key="st" tone={c.status==="revoked"?"red":c.status==="superseded"?"green":c.status==="closed_with_limitations"?"gray":"yellow"}>{c.status==="open"?say("Open","已受理"):stageLabels[c.reinspection?.stage]??display(c.status)}</Tag>,
            `${say("Samples: ","样品:")}${Array.isArray(c.frozen_item_ids)?c.frozen_item_ids.length:0} · ${say("Benchmarks: ","标杆:")}${Array.isArray(c.frozen_benchmark_ids)?c.frozen_benchmark_ids.length:0}`,
            <div key="retest" className="cell-stack">
              {c.reinspection?.jobs?.map((j:Row)=><Link key={j.id} href={"/wh/task/"+j.id}>
                {j.item_code} · {display(j.state)} · {say("Readings","实测")} {j.recorded}/{j.points} · {say("Photos","照片")} {j.evidence}
              </Link>)}
              {canReviewRole&&actor?.id!==c.opened_by&&<>
                {c.status==="reinspection_in_progress"&&c.reinspection?.stage==="approval_required"&&<details>
                  <summary>{say("Review free reinspection","核准平台免费复测")}</summary>
                  <p>{c.reason}</p><p>{c.scope_summary}</p>
                  <p>{say("Check the original report version, item codes and platform responsibility. Dispatch covers the original measured points only.","核实原报告版本、实物码及平台责任。仅派发原实测数值点，不新增范围。")}</p>
                  <Action idempotent run={async k=>{
                    await request("/staff/reports/corrections/"+c.id+"/reinspection/start","POST",{authorize:true},k);
                    corrections.reload();
                  }}>{say("Authorize and notify inspectors","批准并通知检查员")}</Action>
                </details>}
                {c.reinspection?.stage==="outbound_review"&&<details>
                  <summary>{say("Out of custody: check alternatives","实物已出库，复核替代处理")}</summary>
                  <p>{c.reason}</p>
                  <Form idempotent label={say("Record physical limits and close review","记录实际限制并完成复核")} run={async (f,k)=>{
                    await request("/staff/reports/corrections/"+c.id+"/close-limitation","POST",{
                      limitation_reason:text(f,"limit"),resolution_note:text(f,"resolution")},k);
                    corrections.reload();
                  }}>
                    <Field name="limit" label={say("Custody evidence","出库依据")}/>
                    <Field name="resolution" label={say("Alternative action","替代处理")}/>
                  </Form>
                </details>}
                {c.reinspection?.stage==="published"&&<details>
                  <summary>{c.reinspection.release_code} · {say("Verify closure","核实结案")}</summary>
                  <Form idempotent label={say("Complete this correction","完成本次纠正")} run={async(f,k)=>{
                    await request("/staff/reports/corrections/"+c.id+"/complete-revision","POST",{
                      new_release_id:c.reinspection.release_id,resolution_note:text(f,"resolution")},k);
                    corrections.reload();
                  }}>
                    <Field name="resolution" label={say("Verified outcome","已核实的处理结果")}/>
                  </Form>
                </details>}
              </>}
            </div>,
          ])}
          empty={say("No report corrections.","暂无报告纠偏工单。")}
        />
      </Panel>
    )}
    <Panel title={say("Report version history","报告版本队列")}>
      <div className="actions" style={{marginBottom:10,flexWrap:"wrap"}}>
        {([
          ["all",`${say("All (","全部 (")}${allRows.length})`],
          ["submitted",`${say("Pending review (","待独立复核 (")}${allRows.filter(r=>r.state==="submitted").length})`],
          ["qa_approved",`${say("Approved (","已批待发 (")}${allRows.filter(r=>r.state==="qa_approved").length})`],
          ["published",`${say("Published (","已发布 (")}${allRows.filter(r=>r.state==="published").length})`],
          ["draft",`${say("Drafts / returns (","草稿/已退回 (")}${allRows.filter(r=>r.state==="draft").length})`],
        ] as const).map(([key,txt])=><button key={key} type="button" className={"button sm"+(stateFilter===key?" primary":"")} onClick={()=>setStateFilter(key)}>{txt}</button>)}
      </div>
      <form className="form inline-form" action="/wh/review" method="get" key={query}>
        <label>{say("Original inspection order","原质检订单号")}<input name="order" defaultValue={query} required maxLength={64}/></label>
        <button type="submit" className="primary">{say("Find report","查报告")}</button><Link href="/wh/review">{say("Recent versions","全部近期版本")}</Link>
      </form>
      {error&&<ErrorBlock error={error}/>}
      {!data&&!error&&<p role="status">{say("Loading reports…","正在读取报告…")}</p>}
      {data&&!error&&<Table headers={[say("Order / customer","订单 / 客户"),say("Service","服务类型"),say("Version","版本"),say("Status / review rules","状态 / SoD"),say("Submitted by / revision note","提交人 / 修订说明"),say("Created","建立时间"),say("Actions","操作")]} rows={filteredRows.map((v:Row)=>{
        const isSelf=Boolean(actor?.id&&v.created_by===actor.id);
        return [
          <div key="o" className="cell-stack">
            <Link className="code" href={"/wh/review/"+v.id}>{v.public_no}</Link>
            {v.receiving_code&&<small className="code muted">{v.receiving_code}</small>}
          </div>,
          v.service_title??"—",
          `v${v.version}`,
          <div key="st" className="actions">
            <Tag tone={v.state==="submitted"?"yellow":v.state==="published"?"green":"outline"}>{states[v.state]??v.state}</Tag>
            {isSelf&&v.state==="submitted"&&<Tag tone="red">{say("Cannot approve your own submission","本人提交不可自审")}</Tag>}
          </div>,
          <div key="r" className="cell-stack">
            <span>{v.created_by_name??"—"}</span>
            {v.amend_reason&&<small className="muted">{v.amend_reason}</small>}
          </div>,
          stamp(v.created_at),
          <Link key="go" className="button sm" href={"/wh/review/"+v.id}>{v.state==="submitted"&&canReviewRole&&!isSelf?say("Review →","进入复核 →"):say("View details →","查看详情 →")}</Link>,
        ];
      })} empty={say("No matching reports.","没有符合条件的报告。")}/>}
    </Panel>
  </>;
}
function valueOf(result:Row) {
  if(result.typed_value!==null&&result.typed_value!==undefined)return String(result.typed_value)+(result.unit?" "+result.unit:"");
  return result.reason??result.status;
}
type DraftTranslationEntry={
  section:number;
  result:number;
  hasTypedField:boolean;
  hasReasonField:boolean;
  typed_value_en:string;
  reason_en:string;
  annotations_en:string[];
};
export function ReportQaTarget({id,actor}:{id:string;actor:Row}) {
  const {say}=useQaLabels();
  const {data:pin,error}=useLoad("/staff/reports/qa-target/"+id);
  if(error)return <><Link href="/wh/review">{say("← Report queue","← 报告队列")}</Link><ErrorBlock error={error}/></>;
  if(!pin)return <p role="status">{say("Checking report version and warehouse access…","正在核对报告版本及仓库权限…")}</p>;
  if(pin.kind==="legacy")return <StaffReport key={pin.version_id} id={pin.version_id} actor={actor} pin={pin}/>;
  return <>
    <div className="page-head"><Link href="/wh/review">{say("← Report queue","← 报告队列")}</Link>
      <h1>{say("Independent report review","独立报告复核")}</h1><p>{pin.order_public_no} · {pin.report_code}</p>
    </div>
    <Panel title={pin.variant_id?say("Selected candidate · ","指定候选 · ")+pin.locale+" · "+(pin.artifact_kind==="pdf"?"PDF":say("Online report","在线报告")):say("Check the frozen inspection against all language versions","核对冻结事实与各语种候选")}>
      {pin.variant_id&&<p><Link href={"/wh/qa/"+pin.fact_id}>{say("View all languages and release conditions for this inspection","查看同一检查版本全部语种与发布条件")}</Link></p>}
      <BusinessReportQaDetail businessReportId={pin.business_report_id} actor={actor} pin={pin} onChanged={()=>{}}/>
    </Panel>
  </>;
}
export function StaffReport({id,actor,pin}:{id:string;actor:Row;pin?:Row}) {
  const {zh,say,states,display}=useQaLabels();
  const {data,error,reload}=useLoad("/staff/reports/"+id);
  const [drawer,setDrawer]=useState<StaffObjectTarget|null>(null);
  const [drafts,setDrafts]=useState<Record<string,DraftTranslationEntry>>({});
  const [batchSavedNotice,setBatchSavedNotice]=useState<string>("");
  useEffect(()=>{
    if(!data?.candidate || data.candidate.opened)return;
    window.addEventListener("focus",reload);
    return ()=>window.removeEventListener("focus",reload);
  },[data?.candidate,reload]);
  const editing=data?.state==="draft"&&data.snapshot.amends_version&&data.created_by===actor.id;
  const hasReviewRole=actor.roles.some((r:string)=>r==="reviewer"||r==="super_admin");
  const isSelfReview=Boolean(data&&(data.created_by===actor.id||data.snapshot.sections.some((s:Row)=>s.inspector_id===actor.id)));
  const canReview=data?.state==="submitted"&&hasReviewRole&&!isSelfReview;
  const canReject=data?.state==="submitted"&&actor.roles.includes("reviewer")&&!isSelfReview;
  const canAmend=data?.state==="published"&&actor.roles.some((r:string)=>["reviewer","warehouse_admin","super_admin"].includes(r));
  const hasChinese=(val:unknown)=>/\p{Script=Han}/u.test(String(val??""));

  useEffect(()=>{
    if(!data?.snapshot?.sections) return;
    const init:Record<string,DraftTranslationEntry>={};
    data.snapshot.sections.forEach((section:Row,s:number)=>{
      (section.results??[]).forEach((res:Row,r:number)=>{
        const typedIsZh=typeof res.typed_value==="string"&&hasChinese(res.typed_value);
        const hasTypedField=Boolean(typedIsZh||res.typed_value_zh);
        const reasonIsZh=hasChinese(res.reason);
        const hasReasonField=Boolean(reasonIsZh||res.reason_zh||res.reason);
        const anns=Array.isArray(res.annotations)?res.annotations:[];
        if(hasTypedField||hasReasonField||anns.length>0) {
          init[`${s}-${r}`]={
            section:s,
            result:r,
            hasTypedField,
            hasReasonField,
            typed_value_en:typedIsZh?"":(typeof res.typed_value==="string"?res.typed_value:""),
            reason_en:reasonIsZh?"":String(res.reason??""),
            annotations_en:anns.map((a:Row)=>hasChinese(a.label)?"":String(a.label??"")),
          };
        }
      });
    });
    setDrafts(init);
  },[data?.revision,data?.id]);

  const updateDraft=(key:string,updater:(prev:DraftTranslationEntry)=>DraftTranslationEntry)=>{
    setDrafts(prev=>prev[key]?{...prev,[key]:updater(prev[key]!)}:prev);
  };

  const untranslatedItems:{key:string;anchorId:string;item:string;label:string}[]=[];
  if(data?.snapshot?.sections) {
    data.snapshot.sections.forEach((section:Row,s:number)=>{
      (section.results??[]).forEach((result:Row,r:number)=>{
        const annHasZh=Array.isArray(result.annotations)&&result.annotations.some((a:Row)=>hasChinese(a.label));
        const needsEn=hasChinese(result.reason)||(typeof result.typed_value==="string"&&hasChinese(result.typed_value))||annHasZh;
        if(needsEn) {
          untranslatedItems.push({
            key:`${s}-${r}`,
            anchorId:`tr-${s}-${r}`,
            item:String(result.item??`#${r+1}`),
            label:String(result.label??result.item_key??""),
          });
        }
      });
    });
  }

  if(pin?.candidate_id&&data&&(pin.revision!==data.revision||pin.candidate_id!==data.candidate?.id))
    return <p className="notice">{say("The selected candidate is no longer current. ","指定候选已不再有效。")}<Link href="/wh/review">{say("Back to report queue","返回报告队列")}</Link></p>;
  return <>
    <div className="page-head"><Link href="/wh/review">{say("← Report queue","← 报告队列")}</Link><p className="eyebrow report-eyebrow">WAREHOUSE / REPORT VERSION</p>
      <h1>{data?.public_no??say("Report version","报告版本")}</h1>{data&&<p>{say("Version","版本")} {data.version} · <Tag>{states[data.state]}</Tag></p>}</div>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{say("Loading report…","正在读取报告内容…")}</p>}
    {data&&!error&&<>
      {(data.customer_notes||data.order_lines?.length>0)&&<Panel title={say("Customer order details","客户委托核对上下文")}>
        <p><strong>{say("Customer: ","客户编号：")}</strong><span className="code">{data.receiving_code??"—"}</span> · <strong>{say("Order: ","订单：")}</strong><span className="code">{data.public_no}</span></p>
        {data.customer_notes&&<p className="notice"><strong>{say("Customer requirements and notes: ","客户特别要求与备注：")}</strong>{data.customer_notes}</p>}
        {(data.order_lines??[]).map((ol:Row)=>(
          <div key={ol.id} className="small" style={{marginTop:6}}>
            <strong>{ol.title?.[zh?"zh-CN":"en-US"]??ol.title?.en??say("Order line","委托行")}</strong>
            {Array.isArray(ol.expected_items)&&ol.expected_items.length>0&&<ul style={{margin:"4px 0 0 18px"}}>
              {ol.expected_items.map((ei:Row,idx:number)=><li key={idx}>
                #{ei.position} {ei.item_code?<span className="code">{ei.item_code} </span>:null}
                {ei.declared_fields?.name||ei.declared_fields?.sku_code||ei.declared_fields?.sample_code||say("Sample","样品")}
                {ei.declared_fields?.color_declared?` · ${ei.declared_fields.color_declared}`:""}
                {ei.declared_fields?.size_label?` · ${say("Size ","尺码 ")}${ei.declared_fields.size_label}`:""}
                {ei.declared_fields?.notes?` · ${say("Note: ","备注：")}${ei.declared_fields.notes}`:""}
              </li>)}
            </ul>}
          </div>
        ))}
      </Panel>}
      {data.amend_reason&&<Panel title={say("Reason for revision","本次修订原因")}><p>{data.amend_reason}</p>
        {data.review_feedback&&<p className="notice">{say("Review feedback ·","复核意见 ·")} {data.review_feedback}</p>}</Panel>}
      {data.state==="submitted"&&!hasReviewRole&&<div className="notice" style={{marginBottom:12}}><strong>{say("Read only: ","只读查看模式：")}</strong>{say("Only independent reviewers or authorized administrators can review English, approve or return a report.","仅独立复核员（reviewer）或超级管理员（super_admin）可执行报告英文校对、批准发布或退回重检。")}</div>}
      {data.state==="submitted"&&hasReviewRole&&isSelfReview&&<Panel title={say("Independent review required","独立复核限制")}>
        <p className="notice">{say("You submitted or inspected this report. Another reviewer must check the English and approve it.","当前账号为该报告版本的提交人或执行检查员。按职责分离规则，须由另一名独立复核员（reviewer）执行英文校对与批准。")}</p>
      </Panel>}
      {canReview&&<Panel title={say("English review and batch save","双语校对导航与一键批量保存译文")} subtitle={say("The original Chinese observations are retained. This report and PDF display the reviewed English. Saving translations does not publish the report; approval is separate.","现场中文原始观察永久保留在中文原记字段，客户可见报告与 PDF 仅呈现校对后的客观英文事实。保存译文不会自动发布报告，最终批准须在底部独立确认。")}>
        <div className="row between flexwrap" style={{gap:10}}>
          <div>
            {untranslatedItems.length>0
              ?<span>{say("Remaining:","当前仍有")} <Tag tone="yellow">{untranslatedItems.length} {say("entries to translate","项含中文待译")}</Tag>{say(". Complete the English review before approval.","（批准前须全部完成英文校对）：")}</span>
              :<Tag tone="green">{say("No outstanding English translations for checks, observations or defect labels","全部检查项、观察值与瑕疵框选标签均已完成英文校对")}</Tag>}
          </div>
          <Action primary run={async()=>{
            const payloadList:Record<string,unknown>[]=[];
            for(const entry of Object.values(drafts)) {
              const itemPayload:Record<string,unknown>={section:entry.section,result:entry.result};
              let hasField=false;
              if(entry.hasTypedField && entry.typed_value_en.trim().length>=1) {
                itemPayload.typed_value_en=entry.typed_value_en.trim();
                hasField=true;
              }
              if(entry.hasReasonField && entry.reason_en.trim().length>=2) {
                itemPayload.reason_en=entry.reason_en.trim();
                hasField=true;
              }
              if(entry.annotations_en.length>0 && entry.annotations_en.every(lbl=>lbl.trim().length>=1)) {
                itemPayload.annotations_en=entry.annotations_en.map(lbl=>lbl.trim());
                hasField=true;
              }
              if(hasField) payloadList.push(itemPayload);
            }
            if(!payloadList.length) throw new Error(say("Enter at least one English translation before saving.","请先在下方填写至少一项英文译文后再点击批量保存。"));
            await request("/staff/reports/"+id+"/candidate","PATCH",{
              revision:data.revision,
              translations:payloadList,
            });
            setBatchSavedNotice(say(`Saved ${payloadList.length} English entries. Chinese originals retained.`,`已批量保存 ${payloadList.length} 项英文校对译文（中文原始记录已完整保留）。`));
            reload();
          }}>{say("Save all English translations","一键批量保存全部英文译文")}</Action>
        </div>
        {untranslatedItems.length>0&&<div className="actions" style={{marginTop:10,flexWrap:"wrap"}}>
          <span className="small muted">{say("Jump to outstanding items: ","快速定位待译项：")}</span>
          {untranslatedItems.map((u,idx)=><a key={u.key} className="button sm" href={`#${u.anchorId}`}>
            #{idx+1} {u.item} · {u.label}
          </a>)}
        </div>}
        {batchSavedNotice&&<p className="notice" role="status" style={{marginTop:10}}>{batchSavedNotice}</p>}
      </Panel>}
      {data.snapshot.sections.map((section:Row,s:number)=>{
        const reqShotMap=new Map<string,string>((data.required_shots?.[section.template_version_id]??[]).map((sh:Row)=>[sh.code,sh.zh||sh.name||sh.code]));
        return <Panel key={section.task_id} title={section.title}>
        <Table headers={[say("Item","实物"),say("Checkpoint","检查项"),say("Published value","原发布值"),say("Current value / tolerance / English note","当前值 / 公差与英文说明"),say("Original Chinese observation","中文现场原记（保留）"),say("Status","状态"),say("Evidence","证据")]} rows={section.results.map((result:Row,r:number)=>{
          const original=data.base_snapshot?.sections[s]?.results[r];
          const annHasZh=Array.isArray(result.annotations)&&result.annotations.some((a:Row)=>hasChinese(a.label));
          const needsEn=hasChinese(result.reason)||(typeof result.typed_value==="string"&&hasChinese(result.typed_value))||annHasZh;
          const zhParts:string[]=[];
          if(result.typed_value_zh || (typeof result.typed_value==="string"&&hasChinese(result.typed_value))) {
            zhParts.push(`${say("Value: ","值: ")}${result.typed_value_zh??result.typed_value}`);
          }
          if(result.reason_zh || hasChinese(result.reason)) {
            zhParts.push(`${say("Note: ","说明: ")}${result.reason_zh??result.reason}`);
          }
          if(Array.isArray(result.annotations)&&result.annotations.some((a:Row)=>a.label_zh||hasChinese(a.label))) {
            zhParts.push(`${say("Annotations: ","框选: ")}${result.annotations.map((a:Row)=>a.label_zh??a.label).filter(Boolean).join(" / ")}`);
          }
          const hasBounds=result.tolerance_min!==undefined||result.tolerance_max!==undefined||result.target!==undefined;
          return [
            result.item?<CodeButton code={result.item} onClick={()=>setDrawer({kind:"item",ref:result.item})}/>:"—",
            result.label,
            original?valueOf(original):"—",
            <div>
              {valueOf(result)}
              {hasBounds&&<div className="small muted">
                {say("Target","目标")} {result.target??"—"} {say("· Allowed [","· 允许 [")}{result.tolerance_min??"—"} ~ {result.tolerance_max??"—"}] {result.unit??""}
                {result.deviation!==undefined&&<> {say("· Deviation","· 偏差")} <Tag tone={result.within_tolerance===false?"red":"green"}>{result.deviation>0?`+${result.deviation}`:result.deviation}</Tag></>}
              </div>}
              {result.reason&&result.typed_value!==null&&result.typed_value!==undefined&&<div className="small muted">{result.reason}</div>}
              {Array.isArray(result.annotations)&&result.annotations.length>0&&<div className="small muted">{say("Non-destructive defect annotations: ","非破坏性瑕疵框选：")}{result.annotations.map((a:Row,ai:number)=>`#${ai+1} ${a.label||"Defect"}`).join("；")}</div>}
              {needsEn&&<div><a href={`#tr-${s}-${r}`}><Tag tone="yellow">{say("English required","待译英文")}</Tag></a></div>}
            </div>,
            zhParts.length>0?<div className="small">{zhParts.join(" · ")}</div>:"—",
            display(result.status),
            result.evidence_ids?.length?<MediaButton ids={result.evidence_ids} annotations={result.annotations??[]} labels={result.evidence_ids.map((_:string,idx:number)=>`${result.item} · ${result.label} (#${idx+1})`)} label={`${say("View evidence (","查看证据照 (")}${result.evidence_ids.length})`}/>:"—",
          ];
        })}/>
        {(section.shots?.length??0)>0&&<div className="card" style={{marginTop:10}}>
          <strong>{say("Required photos (","标准必拍机位照片 (")}{section.shots.length})</strong>
          <div className="actions" style={{marginTop:6}}>
            <MediaButton
              ids={section.shots.map((sh:Row)=>sh.media_id)}
              labels={section.shots.map((sh:Row)=>`${sh.item??""} · ${sh.label??reqShotMap.get(sh.shot_code)??sh.shot_code}`)}
              label={`${say("View required photos (","查看必拍机位照 (")}${section.shots.length})`}
            />
          </div>
        </div>}
        {(section.comparison?.order_shots?.length??0)>0&&<div className="card" style={{marginTop:10}}>
          <strong>{say("Side-by-side photos (","横向对比同框照片 (")}{section.comparison.order_shots.length})</strong>
          <div className="actions" style={{marginTop:6}}>
            <MediaButton
              ids={section.comparison.order_shots.map((sh:Row)=>sh.media_id)}
              labels={section.comparison.order_shots.map((sh:Row)=>`${say("Side by side · ","对比同框 · ")}${sh.shot_code}`)}
              label={`${say("View comparisons (","查看同框对比照 (")}${section.comparison.order_shots.length})`}
            />
          </div>
        </div>}
        {canReview&&section.results.map((result:Row,r:number)=>{
          const key=`${s}-${r}`;
          const draft=drafts[key];
          if(!draft) return null;
          const annList=Array.isArray(result.annotations)?result.annotations:[];
          const needsEn=hasChinese(result.reason)||(typeof result.typed_value==="string"&&hasChinese(result.typed_value))||annList.some((a:Row)=>hasChinese(a.label));
          return <details className="card" key={"tr-"+r} id={`tr-${s}-${r}`} open={needsEn}>
            <summary>{say("English review ·","英文复核校对 ·")} {result.item} · {result.label}{needsEn?say(" (translation needed)","（含中文待译）"):""}</summary>
            <div className="stack" style={{gap:8,marginTop:8}}>
              {draft.hasTypedField&&<div>
                <p className="small muted" style={{margin:"0 0 4px"}}>{say("Original Chinese observation: ","检查员中文观察值原记：")}{result.typed_value_zh??result.typed_value}</p>
                <label>{say("Observation in English for the customer","客户可见英文观察值 (typed_value_en)")}
                  <input
                    value={draft.typed_value_en}
                    onChange={e=>updateDraft(key,d=>({...d,typed_value_en:e.target.value}))}
                    placeholder="Enter objective English observation value"
                  />
                </label>
              </div>}
              {draft.hasReasonField&&<div>
                {(result.reason_zh||hasChinese(result.reason))&&<p className="small muted" style={{margin:"0 0 4px"}}>{say("Original Chinese note: ","检查员中文说明原记：")}{result.reason_zh??result.reason}</p>}
                <label>{say("English note for the customer. Do not include Chinese text or subjective ratings.","客户可见英文说明（禁止保留中文或主观合格性结论）")}
                  <textarea
                    value={draft.reason_en}
                    onChange={e=>updateDraft(key,d=>({...d,reason_en:e.target.value}))}
                    minLength={2}
                    maxLength={2000}
                    placeholder="Enter objective English description for customer report & PDF"
                  />
                </label>
              </div>}
              {annList.length>0&&<div>
                <strong className="small">{say(`Defect labels in English (${annList.length})`, `瑕疵图片框选英文标注 (${annList.length} 处)`)}</strong>
                {annList.map((ann:Row,ai:number)=><div key={ai} style={{marginTop:4}}>
                  <small className="muted">{say("Annotation #","框选 #")}{ai+1} {say("Original label: ","中文原标：")}{ann.label_zh??ann.label??"—"}</small>
                  <input
                    value={draft.annotations_en[ai]??""}
                    onChange={e=>updateDraft(key,d=>{
                      const next=[...d.annotations_en];
                      next[ai]=e.target.value;
                      return {...d,annotations_en:next};
                    })}
                    placeholder={`Annotation #${ai+1} English label (e.g. Loose seam thread)`}
                  />
                </div>)}
              </div>}
              <div className="actions">
                <Action sm run={async()=>{
                  const payload:Record<string,unknown>={section:s,result:r};
                  if(draft.hasTypedField&&draft.typed_value_en.trim()) payload.typed_value_en=draft.typed_value_en.trim();
                  if(draft.hasReasonField&&draft.reason_en.trim()) payload.reason_en=draft.reason_en.trim();
                  if(annList.length>0&&draft.annotations_en.every(x=>x.trim().length>=1)) payload.annotations_en=draft.annotations_en.map(x=>x.trim());
                  await request("/staff/reports/"+id+"/candidate","PATCH",{
                    revision:data.revision,
                    translations:[payload],
                  });
                  reload();
                }}>{say("Save translation","保存此项译文")}</Action>
              </div>
            </div>
          </details>;
        })}
        {editing&&section.results.map((result:Row,r:number)=><details className="card" key={r}>
          <summary>{say("Revise","修订")} {result.item} · {result.label}</summary>
          <Form key={data.revision+"-"+s+"-"+r} label={say("Save revision","保存该项修订")} run={async fields=>{
            const raw=text(fields,"value");
            const kind=data.field_types[section.template_version_id][result.item_key];
            const status=text(fields,"status");
            if(status==="RECORDED"&&!raw)throw new Error(say("Enter the revised value.","请填写修订后的值。"));
            const value=kind==="number"?Number(raw):kind==="boolean"?raw==="true":raw||null;
            await request("/staff/reports/"+id,"PATCH",{revision:data.revision,changes:[{
              section:s,result:r,status,typed_value:value,reason:text(fields,"reason"),
            }]});reload();
          }}>
            <Select name="status" label={say("Result","结果状态")} value={result.status} choices={[
              {id:"RECORDED",label:say("Measured or observed","已测量或观察")},{id:"OBSERVED_ISSUE",label:say("Issue observed","发现问题")},
              {id:"NOT_OBSERVED",label:say("No issue observed","未观察到问题")},{id:"NOT_TESTED",label:say("Not inspected","未检查")},{id:"NOT_APPLICABLE",label:say("Not applicable","不适用")},
            ]}/>
            {data.field_types[section.template_version_id][result.item_key]==="boolean"?
              <Select name="value" label={say("Revised observation","修订后的观察值")} value={String(result.typed_value)} choices={[{id:"true",label:say("Yes","是")},{id:"false",label:say("No","否")}]}/>:
              <Field name="value" label={say("Revised value","修订值")+(result.unit?"（"+result.unit+"）":"")} value={result.typed_value??""} required={false}/>}
            <label>{say("English note for the customer","客户可见英文说明")}<textarea name="reason" defaultValue={result.reason??""} maxLength={2000}/></label>
          </Form>
        </details>)}
      </Panel>;
      })}
      {editing&&<Panel title={say("Submit for independent review","提交独立复核")}><Action primary run={async()=>{
        if(!window.confirm(say("Submit this revision for independent review?","确认提交本次修订供独立复核？")))return;
        await request("/staff/reports/"+id+"/submit-revision","POST",{revision:data.revision});reload();
      }}>{say("Submit revision","提交修订")}</Action></Panel>}
      {canReview&&<Panel title={say("Independent review","独立复核")}>
        {!data.candidate?<><p>{say("Complete the English review before creating a private PDF candidate. Regenerate after edits and check every page.","先完成英文校对，再生成仅供内部复核的 PDF。修改后须重新生成并逐页核对。")}</p>
          <Action primary run={async()=>{
            await request("/staff/reports/"+id+"/prepare-candidate","POST",{revision:data.revision});reload();
          }}>{say("Generate a private candidate PDF","生成候选 PDF（不发布）")}</Action></>:<>
          <p>{say("PDF candidate ·","候选 PDF ·")} {data.candidate.page_count} {say("pages · SHA-256","页 · SHA-256")} <code style={{overflowWrap:"anywhere"}}>{data.candidate.pdf_sha256}</code></p>
          <a className="button" href={"/api/v1/staff/reports/"+id+"/candidate-pdf?revision="+data.revision}
            target="_blank" rel="noopener noreferrer">{say("Open candidate PDF and read all pages ↗","打开候选 PDF 并逐页查看 ↗")}</a>
          {!data.candidate.opened&&<button type="button" className="button sm" onClick={reload}>{say("Refresh reading status","刷新查阅状态")}</button>}
          {data.candidate.opened&&<Form key={data.candidate.pdf_sha256} label={say("Approve and publish reviewed file","批准并发布已审原件")} run={async fields=>{
            if(!checked(fields,"language")||!checked(fields,"evidence")||!checked(fields,"pages"))throw new Error(say("Check every page, the English text and supporting evidence.","请逐页核对 PDF、英文内容和证据。"));
            await request("/staff/reports/"+id+"/approve","POST",{revision:data.revision,checklist:[
              "reviewed_en","evidence_checked","pdf_sha256:"+data.candidate.pdf_sha256,"pages_reviewed:"+data.candidate.page_count,
            ]});reload();
          }}>
            <label className="check"><input name="pages" type="checkbox" required/>{say("I checked all","已逐页核对全部")} {data.candidate.page_count} {say("pages. No text, images or tables are missing.","页，文字、图片和表格无缺失")}</label>
            <label className="check"><input name="language" type="checkbox" required/>{say("I checked customer-facing English, units and revisions.","已核对客户可见英文、单位和修订差异")}</label>
            <label className="check"><input name="evidence" type="checkbox" required/>{say("I checked supporting evidence and order scope.","已核对证据和委托范围")}</label>
          </Form>}
        </>}
        {canReject?(
          <Form label={say("Return with reason","记录原因并退回")} run={async fields=>{
            await request("/staff/reports/"+id+"/reject","POST",{revision:data.revision,reason:text(fields,"reason")});reload();
          }}><label>{say("Changes required","修改要求")}<textarea name="reason" required minLength={4} maxLength={1200}/></label></Form>
        ):<p className="muted small" style={{marginTop:8}}>{say("Only an independent reviewer may request another inspection.","退回重检操作按契约仅限独立复核员（reviewer）执行。")}</p>}
      </Panel>}
      {canAmend&&<Panel title={say("Create a revision draft","建立修订草稿")}>
        <p>{say("Revisions are published after independent review and PDF generation. Customers can still view previous versions.","修订经独立审核并生成 PDF 后发布，客户可以查看历史版本。")}</p>
        <Form label={say("Create revision","建立修订")} run={async fields=>{
          const draft=await request("/staff/reports/"+data.report_id+"/amend","POST",{base_version:data.version,reason:text(fields,"reason")});
          location.assign("/wh/review/"+draft.id);
        }}><label>{say("Reason for revision","修订原因")}<textarea name="reason" required minLength={4} maxLength={1000}/></label></Form>
      </Panel>}
      {data.state==="qa_approved"&&<Empty>{say("Checking the SHA-256 digest. The reviewed PDF will be published without regeneration.","正在核对已审 PDF 的 SHA-256。校验成功后按审核原件发布，不会重新生成。")}</Empty>}
      <ReportFactsPanel orderId={data.order_id} actor={actor} />
    </>}
    <button type="button" onClick={reload}>{say("Refresh report status","刷新报告状态")}</button>
    <StaffObjectDrawer target={drawer} actor={actor} onClose={()=>setDrawer(null)}/>
  </>;
}
