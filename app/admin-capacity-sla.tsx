"use client";

import { useState } from "react";
import { useLocale } from "./locale-context";
import { Action, ErrorBlock, Field, Form, Panel, request, Select, Table, Tag, text, useLoad } from "./ui";
import type { Actor } from "../packages/core/common";

type Row = Record<string, any>;

const ALERT_TONE: Record<string, "green" | "yellow" | "red" | "blue" | "gray"> = {
  normal: "green",
  warn_70: "yellow",
  review_85: "red",
  pause_heavy_95: "red",
};

const SLA_STATUS_TONE: Record<string, "green" | "yellow" | "red" | "blue" | "gray"> = {
  active: "green",
  extended: "blue",
  paused: "yellow",
  manual_review_required: "red",
  pending_start: "gray",
  met: "green",
  breached: "red",
  cancelled: "gray",
};

export function AdminCapacitySlaPanel({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<Row | null>(null);
  const [compareSampleOut, setCompareSampleOut] = useState<{ l1?: Row; l4?: Row } | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string>("");
  const [banner, setBanner] = useState("");
  const [actionError, setActionError] = useState("");

  const dashboardLoad = useLoad("/staff/admin/capacity/dashboard?days=7");
  const policiesLoad = useLoad("/staff/admin/capacity/policies");
  const detailLoad = useLoad(selectedPolicyId ? `/staff/admin/capacity/policies/${selectedPolicyId}` : null);
  const orderSlaLoad = useLoad(selectedOrderId ? `/staff/admin/orders/${selectedOrderId}/sla` : null);

  const canEdit = actor.roles.some((r) => r === "super_admin" || r === "warehouse_admin" || r === "finance");
  const canReview = actor.roles.some((r) => r === "super_admin" || r === "reviewer");

  const dashboard = dashboardLoad.data as Row | undefined;
  const policies = ((policiesLoad.data as Row | undefined)?.policies as Row[] | undefined) ?? [];
  const livePolicyId = policiesLoad.data?.production_publication?.policy_id;
  const policyDetail = detailLoad.data as Row | undefined;
  const activePolicy = (policyDetail?.policy as Row | undefined) ?? policies[0] ?? null;
  const versions = (policyDetail?.versions as Row[] | undefined) ?? [];
  const commitments = ((dashboard?.commitments as Row[] | undefined) ?? []) as Row[];
  const orderSla = orderSlaLoad.data as Row | undefined;

  function reloadAll() {
    dashboardLoad.reload();
    policiesLoad.reload();
    if (selectedPolicyId) detailLoad.reload();
    if (selectedOrderId) orderSlaLoad.reload();
  }

  async function runBenchmarkComparison() {
    setActionError("");
    try {
      const [l1, l4] = await Promise.all([
        request("/staff/admin/capacity/simulate", "POST", {
          policy_id: activePolicy?.id,
          complexity_code: "L1",
          quantity: 50,
          service_mode: "batch_standard",
          module_codes: ["M01"],
          photo_shots_per_unit: 3,
        }) as Promise<Row>,
        request("/staff/admin/capacity/simulate", "POST", {
          policy_id: activePolicy?.id,
          complexity_code: "L4",
          quantity: 50,
          service_mode: "compare_horizontal",
          module_codes: ["M01", "M03", "M08", "M09", "M10"],
          measurement_coverage_qty: 50,
          measurement_points_per_unit: 12,
          photo_shots_per_unit: 8,
          video_seconds_per_unit: 30,
          compare_group_size: 3,
          golden_sample_calls: 2,
        }) as Promise<Row>,
      ]);
      setCompareSampleOut({ l1, l4 });
      setBanner(
        copy(
          "已完成 50 件 L1 标准批 vs 50 件 L4 锁定横向对比同规模不同交期对比试算。",
          "Completed 50-unit L1 standard vs 50-unit L4 locked compare workload & SLA comparison.",
        ),
      );
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : copy("对比试算失败", "Benchmark simulation failed"));
    }
  }

  return (
    <div className="desk-stack">
      <Panel
        title={copy("仓库有效产能与动态 SLA 引擎（§11 / §58 / E405–E407）", "Effective Warehouse Capacity & Dynamic SLA Engine (§11 / §58 / E405–E407)")}
        subtitle={copy(
          "基于班次净有效工时（扣减休息/开班准备/任务切换）、复杂度/模块/测量拍照负荷、QA 与机位瓶颈、70%/85%/95% 阈值与法定工作日截止历自动计算。",
          "Computes net shift minutes (deducting breaks, prep, and task switches), workload across complexity/modules/photos, QA/rig bottlenecks, 70%/85%/95% alert thresholds, and business-day due dates.",
        )}
        badge={
          <div className="actions">
            {canEdit && (
              <Action
                sm
                primary
                run={async () => {
                  setActionError("");
                  const res = (await request("/staff/admin/capacity/seed", "POST", {})) as Row;
                  setBanner(
                    copy(
                      `Seed ${String(res.seed_version)}：新增 ${String(res.inserted_counts?.policies ?? 0)} 条策略，跳过 ${String(res.skipped_existing_counts?.policies ?? 0)} 条。`,
                      `Seed ${String(res.seed_version)}: inserted ${String(res.inserted_counts?.policies ?? 0)} policy(ies), skipped ${String(res.skipped_existing_counts?.policies ?? 0)}.`,
                    ),
                  );
                  reloadAll();
                }}
              >
                {copy("初始化产能与 SLA 暂估策略", "Initialize Provisional Capacity/SLA Policies")}
              </Action>
            )}
            <button type="button" className="button sm" onClick={runBenchmarkComparison}>
              {copy("运行 50 件 L1 vs L4 交期差异对比", "Run 50-Unit L1 vs L4 Comparison")}
            </button>
          </div>
        }
      >
        {dashboardLoad.error && <ErrorBlock error={dashboardLoad.error} />}
        {policiesLoad.error && <ErrorBlock error={policiesLoad.error} />}
        {actionError && <ErrorBlock error={actionError} />}
        {banner && (
          <div className="notice" role="status" style={{ marginBottom: 12 }}>
            {banner}
          </div>
        )}

        {dashboard?.warehouse && (
          <div className="metric-grid" style={{ marginBottom: 14 }}>
            <div className="metric-card">
              <span className="muted small">{copy("当前目标仓 / 时区 / 截单线", "Warehouse / Timezone / Cutoff")}</span>
              <strong>{String(dashboard.warehouse.warehouse_code)} · {String(dashboard.warehouse.timezone)}</strong>
              <span className="small muted">
                {copy("收货截单", "Receiving cutoff")} {String(dashboard.warehouse.cutoff_receiving_time)} · {copy("排班来源：", "Shift source: ")}{String(dashboard.warehouse.shift_source)}
              </span>
            </div>
            <div className="metric-card">
              <span className="muted small">{copy("日净有效产能（瓶颈最小值）", "Net Daily Capacity (Bottleneck Min)")}</span>
              <strong>{Math.round(Number(dashboard.warehouse.effective_daily_capacity_minutes ?? 0))} {copy("min/天", "min/day")}</strong>
              <span className="small muted">
                {copy("检验", "Inspect")} {Math.round(Number(dashboard.warehouse.effective_inspector_daily_minutes ?? 0))}m · QA {Math.round(Number(dashboard.warehouse.effective_qa_daily_minutes ?? 0))}m · {copy("拍台", "Rigs")} {String(dashboard.warehouse.active_photo_rigs)}
              </span>
            </div>
            <div className="metric-card">
              <span className="muted small">{copy("当前在手积压与利用率", "Open Backlog & Utilization")}</span>
              <strong>
                {(Number(dashboard.current_utilization_ratio ?? 0) * 100).toFixed(1)}% ({Math.round(Number(dashboard.warehouse.open_backlog_minutes ?? 0))}m)
              </strong>
              <Tag tone={ALERT_TONE[String(dashboard.current_alert_level)] ?? "gray"}>{String(dashboard.current_alert_level)}</Tag>
            </div>
            <div className="metric-card">
              <span className="muted small">{copy("策略数据源与准出状态", "Provenance & Calibration Status")}</span>
              <strong>{String(dashboard.policy?.model_provenance ?? "estimated_baseline")}</strong>
              <Tag tone={dashboard.policy?.model_provenance === "estimated_baseline" ? "yellow" : "green"}>
                {dashboard.policy?.model_provenance === "estimated_baseline"
                  ? copy("未实测草稿（需 199B 实测校准）", "Uncalibrated draft (needs 199B real data)")
                  : copy("已含实测样本校准", "Calibrated with measured shifts")}
              </Tag>
            </div>
          </div>
        )}

        {compareSampleOut?.l1 && compareSampleOut?.l4 && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <strong>{copy("同数量不同负荷对比：", "Same-qty workload comparison:")}</strong>{" "}
            {copy(
              `50 件 L1 标准批 → 总工作量 ${String(compareSampleOut.l1.workload.total_workload_minutes)} 分钟，瓶颈`,
              `50× L1 standard batch → ${String(compareSampleOut.l1.workload.total_workload_minutes)} min total workload, bottleneck`,
            )}{" "}
            <span className="code">{String(compareSampleOut.l1.bottleneck.bottleneck_stage)}</span>
            {copy(
              `，预计 ${String(compareSampleOut.l1.sla_decision.estimated_business_days)} 个工作日，人工复核：${String(compareSampleOut.l1.sla_decision.manual_sla_required)}；`,
              `, est. ${String(compareSampleOut.l1.sla_decision.estimated_business_days)} business day(s), manual review: ${String(compareSampleOut.l1.sla_decision.manual_sla_required)};`,
            )}
            <br />
            {copy(
              `50 件 L4 横向对比+全测+拍摄 → 总工作量 ${String(compareSampleOut.l4.workload.total_workload_minutes)} 分钟，瓶颈`,
              `50× L4 compare + full measurement + capture → ${String(compareSampleOut.l4.workload.total_workload_minutes)} min total workload, bottleneck`,
            )}{" "}
            <span className="code">{String(compareSampleOut.l4.bottleneck.bottleneck_stage)}</span>
            {copy(
              `，锁组依赖：${String(compareSampleOut.l4.dependencies.dependency_locked)}，预计 ${String(compareSampleOut.l4.sla_decision.estimated_business_days)} 个工作日，强制转人工交期确认：${String(compareSampleOut.l4.sla_decision.manual_sla_required)}。`,
              `, group-locked: ${String(compareSampleOut.l4.dependencies.dependency_locked)}, est. ${String(compareSampleOut.l4.sla_decision.estimated_business_days)} business day(s), manual SLA required: ${String(compareSampleOut.l4.sla_decision.manual_sla_required)}.`,
            )}
          </div>
        )}
      </Panel>

      <Panel
        title={copy("1. 产能与 SLA 策略版本治理（SoD 双人审批）", "1. Capacity & SLA Policy Versions (SoD Dual Control)")}
        subtitle={copy(
          "独立审核先冻结策略版本。正式启用同时要求有效商业批准和 TASK-243 对价表与 SLA 的独立签收。",
          "Independent review freezes a policy revision; production activation additionally requires commercial approval and TASK-243 pricing/SLA sign-off.",
        )}
      >
        <Table
          headers={[copy("策略编码", "Code"), copy("名称", "Name"), copy("数据口径", "Provenance"), copy("审批状态", "Status"), copy("预警/复核/重单阈值", "Warn / Review / Pause"), copy("操作", "Action")]}
          empty={copy("暂无策略，请先点击上方初始化。", "No policies found. Click initialize above.")}
          rows={policies.map((r) => {
            const isAuthor = r.created_by === actor.id || r.submitted_by === actor.id;
            return [
              <span key="c" className="code">{String(r.policy_code)}</span>,
              <strong key="n" className="small">{String(isZh ? r.name_zh : (r.name_en ?? r.name_zh))}</strong>,
              <Tag key="p" tone={r.model_provenance === "estimated_baseline" ? "yellow" : "green"}>{String(r.model_provenance)}</Tag>,
              <Tag key="s" tone={r.status === "published" ? "green" : r.status === "in_review" ? "blue" : "yellow"}>
                {livePolicyId === r.id ? copy("正式 SLA 已启用", "Live SLA Active") : `${String(r.status)} · v${String(r.current_version)}`}
              </Tag>,
              <span key="t" className="small">
                {`${Math.round(Number(r.warn_utilization_pct) * 100)}% / ${Math.round(Number(r.review_utilization_pct) * 100)}% / ${Math.round(Number(r.pause_heavy_intake_pct) * 100)}%`}
              </span>,
              <div key="op" className="actions">
                <button type="button" className="button sm" onClick={() => setSelectedPolicyId(String(r.id))}>
                  {copy("查看详情", "Inspect")}
                </button>
                {canEdit && r.status === "draft" && (
                  <Action
                    sm
                    run={async () => {
                      await request(`/staff/admin/capacity/policies/${r.id}/submit`, "POST", {});
                      reloadAll();
                    }}
                  >
                    {copy("提交审核", "Submit Review")}
                  </Action>
                )}
                {canReview && r.status === "in_review" && !isAuthor && (
                  <Action
                    sm
                    primary
                    run={async () => {
                      await request(`/staff/admin/capacity/policies/${r.id}/publish`, "POST", {
                        publication_scope: "sandbox_acceptance",
                        note: "Approved in Admin panel",
                      });
                      reloadAll();
                    }}
                  >
                    {copy("审批发布（沙盘）", "Approve (Sandbox)")}
                  </Action>
                )}
                {actor.roles.includes("super_admin") && r.latest_published_version_id && (
                  <Action sm run={async () => {
                    await request(`/staff/admin/capacity/policies/${r.id}/publish`, "POST", { publication_scope: "production" });
                    reloadAll();
                  }}>{copy("启用已签收的价表与 SLA", "Activate Signed Policy")}</Action>
                )}
              </div>,
            ];
          })}
        />

        {activePolicy && (
          <div style={{ marginTop: 14 }}>
            <Form
              key={`${String(activePolicy.id)}-${String(activePolicy.current_version)}-${String(activePolicy.updated_at)}`}
              label={canEdit ? copy("保存为新草稿版本", "Save New Draft Revision") : copy("只读", "Read-only")}
              disabled={!canEdit}
              inline
              run={async (fd) => {
                if (!canEdit) return;
                setActionError("");
                await request("/staff/admin/capacity/policies", "POST", {
                  id: activePolicy.id,
                  warehouse_id: activePolicy.warehouse_id ?? null,
                  policy_code: text(fd, "policy_code"),
                  name_zh: text(fd, "name_zh"),
                  name_en: text(fd, "name_en"),
                  description_zh: activePolicy.description_zh ?? "",
                  description_en: activePolicy.description_en ?? "",
                  effective_inspector_utilization: Number(text(fd, "effective_inspector_utilization")),
                  effective_qa_utilization: Number(text(fd, "effective_qa_utilization")),
                  default_daily_inspector_minutes: Number(text(fd, "default_daily_inspector_minutes")),
                  default_daily_qa_minutes: Number(text(fd, "default_daily_qa_minutes")),
                  default_workstation_slots: Number(text(fd, "default_workstation_slots")),
                  default_photo_rig_slots: Number(text(fd, "default_photo_rig_slots")),
                  daily_break_minutes_per_shift: Number(text(fd, "daily_break_minutes_per_shift")),
                  daily_prep_minutes_per_shift: Number(text(fd, "daily_prep_minutes_per_shift")),
                  task_switch_overhead_minutes: Number(text(fd, "task_switch_overhead_minutes")),
                  qa_bottleneck_ratio: Number(text(fd, "qa_bottleneck_ratio")),
                  upload_queue_buffer_minutes: Number(text(fd, "upload_queue_buffer_minutes")),
                  base_rework_rate: Number(text(fd, "base_rework_rate")),
                  safety_buffer_pct: Number(text(fd, "safety_buffer_pct")),
                  safety_buffer_min_minutes: Number(text(fd, "safety_buffer_min_minutes")),
                  warn_utilization_pct: Number(text(fd, "warn_utilization_pct")),
                  review_utilization_pct: Number(text(fd, "review_utilization_pct")),
                  pause_heavy_intake_pct: Number(text(fd, "pause_heavy_intake_pct")),
                  manual_quote_workload_minutes: Number(text(fd, "manual_quote_workload_minutes")),
                  manual_quote_min_items: Number(text(fd, "manual_quote_min_items")),
                  complexity_profiles: activePolicy.complexity_profiles,
                  module_workload_profiles: activePolicy.module_workload_profiles,
                  service_mode_rules: activePolicy.service_mode_rules,
                  stage_weights: activePolicy.stage_weights,
                });
                setBanner(
                  copy(
                    `已更新策略 ${String(activePolicy.policy_code)} 草稿参数（完整保留仓库与矩阵配置）。`,
                    `Updated draft parameters for ${String(activePolicy.policy_code)} (warehouse and complexity matrices preserved).`,
                  ),
                );
                reloadAll();
              }}
            >
              <Field label={copy("策略编码", "Policy code")} name="policy_code" value={String(activePolicy.policy_code)} required />
              <Field label={copy("策略中文名", "Chinese name")} name="name_zh" value={String(activePolicy.name_zh)} required />
              <Field label={copy("策略英文名", "English name")} name="name_en" value={String(activePolicy.name_en)} required />
              <Field label={copy("日默认检验分钟（无排班回退）", "Default inspector min/day")} name="default_daily_inspector_minutes" type="number" value={String(activePolicy.default_daily_inspector_minutes)} />
              <Field label={copy("日默认 QA 分钟（无排班回退）", "Default QA min/day")} name="default_daily_qa_minutes" type="number" value={String(activePolicy.default_daily_qa_minutes)} />
              <Field label={copy("默认检验拍台席位数", "Default workstation slots")} name="default_workstation_slots" type="number" value={String(activePolicy.default_workstation_slots)} />
              <Field label={copy("默认摄影机位席位数", "Default photo rig slots")} name="default_photo_rig_slots" type="number" value={String(activePolicy.default_photo_rig_slots)} />
              <Field label={copy("每班休息扣减(分)", "Break deduction/shift (min)")} name="daily_break_minutes_per_shift" type="number" value={String(activePolicy.daily_break_minutes_per_shift)} />
              <Field label={copy("每班开班准备扣减(分)", "Prep deduction/shift (min)")} name="daily_prep_minutes_per_shift" type="number" value={String(activePolicy.daily_prep_minutes_per_shift)} />
              <Field label={copy("任务切换损耗(分/单)", "Task switch overhead (min/order)")} name="task_switch_overhead_minutes" type="number" step="0.5" value={String(activePolicy.task_switch_overhead_minutes)} />
              <Field label={copy("上传队列异步缓冲(分)", "Async upload queue buffer (min)")} name="upload_queue_buffer_minutes" type="number" step="1" value={String(activePolicy.upload_queue_buffer_minutes)} />
              <Field label={copy("基准返工预期 (0–0.8)", "Base rework rate (0–0.8)")} name="base_rework_rate" type="number" step="0.01" value={String(activePolicy.base_rework_rate)} />
              <Field label={copy("最小安全缓冲(分)", "Min safety buffer (min)")} name="safety_buffer_min_minutes" type="number" value={String(activePolicy.safety_buffer_min_minutes)} />
              <Field label={copy("检验员有效利用率 (0.2–1)", "Inspector utilization (0.2–1)")} name="effective_inspector_utilization" type="number" step="0.01" value={String(activePolicy.effective_inspector_utilization)} />
              <Field label={copy("QA 有效利用率 (0.2–1)", "QA utilization (0.2–1)")} name="effective_qa_utilization" type="number" step="0.01" value={String(activePolicy.effective_qa_utilization)} />
              <Field label={copy("QA 瓶颈放大系数 (>=1)", "QA bottleneck multiplier (>=1)")} name="qa_bottleneck_ratio" type="number" step="0.05" value={String(activePolicy.qa_bottleneck_ratio)} />
              <Field label={copy("安全缓冲比例 (0–1)", "Safety buffer pct (0–1)")} name="safety_buffer_pct" type="number" step="0.01" value={String(activePolicy.safety_buffer_pct)} />
              <Field label={copy("预警阈值 (默认 0.70)", "Warn threshold (default 0.70)")} name="warn_utilization_pct" type="number" step="0.01" value={String(activePolicy.warn_utilization_pct)} />
              <Field label={copy("转复核阈值 (默认 0.85)", "Review threshold (default 0.85)")} name="review_utilization_pct" type="number" step="0.01" value={String(activePolicy.review_utilization_pct)} />
              <Field label={copy("重单暂停阈值 (默认 0.95)", "Pause heavy intake (default 0.95)")} name="pause_heavy_intake_pct" type="number" step="0.01" value={String(activePolicy.pause_heavy_intake_pct)} />
              <Field label={copy("人工交期工作量上限(分)", "Manual SLA workload limit (min)")} name="manual_quote_workload_minutes" type="number" value={String(activePolicy.manual_quote_workload_minutes)} />
              <Field label={copy("人工交期触发件数阈值", "Manual SLA item count limit")} name="manual_quote_min_items" type="number" value={String(activePolicy.manual_quote_min_items)} />
            </Form>

            {versions.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <Table
                  headers={[copy("版本", "Version"), copy("状态", "State"), copy("作用域", "Scope"), copy("内容哈希", "Content Hash"), copy("复核人", "Reviewer"), copy("回滚", "Rollback")]}
                  empty={copy("暂无已发布不可变版本。", "No immutable policy versions published.")}
                  rows={versions.map((v) => [
                    `v${String(v.version)}`,
                    <Tag key="vs" tone={v.state === "PUBLISHED" ? "green" : "gray"}>{String(v.state)}</Tag>,
                    String(v.publication_scope),
                    <span key="vh" className="code">{`${String(v.content_hash).slice(0, 12)}…`}</span>,
                    String(v.reviewer_email ?? "—"),
                    canEdit ? (
                      <Action
                        key="vrb"
                        sm
                        run={async () => {
                          await request(`/staff/admin/capacity/policies/${activePolicy.id}/rollback`, "POST", {
                            target_version: Number(v.version),
                          });
                          reloadAll();
                        }}
                      >
                        {copy(`基于 v${String(v.version)} 回滚新建草稿`, `Roll back from v${String(v.version)}`)}
                      </Action>
                    ) : (
                      "—"
                    ),
                  ])}
                />
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel
        title={copy("2. 动态 SLA 与负荷沙盘模拟（Simulator）", "2. Dynamic SLA & Load Sandbox Simulator")}
        subtitle={copy(
          "支持传入复杂度、模块覆盖、测点数、拍/录时长、对比组大小与 Golden 样调用，输出分阶段工作量、瓶颈环节、70/85/95 负荷告警及工作日历预计完成时间。",
          "Simulate complexity, modules, measurement points, photo/video load, comparison group size, and golden sample calls to forecast stage workload, bottleneck, alerts, and due date.",
        )}
      >
        <Form
          label={copy("计算工作量与预计交期", "Calculate Workload & Estimated SLA")}
          inline
          run={async (fd) => {
            setActionError("");
            const mods = text(fd, "module_codes")
              .split(",")
              .map((x) => x.trim().toUpperCase())
              .filter(Boolean);
            const out = (await request("/staff/admin/capacity/simulate", "POST", {
              policy_id: activePolicy?.id,
              complexity_code: text(fd, "complexity_code"),
              quantity: Number(text(fd, "quantity")),
              parcel_count: Number(text(fd, "parcel_count")),
              service_mode: text(fd, "service_mode"),
              module_codes: mods.length > 0 ? mods : ["M01"],
              measurement_coverage_qty: Number(text(fd, "measurement_coverage_qty")),
              measurement_points_per_unit: Number(text(fd, "measurement_points_per_unit")),
              photo_shots_per_unit: Number(text(fd, "photo_shots_per_unit")),
              video_seconds_per_unit: Number(text(fd, "video_seconds_per_unit")),
              compare_group_size: Number(text(fd, "compare_group_size")),
              golden_sample_calls: Number(text(fd, "golden_sample_calls")),
            })) as Row;
            setSimResult(out);
          }}
        >
          <Select
            label={copy("产品复杂度 (L1–L5)", "Complexity (L1–L5)")}
            name="complexity_code"
            value="L2"
            choices={[
              { id: "L1", label: copy("L1 基础简款", "L1 Basic") },
              { id: "L2", label: copy("L2 常规服饰", "L2 Standard apparel") },
              { id: "L3", label: copy("L3 复杂结构", "L3 Complex garment") },
              { id: "L4", label: copy("L4 高密工艺（触发人工）", "L4 High-detail (manual SLA)") },
              { id: "L5", label: copy("L5 专项定制（触发人工）", "L5 Custom spec (manual SLA)") },
            ]}
          />
          <Field label={copy("检验件数", "Units")} name="quantity" type="number" value="20" required />
          <Field label={copy("包裹数", "Parcels")} name="parcel_count" type="number" value="2" required />
          <Select
            label={copy("服务模式", "Service mode")}
            name="service_mode"
            value="batch_standard"
            choices={[
              { id: "batch_standard", label: copy("batch_standard（允许独立就绪批次）", "batch_standard (Independent batches)") },
              { id: "compare_horizontal", label: copy("compare_horizontal（依赖锁组同出）", "compare_horizontal (Group-locked)") },
              { id: "golden_sample", label: copy("golden_sample（确认样锁定对照）", "golden_sample (Golden sample baseline)") },
            ]}
          />
          <Field label={copy("模块列表 (逗号分隔 M01–M11)", "Modules (comma-separated M01–M11)")} name="module_codes" value="M01,M02,M08" />
          <Field label={copy("测量覆盖件数 (0=按全单)", "Measured qty (0 = all units)")} name="measurement_coverage_qty" type="number" value="10" />
          <Field label={copy("每件测点数", "Points per unit")} name="measurement_points_per_unit" type="number" value="5" />
          <Field label={copy("每件精拍张数", "Photos per unit")} name="photo_shots_per_unit" type="number" value="4" />
          <Field label={copy("每件短视频(秒)", "Video sec per unit")} name="video_seconds_per_unit" type="number" value="10" />
          <Field label={copy("横向对比组规模", "Comparison group size")} name="compare_group_size" type="number" value="0" />
          <Field label={copy("Golden 样调用次数", "Golden sample calls")} name="golden_sample_calls" type="number" value="0" />
        </Form>

        {simResult && (
          <div className="notice" style={{ marginTop: 12 }}>
            <div>
              <strong>{copy("工作量合计：", "Total workload: ")}</strong>
              {copy(
                `${String(simResult.workload.total_workload_minutes)} 分钟（有效作业 ${String(simResult.workload.active_inspection_minutes)}m · QA 审核 ${String(simResult.workload.qa_review_minutes)}m · 异步上传排队 ${String(simResult.workload.async_upload_buffer_minutes)}m · 安全缓冲 ${String(simResult.workload.safety_buffer_minutes)}m）`,
                `${String(simResult.workload.total_workload_minutes)} min (Inspection ${String(simResult.workload.active_inspection_minutes)}m · QA ${String(simResult.workload.qa_review_minutes)}m · Upload buffer ${String(simResult.workload.async_upload_buffer_minutes)}m · Safety buffer ${String(simResult.workload.safety_buffer_minutes)}m)`,
              )}
            </div>
            <div>
              <strong>{copy("瓶颈与告警：", "Bottleneck & Alert: ")}</strong>
              {copy("主瓶颈", "Bottleneck")} <span className="code">{String(simResult.bottleneck.bottleneck_stage)}</span> · {copy("综合利用率", "Utilization")} {(Number(simResult.bottleneck.total_utilization_ratio) * 100).toFixed(1)}% ·{" "}
              <Tag tone={ALERT_TONE[String(simResult.bottleneck.capacity_alert_level)] ?? "gray"}>{String(simResult.bottleneck.capacity_alert_level)}</Tag>
              {" · "}{copy("口径：", "Provenance: ")}<Tag tone={simResult.is_draft_uncalibrated ? "yellow" : "green"}>{String(simResult.provenance)}</Tag>
            </div>
            <div>
              <strong>{copy("依赖与交期判定：", "Dependencies & SLA: ")}</strong>
              {copy("依赖锁定", "Locked")} {String(simResult.dependencies.dependency_locked)} · {copy("预计", "Est.")} {String(simResult.sla_decision.estimated_business_days)} {copy("个工作日（预计完成", "business day(s) (est. due")} {" "}
              <span className="code">{String(simResult.sla_decision.estimated_due_at)}</span>{copy("）· 人工交期：", ") · Manual SLA: ")}{String(simResult.sla_decision.manual_sla_required)}
              {simResult.sla_decision.manual_sla_reasons?.length > 0 ? ` (${simResult.sla_decision.manual_sla_reasons.join("; ")})` : ""}
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title={copy("3. 订单 SLA 时钟承诺与暂停/延展记录（保护 sla_started_at 不可变）", "3. Order SLA Clock Commitments & Pause/Extend History (Immutable sla_started_at)")}
        subtitle={copy(
          "支持按订单查看承诺批次、独立先就绪子批、暂停顺延（T32）、人工延期与审计事件。",
          "Inspect per-order commitments, early-ready batches, pause shifts (T32), manual extensions, and audit events.",
        )}
      >
        <Table
          headers={[copy("订单号", "Order No."), copy("批次/组", "Batch/Group"), copy("类型", "Kind"), copy("状态", "Status"), copy("工作量(分)", "Workload (m)"), copy("主瓶颈", "Bottleneck"), copy("当前承诺交期", "Current Due"), copy("控制", "Controls")]}
          empty={copy("暂无持久化订单 SLA 承诺记录。", "No persisted order SLA commitments.")}
          rows={commitments.map((r) => [
            <span key="o" className="code">{String(r.order_public_no)}</span>,
            String(r.batch_key),
            String(r.commitment_kind),
            <Tag key="st" tone={SLA_STATUS_TONE[String(r.status)] ?? "gray"}>{String(r.status)}</Tag>,
            String(r.estimated_workload_minutes),
            String(r.bottleneck_stage),
            String(r.current_due_at ?? "—"),
            <div key="op" className="actions">
              <button type="button" className="button sm" onClick={() => setSelectedOrderId(String(r.order_id))}>
                {copy("事件日志", "Events")}
              </button>
              {canEdit && r.status === "active" && (
                <Action
                  sm
                  run={async () => {
                    await request(`/staff/admin/sla/${r.id}/pause`, "POST", {
                      reason: "Customer sample clarification / warehouse pause from Admin desk",
                      notify_customer: true,
                    });
                    reloadAll();
                  }}
                >
                  {copy("暂停计时", "Pause")}
                </Action>
              )}
              {canEdit && r.status === "paused" && (
                <Action
                  sm
                  primary
                  run={async () => {
                    await request(`/staff/admin/sla/${r.id}/resume`, "POST", {
                      reason: "Blocker resolved; resuming SLA and shifting deadline",
                      notify_customer: true,
                    });
                    reloadAll();
                  }}
                >
                  {copy("恢复并顺延", "Resume & Shift")}
                </Action>
              )}
            </div>,
          ])}
        />

        {orderSlaLoad.error && <ErrorBlock error={orderSlaLoad.error} />}
        {orderSla?.events && (
          <div style={{ marginTop: 12 }}>
            <Table
              headers={[copy("时间", "Time"), copy("事件", "Event"), copy("原因", "Reason"), copy("顺延秒数", "Paused Sec"), copy("变更后交期", "New Due"), copy("通知客户", "Notified")]}
              empty={copy("暂无时钟审计事件。", "No SLA clock events recorded.")}
              rows={(orderSla.events as Row[]).map((e) => [
                String(e.created_at),
                <span key="et" className="code">{String(e.event_type)}</span>,
                String(e.reason),
                String(e.paused_delta_seconds ?? 0),
                String(e.new_due_at ?? "—"),
                e.customer_notified ? copy("是", "Yes") : copy("否", "No"),
              ])}
            />
          </div>
        )}
      </Panel>
    </div>
  );
}
