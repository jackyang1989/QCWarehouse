"use client";

import { useState } from "react";
import Link from "next/link";
import { Action, Empty, ErrorBlock, Field, Form, Panel, request, RequestError, Select, Table, Tag, text, useLoad, type Row } from "./ui";
import { useLocale } from "./locale-context";
import { StatusBanner } from "./admin-labels";
import type { Actor } from "../packages/core/common";

export function WarehouseSamplingSection({ packageId, actor }: { packageId: string; actor: Actor }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [cartonTask, setCartonTask] = useState<Row | null>(null);
  const ctxLoad = useLoad(packageId ? `/staff/sampling-plans/context?package_id=${packageId}` : null);
  const [selectedOrderLineId, setSelectedOrderLineId] = useState("");
  const [previewData, setPreviewData] = useState<Row | null>(null);
  const [reconcileData, setReconcileData] = useState<Row | null>(null);
  const [samplingMsg, setSamplingMsg] = useState("");
  const [samplingErr, setSamplingErr] = useState("");
  const [videoHold,setVideoHold] = useState<{plan:string;task?:string;review?:Row}|null>(null);
  const current = !!ctxLoad.data && !ctxLoad.refreshing && !ctxLoad.error && !ctxLoad.denied && !ctxLoad.interrupted;
  const canReview = current && actor.roles.some(r=>r==="warehouse_admin" || r==="super_admin");
  const say = (cn:string,en:string)=>zh ? cn : en;
  const caseLabel:Record<string,string> = {
    open:say("已打开","Open"), waiting_internal:say("待内部核对","Under internal review"),
    waiting_customer:say("待客户回复","Awaiting customer reply"), resolved:say("已解决","Resolved"), closed:say("已关闭","Closed"),
  };

  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin", "super_admin"].includes(r));
  const lines: Row[] = (ctxLoad.data as Row | undefined)?.lines ?? [];
  const activeLine = lines.find((l) => l.order_line_id === selectedOrderLineId) ?? lines[0] ?? null;

  return (
    <Panel
      title="物理实体选样计划与分批任务编译 (TASK-210 / §109.2)"
      subtitle="严格区分购买检测范围与整批在库保管件；支持指定样品、按 SKU、百分比、固定种子抽样、合规替换、比较组齐套门槛与分批 SLA 编译。"
    >
      {ctxLoad.error && <><ErrorBlock error={ctxLoad.error} /><button type="button" className="button sm" onClick={ctxLoad.reload}>
        {say("重新读取选样计划","Reload sampling plans")}</button></>}
      {samplingErr && (
        <StatusBanner tone="error" title="选样 / 编译被门禁拦截">
          {samplingErr}
        </StatusBanner>
      )}
      {samplingMsg && (
        <StatusBanner tone="success" title="选样与任务编译完成">
          {samplingMsg}
        </StatusBanner>
      )}

      {current && videoHold && activeLine?.plans?.some((p:Row)=>p.id===videoHold.plan &&
        (videoHold.task ? p.status==="compiled" : canReview && p.video_scope_pending===true)) &&
        (videoHold.task || videoHold.review) && <div className="notice warning" role="status">
        {videoHold.task ? <>
          {say("已生成待补证任务，未获准开检。原录像范围须由仓管提交、另一位复核员审批。",
            "A task was created on hold. Inspection cannot start until a supervisor submits the original video records and a second person approves them.")}
          {canReview && <>{" "}<Link className="button sm" href={"/wh/task/"+videoHold.task}>
            {say("核对原始范围","Check original scope")}
          </Link></>}
        </> : videoHold.review && <>
          <strong>{say("原单核查","Original order review")} · {videoHold.review.ticket_no}</strong>
          {" · "}{caseLabel[videoHold.review.state]??say("待核实","Check status")}
          <p>{videoHold.review.reason==="station_unavailable"
            ? say("须核实原收货仓录像工位资质。","Check the approved video station at the original receiving warehouse.")
            : say("须核对原始逐段录像委托凭证。","Verify the original instructions for each clip.")}
            {" "}{say("未编译任务。工单关闭不代表批准，请在原问题解决后重新编译。",
              "No tasks were compiled. Closing a case is not approval. Retry compilation after the original issue is resolved.")}</p>
        </>}
      </div>}
      {lines.length === 0 ? (
        <Empty>当前包裹尚无关联的已付款委托行可供选样编译。</Empty>
      ) : (
        <>
          <Table
            headers={["订单 / 委托行", "类别 / 服务", "申报/实收/就绪", "已购基检", "模块覆盖", "当前批次/计划"]}
            rows={lines.map((ln) => [
              <div key="id" className="cell-stack">
                <strong className="code">{ln.order_public_no}</strong>
                <small>{ln.group_label}</small>
              </div>,
              <div key="svc" className="cell-stack">
                <span>{ln.category_code} · {ln.service_type}</span>
                <small>{ln.sampling_strategy}{ln.is_full_batch_inbound ? " · 整批送仓" : ""}</small>
              </div>,
              <span>
                {ln.expected_inbound_qty} / {ln.arrived_physical_qty} /{" "}
                <strong>{ln.identified_ready_qty}</strong>
                {ln.unverified_readback_qty > 0 && ` (待回读 ${ln.unverified_readback_qty})`}
              </span>,
              <strong>{ln.purchased_base_inspection_qty} 件</strong>,
              ln.module_coverages?.length > 0
                ? ln.module_coverages
                    .map((m: Row) => `${m.module_code}:${m.coverage_qty}(${m.overlap_mode === "dedicated_sample" ? "独立" : "可重叠"})`)
                    .join(" · ")
                : "base_inspection",
              <div key="pl" className="actions">
                <button
                  type="button"
                  className={activeLine?.order_line_id === ln.order_line_id ? "button sm primary" : "button sm"}
                  onClick={() => {
                    setSelectedOrderLineId(String(ln.order_line_id));
                    setVideoHold(null);
                    setSamplingMsg("");
                    setPreviewData(null);
                    setCartonTask(null);
                    setSamplingErr("");
                  }}
                >
                  管理选样 ({ln.plans?.length ?? 0})
                </button>
                <Action
                  sm
                  run={async () => {
                    const rec = (await request(`/staff/orders/${ln.order_id}/scope-reconciliation`, "GET")) as Row;
                    setReconcileData(rec);
                  }}
                >
                  对账 (PUB-11)
                </Action>
              </div>,
            ])}
          />

          {canWrite && activeLine?.module_coverages?.some((m: Row) => m.module_code === "M08" && m.billing_unit === "per_carton") &&
            <Form idempotent label={zh ? "创建外箱检查任务" : "Create carton inspection task"} run={async (_fields, key) => {
              setCartonTask(await request("/staff/sampling-plans/carton-tasks", "POST", {
                package_id: packageId, order_line_id: activeLine.order_line_id, confirm_outer_carton: true,
              }, key) as Row);
            }}>
              <label className="check"><input type="checkbox" name="confirm_outer_carton" required /> {zh ? "确认当前入仓包裹是实际待检外箱" : "Confirm this receipt is the physical outer carton to inspect"}</label>
              {cartonTask && <a href={`/wh/inspect/${cartonTask.id}`} className="button sm">
                {zh ? "打开外箱检查" : "Open carton inspection"} · {cartonTask.carton_code}
              </a>}
            </Form>}
          {activeLine && canWrite && (
            <div className="grid cols2" style={{ marginTop: 14, alignItems: "start" }}>
              <Form
                label={`1. 锁定 ${activeLine.order_public_no} 实体选样计划`}
                run={async (f) => {
                  setSamplingErr("");
                  setSamplingMsg("");
                  const actionMode = text(f, "action_mode") || "lock";
                  const method = text(f, "selection_method") || "full";
                  const seed = text(f, "selection_seed").trim();
                  const targetQtyStr = text(f, "target_qty").trim();
                  const pctStr = text(f, "percentage").trim();
                  const allowPartial = f.get("allow_partial_batch") === "on";
                  const rawSkuAlloc = text(f, "sku_allocations_json").trim();
                  const designatedStr = text(f, "designated_item_ids").trim();
                  try {
                    const payload: Record<string, any> = {
                      order_id: activeLine.order_id,
                      order_line_id: activeLine.order_line_id,
                      ...(activeLine.service_group_id ? { service_group_id: activeLine.service_group_id } : {}),
                      ...(activeLine.warehouse_id ? { warehouse_id: activeLine.warehouse_id } : {}),
                      selection_method: method,
                      allow_partial_batch: allowPartial,
                      ...(seed ? { selection_seed: seed } : {}),
                      ...(targetQtyStr ? { target_qty: Number(targetQtyStr) } : {}),
                      ...(pctStr ? { percentage: Number(pctStr) } : {}),
                    };
                    if (rawSkuAlloc) {
                      payload.sku_allocations = JSON.parse(rawSkuAlloc);
                    }
                    if (designatedStr) {
                      payload.designated_item_ids = designatedStr.split(/[\s,]+/).filter(Boolean);
                    }
                    if (actionMode === "preview") {
                      const prev = (await request("/staff/sampling-plans/preview", "POST", payload)) as Row;
                      setPreviewData(prev);
                      setSamplingMsg(`选样预览完成：拟抽检 ${prev.selected_qty} 件，不检仅保管 ${prev.uninspected_qty} 件。`);
                    } else {
                      const locked = (await request("/staff/sampling-plans/lock", "POST", payload)) as Row;
                      setPreviewData(null);
                      setSamplingMsg(
                        `已锁定选样版本 V${locked.plan.plan_version}（选中 ${locked.plan.selected_qty} 件，未选仅保管 ${locked.plan.uninspected_qty} 件）。`,
                      );
                      ctxLoad.reload();
                    }
                  } catch (err) {
                    setSamplingErr(err instanceof Error ? err.message : "选样操作失败");
                  }
                }}
              >
                <div className="fields two">
                  <Select
                    name="action_mode"
                    label="执行模式"
                    value="lock"
                    choices={[
                      { id: "lock", label: "正式锁定选样版本 (lock)" },
                      { id: "preview", label: "仅预览候选分布 (preview)" },
                    ]}
                  />
                  <Select
                    name="selection_method"
                    label="选样方式"
                    value="full"
                    choices={[
                      { id: "full", label: "全检 / 批内全量 (full)" },
                      { id: "per_sku", label: "按 SKU / 颜色尺码分配 (per_sku)" },
                      { id: "percentage", label: "按比例取整 (percentage)" },
                      { id: "designated_samples", label: "指定物理实物 ID (designated_samples)" },
                      { id: "random_seeded", label: "受控固定种子随机 (random_seeded)" },
                    ]}
                  />
                </div>
                <div className="fields three">
                  <Field name="target_qty" label="目标选样件数（留空取已购额度）" type="number" min={1} required={false} />
                  <Field name="percentage" label="抽检比例 %（1–100，percentage 时填）" type="number" min={1} max={100} required={false} />
                  <Field name="selection_seed" label="随机种子（random_seeded 必填）" required={false} />
                </div>
                <Field name="sku_allocations_json" label='按 SKU 分配 JSON（如 [{"sku_key":"BLK-S","qty":5}]）' required={false} />
                <Field name="designated_item_ids" label="指定实物 UUID（空格/逗号分隔）" required={false} />
                <label className="check" style={{ marginBottom: 8 }}>
                  <input type="checkbox" name="allow_partial_batch" /> 允许按分批到货先行独立编译就绪批次 (allow_partial_batch)
                </label>
              </Form>

              <div className="panel" style={{ margin: 0 }}>
                <h3>2. 已锁定选样版本与分批任务编译 ({activeLine.plans?.length ?? 0})</h3>
                {(activeLine.plans ?? []).length === 0 ? (
                  <Empty>尚未锁定选样版本，请先在左侧锁样或预览。</Empty>
                ) : (
                  <Table
                    headers={["版本", "方式 / 选检 / 仅保管", "状态 / 批号", "操作"]}
                    rows={(activeLine.plans ?? []).map((p: Row) => [
                      `V${p.plan_version} (批 ${p.batch_no})`,
                      `${p.selection_method} · 检 ${p.selected_qty} / 存 ${p.uninspected_qty}`,
                      <div key="st" className="cell-stack">
                        <Tag tone={p.status === "compiled" ? "green" : p.status === "cancelled" ? "gray" : "yellow"}>{p.status}</Tag>
                        {p.batch_code && <small className="code">{p.batch_code}</small>}
                      </div>,
                      <div key="op" className="actions flexwrap">
                        {p.status === "locked" && (
                          <Action
                            sm
                            primary
                            run={async () => {
                              setSamplingErr("");
                              setSamplingMsg("");
                              setVideoHold(null);
                              try {
                                const res = (await request(`/staff/sampling-plans/${p.id}/compile`, "POST", {})) as Row;
                                if (res.paid_scope_hold?.task_id) setVideoHold({plan:p.id,task:res.paid_scope_hold.task_id});
                                else setSamplingMsg(
                                  `已编译批次 ${res.compiled_batch?.batch_code}（共 ${res.tasks?.length ?? 0} 条质检任务）。`,
                                );
                                ctxLoad.reload();
                              } catch (err) {
                                if (canReview && p.video_scope_pending===true && err instanceof RequestError &&
                                    ["PAID_SCOPE_EVIDENCE_REQUIRED","COMMERCIAL_VIDEO_STATION_REQUIRED"].includes(err.code??"")) {
                                  setVideoHold({plan:p.id});
                                }
                                setSamplingErr(err instanceof Error ? err.message : "任务编译失败");
                              }
                            }}
                          >
                            编译质检任务
                          </Action>
                        )}
                        {canReview && p.status==="locked" && p.video_scope_pending===true &&
                          videoHold && videoHold.plan===p.id && !videoHold.task && !videoHold.review &&
                          <Action key={p.id} sm idempotent run={async key=>{
                            const result = await request(`/staff/sampling-plans/${p.id}/compile`,"POST",{escalate_video_scope:true},key);
                            if (!result?.paid_scope_review?.ticket_no || result.paid_scope_review.plan_id!==p.id)
                              throw new Error(say("未收到原单号，请重新核对。","No case number was confirmed. Check the original order."));
                            setSamplingMsg("");
                            setSamplingErr("");
                            setVideoHold({plan:p.id,review:result.paid_scope_review});
                            ctxLoad.reload();
                          }}>{say("转售后核对原录像委托","Refer original video request to support")}</Action>}
                        {(p.status === "locked" || p.status === "compiled") && (
                          <Action
                            sm
                            run={async () => {
                              setSamplingErr("");
                              try {
                                await request(`/staff/sampling-plans/${p.id}/cancel`, "POST", {
                                  reason: "仓库主管撤销未开始选样计划",
                                });
                                setVideoHold(null);
                                ctxLoad.reload();
                              } catch (err) {
                                setSamplingErr(err instanceof Error ? err.message : "撤销选样计划被拦截");
                              }
                            }}
                          >
                            撤销未开检计划
                          </Action>
                        )}
                      </div>,
                    ])}
                  />
                )}
              </div>
            </div>
          )}

          {previewData && (
            <StatusBanner tone="info" title="选样预览结果（未落库锁样）">
              拟检实物：{previewData.selected_items?.map((i: Row) => `${i.code}[${i.assigned_modules?.join("+")}]${i.functional_test_groups?.length ? `（功能测试组 ${i.functional_test_groups.join("、")}）` : ""}`).join("，")}
            </StatusBanner>
          )}

          {reconcileData && (
            <StatusBanner
              tone={reconcileData.scope_consistent ? "success" : "error"}
              title={`PUB-11 报价 / 订单 / 账单 / 实收任务五维核对 (${reconcileData.order_public_no})`}
            >
              状态：{reconcileData.scope_consistent ? "完全一致 (scope_consistent = true)" : reconcileData.mismatches?.join("；")} ·
              已编译批次 {reconcileData.compiled_batches?.length ?? 0} 个 · 有效任务 {reconcileData.active_tasks?.length ?? 0} 条 ·
              未检仅保管 {reconcileData.uninspected_custody_items?.length ?? 0} 件。
            </StatusBanner>
          )}
        </>
      )}
    </Panel>
  );
}
