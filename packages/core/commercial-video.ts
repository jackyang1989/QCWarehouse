import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DB } from "../db";
import { guard, hash, isDemo } from "./common";
import { demoWarehouseAddressZh, usableWarehouseAddressSql } from "./demo-fixtures";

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

export type VideoReceivingRoute = { warehouse_id: string; warehouse_address_id: string };
export type VideoRoute = VideoReceivingRoute & {
  product_group: string;
  // Fingerprints identify the independently verified station, camera and authorization generation.
  // No device credentials or raw equipment identifiers are sent to the customer.
  qualification_hashes: string[];
};
export type CommercialVideoSlot = CommercialVideoSpec & { code: string; demonstration: string; route?: VideoRoute };

export function freezeCommercialVideos(
  spec: CommercialVideoSpec, quantity: number, raw: unknown, route: VideoRoute,
): CommercialVideoSlot[] {
  const notes = requestSchema.safeParse(raw);
  guard(notes.success && notes.data.length === quantity && quantity > 0 && quantity <= spec.max_clips,
    "COMMERCIAL_VIDEO_SCOPE_INVALID", "Specify the required demonstration for every purchased clip.", 422);
  guard(route.qualification_hashes.length > 0, "COMMERCIAL_VIDEO_STATION_REQUIRED",
    "This receiving warehouse has no authorized station for the selected video tier.", 422);
  return notes.data.map((demonstration, i) => ({ ...spec, code: `m10_${i + 1}`, demonstration, route }));
}

export function purchasedCommercialVideos(attributes: unknown): CommercialVideoSlot[] {
  if (!attributes || typeof attributes !== "object" || !("commercial_videos" in attributes)) return [];
  return Array.isArray(attributes.commercial_videos) ? attributes.commercial_videos : [];
}

export function assignedCommercialVideos(task: { commerce_cart_id?: unknown; line_attributes?: unknown; compiled_modules?: unknown }) {
  return task.commerce_cart_id && Array.isArray(task.compiled_modules) && task.compiled_modules.includes("M10")
    ? purchasedCommercialVideos(task.line_attributes) : [];
}

export async function resolveVideoReceivingRoute(db: DB, cartId?: string, orgId?: string): Promise<VideoReceivingRoute | null> {
  // Use the same approved default intake address as Send Items. Never pick a remote studio
  // simply because it has the necessary camera, or accept a client-supplied warehouse as proof.
  const { rows } = await db.query<VideoReceivingRoute>(`SELECT wh.id AS warehouse_id, wa.id AS warehouse_address_id
      FROM warehouse_addresses wa JOIN warehouses wh ON wh.legacy_warehouse_address_id = wa.id
      WHERE wa.active AND wa.is_default AND ${usableWarehouseAddressSql("$1", "$2")}
        AND wh.status='active' AND wh.allow_fulfillment AND wh.accept_new_orders AND wh.accept_inbound_transit
        AND (wa.warehouse_id IS NULL OR wa.warehouse_id=wh.id)
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1 FROM commerce_carts c WHERE c.id=$3 AND c.org_id=$4
            AND (c.selected_warehouse_id IS NULL OR c.selected_warehouse_id=wh.id)))
      LIMIT 2`, [isDemo(),demoWarehouseAddressZh,cartId ?? null,orgId ?? null]);
  return rows.length === 1 ? rows[0] : null;
}

