import { createHash } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { type DB } from "../db";
import { audit, guard, lock, one, Problem, uuid, type Actor } from "./common";
import { assertAllowedWording } from "./inspection";
import { resolveTaskWarehouseId } from "./inspection-workbench";
import { assertWarehouseAccess } from "./label-templates";
import {
  transformOriginalNormToRendered,
  transformRenderedNormToOriginal,
  type CropNormBox,
  type NormPoint,
  type PhotoTransformSpec,
} from "./photo-transform-pure";
import { requireStaffPermission } from "./rbac-admin";

export {
  transformOriginalNormToRendered,
  transformRenderedNormToOriginal,
  type CropNormBox,
  type NormPoint,
  type PhotoTransformSpec,
};
import { resolveObjectStorageProviderForRead } from "./storage-service";

export const DEFECT_SEVERITIES = ["ungraded", "minor", "major", "critical"] as const;
export const DEFECT_EVIDENCE_ROLES = [
  "overall_position",
  "closeup_annotated",
  "ruler_scale",
  "video_clip",
  "color_original",
] as const;

const FORBIDDEN_RETOUCH_KEYS = new Set([
  "beauty",
  "retouch",
  "remove_stain",
  "remove_thread",
  "ai_inpaint",
  "color_enhance",
  "saturation",
  "white_balance",
  "brightness",
  "contrast",
  "hue",
  "skin_smooth",
  "blemish_heal",
]);

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const normUnit = z.number().finite().min(0).max(1);
const normPointSchema = z.object({ x: normUnit, y: normUnit });
const cropBoxSchema = z.object({
  x: normUnit,
  y: normUnit,
  w: z.number().finite().gt(0).max(1),
  h: z.number().finite().gt(0).max(1),
});

const privacyMaskSchema = z.object({
  id: z.string().trim().min(1).max(80),
  x: normUnit,
  y: normUnit,
  w: z.number().finite().gt(0).max(1),
  h: z.number().finite().gt(0).max(1),
  reason: z.enum(["shipping_waybill_pii", "unrelated_customer_label", "staff_badge"]).default("shipping_waybill_pii"),
});

const annotationItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  kind: z.enum(["rect", "ellipse", "arrow", "polyline", "text", "defect_badge"]),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default("#dc2626"),
  stroke_width: z.number().min(1).max(12).default(3),
  x: normUnit.optional(),
  y: normUnit.optional(),
  w: z.number().finite().min(0).max(1).optional(),
  h: z.number().finite().min(0).max(1).optional(),
  x2: normUnit.optional(),
  y2: normUnit.optional(),
  points: z.array(normPointSchema).max(200).optional(),
  label: z.string().trim().max(120).optional(),
  defect_id: z.uuid().nullable().optional(),
  defect_no: z.string().trim().regex(/^D[0-9]{2,4}$/).nullable().optional(),
  non_color_symbol: z.string().trim().max(16).default("!"),
});

export const createDefectSchema = z.object({
  defect_type_code: z.string().trim().min(2).max(80).optional(),
  part_code: z.string().trim().min(2).max(80).optional(),
  title_zh: z.string().trim().min(1).max(160).optional(),
  title_en: z.string().trim().min(1).max(160).optional(),
  quantity: z.number().int().min(1).max(999).default(1),
  severity: z.enum(DEFECT_SEVERITIES).default("ungraded"),
  note_zh: z.string().trim().max(1000).optional(),
  note_en: z.string().trim().max(1000).optional(),
  evidence_id: z.uuid().optional(),
  evidence_role: z.enum(DEFECT_EVIDENCE_ROLES).default("closeup_annotated"),
});

export const updateDefectSchema = z.object({
  quantity: z.number().int().min(1).max(999).optional(),
  severity: z.enum(DEFECT_SEVERITIES).optional(),
  note_zh: z.string().trim().max(1000).nullable().optional(),
  note_en: z.string().trim().max(1000).nullable().optional(),
  translation_status: z.enum(["not_needed", "draft", "qa_confirmed"]).optional(),
});

export const linkDefectEvidenceSchema = z.object({
  evidence_id: z.uuid(),
  edit_version_id: z.uuid().nullable().optional(),
  evidence_role: z.enum(DEFECT_EVIDENCE_ROLES).default("closeup_annotated"),
});

export const savePhotoEditDraftSchema = z.object({
  edit_version_id: z.uuid().nullable().optional(),
  base_edit_version_id: z.uuid().nullable().optional(),
  inspection_task_id: z.uuid().nullable().optional(),
  rotation_deg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  crop_norm: cropBoxSchema.nullable().optional(),
  zoom_view: z
    .object({
      scale: z.number().finite().min(0.25).max(8).default(1),
      pan_x: z.number().finite().min(-2).max(2).default(0),
      pan_y: z.number().finite().min(-2).max(2).default(0),
    })
    .default({ scale: 1, pan_x: 0, pan_y: 0 }),
  privacy_masks: z.array(privacyMaskSchema).max(20).default([]),
  annotations: z.array(annotationItemSchema).max(100).default([]),
  client_draft_seq: z.number().int().min(0).default(1),
  color_adjustments: z.record(z.string(), z.unknown()).optional(),
  filters: z.array(z.string()).optional(),
  retouch_ops: z.array(z.string()).optional(),
});

export const qaReturnPhotoEditSchema = z.object({
  reason: z.string().trim().min(2).max(500),
});

export const freezePhotoEditSchema = z.object({
  report_version_id: z.uuid().nullable().optional(),
});

