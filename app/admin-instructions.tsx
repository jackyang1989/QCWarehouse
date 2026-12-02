"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";

export function AdminInstructionsDesk({ actor: _actor }: { actor: Row }) {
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
  const liveStage: string = detailLoad.data?.live_execution_stage ?? instr?.execution_stage_at_assessment ?? "pre_inspection";

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="page-head">
        <div>
          <h1>客户追加指令、双向翻译与范围授权台</h1>
          <p className="muted">
            统一管理追加要求与规格变更（TASK-209）：强制区分 <strong>已批准（approved）</strong> 与{" "}
            <strong>已绑定任务应用（applied · TASK-209B）</strong>，保护高风险双向译文与发布后修订边界。
          </p>
        </div>
        <div className="actions">
          <Link className="button" href="/admin/tickets">
            ← 返回工单队列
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
        <Panel title="追加指令队列">
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">全部状态</option>
              <option value="requested">待评估 (requested)</option>
              <option value="clarification">待客户澄清 (clarification)</option>
              <option value="awaiting_acceptance">待客户授权 (awaiting_acceptance)</option>
              <option value="awaiting_payment">待补款 (awaiting_payment)</option>
              <option value="approved">已批准待绑定任务 (approved)</option>
              <option value="applied">已绑定任务应用 (applied)</option>
              <option value="rejected">已拒绝 (rejected)</option>
              <option value="superseded">已替代 (superseded)</option>
            </select>
            <button type="button" onClick={listLoad.reload}>
              刷新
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
                  订单 {String(row.order_public_no)} · {String(row.category)} · v{String(row.version)}
                </p>
                <p className="small" style={{ marginTop: 4 }}>
                  {String(row.original_text).slice(0, 120)}
                </p>
              </button>
            ))}
            {items.length === 0 && <p className="muted small">暂无符合条件的追加指令。</p>}
          </div>
        </Panel>

        <Panel title={instr ? `指令详情 · ${String(instr.public_no)}` : "选择左侧指令查看详情"}>
          {!instr ? (
            <p className="muted">请从左侧列表选择一条追加指令。</p>
          ) : (
            <div style={{ display: "grid", gap: 12 }}>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <Tag tone={instr.status === "approved" || instr.status === "applied" ? "green" : "blue"}>
                  状态: {String(instr.status)}
                </Tag>
                {instr.status === "approved" && !instr.applied_at && (
                  <Tag tone="blue">仅批准授权 · 尚未进入任务绑定 (applied=false)</Tag>
                )}
                <Tag tone="gray">执行阶段: {liveStage}</Tag>
                <Tag tone="gray">订单: {String(instr.order_public_no)}</Tag>
              </div>

              <div className="card" style={{ padding: 10 }}>
                <strong>客户原文 ({String(instr.original_locale)})</strong>
                <p style={{ marginTop: 4 }}>{String(instr.original_text)}</p>
                {instr.clarification_response && (
                  <p className="small" style={{ marginTop: 6 }}>
                    <strong>客户澄清补充：</strong>
                    {String(instr.clarification_response)}
                  </p>
                )}
                <p className="small muted" style={{ marginTop: 6 }}>
                  员工中文译文状态：<strong>{String(instr.staff_translation_status)}</strong>
                  {instr.staff_translation_text ? ` — ${String(instr.staff_translation_text)}` : ""}
                </p>
                {instr.customer_assessment_locale && (
                  <p className="small muted" style={{ marginTop: 4 }}>
                    客户评估译文（{String(instr.customer_assessment_locale)}）：{" "}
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
                <summary>双向人工翻译与事实一致性校验（保留数值/单位/公差/编号）</summary>
                <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                  <label>
                    翻译方向
                    <select
                      value={trDirection}
                      onChange={(e) => setTrDirection(e.target.value as typeof trDirection)}
                    >
                      <option value="customer_to_staff">客户原文 → 员工语言 (customer_to_staff)</option>
                      <option value="staff_to_customer">评估/澄清说明 → 客户语言 (staff_to_customer)</option>
                    </select>
                  </label>
                  <textarea
                    rows={2}
                    value={manualTrText}
                    onChange={(e) => setManualTrText(e.target.value)}
                    placeholder="输入准确译文（保留所有数值、单位、公差与业务编号）"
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
                        setNotice("译文已通过事实保护校验并确认。");
                        detailLoad.reload();
                      }}
                    >
                      校验并确认译文
                    </Action>
                  </div>
                </div>
              </details>

              {["requested", "assessed", "clarification"].includes(String(instr.status)) && (
                <details className="card">
                  <summary>发起歧义澄清 / 仅记录实测确认</summary>
                  <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                    <input
                      value={clarifyReasons}
                      onChange={(e) => setClarifyReasons(e.target.value)}
                      placeholder="原因码（逗号分隔），如 missing_tolerance,conflicting_spec"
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
                      placeholder="中文说明（可选）"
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
                        setNotice("已向客户发起歧义澄清。");
                        detailLoad.reload();
                        listLoad.reload();
                      }}
                    >
                      发送澄清请求
                    </Action>
                  </div>
                </details>
              )}

              {["requested", "clarification", "assessed"].includes(String(instr.status)) && (
                <div className="card" style={{ padding: 10 }}>
                  <strong>范围、费用与可执行性评估</strong>
                  <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                    <div className="grid2">
                      <label>
                        处理路径
                        <select
                          value={actionChoice}
                          onChange={(e) => setActionChoice(e.target.value as typeof actionChoice)}
                        >
                          <option value="send_for_customer_authorization">发送范围与报价待客户授权</option>
                          <option value="approve_now">直接批准普通备注（仅限零费用零风险且未开检）</option>
                          <option value="reject">拒绝（不可执行/超能力范围）</option>
                        </select>
                      </label>
                      <label>
                        可执行结论
                        <select value={executability} onChange={(e) => setExecutability(e.target.value)}>
                          <option value="executable_as_is">按现范围可执行 (executable_as_is)</option>
                          <option value="executable_with_fee">需补差价可执行 (executable_with_fee)</option>
                          <option value="requires_new_retest">已开工需新复测 (requires_new_retest)</option>
                          <option value="post_publish_revision_only">已发布报告须修订 (post_publish_revision_only)</option>
                          <option value="not_executable_out_of_capability">超出能力不可执行 (not_executable_out_of_capability)</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid3">
                      <label>
                        责任归属
                        <select value={responsibility} onChange={(e) => setResponsibility(e.target.value)}>
                          <option value="customer_requested">客户变更请求</option>
                          <option value="platform_error">平台责任纠错</option>
                          <option value="shared_clarification">双方澄清</option>
                        </select>
                      </label>
                      <label>
                        费用变化 (USD，负数为退费)
                        <input value={feeDeltaDollars} onChange={(e) => setFeeDeltaDollars(e.target.value)} />
                      </label>
                      <label>
                        交期影响 (工作日)
                        <input value={slaDays} onChange={(e) => setSlaDays(e.target.value)} />
                      </label>
                    </div>

                    <label>
                      评估说明（English / 客户授权依据）
                      <textarea rows={2} value={assessNoteEn} onChange={(e) => setAssessNoteEn(e.target.value)} />
                    </label>
                    <label>
                      中文评估说明（可选，已确认则免机器重译）
                      <textarea rows={2} value={assessNoteZh} onChange={(e) => setAssessNoteZh(e.target.value)} />
                    </label>

                    <label className="row" style={{ gap: 6 }}>
                      <input
                        type="checkbox"
                        checked={feeWaiverApproved}
                        onChange={(e) => setFeeWaiverApproved(e.target.checked)}
                      />
                      <span className="small">超管 MFA 费用减免授权（仅当付费增项免除至 $0 时使用）</span>
                    </label>
                    {feeWaiverApproved && (
                      <input
                        value={feeWaiverReason}
                        onChange={(e) => setFeeWaiverReason(e.target.value)}
                        placeholder="填写费用减免业务理由（必填）"
                      />
                    )}

                    <div className="actions">
                      <Action
                        primary
                        run={async () => {
                          await request(`/staff/instructions/${String(instr.id)}/assess`, "POST", {
                            expected_revision: Number(instr.revision),
                            action: actionChoice,
                            executable_assessment: executability,
                            responsibility_party: responsibility,
                            fee_delta_cents: Math.round(Number(feeDeltaDollars || 0) * 100),
                            sla_impact_business_days: Number(slaDays || 0),
                            fee_waiver_approved: feeWaiverApproved,
                            ...(feeWaiverReason.trim() ? { fee_waiver_reason: feeWaiverReason.trim() } : {}),
                            assessment_note_en: assessNoteEn,
                            ...(assessNoteZh.trim() ? { assessment_note_zh: assessNoteZh.trim() } : {}),
                          });
                          setNotice("评估已保存。");
                          detailLoad.reload();
                          listLoad.reload();
                        }}
                      >
                        提交评估结论
                      </Action>
                    </div>
                  </div>
                </div>
              )}

              {String(instr.status) === "approved" && (
                <div className="card" style={{ padding: 12 }}>
                  <strong>绑定真实质检任务版本 (Instruction.apply · TASK-209B)</strong>
                  <p className="small muted" style={{ marginTop: 4 }}>
                    严格校验已批授权、补款到账、译文确认与仓库范围，绑定目标任务版本后才标记为{" "}
                    <span className="code">applied</span>（未绑定不宣称生效）。
                  </p>
                  {applyPreviewLoad.error && <ErrorBlock error={applyPreviewLoad.error} />}
                  {previewBlockers.length > 0 && (
                    <div className="notice" style={{ marginTop: 8 }}>
                      <strong>阻塞条件：</strong>
                      <span className="code">{previewBlockers.join(", ")}</span>
                    </div>
                  )}
                  {previewTasks.length > 0 && (
                    <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
                      <div className="small">
                        <strong>待绑定目标任务 ({previewTasks.length})：</strong>
                        {previewTasks.map((t) => (
                          <div key={String(t.task_id)} className="small code" style={{ marginTop: 2 }}>
                            {String(t.task_id).slice(0, 8)} · {String(t.item_code ?? "组任务")} · 状态 {String(t.state)} ·
                            rev {String(t.revision)} · 建议模式 {String(t.recommended_binding_mode)}
                          </div>
                        ))}
                      </div>
                      <div className="grid2">
                        <label>
                          应用模式
                          <select
                            value={applicationMode}
                            onChange={(e) => setApplicationMode(e.target.value as typeof applicationMode)}
                          >
                            <option value="auto">自动匹配任务阶段 (auto)</option>
                            <option value="in_place_task_update">未开检就地升版 (in_place_task_update)</option>
                            <option value="retest_attempt_required">已开工保留旧果并建复测 (retest_attempt_required)</option>
                            <option value="post_publish_revision_queue">已发布入修订队列不覆盖 (post_publish_revision_queue)</option>
                          </select>
                        </label>
                        <label>
                          绑定备注（可选）
                          <input
                            value={applyNote}
                            onChange={(e) => setApplyNote(e.target.value)}
                            placeholder="如：确认绑定尺码表 v2 至 SKU-A 任务"
                          />
                        </label>
                      </div>
                      <div className="actions">
                        <Action
                          primary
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
                            setNotice("指令已正式绑定至真实质检任务版本（applied）。");
                            detailLoad.reload();
                            listLoad.reload();
                            applyPreviewLoad.reload();
                          }}
                        >
                          执行绑定并标记 Applied
                        </Action>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {taskBindings.length > 0 && (
                <div className="card" style={{ padding: 12 }}>
                  <strong>任务版本绑定审计明细 ({taskBindings.length} 项 · 不可变记录)</strong>
                  <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
                    {taskBindings.map((tb) => (
                      <div key={String(tb.id)} className="small" style={{ borderTop: "1px solid #e2e8f0", paddingTop: 6 }}>
                        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                          <span className="code">{String(tb.task_id).slice(0, 8)}</span>
                          <span>实物: {String(tb.item_code ?? "组任务")}</span>
                          <Tag tone="blue">{String(tb.binding_mode)}</Tag>
                          <span className="code">
                            任务版 rev {String(tb.task_revision_before)} → {String(tb.task_revision_after)}
                          </span>
                          {tb.binding_mode === "post_publish_revision_pending" ? (
                            <Tag tone="gray">待发布后修订 (TASK-221)</Tag>
                          ) : tb.task_state === "SUBMITTED" || tb.task_state === "QA_APPROVED" ? (
                            <Tag tone="gray">待 QA 复核 (TASK-219)</Tag>
                          ) : (
                            <Tag tone="gray">待仓库执行 (TASK-212)</Tag>
                          )}
                          {Boolean(instr.refund_ticket_id) && (
                            <Tag tone="gray">待售后/财务退补处置 (TASK-232)</Tag>
                          )}
                        </div>
                        <div className="small muted">
                          应用人: {String(tb.applied_by_name ?? tb.applied_by)} ·{" "}
                          {tb.acknowledged_at
                            ? `质检员已读确认 (${String(tb.acknowledged_by_name ?? tb.acknowledged_by)} @ ${String(tb.acknowledged_at).slice(0, 19)})`
                            : "待质检员任务内确认已读"}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {["assessed", "awaiting_acceptance", "awaiting_payment"].includes(String(instr.status)) && (
                <div className="card" style={{ padding: 10 }}>
                  <strong>作废并生成替代版本 (§91.5)</strong>
                  <div className="row" style={{ gap: 8, marginTop: 6 }}>
                    <input
                      value={supersedeReason}
                      onChange={(e) => setSupersedeReason(e.target.value)}
                      placeholder="作废重发原因"
                    />
                    <Action
                      run={async () => {
                        const res = await request(`/staff/instructions/${String(instr.id)}/supersede`, "POST", {
                          reason: supersedeReason || "Superseded for updated quote",
                        });
                        setSelectedId(String(res.successor_id));
                        setNotice("已作废旧版并生成新版等待重评。");
                        listLoad.reload();
                      }}
                    >
                      作废并重开新版
                    </Action>
                  </div>
                </div>
              )}

              {translations.length > 0 && (
                <details className="card">
                  <summary>翻译存证记录 ({translations.length})</summary>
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
                <summary>不可变版本快照 ({versions.length})</summary>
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
