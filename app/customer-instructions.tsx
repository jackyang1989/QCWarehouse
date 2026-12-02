"use client";

import Link from "next/link";
import { useState } from "react";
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

  if (["draft", "closed", "cancelled"].includes(orderState)) {
    return null;
  }

  const instructions: Row[] = Array.isArray(listLoad.data?.instructions) ? listLoad.data.instructions : [];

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
    <Panel title="Additional Inspection Instructions &amp; Scope Change Authorizations">
      <p className="muted small">
        Submit special specifications, size-chart updates, benchmark adjustments, or paid scope additions. Approved
        instructions only mark as <strong>Applied</strong> after warehouse task binding (TASK-209B).
      </p>

      {listLoad.error && <ErrorBlock error={listLoad.error} />}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {checkoutInfo && (
        <div className="card" style={{ padding: 10, marginBottom: 10 }}>
          <strong>Supplemental Payment Ready</strong>
          {checkoutInfo.checkout_url ? (
            <p className="small">
              <a className="button primary sm" href={String(checkoutInfo.checkout_url)}>
                Proceed to Stripe Checkout →
              </a>
            </p>
          ) : (
            <p className="small muted">Checkout attempt prepared: {String(checkoutInfo.attempt_id ?? "ready")}.</p>
          )}
        </div>
      )}

      {instructions.length > 0 && (
        <div style={{ display: "grid", gap: 10, marginBottom: 12 }}>
          {instructions.map((instr: Row) => {
            const ack = getAckState(String(instr.id));
            const appliedFlag = Boolean(instr.applied_at) || instr.status === "applied";
            return (
              <div key={String(instr.id)} className="card" style={{ padding: 12 }}>
                <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <span className="code">{String(instr.public_no)}</span>
                    <Tag tone={instr.status === "approved" || appliedFlag ? "green" : instr.status === "rejected" || instr.status === "cancelled" ? "gray" : "blue"}>
                      {String(instr.status)}
                    </Tag>
                    {instr.status === "approved" && !appliedFlag && (
                      <Tag tone="blue">Approved · Pending Task Binding (Not Applied Yet)</Tag>
                    )}
                    {appliedFlag && <Tag tone="green">Applied to Warehouse Tasks</Tag>}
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
                    <strong>Clarification Requested by Support</strong>
                    <p className="small">{String(instr.clarification_prompt_en ?? instr.clarification_prompt_zh ?? "")}</p>
                    {Array.isArray(instr.clarification_reasons) && instr.clarification_reasons.length > 0 && (
                      <p className="small muted">Reasons: {instr.clarification_reasons.join(", ")}</p>
                    )}
                    <label>
                      Your Clarification Response
                      <textarea
                        rows={2}
                        value={clarifyMap[String(instr.id)] ?? ""}
                        onChange={(e) => setClarifyMap((p) => ({ ...p, [String(instr.id)]: e.target.value }))}
                      />
                    </label>
                    <div className="actions" style={{ marginTop: 6 }}>
                      <Action
                        primary
                        run={async () => {
                          await request(`/me/instructions/${String(instr.id)}/clarify`, "POST", {
                            expected_revision: Number(instr.revision),
                            response_text: clarifyMap[String(instr.id)] ?? "",
                          });
                          setNotice("Clarification submitted for re-assessment.");
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        Submit Clarification
                      </Action>
                    </div>
                  </div>
                )}

                {instr.status === "awaiting_acceptance" && (
                  <div className="card" style={{ padding: 10, marginTop: 8 }}>
                    <strong>Scope &amp; Cost Assessment Awaiting Your Authorization</strong>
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

                    <div style={{ display: "grid", gap: 4, marginTop: 6 }}>
                      <label className="row" style={{ gap: 6 }}>
                        <input
                          type="checkbox"
                          checked={ack.highRisk}
                          onChange={(e) => updateAck(String(instr.id), { highRisk: e.target.checked })}
                        />
                        <span className="small">
                          I review and accept the scope impact, SLA adjustment, and commercial fee change.
                        </span>
                      </label>
                      {Boolean(instr.destructive_test_risk) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.destructive}
                            onChange={(e) => updateAck(String(instr.id), { destructive: e.target.checked })}
                          />
                          <span className="small">I explicitly authorize destructive sample testing risk.</span>
                        </label>
                      )}
                      {Boolean(instr.objective_measurement_only) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.objective}
                            onChange={(e) => updateAck(String(instr.id), { objective: e.target.checked })}
                          />
                          <span className="small">
                            I understand this records objective measurements only without a tolerance pass/fail verdict.
                          </span>
                        </label>
                      )}
                      {Boolean(instr.post_publish_revision_required) && (
                        <label className="row" style={{ gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={ack.postPublish}
                            onChange={(e) => updateAck(String(instr.id), { postPublish: e.target.checked })}
                          />
                          <span className="small">
                            I understand the report was published and changes proceed via controlled post-publish revision (§91.6).
                          </span>
                        </label>
                      )}
                    </div>

                    <div className="actions" style={{ marginTop: 8, flexWrap: "wrap", gap: 8 }}>
                      <Action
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
                          setNotice("Authorization saved.");
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        {Number(instr.fee_delta_cents ?? 0) > 0
                          ? "Authorize & Create Supplemental Charge"
                          : "Authorize Instruction"}
                      </Action>

                      <select
                        value={ack.exitAction}
                        onChange={(e) =>
                          updateAck(String(instr.id), {
                            exitAction: e.target.value as ReturnType<typeof getAckState>["exitAction"],
                          })
                        }
                      >
                        <option value="keep_original_scope">Decline &amp; Keep Original Approved Scope</option>
                        <option value="cancel_affected_scope">Decline &amp; Cancel Affected Scope</option>
                        <option value="request_return_exit">Decline &amp; Request Pre-Report Return/Exit</option>
                        <option value="withdraw_request">Withdraw Request</option>
                      </select>

                      <Action
                        run={async () => {
                          await request(`/me/instructions/${String(instr.id)}/authorize`, "POST", {
                            decision: "decline",
                            expected_version: Number(instr.version),
                            exit_action: ack.exitAction,
                            decline_reason: ack.declineReason || "Customer declined scope assessment",
                          });
                          setNotice("Instruction declined and original scope/exit option recorded.");
                          listLoad.reload();
                          onChanged?.();
                        }}
                      >
                        Decline Assessment
                      </Action>
                    </div>
                  </div>
                )}

                {instr.status === "awaiting_payment" && instr.supplemental_charge_item_id && (
                  <div className="actions" style={{ marginTop: 8 }}>
                    <Action
                      primary
                      run={async () => {
                        const res = await request(
                          `/charges/${String(instr.supplemental_charge_item_id)}/checkout`,
                          "POST",
                          { quote_revision: Number(instr.charge_quote_revision ?? 1) },
                        );
                        setCheckoutInfo(res);
                        setNotice("Supplemental checkout initiated on the original order merchant.");
                      }}
                    >
                      Pay Supplemental Charge (${(Number(instr.fee_delta_cents ?? 0) / 100).toFixed(2)} USD)
                    </Action>
                  </div>
                )}

                {["requested", "clarification", "assessed", "awaiting_acceptance", "awaiting_payment"].includes(
                  String(instr.status),
                ) && (
                  <div className="actions" style={{ marginTop: 8 }}>
                    <Action
                      run={async () => {
                        await request(`/me/instructions/${String(instr.id)}/cancel`, "POST", {
                          expected_revision: Number(instr.revision),
                        });
                        setNotice("Instruction request cancelled.");
                        listLoad.reload();
                        onChanged?.();
                      }}
                    >
                      Cancel Request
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
