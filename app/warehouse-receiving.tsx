"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale } from "./locale-context";
import { localizeErrorCode, t } from "../packages/core/i18n/messages";
import {
  AccessDenialBoundary,
  Action,
  Empty,
  ErrorBlock,
  Field,
  FileInput,
  Form,
  MediaButton,
  Panel,
  Photo,
  request,
  RequestError,
  Select,
  stamp,
  Table,
  Tag,
  text,
  upload,
  useLoad,
  useReportAccessDenial,
  type Row,
} from "./ui";
import { StatusBanner } from "./admin-labels";
import { WarehouseSamplingSection } from "./warehouse-sampling";
import type { Actor } from "../packages/core/common";

const STATE_LABELS: Record<string, [string, string]> = {
  checked_in: ["已实收", "Checked in"],
  unmatched: ["无主隔离待认领", "Unmatched hold"],
  quarantined: ["已隔离", "Quarantined"],
  pending: ["待拆包", "Pending unpack"],
  in_progress: ["拆包进行中", "Unpacking"],
  contents_mapped: ["已拆包建档", "Contents mapped"],
  received: ["在库待核身", "Received, awaiting ID"],
  stored: ["在库", "In storage"],
  identified: ["已核身", "Identified"],
  mismatch: ["实物不符", "Mismatch"],
  uncommissioned: ["已归属待委托", "Matched, awaiting order"],
  assigned_to_order: ["已绑定委托", "Assigned to order"],
  extra_overage: ["多收未委托", "Overage, unordered"],
  wrong_item_hold: ["错货暂扣", "Wrong item hold"],
  unmatched_isolated: ["无主隔离", "Unmatched isolated"],
  open: ["待处理", "Open"],
  waiting_customer: ["待客户确认", "Awaiting customer"],
  resolved: ["已解决", "Resolved"],
};

function labelState(s: string | null | undefined, zh: boolean): string {
  if (!s) return "—";
  const pair = STATE_LABELS[s];
  return pair ? (zh ? pair[0] : pair[1]) : s;
}

