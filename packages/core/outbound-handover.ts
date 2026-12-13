import {requireSignatureProof} from "./pickup-evidence";
import {isPickup,pickupProjection,verifyPickup} from "./pickup-authorization";
import { z } from "zod";
import { completeBoundExit } from "./pre-report-exit";
import { requireLiveStaffSession } from "./staff-session-read";
import { transaction, type DB } from "../db";
import { encryptSecret, requireStaffMfa } from "./auth";
import {
  assertWarehouseAccess,
  resolveScopedWarehouses,
} from "./label-templates";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import { Problem, audit, event, guard, hash, idempotent, lock, one, revision, role, type Actor } from "./common";
import { validCarrier, waybill } from "./intake";
import { correctStaffTracking } from "./logistics";
import { approvedReturnRate, lockReturnStorageTerms, openReviewedReturnSegment } from "./ordinary-storage";
import { evaluateOutboundJobReleaseEligibility, settlementTimes, syncOutboundJobRelease } from "./outbound-packing";
import { recordPostClosureEventInternal } from "./post-closure-events";
import { assertZonePurpose, requireSpace } from "./storage";

export const MANUAL_DISPATCH_CAPABILITIES = {
  manual_cainiao_mode: true,
  external_auto_order_api: false,
  auto_waybill_api: false,
  auto_pickup_booking_api: false,
  cloud_carrier_print_api: false,
} as const;

export const EXTERNAL_DISPATCH_CHANNELS = [
  "cainiao_merchant",
  "external_other",
  "seller_prepaid_label",
  "authorized_pickup",
] as const;

export const RETURN_RESPONSIBILITIES = [
  "customer",
  "carrier",
  "platform",
  "seller",
  "pending_review",
] as const;

export const suggestCarrierSchema = z.object({
  tracking_no: z.string().trim().min(3).max(80),
});

export const registerCartonWaybillSchema = z.object({
  external_channel: z.enum(EXTERNAL_DISPATCH_CHANNELS).default("cainiao_merchant"),
  external_order_ref: z.string().trim().min(2).max(128).optional(),
  carrier_code: z.string().trim().min(1).max(40).optional(),
  tracking_no: z.string().trim().min(5).max(80).optional(),
  external_label_media_ids: z.array(z.string().uuid()).max(12).optional(),
  actual_shipping_cost_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
  cost_voucher_media_ids: z.array(z.string().uuid()).max(12).optional(),
  voucher_note: z.string().trim().min(2).max(500).optional(),
});

export const batchImportWaybillRowSchema = z.object({
  carton_no: z.string().trim().min(4).max(64),
  carrier_code: z.string().trim().min(1).max(40),
  tracking_no: z.string().trim().min(5).max(80),
  external_channel: z.enum(EXTERNAL_DISPATCH_CHANNELS).optional(),
  external_order_ref: z.string().trim().min(2).max(128).optional(),
  actual_shipping_cost_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
  voucher_note: z.string().trim().min(2).max(500).optional(),
});

export const batchImportWaybillsSchema = z.object({
  dry_run: z.boolean().default(true),
  rows: z.array(batchImportWaybillRowSchema).min(1).max(200),
});

export const cancelExternalBookingSchema = z.object({
  reason: z.string().trim().min(2).max(400),
  confirmed_external_manual_cancel: z.boolean().default(false),
});

export const handoverCartonScanSchema = z.object({
  scanned_carton_code: z.string().trim().min(2).max(80),
  carrier_code: z.string().trim().min(1).max(40).optional(),
  tracking_no: z.string().trim().min(5).max(80).optional(),
  phone: z.string().trim().min(4).max(30).optional(),
  scanned_item_codes: z.array(z.string().trim().min(2).max(80)).max(200).optional(),
  expected_item_ids: z.array(z.string().uuid()).max(200).optional(),
  evidence_ids: z.array(z.string().uuid()).min(1).max(20),
  handed_at: z.string().datetime().optional(),
  external_channel: z.enum(EXTERNAL_DISPATCH_CHANNELS).optional(),
  external_order_ref: z.string().trim().min(2).max(128).optional(),
  actual_shipping_cost_cny_cents: z.number().int().min(0).max(50_000_000).optional(),
  cost_voucher_media_ids: z.array(z.string().uuid()).max(12).optional(),
  voucher_note: z.string().trim().min(2).max(500).optional(),
  pickup_authorization_code: z.string().trim().min(2).max(80).optional(),
  pickup_person_name: z.string().trim().min(1).max(80).optional(),
  pickup_phone_last4:z.string().trim().regex(/^\d{4}$/).optional(),
  pickup_forwarder_name:z.string().trim().min(1).max(100).optional(),
  counted_items:z.number().int().positive().max(100).optional(),
  identity_checked:z.boolean().optional(),
  signature_confirmed:z.boolean().optional(),
  operation_note: z.string().trim().max(500).optional(),
});

export const recordCartonCostSchema = z.object({
  actual_shipping_cost_cny_cents: z.number().int().min(1).max(50_000_000),
  external_channel: z.enum(EXTERNAL_DISPATCH_CHANNELS).default("cainiao_merchant"),
  external_ref: z.string().trim().min(2).max(128).optional(),
  cost_voucher_media_ids: z.array(z.string().uuid()).max(12).optional(),
  voucher_note: z.string().trim().min(2).max(500),
});

export const correctShipmentWaybillSchema = z.object({
  revision: z.number().int().min(1),
  carrier_code: z.string().trim().min(1).max(40),
  tracking_no: z.string().trim().min(5).max(80),
  reason: z.string().trim().min(4).max(1000),
  evidence_ids: z.array(z.string().uuid()).min(1).max(20),
  phone: z.string().trim().min(4).max(30).optional(),
});

export const receiveShipmentReturnSchema = z.object({
  revision: z.number().int().min(1),
  item_ids: z.array(z.string().uuid()).min(1).max(200),
  evidence_ids: z.array(z.string().uuid()).min(1).max(20),
  location_id: z.string().uuid(),
  received_at: z.string().datetime({ offset: true }).refine((v) => Number.isFinite(Date.parse(v))).optional(),
  return_carrier_code: z.string().trim().min(1).max(40).optional(),
  return_tracking_no: z.string().trim().min(5).max(80).optional(),
  responsibility: z.enum(RETURN_RESPONSIBILITIES).default("pending_review"),
  return_reason: z.string().trim().min(2).max(600),
});

async function lockKey(db: DB, key: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
}

function sameStringSet(a: string[], b: string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, idx) => v === sb[idx]);
}

async function resolveCanReadCost(db: DB, actor: Actor): Promise<boolean> {
  const perms = await computeEffectiveStaffPermissions(db, actor);
  const permSet = new Set(perms.permissions);
  return permSet.has("logistics.cost_read") || permSet.has("finance.read_cost_profit");
}

function sanitizeDispatchForRole(row: Record<string, unknown>, includeCost: boolean) {
  if (includeCost) return row;
  const copy = { ...row };
  delete copy.actual_shipping_cost_cny_cents;
  delete copy.cost_ledger_entry_id;
  delete copy.cost_voucher_media_ids;
  return copy;
}

async function validateAndBindMediaAssets(
  db: DB,
  orgId: string,
  ids: string[],
  allowedKinds: string[],
  shipmentId?: string | null,
  uploadedBy?: string,
) {
  const uniqueIds = [...new Set(ids)].sort();
  for (const mediaId of uniqueIds) {
    const asset = (
      await db.query<{ id: string; org_id: string | null; shipment_id: string | null; kind: string; status: string; uploaded_by:string|null }>(
        `SELECT id, org_id, shipment_id, kind, status, uploaded_by
         FROM media_assets
         WHERE id = $1
         FOR UPDATE`,
        [mediaId],
      )
    ).rows[0];
    guard(asset && (!uploadedBy || (asset.uploaded_by===uploadedBy && !asset.shipment_id)),
      "NOT_FOUND", "The attached file is unavailable to this operator.", 404);
    guard(
      asset.status === "ready" && allowedKinds.includes(asset.kind),
      "EVIDENCE_INVALID",
      `Media asset '${mediaId}' must be ready and match allowed evidence kinds (${allowedKinds.join(", ")}).`,
      422,
    );
    guard(
      (!asset.org_id || asset.org_id === orgId) && (!shipmentId || !asset.shipment_id || asset.shipment_id === shipmentId),
      "EVIDENCE_MISMATCH",
      "Photo or voucher asset is bound to a different organization or shipment.",
      409,
    );
    await db.query(
      `UPDATE media_assets
       SET org_id = COALESCE(org_id, $2),
           shipment_id = COALESCE(shipment_id, $3)
       WHERE id = $1`,
      [mediaId, orgId, shipmentId ?? null],
    );
  }
  return uniqueIds;
}

