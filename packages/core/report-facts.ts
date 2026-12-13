import { comparisonMetricSpreads } from "./report-reinspection-groups";
import { resolveEffectiveMeasurementTemplate } from "./measurement-templates";
import { applyPaidScope, assertOriginalPaidScopeValid } from "./paid-scope-recovery";
import { pendingQaReturnSql, reinspectionFacts, requireIndependentReinspectionQa } from "./report-reinspection";
import { assignedCommercialVideos, commercialVideoDeliveries, loadCommercialVideoEvidence, purchasedCommercialVideos } from "./commercial-video";
import { specialInspectionChecks } from "./special-inspection";
import { assignedInstructionProcedures } from "./instruction-delta";
import { freezeInstructionEvidence } from "./report-instruction-evidence";
import { assignedCommercialPhotos, commercialPhotoEvidence, loadCommercialPhotos, purchasedCommercialPhotos } from "./commercial-photo";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type DB } from "../db";
import { audit, guard, lock, one, uuid, type Actor } from "./common";
import { assertAllowedWording, evaluateCompleteness } from "./inspection";
import { evaluateBenchmarkMeasurement, frozenModuleCoverage, numericMeasurement, purchasedMeasurement, type BenchmarkComparison } from "./measurement-execution";
import { convertMeasurementUnit } from "./measurement-units";
import { purchasedWeighing } from "./weighing-execution";
import { assignedVisualInspections, loadVisualPhotos, purchasedCartonInspection, purchasedVisualInspections } from "./visual-inspection-execution";
import { getStudioLightDescription } from "./global-config-inventory";
import { resolveTaskWarehouseId } from "./inspection-workbench";
import { assertWarehouseAccess } from "./label-templates";
import { requireStaffPermission } from "./rbac-admin";
import { claimReportRenderLease, hasCurrentReportRenderLease } from "./report-render-leases";
import { isGlobalMaintenancePaused } from "./worker-runtime";

export { convertMeasurementUnit } from "./measurement-units";

export const REPORT_KINDS = [
  "product_inspection",
  "sample_comparison",
  "golden_sample_matching",
] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const REPORT_LOCALES = ["en-US", "zh-CN"] as const;
export type ReportLocale = (typeof REPORT_LOCALES)[number];

export const REPORT_ARTIFACT_KINDS = ["pdf", "online_document"] as const;
export type ReportArtifactKind = (typeof REPORT_ARTIFACT_KINDS)[number];

export const RENDER_FAILURE_STAGES = [
  "build_document",
  "render",
  "upload",
  "verify",
] as const;
export type RenderFailureStage = (typeof RENDER_FAILURE_STAGES)[number];

export const REPORT_FACT_SCHEMA_VERSION = "2026.1.0";
export const REPORT_GENERATOR_VERSION = "qcw-report-facts/1.0.0";
export const DEFAULT_TEMPLATE_SEMANTIC_VERSION = "tpl-qcw-report-v1.0.0";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

const translationEntrySchema = z.object({
  source_key: z.string().trim().min(1).max(200),
  source_text: z.string().trim().min(1).max(2000).optional(),
  translated_text: z.string().trim().min(1).max(2000),
  source_kind: z.enum(["human", "ai_verified", "glossary", "passthrough"]).default("human"),
});

const customerToleranceSchema = z.object({
  target: z.number().finite(),
  plus: z.number().finite().nonnegative(),
  minus: z.number().finite().nonnegative(),
  unit: z.string().trim().min(1).max(24),
});

export const freezeReportFactsSchema = z.object({
  reinspection_case_id: z.uuid().optional(),
  order_line_id: z.string().uuid(),
  compiled_batch_id: z.string().uuid().nullable().optional(),
  service_group_id: z.string().uuid().nullable().optional(),
  report_kind: z.enum(REPORT_KINDS),
  template_semantic_version: z.string().trim().min(1).max(120).optional(),
  render_template_version: z.string().trim().min(1).max(120).optional(),
  artifact_kinds: z.array(z.enum(REPORT_ARTIFACT_KINDS)).min(1).max(2).optional(),
  terminology_versions: z.record(z.string(), z.string().trim().min(1).max(60)).optional(),
  locale_translations: z.record(z.string(), z.array(translationEntrySchema)).optional(),
  customer_supplied_tolerances: z.record(z.string(), customerToleranceSchema).optional(),
});

export const supplementReportLocaleSchema = z.object({
  locale: z.enum(REPORT_LOCALES),
  artifact_kinds: z.array(z.enum(REPORT_ARTIFACT_KINDS)).min(1).max(2).optional(),
  render_template_version: z.string().trim().min(1).max(120).optional(),
  terminology_versions: z.record(z.string(), z.string().trim().min(1).max(60)).optional(),
  translations: z.array(translationEntrySchema).optional(),
});

export const refreshVariantTranslationsSchema = z.object({
  sync_locale: z.boolean().optional(),
  expected_translation_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  translations: z.array(translationEntrySchema).min(0).max(500),
  terminology_versions: z.record(z.string(), z.string().trim().min(1).max(60)).optional(),
  render_template_version: z.string().trim().min(1).max(120).optional(),
});

export const enqueueRenderJobSchema = z.object({
  render_template_version: z.string().trim().min(1).max(120).optional(),
});

export const claimRenderJobSchema = z.object({
  worker_id: z.string().trim().min(2).max(120),
  lease_seconds: z.number().int().min(15).max(3600).default(300),
});

export const completeRenderJobSchema = z.object({
  worker_id: z.string().trim().min(2).max(120),
  lease_token: z.string().uuid(),
  storage_object_id: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  page_count: z.number().int().min(1).max(5000).nullable().optional(),
});

export const failRenderJobSchema = z.object({
  worker_id: z.string().trim().min(2).max(120),
  lease_token: z.string().uuid(),
  failure_stage: z.enum(RENDER_FAILURE_STAGES),
  error_code: z.string().trim().min(2).max(80),
  error_message: z.string().trim().min(1).max(1000),
});

export const reviewVariantQaSchema = z.object({
  render_artifact_id: z.string().uuid().optional(),
  candidate_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  decision: z.enum(["approve", "return"]),
  note: z.string().trim().max(500).optional(),
  checklist: z.record(z.string().trim().min(1).max(80), z.boolean()).optional(),
  verified_item_keys: z.array(z.string().trim().min(1).max(160)).max(500).optional(),
});

export const publishVariantSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

