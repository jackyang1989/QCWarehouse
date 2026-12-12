"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "./locale-context";
import { inverseRotateNormPoint, rotateNormPoint } from "../packages/core/photo-transform-pure";
import { Action, ErrorBlock, Panel, request, Tag, useLoad, type Row } from "./ui";

type AnnotationKind = "rect" | "ellipse" | "arrow" | "polyline" | "text" | "defect_badge";
type ToolMode = AnnotationKind | "privacy_mask" | "crop" | "select";

interface AnnotationShape {
  id: string;
  kind: AnnotationKind;
  color: string;
  stroke_width: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  x2?: number;
  y2?: number;
  points?: Array<{ x: number; y: number }>;
  label?: string;
  defect_id?: string | null;
  defect_no?: string | null;
  non_color_symbol: string;
}

interface PrivacyMask {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  reason: "shipping_waybill_pii" | "unrelated_customer_label" | "staff_badge";
}

interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function EvidencePhotoEditorModal({
  evidenceId,
  inspectionTaskId,
  evidenceList,
  onSelectEvidenceId,
  onClose,
}: {
  evidenceId: string;
  inspectionTaskId: string;
  evidenceList?: Row[];
  onSelectEvidenceId?: (nextId: string) => void;
  onClose: () => void;
}) {
  const zh = useLocale().locale === "zh-CN";
  const say = (cn:string,en:string) => zh ? cn : en;
  const toolLabels:Record<ToolMode,string> = {
    select:say("选择/拖动","Select / move"), rect:say("框选","Rectangle"), ellipse:say("椭圆","Ellipse"),
    arrow:say("箭头","Arrow"), polyline:say("折线","Polyline"), text:say("文字","Text"),
    defect_badge:say("缺陷角标","Defect badge"), crop:say("自由裁剪","Crop"), privacy_mask:say("隐私遮挡","Privacy mask"),
  };
  const versions:Record<string,string> = {
    draft:say("草稿","Draft"), rendering:say("渲染中","Rendering"), ready:say("已生成","Ready"),
    failed:say("渲染失败","Failed"), qa_returned:say("复核退回","Returned"), frozen:say("已冻结","Frozen"),
  };
  const ctxLoad = useLoad(`/staff/evidence/${evidenceId}/editor`);
  const storageKey = `qcw_photo_edit_${evidenceId}`;

  const [tool, setTool] = useState<ToolMode>("rect");
  const [rotationDeg, setRotationDeg] = useState<0 | 90 | 180 | 270>(0);
  const [cropNorm, setCropNorm] = useState<CropBox | null>(null);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [annotations, setAnnotations] = useState<AnnotationShape[]>([]);
  const [privacyMasks, setPrivacyMasks] = useState<PrivacyMask[]>([]);
  const [undoStack, setUndoStack] = useState<AnnotationShape[][]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationShape[][]>([]);
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [activeEditVersionId, setActiveEditVersionId] = useState<string | null>(null);
  const [clientDraftSeq, setClientDraftSeq] = useState<number>(1);
  const [showAnnotatedPreview, setShowAnnotatedPreview] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [labelText, setLabelText] = useState("");
  const [needsLabel, setNeedsLabel] = useState(false);
  const labelInput = useRef<HTMLInputElement>(null);
  const [selectedDefectId, setSelectedDefectId] = useState<string>("");
  const [livePolyline, setLivePolyline] = useState<Array<{ x: number; y: number }> | null>(null);

  // Defect creation form state (D01 / D02...)
  const [newDefectType, setNewDefectType] = useState<string>("");
  const [newPartCode, setNewPartCode] = useState<string>("");
  const [newQty, setNewQty] = useState<string>("1");
  const [newSeverity, setNewSeverity] = useState<"ungraded" | "minor" | "major" | "critical">("ungraded");
  const [newNoteZh, setNewNoteZh] = useState<string>("");
  const [newRole, setNewRole] = useState<"overall_position" | "closeup_annotated" | "ruler_scale" | "color_original">("closeup_annotated");

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const hydratedRef = useRef<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const movingAnnRef = useRef<{ id: string; startPt: { x: number; y: number }; orig: AnnotationShape } | null>(null);

  const d = ctxLoad.data;
  const ev = d?.evidence;
  const editVersions: Row[] = d?.edit_versions ?? [];
  const variants: Row[] = d?.variants ?? [];
  const taskDefects: Row[] = d?.task_defects ?? [];
  const defectTypes: Row[] = d?.defect_types ?? [];
  const garmentParts: Row[] = d?.garment_parts ?? [];
  const latestReadyVariant = variants.find((v) => v.variant_kind === "annotated") ?? null;

  // Reset all per-photo editor state & hydration guard immediately when switching evidenceId
  useEffect(() => {
    hydratedRef.current = null;
    dragStartRef.current = null;
    movingAnnRef.current = null;
    setDirty(false);
    setRotationDeg(0);
    setCropNorm(null);
    setAnnotations([]);
    setPrivacyMasks([]);
    setClientDraftSeq(1);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedAnnId(null);
    setLabelText("");
    setSelectedDefectId("");
    setNeedsLabel(false);
    setActiveEditVersionId(null);
    setShowAnnotatedPreview(false);
    setLivePolyline(null);
    setErrMsg(null);
    setStatusMsg(null);
  }, [evidenceId]);

  useEffect(() => {
    // Wait strictly until response matches active evidenceId so switching photos never hydrates stale payload
    if (!d || d.evidence?.id !== evidenceId || hydratedRef.current === evidenceId) return;
    hydratedRef.current = evidenceId;

    const latest = editVersions[0];
    const openServerVerId = latest && (latest.status === "draft" || latest.status === "failed") ? String(latest.id) : null;
    const minNextSeq = Number(latest?.client_draft_seq ?? 0) + 1;

    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && (!parsed.evidenceId || parsed.evidenceId === evidenceId)) {
          setActiveEditVersionId(openServerVerId);
          setRotationDeg((parsed.rotationDeg ?? 0) as 0 | 90 | 180 | 270);
          setCropNorm(parsed.cropNorm ?? null);
          setAnnotations(Array.isArray(parsed.annotations) ? parsed.annotations : []);
          setPrivacyMasks(Array.isArray(parsed.privacyMasks) ? parsed.privacyMasks : []);
          setClientDraftSeq(Math.max(minNextSeq, Number(parsed.clientDraftSeq ?? 1)));
          setDirty(true);
          setStatusMsg(say("已恢复本地离线草稿，请保存到服务端。", "Local draft restored. Save it to the server."));
          return;
        }
      }
    } catch {
      // ignore corrupted localStorage draft
    }

    setActiveEditVersionId(openServerVerId);
    if (latest) {
      setRotationDeg((latest.rotation_deg ?? 0) as 0 | 90 | 180 | 270);
      setCropNorm(latest.crop_norm ?? null);
      setAnnotations(Array.isArray(latest.annotations) ? latest.annotations : []);
      setPrivacyMasks(Array.isArray(latest.privacy_masks) ? latest.privacy_masks : []);
      setClientDraftSeq(minNextSeq);
    } else {
      setRotationDeg(0);
      setCropNorm(null);
      setAnnotations([]);
      setPrivacyMasks([]);
      setClientDraftSeq(1);
    }
    setDirty(false);
  }, [d, evidenceId, editVersions, storageKey]);

  // Persist offline draft strictly only after active evidenceId is hydrated
  useEffect(() => {
    if (!dirty || hydratedRef.current !== evidenceId) return;
    try {
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({ evidenceId, rotationDeg, cropNorm, annotations, privacyMasks, clientDraftSeq }),
      );
    } catch {
      // ignore quota limits
    }
  }, [dirty, evidenceId, storageKey, rotationDeg, cropNorm, annotations, privacyMasks, clientDraftSeq]);

  function pushAnnotations(next: AnnotationShape[]) {
    setUndoStack((prev) => [...prev.slice(-25), annotations]);
    setRedoStack([]);
    setAnnotations(next);
    setDirty(true);
  }

  function handleUndo() {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s, annotations]);
    setAnnotations(prev);
    setDirty(true);
  }

  function handleRedo() {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, annotations]);
    setAnnotations(next);
    setDirty(true);
  }

  function safeClose() {
    if (dirty && !window.confirm(say("草稿尚未提交到服务端，确定关闭编辑器吗？", "This draft is not saved on the server. Close the editor?"))) {
      return;
    }
    onClose();
  }

  async function saveDraftAndMaybeRender(alsoRender: boolean) {
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const nextSeq = clientDraftSeq + 1;
      setClientDraftSeq(nextSeq);
      const saved = await request(`/staff/evidence/${evidenceId}/edits`, "POST", {
        edit_version_id: activeEditVersionId,
        inspection_task_id: inspectionTaskId,
        rotation_deg: rotationDeg,
        crop_norm: cropNorm,
        zoom_view: { scale: zoomScale, pan_x: 0, pan_y: 0 },
        privacy_masks: privacyMasks,
        annotations,
        client_draft_seq: nextSeq,
      });
      if (saved.stale_ignored) {
        setErrMsg(say("服务端存在更高序列号的草稿，本次旧序列草稿未覆盖服务端记录（本地草稿仍保留）。", "A newer server draft exists. Your older draft did not overwrite it and remains local."));
        return;
      }

      const verId = saved.edit_version?.id as string;
      setActiveEditVersionId(verId);
      setDirty(false);
      window.localStorage.removeItem(storageKey);

      if (alsoRender) {
        const rendered = await request(`/staff/evidence/edits/${verId}/render`, "POST", {});
        setActiveEditVersionId(null);
        setShowAnnotatedPreview(true);
        setStatusMsg(
          say(`非破坏性派生版 v${rendered.variant_version} 渲染成功（原件 SHA-256 保持不变：${String(rendered.original_sha256_preserved).slice(0, 12)}…）。`, `Rendered copy v${rendered.variant_version}. Original SHA-256 unchanged: ${String(rendered.original_sha256_preserved).slice(0, 12)}…`),
        );
      } else {
        setStatusMsg(say(`标注草稿版本 #${saved.edit_version?.edit_version} 已保存至服务端。`, `Draft #${saved.edit_version?.edit_version} saved to server.`));
      }
      ctxLoad.reload();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : say("保存或渲染标注失败", "Could not save or render the edit"));
    }
  }

  // Keyboard shortcuts scoped away from form inputs
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) {
        e.preventDefault();
        handleRedo();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveDraftAndMaybeRender(false);
      } else if (e.key === "Escape") {
        e.preventDefault();
        safeClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function readSvgPoint(e: React.PointerEvent<SVGSVGElement>) {
    const svg = svgRef.current;
    if (!svg) return { x: 0.5, y: 0.5 };
    const ctm = svg.getScreenCTM?.();
    if (ctm) {
      const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
      return { x: clamp01(pt.x / 100), y: clamp01(pt.y / 100) };
    }
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return inverseRotateNormPoint(
      {
        x: clamp01((e.clientX - rect.left) / rect.width),
        y: clamp01((e.clientY - rect.top) / rect.height),
      },
      rotationDeg,
    );
  }

  function handlePointerDown(e: React.PointerEvent<SVGSVGElement>) {
    const pt = readSvgPoint(e);
    if (tool === "select") {
      const hit = [...annotations].reverse().find((a) => {
        if (a.x !== undefined && a.y !== undefined && a.w && a.h) {
          return pt.x >= a.x && pt.x <= a.x + a.w && pt.y >= a.y && pt.y <= a.y + a.h;
        }
        return false;
      });
      setSelectedAnnId(hit?.id ?? null);
      if (hit) {
        movingAnnRef.current = { id: hit.id, startPt: pt, orig: hit };
      }
      return;
    }
    dragStartRef.current = pt;
    if (tool === "polyline") {
      setLivePolyline([pt]);
    }
  }

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    const pt = readSvgPoint(e);
    if (tool === "select" && movingAnnRef.current) {
      const { id, startPt, orig } = movingAnnRef.current;
      const dx = pt.x - startPt.x;
      const dy = pt.y - startPt.y;
      setAnnotations((prev) =>
        prev.map((a) => {
          if (a.id !== id) return a;
          return {
            ...a,
            x: orig.x !== undefined ? Math.max(0, Math.min(1 - (orig.w ?? 0), orig.x + dx)) : undefined,
            y: orig.y !== undefined ? Math.max(0, Math.min(1 - (orig.h ?? 0), orig.y + dy)) : undefined,
            x2: orig.x2 !== undefined ? clamp01(orig.x2 + dx) : undefined,
            y2: orig.y2 !== undefined ? clamp01(orig.y2 + dy) : undefined,
            points: orig.points?.map((p) => ({ x: clamp01(p.x + dx), y: clamp01(p.y + dy) })),
          };
        }),
      );
      setDirty(true);
      return;
    }
    if (tool === "polyline" && livePolyline) {
      const last = livePolyline[livePolyline.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.015) {
        setLivePolyline((prev) => (prev && prev.length < 120 ? [...prev, pt] : prev));
      }
    }
  }

  function handlePointerUp(e: React.PointerEvent<SVGSVGElement>) {
    if (tool === "select" && movingAnnRef.current) {
      movingAnnRef.current = null;
      return;
    }

    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start) return;
    const end = readSvgPoint(e);
    const id = `ann_${Date.now().toString(36)}`;
    const activeDefect = taskDefects.find((df) => df.id === selectedDefectId);

    const withLabel = tool === "text" || tool === "defect_badge";
    if (withLabel && !labelText.trim() && !activeDefect?.defect_no) {
      setNeedsLabel(true);
      labelInput.current?.focus();
      return;
    }
    if (tool === "crop") {
      const r1 = rotateNormPoint(start, rotationDeg);
      const r2 = rotateNormPoint(end, rotationDeg);
      const cx = Math.min(r1.x, r2.x);
      const cy = Math.min(r1.y, r2.y);
      const cw = Math.max(0.08, Math.abs(r2.x - r1.x));
      const ch = Math.max(0.08, Math.abs(r2.y - r1.y));
      setCropNorm({ x: cx, y: cy, w: Math.min(1 - cx, cw), h: Math.min(1 - cy, ch) });
      setDirty(true);
      return;
    }

    if (tool === "privacy_mask") {
      const x = Math.min(start.x, end.x);
      const y = Math.min(start.y, end.y);
      const w = Math.max(0.05, Math.abs(end.x - start.x));
      const h = Math.max(0.05, Math.abs(end.y - start.y));
      setPrivacyMasks((prev) => [
        ...prev,
        { id, x, y, w: Math.min(1 - x, w), h: Math.min(1 - y, h), reason: "shipping_waybill_pii" },
      ]);
      setDirty(true);
      return;
    }

    if (tool === "polyline") {
      const pts = livePolyline && livePolyline.length >= 2 ? [...livePolyline, end] : [start, end];
      setLivePolyline(null);
      pushAnnotations([
        ...annotations,
        {
          id,
          kind: "polyline",
          color: "#dc2626",
          stroke_width: 3,
          points: pts.slice(0, 120),
          defect_id: activeDefect?.id ?? null,
          defect_no: activeDefect?.defect_no ?? null,
          non_color_symbol: "▲",
        },
      ]);
      return;
    }

    if (tool === "arrow") {
      pushAnnotations([
        ...annotations,
        {
          id,
          kind: "arrow",
          color: "#dc2626",
          stroke_width: 3,
          x: start.x,
          y: start.y,
          x2: end.x,
          y2: end.y,
          defect_id: activeDefect?.id ?? null,
          defect_no: activeDefect?.defect_no ?? null,
          non_color_symbol: "▲",
        },
      ]);
      return;
    }

    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    const w = Math.max(0.04, Math.abs(end.x - start.x));
    const h = Math.max(0.04, Math.abs(end.y - start.y));
    pushAnnotations([
      ...annotations,
      {
        id,
        kind: tool === "select" ? "rect" : tool,
        color: "#dc2626",
        stroke_width: 3,
        x,
        y,
        w: Math.min(1 - x, w),
        h: Math.min(1 - y, h),
        label: withLabel ? labelText.trim() || undefined : undefined,
        defect_id: activeDefect?.id ?? null,
        defect_no: activeDefect?.defect_no ?? null,
        non_color_symbol: "▲",
      },
    ]);
  }

  const displayObjectId =
    showAnnotatedPreview && latestReadyVariant
      ? latestReadyVariant.storage_object_id
      : ev?.original_object_id;

  // Map post-rotation cropNorm back to pre-rotation SVG coordinates for faithful overlay rendering
  const preRotCropBox = (() => {
    if (!cropNorm) return null;
    const p1 = inverseRotateNormPoint({ x: cropNorm.x, y: cropNorm.y }, rotationDeg);
    const p2 = inverseRotateNormPoint({ x: cropNorm.x + cropNorm.w, y: cropNorm.y + cropNorm.h }, rotationDeg);
    return {
      x: Math.min(p1.x, p2.x) * 100,
      y: Math.min(p1.y, p2.y) * 100,
      w: Math.abs(p2.x - p1.x) * 100,
      h: Math.abs(p2.y - p1.y) * 100,
    };
  })();

  const selectedAnn = annotations.find((a) => a.id === selectedAnnId) ?? null;

  return (
    <div
      role="dialog"
      className="qcw-photo-editor"
      aria-label={say("非破坏性证据照片编辑器", "Non-destructive evidence editor")}
      style={{
        position: "fixed",
        inset: "clamp(6px,1.4vw,16px)",
        zIndex: 90,
        background: "#ffffff",
        border: "2px solid #0f172a",
        borderRadius: 10,
        boxShadow: "0 20px 50px rgba(0,0,0,0.35)",
        display: "grid",
        gridTemplateRows: "auto minmax(0,1fr)",
        gridTemplateColumns: "minmax(0, 1fr)",
        overflow: "hidden",
      }}
    >
      {/* Top Toolbar */}
      <div
        style={{
          padding: "10px 14px",
          borderBottom: "1px solid #cbd5e1",
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          justifyContent: "space-between",
          background: "#f8fafc",
        }}
      >
        <div className="actions" style={{ alignItems: "center", flexWrap: "wrap" }}>
          <strong>{say("证据照片标注", "Annotate evidence")}</strong>
          {ev && <Tag tone="blue">{say("原件摘要","Original SHA")}: {String(ev.original_sha256).slice(0, 12)}…</Tag>}
          {dirty && <Tag tone="yellow">{say("未保存本地草稿", "Unsaved draft")}</Tag>}
          {(["select", "rect", "ellipse", "arrow", "polyline", "text", "defect_badge", "crop", "privacy_mask"] as const).map((t) => (
            <Action key={t} sm primary={tool === t} run={async () => setTool(t)}>
              {toolLabels[t]}
            </Action>
          ))}
          <Action sm run={async () => { setRotationDeg((((rotationDeg + 90) % 360) as 0 | 90 | 180 | 270)); setDirty(true); }}>
            {say("旋转", "Rotate")} {rotationDeg}°
          </Action>
          {cropNorm && (
            <Action sm run={async () => { setCropNorm(null); setDirty(true); }}>{say("恢复裁剪", "Reset crop")}</Action>
          )}
          <Action sm run={async () => setZoomScale((s) => (s === 1 ? 1.5 : 1))}>
            {zoomScale === 1 ? say("150% 放大", "Zoom to 150%") : say("适应窗口", "Fit to window")}
          </Action>
          <Action sm disabled={undoStack.length === 0} run={async () => handleUndo()}>{say("撤销", "Undo")}</Action>
          <Action sm disabled={redoStack.length === 0} run={async () => handleRedo()}>{say("重做", "Redo")}</Action>
          {selectedAnnId && (
            <Action sm run={async () => { pushAnnotations(annotations.filter((a) => a.id !== selectedAnnId)); setSelectedAnnId(null); }}>
              {say("删除选中", "Delete selected")}
            </Action>
          )}
          <Action sm primary={showAnnotatedPreview} disabled={!latestReadyVariant} run={async () => setShowAnnotatedPreview((v) => !v)}>
            {showAnnotatedPreview ? say("查看原图", "View original") : say("查看标注图", "View annotations")}
          </Action>
        </div>

        <div className="actions">
          <Action sm run={async () => saveDraftAndMaybeRender(false)}>{say("保存草稿", "Save draft")}</Action>
          <Action sm primary run={async () => saveDraftAndMaybeRender(true)}>{say("保存并渲染派生版", "Save and render copy")}</Action>
          <Action sm run={async () => safeClose()}>{say("关闭 (Esc)", "Close (Esc)")}</Action>
        </div>
      </div>

      {/* Main 3-Column Body */}
      <div className="qcw-photo-editor-body">
        {/* Left Rail */}
        <div style={{ display: "grid", gap: 8, alignContent: "start" }}>
          <strong className="small">{say("同任务证据列表", "Task evidence")}</strong>
          {(evidenceList ?? []).map((item) => (
            <Action
              key={item.id}
              sm
              primary={item.id === evidenceId}
              run={async () => {
                if (item.id === evidenceId) return;
                if (dirty && !window.confirm(say("本图的草稿尚未提交到服务端，确认切换吗？", "This photo has an unsaved draft. Switch photos?"))) return;
                onSelectEvidenceId?.(item.id);
              }}
            >
              {item.capture_key}
            </Action>
          ))}
          <strong className="small" style={{ marginTop: 8 }}>{say("当前图片标注","Photo annotations")} ({annotations.length})</strong>
          {annotations.map((ann) => (
            <div key={ann.id} className="actions small">
              <button
                type="button"
                className={selectedAnnId === ann.id ? "button sm primary" : "button sm"}
                onClick={() => setSelectedAnnId(ann.id)}
              >
                {ann.defect_no ?? toolLabels[ann.kind] ?? ann.kind} {ann.label ?? ""}
              </button>
            </div>
          ))}
          {selectedAnn && (
            <label className="small" style={{ marginTop: 6 }}>
              {say("修改选中标注文字：", "Edit selected label: ")}
              <input
                type="text"
                value={selectedAnn.label ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  setAnnotations((prev) => prev.map((a) => (a.id === selectedAnn.id ? { ...a, label: val } : a)));
                  setDirty(true);
                }}
              />
            </label>
          )}
        </div>

        {/* Center High-Resolution Canvas Workspace */}
        <div style={{ display: "grid", gap: 8, alignContent: "start" }}>
          {errMsg && <ErrorBlock error={errMsg} />}
          {statusMsg && <div className="notice">{statusMsg}</div>}
          {ctxLoad.error && <ErrorBlock error={ctxLoad.error} />}
          {!d || d.evidence?.id !== evidenceId ? (
            <div className="panel">{say("正在加载原图与版本历史…", "Loading original and versions…")}</div>
          ) : (
            <div
              style={{
                position: "relative",
                background: "#0f172a",
                borderRadius: 8,
                overflow: "auto",
                minHeight: "clamp(180px,50vh,440px)",
                gridTemplateColumns: "minmax(0, 1fr)",
                display: "grid",
                placeItems: "center",
                padding: 12,
              }}
            >
              <div style={{ position: "relative", transform: `scale(${zoomScale}) rotate(${showAnnotatedPreview ? 0 : rotationDeg}deg)`, transformOrigin: "center" }}>
                {displayObjectId && (
                  <img
                    src={`/api/v1/storage/objects/${displayObjectId}/stream`}
                    alt={String(ev?.capture_key ?? "evidence")}
                    style={{ maxWidth: "100%", maxHeight: 540, display: "block", userSelect: "none" }}
                  />
                )}
                {!showAnnotatedPreview && (
                  <svg
                    ref={svgRef}
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", cursor: tool === "select" ? "move" : "crosshair" }}
                  >
                    {preRotCropBox && (
                      <rect
                        x={preRotCropBox.x}
                        y={preRotCropBox.y}
                        width={preRotCropBox.w}
                        height={preRotCropBox.h}
                        fill="none"
                        stroke="#22c55e"
                        strokeDasharray="2 2"
                        strokeWidth={0.8}
                      />
                    )}
                    {privacyMasks.map((m) => (
                      <rect
                        key={m.id}
                        x={m.x * 100}
                        y={m.y * 100}
                        width={m.w * 100}
                        height={m.h * 100}
                        fill="#111827"
                        fillOpacity={0.92}
                        stroke="#f8fafc"
                        strokeWidth={0.5}
                      />
                    ))}
                    {livePolyline && livePolyline.length >= 2 && (
                      <polyline
                        points={livePolyline.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
                        fill="none"
                        stroke="#dc2626"
                        strokeWidth={0.9}
                      />
                    )}
                    {annotations.map((ann) => {
                      const strokeColor = selectedAnnId === ann.id ? "#2563eb" : ann.color;
                      if (ann.kind === "arrow" && ann.x !== undefined && ann.y !== undefined && ann.x2 !== undefined && ann.y2 !== undefined) {
                        const x1 = ann.x * 100;
                        const y1 = ann.y * 100;
                        const x2 = ann.x2 * 100;
                        const y2 = ann.y2 * 100;
                        const ang = Math.atan2(y2 - y1, x2 - x1);
                        const hLen = 3.2;
                        const hx1 = x2 - hLen * Math.cos(ang - Math.PI / 6);
                        const hy1 = y2 - hLen * Math.sin(ang - Math.PI / 6);
                        const hx2 = x2 - hLen * Math.cos(ang + Math.PI / 6);
                        const hy2 = y2 - hLen * Math.sin(ang + Math.PI / 6);
                        return (
                          <g key={ann.id} onClick={() => setSelectedAnnId(ann.id)}>
                            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={strokeColor} strokeWidth={0.9} />
                            <polygon points={`${x2},${y2} ${hx1},${hy1} ${hx2},${hy2}`} fill={strokeColor} />
                          </g>
                        );
                      }
                      if (ann.kind === "polyline" && ann.points && ann.points.length >= 2) {
                        return (
                          <polyline
                            key={ann.id}
                            points={ann.points.map((p) => `${p.x * 100},${p.y * 100}`).join(" ")}
                            fill="none"
                            stroke={strokeColor}
                            strokeWidth={0.9}
                            onClick={() => setSelectedAnnId(ann.id)}
                          />
                        );
                      }
                      if (ann.kind === "ellipse" && ann.x !== undefined && ann.y !== undefined) {
                        const ew = ann.w ?? 0.08;
                        const eh = ann.h ?? 0.08;
                        return (
                          <ellipse
                            key={ann.id}
                            cx={(ann.x + ew / 2) * 100}
                            cy={(ann.y + eh / 2) * 100}
                            rx={(ew / 2) * 100}
                            ry={(eh / 2) * 100}
                            fill="none"
                            stroke={strokeColor}
                            strokeWidth={0.8}
                            onClick={() => setSelectedAnnId(ann.id)}
                          />
                        );
                      }
                      if (ann.x !== undefined && ann.y !== undefined) {
                        return (
                          <g key={ann.id} onClick={() => setSelectedAnnId(ann.id)}>
                            <rect
                              x={ann.x * 100}
                              y={ann.y * 100}
                              width={(ann.w ?? 0.08) * 100}
                              height={(ann.h ?? 0.08) * 100}
                              fill="none"
                              stroke={strokeColor}
                              strokeWidth={0.8}
                            />
                            {(ann.defect_no || ann.label) && (
                              <text x={ann.x * 100 + 1} y={Math.max(4, ann.y * 100 - 1)} fill="#ffffff" fontSize="3.4" fontWeight="bold">
                                {[ann.defect_no, ann.non_color_symbol, ann.label].filter(Boolean).join(" ")}
                              </text>
                            )}
                          </g>
                        );
                      }
                      return null;
                    })}
                  </svg>
                )}
              </div>
            </div>
          )}

          <div className="actions small">
            <label>
              {say("标注文字：","Label text: ")}
              <input ref={labelInput} type="text" value={labelText} maxLength={120} placeholder={say("例如：开线","e.g. Open seam")}
                aria-invalid={needsLabel} onChange={(e) => { setLabelText(e.target.value); setNeedsLabel(false); }} style={{ width: 150 }} />
            </label>
            <label>
              {say("绑定缺陷号：", "Link a defect: ")}
              <select value={selectedDefectId} onChange={(e) => { setSelectedDefectId(e.target.value); setNeedsLabel(false); }}>
                <option value="">{say("可选关联缺陷号", "Optional defect reference")}</option>
                {taskDefects.map((df) => (
                  <option key={df.id} value={df.id}>{df.defect_no} · {zh ? df.title_zh ?? df.title_en : df.title_en ?? df.title_zh}</option>
                ))}
              </select>
            </label>
            {needsLabel && <p role="alert" className="notice error">{say("请先输入实际观察到的文字或选择已登记的缺陷号，再在照片上标注。", "Enter an observation or select a recorded defect before marking the photo.")}</p>}
          </div>
        </div>

        {/* Right Rail: D01 Defect Creation & Version History */}
        <div style={{ display: "grid", gap: 10, alignContent: "start" }}>
          <Panel title={say("新增缺陷记录", "Record a defect")} subtitle={say("没有客户分级标准时保留「未分级」。不得美化原件或去除污渍。", "Leave ungraded unless the customer supplied a grading standard. Do not retouch or remove stains.")}>
            <div style={{ display: "grid", gap: 6 }}>
              <select aria-label={say("缺陷类型","Defect type")} value={newDefectType} onChange={(e) => setNewDefectType(e.target.value)}>
                <option value="">{say("选择缺陷类型", "Choose defect type")}</option>
                {defectTypes.map((dt) => (
                  <option key={dt.code} value={dt.code}>{zh ? dt.name_zh ?? dt.name_en : dt.name_en ?? dt.name_zh}</option>
                ))}
              </select>
              <select aria-label={say("缺陷部位","Defect location")} value={newPartCode} onChange={(e) => setNewPartCode(e.target.value)}>
                <option value="">{say("选择部位", "Choose location")}</option>
                {garmentParts.map((p) => (
                  <option key={p.code} value={p.code}>{zh ? p.name_zh ?? p.name_en : p.name_en ?? p.name_zh}</option>
                ))}
              </select>
              <div className="actions">
                <input aria-label={say("缺陷数量","Defect quantity")} type="number" min={1} max={999} value={newQty} onChange={(e) => setNewQty(e.target.value)} style={{ width: 64 }} />
                <select aria-label={say("缺陷级别","Defect severity")} value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as any)}>
                  <option value="ungraded">{say("未分级 (默认)", "Ungraded (default)")}</option>
                  <option value="minor">{say("轻微","Minor")}</option>
                  <option value="major">{say("主要","Major")}</option>
                  <option value="critical">{say("严重","Critical")}</option>
                </select>
                <select aria-label={say("证据用途","Photo purpose")} value={newRole} onChange={(e) => setNewRole(e.target.value as any)}>
                  <option value="closeup_annotated">{say("局部标注图", "Annotated detail")}</option>
                  <option value="overall_position">{say("整体位置图", "Overall location")}</option>
                  <option value="ruler_scale">{say("带尺特写图", "Close-up with ruler")}</option>
                  <option value="color_original">{say("颜色原图", "Original color photo")}</option>
                </select>
              </div>
              <input type="text" placeholder={say("中文客观备注（如：左侧缝处约2cm开线）", "On-site notes in Chinese")} value={newNoteZh} onChange={(e) => setNewNoteZh(e.target.value)} />
              <Action
                sm
                primary
                disabled={!newDefectType}
                run={async () => {
                  setErrMsg(null);
                  try {
                    const created = await request(`/staff/inspection-tasks/${inspectionTaskId}/defects`, "POST", {
                      defect_type_code: newDefectType,
                      part_code: newPartCode || undefined,
                      quantity: Number(newQty || 1),
                      severity: newSeverity,
                      note_zh: newNoteZh || undefined,
                      evidence_id: evidenceId,
                      evidence_role: newRole,
                    });
                    setSelectedDefectId(created.id);
                    setStatusMsg(say(`已生成缺陷编号 ${created.defect_no} 并关联当前证据。`, `Defect ${created.defect_no} created and linked to this photo.`));
                    ctxLoad.reload();
                  } catch (e) {
                    setErrMsg(e instanceof Error ? e.message : say("登记缺陷失败", "Could not record defect"));
                  }
                }}
              >
                {say("登记缺陷并关联照片", "Record defect and link photo")}
              </Action>
            </div>
          </Panel>

          <Panel title={say(`版本历史 (${editVersions.length})`, `Version history (${editVersions.length})`)}>
            {editVersions.map((ver) => (
              <div key={ver.id} className="small" style={{ borderBottom: "1px solid #e2e8f0", paddingBottom: 6, marginBottom: 6 }}>
                <div className="actions">
                  <strong>v{ver.edit_version}</strong>
                  <Tag tone={ver.status === "ready" || ver.status === "frozen" ? "green" : ver.status === "failed" || ver.status === "qa_returned" ? "red" : "yellow"}>
                    {versions[ver.status] ?? ver.status}
                  </Tag>
                  {(ver.status === "draft" || ver.status === "failed") && (
                    <Action
                      sm
                      run={async () => {
                        await request(`/staff/evidence/edits/${ver.id}/render`, "POST", {});
                        ctxLoad.reload();
                      }}
                    >
                      {ver.status === "failed" ? say("重试渲染", "Retry render") : say("渲染合成", "Render copy")}
                    </Action>
                  )}
                </div>
                {ver.rendered_sha256 && <div className="muted">{say("派生摘要","Copy SHA")}: {String(ver.rendered_sha256).slice(0, 12)}…</div>}
                {ver.qa_return_reason && <div style={{ color: "#b91c1c" }}>{say("复核退回原因：", "Reviewer comments: ")}{ver.qa_return_reason}</div>}
                {ver.render_error && <div style={{ color: "#b91c1c" }}>{say("渲染失败：", "Render failed: ")}{ver.render_error}</div>}
              </div>
            ))}
          </Panel>
        </div>
      </div>
      <style>{`
        .qcw-photo-editor .actions { margin-block: 0; gap: 6px; }
        .qcw-photo-editor .button { white-space: normal; overflow-wrap: anywhere; }
        .qcw-photo-editor :is(.actions, .action-wrap, .button, select, input, label, .panel) { min-width: 0; max-width: 100%; }
        .qcw-photo-editor-body { display: grid; grid-template-columns: 220px minmax(0,1fr) 330px; gap: 12px; padding: 12px; overflow: auto; }
        .qcw-photo-editor-body > * { min-width: 0; grid-template-columns: minmax(0,1fr); overflow-wrap: anywhere; }
        @media (max-width: 998px) {
          .qcw-photo-editor-body { grid-template-columns: minmax(0,1fr) minmax(190px,30%); }
          .qcw-photo-editor-body > :nth-child(2) { grid-area: 1/1; }
          .qcw-photo-editor-body > :nth-child(3) { grid-column: 1/-1; }
        }
        @media (max-width: 680px) {
          .qcw-photo-editor-body { grid-template-columns: minmax(0,1fr); padding: 8px; }
          .qcw-photo-editor .button.sm { padding: 6px 8px; }
        }
        @media (max-height: 640px), (max-width: 680px) {
          .qcw-photo-editor > :first-child { max-height: 44dvh; overflow-y: auto; }
        }
      `}</style>
    </div>
  );
}
