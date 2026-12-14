"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "./locale-context";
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

function comparisonReviewReason(reason: string, isZh: boolean) {
  if (reason === "unit_unverified") return isZh ? "单位缺失或不可换算" : "Unit missing or non-convertible";
  if (reason === "method_unverified") return isZh ? "测量方法缺失或不一致" : "Measurement method missing or inconsistent";
  if (reason === "tolerance_unverified") return isZh ? "封存公差不完整" : "Sealed tolerance incomplete";
  return isZh ? "缺少可信测量数据" : "Missing verified measurement data";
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
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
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
        title={copy("PAGE-H18 · 样品横向比较与确认样基准专席", "PAGE-H18 · Sample Comparison & Golden Benchmark Desk")}
        subtitle={copy(
          "核验比较组成员身份齐套性、同条件可比性、并排测量差异、同框对比证据，以及确认样候选申报、独立QA批准、入柜封存与付费激活后受控调用/复封。",
          "Verify comparison set completeness, equal-condition comparability, side-by-side diffs, multi-sample frame photos, and golden benchmark proposal, QA approval, vault sealing, and callout resealing.",
        )}
        badge={
          <div className="actions">
            <Link className="button sm" href="/wh/putaway">
              {copy("上架移库与盘点 (H20)", "Putaway & Stocktakes (H20)")}
            </Link>
            <Link className="button sm" href="/admin/label-templates">
              {copy("7类标签打印中心 (M25)", "7 Label Printing Hub (M25)")}
            </Link>
          </div>
        }
      >
        <div className="notice small">
          <strong>{copy("阶段边界说明：", "Lifecycle Boundary: ")}</strong>
          {copy("确认样在完成独立 QA 批准与专柜封存后进入 ", "After independent QA approval and vault sealing, golden samples enter ")}
          <span className="code">sealed</span>
          {copy("（候选封存态），", " (candidate sealed), ")}
          <strong>{copy("不代表合同已付费激活", "which does NOT activate paid contract")}</strong>
          {copy("；正式付费激活由", "; contract activation is governed by ")}
          <span className="code"> TASK-228</span>
          {copy(" 负责生效，并由 ", " governs activation; ")}
          <span className="code">TASK-216B / TASK-228B</span>
          {copy(" 签收完整客户横向比较报告及付费基准后续匹配闭环。", " sign off on customer comparison reports and active benchmark matching.")}
        </div>
        {notice && <div className="notice" style={{ marginTop: 8 }}>{notice}</div>}
        {queue.error && <ErrorBlock error={queue.error} />}
        {!queue.data && !queue.error && <p className="muted">{copy("正在读取比较组任务与确认样基准台账…", "Loading comparison tasks and golden benchmarks...")}</p>}

        {comparisonTasks.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <h3>{copy(`待比较 / 对照组任务队列 (${comparisonTasks.length})`, `Comparison & Reference Tasks (${comparisonTasks.length})`)}</h3>
            <div className="actions" style={{ flexWrap: "wrap" }}>
              {comparisonTasks.map((ct: Row) => (
                <button
                  key={String(ct.id)}
                  type="button"
                  className={effectiveTaskId === ct.id ? "button sm primary" : "button sm"}
                  onClick={() => setSelectedTaskId(String(ct.id))}
                >
                  <span className="code">{ct.public_no}</span> · {ct.group_purpose} ({copy(`${ct.member_count}件`, `${ct.member_count} unit(s)`)}) ·{" "}
                  {ct.comparability_status ?? copy("待评估", "Pending assessment")}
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
            title={copy(`组别详情 · ${desk.data.task.public_no} (${desk.data.task.group_purpose})`, `Group Detail · ${desk.data.task.public_no} (${desk.data.task.group_purpose})`)}
            subtitle={copy(`品类 ${desk.data.task.category_slug} · 齐套度 ${desk.data.ready_member_count}/${desk.data.expected_member_count}`, `Category ${desk.data.task.category_slug} · Ready ${desk.data.ready_member_count}/${desk.data.expected_member_count}`)}
            badge={
              <div className="actions">
                <Tag tone={desk.data.cross_category_detected ? "red" : "green"}>
                  {desk.data.cross_category_detected ? copy("跨品类禁止对比", "Cross-category blocked") : copy("同品类校验通过", "Same-category verified")}
                </Tag>
                {desk.data.cross_size_detected && (
                  <Tag tone="blue">{copy("跨尺码对比 · 需显式标注自然尺差不判缺陷", "Cross-size · note natural variance, do not fail")}</Tag>
                )}
                <Tag tone={desk.data.is_complete_set ? "green" : "yellow"}>
                  {desk.data.is_complete_set ? copy("全员已核身回读齐套", "All members ID'd & readback verified") : copy("成员未齐/待回读", "Incomplete / pending readback")}
                </Tag>
              </div>
            }
          >
            <Table
              headers={[
                copy("成员角色", "Role"),
                copy("实物编码", "Item Code"),
                copy("供应商", "Supplier"),
                copy("品名 / SKU", "Product / SKU"),
                copy("颜色 / 尺码", "Color / Size"),
                copy("品类", "Category"),
                copy("照片数", "Photos"),
                copy("核身/保管状态", "ID / Custody"),
                copy("扫码回读", "Scan Readback"),
                copy("当前库位", "Bin"),
              ]}
              rows={(desk.data.members ?? []).map((m: Row) => [
                m.is_reference ? <Tag key="r" tone="blue">{copy("确认样基准", "Golden Benchmark")}</Tag> : <Tag key="r" tone="gray">{copy("待比样本", "Candidate Sample")}</Tag>,
                <strong key="c" className="code">{m.item_code ?? m.component_key}</strong>,
                m.supplier_alias ?? "—",
                `${m.product_name ?? "—"} / ${m.sku_code ?? "—"}`,
                `${m.color_label ?? "—"} / ${m.size_label ?? "—"}`,
                <span key="cat" className="code">{m.category_slug}</span>,
                String(Array.isArray(m.member_photos) ? m.member_photos.length : 0),
                `${m.identity_state} / ${m.custody_state}`,
                <Tag key="rb" tone={m.readback_verified ? "green" : "red"}>{m.readback_verified ? copy("已核验", "Verified") : copy("未回读", "Unread")}</Tag>,
                <span key="l" className="code">{m.location_code ?? "—"}</span>,
              ])}
            />
          </Panel>

          <Panel title={copy("并排测量差异矩阵 · 已确认实测值", "Side-by-Side Measurement Diff Matrix · Verified Actuals")}>
            {(desk.data.diff_matrix ?? []).some((row: Row) => row.requires_review) && (
              <p role="alert">
                {copy(
                  "部分封存基准或实测方法待核对。请核实原始记录，未核实前只能登记不可比原因，不能确认可比或合格。",
                  "Some sealed baselines or measurement methods require review. Verify raw records before marking comparable or pass.",
                )}
              </p>
            )}
            {(desk.data.diff_matrix ?? []).length === 0 ? (
              <Empty>{copy("暂无数值测量差异数据，请先在质检工作台录入各样本实测数值。", "No numeric measurements recorded yet; log measurements at the inspection workbench.")}</Empty>
            ) : (
              <Table
                headers={[
                  copy("量测点", "POM"),
                  ...(desk.data.members ?? []).map((m: Row) => (m.is_reference ? copy("封存基准 · ", "Benchmark · ") : "") + String(m.item_code ?? m.component_key)),
                  copy("最小 / 最大", "Min / Max"),
                  copy("极差 (Spread)", "Spread"),
                ]}
                rows={(desk.data.diff_matrix ?? []).map((row: Row) => [
                  <span key="k">
                    <strong>{isZh ? row.zh : (row.en ?? row.zh)}</strong> <span className="small muted code">({row.item_key})</span>
                  </span>,
                  ...(desk.data?.members ?? []).map((m: Row) => {
                    const v = row.values_by_member?.[m.component_key];
                    const delta = row.deviations_from_baseline?.[m.component_key];
                    const comparison = row.comparisons_by_member?.[m.component_key];
                    if (m.is_reference && row.original_baseline_value != null) return (
                      <span className="stack-xs" key={String(m.component_key)}>
                        <strong>{row.original_baseline_value} {row.baseline_unit || copy("单位待核", "unit unverified")}</strong>
                        {row.baseline_method && <small>{row.baseline_method}</small>}
                        {row.baseline_review_reason ? <Tag tone="yellow">{comparisonReviewReason(row.baseline_review_reason, isZh)}</Tag>
                          : <small>
                              {copy(
                                `换算基准 ${row.baseline_value} ${row.unit} · ${row.tolerance_plus != null && row.tolerance_minus != null ? `公差 +${row.tolerance_plus} / −${row.tolerance_minus} ${row.unit}` : "无封存公差，只显示差值"}`,
                                `Converted ${row.baseline_value} ${row.unit} · ${row.tolerance_plus != null && row.tolerance_minus != null ? `Tol +${row.tolerance_plus} / −${row.tolerance_minus} ${row.unit}` : "No sealed tolerance; delta only"}`,
                              )}
                            </small>}
                      </span>
                    );
                    return (
                      <span key={String(m.component_key)} className="code">
                        {comparison ? `${comparison.actual_value} ${comparison.unit ?? copy("单位待核", "unit unverified")}` : v != null ? `${v} ${row.unit}` : copy("待测", "Pending")}
                        {delta != null ? ` (Δ${delta > 0 ? "+" : ""}${delta})` : ""}
                        {comparison?.comparison_status === "review_required" && <Tag tone="yellow">{copy("待裁决：", "Review: ")}{comparisonReviewReason(comparison.review_reason, isZh)}</Tag>}
                        {comparison?.comparison_status === "outside_tolerance" && <Tag tone="red">{copy("超出封存公差", "Out of tolerance")}</Tag>}
                        {comparison?.comparison_status === "within_tolerance" && <Tag tone="green">{copy("封存公差内", "Within tolerance")}</Tag>}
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

          <Panel title={copy("同条件可比性评估 & 同框差异对比证据", "Equal-Condition Comparability & Same-Frame Photo Evidence")}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 12 }}>
              <Form
                label={copy("提交可比性评估", "Submit Comparability Assessment")}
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
                  setNotice(copy("可比性评估已持久化保存。", "Comparability assessment saved."));
                  desk.reload();
                  queue.reload();
                }}
              >
                <Select name="same_lighting" label={copy("同一光源照明条件", "Same Lighting Conditions")} value="yes" choices={[{ id: "yes", label: copy("是", "Yes") }, { id: "no", label: copy("否", "No") }]} />
                <Select name="same_table_surface" label={copy("同一平铺台面", "Same Flat Surface")} value="yes" choices={[{ id: "yes", label: copy("是", "Yes") }, { id: "no", label: copy("否", "No") }]} />
                <Select name="same_tape_calibration" label={copy("同一校准量尺", "Same Calibrated Tape")} value="yes" choices={[{ id: "yes", label: copy("是", "Yes") }, { id: "no", label: copy("否", "No") }]} />
                <Select name="same_category_verified" label={copy("已核验同品类", "Same Category Verified")} value="yes" choices={[{ id: "yes", label: copy("是", "Yes") }, { id: "no", label: copy("否", "No") }]} />
                <Select
                  name="size_variance_mode"
                  label={copy("尺码差异处理", "Size Variance Handling")}
                  value="same_size"
                  choices={[
                    { id: "same_size", label: copy("同尺码直比", "Direct same-size comparison") },
                    { id: "cross_size_natural_variance_noted", label: copy("跨尺码自然尺差显式备注", "Cross-size natural variance noted") },
                    { id: "blocked_incomparable", label: copy("不可比已阻塞", "Blocked as incomparable") },
                  ]}
                />
                <Select
                  name="comparability_status"
                  label={copy("可比性裁决", "Comparability Verdict")}
                  value="comparable"
                  choices={[
                    { id: "comparable", label: copy("同条件可比 (comparable)", "Comparable under equal conditions") },
                    { id: "comparable_with_size_note", label: copy("备注尺码差异后可比", "Comparable with size note") },
                    { id: "incomparable_blocked", label: copy("不可比阻塞 (incomparable_blocked)", "Blocked incomparable") },
                  ]}
                />
                <Field name="incomparability_reason" label={copy("不可比说明（阻塞时必填）", "Incomparability Reason (if blocked)")} required={false} />
                <Field name="notes_zh" label={copy("中文对比条件备注", "Chinese Condition Notes")} required={false} />
                <Field name="notes_en" label={copy("英文对比条件备注", "English Condition Notes")} required={false} />
              </Form>

              <div style={{ display: "grid", gap: 8 }}>
                <div className="card">
                  <strong>{copy("1. 勾选同框入镜样本（至少2件）并上传对比照片", "1. Select Samples in Frame (min 2) & Upload Comparison Shot")}</strong>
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
                    {evidenceMediaId ? copy(`已上传同框照 ${evidenceMediaId.slice(0, 8)}`, `Uploaded ${evidenceMediaId.slice(0, 8)}`) : copy("上传同框对比原图", "Upload Side-by-Side Photo")}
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
                          setNotice(copy(`已上传同框对比原图 (${uploadedId.slice(0, 8)})`, `Comparison photo uploaded (${uploadedId.slice(0, 8)})`));
                        } catch (err) {
                          setNotice(copy(`同框对比原图上传失败：${err instanceof Error ? err.message : "请重试"}`, `Upload failed: ${err instanceof Error ? err.message : "Retry"}`));
                        }
                      }}
                    />
                  </label>
                </div>

                <Form
                  label={copy("登记同框差异对比证据", "Log Same-Frame Comparison Evidence")}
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
                    setNotice(copy("同框差异对比证据已登记。", "Same-frame comparison evidence logged."));
                    desk.reload();
                  }}
                >
                  <Field name="check_key" label={copy("关联量测点编码（选填）", "Linked Check/POM Key (Optional)")} required={false} />
                  <Field name="diff_summary_zh" label={copy("客观差异说明（中文）", "Objective Diff Summary (Chinese)")} />
                  <Field name="diff_summary_en" label={copy("客观差异说明（英文）", "Objective Diff Summary (English)")} required={false} />
                  <Select
                    name="severity"
                    label={copy("差异等级", "Severity")}
                    value="attention"
                    choices={[
                      { id: "attention", label: copy("一般差异关注 (attention)", "Minor variance (attention)") },
                      { id: "material_issue", label: copy("显著实质差异 (material_issue)", "Material difference (material_issue)") },
                      { id: "uncertain", label: copy("存疑待复核 (uncertain)", "Uncertain / verify (uncertain)") },
                    ]}
                  />
                </Form>
              </div>
            </div>
          </Panel>
        </>
      )}

      <Panel
        title={copy(`确认样基准候选、独立QA、入柜封存与调用追踪 (${goldenBenchmarks.length})`, `Golden Sample Candidates, Independent QA & Vault Callout (${goldenBenchmarks.length})`)}
        subtitle={copy("遵守职责分离：申报人与QA审核人不得为同一员工；封存仅达 sealed，实付合同后方可在 TASK-228 激活为 active。", "SoD enforced: proposer cannot QA-approve; vault sealing reaches sealed only, requiring paid contract activation via TASK-228.")}
      >
        {goldenBenchmarks.length === 0 ? (
          <Empty>{copy("尚无确认样基准档案，可从已核身入库的实物提出候选基准。", "No golden sample benchmarks yet; propose candidates from identified items.")}</Empty>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {goldenBenchmarks.map((gb: Row) => {
              const bid = String(gb.id);
              return (
                <div key={bid} className="card" style={{ display: "grid", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong className="code">{gb.benchmark_code}</strong> · {copy("实物","Item")} <span className="code">{gb.item_code}</span> · v{gb.version}
                    </div>
                    <div className="actions">
                      <Tag tone={BENCHMARK_TONES[String(gb.state)] ?? "gray"}>{gb.state}</Tag>
                      {gb.seal_code && <Tag tone="blue">{copy("封条","Seal")} {gb.seal_code}</Tag>}
                      {gb.vault_location_code && <Tag tone="gray">{copy("专柜","Vault")} {gb.vault_location_code}</Tag>}
                      {gb.active_callout_task_id && <Tag tone="yellow">{copy("调用外借中","Checked out for comparison")}</Tag>}
                    </div>
                  </div>
                  <div className="small muted">
                    {copy("发起人：","Proposer: ")}{gb.proposed_by_name ?? gb.proposed_by} · {copy("独立QA：","QA: ")}{gb.qa_approved_by_name ?? copy("待审核","Pending")} · {copy("封存人：","Sealer: ")}{gb.sealed_by_name ?? copy("待封存","Pending")} · {copy("规格哈希：","Spec Hash: ")}
                    <span className="code">{String(gb.archived_measurement_spec_hash).slice(0, 12)}</span>
                  </div>
                  <div className="actions" style={{ flexWrap: "wrap" }}>
                    {gb.state === "candidate" && gb.proposed_by !== actor.id && (
                      <Action
                        primary
                        run={async () => {
                          await request(`/staff/golden-samples/${bid}/qa-approve`, "POST", {});
                          setNotice(copy(`确认样基准 ${gb.benchmark_code} 已通过独立 QA 批准。`, `Golden benchmark ${gb.benchmark_code} QA-approved.`));
                          queue.reload();
                        }}
                      >
                        {copy("独立 QA 批准 (qa-approve)", "Independent QA Approve")}
                      </Action>
                    )}
                    {gb.state === "qa_approved" && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <label className="button sm" style={{ cursor: "pointer" }}>
                          {sealPhotoMediaIds[bid] ? copy(`封存照片已传 ${sealPhotoMediaIds[bid]!.slice(0, 6)}`, `Seal Photo ${sealPhotoMediaIds[bid]!.slice(0, 6)}`) : copy("上传封存实拍图", "Upload Seal Photo")}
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
                                setNotice(copy(`确认样封存照片已上传 (${mid.slice(0, 6)})`, `Seal photo uploaded (${mid.slice(0, 6)})`));
                              } catch (err) {
                                setNotice(copy(`封存实拍图上传失败：${err instanceof Error ? err.message : "请重试"}`, `Seal photo upload failed: ${err instanceof Error ? err.message : "Retry"}`));
                              }
                            }}
                          />
                        </label>
                        <Form
                          inline
                          label={copy("入柜封存", "Seal into Vault")}
                          run={async (f) => {
                            await request("/staff/golden-samples/seal", "POST", {
                              benchmark_id: bid,
                              vault_location_id: text(f, "vault_location_id"),
                              seal_photo_media_id: sealPhotoMediaIds[bid],
                              seal_code: text(f, "seal_code") || undefined,
                            });
                            setNotice(copy(`基准 ${gb.benchmark_code} 已入柜封存（state = sealed，待 TASK-228 合同实付激活）。`, `Benchmark ${gb.benchmark_code} sealed in vault (pending paid contract activation via TASK-228).`));
                            queue.reload();
                          }}
                        >
                          <Field name="vault_location_id" label={copy("专柜库位 UUID", "Vault Bin UUID")} />
                          <Field name="seal_code" label={copy("封条码（留空自动生成）", "Seal Code (auto if blank)")} required={false} />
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
                          setNotice(copy(`已创建确认样封签打印任务 ${pj.job?.job_no ?? pj.id}（请扫封条码回读核验）。`, `Seal label print job ${pj.job?.job_no ?? pj.id} created (scan seal to read back).`));
                        }}
                      >
                        {copy("打印确认样封签 (reference_seal)", "Print Seal Label (reference_seal)")}
                      </Action>
                    )}
                    {gb.state === "active" && gb.active_callout_task_id && (
                      <Form
                        inline
                        label={copy("归位复封", "Return & Reseal")}
                        run={async (f) => {
                          await request(`/staff/golden-samples/${bid}/reseal`, "POST", {
                            reseal_code: text(f, "reseal_code"),
                          });
                          setNotice(copy(`基准 ${gb.benchmark_code} 已归位并换贴新封条。`, `Benchmark ${gb.benchmark_code} returned and resealed.`));
                          queue.reload();
                        }}
                      >
                        <Field name="reseal_code" label={copy("新封条条码", "New Seal Barcode")} />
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
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const ctx = useLoad("/staff/storage/putaway/context");
  const [notice, setNotice] = useState<string>("");

  const locations: Row[] = Array.isArray(ctx.data?.locations) ? ctx.data.locations : [];
  const containers: Row[] = Array.isArray(ctx.data?.containers) ? ctx.data.containers : [];
  const stocktakes: Row[] = Array.isArray(ctx.data?.stocktakes) ? ctx.data.stocktakes : [];
  const recentMoves: Row[] = Array.isArray(ctx.data?.recent_moves) ? ctx.data.recent_moves : [];

  return (
    <section style={{ display: "grid", gap: 14 }}>
      <Panel
        title={copy("PAGE-H20 · 扫码上架移库、库位容量/承重守恒与盘点专席", "PAGE-H20 · Scan Putaway, Bin Capacity/Weight Conservation & Stocktake Desk")}
        subtitle={copy("严守 WH-03 库位件数/预留/重量守恒与盘点冻结防护；重复扫同一实物的相同目标库位幂等处理，不重复记账。", "Enforces WH-03 unit/reservation/weight conservation and stocktake freeze locks; idempotent on identical repeat scans.")}
        badge={
          <div className="actions">
            <Link className="button sm" href="/wh/compare">
              {copy("比较与基准专席 (H18)", "Compare & Benchmark (H18)")}
            </Link>
            <Link className="button sm" href="/wh/stocktakes">
              {copy("库存盘点作业", "Stocktake Tasks")}
            </Link>
          </div>
        }
      >
        {notice && <div className="notice">{notice}</div>}
        {ctx.error && <ErrorBlock error={ctx.error} />}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 12, marginTop: 8 }}>
          <Form
            label={copy("执行扫码上架 / 移库 (WH-03 / UX-W08)", "Scan Putaway / Bin Move (WH-03 / UX-W08)")}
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
                  ? copy(`幂等重扫：实物 ${res.item_code} 已在目标库位 ${res.location_code}（未重复扣减容量或写事件）。`, `Idempotent scan: ${res.item_code} already at ${res.location_code} (no duplicate event).`)
                  : copy(`已上架至 ${res.location_code}（实物 ${res.item_code}）。`, `Putaway completed to ${res.location_code} (${res.item_code}).`),
              );
              ctx.reload();
            }}
          >
            <Field name="item_code" label={copy("扫描实物编码 (如 S12345)", "Scan Item Code (e.g. S12345)")} />
            <Field name="location_code" label={copy("扫描目标库位码 (如 S-01 / A-04-02-01)", "Scan Target Bin Code (e.g. S-01 / A-04-02-01)")} />
            <Select
              name="container_id"
              label={copy("周转箱/托盘（选填）", "Tote / Pallet (Optional)")}
              required={false}
              choices={containers.map((c: Row) => ({
                id: String(c.id),
                label: `${c.container_code} (${c.occupied_units}/${c.capacity_units})`,
              }))}
            />
            <Field name="reservation_id" label={copy("预留记录 UUID（选填）", "Reservation UUID (Optional)")} required={false} />
            <Field name="weight_g" label={copy("实物实称重量 g（选填，用于校验承重）", "Item Weight g (Optional, load check)")} type="number" required={false} />
          </Form>

          <Form
            label={copy("7类内部热敏标签快捷打印 & 回读校验", "7 Internal Thermal Label Print & Readback")}
            run={async (f) => {
              const res = await request("/staff/print-jobs", "POST", {
                label_type: text(f, "label_type"),
                target_ids: [text(f, "target_id")],
              });
              setNotice(copy(`打印作业已生成：${res.job?.job_no ?? res.id} · 状态 ${res.job?.status ?? "awaiting_readback"}`, `Print job ${res.job?.job_no ?? res.id} created · state ${res.job?.status ?? "awaiting_readback"}`));
            }}
          >
            <Select
              name="label_type"
              label={copy("内部标签类别（7类）", "Label Category (7 types)")}
              value="location"
              choices={[
                { id: "item", label: copy("实物编码标 (item)", "Item Barcode (item)") },
                { id: "package", label: copy("包裹流转标 (package)", "Parcel Tracking (package)") },
                { id: "location", label: copy("库位货架标 (location)", "Shelf Bin (location)") },
                { id: "reference_seal", label: copy("确认样封签 (reference_seal)", "Golden Sample Seal (reference_seal)") },
                { id: "exception_quarantine", label: copy("异常隔离标 (exception_quarantine)", "Quarantine (exception_quarantine)") },
                { id: "outbound_carton", label: copy("出库外箱标 (outbound_carton)", "Outbound Carton (outbound_carton)") },
                { id: "tote_station_device", label: copy("周转箱/工位设备标 (tote_station_device)", "Tote / Station Device (tote_station_device)") },
              ]}
            />
            <Field name="target_id" label={copy("目标对象 UUID", "Target Object UUID")} />
          </Form>
        </div>
      </Panel>

      <Panel title={copy(`库位容量、预留与承重实时看板 (${locations.length})`, `Bin Capacity, Reservations & Load Board (${locations.length})`)}>
        {locations.length === 0 ? (
          <Empty>{copy("暂无授权范围内的库位记录。", "No bins found in your authorized scope.")}</Empty>
        ) : (
          <Table
            headers={[copy("库位码", "Bin Code"), copy("分区", "Zone"), copy("状态", "State"), copy("在位/预留/上限", "Occupied / Reserved / Cap"), copy("当前重量/承重上限(g)", "Weight / Max Load (g)"), copy("所属仓库", "Warehouse")]}
            rows={locations.map((l: Row) => [
              <strong key="c" className="code">{l.code}</strong>,
              <span key="z" className="code">{l.zone}</span>,
              <Tag key="s" tone={!l.active || l.frozen ? "red" : "green"}>{l.frozen ? copy("冻结", "Frozen") : l.active ? copy("启用", "Active") : copy("停用", "Inactive")}</Tag>,
              <span key="cap" className="code">
                {l.occupied_units} + {copy("预留", "Res")} {l.reserved_units} / {l.capacity ?? copy("不限", "Uncapped")}
              </span>,
              <span key="wt" className="code">
                {l.current_weight_g ?? 0}g / {l.max_weight_g ? `${l.max_weight_g}g` : copy("不限", "Uncapped")}
              </span>,
              l.warehouse_code ?? copy("默认主仓", "Default Main"),
            ])}
          />
        )}
      </Panel>

      <Panel title={copy(`在途盘点任务与近期移库审计 (${stocktakes.length} 盘点 · ${recentMoves.length} 移库)`, `Active Stocktakes & Recent Bin Moves (${stocktakes.length} stocktakes · ${recentMoves.length} moves)`)}>
        {recentMoves.length === 0 ? (
          <Empty>{copy("暂无移库审计事件。", "No bin movement audit logs.")}</Empty>
        ) : (
          <Table
            headers={[copy("实物编码", "Item Code"), copy("动作", "Action"), copy("来源库位", "From Bin"), copy("目标库位", "To Bin"), copy("操作员", "Operator"), copy("时间", "Time")]}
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