// Orders without a frozen route predate this mechanism. Do not infer a new promise for them.
// Conflicting or malformed route claims are deliberately *unavailable*, not a fall-through
// to the current default address. Both original representations must agree when present.
export async function frozenVideoReceivingRoute(db: DB, orderId: string, orgId: string): Promise<VideoReceivingRoute | null> {
  const { rows } = await db.query<VideoReceivingRoute>(`WITH scopes AS (
      SELECT l.attributes AS attr FROM order_lines l WHERE l.order_id=$1 AND l.org_id=$2
      UNION ALL
      SELECT g AS attr FROM orders o CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(o.commercial_snapshot->'groups')='array' THEN o.commercial_snapshot->'groups' ELSE '[]' END
      ) g WHERE o.id=$1 AND o.org_id=$2
    ) SELECT DISTINCT COALESCE(slot->'route'->>'warehouse_id','') AS warehouse_id,
      COALESCE(slot->'route'->>'warehouse_address_id','') AS warehouse_address_id
      FROM scopes CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(attr->'commercial_videos')='array' THEN attr->'commercial_videos' ELSE '[]' END
      ) slot WHERE slot ? 'route' LIMIT 2`, [orderId, orgId]);
  if (!rows.length) return null;
  return rows.length === 1 ? rows[0] : { warehouse_id: "", warehouse_address_id: "" };
}

export async function assertVideoParcelRoute(db: DB, orderId: string, orgId: string, addressId: string, adviceId?: string) {
  const route = await frozenVideoReceivingRoute(db, orderId, orgId);
  if (!route) return;
  const match = addressId === route.warehouse_address_id && (await db.query(
    `SELECT w.id FROM warehouses w JOIN warehouse_addresses wa ON wa.id=w.legacy_warehouse_address_id
      WHERE w.id::text=$1 AND wa.id::text=$2 AND wa.active AND (wa.warehouse_id IS NULL OR wa.warehouse_id=w.id)
        AND w.status='active' AND w.allow_fulfillment AND w.accept_inbound_transit
        AND ${usableWarehouseAddressSql("$3", "$4")}
        AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM package_advices a WHERE a.id=$5 AND a.org_id=$6 AND a.address_id=wa.id
          AND NOT EXISTS (SELECT 1 FROM packages p WHERE p.advice_id=a.id AND p.warehouse_id IS DISTINCT FROM w.id)))
      FOR SHARE OF w,wa`,
    [route.warehouse_id, addressId, isDemo(), demoWarehouseAddressZh, adviceId ?? null, orgId])).rowCount;
  guard(match, "COMMERCIAL_VIDEO_SCOPE_INVALID", "Use the receiving warehouse confirmed for this video order.", 409);
}

type VideoStationProof = {
  warehouse_id: string; workstation_id: string; device_id: string; auth_generation: number;
  verification_id: string; original_sha256: string;
  width: number; height: number; duration_ms: number; size_bytes: number;
};

export function videoProbeCoversTier(
  proof: Pick<VideoStationProof, "width" | "height" | "duration_ms" | "size_bytes">, tier: CommercialVideoSpec,
) {
  // Sale needs proof the full tier CAN be captured; delivery enforces the opposite upper bound.
  return [proof.width, proof.height, proof.duration_ms, proof.size_bytes].every(v => Number.isSafeInteger(v) && v > 0) &&
    proof.duration_ms >= tier.max_duration_sec * 1000 && proof.size_bytes <= tier.max_size_bytes &&
    Math.min(proof.width, proof.height) >= Math.min(tier.min_width, tier.min_height) &&
    Math.max(proof.width, proof.height) >= Math.max(tier.min_width, tier.min_height);
}

function proofKey(proof: VideoStationProof) {
  return hash(JSON.stringify([proof.warehouse_id, proof.workstation_id, proof.device_id,
    proof.auth_generation, proof.verification_id, proof.original_sha256]));
}

