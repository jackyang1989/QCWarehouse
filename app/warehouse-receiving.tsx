"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { useLocale } from "./locale-context";
import { localizeErrorCode, t } from "../packages/core/i18n/messages";
import {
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
  const [failure, setFailure] = useState("");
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
      <p>{failure || t(locale, "unpack.countMismatch")}</p>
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
          const code = error instanceof RequestError ? error.code : undefined;
          setFailure(code === "VERSION_CONFLICT" ? t(locale, "unpack.changed")
            : localizeErrorCode(code, locale, t(locale, "unpack.unverified")));
        }
      }}>
        {t(locale, empty ? "unpack.finishEmpty" : "unpack.finishExisting")}
      </Action>
    </div>
  </>;
}

export function WarehouseIdentifyWorkbench({ actor }: { actor: Actor }) {
  const { locale } = useLocale();
  const wbLoad = useLoad("/staff/receiving/workbench");
  const [packageId, setPackageId] = useState("");
  const pkgDetailLoad = useLoad(packageId ? `/staff/packages/${packageId}/identify` : null);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [statusMsg, setStatusMsg] = useState("");
  const [opError, setOpError] = useState("");
  const [printJobId, setPrintJobId] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
    const qpPkg = params.get("package");
    if (qpPkg) {
      setPackageId(qpPkg);
      setPrintJobId("");
    }
  }, []);

  const wb = wbLoad.data as Row | undefined;
  const detail = pkgDetailLoad.data as Row | undefined;
  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin"].includes(r));
  const packages: Row[] = wb?.packages ?? [];
  const locations: Row[] = wb?.locations ?? [];

  useEffect(() => {
    if (!packageId && packages.length > 0) {
      setPackageId(String(packages[0]!.id));
      setPrintJobId("");
    }
  }, [packageId, packages]);

  const parcel: Row | undefined = detail?.parcel;
  const parcelLocs = locations.filter(
    (l) => !parcel?.warehouse_id || !l.warehouse_id || String(l.warehouse_id) === String(parcel.warehouse_id),
  );
  const physicalUnits: Row[] = detail?.physical_units ?? [];
  const intakeContext: Row | undefined = detail?.intake_context;
  const serviceGroups: Row[] = detail?.service_groups ?? [];
  const exceptions: Row[] = detail?.exceptions ?? [];
  const printJobs: Row[] = detail?.print_jobs ?? [];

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
        label: `${ord.public_no} · ${first.product_name || first.sku_code || "标准委托行"}（申报 ${expected} / 已核身 ${identified}）`,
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
      <div className="page-head row">
        <div>
          <p className="eyebrow">PAGE-H16 / UNPACKING, IDENTIFICATION & LABEL READBACK</p>
          <h1>拆包清点、批量核身与贴标回读工作台</h1>
          <p className="muted">
            物理实物件数（physical_unit）与套装组件（set_component）及客户计费单位严格分离；支持无外部 SKU 同范围批量核身、WH-02 异常分流及真实现场扫码回读门禁。
          </p>
        </div>
        <div className="head-actions">
          <Link className="button" href="/wh/receiving">
            返回连续收货 (H15)
          </Link>
        </div>
      </div>

      <Panel title="选择作业包裹">
        <div className="actions flexwrap" style={{ gap: 12 }}>
          <label>
            入仓包裹
            <select
              value={packageId}
              onChange={(e) => {
                setPackageId(e.target.value);
                setSelectedItemIds([]);
                setPrintJobId("");
                setStatusMsg("");
                setOpError("");
              }}
            >
              <option value="">请选择包裹</option>
              {packages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} · {p.tracking_norm ?? "无运单"} · {labelZh(p.unpack_status)} ({p.physical_unit_count ?? 0} 主件)
                </option>
              ))}
            </select>
          </label>
          {parcel && (
            <>
              <Tag tone={parcel.state === "unmatched" || parcel.state === "quarantined" ? "red" : "green"}>
                包裹状态：{labelZh(parcel.state)}
              </Tag>
              <Tag tone="blue">拆包状态：{labelZh(parcel.unpack_status)}</Tag>
              <Tag tone="gray">外箱：{labelZh(parcel.outer_condition)}</Tag>
              <span className="code">收件码：{parcel.receiving_code ?? "未认领隔离"}</span>
            </>
          )}
        </div>
      </Panel>

      {opError && (
        <StatusBanner tone="error" title="操作被业务门禁拦截">
          {opError}
        </StatusBanner>
      )}
      {statusMsg && (
        <StatusBanner tone="success" title="操作成功">
          {statusMsg}
        </StatusBanner>
      )}

      {pkgDetailLoad.error && <>
        <ErrorBlock error={pkgDetailLoad.error} />
        <button className="button sm" type="button" onClick={pkgDetailLoad.reload}>{t(locale, "unpack.reload")}</button>
      </>}
      {packageId && !detail && !pkgDetailLoad.error && <p role="status">正在加载包裹核身上下文…</p>}

      {detail && parcel && (
        <div className="grid cols2" style={{ alignItems: "start" }}>
          <div style={{ display: "grid", gap: 16 }}>
            <Panel title="左栏 · 客户委托与服务组对照" subtitle="不要求客户或仓库补建电商商品档案">
              {serviceGroups.length > 0 && (
                <Table
                  headers={["短码", "服务组名称", "关联订单", "预计/购检件数"]}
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
                      订单 <span className="code">{ord.public_no}</span>（{ord.state}）
                    </strong>
                    <p className="small muted">
                      申报 {ord.total_declared_qty} 件 · 已收建档 {ord.cumulative_received_qty} 件 · 待绑 {ord.remaining_unlinked_qty} 件 · 在途运单 {ord.in_transit_parcels_count} 单
                    </p>
                  </div>
                ))
              ) : (
                <Empty>当前包裹暂无可绑定委托（无主隔离件需先核验客户归属）。</Empty>
              )}
            </Panel>

            <Panel title={`中栏 · 本包物理实物与套装组件 (${physicalUnits.length} 件)`}>
              {canWrite && !pkgDetailLoad.error && !pkgDetailLoad.refreshing && parcel.id === packageId && (
                <ParcelUnpackControls
                  key={`${parcel.id}:${parcel.revision}`}
                  parcel={parcel}
                  items={detail.all_items}
                  reloadAction={() => {
                    setOpError("");
                    setStatusMsg("");
                    pkgDetailLoad.reload();
                    wbLoad.reload();
                  }}
                >
                  <Form
                    label={t(locale, "unpack.batch")}
                    run={async (f) => {
                      setOpError("");
                      setStatusMsg("");
                      const qty = Number(text(f, "qty"));
                      if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
                        throw new Error(t(locale, "unpack.qtyInvalid"));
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
                      setStatusMsg(t(locale, "unpack.added", {
                        count: res.physical_units_created, components: res.components_created,
                      }));
                      pkgDetailLoad.reload();
                      wbLoad.reload();
                    }}
                  >
                    <div className="fields two">
                      <Field name="qty" label={t(locale, "unpack.qty")} type="number" min={1} max={100} value={1} />
                      <Select
                        name="loc"
                        label={t(locale, "unpack.location")}
                        choices={parcelLocs.map((l) => ({ id: String(l.id), label: `${l.code} (${l.zone})` }))}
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
                headers={["选择", "实物码", "套装组件", "核身/归属状态", "标签回读"]}
                rows={physicalUnits.map((u) => [
                  <input
                    key="chk"
                    type="checkbox"
                    aria-label={`选择实物 ${u.code}`}
                    checked={selectedItemIds.includes(String(u.id))}
                    onChange={() => toggleItem(String(u.id))}
                  />,
                  <Link key="cd" className="code" href={`/wh/samples/${encodeURIComponent(u.code)}`}>{u.code}</Link>,
                  u.components?.length > 0
                    ? u.components.map((c: Row) => `${c.code}(${c.component_role})`).join(" / ")
                    : "单件",
                  <div key="st" className="cell-stack">
                    <Tag tone={u.identity_state === "identified" ? "green" : u.identity_state === "mismatch" ? "red" : "yellow"}>
                      {labelZh(u.identity_state)} · {labelZh(u.commission_state)}
                    </Tag>
                    {u.order_public_no && <small className="code">{u.order_public_no} #{u.expected_position}</small>}
                  </div>,
                  u.label_readback_verified_at ? (
                    <Tag key="rb" tone="green">已回读</Tag>
                  ) : u.label_readback_required ? (
                    <Tag key="rb" tone="red">待扫码回读</Tag>
                  ) : (
                    <Tag key="rb" tone="gray">无需/待打印</Tag>
                  ),
                ])}
                empty="该包裹尚未拆包登记实物。"
              />
            </Panel>
          </div>

          <div style={{ display: "grid", gap: 16 }}>
            <Panel
              title="右栏 · 同范围批量核身、异常分流与扫码回读"
              subtitle={`当前已勾选 ${selectedItemIds.length} 件物理实物（组件随主件自动计入，不重复计费）。`}
            >
              {canWrite && parcel.org_id && parcel.state !== "quarantined" ? (
                <>
                  <Form
                    label="执行批量核身与分流"
                    run={async (f) => {
                      setOpError("");
                      setStatusMsg("");
                      if (selectedItemIds.length === 0) {
                        throw new Error("请先在中栏勾选至少 1 件物理实物。");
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
                        mediaIds.push(await upload(photoFile, "label_photo"));
                      }
                      try {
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
                        setStatusMsg(
                          `核身完成：物理主件 ${res.physical_unit_count} 件 / 组件 ${res.component_count} 个 / 计费单位 ${res.billing_unit_count}。${res.print_job?.job?.job_no ? ` 已生成标签任务 ${res.print_job.job.job_no}，请贴标后完成下方扫码回读。` : ""}`,
                        );
                        pkgDetailLoad.reload();
                        wbLoad.reload();
                      } catch (err) {
                        setOpError(err instanceof Error ? err.message : "核身操作被拦截");
                      }
                    }}
                  >
                    <Select
                      name="mode"
                      label="核身与分流动作"
                      value="same_scope_batch"
                      choices={[
                        { id: "same_scope_batch", label: "同范围批量核身并自动生成热敏签 (same_scope_batch)" },
                        { id: "uncommissioned_extra", label: "多出未委托件转入待客处置 (uncommissioned_extra)" },
                        { id: "wrong_item_exception", label: "真实错货暂扣并建异常工单 (wrong_item_exception)" },
                      ]}
                    />
                    <Select
                      name="order_line_id"
                      label="目标已付款委托行"
                      choices={orderLineChoices}
                      required={false}
                    />
                    {orderLineChoices.some(choice => choice.lines.length > 1) && <details className="small">
                      <summary>查看各委托行的变体与申报数量</summary>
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
                      label="关联服务组（选填）"
                      choices={serviceGroups.map((g) => ({
                        id: String(g.id),
                        label: `${g.group_short_code ?? g.id.slice(0, 6)} · ${g.group_label}`,
                      }))}
                      required={false}
                    />
                    <Field name="note" label="核身说明 / 错货与多收异常描述" required={false} />
                    <fieldset className="fields">
                      <legend>本批实物观察值（不同变体请分批核身）</legend>
                      <Field name="sku_code" label="实际商品 SKU" required={false} />
                      <Field name="color" label="实际颜色" required={false} />
                      <Field name="size" label="实际尺码" required={false} />
                    </fieldset>
                    <label>
                      共用标签/实物核对照（选填，不强制逐件拍主图）
                      <FileInput name="label_photo" accept="image/jpeg,image/png,image/webp" />
                    </label>
                  </Form>

                  <hr className="sep" />

                  <Form
                    label="物理贴标扫码回读核验（未回读通过前禁止入质检队列）"
                    run={async (f) => {
                      setOpError("");
                      setStatusMsg("");
                      const rawScanned = text(f, "scanned_codes")
                        .split(/[\s,，;；]+/)
                        .map((s) => s.trim().toUpperCase())
                        .filter(Boolean);
                      if (rawScanned.length === 0) {
                        throw new Error("请用扫码枪实际扫入已贴标签条码（禁止预填或空提交）。");
                      }
                      const chosenJobId = printJobId.trim();
                      try {
                        await request("/staff/receiving/readback", "POST", {
                          ...(chosenJobId ? { print_job_id: chosenJobId } : { package_id: parcel.id }),
                          scanned_codes: rawScanned,
                        });
                        setStatusMsg(`扫码回读核验通过（共 ${rawScanned.length} 枚贴纸），已刷新所属订单就绪状态。`);
                        pkgDetailLoad.reload();
                        wbLoad.reload();
                      } catch (err) {
                        setOpError(err instanceof Error ? err.message : "扫码回读校验未通过");
                      }
                    }}
                  >
                    <label>
                      关联打印任务（留空则按本包在库实物编码校验）
                      <select
                        name="print_job_id"
                        value={printJobId}
                        onChange={(e) => setPrintJobId(e.target.value)}
                      >
                        <option value="">— 不指定打印任务（按本包已核身实物编码校验） —</option>
                        {printJobs.map((pj) => (
                          <option key={pj.id} value={String(pj.id)}>
                            {pj.job_no} · {pj.status} ({pj.verified_items}/{pj.total_items})
                          </option>
                        ))}
                      </select>
                    </label>
                    <Field
                      name="scanned_codes"
                      label="扫码枪连续扫入贴标后实物码（空格或逗号分隔，严禁预填）"
                    />
                  </Form>
                </>
              ) : (
                <p className="notice">
                  {parcel.state === "unmatched"
                    ? "请先在包裹详情页核验面单并绑定客户专属收件码后再进行拆包核身。"
                    : "只读或隔离状态不可执行核身操作。"}
                </p>
              )}
            </Panel>

            <Panel title={`本包 WH-02 异常工单记录 (${exceptions.length})`}>
              {canWrite && (
                <Form
                  label="WH-02 异常上报（需先完成整包拆包核身方可确认 SKU 少件）"
                  run={async (f) => {
                    setOpError("");
                    setStatusMsg("");
                    const excType = text(f, "exception_type");
                    const scopeLevel = text(f, "scope_level") || "item_level";
                    const orderLineId = text(f, "order_line_id");
                    const note = text(f, "exc_note").trim();
                    const expectedQty = text(f, "expected_qty");
                    const actualQty = text(f, "actual_qty");
                    try {
                      const created = (await request(`/staff/receiving/packages/${parcel.id}/exceptions`, "POST", {
                        revision: parcel.revision,
                        exception_type: excType,
                        scope_level: scopeLevel,
                        ...(orderLineId ? { order_line_id: orderLineId } : {}),
                        ...(expectedQty ? { expected_qty: Number(expectedQty) } : {}),
                        ...(actualQty ? { actual_qty: Number(actualQty) } : {}),
                        note,
                      })) as Row;
                      setStatusMsg(`已提交 WH-02 收货异常工单 ${created.ticket_no ?? created.id}。`);
                      pkgDetailLoad.reload();
                      wbLoad.reload();
                    } catch (err) {
                      setOpError(err instanceof Error ? err.message : "WH-02 异常上报被拦截");
                    }
                  }}
                >
                  <div className="fields two">
                    <Select
                      name="exception_type"
                      label="异常类型"
                      value="shortage_confirmed"
                      choices={[
                        { id: "shortage_confirmed", label: "实收少件 / 缺件 (shortage_confirmed)" },
                        { id: "damaged_item", label: "实物到仓破损 (damaged_item)" },
                        { id: "damaged_outer", label: "外箱破损压扁水渍 (damaged_outer)" },
                        { id: "wrong_item", label: "错货争议 (wrong_item)" },
                        { id: "mislabelled_item", label: "贴标错误作废重打 (mislabelled_item)" },
                      ]}
                    />
                    <Select
                      name="scope_level"
                      label="异常归属层级"
                      value="sku_level"
                      choices={[
                        { id: "sku_level", label: "SKU / 委托行级 (sku_level)" },
                        { id: "parcel_level", label: "包裹整包级 (parcel_level)" },
                        { id: "item_level", label: "单件实物级 (item_level)" },
                      ]}
                    />
                  </div>
                  <div className="fields three">
                    <Select
                      name="order_line_id"
                      label="关联委托行（选填）"
                      choices={orderLineChoices}
                      required={false}
                    />
                    <Field name="expected_qty" label="应收件数" type="number" min={0} required={false} />
                    <Field name="actual_qty" label="实收件数" type="number" min={0} required={false} />
                  </div>
                  <Field name="exc_note" label="异常事实说明（至少 4 字）" />
                </Form>
              )}
              <Table
                headers={["异常类型", "层级", "状态", "工单", "摘要", "操作"]}
                rows={exceptions.map((ex) => [
                  ex.exception_type,
                  ex.scope_level,
                  <Tag key="st" tone={ex.status === "resolved" ? "green" : "red"}>{labelZh(ex.status)}</Tag>,
                  <span key="tk" className="code">{ex.ticket_no ?? "—"}</span>,
                  ex.observed_summary,
                  canWrite && ex.status !== "resolved" ? (
                    <Action
                      key="rs"
                      sm
                      run={async () => {
                        await request(`/staff/receiving/exceptions/${ex.id}/resolve`, "POST", {
                          note: "仓库核实后已妥善处理",
                        });
                        pkgDetailLoad.reload();
                        wbLoad.reload();
                      }}
                    >
                      标记解决
                    </Action>
                  ) : (
                    "—"
                  ),
                ])}
                empty="该包裹暂无异常记录。"
              />
            </Panel>
          </div>
        </div>
      )}

      {detail && parcel && <WarehouseSamplingSection packageId={String(parcel.id)} actor={actor} />}
    </>
  );
}
