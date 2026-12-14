"use client";

import { useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

function fmtBucket(bucket: Row | undefined | null) {
  if (!bucket || bucket.p50_sec === null || bucket.p50_sec === undefined) return "—";
  return `${bucket.p50_sec} / ${bucket.p75_sec ?? "—"} / ${bucket.p90_sec ?? "—"}`;
}

function fmtCostSummary(cost: Row | undefined | null, canViewCost: boolean, isZh: boolean) {
  if (!cost) return isZh ? "未计算" : "Not computed";
  if (cost.redacted || !canViewCost) return isZh ? "已脱敏（仅财务/超管可见）" : "Redacted (finance/super_admin only)";
  if (cost.cost_basis === "unknown") return isZh ? "unknown（无已发布成本模型）" : "unknown (no published cost model)";
  return isZh
    ? `${cost.currency ?? "USD"} ${(Number(cost.estimated_unit_total_cents ?? 0) / 100).toFixed(2)}/件（人工 ${cost.actual_p75_labor_unit_cents ?? "—"}¢）`
    : `${cost.currency ?? "USD"} ${(Number(cost.estimated_unit_total_cents ?? 0) / 100).toFixed(2)}/pc (labor ${cost.actual_p75_labor_unit_cents ?? "—"}¢)`;
}

export function AdminDispatchVerificationDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const overview = useLoad("/staff/admin/labor-verification/overview");
  const d = overview.data;
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [computingId, setComputingId] = useState<string | null>(null);

  const roles: string[] = Array.isArray(actor?.roles) ? actor.roles.map(String) : [];
  const canWrite = roles.includes("super_admin") || roles.includes("warehouse_admin");
  const canViewCost = Boolean(d?.can_view_cost_variance);

  return (
    <>
      <div className="page-head">
        <h1>{copy("排班调度与真实工时/动态负荷/成本复验", "Dispatch Scheduling & Labor/Load/Cost Verification")}</h1>
        <p className="muted">
          {copy(
            "区分人工主动工时、不可并行等待、后台系统耗时与总交期四桶 P50/P75/P90 统计；隔离软件基准永远标为 PENDING_REAL_WAREHOUSE_TRIALS，商业定价与 SLA 正式批准由商业审批中心统一签发。",
            "Tracks P50/P75/P90 across active labor, non-parallel wait, background system, and total lead buckets; isolated benchmarks remain PENDING_REAL_WAREHOUSE_TRIALS, and formal commercial pricing & SLA sign-off stays under Commercial Approval.",
          )}
        </p>
      </div>

      {!canWrite && (
        <p className="notice" role="status">
          {copy(
            `当前角色仅具只读查看权限（可复核四桶分位、负荷告警与${canViewCost ? "成本偏差" : "脱敏摘要"}；新建活动、补录观测与重算快照仅限仓库管理员或超级管理员）。`,
            `Read-only access (review 4-bucket percentiles, load alerts, and ${canViewCost ? "cost variance" : "redacted summaries"}; creating campaigns, logging observations, or recomputing requires warehouse_admin or super_admin).`,
          )}
        </p>
      )}
      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !overview.error && <p role="status">{copy("正在加载工时与负荷复验活动…", "Loading labor & capacity verification campaigns…")}</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label={copy("工时负荷复验概览", "Labor verification overview")}>
            <div className="metric">
              <span>{copy("复验活动总数", "Verification campaigns")}</span>
              <strong>{(d.campaigns ?? []).length}</strong>
              <small>{copy("含隔离基准与实仓样品试验", "Includes isolated benchmarks & physical trials")}</small>
            </div>
            <div className="metric">
              <span>{copy("待实仓验证", "Pending warehouse trials")}</span>
              <strong>
                {(d.campaigns ?? []).filter((c: Row) => c.readiness_verdict === "PENDING_REAL_WAREHOUSE_TRIALS").length}
              </strong>
              <small>{copy("诚实记录未验证项，禁止伪造通过", "Unverified items remain marked honestly")}</small>
            </div>
            <div className="metric">
              <span>{copy("成本偏差可见性", "Cost variance visibility")}</span>
              <strong>
                <Tag tone={canViewCost ? "green" : "gray"}>{canViewCost ? copy("已授权查看成本明细", "Cost breakdown authorized") : copy("成本已脱敏", "Cost redacted")}</Tag>
              </strong>
              <small>{copy("商业审批归口：", "Commercial sign-off owner: ")}{d.commercial_approval_owner && d.commercial_approval_owner !== "TASK-197B" ? d.commercial_approval_owner : copy("商业审批中心", "Commercial Approval Center")}</small>
            </div>
          </div>

          {canWrite && (
            <>
              <Panel title={copy("新建工时与动态负荷复验活动", "Create labor & capacity verification campaign")}>
                <Form
                  label={copy("创建复验活动", "Create verification campaign")}
                  run={async (f) => {
                    setErr(undefined);
                    const res = await request("/staff/admin/labor-verification/campaigns", "POST", {
                      campaign_code: text(f, "campaign_code").trim().toUpperCase(),
                      title_zh: text(f, "title_zh").trim(),
                      title_en: text(f, "title_en").trim(),
                      warehouse_id: text(f, "warehouse_id").trim(),
                      evidence_mode: text(f, "evidence_mode") || "isolated_benchmark",
                      target_sample_size: Number(text(f, "target_sample_size") || 10),
                      min_samples_per_activity: Number(text(f, "min_samples_per_activity") || 3),
                    });
                    setNotice(copy(`已创建复验活动 ${res.campaign?.campaign_code}（状态：${res.campaign?.readiness_verdict}）。`, `Created campaign ${res.campaign?.campaign_code} (verdict: ${res.campaign?.readiness_verdict}).`));
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label>{copy("活动编号", "Campaign code")}<input name="campaign_code" placeholder={copy("如 VERIF_2026_Q4", "e.g. VERIF_2026_Q4")} required /></label>
                    <label>{copy("证据模式", "Evidence mode")}
                      <select name="evidence_mode" defaultValue="isolated_benchmark">
                        <option value="isolated_benchmark">{copy("isolated_benchmark（隔离软件基准，不可签实仓结论）", "isolated_benchmark (software benchmark only)")}</option>
                        <option value="real_physical_trial">{copy("real_physical_trial（真实物理样品与设备实测）", "real_physical_trial (physical warehouse samples & devices)")}</option>
                      </select>
                    </label>
                  </div>
                  <div className="grid two">
                    <label>{copy("中文标题", "Chinese title")}<input name="title_zh" required /></label>
                    <label>{copy("英文标题", "English title")}<input name="title_en" required /></label>
                  </div>
                  <div className="grid two">
                    <label>{copy("仓库 UUID", "Warehouse UUID")}<input name="warehouse_id" required /></label>
                    <label>{copy("目标总样本数", "Target sample size")}<input name="target_sample_size" type="number" defaultValue={10} min={1} /></label>
                  </div>
                  <div className="grid two">
                    <label>{copy("每工序最小实测样本", "Min samples per activity")}<input name="min_samples_per_activity" type="number" defaultValue={3} min={1} /></label>
                    <span className="muted">{copy("商业审批归口：", "Commercial sign-off owner: ")}{d.commercial_approval_owner && d.commercial_approval_owner !== "TASK-197B" ? d.commercial_approval_owner : copy("商业审批中心", "Commercial Approval Center")}</span>
                  </div>
                </Form>
              </Panel>

              <Panel title={copy("补录复验工时观测（支持关联 labor_time_event 或现场实测）", "Record timing observation (labor_time_event or field measurement)")}>
                <Form
                  label={copy("录入工时观测", "Record observation")}
                  run={async (f) => {
                    setErr(undefined);
                    const cid = text(f, "campaign_id").trim();
                    const evId = text(f, "labor_time_event_id").trim();
                    const payload: Record<string, unknown> = {};
                    const compCode = text(f, "complexity_code").trim();
                    if (compCode) payload.complexity_code = compCode;

                    if (evId) {
                      payload.labor_time_event_id = evId;
                    } else {
                      payload.activity_code = text(f, "activity_code") || "garment_prep";
                    }

                    const activeRaw = text(f, "active_labor_seconds").trim();
                    if (activeRaw !== "") payload.active_labor_seconds = Number(activeRaw);
                    const waitRaw = text(f, "non_parallel_wait_seconds").trim();
                    if (waitRaw !== "") payload.non_parallel_wait_seconds = Number(waitRaw);
                    const bgRaw = text(f, "background_system_seconds").trim();
                    if (bgRaw !== "") payload.background_system_seconds = Number(bgRaw);

                    const sampleRef = text(f, "physical_sample_ref").trim();
                    if (sampleRef) payload.physical_sample_ref = sampleRef;
                    const devId = text(f, "device_id").trim();
                    if (devId) payload.device_id = devId;
                    const wsId = text(f, "workstation_id").trim();
                    if (wsId) payload.workstation_id = wsId;

                    await request(`/staff/admin/labor-verification/campaigns/${cid}/observations`, "POST", payload);
                    setNotice(copy("工时观测已追加写入不可变复验明细。", "Observation appended to immutable verification ledger."));
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label>{copy("复验活动", "Campaign")}
                      <select name="campaign_id" required>
                        <option value="">{copy("请选择复验活动", "Select a campaign")}</option>
                        {(d.campaigns ?? []).map((c: Row) => (
                          <option key={c.id} value={c.id}>{c.campaign_code} ({c.evidence_mode})</option>
                        ))}
                      </select>
                    </label>
                    <label>{copy("关联 labor_time_event UUID（填写时以事件实录为准）", "Linked labor_time_event UUID (uses recorded event timing)")}
                      <input name="labor_time_event_id" placeholder={copy("留空则按下方手工录入", "Leave blank for manual fields below")} />
                    </label>
                  </div>
                  <div className="grid two">
                    <label>{copy("工序代码（未填事件 UUID 时使用）", "Activity code (when event UUID omitted)")}
                      <select name="activity_code" defaultValue="garment_prep">
                        <option value="garment_prep">garment_prep</option>
                        <option value="photo_capture">photo_capture</option>
                        <option value="file_upload">file_upload</option>
                        <option value="remeasurement">remeasurement</option>
                        <option value="qa_review">qa_review</option>
                        <option value="repack_putaway">repack_putaway</option>
                        <option value="outbound_prep">outbound_prep</option>
                      </select>
                    </label>
                    <label>{copy("复杂度档位", "Complexity tier")}
                      <select name="complexity_code" defaultValue="L2">
                        <option value="ALL">ALL</option>
                        <option value="L1">L1</option>
                        <option value="L2">L2</option>
                        <option value="L3">L3</option>
                        <option value="L4">L4</option>
                        <option value="L5">L5</option>
                      </select>
                    </label>
                  </div>
                  <div className="grid two">
                    <label>{copy("人工主动工时（秒，关联事件时留空）", "Active labor seconds (blank if linked)")}<input name="active_labor_seconds" type="number" min={0} placeholder={copy("手工模式填写", "Manual entry")} /></label>
                    <label>{copy("不可并行等待（秒，可选）", "Non-parallel wait (sec, optional)")}<input name="non_parallel_wait_seconds" type="number" min={0} placeholder={copy("可选", "Optional")} /></label>
                  </div>
                  <div className="grid two">
                    <label>{copy("后台系统耗时（秒，可选）", "Background system (sec, optional)")}<input name="background_system_seconds" type="number" min={0} placeholder={copy("可选", "Optional")} /></label>
                    <label>{copy("物理样品编号（实测必填）", "Physical sample ref (required for physical trial)")}<input name="physical_sample_ref" placeholder={copy("如 SAMPLE-SHIRT-001", "e.g. SAMPLE-SHIRT-001")} /></label>
                  </div>
                  <div className="grid two">
                    <label>{copy("已审批设备 UUID（设备/工位至少填一项）", "Approved device UUID (device or station required)")}<input name="device_id" /></label>
                    <label>{copy("有效工位 UUID（设备/工位至少填一项）", "Active workstation UUID (device or station required)")}<input name="workstation_id" /></label>
                  </div>
                </Form>
              </Panel>
            </>
          )}

          <Panel title={copy("复验活动、四桶 P50/P75/P90、动态负荷与成本偏差", "Campaigns, 4-Bucket P50/P75/P90, Capacity Load & Cost Variance")}>
            <Table
              headers={[
                copy("活动编号", "Campaign"),
                copy("仓库", "Warehouse"),
                copy("模式", "Mode"),
                copy("实测/总样本", "Field / Total"),
                copy("最新结论", "Verdict"),
                copy("四桶 P50/P75/P90 (主动 | 等待 | 后台 | 总交期, 秒)", "4-Bucket P50/P75/P90 (Active | Wait | Bg | Total, s)"),
                copy("动态负荷告警", "Load Alert"),
                copy("成本偏差（197B 审批前参考）", "Cost Variance (Pre-197B)"),
                copy("未验证缺口", "Open Gaps"),
                ...(canWrite ? [copy("操作", "Actions")] : []),
              ]}
              rows={(d.campaigns ?? []).map((c: Row) => {
                const snap = c.latest_snapshot;
                const bp = snap?.bucket_percentiles_json;
                const cap = snap?.capacity_sla_comparison_json;
                const gaps = Array.isArray(snap?.unverified_gaps_json) ? snap.unverified_gaps_json : [];
                const capRatio =
                  cap?.projected_utilization_ratio !== null && cap?.projected_utilization_ratio !== undefined
                    ? `${(Number(cap.projected_utilization_ratio) * 100).toFixed(1)}%`
                    : "—";
                const rowCells = [
                  <span key={c.id} className="code">{c.campaign_code}</span>,
                  c.warehouse_code ?? c.warehouse_id,
                  <Tag key="mode" tone={c.evidence_mode === "real_physical_trial" ? "blue" : "gray"}>{c.evidence_mode}</Tag>,
                  `${c.field_observation_count ?? 0} / ${c.observation_count ?? 0}`,
                  <Tag
                    key="verdict"
                    tone={
                      c.readiness_verdict === "READY_FOR_197B_BUSINESS_REVIEW"
                        ? "green"
                        : c.readiness_verdict === "DRIFT_ALERT"
                          ? "red"
                          : "blue"
                    }
                  >
                    {c.readiness_verdict}
                  </Tag>,
                  bp
                    ? copy(
                        `主动 ${fmtBucket(bp.active_labor)} | 等待 ${fmtBucket(bp.non_parallel_wait)} | 后台 ${fmtBucket(bp.background_system)} | 总 ${fmtBucket(bp.total_lead)}`,
                        `Active ${fmtBucket(bp.active_labor)} | Wait ${fmtBucket(bp.non_parallel_wait)} | Bg ${fmtBucket(bp.background_system)} | Total ${fmtBucket(bp.total_lead)}`,
                      )
                    : copy("未计算", "Not computed"),
                  cap ? `${cap.alert_level ?? "unknown"} (${capRatio})` : copy("未计算", "Not computed"),
                  fmtCostSummary(snap?.cost_variance_json, canViewCost, isZh),
                  snap ? copy(`${gaps.length} 项 (${stamp(snap.computed_at)})`, `${gaps.length} item(s) (${stamp(snap.computed_at)})`) : "—",
                ];
                if (canWrite) {
                  const busy = computingId === c.id;
                  rowCells.push(
                    <button
                      key="compute"
                      type="button"
                      className="button sm"
                      disabled={busy}
                      onClick={async () => {
                        if (computingId === c.id) return;
                        setComputingId(c.id);
                        setErr(undefined);
                        try {
                          const out = await request(`/staff/admin/labor-verification/campaigns/${c.id}/compute`, "POST", {});
                          setNotice(copy(`快照已生成（结论：${out.readiness_verdict}；正式批准归口：${out.commercial_approval_owner}）。`, `Snapshot computed (verdict: ${out.readiness_verdict}; approval owner: ${out.commercial_approval_owner}).`));
                          overview.reload();
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        } finally {
                          setComputingId(null);
                        }
                      }}
                    >
                      {busy ? copy("重算中…", "Computing…") : copy("重算统计快照", "Recompute snapshot")}
                    </button>,
                  );
                }
                return rowCells;
              })}
              empty={copy("暂无工时与动态负荷复验活动。", "No labor or capacity verification campaigns yet.")}
            />
          </Panel>
        </>
      )}
    </>
  );
}
