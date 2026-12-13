import { createHash, randomBytes } from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { z } from "zod";
import type { DB } from "../db";
import { appOrigin, decryptSecret, encryptSecret } from "./auth";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { encodeCode128B, encodeQrMatrix, renderLabelPng, type LabelSize } from "./labels";
import {
  generateTsplCommands,
  generateZplCommands,
  sha256Hex,
  signBridgeDispatchTicket,
  validateLocalBridgeUrl,
  verifyBridgeDispatchTicket,
  type BridgeDispatchPayload,
  type LayoutBlock,
  type ThermalItemPayload,
} from "./print-bridge-protocol";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { refreshOrdersAfterSampleReadback } from "./orders";
import { recordVerifiedLabelReadback, withReadbackLock } from "./batch-readiness-evidence";

export const LABEL_TYPES = [
  "item",
  "package",
  "location",
  "reference_seal",
  "exception_quarantine",
  "outbound_carton",
  "tote_station_device",
] as const;
export type LabelType = (typeof LABEL_TYPES)[number];

const SIZE_PRESETS = ["compact_50x30", "standard_80x50", "shelf_100x60", "custom"] as const;
const PROTOCOLS = ["pdf", "zpl", "tspl", "escpos", "system_driver", "unknown_unverified"] as const;

const FORBIDDEN_PRIVACY_FIELDS = new Set([
  "customer_full_name",
  "customer_name",
  "full_name",
  "customer_phone",
  "phone",
  "mobile",
  "customer_email",
  "email",
  "customer_address",
  "shipping_address",
  "recipient_phone",
  "purchase_price",
  "unit_cost",
  "cost_price",
  "access_token",
  "session_token",
  "refresh_token",
  "api_key",
]);

const FORBIDDEN_CARRIER_WAYBILL_TOKENS = [
  "carrier_waybill",
  "external_waybill",
  "external_shipping_label",
  "carrier_logo",
  "courier_label",
  "sf_waybill",
  "cainiao_waybill",
  "express_waybill",
  "tracking_waybill_barcode",
  "electronic_waybill",
];

const layoutBlockSchema = z.object({
  id: z.string().trim().min(1).max(40),
  type: z.enum(["text", "barcode_128", "qr", "badge", "divider"]),
  field: z.string().trim().min(1).max(80),
  label: z.string().trim().max(60).optional(),
  x: z.number().min(0).max(150),
  y: z.number().min(0).max(150),
  w: z.number().min(2).max(150),
  h: z.number().min(1).max(150),
  font_size: z.number().min(5).max(32).optional(),
  bold: z.boolean().optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  overflow: z.enum(["truncate", "wrap", "clip"]).optional(),
  max_chars: z.number().int().min(4).max(120).optional(),
});

export const createLabelTemplateSchema = z.object({
  template_code: z.string().trim().min(3).max(64).regex(/^[A-Z0-9][A-Z0-9_-]*$/i, "Use alphanumeric/dash/underscore template code."),
  label_type: z.enum(LABEL_TYPES),
  name_zh: z.string().trim().min(1).max(120),
  name_en: z.string().trim().min(1).max(120),
  description_zh: z.string().trim().max(400).optional(),
  description_en: z.string().trim().max(400).optional(),
  warehouse_id: z.string().uuid().nullable().optional(),
  applicable_station_types: z.array(z.string().trim().min(2).max(64)).max(10).default([]),
  is_default: z.boolean().default(false),
  size_preset: z.enum(SIZE_PRESETS).default("standard_80x50"),
  width_mm: z.number().min(30).max(150).default(80),
  height_mm: z.number().min(20).max(150).default(50),
  margin_top_mm: z.number().min(0).max(20).default(2),
  margin_right_mm: z.number().min(0).max(20).default(2),
  margin_bottom_mm: z.number().min(0).max(20).default(2),
  margin_left_mm: z.number().min(0).max(20).default(2),
  gap_mm: z.number().min(0).max(15).default(2),
  orientation: z.enum(["portrait", "landscape"]).default("landscape"),
  dpi: z.union([z.literal(203), z.literal(300), z.literal(600)]).default(203),
  media_type: z.enum(["thermal_direct", "thermal_transfer", "pdf_sheet"]).default("thermal_direct"),
  barcode_format: z.enum(["CODE_128B", "QR", "CODE_128B_AND_QR"]).default("CODE_128B_AND_QR"),
  barcode_min_width_mm: z.number().min(10).max(140).default(18),
  barcode_quiet_zone_mm: z.number().min(1.5).max(15).default(2.5),
  default_copies: z.number().int().min(1).max(20).default(1),
  layout_blocks: z.array(layoutBlockSchema).min(1).max(32),
});

export const updateTemplateDraftSchema = z.object({
  size_preset: z.enum(SIZE_PRESETS).optional(),
  width_mm: z.number().min(30).max(150).optional(),
  height_mm: z.number().min(20).max(150).optional(),
  margin_top_mm: z.number().min(0).max(20).optional(),
  margin_right_mm: z.number().min(0).max(20).optional(),
  margin_bottom_mm: z.number().min(0).max(20).optional(),
  margin_left_mm: z.number().min(0).max(20).optional(),
  gap_mm: z.number().min(0).max(15).optional(),
  orientation: z.enum(["portrait", "landscape"]).optional(),
  dpi: z.union([z.literal(203), z.literal(300), z.literal(600)]).optional(),
  media_type: z.enum(["thermal_direct", "thermal_transfer", "pdf_sheet"]).optional(),
  barcode_format: z.enum(["CODE_128B", "QR", "CODE_128B_AND_QR"]).optional(),
  barcode_min_width_mm: z.number().min(10).max(140).optional(),
  barcode_quiet_zone_mm: z.number().min(1.5).max(15).optional(),
  default_copies: z.number().int().min(1).max(20).optional(),
  layout_blocks: z.array(layoutBlockSchema).min(1).max(32).optional(),
});

export const upsertPrinterConfigSchema = z.object({
  workstation_id: z.string().uuid().nullable().optional(),
  print_mode: z.enum(["browser_pdf", "local_bridge", "cloud_reserved"]).default("browser_pdf"),
  protocol: z.enum(PROTOCOLS).default("pdf"),
  dpi: z.union([z.literal(203), z.literal(300), z.literal(600)]).default(203),
  supported_sizes: z.array(z.enum(SIZE_PRESETS)).min(1).max(8).default(["compact_50x30", "standard_80x50", "shelf_100x60"]),
  default_label_types: z.array(z.enum(LABEL_TYPES)).min(1).max(7).default(["item", "package"]),
  bridge_endpoint_url: z.string().trim().max(200).nullable().optional(),
  bridge_client_version: z.string().trim().max(64).nullable().optional(),
  bridge_whitelist_printer_name: z.string().trim().min(1).max(120).nullable().optional(),
});

export const createPrintJobSchema = z.object({
  label_type: z.enum(LABEL_TYPES),
  target_ids: z.array(z.string().uuid()).min(1).max(100),
  template_id: z.string().uuid().optional(),
  template_version_id: z.string().uuid().optional(),
  warehouse_id: z.string().uuid().optional(),
  workstation_id: z.string().uuid().optional(),
  device_id: z.string().uuid().optional(),
  print_mode: z.enum(["browser_pdf", "local_bridge"]).default("browser_pdf"),
  allow_fallback: z.boolean().default(true),
  copies: z.number().int().min(1).max(20).optional(),
  reprint_reason: z.string().trim().min(2).max(500).optional(),
  idempotency_key: z.string().trim().min(4).max(128).optional(),
});

export const bridgeAckSchema = z.object({
  nonce: z.string().trim().min(4).max(128).optional(),
  signature: z.string().trim().max(256).optional(),
  items: z
    .array(
      z.object({
        seq_no: z.number().int().min(1).optional(),
        job_item_id: z.string().uuid().optional(),
        status: z.enum(["sent_to_device", "device_printed", "failed"]),
        error_code: z.string().trim().max(80).optional(),
        error_message: z.string().trim().max(500).optional(),
      }),
    )
    .min(1)
    .max(100),
});

export const voidPrintItemSchema = z.object({
  reason: z.string().trim().min(2).max(500),
  quarantine: z.boolean().default(false),
});

export const reprintJobSchema = z.object({
  reprint_reason: z.string().trim().min(2).max(500),
  job_item_ids: z.array(z.string().uuid()).min(1).max(100).optional(),
  device_id: z.string().uuid().optional(),
  print_mode: z.enum(["browser_pdf", "local_bridge"]).optional(),
  allow_fallback: z.boolean().default(true),
  idempotency_key: z.string().trim().min(4).max(128).optional(),
});

export const jobReadbackSchema = z.object({
  scanned_code: z.string().trim().min(2).max(100).optional(),
  scanned_codes: z.array(z.string().trim().min(2).max(100)).min(1).max(100).optional(),
  scanner_device_id: z.string().uuid().optional(),
});

export async function resolveScopedWarehouses(db: DB, actor: Actor): Promise<string[] | null> {
  if (actor.roles.includes("super_admin")) return null;
  const eff = await computeEffectiveStaffPermissions(db, actor);
  const customScopeCount = (
    await db.query<{ n: number }>(
      `select count(*)::int n from staff_custom_role_assignments a join rbac_roles r on r.id=a.role_id
       where a.user_id=$1 and r.status='active' and cardinality(a.warehouse_scope)>0`,
      [actor.id],
    )
  ).rows[0]?.n ?? 0;
  const profileLen = (
    await db.query<{ n: number }>(
      `select coalesce(cardinality(allowed_warehouse_ids),0)::int n from staff_profiles where user_id=$1`,
      [actor.id],
    )
  ).rows[0]?.n ?? 0;
  return customScopeCount > 0 || profileLen > 0 ? eff.allowed_warehouse_ids : null;
}

export async function assertWarehouseAccess(db: DB, actor: Actor, warehouseId: string | null | undefined): Promise<void> {
  if (!warehouseId || actor.roles.includes("super_admin")) return;
  const scoped = await resolveScopedWarehouses(db, actor);
  if (scoped !== null) {
    guard(
      scoped.includes(warehouseId),
      "WAREHOUSE_SCOPE_DENIED",
      "You do not have access to this warehouse's printers, templates, or print jobs.",
      403,
    );
  }
}

function blocksOverlap(a: LayoutBlock, b: LayoutBlock): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function validateLabelTemplateSpec(spec: {
  width_mm: number;
  height_mm: number;
  margin_top_mm: number;
  margin_right_mm: number;
  margin_bottom_mm: number;
  margin_left_mm: number;
  barcode_format: "CODE_128B" | "QR" | "CODE_128B_AND_QR";
  barcode_min_width_mm: number;
  barcode_quiet_zone_mm: number;
  layout_blocks: LayoutBlock[];
}): { valid: boolean; warnings: string[] } {
  const printableLeft = spec.margin_left_mm;
  const printableRight = spec.width_mm - spec.margin_right_mm;
  const printableTop = spec.margin_top_mm;
  const printableBottom = spec.height_mm - spec.margin_bottom_mm;
  guard(
    printableRight - printableLeft >= 20 && printableBottom - printableTop >= 12,
    "LABEL_TEMPLATE_VALIDATION_FAILED",
    "Printable label area inside margins must be at least 20mm x 12mm.",
    422,
  );
  guard(
    spec.barcode_quiet_zone_mm >= 2,
    "LABEL_TEMPLATE_VALIDATION_FAILED",
    "Barcode quiet zone must be at least 2.0mm for scanner reliability.",
    422,
  );

  let has1D = false;
  let hasQr = false;

  for (const b of spec.layout_blocks) {
    const fieldNorm = b.field.trim().toLowerCase();
    const labelNorm = (b.label ?? "").trim().toLowerCase();

    for (const token of FORBIDDEN_CARRIER_WAYBILL_TOKENS) {
      if (fieldNorm.includes(token) || labelNorm.includes(token)) {
        guard(
          false,
          "CARRIER_WAYBILL_FORBIDDEN",
          `Internal label templates must never mimic or forge carrier waybill element '${b.field}'.`,
          422,
        );
      }
    }

    if (FORBIDDEN_PRIVACY_FIELDS.has(fieldNorm)) {
      guard(
        false,
        "LABEL_TEMPLATE_VALIDATION_FAILED",
        `Privacy or financial field '${b.field}' is forbidden on internal warehouse labels.`,
        422,
      );
    }

    guard(
      b.x >= printableLeft - 0.01 &&
        b.y >= printableTop - 0.01 &&
        b.x + b.w <= printableRight + 0.01 &&
        b.y + b.h <= printableBottom + 0.01,
      "LABEL_TEMPLATE_VALIDATION_FAILED",
      `Layout block '${b.id}' (${b.x},${b.y} ${b.w}x${b.h}mm) extends outside label printable bounds.`,
      422,
    );

    if (b.type === "barcode_128") {
      has1D = true;
      guard(
        b.w >= Math.max(18, spec.barcode_min_width_mm) && b.h >= 6,
        "LABEL_TEMPLATE_VALIDATION_FAILED",
        `Code-128 block '${b.id}' must be at least ${Math.max(18, spec.barcode_min_width_mm)}mm wide and 6mm tall.`,
        422,
      );
    }
    if (b.type === "qr") {
      hasQr = true;
      guard(
        b.w >= 10 && b.h >= 10,
        "LABEL_TEMPLATE_VALIDATION_FAILED",
        `QR block '${b.id}' must be at least 10mm x 10mm.`,
        422,
      );
    }
  }

  for (let i = 0; i < spec.layout_blocks.length; i++) {
    for (let j = i + 1; j < spec.layout_blocks.length; j++) {
      const a = spec.layout_blocks[i];
      const b = spec.layout_blocks[j];
      const aIsBarcode = a.type === "barcode_128" || a.type === "qr";
      const bIsBarcode = b.type === "barcode_128" || b.type === "qr";
      if ((aIsBarcode || bIsBarcode) && blocksOverlap(a, b)) {
        guard(
          false,
          "LABEL_TEMPLATE_VALIDATION_FAILED",
          `Layout block '${a.id}' overlaps scannable code block '${b.id}'.`,
          422,
        );
      }
    }
  }

  if (spec.barcode_format === "CODE_128B" || spec.barcode_format === "CODE_128B_AND_QR") {
    guard(has1D, "LABEL_TEMPLATE_VALIDATION_FAILED", "Template requires a Code-128 barcode block.", 422);
  }
  if (spec.barcode_format === "QR" || spec.barcode_format === "CODE_128B_AND_QR") {
    guard(hasQr, "LABEL_TEMPLATE_VALIDATION_FAILED", "Template requires a QR code block.", 422);
  }

  return { valid: true, warnings: [] };
}

