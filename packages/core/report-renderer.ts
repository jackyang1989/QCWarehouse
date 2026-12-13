import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFString, PDFHexString, PDFName, rgb, beginText, endText, setFillingColor, setFontAndSize, setTextMatrix, showText, type PDFFont, type PDFPage } from "pdf-lib";
import sharp from "sharp";
import { readReportFont } from "./report-font";
import { canonicalReportCheck, reportBenchmarkState, reportCaptureName, reportCheckDimension, reportCheckName, reportCustodyEvent, reportResultStatus,
  reportTitleOrFallback } from "./report-localization";
import { normalizeMeasurementUnit } from "./measurement-units";
import { BRAND_ASSETS } from "./brand";
import { reportMediaSource } from "./report-evidence";
import { evaluateBenchmarkMeasurement, numericMeasurement, type BenchmarkComparison } from "./measurement-execution";
import { comparableValue, comparisonMember, comparisonMetricSpreads, type MeasurementTask } from "./report-reinspection-groups";
import { validateAndSanitizeSvg } from "./svg-sanitizer";
import type { MeasurementSvgView, MeasurementPoint } from "./measurement-templates";
import { z } from "zod";
import { pool, transaction, type DB } from "../db";
import { audit, guard, lock, one, uuid, type Actor } from "./common";
import { QUEUE_EXECUTION_POOLS } from "./queue-contract";
import { claimReportRenderLease, hasCurrentReportRenderLease, renewReportRenderLease } from "./report-render-leases";
import { startWorkerLeaseHeartbeat } from "./worker-lease";
import { isGlobalMaintenancePaused } from "./worker-runtime";
import { appOrigin } from "./auth";
import { encodeQrMatrix, renderQrSvg } from "./qr-code";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { assertProductionStorageAllowed, type ObjectStorageProvider } from "./object-storage";
import { requireStaffPermission } from "./rbac-admin";
import {
  resolveBusinessReportScope,
  sha256Canonical,
  type ReportArtifactKind,
  type ReportLocale,
} from "./report-facts";
import {
  resolvePublishedReportTemplate,
  type CopyBundle,
  type PageConfig,
  type ReportTemplateKind,
  type SectionConfig,
  type SectionDisplayCondition,
} from "./report-templates";
import { resolveConfiguredWriteProvider, type StorageInstanceRow } from "./storage-hub";
import { getRuntimeObjectStorageProvider, resolveObjectStorageProviderForRead } from "./storage-service";

export const REPORT_RENDERER_VERSION = "qcw-a4-same-source/1.2.1";

let cachedCjkFontBytes: { regular: Buffer; bold: Buffer } | null = null;

function loadCjkFontBytes(): { regular: Buffer; bold: Buffer } {
  if (!cachedCjkFontBytes) {
    cachedCjkFontBytes = { regular: readReportFont("regular"), bold: readReportFont("bold") };
  }
  return cachedCjkFontBytes;
}

export const PREVIEW_SCENARIOS = [
  "standard_no_tolerance",
  "large_batch_50_items",
  "with_tolerances_and_video",
  "special_chars_and_missing_diff",
] as const;
export type PreviewScenario = (typeof PREVIEW_SCENARIOS)[number];

export const previewTemplateSchema = z.object({
  locale: z.enum(["en-US", "zh-CN"]).default("en-US"),
  artifact_kind: z.enum(["pdf", "online_document"]).default("online_document"),
  scenario: z.enum(PREVIEW_SCENARIOS).default("standard_no_tolerance"),
  fact_version_id: z.string().uuid().optional(),
});

export interface TemplateRenderSnapshot {
  version_id: string;
  template_code: string;
  template_kind: ReportTemplateKind;
  version_no: number;
  semantic_version: string;
  config_hash: string;
  page_config: PageConfig;
  sections_config: SectionConfig[];
  copy_bundle: CopyBundle;
}

export interface CanonicalMeasurementRow {
  sample_code: string;
  point_key: string;
  component: string;
  status: string;
  actual_display: string;
  unit: string;
  spec_display: string;
  deviation_display: string;
  within_tolerance: boolean | null;
  reason: string | null;
}

export interface CanonicalDefectRow {
  defect_no: string;
  title: string;
  severity: string;
  quantity: number;
  description: string;
  note: string | null;
  sample_code?: string;
  part?: string;
  evidence_count: number;
  original_hashes: string[];
}

export interface CanonicalEvidenceRow {
  evidence_id: string;
  capture_key: string;
  media_kind: string;
  purpose: string;
  original_sha256: string;
  annotated_sha256: string | null;
  edit_version_id?: string | null;
  sample_code?: string;
  defect_nos?:string[];
  capture_time?:string;
  point_label?:string;
  clip?: { item_code:string; demonstration:string; duration_ms:number; max_duration_sec:number };

}

export interface CanonicalComparisonSpread {
  item_key: string;
  unit: string;
  sample_count_recorded: number;
  expected_member_count: number;
  values_by_member?: Record<string, number | null>;
  min_display: string;
  max_display: string;
  diff_display: string;
}

export interface CanonicalComparisonMember {
  item_code: string;
  supplier_alias: string | null;
  product_name: string | null;
  sku_code: string | null;
  color_label: string | null;
  size_label: string | null;
}

export interface CanonicalComparisonSideBySide {
  check_key: string | null;
  member_count: number;
  diff_summary: string;
  severity: string;
}

export interface CanonicalSectionBlock {
  key: string;
  title: string;
  display_condition: SectionDisplayCondition;
  columns?: string[];
  photo_layout?: string;
}

type CanonicalVisualObservation = {
  additional_check?:true;
  sample_code: string; module_code: string; title: string; observation: string;
  method: string; limit: string; context: string[];
  photos: Array<{ evidence_id: string; original_sha256: string }>;
};

export interface CanonicalRenderDocument {
  renderer_version: string;
  locale: ReportLocale;
  template_version_id: string;
  template_code: string;
  template_kind: ReportTemplateKind;
  template_semantic_version: string;
  template_config_hash: string;
  fact_version_id: string | null;
  fact_version: number;
  fact_hash: string;
  report_code: string;
  order_public_no: string;
  category_slug: string;
  offer_sku_code: string;
  page_config: PageConfig;
  copy: {
    report_title: string;
    subtitle: string;
    scope_notice: string;
    no_tolerance_notice: string;
    uninspected_notice: string;
    signoff_label: string;
    not_inspected_items: string[];
  };
  flags: Record<SectionDisplayCondition, boolean>;
  conditional_sections_included: string[];
  conditional_sections_omitted: string[];
  sections: CanonicalSectionBlock[];
  sampling: {
    selection_method: string;
    declared_qty: number;
    arrived_physical_qty: number;
    selected_for_inspection_qty: number;
    uninspected_custody_only_qty: number;
    inspected_item_codes: string[];
    uninspected_item_codes: string[];
    variant_assignments?: Array<{ item_code: string; variant: string; addons: string[] }>;
  };
  measurements: CanonicalMeasurementRow[];
  visual_checks?: CanonicalMeasurementRow[];
  visual_observations?: CanonicalVisualObservation[];
  commercial_photos?: Array<{ item_code:string; title:string; detail?:string; evidence_id:string; original_sha256:string }>;

  tolerance_stats: {
    evaluated_count: number;
    within_count: number;
    out_of_tolerance_count: number;
    pass_rate_display: string | null;
  };
  defects: CanonicalDefectRow[];
  photos: CanonicalEvidenceRow[];
  diagrams?: {caption:string; svg:string; legend:string[]}[];
  videos: CanonicalEvidenceRow[];
  packaging_items: CanonicalMeasurementRow[];
  comparison_spreads: CanonicalComparisonSpread[];
  comparison_members?: CanonicalComparisonMember[];
  comparison_side_by_side?: CanonicalComparisonSideBySide[];
  comparison_size_variance_note?: string | null;
  benchmarks: Array<{
    benchmark_code: string;
    version: number;
    seal_code: string | null;
    state: string;
    spec_hash: string;
    measurement_snapshot: Record<string, unknown>;
  }>;
  benchmark_callout_events: Array<{
    event_type: string;
    seal_code_before: string | null;
    seal_code_after: string | null;
    note: string | null;
    created_at: string;
  }>;
  benchmark_deltas?: Array<{
    benchmark_code: string;
    item_code: string;
    metric_key: string;
    baseline_display: string;
    actual_display: string;
    delta_display: string;
    unit: string;
  }>;
  warnings: string[];
  verification_path?: string;
  is_test_sample?: boolean;
  sample_badge?: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMissing(v: unknown): string {
  if (v === null || v === undefined) return "—";
  const s = String(v).trim();
  return s.length > 0 ? s : "—";
}

function resolveTranslationMap(
  snapshot: Array<Record<string, unknown>> | null | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(snapshot)) return map;
  for (const item of snapshot) {
    const k = typeof item.source_key === "string" ? item.source_key : null;
    const t = typeof item.translated_text === "string" ? item.translated_text : null;
    if (k && t) map.set(k, t);
  }
  return map;
}

export function buildPreviewFactsForScenario(
  scenario: PreviewScenario,
  templateKind: ReportTemplateKind,
): { facts: Record<string, unknown>; fact_version: number; fact_hash: string } {
  const reportKind =
    templateKind === "sample_comparison"
      ? "sample_comparison"
      : templateKind === "golden_sample_matching"
        ? "golden_sample_matching"
        : "product_inspection";

  if (scenario === "large_batch_50_items") {
    const tasks = Array.from({ length: 50 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      state: "QA_APPROVED",
      warehouse_item_id: `item-${idx + 1}`,
      item_code: `S-BATCH-${String(idx + 1).padStart(3, "0")}`,
      group_id: null,
      compiled_modules: ["measurements", "visual"],
    }));
    const inspection_results = tasks.flatMap((t, idx) => [
      {
        id: `res-len-${idx + 1}`,
        task_id: t.id,
        item_key: "body_length",
        component: "measurement",
        attempt: 1,
        status: "RECORDED",
        typed_value: Number((70 + (idx % 7) * 0.25).toFixed(2)),
        unit: "cm",
        method: "calibrated_tape",
        reason: null,
        tolerance: null,
      },
      {
        id: `res-chest-${idx + 1}`,
        task_id: t.id,
        item_key: "chest_width",
        component: "measurement",
        attempt: 1,
        status: "RECORDED",
        typed_value: Number((54 + (idx % 5) * 0.2).toFixed(2)),
        unit: "cm",
        method: "calibrated_tape",
        reason: null,
        tolerance: null,
      },
    ]);
    const facts: Record<string, unknown> = {
      schema_version: "2026.1.0",
      report_kind: reportKind,
      business_report_code: "RB-PREVIEW-BATCH50",
      scope: {
        order_public_no: "QW-PREVIEW50",
        category_slug: "apparel-tops",
        offer_sku_code: "QC-BATCH-50",
      },
      sampling_disclosure: {
        selection_method: "random_seeded",
        declared_qty: 60,
        arrived_physical_qty: 60,
        selected_for_inspection_qty: 50,
        uninspected_custody_only_qty: 10,
        inspected_item_codes: tasks.map((t) => t.item_code),
        uninspected_custody_items: Array.from({ length: 10 }, (_, i) => ({
          item_code: `S-CUSTODY-${String(i + 1).padStart(2, "0")}`,
        })),
      },
      tasks,
      inspection_results,
      defects: [
        {
          id: "def-1",
          defect_no: "D01",
          title_en: "Loose thread at hem",
          title_zh: "下摆线头未剪净",
          quantity: 2,
          severity: "minor",
          description_en: "Observed 8mm loose thread on S-BATCH-003 and S-BATCH-019.",
          description_zh: "在 S-BATCH-003 与 S-BATCH-019 下摆处观察到约 8mm 线头。",
          note_en: null,
          note_zh: null,
          evidence_links: [],
        },
      ],
      evidence_index: [
        {
          evidence_id: "ev-p1",
          capture_key: "cap-batch-front",
          media_kind: "photo",
          evidence_purpose: "inspection_shot",
          original_sha256: "a".repeat(64),
          latest_rendered_sha256: "b".repeat(64),
        },
      ],
    };
    return { facts, fact_version: 1, fact_hash: sha256Canonical(facts) };
  }

  if (scenario === "with_tolerances_and_video") {
    const facts: Record<string, unknown> = {
      schema_version: "2026.1.0",
      report_kind: reportKind,
      business_report_code: "RB-PREVIEW-TOLVID",
      scope: {
        order_public_no: "QW-PREVIEWTV",
        category_slug: "hardgoods-bottles",
        offer_sku_code: "QC-FULL-PKG-VID",
      },
      sampling_disclosure: {
        selection_method: "full",
        declared_qty: 2,
        arrived_physical_qty: 2,
        selected_for_inspection_qty: 2,
        uninspected_custody_only_qty: 0,
        inspected_item_codes: ["S-TV-001", "S-TV-002"],
        uninspected_custody_items: [],
      },
      tasks: [
        {
          id: "t-tv-1",
          state: "QA_APPROVED",
          item_code: "S-TV-001",
          compiled_modules: ["measurements", "packaging_check", "video"],
        },
        {
          id: "t-tv-2",
          state: "QA_APPROVED",
          item_code: "S-TV-002",
          compiled_modules: ["measurements", "packaging_check", "video"],
        },
      ],
      inspection_results: [
        {
          id: "r-tv-1",
          task_id: "t-tv-1",
          item_key: "outer_diameter",
          component: "measurement",
          attempt: 1,
          status: "RECORDED",
          typed_value: 74.1,
          unit: "mm",
          method: "digital_caliper",
          reason: null,
          tolerance: {
            customer_supplied: true,
            target: 74.0,
            plus: 0.5,
            minus: 0.5,
            unit: "mm",
            deviation: 0.1,
            within_customer_tolerance: true,
          },
        },
        {
          id: "r-tv-2",
          task_id: "t-tv-2",
          item_key: "outer_diameter",
          component: "measurement",
          attempt: 1,
          status: "RECORDED",
          typed_value: 74.9,
          unit: "mm",
          method: "digital_caliper",
          reason: null,
          tolerance: {
            customer_supplied: true,
            target: 74.0,
            plus: 0.5,
            minus: 0.5,
            unit: "mm",
            deviation: 0.9,
            within_customer_tolerance: false,
          },
        },
        {
          id: "r-tv-pkg",
          task_id: "t-tv-1",
          item_key: "barcode_scannable",
          component: "packaging",
          attempt: 1,
          status: "RECORDED",
          typed_value: "Verified EAN-13 scan",
          unit: null,
          method: "visual",
          reason: null,
          tolerance: null,
        },
      ],
      defects: [],
      evidence_index: [
        {
          evidence_id: "ev-tv-photo",
          capture_key: "cap-tv-front",
          media_kind: "photo",
          evidence_purpose: "inspection_shot",
          original_sha256: "1".repeat(64),
          latest_rendered_sha256: null,
        },
        {
          evidence_id: "ev-tv-video",
          capture_key: "cap-tv-leak-video",
          media_kind: "video",
          evidence_purpose: "inspection_shot",
          original_sha256: "2".repeat(64),
          latest_rendered_sha256: null,
        },
      ],
      golden_benchmark: {
        benchmarks: [
          {
            benchmark_code: "GS-2026-001",
            version: 1,
            seal_code: "SEAL-8842",
            state: "sealed",
            archived_measurement_spec_hash: "3".repeat(64),
          },
        ],
      },
    };
    return { facts, fact_version: 2, fact_hash: sha256Canonical(facts) };
  }

  if (scenario === "special_chars_and_missing_diff") {
    const facts: Record<string, unknown> = {
      schema_version: "2026.1.0",
      report_kind: "sample_comparison",
      business_report_code: "RB-PREVIEW-SPECIAL",
      scope: {
        order_public_no: "QW-SPEC&01",
        category_slug: "accessories-metal",
        offer_sku_code: "QC-CMP-02",
      },
      sampling_disclosure: {
        selection_method: "full",
        declared_qty: 2,
        arrived_physical_qty: 2,
        selected_for_inspection_qty: 2,
        uninspected_custody_only_qty: 0,
        inspected_item_codes: ["S-A<1>&\"Q\"", "S-B'2'"],
        uninspected_custody_items: [],
      },
      tasks: [
        { id: "t-sp-1", state: "QA_APPROVED", item_code: "S-A<1>&\"Q\"", compiled_modules: ["measurements"] },
        { id: "t-sp-2", state: "QA_APPROVED", item_code: "S-B'2'", compiled_modules: ["measurements"] },
      ],
      inspection_results: [
        {
          id: "r-sp-1",
          task_id: "t-sp-1",
          item_key: "aperture_Ø_±0.2",
          component: "measurement",
          attempt: 1,
          status: "RECORDED",
          typed_value: 12.5,
          unit: "mm",
          method: "caliper",
          reason: "Measured <script>alert('xss')</script> & flange edge",
          tolerance: null,
        },
        {
          id: "r-sp-2",
          task_id: "t-sp-2",
          item_key: "aperture_Ø_±0.2",
          component: "measurement",
          attempt: 1,
          status: "NOT_TESTED",
          typed_value: null,
          unit: "mm",
          method: "caliper",
          reason: "Sample cap sealed; not opened",
          tolerance: null,
        },
      ],
      defects: [],
      evidence_index: [],
      comparison: {
        metric_spreads: [
          {
            item_key: "aperture_Ø_±0.2",
            unit: "mm",
            sample_count_recorded: 1,
            expected_member_count: 2,
            min: null,
            max: null,
            max_minus_min: null,
            display_diff: "—",
          },
        ],
      },
    };
    return { facts, fact_version: 1, fact_hash: sha256Canonical(facts) };
  }

  // Default: standard_no_tolerance (no packaging module, no videos, no tolerances)
  const facts: Record<string, unknown> = {
    schema_version: "2026.1.0",
    report_kind: reportKind,
    business_report_code: "RB-PREVIEW-STD",
    scope: {
      order_public_no: "QW-PREVIEW01",
      category_slug: "apparel-knit",
      offer_sku_code: "QC-STD-01",
    },
    sampling_disclosure: {
      selection_method: "full",
      declared_qty: 1,
      arrived_physical_qty: 1,
      selected_for_inspection_qty: 1,
      uninspected_custody_only_qty: 0,
      inspected_item_codes: ["S-STD-001"],
      uninspected_custody_items: [],
    },
    tasks: [
      { id: "t-std-1", state: "QA_APPROVED", item_code: "S-STD-001", compiled_modules: ["measurements", "visual"] },
    ],
    inspection_results: [
      {
        id: "r-std-1",
        task_id: "t-std-1",
        item_key: "sleeve_length",
        component: "measurement",
        attempt: 1,
        status: "RECORDED",
        typed_value: 63.4,
        unit: "cm",
        method: "calibrated_tape",
        reason: null,
        tolerance: null,
      },
    ],
    defects: [],
    evidence_index: [
      {
        evidence_id: "ev-std-1",
        capture_key: "cap-std-front",
        media_kind: "photo",
        evidence_purpose: "inspection_shot",
        original_sha256: "c".repeat(64),
        latest_rendered_sha256: null,
      },
    ],
  };
  return { facts, fact_version: 1, fact_hash: sha256Canonical(facts) };
}

function resultSection(component:string,itemKey:string,canShowVisual:boolean) {
  if (canShowVisual && (component==="visual" || ["appearance","label"].includes(itemKey))) return "visual";
  return /packag/i.test(component) || /packag/i.test(itemKey) ? "packaging" : "measurement";
}

