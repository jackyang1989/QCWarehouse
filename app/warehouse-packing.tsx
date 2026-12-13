"use client";

import Link from "next/link";
import {PickupSettings} from "./warehouse-pickup";
import {isPickupMethod} from "./customer-delivery-options";
import { EarlyExitReviewQueue } from "./pre-report-exits";
import { useEffect, useRef, useState } from "react";
import { ErrorBlock, Panel, Table, Tag, request, stamp, upload, useLoad, type Row } from "./ui";

import { useLocale } from "./locale-context";

function hasSellerLabel(job?: Row | null) {
  return job?.exit_channel === "return_to_seller" && !!job.prepaid_label_info;
}

function usePackingCopy(){
  const zh=useLocale().locale==="zh-CN";
  const tr=(cn:string,en:string)=>zh?cn:en;
  const channelLabels: Record<string, string> = {
    to_forwarder: tr("寄往集运仓","Send to forwarder"), to_domestic_address: tr("寄往国内地址","Domestic delivery"), return_to_seller: tr("退回商家","Return to seller"),
    customer_self_pickup: tr("客户自提","Customer pickup"), customer_courier_pickup: tr("客户安排取件","Customer-arranged collection"), forwarder_pickup: tr("集运商取件","Forwarder pickup"),
  };
  function packingProgress(job: Row, quoteAllowed = !hasSellerLabel(job)) {
    if (job.returned_count > 0) return job.returned_count === job.handed_count && !job.item_count ? tr("已全部退回","All returned") : tr("部分退回","Partially returned");
    if (job.handed_count > 0) return job.item_count ? tr("部分交接","Partially handed over") : tr("已交接","Handed over");
    if (job.batch_state === "paid" && !["cancelled","repack_required","superseded"].includes(job.status))
      return tr("待核放行","Check release");
    if (job.status === "weighed_ready_for_quote" && !quoteAllowed)
      return tr("已称重，待核面单","Weighed, awaiting label check");
    if (job.status === "quoted_pending_payment" && hasSellerLabel(job))
      return tr("待核款项和面单","Check payment and label");
    const states: Record<string, string> = { pick_queued: tr("待拣货","Awaiting pick"), picking: tr("拣货中","Picking"), packing: tr("打包中","Packing"), quoted_pending_payment: tr("待付款","Awaiting payment"),
      repack_required: tr("待重新打包","Repack required"), cancelled: tr("已取消","Cancelled"), superseded: tr("已替换","Superseded") };
    return states[job.status] ?? (job.status==="weighed_ready_for_quote"?tr("已称重，待报价","Weighed, ready to quote"):job.status);
  }
  const responsibilityNames: Record<string, string> = {
    pending_review: tr("待核实","Under review"), customer: tr("客户","Customer"), carrier: tr("承运商","Carrier"), seller: tr("商家","Seller"), platform: tr("平台","Platform"),
  };
  const labels:Record<string,string>={
    open:tr("未封箱","Open"),sealed:tr("已封箱","Sealed"),voided:tr("已作废","Voided"),
    electronic_scale:tr("电子秤同步","Connected scale"),manual_verified:tr("人工复核录入","Manually verified"),
    packing_handling:tr("打包与操作费","Packing and handling"),seller_return:tr("退回商家运费","Return shipping"),
    domestic_freight:tr("国内运费","Domestic freight"),pending:tr("待支付","Pending payment"),
    underpaid:tr("未足额支付","Underpaid"),unpaid:tr("未支付","Unpaid"),paid:tr("已结清","Settled"),outstanding:tr("待结清","Outstanding"),
    cancelled:tr("已取消","Cancelled"),refunded:tr("已退款","Refunded"),waived:tr("已豁免","Waived"),disputed:tr("争议中","Disputed"),
    cancelled_before_inspection:tr("检查前取消","Cancelled before inspection"),wrong_item_received:tr("收到错件","Wrong item"),
    over_received_surplus:tr("实收超出委托","Surplus items"),uncommissioned_item:tr("未委托实物","Item outside order"),
    uninspectable_item:tr("无法检查","Cannot inspect"),scope_change_declined:tr("范围变更未获同意","Scope change declined"),
  };
  return {tr,zh,packingProgress,channelLabels,responsibilityNames,label:(code:string)=>labels[code]??code?.replaceAll("_"," ")??"—"};
}