function sizeToPreset(widthMm: number, heightMm: number): LabelSize {
  if (widthMm <= 55 && heightMm <= 35) return "compact_50x30";
  if (widthMm >= 95) return "shelf_100x60";
  return "standard_80x50";
}

function asciiPrintable(text: string): string {
  // Helvetica StandardFont in pdf-lib covers Windows-1252 / Latin ASCII cleanly; non-ASCII is replaced safely so pdf-lib never throws
  const clean = text.replace(/[^\x20-\x7e]/g, "?").trim();
  return clean || "QCW-LABEL";
}

async function renderJobPdfBuffer(
  spec: { width_mm: number; height_mm: number; layout_blocks: LayoutBlock[]; is_test?: boolean },
  items: ThermalItemPayload[],
): Promise<Buffer> {
  const PT_PER_MM = 72 / 25.4;
  const pageW = Math.round(spec.width_mm * PT_PER_MM);
  const pageH = Math.round(spec.height_mm * PT_PER_MM);

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);

  for (const item of items) {
    const page = pdf.addPage([pageW, pageH]);
    if (spec.is_test) {
      page.drawRectangle({ x: 4, y: pageH - 13, width: pageW - 8, height: 10, color: rgb(0.65, 0.08, 0.08) });
      page.drawText("TEST ONLY - DO NOT USE IN PRODUCTION", {
        x: 7,
        y: pageH - 10.5,
        size: 6,
        font,
        color: rgb(1, 1, 1),
      });
    }

    for (const block of spec.layout_blocks) {
      const bx = block.x * PT_PER_MM;
      const bw = block.w * PT_PER_MM;
      const bh = block.h * PT_PER_MM;
      const by = pageH - (block.y + block.h) * PT_PER_MM;

      if (block.type === "text" || block.type === "badge") {
        const rawVal =
          block.field === "entity_code"
            ? item.entity_code
            : block.field === "qr_payload"
              ? item.qr_payload
              : item.fields[block.field] ?? "";
        const val = asciiPrintable(rawVal).slice(0, block.max_chars ?? 40);
        const fontSize = Math.max(5.5, Math.min(block.font_size ?? 8.5, bh * 0.72));
        page.drawText(val, {
          x: bx,
          y: Math.max(2, by + Math.max(1, (bh - fontSize) / 2)),
          size: fontSize,
          font: block.bold ? font : regular,
          color: rgb(0.06, 0.08, 0.12),
        });
      } else if (block.type === "qr") {
        const payload = item.qr_payload || item.entity_code;
        const qr = encodeQrMatrix(payload);
        const qrLen = qr.length;
        const boxSize = Math.min(bw, bh);
        const cell = boxSize / (qrLen + 8);
        for (let r = 0; r < qrLen; r++) {
          for (let c = 0; c < qrLen; c++) {
            if (qr[r][c]) {
              page.drawRectangle({
                x: bx + (c + 4) * cell,
                y: by + (qrLen - 1 - r + 4) * cell,
                width: cell,
                height: cell,
                color: rgb(0, 0, 0),
              });
            }
          }
        }
      } else if (block.type === "barcode_128") {
        const modules = encodeCode128B(item.entity_code);
        const modW = bw / modules.length;
        for (let i = 0; i < modules.length; i++) {
          if (modules[i] === 1) {
            page.drawRectangle({
              x: bx + i * modW,
              y: by,
              width: modW,
              height: Math.max(12, bh),
              color: rgb(0, 0, 0),
            });
          }
        }
      }
    }
  }
  return Buffer.from(await pdf.save());
}

export async function listLabelTemplates(db: DB, actor: Actor, filters: { label_type?: string; status?: string } = {}) {
  role(actor, "super_admin", "warehouse_admin", "receiver", "inspector", "reviewer");
  const scoped = await resolveScopedWarehouses(db, actor);
  const rows = (
    await db.query(
      `SELECT t.*, v.version_no AS active_version_no, v.status AS active_version_status,
              v.size_preset, v.width_mm::float8, v.height_mm::float8, v.dpi, v.media_type,
              v.barcode_format, v.default_copies, v.layout_blocks, v.published_at
       FROM label_templates t
       LEFT JOIN label_template_versions v ON v.id = t.active_version_id
       WHERE ($1::text IS NULL OR t.label_type = $1)
         AND ($2::text IS NULL OR t.status = $2)
         AND ($3::uuid[] IS NULL OR t.warehouse_id IS NULL OR t.warehouse_id = ANY($3::uuid[]))
       ORDER BY t.label_type, t.is_default DESC, t.template_code`,
      [filters.label_type ?? null, filters.status ?? null, scoped],
    )
  ).rows;
  return { items: rows };
}

export async function getLabelTemplateDetail(db: DB, actor: Actor, templateId: string) {
  role(actor, "super_admin", "warehouse_admin", "receiver", "inspector", "reviewer");
  const tpl = (await db.query(`SELECT * FROM label_templates WHERE id = $1`, [templateId])).rows[0];
  guard(tpl, "NOT_FOUND", "Label template not found.", 404);
  await assertWarehouseAccess(db, actor, tpl.warehouse_id ?? null);
  const versions = (
    await db.query(
      `SELECT *, width_mm::float8, height_mm::float8, margin_top_mm::float8, margin_right_mm::float8,
              margin_bottom_mm::float8, margin_left_mm::float8, gap_mm::float8,
              barcode_min_width_mm::float8, barcode_quiet_zone_mm::float8
       FROM label_template_versions
       WHERE template_id = $1
       ORDER BY version_no DESC`,
      [templateId],
    )
  ).rows;
  return { template: tpl, versions };
}

export async function createLabelTemplate(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "super_admin", "warehouse_admin");
  const input = createLabelTemplateSchema.parse(rawInput);
  await assertWarehouseAccess(db, actor, input.warehouse_id ?? null);

  const report = validateLabelTemplateSpec({
    width_mm: input.width_mm,
    height_mm: input.height_mm,
    margin_top_mm: input.margin_top_mm,
    margin_right_mm: input.margin_right_mm,
    margin_bottom_mm: input.margin_bottom_mm,
    margin_left_mm: input.margin_left_mm,
    barcode_format: input.barcode_format,
    barcode_min_width_mm: input.barcode_min_width_mm,
    barcode_quiet_zone_mm: input.barcode_quiet_zone_mm,
    layout_blocks: input.layout_blocks,
  });

  const existingCode = await db.query(`SELECT 1 FROM label_templates WHERE upper(template_code) = upper($1)`, [input.template_code]);
  guard(existingCode.rowCount === 0, "CONFLICT", "Template code already exists.", 409);

  if (input.is_default) {
    await db.query(
      `UPDATE label_templates
       SET is_default = false, updated_at = now()
       WHERE label_type = $1
         AND COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         AND is_default = true AND status = 'active'`,
      [input.label_type, input.warehouse_id ?? null],
    );
  }

  const tplId = uuid();
  const verId = uuid();
  await db.query(
    `INSERT INTO label_templates (
       id, template_code, label_type, name_zh, name_en, description_zh, description_en,
       warehouse_id, applicable_station_types, is_default, status, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, 'active', $11)`,
    [
      tplId,
      input.template_code.toUpperCase(),
      input.label_type,
      input.name_zh,
      input.name_en,
      input.description_zh ?? null,
      input.description_en ?? null,
      input.warehouse_id ?? null,
      input.applicable_station_types,
      input.is_default,
      actor.id,
    ],
  );
  await db.query(
    `INSERT INTO label_template_versions (
       id, template_id, version_no, status, size_preset, width_mm, height_mm,
       margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, gap_mm,
       orientation, dpi, media_type, barcode_format, barcode_min_width_mm, barcode_quiet_zone_mm,
       default_copies, layout_blocks, validation_report, created_by
     ) VALUES (
       $1, $2, 1, 'draft', $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12, $13, $14, $15, $16,
       $17, $18::jsonb, $19::jsonb, $20
     )`,
    [
      verId,
      tplId,
      input.size_preset,
      input.width_mm,
      input.height_mm,
      input.margin_top_mm,
      input.margin_right_mm,
      input.margin_bottom_mm,
      input.margin_left_mm,
      input.gap_mm,
      input.orientation,
      input.dpi,
      input.media_type,
      input.barcode_format,
      input.barcode_min_width_mm,
      input.barcode_quiet_zone_mm,
      input.default_copies,
      JSON.stringify(input.layout_blocks),
      JSON.stringify(report),
      actor.id,
    ],
  );
  await audit(db, actor, "label_template_created", "label_templates", tplId, {
    template_code: input.template_code.toUpperCase(),
    label_type: input.label_type,
    draft_version_id: verId,
  });
  return getLabelTemplateDetail(db, actor, tplId);
}

export async function createTemplateDraftVersion(db: DB, actor: Actor, templateId: string, baseVersionId?: string) {
  role(actor, "super_admin", "warehouse_admin");
  const tpl = await one<{ id: string; warehouse_id: string | null; active_version_id: string | null }>(
    db,
    `SELECT id, warehouse_id, active_version_id FROM label_templates WHERE id = $1 FOR UPDATE`,
    [templateId],
  );
  await assertWarehouseAccess(db, actor, tpl.warehouse_id);

  const existingDraft = (
    await db.query<{ id: string }>(
      `SELECT id FROM label_template_versions WHERE template_id = $1 AND status = 'draft' ORDER BY version_no DESC LIMIT 1`,
      [templateId],
    )
  ).rows[0];
  guard(!existingDraft, "CONFLICT", "A draft version already exists for this template; edit or publish it first.", 409);

  const sourceId = baseVersionId ?? tpl.active_version_id;
  const sourceVer = sourceId
    ? (await db.query(`SELECT * FROM label_template_versions WHERE id = $1 AND template_id = $2`, [sourceId, templateId])).rows[0]
    : (await db.query(`SELECT * FROM label_template_versions WHERE template_id = $1 ORDER BY version_no DESC LIMIT 1`, [templateId])).rows[0];
  guard(sourceVer, "NOT_FOUND", "Base template version not found.", 404);

  const nextNo = (
    await one<{ n: number }>(db, `SELECT COALESCE(MAX(version_no), 0)::int + 1 AS n FROM label_template_versions WHERE template_id = $1`, [
      templateId,
    ])
  ).n;
  const verId = uuid();
  await db.query(
    `INSERT INTO label_template_versions (
       id, template_id, version_no, status, size_preset, width_mm, height_mm,
       margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, gap_mm,
       orientation, dpi, media_type, barcode_format, barcode_min_width_mm, barcode_quiet_zone_mm,
       default_copies, layout_blocks, validation_report, created_by
     ) VALUES (
       $1, $2, $3, 'draft', $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12, $13, $14, $15, $16, $17,
       $18, $19::jsonb, $20::jsonb, $21
     )`,
    [
      verId,
      templateId,
      nextNo,
      sourceVer.size_preset,
      sourceVer.width_mm,
      sourceVer.height_mm,
      sourceVer.margin_top_mm,
      sourceVer.margin_right_mm,
      sourceVer.margin_bottom_mm,
      sourceVer.margin_left_mm,
      sourceVer.gap_mm,
      sourceVer.orientation,
      sourceVer.dpi,
      sourceVer.media_type,
      sourceVer.barcode_format,
      sourceVer.barcode_min_width_mm,
      sourceVer.barcode_quiet_zone_mm,
      sourceVer.default_copies,
      JSON.stringify(sourceVer.layout_blocks),
      JSON.stringify(sourceVer.validation_report),
      actor.id,
    ],
  );
  return (await one(db, `SELECT *, width_mm::float8, height_mm::float8 FROM label_template_versions WHERE id = $1`, [verId]));
}