async function insertHandoverScanLog(
  db: DB,
  params: {
    jobId: string;
    batchId: string;
    cartonId?: string | null;
    orgId: string;
    warehouseId: string;
    eventType:
      | "handover_scan_ok"
      | "handover_rejected_unpaid"
      | "handover_rejected_carton_mismatch"
      | "handover_rejected_waybill_mismatch"
      | "handover_rejected_duplicate_waybill"
      | "handover_rejected_already_handed"
      | "handover_rejected_item_blocked"
      | "handover_rejected_pickup_disabled"
      | "waybill_registered"
      | "waybill_corrected"
      | "external_booking_cancelled"
      | "return_received";
    scannedCartonCode?: string | null;
    scannedWaybill?: string | null;
    resultCode: string;
    note?: string | null;
    actorId: string;
  },
) {
  await db.query(
    `INSERT INTO outbound_handover_scan_logs (
       job_id, batch_id, carton_id, org_id, warehouse_id,
       event_type, scanned_carton_code, scanned_waybill, result_code, note, actor_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      params.jobId,
      params.batchId,
      params.cartonId ?? null,
      params.orgId,
      params.warehouseId,
      params.eventType,
      params.scannedCartonCode ?? null,
      params.scannedWaybill ?? null,
      params.resultCode,
      params.note ? params.note.slice(0, 600) : null,
      params.actorId,
    ],
  );
}

function assertVerifiedLabelWaybill(info: Record<string,unknown> | null, carrier: string, tracking: string) {
  if (!info) return;
  guard(info.verified === true && String(info.carrier_code).trim().toLowerCase() === carrier &&
      waybill(String(info.waybill_no)) === tracking,
    "PREPAID_LABEL_REVIEW_REQUIRED","Scan the verified seller carrier and waybill for this carton.",409);
}

async function insertCarrierFreightCostEntry(
  db: DB,
  actor: Actor,
  params: {
    orgId: string;
    batchId: string;
    externalChannel: string;
    externalRef?: string | null;
    costCnyCents: number;
    voucherNote: string;
  },
) {
  if (params.externalRef) {
    const dup = (
      await db.query<{ id: string }>(
        `SELECT id FROM finance_cost_ledger_entries WHERE external_channel = $1 AND external_ref = $2`,
        [params.externalChannel, params.externalRef],
      )
    ).rows[0];
    if (dup) {
      throw new Problem(
        "DUPLICATE_EXTERNAL_REF",
        `Cost entry for external_channel='${params.externalChannel}' and external_ref='${params.externalRef}' already exists.`,
        409,
      );
    }
  }
  const inserted = await one<{ id: string }>(
    db,
    `INSERT INTO finance_cost_ledger_entries (
       cost_kind, org_id, dispatch_batch_id, external_channel, external_ref,
       currency, cost_cents, voucher_note, recorded_by
     ) VALUES ('carrier_freight', $1, $2, $3, $4, 'CNY', $5, $6, $7)
     RETURNING id`,
    [
      params.orgId,
      params.batchId,
      params.externalChannel,
      params.externalRef ?? null,
      params.costCnyCents,
      params.voucherNote.slice(0, 500),
      actor.id,
    ],
  );
  await audit(db, actor, "record_finance_cost_entry", "finance_cost_ledger_entry", inserted.id, {
    cost_kind: "carrier_freight",
    currency: "CNY",
    cost_cents: params.costCnyCents,
    external_channel: params.externalChannel,
    external_ref: params.externalRef ?? null,
    dispatch_batch_id: params.batchId,
  });
  return inserted.id;
}

async function shippingLabelCipherIfNeeded(db: DB, carrierCode: string, rawPhone?: string) {
  const row = (
    await db.query<{ phone_rule: { required?: boolean; format?: string } | null }>(
      `SELECT phone_rule FROM carriers WHERE code = $1 AND enabled`,
      [carrierCode],
    )
  ).rows[0];
  guard(row, "INVALID_CARRIER", `Carrier '${carrierCode}' is missing or disabled.`, 422);
  if (!row.phone_rule?.required || rawPhone === undefined) {
    if (rawPhone === undefined) return null;
  }
  if (rawPhone !== undefined) {
    const cleaned = rawPhone.replace(/[ -]/g, "");
    if (row.phone_rule?.required) {
      guard(
        Boolean(cleaned && (row.phone_rule.format === "last4" ? /^\d{4}$/ : /^\+?\d{7,20}$/).test(cleaned)),
        "TRACKING_VERIFICATION_REQUIRED",
        "Enter the phone verification used on this shipping label.",
        422,
      );
    }
    return cleaned ? encryptSecret(cleaned) : null;
  }
  return null;
}

export async function suggestCarrierFromWaybill(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "warehouse_admin", "super_admin", "support", "receiver", "finance");
  const parsed = suggestCarrierSchema.parse(rawInput ?? {});
  const trackingNorm = waybill(parsed.tracking_no);
  const carriers = (
    await db.query<{
      code: string;
      provider_code: string;
      labels: Record<string, string> | null;
      tracking_pattern: string | null;
    }>(
      `SELECT code, provider_code, labels, tracking_pattern
       FROM carriers
       WHERE enabled = true
       ORDER BY code ASC`,
    )
  ).rows;

  const matched: Array<{ code: string; provider_code: string; name_zh: string; name_en: string }> = [];
  for (const c of carriers) {
    if (!c.tracking_pattern) continue;
    try {
      const re = new RegExp(c.tracking_pattern, "i");
      if (re.test(trackingNorm)) {
        matched.push({
          code: c.code,
          provider_code: c.provider_code,
          name_zh: c.labels?.["zh-CN"] ?? c.code,
          name_en: c.labels?.en ?? c.code,
        });
      }
    } catch {
      // Ignore malformed carrier pattern rows safely
    }
  }

  return {
    tracking_norm: trackingNorm,
    suggested_carriers: matched,
    ambiguous: matched.length !== 1,
    requires_manual_confirmation: true,
    manual_mode: MANUAL_DISPATCH_CAPABILITIES,
  };
}

export async function getManualCaiNiaoDispatchSheet(db: DB, actor: Actor, jobId: string) {
  const perms = await computeEffectiveStaffPermissions(db, actor);
  const permSet = new Set(perms.permissions);
  if (!permSet.has("address.copy_shipping_text") && !permSet.has("logistics.handover") && !permSet.has("logistics.dispatch")) {
    throw new Problem("FORBIDDEN", "Staff permission 'address.copy_shipping_text', 'logistics.dispatch', or 'logistics.handover' is required.", 403);
  }

  const job = (
    await db.query<{
      id: string;
      job_code: string;
      org_id: string;
      warehouse_id: string;
      dispatch_batch_id: string;
      exit_channel: string;
      pre_report_exit_reason: string | null;
      prepaid_label_info: Record<string, unknown> | null;
      destination_snapshot: Record<string, unknown>;
      status: string;
      revision: number;
    }>(`SELECT * FROM outbound_pick_pack_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id);

  const wh = (
    await db.query<{
      id: string;
      warehouse_code: string;
      name_zh: string;
      name_en: string;
      dispatch_address_zh: string | null;
      dispatch_address_en: string | null;
      contact_name: string | null;
      contact_phone: string | null;
    }>(
      `SELECT w.id, w.warehouse_code, w.name_zh, w.name_en,
              COALESCE(wa.address_zh, NULLIF(trim(array_to_string(ds.region_path_names_zh, ' ') || ' ' || COALESCE(ds.detail_address, '')), ''), '') AS dispatch_address_zh,
              COALESCE(wa.address_en, NULLIF(trim(COALESCE(ds.detail_address, '')), ''), '') AS dispatch_address_en,
              COALESCE(wa.contact_name, ds.recipient_name, w.name_zh) AS contact_name,
              COALESCE(wa.contact_phone, ds.contact_phone_raw, '') AS contact_phone
       FROM warehouses w
       LEFT JOIN warehouse_addresses wa ON wa.id = w.legacy_warehouse_address_id
         AND wa.active AND (wa.warehouse_id IS NULL OR wa.warehouse_id=w.id)
         AND w.dispatch_address_snapshot_id IS NULL
       LEFT JOIN address_snapshots ds ON ds.id = w.dispatch_address_snapshot_id
       WHERE w.id = $1`,
      [job.warehouse_id],
    )
  ).rows[0];

  // A global default may belong to an entirely different warehouse.
  const sender = {
    warehouse_id: job.warehouse_id,
    warehouse_code: wh?.warehouse_code,
    name_zh: wh?.name_zh,
    name_en: wh?.name_en,
    contact_name: wh?.contact_name ?? "",
    contact_phone: wh?.contact_phone ?? "",
    address_zh: wh?.dispatch_address_zh ?? "",
    address_en: wh?.dispatch_address_en ?? "",
  };
  const senderComplete = Boolean(sender.contact_name && sender.contact_phone && sender.address_zh);
  const eligibility = await evaluateOutboundJobReleaseEligibility(db, jobId);
  const pickup=isPickup(job.exit_channel);
  const released = !pickup && eligibility.eligible && eligibility.remaining_item_count > 0;

  const dest = job.destination_snapshot ?? {};
  const recipientName = String(dest.recipient ?? dest.recipient_name ?? "");
  const recipientPhone = String(dest.phone ?? dest.contact_phone ?? "");
  const recipientAddress = String(dest.address ?? dest.formatted_address ?? "");
  const identificationCode = String(
    dest.identification_code ?? dest.forwarding_code ?? dest.customer_code ?? dest.member_code ?? "",
  );
  const customerNote = String(dest.note ?? dest.remark ?? dest.delivery_note ?? "");

  const recipientCopyBlock = [
    recipientName && `收件人: ${recipientName}`,
    recipientPhone && `电话: ${recipientPhone}`,
    recipientAddress && `地址: ${recipientAddress}`,
    identificationCode && `识别码/唛头: ${identificationCode}`,
    customerNote && `备注: ${customerNote}`,
  ]
    .filter(Boolean)
    .join("\n");

  const senderCopyBlock = [
    sender.contact_name && `寄件人: ${sender.contact_name}`,
    sender.contact_phone && `电话: ${sender.contact_phone}`,
    sender.address_zh && `寄出地址: ${sender.address_zh}`,
  ]
    .filter(Boolean)
    .join("\n");

  const canCost = await resolveCanReadCost(db, actor);
  const cartonsRaw = (
    await db.query<Record<string, unknown>>(
      `SELECT c.id AS carton_id, c.carton_no, c.carton_index, c.internal_label_code,
              c.item_ids, c.actual_weight_g, c.length_cm::float8, c.width_cm::float8, c.height_cm::float8,
              c.volume_cbm::float8, c.status AS pack_status,
              d.id AS dispatch_id, COALESCE(d.dispatch_state, 'ready_to_book') AS dispatch_state,
              d.external_channel, d.external_order_ref, d.carrier_code, d.tracking_norm,
              d.external_label_media_ids, d.handover_evidence_media_ids, d.shipment_id,
              d.outbound_tracker_id, d.actual_shipping_cost_cny_cents, d.cost_ledger_entry_id,
              d.handed_over_at::text, d.handed_over_by, d.external_cancel_notice
       FROM outbound_pick_pack_cartons c
       LEFT JOIN outbound_carton_dispatches d ON d.carton_id = c.id
       WHERE c.job_id = $1 AND c.status <> 'voided'
       ORDER BY c.carton_index ASC`,
      [jobId],
    )
  ).rows;

  const itemCodes = (
    await db.query<{ id: string; code: string; custody_state: string }>(
      `SELECT w.id, w.code, w.custody_state
       FROM dispatch_batch_items dbi
       JOIN warehouse_items w ON w.id = dbi.item_id
       WHERE dbi.batch_id = $1`,
      [job.dispatch_batch_id],
    )
  ).rows;
  const itemById = new Map(itemCodes.map((r) => [r.id, r]));

  const cartonCopyRows = cartonsRaw.map((c) => {
    const ids = Array.isArray(c.item_ids) ? (c.item_ids as string[]) : [];
    const items = ids.map((id) => itemById.get(id) ?? { id, code: id, custody_state: "unknown" });
    const sanitized = sanitizeDispatchForRole(c, canCost);
    return {
      ...sanitized,
      items,
      weight_kg: Number((Number(c.actual_weight_g) / 1000).toFixed(3)),
      cost_recorded: Boolean(c.cost_ledger_entry_id),
      cainiao_paste_text: !released || c.dispatch_state === "handed_over" || c.dispatch_state === "return_received"
        ? null : `${recipientCopyBlock}\n箱号: ${c.carton_no} (${c.internal_label_code}) | ${(Number(c.actual_weight_g) / 1000).toFixed(2)}kg | ${c.length_cm}x${c.width_cm}x${c.height_cm}cm | ${ids.length}件`,
    };
  });

  const enabledCarriers = (
    await db.query<{ code: string; provider_code: string; labels: Record<string, string>; phone_rule: Record<string, unknown> | null }>(
      `SELECT code, provider_code, labels, phone_rule
       FROM carriers
       WHERE enabled = true
       ORDER BY code ASC`,
    )
  ).rows;

  return {
    permissions: {
      copy: !pickup && permSet.has("address.copy_shipping_text"),
      register: !pickup && permSet.has("logistics.dispatch"),
      handover: permSet.has("logistics.handover"),
      record_cost: !pickup && (permSet.has("logistics.dispatch") || permSet.has("logistics.handover") || permSet.has("finance.read_receivables")),
      read_cost: canCost,
    },
    job: {
      id: job.id,
      job_code: job.job_code,
      org_id: job.org_id,
      warehouse_id: job.warehouse_id,
      dispatch_batch_id: job.dispatch_batch_id,
      exit_channel: job.exit_channel,
      pre_report_exit_reason: job.pre_report_exit_reason,
      status: job.status,
      revision: job.revision,
    },
    manual_mode: MANUAL_DISPATCH_CAPABILITIES,
    ...(pickup ? {pickup:await pickupProjection(db,jobId)}:{}),
    sender: released ? sender : null,
    recipient: released ? {
      recipient_name: recipientName,
      phone: recipientPhone,
      address: recipientAddress,
      identification_code: identificationCode || null,
      note: customerNote || null,
    } : null,
    copy_blocks: released ? {
      recipient_copy_text: recipientName && recipientPhone && recipientAddress ? recipientCopyBlock : null,
      sender_copy_text: senderComplete ? senderCopyBlock : null,
    } : null,
    release_eligibility: eligibility,
    cartons: cartonCopyRows,
    enabled_carriers: enabledCarriers,
  };
}

export const shippingCopyFieldSchema=z.object({
  carton_id:z.uuid(),
  field:z.enum(["copy_blocks.recipient_copy_text","copy_blocks.sender_copy_text",
    "recipient.recipient_name","recipient.phone","recipient.address","recipient.identification_code",
    "recipient.note","sender.contact_name","sender.contact_phone","sender.address_zh"]),
}).strict();

export async function copyShippingField(db:DB,actor:Actor,jobId:string,
  input:z.infer<typeof shippingCopyFieldSchema>,key:string) {
  await requireStaffPermission(db,actor,"address.copy_shipping_text");
  const sheet=await getManualCaiNiaoDispatchSheet(db,actor,jobId);
  const box=(sheet.cartons as Record<string,unknown>[]).find(c=>c.carton_id===input.carton_id);
  guard(box,"NOT_FOUND","该箱不属于当前寄件任务。",404);
  guard(sheet.release_eligibility.eligible && sheet.release_eligibility.remaining_item_count>0 &&
    !["handed_over","return_received"].includes(String(box.dispatch_state)),
    "OUTBOUND_RELEASE_BLOCKED","寄件未放行，或本箱已经交接。",409);
  const [group,field]=input.field.split(".");
  const values=sheet[group as "recipient"|"sender"|"copy_blocks"] as Record<string,string|null>|null;
  const value=values?.[field];
  guard(value,"MISSING_SHIPPING_FIELD","所选寄件资料不完整，请重新核对。",409);
  // Recheck each attempt. Only deduplicate the audit, never persist a clipboard
  // payload or replay a stale authorization from the idempotency store.
  await idempotent(db,actor.id+":shipping-copy:"+jobId,key,input,async()=>{
    await audit(db,actor,"shipping_copy_authorized","outbound_pick_pack_jobs",jobId,{
      batch_id:sheet.job.dispatch_batch_id,warehouse_id:sheet.job.warehouse_id,
      carton_id:input.carton_id,field:input.field,
    });
    return {audited:true};
  });
  return {value};
}

type RegisterOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string; status: number };