/**
 * Deterministic canonical JSON serialization:
 * - Recursively sorts object keys lexicographically
 * - Drops undefined object properties
 * - Serializes Date instances as ISO strings
 * - Preserves array element order
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function normalizeLocaleList(raw: unknown): ReportLocale[] {
  if (!Array.isArray(raw)) return [];
  const out: ReportLocale[] = [];
  for (const item of raw) {
    if ((item === "en-US" || item === "zh-CN") && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

function containsCjk(text: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(text);
}

function roundMetricValue(v: number): number {
  return Math.round(v * 10000) / 10000;
}

type TranslatableSourceItem = {
  source_key: string;
  field: string;
  text_zh: string | null;
  text_en: string | null;
};

type VariantTranslationSnapshotItem = {
  source_key: string;
  field: string;
  locale: ReportLocale;
  source_text: string;
  translated_text: string;
  source_kind: string;
};

type VariantBlocker = {
  code: "MISSING_LOCALE_TRANSLATION";
  locale: ReportLocale;
  source_key: string;
  field: string;
  message: string;
};

function buildLocaleTranslationState(
  locale: ReportLocale,
  translatableItems: TranslatableSourceItem[],
  suppliedTranslations: Array<z.infer<typeof translationEntrySchema>>,
): {
  translation_snapshot: VariantTranslationSnapshotItem[];
  translation_snapshot_hash: string;
  blockers: VariantBlocker[];
  render_status: "pending_translation" | "ready_to_render";
} {
  const suppliedByKey = new Map<string, z.infer<typeof translationEntrySchema>>();
  for (const t of suppliedTranslations) {
    assertAllowedWording(t.translated_text);
    if (t.source_text) assertAllowedWording(t.source_text);
    suppliedByKey.set(t.source_key, t);
  }

  const snapshot: VariantTranslationSnapshotItem[] = [];
  const blockers: VariantBlocker[] = [];

  for (const item of translatableItems) {
    const supplied = suppliedByKey.get(item.source_key);
    if (supplied) {
      snapshot.push({
        source_key: item.source_key,
        field: item.field,
        locale,
        source_text: supplied.source_text ?? item.text_zh ?? item.text_en ?? "",
        translated_text: supplied.translated_text,
        source_kind: supplied.source_kind,
      });
      continue;
    }

    if (locale === "en-US") {
      if (item.text_en && item.text_en.trim().length > 0 && !containsCjk(item.text_en)) {
        snapshot.push({
          source_key: item.source_key,
          field: item.field,
          locale,
          source_text: item.text_zh ?? item.text_en,
          translated_text: item.text_en.trim(),
          source_kind: "passthrough",
        });
      } else if (item.text_zh && item.text_zh.trim().length > 0) {
        blockers.push({
          code: "MISSING_LOCALE_TRANSLATION",
          locale,
          source_key: item.source_key,
          field: item.field,
          message: `Missing en-US translation for ${item.source_key} (${item.field}).`,
        });
      }
    } else {
      // zh-CN
      if (item.text_zh && item.text_zh.trim().length > 0) {
        snapshot.push({
          source_key: item.source_key,
          field: item.field,
          locale,
          source_text: item.text_en ?? item.text_zh,
          translated_text: item.text_zh.trim(),
          source_kind: "passthrough",
        });
      } else if (item.text_en && item.text_en.trim().length > 0) {
        blockers.push({
          code: "MISSING_LOCALE_TRANSLATION",
          locale,
          source_key: item.source_key,
          field: item.field,
          message: `Missing zh-CN translation for ${item.source_key} (${item.field}).`,
        });
      }
    }
  }

  // Include any extra supplied entries deterministically sorted by source_key
  const coveredKeys = new Set(snapshot.map((s) => s.source_key));
  for (const [k, s] of [...suppliedByKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!coveredKeys.has(k)) {
      snapshot.push({
        source_key: k,
        field: "custom",
        locale,
        source_text: s.source_text ?? s.translated_text,
        translated_text: s.translated_text,
        source_kind: s.source_kind,
      });
    }
  }

  snapshot.sort((a, b) => a.source_key.localeCompare(b.source_key));
  blockers.sort((a, b) => a.source_key.localeCompare(b.source_key));

  return {
    translation_snapshot: snapshot,
    translation_snapshot_hash: sha256Canonical(snapshot),
    blockers,
    render_status: blockers.length > 0 ? "pending_translation" : "ready_to_render",
  };
}

export function extractTranslatableItemsFromFacts(facts: Record<string, unknown>): TranslatableSourceItem[] {
  const items: TranslatableSourceItem[] = [];
  const results = Array.isArray(facts.inspection_results)
    ? (facts.inspection_results as Array<Record<string, unknown>>)
    : [];
  for (const r of results) {
    const baseKey = `result:${String(r.task_id)}:${String(r.component)}:${String(r.item_key)}`;
    const reason = typeof r.reason === "string" && r.reason.trim() ? r.reason.trim() : null;
    if (reason) {
      const isZh = containsCjk(reason);
      items.push({
        source_key: `${baseKey}:reason`,
        field: "result.reason",
        text_zh: isZh ? reason : null,
        text_en: isZh ? null : reason,
      });
    }
    if (typeof r.typed_value === "string" && r.typed_value.trim()) {
      const tv = r.typed_value.trim();
      const isZh = containsCjk(tv);
      items.push({
        source_key: `${baseKey}:typed_value`,
        field: "result.typed_value",
        text_zh: isZh ? tv : null,
        text_en: isZh ? null : tv,
      });
    }
  }

  const defects = Array.isArray(facts.defects)
    ? (facts.defects as Array<Record<string, unknown>>)
    : [];
  for (const d of defects) {
    const defectNo = String(d.defect_no ?? d.id);
    const noteZh = typeof d.note_zh === "string" && d.note_zh.trim() ? d.note_zh.trim() : null;
    const noteEn = typeof d.note_en === "string" && d.note_en.trim() ? d.note_en.trim() : null;
    if (noteZh || noteEn) {
      items.push({
        source_key: `defect:${defectNo}:note`,
        field: "defect.note",
        text_zh: noteZh,
        text_en: noteEn,
      });
    }
  }

  const comparison =
    facts.comparison && typeof facts.comparison === "object"
      ? (facts.comparison as Record<string, unknown>)
      : null;
  if (comparison) {
    const assessments = Array.isArray(comparison.assessments)
      ? (comparison.assessments as Array<Record<string, unknown>>)
      : [];
    for (const a of assessments) {
      const nz = typeof a.notes_zh === "string" && a.notes_zh.trim() ? a.notes_zh.trim() : null;
      const ne = typeof a.notes_en === "string" && a.notes_en.trim() ? a.notes_en.trim() : null;
      if (nz || ne) {
        items.push({
          source_key: `comparison_assessment:${String(a.id)}:notes`,
          field: "comparison_assessment.notes",
          text_zh: nz,
          text_en: ne,
        });
      }
    }
    const sideBySide = Array.isArray(comparison.side_by_side_evidence)
      ? (comparison.side_by_side_evidence as Array<Record<string, unknown>>)
      : [];
    for (const ev of sideBySide) {
      const dz = typeof ev.diff_summary_zh === "string" && ev.diff_summary_zh.trim() ? ev.diff_summary_zh.trim() : null;
      const de = typeof ev.diff_summary_en === "string" && ev.diff_summary_en.trim() ? ev.diff_summary_en.trim() : null;
      if (dz || de) {
        items.push({
          source_key: `comparison_evidence:${String(ev.id)}:diff_summary`,
          field: "comparison_evidence.diff_summary",
          text_zh: dz,
          text_en: de,
        });
      }
    }
  }

  items.sort((a, b) => a.source_key.localeCompare(b.source_key));
  return items;
}

async function resolveOrderLineScope(
  db: DB,
  orderLineId: string,
  compiledBatchId?: string | null,
) {
  const line = (
    await db.query<{
      id: string;
      order_id: string;
      org_id: string;
      offer_id: string;
      category_id: string;
      template_version_id: string;
      quantity: number;
      options: Record<string, unknown>;
      attributes: Record<string, unknown>;
      public_no: string;
      order_state: string;
      commercial_snapshot: Record<string, unknown> | null;
      paid_at: string | null;
      commerce_cart_id: string | null;
      category_slug: string;
      category_labels: Record<string, unknown>;
      offer_sku_code: string;
      service_type: string;
      offer_title: Record<string, unknown>;
      template_key: string;
      template_version: number;
      template_content: Record<string, unknown>;
    }>(
      `SELECT l.id, l.order_id, l.org_id, l.offer_id, l.category_id, l.template_version_id,
              l.quantity, l.options, l.attributes,
              o.public_no, o.state AS order_state, o.commercial_snapshot,o.paid_at, o.commerce_cart_id,
              c.slug AS category_slug, c.labels AS category_labels,
              so.sku_code AS offer_sku_code, so.title AS offer_title, st.code AS service_type,
              tv.template_key, tv.version AS template_version, tv.content AS template_content
       FROM order_lines l
       JOIN orders o ON o.id = l.order_id
       JOIN categories c ON c.id = l.category_id
       JOIN service_offers so ON so.id = l.offer_id
       JOIN service_types st ON st.id = so.service_type_id
       JOIN template_versions tv ON tv.id = l.template_version_id
       WHERE l.id = $1`,
      [orderLineId],
    )
  ).rows[0];
  guard(line, "NOT_FOUND", `Order line '${orderLineId}' not found.`, 404);

  type CompiledBatchRow = {
    id: string;
    batch_code: string;
    order_id: string;
    order_line_id: string;
    org_id: string;
    service_group_id: string | null;
    plan_version_id: string;
    warehouse_id: string | null;
    service_type: string;
    batch_no: number;
    is_partial_batch: boolean;
    purchased_qty: number;
    compiled_qty: number;
    uninspected_custody_qty: number;
    status: string;
  };
  let batch: CompiledBatchRow | null = null;

  if (compiledBatchId) {
    batch =
      (
        await db.query<CompiledBatchRow>(
          `SELECT id, batch_code, order_id, order_line_id, org_id, service_group_id,
                  plan_version_id, warehouse_id, service_type, batch_no, is_partial_batch,
                  purchased_qty, compiled_qty, uninspected_custody_qty, status
           FROM compiled_task_batches
           WHERE id = $1`,
          [compiledBatchId],
        )
      ).rows[0] ?? null;
    guard(batch, "NOT_FOUND", `Compiled task batch '${compiledBatchId}' not found.`, 404);
    guard(
      batch.order_line_id === line.id && batch.org_id === line.org_id,
      "REPORT_BATCH_SCOPE_MISMATCH",
      "Compiled task batch does not belong to the specified order line and organization.",
      422,
    );
  }

  let warehouseId: string | null = batch?.warehouse_id ?? null;
  if (!warehouseId) {
    const spRow = (
      await db.query<{ warehouse_id: string | null }>(
        `SELECT warehouse_id FROM sampling_plan_versions
         WHERE order_line_id = $1 AND warehouse_id IS NOT NULL
         ORDER BY plan_version DESC LIMIT 1`,
        [orderLineId],
      )
    ).rows[0];
    warehouseId = spRow?.warehouse_id ?? null;
  }
  if (!warehouseId) {
    const taskRow = (
      await db.query<{ id: string; warehouse_id: string | null }>(
        `SELECT id, warehouse_id FROM inspection_tasks
         WHERE order_line_id = $1 AND state <> 'VOID'
         ORDER BY id ASC LIMIT 1`,
        [orderLineId],
      )
    ).rows[0];
    if (taskRow) {
      warehouseId = taskRow.warehouse_id ?? (await resolveTaskWarehouseId(db, taskRow.id));
    }
  }
  if (!warehouseId) {
    warehouseId = await resolveOrderWarehouseScope(db, line.order_id);
  }

  return { line, batch, warehouseId };
}

export async function resolveOrderWarehouseScope(db: DB, orderId: string): Promise<string | null> {
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT COALESCE(
         (SELECT warehouse_id FROM compiled_task_batches WHERE order_id = $1 AND warehouse_id IS NOT NULL ORDER BY batch_no ASC LIMIT 1),
         (SELECT warehouse_id FROM sampling_plan_versions WHERE order_id = $1 AND warehouse_id IS NOT NULL ORDER BY plan_version DESC LIMIT 1),
         (SELECT t.warehouse_id FROM inspection_tasks t JOIN order_lines l ON l.id = t.order_line_id WHERE l.order_id = $1 AND t.state <> 'VOID' AND t.warehouse_id IS NOT NULL ORDER BY t.id ASC LIMIT 1),
         (SELECT warehouse_id FROM order_sla_commitments WHERE order_id = $1 AND warehouse_id IS NOT NULL ORDER BY created_at DESC LIMIT 1),
         (SELECT COALESCE(sl.warehouse_id, slp.warehouse_id)
          FROM order_line_item_links a
          JOIN order_lines l ON l.id = a.order_line_id
          JOIN warehouse_items w ON w.id = a.item_id
          LEFT JOIN storage_locations sl ON sl.id = w.location_id
          LEFT JOIN packages p ON p.id = w.package_id
          LEFT JOIN storage_locations slp ON slp.id = p.location_id
          WHERE l.order_id = $1 AND COALESCE(sl.warehouse_id, slp.warehouse_id) IS NOT NULL
          ORDER BY a.linked_at ASC LIMIT 1)
       ) AS warehouse_id`,
      [orderId],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

async function resolveOrderReportLocaleSet(
  db: DB,
  orderId: string,
  commercialSnapshot: Record<string, unknown> | null,
): Promise<{
  report_locale_set: ReportLocale[];
  primary_report_locale: ReportLocale;
  locale_set_source: "order_commercial_snapshot" | "quote_receivable_snapshot" | "platform_default";
}> {
  // 1. Check orders.commercial_snapshot
  if (commercialSnapshot && typeof commercialSnapshot === "object") {
    const snapLocales = normalizeLocaleList(commercialSnapshot.report_locale_set);
    if (snapLocales.length > 0) {
      const rawPrimary = commercialSnapshot.primary_report_locale;
      const primary: ReportLocale =
        (rawPrimary === "en-US" || rawPrimary === "zh-CN") && snapLocales.includes(rawPrimary)
          ? rawPrimary
          : snapLocales[0];
      return {
        report_locale_set: snapLocales,
        primary_report_locale: primary,
        locale_set_source: "order_commercial_snapshot",
      };
    }
  }

  // 2. Check commerce_quote_receivable_links
  const linkRow = (
    await db.query<{ report_locale_set: string[]; primary_report_locale: string }>(
      `SELECT report_locale_set, primary_report_locale
       FROM commerce_quote_receivable_links
       WHERE order_id = $1 AND status <> 'voided'
       ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  if (linkRow) {
    const linkLocales = normalizeLocaleList(linkRow.report_locale_set);
    if (linkLocales.length > 0) {
      const primary: ReportLocale =
        (linkRow.primary_report_locale === "en-US" || linkRow.primary_report_locale === "zh-CN") &&
        linkLocales.includes(linkRow.primary_report_locale)
          ? linkRow.primary_report_locale
          : linkLocales[0];
      return {
        report_locale_set: linkLocales,
        primary_report_locale: primary,
        locale_set_source: "quote_receivable_snapshot",
      };
    }
  }

  // 3. Platform default
  return {
    report_locale_set: ["en-US"],
    primary_report_locale: "en-US",
    locale_set_source: "platform_default",
  };
}

function buildDeterministicReportCode(
  publicNo: string,
  reportKind: ReportKind,
  scopeSuffix: string,
): string {
  const kindTag =
    reportKind === "product_inspection"
      ? "PI"
      : reportKind === "sample_comparison"
        ? "SC"
        : "GS";
  const cleanOrder = publicNo.replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, 16) || "ORD";
  const digest = createHash("sha256")
    .update(`${publicNo}:${reportKind}:${scopeSuffix}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `RB-${kindTag}-${cleanOrder}-${digest}`;
}

export async function resolveBusinessReportScope(db: DB, businessReportId: string) {
  const br = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_line_id: string;
      compiled_batch_id: string | null;
      service_group_id: string | null;
      report_kind: ReportKind;
      report_code: string;
      current_fact_version: number | null;
      created_by: string;
      created_at: string;
      updated_at: string;
    }>(`SELECT * FROM report_business_reports WHERE id = $1`, [businessReportId])
  ).rows[0];
  guard(br, "NOT_FOUND", `Business report '${businessReportId}' not found.`, 404);
  const { warehouseId } = await resolveOrderLineScope(db, br.order_line_id, br.compiled_batch_id);
  return { businessReport: br, warehouseId };
}

export function assertSampleComparisonPublishable(facts: Record<string, unknown>) {
  const comp =
    facts.comparison && typeof facts.comparison === "object"
      ? (facts.comparison as Record<string, unknown>)
      : null;
  const assessments = Array.isArray(comp?.assessments)
    ? (comp!.assessments as Array<Record<string, unknown>>)
    : [];
  guard(
    assessments.length > 0,
    "COMPARISON_ASSESSMENT_REQUIRED",
    "Sample Comparison report cannot be QA-approved or published without a saved comparability assessment.",
    409,
  );
  for (const a of assessments) {
    guard(
      Boolean(a.same_category_verified),
      "CROSS_CATEGORY_COMPARISON_FORBIDDEN",
      "Cross-category comparison or unverified category parity cannot be published.",
      422,
    );
    guard(
      (a.comparability_status === "comparable" || a.comparability_status === "comparable_with_size_note") &&
        Boolean(a.same_lighting) &&
        Boolean(a.same_table_surface) &&
        Boolean(a.same_tape_calibration),
      "COMPARISON_NOT_COMPARABLE",
      "Sample Comparison report cannot be published while group is incomparable_blocked or missing same-condition parity.",
      409,
    );
  }
  const members = Array.isArray(comp?.members) ? (comp!.members as Array<Record<string, unknown>>) : [];
  const expectedCount = Number(comp?.expected_member_count ?? assessments[0]?.member_count_expected ?? 2);
  const readyCount = Number(assessments[0]?.member_count_ready ?? members.length);
  guard(
    members.length >= Math.max(2, expectedCount) || readyCount >= Math.max(2, expectedCount),
    "COMPARISON_GROUP_INCOMPLETE",
    "All Sample Comparison members must be complete and identified before QA approval or publishing.",
    409,
  );
  const evidence = Array.isArray(comp?.side_by_side_evidence)
    ? (comp!.side_by_side_evidence as Array<Record<string, unknown>>)
    : [];
  guard(
    evidence.length >= 1 &&
      evidence.every((ev) => Array.isArray(ev.member_item_ids) && new Set(ev.member_item_ids).size >= 2),
    "COMPARISON_EVIDENCE_REQUIRED",
    "Sample Comparison report requires at least one verified side-by-side multi-member photo evidence record before QA approval or publishing.",
    409,
  );
}

export function assertGoldenMatchingPublishable(facts: Record<string, unknown>) {
  const golden =
    facts.golden_benchmark && typeof facts.golden_benchmark === "object"
      ? (facts.golden_benchmark as Record<string, unknown>)
      : null;
  const benchmarks = Array.isArray(golden?.benchmarks)
    ? (golden!.benchmarks as Array<Record<string, unknown>>)
    : [];
  guard(
    benchmarks.length > 0 &&
      benchmarks.every(
        (b) =>
          typeof b.archived_measurement_spec_hash === "string" &&
          b.archived_measurement_spec_hash.length > 0 &&
          !["candidate", "qa_approved"].includes(String(b.state ?? "")),
      ),
    "GOLDEN_BENCHMARK_REQUIRED",
    "Golden Sample Matching reports require at least one locked verified Golden Sample benchmark.",
    409,
  );
}

export async function freezeReportFacts(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "report.facts_freeze");
  const input = freezeReportFactsSchema.parse(rawInput);

  const { line, batch, warehouseId } = await resolveOrderLineScope(
    db,
    input.order_line_id,
    input.compiled_batch_id,
  );
  await assertWarehouseAccess(db, actor, warehouseId);

  if (line.commerce_cart_id) {
    const expectedKind = {inspection:"product_inspection",compare:"sample_comparison",reference_match:"golden_sample_matching"}[line.service_type];
    if(input.report_kind==="golden_sample_matching") {
      guard(expectedKind==="golden_sample_matching","GOLDEN_BENCHMARK_REQUIRED",
        "Golden Sample Matching reports require a purchased match with a verified benchmark.",409);
    }
    guard(line.paid_at && expectedKind && input.report_kind === expectedKind,
      "REPORT_FACTS_INCOMPLETE", "Generate the report matching the original paid service only.",422);
  }
  const cartonQuantity = line.commerce_cart_id ? purchasedCartonInspection(line.attributes)?.purchased_quantity : undefined;
  const photoSlots = line.commerce_cart_id ? purchasedCommercialPhotos(line.attributes) : [];
  guard(!photoSlots.length || !batch, "REPORT_FACTS_INCOMPLETE",
    "Freeze the full order line to include all purchased photography.", 422);
  guard(cartonQuantity === undefined || !batch, "REPORT_FACTS_INCOMPLETE",
    "Freeze the entire order line to include the purchased outer carton inspections.", 422);
  const resolvedServiceGroupId = input.service_group_id ?? batch?.service_group_id ?? null;
  if (resolvedServiceGroupId) {
    const sg = (
      await db.query<{ id: string; org_id: string }>(
        `SELECT id, org_id FROM commerce_service_groups WHERE id = $1`,
        [resolvedServiceGroupId],
      )
    ).rows[0];
    guard(
      sg && sg.org_id === line.org_id,
      "REPORT_BATCH_SCOPE_MISMATCH",
      "Specified service_group_id does not belong to this order's organization.",
      422,
    );
  }

  const scopeBatchKey = batch?.id ?? ZERO_UUID;
  await lock(db, `report_facts:${line.id}:${scopeBatchKey}:${input.report_kind}`);

  // 1. Resolve or create immutable business report identity
  let br = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_line_id: string;
      compiled_batch_id: string | null;
      service_group_id: string | null;
      report_kind: ReportKind;
      report_code: string;
      current_fact_version: number | null;
    }>(
      `SELECT * FROM report_business_reports
       WHERE order_line_id = $1
         AND COALESCE(compiled_batch_id, $2::uuid) = $3::uuid
         AND report_kind = $4
       FOR UPDATE`,
      [line.id, ZERO_UUID, scopeBatchKey, input.report_kind],
    )
  ).rows[0];

  if (!br) {
    const reportCode = buildDeterministicReportCode(
      line.public_no,
      input.report_kind,
      `${line.id}:${scopeBatchKey}`,
    );
    br = await one(
      db,
      `INSERT INTO report_business_reports (
         id, org_id, order_id, order_line_id, compiled_batch_id, service_group_id,
         report_kind, report_code, current_fact_version, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9)
       RETURNING *`,
      [
        uuid(),
        line.org_id,
        line.order_id,
        line.id,
        batch?.id ?? null,
        resolvedServiceGroupId,
        input.report_kind,
        reportCode,
        actor.id,
      ],
    );
  }

  // Reinspection amends the actual signed release. Do not recompute unrelated
  // sections from today's templates, assignments, checks or pricing.
  let factsPayload: Record<string, unknown>;
  const revised=input.reinspection_case_id ? await reinspectionFacts(db,actor,br.id,input.reinspection_case_id) : null;
  if(revised) {
    await assertOriginalPaidScopeValid(db,line.order_id,{order_line_id:line.id,fact_version_id:revised.affected_fact_version_id});
    factsPayload=revised.facts;
  } else {
  // Rebuilding from the original QA_APPROVED tasks would silently erase a
  // published remeasurement. Text changes on its signed facts are unaffected.
  guard(!(await db.query(`select 1 from report_reinspection_tasks rt
    join report_correction_cases c on c.id=rt.correction_case_id
    where c.business_report_id=$1 and (c.status in ('reinspection_in_progress','awaiting_qa_revision')
      or exists(select 1 from report_publish_releases rel
        join report_fact_versions f on f.id=rel.fact_version_id and f.fact_hash=rel.fact_hash
        where rel.business_report_id=c.business_report_id and rel.order_id=c.order_id and rel.org_id=c.org_id
          and rel.release_kind='amendment' and f.business_report_id=rel.business_report_id
          and f.facts#>>'{reinspection,case_id}'=c.id::text
          and f.facts#>>'{reinspection,source_release_id}'=c.affected_release_id::text
          and f.facts#>'{reinspection,tasks}' @> jsonb_build_array(jsonb_build_object('id',rt.task_id))))`,
    [br.id])).rowCount,"INVALID_CORRECTION_TARGET","Use the authorized reinspection to revise this report.",409);
  // 2. Load sampling plan & custody separation (never falsify coverage)
  const samplingPlan = (
    await db.query<{
      id: string;
      plan_version: number;
      batch_no: number;
      selection_method: string;
      selection_seed: string | null;
      expected_inbound_qty: number;
      arrived_physical_qty: number;
      identified_ready_qty: number;
      purchased_base_qty: number;
      selected_qty: number;
      uninspected_qty: number;
      status: string;
      uninspected_custody_policy: Record<string, unknown>;
    }>(
      batch
        ? `SELECT id, plan_version, batch_no, selection_method, selection_seed,
                  expected_inbound_qty, arrived_physical_qty, identified_ready_qty,
                  purchased_base_qty, selected_qty, uninspected_qty, status,
                  uninspected_custody_policy
           FROM sampling_plan_versions WHERE id = $1`
        : `SELECT id, plan_version, batch_no, selection_method, selection_seed,
                  expected_inbound_qty, arrived_physical_qty, identified_ready_qty,
                  purchased_base_qty, selected_qty, uninspected_qty, status,
                  uninspected_custody_policy
           FROM sampling_plan_versions
           WHERE order_line_id = $1 AND status IN ('compiled', 'locked')
           ORDER BY plan_version DESC LIMIT 1`,
      [batch ? batch.plan_version_id : line.id],
    )
  ).rows[0] ?? null;

  const samplingItems = samplingPlan
    ? (
        await db.query<{
          warehouse_item_id: string;
          item_code: string;
          selection_role: string;
          assigned_modules: string[];
          sku_key: string | null;
          selection_rank: number | null;
          replaced_by_item_id: string | null;
        }>(
          `SELECT spi.warehouse_item_id, wi.code AS item_code, spi.selection_role,
                  spi.assigned_modules, spi.sku_key, spi.selection_rank, spi.replaced_by_item_id
           FROM sampling_plan_items spi
           JOIN warehouse_items wi ON wi.id = spi.warehouse_item_id
           WHERE spi.plan_version_id = $1
           ORDER BY spi.selection_rank ASC NULLS LAST, wi.code ASC`,
          [samplingPlan.id],
        )
      ).rows
    : [];

  // 3. Load inspection tasks in scope
  const tasks = (
    await db.query<{
      id: string;
      order_line_id: string;
      assignment_id: string | null;
      group_id: string | null;
      state: string;
      compiled_batch_id: string | null;
      sampling_plan_version_id: string | null;
      compiled_modules: string[];
      functional_test_groups: number[];
      carton_package_id: string | null;
      carton_code: string | null;
      warehouse_id: string | null;
      warehouse_item_id: string | null;
      item_code: string | null;
      declared_fields: Record<string, unknown> | null;
    }>(
      batch
        ? `SELECT t.id, t.order_line_id, t.assignment_id, t.group_id, t.state,
                  t.compiled_batch_id,t.sampling_plan_version_id, t.compiled_modules, t.functional_test_groups, t.carton_package_id, carton.code AS carton_code, t.warehouse_id,
                  a.item_id AS warehouse_item_id, wi.code AS item_code, e.declared_fields
           FROM inspection_tasks t
           LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
           LEFT JOIN expected_items e ON e.id = a.expected_item_id
           LEFT JOIN warehouse_items wi ON wi.id = a.item_id
           LEFT JOIN packages carton ON carton.id = t.carton_package_id
           WHERE t.order_line_id = $1 AND t.compiled_batch_id = $2 AND t.state <> 'VOID'
             AND NOT EXISTS (SELECT 1 FROM report_reinspection_tasks rt WHERE rt.task_id=t.id)
           ORDER BY wi.code ASC NULLS LAST, t.id ASC`
        : `SELECT t.id, t.order_line_id, t.assignment_id, t.group_id, t.state,
                  t.compiled_batch_id,t.sampling_plan_version_id, t.compiled_modules, t.functional_test_groups, t.carton_package_id, carton.code AS carton_code, t.warehouse_id,
                  a.item_id AS warehouse_item_id, wi.code AS item_code, e.declared_fields
           FROM inspection_tasks t
           LEFT JOIN order_line_item_links a ON a.id = t.assignment_id
           LEFT JOIN expected_items e ON e.id = a.expected_item_id
           LEFT JOIN warehouse_items wi ON wi.id = a.item_id
           LEFT JOIN packages carton ON carton.id = t.carton_package_id
           WHERE t.order_line_id = $1 AND t.state <> 'VOID'
             AND NOT EXISTS (SELECT 1 FROM report_reinspection_tasks rt WHERE rt.task_id=t.id)
           ORDER BY wi.code ASC NULLS LAST, t.id ASC`,
      batch ? [line.id, batch.id] : [line.id],
    )
  ).rows;

  guard(
    tasks.length > 0,
    "REPORT_FACTS_INCOMPLETE",
    "No active inspection tasks exist in the requested order line / batch scope.",
    422,
  );
  if (line.paid_at && line.commerce_cart_id) {
    guard(tasks.every(t=>t.state==="SUBMITTED" || t.state==="QA_APPROVED"),"REPORT_FACTS_INCOMPLETE",
      "Submit every active task in the selected paid report scope before freezing.",422);
    for(const warehouse of new Set(tasks.map(t=>t.warehouse_id))) await assertWarehouseAccess(db,actor,warehouse);
    line.attributes = await applyPaidScope(db,line.id,line.attributes,line.commercial_snapshot);
    guard(!(line.attributes.paid_scope_blocked as string[] | undefined)?.length, "REPORT_FACTS_INCOMPLETE",
      "Recover the original paid scope before freezing this report.",422);
  }
  const scopedMeasurement = line.commerce_cart_id ? purchasedMeasurement(line.attributes,line.commercial_snapshot) : undefined;
  const measurementQuantity = line.commerce_cart_id ? frozenModuleCoverage(line.attributes,"M02") : undefined;
  if (line.paid_at && measurementQuantity) {
    guard(scopedMeasurement, "REPORT_FACTS_INCOMPLETE", "Recover the purchased point list from the original paid order.",422);
    if (!batch && !tasks.some(task => task.group_id)) {
      guard(tasks.filter(task => task.compiled_modules?.includes("M02")).length === measurementQuantity,
        "REPORT_FACTS_INCOMPLETE","Compile exactly the purchased number of measured items before freezing the report.",422);
    }
  }
  const scopedWeighing = line.commerce_cart_id ? purchasedWeighing(line.attributes) : undefined;
  const scopedVisual = line.commerce_cart_id ? purchasedVisualInspections(line.attributes) : [];
  if (line.paid_at && line.commerce_cart_id) {
    for (const module of ["M03","M04","M05","M06","M07","M08","M09"]) {
      if (!frozenModuleCoverage(line.attributes,module)) continue;
      const scope = module === "M05" ? scopedWeighing
        : module === "M09" ? photoSlots.length : scopedVisual.find(purchase=>purchase.module_code===module);
      guard(scope,"REPORT_FACTS_INCOMPLETE",`Recover the purchased ${module} procedure from the original paid order.`,422);
    }
  }
  const cartonCodesByTask = new Map(tasks.flatMap(task => task.carton_code ? [[task.id, task.carton_code] as const] : []));
  if (!batch && cartonQuantity !== undefined) {
    guard(cartonCodesByTask.size === cartonQuantity && tasks.some(task => !task.carton_package_id),
      "REPORT_FACTS_INCOMPLETE", "Submit the product inspections and every purchased outer carton before freezing the full report.", 422);
  }
  const purchasedGroups = scopedVisual.find(scope => scope.billing_unit === "per_test_group")?.purchased_quantity;
  if (purchasedGroups !== undefined) {
    const groups = tasks.flatMap(task => task.functional_test_groups);
    guard(groups.length === new Set(groups).size && groups.every(group => group > 0 && group <= purchasedGroups) &&
      (batch || groups.length === purchasedGroups), "REPORT_FACTS_INCOMPLETE", "The report scope lacks a unique allocation for the purchased functional test groups.", 422);
  }
  const specialChecks = line.commerce_cart_id ? specialInspectionChecks(line.attributes) : [];
  if (specialChecks.length && !batch) {
    guard(tasks.length === line.quantity && tasks.every(task => task.assignment_id), "REPORT_FACTS_INCOMPLETE",
      "Submit the approved special checks for each purchased item before freezing the full report.", 422);
  }
  const taskIds = tasks.map((t) => t.id);
  const procedures = await assignedInstructionProcedures(db, taskIds);
  const checkAll = scopedMeasurement || scopedWeighing || scopedVisual.length || specialChecks.length;
  if (checkAll || procedures.length) {
    for (const task of tasks) {
      const bound=procedures.filter(row=>row.task_id===task.id);
      if (!checkAll && !bound.length) continue;
      if (bound.length) {
        await resolveTaskWarehouseId(db,task.id,actor);
        guard(!task.group_id && !task.carton_package_id && bound.every(row=>row.item_id===task.warehouse_item_id &&
          row.item_code===task.item_code && task.compiled_modules.includes(row.module_code)),
          "REPORT_FACTS_INCOMPLETE","Recover the approved item assignment for the additional check.",422);
      }
      if (task.carton_package_id) await assertWarehouseAccess(db, actor, task.warehouse_id);
      guard(["SUBMITTED", "QA_APPROVED"].includes(task.state) && ((!scopedWeighing && !scopedVisual.length) || task.compiled_batch_id || task.carton_package_id), "REPORT_FACTS_INCOMPLETE",
        "Compile and submit each applicable inspection task before freezing its purchased checks.", 422);
      const completion = await evaluateCompleteness(db, {
        ...task, instruction_checks:bound.map(row=>row.check),
        content: line.template_content, line_attributes: line.attributes, commerce_cart_id: line.commerce_cart_id,
        commercial_snapshot:line.commercial_snapshot,paid_at:line.paid_at,
      });
      guard(completion.ok, "REPORT_FACTS_INCOMPLETE",
        completion.missing[0]?.hint ?? "Complete all purchased measurement results before freezing the report.", 422);
    }
  }

  const photoTaskIds = tasks.filter(task => assignedCommercialPhotos({
    ...task, line_attributes:line.attributes, commerce_cart_id:line.commerce_cart_id,
  }).length && ["SUBMITTED","QA_APPROVED"].includes(task.state)).map(task => task.id);
  const commercialPhotos = commercialPhotoEvidence(await loadCommercialPhotos(db,photoTaskIds),photoSlots);
  guard(!photoSlots.length || (photoTaskIds.length === 1 && commercialPhotos.length === photoSlots.length),
    "REPORT_FACTS_INCOMPLETE", "Submit every purchased photography original before freezing the report.", 422);


  const videoSlots = line.commerce_cart_id ? purchasedCommercialVideos(line.attributes) : [];
  if (line.paid_at && line.commerce_cart_id && frozenModuleCoverage(line.attributes,"M10")) {
    guard(videoSlots.length === frozenModuleCoverage(line.attributes,"M10"),
      "REPORT_FACTS_INCOMPLETE","Recover the purchased clip list from the original paid order.",422);
  }
  const videoTaskIds = tasks.filter(task => assignedCommercialVideos({
    ...task,line_attributes:line.attributes,commerce_cart_id:line.commerce_cart_id,
  }).length && ["SUBMITTED","QA_APPROVED"].includes(task.state)).map(task => task.id);
  const commercialVideos = commercialVideoDeliveries(videoSlots,await loadCommercialVideoEvidence(db,videoTaskIds));
  guard((batch && !videoTaskIds.length) || !videoSlots.length ||
    (videoTaskIds.length === 1 && commercialVideos.length === videoSlots.length),
  "REPORT_FACTS_INCOMPLETE", "Submit a verified original for every purchased video clip before freezing the report.",422);
  const commercialVideoIds = new Set(commercialVideos.map(clip => clip.evidence_id));

  // 4. Load final inspection results (preserve NOT_TESTED / NOT_APPLICABLE / BLOCKED, T23 tolerances only when customer supplied)
  const rawResults = (
    await db.query<{
      id: string;
      task_id: string;
      item_key: string;
      component: string;
      attempt: number;
      status: string;
      typed_value: unknown;
      unit: string | null;
      method: string;
      reason: string | null;
      details: Record<string, unknown> | null;
      recorded_at: string;
    }>(
      `SELECT id, task_id, item_key, component, attempt, status, typed_value,
              unit, method, reason, details, recorded_at
       FROM inspection_results
       WHERE task_id = ANY($1::uuid[]) AND is_final = true
       ORDER BY task_id ASC, component ASC, item_key ASC`,
      [taskIds],
    )
  ).rows;

  const visualByTask = new Map(tasks.map(task => [task.id,
    assignedVisualInspections({ ...task, commerce_cart_id: line.commerce_cart_id, line_attributes: line.attributes }),
  ]));
  const visualRows = rawResults.flatMap(row => {
    const scope = visualByTask.get(row.task_id)?.find(entry => entry.checks.some(check => check.key === row.item_key));
    const check = scope?.checks.find(entry => entry.key === row.item_key);
    return scope && check ? [{ row, scope, check }] : [];
  });
  const visualPhotos = await loadVisualPhotos(db, visualRows.map(({ row }) => row.id));
  const groupedItems = (await db.query<{ id:string; code:string; task_id:string; active_match:boolean }>(
    `select distinct w.id,w.code,t.id task_id,
       (g.purpose='reference_match' and a.unlinked_at is null and w.identity_state='identified'
        and a.org_id=$2 and w.org_id=$2 and t.order_line_id=$3) active_match
       from inspection_tasks t join inspection_groups g on g.id=t.group_id and g.order_line_id=t.order_line_id
       join group_members gm on gm.group_id=g.id and gm.order_line_id=t.order_line_id
       join order_line_item_links a on a.id=gm.assignment_id and a.order_line_id=t.order_line_id
       join warehouse_items w on w.id=a.item_id
       where t.id=any($1::uuid[])`,[tasks.filter(task=>task.group_id).map(task=>task.id),line.org_id,line.id],
  )).rows;
  const groupedItemCode = new Map(groupedItems.map(item=>[item.id,item.code]));
  // A matching group has no single task-level item. Freeze the exact member
  // for new measurements, never reconstruct it from a similar reading later.
  const matchingItems = new Map<string,string | null>();
  for (const member of groupedItems) {
    if (!member.active_match) continue;
    for (const alias of new Set([member.id, member.code])) {
      const key = member.task_id + ":" + alias;
      matchingItems.set(key, matchingItems.has(key) ? null : member.code);
    }
  }
  const visualObservations = visualRows.map(({ row, scope, check }) => ({
    result_id: row.id, task_id: row.task_id, component: row.component, module_code: scope.module_code,
    ...(scope.billing_unit === "per_carton" ? { carton_code: cartonCodesByTask.get(row.task_id) } : {}),
    ...(groupedItemCode.has(row.component) ? { item_code:groupedItemCode.get(row.component) } : {}),
    check_key: check.key, label_en: check.label, label_zh: check.zh,
    method_en: check.method, method_zh: check.method_zh, limit_en: check.limit_en, limit_zh: check.limit_zh,
    ...(check.additional_method ? { additional_method: check.additional_method } : {}),
    knowledge_check_version: check.knowledge_check_version, observed: row.typed_value,
    ...(scope.billing_unit ? { billing_unit: scope.billing_unit, purchased_quantity: scope.purchased_quantity, option_code: scope.option_code } : {}),
    ...(check.functional_test_group ? { functional_test_group: check.functional_test_group, minimum_cycles: check.minimum_cycles } : {}),
    ...(check.visual_input ? { [check.visual_input]: row.details?.[check.visual_input] } : {}),
    ...(scope.studio_light_description ? { studio_light_description: scope.studio_light_description } : {}),
    photos: visualPhotos.filter(photo => photo.result_id === row.id).map(({ evidence_id, original_sha256 }) => ({ evidence_id, original_sha256 })),
  }));

  const specialResults = rawResults.flatMap(row => {
    const check = specialChecks.find(candidate => candidate.key === row.item_key);
    return check ? [{row,check}] : [];
  });
  const specialPhotos = await loadVisualPhotos(db,specialResults.map(({row}) => row.id));
  const specialObservations = specialResults.map(({row,check}) => ({
    result_id:row.id, task_id:row.task_id, component:row.component, module_code:"M11",
    check_key:check.key, label_en:check.label, label_zh:check.zh,
    method_en:check.method, method_zh:check.method_zh, observed:row.typed_value, unit:row.unit ?? undefined,
    photos:specialPhotos.filter(photo => photo.result_id === row.id)
      .map(({evidence_id,original_sha256}) => ({evidence_id,original_sha256})),
  }));

  const additionalObservations = await freezeInstructionEvidence(db,procedures,rawResults);
  const additionalByResult = new Map(additionalObservations.map(row=>[row.result_id,row]));
  for (const row of additionalObservations) assertAllowedWording(row.label_en,row.label_zh,row.method_en,row.method_zh);

  const lineTolerances =
    line.attributes &&
    typeof line.attributes === "object" &&
    line.attributes.tolerances &&
    typeof line.attributes.tolerances === "object"
      ? (line.attributes.tolerances as Record<string, z.infer<typeof customerToleranceSchema>>)
      : {};
  const suppliedTolerances: Record<string, z.infer<typeof customerToleranceSchema>> = {
    ...lineTolerances,
    ...(input.customer_supplied_tolerances ?? {}),
  };

  const inspectionResults = rawResults.map((r) => {
    if (r.reason) assertAllowedWording(r.reason);
    if (typeof r.typed_value === "string") assertAllowedWording(r.typed_value);

    const additional = additionalByResult.get(r.id);
    const customerTol = additional ? null : suppliedTolerances[r.item_key] ?? null;
    const numericVal = numericMeasurement(r.typed_value);
    const point = scopedMeasurement?.points.find(entry => entry.point_id === r.item_key);
    const matchingCode = point && input.report_kind === "golden_sample_matching"
      ? matchingItems.get(r.task_id + ":" + r.component) : null;
    const weighing = scopedWeighing?.check.key === r.item_key ? scopedWeighing.check : undefined;
    let toleranceEvaluation: Record<string, unknown> | null = null;
    if (customerTol && numericVal !== null && r.status === "RECORDED") {
      const convertedVal = convertMeasurementUnit(numericVal, r.unit, customerTol.unit);
      const diff = roundMetricValue(convertedVal - customerTol.target);
      const withinBounds = diff >= -customerTol.minus && diff <= customerTol.plus;
      toleranceEvaluation = {
        customer_supplied: true,
        target: customerTol.target,
        plus: customerTol.plus,
        minus: customerTol.minus,
        unit: customerTol.unit,
        converted_value: convertedVal,
        deviation: diff,
        within_customer_tolerance: withinBounds,
      };
    }

    return {
      id: r.id,
      task_id: r.task_id,
      item_key: r.item_key,
      ...(point ? { point_label_en: point.name_en, point_label_zh: point.name_zh } : {}),
      ...(matchingCode ? { item_code:matchingCode } : {}),
      ...(additional ? { item_code:additional.item_code,point_label_en:additional.label_en,point_label_zh:additional.label_zh } : {}),
      ...(weighing ? { point_label_en: weighing.label, point_label_zh: weighing.zh, weighing: true } : {}),
      component: r.component,
      attempt: r.attempt,
      status: r.status,
      typed_value: r.typed_value ?? null,
      unit: r.unit ?? null,
      method: r.method,
      reason: r.reason ?? null,
      tolerance: toleranceEvaluation,
      recorded_at: r.recorded_at,
    };
  });

  // 5. Load D01+ defect findings & linked original/annotated evidence references
  const rawDefects = (
    await db.query<{
      id: string;
      defect_no: string;
      inspection_task_id: string;
      warehouse_item_id: string | null;
      defect_type_code: string | null;
      part_code: string | null;
      title_zh: string;
      title_en: string;
      quantity: number;
      severity: string;
      description_zh: string;
      description_en: string;
      note_zh: string | null;
      note_en: string | null;
      translation_status: string;
      evidence_links: Array<Record<string, unknown>>;
    }>(
      `SELECT d.id, d.defect_no, d.inspection_task_id, d.warehouse_item_id,
              d.defect_type_code, d.part_code, d.title_zh, d.title_en, d.quantity,
              d.severity, d.description_zh, d.description_en, d.note_zh, d.note_en,
              d.translation_status,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'evidence_id', dl.evidence_id,
                  'evidence_role', dl.evidence_role,
                  'edit_version_id', dl.edit_version_id,
                  'capture_key', m.capture_key,
                  'media_kind', m.media_kind,
                  'original_sha256', m.original_sha256,
                  'annotated_sha256', epv.rendered_sha256,
                  'annotated_edit_version', epv.edit_version,
                  'annotated_status', epv.status
                ) ORDER BY dl.evidence_role ASC, dl.evidence_id ASC)
                FROM defect_evidence_links dl
                JOIN media_evidence_records m ON m.id = dl.evidence_id
                LEFT JOIN evidence_photo_edit_versions epv ON epv.id = dl.edit_version_id
                WHERE dl.defect_id = d.id
              ), '[]'::json) AS evidence_links
       FROM inspection_defect_findings d
       WHERE d.inspection_task_id = ANY($1::uuid[])
       ORDER BY d.defect_no ASC, d.id ASC`,
      [taskIds],
    )
  ).rows;

  const defects = rawDefects.map((d) => {
    assertAllowedWording(d.title_zh, d.title_en, d.note_zh, d.note_en);
    return {
      id: d.id,
      defect_no: d.defect_no,
      inspection_task_id: d.inspection_task_id,
      warehouse_item_id: d.warehouse_item_id,
      defect_type_code: d.defect_type_code,
      part_code: d.part_code,
      title_zh: d.title_zh,
      title_en: d.title_en,
      quantity: d.quantity,
      severity: d.severity,
      description_zh: d.description_zh,
      description_en: d.description_en,
      note_zh: d.note_zh,
      note_en: d.note_en,
      translation_status: d.translation_status,
      evidence_links: d.evidence_links ?? [],
    };
  });

  // 6. Load task-level original evidence index (preserving original_sha256)
  const evidenceIndex = (
    await db.query<{
      evidence_id: string;
      task_id: string;
      capture_key: string;
      media_kind: string;
      evidence_purpose: string;
      original_sha256: string;
      latest_edit_version_id: string | null;
      latest_rendered_sha256: string | null;
      checkpoint_code: string | null;
    }>(
      `SELECT DISTINCT ON (l.entity_id, m.id) m.id AS evidence_id,
              l.entity_id AS task_id,
              m.capture_key,
              m.media_kind,
              m.evidence_purpose,
              m.original_sha256, c.checkpoint_code,
              to_char(m.actual_captured_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') AS captured_at,
              (m.actual_captured_at IS NOT NULL AND NOT m.clock_skew_flagged AND
                m.source_trust_level IN ('system_captured', 'offline_synced')) AS captured_time_trusted,
              (SELECT epv.id FROM evidence_photo_edit_versions epv
               WHERE epv.evidence_id = m.id AND epv.status IN ('ready', 'frozen')
               ORDER BY epv.edit_version DESC LIMIT 1) AS latest_edit_version_id,
              (SELECT epv.rendered_sha256 FROM evidence_photo_edit_versions epv
               WHERE epv.evidence_id = m.id AND epv.status IN ('ready', 'frozen')
               ORDER BY epv.edit_version DESC LIMIT 1) AS latest_rendered_sha256
       FROM media_evidence_links l
       JOIN media_evidence_records m ON m.id = l.evidence_id
       LEFT JOIN capture_commands c ON c.id=m.command_id
       WHERE l.entity_type = 'inspection_task'
         AND l.entity_id = ANY($1::uuid[]) AND l.org_id = $2
         AND l.status = 'active' AND l.link_role <> 'audit_reference'
         AND m.is_business_evidence AND m.source_type <> 'customer_attachment'
         AND m.evidence_purpose IN ('inspection_shot', 'inspection_measurement', 'inspection_defect', 'comparison_group')
         AND m.retention_class NOT IN ('unselected_reshoot', 'quarantined_mistake', 'device_test', 'customer_attachment')
         AND (m.media_kind = 'photo' OR (m.media_kind = 'video'
              AND (m.id = ANY($3::uuid[]) OR l.link_role IN ('qa_selected', 'report_citation'))))
         AND m.processing_state NOT IN ('quarantined', 'cancelled')
       ORDER BY l.entity_id ASC, m.id ASC`,
      [taskIds, line.org_id, [...commercialVideoIds]],
    )
  ).rows.filter(row => !/^m10_[0-9]+$/i.test(row.checkpoint_code ?? "") || commercialVideoIds.has(row.evidence_id))
    .map(({checkpoint_code:_,...row}) => row);

  // Capture legacy point/ruler shots and add-on photos alongside camera
  // originals. Never discover extra files by scanning the order at read time.
  const extraPhotos = (await db.query<{
    evidence_id:string; task_id:string; capture_key:string; media_kind:string;
    evidence_purpose:string; original_sha256:string;
  }>(`select m.id evidence_id,m.task_id,coalesce(m.shot_code,m.point_code,r.item_key) capture_key,
        'photo' media_kind,case when m.kind='commercial_photo' then 'commercial_photo'
          when m.point_code is not null then 'measurement_photo' else 'inspection_shot' end evidence_purpose,
        m.sha256 original_sha256,
        to_char(m.captured_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') AS captured_at,
        false AS captured_time_trusted
      from media_assets m left join inspection_results r on r.id=m.result_id and r.task_id=m.task_id
      where m.task_id=any($1::uuid[]) and m.org_id=$2 and (m.order_id=$3 or m.order_id is null) and m.status='ready' and m.mime like 'image/%'
        and (m.id=any($4::uuid[]) or (m.kind='shot' and (
          (m.result_id is null and (m.shot_code is not null or m.point_code is not null)) or r.id=any($5::uuid[]))))
      order by m.task_id,m.id`,[taskIds,line.org_id,line.order_id,
        [...commercialPhotos.map(p=>p.evidence_id),...[...visualObservations,...specialObservations,...additionalObservations].flatMap(r=>r.photos.map(p=>p.evidence_id))],
        inspectionResults.map(r=>r.id)])).rows;
  for(const photo of extraPhotos) {
    if(!evidenceIndex.some(row=>row.evidence_id===photo.evidence_id)) evidenceIndex.push({...photo,
      latest_edit_version_id:null,latest_rendered_sha256:null});
  }
  for (const row of additionalObservations) {
    for (const photo of row.photos) {
      guard(evidenceIndex.some(e=>e.evidence_id===photo.evidence_id && e.task_id===row.task_id &&
        e.media_kind==="photo" && e.original_sha256===photo.original_sha256),
        "REPORT_FACTS_INCOMPLETE","Recover the original photo linked to this additional check.",422);
    }
  }
  // A defect may point to a specifically approved edit, not the most recent
  // draft. Pin that exact derivative and keep the source digest separately.
  for(const d of defects) for(const ref of d.evidence_links) {
    const row=evidenceIndex.find(item=>item.evidence_id===ref.evidence_id);
    if(ref.edit_version_id) {
      guard(ref.annotated_sha256 && ["ready","frozen"].includes(String(ref.annotated_status)),
        "REPORT_FACTS_INCOMPLETE","A linked defect annotation is not ready.",409);
      if(row) {
        row.latest_edit_version_id=String(ref.edit_version_id);
        row.latest_rendered_sha256=String(ref.annotated_sha256);
      }
    }
    if(!row && ref.media_kind==="photo") evidenceIndex.push({
      task_id:d.inspection_task_id,evidence_id:String(ref.evidence_id),capture_key:String(ref.capture_key),
      media_kind:"photo",evidence_purpose:"inspection_defect",original_sha256:String(ref.original_sha256),
      latest_edit_version_id:ref.edit_version_id?String(ref.edit_version_id):null,
      latest_rendered_sha256:ref.annotated_sha256?String(ref.annotated_sha256):null,
    });
  }
  // 7. Kind-specific facts aggregation
  let comparisonSection: Record<string, unknown> | null = null;
  let goldenSection: Record<string, unknown> | null = null;

  if (input.report_kind === "sample_comparison") {
    const assessments = (
      await db.query<{
        id: string;
        task_id: string;
        group_id: string;
        same_lighting: boolean;
        same_table_surface: boolean;
        same_tape_calibration: boolean;
        same_category_verified: boolean;
        size_variance_mode: string;
        comparability_status: string;
        incomparability_reason: string | null;
        member_count_expected: number;
        member_count_ready: number;
        notes_zh: string | null;
        notes_en: string | null;
      }>(
        `SELECT id, task_id, group_id, same_lighting, same_table_surface,
                same_tape_calibration, same_category_verified, size_variance_mode,
                comparability_status, incomparability_reason, member_count_expected,
                member_count_ready, notes_zh, notes_en
         FROM comparison_assessments
         WHERE task_id = ANY($1::uuid[])
         ORDER BY task_id ASC`,
        [taskIds],
      )
    ).rows;

    for (const a of assessments) {
      assertAllowedWording(a.notes_zh, a.notes_en, a.incomparability_reason);
    }

    const sideBySide = (
      await db.query<{
        id: string;
        task_id: string;
        group_id: string;
        media_asset_id: string;
        original_sha256:string;
        member_item_ids: string[];
        check_key: string | null;
        diff_summary_zh: string;
        diff_summary_en: string | null;
        severity: string;
      }>(
        `SELECT e.id,e.task_id,e.group_id,e.media_asset_id,e.member_item_ids,
                e.check_key,e.diff_summary_zh,e.diff_summary_en,e.severity,m.sha256 original_sha256
         FROM comparison_side_by_side_evidence e
         LEFT JOIN media_assets m ON m.id=e.media_asset_id AND m.org_id=$2 AND m.order_id=$3
           AND m.task_id=e.task_id AND m.status='ready' AND m.kind='shot' AND m.mime LIKE 'image/%'
         WHERE e.task_id = ANY($1::uuid[])
         ORDER BY e.task_id ASC,e.id ASC`,
        [taskIds,line.org_id,line.order_id],
      )
    ).rows;

    for (const ev of sideBySide) {
      assertAllowedWording(ev.diff_summary_zh, ev.diff_summary_en);
      guard(ev.original_sha256,"REPORT_FACTS_INCOMPLETE","Missing side-by-side photo for this comparison.",409);
      if(!evidenceIndex.some(row=>row.evidence_id===ev.media_asset_id)) evidenceIndex.push({
        task_id:ev.task_id,evidence_id:ev.media_asset_id,capture_key:ev.check_key??"comparison",
        media_kind:"photo",evidence_purpose:"comparison",original_sha256:ev.original_sha256,
        latest_edit_version_id:null,latest_rendered_sha256:null,
      });
    }

    // Group members, comparability gates & per-metric max_minus_min (T24: missing member value => null & "—")
    guard(
      assessments.length > 0,
      "COMPARISON_ASSESSMENT_REQUIRED",
      "A saved comparability assessment is required before freezing Sample Comparison report facts.",
      409,
    );
    for (const a of assessments) {
      guard(
        a.same_category_verified,
        "CROSS_CATEGORY_COMPARISON_FORBIDDEN",
        "Cross-category comparison or unverified category parity is forbidden.",
        422,
      );
      guard(
        (a.comparability_status === "comparable" || a.comparability_status === "comparable_with_size_note") &&
          a.same_lighting &&
          a.same_table_surface &&
          a.same_tape_calibration,
        "COMPARISON_NOT_COMPARABLE",
        a.incomparability_reason
          ? `Comparison group is blocked/not comparable: ${a.incomparability_reason}`
          : "Comparison group requires comparable status under identical lighting, surface, and calibrated tape.",
        409,
      );
    }

    const groupIds = Array.from(
      new Set(tasks.map((t) => t.group_id).filter((g): g is string => Boolean(g))),
    );
    const inScopeExpectedCount = Number(
      (
        await one<{ c: number }>(
          db,
          `SELECT count(*)::int AS c FROM expected_items WHERE order_line_id = $1 AND in_scope`,
          [line.id],
        )
      ).c,
    );
    const expectedRequired = Math.max(2, Number(line.quantity ?? 2), inScopeExpectedCount);

    const memberRows = groupIds.length
      ? (
          await db.query<{
            group_id: string;
            assignment_id: string;
            position: number | null;
            declared_fields: Record<string, unknown> | null;
            item_id: string | null;
            item_code: string | null;
            identity_state: string | null;
            condition_state: string | null;
            custody_state: string | null;
            label_readback_required: boolean | null;
            label_readback_verified_at: string | null;
            actual_attributes: Record<string, unknown> | null;
          }>(
            `SELECT gm.group_id, gm.assignment_id, e.position, e.declared_fields,
                    w.id AS item_id, w.code AS item_code, w.identity_state, w.condition_state, w.custody_state,
                    w.label_readback_required, w.label_readback_verified_at::text, w.actual_attributes
             FROM group_members gm
             JOIN order_line_item_links l ON l.id = gm.assignment_id AND l.unlinked_at IS NULL
             LEFT JOIN expected_items e ON e.id = l.expected_item_id
             LEFT JOIN warehouse_items w ON w.id = l.item_id
             WHERE gm.group_id = ANY($1::uuid[]) AND gm.order_line_id=$2
               AND l.order_line_id=$2 AND l.org_id=$3 AND w.org_id=$3
             ORDER BY e.position ASC NULLS LAST, w.code ASC NULLS LAST, gm.assignment_id ASC`,
            [groupIds,line.id,line.org_id],
          )
        ).rows
      : [];

    guard(
      memberRows.length >= expectedRequired,
      "COMPARISON_GROUP_INCOMPLETE",
      `Sample Comparison requires all ${expectedRequired} group members linked and verified (found ${memberRows.length}).`,
      409,
    );

    const comparisonMembers = memberRows.map((m, idx) => {
      const decl = (m.declared_fields && typeof m.declared_fields === "object" ? m.declared_fields : {}) as Record<string, unknown>;
      const attr = (m.actual_attributes && typeof m.actual_attributes === "object" ? m.actual_attributes : {}) as Record<string, unknown>;
      const readbackOk = !m.label_readback_required || Boolean(m.label_readback_verified_at);
      guard(
        Boolean(m.item_id) &&
          m.identity_state === "identified" &&
          m.condition_state !== "restricted" &&
          readbackOk,
        "COMPARISON_GROUP_INCOMPLETE",
        `Comparison member '${m.item_code ?? m.assignment_id}' is missing physical identification or label readback verification.`,
        409,
      );
      const memberCat = String(attr.category_slug ?? decl.category_slug ?? line.category_slug).trim() || line.category_slug;
      return {
        group_id:m.group_id,
        assignment_id: String(m.assignment_id),
        item_id: String(m.item_id),
        item_code: String(m.item_code),
        position: m.position ?? idx + 1,
        supplier_alias: String(attr.supplier_alias ?? attr.supplier ?? decl.supplier_alias ?? decl.supplier ?? "") || null,
        product_name: String(attr.product_name ?? decl.name ?? decl.product_name ?? "") || null,
        sku_code: String(attr.sku_code ?? decl.sku_code ?? decl.sku ?? "") || null,
        color_label: String(attr.color_label ?? attr.color ?? decl.color_declared ?? decl.color ?? "") || null,
        size_label: String(attr.size_label ?? attr.size ?? decl.size_label ?? decl.size ?? "") || null,
        category_slug: memberCat,
        identity_state: String(m.identity_state),
        custody_state: String(m.custody_state ?? "stored"),
      };
    });

    const distinctMemberCats = new Set(comparisonMembers.map((m) => m.category_slug));
    guard(
      distinctMemberCats.size === 1 && distinctMemberCats.has(line.category_slug),
      "CROSS_CATEGORY_COMPARISON_FORBIDDEN",
      "Cross-category samples cannot be combined inside a Sample Comparison report.",
      422,
    );

    const distinctSizes = new Set(
      comparisonMembers.map((m) => m.size_label?.trim().toUpperCase()).filter((s): s is string => Boolean(s)),
    );
    const crossSizeDetected = distinctSizes.size > 1;
    if (crossSizeDetected) {
      guard(
        assessments.every(
          (a) =>
            a.size_variance_mode === "cross_size_natural_variance_noted" &&
            a.comparability_status === "comparable_with_size_note",
        ),
        "COMPARISON_SIZE_VARIANCE_UNNOTED",
        "Samples of differing sizes require explicit cross_size_natural_variance_noted assessment before freezing facts.",
        422,
      );
    }

    const expectedMemberCount = Math.max(expectedRequired, comparisonMembers.length, assessments[0]?.member_count_expected ?? 2);

    const taskItemCodeMap = new Map<string, string>();
    for (const tk of tasks) {
      if (tk.item_code) taskItemCodeMap.set(tk.id, tk.item_code);
    }
    const numericCheckKeys = new Set<string>();
    const rawTplChecks =
      line.template_content && typeof line.template_content === "object" && Array.isArray((line.template_content as { checks?: unknown }).checks)
        ? ((line.template_content as { checks: Array<Record<string, unknown>> }).checks)
        : [];
    for (const c of rawTplChecks) {
      if (typeof c.key === "string" && (c.type === "number" || c.kind === "measurement")) {
        numericCheckKeys.add(c.key);
      }
    }
    for (const r of inspectionResults) {
      if (
        r.component === "measurement" ||
        (r.status === "RECORDED" && numericMeasurement(r.typed_value) !== null)
      ) {
        numericCheckKeys.add(r.item_key);
      }
    }

    const metricSpreads = comparisonMetricSpreads(
      inspectionResults,comparisonMembers,expectedMemberCount,numericCheckKeys,taskItemCodeMap,
      {tasks,group_ids:groupIds,assessments,points:scopedMeasurement?.points},
    );

    comparisonSection = {
      group_ids: groupIds.sort(),
      expected_member_count: expectedMemberCount,
      members: comparisonMembers,
      cross_size_detected: crossSizeDetected,
      natural_size_variance_disclaimer_en: crossSizeDetected
        ? "Note: Samples belong to different labeled sizes; dimensional differences reflect natural size grading and are not classified as workmanship defects."
        : null,
      natural_size_variance_disclaimer_zh: crossSizeDetected
        ? "提示：本组对比样品包含不同尺码，实测尺寸差异属于自然尺差，不直接判定为质量缺陷。"
        : null,
      assessments,
      side_by_side_evidence: sideBySide,
      metric_spreads: metricSpreads,
    };
  }

  if (input.report_kind === "golden_sample_matching") {
    const groupRows = (
      await db.query<{ id: string; reference_id: string | null }>(
        `SELECT id, reference_id FROM inspection_groups
         WHERE order_line_id = $1 AND purpose = 'reference_match'
         ORDER BY id ASC`,
        [line.id],
      )
    ).rows;
    const referenceIds = groupRows
      .map((g) => g.reference_id)
      .filter((r): r is string => Boolean(r));

    const benchmarks = (
      await db.query<{
        id: string;
        benchmark_code: string;
        item_id: string;
        reference_sample_id: string | null;
        category_slug: string;
        version: number;
        state: string;
        seal_code: string | null;
        archived_measurement_spec_hash: string;
        measurement_snapshot: Record<string, unknown>;
        sealed_at: string | null;
        expires_at: string | null;
      }>(
        `SELECT id, benchmark_code, item_id, reference_sample_id, category_slug,
                version, state, seal_code, archived_measurement_spec_hash,
                measurement_snapshot, sealed_at, expires_at
         FROM golden_sample_benchmarks
         WHERE org_id = $1
           AND ($4::uuid IS NULL OR id=$4)
           AND state NOT IN ('candidate', 'qa_approved')
           AND qa_approved_by IS NOT NULL
           AND sealed_at IS NOT NULL
           AND (
             (cardinality($2::uuid[]) > 0 AND (
               task_id = ANY($2::uuid[])
               OR active_callout_task_id = ANY($2::uuid[])
               OR EXISTS (
                 SELECT 1 FROM golden_sample_callout_events gce
                 WHERE gce.benchmark_id = golden_sample_benchmarks.id
                   AND gce.task_id = ANY($2::uuid[])
               )
             ))
             OR (cardinality($3::uuid[]) > 0 AND reference_sample_id = ANY($3::uuid[]))
           )
         ORDER BY benchmark_code ASC, version DESC`,
        [line.org_id, taskIds, referenceIds,scopedMeasurement?.reference?.benchmark_id ?? null],
      )
    ).rows;

    guard(
      benchmarks.length > 0,
      "GOLDEN_BENCHMARK_REQUIRED",
      "Golden Sample Matching reports require at least one verified Golden Sample benchmark linked to the order.",
      409,
    );

    const benchmarkIds = benchmarks.map((b) => b.id);
    const calloutEvents =
      benchmarkIds.length > 0
        ? (
            await db.query<{
              id: string;
              benchmark_id: string;
              task_id: string | null;
              event_type: string;
              seal_code_before: string | null;
              seal_code_after: string | null;
              note: string | null;
              created_at: string;
            }>(
              `SELECT id, benchmark_id, task_id, event_type, seal_code_before,
                      seal_code_after, note, created_at
               FROM golden_sample_callout_events
               WHERE benchmark_id = ANY($1::uuid[])
                 AND (task_id = ANY($2::uuid[]) OR task_id IS NULL)
               ORDER BY created_at ASC, id ASC`,
              [benchmarkIds, taskIds],
            )
          ).rows
        : [];

    // Build item_id -> item_code and task_id -> item_code lookups so real group-task UUIDs
    // (recordResults writes warehouse_items.id into r.component) and single-item 'main'/'measurement'
    // components both resolve cleanly to canonical warehouse_items.code.
    const lineItemsRows = (
      await db.query<{ item_id: string; item_code: string }>(
        `SELECT DISTINCT w.id AS item_id, w.code AS item_code
         FROM order_line_item_links l
         JOIN warehouse_items w ON w.id = l.item_id
         WHERE l.order_line_id = $1 AND l.unlinked_at IS NULL`,
        [line.id],
      )
    ).rows;
    const itemCodeById = new Map<string, string>();
    const itemCodeSet = new Set<string>();
    for (const li of lineItemsRows) {
      itemCodeById.set(li.item_id, li.item_code);
      itemCodeSet.add(li.item_code);
    }
    const taskItemCodeById = new Map<string, string>();
    for (const t of tasks) {
      if (t.item_code) taskItemCodeById.set(t.id, t.item_code);
    }
    const benchmarkDeltas: Array<BenchmarkComparison & {
      benchmark_code: string;
      item_code: string;
      metric_key: string;
      display_delta: string;
    }> = [];
    if (scopedMeasurement?.reference) {
      guard(benchmarks.length === 1 && benchmarks[0].id === scopedMeasurement.reference.benchmark_id &&
        benchmarks[0].archived_measurement_spec_hash === scopedMeasurement.reference.snapshot_hash,
        "GOLDEN_BENCHMARK_REQUIRED","The archived benchmark must match the version frozen at purchase.",422);
    }
    for (const b of benchmarks) {
      const snap = scopedMeasurement?.reference?.values ?? b.measurement_snapshot ?? {};
      for (const [metricKey, rawBase] of Object.entries(snap)) {
        if (numericMeasurement(rawBase) === null) continue;
        const baseline = scopedMeasurement?.reference?.points?.[metricKey] ?? rawBase;
        for (const r of inspectionResults) {
          if (r.status !== "RECORDED" || r.item_key !== metricKey) continue;
          const actualNum = numericMeasurement(r.typed_value);
          if (actualNum === null) continue;
          const comparison = evaluateBenchmarkMeasurement({
            baseline, actual: actualNum, actualUnit: r.unit, actualMethod: r.method,
          });
          const delta = comparison.delta;
          const itemCode =
            itemCodeById.get(r.component) ??
            (itemCodeSet.has(r.component) ? r.component : null) ??
            taskItemCodeById.get(r.task_id) ??
            (r.component && !["default", "main", "measurement"].includes(r.component)
              ? r.component
              : r.task_id);
          benchmarkDeltas.push({
            benchmark_code: b.benchmark_code,
            item_code: itemCode,
            metric_key: metricKey,
            ...comparison,
            display_delta: delta === null ? "Review required" : `${delta > 0 ? "+" : ""}${delta} ${comparison.unit}`,
          });
        }
      }
    }
    benchmarkDeltas.sort((a, b) =>
      a.benchmark_code.localeCompare(b.benchmark_code) ||
      a.item_code.localeCompare(b.item_code) ||
      a.metric_key.localeCompare(b.metric_key),
    );

    const lockedBenchmarks = benchmarks.map((b) => ({
      benchmark_id: b.id,
      benchmark_code: b.benchmark_code,
      version: b.version,
      seal_code: b.seal_code,
      archived_measurement_spec_hash: b.archived_measurement_spec_hash,
      state_at_freeze: b.state,
      expires_at_freeze: b.expires_at,
    }));

    goldenSection = {
      reference_ids: referenceIds.sort(),
      benchmarks,
      locked_benchmarks: lockedBenchmarks,
      callout_events: calloutEvents,
      benchmark_deltas: benchmarkDeltas,
    };
  }

  // 8. Build sampling & uninspected custody disclosure
  const inspectedItemCodes = samplingItems.length
    ? samplingItems
        .filter((i) => i.selection_role === "selected_for_inspection" || i.selection_role === "replacement_in")
        .map((i) => i.item_code)
    : tasks.map((t) => t.item_code).filter((c): c is string => Boolean(c));

  const uninspectedCustodyItems = samplingItems
    .filter((i) => i.selection_role === "uninspected_custody_only")
    .map((i) => ({
      warehouse_item_id: i.warehouse_item_id,
      item_code: i.item_code,
      sku_key: i.sku_key,
    }));

  const declaredQty = samplingPlan?.expected_inbound_qty ?? line.quantity;
  const productTaskCount = tasks.length - cartonCodesByTask.size;
  const arrivedQty = samplingPlan?.arrived_physical_qty ?? Math.max(inspectedItemCodes.length, productTaskCount);
  const identifiedQty = samplingPlan?.identified_ready_qty ?? Math.max(inspectedItemCodes.length, productTaskCount);
  const selectedQty = samplingPlan?.selected_qty ?? inspectedItemCodes.length;
  const uninspectedQty = samplingPlan?.uninspected_qty ?? uninspectedCustodyItems.length;

  const studioLightDescription = await getStudioLightDescription(db);

  const measurementTemplate = scopedMeasurement?.template_version_id
    ? await resolveEffectiveMeasurementTemplate(db,"",{versionId:scopedMeasurement.template_version_id,applyDynamicTranslations:false})
    : null;
  const diagramPoints = measurementTemplate?.points.filter(p=>p.report_visible!==false &&
    scopedMeasurement?.points.some(point=>point.point_id===p.point_id) &&
    inspectionResults.some(r=>r.item_key===p.point_id)) ?? [];
  const diagrams = (measurementTemplate?.views??[]).flatMap(view=>{
    const points=diagramPoints.filter(p=>p.view_key===view.view_key);
    return points.length ? [{view,points}] : [];
  });
  // 9. Assemble single canonical, locale-neutral frozen facts JSON
  factsPayload = {
    schema_version: REPORT_FACT_SCHEMA_VERSION,
    report_kind: input.report_kind,
    business_report_code: br.report_code,
    studio_light_description: studioLightDescription,
    scope: {
      org_id: line.org_id,
      order_id: line.order_id,
      order_public_no: line.public_no,
      order_line_id: line.id,
      compiled_batch_id: batch?.id ?? null,
      compiled_batch_code: batch?.batch_code ?? null,
      service_group_id: resolvedServiceGroupId,
      warehouse_id: warehouseId,
      category_slug: line.category_slug,
      offer_sku_code: line.offer_sku_code,
      template_key: line.template_key,
      template_version: line.template_version,
    },
    sampling_disclosure: {
      plan_version_id: samplingPlan?.id ?? null,
      plan_version: samplingPlan?.plan_version ?? null,
      selection_method: samplingPlan?.selection_method ?? "full",
      selection_seed: samplingPlan?.selection_seed ?? null,
      declared_qty: declaredQty,
      arrived_physical_qty: arrivedQty,
      identified_ready_qty: identifiedQty,
      purchased_base_qty: samplingPlan?.purchased_base_qty ?? line.quantity,
      selected_for_inspection_qty: selectedQty,
      uninspected_custody_only_qty: uninspectedQty,
      is_partial_sampling: uninspectedQty > 0,
      inspected_item_codes: inspectedItemCodes,
      uninspected_custody_items: uninspectedCustodyItems,
      uninspected_custody_policy: samplingPlan?.uninspected_custody_policy ?? {},
    },
    tasks: tasks.map((t) => ({
      id: t.id,
      state: t.state,
      warehouse_item_id: t.warehouse_item_id,
      item_code: t.item_code,
      ...(t.carton_code ? { carton_code: t.carton_code } : {}),
      group_id: t.group_id,
      compiled_modules: [...(t.compiled_modules ?? [])].sort(),
      ...(t.functional_test_groups.length ? { functional_test_groups: t.functional_test_groups } : {}),
      ...(scopedMeasurement && t.compiled_modules?.includes("M02") ? {
        measurement_scope: {
          option_code: scopedMeasurement.option_code,
          point_ids: scopedMeasurement.points.map(point => point.point_id),
          template_version_id: scopedMeasurement.template_version_id,
        },
      } : {}),
      ...(scopedWeighing && t.compiled_modules?.includes("M05") ? {
        weighing_execution: {
          option_code: scopedWeighing.option_code,
          check_key: scopedWeighing.check.key,
          unit: scopedWeighing.check.unit,
          knowledge_check_version: scopedWeighing.knowledge_check_version,
        },
      } : {}),
      ...(typeof t.declared_fields?.declared_variant_id === "string" ? {
        declared_variant: {
          id: t.declared_fields.declared_variant_id,
          sku_code: t.declared_fields.sku_code ?? null,
          color: t.declared_fields.color_declared ?? null,
          size: t.declared_fields.size_label ?? null,
        },
      } : {}),
    })),
    inspection_results: inspectionResults,
    ...(diagrams.length?{measurement_diagrams:diagrams}:{}),
    ...(visualObservations.length || specialObservations.length || additionalObservations.length
      ? { visual_observations:[...visualObservations,...specialObservations,...additionalObservations] } : {}),
    ...(commercialPhotos.length ? { commercial_photos: commercialPhotos } : {}),
    defects,
    ...(commercialVideos.length ? { commercial_videos:commercialVideos } : {}),
    evidence_index: evidenceIndex,
    ...(comparisonSection ? { comparison: comparisonSection } : {}),
    ...(goldenSection ? { golden_benchmark: goldenSection } : {}),
  };

  }
  const factHash = sha256Canonical(factsPayload);
  const localeConfig = revised ? {report_locale_set:revised.report_locale_set as ReportLocale[],
    primary_report_locale:revised.primary_report_locale as ReportLocale,locale_set_source:revised.locale_set_source} : await resolveOrderReportLocaleSet(
    db,
    line.order_id,
    line.commercial_snapshot,
  );

  // 10. Supersede previous frozen fact version (if any) & insert new frozen fact version
  const nextFactVersion = (br.current_fact_version ?? 0) + 1;
  const newFactVersionId = uuid();

  const priorFrozen = (
    await db.query<{ id: string }>(
      `SELECT id FROM report_fact_versions
       WHERE business_report_id = $1 AND status = 'frozen'
       FOR UPDATE`,
      [br.id],
    )
  ).rows[0];

  // The report lock serializes two different idempotency keys. A reinspection
  // reuses a frozen fact only after live authorization and original SHA checks.
  // The fact includes the exact case, source release and task revisions, so
  // a QA return followed by another submission still produces a new edition.
  if(priorFrozen && revised && input.reinspection_case_id) {
    const same=(await db.query<{
      id:string;business_report_id:string;fact_version:number;fact_hash:string;
      report_locale_set:ReportLocale[];primary_report_locale:ReportLocale;locale_set_source:string;status:string;
    }>(`select f.* from report_fact_versions f where f.id=$1 and f.business_report_id=$2
          and f.status='frozen' and f.fact_version=$3 and f.fact_hash=$4 and f.facts=$5::jsonb
          and f.facts#>>'{reinspection,case_id}'=$6 and f.facts#>>'{reinspection,source_release_id}'=$7`,
      [priorFrozen.id,br.id,br.current_fact_version,factHash,canonicalJson(factsPayload),
       input.reinspection_case_id,revised.affected_release_id])).rows[0];
    if(same) {
      const variants=(await db.query<Record<string,unknown>>(
        `select * from report_language_variants where fact_version_id=$1 and render_status<>'superseded'
           order by locale,artifact_kind`,[same.id])).rows;
      return {business_report:br,fact_version:same,variants,reused_reinspection:true};
    }
  }

  if (priorFrozen) {
    // Cancel active render jobs on soon-to-be-superseded variants first so workers never spin on immutable variants
    await db.query(
      `UPDATE report_render_jobs
       SET status = 'cancelled',
           completed_at = now(),
           updated_at = now()
       WHERE variant_id IN (
         SELECT id FROM report_language_variants
         WHERE fact_version_id = $1 AND published_at IS NULL AND render_status <> 'superseded'
       )
         AND status IN ('queued', 'claimed')`,
      [priorFrozen.id],
    );
    // Supersede live non-published variants on prior fact version
    await db.query(
      `UPDATE report_language_variants
       SET render_status = 'superseded', superseded_at = now(), updated_at = now()
       WHERE fact_version_id = $1 AND published_at IS NULL AND render_status <> 'superseded'`,
      [priorFrozen.id],
    );
    await db.query(
      `UPDATE report_fact_versions
       SET status = 'superseded', superseded_at = now()
       WHERE id = $1`,
      [priorFrozen.id],
    );
  }

  const templateSemVer = revised?.template_semantic_version ?? input.template_semantic_version ?? DEFAULT_TEMPLATE_SEMANTIC_VERSION;
  const renderTplVer = input.render_template_version ?? templateSemVer;

  const factVersionRow = await one<{
    id: string;
    business_report_id: string;
    fact_version: number;
    fact_hash: string;
    report_locale_set: ReportLocale[];
    primary_report_locale: ReportLocale;
    locale_set_source: string;
    status: string;
  }>(
    db,
    `INSERT INTO report_fact_versions (
       id, business_report_id, org_id, fact_version, schema_version,
       generator_version, template_semantic_version, facts, fact_hash,
       report_locale_set, primary_report_locale, locale_set_source,
       status, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::text[],$11,$12,'frozen',$13)
     RETURNING *`,
    [
      newFactVersionId,
      br.id,
      line.org_id,
      nextFactVersion,
      REPORT_FACT_SCHEMA_VERSION,
      REPORT_GENERATOR_VERSION,
      templateSemVer,
      canonicalJson(factsPayload),
      factHash,
      localeConfig.report_locale_set,
      localeConfig.primary_report_locale,
      localeConfig.locale_set_source,
      actor.id,
    ],
  );

  // Back-link superseded_by on prior frozen version (only status/superseded_at/superseded_by allowed before becoming superseded;
  // note: guard_report_fact_versions_immutable blocks updates once OLD.status = 'superseded', so keep superseded_by link via separate check?
  // Because priorFrozen is already marked 'superseded', we skip mutating it further — the fact_version sequence strictly links them.)

  await db.query(
    `UPDATE report_business_reports
     SET current_fact_version = $2, updated_at = now()
     WHERE id = $1`,
    [br.id, nextFactVersion],
  );

  if (priorFrozen) {
    await db.query(
      `UPDATE report_qa_reviews
       SET invalidated_at = now(),
           invalidation_reason = 'superseded_by_new_fact_version',
           invalidated_by_fact_version_id = $2
       WHERE fact_version_id = $1 AND invalidated_at IS NULL`,
      [priorFrozen.id, newFactVersionId],
    );
  }

  // 11. Seed independent per-locale × per-artifact_kind language variants
  const terminologyVersions = input.terminology_versions ?? { glossary: "v1" };
  const terminologyHash = sha256Canonical(terminologyVersions);
  const artifactKinds: ReportArtifactKind[] = Array.from(
    new Set(input.artifact_kinds ?? ["pdf", "online_document"]),
  );
  const translatableItems = extractTranslatableItemsFromFacts(factsPayload);

  const variants: Array<Record<string, unknown>> = [];
  for (const locale of localeConfig.report_locale_set) {
    const suppliedForLocale = input.locale_translations?.[locale] ?? [];
    const transState = buildLocaleTranslationState(locale, translatableItems, suppliedForLocale);

    for (const artifactKind of artifactKinds) {
      const variantRow = await one(
        db,
        `INSERT INTO report_language_variants (
           id, business_report_id, fact_version_id, org_id, locale, artifact_kind,
           generation_revision, origin, render_template_version,
           terminology_versions, terminology_hash,
           translation_snapshot, translation_snapshot_hash,
           blockers, render_status, qa_status, requested_by
         ) VALUES ($1,$2,$3,$4,$5,$6,1,'initial_delivery',$7,$8::jsonb,$9,$10::jsonb,$11,$12::jsonb,$13,'not_ready',$14)
         RETURNING *`,
        [
          uuid(),
          br.id,
          newFactVersionId,
          line.org_id,
          locale,
          artifactKind,
          renderTplVer,
          canonicalJson(terminologyVersions),
          terminologyHash,
          canonicalJson(transState.translation_snapshot),
          transState.translation_snapshot_hash,
          canonicalJson(transState.blockers),
          transState.render_status,
          actor.id,
        ],
      );
      variants.push(variantRow);
    }
  }

  await audit(db, actor, "report_facts_frozen", "report_fact_versions", newFactVersionId, {
    business_report_id: br.id,
    report_code: br.report_code,
    report_kind: input.report_kind,
    fact_version: nextFactVersion,
    fact_hash: factHash,
    report_locale_set: localeConfig.report_locale_set,
    variant_count: variants.length,
  });

  return {
    business_report: { ...br, current_fact_version: nextFactVersion },
    fact_version: factVersionRow,
    variants,
  };
}

export async function getReportFactsOverview(
  db: DB,
  actor: Actor,
  businessReportId: string,
) {
  await requireStaffPermission(db, actor, "report.facts_read");
  const { businessReport, warehouseId } = await resolveBusinessReportScope(db, businessReportId);
  await assertWarehouseAccess(db, actor, warehouseId);

  const factVersions = (
    await db.query(
      `SELECT * FROM report_fact_versions
       WHERE business_report_id = $1
       ORDER BY fact_version DESC`,
      [businessReport.id],
    )
  ).rows;

  const variants = (
    await db.query(
      `SELECT * FROM report_language_variants
       WHERE business_report_id = $1
       ORDER BY fact_version_id DESC, locale ASC, artifact_kind ASC, generation_revision DESC`,
      [businessReport.id],
    )
  ).rows;

  const variantIds = variants.map((v) => String(v.id));
  const renderJobs =
    variantIds.length > 0
      ? (
          await db.query(
            `SELECT * FROM report_render_jobs
             WHERE variant_id = ANY($1::uuid[])
             ORDER BY created_at DESC, attempt_no DESC`,
            [variantIds],
          )
        ).rows
      : [];

  return {
    business_report: businessReport,
    fact_versions: factVersions,
    variants,
    render_jobs: renderJobs,
  };
}

export async function listOrderBusinessReports(db: DB, actor: Actor, orderId: string) {
  await requireStaffPermission(db, actor, "report.facts_read");
  const ord = (
    await db.query<{ id: string; org_id: string; public_no: string }>(
      `SELECT id, org_id, public_no FROM orders WHERE id = $1`,
      [orderId],
    )
  ).rows[0];
  guard(ord, "NOT_FOUND", `Order '${orderId}' not found.`, 404);

  const reports = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      order_line_id: string;
      compiled_batch_id: string | null;
      report_kind: ReportKind;
      report_code: string;
      current_fact_version: number | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT * FROM report_business_reports
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC`,
      [orderId],
    )
  ).rows;

  if (reports.length === 0) {
    const orderWarehouseId = await resolveOrderWarehouseScope(db, ord.id);
    await assertWarehouseAccess(db, actor, orderWarehouseId);
  }

  const filtered: Array<Record<string, unknown>> = [];
  for (const br of reports) {
    const { warehouseId } = await resolveOrderLineScope(db, br.order_line_id, br.compiled_batch_id);
    await assertWarehouseAccess(db, actor, warehouseId);
    const currentFact = (
      await db.query(
        `SELECT id, fact_version, fact_hash, report_locale_set, primary_report_locale, locale_set_source, status, created_at
         FROM report_fact_versions
         WHERE business_report_id = $1 AND status = 'frozen'
         LIMIT 1`,
        [br.id],
      )
    ).rows[0] ?? null;

    const liveVariants = currentFact
      ? (
          await db.query(
            `SELECT id, locale, artifact_kind, generation_revision, origin, render_status,
                    qa_status, candidate_sha256, published_sha256, published_at, blockers
             FROM report_language_variants
             WHERE fact_version_id = $1 AND render_status <> 'superseded'
             ORDER BY locale ASC, artifact_kind ASC`,
            [currentFact.id],
          )
        ).rows
      : [];

    filtered.push({
      ...br,
      current_fact: currentFact,
      live_variants: liveVariants,
    });
  }

  return {
    order_id: ord.id,
    order_public_no: ord.public_no,
    business_reports: filtered,
  };
}

export async function requestSupplementalReportLocale(
  db: DB,
  actor: Actor,
  businessReportId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.locale_supplement");
  const input = supplementReportLocaleSchema.parse(rawInput);

  const { businessReport, warehouseId } = await resolveBusinessReportScope(db, businessReportId);
  await assertWarehouseAccess(db, actor, warehouseId);
  await lock(db, `report_supplement:${businessReport.id}`);

  const currentFact = (
    await db.query<{
      id: string;
      fact_version: number;
      fact_hash: string;
      facts: Record<string, unknown>;
      template_semantic_version: string;
    }>(
      `SELECT id, fact_version, fact_hash, facts, template_semantic_version
       FROM report_fact_versions
       WHERE business_report_id = $1 AND status = 'frozen'
       LIMIT 1`,
      [businessReport.id],
    )
  ).rows[0];
  guard(
    currentFact,
    "REPORT_FACTS_INCOMPLETE",
    "No frozen fact version exists on this business report to attach a supplemental locale.",
    409,
  );

  const artifactKinds: ReportArtifactKind[] = Array.from(
    new Set(input.artifact_kinds ?? ["pdf", "online_document"]),
  );

  const existingLive = (
    await db.query<{ id: string; artifact_kind: string }>(
      `SELECT id, artifact_kind FROM report_language_variants
       WHERE fact_version_id = $1 AND locale = $2 AND artifact_kind = ANY($3::text[])
         AND render_status <> 'superseded'`,
      [currentFact.id, input.locale, artifactKinds],
    )
  ).rows;
  guard(
    existingLive.length === 0,
    "REPORT_LOCALE_ALREADY_EXISTS",
    `Locale '${input.locale}' already has live variant(s) on frozen fact version v${currentFact.fact_version}.`,
    409,
  );

  const translatableItems = extractTranslatableItemsFromFacts(currentFact.facts);
  const transState = buildLocaleTranslationState(
    input.locale,
    translatableItems,
    input.translations ?? [],
  );
  const terminologyVersions = input.terminology_versions ?? { glossary: "v1" };
  const terminologyHash = sha256Canonical(terminologyVersions);
  const renderTplVer = input.render_template_version ?? currentFact.template_semantic_version;

  const createdVariants: Array<Record<string, unknown>> = [];
  for (const artifactKind of artifactKinds) {
    const nextGenRev = (
      await one<{ v: number }>(
        db,
        `SELECT COALESCE(MAX(generation_revision), 0)::int + 1 AS v
         FROM report_language_variants
         WHERE fact_version_id = $1 AND locale = $2 AND artifact_kind = $3`,
        [currentFact.id, input.locale, artifactKind],
      )
    ).v;

    const row = await one(
      db,
      `INSERT INTO report_language_variants (
         id, business_report_id, fact_version_id, org_id, locale, artifact_kind,
         generation_revision, origin, render_template_version,
         terminology_versions, terminology_hash,
         translation_snapshot, translation_snapshot_hash,
         blockers, render_status, qa_status, requested_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'supplemental_request',$8,$9::jsonb,$10,$11::jsonb,$12,$13::jsonb,$14,'not_ready',$15)
       RETURNING *`,
      [
        uuid(),
        businessReport.id,
        currentFact.id,
        businessReport.org_id,
        input.locale,
        artifactKind,
        nextGenRev,
        renderTplVer,
        canonicalJson(terminologyVersions),
        terminologyHash,
        canonicalJson(transState.translation_snapshot),
        transState.translation_snapshot_hash,
        canonicalJson(transState.blockers),
        transState.render_status,
        actor.id,
      ],
    );
    createdVariants.push(row);
  }

  await audit(db, actor, "report_locale_supplemented", "report_business_reports", businessReport.id, {
    fact_version_id: currentFact.id,
    fact_hash: currentFact.fact_hash,
    locale: input.locale,
    artifact_kinds: artifactKinds,
  });

  return {
    business_report_id: businessReport.id,
    fact_version_id: currentFact.id,
    fact_hash: currentFact.fact_hash,
    locale: input.locale,
    variants: createdVariants,
  };
}

export async function resolveVariantWithScope(db: DB, variantId: string) {
  const variant = (
    await db.query<{
      id: string;
      business_report_id: string;
      fact_version_id: string;
      org_id: string;
      locale: ReportLocale;
      artifact_kind: ReportArtifactKind;
      generation_revision: number;
      origin: "initial_delivery" | "supplemental_request";
      render_template_version: string;
      terminology_versions: Record<string, string>;
      terminology_hash: string;
      translation_snapshot: Array<Record<string, unknown>>;
      translation_snapshot_hash: string;
      blockers: Array<Record<string, unknown>>;
      render_status: string;
      candidate_storage_object_id: string | null;
      candidate_sha256: string | null;
      page_count: number | null;
      rendered_at: string | null;
      qa_status: string;
      qa_reviewed_by: string | null;
      qa_reviewed_at: string | null;
      published_storage_object_id: string | null;
      published_sha256: string | null;
      published_at: string | null;
      requested_by: string;
    }>(`SELECT * FROM report_language_variants WHERE id = $1 FOR UPDATE`, [variantId])
  ).rows[0];
  guard(variant, "NOT_FOUND", `Report language variant '${variantId}' not found.`, 404);

  const { businessReport, warehouseId } = await resolveBusinessReportScope(
    db,
    variant.business_report_id,
  );
  const factVersion = await one<{
    id: string;
    fact_version: number;
    fact_hash: string;
    facts: Record<string, unknown>;
    status: string;
    created_by: string;
  }>(
    db,
    `SELECT id, fact_version, fact_hash, facts, status, created_by FROM report_fact_versions WHERE id = $1`,
    [variant.fact_version_id],
  );

  return { variant, businessReport, factVersion, warehouseId };
}

export async function assertReportQaSod(
  db: DB,
  actor: Actor,
  variant: { requested_by: string; business_report_id: string },
  factVersion: { created_by: string; facts: Record<string, unknown> },
  businessReport: { order_line_id: string; compiled_batch_id: string | null },
) {
  guard(
    variant.requested_by !== actor.id && factVersion.created_by !== actor.id,
    "REPORT_VARIANT_QA_SOD_VIOLATION",
    "Independent QA reviewer cannot review or publish a report variant/fact snapshot they created or requested (SoD violation).",
    403,
  );

  await requireIndependentReinspectionQa(db,actor,factVersion.facts);
  const factTasks = Array.isArray(factVersion.facts.tasks)
    ? (factVersion.facts.tasks as Array<Record<string, unknown>>)
    : [];
  const taskIdsFromFacts = factTasks
    .map((t) => (typeof t.id === "string" ? t.id : null))
    .filter((id): id is string => Boolean(id));

  let taskIds = taskIdsFromFacts;
  if (taskIds.length === 0) {
    const rows = (
      await db.query<{ id: string }>(
        businessReport.compiled_batch_id
          ? `SELECT id FROM inspection_tasks WHERE order_line_id = $1 AND compiled_batch_id = $2 AND state <> 'VOID'`
          : `SELECT id FROM inspection_tasks WHERE order_line_id = $1 AND state <> 'VOID'`,
        businessReport.compiled_batch_id
          ? [businessReport.order_line_id, businessReport.compiled_batch_id]
          : [businessReport.order_line_id],
      )
    ).rows;
    taskIds = rows.map((r) => r.id);
  }

  if (taskIds.length > 0) {
    const selfTaskHit = (
      await db.query(
        `SELECT 1 FROM inspection_tasks WHERE id = ANY($1::uuid[]) AND assignee_id = $2 LIMIT 1`,
        [taskIds, actor.id],
      )
    ).rowCount;
    guard(
      !selfTaskHit,
      "REPORT_VARIANT_QA_SOD_VIOLATION",
      "Inspector assigned to an inspected task cannot QA-approve or publish its report variant (SoD violation).",
      403,
    );

    const selfResultHit = (
      await db.query(
        `SELECT 1 FROM inspection_results WHERE task_id = ANY($1::uuid[]) AND recorded_by = $2 LIMIT 1`,
        [taskIds, actor.id],
      )
    ).rowCount;
    guard(
      !selfResultHit,
      "REPORT_VARIANT_QA_SOD_VIOLATION",
      "Inspector who recorded inspection results cannot QA-approve or publish the resulting report variant (SoD violation).",
      403,
    );

    const selfDefectHit = (
      await db.query(
        `SELECT 1 FROM inspection_defect_findings WHERE inspection_task_id = ANY($1::uuid[]) AND created_by = $2 LIMIT 1`,
        [taskIds, actor.id],
      )
    ).rowCount;
    guard(
      !selfDefectHit,
      "REPORT_VARIANT_QA_SOD_VIOLATION",
      "Inspector who authored defect findings cannot QA-approve or publish the resulting report variant (SoD violation).",
      403,
    );

    const selfPhotoEditHit = (
      await db.query(
        `SELECT 1 FROM evidence_photo_edit_versions
         WHERE inspection_task_id = ANY($1::uuid[])
           AND status <> 'qa_returned'
           AND (created_by = $2 OR updated_by = $2)
         LIMIT 1`,
        [taskIds, actor.id],
      )
    ).rowCount;
    guard(
      !selfPhotoEditHit,
      "REPORT_VARIANT_QA_SOD_VIOLATION",
      "Staff member who created or edited non-destructive evidence photos cannot QA-approve or publish the resulting report variant (SoD violation).",
      403,
    );
  }
}

export async function refreshVariantTranslations(
  db: DB,
  actor: Actor,
  variantId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.facts_freeze");
  const input = refreshVariantTranslationsSchema.parse(rawInput);
  if (!input.sync_locale) return refreshSingleTranslation(db,actor,variantId,input);

  // A single human correction must either update every requested representation
  // of this locale or none. Other locales, published files and past revisions stay immutable.
  await requireStaffPermission(db,actor,"report.render_enqueue");
  const {variant,warehouseId,factVersion}=await resolveVariantWithScope(db,variantId);
  await assertWarehouseAccess(db,actor,warehouseId);
  guard(factVersion.status==="frozen","REPORT_FACT_VERSION_STALE","Refresh the active report before editing.",409);
  const siblings=(await db.query<{id:string;translation_snapshot_hash:string}>(
    `SELECT id,translation_snapshot_hash FROM report_language_variants
      WHERE fact_version_id=$1 AND locale=$2 AND origin=$3 AND org_id=$4 AND business_report_id=$5
        AND render_status<>'superseded' AND published_at IS NULL ORDER BY id FOR UPDATE`,
    [variant.fact_version_id,variant.locale,variant.origin,variant.org_id,variant.business_report_id])).rows;
  guard(siblings.some(s=>s.id===variantId) && (!input.expected_translation_hash ||
    siblings.find(s=>s.id===variantId)?.translation_snapshot_hash===input.expected_translation_hash),
    "REPORT_VARIANT_IMMUTABLE","Translation changed or was published. Refresh the report.",409);
  const updates=[];
  for(const sibling of siblings) {
    const result=await refreshSingleTranslation(db,actor,sibling.id,input);
    guard(result.variant.render_status==="ready_to_render","REPORT_VARIANT_TRANSLATION_BLOCKED",
      "Complete the remaining translations before regenerating this language.",422);
    updates.push(result);
  }
  const jobs=[];
  for(const update of updates) jobs.push(await enqueueReportRenderJob(db,actor,String(update.variant.id)));
  return {...updates[siblings.findIndex(s=>s.id===variantId)],variants:updates.map(r=>r.variant),render_jobs:jobs};
}

async function refreshSingleTranslation(db:DB,actor:Actor,variantId:string,input:z.output<typeof refreshVariantTranslationsSchema>) {
  const { variant, factVersion, warehouseId } = await resolveVariantWithScope(db, variantId);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !variant.published_at && variant.render_status !== "superseded",
    "REPORT_VARIANT_IMMUTABLE",
    "Published or superseded report language variants are immutable.",
    409,
  );
  guard(
    variant.render_status !== "rendering",
    "REPORT_RENDER_JOB_ACTIVE",
    "Cannot modify translations while a render job is actively running.",
    409,
  );

  const translatableItems = extractTranslatableItemsFromFacts(factVersion.facts);
  const transState = buildLocaleTranslationState(
    variant.locale,
    translatableItems,
    input.translations,
  );
  const nextTerminology = input.terminology_versions ?? variant.terminology_versions;
  const nextTerminologyHash = sha256Canonical(nextTerminology);
  const nextTemplateVer = input.render_template_version ?? variant.render_template_version;

  // If a candidate artifact already exists, DB trigger freezes inputs on this row:
  // supersede it and allocate generation_revision + 1 on the SAME fact_version_id!
  // requested_by is immutable. A different translator needs a new revision even
  // before the first render, otherwise they could later approve their own text.
  if (variant.candidate_sha256 || variant.requested_by!==actor.id) {
    await db.query(
      `UPDATE report_render_jobs
       SET status = 'cancelled', completed_at = now(), updated_at = now()
       WHERE variant_id = $1 AND status IN ('queued', 'claimed')`,
      [variant.id],
    );
    await db.query(
      `UPDATE report_language_variants
       SET render_status = 'superseded', superseded_at = now(), updated_at = now()
       WHERE id = $1`,
      [variant.id],
    );
    const nextGenRev = variant.generation_revision + 1;
    const nextVariantId = uuid();
    const nextVariant = await one(
      db,
      `INSERT INTO report_language_variants (
         id, business_report_id, fact_version_id, org_id, locale, artifact_kind,
         generation_revision, origin, render_template_version,
         terminology_versions, terminology_hash,
         translation_snapshot, translation_snapshot_hash,
         blockers, render_status, qa_status, requested_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb,$13,$14::jsonb,$15,'not_ready',$16)
       RETURNING *`,
      [
        nextVariantId,
        variant.business_report_id,
        variant.fact_version_id,
        variant.org_id,
        variant.locale,
        variant.artifact_kind,
        nextGenRev,
        variant.origin,
        nextTemplateVer,
        canonicalJson(nextTerminology),
        nextTerminologyHash,
        canonicalJson(transState.translation_snapshot),
        transState.translation_snapshot_hash,
        canonicalJson(transState.blockers),
        transState.render_status,
        actor.id,
      ],
    );
    await db.query(
      `UPDATE report_qa_reviews
       SET invalidated_at = now(),
           invalidation_reason = 'superseded_by_new_generation_revision',
           invalidated_by_variant_id = $2
       WHERE variant_id = $1 AND invalidated_at IS NULL`,
      [variant.id, nextVariantId],
    );
    await db.query(
      `UPDATE report_qa_reviews r
       SET invalidated_at = now(),
           invalidation_reason = 'invalidated_by_locale_translation_update',
           invalidated_by_variant_id = $3
       FROM report_language_variants sib
       WHERE sib.id = r.variant_id
         AND sib.fact_version_id = $1
         AND sib.locale = $2
         AND sib.id <> $3
         AND sib.render_status <> 'superseded'
         AND sib.translation_snapshot_hash <> $4
         AND r.invalidated_at IS NULL`,
      [variant.fact_version_id, variant.locale, nextVariantId, transState.translation_snapshot_hash],
    );
    await db.query(
      `UPDATE report_language_variants
       SET qa_status = 'pending_qa', updated_at = now()
       WHERE fact_version_id = $1
         AND locale = $2
         AND id <> $3
         AND published_at IS NULL
         AND render_status <> 'superseded'
         AND qa_status = 'qa_approved'
         AND translation_snapshot_hash <> $4`,
      [variant.fact_version_id, variant.locale, nextVariantId, transState.translation_snapshot_hash],
    );
    await audit(db, actor, "report_variant_regenerated", "report_language_variants", String(nextVariant.id), {
      previous_variant_id: variant.id,
      generation_revision: nextGenRev,
      render_status: transState.render_status,
    });
    return { regenerated: true, variant: nextVariant };
  }

  const updated = await one(
    db,
    `UPDATE report_language_variants
     SET render_template_version = $2,
         terminology_versions = $3::jsonb,
         terminology_hash = $4,
         translation_snapshot = $5::jsonb,
         translation_snapshot_hash = $6,
         blockers = $7::jsonb,
         render_status = $8,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      variant.id,
      nextTemplateVer,
      canonicalJson(nextTerminology),
      nextTerminologyHash,
      canonicalJson(transState.translation_snapshot),
      transState.translation_snapshot_hash,
      canonicalJson(transState.blockers),
      transState.render_status,
    ],
  );
  await db.query(
    `UPDATE report_qa_reviews r
     SET invalidated_at = now(),
         invalidation_reason = 'invalidated_by_locale_translation_update',
         invalidated_by_variant_id = $3
     FROM report_language_variants sib
     WHERE sib.id = r.variant_id
       AND sib.fact_version_id = $1
       AND sib.locale = $2
       AND sib.id <> $3
       AND sib.render_status <> 'superseded'
       AND sib.translation_snapshot_hash <> $4
       AND r.invalidated_at IS NULL`,
    [variant.fact_version_id, variant.locale, variant.id, transState.translation_snapshot_hash],
  );
  await db.query(
    `UPDATE report_language_variants
     SET qa_status = 'pending_qa', updated_at = now()
     WHERE fact_version_id = $1
       AND locale = $2
       AND id <> $3
       AND published_at IS NULL
       AND render_status <> 'superseded'
       AND qa_status = 'qa_approved'
       AND translation_snapshot_hash <> $4`,
    [variant.fact_version_id, variant.locale, variant.id, transState.translation_snapshot_hash],
  );
  await audit(db, actor, "report_variant_translations_refreshed", "report_language_variants", variant.id, {
    render_status: transState.render_status,
    blocker_count: transState.blockers.length,
  });
  return { regenerated: false, variant: updated };
}

export async function enqueueReportRenderJob(
  db: DB,
  actor: Actor,
  variantId: string,
  rawInput: unknown = {},
) {
  await requireStaffPermission(db, actor, "report.render_enqueue");
  const input = enqueueRenderJobSchema.parse(rawInput ?? {});

  const { variant, factVersion, warehouseId } = await resolveVariantWithScope(db, variantId);
  await assertWarehouseAccess(db, actor, warehouseId);
  await lock(db, `report_render:${variant.id}`);

  guard(
    !variant.published_at && variant.render_status !== "superseded",
    "REPORT_VARIANT_IMMUTABLE",
    "Published or superseded variants cannot be rendered.",
    409,
  );
  guard(
    variant.render_status !== "pending_translation",
    "REPORT_VARIANT_TRANSLATION_BLOCKED",
    "Variant has unresolved translation blockers and cannot be queued for rendering.",
    422,
  );

  // If an active (queued/claimed) render job already exists, return it idempotently
  const activeJob = (
    await db.query(
      `SELECT * FROM report_render_jobs
       WHERE variant_id = $1 AND status IN ('queued', 'claimed')
       LIMIT 1`,
      [variant.id],
    )
  ).rows[0];
  if (activeJob) {
    return { replayed: true, job: activeJob, variant };
  }

  // If already rendered with the same inputs, return the succeeded job idempotently
  if (variant.render_status === "rendered") {
    const succeededJob = (
      await db.query(
        `SELECT * FROM report_render_jobs
         WHERE variant_id = $1 AND status = 'succeeded'
         ORDER BY attempt_no DESC LIMIT 1`,
        [variant.id],
      )
    ).rows[0];
    if (succeededJob) {
      return { replayed: true, job: succeededJob, variant };
    }
  }

  const nextAttempt = (
    await one<{ a: number }>(
      db,
      `SELECT COALESCE(MAX(attempt_no), 0)::int + 1 AS a
       FROM report_render_jobs WHERE variant_id = $1`,
      [variant.id],
    )
  ).a;

  const templateVer = input.render_template_version ?? variant.render_template_version;
  const idempotencyKey = sha256Canonical({
    variant_id: variant.id,
    input_fact_hash: factVersion.fact_hash,
    input_translation_hash: variant.translation_snapshot_hash,
    input_template_version: templateVer,
    attempt_no: nextAttempt,
  });

  const job = await one(
    db,
    `INSERT INTO report_render_jobs (
       id, variant_id, org_id, idempotency_key,
       input_fact_hash, input_translation_hash, input_template_version,
       attempt_no, status, requested_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9)
     RETURNING *`,
    [
      uuid(),
      variant.id,
      variant.org_id,
      idempotencyKey,
      factVersion.fact_hash,
      variant.translation_snapshot_hash,
      templateVer,
      nextAttempt,
      actor.id,
    ],
  );

  const updatedVariant = await one(
    db,
    `UPDATE report_language_variants
     SET render_status = 'rendering', updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [variant.id],
  );

  await audit(db, actor, "report_render_job_enqueued", "report_render_jobs", String(job.id), {
    variant_id: variant.id,
    attempt_no: nextAttempt,
    idempotency_key: idempotencyKey,
  });

  return { replayed: false, job, variant: updatedVariant };
}

export async function claimReportRenderJob(
  db: DB,
  actor: Actor,
  jobId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.render_enqueue");
  const input = claimRenderJobSchema.parse(rawInput);

  const job = (
    await db.query<{
      id: string;
      variant_id: string;
      status: string;
    }>(`SELECT id, variant_id, status FROM report_render_jobs WHERE id = $1 FOR UPDATE`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Render job '${jobId}' not found.`, 404);

  const { warehouseId } = await resolveVariantWithScope(db, job.variant_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !["succeeded", "failed", "cancelled"].includes(job.status),
    "REPORT_RENDER_JOB_TERMINAL",
    `Render job in terminal status '${job.status}' cannot be claimed.`,
    409,
  );
  guard(!await isGlobalMaintenancePaused(db), "WORKER_MAINTENANCE_PAUSED", "Report rendering is paused during maintenance.", 409);
  const lease = await claimReportRenderLease(db, job.id, input.worker_id, input.lease_seconds);
  return { ...lease.job, lease_token: lease.token };
}

export async function completeReportRenderJob(
  db: DB,
  actor: Actor,
  jobId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.render_enqueue");
  const input = completeRenderJobSchema.parse(rawInput);

  const job = (
    await db.query<{
      id: string;
      variant_id: string;
      org_id: string;
      status: string;
      worker_id: string | null;
    }>(`SELECT * FROM report_render_jobs WHERE id = $1 FOR UPDATE`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Render job '${jobId}' not found.`, 404);

  const { variant, warehouseId } = await resolveVariantWithScope(db, job.variant_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !["succeeded", "failed", "cancelled"].includes(job.status),
    "REPORT_RENDER_JOB_TERMINAL",
    `Render job in terminal status '${job.status}' cannot be completed.`,
    409,
  );
  guard(
    job.worker_id === input.worker_id && await hasCurrentReportRenderLease(job.id, input.lease_token, db),
    "STALE_QUEUE_LEASE",
    "Render completion requires the current, unexpired lease.",
    409,
  );
  if (variant.artifact_kind === "pdf") {
    guard(
      typeof input.page_count === "number" && input.page_count >= 1,
      "INVALID_REQUEST",
      "PDF render completion requires page_count >= 1.",
      422,
    );
  }

  const storageObj = (
    await db.query<{ id: string; org_id: string | null }>(
      `SELECT id, org_id FROM storage_objects WHERE id = $1`,
      [input.storage_object_id],
    )
  ).rows[0];
  guard(storageObj, "NOT_FOUND", `Storage object '${input.storage_object_id}' not found.`, 404);
  if (storageObj.org_id) {
    guard(
      storageObj.org_id === variant.org_id,
      "CROSS_TENANT_EVIDENCE_FORBIDDEN",
      "Rendered storage object belongs to a different organization.",
      403,
    );
  }

  const completedJob = await one(
    db,
    `UPDATE report_render_jobs
     SET status = 'succeeded',
         completed_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [job.id],
  );

  const updatedVariant = await one(
    db,
    `UPDATE report_language_variants
     SET render_status = 'rendered',
         candidate_storage_object_id = $2,
         candidate_sha256 = $3,
         page_count = $4,
         rendered_at = now(),
         qa_status = 'pending_qa',
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [variant.id, input.storage_object_id, input.sha256, input.page_count ?? null],
  );

  await audit(db, actor, "report_render_job_succeeded", "report_render_jobs", job.id, {
    variant_id: variant.id,
    candidate_sha256: input.sha256,
    page_count: input.page_count ?? null,
  });

  return { job: completedJob, variant: updatedVariant };
}

export async function failReportRenderJob(
  db: DB,
  actor: Actor,
  jobId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "report.render_enqueue");
  const input = failRenderJobSchema.parse(rawInput);

  const job = (
    await db.query<{
      id: string;
      variant_id: string;
      status: string;
      worker_id: string | null;
    }>(`SELECT * FROM report_render_jobs WHERE id = $1 FOR UPDATE`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Render job '${jobId}' not found.`, 404);

  const { variant, warehouseId } = await resolveVariantWithScope(db, job.variant_id);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !["succeeded", "failed", "cancelled"].includes(job.status),
    "REPORT_RENDER_JOB_TERMINAL",
    `Render job in terminal status '${job.status}' cannot be failed.`,
    409,
  );
  guard(
    job.worker_id === input.worker_id && await hasCurrentReportRenderLease(job.id, input.lease_token, db),
    "STALE_QUEUE_LEASE",
    "Render failure requires the current, unexpired lease.",
    409,
  );

  const failedJob = await one(
    db,
    `UPDATE report_render_jobs
     SET status = 'failed',
         failure_stage = $2,
         error_code = $3,
         error_message = $4,
         completed_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [job.id, input.failure_stage, input.error_code, input.error_message],
  );

  const updatedVariant = await one(
    db,
    `UPDATE report_language_variants
     SET render_status = 'render_failed',
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [variant.id],
  );

  await audit(db, actor, "report_render_job_failed", "report_render_jobs", job.id, {
    variant_id: variant.id,
    failure_stage: input.failure_stage,
    error_code: input.error_code,
  });

  return { job: failedJob, variant: updatedVariant };
}

export async function reviewReportVariantQa(
  db: DB,
  actor: Actor,
  variantId: string,
  rawInput: unknown,
) {
  const input = reviewVariantQaSchema.parse(rawInput);
  await requireStaffPermission(db, actor, input.decision === "return" ? "qc.qa_reject" : "qc.qa_approve");

  const { variant, businessReport, factVersion, warehouseId } = await resolveVariantWithScope(db, variantId);
  await assertWarehouseAccess(db, actor, warehouseId);

  guard(
    !variant.published_at && variant.render_status !== "superseded",
    "REPORT_VARIANT_IMMUTABLE",
    "Published or superseded variants cannot be QA-reviewed.",
    409,
  );
  guard(
    factVersion.status === "frozen",
    "REPORT_FACT_VERSION_STALE",
    "Cannot QA-review a variant belonging to a superseded fact version.",
    409,
  );
  guard(
    variant.render_status === "rendered" && Boolean(variant.candidate_sha256) && Boolean(variant.candidate_storage_object_id),
    "REPORT_FACTS_INCOMPLETE",
    "Only rendered variants with a candidate artifact can undergo QA review.",
    409,
  );
  await assertReportQaSod(db, actor, variant, factVersion, businessReport);

  if (input.decision === "approve" && businessReport.report_kind === "sample_comparison") {
    assertSampleComparisonPublishable(factVersion.facts as Record<string, unknown>);
  }
  if (input.decision === "approve" && businessReport.report_kind === "golden_sample_matching") {
    assertGoldenMatchingPublishable(factVersion.facts as Record<string, unknown>);
  }

  const latestArtifact = (
    await db.query<{
      id: string;
      template_version_id: string;
      source_document_hash: string;
      output_sha256: string;
      storage_object_id: string;
    }>(
      `SELECT id, template_version_id, source_document_hash, output_sha256, storage_object_id
       FROM report_render_artifacts
       WHERE variant_id = $1 AND fact_version_id=$2 AND business_report_id=$3
         AND artifact_kind=$4 AND locale=$5 AND org_id=$6
       ORDER BY created_at DESC
       LIMIT 1`,
      [variant.id, factVersion.id, businessReport.id, variant.artifact_kind, variant.locale, variant.org_id],
    )
  ).rows[0] ?? null;

  if (input.decision === "approve") {
    guard(
      !Array.isArray(variant.blockers) || variant.blockers.length === 0,
      "REPORT_TRANSLATION_BLOCKERS_OPEN",
      "Resolve all translation blockers on this language variant before QA approval.",
      409,
    );
    const openReturns =
      (
        await db.query<{ count: number }>(
          `SELECT count(*)::int AS count
           FROM report_qa_return_items ri
           WHERE ${pendingQaReturnSql("$1")}
             AND (ri.variant_id = $2 OR ri.locale IS NULL OR ri.locale = $3)`,
          [factVersion.id, variant.id, variant.locale],
        )
      ).rows[0]?.count ?? 0;
    guard(
      openReturns === 0,
      "REPORT_QA_RETURNS_OPEN",
      "Resolve all open targeted QA return items on this variant/locale before approval.",
      409,
    );
    guard(latestArtifact, "REPORT_FACTS_INCOMPLETE", "A real render artifact is required before QA approval.", 409);
    {
      guard(
        latestArtifact.output_sha256 === variant.candidate_sha256 &&
          latestArtifact.storage_object_id === variant.candidate_storage_object_id,
        "REPORT_QA_DRIFT_DETECTED",
        "Rendered artifact digest no longer matches the variant candidate SHA-256.",
        409,
      );
      const { computeExpectedSourceDocumentHashForVariant } = await import("./report-renderer");
      const expectedDoc = await computeExpectedSourceDocumentHashForVariant(
        db,
        variant.id,
        latestArtifact.template_version_id,
      );
      guard(
        expectedDoc.source_document_hash === latestArtifact.source_document_hash &&
          expectedDoc.fact_hash === factVersion.fact_hash &&
          expectedDoc.translation_snapshot_hash === variant.translation_snapshot_hash,
        "REPORT_QA_DRIFT_DETECTED",
        "Variant inputs drifted after candidate rendering; re-render candidate before QA approval.",
        409,
      );
      const opened = await db.query(`SELECT 1 FROM report_review_artifact_reads
        WHERE render_artifact_id=$1 AND reviewer_id=$2 AND output_sha256=$3`,
        [latestArtifact.id, actor.id, latestArtifact.output_sha256]);
      guard(opened.rowCount && input.candidate_sha256 === latestArtifact.output_sha256 &&
        input.render_artifact_id === latestArtifact.id, "REPORT_LOCALE_QA_INCOMPLETE",
        "Open and verify this exact candidate before approving its SHA-256.",409);
    }
  }

  const nextQaStatus = input.decision === "approve" ? "qa_approved" : "qa_returned";
  const updated = await one(
    db,
    `UPDATE report_language_variants
     SET qa_status = $2,
         qa_reviewed_by = $3,
         qa_reviewed_at = now(),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [variant.id, nextQaStatus, actor.id],
  );

  await db.query(
    `UPDATE report_qa_reviews
     SET invalidated_at = now(),
         invalidation_reason = 'superseded_by_newer_qa_review',
         invalidated_by_variant_id = $2
     WHERE variant_id = $1 AND invalidated_at IS NULL`,
    [variant.id, variant.id],
  );

  const qaReview = await one(
    db,
    `INSERT INTO report_qa_reviews (
       id, org_id, business_report_id, fact_version_id, variant_id,
       render_artifact_id, locale, artifact_kind, fact_hash, candidate_sha256,
       source_document_hash, translation_snapshot_hash, template_version_id,
       decision, checklist, verified_item_keys, notes, reviewer_id, requested_by_snapshot
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::text[],$17,$18,$19)
     RETURNING *`,
    [
      uuid(),
      variant.org_id,
      variant.business_report_id,
      variant.fact_version_id,
      variant.id,
      latestArtifact?.id ?? null,
      variant.locale,
      variant.artifact_kind,
      factVersion.fact_hash,
      variant.candidate_sha256,
      latestArtifact?.source_document_hash ?? null,
      variant.translation_snapshot_hash,
      latestArtifact?.template_version_id ?? null,
      input.decision,
      canonicalJson(input.checklist ?? {}),
      input.verified_item_keys ?? [],
      input.note ?? null,
      actor.id,
      variant.requested_by,
    ],
  );

  await audit(db, actor, "report_variant_qa_reviewed", "report_language_variants", variant.id, {
    decision: input.decision,
    qa_status: nextQaStatus,
    qa_review_id: qaReview.id,
    candidate_sha256: variant.candidate_sha256,
    note: input.note ?? null,
  });

  return { ...updated, qa_review: qaReview };
}

export async function publishReportVariant(
  db: DB,
  actor: Actor,
  variantId: string,
  rawInput: unknown = {},
) {
  await requireStaffPermission(db, actor, "qc.report_publish");
  publishVariantSchema.parse(rawInput ?? {});
  const { variant, warehouseId } = await resolveVariantWithScope(db, variantId);
  await assertWarehouseAccess(db, actor, warehouseId);
  // Compatibility route only. No single-file action can transition a
  // candidate to published, even when one of several locales is approved.
  guard(variant.published_at && variant.published_sha256 && (await db.query(
    `SELECT 1 FROM report_publish_releases r
      WHERE r.business_report_id=$1 AND r.fact_version_id=$2
        AND r.published_variants_manifest @> jsonb_build_array(jsonb_build_object(
          'variant_id',$3::uuid,'sha256',$4::text))`,
    [variant.business_report_id, variant.fact_version_id, variant.id, variant.published_sha256],
  )).rowCount, "REPORT_LOCALE_QA_INCOMPLETE",
    "Individual publishing is disabled. Complete independent QA and use the atomic report release.",409);
  return variant;
}