export async function updateTemplateDraftVersion(db: DB, actor: Actor, versionId: string, rawInput: unknown) {
  role(actor, "super_admin", "warehouse_admin");
  const input = updateTemplateDraftSchema.parse(rawInput);
  const ver = (
    await db.query<{
      id: string;
      template_id: string;
      status: string;
      warehouse_id: string | null;
      size_preset: string;
      width_mm: string;
      height_mm: string;
      margin_top_mm: string;
      margin_right_mm: string;
      margin_bottom_mm: string;
      margin_left_mm: string;
      gap_mm: string;
      orientation: string;
      dpi: number;
      media_type: string;
      barcode_format: "CODE_128B" | "QR" | "CODE_128B_AND_QR";
      barcode_min_width_mm: string;
      barcode_quiet_zone_mm: string;
      default_copies: number;
      layout_blocks: LayoutBlock[];
    }>(
      `SELECT v.*, t.warehouse_id
       FROM label_template_versions v
       JOIN label_templates t ON t.id = v.template_id
       WHERE v.id = $1 FOR UPDATE OF v`,
      [versionId],
    )
  ).rows[0];
  guard(ver, "NOT_FOUND", "Label template version not found.", 404);
  await assertWarehouseAccess(db, actor, ver.warehouse_id);
  guard(
    ver.status === "draft",
    "LABEL_TEMPLATE_IMMUTABLE",
    "Published or archived label template versions are immutable; create a new draft version instead.",
    409,
  );

  const merged = {
    size_preset: input.size_preset ?? ver.size_preset,
    width_mm: input.width_mm ?? Number(ver.width_mm),
    height_mm: input.height_mm ?? Number(ver.height_mm),
    margin_top_mm: input.margin_top_mm ?? Number(ver.margin_top_mm),
    margin_right_mm: input.margin_right_mm ?? Number(ver.margin_right_mm),
    margin_bottom_mm: input.margin_bottom_mm ?? Number(ver.margin_bottom_mm),
    margin_left_mm: input.margin_left_mm ?? Number(ver.margin_left_mm),
    gap_mm: input.gap_mm ?? Number(ver.gap_mm),
    orientation: input.orientation ?? ver.orientation,
    dpi: input.dpi ?? ver.dpi,
    media_type: input.media_type ?? ver.media_type,
    barcode_format: input.barcode_format ?? ver.barcode_format,
    barcode_min_width_mm: input.barcode_min_width_mm ?? Number(ver.barcode_min_width_mm),
    barcode_quiet_zone_mm: input.barcode_quiet_zone_mm ?? Number(ver.barcode_quiet_zone_mm),
    default_copies: input.default_copies ?? ver.default_copies,
    layout_blocks: input.layout_blocks ?? ver.layout_blocks,
  };

  const report = validateLabelTemplateSpec(merged);
  const updated = await one(
    db,
    `UPDATE label_template_versions
     SET size_preset = $2, width_mm = $3, height_mm = $4,
         margin_top_mm = $5, margin_right_mm = $6, margin_bottom_mm = $7, margin_left_mm = $8, gap_mm = $9,
         orientation = $10, dpi = $11, media_type = $12, barcode_format = $13,
         barcode_min_width_mm = $14, barcode_quiet_zone_mm = $15, default_copies = $16,
         layout_blocks = $17::jsonb, validation_report = $18::jsonb, updated_at = now()
     WHERE id = $1
     RETURNING *, width_mm::float8, height_mm::float8`,
    [
      versionId,
      merged.size_preset,
      merged.width_mm,
      merged.height_mm,
      merged.margin_top_mm,
      merged.margin_right_mm,
      merged.margin_bottom_mm,
      merged.margin_left_mm,
      merged.gap_mm,
      merged.orientation,
      merged.dpi,
      merged.media_type,
      merged.barcode_format,
      merged.barcode_min_width_mm,
      merged.barcode_quiet_zone_mm,
      merged.default_copies,
      JSON.stringify(merged.layout_blocks),
      JSON.stringify(report),
    ],
  );
  return updated;
}

export async function publishTemplateVersion(db: DB, actor: Actor, versionId: string) {
  role(actor, "super_admin", "warehouse_admin");
  const ver = (
    await db.query<{
      id: string;
      template_id: string;
      status: string;
      warehouse_id: string | null;
      width_mm: string;
      height_mm: string;
      margin_top_mm: string;
      margin_right_mm: string;
      margin_bottom_mm: string;
      margin_left_mm: string;
      barcode_format: "CODE_128B" | "QR" | "CODE_128B_AND_QR";
      barcode_min_width_mm: string;
      barcode_quiet_zone_mm: string;
      layout_blocks: LayoutBlock[];
    }>(
      `SELECT v.*, t.warehouse_id
       FROM label_template_versions v
       JOIN label_templates t ON t.id = v.template_id
       WHERE v.id = $1 FOR UPDATE OF v`,
      [versionId],
    )
  ).rows[0];
  guard(ver, "NOT_FOUND", "Label template version not found.", 404);
  await assertWarehouseAccess(db, actor, ver.warehouse_id);
  guard(ver.status === "draft", "LABEL_TEMPLATE_IMMUTABLE", "Only draft template versions can be published.", 409);

  validateLabelTemplateSpec({
    width_mm: Number(ver.width_mm),
    height_mm: Number(ver.height_mm),
    margin_top_mm: Number(ver.margin_top_mm),
    margin_right_mm: Number(ver.margin_right_mm),
    margin_bottom_mm: Number(ver.margin_bottom_mm),
    margin_left_mm: Number(ver.margin_left_mm),
    barcode_format: ver.barcode_format,
    barcode_min_width_mm: Number(ver.barcode_min_width_mm),
    barcode_quiet_zone_mm: Number(ver.barcode_quiet_zone_mm),
    layout_blocks: ver.layout_blocks,
  });

  const published = await one(
    db,
    `UPDATE label_template_versions
     SET status = 'published', published_by = $2, published_at = now(), updated_at = now()
     WHERE id = $1
     RETURNING *, width_mm::float8, height_mm::float8`,
    [versionId, actor.id],
  );
  await db.query(`UPDATE label_templates SET active_version_id = $2, updated_at = now() WHERE id = $1`, [
    ver.template_id,
    versionId,
  ]);
  await audit(db, actor, "label_template_published", "label_template_versions", versionId, {
    template_id: ver.template_id,
  });
  return published;
}

export async function archiveTemplateVersion(db: DB, actor: Actor, versionId: string) {
  role(actor, "super_admin", "warehouse_admin");
  const ver = (
    await db.query<{ id: string; template_id: string; status: string; is_default: boolean; warehouse_id: string | null; active_version_id: string | null }>(
      `SELECT v.id, v.template_id, v.status, t.is_default, t.warehouse_id, t.active_version_id
       FROM label_template_versions v
       JOIN label_templates t ON t.id = v.template_id
       WHERE v.id = $1 FOR UPDATE OF v`,
      [versionId],
    )
  ).rows[0];
  guard(ver, "NOT_FOUND", "Label template version not found.", 404);
  await assertWarehouseAccess(db, actor, ver.warehouse_id);
  guard(ver.status === "published", "VALIDATION_FAILED", "Only published versions can be archived.", 422);
  guard(
    !(ver.is_default && ver.active_version_id === versionId),
    "CONFLICT",
    "Cannot archive the sole active default template version without publishing a replacement.",
    409,
  );
  const updated = await one(
    db,
    `UPDATE label_template_versions
     SET status = 'archived', archived_at = now(), updated_at = now()
     WHERE id = $1
     RETURNING id, template_id, version_no, status, archived_at`,
    [versionId],
  );
  if (ver.active_version_id === versionId) {
    const prevPub = (
      await db.query<{ id: string }>(
        `SELECT id FROM label_template_versions WHERE template_id = $1 AND status = 'published' ORDER BY version_no DESC LIMIT 1`,
        [ver.template_id],
      )
    ).rows[0];
    await db.query(`UPDATE label_templates SET active_version_id = $2, updated_at = now() WHERE id = $1`, [
      ver.template_id,
      prevPub?.id ?? null,
    ]);
  }
  await audit(db, actor, "label_template_archived", "label_template_versions", versionId, { template_id: ver.template_id });
  return updated;
}

export async function cloneLabelTemplate(db: DB, actor: Actor, sourceTemplateId: string, input: { template_code: string; name_zh?: string; name_en?: string }) {
  role(actor, "super_admin", "warehouse_admin");
  const src = await getLabelTemplateDetail(db, actor, sourceTemplateId);
  const srcTpl = src.template as Record<string, any>;
  await assertWarehouseAccess(db, actor, srcTpl.warehouse_id ?? null);
  const srcVer = (src.versions as Array<Record<string, any>>)[0];
  guard(srcVer, "NOT_FOUND", "Source template has no version to clone.", 404);
  return createLabelTemplate(db, actor, {
    template_code: input.template_code,
    label_type: srcTpl.label_type,
    name_zh: input.name_zh ?? `${srcTpl.name_zh}（副本）`,
    name_en: input.name_en ?? `${srcTpl.name_en} (Copy)`,
    description_zh: srcTpl.description_zh ?? undefined,
    description_en: srcTpl.description_en ?? undefined,
    warehouse_id: srcTpl.warehouse_id ?? null,
    applicable_station_types: srcTpl.applicable_station_types ?? [],
    is_default: false,
    size_preset: srcVer.size_preset,
    width_mm: Number(srcVer.width_mm),
    height_mm: Number(srcVer.height_mm),
    margin_top_mm: Number(srcVer.margin_top_mm),
    margin_right_mm: Number(srcVer.margin_right_mm),
    margin_bottom_mm: Number(srcVer.margin_bottom_mm),
    margin_left_mm: Number(srcVer.margin_left_mm),
    gap_mm: Number(srcVer.gap_mm),
    orientation: srcVer.orientation,
    dpi: Number(srcVer.dpi),
    media_type: srcVer.media_type,
    barcode_format: srcVer.barcode_format,
    barcode_min_width_mm: Number(srcVer.barcode_min_width_mm),
    barcode_quiet_zone_mm: Number(srcVer.barcode_quiet_zone_mm),
    default_copies: Number(srcVer.default_copies),
    layout_blocks: srcVer.layout_blocks,
  });
}

export async function testPrintLabelTemplate(db: DB, actor: Actor, templateId: string, versionId?: string) {
  role(actor, "super_admin", "warehouse_admin", "receiver");
  const tpl = await one<{ id: string; template_code: string; label_type: LabelType; warehouse_id: string | null; active_version_id: string | null }>(
    db,
    `SELECT id, template_code, label_type, warehouse_id, active_version_id FROM label_templates WHERE id = $1`,
    [templateId],
  );
  await assertWarehouseAccess(db, actor, tpl.warehouse_id);
  const verId = versionId ?? tpl.active_version_id;
  const ver = verId
    ? await one<Record<string, any>>(
        db,
        `SELECT *, width_mm::float8, height_mm::float8, gap_mm::float8 FROM label_template_versions WHERE id = $1 AND template_id = $2`,
        [verId, templateId],
      )
    : await one<Record<string, any>>(
        db,
        `SELECT *, width_mm::float8, height_mm::float8, gap_mm::float8 FROM label_template_versions WHERE template_id = $1 ORDER BY version_no DESC LIMIT 1`,
        [templateId],
      );

  const testCode = `TEST-${tpl.template_code.slice(0, 12)}-${randomBytes(3).toString("hex").toUpperCase()}`;
  const serial = `SER-TEST-${uuid().slice(0, 10).toUpperCase()}`;
  const payloadItem: ThermalItemPayload = {
    seq_no: 1,
    entity_code: testCode,
    label_serial: serial,
    qr_payload: testCode,
    fields: {
      title: "TEST SAMPLE LABEL",
      variant_summary: `${ver.width_mm}x${ver.height_mm}mm / ${ver.dpi}DPI`,
      order_public_no: "TEST-NON-PRODUCTION",
      receiving_code: "TEST-REC",
      received_date: new Date().toISOString().slice(0, 10),
      waybill_summary: "TEST-ONLY",
      warehouse_code: "TEST-WH",
      zone: "TEST-ZONE",
      aisle_rack_shelf_bin: "T-01-01",
      seal_code: testCode,
      status_badge: "TEST ONLY",
      do_not_open_notice: "TEST LABEL - NOT VALID",
      hold_banner: "TEST HOLD",
      exception_code: testCode,
      reason_summary: "TEMPLATE CALIBRATION TEST",
      batch_no: "TEST-BATCH",
      carton_index: "TEST 1/1",
      item_count: "TEST QTY",
      object_name: tpl.template_code,
      purpose_summary: "TEST ONLY",
    },
  };

  const pdfBytes = await renderJobPdfBuffer(
    { width_mm: Number(ver.width_mm), height_mm: Number(ver.height_mm), layout_blocks: ver.layout_blocks, is_test: true },
    [payloadItem],
  );
  const pngPreset = sizeToPreset(Number(ver.width_mm), Number(ver.height_mm));
  const pngBytes = await renderLabelPng(testCode, "item", pngPreset, {
    labelTitle: `TEST ${tpl.label_type.toUpperCase()}`,
    testBanner: true,
  });

  const jobId = uuid();
  const jobNo = `PJ-TEST-${Date.now().toString(36).toUpperCase()}`;
  const pdfKey = `labels/${jobId}`;
  const pngKey = `labels/${jobId}.png`;
  await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, 'application/pdf')`, [pdfKey, pdfBytes]);
  await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, 'image/png')`, [pngKey, pngBytes]);

  const zplPayload = generateZplCommands(
    {
      width_mm: Number(ver.width_mm),
      height_mm: Number(ver.height_mm),
      gap_mm: Number(ver.gap_mm),
      dpi: Number(ver.dpi),
      copies: 1,
      barcode_format: ver.barcode_format,
      layout_blocks: ver.layout_blocks,
      is_test: true,
    },
    [payloadItem],
  );
  const tsplPayload = generateTsplCommands(
    {
      width_mm: Number(ver.width_mm),
      height_mm: Number(ver.height_mm),
      gap_mm: Number(ver.gap_mm),
      dpi: Number(ver.dpi),
      copies: 1,
      barcode_format: ver.barcode_format,
      layout_blocks: ver.layout_blocks,
      is_test: true,
    },
    [payloadItem],
  );

  await db.query(
    `INSERT INTO label_print_jobs (
       id, job_no, warehouse_id, template_id, template_version_id, label_type,
       print_mode, effective_mode, protocol, dpi, size_preset, copies, is_test, status,
       pdf_file_key, png_file_key, command_payload, command_payload_sha256,
       total_items, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       'browser_pdf', 'browser_pdf', 'pdf', $7, $8, 1, true, 'generated',
       $9, $10, $11, $12, 1, $13
     )`,
    [
      jobId,
      jobNo,
      tpl.warehouse_id,
      templateId,
      ver.id,
      tpl.label_type,
      Number(ver.dpi),
      ver.size_preset,
      pdfKey,
      pngKey,
      zplPayload,
      sha256Hex(zplPayload),
      actor.id,
    ],
  );
  await db.query(
    `INSERT INTO label_print_job_items (
       job_id, seq_no, target_type, entity_code, label_serial, rendered_fields, status
     ) VALUES ($1, 1, 'test_sample', $2, $3, $4::jsonb, 'generated')`,
    [jobId, testCode, serial, JSON.stringify(payloadItem.fields)],
  );
  await db.query(
    `INSERT INTO label_print_events (job_id, event_type, to_status, actor_id, detail)
     VALUES ($1, 'test_label_generated', 'generated', $2, $3::jsonb)`,
    [jobId, actor.id, JSON.stringify({ test_code: testCode, template_id: templateId, version_id: ver.id })],
  );

  return {
    job_id: jobId,
    job_no: jobNo,
    is_test: true,
    test_code: testCode,
    label_serial: serial,
    size_preset: ver.size_preset,
    width_mm: Number(ver.width_mm),
    height_mm: Number(ver.height_mm),
    dpi: Number(ver.dpi),
    pdf_url: `${appOrigin()}/api/v1/staff/labels/${jobId}/file`,
    png_url: `${appOrigin()}/api/v1/staff/labels/${jobId}/preview.png`,
    zpl_preview: zplPayload,
    tspl_preview: tsplPayload,
    production_blocked_note: "TEST-* codes are blocked from production scanning and readback verification.",
  };
}

