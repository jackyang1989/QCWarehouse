import { sizeChartOrderSql } from "./instruction-scope";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, hash, lock, one, organization, Problem, role, uuid, type Actor } from "./common";
import { enqueueOcrJob } from "./ocr";
import type { OcrRawBlock } from "./ocr-parser";
import {
  analyzeSizeChartRows,
  parsePurchaseEvidenceCandidates,
  parseSizeChartTableText,
  type EvaluationMode,
  type MeasurementBasis,
  type SizeChartSpecRow,
  type SizeChartUnit,
  type StretchState,
  type ToleranceSource,
} from "./size-chart-parser";

export const sizeChartRowInputSchema = z.object({
  row_id: z.string().trim().min(1).max(64).optional(),
  sku_ref: z.string().trim().max(120).nullable().optional(),
  size_label: z.string().trim().min(1).max(40),
  item_index: z.number().int().min(1).max(1000).nullable().optional(),
  point_code: z.string().trim().min(1).max(64),
  point_label: z.string().trim().min(1).max(160),
  measurement_method: z.string().trim().max(240).optional(),
  circumference_mode: z.enum(["flat_half", "full_circumference", "linear"]).default("linear"),
  stretch_state: z.enum(["natural_relaxed", "stretched", "both_recorded"]).default("natural_relaxed"),
  unit: z.enum(["cm", "inch"]).default("cm"),
  target_value: z.number().min(0).max(10000).nullable().optional(),
  tolerance_plus: z.number().min(0).max(500).nullable().optional(),
  tolerance_minus: z.number().min(0).max(500).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  low_confidence_flag: z.boolean().optional(),
  semantic_conflict_flag: z.boolean().optional(),
  conflict_reason: z.string().max(400).nullable().optional(),
  human_verified: z.boolean().optional(),
});

export const createSizeChartDraftSchema = z.object({
  service_group_id: z.string().uuid().optional(),
  order_id: z.string().uuid().optional(),
  spec_code: z.string().trim().min(2).max(100).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  source_kind: z.enum(["manual", "csv_paste", "ocr_assisted", "history_reuse", "template_default"]),
  source_media_id: z.string().uuid().optional(),
  source_storage_object_id: z.string().uuid().optional(),
  source_ocr_job_id: z.string().uuid().optional(),
  reuse_spec_version_id: z.string().uuid().optional(),
  measurement_template_id: z.string().uuid().optional(),
  raw_table_text: z.string().max(50000).optional(),
  evaluation_mode: z.enum(["record_actual_only", "spec_with_tolerance"]).optional(),
  unit: z.enum(["cm", "inch"]).optional(),
  measurement_basis: z.enum(["garment_flat", "garment_full_circumference", "body_size_reference"]).optional(),
  body_size_conversion_confirmed: z.boolean().optional(),
  stretch_state: z.enum(["natural_relaxed", "stretched", "both_recorded"]).optional(),
  tolerance_source: z.enum(["none", "customer_provided", "platform_suggested_confirmed"]).optional(),
  rows: z.array(sizeChartRowInputSchema).max(500).optional(),
});

export const updateSizeChartDraftSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  evaluation_mode: z.enum(["record_actual_only", "spec_with_tolerance"]).optional(),
  unit: z.enum(["cm", "inch"]).optional(),
  measurement_basis: z.enum(["garment_flat", "garment_full_circumference", "body_size_reference"]).optional(),
  body_size_conversion_confirmed: z.boolean().optional(),
  stretch_state: z.enum(["natural_relaxed", "stretched", "both_recorded"]).optional(),
  tolerance_source: z.enum(["none", "customer_provided", "platform_suggested_confirmed"]).optional(),
  suggested_tolerance_confirmed: z.boolean().optional(),
  rows: z.array(sizeChartRowInputSchema).max(500).optional(),
});

export const confirmSizeChartSpecSchema = z.object({
  evaluation_mode: z.enum(["record_actual_only", "spec_with_tolerance"]).optional(),
  unit: z.enum(["cm", "inch"]).optional(),
  measurement_basis: z.enum(["garment_flat", "garment_full_circumference", "body_size_reference"]).optional(),
  body_size_conversion_confirmed: z.boolean().optional(),
  suggested_tolerance_confirmed: z.boolean().optional(),
  confirm_flagged_rows: z.boolean().optional(),
});

export const attachPurchaseMaterialSchema = z.object({
  service_group_id: z.string().uuid().optional(),
  order_id: z.string().uuid().optional(),
  material_kind: z.enum(["screenshot", "pdf", "text_note", "multi_supplier_bundle"]).optional(),
  media_id: z.string().uuid().optional(),
  storage_object_id: z.string().uuid().optional(),
  original_filename: z.string().trim().max(240).optional(),
  customer_note: z.string().trim().max(2000).optional(),
  run_ocr: z.boolean().optional(),
});

export const confirmPurchaseMaterialSchema = z.object({
  supplier_names: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  platform_order_nos: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  tracking_nos: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  special_notes: z.string().trim().max(2000).optional(),
  confirmed_lines: z
    .array(
      z.object({
        label_text: z.string().trim().min(1).max(200),
        color: z.string().trim().max(80).nullable().optional(),
        size: z.string().trim().max(40).nullable().optional(),
        quantity: z.number().int().min(1).max(99999).optional(),
        sku_ref: z.string().trim().max(120).nullable().optional(),
      }),
    )
    .max(200)
    .optional(),
  apply_hints_to_group: z.boolean().optional(),
  warehouse_visible: z.boolean().optional(),
});