export function WarehousePackingDesk({ actor }: { actor?: Row }) {
  const {tr,label,channelLabels,packingProgress}=usePackingCopy();
  const { data, error, reload, refreshing } = useLoad("/staff/packing/jobs");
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
  const [repackReason, setRepackReason] = useState("");
  const [actionError, setActionError] = useState<string>("");
  const [actionMsg, setActionMsg] = useState<string>("");

  const jobs: Row[] = data?.items ?? [];
  const tplRows: Row[] = templates.data?.items ?? [];
  const canOperate = Boolean(actor?.roles?.some((r: string) => ["warehouse_admin", "super_admin"].includes(r)));

  const jobDetail = detail.data;
  const activeJob: Row | null = jobDetail?.job ?? null;
  const pickup=isPickupMethod(activeJob?.exit_channel);
  const dispatchNotes: string[] = !error && !detail.error && !detail.refreshing && activeJob?.id === selectedId &&
    Array.isArray(jobDetail?.customer_dispatch_notes)
    ? jobDetail.customer_dispatch_notes.filter((note: unknown) => typeof note === "string" && note.trim().length > 0)
    : [];
  const pickList: Row[] = jobDetail?.pick_list ?? [];
  const cartons: Row[] = jobDetail?.cartons ?? [];
  const shipments: Row[] = jobDetail?.shipments ?? [];
  const returnReceipts: Row[] = jobDetail?.return_receipts ?? [];
  const selectedJob = jobs.find((j) => j.id === selectedId);
  const receivables: Row[] = jobDetail?.receivables ?? [];
  const activeQuote: Row | null = jobDetail?.active_quote ?? null;
  const prepaid = hasSellerLabel(activeJob) || hasSellerLabel(selectedJob);
  const review = hasSellerLabel(activeJob) && activeJob?.id === selectedId && !error && !refreshing && !detail.error && !detail.refreshing
    ? jobDetail?.prepaid_label_review : null;
  const labelGate = useSellerLabelGate(activeJob, cartons, activeQuote, review, detail.reload);
  const quoteAllowed = !prepaid || (labelGate.verified && !labelGate.busy);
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
          <h1>{tr("拣货合箱、实测称重与正式报价工作台","Pick, pack and quote")}</h1>
          <p className="muted">
            {tr("严格校对库位拣货、跨单同客户合箱分箱、实测重量与外箱长宽高录入，并调用统一运费引擎生成正式报价；打包称重不等于已交接出库。","Verify each storage location and item. Pack items for the same customer together or separately. Measure weight and dimensions before quoting. Packing does not release stock.")}
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button sm" onClick={reload}>{tr("刷新打包任务","Refresh packing jobs")}</button>
        </div>
      </div>
      {error && <ErrorBlock error={error} />}
      {actionError && <ErrorBlock error={actionError} />}
      {actionMsg && <Panel title={tr("操作结果","Result")}><p className="small">{actionMsg}</p></Panel>}
      {canOperate&&<PickupSettings/>}
      {canOperate&&<EarlyExitReviewQueue/>}
      <Panel title={tr("待拣货 / 打包任务队列","Pick and pack queue")}>
        <Table
          headers={[tr("任务编号","Job"), tr("出库渠道 / 报告前原因","Delivery / early exit reason"), tr("件数","Items"), tr("状态","Status"), tr("版本号","Version"), tr("创建时间","Created"), tr("操作","Action")]}
          rows={jobs.map((j: Row) => [
            <span key="c" className="code">{j.job_code}</span>,
            `${channelLabels[j.exit_channel] ?? j.exit_channel}${j.pre_report_exit_reason ? ` · ${label(j.pre_report_exit_reason)}` : ""}`,
            <span key="qty">{tr("共 ","Total ")}{j.item_count + j.handed_count}{tr(" 件 · 待交接 "," · Pending ")}{j.item_count}{tr(" · 已交接 "," · Sent ")}{j.handed_count}{tr(" · 已退回 "," · Returned ")}{j.returned_count}</span>,
            <Tag key="st" tone={j.returned_count || j.status === "repack_required" ? "red" : j.handed_count ? "green" : "yellow"}>{packingProgress(j)}</Tag>,
            `v${j.revision}`,
            stamp(j.created_at),
            <button key="op" type="button" className="button sm" onClick={() => {
              if (selectedId === j.id) detail.reload();
              setSelectedId(String(j.id)); setScanCode(""); setActualWeightG(""); setRepackReason(""); setActionMsg(""); setActionError("");
            }}>{tr("查看详情","View details")}</button>,
          ])}
          empty={tr("当前暂无待处理的拣货合箱任务。","No active pick or pack jobs.")}
        />
      </Panel>
      {selectedId && activeJob && (
        <Panel title={tr("任务详情 · ","Job details · ")+activeJob.job_code}>
          <div className="row flexwrap" style={{ gap: 8, marginBottom: 12 }}>
            <Tag tone="outline">{packingProgress(prepaid ? { ...selectedJob, ...activeJob } : selectedJob ?? activeJob, quoteAllowed)}</Tag>
            <Tag tone="outline">{channelLabels[activeJob.exit_channel] ?? activeJob.exit_channel}</Tag>
            <Link className="button sm" href={"/wh/dispatch-desk?job="+encodeURIComponent(activeJob.job_code)}>{tr("核对放行、登记面单与逐箱交接 →","Check release, register labels and hand over cartons →")}</Link>
          </div>

          {dispatchNotes.length > 0 && <section className="notice">
            <h3>{tr("客户发运备注","Customer dispatch notes")}</h3>
            <p className="small muted">{tr("仅供参考，不是付款凭证、放行授权或内部作业指令。","For reference only. These notes are not proof of payment, release authorization or staff instructions.")}</p>
            <ul translate="no" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {dispatchNotes.map((note, index) => <li key={index} dir="auto">{note}</li>)}
            </ul>
          </section>}

          {activeJob.exit_channel === "return_to_seller" && activeJob.prepaid_label_info?.waybill_no && (
            detail.error || activeJob.id !== selectedId
              ? <ErrorBlock error={tr("面单状态暂不可用，请重新查看任务详情。","Label status unavailable. Reopen job details.")} />
              : <SellerLabelReview key={activeJob.id + ":" + activeJob.revision + ":" + activeJob.prepaid_label_info.waybill_no} job={activeJob} gate={labelGate}
                  canOperate={canOperate && !error} refresh={detail.reload} runAction={runAction} />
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
                }, tr("拣货扫码核验已记录。","Pick scan recorded."));
              }}
            >
              <label>
                {tr("扫码核对样品编码","Check item code")}
                <input value={scanCode} onChange={(e) => setScanCode(e.target.value)} required placeholder={tr("输入或扫描样品码","Enter or scan the item code")} />
              </label>
              <button type="submit" className="primary">{tr("核验拣货","Confirm pick")}</button>
            </form>
          )}

          <Table
            headers={[tr("顺序","Sequence"), tr("样品编号","Item code"), tr("订单号","Order"), tr("所在库位","Storage location"), tr("状态","Status")]}
            rows={pickList.map((it: Row) => [
              String(it.pick_sequence),
              <span key="ic" className="code">{it.item_code}</span>,
              it.order_public_no ?? tr("无关联委托","No linked order"),
              it.location_code ?? "—",
              <Tag key="pk" tone={it.picked ? "green" : "yellow"}>{it.picked ? tr("已扫码核对","Scan confirmed") : tr("待拣货","Awaiting pick")}</Tag>,
            ])}
            empty={shipments.length ? tr("本批实物均已交接，退件请在下方按原码确认实收。","All items were handed over. Confirm returns below using original codes.") : tr("暂无拣货条目。","No items to pick.")}
          />

          <div style={{ marginTop: 16 }}>
            <h3>{tr("装箱与实测称重记录","Cartons and measured weights")}</h3>
            <Table
              headers={[tr("箱号","Carton"), tr("件数","Items"), tr("实测重量(g)","Weight (g)"), tr("外箱尺寸(cm) / 体积(cbm)","Dimensions (cm) / volume (m³)"), tr("称重来源","Weight source"), tr("状态","Status"), tr("操作","Action")]}
              rows={cartons.map((c: Row) => [
                <span key="cn" className="code">{c.carton_no}</span>,
                String(Array.isArray(c.item_ids) ? c.item_ids.length : 0),
                String(c.actual_weight_g),
                `${c.length_cm} × ${c.width_cm} × ${c.height_cm} / ${Number(c.volume_cbm ?? 0).toFixed(4)}`,
                c.weigh_source?label(c.weigh_source):tr("未记录","Not recorded"),
                <Tag key="cs" tone={c.status === "sealed" ? "green" : c.status === "voided" ? "red" : "yellow"}>{label(c.status)}</Tag>,
                canOperate && c.status === "open" && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) ? (
                  <button
                    key="seal"
                    type="button"
                    className="button sm primary"
                    onClick={() =>
                      runAction(
                        () => request(`/staff/packing/jobs/${selectedId}/cartons/${c.id}/seal`, "POST", {}),
                        tr(`纸箱 ${c.carton_no} 已封箱确认实测重尺。`,`Carton ${c.carton_no} sealed. Measurements confirmed.`),
                      )
                    }
                  >
                    {tr("封箱确认","Confirm seal")}
                  </button>
                ) : (
                  "—"
                ),
              ])}
              empty={tr("尚未创建合箱纸箱。","No cartons created.")}
            />
          </div>

          {canOperate && !["cancelled", "superseded", "quoted_pending_payment"].includes(String(activeJob.status)) && (
            <form
              className="form stack"
              style={{ marginTop: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                const resolvedItemIds = new FormData(e.currentTarget).getAll("carton_items").map(String);
                if (!resolvedItemIds.length) { setActionError(tr("请勾选本箱实际已拣货的实物。","Select the items physically picked for this carton.")); return; }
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
                }, tr("已录入纸箱与实测重量尺寸。","Carton, weight and dimensions saved."));
              }}
            >
              <div className="row flexwrap" style={{ gap: 8 }}>
                <label>
                  {tr("标准纸箱模板","Carton template")}
                  <select required={pickup} value={cartonTemplateId} onChange={(e) => setCartonTemplateId(e.target.value)}>
                    <option value="">{pickup?tr("按公示费用选择模板","Select a priced carton template"):tr("自定义纸箱","Custom carton")}</option>
                    {tplRows.filter(t=>!t.warehouse_id||t.warehouse_id===activeJob.warehouse_id).map((t: Row) => (
                      <option key={t.id} value={t.id}>{t.code} ({t.length_cm}x{t.width_cm}x{t.height_cm}cm)</option>
                    ))}
                  </select>
                </label>
                <fieldset key={activeJob.id}>
                  <legend>{tr("按实物码选择本箱内容（剩余 ","Select items by code (")}{unpackedItemIds.length}{tr(" 件）"," remaining)")}</legend>
                  {pickList.filter((it) => unpackedItemIds.includes(it.item_id)).map((it) =>
                    <label className="check code" key={it.item_id}>
                      <input type="checkbox" name="carton_items" value={it.item_id} disabled={!it.picked} />
                      {it.item_code} · {it.picked ? tr("已拣货","Picked") : tr("请先扫码拣货","Scan to pick first")}
                    </label>)}
                </fieldset>
                <label>
                  {tr("实测重量 (g)","Measured weight (g)")}
                  <input type="number" min="1" value={actualWeightG} onChange={(e) => setActualWeightG(e.target.value)} required />
                </label>
                <label>
                  {tr("长 (cm)","Length (cm)")}
                  <input type="number" step="0.1" min="1" value={lengthCm} onChange={(e) => setLengthCm(e.target.value)} required />
                </label>
                <label>
                  {tr("宽 (cm)","Width (cm)")}
                  <input type="number" step="0.1" min="1" value={widthCm} onChange={(e) => setWidthCm(e.target.value)} required />
                </label>
                <label>
                  {tr("高 (cm)","Height (cm)")}
                  <input type="number" step="0.1" min="1" value={heightCm} onChange={(e) => setHeightCm(e.target.value)} required />
                </label>
                <label>
                  {tr("称重来源","Weight source")}
                  <select value={weighSource} onChange={(e) => setWeighSource(e.target.value as "electronic_scale" | "manual_verified")}>
                    <option value="electronic_scale">{tr("电子秤同步","Connected scale")}</option>
                    <option value="manual_verified">{tr("人工复核录入","Manually verified")}</option>
                  </select>
                </label>
              </div>
              <div className="row flexwrap" style={{ gap: 8 }}>
                <button type="submit" className="button sm" disabled={unpackedItemIds.length === 0}>
                  {tr("创建 / 更新纸箱并录入重尺","Save carton and measurements")}
                </button>
                {quoteAllowed && ["weighed_ready_for_quote", "packing"].includes(String(activeJob.status)) && (
                  <button
                    type="button"
                    className="button sm primary"
                    onClick={() => {
                      if (prepaid && !labelGate.fresh()) return;
                      return runAction(
                        async () => {
                          try { await request(`/staff/packing/jobs/${selectedId}/formal-quote`, "POST", {}); }
                          catch (err) {
                            if (prepaid) detail.reload();
                            throw err;
                          }
                        },
                        tr("已基于实测重量尺寸生成正式报价与应收账单。","Formal quote and bill generated from measured weight and dimensions."),
                      );
                    }}
                  >
                    {pickup?tr("报价包材及操作费，不收取运输费","Quote materials and handling only"):tr("生成正式运费与包材报价","Quote shipping and packing")}
                  </button>
                )}
              </div>
            </form>
          )}

          {(activeQuote || receivables.length > 0) && (
            <div style={{ marginTop: 12 }}>
              <h3>{tr("正式报价与应收汇总","Formal quote and bill")}</h3>
              {activeQuote && (
                <p className="small">
                  {tr("报价版本 v","Quote v")}{activeQuote.revision}{tr(" · 金额 $"," · Total $")}{(Number(activeQuote.amount_cents) / 100).toFixed(2)}{tr(" · 有效期至 "," · Valid until ")}{stamp(activeQuote.expires_at)}
                </p>
              )}
              {receivables.length > 0 && (
                <p className="small muted">
                  {tr("应收明细：","Charges: ")}{receivables.map((r: Row) => `${label(r.purpose)}: $${(Number(r.amount_cents) / 100).toFixed(2)} (${label(r.state)})`).join(" · ")}
                </p>
              )}
            </div>
          )}

          <div style={{ marginTop: 16 }}>
            <h3>{tr("寄件与交接","Shipping and handover")}</h3>
            <p className="small muted">{tr("打包、报价和登记运单都不会扣库存。核验实收或有效豁免及出库资格后，再逐箱扫码交接。","Packing, quoting and registering waybills do not release stock. Confirm payment or waiver and release eligibility, then scan each carton.")}</p>
            <Link className="button" href={"/wh/dispatch-desk?job="+encodeURIComponent(activeJob.job_code)}>
              {tr("打开 ","Open ")}{activeJob.job_code}{tr(" 寄件工作台"," in shipping")}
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
                }, tr("已作废原报价并重开打包分箱。","Previous quote voided and packing reopened."));
              }}
            >
              <label>
                {tr("重开分箱 / 改址原因","Reason for repacking or address change")}
                <input
                  value={repackReason}
                  onChange={(e) => setRepackReason(e.target.value)}
                  required
                  placeholder={tr("如：客户更换收货地址或调整分箱","e.g. new address or carton split requested")}
                />
              </label>
              <button type="submit" className="button sm">{tr("重开打包并作废旧报价","Reopen packing and void previous quote")}</button>
            </form>
          )}
        </Panel>
      )}
    </>
  );
}