export async function verifiedVideoStations(db: DB, productGroup: string, warehouseId: string) {
  const { rows } = await db.query<VideoStationProof>(`SELECT r.id AS verification_id, r.warehouse_id,r.workstation_id,r.device_id,
        d.auth_generation,m.original_sha256,m.original_size_bytes::float8 AS size_bytes,
        j.result_meta->'measured_video_duration_ms' AS duration_ms, j.result_meta->'width' AS width,j.result_meta->'height' AS height
    FROM capture_tech_verification_runs r
    JOIN workstations w ON w.id=r.workstation_id AND w.warehouse_id=r.warehouse_id
    JOIN warehouses wh ON wh.id=w.warehouse_id
    JOIN warehouse_devices d ON d.id=r.device_id AND d.workstation_id=w.id AND d.warehouse_id=wh.id
    JOIN media_evidence_records m ON m.id=r.video_media_evidence_id AND m.original_ready AND m.processing_state='ready'
      AND m.warehouse_id=wh.id AND m.workstation_id=w.id AND m.device_id=d.id AND m.device_auth_generation=d.auth_generation
      AND m.media_kind='video' AND m.original_mime='video/mp4' AND NOT m.is_business_evidence
      AND m.source_type='device_test' AND m.evidence_purpose='device_test'
    JOIN capture_commands cmd ON cmd.id=m.command_id AND cmd.device_id=d.id AND cmd.evidence_purpose='device_test'
      AND cmd.device_auth_generation=d.auth_generation AND cmd.warehouse_id=wh.id AND cmd.workstation_id=w.id
    JOIN media_evidence_records still ON still.id=r.still_media_evidence_id AND still.command_id=r.probe_command_id
      AND still.device_id=d.id AND still.device_auth_generation=d.auth_generation AND still.warehouse_id=wh.id AND still.workstation_id=w.id
      AND still.original_ready AND still.processing_state='ready' AND still.original_sha256=r.still_original_sha256
      AND still.pixel_width=r.still_original_width AND still.pixel_height=r.still_original_height
      AND still.media_kind='photo' AND NOT still.is_business_evidence AND still.evidence_purpose='device_test' AND still.source_type='device_test'
    JOIN storage_objects so ON so.id=still.original_object_id AND so.status='ready' AND so.verified_sha256=still.original_sha256
      AND so.org_id IS NULL AND so.purpose='device_test'
    JOIN storage_objects o ON o.id=m.original_object_id AND o.status='ready' AND o.verified_sha256=m.original_sha256
      AND o.org_id IS NULL AND o.purpose='device_test' AND o.size_bytes=m.original_size_bytes
    JOIN media_processing_jobs j ON j.evidence_id=m.id AND j.job_type='video_probe_poster' AND j.status='completed'
      AND j.result_meta->>'original_preserved'='true'
    WHERE r.warehouse_id=$2 AND r.is_real_hardware AND r.network_topology<>'isolated_lab_harness'
      AND r.verdict='passed_real_hardware' AND r.video_recording_ok AND r.video_mime_type='video/mp4'
      AND r.camera_permission_ok AND NOT r.still_is_canvas_fallback
      AND r.still_capture_mode IN ('image_capture_api','native_avfoundation','native_camerax')
      AND r.local_persistence_backend IN ('opfs','indexeddb','native_sandbox')
      AND r.preview_transport<>'unavailable' AND r.preview_webrtc_latency_ms IS NOT NULL AND r.control_ws_rtt_ms IS NOT NULL
      AND r.storage_direct_upload_ok AND r.context_freeze_late_upload_ok AND r.reconnect_resume_ok
      AND w.status='active' AND w.station_type='B_inspection_shoot' AND wh.status='active' AND wh.allow_fulfillment
      AND d.approval_status='approved' AND d.device_role='camera' AND d.revoked_at IS NULL
      AND (d.calibration_due_at IS NULL OR d.calibration_due_at > now())
      AND NOT EXISTS (SELECT 1 FROM media_evidence_links ml WHERE ml.evidence_id IN (m.id,still.id) AND ml.entity_type<>'device_test')
      AND NOT EXISTS (SELECT 1 FROM capture_tech_verification_runs f WHERE f.device_id=d.id AND f.is_real_hardware
        AND f.created_at > r.created_at AND f.verdict='failed_capability')
      AND EXISTS (SELECT 1 FROM knowledge_check_items k
        JOIN capabilities cap ON cap.code=k.requires_capability_code AND cap.approved_by IS NOT NULL AND cap.revoked_at IS NULL
        WHERE k.code='CHK_M10_VIDEO_FUNCTIONAL_CLIP' AND k.status='published'
          AND (cardinality(k.applicable_group_codes)=0 OR $1=ANY(k.applicable_group_codes))
          AND NOT k.billing_included_in_base)
    ORDER BY r.created_at DESC, r.id`, [productGroup,warehouseId]);
  return rows;
}

