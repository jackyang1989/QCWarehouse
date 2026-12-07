"use client";

import { useState } from "react";
import { ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

function fmtBucket(bucket: Row | undefined | null) {
  if (!bucket || bucket.p50_sec === null || bucket.p50_sec === undefined) return "—";
  return `${bucket.p50_sec} / ${bucket.p75_sec ?? "—"} / ${bucket.p90_sec ?? "—"}`;
}

function fmtCostSummary(cost: Row | undefined | null, canViewCost: boolean) {
  if (!cost) return "未计算";
  if (cost.redacted || !canViewCost) return "已脱敏（仅财务/超管可见）";
  if (cost.cost_basis === "unknown") return "unknown（无已发布成本模型）";
  return `${cost.currency ?? "USD"} ${(Number(cost.estimated_unit_total_cents ?? 0) / 100).toFixed(2)}/件（人工 ${cost.actual_p75_labor_unit_cents ?? "—"}¢）`;
}

export function AdminDispatchVerificationDesk({ actor }: { actor: Row }) {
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
        <h1>排班调度与真实工时/动态负荷/成本复验（PAGE-M36 · TASK-199B）</h1>
        <p className="muted">
          区分人工主动工时、不可并行等待、后台系统耗时与总交期四桶 P50/P75/P90 统计；隔离软件基准永远标为 PENDING_REAL_WAREHOUSE_TRIALS，商业定价与 SLA 正式批准留归 TASK-197B。
        </p>
      </div>

      {!canWrite && (
        <p className="notice" role="status">
          当前角色仅具只读查看权限（可复核四桶分位、负荷告警与{canViewCost ? "成本偏差" : "脱敏摘要"}；新建活动、补录观测与重算快照仅限仓库管理员或超级管理员）。
        </p>
      )}
      {overview.error && <ErrorBlock error={overview.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !overview.error && <p role="status">正在加载工时与负荷复验活动…</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label="工时负荷复验概览">
            <div className="metric">
              <span>复验活动总数</span>
              <strong>{(d.campaigns ?? []).length}</strong>
              <small>含隔离基准与实仓样品试验</small>
            </div>
            <div className="metric">
              <span>待实仓验证</span>
              <strong>
                {(d.campaigns ?? []).filter((c: Row) => c.readiness_verdict === "PENDING_REAL_WAREHOUSE_TRIALS").length}
              </strong>
              <small>诚实记录未验证项，禁止伪造通过</small>
            </div>
            <div className="metric">
              <span>成本偏差可见性</span>
              <strong>
                <Tag tone={canViewCost ? "green" : "gray"}>{canViewCost ? "已授权查看成本明细" : "成本已脱敏"}</Tag>
              </strong>
              <small>商业审批归口：{d.commercial_approval_owner ?? "TASK-197B"}</small>
            </div>
          </div>

          {canWrite && (
            <>
              <Panel title="新建工时与动态负荷复验活动">
                <Form
                  label="创建复验活动"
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
                    setNotice(`已创建复验活动 ${res.campaign?.campaign_code}（状态：${res.campaign?.readiness_verdict}）。`);
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label>活动编号<input name="campaign_code" placeholder="如 VERIF_2026_Q4" required /></label>
                    <label>证据模式
                      <select name="evidence_mode" defaultValue="isolated_benchmark">
                        <option value="isolated_benchmark">isolated_benchmark（隔离软件基准，不可签实仓结论）</option>
                        <option value="real_physical_trial">real_physical_trial（真实物理样品与设备实测）</option>
                      </select>
                    </label>
                  </div>
                  <div className="grid two">
                    <label>中文标题<input name="title_zh" required /></label>
                    <label>英文标题<input name="title_en" required /></label>
                  </div>
                  <div className="grid two">
                    <label>仓库 UUID<input name="warehouse_id" required /></label>
                    <label>目标总样本数<input name="target_sample_size" type="number" defaultValue={10} min={1} /></label>
                  </div>
                  <div className="grid two">
                    <label>每工序最小实测样本<input name="min_samples_per_activity" type="number" defaultValue={3} min={1} /></label>
                    <span className="muted">商业审批归口：{d.commercial_approval_owner ?? "TASK-197B"}</span>
                  </div>
                </Form>
              </Panel>

              <Panel title="补录复验工时观测（支持关联 labor_time_event 或现场实测）">
                <Form
                  label="录入工时观测"
                  run={async (f) => {
                    setErr(undefined);
                    const cid = text(f, "campaign_id").trim();
                    const evId = text(f, "labor_time_event_id").trim();
                    const payload: Record<string, unknown> = {};
                    const compCode = text(f, "complexity_code").trim();
                    if (compCode) payload.complexity_code = compCode;

                    if (evId) {
                      // When linking a recorded labor_time_event, NEVER inject default timing values into immutable evidence.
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
                    setNotice("工时观测已追加写入不可变复验明细。");
                    overview.reload();
                  }}
                >
                  <div className="grid two">
                    <label>复验活动
                      <select name="campaign_id" required>
                        <option value="">请选择复验活动</option>
                        {(d.campaigns ?? []).map((c: Row) => (
                          <option key={c.id} value={c.id}>{c.campaign_code} ({c.evidence_mode})</option>
                        ))}
                      </select>
                    </label>
                    <label>关联 labor_time_event UUID（填写时以事件实录为准）
                      <input name="labor_time_event_id" placeholder="留空则按下方手工录入" />
                    </label>
                  </div>
                  <div className="grid two">
                    <label>工序代码（未填事件 UUID 时使用）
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
                    <label>复杂度档位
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
                    <label>人工主动工时（秒，关联事件时留空）<input name="active_labor_seconds" type="number" min={0} placeholder="手工模式填写" /></label>
                    <label>不可并行等待（秒，可选）<input name="non_parallel_wait_seconds" type="number" min={0} placeholder="可选" /></label>
                  </div>
                  <div className="grid two">
                    <label>后台系统耗时（秒，可选）<input name="background_system_seconds" type="number" min={0} placeholder="可选" /></label>
                    <label>物理样品编号（实测必填）<input name="physical_sample_ref" placeholder="如 SAMPLE-SHIRT-001" /></label>
                  </div>
                  <div className="grid two">
                    <label>已审批设备 UUID（设备/工位至少填一项）<input name="device_id" /></label>
                    <label>有效工位 UUID（设备/工位至少填一项）<input name="workstation_id" /></label>
                  </div>
                </Form>
              </Panel>
            </>
          )}

          <Panel title="复验活动、四桶 P50/P75/P90、动态负荷与成本偏差">
            <Table
              headers={[
                "活动编号",
                "仓库",
                "模式",
                "实测/总样本",
                "最新结论",
                "四桶 P50/P75/P90 (主动 | 等待 | 后台 | 总交期, 秒)",
                "动态负荷告警",
                "成本偏差（197B 审批前参考）",
                "未验证缺口",
                ...(canWrite ? ["操作"] : []),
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
                    ? `主动 ${fmtBucket(bp.active_labor)} | 等待 ${fmtBucket(bp.non_parallel_wait)} | 后台 ${fmtBucket(bp.background_system)} | 总 ${fmtBucket(bp.total_lead)}`
                    : "未计算",
                  cap ? `${cap.alert_level ?? "unknown"} (${capRatio})` : "未计算",
                  fmtCostSummary(snap?.cost_variance_json, canViewCost),
                  snap ? `${gaps.length} 项 (${stamp(snap.computed_at)})` : "—",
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
                          setNotice(`快照已生成（结论：${out.readiness_verdict}；正式批准归口：${out.commercial_approval_owner}）。`);
                          overview.reload();
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        } finally {
                          setComputingId(null);
                        }
                      }}
                    >
                      {busy ? "重算中…" : "重算统计快照"}
                    </button>,
                  );
                }
                return rowCells;
              })}
              empty="暂无工时与动态负荷复验活动。"
            />
          </Panel>
        </>
      )}
    </>
  );
}