async function resolveEvidenceScope(db: DB, evidenceId: string) {
  const ev = (
    await db.query<{
      id: string;
      capture_key: string;
      original_object_id: string;
      source_type: string;
      evidence_purpose: string;
      media_kind: string;
      warehouse_id: string | null;
      workstation_id: string | null;
      original_sha256: string;
      original_mime: string;
      pixel_width: number | null;
      pixel_height: number | null;
      exif_orientation: number | null;
      processing_state: string;
      original_ready: boolean;
      is_business_evidence: boolean;
      command_id: string | null;
      cmd_org_id: string | null;
      cmd_order_id: string | null;
      cmd_item_id: string | null;
      cmd_task_id: string | null;
    }>(
      `select m.id, m.capture_key, m.original_object_id, m.source_type, m.evidence_purpose, m.media_kind,
              m.warehouse_id, m.workstation_id, m.original_sha256, m.original_mime, m.pixel_width, m.pixel_height,
              m.exif_orientation, m.processing_state, m.original_ready, m.is_business_evidence, m.command_id,
              c.org_id as cmd_org_id, c.order_id as cmd_order_id, c.warehouse_item_id as cmd_item_id, c.inspection_task_id as cmd_task_id
       from media_evidence_records m
       left join capture_commands c on c.id = m.command_id
       where m.id = $1`,
      [evidenceId],
    )
  ).rows[0];
  guard(ev, "NOT_FOUND", `Evidence '${evidenceId}' not found.`, 404);

  const linkRow = (
    await db.query<{ org_id: string | null; task_id: string | null; item_id: string | null }>(
      `select
         (select org_id from media_evidence_links where evidence_id = $1 and org_id is not null and status = 'active' limit 1) as org_id,
         (select entity_id from media_evidence_links where evidence_id = $1 and entity_type = 'inspection_task' and status = 'active' limit 1) as task_id,
         (select entity_id from media_evidence_links where evidence_id = $1 and entity_type = 'warehouse_item' and status = 'active' limit 1) as item_id`,
      [evidenceId],
    )
  ).rows[0];

  const inspectionTaskId = ev.cmd_task_id ?? linkRow?.task_id ?? null;
  const warehouseItemId = ev.cmd_item_id ?? linkRow?.item_id ?? null;
  const orgId = ev.cmd_org_id ?? linkRow?.org_id ?? null;
  let effectiveWarehouseId = ev.warehouse_id;
  if (!effectiveWarehouseId && inspectionTaskId) {
    effectiveWarehouseId = await resolveTaskWarehouseId(db, inspectionTaskId);
  }
  return {
    ...ev,
    effective_warehouse_id: effectiveWarehouseId,
    org_id: orgId,
    inspection_task_id: inspectionTaskId,
    warehouse_item_id: warehouseItemId,
  };
}

