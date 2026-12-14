"use client";

import { useEffect, useState } from "react";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import type { EnabledLocale } from "../packages/core/locale-contract";
import { useLocale } from "./i18n-client";
import { request, RequestError, stamp, Table, Tag, useLoad, type Row } from "./ui";

interface Props {
  locale: EnabledLocale;
  serviceGroupId?: string;
  orderId?: string;
  groupLabel: string;
  activeSpec: {
    id: string;
    spec_code: string;
    version_no: number;
    title: string;
    status: string;
    unit: string;
    measurement_basis: string;
    evaluation_mode: string;
    spec_sha256: string | null;
  } | null;
  purchaseMaterialsCount: number;
  onUpdated: () => void;
}

interface EditableDraftRow {
  row_id?: string;
  sku_ref?: string | null;
  size_label: string;
  item_index?: number | null;
  point_code: string;
  point_label: string;
  measurement_method?: string;
  circumference_mode: "flat_half" | "full_circumference" | "linear";
  stretch_state?: "natural_relaxed" | "stretched" | "both_recorded";
  unit: "cm" | "inch";
  target_value: string;
  tolerance_plus: string;
  tolerance_minus: string;
  confidence?: number | null;
  low_confidence_flag?: boolean;
  semantic_conflict_flag?: boolean;
  conflict_reason?: string | null;
  human_verified: boolean;
}

interface PurchaseMaterialInputs {
  supplier: string;
  po: string;
  tracking: string;
  notes: string;
}

