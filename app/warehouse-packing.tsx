"use client";

import Link from "next/link";
import { useState } from "react";
import { ErrorBlock, Panel, Table, Tag, request, stamp, upload, useLoad, type Row } from "./ui";

const channelLabels: Record<string, string> = {
  to_forwarder: "寄往集运仓", to_domestic_address: "寄往国内地址", return_to_seller: "退回商家",
  customer_self_pickup: "客户自提", customer_courier_pickup: "客户安排取件", forwarder_pickup: "集运商取件",
};
function packingProgress(job: Row) {
  if (job.returned_count > 0) return job.returned_count === job.handed_count && !job.item_count ? "已全部退回" : "部分退回";
  if (job.handed_count > 0) return job.item_count ? "部分交接" : "已交接";
  if (job.batch_state === "paid") return "待交接";
  const states: Record<string, string> = { pick_queued: "待拣货", picking: "拣货中", packing: "打包中", quoted_pending_payment: "待付款",
    repack_required: "待重新打包", cancelled: "已取消", superseded: "已替换" };
  return states[job.status] ?? job.status;
}

export function WarehousePackingDesk({ actor }: { actor?: Row }) {
  const { data, error, reload } = useLoad("/staff/packing/jobs");
  const templates = useLoad("/staff/packing/carton-templates");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const detail = useLoad(selectedId ? `/staff/packing/jobs/${selectedId}` : null);
  const [scanCode, setScanCode] = useState("");
  const [cartonTemplateId, setCartonTemplateId] = useState("");
  const [actualWeightG, setActualWeightG] = useState("");
  const [lengthCm, setLengthCm] = useState("40");
  const [widthCm, setWidthCm] = useState("30");
  const [heightCm, setHeightCm] = useState("20");
  const [weighSource, setWeighSource] = useState<"electronic_scale" | "manual_verified">("manual_verified");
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
  const shipments: Row[] = jobDetail?.shipments ?? [];
  const returnReceipts: Row[] = jobDetail?.return_receipts ?? [];
  const selectedJob = jobs.find((j) => j.id === selectedId);
  const receivables: Row[] = jobDetail?.receivables ?? [];
  const activeQuote: Row | null = jobDetail?.active_quote ?? null;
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
            `${channelLabels[j.exit_channel] ?? j.exit_channel}${j.pre_report_exit_reason ? ` · ${j.pre_report_exit_reason}` : ""}`,
            <span key="qty">共 {j.item_count + j.handed_count} 件 · 待交接 {j.item_count} · 已交接 {j.handed_count} · 已退回 {j.returned_count}</span>,
            <Tag key="st" tone={j.returned_count || j.status === "repack_required" ? "red" : j.handed_count ? "green" : "yellow"}>{packingProgress(j)}</Tag>,
            `v${j.revision}`,
            stamp(j.created_at),
            <button key="op" type="button" className="button sm" onClick={() => { setSelectedId(String(j.id)); setScanCode(""); setActualWeightG(""); setVerifyNote(""); setRepackReason(""); setActionMsg(""); setActionError(""); }}>查看详情</button>,
          ])}
          empty="当前暂无待处理的拣货合箱任务。"
        />
      </Panel>
      {selectedId && activeJob && (
        <Panel title={`任务详情 · ${activeJob.job_code}`}>
          <div className="row flexwrap" style={{ gap: 8, marginBottom: 12 }}>
            <Tag tone="outline">{packingProgress(selectedJob ?? activeJob)}</Tag>
            <Tag tone="outline">{channelLabels[activeJob.exit_channel] ?? activeJob.exit_channel}</Tag>
            <Link className="button sm" href={"/wh/dispatch-desk?job="+encodeURIComponent(activeJob.job_code)}>核对放行、登记面单与逐箱交接 →</Link>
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
            empty={shipments.length ? "本批实物均已交接，退件请在下方按原码确认实收。" : "暂无拣货条目。"}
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
                const resolvedItemIds = new FormData(e.currentTarget).getAll("carton_items").map(String);
                if (!resolvedItemIds.length) { setActionError("请勾选本箱实际已拣货的实物。"); return; }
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
                  setActualWeightG("");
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
                <fieldset key={activeJob.id}>
                  <legend>按实物码选择本箱内容（剩余 {unpackedItemIds.length} 件）</legend>
                  {pickList.filter((it) => unpackedItemIds.includes(it.item_id)).map((it) =>
                    <label className="check code" key={it.item_id}>
                      <input type="checkbox" name="carton_items" value={it.item_id} disabled={!it.picked} />
                      {it.item_code} · {it.picked ? "已拣货" : "请先扫码拣货"}
                    </label>)}
                </fieldset>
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
                <button type="submit" className="button sm" disabled={unpackedItemIds.length === 0}>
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
            <h3>寄件与交接</h3>
            <p className="small muted">打包、报价和登记运单都不会扣库存。核验实收或有效豁免及出库资格后，再逐箱扫码交接。</p>
            <Link className="button" href={"/wh/dispatch-desk?job="+encodeURIComponent(activeJob.job_code)}>
              打开 {activeJob.job_code} 寄件工作台
            </Link>

            {canOperate && shipments.length > 0 && (
              <ReturnIntake key={activeJob.id} warehouseId={activeJob.warehouse_id} shipments={shipments}
                receipts={returnReceipts} runAction={runAction} />
            )}
          </div>

          {canOperate && !shipments.length && !["cancelled", "superseded"].includes(String(activeJob.status)) && (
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

const responsibilityNames: Record<string, string> = {
  pending_review: "待核实", customer: "客户", carrier: "承运商", seller: "商家", platform: "平台",
};

export function ReturnIntake({ warehouseId, shipments, receipts, runAction }: {
  warehouseId: string; shipments: Row[]; receipts: Row[];
  runAction: (fn: () => Promise<void>, success: string) => Promise<void>;
}) {
  const [shipmentId, setShipmentId] = useState("");
  const [busy, setBusy] = useState(false);
  const available = shipments.filter((s) => ["shipped", "delivered"].includes(s.state));
  const shipment = available.find((s) => s.id === shipmentId);
  const locations = useLoad(shipment ? `/staff/storage/putaway/context?warehouse_id=${warehouseId}` : null);
  const putaway: Row[] = (locations.data?.locations ?? []).filter((l: Row) =>
    l.active && !l.frozen && !["quarantine", "unmatched", "reference"].includes(l.zone) &&
    (l.capacity == null || l.capacity > l.occupied_units + l.reserved_units));
  async function submit(fn: () => Promise<void>, success: string) {
    if (busy) return;
    setBusy(true);
    try { await runAction(fn, success); } finally { setBusy(false); }
  }

  return <section className="stack" aria-labelledby="return-heading">
    <h3 id="return-heading">拒收退件回库</h3>
    {available.length > 0 && <>
      <p className="small muted">只勾选已核对原码的实收件。责任待核、非客户责任或无适用正式费率时，不启动客户计费。</p>
      <label>原发运包裹
        <select value={shipmentId} disabled={busy} onChange={(e) => setShipmentId(e.target.value)}>
          <option value="">选择已交接包裹</option>
          {available.map((s) => <option key={s.id} value={s.id}>{s.carrier_code} · {s.tracking_norm} · {stamp(s.shipped_at)}</option>)}
        </select>
      </label>
      {locations.error && <ErrorBlock error={locations.error} />}
      {shipment && <form key={shipment.id} className="form stack" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void submit(async () => {
          const ids = form.getAll("items").map(String);
          if (!ids.length) throw new Error("请勾选本次实际收到的原实物。");
          const carrier = String(form.get("carrier") ?? "").trim();
          const tracking = String(form.get("tracking") ?? "").trim();
          if (Boolean(carrier) !== Boolean(tracking)) throw new Error("请同时填写退回承运商及独立运单号，或将两项都留空。");
          const received = String(form.get("received") ?? "");
          if (received && (Date.parse(received) > Date.now() || Date.parse(received) < Date.parse(shipment.shipped_at))) {
            throw new Error("退件实收时间不能早于交接，也不能晚于当前时间。");
          }
          const reason = String(form.get("reason") ?? "").trim();
          if (reason.length < 2) throw new Error("请填写退回原因及补录依据。");
          const photo = await upload(form.get("photo"), "dispatch");
          await request(`/staff/shipments/${shipmentId}/return-received`, "POST", {
            revision: shipment.revision, item_ids: ids, evidence_ids: [photo], location_id: form.get("location"),
            ...(carrier ? { return_carrier_code: carrier, return_tracking_no: tracking } : {}),
            ...(received ? { received_at: new Date(received).toISOString() } : {}),
            responsibility: form.get("responsibility"), return_reason: reason,
          });
          setShipmentId("");
        }, "已按实收原码回库。核责结果及保管状态见本批退件记录。");
      }}>
        <fieldset disabled={busy}>
          <legend>本次实收件</legend>
          {(shipment.return_items ?? []).filter((it: Row) => !shipment.returned_item_ids.includes(it.id)).map((it: Row) =>
            <label key={it.id} className="check code"><input type="checkbox" name="items" value={it.id} />{it.code}</label>)}
        </fieldset>
        <div className="row flexwrap" style={{ gap: 8 }}>
          <label>回库货位
            <select name="location" required defaultValue="">
              <option value="">选择本仓可用货位</option>
              {putaway.map((l) => <option key={l.id} value={l.id}>{l.code} · {l.warehouse_name_zh}</option>)}
            </select>
          </label>
          <label>退件实物照片<input type="file" name="photo" accept="image/*" required /></label>
          <label>实际收货时间（本机时区，现场登记可留空）<input type="datetime-local" name="received" step="1" /></label>
          <label>退回承运商编码（选填）<input name="carrier" maxLength={40} placeholder="如 zto" /></label>
          <label>独立退回运单（选填）<input name="tracking" minLength={5} maxLength={64} /></label>
          <label>责任归属
            <select name="responsibility" defaultValue="pending_review">
              {Object.entries(responsibilityNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
        </div>
        <label>退回原因及补录依据<textarea name="reason" required minLength={2} maxLength={500} /></label>
        <button type="submit" className="button primary" disabled={busy}>{busy ? "正在登记…" : "确认本次实收并回库"}</button>
      </form>}
    </>}
    {receipts.map((r) => <div key={r.id} className="stack">
      <strong>{stamp(r.received_at)} · {r.return_tracking_norm ?? "无独立退回单号"} · {r.returned_item_ids.length} 件</strong>
      <span>{r.return_reason}</span>
      {(r.storage_reviews ?? []).map((item: Row) => <div key={item.clock_id} className="cell-stack">
        <span><strong className="code">{item.code}</strong> · {responsibilityNames[item.responsibility]}
          {item.reviewed_at ? `（${stamp(item.reviewed_at)} 已核实）` : ""} · {item.policy_version ?? "无适用已发布保管政策"}</span>
        <span>{item.status.endsWith("_stopped") ? "本次保管已结束" :
          item.free_until ? `免费保管至 ${stamp(item.free_until)}` : "未启动客户仓储计费"}</span>
        {item.can_review && item.responsibility === "customer" && !item.policy_version && <span>暂不计费。无适用的原政策，不能套用新价格。</span>}
        {item.can_review && (item.responsibility !== "customer" || item.policy_version) && <form className="form inline-form" onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const decision = String(fields.get("decision"));
          void submit(async () => {
            await request(`/staff/storage/clocks/${item.clock_id}/transition`, "POST", {
              action: "resolve_return_responsibility", return_responsibility: decision,
              reason: fields.get("reason"), ...(decision === "customer" && fields.get("tier") ? { return_tier: fields.get("tier") } : {}),
            });
          }, "核责已留档。待核期间不追溯计费。");
        }}>
          <label>核责结果<select name="decision" required defaultValue="">
            <option value="">请选择核责结果</option>
            {Object.entries(responsibilityNames).filter(([key]) => key !== "pending_review" &&
              (key !== "customer" || item.policy_version) && (item.responsibility !== "customer" || key === "customer"))
              .map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          {item.policy_version && <label>客户责任档位<select name="tier" defaultValue="">
            <option value="">按已核实原档位</option>
            <option value="light_item">轻小件</option>
            {item.category === "apparel" && <><option value="standard_apparel">标准服装</option><option value="heavy_apparel">重型服装</option></>}
          </select></label>}
          <label>核责依据<input name="reason" required minLength={2} maxLength={400} /></label>
          <button type="submit" className="button sm" disabled={busy}>确认核责</button>
        </form>}
      </div>)}
    </div>)}
  </section>;
}