async function resolveTaskInfo(db: DB, taskId: string) {
  const row = (
    await db.query<{
      id: string;
      org_id: string;
      order_id: string;
      group_id: string | null;
      warehouse_id: string | null;
      warehouse_item_id: string | null;
    }>(
      `select t.id, l.org_id, l.order_id, t.group_id, t.warehouse_id, a.item_id as warehouse_item_id
       from inspection_tasks t
       join order_lines l on l.id = t.order_line_id
       left join order_line_item_links a on a.id = t.assignment_id
       where t.id = $1`,
      [taskId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `Inspection task '${taskId}' not found.`, 404);
  const warehouseId = row.warehouse_id ?? (await resolveTaskWarehouseId(db, taskId));
  return { ...row, warehouse_id: warehouseId };
}

function assertValidEditGeometry(input: z.infer<typeof savePhotoEditDraftSchema>) {
  for (const key of Object.keys(input.color_adjustments ?? {})) {
    guard(
      !FORBIDDEN_RETOUCH_KEYS.has(key.toLowerCase()),
      "PHOTO_RETOUCH_FORBIDDEN",
      `Forbidden retouch/color filter '${key}' violates objective evidence integrity (§67.2).`,
      422,
    );
  }
  for (const op of [...(input.filters ?? []), ...(input.retouch_ops ?? [])]) {
    guard(
      !FORBIDDEN_RETOUCH_KEYS.has(op.toLowerCase()),
      "PHOTO_RETOUCH_FORBIDDEN",
      `Forbidden retouch/color operation '${op}' violates objective evidence integrity (§67.2).`,
      422,
    );
  }

  if (input.crop_norm) {
    const { x, y, w, h } = input.crop_norm;
    guard(
      x + w <= 1.0001 && y + h <= 1.0001,
      "PHOTO_EDIT_INVALID_COORDS",
      "Normalized crop box (x+w, y+h) must stay within [0, 1].",
      422,
    );
  }
  for (const mask of input.privacy_masks) {
    guard(
      mask.x + mask.w <= 1.0001 && mask.y + mask.h <= 1.0001,
      "PHOTO_EDIT_INVALID_COORDS",
      "Privacy mask coordinates must stay within [0, 1].",
      422,
    );
  }
  for (const ann of input.annotations) {
    if (ann.x !== undefined && ann.w !== undefined) {
      guard(ann.x + ann.w <= 1.0001, "PHOTO_EDIT_INVALID_COORDS", "Annotation X+W exceeds [0, 1].", 422);
    }
    if (ann.y !== undefined && ann.h !== undefined) {
      guard(ann.y + ann.h <= 1.0001, "PHOTO_EDIT_INVALID_COORDS", "Annotation Y+H exceeds [0, 1].", 422);
    }
  }
}

export async function listTaskDefects(db: DB, actor: Actor, taskId: string) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const task = await resolveTaskInfo(db, taskId);
  await assertWarehouseAccess(db, actor, task.warehouse_id);

  const defects = (
    await db.query(
      `select d.*,
              coalesce((
                select json_agg(json_build_object(
                  'id', dl.id,
                  'evidence_id', dl.evidence_id,
                  'edit_version_id', dl.edit_version_id,
                  'evidence_role', dl.evidence_role,
                  'capture_key', m.capture_key,
                  'media_kind', m.media_kind,
                  'original_sha256', m.original_sha256,
                  'processing_state', m.processing_state,
                  'original_ready', m.original_ready,
                  'created_at', dl.created_at
                ) order by dl.created_at asc)
                from defect_evidence_links dl
                join media_evidence_records m on m.id = dl.evidence_id
                where dl.defect_id = d.id
              ), '[]'::json) as evidence_links
       from inspection_defect_findings d
       where d.inspection_task_id = $1
       order by d.defect_no asc`,
      [taskId],
    )
  ).rows;

  const defectTypes = (
    await db.query(
      `select code, name_zh, name_en, category_group, default_severity
       from knowledge_defect_types where status = 'published' order by sort_order asc, code asc`,
    )
  ).rows;
  const garmentParts = (
    await db.query(
      `select code, name_zh, name_en
       from knowledge_garment_parts where status = 'published' order by sort_order asc, code asc`,
    )
  ).rows;

  const defectiveItemIds = new Set<string>();
  for (const d of defects) {
    if (d.warehouse_item_id) defectiveItemIds.add(String(d.warehouse_item_id));
  }

  return {
    inspection_task_id: task.id,
    org_id: task.org_id,
    warehouse_item_id: task.warehouse_item_id,
    defect_count: defects.length,
    defective_item_count: defectiveItemIds.size || (defects.length > 0 ? 1 : 0),
    defects,
    defect_types: defectTypes,
    garment_parts: garmentParts,
  };
}

async function resolveGarmentPartLabels(db: DB, partCode: string | null | undefined) {
  if (!partCode) return { partZh: "指定部位", partEn: "observed area" };
  const pt = (
    await db.query<{ code: string; name_zh: string; name_en: string }>(
      `select code, name_zh, name_en from knowledge_garment_parts where code = $1`,
      [partCode],
    )
  ).rows[0];
  guard(pt, "NOT_FOUND", `Garment part '${partCode}' not found.`, 404);
  return { partZh: pt.name_zh, partEn: pt.name_en.toLowerCase() };
}

async function assertEvidenceMatchesItemOrComparison(
  db: DB,
  ev: { evidence_purpose: string; command_id: string | null; warehouse_item_id: string | null },
  targetItemId: string | null,
  errorMessage: string,
) {
  if (!targetItemId || !ev.warehouse_item_id || ev.warehouse_item_id === targetItemId) return;
  let comparisonShared = false;
  if (ev.evidence_purpose === "comparison_group" && ev.command_id) {
    const grp = (
      await db.query<{ comparison_member_ids: string[] | null }>(
        `select comparison_member_ids from capture_commands where id = $1`,
        [ev.command_id],
      )
    ).rows[0];
    comparisonShared = Array.isArray(grp?.comparison_member_ids) && grp.comparison_member_ids.includes(targetItemId);
  }
  guard(comparisonShared, "EVIDENCE_ITEM_MISMATCH", errorMessage, 422);
}

export async function createInspectionDefect(
  db: DB,
  actor: Actor,
  taskId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.execute");
  const input = createDefectSchema.parse(rawInput);
  const task = await resolveTaskInfo(db, taskId);
  await assertWarehouseAccess(db, actor, task.warehouse_id);
  await lock(db, `defect_seq:${taskId}`);

  let titleZh = input.title_zh ?? "";
  let titleEn = input.title_en ?? "";
  if (input.defect_type_code) {
    const dt = (
      await db.query<{ code: string; name_zh: string; name_en: string }>(
        `select code, name_zh, name_en from knowledge_defect_types where code = $1`,
        [input.defect_type_code],
      )
    ).rows[0];
    guard(dt, "NOT_FOUND", `Defect type '${input.defect_type_code}' not found.`, 404);
    titleZh = titleZh || dt.name_zh;
    titleEn = titleEn || dt.name_en;
  }
  guard(Boolean(titleZh && titleEn), "INVALID_REQUEST", "Provide defect_type_code or both title_zh and title_en.", 422);

  const { partZh, partEn } = await resolveGarmentPartLabels(db, input.part_code);

  assertAllowedWording(titleZh);
  assertAllowedWording(titleEn);
  if (input.note_zh) assertAllowedWording(input.note_zh);
  if (input.note_en) assertAllowedWording(input.note_en);

  const existingNos = (
    await db.query<{ defect_no: string }>(
      `select defect_no from inspection_defect_findings where inspection_task_id = $1`,
      [taskId],
    )
  ).rows;
  let maxNum = 0;
  for (const row of existingNos) {
    const n = Number(row.defect_no.replace(/^D/i, ""));
    if (Number.isFinite(n) && n > maxNum) maxNum = n;
  }
  const defectNo = `D${String(maxNum + 1).padStart(2, "0")}`;

  const descZh = `于${partZh}观察到${titleZh}（数量：${input.quantity}）${input.note_zh ? `：${input.note_zh}` : "。"}`;
  const descEn = `${titleEn} observed at ${partEn} (qty ${input.quantity})${input.note_en ? `: ${input.note_en}` : "."}`;
  const transStatus = input.note_zh ? "draft" : "not_needed";

  const defect = await one<{
    id: string;
    defect_no: string;
    org_id: string;
    inspection_task_id: string;
    warehouse_item_id: string | null;
  }>(
    db,
    `insert into inspection_defect_findings (
       id, defect_no, org_id, order_id, inspection_task_id, warehouse_item_id, warehouse_id,
       defect_type_code, part_code, title_zh, title_en, quantity, severity,
       description_zh, description_en, note_zh, note_en, translation_status, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) returning *`,
    [
      uuid(),
      defectNo,
      task.org_id,
      task.order_id,
      task.id,
      task.warehouse_item_id,
      task.warehouse_id,
      input.defect_type_code ?? null,
      input.part_code ?? null,
      titleZh,
      titleEn,
      input.quantity,
      input.severity,
      descZh,
      descEn,
      input.note_zh ?? null,
      input.note_en ?? null,
      transStatus,
      actor.id,
    ],
  );

  if (input.evidence_id) {
    await linkDefectEvidenceInternal(db, actor, defect, {
      evidence_id: input.evidence_id,
      evidence_role: input.evidence_role,
    });
  }

  await audit(db, actor, "inspection_defect_created", "inspection_defect_findings", defect.id, {
    defect_no: defectNo,
    inspection_task_id: taskId,
    severity: input.severity,
  });

  return defect;
}

export async function updateInspectionDefect(db: DB, actor: Actor, defectId: string, rawInput: unknown) {
  const input = updateDefectSchema.parse(rawInput);
  if (input.translation_status === "qa_confirmed") {
    await requireStaffPermission(db, actor, "qc.qa_approve");
    if (input.quantity !== undefined || input.severity !== undefined) {
      await requireStaffPermission(db, actor, "qc.execute");
    }
  } else {
    await requireStaffPermission(db, actor, "qc.execute");
  }
  const existing = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_id: string | null;
      title_zh: string;
      title_en: string;
      part_code: string | null;
      quantity: number;
      note_zh: string | null;
      note_en: string | null;
    }>(`select * from inspection_defect_findings where id = $1 for update`, [defectId])
  ).rows[0];
  guard(existing, "NOT_FOUND", `Defect '${defectId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, existing.warehouse_id);

  if (input.note_zh) assertAllowedWording(input.note_zh);
  if (input.note_en) assertAllowedWording(input.note_en);

  const { partZh, partEn } = await resolveGarmentPartLabels(db, existing.part_code);
  const nextQty = input.quantity ?? existing.quantity;
  const nextNoteZh = input.note_zh !== undefined ? input.note_zh : existing.note_zh;
  const nextNoteEn = input.note_en !== undefined ? input.note_en : existing.note_en;
  const descZh = `于${partZh}观察到${existing.title_zh}（数量：${nextQty}）${nextNoteZh ? `：${nextNoteZh}` : "。"}`;
  const descEn = `${existing.title_en} observed at ${partEn} (qty ${nextQty})${nextNoteEn ? `: ${nextNoteEn}` : "."}`;

  const updated = await one(
    db,
    `update inspection_defect_findings
     set quantity = $2,
         severity = coalesce($3, severity),
         note_zh = $4,
         note_en = $5,
         description_zh = $6,
         description_en = $7,
         translation_status = coalesce($8, translation_status),
         updated_at = now()
     where id = $1 returning *`,
    [
      defectId,
      nextQty,
      input.severity ?? null,
      nextNoteZh,
      nextNoteEn,
      descZh,
      descEn,
      input.translation_status ?? null,
    ],
  );
  await audit(db, actor, "inspection_defect_updated", "inspection_defect_findings", defectId, {
    severity: input.severity ?? null,
    translation_status: input.translation_status ?? null,
  });
  return updated;
}

async function linkDefectEvidenceInternal(
  db: DB,
  actor: Actor,
  defect: { id: string; org_id: string; inspection_task_id: string; warehouse_item_id: string | null },
  input: z.infer<typeof linkDefectEvidenceSchema>,
) {
  const ev = await resolveEvidenceScope(db, input.evidence_id);
  await assertWarehouseAccess(db, actor, ev.effective_warehouse_id);

  guard(ev.is_business_evidence, "DEVICE_TEST_EVIDENCE_ISOLATED", "Device test captures cannot be linked to defects.", 409);
  guard(
    !["quarantined", "cancelled"].includes(ev.processing_state),
    "EVIDENCE_QUARANTINED",
    `Evidence in state '${ev.processing_state}' cannot be linked to a defect.`,
    409,
  );
  if (ev.org_id) {
    guard(ev.org_id === defect.org_id, "CROSS_TENANT_EVIDENCE_FORBIDDEN", "Evidence belongs to another organization.", 403);
  }
  // Enforce item/comparison isolation: cannot reuse item-A photo for item-B defect (§67.3)
  await assertEvidenceMatchesItemOrComparison(
    db,
    ev,
    defect.warehouse_item_id,
    "This photo belongs to another physical item and cannot be attached to this defect (§67.3).",
  );

  let editVersionId = input.edit_version_id ?? null;
  if (editVersionId) {
    const ver = (
      await db.query<{ id: string; evidence_id: string }>(
        `select id, evidence_id from evidence_photo_edit_versions where id = $1`,
        [editVersionId],
      )
    ).rows[0];
    guard(ver && ver.evidence_id === ev.id, "NOT_FOUND", "Specified edit_version_id does not belong to this evidence.", 404);
  }

  const row = await one(
    db,
    `insert into defect_evidence_links (id, defect_id, evidence_id, edit_version_id, evidence_role, org_id, linked_by)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (defect_id, evidence_id, evidence_role) do update set
       edit_version_id = coalesce(excluded.edit_version_id, defect_evidence_links.edit_version_id)
     returning *`,
    [uuid(), defect.id, ev.id, editVersionId, input.evidence_role, defect.org_id, actor.id],
  );

  await db.query(
    `insert into media_evidence_links (id, evidence_id, entity_type, entity_id, link_role, org_id, linked_by, reason)
     values ($1, $2, 'defect', $3, 'qa_selected', $4, $5, $6)
     on conflict (evidence_id, entity_type, entity_id, link_role) where status = 'active' do nothing`,
    [uuid(), ev.id, defect.id, defect.org_id, actor.id, `defect_role:${input.evidence_role}`],
  );

  return row;
}

export async function linkDefectEvidence(db: DB, actor: Actor, defectId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "qc.execute");
  const input = linkDefectEvidenceSchema.parse(rawInput);
  const defect = (
    await db.query<{
      id: string;
      org_id: string;
      inspection_task_id: string;
      warehouse_item_id: string | null;
      warehouse_id: string | null;
    }>(`select id, org_id, inspection_task_id, warehouse_item_id, warehouse_id from inspection_defect_findings where id = $1`, [defectId])
  ).rows[0];
  guard(defect, "NOT_FOUND", `Defect '${defectId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, defect.warehouse_id);

  const linkRow = await linkDefectEvidenceInternal(db, actor, defect, input);
  await audit(db, actor, "defect_evidence_linked", "inspection_defect_findings", defect.id, {
    evidence_id: input.evidence_id,
    evidence_role: input.evidence_role,
  });
  return linkRow;
}

