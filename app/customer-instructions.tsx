"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale } from "./i18n-client";
import { CustomerSizeChartPanel } from "./customer-size-chart-panel";
import { instructionModules } from "../packages/core/instruction-scope";
import { confirmedInstructionSpecs, instructionChargeIsOpen, instructionTarget, linesForInstruction } from "./order-action-targets";
import { Action, ErrorBlock, Panel, request, RequestError, Tag, useLoad, type Row } from "./ui";

type Labels=Record<string,[string,string]>;
const CATEGORY_LABELS: Labels = {
  general_note: ["General inspection note (no cost or scope change)", "一般质检备注（不变更费用和范围）"],
  material_supplement: ["Additional references, size charts or attachments", "补充参考资料、尺码表或附件"],
  spec_correction: ["Specification or tolerance correction", "规格或公差更正"],
  paid_scope_change: ["Paid scope, quantity or module change", "付费变更范围、数量或模块"],
  benchmark_change: ["Reference sample or comparison benchmark change", "留样或对比基准变更"],
  platform_correction: ["Platform correction or post-publication review", "平台更正或报告发布后复核"],
};
const SCOPE_LABELS:Labels={
  order:["Whole order","整张订单"],order_line:["Order line","订单行"],service_group:["Service group","服务组"],
  expected_item:["Physical item or position","具体实物或样品位置"],comparison_group:["Comparison group or benchmark","对比组或基准"],
  module:["Inspection module","质检模块"],
};
const LABELS:Labels={
  ...SCOPE_LABELS,...CATEGORY_LABELS,
  requested:["Submitted","已提交"],clarification:["Clarification needed","待补充说明"],assessed:["Assessed","已评估"],
  awaiting_acceptance:["Awaiting authorization","待授权"],awaiting_payment:["Payment due","待付款"],approved:["Approved","已批准"],
  applied:["Applied","已应用"],rejected:["Rejected","已驳回"],cancelled:["Cancelled","已取消"],
  declined:["Declined","已拒绝"],superseded:["Replaced","已被替换"],expired:["Expired","已过期"],
  pre_inspection:["Before inspection","质检前"],inspection_started:["In progress","质检中"],
  qa_submitted:["Submitted for review","已提交复核"],report_published:["Report published","报告已发布"],
  customer_requested:["Requested by customer","客户申请"],platform_error:["Platform correction","平台纠错"],
  shared_clarification:["Joint clarification","双方澄清"],ai_draft:["Draft, pending review","草稿，待复核"],
  executable_as_is:["Can proceed as assessed","按评估执行"],executable_with_fee:["Fee adjustment","涉及费用调整"],
  requires_new_retest:["New retest required","须重新复测"],post_publish_revision_only:["Report revision only","仅限报告修订"],
  same_locale:["Not needed","无需翻译"],pending:["Pending","处理中"],manual_required:["Manual review needed","待人工核对"],
  translated:["Translated","已翻译"],confirmed:["Confirmed","已确认"],failed:["Failed","未成功"],none:["None","无"],
  in_place_pre_inspection:["Before inspection","检前更新"],in_progress_append_only:["Added during inspection","检中追加"],
  retest_attempt_required:["Retest required","需复测"],post_publish_revision_pending:["Revision pending","待修订"],
  missing_measurement_location:["Measurement location needed","请明确测量位置"],
  measurement_basis_unclear:["Clarify the measurement basis","请明确测量口径"],
  missing_tolerance:["Missing tolerance","缺少公差"],missing_spec:["Specification needed","缺少规格"],
  missing_size_chart:["Size chart needed","缺少尺码表"],unclear_scope:["Unclear scope","范围待明确"],
  added:["Added","新增"],modified:["Changed","修改"],removed:["Removed","删除"],
  garment_flat:["Garment flat","成衣平铺"],garment_full_circumference:["Garment circumference","成衣整围"],
  body_size_reference:["Body reference","人体参考"],record_actual_only:["Actual only","仅记录实测值"],
  spec_with_tolerance:["Spec with tolerance","标准值及公差"],cm:["cm","厘米"],inch:["inch","英寸"],
};