export async function listPrinterDevices(db: DB, actor: Actor, warehouseId?: string | null) {
  role(actor, "super_admin", "warehouse_admin", "receiver", "inspector");
  if (warehouseId) await assertWarehouseAccess(db, actor, warehouseId);
  const scoped = await resolveScopedWarehouses(db, actor);
  const rows = (
    await db.query(
      `SELECT d.id AS device_id, d.device_code, d.warehouse_id, w.warehouse_code, w.name_zh AS warehouse_name_zh,
              d.workstation_id AS device_workstation_id, d.device_role, d.manufacturer, d.model, d.serial_number,
              d.approval_status, d.online_status, d.last_calibrated_at, d.calibration_due_at,
              p.print_mode, p.protocol, p.dpi, p.supported_sizes, p.default_label_types,
              p.bridge_endpoint_url, p.bridge_client_version, p.bridge_whitelist_printer_name,
              p.fallback_mode, p.connection_verified_at, p.last_test_print_at, p.last_heartbeat_at,
              p.last_error_code, p.last_error_message,
              (p.hmac_secret_ciphertext IS NOT NULL) AS bridge_paired
       FROM warehouse_devices d
       JOIN warehouses w ON w.id = d.warehouse_id
       LEFT JOIN printer_device_configs p ON p.device_id = d.id
       WHERE d.device_role IN ('printer', 'scanner')
         AND ($1::uuid IS NULL OR d.warehouse_id = $1::uuid)
         AND ($2::uuid[] IS NULL OR d.warehouse_id = ANY($2::uuid[]))
       ORDER BY w.warehouse_code, d.device_role, d.device_code`,
      [warehouseId ?? null, scoped],
    )
  ).rows;
  return { items: rows };
}

export async function upsertPrinterDeviceConfig(db: DB, actor: Actor, deviceId: string, rawInput: unknown) {
  role(actor, "super_admin", "warehouse_admin");
  const input = upsertPrinterConfigSchema.parse(rawInput);
  const dev = await one<{ id: string; warehouse_id: string; device_role: string; approval_status: string }>(
    db,
    `SELECT id, warehouse_id, device_role, approval_status FROM warehouse_devices WHERE id = $1`,
    [deviceId],
  );
  guard(
    dev.device_role === "printer" || dev.device_role === "scanner",
    "VALIDATION_FAILED",
    "Only printer or scanner devices can be configured here.",
    422,
  );
  await assertWarehouseAccess(db, actor, dev.warehouse_id);

  if (input.workstation_id) {
    const ws = await one<{ warehouse_id: string }>(db, `SELECT warehouse_id FROM workstations WHERE id = $1`, [input.workstation_id]);
    guard(
      ws.warehouse_id === dev.warehouse_id,
      "WAREHOUSE_SCOPE_DENIED",
      "Workstation belongs to a different warehouse than this printer device.",
      403,
    );
  }

  let normalizedBridgeUrl: string | null = null;
  if (input.bridge_endpoint_url) {
    normalizedBridgeUrl = validateLocalBridgeUrl(input.bridge_endpoint_url);
  }
  if (input.print_mode === "local_bridge") {
    guard(
      Boolean(normalizedBridgeUrl && input.bridge_whitelist_printer_name),
      "VALIDATION_FAILED",
      "Local bridge mode requires both a loopback bridge_endpoint_url and a whitelisted printer name.",
      422,
    );
  }

  const saved = await one(
    db,
    `INSERT INTO printer_device_configs (
       device_id, warehouse_id, workstation_id, print_mode, protocol, dpi,
       supported_sizes, default_label_types, bridge_endpoint_url, bridge_client_version,
       bridge_whitelist_printer_name, configured_by, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::text[], $9, $10, $11, $12, now())
     ON CONFLICT (device_id) DO UPDATE SET
       workstation_id = excluded.workstation_id,
       print_mode = excluded.print_mode,
       protocol = excluded.protocol,
       dpi = excluded.dpi,
       supported_sizes = excluded.supported_sizes,
       default_label_types = excluded.default_label_types,
       bridge_endpoint_url = excluded.bridge_endpoint_url,
       bridge_client_version = excluded.bridge_client_version,
       bridge_whitelist_printer_name = excluded.bridge_whitelist_printer_name,
       configured_by = excluded.configured_by,
       updated_at = now()
     RETURNING device_id, warehouse_id, workstation_id, print_mode, protocol, dpi,
               supported_sizes, default_label_types, bridge_endpoint_url, bridge_whitelist_printer_name,
               fallback_mode, (hmac_secret_ciphertext IS NOT NULL) AS bridge_paired, updated_at`,
    [
      deviceId,
      dev.warehouse_id,
      input.workstation_id ?? null,
      input.print_mode,
      input.protocol,
      input.dpi,
      input.supported_sizes,
      input.default_label_types,
      normalizedBridgeUrl,
      input.bridge_client_version ?? null,
      input.bridge_whitelist_printer_name ?? null,
      actor.id,
    ],
  );
  await audit(db, actor, "printer_device_configured", "printer_device_configs", deviceId, {
    print_mode: input.print_mode,
    protocol: input.protocol,
    dpi: input.dpi,
  });
  return saved;
}

export async function pairPrinterBridge(db: DB, actor: Actor, deviceId: string, ttlMinutes = 15) {
  role(actor, "super_admin", "warehouse_admin");
  const dev = await one<{ id: string; warehouse_id: string; device_code: string; device_role: string; approval_status: string }>(
    db,
    `SELECT id, warehouse_id, device_code, device_role, approval_status FROM warehouse_devices WHERE id = $1 FOR UPDATE`,
    [deviceId],
  );
  guard(dev.device_role === "printer", "VALIDATION_FAILED", "Bridge pairing is only supported for printer devices.", 422);
  guard(
    dev.approval_status === "approved",
    "DEVICE_NOT_AUTHORIZED",
    "Printer device must be approved in Device Authorization Center before bridge pairing.",
    409,
  );
  await assertWarehouseAccess(db, actor, dev.warehouse_id);

  const cfg = (await db.query<{ bridge_endpoint_url: string | null; bridge_whitelist_printer_name: string | null }>(
    `SELECT bridge_endpoint_url, bridge_whitelist_printer_name FROM printer_device_configs WHERE device_id = $1`,
    [deviceId],
  )).rows[0];
  guard(
    cfg?.bridge_endpoint_url && cfg?.bridge_whitelist_printer_name,
    "VALIDATION_FAILED",
    "Configure loopback bridge_endpoint_url and bridge_whitelist_printer_name before pairing.",
    422,
  );

  const rawSecret = randomBytes(32).toString("hex");
  const pairingToken = `QCW-PB-${randomBytes(12).toString("hex").toUpperCase()}`;
  const pairingHash = createHash("sha256").update(pairingToken).digest("hex");
  const expiresAt = new Date(Date.now() + Math.max(5, Math.min(60, ttlMinutes)) * 60_000).toISOString();

  await db.query(
    `UPDATE printer_device_configs
     SET hmac_secret_ciphertext = $2,
         pairing_token_hash = $3,
         pairing_expires_at = $4,
         connection_verified_at = now(),
         configured_by = $5,
         updated_at = now()
     WHERE device_id = $1`,
    [deviceId, encryptSecret(rawSecret).toString("hex"), pairingHash, expiresAt, actor.id],
  );

  await audit(db, actor, "printer_bridge_paired", "printer_device_configs", deviceId, {
    device_code: dev.device_code,
    expires_at: expiresAt,
    secret_masked: `${rawSecret.slice(0, 4)}****${rawSecret.slice(-4)}`,
  });

  // Pairing credentials are returned strictly once to setup the local bridge process
  return {
    device_id: deviceId,
    device_code: dev.device_code,
    bridge_endpoint_url: cfg.bridge_endpoint_url,
    whitelisted_printer_name: cfg.bridge_whitelist_printer_name,
    pairing_token: pairingToken,
    hmac_secret: rawSecret,
    expires_at: expiresAt,
  };
}

type ResolvedTarget = {
  target_type: LabelType;
  target_id: string;
  entity_code: string;
  warehouse_id: string | null;
  fields: Record<string, string>;
  legacy_entity_type: string;
};