async function executeRegisterManualCartonWaybill(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
): Promise<RegisterOutcome> {
  await requireStaffPermission(db, actor, "logistics.dispatch");
  const parsed = registerCartonWaybillSchema.parse(rawInput ?? {});
  guard(
    Boolean((parsed.carrier_code && parsed.tracking_no) || parsed.external_order_ref),
    "INVALID_REQUEST",
    "Provide either carrier_code + tracking_no or external_order_ref when registering manual dispatch.",
    422,
  );
  guard(
    (!parsed.carrier_code && !parsed.tracking_no) || (Boolean(parsed.carrier_code) && Boolean(parsed.tracking_no)),
    "INVALID_REQUEST",
    "carrier_code and tracking_no must be supplied together.",
    422,
  );

  const pre = (
    await db.query<{ org_id: string; warehouse_id: string }>(
      `SELECT org_id, warehouse_id FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(pre, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pre.warehouse_id);
  await lock(db, `org:${pre.org_id}`);

  const job = await one<{
    id: string;
    org_id: string;
    warehouse_id: string;
    dispatch_batch_id: string;
    exit_channel: string;
    prepaid_label_info: Record<string, unknown> | null;
    status: string;
  }>(db, `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  guard(!isPickup(job.exit_channel) && parsed.external_channel!=="authorized_pickup",
    "PICKUP_AUTHORIZATION_REQUIRED","Use the signed pickup handover instead of carrier registration.",409);
  await lockKey(db, `batch:${job.dispatch_batch_id}`);
  await db.query(`SELECT id FROM dispatch_batches WHERE id = $1 FOR UPDATE`, [job.dispatch_batch_id]);

  const carton = (
    await db.query<{
      id: string;
      carton_no: string;
      status: string;
      item_ids: string[];
    }>(
      `SELECT id, carton_no, status, item_ids
       FROM outbound_pick_pack_cartons
       WHERE id = $1 AND job_id = $2
       FOR UPDATE`,
      [cartonId, jobId],
    )
  ).rows[0];
  guard(carton, "NOT_FOUND", `Carton '${cartonId}' not found on job '${jobId}'.`, 404);

  if (carton.status !== "sealed") {
    return {
      ok: false,
      code: "PACKING_INCOMPLETE",
      message: `Carton '${carton.carton_no}' must be sealed before registering outbound dispatch.`,
      status: 409,
    };
  }

  const existingDispatch = (
    await db.query<{
      id: string;
      dispatch_state: string;
      cost_ledger_entry_id: string | null;
      actual_shipping_cost_cny_cents: number | null;
    }>(
      `SELECT id, dispatch_state, cost_ledger_entry_id, actual_shipping_cost_cny_cents
       FROM outbound_carton_dispatches WHERE carton_id = $1 FOR UPDATE`,
      [cartonId],
    )
  ).rows[0];

  if (existingDispatch && ["handed_over", "return_received"].includes(existingDispatch.dispatch_state)) {
    return {
      ok: false,
      code: "CARTON_ALREADY_HANDED_OVER",
      message: `Carton '${carton.carton_no}' is already handed over; use MFA waybill correction instead.`,
      status: 409,
    };
  }

  const eligibility = await syncOutboundJobRelease(db, { job_id: jobId, org_id: job.org_id }, actor);
  if (!eligibility.eligible) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: job.dispatch_batch_id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_unpaid",
      scannedCartonCode: carton.carton_no,
      scannedWaybill: parsed.tracking_no ?? null,
      resultCode: eligibility.blockers[0]?.code ?? "OUTBOUND_RELEASE_BLOCKED",
      note: eligibility.blockers.map((b) => b.code).join(", "),
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "OUTBOUND_RELEASE_BLOCKED",
      message: eligibility.blockers[0]?.message ?? "Outbound dispatch release is blocked until payment or waiver is settled.",
      status: 409,
    };
  }

  let carrierCode: string | null = null;
  let trackingNorm: string | null = null;
  if (parsed.carrier_code && parsed.tracking_no) {
    carrierCode = await validCarrier(db, parsed.carrier_code);
    trackingNorm = waybill(parsed.tracking_no);
    assertVerifiedLabelWaybill(job.prepaid_label_info,carrierCode,trackingNorm);
    await lockKey(db, `waybill:${trackingNorm}`);

    const activeTrackerConflict = (
      await db.query(
        `SELECT 1 FROM tracking_records
         WHERE closed_at IS NULL AND carrier_code = $1 AND tracking_norm = $2`,
        [carrierCode, trackingNorm],
      )
    ).rowCount;
    const otherCartonConflict = (
      await db.query(
        `SELECT 1 FROM outbound_carton_dispatches
         WHERE carton_id <> $1 AND dispatch_state <> 'booking_cancelled'
           AND carrier_code = $2 AND tracking_norm = $3`,
        [cartonId, carrierCode, trackingNorm],
      )
    ).rowCount;
    if (activeTrackerConflict || otherCartonConflict) {
      await insertHandoverScanLog(db, {
        jobId,
        batchId: job.dispatch_batch_id,
        cartonId,
        orgId: job.org_id,
        warehouseId: job.warehouse_id,
        eventType: "handover_rejected_duplicate_waybill",
        scannedCartonCode: carton.carton_no,
        scannedWaybill: trackingNorm,
        resultCode: "TRACKING_REVIEW_REQUIRED",
        note: "Duplicate active waybill blocked during manual registration.",
        actorId: actor.id,
      });
      return {
        ok: false,
        code: "TRACKING_REVIEW_REQUIRED",
        message: `Tracking number '${trackingNorm}' is already in active use.`,
        status: 409,
      };
    }
  }

  const labelMediaIds = parsed.external_label_media_ids?.length
    ? await validateAndBindMediaAssets(db, job.org_id, parsed.external_label_media_ids, ["label_photo", "dispatch", "attachment"], null, actor.id)
    : [];
  const costVoucherIds = parsed.cost_voucher_media_ids?.length
    ? await validateAndBindMediaAssets(db, job.org_id, parsed.cost_voucher_media_ids, ["label_photo", "dispatch", "attachment"], null, actor.id)
    : [];

  if (
    existingDispatch?.cost_ledger_entry_id &&
    parsed.actual_shipping_cost_cny_cents !== undefined &&
    parsed.actual_shipping_cost_cny_cents !== existingDispatch.actual_shipping_cost_cny_cents
  ) {
    return {
      ok: false,
      code: "DUPLICATE_EXTERNAL_REF",
      message: "Actual shipping cost ledger entry is already recorded for this carton; use controlled finance adjustment for corrections.",
      status: 409,
    };
  }

  let costLedgerEntryId = existingDispatch?.cost_ledger_entry_id ?? null;
  if (parsed.actual_shipping_cost_cny_cents !== undefined && parsed.actual_shipping_cost_cny_cents > 0 && !costLedgerEntryId) {
    costLedgerEntryId = await insertCarrierFreightCostEntry(db, actor, {
      orgId: job.org_id,
      batchId: job.dispatch_batch_id,
      externalChannel: parsed.external_channel,
      externalRef: parsed.external_order_ref ?? trackingNorm ?? carton.carton_no,
      costCnyCents: parsed.actual_shipping_cost_cny_cents,
      voucherNote: parsed.voucher_note ?? `Manual ${parsed.external_channel} freight cost for carton ${carton.carton_no}`,
    });
  }

  const nextState = carrierCode && trackingNorm ? "awaiting_handover" : "externally_booked";
  const saved = await one<Record<string, unknown>>(
    db,
    `INSERT INTO outbound_carton_dispatches (
       job_id, batch_id, carton_id, org_id, warehouse_id, dispatch_state,
       external_channel, external_order_ref, carrier_code, tracking_norm,
       external_label_media_ids, actual_shipping_cost_cny_cents, cost_ledger_entry_id, cost_voucher_media_ids,
       booked_at, booked_by, waybill_registered_at, waybill_registered_by
     ) VALUES (
       $1,$2,$3,$4,$5,$6,
       $7,$8,$9,$10,
       $11::uuid[],$12,$13,$14::uuid[],
       now(),$15::uuid,
       CASE WHEN $10::text IS NOT NULL THEN now() ELSE NULL END,
       CASE WHEN $10::text IS NOT NULL THEN $15::uuid ELSE NULL END
     )
     ON CONFLICT (carton_id) DO UPDATE SET
       dispatch_state = EXCLUDED.dispatch_state,
       external_channel = EXCLUDED.external_channel,
       external_order_ref = COALESCE(EXCLUDED.external_order_ref, outbound_carton_dispatches.external_order_ref),
       carrier_code = COALESCE(EXCLUDED.carrier_code, outbound_carton_dispatches.carrier_code),
       tracking_norm = COALESCE(EXCLUDED.tracking_norm, outbound_carton_dispatches.tracking_norm),
       external_label_media_ids = CASE
         WHEN cardinality(EXCLUDED.external_label_media_ids) > 0 THEN EXCLUDED.external_label_media_ids
         ELSE outbound_carton_dispatches.external_label_media_ids
       END,
       actual_shipping_cost_cny_cents = COALESCE(outbound_carton_dispatches.actual_shipping_cost_cny_cents, EXCLUDED.actual_shipping_cost_cny_cents),
       cost_ledger_entry_id = COALESCE(outbound_carton_dispatches.cost_ledger_entry_id, EXCLUDED.cost_ledger_entry_id),
       cost_voucher_media_ids = CASE
         WHEN cardinality(EXCLUDED.cost_voucher_media_ids) > 0 THEN EXCLUDED.cost_voucher_media_ids
         ELSE outbound_carton_dispatches.cost_voucher_media_ids
       END,
       booked_at = COALESCE(outbound_carton_dispatches.booked_at, EXCLUDED.booked_at),
       booked_by = COALESCE(outbound_carton_dispatches.booked_by, EXCLUDED.booked_by),
       waybill_registered_at = COALESCE(EXCLUDED.waybill_registered_at, outbound_carton_dispatches.waybill_registered_at),
       waybill_registered_by = COALESCE(EXCLUDED.waybill_registered_by, outbound_carton_dispatches.waybill_registered_by),
       external_cancel_notice = NULL,
       cancelled_at = NULL,
       cancelled_by = NULL,
       revision = outbound_carton_dispatches.revision + 1,
       updated_at = now()
     RETURNING *`,
    [
      jobId,
      job.dispatch_batch_id,
      cartonId,
      job.org_id,
      job.warehouse_id,
      nextState,
      parsed.external_channel,
      parsed.external_order_ref ?? null,
      carrierCode,
      trackingNorm,
      labelMediaIds,
      parsed.actual_shipping_cost_cny_cents ?? null,
      costLedgerEntryId,
      costVoucherIds,
      actor.id,
    ],
  );

  await insertHandoverScanLog(db, {
    jobId,
    batchId: job.dispatch_batch_id,
    cartonId,
    orgId: job.org_id,
    warehouseId: job.warehouse_id,
    eventType: "waybill_registered",
    scannedCartonCode: carton.carton_no,
    scannedWaybill: trackingNorm,
    resultCode: nextState.toUpperCase(),
    note: `Registered manual ${parsed.external_channel} dispatch (no inventory deducted before physical handover).`,
    actorId: actor.id,
  });

  await audit(db, actor, "register_manual_carton_waybill", "outbound_carton_dispatches", String(saved.id), {
    job_id: jobId,
    carton_id: cartonId,
    dispatch_state: nextState,
    carrier_code: carrierCode,
    tracking_norm: trackingNorm,
    external_channel: parsed.external_channel,
  });

  const canCost = await resolveCanReadCost(db, actor);
  return {
    ok: true,
    data: {
      dispatch: sanitizeDispatchForRole(saved, canCost),
      inventory_deducted: false,
      manual_mode: MANUAL_DISPATCH_CAPABILITIES,
    },
  };
}

export async function registerManualCartonWaybill(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  const res = await executeRegisterManualCartonWaybill(db, actor, jobId, cartonId, rawInput);
  if (!res.ok) {
    throw new Problem(res.code, res.message, res.status);
  }
  return res.data;
}

export async function registerManualCartonWaybillIsolated(
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  const res = await transaction((db) => executeRegisterManualCartonWaybill(db, actor, jobId, cartonId, rawInput));
  if (!res.ok) {
    throw new Problem(res.code, res.message, res.status);
  }
  return res.data;
}

export async function previewAndImportBatchWaybills(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "logistics.dispatch");
  const parsed = batchImportWaybillsSchema.parse(rawInput ?? {});
  const scoped = await resolveScopedWarehouses(db, actor);

  if (!parsed.dry_run) {
    const candidateOrgRows = (
      await db.query<{ org_id: string }>(
        `SELECT DISTINCT j.org_id
         FROM outbound_pick_pack_cartons c
         JOIN outbound_pick_pack_jobs j ON j.id = c.job_id
         WHERE UPPER(c.carton_no) = ANY($1::text[]) OR UPPER(c.internal_label_code) = ANY($1::text[])
         ORDER BY j.org_id ASC`,
        [parsed.rows.map((r) => r.carton_no.trim().toUpperCase())],
      )
    ).rows;
    for (const o of candidateOrgRows) {
      await lock(db, `org:${o.org_id}`);
    }
  }

  const seenCartons = new Set<string>();
  const seenWaybills = new Set<string>();
  const results: Array<Record<string, unknown>> = [];
  const rejected: Array<{ index: number; carton_no: string; error_code: string; message: string }> = [];

  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i]!;
    const cartonKey = row.carton_no.trim().toUpperCase();
    let normTracking = "";
    let normCarrier = "";

    try {
      if (seenCartons.has(cartonKey)) {
        throw new Problem("DUPLICATE_CARTON_IN_BATCH", `Duplicate carton_no '${row.carton_no}' in import batch.`, 409);
      }
      seenCartons.add(cartonKey);

      normCarrier = await validCarrier(db, row.carrier_code);
      normTracking = waybill(row.tracking_no);
      const wbKey = `${normCarrier}:${normTracking}`;
      if (seenWaybills.has(wbKey)) {
        throw new Problem("DUPLICATE_WAYBILL_IN_BATCH", `Duplicate waybill '${wbKey}' in import batch.`, 409);
      }
      seenWaybills.add(wbKey);

      const carton = (
        await db.query<{
          id: string;
          job_id: string;
          carton_no: string;
          status: string;
          warehouse_id: string;
          exit_channel:string;
          dispatch_state: string | null;
        }>(
          `SELECT c.id, c.job_id, c.carton_no, c.status, j.warehouse_id, j.exit_channel, d.dispatch_state
           FROM outbound_pick_pack_cartons c
           JOIN outbound_pick_pack_jobs j ON j.id = c.job_id
           LEFT JOIN outbound_carton_dispatches d ON d.carton_id = c.id
           WHERE UPPER(c.carton_no) = $1 OR UPPER(c.internal_label_code) = $1
           LIMIT 1`,
          [cartonKey],
        )
      ).rows[0];
      if (!carton) {
        throw new Problem("CARTON_NOT_FOUND", `Carton '${row.carton_no}' does not exist.`, 404);
      }
      if (scoped !== null && !scoped.includes(carton.warehouse_id)) {
        throw new Problem("FORBIDDEN", `Warehouse scope does not allow carton '${carton.carton_no}'.`, 403);
      }
      guard(!isPickup(carton.exit_channel) && row.external_channel!=="authorized_pickup",
        "PICKUP_AUTHORIZATION_REQUIRED","Do not import a waybill for customer-arranged pickup.",409);
      if (carton.status !== "sealed") {
        throw new Problem("PACKING_INCOMPLETE", `Carton '${carton.carton_no}' is not sealed.`, 409);
      }
      if (carton.dispatch_state && ["handed_over", "return_received"].includes(carton.dispatch_state)) {
        throw new Problem("CARTON_ALREADY_HANDED_OVER", `Carton '${carton.carton_no}' has already been handed over.`, 409);
      }

      const eligibility = await evaluateOutboundJobReleaseEligibility(db, carton.job_id);
      if (!eligibility.eligible) {
        throw new Problem(
          eligibility.blockers[0]?.code ?? "OUTBOUND_RELEASE_BLOCKED",
          eligibility.blockers[0]?.message ?? "Outbound dispatch release is blocked.",
          409,
        );
      }

      const dbConflict =
        (
          await db.query(
            `SELECT 1 FROM tracking_records WHERE closed_at IS NULL AND carrier_code = $1 AND tracking_norm = $2`,
            [normCarrier, normTracking],
          )
        ).rowCount ||
        (
          await db.query(
            `SELECT 1 FROM outbound_carton_dispatches
             WHERE carton_id <> $1 AND dispatch_state <> 'booking_cancelled' AND carrier_code = $2 AND tracking_norm = $3`,
            [carton.id, normCarrier, normTracking],
          )
        ).rowCount;
      if (dbConflict) {
        throw new Problem("TRACKING_REVIEW_REQUIRED", `Waybill '${normTracking}' is already active in another record.`, 409);
      }

      if (parsed.dry_run) {
        results.push({
          index: i,
          carton_id: carton.id,
          carton_no: carton.carton_no,
          job_id: carton.job_id,
          carrier_code: normCarrier,
          tracking_norm: normTracking,
          valid: true,
        });
      } else {
        await db.query(`SAVEPOINT sp_waybill_import_${i}`);
        try {
          const imported = await registerManualCartonWaybill(db, actor, carton.job_id, carton.id, {
            external_channel: row.external_channel ?? "cainiao_merchant",
            external_order_ref: row.external_order_ref,
            carrier_code: normCarrier,
            tracking_no: normTracking,
            actual_shipping_cost_cny_cents: row.actual_shipping_cost_cny_cents,
            voucher_note: row.voucher_note,
          });
          await db.query(`RELEASE SAVEPOINT sp_waybill_import_${i}`);
          results.push({
            index: i,
            carton_id: carton.id,
            carton_no: carton.carton_no,
            carrier_code: normCarrier,
            tracking_norm: normTracking,
            imported: true,
            dispatch: imported.dispatch,
          });
        } catch (innerErr) {
          await db.query(`ROLLBACK TO SAVEPOINT sp_waybill_import_${i}`);
          await db.query(`RELEASE SAVEPOINT sp_waybill_import_${i}`);
          throw innerErr;
        }
      }
    } catch (err) {
      const code = err instanceof Problem ? err.code : "INVALID_ROW";
      const message = err instanceof Error ? err.message : String(err);
      rejected.push({
        index: i,
        carton_no: row.carton_no,
        error_code: code,
        message,
      });
    }
  }

  return {
    dry_run: parsed.dry_run,
    valid_count: results.length,
    imported_count: parsed.dry_run ? 0 : results.length,
    rejected_count: rejected.length,
    results,
    rejected,
    inventory_deducted: false,
  };
}