export function WarehouseReceivingWorkbench({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const copy = (cn: string, en: string) => (zh ? cn : en);
  const { data, error, reload } = useLoad("/staff/receiving/workbench");
  const carriers = useLoad("/carriers");
  const [scanResult, setScanResult] = useState<Row | null>(null);
  const [scanError, setScanError] = useState("");
  const [checkInMsg, setCheckInMsg] = useState("");
  const [queueTab, setQueueTab] = useState<"all" | "unpack" | "unmatched" | "quarantined" | "exceptions">("all");
  const [scanInput, setScanInput] = useState("");
  const [selectedWhId, setSelectedWhId] = useState("");
  const [autoPrintParcelLabel, setAutoPrintParcelLabel] = useState(true);

  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin"].includes(r));
  const wb = data as Row | undefined;
  const activeSession: Row | null = wb?.active_session ?? null;
  const warehouses: Row[] = wb?.warehouses ?? [];
  const locations: Row[] = wb?.locations ?? [];
  const workstations: Row[] = wb?.workstations ?? [];
  const packages: Row[] = wb?.packages ?? [];
  const openExceptions: Row[] = wb?.open_exceptions ?? [];
  const recentScans: Row[] = wb?.recent_scans ?? [];

  useEffect(() => {
    if (!selectedWhId && warehouses.length > 0) {
      setSelectedWhId(String(warehouses[0]!.id));
    }
  }, [selectedWhId, warehouses]);

  if (error) return <ErrorBlock error={error} />;
  if (!wb) return <p role="status">{copy("正在加载连续收货工作台…", "Loading continuous receiving workbench…")}</p>;

  const carrierChoices = ((carriers.data as Row | undefined)?.carriers ?? []).map((c: Row) => ({
    id: String(c.code),
    label: String(zh ? (c.labels?.["zh-CN"] ?? c.labels?.en ?? c.code) : (c.labels?.en ?? c.labels?.["zh-CN"] ?? c.code)),
  }));
  const receivingLocs = locations
    .filter(
      (l) =>
        (l.zone === "receiving" || !l.zone) &&
        (!selectedWhId || !l.warehouse_id || String(l.warehouse_id) === selectedWhId),
    )
    .map((l) => ({ id: String(l.id), label: `${l.code} (${l.zone})` }));
  const whWorkstations = workstations.filter(
    (ws) => !selectedWhId || !ws.warehouse_id || String(ws.warehouse_id) === selectedWhId,
  );

  const filteredPackages = packages.filter((p) => {
    if (queueTab === "unpack") return p.unpack_status === "pending" || p.unpack_status === "in_progress";
    if (queueTab === "unmatched") return p.state === "unmatched";
    if (queueTab === "quarantined") return p.state === "quarantined";
    return true;
  });

  async function ensureSessionId(): Promise<string> {
    if (activeSession?.id) return String(activeSession.id);
    const created = (await request("/staff/receiving/sessions", "POST", {
      ...(selectedWhId ? { warehouse_id: selectedWhId } : {}),
      ...(whWorkstations[0]?.id ? { workstation_id: whWorkstations[0].id } : {}),
    })) as Row;
    await reload();
    return String(created.id);
  }

  return (
    <>
      <div className="page-head row">
        <div>
          <p className="eyebrow">{copy("仓库收货台 / 连续扫码入库", "WAREHOUSE / CONTINUOUS RECEIVING DESK")}</p>
          <h1>{copy("连续收货与外箱查验工作台", "Continuous Receiving & Outer Box Inspection")}</h1>
          <p className="muted">
            {copy(
              "连续扫运单→匹配预报/服务组→外箱四态查验与物流称重（不冒充收费质检称重）→未知包裹强制隔离→自动打印内部包裹签。",
              "Scan waybills continuously -> match forecasts/groups -> inspect outer carton & carrier weight -> quarantine unmatched parcels -> auto-print parcel labels.",
            )}
          </p>
        </div>
        <div className="head-actions">
          <Link className="button" href="/wh/identify">
            {copy("前往拆包核身工作台 (H16)", "Open Unpack & ID Desk (H16)")}
          </Link>
          <Link className="button" href="/wh/scan">
            {copy("全局扫码查询", "Global Barcode Scan")}
          </Link>
        </div>
      </div>

      {!canWrite && (
        <StatusBanner tone="warning" title={copy("只读监督模式", "Read-only Supervisory Mode")}>
          {copy(
            "当前账号仅限查看收货队列与异常记录；连续扫码建包、外箱拍照与入库确认仅限收货员（receiver）或仓库主管（warehouse_admin）操作。",
            "Current account can view queues and exceptions only; scanning, outer-box photos, and check-in require receiver or warehouse_admin.",
          )}
        </StatusBanner>
      )}

      <Panel
        title={copy("1. 连续扫码会话状态", "1. Continuous Scan Session")}
        subtitle={
          activeSession
            ? copy(
                `会话运行中 · 仓库 ${activeSession.warehouse_code ?? "默认仓"} · 开启于 ${stamp(activeSession.started_at, true)}`,
                `Session active · Warehouse ${activeSession.warehouse_code ?? "Default"} · Started ${stamp(activeSession.started_at, false)}`,
              )
            : copy("尚未开启连续扫码会话", "No active scan session")
        }
      >
        <div className="stats" style={{ marginBottom: 12 }}>
          <div className="stat">
            <span className="label">{copy("累计扫码", "Total Scans")}</span>
            <strong className="value">{activeSession?.scanned_count ?? 0}</strong>
            <small className="detail">{copy("含重复与拦截审计", "Includes duplicates & blocked")}</small>
          </div>
          <div className="stat">
            <span className="label">{copy("实收建包", "Checked In")}</span>
            <strong className="value">{activeSession?.checked_in_count ?? 0}</strong>
            <small className="detail">{copy("唯一物理包裹码", "Unique parcel codes")}</small>
          </div>
          <div className="stat">
            <span className="label">{copy("无主隔离", "Unmatched Holds")}</span>
            <strong className="value">{activeSession?.unmatched_count ?? 0}</strong>
            <small className="detail">{copy("禁止自动归属客户", "Never auto-assigned")}</small>
          </div>
          <div className="stat">
            <span className="label">{copy("重复扫拦截", "Duplicates Blocked")}</span>
            <strong className="value">{activeSession?.duplicate_blocked_count ?? 0}</strong>
            <small className="detail">{copy("防重扫/并发建包", "Prevents double intake")}</small>
          </div>
        </div>
        {canWrite && (
          <div className="actions flexwrap" style={{ gap: 10 }}>
            <label>
              {copy("收货仓库", "Receiving Warehouse")}
              <select value={selectedWhId} onChange={(e) => setSelectedWhId(e.target.value)}>
                {warehouses.map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {w.warehouse_code} · {zh ? w.name_zh : (w.name_en ?? w.name_zh)}
                  </option>
                ))}
              </select>
            </label>
            {!activeSession ? (
              <Action
                primary
                run={async () => {
                  await request("/staff/receiving/sessions", "POST", {
                    ...(selectedWhId ? { warehouse_id: selectedWhId } : {}),
                    ...(whWorkstations[0]?.id ? { workstation_id: whWorkstations[0].id } : {}),
                  });
                  reload();
                }}
              >
                {copy("开启连续收货会话", "Start Receiving Session")}
              </Action>
            ) : (
              <Action
                run={async () => {
                  await request(`/staff/receiving/sessions/${activeSession.id}/close`, "POST", {});
                  reload();
                }}
              >
                {copy("结束当前会话", "Close Session")}
              </Action>
            )}
          </div>
        )}
      </Panel>

      {canWrite && (
        <Panel
          title={copy("2. 连续扫描运单 / 包裹 / 实物条码", "2. Scan Waybill, Parcel, or Sample Code")}
          subtitle={copy("严禁 TEST-* 测试条码进入正式收货流；无效条码自动清空前序上下文。", "TEST-* codes are blocked from production receiving; invalid scans clear prior context.")}
        >
          <Form
            inline
            label={copy("连续扫码定位", "Scan & Locate")}
            run={async () => {
              const codeToScan = scanInput.trim();
              if (!codeToScan) throw new Error(copy("请扫入或输入运单号 / 包裹码 / 实物码。", "Scan or enter a waybill, parcel code, or item code."));
              setScanError("");
              setCheckInMsg("");
              try {
                const sessId = await ensureSessionId();
                const res = (await request(`/staff/receiving/sessions/${sessId}/scan`, "POST", {
                  raw_code: codeToScan,
                })) as Row;
                if (res.clear_previous_context) {
                  setScanResult(null);
                  setScanError(String(res.message ?? copy("无效条码，已自动清空前序上下文。", "Invalid barcode; previous context cleared.")));
                } else {
                  setScanResult(res);
                }
                setScanInput("");
                reload();
              } catch (err) {
                setScanResult(null);
                setScanError(err instanceof Error ? err.message : copy("扫码校验失败", "Barcode check failed"));
              }
            }}
          >
            <label>
              {copy("扫码枪输入区（支持回车自动提交）", "Scanner Input (press Enter to submit)")}
              <input
                name="raw_code"
                value={scanInput}
                onChange={(e) => setScanInput(e.target.value)}
                placeholder={copy("扫入卖家运单号 / P... 包裹码 / S... 实物码", "Scan seller waybill / P... parcel / S... sample")}
                autoComplete="off"
              />
            </label>
          </Form>

          {scanError && (
            <StatusBanner tone="error" title={copy("扫码已拦截并清空上下文", "Scan Blocked & Context Cleared")}>
              {scanError}
            </StatusBanner>
          )}

          {scanResult?.duplicate_detected && scanResult.package && (
            <StatusBanner tone="warning" title={copy("重复运单扫描预警 — 已阻止重复建包", "Duplicate Waybill Alert — Repeat Intake Blocked")}>
              {copy("运单 ", "Waybill ")}<span className="code">{scanResult.tracking_no}</span>{copy(" 已实收入仓（包裹 ", " already checked in (parcel ")}
              <Link className="code" href={`/wh/identify?package=${scanResult.package.id}`}>
                {scanResult.package.code}
              </Link>
              {copy(`，已登记 ${scanResult.package.received_quantity} 件）。`, `, ${scanResult.package.received_quantity} unit(s) logged).`)}
            </StatusBanner>
          )}

          {scanResult && scanResult.detected_kind === "package" && scanResult.package && (
            <StatusBanner tone="info" title={copy("已识别物理包裹编码", "Physical Parcel Recognized")}>
              {copy("包裹 ", "Parcel ")}<Link className="code" href={`/wh/packages/${encodeURIComponent(scanResult.package.code)}`}>{scanResult.package.code}</Link>
              {copy(
                `（状态：${labelState(scanResult.package.state, true)} / 拆包：${labelState(scanResult.package.unpack_status, true)} / 已登记 ${scanResult.package.received_quantity ?? 0} 件）`,
                ` (Status: ${labelState(scanResult.package.state, false)} / Unpack: ${labelState(scanResult.package.unpack_status, false)} / ${scanResult.package.received_quantity ?? 0} units)`,
              )}
              {" · "}
              <Link className="button sm primary" href={`/wh/identify?package=${scanResult.package.id}`}>
                {copy("打开拆包核身 (H16)", "Open Unpack & ID (H16)")}
              </Link>
            </StatusBanner>
          )}

          {scanResult && scanResult.detected_kind === "item" && scanResult.item && (
            <StatusBanner tone="info" title={copy("已识别实物样品编码", "Sample Item Recognized")}>
              {copy("实物 ", "Sample ")}<Link className="code" href={`/wh/samples/${encodeURIComponent(scanResult.item.code)}`}>{scanResult.item.code}</Link>
              {copy(
                `（核身：${labelState(scanResult.item.identity_state, true)} / 委托：${labelState(scanResult.item.commission_state, true)}）`,
                ` (ID: ${labelState(scanResult.item.identity_state, false)} / Commission: ${labelState(scanResult.item.commission_state, false)})`,
              )}
              {" · "}
              <Link className="button sm" href={`/wh/identify?package=${scanResult.item.package_id}`}>
                {copy("定位所属包裹", "Locate Parcel")}
              </Link>
            </StatusBanner>
          )}

          {scanResult && !scanResult.duplicate_detected && scanResult.detected_kind === "tracking" && (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="row flexwrap" style={{ marginBottom: 8 }}>
                <strong>
                  {copy("运单 ", "Waybill ")}<span className="code">{scanResult.tracking_no}</span> · {copy("匹配状态：", "Match: ")}
                  <Tag tone={scanResult.outcome === "matched" ? "green" : scanResult.outcome === "unmatched" ? "red" : "yellow"}>
                    {scanResult.outcome}
                  </Tag>
                </strong>
                {scanResult.receiving_code && <span className="code">{copy("专属收件码：", "Receiving Code: ")}{scanResult.receiving_code}</span>}
              </div>
              {scanResult.group_bindings?.length > 0 && (
                <Table
                  headers={[copy("服务组短码", "Group Code"), copy("组名称", "Group Name"), copy("预计入库件数", "Expected Units"), copy("购买质检件数", "Purchased QC Units"), copy("供应商 / 备注", "Supplier / Notes")]}
                  rows={scanResult.group_bindings.map((gb: Row) => [
                    <span key="sc" className="code">{gb.group_short_code ?? "—"}</span>,
                    gb.group_label ?? "—",
                    gb.expected_inbound_qty ?? "—",
                    gb.purchased_base_inspection_qty ?? "—",
                    [gb.supplier_alias, gb.po_ref].filter(Boolean).join(" · ") || "—",
                  ])}
                />
              )}

              <Form
                label={copy("确认外箱查验与实物入仓", "Confirm Outer Inspection & Check-In")}
                run={async (f) => {
                  const outerCond = text(f, "outer_condition") || "intact";
                  const condNote = text(f, "condition_note").trim();
                  if ((scanResult.outcome === "unmatched" || outerCond !== "intact") && condNote.length < 4) {
                    throw new Error(copy("未知包裹或外箱破损压扁水渍时，须填写不少于 4 个字的外箱及认领特征说明。", "Provide at least 4 characters describing box condition or claim details for unmatched/damaged parcels."));
                  }
                  const sessId = await ensureSessionId();
                  const photoId = await upload(f.get("outer_photo"), "intake_outer");
                  const weightStr = text(f, "weight_g");
                  const carrier = text(f, "carrier_code");
                  const locId = text(f, "location_id");
                  const created = (await request("/staff/receiving/check-in", "POST", {
                    session_id: sessId,
                    ...(selectedWhId ? { warehouse_id: selectedWhId } : {}),
                    tracking_no: scanResult.tracking_no,
                    ...(carrier ? { carrier_code: carrier } : {}),
                    ...(scanResult.advice_id ? { advice_id: scanResult.advice_id } : {}),
                    ...(weightStr ? { weight_g: Number(weightStr) } : {}),
                    ...(locId ? { location_id: locId } : {}),
                    outer_condition: outerCond,
                    ...(condNote ? { condition_note: condNote } : {}),
                    outer_media_ids: [photoId],
                    auto_print_parcel_label: autoPrintParcelLabel,
                  })) as Row;
                  setCheckInMsg(
                    created.duplicate_detected
                      ? copy(`运单已存在实收包裹 ${created.code}（已拦截重复建包）。`, `Parcel ${created.code} already recorded (duplicate blocked).`)
                      : copy(
                          `已建档入库包裹 ${created.code}（状态：${labelState(created.state, true)}）${created.print_job ? "，并已生成热敏包裹签任务 " + created.print_job.job_no : ""}。`,
                          `Checked in parcel ${created.code} (${labelState(created.state, false)})${created.print_job ? `; print job ${created.print_job.job_no} queued` : ""}.`,
                        ),
                  );
                  setScanResult(null);
                  reload();
                }}
              >
                <div className="fields three">
                  <Select name="outer_condition" label={copy("外箱四态查验", "Outer Condition")} value="intact" choices={[
                    { id: "intact", label: copy("完好 (intact)", "Intact") },
                    { id: "crushed", label: copy("压扁变形 (crushed)", "Crushed") },
                    { id: "torn", label: copy("破损开裂 (torn)", "Torn") },
                    { id: "wet", label: copy("水渍受潮 (wet)", "Wet") },
                  ]} />
                  <Field name="weight_g" label={copy("包裹物流实重（克，非质检收费称重）", "Parcel Weight (g, logistics only)")} type="number" min={1} required={false} />
                  <Select name="carrier_code" label={copy("快递承运商", "Carrier")} choices={carrierChoices} required={false} />
                </div>
                <div className="fields two">
                  <Select name="location_id" label={copy("入仓暂存库位（留空则按归属自动分配）", "Staging Location (blank = auto)")} choices={receivingLocs} required={false} />
                  <Field
                    name="condition_note"
                    label={scanResult.outcome === "unmatched"
                      ? copy("无主隔离备注（必填 ≥4 字）", "Unmatched Hold Note (min 4 chars)")
                      : copy("外箱异常说明（异常时必填 ≥4 字）", "Condition Note (required ≥4 chars if damaged)")}
                    required={scanResult.outcome === "unmatched"}
                  />
                </div>
                <label className="check" style={{ marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={autoPrintParcelLabel}
                    onChange={(e) => setAutoPrintParcelLabel(e.target.checked)}
                  />
                  {copy("入仓同时自动下发标准内部包裹标签（80×50mm）打印任务", "Auto-print internal parcel label (80×50mm) on check-in")}
                </label>
                <Photo name="outer_photo" label={copy("包裹外箱照片（含快递面单及外箱四面特征）", "Outer Parcel Photo (label & all sides)")} />
              </Form>
            </div>
          )}

          {checkInMsg && (
            <StatusBanner tone="success" title={copy("收货登记完成", "Check-In Recorded")}>
              {checkInMsg}
            </StatusBanner>
          )}
        </Panel>
      )}

      <Panel title={copy("3. 仓库收货队列与异常追踪", "3. Receiving Queue & Exceptions")}>
        <div className="actions flexwrap" style={{ marginBottom: 12 }}>
          <button type="button" className={queueTab === "all" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("all")}>
            {copy("全部近期包裹", "All Recent Parcels")} ({packages.length})
          </button>
          <button type="button" className={queueTab === "unpack" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("unpack")}>
            {copy("待拆包 / 拆包中", "Unpack Queue")} ({packages.filter((p) => p.unpack_status === "pending" || p.unpack_status === "in_progress").length})
          </button>
          <button type="button" className={queueTab === "unmatched" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("unmatched")}>
            {copy("无主隔离区", "Unmatched Hold")} ({packages.filter((p) => p.state === "unmatched").length})
          </button>
          <button type="button" className={queueTab === "quarantined" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("quarantined")}>
            {copy("已隔离异常包", "Quarantined")} ({packages.filter((p) => p.state === "quarantined").length})
          </button>
          <button type="button" className={queueTab === "exceptions" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("exceptions")}>
            {copy("待处理 WH-02 异常", "Open WH-02 Exceptions")} ({openExceptions.length})
          </button>
        </div>

        {queueTab === "exceptions" ? (
          <Table
            headers={[copy("时间", "Time"), copy("包裹", "Parcel"), copy("异常类型", "Exception"), copy("层级", "Scope"), copy("状态", "Status"), copy("关联工单", "Ticket"), copy("摘要", "Summary")]}
            rows={openExceptions.map((ex) => [
              stamp(ex.created_at, zh),
              <Link key="pkg" className="code" href={`/wh/identify?package=${ex.package_id}`}>{ex.package_code}</Link>,
              ex.exception_type,
              ex.scope_level,
              <Tag key="st" tone={ex.status === "waiting_customer" ? "yellow" : "red"}>{labelState(ex.status, zh)}</Tag>,
              <span key="tk" className="code">{ex.ticket_no ?? "—"}</span>,
              ex.observed_summary,
            ])}
            empty={copy("当前无待处理的 WH-02 收货异常。", "No open WH-02 receiving exceptions.")}
          />
        ) : (
          <Table
            headers={[copy("包裹码", "Parcel Code"), copy("运单 / 客户码", "Waybill / Customer"), copy("外箱 / 状态", "Condition / Status"), copy("拆包进度 / 实物件数", "Unpack / Unit Counts"), copy("异常数", "Exceptions"), copy("下一步", "Next")]}
            rows={filteredPackages.map((p) => [
              <Link key="c" className="code" href={`/wh/packages/${encodeURIComponent(p.code)}`}>{p.code}</Link>,
              <div key="tr" className="cell-stack">
                <span className="code">{p.tracking_norm ?? "—"}</span>
                <small className="code">{p.receiving_code ?? copy("无主隔离", "Unmatched")}</small>
              </div>,
              <div key="st" className="cell-stack">
                <Tag tone={p.state === "unmatched" || p.state === "quarantined" ? "red" : "green"}>{labelState(p.state, zh)}</Tag>
                <small>{labelState(p.outer_condition, zh)}</small>
              </div>,
              <div key="up" className="cell-stack">
                <span>{labelState(p.unpack_status, zh)}</span>
                <small>{copy(
                  `主件 ${p.physical_unit_count ?? p.received_quantity} / 组件 ${p.component_count ?? 0} / 待核身 ${p.unidentified_count ?? 0}`,
                  `Units ${p.physical_unit_count ?? p.received_quantity} / Parts ${p.component_count ?? 0} / UnID ${p.unidentified_count ?? 0}`,
                )}</small>
              </div>,
              Number(p.open_exception_count ?? 0) > 0 ? <Tag key="ex" tone="red">{p.open_exception_count}</Tag> : 0,
              <div key="act" className="actions">
                <Link className="button sm primary" href={`/wh/identify?package=${p.id}`}>{copy("拆包核身", "Unpack & ID")}</Link>
                <Link className="button sm" href={`/wh/packages/${encodeURIComponent(p.code)}`}>{copy("包裹详情", "Details")}</Link>
              </div>,
            ])}
            empty={copy("暂无符合筛选条件的包裹。", "No parcels match this filter.")}
          />
        )}
      </Panel>

      {recentScans.length > 0 && (
        <Panel title={copy("近期扫码流水（只追加不可篡改）", "Recent Scan Log (append-only)")}>
          <Table
            headers={[copy("时间", "Time"), copy("原始条码", "Scanned Code"), copy("识别类别", "Detected Kind"), copy("扫描结果", "Outcome")]}
            rows={recentScans.map((s) => [
              stamp(s.created_at, zh),
              <span key="rc" className="code">{s.normalized_code}</span>,
              s.detected_kind,
              <Tag key="oc" tone={s.outcome === "blocked_test_label" || s.outcome === "invalid_code" ? "red" : s.outcome === "duplicate_waybill" ? "yellow" : "green"}>{s.outcome}</Tag>,
            ])}
          />
        </Panel>
      )}
    </>
  );
}

// Both desks must confirm the saved count, never submit the add-item form's default quantity.
export function ParcelUnpackControls({
  parcel, items, reloadAction, children,
}: {
  parcel: Row;
  items: Row[];
  reloadAction: () => void;
  children: ReactNode;
}) {
  const { locale } = useLocale();
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const reportDenied = useReportAccessDenial();
  const [failure, setFailure] = useState<{ code?: string }>();
  if (parcel.state === "quarantined" || parcel.unpack_status === "quarantined") return null;
  if (parcel.unpack_status === "contents_mapped") {
    return <p className="notice" role="status">{t(locale, "unpack.done", { code: parcel.code })}</p>;
  }
  if (!["pending", "in_progress"].includes(parcel.unpack_status)) return null;

  const count = Array.isArray(items) ? items.filter(item => item.parent_item_id === null).length : -1;
  const empty = count === 0 && items.length === 0;
  const consistent = (empty || count > 0) && count === parcel.received_quantity &&
    Number.isSafeInteger(parcel.revision) && parcel.revision > 0;

  if (!consistent || failure) {
    return <div className="notice error" role="alert">
      <p>{!failure ? t(locale, "unpack.countMismatch") : failure.code === "VERSION_CONFLICT"
        ? t(locale, "unpack.changed") : localizeErrorCode(failure.code, locale, t(locale, "unpack.unverified"))}</p>
      <button className="button sm" type="button" onClick={reloadAction}>{t(locale, "unpack.reload")}</button>
    </div>;
  }

  return <>
    <fieldset disabled={confirmed} style={{ display: "contents" }}>{children}</fieldset>
    <div className="card">
      <label className="check">
        <input type="checkbox" name={empty ? "empty_parcel_confirmed" : "existing_count_confirmed"}
          disabled={saving} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        {empty ? t(locale, "unpack.confirmEmpty", { code: parcel.code })
          : t(locale, "unpack.confirmExisting", { code: parcel.code, count })}
      </label>
      <Action disabled={!confirmed || saving} idempotent run={async key => {
        setSaving(true);
        try {
          await request(`/staff/receiving/packages/${parcel.id}/unpack`, "POST", {
            revision: parcel.revision,
            complete_unpack: true,
            ...(empty ? { empty_parcel_confirmed: true } : {}),
          }, key);
          reloadAction();
        } catch (error) {
          if (error instanceof RequestError && (error.status === 401 || error.status === 403)) reportDenied(error);
          setFailure({ code: error instanceof RequestError ? error.code : undefined });
        }
      }}>
        {t(locale, empty ? "unpack.finishEmpty" : "unpack.finishExisting")}
      </Action>
    </div>
  </>;
}

// Keep count, identification and assignment independent: "pending" has different meanings.
const identifyLabels = {
  parcel: { checked_in: "h16.checkedIn", unmatched: "h16.unmatched", quarantined: "state.quarantined" },
  count: {
    pending: "h16.awaitingUnpack", in_progress: "h16.counting", contents_mapped: "h16.counted",
    quarantined: "state.quarantined",
  },
  carton: { intact: "h16.intact", crushed: "h16.crushed", torn: "h16.torn", wet: "h16.wet" },
  identity: {
    pending: "h16.awaitingIdentification", identified: "h16.identified", mismatch: "h16.mismatch",
    quarantined: "state.quarantined",
  },
  assignment: {
    uncommissioned: "h16.uncommissioned", assigned_to_order: "h16.assigned", extra_overage: "h16.extra",
    wrong_item_hold: "h16.wrongItemHold", unmatched_isolated: "h16.unmatchedIsolated",
  },
  order: {
    draft: "state.draft", awaiting_payment: "state.awaiting_payment", awaiting_samples: "state.awaiting_samples",
    samples_ready: "state.samples_ready", queued: "state.queued", inspecting: "state.inspecting",
    qa_review: "state.qa_review", report_ready: "state.report_ready", action_pending: "h16.actionPending",
    closed: "state.closed", on_hold: "h16.onHold", cancelled: "h16.cancelled",
  },
  zone: {
    receiving: "h16.receivingZone", queue: "h16.queueZone", inspecting: "h16.inspectionZone",
    post_inspection: "h16.postInspectionZone", reference: "h16.referenceZone",
    unmatched: "h16.unmatchedZone", quarantine: "h16.quarantineZone",
  },
  component: { top: "h16.top", bottom: "h16.bottom", accessory: "h16.accessory", inner_part: "h16.innerPart" },
  print: {
    generated: "h16.generated", queued: "h16.printQueued", sent_to_device: "h16.sentToDevice",
    device_printed: "h16.printed", failed: "h16.printFailed", partial_failed: "h16.partialFailed",
    awaiting_readback: "h16.scanRequired", readback_verified: "h16.verified", cancelled: "h16.cancelled",
  },
  exception: {
    unmatched_parcel: "h16.unmatchedParcel", wrong_item: "h16.wrongItem", overage_uncommissioned: "h16.extra",
    shortage_confirmed: "h16.shortage", damaged_outer: "h16.damagedOuter", damaged_item: "h16.damagedItem",
    missing_component: "h16.missingComponent", duplicate_waybill_scan: "h16.duplicateScan",
    mislabelled_item: "h16.mislabelled",
  },
  scope: { parcel_level: "h16.parcelScope", sku_level: "h16.skuScope", item_level: "h16.itemScope" },
  case: {
    open: "h16.open", waiting_customer: "h16.waitingCustomer", resolved: "h16.resolved",
    quarantined: "state.quarantined",
  },
};

function identifyLabel(locale: EnabledLocale, domain: keyof typeof identifyLabels, value: unknown) {
  const keys: Readonly<Record<string, string>> = identifyLabels[domain];
  const key = typeof value === "string" && Object.hasOwn(keys, value) ? keys[value] : undefined;
  return t(locale, key ?? "h16.unknown");
}

class IdentifyInputError extends Error {}

const identifyErrors: Readonly<Record<string, string>> = {
  VERSION_CONFLICT: "h16.changed", VALIDATION_FAILED: "h16.validation",
  ASSIGNMENT_REQUIRED: "h16.lineRequired", ASSIGNMENT_UNAVAILABLE: "h16.unavailableAssignment",
  ITEM_QUARANTINED: "h16.quarantinedItem", PACKAGE_QUARANTINED: "h16.quarantinedParcel",
  PARCEL_OWNER_UNVERIFIED: "h16.verifyOwner", ITEM_RESERVED: "h16.reservedItem",
  TRACKING_MISMATCH_CONFIRMATION_REQUIRED: "h16.trackingMismatch",
  LOCATION_INACTIVE: "error.LOCATION_UNAVAILABLE", LOCATION_FULL: "error.LOCATION_CAPACITY_EXCEEDED",
  ZONE_PURPOSE_MISMATCH: "h16.wrongZone", WAREHOUSE_SCOPE_DENIED: "h16.denied",
  LABEL_READBACK_MISMATCH: "h16.readbackMismatch",
};

function identifyError(locale: EnabledLocale, cause: unknown, fallback = "h16.writeUnknown") {
  if (cause instanceof IdentifyInputError) return t(locale, cause.message);
  const code = cause instanceof RequestError ? cause.code : undefined;
  if (code && Object.hasOwn(identifyErrors, code)) return t(locale, identifyErrors[code]!);
  return localizeErrorCode(code, locale, t(locale, fallback));
}

// Only an entry without a target may default to a recent parcel. Reject conflicting aliases
// or repeated conflicting values before constructing a detail URL, including during client navigation.
function identifyTarget(values: string[]): string | null | undefined {
  if (!values.length) return undefined;
  const id = values[0]!.toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
    values.some(value => value.toLowerCase() !== id)) return null;
  return id;
}