async function resolveLabelTargets(db: DB, actor: Actor, labelType: LabelType, targetIds: string[]): Promise<ResolvedTarget[]> {
  const uniqueIds = [...new Set(targetIds)];
  const out: ResolvedTarget[] = [];

  if (labelType === "item") {
    const { rows } = await db.query<{
      id: string;
      code: string;
      warehouse_id: string | null;
      title: string | null;
      variant_summary: string | null;
      order_public_no: string | null;
    }>(
      `SELECT w.id, w.code, sl.warehouse_id,
              COALESCE(o_info.sku, w.code) AS title,
              COALESCE(w.identity_state || '/' || w.condition_state, 'standard') AS variant_summary,
              o_info.public_no AS order_public_no
       FROM warehouse_items w
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN LATERAL (
         SELECT o.public_no, l.options->>'sku' AS sku
         FROM order_line_item_links l2
         JOIN order_lines l ON l.id = l2.order_line_id
         JOIN orders o ON o.id = l.order_id
         WHERE l2.item_id = w.id AND l2.unlinked_at IS NULL
         LIMIT 1
       ) o_info ON true
       WHERE w.id = ANY($1::uuid[])
       ORDER BY w.code`,
      [uniqueIds],
    );
    guard(rows.length === uniqueIds.length, "NOT_FOUND", "One or more warehouse items were not found.", 404);
    for (const r of rows) {
      await assertWarehouseAccess(db, actor, r.warehouse_id);
      out.push({
        target_type: "item",
        target_id: r.id,
        entity_code: r.code,
        warehouse_id: r.warehouse_id,
        legacy_entity_type: "warehouse_items",
        fields: {
          title: r.title ?? r.code,
          variant_summary: r.variant_summary ?? "standard",
          order_public_no: r.order_public_no ?? "UNASSIGNED",
        },
      });
    }
    return out;
  }

  if (labelType === "package") {
    const { rows } = await db.query<{
      id: string;
      code: string;
      warehouse_id: string | null;
      received_at: Date;
      receiving_code: string | null;
      tracking_norm: string | null;
    }>(
      `SELECT p.id, p.code, sl.warehouse_id, p.received_at,
              (SELECT crp.receiving_code FROM customer_receiving_profiles crp WHERE crp.org_id = p.org_id LIMIT 1) AS receiving_code,
              (SELECT t.tracking_norm FROM tracking_records t WHERE t.package_id = p.id AND t.direction = 'inbound' AND t.closed_at IS NULL LIMIT 1) AS tracking_norm
       FROM packages p
       LEFT JOIN storage_locations sl ON sl.id = p.location_id
       WHERE p.id = ANY($1::uuid[])
       ORDER BY p.code`,
      [uniqueIds],
    );
    guard(rows.length === uniqueIds.length, "NOT_FOUND", "One or more packages were not found.", 404);
    for (const r of rows) {
      await assertWarehouseAccess(db, actor, r.warehouse_id);
      out.push({
        target_type: "package",
        target_id: r.id,
        entity_code: r.code,
        warehouse_id: r.warehouse_id,
        legacy_entity_type: "packages",
        fields: {
          receiving_code: r.receiving_code ?? "UNATTRIBUTED",
          received_date: new Date(r.received_at).toISOString().slice(0, 10),
          waybill_summary: r.tracking_norm ? `WB:${r.tracking_norm.slice(-8)}` : "NO-WB",
        },
      });
    }
    return out;
  }

  if (labelType === "location") {
    const { rows } = await db.query<{
      id: string;
      code: string;
      zone: string;
      warehouse_id: string | null;
      warehouse_code: string | null;
    }>(
      `SELECT sl.id, sl.code, sl.zone, sl.warehouse_id, w.warehouse_code
       FROM storage_locations sl
       LEFT JOIN warehouses w ON w.id = sl.warehouse_id
       WHERE sl.id = ANY($1::uuid[])
       ORDER BY sl.code`,
      [uniqueIds],
    );
    guard(rows.length === uniqueIds.length, "NOT_FOUND", "One or more storage locations were not found.", 404);
    for (const r of rows) {
      await assertWarehouseAccess(db, actor, r.warehouse_id);
      out.push({
        target_type: "location",
        target_id: r.id,
        entity_code: r.code,
        warehouse_id: r.warehouse_id,
        legacy_entity_type: "storage_locations",
        fields: {
          warehouse_code: r.warehouse_code ?? "WH-MAIN",
          zone: r.zone,
          aisle_rack_shelf_bin: r.code,
        },
      });
    }
    return out;
  }

  if (labelType === "reference_seal") {
    const { rows } = await db.query<{
      id: string;
      item_code: string;
      warehouse_id: string | null;
      seal_code: string | null;
      state: string;
    }>(
      `SELECT r.id, w.code AS item_code, sl.warehouse_id, r.authorization_snapshot->>'seal_code' AS seal_code, r.state
       FROM reference_samples r
       JOIN warehouse_items w ON w.id = r.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE r.id = ANY($1::uuid[])
       ORDER BY r.revision DESC`,
      [uniqueIds],
    );
    const foundRefIds = new Set(rows.map((r) => r.id));
    const missingRefIds = uniqueIds.filter((uid) => !foundRefIds.has(uid));
    const goldenRows =
      missingRefIds.length > 0
        ? (
            await db.query<{
              id: string;
              item_code: string;
              warehouse_id: string | null;
              seal_code: string | null;
              state: string;
            }>(
              `SELECT g.id, w.code AS item_code, COALESCE(sl.warehouse_id, g.warehouse_id) AS warehouse_id,
                      COALESCE(g.seal_code, g.benchmark_code) AS seal_code, g.state
               FROM golden_sample_benchmarks g
               JOIN warehouse_items w ON w.id = g.item_id
               LEFT JOIN storage_locations sl ON sl.id = COALESCE(g.vault_location_id, w.location_id)
               WHERE g.id = ANY($1::uuid[])
               ORDER BY g.version DESC`,
              [missingRefIds],
            )
          ).rows
        : [];
    guard(
      rows.length + goldenRows.length === uniqueIds.length,
      "NOT_FOUND",
      "One or more reference sample seals were not found.",
      404,
    );
    for (const r of rows) {
      await assertWarehouseAccess(db, actor, r.warehouse_id);
      const code = r.seal_code || `GS-${r.item_code}`;
      out.push({
        target_type: "reference_seal",
        target_id: r.id,
        entity_code: code,
        warehouse_id: r.warehouse_id,
        legacy_entity_type: "reference_samples",
        fields: {
          seal_code: code,
          status_badge: `SEAL:${r.state.toUpperCase()}`,
          do_not_open_notice: "GOLDEN SAMPLE SEALED - DO NOT OPEN",
        },
      });
    }
    for (const g of goldenRows) {
      await assertWarehouseAccess(db, actor, g.warehouse_id);
      const code = g.seal_code || `GS-${g.item_code}`;
      out.push({
        target_type: "reference_seal",
        target_id: g.id,
        entity_code: code,
        warehouse_id: g.warehouse_id,
        legacy_entity_type: "golden_sample_benchmarks",
        fields: {
          seal_code: code,
          status_badge: `GOLDEN:${g.state.toUpperCase()}`,
          do_not_open_notice: "GOLDEN SAMPLE SEALED - DO NOT OPEN",
        },
      });
    }
    return out;
  }

  if (labelType === "exception_quarantine") {
    const { rows } = await db.query<{
      id: string;
      item_code: string;
      warehouse_id: string | null;
      state: string;
    }>(
      `SELECT ic.id, w.code AS item_code, sl.warehouse_id, ic.state
       FROM incident_cases ic
       JOIN warehouse_items w ON w.id = ic.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE ic.id = ANY($1::uuid[])`,
      [uniqueIds],
    );
    guard(rows.length === uniqueIds.length, "NOT_FOUND", "One or more incident quarantine cases were not found.", 404);
    for (const r of rows) {
      await assertWarehouseAccess(db, actor, r.warehouse_id);
      const excCode = `HOLD-${r.item_code}`;
      out.push({
        target_type: "exception_quarantine",
        target_id: r.id,
        entity_code: r.item_code,
        warehouse_id: r.warehouse_id,
        legacy_entity_type: "incident_cases",
        fields: {
          hold_banner: "QUARANTINE HOLD - NO DISPATCH",
          exception_code: excCode,
          reason_summary: `CASE:${r.state.toUpperCase()}`,
        },
      });
    }
    return out;
  }

  if (labelType === "outbound_carton") {
    const { rows } = await db.query<{
      id: string;
      state: string;
      action: string;
      item_cnt: string;
    }>(
      `SELECT db.id, db.state, db.action,
              (SELECT count(*)::text FROM dispatch_batch_items dbi WHERE dbi.batch_id = db.id AND dbi.released_at IS NULL) AS item_cnt
       FROM dispatch_batches db
       WHERE db.id = ANY($1::uuid[])`,
      [uniqueIds],
    );
    guard(rows.length === uniqueIds.length, "NOT_FOUND", "One or more outbound dispatch batches were not found.", 404);
    for (const [idx, r] of rows.entries()) {
      const internalCode = `OB-${r.id.slice(0, 8).toUpperCase()}`;
      out.push({
        target_type: "outbound_carton",
        target_id: r.id,
        entity_code: internalCode,
        warehouse_id: null,
        legacy_entity_type: "dispatch_batches",
        fields: {
          batch_no: internalCode,
          carton_index: `CTN ${idx + 1}/${rows.length}`,
          item_count: `${r.item_cnt} PCS (${r.action})`,
        },
      });
    }
    return out;
  }

  // tote_station_device: supports warehouse_containers, workstations, or warehouse_devices
  const { rows: containers } = await db.query<{ id: string; code: string; warehouse_id: string; ctype: string }>(
    `SELECT id, container_code AS code, warehouse_id, container_type AS ctype
     FROM warehouse_containers WHERE id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const byId = new Map<string, ResolvedTarget>();
  for (const c of containers) {
    await assertWarehouseAccess(db, actor, c.warehouse_id);
    byId.set(c.id, {
      target_type: "tote_station_device",
      target_id: c.id,
      entity_code: c.code,
      warehouse_id: c.warehouse_id,
      legacy_entity_type: "warehouse_containers",
      fields: { object_name: c.code, purpose_summary: `CONTAINER:${c.ctype.toUpperCase()}` },
    });
  }
  const missingForStation = uniqueIds.filter((id) => !byId.has(id));
  if (missingForStation.length > 0) {
    const { rows: stations } = await db.query<{ id: string; code: string; warehouse_id: string; stype: string }>(
      `SELECT id, station_code AS code, warehouse_id, station_type AS stype FROM workstations WHERE id = ANY($1::uuid[])`,
      [missingForStation],
    );
    for (const s of stations) {
      await assertWarehouseAccess(db, actor, s.warehouse_id);
      byId.set(s.id, {
        target_type: "tote_station_device",
        target_id: s.id,
        entity_code: s.code,
        warehouse_id: s.warehouse_id,
        legacy_entity_type: "workstations",
        fields: { object_name: s.code, purpose_summary: s.stype.toUpperCase() },
      });
    }
  }
  const missingForDev = uniqueIds.filter((id) => !byId.has(id));
  if (missingForDev.length > 0) {
    const { rows: devs } = await db.query<{ id: string; code: string; warehouse_id: string; role_name: string }>(
      `SELECT id, device_code AS code, warehouse_id, device_role AS role_name FROM warehouse_devices WHERE id = ANY($1::uuid[])`,
      [missingForDev],
    );
    for (const d of devs) {
      await assertWarehouseAccess(db, actor, d.warehouse_id);
      byId.set(d.id, {
        target_type: "tote_station_device",
        target_id: d.id,
        entity_code: d.code,
        warehouse_id: d.warehouse_id,
        legacy_entity_type: "warehouse_devices",
        fields: { object_name: d.code, purpose_summary: `DEV:${d.role_name.toUpperCase()}` },
      });
    }
  }
  guard(byId.size === uniqueIds.length, "NOT_FOUND", "One or more containers, workstations, or devices were not found.", 404);
  for (const id of uniqueIds) out.push(byId.get(id)!);
  return out;
}

export async function createPrintJob(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "super_admin");
  const input = createPrintJobSchema.parse(rawInput);
  if (input.warehouse_id) await assertWarehouseAccess(db, actor, input.warehouse_id);

  const targets = await resolveLabelTargets(db, actor, input.label_type, input.target_ids);
  const resolvedWarehouseId =
    input.warehouse_id ?? targets.find((t) => t.warehouse_id)?.warehouse_id ?? null;

  // Check warehouse scope alignment on explicit device / workstation
  let deviceRow: {
    id: string;
    device_code: string;
    warehouse_id: string;
    device_role: string;
    approval_status: string;
    online_status: string;
    protocol: string | null;
    dpi: number | null;
    bridge_endpoint_url: string | null;
    bridge_whitelist_printer_name: string | null;
    hmac_secret_ciphertext: string | null;
  } | null = null;
  if (input.device_id) {
    deviceRow = (
      await db.query(
        `SELECT d.id, d.device_code, d.warehouse_id, d.device_role, d.approval_status, d.online_status,
                p.protocol, p.dpi, p.bridge_endpoint_url, p.bridge_whitelist_printer_name, p.hmac_secret_ciphertext
         FROM warehouse_devices d
         LEFT JOIN printer_device_configs p ON p.device_id = d.id
         WHERE d.id = $1`,
        [input.device_id],
      )
    ).rows[0] ?? null;
    guard(deviceRow, "NOT_FOUND", "Printer device not found.", 404);
    guard(deviceRow.device_role === "printer", "VALIDATION_FAILED", "Selected device is not a printer.", 422);
    await assertWarehouseAccess(db, actor, deviceRow.warehouse_id);
    if (resolvedWarehouseId && deviceRow.warehouse_id !== resolvedWarehouseId) {
      guard(
        false,
        "WAREHOUSE_SCOPE_DENIED",
        "Printer warehouse does not match target object warehouse.",
        403,
      );
    }
  }

  const effectiveWarehouseId = resolvedWarehouseId ?? deviceRow?.warehouse_id ?? null;
  const lockKey = input.idempotency_key
    ? `print_job:idem:${effectiveWarehouseId ?? "global"}:${input.idempotency_key}`
    : `print_job:targets:${[...new Set(input.target_ids)].sort().join(",")}`;
  await lock(db, lockKey);

  if (input.idempotency_key) {
    const existing = (
      await db.query<{ id: string }>(
        `SELECT id FROM label_print_jobs
         WHERE idempotency_key = $1
           AND COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
        [input.idempotency_key, effectiveWarehouseId],
      )
    ).rows[0];
    if (existing) {
      return getPrintJobDetail(db, actor, existing.id);
    }
  }

  const recoveryItems=targets.filter(target=>target.target_type==="item").map(target=>target.target_id);
  const activeRecovery=new Set((await db.query<{item_id:string}>(`
    SELECT DISTINCT item_id FROM receiving_exceptions WHERE item_id=ANY($1::uuid[])
      AND exception_type='mislabelled_item' AND scope_level='item_level' AND status<>'resolved'`,[recoveryItems])).rows.map(row=>row.item_id));

  // Resolve template & published version (strictly published/active for production print jobs)
  let tplVer: Record<string, any> | undefined;
  if (input.template_version_id) {
    tplVer = (
      await db.query(
        `SELECT v.*, t.template_code, t.label_type, t.warehouse_id AS tpl_warehouse_id,
                v.width_mm::float8, v.height_mm::float8, v.gap_mm::float8
         FROM label_template_versions v
         JOIN label_templates t ON t.id = v.template_id
         WHERE v.id = $1 AND v.status = 'published' AND t.status = 'active'`,
        [input.template_version_id],
      )
    ).rows[0];
  } else if (input.template_id) {
    tplVer = (
      await db.query(
        `SELECT v.*, t.template_code, t.label_type, t.warehouse_id AS tpl_warehouse_id,
                v.width_mm::float8, v.height_mm::float8, v.gap_mm::float8
         FROM label_templates t
         JOIN label_template_versions v ON v.id = t.active_version_id
         WHERE t.id = $1 AND t.status = 'active' AND v.status = 'published'`,
        [input.template_id],
      )
    ).rows[0];
  } else {
    tplVer = (
      await db.query(
        `SELECT v.*, t.template_code, t.label_type, t.warehouse_id AS tpl_warehouse_id,
                v.width_mm::float8, v.height_mm::float8, v.gap_mm::float8
         FROM label_templates t
         JOIN label_template_versions v ON v.id = t.active_version_id
         WHERE t.label_type = $1 AND t.status = 'active' AND t.is_default = true AND v.status = 'published'
           AND (t.warehouse_id = $2::uuid OR t.warehouse_id IS NULL)
           AND (NOT $3::boolean OR v.layout_blocks @> '[{"type":"qr"}]'::jsonb)
         ORDER BY (t.warehouse_id IS NOT NULL) DESC, t.created_at DESC
         LIMIT 1`,
        [input.label_type, resolvedWarehouseId, activeRecovery.size>0],
      )
    ).rows[0];
  }
  guard(tplVer,activeRecovery.size?"MISLABEL_REPRINT_QR_REQUIRED":"NOT_FOUND",
    activeRecovery.size?"No published default label has the QR required for a replacement sticker.":"Published internal label template not found.",
    activeRecovery.size?422:404);
  await assertWarehouseAccess(db, actor, tplVer.tpl_warehouse_id ?? null);
  guard(tplVer.label_type === input.label_type, "VALIDATION_FAILED", "Template category does not match requested label_type.", 422);

  // Check prior print counts across new label_print_job_items & legacy audit_events (reprints preserve exact same entity_code)
  const itemEntries: {
    target: ResolvedTarget;
    isReprint: boolean;
    seqCount: number;
    serial: string;
    recovery: boolean;
    voidIds: string[];
  }[] = [];

  for (const t of targets) {
    const prevItems = (
      await db.query<{ id: string; print_sequence_no: number; status: string }>(
        `SELECT id, print_sequence_no, status
         FROM label_print_job_items
         WHERE target_type = $1 AND target_id = $2
         ORDER BY print_sequence_no DESC`,
        [t.target_type, t.target_id],
      )
    ).rows;
    const legacyCnt = (
      await one<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM audit_events WHERE entity_type = $1 AND entity_id = $2 AND action IN ('print_label', 'reprint_label')`,
        [t.legacy_entity_type, t.target_id],
      )
    ).n;
    const priorTotal = Math.max(prevItems.length, legacyCnt);
    const isReprint = priorTotal > 0;
    if (isReprint) {
      guard(
        Boolean(input.reprint_reason && input.reprint_reason.trim().length >= 2),
        "REPRINT_REASON_REQUIRED",
        `Provide reprint_reason when reprinting existing label for '${t.entity_code}'.`,
        422,
      );
    }
    const toVoid = prevItems.filter((p) => !["voided", "quarantined"].includes(p.status)).map((p) => p.id);
    const serial = `LBL-${t.entity_code.replace(/[^A-Z0-9-]/gi, "").slice(0, 14)}-${randomBytes(3).toString("hex").toUpperCase()}`;
    const recovery=t.target_type==="item" && activeRecovery.has(t.target_id);
    if(recovery)guard((tplVer.layout_blocks as {type?:string}[]).some(block=>block.type==="qr"),
      "MISLABEL_REPRINT_QR_REQUIRED","Select a label template with a QR code to print a replacement sticker.",422);
    itemEntries.push({
      target: t,
      recovery,
      isReprint,
      seqCount: priorTotal + 1,
      serial,
      voidIds: toVoid,
    });
  }

  // Evaluate bridge availability vs honest browser_pdf fallback
  let effectiveMode: "browser_pdf" | "local_bridge" = input.print_mode;
  let fallbackUsed = false;
  let fallbackReason: string | null = null;
  let bridgeSecret: string | null = null;

  if (input.print_mode === "local_bridge") {
    const offlineReasons: string[] = [];
    if (!deviceRow) {
      offlineReasons.push("no_printer_device_selected");
    } else {
      if (deviceRow.approval_status !== "approved") offlineReasons.push(`device_approval_${deviceRow.approval_status}`);
      if (deviceRow.online_status !== "online") offlineReasons.push(`device_${deviceRow.online_status}`);
      if (!deviceRow.bridge_endpoint_url || !deviceRow.bridge_whitelist_printer_name) offlineReasons.push("bridge_not_configured");
      if (!deviceRow.hmac_secret_ciphertext) offlineReasons.push("bridge_not_paired");
    }
    if (offlineReasons.length > 0) {
      if (!input.allow_fallback) {
        guard(
          false,
          "PRINTER_OFFLINE_USE_FALLBACK",
          `Printer unavailable for direct bridge print (${offlineReasons.join(", ")}); switch to browser_pdf fallback.`,
          409,
        );
      }
      effectiveMode = "browser_pdf";
      fallbackUsed = true;
      fallbackReason = offlineReasons.join(", ");
    } else {
      bridgeSecret = decryptSecret(Buffer.from(deviceRow!.hmac_secret_ciphertext!, "hex"));
    }
  }

  const effectiveDpi = deviceRow?.dpi ?? Number(tplVer.dpi ?? 203);
  const copies = input.copies ?? Number(tplVer.default_copies ?? 1);
  const effectiveProtocol =
    effectiveMode === "local_bridge" && deviceRow?.protocol && deviceRow.protocol !== "pdf"
      ? deviceRow.protocol
      : effectiveMode === "local_bridge"
        ? "zpl"
        : "pdf";

  const payloadItems: ThermalItemPayload[] = itemEntries.map((entry, idx) => ({
    seq_no: idx + 1,
    entity_code: entry.target.entity_code,
    label_serial: entry.serial,
    // Keep the physical unit barcode unchanged; only recovery QR identifies the replacement sticker.
    qr_payload: entry.recovery ? entry.serial : entry.target.entity_code,
    fields: entry.target.fields,
  }));

  const pdfBytes = await renderJobPdfBuffer(
    { width_mm: Number(tplVer.width_mm), height_mm: Number(tplVer.height_mm), layout_blocks: tplVer.layout_blocks, is_test: false },
    payloadItems,
  );
  const firstPayload = payloadItems[0];
  const pngType: "package" | "item" | "location" =
    input.label_type === "package" ? "package" : input.label_type === "location" ? "location" : "item";
  const pngPreset = sizeToPreset(Number(tplVer.width_mm), Number(tplVer.height_mm));
  const pngBytes = await renderLabelPng(firstPayload.entity_code, pngType, pngPreset, {
    labelTitle: input.label_type.toUpperCase(),
    qrPayload: firstPayload.qr_payload,
  });

  const commandPayload =
    effectiveProtocol === "tspl"
      ? generateTsplCommands(
          {
            width_mm: Number(tplVer.width_mm),
            height_mm: Number(tplVer.height_mm),
            gap_mm: Number(tplVer.gap_mm),
            dpi: effectiveDpi,
            copies,
            barcode_format: tplVer.barcode_format,
            layout_blocks: tplVer.layout_blocks,
          },
          payloadItems,
        )
      : generateZplCommands(
          {
            width_mm: Number(tplVer.width_mm),
            height_mm: Number(tplVer.height_mm),
            gap_mm: Number(tplVer.gap_mm),
            dpi: effectiveDpi,
            copies,
            barcode_format: tplVer.barcode_format,
            layout_blocks: tplVer.layout_blocks,
          },
          payloadItems,
        );
  const payloadSha = sha256Hex(commandPayload);

  const jobId = uuid();
  const jobNo = `PJ-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const pdfKey = `labels/${jobId}`;
  const pngKey = `labels/${jobId}.png`;
  await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, 'application/pdf')`, [pdfKey, pdfBytes]);
  await db.query(`INSERT INTO private_files(key, data, mime) VALUES ($1, $2, 'image/png')`, [pngKey, pngBytes]);

  const initialJobStatus = effectiveMode === "local_bridge" ? "queued" : "awaiting_readback";
  const initialItemStatus = effectiveMode === "local_bridge" ? "queued" : "awaiting_readback";

  let bridgeNonce: string | null = null;
  let bridgeExpIso: string | null = null;
  let bridgeTicket: BridgeDispatchPayload | null = null;
  let bridgeSignature: string | null = null;
  if (effectiveMode === "local_bridge" && bridgeSecret && deviceRow) {
    bridgeNonce = randomBytes(16).toString("hex");
    const expSec = Math.floor(Date.now() / 1000) + 120;
    bridgeExpIso = new Date(expSec * 1000).toISOString();
    bridgeTicket = {
      job_id: jobId,
      job_no: jobNo,
      device_id: deviceRow.id,
      warehouse_id: deviceRow.warehouse_id,
      workstation_id: input.workstation_id ?? null,
      whitelisted_printer_name: deviceRow.bridge_whitelist_printer_name!,
      protocol: effectiveProtocol,
      dpi: effectiveDpi,
      copies,
      payload_sha256: payloadSha,
      nonce: bridgeNonce,
      exp: expSec,
    };
    bridgeSignature = signBridgeDispatchTicket(bridgeSecret, bridgeTicket);
  }

  await db.query(
    `INSERT INTO label_print_jobs (
       id, job_no, idempotency_key, warehouse_id, workstation_id, device_id,
       template_id, template_version_id, label_type,
       print_mode, effective_mode, fallback_used, fallback_reason,
       protocol, dpi, size_preset, copies, is_test, reprint_reason, status,
       pdf_file_key, png_file_key, command_payload, command_payload_sha256,
       total_items, bridge_nonce, bridge_ticket_expires_at, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15, $16, $17, false, $18, $19,
       $20, $21, $22, $23,
       $24, $25, $26, $27
     )`,
    [
      jobId,
      jobNo,
      input.idempotency_key ?? null,
      resolvedWarehouseId ?? deviceRow?.warehouse_id ?? null,
      input.workstation_id ?? null,
      deviceRow?.id ?? null,
      tplVer.template_id,
      tplVer.id,
      input.label_type,
      input.print_mode,
      effectiveMode,
      fallbackUsed,
      fallbackReason,
      effectiveProtocol,
      effectiveDpi,
      tplVer.size_preset,
      copies,
      input.reprint_reason ?? null,
      initialJobStatus,
      pdfKey,
      pngKey,
      commandPayload,
      payloadSha,
      itemEntries.length,
      bridgeNonce,
      bridgeExpIso,
      actor.id,
    ],
  );

  const supersededJobIds = new Set<string>();
  const voidedItemTargetIds = new Set<string>();
  for (const [idx, entry] of itemEntries.entries()) {
    if (entry.voidIds.length > 0) {
      const voidedRows = (
        await db.query<{ job_id: string; target_type: string; target_id: string | null }>(
          `UPDATE label_print_job_items
           SET status = 'voided', voided_reason = $2, voided_by = $3, voided_at = now(), updated_at = now()
           WHERE id = ANY($1::uuid[])
           RETURNING job_id, target_type, target_id`,
          [entry.voidIds, `Superseded by reprint (${input.reprint_reason})`, actor.id],
        )
      ).rows;
      for (const vr of voidedRows) {
        if (vr.job_id !== jobId) supersededJobIds.add(vr.job_id);
        if (vr.target_type === "item" && vr.target_id) voidedItemTargetIds.add(vr.target_id);
      }
    }
    const itemId = uuid();
    await db.query(
      `INSERT INTO label_print_job_items (
         id, job_id, seq_no, target_type, target_id, entity_code, label_serial,
         rendered_fields, is_reprint, print_sequence_no, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
      [
        itemId,
        jobId,
        idx + 1,
        entry.target.target_type,
        entry.target.target_id,
        entry.target.entity_code,
        entry.serial,
        JSON.stringify(entry.recovery ? {...entry.target.fields, qr_payload:entry.serial} : entry.target.fields),
        entry.isReprint,
        entry.seqCount,
        initialItemStatus,
      ],
    );
    await audit(db, actor, entry.isReprint ? "reprint_label" : "print_label", entry.target.legacy_entity_type, entry.target.target_id, {
      print_id: jobId,
      job_no: jobNo,
      code: entry.target.entity_code,
      label_serial: entry.serial,
      print_count: entry.seqCount,
      effective_mode: effectiveMode,
      ...(input.reprint_reason ? { reprint_reason: input.reprint_reason } : {}),
    });
  }

  await db.query(
    `INSERT INTO label_print_events (job_id, event_type, to_status, actor_id, device_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      jobId,
      fallbackUsed ? "job_created_with_pdf_fallback" : "job_created",
      initialJobStatus,
      actor.id,
      deviceRow?.id ?? null,
      JSON.stringify({ total_items: itemEntries.length, effective_mode: effectiveMode, fallback_reason: fallbackReason }),
    ],
  );

  for (const targetItemId of voidedItemTargetIds) {
    const otherVerified = (
      await db.query<{ id: string }>(
        `SELECT id FROM label_print_job_items
         WHERE target_type = 'item' AND target_id = $1 AND status = 'readback_verified'
         LIMIT 1`,
        [targetItemId],
      )
    ).rows[0];
    if (!otherVerified) {
      await db.query(
        `UPDATE warehouse_items
         SET label_readback_verified_at = NULL,
             label_readback_verified_by = NULL,
             label_readback_job_id = NULL,
             label_readback_required = true,
             revision = revision + 1
         WHERE id = $1`,
        [targetItemId],
      );
    }
  }

  for (const supJobId of supersededJobIds) {
    await recalculatePrintJobCounts(db, actor, supJobId);
  }

  const detail = await getPrintJobDetail(db, actor, jobId);
  return {
    ...detail,
    ...(bridgeTicket && bridgeSignature && deviceRow?.bridge_endpoint_url
      ? {
          bridge_dispatch: {
            bridge_endpoint_url: deviceRow.bridge_endpoint_url,
            ticket: bridgeTicket,
            signature: bridgeSignature,
            command_payload: commandPayload,
          },
        }
      : {}),
  };
}

export async function listPrintJobs(db: DB, actor: Actor, filters: { status?: string; label_type?: string; limit?: number } = {}) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "super_admin");
  const limit = Math.max(1, Math.min(100, filters.limit ?? 30));
  const scoped = await resolveScopedWarehouses(db, actor);
  const rows = (
    await db.query(
      `SELECT j.id, j.job_no, j.label_type, j.print_mode, j.effective_mode, j.fallback_used, j.fallback_reason,
              j.protocol, j.dpi, j.size_preset, j.copies, j.is_test, j.reprint_reason, j.status,
              j.total_items, j.printed_items, j.verified_items, j.failed_items,
              j.warehouse_id, j.device_id, j.created_at, j.updated_at,
              t.template_code, d.device_code
       FROM label_print_jobs j
       LEFT JOIN label_templates t ON t.id = j.template_id
       LEFT JOIN warehouse_devices d ON d.id = j.device_id
       WHERE ($1::text IS NULL OR j.status = $1)
         AND ($2::text IS NULL OR j.label_type = $2)
         AND ($4::uuid[] IS NULL OR j.warehouse_id IS NULL OR j.warehouse_id = ANY($4::uuid[]))
       ORDER BY j.created_at DESC
       LIMIT $3`,
      [filters.status ?? null, filters.label_type ?? null, limit, scoped],
    )
  ).rows;
  return { items: rows };
}

export async function getPrintJobDetail(db: DB, actor: Actor, jobId: string) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "super_admin");
  const job = (
    await db.query(
      `SELECT j.*, t.template_code, v.version_no, v.width_mm::float8, v.height_mm::float8, d.device_code
       FROM label_print_jobs j
       LEFT JOIN label_templates t ON t.id = j.template_id
       LEFT JOIN label_template_versions v ON v.id = j.template_version_id
       LEFT JOIN warehouse_devices d ON d.id = j.device_id
       WHERE j.id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", "Print job not found.", 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id ?? null);

  const items = (
    await db.query(
      `SELECT * FROM label_print_job_items WHERE job_id = $1 ORDER BY seq_no ASC`,
      [jobId],
    )
  ).rows;
  const events = (
    await db.query(
      `SELECT * FROM label_print_events WHERE job_id = $1 ORDER BY created_at ASC`,
      [jobId],
    )
  ).rows;

  return {
    job: {
      ...job,
      pdf_url: job.pdf_file_key ? `${appOrigin()}/api/v1/staff/labels/${job.id}/file` : null,
      png_url: job.png_file_key ? `${appOrigin()}/api/v1/staff/labels/${job.id}/preview.png` : null,
    },
    items,
    events,
  };
}