export async function getPhotoEditorContext(db: DB, actor: Actor, evidenceId: string) {
  await requireStaffPermission(db, actor, "capture_channel.read");
  const ev = await resolveEvidenceScope(db, evidenceId);
  await assertWarehouseAccess(db, actor, ev.effective_warehouse_id);

  const editVersions = (
    await db.query(
      `select * from evidence_photo_edit_versions where evidence_id = $1 order by edit_version desc`,
      [evidenceId],
    )
  ).rows;

  const variants = (
    await db.query(
      `select v.id, v.variant_kind, v.variant_version, v.storage_object_id, v.sha256, v.size_bytes::text, v.mime, v.width, v.height,
              v.transform_spec, v.created_at, s.object_key
       from media_evidence_variants v
       join storage_objects s on s.id = v.storage_object_id
       where v.evidence_id = $1
       order by v.variant_kind asc, v.variant_version desc`,
      [evidenceId],
    )
  ).rows;

  const defectTypes = (
    await db.query(
      `select code, name_zh, name_en, category_group
       from knowledge_defect_types where status = 'published' order by sort_order asc, code asc`,
    )
  ).rows;
  const garmentParts = (
    await db.query(
      `select code, name_zh, name_en
       from knowledge_garment_parts where status = 'published' order by sort_order asc, code asc`,
    )
  ).rows;

  const linkedDefects = (
    await db.query(
      `select dl.id as link_id, dl.evidence_role, dl.edit_version_id, d.*
       from defect_evidence_links dl
       join inspection_defect_findings d on d.id = dl.defect_id
       where dl.evidence_id = $1
       order by d.defect_no asc`,
      [evidenceId],
    )
  ).rows;

  const taskDefects = ev.inspection_task_id
    ? (
        await db.query(
          `select * from inspection_defect_findings where inspection_task_id = $1 order by defect_no asc`,
          [ev.inspection_task_id],
        )
      ).rows
    : [];

  return {
    evidence: {
      id: ev.id,
      capture_key: ev.capture_key,
      original_object_id: ev.original_object_id,
      media_kind: ev.media_kind,
      source_type: ev.source_type,
      evidence_purpose: ev.evidence_purpose,
      original_sha256: ev.original_sha256,
      original_mime: ev.original_mime,
      pixel_width: ev.pixel_width,
      pixel_height: ev.pixel_height,
      exif_orientation: ev.exif_orientation ?? 1,
      processing_state: ev.processing_state,
      original_ready: ev.original_ready,
      org_id: ev.org_id,
      warehouse_id: ev.effective_warehouse_id,
      warehouse_item_id: ev.warehouse_item_id,
      inspection_task_id: ev.inspection_task_id,
    },
    edit_versions: editVersions,
    variants,
    linked_defects: linkedDefects,
    task_defects: taskDefects,
    defect_types: defectTypes,
    garment_parts: garmentParts,
  };
}