export function WarehouseIdentifyWorkbench({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const params = useSearchParams();
  const desktop = params.getAll("package");
  const mobile = params.getAll("package_id");
  const [denied, setDenied] = useState(false);

  const denySession = useCallback(() => setDenied(true), []);
  if (denied) return <>
    <ErrorBlock error={t(locale, "h16.accessChanged")} />
    <button type="button" className="button" onClick={() => window.location.reload()}>{t(locale, "h16.reopen")}</button>
  </>;

  return (
    <AccessDenialBoundary onDenied={denySession}>
      <IdentifySelection
        key={JSON.stringify([actor.id, desktop, mobile])}
        actor={actor}
        target={identifyTarget([...desktop, ...mobile])}
      />
    </AccessDenialBoundary>
  );
}

function IdentifySelection({ actor, target }: { actor: Actor; target: string | null | undefined }) {
  const { locale } = useLocale();
  const wbLoad = useLoad("/staff/receiving/workbench", { clearOnDenied: true });
  const reportDenied = useReportAccessDenial();
  const sessionLost = wbLoad.errorCause instanceof RequestError && wbLoad.errorCause.status === 401;
  useEffect(() => {
    if (sessionLost) reportDenied(wbLoad.errorCause);
  }, [sessionLost, wbLoad.errorCause, reportDenied]);
  const [packageId, setPackageId] = useState(target);
  const [rejected, setRejected] = useState<ReadonlySet<string>>(() => new Set());
  const rememberAccess = useCallback((id: string, denied: boolean) => {
    setRejected(previous => {
      if (previous.has(id) === denied) return previous;
      const next = new Set(previous);
      if (denied) next.add(id); else next.delete(id);
      return next;
    });
  }, []);
  const firstId = wbLoad.data?.packages?.find((p: Row) => !rejected.has(p.id))?.id;
  useEffect(() => {
    if (packageId === undefined && firstId && !wbLoad.error && !wbLoad.denied) {
      setPackageId(String(firstId));
    }
  }, [firstId, packageId, wbLoad.error, wbLoad.denied]);

  if (sessionLost) return <ErrorBlock error={t(locale, "h16.accessChanged")} />;

  return (
    <>
      <div className="page-head row">
        <div>
          <p className="eyebrow">{t(locale, "h16.eyebrow")}</p>
          <h1>{t(locale, "h16.title")}</h1>
          <p className="muted">{t(locale, "h16.intro")}</p>
        </div>
        <div className="head-actions">
          <Link className="button" href="/wh/receiving">{t(locale, "h16.back")}</Link>
        </div>
      </div>
      {(wbLoad.error || wbLoad.denied) && <>
        <ErrorBlock error={wbLoad.denied ? t(locale, "h16.denied") : wbLoad.interrupted
          ? t(locale, "h16.offline") : identifyError(locale, wbLoad.errorCause, "h16.loadFailed")} />
        <button className="button sm" type="button" onClick={wbLoad.reload}>{t(locale, "workspace.retry")}</button>
      </>}
      {!wbLoad.data && wbLoad.refreshing && <p role="status">{t(locale, "h16.loadingList")}</p>}
      {wbLoad.data && !wbLoad.denied && <IdentifyParcel
        key={packageId ?? "unselected"}
        actor={actor} packageId={packageId} select={setPackageId} wbLoad={wbLoad}
        rejected={rejected} rememberAccess={rememberAccess}
      />}
    </>
  );
}

function IdentifyParcel({ actor, packageId, select, wbLoad, rejected, rememberAccess }: {
  actor: Actor;
  packageId: string | null | undefined;
  select: (id: string) => void;
  wbLoad: ReturnType<typeof useLoad>;
  rejected: ReadonlySet<string>;
  rememberAccess: (id: string, denied: boolean) => void;
}) {
  const { locale } = useLocale();
  const pkgDetailLoad = useLoad(packageId ? `/staff/packages/${packageId}/identify` : null, { clearOnDenied: true });
  const mismatch = !!pkgDetailLoad.data && pkgDetailLoad.data.parcel?.id !== packageId;
  const reportDenied = useReportAccessDenial();
  const sessionLost = pkgDetailLoad.errorCause instanceof RequestError && pkgDetailLoad.errorCause.status === 401;
  const verified = !!pkgDetailLoad.data && !mismatch && !pkgDetailLoad.error && !pkgDetailLoad.refreshing;
  useEffect(() => {
    if (sessionLost) reportDenied(pkgDetailLoad.errorCause);
    if (!packageId) return;
    if (pkgDetailLoad.denied || mismatch) rememberAccess(packageId, true);
    else if (verified) rememberAccess(packageId, false);
  }, [sessionLost, pkgDetailLoad.errorCause, pkgDetailLoad.denied, mismatch, verified, packageId, reportDenied, rememberAccess]);
  const unavailable = pkgDetailLoad.denied || mismatch || (!!packageId && rejected.has(packageId) && !verified);
  const detail = unavailable ? undefined : pkgDetailLoad.data;
  const parcel: Row | undefined = detail?.parcel;
  const packages: Row[] = wbLoad.data?.packages ?? [];
  // The workbench only lists the 60 most recent parcels. An older handoff needs its own
  // authorized, ID-matched detail response, never the first option in the list.
  const listed = packages.filter(p => !rejected.has(p.id) && (!unavailable || p.id !== packageId));
  const isListed = listed.some(p => p.id === packageId);
  const blocked = wbLoad.refreshing || pkgDetailLoad.refreshing || !!wbLoad.error || !!pkgDetailLoad.error ||
    wbLoad.interrupted || pkgDetailLoad.interrupted;
  const option = (p: Row, count: number | undefined) => (
    <option key={p.id} value={p.id}>
      {p.code} · {p.tracking_norm ?? t(locale, "h16.noTracking")} · {identifyLabel(locale, "count", p.unpack_status)}
      {" · "}{t(locale, "h16.count", { count: count ?? "—" })}
    </option>
  );

  if (sessionLost) return <ErrorBlock error={t(locale, "h16.accessChanged")} />;

  return (
    <>
      <Panel title={t(locale, "h16.pickParcel")}>
        <div className="actions flexwrap" style={{ gap: 12 }}>
          <label>
            {t(locale, "h16.parcel")}
            <select
              value={parcel || isListed ? packageId ?? "" : ""}
              onChange={event => select(event.target.value)}
            >
              <option value="">{t(locale, "h16.selectParcel")}</option>
              {parcel && !isListed && option(parcel, detail?.physical_units?.length)}
              {listed.map(p => parcel && p.id === parcel.id
                ? option(parcel, detail?.physical_units?.length) : option(p, p.physical_unit_count))}
            </select>
          </label>
          {parcel && (
            <>
              <Tag tone={parcel.state === "checked_in" ? "green" : "red"}>
                {t(locale, "h16.parcelState", { state: identifyLabel(locale, "parcel", parcel.state) })}
              </Tag>
              <Tag tone="blue">{t(locale, "h16.unpackState", { state: identifyLabel(locale, "count", parcel.unpack_status) })}</Tag>
              <Tag tone="gray">{t(locale, "h16.outerState", { state: identifyLabel(locale, "carton", parcel.outer_condition) })}</Tag>
              <span className="code">{t(locale, "h16.receivingCode", {
                code: parcel.receiving_code ?? t(locale, parcel.org_id ? "h16.unknown" : "h16.unclaimed"),
              })}</span>
            </>
          )}
        </div>
        {packageId === null && <ErrorBlock error={t(locale, "h16.invalidLink")} />}
        {!listed.length && !parcel && !packageId && <Empty>{t(locale, "h16.noParcels")}</Empty>}
      </Panel>
      {(unavailable || pkgDetailLoad.error) && <>
        <ErrorBlock error={unavailable ? t(locale, mismatch ? "h16.wrongParcel" : "h16.unavailable")
          : pkgDetailLoad.interrupted ? t(locale, "h16.offline")
          : identifyError(locale, pkgDetailLoad.errorCause, "h16.loadFailed")} />
        <button className="button sm" type="button" onClick={pkgDetailLoad.reload}>{t(locale, "unpack.reload")}</button>
      </>}
      {packageId && !detail && pkgDetailLoad.refreshing && <p role="status">{t(locale, "h16.loadingParcel")}</p>}
      {detail && parcel && <IdentifyOperations
        actor={actor} parcel={parcel} detail={detail} locations={wbLoad.data?.locations ?? []}
        blocked={blocked} loadedVersion={pkgDetailLoad.loadedVersion} reload={() => { pkgDetailLoad.reload(); wbLoad.reload(); }}
      />}
    </>
  );
}

function IdentifyOperations({ actor, parcel, detail, locations, blocked, loadedVersion, reload }: {
  actor: Actor;
  parcel: Row;
  detail: Row;
  locations: Row[];
  blocked: boolean;
  loadedVersion?: number;
  reload: () => void;
}) {
  const { locale } = useLocale();
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [status, setStatus] = useState<{
    key: string; params?: Record<string, number | string>; job?: string;
  }>();
  const [printJobId, setPrintJobId] = useState("");
  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin"].includes(r));
  const formatError = (cause: unknown) => identifyError(locale, cause);
  const parcelLocs = locations.filter(
    (l) => !parcel.warehouse_id || !l.warehouse_id || String(l.warehouse_id) === String(parcel.warehouse_id),
  );
  const physicalUnits: Row[] = detail.physical_units ?? [];
  const items: Row[] = detail.all_items ?? [];
  const batchPhotos = useReceivingPhotos();
  const [batchVersion, setBatchVersion] = useState(0);
  const [batchMode, setBatchMode] = useState("same_scope_batch");
  const intakeContext: Row | undefined = detail.intake_context;
  const serviceGroups: Row[] = detail.service_groups ?? [];
  const exceptions: Row[] = detail.exceptions ?? [];
  const printJobs: Row[] = detail.print_jobs ?? [];
  const [scanVersion, setScanVersion] = useState(0);
  // The job picker is capped at 20 recent jobs. Keep a current older sticker selectable
  // by its own parcel item, without exposing the QR value or claiming job-wide status.
  const historicalJobs = new Map<string, Row>();
  for (const row of items) {
    if (row.package_id === parcel.id && row.active_print_job_id && row.active_print_job_item_id &&
      !printJobs.some(job => job.id === row.active_print_job_id)) {
      historicalJobs.set(row.active_print_job_id, row);
    }
  }
  const staleJob = !!printJobId && !printJobs.some(job => job.id === printJobId) && !historicalJobs.has(printJobId);

  const allOrders: Row[] = intakeContext?.orders ?? [];
  const orderLineChoices = allOrders.flatMap((ord) => {
    const byOrderLine = new Map<string, Row[]>();
    for (const line of ord.expected_lines_summary?.lines_breakdown ?? []) {
      const id = String(line.order_line_id);
      const lines = byOrderLine.get(id) ?? [];
      lines.push(line);
      byOrderLine.set(id, lines);
    }
    return [...byOrderLine].map(([id, lines]) => {
      const first = lines[0]!;
      const expected = lines.reduce((sum, line) => sum + Number(line.expected_qty), 0);
      const identified = lines.reduce((sum, line) => sum + Number(line.identified_qty), 0);
      return {
        id, lines, orderId: ord.id,
        label: `${ord.public_no} · ${first.product_name || first.sku_code || t(locale, "h16.orderLine")} · ${t(locale, "h16.lineCounts", {
          declared: expected, identified,
        })}`,
      };
    });
  });

  function toggleItem(itemId: string) {
    setSelectedItemIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
    );
  }

  return (
    <>
      {status && <StatusBanner tone="success" title={t(locale, "h16.saved")}>
        {t(locale, status.key, status.params)}
        {status.job && <>{" "}{t(locale, "h16.jobCreated", { job: status.job })}</>}
      </StatusBanner>}
      <fieldset disabled={blocked} style={{ display: "contents" }}>
        <div className="grid cols2" style={{ alignItems: "start" }}>
          <div style={{ display: "grid", gap: 16 }}>
            <Panel title={t(locale, "h16.compareOrders")} subtitle={t(locale, "h16.compareHint")}>
              {serviceGroups.length > 0 && (
                <Table
                  headers={[t(locale, "h16.shortCode"), t(locale, "h16.group"), t(locale, "h16.order"), t(locale, "h16.quantities")]}
                  rows={serviceGroups.map((g) => [
                    <span key="c" className="code">{g.group_short_code ?? "—"}</span>,
                    g.group_label,
                    <span key="o" className="code">{g.order_public_no}</span>,
                    `${g.expected_inbound_qty} / ${g.purchased_base_inspection_qty}`,
                  ])}
                />
              )}
              {allOrders.length > 0 ? (
                allOrders.map((ord) => (
                  <div key={ord.id} className="card" style={{ marginTop: 10 }}>
                    <strong>
                      {t(locale, "h16.order")} <span className="code">{ord.public_no}</span> · {identifyLabel(locale, "order", ord.state)}
                    </strong>
                    <p className="small muted">
                      {t(locale, "h16.orderCounts", {
                        declared: ord.total_declared_qty, received: ord.cumulative_received_qty,
                        remaining: ord.remaining_unlinked_qty, parcels: ord.in_transit_parcels_count,
                      })}
                    </p>
                  </div>
                ))
              ) : (
                <Empty>{t(locale, "h16.noOrders")}</Empty>
              )}
            </Panel>

            <Panel title={t(locale, "h16.units", { count: physicalUnits.length })}>
              {canWrite && (
                <ParcelUnpackControls
                  key={`${parcel.id}:${parcel.revision}:${loadedVersion}`}
                  parcel={parcel}
                  items={detail.all_items}
                  reloadAction={() => {
                    setStatus(undefined);
                    reload();
                  }}
                >
                  <Form
                    formatError={formatError}
                    label={t(locale, "unpack.batch")}
                    run={async (f) => {
                      setStatus(undefined);
                      const qty = Number(text(f, "qty"));
                      if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
                        throw new IdentifyInputError("unpack.qtyInvalid");
                      }
                      const roles: string[] = [];
                      if (f.get("role_top") === "on") roles.push("top");
                      if (f.get("role_bottom") === "on") roles.push("bottom");
                      const res = (await request(`/staff/receiving/packages/${parcel.id}/unpack`, "POST", {
                        revision: parcel.revision,
                        batch_units: {
                          quantity: qty,
                          location_id: text(f, "loc"),
                          ...(roles.length > 0 ? { component_roles: roles } : {}),
                        },
                        complete_unpack: f.get("complete_unpack") === "on",
                      })) as Row;
                      setStatus({ key: "unpack.added", params: {
                        count: res.physical_units_created, components: res.components_created,
                      } });
                      reload();
                    }}
                  >
                    <div className="fields two">
                      <Field name="qty" label={t(locale, "unpack.qty")} type="number" min={1} max={100} value={1} />
                      <Select
                        name="loc"
                        label={t(locale, "unpack.location")}
                        choices={parcelLocs.map((l) => ({ id: String(l.id), label: `${l.code} (${identifyLabel(locale, "zone", l.zone)})` }))}
                      />
                    </div>
                    <div className="actions flexwrap" style={{ gap: 14, marginBottom: 8 }}>
                      <label className="check">
                        <input type="checkbox" name="role_top" /> {t(locale, "unpack.top")}
                      </label>
                      <label className="check">
                        <input type="checkbox" name="role_bottom" /> {t(locale, "unpack.bottom")}
                      </label>
                      <label className="check">
                        <input type="checkbox" name="complete_unpack" /> {t(locale, "unpack.finishBatch")}
                      </label>
                    </div>
                  </Form>
                </ParcelUnpackControls>
              )}

              <Table
                headers={[
                  t(locale, "h16.select"), t(locale, "h16.itemCode"), t(locale, "h16.components"),
                  t(locale, "h16.assignment"), t(locale, "h16.readback"),
                ]}
                rows={physicalUnits.map((u) => [
                  <input
                    key="chk"
                    type="checkbox"
                    aria-label={t(locale, "h16.selectItem", { code: u.code })}
                    checked={selectedItemIds.includes(String(u.id))}
                    onChange={() => toggleItem(String(u.id))}
                  />,
                  <Link key="cd" className="code" href={`/wh/samples/${encodeURIComponent(u.code)}`}>{u.code}</Link>,
                  u.components?.length > 0
                    ? u.components.map((c: Row) => `${c.code} (${identifyLabel(locale, "component", c.component_role)})`).join(" / ")
                    : t(locale, "h16.single"),
                  <div key="st" className="cell-stack">
                    <Tag tone={u.identity_state === "identified" ? "green" : u.identity_state === "mismatch" ? "red" : "yellow"}>
                      {identifyLabel(locale, "identity", u.identity_state)} · {identifyLabel(locale, "assignment", u.commission_state)}
                    </Tag>
                    {u.order_public_no && <small className="code">{u.order_public_no} #{u.expected_position}</small>}
                  </div>,
                  u.label_readback_verified_at ? (
                    <Tag key="rb" tone="green">{t(locale, "h16.verified")}</Tag>
                  ) : u.label_readback_required ? (
                    <Tag key="rb" tone="red">{t(locale, "h16.scanRequired")}</Tag>
                  ) : (
                    <Tag key="rb" tone="gray">{t(locale, "h16.scanNotRequired")}</Tag>
                  ),
                ])}
                empty={t(locale, "h16.noItems")}
              />
            </Panel>
          </div>

          <div style={{ display: "grid", gap: 16 }}>
            <Panel
              id="h16-identification"
              title={t(locale, "h16.identifyAndScan")}
              subtitle={t(locale, "h16.selection", { count: selectedItemIds.length })}
            >
              {canWrite && parcel.org_id && parcel.state !== "quarantined" ? (
                <>
                  <Form
                    idempotent
                    disabled={blocked}
                    formatError={error => receiptError(locale, error)}
                    label={t(locale, "h16.apply")}
                    run={async (f, key) => {
                      setStatus(undefined);
                      if (selectedItemIds.length === 0) {
                        throw new IdentifyInputError("h16.chooseItems");
                      }
                      const mode = text(f, "mode") || "same_scope_batch";
                      const orderLineId = text(f, "order_line_id");
                      const serviceGroupId = text(f, "service_group_id");
                      const note = text(f, "note").trim();
                      const observed = Object.fromEntries(["sku_code", "color", "size"].flatMap(key => {
                        const value = text(f, key).trim();
                        return value ? [[key, value]] : [];
                      }));
                      const routing = mode === "wrong_item_exception" || mode === "uncommissioned_extra";
                      const line = orderLineChoices.find(row => row.id === orderLineId);
                      const group = serviceGroups.find(row => row.id === serviceGroupId);
                      if (routing && note.length < 4) {
                        throw new IdentifyInputError("error.RECEIVING_EXCEPTION_NOTE_REQUIRED");
                      }
                      if (routing && ((orderLineId && !line) || (serviceGroupId && !group) ||
                        (line && group && group.converted_order_id !== line.orderId))) {
                        throw new IdentifyInputError("error.RECEIVING_EXCEPTION_SCOPE_MISMATCH");
                      }
                      const orderId = line?.orderId ?? group?.converted_order_id;
                      const mediaIds = await batchPhotos.collect(f, key, "label_photo");
                      const res = (await request(`/staff/packages/${parcel.id}/identify`, "POST", {
                        revision: parcel.revision,
                        mode,
                        item_ids: selectedItemIds,
                        ...(routing && orderId ? { order_id: orderId } : {}),
                        ...(orderLineId ? { order_line_id: orderLineId } : {}),
                        ...(serviceGroupId ? { service_group_id: serviceGroupId } : {}),
                        ...(Object.keys(observed).length ? { observed_attributes: observed } : {}),
                        ...(note ? { note } : {}),
                        ...(mediaIds.length > 0 ? { evidence_media_ids: mediaIds } : {}),
                        require_label_readback: true,
                        auto_create_print_job: mode === "same_scope_batch" || mode === "single_item",
                      }, key)) as Row;
                      if (res.mode !== mode || !res.batch_id) throw new IdentifyInputError("h16.exceptionUnconfirmed");
                      setBatchVersion(v => v + 1);
                      if (res.print_job?.job?.id) {
                        setPrintJobId(String(res.print_job.job.id));
                      }
                      setSelectedItemIds([]);
                      setStatus({
                        key: res.mode === "uncommissioned_extra" ? "h16.extraResult"
                          : res.mode === "wrong_item_exception" ? "h16.holdResult" : "h16.identifiedResult",
                        params: {
                          units: res.physical_unit_count, components: res.component_count, billable: res.billing_unit_count,
                        },
                        job: res.print_job?.job?.job_no,
                      });
                      reload();
                    }}
                  >
                    <input type="hidden" name="revision" value={parcel.revision} />
                    <input type="hidden" name="item_ids" value={selectedItemIds.join(",")} />
                    <label>
                      {t(locale, "h16.mode")}
                      <select name="mode" value={batchMode} onChange={event => setBatchMode(event.target.value)}>
                        <option value="same_scope_batch">{t(locale, "h16.batch")}</option>
                        <option value="uncommissioned_extra">{t(locale, "h16.overage")}</option>
                        <option value="wrong_item_exception">{t(locale, "h16.hold")}</option>
                      </select>
                    </label>
                    {batchMode !== "same_scope_batch" && <p className="notice">
                      {batchMode === "wrong_item_exception" && <>{t(locale, "h16.exceptionWrongOrder")}{" "}</>}
                      {t(locale, parcel.org_id ? "h16.exceptionPublishedOnly" : "h16.exceptionInternal")}
                    </p>}
                    <Select
                      name="order_line_id"
                      label={t(locale, "h16.targetLine")}
                      choices={orderLineChoices}
                      required={false}
                    />
                    {orderLineChoices.some(choice => choice.lines.length > 1) && <details className="small">
                      <summary>{t(locale, "h16.variants")}</summary>
                      {orderLineChoices.filter(choice => choice.lines.length > 1).map(choice => <div key={choice.id}>
                        <strong>{choice.label}</strong>
                        <ul>
                          {choice.lines.map(line => <li key={line.expected_line_id}>
                            {[line.sku_code, line.color_declared, line.size_label, line.supplier_alias, line.purchase_order_ref]
                              .filter(Boolean).join(" · ")}{" × "}{line.expected_qty}
                          </li>)}
                        </ul>
                      </div>)}
                    </details>}
                    <Select
                      name="service_group_id"
                      label={t(locale, "h16.linkGroup")}
                      choices={serviceGroups.map((g) => ({
                        id: String(g.id),
                        label: `${g.group_short_code ?? g.id.slice(0, 6)} · ${g.group_label}`,
                      }))}
                      required={false}
                    />
                    <Field key={batchVersion} name="note" required={batchMode !== "same_scope_batch"}
                      label={t(locale, batchMode === "same_scope_batch" ? "h16.note" : "h16.describe")} />
                    <fieldset className="fields">
                      <legend>{t(locale, "h16.observed")}</legend>
                      <Field name="sku_code" label={t(locale, "h16.sku")} required={false} />
                      <Field name="color" label={t(locale, "h16.color")} required={false} />
                      <Field name="size" label={t(locale, "h16.size")} required={false} />
                    </fieldset>
                    <label>
                      {t(locale, "h16.photo")}
                      <FileInput key={batchVersion} name="label_photo" accept="image/jpeg,image/png,image/webp" />
                    </label>
                    {batchPhotos.progress && <p role="status">{t(locale, "h16.exceptionUploading", batchPhotos.progress)}</p>}
                  </Form>

                  <hr className="sep" id="h16-readback" />

                  <Form
                    idempotent
                    disabled={blocked}
                    submitDisabled={staleJob}
                    formatError={error => receiptError(locale, error)}
                    label={t(locale, "h16.verify")}
                    run={async (f, key) => {
                      setStatus(undefined);
                      const rawScanned = text(f, "scanned_codes")
                        .split(/[\s,，;；]+/)
                        .map((s) => s.trim().toUpperCase())
                        .filter(Boolean);
                      if (rawScanned.length === 0) {
                        throw new IdentifyInputError("h16.emptyScan");
                      }
                      const chosenJobId = text(f, "print_job_id");
                      if (staleJob || chosenJobId !== printJobId) throw new IdentifyInputError("h16.exceptionStaleJob");
                      const result = await request("/staff/receiving/readback", "POST", {
                        package_id: parcel.id,
                        ...(chosenJobId ? { print_job_id: chosenJobId } : {}),
                        scanned_codes: rawScanned,
                      }, key);
                      if (!(result.verified === true && result.package_id === parcel.id) &&
                        !(chosenJobId && result.job?.id === chosenJobId)) {
                        throw new IdentifyInputError("h16.exceptionUnconfirmed");
                      }
                      setScanVersion(v => v + 1);
                      setStatus({ key: "h16.scanDone" });
                      reload();
                    }}
                  >
                    <label>
                      {t(locale, "h16.printJob")}
                      <select
                        name="print_job_id"
                        value={printJobId}
                        onChange={(e) => setPrintJobId(e.target.value)}
                      >
                        <option value="">{t(locale, "h16.noJob")}</option>
                        {staleJob && <option value={printJobId} disabled>{t(locale, "h16.exceptionStaleJob")}</option>}
                        {[...historicalJobs].map(([id, row]) => (
                          <option key={id} value={id}>{row.active_print_job_no ?? t(locale, "h16.printJob")} · {row.code}</option>
                        ))}
                        {printJobs.map((pj) => (
                          <option key={pj.id} value={String(pj.id)}>
                            {pj.job_no} · {identifyLabel(locale, "print", pj.status)} · {t(locale, "h16.verifiedCount", {
                              verified: pj.verified_items, total: pj.total_items,
                            })}
                          </option>
                        ))}
                      </select>
                    </label>
                    {staleJob && <ErrorBlock error={t(locale, "h16.exceptionStaleJob")} />}
                    <Field
                      key={scanVersion}
                      name="scanned_codes"
                      label={t(locale, "h16.scanHint")}
                    />
                  </Form>
                </>
              ) : (
                <p className="notice">
                  {t(locale, parcel.state === "unmatched" ? "h16.verifyOwner" : "h16.readOnly")}
                </p>
              )}
            </Panel>

            <Panel title={t(locale, "h16.exceptions", { count: exceptions.length })}>
              {canWrite && <>
                {parcel.org_id && parcel.state !== "quarantined" &&
                  <p className="small"><a href="#h16-identification">{t(locale, "h16.exceptionRouting")}</a></p>}
                <ReceivingExceptionForm
                  parcel={parcel} items={items} lines={orderLineChoices} orders={allOrders}
                  groups={serviceGroups} printJobs={printJobs} blocked={blocked} reload={reload}
                  onStart={() => setStatus(undefined)}
                  onSaved={created => {
                    setStatus(created.ticket_no
                      ? { key: "h16.reported", params: { ticket: created.ticket_no } }
                      : { key: "h16.reportNoTicket" });
                    reload();
                  }}
                />
              </>}
              <ReceivingExceptionHistory
                parcel={parcel} items={items} orders={allOrders} exceptions={exceptions} blocked={blocked} reload={reload}
                canReview={canWrite} onStart={() => setStatus(undefined)}
                canPrint={actor.roles.some(role => ["receiver","warehouse_admin","super_admin"].includes(role))}
                onRecoveryJob={jobId=>{setPrintJobId(jobId);setScanVersion(v=>v+1);reload();}}
                onSaved={() => { setStatus({ key: "h16.resolved" }); reload(); }}
              />
            </Panel>
          </div>
        </div>
        <WarehouseSamplingSection packageId={String(parcel.id)} actor={actor} receiptReadVersion={loadedVersion} />
      </fieldset>
    </>
  );
}