export async function recordBridgeAck(db: DB, actor: Actor, jobId: string, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "super_admin");
  const input = bridgeAckSchema.parse(rawInput);
  const job = await one<Record<string, any>>(db, `SELECT * FROM label_print_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  await assertWarehouseAccess(db, actor, job.warehouse_id ?? null);
  guard(
    !["cancelled", "readback_verified"].includes(job.status),
    "PRINT_JOB_NOT_CANCELLABLE",
    `Print job is already in terminal state '${job.status}'.`,
    409,
  );

  // If HMAC signature supplied by bridge callback, cryptographically verify against paired device secret
  if (input.signature && job.device_id) {
    const cfg = (
      await db.query<{ hmac_secret_ciphertext: string | null; bridge_whitelist_printer_name: string | null }>(
        `SELECT hmac_secret_ciphertext, bridge_whitelist_printer_name FROM printer_device_configs WHERE device_id = $1`,
        [job.device_id],
      )
    ).rows[0];
    guard(cfg?.hmac_secret_ciphertext, "BRIDGE_AUTH_FAILED", "Device has no paired bridge HMAC secret.", 403);
    const ticket: BridgeDispatchPayload = {
      job_id: job.id,
      job_no: job.job_no,
      device_id: job.device_id,
      warehouse_id: job.warehouse_id ?? null,
      workstation_id: job.workstation_id ?? null,
      whitelisted_printer_name: cfg!.bridge_whitelist_printer_name!,
      protocol: job.protocol,
      dpi: Number(job.dpi),
      copies: Number(job.copies),
      payload_sha256: job.command_payload_sha256,
      nonce: input.nonce ?? job.bridge_nonce ?? "",
      exp: job.bridge_ticket_expires_at ? Math.floor(new Date(job.bridge_ticket_expires_at).getTime() / 1000) : Math.floor(Date.now() / 1000) + 60,
    };
    const verified = verifyBridgeDispatchTicket(decryptSecret(Buffer.from(cfg!.hmac_secret_ciphertext!, "hex")), ticket, input.signature);
    guard(verified.ok, verified.errorCode ?? "BRIDGE_AUTH_FAILED", verified.message ?? "Bridge signature invalid.", 403);
  }

  for (const itemAck of input.items) {
    const row = itemAck.job_item_id
      ? await one<{ id: string; status: string }>(
          db,
          `SELECT id, status FROM label_print_job_items WHERE id = $1 AND job_id = $2 FOR UPDATE`,
          [itemAck.job_item_id, jobId],
        )
      : await one<{ id: string; status: string }>(
          db,
          `SELECT id, status FROM label_print_job_items WHERE job_id = $1 AND seq_no = $2 FOR UPDATE`,
          [jobId, itemAck.seq_no ?? 1],
        );
    if (["readback_verified", "voided", "quarantined"].includes(row.status)) continue;

    // Device print feedback NEVER auto-verifies label readback; once printed, item awaits physical scan readback
    const nextItemStatus = itemAck.status === "device_printed" ? "awaiting_readback" : itemAck.status;
    await db.query(
      `UPDATE label_print_job_items
       SET status = $2,
           last_error_code = $3,
           last_error_message = $4,
           updated_at = now()
       WHERE id = $1`,
      [row.id, nextItemStatus, itemAck.error_code ?? null, itemAck.error_message ?? null],
    );
    await db.query(
      `INSERT INTO label_print_events (job_id, job_item_id, event_type, from_status, to_status, actor_id, device_id, detail)
       VALUES ($1, $2, 'bridge_ack', $3, $4, $5, $6, $7::jsonb)`,
      [
        jobId,
        row.id,
        row.status,
        nextItemStatus,
        actor.id,
        job.device_id ?? null,
        JSON.stringify({ reported_status: itemAck.status, error_code: itemAck.error_code ?? null }),
      ],
    );
  }

  return recalculatePrintJobCounts(db, actor, jobId);
}

export async function recalculatePrintJobCounts(db: DB, actor: Actor, jobId: string) {
  const counts = await one<{
    active_total: number;
    printed_cnt: number;
    verified_cnt: number;
    failed_cnt: number;
    awaiting_cnt: number;
    sent_cnt: number;
  }>(
    db,
    `SELECT
       count(*) FILTER (WHERE status NOT IN ('voided', 'quarantined'))::int AS active_total,
       count(*) FILTER (WHERE status IN ('device_printed', 'awaiting_readback', 'readback_verified'))::int AS printed_cnt,
       count(*) FILTER (WHERE status = 'readback_verified')::int AS verified_cnt,
       count(*) FILTER (WHERE status = 'failed')::int AS failed_cnt,
       count(*) FILTER (WHERE status = 'awaiting_readback')::int AS awaiting_cnt,
       count(*) FILTER (WHERE status = 'sent_to_device')::int AS sent_cnt
     FROM label_print_job_items
     WHERE job_id = $1`,
    [jobId],
  );

  let nextStatus = "queued";
  if (counts.active_total === 0) nextStatus = "cancelled";
  else if (counts.failed_cnt > 0 && counts.printed_cnt > 0) nextStatus = "partial_failed";
  else if (counts.failed_cnt > 0) nextStatus = "failed";
  else if (counts.active_total > 0 && counts.verified_cnt === counts.active_total) nextStatus = "readback_verified";
  else if (counts.awaiting_cnt > 0 || counts.printed_cnt > 0) nextStatus = "awaiting_readback";
  else if (counts.sent_cnt > 0) nextStatus = "sent_to_device";

  await db.query(
    `UPDATE label_print_jobs
     SET status = $2, printed_items = $3, verified_items = $4, failed_items = $5, updated_at = now()
     WHERE id = $1`,
    [jobId, nextStatus, counts.printed_cnt, counts.verified_cnt, counts.failed_cnt],
  );
  return getPrintJobDetail(db, actor, jobId);
}

export async function retryFailedPrintJobItems(db: DB, actor: Actor, jobId: string) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const job = await one<Record<string, any>>(db, `SELECT * FROM label_print_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  await assertWarehouseAccess(db, actor, job.warehouse_id ?? null);
  guard(job.status !== "cancelled", "PRINT_JOB_NOT_CANCELLABLE", "Cancelled print job cannot be retried.", 409);

  // Strict partial retry: ONLY failed stickers are retried; already printed/verified stickers are NEVER re-dispatched
  const failedItems = (
    await db.query<Record<string, any>>(
      `SELECT * FROM label_print_job_items WHERE job_id = $1 AND status = 'failed' ORDER BY seq_no ASC FOR UPDATE`,
      [jobId],
    )
  ).rows;
  guard(
    failedItems.length > 0,
    "PRINT_JOB_NO_FAILED_ITEMS",
    "No failed stickers in this print job require retry (already printed/verified stickers are protected).",
    409,
  );

  const ver = job.template_version_id
    ? (await db.query<Record<string, any>>(`SELECT *, width_mm::float8, height_mm::float8, gap_mm::float8 FROM label_template_versions WHERE id = $1`, [job.template_version_id])).rows[0]
    : null;
  const payloadItems: ThermalItemPayload[] = failedItems.map((fi) => ({
    seq_no: fi.seq_no,
    entity_code: fi.entity_code,
    label_serial: fi.label_serial,
    qr_payload: fi.rendered_fields?.qr_payload === fi.label_serial ? fi.label_serial : fi.entity_code,
    fields: fi.rendered_fields ?? {},
  }));
  const retryPayload = ver
    ? job.protocol === "tspl"
      ? generateTsplCommands(
          {
            width_mm: Number(ver.width_mm),
            height_mm: Number(ver.height_mm),
            gap_mm: Number(ver.gap_mm),
            dpi: Number(job.dpi),
            copies: Number(job.copies),
            barcode_format: ver.barcode_format,
            layout_blocks: ver.layout_blocks,
          },
          payloadItems,
        )
      : generateZplCommands(
          {
            width_mm: Number(ver.width_mm),
            height_mm: Number(ver.height_mm),
            gap_mm: Number(ver.gap_mm),
            dpi: Number(job.dpi),
            copies: Number(job.copies),
            barcode_format: ver.barcode_format,
            layout_blocks: ver.layout_blocks,
          },
          payloadItems,
        )
    : job.command_payload;

  const retrySha = sha256Hex(retryPayload);
  let nextEffectiveMode: "browser_pdf" | "local_bridge" = job.effective_mode === "local_bridge" ? "local_bridge" : "browser_pdf";
  let retryFallbackUsed = false;
  let retryFallbackReason: string | null = null;
  let bridgeDispatchOut:
    | {
        bridge_endpoint_url: string;
        ticket: BridgeDispatchPayload;
        signature: string;
        command_payload: string;
      }
    | undefined;
  let nextBridgeNonce: string | null = null;
  let nextBridgeExpIso: string | null = null;

  if (nextEffectiveMode === "local_bridge" && job.device_id) {
    const devCfg = (
      await db.query<{
        approval_status: string;
        online_status: string;
        bridge_endpoint_url: string | null;
        bridge_whitelist_printer_name: string | null;
        hmac_secret_ciphertext: string | null;
      }>(
        `SELECT d.approval_status, d.online_status, p.bridge_endpoint_url, p.bridge_whitelist_printer_name, p.hmac_secret_ciphertext
         FROM warehouse_devices d
         LEFT JOIN printer_device_configs p ON p.device_id = d.id
         WHERE d.id = $1`,
        [job.device_id],
      )
    ).rows[0];

    if (
      devCfg &&
      devCfg.approval_status === "approved" &&
      devCfg.online_status === "online" &&
      devCfg.bridge_endpoint_url &&
      devCfg.bridge_whitelist_printer_name &&
      devCfg.hmac_secret_ciphertext
    ) {
      nextBridgeNonce = randomBytes(16).toString("hex");
      const expSec = Math.floor(Date.now() / 1000) + 120;
      nextBridgeExpIso = new Date(expSec * 1000).toISOString();
      const retryTicket: BridgeDispatchPayload = {
        job_id: job.id,
        job_no: job.job_no,
        device_id: job.device_id,
        warehouse_id: job.warehouse_id ?? null,
        workstation_id: job.workstation_id ?? null,
        whitelisted_printer_name: devCfg.bridge_whitelist_printer_name,
        protocol: job.protocol,
        dpi: Number(job.dpi),
        copies: Number(job.copies),
        payload_sha256: retrySha,
        nonce: nextBridgeNonce,
        exp: expSec,
      };
      const bridgeSig = signBridgeDispatchTicket(decryptSecret(Buffer.from(devCfg.hmac_secret_ciphertext, "hex")), retryTicket);
      bridgeDispatchOut = {
        bridge_endpoint_url: devCfg.bridge_endpoint_url,
        ticket: retryTicket,
        signature: bridgeSig,
        command_payload: retryPayload,
      };
    } else {
      nextEffectiveMode = "browser_pdf";
      retryFallbackUsed = true;
      retryFallbackReason = "printer_offline_during_partial_retry";
    }
  }

  const nextItemStatus = nextEffectiveMode === "local_bridge" ? "queued" : "awaiting_readback";
  const failedIds = failedItems.map((f) => f.id);
  await db.query(
    `UPDATE label_print_jobs
     SET effective_mode = $2,
         fallback_used = fallback_used OR $3,
         fallback_reason = COALESCE($4, fallback_reason),
         command_payload = $5,
         command_payload_sha256 = $6,
         bridge_nonce = COALESCE($7, bridge_nonce),
         bridge_ticket_expires_at = COALESCE($8, bridge_ticket_expires_at),
         updated_at = now()
     WHERE id = $1`,
    [jobId, nextEffectiveMode, retryFallbackUsed, retryFallbackReason, retryPayload, retrySha, nextBridgeNonce, nextBridgeExpIso],
  );
  await db.query(
    `UPDATE label_print_job_items
     SET status = $2, last_error_code = null, last_error_message = null, updated_at = now()
     WHERE id = ANY($1::uuid[])`,
    [failedIds, nextItemStatus],
  );
  await db.query(
    `INSERT INTO label_print_events (job_id, event_type, from_status, to_status, actor_id, device_id, detail)
     VALUES ($1, 'partial_failed_items_retried', $2, $3, $4, $5, $6::jsonb)`,
    [
      jobId,
      job.status,
      nextItemStatus,
      actor.id,
      job.device_id ?? null,
      JSON.stringify({ retried_item_ids: failedIds, retried_seq_nos: failedItems.map((f) => f.seq_no), retry_sha256: retrySha }),
    ],
  );

  const detail = await recalculatePrintJobCounts(db, actor, jobId);
  return {
    ...detail,
    retried_item_ids: failedIds,
    retried_seq_nos: failedItems.map((f) => f.seq_no),
    retry_command_payload: retryPayload,
    ...(bridgeDispatchOut ? { bridge_dispatch: bridgeDispatchOut } : {}),
  };
}

