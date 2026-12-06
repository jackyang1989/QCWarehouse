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