type ReceivingLine = { id: string; orderId: string; label: string };

// Form fingerprints the selected files and fields. Retry with the same evidence IDs and
// request key if an upload or the final response is interrupted; discard them on a new draft.
function useReceivingPhotos() {
  const attempt = useRef<{ key: string; ids: string[] } | null>(null);
  const mounted = useRef(false);
  const [progress, setProgress] = useState<{ current: number; total: number }>();
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function collect(form: FormData, key: string | undefined, field: string) {
    if (!key || !mounted.current) throw new IdentifyInputError("h16.changed");
    const files = form.getAll(field).filter((v): v is File => v instanceof File && (!!v.name || v.size > 0));
    if (files.length > 12 || files.some(file =>
      !file.size || !["image/jpeg", "image/png", "image/webp", "image/heic"].includes(file.type))) {
      throw new IdentifyInputError("h16.exceptionPhotosInvalid");
    }
    if (attempt.current?.key !== key) attempt.current = { key, ids: [] };
    const { ids } = attempt.current;
    try {
      for (const file of files.slice(ids.length)) {
        setProgress({ current: ids.length + 1, total: files.length });
        const id = await upload(file, "label_photo");
        if (!mounted.current || !id) throw new IdentifyInputError("h16.uploadFailed");
        ids.push(id);
      }
      return ids;
    } catch (error) {
      if (error instanceof RequestError && error.status !== undefined) throw error;
      throw new IdentifyInputError("h16.exceptionRetryUpload");
    } finally {
      if (mounted.current) setProgress(undefined);
    }
  }

  return { collect, progress };
}

