"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { normalizeLocaleTag, toLegacyDbLocale } from "../packages/core/locale-contract";
import { sanitizeSvgPure } from "../packages/core/svg-sanitizer-pure";
import { EvidencePhotoEditorModal } from "./evidence-photo-editor";
import { PaidScopeRecovery } from "./warehouse-paid-scope-recovery";
import {
  confirmedInspectionDraft, inspectionBindings, inspectionDraftReading, sameInspectionTarget,
  type InspectionDraft, type InspectionTarget,
} from "./warehouse-inspection-focus";
import {
  advanceInspectionQueue, correctedInspectionHead, inspectionCommand, inspectionReadbackReady, readOfflineQueue,
  recheckOfflineWrite, reviewableInspectionHead, saveInspectionItem, stageInspectionCorrection,
  validInspectionAttempt, validInspectionReason, verifiedInspectionReplay, writeOfflineQueue,
  type InspectionWatermark, type OfflineQueueItem, type OfflineQueueStore, type SaveReceipt, type UnverifiedQueueWrite,
} from "./warehouse-inspection-queue";
import { OperationNotes } from "./operation-notes";
import { PcCaptureConsole, type CaptureConsoleLayoutMode } from "./pc-capture-console";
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

function isSubmittedReading(draft: InspectionDraft, entry: OfflineQueueItem, taskId: string) {
  const { target, submitted } = draft;
  return target?.taskId === taskId && submitted?.seq === entry.client_seq && !!draft.value.trim() &&
    entry.results.some(row => row.item_key === target.checkKey && row.component === target.component &&
      row.attempt === submitted.attempt && row.status === "RECORDED" && row.typed_value === Number(draft.value));
}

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

const stateLabels: Record<string, [string, string]> = {
  PENDING: ["待就绪", "Not ready"],
  RECORDED: ["录入实测", "Measurement"],
  NOT_TESTED: ["未检测", "Not tested"],
  NOT_APPLICABLE: ["不适用", "Not applicable"],
  BLOCKED: ["受阻", "Blocked"],
  OBSERVED_ISSUE: ["观察到瑕疵", "Defect observed"],
  NOT_OBSERVED: ["未发现异常", "No issue observed"],
  READY: ["待领取", "Ready to claim"],
  ASSIGNED: ["已派单", "Assigned"],
  IN_PROGRESS: ["检查中", "In progress"],
  SUBMITTED: ["已提交复核", "Submitted for review"],
  QA_APPROVED: ["复核通过", "Approved"],
  VOID: ["已作废", "Voided"],
  pending: ["待处理", "Pending"],
  pass: ["通过", "Pass"],
  warning: ["预警", "Warning"],
  fail: ["超差", "Outside tolerance"],
  recorded: ["已记录", "Recorded"],
  open: ["待处理", "Open"],
  escalated: ["已升级", "Escalated"],
  resolved: ["已解决", "Resolved"],
  confirmed: ["已确认", "Confirmed"],
  failed: ["失败", "Failed"],
  manual_required: ["需人工校对", "Manual review required"],
  ai_draft: ["预译待核", "Draft awaiting review"],
  translated: ["已翻译", "Translated"],
  measurement: ["实测", "Measurement"],
  photo: ["照片", "Photo"],
  video: ["视频", "Video"],
  observation: ["观察", "Observation"],
  order_photo: ["合照", "Group photo"],
  instruction_ack: ["指令", "Instruction"],
  exception: ["异常", "Exception"],
  uninspectable: ["无法检验", "Cannot inspect"],
  missing_spec_or_tolerance: ["缺规格或公差", "Missing specification or tolerance"],
  tool_calibration_issue: ["量具校准问题", "Tool calibration issue"],
  late_evidence_conflict: ["到货凭证冲突", "Conflicting arrival records"],
  sample_damage_discovered: ["发现样品破损", "Sample damage"],
  destructive_test_blocked: ["破坏性测试受阻", "Destructive test blocked"],
  other: ["其他", "Other"],
};
function useInspectionLabels() {
  const { locale } = useLocale();
  const say = useCallback((cn: string, en: string) => locale === "zh-CN" ? cn : en, [locale]);
  const formatStateLabel = (state: string) => {
    const pair = stateLabels[state];
    return Array.isArray(pair) ? say(...pair) : state;
  };
  return { locale, say, formatStateLabel };
}

function taskIdentity(row:Row,say:(cn:string,en:string)=>string) {
  if(row.unverified_reinspection) return say("复测实物待核实","Reinspection sample not verified");
  if(row.item_code) return row.item_code;
  if(row.group_id) {
    const codes=Array.isArray(row.reinspection_item_codes)?row.reinspection_item_codes.join(" · "):"";
    if(codes) return say(`原组 · 复测实物：${codes}`,`Original group · Sample for reinspection: ${codes}`);
    return row.original_inspection?say("原组 · 复测实物待核实","Original group · Sample link unverified"):
      say("组检任务","Group inspection");
  }
  const position=row.position??row.expected_position;
  return position!=null?say(`位置 #${position}`,`Position #${position}`):say("实物身份待核实","Item identity not verified");
}

function InstructionText({ row }: { row: Row }) {
  const { locale, say } = useInspectionLabels();
  const source = row.original_text;
  const translated = row.staff_translation_text;
  const preferTranslation = translated && (
    normalizeLocaleTag(row.staff_translation_locale) === locale ||
    (normalizeLocaleTag(row.original_locale) !== locale && locale === "zh-CN" && !row.staff_translation_locale)
  );
  return <div className="small" style={{ margin: "6px 0", whiteSpace: "pre-wrap" }}>
    {preferTranslation ? translated : source || translated}
    {source && translated && translated !== source && <details>
      <summary>{preferTranslation ? say("查看客户原文", "Customer’s original") : say("查看员工译文", "Staff translation")}</summary>
      {preferTranslation ? source : translated}
    </details>}
  </div>;
}

const piecePackagingFields = [
  ["folding", "折叠方式", "Folding method"],
  ["protection", "防护包装", "Protective packaging"],
  ["polybag", "透明袋、透气孔和警示", "Polybag, ventilation and warnings"],
  ["label", "包装标签与条码", "Packaging label and barcode"],
  ["accessories", "随包配件", "Enclosed accessories"],
] as const;

