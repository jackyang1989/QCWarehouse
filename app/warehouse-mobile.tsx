"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { roleLabel } from "./admin-labels";
import { Action, ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";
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
  const hasActiveCaptureLease = (d?.active_device_leases?.length ?? 0) > 0;
  const canLoadInbox = Boolean(
    d && !isFixedStation && !hasActiveCaptureLease && d.capabilities?.inbox_notifications?.enabled,
  );
  const storageKey = actor?.id ? `qcw_mobile_offline_drafts_v1:${actor.id}` : null;

  const canPickPack = Boolean(d && !isFixedStation && !hasActiveCaptureLease && d.capabilities?.picking_packing?.enabled);
  const canStocktake = Boolean(d && !isFixedStation && !hasActiveCaptureLease && d.capabilities?.stocktake?.enabled);
  const mobilePickJobs = useLoad(canPickPack ? "/staff/mobile/pick-pack/jobs" : null);
  const mobileStocktakes = useLoad(canStocktake ? "/staff/mobile/stocktakes" : null);
  const [selectedPickJobId, setSelectedPickJobId] = useState("");
  const [selectedCartonId, setSelectedCartonId] = useState("");
  const [selectedPackItemIds, setSelectedPackItemIds] = useState<string[]>([]);
  const [selectedStocktakeId, setSelectedStocktakeId] = useState("");
  const [receivingTrackScan, setReceivingTrackScan] = useState("");
  const [moveItemScan, setMoveItemScan] = useState("");
  const [moveBinScan, setMoveBinScan] = useState("");
  const [pickScanCode, setPickScanCode] = useState("");
  const [stocktakeItemScan, setStocktakeItemScan] = useState("");
  const [stocktakeLocScan, setStocktakeLocScan] = useState("");
  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [scanResult, setScanResult] = useState<Row | null>(null);
  const [offlineDrafts, setOfflineDrafts] = useState<OfflineDraft[]>([]);
  const [inboxRows, setInboxRows] = useState<Row[]>([]);
  const [activeTab, setActiveTab] = useState<
    "scan" | "receiving" | "move" | "stocktake" | "pick" | "handover" | "exceptions" | "mode" | "all"
  >("scan");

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
  const roleDisplay = rolesList.map((r: string) => roleLabel(r, locale)).join(" / ") || (isZh ? "仓库员工" : "Staff");
  const hasAnyHandheldCap = Boolean(
    d?.capabilities?.scan_lookup?.enabled ||
      d?.capabilities?.receiving_intake?.enabled ||
      d?.capabilities?.exception_report?.enabled ||
      d?.capabilities?.inventory_putaway_move?.enabled ||
      d?.capabilities?.stocktake?.enabled ||
      d?.capabilities?.picking_packing?.enabled ||
      d?.capabilities?.outbound_handover?.enabled,
  );
  const currentModeCode = String(d?.active_session?.mode ?? "handheld_mobile");
  const showSection = (tab: typeof activeTab) => activeTab === "all" || activeTab === tab;
  const scanCodeFrom = (res: Row): string =>
    String(res?.decoded_code ?? res?.code ?? (res?.scan_result as Row | undefined)?.code ?? "").trim();
  const pickJobs: Row[] = (mobilePickJobs.data?.items ?? d?.active_pick_pack_jobs_preview ?? []) as Row[];
  const activePickJob: Row | null =
    pickJobs.find((j) => String(j.id) === selectedPickJobId) ?? pickJobs[0] ?? null;
  const activePickJobId = activePickJob ? String(activePickJob.id) : "";
  const activeJobItems: Row[] = Array.isArray(activePickJob?.items) ? (activePickJob.items as Row[]) : [];
  const activeJobCartons: Row[] = Array.isArray(activePickJob?.cartons) ? (activePickJob.cartons as Row[]) : [];
  const activeCarton: Row | null =
    activeJobCartons.find((c) => String(c.id) === selectedCartonId) ?? activeJobCartons[0] ?? null;
  const activeCartonId = activeCarton ? String(activeCarton.id) : "";
  const stocktakesList: Row[] = (mobileStocktakes.data?.stocktakes ?? d?.active_stocktakes_preview ?? []) as Row[];
  const activeStocktake: Row | null =
    stocktakesList.find((st) => String(st.id) === selectedStocktakeId) ?? stocktakesList[0] ?? null;
  const activeStocktakeId = activeStocktake ? String(activeStocktake.id) : "";
  const currentModeLabel =
    currentModeCode === "fixed_capture_station"
      ? copy("固定摄影机位", "Fixed photo station")
      : d?.active_session?.mode
        ? copy("个人手持作业", "Handheld mobile")
        : copy("个人手持（待激活）", "Handheld (inactive)");

  function capabilityReasonText(
    key: string,
    cap: Record<string, unknown> | undefined,
  ): string {
    const enabled = Boolean(cap?.enabled);
    switch (key) {
      case "scan_lookup":
        if (!enabled) return copy("当前角色未开放仓库扫码查询权限。", "Role lacks warehouse scan permission.");
        return cap?.waybill_lookup_enabled
          ? copy("支持条码、包裹、实物、库位及入仓运单实时查询。", "Authorized for live barcode, parcel, item, bin, and inbound waybill lookup.")
          : copy("支持包裹、实物、确认样封签与库位查询。", "Authorized for package, item, reference seal, and bin lookup.");
      case "receiving_intake":
        return enabled
          ? copy("支持到仓包裹连续扫码登记与外箱核验。", "Authorized for continuous receiving check-in.")
          : copy("需要收货或仓管角色权限。", "Requires receiver or warehouse admin role.");
      case "exception_report":
        if (cap?.receiving_exception_enabled) {
          return copy("支持包裹收货异常与库内实物事故拍照登记。", "Authorized for parcel receiving exceptions and item incident reporting.");
        }
        return cap?.incident_report_enabled
          ? copy("支持库内实物事故拍照登记。", "Authorized for item-level warehouse incident reporting.")
          : copy("当前角色未开放异常登记权限。", "Role lacks incident/exception filing permission.");
      case "inventory_putaway_move":
        return enabled
          ? copy("支持手机端上架与移库操作，实时校验冻结与库容约束。", "Authorized for live mobile putaway and bin movement (checks hold and capacity guards).")
          : copy("缺少库内移库权限。", "Lacks warehouse move permission.");
      case "stocktake":
        return enabled
          ? copy("支持手机端盘点实扫与提交，差异调整仍需 PC 端独立复核。", "Authorized for mobile stocktake scanning and submission (independent variance review on PC).")
          : copy("缺少盘点录入权限。", "Lacks stocktake entry permission.");
      case "picking_packing":
        return enabled
          ? copy("支持拣货扫码校验、错拣记录及装箱辅助。", "Authorized for mobile pick scanning, mis-pick logging, and packing assistance.")
          : copy("缺少拣货打包权限。", "Lacks picking and packing permission.");
      case "outbound_handover":
        return enabled
          ? copy("支持出库箱贴运单登记与承运商扫描交接，实时校验付款与冻结。", "Authorized for mobile carton waybill registration and carrier handover scan.")
          : copy("缺少出库发运或交接权限。", "Lacks dispatch or handover permission.");
      case "inbox_notifications":
        return enabled
          ? copy("支持查看个人消息通知与待办直达链接。", "Authorized for personal notifications and task links.")
          : copy("当前角色暂无收件箱访问权限。", "No active staff role for inbox access.");
      default:
        return String(cap?.reason ?? "");
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>{copy("仓库移动作业中心", "Warehouse Mobile Workbench")}</h1>
        <p className="muted">
          {copy(
            `当前岗位：${roleDisplay} · 固定摄影机位与个人手持作业严格隔离，所有库内操作及仓域权限由服务端实时校验。`,
            `Active roles: ${roleDisplay} · Fixed photo stations and personal handheld sessions stay isolated; floor actions and warehouse scopes are enforced live by the server.`,
          )}
        </p>
      </div>

      {home.error && <ErrorBlock error={home.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !home.error && (
        <p role="status">
          {copy(
            "正在加载移动权限、终端模式与待办事项…",
            "Loading mobile permissions, terminal mode, and personal inbox…",
          )}
        </p>
      )}

      {d && (
        <>
          {/* Dual Entry Cards (§114.4) above the fold: Wireless Camera Pairing vs Mobile Floor Operations */}
          <div className="mobile-hero-grid" style={{ marginBottom: 12 }}>
            {d.capabilities?.fixed_capture_station?.enabled ? (
              <div className="panel stack-xs" style={{ margin: 0 }}>
                <strong>{copy("📷 连接 PC 摄影工位", "📷 Pair PC Camera Station")}</strong>
                <span className="small muted">
                  {copy("加入无线拍照、延时倒计时、录像与授权相册导入。", "Join PC console for remote live framing, timer, video & gallery import.")}
                </span>
                <div>
                  <Link className="button sm primary" href="/wh/camera">
                    {copy("进入无线摄影配对 →", "Open Wireless Camera →")}
                  </Link>
                </div>
              </div>
            ) : (
              <div className="panel stack-xs" style={{ margin: 0 }}>
                <strong>{copy("📷 无线摄影工位", "📷 Wireless Camera Station")}</strong>
                <span className="small muted">{copy("当前角色未授权固定机位控制。", "Not enabled for your role.")}</span>
              </div>
            )}

            <div className="panel stack-xs" style={{ margin: 0 }}>
              <strong>{copy("📦 现场移动作业", "📦 Floor Operations")}</strong>
              <span className="small muted">
                {isFixedStation || hasActiveCaptureLease
                  ? copy("当前账号正占用固定机位租约，请进入摄影端或先释放机位再切回手持作业。", "You hold an active camera station lease. Continue on Wireless Camera or release the lease to run floor jobs.")
                  : copy("扫码、收货、上架移库、盘点、拣货交接、异常与待办。", "Scan, receiving, putaway, stocktake, pick/handover & inbox.")}
              </span>
              <div className="actions">
                {!isFixedStation && !hasActiveCaptureLease ? (
                  <>
                    <button type="button" className="button sm" onClick={() => setActiveTab("scan")}>
                      {copy("扫码与收货", "Scan & Intake")}
                    </button>
                    <button type="button" className="button sm ghost" onClick={() => setActiveTab(activeTab === "all" ? "scan" : "all")}>
                      {activeTab === "all" ? copy("收起为单场景视图", "Single scenario view") : copy("查看全部面板", "Show all")}
                    </button>
                  </>
                ) : (
                  <button type="button" className="button sm" onClick={() => setActiveTab("mode")}>
                    {copy("切换模式 / 释放机位", "Release Lease / Mode")}
                  </button>
                )}
              </div>
            </div>
          </div>

          {hasActiveCaptureLease && !isFixedStation && (
            <div className="notice" role="status" style={{ marginBottom: 12 }}>
              <div className="stack-xs">
                <span>
                  {copy(
                    `当前账号持有 ${(d.active_device_leases ?? []).length} 个固定摄影机位租约。手持端收件箱与库内写操作已按安全规范隔离。`,
                    `You currently hold ${(d.active_device_leases ?? []).length} active camera station lease(s). Handheld inbox & floor mutations stay paused until you release the lease.`,
                  )}
                </span>
                <div className="actions">
                  <Link className="button sm primary" href="/wh/camera">
                    {copy("继续摄影取景", "Continue on Camera")}
                  </Link>
                  <button type="button" className="button sm" onClick={() => setActiveTab("mode")}>
                    {copy("前往释放机位并切回手持", "Release Lease & Switch Mode")}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="metric-strip" aria-label={copy("移动终端当前状态", "Live mobile terminal status")}>
            <div className="metric">
              <span>{copy("当前终端模式", "Current terminal mode")}</span>
              <strong>
                <Tag tone={isFixedStation ? "blue" : hasActiveCaptureLease ? "yellow" : "green"}>{currentModeLabel}</Tag>
              </strong>
              <small>
                {copy(
                  `授权版本 v${d.auth_generation ?? 1} · 禁止越权操作`,
                  `Auth version v${d.auth_generation ?? 1} · role escalation blocked`,
                )}
              </small>
            </div>
            <div className="metric">
              <span>{copy("机位控制占用", "Station control leases")}</span>
              <strong>{copy(`${(d.active_device_leases ?? []).length} 个`, `${(d.active_device_leases ?? []).length} active`)}</strong>
              <small>{copy("切回手持作业前须先释放机位", "Release active leases before switching to handheld")}</small>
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
                {(d.authorized_warehouses ?? []).map((w: Row) => w.warehouse_code).join(", ") || copy("默认全仓", "All authorized sites")}
              </small>
            </div>
            {!isFixedStation && (
              <div className="metric">
                <span>{copy("未读消息 / 离线草稿", "Unread inbox / offline drafts")}</span>
                <strong>{hasActiveCaptureLease ? "—" : (d.unread_inbox_count ?? 0)} / {offlineDrafts.length}</strong>
                <small>{copy("离线草稿须重连复验后生效", "Offline drafts sync only after reconnect check")}</small>
              </div>
            )}
          </div>

          <details className="panel" style={{ marginBottom: 12 }}>
            <summary className="small muted" style={{ cursor: "pointer", fontWeight: 600 }}>
              {copy("下一步岗位联动与 PC 交接直达", "Workflow Handoff & PC Quick Links")}
            </summary>
            <div className="actions" style={{ marginTop: 8 }}>
              <Link className="button sm" href="/wh/camera">{copy("无线摄影配对", "Wireless Camera")}</Link>
              <Link className="button sm" href="/wh/receiving">{copy("连续收货", "Receiving")}</Link>
              <Link className="button sm" href="/wh/inspection">{copy("质检执行", "Inspection")}</Link>
              <Link className="button sm" href="/wh/packing">{copy("拣货打包", "Pick & Pack")}</Link>
              <Link className="button sm" href="/wh/dispatch-desk">{copy("发运交接", "Dispatch Desk")}</Link>
              <Link className="button sm" href="/wh/shift-handover">{copy("班次交接", "Shift Handover")}</Link>
              {(d?.pc_handoff_links ?? []).map((lnk: Row) => (
                <Link key={lnk.code} className="button sm ghost" href={lnk.href}>
                  {isZh ? lnk.label_zh : (lnk.label_en ?? lnk.label_zh)}
                </Link>
              ))}
            </div>
          </details>

          {!isFixedStation && (
            <div className="mobile-scenario-tabs" role="tablist" aria-label={copy("移动作业场景切换", "Mobile scenario switcher")} style={{ marginBottom: 12 }}>
              {[
                ["scan", copy("扫码查验", "Scan"), Boolean(d.capabilities?.scan_lookup?.enabled || hasAnyHandheldCap)],
                ["receiving", copy("收货拆包", "Receiving"), Boolean(d.capabilities?.receiving_intake?.enabled)],
                ["move", copy("上架移库", "Putaway / Move"), Boolean(d.capabilities?.inventory_putaway_move?.enabled)],
                ["stocktake", copy("库存盘点", "Stocktake"), Boolean(d.capabilities?.stocktake?.enabled)],
                ["pick", copy("拣货打包", "Pick / Pack"), Boolean(d.capabilities?.picking_packing?.enabled)],
                ["handover", copy("寄件交接", "Handover"), Boolean(d.capabilities?.outbound_handover?.enabled)],
                ["exceptions", copy("异常与待办", "Issues & Inbox"), Boolean(d.capabilities?.exception_report?.enabled || d.capabilities?.inbox_notifications?.enabled)],
                ["mode", copy("终端模式 / 权限", "Mode & Access"), true],
                ["all", copy("全部展开", "All"), true],
              ]
                .filter(([, , enabled]) => enabled)
                .map(([key, lbl]) => (
                  <button
                    key={String(key)}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === key}
                    className={`button sm ${activeTab === key ? "primary" : "ghost"}`}
                    onClick={() => setActiveTab(key as typeof activeTab)}
                  >
                    {lbl}
                  </button>
                ))}
            </div>
          )}

          {(isFixedStation || showSection("mode")) && (
          <Panel title={copy("终端工作模式与控制权交接", "Terminal Work Mode & Control Handover")}>
            <Form
              label={copy("切换手机作业模式", "Switch mobile mode")}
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
                    `已切换为${mode === "fixed_capture_station" ? "固定摄影机位模式" : "个人手持作业模式"}（释放机位占用 ${res.released_leases_count ?? 0} 个）。`,
                    `Switched to ${mode === "fixed_capture_station" ? "fixed capture station" : "personal handheld"} mode (released ${res.released_leases_count ?? 0} station lease(s)).`,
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
                        {copy("固定摄影机位模式", "Fixed photo station mode")}
                      </option>
                    )}
                    <option value="handheld_mobile">
                      {copy("个人手持移动作业", "Personal handheld mode")}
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
                <label>{copy("固定机位设备（进入机位模式必选）", "Approved station device (required for photo station mode)")}
                  <select name="device_id" defaultValue={d.active_session?.device_id ?? d.available_station_devices?.[0]?.id ?? ""}>
                    <option value="">{copy("— 不绑定设备（手持模式）—", "— Unbound (handheld mode) —")}</option>
                    {(d.available_station_devices ?? []).map((dev: Row) => (
                      <option key={dev.id} value={dev.id}>
                        {dev.device_code} ({dev.device_role} · {dev.warehouse_code} · {dev.online_status})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="check">
                <input type="checkbox" name="release_active_lease" />{" "}
                {copy(
                  "确认释放当前占用的 PC 摄影控制权（从固定机位切回手持时勾选）",
                  "Release active PC capture control leases (required when switching back to handheld)",
                )}
              </label>
            </Form>
          </Panel>
          )}

          {isFixedStation ? (
            <Panel title={copy("固定机位摄影隔离模式", "Fixed Capture Station Isolation Mode")}>
              <p className="notice" role="status">
                {copy(
                  `当前设备处于固定摄影机位模式（设备：${d.active_session?.device_code ?? d.active_session?.device_id ?? "已登记机位"}）。该模式下仅开放机位配对与拍照；如需进行收货、移库、拣货或查看个人消息，请先在上方释放控制权并切换为个人手持模式。`,
                  `This terminal is in Fixed Photo Station mode (device: ${d.active_session?.device_code ?? d.active_session?.device_id ?? "registered station"}). Receiving, inventory moves, picking, and personal inbox remain hidden until you release the lease and switch back to personal handheld mode.`,
                )}
              </p>
              <Link className="button sm" href="/wh/execute">{copy("打开 PC 多机位控制台 →", "Open PC Multi-Camera Console →")}</Link>
            </Panel>
          ) : (
            <>
              {showSection("mode") && (
              <Panel title={copy("当前角色可用移动功能", "Authorized Mobile Capabilities")}>
                <Table
                  headers={[copy("功能模块", "Capability"), copy("状态", "Status"), copy("权限说明", "Access Details")]}
                  rows={[
                    [copy("扫码查询", "Scan lookup"), d.capabilities?.scan_lookup?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("scan_lookup", d.capabilities?.scan_lookup)],
                    [copy("连续扫码收货", "Continuous receiving"), d.capabilities?.receiving_intake?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("receiving_intake", d.capabilities?.receiving_intake)],
                    [copy("异常登记与取证", "Exception reporting"), d.capabilities?.exception_report?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("exception_report", d.capabilities?.exception_report)],
                    [copy("上架与移库", "Putaway & bin move"), d.capabilities?.inventory_putaway_move?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("inventory_putaway_move", d.capabilities?.inventory_putaway_move)],
                    [copy("库存盘点", "Stocktake scan & submit"), d.capabilities?.stocktake?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("stocktake", d.capabilities?.stocktake)],
                    [copy("拣货扫码", "Picking & packing"), d.capabilities?.picking_packing?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("picking_packing", d.capabilities?.picking_packing)],
                    [copy("出库运单与交接", "Outbound handover"), d.capabilities?.outbound_handover?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("outbound_handover", d.capabilities?.outbound_handover)],
                    [copy("个人收件箱", "Personal inbox"), d.capabilities?.inbox_notifications?.enabled ? <Tag tone="green">{copy("已开放", "Enabled")}</Tag> : <Tag tone="gray">{copy("未开放", "Restricted")}</Tag>, capabilityReasonText("inbox_notifications", d.capabilities?.inbox_notifications)],
                  ]}
                />
              </Panel>
              )}

              <div className="ops-columns balanced">
                {showSection("scan") && d.capabilities?.scan_lookup?.enabled && (
                  <Panel title={copy("移动端扫码查验", "Mobile Barcode Lookup")}>
                    <MobileBarcodeCamera onResult={result => {
                      setErr(undefined);
                      setScanResult(result);
                    }} />
                    <Form
                      label={copy("查询运单 / 包裹 / 实物", "Look Up Code")}
                      run={async (f) => {
                        setErr(undefined);
                        const code = text(f, "code").trim();
                        const res = await request("/staff/mobile/scan", "POST", { code });
                        setScanResult(res);
                        setNotice(
                          copy(
                            `扫码完成：${res.kind ?? "已匹配"}。可点击下方链接在 PC 端查看详情。`,
                            `Scan matched: ${res.kind ?? "query"}. Open details on PC below.`,
                          ),
                        );
                      }}
                    >
                      <label>{copy("条码 / 运单号", "Barcode / tracking no.")}<input name="code" placeholder={copy("扫入或输入 PKG- / S- / 快递单号", "Scan or enter PKG- / S- / waybill")} required /></label>
                    </Form>
                    {scanResult && (
                      <div className="card" style={{ marginTop: 8 }}>
                        <div className="code">{copy("匹配类型：", "Match kind: ")}{scanResult.kind ?? "unknown"}</div>
                        {scanResult.pc_handoff_url && (
                          <Link className="button sm" href={scanResult.pc_handoff_url}>{copy("在 PC 端查看详情 →", "Open details on PC →")}</Link>
                        )}
                      </div>
                    )}
                  </Panel>
                )}

                {showSection("receiving") && d.capabilities?.receiving_intake?.enabled && (
                  <Panel title={copy("连续扫码收货", "Continuous Receiving Check-In")}>
                    <div style={{ marginBottom: 8 }}>
                      <MobileBarcodeCamera onResult={(res) => {
                        const code = scanCodeFrom(res);
                        if (code) {
                          setReceivingTrackScan(code);
                          setNotice(copy(`已识别运单号：${code}`, `Scanned waybill: ${code}`));
                        }
                      }} />
                    </div>
                    <Form
                      key={`rcv-${receivingTrackScan}`}
                      label={copy("确认收货入库", "Confirm Check-In")}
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
                        setReceivingTrackScan("");
                        setNotice(
                          copy(
                            `收货已确认，包裹状态：${res.parcel?.state ?? "checked_in"}。`,
                            `Check-in confirmed; parcel state: ${res.parcel?.state ?? "checked_in"}.`,
                          ),
                        );
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("卖家快递单号", "Seller tracking no.")}<input name="tracking_no" defaultValue={receivingTrackScan} placeholder={copy("扫码或输入快递单号", "Scan or enter waybill")} required minLength={5} /></label>
                        <label>{copy("外箱状态", "Outer condition")}<select name="outer_condition" defaultValue="intact">
                          <option value="intact">{copy("完好", "Intact")}</option>
                          <option value="crushed">{copy("挤压变形", "Crushed")}</option>
                          <option value="torn">{copy("破损开裂", "Torn")}</option>
                          <option value="wet">{copy("水渍受潮", "Wet / damp")}</option>
                        </select></label>
                      </div>
                      <div className="grid two">
                        <label>{copy("目标仓库", "Warehouse")}<select name="warehouse_id" defaultValue={d.authorized_warehouses?.[0]?.id ?? ""}>
                          {(d.authorized_warehouses ?? []).map((w: Row) => (
                            <option key={w.id} value={w.id}>{w.warehouse_code} · {isZh ? w.name_zh : (w.name_en ?? w.name_zh)}</option>
                          ))}
                        </select></label>
                        <label>{copy("外箱照片编号", "Outer photo ID")}<input name="outer_media_id" placeholder={copy("填入已上传照片编号", "Paste uploaded photo ID")} required /></label>
                      </div>
                      <label>{copy("到仓外观备注（异常情况至少填 4 字）", "Arrival note (min 4 chars if damaged/unmatched)")}<input name="condition_note" placeholder={copy("如：面单清晰，外箱一角轻微受压", "e.g. Label legible, minor corner dent")} /></label>
                    </Form>
                  </Panel>
                )}

                {showSection("move") && d.capabilities?.inventory_putaway_move?.enabled && (
                  <Panel
                    title={copy("移动端上架与移库", "Mobile Putaway & Bin Move")}
                    badge={<Link className="button sm" href="/wh/putaway">{copy("打开 PC 上架台 →", "Open PC Putaway Desk →")}</Link>}
                  >
                    <div className="grid two" style={{ marginBottom: 8 }}>
                      <div>
                        <div className="small muted" style={{ marginBottom: 4 }}>{copy("1. 扫实物条码", "1. Scan Item Code")}</div>
                        <MobileBarcodeCamera onResult={(res) => {
                          const code = scanCodeFrom(res);
                          if (code) setMoveItemScan(code);
                        }} />
                      </div>
                      <div>
                        <div className="small muted" style={{ marginBottom: 4 }}>{copy("2. 扫目标库位", "2. Scan Target Bin")}</div>
                        <MobileBarcodeCamera onResult={(res) => {
                          const code = scanCodeFrom(res);
                          if (code) setMoveBinScan(code);
                        }} />
                      </div>
                    </div>
                    <Form
                      key={`move-${moveItemScan}-${moveBinScan}`}
                      label={copy("确认上架 / 移库", "Confirm Move")}
                      run={async (f) => {
                        setErr(undefined);
                        const action = text(f, "action_label") === "move" ? "move" : "putaway";
                        const reason = text(f, "reason").trim();
                        const res = await request(`/staff/mobile/inventory/${action}`, "POST", {
                          item_code: text(f, "item_code").trim(),
                          location_code: text(f, "location_code").trim(),
                          ...(reason ? { reason } : {}),
                        });
                        setMoveItemScan("");
                        setMoveBinScan("");
                        setNotice(
                          copy(
                            `已完成${action === "move" ? "移库" : "上架"}，库位与冻结校验通过。`,
                            `${action === "move" ? "Bin move" : "Putaway"} completed and verified.`,
                          ),
                        );
                        if (res?.pc_handoff_url) home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("作业类型", "Operation")}
                          <select name="action_label" defaultValue="putaway">
                            <option value="putaway">{copy("上架入位", "Putaway")}</option>
                            <option value="move">{copy("库内移位", "Bin move")}</option>
                          </select>
                        </label>
                        <label>{copy("实物条码", "Item code")}<input name="item_code" defaultValue={moveItemScan} placeholder={copy("如 S12345", "e.g. S12345")} required /></label>
                      </div>
                      <div className="grid two">
                        <label>{copy("目标库位编码", "Target bin code")}<input name="location_code" defaultValue={moveBinScan} placeholder={copy("如 A-01-01-01", "e.g. A-01-01-01")} required /></label>
                        <label>{copy("移库说明", "Move reason")}<input name="reason" placeholder={copy("可选", "Optional")} /></label>
                      </div>
                    </Form>
                  </Panel>
                )}

                {showSection("pick") && d.capabilities?.picking_packing?.enabled && (
                  <Panel
                    title={copy("移动端拣货扫码与装箱封箱", "Mobile Pick, Pack & Seal")}
                    badge={<div className="row wrap" style={{ gap: 6 }}>
                      <button type="button" className="button sm" onClick={mobilePickJobs.reload}>{copy("刷新任务", "Refresh Jobs")}</button>
                      <Link className="button sm" href="/wh/packing">{copy("打开 PC 打包台 →", "Open PC Packing Desk →")}</Link>
                    </div>}
                  >
                    {mobilePickJobs.error && <ErrorBlock error={mobilePickJobs.error} />}
                    {pickJobs.length > 0 ? (
                      <div className="capture-role-grid" style={{ marginBottom: 10 }}>
                        {pickJobs.slice(0, 8).map((j: Row) => {
                          const jid = String(j.id);
                          const selected = activePickJobId === jid;
                          return (
                            <button
                              key={jid}
                              type="button"
                              className={`capture-role-card${selected ? " is-selected" : ""}`}
                              onClick={() => {
                                setSelectedPickJobId(jid);
                                setSelectedPackItemIds([]);
                                setSelectedCartonId("");
                              }}
                            >
                              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                                <strong>{String(j.job_code ?? j.order_public_no ?? j.batch_code ?? jid.slice(0, 8))}</strong>
                                <Tag tone={selected ? "blue" : "outline"}>{String(j.status ?? "open")}</Tag>
                              </div>
                              <div className="small muted">
                                {copy(`待检打包 ${j.item_count ?? 0} 件 · ${Array.isArray(j.cartons) ? j.cartons.length : 0} 箱`, `${j.item_count ?? 0} item(s) · ${Array.isArray(j.cartons) ? j.cartons.length : 0} carton(s)`)}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="muted small" style={{ marginBottom: 10 }}>{copy("暂无待拣货/打包任务。", "No active pick-pack jobs.")}</p>
                    )}

                    {activePickJob && activeJobItems.length > 0 && (
                      <div className="card stack-xs" style={{ marginBottom: 10 }}>
                        <strong className="small">{copy("点击实物条目直接代入条码并扫码核对：", "Tap an item to prefill barcode for pick scan:")}</strong>
                        <div className="actions">
                          {activeJobItems.map((it: Row) => {
                            const code = String(it.item_code ?? "");
                            return (
                              <button
                                key={String(it.id)}
                                type="button"
                                className={`button sm ${pickScanCode === code ? "primary" : ""}`}
                                onClick={() => setPickScanCode(code)}
                              >
                                {code} {it.bin_code ? `@ ${it.bin_code}` : ""} {it.packed_carton_no ? `✓ ${it.packed_carton_no}` : ""}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div style={{ marginBottom: 8 }}>
                      <MobileBarcodeCamera onResult={(res) => {
                        const code = scanCodeFrom(res);
                        if (code) setPickScanCode(code);
                      }} />
                    </div>

                    <Form
                      key={`pick-${activePickJobId}-${pickScanCode}`}
                      label={copy("提交拣货扫码", "Submit Pick Scan")}
                      run={async (f) => {
                        setErr(undefined);
                        const jobId = activePickJobId;
                        if (!jobId) throw new Error(copy("请先选择一个拣货打包任务。", "Select a pick-pack job first."));
                        const note = text(f, "note").trim();
                        await request("/staff/mobile/inventory/pick", "POST", {
                          job_id: jobId,
                          scanned_code: text(f, "scanned_code").trim(),
                          ...(note ? { note } : {}),
                        });
                        setPickScanCode("");
                        setNotice(
                          copy(
                            "拣货扫码核验通过；可直接下方选择实物装箱或封箱称重。",
                            "Pick scan verified; select items below to pack or seal carton.",
                          ),
                        );
                        mobilePickJobs.reload();
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("当前作业任务", "Active Pick-Pack Job")}
                          <input value={activePickJob ? `${activePickJob.job_code ?? activePickJobId.slice(0, 8)} (${activePickJob.status ?? ""})` : copy("未选择任务", "No job selected")} readOnly />
                        </label>
                        <label>{copy("实物条码", "Item code")}<input name="scanned_code" defaultValue={pickScanCode} placeholder={copy("扫入或点选 S- 实物码", "Scan or tap S- item code")} required /></label>
                      </div>
                      <label>{copy("拣货备注", "Pick note")}<input name="note" placeholder={copy("可选", "Optional")} /></label>
                    </Form>

                    <details style={{ marginTop: 10 }}>
                      <summary className="button sm">{copy("移动端选择实物装箱登重", "Mobile Pack Carton (Tap Items)")}</summary>
                      <div className="stack-xs" style={{ marginTop: 8 }}>
                        {activeJobItems.length > 0 ? (
                          <div className="card stack-xs">
                            <span className="small muted">{copy("勾选装入本箱的实物（无需手输编号）：", "Check items to pack into this carton:")}</span>
                            {activeJobItems.map((it: Row) => {
                              const iid = String(it.id);
                              const checked = selectedPackItemIds.includes(iid);
                              return (
                                <label key={iid} className="check">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setSelectedPackItemIds((prev) =>
                                        prev.includes(iid) ? prev.filter((x) => x !== iid) : [...prev, iid],
                                      )
                                    }
                                  />{" "}
                                  <span className="code">{it.item_code}</span>{" "}
                                  {it.bin_code && <span className="small muted">({it.bin_code})</span>}{" "}
                                  {it.packed_carton_no && <Tag tone="blue">{it.packed_carton_no}</Tag>}
                                </label>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="small muted">{copy("请先点选上方打包任务以加载待装箱实物明细。", "Select a pick-pack job above to load items.")}</p>
                        )}
                      </div>
                      <Form
                        key={`pack-${activePickJobId || "none"}`}
                        idempotent
                        label={copy("提交装箱记录", "Save Carton Pack")}
                        run={async (f, key) => {
                          setErr(undefined);
                          if (!activePickJobId) throw new Error(copy("请先选择一个打包任务。", "Select a pick-pack job first."));
                          if (selectedPackItemIds.length === 0) {
                            throw new Error(copy("请至少勾选 1 件待装箱实物。", "Select at least one item to pack."));
                          }
                          const weightG = Number(text(f, "actual_weight_g"));
                          const lenCm = Number(text(f, "length_cm"));
                          const widCm = Number(text(f, "width_cm"));
                          const hgtCm = Number(text(f, "height_cm"));
                          const res = await request("/staff/mobile/inventory/pack", "POST", {
                            job_id: activePickJobId,
                            payload: {
                              item_ids: selectedPackItemIds,
                              ...(weightG > 0 ? { actual_weight_g: weightG } : {}),
                              ...(lenCm > 0 ? { length_cm: lenCm } : {}),
                              ...(widCm > 0 ? { width_cm: widCm } : {}),
                              ...(hgtCm > 0 ? { height_cm: hgtCm } : {}),
                              weigh_source: text(f, "weigh_source") || "manual_verified",
                            },
                          }, key);
                          setSelectedPackItemIds([]);
                          if (res.carton?.id) setSelectedCartonId(String(res.carton.id));
                          setNotice(copy(
                            `装箱已保存（纸箱号：${res.carton?.carton_no ?? res.carton?.id ?? "已登记"}）。`,
                            `Carton saved (${res.carton?.carton_no ?? res.carton?.id ?? "recorded"}).`,
                          ));
                          mobilePickJobs.reload();
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("实际毛重（克）", "Actual weight (g)")}<input name="actual_weight_g" type="number" min={1} max={1000000} /></label>
                          <label>{copy("称重方式", "Weigh source")}
                            <select name="weigh_source" defaultValue="manual_verified">
                              <option value="manual_verified">{copy("人工复核称重", "Manual verified")}</option>
                              <option value="electronic_scale">{copy("电子秤实称", "Electronic scale")}</option>
                            </select>
                          </label>
                        </div>
                        <div className="grid three">
                          <label>{copy("长 (cm)", "Length (cm)")}<input name="length_cm" type="number" step="0.1" min={0.1} /></label>
                          <label>{copy("宽 (cm)", "Width (cm)")}<input name="width_cm" type="number" step="0.1" min={0.1} /></label>
                          <label>{copy("高 (cm)", "Height (cm)")}<input name="height_cm" type="number" step="0.1" min={0.1} /></label>
                        </div>
                      </Form>
                    </details>

                    <details style={{ marginTop: 8 }}>
                      <summary className="button sm">{copy("移动端封箱确认 (Seal Carton)", "Mobile Seal Carton")}</summary>
                      <Form
                        key={`seal-${activePickJobId || "none"}-${activeCartonId || "none"}`}
                        idempotent
                        label={copy("确认封箱", "Seal Carton")}
                        run={async (f, key) => {
                          setErr(undefined);
                          if (!activePickJobId) throw new Error(copy("请先选择一个打包任务。", "Select a pick-pack job first."));
                          const cartonId = text(f, "carton_id").trim() || activeCartonId;
                          if (!cartonId) throw new Error(copy("请选择待封箱的纸箱。", "Select a carton to seal."));
                          const weightG = Number(text(f, "actual_weight_g"));
                          const lenCm = Number(text(f, "length_cm"));
                          const widCm = Number(text(f, "width_cm"));
                          const hgtCm = Number(text(f, "height_cm"));
                          await request("/staff/mobile/inventory/seal", "POST", {
                            job_id: activePickJobId,
                            carton_id: cartonId,
                            payload: {
                              ...(weightG > 0 ? { actual_weight_g: weightG } : {}),
                              ...(lenCm > 0 ? { length_cm: lenCm } : {}),
                              ...(widCm > 0 ? { width_cm: widCm } : {}),
                              ...(hgtCm > 0 ? { height_cm: hgtCm } : {}),
                              weigh_source: "manual_verified",
                            },
                          }, key);
                          setNotice(copy("纸箱已封箱，可登记运单或转 PC 正式报价。", "Carton sealed and ready for waybill registration or PC quoting."));
                          mobilePickJobs.reload();
                          home.reload();
                        }}
                      >
                        <label>{copy("选择待封箱纸箱", "Select Carton")}
                          <select name="carton_id" defaultValue={activeCartonId} required>
                            {activeJobCartons.length === 0 && (
                              <option value="">{copy("暂无可选纸箱（请先在上方完成装箱）", "No cartons yet (pack items above first)")}</option>
                            )}
                            {activeJobCartons.map((c: Row) => (
                              <option key={String(c.id)} value={String(c.id)}>
                                {c.carton_no} · {c.status} · {c.item_count ?? 0}{copy("件", " item(s)")}{c.actual_weight_g ? ` · ${c.actual_weight_g}g` : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="grid two">
                          <label>{copy("复核毛重（克，选填）", "Weight (g, optional)")}<input name="actual_weight_g" type="number" min={1} /></label>
                          <label>{copy("长 (cm，选填)", "Length (cm, optional)")}<input name="length_cm" type="number" step="0.1" /></label>
                        </div>
                        <div className="grid two">
                          <label>{copy("宽 (cm，选填)", "Width (cm, optional)")}<input name="width_cm" type="number" step="0.1" /></label>
                          <label>{copy("高 (cm，选填)", "Height (cm, optional)")}<input name="height_cm" type="number" step="0.1" /></label>
                        </div>
                      </Form>
                    </details>
                  </Panel>
                )}

                {showSection("exceptions") && d.capabilities?.exception_report?.enabled && (
                  <Panel title={copy("异常登记与取证", "Exception & Incident Intake")}>
                    <Form
                      label={copy("登记异常", "Report Exception")}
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
                            `已登记异常（${res.source ?? "已入库"}），请转至 PC 端跟进处理。`,
                            `Exception logged (${res.source}); follow up on PC queue.`,
                          ),
                        );
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        {d.capabilities?.exception_report?.receiving_exception_enabled && (
                          <label>{copy("包裹编号（收货异常）", "Parcel ID (receiving)")}<input name="package_id" placeholder={copy("与右侧实物码二选一", "Provide Parcel ID or Item code")} /></label>
                        )}
                        <label>{copy("实物条码（库内事故）", "Item code (incident)")}<input name="item_code" placeholder={copy("如 S12345", "e.g. S12345")} /></label>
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

                {(showSection("scan") || showSection("exceptions")) && hasAnyHandheldCap && (
                  <Panel
                    title={copy("离线草稿暂存", "Offline Draft Staging")}
                    subtitle={copy("未联网时仅作本地暂存，重连后经服务端复验生效。", "Saved locally while offline; verified by server upon sync.")}
                  >
                    {d.capabilities?.scan_lookup?.enabled && (
                      <Form
                        label={copy("暂存离线条码", "Save Offline Draft")}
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
                              "已保存为本地草稿（未同步），恢复网络后请点击同步。",
                              "Saved as local draft (not synced yet). Click sync once online.",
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
                        style={{ marginTop: 8, marginBottom: 10 }}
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
                                `离线草稿已由服务端复验处理：共 ${totalSynced} 条。`,
                                `Server verified and processed ${totalSynced} offline draft(s).`,
                              ),
                            );
                            home.reload();
                          } catch (e) {
                            setErr(e instanceof Error ? e.message : String(e));
                          }
                        }}
                      >
                        {copy(`同步本地草稿（${offlineDrafts.length}）`, `Sync offline drafts (${offlineDrafts.length})`)}
                      </button>
                    )}
                    <Table
                      headers={[copy("草稿编号", "Draft ID"), copy("类型", "Kind"), copy("状态", "Status"), copy("处理结果", "Outcome")]}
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

              {showSection("stocktake") && d.capabilities?.stocktake?.enabled && (
                <Panel
                  title={copy("移动端盘点扫描与提交", "Mobile Stocktake Scan & Submit")}
                  subtitle={copy("盘点差异调整须提交至 PC 端由独立复核人审批。", "Variance adjustments require independent review on the PC desk.")}
                  badge={<div className="row wrap" style={{ gap: 6 }}>
                    <button type="button" className="button sm" onClick={mobileStocktakes.reload}>{copy("刷新盘点单", "Refresh Stocktakes")}</button>
                    <Link className="button sm" href="/wh/stocktakes">{copy("打开 PC 盘点台 →", "Open PC Stocktakes →")}</Link>
                  </div>}
                >
                  {mobileStocktakes.error && <ErrorBlock error={mobileStocktakes.error} />}
                  {stocktakesList.length > 0 ? (
                    <div className="capture-role-grid" style={{ marginBottom: 10 }}>
                      {stocktakesList.slice(0, 8).map((st: Row) => {
                        const sid = String(st.id);
                        const selected = activeStocktakeId === sid;
                        return (
                          <button
                            key={sid}
                            type="button"
                            className={`capture-role-card${selected ? " is-selected" : ""}`}
                            onClick={() => setSelectedStocktakeId(sid)}
                          >
                            <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                              <strong>{String(st.stocktake_no ?? st.scope ?? sid.slice(0, 8))}</strong>
                              <Tag tone={selected ? "blue" : "outline"}>{String(st.state ?? st.status ?? "")}</Tag>
                            </div>
                            <div className="small muted">
                              {copy(`待盘 ${st.pending_count ?? 0} / 共 ${st.item_count ?? 0} 件`, `${st.pending_count ?? 0} pending / ${st.item_count ?? 0} item(s)`)}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="muted small" style={{ marginBottom: 10 }}>{copy("当前无待执行移动盘点单。", "No stocktakes available.")}</p>
                  )}
                  <div className="grid two" style={{ marginBottom: 8 }}>
                    <div>
                      <div className="small muted" style={{ marginBottom: 4 }}>{copy("1. 扫实物条码", "1. Scan Item Code")}</div>
                      <MobileBarcodeCamera onResult={(res) => {
                        const code = scanCodeFrom(res);
                        if (code) setStocktakeItemScan(code);
                      }} />
                    </div>
                    <div>
                      <div className="small muted" style={{ marginBottom: 4 }}>{copy("2. 扫实盘库位", "2. Scan Actual Bin")}</div>
                      <MobileBarcodeCamera onResult={(res) => {
                        const code = scanCodeFrom(res);
                        if (code) setStocktakeLocScan(code);
                      }} />
                    </div>
                  </div>
                  <div className="ops-columns">
                    <Form
                      key={`stk-scan-${activeStocktakeId}-${stocktakeItemScan}-${stocktakeLocScan}`}
                      label={copy("登记盘点实扫", "Record Count Scan")}
                      run={async (f) => {
                        setErr(undefined);
                        if (!activeStocktakeId) throw new Error(copy("请先选择一个盘点单。", "Select a stocktake first."));
                        const actualLoc = text(f, "actual_location").trim();
                        const note = text(f, "note").trim();
                        const res = await request("/staff/mobile/inventory/stocktake", "POST", {
                          stocktake_id: activeStocktakeId,
                          item_code: text(f, "item_code").trim(),
                          status: text(f, "status") || "matched",
                          ...(actualLoc ? { actual_location: actualLoc } : {}),
                          ...(note ? { note } : {}),
                        });
                        setStocktakeItemScan("");
                        setStocktakeLocScan("");
                        setNotice(
                          copy(
                            `盘点扫描已写入服务端（状态：${res.scan?.state ?? "已登记"}）。`,
                            `Stocktake scan recorded (state: ${res.scan?.state ?? "recorded"}).`,
                          ),
                        );
                        mobileStocktakes.reload();
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("当前盘点单", "Selected Stocktake")}
                          <input value={activeStocktake ? `${activeStocktake.stocktake_no ?? activeStocktake.scope ?? activeStocktakeId.slice(0, 8)} (${activeStocktake.state ?? activeStocktake.status ?? ""})` : copy("未选择盘点单", "No stocktake selected")} readOnly />
                        </label>
                        <label>{copy("实物条码", "Item code")}<input name="item_code" defaultValue={stocktakeItemScan} placeholder={copy("如 S12345", "e.g. S12345")} required /></label>
                      </div>
                      <div className="grid two">
                        <label>{copy("盘点结果", "Count status")}
                          <select name="status" defaultValue="matched">
                            <option value="matched">{copy("在位一致", "Matched in bin")}</option>
                            <option value="relocated">{copy("实际移位", "Relocated")}</option>
                            <option value="missing">{copy("盘亏缺失", "Missing")}</option>
                            <option value="found">{copy("找回实盘", "Found")}</option>
                          </select>
                        </label>
                        <label>{copy("实盘库位编码", "Actual bin code")}<input name="actual_location" defaultValue={stocktakeLocScan} placeholder={copy("移位或找回必填", "Required if relocated/found")} /></label>
                      </div>
                      <label>{copy("说明", "Note")}<input name="note" placeholder={copy("可选", "Optional")} /></label>
                    </Form>

                    <Form
                      key={`stk-submit-${activeStocktakeId}`}
                      label={copy("提交盘点复核", "Submit for Review")}
                      run={async (f) => {
                        setErr(undefined);
                        if (!activeStocktakeId) throw new Error(copy("请先选择一个盘点单。", "Select a stocktake first."));
                        const reason = text(f, "reason").trim();
                        await request("/staff/mobile/inventory/stocktake/submit", "POST", {
                          stocktake_id: activeStocktakeId,
                          ...(reason ? { reason } : {}),
                        });
                        setNotice(
                          copy(
                            "盘点单已提交，请交由独立复核人在 PC 盘点台审批差异。",
                            "Stocktake submitted; an independent reviewer must approve variances on PC.",
                          ),
                        );
                        mobileStocktakes.reload();
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>{copy("待提交盘点单", "Stocktake to submit")}
                          <input value={activeStocktake ? `${activeStocktake.stocktake_no ?? activeStocktake.scope ?? activeStocktakeId.slice(0, 8)}` : copy("未选择盘点单", "No stocktake selected")} readOnly />
                        </label>
                        <label>{copy("提交说明", "Submission note")}<input name="reason" placeholder={copy("可选", "Optional")} /></label>
                      </div>
                    </Form>
                  </div>
                </Panel>
              )}

              {showSection("handover") && d.capabilities?.outbound_handover?.enabled && (
                <Panel
                  title={copy("出库运单登记与扫描交接", "Outbound Waybill & Scan Handover")}
                  subtitle={copy("交接前自动校验付款与冻结状态。", "Verifies payment and hold release guards prior to handover.")}
                  badge={<Link className="button sm" href="/wh/dispatch">{copy("打开 PC 出库发运台 →", "Open PC Dispatch Desk →")}</Link>}
                >
                  <div className="ops-columns">
                    {d.capabilities?.outbound_handover?.waybill_register_enabled && (
                      <Form
                        key={`wb-${activePickJobId}-${activeCartonId}`}
                        label={copy("登记纸箱运单", "Register Carton Waybill")}
                        run={async (f) => {
                          setErr(undefined);
                          if (!activePickJobId) throw new Error(copy("请先在「拣货打包」或下拉框选择作业任务。", "Select an outbound job first."));
                          const cartonId = text(f, "carton_id").trim() || activeCartonId;
                          if (!cartonId) throw new Error(copy("请选择要登记运单的纸箱。", "Select a carton first."));
                          await request("/staff/mobile/inventory/waybill", "POST", {
                            job_id: activePickJobId,
                            carton_id: cartonId,
                            payload: {
                              external_channel: text(f, "external_channel") || "cainiao_merchant",
                              carrier_code: text(f, "carrier_code").trim(),
                              tracking_no: text(f, "tracking_no").trim(),
                            },
                          });
                          setNotice(
                            copy(
                              "已登记纸箱运单号（完成交接扫描前保持在库）。",
                              "Carton waybill registered (stays on hand until handover scan).",
                            ),
                          );
                          mobilePickJobs.reload();
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("选择出库任务", "Select Outbound Job")}
                            <select value={activePickJobId} onChange={(e) => { setSelectedPickJobId(e.target.value); setSelectedCartonId(""); }}>
                              {pickJobs.length === 0 && <option value="">{copy("暂无任务", "No jobs")}</option>}
                              {pickJobs.map((j: Row) => (
                                <option key={String(j.id)} value={String(j.id)}>
                                  {j.job_code ?? String(j.id).slice(0, 8)} · {j.status}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>{copy("选择纸箱", "Select Carton")}
                            <select name="carton_id" defaultValue={activeCartonId} required>
                              {activeJobCartons.length === 0 && <option value="">{copy("暂无可用纸箱", "No cartons")}</option>}
                              {activeJobCartons.map((c: Row) => (
                                <option key={String(c.id)} value={String(c.id)}>
                                  {c.carton_no} · {c.status}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="grid two">
                          <label>{copy("承运商代码", "Carrier code")}<input name="carrier_code" placeholder={copy("如 zto / sf", "e.g. zto / sf")} required /></label>
                          <label>{copy("运单号", "Tracking no.")}<input name="tracking_no" minLength={5} required /></label>
                        </div>
                        <label>{copy("打单渠道", "Label channel")}
                          <select name="external_channel" defaultValue="cainiao_merchant">
                            <option value="cainiao_merchant">{copy("菜鸟裹裹商家版", "Cainiao Merchant")}</option>
                            <option value="external_other">{copy("其他快递打单", "Other external carrier")}</option>
                            <option value="seller_prepaid_label">{copy("卖家预付面单", "Seller prepaid label")}</option>
                          </select>
                        </label>
                      </Form>
                    )}

                    {d.capabilities?.outbound_handover?.handover_scan_enabled && (
                      <Form
                        key={`ho-${activePickJobId}-${activeCartonId}`}
                        idempotent
                        label={handoverMethod ? copy("核验签收并交接", "Verify & Hand Over") : copy("确认交接承运商", "Confirm Handover")}
                        run={async (f, key) => {
                          setErr(undefined);
                          if (!activePickJobId) throw new Error(copy("请先选择一个出库任务。", "Select an outbound job first."));
                          const cartonId = text(f, "carton_id").trim() || activeCartonId;
                          if (!cartonId) throw new Error(copy("请选择要交接的纸箱。", "Select a carton first."));
                          await request("/staff/mobile/inventory/handover", "POST", {
                            job_id: activePickJobId,
                            carton_id: cartonId,
                            payload: isPickupMethod(handoverMethod) ?
                              await sign(activePickJobId, cartonId, f, handoverMethod, key, text(f, "scanned_carton_code")) : {
                                scanned_carton_code: text(f, "scanned_carton_code"),
                                tracking_no: text(f, "tracking_no"),
                                carrier_code: text(f, "carrier_code") || undefined,
                                evidence_ids: [text(f, "evidence_media_id")],
                              },
                          }, key);
                          setHandoverMethod("");
                          setNotice(
                            copy(
                              "出库交接已完成，库存状态已扣减。",
                              "Outbound handover committed and inventory updated.",
                            ),
                          );
                          mobilePickJobs.reload();
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          <label>{copy("选择出库任务", "Select Outbound Job")}
                            <select value={activePickJobId} onChange={(e) => { setSelectedPickJobId(e.target.value); setSelectedCartonId(""); }}>
                              {pickJobs.length === 0 && <option value="">{copy("暂无任务", "No jobs")}</option>}
                              {pickJobs.map((j: Row) => (
                                <option key={String(j.id)} value={String(j.id)}>
                                  {j.job_code ?? String(j.id).slice(0, 8)} · {j.status}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>{copy("选择交接纸箱", "Select Carton")}
                            <select name="carton_id" defaultValue={activeCartonId} required>
                              {activeJobCartons.length === 0 && <option value="">{copy("暂无可用纸箱", "No cartons")}</option>}
                              {activeJobCartons.map((c: Row) => (
                                <option key={String(c.id)} value={String(c.id)}>
                                  {c.carton_no} {c.tracking_no ? `(${c.tracking_no})` : `(${c.status})`}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="grid two">
                          <label>{copy("实扫箱号 / 内部箱标", "Scanned carton code")}<input name="scanned_carton_code" placeholder={copy("如 CTN-...", "e.g. CTN-...")} required /></label>
                          <label>{copy("交接方式", "Handover method")}<select value={handoverMethod} onChange={e => setHandoverMethod(e.target.value)}>
                            <option value="">{copy("普通承运商寄件", "Standard carrier dispatch")}</option>
                            <option value="customer_self_pickup">{copy("客户或授权人自提", "Customer / authorized self-pickup")}</option>
                            <option value="forwarder_pickup">{copy("集运商上门取件", "Forwarder courier pickup")}</option>
                            <option value="customer_courier_pickup">{copy("客户安排快递取件", "Customer-arranged courier pickup")}</option>
                          </select></label>
                        </div>
                        {isPickupMethod(handoverMethod) ? <PickupEvidenceFields method={handoverMethod} /> : <div className="grid two">
                          <label>{copy("实扫运单号", "Scanned tracking no.")}<input name="tracking_no" minLength={5} required /></label>
                          <label>{copy("承运商代码", "Carrier code")}<input name="carrier_code" placeholder={copy("如 sf / yto", "e.g. sf / yto")} /></label>
                        </div>}
                        {handoverMethod ? (
                          <label>{copy("本箱签收凭证（拍照上传，不含证件）", "Carton sign-off photo (no ID documents)")}<input name="signed" type="file" accept="image/*" capture="environment" required /></label>
                        ) : (
                          <label>{copy("交接底单照片编号", "Handover receipt photo ID")}<input name="evidence_media_id" placeholder={copy("填入已上传照片编号", "Paste uploaded photo ID")} required /></label>
                        )}
                      </Form>
                    )}
                  </div>
                </Panel>
              )}

              {showSection("exceptions") && d.capabilities?.inbox_notifications?.enabled && (
                <Panel title={copy("个人收件箱与待办提醒", "Personal Inbox & Tasks")}>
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
