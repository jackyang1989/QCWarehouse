"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Action, ErrorBlock, Panel, request, stamp, Table, Tag, useLoad, type Row } from "./ui";

import { useLocale } from "./locale-context";

function reportLabels(zh:boolean) {
  const say=(en:string,cn:string)=>zh?cn:en;
  const kindLabels: Record<string, string> = {
    product_inspection: say("Product inspection report","单品/批量质检报告"),
    sample_comparison: say("Supplier sample comparison","供应商样品横向对比报告"),
    golden_sample_matching: say("Golden sample matching","确认样基准比对报告"),
  };

  const stageLabels: Record<string, string> = {
    waiting: say("Awaiting generation or translation","待生成或补译"),
    generating: say("Generating","正在生成"),
    rendering: say("Rendering","正在渲染"),
    uploading: say("Uploading","正在上传"),
    pending_qa: say("Pending independent QA","待独立 QA 复核"),
    qa_returned: say("Returned for correction","已定向退回整改"),
    qa_approved: say("All languages approved · awaiting release","全语种 QA 已通过（待发布）"),
    render_failed: say("Render failed","渲染失败"),
    publish_failed: say("Release storage check failed","发布存储核验失败"),
    published: say("Published","已正式发布"),
  };

  const issueFilterOptions: Array<{ key: string; label: string }> = [
    { key: "ALL", label: say("All issues","全部问题") },
    { key: "SIZE_OUT_OF_TOLERANCE", label: say("Outside tolerance","尺寸超差") },
    { key: "DEFECTS", label: say("Defects","缺陷") },
    { key: "INCOMPLETE", label: say("Incomplete","未完成") },
    { key: "MISSING_PHOTO", label: say("Missing photo","照片缺失") },
    { key: "BLURRY_PHOTO", label: say("Unclear photo","照片不清晰") },
    { key: "TRANSLATION_ISSUE", label: say("Description / translation","异常描述/译文") },
    { key: "DATA_PHOTO_MISMATCH", label: say("Data and photo mismatch","数据与照片不一致") },
    { key: "CUSTOMER_INSTRUCTION_UNMET", label: say("Customer request unmet","客户要求未满足") },
    { key: "RETEST_PENDING", label: say("Retest pending","复测待确认") },
  ];

  const itemLabels:Record<string,string>={
    "comparison_evidence.diff_summary":say("Comparison notes","样品差异说明"),
    "comparison_assessment.notes":say("Comparability notes","可比性说明"),
    "result.reason":say("Inspection note","检查说明"),"result.typed_value":say("Inspection record","检查记录"),"defect.note":say("Defect note","缺陷说明"),
    translation_item:say("Translation","译文"),measurement_point:say("Measurement point","尺寸测量点"),checkpoint_result:say("Checkpoint","检查项"),defect_record:say("Defects","缺陷"),
    photo_evidence:say("Original photo","原始照片"),photo_edit_version:say("Annotated photo","标注照片"),customer_requirement:say("Customer request","客户要求"),
    inspector:say("Inspector","质检员"),translator:say("Translator","译文校对"),warehouse_admin:say("Warehouse manager","仓库主管"),photo_editor:say("Photo editor","照片标注"),
    pending_qa:say("Awaiting independent review","待独立复核"),qa_approved:say("Approved","已通过"),qa_returned:say("Returned","已退回"),not_ready:say("Not ready","尚未就绪"),
    pending_translation:say("Translation needed","待补译"),rendering:say("Rendering","生成中"),rendered:say("Rendered","已生成"),ready_to_render:say("Queued","待生成"),render_failed:say("Generation failed","生成失败"),
    open:say("Correction needed","待整改"),resolved:say("Awaiting verification","待核验"),verified_by_qa:say("Verified","已核验"),
    initial_delivery:say("Initial release","首次交付"),amendment:say("Revision","修订交付"),supplemental_locale:say("Additional language","补充语种"),
    fact:say("Recorded observation","实测记录"),defect:say("Defect record","缺陷记录"),defect_without_evidence:say("Missing defect photo","缺陷缺图"),variant_blocker:say("Language version","语言版本"),qa_return_item:say("QA return","复核退回"),
    RECORDED:say("Recorded","已记录"), NOT_TESTED:say("Not inspected","未检查"), NOT_APPLICABLE:say("Not applicable","不适用"),
    OBSERVED_ISSUE:say("Issue observed","发现问题"), NOT_OBSERVED:say("No issue observed","未观察到问题"), BLOCKED:say("Blocked","无法执行"),
    critical:say("Critical","严重"), major:say("Major","主要"), minor:say("Minor","轻微"),
    in_warehouse:say("In warehouse","在库"), partially_outbound:say("Partially shipped","部分出库"), fully_outbound:say("Shipped","已出库"),
    platform_error:say("Platform error","平台责任"), customer_requested:say("Customer request","客户申请"), external_change:say("External change","外部变化"),
    editorial_errata:say("Editorial correction","文字纠错"),major_factual_error:say("Factual error","重大事实错误"),
    wrong_identity_binding:say("Incorrect item","实物关联错误"), wrong_media_or_leak:say("Incorrect media or disclosure","媒体错误或泄露"),
    reinspection_required:say("Reinspection","需复检"),investigating:say("Investigating","核查中"),
    reinspection_in_progress:say("Reinspection in progress","复检中"),awaiting_qa_revision:say("Revision awaiting QA","待复核修订"),
    superseded:say("Superseded","已被替代"),revoked:say("Revoked","已撤销"),closed_with_limitations:say("Closed with limitations","受限结案"),
    ...Object.fromEntries(issueFilterOptions.map(i=>[i.key,i.label])),
  };
  const display=(value:string)=>Object.hasOwn(itemLabels,value)?itemLabels[value]:value;
  function readinessStatus(blockers:string[],pending:Row[]) {
    const needsFix=pending.some(r=>r.status==="open");
    const needsReview=pending.some(r=>r.status==="resolved");
    const reasons:Record<string,string>={
      MISSING_PDF_VARIANT:say("PDF missing","缺少 PDF"),VARIANT_NOT_RENDERED:say("Queued","待生成"),QA_APPROVAL_MISSING:say("Review needed","待复核"),
      CANDIDATE_ARTIFACT_MISSING:say("Queued","待生成"),DRIFT_DETECTED:say("Candidate changed","候选有变化"),TRANSLATION_HASH_DIVERGENCE:say("Translations differ","译文不一致"),
      OPEN_RETURN_ITEMS:needsReview
        ? needsFix ? say("Corrections and verification pending","待整改及待核验") : say("Corrections awaiting verification","已整改，待核验")
        : say("Correction needed","待整改"),
    };
    return [...new Set(blockers.map(b=>reasons[b.split(":")[0]]??say("Check required","待核对")))].join(" · ");
  }
  const formatName=(value:string)=>value==="pdf"?"PDF":say("Online report","在线报告");
  function translationLabel(item:Row) {
    const local=zh?item.text_zh:item.text_en;
    const source=local || item.text_en || item.text_zh || "";
    const name=Object.hasOwn(itemLabels,item.field)?display(item.field):say("Report text","报告文字");
    return name+" · "+(local?"":say("Original: ","原文："))+String(source).slice(0,96);
  }

  const states:Record<string,string>={draft:say("Revision draft","修订草稿"),submitted:say("Awaiting independent review","待独立复核"),qa_approved:say("Approved · release pending","已审核，待发布"),published:say("Published","已发布"),superseded:say("Historical version","历史版本")};
  return { zh, say, display, states, stageLabels, kindLabels, issueFilterOptions, readinessStatus, formatName, translationLabel };
}
const qaLabels = { "en-US": reportLabels(false), "zh-CN": reportLabels(true) };
export function useQaLabels() {
  return qaLabels[useLocale().locale];
}