export function buildCanonicalRenderDocument(params: {
  template: TemplateRenderSnapshot;
  locale: ReportLocale;
  facts: Record<string, unknown>;
  factVersionId: string | null;
  factVersion: number;
  factHash: string;
  translationSnapshot?: Array<Record<string, unknown>> | null;
  isTestSample?: boolean;
  sampleBadge?: string | null;
}): { document: CanonicalRenderDocument; source_document_hash: string } {
  const { template, locale, facts, factVersionId, factVersion, factHash } = params;
  const copy = template.copy_bundle[locale] ?? template.copy_bundle["en-US"] ?? template.copy_bundle["zh-CN"];
  guard(Boolean(copy), "REPORT_TEMPLATE_LOCALE_COPY_MISSING", `Template missing copy for locale '${locale}'.`, 422);

  const trMap = resolveTranslationMap(params.translationSnapshot);
  const scope = (facts.scope && typeof facts.scope === "object" ? facts.scope : {}) as Record<string, unknown>;
  const samplingRaw = (facts.sampling_disclosure && typeof facts.sampling_disclosure === "object"
    ? facts.sampling_disclosure
    : {}) as Record<string, unknown>;

  const tasks = Array.isArray(facts.tasks) ? (facts.tasks as Array<Record<string, unknown>>) : [];
  const variantAssignments = tasks.flatMap(task => {
    if (!task.item_code || !task.declared_variant || typeof task.declared_variant !== "object") return [];
    const variant = task.declared_variant as Record<string, unknown>;
    return [{
      item_code: String(task.item_code),
      variant: [variant.sku_code, variant.color, variant.size].filter(Boolean).join(" / "),
      addons: Array.isArray(task.compiled_modules)
        ? task.compiled_modules.map(String).filter(code => !["base_inspection", "M01"].includes(code))
        : [],
    }];
  });
  const groupReport = !!factVersionId && !params.isTestSample && facts.report_kind === "sample_comparison";
  const taskCodeById = new Map<string, string>();
  const allModules = new Set<string>();
  for (const t of tasks) {
    const id = String(t.id ?? "");
    const code = String(t.item_code ?? (groupReport ? "" : id.slice(0, 8)));
    if (id && (!groupReport || (code && !z.string().uuid().safeParse(code).success))) taskCodeById.set(id, code);
    if (Array.isArray(t.compiled_modules)) {
      for (const m of t.compiled_modules) allModules.add(String(m).toLowerCase());
    }
  }

  const rawResults = Array.isArray(facts.inspection_results)
    ? (facts.inspection_results as Array<Record<string, unknown>>)
    : [];
  const includesWeighing = rawResults.some(result => result.weighing === true);
  const rawEvidence = Array.isArray(facts.evidence_index)
    ? (facts.evidence_index as Array<Record<string, unknown>>)
    : [];
  const rawVisual = (Array.isArray(facts.visual_observations) ? facts.visual_observations : []) as Array<Record<string, any>>;
  const visualIds = new Set(rawVisual.map(row => row.result_id));
  const byResult = new Map(rawResults.map(r=>[r.id,r]));
  // Older facts may contain only an internal execution key. Such a record
  // cannot authorize a new candidate, translation or revision. Published
  // files are served as reviewed bytes, without calling this projection.
  const reserved=(key:unknown)=>typeof key==="string" && key.startsWith("ins_");
  const additionalIds=new Set(rawVisual.filter(row=>row.instruction).map(row=>row.result_id));
  for (const result of rawResults) {
    if (!reserved(result.item_key)) continue;
    guard(additionalIds.has(result.id) && rawVisual.filter(row=>row.result_id===result.id).length===1 &&
      byResult.get(result.id)===result,
      "REPORT_QA_DRIFT_DETECTED","Recover the approved additional check before preparing a new candidate.",409);
  }
  const additionalPhotos = new Map<string,{title:string;key:string}>();
  const visualObservations = rawVisual.map((row): CanonicalVisualObservation => {
    const zh = locale === "zh-CN";
    const context: string[] = [];
    if (row.instruction) {
      const proof=row.instruction;
      const result=byResult.get(row.result_id);
      const task=tasks.find(t=>t.id===row.task_id);
      const title=zh ? row.label_zh : row.label_en;
      const method=zh ? row.method_zh : row.method_en;
      guard(result && task && reserved(row.check_key) && row.item_code && proof.item_id &&
        proof.binding_id && proof.acknowledged_at && proof.acknowledged_task_revision>=proof.task_revision_after &&
        proof.source_version>0 && proof.approved_version>0 && row.label_en===result.point_label_en &&
        row.label_zh===result.point_label_zh && task.item_code===row.item_code && task.warehouse_item_id===proof.item_id &&
        result.task_id===task.id && result.item_code===row.item_code && result.component===row.component &&
        result.item_key===row.check_key && result.attempt===proof.attempt && result.status==="RECORDED" &&
        result.method===row.method_en && result.unit===proof.unit && proof.instruction_no && proof.approved_version &&
        (proof.result_type==="number" ? typeof result.typed_value==="number" && Number.isFinite(result.typed_value)
          : proof.result_type==="text" && typeof result.typed_value==="string" && result.typed_value.trim()) &&
        title && method && Array.isArray(row.photos) && (!proof.requires_photo || row.photos.length),
        "REPORT_QA_DRIFT_DETECTED","Reconcile the additional check with its final item record.",409);
      for (const photo of row.photos) {
        guard(!additionalPhotos.has(photo.evidence_id) && rawEvidence.some(e=>e.task_id===task.id &&
          e.evidence_id===photo.evidence_id && e.original_sha256===photo.original_sha256 && e.media_kind==="photo"),
          "REPORT_QA_DRIFT_DETECTED","Verify the linked original evidence for the additional check.",409);
        additionalPhotos.set(photo.evidence_id,{title,key:row.check_key});
      }
      const key=`result:${row.task_id}:${row.component}:${row.check_key}`;
      const value=typeof result.typed_value==="number" ? String(result.typed_value) : trMap.get(key+":typed_value");
      const note=result.reason ? trMap.get(key+":reason") : null;
      guard(value && (!result.reason || note),"REPORT_VARIANT_TRANSLATION_BLOCKED",
        "Review the additional inspection observation in this language.",409);
      context.push(zh ? `追加指令 ${proof.instruction_no} · 版本 ${proof.approved_version} · 最终记录 第 ${proof.attempt} 次`
        : `Instruction ${proof.instruction_no} · v${proof.approved_version} · Final record: attempt ${proof.attempt}`);
      if (note) context.push(note);
      return {
        additional_check:true, sample_code:row.item_code,module_code:row.module_code,title,method,
        observation:[value,result.unit].filter(Boolean).join(" "),limit:"",context,photos:row.photos,
      };
    }
    if (row.color_conditions) {
      const { lighting, background, exposure, white_balance } = row.color_conditions;
      context.push(zh
        ? `取证条件｜光源 ${lighting} · 背景 ${background} · 曝光 ${exposure} · 白平衡 ${white_balance}`
        : `Capture conditions | Light ${lighting} · Background ${background} · Exposure ${exposure} · White balance ${white_balance}`);
    }
    if (row.label_transcription) {
      const label = row.label_transcription;
      const printed = label.status === "readable" ? label.text
        : label.status === "absent" ? (zh ? "未见成分标签" : "Label absent") : (zh ? "无法辨认" : "Unreadable");
      context.push(zh ? `标签印字｜${printed}` : `Printed label only | ${printed}`);
    }
    if (row.piece_packaging) {
      const { folding, protection, polybag, label, accessories } = row.piece_packaging;
      context.push(zh
        ? `折叠 ${folding} · 防护 ${protection} · 透明袋 ${polybag} · 包装标签 ${label} · 随包配件 ${accessories}`
        : `Folding ${folding} · Protection ${protection} · Polybag ${polybag} · Packaging label ${label} · Accessories ${accessories}`);
    }
    if (row.carton_observation) {
      const { shipping_mark, packed_quantity, condition } = row.carton_observation;
      const conditions: Record<string, string> = { intact: "完好", crushed: "受压", torn: "破损", wet: "受潮", other: "其他" };
      context.push(zh
        ? `按箱检查 · 已购 ${row.purchased_quantity} 箱 · 箱唛 ${shipping_mark} · 实装 ${packed_quantity} 件 · 箱况 ${conditions[condition]}`
        : `Per-carton check · ${row.purchased_quantity} purchased · Shipping marks ${shipping_mark} · ${packed_quantity} packed units · Condition ${condition}`);
    }
    if (row.functional_test) {
      const { tested_components, cycles } = row.functional_test;
      context.push(zh
        ? `测试组 ${row.functional_test_group}／${row.purchased_quantity} · 部件 ${tested_components} · 实做 ${cycles} 次（要求至少 ${row.minimum_cycles} 次）`
        : `Test group ${row.functional_test_group}/${row.purchased_quantity} · Components ${tested_components} · ${cycles} cycles (minimum ${row.minimum_cycles})`);
    } else if (row.billing_unit === "per_piece") {
      context.push(zh ? `按件检查 · 已购 ${row.purchased_quantity} 件` : `Per-item check · ${row.purchased_quantity} purchased`);
    }
    return {
      sample_code: row.carton_code ?? row.item_code ?? taskCodeById.get(String(row.task_id)) ?? "—", module_code: String(row.module_code),
      title: formatMissing(zh ? row.label_zh : row.label_en),
      observation: [
        trMap.get(`result:${row.task_id}:${row.component}:${row.check_key}:typed_value`) ?? formatMissing(row.observed),
        row.unit,
      ].filter(Boolean).join(" "),
      method: [formatMissing(zh ? row.method_zh : row.method_en), zh ? row.additional_method?.zh : row.additional_method?.en].filter(Boolean).join(" "),
      limit: row.module_code === "M11" ? "" : formatMissing(zh ? row.limit_zh : row.limit_en),
      context, photos: row.photos,
    };
  });

  const commercialPhotos = (Array.isArray(facts.commercial_photos) ? facts.commercial_photos : []).map(photo => ({
    item_code:String(photo.item_code), title:String(locale === "zh-CN" ? photo.zh : photo.en),
    ...(photo.detail ? { detail:String(photo.detail) } : {}),
    evidence_id:String(photo.evidence_id), original_sha256:String(photo.original_sha256),
  }));

  const measurements: CanonicalMeasurementRow[] = [];
  const visualChecks: CanonicalMeasurementRow[] = [];
  const pointNames = new Map<string,string>();
  const compRaw = facts.comparison && typeof facts.comparison === "object"
    ? (facts.comparison as Record<string, unknown>)
    : null;
  const rawCompMembers = compRaw && Array.isArray(compRaw.members)
    ? (compRaw.members as Array<Record<string, unknown>>)
    : [];
  const rawCompEvidence = compRaw && Array.isArray(compRaw.side_by_side_evidence)
    ? (compRaw.side_by_side_evidence as Array<Record<string, unknown>>)
    : [];
  // A comparison task is a group, not a physical sample. Use only the
  // frozen member and evidence links; amendments keep the original image.
  const comparisonTask = new Map(tasks.map(t => [t.id, t.group_id]));
  const memberCode = (id: unknown, allowCode = false) => {
    if (!groupReport || typeof id !== "string" || !id) return undefined;
    const matches = rawCompMembers.filter(m => m.item_id === id || (allowCode && m.item_code === id));
    const code = matches.length === 1 ? matches[0].item_code : null;
    return typeof code === "string" && code.trim() && !z.string().uuid().safeParse(code).success &&
      rawCompMembers.filter(m => m.item_code === code).length === 1 ? code : undefined;
  };
  const pointLabels = new Map<string, Set<string>>();
  if (groupReport) {
    for (const r of rawResults) {
      const name = locale === "zh-CN" ? r.point_label_zh : r.point_label_en;
      if (typeof r.item_key !== "string" || typeof name !== "string" || !name.trim() ||
          name === r.item_key || z.string().uuid().safeParse(name).success) continue;
      const known = pointLabels.get(r.item_key) ?? new Set<string>();
      known.add(name.trim());
      pointLabels.set(r.item_key, known);
    }
  }
  const pointName = (key: unknown): string => {
    if (!groupReport) return formatMissing(key);
    const code = String(key ?? "");
    const known = pointLabels.get(code);
    const unverified = locale === "zh-CN" ? "测量项待核实" : "Measurement name unverified";
    if (known) return known.size === 1 ? [...known][0] : unverified;
    return canonicalReportCheck(code, locale === "zh-CN") ?? unverified;
  };
  const comparisonCaption = (e: Record<string, unknown>) => {
    if (!groupReport) return undefined;
    const linked = rawCompEvidence.filter(ev => ev.media_asset_id === e.evidence_id);
    if (!linked.length && e.evidence_purpose !== "comparison" && e.evidence_purpose !== "comparison_group") return undefined;
    const ev = linked.length === 1 ? linked[0] : undefined;
    const unknown = { sample_code: locale === "zh-CN" ? "同框样品待核实" : "Samples in frame unverified", point_label: "" };
    if (!ev || !e.evidence_id || !e.task_id || ev.task_id !== e.task_id ||
        !ev.group_id || comparisonTask.get(e.task_id) !== ev.group_id ||
        !Array.isArray(compRaw?.group_ids) || !compRaw.group_ids.includes(ev.group_id) ||
        typeof e.original_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(e.original_sha256) ||
        ev.original_sha256 !== e.original_sha256 ||
        !Array.isArray(ev.member_item_ids)) return unknown;
    const codes = ev.member_item_ids.map(id => memberCode(id));
    if (codes.length < 2 || codes.some(c => !c) || new Set(codes).size !== codes.length) return unknown;
    return {
      sample_code: codes.join(" / "),
      point_label: [ev.check_key ? pointName(ev.check_key) : null,
        ev.before_reinspection ? (locale === "zh-CN" ? "复测前原图" : "Before reinspection") : null]
        .filter(Boolean).join(" · "),
    };
  };
  const canShowVisual = template.sections_config.some(sec=>sec.key==="visual_workmanship" && sec.enabled && sec.display_condition==="always");
  const packagingItems: CanonicalMeasurementRow[] = [];
  let tolEvaluated = 0;
  let tolWithin = 0;
  let tolOut = 0;

  for (const r of rawResults) {
    if (visualIds.has(r.id)) continue;
    const taskId = String(r.task_id ?? "");
    const component = String(r.component ?? "measurement");
    const itemKey = String(r.item_key ?? "point");
    const status = String(r.status ?? "RECORDED");
    const unit = formatMissing(r.unit);
    const baseKey = `result:${taskId}:${component}:${itemKey}`;
    const rawVal = r.typed_value;
    const translatedVal = trMap.get(`${baseKey}:typed_value`);
    const actualDisplay =
      status !== "RECORDED"
        ? status
        : translatedVal ?? (typeof rawVal === "boolean" ? (locale==="zh-CN" ? rawVal ? "是":"否" : rawVal ? "Yes":"No")
          : typeof rawVal === "object" && rawVal !== null ? JSON.stringify(rawVal) : formatMissing(rawVal));

    const tol = r.tolerance && typeof r.tolerance === "object" ? (r.tolerance as Record<string, unknown>) : null;
    let specDisplay = "—";
    let deviationDisplay = "—";
    let withinTolerance: boolean | null = null;
    if (tol && tol.customer_supplied === true) {
      tolEvaluated++;
      const target = tol.target ?? "—";
      const plus = tol.plus ?? 0;
      const minus = tol.minus ?? 0;
      const specUnit=typeof tol.unit==="string" && tol.unit!==unit ? " "+tol.unit : "";
      specDisplay = `${target} (+${plus}/-${minus})${specUnit}`;
      deviationDisplay = tol.deviation !== undefined && tol.deviation !== null ? `${Number(tol.deviation) >= 0 ? "+" : ""}${tol.deviation}${specUnit}` : "—";
      withinTolerance = tol.within_customer_tolerance === true;
      if (withinTolerance) tolWithin++;
      else tolOut++;
    }

    const rawReason = typeof r.reason === "string" && r.reason.trim() ? r.reason.trim() : null;
    const reason = trMap.get(`${baseKey}:reason`) ?? rawReason;
    const pointLabel = locale === "zh-CN" ? r.point_label_zh : r.point_label_en;

    const row: CanonicalMeasurementRow = {
      sample_code: groupReport ? memberCode(r.component,true) ?? taskCodeById.get(taskId) ?? "—"
        : facts.report_kind === "golden_sample_matching" && typeof r.item_code === "string" ? r.item_code
        : taskCodeById.get(taskId) ?? (taskId.slice(0, 8) || "—"),
      point_key: groupReport ? pointName(itemKey) : typeof pointLabel === "string" && pointLabel
        ? pointLabel : canonicalReportCheck(itemKey, locale === "zh-CN") ?? itemKey,
      component,
      status,
      actual_display: actualDisplay,
      unit,
      spec_display: specDisplay,
      deviation_display: deviationDisplay,
      within_tolerance: withinTolerance,
      reason,
    };

    pointNames.set(taskId+":"+itemKey,row.point_key);
    const section = resultSection(component,itemKey,canShowVisual);
    if (section==="visual") {
      visualChecks.push(row);
    } else if (section==="packaging") {
      packagingItems.push(row);
    } else {
      measurements.push(row);
    }
  }

  const rawDefects = Array.isArray(facts.defects) ? (facts.defects as Array<Record<string, unknown>>) : [];
  const defects: CanonicalDefectRow[] = rawDefects.map((d) => {
    const defectNo = String(d.defect_no ?? d.id ?? "D01");
    const links = Array.isArray(d.evidence_links) ? (d.evidence_links as Array<Record<string, unknown>>) : [];
    const note =
      trMap.get(`defect:${defectNo}:note`) ??
      (locale === "zh-CN"
        ? (typeof d.note_zh === "string" ? d.note_zh : typeof d.note_en === "string" ? d.note_en : null)
        : (typeof d.note_en === "string" ? d.note_en : typeof d.note_zh === "string" ? d.note_zh : null));
    return {
      defect_no: defectNo,
      sample_code:taskCodeById.get(String(d.inspection_task_id ?? "")),
      part:typeof d.part_code==="string" ? d.part_code : undefined,
      title: locale === "zh-CN" ? formatMissing(d.title_zh ?? d.title_en) : formatMissing(d.title_en ?? d.title_zh),
      severity: locale==="zh-CN" ? ({minor:"轻微",major:"主要",critical:"严重"} as Record<string,string>)[String(d.severity)] ?? formatMissing(d.severity) : formatMissing(d.severity),
      quantity: Number(d.quantity ?? 1),
      description:
        locale === "zh-CN"
          ? formatMissing(d.description_zh ?? d.description_en)
          : formatMissing(d.description_en ?? d.description_zh),
      note,
      evidence_count: links.length,
      original_hashes: links
        .map((l) => (typeof l.original_sha256 === "string" ? l.original_sha256 : ""))
        .filter(Boolean),
    };
  });

  const purchasedClips = new Map((Array.isArray(facts.commercial_videos) ? facts.commercial_videos : [])
    .map(clip => [String(clip.evidence_id), {item_code:String(clip.item_code), demonstration:String(clip.demonstration),
      duration_ms:Number(clip.duration_ms), max_duration_sec:Number(clip.max_duration_sec)}]));
  const photos: CanonicalEvidenceRow[] = [];
  const videos: CanonicalEvidenceRow[] = [];
  for (const e of rawEvidence) {
    const additional=additionalPhotos.get(String(e.evidence_id));
    guard(!reserved(e.capture_key) || additional?.key===e.capture_key,
      "REPORT_QA_DRIFT_DETECTED","Recover the item-level evidence for the approved additional check.",409);
    const row: CanonicalEvidenceRow = {
      evidence_id: String(e.evidence_id ?? ""),
      capture_key: additional?.title ?? formatMissing(e.capture_key),
      media_kind: String(e.media_kind ?? "photo"),
      purpose: formatMissing(e.evidence_purpose),
      original_sha256: formatMissing(e.original_sha256),
      sample_code: taskCodeById.get(String(e.task_id ?? "")),
      point_label:pointNames.get(String(e.task_id)+":"+String(e.capture_key)),
      ...comparisonCaption(e),
      capture_time: typeof e.captured_at==="string" ? e.captured_at +
        (e.captured_time_trusted ? "" : (locale==="zh-CN" ? "（时间未核实）":" (unverified)"))
        : factVersionId ? (locale==="zh-CN" ? "拍摄时间未知":"Capture time unknown") : undefined,
      defect_nos: rawDefects.flatMap((d,i) => Array.isArray(d.evidence_links) &&
        d.evidence_links.some(link=>link.evidence_id===e.evidence_id) ? [defects[i].defect_no] : []),
      edit_version_id: typeof e.latest_edit_version_id === "string" ? e.latest_edit_version_id : null,
      annotated_sha256: typeof e.latest_rendered_sha256 === "string" ? e.latest_rendered_sha256 : null,
    };
    if (row.media_kind === "video") {
      row.clip = purchasedClips.get(row.evidence_id);
      videos.push(row);
    }
    else photos.push(row);
  }

  for (const observation of visualObservations) {
    if (!observation.additional_check || !observation.photos.length) continue;
    const labels=observation.photos.map(photo=>"P"+String(photos.findIndex(p=>p.evidence_id===photo.evidence_id)+1).padStart(3,"0"));
    observation.context.push((locale==="zh-CN"?"原图证据：":"Evidence: ")+labels.join(", "));
  }
  const clipOrder = Array.from(purchasedClips.keys());
  videos.sort((a,b) => (a.clip?clipOrder.indexOf(a.evidence_id):clipOrder.length) -
    (b.clip?clipOrder.indexOf(b.evidence_id):clipOrder.length));
  const rawSpreads = compRaw && Array.isArray(compRaw.metric_spreads)
    ? (compRaw.metric_spreads as Array<Record<string, unknown>>)
    : [];
  const comparisonSpreads: CanonicalComparisonSpread[] = rawSpreads.map((s) => ({
    item_key: pointName(s.item_key),
    unit: formatMissing(s.unit),
    sample_count_recorded: Number(s.sample_count_recorded ?? 0),
    expected_member_count: Number(s.expected_member_count ?? 0),
    ...(s.values_by_member && typeof s.values_by_member === "object"
      ? { values_by_member: s.values_by_member as Record<string, number | null> }
      : {}),
    min_display: s.min === null || s.min === undefined ? "—" : String(s.min),
    max_display: s.max === null || s.max === undefined ? "—" : String(s.max),
    diff_display: formatMissing(s.display_diff),
  }));
  const comparisonMembers: CanonicalComparisonMember[] = rawCompMembers.map((m) => ({
    item_code: formatMissing(m.item_code),
    supplier_alias: typeof m.supplier_alias === "string" && m.supplier_alias ? m.supplier_alias : null,
    product_name: typeof m.product_name === "string" && m.product_name ? m.product_name : null,
    sku_code: typeof m.sku_code === "string" && m.sku_code ? m.sku_code : null,
    color_label: typeof m.color_label === "string" && m.color_label ? m.color_label : null,
    size_label: typeof m.size_label === "string" && m.size_label ? m.size_label : null,
  }));
  const issueNames = new Map([
    ["attention", locale === "zh-CN" ? "一般差异关注" : "Needs attention"],
    ["material_issue", locale === "zh-CN" ? "显著实质差异" : "Material difference"],
    ["uncertain", locale === "zh-CN" ? "存疑待复核" : "Review required"],
  ]);
  const comparisonSideBySide: CanonicalComparisonSideBySide[] = rawCompEvidence.map((ev) => {
    const trText = ev.id ? trMap.get(`comparison_evidence:${String(ev.id)}:diff_summary`) : undefined;
    return {
      check_key: typeof ev.check_key === "string" && ev.check_key ? pointName(ev.check_key) : null,
      member_count: Array.isArray(ev.member_item_ids) ? ev.member_item_ids.length : 0,
      diff_summary:
        locale === "zh-CN"
          ? formatMissing(trText ?? ev.diff_summary_zh ?? ev.diff_summary_en)
          : formatMissing(trText ?? ev.diff_summary_en ?? ev.diff_summary_zh),
      severity: groupReport ? issueNames.get(String(ev.severity)) ?? (locale === "zh-CN" ? "等级待核实" : "Severity unverified")
        : formatMissing(ev.severity),
    };
  });
  const comparisonSizeVarianceNote =
    compRaw && compRaw.cross_size_detected === true
      ? locale === "zh-CN"
        ? typeof compRaw.natural_size_variance_disclaimer_zh === "string"
          ? compRaw.natural_size_variance_disclaimer_zh
          : "提示：本组对比样品包含不同尺码，实测尺寸差异属于自然尺差，不直接判定为质量缺陷。"
        : typeof compRaw.natural_size_variance_disclaimer_en === "string"
          ? compRaw.natural_size_variance_disclaimer_en
          : "Note: Samples belong to different labeled sizes; dimensional differences reflect natural size grading and are not classified as workmanship defects."
      : null;

  const goldenRaw = facts.golden_benchmark && typeof facts.golden_benchmark === "object"
    ? (facts.golden_benchmark as Record<string, unknown>)
    : null;
  const rawBenchmarks = goldenRaw && Array.isArray(goldenRaw.benchmarks)
    ? (goldenRaw.benchmarks as Array<Record<string, unknown>>)
    : [];
  const benchmarks = rawBenchmarks.map((b) => ({
    benchmark_code: formatMissing(b.benchmark_code),
    version: Number(b.version ?? 1),
    seal_code: typeof b.seal_code === "string" ? b.seal_code : null,
    state: formatMissing(b.state),
    spec_hash: formatMissing(b.archived_measurement_spec_hash),
    measurement_snapshot:
      b.measurement_snapshot && typeof b.measurement_snapshot === "object"
        ? (b.measurement_snapshot as Record<string, unknown>)
        : {},
  }));
  const rawCalloutEvents = goldenRaw && Array.isArray(goldenRaw.callout_events)
    ? (goldenRaw.callout_events as Array<Record<string, unknown>>)
    : [];
  const benchmarkCalloutEvents = rawCalloutEvents.map((ev) => ({
    event_type: formatMissing(ev.event_type),
    seal_code_before: typeof ev.seal_code_before === "string" ? ev.seal_code_before : null,
    seal_code_after: typeof ev.seal_code_after === "string" ? ev.seal_code_after : null,
    note: typeof ev.note === "string" ? ev.note : null,
    created_at: formatMissing(ev.created_at),
  }));
  const rawBenchmarkDeltas = goldenRaw && Array.isArray(goldenRaw.benchmark_deltas)
    ? (goldenRaw.benchmark_deltas as Array<Record<string, unknown>>)
    : [];
  const reviewReasons:Record<string,string[]> = {
    measurement_missing: ["测量值缺失","Missing measurement"],
    method_unverified: ["方法未证实一致","Methods not verified"],
    unit_unverified: ["单位不可比","Incompatible units"],
    tolerance_unverified: ["公差未核实","Tolerance unverified"],
  };
  const quantityText = (value:unknown,unit:unknown) =>
    value == null ? "—" : [value,unit].filter(v=>v!==""&&v!=null).join(" ");
  const benchmarkDeltas = rawBenchmarkDeltas.map((d) => ({
    benchmark_code: formatMissing(d.benchmark_code),
    item_code: formatMissing(d.item_code),
    metric_key: formatMissing(d.metric_key),
    baseline_display: d.baseline_value == null ? quantityText(d.original_baseline_value,d.baseline_unit) : quantityText(d.baseline_value,d.unit),
    actual_display: quantityText(d.actual_value,d.unit),
    delta_display: d.comparison_status==="review_required"
      ? [locale==="zh-CN"?"需复核":"Review required",reviewReasons[String(d.review_reason)]?.[locale==="zh-CN"?0:1]].filter(Boolean).join(" · ")
      :
      [formatMissing(d.display_delta ?? d.delta),
        d.comparison_status==="within_tolerance"?(locale==="zh-CN"?"在公差内":"Within tolerance"):
        d.comparison_status==="outside_tolerance"?(locale==="zh-CN"?"超出公差":"Outside tolerance"):null,
        d.tolerance_plus!=null && d.tolerance_minus!=null ? `(+${d.tolerance_plus}/-${d.tolerance_minus} ${d.unit??""})`:null,
      ].filter(Boolean).join(" · "),
    unit: formatMissing(d.unit),
  }));

  const uninspectedQty = Number(samplingRaw.uninspected_custody_only_qty ?? 0);
  const hasPackagingModule =
    packagingItems.length > 0 ||
    [...allModules].some((m) => m === "m08" || m.includes("packag") || m.includes("label"));

  const flags: Record<SectionDisplayCondition, boolean> = {
    always: true,
    has_measurements: measurements.length > 0,
    has_tolerances: tolEvaluated > 0,
    has_defects: defects.length > 0,
    has_photos: photos.length > 0,
    has_videos: videos.length > 0,
    has_packaging_module: hasPackagingModule,
    has_uninspected_items: uninspectedQty > 0,
    has_comparison_diffs:
      comparisonSpreads.length > 0 || comparisonMembers.length > 0 || comparisonSideBySide.length > 0,
    has_benchmark: benchmarks.length > 0,
    is_revision: factVersion > 1 || template.template_kind === "reinspection_revision",
  };

  const includedSections: CanonicalSectionBlock[] = [];
  const includedKeys: string[] = [];
  const omittedKeys: string[] = [];

  for (const sec of template.sections_config) {
    if (!sec.enabled || !flags[sec.display_condition]) {
      omittedKeys.push(sec.key);
      continue;
    }
    includedKeys.push(sec.key);
    includedSections.push({
      key: sec.key,
      title: locale === "zh-CN" ? sec.title_zh
        : includesWeighing && sec.key === "item_measurements" && sec.title_en === "Dimensional Measurements"
          ? "Physical Measurements" : sec.title_en,
      display_condition: sec.display_condition,
      columns: sec.columns,
      photo_layout: sec.photo_layout,
    });
  }
  if (visualObservations.some(row=>row.additional_check)) {
    includedKeys.push("approved_instruction_checks");
    includedSections.push({key:"approved_instruction_checks",display_condition:"always",
      title:locale==="zh-CN"?"已确认的追加检查":"Approved additional checks"});
  }
  const purchasedObservations=visualObservations.filter(row=>!row.additional_check);
  if (purchasedObservations.length) {
    const includesOtherAddOns = purchasedObservations.some(row => row.module_code !== "M03" && row.module_code !== "M04");
    includedKeys.push("purchased_visual_observations");
    includedSections.push({ key: "purchased_visual_observations", display_condition: "always",
      title: includesOtherAddOns ? (locale === "zh-CN" ? "加购专项检查" : "Purchased Add-on Checks")
        : locale === "zh-CN" ? "颜色与面料专项检查" : "Purchased Color & Fabric Checks" });
  }

  if (photos.length && !includedKeys.includes("photo_evidence")) {
    includedKeys.push("photo_evidence");
    includedSections.push({key:"photo_evidence",title:locale==="zh-CN"?"实物照片证据":"Photographic evidence",display_condition:"has_photos"});
  }
  if (videos.length && !includedKeys.includes("video_links")) {
    includedKeys.push("video_links");
    includedSections.push({key:"video_links",title:locale==="zh-CN"?"视频证据":"Video evidence",display_condition:"has_videos"});
  }
  if (commercialPhotos.length) {
    includedKeys.push("commercial_photos");
    includedSections.push({ key:"commercial_photos",display_condition:"always",
      title:locale === "zh-CN" ? "加购专项照片" : "Purchased Photography" });
  }

  // Keep the signed limitations last and group purchased checks with the
  // observations they explain. Preserve configured order within each group.
  const trailing = new Set(["photo_evidence","video_links","exclusions_and_signoff"]);
  const order = (key:string) => key==="exclusions_and_signoff" ? 2 : trailing.has(key) ? 1 : 0;
  includedSections.sort((a,b)=>order(a.key)-order(b.key));
  includedKeys.splice(0, includedKeys.length, ...includedSections.map(s=>s.key));

  const inspectedCodes = Array.isArray(samplingRaw.inspected_item_codes)
    ? samplingRaw.inspected_item_codes.map((x) => String(x))
    : [];
  const uninspectedCodes = Array.isArray(samplingRaw.uninspected_custody_items)
    ? (samplingRaw.uninspected_custody_items as Array<Record<string, unknown>>).map((x) =>
        String(x.item_code ?? x.warehouse_item_id ?? "—"),
      )
    : [];

  const warnings: string[] = [];
  if (tolEvaluated === 0) {
    warnings.push("NO_CUSTOMER_TOLERANCE_SUPPLIED");
  }
  if (uninspectedQty > 0) {
    warnings.push("PARTIAL_SAMPLING_UNINSPECTED_CUSTODY_PRESENT");
  }

  const rawReportCode = formatMissing(facts.business_report_code);
  const verificationPath =
    !params.isTestSample && /^RB-[A-Z0-9-]{4,60}$/.test(rawReportCode)
      ? `/verify/report/${rawReportCode}`
      : undefined;

  const diagrams = (Array.isArray(facts.measurement_diagrams) ? facts.measurement_diagrams : []).map(
    ({view,points}:{view:MeasurementSvgView;points:MeasurementPoint[]})=>{
      const original=validateAndSanitizeSvg(view.svg);
      const guides=points.map(p=>`<g><line x1="${p.start_x}" y1="${p.start_y}" x2="${p.end_x}" y2="${p.end_y}"
        stroke="${p.color}" stroke-width="3"/><circle cx="${p.label_x}" cy="${p.label_y}" r="13" fill="${p.color}"/>
        <text x="${p.label_x}" y="${p.label_y+4}" font-size="12" text-anchor="middle" fill="#ffffff">${escapeHtml(p.marker_code)}</text></g>`).join("");
      const annotated=validateAndSanitizeSvg(original.svg.replace(/<\/svg>\s*$/i, guides+"</svg>"));
      return {caption:locale==="zh-CN"?view.label_zh:view.label_en,svg:annotated.svg,
        legend:points.map(p=>p.marker_code+"  "+(locale==="zh-CN"?p.name_zh:p.name_en)+" ("+p.unit+")")};
    });
  const document: CanonicalRenderDocument = {
    renderer_version: REPORT_RENDERER_VERSION,
    locale,
    template_version_id: template.version_id,
    template_code: template.template_code,
    template_kind: template.template_kind,
    template_semantic_version: template.semantic_version,
    template_config_hash: template.config_hash,
    fact_version_id: factVersionId,
    fact_version: factVersion,
    fact_hash: factHash,
    report_code: rawReportCode,
    order_public_no: formatMissing(scope.order_public_no),
    category_slug: formatMissing(scope.category_slug),
    offer_sku_code: formatMissing(scope.offer_sku_code),
    page_config: template.page_config,
    copy: copy!,
    flags,
    conditional_sections_included: includedKeys,
    conditional_sections_omitted: omittedKeys,
    sections: includedSections,
    sampling: {
      selection_method: formatMissing(samplingRaw.selection_method ?? "full"),
      declared_qty: Number(samplingRaw.declared_qty ?? inspectedCodes.length),
      arrived_physical_qty: Number(samplingRaw.arrived_physical_qty ?? inspectedCodes.length),
      selected_for_inspection_qty: Number(samplingRaw.selected_for_inspection_qty ?? inspectedCodes.length),
      uninspected_custody_only_qty: uninspectedQty,
      inspected_item_codes: inspectedCodes,
      uninspected_item_codes: uninspectedCodes,
      ...(variantAssignments.length ? { variant_assignments: variantAssignments } : {}),
    },
    measurements,
    ...(visualChecks.length ? { visual_checks:visualChecks } : {}),
    ...(visualObservations.length ? { visual_observations: visualObservations } : {}),
    ...(commercialPhotos.length ? { commercial_photos: commercialPhotos } : {}),
    tolerance_stats: {
      evaluated_count: tolEvaluated,
      within_count: tolWithin,
      out_of_tolerance_count: tolOut,
      pass_rate_display:
        tolEvaluated > 0 ? `${((tolWithin / tolEvaluated) * 100).toFixed(1)}% (${tolWithin}/${tolEvaluated})` : null,
    },
    defects,
    photos,
    ...(diagrams.length?{diagrams}:{}),
    videos,
    packaging_items: packagingItems,
    comparison_spreads: comparisonSpreads,
    comparison_members: comparisonMembers,
    comparison_side_by_side: comparisonSideBySide,
    comparison_size_variance_note: comparisonSizeVarianceNote,
    benchmarks,
    benchmark_callout_events: benchmarkCalloutEvents,
    benchmark_deltas: benchmarkDeltas,
    warnings,
    ...(verificationPath ? { verification_path: verificationPath } : {}),
    ...(params.isTestSample
      ? {
          is_test_sample: true,
          ...(params.sampleBadge ? { sample_badge: params.sampleBadge } : {}),
        }
      : {}),
  };

  return { document, source_document_hash: sha256Canonical(document) };
}