export async function cancelPrintJob(db: DB, actor: Actor, jobId: string, reason = "Cancelled by warehouse operator") {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const job = await one<Record<string, any>>(db, `SELECT * FROM label_print_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  await assertWarehouseAccess(db, actor, job.warehouse_id ?? null);
  guard(
    job.status === "generated" || job.status === "queued",
    "PRINT_JOB_NOT_CANCELLABLE",
    `Only unexecuted jobs ('generated' or 'queued') can be cancelled; current status is '${job.status}'.`,
    409,
  );
  await db.query(
    `UPDATE label_print_job_items
     SET status = 'voided', voided_reason = $2, voided_by = $3, voided_at = now(), updated_at = now()
     WHERE job_id = $1 AND status IN ('generated', 'queued')`,
    [jobId, reason, actor.id],
  );
  await db.query(
    `UPDATE label_print_jobs
     SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), updated_at = now()
     WHERE id = $1`,
    [jobId, actor.id],
  );
  await db.query(
    `INSERT INTO label_print_events (job_id, event_type, from_status, to_status, actor_id, detail)
     VALUES ($1, 'job_cancelled', $2, 'cancelled', $3, $4::jsonb)`,
    [jobId, job.status, actor.id, JSON.stringify({ reason })],
  );
  return getPrintJobDetail(db, actor, jobId);
}

export async function voidPrintJobItem(db: DB, actor: Actor, itemId: string, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const input = voidPrintItemSchema.parse(rawInput);
  const item = await one<Record<string, any>>(
    db,
    `SELECT i.*, j.warehouse_id
     FROM label_print_job_items i
     JOIN label_print_jobs j ON j.id = i.job_id
     WHERE i.id = $1 FOR UPDATE OF i`,
    [itemId],
  );
  await assertWarehouseAccess(db, actor, item.warehouse_id ?? null);
  const nextStatus = input.quarantine ? "quarantined" : "voided";
  await db.query(
    `UPDATE label_print_job_items
     SET status = $2, voided_reason = $3, voided_by = $4, voided_at = now(), updated_at = now()
     WHERE id = $1`,
    [itemId, nextStatus, input.reason, actor.id],
  );
  await db.query(
    `INSERT INTO label_print_events (job_id, job_item_id, event_type, from_status, to_status, actor_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      item.job_id,
      itemId,
      input.quarantine ? "label_item_quarantined" : "label_item_voided",
      item.status,
      nextStatus,
      actor.id,
      JSON.stringify({ reason: input.reason, entity_code: item.entity_code }),
    ],
  );
  if (item.target_type === "item" && item.target_id) {
    const otherVerified = (
      await db.query<{ id: string }>(
        `SELECT id FROM label_print_job_items
         WHERE target_type = 'item' AND target_id = $1 AND status = 'readback_verified' AND id <> $2
         LIMIT 1`,
        [item.target_id, itemId],
      )
    ).rows[0];
    if (!otherVerified) {
      await db.query(
        `UPDATE warehouse_items
         SET label_readback_verified_at = NULL,
             label_readback_verified_by = NULL,
             label_readback_job_id = NULL,
             label_readback_required = true,
             revision = revision + 1
         WHERE id = $1`,
        [item.target_id],
      );
    }
  }
  return recalculatePrintJobCounts(db, actor, item.job_id);
}

