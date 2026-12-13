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
class SamplingInputError extends Error {}

function samplingError(locale: EnabledLocale, cause: unknown, mode: "read" | "write" | "replay") {
  if (cause instanceof SamplingInputError) return t(locale, cause.message);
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
  key: "h16.sampling.previewed" | "h16.sampling.lockedResult" | "h16.sampling.compiledResult" | "h16.sampling.cancelledResult" | "h16.sampling.replacedResult";
  params: Record<string, string | number>;
};

function scanCode(value: unknown) {
  return String(value ?? "").trim().toUpperCase().replace(/[-\s]/g, "");
}

function SamplingCandidatePicker({candidates,disabled,onSelectionChange}:{
  candidates:Row[];disabled:boolean;onSelectionChange:()=>void;
}) {
  const {locale}=useLocale();
  const [scanned,setScanned]=useState("");
  const [chosen,setChosen]=useState<string[]>([]);
  const [note,setNote]=useState<"h16.sampling.scanMiss"|"h16.sampling.scanDuplicate"|"h16.sampling.selectionCap">();
  const activeSelected=chosen.filter(id=>candidates.some(candidate=>candidate.id===id));
  const remaining=candidates.filter(candidate=>!activeSelected.includes(candidate.id));
  function pick(id:string) {
    if (disabled) return;
    if (activeSelected.includes(id)) {setNote("h16.sampling.scanDuplicate");return;}
    if (activeSelected.length>=500) {setNote("h16.sampling.selectionCap");return;}
    if (!candidates.some(candidate=>candidate.id===id)) {setNote("h16.sampling.scanMiss");return;}
    setChosen([...activeSelected,id]);setNote(undefined);setScanned("");onSelectionChange();
  }
  function acceptScan() {
    const normalized=scanCode(scanned);
    const matched=normalized ? candidates.filter(candidate=>scanCode(candidate.code)===normalized) : [];
    if (matched.length!==1) {setNote("h16.sampling.scanMiss");return;}
    pick(matched[0]!.id);
  }
  return <fieldset className="card" disabled={disabled}>
    <legend>{t(locale,"h16.sampling.candidateSelection")}</legend>
    <p className="small">{t(locale,"h16.sampling.selectedCandidateCount",{selected:activeSelected.length,count:candidates.length})}</p>
    {candidates.length?<>
      <div className="actions flexwrap">
        <label>{t(locale,"h16.sampling.scanCode")}
          <input value={scanned} onChange={event=>{setScanned(event.target.value);setNote(undefined);}}
            autoComplete="off" maxLength={80} onKeyDown={event=>{
              if(event.key==="Enter"){event.preventDefault();acceptScan();}
            }} />
        </label>
        <button className="button sm" type="button" onClick={acceptScan}>{t(locale,"h16.sampling.addScan")}</button>
        <label>{t(locale,"h16.sampling.chooseCandidate")}
          <select value="" onChange={event=>{if(event.target.value)pick(event.target.value);}}>
            <option value="">{t(locale,"h16.sampling.chooseCandidate")}</option>
            {remaining.map(candidate=><option key={candidate.id} value={candidate.id}>
              {candidate.code} · {candidate.package_code ?? "—"} · {candidate.sku_key}
            </option>)}
          </select>
        </label>
      </div>
      {note && <div role="alert" className="notice warning">{t(locale,note)}</div>}
      {chosen.length!==activeSelected.length && <p role="status">{t(locale,"h16.sampling.removedUnavailable")}</p>}
      <div className="actions flexwrap">{activeSelected.map(id=>{
        const candidate=candidates.find(entry=>entry.id===id)!;
        return <div key={id}>
          <input type="hidden" name="designated_item_id" value={id} />
          <button type="button" className="button sm" onClick={()=>{setChosen(current=>current.filter(value=>value!==id));onSelectionChange();}}
            aria-label={t(locale,"h16.sampling.removeCandidate",{code:candidate.code})}>
            <bdi translate="no">{candidate.code}</bdi> ×
          </button>
        </div>;
      })}</div>
    </>:<Empty>{t(locale,"h16.sampling.noCandidates")}</Empty>}
  </fieldset>;
}

