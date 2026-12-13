"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale } from "./i18n-client";
import { confirmedInstructionSpecs, instructionChargeIsOpen } from "./order-action-targets";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";

const CATEGORY_LABELS: Record<string, string> = {
  general_note: "General inspection note (No cost/scope change)",
  material_supplement: "Additional reference / size chart / attachments",
  spec_correction: "Specification / tolerance correction",
  paid_scope_change: "Paid scope / quantity / module change",
  benchmark_change: "Golden sample / comparison benchmark change",
  platform_correction: "Platform correction / post-publish review",
};

export function CustomerOrderInstructionsPanel({
  orderId,
  orderState,
  onChanged,
}: {
  orderId: string;
  orderState: string;
  onChanged?: () => void;
}) {
  const {locale}=useLocale();
  const copy=(en:string,zh:string)=>locale==="zh-CN"?zh:en;
  const listLoad = useLoad(`/orders/${orderId}/inspection-instructions`);
  const [category, setCategory] = useState("general_note");
  const [targetScope, setTargetScope] = useState("order");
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
  const needsSpec=instructions.some(i=>i.status==="clarification");
  const specs=useLoad(needsSpec?`/me/size-charts?order_id=${orderId}&status=confirmed`:null);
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
            const confirmed=specs.error?[]:confirmedInstructionSpecs(specs.data?.specs,orderId,instr);
            const checkout=checkoutInfo?.key===key&&checkoutInfo?.charge===instr.supplemental_charge_item_id?checkoutInfo:null;
            const appliedFlag = Boolean(instr.applied_at) || instr.status === "applied";
            return (
              <div key={key} id={"instruction-"+instr.id} className="card" style={{ padding: 12, scrollMarginTop: 88 }}>
                <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span className="code">{String(instr.public_no)}</span>
                    <Tag tone={instr.status === "approved" || appliedFlag ? "green" : instr.status === "rejected" || instr.status === "cancelled" ? "gray" : "blue"}>
                      {String(instr.status)}
                    </Tag>
                    {instr.status === "approved" && !appliedFlag && (
                      <Tag tone="blue">{copy("Approved · Pending Task Binding (Not Applied Yet)","已批准，待关联任务（尚未执行）")}</Tag>
                    )}
                    {appliedFlag && <Tag tone="green">{copy("Applied to Warehouse Tasks","已应用至仓库任务")}</Tag>}
                    <Tag tone="gray">{CATEGORY_LABELS[String(instr.category)] ?? String(instr.category)}</Tag>
                    <Tag tone="gray">Stage: {String(instr.execution_stage_at_assessment)}</Tag>
                  </div>
                  <span className="small muted">
                    v{String(instr.version)} · r{String(instr.revision)}
                  </span>
                </div>

                <p style={{ marginTop: 8 }}>{String(instr.original_text)}</p>
                <p className="small muted">
                  Target: <strong>{String(instr.target_scope_type)}</strong>
                  {instr.target_sku_ref ? ` · SKU: ${String(instr.target_sku_ref)}` : ""}
                  {" · "}Translation ({String(instr.staff_translation_locale ?? "zh-CN")}):{" "}
                  <strong>{String(instr.staff_translation_status)}</strong>
                </p>

                {instr.ticket_id && (
                  <p className="small muted">
                    Linked Case:{" "}
                    <Link className="code" href={`/support/cases/${String(instr.ticket_id)}`}>
                      {String(instr.ticket_public_no ?? instr.ticket_id)}
                    </Link>
                  </p>
                )}

                {appliedFlag && Array.isArray(instr.task_bindings) && instr.task_bindings.length > 0 && (
                  <div className="card" style={{ padding: 8, marginTop: 8 }}>
                    <strong className="small">
                      Bound Warehouse Tasks ({instr.task_bindings.length})
                    </strong>
                    <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                      {(instr.task_bindings as Array<Record<string, unknown>>).map((tb) => (
                        <div key={String(tb.id)} className="small muted code">
                          {tb.item_code ? String(tb.item_code) : String(tb.task_id).slice(0, 8)} ·{" "}
                          {String(tb.binding_mode)} · task rev {String(tb.task_revision_before)} →{" "}
                          {String(tb.task_revision_after)}
                          {tb.binding_mode === "post_publish_revision_pending"
                            ? " · Pending Post-Publish Revision"
                            : tb.acknowledged_at
                              ? " · Inspector Acknowledged"
                              : " · Ready for Warehouse Execution"}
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
                      <p className="small muted">Reasons: {instr.clarification_reasons.join(", ")}</p>
                    )}
                    <label>
                      {copy("Your Clarification Response","补充说明")}
                      <textarea
                        rows={2}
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
                    <div className="actions" style={{ marginTop: 6 }}>
                      <Action
                        primary
                        disabled={listLoad.refreshing}
                        run={async () => {
                          if(specMap[key]&&!confirmed.some(spec=>spec.id===specMap[key]))
                            throw new Error(copy("Reload the confirmed specification before submitting.","请刷新已确认的规格后重新提交。"));
                          await request(`/me/instructions/${String(instr.id)}/clarify`, "POST", {
                            ...(specMap[key]?{measurement_spec_version_id:specMap[key]}:{}),
                            expected_revision: Number(instr.revision),
                            response_text: clarifyMap[key] ?? "",
                          });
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
                      {String(instr.assessment_note_en ?? "")}
                    </p>
                    {instr.customer_assessment_translation && (
                      <p className="small muted" style={{ marginTop: 4 }}>
                        [{String(instr.customer_assessment_locale ?? "zh-CN")} ·{" "}
                        {String(instr.customer_assessment_translation_status ?? "")}]{" "}
                        {String(instr.customer_assessment_translation)}
                      </p>
                    )}
                    <p className="small muted">
                      Fee Delta:{" "}
                      <strong>
                        {Number(instr.fee_delta_cents ?? 0) === 0
                          ? "$0.00 USD"
                          : `${Number(instr.fee_delta_cents) > 0 ? "+" : "-"}$${(Math.abs(Number(instr.fee_delta_cents)) / 100).toFixed(2)} USD`}
                      </strong>
                      {Number(instr.sla_impact_business_days ?? 0) !== 0
                        ? ` · SLA Impact: ${Number(instr.sla_impact_business_days)} business day(s)`
                        : ""}
                    </p>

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
                        disabled={listLoad.refreshing}
                        primary
                        run={async () => {
                          await request(`/me/instructions/${String(instr.id)}/authorize`, "POST", {
                            decision: "accept",
                            expected_version: Number(instr.version),
                            confirm_high_risk: ack.highRisk,
                            confirm_destructive: ack.destructive,
                            confirm_objective_only: ack.objective,
                            confirm_post_publish_revision: ack.postPublish,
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
                        disabled={listLoad.refreshing}
                        run={async () => {
                          await request(`/me/instructions/${String(instr.id)}/authorize`, "POST", {
                            decision: "decline",
                            expected_version: Number(instr.version),
                            exit_action: ack.exitAction,
                            decline_reason: ack.declineReason || "Customer declined scope assessment",
                          });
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

                {!(instr.status==="awaiting_payment"&&["processing","settled"].includes(instr.charge_payment_state))&&
                  ["requested", "clarification", "assessed", "awaiting_acceptance", "awaiting_payment"].includes(
                  String(instr.status),
                ) && (
                  <div className="actions" style={{ marginTop: 8 }}>
                    <Action
                      run={async () => {
                        await request(`/me/instructions/${String(instr.id)}/cancel`, "POST", {
                          expected_revision: Number(instr.revision),
                        });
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
        <summary>Send structured instruction or specification change request</summary>
        <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
          <label>
            Instruction Category
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              {Object.entries(CATEGORY_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </select>
          </label>

          <label>
            Target Scope
            <select value={targetScope} onChange={(e) => setTargetScope(e.target.value)}>
              <option value="order">Whole Order</option>
              <option value="order_line">Specific Order Line / SKU</option>
              <option value="service_group">Specific Service Group</option>
              <option value="expected_item">Specific Physical Item / Position</option>
              <option value="comparison_group">Comparison Group / Benchmark</option>
              <option value="module">Specific Module</option>
            </select>
          </label>

          <div className="grid2">
            <label>
              Target SKU / Style Reference (Optional)
              <input value={targetSkuRef} onChange={(e) => setTargetSkuRef(e.target.value)} maxLength={120} />
            </label>
            <label>
              Confirmed Measurement Spec Version ID (Optional UUID)
              <input value={specVersionId} onChange={(e) => setSpecVersionId(e.target.value)} />
            </label>
          </div>

          <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={objectiveOnly} onChange={(e) => setObjectiveOnly(e.target.checked)} />
              <span className="small">Objective measurement recording only (no tolerance pass/fail)</span>
            </label>
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={destructiveRisk} onChange={(e) => setDestructiveRisk(e.target.checked)} />
              <span className="small">Involves potentially destructive testing</span>
            </label>
          </div>

          <label>
            Instruction Details (English or 中文)
            <textarea
              rows={3}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              minLength={2}
              maxLength={2000}
              placeholder="Describe exact POMs, zipper/label checks, or scope changes…"
            />
          </label>

          <div className="actions">
            <Action
              primary
              run={async () => {
                await request(`/orders/${orderId}/inspection-instructions`, "POST", {
                  body,
                  category,
                  target_scope_type: targetScope,
                  ...(targetSkuRef.trim() ? { target_sku_ref: targetSkuRef.trim() } : {}),
                  ...(specVersionId.trim() ? { measurement_spec_version_id: specVersionId.trim() } : {}),
                  objective_measurement_only: objectiveOnly,
                  destructive_test_risk: destructiveRisk,
                });
                setBody("");
                setTargetSkuRef("");
                setSpecVersionId("");
                setNotice("Instruction request submitted.");
                listLoad.reload();
                onChanged?.();
              }}
            >
              Submit Structured Instruction
            </Action>
          </div>
        </div>
      </details>
    </Panel>
  );
}