class ReportIllustrations extends Map<string, Buffer> {
  readonly diagramLegends: { label:string; entries:string[] }[][] = [];
  display?:CanonicalRenderDocument;
  sourceHash?:string;
  reviewNotice?:string;
  memberReviewNotice?:string;

  forPrint(doc:CanonicalRenderDocument,hash:string) {
    if (!doc.diagrams?.length && !this.display) return readerDocument(doc);
    guard(this.display && this.sourceHash===hash && sha256Canonical(doc)===hash,
      "REPORT_QA_DRIFT_DETECTED","Use the illustrations prepared for this exact document.",409);
    return this.display;
  }
}

// The canonical builder assigns one row per non-visual result in source
// order. Both text and diagram projections use exactly the same partition.
function displayRows(doc:CanonicalRenderDocument, facts?:Record<string,unknown>) {
  const readings=(Array.isArray(facts?.inspection_results) ? facts.inspection_results : []) as {
    id:string; item_key:string; component?:string; point_label_en?:string; point_label_zh?:string; typed_value?:unknown;
  }[];
  const sources:{[key in ReturnType<typeof resultSection>]:typeof readings}={measurement:[],visual:[],packaging:[]};
  const observations=Array.isArray(facts?.visual_observations) ? facts.visual_observations : [];
  const observed=new Set(observations.map(row=>row.result_id));
  const showVisual=doc.sections.some(s=>s.key==="visual_workmanship" && s.display_condition==="always");
  for (const r of readings) {
    if (!observed.has(r.id)) sources[resultSection(r.component ?? "measurement",r.item_key ?? "point",showVisual)].push(r);
  }
  return {readings,...sources};
}

function reportUnit(value:unknown, key:string) {
  if (typeof value!=="string") return;
  const dimension=reportCheckDimension(key);
  const actual=["g/m²","g/m2"].includes(value) ? "mass-per-area" : normalizeMeasurementUnit(value)?.group;
  if (actual && (!dimension || actual===dimension)) return value;
}

// Resolve titles only on the reader copy. A recorded value, note or
// translation that happens to equal a code is still customer data.
function readerDocument(doc:CanonicalRenderDocument, facts?:Record<string,unknown>):CanonicalRenderDocument {
  if (doc.is_test_sample && doc.sample_badge) return doc; // separately versioned public examples
  const zh=doc.locale==="zh-CN";
  const sources=displayRows(doc,facts);
  const named=new Set<string>(), titles=new Set<string>();
  for (const r of sources.readings) {
    const title=zh ? r.point_label_zh : r.point_label_en;
    if (typeof title==="string" && title.trim() && title!==r.item_key && !z.string().uuid().safeParse(title).success) {
      named.add(r.item_key);
      titles.add(title);
    }
  }
  const name=(title:string)=>titles.has(title) ? title : reportTitleOrFallback(title,zh);
  const stats={...doc.tolerance_stats};
  const unverified=zh?"单位待核实":"Unit unverified";
  const check=(section:keyof typeof sources)=>(row:CanonicalMeasurementRow,index:number):CanonicalMeasurementRow=>{
    const source=sources[section][index];
    let actual=row.actual_display;
    if (row.status!=="RECORDED" && actual===row.status) actual=reportResultStatus(row.status,zh);
    const raw=source?.typed_value;
    if (row.status==="RECORDED" && raw && typeof raw==="object" && actual===JSON.stringify(raw)) {
      actual=String(numericMeasurement(raw) ?? (zh?"待复核":"Review required"));
    }
    const result={...row,point_key:groupName(row.point_key,source?.item_key),actual_display:actual};
    if (source && row.status==="RECORDED" && numericMeasurement(raw)!==null &&
        reportCheckDimension(source.item_key) && !reportUnit(row.unit,source.item_key)) {
      // Do not count a historical dimensional mismatch as either pass or fail.
      if (row.within_tolerance!==null) {
        stats.evaluated_count--;
        if (row.within_tolerance) stats.within_count--;
        else stats.out_of_tolerance_count--;
      }
      return {...result,unit:unverified,spec_display:"—",deviation_display:"—",within_tolerance:null};
    }
    return result;
  };
  // The old canonical comparison intentionally hides unmapped codes.
  // Resolve only a known key with no conflicting frozen member labels.
  const comparison=facts?.comparison as {metric_spreads?:{item_key:string}[];
    side_by_side_evidence?:{check_key:string}[]} | undefined;
  const groupName=(title:string,key?:string)=>{
    if (key && !named.has(key) && title===(zh?"测量项待核实":"Measurement name unverified")) {
      return reportCheckName(key,zh) ?? title;
    }
    if (key===title && /^[a-z0-9_.:-]+$/i.test(key)) {
      return reportCheckName(key,zh) ?? (zh?"检查项名称待核实":"Check name unverified");
    }
    return name(title);
  };
  const golden=facts?.golden_benchmark as {benchmark_deltas?:(BenchmarkComparison & {metric_key:string})[]} | undefined;
  const photo=(p:CanonicalEvidenceRow)=>p.point_label ? {...p,point_label:name(p.point_label)} : p;
  const measurements=doc.measurements.map(check("measurement"));
  const visual_checks=doc.visual_checks?.map(check("visual"));
  const packaging_items=doc.packaging_items.map(check("packaging"));
  if (stats.evaluated_count!==doc.tolerance_stats.evaluated_count) {
    const n=stats.evaluated_count, within=stats.within_count;
    stats.pass_rate_display=n ? `${(100*within/n).toFixed(1)}% (${within}/${n})` : null;
  }
  return {...doc,measurements,visual_checks,packaging_items,tolerance_stats:stats,
    photos:doc.photos.map(photo), videos:doc.videos.map(photo),
    comparison_spreads:doc.comparison_spreads.map((r,i)=>{
      const key=comparison?.metric_spreads?.[i]?.item_key ?? r.item_key;
      const unit=reportUnit(r.unit,key);
      const title=groupName(r.item_key,key);
      return {...r,item_key:title+" ("+(unit ?? unverified)+")",
        ...(!unit ? {min_display:"—",max_display:"—",diff_display:unverified} : {})};
    }),
    comparison_side_by_side:doc.comparison_side_by_side?.map((r,i)=>({...r,
      check_key:r.check_key && groupName(r.check_key,comparison?.side_by_side_evidence?.[i]?.check_key)})),
    benchmarks:doc.benchmarks.map(b=>({...b,
      state:reportBenchmarkState(b.state,zh)})),
    benchmark_callout_events:doc.benchmark_callout_events.map(e=>({...e,event_type:reportCustodyEvent(e.event_type,zh)})),
    benchmark_deltas:doc.benchmark_deltas?.map((d,i)=>{
      const row={...d,metric_key:name(d.metric_key)};
      const raw=golden?.benchmark_deltas?.[i];
      // Never reintroduce a value withheld by the diagram provenance check.
      if (!raw || d.metric_key!==raw.metric_key || !reportCheckDimension(raw.metric_key)) return row;
      const unit=reportUnit(raw.unit,raw.metric_key);
      const baseline=raw.baseline_value ?? raw.original_baseline_value;
      const baseUnit=raw.baseline_value==null ? reportUnit(raw.baseline_unit,raw.metric_key) : unit;
      if (unit && (baseline==null || baseUnit)) return row;
      const reading=(shown:string,value:unknown,u?:string)=>shown==="—" || numericMeasurement(value)===null
        ? "—" : numericMeasurement(value)+" "+(u ?? unverified);
      return {...row,baseline_display:reading(d.baseline_display,baseline,baseUnit),
        actual_display:reading(d.actual_display,raw.actual_value,unit),delta_display:unverified};
    }),
  };
}

// The snapshot also holds internal custody metadata and the proposal
// note. These are not readings. Keep the actual public item code and the
// separately approved custody events; never serialize arbitrary objects.
// Format entries as a list so equivalent labels cannot overwrite one another.
class DiagramReading {
  constructor(readonly label:string, readonly text:string) {}
}
function benchmarkSnapshotText(doc:CanonicalRenderDocument, snapshot:Record<string,unknown>) {
  const zh=doc.locale==="zh-CN";
  const unavailable=zh?"单位待核实":"Unit unverified";
  const lines:string[]=[];
  for (const [key,raw] of Object.entries(snapshot)) {
    if (["item_id","category_slug","supersedes_benchmark_id","note"].includes(key)) continue;
    if (key==="item_code") {
      if (typeof raw==="string" && raw.trim() && !z.string().uuid().safeParse(raw).success) {
        lines.push((zh?"实物编号: ":"Item: ")+raw);
      }
      continue;
    }
    if (raw instanceof DiagramReading) {
      lines.push(raw.label+": "+raw.text);
      continue;
    }
    const label=reportTitleOrFallback(key,zh);
    if (doc.is_test_sample && doc.sample_badge && typeof raw==="number") {
      lines.push(key+": "+raw);
      continue;
    }
    const value=numericMeasurement(raw);
    if (value===null) {
      lines.push(label+": "+(raw==null?"—":zh?"待复核":"Review required"));
      continue;
    }
    const unit=raw && typeof raw==="object" ? (raw as {unit?:unknown}).unit : null;
    lines.push(label+": "+(typeof raw==="string" ? raw : value)+" "+(reportUnit(unit,key) ?? unavailable));
  }
  return lines.join(" | ");
}

function diagramSection(doc: CanonicalRenderDocument) {
  return ["item_measurements", "comparison_matrix", "summary"].find(key => doc.conditional_sections_included.includes(key));
}