function SkuAllocationFields({line}:{line:Row}) {
  const {locale}=useLocale();
  const candidates:Row[]=line.eligible_candidates ?? [];
  const summaries:Row[]=line.sku_breakdown ?? [];
  const available=new Map<string,number>();
  for (const row of candidates) {
    const sku=String(row.sku_key);
    available.set(sku,(available.get(sku)??0)+1);
  }
  const keys=new Set([...summaries.map(row=>String(row.sku_key)),...available.keys()]);
  return <fieldset className="card">
    <legend>{t(locale,"h16.sampling.skuFields")}</legend>
    {keys.size ? <div className="fields two">{[...keys].map(key=>{
      const summary=summaries.find(row=>row.sku_key===key);
      const count=available.get(key)??0;
      return <div key={key}>
        <label><bdi translate="no">{key}</bdi> · {t(locale,"h16.sampling.skuFieldQty")}
          <input name={`sku_qty_${key}`} type="number" min={0} max={Math.min(count,500)} step={1} disabled={count===0} />
        </label>
        <p className="small">{t(locale,"h16.sampling.skuFieldCounts",{
          available:count, selected:summary?.selected??0, custody:summary?.uninspected??0,
        })}</p>
      </div>;
    })}</div>:<Empty>{t(locale,"h16.sampling.noCandidates")}</Empty>}
  </fieldset>;
}

const replacementReasons = {
  damaged:"h16.sampling.replaceDamaged",
  lost:"h16.sampling.replaceLost",
  uninspectable:"h16.sampling.replaceUninspectable",
  wrong_item:"h16.sampling.replaceWrong",
} as const;