export async function savePhotoEditDraft(
  db: DB,
  actor: Actor,
  evidenceId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "qc.execute");
  const input = savePhotoEditDraftSchema.parse(rawInput);
  assertValidEditGeometry(input);

  const ev = await resolveEvidenceScope(db, evidenceId);
  await assertWarehouseAccess(db, actor, ev.effective_warehouse_id);
  guard(ev.is_business_evidence, "DEVICE_TEST_EVIDENCE_ISOLATED", "Device test photos cannot enter business photo edits.", 409);
  guard(ev.media_kind === "photo", "INVALID_REQUEST", "Only still photo evidence can use the image annotation editor.", 422);
  guard(ev.original_ready, "PHOTO_EDIT_NOT_RENDERABLE", "Wait for original file upload verification before editing.", 409);
  guard(
    !["quarantined", "cancelled"].includes(ev.processing_state),
    "EVIDENCE_QUARANTINED",
    "Quarantined or cancelled evidence cannot be edited.",
    409,
  );

  const resolvedTaskId = input.inspection_task_id ?? ev.inspection_task_id;
  let resolvedTaskOrgId: string | null = null;
  if (resolvedTaskId) {
    const task = await resolveTaskInfo(db, resolvedTaskId);
    resolvedTaskOrgId = task.org_id;
    await assertWarehouseAccess(db, actor, task.warehouse_id);
    if (ev.org_id) {
      guard(task.org_id === ev.org_id, "CROSS_TENANT_EVIDENCE_FORBIDDEN", "Task organization differs from evidence organization.", 403);
    }
    await assertEvidenceMatchesItemOrComparison(
      db,
      ev,
      task.warehouse_item_id,
      "Photo belongs to another physical item and cannot bind to this task.",
    );
  }

  // Validate any defect references inside vector annotations stay strictly scoped to same org/item/warehouse (§67.3)
  const expectedOrgId = ev.org_id ?? resolvedTaskOrgId;
  const defectIds = Array.from(new Set(input.annotations.map((a) => a.defect_id).filter(Boolean) as string[]));
  for (const dId of defectIds) {
    const df = (
      await db.query<{ id: string; org_id: string; warehouse_item_id: string | null; warehouse_id: string | null }>(
        `select id, org_id, warehouse_item_id, warehouse_id from inspection_defect_findings where id = $1`,
        [dId],
      )
    ).rows[0];
    guard(df, "NOT_FOUND", `Defect '${dId}' not found.`, 404);
    await assertWarehouseAccess(db, actor, df.warehouse_id);
    if (expectedOrgId) {
      guard(df.org_id === expectedOrgId, "CROSS_TENANT_EVIDENCE_FORBIDDEN", "Annotated defect belongs to another organization.", 403);
    }
    await assertEvidenceMatchesItemOrComparison(
      db,
      ev,
      df.warehouse_item_id,
      "Annotated defect belongs to another physical item.",
    );
  }

  await lock(db, `photo_edit:${evidenceId}`);

  if (input.edit_version_id) {
    const target = (
      await db.query<{
        id: string;
        evidence_id: string;
        status: string;
        client_draft_seq: string | number;
      }>(`select * from evidence_photo_edit_versions where id = $1 for update`, [input.edit_version_id])
    ).rows[0];
    guard(target && target.evidence_id === evidenceId, "NOT_FOUND", "Target edit_version_id not found on this photo.", 404);
    if (target.status === "frozen") {
      guard(false, "PHOTO_EDIT_VERSION_FROZEN", "Frozen photo edit versions are immutable; save a new edit version instead.", 409);
    }
    if (["draft", "failed"].includes(target.status)) {
      const serverSeq = Number(target.client_draft_seq ?? 0);
      if (input.client_draft_seq < serverSeq) {
        return { stale_ignored: true, edit_version: target };
      }
      const updated = await one(
        db,
        `update evidence_photo_edit_versions
         set rotation_deg = $2,
             crop_norm = $3::jsonb,
             zoom_view = $4::jsonb,
             privacy_masks = $5::jsonb,
             annotations = $6::jsonb,
             status = 'draft',
             render_error = null,
             client_draft_seq = greatest(client_draft_seq, $7::bigint),
             updated_by = $8,
             updated_at = now()
         where id = $1 returning *`,
        [
          target.id,
          input.rotation_deg,
          input.crop_norm ? JSON.stringify(input.crop_norm) : null,
          JSON.stringify(input.zoom_view),
          JSON.stringify(input.privacy_masks),
          JSON.stringify(input.annotations),
          input.client_draft_seq,
          actor.id,
        ],
      );
      return { stale_ignored: false, edit_version: updated };
    }
    // Target was 'ready' or 'qa_returned' -> fall through to allocate a brand-new incremented edit_version!
  }

  const nextVer =
    (
      await one<{ v: number }>(
        db,
        `select coalesce(max(edit_version), 0)::int + 1 as v from evidence_photo_edit_versions where evidence_id = $1`,
        [evidenceId],
      )
    ).v;

  const row = await one(
    db,
    `insert into evidence_photo_edit_versions (
       id, evidence_id, org_id, inspection_task_id, warehouse_item_id, warehouse_id,
       edit_version, status, base_original_sha256, base_pixel_width, base_pixel_height, exif_orientation,
       rotation_deg, crop_norm, zoom_view, privacy_masks, annotations, client_draft_seq, created_by, updated_by
     ) values ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$18)
     returning *`,
    [
      uuid(),
      evidenceId,
      ev.org_id,
      resolvedTaskId,
      ev.warehouse_item_id,
      ev.effective_warehouse_id,
      nextVer,
      ev.original_sha256,
      Math.max(1, Number(ev.pixel_width ?? 1)),
      Math.max(1, Number(ev.pixel_height ?? 1)),
      clamp(Number(ev.exif_orientation ?? 1), 1, 8),
      input.rotation_deg,
      input.crop_norm ? JSON.stringify(input.crop_norm) : null,
      JSON.stringify(input.zoom_view),
      JSON.stringify(input.privacy_masks),
      JSON.stringify(input.annotations),
      input.client_draft_seq,
      actor.id,
    ],
  );

  await audit(db, actor, "photo_edit_draft_saved", "evidence_photo_edit_versions", String(row.id), {
    evidence_id: evidenceId,
    edit_version: nextVer,
  });

  return { stale_ignored: false, edit_version: row };
}

