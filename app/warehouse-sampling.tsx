"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Action, Empty, ErrorBlock, Field, Form, Panel, request, RequestError, Select, Table, Tag, text, useLoad, useReportAccessDenial, type Row } from "./ui";
import { useLocale } from "./locale-context";
import { StatusBanner } from "./admin-labels";
import { localizeErrorCode, t } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import type { Actor } from "../packages/core/common";

const methods = {
  full: "h16.sampling.full",
  per_sku: "h16.sampling.sku",
  percentage: "h16.sampling.percentage",
  designated_samples: "h16.sampling.designated",
  random_seeded: "h16.sampling.random",
};
const services = {
  inspection: "h16.sampling.inspection",
  compare: "h16.sampling.compare",
  reference_match: "h16.sampling.match",
};
const planStates = {
  locked: "h16.sampling.locked",
  compiled: "h16.sampling.compiled",
  cancelled: "h16.cancelled",
  superseded: "h16.sampling.superseded",
};
const caseStates = {
  open: "h16.open",
  waiting_internal: "h16.sampling.internal",
  waiting_customer: "h16.waitingCustomer",
  resolved: "h16.resolved",
  closed: "h16.sampling.closed",
};
const overlap = {
  dedicated_sample: "h16.sampling.dedicated",
  allow_overlap: "h16.sampling.overlap",
};

// Several generic codes have checkout or printer copy elsewhere. Keep instructions specific to this desk.
const samplingErrors: Record<string, string> = {
  ASSIGNMENT_UNAVAILABLE: "h16.sampling.assignment",
  BENCHMARK_VERSION_CHANGED: "h16.sampling.benchmarkChanged",
  CARTON_INSPECTION_UNAVAILABLE: "h16.sampling.cartonUnavailable",
  CARTON_SCOPE_MISMATCH: "h16.sampling.cartonMismatch",
  CARTON_SCOPE_EXHAUSTED: "h16.sampling.cartonLimit",
  INSPECTION_CUSTODY_DOMAIN_MISMATCH: "h16.sampling.dispatchMismatch",
  ORDER_GATE_UNSATISFIED: "h16.sampling.notReady",
  REFERENCE_UNAVAILABLE: "h16.sampling.referenceUnavailable",
  SAMPLING_SCOPE_UNAVAILABLE: "h16.sampling.scopeUnavailable",
  VALIDATION_FAILED: "h16.sampling.invalidFields",
  INVALID_REQUEST: "h16.sampling.invalidFields",
  VERSION_CONFLICT: "error.RECORD_CONFLICT",
  WAREHOUSE_SCOPE_DENIED: "h16.denied",
};

class UnconfirmedReview extends Error {}

function samplingError(locale: EnabledLocale, cause: unknown, mode: "read" | "write" | "replay") {
  if (cause instanceof SyntaxError) return t(locale, "h16.sampling.invalidJson");
  if (cause instanceof UnconfirmedReview) return t(locale, "h16.sampling.caseMissing");
  const fallback = t(locale, mode === "read" ? "h16.loadFailed" : "h16.writeUnknown");
  if (!(cause instanceof RequestError)) return fallback;
  if (cause.code === "NETWORK_ERROR" && mode === "replay") return t(locale, "h16.sampling.retrySame");
  if (cause.code && Object.hasOwn(samplingErrors, cause.code)) return t(locale, samplingErrors[cause.code]!);
  if ([401, 403, 404].includes(cause.status ?? 0)) return t(locale, "h16.denied");
  return localizeErrorCode(cause.code, locale, fallback);
}