export function CustomerSizeChartPanel({
  locale,
  serviceGroupId,
  orderId,
  groupLabel,
  activeSpec,
  purchaseMaterialsCount,
  onUpdated,
}: Props) {
  const { locale: ctxLocale } = useLocale();
  const zh = (locale ?? ctxLocale) === "zh-CN";
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<"size_chart" | "purchase">("size_chart");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string>();
  const [noticeMsg, setNoticeMsg] = useState<string>();
  const [materialWarnings, setMaterialWarnings] = useState<string[]>([]);
  const [previewBroken, setPreviewBroken] = useState(false);
  const [showAllRows, setShowAllRows] = useState(false);

  const target = { service_group_id: serviceGroupId, order_id: orderId };
  const query = new URLSearchParams();
  if (orderId) query.set("order_id", orderId);
  if (serviceGroupId) query.set("service_group_id", serviceGroupId);
  const chartLabels: Record<string, [string, string]> = {
    draft: ["Draft", "草稿"], confirmed: ["Confirmed", "已确认"], superseded: ["Superseded", "已被替换"],
    garment_flat: ["Garment flat", "成衣平铺"], garment_full_circumference: ["Garment circumference", "成衣整围"],
    body_size_reference: ["Body reference", "人体参考"], natural_relaxed: ["Relaxed", "自然平放"],
    stretched: ["Stretched", "拉伸后"], both_recorded: ["Relaxed and stretched", "自然与拉伸均记录"],
    flat_half: ["Flat half", "平铺半围"], full_circumference: ["Full circumference", "整围"], linear: ["Linear", "直线"],
    record_actual_only: ["Actual measurements only", "仅记录实测值"], spec_with_tolerance: ["Spec with tolerance", "标准值及公差"],
    conflict: ["Conflict", "有冲突"], low_conf: ["Low confidence", "低置信度"], verified: ["Verified", "已核对"], pending: ["Pending", "待核对"],
  };
  const chartLabel = (key:string) => chartLabels[key]?.[zh ? 1 : 0] ?? "—";
  const ocrStatusLoad = useLoad(expanded ? "/me/ocr/status" : null);
  const specsLoad = useLoad(expanded && query.size ? `/me/size-charts?${query}` : null);
  const historySpecsLoad = useLoad(expanded ? "/me/size-charts?status=confirmed" : null);
  const materialsLoad = useLoad(expanded && !orderId && serviceGroupId ? `/me/purchase-materials?service_group_id=${encodeURIComponent(serviceGroupId)}` : null);

  // Size chart creation form state
  const [rawTableText, setRawTableText] = useState("");
  const [specTitle, setSpecTitle] = useState(zh ? `${groupLabel} 尺码规格` : `${groupLabel} Size Spec`);
  const [selectedSpecId, setSelectedSpecId] = useState<string>("");
  const [confirmFlagged, setConfirmFlagged] = useState(false);
  const [bodySizeConfirmed, setBodySizeConfirmed] = useState(false);
  const [suggestedTolConfirmed, setSuggestedTolConfirmed] = useState(false);
  const [reuseSpecId, setReuseSpecId] = useState("");
  const [manualPointLabel, setManualPointLabel] = useState(zh ? "胸宽（平铺半围）" : "Chest Width (flat half)");
  const [manualSize, setManualSize] = useState("M");
  const [manualTarget, setManualTarget] = useState("54");
  const [manualTol, setManualTol] = useState("1.0");
  const [manualUnit, setManualUnit] = useState<"cm" | "inch">("cm");
  const [manualEvalMode, setManualEvalMode] = useState<"spec_with_tolerance" | "record_actual_only">("spec_with_tolerance");

  // Active draft inline editor state
  const [draftEvalMode, setDraftEvalMode] = useState<"spec_with_tolerance" | "record_actual_only">("spec_with_tolerance");
  const [draftUnit, setDraftUnit] = useState<"cm" | "inch">("cm");
  const [draftBasis, setDraftBasis] = useState<"garment_flat" | "garment_full_circumference" | "body_size_reference">("garment_flat");
  const [draftRows, setDraftRows] = useState<EditableDraftRow[]>([]);

  // Purchase material form state (per-material inputs keyed by ID)
  const [purchaseNote, setPurchaseNote] = useState("");
  const [purchaseFile, setPurchaseFile] = useState<File | null>(null);
  const [sizeChartFile, setSizeChartFile] = useState<File | null>(null);
  const [materialInputs, setMaterialInputs] = useState<Record<string, PurchaseMaterialInputs>>({});

  const specs: Row[] = (specsLoad.data?.specs ?? []).filter((s:Row) =>
    !orderId || (s.order_id === orderId && (s.service_group_id ?? null) === (serviceGroupId ?? null)));
  const activeEditingSpec: Row | undefined = specs.find((s) => s.id === selectedSpecId) ?? specs[0];
  const historySpecs: Row[] = historySpecsLoad.data?.specs ?? [];
  const materials: Row[] = materialsLoad.data?.materials ?? [];
  const ocrEnabled = Boolean(ocrStatusLoad.data?.enabled);

  useEffect(() => {
    setConfirmFlagged(false);
    setBodySizeConfirmed(false);
    setSuggestedTolConfirmed(false);
    setPreviewBroken(false);
    setShowAllRows(false);
    if (activeEditingSpec) {
      setDraftEvalMode(
        activeEditingSpec.evaluation_mode === "record_actual_only"
          ? "record_actual_only"
          : "spec_with_tolerance",
      );
      setDraftUnit(activeEditingSpec.unit === "inch" ? "inch" : "cm");
      const b = activeEditingSpec.measurement_basis;
      setDraftBasis(
        b === "garment_full_circumference" || b === "body_size_reference" ? b : "garment_flat",
      );
      const rawRows = Array.isArray(activeEditingSpec.rows) ? (activeEditingSpec.rows as Row[]) : [];
      setDraftRows(
        rawRows.map((r) => ({
          row_id: r.row_id ? String(r.row_id) : undefined,
          sku_ref: r.sku_ref ? String(r.sku_ref) : null,
          size_label: String(r.size_label ?? "M"),
          item_index: r.item_index != null ? Number(r.item_index) : null,
          point_code: String(r.point_code ?? "pom"),
          point_label: String(r.point_label ?? "Measurement"),
          measurement_method: r.measurement_method ? String(r.measurement_method) : undefined,
          circumference_mode:
            r.circumference_mode === "flat_half" || r.circumference_mode === "full_circumference"
              ? r.circumference_mode
              : "linear",
          stretch_state:
            r.stretch_state === "stretched" || r.stretch_state === "both_recorded"
              ? r.stretch_state
              : "natural_relaxed",
          unit: r.unit === "inch" ? "inch" : "cm",
          target_value: r.target_value != null ? String(r.target_value) : "",
          tolerance_plus: r.tolerance_plus != null ? String(r.tolerance_plus) : "",
          tolerance_minus: r.tolerance_minus != null ? String(r.tolerance_minus) : "",
          confidence: r.confidence != null ? Number(r.confidence) : null,
          low_confidence_flag: Boolean(r.low_confidence_flag),
          semantic_conflict_flag: Boolean(r.semantic_conflict_flag),
          conflict_reason: r.conflict_reason ? String(r.conflict_reason) : null,
          human_verified: Boolean(r.human_verified),
        })),
      );
    } else {
      setDraftRows([]);
    }
  }, [activeEditingSpec?.id, activeEditingSpec?.updated_at]);

  function errText(e: unknown, fallback: string): string {
    if (e instanceof RequestError) {
      return localizeErrorCode(e.code, locale, e.message);
    }
    return e instanceof Error ? e.message : fallback;
  }

  async function uploadPrivateAttachment(file: File): Promise<string> {
    const fd = new FormData();
    fd.set("file", file);
    const res = await request("/me/media", "POST", fd);
    return String(res.id);
  }

  async function createFromPaste() {
    setBusy(true);
    setErrorMsg(undefined);
    setNoticeMsg(undefined);
    try {
      const res = await request("/me/size-charts", "POST", {
        ...target,
        title: specTitle,
        source_kind: "csv_paste",
        raw_table_text: rawTableText,
        evaluation_mode: manualEvalMode,
      });
      setSelectedSpecId(String(res.spec.id));
      setNoticeMsg(
        zh
          ? "已解析粘贴尺码表为草稿，请核对单位与半围/整围后确认锁定。"
          : "Parsed pasted table into draft; review warnings and confirm.",
      );
      specsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to parse table"));
    } finally {
      setBusy(false);
    }
  }

  async function createFromManualRow() {
    setBusy(true);
    setErrorMsg(undefined);
    setNoticeMsg(undefined);
    try {
      const targetNum = manualEvalMode === "record_actual_only" ? null : Number(manualTarget || 0);
      const tolNum = manualEvalMode === "record_actual_only" ? null : Number(manualTol || 0);
      const res = await request("/me/size-charts", "POST", {
        ...target,
        title: specTitle,
        source_kind: "manual",
        evaluation_mode: manualEvalMode,
        unit: manualUnit,
        rows: [
          {
            size_label: manualSize.trim() || "M",
            point_code: manualPointLabel.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "pom_1",
            point_label: manualPointLabel.trim() || "Chest Width",
            circumference_mode: /half|\u534a\u56f4/i.test(manualPointLabel) ? "flat_half" : "linear",
            stretch_state: "natural_relaxed",
            unit: manualUnit,
            target_value: targetNum,
            tolerance_plus: tolNum,
            tolerance_minus: tolNum,
            human_verified: true,
          },
        ],
      });
      setSelectedSpecId(String(res.spec.id));
      setNoticeMsg(
        zh
          ? "已创建手工尺码表草稿，可继续编辑或确认锁定版本。"
          : "Created manual spec draft; edit rows or confirm to lock version.",
      );
      specsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to save manual spec"));
    } finally {
      setBusy(false);
    }
  }

  async function createFromSizeChartFile(useOcr: boolean) {
    if (!sizeChartFile) return;
    setBusy(true);
    setErrorMsg(undefined);
    setNoticeMsg(undefined);
    try {
      const mediaId = await uploadPrivateAttachment(sizeChartFile);
      const res = await request("/me/size-charts", "POST", {
        ...target,
        title: specTitle,
        source_kind: useOcr ? "ocr_assisted" : "manual",
        source_media_id: mediaId,
        evaluation_mode: manualEvalMode,
        unit: manualUnit,
      });
      setSelectedSpecId(String(res.spec.id));
      setNoticeMsg(
        res.ocr_failed
          ? (zh
            ? `原文件已关联（OCR 当前不可用或未识别 [${res.ocr_error_code ?? "FALLBACK"}]），可对照原件直接手工录入或粘贴表格。`
            : `Original file attached; OCR unavailable (${res.ocr_error_code ?? "fallback"}) — manual entry remains unblocked.`)
          : (zh
            ? "已完成尺码表辅助提取，请并列对照原件确认低置信度与单位/半围项后生效。"
            : "OCR candidates extracted; compare side-by-side with the original file and confirm."),
      );
      specsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to upload size chart"));
    } finally {
      setBusy(false);
    }
  }

  async function reuseConfirmedSpec() {
    if (!reuseSpecId) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await request("/me/size-charts", "POST", {
        ...target,
        source_kind: "history_reuse",
        reuse_spec_version_id: reuseSpecId,
      });
      setSelectedSpecId(String(res.spec.id));
      setNoticeMsg(zh ? "已复制历史确认规格为新草稿，请核对后再确认。" : "Copied historical spec into new draft.");
      specsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Reuse failed"));
    } finally {
      setBusy(false);
    }
  }

  function persistDraft(specId:string) {
    return request(`/me/size-charts/${specId}`, "PATCH", {
      evaluation_mode: draftEvalMode,
      unit: draftUnit,
      measurement_basis: draftBasis,
      body_size_conversion_confirmed: bodySizeConfirmed,
      suggested_tolerance_confirmed: suggestedTolConfirmed,
      rows: draftRows.map((r) => ({
        ...(r.row_id ? { row_id: r.row_id } : {}),
        sku_ref: r.sku_ref,
        size_label: r.size_label,
        item_index: r.item_index,
        point_code: r.point_code,
        point_label: r.point_label,
        measurement_method: r.measurement_method,
        circumference_mode: r.circumference_mode,
        stretch_state: r.stretch_state ?? "natural_relaxed",
        unit: r.unit,
        target_value: r.target_value.trim() ? Number(r.target_value) : null,
        tolerance_plus: r.tolerance_plus.trim() ? Number(r.tolerance_plus) : null,
        tolerance_minus: r.tolerance_minus.trim() ? Number(r.tolerance_minus) : null,
        confidence: r.confidence,
        low_confidence_flag: r.low_confidence_flag,
        semantic_conflict_flag: r.semantic_conflict_flag,
        conflict_reason: r.conflict_reason,
        human_verified: r.human_verified,
      })),
    });
  }

  async function saveDraftChanges(specId: string) {
    setBusy(true);
    setErrorMsg(undefined);
    setNoticeMsg(undefined);
    try {
      await persistDraft(specId);
      setNoticeMsg(zh ? "已保存草稿修改与公差，核对无误后可点击确认锁定。" : "Saved draft edits; confirm to lock version.");
      specsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to update draft"));
    } finally {
      setBusy(false);
    }
  }

  async function confirmSpecVersion(specId: string) {
    setBusy(true);
    setErrorMsg(undefined);
    try {
      // Confirm the edited rows, never an older draft still on the server.
      await persistDraft(specId);
      await request(`/me/size-charts/${specId}/confirm`, "POST", {
        evaluation_mode: draftEvalMode,
        unit: draftUnit,
        measurement_basis: draftBasis,
        body_size_conversion_confirmed: bodySizeConfirmed,
        suggested_tolerance_confirmed: suggestedTolConfirmed,
        confirm_flagged_rows: confirmFlagged,
      });
      setNoticeMsg(
        orderId ? (zh ? "候选版本已锁定。请回到要求中选择此版本并提交；仓库标准暂未变更。"
          : "Candidate locked. Select this version in the request and submit it. Warehouse criteria have not changed.")
          : zh
          ? "已锁定不可变尺码规格版本，仓库将按该确认版本执行测量。"
          : "Confirmed & locked immutable measurement spec version.",
      );
      specsLoad.reload();
      historySpecsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Confirm failed"));
    } finally {
      setBusy(false);
    }
  }

  async function reviseSpecVersion(specId: string) {
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await request(`/me/size-charts/${specId}/revise`, "POST", {});
      setSelectedSpecId(String(res.spec.id));
      setNoticeMsg(
        zh
          ? `已创建新修订草稿 v${res.spec.version_no}（原已确认版本保持不可变）。`
          : `Created revision draft v${res.spec.version_no}.`,
      );
      specsLoad.reload();
    } catch (e) {
      setErrorMsg(errText(e, "Revise failed"));
    } finally {
      setBusy(false);
    }
  }

  async function attachOptionalMaterial(runOcr: boolean) {
    setBusy(true);
    setErrorMsg(undefined);
    setNoticeMsg(undefined);
    try {
      let mediaId: string | undefined;
      if (purchaseFile) {
        mediaId = await uploadPrivateAttachment(purchaseFile);
      }
      const res = await request("/me/purchase-materials", "POST", {
        service_group_id: serviceGroupId,
        media_id: mediaId,
        original_filename: purchaseFile?.name,
        customer_note: purchaseNote || undefined,
        run_ocr: Boolean(runOcr && mediaId),
      });
      setMaterialWarnings(Array.isArray(res.warnings) ? (res.warnings as string[]) : []);
      setNoticeMsg(
        res.ocr_failed
          ? (zh
            ? `原件已保存（OCR 未启用/失败 [${res.ocr_error_code ?? "FALLBACK"}]），请在下方手工确认供应商/单号备注；绝不阻断下单。`
            : `Original attached; OCR unavailable (${res.ocr_error_code ?? "fallback"}) — confirm notes manually below.`)
          : (zh
            ? "已保存选填采购资料；提取文字仅作独立候选参考（绝不自动建档或推算 SKU）。"
            : "Optional purchase material saved; extracted text is candidate-only (never auto-creates SKUs or profiles)."),
      );
      setPurchaseNote("");
      setPurchaseFile(null);
      materialsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to save purchase material"));
    } finally {
      setBusy(false);
    }
  }

  function updateMaterialInput(materialId: string, patch: Partial<PurchaseMaterialInputs>) {
    setMaterialInputs((prev) => ({
      ...prev,
      [materialId]: {
        supplier: prev[materialId]?.supplier ?? "",
        po: prev[materialId]?.po ?? "",
        tracking: prev[materialId]?.tracking ?? "",
        notes: prev[materialId]?.notes ?? "",
        ...patch,
      },
    }));
  }

  async function confirmMaterialNotes(materialId: string) {
    setBusy(true);
    setErrorMsg(undefined);
    const cur = materialInputs[materialId] ?? { supplier: "", po: "", tracking: "", notes: "" };
    try {
      await request(`/me/purchase-materials/${materialId}/confirm`, "POST", {
        supplier_names: cur.supplier ? cur.supplier.split(",").map((s) => s.trim()).filter(Boolean) : [],
        platform_order_nos: cur.po ? cur.po.split(",").map((s) => s.trim()).filter(Boolean) : [],
        tracking_nos: cur.tracking ? cur.tracking.split(",").map((s) => s.trim()).filter(Boolean) : [],
        special_notes: cur.notes || undefined,
        apply_hints_to_group: true,
      });
      setNoticeMsg(
        zh
          ? "已人工确认采购备注信息（仅作收货归属核对参考，不影响 QC 计价）。"
          : "Confirmed purchase notes (reference only; never alters QC fees).",
      );
      materialsLoad.reload();
      onUpdated();
    } catch (e) {
      setErrorMsg(errText(e, "Failed to confirm purchase notes"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card flat stack-xs" style={{ padding: 10, borderColor: "#e5e7eb" }}>
      <div className="card-head">
        <div className="row small" style={{ gap: 8, flexWrap: "wrap" }}>
          <strong>{orderId ? (zh ? "新建或修订本范围的尺码表" : "Create or revise a chart for this scope") : zh ? "选填：尺码表规格与采购参考资料" : "Optional: Size Chart & Purchase Reference"}</strong>
          {!orderId && <Tag tone={activeSpec ? "green" : "gray"}>
            {activeSpec
              ? `${activeSpec.spec_code} v${activeSpec.version_no} (${chartLabel(activeSpec.evaluation_mode)})`
              : zh
                ? "未附尺码表 · 默认仅记录实测值"
                : "No chart attached · Record actual only"}
          </Tag>}
          {purchaseMaterialsCount > 0 && (
            <Tag tone="blue">{zh ? `已附资料 ${purchaseMaterialsCount} 份` : `${purchaseMaterialsCount} ref(s)`}</Tag>
          )}
        </div>
        <button type="button" className="button sm ghost" onClick={() => setExpanded((v) => !v)}>
          {expanded ? (zh ? "收起" : "Collapse") : zh ? "展开配置（非必填）" : "Configure (Optional)"}
        </button>
      </div>

      {expanded && (
        <div className="stack-xs" style={{ marginTop: 8 }}>
          <p className="small muted">
            {orderId ? (zh ? "确认规格后还需选中该版本并提交要求。确认不会自动授权或更改仓库作业标准。"
              : "After confirmation, select the version and submit your request. Confirmation alone does not authorize or change warehouse work.") : zh
              ? "全部为选填：无需商品档案、SKU 清单或采购截图即可完成下单；若上传，OCR 仅输出独立文字候选，必须人工确认后才锁定版本。"
              : "100% optional: checkout never requires product profiles, SKUs, or screenshots. Any OCR output stays candidate-only until human confirmation."}
            {" "}
            {ocrStatusLoad.data && !ocrEnabled
              ? zh
                ? "（当前 OCR 未启用，可直接手工/粘贴表格录入，零阻塞）"
                : "(OCR helper disabled — manual & CSV/table entry work normally)"
              : null}
          </p>

          {!orderId && <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className={`button sm ${tab === "size_chart" ? "primary" : "ghost"}`}
              onClick={() => setTab("size_chart")}
            >
              {zh ? "尺码表规格版本" : "Size Chart Spec"}
            </button>
            <button
              type="button"
              className={`button sm ${tab === "purchase" ? "primary" : "ghost"}`}
              onClick={() => setTab("purchase")}
            >
              {zh ? "选填采购凭证 / 备注" : "Optional Purchase Reference"}
            </button>
          </div>}

          {specsLoad.error && <div role="alert">{zh ? "尺码表读取失败。" : "Could not load charts."}
            <button type="button" onClick={specsLoad.reload}>{zh ? "重试" : "Retry"}</button></div>}
          {errorMsg && <div className="small" style={{ color: "#b91c1c" }}>{errorMsg}</div>}
          {noticeMsg && <div className="small" style={{ color: "#0369a1" }}>{noticeMsg}</div>}

          {tab === "size_chart" && (
            <div className="stack-xs">
              <div className="filters-grid">
                <label className="small">
                  {zh ? "规格标题" : "Spec Title"}
                  <input value={specTitle} onChange={(e) => setSpecTitle(e.target.value)} />
                </label>
                <label className="small">
                  {zh ? "判定模式" : "Evaluation Mode"}
                  <select value={manualEvalMode} onChange={(e) => setManualEvalMode(e.target.value as "spec_with_tolerance" | "record_actual_only")}>
                    <option value="spec_with_tolerance">{zh ? "标准值 + 正负公差" : "Spec + +/- tolerance"}</option>
                    <option value="record_actual_only">{zh ? "仅记录实测值（无基准不做合格判定）" : "Record actual measurements only"}</option>
                  </select>
                </label>
                <label className="small">
                  {zh ? "单位" : "Unit"}
                  <select value={manualUnit} onChange={(e) => setManualUnit(e.target.value as "cm" | "inch")}>
                    <option value="cm">cm</option>
                    <option value="inch">inch</option>
                  </select>
                </label>
              </div>

              <div className="split-grid">
                <div className="stack-xs">
                  <label className="small">
                    {zh ? "粘贴表格 / CSV / 文本（支持半胸宽 vs 胸围识别）" : "Paste table / CSV / text"}
                    <textarea
                      rows={4}
                      value={rawTableText}
                      onChange={(e) => setRawTableText(e.target.value)}
                      placeholder={"Point,M,L,XL\nChest Width (flat half) cm,54 +/- 1,56 +/- 1,58 +/- 1"}
                    />
                  </label>
                  <button type="button" className="button sm" disabled={busy || !rawTableText.trim()} onClick={() => void createFromPaste()}>
                    {zh ? "解析粘贴表格生成草稿" : "Parse Pasted Table"}
                  </button>

                  <div className="filters-grid">
                    <label className="small">
                      {zh ? "手工部位" : "Manual Point"}
                      <input value={manualPointLabel} onChange={(e) => setManualPointLabel(e.target.value)} />
                    </label>
                    <label className="small">
                      {zh ? "尺码" : "Size"}
                      <input value={manualSize} onChange={(e) => setManualSize(e.target.value)} />
                    </label>
                    <label className="small">
                      {zh ? "目标值 / 公差" : "Target / +/-Tol"}
                      <div className="row" style={{ gap: 4 }}>
                        <input type="number" step="0.1" value={manualTarget} onChange={(e) => setManualTarget(e.target.value)} style={{ width: 70 }} />
                        <input type="number" step="0.1" value={manualTol} onChange={(e) => setManualTol(e.target.value)} style={{ width: 65 }} />
                      </div>
                    </label>
                  </div>
                  <button type="button" className="button sm" disabled={busy} onClick={() => void createFromManualRow()}>
                    {zh ? "手工添加尺码规格" : "Create Manual Spec"}
                  </button>

                  <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
                    <input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" onChange={(e) => setSizeChartFile(e.target.files?.[0] ?? null)} />
                    <button type="button" className="button sm" disabled={busy || !sizeChartFile} onClick={() => void createFromSizeChartFile(ocrEnabled)}>
                      {ocrEnabled ? (zh ? "上传原件并 OCR 提取" : "Upload & Run OCR") : zh ? "仅关联原件手工录入" : "Attach Original Only"}
                    </button>
                  </div>

                  {historySpecs.length > 0 && (
                    <div className="row small" style={{ gap: 6 }}>
                      <select value={reuseSpecId} onChange={(e) => setReuseSpecId(e.target.value)}>
                        <option value="">{zh ? "复用历史已确认尺码表…" : "Reuse confirmed spec…"}</option>
                        {historySpecs.map((hs) => (
                          <option key={hs.id} value={hs.id}>
                            {hs.spec_code} v{hs.version_no} · {hs.title}
                          </option>
                        ))}
                      </select>
                      <button type="button" className="button sm" disabled={busy || !reuseSpecId} onClick={() => void reuseConfirmedSpec()}>
                        {zh ? "复用" : "Reuse"}
                      </button>
                    </div>
                  )}
                </div>

                <div className="stack-xs">
                  {specs.length > 1 && (
                    <label className="small">
                      {zh ? "切换草稿 / 规格版本" : "Select Draft / Version"}
                      <select
                        value={activeEditingSpec?.id ?? ""}
                        onChange={(e) => setSelectedSpecId(e.target.value)}
                      >
                        {specs.map((sp) => (
                          <option key={sp.id} value={sp.id}>
                            {sp.spec_code} v{sp.version_no} ({chartLabel(sp.status)}) · {sp.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {activeEditingSpec ? (
                    <>
                      <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
                        <strong>{activeEditingSpec.spec_code} v{activeEditingSpec.version_no}</strong>
                        <Tag tone={activeEditingSpec.status === "confirmed" ? "green" : "yellow"}>{chartLabel(activeEditingSpec.status)}</Tag>
                        <Tag tone="blue">{chartLabel(activeEditingSpec.measurement_basis)}</Tag>
                        <Tag tone="gray">{chartLabel(activeEditingSpec.stretch_state)}</Tag>
                        {activeEditingSpec.spec_sha256 && <code className="code">{String(activeEditingSpec.spec_sha256).slice(0, 12)}</code>}
                      </div>

                      {activeEditingSpec.original_media_url && (
                        <div className="stack-xs">
                          <a className="small" href={activeEditingSpec.original_media_url} target="_blank" rel="noreferrer">
                            {zh ? "查看/对比原始尺码表附件 →" : "View original size chart attachment →"}
                          </a>
                          {!previewBroken && (
                            <img
                              src={activeEditingSpec.original_media_url}
                              alt={zh ? "原始尺码表预览" : "Original size chart preview"}
                              style={{ maxHeight: 140, width: "auto", objectFit: "contain", borderRadius: 6, border: "1px solid #e5e7eb" }}
                              onError={() => setPreviewBroken(true)}
                            />
                          )}
                        </div>
                      )}

                      {(activeEditingSpec.semantic_warnings ?? []).map((w: Row, idx: number) => (
                        <div key={idx} className="small" style={{ color: "#b45309", background: "#fffbeb", padding: 6, borderRadius: 6 }}>
                          <strong>[{w.code}]</strong> {w.message}
                        </div>
                      ))}

                      {activeEditingSpec.status === "draft" ? (
                        <div className="stack-xs">
                          <div className="filters-grid">
                            <label className="small">
                              {zh ? "草稿判定模式" : "Draft Mode"}
                              <select value={draftEvalMode} onChange={(e) => setDraftEvalMode(e.target.value as "spec_with_tolerance" | "record_actual_only")}>
                                <option value="spec_with_tolerance">{zh ? "标准值 + 公差" : "Spec + Tolerance"}</option>
                                <option value="record_actual_only">{zh ? "仅记录实测值" : "Record actual only"}</option>
                              </select>
                            </label>
                            <label className="small">
                              {zh ? "统一单位" : "Unit"}
                              <select value={draftUnit} onChange={(e) => setDraftUnit(e.target.value as "cm" | "inch")}>
                                <option value="cm">cm</option>
                                <option value="inch">inch</option>
                              </select>
                            </label>
                            <label className="small">
                              {zh ? "测量口径" : "Basis"}
                              <select value={draftBasis} onChange={(e) => setDraftBasis(e.target.value as "garment_flat" | "garment_full_circumference" | "body_size_reference")}>
                                <option value="garment_flat">{zh ? "成衣平铺" : "Garment flat"}</option>
                                <option value="garment_full_circumference">{zh ? "成衣整围" : "Garment full circum."}</option>
                                <option value="body_size_reference">{zh ? "人体参考 (需人工确认)" : "Body size reference"}</option>
                              </select>
                            </label>
                          </div>

                          {draftRows.length > 0 ? (
                            <Table
                              headers={[
                                zh ? "尺码/SKU" : "Size/SKU",
                                zh ? "点位" : "Point",
                                zh ? "口径/单位" : "Mode/Unit",
                                zh ? "目标值" : "Target",
                                zh ? "公差 (+ / -)" : "Tol (+/-)",
                                zh ? "人工核对" : "Verified",
                              ]}
                              rows={(showAllRows ? draftRows : draftRows.slice(0, 15)).map((r, idx) => [
                                <span key="s">{r.sku_ref ? `${r.sku_ref} / ${r.size_label}` : r.size_label}</span>,
                                <span key="p">{r.point_label}</span>,
                                <div key="mu" className="row" style={{ gap: 4 }}>
                                  <select
                                    value={r.circumference_mode}
                                    onChange={(e) => {
                                      const v = e.target.value as EditableDraftRow["circumference_mode"];
                                      setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, circumference_mode: v } : row)));
                                    }}
                                  >
                                    <option value="flat_half">{chartLabel("flat_half")}</option>
                                    <option value="full_circumference">{chartLabel("full_circumference")}</option>
                                    <option value="linear">{chartLabel("linear")}</option>
                                  </select>
                                  <select
                                    value={r.unit}
                                    onChange={(e) => {
                                      const v = e.target.value as "cm" | "inch";
                                      setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, unit: v } : row)));
                                    }}
                                  >
                                    <option value="cm">cm</option>
                                    <option value="inch">inch</option>
                                  </select>
                                </div>,
                                <input
                                  key="tv"
                                  type="number"
                                  step="0.1"
                                  style={{ width: 64 }}
                                  value={r.target_value}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, target_value: v } : row)));
                                  }}
                                />,
                                <div key="tl" className="row" style={{ gap: 4 }}>
                                  <input
                                    type="number"
                                    step="0.1"
                                    style={{ width: 52 }}
                                    value={r.tolerance_plus}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, tolerance_plus: v } : row)));
                                    }}
                                  />
                                  <input
                                    type="number"
                                    step="0.1"
                                    style={{ width: 52 }}
                                    value={r.tolerance_minus}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, tolerance_minus: v } : row)));
                                    }}
                                  />
                                </div>,
                                <label key="hv" className="row small" style={{ gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    checked={r.human_verified}
                                    onChange={(e) => {
                                      const ck = e.target.checked;
                                      setDraftRows((prev) => prev.map((row, i) => (i === idx ? { ...row, human_verified: ck } : row)));
                                    }}
                                  />
                                  {r.semantic_conflict_flag || r.low_confidence_flag ? (
                                    <Tag tone="yellow">{chartLabel(r.semantic_conflict_flag ? "conflict" : "low_conf")}</Tag>
                                  ) : null}
                                </label>,
                              ])}
                            />
                          ) : (
                            <p className="small muted">{zh ? "当前规格仅记录实测值或待添行。" : "Record-actual-only or no rows added yet."}</p>
                          )}

                          {draftRows.length > 15 && (
                            <button type="button" className="button sm ghost" onClick={() => setShowAllRows((v) => !v)}>
                              {showAllRows
                                ? (zh ? "仅显示前 15 行" : "Show first 15 rows")
                                : (zh ? `展开全部 ${draftRows.length} 行` : `Show all ${draftRows.length} rows`)}
                            </button>
                          )}

                          <button type="button" className="button sm" disabled={busy} onClick={() => void saveDraftChanges(activeEditingSpec.id)}>
                            {zh ? "保存草稿编辑与公差" : "Save Draft Changes"}
                          </button>

                          {draftBasis === "body_size_reference" && (
                            <label className="row small" style={{ gap: 6 }}>
                              <input type="checkbox" checked={bodySizeConfirmed} onChange={(e) => setBodySizeConfirmed(e.target.checked)} />
                              <span>{zh ? "我已确认人体参考尺码并核实平铺/成衣转换关系" : "Confirm body-size reference conversion"}</span>
                            </label>
                          )}
                          {activeEditingSpec.tolerance_source === "platform_suggested_confirmed" && (
                            <label className="row small" style={{ gap: 6 }}>
                              <input type="checkbox" checked={suggestedTolConfirmed} onChange={(e) => setSuggestedTolConfirmed(e.target.checked)} />
                              <span>{zh ? "我确认采用平台建议的默认公差" : "Confirm platform-suggested tolerance defaults"}</span>
                            </label>
                          )}
                          <label className="row small" style={{ gap: 6 }}>
                            <input type="checkbox" checked={confirmFlagged} onChange={(e) => setConfirmFlagged(e.target.checked)} />
                            <span>{zh ? "我已人工核对原图/单位/半围与低置信度行" : "I verified flagged / low-confidence rows against original"}</span>
                          </label>
                          <button type="button" className="button sm primary" disabled={busy} onClick={() => void confirmSpecVersion(activeEditingSpec.id)}>
                            {zh ? "人工确认并锁定规格版本" : "Confirm & Lock Spec Version"}
                          </button>
                        </div>
                      ) : (
                        <>
                          {(activeEditingSpec.rows ?? []).length > 0 ? (
                            <Table
                              headers={[zh ? "尺码/SKU" : "Size/SKU", zh ? "点位" : "Point", zh ? "口径/单位" : "Basis/Unit", zh ? "目标±公差" : "Target±Tol", zh ? "状态" : "State"]}
                              rows={(showAllRows ? (activeEditingSpec.rows as Row[]) : (activeEditingSpec.rows as Row[]).slice(0, 15)).map((r) => [
                                <span key="s">{r.sku_ref ? `${r.sku_ref} / ${r.size_label}` : r.size_label}</span>,
                                <span key="p">{r.point_label}</span>,
                                <span key="b" className="small">{chartLabel(r.circumference_mode)} · {r.unit}</span>,
                                <span key="v" className="mono">{r.target_value != null ? `${r.target_value} +${r.tolerance_plus ?? 0}/-${r.tolerance_minus ?? 0}` : chartLabel("record_actual_only")}</span>,
                                <Tag key="st" tone={r.semantic_conflict_flag || r.low_confidence_flag ? "yellow" : r.human_verified ? "green" : "gray"}>
                                  {chartLabel(r.semantic_conflict_flag ? "conflict" : r.low_confidence_flag ? "low_conf" : r.human_verified ? "verified" : "pending")}
                                </Tag>,
                              ])}
                            />
                          ) : (
                            <p className="small muted">{zh ? "仅记录实测值。" : "Record-actual-only."}</p>
                          )}
                          {(activeEditingSpec.rows ?? []).length > 15 && (
                            <button type="button" className="button sm ghost" onClick={() => setShowAllRows((v) => !v)}>
                              {showAllRows
                                ? (zh ? "仅显示前 15 行" : "Show first 15 rows")
                                : (zh ? `展开全部 ${(activeEditingSpec.rows as Row[]).length} 行` : `Show all ${(activeEditingSpec.rows as Row[]).length} rows`)}
                            </button>
                          )}
                          <button type="button" className="button sm" disabled={busy} onClick={() => void reviseSpecVersion(activeEditingSpec.id)}>
                            {zh ? "基于此版本创建新修订" : "Create New Revision"}
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    <p className="small muted">{orderId ? (zh ? "当前范围暂无尺码表。" : "No charts for this scope yet.") : zh ? "本服务组尚未绑定尺码表版本，默认按实测值记录。" : "No size chart attached yet; warehouse records actual measurements by default."}</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {tab === "purchase" && (
            <div className="stack-xs">
              <p className="small" style={{ color: "#b45309" }}>
                {zh
                  ? "提示：采购凭证上的商品售价/实付金额仅用于您核对供应商包裹归属，绝不等于 QC 服务费，系统亦不据此自动建档或推断 SKU。"
                  : "Note: Seller purchase amounts on screenshots are never QC fees, and OCR never fabricates SKUs or product profiles."}
              </p>
              {materialWarnings.length > 0 && (
                <div className="small" style={{ color: "#b45309", background: "#fffbeb", padding: 6, borderRadius: 6 }}>
                  {materialWarnings.join(" · ")}
                </div>
              )}
              <div className="filters-grid">
                <label className="small">
                  {zh ? "选填采购截图 / 商业发票 PDF" : "Optional Screenshot / Invoice PDF"}
                  <input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" onChange={(e) => setPurchaseFile(e.target.files?.[0] ?? null)} />
                </label>
                <label className="small">
                  {zh ? "到货/混装备注（可多商家）" : "Arrival / Multi-supplier Note"}
                  <input value={purchaseNote} onChange={(e) => setPurchaseNote(e.target.value)} placeholder={zh ? "如：2家店共50件，先寄到仓…" : "Optional packing/supplier note"} />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="button sm" disabled={busy || (!purchaseFile && !purchaseNote.trim())} onClick={() => void attachOptionalMaterial(false)}>
                  {zh ? "保存资料/备注（不走 OCR）" : "Save Note / Attachment Only"}
                </button>
                {purchaseFile && (
                  <button type="button" className="button sm primary" disabled={busy} onClick={() => void attachOptionalMaterial(true)}>
                    {zh ? "保存并提取可选文字候选" : "Attach & Extract Candidates"}
                  </button>
                )}
              </div>

              {materials.map((m) => {
                const matVal = materialInputs[m.id] ?? { supplier: "", po: "", tracking: "", notes: "" };
                return (
                  <div key={m.id} className="card flat stack-xs" style={{ padding: 8 }}>
                    <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
                      <Tag tone={m.confirmation_status === "confirmed" ? "green" : m.confirmation_status === "ocr_failed_manual_fallback" ? "yellow" : "blue"}>
                        {m.confirmation_status}
                      </Tag>
                      <span className="small">{m.original_filename ?? m.material_kind}</span>
                      <span className="small muted">{stamp(m.created_at, true)}</span>
                      {m.original_media_url && (
                        <a href={m.original_media_url} target="_blank" rel="noreferrer">
                          {zh ? "查看原件" : "Original"}
                        </a>
                      )}
                    </div>
                    {(m.extracted_text_candidates ?? []).length > 0 && (
                      <div className="small muted">
                        {zh ? "独立文字候选：" : "Independent candidates: "}
                        {(m.extracted_text_candidates as Row[]).map((c) => `${c.field_kind}:${c.text}`).join(" · ")}
                      </div>
                    )}
                    {m.confirmation_status !== "confirmed" && (
                      <div className="filters-grid">
                        <input
                          className="small"
                          placeholder={zh ? "确认供应商别名" : "Confirm supplier(s)"}
                          value={matVal.supplier}
                          onChange={(e) => updateMaterialInput(m.id, { supplier: e.target.value })}
                        />
                        <input
                          className="small"
                          placeholder={zh ? "确认采购单号" : "Confirm PO ref(s)"}
                          value={matVal.po}
                          onChange={(e) => updateMaterialInput(m.id, { po: e.target.value })}
                        />
                        <input
                          className="small"
                          placeholder={zh ? "确认快递单号" : "Confirm tracking no(s)"}
                          value={matVal.tracking}
                          onChange={(e) => updateMaterialInput(m.id, { tracking: e.target.value })}
                        />
                        <input
                          className="small"
                          placeholder={zh ? "补充混装/分批备注" : "Optional special notes"}
                          value={matVal.notes}
                          onChange={(e) => updateMaterialInput(m.id, { notes: e.target.value })}
                        />
                        <button type="button" className="button sm primary" disabled={busy} onClick={() => void confirmMaterialNotes(m.id)}>
                          {zh ? "人工确认应用备注" : "Confirm Reference Notes"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