function buildOverlaySvg(params: {
  outW: number;
  outH: number;
  transform: PhotoTransformSpec;
  privacyMasks: Array<z.infer<typeof privacyMaskSchema>>;
  annotations: Array<z.infer<typeof annotationItemSchema>>;
}): string {
  const { outW, outH, transform, privacyMasks, annotations } = params;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${outW} ${outH}">`,
  ];

  // Solid opaque privacy redaction masks
  for (const m of privacyMasks) {
    const p1 = transformOriginalNormToRendered({ x: m.x, y: m.y }, transform);
    const p2 = transformOriginalNormToRendered({ x: m.x + m.w, y: m.y + m.h }, transform);
    const rx = Math.round(Math.min(p1.x, p2.x) * outW);
    const ry = Math.round(Math.min(p1.y, p2.y) * outH);
    const rw = Math.max(4, Math.round(Math.abs(p2.x - p1.x) * outW));
    const rh = Math.max(4, Math.round(Math.abs(p2.y - p1.y) * outH));
    parts.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="#111827" stroke="#f8fafc" stroke-width="2" />`);
  }

  for (const ann of annotations) {
    const stroke = escapeXml(ann.color);
    const sw = Math.max(1, Math.round(ann.stroke_width));
    if (ann.kind === "rect" && ann.x !== undefined && ann.y !== undefined && ann.w && ann.h) {
      const p1 = transformOriginalNormToRendered({ x: ann.x, y: ann.y }, transform);
      const p2 = transformOriginalNormToRendered({ x: ann.x + ann.w, y: ann.y + ann.h }, transform);
      const rx = Math.round(Math.min(p1.x, p2.x) * outW);
      const ry = Math.round(Math.min(p1.y, p2.y) * outH);
      const rw = Math.max(2, Math.round(Math.abs(p2.x - p1.x) * outW));
      const rh = Math.max(2, Math.round(Math.abs(p2.y - p1.y) * outH));
      parts.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`);
    } else if (ann.kind === "ellipse" && ann.x !== undefined && ann.y !== undefined && ann.w && ann.h) {
      const p1 = transformOriginalNormToRendered({ x: ann.x, y: ann.y }, transform);
      const p2 = transformOriginalNormToRendered({ x: ann.x + ann.w, y: ann.y + ann.h }, transform);
      const cx = Math.round(((p1.x + p2.x) / 2) * outW);
      const cy = Math.round(((p1.y + p2.y) / 2) * outH);
      const rx = Math.max(2, Math.round((Math.abs(p2.x - p1.x) / 2) * outW));
      const ry = Math.max(2, Math.round((Math.abs(p2.y - p1.y) / 2) * outH));
      parts.push(`<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`);
    } else if (ann.kind === "arrow" && ann.x !== undefined && ann.y !== undefined && ann.x2 !== undefined && ann.y2 !== undefined) {
      const p1 = transformOriginalNormToRendered({ x: ann.x, y: ann.y }, transform);
      const p2 = transformOriginalNormToRendered({ x: ann.x2, y: ann.y2 }, transform);
      const x1 = Math.round(p1.x * outW);
      const y1 = Math.round(p1.y * outH);
      const x2 = Math.round(p2.x * outW);
      const y2 = Math.round(p2.y * outH);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = 12 + sw * 2;
      const hx1 = Math.round(x2 - headLen * Math.cos(angle - Math.PI / 6));
      const hy1 = Math.round(y2 - headLen * Math.sin(angle - Math.PI / 6));
      const hx2 = Math.round(x2 - headLen * Math.cos(angle + Math.PI / 6));
      const hy2 = Math.round(y2 - headLen * Math.sin(angle + Math.PI / 6));
      parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}" />`);
      parts.push(`<polygon points="${x2},${y2} ${hx1},${hy1} ${hx2},${hy2}" fill="${stroke}" />`);
    } else if (ann.kind === "polyline" && ann.points && ann.points.length >= 2) {
      const ptsStr = ann.points
        .map((pt) => {
          const mp = transformOriginalNormToRendered(pt, transform);
          return `${Math.round(mp.x * outW)},${Math.round(mp.y * outH)}`;
        })
        .join(" ");
      parts.push(`<polyline points="${ptsStr}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />`);
    }

    if (ann.kind === "defect_badge" || ann.label || ann.defect_no) {
      const anchor = transformOriginalNormToRendered(
        { x: ann.x ?? 0.08, y: ann.y ?? 0.08 },
        transform,
      );
      const tx = clamp(Math.round(anchor.x * outW), 6, Math.max(6, outW - 96));
      const ty = clamp(Math.round(anchor.y * outH), 22, Math.max(22, outH - 8));
      const badgeText = escapeXml(
        [ann.defect_no, ann.non_color_symbol, ann.label].filter(Boolean).join(" ").trim() || "D01",
      );
      const bw = Math.min(outW - tx - 4, Math.max(38, badgeText.length * 9 + 14));
      parts.push(`<rect x="${tx}" y="${ty - 18}" width="${bw}" height="22" rx="4" fill="#111827" stroke="${stroke}" stroke-width="2" />`);
      parts.push(`<text x="${tx + 7}" y="${ty - 3}" fill="#ffffff" font-family="sans-serif" font-size="13" font-weight="bold">${badgeText}</text>`);
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}