function receiptError(locale: EnabledLocale, error: unknown) {
  if (error instanceof RequestError) {
    if (error.status === undefined || error.status >= 500) return t(locale, "h16.exceptionUnconfirmed");
    if (["EVIDENCE_REQUIRED", "EVIDENCE_MISMATCH", "MEDIA_NOT_READY", "FILE_INVALID"].includes(error.code ?? "")) {
      return t(locale, "h16.exceptionMedia");
    }
  }
  return identifyError(locale, error);
}

function exceptionScopes(type: string, empty: boolean, owned: boolean): string[] {
  switch (type) {
    case "damaged_outer": return ["parcel_level"];
    case "shortage_confirmed": return ["sku_level", "parcel_level"];
    case "damaged_item": return ["item_level"];
    case "mislabelled_item": return [empty ? "parcel_level" : "item_level"];
    case "missing_component": return empty ? (owned ? [] : ["parcel_level"]) : ["item_level"];
    default: return [];
  }
}

function ReceivingExceptionForm({ parcel, items, lines, orders, groups, printJobs, blocked, reload, onStart, onSaved }: {
  parcel: Row; items: Row[]; lines: ReceivingLine[]; orders: Row[]; groups: Row[]; printJobs: Row[];
  blocked: boolean; reload: () => void; onStart: () => void; onSaved: (record: Row) => void;
}) {
  const { locale } = useLocale();
  const [kind, setKind] = useState("shortage_confirmed");
  const [scope, setScope] = useState("sku_level");
  const [target, setTarget] = useState("");
  const [version, setVersion] = useState(0);
  const photos = useReceivingPhotos();
  const scopes = exceptionScopes(kind, items.length === 0, !!parcel.org_id);
  const itemLevel = scope === "item_level";
  const sku = scope === "sku_level";
  const missing = kind === "missing_component";
  const mislabel = kind === "mislabelled_item" && itemLevel;
  const byId = new Map(items.map(row => [row.id, row]));
  const candidates = items.filter(item => item.package_id === parcel.id &&
    ["received", "stored"].includes(item.custody_state) && (!missing || !item.parent_item_id));
  const item = itemLevel ? candidates.find(row => row.id === target) : undefined;
  const main = item?.parent_item_id ? byId.get(item.parent_item_id) : item;
  const group = main?.service_group_id ? groups.find(row => row.id === main.service_group_id) : undefined;
  const ownerOrder = main?.order_id ?? group?.converted_order_id;
  const linked = main?.order_line_id;
  const lineChoices = ownerOrder ? lines.filter(line => line.orderId === ownerOrder) : lines;
  const activeLabel = mislabel ? item?.active_print_job_item_id : undefined;
  const jobNo = item?.active_print_job_no ?? printJobs.find(job => job.id === item?.active_print_job_id)?.job_no;
  const labelBlocked = !!activeLabel && !["device_printed", "awaiting_readback", "readback_verified"].includes(item?.active_print_item_status);
  const incomplete = sku && (parcel.unpack_status !== "contents_mapped" || items.some(row =>
    !row.parent_item_id && row.identity_state === "pending" && row.commission_state === "uncommissioned"));
  const stale = !scopes.includes(scope) || !!target && (!item || !main);
  const unavailable = blocked || stale || incomplete || labelBlocked || (itemLevel && !item) || (sku && !lineChoices.length);
  const resetTarget = (nextScope: string) => {
    setTarget("");
    setScope(nextScope);
    setVersion(v => v + 1);
  };

  return (
    <Form
      idempotent
      label={t(locale, "h16.report")}
      disabled={blocked}
      submitDisabled={unavailable}
      clearErrorKey={version}
      formatError={error => receiptError(locale, error)}
      secondaryActions={<button type="button" className="button sm" onClick={reload}>{t(locale, "unpack.reload")}</button>}
      run={async (f, key) => {
        onStart();
        const note = text(f, "exc_note");
        if (note.length < 4) throw new IdentifyInputError("error.RECEIVING_EXCEPTION_NOTE_REQUIRED");
        if (unavailable || (itemLevel && (!item || item.id !== text(f, "item_id")))) {
          throw new IdentifyInputError("error.RECEIVING_EXCEPTION_TARGET_REQUIRED");
        }
        if (mislabel && (text(f, "print_job_item_id") !== (activeLabel ?? "") || !f.has("confirm_label"))) {
          throw new IdentifyInputError("error.RECEIVING_LABEL_TARGET_MISMATCH");
        }
        const lineId = linked ?? text(f, "order_line_id");
        const line = lineChoices.find(row => row.id === lineId);
        if ((sku && !line) || (lineId && !linked && !line)) {
          throw new IdentifyInputError("error.RECEIVING_EXCEPTION_SCOPE_MISMATCH");
        }
        const orderId = ownerOrder ?? line?.orderId ?? text(f, "order_id");
        const expected = text(f, "expected_qty");
        const actual = text(f, "actual_qty");
        if ((expected || actual) && (!expected || !actual || !Number.isSafeInteger(Number(expected)) ||
          !Number.isSafeInteger(Number(actual)) || Number(actual) < 0 || Number(expected) <= Number(actual))) {
          throw new IdentifyInputError("h16.exceptionQuantity");
        }
        const evidence = await photos.collect(f, key, "exception_photo");
        const created = (await request(`/staff/receiving/packages/${parcel.id}/exceptions`, "POST", {
          revision: parcel.revision, exception_type: kind, scope_level: scope, note,
          ...(item ? { item_id: item.id } : {}),
          ...(activeLabel ? { print_job_item_id: activeLabel } : {}),
          ...(orderId ? { order_id: orderId } : {}),
          ...(lineId ? { order_line_id: lineId } : {}),
          ...(main?.service_group_id ? { service_group_id: main.service_group_id } : {}),
          ...(expected && actual ? { expected_qty: Number(expected), actual_qty: Number(actual) } : {}),
          ...(evidence.length ? { evidence_media_ids: evidence } : {}),
        }, key)) as Row;
        if (!created.id || created.package_id !== parcel.id || created.exception_type !== kind ||
          created.scope_level !== scope || (item && created.item_id !== item.id)) {
          throw new IdentifyInputError("h16.exceptionUnconfirmed");
        }
        resetTarget(scope);
        onSaved(created);
      }}
    >
      <input type="hidden" name="revision" value={parcel.revision} />
      <div className="fields two">
        <label>
          {t(locale, "h16.exceptionType")}
          <select name="exception_type" value={kind} onChange={event => {
            const next = event.target.value;
            setKind(next);
            resetTarget(exceptionScopes(next, !items.length, !!parcel.org_id)[0] ?? "");
          }}>
            {["shortage_confirmed", "damaged_outer", "damaged_item", "missing_component", "mislabelled_item"].map(type =>
              <option key={type} value={type}>{identifyLabel(locale, "exception", type)}</option>)}
          </select>
        </label>
        <label>
          {t(locale, "h16.scope")}
          <select name="scope_level" value={scopes.includes(scope) ? scope : ""} required
            onChange={event => resetTarget(event.target.value)}>
            {!scopes.includes(scope) && <option value="">{t(locale, "h16.select")}</option>}
            {scopes.map(value => <option key={value} value={value}>{identifyLabel(locale, "scope", value)}</option>)}
          </select>
        </label>
      </div>
      {!scopes.length&&<p role="status">{t(locale,"h16.exceptionNeedsMainUnit")}</p>}
      {stale && <ErrorBlock error={t(locale, "h16.changed")} />}
      {itemLevel && <label>
        {t(locale, missing ? "h16.exceptionParent" : "h16.exceptionTarget")}
        <select name="item_id" required value={item?.id ?? ""} onChange={event => {
          setTarget(event.target.value);
          setVersion(v => v + 1);
        }}>
          <option value="">{t(locale, "h16.select")}</option>
          {candidates.map(row => <option key={row.id} value={row.id}>
            {row.code} · {row.parent_item_id
              ? `${identifyLabel(locale, "component", row.component_role)} · ${t(locale, "h16.partOf", {
                code: byId.get(row.parent_item_id)?.code ?? "—",
              })}`
              : t(locale, "h16.mainUnit")}
          </option>)}
        </select>
      </label>}
      {itemLevel && !candidates.length && <Empty>{t(locale, "h16.exceptionNoItems")}</Empty>}
      {scope === "parcel_level" && (missing || kind === "mislabelled_item") &&
        <p className="notice">{t(locale, "h16.exceptionParcelOnly")}</p>}
      {mislabel && item && <fieldset key={activeLabel ?? item.id} className="fields">
        <legend>{t(locale, "h16.readback")}</legend>
        {labelBlocked ? <ErrorBlock error={t(locale, "error.RECEIVING_LABEL_TARGET_MISMATCH")} /> : <>
          {activeLabel ? <Select name="print_job_item_id" label={t(locale, "h16.exceptionLabel")}
            choices={[{ id: activeLabel, label: [
              item.code, jobNo, item.active_label_serial && `…${String(item.active_label_serial).slice(-6)}`,
              identifyLabel(locale, "print", item.active_print_item_status),
            ].filter(Boolean).join(" · ") }]} /> : <p className="notice">{t(locale, "h16.exceptionNoLabel")}</p>}
          <label className="check">
            <input type="checkbox" name="confirm_label" required />
            {t(locale, activeLabel ? "h16.exceptionVoid" : "h16.exceptionRescan", { code: item.code })}
          </label>
        </>}
      </fieldset>}
      <fieldset key={version} style={{ display: "contents" }}>
        {sku && (!lineChoices.length ? <Empty>{t(locale, "h16.exceptionNoLines")}</Empty>
          : incomplete && <p className="notice">{t(locale, "h16.shortageHint")}</p>)}
        {linked || main?.service_group_id ? (
          <p className="code">{main?.order_public_no ?? group?.order_public_no} {main?.expected_position ? `#${main.expected_position}` : ""}
            {" "}{main?.group_label ?? group?.group_label}</p>
        ) : (sku || item) && lineChoices.length > 0 ? (
          <Select name="order_line_id" label={t(locale, sku ? "h16.exceptionOrderLine" : "h16.linkLine")}
            choices={lineChoices} required={sku} />
        ) : scope === "parcel_level" && orders.length > 0 && (
          <Select name="order_id" label={t(locale, "h16.exceptionOrder")} required={false}
            choices={orders.map(order => ({ id: order.id, label: order.public_no }))} />
        )}
        {kind === "shortage_confirmed" && <div className="fields two">
          <Field name="expected_qty" label={t(locale, "h16.expected")} type="number" min={1} required={false} />
          <Field name="actual_qty" label={t(locale, "h16.actual")} type="number" min={0} required={false} />
        </div>}
        <p className="small muted">{t(locale, parcel.org_id ? "h16.exceptionPublishedOnly" : "h16.exceptionInternal")}</p>
        <label>{t(locale, "h16.describe")}<textarea name="exc_note" rows={3} minLength={4} maxLength={1000} required /></label>
        <label>{t(locale, "h16.exceptionCamera")}<FileInput name="exception_photo" capture="environment" /></label>
        <label>{t(locale, "h16.exceptionPhotos")}<FileInput name="exception_photo" multiple /></label>
      </fieldset>
      {photos.progress && <p role="status">{t(locale, "h16.exceptionUploading", photos.progress)}</p>}
    </Form>
  );
}