function normalizeRows(
  rawRows: Array<z.infer<typeof sizeChartRowInputSchema>>,
  defaultUnit: SizeChartUnit,
): SizeChartSpecRow[] {
  return rawRows.map((r, i) => ({
    row_id: r.row_id ?? `r_${i + 1}`,
    sku_ref: r.sku_ref?.trim() || null,
    size_label: r.size_label.trim(),
    item_index: r.item_index ?? null,
    point_code: r.point_code.trim(),
    point_label: r.point_label.trim(),
    measurement_method: r.measurement_method?.trim() || "linear_flat",
    circumference_mode: r.circumference_mode ?? "linear",
    stretch_state: r.stretch_state ?? "natural_relaxed",
    unit: r.unit ?? defaultUnit,
    target_value: r.target_value ?? null,
    tolerance_plus: r.tolerance_plus ?? null,
    tolerance_minus: r.tolerance_minus ?? null,
    confidence: r.confidence ?? null,
    low_confidence_flag: Boolean(r.low_confidence_flag),
    semantic_conflict_flag: Boolean(r.semantic_conflict_flag),
    conflict_reason: r.conflict_reason ?? null,
    human_verified: r.human_verified ?? false,
  }));
}

function canonicalSpecSha256(payload: {
  spec_code: string;
  version_no: number;
  title: string;
  unit: string;
  measurement_basis: string;
  stretch_state: string;
  evaluation_mode: string;
  tolerance_source: string;
  rows: SizeChartSpecRow[];
}): string {
  const canonicalRows = [...payload.rows]
    .map((r) => ({
      row_id: r.row_id,
      sku_ref: r.sku_ref,
      size_label: r.size_label,
      item_index: r.item_index,
      point_code: r.point_code,
      point_label: r.point_label,
      measurement_method: r.measurement_method,
      circumference_mode: r.circumference_mode,
      stretch_state: r.stretch_state,
      unit: r.unit,
      target_value: r.target_value,
      tolerance_plus: r.tolerance_plus,
      tolerance_minus: r.tolerance_minus,
    }))
    .sort((a, b) =>
      `${a.sku_ref ?? ""}:${a.size_label}:${a.item_index ?? 0}:${a.point_code}`.localeCompare(
        `${b.sku_ref ?? ""}:${b.size_label}:${b.item_index ?? 0}:${b.point_code}`,
      ),
    );
  const stableJson = JSON.stringify({
    spec_code: payload.spec_code,
    version_no: payload.version_no,
    title: payload.title,
    unit: payload.unit,
    measurement_basis: payload.measurement_basis,
    stretch_state: payload.stretch_state,
    evaluation_mode: payload.evaluation_mode,
    tolerance_source: payload.tolerance_source,
    rows: canonicalRows,
  });
  return createHash("sha256").update(stableJson).digest("hex");
}

function decorateSpecRow(row: Record<string, any>) {
  const originalPreviewUrl = row.source_media_id
    ? `/api/v1/media/${row.source_media_id}`
    : row.source_storage_object_id
      ? `/api/v1/storage/objects/${row.source_storage_object_id}/stream`
      : null;
  return {
    ...row,
    original_media_url: originalPreviewUrl,
  };
}

function decoratePurchaseMaterialRow(row: Record<string, any>) {
  const originalPreviewUrl = row.media_id
    ? `/api/v1/media/${row.media_id}`
    : row.storage_object_id
      ? `/api/v1/storage/objects/${row.storage_object_id}/stream`
      : null;
  return {
    ...row,
    original_media_url: originalPreviewUrl,
  };
}

async function assertOwnedServiceGroupAndOrder(
  db: Pick<DB, "query">,
  orgId: string,
  serviceGroupId?: string,
  orderId?: string,
) {
  if (serviceGroupId) {
    const grp = await one<{ id: string; org_id: string }>(
      db,
      "select id, org_id from commerce_service_groups where id = $1",
      [serviceGroupId],
    );
    guard(grp.org_id === orgId, "FORBIDDEN", "Service group belongs to another workspace.", 403);
  }
  if (orderId) {
    const ord = await one<{ id: string; org_id: string }>(
      db,
      "select id, org_id from orders where id = $1",
      [orderId],
    );
    guard(ord.org_id === orgId, "FORBIDDEN", "Order belongs to another workspace.", 403);
  }
}

async function assertOwnedFileAttachments(
  db: Pick<DB, "query">,
  orgId: string,
  mediaId?: string,
  storageObjectId?: string,
) {
  if (mediaId) {
    const m = await one<{ id: string; org_id: string | null }>(
      db,
      "select id, org_id from media_assets where id = $1",
      [mediaId],
    );
    guard(m.org_id === orgId, "FORBIDDEN", "Media attachment belongs to another workspace.", 403);
  }
  if (storageObjectId) {
    const o = await one<{ id: string; org_id: string | null }>(
      db,
      "select id, org_id from storage_objects where id = $1",
      [storageObjectId],
    );
    guard(o.org_id === orgId, "FORBIDDEN", "Storage object belongs to another workspace.", 403);
  }
}

