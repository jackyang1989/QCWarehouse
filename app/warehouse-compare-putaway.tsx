"use client";

import Link from "next/link";
import { useState } from "react";
import {
  Action,
  Empty,
  ErrorBlock,
  Field,
  Form,
  Panel,
  request,
  Select,
  Table,
  Tag,
  text,
  upload,
  useLoad,
  type Row,
} from "./ui";

function comparisonReviewReason(reason: string) {
  if (reason === "unit_unverified") return "单位缺失或不可换算";
  if (reason === "method_unverified") return "测量方法缺失或不一致";
  if (reason === "tolerance_unverified") return "封存公差不完整";
  return "缺少可信测量数据";
}

const BENCHMARK_TONES: Record<string, "green" | "yellow" | "blue" | "red" | "gray"> = {
  candidate: "yellow",
  qa_approved: "blue",
  sealed: "green",
  contract_pending_payment: "yellow",
  active: "green",
  frozen: "red",
  expired: "red",
  retired: "gray",
  retrieved: "gray",
};

export function WarehouseCompareDesk({ taskId, actor }: { taskId?: string; actor: Row }) {
  const queue = useLoad("/staff/compare/queue");
  const [selectedTaskId, setSelectedTaskId] = useState<string>(taskId ?? "");
  const effectiveTaskId = taskId ?? selectedTaskId;
  const desk = useLoad(effectiveTaskId ? `/staff/inspection-tasks/${effectiveTaskId}/compare` : null);
  const [evidenceMediaId, setEvidenceMediaId] = useState<string>("");
  const [sealPhotoMediaIds, setSealPhotoMediaIds] = useState<Record<string, string>>({});
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [notice, setNotice] = useState<string>("");

  const comparisonTasks: Row[] = Array.isArray(queue.data?.comparison_tasks) ? queue.data.comparison_tasks : [];
  const goldenBenchmarks: Row[] = Array.isArray(queue.data?.golden_benchmarks) ? queue.data.golden_benchmarks : [];

  return (
    <section style={{ display: "grid", gap: 14 }}>
      <Panel
        title="PAGE-H18 · 样品横向比较与确认样基准专席"
        subtitle="核验比较组成员身份齐套性、同条件可比性、并排测量差异、同框对比证据，以及确认样候选申报、独立QA批准、入柜封存与付费激活后受控调用/复封。"
        badge={
          <div className="actions">
            <Link className="button sm" href="/wh/putaway">
              上架移库与盘点 (H20)
            </Link>
            <Link className="button sm" href="/admin/label-templates">
              7类标签打印中心 (M25)
            </Link>
          </div>
        }
      >
        <div className="notice small">
          <strong>阶段边界说明：</strong>
          确认样在完成独立 QA 批准与专柜封存后进入 <span className="code">sealed</span>（候选封存态），<strong>不代表合同已付费激活</strong>；正式付费激活由
          <span className="code"> TASK-228</span> 负责，完整客户横向比较报告及付费基准后续匹配闭环由 <span className="code">TASK-216B / TASK-228B</span> 签收。
        </div>
        {notice && <div className="notice" style={{ marginTop: 8 }}>{notice}</div>}
        {queue.error && <ErrorBlock error={queue.error} />}
        {!queue.data && !queue.error && <p className="muted">正在读取比较组任务与确认样基准台账…</p>}

        {comparisonTasks.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <h3>待比较 / 对照组任务队列 ({comparisonTasks.length})</h3>
            <div className="actions" style={{ flexWrap: "wrap" }}>
              {comparisonTasks.map((ct: Row) => (
                <button
                  key={String(ct.id)}
                  type="button"
                  className={effectiveTaskId === ct.id ? "button sm primary" : "button sm"}
                  onClick={() => setSelectedTaskId(String(ct.id))}
                >
                  <span className="code">{ct.public_no}</span> · {ct.group_purpose} ({ct.member_count}件) ·{" "}
                  {ct.comparability_status ?? "待评估"}
                </button>
              ))}
            </div>
          </div>
        )}
      </Panel>

      {effectiveTaskId && desk.error && <ErrorBlock error={desk.error} />}
      {effectiveTaskId && desk.data && (
        <>
          <Panel
            title={`组别详情 · ${desk.data.task.public_no} (${desk.data.task.group_purpose})`}
            subtitle={`品类 ${desk.data.task.category_slug} · 齐套度 ${desk.data.ready_member_count}/${desk.data.expected_member_count}`}
            badge={
              <div className="actions">
                <Tag tone={desk.data.cross_category_detected ? "red" : "green"}>
                  {desk.data.cross_category_detected ? "跨品类禁止对比" : "同品类校验通过"}
                </Tag>
                {desk.data.cross_size_detected && (
                  <Tag tone="blue">跨尺码对比 · 需显式标注自然尺差不判缺陷</Tag>
                )}
                <Tag tone={desk.data.is_complete_set ? "green" : "yellow"}>
                  {desk.data.is_complete_set ? "全员已核身回读齐套" : "成员未齐/待回读"}
                </Tag>
              </div>
            }
          >
            <Table
              headers={["成员角色", "实物编码", "供应商", "品名 / SKU", "颜色 / 尺码", "品类", "照片数", "核身/保管状态", "扫码回读", "当前库位"]}
              rows={(desk.data.members ?? []).map((m: Row) => [
                m.is_reference ? <Tag key="r" tone="blue">确认样基准</Tag> : <Tag key="r" tone="gray">待比样本</Tag>,
                <strong key="c" className="code">{m.item_code ?? m.component_key}</strong>,
                m.supplier_alias ?? "—",
                `${m.product_name ?? "—"} / ${m.sku_code ?? "—"}`,
                `${m.color_label ?? "—"} / ${m.size_label ?? "—"}`,
                <span key="cat" className="code">{m.category_slug}</span>,
                String(Array.isArray(m.member_photos) ? m.member_photos.length : 0),
                `${m.identity_state} / ${m.custody_state}`,
                <Tag key="rb" tone={m.readback_verified ? "green" : "red"}>{m.readback_verified ? "已核验" : "未回读"}</Tag>,
                <span key="l" className="code">{m.location_code ?? "—"}</span>,
              ])}
            />
          </Panel>

          <Panel title="并排测量差异矩阵 · 已确认实测值">
            {(desk.data.diff_matrix ?? []).some((row: Row) => row.requires_review) &&
              <p role="alert">部分封存基准或实测方法待核对。请核实原始记录，未核实前只能登记不可比原因，不能确认可比或合格。</p>}
            {(desk.data.diff_matrix ?? []).length === 0 ? (
              <Empty>暂无数值测量差异数据，请先在质检工作台录入各样本实测数值。</Empty>
            ) : (
              <Table
                headers={[
                  "量测点",
                  ...(desk.data.members ?? []).map((m: Row) => (m.is_reference ? "封存基准 · " : "") + String(m.item_code ?? m.component_key)),
                  "最小 / 最大",
                  "极差 (Spread)",
                ]}
                rows={(desk.data.diff_matrix ?? []).map((row: Row) => [
                  <span key="k">
                    <strong>{row.zh}</strong> <span className="small muted code">({row.item_key})</span>
                  </span>,
                  ...(desk.data?.members ?? []).map((m: Row) => {
                    const v = row.values_by_member?.[m.component_key];
                    const delta = row.deviations_from_baseline?.[m.component_key];
                    const comparison = row.comparisons_by_member?.[m.component_key];
                    if (m.is_reference && row.original_baseline_value != null) return (
                      <span className="stack-xs" key={String(m.component_key)}>
                        <strong>{row.original_baseline_value} {row.baseline_unit || "单位待核"}</strong>
                        {row.baseline_method && <small>{row.baseline_method}</small>}
                        {row.baseline_review_reason ? <Tag tone="yellow">{comparisonReviewReason(row.baseline_review_reason)}</Tag>
                          : <small>换算基准 {row.baseline_value} {row.unit} · {row.tolerance_plus != null && row.tolerance_minus != null
                            ? `公差 +${row.tolerance_plus} / −${row.tolerance_minus} ${row.unit}` : "无封存公差，只显示差值"}</small>}
                      </span>
                    );
                    return (
                      <span key={String(m.component_key)} className="code">
                        {comparison ? `${comparison.actual_value} ${comparison.unit ?? "单位待核"}` : v != null ? `${v} ${row.unit}` : "待测"}
                        {delta != null ? ` (Δ${delta > 0 ? "+" : ""}${delta})` : ""}
                        {comparison?.comparison_status === "review_required" && <Tag tone="yellow">待裁决：{comparisonReviewReason(comparison.review_reason)}</Tag>}
                        {comparison?.comparison_status === "outside_tolerance" && <Tag tone="red">超出封存公差</Tag>}
                        {comparison?.comparison_status === "within_tolerance" && <Tag tone="green">封存公差内</Tag>}
                      </span>
                    );
                  }),
                  <span key="mm" className="code">
                    {row.min_val ?? "—"} / {row.max_val ?? "—"}
                  </span>,
                  <strong key="sp" className="code">
                    {row.spread !== null && row.spread !== undefined ? `${row.spread} ${row.unit}` : "—"}
                  </strong>,
                ])}
              />
            )}
          </Panel>

          <Panel title="同条件可比性评估 & 同框差异对比证据">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 12 }}>
              <Form
                label="提交可比性评估"
                run={async (f) => {
                  await request(`/staff/inspection-tasks/${effectiveTaskId}/compare/assessment`, "POST", {
                    same_lighting: text(f, "same_lighting") === "yes",
                    same_table_surface: text(f, "same_table_surface") === "yes",
                    same_tape_calibration: text(f, "same_tape_calibration") === "yes",
                    same_category_verified: text(f, "same_category_verified") === "yes",
                    size_variance_mode: text(f, "size_variance_mode"),
                    comparability_status: text(f, "comparability_status"),
                    incomparability_reason: text(f, "incomparability_reason") || null,
                    notes_zh: text(f, "notes_zh") || null,
                    notes_en: text(f, "notes_en") || null,
                  });
                  setNotice("可比性评估已持久化保存。");
                  desk.reload();
                  queue.reload();
                }}
              >
                <Select name="same_lighting" label="同一光源照明条件" value="yes" choices={[{ id: "yes", label: "是" }, { id: "no", label: "否" }]} />
                <Select name="same_table_surface" label="同一平铺台面" value="yes" choices={[{ id: "yes", label: "是" }, { id: "no", label: "否" }]} />
                <Select name="same_tape_calibration" label="同一校准量尺" value="yes" choices={[{ id: "yes", label: "是" }, { id: "no", label: "否" }]} />
                <Select name="same_category_verified" label="已核验同品类" value="yes" choices={[{ id: "yes", label: "是" }, { id: "no", label: "否" }]} />
                <Select
                  name="size_variance_mode"
                  label="尺码差异处理"
                  value="same_size"
                  choices={[
                    { id: "same_size", label: "同尺码直比" },
                    { id: "cross_size_natural_variance_noted", label: "跨尺码自然尺差显式备注" },
                    { id: "blocked_incomparable", label: "不可比已阻塞" },
                  ]}
                />
                <Select
                  name="comparability_status"
                  label="可比性裁决"
                  value="comparable"
                  choices={[
                    { id: "comparable", label: "同条件可比 (comparable)" },
                    { id: "comparable_with_size_note", label: "备注尺码差异后可比" },
                    { id: "incomparable_blocked", label: "不可比阻塞 (incomparable_blocked)" },
                  ]}
                />
                <Field name="incomparability_reason" label="不可比说明（阻塞时必填）" required={false} />
                <Field name="notes_zh" label="中文对比条件备注" required={false} />
                <Field name="notes_en" label="英文对比条件备注" required={false} />
              </Form>

              <div style={{ display: "grid", gap: 8 }}>
                <div className="card">
                  <strong>1. 勾选同框入镜样本（至少2件）并上传对比照片</strong>
                  <div className="actions" style={{ flexWrap: "wrap", marginTop: 6 }}>
                    {(desk.data.members ?? [])
                      .filter((m: Row) => Boolean(m.item_id))
                      .map((m: Row) => {
                        const mid = String(m.item_id);
                        const checked = selectedMemberIds.includes(mid);
                        return (
                          <button
                            key={mid}
                            type="button"
                            className={checked ? "button sm primary" : "button sm"}
                            onClick={() =>
                              setSelectedMemberIds((prev) =>
                                prev.includes(mid) ? prev.filter((x) => x !== mid) : [...prev, mid],
                              )
                            }
                          >
                            {m.item_code} {checked ? "✓" : ""}
                          </button>
                        );
                      })}
                  </div>
                  <label className="button sm" style={{ marginTop: 8, display: "inline-block", cursor: "pointer" }}>
                    {evidenceMediaId ? `已上传同框照 ${evidenceMediaId.slice(0, 8)}` : "上传同框对比原图"}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      style={{ display: "none" }}
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        try {
                          const uploadedId = await upload(file, "shot", { task_id: effectiveTaskId, component: "main" });
                          setEvidenceMediaId(uploadedId);
                          setNotice(`已上传同框对比原图 (${uploadedId.slice(0, 8)})`);
                        } catch (err) {
                          setNotice(`同框对比原图上传失败：${err instanceof Error ? err.message : "请重试"}`);
                        }
                      }}
                    />
                  </label>
                </div>

                <Form
                  label="登记同框差异对比证据"
                  run={async (f) => {
                    await request(`/staff/inspection-tasks/${effectiveTaskId}/compare/evidence`, "POST", {
                      media_asset_id: evidenceMediaId,
                      member_item_ids: selectedMemberIds,
                      check_key: text(f, "check_key") || null,
                      diff_summary_zh: text(f, "diff_summary_zh"),
                      diff_summary_en: text(f, "diff_summary_en") || null,
                      severity: text(f, "severity"),
                    });
                    setEvidenceMediaId("");
                    setNotice("同框差异对比证据已登记。");
                    desk.reload();
                  }}
                >
                  <Field name="check_key" label="关联量测点编码（选填）" required={false} />
                  <Field name="diff_summary_zh" label="客观差异说明（中文）" />
                  <Field name="diff_summary_en" label="客观差异说明（英文）" required={false} />
                  <Select
                    name="severity"
                    label="差异等级"
                    value="attention"
                    choices={[
                      { id: "attention", label: "一般差异关注 (attention)" },
                      { id: "material_issue", label: "显著实质差异 (material_issue)" },
                      { id: "uncertain", label: "存疑待复核 (uncertain)" },
                    ]}
                  />
                </Form>
              </div>
            </div>
          </Panel>
        </>
      )}

      <Panel
        title={`确认样基准候选、独立QA、入柜封存与调用追踪 (${goldenBenchmarks.length})`}
        subtitle="遵守职责分离：申报人与QA审核人不得为同一员工；封存仅达 sealed，实付合同后方可在 TASK-228 激活为 active。"
      >
        {goldenBenchmarks.length === 0 ? (
          <Empty>尚无确认样基准档案，可从已核身入库的实物提出候选基准。</Empty>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {goldenBenchmarks.map((gb: Row) => {
              const bid = String(gb.id);
              return (
                <div key={bid} className="card" style={{ display: "grid", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong className="code">{gb.benchmark_code}</strong> · 实物 <span className="code">{gb.item_code}</span> · v{gb.version}
                    </div>
                    <div className="actions">
                      <Tag tone={BENCHMARK_TONES[String(gb.state)] ?? "gray"}>{gb.state}</Tag>
                      {gb.seal_code && <Tag tone="blue">封条 {gb.seal_code}</Tag>}
                      {gb.vault_location_code && <Tag tone="gray">专柜 {gb.vault_location_code}</Tag>}
                      {gb.active_callout_task_id && <Tag tone="yellow">调用外借中</Tag>}
                    </div>
                  </div>
                  <div className="small muted">
                    发起人：{gb.proposed_by_name ?? gb.proposed_by} · 独立QA：{gb.qa_approved_by_name ?? "待审核"} · 封存人：{gb.sealed_by_name ?? "待封存"} · 规格哈希：
                    <span className="code">{String(gb.archived_measurement_spec_hash).slice(0, 12)}</span>
                  </div>
                  <div className="actions" style={{ flexWrap: "wrap" }}>
                    {gb.state === "candidate" && gb.proposed_by !== actor.id && (
                      <Action
                        primary
                        run={async () => {
                          await request(`/staff/golden-samples/${bid}/qa-approve`, "POST", {});
                          setNotice(`确认样基准 ${gb.benchmark_code} 已通过独立 QA 批准。`);
                          queue.reload();
                        }}
                      >
                        独立 QA 批准 (qa-approve)
                      </Action>
                    )}
                    {gb.state === "qa_approved" && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <label className="button sm" style={{ cursor: "pointer" }}>
                          {sealPhotoMediaIds[bid] ? `封存照片已传 ${sealPhotoMediaIds[bid]!.slice(0, 6)}` : "上传封存实拍图"}
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            style={{ display: "none" }}
                            onChange={async (e) => {
                              const file = e.target.files?.[0];
                              if (!file) return;
                              try {
                                const mid = await upload(file, "label_photo", { item_id: String(gb.item_id) });
                                setSealPhotoMediaIds((prev) => ({ ...prev, [bid]: mid }));
                                setNotice(`确认样封存照片已上传 (${mid.slice(0, 6)})`);
                              } catch (err) {
                                setNotice(`封存实拍图上传失败：${err instanceof Error ? err.message : "请重试"}`);
                              }
                            }}
                          />
                        </label>
                        <Form
                          inline
                          label="入柜封存"
                          run={async (f) => {
                            await request("/staff/golden-samples/seal", "POST", {
                              benchmark_id: bid,
                              vault_location_id: text(f, "vault_location_id"),
                              seal_photo_media_id: sealPhotoMediaIds[bid],
                              seal_code: text(f, "seal_code") || undefined,
                            });
                            setNotice(`基准 ${gb.benchmark_code} 已入柜封存（state = sealed，待 TASK-228 合同实付激活）。`);
                            queue.reload();
                          }}
                        >
                          <Field name="vault_location_id" label="专柜库位 UUID" />
                          <Field name="seal_code" label="封条码（留空自动生成）" required={false} />
                        </Form>
                      </div>
                    )}
                    {(gb.state === "sealed" || gb.state === "active") && (
                      <Action
                        run={async () => {
                          const pj = await request("/staff/print-jobs", "POST", {
                            label_type: "reference_seal",
                            target_ids: [bid],
                          });
                          setNotice(`已创建确认样封签打印任务 ${pj.job?.job_no ?? pj.id}（请扫封条码回读核验）。`);
                        }}
                      >
                        打印确认样封签 (reference_seal)
                      </Action>
                    )}
                    {gb.state === "active" && gb.active_callout_task_id && (
                      <Form
                        inline
                        label="归位复封"
                        run={async (f) => {
                          await request(`/staff/golden-samples/${bid}/reseal`, "POST", {
                            reseal_code: text(f, "reseal_code"),
                          });
                          setNotice(`基准 ${gb.benchmark_code} 已归位并换贴新封条。`);
                          queue.reload();
                        }}
                      >
                        <Field name="reseal_code" label="新封条条码" />
                      </Form>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>
    </section>
  );
}

export function WarehousePutawayDesk() {
  const ctx = useLoad("/staff/storage/putaway/context");
  const [notice, setNotice] = useState<string>("");

  const locations: Row[] = Array.isArray(ctx.data?.locations) ? ctx.data.locations : [];
  const containers: Row[] = Array.isArray(ctx.data?.containers) ? ctx.data.containers : [];
  const stocktakes: Row[] = Array.isArray(ctx.data?.stocktakes) ? ctx.data.stocktakes : [];
  const recentMoves: Row[] = Array.isArray(ctx.data?.recent_moves) ? ctx.data.recent_moves : [];

  return (
    <section style={{ display: "grid", gap: 14 }}>
      <Panel
        title="PAGE-H20 · 扫码上架移库、库位容量/承重守恒与盘点专席"
        subtitle="严守 WH-03 库位件数/预留/重量守恒与盘点冻结防护；重复扫同一实物的相同目标库位幂等处理，不重复记账。"
        badge={
          <div className="actions">
            <Link className="button sm" href="/wh/compare">
              比较与基准专席 (H18)
            </Link>
            <Link className="button sm" href="/wh/stocktakes">
              库存盘点作业
            </Link>
          </div>
        }
      >
        {notice && <div className="notice">{notice}</div>}
        {ctx.error && <ErrorBlock error={ctx.error} />}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 12, marginTop: 8 }}>
          <Form
            label="执行扫码上架 / 移库 (WH-03 / UX-W08)"
            run={async (f) => {
              const weightRaw = text(f, "weight_g");
              const res = await request("/staff/storage/putaway", "POST", {
                item_code: text(f, "item_code"),
                location_code: text(f, "location_code"),
                container_id: text(f, "container_id") || undefined,
                reservation_id: text(f, "reservation_id") || undefined,
                weight_g: weightRaw ? Number(weightRaw) : undefined,
              });
              setNotice(
                res.idempotent
                  ? `幂等重扫：实物 ${res.item_code} 已在目标库位 ${res.location_code}（未重复扣减容量或写事件）。`
                  : `已上架至 ${res.location_code}（实物 ${res.item_code}）。`,
              );
              ctx.reload();
            }}
          >
            <Field name="item_code" label="扫描实物编码 (如 S12345)" />
            <Field name="location_code" label="扫描目标库位码 (如 S-01 / A-04-02-01)" />
            <Select
              name="container_id"
              label="周转箱/托盘（选填）"
              required={false}
              choices={containers.map((c: Row) => ({
                id: String(c.id),
                label: `${c.container_code} (${c.occupied_units}/${c.capacity_units})`,
              }))}
            />
            <Field name="reservation_id" label="预留记录 UUID（选填）" required={false} />
            <Field name="weight_g" label="实物实称重量 g（选填，用于校验承重）" type="number" required={false} />
          </Form>

          <Form
            label="7类内部热敏标签快捷打印 & 回读校验"
            run={async (f) => {
              const res = await request("/staff/print-jobs", "POST", {
                label_type: text(f, "label_type"),
                target_ids: [text(f, "target_id")],
              });
              setNotice(`打印作业已生成：${res.job?.job_no ?? res.id} · 状态 ${res.job?.status ?? "awaiting_readback"}`);
            }}
          >
            <Select
              name="label_type"
              label="内部标签类别（7类）"
              value="location"
              choices={[
                { id: "item", label: "实物编码标 (item)" },
                { id: "package", label: "包裹流转标 (package)" },
                { id: "location", label: "库位货架标 (location)" },
                { id: "reference_seal", label: "确认样封签 (reference_seal)" },
                { id: "exception_quarantine", label: "异常隔离标 (exception_quarantine)" },
                { id: "outbound_carton", label: "出库外箱标 (outbound_carton)" },
                { id: "tote_station_device", label: "周转箱/工位设备标 (tote_station_device)" },
              ]}
            />
            <Field name="target_id" label="目标对象 UUID" />
          </Form>
        </div>
      </Panel>

      <Panel title={`库位容量、预留与承重实时看板 (${locations.length})`}>
        {locations.length === 0 ? (
          <Empty>暂无授权范围内的库位记录。</Empty>
        ) : (
          <Table
            headers={["库位码", "分区", "状态", "在位/预留/上限", "当前重量/承重上限(g)", "所属仓库"]}
            rows={locations.map((l: Row) => [
              <strong key="c" className="code">{l.code}</strong>,
              <span key="z" className="code">{l.zone}</span>,
              <Tag key="s" tone={!l.active || l.frozen ? "red" : "green"}>{l.frozen ? "冻结" : l.active ? "启用" : "停用"}</Tag>,
              <span key="cap" className="code">
                {l.occupied_units} + 预留{l.reserved_units} / {l.capacity ?? "不限"}
              </span>,
              <span key="wt" className="code">
                {l.current_weight_g ?? 0}g / {l.max_weight_g ? `${l.max_weight_g}g` : "不限"}
              </span>,
              l.warehouse_code ?? "默认主仓",
            ])}
          />
        )}
      </Panel>

      <Panel title={`在途盘点任务与近期移库审计 (${stocktakes.length} 盘点 · ${recentMoves.length} 移库)`}>
        {recentMoves.length === 0 ? (
          <Empty>暂无移库审计事件。</Empty>
        ) : (
          <Table
            headers={["实物编码", "动作", "来源库位", "目标库位", "操作员", "时间"]}
            rows={recentMoves.map((mv: Row) => [
              <strong key="i" className="code">{mv.item_code}</strong>,
              <span key="a" className="code">{mv.action}</span>,
              <span key="f" className="code">{mv.from_location_code ?? "—"}</span>,
              <span key="t" className="code">{mv.to_location_code ?? "—"}</span>,
              mv.operator_name ?? "—",
              String(mv.created_at ?? "").slice(0, 19),
            ])}
          />
        )}
      </Panel>
    </section>
  );
}