function ReceivingExceptionHistory({ parcel, items, orders, exceptions, canReview, canPrint, blocked, reload, onStart, onSaved, onRecoveryJob }: {
  parcel: Row; items: Row[]; orders: Row[]; exceptions: Row[];
  canReview: boolean; canPrint: boolean; blocked: boolean; reload: () => void; onStart: () => void; onSaved: () => void;
  onRecoveryJob:(jobId:string)=>void;
}) {
  const { locale } = useLocale();
  const [reviewId, setReviewId] = useState("");
  const [printReview,setPrintReview]=useState("");
  const validRecovery=(row:Row|undefined,ex:Row)=>!!row?.active_print_job_id&&row.active_print_recovery_qr===true&&
    !["failed","quarantined","voided"].includes(row.active_print_item_status) &&
    Date.parse(row.active_print_created_at)>Date.parse(ex.created_at);
  const byId = new Map(items.map(row => [row.id, row]));
  const needsOwnership = (ex: Row) => !parcel.org_id || parcel.state==="quarantined" || ex.status === "quarantined" || ex.exception_type === "unmatched_parcel";
  const needsScan = (ex: Row) => {
    if (ex.exception_type !== "mislabelled_item" || !ex.item_id) return false;
    const target = byId.get(ex.item_id);
    return !validRecovery(target,ex) || !target?.label_readback_verified_at || target.active_print_item_status !== "readback_verified" ||
      !target.active_print_job_id || target.label_readback_job_id !== target.active_print_job_id;
  };
  const review = exceptions.find(ex => ex.id === reviewId && ex.status !== "resolved" &&
    !needsOwnership(ex) && !needsScan(ex));
  const needsRelease = review?.can_resolve_order_block === true;
  const affected:Row[]=review?.affected_physical_units ?? [];
  const orderNo = review?.order_public_no ?? orders.find(row => row.id === review?.order_id)?.public_no;

  return <>
    <Table
      headers={[
        t(locale, "h16.exceptionType"), t(locale, "h16.scope"), t(locale, "h16.status"),
        t(locale, "h16.ticket"), t(locale, "h16.summary"), t(locale, "h16.actions"),
      ]}
      rows={exceptions.map(ex => {
        const target = byId.get(ex.item_id);
        const job = validRecovery(target,ex)?{job:target!.active_print_job_id,code:target!.active_print_job_no}:undefined;
        return [
          identifyLabel(locale, "exception", ex.exception_type),
          <div key="scope" className="cell-stack">
            {identifyLabel(locale, "scope", ex.scope_level)}
            {ex.item_id && <span className="code">{target?.code ?? t(locale, "h16.unknown")}</span>}
          </div>,
          <Tag key="st" tone={ex.status === "resolved" ? "green" : "red"}>{identifyLabel(locale, "case", ex.status)}</Tag>,
          <span key="tk" className="code">{ex.ticket_no ?? "—"}</span>,
          <div key={ex.id} className="cell-stack">
            <span style={{ whiteSpace: "pre-wrap" }}>{ex.observed_summary}</span>
            {(ex.expected_qty != null || ex.actual_qty != null) && <small>{t(locale, "h16.exceptionCount", {
              expected: ex.expected_qty ?? "—", actual: ex.actual_qty ?? "—",
            })}</small>}
            {!!ex.evidence_media_ids?.length && <MediaButton ids={ex.evidence_media_ids} />}
            {ex.resolution_note && <small style={{ whiteSpace: "pre-wrap" }}>
              {t(locale, "h16.exceptionOutcome")}: {ex.resolution_note}
            </small>}
          </div>,
          ex.status === "resolved" ? "—" : needsOwnership(ex) ? (
            <Link key="owner" href={`/wh/packages/${encodeURIComponent(parcel.code)}`}>{t(locale, "h16.exceptionCheckParcel")}</Link>
          ) : needsScan(ex) ? (
            <div key="rescan" className="cell-stack">
              <span>{t(locale, "h16.exceptionQr")}</span>
              {target && job && <>
                <a className="button sm" href={`/api/v1/staff/labels/${job.job}/file`} target="_blank" rel="noreferrer">
                  {t(locale,"h16.exceptionDownloadReplacement")} · <bdi translate="no">{job.code}</bdi>
                </a>
                <button type="button" className="button sm" disabled={blocked}
                  onClick={()=>onRecoveryJob(job.job)}>{t(locale,"h16.exceptionSelectReplacement")}</button>
              </>}
              {canPrint && target && !job && <>
                <button type="button" className="button sm" aria-expanded={printReview===ex.id} disabled={blocked}
                  onClick={()=>setPrintReview(current=>current===ex.id?"":ex.id)}>{t(locale,"h16.exceptionMakeReplacement")}</button>
                {printReview===ex.id && <Form idempotent disabled={blocked} label={t(locale,"h16.exceptionGenerateReplacement")}
                  formatError={err=>receiptError(locale,err)} run={async(f,key)=>{
                    const reason=text(f,"reprint_reason").trim();
                    if(reason.length<4)throw new IdentifyInputError("error.RECEIVING_EXCEPTION_NOTE_REQUIRED");
                    const issued=await request("/staff/print-jobs","POST",{
                      label_type:"item",target_ids:[target.id],copies:1,reprint_reason:reason,print_mode:"browser_pdf",
                    },key);
                    if(!issued.job?.id||!issued.job.pdf_url||issued.items?.length!==1||issued.items[0]?.target_id!==target.id||
                      issued.items[0]?.rendered_fields?.qr_payload!==issued.items[0]?.label_serial) {
                      throw new IdentifyInputError("h16.exceptionUnconfirmed");
                    }
                    setPrintReview("");
                    onRecoveryJob(issued.job.id);
                  }}>
                    <label>{t(locale,"h16.exceptionPrintReason")}<textarea name="reprint_reason" minLength={4} maxLength={500} required /></label>
                </Form>}
              </>}
              {canReview && parcel.state !== "quarantined" && <a href="#h16-readback">{t(locale, "h16.exceptionReadback")}</a>}
              <button type="button" className="button sm" onClick={reload}>{t(locale, "unpack.reload")}</button>
            </div>
          ) : canReview ? (
            <button type="button" key={ex.id} className="button sm" aria-expanded={reviewId === ex.id}
              onClick={() => setReviewId(reviewId === ex.id ? "" : ex.id)}>
              {t(locale, reviewId === ex.id ? "h16.exceptionCancel" : "h16.exceptionReview")}
            </button>
          ) : "—",
        ];
      })}
      empty={t(locale, "h16.noExceptions")}
    />
    {canReview && review && <Form
      key={review.id}
      idempotent
      disabled={blocked}
      formatError={error => receiptError(locale, error)}
      label={t(locale, "h16.resolve")}
      secondaryActions={<button type="button" className="button sm" onClick={() => setReviewId("")}>
        {t(locale, "h16.exceptionCancel")}
      </button>}
      run={async (f, key) => {
        onStart();
        const note = text(f, "resolution_note");
        if (note.length < 4) throw new IdentifyInputError("error.RECEIVING_EXCEPTION_NOTE_REQUIRED");
        if (!f.has("confirm_resolution")) throw new IdentifyInputError("error.RECEIVING_EXCEPTION_REVIEW_REQUIRED");
        const release = needsRelease && f.get("resolve_order_blocks") === "on";
        if (needsRelease && !release) throw new IdentifyInputError("error.RECEIVING_EXCEPTION_BLOCK_CONFIRMATION_REQUIRED");
        const result = await request(`/staff/receiving/exceptions/${review.id}/resolve`, "POST", {
          note, resolve_order_blocks: release,
        }, key);
        if (result.id !== review.id || result.status !== "resolved" || result.resolution_note !== note) {
          throw new IdentifyInputError("h16.exceptionUnconfirmed");
        }
        setReviewId("");
        onSaved();
      }}
    >
      <strong>{review.ticket_no} · {identifyLabel(locale, "exception", review.exception_type)} {byId.get(review.item_id)?.code}</strong>
      {affected.length>0&&<div className="notice">
        <strong>{t(locale,"h16.exceptionAffectedUnits")}</strong>
        <ul>{affected.map(row=><li key={row.id}><bdi translate="no">{row.code}</bdi></li>)}</ul>
      </div>}
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{review.observed_summary}</p>
      <label>{t(locale, "h16.exceptionDecision")}
        <textarea name="resolution_note" autoFocus rows={3} minLength={4} maxLength={1000} required />
      </label>
      {needsRelease && <>
        <p className="notice">{t(locale, "h16.exceptionReleaseHint")}</p>
        <label className="check">
          <input type="checkbox" name="resolve_order_blocks" required />
          {t(locale, "h16.exceptionRelease", { order: orderNo ?? t(locale, "h16.unknown") })}
        </label>
      </>}
      <label className="check">
        <input type="checkbox" name="confirm_resolution" required />
        {t(locale, "h16.exceptionClose")}
      </label>
    </Form>}
  </>;
}