export async function createSizeChartDraft(
  db: DB,
  actor: Actor,
  rawInput: z.input<typeof createSizeChartDraftSchema>,
) {
  const input = createSizeChartDraftSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOwnedServiceGroupAndOrder(db, orgId, input.service_group_id, input.order_id);
  if (input.service_group_id && input.order_id) {
    const mapped = await db.query(
      `select 1 from commerce_service_groups g
       join orders o on o.id=g.converted_order_id and o.org_id=g.org_id and o.commerce_cart_id=g.cart_id
       where g.id=$1 and g.org_id=$2 and o.id=$3`, [input.service_group_id, orgId, input.order_id],
    );
    guard(mapped.rows.length, "SERVICE_GROUP_NOT_IN_ORDER", "The selected service group is not part of this order.", 409);
  }
  await assertOwnedFileAttachments(db, orgId, input.source_media_id, input.source_storage_object_id);

  let unit: SizeChartUnit = input.unit ?? "cm";
  let basis: MeasurementBasis = input.measurement_basis ?? "garment_flat";
  let stretchState: StretchState = input.stretch_state ?? "natural_relaxed";
  let evalMode: EvaluationMode = input.evaluation_mode ?? "spec_with_tolerance";
  let toleranceSource: ToleranceSource =
    evalMode === "record_actual_only" ? "none" : (input.tolerance_source ?? "customer_provided");
  let suggestedTolConfirmed = false;
  let templateId: string | null = input.measurement_template_id ?? null;
  let sourceOcrJobId: string | null = input.source_ocr_job_id ?? null;
  let parentSpecId: string | null = null;
  let specCode = input.spec_code ?? `SPEC-${Date.now().toString(36).toUpperCase()}-${uuid().slice(0, 6).toUpperCase()}`;
  let title = input.title ?? "Size Chart Specification";
  let rows: SizeChartSpecRow[] = [];
  let warnings = [] as ReturnType<typeof parseSizeChartTableText>["warnings"];
  let ocrFailed = false;
  let ocrErrorCode: string | null = null;

  if (input.source_kind === "history_reuse") {
    guard(input.reuse_spec_version_id, "SPEC_SOURCE_REQUIRED", "Select a prior confirmed spec version to reuse.", 422);
    const prev = await one<{
      id: string;
      org_id: string;
      status: string;
      spec_code: string;
      title: string;
      unit: SizeChartUnit;
      measurement_basis: MeasurementBasis;
      body_size_conversion_confirmed: boolean;
      stretch_state: StretchState;
      evaluation_mode: EvaluationMode;
      tolerance_source: ToleranceSource;
      measurement_template_id: string | null;
      rows: SizeChartSpecRow[];
    }>(db, "select * from measurement_spec_versions where id = $1", [input.reuse_spec_version_id]);
    guard(prev.org_id === orgId, "FORBIDDEN", "Historical size chart belongs to another workspace.", 403);
    guard(
      prev.status === "confirmed" || prev.status === "superseded",
      "HISTORY_REUSE_REQUIRES_CONFIRMED_SPEC",
      "Only confirmed or superseded spec versions can be reused.",
      409,
    );

    parentSpecId = prev.id;
    templateId = prev.measurement_template_id;
    title = input.title ?? `${prev.title} (Reused)`;
    unit = input.unit ?? prev.unit;
    basis = input.measurement_basis ?? prev.measurement_basis;
    stretchState = input.stretch_state ?? prev.stretch_state;
    evalMode = input.evaluation_mode ?? prev.evaluation_mode;
    toleranceSource = input.tolerance_source ?? prev.tolerance_source;
    rows = normalizeRows(prev.rows ?? [], unit);
  } else if (input.source_kind === "template_default") {
    guard(input.measurement_template_id, "TEMPLATE_ID_REQUIRED", "Select a published measurement template.", 422);
    const tpl = await one<{
      id: string;
      code: string;
      name_en: string;
      status: string;
      default_unit: SizeChartUnit;
      points: Array<{
        point_id: string;
        name_en: string;
        unit?: SizeChartUnit;
        default_tolerance_plus?: number;
        default_tolerance_minus?: number;
        method_en?: string;
      }>;
    }>(db, "select id, code, name_en, status, default_unit, points from measurement_templates where id = $1", [
      input.measurement_template_id,
    ]);
    guard(tpl.status === "published", "TEMPLATE_NOT_APPROVED", "Only published measurement templates can provide suggested tolerances.", 409);
    templateId = tpl.id;
    unit = input.unit ?? tpl.default_unit;
    title = input.title ?? `${tpl.name_en} (Platform Suggested Spec)`;
    toleranceSource = "platform_suggested_confirmed";
    suggestedTolConfirmed = false;
    const seedSizes = ["M", "L", "XL"];
    if (input.rows && input.rows.length > 0) {
      rows = normalizeRows(input.rows, unit);
    } else {
      let idx = 0;
      for (const sz of seedSizes) {
        for (const p of tpl.points ?? []) {
          rows.push({
            row_id: `r_${++idx}`,
            sku_ref: null,
            size_label: sz,
            item_index: null,
            point_code: p.point_id,
            point_label: p.name_en,
            measurement_method: p.method_en ?? "linear_flat",
            circumference_mode: "linear",
            stretch_state: stretchState,
            unit: p.unit ?? unit,
            target_value: null,
            tolerance_plus: p.default_tolerance_plus ?? 1.0,
            tolerance_minus: p.default_tolerance_minus ?? 1.0,
            confidence: null,
            low_confidence_flag: false,
            semantic_conflict_flag: false,
            conflict_reason: null,
            human_verified: false,
          });
        }
      }
    }
  } else if (input.source_kind === "csv_paste") {
    guard(Boolean(input.raw_table_text?.trim()), "RAW_TABLE_REQUIRED", "Paste size chart rows or CSV/table text.", 422);
    const parsed = parseSizeChartTableText(input.raw_table_text!, [], unit);
    unit = input.unit ?? parsed.detected_unit;
    basis = input.measurement_basis ?? parsed.detected_basis;
    stretchState = input.stretch_state ?? parsed.detected_stretch_state;
    rows = input.rows && input.rows.length > 0 ? normalizeRows(input.rows, unit) : parsed.rows;
    warnings = parsed.warnings;
  } else if (input.source_kind === "ocr_assisted") {
    let rawText = input.raw_table_text ?? "";
    let rawBlocks: OcrRawBlock[] = [];

    if (input.source_ocr_job_id) {
      const oj = await one<{
        id: string;
        org_id: string | null;
        state: string;
        raw_text: string | null;
        raw_blocks: OcrRawBlock[];
        error_code: string | null;
      }>(db, "select id, org_id, state, raw_text, raw_blocks, error_code from ocr_jobs where id = $1", [
        input.source_ocr_job_id,
      ]);
      guard(oj.org_id === orgId, "FORBIDDEN", "OCR job belongs to another workspace.", 403);
      sourceOcrJobId = oj.id;
      if (oj.state === "failed" || !oj.raw_text?.trim()) {
        ocrFailed = true;
        ocrErrorCode = oj.error_code ?? "OCR_EMPTY_OR_FAILED";
      } else {
        rawText = oj.raw_text;
        rawBlocks = Array.isArray(oj.raw_blocks) ? oj.raw_blocks : [];
      }
    } else if (input.source_media_id || input.source_storage_object_id) {
      await db.query("SAVEPOINT qcw_sc_ocr");
      try {
        const res = await enqueueOcrJob(db, actor, {
          media_id: input.source_media_id,
          storage_object_id: input.source_storage_object_id,
          order_id: input.order_id,
          purpose: "size_chart",
          execute_now: true,
        });
        await db.query("RELEASE SAVEPOINT qcw_sc_ocr");
        const j = res.job as Record<string, any>;
        sourceOcrJobId = String(j.id);
        if (j.state === "failed" || !String(j.raw_text ?? "").trim()) {
          ocrFailed = true;
          ocrErrorCode = String(j.error_code ?? "OCR_FAILED");
        } else {
          rawText = String(j.raw_text);
          rawBlocks = Array.isArray(j.raw_blocks) ? (j.raw_blocks as OcrRawBlock[]) : [];
        }
      } catch (err) {
        await db.query("ROLLBACK TO SAVEPOINT qcw_sc_ocr");
        await db.query("RELEASE SAVEPOINT qcw_sc_ocr");
        ocrFailed = true;
        ocrErrorCode = err instanceof Problem ? err.code : "OCR_UNAVAILABLE";
      }
    }

    if (rawText.trim()) {
      const parsed = parseSizeChartTableText(rawText, rawBlocks, unit);
      unit = input.unit ?? parsed.detected_unit;
      basis = input.measurement_basis ?? parsed.detected_basis;
      stretchState = input.stretch_state ?? parsed.detected_stretch_state;
      rows = input.rows && input.rows.length > 0 ? normalizeRows(input.rows, unit) : parsed.rows;
      warnings = parsed.warnings;
    } else if (input.rows && input.rows.length > 0) {
      rows = normalizeRows(input.rows, unit);
    }
  } else {
    // manual
    if (input.rows && input.rows.length > 0) {
      rows = normalizeRows(input.rows, unit);
    }
  }

  const rechecked = analyzeSizeChartRows(rows, {
    unit,
    measurement_basis: basis,
    stretch_state: stretchState,
    evaluation_mode: evalMode,
    raw_text_hint: input.raw_table_text,
  });
  rows = rechecked.rows.map((r) =>
    r.semantic_conflict_flag || r.low_confidence_flag ? { ...r, human_verified: false } : r,
  );
  if (warnings.length === 0) {
    warnings = rechecked.warnings;
  } else {
    const existingCodes = new Set(warnings.map((w) => w.code));
    for (const w of rechecked.warnings) {
      if (!existingCodes.has(w.code)) warnings.push(w);
    }
  }

  await db.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [orgId, specCode]);
  const maxVer = (
    await db.query<{ mv: number }>(
      "select coalesce(max(version_no), 0)::int as mv from measurement_spec_versions where org_id = $1 and spec_code = $2",
      [orgId, specCode],
    )
  ).rows[0]?.mv ?? 0;

  const specId = uuid();
  const inserted = await one<Record<string, any>>(
    db,
    `insert into measurement_spec_versions (
       id, org_id, service_group_id, order_id, parent_spec_version_id, spec_code, version_no, title,
       status, source_kind, source_media_id, source_storage_object_id, source_ocr_job_id, measurement_template_id,
       evaluation_mode, unit, measurement_basis, body_size_conversion_confirmed, stretch_state,
       tolerance_source, suggested_tolerance_confirmed, rows, semantic_warnings, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23)
     returning *`,
    [
      specId,
      orgId,
      input.service_group_id ?? null,
      input.order_id ?? null,
      parentSpecId,
      specCode,
      maxVer + 1,
      title,
      input.source_kind,
      input.source_media_id ?? null,
      input.source_storage_object_id ?? null,
      sourceOcrJobId,
      templateId,
      evalMode,
      unit,
      basis,
      Boolean(input.body_size_conversion_confirmed),
      stretchState,
      toleranceSource,
      suggestedTolConfirmed,
      JSON.stringify(rows),
      JSON.stringify(warnings),
      actor.id,
    ],
  );

  await audit(db, actor, "size_chart_draft_created", "measurement_spec_versions", specId, {
    spec_code: specCode,
    version_no: maxVer + 1,
    source_kind: input.source_kind,
    ocr_failed: ocrFailed,
    ocr_error_code: ocrErrorCode,
    row_count: rows.length,
  });

  return {
    spec: decorateSpecRow(inserted),
    ocr_failed: ocrFailed,
    ocr_error_code: ocrErrorCode,
    manual_fallback_available: true as const,
  };
}