export async function cancelExternalCartonBooking(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.dispatch");
  const parsed = cancelExternalBookingSchema.parse(rawInput ?? {});

  const pre = (
    await db.query<{ org_id: string; warehouse_id: string }>(
      `SELECT org_id, warehouse_id FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(pre, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pre.warehouse_id);
  await lock(db, `org:${pre.org_id}`);

  const row = (
    await db.query<{
      id: string;
      batch_id: string;
      dispatch_state: string;
      external_channel: string;
      external_order_ref: string | null;
      carrier_code: string | null;
      tracking_norm: string | null;
    }>(
      `SELECT d.id, d.batch_id, d.dispatch_state, d.external_channel, d.external_order_ref, d.carrier_code, d.tracking_norm
       FROM outbound_carton_dispatches d
       WHERE d.job_id = $1 AND d.carton_id = $2
       FOR UPDATE`,
      [jobId, cartonId],
    )
  ).rows[0];
  guard(row, "NOT_FOUND", `No external booking dispatch record exists for carton '${cartonId}'.`, 404);
  guard(
    !["handed_over", "return_received"].includes(row.dispatch_state),
    "EXTERNAL_BOOKING_CANNOT_CANCEL_AFTER_HANDOVER",
    "Handed-over shipments cannot cancel external booking here; use rejected return workflow if courier returned the parcel.",
    409,
  );

  const notice =
    `Cleared local manual booking reference (${parsed.reason}). External platform order on '${row.external_channel}' ` +
    `was NOT automatically cancelled; verify manual cancellation on the external carrier/CaiNiao portal.`;

  await db.query(
    `UPDATE outbound_carton_dispatches
     SET dispatch_state = 'ready_to_book',
         external_order_ref = NULL,
         carrier_code = NULL,
         tracking_norm = NULL,
         external_label_media_ids = '{}'::uuid[],
         external_cancel_notice = $2,
         cancelled_at = now(),
         cancelled_by = $3,
         revision = revision + 1,
         updated_at = now()
     WHERE id = $1`,
    [row.id, notice.slice(0, 600), actor.id],
  );

  await insertHandoverScanLog(db, {
    jobId,
    batchId: row.batch_id,
    cartonId,
    orgId: pre.org_id,
    warehouseId: pre.warehouse_id,
    eventType: "external_booking_cancelled",
    scannedWaybill: row.tracking_norm,
    resultCode: "READY_TO_BOOK",
    note: notice,
    actorId: actor.id,
  });

  await audit(db, actor, "cancel_external_carton_booking", "outbound_carton_dispatches", row.id, {
    previous_state: row.dispatch_state,
    previous_carrier: row.carrier_code,
    previous_tracking_norm: row.tracking_norm,
    previous_external_order_ref: row.external_order_ref,
    reason: parsed.reason,
    confirmed_external_manual_cancel: parsed.confirmed_external_manual_cancel,
    external_cancelled_automatically: false,
  });

  return {
    cancelled: true,
    carton_id: cartonId,
    dispatch_state: "ready_to_book",
    external_cancelled_automatically: false,
    notice,
  };
}

type HandoverOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string; status: number; detail?: Record<string, unknown> };

// Backfill is allowed, but only within the chronology of the same batch,
// physical item, parcel and actual authorization. A request timestamp, state
// flag, or the last update time of a mutable row is not a payment receipt.
export async function assertHandoverFacts(db: DB, params: {
  batchId: string; orgId: string; itemIds: string[]; handed: Date; obligationIds: string[];
  parcel: { jobId: string; cartonId: string; quoteId: string } |
          { shipmentId: string; paidAt: Date; acceptedAt: Date; quoteId: string };
}) {
  const p = params.parcel;
  const times: (Date | null)[] = [];
  const items = (await db.query<{
    received_at: Date | null; authorized_at: Date | null; returned_at: Date | null; started_at: Date | null;
  }>(
    `SELECT w.received_at,
      CASE WHEN pg_input_is_valid(d.authorization_snapshot->>'authorized_at','timestamptz')
        THEN (d.authorization_snapshot->>'authorized_at')::timestamptz END AS authorized_at,
      (SELECT max(r.received_at) FROM outbound_shipment_return_receipts r
        WHERE r.org_id=w.org_id AND w.id=ANY(r.returned_item_ids)) AS returned_at,
      (SELECT max(c.free_started_at) FROM storage_custody_clocks c WHERE c.warehouse_item_id=w.id
        AND c.status NOT IN ('dispatched_stopped','cancelled_stopped')) AS started_at
     FROM dispatch_batch_items bi JOIN warehouse_items w ON w.id=bi.item_id AND w.org_id=bi.org_id
     JOIN disposition_requests d ON d.id=bi.disposition_id AND d.item_id=w.id AND d.org_id=w.org_id
     WHERE bi.batch_id=$1 AND bi.org_id=$2 AND bi.released_at IS NULL AND bi.item_id=ANY($3::uuid[])`,
    [params.batchId,params.orgId,params.itemIds],
  )).rows;
  guard(items.length === params.itemIds.length && items.length > 0,"PACK_MISMATCH","Check the physical shipment membership.",409);
  for (const it of items) {
    times.push(it.received_at,it.authorized_at);
    if (it.returned_at) times.push(it.returned_at);
    if (it.started_at) times.push(it.started_at);
  }
  if ("jobId" in p) {
    const t = await one<{ sealed: Date | null; quoted: Date | null; reviewed: Date | null }>(db,
      `SELECT (SELECT max(created_at) FROM outbound_pick_scan_events
          WHERE job_id=$1 AND carton_id=$2 AND event_type='carton_sealed') AS sealed,
         max(at) FILTER (WHERE action='issue_actual_pack_formal_quote') AS quoted,
         max(at) FILTER (WHERE action='revalidate_prepaid_for_handover') AS reviewed
       FROM audit_events WHERE entity_id=$1 AND actor_type='staff' AND after->>'quote_id'=$3`,
      [p.jobId,p.cartonId,p.quoteId]);
    times.push(t.sealed,t.quoted);
    if (t.reviewed) times.push(t.reviewed);
  } else {
    const t = await one<{ packed: Date | null; quoted: Date | null }>(db,
      `SELECT max(at) FILTER (WHERE action='pack_shipment' AND entity_id=$1) AS packed,
              max(at) FILTER (WHERE action IN ('quote_batch','quote_batch_five_mode_freight')
               AND entity_id=$2 AND after->>'quote_id'=$3) AS quoted
       FROM audit_events WHERE actor_type='staff' AND entity_id IN ($1,$2)`, [p.shipmentId,params.batchId,p.quoteId]);
    times.push(t.packed,t.quoted,p.paidAt,p.acceptedAt);
  }
  times.push(...await settlementTimes(db,params));
  guard(times.every(t=>t && Number.isFinite(t.getTime())),"HANDOVER_EVIDENCE_REQUIRED",
    "Verify the receipt, authorization, packing, quote and settlement times before physical handover.",409);
  const at = params.handed.getTime();
  guard(Number.isFinite(at) && at<=Date.now()+300000 && times.every(t=>at>=t!.getTime()),
    "HANDOVER_TIME_INVALID","Handover cannot precede receipt, packing, approval or settlement, or be in the future.",422);
}

export async function stopHandedClock(
  db: DB, actor: Actor, orgId: string, itemId: string, handedIso: string, reference: string,
) {
  // Stop any live storage custody clock for this item (dispatched_stopped)
  const liveClock = (
    await db.query<{ id: string; status: string; free_until_at: string }>(
      `SELECT id, status, free_until_at::text
       FROM storage_custody_clocks
       WHERE warehouse_item_id = $1
         AND status NOT IN ('dispatched_stopped', 'cancelled_stopped')
       FOR UPDATE`,
      [itemId],
    )
  ).rows[0];
  if (liveClock) {
    await db.query(
      `UPDATE storage_billing_segments
       SET effective_to = GREATEST(effective_from, $2::timestamptz)
       WHERE clock_id = $1 AND effective_to IS NULL`,
      [liveClock.id, handedIso],
    );
    const stopped = await one<{deadline: string}>(db,
      `WITH hold AS (
         SELECT id, CASE WHEN paused_started_at IS NULL THEN interval '0'
                   ELSE greatest(interval '0',$2::timestamptz-paused_started_at) END AS delta
           FROM storage_custody_clocks WHERE id=$1
       ) UPDATE storage_custody_clocks sc
       SET status = 'dispatched_stopped',
           free_until_at = free_until_at + delta,
           accumulated_platform_paused_seconds = accumulated_platform_paused_seconds + floor(extract(epoch FROM delta))::bigint,
           paused_started_at = NULL,
           paused_responsibility = NULL,
           stopped_at = $2::timestamptz,
           stop_reason = $3,
           updated_at = now()
       FROM hold WHERE sc.id = hold.id RETURNING sc.free_until_at::text AS deadline`,
      [liveClock.id, handedIso, `outbound_carton_handover:${reference}`],
    );
    await db.query(
      `INSERT INTO storage_clock_events (
         clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
         responsibility, effective_at, free_until_before, free_until_after, actor_id, reason
       ) VALUES (
         $1, $2, $3, 'stop_dispatched', $4, 'dispatched_stopped',
         'system', $5::timestamptz, $6::timestamptz, $9::timestamptz, $7, $8
       )`,
      [
        liveClock.id,
        orgId,
        itemId,
        liveClock.status,
        handedIso,
        liveClock.free_until_at,
        actor.id,
        `Physical handover of carton ${reference}`,
        stopped.deadline,
      ],
    );
    return liveClock.id;
  }
  return null;
}

async function executeHandoverCartonByScan(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
  sessionHash="",
): Promise<HandoverOutcome> {
  await requireStaffPermission(db, actor, "logistics.handover");
  const parsed = handoverCartonScanSchema.parse(rawInput ?? {});

  const handedDate = parsed.handed_at ? new Date(parsed.handed_at) : new Date();
  guard(
    Number.isFinite(handedDate.getTime()) && handedDate.getTime() <= Date.now() + 300_000,
    "HANDOVER_TIME_INVALID",
    "Handover time cannot be more than 5 minutes in the future.",
    422,
  );
  const handedIso = handedDate.toISOString();

  const pre = (
    await db.query<{ org_id: string; warehouse_id: string }>(
      `SELECT org_id, warehouse_id FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(pre, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pre.warehouse_id);
  await lock(db, `org:${pre.org_id}`);

  const job = await one<{
    id: string;
    job_code: string;
    org_id: string;
    warehouse_id: string;
    dispatch_batch_id: string;
    exit_channel: string;
    pre_report_exit_reason:string|null;
    prepaid_label_info: Record<string, unknown> | null;
    status: string;
  }>(db, `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  await lockKey(db, `batch:${job.dispatch_batch_id}`);
  const batch = await one<{ id: string; org_id: string; action: string; state: string; destination_snapshot: Record<string, unknown> }>(
    db,
    `SELECT * FROM dispatch_batches WHERE id = $1 FOR UPDATE`,
    [job.dispatch_batch_id],
  );

  const carton = (
    await db.query<{
      id: string;
      carton_no: string;
      internal_label_code: string;
      status: string;
      item_ids: string[];
      actual_weight_g: number;
      seal_photo_media_ids: string[];
    }>(
      `SELECT id, carton_no, internal_label_code, status, item_ids, actual_weight_g, seal_photo_media_ids
       FROM outbound_pick_pack_cartons
       WHERE id = $1 AND job_id = $2
       FOR UPDATE`,
      [cartonId, jobId],
    )
  ).rows[0];
  guard(carton, "NOT_FOUND", `Carton '${cartonId}' not found on pick-pack job '${jobId}'.`, 404);

  const scannedNorm = parsed.scanned_carton_code.trim().toUpperCase();
  const validCartonLabel =
    scannedNorm === carton.internal_label_code.trim().toUpperCase() ||
    scannedNorm === carton.carton_no.trim().toUpperCase();

  // Do not retain or reflect unknown scanner input: this field can
  // accidentally contain a pickup credential rather than the carton code.
  const safeScannedCarton = validCartonLabel ? scannedNorm : null;

  const existingDispatch = (
    await db.query<{
      id: string;
      dispatch_state: string;
      external_channel: string;
      external_order_ref: string | null;
      carrier_code: string | null;
      tracking_norm: string | null;
      cost_ledger_entry_id: string | null;
      actual_shipping_cost_cny_cents: number | null;
      cost_voucher_media_ids: string[];
    }>(`SELECT * FROM outbound_carton_dispatches WHERE carton_id = $1 FOR UPDATE`, [cartonId])
  ).rows[0];

  if (existingDispatch && ["handed_over", "return_received"].includes(existingDispatch.dispatch_state)) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_already_handed",
      scannedCartonCode: safeScannedCarton,
      scannedWaybill: existingDispatch.tracking_norm,
      resultCode: "CARTON_ALREADY_HANDED_OVER",
      note: "Rejected duplicate handover scan on already handed-over carton.",
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "CARTON_ALREADY_HANDED_OVER",
      message: `Carton '${carton.carton_no}' has already been handed over.`,
      status: 409,
    };
  }

  if (
    existingDispatch?.cost_ledger_entry_id &&
    parsed.actual_shipping_cost_cny_cents !== undefined &&
    parsed.actual_shipping_cost_cny_cents !== existingDispatch.actual_shipping_cost_cny_cents
  ) {
    throw new Problem(
      "DUPLICATE_EXTERNAL_REF",
      "Actual shipping cost ledger entry is already recorded for this carton; use controlled finance adjustment for corrections.",
      409,
    );
  }

  if (carton.status !== "sealed") {
    return {
      ok: false,
      code: "PACKING_INCOMPLETE",
      message: `Carton '${carton.carton_no}' must be sealed before physical handover.`,
      status: 409,
    };
  }

  if (!validCartonLabel) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_carton_mismatch",
      scannedCartonCode: safeScannedCarton,
      resultCode: "CARTON_SCAN_MISMATCH",
      note: `Expected carton '${carton.carton_no}' / '${carton.internal_label_code}'. Unrecognized input was not retained.`,
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "CARTON_SCAN_MISMATCH",
      message: `The scanned label does not match carton '${carton.carton_no}'. Scan its carton barcode.`,
      status: 409,
    };
  }

  // Failed collection checks must not rewrite a paid legacy batch or change a storage clock.
  const eligibility = isPickup(job.exit_channel) ? await evaluateOutboundJobReleaseEligibility(db,jobId,{lockRows:true}) :
    await syncOutboundJobRelease(db, { job_id: jobId, org_id: job.org_id }, actor);
  if (!eligibility.eligible) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_unpaid",
      scannedCartonCode: safeScannedCarton,
      scannedWaybill: existingDispatch?.tracking_norm ?? null,
      resultCode: eligibility.blockers[0]?.code ?? "OUTBOUND_RELEASE_BLOCKED",
      note: eligibility.blockers.map((b) => `${b.code}: ${b.message}`).join(" | "),
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "OUTBOUND_RELEASE_BLOCKED",
      message: eligibility.blockers[0]?.message ?? "Outbound handover blocked by unpaid obligations or freezes.",
      status: 409,
      detail: { blockers: eligibility.blockers },
    };
  }

  const isCollection=isPickup(job.exit_channel);
  const channel=parsed.external_channel??existingDispatch?.external_channel??"cainiao_merchant";
  guard(isCollection || existingDispatch?.external_channel!=="authorized_pickup",
    "PICKUP_AUTHORIZATION_REQUIRED","Review the carton’s recorded channel before handing it over.",409);
  guard(isCollection || (channel!=="authorized_pickup" && !parsed.pickup_authorization_code &&
    !parsed.pickup_person_name && !parsed.pickup_phone_last4 && !parsed.pickup_forwarder_name),
    "PICKUP_AUTHORIZATION_REQUIRED","Pickup is not the authorized channel for this carton.",422);
  const pickup=isCollection && !existingDispatch ?
    await verifyPickup(db,jobId,cartonId,carton.item_ids.length,handedDate,parsed) : null;
  if(isCollection && !pickup) {
    await insertHandoverScanLog(db,{
      jobId,batchId:batch.id,cartonId,orgId:job.org_id,warehouseId:job.warehouse_id,
      eventType:"handover_rejected_pickup_disabled",scannedCartonCode:parsed.scanned_carton_code,
      resultCode:"PICKUP_AUTHORIZATION_REQUIRED",note:"Pickup authority, window or evidence did not match.",
      actorId:actor.id,
    });
    return {ok:false,code:"PICKUP_AUTHORIZATION_REQUIRED",status:422,
      message:"Check the current customer authorization, pickup window, recipient, item count and signed evidence."};
  }
  const onSite=Boolean(pickup && !pickup.carrier_code);

  await assertHandoverFacts(db,{
    batchId:batch.id,orgId:job.org_id,itemIds:carton.item_ids,handed:handedDate,
    obligationIds:eligibility.required_obligation_ids,
    parcel:{jobId,cartonId,quoteId:eligibility.active_quote_version_id!},
  });
  let carrierCode:string|null=null,trackingNorm:string|null=null;
  if(!onSite) {
    const resolvedCarrierRaw = parsed.carrier_code ?? existingDispatch?.carrier_code ?? undefined;
    // A booking is not evidence that the carrier label on this carton was scanned.
    const resolvedTrackingRaw = parsed.tracking_no;
    guard(
      Boolean(resolvedCarrierRaw && resolvedTrackingRaw),
      "WAYBILL_REQUIRED",
      "Scan or register carrier_code and tracking_no before carton handover.",
      422,
    );
    carrierCode = await validCarrier(db, resolvedCarrierRaw!);
    trackingNorm = waybill(resolvedTrackingRaw!);
    guard(!pickup || !parsed.pickup_authorization_code || trackingNorm!==waybill(parsed.pickup_authorization_code),
      "WAYBILL_REQUIRED", "Scan the courier waybill separately from the pickup credential.",422);
    assertVerifiedLabelWaybill(job.prepaid_label_info,carrierCode,trackingNorm);

    if (
      existingDispatch?.tracking_norm &&
      (trackingNorm !== existingDispatch.tracking_norm ||
        (existingDispatch.carrier_code && carrierCode !== existingDispatch.carrier_code))
    ) {
      await insertHandoverScanLog(db, {
        jobId,
        batchId: batch.id,
        cartonId,
        orgId: job.org_id,
        warehouseId: job.warehouse_id,
        eventType: "handover_rejected_waybill_mismatch",
        scannedCartonCode: safeScannedCarton,
        scannedWaybill: trackingNorm,
        resultCode: "WAYBILL_SCAN_MISMATCH",
        note: `Registered waybill '${existingDispatch.carrier_code}:${existingDispatch.tracking_norm}' does not match scanned '${carrierCode}:${trackingNorm}'.`,
        actorId: actor.id,
      });
      return {
        ok: false,
        code: "WAYBILL_SCAN_MISMATCH",
        message: `Scanned waybill '${carrierCode}:${trackingNorm}' does not match registered carton waybill '${existingDispatch.carrier_code}:${existingDispatch.tracking_norm}'.`,
        status: 409,
      };
    }

    await lockKey(db, `waybill:${trackingNorm}`);
    const activeTrackerConflict = (
      await db.query(
        `SELECT 1 FROM tracking_records WHERE closed_at IS NULL AND carrier_code = $1 AND tracking_norm = $2`,
        [carrierCode, trackingNorm],
      )
    ).rowCount;
    const otherCartonConflict = (
      await db.query(
        `SELECT 1 FROM outbound_carton_dispatches
         WHERE carton_id <> $1 AND dispatch_state <> 'booking_cancelled'
           AND carrier_code = $2 AND tracking_norm = $3`,
        [cartonId, carrierCode, trackingNorm],
      )
    ).rowCount;
    if (activeTrackerConflict || otherCartonConflict) {
      await insertHandoverScanLog(db, {
        jobId,
        batchId: batch.id,
        cartonId,
        orgId: job.org_id,
        warehouseId: job.warehouse_id,
        eventType: "handover_rejected_duplicate_waybill",
        scannedCartonCode: safeScannedCarton,
        scannedWaybill: trackingNorm,
        resultCode: "TRACKING_REVIEW_REQUIRED",
        note: `Tracking '${carrierCode}:${trackingNorm}' is already assigned to another active record.`,
        actorId: actor.id,
      });
      return {
        ok: false,
        code: "TRACKING_REVIEW_REQUIRED",
        message: `Tracking number '${trackingNorm}' is already in active use.`,
        status: 409,
      };
    }
  }

  const cartonItems = (
    await db.query<{
      item_id: string;
      code: string;
      custody_state: string;
      released_at: string | null;
      disposition_id: string;
      disposition_state: string;
      return_info: Record<string, unknown> | null;
    }>(
      `SELECT w.id AS item_id, w.code, w.custody_state, bi.released_at::text,
              bi.disposition_id, d.state AS disposition_state, d.return_info
       FROM warehouse_items w
       JOIN dispatch_batch_items bi ON bi.batch_id = $2 AND bi.item_id = w.id
       JOIN disposition_requests d ON d.id = bi.disposition_id
       WHERE w.id = ANY($1::uuid[])
       ORDER BY w.id ASC
       FOR UPDATE OF w, bi, d`,
      [carton.item_ids, batch.id],
    )
  ).rows;

  if (cartonItems.length !== carton.item_ids.length) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_item_blocked",
      scannedCartonCode: safeScannedCarton,
      scannedWaybill: trackingNorm,
      resultCode: "PACK_MISMATCH",
      note: "Carton items do not match active unreleased dispatch batch items.",
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "PACK_MISMATCH",
      message: "One or more carton items are missing from unreleased batch items.",
      status: 409,
    };
  }

  if (parsed.expected_item_ids && !sameStringSet(parsed.expected_item_ids, cartonItems.map((r) => r.item_id))) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_item_blocked",
      scannedCartonCode: safeScannedCarton,
      scannedWaybill: trackingNorm,
      resultCode: "PACK_MISMATCH",
      note: "Provided expected_item_ids do not match sealed carton contents.",
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "PACK_MISMATCH",
      message: "Expected carton item IDs do not match sealed carton contents.",
      status: 409,
    };
  }

  if (parsed.scanned_item_codes && !sameStringSet(parsed.scanned_item_codes.map((c) => c.toUpperCase()), cartonItems.map((r) => r.code.toUpperCase()))) {
    await insertHandoverScanLog(db, {
      jobId,
      batchId: batch.id,
      cartonId,
      orgId: job.org_id,
      warehouseId: job.warehouse_id,
      eventType: "handover_rejected_item_blocked",
      scannedCartonCode: safeScannedCarton,
      scannedWaybill: trackingNorm,
      resultCode: "PACK_MISMATCH",
      note: "Scanned item codes do not match sealed carton contents.",
      actorId: actor.id,
    });
    return {
      ok: false,
      code: "PACK_MISMATCH",
      message: "Scanned item codes do not match sealed carton contents.",
      status: 409,
    };
  }

  for (const it of cartonItems) {
    const deadlineRaw = it.return_info?.deadline;
    const deadlineExpired = typeof deadlineRaw === "string" && new Date(deadlineRaw) <= new Date();
    if (
      it.released_at !== null ||
      it.disposition_state !== "requested" ||
      !["received", "stored"].includes(it.custody_state) ||
      deadlineExpired
    ) {
      await insertHandoverScanLog(db, {
        jobId,
        batchId: batch.id,
        cartonId,
        orgId: job.org_id,
        warehouseId: job.warehouse_id,
        eventType: "handover_rejected_item_blocked",
        scannedCartonCode: safeScannedCarton,
        scannedWaybill: trackingNorm,
        resultCode: "ITEM_NOT_HANDOVER_READY",
        note: `Item '${it.code}' not handover-ready (custody=${it.custody_state}, disp=${it.disposition_state}, expired=${deadlineExpired}).`,
        actorId: actor.id,
      });
      return {
        ok: false,
        code: "ITEM_NOT_HANDOVER_READY",
        message: `Carton item '${it.code}' cannot be handed over (custody=${it.custody_state}, expired=${deadlineExpired}).`,
        status: 409,
      };
    }
  }

  if(pickup){
    await requireSignatureProof(db,actor,sessionHash,cartonId,pickup.id,parsed.evidence_ids,handedDate);
    const live=await syncOutboundJobRelease(db,{job_id:jobId,org_id:job.org_id},actor);
    guard(live.eligible,"OUTBOUND_RELEASE_BLOCKED","Pickup release checks changed.",409);
  }
  // Create shipment row and atomically transition ONLY this carton's items!
  const evidenceIds = await validateAndBindMediaAssets(
    db,
    job.org_id,
    parsed.evidence_ids,
    pickup ? ["dispatch"] : ["dispatch", "label_photo"],undefined,pickup ? actor.id : undefined,
  );
  const sealMediaIds = carton.seal_photo_media_ids ?? [];
  const allPackedMedia = [...new Set([...sealMediaIds, ...evidenceIds])];

  const shipment = await one<{ id: string; revision: number }>(
    db,
    `INSERT INTO shipments (
       batch_id, weight_g, state, packed_media_ids, handed_by, shipped_at, carrier_code, tracking_norm, pickup_pass_id
     ) VALUES ($1, $2, 'shipped', $3::uuid[], $4, $5::timestamptz, $6, $7, $8)
     RETURNING id, revision`,
    [batch.id, carton.actual_weight_g, allPackedMedia, actor.id, handedIso, carrierCode, trackingNorm, pickup?.id??null],
  );
  await validateAndBindMediaAssets(db, job.org_id, allPackedMedia, ["dispatch", "label_photo", "attachment"], shipment.id);

  const stoppedClockIds: string[] = [];
  for (const it of cartonItems) {
    await db.query(`INSERT INTO shipment_items (shipment_id, batch_id, item_id) VALUES ($1, $2, $3)`, [
      shipment.id,
      batch.id,
      it.item_id,
    ]);
    await db.query(
      `UPDATE warehouse_items
       SET custody_state = 'outbound',
           location_id = NULL,
           storage_until = NULL,
           revision = revision + 1
       WHERE id = $1`,
      [it.item_id],
    );
    await db.query(`UPDATE disposition_requests SET state = 'completed', revision = revision + 1 WHERE id = $1`, [
      it.disposition_id,
    ]);
    await db.query(`UPDATE dispatch_batch_items SET released_at = $3::timestamptz WHERE batch_id = $1 AND item_id = $2`, [
      batch.id,
      it.item_id,
      handedIso,
    ]);
    await db.query(`INSERT INTO storage_events (item_id, action, operator_id) VALUES ($1, 'handover', $2)`, [
      it.item_id,
      actor.id,
    ]);

    const clockId = await stopHandedClock(db,actor,job.org_id,it.item_id,handedIso,carton.carton_no);
    if (clockId) stoppedClockIds.push(clockId);
  }

  const remainingUnreleased = await one<{ cnt: number }>(
    db,
    `SELECT count(*)::int AS cnt FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`,
    [batch.id],
  );
  const allBatchItemsHandedOver = remainingUnreleased.cnt === 0;
  if (allBatchItemsHandedOver) {
    await db.query(`UPDATE dispatch_batches SET state = 'completed', revision = revision + 1 WHERE id = $1`, [batch.id]);
  } else if (batch.state === "quoted") {
    await db.query(
      `UPDATE dispatch_batches SET state = 'paid', revision = revision + 1 WHERE id = $1 AND state = 'quoted'`,
      [batch.id],
    );
  }

  const direction =
    batch.action === "return_to_seller"
      ? "outbound_return"
      : batch.action === "to_forwarder"
        ? "outbound_forward"
        : "outbound_domestic";
  const destPhone = typeof batch.destination_snapshot?.phone === "string" ? batch.destination_snapshot.phone : undefined;
  const phoneCipher = onSite ? null : await shippingLabelCipherIfNeeded(db, carrierCode!, parsed.phone ?? destPhone);

  const tracker = onSite ? null : await one<{ id: string }>(
    db,
    `INSERT INTO tracking_records (
       org_id, direction, shipment_id, batch_id, carrier_code, tracking_norm,
       generation, source_phone_ciphertext, transport_state, sync_state, next_query_at
     ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,'unknown','pending',now())
     RETURNING id`,
    [job.org_id, direction, shipment.id, batch.id, carrierCode, trackingNorm, phoneCipher],
  );

  const externalOrderRef = parsed.external_order_ref ?? existingDispatch?.external_order_ref ?? null;
  const costVoucherIds = parsed.cost_voucher_media_ids?.length
    ? await validateAndBindMediaAssets(db, job.org_id, parsed.cost_voucher_media_ids, ["label_photo", "dispatch", "attachment"], shipment.id, actor.id)
    : existingDispatch?.cost_voucher_media_ids ?? [];
  let costLedgerEntryId = existingDispatch?.cost_ledger_entry_id ?? null;
  if (parsed.actual_shipping_cost_cny_cents !== undefined && parsed.actual_shipping_cost_cny_cents > 0 && !costLedgerEntryId) {
    costLedgerEntryId = await insertCarrierFreightCostEntry(db, actor, {
      orgId: job.org_id,
      batchId: batch.id,
      externalChannel: channel,
      externalRef: externalOrderRef ?? trackingNorm!,
      costCnyCents: parsed.actual_shipping_cost_cny_cents,
      voucherNote: parsed.voucher_note ?? `Handover freight cost for carton ${carton.carton_no} (${trackingNorm})`,
    });
  }

  const dispatchRow = await one<Record<string, unknown>>(
    db,
    `INSERT INTO outbound_carton_dispatches (
       job_id, batch_id, carton_id, org_id, warehouse_id, dispatch_state,
       external_channel, external_order_ref, carrier_code, tracking_norm,
       handover_evidence_media_ids, actual_shipping_cost_cny_cents, cost_ledger_entry_id, cost_voucher_media_ids,
       shipment_id, outbound_tracker_id, booked_at, booked_by, waybill_registered_at, waybill_registered_by,
       handed_over_at, handed_over_by, pickup_pass_id
     ) VALUES (
       $1,$2,$3,$4,$5,'handed_over',
       $6,$7,$8,$9,
       $10::uuid[],$11,$12,$13::uuid[],
       $14,$15,CASE WHEN $18::uuid IS NULL THEN $16::timestamptz END,CASE WHEN $18::uuid IS NULL THEN $17::uuid END,
       CASE WHEN $9::text IS NOT NULL THEN $16::timestamptz END,CASE WHEN $9::text IS NOT NULL THEN $17::uuid END,
       $16::timestamptz,$17,$18
     )
     ON CONFLICT (carton_id) DO UPDATE SET
       dispatch_state = 'handed_over',
       external_channel = EXCLUDED.external_channel,
       external_order_ref = COALESCE(EXCLUDED.external_order_ref, outbound_carton_dispatches.external_order_ref),
       carrier_code = EXCLUDED.carrier_code,
       tracking_norm = EXCLUDED.tracking_norm,
       handover_evidence_media_ids = EXCLUDED.handover_evidence_media_ids,
       actual_shipping_cost_cny_cents = COALESCE(outbound_carton_dispatches.actual_shipping_cost_cny_cents, EXCLUDED.actual_shipping_cost_cny_cents),
       cost_ledger_entry_id = COALESCE(outbound_carton_dispatches.cost_ledger_entry_id, EXCLUDED.cost_ledger_entry_id),
       cost_voucher_media_ids = CASE
         WHEN cardinality(EXCLUDED.cost_voucher_media_ids) > 0 THEN EXCLUDED.cost_voucher_media_ids
         ELSE outbound_carton_dispatches.cost_voucher_media_ids
       END,
       shipment_id = EXCLUDED.shipment_id,
       outbound_tracker_id = EXCLUDED.outbound_tracker_id,
       pickup_pass_id = EXCLUDED.pickup_pass_id,
       handed_over_at = EXCLUDED.handed_over_at,
       handed_over_by = EXCLUDED.handed_over_by,
       revision = outbound_carton_dispatches.revision + 1,
       updated_at = now()
     RETURNING *`,
    [
      jobId,
      batch.id,
      cartonId,
      job.org_id,
      job.warehouse_id,
      channel,
      externalOrderRef,
      carrierCode,
      trackingNorm,
      evidenceIds,
      parsed.actual_shipping_cost_cny_cents ?? existingDispatch?.actual_shipping_cost_cny_cents ?? null,
      costLedgerEntryId,
      costVoucherIds,
      shipment.id,
      tracker?.id??null,
      handedIso,
      actor.id,
      pickup?.id??null,
    ],
  );
  if(pickup) {
    await db.query(`INSERT INTO outbound_pickup_handoffs
      (pass_id,shipment_id,carton_id,handed_by,handed_at,counted_items,identity_checked,signature_confirmed,evidence_ids)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [pickup.id,shipment.id,cartonId,actor.id,handedIso,parsed.counted_items,parsed.identity_checked,
        parsed.signature_confirmed,evidenceIds]);
  }

  await insertHandoverScanLog(db, {
    jobId,
    batchId: batch.id,
    cartonId,
    orgId: job.org_id,
    warehouseId: job.warehouse_id,
    eventType: "handover_scan_ok",
    scannedCartonCode: safeScannedCarton,
    scannedWaybill: trackingNorm,
    resultCode: "HANDED_OVER",
    note: pickup ? "Signed pickup verified." : parsed.operation_note ?? `Carton ${carton.carton_no} physically handed over (${cartonItems.length} item(s)).`,
    actorId: actor.id,
  });

  await audit(db, actor, "handover", "shipments", shipment.id, {
    job_id: jobId,
    carton_id: cartonId,
    carton_no: carton.carton_no,
    tracking_id: tracker?.id??null,
    carrier_code: carrierCode,
    tracking_norm: trackingNorm,
    item_count: cartonItems.length,
    stopped_clock_ids: stoppedClockIds,
    batch_completed: allBatchItemsHandedOver,
    ...(pickup ? {pickup_pass_id:pickup.id,appointment_id:pickup.appointment_id,channel:job.exit_channel,
      identity_checked:true,signature_confirmed:true,evidence_ids:evidenceIds} : {}),
  });
  if(allBatchItemsHandedOver && job.pre_report_exit_reason)await completeBoundExit(db,actor,batch.id);
  const { noteSecondaryRefundHandover } = await import("./unified-receivables");
  await noteSecondaryRefundHandover(db, actor, job.org_id, shipment.id);
  await event(db, "shipment.handed_over", {
    shipment_id: shipment.id,
    tracking_id: tracker?.id??null,
    job_id: jobId,
    carton_id: cartonId,
    batch_completed: allBatchItemsHandedOver,
    job_code: job.job_code,
    carton_no: carton.carton_no,
    carrier_code: carrierCode,
    tracking_no: trackingNorm,
    item_count: cartonItems.length,
    ...(onSite ? {authorized_collection:true} : {}),
    partial_handover: !allBatchItemsHandedOver,
  });

  // Only the transactional outbox delivers notifications (including recipient locale and retry deduplication).
  const canCost = await resolveCanReadCost(db, actor);
  return {
    ok: true,
    data: {
      shipment_id: shipment.id,
      tracking_id: tracker?.id??null,
      carrier_code: carrierCode,
      tracking_no: trackingNorm,
      direction:onSite ? "authorized_pickup" : direction,
      carton_id: cartonId,
      carton_no: carton.carton_no,
      handed_over_item_ids: cartonItems.map((it) => it.item_id),
      stopped_clock_ids: stoppedClockIds,
      remaining_unreleased_count: remainingUnreleased.cnt,
      batch_state: allBatchItemsHandedOver ? "completed" : "paid",
      ...(onSite ? {authorized_collection:true} : {}),
    partial_handover: !allBatchItemsHandedOver,
      dispatch: sanitizeDispatchForRole(dispatchRow, canCost),
    },
  };
}

export async function handoverCartonByScan(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  const res = await executeHandoverCartonByScan(db, actor, jobId, cartonId, rawInput);
  if (!res.ok) {
    throw new Problem(res.code, res.message, res.status);
  }
  return res.data;
}

// Success, custody, and the reusable desk receipt must commit together.
// Known scan failures still commit the rejection log, never a success receipt.
export async function handoverCartonByScanWithReceipt(
  actor:Actor,jobId:string,cartonId:string,input:unknown,receipt:{
    scope:string;key:string;sessionHash:string;requestBody?:unknown;
    afterLock?:(db:DB,current:Actor)=>Promise<void>;
  },
) {
  guard(actor.kind==="staff","FORBIDDEN","Staff session required.",403);
  const result=await transaction(async (db):Promise<HandoverOutcome>=>{
    const {scope,key,sessionHash}=receipt;
    await requireStaffPermission(db,actor,"logistics.handover");
    await lock(db,scope+":"+key);
    const initial=await one<{org_id:string}>(db,"SELECT org_id FROM outbound_pick_pack_jobs WHERE id=$1",[jobId]);
    await lock(db,"org:"+initial.org_id);
    const current=await requireLiveStaffSession(db,actor.id,sessionHash);
    await receipt.afterLock?.(db,current);
    await requireStaffPermission(db,current,"logistics.handover");
    const job=await one<{warehouse_id:string}>(db,`SELECT j.warehouse_id FROM outbound_pick_pack_jobs j
      JOIN outbound_pick_pack_cartons c ON c.job_id=j.id WHERE j.id=$1 AND c.id=$2 AND j.org_id=$3`,
      [jobId,cartonId,initial.org_id]);
    await assertWarehouseAccess(db,current,job.warehouse_id);
    const hashValue=hash(JSON.stringify(receipt.requestBody ?? input));
    const {rows:[prior]}=await db.query<{request_hash:string;response:Record<string,unknown>}>(`
      SELECT request_hash,response FROM idempotency_keys WHERE scope=$1 AND key=$2`,[scope,key]);
    if(prior) {
      guard(prior.request_hash===hashValue,"IDEMPOTENCY_CONFLICT","This key was used for a different request.");
      const dispatch=prior.response.dispatch as Record<string,unknown>|undefined;
      const response=dispatch
        ? {...prior.response,dispatch:sanitizeDispatchForRole(dispatch,await resolveCanReadCost(db,current))}
        : prior.response;
      return {ok:true,data:response};
    }
    const outcome=await executeHandoverCartonByScan(db,current,jobId,cartonId,input,sessionHash);
    if(outcome.ok) {
      await db.query("INSERT INTO idempotency_keys(scope,key,request_hash,response) VALUES($1,$2,$3,$4)",
        [scope,key,hashValue,JSON.stringify(outcome.data)]);
    }
    return outcome;
  });
  if(!result.ok)throw new Problem(result.code,result.message,result.status);
  return result.data;
}

export async function handoverCartonByScanIsolated(
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  const res = await transaction((db) => executeHandoverCartonByScan(db, actor, jobId, cartonId, rawInput));
  if (!res.ok) {
    throw new Problem(res.code, res.message, res.status);
  }
  return res.data;
}

export async function recordCartonActualShippingCost(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  const perms = await computeEffectiveStaffPermissions(db, actor);
  const permSet = new Set(perms.permissions);
  if (!permSet.has("logistics.dispatch") && !permSet.has("logistics.handover") && !permSet.has("finance.read_receivables")) {
    throw new Problem("FORBIDDEN", "Staff permission 'logistics.dispatch' or 'finance.read_receivables' is required.", 403);
  }
  const parsed = recordCartonCostSchema.parse(rawInput ?? {});

  const pre = (
    await db.query<{ org_id: string; warehouse_id: string; dispatch_batch_id: string; exit_channel:string }>(
      `SELECT org_id, warehouse_id, dispatch_batch_id, exit_channel FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(pre, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, pre.warehouse_id);
  await lock(db, `org:${pre.org_id}`);

  const carton = (
    await db.query<{ id: string; carton_no: string; status: string }>(
      `SELECT id, carton_no, status FROM outbound_pick_pack_cartons WHERE id = $1 AND job_id = $2 FOR UPDATE`,
      [cartonId, jobId],
    )
  ).rows[0];
  guard(carton, "NOT_FOUND", `Carton '${cartonId}' not found on job '${jobId}'.`, 404);
  guard(!isPickup(pre.exit_channel) && parsed.external_channel!=="authorized_pickup",
    "PICKUP_AUTHORIZATION_REQUIRED","No platform freight applies to customer-arranged pickup.",409);
  guard(carton.status === "sealed", "PACKING_INCOMPLETE", "Carton must be sealed before recording shipping cost.", 409);

  const voucherMediaIds = parsed.cost_voucher_media_ids?.length
    ? await validateAndBindMediaAssets(db, pre.org_id, parsed.cost_voucher_media_ids, ["label_photo", "dispatch", "attachment"], null, actor.id)
    : [];

  const existing = (
    await db.query<{ id: string; tracking_norm: string | null; cost_ledger_entry_id: string | null; external_channel:string }>(
      `SELECT id, tracking_norm, cost_ledger_entry_id, external_channel
       FROM outbound_carton_dispatches
       WHERE carton_id = $1 FOR UPDATE`,
      [cartonId],
    )
  ).rows[0];
  guard(existing?.external_channel!=="authorized_pickup","PICKUP_AUTHORIZATION_REQUIRED",
    "Review the carton’s recorded channel before recording a carrier cost.",409);
  guard(
    !existing?.cost_ledger_entry_id,
    "DUPLICATE_EXTERNAL_REF",
    "Actual shipping cost ledger entry is already recorded for this carton; use controlled finance adjustment for corrections.",
    409,
  );

  const ledgerId = await insertCarrierFreightCostEntry(db, actor, {
    orgId: pre.org_id,
    batchId: pre.dispatch_batch_id,
    externalChannel: parsed.external_channel,
    externalRef: parsed.external_ref ?? existing?.tracking_norm ?? `${carton.carton_no}:${Date.now()}`,
    costCnyCents: parsed.actual_shipping_cost_cny_cents,
    voucherNote: parsed.voucher_note,
  });

  const saved = await one<Record<string, unknown>>(
    db,
    `INSERT INTO outbound_carton_dispatches (
       job_id, batch_id, carton_id, org_id, warehouse_id, dispatch_state,
       external_channel, actual_shipping_cost_cny_cents, cost_ledger_entry_id, cost_voucher_media_ids
     ) VALUES ($1,$2,$3,$4,$5,'ready_to_book',$6,$7,$8,$9::uuid[])
     ON CONFLICT (carton_id) DO UPDATE SET
       actual_shipping_cost_cny_cents = EXCLUDED.actual_shipping_cost_cny_cents,
       cost_ledger_entry_id = EXCLUDED.cost_ledger_entry_id,
       cost_voucher_media_ids = CASE
         WHEN cardinality(EXCLUDED.cost_voucher_media_ids) > 0 THEN EXCLUDED.cost_voucher_media_ids
         ELSE outbound_carton_dispatches.cost_voucher_media_ids
       END,
       revision = outbound_carton_dispatches.revision + 1,
       updated_at = now()
     RETURNING *`,
    [
      jobId,
      pre.dispatch_batch_id,
      cartonId,
      pre.org_id,
      pre.warehouse_id,
      parsed.external_channel,
      parsed.actual_shipping_cost_cny_cents,
      ledgerId,
      voucherMediaIds,
    ],
  );

  const canCost = await resolveCanReadCost(db, actor);
  return {
    cost_ledger_entry_id: ledgerId,
    currency: "CNY",
    dispatch: sanitizeDispatchForRole(saved, canCost),
  };
}

export async function correctOutboundShipmentWaybill(
  db: DB,
  actor: Actor,
  shipmentId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "logistics.tracking_correct");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const parsed = correctShipmentWaybillSchema.parse(rawInput ?? {});

  const meta = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_id: string | null;
      job_id: string | null;
      carton_id: string | null;
      batch_id: string;
    }>(
      `SELECT tr.id, tr.org_id, d.warehouse_id, d.job_id, d.carton_id, tr.batch_id
       FROM tracking_records tr
       LEFT JOIN outbound_carton_dispatches d ON d.shipment_id = tr.shipment_id
       WHERE tr.shipment_id = $1 AND tr.closed_at IS NULL AND tr.direction <> 'carrier_return'
       ORDER BY tr.generation DESC
       LIMIT 1`,
      [shipmentId],
    )
  ).rows[0];
  guard(meta, "NOT_FOUND", `No active outbound tracking record found for shipment '${shipmentId}'.`, 404);
  if (meta.warehouse_id) {
    await assertWarehouseAccess(db, actor, meta.warehouse_id);
  }
  await lock(db, `org:${meta.org_id}`);

  const corrected = await correctStaffTracking(
    db,
    actor,
    meta.id,
    {
      revision: parsed.revision,
      carrier_code: parsed.carrier_code,
      tracking_no: parsed.tracking_no,
      reason: parsed.reason,
      evidence_ids: parsed.evidence_ids,
      phone: parsed.phone,
    },
    sessionHash,
  );

  return {
    shipment_id: shipmentId,
    ...corrected,
  };
}

export async function receiveRejectedShipmentReturn(
  db: DB,
  actor: Actor,
  shipmentId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.handover");
  const parsed = receiveShipmentReturnSchema.parse(rawInput ?? {});
  if (parsed.responsibility === "customer") await requireStaffPermission(db, actor, "storage.clock_manage");
  guard(
    (!parsed.return_carrier_code && !parsed.return_tracking_no) ||
      (Boolean(parsed.return_carrier_code) && Boolean(parsed.return_tracking_no)),
    "INVALID_REQUEST",
    "return_carrier_code and return_tracking_no must be supplied together.",
    422,
  );

  const shMeta = (
    await db.query<{
      batch_id: string;
      org_id: string;
      warehouse_id: string | null;
      job_id: string | null;
      carton_id: string | null;
      tracking_norm: string | null;
    }>(
      `SELECT s.batch_id, b.org_id,
              COALESCE(d.warehouse_id, j.warehouse_id, (
                SELECT p.warehouse_id FROM shipment_items si JOIN warehouse_items w ON w.id = si.item_id
                JOIN packages p ON p.id = w.package_id WHERE si.shipment_id = s.id LIMIT 1
              )) AS warehouse_id,
              COALESCE(d.job_id, j.id) AS job_id,
              d.carton_id,
              s.tracking_norm
       FROM shipments s
       JOIN dispatch_batches b ON b.id = s.batch_id
       LEFT JOIN outbound_carton_dispatches d ON d.shipment_id = s.id
       LEFT JOIN outbound_pick_pack_jobs j ON j.dispatch_batch_id = b.id AND j.status NOT IN ('cancelled', 'superseded')
       WHERE s.id = $1`,
      [shipmentId],
    )
  ).rows[0];
  guard(shMeta, "NOT_FOUND", `Shipment '${shipmentId}' not found.`, 404);
  if (shMeta.warehouse_id) {
    await assertWarehouseAccess(db, actor, shMeta.warehouse_id);
  }
  await lock(db, `org:${shMeta.org_id}`);
  await lockKey(db, `batch:${shMeta.batch_id}`);

  const sh = await one<{
    id: string;
    batch_id: string;
    state: string;
    revision: number;
    tracking_norm: string | null;
    carrier_code: string | null;
  }>(db, `SELECT id, batch_id, state, revision, tracking_norm, carrier_code FROM shipments WHERE id = $1 FOR UPDATE`, [
    shipmentId,
  ]);
  guard(
    ["shipped", "delivered", "returned"].includes(sh.state),
    "SHIPMENT_UNAVAILABLE",
    "Only handed-over shipments can be received back into warehouse custody.",
    409,
  );

  const members = (
    await db.query<{
      item_id: string;
      custody_state: string;
      order_id: string | null;
      order_line_id: string | null;
      returned_at: Date | null;
    }>(
      `SELECT si.item_id, w.custody_state, ol.order_id, l.order_line_id, r.received_at AS returned_at
       FROM shipment_items si
       JOIN warehouse_items w ON w.id = si.item_id
       LEFT JOIN order_line_item_links l ON l.item_id = w.id AND l.unlinked_at IS NULL
       LEFT JOIN order_lines ol ON ol.id = l.order_line_id
       LEFT JOIN shipment_return_items r ON r.shipment_id = si.shipment_id AND r.item_id = si.item_id
       WHERE si.shipment_id = $1
       ORDER BY si.item_id ASC
       FOR UPDATE OF w`,
      [shipmentId],
    )
  ).rows;
  guard(
    parsed.item_ids.every((id) => members.some((m) => m.item_id === id)),
    "PACK_MISMATCH",
    "Only items belonging to this shipment can be received back.",
    409,
  );

  const fresh = members.filter((m) => parsed.item_ids.includes(m.item_id) && !m.returned_at);
  const allReturnedIds = members.filter((m) => Boolean(m.returned_at) || fresh.some((f) => f.item_id === m.item_id)).map((m) => m.item_id);
  const complete = allReturnedIds.length === members.length;

  if (fresh.length === 0) {
    const existingReceipt = (
      await db.query<{ id: string; return_tracker_id: string | null; return_tracking_norm: string | null; reintake_clock_ids: string[] }>(
        `SELECT id, return_tracker_id, return_tracking_norm, reintake_clock_ids
         FROM outbound_shipment_return_receipts
         WHERE shipment_id = $1 AND returned_item_ids && $2::uuid[]
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [shipmentId, parsed.item_ids],
      )
    ).rows[0];
    return {
      shipment_id: shipmentId,
      revision: sh.revision,
      idempotent_replay: true,
      received_item_ids: allReturnedIds,
      return_status: complete ? "complete" : "partial",
      return_tracker_id: existingReceipt?.return_tracker_id ?? null,
      return_tracking_no: existingReceipt?.return_tracking_norm ?? null,
      receipt_id: existingReceipt?.id ?? null,
      reintake_clock_ids: existingReceipt?.reintake_clock_ids ?? [],
    };
  }

  // Check actual intakes only; a replay must return the original immutable fact.
  // PostgreSQL compares instants, including offsets and sub-millisecond handovers.
  const receiptTime = await one<{ received_at: string; handed_at: string; is_valid: boolean }>(db,
    `WITH times AS MATERIALIZED (
       SELECT clock_timestamp() AS recorded_at, GREATEST(s.shipped_at, d.handed_over_at) AS handed_at
       FROM shipments s LEFT JOIN outbound_carton_dispatches d ON d.shipment_id = s.id WHERE s.id = $1
     )
     SELECT COALESCE($2::timestamptz, recorded_at)::text AS received_at, handed_at::text,
            COALESCE($2::timestamptz, recorded_at) BETWEEN handed_at AND recorded_at AS is_valid FROM times`,
    [shipmentId, parsed.received_at ?? null]);
  guard(receiptTime.is_valid, "RETURN_RECEIPT_TIME_INVALID",
    "The return receipt time must be between physical handover and the current time.", 422);
  const receivedAtIso = receiptTime.received_at;
  const targetLoc = (
    await db.query<{ id: string; warehouse_id: string | null; frozen: boolean }>(
      `SELECT id, warehouse_id, frozen FROM storage_locations WHERE id = $1 FOR UPDATE`,
      [parsed.location_id],
    )
  ).rows[0];
  guard(targetLoc, "NOT_FOUND", `Storage location '${parsed.location_id}' not found.`, 404);
  await assertWarehouseAccess(db, actor, targetLoc.warehouse_id);
  guard(!targetLoc.frozen, "LOCATION_INACTIVE", "The return location is frozen.", 409);
  guard(targetLoc.warehouse_id || (!shMeta.job_id && parsed.responsibility === "pending_review"),
    "LOCATION_WAREHOUSE_MISMATCH", "A warehouse is required before confirming return responsibility.", 409);
  if (shMeta.warehouse_id) {
    guard(
      targetLoc.warehouse_id === shMeta.warehouse_id,
      "LOCATION_WAREHOUSE_MISMATCH",
      `Return putaway location must belong to shipment warehouse '${shMeta.warehouse_id}'.`,
      409,
    );
  }

  revision(sh.revision, parsed.revision);
  guard(
    fresh.every((m) => m.custody_state === "outbound"),
    "ITEM_UNAVAILABLE",
    "Returned item no longer has expected 'outbound' custody state.",
    409,
  );

  await assertZonePurpose(db, parsed.location_id, { hasOwner: true, quarantined: false, allowReferenceZone: false });
  await requireSpace(db, parsed.location_id, fresh.length);
  const evidenceIds = await validateAndBindMediaAssets(
    db,
    shMeta.org_id,
    parsed.evidence_ids,
    ["dispatch", "label_photo", "intake_open"],
    shipmentId,
  );

  let returnCarrierCode: string | null = null;
  let returnTrackingNorm: string | null = null;
  let returnTrackerId: string | null = null;

  if (parsed.return_carrier_code && parsed.return_tracking_no) {
    returnCarrierCode = await validCarrier(db, parsed.return_carrier_code);
    returnTrackingNorm = waybill(parsed.return_tracking_no);
    guard(
      returnTrackingNorm !== sh.tracking_norm,
      "RETURN_WAYBILL_MUST_BE_INDEPENDENT",
      "Return shipment waybill must be independent of the original outbound waybill.",
      422,
    );
    await lockKey(db, `waybill:${returnTrackingNorm}`);
    const dupTracker = (
      await db.query(
        `SELECT 1 FROM tracking_records WHERE closed_at IS NULL AND carrier_code = $1 AND tracking_norm = $2
           AND NOT (shipment_id IS NOT DISTINCT FROM $3 AND direction = 'carrier_return')`,
        [returnCarrierCode, returnTrackingNorm, shipmentId],
      )
    ).rowCount;
    const dupCartonDispatch = (
      await db.query(
        `SELECT 1 FROM outbound_carton_dispatches
         WHERE dispatch_state <> 'booking_cancelled' AND carrier_code = $1 AND tracking_norm = $2`,
        [returnCarrierCode, returnTrackingNorm],
      )
    ).rowCount;
    guard(
      !dupTracker && !dupCartonDispatch,
      "TRACKING_REVIEW_REQUIRED",
      `Return tracking number '${returnTrackingNorm}' conflicts with another active record.`,
      409,
    );

    const parentOutboundTracker = (
      await db.query<{ id: string }>(
        `SELECT id FROM tracking_records
         WHERE shipment_id = $1 AND direction <> 'carrier_return'
         ORDER BY generation DESC
         LIMIT 1`,
        [shipmentId],
      )
    ).rows[0];

    const existingOpenReturn = (
      await db.query<{ id: string; carrier_code: string | null; tracking_norm: string; generation: number }>(
        `SELECT id, carrier_code, tracking_norm, generation
         FROM tracking_records
         WHERE shipment_id = $1 AND direction = 'carrier_return' AND closed_at IS NULL
         ORDER BY generation DESC
         LIMIT 1
         FOR UPDATE`,
        [shipmentId],
      )
    ).rows[0];

    if (
      existingOpenReturn &&
      existingOpenReturn.carrier_code === returnCarrierCode &&
      existingOpenReturn.tracking_norm === returnTrackingNorm
    ) {
      returnTrackerId = existingOpenReturn.id;
    } else {
      if (existingOpenReturn) {
        await db.query(
          `UPDATE tracking_records
           SET closed_at = now(), sync_state = 'superseded', revision = revision + 1
           WHERE id = $1`,
          [existingOpenReturn.id],
        );
      }
      const nextReturnGen = existingOpenReturn ? existingOpenReturn.generation + 1 : 1;
      const insertedTracker = await one<{ id: string }>(
        db,
        `INSERT INTO tracking_records (
           org_id, direction, shipment_id, batch_id, carrier_code, tracking_norm,
           generation, parent_tracker_id, supersedes_id, transport_state, sync_state, next_query_at, latest_event_at
         ) VALUES ($1,'carrier_return',$2,$3,$4,$5,$6,$7,$8,'returned','pending',now(),$9::timestamptz)
         RETURNING id`,
        [
          shMeta.org_id,
          shipmentId,
          sh.batch_id,
          returnCarrierCode,
          returnTrackingNorm,
          nextReturnGen,
          parentOutboundTracker?.id ?? null,
          existingOpenReturn?.id ?? null,
          receivedAtIso,
        ],
      );
      returnTrackerId = insertedTracker.id;
    }
  }

  const reintakeClockIds: string[] = [];

  for (const item of fresh) {
    await db.query(
      `INSERT INTO shipment_return_items (shipment_id, item_id, received_at, received_by, location_id, evidence_ids)
       VALUES ($1,$2,$3::timestamptz,$4,$5,$6::uuid[])`,
      [shipmentId, item.item_id, receivedAtIso, actor.id, parsed.location_id, evidenceIds],
    );

    // Legacy handovers did not always close their live storage clock. Seal that
    // interval at the recorded handover, never at the later return or by editing a stopped clock.
    const stale = (await db.query<{ id: string; status: string; valid: boolean }>(
      `SELECT id, status, free_started_at <= $2::timestamptz AS valid FROM storage_custody_clocks
       WHERE warehouse_item_id = $1 AND status NOT IN ('dispatched_stopped', 'cancelled_stopped') FOR UPDATE`,
      [item.item_id, receiptTime.handed_at])).rows[0];
    if (stale) {
      guard(stale.valid && !shMeta.carton_id, "STORAGE_CLOCK_INVALID_STATE", "Conflicting custody interval.", 409);
      await db.query(`UPDATE storage_billing_segments SET effective_to = GREATEST(effective_from, $2::timestamptz)
        WHERE clock_id = $1 AND effective_to IS NULL`, [stale.id, receiptTime.handed_at]);
      await db.query(`UPDATE storage_custody_clocks SET status = 'dispatched_stopped', stopped_at = $2,
        stop_reason = 'legacy_handover_verified_at_return', paused_started_at = NULL, paused_responsibility = NULL, updated_at = now()
        WHERE id = $1`, [stale.id, receiptTime.handed_at]);
      await db.query(`INSERT INTO storage_clock_events (clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
          responsibility, effective_at, actor_id, reason, metadata)
        VALUES ($1,$2,$3,'stop_dispatched',$4,'dispatched_stopped','system',$5,$6,'Verified previous handover at return',$7::jsonb)`,
        [stale.id, shMeta.org_id, item.item_id, stale.status, receiptTime.handed_at, actor.id, canonicalJson({ shipment_id: shipmentId })]);
    }
    const terms = await lockReturnStorageTerms(db, item.item_id, item.order_line_id, receivedAtIso);
    const rate = parsed.responsibility === "customer" ? approvedReturnRate(terms) : null;
    const status = rate ? "free_active" : parsed.responsibility === "platform" ? "paused_platform" : "paused_manual_quote";
    const freeUntilTs = (await one<{ until_at: string }>(db,
      `SELECT ((($1::timestamptz AT TIME ZONE $3) + make_interval(days => $2)) AT TIME ZONE $3)::text AS until_at`,
      [receivedAtIso, terms.free_days, terms.timezone])).until_at;

    await db.query(
      `UPDATE warehouse_items
       SET custody_state = 'stored',
           location_id = $2,
           storage_until = $3::timestamptz,
           revision = revision + 1
       WHERE id = $1`,
      [item.item_id, parsed.location_id, rate ? freeUntilTs : null],
    );
    await db.query(
      `INSERT INTO storage_events (item_id, to_location_id, action, operator_id)
       VALUES ($1, $2, 'receive_return', $3)`,
      [item.item_id, parsed.location_id, actor.id],
    );

    const clock = await one<{ id: string; org_id: string; warehouse_item_id: string }>(db,
      `INSERT INTO storage_custody_clocks (
         org_id, warehouse_item_id, order_id, order_line_id, clock_kind, status,
         policy_version_id, locked_policy_snapshot, policy_timezone, free_window_days,
         free_started_at, free_until_at, paused_started_at, paused_responsibility
       ) VALUES (
         $1, $2, $3, $4, 'return_reintake', $5, $6, $7::jsonb, $8, $9,
         $10::timestamptz, $11::timestamptz, $12::timestamptz, $13
       ) RETURNING id, org_id, warehouse_item_id`,
      [shMeta.org_id, item.item_id, item.order_id, item.order_line_id, status,
       terms.policy_version_id, canonicalJson({ ...terms, responsibility: parsed.responsibility }), terms.timezone, terms.free_days,
       receivedAtIso, freeUntilTs, rate ? null : receivedAtIso, parsed.responsibility === "platform" ? "platform" : null]);
    if (rate) await openReviewedReturnSegment(db, clock, rate, receivedAtIso, actor.id);
    await db.query(
      `INSERT INTO storage_clock_events (
         clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
         responsibility, effective_at, free_until_after, actor_id, reason, metadata
       ) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7::timestamptz,$8::timestamptz,$9,left($10,500),$11::jsonb)`,
      [clock.id, shMeta.org_id, item.item_id, rate ? "return_reintake_started" : "return_reintake_held", status,
       parsed.responsibility === "platform" ? "platform" : parsed.responsibility === "customer" ? "customer" : "system",
       receivedAtIso, rate ? freeUntilTs : null, actor.id, parsed.return_reason,
       canonicalJson({ shipment_id: shipmentId, responsibility: parsed.responsibility, policy_version_id: terms.policy_version_id,
         tier_code: terms.tier_code, customer_billing_eligible: Boolean(rate) })]);
    reintakeClockIds.push(clock.id);
  }

  await db.query(
    `UPDATE shipments
     SET revision = revision + 1,
         state = CASE WHEN $2 THEN 'returned' ELSE state END,
         returned_at = CASE WHEN $2 THEN (SELECT max(received_at) FROM shipment_return_items WHERE shipment_id = $1) ELSE returned_at END
     WHERE id = $1`,
    [shipmentId, complete],
  );

  if (complete && shMeta.carton_id) {
    await db.query(
      `UPDATE outbound_carton_dispatches
       SET dispatch_state = 'return_received',
           revision = revision + 1,
           updated_at = now()
       WHERE carton_id = $1`,
      [shMeta.carton_id],
    );
  }

  // Legacy parcels can predate the warehouse master entirely. Never invent a
  // warehouse for those records: shipment_return_items remains the receipt and
  // the review stays non-billable until warehouse ownership can be proven.
  const whId = shMeta.warehouse_id ?? targetLoc.warehouse_id;
  const receipt = whId ? await one<{ id: string }>(
    db,
    `INSERT INTO outbound_shipment_return_receipts (
       shipment_id, carton_id, job_id, batch_id, org_id, warehouse_id,
       return_carrier_code, return_tracking_norm, return_tracker_id,
       returned_item_ids, location_id, evidence_media_ids,
       responsibility, return_reason, reintake_clock_ids, received_at, received_by
     ) VALUES (
       $1,$2,$3,$4,$5,$6,
       $7,$8,$9,
       $10::uuid[],$11,$12::uuid[],
       $13,$14,$15::uuid[],$16::timestamptz,$17
     )
     RETURNING id`,
    [
      shipmentId,
      shMeta.carton_id,
      shMeta.job_id,
      sh.batch_id,
      shMeta.org_id,
      whId,
      returnCarrierCode,
      returnTrackingNorm,
      returnTrackerId,
      fresh.map((f) => f.item_id),
      parsed.location_id,
      evidenceIds,
      parsed.responsibility,
      parsed.return_reason,
      reintakeClockIds,
      receivedAtIso,
      actor.id,
    ],
  ) : { id: null };

  if (shMeta.job_id && whId) {
    await insertHandoverScanLog(db, {
      jobId: shMeta.job_id,
      batchId: sh.batch_id,
      cartonId: shMeta.carton_id,
      orgId: shMeta.org_id,
      warehouseId: whId,
      eventType: "return_received",
      scannedWaybill: returnTrackingNorm ?? sh.tracking_norm,
      resultCode: complete ? "RETURN_COMPLETE" : "RETURN_PARTIAL",
      note: parsed.return_reason,
      actorId: actor.id,
    });
  }

  await audit(db, actor, "receive_return", "shipments", shipmentId, {
    receipt_id: receipt.id,
    received_at: receivedAtIso,
    original_handover_at: receiptTime.handed_at,
    time_source: parsed.received_at ? "staff_recorded" : "server_clock",
    reason: parsed.return_reason,
    count: fresh.length,
    return_carrier_code: returnCarrierCode,
    return_tracking_norm: returnTrackingNorm,
    return_tracker_id: returnTrackerId,
    responsibility: parsed.responsibility,
    reintake_clock_ids: reintakeClockIds,
  });

  const linkedOrderIds = [...new Set(fresh.map((f) => f.order_id).filter((id): id is string => Boolean(id)))];
  for (const ordId of linkedOrderIds) {
    const ord = (
      await db.query<{ id: string; state: string }>(
        `SELECT id, state FROM orders WHERE id = $1`,
        [ordId],
      )
    ).rows[0];
    if (ord && ord.state === "closed") {
      await recordPostClosureEventInternal(db, {
        orderId: ord.id,
        orgId: shMeta.org_id,
        eventKind: "shipment_return_reintake",
        affectedDimensions: ["physical_custody", "shipment", "after_sales"],
        sourceEntityType: receipt.id ? "outbound_shipment_return_receipt" : "shipment_return",
        sourceEntityId: receipt.id ?? shipmentId,
        reopenedScope: "disposition_only",
        summary: `Rejected outbound shipment (${sh.tracking_norm ?? shipmentId}) returned to warehouse custody (${parsed.return_reason}).`,
        actorId: actor.id,
      });
    }
  }
  await event(db, "shipment.return_received", {
    shipment_id: shipmentId,
    receipt_id: receipt.id,
    item_ids: fresh.map((f) => f.item_id),
    return_tracker_id: returnTrackerId,
    responsibility: parsed.responsibility,
    outbound_tracking_no: sh.tracking_norm,
    return_carrier_code: returnCarrierCode,
    return_tracking_no: returnTrackingNorm,
    returned_item_count: fresh.length,
  });

  return {
    shipment_id: shipmentId,
    revision: sh.revision + 1,
    idempotent_replay: false,
    receipt_id: receipt.id,
    received_item_ids: allReturnedIds,
    return_status: complete ? "complete" : "partial",
    return_tracker_id: returnTrackerId,
    return_tracking_no: returnTrackingNorm,
    reintake_clock_ids: reintakeClockIds,
  };
}
