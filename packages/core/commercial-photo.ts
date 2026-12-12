import { z } from "zod";
import type { DB } from "../db";
import { guard } from "./common";
import {
  commercialPhotoPackSize, commercialPhotoSubjects, maximumCommercialPhotos, type CommercialPhotoSubject,
} from "./commercial-photo-options";

const requestSchema = z.object({
  subject: z.custom<CommercialPhotoSubject>(value => typeof value === "string" && Object.hasOwn(commercialPhotoSubjects, value)),
  detail: z.string().trim().min(1).max(160).optional(),
}).strict();

function subjectLabels(subject: CommercialPhotoSubject) {
  const [zh, en] = commercialPhotoSubjects[subject];
  return { zh, en };
}

export function freezeCommercialPhotos(option: unknown, unit: unknown, quantity: number, raw: unknown) {
  const pack = option === "extra_5_photos" && unit === "per_photo_group";
  const detail = option === "detail_photo" && unit === "per_photo";
  const expected = quantity * (pack ? commercialPhotoPackSize : 1);
  const requests = z.array(requestSchema).max(maximumCommercialPhotos).safeParse(raw);
  guard((pack || detail) && Number.isInteger(expected) && expected > 0 && requests.success
    && requests.data.length === expected && (!detail || requests.data.every(request => request.detail)),
  "COMMERCIAL_PHOTO_SCOPE_INVALID", "Specify the subject for every purchased photo, including the requested feature for each macro photo.", 422);
  return requests.data.map((request, index) => ({
    ...request, ...subjectLabels(request.subject), code: `m09_${index + 1}`,
  }));
}

export type CommercialPhotoSlot = ReturnType<typeof freezeCommercialPhotos>[number];

export function purchasedCommercialPhotos(attributes: unknown): CommercialPhotoSlot[] {
  if (!attributes || typeof attributes !== "object" || !("commercial_photos" in attributes)) return [];
  return Array.isArray(attributes.commercial_photos) ? attributes.commercial_photos : [];
}

export function assignedCommercialPhotos(task: {
  commerce_cart_id?: unknown; line_attributes?: unknown; compiled_modules?: unknown;
}) {
  return task.commerce_cart_id && Array.isArray(task.compiled_modules) && task.compiled_modules.includes("M09")
    ? purchasedCommercialPhotos(task.line_attributes) : [];
}

export async function loadCommercialPhotos(db: DB, ids: string[]) {
  if (!ids.length) return [];
  return (await db.query<{
    task_id: string; item_code: string; shot_code: string; evidence_id: string; original_sha256: string;
  }>(`SELECT t.id AS task_id,w.code AS item_code,m.shot_code,m.id AS evidence_id,m.sha256 AS original_sha256
     FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id
     JOIN order_line_item_links a ON a.id=t.assignment_id AND a.unlinked_at IS NULL
     JOIN warehouse_items w ON w.id=a.item_id
     JOIN media_assets m ON m.task_id=t.id AND m.org_id=l.org_id AND m.item_id=w.id
     WHERE t.id=ANY($1::uuid[]) AND m.kind='commercial_photo' AND m.status='ready'
       AND m.shot_code IS NOT NULL AND m.component='main' AND m.point_code IS NULL AND m.result_id IS NULL
       AND m.mime LIKE 'image/%'
       AND NOT EXISTS (
         SELECT 1 FROM media_assets other WHERE other.task_id=m.task_id AND other.id<>m.id
           AND other.sha256=m.sha256 AND other.status='ready'
           AND (other.shot_code IS NOT NULL OR other.result_id IS NOT NULL OR other.kind IN ('shot','defect'))
       )
     ORDER BY t.id,m.shot_code,m.created_at,m.id`, [ids])).rows;
}

export function commercialPhotoEvidence<T extends { shot_code: string }>(rows: T[], slots: CommercialPhotoSlot[]) {
  return slots.flatMap(slot => {
    const matching = rows.filter(row => row.shot_code === slot.code);
    return matching.length === 1 ? [{ ...matching[0], ...slot }] : [];
  });
}
