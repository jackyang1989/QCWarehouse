"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
import {PickupEvidenceFields,useSignatureUpload} from "./warehouse-pickup";
import {isPickupMethod} from "./customer-delivery-options";
import { MobileBarcodeCamera } from "./mobile-barcode-camera";

type OfflineDraft = {
  client_draft_id: string;
  draft_kind:
    | "scan_note"
    | "receiving_intake"
    | "exception_report"
    | "putaway_move"
    | "stocktake_scan"
    | "pick_scan";
  warehouse_id?: string;
  payload: Record<string, unknown>;
  created_at: string;
};

export function WarehouseMobileDesk({ actor }: { actor: Row }) {
  const { locale } = useLocale();
  const isZh = locale === "zh-CN";
  const copy = (zh: string, en: string) => (isZh ? zh : en);
  const home = useLoad("/staff/mobile/home");
  const [handoverMethod,setHandoverMethod]=useState("");
  const sign=useSignatureUpload();
  const d = home.data;
  const isFixedStation = d?.active_session?.mode === "fixed_capture_station";
  const canLoadInbox = Boolean(d && !isFixedStation && d.capabilities?.inbox_notifications?.enabled);
  const storageKey = actor?.id ? `qcw_mobile_offline_drafts_v1:${actor.id}` : null;

  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [scanResult, setScanResult] = useState<Row | null>(null);
  const [offlineDrafts, setOfflineDrafts] = useState<OfflineDraft[]>([]);
  const [inboxRows, setInboxRows] = useState<Row[]>([]);

  useEffect(() => {
    if (!storageKey) return;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setOfflineDrafts(parsed);
      } else {
        setOfflineDrafts([]);
      }
    } catch {
      // Ignore storage access errors in restricted webviews
    }
  }, [storageKey]);

  const reloadInbox = useCallback(async () => {
    if (!canLoadInbox) {
      setInboxRows([]);
      return;
    }
    try {
      const out = await request("/staff/mobile/inbox?category=all");
      setInboxRows(Array.isArray(out?.rows) ? out.rows : []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [canLoadInbox]);

  useEffect(() => {
    void reloadInbox();
  }, [reloadInbox]);

  function saveDrafts(next: OfflineDraft[]) {
    setOfflineDrafts(next);
    if (!storageKey) return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Ignore localStorage quota failures
    }
  }

  const rolesList = Array.isArray(actor?.roles) ? actor.roles : [];
  const hasAnyHandheldCap = Boolean(
    d?.capabilities?.scan_lookup?.enabled ||
      d?.capabilities?.receiving_intake?.enabled ||
      d?.capabilities?.exception_report?.enabled ||
      d?.capabilities?.inventory_putaway_move?.enabled ||
      d?.capabilities?.stocktake?.enabled ||
      d?.capabilities?.picking_packing?.enabled ||
      d?.capabilities?.outbound_handover?.enabled,
  );

  return (
    <>
      <div className="page-head">
        <h1>
          {copy(
            `仓库移动端按权作业中心（PAGE-H23 · ${rolesList.join(" / ") || "staff"}）`,
            `Warehouse Mobile Role Desk (PAGE-H23 · ${rolesList.join(" / ") || "staff"})`,
          )}
        </h1>
        <p className="muted">
          {copy(
            "遵循 §87.5 / §114.4 / CAP13 / COM03–06：固定机位摄影与个人账号手持作业严格隔离；所有能力卡片、库内操作与仓库作用域均由服务端实时计算，离线草稿未获服务端确认前绝不冒充已入库或已出库。",
            "Follows §87.5 / §114.4 / CAP13 / COM03–06: fixed capture stations and personal handheld operations are strictly isolated; all capability gates, floor actions, and warehouse scopes are computed live by the server, and offline drafts never count as committed until verified.",
          )}
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          {(
            d?.pc_handoff_links ?? [
              { code: "capture", label_zh: "PC 质检与摄影台", label_en: "PC QC & Photo Desk", href: "/wh/execute" },
            ]
          ).map((lnk: Row) => (
            <Link key={lnk.code} className="button sm" href={lnk.href}>
              {isZh ? lnk.label_zh : (lnk.label_en ?? lnk.label_zh)}
            </Link>
          ))}
        </div>
      </div>

      {home.error && <ErrorBlock error={home.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !home.error && (
        <p role="status">
          {copy(
            "正在加载服务端权威移动权限、模式会话与个人待办…",
            "Loading server-authoritative mobile permissions, session mode, and personal inbox…",
          )}
        </p>
      )}

      {d && (
        <>
          <div className="metric-strip" aria-label={copy("移动终端真实会话态势", "Live mobile terminal session status")}>
            <div className="metric">
              <span>{copy("当前终端模式", "Current terminal mode")}</span>
              <strong>
                <Tag tone={isFixedStation ? "blue" : "green"}>
                  {d.active_session?.mode ?? copy("handheld_mobile (待激活)", "handheld_mobile (inactive)")}
                </Tag>
              </strong>
              <small>
                {copy(
                  `授权世代 v${d.auth_generation ?? 1} · 禁止切换岗位扩权`,
                  `Auth generation v${d.auth_generation ?? 1} · role escalation prohibited`,
                )}
              </small>
            </div>
            <div className="metric">
              <span>{copy("占用机位控制租约", "Active station control leases")}</span>
              <strong>{copy(`${(d.active_device_leases ?? []).length} 个`, `${(d.active_device_leases ?? []).length} active`)}</strong>
              <small>{copy("切换手持模式需显式释放租约", "Release active leases explicitly before switching to handheld")}</small>
            </div>
            <div className="metric">
              <span>{copy("授权仓库范围", "Authorized warehouses")}</span>
              <strong>
                {copy(
                  `${(d.authorized_warehouses ?? []).length} 仓`,
                  `${(d.authorized_warehouses ?? []).length} warehouse(s)`,
                )}
              </strong>
              <small>
                {(d.authorized_warehouses ?? []).map((w: Row) => w.warehouse_code).join(", ") || copy("默认全仓/无", "Default / none")}
              </small>
            </div>
            {!isFixedStation && (
              <div className="metric">
                <span>{copy("未读收件箱 / 本地草稿", "Unread inbox / local drafts")}</span>
                <strong>{d.unread_inbox_count ?? 0} / {offlineDrafts.length}</strong>
                <small>{copy("离线草稿需重连重验权限后提交", "Offline drafts require reconnect and re-authorization")}</small>
              </div>
            )}
          </div>

          {d.capabilities?.fixed_capture_station?.enabled && (
            <Link className="button" href="/wh/camera">{copy("打开手机摄影配对", "Open mobile camera pairing")}</Link>
          )}

          <Panel title={copy("终端工作模式隔离与显式控制权交接（§114.4）", "Terminal Mode Isolation & Explicit Control Handover (§114.4)")}>
            <Form
              label={copy("切换手机作业模式", "Switch mobile work mode")}
              run={async (f) => {
                setErr(undefined);
                const mode = text(f, "mode") || "handheld_mobile";
                const wh = text(f, "warehouse_id").trim();
                const dev = text(f, "device_id").trim();
                const res = await request("/staff/mobile/mode-switch", "POST", {
                  mode,
                  ...(dev ? { device_id: dev } : {}),
                  ...(wh ? { warehouse_id: wh } : {}),
                  release_active_lease: f.get("release_active_lease") === "on",
                });
                setNotice(
                  copy(
                    `已切换至 ${mode}（释放机位租约 ${res.released_leases_count ?? 0} 个）。`,
                    `Switched to ${mode} (released ${res.released_leases_count ?? 0} station lease(s)).`,
                  ),
                );
                home.reload();
              }}
            >
              <div className="grid two">
                <label>{copy("目标模式", "Target mode")}
                  <select name="mode" defaultValue={d.active_session?.mode ?? "handheld_mobile"}>
                    {d.capabilities?.fixed_capture_station?.enabled && (
                      <option value="fixed_capture_station">
                        {copy("fixed_capture_station（固定机位摄影设备模式）", "fixed_capture_station (Fixed photo station mode)")}
                      </option>
                    )}
                    <option value="handheld_mobile">
                      {copy("handheld_mobile（个人员工手持移动作业）", "handheld_mobile (Personal handheld work mode)")}
                    </option>
                  </select>
                </label>
                <label>{copy("目标仓库", "Target warehouse")}
                  <select name="warehouse_id" defaultValue={d.active_session?.warehouse_id ?? d.authorized_warehouses?.[0]?.id ?? ""}>
                    <option value="">{copy("默认授权仓库", "Default authorized warehouse")}</option>
                    {(d.authorized_warehouses ?? []).map((w: Row) => (
                      <option key={w.id} value={w.id}>{w.warehouse_code} · {isZh ? w.name_zh : (w.name_en ?? w.name_zh)}</option>
                    ))}
                  </select>
                </label>
              </div>
              {d.capabilities?.fixed_capture_station?.enabled && (
                <label>{copy("固定机位已批准设备（进入 fixed_capture_station 必填）", "Approved fixed-station device (required for fixed_capture_station)")}
                  <select name="device_id" defaultValue={d.active_session?.device_id ?? d.available_station_devices?.[0]?.id ?? ""}>
                    <option value="">{copy("— 不绑定设备（仅限 handheld_mobile）—", "— Unbound (handheld_mobile only) —")}</option>
                    {(d.available_station_devices ?? []).map((dev: Row) => (
                      <option key={dev.id} value={dev.id}>
                        {dev.device_code} ({dev.device_role} · {dev.warehouse_code} · {dev.online_status})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                <input type="checkbox" name="release_active_lease" />{" "}
                {copy(
                  "确认释放并交接当前占用中的 PC 摄影控制租约（从固定机位切回手持时必填）",
                  "Confirm releasing and handing over active PC capture control leases (required when switching back to handheld)",
                )}
              </label>
            </Form>
          </Panel>

          {isFixedStation ? (
            <Panel title={copy("固定机位摄影隔离模式（fixed_capture_station）", "Fixed Capture Station Isolation Mode (fixed_capture_station)")}>
              <p className="notice" role="status">
                {copy(
                  `当前设备处于【固定机位摄影模式】（设备：${d.active_session?.device_code ?? d.active_session?.device_id ?? "已登记机位"}）。依据 §87.5 / §114.4 安全隔离规定，本模式已屏蔽个人收件箱、手持收货、库内作业、拣货出库与离线草稿；如需恢复手持个人作业，请在上方勾选“确认释放并交接 PC 控制租约”后切换为 handheld_mobile。`,
                  `This terminal is in Fixed Capture Station mode (device: ${d.active_session?.device_code ?? d.active_session?.device_id ?? "registered station"}). Per §87.5 / §114.4 isolation rules, personal inbox, handheld receiving, putaway/stocktake, packing/handover, and offline drafts are blocked. Check the lease-release confirmation above and switch to handheld_mobile to resume personal operations.`,
                )}
              </p>
              <Link className="button sm" href="/wh/execute">{copy("前往 PC 多机位摄影控制台 →", "Open PC Multi-Camera Station Console →")}</Link>
            </Panel>
          ) : (
            <>
              <Panel title={copy("按权能力清单（TASK-214B 全业务真实消费者已就绪）", "Role-Scoped Capability Matrix (Live Server Consumers)")}>
                <Table
                  headers={[copy("功能域", "Capability domain"), copy("状态", "Status"), copy("权威说明 / 电脑端交接", "Policy / PC Handoff")]}
                  rows={[
                    [copy("扫码查询 (scan_lookup)", "Scan lookup (scan_lookup)"), d.capabilities?.scan_lookup?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.scan_lookup?.reason],
                    [copy("连续扫码收货 (receiving_intake)", "Continuous receiving (receiving_intake)"), d.capabilities?.receiving_intake?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.receiving_intake?.reason],
                    [copy("收货/库存异常登记 (exception_report)", "Exception reporting (exception_report)"), d.capabilities?.exception_report?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.exception_report?.reason],
                    [copy("上架与移库 (inventory_putaway_move)", "Putaway & move (inventory_putaway_move)"), d.capabilities?.inventory_putaway_move?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.inventory_putaway_move?.reason],
                    [copy("库存盘点录入/提交 (stocktake)", "Stocktake scan/submit (stocktake)"), d.capabilities?.stocktake?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.stocktake?.reason],
                    [copy("拣货扫码与装封箱 (picking_packing)", "Picking & packing (picking_packing)"), d.capabilities?.picking_packing?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.picking_packing?.reason],
                    [copy("箱贴运单与扫描交接 (outbound_handover)", "Outbound handover (outbound_handover)"), d.capabilities?.outbound_handover?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.outbound_handover?.reason],
                    [copy("个人通知收件箱 (inbox_notifications)", "Personal inbox (inbox_notifications)"), d.capabilities?.inbox_notifications?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("无权限", "Restricted")}</Tag>, d.capabilities?.inbox_notifications?.reason],
                  ]}
                />
              </Panel>

              <div className="ops-columns">
                {d.capabilities?.scan_lookup?.enabled && (
                  <Panel title={copy("移动端扫码查验", "Mobile Barcode Lookup")}>
                    <MobileBarcodeCamera onResult={result => {
                      setErr(undefined);
                      setScanResult(result);
                    }} />
                    <Form
                      label={copy("扫码查询运单 / 包裹 / 实物条码", "Scan tracking no. / parcel / item code")}
                      run={async (f) => {
                        setErr(undefined);
                        const code = text(f, "code").trim();
                        const res = await request("/staff/mobile/scan", "POST", { code });
                        setScanResult(res);
                        setNotice(
                          copy(
                            `扫码完成：${res.kind ?? "query"}。可点击下方 PC 交接链接继续。`,
                            `Scan matched: ${res.kind ?? "query"}. Use the PC handoff link below to continue.`,
                          ),
                        );
                      }}
                    >
                      <label>{copy("条码 / 运单号", "Barcode / tracking no.")}<input name="code" placeholder={copy("扫入或输入 PKG- / S- / 快递单号", "Scan or enter PKG- / S- / waybill")} required /></label>
                    </Form>
                    {scanResult && (
                      <div className="card" style={{ marginTop: 8 }}>
                        <div className="code">{copy("命中类型：", "Match kind: ")}{scanResult.kind ?? "unknown"}</div>
                        {scanResult.pc_handoff_url && (
                          <Link className="button sm" href={scanResult.pc_handoff_url}>{copy("交接回 PC 查看详情 →", "Open details on PC →")}</Link>
                        )}
                      </div>
                    )}
                  </Panel>
                )}

                {d.capabilities?.receiving_intake?.enabled && (
                  <Panel title={copy("连续扫码收货（复用 continuousCheckInParcel）", "Continuous Scan Receiving (continuousCheckInParcel)")}>
                    <Form
                      label={copy("提交服务器确认收货", "Submit & verify check-in")}
                      run={async (f) => {
                        setErr(undefined);
                        const note = text(f, "condition_note").trim();
                        const res = await request("/staff/mobile/receiving/intake", "POST", {
                          tracking_no: text(f, "tracking_no").trim(),
                          warehouse_id: text(f, "warehouse_id").trim() || undefined,
                          outer_media_ids: [text(f, "outer_media_id").trim()],
                          outer_condition: text(f, "outer_condition") || "intact",
                          ...(note ? { condition_note: note } : {}),
                        });
                        setNotice(
                          copy(
                            `服务器已确认收货，包裹状态：${res.parcel?.state ?? "checked_in"}。`,
                            `Server confirmed check-in; parcel state: ${res.parcel?.state ?? "checked_in"}.`,
                          ),
                        );
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("卖家快递单号", "Seller tracking no.")}<input name="tracking_no" required minLength={5} /></label>
                        <label>{copy("外箱状态", "Outer condition")}<select name="outer_condition" defaultValue="intact">
                          <option value="intact">{copy("完好 (intact)", "Intact (intact)")}</option>
                          <option value="crushed">{copy("挤压变形 (crushed)", "Crushed (crushed)")}</option>
                          <option value="torn">{copy("破损开裂 (torn)", "Torn (torn)")}</option>
                          <option value="wet">{copy("水渍受潮 (wet)", "Wet / damp (wet)")}</option>
                        </select></label>
                      </div>
                      <div className="grid two">
                        <label>{copy("仓库 ID", "Warehouse")}<select name="warehouse_id" defaultValue={d.authorized_warehouses?.[0]?.id ?? ""}>
                          {(d.authorized_warehouses ?? []).map((w: Row) => (
                            <option key={w.id} value={w.id}>{w.warehouse_code} · {isZh ? w.name_zh : (w.name_en ?? w.name_zh)}</option>
                          ))}
                        </select></label>
                        <label>{copy("外箱实拍证据 Media UUID", "Outer photo Media UUID")}<input name="outer_media_id" placeholder={copy("先经认证上传会话上传后填入 UUID", "Upload via authenticated media session first, then paste UUID")} required /></label>
                      </div>
                      <label>{copy("到仓外观备注（无主预报或外箱非完好单图时至少 4 字）", "Arrival condition note (min 4 chars if unmatched or non-intact single photo)")}<input name="condition_note" placeholder={copy("如：面单清晰，外箱一角轻微受压", "e.g. Label legible, minor corner dent")} /></label>
                    </Form>
                  </Panel>
                )}
              </div>

              {(d.capabilities?.inventory_putaway_move?.enabled || d.capabilities?.stocktake?.enabled) && (
                <div className="ops-columns">
                  {d.capabilities?.inventory_putaway_move?.enabled && (
                    <Panel title={copy("移动端上架与移库（复用 executePutawayMove）", "Mobile Putaway & Bin Move (executePutawayMove)")}>
                      <Form
                        label={copy("扫码确认上架 / 移库", "Scan & confirm putaway / move")}
                        run={async (f) => {
                          setErr(undefined);
                          const action = text(f, "action_label") === "move" ? "move" : "putaway";
                          const reason = text(f, "reason").trim();
                          const res = await request(`/staff/mobile/inventory/${action}`, "POST", {
                            item_code: text(f, "item_code").trim(),
                            location_code: text(f, "location_code").trim(),
                            ...(reason ? { reason } : {}),
                          });
                          setNotice(
                            copy(
                              `已完成${action === "move" ? "移库" : "上架"}（实时校验冻结/容量/仓域），可跳转 PC 查看。`,
                              `${action === "move" ? "Bin move" : "Putaway"} completed (live hold/capacity/warehouse verified).`,
                            ),
                          );
                          if (res?.pc_handoff_url) home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("作业类型", "Operation")}
                            <select name="action_label" defaultValue="putaway">
                              <option value="putaway">{copy("上架 (putaway)", "Putaway (putaway)")}</option>
                              <option value="move">{copy("移库 (move)", "Bin move (move)")}</option>
                            </select>
                          </label>
                          <label>{copy("实物条码", "Item code")}<input name="item_code" placeholder={copy("如 S12345", "e.g. S12345")} required /></label>
                        </div>
                        <div className="grid two">
                          <label>{copy("目标库位编码", "Target bin code")}<input name="location_code" placeholder={copy("如 A-01-01-01", "e.g. A-01-01-01")} required /></label>
                          <label>{copy("移库说明", "Move reason")}<input name="reason" placeholder={copy("可选", "Optional")} /></label>
                        </div>
                      </Form>
                      <Link className="button sm" href="/wh/putaway">{copy("交接回 PC 上架/移库台 →", "Open PC Putaway & Move Desk →")}</Link>
                    </Panel>
                  )}

                  {d.capabilities?.stocktake?.enabled && (
                    <Panel title={copy("移动端盘点扫描与提交（独立审批留 PC SoD）", "Mobile Stocktake Scan & Submit (PC SoD approval)")}>
                      <Form
                        label={copy("登记盘点实扫结果", "Record stocktake scan")}
                        run={async (f) => {
                          setErr(undefined);
                          const actualLoc = text(f, "actual_location").trim();
                          const note = text(f, "note").trim();
                          const res = await request("/staff/mobile/inventory/stocktake", "POST", {
                            stocktake_id: text(f, "stocktake_id").trim(),
                            item_code: text(f, "item_code").trim(),
                            status: text(f, "status") || "matched",
                            ...(actualLoc ? { actual_location: actualLoc } : {}),
                            ...(note ? { note } : {}),
                          });
                          setNotice(
                            copy(
                              `盘点扫描已写入服务端（状态：${res.scan?.state ?? "recorded"}）。`,
                              `Stocktake scan recorded on server (state: ${res.scan?.state ?? "recorded"}).`,
                            ),
                          );
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("盘点单 UUID", "Stocktake UUID")}
                            <input name="stocktake_id" defaultValue={d.active_stocktakes_preview?.[0]?.id ?? ""} required />
                          </label>
                          <label>{copy("实物条码", "Item code")}<input name="item_code" placeholder={copy("如 S12345", "e.g. S12345")} required /></label>
                        </div>
                        <div className="grid two">
                          <label>{copy("盘点结果", "Count status")}
                            <select name="status" defaultValue="matched">
                              <option value="matched">{copy("在位一致 (matched)", "Matched in bin (matched)")}</option>
                              <option value="relocated">{copy("实际移位 (relocated)", "Relocated (relocated)")}</option>
                              <option value="missing">{copy("盘亏缺失 (missing)", "Missing (missing)")}</option>
                              <option value="found">{copy("找回实盘 (found)", "Found (found)")}</option>
                            </select>
                          </label>
                          <label>{copy("实盘库位编码", "Actual bin code")}<input name="actual_location" placeholder={copy("移位/找回必填", "Required for relocated/found")} /></label>
                        </div>
                        <label>{copy("说明", "Note")}<input name="note" placeholder={copy("可选", "Optional")} /></label>
                      </Form>
                      <Form
                        label={copy("提交盘点单进入 PC 独立复核（SoD）", "Submit stocktake for PC independent SoD review")}
                        run={async (f) => {
                          setErr(undefined);
                          const reason = text(f, "reason").trim();
                          await request("/staff/mobile/inventory/stocktake/submit", "POST", {
                            stocktake_id: text(f, "stocktake_id").trim(),
                            ...(reason ? { reason } : {}),
                          });
                          setNotice(
                            copy(
                              "盘点单已提交，请交由独立复核人在 PC 盘点台审批差异调整。",
                              "Stocktake submitted; an independent reviewer must approve variance adjustments on the PC stocktake desk.",
                            ),
                          );
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("待提交盘点单 UUID", "Stocktake UUID to submit")}
                            <input name="stocktake_id" defaultValue={d.active_stocktakes_preview?.[0]?.id ?? ""} required />
                          </label>
                          <label>{copy("提交说明", "Submission note")}<input name="reason" placeholder={copy("可选", "Optional")} /></label>
                        </div>
                      </Form>
                      <Link className="button sm" href="/wh/stocktakes">{copy("前往 PC 盘点台（提交及独立 SoD 审批）→", "Open PC Stocktakes (SoD Approval) →")}</Link>
                    </Panel>
                  )}
                </div>
              )}

              {(d.capabilities?.picking_packing?.enabled || d.capabilities?.outbound_handover?.enabled) && (
                <div className="ops-columns">
                  {d.capabilities?.picking_packing?.enabled && (
                    <Panel title={copy("移动端拣货扫码（复用 recordPickScanIsolated · 错拣落库留痕）", "Mobile Pick Scan (recordPickScanIsolated · mis-picks audited)")}>
                      <Form
                        label={copy("提交拣货实物扫码", "Submit pick scan")}
                        run={async (f) => {
                          setErr(undefined);
                          const note = text(f, "note").trim();
                          await request("/staff/mobile/inventory/pick", "POST", {
                            job_id: text(f, "job_id").trim(),
                            scanned_code: text(f, "scanned_code").trim(),
                            ...(note ? { note } : {}),
                          });
                          setNotice(
                            copy(
                              "拣货扫码核验通过；如需合箱称重/正式报价请交接回 PC 打包台。",
                              "Pick scan verified; hand off to the PC packing desk for consolidation weighing and formal quoting.",
                            ),
                          );
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("拣货打包单 UUID", "Pick & pack job UUID")}
                            <input name="job_id" defaultValue={d.active_pick_pack_jobs_preview?.[0]?.id ?? ""} required />
                          </label>
                          <label>{copy("扫入实物码", "Scanned item code")}<input name="scanned_code" placeholder={copy("扫入 S- 实物码", "Scan S- item code")} required /></label>
                        </div>
                        <label>{copy("拣货备注", "Pick note")}<input name="note" placeholder={copy("可选", "Optional")} /></label>
                      </Form>
                      <Link className="button sm" href="/wh/packing">{copy("交接回 PC 拣货合箱打包台 →", "Open PC Pick & Pack Desk →")}</Link>
                    </Panel>
                  )}

                  {d.capabilities?.outbound_handover?.enabled && (
                    <Panel title={copy("移动端出库箱贴运单与扫描交接（实时付款/冻结硬门禁）", "Mobile Outbound Waybill & Scan Handover (Payment/Hold Gate)")}>
                      {d.capabilities?.outbound_handover?.waybill_register_enabled && (
                        <Form
                          label={copy("登记纸箱人工运单号（菜鸟/线下底单）", "Register manual carton waybill")}
                          run={async (f) => {
                            setErr(undefined);
                            await request("/staff/mobile/inventory/waybill", "POST", {
                              job_id: text(f, "job_id").trim(),
                              carton_id: text(f, "carton_id").trim(),
                              payload: {
                                external_channel: text(f, "external_channel") || "cainiao_merchant",
                                carrier_code: text(f, "carrier_code").trim(),
                                tracking_no: text(f, "tracking_no").trim(),
                              },
                            });
                            setNotice(
                              copy(
                                "已登记纸箱出库运单号（未交接不扣减库存）。",
                                "Carton outbound waybill registered (inventory remains on hand until handover scan).",
                              ),
                            );
                            home.reload();
                          }}
                        >
                          <div className="grid two">
                            <label>{copy("出库作业单 UUID", "Outbound job UUID")}<input name="job_id" defaultValue={d.active_pick_pack_jobs_preview?.[0]?.id ?? ""} required /></label>
                            <label>{copy("纸箱 Carton UUID", "Carton UUID")}<input name="carton_id" required /></label>
                          </div>
                          <div className="grid two">
                            <label>{copy("承运商代码", "Carrier code")}<input name="carrier_code" placeholder={copy("如 zto / sf", "e.g. zto / sf")} required /></label>
                            <label>{copy("运单号", "Tracking no.")}<input name="tracking_no" minLength={5} required /></label>
                          </div>
                          <label>{copy("打单渠道", "Label channel")}
                            <select name="external_channel" defaultValue="cainiao_merchant">
                              <option value="cainiao_merchant">{copy("菜鸟裹裹商家版 (cainiao_merchant)", "Cainiao Merchant (cainiao_merchant)")}</option>
                              <option value="external_other">{copy("其他外部快递打单 (external_other)", "Other external carrier (external_other)")}</option>
                              <option value="seller_prepaid_label">{copy("卖家预付面单 (seller_prepaid_label)", "Seller prepaid label (seller_prepaid_label)")}</option>
                            </select>
                          </label>
                        </Form>
                      )}
                      {d.capabilities?.outbound_handover?.handover_scan_enabled && (
                        <Form
                          idempotent
                          label={handoverMethod ? copy("核验取件授权、签收并交接", "Verify pickup authorization, sign, and hand over") : copy("扫描外箱与运单确认交接承运商", "Scan carton and waybill to hand over to carrier")}
                          run={async (f,key) => {
                            setErr(undefined);
                            await request("/staff/mobile/inventory/handover", "POST", {
                              job_id: text(f, "job_id").trim(),
                              carton_id: text(f, "carton_id").trim(),
                              payload:isPickupMethod(handoverMethod)?
                                await sign(text(f,"job_id"),text(f,"carton_id"),f,handoverMethod,key,text(f,"scanned_carton_code")):{
                                  scanned_carton_code:text(f,"scanned_carton_code"),
                                  tracking_no:text(f,"tracking_no"),carrier_code:text(f,"carrier_code")||undefined,
                                  evidence_ids:[text(f,"evidence_media_id")],
                                },
                            },key);
                            setHandoverMethod("");
                            setNotice(
                              copy(
                                "出库交接已通过付款/冻结守卫并正式扣减在库状态。",
                                "Outbound handover passed payment/hold guards and committed inventory transition.",
                              ),
                            );
                            home.reload();
                          }}
                        >
                          <div className="grid two">
                            <label>{copy("出库作业单 UUID", "Outbound job UUID")}<input name="job_id" defaultValue={d.active_pick_pack_jobs_preview?.[0]?.id ?? ""} required /></label>
                            <label>{copy("纸箱 Carton UUID", "Carton UUID")}<input name="carton_id" required /></label>
                          </div>
                          <div className="grid two">
                            <label>{copy("实扫箱号 / 内部箱标", "Scanned carton code")}<input name="scanned_carton_code" placeholder={copy("如 CTN-...", "e.g. CTN-...")} required /></label>
                            <label>{copy("原作业单交接方式", "Handover method")}<select value={handoverMethod} onChange={e=>setHandoverMethod(e.target.value)}>
                              <option value="">{copy("普通承运商寄件", "Standard carrier dispatch")}</option>
                              <option value="customer_self_pickup">{copy("客户或授权人员自提", "Customer / authorized self-pickup")}</option>
                              <option value="forwarder_pickup">{copy("集运商上门取件", "Forwarder courier pickup")}</option>
                              <option value="customer_courier_pickup">{copy("客户安排快递取件", "Customer-arranged courier pickup")}</option>
                            </select></label>
                          </div>
                          {isPickupMethod(handoverMethod)?<PickupEvidenceFields method={handoverMethod}/>:<div className="grid two">
                            <label>{copy("实扫运单号", "Scanned tracking no.")}<input name="tracking_no" minLength={5} required /></label>
                            <label>{copy("承运商代码", "Carrier code")}<input name="carrier_code" placeholder={copy("如 sf / yto", "e.g. sf / yto")} /></label>
                          </div>}
                          <div className="grid two">
                            {handoverMethod ? (
                              <label>{copy("本箱签收凭证（拍照上传，不含证件）", "Carton sign-off photo (no ID documents)")}<input name="signed" type="file" accept="image/*" capture="environment" required /></label>
                            ) : (
                              <label>{copy("交接底单 Media UUID", "Handover receipt Media UUID")}<input name="evidence_media_id" required /></label>
                            )}
                          </div>
                        </Form>
                      )}
                      <Link className="button sm" href="/wh/dispatch">{copy("交接回 PC 出库发运工作台 →", "Open PC Outbound Dispatch Desk →")}</Link>
                    </Panel>
                  )}
                </div>
              )}

              {(d.capabilities?.exception_report?.enabled || hasAnyHandheldCap) && (
                <div className="ops-columns">
                  {d.capabilities?.exception_report?.enabled && (
                    <Panel title={copy("异常登记与取证（复用收货异常 / 事故域）", "Exception & Incident Intake")}>
                      <Form
                        label={copy("登记包裹或实物异常", "Record parcel or item exception")}
                        run={async (f) => {
                          setErr(undefined);
                          const canRcvExc = Boolean(d.capabilities?.exception_report?.receiving_exception_enabled);
                          const pkgId = canRcvExc ? text(f, "package_id").trim() : "";
                          const itemCode = text(f, "item_code").trim();
                          const res = await request("/staff/mobile/exceptions", "POST", {
                            ...(pkgId ? { package_id: pkgId, exception_type: text(f, "exception_type") || "damaged_outer" } : {}),
                            ...(!pkgId && itemCode ? { item_code: itemCode, kind: "damage" } : {}),
                            note: text(f, "note").trim(),
                          });
                          setNotice(
                            copy(
                              `已记录真实异常 (${res.source})，可跳转 PC 处理队列。`,
                              `Exception logged (${res.source}); continue on PC exception queue.`,
                            ),
                          );
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          {d.capabilities?.exception_report?.receiving_exception_enabled && (
                            <label>{copy("包裹 UUID（收货异常填）", "Parcel UUID (receiving exceptions)")}<input name="package_id" placeholder={copy("与右侧实物码二选一", "Provide Parcel UUID or Item code")} /></label>
                          )}
                          <label>{copy("实物码（事故登记填）", "Item code (incident log)")}<input name="item_code" placeholder={copy("如 S12345", "e.g. S12345")} /></label>
                        </div>
                        <div className="grid two">
                          {d.capabilities?.exception_report?.receiving_exception_enabled && (
                            <label>{copy("异常类型", "Exception type")}<select name="exception_type" defaultValue="damaged_outer">
                              <option value="damaged_outer">{copy("外箱破损", "Damaged outer box")}</option>
                              <option value="unmatched_parcel">{copy("无主包裹", "Unmatched parcel")}</option>
                              <option value="wrong_item">{copy("错货", "Wrong item")}</option>
                              <option value="overage_uncommissioned">{copy("多件未委托", "Uncommissioned overage")}</option>
                              <option value="shortage_confirmed">{copy("确认短缺", "Confirmed shortage")}</option>
                              <option value="damaged_item">{copy("内物破损", "Damaged item")}</option>
                              <option value="missing_component">{copy("缺配件", "Missing component")}</option>
                              <option value="duplicate_waybill_scan">{copy("重复扫描单号", "Duplicate waybill scan")}</option>
                              <option value="mislabelled_item">{copy("错贴标签", "Mislabelled item")}</option>
                            </select></label>
                          )}
                          <label>{copy("现场说明", "On-site note")}<input name="note" minLength={4} required /></label>
                        </div>
                      </Form>
                    </Panel>
                  )}

                  {hasAnyHandheldCap && (
                    <Panel title={copy("T41 / COM06 离线草稿暂存（未确认不冒充完成 · 重连重验）", "T41 / COM06 Offline Draft Staging (Uncommitted Until Re-Verified)")}>
                      {d.capabilities?.scan_lookup?.enabled && (
                        <Form
                          label={copy("暂存本地扫码离线草稿（待重连后同步服务端）", "Stage local offline scan draft (syncs on reconnect)")}
                          run={async (f) => {
                            const next: OfflineDraft[] = [
                              ...offlineDrafts,
                              {
                                client_draft_id: `mob-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                                draft_kind: "scan_note",
                                warehouse_id: d.authorized_warehouses?.[0]?.id,
                                payload: { code: text(f, "code").trim() },
                                created_at: new Date().toISOString(),
                              },
                            ];
                            saveDrafts(next);
                            setNotice(
                              copy(
                                "已保存为【本地草稿（未提交服务器）】，请点击同步由服务端重验提交。",
                                "Saved as local draft (not yet committed to server). Click sync once online to verify.",
                              ),
                            );
                          }}
                        >
                          <label>{copy("离线暂存条码", "Offline draft barcode")}<input name="code" placeholder={copy("断网时暂存的条码", "Barcode cached while offline")} required /></label>
                        </Form>
                      )}
                      {offlineDrafts.length > 0 && (
                        <button
                          type="button"
                          className="button sm"
                          style={{ marginTop: 8 }}
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              let totalSynced = 0;
                              let remaining = [...offlineDrafts];
                              while (remaining.length > 0) {
                                const chunk = remaining.slice(0, 25);
                                const out = await request("/staff/mobile/offline-drafts/sync", "POST", {
                                  drafts: chunk.map(({ client_draft_id, draft_kind, warehouse_id, payload }) => ({
                                    client_draft_id,
                                    draft_kind,
                                    ...(warehouse_id ? { warehouse_id } : {}),
                                    payload,
                                  })),
                                });
                                totalSynced += Number(out.synced_count ?? chunk.length);
                                remaining = remaining.slice(25);
                                saveDrafts(remaining);
                              }
                              setNotice(
                                copy(
                                  `离线草稿已由服务端重验处理：共 ${totalSynced} 条。`,
                                  `Server verified and processed ${totalSynced} offline draft(s).`,
                                ),
                              );
                              home.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          {copy(`重连同步本地草稿（${offlineDrafts.length} 条）`, `Sync local drafts on reconnect (${offlineDrafts.length})`)}
                        </button>
                      )}
                      <Table
                        headers={[copy("草稿编号", "Draft ID"), copy("类型", "Kind"), copy("状态", "Status"), copy("PC 交接 / 错误", "PC Handoff / Error")]}
                        rows={(d.recent_offline_drafts ?? []).map((dr: Row) => [
                          <span key={dr.client_draft_id} className="code">{dr.client_draft_id}</span>,
                          dr.draft_kind,
                          <Tag tone={dr.status === "committed" ? "green" : "red"}>{dr.status}</Tag>,
                          dr.pc_handoff_url ? <Link className="button sm" href={dr.pc_handoff_url}>{copy("前往 PC", "Open PC")}</Link> : (dr.error_code ?? "—"),
                        ])}
                        empty={copy("暂无离线同步记录。", "No offline draft sync history.")}
                      />
                    </Panel>
                  )}
                </div>
              )}

              {d.capabilities?.inbox_notifications?.enabled && (
                <Panel title={copy("员工个人收件箱与已授权待办（仅当前登录账号）", "Personal Staff Inbox & Scoped Tasks (Signed-In User Only)")}>
                  <Table
                    headers={[copy("主题", "Subject"), copy("状态", "Status"), copy("时间", "Time"), copy("操作", "Action")]}
                    rows={inboxRows.slice(0, 10).map((m: Row) => [
                      <span key={m.id}><strong>{m.title}</strong> <span className="code">{m.template}</span></span>,
                      m.read_at ? <Tag tone="gray">{copy("已读", "Read")}</Tag> : <Tag tone="blue">{copy("未读", "Unread")}</Tag>,
                      stamp(m.created_at),
                      !m.read_at ? (
                        <button
                          type="button"
                          className="button sm"
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              await request(`/staff/mobile/inbox/${m.id}/read`, "POST", {});
                              await reloadInbox();
                              home.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          {copy("标为已读", "Mark read")}
                        </button>
                      ) : (
                        "—"
                      ),
                    ])}
                    empty={copy("个人收件箱暂无消息。", "Your personal inbox is empty.")}
                  />
                </Panel>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
