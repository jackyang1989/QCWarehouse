"use client";

import { useState } from "react";
import { ErrorBlock, Panel, Table, Tag, request, stamp, useLoad, type Row } from "./ui";

export function WarehousePackingDesk({ actor }: { actor?: Row }) {
  const { data, error, reload } = useLoad("/staff/packing/jobs");
  const templates = useLoad("/staff/packing/carton-templates");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const detail = useLoad(selectedId ? `/staff/packing/jobs/${selectedId}` : null);
  const [scanCode, setScanCode] = useState("");
  const [cartonTemplateId, setCartonTemplateId] = useState("");
  const [cartonItemIdsText, setCartonItemIdsText] = useState("");
  const [actualWeightG, setActualWeightG] = useState("1200");
  const [lengthCm, setLengthCm] = useState("40");
  const [widthCm, setWidthCm] = useState("30");
  const [heightCm, setHeightCm] = useState("20");
  const [weighSource, setWeighSource] = useState<"electronic_scale" | "manual_verified">("electronic_scale");
  const [verifyNote, setVerifyNote] = useState("");
  const [repackReason, setRepackReason] = useState("");
  const [actionError, setActionError] = useState<string>("");
  const [actionMsg, setActionMsg] = useState<string>("");

  const jobs: Row[] = data?.items ?? [];
  const tplRows: Row[] = templates.data?.items ?? [];
  const canOperate = Boolean(actor?.roles?.some((r: string) => ["warehouse_admin", "super_admin"].includes(r)));

  const jobDetail = detail.data;
  const activeJob: Row | null = jobDetail?.job ?? null;
  const pickList: Row[] = jobDetail?.pick_list ?? [];
  const cartons: Row[] = jobDetail?.cartons ?? [];
  const dispatches: Row[] = jobDetail?.dispatches ?? [];
  const shipments: Row[] = jobDetail?.shipments ?? [];
  const returnReceipts: Row[] = jobDetail?.return_receipts ?? [];
  const receivables: Row[] = jobDetail?.receivables ?? [];
  const activeQuote: Row | null = jobDetail?.active_quote ?? null;
  const cainiaoSheet = useLoad(selectedId ? `/staff/packing/jobs/${selectedId}/cainiao-sheet` : null);
  const [dispatchCartonId, setDispatchCartonId] = useState("");
  const [carrierCode, setCarrierCode] = useState("zto");
  const [trackingNo, setTrackingNo] = useState("");
  const [scannedCartonCode, setScannedCartonCode] = useState("");
  const [actualCostCnyYuan, setActualCostCnyYuan] = useState("");
  const [externalOrderRef, setExternalOrderRef] = useState("");
  const [handoverMediaId, setHandoverMediaId] = useState("");
  const [returnShipmentId, setReturnShipmentId] = useState("");
  const [returnLocationId, setReturnLocationId] = useState("");
  const [returnCarrierCode, setReturnCarrierCode] = useState("zto");
  const [returnTrackingNo, setReturnTrackingNo] = useState("");
  const [returnReason, setReturnReason] = useState("");
  const [returnResponsibility, setReturnResponsibility] = useState("carrier");

  const packedItemIds = new Set(
    cartons
      .filter((c: Row) => c.status !== "voided")
      .flatMap((c: Row) => (Array.isArray(c.item_ids) ? (c.item_ids as string[]) : [])),
  );
  const unpackedItemIds = pickList
    .map((it: Row) => String(it.item_id))
    .filter((id: string) => !packedItemIds.has(id));

  async function runAction(fn: () => Promise<void>, successMessage: string) {
    setActionError("");
    setActionMsg("");
    try {
      await fn();
      setActionMsg(successMessage);
      detail.reload();
      cainiaoSheet.reload();
      reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <div className="page-head row">
        <div>
          <h1>拣货合箱、实测称重与正式报价工作台</h1>
          <p className="muted">
            严格校对库位拣货、跨单同客户合箱分箱、实测重量与外箱长宽高录入，并调用统一运费引擎生成正式报价；打包称重不等于已交接出库。
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>刷新打包任务</button>
        </div>
      </div>
      {error && <ErrorBlock error={error} />}
      {actionError && <ErrorBlock error={actionError} />}
      {actionMsg && <Panel title="操作结果"><p className="small">{actionMsg}</p></Panel>}
      <Panel title="待拣货 / 打包任务队列">
        <Table
          headers={["任务编号", "出库渠道 / 报告前原因", "件数", "状态", "版本号", "创建时间", "操作"]}
          rows={jobs.map((j: Row) => [
            <span key="c" className="code">{j.job_code}</span>,
            `${j.exit_channel}${j.pre_report_exit_reason ? ` · ${j.pre_report_exit_reason}` : ""}`,
            String(j.item_count ?? 0),
            <Tag key="st" tone={j.status === "quoted_pending_payment" ? "green" : j.status === "repack_required" ? "red" : "yellow"}>{j.status}</Tag>,
            `v${j.revision}`,
            stamp(j.created_at),
            <button key="op" type="button" className="button sm" onClick={() => setSelectedId(String(j.id))}>查看详情</button>,
          ])}
          empty="当前暂无待处理的拣货合箱任务。"
        />
      </Panel>
      {selectedId && activeJob && (
        <Panel title={`任务详情 · ${activeJob.job_code}`}>
          <div className="row flexwrap" style={{ gap: 8, marginBottom: 12 }}>
            <Tag tone="outline">{activeJob.status}</Tag>
            <Tag tone="outline">{activeJob.exit_channel}</Tag>
            <span className="small muted">目的仓/地址快照：{activeJob.destination_snapshot?.recipient} · {activeJob.destination_snapshot?.address}</span>
          </div>

          {activeJob.exit_channel === "return_to_seller" && activeJob.prepaid_label_info?.waybill_no && (
            <div className="panel" style={{ marginBottom: 12, padding: 12 }}>
              <p className="small">
                <strong>卖家预付面单：</strong>{activeJob.prepaid_label_info.carrier_code} / <span className="code">{activeJob.prepaid_label_info.waybill_no}</span>
                {" · "}核验状态：<Tag tone={activeJob.prepaid_label_info.verified ? "green" : "yellow"}>{activeJob.prepaid_label_info.verified ? "已核验" : "待员工核验"}</Tag>
              </p>
              {canOperate && !activeJob.prepaid_label_info.verified && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) && (
                <div className="form inline-form" style={{ marginTop: 8 }}>
                  <input
                    value={verifyNote}
                    onChange={(e) => setVerifyNote(e.target.value)}
                    placeholder="核验备注（如：已比对卖家面单二维码）"
                  />
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={() =>
                      runAction(
                        () => request(`/staff/packing/jobs/${selectedId}/verify-prepaid-label`, "POST", { verified: true, note: verifyNote || undefined }),
                        "已核验卖家预付面单。",
                      )
                    }
                  >
                    确认预付面单有效
                  </button>
                  <button
                    type="button"
                    className="button sm"
                    onClick={() =>
                      runAction(
                        () => request(`/staff/packing/jobs/${selectedId}/verify-prepaid-label`, "POST", { verified: false, note: verifyNote || "面单不可用" }),
                        "已驳回卖家预付面单。",
                      )
                    }
                  >
                    驳回面单
                  </button>
                </div>
              )}
            </div>
          )}

          {canOperate && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) && (
            <form
              className="form inline-form"
              style={{ marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                runAction(async () => {
                  await request(`/staff/packing/jobs/${selectedId}/pick-scan`, "POST", { scanned_code: scanCode });
                  setScanCode("");
                }, "拣货扫码核验已记录。");
              }}
            >
              <label>
                扫码核对样品编码
                <input value={scanCode} onChange={(e) => setScanCode(e.target.value)} required placeholder="输入或扫描样品码" />
              </label>
              <button type="submit" className="primary">核验拣货</button>
            </form>
          )}

          <Table
            headers={["顺序", "样品编号", "订单号", "所在库位", "状态"]}
            rows={pickList.map((it: Row) => [
              String(it.pick_sequence),
              <span key="ic" className="code">{it.item_code}</span>,
              it.order_public_no ?? "无关联委托",
              it.location_code ?? "—",
              <Tag key="pk" tone={it.picked ? "green" : "yellow"}>{it.picked ? "已扫码核对" : "待拣货"}</Tag>,
            ])}
            empty="暂无拣货条目。"
          />

          <div style={{ marginTop: 16 }}>
            <h3>装箱与实测称重记录</h3>
            <Table
              headers={["箱号", "件数", "实测重量(g)", "外箱尺寸(cm) / 体积(cbm)", "称重来源", "状态", "操作"]}
              rows={cartons.map((c: Row) => [
                <span key="cn" className="code">{c.carton_no}</span>,
                String(Array.isArray(c.item_ids) ? c.item_ids.length : 0),
                String(c.actual_weight_g),
                `${c.length_cm} × ${c.width_cm} × ${c.height_cm} / ${Number(c.volume_cbm ?? 0).toFixed(4)}`,
                String(c.weigh_source ?? "manual_verified"),
                <Tag key="cs" tone={c.status === "sealed" ? "green" : c.status === "voided" ? "red" : "yellow"}>{c.status}</Tag>,
                canOperate && c.status === "open" && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) ? (
                  <button
                    key="seal"
                    type="button"
                    className="button sm primary"
                    onClick={() =>
                      runAction(
                        () => request(`/staff/packing/jobs/${selectedId}/cartons/${c.id}/seal`, "POST", {}),
                        `纸箱 ${c.carton_no} 已封箱确认实测重尺。`,
                      )
                    }
                  >
                    封箱确认
                  </button>
                ) : (
                  "—"
                ),
              ])}
              empty="尚未创建合箱纸箱。"
            />
          </div>

          {canOperate && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) && (
            <form
              className="form stack"
              style={{ marginTop: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                const targetIds = cartonItemIdsText
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                const resolvedItemIds = targetIds.length > 0 ? targetIds : unpackedItemIds;
                runAction(async () => {
                  await request(`/staff/packing/jobs/${selectedId}/cartons`, "POST", {
                    ...(cartonTemplateId ? { carton_template_id: cartonTemplateId } : {}),
                    item_ids: resolvedItemIds,
                    actual_weight_g: Number(actualWeightG),
                    length_cm: Number(lengthCm),
                    width_cm: Number(widthCm),
                    height_cm: Number(heightCm),
                    weigh_source: weighSource,
                  });
                  setCartonItemIdsText("");
                }, "已录入纸箱与实测重量尺寸。");
              }}
            >
              <div className="row flexwrap" style={{ gap: 8 }}>
                <label>
                  标准纸箱模板
                  <select value={cartonTemplateId} onChange={(e) => setCartonTemplateId(e.target.value)}>
                    <option value="">自定义纸箱</option>
                    {tplRows.map((t: Row) => (
                      <option key={t.id} value={t.id}>{t.code} ({t.length_cm}x{t.width_cm}x{t.height_cm}cm)</option>
                    ))}
                  </select>
                </label>
                <label>
                  箱内样品 ID（留空则自动全选未装箱 {unpackedItemIds.length} 件）
                  <input
                    value={cartonItemIdsText}
                    onChange={(e) => setCartonItemIdsText(e.target.value)}
                    placeholder={unpackedItemIds.slice(0, 2).join(",") || "全部已分配"}
                  />
                </label>
                <label>
                  实测重量 (g)
                  <input type="number" min="1" value={actualWeightG} onChange={(e) => setActualWeightG(e.target.value)} required />
                </label>
                <label>
                  长 (cm)
                  <input type="number" step="0.1" min="1" value={lengthCm} onChange={(e) => setLengthCm(e.target.value)} required />
                </label>
                <label>
                  宽 (cm)
                  <input type="number" step="0.1" min="1" value={widthCm} onChange={(e) => setWidthCm(e.target.value)} required />
                </label>
                <label>
                  高 (cm)
                  <input type="number" step="0.1" min="1" value={heightCm} onChange={(e) => setHeightCm(e.target.value)} required />
                </label>
                <label>
                  称重来源
                  <select value={weighSource} onChange={(e) => setWeighSource(e.target.value as "electronic_scale" | "manual_verified")}>
                    <option value="electronic_scale">电子秤同步</option>
                    <option value="manual_verified">人工复核录入</option>
                  </select>
                </label>
              </div>
              <div className="row flexwrap" style={{ gap: 8 }}>
                <button type="submit" className="button sm" disabled={unpackedItemIds.length === 0 && !cartonItemIdsText.trim()}>
                  创建 / 更新纸箱并录入重尺
                </button>
                {["weighed_ready_for_quote", "packing"].includes(String(activeJob.status)) && (
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={() =>
                      runAction(
                        () => request(`/staff/packing/jobs/${selectedId}/formal-quote`, "POST", {}),
                        "已基于实测重量尺寸生成正式报价与应收账单。",
                      )
                    }
                  >
                    生成正式运费与包材报价
                  </button>
                )}
              </div>
            </form>
          )}

          {(activeQuote || receivables.length > 0) && (
            <div style={{ marginTop: 12 }}>
              <h3>正式报价与应收汇总</h3>
              {activeQuote && (
                <p className="small">
                  报价版本 v{activeQuote.revision} · 金额 ${(Number(activeQuote.amount_cents) / 100).toFixed(2)} · 有效期至 {stamp(activeQuote.expires_at)}
                </p>
              )}
              {receivables.length > 0 && (
                <p className="small muted">
                  应收明细：{receivables.map((r: Row) => `${r.purpose}: $${(Number(r.amount_cents) / 100).toFixed(2)} (${r.state})`).join(" · ")}
                </p>
              )}
            </div>
          )}

          <div style={{ marginTop: 16 }}>
            <h3>人工菜鸟寄件资料、逐箱扫码交接与拒收退件</h3>
            {cainiaoSheet.data?.copy_blocks && (
              <div className="panel" style={{ padding: 12, marginBottom: 12 }}>
                <p className="small">
                  <strong>人工寄件模式（未接国内自动下单/电子面单 API）：</strong>
                  <Tag tone={cainiaoSheet.data?.release_eligibility?.eligible ? "green" : "red"}>
                    {cainiaoSheet.data?.release_eligibility?.eligible ? "已实付解锁可交接" : "未解锁/存在冻结拦截"}
                  </Tag>
                </p>
                <div className="row flexwrap" style={{ gap: 8, marginTop: 8 }}>
                  <button
                    type="button"
                    className="button sm"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        void navigator.clipboard.writeText(String(cainiaoSheet.data?.copy_blocks?.recipient_copy_text ?? ""));
                      }
                      setActionMsg("已复制完整菜鸟收件人信息（含原集运识别文字）。");
                    }}
                  >
                    一键复制菜鸟收件资料
                  </button>
                  <button
                    type="button"
                    className="button sm"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        void navigator.clipboard.writeText(String(cainiaoSheet.data?.copy_blocks?.sender_copy_text ?? ""));
                      }
                      setActionMsg("已复制仓库寄件人信息。");
                    }}
                  >
                    复制仓库寄件人信息
                  </button>
                </div>
                <pre className="small" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>
                  {String(cainiaoSheet.data.copy_blocks.recipient_copy_text ?? "")}
                </pre>
              </div>
            )}

            <Table
              headers={["箱号 / 内部箱贴", "寄件状态", "承运商 / 运单号", "实付运费成本", "交接时间"]}
              rows={cartons
                .filter((c: Row) => c.status !== "voided")
                .map((c: Row) => {
                  const disp = dispatches.find((d: Row) => d.carton_id === c.id);
                  return [
                    <span key="cl" className="code">{c.carton_no} / {c.internal_label_code}</span>,
                    <Tag key="ds" tone={disp?.dispatch_state === "handed_over" ? "green" : disp?.dispatch_state === "return_received" ? "red" : "yellow"}>
                      {disp?.dispatch_state ?? "ready_to_book"}
                    </Tag>,
                    disp?.tracking_norm ? `${disp.carrier_code} · ${disp.tracking_norm}` : "待登记运单",
                    disp?.actual_shipping_cost_cny_cents != null
                      ? `¥${(Number(disp.actual_shipping_cost_cny_cents) / 100).toFixed(2)}`
                      : "未录/无成本权限",
                    disp?.handed_over_at ? stamp(disp.handed_over_at) : "未实际交接",
                  ];
                })}
              empty="暂无已封箱纸箱。"
            />

            {canOperate && cartons.some((c: Row) => c.status === "sealed") && (
              <div className="form stack" style={{ marginTop: 12 }}>
                <div className="row flexwrap" style={{ gap: 8 }}>
                  <label>
                    选择封箱纸箱
                    <select value={dispatchCartonId} onChange={(e) => setDispatchCartonId(e.target.value)}>
                      <option value="">请选择纸箱</option>
                      {cartons
                        .filter((c: Row) => c.status === "sealed")
                        .map((c: Row) => (
                          <option key={c.id} value={c.id}>{c.carton_no} ({c.internal_label_code})</option>
                        ))}
                    </select>
                  </label>
                  <label>
                    承运商编码
                    <input value={carrierCode} onChange={(e) => setCarrierCode(e.target.value)} placeholder="zto / sf / yto" />
                  </label>
                  <label>
                    运单号
                    <input value={trackingNo} onChange={(e) => setTrackingNo(e.target.value)} placeholder="扫码或粘贴菜鸟运单号" />
                  </label>
                  <label>
                    外部菜鸟单号（可选）
                    <input value={externalOrderRef} onChange={(e) => setExternalOrderRef(e.target.value)} placeholder="CN-..." />
                  </label>
                  <label>
                    实际快递成本 (CNY 元，可选)
                    <input value={actualCostCnyYuan} onChange={(e) => setActualCostCnyYuan(e.target.value)} placeholder="如 18.50" />
                  </label>
                  <label>
                    扫码箱贴条码（物理交接必填）
                    <input value={scannedCartonCode} onChange={(e) => setScannedCartonCode(e.target.value)} placeholder="扫描内部箱贴编码" />
                  </label>
                  <label>
                    交接留证媒体 ID（物理交接必填）
                    <input value={handoverMediaId} onChange={(e) => setHandoverMediaId(e.target.value)} placeholder="已上传 dispatch/label_photo UUID" />
                  </label>
                </div>
                <div className="row flexwrap" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="button sm"
                    disabled={!dispatchCartonId}
                    onClick={() =>
                      runAction(
                        () =>
                          request(`/staff/packing/jobs/${selectedId}/cartons/${dispatchCartonId}/waybill`, "POST", {
                            external_channel: "cainiao_merchant",
                            ...(externalOrderRef.trim() ? { external_order_ref: externalOrderRef.trim() } : {}),
                            ...(carrierCode.trim() && trackingNo.trim() ? { carrier_code: carrierCode.trim(), tracking_no: trackingNo.trim() } : {}),
                            ...(actualCostCnyYuan.trim()
                              ? { actual_shipping_cost_cny_cents: Math.round(Number(actualCostCnyYuan) * 100) }
                              : {}),
                          }),
                        "已登记人工菜鸟运单（未实际交接前不扣库存）。",
                      )
                    }
                  >
                    登记人工运单（不扣库存）
                  </button>
                  <button
                    type="button"
                    className="button sm primary"
                    disabled={!dispatchCartonId || !scannedCartonCode.trim() || !handoverMediaId.trim()}
                    onClick={() =>
                      runAction(
                        () =>
                          request(`/staff/packing/jobs/${selectedId}/cartons/${dispatchCartonId}/handover`, "POST", {
                            scanned_carton_code: scannedCartonCode.trim(),
                            ...(carrierCode.trim() ? { carrier_code: carrierCode.trim() } : {}),
                            ...(trackingNo.trim() ? { tracking_no: trackingNo.trim() } : {}),
                            evidence_ids: [handoverMediaId.trim()],
                            ...(actualCostCnyYuan.trim()
                              ? { actual_shipping_cost_cny_cents: Math.round(Number(actualCostCnyYuan) * 100) }
                              : {}),
                          }),
                        "已完成逐箱扫码物理交接并扣减对应箱内库存。",
                      )
                    }
                  >
                    逐箱扫码物理交接出库
                  </button>
                </div>
              </div>
            )}

            {canOperate && shipments.length > 0 && (
              <div className="form stack" style={{ marginTop: 12 }}>
                <h4 className="small">拒收退件回库登记（独立退回运单，保留原发运与账务记录）</h4>
                <div className="row flexwrap" style={{ gap: 8 }}>
                  <label>
                    已发运包裹
                    <select value={returnShipmentId} onChange={(e) => setReturnShipmentId(e.target.value)}>
                      <option value="">选择发运包裹</option>
                      {shipments.map((s: Row) => (
                        <option key={s.id} value={s.id}>{s.carrier_code}:{s.tracking_norm} ({s.state})</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    回库货位 ID
                    <input value={returnLocationId} onChange={(e) => setReturnLocationId(e.target.value)} placeholder="storage_location UUID" />
                  </label>
                  <label>
                    独立退回承运商 / 单号
                    <input value={returnCarrierCode} onChange={(e) => setReturnCarrierCode(e.target.value)} placeholder="zto" />
                  </label>
                  <label>
                    独立退回运单号
                    <input value={returnTrackingNo} onChange={(e) => setReturnTrackingNo(e.target.value)} placeholder="RET-..." />
                  </label>
                  <label>
                    责任归属
                    <select value={returnResponsibility} onChange={(e) => setReturnResponsibility(e.target.value)}>
                      <option value="carrier">carrier</option>
                      <option value="customer">customer</option>
                      <option value="platform">platform</option>
                      <option value="seller">seller</option>
                    </select>
                  </label>
                  <label>
                    退回原因
                    <input value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="收件人拒收/地址退回" />
                  </label>
                </div>
                <button
                  type="button"
                  className="button sm"
                  disabled={!returnShipmentId || !returnLocationId.trim() || !handoverMediaId.trim() || !returnReason.trim()}
                  onClick={() => {
                    const targetShipment = shipments.find((s: Row) => s.id === returnShipmentId);
                    if (!targetShipment) return;
                    runAction(
                      () =>
                        request(`/staff/shipments/${returnShipmentId}/return-received`, "POST", {
                          revision: Number(targetShipment.revision ?? 1),
                          item_ids: targetShipment.item_ids ?? [],
                          evidence_ids: [handoverMediaId.trim()],
                          location_id: returnLocationId.trim(),
                          ...(returnCarrierCode.trim() && returnTrackingNo.trim()
                            ? { return_carrier_code: returnCarrierCode.trim(), return_tracking_no: returnTrackingNo.trim() }
                            : {}),
                          responsibility: returnResponsibility,
                          return_reason: returnReason.trim(),
                        }),
                      "已登记拒收退件回库与独立退回运单。",
                    );
                  }}
                >
                  登记拒收退件回库
                </button>
              </div>
            )}

            {returnReceipts.length > 0 && (
              <p className="small muted" style={{ marginTop: 8 }}>
                已登记退回：{returnReceipts.map((r: Row) => `${r.return_carrier_code ?? ""}:${r.return_tracking_norm ?? "无退单号"} (${r.responsibility})`).join(" · ")}
              </p>
            )}
          </div>

          {canOperate && !["cancelled", "superseded"].includes(String(activeJob.status)) && (
            <form
              className="form inline-form"
              style={{ marginTop: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                runAction(async () => {
                  await request(`/staff/packing/jobs/${selectedId}/reopen-repack`, "POST", { reason: repackReason });
                  setRepackReason("");
                }, "已作废原报价并重开打包分箱。");
              }}
            >
              <label>
                重开分箱 / 改址原因
                <input
                  value={repackReason}
                  onChange={(e) => setRepackReason(e.target.value)}
                  required
                  placeholder="如：客户更换收货地址或调整分箱"
                />
              </label>
              <button type="submit" className="button sm">重开打包并作废旧报价</button>
            </form>
          )}
        </Panel>
      )}
    </>
  );
}