export async function updateSizeChartDraft(
  db: DB,
  actor: Actor,
  specId: string,
  rawPatch: z.input<typeof updateSizeChartDraftSchema>,
) {
  const patch = updateSizeChartDraftSchema.parse(rawPatch);
  const orgId = organization(actor);
  const current = await one<Record<string, any>>(
    db,
    "select * from measurement_spec_versions where id = $1 for update",
    [specId],
  );
  guard(current.org_id === orgId, "FORBIDDEN", "Measurement spec belongs to another workspace.", 403);
  guard(
    current.status === "draft",
    "SPEC_VERSION_IMMUTABLE",
    `Spec version '${current.spec_code} v${current.version_no}' is ${current.status}; create a new revision instead.`,
    409,
  );

  const nextUnit: SizeChartUnit = patch.unit ?? current.unit;
  const nextBasis: MeasurementBasis = patch.measurement_basis ?? current.measurement_basis;
  const nextStretch: StretchState = patch.stretch_state ?? current.stretch_state;
  const nextEvalMode: EvaluationMode = patch.evaluation_mode ?? current.evaluation_mode;
  const nextTolSource: ToleranceSource =
    patch.tolerance_source ?? (nextEvalMode === "record_actual_only" ? "none" : current.tolerance_source);
  const nextRowsRaw = patch.rows ? normalizeRows(patch.rows, nextUnit) : (current.rows as SizeChartSpecRow[]);

  const priorWarnings = Array.isArray(current.semantic_warnings)
    ? (current.semantic_warnings as Array<{ code: string; severity: "blocking" | "warning"; message: string; row_ids: string[] }>)
    : [];
  const analyzed = analyzeSizeChartRows(nextRowsRaw, {
    unit: nextUnit,
    measurement_basis: nextBasis,
    stretch_state: nextStretch,
    evaluation_mode: nextEvalMode,
  });
  const warningsMerged = [...analyzed.warnings];
  const mergedCodes = new Set(warningsMerged.map((w) => w.code));
  if (patch.unit === undefined && patch.rows === undefined) {
    const priorMixed = priorWarnings.find((w) => w.code === "MIXED_UNIT_CONFLICT");
    if (priorMixed && !mergedCodes.has("MIXED_UNIT_CONFLICT")) {
      warningsMerged.push(priorMixed);
      mergedCodes.add("MIXED_UNIT_CONFLICT");
    }
  }
  if (patch.measurement_basis === undefined && patch.rows === undefined) {
    const priorBody = priorWarnings.find((w) => w.code === "BODY_SIZE_CONFIRMATION_REQUIRED");
    if (priorBody && !mergedCodes.has("BODY_SIZE_CONFIRMATION_REQUIRED")) {
      warningsMerged.push(priorBody);
    }
  }

  const updated = await one<Record<string, any>>(
    db,
    `update measurement_spec_versions
     set title = coalesce($2, title),
         evaluation_mode = $3,
         unit = $4,
         measurement_basis = $5,
         body_size_conversion_confirmed = coalesce($6, body_size_conversion_confirmed),
         stretch_state = $7,
         tolerance_source = $8,
         suggested_tolerance_confirmed = coalesce($9, suggested_tolerance_confirmed),
         rows = $10::jsonb,
         semantic_warnings = $11::jsonb,
         updated_at = now()
     where id = $1
     returning *`,
    [
      specId,
      patch.title ?? null,
      nextEvalMode,
      nextUnit,
      nextBasis,
      patch.body_size_conversion_confirmed ?? null,
      nextStretch,
      nextTolSource,
      patch.suggested_tolerance_confirmed ?? null,
      JSON.stringify(analyzed.rows),
      JSON.stringify(warningsMerged),
    ],
  );

  return { spec: decorateSpecRow(updated) };
}

