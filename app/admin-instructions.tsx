"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";

const blankProcedure = {
  label_en: "", label_zh: "", method_en: "", method_zh: "",
  result_type: "observation", unit: "cm", requires_photo: true,
};

export function AdminInstructionsDesk({ actor: _actor }: { actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const listLoad = useLoad(`/staff/instructions${statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : ""}`);
  const detailLoad = useLoad(selectedId ? `/staff/instructions/${encodeURIComponent(selectedId)}` : null);

  const [trDirection, setTrDirection] = useState<"customer_to_staff" | "staff_to_customer">("customer_to_staff");
  const [manualTrText, setManualTrText] = useState("");
  const [clarifyReasons, setClarifyReasons] = useState("missing_tolerance");
  const [clarifyPromptEn, setClarifyPromptEn] = useState("");
  const [clarifyPromptZh, setClarifyPromptZh] = useState("");
  const [actionChoice, setActionChoice] = useState<"approve_now" | "send_for_customer_authorization" | "reject">(
    "send_for_customer_authorization",
  );
  const [executability, setExecutability] = useState("executable_as_is");
  const [responsibility, setResponsibility] = useState("customer_requested");
  const [feeDeltaDollars, setFeeDeltaDollars] = useState("0");
  const [slaDays, setSlaDays] = useState("0");
  const [assessNoteEn, setAssessNoteEn] = useState("");
  const [assessNoteZh, setAssessNoteZh] = useState("");
  const [feeWaiverApproved, setFeeWaiverApproved] = useState(false);
  const [feeWaiverReason, setFeeWaiverReason] = useState("");
  const [includeProcedure, setIncludeProcedure] = useState(false);
  const [procedure, setProcedure] = useState(blankProcedure);
  const [supersedeReason, setSupersedeReason] = useState("");
  const [applicationMode, setApplicationMode] = useState<
    "auto" | "in_place_task_update" | "retest_attempt_required" | "post_publish_revision_queue"
  >("auto");
  const [applyNote, setApplyNote] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setTrDirection("customer_to_staff");
    setManualTrText("");
    setClarifyReasons("missing_tolerance");
    setClarifyPromptEn("");
    setClarifyPromptZh("");
    setActionChoice("send_for_customer_authorization");
    setExecutability("executable_as_is");
    setResponsibility("customer_requested");
    setFeeDeltaDollars("0");
    setSlaDays("0");
    setAssessNoteEn("");
    setAssessNoteZh("");
    setFeeWaiverApproved(false);
    setFeeWaiverReason("");
    setIncludeProcedure(false);
    setProcedure(blankProcedure);
    setSupersedeReason("");
    setApplicationMode("auto");
    setApplyNote("");
  }, [selectedId]);

  const items: Row[] = Array.isArray(listLoad.data?.instructions) ? listLoad.data.instructions : [];
  const instr: Row | undefined = detailLoad.data?.instruction;
  const applyPreviewLoad = useLoad(
    instr && String(instr.status) === "approved"
      ? `/staff/instructions/${encodeURIComponent(String(instr.id))}/apply-preview`
      : null,
  );
  const versions: Row[] = Array.isArray(detailLoad.data?.versions) ? detailLoad.data.versions : [];
  const translations: Row[] = Array.isArray(detailLoad.data?.translations) ? detailLoad.data.translations : [];
  const taskBindings: Row[] = Array.isArray(detailLoad.data?.task_bindings) ? detailLoad.data.task_bindings : [];
  const previewTasks: Row[] = Array.isArray(applyPreviewLoad.data?.target_tasks)
    ? applyPreviewLoad.data.target_tasks
    : [];
  const previewBlockers: string[] = Array.isArray(applyPreviewLoad.data?.blockers)
    ? applyPreviewLoad.data.blockers
    : [];
  const assessedChecks: Row[] = Array.isArray(instr?.proposed_scope_delta?.fulfillment_checks)
    ? instr.proposed_scope_delta.fulfillment_checks : [];
  const schedule = instr?.proposed_scope_delta?.schedule;
  const paymentHeld = instr?.status === "awaiting_payment" && !["open", "expired"].includes(instr.charge_payment_state);
  const procedureCode = "custom_" + String(instr?.id).replaceAll("-", "").slice(0, 18);
  const additional = includeProcedure && actionChoice !== "reject";
  const { unit, ...check } = procedure;
  const platform = responsibility === "platform_error" || instr?.category === "platform_correction";
  const invalidProcedure = additional && (
    ![check.label_en, check.label_zh, check.method_en, check.method_zh].every(value => value.trim()) ||
    actionChoice !== "send_for_customer_authorization" ||
    !["executable_as_is", "executable_with_fee"].includes(executability) ||
    Number(feeDeltaDollars)<0 || (platform && Number(feeDeltaDollars)>0) ||
    (Number(feeDeltaDollars)>0) !== (executability==="executable_with_fee")
  );
  const liveStage: string = detailLoad.data?.live_execution_stage ?? instr?.execution_stage_at_assessment ?? "pre_inspection";

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="page-head">
        <div>
          <h1>{copy("客户追加指令、双向翻译与范围授权台", "Customer Instructions, Bidirectional Translation & Scope Desk")}</h1>
          <p className="muted">
            {copy("统一管理追加要求与规格变更（TASK-209）：强制区分 ", "Manage post-order instructions and scope changes (TASK-209): enforces ")}
            <strong>{copy("已批准（approved）", "Approved (approved)")}</strong>
            {copy(" 与 ", " vs ")}
            <strong>{copy("已绑定任务应用（applied · TASK-209B）", "Task-Bound Applied (applied · TASK-209B)")}</strong>
            {copy("，保护高风险双向译文与发布后修订边界。", ", protecting high-risk translations and post-publish revision boundaries.")}
          </p>
        </div>
        <div className="actions">
          <Link className="button" href="/admin/tickets">
            {copy("← 返回工单队列", "← Back to Tickets")}
          </Link>
        </div>
      </div>

      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {listLoad.error && <ErrorBlock error={listLoad.error} />}
      {detailLoad.error && <ErrorBlock error={detailLoad.error} />}

      <div className="grid2">
        <Panel title={copy("追加指令队列", "Instructions Queue")}>
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">{copy("全部状态", "All statuses")}</option>
              <option value="requested">{copy("待评估 (requested)", "Requested")}</option>
              <option value="clarification">{copy("待客户澄清 (clarification)", "Clarification")}</option>
              <option value="awaiting_acceptance">{copy("待客户授权 (awaiting_acceptance)", "Awaiting acceptance")}</option>
              <option value="awaiting_payment">{copy("待补款 (awaiting_payment)", "Awaiting payment")}</option>
              <option value="approved">{copy("已批准待绑定任务 (approved)", "Approved (pending bind)")}</option>
              <option value="applied">{copy("已绑定任务应用 (applied)", "Applied")}</option>
              <option value="rejected">{copy("已拒绝 (rejected)", "Rejected")}</option>
              <option value="superseded">{copy("已替代 (superseded)", "Superseded")}</option>
            </select>
            <button type="button" onClick={listLoad.reload}>
              {copy("刷新", "Refresh")}
            </button>
          </div>

          <div style={{ display: "grid", gap: 8 }}>
            {items.map((row) => (
              <button
                key={String(row.id)}
                type="button"
                className="card"
                style={{
                  textAlign: "left",
                  padding: 10,
                  border: selectedId === row.id ? "2px solid var(--accent)" : undefined,
                }}
                onClick={() => {
                  setSelectedId(String(row.id));
                  setNotice(null);
                }}
              >
                <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                  <span className="code">{String(row.public_no)}</span>
                  <Tag tone={row.status === "approved" || row.status === "applied" ? "green" : "blue"}>
                    {String(row.status)}
                  </Tag>
                </div>
                <p className="small muted" style={{ marginTop: 4 }}>
                  {copy("订单", "Order")} {String(row.order_public_no)} · {String(row.category)} · v{String(row.version)}
                </p>
                <p className="small" style={{ marginTop: 4 }}>
                  {String(row.original_text).slice(0, 120)}
                </p>
              </button>
            ))}
            {items.length === 0 && <p className="muted small">{copy("暂无符合条件的追加指令。", "No matching instructions.")}</p>}
          </div>
        </Panel>

        <Panel title={instr ? copy(`指令详情 · ${String(instr.public_no)}`, `Instruction Detail · ${String(instr.public_no)}`) : copy("选择左侧指令查看详情", "Select an Instruction on the Left")}>
          {!instr ? (
            <p className="muted">{copy("请从左侧列表选择一条追加指令。", "Select an instruction from the list on the left.")}</p>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <Tag tone={instr.status === "approved" || instr.status === "applied" ? "green" : "blue"}>
                  {copy("状态", "Status")}: {String(instr.status)}
                </Tag>
                {instr.status === "approved" && !instr.applied_at && (
                  <Tag tone="blue">{copy("仅批准授权 · 尚未进入任务绑定 (applied=false)", "Approved only · not yet bound (applied=false)")}</Tag>
                )}
                <Tag tone="gray">{copy("执行阶段", "Stage")}: {liveStage}</Tag>
                <Tag tone="gray">{copy("订单", "Order")}: {String(instr.order_public_no)}</Tag>
              </div>

              <div className="card" style={{ padding: 10 }}>
                <strong>{copy(`客户原文 (${String(instr.original_locale)})`, `Customer Original (${String(instr.original_locale)})`)}</strong>
                <p style={{ marginTop: 4 }}>{String(instr.original_text)}</p>
                {instr.clarification_response && (
                  <p className="small" style={{ marginTop: 6 }}>
                    <strong>{copy("客户澄清补充：", "Customer Clarification: ")}</strong>
                    {String(instr.clarification_response)}
                  </p>
                )}
                <p className="small muted" style={{ marginTop: 6 }}>
                  {copy("员工中文译文状态：", "Staff translation status: ")}<strong>{String(instr.staff_translation_status)}</strong>
                  {instr.staff_translation_text ? ` — ${String(instr.staff_translation_text)}` : ""}
                </p>
                {assessedChecks.length > 0 && <ul>{assessedChecks.map(({module_code, check}) => check && (
                  <li key={module_code} style={{overflowWrap:"anywhere"}}>
                    <strong>{check.label_zh} / {check.label_en}</strong> · {check.method_zh} / {check.method_en}
                    {" · "}{check.result_type==="measurement"?`${copy("实测","Measure")} (${check.unit})`:copy("文字观察","Observation")}
                    {check.requires_photo?copy(" · 须附本项照片"," · Photo required"):copy(" · 无需照片"," · Photo optional")}
                  </li>
                ))}</ul>}
                {schedule && <p className="small">
                  {copy("已排目标任务：", "Target tasks: ")}{schedule.target_count} · {copy("费用变更：", "Fee delta: ")}{(Number(instr.fee_delta_cents)/100).toFixed(2)} USD ·{" "}
                  {copy("时限变更：", "SLA delta: ")}{copy(`${schedule.business_days} 个工作日`, `${schedule.business_days} business day(s)`)}
                  {schedule.proposed_due_at && <> · {copy("预计整单交期：", "Proposed due: ")}{new Date(schedule.proposed_due_at).toLocaleString(locale)}</>}
                </p>}
                {instr.customer_assessment_locale && (
                  <p className="small muted" style={{ marginTop: 4 }}>
                    {copy(`客户评估译文（${String(instr.customer_assessment_locale)}）：`, `Customer assessment translation (${String(instr.customer_assessment_locale)}): `)}
                    <strong>{String(instr.customer_assessment_translation_status)}</strong>
                    {instr.customer_assessment_translation ? ` — ${String(instr.customer_assessment_translation)}` : ""}
                  </p>
                )}
              </div>

              <details
                className="card"
                open={
                  instr.staff_translation_status === "manual_required" ||
                  ["pending", "ai_draft", "manual_required", "failed"].includes(
                    String(instr.customer_assessment_translation_status ?? ""),
                  )
                }
              >
                <summary>{copy("双向人工翻译与事实一致性校验（保留数值/单位/公差/编号）", "Bidirectional Manual Translation & Fact Guard (Preserves Numbers / Units / Tolerances / IDs)")}</summary>
                <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                  <label>
                    {copy("翻译方向", "Direction")}
                    <select
                      value={trDirection}
                      onChange={(e) => setTrDirection(e.target.value as typeof trDirection)}
                    >
                      <option value="customer_to_staff">{copy("客户原文 → 员工语言 (customer_to_staff)", "Customer → Staff (customer_to_staff)")}</option>
                      <option value="staff_to_customer">{copy("评估/澄清说明 → 客户语言 (staff_to_customer)", "Staff Assessment → Customer (staff_to_customer)")}</option>
                    </select>
                  </label>
                  <textarea
                    rows={2}
                    value={manualTrText}
                    onChange={(e) => setManualTrText(e.target.value)}
                    placeholder={copy("输入准确译文（保留所有数值、单位、公差与业务编号）", "Enter accurate translation preserving all numbers, units, tolerances, and IDs")}
                  />
                  <div className="actions">
                    <Action
                      primary
                      run={async () => {
                        await request(`/staff/instructions/${String(instr.id)}/translations`, "POST", {
                          direction: trDirection,
                          translated_text: manualTrText,
                          confirm_translation: true,
                        });
                        setNotice(copy("译文已通过事实保护校验并确认。", "Translation verified by fact guard and confirmed."));
                        detailLoad.reload();
                      }}
                    >
                      {copy("校验并确认译文", "Verify & Confirm Translation")}
                    </Action>
                  </div>
                </div>
              </details>

              {["requested", "assessed", "clarification"].includes(String(instr.status)) && (
                <details className="card">
                  <summary>{copy("发起歧义澄清 / 仅记录实测确认", "Request Clarification / Ambiguity Check")}</summary>
                  <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                    <input
                      value={clarifyReasons}
                      onChange={(e) => setClarifyReasons(e.target.value)}
                      placeholder={copy("原因码（逗号分隔），如 missing_tolerance,conflicting_spec", "Reason codes (comma-separated), e.g. missing_tolerance,conflicting_spec")}
                    />
                    <textarea
                      rows={2}
                      value={clarifyPromptEn}
                      onChange={(e) => setClarifyPromptEn(e.target.value)}
                      placeholder="English clarification prompt to customer"
                    />
                    <textarea
                      rows={2}
                      value={clarifyPromptZh}
                      onChange={(e) => setClarifyPromptZh(e.target.value)}
                      placeholder={copy("中文说明（可选）", "Chinese note (optional)")}
                    />
                    <Action
                      run={async () => {
                        await request(`/staff/instructions/${String(instr.id)}/clarification`, "POST", {
                          expected_revision: Number(instr.revision),
                          reasons: clarifyReasons
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                          prompt_en: clarifyPromptEn,
                          ...(clarifyPromptZh.trim() ? { prompt_zh: clarifyPromptZh.trim() } : {}),
                        });
                        setNotice(copy("已向客户发起歧义澄清。", "Clarification request sent to customer."));
                        detailLoad.reload();
                        listLoad.reload();
                      }}
                    >
                      {copy("发送澄清请求", "Send Clarification Request")}
                    </Action>
                  </div>
                </details>
              )}

              {["requested", "clarification", "assessed"].includes(String(instr.status)) && (
                <div className="card" style={{ padding: 10 }}>
                  <strong>{copy("范围、费用与可执行性评估", "Scope, Fee & Executability Assessment")}</strong>
                  <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                    <div className="grid2">
                      <label>
                        {copy("处理路径", "Decision Path")}
                        <select
                          value={actionChoice}
                          onChange={(e) => setActionChoice(e.target.value as typeof actionChoice)}
                        >
                          <option value="send_for_customer_authorization">{copy("发送范围与报价待客户授权", "Send scope & fee for customer authorization")}</option>
                          <option value="approve_now">{copy("直接批准普通备注（仅限零费用零风险且未开检）", "Approve plain note immediately ($0/low-risk pre-QC only)")}</option>
                          <option value="reject">{copy("拒绝（不可执行/超能力范围）", "Reject (non-executable / out of scope)")}</option>
                        </select>
                      </label>
                      <label>
                        {copy("可执行结论", "Executability")}
                        <select value={executability} onChange={(e) => setExecutability(e.target.value)}>
                          <option value="executable_as_is">{copy("按现范围可执行 (executable_as_is)", "Executable as is")}</option>
                          <option value="executable_with_fee">{copy("需补差价可执行 (executable_with_fee)", "Executable with fee")}</option>
                          <option value="requires_new_retest">{copy("已开工需新复测 (requires_new_retest)", "Requires new retest")}</option>
                          <option value="post_publish_revision_only">{copy("已发布报告须修订 (post_publish_revision_only)", "Post-publish revision only")}</option>
                          <option value="not_executable_out_of_capability">{copy("超出能力不可执行 (not_executable_out_of_capability)", "Not executable (out of capability)")}</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid3">
                      <label>
                        {copy("责任归属", "Responsibility")}
                        <select value={responsibility} onChange={(e) => setResponsibility(e.target.value)}>
                          <option value="customer_requested">{copy("客户变更请求", "Customer requested")}</option>
                          <option value="platform_error">{copy("平台责任纠错", "Platform responsibility")}</option>
                          <option value="shared_clarification">{copy("双方澄清", "Shared clarification")}</option>
                        </select>
                      </label>
                      <label>
                        {copy("费用变化 (USD，负数为退费)", "Fee Delta (USD, negative = refund)")}
                        <input value={feeDeltaDollars} onChange={(e) => setFeeDeltaDollars(e.target.value)} />
                      </label>
                      <label>
                        {copy("交期影响 (工作日)", "SLA Impact (Business Days)")}
                        <input value={slaDays} onChange={(e) => setSlaDays(e.target.value)} />
                      </label>
                    </div>

                    {actionChoice !== "reject" && <fieldset>
                      <legend>{copy("追加检查项目", "Additional Check Item")}</legend>
                      <label className="row">
                        <input type="checkbox" checked={includeProcedure} onChange={(event) => {
                          setIncludeProcedure(event.target.checked);
                          if (event.target.checked) setActionChoice("send_for_customer_authorization");
                        }} />
                        {copy("为目标样品新增必填实测或观察项", "Add required measurement or observation check for target sample")}
                      </label>
                      {additional && <>
                        <p className="small">{copy("仅适用于已编译、未开始的单件任务。请人工核对中英文项目、方法和单位，客户授权后还须绑定任务。", "Applies only to compiled, unstarted single-item tasks. Verify EN/ZH labels, method, and units; still requires Apply after customer consent.")}</p>
                        <div className="grid2">
                          <label>{copy("项目名称（英文）", "Check Name (EN)")}<input maxLength={120} required value={procedure.label_en}
                            onChange={e => setProcedure({...procedure, label_en:e.target.value})} /></label>
                          <label>{copy("项目名称（中文）", "Check Name (ZH)")}<input maxLength={120} required value={procedure.label_zh}
                            onChange={e => setProcedure({...procedure, label_zh:e.target.value})} /></label>
                          <label>{copy("执行方法（英文）", "Method (EN)")}<textarea maxLength={200} required value={procedure.method_en}
                            onChange={e => setProcedure({...procedure, method_en:e.target.value})} /></label>
                          <label>{copy("执行方法（中文）", "Method (ZH)")}<textarea maxLength={200} required value={procedure.method_zh}
                            onChange={e => setProcedure({...procedure, method_zh:e.target.value})} /></label>
                          <label>{copy("结果类型", "Result Type")}<select value={procedure.result_type} onChange={e => setProcedure({...procedure, result_type:e.target.value})}>
                            <option value="observation">{copy("文字观察", "Observation")}</option><option value="measurement">{copy("数值实测", "Measurement")}</option>
                          </select></label>
                          {procedure.result_type === "measurement" && <label>{copy("实测单位", "Unit")}<select value={unit} onChange={e => setProcedure({...procedure, unit:e.target.value})}>
                            {["mm","cm","g","kg","count"].map(code => <option key={code} value={code}>{code === "count" ? copy("个数", "count") : code}</option>)}
                          </select></label>}
                        </div>
                        <label className="row"><input type="checkbox" checked={procedure.requires_photo}
                          onChange={e => setProcedure({...procedure, requires_photo:e.target.checked})} />{copy("要求对应实物和检查项的照片", "Require photo evidence for item and check")}</label>
                        {invalidProcedure && <p className="small">{copy("请填写完整双语定义并选客户授权。增收费用时应选“需补差价”，平台纠错不能加收。", "Fill complete EN/ZH fields and select customer authorization. Fees require executable_with_fee; platform corrections cannot charge.")}</p>}
                      </>}
                    </fieldset>}

                    <label>
                      {copy("评估说明（English / 客户授权依据）", "Assessment Note (English / Customer Consent Basis)")}
                      <textarea rows={2} value={assessNoteEn} onChange={(e) => setAssessNoteEn(e.target.value)} />
                    </label>
                    <label>
                      {copy("中文评估说明（可选，已确认则免机器重译）", "Chinese Assessment Note (optional; skips MT if provided)")}
                      <textarea rows={2} value={assessNoteZh} onChange={(e) => setAssessNoteZh(e.target.value)} />
                    </label>

                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="checkbox"
                        checked={feeWaiverApproved}
                        onChange={(e) => setFeeWaiverApproved(e.target.checked)}
                      />
                      <span className="small">{copy("超管 MFA 费用减免授权（仅当付费增项免除至 $0 时使用）", "Super Admin MFA Fee Waiver (only when waiving paid scope to $0)")}</span>
                    </label>
                    {feeWaiverApproved && (
                      <input
                        value={feeWaiverReason}
                        onChange={(e) => setFeeWaiverReason(e.target.value)}
                        placeholder={copy("填写费用减免业务理由（必填）", "Enter business reason for fee waiver (required)")}
                      />
                    )}

                    <div className="actions">
                      <Action
                        primary
                        disabled={detailLoad.refreshing || !!detailLoad.error || invalidProcedure || assessNoteEn.trim().length < 2 ||
                          !Number.isInteger(Number(slaDays)) || !Number.isFinite(Number(feeDeltaDollars))}
                        run={async () => {
                          await request(`/staff/instructions/${String(instr.id)}/assess`, "POST", {
                            expected_revision: Number(instr.revision),
                            action: actionChoice,
                            ...(additional ? {
                              category: platform ? "platform_correction" : "paid_scope_change",
                              proposed_scope_delta: {
                                add_modules: [procedureCode],
                                fulfillment_checks: [{module_code: procedureCode, check: {
                                  ...check, ...(check.result_type === "measurement" ? {unit} : {}),
                                }}],
                              },
                            } : {}),
                            executable_assessment: executability,
                            responsibility_party: responsibility,
                            fee_delta_cents: Math.round(Number(feeDeltaDollars || 0) * 100),
                            sla_impact_business_days: Number(slaDays || 0),
                            fee_waiver_approved: feeWaiverApproved,
                            ...(feeWaiverReason.trim() ? { fee_waiver_reason: feeWaiverReason.trim() } : {}),
                            assessment_note_en: assessNoteEn,
                            ...(assessNoteZh.trim() ? { assessment_note_zh: assessNoteZh.trim() } : {}),
                          });
                          setNotice(copy("评估已保存。", "Assessment saved."));
                          detailLoad.reload();
                          listLoad.reload();
                        }}
                      >
                        {copy("提交评估结论", "Submit Assessment")}
                      </Action>
                    </div>
                  </div>
                </div>
              )}

              {String(instr.status) === "approved" && (
                <div className="card" style={{ padding: 12 }}>
                  <strong>{copy("绑定真实质检任务版本 (Instruction.apply · TASK-209B)", "Bind Approved Instruction to QC Tasks (Instruction.apply · TASK-209B)")}</strong>
                  <p className="small muted" style={{ marginTop: 4 }}>
                    {copy("严格校验已批授权、补款到账、译文确认与仓库范围，绑定目标任务版本后才标记为 ", "Verifies authorization, paid balance, confirmed translation, and scope before marking ")}
                    <span className="code">applied</span>
                    {copy("（未绑定不宣称生效）。", " (never active until bound).")}
                  </p>
                  {applyPreviewLoad.error && <ErrorBlock error={applyPreviewLoad.error} />}
                  {previewBlockers.length > 0 && (
                    <div className="notice" style={{ marginTop: 8 }}>
                      <strong>{copy("阻塞条件：", "Blockers: ")}</strong>
                      <span className="code">{previewBlockers.join(", ")}</span>
                      {previewBlockers.includes("INSTRUCTION_VERSION_STALE") && <p>
                        {copy(
                          "请先核对同单较早的任务绑定和交期。既有付款与授权必须保留，不能重复收费；如已批准版本无法应用，请在关联工单登记并交由主管与财务核对处理。",
                          "Check earlier task bindings and due dates on this order first. Existing payments/consents must remain without double charging; escalate stale versions via tickets.",
                        )}{" "}
                        <Link href="/admin/tickets">{copy("查看工单", "View Tickets")}</Link>
                      </p>}
                    </div>
                  )}
                  {previewTasks.length > 0 && (
                    <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
                      <div className="small">
                        <strong>{copy(`待绑定目标任务 (${previewTasks.length})：`, `Target Tasks to Bind (${previewTasks.length}):`)}</strong>
                        {previewTasks.map((t) => (
                          <div key={String(t.task_id)} className="small code" style={{ marginTop: 2 }}>
                            {String(t.task_id).slice(0, 8)} · {String(t.item_code ?? copy("组任务", "Group task"))} · {copy("状态", "State")} {String(t.state)} ·
                            rev {String(t.revision)} · {copy("建议模式", "Suggested mode")} {String(t.recommended_binding_mode)}
                          </div>
                        ))}
                      </div>
                      <div className="grid2">
                        <label>
                          {copy("应用模式", "Application Mode")}
                          <select
                            value={applicationMode}
                            onChange={(e) => setApplicationMode(e.target.value as typeof applicationMode)}
                          >
                            <option value="auto">{copy("自动匹配任务阶段 (auto)", "Auto-match task stage (auto)")}</option>
                            <option value="in_place_task_update">{copy("未开检就地升版 (in_place_task_update)", "In-place update (pre-QC)")}</option>
                            <option value="retest_attempt_required">{copy("已开工保留旧果并建复测 (retest_attempt_required)", "Create retest attempt")}</option>
                            <option value="post_publish_revision_queue">{copy("已发布入修订队列不覆盖 (post_publish_revision_queue)", "Queue post-publish revision")}</option>
                          </select>
                        </label>
                        <label>
                          {copy("绑定备注（可选）", "Binding Note (Optional)")}
                          <input
                            value={applyNote}
                            onChange={(e) => setApplyNote(e.target.value)}
                            placeholder={copy("如：确认绑定尺码表 v2 至 SKU-A 任务", "e.g. Bound size chart v2 to SKU-A task")}
                          />
                        </label>
                      </div>
                      <div className="actions">
                        <Action
                          primary
                          disabled={detailLoad.refreshing || !!detailLoad.error || applyPreviewLoad.refreshing ||
                            !!applyPreviewLoad.error || previewBlockers.length>0 ||
                            (!!schedule && !["auto","in_place_task_update"].includes(applicationMode))}
                          run={async () => {
                            await request(`/staff/instructions/${String(instr.id)}/apply`, "POST", {
                              expected_instruction_revision: Number(instr.revision),
                              expected_version: Number(instr.version),
                              application_mode: applicationMode,
                              task_bindings: previewTasks.map((t) => ({
                                task_id: String(t.task_id),
                                expected_task_revision: Number(t.revision),
                              })),
                              ...(applyNote.trim() ? { note: applyNote.trim() } : {}),
                            });
                            setNotice(copy("指令已正式绑定至真实质检任务版本（applied）。", "Instruction formally bound to QC task versions (applied)."));
                            detailLoad.reload();
                            listLoad.reload();
                            applyPreviewLoad.reload();
                          }}
                        >
                          {copy("执行绑定并标记 Applied", "Apply & Mark Bound")}
                        </Action>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {taskBindings.length > 0 && (
                <div className="card" style={{ padding: 12 }}>
                  <strong>{copy(`任务版本绑定审计明细 (${taskBindings.length} 项 · 不可变记录)`, `Task Binding Audit Trail (${taskBindings.length} record(s) · immutable)`)}</strong>
                  <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
                    {taskBindings.map((tb) => (
                      <div key={String(tb.id)} className="small" style={{ borderTop: "1px solid #e2e8f0", paddingTop: 6 }}>
                        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                          <span className="code">{String(tb.task_id).slice(0, 8)}</span>
                          <span>{copy("实物:", "Item:")} {String(tb.item_code ?? copy("组任务", "Group task"))}</span>
                          <Tag tone="blue">{String(tb.binding_mode)}</Tag>
                          <span className="code">
                            {copy("任务版", "Task")} rev {String(tb.task_revision_before)} → {String(tb.task_revision_after)}
                          </span>
                          {tb.binding_mode === "post_publish_revision_pending" ? (
                            <Tag tone="gray">{copy("待发布后修订 (TASK-221)", "Post-publish revision (TASK-221)")}</Tag>
                          ) : tb.task_state === "SUBMITTED" || tb.task_state === "QA_APPROVED" ? (
                            <Tag tone="gray">{copy("待 QA 复核 (TASK-219)", "Pending QA (TASK-219)")}</Tag>
                          ) : (
                            <Tag tone="gray">{copy("待仓库执行 (TASK-212)", "Pending warehouse ops (TASK-212)")}</Tag>
                          )}
                          {Boolean(instr.refund_ticket_id) && (
                            <Tag tone="gray">{copy("待售后/财务退补处置 (TASK-232)", "Pending finance/support settlement (TASK-232)")}</Tag>
                          )}
                        </div>
                        <div className="small muted">
                          {copy("应用人:", "Applied by:")} {String(tb.applied_by_name ?? tb.applied_by)} ·{" "}
                          {tb.acknowledged_at
                            ? copy(
                                `质检员已读确认 (${String(tb.acknowledged_by_name ?? tb.acknowledged_by)} @ ${String(tb.acknowledged_at).slice(0, 19)})`,
                                `Inspector acknowledged (${String(tb.acknowledged_by_name ?? tb.acknowledged_by)} @ ${String(tb.acknowledged_at).slice(0, 19)})`,
                              )
                            : copy("待质检员任务内确认已读", "Awaiting inspector acknowledgment")}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {["assessed", "awaiting_acceptance", "awaiting_payment"].includes(String(instr.status)) && (
                <div className="card" style={{ padding: 10 }}>
                  <strong>{copy("作废并生成替代版本 (§91.5)", "Supersede & Re-issue Version (§91.5)")}</strong>
                  {paymentHeld && <p role="status">{copy("当前付款正在核验、已结清或状态不明，不能作废重发。请先核对账款。", "Payment is under review, settled, or unknown; cannot supersede now.")}{" "}
                    <button className="button sm" type="button" onClick={detailLoad.reload}>{copy("刷新状态", "Refresh Status")}</button></p>}
                  <div className="row" style={{ gap: 8, marginTop: 6 }}>
                    <input
                      value={supersedeReason}
                      onChange={(e) => setSupersedeReason(e.target.value)}
                      placeholder={copy("作废重发原因", "Reason to supersede")}
                    />
                    <Action
                      idempotent key={String(instr.revision) + ":" + supersedeReason}
                      disabled={detailLoad.refreshing || !!detailLoad.error || paymentHeld || supersedeReason.trim().length < 2}
                      run={async (attempt) => {
                        const res = await request(`/staff/instructions/${String(instr.id)}/supersede`, "POST", {
                          expected_revision: Number(instr.revision),
                          reason: supersedeReason.trim(),
                        }, attempt);
                        setSelectedId(String(res.successor_id));
                        setNotice(copy("已作废旧版并生成新版等待重评。", "Superseded prior version and created successor for re-assessment."));
                        listLoad.reload();
                      }}
                    >
                      {copy("作废并重开新版", "Supersede & Reopen")}
                    </Action>
                  </div>
                </div>
              )}

              {translations.length > 0 && (
                <details className="card">
                  <summary>{copy(`翻译存证记录 (${translations.length})`, `Translation Audit Records (${translations.length})`)}</summary>
                  <ul>
                    {translations.map((t) => (
                      <li key={String(t.id)} className="small">
                        [{String(t.direction)}] {String(t.source_locale)} → {String(t.target_locale)}:{" "}
                        {String(t.translated_text)} ({t.fact_check_passed ? "Fact Check PASS" : "Fact Warning"})
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              <details className="card">
                <summary>{copy(`不可变版本快照 (${versions.length})`, `Immutable Version Snapshots (${versions.length})`)}</summary>
                <ul>
                  {versions.map((v) => (
                    <li key={String(v.id)} className="small">
                      v{String(v.version)} · {String(v.event_type)} ({String(v.status_snapshot)})
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