// The server binds a review to the current carton, destination and seller deadline.
// The browser can retire a stale decision, never create or extend one from a quote.
function useSellerLabelGate(job: Row | null, cartons: Row[], quote: Row | null, review: Row | null, refresh: () => void) {
  const { tr } = usePackingCopy();
  const info = job?.prepaid_label_info;
  const [busy, setBusy] = useState(false);
  const [staleAt, setStaleAt] = useState<string>();
  const expires = useRef<number | null>(null);
  const deadline = info?.return_deadline_at;
  const checkedAt = review?.checked_at;
  const deadlineMs = typeof deadline === "string" && /(Z|[+-]\d\d:?\d\d)$/.test(deadline) ? Date.parse(deadline) : NaN;
  const checked = typeof checkedAt === "string" && /(Z|[+-]\d\d:?\d\d)$/.test(checkedAt) ? Date.parse(checkedAt) : NaN;
  // A delayed response or sleeping tab must not offer a decision past the seller deadline.
  const remaining = deadlineMs - Math.max(checked, Date.now());
  const state = review?.state;
  const quoted = job?.status === "quoted_pending_payment";
  const active = cartons.filter(c => c.status !== "voided");
  const carton = job && active.length === 1 && active[0].status === "sealed" && active[0].job_id === job.id &&
    job.org_id && job.dispatch_batch_id && active[0].batch_id === job.dispatch_batch_id && active[0].org_id === job.org_id ? active[0] : null;
  const currentQuote = quote && job?.active_quote_version_id && quote.id === job.active_quote_version_id && quote.batch_id === job.dispatch_batch_id;
  const closed = !job || state === "closed" || ["cancelled", "superseded"].includes(job.status);
  const current = !closed && !!info?.waybill_no && checkedAt !== staleAt && remaining > 0 && !!carton;
  const paidReview = current && state === "reverify_paid" && quoted && !!currentQuote;
  const verified = current && state === "verified" && info.verified === true && (!quoted || !!currentQuote);
  const canVerify = current && review?.can_verify === true && (paidReview || (!quoted && state === "review_required"));
  const canReject = current && review?.can_reject === true && !quoted && (state === "review_required" || verified);

  // A quote timeout only triggers another server read. It never invalidates payment.
  const untilQuote = quoted && currentQuote ? Date.parse(quote?.expires_at) - checked : NaN;
  const nextCheck = untilQuote > 0 ? Math.min(remaining, untilQuote) : remaining;
  useEffect(() => {
    if (!checkedAt || !(nextCheck > 0) || closed || state === "seller_expired") return;
    expires.current = performance.now() + nextCheck;
    const timer = setTimeout(() => {
      setStaleAt(checkedAt);
      refresh();
    }, Math.min(nextCheck, 2_147_483_647));
    return () => { clearTimeout(timer); expires.current = null; };
  }, [checkedAt, nextCheck, closed, state, refresh]);

  function statusText() {
    if (closed) return tr("本任务已关闭","Job closed");
    if (state === "seller_expired") return tr("卖家退货期限已过","Seller return deadline passed");
    if (state === "missing_deadline" || !Number.isFinite(deadlineMs)) return tr("缺少有效卖家退货期限","Valid seller deadline required");
    const unknown = tr("面单资格待确认","Label status not confirmed");
    if (checkedAt === staleAt || !(remaining > 0)) return unknown;
    if (state === "not_releasable") return tr("当前不满足面单核验条件","Label review unavailable");
    if (state === "awaiting_seal" || !carton) return tr("待核对同批封箱、实物与退货地址","Check the sealed carton, items and return address for this batch");
    if (verified) return tr("面单已核验","Label verified");
    if (paidReview) return tr("款项已结清，待复核面单","Settled · label recheck required");
    if (state !== "review_required" || quoted) return unknown;
    if (info.status === "rejected_by_staff") return tr("面单已驳回","Label rejected");
    if (info.status === "reverification_required" || info.verified === true) return tr("面单待重新核验","Label recheck required");
    return tr("待员工核验","Awaiting staff verification");
  }

  function fresh() {
    if (expires.current !== null && performance.now() < expires.current && Date.now() < deadlineMs) return true;
    setStaleAt(checkedAt);
    refresh();
    return false;
  }
  return { status: statusText(), deadline, deadlineMs, carton, verified, paidReview, canVerify, canReject, busy, setBusy, fresh };
}