export async function confirmSizeChartSpec(
  db: DB,
  actor: Actor,
  specId: string,
  rawInput: z.input<typeof confirmSizeChartSpecSchema> = {},
) {
  const input = confirmSizeChartSpecSchema.parse(rawInput);
  const orgId = organization(actor);
  // Serialize with cart conversion so a late confirmation cannot replace
  // the specification already quoted or assigned to a warehouse task.
  await lock(db, "org:" + orgId);
  const current = await one<Record<string, any>>(
    db,
    "select * from measurement_spec_versions where id = $1 for update",
    [specId],
  );
  guard(current.org_id === orgId, "FORBIDDEN", "Measurement spec belongs to another workspace.", 403);
  guard(
    current.status === "draft",
    "SPEC_VERSION_IMMUTABLE",
    `Spec version '${current.spec_code} v${current.version_no}' is already ${current.status}.`,
    409,
  );

  const evalMode: EvaluationMode = input.evaluation_mode ?? current.evaluation_mode;
  const unit: SizeChartUnit = input.unit ?? current.unit;
  const basis: MeasurementBasis = input.measurement_basis ?? current.measurement_basis;
  const bodyConfirmed = input.body_size_conversion_confirmed ?? Boolean(current.body_size_conversion_confirmed);
  const suggestedTolConfirmed = input.suggested_tolerance_confirmed ?? Boolean(current.suggested_tolerance_confirmed);
  const tolSource: ToleranceSource = evalMode === "record_actual_only" ? "none" : current.tolerance_source;

  let rows: SizeChartSpecRow[] = Array.isArray(current.rows) ? [...(current.rows as SizeChartSpecRow[])] : [];
  if (input.confirm_flagged_rows) {
    rows = rows.map((r) => ({ ...r, human_verified: true }));
  }

  const existingWarnings = Array.isArray(current.semantic_warnings)
    ? (current.semantic_warnings as Array<{ code?: string }>)
    : [];
  const analyzed = analyzeSizeChartRows(rows, {
    unit,
    measurement_basis: basis,
    stretch_state: current.stretch_state,
    evaluation_mode: evalMode,
  });
  rows = analyzed.rows;

  const hasBodySizeCue =
    basis === "body_size_reference" ||
    existingWarnings.some((w) => w.code === "BODY_SIZE_CONFIRMATION_REQUIRED") ||
    analyzed.warnings.some((w) => w.code === "BODY_SIZE_CONFIRMATION_REQUIRED");
  if (hasBodySizeCue) {
    guard(
      bodyConfirmed === true,
      "BODY_SIZE_CONFIRMATION_REQUIRED",
      "Body-size reference tables cannot be used directly as flat garment QC specs without explicit customer confirmation.",
      422,
    );
  }

  if (tolSource === "platform_suggested_confirmed" && evalMode === "spec_with_tolerance") {
    guard(
      suggestedTolConfirmed === true,
      "SUGGESTED_TOLERANCE_CONFIRMATION_REQUIRED",
      "Review and confirm platform-suggested tolerance defaults before locking the measurement spec.",
      422,
    );
  }

  const hasUnverifiedFlaggedRow = rows.some(
    (r) => (r.low_confidence_flag || r.semantic_conflict_flag) && !r.human_verified,
  );
  guard(
    !hasUnverifiedFlaggedRow,
    "LOW_CONFIDENCE_OR_CONFLICT_UNCONFIRMED",
    "Review and verify low-confidence or half/full-circumference conflict rows before confirming this spec.",
    422,
  );

  const distinctRowUnits = new Set(rows.map((r) => r.unit));
  const unresolvedMixedUnit =
    existingWarnings.some((w) => w.code === "MIXED_UNIT_CONFLICT") && !input.unit;
  guard(
    !unresolvedMixedUnit && distinctRowUnits.size <= 1 && (!distinctRowUnits.size || distinctRowUnits.has(unit)),
    "MIXED_UNIT_CONFLICT",
    "All spec rows must match the confirmed measurement unit (cm or inch).",
    422,
  );

  if (evalMode === "spec_with_tolerance") {
    const hasValidRows =
      rows.length >= 1 &&
      rows.every(
        (r) =>
          r.target_value !== null &&
          r.target_value > 0 &&
          r.tolerance_plus !== null &&
          r.tolerance_plus >= 0 &&
          r.tolerance_minus !== null &&
          r.tolerance_minus >= 0,
      );
    guard(
      hasValidRows,
      "SPEC_TARGET_AND_TOLERANCE_REQUIRED",
      "Provide positive target values and +/- tolerances on all rows, or choose record_actual_only.",
      422,
    );
  }

  const sha256 = canonicalSpecSha256({
    spec_code: current.spec_code,
    version_no: Number(current.version_no),
    title: current.title,
    unit,
    measurement_basis: basis,
    stretch_state: current.stretch_state,
    evaluation_mode: evalMode,
    tolerance_source: tolSource,
    rows,
  });

  const group = current.service_group_id ? await one<{ converted_order_id: string | null }>(
    db, "select converted_order_id from commerce_service_groups where id=$1 and org_id=$2 for update",
    [current.service_group_id, orgId],
  ) : null;
  const orderBound = Boolean(current.order_id || group?.converted_order_id);
  // Post-conversion versions are proposals. Approval & application, not
  // confirming a draft, determine the version used by a specific task.
  if (!orderBound) {
    await db.query(
      `update measurement_spec_versions
       set status = 'superseded', updated_at = now()
       where org_id = $1 and status = 'confirmed' and id <> $2 and order_id is null
         and service_group_id is not distinct from $4::uuid
         and (spec_code = $3 or $4::uuid is not null)`,
      [orgId, specId, current.spec_code, current.service_group_id ?? null],
    );
  }

  const confirmed = await one<Record<string, any>>(
    db,
    `update measurement_spec_versions
     set status = 'confirmed',
         evaluation_mode = $2,
         unit = $3,
         measurement_basis = $4,
         body_size_conversion_confirmed = $5,
         tolerance_source = $6,
         suggested_tolerance_confirmed = $7,
         rows = $8::jsonb,
         semantic_warnings = $9::jsonb,
         spec_sha256 = $10,
         confirmed_by = $11,
         confirmed_at = now(),
         updated_at = now()
     where id = $1
     returning *`,
    [
      specId,
      evalMode,
      unit,
      basis,
      bodyConfirmed,
      tolSource,
      suggestedTolConfirmed,
      JSON.stringify(rows),
      JSON.stringify(analyzed.warnings),
      sha256,
      actor.id,
    ],
  );

  if (current.service_group_id && !orderBound) {
    await db.query(
      `update commerce_service_groups
       set active_measurement_spec_version_id = $2,
           measurement_spec_mode = $3,
           updated_at = now()
       where id = $1 and org_id = $4`,
      [
        current.service_group_id,
        specId,
        evalMode === "record_actual_only" ? "record_actual_only" : "confirmed_spec",
        orgId,
      ],
    );
  }

  await audit(db, actor, "size_chart_spec_confirmed", "measurement_spec_versions", specId, {
    spec_code: current.spec_code,
    version_no: current.version_no,
    evaluation_mode: evalMode,
    spec_sha256: sha256,
    service_group_id: current.service_group_id ?? null,
  });

  return { spec: decorateSpecRow(confirmed) };
}

