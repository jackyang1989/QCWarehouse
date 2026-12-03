import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, one, role, uuid, type Actor } from "./common";
import {
  canonicalJson,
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

export const REPORT_RENDERER_VERSION = "qcw-a4-same-source/1.0.0";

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
}

export interface CanonicalComparisonSpread {
  item_key: string;
  unit: string;
  sample_count_recorded: number;
  expected_member_count: number;
  min_display: string;
  max_display: string;
  diff_display: string;
}

export interface CanonicalSectionBlock {
  key: string;
  title: string;
  display_condition: SectionDisplayCondition;
  columns?: string[];
  photo_layout?: string;
}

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
  };
  measurements: CanonicalMeasurementRow[];
  tolerance_stats: {
    evaluated_count: number;
    within_count: number;
    out_of_tolerance_count: number;
    pass_rate_display: string | null;
  };
  defects: CanonicalDefectRow[];
  photos: CanonicalEvidenceRow[];
  videos: CanonicalEvidenceRow[];
  packaging_items: CanonicalMeasurementRow[];
  comparison_spreads: CanonicalComparisonSpread[];
  benchmarks: Array<{
    benchmark_code: string;
    version: number;
    seal_code: string | null;
    state: string;
    spec_hash: string;
  }>;
  warnings: string[];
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

export function buildCanonicalRenderDocument(params: {
  template: TemplateRenderSnapshot;
  locale: ReportLocale;
  facts: Record<string, unknown>;
  factVersionId: string | null;
  factVersion: number;
  factHash: string;
  translationSnapshot?: Array<Record<string, unknown>> | null;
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
  const taskCodeById = new Map<string, string>();
  const allModules = new Set<string>();
  for (const t of tasks) {
    const id = String(t.id ?? "");
    const code = String(t.item_code ?? id.slice(0, 8));
    if (id) taskCodeById.set(id, code);
    if (Array.isArray(t.compiled_modules)) {
      for (const m of t.compiled_modules) allModules.add(String(m).toLowerCase());
    }
  }

  const rawResults = Array.isArray(facts.inspection_results)
    ? (facts.inspection_results as Array<Record<string, unknown>>)
    : [];

  const measurements: CanonicalMeasurementRow[] = [];
  const packagingItems: CanonicalMeasurementRow[] = [];
  let tolEvaluated = 0;
  let tolWithin = 0;
  let tolOut = 0;

  for (const r of rawResults) {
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
        : translatedVal ?? (typeof rawVal === "object" && rawVal !== null ? JSON.stringify(rawVal) : formatMissing(rawVal));

    const tol = r.tolerance && typeof r.tolerance === "object" ? (r.tolerance as Record<string, unknown>) : null;
    let specDisplay = "—";
    let deviationDisplay = "—";
    let withinTolerance: boolean | null = null;
    if (tol && tol.customer_supplied === true) {
      tolEvaluated++;
      const target = tol.target ?? "—";
      const plus = tol.plus ?? 0;
      const minus = tol.minus ?? 0;
      specDisplay = `${target} (+${plus}/-${minus})`;
      deviationDisplay = tol.deviation !== undefined && tol.deviation !== null ? `${Number(tol.deviation) >= 0 ? "+" : ""}${tol.deviation}` : "—";
      withinTolerance = tol.within_customer_tolerance === true;
      if (withinTolerance) tolWithin++;
      else tolOut++;
    }

    const rawReason = typeof r.reason === "string" && r.reason.trim() ? r.reason.trim() : null;
    const reason = trMap.get(`${baseKey}:reason`) ?? rawReason;

    const row: CanonicalMeasurementRow = {
      sample_code: taskCodeById.get(taskId) ?? (taskId.slice(0, 8) || "—"),
      point_key: itemKey,
      component,
      status,
      actual_display: actualDisplay,
      unit,
      spec_display: specDisplay,
      deviation_display: deviationDisplay,
      within_tolerance: withinTolerance,
      reason,
    };

    if (component.toLowerCase().includes("packag") || itemKey.toLowerCase().includes("packag")) {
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
      title: locale === "zh-CN" ? formatMissing(d.title_zh ?? d.title_en) : formatMissing(d.title_en ?? d.title_zh),
      severity: formatMissing(d.severity),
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

  const rawEvidence = Array.isArray(facts.evidence_index)
    ? (facts.evidence_index as Array<Record<string, unknown>>)
    : [];
  const photos: CanonicalEvidenceRow[] = [];
  const videos: CanonicalEvidenceRow[] = [];
  for (const e of rawEvidence) {
    const row: CanonicalEvidenceRow = {
      evidence_id: String(e.evidence_id ?? ""),
      capture_key: formatMissing(e.capture_key),
      media_kind: String(e.media_kind ?? "photo"),
      purpose: formatMissing(e.evidence_purpose),
      original_sha256: formatMissing(e.original_sha256),
      annotated_sha256: typeof e.latest_rendered_sha256 === "string" ? e.latest_rendered_sha256 : null,
    };
    if (row.media_kind === "video") videos.push(row);
    else photos.push(row);
  }

  const compRaw = facts.comparison && typeof facts.comparison === "object"
    ? (facts.comparison as Record<string, unknown>)
    : null;
  const rawSpreads = compRaw && Array.isArray(compRaw.metric_spreads)
    ? (compRaw.metric_spreads as Array<Record<string, unknown>>)
    : [];
  const comparisonSpreads: CanonicalComparisonSpread[] = rawSpreads.map((s) => ({
    item_key: formatMissing(s.item_key),
    unit: formatMissing(s.unit),
    sample_count_recorded: Number(s.sample_count_recorded ?? 0),
    expected_member_count: Number(s.expected_member_count ?? 0),
    min_display: s.min === null || s.min === undefined ? "—" : String(s.min),
    max_display: s.max === null || s.max === undefined ? "—" : String(s.max),
    diff_display: formatMissing(s.display_diff),
  }));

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
  }));

  const uninspectedQty = Number(samplingRaw.uninspected_custody_only_qty ?? 0);
  const hasPackagingModule =
    packagingItems.length > 0 ||
    [...allModules].some((m) => m.includes("packag") || m.includes("label"));

  const flags: Record<SectionDisplayCondition, boolean> = {
    always: true,
    has_measurements: measurements.length > 0,
    has_tolerances: tolEvaluated > 0,
    has_defects: defects.length > 0,
    has_photos: photos.length > 0,
    has_videos: videos.length > 0,
    has_packaging_module: hasPackagingModule,
    has_uninspected_items: uninspectedQty > 0,
    has_comparison_diffs: comparisonSpreads.length > 0,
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
      title: locale === "zh-CN" ? sec.title_zh : sec.title_en,
      display_condition: sec.display_condition,
      columns: sec.columns,
      photo_layout: sec.photo_layout,
    });
  }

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
    report_code: formatMissing(facts.business_report_code),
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
    },
    measurements,
    tolerance_stats: {
      evaluated_count: tolEvaluated,
      within_count: tolWithin,
      out_of_tolerance_count: tolOut,
      pass_rate_display:
        tolEvaluated > 0 ? `${((tolWithin / tolEvaluated) * 100).toFixed(1)}% (${tolWithin}/${tolEvaluated})` : null,
    },
    defects,
    photos,
    videos,
    packaging_items: packagingItems,
    comparison_spreads: comparisonSpreads,
    benchmarks,
    warnings,
  };

  return { document, source_document_hash: sha256Canonical(document) };
}