function SamplingPlanMaintenance({plan,line,actor,current,onChange}:{plan:Row;line:Row;actor:Actor;current:boolean;
  onChange:(notice:SamplingNotice)=>void}) {
  const {locale}=useLocale();
  const reportDenial=useReportAccessDenial();
  const detail=useLoad(`/staff/sampling-plans/${plan.id}`,{clearOnDenied:true});
  const [originalId,setOriginalId]=useState("");
  const [expandScope,setExpandScope]=useState(false);
  const canApprove=actor.roles.includes("warehouse_admin")||actor.roles.includes("super_admin");
  const [replace,setReplace]=useState(false);
  const [cancel,setCancel]=useState(false);
  const format=(cause:unknown)=>samplingError(locale,cause,"write");
  const loaded=detail.data;
  const model=loaded && loaded.plan?.id===plan.id && loaded.plan.order_line_id===line.order_line_id ? loaded : undefined;
  const ready=current&&!detail.error&&!detail.refreshing&&!!model;
  useEffect(()=>{
    if (detail.errorCause instanceof RequestError && detail.errorCause.status===401) reportDenial(detail.errorCause);
  },[detail.errorCause,reportDenial]);
  const originals:Row[]=(model?.items??[]).filter((item:Row)=>["selected_for_inspection","replacement_in"].includes(item.selection_role));
  const original=originals.find(item=>item.warehouse_item_id===originalId);
  const selectedSku=String(original?.sku_key??"").trim().toUpperCase();
  const candidates:Row[]=(line.eligible_candidates??[]).filter((candidate:Row)=>!!original && candidate.id!==original.warehouse_item_id &&
    (canApprove&&expandScope || (selectedSku!=="" && String(candidate.sku_key??"").trim().toUpperCase()===selectedSku)));
  const status=model?.plan.status;
  const writable=ready&&(status==="locked"||status==="compiled");
  return <div className="card">
    <h4>{t(locale,"h16.sampling.manageVersion",{version:plan.plan_version})}</h4>
    {detail.refreshing && <p role="status">{t(locale,"h16.sampling.loading")}</p>}
    {detail.error && <>
      <ErrorBlock error={samplingError(locale,detail.errorCause,"read")} />
      <button type="button" className="button sm" onClick={detail.reload}>{t(locale,"h16.sampling.reload")}</button>
    </>}
    {model && <>
      <p className="small">{t(locale,canApprove?"h16.sampling.scopeForSupervisor":"h16.sampling.inScopeOnly")}</p>
      <div className="actions flexwrap">
        <button type="button" className="button sm" disabled={!writable} aria-expanded={replace}
          onClick={()=>{setReplace(value=>!value);setCancel(false);}}>{t(locale,"h16.sampling.replace")}</button>
        <button type="button" className="button sm" disabled={!writable} aria-expanded={cancel}
          onClick={()=>{setCancel(value=>!value);setReplace(false);}}>{t(locale,"h16.sampling.cancel")}</button>
      </div>
      {replace && <Form idempotent disabled={!writable} submitDisabled={!original||!candidates.length}
        label={t(locale,"h16.sampling.confirmReplacement")} formatError={format} run={async(f,key)=>{
          const replacementId=text(f,"replacement_item_id");
          if(!original||!candidates.some(candidate=>candidate.id===replacementId))throw new SamplingInputError("h16.sampling.replacementUnavailable");
          const note=text(f,"reason_note").trim();
          if(note.length<4)throw new SamplingInputError("h16.sampling.reasonRequired");
          const response=await request(`/staff/sampling-plans/${plan.id}/replace`,"POST",{
            original_item_id:original.warehouse_item_id,replacement_item_id:replacementId,
            reason_code:text(f,"reason_code"),reason_note:note,
            same_approved_scope:!expandScope,
            ...(canApprove&&expandScope&&f.get("approve_scope_change")==="on"?{supervisor_approved_by:actor.id}:{}),
          },key);
          if(response?.plan?.id!==plan.id||!response?.replacements?.some((event:Row)=>
            event.original_item_id===original.warehouse_item_id&&event.replacement_item_id===replacementId))throw new Error();
          setReplace(false);setOriginalId("");setExpandScope(false);detail.reload();
          onChange({key:"h16.sampling.replacedResult",params:{version:plan.plan_version}});
        }}>
        {canApprove && <label className="check">
          <input type="checkbox" checked={expandScope} onChange={event=>setExpandScope(event.target.checked)} />
          {t(locale,"h16.sampling.proposeSupervisor")}
        </label>}
        <div className="fields two">
          <label>{t(locale,"h16.sampling.oldSample")}
            <select value={originalId} onChange={event=>setOriginalId(event.target.value)} required>
              <option value="">{t(locale,"h16.sampling.chooseCandidate")}</option>
              {originals.map(item=><option key={item.warehouse_item_id} value={item.warehouse_item_id}>
                {item.item_code} · {item.sku_key}
              </option>)}
            </select>
          </label>
          <Select key={`${originalId}:${expandScope}`} label={t(locale,"h16.sampling.newSample")} name="replacement_item_id"
            choices={candidates.map(item=>({id:item.id,label:`${item.code} · ${item.package_code??"—"} · ${item.sku_key}`}))} />
        </div>
        {original&&!candidates.length&&<p role="status">{t(locale,"h16.sampling.replacementUnavailable")}</p>}
        <Select label={t(locale,"h16.sampling.replacementReasonCode")} name="reason_code"
          choices={Object.entries(replacementReasons).map(([id,key])=>({id,label:t(locale,key)}))} />
        <label>{t(locale,"h16.sampling.replacementNote")}<textarea name="reason_note" minLength={4} maxLength={1000} required /></label>
        {canApprove&&expandScope&&<label className="check">
          <input type="checkbox" name="approve_scope_change" required />{t(locale,"h16.sampling.confirmSupervisor")}
        </label>}
      </Form>}
      {cancel && <Form idempotent disabled={!writable} label={t(locale,"h16.sampling.confirmCancellation")} formatError={format} run={async(f,key)=>{
        const reason=text(f,"reason").trim();
        if(reason.length<4)throw new SamplingInputError("h16.sampling.reasonRequired");
        const result=await request(`/staff/sampling-plans/${plan.id}/cancel`,"POST",{reason},key);
        if(result?.plan?.id!==plan.id||result.plan.status!=="cancelled")throw new Error();
        setCancel(false);detail.reload();
        onChange({key:"h16.sampling.cancelledResult",params:{version:plan.plan_version}});
      }}>
        <label>{t(locale,"h16.sampling.cancellationReason")}<textarea name="reason" minLength={4} maxLength={1000} required /></label>
      </Form>}
      {(model.replacements??[]).length>0 && <Table
        headers={[t(locale,"h16.sampling.oldSample"),t(locale,"h16.sampling.newSample"),t(locale,"h16.sampling.replacementNote")]}
        rows={model.replacements.map((entry:Row)=>[
          <bdi translate="no">{entry.original_item_code}</bdi>,<bdi translate="no">{entry.replacement_item_code}</bdi>,
          <bdi translate="no">{entry.reason_note}</bdi>,
        ])} />}
    </>}
  </div>;
}