export async function reviseSizeChartSpec(db: DB, actor: Actor, confirmedSpecId: string) {
  const orgId = organization(actor);
  const src = await one<Record<string, any>>(
    db,
    "select * from measurement_spec_versions where id = $1",
    [confirmedSpecId],
  );
  guard(src.org_id === orgId, "FORBIDDEN", "Measurement spec belongs to another workspace.", 403);
  guard(
    src.status === "confirmed" || src.status === "superseded",
    "SPEC_REVISE_REQUIRES_CONFIRMED",
    "Only confirmed or superseded spec versions can be branched into a new revision.",
    409,
  );

  await db.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [orgId, String(src.spec_code)]);
  const maxVer = (
    await db.query<{ mv: number }>(
      "select coalesce(max(version_no), 0)::int as mv from measurement_spec_versions where org_id = $1 and spec_code = $2",
      [orgId, src.spec_code],
    )
  ).rows[0]?.mv ?? Number(src.version_no);

  const newId = uuid();
  const draft = await one<Record<string, any>>(
    db,
    `insert into measurement_spec_versions (
       id, org_id, service_group_id, order_id, parent_spec_version_id, spec_code, version_no, title,
       status, source_kind, source_media_id, source_storage_object_id, source_ocr_job_id, measurement_template_id,
       evaluation_mode, unit, measurement_basis, body_size_conversion_confirmed, stretch_state,
       tolerance_source, suggested_tolerance_confirmed, rows, semantic_warnings, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23)
     returning *`,
    [
      newId,
      orgId,
      src.service_group_id ?? null,
      src.order_id ?? null,
      src.id,
      src.spec_code,
      maxVer + 1,
      src.title,
      src.source_kind,
      src.source_media_id ?? null,
      src.source_storage_object_id ?? null,
      src.source_ocr_job_id ?? null,
      src.measurement_template_id ?? null,
      src.evaluation_mode,
      src.unit,
      src.measurement_basis,
      src.body_size_conversion_confirmed,
      src.stretch_state,
      src.tolerance_source,
      src.suggested_tolerance_confirmed,
      JSON.stringify(src.rows ?? []),
      JSON.stringify(src.semantic_warnings ?? []),
      actor.id,
    ],
  );

  return { spec: decorateSpecRow(draft) };
}