function SellerLabelReview({ job, gate, canOperate, refresh, runAction }: {
  job: Row; gate: ReturnType<typeof useSellerLabelGate>; canOperate: boolean;
  refresh: () => void; runAction: (fn: () => Promise<void>, message: string) => Promise<void>;
}) {
  const { tr } = usePackingCopy();
  const info = job.prepaid_label_info;
  const { deadline, deadlineMs, carton, paidReview, busy, setBusy } = gate;
  const canVerify = canOperate && gate.canVerify;
  const canReject = canOperate && gate.canReject;
  const [note, setNote] = useState("");
  const validNote = note.trim().length >= 2 && note.length <= 500;
  async function decide(approve: boolean) {
    if (busy || !validNote || !(approve ? canVerify : canReject) || !gate.fresh()) return;
    setBusy(true);
    try {
      await runAction(async () => {
        try {
          const result = await request("/staff/packing/jobs/" + job.id + "/verify-prepaid-label", "POST", { verified: approve, note: note.trim() });
          if (result.job?.id !== job.id || (approve ? result.prepaid_label_review?.state !== "verified"
            : result.job.prepaid_label_info?.status !== "rejected_by_staff")) {
            throw new Error(tr("未确认本次面单核验结果，请核对最新记录。","Label decision not confirmed. Check the latest record."));
          }
          setNote("");
        } catch (error) {
          refresh();
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (code === "NETWORK_ERROR") throw new Error(tr("连接中断，请先重新查看面单核验结果，避免重复提交。","Connection lost. Reopen the job and check the label before resubmitting."));
          if (code === "RETURN_DEADLINE_EXPIRED") throw new Error(tr("卖家退货期限已过，请重新取得卖家授权。","Seller return deadline passed. Obtain fresh seller authorization."));
          if (code === "PREPAID_LABEL_REVIEW_REQUIRED") throw new Error(tr("请重新核对当前面单、封箱、地址及卖家期限。","Recheck the current label, sealed carton, address and seller deadline."));
          throw error;
        }
      }, "");
    } finally { setBusy(false); }
  }

  return <section className="panel" style={{ marginBottom: 12, padding: 12, overflowWrap: "anywhere" }}>
    <p className="small">
      <strong>{tr("卖家预付面单：","Seller prepaid label: ")}</strong>{info.carrier_code} / <span className="code">{info.waybill_no}</span>
      {carton && <> · {tr("本批已封箱：","Sealed carton in this batch: ")}<span className="code">{carton.carton_no}</span></>}
    </p>
    <p className="small">{tr("卖家退货期限：","Seller return deadline: ")}
      {Number.isFinite(deadlineMs) ? <time dateTime={deadline}>{deadline.replace("T", " ").replace(/Z$/, " UTC")}</time> : "—"}
    </p>
    <p className="small" role="status">
      <strong>{gate.status}</strong>{" · "}{tr("面单核验不等于放行。","Label verification does not release stock.")}
    </p>
    {paidReview && <p className="small">{tr("仅复核原面单，保留已有付款或合法免付，不重复收费。","Recheck the original label only. The payment or waiver stands. No new charge.")}</p>}
    {(canVerify || canReject) && <>
      <p className="small muted">{tr("请核对实际面单、本批封箱、退货地址及卖家期限，并填写核验依据或驳回原因。","Check the actual label, sealed carton, return address and seller deadline. Record the evidence or reason for rejection.")}</p>
      <div className="form inline-form">
        <label>{tr("核验备注","Verification note")}
          <input value={note} onChange={e => setNote(e.target.value)} disabled={busy} required minLength={2} maxLength={500}
            placeholder={tr("2–500 字","2–500 characters")} />
        </label>
        {canVerify && <button type="button" className="button sm primary" disabled={busy || !validNote} onClick={() => decide(true)}>
          {paidReview || info.status === "reverification_required" || info.verified === true ? tr("重新核验面单","Reverify label") : tr("确认预付面单有效","Approve prepaid label")}
        </button>}
        {canReject && <button type="button" className="button sm" disabled={busy || !validNote} onClick={() => decide(false)}>
          {tr("驳回面单","Reject label")}
        </button>}
      </div>
    </>}
  </section>;
}

