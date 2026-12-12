import { z } from "zod";
import type { DB } from "../db";
import { guard } from "./common";

export const commercialVideoSpecSchema = z.object({
  max_duration_sec: z.number().int().min(5).max(600),
  min_width: z.number().int().positive().max(3840),
  min_height: z.number().int().positive().max(2160),
  max_size_bytes: z.number().int().positive().max(120_000_000),
  max_clips: z.number().int().min(1).max(20),
  mime: z.literal("video/mp4"),
}).strict();

export type CommercialVideoSpec = z.infer<typeof commercialVideoSpecSchema>;
const requestSchema = z.array(z.string().trim().min(3).max(160)).max(20);
export const commercialVideoCode = /^m10_[1-9][0-9]*$/i;

export function freezeCommercialVideos(spec: CommercialVideoSpec, quantity: number, raw: unknown) {
  const notes = requestSchema.safeParse(raw);
  guard(notes.success && notes.data.length === quantity && quantity > 0 && quantity <= spec.max_clips,
    "COMMERCIAL_VIDEO_SCOPE_INVALID", "Specify the required demonstration for every purchased clip.", 422);
  return notes.data.map((demonstration, i) => ({ ...spec, code: `m10_${i + 1}`, demonstration }));
}

export type CommercialVideoSlot = ReturnType<typeof freezeCommercialVideos>[number];

export function purchasedCommercialVideos(attributes: unknown): CommercialVideoSlot[] {
  if (!attributes || typeof attributes !== "object" || !("commercial_videos" in attributes)) return [];
  return Array.isArray(attributes.commercial_videos) ? attributes.commercial_videos : [];
}

export function assignedCommercialVideos(task: { commerce_cart_id?: unknown; line_attributes?: unknown; compiled_modules?: unknown }) {
  return task.commerce_cart_id && Array.isArray(task.compiled_modules) && task.compiled_modules.includes("M10")
    ? purchasedCommercialVideos(task.line_attributes) : [];
}

export async function hasVerifiedVideoStation(db: DB, productGroup: string, workstationId?: string, deviceId?: string) {
  const { rows } = await db.query<{ available: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM capture_tech_verification_runs r
    JOIN workstations w ON w.id=r.workstation_id AND w.warehouse_id=r.warehouse_id
    JOIN warehouses wh ON wh.id=w.warehouse_id
    JOIN warehouse_devices d ON d.id=r.device_id AND d.workstation_id=w.id AND d.warehouse_id=wh.id
    JOIN media_evidence_records m ON m.id=r.video_media_evidence_id AND m.original_ready AND m.processing_state='ready'
    JOIN media_processing_jobs j ON j.evidence_id=m.id AND j.status='completed'
      AND (j.result_meta->>'measured_video_duration_ms') IS NOT NULL
    WHERE r.is_real_hardware AND r.network_topology<>'isolated_lab_harness'
      AND r.verdict='passed_real_hardware' AND r.video_recording_ok AND r.video_mime_type='video/mp4'
      AND m.device_auth_generation=d.auth_generation AND w.status='active' AND w.station_type='B_inspection_shoot'
      AND wh.status='active' AND wh.allow_fulfillment AND d.approval_status='approved' AND d.device_role='camera'
      AND ($2::uuid IS NULL OR w.id=$2) AND ($3::uuid IS NULL OR d.id=$3)
      AND EXISTS (SELECT 1 FROM knowledge_check_items k
        JOIN capabilities cap ON cap.code=k.requires_capability_code AND cap.approved_by IS NOT NULL AND cap.revoked_at IS NULL
        WHERE k.code='CHK_M10_VIDEO_FUNCTIONAL_CLIP' AND k.status='published'
          AND (cardinality(k.applicable_group_codes)=0 OR $1=ANY(k.applicable_group_codes))
          AND NOT k.billing_included_in_base)
  ) available`, [productGroup, workstationId ?? null, deviceId ?? null]);
  return rows[0]?.available === true;
}

export async function loadCommercialVideoEvidence(db: DB, taskIds: string[]) {
  if (!taskIds.length) return [];
  return (await db.query<{
    task_id: string; warehouse_item_id: string; item_code: string; code: string; evidence_id: string;
    capture_key: string; original_sha256: string; duration_ms: number; width: number; height: number;
  }>(`SELECT t.id task_id, a.item_id warehouse_item_id, w.code item_code,
      c.checkpoint_code code,m.id evidence_id,m.capture_key,m.original_sha256,
      (j.result_meta->>'measured_video_duration_ms')::int duration_ms,
      (j.result_meta->>'width')::int width,(j.result_meta->>'height')::int height
    FROM inspection_tasks t
    JOIN order_lines l ON l.id=t.order_line_id
    JOIN order_line_item_links a ON a.id=t.assignment_id AND a.unlinked_at IS NULL
    JOIN warehouse_items w ON w.id=a.item_id
    JOIN capture_commands c ON c.inspection_task_id=t.id AND c.execution_generation=t.execution_generation
      AND c.warehouse_item_id=a.item_id AND c.order_id=l.order_id AND c.org_id=l.org_id
      AND c.source_type='pc_remote_mobile' AND c.capture_mode='video'
      AND c.frozen_business_snapshot ? 'commercial_video'
    JOIN media_evidence_records m ON m.command_id=c.id AND m.original_ready AND m.processing_state='ready'
      AND m.is_business_evidence AND m.media_kind='video'
    JOIN storage_objects original ON original.id=m.original_object_id AND original.org_id=l.org_id
      AND original.status='ready' AND original.verified_sha256=m.original_sha256
    JOIN media_evidence_links link ON link.evidence_id=m.id AND link.entity_type='inspection_task'
      AND link.entity_id=t.id AND link.org_id=l.org_id AND link.status='active'
    JOIN media_processing_jobs j ON j.evidence_id=m.id AND j.job_type='video_probe_poster' AND j.status='completed'
      AND j.result_meta ? 'measured_video_duration_ms'
    WHERE t.id=ANY($1::uuid[])
    ORDER BY t.id,c.checkpoint_code,m.created_at DESC,m.id`, [taskIds])).rows;
}

export function commercialVideoDeliveries(
  slots: CommercialVideoSlot[],
  evidence: Awaited<ReturnType<typeof loadCommercialVideoEvidence>>,
) {
  const digests = new Set<string>();
  return slots.flatMap(slot => {
    const clip = evidence.find(row => row.code === slot.code && !digests.has(row.original_sha256) &&
      row.duration_ms > 0 && row.duration_ms <= slot.max_duration_sec * 1000 &&
      Math.min(row.width, row.height) >= Math.min(slot.min_width, slot.min_height) &&
      Math.max(row.width, row.height) >= Math.max(slot.min_width, slot.min_height));
    if (!clip) return [];
    digests.add(clip.original_sha256);
    return [{ ...slot, ...clip }];
  });
}
