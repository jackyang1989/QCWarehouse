"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toLegacyDbLocale } from "../packages/core/locale-contract";
import { sanitizeSvgPure } from "../packages/core/svg-sanitizer-pure";
import { EvidencePhotoEditorModal } from "./evidence-photo-editor";
import { PaidScopeRecovery } from "./warehouse-paid-scope-recovery";
import { OperationNotes } from "./operation-notes";
import { PcCaptureConsole } from "./pc-capture-console";
import { useLocale } from "./locale-context";
import layout from "./warehouse-inspection.module.css";
import {
  Action,
  DefectAnnotator,
  type DefectAnnotation,
  Empty,
  ErrorBlock,
  Field,
  Form,
  Panel,
  request,
  RequestError,
  Select,
  Tag,
  text,
  upload,
  useLoad,
  type Row,
} from "./ui";

type OfflineQueueItem = {
  client_seq: number;
  revision: number;
  active_camera_preset_code?: string | null;
  results: Array<Record<string, unknown>>;
  created_at: string;
};

type OfflineQueueStore = {
  next_seq: number;
  pending: OfflineQueueItem[];
};

const TOLERANCE_COLORS: Record<string, string> = {
  pending: "#64748b",
  pass: "#16a34a",
  warning: "#d97706",
  fail: "#dc2626",
  recorded: "#2563eb",
};

const TOLERANCE_TAGS: Record<string, "gray" | "green" | "yellow" | "red" | "blue"> = {
  pending: "gray",
  pass: "green",
  warning: "yellow",
  fail: "red",
  recorded: "blue",
};

function readOfflineQueue(storageKey: string): OfflineQueueStore {
  if (typeof window === "undefined") return { next_seq: 1, pending: [] };
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return { next_seq: 1, pending: [] };
    const parsed = JSON.parse(raw) as Partial<OfflineQueueStore>;
    return {
      next_seq: typeof parsed.next_seq === "number" && parsed.next_seq >= 1 ? parsed.next_seq : 1,
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
    };
  } catch {
    return { next_seq: 1, pending: [] };
  }
}

function writeOfflineQueue(storageKey: string, store: OfflineQueueStore) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors in restricted browser modes
  }
}

function formatStateLabel(state: string): string {
  const map: Record<string, string> = {
    PENDING: "待就绪",
    READY: "待领取",
    ASSIGNED: "已派单",
    IN_PROGRESS: "检查中",
    SUBMITTED: "已提交复核",
    QA_APPROVED: "复核通过",
    VOID: "已作废",
  };
  return map[state] ?? state;
}

const piecePackagingFields = [
  ["folding", "折叠方式", "Folding method"],
  ["protection", "防护包装", "Protective packaging"],
  ["polybag", "透明袋、透气孔和警示", "Polybag, ventilation and warnings"],
  ["label", "包装标签与条码", "Packaging label and barcode"],
  ["accessories", "随包配件", "Enclosed accessories"],
] as const;