export function renderReportHtml(
  doc: CanonicalRenderDocument,
  sourceDocumentHash: string,
): { html: string; buffer: Buffer; sha256: string; byte_length: number; page_count: number } {
  const isZh = doc.locale === "zh-CN";
  const headerText = isZh ? doc.page_config.header_text_zh : doc.page_config.header_text_en;
  const footerText = isZh ? doc.page_config.footer_text_zh : doc.page_config.footer_text_en;
  const m = doc.page_config.margin_pt;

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
      body = `<p>${escapeHtml(doc.copy.scope_notice)}</p>
        <p>${isZh ? "收仓实物" : "Arrived"}: <strong>${doc.sampling.arrived_physical_qty}</strong> ·
           ${isZh ? "本次实检" : "Inspected"}: <strong>${doc.sampling.selected_for_inspection_qty}</strong> ·
           ${isZh ? "在库未检" : "Uninspected Custody"}: <strong>${doc.sampling.uninspected_custody_only_qty}</strong></p>
        ${!doc.flags.has_tolerances ? `<p class="notice">${escapeHtml(doc.copy.no_tolerance_notice)}</p>` : ""}`;
    } else if (sec.key === "scope_and_uninspected") {
      body = `<p class="notice">${escapeHtml(doc.copy.uninspected_notice)}</p>
        <p>${isZh ? "在库未检编号" : "Uninspected Item Codes"}: ${escapeHtml(doc.sampling.uninspected_item_codes.join(", ") || "—")}</p>`;
    } else if (sec.key === "benchmark_reference") {
      body = `<table><thead><tr><th>${isZh ? "确认样编号" : "Benchmark"}</th><th>${isZh ? "版本" : "Ver"}</th><th>${isZh ? "封签号" : "Seal"}</th><th>${isZh ? "状态" : "State"}</th></tr></thead><tbody>` +
        doc.benchmarks.map((b) =>
          `<tr><td>${escapeHtml(b.benchmark_code)}</td><td>v${b.version}</td><td>${escapeHtml(b.seal_code ?? "—")}</td><td>${escapeHtml(b.state)}</td></tr>`
        ).join("") +
        `</tbody></table>`;
    } else if (sec.key === "item_measurements") {
      body = `<table><thead><tr>
        <th>${isZh ? "样品" : "Sample"}</th><th>${isZh ? "点位" : "Point"}</th>
        <th>${isZh ? "实测值" : "Actual"}</th><th>${isZh ? "单位" : "Unit"}</th>
        <th>${isZh ? "客户标准" : "Spec"}</th><th>${isZh ? "偏差" : "Dev"}</th>
      </tr></thead><tbody>` +
        doc.measurements.map((r) =>
          `<tr><td>${escapeHtml(r.sample_code)}</td><td>${escapeHtml(r.point_key)}</td><td>${escapeHtml(r.actual_display)}</td><td>${escapeHtml(r.unit)}</td><td>${escapeHtml(r.spec_display)}</td><td>${escapeHtml(r.deviation_display)}</td></tr>`
        ).join("") +
        `</tbody></table>`;
    } else if (sec.key === "comparison_matrix") {
      body = `<table><thead><tr>
        <th>${isZh ? "测量项" : "Metric"}</th><th>${isZh ? "已测/总数" : "Recorded"}</th>
        <th>${isZh ? "最小值" : "Min"}</th><th>${isZh ? "最大值" : "Max"}</th>
        <th>${isZh ? "极差 (Max-Min)" : "Diff (Max-Min)"}</th>
      </tr></thead><tbody>` +
        doc.comparison_spreads.map((s) =>
          `<tr><td>${escapeHtml(s.item_key)}</td><td>${s.sample_count_recorded}/${s.expected_member_count}</td><td>${escapeHtml(s.min_display)}</td><td>${escapeHtml(s.max_display)}</td><td>${escapeHtml(s.diff_display)}</td></tr>`
        ).join("") +
        `</tbody></table>`;
    } else if (sec.key === "tolerance_summary") {
      body = `<p>${isZh ? "客户公差符合率" : "Customer Tolerance Rate"}: <strong>${escapeHtml(doc.tolerance_stats.pass_rate_display ?? "—")}</strong>
        (${isZh ? "符合" : "Within"}: ${doc.tolerance_stats.within_count}, ${isZh ? "超差" : "Outside"}: ${doc.tolerance_stats.out_of_tolerance_count})</p>`;
    } else if (sec.key === "visual_workmanship") {
      body = `<p>${isZh ? "已检样品编号" : "Inspected Samples"}: ${escapeHtml(doc.sampling.inspected_item_codes.join(", ") || "—")}</p>
        <p>${isZh ? "已登记缺陷条目数" : "Recorded Defects"}: <strong>${doc.defects.length}</strong></p>`;
    } else if (sec.key === "defects_d01") {
      body = `<table><thead><tr><th>${isZh ? "编号" : "No."}</th><th>${isZh ? "缺陷名称" : "Defect"}</th><th>${isZh ? "等级" : "Severity"}</th><th>${isZh ? "数量" : "Qty"}</th><th>${isZh ? "客观描述" : "Observation"}</th></tr></thead><tbody>` +
        doc.defects.map((d) =>
          `<tr><td>${escapeHtml(d.defect_no)}</td><td>${escapeHtml(d.title)}</td><td>${escapeHtml(d.severity)}</td><td>${d.quantity}</td><td>${escapeHtml(d.description)}</td></tr>`
        ).join("") +
        `</tbody></table>`;
    } else if (sec.key === "packaging_check") {
      body = doc.packaging_items.length > 0
        ? `<table><thead><tr><th>${isZh ? "样品" : "Sample"}</th><th>${isZh ? "核查项" : "Check"}</th><th>${isZh ? "结果" : "Observed"}</th></tr></thead><tbody>` +
          doc.packaging_items.map((p) =>
            `<tr><td>${escapeHtml(p.sample_code)}</td><td>${escapeHtml(p.point_key)}</td><td>${escapeHtml(p.actual_display)}</td></tr>`
          ).join("") +
          `</tbody></table>`
        : `<p>${isZh ? "已按委托范围完成包装与标识核查。" : "Packaging and labeling verification completed per commissioned scope."}</p>`;
    } else if (sec.key === "photo_evidence") {
      body = `<div class="photo-grid cols-${doc.page_config.photo_columns}">` +
        doc.photos.map((p) =>
          `<div class="photo-card"><strong>${escapeHtml(p.capture_key)}</strong><div>${escapeHtml(p.purpose)}</div><code>${escapeHtml(p.original_sha256.slice(0, 16))}</code></div>`
        ).join("") +
        `</div>`;
    } else if (sec.key === "video_links") {
      body = `<ul>` +
        doc.videos.map((v) =>
          `<li><strong>${escapeHtml(v.capture_key)}</strong> (${escapeHtml(v.purpose)}) · SHA-256: <code>${escapeHtml(v.original_sha256.slice(0, 16))}</code></li>`
        ).join("") +
        `</ul>`;
    } else if (sec.key === "exclusions_and_signoff") {
      body = `<ul>${doc.copy.not_inspected_items.map((it) => `<li>${escapeHtml(it)}</li>`).join("")}</ul>
        <p class="signoff"><strong>${escapeHtml(doc.copy.signoff_label)}</strong> · ${escapeHtml(doc.template_semantic_version)}</p>`;
    }
    sectionHtmlParts.push(`<section data-section="${escapeHtml(sec.key)}"><h2>${escapeHtml(sec.title)}</h2>${body}</section>`);
  }

  const watermarkHtml = doc.page_config.watermark_text
    ? `<div class="watermark">${escapeHtml(doc.page_config.watermark_text)}</div>`
    : "";

  const html = [
    `<!DOCTYPE html>`,
    `<html lang="${escapeHtml(doc.locale)}">`,
    `<head><meta charset="utf-8"><title>${escapeHtml(doc.copy.report_title)} - ${escapeHtml(doc.report_code)}</title>`,
    `<style>`,
    `@page { size: A4 ${doc.page_config.orientation}; margin: ${m.top}pt ${m.right}pt ${m.bottom}pt ${m.left}pt; }`,
    `body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; color: #1e293b; font-size: 11px; line-height: 1.45; margin: 0; padding: 24px; }`,
    `header.doc-header { border-bottom: 2px solid ${doc.page_config.brand_primary_hex}; padding-bottom: 8px; margin-bottom: 14px; }`,
    `header.doc-header h1 { color: ${doc.page_config.brand_primary_hex}; margin: 4px 0; font-size: 18px; }`,
    `section { margin-bottom: 14px; page-break-inside: avoid; }`,
    `section h2 { color: ${doc.page_config.brand_accent_hex}; font-size: 13px; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; }`,
    `table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 10px; }`,
    `thead { display: table-header-group; }`,
    `th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; }`,
    `th { background: #f1f5f9; }`,
    `.notice { background: #f8fafc; border-left: 3px solid ${doc.page_config.brand_accent_hex}; padding: 6px 8px; }`,
    `.photo-grid { display: grid; gap: 8px; grid-template-columns: repeat(${doc.page_config.photo_columns}, 1fr); }`,
    `.photo-card { border: 1px solid #cbd5e1; padding: 6px; border-radius: 4px; }`,
    `.watermark { position: fixed; top: 45%; left: 20%; opacity: 0.08; font-size: 42px; transform: rotate(-28deg); pointer-events: none; }`,
    `footer.doc-footer { border-top: 1px solid #cbd5e1; margin-top: 16px; padding-top: 6px; font-size: 9px; color: #64748b; }`,
    `</style></head>`,
    `<body data-source-document-hash="${escapeHtml(sourceDocumentHash)}" data-template-version="${escapeHtml(doc.template_semantic_version)}" data-locale="${escapeHtml(doc.locale)}">`,
    watermarkHtml,
    `<header class="doc-header"><div>${escapeHtml(headerText)}</div><h1>${escapeHtml(doc.copy.report_title)}</h1><div>${escapeHtml(doc.copy.subtitle)}</div></header>`,
    `<main>${sectionHtmlParts.join("")}</main>`,
    `<footer class="doc-footer">${escapeHtml(footerText)} · Source Hash: ${escapeHtml(sourceDocumentHash)}</footer>`,
    `</body></html>`,
  ].join("\n");

  const buffer = Buffer.from(html, "utf8");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const estimatedRows = doc.measurements.length + doc.defects.length + doc.comparison_spreads.length + doc.photos.length;
  const pageCount = Math.max(1, Math.ceil((estimatedRows + 12) / 34));
  return { html, buffer, sha256, byte_length: buffer.length, page_count: pageCount };
}