export function qualifyVideoRoute(
  receiving: VideoReceivingRoute, productGroup: string, tier: CommercialVideoSpec, proofs: VideoStationProof[],
): VideoRoute | null {
  const fingerprints = proofs.filter(p => p.warehouse_id === receiving.warehouse_id && videoProbeCoversTier(p,tier)).map(proofKey);
  return fingerprints.length ? { ...receiving, product_group: productGroup, qualification_hashes: [...new Set(fingerprints)].sort() } : null;
}

export function matchingVideoStation(
  slot: CommercialVideoSlot, proofs: VideoStationProof[], warehouseId: string,
  station?: { workstation_id: string; device_id: string; auth_generation: number },
) {
  if (slot.route && slot.route.warehouse_id !== warehouseId) return undefined;
  return proofs.find(p => p.warehouse_id === warehouseId && videoProbeCoversTier(p, slot) &&
    (!station || (p.workstation_id === station.workstation_id && p.device_id === station.device_id &&
      p.auth_generation === station.auth_generation)) &&
    (!slot.route || slot.route.qualification_hashes.includes(proofKey(p))));
}

export async function verifyVideoCaptureStation(
  db: DB, productGroup: string, slot: CommercialVideoSlot, warehouseId: string, workstationId: string,
  deviceId: string, generation: number,
) {
  const proofs = await verifiedVideoStations(db, slot.route?.product_group ?? productGroup, warehouseId);
  const proof = matchingVideoStation(slot, proofs, warehouseId,
    { workstation_id: workstationId, device_id: deviceId, auth_generation: generation });
  return proof ? { verification_id: proof.verification_id, qualification_hash: proofKey(proof) } : null;
}

export async function requireVideoTaskRoute(
  db: DB, attributes: unknown, warehouseId: string | null, itemIds: string[], orderLineId: string,
) {
  const slots = purchasedCommercialVideos(attributes);
  guard(warehouseId && slots.length && itemIds.length === 1 &&
    slots.every(slot => !slot.route || slot.route.warehouse_id === warehouseId),
    "COMMERCIAL_VIDEO_SCOPE_INVALID", "A purchased video task needs its original scope and receiving warehouse.", 409);
  const item = (await db.query<{ product_group: string }>(
    `SELECT pt.group_code AS product_group FROM warehouse_items wi
     JOIN packages p ON p.id=wi.package_id LEFT JOIN storage_locations sl ON sl.id=wi.location_id
     JOIN order_lines ol ON ol.id=$3 AND ol.org_id=wi.org_id
     JOIN commerce_service_groups sg ON sg.id::text=ol.attributes->>'service_group_id' AND sg.org_id=ol.org_id
     JOIN catalog_product_types pt ON pt.id=sg.catalog_product_type_id
     WHERE wi.id=$2 AND coalesce(sl.warehouse_id,p.warehouse_id)=$1
       AND (p.warehouse_id IS NULL OR p.warehouse_id=$1) AND (sl.warehouse_id IS NULL OR sl.warehouse_id=$1)`,
    [warehouseId,itemIds[0],orderLineId])).rows[0];
  guard(item, "COMMERCIAL_VIDEO_SCOPE_INVALID", "The selected sample must be physically present in the commissioned warehouse.", 409);
  const proofs = await verifiedVideoStations(db, slots[0].route?.product_group ?? item.product_group, warehouseId);
  guard(slots.every(slot => matchingVideoStation(slot, proofs, warehouseId)), "COMMERCIAL_VIDEO_STATION_REQUIRED",
    "Restore a qualified camera and station for this paid video tier before compiling the work.", 409);
}