export async function renderPhotoEditVersion(db: DB, actor: Actor, editVersionId: string) {
  await requireStaffPermission(db, actor, "qc.execute");
  const ver = (
    await db.query<{
      id: string;
      evidence_id: string;
      warehouse_id: string | null;
      edit_version: number;
      status: string;
      rotation_deg: 0 | 90 | 180 | 270;
      crop_norm: CropNormBox | null;
      privacy_masks: Array<z.infer<typeof privacyMaskSchema>>;
      annotations: Array<z.infer<typeof annotationItemSchema>>;
    }>(`select * from evidence_photo_edit_versions where id = $1 for update`, [editVersionId])
  ).rows[0];
  guard(ver, "NOT_FOUND", `Photo edit version '${editVersionId}' not found.`, 404);
  if (ver.status === "frozen") {
    guard(false, "PHOTO_EDIT_VERSION_FROZEN", "Frozen photo edit version cannot be re-rendered.", 409);
  }
  guard(
    ["draft", "failed"].includes(ver.status),
    "PHOTO_EDIT_NOT_RENDERABLE",
    `Photo edit version in status '${ver.status}' cannot be rendered directly; create a new version.`,
    409,
  );

  const ev = await resolveEvidenceScope(db, ver.evidence_id);
  await assertWarehouseAccess(db, actor, ver.warehouse_id ?? ev.effective_warehouse_id);
  guard(ev.original_ready, "PHOTO_EDIT_NOT_RENDERABLE", "Original evidence object is not ready.", 409);

  const origObj = await one<{
    id: string;
    storage_instance_id: string | null;
    storage_provider_key: string;
    bucket: string;
    object_key: string;
    org_id: string | null;
  }>(
    db,
    `select id, storage_instance_id, storage_provider_key, bucket, object_key, org_id
     from storage_objects where id = $1`,
    [ev.original_object_id],
  );

  await db.query("savepoint photo_render_sp");
  try {
    const { provider, instance } = await resolveObjectStorageProviderForRead(db, origObj);
    const streamRes = await provider.getObjectStream(origObj.object_key);
    const origBytes = Buffer.from(await new Response(streamRes.body).arrayBuffer());
    guard(sha256Hex(origBytes) === ev.original_sha256, "ORIGINAL_DIGEST_MISMATCH", "Stored original bytes failed SHA-256 check.", 500);

    const rotPipe = sharp(origBytes, { limitInputPixels: 40_000_000 }).rotate().rotate(ver.rotation_deg);
    const rotObj = await rotPipe.toBuffer({ resolveWithObject: true });
    const rotW = Math.max(1, rotObj.info.width);
    const rotH = Math.max(1, rotObj.info.height);

    let pipeline = sharp(rotObj.data, { limitInputPixels: 40_000_000 });
    let outW = rotW;
    let outH = rotH;
    if (ver.crop_norm) {
      const left = clamp(Math.round(ver.crop_norm.x * rotW), 0, Math.max(0, rotW - 1));
      const top = clamp(Math.round(ver.crop_norm.y * rotH), 0, Math.max(0, rotH - 1));
      const width = clamp(Math.round(ver.crop_norm.w * rotW), 1, Math.max(1, rotW - left));
      const height = clamp(Math.round(ver.crop_norm.h * rotH), 1, Math.max(1, rotH - top));
      pipeline = pipeline.extract({ left, top, width, height });
      outW = width;
      outH = height;
    }

    const svgOverlay = buildOverlaySvg({
      outW,
      outH,
      transform: { rotation_deg: ver.rotation_deg, crop_norm: ver.crop_norm },
      privacyMasks: Array.isArray(ver.privacy_masks) ? ver.privacy_masks : [],
      annotations: Array.isArray(ver.annotations) ? ver.annotations : [],
    });

    const rendered = await pipeline
      .composite([{ input: Buffer.from(svgOverlay), top: 0, left: 0 }])
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });

    const renderedSha = sha256Hex(rendered.data);
    const nextVarVer =
      (
        await one<{ v: number }>(
          db,
          `select coalesce(max(variant_version), 0)::int + 1 as v
           from media_evidence_variants where evidence_id = $1 and variant_kind = 'annotated'`,
          [ev.id],
        )
      ).v;

    const childObjId = uuid();
    const baseFolder = origObj.object_key.replace(/\/[^/]+$/, "");
    const childKey = `${baseFolder}/annotated_v${nextVarVer}_${childObjId.slice(0, 8)}.jpg`;
    const putRes = await provider.putObject(childKey, rendered.data, "image/jpeg");

    await db.query(
      `insert into storage_objects (
         id, storage_instance_id, storage_provider_key, bucket, object_key, object_version_id,
         org_id, owner_user_id, purpose, visibility, declared_mime, detected_mime, size_bytes,
         expected_sha256, verified_sha256, status, is_immutable, parent_object_id, variant_kind,
         created_by, verified_at
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'private','image/jpeg','image/jpeg',$10,$11,$11,'ready',true,$12,'annotated',$8,now())`,
      [
        childObjId,
        instance?.id ?? origObj.storage_instance_id,
        provider.providerKey,
        provider.bucket,
        childKey,
        putRes.versionId,
        origObj.org_id,
        actor.id,
        ev.evidence_purpose,
        rendered.data.length,
        renderedSha,
        origObj.id,
      ],
    );

    const variantId = uuid();
    const transformSpec = {
      edit_version_id: ver.id,
      edit_version: ver.edit_version,
      base_original_sha256: ev.original_sha256,
      rotation_deg: ver.rotation_deg,
      crop_norm: ver.crop_norm,
      privacy_masks_count: Array.isArray(ver.privacy_masks) ? ver.privacy_masks.length : 0,
      annotations_count: Array.isArray(ver.annotations) ? ver.annotations.length : 0,
    };
    await db.query(
      `insert into media_evidence_variants (
         id, evidence_id, variant_kind, variant_version, storage_object_id, sha256,
         size_bytes, mime, width, height, transform_spec, created_by
       ) values ($1,$2,'annotated',$3,$4,$5,$6,'image/jpeg',$7,$8,$9::jsonb,$10)`,
      [
        variantId,
        ev.id,
        nextVarVer,
        childObjId,
        renderedSha,
        rendered.data.length,
        rendered.info.width ?? outW,
        rendered.info.height ?? outH,
        JSON.stringify(transformSpec),
        actor.id,
      ],
    );

    const updated = await one(
      db,
      `update evidence_photo_edit_versions
       set status = 'ready',
           rendered_variant_id = $2,
           rendered_sha256 = $3,
           rendered_width = $4,
           rendered_height = $5,
           render_error = null,
           updated_by = $6,
           updated_at = now()
       where id = $1 returning *`,
      [ver.id, variantId, renderedSha, rendered.info.width ?? outW, rendered.info.height ?? outH, actor.id],
    );

    await audit(db, actor, "photo_edit_rendered", "evidence_photo_edit_versions", ver.id, {
      evidence_id: ev.id,
      edit_version: ver.edit_version,
      variant_version: nextVarVer,
      rendered_sha256: renderedSha,
    });
    await db.query("release savepoint photo_render_sp");

    return {
      failed: false as const,
      edit_version: updated,
      variant_id: variantId,
      variant_version: nextVarVer,
      original_sha256_preserved: ev.original_sha256,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to render annotated derivative";
    // Roll back partial storage/variant inserts to savepoint on the SAME db connection (zero deadlock),
    // then record failed status & reason so operator can retry without re-shooting original!
    await db.query("rollback to savepoint photo_render_sp");
    const failedRow = await one(
      db,
      `update evidence_photo_edit_versions
       set status = 'failed', render_error = $2, updated_by = $3, updated_at = now()
       where id = $1 and status <> 'frozen'
       returning *`,
      [ver.id, message.slice(0, 500), actor.id],
    );
    return {
      failed: true as const,
      status: err instanceof Problem ? err.status : 502,
      error: {
        code: err instanceof Problem ? err.code : "PHOTO_RENDER_FAILED",
        message: err instanceof Problem ? err.message : `Annotated photo derivative render failed: ${message}`,
      },
      edit_version: failedRow,
    };
  }
}