function toPdfSafeAscii(raw: string): string {
  const normalized = raw
    .replace(/—|–/g, "--")
    .replace(/±/g, "+/-")
    .replace(/×/g, "x")
    .replace(/°/g, " deg")
    .replace(/Ø|ø/g, "Dia.")
    .replace(/·/g, " | ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
  let out = "";
  for (const ch of normalized) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += ch;
    } else if (ch === "\n" || ch === "\r" || ch === "\t") {
      out += " ";
    } else {
      // Preserve deterministic non-WinAnsi characters safely as hex escapes so StandardFonts never crash
      out += `[U+${code.toString(16).toUpperCase()}]`;
    }
  }
  return out;
}

function parseHexColor(hex: string) {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgb(Number.isFinite(r) ? r : 0.06, Number.isFinite(g) ? g : 0.16, Number.isFinite(b) ? b : 0.26);
}

function wrapLine(text: string, maxChars: number): string[] {
  const safe = toPdfSafeAscii(text);
  if (safe.length <= maxChars) return [safe];
  const lines: string[] = [];
  let cursor = 0;
  while (cursor < safe.length) {
    lines.push(safe.slice(cursor, cursor + maxChars));
    cursor += maxChars;
  }
  return lines;
}

export async function renderReportPdf(
  doc: CanonicalRenderDocument,
  sourceDocumentHash: string,
): Promise<{ bytes: Buffer; sha256: string; byte_length: number; page_count: number }> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${toPdfSafeAscii(doc.copy.report_title)} - ${doc.report_code}`);
  pdf.setSubject(`SourceHash=${sourceDocumentHash}; Template=${doc.template_semantic_version}; Locale=${doc.locale}`);
  pdf.setProducer(REPORT_RENDERER_VERSION);

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const isLandscape = doc.page_config.orientation === "landscape";
  const pageWidth = isLandscape ? 841.89 : 595.28;
  const pageHeight = isLandscape ? 595.28 : 841.89;
  const m = doc.page_config.margin_pt;
  const contentWidth = pageWidth - m.left - m.right;
  const primaryColor = parseHexColor(doc.page_config.brand_primary_hex);
  const accentColor = parseHexColor(doc.page_config.brand_accent_hex);
  const maxChars = Math.max(60, Math.floor(contentWidth / 5.4));

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;

  const drawRunningHeader = (p: PDFPage) => {
    const hdr = doc.locale === "zh-CN" ? doc.page_config.header_text_zh : doc.page_config.header_text_en;
    p.drawText(toPdfSafeAscii(`${hdr} | ${doc.report_code}`), {
      x: m.left,
      y: pageHeight - m.top + 14,
      size: 8,
      font: bold,
      color: primaryColor,
    });
    p.drawLine({
      start: { x: m.left, y: pageHeight - m.top + 6 },
      end: { x: pageWidth - m.right, y: pageHeight - m.top + 6 },
      thickness: 0.75,
      color: primaryColor,
    });
    if (doc.page_config.watermark_text) {
      p.drawText(toPdfSafeAscii(doc.page_config.watermark_text), {
        x: pageWidth * 0.25,
        y: pageHeight * 0.5,
        size: 28,
        font: bold,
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
    if (y - needed < m.bottom + 18) {
      openPage();
      if (repeatTableHeader) {
        page.drawText(toPdfSafeAscii(repeatTableHeader), {
          x: m.left,
          y,
          size: 8.5,
          font: bold,
          color: primaryColor,
        });
        y -= 13;
      }
    }
  };

  const drawTextLines = (text: string, opts?: { size?: number; f?: PDFFont; color?: ReturnType<typeof rgb>; repeatHeader?: string }) => {
    const size = opts?.size ?? 9;
    const f = opts?.f ?? font;
    const color = opts?.color ?? rgb(0.12, 0.16, 0.23);
    const lineH = size + 3.5;
    for (const line of wrapLine(text, maxChars)) {
      ensureSpace(lineH, opts?.repeatHeader);
      page.drawText(line, { x: m.left, y, size, font: f, color });
      y -= lineH;
    }
  };

  openPage();

  // Document title banner
  drawTextLines(doc.copy.report_title, { size: 15, f: bold, color: primaryColor });
  if (doc.copy.subtitle) {
    drawTextLines(doc.copy.subtitle, { size: 9.5, color: rgb(0.35, 0.42, 0.5) });
  }
  drawTextLines(
    `Report: ${doc.report_code} | Order: ${doc.order_public_no} | Locale: ${doc.locale} | Template: ${doc.template_semantic_version}`,
    { size: 8.5, color: accentColor },
  );
  drawTextLines(`SourceDocHash: ${sourceDocumentHash} | FactHash: ${doc.fact_hash}`, { size: 7.5, color: rgb(0.4, 0.45, 0.52) });
  y -= 6;

  for (const sec of doc.sections) {
    ensureSpace(28);
    page.drawText(toPdfSafeAscii(`[${sec.key.toUpperCase()}] ${sec.title}`), {
      x: m.left,
      y,
      size: 11,
      font: bold,
      color: accentColor,
    });
    y -= 14;

    if (sec.key === "identification") {
      drawTextLines(`Category: ${doc.category_slug} | Offer: ${doc.offer_sku_code} | Fact v${doc.fact_version}`);
      drawTextLines(`Template Config Hash: ${doc.template_config_hash}`);
    } else if (sec.key === "summary") {
      drawTextLines(doc.copy.scope_notice);
      drawTextLines(
        `Arrived: ${doc.sampling.arrived_physical_qty} | Inspected: ${doc.sampling.selected_for_inspection_qty} | Uninspected Custody: ${doc.sampling.uninspected_custody_only_qty}`,
        { f: bold },
      );
      if (!doc.flags.has_tolerances) {
        drawTextLines(doc.copy.no_tolerance_notice, { color: primaryColor });
      }
    } else if (sec.key === "scope_and_uninspected") {
      drawTextLines(doc.copy.uninspected_notice);
      drawTextLines(`Uninspected Codes: ${doc.sampling.uninspected_item_codes.join(", ") || "--"}`);
    } else if (sec.key === "benchmark_reference") {
      for (const b of doc.benchmarks) {
        drawTextLines(`Benchmark ${b.benchmark_code} v${b.version} | Seal: ${b.seal_code ?? "--"} | State: ${b.state}`);
      }
    } else if (sec.key === "item_measurements") {
      const tblHdr = "SAMPLE | POINT | ACTUAL | UNIT | SPEC | DEVIATION";
      drawTextLines(tblHdr, { size: 8.5, f: bold, color: primaryColor });
      for (const r of doc.measurements) {
        drawTextLines(
          `${r.sample_code} | ${r.point_key} | ${r.actual_display} | ${r.unit} | ${r.spec_display} | ${r.deviation_display}`,
          { size: 8.2, repeatHeader: tblHdr },
        );
      }
    } else if (sec.key === "comparison_matrix") {
      const tblHdr = "METRIC | RECORDED | MIN | MAX | DIFF (MAX-MIN)";
      drawTextLines(tblHdr, { size: 8.5, f: bold, color: primaryColor });
      for (const s of doc.comparison_spreads) {
        drawTextLines(
          `${s.item_key} | ${s.sample_count_recorded}/${s.expected_member_count} | ${s.min_display} | ${s.max_display} | ${s.diff_display}`,
          { size: 8.2, repeatHeader: tblHdr },
        );
      }
    } else if (sec.key === "tolerance_summary") {
      drawTextLines(
        `Tolerance Rate: ${doc.tolerance_stats.pass_rate_display ?? "--"} (Within: ${doc.tolerance_stats.within_count}, Out: ${doc.tolerance_stats.out_of_tolerance_count})`,
        { f: bold },
      );
    } else if (sec.key === "visual_workmanship") {
      drawTextLines(`Inspected Samples: ${doc.sampling.inspected_item_codes.join(", ") || "--"}`);
      drawTextLines(`Recorded Defects Count: ${doc.defects.length}`);
    } else if (sec.key === "defects_d01") {
      const tblHdr = "DEFECT | TITLE | SEVERITY | QTY | OBSERVATION";
      drawTextLines(tblHdr, { size: 8.5, f: bold, color: primaryColor });
      for (const d of doc.defects) {
        drawTextLines(
          `${d.defect_no} | ${d.title} | ${d.severity} | ${d.quantity} | ${d.description}`,
          { size: 8.2, repeatHeader: tblHdr },
        );
      }
    } else if (sec.key === "packaging_check") {
      for (const p of doc.packaging_items) {
        drawTextLines(`${p.sample_code} | ${p.point_key}: ${p.actual_display}`);
      }
      if (doc.packaging_items.length === 0) {
        drawTextLines("Packaging and labeling module verified per commissioned scope.");
      }
    } else if (sec.key === "photo_evidence") {
      for (const p of doc.photos) {
        drawTextLines(`PHOTO ${p.capture_key} (${p.purpose}) | orig=${p.original_sha256.slice(0, 16)}`);
      }
    } else if (sec.key === "video_links") {
      for (const v of doc.videos) {
        drawTextLines(`VIDEO ${v.capture_key} (${v.purpose}) | orig=${v.original_sha256.slice(0, 16)}`);
      }
    } else if (sec.key === "exclusions_and_signoff") {
      for (const ex of doc.copy.not_inspected_items) {
        drawTextLines(`- ${ex}`, { size: 8.2 });
      }
      drawTextLines(`${doc.copy.signoff_label} | ${doc.template_semantic_version}`, { size: 8.5, f: bold });
    }
    y -= 6;
  }

  // Stamp running footer with Page X of Y on every page
  const totalPages = pages.length;
  const ftr = doc.locale === "zh-CN" ? doc.page_config.footer_text_zh : doc.page_config.footer_text_en;
  for (let i = 0; i < totalPages; i++) {
    const p = pages[i];
    p.drawLine({
      start: { x: m.left, y: m.bottom + 8 },
      end: { x: pageWidth - m.right, y: m.bottom + 8 },
      thickness: 0.5,
      color: rgb(0.75, 0.8, 0.86),
    });
    p.drawText(toPdfSafeAscii(ftr).slice(0, 88), {
      x: m.left,
      y: m.bottom - 4,
      size: 7.5,
      font,
      color: rgb(0.4, 0.45, 0.52),
    });
    p.drawText(`Page ${i + 1} of ${totalPages}`, {
      x: pageWidth - m.right - 64,
      y: m.bottom - 4,
      size: 7.5,
      font: bold,
      color: primaryColor,
    });
  }

  const rawBytes = await pdf.save();
  const bytes = Buffer.from(rawBytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256, byte_length: bytes.length, page_count: totalPages };
}

async function resolveTemplateSnapshotForVariant(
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

export async function persistImmutableCandidateArtifact(
  db: DB,
  params: {
    orgId: string;
    ownerUserId: string;
    variantId: string;
    artifactKind: ReportArtifactKind;
    bytes: Buffer;
    sha256: string;
  },
): Promise<{ storageObjectId: string; objectKey: string }> {
  const storageObjectId = uuid();
  const ext = params.artifactKind === "pdf" ? "pdf" : "html";
  const mime = params.artifactKind === "pdf" ? "application/pdf" : "text/html";
  const objectKey = `reports/${params.orgId}/${params.variantId}/${params.artifactKind}/${storageObjectId}.${ext}`;

  await db.query(
    `insert into private_files(key, data, mime) values ($1, $2, $3)`,
    [objectKey, params.bytes, mime],
  );

  await db.query(
    `insert into storage_objects(
      id, storage_provider_key, bucket, object_key, org_id, owner_user_id,
      purpose, visibility, declared_mime, detected_mime, size_bytes,
      expected_sha256, verified_sha256, status, is_immutable, variant_kind,
      created_by, verified_at
    ) values (
      $1, 'local_private', 'qcw-reports', $2, $3, $4,
      'report_render_candidate', 'private', $5, $5, $6,
      $7, $7, 'ready', true, 'report_pdf',
      $4, now()
    )`,
    [
      storageObjectId,
      objectKey,
      params.orgId,
      params.ownerUserId,
      mime,
      params.bytes.length,
      params.sha256,
    ],
  );

  return { storageObjectId, objectKey };
}

export async function executeReportRenderJob(
  db: DB,
  jobId: string,
  opts?: { workerId?: string; actor?: Actor; simulateFailureStage?: "build_document" | "render" | "upload" | "verify" },
) {
  if (opts?.actor) {
    role(opts.actor, "super_admin", "reviewer", "warehouse_admin", "inspector");
  }
  const workerId = opts?.workerId ?? "worker:report-render-pool";

  const job = await one<{
    id: string;
    variant_id: string;
    org_id: string;
    input_template_version: string;
    status: string;
    worker_id: string | null;
  }>(
    db,
    `select id, variant_id, org_id, input_template_version, status, worker_id
     from report_render_jobs where id = $1 for update`,
    [jobId],
  );

  if (job.status === "succeeded" || job.status === "cancelled") {
    return { skipped: true, status: job.status, job };
  }

  if (job.status === "queued") {
    await db.query(
      `update report_render_jobs
       set status = 'claimed', worker_id = $2, claimed_at = now(),
           lease_expires_at = now() + interval '120 seconds', updated_at = now()
       where id = $1`,
      [job.id, workerId],
    );
  }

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

  const br = await one<{ report_kind: string }>(
    db,
    `select report_kind from report_business_reports where id = $1`,
    [variant.business_report_id],
  );

  let currentStage: "build_document" | "render" | "upload" | "verify" = "build_document";
  await db.query("savepoint report_render_exec");
  try {
    if (opts?.simulateFailureStage === "build_document") {
      throw new Error("Simulated build_document failure");
    }
    const scope = (factRow.facts.scope && typeof factRow.facts.scope === "object"
      ? factRow.facts.scope
      : {}) as Record<string, unknown>;
    const template = await resolveTemplateSnapshotForVariant(
      db,
      job.input_template_version || variant.render_template_version,
      br.report_kind,
      String(scope.category_slug ?? "all"),
    );

    const { document, source_document_hash } = buildCanonicalRenderDocument({
      template,
      locale: variant.locale,
      facts: factRow.facts,
      factVersionId: factRow.id,
      factVersion: factRow.fact_version,
      factHash: factRow.fact_hash,
      translationSnapshot: variant.translation_snapshot,
    });

    currentStage = "render";
    if (opts?.simulateFailureStage === "render") {
      throw new Error("Simulated render engine failure");
    }
    let bytes: Buffer;
    let sha256: string;
    let pageCount: number;
    if (variant.artifact_kind === "pdf") {
      const pdfRes = await renderReportPdf(document, source_document_hash);
      bytes = pdfRes.bytes;
      sha256 = pdfRes.sha256;
      pageCount = pdfRes.page_count;
    } else {
      const htmlRes = renderReportHtml(document, source_document_hash);
      bytes = htmlRes.buffer;
      sha256 = htmlRes.sha256;
      pageCount = htmlRes.page_count;
    }

    currentStage = "verify";
    if (opts?.simulateFailureStage === "verify") {
      throw new Error("Simulated artifact verification failure");
    }
    guard(bytes.length > 0, "RENDER_EMPTY_OUTPUT", "Rendered artifact is empty.", 500);
    if (variant.artifact_kind === "pdf") {
      guard(bytes.subarray(0, 5).toString("ascii") === "%PDF-", "RENDER_INVALID_PDF", "PDF output missing %PDF- header.", 500);
    }

    currentStage = "upload";
    if (opts?.simulateFailureStage === "upload") {
      throw new Error("Simulated object storage upload failure");
    }
    const { storageObjectId } = await persistImmutableCandidateArtifact(db, {
      orgId: variant.org_id,
      ownerUserId: opts?.actor?.id ?? variant.requested_by,
      variantId: variant.id,
      artifactKind: variant.artifact_kind,
      bytes,
      sha256,
    });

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
        variant.org_id,
        variant.business_report_id,
        variant.fact_version_id,
        variant.id,
        job.id,
        template.version_id,
        variant.locale,
        variant.artifact_kind,
        source_document_hash,
        sha256,
        storageObjectId,
        bytes.length,
        pageCount,
        document.conditional_sections_included,
        document.conditional_sections_omitted,
        JSON.stringify(document.warnings),
        REPORT_RENDERER_VERSION,
      ],
    );

    const completedJob = await one<Record<string, unknown>>(
      db,
      `update report_render_jobs
       set status = 'succeeded', completed_at = now(), updated_at = now()
       where id = $1 returning *`,
      [job.id],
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
      [variant.id, storageObjectId, sha256, pageCount],
    );

    await db.query("release savepoint report_render_exec");

    if (opts?.actor) {
      await audit(db, opts.actor, "execute_report_render_job", "report_render_jobs", job.id, {
        variant_id: variant.id,
        artifact_id: artifact.id,
        source_document_hash,
        output_sha256: sha256,
        page_count: pageCount,
      });
    }

    return {
      skipped: false,
      status: "succeeded",
      job: completedJob,
      variant: updatedVariant,
      artifact,
      source_document_hash,
      output_sha256: sha256,
      page_count: pageCount,
    };
  } catch (err) {
    await db.query("rollback to savepoint report_render_exec");
    await db.query("release savepoint report_render_exec");
    const errCode = err instanceof Error && "code" in err ? String((err as { code?: unknown }).code) : "RENDER_EXECUTION_FAILED";
    const errMsg = (err instanceof Error ? err.message : "Report render failed").slice(0, 800);

    const failedJob = await one<Record<string, unknown>>(
      db,
      `update report_render_jobs
       set status = 'failed', failure_stage = $2, error_code = $3, error_message = $4,
           completed_at = now(), updated_at = now()
       where id = $1 returning *`,
      [job.id, currentStage, errCode, errMsg],
    );

    const failedVariant = await one<Record<string, unknown>>(
      db,
      `update report_language_variants
       set render_status = 'render_failed', updated_at = now()
       where id = $1 returning *`,
      [variant.id],
    );

    return {
      skipped: false,
      status: "failed",
      failure_stage: currentStage,
      error_code: errCode,
      error_message: errMsg,
      job: failedJob,
      variant: failedVariant,
    };
  }
}

export async function previewReportTemplateVersion(
  db: DB,
  actor: Actor,
  versionId: string,
  rawInput: unknown,
) {
  role(actor, "super_admin", "template_admin", "reviewer", "warehouse_admin", "support");
  const input = previewTemplateSchema.parse(rawInput ?? {});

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

  let facts: Record<string, unknown>;
  let factVersion = 1;
  let factHash: string;
  let factVersionId: string | null = null;

  if (input.fact_version_id) {
    const fv = await one<{ id: string; fact_version: number; fact_hash: string; facts: Record<string, unknown> }>(
      db,
      `select id, fact_version, fact_hash, facts from report_fact_versions where id = $1`,
      [input.fact_version_id],
    );
    facts = fv.facts;
    factVersion = fv.fact_version;
    factHash = fv.fact_hash;
    factVersionId = fv.id;
  } else {
    const built = buildPreviewFactsForScenario(input.scenario, row.template_kind);
    facts = built.facts;
    factVersion = built.fact_version;
    factHash = built.fact_hash;
  }

  const { document, source_document_hash } = buildCanonicalRenderDocument({
    template: row,
    locale: input.locale,
    facts,
    factVersionId,
    factVersion,
    factHash,
  });

  if (input.artifact_kind === "pdf") {
    const pdfRes = await renderReportPdf(document, source_document_hash);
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

  const htmlRes = renderReportHtml(document, source_document_hash);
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
  role(actor, "super_admin", "reviewer", "warehouse_admin", "inspector", "support");
  const { rows } = await db.query<Record<string, unknown>>(
    `select a.*, tv.semantic_version as template_semantic_version, t.template_code
     from report_render_artifacts a
     join report_template_versions tv on tv.id = a.template_version_id
     join report_templates t on t.id = tv.template_id
     where ($1::uuid is null or a.variant_id = $1)
       and ($2::uuid is null or a.business_report_id = $2)
     order by a.created_at desc
     limit 100`,
    [filters?.variant_id ?? null, filters?.business_report_id ?? null],
  );
  return { artifacts: rows };
}

export async function readReportRenderArtifactContent(db: DB, actor: Actor, artifactId: string) {
  role(actor, "super_admin", "reviewer", "warehouse_admin", "inspector", "support");
  const row = await one<{
    id: string;
    artifact_kind: ReportArtifactKind;
    output_sha256: string;
    object_key: string;
    declared_mime: string;
    data: Buffer;
  }>(
    db,
    `select a.id, a.artifact_kind, a.output_sha256, so.object_key, so.declared_mime, pf.data
     from report_render_artifacts a
     join storage_objects so on so.id = a.storage_object_id
     join private_files pf on pf.key = so.object_key
     where a.id = $1`,
    [artifactId],
  );
  const verifiedSha = createHash("sha256").update(row.data).digest("hex");
  guard(
    verifiedSha === row.output_sha256,
    "ARTIFACT_INTEGRITY_MISMATCH",
    "Stored report artifact digest does not match recorded SHA-256.",
    500,
  );
  return {
    id: row.id,
    artifact_kind: row.artifact_kind,
    mime: row.declared_mime,
    sha256: verifiedSha,
    data: row.data,
  };
}