export function ThreeColumnInspectionWorkbench({ id, actor }: { id: string; actor: Row }) {
  const { locale } = useLocale();
  const { data, error, reload } = useLoad(`/staff/inspection-tasks/${id}`);
  const storageKey = `qcw_wb_queue_${actor?.id ?? "staff"}_${id}`;

  const [selectedPointId, setSelectedPointId] = useState<string | null>(null);
  const [editingEvidenceId, setEditingEvidenceId] = useState<string | null>(null);
  const [editorMediaList, setEditorMediaList] = useState<Row[]>([]);
  const [activeViewKey, setActiveViewKey] = useState<string | null>(null);
  const [centerTab, setCenterTab] = useState<"diagram" | "spec" | "reference" | "camera">("diagram");
  const [checkFilter, setCheckFilter] = useState<"all" | "pending" | "issue" | "done">("all");
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [photoSlotError,setPhotoSlotError]=useState("");
  const [uploadingPhotoSlot,setUploadingPhotoSlot]=useState<string|null>(null);
  const [draftVisual, setDraftVisual] = useState<Record<string, Record<string, string>>>({});
  const [draftNotesZh, setDraftNotesZh] = useState<Record<string, string>>({});
  const [draftStatuses, setDraftStatuses] = useState<Record<string, string>>({});
  const [draftReasons, setDraftReasons] = useState<Record<string, string>>({});
  const [draftSeverities, setDraftSeverities] = useState<Record<string, string>>({});
  const [draftParts, setDraftParts] = useState<Record<string, string>>({});
  const [draftUncertain, setDraftUncertain] = useState<Record<string, boolean>>({});
  const [draftEvidenceIds, setDraftEvidenceIds] = useState<Record<string, string[]>>({});
  const [annotationsByKey, setAnnotationsByKey] = useState<Record<string, DefectAnnotation[]>>({});
  const [translationEdits, setTranslationEdits] = useState<Record<string, string>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [offlineStore, setOfflineStore] = useState<OfflineQueueStore>(() => readOfflineQueue(storageKey));

  const rightInputRefs = useRef<Record<string, HTMLInputElement | HTMLSelectElement | null>>({});

  useEffect(() => {
    setOfflineStore(readOfflineQueue(storageKey));
  }, [storageKey]);

  const pointsState = useMemo<Row[]>(
    () => (Array.isArray(data?.measurement_diagram_state?.points_state) ? data.measurement_diagram_state.points_state : []),
    [data],
  );
  const diagramViews = useMemo<Row[]>(
    () => (Array.isArray(data?.measurement_diagram?.views) ? data.measurement_diagram.views : []),
    [data],
  );
  const diagramPoints = useMemo<Row[]>(
    () => (Array.isArray(data?.measurement_diagram?.points) ? data.measurement_diagram.points : []),
    [data],
  );
  const cameraPresets = useMemo<Row[]>(
    () => (Array.isArray(data?.measurement_diagram?.camera_presets) ? data.measurement_diagram.camera_presets : []),
    [data],
  );

  useEffect(() => {
    if (!activeViewKey && diagramViews.length > 0) {
      setActiveViewKey(String(diagramViews[0].view_key));
    }
  }, [activeViewKey, diagramViews]);

  const paidScopeBlocked = data?.line_attributes?.paid_scope_blocked?.some((code:string) => data.compiled_modules?.includes(code));
  const writable = Boolean(data?.can_resume && !paidScopeBlocked && actor.roles?.includes("inspector"));
  const canStart = Boolean(data?.can_claim && actor.roles?.includes("inspector"));

  const focusRightCheck = useCallback((pointId: string, checkKey?: string | null) => {
    setSelectedPointId(pointId);
    const keyCandidates = [
      checkKey ? `main:${checkKey}` : "",
      `main:${pointId}`,
      checkKey ?? "",
      pointId,
    ].filter(Boolean);
    for (const k of keyCandidates) {
      const el = rightInputRefs.current[k];
      if (el) {
        el.focus();
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        return;
      }
    }
    const matchingKey = Object.keys(rightInputRefs.current).find((k) =>
      k.endsWith(`:${checkKey ?? pointId}`) || k.endsWith(`:${pointId}`),
    );
    if (matchingKey && rightInputRefs.current[matchingKey]) {
      rightInputRefs.current[matchingKey]?.focus();
      rightInputRefs.current[matchingKey]?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, []);

  const persistAutosavePayload = useCallback(
    async (resultsPayload: Array<Record<string, unknown>>, cameraPresetOverride?: string | null) => {
      if (!data || !writable) return;
      const currentQueue = readOfflineQueue(storageKey);
      const nextSeq = Math.max(currentQueue.next_seq, Number(data.last_sync_client_seq ?? 0) + 1);
      const item: OfflineQueueItem = {
        client_seq: nextSeq,
        revision: Number(data.revision),
        ...(cameraPresetOverride !== undefined ? { active_camera_preset_code: cameraPresetOverride } : {}),
        results: resultsPayload,
        created_at: new Date().toISOString(),
      };
      try {
        setSaveError(null);
        const res = await request(`/staff/inspection-tasks/${id}/autosave`, "POST", {
          revision: item.revision,
          client_seq: item.client_seq,
          active_camera_preset_code: item.active_camera_preset_code,
          results: item.results,
        });
        const updatedStore: OfflineQueueStore = { next_seq: nextSeq + 1, pending: currentQueue.pending };
        writeOfflineQueue(storageKey, updatedStore);
        setOfflineStore(updatedStore);
        setStatusMessage(`已自动保存 (seq #${res.last_sync_client_seq ?? nextSeq})`);
        reload();
      } catch (e) {
        if (e instanceof RequestError && typeof e.status === "number" && e.status >= 400 && e.status < 500) {
          setSaveError(e.message);
          throw e;
        }
        const queuedStore: OfflineQueueStore = {
          next_seq: nextSeq + 1,
          pending: [...currentQueue.pending, item],
        };
        writeOfflineQueue(storageKey, queuedStore);
        setOfflineStore(queuedStore);
        setSaveError("网络或服务端暂不可用，测量草稿已暂存本地队列，联网后点击同步即可按序幂等补传。");
      }
    },
    [data, id, reload, storageKey, writable],
  );

  const flushOfflineQueue = useCallback(async () => {
    if (!data || !writable) return;
    const queue = readOfflineQueue(storageKey);
    if (queue.pending.length === 0) return;
    let currentRev = Number(data.revision);
    const remaining: OfflineQueueItem[] = [];
    for (let i = 0; i < queue.pending.length; i += 1) {
      const entry = queue.pending[i]!;
      try {
        const res = await request(`/staff/inspection-tasks/${id}/autosave`, "POST", {
          revision: currentRev,
          client_seq: entry.client_seq,
          active_camera_preset_code: entry.active_camera_preset_code,
          results: entry.results,
        });
        if (res.task?.revision) currentRev = Number(res.task.revision);
      } catch (e) {
        remaining.push(entry, ...queue.pending.slice(i + 1));
        setSaveError(e instanceof Error ? e.message : "离线队列同步中断，请刷新任务版本后重试。");
        break;
      }
    }
    const nextStore: OfflineQueueStore = { next_seq: queue.next_seq, pending: remaining };
    writeOfflineQueue(storageKey, nextStore);
    setOfflineStore(nextStore);
    if (remaining.length === 0) setStatusMessage("离线队列已全部幂等同步完成。");
    reload();
  }, [data, id, reload, storageKey, writable]);

  if (error) return <ErrorBlock error={error} />;
  if (!data) return <div className="panel">正在加载专业三栏质检台…</div>;

  const allChecks: Row[] = Array.isArray(data.content?.checks) ? data.content.checks : [];
  const translationsByResult = new Map<string, Row>();
  for (const tr of Array.isArray(data.result_translations) ? data.result_translations : []) {
    translationsByResult.set(String(tr.result_id), tr);
  }
  const pointsStateMap = new Map<string, Row>();
  for (const ps of pointsState) {
    pointsStateMap.set(String(ps.check_key), ps);
    pointsStateMap.set(String(ps.point_id), ps);
  }

  const currentView = diagramViews.find((v) => v.view_key === activeViewKey) ?? diagramViews[0] ?? null;
  const viewPoints = currentView
    ? diagramPoints.filter((p) => p.view_key === currentView.view_key)
    : diagramPoints;
  const rawViewSvg =
    typeof currentView?.svg === "string" && currentView.svg.trim()
      ? currentView.svg
      : typeof currentView?.svg_markup === "string" && currentView.svg_markup.trim()
        ? currentView.svg_markup
        : "";
  const sanitizedView = rawViewSvg ? sanitizeSvgPure(rawViewSvg) : null;

  const saveSingleCheck = async (
    compId: string,
    chk: Row,
    attemptsCount: number,
    nextFocusKey: string | null,
  ) => {
    const rowKey = `${compId}:${chk.key}`;
    setSavingKey(rowKey);
    try {
      const status = draftStatuses[rowKey] ?? "RECORDED";
      const rawVal = draftValues[rowKey];
      const noteZh = draftNotesZh[rowKey]?.trim();
      const reason = draftReasons[rowKey]?.trim();
      const severity = draftSeverities[rowKey] || undefined;
      const partCode = draftParts[rowKey] || undefined;
      const uncertain = Boolean(draftUncertain[rowKey]);
      const annotations = annotationsByKey[rowKey];
      const evidenceIds = draftEvidenceIds[rowKey] ?? [];
      const visual = draftVisual[rowKey] ?? {};
      const previous = chk.limit_en !== undefined
        ? (data.results ?? []).find((row: Row) => row.item_key === chk.key && row.component === compId && row.is_final)
        : undefined;

      let typedValue: unknown = undefined;
      if (status === "RECORDED") {
        if (chk.type === "number") {
          const parsed = Number(rawVal);
          if (rawVal === undefined || rawVal === "" || Number.isNaN(parsed)) {
            setSaveError(`请先输入 ${chk.zh ?? chk.label} 的有效数值。`);
            return;
          }
          typedValue = parsed;
        } else {
          typedValue = rawVal ?? previous?.typed_value ?? "";
        }
      }

      const details: Record<string, unknown> = {
        ...(noteZh ? { note_zh: noteZh, note: noteZh } : {}),
        ...(severity ? { severity } : {}),
        ...(partCode ? { part_code: partCode } : {}),
        ...(uncertain ? { uncertain: true } : {}),
        ...(annotations && annotations.length > 0 ? { annotations } : {}),
      };
      if (status === "RECORDED" && chk.visual_input === "color_conditions") {
        const last = previous?.details?.color_conditions;
        details.color_conditions = { lighting: visual.lighting ?? last?.lighting, background: visual.background ?? last?.background,
          exposure: visual.exposure ?? last?.exposure, white_balance: visual.white_balance ?? last?.white_balance };
      }
      if (status === "RECORDED" && chk.visual_input === "label_transcription") {
        const last = previous?.details?.label_transcription;
        const labelStatus = visual.label_status ?? last?.status ?? "readable";
        details.label_transcription = labelStatus === "readable" ? { status: labelStatus, text: visual.label_text ?? last?.text } : { status: labelStatus };
      }
      if (status === "RECORDED" && chk.visual_input === "functional_test") {
        const last = previous?.details?.functional_test;
        const cycles = visual.cycles ?? last?.cycles;
        details.functional_test = { tested_components: visual.tested_components ?? last?.tested_components,
          cycles: cycles === undefined ? undefined : Number(cycles) };
      }

      if (status === "RECORDED" && chk.visual_input === "piece_packaging") {
        details.piece_packaging = Object.fromEntries(piecePackagingFields.map(([key]) =>
          [key, visual[key] ?? previous?.details?.piece_packaging?.[key]],
        ));
      }
      if (status === "RECORDED" && chk.visual_input === "carton_observation") {
        const last = previous?.details?.carton_observation;
        const quantity = visual.packed_quantity ?? last?.packed_quantity;
        details.carton_observation = { shipping_mark: visual.shipping_mark ?? last?.shipping_mark,
          packed_quantity: quantity === "" || quantity === undefined ? undefined : Number(quantity),
          condition: visual.condition ?? last?.condition };
      }

      const itemPayload: Record<string, unknown> = {
        item_key: chk.key,
        component: compId,
        attempt: attemptsCount + 1,
        status,
        method: chk.method,
        is_final: true,
        ...(typedValue !== undefined ? { typed_value: typedValue } : {}),
        ...(status === "RECORDED" && chk.unit ? { unit: chk.unit } : {}),
        ...(reason ? { reason } : {}),
        ...(evidenceIds.length > 0 ? { evidence_ids: evidenceIds } : {}),
        ...(Object.keys(details).length > 0 ? { details } : {}),
      };

      await persistAutosavePayload([itemPayload]);
      if (nextFocusKey && rightInputRefs.current[nextFocusKey]) {
        rightInputRefs.current[nextFocusKey]?.focus();
      }
    } finally {
      setSavingKey(null);
    }
  };

  const completeness = data.completeness ?? { ok: false, missing: [] };
  const openExceptions = (Array.isArray(data.task_exceptions) ? data.task_exceptions : []).filter(
    (ex: Row) => ex.status !== "resolved",
  );
  const summary = data.measurement_diagram_state?.summary ?? {
    total: 0,
    recorded: 0,
    pass: 0,
    warning: 0,
    fail: 0,
    pending: 0,
    retry_required: 0,
  };
  const canReviewScope = actor?.roles?.some((role:string) => ["warehouse_admin","reviewer","super_admin"].includes(role));
  const declared = data.declared_fields;
  const scopedModules: Row[] = Array.isArray(data.line_attributes?.module_coverages)
    ? data.line_attributes.module_coverages.filter((module: Row) => module.variant_allocations) : [];
  const assignedAddons = scopedModules.filter(module => data.compiled_modules?.includes(module.module_code));
  const colorLighting = (data.line_attributes?.visual_inspections ?? []).find((scope: Row) => scope.module_code === "M03")?.studio_light_description;

  const serviceTitle = typeof data.service_title === "string" ? data.service_title :
    data.service_title?.[locale] ?? data.service_title?.[toLegacyDbLocale(locale)] ?? data.service_title?.en;
  const workbenchTitle = data.carton_package_id
    ? (locale === "zh-CN" ? "入仓外箱检查" : "Received carton inspection")
    : (locale === "zh-CN" ? "专业三栏质检台" : "Inspection workbench");

  return (
    <section className={`workbench-shell ${layout.shell}`}>
      <div className="panel" style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0 }}>
            {workbenchTitle} · <span className="code">{data.public_no}</span>{(data.item_code ?? serviceTitle) && <> · {data.item_code ?? serviceTitle}</>}
          </h1>
          <div className="small muted" style={{ marginTop: 4 }}>
            收件码 <span className="code">{data.receiving_code ?? "—"}</span> · 库位{" "}
            <span className="code">{data.location_code ?? "—"}</span> · 版本 <span className="code">v{data.revision}</span> ·
            已自动保存 seq <span className="code">#{data.last_sync_client_seq ?? 0}</span>
            {data.workbench_autosave_at ? ` (${String(data.workbench_autosave_at).slice(0, 19)})` : ""}
          </div>
          {declared?.declared_variant_id && scopedModules.length > 0 && <div className="small" style={{ marginTop: 4 }}>
            {[declared.sku_code, declared.color_declared, declared.size_label].filter(Boolean).join(" · ")}
            {" · "}{assignedAddons.length > 0
              ? `本件加项：${assignedAddons.map(module => module.module_code).join("、")}`
              : "本件无按变体分配的加项"}
          </div>}
        </div>
        <div className="actions" style={{ alignItems: "center" }}>
          <Tag tone={data.state === "IN_PROGRESS" ? "blue" : data.state === "SUBMITTED" ? "green" : "yellow"}>
            {formatStateLabel(String(data.state))}
          </Tag>
          {!data.carton_package_id && <Tag tone={summary.fail > 0 ? "red" : summary.warning > 0 ? "yellow" : "green"}>
            量测点 {summary.recorded}/{summary.total} · 通过 {summary.pass} · 预警 {summary.warning} · 超差 {summary.fail}
          </Tag>}
          {canStart && !paidScopeBlocked && (
            <Action
              primary
              idempotent
              onSettled={reload}
              run={async key => {
                await request(`/staff/inspection-tasks/${id}/start`, "POST", { revision: Number(data.revision) }, key);
              }}
            >
              领取并开始质检
            </Action>
          )}
          <Link className="button" href="/wh/queue">{locale==="zh-CN"?"返回检查队列":"Inspection queue"}</Link>
          <Link className="button" href={`/wh/orders/${data.public_no}/inspect`}>
            同单任务调度视图
          </Link>
        </div>
      </div>

      {!writable&&!canStart&&<div className="notice" role="status">
        {locale==="zh-CN"?"检查结果只读":"Inspection results are read-only"}
        {data.assigned_elsewhere&&` · ${locale==="zh-CN"?"已由他人领取":"Assigned to another inspector"} ${data.assignee_name??""}`}
        {data.paused&&` · ${locale==="zh-CN"?"派工暂停、交接或关闭":"Dispatch paused, handing over or closed"} ${data.pause_reason??""}`}
        {data.order_blocks?.length>0&&` · ${data.order_blocks.join(" / ")}`}
        {data.blocked&&!paidScopeBlocked&&!data.order_blocks?.length&&!data.paused&&` · ${data.order_state}`}
      </div>}
      {(data.skill_ready===false||data.calibration_ready===false)&&<p className="notice warning">
        {locale==="zh-CN"?"本批次编译时资质或设备校准未齐。正式现场开工前须核实，不得将任务领取当作资质批准。":"Batch qualifications or calibration were incomplete at compilation. Claiming does not approve on-site work."}
      </p>}
      {paidScopeBlocked && <p role="alert" className="notice warning">{locale === "zh-CN"
        ? "已付范围缺少原始凭证，暂停质检。请仓管核查原单，由另一位复核人审批。"
        : "Original paid scope is missing. Warehouse and independent review are required before inspection."}</p>}
      {statusMessage && <div className="notice">{statusMessage}</div>}
      {saveError && <div className="panel" style={{ borderColor: "#dc2626", color: "#991b1b" }}>{saveError}</div>}

      <PcCaptureConsole
        inspectionTaskId={id}
        workstationId={data.workstation_id ?? null}
        checkpointCode={selectedPointId ?? null}
        presetCode={data.active_camera_preset_code ?? null}
        onSelectEvidence={async (evId) => {
          setSaveError(null);
          try {
            await request(`/staff/evidence/${evId}/links`, "POST", {
              entity_type: "inspection_task",
              entity_id: id,
              link_role: "qa_selected",
              reason: selectedPointId ? `workbench_checkpoint:${selectedPointId}` : "workbench_selected",
            });
            setStatusMessage(
              `已将服务端核验原件 ${evId} 通过媒体链路正式绑定到质检任务${selectedPointId ? ` (${selectedPointId})` : ""}。`,
            );
          } catch (err) {
            setSaveError(err instanceof Error ? err.message : "Failed to link evidence to inspection task");
          }
        }}
        onOpenEditor={(evId, list) => {
          setEditorMediaList(list);
          setEditingEvidenceId(evId);
        }}
      />

      {editingEvidenceId && (
        <EvidencePhotoEditorModal
          key={editingEvidenceId}
          evidenceId={editingEvidenceId}
          inspectionTaskId={id}
          evidenceList={editorMediaList}
          onSelectEvidenceId={(nextId) => setEditingEvidenceId(nextId)}
          onClose={() => {
            setEditingEvidenceId(null);
            reload();
          }}
        />
      )}

      <nav className={layout.jumps} aria-label={locale === "zh-CN" ? "质检工作区" : "Inspection sections"}>
        <a className="button sm" href="#inspection-samples">{locale === "zh-CN" ? "样品与扫码" : "Samples"}</a>
        <a className="button sm" href="#inspection-reference">{locale === "zh-CN" ? "点位与参考" : "Reference"}</a>
        <a className="button sm" href="#inspection-results">{locale === "zh-CN" ? "实测与证据" : "Results"}</a>
      </nav>
      <div className={`workbench-three-col ${layout.columns}`}>
        {/* LEFT COLUMN: Navigation, Scan-Switch, Sibling Samples & Instructions */}
        <div id="inspection-samples" className="wb-left-col" style={{ display: "grid", gap: 12 }}>
          <Panel title="1. 同单样品与扫码切换" subtitle="支持扫码实时切换同单其他件号 / 尺码任务。">
            <Form
              inline
              label="扫码定位样品"
              run={async (f) => {
                const hit = await request(
                  `/staff/inspection-tasks/lookup?${new URLSearchParams({
                    code: text(f, "item_scan"),
                    order_id: String(data.order_id),
                  })}`,
                );
                location.assign(`/wh/inspect/${hit.task_id}`);
              }}
            >
              <Field name="item_scan" label="扫描实物条码 (如 S39204)" />
            </Form>
            <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
              {(Array.isArray(data.sibling_tasks) ? data.sibling_tasks : []).map((st: Row) => (
                <Link
                  key={String(st.id)}
                  href={`/wh/inspect/${st.id}`}
                  className={st.id === id ? "button primary sm" : "button sm"}
                  style={{ justifyContent: "space-between", display: "flex", textAlign: "left" }}
                >
                  <span>
                    {st.item_code ?? `位置 #${st.position ?? ""}`}
                    {st.declared_fields?.size_label ? ` (${st.declared_fields.size_label})` : ""}
                    {st.location_code ? ` · ${st.location_code}` : ""}
                  </span>
                  <span>
                    {st.done_count ?? 0}项
                    {Number(st.issue_count ?? 0) > 0 ? ` · 异常${st.issue_count}` : ""}
                    {Number(st.unack_instruction_count ?? 0) > 0 ? ` · 待确认指令${st.unack_instruction_count}` : ""}
                  </span>
                </Link>
              ))}
            </div>
          </Panel>

          {((data.applied_instructions?.length ?? 0) > 0 || (data.pending_approved_instructions?.length ?? 0) > 0) && (
            <Panel title="生效追加指令与必读确认" subtitle="未确认已读的追加指令将阻断提交复核。">
              {(data.applied_instructions ?? []).map((ai: Row) => (
                <div key={String(ai.binding_id)} className="card" style={{ marginBottom: 8 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong className="code">{ai.instruction_public_no}</strong>
                    <Tag tone={ai.acknowledged_at ? "green" : "red"}>{ai.acknowledged_at ? "已确认已读" : "待确认已读"}</Tag>
                  </div>
                  <p className="small" style={{ margin: "6px 0" }}>
                    {ai.staff_translation_text || ai.original_text}
                  </p>
                  {ai.spec_diff_summary && (
                    <div className="small muted">{JSON.stringify(ai.spec_diff_summary)}</div>
                  )}
                  {!ai.acknowledged_at && (
                    <Action
                      primary
                      run={async () => {
                        await request(
                          `/staff/inspection-tasks/${id}/instructions/${String(ai.binding_id)}/acknowledge`,
                          "POST",
                          { expected_task_revision: Number(data.revision) },
                        );
                        reload();
                      }}
                    >
                      确认已读该追加指令
                    </Action>
                  )}
                </div>
              ))}
              {(data.pending_approved_instructions ?? []).map((pi: Row) => (
                <div key={String(pi.id)} className="notice" style={{ marginTop: 6 }}>
                  <strong>待应用指令 {pi.public_no}：</strong>
                  <div className="small">{pi.staff_translation_text || pi.original_text}</div>
                </div>
              ))}
            </Panel>
          )}

          {data.customer_notes && (
            <Panel title="客户订单备注">
              <p className="small" style={{ margin: 0 }}>{data.customer_notes}</p>
            </Panel>
          )}

          <OperationNotes
            notes={data.operation_notes ?? []}
            reload={reload}
            writePath={
              data.state !== "VOID" &&
              (data.assignee_id === actor.id ||
                actor.roles?.some((r: string) => ["reviewer", "warehouse_admin", "super_admin"].includes(r)))
                ? `/staff/inspection-tasks/${id}/operation-notes`
                : undefined
            }
          />
        </div>

        {/* CENTER COLUMN: Interactive SVG Garment Diagram + Size-Chart Spec + Reference + Camera Presets */}
        {/* IMPORTANT INVARIANT: ZERO numeric measurement <input> elements in this center column; right column is the single authoritative numeric input. */}
        <div id="inspection-reference" className="wb-center-col" style={{ display: "grid", gap: 12 }}>
          <Panel
            title="2. 交互式标准测量点位图与参考区"
            subtitle="点击图示量测点位，跳转并高亮第 3 区对应的实测录入框。"
          >
            <div className="actions" style={{ marginBottom: 10 }}>
              {(
                [
                  ["diagram", "互动测量图 (SVG)"],
                  ["spec", "尺码规格基准 (Spec)"],
                  ["reference", "参考图/采购凭证"],
                  ["camera", "机位预设与拍照提示"],
                ] as const
              ).map(([tabKey, tabLabel]) => (
                <button
                  key={tabKey}
                  type="button"
                  className={centerTab === tabKey ? "button sm primary" : "button sm"}
                  onClick={() => setCenterTab(tabKey)}
                >
                  {tabLabel}
                </button>
              ))}
            </div>

            {centerTab === "diagram" && (
              <div>
                {diagramViews.length > 0 && (
                  <div className="actions" style={{ marginBottom: 8 }}>
                    {diagramViews.map((v: Row) => (
                      <button
                        key={String(v.view_key)}
                        type="button"
                        className={activeViewKey === v.view_key ? "button sm primary" : "button sm"}
                        onClick={() => setActiveViewKey(String(v.view_key))}
                      >
                        {v.label_zh ?? v.label_en ?? v.view_key}
                      </button>
                    ))}
                  </div>
                )}

                {currentView ? (
                  <div
                    style={{
                      position: "relative",
                      border: "1px solid #cbd5e1",
                      borderRadius: 8,
                      overflow: "hidden",
                      background: "#f8fafc",
                      padding: sanitizedView?.ok ? 0 : 8,
                    }}
                  >
                    {sanitizedView ? (
                      sanitizedView.ok ? (
                        <div className={layout.diagram} dangerouslySetInnerHTML={{ __html: sanitizedView.value.svg }} />
                      ) : (
                        <div style={{ padding: 16, color: "#b91c1c" }}>SVG 视图安全校验失败：{sanitizedView.message}</div>
                      )
                    ) : null}
                    <svg
                      viewBox={String(
                        sanitizedView?.ok ? sanitizedView.value.viewBox : currentView.viewBox ?? `0 0 ${Number(currentView.width ?? 520)} ${Number(currentView.height ?? 360)}`,
                      )}
                      style={
                        sanitizedView?.ok
                          ? { position: "absolute", inset: 0, width: "100%", height: "100%", display: "block" }
                          : { width: "100%", maxHeight: 420, display: "block" }
                      }
                      role="img"
                      aria-label={String(currentView.label_zh ?? "Interactive garment measurement SVG")}
                    >
                      {!rawViewSvg && (
                        <rect x="20" y="20" width="360" height="460" rx="16" fill="#ffffff" stroke="#94a3b8" strokeDasharray="6 4" />
                      )}

                      {viewPoints.map((pt: Row) => {
                        const stateRow = pointsStateMap.get(String(pt.point_id));
                        const statusKey = String(stateRow?.tolerance_status ?? "pending");
                        const strokeColor = TOLERANCE_COLORS[statusKey] ?? "#64748b";
                        const isSelected = selectedPointId === pt.point_id;
                        const labelX = Number(pt.label_x ?? pt.start_x ?? 0);
                        const inward = labelX > (sanitizedView?.ok ? sanitizedView.value.width : Number(currentView.width ?? 520)) / 2;
                        const pointLabel = locale === "zh-CN" ? pt.name_zh ?? pt.name_en : pt.name_en ?? pt.name_zh;
                        const reading = stateRow?.actual_value != null ? ` · ${stateRow.actual_value}${stateRow.unit ?? ""}` : "";
                        return (
                          <g
                            key={String(pt.point_id)}
                            style={{ cursor: "pointer" }}
                            onClick={() => focusRightCheck(String(pt.point_id), pt.check_item_code)}
                          >
                            <title>{pt.point_id} · {pointLabel}{reading}</title>
                            <line
                              x1={Number(pt.start_x ?? 0)}
                              y1={Number(pt.start_y ?? 0)}
                              x2={Number(pt.end_x ?? 0)}
                              y2={Number(pt.end_y ?? 0)}
                              stroke={strokeColor}
                              strokeWidth={isSelected ? 4 : 2.5}
                              strokeDasharray={pt.guide_line_style === "solid" ? undefined : "5 3"}
                            />
                            <circle
                              cx={Number(pt.start_x ?? 0)}
                              cy={Number(pt.start_y ?? 0)}
                              r={isSelected ? 6 : 4}
                              fill={strokeColor}
                            />
                            <circle
                              cx={Number(pt.end_x ?? 0)}
                              cy={Number(pt.end_y ?? 0)}
                              r={isSelected ? 6 : 4}
                              fill={strokeColor}
                            />
                            <circle
                              cx={Number(pt.label_x ?? pt.start_x ?? 0)}
                              cy={Number(pt.label_y ?? pt.start_y ?? 0)}
                              r={isSelected ? 11 : 8}
                              fill={isSelected ? strokeColor : "#ffffff"}
                              stroke={strokeColor}
                              strokeWidth={2}
                            />
                            <text
                              x={labelX + (inward ? -13 : 13)}
                              textAnchor={inward ? "end" : "start"}
                              y={Number(pt.label_y ?? pt.start_y ?? 0) + 4}
                              fontSize="11"
                              fontWeight={isSelected ? "700" : "500"}
                              fill={strokeColor}
                            >
                              {pt.marker_code ? `${pt.marker_code} · ` : ""}{pointLabel}{reading}
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                ) : (
                  <Empty>该品类暂未绑定多视图 SVG 测量模板；请在第 3 区录入实测项或查看尺码规格基准。</Empty>
                )}

                {pointsState.length > 0 && (
                  <div className={layout.pointList}>
                    {pointsState.map((ps: Row) => (
                      <button
                        key={String(ps.point_id)}
                        type="button"
                        className={selectedPointId === ps.point_id ? "button sm primary" : "button sm"}
                        style={{ display: "flex", justifyContent: "space-between", textAlign: "left" }}
                        onClick={() => focusRightCheck(String(ps.point_id), ps.check_key)}
                      >
                        <span>
                          <strong className="code">{ps.point_id}</strong> {ps.name_zh} ({ps.name_en})
                        </span>
                        <span>
                          目标 {ps.target_value ?? "仅实测"} {ps.actual_value != null ? `→ 实测 ${ps.actual_value}${ps.unit}` : "· 待测"}
                          {ps.deviation != null ? ` (偏差 ${Number(ps.deviation) > 0 ? `+${ps.deviation}` : ps.deviation})` : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {centerTab === "spec" && (
              <div>
                {data.resolved_spec ? (
                  <div>
                    <div className="small muted" style={{ marginBottom: 8 }}>
                      规格版号 <strong className="code">{data.resolved_spec.spec_code} v{data.resolved_spec.version_no}</strong> · 模式{" "}
                      <Tag tone="blue">{data.resolved_spec.evaluation_mode}</Tag> · 基准{" "}
                      <span className="code">{data.resolved_spec.measurement_basis}</span> · 状态{" "}
                      <span className="code">{data.resolved_spec.stretch_state}</span>
                    </div>
                    {data.resolved_spec.spec_mismatch_reason && (
                      <div className="notice" style={{ borderColor: "#d97706", color: "#92400e", marginBottom: 8 }}>
                        尺码/SKU 规格未匹配：{String(data.resolved_spec.spec_mismatch_reason)}（样品尺码 {String(data.resolved_spec.item_size_label ?? "—")}），未做静默回退。
                      </div>
                    )}
                    {(data.resolved_spec.rows ?? []).map((sr: Row, idx: number) => (
                      <div key={String(sr.row_id ?? idx)} className="card" style={{ marginBottom: 6 }}>
                        <strong>{sr.size_label} · {sr.point_code} ({sr.point_label})</strong>
                        <div className="small muted">
                          方法：{sr.circumference_mode} · 目标：{sr.target_value ?? "仅记录实测"}{sr.unit ?? data.resolved_spec.unit} · 公差：+{sr.tolerance_plus ?? "—"} / -{sr.tolerance_minus ?? "—"}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty>未绑定结构化尺码规格版（当前按行项目公差配置或仅实测模式执行）。</Empty>
                )}
              </div>
            )}

            {centerTab === "reference" && (
              <div style={{ display: "grid", gap: 8 }}>
                {data.product_url && (
                  <div className="card">
                    <strong>客户商品参考链接：</strong>
                    <div className="small code">{String(data.product_url)}</div>
                  </div>
                )}
                {(data.reference_attachments ?? []).length === 0 ? (
                  <Empty>该样品暂无客户附加参考图或尺码附件。</Empty>
                ) : (
                  (data.reference_attachments ?? []).map((ra: Row) => (
                    <div key={String(ra.id)} className="card">
                      <div><strong>{ra.name ?? ra.purpose}</strong> <Tag tone="gray">{ra.source}</Tag></div>
                      <img
                        src={`/api/v1/media/${ra.id}`}
                        alt={String(ra.name ?? ra.purpose ?? "reference")}
                        style={{ maxWidth: "100%", borderRadius: 6, marginTop: 6 }}
                      />
                    </div>
                  ))
                )}
              </div>
            )}

            {centerTab === "camera" && (
              <div style={{ display: "grid", gap: 8 }}>
                <div className="notice small">
                  当前已选推荐机位：<strong className="code">{data.active_camera_preset_code ?? "未指定"}</strong>。多手机机位实时推流与扫码联动控制将在 TASK-213 接入。
                </div>
                {cameraPresets.length === 0 ? (
                  <Empty>该模板暂无配置机位预设，可在第 3 区附证据照片或按必拍视角执行拍摄。</Empty>
                ) : (
                  cameraPresets.map((cp: Row) => (
                    <div key={String(cp.code)} className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <strong>{cp.name_zh ?? cp.code}</strong> · <span className="code">{cp.code}</span>
                        <div className="small muted">{cp.framing_notes_zh || cp.framing_notes_en || "按标准标尺平铺垂直拍摄"}</div>
                      </div>
                      <Action
                        primary={data.active_camera_preset_code === cp.code}
                        run={async () => {
                          await request(`/staff/inspection-tasks/${id}/camera-preset`, "POST", { preset_code: String(cp.code) });
                          reload();
                        }}
                      >
                        {data.active_camera_preset_code === cp.code ? "已激活" : "切换机位"}
                      </Action>
                    </div>
                  ))
                )}
              </div>
            )}
          </Panel>
        </div>

        {/* RIGHT COLUMN: Single Authoritative Inspection Input, Offline Autosave Queue, I18N10 Translation & Exceptions */}
        <div id="inspection-results" className="wb-right-col" style={{ display: "grid", gap: 12 }}>
          <Panel title="3. 实测录入、复测与双语发现台（唯一数据录入区）" subtitle="回车保存当前检查项并自动聚焦下一待录项。">
            <div className="actions" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <div className="actions">
                {(
                  [
                    ["all", "全部"],
                    ["pending", "待测"],
                    ["issue", "异常/复测"],
                    ["done", "已录"],
                  ] as const
                ).map(([fk, fl]) => (
                  <button
                    key={fk}
                    type="button"
                    className={checkFilter === fk ? "button sm primary" : "button sm"}
                    onClick={() => setCheckFilter(fk)}
                  >
                    {fl}
                  </button>
                ))}
              </div>
              {offlineStore.pending.length > 0 && (
                <Action primary run={flushOfflineQueue}>
                  同步离线队列 ({offlineStore.pending.length})
                </Action>
              )}
            </div>

            {(data.components ?? []).map((m: Row) => {
              const compChecks = allChecks.filter(c => {
                const scopedModule = data.grouped_check_modules?.[c.key];
                if (data.group_id) return !scopedModule || (!m.is_reference && m.assigned_modules?.includes(scopedModule));
                return !c.component || c.component === m.id;
              });
              return (
                <div key={String(m.id)} style={{ marginBottom: 14 }}>
                  <h3 style={{ margin: "4px 0 8px" }}>{m.id === "main" ? data.item_code ?? "实物主体" : m.code}</h3>
                  {compChecks.map((c: Row, idxInComp: number) => {
                    const rowKey = `${m.id}:${c.key}`;
                    const attempts = (data.results ?? []).filter((r: Row) => r.item_key === c.key && r.component === m.id);
                    const latestResult = attempts.find((r: Row) => r.is_final) ?? attempts.at(-1) ?? null;
                    const pointState = pointsStateMap.get(String(c.key));
                    const tolStatus = String(pointState?.tolerance_status ?? (latestResult ? "recorded" : "pending"));
                    const isIssue = Boolean(
                      pointState?.retry_required ||
                        latestResult?.status === "OBSERVED_ISSUE" ||
                        latestResult?.details?.uncertain ||
                        tolStatus === "fail",
                    );
                    const isDone = Boolean(latestResult && !isIssue);

                    if (checkFilter === "pending" && latestResult) return null;
                    if (checkFilter === "done" && !isDone) return null;
                    if (checkFilter === "issue" && !isIssue) return null;

                    const nextPending = compChecks.slice(idxInComp + 1).find((nc: Row) =>
                      !(data.results ?? []).some((r: Row) => r.item_key === nc.key && r.component === m.id),
                    );
                    const nextFocusKey = nextPending ? `${m.id}:${nextPending.key}` : null;
                    const currentStatus = draftStatuses[rowKey] ?? String(latestResult?.status ?? "RECORDED");
                    const currentVal =
                      draftValues[rowKey] ??
                      (latestResult?.typed_value !== undefined && latestResult?.typed_value !== null ? String(latestResult.typed_value) : "");
                    const activeTranslation = latestResult ? translationsByResult.get(String(latestResult.id)) : undefined;
                    const visualCheck = typeof c.limit_en === "string";
                    const visualDraft = draftVisual[rowKey] ?? {};
                    const updateVisual = (key: string, value: string) => setDraftVisual(prev => ({
                      ...prev, [rowKey]: { ...prev[rowKey], [key]: value },
                    }));

                    return (
                      <div
                        key={rowKey}
                        className="card"
                        style={{
                          marginBottom: 10,
                          borderLeft: `4px solid ${TOLERANCE_COLORS[tolStatus] ?? "#94a3b8"}`,
                          background: selectedPointId === pointState?.point_id ? "#eff6ff" : undefined,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <div>
                            <strong>{c.method_zh && locale === "en-US" ? c.label : c.zh ?? c.label}</strong>{" "}
                            {c.functional_test_group && <span className="small muted">{locale === "zh-CN" ? `测试组 ${c.functional_test_group}` : `Test group ${c.functional_test_group}`}</span>}
                            <span className="small muted code">{c.method_zh ? c.unit : `(${c.key}${c.unit ? `, ${c.unit}` : ""})`}</span>
                          </div>
                          <Tag tone={TOLERANCE_TAGS[tolStatus] ?? "gray"}>{tolStatus}</Tag>
                        </div>

                        {c.method_zh && <p className="small muted">{locale === "zh-CN" ? c.method_zh : c.method}</p>}
                        {c.additional_method && <p className="small muted">{locale === "zh-CN" ? c.additional_method.zh : c.additional_method.en}</p>}
                        {c.visual_input === "color_conditions" && colorLighting && <p className="small muted">{colorLighting}</p>}
                        {visualCheck && <p className="small muted">{locale === "zh-CN" ? c.limit_zh : c.limit_en} · {data.carton_package_id
                          ? (locale === "zh-CN" ? "必须附本箱原件照片" : "Original photo of this carton required")
                          : (locale === "zh-CN" ? "必须附实物原件照片" : "Original item photo required")}</p>}
                        {pointState && (
                          <div className="small muted" style={{ marginTop: 4 }}>
                            目标：{pointState.target_value ?? "仅记录实测"} · 范围：[{pointState.min ?? "—"} ~ {pointState.max ?? "—"}] ·{" "}
                            偏差：{pointState.deviation != null ? pointState.deviation : "—"} · 证据图：{pointState.evidence_count ?? 0} 张
                          </div>
                        )}

                        {writable && (
                          <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <select
                                value={currentStatus}
                                onChange={(e) => setDraftStatuses((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                aria-label={`状态 ${c.key}`}
                              >
                                <option value="RECORDED">已测记录 (RECORDED)</option>
                                {!visualCheck && <>
                                  <option value="OBSERVED_ISSUE">观察到瑕疵 (OBSERVED_ISSUE)</option>
                                  <option value="NOT_OBSERVED">未发现异常 (NOT_OBSERVED)</option>
                                  <option value="NOT_TESTED">未检测 (NOT_TESTED)</option>
                                  <option value="NOT_APPLICABLE">不适用 (NOT_APPLICABLE)</option>
                                </>}
                                <option value="BLOCKED">受阻 (BLOCKED)</option>
                              </select>

                              {currentStatus === "RECORDED" && visualCheck && <textarea
                                className="input"
                                aria-label={locale === "zh-CN" ? "实物观察结果" : "Observed findings"}
                                placeholder={locale === "zh-CN" ? "记录实物观察结果及适用的比较对象" : "Describe the observation and applicable reference"}
                                rows={3} value={currentVal}
                                onChange={e => setDraftValues(prev => ({ ...prev, [rowKey]: e.target.value }))}
                              />}
                              {currentStatus === "RECORDED" && !visualCheck && (
                                <input
                                  ref={(el) => {
                                    rightInputRefs.current[rowKey] = el;
                                  }}
                                  type={c.type === "number" ? "number" : "text"}
                                  step={c.type === "number" ? "0.1" : undefined}
                                  placeholder={c.unit ? `输入实测值 (${c.unit})` : "输入结果"}
                                  value={currentVal}
                                  onChange={(e) => setDraftValues((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void saveSingleCheck(String(m.id), c, attempts.length, nextFocusKey);
                                    }
                                  }}
                                  style={{ flex: 1, minWidth: 120 }}
                                />
                              )}
                            </div>

                            {currentStatus === "RECORDED" && c.visual_input === "color_conditions" && <div className="form grid">
                              {([ ["lighting", "光源", "Lighting"], ["background", "背景", "Background"],
                                ["exposure", "曝光", "Exposure"], ["white_balance", "白平衡", "White balance"] ] as const).map(([key, labelZh, labelEn]) =>
                                <label key={key}>{locale === "zh-CN" ? labelZh : labelEn}
                                  <input value={visualDraft[key] ?? latestResult?.details?.color_conditions?.[key] ?? ""} maxLength={240}
                                    onChange={e => updateVisual(key, e.target.value)} />
                                </label>)}
                            </div>}
                            {currentStatus === "RECORDED" && c.visual_input === "label_transcription" && <div className="form grid">
                              <label>{c.key === "CHK_M07_ALL_LABELS_BARCODES"
                                ? (locale === "zh-CN" ? "标签状态" : "Label condition")
                                : (locale === "zh-CN" ? "成分标签状态" : "Fiber label condition")}
                                <select value={visualDraft.label_status ?? latestResult?.details?.label_transcription?.status ?? "readable"}
                                  onChange={e => updateVisual("label_status", e.target.value)}>
                                  <option value="readable">{locale === "zh-CN" ? "清晰可读" : "Readable"}</option>
                                  <option value="absent">{locale === "zh-CN" ? "未见标签" : "Label absent"}</option>
                                  <option value="unreadable">{locale === "zh-CN" ? "无法辨认" : "Unreadable"}</option>
                                </select>
                              </label>
                              {(visualDraft.label_status ?? latestResult?.details?.label_transcription?.status ?? "readable") === "readable" &&
                                <label>{c.key === "CHK_M07_ALL_LABELS_BARCODES"
                                  ? (locale === "zh-CN" ? "标签和条码原文" : "Printed labels and barcode text")
                                  : (locale === "zh-CN" ? "标签成分原文" : "Printed fiber text")}
                                  <input value={visualDraft.label_text ?? latestResult?.details?.label_transcription?.text ?? ""} maxLength={240}
                                    onChange={e => updateVisual("label_text", e.target.value)} />
                                </label>}
                            </div>}
                            {currentStatus === "RECORDED" && c.visual_input === "functional_test" && <div className="form grid">
                              <label>{locale === "zh-CN" ? "实际测试的辅料" : "Components tested"}
                                <input value={visualDraft.tested_components ?? latestResult?.details?.functional_test?.tested_components ?? ""} maxLength={240}
                                  onChange={e => updateVisual("tested_components", e.target.value)} />
                              </label>
                              <label>{locale === "zh-CN" ? `实际操作次数（至少 ${c.minimum_cycles} 次）` : `Cycles performed (minimum ${c.minimum_cycles})`}
                                <input type="number" min={c.minimum_cycles} step="1"
                                  value={visualDraft.cycles ?? latestResult?.details?.functional_test?.cycles ?? ""}
                                  onChange={e => updateVisual("cycles", e.target.value)} />
                              </label>
                            </div>}
                            {currentStatus === "RECORDED" && c.visual_input === "piece_packaging" && <div className="form grid">
                              {piecePackagingFields.map(([key, labelZh, labelEn]) => <label key={key}>
                                {locale === "zh-CN" ? labelZh : labelEn}
                                <input maxLength={240} value={visualDraft[key] ?? latestResult?.details?.piece_packaging?.[key] ?? ""}
                                  onChange={e => updateVisual(key, e.target.value)} />
                              </label>)}
                            </div>}
                            {currentStatus === "RECORDED" && c.visual_input === "carton_observation" && <div className="form grid">
                              <label>{locale === "zh-CN" ? "实际箱唛（无箱唛请注明）" : "Shipping marks (record if absent)"}
                                <input maxLength={240} value={visualDraft.shipping_mark ?? latestResult?.details?.carton_observation?.shipping_mark ?? ""}
                                  onChange={e => updateVisual("shipping_mark", e.target.value)} />
                              </label>
                              <label>{locale === "zh-CN" ? "实际装箱件数" : "Actual packed quantity"}
                                <input type="number" min={0} step={1}
                                  value={visualDraft.packed_quantity ?? latestResult?.details?.carton_observation?.packed_quantity ?? ""}
                                  onChange={e => updateVisual("packed_quantity", e.target.value)} />
                              </label>
                              <label>{locale === "zh-CN" ? "外箱状态" : "Carton condition"}
                                <select value={visualDraft.condition ?? latestResult?.details?.carton_observation?.condition ?? ""}
                                  onChange={e => updateVisual("condition", e.target.value)}>
                                  <option value="">{locale === "zh-CN" ? "选择实际箱况" : "Select observed condition"}</option>
                                  <option value="intact">{locale === "zh-CN" ? "完好" : "Intact"}</option>
                                  <option value="crushed">{locale === "zh-CN" ? "受压" : "Crushed"}</option>
                                  <option value="torn">{locale === "zh-CN" ? "破损" : "Torn"}</option>
                                  <option value="wet">{locale === "zh-CN" ? "受潮" : "Wet"}</option>
                                  <option value="other">{locale === "zh-CN" ? "其他（在观察结果中描述）" : "Other (describe in findings)"}</option>
                                </select>
                              </label>
                            </div>}
                            {currentStatus === "OBSERVED_ISSUE" && (
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                <select
                                  value={draftSeverities[rowKey] ?? "attention"}
                                  onChange={(e) => setDraftSeverities((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                >
                                  <option value="attention">一般关注 (attention)</option>
                                  <option value="material_issue">实质缺陷 (material_issue)</option>
                                  <option value="uncertain">存疑待复核 (uncertain)</option>
                                </select>
                                {Array.isArray(c.parts) && c.parts.length > 0 && (
                                  <select
                                    value={draftParts[rowKey] ?? String(c.parts[0])}
                                    onChange={(e) => setDraftParts((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                    aria-label={`部位编码 ${c.key}`}
                                  >
                                    {c.parts.map((p: string) => (
                                      <option key={p} value={p}>{p}</option>
                                    ))}
                                  </select>
                                )}
                              </div>
                            )}

                            {["NOT_TESTED", "NOT_APPLICABLE", "BLOCKED"].includes(currentStatus) && (
                              <input
                                type="text"
                                placeholder="请说明未测/不适用/受阻客观原因"
                                value={draftReasons[rowKey] ?? ""}
                                onChange={(e) => setDraftReasons((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                              />
                            )}

                            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                              <input
                                type="text"
                                placeholder="中文现场客观备注 (I18N10 原文)"
                                value={draftNotesZh[rowKey] ?? String(latestResult?.details?.note_zh ?? "")}
                                onChange={(e) => setDraftNotesZh((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                style={{ flex: 1 }}
                              />
                              <label className="small" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean(draftUncertain[rowKey])}
                                  onChange={(e) => setDraftUncertain((prev) => ({ ...prev, [rowKey]: e.target.checked }))}
                                />
                                存疑复测
                              </label>
                            </div>

                            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                              <label className="button sm" style={{ cursor: "pointer" }}>
                                附证据照片{(draftEvidenceIds[rowKey]?.length ?? 0) > 0 ? ` (${draftEvidenceIds[rowKey]!.length})` : ""}
                                <input
                                  type="file"
                                  accept="image/jpeg,image/png,image/webp,image/heic"
                                  capture="environment"
                                  style={{ display: "none" }}
                                  onChange={async (e) => {
                                    const file = e.target.files?.[0];
                                    if (!file) return;
                                    const uploadedId = await upload(
                                      file,
                                      currentStatus === "OBSERVED_ISSUE" ? "defect" : "shot",
                                      {
                                        task_id: id,
                                        component: String(m.id),
                                        point_code: String(c.key),
                                      },
                                    );
                                    setDraftEvidenceIds((prev) => ({
                                      ...prev,
                                      [rowKey]: [...(prev[rowKey] ?? []), uploadedId],
                                    }));
                                  }}
                                />
                              </label>
                              <Action
                                primary
                                disabled={savingKey === rowKey}
                                run={() => saveSingleCheck(String(m.id), c, attempts.length, nextFocusKey)}
                              >
                                {savingKey === rowKey ? "保存中…" : "保存实测 (Enter)"}
                              </Action>
                            </div>
                          </div>
                        )}

                        {(latestResult?.evidence_ids?.length ?? 0) > 0 && (
                          <div style={{ marginTop: 8 }}>
                            <DefectAnnotator
                              mediaId={String(latestResult.evidence_ids[0])}
                              annotations={annotationsByKey[rowKey] ?? (Array.isArray(latestResult.details?.annotations) ? latestResult.details.annotations : [])}
                              onChange={(next) => {
                                if (writable) setAnnotationsByKey((prev) => ({ ...prev, [rowKey]: next }));
                              }}
                            />
                          </div>
                        )}

                        {/* I18N10 Bilingual Pre-Translation Panel */}
                        {latestResult && (
                          <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px dashed #cbd5e1" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <strong className="small">I18N10 英文报告预译对照</strong>
                              <Tag tone={activeTranslation?.status === "confirmed" ? "green" : activeTranslation?.status === "failed" ? "red" : "blue"}>
                                {activeTranslation ? `${activeTranslation.status} · v${activeTranslation.version}` : "未翻译"}
                              </Tag>
                            </div>
                            <div className="small muted" style={{ marginTop: 4 }}>
                              已写入报告英文：{String(latestResult.details?.note_en ?? activeTranslation?.translated_text ?? "暂无")}
                            </div>
                            {activeTranslation && !activeTranslation.fact_check_passed && (
                              <div className="small" style={{ color: "#b45309", marginTop: 2 }}>
                                事实校验提醒：{JSON.stringify(activeTranslation.fact_check_issues)}
                              </div>
                            )}
                            <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                              <input
                                type="text"
                                placeholder="编辑 / 校对客观英文描述"
                                value={translationEdits[String(latestResult.id)] ?? String(activeTranslation?.translated_text ?? "")}
                                onChange={(e) =>
                                  setTranslationEdits((prev) => ({ ...prev, [String(latestResult.id)]: e.target.value }))
                                }
                                style={{ flex: 1 }}
                              />
                              <Action
                                run={async () => {
                                  await request(
                                    `/staff/inspection-tasks/${id}/results/${String(latestResult.id)}/translate`,
                                    "POST",
                                    {
                                      action: "request_ai",
                                      source_text:
                                        draftNotesZh[rowKey]?.trim() ||
                                        String(latestResult.details?.note_zh ?? latestResult.details?.note ?? latestResult.reason ?? c.zh),
                                    },
                                  );
                                  reload();
                                }}
                              >
                                AI 预译
                              </Action>
                              <Action
                                primary
                                run={async () => {
                                  const txt =
                                    translationEdits[String(latestResult.id)]?.trim() ||
                                    String(activeTranslation?.translated_text ?? "");
                                  await request(
                                    `/staff/inspection-tasks/${id}/results/${String(latestResult.id)}/translate`,
                                    "POST",
                                    {
                                      action: "confirm",
                                      source_text:
                                        draftNotesZh[rowKey]?.trim() ||
                                        String(latestResult.details?.note_zh ?? latestResult.details?.note ?? latestResult.reason ?? c.zh),
                                      translated_text: txt,
                                      confirm: true,
                                    },
                                  );
                                  reload();
                                }}
                              >
                                确认英文译文
                              </Action>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </Panel>

          {canReviewScope && (paidScopeBlocked || Boolean(data.line_attributes?.paid_scope_proofs?.length)) &&
            <PaidScopeRecovery key={id} taskId={id} refresh={reload}/>}
          {/* WK-02 Workbench Exception Drawer */}
          <Panel title="WK-02 质检异常上报与阻断追踪" subtitle="无法检测、量具校验异常或破损阻塞需登记并解决后方可提交复核。">
            {(data.task_exceptions ?? []).map((ex: Row) => (
              <div key={String(ex.id)} className="card" style={{ marginBottom: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <strong className="code">{ex.exception_type}</strong>
                  <Tag tone={ex.status === "resolved" ? "green" : ex.status === "escalated" ? "yellow" : "red"}>
                    {ex.status}
                  </Tag>
                </div>
                <p className="small" style={{ margin: "4px 0" }}>{ex.note_zh}</p>
                {ex.status !== "resolved" && (
                  <Form
                    inline
                    label="解决异常"
                    run={async (f) => {
                      await request(`/staff/inspection-tasks/${id}/exceptions/${String(ex.id)}/resolve`, "POST", {
                        resolution_note: text(f, "resolution_note"),
                      });
                      reload();
                    }}
                  >
                    <Field name="resolution_note" label="填写处理说明后关闭异常" />
                  </Form>
                )}
              </div>
            ))}

            <Form
              label="登记工作台异常"
              run={async (f) => {
                await request(`/staff/inspection-tasks/${id}/exceptions`, "POST", {
                  exception_type: text(f, "exception_type"),
                  check_key: text(f, "check_key") || null,
                  note_zh: text(f, "note_zh"),
                  escalate_to_ticket: text(f, "escalate_to_ticket") === "yes",
                });
                reload();
              }}
            >
              <Select
                name="exception_type"
                label="异常分类"
                choices={[
                  { id: "uninspectable", label: "无法检验 (uninspectable)" },
                  { id: "missing_spec_or_tolerance", label: "缺规格/公差 (missing_spec_or_tolerance)" },
                  { id: "tool_calibration_issue", label: "量具校准问题 (tool_calibration_issue)" },
                  { id: "late_evidence_conflict", label: "到货凭证冲突 (late_evidence_conflict)" },
                  { id: "sample_damage_discovered", label: "发现样品破损 (sample_damage_discovered)" },
                  { id: "destructive_test_blocked", label: "破坏性测试受阻 (destructive_test_blocked)" },
                  { id: "other", label: "其他 (other)" },
                ]}
              />
              <Field name="check_key" label="关联检查项代码（选填）" required={false} />
              <Field name="note_zh" label="异常客观情况描述" />
              <Select
                name="escalate_to_ticket"
                label="是否同时升级客诉工单"
                value="no"
                choices={[
                  { id: "no", label: "仅任务内阻塞跟踪" },
                  { id: "yes", label: "同步创建内部处理工单" },
                ]}
              />
            </Form>
          </Panel>

          {/* Submission Gate Summary */}
          {Boolean(data.commercial_video_slots?.length) && <Panel title={locale === "zh-CN" ? "加购视频" : "Purchased video clips"}
            subtitle={locale === "zh-CN" ? "在上方相机控制台选段录制。每段都须归档并验证原件。" : "Select a clip in the camera console. Each clip requires a verified original."}>
            {(data.commercial_video_slots as Row[]).map(slot => {
              const clip = (data.commercial_video_evidence as Row[]).find(row => row.code === slot.code);
              return <div className="row between" key={slot.code}>
                <strong>{slot.demonstration}</strong>
                <span>{clip ? `${clip.duration_ms / 1000}s / ${slot.max_duration_sec}s`
                  : locale === "zh-CN" ? `待核验 · 上限 ${slot.max_duration_sec} 秒` : `Awaiting verification · Up to ${slot.max_duration_sec}s`}</span>
              </div>;
            })}
          </Panel>}
          {Boolean(data.commercial_photo_slots?.length) && <Panel title={locale === "zh-CN" ? "加购专项照片" : "Purchased photography"}
            subtitle={locale === "zh-CN" ? `实物 ${data.item_code}` : `Item ${data.item_code}`}>
            {photoSlotError && <p className="notice error" role="alert">{photoSlotError}</p>}
            {(data.commercial_photo_slots as Row[]).map((slot,index) => {
              const delivered = (data.commercial_photo_evidence as Row[]).some(photo => photo.code === slot.code);
              const zh = locale === "zh-CN";
              return <div className="card flat stack-xs" key={slot.code}>
                <strong>{index + 1}. {zh ? slot.zh : slot.en}</strong>
                {slot.detail && <p>{slot.detail}</p>}
                <span className="small muted">{delivered ? (zh ? "原件已归档" : "Original saved") : (zh ? "待上传原件" : "Original required")}</span>
                {writable && <label className="field">
                  {uploadingPhotoSlot === slot.code ? (zh ? "正在归档" : "Saving") : (zh ? "上传专项原件" : "Upload photography original")}
                  <input type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment"
                    disabled={uploadingPhotoSlot !== null} onChange={async event => {
                      const file = event.target.files?.[0];
                      if (!file) return;
                      setUploadingPhotoSlot(slot.code);
                      setPhotoSlotError("");
                      try {
                        const mediaId = await upload(file,"commercial_photo",{task_id:id,item_id:data.item_id,component:"main"});
                        await request(`/staff/inspection-tasks/${id}/shots`,"POST",
                          {revision:Number(data.revision),component:"main",shot_code:slot.code,media_id:mediaId});
                        reload();
                      } catch (error) {
                        setPhotoSlotError(error instanceof Error ? error.message : String(error));
                      } finally {
                        setUploadingPhotoSlot(null);
                      }
                    }} />
                </label>}
              </div>;
            })}
          </Panel>}
          <Panel title="提交复核完整度门禁">
            {completeness.ok ? (
              <div className="notice">所有必测项、证据图、追加指令已读确认与阻断异常均已齐备。</div>
            ) : (
              <div style={{ display: "grid", gap: 4, marginBottom: 8 }}>
                {(completeness.missing ?? []).map((m: Row, i: number) => (
                  <div key={i} className="small" style={{ color: "#b91c1c" }}>
                    • [{m.kind}] {m.label}: {m.hint}
                  </div>
                ))}
              </div>
            )}
            <Action
              primary
              disabled={!writable || !completeness.ok || openExceptions.length > 0 || offlineStore.pending.length > 0}
              run={async () => {
                await request(`/staff/inspection-tasks/${id}/submit`, "POST", { revision: Number(data.revision) });
                reload();
              }}
            >
              提交至复核队列 (SUBMITTED)
            </Action>
          </Panel>
        </div>
      </div>
    </section>
  );
}

export function OrderInspectionRouter({ orderRef, actor }: { orderRef: string; actor: Row }) {
  const { data, error, reload } = useLoad(`/staff/orders/${encodeURIComponent(orderRef)}/inspection`);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  if (error) return <ErrorBlock error={error} />;
  if (!data) return <div className="panel">正在加载订单质检工作台调度…</div>;

  const tasks: Row[] = Array.isArray(data.tasks) ? data.tasks : [];
  const activeTaskId = selectedTaskId ?? (data.recommended_task_id ? String(data.recommended_task_id) : tasks[0] ? String(tasks[0].id) : null);

  if (!activeTaskId) {
    return (
      <Panel title={`订单 ${data.order?.public_no ?? orderRef} 质检调度`} subtitle="当前订单尚未编译有效质检任务。">
        <Action run={async () => { reload(); }}>刷新状态</Action>
      </Panel>
    );
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <Panel title={`订单 ${data.order?.public_no ?? orderRef} · 多任务切换索引 (${tasks.length} 项)`}>
        <div className="actions" style={{ flexWrap: "wrap" }}>
          {tasks.map((t: Row) => (
            <button
              key={String(t.id)}
              type="button"
              className={String(t.id) === activeTaskId ? "button sm primary" : "button sm"}
              onClick={() => setSelectedTaskId(String(t.id))}
            >
              {t.item_code ?? `位置 #${t.expected_position ?? ""}`} · {formatStateLabel(String(t.state))} · 已录 {t.done_count ?? 0}
            </button>
          ))}
        </div>
      </Panel>
      <ThreeColumnInspectionWorkbench key={activeTaskId} id={activeTaskId} actor={actor} />
    </div>
  );
}