// The immutable facts already contain final readings. Bind the printable
// overlay by point ID and physical identity, not by translated label, value
// or position. Keep the source document of earlier approvals unchanged.
function prepareMeasurementLegends(doc: CanonicalRenderDocument, facts: Record<string,unknown>, images:ReportIllustrations) {
  if (!doc.diagrams?.length) return;
  const zh = doc.locale === "zh-CN";
  type Reading = Parameters<typeof comparisonMetricSpreads>[0][number] & {
    item_code?:string; tolerance?:{customer_supplied:boolean; target:number; plus:number; minus:number; unit:string;
      converted_value?:number; deviation:number; within_customer_tolerance:boolean};
  };
  type Comparison = {
    members:Parameters<typeof comparisonMetricSpreads>[1]; group_ids:string[];
    metric_spreads:ReturnType<typeof comparisonMetricSpreads>; expected_member_count:number;
  };
  const tasks = facts.tasks as MeasurementTask[] ?? [];
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const comparison = facts.comparison as Comparison | undefined;
  const diagrams = facts.measurement_diagrams as {points:MeasurementPoint[]}[];
  const scope = {tasks,group_ids:comparison?.group_ids ?? [],points:diagrams.flatMap(d=>d.points)};
  const points = new Map(scope.points.map(p => [p.point_id,p]));
  const unidentified = zh ? "实物待核实" : "Item unverified";
  const review = zh ? "待复核" : "Review required";
  const missing = zh ? "缺少读数" : "Reading missing";
  const noUnit = zh ? "单位待核实" : "Unit unverified";
  const labels = new Map<string,Array<()=>string>>();
  const benchmarkVerdicts = new Map<string,string>();
  const stats = {...doc.tolerance_stats};
  const rows = displayRows(doc,facts).measurement as Reading[];
  guard(rows.length===doc.measurements.length,"REPORT_QA_DRIFT_DETECTED","Measurement table drifted.",409);
  const linked = rows.map(r => {
    const task = taskById.get(r.task_id);
    const source = task?.reinspection ? taskById.get(r.source_task_id ?? "") : task;
    if (!points.has(r.item_key) || !source?.compiled_modules?.includes("M02") ||
        !source.measurement_scope?.point_ids.includes(r.item_key) || !task?.compiled_modules?.includes("M02")) return;
    let code = task.item_code;
    if (comparison) code = comparisonMember(r,comparison.members,scope)?.item_code;
    else if (task.group_id) code = facts.report_kind==="golden_sample_matching" ? r.item_code : undefined;
    else if (task.reinspection && facts.report_kind==="golden_sample_matching" &&
             r.component!==task.warehouse_item_id && r.component!==code) return;
    if (code && r.item_code && r.item_code!==code) return;
    return code?.trim() && !z.string().uuid().safeParse(code).success ? code : undefined;
  });
  const frequencies = new Map<string,number>();
  const key = (point:string,code:string) => JSON.stringify([point,code]);
  linked.forEach((code,i)=>{
    if (!code) return;
    const k = key(rows[i].item_key,code);
    frequencies.set(k,(frequencies.get(k) ?? 0)+1);
  });
  const verified = new Map<string,Reading>();
  const comparable:Reading[] = [];
  let excluded = 0;
  const measurements = doc.measurements.map((row,i) => {
    const r = rows[i];
    const p = points.get(r.item_key);
    if (!p) return row;
    const bound = linked[i];
    const code = bound && frequencies.get(key(r.item_key,bound))===1 ? bound : undefined;
    const value = r.status==="RECORDED" ? numericMeasurement(r.typed_value) : null;
    const unitOk = value!==null && comparableValue(value,r.unit,p.unit)!==null;
    const reading = typeof r.typed_value==="string" ? r.typed_value.trim() : String(value);
    const trusted = code && unitOk && r.method===p.method_en;
    if (trusted) verified.set(key(r.item_key,code),r);
    comparable.push(trusted ? r : {...r,unit:null});
    const tol = r.tolerance;
    const converted = trusted && tol?.customer_supplied ? comparableValue(value!,r.unit,tol.unit) : null;
    const delta = converted!==null && tol ? Math.round((converted-tol.target)*10000)/10000 : null;
    const evaluated = tol?.customer_supplied===true && delta!==null && delta===tol.deviation &&
      (tol.converted_value===undefined || tol.converted_value===converted) &&
      [tol.target,tol.plus,tol.minus].every(Number.isFinite) && tol.plus>=0 && tol.minus>=0 &&
      tol.within_customer_tolerance===(delta>=-tol.minus && delta<=tol.plus);
    if (row.within_tolerance!==null && !evaluated) {
      stats.evaluated_count--;
      if (row.within_tolerance) stats.within_count--;
      else stats.out_of_tolerance_count--;
      excluded++;
    }
    const status = !code ? unidentified : r.status!=="RECORDED" ? reportResultStatus(r.status,zh) :
      value===null ? missing : !unitOk ? noUnit : !trusted ? review : !tol?.customer_supplied ? (zh ? "仅记录" : "Recorded only")
        : !evaluated ? review : tol.within_customer_tolerance ? (zh ? "公差内" : "Within tolerance")
        : (zh ? "超出公差" : "Outside tolerance");
    const entries = labels.get(p.point_id) ?? [];
    entries.push(()=>{
      const benchmark = code && benchmarkVerdicts.get(key(r.item_key,code));
      const decision = benchmark && trusted && !tol?.customer_supplied ? benchmark : status;
      return [code,code && value!==null ? reading + (unitOk ? " " + r.unit : "") : null,decision].filter(Boolean).join(" · ");
    });
    labels.set(p.point_id,entries);
    return {...row,sample_code:code ?? unidentified,
      actual_display:!code ? review : value===null ? status : reading,
      unit:!code || value===null ? "—" : unitOk ? row.unit : noUnit,
      ...(!evaluated ? {spec_display:"—",deviation_display:tol?.customer_supplied ? review : "—",within_tolerance:null} : {}),
    };
  });
  const projection = {...doc,measurements,tolerance_stats:stats};
  if (excluded) {
    const {evaluated_count:n,within_count:within} = stats;
    stats.pass_rate_display = n ? `${(100*within/n).toFixed(1)}% (${within}/${n})` : null;
    images.reviewNotice = zh ? `待核实：${excluded} 个测点未计入客户公差符合率。`
      : `Excluded from the tolerance rate: ${excluded} unverified reading(s).`;
  }
  const memberCodes = new Set<string>();
  if (comparison?.members) {
    projection.comparison_members = doc.comparison_members?.filter((_,i)=>{
      const member = comparison.members[i];
      const group = member.group_id ?? (scope.group_ids.length===1 ? scope.group_ids[0] : undefined);
      if (!group || !scope.group_ids.includes(group) || !member.item_id || !member.item_code?.trim() ||
          z.string().uuid().safeParse(member.item_code).success || comparison.members.some(m => m!==member &&
            (m.item_id===member.item_id || m.item_code===member.item_code || m.item_code===member.item_id ||
             m.item_id===member.item_code))) return false;
      memberCodes.add(member.item_code);
      return true;
    });
    const rejected = comparison.members.length-memberCodes.size;
    if (rejected) images.memberReviewNotice = zh ? `身份待核实的记录：${rejected} 条，未作为独立样品列示。`
      : `Unverified identity records: ${rejected}. These are not listed as distinct samples.`;
  }
  if (comparison?.metric_spreads) {
    const confirmed = comparisonMetricSpreads(comparable,comparison.members,
      comparison.expected_member_count,new Set(points.keys()),new Map(),scope);
    projection.comparison_spreads = doc.comparison_spreads.map((cell,i) => {
      const raw = comparison.metric_spreads[i];
      if (!points.has(raw.item_key)) return cell;
      const group = raw.group_id ?? (scope.group_ids.length===1 ? scope.group_ids[0] : undefined);
      const current = confirmed.find(m=>m.group_id===group && m.item_key===raw.item_key);
      const members = Object.fromEntries(Object.keys(raw.values_by_member ?? {}).filter(code=>memberCodes.has(code)).map(code => {
        const value=current?.values_by_member[code];
        const converted=value==null ? null : comparableValue(value,current?.unit,raw.unit);
        return [code,converted===raw.values_by_member[code] ? converted : null];
      }));
      const count = Object.values(members).filter(v=>v!==null).length;
      const valid = current && current.max_minus_min!==null && count===current.expected_member_count &&
        count===raw.sample_count_recorded && count===raw.expected_member_count && current.min===raw.min &&
        current.max===raw.max && current.display_diff===raw.display_diff;
      const groupLabel = group && scope.group_ids.length>1 ? (zh ? "组 " : "Group ")+(scope.group_ids.indexOf(group)+1)+" · " : "";
      return {...cell,item_key:groupLabel+cell.item_key,unit:count ? cell.unit : "—",
        values_by_member:members,sample_count_recorded:count,
        ...(!valid ? {min_display:"—",max_display:"—",diff_display:review} : {})};
    });
  }
  // Do not trust a stale derived comparison merely because its item and
  // unit match. Revalidate the signed baseline, numbers and verdict together.
  const golden = facts.golden_benchmark as {
    benchmarks?:{id:string;benchmark_code:string;version:number;archived_measurement_spec_hash:string;
      measurement_snapshot:Record<string,unknown>}[];
    locked_benchmarks?:{benchmark_id:string;benchmark_code:string;version:number;archived_measurement_spec_hash:string}[];
    benchmark_deltas?:Array<BenchmarkComparison & {display_delta:string}>;
  } | undefined;
  projection.benchmarks = doc.benchmarks.map(b=>({
    ...b,
    measurement_snapshot:Object.fromEntries(Object.entries(b.measurement_snapshot).map(([id,raw])=>{
      const p = points.get(id);
      if (!p) return [id,raw];
      const stored = raw as {method_en?:string;method?:string;unit?:string} | null;
      const method = stored?.method_en ?? stored?.method;
      const value = numericMeasurement(raw);
      const check = evaluateBenchmarkMeasurement({baseline:raw,actual:value,actualUnit:stored?.unit,actualMethod:method});
      const unit=comparableValue(1,check.baseline_unit,p.unit)===null ? noUnit : check.baseline_unit;
      const text = [value===null ? missing : value+" "+unit,
        check.tolerance_plus!==null ? `+${check.tolerance_plus}/-${check.tolerance_minus} ${check.unit}` : null,
        zh && method===p.method_en ? p.method_zh : method,
        check.review_reason ? review : null].filter(Boolean).join(" · ");
      return [id,new DiagramReading(p.marker_code+" · "+(zh ? p.name_zh : p.name_en),text)];
    })),
  }));
  const deltas=doc.benchmark_deltas ?? [];
  projection.benchmark_deltas = deltas.map((d,i) => {
    const point = points.get(d.metric_key);
    if (!point) return d;
    const metric_key = zh ? point.name_zh : point.name_en;
    const r = verified.get(key(d.metric_key,d.item_code));
    const raw = golden?.benchmark_deltas?.[i];
    const id = key(d.metric_key,d.item_code);
    const oneReference = !benchmarkVerdicts.has(id);
    benchmarkVerdicts.set(id,zh ? "基准待核实" : "Benchmark unverified");
    const refs = golden?.benchmarks?.filter(b => b.benchmark_code===d.benchmark_code);
    const locks = golden?.locked_benchmarks?.filter(b => b.benchmark_code===d.benchmark_code);
    if (r && raw && refs?.length===1 && locks?.length===1 && refs[0].id===locks[0].benchmark_id &&
        refs[0].version===locks[0].version && refs[0].archived_measurement_spec_hash===locks[0].archived_measurement_spec_hash &&
        !deltas.some(other=>other!==d && other.benchmark_code===d.benchmark_code &&
          other.item_code===d.item_code && other.metric_key===d.metric_key)) {
      const expected = evaluateBenchmarkMeasurement({baseline:refs[0].measurement_snapshot?.[d.metric_key],
        actual:r.typed_value,actualUnit:r.unit,actualMethod:r.method});
      const delta = expected.delta;
      const text = delta===null ? "Review required" : `${delta>0?"+":""}${delta} ${expected.unit}`;
      if (raw.display_delta===text && (Object.keys(expected) as (keyof BenchmarkComparison)[]).every(k=>raw[k]===expected[k])) {
        const verdict = expected.comparison_status;
        if (oneReference && verdict!=="review_required") {
          benchmarkVerdicts.set(id,verdict==="within_tolerance" ? (zh ? "基准公差内":"Within benchmark tolerance") :
            verdict==="outside_tolerance" ? (zh ? "超出基准公差":"Outside benchmark tolerance") :
            (zh ? "仅对比基准":"Benchmark comparison only"));
        }
        return {...d,metric_key};
      }
    }
    return {...d,metric_key,item_code:r ? d.item_code : unidentified,baseline_display:"—",actual_display:"—",delta_display:review};
  });
  for (const d of diagrams) {
    images.diagramLegends.push(d.points.map(p => ({
      label:p.marker_code + " · " + (zh ? p.name_zh : p.name_en),
      entries:labels.get(p.point_id)?.map(format=>format()) ?? [zh ? "无最终读数" : "No final reading"],
    })));
  }
  images.display = projection;
}

function evidenceUrl(doc:CanonicalRenderDocument,id:string) {
  if (!doc.fact_version_id || doc.is_test_sample || !z.string().uuid().safeParse(id).success) return null;
  return `${appOrigin()}/api/v1/me/report-facts/${doc.fact_version_id}/evidence/${id}`;
}
// M09 and M10 carry the buyer's verbatim instructions, not inspector
// findings or approved translations. Label both renderings identically,
// without changing the canonical frozen facts or rebuilding earlier releases.
function customerDirection(zh:boolean, text:string) {
  return (zh ? "客户要求原文（非译文，非检查结论）：" :
    "Customer request as submitted (not a translation or finding): ") + text;
}
function videoScope(zh:boolean, clip:NonNullable<CanonicalEvidenceRow["clip"]>) {
  return zh
    ? `${clip.item_code} · 实录 ${clip.duration_ms / 1000} 秒 · 委托上限 ${clip.max_duration_sec} 秒`
    : `${clip.item_code} · Recorded ${clip.duration_ms / 1000}s · Commissioned limit ${clip.max_duration_sec}s`;
}
function artifactRendererVersion(doc:CanonicalRenderDocument) {
  // Layout is an artifact property. Keep the canonical hash of frozen facts,
  // including previously reviewed translations, independent of this revision.
  const customerSource = doc.commercial_photos?.some(photo=>photo.detail) || doc.videos.some(video=>video.clip);
  return doc.renderer_version + (customerSource ? "+customer-source.1" : "") +
    (doc.diagrams?.length ? "+report-layout.3" : "+report-layout.2") +
    (doc.is_test_sample && doc.sample_badge ? "" : "+reader-copy.1");
}
function photoCopy(doc:CanonicalRenderDocument) {
  const zh=doc.locale==="zh-CN";
  const real=doc.fact_version_id && !doc.is_test_sample;
  return {
    note:!real ? "" : zh
      ? "照片的 SHA-256 对应仓库留存的原件。高清链接提供已移除元数据的 JPEG 副本，其哈希值可能不同。"
      : "Photo SHA-256 identifies the warehouse original. Full-resolution links open a JPEG copy without metadata. Its hash may differ.",
    digest:real ? zh ? "留存原件 SHA-256" : "Original SHA-256" : "SHA-256",
    link:zh ? "查看高清 JPEG 副本" : "Open full-size JPEG",
  };
}
function evidenceCaption(doc:CanonicalRenderDocument,photo:CanonicalEvidenceRow) {
  const zh=doc.locale==="zh-CN";
  const detail=doc.commercial_photos?.find(p=>p.evidence_id===photo.evidence_id);
  const obs=doc.visual_observations?.find(r=>r.photos.some(p=>p.evidence_id===photo.evidence_id));
  const labels:Record<string,string[]> = {
    comparison:["同框对比","Side by side"], comparison_group:["同框对比","Side by side"],
    inspection_measurement:["测量留证","Measurement"], measurement_photo:["测量留证","Measurement"],
    inspection_defect:["缺陷","Defect"],inspection_shot:["实拍","Inspection"],
    unboxing_video:["开箱录像","Unboxing"], commercial_photo:["专项照片","Purchased photo"],
  };
  const index = (photo.media_kind === "video" ? doc.videos : doc.photos).indexOf(photo);
  const number = (photo.media_kind === "video" ? "V" : "P") + String(index+1).padStart(3, "0");
  let capture=photo.point_label ?? reportCaptureName(photo.capture_key,zh);
  if (doc.template_kind === "product_inspection" && photo.media_kind === "photo" &&
      (photo.purpose === "inspection_measurement" || photo.purpose === "measurement_photo")) {
    // A task-level photo alone never proves which reading was photographed.
    const matches = photo.sample_code && photo.sample_code !== "—"
      ? doc.measurements.filter(row => row.sample_code === photo.sample_code &&
        (!photo.point_label || row.point_key === photo.point_label)) : [];
    const row = matches.length === 1 && matches[0].status === "RECORDED" ? matches[0] : null;
    const reading = row ? [row.point_key + ": " + row.actual_display, row.unit === "—" ? "" : row.unit].filter(Boolean).join(" ") : "";
    capture = photo.point_label ? reading || photo.point_label
      : (zh ? "照片未绑定测点" : "Point not linked") +
        (reading ? (zh ? " · 同件记录：" : " · Item record: ") + reading : "");
  }
  return [number, detail?.item_code??obs?.sample_code??photo.sample_code,...(photo.defect_nos??[]),
    detail?.title??obs?.title??(Object.hasOwn(labels,photo.purpose) ? labels[photo.purpose][zh?0:1] : null)??
      (doc.is_test_sample ? photo.purpose : zh ? "检查证据" : "Inspection evidence"),
    detail||obs ? null:capture,photo.annotated_sha256 ? (zh?"已标注":"Annotated"):null,photo.capture_time].filter(Boolean).join(" · ");
}
function defectSummary(doc:CanonicalRenderDocument) {
  const identified=doc.defects.every(d=>d.sample_code);
  const items=new Set(doc.defects.map(d=>d.sample_code)).size;
  return doc.locale==="zh-CN"
    ? "缺陷记录："+doc.defects.length+(identified?" · 涉及实物："+items:"")
    : "Recorded defects: "+doc.defects.length+(identified?" · Affected samples: "+items:"");
}
function defectDescription(row:CanonicalDefectRow) {
  return [row.sample_code,row.part,row.description,row.note].filter(Boolean).join(" · ");
}
// Both deliverables are projections of the same approved, locale-specific
// document. Assignment counts and out-of-tolerance POINTS are not results
// for every module, nor are defect records a count of distinct items.
function inspectionSummary(doc: CanonicalRenderDocument) {
  const zh = doc.locale === "zh-CN";
  const s = doc.sampling;
  const stats = doc.tolerance_stats;
  const coverage = zh
    ? `申报：${s.declared_qty} · 收仓实物：${s.arrived_physical_qty} · 本次实检：${s.selected_for_inspection_qty} · 在库未检：${s.uninspected_custody_only_qty}`
    : `Declared: ${s.declared_qty} · Arrived: ${s.arrived_physical_qty} · Inspected: ${s.selected_for_inspection_qty} · Uninspected Custody: ${s.uninspected_custody_only_qty}`;
  const findings: string[] = [];
  if (doc.template_kind === "product_inspection") {
    const evidence = zh ? `照片：${doc.photos.length} · 视频：${doc.videos.length}`
      : `Photos: ${doc.photos.length} · Videos: ${doc.videos.length}`;
    if (stats.evaluated_count) {
      findings.push(zh
        ? `超差测量点：${stats.out_of_tolerance_count} · 适用客户公差：${stats.evaluated_count} 个测量点`
        : `Points outside tolerance: ${stats.out_of_tolerance_count} · Points evaluated against customer tolerances: ${stats.evaluated_count}`);
    }
    findings.push(defectSummary(doc) + " · " + evidence);
    const first = doc.defects[0];
    if (first) {
      findings.push([first.defect_no, first.sample_code, first.part, first.title,
        doc.defects.length > 1 ? (zh ? "详见缺陷表" : "See defect register") : ""].filter(Boolean).join(" · "));
    }
  }

  const groups = new Map<string, Set<string>>();
  const assignments = (s.variant_assignments ?? []).map(row => {
    const variant = row.variant || (zh ? "变体未注明" : "Variant not supplied");
    const codes = groups.get(variant) ?? new Set<string>();
    codes.add(row.item_code);
    groups.set(variant, codes);
    const modules = row.addons.map(code => {
      if (code === "measurements") return zh ? "测量" : "Measurements";
      if (code === "visual") return zh ? "外观" : "Visual";
      if (code === "packaging_check") return zh ? "包装" : "Packaging";
      return code;
    });
    return [row.item_code, variant, modules.join(zh ? "、" : ", ") || "—"];
  });
  const variants = groups.size > 1
    ? (zh ? "变体及对应实物数：" : "Items by variant: ") +
      Array.from(groups, ([label, codes]) => `${label} × ${codes.size}`).join(" · ")
    : "";
  return {
    coverage, findings, variants, assignments,
    headers: zh ? ["实物编号", "变体", "加项分配 / 检查分配"] : ["Item code", "Variant", "Assigned add-ons / checks"],
    assignmentNote: zh ? "分配只表示任务范围，不表示每项检查均已完成。" :
      "Assignments show the scope of work, not completion of each check.",
  };
}

function visualResults(doc: CanonicalRenderDocument) {
  const checks = doc.visual_checks ?? [];
  if (checks.length) return checks.map(visualText);
  return [doc.locale === "zh-CN"
    ? "本节无逐件外观检查记录。不能依据任务分配或缺陷记录推定已完成外观检查。"
    : "No item-level visual check results are recorded in this section. Assignments and defects do not establish visual inspection coverage."];
}

function measurementNote(row: CanonicalMeasurementRow, zh: boolean) {
  return row.reason ? {
    label: [row.sample_code, row.point_key, zh ? "备注" : "Note"].join(" · "),
    text: row.reason,
  } : null;
}

function visualText(row:CanonicalMeasurementRow) {
  return row.sample_code+" · "+row.point_key+": "+[row.actual_display,row.reason].filter(Boolean).join(" · ");
}
export async function prepareReportIllustrations(doc: CanonicalRenderDocument,facts:Record<string,unknown>) {
  const images = new ReportIllustrations();
  guard(sha256Canonical(facts)===doc.fact_hash, "REPORT_QA_DRIFT_DETECTED",
    "Use the frozen facts for this report.",409);
  images.sourceHash=sha256Canonical(doc);
  prepareMeasurementLegends(doc, facts, images);
  images.display=readerDocument(images.display ?? doc,facts);
  for (const [i,diagram] of (doc.diagrams??[]).entries()) {
    images.set("diagram:"+i,await sharp(Buffer.from(diagram.svg),{density:144,limitInputPixels:32_000_000})
      .resize({width:1200,height:800,fit:"inside"}).flatten({background:"#fff"}).png().toBuffer());
  }
  if (!doc.fact_version_id || doc.is_test_sample) return images;
  const scope=facts.scope as {org_id:string;order_id:string};
  // PostgreSQL lookups only reserve a short read transaction. Hash verification,
  // external downloads and bounded downsampling happen after the connection is free.
  for (const ref of [...doc.photos,...doc.videos]) {
    const read=await transaction(async db=>{
      const source=await reportMediaSource(db,scope.org_id,scope.order_id,ref,"display");
      const plan=source.objectId && ref.media_kind==="photo" ? await prepareStorageObjectReadPlan(db,source.objectId):null;
      return {source,plan};
    });
    if(ref.media_kind!=="photo")continue;
    const data = read.plan ? (await fetchAndVerifyStorageObjectBytesOutOfTx(read.plan,{expectedSha256:read.source.sha256})).data
      : read.source.local;
    guard(data && read.source.mime.startsWith("image/"),"REPORT_FACTS_INCOMPLETE","Missing frozen report photo.",409);
    const photo=await sharp(data,{limitInputPixels:60_000_000}).rotate()
      .resize({width:960,height:720,fit:"inside",withoutEnlargement:true}).flatten({background:"#fff"})
      .jpeg({quality:84,mozjpeg:true}).toBuffer();
    images.set(ref.evidence_id,photo);
  }
  return images;
}