export async function listCustomerSizeChartSpecs(
  db: Pick<DB, "query">,
  actor: Actor,
  filters?: { service_group_id?: string; order_id?: string; status?: string },
) {
  const orgId = organization(actor);
  const clauses = ["org_id = $1"];
  const params: unknown[] = [orgId];
  if (filters?.service_group_id) {
    params.push(filters.service_group_id);
    clauses.push(`service_group_id = $${params.length}`);
  }
  if (filters?.order_id) {
    params.push(filters.order_id);
    clauses.push(sizeChartOrderSql(`$${params.length}`));
  }
  if (filters?.status) {
    params.push(filters.status);
    clauses.push(`status = $${params.length}`);
  }

  const rows = (
    await db.query<Record<string, any>>(
      `select s.* from measurement_spec_versions s
       where ${clauses.join(" and ")}
       order by updated_at desc, version_no desc
       limit 100`,
      params,
    )
  ).rows;
  // Expose the verified effective parent on this order-scoped projection
  // only. The original group-only version remains immutable in storage.
  return { specs: rows.map(row => decorateSpecRow(filters?.order_id
    ? { ...row, order_id: row.order_id ?? filters.order_id } : row)) };
}

export async function getSizeChartSpecDetail(db: Pick<DB, "query">, actor: Actor, specId: string) {
  const orgId = organization(actor);
  const row = await one<Record<string, any>>(
    db,
    "select * from measurement_spec_versions where id = $1",
    [specId],
  );
  guard(row.org_id === orgId, "FORBIDDEN", "Measurement spec belongs to another workspace.", 403);
  return { spec: decorateSpecRow(row) };
}

export async function attachPurchaseMaterial(
  db: DB,
  actor: Actor,
  rawInput: z.input<typeof attachPurchaseMaterialSchema>,
) {
  const input = attachPurchaseMaterialSchema.parse(rawInput);
  const orgId = organization(actor);
  await assertOwnedServiceGroupAndOrder(db, orgId, input.service_group_id, input.order_id);
  await assertOwnedFileAttachments(db, orgId, input.media_id, input.storage_object_id);

  guard(
    Boolean(input.media_id || input.storage_object_id || input.customer_note?.trim()),
    "PURCHASE_MATERIAL_EMPTY",
    "Provide an optional screenshot/PDF or purchase note.",
    422,
  );

  const hasFile = Boolean(input.media_id || input.storage_object_id);
  const materialKind = input.material_kind ?? (hasFile ? "screenshot" : "text_note");

  let ocrJobId: string | null = null;
  let extractedCandidates: ReturnType<typeof parsePurchaseEvidenceCandidates>["candidates"] = [];
  let ocrWarnings: string[] = [];
  let ocrFailed = false;
  let ocrErrorCode: string | null = null;
  let confirmationStatus: "unreviewed" | "manual_only" | "ocr_failed_manual_fallback" = hasFile ? "unreviewed" : "manual_only";

  if (input.run_ocr && hasFile) {
    await db.query("SAVEPOINT qcw_pm_ocr");
    try {
      const res = await enqueueOcrJob(db, actor, {
        media_id: input.media_id,
        storage_object_id: input.storage_object_id,
        order_id: input.order_id,
        purpose: "purchase_evidence",
        execute_now: true,
      });
      await db.query("RELEASE SAVEPOINT qcw_pm_ocr");
      const j = res.job as Record<string, any>;
      ocrJobId = String(j.id);
      if (j.state === "failed" || !String(j.raw_text ?? "").trim()) {
        ocrFailed = true;
        ocrErrorCode = String(j.error_code ?? "OCR_FAILED");
        confirmationStatus = "ocr_failed_manual_fallback";
      } else {
        const rawBlocks = Array.isArray(j.raw_blocks) ? (j.raw_blocks as OcrRawBlock[]) : [];
        const parsed = parsePurchaseEvidenceCandidates(String(j.raw_text), rawBlocks);
        extractedCandidates = parsed.candidates;
        ocrWarnings = parsed.warnings;
      }
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT qcw_pm_ocr");
      await db.query("RELEASE SAVEPOINT qcw_pm_ocr");
      ocrFailed = true;
      ocrErrorCode = err instanceof Problem ? err.code : "OCR_UNAVAILABLE";
      confirmationStatus = "ocr_failed_manual_fallback";
    }
  } else if (hasFile && input.customer_note?.trim() && !input.run_ocr) {
    const parsed = parsePurchaseEvidenceCandidates(input.customer_note, []);
    extractedCandidates = parsed.candidates;
    ocrWarnings = parsed.warnings;
  }

  const matId = uuid();
  const inserted = await one<Record<string, any>>(
    db,
    `insert into optional_purchase_materials (
       id, org_id, service_group_id, order_id, material_kind, media_id, storage_object_id, ocr_job_id,
       original_filename, customer_note, extracted_text_candidates, confirmation_status, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)
     returning *`,
    [
      matId,
      orgId,
      input.service_group_id ?? null,
      input.order_id ?? null,
      materialKind,
      input.media_id ?? null,
      input.storage_object_id ?? null,
      ocrJobId,
      input.original_filename ?? null,
      input.customer_note ?? null,
      JSON.stringify(extractedCandidates),
      confirmationStatus,
      actor.id,
    ],
  );

  await audit(db, actor, "optional_purchase_material_attached", "optional_purchase_materials", matId, {
    service_group_id: input.service_group_id ?? null,
    order_id: input.order_id ?? null,
    material_kind: materialKind,
    confirmation_status: confirmationStatus,
    ocr_failed: ocrFailed,
    ocr_error_code: ocrErrorCode,
  });

  return {
    material: decoratePurchaseMaterialRow(inserted),
    ocr_failed: ocrFailed,
    ocr_error_code: ocrErrorCode,
    warnings: ocrWarnings,
    manual_fallback_available: true as const,
  };
}

