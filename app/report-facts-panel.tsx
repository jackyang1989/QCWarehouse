"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Action, ErrorBlock, Panel, request, stamp, Table, Tag, useLoad, type Row } from "./ui";

const kindLabels: Record<string, string> = {
  product_inspection: "单品/批量质检报告",
  sample_comparison: "供应商样品横向对比报告",
  golden_sample_matching: "确认样基准比对报告",
};

const stageLabels: Record<string, string> = {
  waiting: "待生成或补译",
  generating: "正在生成",
  rendering: "正在渲染",
  uploading: "正在上传",
  pending_qa: "待独立 QA 复核",
  qa_returned: "已定向退回整改",
  qa_approved: "全语种 QA 已通过（待发布）",
  render_failed: "渲染失败",
  publish_failed: "发布存储核验失败",
  published: "已正式发布",
};

const issueFilterOptions: Array<{ key: string; label: string }> = [
  { key: "ALL", label: "全部问题" },
  { key: "SIZE_OUT_OF_TOLERANCE", label: "尺寸超差" },
  { key: "DEFECTS", label: "缺陷" },
  { key: "INCOMPLETE", label: "未完成" },
  { key: "MISSING_PHOTO", label: "照片缺失" },
  { key: "BLURRY_PHOTO", label: "照片不清晰" },
  { key: "TRANSLATION_ISSUE", label: "异常描述/译文" },
  { key: "DATA_PHOTO_MISMATCH", label: "数据与照片不一致" },
  { key: "CUSTOMER_INSTRUCTION_UNMET", label: "客户要求未满足" },
  { key: "RETEST_PENDING", label: "复测待确认" },
];

const renderStatusTone = (status: string): "green" | "yellow" | "red" | "outline" => {
  if (status === "rendered") return "green";
  if (status === "pending_translation" || status === "rendering") return "yellow";
  if (status === "render_failed") return "red";
  return "outline";
};