export function renderReportHtml(
  doc: CanonicalRenderDocument,
  sourceDocumentHash: string,
  images:ReportIllustrations=new ReportIllustrations(),
): { html: string; buffer: Buffer; sha256: string; byte_length: number; page_count: number } {
  doc = images.forPrint(doc,sourceDocumentHash);
  const isZh = doc.locale === "zh-CN";
  const photoText = photoCopy(doc);
  const headerText = isZh ? doc.page_config.header_text_zh : doc.page_config.header_text_en;
  const footerText = isZh ? doc.page_config.footer_text_zh : doc.page_config.footer_text_en;
  const m = doc.page_config.margin_pt;

  const evidenceAnchor = (id:string, label:string) => {
    const url=evidenceUrl(doc,id);
    return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>` : "";
  };
  const sectionHtmlParts: string[] = [];
  for (const sec of doc.sections) {
    let body = "";
    if (sec.key === "identification") {
      body = `<table class="meta-table"><tbody>
        <tr><th>${isZh ? "报告编号" : "Report Code"}</th><td>${escapeHtml(doc.report_code)}</td>
            <th>${isZh ? "订单编号" : "Order No."}</th><td>${escapeHtml(doc.order_public_no)}</td></tr>
        <tr><th>${isZh ? "模板版本" : "Template Version"}</th><td>${escapeHtml(doc.template_semantic_version)}</td>
            <th>${isZh ? "事实版本" : "Fact Version"}</th><td>v${doc.fact_version} (${escapeHtml(doc.fact_hash.slice(0, 12))})</td></tr>
        <tr><th>${isZh ? "品类/服务" : "Category / Service"}</th><td>${escapeHtml(doc.category_slug)} / ${escapeHtml(doc.offer_sku_code)}</td>
            <th>${isZh ? "同源哈希" : "Source Doc Hash"}</th><td><code>${escapeHtml(sourceDocumentHash.slice(0, 16))}</code></td></tr>
      </tbody></table>`;
    } else if (sec.key === "summary") {
      const summary = inspectionSummary(doc);
      body = `<p>${escapeHtml(doc.copy.scope_notice)}</p>
        <p><strong>${escapeHtml(summary.coverage)}</strong></p>
        ${summary.findings.map(line => `<p class="finding">${escapeHtml(line)}</p>`).join("")}
        ${!doc.flags.has_tolerances ? `<p class="notice">${escapeHtml(doc.copy.no_tolerance_notice)}</p>` : ""}
        ${summary.variants ? `<p>${escapeHtml(summary.variants)}</p>` : ""}
        ${summary.assignments.length ? `<p>${escapeHtml(summary.assignmentNote)}</p><table><thead><tr>
          ${summary.headers.map(label => `<th>${escapeHtml(label)}</th>`).join("")}
        </tr></thead><tbody>${summary.assignments.map(row => `<tr>
          ${row.map(value => `<td>${escapeHtml(value)}</td>`).join("")}
        </tr>`).join("")}</tbody></table>` : ""}`;
    } else if (sec.key === "scope_and_uninspected") {
      body = `<p class="notice">${escapeHtml(doc.copy.uninspected_notice)}</p>
        <p>${isZh ? "在库未检编号" : "Uninspected Item Codes"}: ${escapeHtml(doc.sampling.uninspected_item_codes.join(", ") || "—")}</p>`;
    } else if (sec.key === "benchmark_reference") {
      const benchRows = doc.benchmarks.map((b) => {
        const snapStr = benchmarkSnapshotText(doc,b.measurement_snapshot) || "—";
        return `<tr><td>${escapeHtml(b.benchmark_code)}</td><td>v${b.version}</td><td>${escapeHtml(b.seal_code ?? "—")}</td><td>${escapeHtml(b.state)}</td><td><code>${escapeHtml(b.spec_hash.slice(0, 14))}</code></td><td>${escapeHtml(snapStr)}</td></tr>`;
      }).join("");
      const calloutHtml = doc.benchmark_callout_events.length
        ? `<ul>${doc.benchmark_callout_events
            .map(
              (ev) =>
                `<li><strong>${escapeHtml(ev.event_type)}</strong> (${escapeHtml(ev.seal_code_before ?? "—")} → ${escapeHtml(ev.seal_code_after ?? "—")})${ev.note ? ` · ${escapeHtml(ev.note)}` : ""}</li>`,
            )
            .join("")}</ul>`
        : "";
      const deltasList = doc.benchmark_deltas ?? [];
      const deltasHtml = deltasList.length
        ? `<p class="notice">${isZh ? "新来货样与确认样基准实测偏差对照" : "Incoming Sample vs. Golden Benchmark Deltas"}</p><table><thead><tr>
          <th>${isZh ? "基准编号" : "Benchmark"}</th><th>${isZh ? "来货样品" : "Sample"}</th>
          <th>${isZh ? "测量项" : "Metric"}</th><th>${isZh ? "基准值" : "Baseline"}</th>
          <th>${isZh ? "实测值" : "Actual"}</th><th>${isZh ? "差值" : "Delta"}</th>
        </tr></thead><tbody>` +
          deltasList
            .map(
              (d) =>
                `<tr><td>${escapeHtml(d.benchmark_code)}</td><td>${escapeHtml(d.item_code)}</td><td>${escapeHtml(d.metric_key)}</td><td>${escapeHtml(d.baseline_display)}</td><td>${escapeHtml(d.actual_display)}</td><td>${escapeHtml(d.delta_display)}</td></tr>`,
            )
            .join("") +
          `</tbody></table>`
        : "";
      body = `<table><thead><tr><th>${isZh ? "确认样编号" : "Benchmark"}</th><th>${isZh ? "版本" : "Ver"}</th><th>${isZh ? "封签号" : "Seal"}</th><th>${isZh ? "状态" : "State"}</th><th>${isZh ? "规格哈希" : "Spec Hash"}</th><th>${isZh ? "基准测量快照" : "Baseline Snapshot"}</th></tr></thead><tbody>` +
        benchRows +
        `</tbody></table>` +
        deltasHtml +
        calloutHtml;
    } else if (sec.key === "item_measurements") {
      body = `<table><thead><tr>
        <th>${isZh ? "样品" : "Sample"}</th><th>${isZh ? "点位" : "Point"}</th>
        <th>${isZh ? "实测值" : "Actual"}</th><th>${isZh ? "单位" : "Unit"}</th>
        <th>${isZh ? "客户标准" : "Spec"}</th><th>${isZh ? "偏差" : "Dev"}</th>
      </tr></thead><tbody>` +
        doc.measurements.map(r => {
          const note = measurementNote(r, isZh);
          const detail = note
            ? `<tr class="measurement-note"><td colspan="6"><strong>${escapeHtml(note.label)}:</strong> ${escapeHtml(note.text)}</td></tr>`
            : "";
          return `<tr><td>${escapeHtml(r.sample_code)}</td><td>${escapeHtml(r.point_key)}</td><td>${escapeHtml(r.actual_display)}</td><td>${escapeHtml(r.unit)}</td><td>${escapeHtml(r.spec_display)}</td><td>${escapeHtml(r.deviation_display)}</td></tr>${detail}`;
        }).join("") +
        `</tbody></table>`;
    } else if (sec.key === "comparison_matrix") {
      const membersList = doc.comparison_members ?? [];
      const memberNotice = images.memberReviewNotice ? `<p class="notice">${escapeHtml(images.memberReviewNotice)}</p>` : "";
      const memberTableHtml =
        membersList.length > 0
          ? `<p class="notice">${isZh ? "参与横向比较样品身份" : "Compared Sample Identities"}</p><table><thead><tr>
            <th>${isZh ? "样品码" : "Sample"}</th><th>${isZh ? "供应商" : "Supplier"}</th>
            <th>${isZh ? "品名" : "Product"}</th><th>SKU</th>
            <th>${isZh ? "颜色" : "Color"}</th><th>${isZh ? "尺码" : "Size"}</th>
          </tr></thead><tbody>` +
            membersList
              .map(
                (m) =>
                  `<tr><td>${escapeHtml(m.item_code)}</td><td>${escapeHtml(m.supplier_alias ?? "—")}</td><td>${escapeHtml(m.product_name ?? "—")}</td><td>${escapeHtml(m.sku_code ?? "—")}</td><td>${escapeHtml(m.color_label ?? "—")}</td><td>${escapeHtml(m.size_label ?? "—")}</td></tr>`,
              )
              .join("") +
            `</tbody></table>`
          : "";
      const sizeNoteHtml = doc.comparison_size_variance_note
        ? `<p class="notice">${escapeHtml(doc.comparison_size_variance_note)}</p>`
        : "";
      const spreadsHtml =
        doc.comparison_spreads.length > 0
          ? `<table><thead><tr>
        <th>${isZh ? "测量项" : "Metric"}</th><th>${isZh ? "逐件明细" : "Per-Sample"}</th>
        <th>${isZh ? "已测/总数" : "Recorded"}</th>
        <th>${isZh ? "最小值" : "Min"}</th><th>${isZh ? "最大值" : "Max"}</th>
        <th>${isZh ? "极差 (Max-Min)" : "Diff (Max-Min)"}</th>
      </tr></thead><tbody>` +
            doc.comparison_spreads
              .map((s) => {
                const memberDetail =
                  s.values_by_member && Object.keys(s.values_by_member).length > 0
                    ? Object.entries(s.values_by_member)
                        .map(([k, v]) => `${k}: ${v ?? "—"}`)
                        .join(", ")
                    : "—";
                return `<tr><td>${escapeHtml(s.item_key)}</td><td>${escapeHtml(memberDetail)}</td><td>${s.sample_count_recorded}/${s.expected_member_count}</td><td>${escapeHtml(s.min_display)}</td><td>${escapeHtml(s.max_display)}</td><td>${escapeHtml(s.diff_display)}</td></tr>`;
              })
              .join("") +
            `</tbody></table>`
          : "";
      const sbsList = doc.comparison_side_by_side ?? [];
      const sbsHtml =
        sbsList.length > 0
          ? `<p class="notice">${isZh ? "同框对比视觉证据" : "Side-by-Side Comparison Evidence"}</p><ul>` +
            sbsList
              .map(
                (ev) =>
                  `<li>[${escapeHtml(ev.severity)}] ${ev.check_key ? `${escapeHtml(ev.check_key)} · ` : ""}${escapeHtml(ev.diff_summary)} (${ev.member_count} ${isZh ? "件同框" : "samples"})</li>`,
              )
              .join("") +
            `</ul>`
          : "";
      body = memberNotice + memberTableHtml + sizeNoteHtml + spreadsHtml + sbsHtml;
    } else if (sec.key === "tolerance_summary") {
      body = `<p>${isZh ? "客户公差符合率" : "Customer Tolerance Rate"}: <strong>${escapeHtml(doc.tolerance_stats.pass_rate_display ?? "—")}</strong>
        (${isZh ? "符合" : "Within"}: ${doc.tolerance_stats.within_count}, ${isZh ? "超差" : "Outside"}: ${doc.tolerance_stats.out_of_tolerance_count})</p>`;
    } else if (sec.key === "visual_workmanship") {
      body = `${visualResults(doc).map(line => `<p>${escapeHtml(line)}</p>`).join("")}
        <p><strong>${escapeHtml(defectSummary(doc))}</strong></p>`;
    } else if (sec.key === "defects_d01") {
      body = `<table><thead><tr><th>${isZh ? "编号" : "No."}</th><th>${isZh ? "缺陷名称" : "Defect"}</th><th>${isZh ? "等级" : "Severity"}</th><th>${isZh ? "数量" : "Qty"}</th><th>${isZh ? "客观描述" : "Observation"}</th></tr></thead><tbody>` +
        doc.defects.map((d) =>
          `<tr><td>${escapeHtml(d.defect_no)}</td><td>${escapeHtml(d.title)}</td><td>${escapeHtml(d.severity)}</td><td>${d.quantity}</td><td>${escapeHtml(defectDescription(d))}</td></tr>`
        ).join("") +
        `</tbody></table>`;
    } else if (sec.key === "packaging_check") {
      body = doc.packaging_items.length > 0
        ? `<table><thead><tr><th>${isZh ? "样品" : "Sample"}</th><th>${isZh ? "核查项" : "Check"}</th><th>${isZh ? "结果" : "Observed"}</th></tr></thead><tbody>` +
          doc.packaging_items.map((p) =>
            `<tr><td>${escapeHtml(p.sample_code)}</td><td>${escapeHtml(p.point_key)}</td><td>${escapeHtml(p.actual_display)}</td></tr>`
          ).join("") +
          `</tbody></table>`
        : `<p>${isZh ? "本报告无已记录的包装核查结果。" : "No packaging check results are recorded in this report."}</p>`;
    } else if (sec.key === "purchased_visual_observations" || sec.key === "approved_instruction_checks") {
      body = (doc.visual_observations ?? []).filter(row=>Boolean(row.additional_check)===(sec.key==="approved_instruction_checks")).map(row => `<article>
        <h3>${escapeHtml(`${row.sample_code} · ${row.title}`)}</h3>
        <p>${escapeHtml(row.observation)}</p><p>${escapeHtml(row.method)}</p><p>${escapeHtml(row.limit)}</p>
        ${row.context.map(value => `<p>${escapeHtml(value)}</p>`).join("")}
        <ul>${row.photos.map(photo => `<li>${evidenceAnchor(photo.evidence_id,photoText.link)} · ${photoText.digest} <code>${escapeHtml(photo.original_sha256)}</code></li>`).join("")}</ul>
      </article>`).join("");
    } else if (sec.key === "commercial_photos") {
      body = `<ul>${(doc.commercial_photos ?? []).map(photo => `<li><strong>${escapeHtml(photo.item_code + " · " + photo.title)}</strong>
        ${photo.detail ? `<p>${escapeHtml(customerDirection(isZh,photo.detail))}</p>` : ""}<p>${evidenceAnchor(photo.evidence_id,photoText.link)}
        · ${photoText.digest} <code>${escapeHtml(photo.original_sha256)}</code></p></li>`).join("")}</ul>`;
    } else if (sec.key === "photo_evidence") {
      body = (photoText.note ? `<p class="notice">${escapeHtml(photoText.note)}</p>` : "") +
        `<div class="photo-grid cols-${doc.page_config.photo_columns}">` +
        doc.photos.map((p) => {
          const image=images.get(p.evidence_id);
          const caption=escapeHtml(evidenceCaption(doc,p));
          return `<figure class="photo-card">${image?`<img alt="${caption}" src="data:image/jpeg;base64,${image.toString("base64")}">`:""}
            <figcaption><strong>${caption}</strong><br>${evidenceAnchor(p.evidence_id,photoText.link)}
            · SHA-256 <code>${escapeHtml(p.original_sha256.slice(0,16))}${photoText.note ? "…" : ""}</code></figcaption></figure>`;
        }).join("") +
        `</div>`;
    } else if (sec.key === "video_links") {
      body = `<ul>` +
        doc.videos.map((v) =>
          `<li>${evidenceAnchor(v.evidence_id,isZh?"查看视频":"View video")} <strong>${escapeHtml(evidenceCaption(doc,v))}</strong>${v.clip ?
            `<p>${escapeHtml(videoScope(isZh,v.clip))}</p><p>${escapeHtml(customerDirection(isZh,v.clip.demonstration))}</p>` : ""} · SHA-256: <code>${escapeHtml(v.original_sha256.slice(0, 16))}</code></li>`
        ).join("") +
        `</ul>`;
    } else if (sec.key === "exclusions_and_signoff") {
      body = `<ul>${doc.copy.not_inspected_items.map((it) => `<li>${escapeHtml(it)}</li>`).join("")}</ul>
        <p class="signoff"><strong>${escapeHtml(doc.copy.signoff_label)}</strong> · ${escapeHtml(doc.template_semantic_version)}</p>`;
    }
    if (doc.diagrams?.length && sec.key === diagramSection(doc)) {
      body = doc.diagrams.map((diagram, i) => {
        const bitmap = images.get("diagram:" + i);
        const rows = images.diagramLegends[i];
        guard(bitmap && rows?.length, "REPORT_FACTS_INCOMPLETE", "Missing measurement illustration.", 409);
        return `<figure class="measurement-diagram">
          <img src="data:image/png;base64,${bitmap.toString("base64")}" alt="${escapeHtml(diagram.caption)}">
          <figcaption><strong>${escapeHtml(diagram.caption)}</strong>
          ${rows.map(row => `<div><b>${escapeHtml(row.label)}</b>
            <ul>${row.entries.map(entry=>`<li>${escapeHtml(entry)}</li>`).join("")}</ul></div>`).join("")}</figcaption></figure>`;
      }).join("") + (images.reviewNotice ? `<p class="notice">${escapeHtml(images.reviewNotice)}</p>` : "") + body;
    }
    sectionHtmlParts.push(`<section data-section="${escapeHtml(sec.key)}"><h2>${escapeHtml(sec.title)}</h2>${body}</section>`);
  }

  const watermarkText = doc.is_test_sample
    ? (doc.sample_badge ?? (isZh ? "测试样例 · TEST SAMPLE" : "SAMPLE / TEST DATA — NOT A COMMERCIAL ORDER"))
    : doc.page_config.watermark_text;
  const watermarkHtml = watermarkText
    ? `<div class="watermark">${escapeHtml(watermarkText)}</div>`
    : "";
  const sampleBannerHtml = doc.is_test_sample
    ? `<div class="notice" data-test-sample="true"><strong>${escapeHtml(doc.sample_badge ?? (isZh ? "公开测试样例（仅用于版式与字段演示）" : "PUBLIC TEST SAMPLE (Demonstration Only — Non-Commercial Fixture)"))}</strong></div>`
    : "";
  const verifyUrl = doc.verification_path ? `${appOrigin()}${doc.verification_path}` : null;
  const verifyQrSvg = verifyUrl
    ? renderQrSvg(verifyUrl, {
        pxSize: 72,
        label: isZh ? `验真二维码 ${doc.report_code}` : `Verification QR ${doc.report_code}`,
      })
    : null;
  const verifyFooterHtml = verifyUrl
    ? `<div class="verify-box" style="display:flex;align-items:center;gap:10px;margin-top:8px;">${
        verifyQrSvg ?? ""
      }<div><strong>${isZh ? "官方验真链接" : "Official Verification"}</strong><br><a href="${escapeHtml(verifyUrl)}">${escapeHtml(verifyUrl)}</a></div></div>`
    : "";

  const brand = doc.page_config.show_wordmark
    ? `<img style="max-width:148px;display:block;margin-bottom:6px" alt="QC Warehouse" src="data:image/png;base64,${readFileSync(path.join(process.cwd(),"public",BRAND_ASSETS.wordmark)).toString("base64")}">`
    : "";
  const html = [
    `<!DOCTYPE html>`,
    `<html lang="${escapeHtml(doc.locale)}">`,
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(doc.copy.report_title)} - ${escapeHtml(doc.report_code)}</title>`,
    `<style>`,
    `@page { size: A4 ${doc.page_config.orientation}; margin: ${m.top}pt ${m.right}pt ${m.bottom}pt ${m.left}pt; }`,
    `body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; color: #1e293b; font-size: 11px; line-height: 1.45; margin: 0; padding: 24px; }`,
    `body {overflow-wrap:anywhere;} .verify-box>div {min-width:0;} .verify-box svg {flex:none;}
    @media screen { body {max-width:1050px;margin:auto;font-size:14px;} table {font-size:13px;} section h2 {font-size:17px;} }
    @media screen and (max-width:640px) {
      body {padding:14px;} section {overflow-x:auto;} table {min-width:480px;}
      .meta-table {min-width:0;} .meta-table tr {display:grid;grid-template-columns:7em minmax(0,1fr);}
      .meta-table th,.meta-table td {white-space:normal;overflow-wrap:anywhere;}
      .photo-grid[class] {grid-template-columns:1fr;} .photo-card img {width:auto;max-width:100%;}
    }`,
    `header.doc-header { border-bottom: 2px solid ${doc.page_config.brand_primary_hex}; padding-bottom: 8px; margin-bottom: 14px; }`,
    `header.doc-header h1 { color: ${doc.page_config.brand_primary_hex}; margin: 4px 0; font-size: 18px; }`,
    `section { margin-bottom: 14px; page-break-inside: avoid; }`,
    `section h2 { color: ${doc.page_config.brand_accent_hex}; font-size: 1.2em; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; }`,
    `table { width: 100%; border-collapse: collapse; margin-top: 6px; } @media print { table {font-size:10px;} }`,
    `thead { display: table-header-group; }`,
    `th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; }`,
    `th { background: #f1f5f9; }`,
    `.finding { margin:4px 0; font-weight:600; color:${doc.page_config.brand_primary_hex}; }`,
    `.measurement-note td { background:#f8fafc; line-height:1.55; padding:8px; }`,
    ...(doc.diagrams?.length ? [`.measurement-diagram {display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);align-items:start;gap:12px;margin:10px 0;padding:10px;border:1px solid #cbd5e1;}
    .measurement-diagram img {width:100%;max-height:320px;object-fit:contain;position:sticky;top:8px;}
    .measurement-diagram figcaption>div {margin-top:10px;} .measurement-diagram b {color:${doc.page_config.brand_primary_hex};}
    .measurement-diagram ul {padding:0;margin:4px 0;list-style:none;}
    .measurement-diagram li {padding:5px 0;border-top:1px solid #e2e8f0;break-inside:avoid;}
    @media (max-width:640px),print {.measurement-diagram {display:block;} .measurement-diagram img {position:static;}}`] : []),
    `.notice { background: #f8fafc; border-left: 3px solid ${doc.page_config.brand_accent_hex}; padding: 6px 8px; }`,
    `.photo-grid { display: grid; gap: 8px; grid-template-columns: repeat(${doc.page_config.photo_columns}, 1fr); }`,
    `.photo-card { margin:0; break-inside:avoid; overflow-wrap:anywhere; } .photo-card img {width:100%;max-height:280px;object-fit:contain;} td, code { overflow-wrap:anywhere; } tr {break-inside:avoid;}`,
    `.photo-card { border: 1px solid #cbd5e1; padding: 6px; border-radius: 4px; }`,
    `.watermark { position: fixed; top: 45%; left: 20%; opacity: 0.08; font-size: 42px; transform: rotate(-28deg); pointer-events: none; }`,
    `footer.doc-footer { border-top: 1px solid #cbd5e1; margin-top: 16px; padding-top: 6px; font-size: 9px; color: #64748b; }`,
    `</style></head>`,
    `<body data-source-document-hash="${escapeHtml(sourceDocumentHash)}" data-template-version="${escapeHtml(doc.template_semantic_version)}" data-locale="${escapeHtml(doc.locale)}">`,
    watermarkHtml,
    `<header class="doc-header">${brand}<div>${escapeHtml(brand ? headerText.replace(/^QC Warehouse[ ·|]*/i,"") : headerText)}</div><h1>${escapeHtml(doc.copy.report_title)}</h1><div>${escapeHtml(doc.copy.subtitle)}</div>${sampleBannerHtml}</header>`,
    `<main>${sectionHtmlParts.join("")}</main>`,
    `<footer class="doc-footer"><div>${escapeHtml(footerText)} · Source Hash: ${escapeHtml(sourceDocumentHash)}</div>${verifyFooterHtml}</footer>`,
    `</body></html>`,
  ].join("\n");

  const buffer = Buffer.from(html, "utf8");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const estimatedRows = doc.measurements.length + doc.defects.length + doc.comparison_spreads.length + doc.photos.length;
  const pageCount = Math.max(1, Math.ceil((estimatedRows + 12) / 34));
  return { html, buffer, sha256, byte_length: buffer.length, page_count: pageCount };
}

function normalizeGlyphChar(rawChar: string): string {
  if (/^\s$/u.test(rawChar)) return " ";
  if (rawChar === "✓" || rawChar === "✔") return "√";
  if (rawChar === "✗" || rawChar === "✘") return "×";
  if (rawChar === "\u200b" || rawChar === "\ufeff") return "";
  return rawChar;
}

function parseHexColor(hex: string) {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgb(Number.isFinite(r) ? r : 0.06, Number.isFinite(g) ? g : 0.16, Number.isFinite(b) ? b : 0.26);
}