function describeMismatch(locale: EnabledLocale, detail: Row | undefined) {
  const unknown = t(locale, "h16.sampling.mismatchUnknown");
  const p = detail?.params;
  if (!p || typeof p !== "object") return unknown;
  const identifier = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const amount = (v: unknown) => typeof v === "number" ? Number.isSafeInteger(v) : typeof v === "string" && /^-?\d+$/.test(v);
  switch (detail?.code) {
    case "LINE_EXCEEDS_PURCHASE":
      return identifier(p.line) && amount(p.compiled) && amount(p.purchased)
        ? t(locale, "h16.sampling.lineExcess", { line: p.line, compiled: p.compiled, purchased: p.purchased }) : unknown;
    case "COMPARE_QUANTITY_MISMATCH":
      return identifier(p.batch) && amount(p.compiled) && amount(p.purchased)
        ? t(locale, "h16.sampling.compareMismatch", { batch: p.batch, compiled: p.compiled, purchased: p.purchased }) : unknown;
    case "UNINSPECTED_CUSTODY_TASK":
      return identifier(p.task) && identifier(p.item)
        ? t(locale, "h16.sampling.custodyMismatch", { task: p.task, item: p.item }) : unknown;
    case "MANUAL_QUOTE_PAYMENT_SHORT":
      return amount(p.paid) && amount(p.quoted)
        ? t(locale, "h16.sampling.paymentShort", { paid: p.paid, quoted: p.quoted }) : unknown;
    default:
      return unknown;
  }
}

type SamplingNotice = {
  key: "h16.sampling.previewed" | "h16.sampling.lockedResult" | "h16.sampling.compiledResult" | "h16.sampling.cancelledResult";
  params: Record<string, string | number>;
};

