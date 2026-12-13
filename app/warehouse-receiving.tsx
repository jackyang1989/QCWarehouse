"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { useCallback, useEffect, useState, type ReactNode } from "react";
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

const STATE_LABEL_ZH: Record<string, string> = {
  checked_in: "已实收",
  unmatched: "无主隔离待认领",
  quarantined: "已隔离",
  pending: "待拆包",
  in_progress: "拆包进行中",
  contents_mapped: "已拆包建档",
  received: "在库待核身",
  stored: "在库",
  identified: "已核身",
  mismatch: "实物不符",
  uncommissioned: "已归属待委托",
  assigned_to_order: "已绑定委托",
  extra_overage: "多收未委托",
  wrong_item_hold: "错货暂扣",
  unmatched_isolated: "无主隔离",
  open: "待处理",
  waiting_customer: "待客户确认",
  resolved: "已解决",
};

function labelZh(s?: string | null): string {
  if (!s) return "—";
  return STATE_LABEL_ZH[s] ?? s;
}

export function WarehouseReceivingWorkbench({ actor }: { actor: Actor }) {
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
  if (!wb) return <p role="status">正在加载连续收货工作台…</p>;

  const carrierChoices = ((carriers.data as Row | undefined)?.carriers ?? []).map((c: Row) => ({
    id: String(c.code),
    label: String(c.labels?.["zh-CN"] ?? c.labels?.en ?? c.code),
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
          <p className="eyebrow">PAGE-H15 / CONTINUOUS RECEIVING DESK</p>
          <h1>连续收货与外箱查验工作台</h1>
          <p className="muted">
            连续扫运单→匹配预报/服务组→外箱四态查验与物流称重（不冒充收费质检称重）→未知包裹强制隔离→自动打印内部包裹签。
          </p>
        </div>
        <div className="head-actions">
          <Link className="button" href="/wh/identify">
            前往拆包核身工作台 (H16)
          </Link>
          <Link className="button" href="/wh/scan">
            全局扫码查询
          </Link>
        </div>
      </div>

      {!canWrite && (
        <StatusBanner tone="warning" title="只读监督模式">
          当前账号仅限查看收货队列与异常记录；连续扫码建包、外箱拍照与入库确认仅限收货员（receiver）或仓库主管（warehouse_admin）操作。
        </StatusBanner>
      )}

      <Panel
        title="1. 连续扫码会话状态"
        subtitle={
          activeSession
            ? `会话运行中 · 仓库 ${activeSession.warehouse_code ?? "默认仓"} · 开启于 ${stamp(activeSession.started_at)}`
            : "尚未开启连续扫码会话"
        }
      >
        <div className="stats" style={{ marginBottom: 12 }}>
          <div className="stat">
            <span className="label">累计扫码</span>
            <strong className="value">{activeSession?.scanned_count ?? 0}</strong>
            <small className="detail">含重复与拦截审计</small>
          </div>
          <div className="stat">
            <span className="label">实收建包</span>
            <strong className="value">{activeSession?.checked_in_count ?? 0}</strong>
            <small className="detail">唯一物理包裹码</small>
          </div>
          <div className="stat">
            <span className="label">无主隔离</span>
            <strong className="value">{activeSession?.unmatched_count ?? 0}</strong>
            <small className="detail">禁止自动归属客户</small>
          </div>
          <div className="stat">
            <span className="label">重复扫拦截</span>
            <strong className="value">{activeSession?.duplicate_blocked_count ?? 0}</strong>
            <small className="detail">防重扫/并发建包</small>
          </div>
        </div>
        {canWrite && (
          <div className="actions flexwrap" style={{ gap: 10 }}>
            <label>
              收货仓库
              <select value={selectedWhId} onChange={(e) => setSelectedWhId(e.target.value)}>
                {warehouses.map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {w.warehouse_code} · {w.name_zh}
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
                开启连续收货会话
              </Action>
            ) : (
              <Action
                run={async () => {
                  await request(`/staff/receiving/sessions/${activeSession.id}/close`, "POST", {});
                  reload();
                }}
              >
                结束当前会话
              </Action>
            )}
          </div>
        )}
      </Panel>

      {canWrite && (
        <Panel title="2. 连续扫描运单 / 包裹 / 实物条码" subtitle="严禁 TEST-* 测试条码进入正式收货流；无效条码自动清空前序上下文。">
          <Form
            inline
            label="连续扫码定位"
            run={async () => {
              const codeToScan = scanInput.trim();
              if (!codeToScan) throw new Error("请扫入或输入运单号 / 包裹码 / 实物码。");
              setScanError("");
              setCheckInMsg("");
              try {
                const sessId = await ensureSessionId();
                const res = (await request(`/staff/receiving/sessions/${sessId}/scan`, "POST", {
                  raw_code: codeToScan,
                })) as Row;
                if (res.clear_previous_context) {
                  setScanResult(null);
                  setScanError(String(res.message ?? "无效条码，已自动清空前序上下文。"));
                } else {
                  setScanResult(res);
                }
                setScanInput("");
                reload();
              } catch (err) {
                setScanResult(null);
                setScanError(err instanceof Error ? err.message : "扫码校验失败");
              }
            }}
          >
            <label>
              扫码枪输入区（支持回车自动提交）
              <input
                name="raw_code"
                value={scanInput}
                onChange={(e) => setScanInput(e.target.value)}
                placeholder="扫入卖家运单号 / P... 包裹码 / S... 实物码"
                autoComplete="off"
              />
            </label>
          </Form>

          {scanError && (
            <StatusBanner tone="error" title="扫码已拦截并清空上下文">
              {scanError}
            </StatusBanner>
          )}

          {scanResult?.duplicate_detected && scanResult.package && (
            <StatusBanner tone="warning" title="重复运单扫描预警 — 已阻止重复建包">
              运单 <span className="code">{scanResult.tracking_no}</span> 已实收入仓（包裹{" "}
              <Link className="code" href={`/wh/identify?package=${scanResult.package.id}`}>
                {scanResult.package.code}
              </Link>
              ，已登记 {scanResult.package.received_quantity} 件）。
            </StatusBanner>
          )}

          {scanResult && scanResult.detected_kind === "package" && scanResult.package && (
            <StatusBanner tone="info" title="已识别物理包裹编码">
              包裹 <Link className="code" href={`/wh/packages/${encodeURIComponent(scanResult.package.code)}`}>{scanResult.package.code}</Link>
              （状态：{labelZh(scanResult.package.state)} / 拆包：{labelZh(scanResult.package.unpack_status)} / 已登记 {scanResult.package.received_quantity ?? 0} 件）
              {" · "}
              <Link className="button sm primary" href={`/wh/identify?package=${scanResult.package.id}`}>
                打开拆包核身 (H16)
              </Link>
            </StatusBanner>
          )}

          {scanResult && scanResult.detected_kind === "item" && scanResult.item && (
            <StatusBanner tone="info" title="已识别实物样品编码">
              实物 <Link className="code" href={`/wh/samples/${encodeURIComponent(scanResult.item.code)}`}>{scanResult.item.code}</Link>
              （核身：{labelZh(scanResult.item.identity_state)} / 委托：{labelZh(scanResult.item.commission_state)}）
              {" · "}
              <Link className="button sm" href={`/wh/identify?package=${scanResult.item.package_id}`}>
                定位所属包裹
              </Link>
            </StatusBanner>
          )}

          {scanResult && !scanResult.duplicate_detected && scanResult.detected_kind === "tracking" && (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="row flexwrap" style={{ marginBottom: 8 }}>
                <strong>
                  运单 <span className="code">{scanResult.tracking_no}</span> · 匹配状态：
                  <Tag tone={scanResult.outcome === "matched" ? "green" : scanResult.outcome === "unmatched" ? "red" : "yellow"}>
                    {scanResult.outcome}
                  </Tag>
                </strong>
                {scanResult.receiving_code && <span className="code">专属收件码：{scanResult.receiving_code}</span>}
              </div>
              {scanResult.group_bindings?.length > 0 && (
                <Table
                  headers={["服务组短码", "组名称", "预计入库件数", "购买质检件数", "供应商 / 备注"]}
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
                label="确认外箱查验与实物入仓"
                run={async (f) => {
                  const outerCond = text(f, "outer_condition") || "intact";
                  const condNote = text(f, "condition_note").trim();
                  if ((scanResult.outcome === "unmatched" || outerCond !== "intact") && condNote.length < 4) {
                    throw new Error("未知包裹或外箱破损压扁水渍时，须填写不少于 4 个字的外箱及认领特征说明。");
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
                      ? `运单已存在实收包裹 ${created.code}（已拦截重复建包）。`
                      : `已建档入库包裹 ${created.code}（状态：${labelZh(created.state)}）${created.print_job ? "，并已生成热敏包裹签任务 " + created.print_job.job_no : ""}。`,
                  );
                  setScanResult(null);
                  reload();
                }}
              >
                <div className="fields three">
                  <Select name="outer_condition" label="外箱四态查验" value="intact" choices={[
                    { id: "intact", label: "完好 (intact)" },
                    { id: "crushed", label: "压扁变形 (crushed)" },
                    { id: "torn", label: "破损开裂 (torn)" },
                    { id: "wet", label: "水渍受潮 (wet)" },
                  ]} />
                  <Field name="weight_g" label="包裹物流实重（克，非质检收费称重）" type="number" min={1} required={false} />
                  <Select name="carrier_code" label="快递承运商" choices={carrierChoices} required={false} />
                </div>
                <div className="fields two">
                  <Select name="location_id" label="入仓暂存库位（留空则按归属自动分配）" choices={receivingLocs} required={false} />
                  <Field
                    name="condition_note"
                    label={scanResult.outcome === "unmatched" ? "无主隔离备注（必填 ≥4 字）" : "外箱异常说明（异常时必填 ≥4 字）"}
                    required={scanResult.outcome === "unmatched"}
                  />
                </div>
                <label className="check" style={{ marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={autoPrintParcelLabel}
                    onChange={(e) => setAutoPrintParcelLabel(e.target.checked)}
                  />
                  入仓同时自动下发标准内部包裹标签（80×50mm）打印任务
                </label>
                <Photo name="outer_photo" label="包裹外箱照片（含快递面单及外箱四面特征）" />
              </Form>
            </div>
          )}

          {checkInMsg && (
            <StatusBanner tone="success" title="收货登记完成">
              {checkInMsg}
            </StatusBanner>
          )}
        </Panel>
      )}

      <Panel title="3. 仓库收货队列与异常追踪">
        <div className="actions flexwrap" style={{ marginBottom: 12 }}>
          <button type="button" className={queueTab === "all" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("all")}>
            全部近期包裹 ({packages.length})
          </button>
          <button type="button" className={queueTab === "unpack" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("unpack")}>
            待拆包 / 拆包中 ({packages.filter((p) => p.unpack_status === "pending" || p.unpack_status === "in_progress").length})
          </button>
          <button type="button" className={queueTab === "unmatched" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("unmatched")}>
            无主隔离区 ({packages.filter((p) => p.state === "unmatched").length})
          </button>
          <button type="button" className={queueTab === "quarantined" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("quarantined")}>
            已隔离异常包 ({packages.filter((p) => p.state === "quarantined").length})
          </button>
          <button type="button" className={queueTab === "exceptions" ? "button primary sm" : "button sm"} onClick={() => setQueueTab("exceptions")}>
            待处理 WH-02 异常 ({openExceptions.length})
          </button>
        </div>

        {queueTab === "exceptions" ? (
          <Table
            headers={["时间", "包裹", "异常类型", "层级", "状态", "关联工单", "摘要"]}
            rows={openExceptions.map((ex) => [
              stamp(ex.created_at),
              <Link key="pkg" className="code" href={`/wh/identify?package=${ex.package_id}`}>{ex.package_code}</Link>,
              ex.exception_type,
              ex.scope_level,
              <Tag key="st" tone={ex.status === "waiting_customer" ? "yellow" : "red"}>{labelZh(ex.status)}</Tag>,
              <span key="tk" className="code">{ex.ticket_no ?? "—"}</span>,
              ex.observed_summary,
            ])}
            empty="当前无待处理的 WH-02 收货异常。"
          />
        ) : (
          <Table
            headers={["包裹码", "运单 / 客户码", "外箱 / 状态", "拆包进度 / 实物件数", "异常数", "下一步"]}
            rows={filteredPackages.map((p) => [
              <Link key="c" className="code" href={`/wh/packages/${encodeURIComponent(p.code)}`}>{p.code}</Link>,
              <div key="tr" className="cell-stack">
                <span className="code">{p.tracking_norm ?? "—"}</span>
                <small className="code">{p.receiving_code ?? "无主隔离"}</small>
              </div>,
              <div key="st" className="cell-stack">
                <Tag tone={p.state === "unmatched" || p.state === "quarantined" ? "red" : "green"}>{labelZh(p.state)}</Tag>
                <small>{labelZh(p.outer_condition)}</small>
              </div>,
              <div key="up" className="cell-stack">
                <span>{labelZh(p.unpack_status)}</span>
                <small>主件 {p.physical_unit_count ?? p.received_quantity} / 组件 {p.component_count ?? 0} / 待核身 {p.unidentified_count ?? 0}</small>
              </div>,
              Number(p.open_exception_count ?? 0) > 0 ? <Tag key="ex" tone="red">{p.open_exception_count}</Tag> : 0,
              <div key="act" className="actions">
                <Link className="button sm primary" href={`/wh/identify?package=${p.id}`}>拆包核身</Link>
                <Link className="button sm" href={`/wh/packages/${encodeURIComponent(p.code)}`}>包裹详情</Link>
              </div>,
            ])}
            empty="暂无符合筛选条件的包裹。"
          />
        )}
      </Panel>

      {recentScans.length > 0 && (
        <Panel title="近期扫码流水（只追加不可篡改）">
          <Table
            headers={["时间", "原始条码", "识别类别", "扫描结果"]}
            rows={recentScans.map((s) => [
              stamp(s.created_at),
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
          <p className="eyebrow">PAGE-H16 / {t(locale, "h16.eyebrow")}</p>
          <h1>{t(locale, "h16.title")}</h1>
          <p className="muted">{t(locale, "h16.intro")}</p>
        </div>
        <div className="head-actions">
          <Link className="button" href="/wh/receiving">{t(locale, "h16.back")} (H15)</Link>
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
  const intakeContext: Row | undefined = detail.intake_context;
  const serviceGroups: Row[] = detail.service_groups ?? [];
  const exceptions: Row[] = detail.exceptions ?? [];
  const printJobs: Row[] = detail.print_jobs ?? [];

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
        id, lines,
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
              title={t(locale, "h16.identifyAndScan")}
              subtitle={t(locale, "h16.selection", { count: selectedItemIds.length })}
            >
              {canWrite && parcel.org_id && parcel.state !== "quarantined" ? (
                <>
                  <Form
                    formatError={formatError}
                    label={t(locale, "h16.apply")}
                    run={async (f) => {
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
                      const photoFile = f.get("label_photo");
                      const mediaIds: string[] = [];
                      if (photoFile instanceof File && photoFile.size > 0) {
                        try {
                          mediaIds.push(await upload(photoFile, "label_photo"));
                        } catch (error) {
                          if (error instanceof RequestError) throw error;
                          throw new IdentifyInputError("h16.uploadFailed");
                        }
                      }
                      const res = (await request(`/staff/packages/${parcel.id}/identify`, "POST", {
                        revision: parcel.revision,
                        mode,
                        item_ids: selectedItemIds,
                        ...(orderLineId ? { order_line_id: orderLineId } : {}),
                        ...(serviceGroupId ? { service_group_id: serviceGroupId } : {}),
                        ...(Object.keys(observed).length ? { observed_attributes: observed } : {}),
                        ...(note ? { note } : {}),
                        ...(mediaIds.length > 0 ? { evidence_media_ids: mediaIds } : {}),
                        require_label_readback: true,
                        auto_create_print_job: mode === "same_scope_batch" || mode === "single_item",
                      })) as Row;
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
                    <Select
                      name="mode"
                      label={t(locale, "h16.mode")}
                      value="same_scope_batch"
                      choices={[
                        { id: "same_scope_batch", label: t(locale, "h16.batch") },
                        { id: "uncommissioned_extra", label: t(locale, "h16.overage") },
                        { id: "wrong_item_exception", label: t(locale, "h16.hold") },
                      ]}
                    />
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
                    <Field name="note" label={t(locale, "h16.note")} required={false} />
                    <fieldset className="fields">
                      <legend>{t(locale, "h16.observed")}</legend>
                      <Field name="sku_code" label={t(locale, "h16.sku")} required={false} />
                      <Field name="color" label={t(locale, "h16.color")} required={false} />
                      <Field name="size" label={t(locale, "h16.size")} required={false} />
                    </fieldset>
                    <label>
                      {t(locale, "h16.photo")}
                      <FileInput name="label_photo" accept="image/jpeg,image/png,image/webp" />
                    </label>
                  </Form>

                  <hr className="sep" />

                  <Form
                    formatError={formatError}
                    label={t(locale, "h16.verify")}
                    run={async (f) => {
                      setStatus(undefined);
                      const rawScanned = text(f, "scanned_codes")
                        .split(/[\s,，;；]+/)
                        .map((s) => s.trim().toUpperCase())
                        .filter(Boolean);
                      if (rawScanned.length === 0) {
                        throw new IdentifyInputError("h16.emptyScan");
                      }
                      const chosenJobId = printJobId.trim();
                      await request("/staff/receiving/readback", "POST", {
                        ...(chosenJobId ? { print_job_id: chosenJobId } : { package_id: parcel.id }),
                        scanned_codes: rawScanned,
                      });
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
                        {printJobs.map((pj) => (
                          <option key={pj.id} value={String(pj.id)}>
                            {pj.job_no} · {identifyLabel(locale, "print", pj.status)} · {t(locale, "h16.verifiedCount", {
                              verified: pj.verified_items, total: pj.total_items,
                            })}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Field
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

            <Panel title={t(locale, "h16.exceptions", { count: exceptions.length })} subtitle={t(locale, "h16.shortageHint")}>
              {canWrite && (
                <Form
                  formatError={formatError}
                  label={t(locale, "h16.report")}
                  run={async (f) => {
                    setStatus(undefined);
                    const excType = text(f, "exception_type");
                    const scopeLevel = text(f, "scope_level") || "item_level";
                    const orderLineId = text(f, "order_line_id");
                    const note = text(f, "exc_note").trim();
                    const expectedQty = text(f, "expected_qty");
                    const actualQty = text(f, "actual_qty");
                    const created = (await request(`/staff/receiving/packages/${parcel.id}/exceptions`, "POST", {
                      revision: parcel.revision,
                      exception_type: excType,
                      scope_level: scopeLevel,
                      ...(orderLineId ? { order_line_id: orderLineId } : {}),
                      ...(expectedQty ? { expected_qty: Number(expectedQty) } : {}),
                      ...(actualQty ? { actual_qty: Number(actualQty) } : {}),
                      note,
                    })) as Row;
                    setStatus(created.ticket_no
                      ? { key: "h16.reported", params: { ticket: created.ticket_no } }
                      : { key: "h16.reportNoTicket" });
                    reload();
                  }}
                >
                  <div className="fields two">
                    <Select
                      name="exception_type"
                      label={t(locale, "h16.exceptionType")}
                      value="shortage_confirmed"
                      choices={[
                        { id: "shortage_confirmed", label: identifyLabel(locale, "exception", "shortage_confirmed") },
                        { id: "damaged_item", label: identifyLabel(locale, "exception", "damaged_item") },
                        { id: "damaged_outer", label: identifyLabel(locale, "exception", "damaged_outer") },
                        { id: "wrong_item", label: identifyLabel(locale, "exception", "wrong_item") },
                        { id: "mislabelled_item", label: identifyLabel(locale, "exception", "mislabelled_item") },
                      ]}
                    />
                    <Select
                      name="scope_level"
                      label={t(locale, "h16.scope")}
                      value="sku_level"
                      choices={[
                        { id: "sku_level", label: identifyLabel(locale, "scope", "sku_level") },
                        { id: "parcel_level", label: identifyLabel(locale, "scope", "parcel_level") },
                        { id: "item_level", label: identifyLabel(locale, "scope", "item_level") },
                      ]}
                    />
                  </div>
                  <div className="fields three">
                    <Select
                      name="order_line_id"
                      label={t(locale, "h16.linkLine")}
                      choices={orderLineChoices}
                      required={false}
                    />
                    <Field name="expected_qty" label={t(locale, "h16.expected")} type="number" min={0} required={false} />
                    <Field name="actual_qty" label={t(locale, "h16.actual")} type="number" min={0} required={false} />
                  </div>
                  <Field name="exc_note" label={t(locale, "h16.describe")} />
                </Form>
              )}
              <Table
                headers={[
                  t(locale, "h16.exceptionType"), t(locale, "h16.scope"), t(locale, "h16.status"),
                  t(locale, "h16.ticket"), t(locale, "h16.summary"), t(locale, "h16.actions"),
                ]}
                rows={exceptions.map((ex) => [
                  identifyLabel(locale, "exception", ex.exception_type),
                  identifyLabel(locale, "scope", ex.scope_level),
                  <Tag key="st" tone={ex.status === "resolved" ? "green" : "red"}>{identifyLabel(locale, "case", ex.status)}</Tag>,
                  <span key="tk" className="code">{ex.ticket_no ?? "—"}</span>,
                  ex.observed_summary,
                  canWrite && ex.status !== "resolved" ? (
                    <Action
                      key={ex.id}
                      formatError={formatError}
                      sm
                      run={async () => {
                        setStatus(undefined);
                        await request(`/staff/receiving/exceptions/${ex.id}/resolve`, "POST", {
                          // Stored audit text, not a UI label. Never rewrite it on a locale switch.
                          note: "仓库核实后已妥善处理",
                        });
                        setStatus({ key: "h16.resolved" });
                        reload();
                      }}
                    >
                      {t(locale, "h16.resolve")}
                    </Action>
                  ) : (
                    "—"
                  ),
                ])}
                empty={t(locale, "h16.noExceptions")}
              />
            </Panel>
          </div>
        </div>
        <WarehouseSamplingSection packageId={String(parcel.id)} actor={actor} />
      </fieldset>
    </>
  );
}