export async function renderReportPdf(
  doc: CanonicalRenderDocument,
  sourceDocumentHash: string,
  images:ReportIllustrations=new ReportIllustrations(),
): Promise<{ bytes: Buffer; sha256: string; byte_length: number; page_count: number }> {
  doc = images.forPrint(doc,sourceDocumentHash);
  const isZh = doc.locale === "zh-CN";
  const photoText = photoCopy(doc);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);

  const cjkBytes = loadCjkFontBytes();
  const cjkRegular = await pdf.embedFont(cjkBytes.regular, { subset: true });
  const cjkBold = await pdf.embedFont(cjkBytes.bold, { subset: true });
  // Use the same embedded, word-aligned subsets for Latin and Chinese.
  // Geist (SIL OFL 1.1, already distributed with Next) covers e.g. Ø that
  // the licensed Noto SC subset omits. Do not ship a full extra face.
  const regularCodepoints = new Set(cjkRegular.getCharacterSet());
  const boldCodepoints = new Set(cjkBold.getCharacterSet());
  let fallback: PDFFont | undefined;
  for (const ch of JSON.stringify(doc)) {
    const cp = ch.codePointAt(0)!;
    if (cp < 128 || regularCodepoints.has(cp) && boldCodepoints.has(cp)) continue;
    fallback = await pdf.embedFont(readReportFont("latin"), { subset: true });
    break;
  }
  const fallbackCodepoints = new Set(fallback?.getCharacterSet());
  // The licensed bundled SC subset omits some Traditional Chinese and
  // uncommon SI symbols. Render those through the host's Pango fallback
  // instead of erasing them or putting arbitrary replacement text in a PDF.
  const missing: { page: PDFPage; ch: string; x: number; y: number; size: number; bold: boolean; color: ReturnType<typeof rgb> }[] = [];
  const segmentRuns = (raw: string, bold = false) => {
    const runs: { text: string; font: PDFFont | null }[] = [];
    for (const origCh of raw) {
      const ch = normalizeGlyphChar(origCh);
      if (!ch) continue;
      const cp = ch.codePointAt(0)!;
      const font = bold && boldCodepoints.has(cp) ? cjkBold
        : regularCodepoints.has(cp) ? cjkRegular : fallbackCodepoints.has(cp) ? fallback! : null;
      const last = runs[runs.length - 1];
      if (font && last?.font === font) last.text += ch;
      else runs.push({ text: ch, font });
    }
    return runs;
  };
  const measureTextWidth = (text: string, size: number, bold = false): number =>
    segmentRuns(text, bold).reduce((w, run) => w + (run.font?.widthOfTextAtSize(run.text, size) ?? size), 0);
  const fontRefs = new WeakMap<PDFPage, Map<PDFFont,PDFName>>();
  const drawTextRunLine = (
    p: PDFPage,
    raw: string,
    opts: { x: number; y: number; size: number; isBold?: boolean; color: ReturnType<typeof rgb> },
  ) => {
    let x = opts.x;
    for (const {text, font} of segmentRuns(raw, opts.isBold)) {
      if (font) {
        // drawText emits a new-line operator for each call. Mixed CJK,
        // digits and units are separate font runs on the SAME baseline.
        let refs=fontRefs.get(p);
        if(!refs){ refs=new Map();fontRefs.set(p,refs); }
        let ref=refs.get(font);
        if(!ref){ ref=p.node.newFontDictionary(font.name,font.ref); refs.set(font,ref); }
        p.pushOperators(beginText(),setFillingColor(opts.color),setFontAndSize(ref,opts.size),
          setTextMatrix(1,0,0,1,x,opts.y),showText(font.encodeText(text)),endText());
        x += font.widthOfTextAtSize(text, opts.size);
      } else {
        missing.push({ page: p, ch: text, x, y: opts.y, size: opts.size, bold: Boolean(opts.isBold), color: opts.color });
        x += opts.size;
      }
    }
  };
  const sanitizeMetadata = (raw: string): string => {
    let out = "";
    for (const ch of raw) {
      const norm = normalizeGlyphChar(ch);
      if (norm) out += norm;
    }
    return out;
  };

  pdf.setTitle(sanitizeMetadata(`${doc.copy.report_title} - ${doc.report_code}`));
  pdf.setSubject(`SourceHash=${sourceDocumentHash}; Template=${doc.template_semantic_version}; Locale=${doc.locale}`);
  pdf.setProducer(artifactRendererVersion(doc));

  const isLandscape = doc.page_config.orientation === "landscape";
  const pageWidth = isLandscape ? 841.89 : 595.28;
  const pageHeight = isLandscape ? 595.28 : 841.89;
  const m = doc.page_config.margin_pt;
  const contentWidth = pageWidth - m.left - m.right;
  const primaryColor = parseHexColor(doc.page_config.brand_primary_hex);
  const accentColor = parseHexColor(doc.page_config.brand_accent_hex);

  const wrapLineToWidth = (raw: string, size: number, maxWidth: number, isBold = false): string[] => {
    const clean = sanitizeMetadata(raw).trimEnd();
    if (!clean) return [""];
    const lines: string[] = [];
    let current = "";
    let currentWidth = 0;
    for (const ch of clean) {
      const charW = measureTextWidth(ch, size, isBold);
      if (current && currentWidth + charW > maxWidth) {
        // Prefer a whole Latin word, even in a narrow table column.
        const lastSpace = current.lastIndexOf(" ");
        if (ch !== " " && lastSpace > 0 && !/[\u3400-\u9fff]/u.test(current.slice(lastSpace+1))) {
          lines.push(current.slice(0, lastSpace));
          current = current.slice(lastSpace + 1) + ch;
          currentWidth = measureTextWidth(current, size, isBold);
          continue;
        }
        lines.push(current);
        current = ch === " " ? "" : ch;
        currentWidth = current ? charW : 0;
      } else {
        current += ch;
        currentWidth += charW;
      }
    }
    if (current) lines.push(current);
    return lines.length > 0 ? lines : [""];
  };

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;

  const wordmark = doc.page_config.show_wordmark
    ? await pdf.embedPng(readFileSync(path.join(process.cwd(), "public", BRAND_ASSETS.wordmark))) : null;
  const addLink = (target: PDFPage, url: string, x: number, baseline: number, width: number, height = 13) => {
    const annotation = pdf.context.obj({
      Type:"Annot", Subtype:"Link", Rect:[x,baseline - 3,x + width,baseline + height - 3], Border:[0,0,0],
      A:{Type:"Action", S:"URI", URI:PDFString.of(url)},
    });
    target.node.addAnnot(pdf.context.register(annotation));
  };
  const drawRunningHeader = (p: PDFPage) => {
    const hdr = isZh ? doc.page_config.header_text_zh : doc.page_config.header_text_en;
    const top = pageHeight - Math.max(m.top,36);
    const logo = wordmark?.scaleToFit(106,15);
    if (wordmark && logo) p.drawImage(wordmark,{x:m.left,y:top+10,...logo});
    const hdrText = (logo ? hdr.replace(/^QC Warehouse[ ·|]*/i,"") : hdr) + "  |  " + doc.report_code;
    const hdrX = m.left + (logo ? logo.width + 12 : 0);
    const headerLines = wrapLineToWidth(hdrText,8, pageWidth-m.right-hdrX,true);
    headerLines.forEach((line,i)=>drawTextRunLine(p,line,{x:hdrX, y:top+14+(headerLines.length-1-i)*9, size:8,isBold:true,color:primaryColor}));
    p.drawLine({
      start: { x: m.left, y: top + 6 },
      end: { x: pageWidth - m.right, y: top + 6 },
      thickness: 0.75,
      color: primaryColor,
    });
    const wmText = doc.is_test_sample
      ? (doc.sample_badge ?? (isZh ? "测试样例 · TEST SAMPLE" : "SAMPLE / TEST DATA"))
      : doc.page_config.watermark_text;
    if (wmText) {
      drawTextRunLine(p, wmText, {
        x: pageWidth * 0.16,
        y: pageHeight * 0.5,
        size: doc.is_test_sample ? 18 : 26,
        isBold: true,
        color: rgb(0.9, 0.9, 0.9),
      });
    }
  };

  const openPage = () => {
    page = pdf.addPage([pageWidth, pageHeight]);
    pages.push(page);
    drawRunningHeader(page);
    y = pageHeight - m.top - 10;
  };

  const ensureSpace = (needed: number, repeatTableHeader?: string) => {
    if (y - needed < m.bottom + 20) {
      openPage();
      if (repeatTableHeader) {
        drawTextRunLine(page, repeatTableHeader, {
          x: m.left,
          y,
          size: 8.5,
          isBold: true,
          color: primaryColor,
        });
        y -= 13;
      }
    }
  };

  const drawTextLines = (
    text: string,
    opts?: { size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; repeatHeader?: string },
  ) => {
    const size = opts?.size ?? 10;
    const isBold = Boolean(opts?.bold);
    const color = opts?.color ?? rgb(0.12, 0.16, 0.23);
    const lineH = size + 4;
    for (const line of wrapLineToWidth(text, size, contentWidth, isBold)) {
      ensureSpace(lineH, opts?.repeatHeader);
      drawTextRunLine(page, line, { x: m.left, y, size, isBold, color });
      y -= lineH;
    }
  };

  openPage();

  // A row is kept together when possible. Very long notes are split into
  // measured row fragments, each introduced by the same localized header.
  const tableTextSize=9.2, cellInset=5;
  const drawTable = (
    headers: string[], ratios: number[], rows: string[][],
    notes: ReturnType<typeof measurementNote>[] = [],
  ) => {
    if(!rows.length)return;
    const widths=ratios.map(weight=>weight*contentWidth/ratios.reduce((a,b)=>a+b,0));
    const lineHeight=12, size=tableTextSize;
    const cellLines=(row:string[],bold:boolean)=>row.map((text,col)=>wrapLineToWidth(text,size,widths[col]-2*cellInset,bold));
    const header=cellLines(headers,true);
    const heightOf=(cells:string[][])=>Math.max(...cells.map(c=>c.length))*lineHeight+7;
    const headerHeight=heightOf(header);
    const paint=(cells:string[][],index:number)=>{
      const h=heightOf(cells),bold=index<0;
      page.drawRectangle({x:m.left,y:y-h+7,width:contentWidth,height:h,
        color:bold?primaryColor:index%2?rgb(.95,.97,.98):rgb(.985,.99,1)});
      let x=m.left;
      for (let j=0;j<cells.length;j++) {
        for(const [n,text] of cells[j].entries()) {
          drawTextRunLine(page,text,{x:x+cellInset,y:y-5-lineHeight*n,size,isBold:bold,
            color:bold?rgb(1,1,1):rgb(.08,.17,.25)});
        }
        x+=widths[j];
      }
      y-=h;
    };
    const body = rows.map((r, i) => {
      const cells = cellLines(r, false);
      const note = notes[i];
      const lines = note ? wrapLineToWidth(note.label + ": " + note.text, size, contentWidth-10) : [];
      const noteHeight = lines.length ? heightOf([lines]) : 0;
      // Reserve the start of a long note with its reading, not a tall empty
      // cell. Even a note larger than the page always has room to progress.
      const startHeight = heightOf(cells) + Math.min(noteHeight, 4*lineHeight + 7);
      return { cells, lines, note, startHeight, height: heightOf(cells) + noteHeight };
    });
    const nextTablePage = () => { openPage(); paint(header, -1); };
    const available = () => Math.floor((y - m.bottom - 27) / lineHeight);
    const freshHeight = pageHeight - m.top - m.bottom - headerHeight - 30;
    ensureSpace(headerHeight + Math.min(body[0].startHeight, freshHeight));
    paint(header, -1);
    for (const [i, row] of body.entries()) {
      const tail = i > 0 && i === body.length - 2 && row.height + body[i+1].height < 180;
      const required = tail ? row.height + body[i+1].height : Math.min(row.startHeight, freshHeight);
      if (y - required < m.bottom + 20) nextTablePage();
      const length = Math.max(...row.cells.map(c=>c.length));
      for (let cursor=0; cursor<length;) {
        if (available() < 1) nextTablePage();
        const limit = available();
        paint(row.cells.map(c => c.slice(cursor, cursor + limit)), i);
        cursor += limit;
      }
      for (let cursor=0; cursor<row.lines.length;) {
        let context: string[] = [];
        if (cursor || available() < 1) {
          nextTablePage();
          if (cursor) context = wrapLineToWidth(row.note!.label + (isZh ? "（续）" : " (continued)"), size, contentWidth-10);
        }
        // A very long identifier must not exhaust a continuation page.
        const prefix = context.slice(0, Math.max(0, available()-2));
        const capacity = available() - prefix.length;
        const remaining = row.lines.length - cursor;
        const n = remaining === capacity+1 && capacity > 2 ? capacity-1 : Math.min(remaining, capacity);
        paint([[...prefix, ...row.lines.slice(cursor, cursor+n)]], i);
        cursor += n;
      }
    }
    y-=6;
  };
  const drawEvidenceLink=(id:string,label:string) => {
    const url=evidenceUrl(doc,id);
    if(!url)return;
    ensureSpace(16);
    drawTextRunLine(page,label,{x:m.left,y,size:8.5,isBold:true,color:accentColor});
    addLink(page,url,m.left,y,measureTextWidth(label,8.5,true));
    y-=14;
  };
  const drawPhotoGrid=async()=>{
    const cols=doc.page_config.photo_columns;
    const gap=10, width=(contentWidth-gap*(cols-1))/cols;
    const ideal = doc.page_config.evidence_density==="detailed" ? 215 : doc.page_config.evidence_density==="compact" ? 106 : 155;
    const maxHeight = Math.min(ideal,width*.7);
    for(let i=0;i<doc.photos.length;i+=cols) {
      const row=doc.photos.slice(i,i+cols);
      const captions=row.map(photo=>wrapLineToWidth(evidenceCaption(doc,photo),8,width-10,true));
      const maxLines=Math.max(...captions.map(c=>c.length));
      if(!row.some(photo=>images.has(photo.evidence_id)) && (!doc.fact_version_id || doc.is_test_sample)) {
        for(const photo of row) {
          drawTextLines((isZh?"示例，未附客户照片":"Preview · no customer image")+" | "+
            evidenceCaption(doc,photo)+" | SHA-256 "+photo.original_sha256.slice(0,16),{size:8});
        }
        continue;
      }
      const lastRow=i+cols>=doc.photos.length;
      const reserve = lastRow && doc.sections.at(-1)?.key==="exclusions_and_signoff" ? 114 : 0;
      const available = y-m.bottom-20-maxLines*10-31-gap-reserve;
      const height = row.some(photo=>images.has(photo.evidence_id))
        ? available>=94 ? Math.min(maxHeight,available) : maxHeight
        : 48;
      const h=height+maxLines*10+31;
      if(y-h<m.bottom+20){
        openPage();
        drawTextLines(isZh?"照片证据（续）":"Photo evidence · continued",{bold:true,color:accentColor});
      }
      for (const [j,photo] of row.entries()) {
        const x=m.left+j*(width+gap),url=evidenceUrl(doc,photo.evidence_id);
        const bytes=images.get(photo.evidence_id);
        page.drawRectangle({x,y:y-h,width,height:h,color:rgb(.96,.975,.985),borderColor:rgb(.83,.88,.92),borderWidth:.5});
        if(bytes) {
          const image=await pdf.embedJpg(bytes);
          const dims=image.scaleToFit(width-8,height-8);
          page.drawImage(image,{x:x+(width-dims.width)/2,y:y-(height+dims.height)/2,...dims});
        }else{
          guard(!doc.fact_version_id || doc.is_test_sample,"REPORT_FACTS_INCOMPLETE","Missing candidate photo.",409);
          drawTextRunLine(page,isZh?"示例图位 · 非客户照片":"Preview · no customer image",
            {x:x+5,y:y-height/2,size:7,color:primaryColor});
        }
        captions[j].forEach((line,n)=>drawTextRunLine(page,line,
          {x:x+5,y:y-height-10-n*10,size:8,isBold:true,color:primaryColor}));
        drawTextRunLine(page,"SHA-256  "+photo.original_sha256.slice(0,16)+"…",{x:x+5,y:y-h+17,size:6.8,color:primaryColor});
        if(url){
          drawTextRunLine(page,photoText.link,
            {x:x+5,y:y-h+6,size:7.5,isBold:true,color:accentColor});
          addLink(page,url,x,y-h+3,width,h);
        }
      }
      y-=h+gap;
    }
  };
  // Document title banner
  drawTextLines(doc.copy.report_title, { size: 15, bold: true, color: primaryColor });
  if (doc.copy.subtitle) {
    drawTextLines(doc.copy.subtitle, { size: 9.5, color: rgb(0.35, 0.42, 0.5) });
  }
  drawTextLines(
    isZh
      ? `报告编号：${doc.report_code} ｜ 订单号：${doc.order_public_no} ｜ 语言：${doc.locale} ｜ 模板：${doc.template_semantic_version}`
      : `Report: ${doc.report_code} | Order: ${doc.order_public_no} | Locale: ${doc.locale} | Template: ${doc.template_semantic_version}`,
    { size: 9, bold: true, color: accentColor },
  );
  drawTextLines(
    isZh
      ? `同源文档哈希：${sourceDocumentHash} ｜ 冻结事实哈希：${doc.fact_hash}`
      : `SourceDocHash: ${sourceDocumentHash} | FactHash: ${doc.fact_hash}`,
    { size: 7.5, color: rgb(0.4, 0.45, 0.52) },
  );
  if (doc.is_test_sample) {
    drawTextLines(
      doc.sample_badge ??
        (isZh ? "[公开测试样例] 仅供格式与服务示例参考，非真实客户委托" : "[PUBLIC TEST SAMPLE] Demonstration Only - Non-Commercial Fixture"),
      { size: 8.5, bold: true, color: accentColor },
    );
  }
  if (doc.verification_path && doc.page_config.show_qr_verification) {
    const verifyUrl = `${appOrigin()}${doc.verification_path}`;
    const qrMatrix = encodeQrMatrix(verifyUrl);
    if (qrMatrix) {
      const boxPt = 44;
      ensureSpace(boxPt + 10);
      const cellPt = boxPt / (qrMatrix.length + 4);
      const qrTopY = y;
      page.drawRectangle({
        x: m.left,
        y: qrTopY - boxPt,
        width: boxPt,
        height: boxPt,
        color: rgb(1, 1, 1),
        borderColor: rgb(0.8, 0.85, 0.9),
        borderWidth: 0.5,
      });
      for (let r = 0; r < qrMatrix.length; r++) {
        for (let c = 0; c < qrMatrix[r].length; c++) {
          if (qrMatrix[r][c]) {
            page.drawRectangle({
              x: m.left + (c + 2) * cellPt,
              y: qrTopY - (r + 3) * cellPt,
              width: cellPt,
              height: cellPt,
              color: rgb(0.06, 0.09, 0.16),
            });
          }
        }
      }
      drawTextRunLine(
        page,
        isZh ? `官方扫码/网址验真 (${doc.report_code}):` : `Official Verification QR & URL (${doc.report_code}):`,
        { x: m.left + boxPt + 10, y: qrTopY - 14, size: 8, isBold: true, color: primaryColor },
      );
      drawTextRunLine(page, verifyUrl, {
        x: m.left + boxPt + 10,
        y: qrTopY - 26,
        size: 7.5,
        isBold: false,
        color: accentColor,
      });
      addLink(page, verifyUrl, m.left, qrTopY-boxPt+3, contentWidth, boxPt);
      y = qrTopY - boxPt - 12;
    } else {
      drawTextLines(isZh ? `官方验真网址：${verifyUrl}` : `Official Verify URL: ${verifyUrl}`, {
        size: 7.5,
        color: accentColor,
      });
    }
  }
  y -= 6;

  // Reserve the visible contents before paginating. Resolve links, page
  // numbers and the PDF outline from the actual post-break heading positions.
  const entries = doc.sections.map((s, i) => ({
    title: `${String(i + 1).padStart(2, "0")}  ${s.title}`,
    ref: pdf.context.nextRef(),
  }));
  const contents: { page: PDFPage; x: number; top: number; bottom: number }[] = [];
  const headings: { page: PDFPage; pageNo: number; top: number }[] = [];
  const colWidth = (contentWidth - 12) / 2;
  const tocLines = entries.map(e => wrapLineToWidth(e.title, 8.2, colWidth - 26));
  const rowHeights = Array.from({ length: Math.ceil(entries.length / 2) }, (_, n) =>
    Math.max(tocLines[2*n].length, tocLines[2*n+1]?.length ?? 0) * 11 + 3);
  const tocTitle = isZh ? "目录" : "Contents";
  const drawContents = () => {
    ensureSpace(16 + (rowHeights[0] ?? 0));
    const start = { page, top: y+12 };
    drawTextLines(tocTitle, { size: 9, bold: true, color: primaryColor });
    for (const [n, height] of rowHeights.entries()) {
      ensureSpace(height);
      for (let col = 0; col < 2; col++) {
        const lines = tocLines[n*2 + col];
        if (!lines) continue;
        const x = m.left + col * (colWidth + 12);
        lines.forEach((line, j) => drawTextRunLine(page, line, { x, y: y-j*11, size: 8.2, color: accentColor }));
        contents.push({ page, x, top: y+8, bottom: y+9-height });
      }
      y -= height;
    }
    y -= 6;
    return start;
  };
  const destination = (target: { page: PDFPage; top: number }) =>
    pdf.context.obj([target.page.ref, PDFName.of("XYZ"), null, target.top, null]);
  const internalLink = (source: PDFPage, rect: number[], target: { page: PDFPage; top: number }) => {
    const link = pdf.context.obj({ Type: "Annot", Subtype: "Link", Rect: rect, Border: [0,0,0], Dest: destination(target) });
    source.node.addAnnot(pdf.context.register(link));
  };
  // Long custom section names must not displace first-page findings.
  let deferredContents: { page: PDFPage; y: number } | undefined;
  if (entries.length) {
    const required = rowHeights.reduce((sum,h) => sum+h, 20);
    if (required <= 128 && y-required > m.bottom+240) drawContents();
    else {
      ensureSpace(16);
      deferredContents = { page, y };
      drawTextLines(tocTitle, { size: 9, bold: true, color: accentColor });
    }
  }

  for (const [index,sec] of doc.sections.entries()) {
    const heading=wrapLineToWidth(sec.title,11,contentWidth-30,true);
    // Keep a small final gallery/video group with the limitations. Do not
    // leave a near-empty signoff sheet or shrink full-size evidence to fit.
    const signoff = 54+doc.copy.not_inspected_items.length*13;
    const videoLines = doc.videos.reduce((n,v)=>n+(v.clip?78:42),0);
    const shortGallery = doc.photos.length <= doc.page_config.photo_columns;
    const galleryHeight = (images.size ? 249 : 101)+(photoText.note ? 30 : 0);
    const tail = doc.videos.length ? videoLines+24 : 0;
    const reserve = sec.key==="photo_evidence" ? galleryHeight+
      (shortGallery && images.size && galleryHeight+tail+signoff<pageHeight-m.top-m.bottom-52 ? tail+signoff : 0) :
      sec.key==="exclusions_and_signoff" ? signoff-20 :
      sec.key==="video_links" ? Math.min(videoLines+signoff,190) :
      doc.diagrams?.length && sec.key === diagramSection(doc) ? 223 : 55;
    ensureSpace(reserve+heading.length*14);
    headings.push({ page, pageNo: pages.length, top: y+14 });
    page.drawRectangle({x:m.left, y:y-4, width:3, height:14,color:accentColor});
    drawTextRunLine(page, String(index+1).padStart(2,"0"),{x:m.left+7,y,size:10,isBold:true,color:accentColor});
    for(const line of heading){
      drawTextRunLine(page,line,{x:m.left+26, y,size:11,isBold:true,color:accentColor});
      y-=15;
    }

    if (doc.diagrams?.length && sec.key === diagramSection(doc)) {
      for (const [i, diagram] of doc.diagrams.entries()) {
        const bitmap = images.get("diagram:" + i);
        const readings = images.diagramLegends[i];
        guard(bitmap && readings?.length, "REPORT_FACTS_INCOMPLETE", "Missing measurement illustration.", 409);
        const image = await pdf.embedPng(bitmap);
        const dims = image.scaleToFit(contentWidth * .42, 155);
        const x = m.left + contentWidth * .45;
        const width = contentWidth * .55, size = 9, lineH = 12;
        const heading = wrapLineToWidth(diagram.caption, size, width, true);
        const rows = readings.flatMap(({label, entries}) => {
          const key = wrapLineToWidth(label, size, width, true);
          return entries.map(entry => ({key, text:wrapLineToWidth(entry, size, width)}));
        });
        // Repeat both the view and point heading on continuation pages.
        // Keep the item, reading, unit and decision together.
        let index = 0;
        while (index < rows.length) {
          const firstHeight = (heading.length + rows[index].key.length + rows[index].text.length) * lineH + 4;
          ensureSpace(Math.max(dims.height, firstHeight) + 12);
          page.drawImage(image, { x:m.left, y:y-dims.height, ...dims });
          let cursor = y - 9;
          const drawLines = (lines:string[], bold:boolean) => {
            for (const line of lines) {
              drawTextRunLine(page, line, {x, y:cursor, size, color:bold ? accentColor : primaryColor, isBold:bold});
              cursor -= lineH;
            }
          };
          drawLines(heading, true);
          const first = index;
          for (; index < rows.length; index++) {
            const {key, text} = rows[index];
            const showKey = index === first || key !== rows[index-1].key;
            const height = lineH * (text.length + (showKey ? key.length : 0));
            if (cursor - height < m.bottom + 23) {
              guard(index > first, "REPORT_FACTS_INCOMPLETE", "Measurement entry exceeds the printable area.", 409);
              break;
            }
            if (showKey) drawLines(key, true);
            drawLines(text, false);
            cursor -= 4;
          }
          y = Math.min(y - dims.height, cursor) - 12;
          if (index < rows.length) openPage();
        }
      }
      if (images.reviewNotice) drawTextLines(images.reviewNotice,{size:9,bold:true,color:primaryColor});
    }
    if (sec.key === "identification") {
      drawTextLines(
        isZh
          ? `品类：${doc.category_slug} ｜ 服务编码：${doc.offer_sku_code} ｜ 事实版本：v${doc.fact_version}`
          : `Category: ${doc.category_slug} | Offer: ${doc.offer_sku_code} | Fact v${doc.fact_version}`,
      );
      drawTextLines(
        isZh ? `模板配置哈希：${doc.template_config_hash}` : `Template Config Hash: ${doc.template_config_hash}`,
      );
    } else if (sec.key === "summary") {
      const summary = inspectionSummary(doc);
      drawTextLines(doc.copy.scope_notice);
      drawTextLines(summary.coverage, { bold: true });
      for (const line of summary.findings) drawTextLines(line, { bold: true, color: primaryColor });
      if (!doc.flags.has_tolerances) {
        drawTextLines(doc.copy.no_tolerance_notice, { color: primaryColor });
      }
      if (summary.variants) drawTextLines(summary.variants);
      if (summary.assignments.length) {
        ensureSpace(64);
        drawTextLines(summary.assignmentNote, { size: 8.5 });
        drawTable(summary.headers, [23, 42, 35], summary.assignments);
      }
    } else if (sec.key === "scope_and_uninspected") {
      drawTextLines(doc.copy.uninspected_notice);
      drawTextLines(
        isZh
          ? `在库未检编号：${doc.sampling.uninspected_item_codes.join("、") || "—"}`
          : `Uninspected Codes: ${doc.sampling.uninspected_item_codes.join(", ") || "—"}`,
      );
    } else if (sec.key === "benchmark_reference") {
      for (const b of doc.benchmarks) {
        drawTextLines(
          isZh
            ? `确认样 ${b.benchmark_code} v${b.version} ｜ 封签：${b.seal_code ?? "—"} ｜ 状态：${b.state} ｜ 规格哈希：${b.spec_hash.slice(0, 16)}`
            : `Benchmark ${b.benchmark_code} v${b.version} | Seal: ${b.seal_code ?? "—"} | State: ${b.state} | SpecHash: ${b.spec_hash.slice(0, 16)}`,
        );
        const snapLine=benchmarkSnapshotText(doc,b.measurement_snapshot);
        if (snapLine) {
          drawTextLines(
            isZh ? `基准测量快照：${snapLine}` : `Baseline Measurement Snapshot: ${snapLine}`,
            { size: 8.2 },
          );
        }
      }
      for (const ev of doc.benchmark_callout_events) {
        drawTextLines(
          isZh
            ? `封存/调用记录：${ev.event_type}（${ev.seal_code_before ?? "—"} → ${ev.seal_code_after ?? "—"}）${ev.note ? ` · ${ev.note}` : ""}`
            : `Custody Event: ${ev.event_type} (${ev.seal_code_before ?? "—"} -> ${ev.seal_code_after ?? "—"})${ev.note ? ` | ${ev.note}` : ""}`,
          { size: 8.2 },
        );
      }
      if ((doc.benchmark_deltas ?? []).length > 0) {
        drawTable(isZh?["确认样编号","来货样品","测量项","基准","实测","差值"]:["Benchmark","Sample","Metric","Baseline","Actual","Delta"],
          [18,16,18,13,12,23],(doc.benchmark_deltas??[]).map(d=>[d.benchmark_code,d.item_code,d.metric_key,d.baseline_display,d.actual_display,d.delta_display]));
      }
    } else if (sec.key === "item_measurements") {
      const headers=isZh?["样品","测点","实测值","单位","目标 / 公差","偏差"]:["Sample","Point","Actual","Unit","Target / tolerance","Deviation"];
      const ratios=[19,22,14,9,23,13];
      // Only borrow unused Actual space when it keeps a whole point name
      // together. Preserve the header, every reading and the original type size.
      const part=contentWidth/100, pointWidth=ratios[1]*part-2*cellInset;
      const measurements = doc.measurements;
      const widestReading=measurements.reduce((w,r)=>Math.max(w,measureTextWidth(r.actual_display,tableTextSize)),
        measureTextWidth(headers[2],tableTextSize,true));
      const spare=ratios[2]*part-2*cellInset-widestReading-0.5;
      const shift=measurements.reduce((best,r)=>{
        const extra=measureTextWidth(r.point_key,tableTextSize)-pointWidth;
        return extra>0 && extra+0.5<=spare ? Math.max(best,extra+0.5) : best;
      },0)/part;
      ratios[1]+=shift;
      ratios[2]-=shift;
      drawTable(headers,ratios,measurements.map(r => [r.sample_code, r.point_key,
          r.actual_display, r.unit, r.spec_display, r.deviation_display]),
        measurements.map(r => measurementNote(r, isZh)));
    } else if (sec.key === "comparison_matrix") {
      if (images.memberReviewNotice) drawTextLines(images.memberReviewNotice,{size:9,bold:true,color:primaryColor});
      if (doc.diagrams?.length && doc.comparison_members?.length) {
        drawTable(isZh ? ["样品码","供应商","品名","SKU","颜色","尺码"] : ["Sample","Supplier","Product","SKU","Color","Size"],
          [21,19,21,15,13,11],doc.comparison_members.map(m=>[m.item_code,m.supplier_alias ?? "—",
            m.product_name ?? "—",m.sku_code ?? "—",m.color_label ?? "—",m.size_label ?? "—"]));
      } else if ((doc.comparison_members ?? []).length > 0) {
        for (const m of doc.comparison_members ?? []) {
          drawTextLines(
            `${m.item_code} | ${m.supplier_alias ?? "—"} | ${m.product_name ?? "—"} | ${m.sku_code ?? "—"} | ${m.color_label ?? "—"} | ${m.size_label ?? "—"}`,
            { size: 8.0 },
          );
        }
      }
      if (doc.comparison_size_variance_note) {
        drawTextLines(doc.comparison_size_variance_note, { size: 8.2 });
      }
      if (doc.comparison_spreads.length > 0) {
        drawTable(isZh?["测量项","逐件数据","已测/总数","最小值","最大值","极差"]:["Metric","Members","Recorded","Min","Max","Max - min"],
          [21,31,13,10,10,15],doc.comparison_spreads.map(s=>[s.item_key,
            Object.entries(s.values_by_member??{}).map(([key,value])=>`${key}: ${value??"—"}`).join(" · ")||"—",
            s.sample_count_recorded+"/"+s.expected_member_count,s.min_display,s.max_display,s.diff_display]));
      }
      if ((doc.comparison_side_by_side ?? []).length > 0) {
        for (const ev of doc.comparison_side_by_side ?? []) {
          drawTextLines(
            `[${ev.severity}] ${ev.check_key ? `${ev.check_key} | ` : ""}${ev.diff_summary} (${ev.member_count})`,
            { size: 8.0 },
          );
        }
      }
    } else if (sec.key === "tolerance_summary") {
      drawTextLines(
        isZh
          ? `客户公差符合率：${doc.tolerance_stats.pass_rate_display ?? "—"}（符合：${doc.tolerance_stats.within_count}，超差：${doc.tolerance_stats.out_of_tolerance_count}）`
          : `Tolerance Rate: ${doc.tolerance_stats.pass_rate_display ?? "—"} (Within: ${doc.tolerance_stats.within_count}, Out: ${doc.tolerance_stats.out_of_tolerance_count})`,
        { bold: true },
      );
    } else if (sec.key === "visual_workmanship") {
      for (const line of visualResults(doc)) drawTextLines(line);
      drawTextLines(defectSummary(doc));
    } else if (sec.key === "defects_d01") {
      drawTable(isZh?["缺陷编号","标题","等级","数量","客观描述"]:["Defect","Title","Severity","Qty","Observation"],
        [15,21,13,8,43],doc.defects.map(d=>[d.defect_no,d.title,d.severity,String(d.quantity),defectDescription(d)]));
    } else if (sec.key === "packaging_check") {
      for (const p of doc.packaging_items) {
        drawTextLines(`${p.sample_code} | ${p.point_key}: ${p.actual_display}`);
      }
      if (doc.packaging_items.length === 0) {
        drawTextLines(
          isZh
            ? "本报告无已记录的包装核查结果。"
            : "No packaging check results are recorded in this report.",
        );
      }
    } else if (sec.key === "purchased_visual_observations" || sec.key === "approved_instruction_checks") {
      for (const row of doc.visual_observations ?? []) {
        if (Boolean(row.additional_check)!==(sec.key==="approved_instruction_checks")) continue;
        ensureSpace(80);
        drawTextLines(`${row.sample_code} | ${row.title}`, { bold: true });
        for (const line of [row.observation, row.method, row.limit, ...row.context]) drawTextLines(line, { size: 8.2 });
        for (const photo of row.photos) {
          drawEvidenceLink(photo.evidence_id,photoText.link);
          drawTextLines(`${photoText.digest} ${photo.original_sha256}`, { size: 8 });
        }
      }
    } else if (sec.key === "commercial_photos") {
      for (const photo of doc.commercial_photos ?? []) {
        ensureSpace(46);
        drawTextLines(`${photo.item_code} | ${photo.title}`, { bold:true });
        if (photo.detail) drawTextLines(customerDirection(isZh,photo.detail), { size:8.2 });
        drawEvidenceLink(photo.evidence_id,photoText.link);
        drawTextLines(`${photoText.digest} ${photo.original_sha256}`, { size:8 });
      }
    } else if (sec.key === "photo_evidence") {
      if (photoText.note) drawTextLines(photoText.note,{size:8.2});
      await drawPhotoGrid();
    } else if (sec.key === "video_links") {
      for (const v of doc.videos) {
        ensureSpace(v.clip ? 78 : 42);
        drawTextLines(
          (isZh?"视频 ":"VIDEO ")+evidenceCaption(doc,v)+" · SHA-256 "+v.original_sha256.slice(0,16),
        );
        drawEvidenceLink(v.evidence_id,isZh?"登录查看视频":"Sign in to view video");
        if (v.clip) {
          drawTextLines(videoScope(isZh,v.clip), {size:8.5, bold:true});
          drawTextLines(customerDirection(isZh,v.clip.demonstration), {size:8.2});
        }
      }
    } else if (sec.key === "exclusions_and_signoff") {
      for (const ex of doc.copy.not_inspected_items) {
        drawTextLines(`- ${ex}`, { size: 8.2 });
      }
      drawTextLines(`${doc.copy.signoff_label} | ${doc.template_semantic_version}`, { size: 8.5, bold: true });
    }
    y -= 6;
  }

  if (deferredContents) {
    const start = drawContents();
    const source = deferredContents;
    internalLink(source.page, [m.left, source.y-3, m.left+measureTextWidth(tocTitle,9,true), source.y+10], start);
  }
  if (entries.length) {
    const root = pdf.context.nextRef();
    pdf.context.assign(root, pdf.context.obj({
      Type: "Outlines", Count: entries.length, First: entries[0].ref, Last: entries[entries.length-1].ref,
    }));
    pdf.catalog.set(PDFName.of("Outlines"), root);
    for (const [i, entry] of entries.entries()) {
      const heading = headings[i];
      const box = contents[i];
      const label = String(heading.pageNo);
      drawTextRunLine(box.page, label, { x: box.x + colWidth - measureTextWidth(label,8,true), y: box.top-8,
        size: 8, isBold: true, color: primaryColor });
      internalLink(box.page, [box.x, box.bottom, box.x+colWidth, box.top], heading);
      pdf.context.assign(entry.ref, pdf.context.obj({
        Title: PDFHexString.fromText(entry.title), Parent: root, Dest: destination(heading),
        ...(i ? { Prev: entries[i-1].ref } : {}),
        ...(i+1 < entries.length ? { Next: entries[i+1].ref } : {}),
      }));
    }
  }

  // Stamp running footer with localized Page X of Y on every page
  const totalPages = pages.length;
  const ftr = isZh ? doc.page_config.footer_text_zh : doc.page_config.footer_text_en;
  for (let i = 0; i < totalPages; i++) {
    const p = pages[i];
    p.drawLine({
      start: { x: m.left, y: m.bottom + 8 },
      end: { x: pageWidth - m.right, y: m.bottom + 8 },
      thickness: 0.5,
      color: rgb(0.75, 0.8, 0.86),
    });
    const footerLines = wrapLineToWidth(ftr, 7.5, contentWidth - 90, false);
    drawTextRunLine(p, footerLines[0] ?? "", {
      x: m.left,
      y: m.bottom - 4,
      size: 7.5,
      isBold: false,
      color: rgb(0.4, 0.45, 0.52),
    });
    const pageLabel = isZh ? `第 ${i + 1} 页 / 共 ${totalPages} 页` : `Page ${i + 1} of ${totalPages}`;
    // Keep the entire label in one text operator for accessibility/extraction.
    const labelFont = cjkBold;
    const labelW = labelFont.widthOfTextAtSize(pageLabel, 7.5);
    p.drawText(pageLabel, {font:labelFont, x:pageWidth-m.right-labelW, y:m.bottom-4,
      size:7.5, color:primaryColor});
  }

  const fallbackImages = new Map<string, Awaited<ReturnType<typeof pdf.embedPng>>>();
  for (const {page: target, ch, x, y, size, bold, color} of missing) {
    const ink = [color.red, color.green, color.blue].map(c => Math.round(255*c).toString(16).padStart(2,"0")).join("");
    const key = ch + ":" + bold + ink;
    let image = fallbackImages.get(key);
    if (!image) {
      guard(fallbackImages.size < 512, "REPORT_FACTS_INCOMPLETE", "This document requires a broader installed font set.", 409);
      const text = `<span foreground="#${ink}">${escapeHtml(ch)}</span>`;
      const bitmap = await sharp({text:{text, font:bold ? "sans bold 64" : "sans 64", rgba:true}}).png().toBuffer();
      image = await pdf.embedPng(bitmap);
      fallbackImages.set(key,image);
    }
    const dims = image.scaleToFit(size*.95,size*.95);
    target.drawImage(image, { x:x+(size-dims.width)/2,y:y+size*.35-dims.height/2,...dims });
  }

  const rawBytes = await pdf.save();
  const bytes = Buffer.from(rawBytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256, byte_length: bytes.length, page_count: totalPages };
}