// Commercial orders carry immutable paid line scopes. A queue search only changes
// which orders are visible, never which tasks are submitted for one report.
export function InspectionReportActions({tasks,actor,reload}:{tasks:Row[];actor:Row;reload:()=>void}) {
  const [opened,setOpened]=useState("");
  const [message,setMessage]=useState("");
  const [showList,setShowList]=useState(false);
  const kinds:Record<string,string>={inspection:"product_inspection",compare:"sample_comparison",reference_match:"golden_sample_matching"};
  const scopes=new Map<string,Row[]>();
  for(const task of tasks) {
    const batch=task.is_partial_batch&&!task.requires_whole_line?task.compiled_batch_id:null;
    const key=task.order_line_id+":"+(batch??"");
    if(!scopes.has(key))scopes.set(key,[]);
    scopes.get(key)!.push(task);
  }
  const existing=tasks.some(t=>t.has_report);
  return <div className="stack" style={{gap:8,marginTop:12,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
    {[...scopes.entries()].map(([key,rows])=>{
      const first=rows[0],kind=kinds[first.service];
      const scopeBatch=first.is_partial_batch&&!first.requires_whole_line?first.compiled_batch_id:null;
      const unsubmitted=rows.filter(t=>t.state!=="SUBMITTED");
      const blocks=(first.order_blocks??[]).filter((reason:string)=>reason!=="report_correction_freeze");
      const mine=rows.some(t=>t.assignee_id===actor.id);
      const paidScopeBlocked=rows.some(t=>t.paid_scope_blocked);
      if(!mine)return null;
      return <div key={key} className="row between flexwrap" style={{gap:10}}>
        <div className="cell-stack">
          <strong>{first.title?.["zh-CN"]??kindLabels[kind]} · {scopeBatch?first.batch_code:"整项服务"}</strong>
          <small>{rows.length-unsubmitted.length}/{rows.length} 项已提交 · {rows.slice(0,3).map(t=>t.item_code??"组合检查").join("、")}{rows.length>3?" 等":""}</small>
          {paidScopeBlocked?<small className="bad">原始购买范围待核实，暂不能生成报告。</small>:
            blocks.length>0?<small className="bad">请先处理订单阻塞事项。</small>:
            unsubmitted.length>0?<small className="muted">还有 {unsubmitted.length} 项待提交。请先完成所有相关检查及退回整改。</small>:
            <small className="muted">沿用购买时锁定的范围和语种，生成后交由另一人复核。</small>}
        </div>
        <Action key={rows.map(t=>t.id+":"+t.revision).join("|")} primary idempotent
          disabled={!kind||unsubmitted.length>0||blocks.length>0||paidScopeBlocked}
          run={async idempotencyKey=>{
            const result=await request("/staff/reports/business/one-click-submit","POST",{
              order_line_id:first.order_line_id,report_kind:kind,
              ...(scopeBatch?{compiled_batch_id:scopeBatch}:{}),
            },idempotencyKey);
            const br=result.business_report;
            const missing=result.variants.some((v:Row)=>v.render_status==="pending_translation");
            setMessage(br.report_code+" · "+(result.reused_facts?"已沿用":"已冻结")+"第 "+result.fact_version.fact_version+" 版检查记录。"+
              (result.render_jobs.length?result.render_jobs.length+" 份候选已排队生成。":"")+
              (missing?"请在下方补齐缺失译文。":"可在报告复核台查看进度。"));
            setShowList(false);setOpened(br.id);reload();
          }}>生成报告并提交复核</Action>
      </div>;
    })}
    {(existing||opened)&&<div className="actions">
      <button className="button sm" onClick={()=>{setOpened("");setShowList(!showList);}} type="button">{showList?"收起订单报告":"查阅报告进度与退回意见"}</button>
    </div>}
    {message&&<p className="notice" role="status">{message}</p>}
    {opened&&<BusinessReportQaDetail key={opened} businessReportId={opened} actor={actor} onChanged={reload}/>}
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
  const [search,setSearch]=useState(query);
  const [stage,setStage]=useState("");
  const [selected,setSelected]=useState<Row|null>(null);
  const params=new URLSearchParams({search,status:stage});
  const {data,error,reload}=useLoad("/staff/reports/qa-queue?"+params);
  const reports:Row[]=data?.queue??[];
  useRenderRefresh(!selected && reports.some(row=>row.stage==="rendering"),reload);
  const active=reports.find(r=>r.id===selected?.id)??selected;
  return <Panel title="业务报告复核队列" subtitle="按服务项目复核。请先查看每份 PDF 和在线报告的实际内容，批准后统一发布。">
    <form className="form inline-form" onSubmit={event=>{
      event.preventDefault();setSelected(null);
      setSearch(String(new FormData(event.currentTarget).get("search")??"").trim());reload();
    }}>
      <label>订单号或报告编号<input name="search" defaultValue={query} maxLength={90} placeholder="输入完整编号或其中一段"/></label>
      <label>复核阶段<select value={stage} onChange={event=>{setSelected(null);setStage(event.target.value);}}>
        <option value="">全部阶段</option>
        {["waiting","rendering","render_failed","pending_qa","qa_returned","qa_approved","publish_failed","published"].map(k=><option key={k} value={k}>{stageLabels[k]}</option>)}
      </select></label>
      <button type="submit" className="button primary">查询业务报告</button>
    </form>
    {error&&<ErrorBlock error={error}/>}
    {!data&&!error&&<p role="status">正在读取授权仓库的业务报告…</p>}
    {data&&!active&&<Table headers={["原订单 / 报告","服务项目","阶段","各语种审批进度","需处理","操作"]} rows={reports.map(row=>{
      const variants:Row[]=row.variants;
      const missing=new Set(variants.flatMap(v=>(v.blockers??[]).map((b:Row)=>v.locale+":"+b.source_key)));
      const errors=variants.filter(v=>v.render_status==="render_failed").length;
      return [
        <div className="cell-stack" key="id"><strong>{row.order_public_no}</strong><Link className="code small" href={"/wh/qa/"+(row.current_fact?.id??row.id)}>{row.report_code}</Link></div>,
        <div className="cell-stack" key="label">{kindLabels[row.report_kind]??row.report_kind}<small>检查记录 v{row.current_fact?.fact_version??"—"}</small></div>,
        <Tag key="stage" tone={row.stage==="published"?"green":errors||row.open_return_count?"red":"yellow"}>{stageLabels[row.stage]??row.stage}</Tag>,
        <div className="cell-stack" key="locales">{[...new Set(variants.map(v=>v.locale))].map(locale=>{
          const group=variants.filter(v=>v.locale===locale);
          return <small key={locale}>{locale} · {group.filter(v=>v.qa_status==="qa_approved").length}/{group.length} 已通过</small>;
        })}</div>,
        [row.open_return_count?"退回 "+row.open_return_count+" 项":"",missing.size?"待翻译 "+missing.size+" 项":"",errors?"生成失败 "+errors+" 份":""].filter(Boolean).join(" · ")||"—",
        <button key="open" className="button sm" type="button" onClick={()=>setSelected(row)}>{row.stage==="published"?"查看交付":"进入复核"}</button>
      ];
    })} empty="当前仓库没有匹配的业务报告。"/>}
    {active&&<div className="stack" style={{gap:8,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
      <div className="row between flexwrap">
        <strong>{active.order_public_no} · {kindLabels[active.report_kind]} · {active.report_code}</strong>
        <button className="button sm" type="button" onClick={()=>{setSelected(null);reload();}}>返回业务报告队列</button>
      </div>
      {selected?.current_fact?.id&&<Link href={"/wh/qa/"+selected.current_fact.id}>打开此检查版本的独立复核页</Link>}
      <BusinessReportQaDetail key={active.id} businessReportId={active.id} actor={actor} pin={{fact_id:selected?.current_fact?.id}} onChanged={reload}/>
    </div>}
  </Panel>;
}


const itemLabels:Record<string,string>={
  "result.reason":"检查说明","result.typed_value":"检查记录","defect.note":"缺陷说明",
  translation_item:"译文",measurement_point:"尺寸测量点",checkpoint_result:"检查项",defect_record:"缺陷",
  photo_evidence:"原始照片",photo_edit_version:"标注照片",customer_requirement:"客户要求",
  inspector:"质检员",translator:"译文校对",warehouse_admin:"仓库主管",photo_editor:"照片标注",
  pending_qa:"待独立复核",qa_approved:"已通过",qa_returned:"已退回",not_ready:"尚未就绪",
  pending_translation:"待补译",rendering:"生成中",rendered:"已生成",ready_to_render:"待生成",render_failed:"生成失败",
  open:"待整改",resolved:"待核验",verified_by_qa:"已核验",
  initial_delivery:"首次交付",amendment:"修订交付",supplemental_locale:"补充语种",
  fact:"实测记录",defect:"缺陷记录",defect_without_evidence:"缺陷缺图",variant_blocker:"语言版本",qa_return_item:"复核退回",
  ...Object.fromEntries(issueFilterOptions.map(i=>[i.key,i.label])),
};
const display=(value:string)=>itemLabels[value]??value;
function readinessStatus(blockers:string[]) {
  const reasons:Record<string,string>={
    MISSING_PDF_VARIANT:"缺少 PDF",VARIANT_NOT_RENDERED:"待生成",QA_APPROVAL_MISSING:"待复核",
    CANDIDATE_ARTIFACT_MISSING:"待生成",DRIFT_DETECTED:"候选有变化",TRANSLATION_HASH_DIVERGENCE:"译文不一致",
    OPEN_RETURN_ITEMS:"待整改",
  };
  return [...new Set(blockers.map(b=>reasons[b.split(":")[0]]??"待核对"))].join(" · ");
}
const formatName=(value:string)=>value==="pdf"?"PDF":"在线报告";
function translationLabel(item:Row) {
  return display(item.field)+" · "+String(item.text_zh??item.text_en??"").slice(0,96);
}

function TranslationRepair({variants,sources,returns,onChanged}:{variants:Row[];sources:Row[];returns:Row[];onChanged:()=>void}) {
  const [entries,setEntries]=useState<Record<string,string>>({});
  const base=variants[0];
  const blockers=new Set(variants.flatMap(v=>(v.blockers??[]).map((b:Row)=>b.source_key)));
  const returned=returns.filter(ri=>ri.status==="open"&&ri.target_type==="translation_item"&&ri.locale===base.locale&&
    variants.some(v=>v.id===ri.variant_id));
  const needed=sources.filter(source=>blockers.has(source.source_key)||returned.some(ri=>ri.target_ref===source.source_key));
  if(!needed.length)return null;
  const prior=new Map<string,Row>((base.translation_snapshot??[]).map((t:Row)=>[t.source_key,t]));
  return <div className="card stack" style={{gap:10}}>
    <strong>{base.locale==="zh-CN"?"中文":"英文"} · 待补译或校正 {needed.length} 项</strong>
    <small className="muted">仅调整本语种的译文，保留其他已核对内容。提交后须由另一人重新查阅并复核。</small>
    {needed.map(source=>{
      const key=source.source_key,original=source.text_zh??source.text_en;
      return <label className="cell-stack" key={key}>
        {display(source.field)} · {original}
        {prior.has(key)&&<small>原译文：{prior.get(key)?.translated_text}</small>}
        {returned.filter(ri=>ri.target_ref===key).map(ri=><small key={ri.id} className="bad">复核意见：{ri.reason}</small>)}
        <textarea maxLength={2000} rows={2} value={entries[key]??""} placeholder="按原始记录输入客观译文"
          onChange={event=>setEntries({...entries,[key]:event.target.value})}/>
      </label>;
    })}
    <Action disabled={needed.some(s=>!entries[s.source_key]?.trim())||variants.some(v=>v.render_status==="rendering")}
      run={async ()=>{
        const translations=new Map(prior);
        for(const item of needed){
          const edited=entries[item.source_key].trim();
          if(edited===prior.get(item.source_key)?.translated_text)throw new Error("请根据复核意见修正原译文。");
          translations.set(item.source_key,{source_key:item.source_key,source_text:item.text_zh??item.text_en,
            translated_text:edited,source_kind:"human"});
        }
        await request("/staff/reports/variants/"+base.id+"/translations","POST",{
          sync_locale:true,expected_translation_hash:base.translation_snapshot_hash,translations:[...translations.values()]});
        onChanged();
      }}>提交译文并重新生成本语种报告</Action>
  </div>;
}

function ResolveIssue({item,onChanged}:{item:Row;onChanged:()=>void}) {
  const [note,setNote]=useState("");
  return <div className="cell-stack">
    {item.task_id&&<a className="small" href={"/wh/task/"+item.task_id}>查看关联检查任务</a>}
    <textarea aria-label="补正内容与复测依据" maxLength={1200} rows={2} value={note}
      placeholder="记录实际改动、复测结果及依据" onChange={e=>setNote(e.target.value)}/>
    <Action sm disabled={note.trim().length<2} run={async()=>{
      await request("/staff/reports/qa-returns/"+item.id+"/resolve","POST",{resolution_note:note.trim()});
      onChanged();
    }}>提交整改记录</Action>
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
    v.render_status === "rendered" && v.qa_status === "pending_qa" && v.latest_artifact && !v.latest_artifact.opened_by_me);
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
  if (!data) return <p role="status">正在加载独立 QA 复核台…</p>;

  const allVariants:Row[]=data.variants??[];
  const variants=allVariants.filter(v=>!pin?.variant_id||v.id===pin.variant_id);
  if((pin?.fact_id&&pin.fact_id!==data.current_fact?.id)||(pin?.variant_id&&
      (variants.length!==1||variants[0].locale!==pin.locale||variants[0].artifact_kind!==pin.artifact_kind||
      (pin.artifact_id&&pin.artifact_id!==variants[0].latest_artifact?.id))))
    return <p className="notice">指定的检查版本或候选已失效，未切换到其他版本。<Link href="/wh/review">返回报告队列</Link></p>;
  const returnItems: Row[] = (data.return_items??[]).filter((ri:Row)=>!pin?.variant_id||!ri.variant_id||ri.variant_id===pin.variant_id);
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
  const sources:Row[]=data.translation_sources??[];
  const taskName=(id:string)=>{const task=factTasks.find(t=>t.id===id);return task?.item_code??task?.carton_code??"组合检查";};
  const targets:Array<{ref:string;name:string;task?:string;edit?:string}>=[];
  if(returnTargetType==="translation_item"){
    for(const item of sources)targets.push({ref:item.source_key,name:translationLabel(item)});
  }else if(returnTargetType==="defect_record"){
    for(const d of facts.defects??[])targets.push({ref:d.id,name:[d.defect_no,d.title_zh??d.title_en,d.severity].filter(Boolean).join(" · "),task:d.inspection_task_id});
  }else if(returnTargetType.startsWith("photo_")){
    for(const e of facts.evidence_index??[]){
      if(returnTargetType==="photo_edit_version"&&!e.latest_edit_version_id)continue;
      targets.push({ref:e.evidence_id,task:e.task_id,edit:e.latest_edit_version_id,
        name:[taskName(e.task_id),e.capture_key??e.shot_code??e.kind,"照片 "+(targets.length+1)].filter(Boolean).join(" · ")});
    }
  }else if(returnTargetType==="customer_requirement"){
    for(const t of factTasks)targets.push({ref:t.item_code??t.carton_code??"customer_requirement",name:taskName(t.id),task:t.id});
  }else {
    for(const r of facts.inspection_results??[]){
      if(returnTargetType==="measurement_point" && !r.unit && !r.tolerance && r.component!=="measurement" && typeof r.typed_value!=="number")continue;
      targets.push({ref:r.item_key,task:r.task_id,name:[taskName(r.task_id),r.label_zh??r.label_en??r.item_key,
        typeof r.typed_value==="object"?r.status:String(r.typed_value??r.status??""),r.unit].filter(Boolean).join(" · ")});
    }
  }
  const target=returnTargetRef===""?null:targets[Number(returnTargetRef)];
  const editGroups=new Map<string,Row[]>();
  for(const v of variants.filter(v=>!v.published_at)){
    const key=v.locale+":"+v.origin;
    if(!editGroups.has(key))editGroups.set(key,[]);
    editGroups.get(key)!.push(v);
  }
  const issueName=(it:Row)=>{
    const source=sources.find(s=>s.source_key===(it.source_key??it.target_ref));
    if(source)return translationLabel(source);
    const ev=(facts.evidence_index??[]).find((e:Row)=>e.evidence_id===it.target_ref);
    const defect=(facts.defects??[]).find((d:Row)=>d.id===(it.defect_id??it.target_ref));
    return [it.task_id?taskName(it.task_id):"",defect?.defect_no??it.defect_no??ev?.capture_key??it.item_key??
      (it.target_ref?.includes("-")&&it.target_ref.length>=36?display(it.target_type):it.target_ref)].filter(Boolean).join(" · ")||"未标注";
  };
  const allIssues=Object.values(issueBuckets).flat();

  const diffRows: Row[] = [
    ...(revisionDiff.measurement_and_fact_diffs ?? []),
    ...(revisionDiff.defect_diffs ?? []),
    ...(revisionDiff.translation_diffs ?? []),
  ];

  return (
    <div className="stack" style={{gap:12,marginTop:12,gridTemplateColumns:"minmax(0,1fr)",minWidth:0}}>
      <div className="row between flexwrap" style={{gap:8,minWidth:0}}>
        <div>
          <strong>当前阶段：</strong>
          <Tag tone={data.stage === "published" ? "green" : data.stage === "publish_failed" || data.stage === "qa_returned" ? "red" : "yellow"}>
            {stageLabels[String(data.stage)] ?? String(data.stage)}
          </Tag>
        </div>
        <div className="actions">
          {Object.entries(localeReadiness).map(([loc, info]) => (
            <Tag key={loc} tone={info.ready_for_publish ? "green" : "yellow"}>
              {loc} · {allVariants.filter(v=>v.locale===loc).every(v=>v.published_at)?"已交付":info.ready_for_publish?"可发布":readinessStatus(info.blockers)}
            </Tag>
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

      {(issueFilter!=="ALL"||allIssues.length>0)&&<Table
        headers={["问题来源","关联对象","需核对内容"]}
        rows={((issueFilter==="ALL"?allIssues:data.filtered_issues)??[]).map((it:Row)=>[
          display(it.source),issueName(it),[it.locale,it.reason==="missing_translation"?"缺少译文":it.reason,
            it.status,it.severity,it.linked_evidence_count!==undefined?"关联照片 "+it.linked_evidence_count+" 张":"",
            it.target!=null?"目标 "+it.target+(it.unit??"")+" · 偏差 "+it.deviation+(it.unit??""):""].filter(Boolean).join(" · ")||"检查原始记录"])}
        empty="当前筛选分类下暂无问题项。"
      />}
      {sources.length>0&&<details>
        <summary>对照源文与候选译文（{sources.length} 项）</summary>
        <Table headers={["对象 / 原始记录","中文候选","英文候选","校对提示"]} rows={sources.map(source=>{
          const entriesFor=(locale:string)=>allVariants.filter(v=>v.locale===locale)
            .map(v=>(v.translation_snapshot??[]).find((item:Row)=>item.source_key===source.source_key));
          const texts=(locale:string)=>[...new Set(entriesFor(locale).map(item=>item?.translated_text??"待补译"))];
          const zh=texts("zh-CN"),en=texts("en-US");
          const requested=[...zh,...en];
          const tokenNumbers=(value:string)=>[...String(value).matchAll(/\d+(?:\.\d+)?/g)].map(m=>m[0]).sort().join(",");
          const sourceNumbers=tokenNumbers(source.text_zh??source.text_en);
          const warning=zh.length>1||en.length>1?"本语种各版本译文不一致":requested.includes("待补译")?"缺少译文":
            requested.some(value=>tokenNumbers(value)!==sourceNumbers)?"数值有变化，请核对上下文":
            en.some(value=>/\p{Script=Han}/u.test(value))?"英文候选仍含中文":"请核对语义及单位";
          const glossary=[...new Set(["zh-CN","en-US"].flatMap(locale=>entriesFor(locale).filter(t=>t?.source_kind==="glossary").map(()=>locale)))];
          return [<div key="src" className="cell-stack"><strong>{display(source.field)}</strong>{source.text_zh??source.text_en}</div>,
            zh.join(" / ")||"未要求",en.join(" / ")||"未要求",<div key="warning" className="cell-stack">{warning}
              <small>{glossary.length?"术语表命中："+glossary.join("、"):"无术语命中记录"}</small></div>];
        })}/>
      </details>}
      {canTranslate&&[...editGroups.values()].map(group=><TranslationRepair
        key={group.map(v=>v.id).join(":")} variants={group} sources={sources} returns={returnItems}
        onChanged={()=>{setNotice("已提交译文，本语种各份报告已重新排队。请核实生成结果并记录退回项补正依据。");reload();onChanged();}}/>)}
      {awaitingRead && (
        <div className="row between flexwrap" role="status">
          <span>请逐项打开候选全文，核对实测、译文和证据。下载记录仅验证版本，不代表批准。</span>
          <button type="button" className="button sm" onClick={reload}>刷新查阅状态</button>
        </div>
      )}
      <Table
        headers={["语种 / 产物", "修订版", "查阅候选与 SHA-256", "QA 状态", "独立复核操作"]}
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
                {v.artifact_kind === "pdf" ? "查阅 PDF（" + v.latest_artifact.page_count + " 页）" : "查阅在线报告"}
                <br />{String(v.candidate_sha256 ?? "").slice(0, 14)}…
              </a>
            ) : (
              <span className="muted small">{display(v.render_status)}</span>
            )}
            {v.latest_artifact&&!pin?.variant_id&&actor?.roles?.some((r:string)=>["warehouse_admin","reviewer","super_admin"].includes(r))&&
              <Link className="small" href={"/wh/qa/"+v.latest_artifact.id}>仅核对此候选</Link>}
            {v.drift_detected && <Tag tone="red">批准后内容有变化，须重新生成</Tag>}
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
                setNotice("已排队生成该版本，请稍后查看结果。");reload();onChanged();
              }}>{v.render_status==="render_failed"?"重新生成":"生成候选"}</Action>}
            {canApprove && v.qa_status === "pending_qa" && v.render_status === "rendered" && v.latest_artifact && !v.drift_detected && !v.published_at && (
              !v.latest_artifact.opened_by_me ? <Tag tone="yellow">请先查阅本版本</Tag> :
              <Action
                sm
                primary
                run={async () => {
                  const pdf = v.artifact_kind==="pdf";
                  if (!window.confirm(`确认已打开并核对 ${v.locale} ${pdf ? v.latest_artifact.page_count+" 页 PDF" : "在线报告"}的全部实测、译文和证据？\nSHA-256：${v.candidate_sha256}`)) return;
                  await request(`/staff/reports/variants/${v.id}/qa-review`, "POST", {
                    decision: "approve",
                    render_artifact_id:v.latest_artifact.id,
                    candidate_sha256:v.candidate_sha256,
                    checklist: { [pdf?"candidate_pdf_reviewed":"candidate_online_reviewed"]: true, fact_hash_verified: true },
                  });
                  setNotice(`已独立批准 ${v.locale} (${v.artifact_kind}) 候选版本。`);
                  reload();
                  onChanged();
                }}
              >
                独立 QA 批准
              </Action>
            )}
          </div>,
        ])}
      />

      {canReturn && variants.some(v => !v.published_at) && (
        <div className="card stack" style={{gap:8,minWidth:0,gridTemplateColumns:"minmax(0,1fr)"}}>
          <strong>定向退回具体检查项 / 实测点 / 缺陷 / 照片 / 译文（不清空已验证项）</strong>
          <div className="row flexwrap" style={{gap:8,minWidth:0}}>
            <select
              value={effectiveVariantId}
              onChange={(e) => setSelectedVariantId(e.target.value)}
              aria-label="退回目标语言变体"
            >
              {variants
                .filter((v) => !v.published_at)
                .map((v) => (
                  <option key={String(v.id)} value={String(v.id)}>
                    {String(v.locale)} · {formatName(v.artifact_kind)} (r{String(v.generation_revision)})
                  </option>
                ))}
            </select>
            <select aria-label="退回对象类型" value={returnTargetType} onChange={e=>{
              const type=e.target.value;
              setReturnTargetType(type);setReturnTargetRef("");
              setReturnOwnerRole(type==="translation_item"?"translator":type==="photo_edit_version"?"photo_editor":"inspector");
              setReturnCategory(({translation_item:"TRANSLATION_ISSUE",measurement_point:"RETEST_PENDING",
                checkpoint_result:"INCOMPLETE",defect_record:"DEFECTS",customer_requirement:"CUSTOMER_INSTRUCTION_UNMET"} as Record<string,string>)[type]??"BLURRY_PHOTO");
            }}>
              <option value="translation_item">译文条目</option>
              <option value="measurement_point">尺寸测量点</option>
              <option value="checkpoint_result">检查项</option>
              <option value="defect_record">缺陷记录</option>
              <option value="photo_evidence">原始照片</option>
              <option value="photo_edit_version">标注照片版本</option>
              <option value="customer_requirement">客户要求</option>
            </select>
            <select value={returnCategory} onChange={(e) => setReturnCategory(e.target.value)}>
              {issueFilterOptions
                .filter((o) => o.key !== "ALL")
                .map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
            </select>
            <select value={returnOwnerRole} onChange={(e) => setReturnOwnerRole(e.target.value)}>
              <option value="translator">译文校对</option>
              <option value="inspector">质检员</option>
              <option value="photo_editor">照片标注</option>
              <option value="warehouse_admin">仓库主管</option>
            </select>
            <select aria-label="退回具体检查对象" value={returnTargetRef} onChange={e=>setReturnTargetRef(e.target.value)}>
              <option value="">{targets.length?"请选择具体检查对象":"当前报告没有此类对象"}</option>
              {targets.map((entry,i)=><option key={i} value={String(i)}>{entry.name}</option>)}
            </select>
            <input
              value={returnReason}
              onChange={(e) => setReturnReason(e.target.value)}
              placeholder="明确退回原因与整改要求"
            />
            <Action
              sm
              run={async () => {
                if (!effectiveVariantId) throw new Error("当前无可退回的未发布候选变体。");
                if (!target || returnReason.trim().length < 3) {
                  throw new Error("请选择具体对象并填写不少于 3 字的退回原因。");
                }
                await request(`/staff/reports/variants/${effectiveVariantId}/qa-return`, "POST", {
                  reason: returnReason.trim(),
                  verified_item_keys: data.carried_verified_item_keys ?? [],
                  items: [
                    {
                      target_type: returnTargetType,
                      target_ref: target.ref,
                      ...(target.task ? { task_id: target.task } : {}),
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
                setNotice("已创建定向 QA 退回项并保留已验证项目记录。");
                reload();
                onChanged();
              }}
            >
              提交定向退回
            </Action>
          </div>
        </div>
      )}

      {returnItems.length > 0 && (
        <Table
          headers={["退回对象", "问题分类", "责任岗位", "原因", "状态", "处理"]}
          rows={returnItems.map((ri: Row) => [
            display(ri.target_type)+" · "+issueName(ri),
            display(ri.issue_category),
            display(ri.owner_role),
            <div key="reason" className="cell-stack">{ri.reason}{ri.resolution_note&&<small>整改记录：{ri.resolution_note}</small>}</div>,
            <Tag
              key="st"
              tone={ri.status === "verified_by_qa" ? "green" : ri.status === "resolved" ? "yellow" : "red"}
            >
              {display(ri.status)}
            </Tag>,
            <div key="ac" className="actions" style={{ gap: 6 }}>
              {canResolve && ri.status==="open" && <ResolveIssue key={ri.id} item={ri} onChanged={()=>{
                setNotice("整改记录已提交，等待独立复核。");reload();onChanged();
              }}/>}
              {canApprove && ri.status === "resolved" && ri.resolved_by!==actor?.id && (
                <Action
                  sm
                  primary
                  run={async () => {
                    await request(`/staff/reports/qa-returns/${ri.id}/verify`, "POST", {});
                    setNotice("QA 已核验确认补正差异（verified_by_qa）。");
                    reload();
                    onChanged();
                  }}
                >
                  QA 核验关闭
                </Action>
              )}
            </div>,
          ])}
        />
      )}

      {diffRows.length > 0 && (
        <Table
          headers={["版本修订对比项", "修改前", "修改后"]}
          rows={diffRows.map((d: Row, idx) => [
            d.source_key ? d.locale+" · "+issueName(d) : String(d.item_key??d.defect_no??"变更 "+(idx+1)),
            String(d.before_value ?? d.before_translated_text ?? "—"),
            String(d.after_value ?? d.after_translated_text ?? "—"),
          ])}
        />
      )}

      {canPublish && variants.some(v => !v.published_at) && (
        <div className="actions" style={{gap:10,alignItems:"center"}}>
          <small className="muted">发布后客户可查看本次交付。保管期按订单锁定的条款执行。</small>
          <Action
            primary
            disabled={variants.some(v => !v.published_at && !localeReadiness[v.locale]?.ready_for_publish)}
            run={async () => {
              if(!window.confirm("正式发布后客户即可查看已批准版本。请确认已完成所有语种和证据的独立复核。"))return;
              const res = await request(
                `/staff/reports/business/${businessReportId}/publish-release`,
                "POST",
                {expected_fact_version_id:data.current_fact.id,
                  expected_candidates:variants.filter(v=>!v.published_at).map(v=>({variant_id:v.id,sha256:v.candidate_sha256}))},
              );
              setNotice(
                res?.already_published
                  ? `该版本已幂等发布（${res.release?.release_code}）。`
                  : `已发布正式报告（${res?.release?.release_code} · SHA ${String(res?.release?.bundle_sha256 ?? "").slice(0, 12)}）。`,
              );
              reload();
              onChanged();
            }}
          >
            核验全部候选并发布
          </Action>
        </div>
      )}

      {releases.length > 0 && (
        <Table
          headers={["正式发布单", "发布类型", "交付语种", "整包 SHA-256", "免费仓储截至"]}
          rows={releases.map((rel: Row) => [
            <span key="rc" className="code">
              {rel.release_code}
            </span>,
            display(rel.release_kind),
            Array.isArray(rel.delivered_locales) ? rel.delivered_locales.join(", ") : "—",
            <span key="sha" className="code small">
              {String(rel.bundle_sha256).slice(0, 16)}…
            </span>,
            rel.free_storage_until ? stamp(rel.free_storage_until) : rel.release_kind==="initial_delivery"?"按物件核对保管承诺":"沿用原期限",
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
      title="订单报告与复核记录"
      subtitle="每个语种均须独立核对 PDF 与在线候选。全部通过后一次发布；保管期按原订单承诺执行，缺少有效依据的订单待核对。"
    >
      <div className="actions" style={{ marginBottom: 8 }}>
        <button type="button" className="button sm" onClick={reload}>
          刷新事实与变体
        </button>
      </div>
      {error && <ErrorBlock error={error} />}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {!data && !error && <p role="status">正在加载业务报告事实与语言变体…</p>}
      {data && !error && (
        <>
          <Table
            headers={["业务报告编号", "报告类型", "当前冻结事实", "语言集 / 变体状态", "操作"]}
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
                        {v.locale} · {v.artifact_kind} · r{v.generation_revision}
                      </Tag>
                      <Tag tone={renderStatusTone(String(v.render_status))}>
                        {String(v.render_status)}
                      </Tag>
                      <Tag tone={v.qa_status === "qa_approved" ? "green" : v.qa_status === "qa_returned" ? "red" : "outline"}>
                        QA: {display(v.qa_status)}
                      </Tag>
                      {canRender && v.render_status === "ready_to_render" && (
                        <Action
                          sm
                          run={async () => {
                            await request(`/staff/reports/variants/${v.id}/render-jobs`, "POST", {});
                            setNotice(`已为 ${v.locale}/${v.artifact_kind} 提交幂等渲染任务。`);
                            reload();
                          }}
                        >
                          排队渲染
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
                    {expandedReportId === br.id ? "收起独立 QA 台" : "打开独立 QA 台"}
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
                        setNotice(`已基于当前冻结事实 v${fact.fact_version} 补充 ${missingLocale} 语言变体。`);
                        reload();
                      }}
                    >
                      补充 {missingLocale}
                    </Action>
                  )}
                </div>,
              ];
            })}
            empty="当前订单尚未生成结构化业务报告事实快照（可由检验/复核端触发冻结）。"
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