export function WarehouseSamplingSection({ packageId, actor }: { packageId: string; actor: Actor }) {
  const { locale } = useLocale();
  const [cartonTask, setCartonTask] = useState<Row | null>(null);
  const reportDenial = useReportAccessDenial();
  const ctxLoad = useLoad(packageId ? `/staff/sampling-plans/context?package_id=${packageId}` : null, { clearOnDenied: true });
  useEffect(() => {
    const cause = ctxLoad.errorCause;
    if (cause instanceof RequestError && (cause.status === 401 || cause.status === 403)) reportDenial(cause);
  }, [ctxLoad.errorCause, reportDenial]);
  const [selectedOrderLineId, setSelectedOrderLineId] = useState("");
  const [mode, setMode] = useState("lock");
  const [previewData, setPreviewData] = useState<Row | null>(null);
  const [reconcileData, setReconcileData] = useState<Row | null>(null);
  const [reconcileDenied, setReconcileDenied] = useState<string | null>(null);
  const reconcileRequest = useRef(0);
  const [samplingMsg, setSamplingMsg] = useState<SamplingNotice | null>(null);
  const [videoHold,setVideoHold] = useState<{plan:string;task?:string;review?:Row}|null>(null);
  const current = !!ctxLoad.data && !ctxLoad.refreshing && !ctxLoad.error && !ctxLoad.denied && !ctxLoad.interrupted;
  const canReview = current && actor.roles.some(r=>r==="warehouse_admin" || r==="super_admin");
  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin", "super_admin"].includes(r));
  const lines: Row[] = ctxLoad.denied ? [] : (ctxLoad.data as Row | undefined)?.lines ?? [];
  const activeLine = lines.find((l) => l.order_line_id === selectedOrderLineId) ?? lines[0] ?? null;
  const label = (keys: Record<string, string>, value: string) =>
    t(locale, Object.hasOwn(keys, value) ? keys[value]! : "h16.unknown");
  const moduleLabel = (code: string) => code === "base_inspection" ? t(locale, "h16.sampling.base") : code;
  const formatReadError = (cause: unknown) => samplingError(locale, cause, "read");
  const formatWriteError = (cause: unknown, { idempotent }: { idempotent: boolean }) =>
    samplingError(locale, cause, idempotent ? "replay" : "write");

  return (
    <Panel
      title={t(locale, "h16.sampling.title")}
      subtitle={t(locale, "h16.sampling.subtitle")}
    >
      {ctxLoad.refreshing && <p role="status">{t(locale, "h16.sampling.loading")}</p>}
      {(ctxLoad.error || ctxLoad.denied) && <>
        <ErrorBlock error={ctxLoad.denied ? t(locale, "h16.denied") : formatReadError(ctxLoad.errorCause)} />
        <button type="button" className="button sm" disabled={ctxLoad.refreshing} onClick={ctxLoad.reload}>
          {t(locale, "h16.sampling.reload")}
        </button>
      </>}
      {ctxLoad.data && !ctxLoad.denied && samplingMsg && (
        <div role="status" className={samplingMsg.key === "h16.sampling.previewed" ? "notice" : "notice success"}>
          {t(locale, samplingMsg.key, samplingMsg.params)}
        </div>
      )}

      {current && videoHold && activeLine?.plans?.some((p:Row)=>p.id===videoHold.plan &&
        (videoHold.task ? p.status==="compiled" : canReview && p.video_scope_pending===true)) &&
        (videoHold.task || videoHold.review) && <div className="notice warning" role="status">
        {videoHold.task ? <>
          {t(locale, "h16.sampling.videoHold")}
          {canReview && <>{" "}<Link className="button sm" href={"/wh/task/"+videoHold.task}>
            {t(locale, "h16.sampling.checkScope")}
          </Link></>}
        </> : videoHold.review && <>
          <strong>{t(locale, "h16.sampling.review")} · {videoHold.review.ticket_no}</strong>
          {" · "}{label(caseStates, videoHold.review.state)}
          <p>{videoHold.review.reason==="station_unavailable"
            ? t(locale, "h16.sampling.station")
            : t(locale, "h16.sampling.videoProof")}
            {" "}{t(locale, "h16.sampling.notApproved")}</p>
        </>}
      </div>}
      {lines.length === 0 ? (
        current && <Empty>{t(locale, "h16.sampling.empty")}</Empty>
      ) : (
        <>
          <Table
            headers={[
              t(locale, "h16.sampling.line"), t(locale, "h16.sampling.service"),
              t(locale, "h16.sampling.readiness"), t(locale, "h16.sampling.purchased"),
              t(locale, "h16.sampling.coverage"), t(locale, "h16.sampling.plans"),
            ]}
            rows={lines.map((ln) => [
              <div key="id" className="cell-stack">
                <strong className="code" translate="no">{ln.order_public_no}</strong>
                {ln.group_label && <small>{t(locale, "h16.sampling.original")} <bdi translate="no">{ln.group_label}</bdi></small>}
              </div>,
              <div key="svc" className="cell-stack">
                <span><bdi translate="no">{ln.category_code}</bdi> · {label(services, ln.service_type)}</span>
                <small>{label(methods, ln.sampling_strategy)}{ln.is_full_batch_inbound && <> · {t(locale, "h16.sampling.wholeLot")}</>}</small>
              </div>,
              <div key="ready" className="cell-stack">
                <span>{ln.expected_inbound_qty} / {ln.arrived_physical_qty} / <strong>{ln.identified_ready_qty}</strong></span>
                {ln.unidentified_pending_qty > 0 && <small>{t(locale, "h16.sampling.identifyPending", { count: ln.unidentified_pending_qty })}</small>}
                {ln.unverified_readback_qty > 0 && <small>{t(locale, "h16.sampling.readbackPending", { count: ln.unverified_readback_qty })}</small>}
              </div>,
              <strong>{ln.purchased_base_inspection_qty}</strong>,
              ln.module_coverages?.length > 0
                ? ln.module_coverages
                    .map((m: Row) => t(locale, "h16.sampling.module", {
                      code: moduleLabel(m.module_code), count: m.coverage_qty, mode: label(overlap, m.overlap_mode),
                    }))
                    .join(" · ")
                : t(locale, "h16.sampling.base"),
              <div key="pl" className="actions flexwrap">
                <button
                  type="button"
                  className={activeLine?.order_line_id === ln.order_line_id ? "button sm primary" : "button sm"}
                  aria-pressed={activeLine?.order_line_id === ln.order_line_id}
                  disabled={!current}
                  onClick={() => {
                    setSelectedOrderLineId(String(ln.order_line_id));
                    setVideoHold(null);
                    setSamplingMsg(null);
                    setPreviewData(null);
                    setCartonTask(null);
                  }}
                >
                  {t(locale, "h16.sampling.manage", { count: ln.plans?.length ?? 0 })}
                </button>
                <Action
                  sm
                  disabled={!current}
                  formatError={formatReadError}
                  run={async () => {
                    const version = ++reconcileRequest.current;
                    setReconcileData(null);
                    setReconcileDenied(null);
                    try {
                      const rec = (await request(`/staff/orders/${ln.order_id}/scope-reconciliation`, "GET")) as Row;
                      if (version !== reconcileRequest.current) return;
                      if (rec?.order_id !== ln.order_id) throw new Error();
                      setReconcileData(rec);
                    } catch (err) {
                      if (version !== reconcileRequest.current) return;
                      if (!(err instanceof RequestError && [403, 404].includes(err.status ?? 0))) throw err;
                      setReconcileDenied(ln.order_id);
                    }
                  }}
                >
                  {t(locale, "h16.sampling.reconcile")}
                </Action>
              </div>,
            ])}
          />

          {canWrite && activeLine?.module_coverages?.some((m: Row) => m.module_code === "M08" && m.billing_unit === "per_carton") &&
            <Form idempotent disabled={!current} label={t(locale, "h16.sampling.createCarton")} formatError={formatWriteError} run={async (_fields, key) => {
              setCartonTask(await request("/staff/sampling-plans/carton-tasks", "POST", {
                package_id: packageId, order_line_id: activeLine.order_line_id, confirm_outer_carton: true,
              }, key) as Row);
            }}>
              <label className="check"><input type="checkbox" name="confirm_outer_carton" required /> {t(locale, "h16.sampling.confirmCarton")}</label>
              {cartonTask && <a href={`/wh/inspect/${cartonTask.id}`} className="button sm">
                {t(locale, "h16.sampling.openCarton")} · {cartonTask.carton_code}
              </a>}
            </Form>}
          {activeLine && canWrite && (
            <div className="grid cols2" style={{ marginTop: 14, alignItems: "start" }}>
              <Form
                label={t(locale, mode === "preview" ? "h16.sampling.runPreview" : "h16.sampling.runLock", { order: activeLine.order_public_no })}
                disabled={!current}
                clearErrorKey={mode === "preview" ? 1 : 0}
                formatError={mode === "preview" ? formatReadError : formatWriteError}
                run={async (f) => {
                  setSamplingMsg(null);
                  setPreviewData(null);
                  const actionMode = text(f, "action_mode") || "lock";
                  const method = text(f, "selection_method") || "full";
                  const seed = text(f, "selection_seed").trim();
                  const targetQtyStr = text(f, "target_qty").trim();
                  const pctStr = text(f, "percentage").trim();
                  const allowPartial = f.get("allow_partial_batch") === "on";
                  const rawSkuAlloc = text(f, "sku_allocations_json").trim();
                  const designatedStr = text(f, "designated_item_ids").trim();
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
                    if (prev.order_line_id !== activeLine.order_line_id || prev.preview !== true) throw new Error();
                    setPreviewData(prev);
                    setSamplingMsg({
                      key: "h16.sampling.previewed",
                      params: { selected: prev.selected_qty, custody: prev.uninspected_qty },
                    });
                  } else {
                    const locked = (await request("/staff/sampling-plans/lock", "POST", payload)) as Row;
                    if (locked?.plan?.order_line_id !== activeLine.order_line_id || locked.plan.status !== "locked") throw new Error();
                    setSamplingMsg({
                      key: "h16.sampling.lockedResult",
                      params: { version: locked.plan.plan_version, selected: locked.plan.selected_qty, custody: locked.plan.uninspected_qty },
                    });
                    ctxLoad.reload();
                  }
                }}
              >
                <div className="fields two">
                  <label>{t(locale, "h16.sampling.mode")}
                    <select name="action_mode" required value={mode} onChange={event => setMode(event.target.value)}>
                      <option value="lock">{t(locale, "h16.sampling.lock")}</option>
                      <option value="preview">{t(locale, "h16.sampling.preview")}</option>
                    </select>
                  </label>
                  <Select
                    name="selection_method"
                    label={t(locale, "h16.sampling.method")}
                    value="full"
                    choices={Object.entries(methods).map(([id, key]) => ({ id, label: t(locale, key) }))}
                  />
                </div>
                <div className="fields three">
                  <Field name="target_qty" label={t(locale, "h16.sampling.target")} type="number" min={1} required={false} />
                  <Field name="percentage" label={t(locale, "h16.sampling.pct")} type="number" min={1} max={100} required={false} />
                  <Field name="selection_seed" label={t(locale, "h16.sampling.seed")} required={false} />
                </div>
                <Field name="sku_allocations_json" label={t(locale, "h16.sampling.skuJson", { example: '[{"sku_key":"BLK-S","qty":5}]' })} required={false} />
                <Field name="designated_item_ids" label={t(locale, "h16.sampling.itemIds")} required={false} />
                <label className="check" style={{ marginBottom: 8 }}>
                  <input type="checkbox" name="allow_partial_batch" /> {t(locale, "h16.sampling.partial")}
                </label>
                {(activeLine.service_type === "compare" || activeLine.service_type === "reference_match") &&
                  <p className="small">{t(locale, "h16.sampling.completeGroup")}</p>}
              </Form>

              <div className="panel" style={{ margin: 0 }}>
                <h3>{t(locale, "h16.sampling.versions", { count: activeLine.plans?.length ?? 0 })}</h3>
                {(activeLine.plans ?? []).length === 0 ? (
                  <Empty>{t(locale, "h16.sampling.noPlans")}</Empty>
                ) : (
                  <Table
                    headers={[t(locale, "h16.sampling.version"), t(locale, "h16.sampling.allocation"), t(locale, "h16.sampling.batchStatus"), t(locale, "h16.actions")]}
                    rows={(activeLine.plans ?? []).map((p: Row) => [
                      t(locale, "h16.sampling.batch", { version: p.plan_version, batch: p.batch_no }),
                      t(locale, "h16.sampling.selected", { method: label(methods, p.selection_method), selected: p.selected_qty, custody: p.uninspected_qty }),
                      <div key="st" className="cell-stack">
                        <Tag tone={p.status === "compiled" ? "green" : p.status === "cancelled" ? "gray" : "yellow"}>
                          {label(planStates, p.status)}
                        </Tag>
                        {p.batch_code && <small className="code">{p.batch_code}</small>}
                      </div>,
                      <div key={p.id} className="actions flexwrap">
                        {p.status === "locked" && (
                          <Action
                            sm
                            primary
                            key={videoHold?.review && videoHold.plan === p.id ? "reviewed" : "compile"}
                            disabled={!current}
                            formatError={formatWriteError}
                            run={async () => {
                              setSamplingMsg(null);
                              setVideoHold(null);
                              try {
                                const res = (await request(`/staff/sampling-plans/${p.id}/compile`, "POST", {})) as Row;
                                if (res?.plan?.id !== p.id || res.plan.status !== "compiled") throw new Error();
                                if (res.paid_scope_hold?.task_id) setVideoHold({plan:p.id,task:res.paid_scope_hold.task_id});
                                else if (res.compiled_batch?.batch_code && Array.isArray(res.tasks)) {
                                  setSamplingMsg({
                                    key: "h16.sampling.compiledResult",
                                    params: { batch: res.compiled_batch.batch_code, count: res.tasks.length },
                                  });
                                } else throw new Error();
                                ctxLoad.reload();
                              } catch (err) {
                                if (canReview && p.video_scope_pending===true && err instanceof RequestError &&
                                    ["PAID_SCOPE_EVIDENCE_REQUIRED","COMMERCIAL_VIDEO_STATION_REQUIRED"].includes(err.code??"")) {
                                  setVideoHold({plan:p.id});
                                }
                                throw err;
                              }
                            }}
                          >
                            {t(locale, "h16.sampling.compile")}
                          </Action>
                        )}
                        {canReview && p.status==="locked" && p.video_scope_pending===true &&
                          videoHold && videoHold.plan===p.id && !videoHold.task && !videoHold.review &&
                          <Action key={p.id} sm idempotent formatError={formatWriteError} run={async key=>{
                            const result = await request(`/staff/sampling-plans/${p.id}/compile`,"POST",{escalate_video_scope:true},key);
                            if (!result?.paid_scope_review?.ticket_no || result.paid_scope_review.plan_id!==p.id)
                              throw new UnconfirmedReview();
                            setSamplingMsg(null);
                            setVideoHold({plan:p.id,review:result.paid_scope_review});
                            ctxLoad.reload();
                          }}>{t(locale, "h16.sampling.escalate")}</Action>}
                        {(p.status === "locked" || p.status === "compiled") && (
                          <Action
                            sm
                            disabled={!current}
                            formatError={formatWriteError}
                            run={async () => {
                              setSamplingMsg(null);
                              const result = await request(`/staff/sampling-plans/${p.id}/cancel`, "POST", {
                                reason: "仓库主管撤销未开始选样计划",
                              });
                              if (result?.plan?.id !== p.id || result.plan.status !== "cancelled") throw new Error();
                              setSamplingMsg({ key: "h16.sampling.cancelledResult", params: { version: p.plan_version } });
                              setVideoHold(null);
                              ctxLoad.reload();
                            }}
                          >
                            {t(locale, "h16.sampling.cancel")}
                          </Action>
                        )}
                      </div>,
                    ])}
                  />
                )}
              </div>
            </div>
          )}

          {previewData && previewData.order_line_id === activeLine?.order_line_id && (
            <StatusBanner tone="info" title={t(locale, "h16.sampling.previewTitle")}>
              {t(locale, "h16.sampling.proposed")}{" "}
              {previewData.selected_items?.map((i: Row) => {
                const groups = i.functional_test_groups?.length
                  ? t(locale, "h16.sampling.groups", { groups: i.functional_test_groups.join(", ") }) : "";
                return [i.code, i.assigned_modules?.map(moduleLabel).join(" + "), groups].filter(Boolean).join(" · ");
              }).join("; ")}
              {previewData.uninspected_items?.length > 0 && (
                <p>{t(locale, "h16.sampling.custodyOnly")} {previewData.uninspected_items.map((i: Row) => i.code).join(", ")}</p>
              )}
            </StatusBanner>
          )}

          {reconcileDenied && lines.some(ln => ln.order_id === reconcileDenied) && (
            <ErrorBlock error={t(locale, "h16.sampling.reconcileDenied")} />
          )}
          {reconcileData && lines.some(ln => ln.order_id === reconcileData.order_id) && (
            <StatusBanner
              tone={reconcileData.scope_consistent === true ? "success" : "error"}
              title={t(locale, "h16.sampling.reconcileTitle", { order: reconcileData.order_public_no })}
            >
              {reconcileData.scope_consistent === true ? t(locale, "h16.sampling.consistent") :
                reconcileData.mismatches?.length ? t(locale, "h16.sampling.differences", { count: reconcileData.mismatches.length }) :
                  t(locale, "h16.unknown")}
              {" · "}{t(locale, "h16.sampling.reconcileTotals", {
                batches: reconcileData.compiled_batches?.length ?? "—",
                tasks: reconcileData.active_tasks?.length ?? "—",
                custody: reconcileData.uninspected_custody_items?.length ?? "—",
              })}
              {reconcileData.scope_consistent === false && (
                Array.isArray(reconcileData.mismatch_details) && reconcileData.mismatch_details.length > 0
                  ? <ul>{reconcileData.mismatch_details.map((detail: Row, index: number) =>
                    <li key={index}>{describeMismatch(locale, detail)}</li>)}</ul>
                  : <p>{t(locale, "h16.sampling.mismatchUnknown")}</p>
              )}
            </StatusBanner>
          )}
        </>
      )}
    </Panel>
  );
}