export async function resolveTemplateSnapshotForVariant(
  db: DB,
  templateVersionRef: string | null | undefined,
  reportKind: string,
  categoryScope: string,
): Promise<TemplateRenderSnapshot> {
  // 1. Try exact semantic_version match first (supports historical/pinned template versions)
  if (templateVersionRef) {
    const exact = (await db.query<{
      version_id: string;
      template_code: string;
      template_kind: ReportTemplateKind;
      version_no: number;
      semantic_version: string;
      config_hash: string;
      page_config: PageConfig;
      sections_config: SectionConfig[];
      copy_bundle: CopyBundle;
    }>(
      `select v.id as version_id, t.template_code, t.template_kind, v.version_no, v.semantic_version,
              v.config_hash, v.page_config, v.sections_config, v.copy_bundle
       from report_template_versions v
       join report_templates t on t.id = v.template_id
       where v.semantic_version = $1 and v.status in ('published', 'superseded')
       limit 1`,
      [templateVersionRef],
    )).rows[0];
    if (exact) return exact;
  }

  // 2. Fallback to active published template for the report kind
  const kind: ReportTemplateKind =
    reportKind === "sample_comparison" || reportKind === "golden_sample_matching"
      ? reportKind
      : "product_inspection";
  const resolved = await resolvePublishedReportTemplate(db, kind, categoryScope);
  guard(
    Boolean(resolved),
    "REPORT_TEMPLATE_NOT_PUBLISHED",
    `No published report template found for kind '${kind}'. Seed or publish a template version first.`,
    409,
  );
  return {
    version_id: resolved!.version_id,
    template_code: resolved!.template_code,
    template_kind: resolved!.template_kind,
    version_no: resolved!.version_no,
    semantic_version: resolved!.semantic_version,
    config_hash: resolved!.config_hash,
    page_config: resolved!.page_config,
    sections_config: resolved!.sections_config,
    copy_bundle: resolved!.copy_bundle,
  };
}

export async function resolveRenderWriteStorage(db: Pick<DB, "query">): Promise<{
  provider: ObjectStorageProvider | null;
  instance: StorageInstanceRow | null;
}> {
  const configured = await resolveConfiguredWriteProvider(db, {
    visibilityScope: "private_evidence",
    purpose: "report_render_candidate",
  });
  if (configured) return { provider: configured.provider, instance: configured.instance };
  const runtime = getRuntimeObjectStorageProvider();
  if (runtime) return { provider: runtime, instance: null };
  assertProductionStorageAllowed(false);
  return { provider: null, instance: null };
}

export async function computeExpectedSourceDocumentHashForVariant(
  db: DB,
  variantId: string,
  templateVersionId?: string | null,
): Promise<{
  source_document_hash: string;
  template_version_id: string;
  fact_version_id: string;
  fact_hash: string;
  translation_snapshot_hash: string;
}> {
  const row = await one<{
    id: string;
    business_report_id: string;
    fact_version_id: string;
    locale: ReportLocale;
    render_template_version: string;
    translation_snapshot: Array<Record<string, unknown>>;
    translation_snapshot_hash: string;
    fact_version: number;
    fact_hash: string;
    facts: Record<string, unknown>;
    report_kind: string;
  }>(
    db,
    `SELECT v.id, v.business_report_id, v.fact_version_id, v.locale,
            v.render_template_version, v.translation_snapshot, v.translation_snapshot_hash,
            fv.fact_version, fv.fact_hash, fv.facts, br.report_kind
     FROM report_language_variants v
     JOIN report_fact_versions fv ON fv.id = v.fact_version_id
     JOIN report_business_reports br ON br.id = v.business_report_id
     WHERE v.id = $1`,
    [variantId],
  );

  let template: TemplateRenderSnapshot | null = null;
  if (templateVersionId) {
    template =
      (
        await db.query<TemplateRenderSnapshot>(
          `SELECT v.id as version_id, t.template_code, t.template_kind, v.version_no, v.semantic_version,
                  v.config_hash, v.page_config, v.sections_config, v.copy_bundle
           FROM report_template_versions v
           JOIN report_templates t ON t.id = v.template_id
           WHERE v.id = $1
           LIMIT 1`,
          [templateVersionId],
        )
      ).rows[0] ?? null;
  }
  if (!template) {
    const scope = (row.facts.scope && typeof row.facts.scope === "object"
      ? row.facts.scope
      : {}) as Record<string, unknown>;
    template = await resolveTemplateSnapshotForVariant(
      db,
      row.render_template_version,
      row.report_kind,
      String(scope.category_slug ?? "all"),
    );
  }

  const { source_document_hash } = buildCanonicalRenderDocument({
    template,
    locale: row.locale,
    facts: row.facts,
    factVersionId: row.fact_version_id,
    factVersion: row.fact_version,
    factHash: row.fact_hash,
    translationSnapshot: row.translation_snapshot,
  });

  return {
    source_document_hash,
    template_version_id: template.version_id,
    fact_version_id: row.fact_version_id,
    fact_hash: row.fact_hash,
    translation_snapshot_hash: row.translation_snapshot_hash,
  };
}

function variantKindForArtifact(artifactKind: ReportArtifactKind): "report_pdf" | "export" {
  return artifactKind === "pdf" ? "report_pdf" : "export";
}