export async function confirmPurchaseMaterial(
  db: DB,
  actor: Actor,
  materialId: string,
  rawInput: z.input<typeof confirmPurchaseMaterialSchema>,
) {
  const input = confirmPurchaseMaterialSchema.parse(rawInput);
  const orgId = organization(actor);
  const current = await one<Record<string, any>>(
    db,
    "select * from optional_purchase_materials where id = $1 for update",
    [materialId],
  );
  guard(current.org_id === orgId, "FORBIDDEN", "Purchase material belongs to another workspace.", 403);

  const confirmedFields = {
    supplier_names: input.supplier_names ?? [],
    platform_order_nos: input.platform_order_nos ?? [],
    tracking_nos: input.tracking_nos ?? [],
    special_notes: input.special_notes ?? current.customer_note ?? null,
    confirmed_lines: input.confirmed_lines ?? [],
  };

  const updated = await one<Record<string, any>>(
    db,
    `update optional_purchase_materials
     set confirmed_fields = $2::jsonb,
         confirmation_status = 'confirmed',
         warehouse_visible = coalesce($3, warehouse_visible),
         confirmed_by = $4,
         confirmed_at = now(),
         updated_at = now()
     where id = $1
     returning *`,
    [materialId, JSON.stringify(confirmedFields), input.warehouse_visible ?? null, actor.id],
  );

  if (input.apply_hints_to_group && current.service_group_id) {
    const supplierAlias = confirmedFields.supplier_names.join("; ").slice(0, 160) || null;
    const poRef = confirmedFields.platform_order_nos.join(", ").slice(0, 120) || null;
    await db.query(
      `update commerce_service_groups
       set optional_supplier_alias = coalesce($2, optional_supplier_alias),
           optional_po_ref = coalesce($3, optional_po_ref),
           updated_at = now()
       where id = $1 and org_id = $4`,
      [current.service_group_id, supplierAlias, poRef, orgId],
    );
  }

  await audit(db, actor, "optional_purchase_material_confirmed", "optional_purchase_materials", materialId, {
    service_group_id: current.service_group_id ?? null,
    supplier_count: confirmedFields.supplier_names.length,
    confirmed_line_count: confirmedFields.confirmed_lines.length,
  });

  return { material: decoratePurchaseMaterialRow(updated) };
}

export async function listCustomerPurchaseMaterials(
  db: Pick<DB, "query">,
  actor: Actor,
  filters?: { service_group_id?: string; order_id?: string },
) {
  const orgId = organization(actor);
  const clauses = ["org_id = $1"];
  const params: unknown[] = [orgId];
  if (filters?.service_group_id) {
    params.push(filters.service_group_id);
    clauses.push(`service_group_id = $${params.length}`);
  }
  if (filters?.order_id) {
    params.push(filters.order_id);
    clauses.push(`order_id = $${params.length}`);
  }
  const rows = (
    await db.query<Record<string, any>>(
      `select * from optional_purchase_materials
       where ${clauses.join(" and ")}
       order by created_at desc
       limit 100`,
      params,
    )
  ).rows;
  return { materials: rows.map(decoratePurchaseMaterialRow) };
}

export async function staffListOrderMaterialsAndSpecs(
  db: Pick<DB, "query">,
  actor: Actor,
  orderId: string,
) {
  role(actor, "super_admin", "warehouse_admin", "receiver", "inspector", "reviewer", "support");
  const ord = await one<{ id: string; org_id: string }>(db, "select id, org_id from orders where id = $1", [orderId]);
  const linkedGroupIds = (
    await db.query<{ id: string }>(
      "select id from commerce_service_groups where org_id = $1 and converted_order_id = $2",
      [ord.org_id, orderId],
    )
  ).rows.map((r) => r.id);

  const specs = (
    await db.query<Record<string, any>>(
      `select id, spec_code, version_no, title, status, source_kind, source_media_id, source_storage_object_id,
              source_ocr_job_id, measurement_template_id, evaluation_mode, unit, measurement_basis,
              body_size_conversion_confirmed, stretch_state, tolerance_source, suggested_tolerance_confirmed,
              rows, semantic_warnings, spec_sha256, confirmed_at
       from measurement_spec_versions
       where org_id = $1
         and status in ('confirmed', 'superseded')
         and (order_id = $2 or (cardinality($3::uuid[]) > 0 and service_group_id = any($3::uuid[])))
       order by version_no desc, confirmed_at desc nulls last`,
      [ord.org_id, orderId, linkedGroupIds],
    )
  ).rows;

  const materials = (
    await db.query<Record<string, any>>(
      `select id, service_group_id, order_id, material_kind, media_id, storage_object_id, ocr_job_id,
              original_filename, customer_note, extracted_text_candidates, confirmed_fields, confirmation_status, confirmed_at
       from optional_purchase_materials
       where org_id = $1
         and warehouse_visible = true
         and (order_id = $2 or (cardinality($3::uuid[]) > 0 and service_group_id = any($3::uuid[])))
       order by created_at desc`,
      [ord.org_id, orderId, linkedGroupIds],
    )
  ).rows;

  return {
    order_id: orderId,
    specs: specs.map(decorateSpecRow),
    purchase_materials: materials.map(decoratePurchaseMaterialRow),
  };
}