export function CustomerOrderInstructionsPanel({
  orderId,
  orderState,
  lines,
  items,
  onChanged,
}: {
  orderId: string;
  orderState: string;
  lines: Row[];
  items: Row[];
  onChanged?: () => void;
}) {
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const label=(key:unknown)=>LABELS[String(key)]?.[locale==="zh-CN"?1:0]??copy("Under review","待核对");
  const lineLabel=(line:Row)=>[
    copy("Line ","订单行 ")+(lines.indexOf(line)+1),
    line.attributes?.group_label,
    typeof line.title==="string"?line.title:locale==="zh-CN"?line.title?.zh??line.title?.en:line.title?.en??line.title?.zh,
    line.sku_code,
  ].filter(Boolean).join(" · ");
  const itemLabel=(item:Row)=>[copy("Position ","位置 ")+item.position,item.code,item.declared_fields?.sample_code,
    item.declared_fields?.sku_code,item.declared_fields?.size_label,item.declared_fields?.color_declared].filter(Boolean).join(" · ");
  const listLoad = useLoad(`/orders/${orderId}/inspection-instructions`);
  const [category, setCategory] = useState("general_note");
  const [targetScope, setTargetScope] = useState("order");
  const [selectedLine,setSelectedLine]=useState("");
  const [selectedItem,setSelectedItem]=useState("");
  const [selectedModule,setSelectedModule]=useState("");
  const [targetSkuRef, setTargetSkuRef] = useState("");
  const [specVersionId, setSpecVersionId] = useState("");
  const [objectiveOnly, setObjectiveOnly] = useState(false);
  const [destructiveRisk, setDestructiveRisk] = useState(false);
  const [body, setBody] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [clarifyMap, setClarifyMap] = useState<Record<string, string>>({});
  const [ackMap, setAckMap] = useState<
    Record<
      string,
      {
        highRisk: boolean;
        destructive: boolean;
        objective: boolean;
        postPublish: boolean;
        exitAction: "keep_original_scope" | "cancel_affected_scope" | "request_return_exit" | "withdraw_request";
        declineReason: string;
      }
    >
  >({});
  const [checkoutInfo, setCheckoutInfo] = useState<Row | null>(null);
  const [specMap,setSpecMap]=useState<Record<string,string>>({});
  const instructions:Row[]=!listLoad.error&&Array.isArray(listLoad.data?.instructions)?listLoad.data.instructions:[];
  const eligibleLines=linesForInstruction(lines,items,targetScope);
  const line=eligibleLines.find(l=>l.id===selectedLine);
  const groupId=line?.options?.service_group_id;
  const eligibleItems=items.filter(item=>item.id&&item.in_scope===true&&
    (targetScope==="order"||item.order_line_id===line?.id));
  const skuRefs=[...new Set<string>(eligibleItems.filter(item=>!selectedItem||item.id===selectedItem)
    .map(item=>item.declared_fields?.sku_code?.trim()).filter(Boolean))];
  const target=instructionTarget(lines,items,{
    target_scope_type:targetScope,...(selectedLine?{order_line_id:selectedLine}:{}),
    ...(selectedItem?{expected_item_id:selectedItem}:{}),...(selectedModule?{target_module_code:selectedModule}:{}),
    ...(targetScope==="service_group"&&groupId?{service_group_id:groupId}:{}),
    ...(targetSkuRef?{target_sku_ref:targetSkuRef}:{}),
  });
  function changeLine(id:string) {
    setSelectedLine(id);setSelectedItem("");setSelectedModule("");setTargetSkuRef("");setSpecVersionId("");
  }
  const needsSpec=!["draft","closed","cancelled"].includes(orderState);
  const specs=useLoad(needsSpec?`/me/size-charts?order_id=${orderId}&status=confirmed`:null);
  const selectableSpecs=target&&!specs.error?confirmedInstructionSpecs(specs.data?.specs,orderId,
    {...target,service_group_id:groupId}):[];
  const staleSpec=!!specVersionId&&!selectableSpecs.some(s=>s.id===specVersionId);
  const {data:current,reload}=listLoad;
  useEffect(()=>{
    const id=location.hash.slice(1);
    if(current?.instructions?.some((i:Row)=>"instruction-"+i.id===id))
      document.getElementById(id)?.scrollIntoView({block:"start"});
  },[current]);
  useEffect(()=>{
    if(!current||listLoad.error) return;
    const due=current.instructions?.filter((i:Row)=>i.charge_payment_state==="open")
      .map((i:Row)=>Date.parse(i.charge_expires_at)).filter(Number.isFinite)??[];
    for(const i of current.instructions??[]) {
      if(i.status==="awaiting_acceptance"&&!i.assessment_quote_expired&&i.quote_expires_at)
        due.push(Date.parse(i.quote_expires_at));
    }
    if(current.instructions?.some((i:Row)=>i.charge_payment_state==="processing")) due.push(Date.now()+15000);
    if(!due.length) return;
    const timer=setTimeout(reload,Math.min(2147483647,Math.max(1000,Math.min(...due)-Date.now()+50)));
    return ()=>clearTimeout(timer);
  },[current,reload,listLoad.error]);

  if (["draft", "closed", "cancelled"].includes(orderState)) return null;

  function chartEditor(group:string|undefined,scopeLabel:string) {
    return <CustomerSizeChartPanel key={orderId+":"+(group??"order")} locale={locale} serviceGroupId={group}
      groupLabel={scopeLabel} orderId={orderId} activeSpec={null} purchaseMaterialsCount={0} onUpdated={specs.reload}/>;
  }

  function pointText(row?:Row) {
    if(!row) return "—";
    const value=row.target_value??row.target;
    return [row.sku_ref,row.size_label,row.item_index!=null?"#"+row.item_index:null,
      row.point_label??row.label_en??row.point_code??row.pom_code,
      value==null?label("record_actual_only"):[value,row.unit].filter(Boolean).join(" "),
      row.tolerance_plus!=null||row.tolerance_minus!=null?"+"+(row.tolerance_plus??"—")+"/−"+(row.tolerance_minus??"—"):null,
    ].filter(Boolean).join(" · ");
  }
  function getAckState(instrId: string) {
    return (
      ackMap[instrId] ?? {
        highRisk: false,
        destructive: false,
        objective: false,
        postPublish: false,
        exitAction: "keep_original_scope" as const,
        declineReason: "",
      }
    );
  }

  function updateAck(instrId: string, patch: Partial<ReturnType<typeof getAckState>>) {
    setAckMap((prev) => ({
      ...prev,
      [instrId]: { ...getAckState(instrId), ...patch },
    }));
  }

  return (
    <Panel title={copy("Additional Inspection Instructions & Scope Change Authorizations","补充质检要求与范围变更授权")}>
      <p className="muted small">
        {copy("Submit specifications or request scope changes. Approval is not execution. The warehouse must first link the instruction to its task.",
          "可提交规格或申请调整范围。获批不等于已执行，仓库还需将该要求关联到实际任务。")}
      </p>

      {listLoad.error && <ErrorBlock error={listLoad.error} />}
      <button type="button" className="button sm" disabled={listLoad.refreshing}
        onClick={()=>{setCheckoutInfo(null);listLoad.reload();}}>{copy("Refresh instructions","刷新要求")}</button>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {instructions.length > 0 && (
        <div style={{ display: "grid", gap: 10, marginBottom: 12 }}>
          {instructions.map((instr: Row) => {
            const key=`${instr.id}:${instr.version}:${instr.revision}`;
            const ack = getAckState(key);
            const instrLine=lines.find(l=>l.id===instr.order_line_id);
            const instrItem=items.find(item=>item.id===instr.expected_item_id&&item.order_line_id===instrLine?.id);
            const instrGroup=instr.service_group_id??instrLine?.options?.service_group_id;
            const confirmed=specs.error?[]:confirmedInstructionSpecs(specs.data?.specs,orderId,{...instr,service_group_id:instrGroup});
            const diff=instr.spec_diff_summary;
            const schedule=instr.proposed_scope_delta?.schedule;
            const procedures:Row[]=Array.isArray(instr.proposed_scope_delta?.fulfillment_checks)
              ? instr.proposed_scope_delta.fulfillment_checks : [];
            const dateText=(value:string)=>new Date(value).toLocaleString(locale,{dateStyle:"medium",timeStyle:"short"});
            const riskText=locale==="zh-CN"?instr.risk_summary_zh??instr.risk_summary_en:instr.risk_summary_en??instr.risk_summary_zh;
            const highRisk=instr.high_risk_flags?.length>0 || instr.fee_delta_cents!==0 ||
              ["paid_scope_change","benchmark_change","spec_correction"].includes(instr.category) ||
              instr.retest_required || instr.post_publish_revision_required || instr.destructive_test_risk || instr.objective_measurement_only;
            const needsTranslation=highRisk && !instr.customer_assessment_translation_confirmed_at &&
              (["pending","ai_draft","manual_required","failed"].includes(instr.customer_assessment_translation_status) ||
                (instr.customer_assessment_locale==="zh-CN" && (!instr.customer_assessment_translation_status || instr.customer_assessment_translation_status==="none")));
            const attachedSpec=confirmed.find(s=>s.id===instr.measurement_spec_version_id);
            const adjustments: [string,Row][]=[
              [copy("Unit","单位"),diff?.unit_changed],[copy("Measurement basis","测量口径"),diff?.basis_changed],
              [copy("Evaluation","判定模式"),diff?.evaluation_mode_changed],
            ];
            const checkout=checkoutInfo?.key===key&&checkoutInfo?.charge===instr.supplemental_charge_item_id?checkoutInfo:null;
            const appliedFlag = Boolean(instr.applied_at) || instr.status === "applied";
            return (
              <div key={key} id={"instruction-"+instr.id} className="card" style={{ padding: 12, scrollMarginTop: 88 }}>
                <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span className="code">{String(instr.public_no)}</span>
                    <Tag tone={instr.status === "approved" || appliedFlag ? "green" : instr.status === "rejected" || instr.status === "cancelled" ? "gray" : "blue"}>
                      {label(instr.status)}
                    </Tag>
                    {instr.status === "approved" && !appliedFlag && (
                      <Tag tone="blue">{copy("Approved · Pending Task Binding (Not Applied Yet)","已批准，待关联任务（尚未执行）")}</Tag>
                    )}
                    {appliedFlag && <Tag tone="green">{copy("Applied to Warehouse Tasks","已应用至仓库任务")}</Tag>}
                    <Tag tone="gray">{label(instr.category)}</Tag>
                    <Tag tone="gray">{copy("Stage: ","阶段：")}{label(instr.execution_stage_at_assessment)}</Tag>
                  </div>
                  <span className="small muted">
                    v{String(instr.version)} · r{String(instr.revision)}
                  </span>
                </div>

                <p style={{ marginTop: 8 }}>{String(instr.original_text)}</p>
                <p className="small muted">
                  {copy("Target: ","范围：")}<strong>{label(instr.target_scope_type)}</strong>
                  {instrLine&&" · "+lineLabel(instrLine)}
                  {instrItem&&" · "+itemLabel(instrItem)}
                  {instr.target_module_code&&" · "+instr.target_module_code}
                  {instr.target_sku_ref ? ` · SKU: ${String(instr.target_sku_ref)}` : ""}
                  {" · "}{copy("Translation","翻译")} ({String(instr.staff_translation_locale ?? "zh-CN")}):{" "}
                  <strong>{label(instr.staff_translation_status)}</strong>
                </p>

                {diff?.next_version_no!=null&&<div className="small" style={{overflowWrap:"anywhere"}}>
                  <strong>{copy("Measurement chart","尺码表")} · {attachedSpec?.title??diff.spec_code??""}{" "}
                    {diff.previous_version_no!=null&&"v"+diff.previous_version_no+" → "}v{diff.next_version_no}</strong>
                  {adjustments.map(([name,change])=>change&&<p key={name}>{name}：{label(change.from)} → {label(change.to)}</p>)}
                  {Array.isArray(diff.changed_points)&&diff.changed_points.length>0&&<ul>
                    {diff.changed_points.map((point:Row,index:number)=><li key={index}>
                      {point.change&&label(point.change)+" · "}{pointText(point.previous)} → {pointText(point.next)}
                    </li>)}
                  </ul>}
                </div>}

                {(procedures.length>0 || schedule || instr.executable_assessment) && (
                  <div className="small" style={{overflowWrap:"anywhere"}}>
                    <strong>{copy("Assessment details","评估明细")}</strong>
                    {instr.executable_assessment && <p>{label(instr.executable_assessment)}
                      {instr.responsibility_party && " · "+label(instr.responsibility_party)}
                      {instr.retest_required && " · "+label("retest_attempt_required")}</p>}
                    {instr.status!=="awaiting_acceptance" && <p>
                      {copy("Fee adjustment: ","费用变更：")}{(Number(instr.fee_delta_cents)/100).toFixed(2)} USD
                      {instr.sla_impact_business_days!==0 && " · "+instr.sla_impact_business_days+copy(" business day(s)"," 个工作日")}
                    </p>}
                    {riskText && <p>{copy("Risk: ","风险：")}{riskText}</p>}
                    {procedures.length>0 && <ul>{procedures.map(({module_code,check})=>check && <li key={module_code}>
                      <strong>{copy(check.label_en,check.label_zh)}</strong> · {copy(check.method_en,check.method_zh)}
                      {" · "}{check.result_type==="measurement"?copy("Measurement","实测")+" ("+(check.unit==="count"?copy("count","个数"):check.unit)+")":copy("Observation","文字观察")}
                      {" · "}{check.requires_photo?copy("Photo required","须附照片"):copy("No photo required","无需照片")}
                    </li>)}</ul>}
                    {schedule?.target_count>0 && <p>{copy("Affected tasks: ","涉及任务数：")}{schedule.target_count}</p>}
                    {schedule && schedule.business_days!==0 && <p>{copy("Order deadline: ","整单交期：")}
                      {schedule.current_due_at && dateText(schedule.current_due_at)+" → "}
                      {schedule.proposed_due_at?dateText(schedule.proposed_due_at):copy("To be set when scheduled","排期后确定")}</p>}
                  </div>
                )}

                {instr.ticket_id && (
                  <p className="small muted">
                    {copy("Linked case: ","关联工单：")}
                    <Link className="code" href={`/support/cases/${String(instr.ticket_id)}`}>
                      {instr.ticket_public_no??copy("View case","查看工单")}
                    </Link>
                  </p>
                )}

                {appliedFlag && Array.isArray(instr.task_bindings) && instr.task_bindings.length > 0 && (
                  <div className="card" style={{ padding: 8, marginTop: 8 }}>
                    <strong className="small">
                      {copy("Bound warehouse tasks","已关联仓库任务")} ({instr.task_bindings.length})
                    </strong>
                    <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                      {(instr.task_bindings as Array<Record<string, unknown>>).map((tb,index) => (
                        <div key={String(tb.id)} className="small muted code">
                          {tb.item_code ? String(tb.item_code) : copy("Task ","任务 ")+(index+1)} ·{" "}
                          {label(tb.binding_mode)} · {copy("Task version","任务版本")} {String(tb.task_revision_before)} →{" "}
                          {String(tb.task_revision_after)}
                          {tb.binding_mode === "post_publish_revision_pending"
                            ? copy(" · Pending post-publication revision"," · 待发布后修订")
                            : tb.acknowledged_at
                              ? copy(" · Inspector acknowledged"," · 质检员已确认")
                              : copy(" · Ready for warehouse execution"," · 待仓库执行")}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {instr.status === "clarification" && (
                  <div className="card" style={{ padding: 10, marginTop: 8 }}>
                    <strong>{copy("Clarification Requested by Support","客服请您补充说明")}</strong>
                    <p className="small">{String((locale==="zh-CN"?instr.clarification_prompt_zh:instr.clarification_prompt_en)??instr.clarification_prompt_en??instr.clarification_prompt_zh??"")}</p>
                    {Array.isArray(instr.clarification_reasons) && instr.clarification_reasons.length > 0 && (
                      <p className="small muted">{copy("Reasons: ","原因：")}{instr.clarification_reasons.map((r:string)=>Object.hasOwn(LABELS,r)?label(r):r).join(", ")}</p>
                    )}
                    <label>
                      {copy("Your Clarification Response","补充说明")}
                      <textarea
                        rows={2} minLength={2} maxLength={2000}
                        value={clarifyMap[key] ?? ""}
                        onChange={(e) => setClarifyMap((p) => ({ ...p, [key]: e.target.value }))}
                      />
                    </label>
                    {specs.error&&<><ErrorBlock error={specs.error}/><button type="button" onClick={specs.reload}>{copy("Retry specifications","重新读取规格")}</button></>}
                    {confirmed.length>0&&<label>{copy("Attach a confirmed specification for this order (optional)","附上本单已确认的规格（选填）")}
                      <select value={specMap[key]??""} onChange={e=>setSpecMap(prev=>({...prev,[key]:e.target.value}))}>
                        <option value="">{copy("Reply without replacing the current specification","只回复，不替换当前规格")}</option>
                        {confirmed.map(spec=><option key={spec.id} value={spec.id}>{spec.spec_code} v{spec.version_no} · {spec.title}</option>)}
                      </select>
                    </label>}
                    {chartEditor(instrGroup,instrLine?lineLabel(instrLine):label(instr.target_scope_type))}
                    <div className="actions" style={{ marginTop: 6 }}>
                      <Action
                        key={JSON.stringify([key,specMap[key],clarifyMap[key]])}
                        primary idempotent
                        disabled={listLoad.refreshing||!clarifyMap[key]?.trim()||clarifyMap[key].trim().length<2||!!specMap[key]&&specs.refreshing}
                        run={async attempt => {
                          if(specMap[key]&&!confirmed.some(spec=>spec.id===specMap[key]))
                            throw new Error(copy("Reload the confirmed specification before submitting.","请刷新已确认的规格后重新提交。"));
                          await request(`/me/instructions/${String(instr.id)}/clarify`, "POST", {
                            ...(specMap[key]?{measurement_spec_version_id:specMap[key]}:{}),
                            expected_revision: Number(instr.revision),
                            response_text: clarifyMap[key] ?? "",
                          },attempt);
                          setNotice(copy("Clarification submitted for re-assessment.","补充说明已提交，等待重新评估。"));
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        {copy("Submit Clarification","提交补充说明")}
                      </Action>
                    </div>
                  </div>
                )}

                {instr.status === "awaiting_acceptance" && (
                  <div className="card" style={{ padding: 10, marginTop: 8 }}>
                    <strong>{copy("Scope & Cost Assessment Awaiting Your Authorization","范围和费用评估待您确认")}</strong>
                    <p className="small" style={{ marginTop: 4 }}>
                      {String((locale==="zh-CN"?instr.assessment_note_zh:instr.assessment_note_en)??instr.assessment_note_en??instr.assessment_note_zh??"")}
                    </p>
                    {instr.customer_assessment_translation && (
                      <p className="small muted" style={{ marginTop: 4 }}>
                        [{String(instr.customer_assessment_locale ?? "zh-CN")} ·{" "}
                        {label(instr.customer_assessment_translation_status)}]{" "}
                        {String(instr.customer_assessment_translation)}
                      </p>
                    )}
                    <p className="small muted">
                      {copy("Fee change: ","费用变更：")}
                      <strong>
                        {Number(instr.fee_delta_cents ?? 0) === 0
                          ? "$0.00 USD"
                          : `${Number(instr.fee_delta_cents) > 0 ? "+" : "-"}$${(Math.abs(Number(instr.fee_delta_cents)) / 100).toFixed(2)} USD`}
                      </strong>
                      {Number(instr.sla_impact_business_days ?? 0) !== 0
                        ? copy(` · Time impact: ${Number(instr.sla_impact_business_days)} business day(s)`,` · 时限变更：${Number(instr.sla_impact_business_days)} 个工作日`)
                        : ""}
                    </p>

                    {instr.quote_expires_at && <p className="small">{copy("Offer expires: ","报价有效期至：")}{dateText(instr.quote_expires_at)}</p>}
                    {needsTranslation && <p role="status">{copy("A translation is pending review. Check back before accepting.","译文待复核，请等待确认后再授权。")}</p>}
                    {instr.assessment_quote_expired?<p role="status">
                      {copy("This assessment expired. Ask support to reissue it or decline the offer below.","本次评估已过期，请联系此工单的客服重新评估，或在下方拒绝本次方案。")}
                    </p>:<div style={{ display: "grid", gap: 4, marginTop: 6 }}>
                      <label className="row" style={{ gap: 6 }}>
                        <input
                          type="checkbox"
                          checked={ack.highRisk}
                          onChange={(e) => updateAck(key, { highRisk: e.target.checked })}
                        />
                        <span className="small">
                          {copy("I review and accept the scope impact, SLA adjustment, and commercial fee change.","我已核对并接受范围、时限及费用变更。")}
                        </span>
                      </label>
                      {Boolean(instr.destructive_test_risk) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.destructive}
                            onChange={(e) => updateAck(key, { destructive: e.target.checked })}
                          />
                          <span className="small">{copy("I explicitly authorize destructive sample testing risk.","我明确授权破坏性测试并接受样品受损风险。")}</span>
                        </label>
                      )}
                      {Boolean(instr.objective_measurement_only) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.objective}
                            onChange={(e) => updateAck(key, { objective: e.target.checked })}
                          />
                          <span className="small">
                            {copy("I understand this records objective measurements only without a tolerance pass/fail verdict.","我理解本次仅记录客观实测值，不判定公差合格与否。")}
                          </span>
                        </label>
                      )}
                      {Boolean(instr.post_publish_revision_required) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.postPublish}
                            onChange={(e) => updateAck(key, { postPublish: e.target.checked })}
                          />
                          <span className="small">
                            {copy("I understand the report was published and changes proceed via controlled post-publish revision (§91.6).","我理解报告已发布，改动将走受控修订流程（§91.6）。")}
                          </span>
                        </label>
                      )}
                    </div>}

                    <div className="actions" style={{ marginTop: 8, flexWrap: "wrap", gap: 8 }}>
                      {!instr.assessment_quote_expired&&<Action
                        idempotent key={JSON.stringify([key,ack.highRisk,ack.destructive,ack.objective,ack.postPublish])}
                        disabled={listLoad.refreshing || needsTranslation || !ack.highRisk ||
                          (instr.destructive_test_risk&&!ack.destructive) || (instr.objective_measurement_only&&!ack.objective) ||
                          (instr.post_publish_revision_required&&!ack.postPublish)}
                        primary
                        run={async (attempt) => {
                          await request(`/me/instructions/${String(instr.id)}/authorize`, "POST", {
                            decision: "accept",
                            expected_version: Number(instr.version),
                            confirm_high_risk: ack.highRisk,
                            confirm_destructive: ack.destructive,
                            confirm_objective_only: ack.objective,
                            confirm_post_publish_revision: ack.postPublish,
                          },attempt).catch(error=>{
                            if(error instanceof RequestError && error.code==="INSTRUCTION_VERSION_STALE") {
                              listLoad.reload();
                              throw new Error(copy(
                                "The schedule or task changed, or another accepted change is still pending. Check the linked case and request an updated offer before trying again.",
                                "任务或交期已更新，或先前确认的变更尚待应用。请通过关联工单申请重新评估，再确认最新报价。",
                              ));
                            }
                            throw error;
                          });
                          setNotice(copy("Authorization saved.","授权已记录。"));
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        {Number(instr.fee_delta_cents ?? 0) > 0
                          ? copy("Authorize & Create Supplemental Charge","授权并生成差价账单")
                          : copy("Authorize Instruction","授权本次质检要求")}
                      </Action>}

                      <select
                        value={ack.exitAction}
                        onChange={(e) =>
                          updateAck(key, {
                            exitAction: e.target.value as ReturnType<typeof getAckState>["exitAction"],
                          })
                        }
                      >
                        <option value="keep_original_scope">{copy("Decline & Keep Original Approved Scope","拒绝变更并保留原范围")}</option>
                        <option value="cancel_affected_scope">{copy("Decline & Cancel Affected Scope","拒绝并申请取消相关范围")}</option>
                        <option value="request_return_exit">{copy("Decline & Request Pre-Report Return/Exit","拒绝并申请出报告前退回或退出")}</option>
                        <option value="withdraw_request">{copy("Withdraw Request","撤回请求")}</option>
                      </select>

                      <Action
                        idempotent key={JSON.stringify([key,ack.exitAction,ack.declineReason,locale])}
                        disabled={listLoad.refreshing}
                        run={async (attempt) => {
                          await request(`/me/instructions/${String(instr.id)}/authorize`, "POST", {
                            decision: "decline",
                            expected_version: Number(instr.version),
                            exit_action: ack.exitAction,
                            decline_reason: ack.declineReason || copy("Customer declined scope assessment","客户拒绝本次范围评估"),
                          },attempt);
                          setNotice(copy("Instruction declined and original scope/exit option recorded.","已拒绝本次评估，已记录保留原范围或退出的选择。"));
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        {copy("Decline Assessment","拒绝本次评估")}
                      </Action>
                    </div>
                  </div>
                )}

                {instr.status==="awaiting_payment"&&<div className="actions" style={{marginTop:8}}>
                  {instructionChargeIsOpen(instr)?<>
                    <Action primary disabled={listLoad.refreshing} run={async()=>{
                      setCheckoutInfo(null);
                      try {
                        const result=await request(`/charges/${instr.supplemental_charge_item_id}/checkout`,"POST",{
                          quote_revision:instr.charge_quote_revision,
                        });
                        if(result.state==="requires_payment"&&result.checkout_url)
                          setCheckoutInfo({key,charge:instr.supplemental_charge_item_id,url:result.checkout_url});
                        else setNotice(copy("Checkout status updated. Check this instruction for payment confirmation.","收银台状态已更新，请在本条要求中核对最终收款结果。"));
                      } finally {listLoad.reload();onChanged?.();}
                    }}>{copy("Pay Supplemental Charge","支付差价")} (${(Number(instr.charge_amount_cents)/100).toFixed(2)} USD)</Action>
                    {checkout?.url&&!listLoad.refreshing&&<a className="button primary sm" href={checkout.url}>{copy("Proceed to Stripe Checkout →","前往 Stripe 收银台 →")}</a>}
                  </>:<p role="status">{instr.charge_payment_state==="processing"?copy("Payment is being verified. Do not pay again.","正在核实收款，请勿重复支付。"):
                    instr.charge_payment_state==="settled"?copy("Charge settled. Awaiting instruction review.","费用已结清，等待审核本次要求。"):
                    instr.charge_payment_state==="expired"?copy("The quote has expired. Ask support to review the linked case.","此报价已过期，请通过关联工单联系客服复核。"):
                    copy("The current quote could not be verified. Check with support before paying.","无法确认当前报价，付款前请先联系客服。")}</p>}
                </div>}

                {!(instr.status==="awaiting_payment"&&!["open","expired"].includes(instr.charge_payment_state))&&
                  ["requested", "clarification", "assessed", "awaiting_acceptance", "awaiting_payment"].includes(
                  String(instr.status),
                ) && (
                  <div className="actions" style={{ marginTop: 8 }}>
                    <Action
                      idempotent disabled={listLoad.refreshing}
                      run={async (attempt) => {
                        await request(`/me/instructions/${String(instr.id)}/cancel`, "POST", {
                          expected_revision: Number(instr.revision),
                        },attempt);
                        setNotice(copy("Instruction request cancelled.","本次质检要求已取消。"));
                        listLoad.reload();
                        onChanged?.();
                      }}
                    >
                      {copy("Cancel Request","取消请求")}
                    </Action>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <details className="card">
        <summary>{copy("Send an instruction or request a specification change","提交质检要求或申请修改规格")}</summary>
        <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
          <div className="grid2">
            <label>
              {copy("Instruction category","要求类别")}
              <select value={category} onChange={e=>setCategory(e.target.value)}>
                {Object.keys(CATEGORY_LABELS).map(k=><option key={k} value={k}>{label(k)}</option>)}
              </select>
            </label>
            <label>
              {copy("Target scope","适用范围")}
              <select value={targetScope} onChange={e=>{setTargetScope(e.target.value);changeLine("");}}>
                {Object.keys(SCOPE_LABELS).map(k=><option key={k} value={k}
                  disabled={k!=="order"&&!linesForInstruction(lines,items,k).length}>{label(k)}</option>)}
              </select>
            </label>
          </div>
          {targetScope!=="order"&&<label>
            {targetScope==="service_group"?copy("Choose a service group","选择服务组"):copy("Choose an order line","选择订单行")}
            <select required value={selectedLine} onChange={e=>changeLine(e.target.value)}>
              <option value="">{copy("Select…","请选择…")}</option>
              {eligibleLines.map(l=><option key={l.id} value={l.id}>{lineLabel(l)}</option>)}
            </select>
          </label>}
          {line&&targetScope==="expected_item"&&<label>
            {copy("Choose an item or position","选择实物或样品位置")}
            <select required value={selectedItem} onChange={e=>{setSelectedItem(e.target.value);setTargetSkuRef("");setSpecVersionId("");}}>
              <option value="">{copy("Select…","请选择…")}</option>
              {eligibleItems.map(item=><option key={item.id} value={item.id}>{itemLabel(item)}</option>)}
            </select>
          </label>}
          {line&&targetScope==="module"&&<label>
            {copy("Choose a purchased module","选择已购买的质检模块")}
            <select required value={selectedModule} onChange={e=>{setSelectedModule(e.target.value);setTargetSkuRef("");setSpecVersionId("");}}>
              <option value="">{copy("Select…","请选择…")}</option>
              {instructionModules(line.attributes).map(code=><option key={code} value={code}>{code}</option>)}
            </select>
          </label>}
          {skuRefs.length>0&&targetScope!=="expected_item"&&<label>
            {copy("Limit to a SKU (optional)","限定 SKU（可选）")}
            <select value={targetSkuRef} onChange={e=>{setTargetSkuRef(e.target.value);setSpecVersionId("");}}>
              <option value="">{copy("All SKUs in this scope","此范围内的所有 SKU")}</option>
              {skuRefs.map(sku=><option key={sku} value={sku}>{sku}</option>)}
            </select>
          </label>}
          {target&&<>
            {specs.error&&<><ErrorBlock error={specs.error}/><button type="button" onClick={specs.reload}>{copy("Reload charts","重新读取尺码表")}</button></>}
            <label>{copy("Confirmed measurement chart (optional)","已确认尺码表（选填）")}
              <select value={specVersionId} onChange={e=>setSpecVersionId(e.target.value)}>
                <option value="">{copy("No chart change","不变更尺码表")}</option>
                {staleSpec&&<option value={specVersionId} disabled>{copy("Unavailable. Please choose again.","该版本不可用，请重新选择。")}</option>}
                {selectableSpecs.map(spec=><option key={spec.id} value={spec.id}>{spec.spec_code} v{spec.version_no} · {spec.title}</option>)}
              </select>
            </label>
            {targetScope==="order"&&lines.some(l=>l.options?.service_group_id)&&
              <p className="small muted">{copy("To attach a service group's chart, choose that group or one of its items.",
                "如需附上服务组的尺码表，请选择该服务组或组内具体实物。")}</p>}
            {chartEditor(groupId,line?lineLabel(line):label(targetScope))}
          </>}

          <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={objectiveOnly} onChange={(e) => setObjectiveOnly(e.target.checked)} />
              <span className="small">{copy("Record actual measurements only (no tolerance verdict)","仅记录实测值，不判定公差合格与否")}</span>
            </label>
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={destructiveRisk} onChange={(e) => setDestructiveRisk(e.target.checked)} />
              <span className="small">{copy("Includes potentially destructive testing","涉及可能损坏样品的测试")}</span>
            </label>
          </div>

          <label>
            {copy("Instruction details (English or Chinese)","质检要求详情（中文或英文）")}
            <textarea
              rows={3}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              minLength={2}
              maxLength={2000}
              placeholder={copy("Describe specific measurement points, label checks or changes…","请说明测量点位、标签核对事项或范围变更…")}
            />
          </label>

          <div className="actions">
            <Action
              key={JSON.stringify([body,category,target,specVersionId,objectiveOnly,destructiveRisk])}
              primary idempotent
              disabled={!target||staleSpec||body.trim().length<2||listLoad.refreshing||!!specVersionId&&specs.refreshing}
              run={async attempt => {
                if(!target||staleSpec) throw new Error(copy("Please reselect a current target and chart.","请重新选择有效范围及尺码表。"));
                await request(`/orders/${orderId}/inspection-instructions`, "POST", {
                  body,category,...target,
                  ...(specVersionId ? { measurement_spec_version_id: specVersionId } : {}),
                  objective_measurement_only: objectiveOnly,
                  destructive_test_risk: destructiveRisk,
                },attempt);
                setBody("");
                setTargetScope("order");changeLine("");setCategory("general_note");
                setObjectiveOnly(false);setDestructiveRisk(false);
                setNotice(copy("Instruction submitted for review.","质检要求已提交，等待审核。"));
                listLoad.reload();
                onChanged?.();
              }}
            >
              {copy("Submit instruction","提交质检要求")}
            </Action>
          </div>
        </div>
      </details>
    </Panel>
  );
}