export function ReturnIntake({ warehouseId, shipments, receipts, runAction }: {
  warehouseId: string; shipments: Row[]; receipts: Row[];
  runAction: (fn: () => Promise<void>, success: string) => Promise<void>;
}) {
  const {tr,zh,responsibilityNames}=usePackingCopy();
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
    <h3 id="return-heading">{tr("拒收退件回库","Receive rejected parcels")}</h3>
    {available.length > 0 && <>
      <p className="small muted">{tr("只勾选已核对原码的实收件。责任待核、非客户责任或无适用正式费率时，不启动客户计费。","Select only returned items whose original codes you checked. No customer charges start without confirmed responsibility and applicable rates.")}</p>
      <label>{tr("原发运包裹","Original parcel")}
        <select value={shipmentId} disabled={busy} onChange={(e) => setShipmentId(e.target.value)}>
          <option value="">{tr("选择已交接包裹","Select a handed-over parcel")}</option>
          {available.map((s) => <option key={s.id} value={s.id}>{s.carrier_code} · {s.tracking_norm} · {stamp(s.shipped_at)}</option>)}
        </select>
      </label>
      {locations.error && <ErrorBlock error={locations.error} />}
      {shipment && <form key={shipment.id} className="form stack" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void submit(async () => {
          const ids = form.getAll("items").map(String);
          if (!ids.length) throw new Error(tr("请勾选本次实际收到的原实物。","Select the original items physically received."));
          const carrier = String(form.get("carrier") ?? "").trim();
          const tracking = String(form.get("tracking") ?? "").trim();
          if (Boolean(carrier) !== Boolean(tracking)) throw new Error(tr("请同时填写退回承运商及独立运单号，或将两项都留空。","Enter both return carrier and independent tracking number, or leave both blank."));
          const received = String(form.get("received") ?? "");
          if (received && (Date.parse(received) > Date.now() || Date.parse(received) < Date.parse(shipment.shipped_at))) {
            throw new Error(tr("退件实收时间不能早于交接，也不能晚于当前时间。","Receipt time must be between handover and now."));
          }
          const reason = String(form.get("reason") ?? "").trim();
          if (reason.length < 2) throw new Error(tr("请填写退回原因及补录依据。","Enter the return reason and any supporting details."));
          const photo = await upload(form.get("photo"), "dispatch");
          await request(`/staff/shipments/${shipmentId}/return-received`, "POST", {
            revision: shipment.revision, item_ids: ids, evidence_ids: [photo], location_id: form.get("location"),
            ...(carrier ? { return_carrier_code: carrier, return_tracking_no: tracking } : {}),
            ...(received ? { received_at: new Date(received).toISOString() } : {}),
            responsibility: form.get("responsibility"), return_reason: reason,
          });
          setShipmentId("");
        }, tr("已按实收原码回库。核责结果及保管状态见本批退件记录。","Items restocked under their original codes. Review responsibility and storage below."));
      }}>
        <fieldset disabled={busy}>
          <legend>{tr("本次实收件","Items received now")}</legend>
          {(shipment.return_items ?? []).filter((it: Row) => !shipment.returned_item_ids.includes(it.id)).map((it: Row) =>
            <label key={it.id} className="check code"><input type="checkbox" name="items" value={it.id} />{it.code}</label>)}
        </fieldset>
        <div className="row flexwrap" style={{ gap: 8 }}>
          <label>{tr("回库货位","Restock location")}
            <select name="location" required defaultValue="">
              <option value="">{tr("选择本仓可用货位","Choose an available location in this warehouse")}</option>
              {putaway.map((l) => <option key={l.id} value={l.id}>{l.code} · {(zh?l.warehouse_name_zh:l.warehouse_name_en)??l.warehouse_code??l.warehouse_name_zh}</option>)}
            </select>
          </label>
          <label>{tr("退件实物照片","Photo of returned items")}<input type="file" name="photo" accept="image/*" required /></label>
          <label>{tr("实际收货时间（本机时区，现场登记可留空）","Receipt time (local device time; leave blank if receiving now)")}<input type="datetime-local" name="received" step="1" /></label>
          <label>{tr("退回承运商编码（选填）","Return carrier code (optional)")}<input name="carrier" maxLength={40} placeholder={tr("如 zto","e.g. zto")} /></label>
          <label>{tr("独立退回运单（选填）","Separate return waybill (optional)")}<input name="tracking" minLength={5} maxLength={64} /></label>
          <label>{tr("责任归属","Responsible party")}
            <select name="responsibility" defaultValue="pending_review">
              {Object.entries(responsibilityNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
        </div>
        <label>{tr("退回原因及补录依据","Reason and evidence for any backdated entry")}<textarea name="reason" required minLength={2} maxLength={500} /></label>
        <button type="submit" className="button primary" disabled={busy}>{busy ? tr("正在登记…","Saving…") : tr("确认本次实收并回库","Confirm receipt and restock")}</button>
      </form>}
    </>}
    {receipts.map((r) => <div key={r.id} className="stack">
      <strong>{stamp(r.received_at)} · {r.return_tracking_norm ?? tr("无独立退回单号","No separate return waybill")} · {r.returned_item_ids.length}{tr(" 件"," items")}</strong>
      <span>{r.return_reason}</span>
      {(r.storage_reviews ?? []).map((item: Row) => <div key={item.clock_id} className="cell-stack">
        <span><strong className="code">{item.code}</strong> · {responsibilityNames[item.responsibility]}
          {item.reviewed_at ? tr(`（${stamp(item.reviewed_at)} 已核实）`,` (verified ${stamp(item.reviewed_at)})`) : ""} · {item.policy_version ?? tr("无适用已发布保管政策","No applicable published storage policy")}</span>
        <span>{item.status.endsWith("_stopped") ? tr("本次保管已结束","Storage ended") :
          item.free_until ? tr("免费保管至 ","Free storage until ")+stamp(item.free_until) : tr("未启动客户仓储计费","Customer storage charges not started")}</span>
        {item.can_review && item.responsibility === "customer" && !item.policy_version && <span>{tr("暂不计费。无适用的原政策，不能套用新价格。","No charge. A new rate cannot replace a missing original policy.")}</span>}
        {item.can_review && (item.responsibility !== "customer" || item.policy_version) && <form className="form inline-form" onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const decision = String(fields.get("decision"));
          void submit(async () => {
            await request(`/staff/storage/clocks/${item.clock_id}/transition`, "POST", {
              action: "resolve_return_responsibility", return_responsibility: decision,
              reason: fields.get("reason"), ...(decision === "customer" && fields.get("tier") ? { return_tier: fields.get("tier") } : {}),
            });
          }, tr("核责已留档。待核期间不追溯计费。","Review recorded. No backdated charge for the review period."));
        }}>
          <label>{tr("核责结果","Responsibility decision")}<select name="decision" required defaultValue="">
            <option value="">{tr("请选择核责结果","Choose a decision")}</option>
            {Object.entries(responsibilityNames).filter(([key]) => key !== "pending_review" &&
              (key !== "customer" || item.policy_version) && (item.responsibility !== "customer" || key === "customer"))
              .map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          {item.policy_version && <label>{tr("客户责任档位","Customer rate tier")}<select name="tier" defaultValue="">
            <option value="">{tr("按已核实原档位","Use the verified original tier")}</option>
            <option value="light_item">{tr("轻小件","Light item")}</option>
            {item.category === "apparel" && <><option value="standard_apparel">{tr("标准服装","Standard apparel")}</option><option value="heavy_apparel">{tr("重型服装","Heavy apparel")}</option></>}
          </select></label>}
          <label>{tr("核责依据","Review basis")}<input name="reason" required minLength={2} maxLength={400} /></label>
          <button type="submit" className="button sm" disabled={busy}>{tr("确认核责","Confirm decision")}</button>
        </form>}
      </div>)}
    </div>)}
  </section>;
}