// Only count a clip the frozen report may cite and the customer is permitted
// to open. Audit-only links and withdrawn originals are not deliverables.
export async function loadCommercialVideoEvidence(db: DB, taskIds: string[]) {
  if (!taskIds.length) return [];
  return (await db.query<{
    task_id: string; warehouse_item_id: string; item_code: string; code: string; evidence_id: string;
    capture_key: string; original_sha256: string; duration_ms: number; width: number; height: number; size_bytes: number;
    warehouse_id: string; frozen_slot: CommercialVideoSlot; qualification_hash: string | null;
  }>(`SELECT t.id task_id, a.item_id warehouse_item_id, w.code item_code,
      c.checkpoint_code code,m.id evidence_id,m.capture_key,m.original_sha256,
      c.warehouse_id,c.frozen_business_snapshot->'commercial_video' frozen_slot,
      c.frozen_business_snapshot->'video_qualification'->>'qualification_hash' qualification_hash,
      m.original_size_bytes::float8 size_bytes,j.result_meta->'measured_video_duration_ms' duration_ms,
      j.result_meta->'width' width,j.result_meta->'height' height
    FROM inspection_tasks t
    JOIN order_lines l ON l.id=t.order_line_id
    JOIN order_line_item_links a ON a.id=t.assignment_id AND a.unlinked_at IS NULL
    JOIN warehouse_items w ON w.id=a.item_id
    JOIN capture_commands c ON c.inspection_task_id=t.id AND c.execution_generation=t.execution_generation
      AND c.warehouse_item_id=a.item_id AND c.order_id=l.order_id AND c.org_id=l.org_id
      AND c.source_type='pc_remote_mobile' AND c.capture_mode='video' AND c.evidence_purpose='inspection_shot'
      AND c.warehouse_id=t.warehouse_id
      AND c.frozen_business_snapshot ? 'commercial_video'
    JOIN media_evidence_records m ON m.command_id=c.id AND m.original_ready AND m.processing_state='ready'
      AND m.is_business_evidence AND m.media_kind='video' AND m.original_mime='video/mp4'
      AND m.source_type=c.source_type
      AND m.retention_class NOT IN ('unselected_reshoot','quarantined_mistake','device_test','customer_attachment')
      AND m.warehouse_id=c.warehouse_id AND m.workstation_id=c.workstation_id AND m.device_id=c.device_id
      AND m.device_auth_generation=c.device_auth_generation AND m.evidence_purpose=c.evidence_purpose
    JOIN storage_objects original ON original.id=m.original_object_id AND original.org_id=l.org_id
      AND original.status='ready' AND original.visibility='private'
      AND original.verified_sha256=m.original_sha256 AND original.size_bytes=m.original_size_bytes
    JOIN media_evidence_links link ON link.evidence_id=m.id AND link.entity_type='inspection_task'
      AND link.entity_id=t.id AND link.org_id=l.org_id AND link.status='active' AND link.link_role<>'audit_reference'
      AND NOT EXISTS (SELECT 1 FROM media_evidence_links withdrawn WHERE withdrawn.evidence_id=m.id
        AND withdrawn.org_id=l.org_id AND withdrawn.status='revoked')
    JOIN media_processing_jobs j ON j.evidence_id=m.id AND j.job_type='video_probe_poster' AND j.status='completed'
      AND j.result_meta ? 'measured_video_duration_ms' AND j.result_meta->>'original_preserved'='true'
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
      isDeepStrictEqual(row.frozen_slot, slot) && (!slot.route || (slot.route.warehouse_id === row.warehouse_id &&
        !!row.qualification_hash && slot.route.qualification_hashes.includes(row.qualification_hash))) &&
      [row.duration_ms, row.width, row.height, row.size_bytes].every(n => Number.isSafeInteger(n) && n > 0) &&
      row.size_bytes <= slot.max_size_bytes && row.duration_ms <= slot.max_duration_sec * 1000 &&
      Math.min(row.width, row.height) >= Math.min(slot.min_width, slot.min_height) &&
      Math.max(row.width, row.height) >= Math.max(slot.min_width, slot.min_height));
    if (!clip) return [];
    digests.add(clip.original_sha256);
    const { frozen_slot: _originalSlot, ...facts } = clip;
    return [{ ...slot, ...facts }];
  });
}