export async function executeReportRenderJobIsolated(
  jobId: string | null,
  opts?: { workerId?: string; actor?: Actor; simulateFailureStage?: "build_document" | "render" | "upload" | "verify" },
) {
  const workerId = opts?.workerId ?? "worker:report-render-pool";
  const { defaultLeaseSeconds, maxConcurrency, maxAttempts } = QUEUE_EXECUTION_POOLS.report_render;

  // Phase 1 (short TX): validate RBAC/warehouse scope, lock & claim job, load immutable inputs, release locks immediately.
  const prep = await transaction(async (db) => {
    type RenderJob = {
      id: string;
      variant_id: string;
      input_template_version: string;
      status: string;
    };
    if (jobId === null) {
      await lock(db, "pool-claim:report_render");
      if (await isGlobalMaintenancePaused(db)) return null;
      const active = await one<{ count: number }>(db,
        `select count(*)::int as count from report_render_jobs
         where status = 'claimed' and lease_expires_at > clock_timestamp()`,
      );
      if (active.count >= maxConcurrency) return null;
    }
    const job = jobId === null
      ? (await db.query<RenderJob>(
        `select id, variant_id, input_template_version, status from report_render_jobs
         where (status = 'queued' or (status = 'claimed' and lease_expires_at <= clock_timestamp()))
           and attempt_no <= $1
         order by created_at, id limit 1 for update skip locked`, [maxAttempts],
      )).rows[0]
      : await one<RenderJob>(db,
        `select id, variant_id, input_template_version, status from report_render_jobs where id = $1 for update`, [jobId],
      );
    if (!job) return null;

    guard(
      job.status !== "failed",
      "REPORT_RENDER_JOB_TERMINAL",
      "Failed render jobs are terminal; enqueue a new render attempt to retry.",
      409,
    );

    const variant = await one<{
      id: string;
      business_report_id: string;
      fact_version_id: string;
      org_id: string;
      locale: ReportLocale;
      artifact_kind: ReportArtifactKind;
      render_template_version: string;
      translation_snapshot: Array<Record<string, unknown>>;
      requested_by: string;
      published_at: string | null;
      render_status: string;
    }>(
      db,
      `select * from report_language_variants where id = $1 for update`,
      [job.variant_id],
    );

    const { businessReport: br, warehouseId } = await resolveBusinessReportScope(db, variant.business_report_id);
    if (opts?.actor) {
      await requireStaffPermission(db, opts.actor, "report.render_execute");
      await assertWarehouseAccess(db, opts.actor, warehouseId);
    }

    if (job.status === "succeeded" || job.status === "cancelled") {
      return { action: "skip" as const, status: job.status, job, variant };
    }

    guard(!await isGlobalMaintenancePaused(db), "WORKER_MAINTENANCE_PAUSED", "Report rendering is paused during maintenance.", 409);
    const { token } = await claimReportRenderLease(db, job.id, workerId, defaultLeaseSeconds);
    if (variant.render_status === "superseded" || Boolean(variant.published_at)) {
      const cancelled = await one<Record<string, unknown>>(
        db,
        `update report_render_jobs
         set status = 'cancelled', completed_at = now(), updated_at = now()
         where id = $1 returning *`,
        [job.id],
      );
      return { action: "skip" as const, status: "cancelled", job: cancelled, variant };
    }

    await db.query(
      `update report_language_variants set render_status = 'rendering', updated_at = now()
       where id = $1 and render_status <> 'rendering'`,
      [variant.id],
    );

    const factRow = await one<{
      id: string;
      fact_version: number;
      fact_hash: string;
      facts: Record<string, unknown>;
    }>(
      db,
      `select id, fact_version, fact_hash, facts from report_fact_versions where id = $1`,
      [variant.fact_version_id],
    );

    const scope = (factRow.facts.scope && typeof factRow.facts.scope === "object"
      ? factRow.facts.scope
      : {}) as Record<string, unknown>;
    const template = await resolveTemplateSnapshotForVariant(
      db,
      job.input_template_version || variant.render_template_version,
      br.report_kind,
      String(scope.category_slug ?? "all"),
    );

    const writeStorage = await resolveRenderWriteStorage(db);

    return {
      action: "execute" as const,
      token,
      job,
      variant,
      factRow,
      template,
      writeStorage,
    };
  });

  if (!prep) return null;
  if (prep.action === "skip") {
    return { skipped: true, status: prep.status, job: prep.job };
  }

  // Phase 2 (outside DB TX): build canonical document, render HTML/PDF, verify bytes, upload to object storage.
  let currentStage: "build_document" | "render" | "upload" | "verify" = "build_document";
  const storageObjectId = uuid();
  const ext = prep.variant.artifact_kind === "pdf" ? "pdf" : "html";
  const mime = prep.variant.artifact_kind === "pdf" ? "application/pdf" : "text/html";
  const objectKey = `reports/${prep.variant.org_id}/${prep.variant.id}/${prep.variant.artifact_kind}/${storageObjectId}.${ext}`;
  let uploadedExternalKey: string | null = null;
  const externalProvider = prep.writeStorage.provider;
  const stopHeartbeat = startWorkerLeaseHeartbeat(defaultLeaseSeconds,
    () => renewReportRenderLease(prep.job.id, prep.token, defaultLeaseSeconds));

  try {
    if (opts?.simulateFailureStage === "build_document") {
      throw new Error("Simulated build_document failure");
    }
    const { document, source_document_hash } = buildCanonicalRenderDocument({
      template: prep.template,
      locale: prep.variant.locale,
      facts: prep.factRow.facts,
      factVersionId: prep.factRow.id,
      factVersion: prep.factRow.fact_version,
      factHash: prep.factRow.fact_hash,
      translationSnapshot: prep.variant.translation_snapshot,
    });

    currentStage = "render";
    if (opts?.simulateFailureStage === "render") {
      throw new Error("Simulated render engine failure");
    }
    let bytes: Buffer;
    let sha256: string;
    let pageCount: number;
    const images = await prepareReportIllustrations(document,prep.factRow.facts);
    if (prep.variant.artifact_kind === "pdf") {
      const pdfRes = await renderReportPdf(document, source_document_hash,images);
      bytes = pdfRes.bytes;
      sha256 = pdfRes.sha256;
      pageCount = pdfRes.page_count;
    } else {
      const htmlRes = renderReportHtml(document, source_document_hash,images);
      bytes = htmlRes.buffer;
      sha256 = htmlRes.sha256;
      pageCount = htmlRes.page_count;
    }

    currentStage = "verify";
    if (opts?.simulateFailureStage === "verify") {
      throw new Error("Simulated artifact verification failure");
    }
    guard(bytes.length > 0, "RENDER_EMPTY_OUTPUT", "Rendered artifact is empty.", 500);
    if (prep.variant.artifact_kind === "pdf") {
      guard(
        bytes.subarray(0, 5).toString("ascii") === "%PDF-",
        "RENDER_INVALID_PDF",
        "PDF output missing %PDF- header.",
        500,
      );
    }

    currentStage = "upload";
    if (opts?.simulateFailureStage === "upload") {
      throw new Error("Simulated object storage upload failure");
    }

    let objectVersionId: string | null = null;
    if (externalProvider) {
      guard(await hasCurrentReportRenderLease(prep.job.id, prep.token), "STALE_QUEUE_LEASE", "The render lease expired before upload.", 409);
      const putRes = await externalProvider.putObject(objectKey, new Uint8Array(bytes), mime);
      uploadedExternalKey = objectKey;
      objectVersionId = putRes.versionId;
      const head = await externalProvider.headObject(objectKey);
      guard(
        head.exists && head.sizeBytes === bytes.length,
        "RENDER_STORAGE_VERIFY_FAILED",
        "Uploaded report object failed verification in object storage.",
        502,
      );
    }

    // Phase 3 (short TX): record storage_objects (+ local_private fallback if unconfigured in test/dev), artifact, job & variant completion.
    const committed = await transaction(async (db) => {
      guard(await hasCurrentReportRenderLease(prep.job.id, prep.token, db), "STALE_QUEUE_LEASE", "The render lease expired before completion.", 409);
      const lockedVar = await one<{ id: string; render_status: string; published_at: string | null }>(
        db,
        `select id, render_status, published_at from report_language_variants where id = $1 for update`,
        [prep.variant.id],
      );
      if (lockedVar.render_status === "superseded" || Boolean(lockedVar.published_at)) {
        const cancelled = await one<Record<string, unknown>>(
          db,
          `update report_render_jobs
           set status = 'cancelled', completed_at = now(), updated_at = now()
           where id = $1 returning *`,
          [prep.job.id],
        );
        return { skipped: true as const, status: "cancelled" as const, job: cancelled };
      }

      if (!externalProvider) {
        await db.query(`insert into private_files(key, data, mime) values ($1, $2, $3)`, [objectKey, bytes, mime]);
      }

      const ownerUserId = opts?.actor?.id ?? prep.variant.requested_by;
      await db.query(
        `insert into storage_objects(
          id, storage_provider_key, bucket, object_key, object_version_id, org_id, owner_user_id,
          purpose, visibility, declared_mime, detected_mime, size_bytes,
          expected_sha256, verified_sha256, status, is_immutable, variant_kind,
          created_by, verified_at, storage_instance_id
        ) values (
          $1, $2, $3, $4, $5, $6, $7,
          'report_render_candidate', 'private', $8, $8, $9,
          $10, $10, 'ready', true, $11,
          $7, now(), $12
        )`,
        [
          storageObjectId,
          externalProvider ? externalProvider.providerKey : "local_private",
          externalProvider ? externalProvider.bucket : "qcw-reports",
          objectKey,
          objectVersionId,
          prep.variant.org_id,
          ownerUserId,
          mime,
          bytes.length,
          sha256,
          variantKindForArtifact(prep.variant.artifact_kind),
          prep.writeStorage.instance?.id ?? null,
        ],
      );

      const artifact = await one<Record<string, unknown>>(
        db,
        `insert into report_render_artifacts(
          id, org_id, business_report_id, fact_version_id, variant_id, render_job_id,
          template_version_id, locale, artifact_kind, source_document_hash, output_sha256,
          storage_object_id, byte_length, page_count,
          conditional_sections_included, conditional_sections_omitted, render_warnings, renderer_version
        ) values (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
        ) returning *`,
        [
          uuid(),
          prep.variant.org_id,
          prep.variant.business_report_id,
          prep.variant.fact_version_id,
          prep.variant.id,
          prep.job.id,
          prep.template.version_id,
          prep.variant.locale,
          prep.variant.artifact_kind,
          source_document_hash,
          sha256,
          storageObjectId,
          bytes.length,
          pageCount,
          document.conditional_sections_included,
          document.conditional_sections_omitted,
          JSON.stringify(document.warnings),
          artifactRendererVersion(document),
        ],
      );

      const completedJob = await one<Record<string, unknown>>(
        db,
        `update report_render_jobs
         set status = 'succeeded', completed_at = now(), updated_at = now()
         where id = $1 returning *`,
        [prep.job.id],
      );

      const updatedVariant = await one<Record<string, unknown>>(
        db,
        `update report_language_variants
         set render_status = 'rendered',
             candidate_storage_object_id = $2,
             candidate_sha256 = $3,
             page_count = $4,
             rendered_at = now(),
             qa_status = 'pending_qa',
             updated_at = now()
         where id = $1 returning *`,
        [prep.variant.id, storageObjectId, sha256, pageCount],
      );

      if (opts?.actor) {
        await audit(db, opts.actor, "execute_report_render_job", "report_render_jobs", prep.job.id, {
          variant_id: prep.variant.id,
          artifact_id: artifact.id,
          source_document_hash,
          output_sha256: sha256,
          page_count: pageCount,
          storage_provider: externalProvider ? externalProvider.providerKey : "local_private",
        });
      }

      return {
        skipped: false as const,
        status: "succeeded" as const,
        job: completedJob,
        variant: updatedVariant,
        artifact,
        source_document_hash,
        output_sha256: sha256,
        page_count: pageCount,
      };
    });

    if (committed.skipped && uploadedExternalKey && externalProvider) {
      await externalProvider.deleteObject(uploadedExternalKey).catch(() => undefined);
    }
    return committed;
  } catch (err) {
    if (uploadedExternalKey && externalProvider) {
      await externalProvider.deleteObject(uploadedExternalKey).catch(() => undefined);
    }
    const errCode =
      err instanceof Error && "code" in err ? String((err as { code?: unknown }).code) : "RENDER_EXECUTION_FAILED";
    const errMsg = (err instanceof Error ? err.message : "Report render failed").slice(0, 800);

    const failedResult = await transaction(async (db) => {
      if (!await hasCurrentReportRenderLease(prep.job.id, prep.token, db)) {
        if (opts?.actor) guard(false, "STALE_QUEUE_LEASE", "The render lease expired or was reclaimed.", 409);
        return { skipped: true as const, status: "lease_lost" as const, job: prep.job, variant: null };
      }

      const failedJob = await one<Record<string, unknown>>(
        db,
        `update report_render_jobs
         set status = 'failed', failure_stage = $2, error_code = $3, error_message = $4,
             completed_at = now(), updated_at = now()
         where id = $1 returning *`,
        [prep.job.id, currentStage, errCode, errMsg],
      );

      const lockedVar = await one<{ id: string; render_status: string; published_at: string | null }>(
        db,
        `select id, render_status, published_at from report_language_variants where id = $1 for update`,
        [prep.variant.id],
      );
      let failedVariant: Record<string, unknown> = lockedVar;
      if (lockedVar.render_status !== "superseded" && !lockedVar.published_at) {
        failedVariant = await one<Record<string, unknown>>(
          db,
          `update report_language_variants
           set render_status = 'render_failed', updated_at = now()
           where id = $1 returning *`,
          [prep.variant.id],
        );
      }

      return {
        skipped: false as const,
        status: "failed" as const,
        failure_stage: currentStage,
        error_code: errCode,
        error_message: errMsg,
        job: failedJob,
        variant: failedVariant,
      };
    });

    return failedResult;
  } finally {
    await stopHeartbeat();
  }
}

export async function previewReportTemplateVersion(
  actor: Actor,
  versionId: string,
  rawInput: unknown,
) {
  const input = previewTemplateSchema.parse(rawInput ?? {});

  const prep = await transaction(async (db) => {
    await requireStaffPermission(db, actor, "report.templates_read");
    const row = await one<{
      version_id: string;
      template_code: string;
      template_kind: ReportTemplateKind;
      version_no: number;
      semantic_version: string;
      config_hash: string;
      page_config: PageConfig;
      sections_config: SectionConfig[];
      copy_bundle: CopyBundle;
    }>(
      db,
      `select v.id as version_id, t.template_code, t.template_kind, v.version_no, v.semantic_version,
              v.config_hash, v.page_config, v.sections_config, v.copy_bundle
       from report_template_versions v
       join report_templates t on t.id = v.template_id
       where v.id = $1`,
      [versionId],
    );

    if (input.fact_version_id) {
      await requireStaffPermission(db, actor, "report.facts_read");
      const fv = await one<{
        id: string;
        business_report_id: string;
        fact_version: number;
        fact_hash: string;
        facts: Record<string, unknown>;
      }>(
        db,
        `select id, business_report_id, fact_version, fact_hash, facts from report_fact_versions where id = $1`,
        [input.fact_version_id],
      );
      const { warehouseId } = await resolveBusinessReportScope(db, fv.business_report_id);
      await assertWarehouseAccess(db, actor, warehouseId);
      return {
        row,
        facts: fv.facts,
        factVersion: fv.fact_version,
        factHash: fv.fact_hash,
        factVersionId: fv.id,
      };
    }

    const built = buildPreviewFactsForScenario(input.scenario, row.template_kind);
    return {
      row,
      facts: built.facts,
      factVersion: built.fact_version,
      factHash: built.fact_hash,
      factVersionId: null,
    };
  });

  const { document, source_document_hash } = buildCanonicalRenderDocument({
    template: prep.row,
    locale: input.locale,
    facts: prep.facts,
    factVersionId: prep.factVersionId,
    factVersion: prep.factVersion,
    factHash: prep.factHash,
  });

  const images = await prepareReportIllustrations(document,prep.facts);
  if (input.artifact_kind === "pdf") {
    const pdfRes = await renderReportPdf(document, source_document_hash,images);
    return {
      locale: input.locale,
      artifact_kind: "pdf" as const,
      source_document_hash,
      output_sha256: pdfRes.sha256,
      byte_length: pdfRes.byte_length,
      page_count: pdfRes.page_count,
      conditional_sections_included: document.conditional_sections_included,
      conditional_sections_omitted: document.conditional_sections_omitted,
      warnings: document.warnings,
      pdf_base64: pdfRes.bytes.toString("base64"),
    };
  }

  const htmlRes = renderReportHtml(document, source_document_hash,images);
  return {
    locale: input.locale,
    artifact_kind: "online_document" as const,
    source_document_hash,
    output_sha256: htmlRes.sha256,
    byte_length: htmlRes.byte_length,
    page_count: htmlRes.page_count,
    conditional_sections_included: document.conditional_sections_included,
    conditional_sections_omitted: document.conditional_sections_omitted,
    warnings: document.warnings,
    html: htmlRes.html,
  };
}

export async function listReportRenderArtifacts(
  db: DB,
  actor: Actor,
  filters?: { variant_id?: string | null; business_report_id?: string | null },
) {
  await requireStaffPermission(db, actor, "report.facts_read");

  if (filters?.variant_id) {
    const vRow = (
      await db.query<{ business_report_id: string }>(
        `select business_report_id from report_language_variants where id = $1`,
        [filters.variant_id],
      )
    ).rows[0];
    if (vRow) {
      const { warehouseId } = await resolveBusinessReportScope(db, vRow.business_report_id);
      await assertWarehouseAccess(db, actor, warehouseId);
    }
  }
  if (filters?.business_report_id) {
    const { warehouseId } = await resolveBusinessReportScope(db, filters.business_report_id);
    await assertWarehouseAccess(db, actor, warehouseId);
  }

  const scopedWarehouses = await resolveScopedWarehouses(db, actor);
  if (scopedWarehouses !== null && scopedWarehouses.length === 0) {
    return { artifacts: [] };
  }

  const { rows } = await db.query<Record<string, unknown>>(
    `select a.*, tv.semantic_version as template_semantic_version, t.template_code
     from report_render_artifacts a
     join report_template_versions tv on tv.id = a.template_version_id
     join report_templates t on t.id = tv.template_id
     join report_fact_versions fv on fv.id = a.fact_version_id
     where ($1::uuid is null or a.variant_id = $1)
       and ($2::uuid is null or a.business_report_id = $2)
       and (
         $3::text[] is null
         or (fv.facts->'scope'->>'warehouse_id') = any($3::text[])
       )
     order by a.created_at desc
     limit 100`,
    [filters?.variant_id ?? null, filters?.business_report_id ?? null, scopedWarehouses],
  );
  return { artifacts: rows };
}

export interface StorageObjectReadPlan {
  storage_object_id: string;
  storage_provider_key: string;
  object_key: string;
  declared_mime: string;
  expected_sha256: string;
  localBytes: Buffer | null;
  provider: ObjectStorageProvider | null;
}

export async function prepareStorageObjectReadPlan(
  db: DB,
  storageObjectId: string,
): Promise<StorageObjectReadPlan> {
  const so = await one<{
    id: string;
    storage_provider_key: string;
    storage_instance_id: string | null;
    object_key: string;
    declared_mime: string;
    verified_sha256: string | null;
    expected_sha256: string | null;
  }>(
    db,
    `select id, storage_provider_key, storage_instance_id, object_key, declared_mime,
            verified_sha256, expected_sha256
     from storage_objects where id = $1`,
    [storageObjectId],
  );
  const expectedSha = so.verified_sha256 ?? so.expected_sha256 ?? "";
  if (so.storage_provider_key === "local_private") {
    const pf = (
      await db.query<{ data: Buffer }>(`select data from private_files where key = $1`, [so.object_key])
    ).rows[0];
    guard(
      Boolean(pf),
      "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
      `Local report object '${so.object_key}' is missing from private storage.`,
      502,
    );
    return {
      storage_object_id: so.id,
      storage_provider_key: so.storage_provider_key,
      object_key: so.object_key,
      declared_mime: so.declared_mime,
      expected_sha256: expectedSha,
      localBytes: pf.data,
      provider: null,
    };
  }

  const { provider } = await resolveObjectStorageProviderForRead(db, {
    storage_instance_id: so.storage_instance_id,
    storage_provider_key: so.storage_provider_key,
  });
  guard(Boolean(provider), "OBJECT_STORAGE_UNAVAILABLE", "Object storage read provider unavailable.", 503);
  return {
    storage_object_id: so.id,
    storage_provider_key: so.storage_provider_key,
    object_key: so.object_key,
    declared_mime: so.declared_mime,
    expected_sha256: expectedSha,
    localBytes: null,
    provider,
  };
}

export async function fetchAndVerifyStorageObjectBytesOutOfTx(
  plan: StorageObjectReadPlan,
  opts?: { expectedSha256?: string; artifactKind?: ReportArtifactKind },
): Promise<{ data: Buffer; sha256: string; byte_length: number }> {
  let data: Buffer;
  if (plan.localBytes) {
    data = plan.localBytes;
  } else {
    guard(plan.provider, "OBJECT_STORAGE_UNAVAILABLE", "Object storage read provider unavailable.", 503);
    const streamRes = await plan.provider.getObjectStream(plan.object_key);
    const reader = streamRes.body.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    data = Buffer.concat(chunks);
  }
  guard(
    data.length > 0,
    "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
    `Stored report object '${plan.object_key}' is empty.`,
    502,
  );
  if (opts?.artifactKind === "pdf") {
    guard(
      data.subarray(0, 5).toString("ascii") === "%PDF-",
      "REPORT_PUBLISH_STORAGE_VERIFY_FAILED",
      `Stored PDF object '${plan.object_key}' failed %PDF- signature check.`,
      502,
    );
  }
  const verifiedSha = createHash("sha256").update(data).digest("hex");
  const expected = opts?.expectedSha256 ?? plan.expected_sha256;
  guard(
    Boolean(expected) && verifiedSha === expected,
    "ARTIFACT_INTEGRITY_MISMATCH",
    "Stored report artifact digest does not match recorded SHA-256.",
    502,
  );
  return { data, sha256: verifiedSha, byte_length: data.length };
}

export async function readReportRenderArtifactContent(actor: Actor, artifactId: string) {
  const meta = await transaction(async (db) => {
    await requireStaffPermission(db, actor, "report.facts_read");
    const row = await one<{
      id: string;
      business_report_id: string | null;
      variant_id: string | null;
      artifact_kind: ReportArtifactKind;
      output_sha256: string;
      storage_object_id: string;
      declared_mime: string;
    }>(
      db,
      `select a.id, a.business_report_id, a.variant_id, a.artifact_kind, a.output_sha256,
              a.storage_object_id, so.declared_mime
       from report_render_artifacts a
       join storage_objects so on so.id = a.storage_object_id
       where a.id = $1`,
      [artifactId],
    );

    let brId = row.business_report_id;
    if (!brId && row.variant_id) {
      const vRow = (
        await db.query<{ business_report_id: string }>(
          `select business_report_id from report_language_variants where id = $1`,
          [row.variant_id],
        )
      ).rows[0];
      brId = vRow?.business_report_id ?? null;
    }
    if (brId) {
      const { warehouseId } = await resolveBusinessReportScope(db, brId);
      await assertWarehouseAccess(db, actor, warehouseId);
    }

    const plan = await prepareStorageObjectReadPlan(db, row.storage_object_id);
    return { row, plan };
  });

  const verified = await fetchAndVerifyStorageObjectBytesOutOfTx(meta.plan, {
    expectedSha256: meta.row.output_sha256,
    artifactKind: meta.row.artifact_kind,
  });
  if (meta.row.variant_id) {
    await pool.query(`insert into report_review_artifact_reads(render_artifact_id,reviewer_id,output_sha256)
      values($1,$2,$3) on conflict do nothing`,[meta.row.id,actor.id,verified.sha256]);
  }
  return {
    id: meta.row.id,
    artifact_kind: meta.row.artifact_kind,
    mime: meta.row.declared_mime,
    sha256: verified.sha256,
    data: verified.data,
  };
}