export function ThreeColumnInspectionWorkbench({ id, actor, onSwitchBlockedChange }: {
  id: string; actor: Row; onSwitchBlockedChange?: (blocked: boolean) => void;
}) {
  const { locale, say, formatStateLabel } = useInspectionLabels();
  const zh = locale === "zh-CN";
  const { data, error, reload, refreshing } = useLoad(`/staff/inspection-tasks/${id}`);
  const storageKey = `qcw_wb_queue_${actor?.id ?? "staff"}_${id}`;

  const [selectedPoint, setSelectedPoint] = useState<InspectionTarget | null>(null);
  const [captureLayoutMode, setCaptureLayoutMode] = useState<CaptureConsoleLayoutMode>("collapsed");
  const [captureDockWidthPx, setCaptureDockWidthPx] = useState<number>(420);
  const [focusRequest, setFocusRequest] = useState<typeof selectedPoint>(null);
  const [editingEvidenceId, setEditingEvidenceId] = useState<string | null>(null);
  const [editorMediaList, setEditorMediaList] = useState<Row[]>([]);
  const [activeViewKey, setActiveViewKey] = useState<string | null>(null);
  const [centerTab, setCenterTab] = useState<"diagram" | "spec" | "reference" | "camera">("diagram");
  const [checkFilter, setCheckFilter] = useState<"all" | "pending" | "issue" | "done">("all");
  const [draftValues, setDraftValues] = useState<Record<string, InspectionDraft>>({});
  const [proofError,setProofError]=useState<{key:string;message:string}|null>(null);
  const [pendingProof,setPendingProof]=useState<string|null>(null);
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
  const [offlineStore, setOfflineStore] = useState<OfflineQueueStore | null>(null);
  const [unverifiedWrite, setUnverifiedWrite] = useState<(UnverifiedQueueWrite & { onStored?: () => void }) | null>(null);
  const [editedRows, setEditedRows] = useState<Record<string, number>>({});
  const writing = useRef(false);
  const lastAccepted = useRef<InspectionWatermark | null>(null);
  const lastCommand = useRef<{ entry: OfflineQueueItem; response: Row } | null>(null);
  const [rejected, setRejected] = useState<{
    storageKey: string; entry: OfflineQueueItem; status: number; error: string; rejectedData: Row;
    confirmed: boolean; reviewedAt?: number;
  } | null>(null);

  const rightInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const recoveryCard = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!rejected?.reviewedAt || !recoveryCard.current) return;
    recoveryCard.current.querySelector("select")?.focus({ preventScroll: true });
    recoveryCard.current.scrollIntoView({ block: "start" });
  }, [rejected?.reviewedAt]);

  useEffect(() => {
    setOfflineStore(actor.id ? readOfflineQueue(storageKey) : null);
  }, [storageKey, actor.id]);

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

  const paidScopeBlocked = data?.paid_scope_blocked === true ||
    data?.line_attributes?.paid_scope_blocked?.some((code:string) => data.compiled_modules?.includes(code));
  const videoCompilationPending = data?.paid_video_compilation_pending === true;
  const videoPlanPending = videoCompilationPending || (paidScopeBlocked && data?.compiled_modules?.length===0 &&
    data.line_attributes?.paid_scope_blocked?.includes("M10"));
  const writable = Boolean(data?.can_resume && !paidScopeBlocked && actor.roles?.includes("inspector"));
  const canStart = Boolean(data?.can_claim && actor.roles?.includes("inspector"));

  useEffect(() => {
    if (!data || data.id !== id || !offlineStore) return;
    const command = lastCommand.current;
    const verified = command && verifiedInspectionReplay(command.entry, id, actor.id, data, command.response)
      ? command.entry : null;
    setDraftValues(current => {
      const confirmed = Object.keys(current).filter(key =>
        !offlineStore.pending.some(item => item.client_seq === current[key].submitted?.seq) &&
        (confirmedInspectionDraft(current[key], data.id, data.last_sync_client_seq, pointsState) ||
          (verified && isSubmittedReading(current[key], verified, id))));
      if (!confirmed.length) return current;
      const remaining = { ...current };
      for (const key of confirmed) delete remaining[key];
      return remaining;
    });
  }, [id, data, pointsState, offlineStore, actor.id]);

  // A filter change mounts the input in the same commit. Never leave a
  // deferred jump armed across a task switch, read-only view or later edit.
  useLayoutEffect(() => {
    if (!focusRequest) return;
    setFocusRequest(null);
    if (!writable || focusRequest.taskId !== id || data?.id !== id) return;
    const input = rightInputRefs.current[focusRequest.rowKey];
    if (!input?.isConnected || input.disabled || input.readOnly ||
        input.dataset.measurementPoint !== focusRequest.pointId) return;
    input.focus({ preventScroll: true });
    if (document.activeElement !== input) return;
    setSelectedPoint(focusRequest);
    input.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusRequest, id, data?.id, writable]);

  const queueError = say("无法核实本机草稿队列。请勿离开，检查浏览器存储后重新核对本机草稿。",
    "Local drafts could not be verified. Stay here, check browser storage and recheck local drafts.");
  const receiptError = say("无法凭原始回执核实本次记录。请保留草稿并联系仓库主管核对任务和原件，勿重复录入。",
    "The original receipt does not verify this entry. Keep the draft and ask a supervisor to check the task and originals before re-entering it.");
  const attemptError = say("本项已达 20 次录入上限。当前草稿未丢失，请联系仓库主管核对，不要覆盖历史读数。",
    "This check reached its 20-attempt limit. Draft retained. Ask a supervisor to review; do not overwrite earlier readings.");
  const leaveError = say("当前实物仍有未保存的修改，请先保存再切换。", "Save changes to this sample before switching tasks.");
  const switchBlocked = !!savingKey || !!pendingProof || !!unverifiedWrite || Object.keys(editedRows).length > 0;
  const pendingCount = offlineStore?.pending.length ?? 0;
  const waitingForReadback = refreshing || !inspectionReadbackReady(lastAccepted.current, data?.last_sync_client_seq, data?.revision);
  const readbackError = say("正在核对最新版本，本次修改仍在输入区，尚未提交或入队。请等刷新后再保存。",
    "Waiting for the latest revision. Your edit is still here, not sent or queued. Save it after refresh.");
  const blockReview = switchBlocked || !offlineStore || pendingCount > 0 || waitingForReadback;
  const dirtyRef = useRef(false);
  useLayoutEffect(() => {
    dirtyRef.current = switchBlocked;
    onSwitchBlockedChange?.(switchBlocked);
    return () => { dirtyRef.current = true; };
  }, [switchBlocked, onSwitchBlockedChange]);
  useEffect(() => {
    if (!switchBlocked) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [switchBlocked]);

  function markEdited(key: string) {
    setEditedRows(old => ({ ...old, [key]: (old[key] ?? 0) + 1 }));
    setRejected(old => old?.confirmed ? { ...old, confirmed: false } : old);
  }
  function guardSwitch(event: { preventDefault(): void }) {
    if (!dirtyRef.current) return;
    event.preventDefault();
    setSaveError(leaveError);
  }

  async function sendEntry(entry: OfflineQueueItem, persisted = false): Promise<SaveReceipt> {
    if (!entry.request_id) return "conflict";
    const path = `/staff/inspection-tasks/${id}`;
    let response;
    try {
      response = await request(`${path}/autosave`, "POST", inspectionCommand(entry), entry.request_id);
    } catch (error) {
      if (error instanceof RequestError && error.code === "IDEMPOTENCY_CONFLICT") return "conflict";
      if (error instanceof RequestError && error.status && error.status >= 400 && error.status < 500) throw error;
      return "unavailable";
    }
    if (response.ok !== true || response.idempotent !== false || response.task?.id !== id ||
        response.last_sync_client_seq !== entry.client_seq || response.task.revision !== entry.revision + 1) return "conflict";
    if (persisted) {
      try {
        const task = await request(path);
        if (!verifiedInspectionReplay(entry, id, actor.id, task, response)) return "conflict";
      } catch {
        return "unavailable";
      }
    }
    lastCommand.current = { entry, response };
    return "accepted";
  }

  function storeQueue(before: OfflineQueueStore, after: OfflineQueueStore, onStored?: () => void) {
    if (writeOfflineQueue(storageKey, before, after)) return true;
    // Do not let a stale rejection hide the route back to actual storage.
    setUnverifiedWrite({ key: storageKey, before, after, onStored });
    setOfflineStore(null);
    setRejected(old => old && { ...old, confirmed: false });
    setStatusMessage(null);
    setSaveError(queueError);
    return false;
  }

  function recheckLocalDrafts() {
    if (writing.current || !actor.id || !writable || data?.id !== id) return;
    const checked = unverifiedWrite ? recheckOfflineWrite(storageKey, unverifiedWrite) : null;
    const queue = unverifiedWrite ? checked?.queue : readOfflineQueue(storageKey);
    if (!queue) {
      setSaveError(say("本机草稿无法读取或与本次写入前后均不符。输入和原件仍保留，请检查存储或联系仓库主管。",
        "Local drafts could not be read or matched to this write. Your edits and originals remain here. Check storage or contact a supervisor."));
      return;
    }
    setOfflineStore(queue);
    setUnverifiedWrite(null);
    setRejected(old => old?.storageKey === storageKey &&
      JSON.stringify(old.entry) === JSON.stringify(queue.pending[0]) ? old : null);
    if (checked?.applied) unverifiedWrite?.onStored?.();
    setSaveError(null);
    setStatusMessage(checked && !checked.applied
      ? say("本机队列仍是写入前的内容。本页修改已保留，请重新确认后再操作。本次核对未发送请求。",
        "Local drafts are unchanged. Edits remain on screen. Confirm again before retrying. This check sent no request.")
      : say("已重新核对本机草稿。本次核对未向服务器发送请求。", "Local drafts rechecked. This check sent no server request."));
  }

  async function persistAutosavePayload(results: Array<Record<string, unknown>>, onStored: (seq: number) => void) {
    if (!data || data.id !== id || !writable || !actor.id) { setSaveError(queueError); return; }
    setSaveError(null);
    setStatusMessage(null);
    const queue = readOfflineQueue(storageKey);
    setOfflineStore(queue);
    if (!queue) { setSaveError(queueError); return; }
    const nextSeq = Math.max(queue.next_seq, Number(data.last_sync_client_seq ?? 0) + 1);
    const item = { client_seq: nextSeq, revision: Number(data.revision), results, created_at: new Date().toISOString(),
      request_id: queue.pending.length ? undefined : crypto.randomUUID() };
    const result = await saveInspectionItem(queue, item, sendEntry,
      next => storeQueue(queue, next, () => onStored(nextSeq)));
    if (result === "attempt-limit") { setSaveError(attemptError); return; }
    if (result === "storage-failed") {
      setSaveError(say("未能确认本地保存。读数和已选原件仍在此页，请勿切换，检查浏览器存储后重试。",
        "Local save failed verification. Your entry and selected originals remain on screen. Check browser storage and retry before leaving."));
      return;
    }
    if (result === "blocked") {
      setSaveError(say("本项已有待同步读数。请先同步，再保存本次修改。", "Sync the pending reading for this check before saving another."));
      return;
    }
    if (result === "conflict") { setSaveError(receiptError); return; }
    if (result === "accepted") {
      lastAccepted.current = { seq: nextSeq, revision: item.revision + 1 };
      setStatusMessage(say(`已自动保存 (seq #${nextSeq})`, `Autosaved (#${nextSeq})`));
      reload();
    } else {
      setOfflineStore(result);
      setStatusMessage(say("本机已保存，服务器是否接收尚未确认。请联网后按序同步。",
        "Saved locally. Server acceptance is unconfirmed. Sync in order when online."));
    }
    return nextSeq;
  }

  async function flushOfflineQueue() {
    if (!data || data.id !== id || !writable || !actor.id || writing.current || unverifiedWrite || !offlineStore) return;
    if (waitingForReadback) { setSaveError(readbackError); return; }
    writing.current = true;
    setSavingKey("queue");
    setStatusMessage(null);
    setSaveError(null);
    let confirmed = false;
    let sending: OfflineQueueItem | undefined;
    try {
      let queue = readOfflineQueue(storageKey);
      setOfflineStore(queue);
      if (!queue) { setSaveError(queueError); return; }
      if (JSON.stringify(queue) !== JSON.stringify(offlineStore)) {
        setSaveError(say("本机队列已变化，本次未发送。请核对当前草稿后再同步。",
          "The local queue changed. Nothing was sent. Check the current drafts before syncing."));
        return;
      }
      while (queue.pending.length) {
        if (queue.pending[0].results.some(row => !validInspectionAttempt(row.attempt))) {
          setSaveError(attemptError);
          return;
        }
        if (!queue.pending[0].request_id) {
          // Legacy / never-sent drafts get a key only on explicit sync, never
          // for a sequence already consumed without an authentic receipt.
          if (Number(data.last_sync_client_seq ?? 0) >= queue.pending[0].client_seq) {
            setSaveError(receiptError);
            return;
          }
          const keyed: OfflineQueueStore = { ...queue, pending: [
            { ...queue.pending[0], request_id: crypto.randomUUID() }, ...queue.pending.slice(1),
          ] };
          if (!storeQueue(queue, keyed)) return;
          queue = keyed;
          setOfflineStore(keyed);
        }
        const entry = queue.pending[0];
        sending = entry;
        const result = await sendEntry(entry, true);
        if (result !== "accepted") {
          setSaveError(result === "conflict" ? receiptError :
            say("同步已中断，待同步记录仍保留在本地。", "Sync interrupted. Pending entries remain in this browser."));
          return;
        }
        confirmed = true;
        lastAccepted.current = { seq: entry.client_seq, revision: entry.revision + 1 };
        const next = advanceInspectionQueue(queue);
        if (!storeQueue(queue, next)) {
          setSaveError(say("服务器已接收记录，但本机队列更新未核实，已停止后续同步。请检查浏览器存储后重试。",
            "The server accepted an entry, but the local queue update could not be verified. Sync stopped. Check browser storage and retry."));
          return;
        }
        setDraftValues(current => {
          const keys = Object.keys(current).filter(key => isSubmittedReading(current[key], entry, id));
          if (!keys.length) return current;
          const remaining = { ...current };
          for (const key of keys) delete remaining[key];
          return remaining;
        });
        queue = next;
        setOfflineStore(queue);
        if (entry.corrected_from && queue.pending.length) {
          setStatusMessage(say("已核实修正回执，后续草稿未改动。", "Correction verified. Later drafts remain queued."));
          return;
        }
      }
      setStatusMessage(say("离线队列已按序同步完成。", "All queued measurements have been synced in order."));
    } catch (error) {
      if (sending && error instanceof RequestError && (error.status === 409 || error.status === 422)) {
        setRejected({ storageKey, entry: sending, status: error.status, error: error.message, rejectedData: data, confirmed: false });
        if (!confirmed) reload();
      }
      setSaveError(error instanceof Error ? error.message : receiptError);
    } finally {
      writing.current = false;
      setSavingKey(null);
      if (confirmed) reload();
    }
  }

  if (error) return <><ErrorBlock error={error} />
    <button type="button" className="button" onClick={reload}>{say("重新核对任务", "Check task again")}</button>
  </>;
  if (!data) return <div className="panel">{say("正在加载专业三栏质检台…", "Loading inspection workbench…")}</div>;

  const allChecks: Row[] = Array.isArray(data.content?.checks) ? data.content.checks : [];
  const checkGroups: { member: Row; checks: Row[] }[] = (data.components ?? []).map((member: Row) => ({
    member,
    checks: allChecks.filter(c => {
      const scopedModule = data.grouped_check_modules?.[c.key];
      if (data.group_id) return !scopedModule || (!member.is_reference && member.assigned_modules?.includes(scopedModule));
      return !c.component || c.component === member.id;
    }),
  }));
  const bindings = inspectionBindings(id, writable && data.id === id, pointsState, checkGroups);
  const activeTarget = selectedPoint && sameInspectionTarget(selectedPoint, bindings.get(selectedPoint.rowKey))
    ? selectedPoint : null;
  const selectedPointId = activeTarget?.pointId;
  function focusRightCheck(point: Row | undefined, qaReturn = false) {
    if (!point) return;
    const target = bindings.get(`${point.component}:${point.check_key}`);
    if (!target || target.pointId !== point.point_id) return;
    if (qaReturn) setCheckFilter("issue");
    else if (!rightInputRefs.current[target.rowKey]) setCheckFilter("all");
    setFocusRequest(target);
  }
  const translationsByResult = new Map<string, Row>();
  for (const tr of Array.isArray(data.result_translations) ? data.result_translations : []) {
    translationsByResult.set(String(tr.result_id), tr);
  }
  function draftForRow(rowKey: string) {
    const draft = draftValues[rowKey], target = bindings.get(rowKey);
    return (!target && !draft?.target) || sameInspectionTarget(draft?.target, target) ? draft : undefined;
  }
  function locallyQueued(rowKey: string) {
    const seq = draftValues[rowKey]?.submitted?.seq;
    return !!seq && !!offlineStore?.pending.some(item => item.client_seq === seq);
  }
  function previewReading(point?: Row) {
    if (!point) return null;
    const target = bindings.get(`${point.component}:${point.check_key}`);
    if (!target || target.pointId !== point.point_id) return null;
    if ((draftStatuses[target.rowKey] ?? (point.result_id ? point.status : "RECORDED")) !== "RECORDED") return null;
    const text = inspectionDraftReading(target, draftValues[target.rowKey], point.unit);
    if (text === null) return null;
    return locallyQueued(target.rowKey) ? say(`${text}（本机待确认）`, `${text} (pending confirmation)`)
      : say(`${text}（未保存）`, `${text} (unsaved)`);
  }

  // A correction rejected again is distinct from its original backup.
  const head = offlineStore?.pending[0];
  function draftSummary(label: string, row: Row, revision: number) {
    return <p>{label}: {formatStateLabel(String(row.status ?? ""))}
      {row.typed_value != null && ` · ${String(row.typed_value)} ${row.unit ?? ""}`}
      {row.reason && ` · ${row.reason}`}
      {" · "}{say("原件", "Original files")}: {row.evidence_ids?.length ?? 0}
      {" · "}{say("草稿版本", "Draft revision")} {revision}
    </p>;
  }

  const review = rejected?.storageKey === storageKey && writable &&
    JSON.stringify(head) === JSON.stringify(rejected.entry) ? rejected : null;
  const rejectedRow: Row | undefined = review?.entry.results[0];
  const matches = rejectedRow ? checkGroups.flatMap(({ member, checks }) => checks
    .filter(check => member.id === rejectedRow.component && check.key === rejectedRow.item_key)
    .map(check => ({ member, check }))) : [];
  const matched = matches.length === 1 && !matches[0].member.is_reference ? matches[0] : null;
  const reviewKey = matched ? `${matched.member.id}:${matched.check.key}` : null;
  const sampleCode = matched && (matched.member.id === "main" || matched.member.id === "measurement"
    ? data.item_code : matched.member.code);
  const reviewAttempts: Row[] = rejectedRow ? (data.results ?? []).filter((row: Row) =>
    row.component === rejectedRow.component && row.item_key === rejectedRow.item_key) : [];
  const canReview = !!review && !!matched && !waitingForReadback && data !== review.rejectedData &&
    reviewableInspectionHead(review.entry, {
      writable: data.assignee_id === actor.id && data.state === "IN_PROGRESS",
      sameTask: data.id === id && review.rejectedData.id === id && data.template_version_id === review.rejectedData.template_version_id &&
        data.reinspection?.case_code === review.rejectedData.reinspection?.case_code,
      sameSample: !!sampleCode && !/^[a-f0-9-]{36}$/i.test(sampleCode) && data.item_id === review.rejectedData.item_id,
      seq: data.last_sync_client_seq, revision: data.revision, component: matched.member.id,
      checkKey: matched.check.key, method: matched.check.method, unit: matched.check.unit, attempts: reviewAttempts,
    });
  const reviewing = canReview && review?.reviewedAt === data.revision;
  function resumeRejectedRow() {
    if (!canReview || !review || !reviewKey || !rejectedRow || !data) return;
    const key = reviewKey, details = rejectedRow.details ?? {};
    // Preserve edits made since the upload failed. A freshly opened task,
    // on the other hand, has no form state and needs all of the saved fields.
    function restore<T>(prev: Record<string, T>, saved: T): Record<string, T> {
      return editedRows[key] && Object.hasOwn(prev, key) ? prev : { ...prev, [key]: saved };
    }
    setDraftValues(prev => restore<InspectionDraft>(prev, {
      value: String(rejectedRow.typed_value ?? ""), target: bindings.get(key),
      submitted: { seq: review.entry.client_seq, attempt: rejectedRow.attempt },
    }));
    setDraftStatuses(prev => restore(prev, rejectedRow.status));
    setDraftReasons(prev => restore(prev, rejectedRow.reason ?? ""));
    setDraftNotesZh(prev => restore(prev, details.note_zh ?? details.note ?? ""));
    setDraftParts(prev => restore(prev, details.part_code ?? ""));
    setDraftSeverities(prev => restore(prev, details.severity ?? ""));
    setDraftUncertain(prev => restore(prev, !!details.uncertain));
    setAnnotationsByKey(prev => restore(prev, details.annotations ?? []));
    setDraftVisual(prev => ({ ...prev, [key]: {
      ...details.color_conditions, ...details.functional_test, ...details.piece_packaging, ...details.carton_observation,
      label_status: details.label_transcription?.status, label_text: details.label_transcription?.text,
      ...(editedRows[key] ? prev[key] : {}),
    } }));
    if (Array.isArray(rejectedRow.evidence_ids)) {
      setDraftEvidenceIds(prev => ({ ...prev, [key]: [...new Set([...rejectedRow.evidence_ids, ...(prev[key] ?? [])])] }));
      if (proofError?.key === key) setProofError(null);
    }
    setCheckFilter("all");
    setRejected({ ...review, reviewedAt: data.revision, confirmed: false });
    setSaveError(null);
  }

  async function resubmitReviewedRow(payload: Record<string, unknown>, onStored: (seq: number) => void) {
    const queue = offlineStore;
    if (!queue || !review || !reviewing || !data) { setSaveError(queueError); return; }
    const approved = correctedInspectionHead(queue, review.entry, data.revision, review.confirmed, payload);
    if (!approved) { setSaveError(receiptError); return; }
    const staged = stageInspectionCorrection(queue, approved);
    const entry = staged.pending[0];
    if (!storeQueue(queue, staged, () => onStored(entry.client_seq))) return;
    setOfflineStore(staged);
    setRejected(null);
    setStatusMessage(null);
    let result: SaveReceipt;
    try {
      result = await sendEntry(entry, true);
    } catch (error) {
      if (error instanceof RequestError && (error.status === 409 || error.status === 422)) {
        setRejected({ storageKey, entry, error: error.message, status: error.status, rejectedData: data, confirmed: false });
        reload();
      }
      throw error;
    }
    if (result !== "accepted") {
      setSaveError(result === "conflict" ? receiptError : say(
        "原草稿与修正已在本机保留，服务器是否接收尚未确认。联网后可同步重发修正。",
        "Original and correction retained locally. Server acceptance is unconfirmed. Sync when online to resend the correction."));
      return entry.client_seq; // Verified local draft, not a server acknowledgement.
    }
    lastAccepted.current = { seq: entry.client_seq, revision: entry.revision + 1 };
    const next = advanceInspectionQueue(staged);
    if (!storeQueue(staged, next)) {
      setSaveError(say("服务器已接收本次修正。请检查浏览器存储并重新核对本机队列。",
        "Server accepted the correction. Check browser storage and recheck the local queue."));
      reload();
      return entry.client_seq;
    }
    setOfflineStore(next);
    setSaveError(null);
    setStatusMessage(say("本项已重新提交，后续草稿未改动。", "Reviewed entry saved. Later drafts are unchanged."));
    reload();
    return entry.client_seq;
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
    status: string,
    retryRejected = false,
  ) => {
    const rowKey = `${compId}:${chk.key}`;
    if (writing.current || pendingProof === rowKey || proofError?.key === rowKey) return;
    if (unverifiedWrite || !offlineStore) { setSaveError(queueError); return; }
    if (!validInspectionAttempt(attemptsCount + 1)) { setSaveError(attemptError); return; }
    if (review && reviewKey === rowKey && !retryRejected) {
      setSaveError(say("请先核对队首草稿，再明确确认重新提交。", "Review the blocked draft before explicitly resubmitting it."));
      return;
    }
    if (refreshing || !inspectionReadbackReady(lastAccepted.current, data.last_sync_client_seq, data.revision)) {
      setSaveError(readbackError);
      if (!refreshing) reload();
      return;
    }
    writing.current = true;
    const initialFocus = document.activeElement;
    setSavingKey(rowKey);
    try {
      const draft = draftForRow(rowKey);
      const rawVal = draft?.value;
      const noteZh = draftNotesZh[rowKey]?.trim();
      const reason = draftReasons[rowKey]?.trim();
      if (!validInspectionReason(status, reason)) {
        setSaveError(say("请先说明未测、不适用或受阻的客观原因。", "Provide a reason for a check that is not tested, not applicable or blocked."));
        return;
      }
      const severity = draftSeverities[rowKey] || undefined;
      const partCode = draftParts[rowKey] || undefined;
      const uncertain = Boolean(draftUncertain[rowKey]);
      const annotations = annotationsByKey[rowKey];
      const evidenceIds = draftEvidenceIds[rowKey] ?? [];
      if(data.reinspection&&!evidenceIds.length){
        setProofError({key:rowKey,message:say("读数已保留在输入框。请附上本次实测的新原图，再保存。","Your reading is still in the field. Attach this attempt’s original photo before saving.")});
        return;
      }
      const visual = draftVisual[rowKey] ?? {};
      const previous = chk.limit_en !== undefined
        ? (data.results ?? []).find((row: Row) => row.current_round!==false && row.item_key === chk.key && row.component === compId && row.is_final)
        : undefined;

      let typedValue: unknown = undefined;
      if (status === "RECORDED") {
        if (chk.type === "number") {
          const parsed = Number(rawVal);
          if (rawVal === undefined || rawVal === "" || Number.isNaN(parsed)) {
            setSaveError(say(`请先输入 ${chk.zh ?? chk.label} 的有效数值。`, `Enter a valid number for ${chk.label ?? chk.key}.`));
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

      const markStored = (seq: number) => {
        // Never acknowledge a newer edit made during a save or a local check.
        setEditedRows(current => {
          if (current[rowKey] !== editedRows[rowKey]) return current;
          const remaining = { ...current };
          delete remaining[rowKey];
          return remaining;
        });
        if (status === "RECORDED" && draft?.target) {
          setDraftValues(current => current[rowKey] === draft
            ? { ...current, [rowKey]: { ...draft, submitted: { seq, attempt: attemptsCount + 1 } } }
            : current);
        }
        // Proof belongs only to this saved attempt or its verified local draft.
        if (data.reinspection) setDraftEvidenceIds(prev => ({
          ...prev, [rowKey]: (prev[rowKey] ?? []).filter(evidence => !evidenceIds.includes(evidence)),
        }));
      };
      const seq = retryRejected ? await resubmitReviewedRow(itemPayload, markStored) : await persistAutosavePayload([itemPayload], markStored);
      if (seq === undefined) return;
      markStored(seq);
      if (nextFocusKey && document.activeElement === initialFocus &&
          (!(initialFocus instanceof HTMLInputElement) || initialFocus.value === rawVal)) {
        rightInputRefs.current[nextFocusKey]?.focus();
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : receiptError);
    } finally {
      writing.current = false;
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
            {say("收件码", "Receiving code")} <span className="code">{data.receiving_code ?? "—"}</span> · {say("库位", "Location")}{" "}
            <span className="code">{data.location_code ?? "—"}</span> · {say("版本", "Version")} <span className="code">v{data.revision}</span> ·
            {say("自动保存序号", "Autosave")} <span className="code">#{data.last_sync_client_seq ?? 0}</span>
            {data.workbench_autosave_at ? ` (${String(data.workbench_autosave_at).slice(0, 19)})` : ""}
          </div>
          {declared?.declared_variant_id && scopedModules.length > 0 && <div className="small" style={{ marginTop: 4 }}>
            {[declared.sku_code, declared.color_declared, declared.size_label].filter(Boolean).join(" · ")}
            {" · "}{assignedAddons.length > 0
              ? say(`本件加项：${assignedAddons.map(module => module.module_code).join("、")}`, `Add-ons: ${assignedAddons.map(module => module.module_code).join(", ")}`)
              : say("本件无按变体分配的加项", "No variant-specific add-ons for this item")}
          </div>}
        </div>
        <div className={`actions ${layout.summaryActions}`} style={{ alignItems: "center" }}>
          <Tag tone={data.state === "IN_PROGRESS" ? "blue" : data.state === "SUBMITTED" ? "green" : "yellow"}>
            {paidScopeBlocked && data.state==="READY"
              ? videoCompilationPending ? say("待编译","Awaiting compilation") : say("待补证","Scope on hold")
              : formatStateLabel(String(data.state))}
          </Tag>
          {data.reinspection && <Tag tone={summary.pending ? "yellow" : "blue"}>
            {say("本轮复测已录", "Reinspection recorded")} {summary.recorded}/{summary.total}
            {summary.pending > 0 && say(` · 待测 ${summary.pending}`,` · Pending ${summary.pending}`)}
          </Tag>}
          {!data.reinspection && !data.carton_package_id && <Tag tone={summary.fail > 0 ? "red" : summary.warning > 0 ? "yellow" : "green"}>
            {say("量测点", "Measurements")} {summary.recorded}/{summary.total} · {say("通过", "Pass")} {summary.pass} · {say("预警", "Warnings")} {summary.warning} · {say("超差", "Outside tolerance")} {summary.fail}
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
              {say("领取并开始质检", "Claim and start inspection")}
            </Action>
          )}
          <Link className="button" onNavigate={guardSwitch} href="/wh/queue">{locale==="zh-CN"?"返回检查队列":"Inspection queue"}</Link>
          <Link className="button" onNavigate={guardSwitch} href={`/wh/orders/${data.public_no}/inspect`}>
            {say("同单任务调度视图", "All tasks for this order")}
          </Link>
        </div>
      </div>

      {data.reinspection&&<div className="notice">
        <strong>{say("报告复测","Report reinspection")} · {data.reinspection.case_code}</strong>
        {data.reinspection.returns?.length ? <p>
          {say("QA 已定向退回。仅重测标记退回的点位并附本次原图，其他点位保留。", "QA requested specific rechecks. Repeat only the returned points with new original photos. Other readings are retained.")}
        </p> : <p>{say("仅复测以下原始测点，每次实测须附新照片。旧结果和原件保持不变。",
          "Only the points below are in scope. Each new reading needs a new photo. Previous readings and files are preserved.")}</p>}
        {data.reinspection.points.map((p:Row)=>{
          const check=allChecks.find(c=>c.key===p.key);
          const name=check?.[zh?"zh":"label"]??p.key;
          const returned=data.reinspection.returns?.some((entry:Row)=>entry.key===p.key);
          const pending=returned && check && !(data.results??[]).some((r:Row)=>
            r.item_key===p.key && r.component===check.component && r.current_round===true);
          return <div key={p.key} style={{overflowWrap:"anywhere"}}>
            {name} · {say("原读数","Original")} {p.value} {p.unit}
            {returned&&<strong>{" · "}{pending?say("QA 退回","Returned by QA"):say("已补录","New reading saved")}</strong>}
            {pending&&writable&&<button type="button" className="button sm" style={{margin:"4px 6px"}}
              aria-label={say(`重测 ${name} 并补拍原图`,`Repeat ${name} and attach its new original photo`)}
              onClick={() => focusRightCheck(pointsState.find(ps =>
                ps.check_key === p.key && ps.component === check.component), true)}
            >{say("定位到实测与照片","Go to reading and photo")}</button>}
          </div>;
        })}
      </div>}
      {!writable&&!canStart&&<div className="notice" role="status">
        {locale==="zh-CN"?"检查结果只读":"Inspection results are read-only"}
        {data.independent_operator_required&&(" · "+say("须由未申请、未授权本次复测的检查员执行","An inspector other than the requester or approver must complete this work."))}
        {data.assigned_elsewhere&&` · ${locale==="zh-CN"?"已由他人领取":"Assigned to another inspector"} ${data.assignee_name??""}`}
        {data.paused&&` · ${data.qa_return_handover_required===true
          ? say("复核退回：待主管重派并扫码接班。","QA return: supervisor reassignment and scan required.")
          : `${locale==="zh-CN"?"派工暂停、交接或关闭":"Dispatch paused, handing over or closed"} ${data.pause_reason??""}`}`}
        {data.instruction_application_pending&&" · "+say("请主管先绑定已批准的变更，再开检。","Ask a supervisor to apply the approved change before starting.")}
        {data.receiving_review_pending&&" · "+say("相关实物仍有收货异常待核实，暂不能进行质检。","Receiving must resolve an issue with this item before inspection can proceed.")}
        {data.order_blocks?.length>0&&" · "+data.order_blocks.map((reason:string) =>
          reason==="instruction_payment_pending"?say("等待补款","Awaiting supplemental payment"):reason).join(" / ")}
        {data.blocked&&!data.receiving_review_pending&&!data.instruction_application_pending&&!paidScopeBlocked&&!data.order_blocks?.length&&!data.paused&&` · ${data.order_state}`}
      </div>}
      {(data.skill_ready===false||data.calibration_ready===false)&&<p className="notice warning">
        {locale==="zh-CN"?"本批次编译时资质或设备校准未齐。正式现场开工前须核实，不得将任务领取当作资质批准。":"Batch qualifications or calibration were incomplete at compilation. Claiming does not approve on-site work."}
      </p>}
      {paidScopeBlocked && <p role="alert" className="notice warning">{videoCompilationPending
        ? say("待编译，请仓管完成合规工位核验和选样编译。",
          "Awaiting compilation. Ask a warehouse supervisor to verify the workstation and compile the sampling plan.")
        : videoPlanPending
        ? say("原录像委托尚未核实，不能开检。请仓管在原包裹完成选样编译或转售后核查。",
          "Inspection is on hold. A warehouse supervisor must compile the sampling plan on the original parcel or refer the video request for review.")
        : locale === "zh-CN"
        ? "已付范围缺少原始凭证，暂停质检。请仓管核查原单，由另一位复核人审批。"
        : "Original paid scope is missing. Warehouse and independent review are required before inspection."}</p>}
      {statusMessage && <div className="notice">{statusMessage}</div>}
      {saveError && <div role="alert" className="panel" style={{ borderColor: "#dc2626", color: "#991b1b" }}>{saveError}</div>}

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

      <div
        className={
          captureLayoutMode === "docked"
            ? `${layout.captureSplit} ${layout.captureSplitDocked}`
            : layout.captureSplit
        }
        style={
          captureLayoutMode === "docked"
            ? ({ "--capture-dock-w": `${captureDockWidthPx}px` } as CSSProperties)
            : undefined
        }
      >
        <div className={layout.captureMainArea}>
          <nav className={layout.jumps} aria-label={locale === "zh-CN" ? "质检工作区" : "Inspection sections"}>
            <a className="button sm" href="#inspection-samples">{locale === "zh-CN" ? "样品与扫码" : "Samples"}</a>
            <a className="button sm" href="#inspection-reference">{locale === "zh-CN" ? "点位与参考" : "Reference"}</a>
            <a className="button sm" href="#inspection-results">{locale === "zh-CN" ? "实测与证据" : "Results"}</a>
          </nav>
          <div className={`workbench-three-col ${layout.columns}`}>
        {/* LEFT COLUMN: Navigation, Scan-Switch, Sibling Samples & Instructions */}
        <div id="inspection-samples" className="wb-left-col" style={{ display: "grid", gap: 12 }}>
          <Panel title={say("1. 同单样品与扫码切换", "1. Scan and switch samples")} subtitle={say("支持扫码实时切换同单其他件号 / 尺码任务。", "Scan a sample on this order to open its inspection task.")}>
            <Form
              inline
              label={say("扫码定位样品", "Find sample")}
              run={async (f) => {
                if (dirtyRef.current) throw new Error(leaveError);
                const hit = await request(
                  `/staff/inspection-tasks/lookup?${new URLSearchParams({
                    code: text(f, "item_scan"),
                    order_id: String(data.order_id),
                  })}`,
                );
                if (dirtyRef.current) throw new Error(leaveError);
                location.assign(`/wh/inspect/${hit.task_id}`);
              }}
            >
              <Field name="item_scan" label={say("扫描实物条码 (如 S39204)", "Scan item barcode (e.g. S39204)")} />
            </Form>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6, marginTop: 10 }}>
              {(Array.isArray(data.sibling_tasks) ? data.sibling_tasks : []).map((st: Row) => (
                <Link
                  key={String(st.id)}
                  href={`/wh/inspect/${st.id}`}
                  onNavigate={guardSwitch}
                  className={st.id === id ? "button primary sm" : "button sm"}
                  aria-current={st.id===id?"page":undefined}
                  style={{
                    display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 3,
                    width: "100%", minWidth: 0, height: "auto", paddingBlock: 9,
                    textAlign: "left", whiteSpace: "normal", overflowWrap: "anywhere", lineHeight: 1.4,
                  }}
                >
                  <span>
                    {(st.original_inspection||st.reinspection_code)&&<strong style={{display:"block"}}>
                      {st.reinspection_code?say("复测","Reinspection"):say("原检","Original inspection")}
                      {" · "}{formatStateLabel(st.state)}
                    </strong>}
                    {taskIdentity(st,say)}
                    {st.reinspection_code&&<span style={{display:"block"}}>{st.reinspection_code}</span>}
                    {st.declared_fields?.size_label ? ` (${st.declared_fields.size_label})` : ""}
                    {st.location_code ? ` · ${st.location_code}` : ""}
                  </span>
                  <span>
                    {st.done_count ?? 0}{say("项", " recorded")}
                    {Number(st.issue_count ?? 0) > 0 ? say(` · 异常${st.issue_count}`, ` · Issues: ${st.issue_count}`) : ""}
                    {Number(st.unack_instruction_count ?? 0) > 0 ? say(` · 待确认指令${st.unack_instruction_count}`, ` · Unread: ${st.unack_instruction_count}`) : ""}
                  </span>
                </Link>
              ))}
            </div>
          </Panel>

          {((data.applied_instructions?.length ?? 0) > 0 || (data.pending_approved_instructions?.length ?? 0) > 0) && (
            <Panel title={say("生效追加指令与必读确认", "Additional instructions")} subtitle={say("未确认已读的追加指令将阻断提交复核。", "Read and acknowledge all instructions before submitting for review.")}>
              {(data.applied_instructions ?? []).map((ai: Row) => (
                <div key={String(ai.binding_id)} className="card" style={{ marginBottom: 8 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong className="code">{ai.instruction_public_no}</strong>
                    <Tag tone={ai.acknowledged_at ? "green" : "red"}>{ai.acknowledged_at ? say("已确认已读", "Acknowledged") : say("待确认已读", "Acknowledgement required")}</Tag>
                  </div>
                  <InstructionText row={ai}/>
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
                      {say("确认已读该追加指令", "Acknowledge this instruction")}
                    </Action>
                  )}
                </div>
              ))}
              {(data.pending_approved_instructions ?? []).map((pi: Row) => (
                <div key={String(pi.id)} className="notice" style={{ marginTop: 6 }}>
                  <strong>{say("待应用指令", "Pending instruction")} {pi.public_no}</strong>
                  <InstructionText row={pi}/>
                </div>
              ))}
            </Panel>
          )}

          {data.customer_notes && (
            <Panel title={say("客户订单备注", "Customer order notes")}>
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
            title={say("2. 交互式标准测量点位图与参考区", "2. Measurement diagram and references")}
            subtitle={say("点击图示量测点位，跳转并高亮第 3 区对应的实测录入框。", "Select a point to focus its input in section 3.")}
          >
            <div className="actions" style={{ marginBottom: 10 }}>
              {(
                [
                  ["diagram", say("互动测量图 (SVG)", "Measurement diagram")],
                  ["spec", say("尺码规格基准 (Spec)", "Size specifications")],
                  ["reference", say("参考图/采购凭证", "References / purchase records")],
                  ["camera", say("机位预设与拍照提示", "Camera presets and tips")],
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
                        {(zh ? v.label_zh ?? v.label_en : v.label_en ?? v.label_zh) ?? v.view_key}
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
                        <div style={{ padding: 16, color: "#b91c1c" }}>{say("SVG 视图安全校验失败：", "Diagram safety check failed: ")}{sanitizedView.message}</div>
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
                      aria-label={String((zh ? currentView.label_zh : currentView.label_en) ?? say("互动测量图", "Interactive measurement diagram"))}
                    >
                      {!rawViewSvg && (
                        <rect x="20" y="20" width="360" height="460" rx="16" fill="#ffffff" stroke="#94a3b8" strokeDasharray="6 4" />
                      )}

                      {viewPoints.map((pt: Row) => {
                        const stateRow = pointsState.find(ps => ps.point_id === pt.point_id &&
                          (!pt.check_item_code || ps.check_key === pt.check_item_code));
                        const preview = previewReading(stateRow);
                        const statusKey = preview ? "pending" : String(stateRow?.tolerance_status ?? "pending");
                        const strokeColor = TOLERANCE_COLORS[statusKey] ?? "#64748b";
                        const isSelected = selectedPointId === pt.point_id;
                        const labelX = Number(pt.label_x ?? pt.start_x ?? 0);
                        const inward = labelX > (sanitizedView?.ok ? sanitizedView.value.width : Number(currentView.width ?? 520)) / 2;
                        const pointLabel = locale === "zh-CN" ? pt.name_zh ?? pt.name_en : pt.name_en ?? pt.name_zh;
                        const reading = preview ? ` · ${preview}`
                          : stateRow?.actual_value != null ? ` · ${stateRow.actual_value}${stateRow.unit ?? ""}` : "";
                        return (
                          <g
                            key={String(pt.point_id)}
                            style={{ cursor: "pointer" }}
                            onClick={() => focusRightCheck(stateRow)}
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
                  <Empty>{say("该品类暂未绑定多视图 SVG 测量模板；请在第 3 区录入实测项或查看尺码规格基准。", "No diagram is linked for this category. Enter results in section 3 or consult the size specifications.")}</Empty>
                )}

                {pointsState.length > 0 && (
                  <div className={layout.pointList}>
                    {pointsState.map((ps: Row) => {
                      const preview = previewReading(ps);
                      return <button
                        key={String(ps.point_id)}
                        type="button"
                        className={selectedPointId === ps.point_id ? "button sm primary" : "button sm"}
                        style={{ display: "flex", justifyContent: "space-between", textAlign: "left" }}
                        onClick={() => focusRightCheck(ps)}
                      >
                        <span>
                          {data.reinspection && !currentView && !diagramPoints.length && ps.point_id===ps.check_key
                            ? <strong>{zh ? ps.name_zh ?? ps.name_en : ps.name_en ?? ps.name_zh}</strong>
                            : <><strong className="code">{ps.point_id}</strong> {zh ? ps.name_zh ?? ps.name_en : ps.name_en ?? ps.name_zh}</>}
                        </span>
                        <span>
                          {preview && <strong style={{ display: "block" }}>{preview}</strong>}
                          {say("目标", "Target")} {ps.target_value ?? say("仅实测", "Record only")} {ps.actual_value != null
                            ? `→ ${preview ? say("已存实测", "Saved reading") : say("实测", "Measured")} ${ps.actual_value}${ps.unit}`
                            : say("· 待测", "· Pending")}
                          {ps.deviation != null ? ` (${say("偏差", "Deviation")} ${Number(ps.deviation) > 0 ? `+${ps.deviation}` : ps.deviation})` : ""}
                        </span>
                      </button>;
                    })}
                  </div>
                )}
              </div>
            )}

            {centerTab === "spec" && (
              <div>
                {data.resolved_spec ? (
                  <div>
                    <div className="small muted" style={{ marginBottom: 8 }}>
                      {say("规格版号", "Specification")} <strong className="code">{data.resolved_spec.spec_code} v{data.resolved_spec.version_no}</strong> · {say("模式", "Mode")}{" "}
                      <Tag tone="blue">{data.resolved_spec.evaluation_mode}</Tag> · {say("基准", "Basis")}{" "}
                      <span className="code">{data.resolved_spec.measurement_basis}</span> · {say("状态", "State")}{" "}
                      <span className="code">{data.resolved_spec.stretch_state}</span>
                    </div>
                    {data.resolved_spec.spec_mismatch_reason && (
                      <div className="notice" style={{ borderColor: "#d97706", color: "#92400e", marginBottom: 8 }}>
                        {say("尺码或 SKU 规格未匹配，未套用其他规格", "No matching size or SKU; no substitute specification applied")}: {String(data.resolved_spec.spec_mismatch_reason)} · {say("样品尺码", "Sample size")} {String(data.resolved_spec.item_size_label ?? "—")}
                      </div>
                    )}
                    {(data.resolved_spec.rows ?? []).map((sr: Row, idx: number) => (
                      <div key={String(sr.row_id ?? idx)} className="card" style={{ marginBottom: 6 }}>
                        <strong>{sr.size_label} · {sr.point_code} ({sr.point_label})</strong>
                        <div className="small muted">
                          {say("方法", "Method")}: {sr.circumference_mode} · {say("目标", "Target")}: {sr.target_value ?? say("仅记录实测", "Record only")} {sr.unit ?? data.resolved_spec.unit} · {say("公差", "Tolerance")}: +{sr.tolerance_plus ?? "—"} / -{sr.tolerance_minus ?? "—"}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty>{say("未绑定结构化尺码规格版（当前按行项目公差配置或仅实测模式执行）。", "No size specification is linked. Use the line tolerances or record measurements only.")}</Empty>
                )}
              </div>
            )}

            {centerTab === "reference" && (
              <div style={{ display: "grid", gap: 8 }}>
                {data.product_url && (
                  <div className="card">
                    <strong>{say("客户商品参考链接：", "Customer product link: ")}</strong>
                    <div className="small code">{String(data.product_url)}</div>
                  </div>
                )}
                {(data.reference_attachments ?? []).length === 0 ? (
                  <Empty>{say("该样品暂无客户附加参考图或尺码附件。", "No customer reference images or size files for this sample.")}</Empty>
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
                  {say("当前机位预设", "Camera preset")}: <strong className="code">{data.active_camera_preset_code ?? say("未指定", "Not selected")}</strong> · {say("请在上方拍摄控制台核对工位与在线设备。选择预设不会授予设备权限。", "Check the workstation and connected devices in the capture console above. Choosing a preset does not grant device access.")}
                </div>
                {cameraPresets.length === 0 ? (
                  <Empty>{say("该模板暂无配置机位预设，可在第 3 区附证据照片或按必拍视角执行拍摄。", "No camera presets for this template. Attach evidence in section 3 or capture the required angles.")}</Empty>
                ) : (
                  cameraPresets.map((cp: Row) => (
                    <div key={String(cp.code)} className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <strong>{(zh ? cp.name_zh : cp.name_en) ?? cp.code}</strong> · <span className="code">{cp.code}</span>
                        <div className="small muted">{(zh ? cp.framing_notes_zh || cp.framing_notes_en : cp.framing_notes_en || cp.framing_notes_zh) || say("按标准标尺平铺垂直拍摄", "Lay the item flat against the standard ruler and photograph from above.")}</div>
                      </div>
                      <Action
                        primary={data.active_camera_preset_code === cp.code}
                        run={async () => {
                          await request(`/staff/inspection-tasks/${id}/camera-preset`, "POST", { preset_code: String(cp.code) });
                          reload();
                        }}
                      >
                        {data.active_camera_preset_code === cp.code ? say("已激活", "Active") : say("切换机位", "Switch preset")}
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
          <Panel title={say("3. 实测录入、复测与双语发现台（唯一数据录入区）", "3. Results, rechecks and bilingual findings")} subtitle={say("回车保存当前检查项并自动聚焦下一待录项。", "Press Enter in a measurement field to save and move to the next open check.")}>
            <div className="actions" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <div className="actions">
                {(
                  [
                    ["all", say("全部", "All")],
                    ["pending", say("待测", "Pending")],
                    ["issue", say("异常/复测", "Recheck")],
                    ["done", say("已录", "Recorded")],
                  ] as const
                ).map(([fk, fl]) => (
                  <button
                    key={fk}
                    type="button"
                    className={checkFilter === fk ? "button sm primary" : "button sm"}
                    onClick={() => { setSelectedPoint(null); setCheckFilter(fk); }}
                  >
                    {fl}
                  </button>
                ))}
              </div>
              {(!offlineStore || unverifiedWrite) && writable && <div className="notice warning" role="alert">{queueError}{" "}
                <button type="button" className="button sm" disabled={!!savingKey || !!pendingProof} onClick={recheckLocalDrafts}>
                  {say("重新核对本机草稿（不发送）", "Recheck local drafts without sending")}
                </button>
              </div>}
              {pendingCount > 0 && writable && !review && !unverifiedWrite && (
                <Action primary run={flushOfflineQueue} disabled={savingKey !== null}>
                  {say("同步离线队列", "Sync offline records")} ({pendingCount})
                </Action>
              )}
            </div>

            {head?.corrected_from && writable && <div className="notice" role="status" style={{ overflowWrap: "anywhere" }}>
              {draftSummary(say("原草稿", "Original draft"), head.corrected_from.results[0], head.corrected_from.revision)}
              {draftSummary(review ? say("被退回的修正", "Rejected correction") : say("已核对的修正", "Reviewed correction"),
                head.results[0], head.revision)}
              {!review && say("同步会用同一请求标识发送已核对的修正，可能首次生效。不会另发原草稿。",
                "Sync sends the reviewed correction with the same request ID. It may take effect for the first time. The original draft is not sent separately.")}
            </div>}
            {review && rejectedRow && <div className="notice warning" role="alert" style={{ overflowWrap: "anywhere" }}>
              <strong>{say("首条草稿未能同步", "First queued draft blocked")} #{review.entry.client_seq} · {review.status}</strong>
              <p>{review.error}</p>
              <p>{sampleCode && !/^[a-f0-9-]{36}$/i.test(sampleCode) ? sampleCode : say("实物待核实", "Sample not verified")}
                {" · "}{(zh ? matched?.check.zh : matched?.check.label) ?? say("检查项待核实", "Check not verified")}
                {" · "}{say("原尝试", "Original attempt")} #{rejectedRow.attempt}
                {" · "}{say("当前下一次", "Next attempt")} #{reviewAttempts.length + 1}
                {" · "}{say("当前版本", "Current revision")} {data.revision}
              </p>
              {!review.entry.corrected_from && draftSummary(say("原草稿", "Original draft"), rejectedRow, review.entry.revision)}
              {canReview ? (
                <button type="button" className="button sm" disabled={!!savingKey || !!pendingProof} onClick={resumeRejectedRow}>
                  {say("在原项核对并继续", "Review in the original check")}
                </button>
              ) : <p>{refreshing ? say("正在核对当前任务和轮次…", "Checking the current task and attempt…")
                : say("无法核实同一实物、检查项、轮次或执行权限。草稿和原件已保留，请联系仓库主管核对，勿跨轮重用。",
                  "The sample, check, attempt or permission could not be verified. Draft and originals retained. Ask a supervisor to review before reusing anything.")}</p>}
              <button type="button" className="button sm" disabled={refreshing || !!savingKey} onClick={reload}>
                {say("刷新任务", "Refresh task")}
              </button>
            </div>}

            {checkGroups.map(({ member: m, checks: compChecks }) => {
              return (
                <div key={String(m.id)} style={{ marginBottom: 14 }}>
                  <h3 style={{ margin: "4px 0 8px" }}>{m.id === "main" || data.reinspection&&m.id==="measurement" ? data.item_code ?? (data.reinspection?say("实物身份待核实","Item identity not verified"):say("实物主体", "Main sample"))
                    : data.reinspection&&(!m.code||/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(m.code))
                      ? say("实物身份待核实","Item identity not verified"):m.code}</h3>
                  {compChecks.map((c: Row, idxInComp: number) => {
                    const rowKey = `${m.id}:${c.key}`;
                    const attempts = (data.results ?? []).filter((r: Row) => r.item_key === c.key && r.component === m.id);
                    const currentAttempts = attempts.filter((r:Row)=>r.current_round!==false);
                    const history = attempts.filter((r:Row)=>r.current_round===false);
                    const latestResult = currentAttempts.find((r: Row) => r.is_final) ?? currentAttempts.at(-1) ?? null;
                    const returned = data.reinspection?.returns?.find((entry:Row)=>entry.key===c.key);
                    const needsNewReading = Boolean(returned && !latestResult);
                    const pointState = pointsState.find(ps => ps.component === m.id && ps.check_key === c.key);
                    const target = bindings.get(rowKey);
                    const tolStatus = String(pointState?.tolerance_status ?? (latestResult ? "recorded" : "pending"));
                    const isIssue = Boolean(
                      needsNewReading || pointState?.retry_required ||
                        latestResult?.status === "OBSERVED_ISSUE" ||
                        latestResult?.details?.uncertain ||
                        tolStatus === "fail",
                    );
                    const isDone = Boolean(latestResult && !isIssue);

                    if (checkFilter === "pending" && latestResult) return null;
                    if (checkFilter === "done" && !isDone) return null;
                    if (checkFilter === "issue" && !isIssue) return null;

                    const nextPending = compChecks.slice(idxInComp + 1).find((nc: Row) =>
                      !(data.results ?? []).some((r: Row) => r.current_round!==false && r.item_key === nc.key && r.component === m.id),
                    );
                    const nextFocusKey = nextPending ? `${m.id}:${nextPending.key}` : null;
                    const currentStatus = draftStatuses[rowKey] ?? String(latestResult?.status ?? "RECORDED");
                    const currentVal =
                      draftForRow(rowKey)?.value ??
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
                        ref={reviewing && reviewKey === rowKey ? recoveryCard : undefined}
                        className="card"
                        style={{
                          marginBottom: 10,
                          borderLeft: `4px solid ${TOLERANCE_COLORS[tolStatus] ?? "#94a3b8"}`,
                          background: activeTarget?.rowKey === rowKey ? "#eff6ff" : undefined,
                        }}
                        onFocus={() => {
                          // Includes Tab, manual entry and Enter-to-next, not just diagram clicks.
                          setSelectedPoint(target ?? null);
                          if (target && pointState && diagramViews.some(view => view.view_key === pointState.view_key)) {
                            setActiveViewKey(pointState.view_key);
                          }
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <div>
                            <strong>{zh ? c.zh ?? c.label : c.label ?? c.zh}</strong>{" "}
                            {c.functional_test_group && <span className="small muted">{locale === "zh-CN" ? `测试组 ${c.functional_test_group}` : `Test group ${c.functional_test_group}`}</span>}
                            <span className="small muted code">{c.method_zh || data.reinspection ? c.unit : `(${c.key}${c.unit ? `, ${c.unit}` : ""})`}</span>
                          </div>
                          {previewReading(pointState) && <Tag tone="yellow">{locallyQueued(rowKey)
                            ? say("本机待确认", "Pending confirmation") : say("未保存", "Unsaved")}</Tag>}
                          <Tag tone={TOLERANCE_TAGS[tolStatus] ?? "gray"}>{formatStateLabel(tolStatus)}</Tag>
                        </div>

                        {returned&&<p className="small" style={{overflowWrap:"anywhere"}}>
                          <strong>{needsNewReading?say("待重新实测","New reading required"):say("已补录","New reading saved")}</strong>
                          {" · "}{say("QA 退回原因：","QA return: ")}{returned.reason}
                        </p>}
                        {data.reinspection&&latestResult&&<p className="small">
                          {say("本轮读数","Current reading")}: {latestResult.typed_value} {latestResult.unit}
                        </p>}
                        {history.length>0&&<details className="small muted">
                          <summary>{say("退回前记录（不计入本轮）","Previous readings (excluded from this round)")}</summary>
                          {history.map((prior:Row)=><div key={prior.id}>#{prior.attempt} · {prior.typed_value} {prior.unit}</div>)}
                        </details>}
                        {c.method_zh && <p className="small muted">{locale === "zh-CN" ? c.method_zh : c.method}</p>}
                        {c.additional_method && <p className="small muted">{locale === "zh-CN" ? c.additional_method.zh : c.additional_method.en}</p>}
                        {c.visual_input === "color_conditions" && colorLighting && <p className="small muted">{colorLighting}</p>}
                        {visualCheck && <p className="small muted">{locale === "zh-CN" ? c.limit_zh : c.limit_en} · {data.carton_package_id
                          ? (locale === "zh-CN" ? "必须附本箱原件照片" : "Original photo of this carton required")
                          : (locale === "zh-CN" ? "必须附实物原件照片" : "Original item photo required")}</p>}
                        {pointState && (
                          <div className="small muted" style={{ marginTop: 4 }}>
                            {say("目标", "Target")}: {pointState.target_value ?? say("仅记录实测", "Record only")} · {say("范围", "Range")}: [{pointState.min ?? "—"} ~ {pointState.max ?? "—"}] ·{" "}
                            {say("偏差", "Deviation")}: {pointState.deviation != null ? pointState.deviation : "—"} · {say("证据图", "Evidence photos")}: {pointState.evidence_count ?? 0}
                          </div>
                        )}

                        {writable && (
                          <div style={{ display: "grid", gap: 6, marginTop: 8 }}
                            onChangeCapture={event => {
                              if (!(event.target instanceof HTMLInputElement && event.target.type === "file")) markEdited(rowKey);
                            }}>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <select
                                value={currentStatus}
                                onChange={(e) => setDraftStatuses((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                aria-label={data.reinspection?say(`录入方式 ${c.zh ?? c.label}`, `Entry mode for ${c.label ?? c.zh}`):say(`状态 ${c.key}`, `Status ${c.key}`)}
                              >
                                <option value="RECORDED">{data.reinspection?say("录入实测值", "Enter measurement"):say("已测记录", "Measured / recorded")}</option>
                                {!visualCheck && !data.reinspection && <>
                                  <option value="OBSERVED_ISSUE">{say("观察到瑕疵", "Defect observed")}</option>
                                  <option value="NOT_OBSERVED">{say("未发现异常", "No issue observed")}</option>
                                  <option value="NOT_TESTED">{say("未检测", "Not tested")}</option>
                                  <option value="NOT_APPLICABLE">{say("不适用", "Not applicable")}</option>
                                </>}
                                {!data.reinspection&&<option value="BLOCKED">{say("受阻", "Blocked")}</option>}
                              </select>

                              {currentStatus === "RECORDED" && visualCheck && <textarea
                                className="input"
                                aria-label={locale === "zh-CN" ? "实物观察结果" : "Observed findings"}
                                placeholder={locale === "zh-CN" ? "记录实物观察结果及适用的比较对象" : "Describe the observation and applicable reference"}
                                rows={3} value={currentVal}
                                onChange={e => {
                                  const value = e.currentTarget.value;
                                  setDraftValues(prev => ({ ...prev, [rowKey]: { value } }));
                                }}
                              />}
                              {currentStatus === "RECORDED" && !visualCheck && (
                                <input
                                  ref={(el) => {
                                    rightInputRefs.current[rowKey] = el;
                                  }}
                                  data-measurement-point={target?.pointId}
                                  aria-label={zh ? c.zh ?? c.label : c.label ?? c.zh}
                                  type={c.type === "number" ? "number" : "text"}
                                  step={c.type === "number" ? "0.1" : undefined}
                                  placeholder={c.unit ? say(`输入实测值 (${c.unit})`, `Measurement (${c.unit})`) : say("输入结果", "Enter result")}
                                  value={currentVal}
                                  onChange={e => {
                                    const value = e.currentTarget.value;
                                    setDraftValues(prev => ({ ...prev, [rowKey]: { value, target } }));
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void saveSingleCheck(String(m.id), c, attempts.length, nextFocusKey, currentStatus);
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
                                  <option value="attention">{say("一般关注", "Needs attention")}</option>
                                  <option value="material_issue">{say("实质缺陷", "Material defect")}</option>
                                  <option value="uncertain">{say("存疑待复核", "Uncertain, review needed")}</option>
                                </select>
                                {Array.isArray(c.parts) && c.parts.length > 0 && (
                                  <select
                                    value={draftParts[rowKey] ?? String(c.parts[0])}
                                    onChange={(e) => setDraftParts((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                    aria-label={say(`部位编码 ${c.key}`, `Part ${c.key}`)}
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
                                required maxLength={1000}
                                placeholder={say("请说明未测/不适用/受阻客观原因", "Explain why this check is unavailable or blocked")}
                                value={draftReasons[rowKey] ?? ""}
                                onChange={(e) => setDraftReasons((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                              />
                            )}

                            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                              <label style={{ flex: "1 1 200px", whiteSpace: "normal" }}>
                                <span>{say("现场客观备注（请用中文填写）", "On-site observations (write in Chinese)")}</span>
                                <input
                                  type="text"
                                  value={draftNotesZh[rowKey] ?? String(latestResult?.details?.note_zh ?? "")}
                                  onChange={(e) => setDraftNotesZh((prev) => ({ ...prev, [rowKey]: e.target.value }))}
                                />
                              </label>
                              <label className="small" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean(draftUncertain[rowKey])}
                                  onChange={(e) => setDraftUncertain((prev) => ({ ...prev, [rowKey]: e.target.checked }))}
                                />
                                {say("存疑复测", "Recheck required")}
                              </label>
                            </div>

                            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                              <label className="button sm" style={{ cursor: "pointer" }}>
                                {pendingProof===rowKey?say("正在上传原件","Uploading original"):say("附证据照片", "Attach evidence photo")}{(draftEvidenceIds[rowKey]?.length ?? 0) > 0 ? ` (${draftEvidenceIds[rowKey]!.length})` : ""}
                                <input
                                  type="file"
                                  accept="image/jpeg,image/png,image/webp,image/heic"
                                  capture="environment"
                                  style={{ display: "none" }}
                                  disabled={pendingProof!==null}
                                  onChange={async (e) => {
                                    const input=e.currentTarget;
                                    const file = input.files?.[0];
                                    if (!file) return;
                                    setProofError(null);
                                    setPendingProof(rowKey);
                                    try {
                                      const uploadedId = await upload(
                                        file,
                                        currentStatus === "OBSERVED_ISSUE" ? "defect" : "shot",
                                        { task_id:id,component:String(m.id),point_code:String(c.key) },
                                        data.reinspection?"reinspection":undefined,
                                      );
                                      markEdited(rowKey);
                                      setDraftEvidenceIds((prev) => ({
                                        ...prev,
                                        [rowKey]: [...(prev[rowKey] ?? []), uploadedId],
                                      }));
                                    } catch(error) {
                                      if (!data.reinspection) {
                                        setProofError({ key: rowKey, message: say("原件未上传，请检查照片后重试。",
                                          "The original was not uploaded. Check the photo and retry.") });
                                        return;
                                      }
                                      const blocked=error instanceof RequestError && error.code==="PRODUCTION_OBJECT_STORAGE_REQUIRED";
                                      setProofError({key:rowKey,message:blocked
                                        ?say("未配置已验证的私有存储。原件未归档，暂不能提交复测。请联系仓库主管。","Verified private storage is unavailable. The original was not saved. Contact the warehouse supervisor before submitting.")
                                        :say("复测原件未上传，请核对照片后重试。","The reinspection original was not uploaded. Check the photo and retry.")});
                                    } finally {
                                      setPendingProof(null);
                                      input.value = "";
                                    }
                                  }}
                                />
                              </label>
                              {proofError?.key===rowKey&&<span role="alert" className="bad small">{proofError.message}</span>}
                              {reviewKey !== rowKey && <Action
                                primary
                                disabled={!offlineStore || !!unverifiedWrite || savingKey !== null || pendingProof === rowKey || proofError?.key === rowKey}
                                run={() => saveSingleCheck(String(m.id), c, attempts.length, nextFocusKey, currentStatus)}
                              >
                                {savingKey === rowKey ? say("保存中…", "Saving…") : say("保存实测 (Enter)", "Save result (Enter)")}
                              </Action>}
                            </div>
                          </div>
                        )}

                        {review && reviewing && reviewKey === rowKey && <div className="notice warning">
                          <label><input type="checkbox" checked={review.confirmed} disabled={!!savingKey || !!pendingProof}
                            onChange={event => setRejected({ ...review, confirmed: event.currentTarget.checked })} />
                            {say("已核对当前实物、检查项、原件及本次录入", "I checked the sample, check, original files and this entry")}
                            {" · "}{sampleCode} · {zh ? c.zh ?? c.label : c.label ?? c.zh} · #{attempts.length + 1}
                          </label>
                          <Action primary disabled={!review.confirmed || !!savingKey || !!pendingProof || proofError?.key === rowKey}
                            run={() => saveSingleCheck(String(m.id), c, attempts.length, null, currentStatus, true)}>
                            {say("仅重新提交已核对的首条草稿", "Resubmit only the reviewed draft")}
                          </Action>
                        </div>}

                        {(latestResult?.evidence_ids?.length ?? 0) > 0 && (
                          <div style={{ marginTop: 8 }}>
                            <DefectAnnotator
                              mediaId={String(latestResult.evidence_ids[0])}
                              annotations={annotationsByKey[rowKey] ?? (Array.isArray(latestResult.details?.annotations) ? latestResult.details.annotations : [])}
                              onChange={(next) => {
                                if (writable) {
                                  markEdited(rowKey);
                                  setAnnotationsByKey(prev => ({ ...prev, [rowKey]: next }));
                                }
                              }}
                            />
                          </div>
                        )}

                        {/* I18N10 Bilingual Pre-Translation Panel */}
                        {latestResult && (
                          <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px dashed #cbd5e1" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <strong className="small">{say("英文报告译文核对", "English report translation")}</strong>
                              <Tag tone={activeTranslation?.status === "confirmed" ? "green" : activeTranslation?.status === "failed" ? "red" : "blue"}>
                                {activeTranslation ? `${formatStateLabel(activeTranslation.status)} · v${activeTranslation.version}` : say("未翻译", "Not translated")}
                              </Tag>
                            </div>
                            <div className="small muted" style={{ marginTop: 4 }}>
                              {say("报告英文译文：", "Report wording: ")}{String(latestResult.details?.note_en ?? activeTranslation?.translated_text ?? say("暂无", "None yet"))}
                            </div>
                            {activeTranslation && !activeTranslation.fact_check_passed && (
                              <div className="small" style={{ color: "#b45309", marginTop: 2 }}>
                                {say("事实校验提醒：", "Check the following facts: ")}{JSON.stringify(activeTranslation.fact_check_issues)}
                              </div>
                            )}
                            <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                              <input
                                type="text"
                                placeholder={say("编辑 / 校对客观英文描述", "Edit or proofread the English findings")}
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
                                {say("AI 预译", "Draft with AI")}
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
                                {say("确认英文译文", "Confirm translation")}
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

          {canReviewScope && !videoPlanPending && (paidScopeBlocked || Boolean(data.line_attributes?.paid_scope_proofs?.length)) &&
            <PaidScopeRecovery key={id} taskId={id} refresh={reload}/>}
          {/* WK-02 Workbench Exception Drawer */}
          <Panel title={say("质检异常上报与阻断追踪", "Inspection exceptions and holds")} subtitle={say("无法检测、量具校验异常或破损阻塞需登记并解决后方可提交复核。", "Log checks that cannot proceed, calibration issues or damage. Resolve open exceptions before review.")}>
            {(data.task_exceptions ?? []).map((ex: Row) => (
              <div key={String(ex.id)} className="card" style={{ marginBottom: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <strong>{formatStateLabel(ex.exception_type)}</strong>
                  <Tag tone={ex.status === "resolved" ? "green" : ex.status === "escalated" ? "yellow" : "red"}>
                    {formatStateLabel(ex.status)}
                  </Tag>
                </div>
                <p className="small" style={{ margin: "4px 0" }}>{ex.note_zh}</p>
                {ex.status !== "resolved" && (
                  <Form
                    inline
                    label={say("解决异常", "Resolve exception")}
                    run={async (f) => {
                      await request(`/staff/inspection-tasks/${id}/exceptions/${String(ex.id)}/resolve`, "POST", {
                        resolution_note: text(f, "resolution_note"),
                      });
                      reload();
                    }}
                  >
                    <Field name="resolution_note" label={say("填写处理说明后关闭异常", "Resolution notes")} />
                  </Form>
                )}
              </div>
            ))}

            <Form
              label={say("登记工作台异常", "Report exception")}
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
                label={say("异常分类", "Exception category")}
                choices={[
                  { id: "uninspectable", label: formatStateLabel("uninspectable") },
                  { id: "missing_spec_or_tolerance", label: formatStateLabel("missing_spec_or_tolerance") },
                  { id: "tool_calibration_issue", label: formatStateLabel("tool_calibration_issue") },
                  { id: "late_evidence_conflict", label: formatStateLabel("late_evidence_conflict") },
                  { id: "sample_damage_discovered", label: formatStateLabel("sample_damage_discovered") },
                  { id: "destructive_test_blocked", label: formatStateLabel("destructive_test_blocked") },
                  { id: "other", label: formatStateLabel("other") },
                ]}
              />
              <Field name="check_key" label={say("关联检查项代码（选填）", "Related check code (optional)")} required={false} />
              <Field name="note_zh" label={say("异常情况描述（中文原文）", "Describe the exception in Chinese")} />
              <Select
                name="escalate_to_ticket"
                label={say("是否同时创建内部处理工单", "Open a support case?")}
                value="no"
                choices={[
                  { id: "no", label: say("仅任务内阻塞跟踪", "Track within this task only") },
                  { id: "yes", label: say("同步创建内部处理工单", "Also open a support case") },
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
          <Panel title={say("提交复核前检查", "Ready for review?")}>
            {switchBlocked && <p role="status">{leaveError}</p>}
            {pendingCount > 0 && <p role="status">{say("本机仍有待确认记录。请先处理本机队列，再提交复核。", "Resolve pending local entries before submitting for review.")}</p>}
            {openExceptions.length > 0 && <p role="status">{say("请先处理未关闭的异常", "Resolve open exceptions before submission")}: {openExceptions.length}</p>}
            {completeness.ok && openExceptions.length === 0 && !blockReview ? (
              <div className="notice">{say("所有必测项、证据图、追加指令已读确认与阻断异常均已齐备。", "Required checks, photos and acknowledgements are complete. No blocking exceptions remain.")}</div>
            ) : (
              <div style={{ display: "grid", gap: 4, marginBottom: 8 }}>
                {(completeness.missing ?? []).map((m: Row, i: number) => (
                  <div key={i} className="small" style={{ color: "#b91c1c" }}>
                    • [{formatStateLabel(m.kind)}] {zh ? m.label_zh ?? m.label : m.label}: {zh ? m.hint_zh ?? m.hint : m.hint}
                  </div>
                ))}
              </div>
            )}
            <Action
              primary
              disabled={!writable || !completeness.ok || openExceptions.length > 0 || blockReview || Boolean(proofError)}
              run={async () => {
                await request(`/staff/inspection-tasks/${id}/submit`, "POST", { revision: Number(data.revision) });
                reload();
              }}
            >
              {say("提交至复核队列", "Submit for review")}
            </Action>
          </Panel>
        </div>
      </div>
        </div>
        <aside className={captureLayoutMode === "docked" ? layout.captureDockAside : layout.captureTopAside}>
          <PcCaptureConsole
            inspectionTaskId={id}
            workstationId={data.workstation_id ?? null}
            warehouseId={data.warehouse_id ?? null}
            orderPublicNo={data.order_public_no ?? null}
            itemCode={data.item_code ?? null}
            checkpointCode={selectedPointId ?? null}
            checkpointLabel={allChecks.find((c) => c.key === selectedPointId)?.[zh ? "zh" : "label"] ?? selectedPointId ?? null}
            presetCode={data.active_camera_preset_code ?? null}
            onLayoutChange={(mode, widthPx) => {
              setCaptureLayoutMode(mode);
              setCaptureDockWidthPx(widthPx);
            }}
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
                  say(`已将服务端核验原件 ${evId} 通过媒体链路正式绑定到质检任务${selectedPointId ? ` (${selectedPointId})` : ""}。`, `Linked verified original ${evId} to this task${selectedPointId ? ` (${selectedPointId})` : ""}.`),
                );
              } catch (err) {
                setSaveError(err instanceof Error ? err.message : say("无法将证据关联到本检查任务", "Failed to link evidence to inspection task"));
              }
            }}
            onOpenEditor={(evId, list) => {
              setEditorMediaList(list);
              setEditingEvidenceId(evId);
            }}
          />
        </aside>
      </div>
    </section>
  );
}

export function OrderInspectionRouter({ orderRef, actor }: { orderRef: string; actor: Row }) {
  const { say, formatStateLabel } = useInspectionLabels();
  const { data, error, reload } = useLoad(`/staff/orders/${encodeURIComponent(orderRef)}/inspection`);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [switchBlocked, setSwitchBlocked] = useState(false);

  if (error) return <ErrorBlock error={error} />;
  if (!data) return <div className="panel">{say("正在加载订单质检工作台调度…", "Loading inspection tasks…")}</div>;

  const siblings:Row[]=Array.isArray(data.active_task?.sibling_tasks)?data.active_task.sibling_tasks:[];
  const tasks:Row[]=Array.isArray(data.tasks)?data.tasks.map((row:Row)=>{
    const verified=siblings.find(s=>s.id===row.id);
    return verified?.reinspection_code||verified?.original_inspection||verified?.unverified_reinspection ? {...row,...verified}:row;
  }):[];
  const activeTaskId = selectedTaskId ?? (data.recommended_task_id ? String(data.recommended_task_id) : tasks[0] ? String(tasks[0].id) : null);

  if (!activeTaskId) {
    return (
      <Panel title={say(`订单 ${data.order?.public_no ?? orderRef} 质检调度`, `Inspections for order ${data.order?.public_no ?? orderRef}`)} subtitle={say("当前订单尚未编译有效质检任务。", "No inspection tasks have been generated for this order.")}>
        <Action run={async () => { reload(); }}>{say("刷新状态", "Refresh")}</Action>
      </Panel>
    );
  }

  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0, gap: 12, overflowWrap: "anywhere" }}>
      <Panel title={say(`订单 ${data.order?.public_no ?? orderRef} · 多任务切换索引 (${tasks.length} 项)`, `Order ${data.order?.public_no ?? orderRef} · Inspection tasks (${tasks.length})`)}>
        {switchBlocked && <p role="status">{say("当前实物仍有未保存的修改，请先保存再切换。", "Save changes to this sample before switching tasks.")}</p>}
        <div className="actions" style={{ flexWrap: "wrap" }}>
          {tasks.map((t: Row) => (
            <button
              key={String(t.id)}
              type="button"
              className={String(t.id) === activeTaskId ? "button sm primary" : "button sm"}
              style={{ minWidth: 0, maxWidth: "100%", height: "auto", whiteSpace: "normal", overflowWrap: "anywhere", paddingBlock: 8 }}
              disabled={switchBlocked && String(t.id) !== activeTaskId}
              onClick={() => setSelectedTaskId(String(t.id))}
            >
              {t.reinspection_code?`${say("复测","Reinspection")} ${t.reinspection_code} · `:t.original_inspection?say("原检 · ","Original inspection · "):""}
              {taskIdentity(t,say)} · {formatStateLabel(String(t.state))} · {say("已录", "Recorded")} {t.done_count ?? 0}
            </button>
          ))}
        </div>
      </Panel>
      <ThreeColumnInspectionWorkbench key={activeTaskId} id={activeTaskId} actor={actor} onSwitchBlockedChange={setSwitchBlocked} />
    </div>
  );
}