export async function reprintPrintJobItems(db: DB, actor: Actor, jobId: string, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const input = reprintJobSchema.parse(rawInput);
  const srcJob = await one<Record<string, any>>(db, `SELECT * FROM label_print_jobs WHERE id = $1`, [jobId]);
  await assertWarehouseAccess(db, actor, srcJob.warehouse_id ?? null);
  const items = (
    await db.query<{ id: string; target_id: string | null }>(
      `SELECT id, target_id FROM label_print_job_items
       WHERE job_id = $1
         AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
       ORDER BY seq_no ASC`,
      [jobId, input.job_item_ids ?? null],
    )
  ).rows;
  const targetIds = items.map((i) => i.target_id).filter((id): id is string => Boolean(id));
  guard(targetIds.length > 0, "VALIDATION_FAILED", "No valid target entities found on print job for reprint.", 422);

  return createPrintJob(db, actor, {
    label_type: srcJob.label_type,
    target_ids: targetIds,
    template_id: srcJob.template_id ?? undefined,
    template_version_id: srcJob.template_version_id ?? undefined,
    warehouse_id: srcJob.warehouse_id ?? undefined,
    workstation_id: srcJob.workstation_id ?? undefined,
    device_id: input.device_id ?? srcJob.device_id ?? undefined,
    print_mode: input.print_mode ?? srcJob.print_mode,
    allow_fallback: input.allow_fallback,
    reprint_reason: input.reprint_reason,
    idempotency_key: input.idempotency_key,
  });
}

export async function verifyPrintJobReadback(
  db: DB, actor: Actor, jobId: string, rawInput: unknown, {packageId}: {packageId?:string}={},
) {
  role(actor, "receiver", "warehouse_admin", "inspector", "super_admin");
  const input = jobReadbackSchema.parse(rawInput);
  const job = await one<Record<string, any>>(db, `SELECT * FROM label_print_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  await assertWarehouseAccess(db, actor, job.warehouse_id ?? null);
  guard(job.status !== "cancelled", "PRINT_JOB_NOT_CANCELLABLE", "Cancelled print job cannot accept readback verification.", 409);

  const scannedList = (input.scanned_codes ?? (input.scanned_code ? [input.scanned_code] : []))
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  guard(scannedList.length > 0, "SCAN_CODE_INVALID", "Provide at least one scanned barcode/QR code.", 422);
  guard(
    !scannedList.some((c) => /^TEST-/.test(c)),
    "TEST_LABEL_NOT_FOR_PRODUCTION",
    "Test print labels (TEST-*) cannot pass production readback verification.",
    422,
  );
  guard(
    !job.is_test,
    "TEST_LABEL_NOT_FOR_PRODUCTION",
    "Test print jobs cannot pass production readback verification.",
    422,
  );

  // Only printed/awaiting_readback/readback_verified stickers can be verified via scan; failed or queued stickers MUST be printed first
  const activeItems = (
    await withReadbackLock(() => db.query<{
      id: string;
      seq_no: number;
      target_type: string;
      target_id: string | null;
      entity_code: string;
      label_serial: string;
      status: string;
    }>(
      `SELECT id, seq_no, target_type, target_id, entity_code, label_serial, status
       FROM label_print_job_items
       WHERE job_id = $1 AND status IN ('device_printed', 'awaiting_readback', 'readback_verified')
       ORDER BY seq_no ASC FOR UPDATE NOWAIT`,
      [jobId],
    ))
  ).rows;
  guard(
    activeItems.length > 0,
    "LABEL_READBACK_MISMATCH",
    "No printed stickers are awaiting scan readback verification (retry failed stickers before scanning).",
    409,
  );

  const unmatched: string[] = [];
  const verifiedHits: typeof activeItems = [];
  for (const code of scannedList) {
    const hit = activeItems.find(
      (it) => it.entity_code.toUpperCase() === code || it.label_serial.toUpperCase() === code,
    );
    if (!hit) {
      unmatched.push(code);
    } else if (!verifiedHits.some((h) => h.id === hit.id)) {
      verifiedHits.push(hit);
    }
  }

  if (unmatched.length > 0) {
    await db.query(
      `INSERT INTO label_print_events (job_id, event_type, actor_id, device_id, detail)
       VALUES ($1, 'readback_mismatch', $2, $3, $4::jsonb)`,
      [jobId, actor.id, input.scanner_device_id ?? null, JSON.stringify({ unexpected_codes: unmatched })],
    );
    guard(
      false,
      "LABEL_READBACK_MISMATCH",
      `Scanned sticker code(s) [${unmatched.join(", ")}] do not match any active item on print job ${job.job_no}.`,
      409,
    );
  }

  const itemIds = verifiedHits.flatMap(item => item.target_type === "item" && item.target_id ? [item.target_id] : []);
  if (packageId) {
    const parcel=await one<{warehouse_id:string|null}>(db,`
      SELECT COALESCE(p.warehouse_id,sl.warehouse_id) AS warehouse_id
      FROM packages p LEFT JOIN storage_locations sl ON sl.id=p.location_id WHERE p.id=$1`,[packageId]);
    const scoped=await resolveScopedWarehouses(db, actor);
    guard(scoped===null||!!parcel.warehouse_id&&scoped.includes(parcel.warehouse_id),"WAREHOUSE_SCOPE_DENIED",
      "Verify the package in its authorized warehouse before scanning its labels.",403);
    const belongs=await one<{n:number}>(db,
      "SELECT count(*)::int AS n FROM warehouse_items WHERE id=ANY($1::uuid[]) AND package_id=$2",
      [[...new Set(itemIds)],packageId]);
    guard(belongs.n===new Set(itemIds).size && verifiedHits.every(hit=>
      (hit.target_type==="item"&&!!hit.target_id)||(hit.target_type==="package"&&hit.target_id===packageId)),
      "LABEL_READBACK_MISMATCH","All scanned labels must belong to the selected package.",409);
  }
  if (itemIds.length) {
    // The package and single-code paths can acquire item locks before the
    // job. Avoid waiting in the opposite order while we hold the job.
    await withReadbackLock(() => db.query(
      `SELECT id FROM warehouse_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE NOWAIT`, [itemIds],
    ));
  }
  const verifiedItemIds: string[] = [];
  for (const hit of verifiedHits) {
    await db.query(
      `UPDATE label_print_job_items
       SET status = 'readback_verified',
           readback_verified_at = COALESCE(readback_verified_at,now()),
           readback_verified_by = COALESCE(readback_verified_by,$2),
           readback_scanner_device_id = CASE WHEN readback_verified_at IS NULL THEN $3 ELSE readback_scanner_device_id END,
           updated_at = now()
       WHERE id = $1`,
      [hit.id, actor.id, input.scanner_device_id ?? null],
    );
    await db.query(
      `INSERT INTO label_print_events (job_id, job_item_id, event_type, to_status, actor_id, device_id, detail)
       VALUES ($1, $2, 'readback_verified', 'readback_verified', $3, $4, $5::jsonb)`,
      [jobId, hit.id, actor.id, input.scanner_device_id ?? null, JSON.stringify({ scanned_count: scannedList.length })],
    );
    if (hit.target_type === "item" && hit.target_id) {
      const serial=hit.label_serial.toUpperCase();
      await recordVerifiedLabelReadback(db, hit.target_id, actor.id, jobId,
        scannedList.includes(serial)?serial:undefined);
      verifiedItemIds.push(hit.target_id);
    }
  }

  await refreshOrdersAfterSampleReadback(db, verifiedItemIds);

  return recalculatePrintJobCounts(db, actor, jobId);
}