const renderStatusTone = (status: string): "green" | "yellow" | "red" | "outline" => {
  if (status === "rendered") return "green";
  if (status === "pending_translation" || status === "rendering") return "yellow";
  if (status === "render_failed") return "red";
  return "outline";
};


// Commercial orders carry immutable paid line scopes. A queue search only changes
// which orders are visible, never which tasks are submitted for one report.
export function InspectionReportActions({tasks,actor,reload}:{tasks:Row[];actor:Row;reload:()=>void}) {
  const {zh,say,kindLabels}=useQaLabels();
  const [opened,setOpened]=useState("");
  const [pinned,setPinned]=useState<string|null>(null);
  const [message,setMessage]=useState("");
  const [showList,setShowList]=useState(false);
  const kinds:Record<string,string>={inspection:"product_inspection",compare:"sample_comparison",reference_match:"golden_sample_matching"};
  const scopes=new Map<string,Row[]>();
  for(const task of tasks) {
    const batch=task.is_partial_batch&&!task.requires_whole_line?task.compiled_batch_id:null;
    const key=task.order_line_id+":"+(task.reinspection?.case_id??batch??"");
    if(!scopes.has(key))scopes.set(key,[]);
    scopes.get(key)!.push(task);
  }
  const existing=tasks.some(t=>t.has_report);
  return <div className="stack" style={{gap:8,marginTop:12,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
    {[...scopes.entries()].map(([key,rows])=>{
      const first=rows[0],kind=kinds[first.service];
      const scopeBatch=first.reinspection ? first.reinspection.report_batch_id : first.is_partial_batch&&!first.requires_whole_line?first.compiled_batch_id:null;
      const unsubmitted=rows.filter(t=>t.state!=="SUBMITTED");
      const blocks=(first.order_blocks??[]).filter((reason:string)=>reason!=="report_correction_freeze");
      const mine=rows.some(t=>t.assignee_id===actor.id);
      const paidScopeBlocked=rows.some(t=>t.paid_scope_blocked);
      if(!mine)return null;
      const review=first.reinspection?.review;
      if(review&&!unsubmitted.length&&!paidScopeBlocked&&!blocks.length) return <div key={key} className="row between flexwrap">
        <small>{first.reinspection.case_code} · {say("Amendment submitted for review","复测修订已提交复核")} · v{review.version}</small>
        <button className="button sm" type="button" onClick={()=>{
          setShowList(false);setMessage("");setPinned(review.fact_id);setOpened(review.report_id);
        }}>{say("View this amendment","查看本次修订进度")}</button>
      </div>;
      return <div key={key} className="row between flexwrap" style={{gap:10}}>
        <div className="cell-stack">
          <strong>{first.title?.[zh?"zh-CN":"en-US"]??kindLabels[kind]} · {scopeBatch?first.batch_code:say("Full service","整项服务")}</strong>
          <small>{rows.length-unsubmitted.length}/{rows.length} {say("submitted ·","项已提交 ·")} {rows.slice(0,3).map(t=>t.item_code??say("Group inspection","组合检查")).join("、")}{rows.length>3?say(" and more"," 等"):""}</small>
          {paidScopeBlocked?<small className="bad">{say("Verify the original purchase scope before generating a report.","原始购买范围待核实，暂不能生成报告。")}</small>:
            blocks.length>0?<small className="bad">{say("Resolve blocking issues on this order first.","请先处理订单阻塞事项。")}</small>:
            unsubmitted.length>0?<small className="muted">{say("Remaining:","还有")} {unsubmitted.length} {say("pending submissions. Complete all checks and corrections first.","项待提交。请先完成所有相关检查及退回整改。")}</small>:
            <small className="muted">{say("The purchased scope and languages are fixed. A different person must review the report.","沿用购买时锁定的范围和语种，生成后交由另一人复核。")}</small>}
        </div>
        <Action key={rows.map(t=>t.id+":"+t.revision).join("|")} primary idempotent
          disabled={!kind||unsubmitted.length>0||blocks.length>0||paidScopeBlocked}
          run={async idempotencyKey=>{
            const result=await request("/staff/reports/business/one-click-submit","POST",{
              order_line_id:first.order_line_id,report_kind:kind,
              ...(first.reinspection?{reinspection_case_id:first.reinspection.case_id,force_refreeze:true}:{}),
              ...(scopeBatch?{compiled_batch_id:scopeBatch}:{}),
            },idempotencyKey);
            const br=result.business_report;
            const missing=result.variants.some((v:Row)=>v.render_status==="pending_translation");
            setMessage(br.report_code+" · "+(result.reused_facts?say("Reused","已沿用"):say("Frozen","已冻结"))+say(` inspection v${result.fact_version.fact_version}. `,`第 ${result.fact_version.fact_version} 版检查记录。`)+
              (result.render_jobs.length?say(`${result.render_jobs.length} candidates queued. `,`${result.render_jobs.length} 份候选已排队生成。`):"")+
              (missing?say("Complete the missing translations below.","请在下方补齐缺失译文。"):say("Track progress in the report queue.","可在报告复核台查看进度。")));
            setShowList(false);setPinned(first.reinspection?result.fact_version.id:null);setOpened(br.id);reload();
          }}>{first.reinspection?say("Submit reinspection amendment for review","提交复测修订版复核"):say("Generate and submit for QA","生成报告并提交复核")}</Action>
      </div>;
    })}
    {(existing||opened)&&<div className="actions">
      <button className="button sm" onClick={()=>{setOpened("");setShowList(!showList);}} type="button">{showList?say("Hide reports","收起订单报告"):say("View progress and QA returns","查阅报告进度与退回意见")}</button>
    </div>}
    {message&&<p className="notice" role="status">{message}</p>}
    {opened&&<BusinessReportQaDetail key={pinned??opened} businessReportId={opened} pin={pinned?{fact_id:pinned}:undefined} actor={actor} onChanged={reload}/>}
    {showList&&<ReportFactsPanel orderId={tasks[0]?.order_id} actor={actor}/>}
  </div>;
}

function useRenderRefresh(rendering:boolean, reload:()=>void) {
  useEffect(()=>{
    if(!rendering)return;
    const timer=window.setInterval(()=>{if(!document.hidden)reload();},6000);
    return ()=>window.clearInterval(timer);
  },[rendering,reload]);
}

export function BusinessReportQueue({query,actor}:{query:string;actor?:Row}) {
  const {zh,say,stageLabels,kindLabels}=useQaLabels();
  const [search,setSearch]=useState(query);
  const [stage,setStage]=useState("");
  const [selected,setSelected]=useState<Row|null>(null);
  const params=new URLSearchParams({search,status:stage});
  const {data,error,reload}=useLoad("/staff/reports/qa-queue?"+params);
  const reports:Row[]=data?.queue??[];
  useRenderRefresh(!selected && reports.some(row=>row.stage==="rendering"),reload);
  const active=reports.find(r=>r.id===selected?.id)??selected;
  return <Panel title={say("Report review queue","业务报告复核队列")} subtitle={say("Review each service separately. Read the complete PDF and online report before approval. Release all approved languages together.","按服务项目复核。请先查看每份 PDF 和在线报告的实际内容，批准后统一发布。")}>
    <form className="form inline-form" onSubmit={event=>{
      event.preventDefault();setSelected(null);
      setSearch(String(new FormData(event.currentTarget).get("search")??"").trim());reload();
    }}>
      <label>{say("Order or report number","订单号或报告编号")}<input name="search" defaultValue={query} maxLength={90} placeholder={say("Full or partial number","输入完整编号或其中一段")}/></label>
      <label>{say("Review stage","复核阶段")}<select value={stage} onChange={event=>{setSelected(null);setStage(event.target.value);}}>
        <option value="">{say("All stages","全部阶段")}</option>
        {["waiting","rendering","render_failed","pending_qa","qa_returned","qa_approved","publish_failed","published"].map(k=><option key={k} value={k}>{stageLabels[k]}</option>)}
      </select></label>
      <button type="submit" className="button primary">{say("Find reports","查询业务报告")}</button>
    </form>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">{say("Loading reports for your warehouses…","正在读取授权仓库的业务报告…")}</p>}
    {data&&!active&&<Table headers={[say("Order / report","原订单 / 报告"),say("Service","服务项目"),say("Stage","阶段"),say("Approvals by language","各语种审批进度"),say("Needs attention","需处理"),say("Actions","操作")]} rows={reports.map(row=>{
      const variants:Row[]=row.variants;
      const missing=new Set(variants.flatMap(v=>(v.blockers??[]).map((b:Row)=>v.locale+":"+b.source_key)));
      const errors=variants.filter(v=>v.render_status==="render_failed").length;
      return [
        <div className="cell-stack" key="id"><strong>{row.order_public_no}</strong><Link className="code small" href={"/wh/qa/"+(row.current_fact?.id??row.id)}>{row.report_code}</Link></div>,
        <div className="cell-stack" key="label">{kindLabels[row.report_kind]??row.report_kind}<small>{say("Inspection v","检查记录 v")}{row.current_fact?.fact_version??"—"}</small></div>,
        <Tag key="stage" tone={row.stage==="published"?"green":errors||row.open_return_count?"red":"yellow"}>{stageLabels[row.stage]??row.stage}</Tag>,
        <div className="cell-stack" key="locales">{[...new Set(variants.map(v=>v.locale))].map(locale=>{
          const group=variants.filter(v=>v.locale===locale);
          return <small key={locale}>{locale} · {group.filter(v=>v.qa_status==="qa_approved").length}/{group.length} {say("Approved","已通过")}</small>;
        })}</div>,
        [row.open_return_count?say(`Returns: ${row.open_return_count}`,`退回 ${row.open_return_count} 项`):"",missing.size?say(`Translations: ${missing.size}`,`待翻译 ${missing.size} 项`):"",errors?say(`Failed: ${errors}`,`生成失败 ${errors} 份`):""].filter(Boolean).join(" · ")||"—",
        <button key="open" className="button sm" type="button" onClick={()=>setSelected(row)}>{row.stage==="published"?say("View release","查看交付"):say("Review","进入复核")}</button>
      ];
    })} empty={say("No matching reports in this warehouse.","当前仓库没有匹配的业务报告。")}/>}
    {active&&<div className="stack" style={{gap:8,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
      <div className="row between flexwrap">
        <strong>{active.order_public_no} · {kindLabels[active.report_kind]} · {active.report_code}</strong>
        <button className="button sm" type="button" onClick={()=>{setSelected(null);reload();}}>{say("Back to report queue","返回业务报告队列")}</button>
      </div>
      {selected?.current_fact?.id&&<Link href={"/wh/qa/"+selected.current_fact.id}>{say("Open this inspection version in the review workspace","打开此检查版本的独立复核页")}</Link>}
      <BusinessReportQaDetail key={active.id} businessReportId={active.id} actor={actor} pin={{fact_id:selected?.current_fact?.id}} onChanged={reload}/>
    </div>}
  </Panel>;
}


function TranslationRepair({variants,sources,returns,onChanged}:{variants:Row[];sources:Row[];returns:Row[];onChanged:()=>void}) {
  const {zh,say,display}=useQaLabels();
  const [entries,setEntries]=useState<Record<string,string>>({});
  const base=variants[0];
  const blockers=new Set(variants.flatMap(v=>(v.blockers??[]).map((b:Row)=>b.source_key)));
  const returned=returns.filter(ri=>ri.status==="open"&&ri.target_type==="translation_item"&&ri.locale===base.locale&&
    variants.some(v=>v.id===ri.variant_id));
  const needed=sources.filter(source=>blockers.has(source.source_key)||returned.some(ri=>ri.target_ref===source.source_key));
  if(!needed.length)return null;
  const prior=new Map<string,Row>((base.translation_snapshot??[]).map((t:Row)=>[t.source_key,t]));
  return <div className="card stack" style={{gap:10}}>
    <strong>{base.locale==="zh-CN"?say("Chinese","中文"):say("English","英文")} · {say(`To translate or correct: ${needed.length}`,`待补译或校正 ${needed.length} 项`)}</strong>
    <small className="muted">{say("Edit only this language. Other verified content is retained. A different person must open and review the revised files.","仅调整本语种的译文，保留其他已核对内容。提交后须由另一人重新查阅并复核。")}</small>
    {needed.map(source=>{
      const key=source.source_key,original=source.text_zh??source.text_en;
      return <label className="cell-stack" key={key}>
        {display(source.field)} · {original}
        {prior.has(key)&&<small>{say("Previous translation: ","原译文：")}{prior.get(key)?.translated_text}</small>}
        {returned.filter(ri=>ri.target_ref===key).map(ri=><small key={ri.id} className="bad">{say("Reviewer feedback: ","复核意见：")}{ri.reason}</small>)}
        <textarea maxLength={2000} rows={2} value={entries[key]??""} placeholder={say("Translate the observation without adding an assessment","按原始记录输入客观译文")}
          onChange={event=>setEntries({...entries,[key]:event.target.value})}/>
      </label>;
    })}
    <Action disabled={needed.some(s=>!entries[s.source_key]?.trim())||variants.some(v=>v.render_status==="rendering")}
      run={async ()=>{
        const translations=new Map(prior);
        for(const item of needed){
          const edited=entries[item.source_key].trim();
          if(edited===prior.get(item.source_key)?.translated_text)throw new Error(say("Revise the previous translation according to the feedback.","请根据复核意见修正原译文。"));
          translations.set(item.source_key,{source_key:item.source_key,source_text:item.text_zh??item.text_en,
            translated_text:edited,source_kind:"human"});
        }
        await request("/staff/reports/variants/"+base.id+"/translations","POST",{
          sync_locale:true,expected_translation_hash:base.translation_snapshot_hash,translations:[...translations.values()]});
        onChanged();
      }}>{say("Submit translations and regenerate this language","提交译文并重新生成本语种报告")}</Action>
  </div>;
}

function ResolveIssue({item,onChanged}:{item:Row;onChanged:()=>void}) {
  const {say}=useQaLabels();
  const [note,setNote]=useState("");
  return <div className="cell-stack">
    {item.task_id&&<a className="small" href={"/wh/task/"+item.task_id}>{say("View related inspection task","查看关联检查任务")}</a>}
    <textarea aria-label={say("Correction and retest evidence","补正内容与复测依据")} maxLength={1200} rows={2} value={note}
      placeholder={say("Describe the changes, retest results and supporting evidence","记录实际改动、复测结果及依据")} onChange={e=>setNote(e.target.value)}/>
    <Action sm disabled={note.trim().length<2} run={async()=>{
      await request("/staff/reports/qa-returns/"+item.id+"/resolve","POST",{resolution_note:note.trim()});
      onChanged();
    }}>{say("Submit correction","提交整改记录")}</Action>
  </div>;
}

export function BusinessReportQaDetail({
  businessReportId,
  pin,
  actor,
  onChanged,
}: {
  businessReportId: string;
  pin?: Row;
  actor?: Row;
  onChanged: () => void;
}) {
  const {zh,say,stageLabels,issueFilterOptions,display,readinessStatus,formatName,translationLabel}=useQaLabels();
  const [issueFilter, setIssueFilter] = useState<string>("ALL");
  const query = issueFilter !== "ALL" ? `?issue_category=${encodeURIComponent(issueFilter)}` : "";
  const { data, error, reload } = useLoad(`/staff/reports/business/${businessReportId}/qa-workbench${query}`);
  const [notice, setNotice] = useState("");
  const [returnTargetType, setReturnTargetType] = useState("translation_item");
  const [returnTargetRef, setReturnTargetRef] = useState("");
  const [returnCategory, setReturnCategory] = useState("TRANSLATION_ISSUE");
  const [returnOwnerRole, setReturnOwnerRole] = useState("translator");
  const [returnReason, setReturnReason] = useState("");

  const { data: effData } = useLoad("/staff/me/effective-permissions");
  const effectivePerms: string[] = Array.isArray(effData?.permissions) ? effData.permissions : [];
  const hasPermOrRole = (perms: string[], fallbackRoles: string[]) =>
    effectivePerms.length > 0
      ? perms.some((p) => effectivePerms.includes(p))
      : Boolean(actor?.roles?.some((r: string) => fallbackRoles.includes(r)));

  const canApprove = hasPermOrRole(["qc.qa_approve"], ["reviewer", "super_admin"]);
  const canReturn = hasPermOrRole(["qc.qa_reject"], ["reviewer", "super_admin"]);
  const canPublish = !pin?.variant_id && hasPermOrRole(["qc.report_publish"], ["reviewer", "super_admin"]);
  useRenderRefresh((data?.variants??[]).some((v:Row)=>v.render_status==="rendering"),reload);
  const awaitingRead = canApprove && (data?.variants ?? []).some((v: Row) =>
    (!pin?.variant_id || v.id===pin.variant_id) && v.render_status === "rendered" && v.qa_status === "pending_qa" && v.latest_artifact && !v.latest_artifact.opened_by_me);
  useEffect(() => {
    if (!awaitingRead) return;
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [awaitingRead, reload]);
  const canResolve = !pin?.variant_id && hasPermOrRole(["qc.execute", "report.facts_freeze"], ["inspector", "reviewer", "warehouse_admin", "super_admin"]);

  const [selectedVariantId, setSelectedVariantId] = useState("");
  const canRender=hasPermOrRole(["report.render_enqueue"],["inspector","reviewer","super_admin"]);
  const canTranslate=!pin?.variant_id&&canRender&&hasPermOrRole(["report.facts_freeze"],["inspector","reviewer","super_admin"]);

  if (error) return <ErrorBlock error={error} />;
  if (!data) return <p role="status">{say("Loading independent QA…","正在加载独立 QA 复核台…")}</p>;

  const allVariants:Row[]=data.variants??[];
  const variants=allVariants.filter(v=>!pin?.variant_id||v.id===pin.variant_id);
  if((pin?.fact_id&&pin.fact_id!==data.current_fact?.id)||(pin?.variant_id&&
      (variants.length!==1||variants[0].locale!==pin.locale||variants[0].artifact_kind!==pin.artifact_kind||
      (pin.artifact_id&&pin.artifact_id!==variants[0].latest_artifact?.id))))
    return <p className="notice">{say("This inspection version or candidate is no longer available. No other version has been substituted. ","指定的检查版本或候选已失效，未切换到其他版本。")}<Link href="/wh/review">{say("Back to report queue","返回报告队列")}</Link></p>;
  const returnItems: Row[] = (data.return_items??[]).filter((ri:Row)=>
    !pin?.variant_id || ri.variant_id===pin.variant_id || (ri.fact_version_id===data.current_fact?.id && !ri.variant_id) ||
    (ri.pending_for_current && (!ri.locale || ri.locale===pin.locale)));
  const pendingReturn=(locale:string)=>returnItems.some(ri=>ri.pending_for_current && (!ri.locale || ri.locale===locale));
  const releases: Row[] = data.releases ?? [];
  const localeReadiness: Record<string, { ready_for_publish: boolean; blockers: string[] }> =
    data.locale_readiness ?? {};
  const issueBuckets: Record<string, Row[]> = data.issue_buckets ?? {};
  const revisionDiff: Row = data.revision_diff ?? {};
  const factTasks: Row[] = Array.isArray(data.current_fact?.facts?.tasks)
    ? (data.current_fact.facts.tasks as Row[])
    : [];
  const defaultTargetVar = variants.find((v) => !v.published_at) ?? variants[0];
  const effectiveVariantId =
    selectedVariantId && variants.some((v) => String(v.id) === selectedVariantId && !v.published_at)
      ? selectedVariantId
      : String(defaultTargetVar?.id ?? "");

  const facts=data.current_fact?.facts??{};
  const additional:Row[]=(facts.visual_observations??[]).filter((row:Row)=>row.instruction);
  const additionalName=(row:Row)=>[
    row.instruction.instruction_no+" · v"+row.instruction.approved_version,
    zh?row.label_zh:row.label_en,
  ].join(" · ");
  const evidenceName=(e:Row)=>{
    const row=additional.find(r=>r.task_id===e.task_id && r.photos.some((photo:Row)=>photo.evidence_id===e.evidence_id));
    return row?additionalName(row):e.capture_key??e.shot_code??e.kind;
  };
  const sources:Row[]=data.translation_sources??[];
  const taskName=(id:string)=>{const task=factTasks.find(t=>t.id===id);return task?.item_code??task?.carton_code??say("Group inspection","组合检查");};
  const pointNames:Record<string,string>={
    chest_width:say("Chest width","胸宽"), sleeve_width:say("Sleeve width","袖宽"),
    sleeve_length:say("Sleeve length","袖长"), shoulder_width:say("Shoulder width","肩宽"),
    body_length:say("Body length","衣长"), hem_width:say("Hem width","下摆宽"),
  };
  const diffName=(d:Row):string=>{
    if (d.source_key) {
      const field=sources.find(s=>s.source_key===d.source_key)?.field;
      const title=field&&field!==display(field)?display(field):say("Report translation","报告译文");
      return [title,d.locale,[...d.formats].map((f:any)=>formatName(f)).join(" / ")].join(" · ");
    }
    const procedure=additional.find(r=>r.result_id===d.id && r.task_id===d.task_id);
    if (procedure) return [procedure.item_code,additionalName(procedure)].join(" · ");
    const label=(zh?d.point_label_zh:d.point_label_en) || pointNames[d.item_key] ||
      d.point_label_en || d.point_label_zh || String(d.item_key??d.defect_no??"").replaceAll("_"," ");
    return [d.item_code,label].filter(Boolean).join(" · ") || say("Report correction","报告修订");
  };
  const pointMembers=new Map<string,string>((data.group_point_members??[]).map((p:Row)=>[p.result_id,p.item_code]));
  const targets:Array<{ref:string;name:string;task?:string;edit?:string;result?:string;member?:string;historical?:boolean}>=[];
  if(returnTargetType==="translation_item"){
    for(const item of sources)targets.push({ref:item.source_key,name:translationLabel(item)});
  }else if(returnTargetType==="defect_record"){
    for(const d of facts.defects??[])targets.push({ref:d.id,name:[d.defect_no,(zh?d.title_zh:d.title_en)??d.title_zh??d.title_en,display(d.severity)].filter(Boolean).join(" · "),task:d.inspection_task_id});
  }else if(returnTargetType.startsWith("photo_")){
    for(const e of facts.evidence_index??[]){
      if(e.media_kind==="video")continue;
      if(returnTargetType==="photo_edit_version"&&!e.latest_edit_version_id)continue;
      targets.push({ref:e.evidence_id,task:e.task_id,edit:e.latest_edit_version_id,
        name:[taskName(e.task_id),evidenceName(e),say("Photo ","照片 ")+(targets.length+1)].filter(Boolean).join(" · ")});
    }
  }else if(returnTargetType==="customer_requirement"){
    for(const t of factTasks)targets.push({ref:t.item_code??t.carton_code??"customer_requirement",name:taskName(t.id),task:t.id});
  }else {
    for(const r of facts.inspection_results??[]){
      if(returnTargetType==="measurement_point" && !r.unit && !r.tolerance && r.component!=="measurement" && typeof r.typed_value!=="number")continue;
      const member=pointMembers.get(r.id)??factTasks.find(t=>t.id===r.task_id)?.item_code;
      const historical=!!facts.reinspection&&!facts.reinspection.tasks.some((t:Row)=>t.id===r.task_id);
      const value=typeof r.typed_value==="object"?r.status:String(r.typed_value??r.status??"");
      targets.push({ref:r.item_key,task:r.task_id,result:r.id,member,historical,
        name:[diffName({...r,item_code:member??taskName(r.task_id)}),[value,r.unit].filter(Boolean).join(" "),
          historical?say("Issued reading","已交付读数"):""].filter(Boolean).join(" · ")});
    }
  }
  // An asynchronous refresh must not turn a selected point into its neighbor.
  const optionKey=(entry:typeof targets[number],index:number)=>entry.result
    ? data.current_fact.id+":"+entry.result : String(index);
  const target=targets.find((entry,i)=>optionKey(entry,i)===returnTargetRef);
  const editGroups=new Map<string,Row[]>();
  for(const v of variants.filter(v=>!v.published_at)){
    const key=v.locale+":"+v.origin;
    if(!editGroups.has(key))editGroups.set(key,[]);
    editGroups.get(key)!.push(v);
  }
  const issueName=(it:Row):string=>{
    if(it.return_item_id) it=returnItems.find(r=>r.id===it.return_item_id)??it;
    if(it.before_snapshot?.result) {
      const r=it.before_snapshot.result;
      const value=typeof r.typed_value==="object"?r.status:String(r.typed_value??r.status??"");
      return [diffName({...r,item_code:it.item_code??pointMembers.get(r.id)}),[value,r.unit].filter(Boolean).join(" ")].join(" · ");
    }
    const source=sources.find(s=>s.source_key===(it.source_key??it.target_ref));
    if(source)return translationLabel(source);
    const ev=(facts.evidence_index??[]).find((e:Row)=>e.evidence_id===it.target_ref);
    const defect=(facts.defects??[]).find((d:Row)=>d.id===(it.defect_id??it.target_ref));
    const procedure=additional.find(r=>r.task_id===it.task_id && r.check_key===(it.item_key??it.target_ref));
    if (procedure) return [procedure.item_code,additionalName(procedure)].join(" · ");
    return [it.task_id?taskName(it.task_id):"",defect?.defect_no??it.defect_no??(ev?evidenceName(ev):null)??it.item_key??
      (it.target_ref?.includes("-")&&it.target_ref.length>=36?display(it.target_type):it.target_ref)].filter(Boolean).join(" · ")||say("Unlabelled","未标注");
  };
  const allIssues=Object.values(issueBuckets).flat();

  const diffValue=(d:Row,side:"before"|"after")=>{
    const value=d[side+"_value"]??d[side+"_translated_text"];
    if(value==null) return "—";
    if(typeof value==="object") return say("See the full record","见完整记录");
    return [String(value),d[side+"_unit"]].filter(Boolean).join(" ");
  };
  // Merge identical PDF and online changes only within this pair of
  // versions. Different locales, source entries or translations stay separate.
  const changeTable=(diff:Row,heading:string)=>{
    const text=new Map<string,Row>();
    for(const t of diff.translation_diffs??[]) {
      const key=JSON.stringify([t.locale,t.source_key,t.before_translated_text,t.after_translated_text,
        t.from_generation_revision,t.to_generation_revision]);
      if(!text.has(key)) text.set(key,{...t,formats:new Set<string>()});
      text.get(key)!.formats.add(t.artifact_kind);
    }
    const changes:Row[]=[...(diff.measurement_and_fact_diffs??[]),...(diff.defect_diffs??[]),...text.values()];
    if (!changes.length) return null;
    const versions=diff.compared_fact_versions;
    return <section className="stack" style={{gap:8,minWidth:0}}>
      <strong>{heading}{versions && " · v"+versions[0]+" → v"+versions[1]}</strong>
      {changes.map((d,i)=><div className="panel" key={i} style={{padding:12,minWidth:0,overflowWrap:"anywhere",wordBreak:"normal"}}>
        <b>{diffName(d)}</b>
        <div style={{display:"grid",gap:10,marginTop:8,gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,210px),1fr))"}}>
          {(["before","after"] as const).map(side=><div key={side} className="cell-stack" style={{minWidth:0}}>
            <small className="muted">{side==="before"?say("Before","修改前"):say("After","修改后")}</small>
            <span lang={d.locale}>{diffValue(d,side)}</span>
          </div>)}
        </div>
      </div>)}
    </section>;
  };
  const baseline:Row|undefined=data.published_baseline_diff;
  const differentDraft=baseline && baseline.compared_fact_versions?.[0]!==revisionDiff.compared_fact_versions?.[0];

  return (
    <div className="stack" style={{gap:12,marginTop:12,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
      <div className="row between flexwrap" style={{gap:8,minWidth:0}}>
        <div>
          <strong>{say("Stage: ","当前阶段：")}</strong>
          <Tag tone={data.stage === "published" ? "green" : data.stage === "publish_failed" || data.stage === "qa_returned" ? "red" : "yellow"}>
            {stageLabels[String(data.stage)] ?? String(data.stage)}
          </Tag>
        </div>
        <div className="actions" style={{minWidth:0,maxWidth:"100%"}}>
          {Object.entries(localeReadiness).map(([loc, info]) => (
            <span key={loc} className={info.ready_for_publish?"tag green":"tag yellow"}
              style={{minWidth:0,maxWidth:"100%",whiteSpace:"normal",overflowWrap:"anywhere"}}>
              {loc} · {allVariants.filter(v=>v.locale===loc).every(v=>v.published_at)?say("Delivered","已交付"):info.ready_for_publish?say("Ready to publish","可发布"):readinessStatus(info.blockers,returnItems.filter(r=>r.pending_for_current&&(!r.locale||r.locale===loc)))}
            </span>
          ))}
        </div>
      </div>

      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}

      <div className="actions" style={{ flexWrap: "wrap", gap: 6 }}>
        {issueFilterOptions.map((opt) => {
          const count =
            opt.key === "ALL"
              ? Object.values(issueBuckets).reduce((acc, arr) => acc + arr.length, 0)
              : (issueBuckets[opt.key]?.length ?? 0);
          return (
            <button
              key={opt.key}
              type="button"
              className={`button sm${issueFilter === opt.key ? " primary" : ""}`}
              onClick={() => setIssueFilter(opt.key)}
            >
              {opt.label} ({count})
            </button>
          );
        })}
      </div>

      {additional.length>0&&<section>
        <h3>{say("Approved additional checks","已确认的追加检查")}</h3>
        <Table headers={[say("Item / instruction","实物 / 指令版本"),say("Method","检查方法"),
          say("Final observation","最终记录"),say("Original photos","原图证据")]}
          rows={additional.map(row=>{
            const result=(facts.inspection_results??[]).find((r:Row)=>r.id===row.result_id && r.task_id===row.task_id);
            const photos=row.photos.map((p:Row)=>p.original_sha256.slice(0,12));
            return [[row.item_code,additionalName(row)].join(" · "),zh?row.method_zh:row.method_en,
              result?[result.typed_value,result.unit,result.reason].filter(v=>v!==null && v!==undefined).join(" "):say("Check required","待核实"),
              photos.length?"SHA-256 · "+photos.join(", "):say("No linked photo","未关联照片")];
          })}/>
      </section>}
      {(issueFilter!=="ALL"||allIssues.length>0)&&<Table
        headers={[say("Source","问题来源"),say("Related record","关联对象"),say("Check required","需核对内容")]}
        rows={((issueFilter==="ALL"?allIssues:data.filtered_issues)??[]).map((it:Row)=>[
          display(it.source),issueName(it),[it.locale,it.reason==="missing_translation"?say("Translation missing","缺少译文"):it.reason,
            display(it.status),display(it.severity),it.linked_evidence_count!==undefined?say(`Linked photos: ${it.linked_evidence_count}`,`关联照片 ${it.linked_evidence_count} 张`):"",
            it.target!=null?say("Target ","目标 ")+it.target+(it.unit??"")+say(" · Deviation "," · 偏差 ")+it.deviation+(it.unit??""):""].filter(Boolean).join(" · ")||say("Review source record","检查原始记录")])}
        empty={say("No issues in this category.","当前筛选分类下暂无问题项。")}
      />}
      {sources.length>0&&<details>
        <summary>{say(`Compare source and candidate translations (${sources.length})`,`对照源文与候选译文（${sources.length} 项）`)}</summary>
        <Table headers={[say("Field / source","对象 / 原始记录"),say("Chinese candidate","中文候选"),say("English candidate","英文候选"),say("Review notes","校对提示")]} rows={sources.map(source=>{
          const entriesFor=(locale:string)=>allVariants.filter(v=>v.locale===locale)
            .map(v=>(v.translation_snapshot??[]).find((item:Row)=>item.source_key===source.source_key));
          const texts=(locale:string)=>[...new Set(entriesFor(locale).map(item=>item?.translated_text??say("Translation needed","待补译")))];
          const zh=texts("zh-CN"),en=texts("en-US");
          const requested=[...zh,...en];
          const tokenNumbers=(value:string)=>[...String(value).matchAll(/\d+(?:\.\d+)?/g)].map(m=>m[0]).sort().join(",");
          const sourceNumbers=tokenNumbers(source.text_zh??source.text_en);
          const warning=zh.length>1||en.length>1?say("Translations differ between files in this language","本语种各版本译文不一致"):requested.includes(say("Translation needed","待补译"))?say("Translation missing","缺少译文"):
            requested.some(value=>tokenNumbers(value)!==sourceNumbers)?say("Numbers changed. Check the context.","数值有变化，请核对上下文"):
            en.some(value=>/\p{Script=Han}/u.test(value))?say("Chinese characters remain in the English candidate","英文候选仍含中文"):say("Check meaning and units","请核对语义及单位");
          const glossary=[...new Set(["zh-CN","en-US"].flatMap(locale=>entriesFor(locale).filter(t=>t?.source_kind==="glossary").map(()=>locale)))];
          return [<div key="src" className="cell-stack"><strong>{display(source.field)}</strong>{source.text_zh??source.text_en}</div>,
            zh.join(" / ")||say("Not requested","未要求"),en.join(" / ")||say("Not requested","未要求"),<div key="warning" className="cell-stack">{warning}
              <small>{glossary.length?say("Glossary matches: ","术语表命中：")+glossary.join("、"):say("No recorded glossary matches","无术语命中记录")}</small></div>];
        })}/>
      </details>}
      {canTranslate&&[...editGroups.values()].map(group=><TranslationRepair
        key={group.map(v=>v.id).join(":")} variants={group} sources={sources} returns={returnItems}
        onChanged={()=>{setNotice(say("Translations submitted. Regeneration queued for this language. Check the new files and document corrections for returned items.","已提交译文，本语种各份报告已重新排队。请核实生成结果并记录退回项补正依据。"));reload();onChanged();}}/>)}
      {awaitingRead && (
        <div className="row between flexwrap" role="status">
          <span>{say("Open each file and check measurements, translations and evidence. Opening a file confirms the version, not approval.","请逐项打开候选全文，核对实测、译文和证据。下载记录仅验证版本，不代表批准。")}</span>
          <button type="button" className="button sm" onClick={reload}>{say("Refresh reading status","刷新查阅状态")}</button>
        </div>
      )}
      <Table
        headers={[say("Language / file","语种 / 产物"), say("Revision","修订版"), say("Candidate and SHA-256","查阅候选与 SHA-256"), say("QA status","QA 状态"), say("Independent review","独立复核操作")]}
        rows={variants.map((v: Row) => [
          <span key="l">
            {v.locale} · {formatName(v.artifact_kind)}
          </span>,
          <span>r{v.generation_revision}</span>,
          <div key="h" className="cell-stack">
            {v.latest_artifact ? (
              <a
                className="code small"
                href={`/api/v1/staff/reports/render-artifacts/${v.latest_artifact.id}/download`}
                target="_blank"
                rel="noreferrer"
              >
                {v.artifact_kind === "pdf" ? say("Open PDF (","查阅 PDF（") + v.latest_artifact.page_count + say(" pages)"," 页）") : say("Open online report","查阅在线报告")}
                <br />{String(v.candidate_sha256 ?? "").slice(0, 14)}…
              </a>
            ) : (
              <span className="muted small">{display(v.render_status)}</span>
            )}
            {v.latest_artifact&&!pin?.variant_id&&actor?.roles?.some((r:string)=>["warehouse_admin","reviewer","super_admin"].includes(r))&&
              <Link className="small" href={"/wh/qa/"+v.latest_artifact.id}>{say("Review only this candidate","仅核对此候选")}</Link>}
            {v.drift_detected && <Tag tone="red">{say("Changed after approval. Regenerate before review.","批准后内容有变化，须重新生成")}</Tag>}
          </div>,
          <Tag
            tone={
              v.qa_status === "qa_approved"
                ? "green"
                : v.qa_status === "qa_returned"
                  ? "red"
                  : "outline"
            }
          >
            {display(v.qa_status)}
          </Tag>,
          <div key="op" className="actions" style={{ gap: 6, flexWrap: "wrap" }}>
            {canRender&&!v.published_at&&["ready_to_render","render_failed"].includes(v.render_status)&&
              <Action sm run={async()=>{
                await request("/staff/reports/variants/"+v.id+"/render-jobs","POST",{});
                setNotice(say("Generation queued. Check the result shortly.","已排队生成该版本，请稍后查看结果。"));reload();onChanged();
              }}>{v.render_status==="render_failed"?say("Regenerate","重新生成"):say("Generate candidate","生成候选")}</Action>}
            {canApprove && v.qa_status === "pending_qa" && v.render_status === "rendered" && v.latest_artifact && !v.drift_detected && !v.published_at && (
              pendingReturn(v.locale) ? <Tag tone="yellow">{say("Verify the returned items first","请先核验退回项")}</Tag> :
              !v.latest_artifact.opened_by_me ? <Tag tone="yellow">{say("Read this version first","请先查阅本版本")}</Tag> :
              <Action
                sm
                primary
                run={async () => {
                  const pdf = v.artifact_kind==="pdf";
                  if (!window.confirm(zh ? `确认已打开并核对 ${v.locale} ${pdf ? v.latest_artifact.page_count+say("-page PDF"," 页 PDF") : say("Online report","在线报告")}的全部实测、译文和证据？\nSHA-256：${v.candidate_sha256}`
                    : `Have you opened the ${v.locale} ${pdf?v.latest_artifact.page_count+"-page PDF":"online report"} and checked all measurements, translations and evidence?\nSHA-256: ${v.candidate_sha256}`)) return;
                  await request(`/staff/reports/variants/${v.id}/qa-review`, "POST", {
                    decision: "approve",
                    render_artifact_id:v.latest_artifact.id,
                    candidate_sha256:v.candidate_sha256,
                    checklist: { [pdf?"candidate_pdf_reviewed":"candidate_online_reviewed"]: true, fact_hash_verified: true },
                  });
                  setNotice(say(`Approved: ${v.locale} · ${formatName(v.artifact_kind)}.`,`已独立批准 ${v.locale} (${formatName(v.artifact_kind)}) 候选版本。`));
                  reload();
                  onChanged();
                }}
              >
                {say("Approve as independent QA","独立 QA 批准")}
              </Action>
            )}
          </div>,
        ])}
      />

      {canReturn && variants.some(v => !v.published_at) && (
        <div className="card stack" style={{gap:8,minWidth:0,gridTemplateColumns:"minmax(0,1fr)"}}>
          <strong>{say("Return a specific checkpoint, measurement, defect, photo or translation. Verified items are retained.","定向退回具体检查项 / 实测点 / 缺陷 / 照片 / 译文（不清空已验证项）")}</strong>
          <div className="row flexwrap" style={{gap:8,minWidth:0}}>
            <select
              value={effectiveVariantId}
              onChange={(e) => setSelectedVariantId(e.target.value)}
              aria-label={say("Language and file to return","退回目标语言变体")}
            >
              {variants
                .filter((v) => !v.published_at)
                .map((v) => (
                  <option key={String(v.id)} value={String(v.id)}>
                    {String(v.locale)} · {formatName(v.artifact_kind)} (r{String(v.generation_revision)})
                  </option>
                ))}
            </select>
            <select aria-label={say("Item type","退回对象类型")} value={returnTargetType} onChange={e=>{
              const type=e.target.value;
              setReturnTargetType(type);setReturnTargetRef("");
              setReturnOwnerRole(type==="translation_item"?"translator":type==="photo_edit_version"?"photo_editor":"inspector");
              setReturnCategory(({translation_item:"TRANSLATION_ISSUE",measurement_point:"RETEST_PENDING",
                checkpoint_result:"INCOMPLETE",defect_record:"DEFECTS",customer_requirement:"CUSTOMER_INSTRUCTION_UNMET"} as Record<string,string>)[type]??"BLURRY_PHOTO");
            }}>
              <option value="translation_item">{say("Translation entry","译文条目")}</option>
              <option value="measurement_point">{say("Measurement point","尺寸测量点")}</option>
              <option value="checkpoint_result">{say("Checkpoint","检查项")}</option>
              <option value="defect_record">{say("Defect record","缺陷记录")}</option>
              <option value="photo_evidence">{say("Original photo","原始照片")}</option>
              <option value="photo_edit_version">{say("Annotation version","标注照片版本")}</option>
              <option value="customer_requirement">{say("Customer request","客户要求")}</option>
            </select>
            <select aria-label={say("Issue category","问题分类")} value={returnCategory} onChange={(e) => setReturnCategory(e.target.value)}>
              {issueFilterOptions
                .filter((o) => o.key !== "ALL")
                .map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
            </select>
            <select aria-label={say("Assigned role","责任岗位")} value={returnOwnerRole} onChange={(e) => setReturnOwnerRole(e.target.value)}>
              <option value="translator">{say("Translator","译文校对")}</option>
              <option value="inspector">{say("Inspector","质检员")}</option>
              <option value="photo_editor">{say("Photo editor","照片标注")}</option>
              <option value="warehouse_admin">{say("Warehouse manager","仓库主管")}</option>
            </select>
            <select aria-label={say("Specific item to return","退回具体检查对象")} value={returnTargetRef} onChange={e=>setReturnTargetRef(e.target.value)}>
              <option value="">{targets.length?say("Choose the affected record","请选择具体检查对象"):say("No item of this type","当前报告没有此类对象")}</option>
              {targets.map((entry,i)=><option key={optionKey(entry,i)} value={optionKey(entry,i)}>{entry.name}</option>)}
            </select>
            {target?.result&&target.member&&<output aria-live="polite" style={{flexBasis:"100%",minWidth:0,whiteSpace:"normal",overflowWrap:"anywhere"}}>
              {say("Selected reading: ","已选读数：")}<strong>{target.name}</strong>
            </output>}
            {target?.historical&&<small className="muted">{say(
              "This flags an issued reading for review. Measuring that sample again requires separate authorization.",
              "此项只提交已交付读数供复核。重新测量该样品须另行核准。")}</small>}
            <input
              value={returnReason}
              onChange={(e) => setReturnReason(e.target.value)}
              aria-label={say("Reason for return","退回原因")} placeholder={say("Reason for return and required correction","明确退回原因与整改要求")}
            />
            <Action
              sm
              run={async () => {
                if (!effectiveVariantId) throw new Error(say("No unpublished candidate is available to return.","当前无可退回的未发布候选变体。"));
                if (!target || returnReason.trim().length < 3) {
                  throw new Error(say("Select a record and enter at least three characters explaining the return.","请选择具体对象并填写不少于 3 字的退回原因。"));
                }
                await request(`/staff/reports/variants/${effectiveVariantId}/qa-return`, "POST", {
                  reason: returnReason.trim(),
                  verified_item_keys: data.carried_verified_item_keys ?? [],
                  items: [
                    {
                      target_type: returnTargetType,
                      target_ref: target.ref,
                      ...(target.task ? { task_id: target.task } : {}),
                      ...(target.result ? { result_id:target.result,item_code:target.member } : {}),
                      ...(returnTargetType === "photo_edit_version" && target.edit
                        ? { photo_edit_version_id: target.edit }
                        : {}),
                      issue_category: returnCategory,
                      owner_role: returnOwnerRole,
                      reason: returnReason.trim(),
                    },
                  ],
                });
                setReturnTargetRef("");
                setReturnReason("");
                setNotice(say("The selected record was returned. Verified items were retained.","已创建定向 QA 退回项并保留已验证项目记录。"));
                reload();
                onChanged();
              }}
            >
              {say("Return selected item","提交定向退回")}
            </Action>
          </div>
        </div>
      )}

      {returnItems.map((ri:Row)=>
        <section key={ri.id} className="panel stack" style={{gap:8,padding:14,minWidth:0,overflowWrap:"anywhere",wordBreak:"normal"}}>
          <div className="row between flexwrap" style={{gap:8}}>
            <strong>{display(ri.target_type)} · {issueName(ri)}</strong>
            <Tag tone={ri.status==="verified_by_qa"?"green":ri.status==="resolved"?"yellow":"red"}>{display(ri.status)}</Tag>
          </div>
          <small className="muted">{display(ri.issue_category)} · {say("Assigned to ","责任岗位：")}{display(ri.owner_role)}</small>
          {ri.pending_for_current&&ri.fact_version_id!==data.current_fact?.id&&
            <small>{say("Still pending from an earlier draft of this correction","本次修订的前稿仍有待核事项")}</small>}
          {ri.before_snapshot?.history_only&&
            <small>{say("Issued reading for review only. No warehouse task was reopened.","已交付读数仅供复核，未重开仓内任务。")}</small>}
          <div>{say("Reason: ","原因：")}{ri.reason}</div>
          {ri.resolution_note&&<div>{say("Correction: ","整改记录：")}{ri.resolution_note}</div>}
          <div className="actions" style={{gap:6,flexWrap:"wrap"}}>
              {canResolve && ri.status==="open" && <ResolveIssue key={ri.id} item={ri} onChanged={()=>{
                setNotice(say("Correction submitted for independent review.","整改记录已提交，等待独立复核。"));reload();onChanged();
              }}/>}
              {canApprove && ri.status === "resolved" && ri.resolved_by!==actor?.id && (
                <Action
                  sm
                  primary
                  run={async () => {
                    await request(`/staff/reports/qa-returns/${ri.id}/verify`, "POST", {});
                    setNotice(say("QA verified the correction against the previous version.","QA 已核验确认补正差异。"));
                    reload();
                    onChanged();
                  }}
                >
                  {say("Verify and close","QA 核验关闭")}
                </Action>
              )}
          </div>
        </section>
      )}

      {baseline && changeTable(baseline,say("Changes to the issued report","相对已交付报告的变更"))}
      {(!baseline || differentDraft) && changeTable(revisionDiff,differentDraft
        ? say("Changes since the previous draft","相对上一稿的变更") : say("Revision details","版本修订对比"))}

      {canPublish && variants.some(v => !v.published_at) && (
        <div className="actions" style={{gap:10,alignItems:"center"}}>
          <small className="muted">{say("Release makes the report visible to the customer. The original storage terms still apply.","发布后客户可查看本次交付。保管期按订单锁定的条款执行。")}</small>
          <Action
            primary
            disabled={variants.some(v => !v.published_at && !localeReadiness[v.locale]?.ready_for_publish)}
            run={async () => {
              if(!window.confirm(say("Release the approved files to the customer? Confirm all languages and evidence have been independently reviewed.","正式发布后客户即可查看已批准版本。请确认已完成所有语种和证据的独立复核。")))return;
              const res = await request(
                `/staff/reports/business/${businessReportId}/publish-release`,
                "POST",
                {expected_fact_version_id:data.current_fact.id,
                  expected_candidates:variants.filter(v=>!v.published_at).map(v=>({variant_id:v.id,sha256:v.candidate_sha256}))},
              );
              setNotice(
                res?.already_published
                  ? say(`Already published: ${res.release?.release_code}.`,`该版本已发布（${res.release?.release_code}）。`)
                  : say("Published: ","已发布正式报告：")+`${res?.release?.release_code} · SHA ${String(res?.release?.bundle_sha256 ?? "").slice(0, 12)}…`,
              );
              reload();
              onChanged();
            }}
          >
            {say("Verify all candidates and publish","核验全部候选并发布")}
          </Action>
        </div>
      )}

      {releases.length > 0 && (
        <Table
          headers={[say("Release","正式发布单"), say("Type","发布类型"), say("Delivered languages","交付语种"), say("Bundle SHA-256","整包 SHA-256"), say("Free storage until","免费仓储截至")]}
          rows={releases.map((rel: Row) => [
            <span key="rc" className="code">
              {rel.release_code}
            </span>,
            display(rel.release_kind),
            Array.isArray(rel.delivered_locales) ? rel.delivered_locales.join(", ") : "—",
            <span key="sha" className="code small">
              {String(rel.bundle_sha256).slice(0, 16)}…
            </span>,
            rel.free_storage_until ? stamp(rel.free_storage_until) : rel.release_kind==="initial_delivery"?say("Verify storage terms per item","按物件核对保管承诺"):say("Original deadline applies","沿用原期限"),
          ])}
        />
      )}
    </div>
  );
}

export function ReportFactsPanel({ orderId, actor }: { orderId?: string | null; actor?: Row }) {
  const { data, error, reload } = useLoad(
    orderId ? `/staff/orders/${orderId}/business-reports` : "",
  );
  const [notice, setNotice] = useState("");
  const {say,kindLabels,formatName,display}=useQaLabels();
  const [expandedReportId, setExpandedReportId] = useState<string | null>(null);

  const { data: effData } = useLoad("/staff/me/effective-permissions");
  const effectivePerms: string[] = Array.isArray(effData?.permissions) ? effData.permissions : [];
  const hasPermOrRole = (perms: string[], fallbackRoles: string[]) =>
    effectivePerms.length > 0
      ? perms.some((p) => effectivePerms.includes(p))
      : Boolean(actor?.roles?.some((r: string) => fallbackRoles.includes(r)));

  const canSupplement = hasPermOrRole(["report.locale_supplement"], ["support", "reviewer", "super_admin"]);
  const canRender = hasPermOrRole(["report.render_enqueue"], ["inspector", "reviewer", "super_admin"]);

  if (!orderId) return null;

  const reports: Row[] = data?.business_reports ?? [];

  return (
    <Panel
      title={say("Order reports and review history","订单报告与复核记录")}
      subtitle={say("Review the PDF and online document separately for each language. Release them together after approval. Original storage terms apply; missing terms require review.","每个语种均须独立核对 PDF 与在线候选。全部通过后一次发布；保管期按原订单承诺执行，缺少有效依据的订单待核对。")}
    >
      <div className="actions" style={{ marginBottom: 8 }}>
        <button type="button" className="button sm" onClick={reload}>
          {say("Refresh versions","刷新事实与变体")}
        </button>
      </div>
      {error && <ErrorBlock error={error} />}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {!data && !error && <p role="status">{say("Loading reports and language versions…","正在加载业务报告事实与语言变体…")}</p>}
      {data && !error && (
        <>
          <Table
            headers={[say("Report number","业务报告编号"), say("Report type","报告类型"), say("Frozen inspection","当前冻结事实"), say("File status by language","语言集 / 变体状态"), say("Actions","操作")]}
            rows={reports.map((br: Row) => {
              const fact = br.current_fact as Row | null;
              const variants: Row[] = br.live_variants ?? [];
              const localesPresent = new Set(variants.map((v) => String(v.locale)));
              const missingLocale = !localesPresent.has("zh-CN")
                ? "zh-CN"
                : !localesPresent.has("en-US")
                  ? "en-US"
                  : null;
              return [
                <span key="c" className="code">
                  {br.report_code}
                </span>,
                kindLabels[String(br.report_kind)] ?? br.report_kind,
                fact ? (
                  <div key="f" className="cell-stack">
                    <span>v{fact.fact_version}</span>
                    <small className="code muted">{String(fact.fact_hash).slice(0, 16)}…</small>
                  </div>
                ) : (
                  "—"
                ),
                <div key="v" className="cell-stack" style={{ gap: 4 }}>
                  {variants.map((v: Row) => (
                    <div key={v.id} className="actions" style={{ gap: 6 }}>
                      <Tag tone="outline">
                        {v.locale} · {formatName(v.artifact_kind)} · r{v.generation_revision}
                      </Tag>
                      <Tag tone={renderStatusTone(String(v.render_status))}>
                        {display(v.render_status)}
                      </Tag>
                      <Tag tone={v.qa_status === "qa_approved" ? "green" : v.qa_status === "qa_returned" ? "red" : "outline"}>
                        QA: {display(v.qa_status)}
                      </Tag>
                      {canRender && v.render_status === "ready_to_render" && (
                        <Action
                          sm
                          run={async () => {
                            await request(`/staff/reports/variants/${v.id}/render-jobs`, "POST", {});
                            setNotice(say("Queued for rendering: ","已排队生成：")+v.locale+" · "+formatName(v.artifact_kind));
                            reload();
                          }}
                        >
                          {say("Queue rendering","排队渲染")}
                        </Action>
                      )}
                    </div>
                  ))}
                </div>,
                <div key="act" className="actions" style={{ gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`button sm${expandedReportId === br.id ? " primary" : ""}`}
                    onClick={() =>
                      setExpandedReportId(expandedReportId === br.id ? null : String(br.id))
                    }
                  >
                    {expandedReportId === br.id ? say("Hide QA workspace","收起独立 QA 台") : say("Open QA workspace","打开独立 QA 台")}
                  </button>
                  {canSupplement && fact && missingLocale && (
                    <Action
                      sm
                      run={async () => {
                        await request(
                          `/staff/reports/business/${br.id}/supplement-locale`,
                          "POST",
                          { locale: missingLocale },
                        );
                        setNotice(say(`Added ${missingLocale} based on frozen inspection v${fact.fact_version}.`,`已基于当前冻结事实 v${fact.fact_version} 补充 ${missingLocale} 语言变体。`));
                        reload();
                      }}
                    >
                      {say("Add","补充")} {missingLocale}
                    </Action>
                  )}
                </div>,
              ];
            })}
            empty={say("No inspection snapshot has been frozen. Submit the completed inspection to start a report.","当前订单尚未生成结构化业务报告事实快照（可由检验/复核端触发冻结）。")}
          />
          {expandedReportId && (
            <BusinessReportQaDetail
              businessReportId={expandedReportId}
              actor={actor}
              onChanged={reload}
            />
          )}
        </>
      )}
    </Panel>
  );
}