export async function qaReturnPhotoEditVersion(db: DB, actor: Actor, editVersionId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "qc.qa_reject");
  const input = qaReturnPhotoEditSchema.parse(rawInput);
  const ver = (
    await db.query<{
      id: string;
      evidence_id: string;
      warehouse_id: string | null;
      status: string;
      created_by: string;
      updated_by: string;
    }>(`select id, evidence_id, warehouse_id, status, created_by, updated_by from evidence_photo_edit_versions where id = $1 for update`, [editVersionId])
  ).rows[0];
  guard(ver, "NOT_FOUND", `Photo edit version '${editVersionId}' not found.`, 404);
  const ev = await resolveEvidenceScope(db, ver.evidence_id);
  await assertWarehouseAccess(db, actor, ver.warehouse_id ?? ev.effective_warehouse_id);

  if (ver.status === "frozen") {
    guard(false, "PHOTO_EDIT_VERSION_FROZEN", "Frozen photo edit version cannot be returned.", 409);
  }
  guard(ver.status === "ready", "PHOTO_EDIT_NOT_RENDERABLE", `Only rendered ('ready') edit versions can be QA-returned (current='${ver.status}').`, 409);
  guard(
    ver.created_by !== actor.id && ver.updated_by !== actor.id,
    "PHOTO_EDIT_QA_SOD_VIOLATION",
    "Independent QA reviewer cannot return their own annotated edit version (SoD violation).",
    403,
  );

  const updated = await one(
    db,
    `update evidence_photo_edit_versions
     set status = 'qa_returned',
         qa_return_reason = $2,
         qa_returned_by = $3,
         qa_returned_at = now(),
         updated_by = $3,
         updated_at = now()
     where id = $1 returning *`,
    [ver.id, input.reason, actor.id],
  );
  await audit(db, actor, "photo_edit_qa_returned", "evidence_photo_edit_versions", ver.id, {
    evidence_id: ver.evidence_id,
    reason: input.reason,
  });
  return updated;
}

export async function freezePhotoEditVersion(db: DB, actor: Actor, editVersionId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "qc.qa_approve");
  const input = freezePhotoEditSchema.parse(rawInput);
  const ver = (
    await db.query<{
      id: string;
      evidence_id: string;
      warehouse_id: string | null;
      status: string;
      created_by: string;
      updated_by: string;
    }>(`select id, evidence_id, warehouse_id, status, created_by, updated_by from evidence_photo_edit_versions where id = $1 for update`, [editVersionId])
  ).rows[0];
  guard(ver, "NOT_FOUND", `Photo edit version '${editVersionId}' not found.`, 404);
  const ev = await resolveEvidenceScope(db, ver.evidence_id);
  await assertWarehouseAccess(db, actor, ver.warehouse_id ?? ev.effective_warehouse_id);

  if (ver.status === "frozen") {
    guard(false, "PHOTO_EDIT_VERSION_FROZEN", "Photo edit version is already frozen.", 409);
  }
  guard(ver.status === "ready", "PHOTO_EDIT_NOT_RENDERABLE", `Only rendered ('ready') edit versions can be frozen (current='${ver.status}').`, 409);
  guard(
    ver.created_by !== actor.id && ver.updated_by !== actor.id,
    "PHOTO_EDIT_QA_SOD_VIOLATION",
    "Independent QA reviewer cannot approve/freeze their own annotated edit version (SoD violation).",
    403,
  );

  const updated = await one(
    db,
    `update evidence_photo_edit_versions
     set status = 'frozen',
         frozen_by_report_version_id = coalesce($2, frozen_by_report_version_id),
         updated_by = $3,
         updated_at = now()
     where id = $1 returning *`,
    [ver.id, input.report_version_id ?? null, actor.id],
  );
  await audit(db, actor, "photo_edit_frozen", "evidence_photo_edit_versions", ver.id, {
    evidence_id: ver.evidence_id,
    report_version_id: input.report_version_id ?? null,
  });
  return updated;
}