export function WarehouseSamplingSection({ packageId, actor, receiptReadVersion }: {
  packageId: string; actor: Actor; receiptReadVersion?: number;
}) {
  const { locale } = useLocale();
  const [cartonTask, setCartonTask] = useState<Row | null>(null);
  const reportDenial = useReportAccessDenial();
  const ctxLoad = useLoad(packageId ? `/staff/sampling-plans/context?package_id=${packageId}` : null, { clearOnDenied: true, refreshKey: receiptReadVersion });
  useEffect(() => {
    const cause = ctxLoad.errorCause;
    if (cause instanceof RequestError && (cause.status === 401 || cause.status === 403)) reportDenial(cause);
  }, [ctxLoad.errorCause, reportDenial]);
  const [selectedOrderLineId, setSelectedOrderLineId] = useState("");
  const [mode, setMode] = useState("lock");
  const [method, setMethod] = useState("full");
  const [previewRead, setPreviewRead] = useState<{scope:string;data:Row}|null>(null);
  const [criteriaVersion,setCriteriaVersion]=useState(0);
  const invalidatePreview=()=>setCriteriaVersion(version=>version+1);
  const [reconcileData, setReconcileData] = useState<Row | null>(null);
  const [reconcileDenied, setReconcileDenied] = useState<string | null>(null);
  const reconcileRequest = useRef(0);
  const [samplingMsg, setSamplingMsg] = useState<SamplingNotice | null>(null);
  const [maintenancePlan,setMaintenancePlan]=useState<string|null>(null);
  const [videoHold,setVideoHold] = useState<{plan:string;task?:string;review?:Row}|null>(null);
  const current = !!ctxLoad.data && !ctxLoad.refreshing && !ctxLoad.error && !ctxLoad.denied && !ctxLoad.interrupted;
  const canReview = current && actor.roles.some(r=>r==="warehouse_admin" || r==="super_admin");
  const canWrite = actor.roles.some((r) => ["receiver", "warehouse_admin", "super_admin"].includes(r));
  const lines: Row[] = ctxLoad.denied ? [] : (ctxLoad.data as Row | undefined)?.lines ?? [];
  const activeLine = lines.find((l) => l.order_line_id === selectedOrderLineId) ?? lines[0] ?? null;
  const previewScope=JSON.stringify([packageId,activeLine?.order_line_id,receiptReadVersion,ctxLoad.loadedVersion,
    criteriaVersion,method,mode]);
  const previewData=current&&previewRead?.scope===previewScope?previewRead.data:null;
  const maintainedPlan:Row|undefined=activeLine?.plans?.find((plan:Row)=>plan.id===maintenancePlan);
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
                {ln.receiving_review_pending_qty > 0 && <small>{t(locale,"h16.sampling.receivingReviewCounts",{count:ln.receiving_review_pending_qty})}</small>}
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
                    setMethod("full");
                    setMaintenancePlan(null);
                    setVideoHold(null);
                    setSamplingMsg(null);
                    setPreviewRead(null);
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
              <div onChange={invalidatePreview}>
              <Form
                key={activeLine.order_line_id}
                label={t(locale, mode === "preview" ? "h16.sampling.runPreview" : "h16.sampling.runLock", { order: activeLine.order_public_no })}
                disabled={!current}
                clearErrorKey={mode === "preview" ? 1 : 0}
                formatError={mode === "preview" ? formatReadError : formatWriteError}
                run={async (f) => {
                  setSamplingMsg(null);
                  setPreviewRead(null);
                  const actionMode = text(f, "action_mode") || "lock";
                  const method = text(f, "selection_method") || "full";
                  const seed = text(f, "selection_seed").trim();
                  const targetQtyStr = text(f, "target_qty").trim();
                  const pctStr = text(f, "percentage").trim();
                  const allowPartial = f.get("allow_partial_batch") === "on";
                  const candidates: Row[] = activeLine.eligible_candidates ?? [];
                  const candidateIds = new Set(candidates.map(candidate => String(candidate.id)));
                  const designatedIds = f.getAll("designated_item_id").map(String);
                  const skuKeys = [...new Set(candidates.map(candidate => String(candidate.sku_key)))];
                  const skuAllocations = skuKeys.flatMap(sku_key => {
                    const quantity = text(f, `sku_qty_${sku_key}`);
                    return quantity === "" ? [] : [{ sku_key, qty: Number(quantity) }];
                  });
                  if (method === "designated_samples" && (!designatedIds.length ||
                    designatedIds.some(id => !candidateIds.has(id)))) throw new SamplingInputError("h16.sampling.selectAtLeastOne");
                  if (method === "per_sku" && (!skuAllocations.some(entry => entry.qty > 0) ||
                    skuAllocations.some(entry => !Number.isSafeInteger(entry.qty) || entry.qty < 0 ||
                      entry.qty > candidates.filter(candidate => String(candidate.sku_key) === entry.sku_key).length))) {
                    throw new SamplingInputError("h16.sampling.invalidSkuAllocation");
                  }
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
                  if (method === "per_sku") payload.sku_allocations = skuAllocations;
                  if (method === "designated_samples") payload.designated_item_ids = designatedIds;
                  if (actionMode === "preview") {
                    const prev = (await request("/staff/sampling-plans/preview", "POST", payload)) as Row;
                    if (prev.order_line_id !== activeLine.order_line_id || prev.preview !== true) throw new Error();
                    setPreviewRead({scope:previewScope,data:prev});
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
                  <label>{t(locale, "h16.sampling.method")}
                    <select name="selection_method" value={method} onChange={event => {
                      setMethod(event.target.value);
                      setSamplingMsg(null);
                      setPreviewRead(null);
                    }}>
                      {Object.entries(methods).map(([id,key]) => <option value={id} key={id}>{t(locale,key)}</option>)}
                    </select>
                  </label>
                </div>
                <div className="fields three">
                  <Field name="target_qty" label={t(locale, "h16.sampling.target")} type="number" min={1} required={false} />
                  <Field name="percentage" label={t(locale, "h16.sampling.pct")} type="number" min={1} max={100} required={false} />
                  <Field name="selection_seed" label={t(locale, "h16.sampling.seed")} required={false} />
                </div>
                {method === "designated_samples" && <SamplingCandidatePicker candidates={activeLine.eligible_candidates ?? []}
                  disabled={!current} onSelectionChange={invalidatePreview} />}
                {method === "per_sku" && <SkuAllocationFields line={activeLine} />}
                <label className="check" style={{ marginBottom: 8 }}>
                  <input type="checkbox" name="allow_partial_batch" /> {t(locale, "h16.sampling.partial")}
                </label>
                {(activeLine.service_type === "compare" || activeLine.service_type === "reference_match") &&
                  <p className="small">{t(locale, "h16.sampling.completeGroup")}</p>}
              </Form>
              </div>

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
                        <button type="button" className="button sm" disabled={!current} aria-expanded={maintenancePlan===p.id}
                          onClick={()=>setMaintenancePlan(open=>open===p.id?null:p.id)}>
                          {t(locale,"h16.sampling.planOperations")}
                        </button>
                      </div>,
                    ])}
                  />
                )}
                {maintainedPlan && <SamplingPlanMaintenance key={maintainedPlan.id}
                  plan={maintainedPlan} line={activeLine} actor={actor} current={current}
                  onChange={notice=>{setSamplingMsg(notice);setVideoHold(null);ctxLoad.reload();}} />}
              </div>
            </div>
          )}

          {current&&mode==="preview"&&previewRead&&!previewData&&<p role="status">{t(locale,"h16.sampling.previewOutdated")}</p>}
          {previewData && previewData.order_line_id === activeLine?.order_line_id && (
            <StatusBanner tone="info" title={t(locale, "h16.sampling.previewTitle")}>
              <p role="status">{t(locale,"h16.sampling.previewed",{selected:previewData.selected_qty,custody:previewData.uninspected_qty})}</p>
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
