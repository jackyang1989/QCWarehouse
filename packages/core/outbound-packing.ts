import { acceptPickup, currentPickup, isPickup, pickupAppointment, pickupProjection } from "./pickup-authorization";
import { newQuoteValidity } from "./quote-policy";
import { domesticDefaults, itemWarehouseSql } from "./dispatch-availability";
import {requireLiveStaffSession} from "./staff-session-read";
import { createHash } from "node:crypto";
import { z } from "zod";
import { assertOrdinaryDispatch, bindExitToBatch, retireExitTicket, validBoundExit } from "./pre-report-exit";
import { activeDispatchBlockSql } from "./report-corrections";
import { pool, transaction, type DB } from "../db";
import { recordAddressUsage, resolveAddressForDispatch } from "./address-book";
import { requireCustomerActive, requireStaffMfa } from "./auth";
import {
  audit,
  guard,
  lock,
  one,
  organization,
  Problem,
  uuid,
  type Actor,
} from "./common";
import { checkCurrentAddressSelection, customerDispatchQuoteSnapshot, sameItems } from "./dispatch";
import {
  convertCnyCentsToUsdCents,
  issueFormalDispatchFreightQuote,
  stripSensitiveFreightCostFields,
} from "./freight-engine";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions, requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";
import {
  assertItemNotFrozen,
  assertItemsOutsideQuarantine,
  itemHandlingHoldSql,
  itemQuarantineSql,
} from "./storage";
import {
  createReceivableObligation,
  materializeStorageObligationsForClock,
  invalidatePaymentLinksAndRemindersForStatement,
} from "./unified-receivables";
import { assertStorageLedgerVerified, openStorageLedgers, prepareOutboundStorage, setOutboundStoragePhase, unmarkedOutboundClocks } from "./ordinary-storage";

export const EXIT_CHANNELS = [
  "to_forwarder",
  "return_to_seller",
  "to_domestic_address",
  "customer_courier_pickup",
  "forwarder_pickup",
  "customer_self_pickup",
] as const;
export type ExitChannel = (typeof EXIT_CHANNELS)[number];

export const PRE_REPORT_EXIT_REASONS = [
  "cancelled_before_inspection",
  "wrong_item_received",
  "over_received_surplus",
  "uncommissioned_item",
  "uninspectable_item",
  "scope_change_declined",
] as const;
export type PreReportExitReason = (typeof PRE_REPORT_EXIT_REASONS)[number];

type MisPickLog = {
  job_id: string;
  batch_id: string;
  org_id: string;
  item_id: string | null;
  scanned_code: string;
  note: string;
  actor_id: string;
};

export class MisPickError extends Problem {
  readonly misPickLog: MisPickLog;
  constructor(message: string, misPickLog: MisPickLog) {
    super("MIS_PICK_ITEM_MISMATCH", message, 409);
    this.misPickLog = misPickLog;
  }
}

const destinationSchema = z.object({
  recipient: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(1).max(40),
  address: z.string().trim().min(1).max(500),
  member_code: z.string().trim().max(80).optional(),
  province_id: z.string().uuid().optional(),
  prefecture_id: z.string().uuid().optional(),
  county_id: z.string().uuid().optional(),
  township_id: z.string().uuid().optional(),
});

const prepaidLabelSchema = z.object({
  verified: z.boolean().optional().default(false),
  carrier_code: z.string().trim().min(1).max(40),
  waybill_no: z.string().trim().min(3).max(80),
  seller_return_ref: z.string().trim().min(1).max(120).optional(),
  seller_address_text: z.string().trim().min(4).max(500).optional(),
  return_deadline_at: z.string().datetime({ offset: true }).optional(),
  prepaid_label_media_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
});

export const verifyPrepaidLabelSchema = z.object({
  verified: z.boolean(),
  prepaid_label_media_id: z.string().uuid().optional(),
  seller_address_text: z.string().trim().min(4).max(500).optional(),
  note: z.string().trim().min(2).max(500),
});

export const updateChannelPolicySchema = z.object({
  expected_updated_at:z.string().min(1).max(80).nullable().optional(),
  to_forwarder: z.boolean().optional(),
  return_to_seller: z.boolean().optional(),
  to_domestic_address: z.boolean().optional(),
  customer_courier_pickup: z.boolean().optional(),
  forwarder_pickup: z.boolean().optional(),
  customer_self_pickup: z.boolean().optional(),
  international_direct: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
  reason: z.string().trim().min(2).max(600),
});

export const createCartonTemplateSchema = z.object({
  warehouse_id: z.string().uuid().optional(),
  code: z.string().trim().min(2).max(48),
  name_zh: z.string().trim().min(2).max(120),
  name_en: z.string().trim().min(2).max(120),
  length_cm: z.number().positive().max(500),
  width_cm: z.number().positive().max(500),
  height_cm: z.number().positive().max(500),
  tare_weight_g: z.number().int().min(0).max(50_000),
  material_cost_cny_cents: z.number().int().min(0).max(500_000).default(0),
  material_sell_cny_cents: z.number().int().min(0).max(500_000).default(0),
  handling_sell_cny_cents: z.number().int().min(0).max(500_000).default(0),
});

export const consolidateDispatchSchema = z.object({
  org_id: z.string().uuid().optional(),
  item_ids: z.array(z.string().uuid()).min(1).max(100),
  exit_channel: z.enum(EXIT_CHANNELS),
  pickup_appointment: pickupAppointment.optional(),
  pre_report_exit_reason: z.enum(PRE_REPORT_EXIT_REASONS).optional(),
  exit_request_id:z.string().uuid().optional(),
  address_book_id: z.string().uuid().optional(),
  address_snapshot_id: z.string().uuid().optional(),
  destination: destinationSchema.optional(),
  prepaid_label_info: prepaidLabelSchema.optional(),
  customer_note: z.string().trim().max(600).optional(),
});

export const recordPickScanSchema = z.object({
  scanned_code: z.string().trim().min(1).max(128),
  expected_item_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
});

export const upsertCartonSchema = z.object({
  carton_id: z.string().uuid().optional(),
  carton_template_id: z.string().uuid().optional(),
  item_ids: z.array(z.string().uuid()).min(1).max(100),
  actual_weight_g: z.number().int().positive().max(1_000_000).optional(),
  tare_weight_g: z.number().int().min(0).max(50_000).optional(),
  length_cm: z.number().positive().max(500).optional(),
  width_cm: z.number().positive().max(500).optional(),
  height_cm: z.number().positive().max(500).optional(),
  weigh_source: z.enum(["electronic_scale", "manual_verified"]).default("manual_verified"),
  seal_photo_media_ids: z.array(z.string().uuid()).max(20).optional(),
  packing_material_cny_cents: z.number().int().min(0).max(500_000).optional(),
  packing_material_cost_cny_cents: z.number().int().min(0).max(500_000).optional(),
});

export const sealCartonSchema = z.object({
  actual_weight_g: z.number().int().positive().max(1_000_000).optional(),
  length_cm: z.number().positive().max(500).optional(),
  width_cm: z.number().positive().max(500).optional(),
  height_cm: z.number().positive().max(500).optional(),
  weigh_source: z.enum(["electronic_scale", "manual_verified"]).optional(),
  seal_photo_media_ids: z.array(z.string().uuid()).max(20).optional(),
});

export const issuePackFormalQuoteSchema = z.object({
  revision: z.number().int().positive().optional(),
  template_id: z.string().uuid().optional(),
  template_version_id: z.string().uuid().optional(),
  province_id: z.string().uuid().optional(),
  prefecture_id: z.string().uuid().optional(),
  county_id: z.string().uuid().optional(),
  township_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
});

export const reopenRepackSchema = z.object({
  reason: z.string().trim().min(2).max(600),
  new_address_book_id: z.string().uuid().optional(),
  new_address_snapshot_id: z.string().uuid().optional(),
  new_destination: destinationSchema.optional(),
  exit_request_id:z.string().uuid().optional(),
});

export const listPickPackJobsSchema = z.object({
  status: z.string().trim().max(40).optional(),
  warehouse_id: z.string().uuid().optional(),
  reference: z.string().trim().min(1).max(100).optional(),
});

function mapExitChannelToLegacyAction(
  exitChannel: ExitChannel,
): "to_forwarder" | "return_to_seller" | "to_domestic_address" {
  if (exitChannel === "to_forwarder" || exitChannel === "forwarder_pickup") return "to_forwarder";
  if (exitChannel === "return_to_seller") return "return_to_seller";
  return "to_domestic_address";
}

function defaultChannelPolicy(warehouseId: string) {
  return {
    warehouse_id: warehouseId,
    ...domesticDefaults,
    customer_courier_pickup: false,
    forwarder_pickup: false,
    customer_self_pickup: false,
    international_direct: false,
    note: null as string | null,
    updated_by: null as string | null,
    updated_at: null as string | null,
  };
}

async function readWarehouseChannelPolicyInternal(db: DB, warehouseId: string, forNewDispatch=false) {
  const wh = (
    await db.query<{ id: string; status:string; allow_dispatch:boolean }>(
      `SELECT id,status,allow_dispatch FROM warehouses WHERE id = $1`, [warehouseId])
  ).rows[0];
  guard(wh, "NOT_FOUND", `Warehouse '${warehouseId}' not found.`, 404);
  if(forNewDispatch)guard(wh.status==="active"&&wh.allow_dispatch,
    "DISPATCH_CHANNEL_DISABLED","New dispatch is unavailable at this warehouse.",409);
  const row = (
    await db.query<Record<string, unknown>>(
      `SELECT warehouse_id, to_forwarder, return_to_seller, to_domestic_address,
              customer_courier_pickup, forwarder_pickup, customer_self_pickup,
              international_direct, note, updated_by, updated_at::text
       FROM warehouse_dispatch_channel_policies
       WHERE warehouse_id = $1`,
      [warehouseId],
    )
  ).rows[0];
  return row ?? defaultChannelPolicy(warehouseId);
}

export async function getWarehouseDispatchChannelPolicy(db: DB, actor: Actor, warehouseId: string) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  await assertWarehouseAccess(db, actor, warehouseId);
  return readWarehouseChannelPolicyInternal(db, warehouseId);
}

export async function updateWarehouseDispatchChannelPolicy(
  db: DB,
  actor: Actor,
  sessionHash: string,
  warehouseId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.quote");
  await assertWarehouseAccess(db, actor, warehouseId);
  // A policy row might not exist yet. Serialize on the warehouse itself,
  // then re-read administrator authority and all omitted switch values.
  await one(db,"SELECT id FROM warehouses WHERE id=$1 FOR UPDATE",[warehouseId]);
  actor=await requireLiveStaffSession(db,actor.id,sessionHash);
  await requireStaffPermission(db,actor,"logistics.quote");
  await requireStaffMfa(db, actor, sessionHash, 15,"statement");
  await assertWarehouseAccess(db, actor, warehouseId);
  const input = updateChannelPolicySchema.parse(rawInput ?? {});

  if (input.international_direct === true) {
    throw new Problem(
      "DISPATCH_CHANNEL_DISABLED",
      "International direct dispatch is disabled in R1 and cannot be enabled.",
      409,
    );
  }

  const prev = await readWarehouseChannelPolicyInternal(db, warehouseId);
  guard(input.expected_updated_at===undefined || input.expected_updated_at===prev.updated_at,
    "VERSION_CONFLICT","The dispatch policy changed. Reload the current settings.",409);
  const next = {
    to_forwarder: input.to_forwarder ?? Boolean(prev.to_forwarder),
    return_to_seller: input.return_to_seller ?? Boolean(prev.return_to_seller),
    to_domestic_address: input.to_domestic_address ?? Boolean(prev.to_domestic_address),
    customer_courier_pickup: input.customer_courier_pickup ?? Boolean(prev.customer_courier_pickup),
    forwarder_pickup: input.forwarder_pickup ?? Boolean(prev.forwarder_pickup),
    customer_self_pickup: input.customer_self_pickup ?? Boolean(prev.customer_self_pickup),
    international_direct: false,
    note: input.note ?? (prev.note as string | null) ?? null,
  };

  const saved = (
    await db.query<Record<string, unknown>>(
      `INSERT INTO warehouse_dispatch_channel_policies (
         warehouse_id, to_forwarder, return_to_seller, to_domestic_address,
         customer_courier_pickup, forwarder_pickup, customer_self_pickup,
         international_direct, note, updated_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,false,$8,$9)
       ON CONFLICT (warehouse_id) DO UPDATE SET
         to_forwarder = EXCLUDED.to_forwarder,
         return_to_seller = EXCLUDED.return_to_seller,
         to_domestic_address = EXCLUDED.to_domestic_address,
         customer_courier_pickup = EXCLUDED.customer_courier_pickup,
         forwarder_pickup = EXCLUDED.forwarder_pickup,
         customer_self_pickup = EXCLUDED.customer_self_pickup,
         note = EXCLUDED.note,
         updated_by = EXCLUDED.updated_by,
         updated_at = clock_timestamp()
       RETURNING *`,
      [
        warehouseId,
        next.to_forwarder,
        next.return_to_seller,
        next.to_domestic_address,
        next.customer_courier_pickup,
        next.forwarder_pickup,
        next.customer_self_pickup,
        next.note,
        actor.id,
      ],
    )
  ).rows[0]!;

  await db.query(
    `INSERT INTO warehouse_dispatch_channel_audits (
       warehouse_id, previous_policy, new_policy, reason, changed_by
     ) VALUES ($1,$2::jsonb,$3::jsonb,$4,$5)`,
    [warehouseId, canonicalJson(prev), canonicalJson(next), input.reason, actor.id],
  );

  await audit(db, actor, "update_warehouse_dispatch_channels", "warehouse", warehouseId, {
    reason: input.reason,
    new_policy: next,
  });

  return saved;
}

export async function listCartonTemplates(db: DB, actor: Actor, warehouseId?: string | null) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  if (warehouseId) {
    await assertWarehouseAccess(db, actor, warehouseId);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const includeCost = await resolveCanReadCost(db, actor);
  const rows = (
    await db.query<Record<string, unknown>>(
      `SELECT id, warehouse_id, code, name_zh, name_en, length_cm::float8, width_cm::float8,
              height_cm::float8, tare_weight_g, material_cost_cny_cents,
              material_sell_cny_cents, handling_sell_cny_cents, active, created_at::text
       FROM packing_carton_templates
       WHERE active = true
         AND ($1::uuid IS NULL OR warehouse_id IS NULL OR warehouse_id = $1)
       ORDER BY code ASC`,
      [warehouseId ?? null],
    )
  ).rows.map((r) => sanitizeCostRow(r, includeCost));
  return {
    items:
      scoped === null
        ? rows
        : rows.filter((r) => !r.warehouse_id || scoped.includes(String(r.warehouse_id))),
  };
}

export async function createCartonTemplate(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = createCartonTemplateSchema.parse(rawInput ?? {});
  if (input.warehouse_id) {
    await assertWarehouseAccess(db, actor, input.warehouse_id);
  }
  const row = (
    await db.query<Record<string, unknown>>(
      `INSERT INTO packing_carton_templates (
         warehouse_id, code, name_zh, name_en, length_cm, width_cm, height_cm,
         tare_weight_g, material_cost_cny_cents, material_sell_cny_cents, handling_sell_cny_cents,
         created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [
        input.warehouse_id ?? null,
        input.code,
        input.name_zh,
        input.name_en,
        input.length_cm,
        input.width_cm,
        input.height_cm,
        input.tare_weight_g,
        input.material_cost_cny_cents,
        input.material_sell_cny_cents,
        input.handling_sell_cny_cents,
        actor.id,
      ],
    )
  ).rows[0]!;
  await audit(db, actor, "create_packing_carton_template", "packing_carton_template", String(row.id), {
    code: input.code,
    warehouse_id: input.warehouse_id ?? null,
  });
  return row;
}

async function lockAndCheckItemsEligibility(
  db: DB,
  orgId: string,
  itemIds: string[],
  opts: { preReportExitReason?: PreReportExitReason },
) {
  const uniqueIds = [...new Set(itemIds)].sort();
  guard(uniqueIds.length === itemIds.length && uniqueIds.length > 0, "INVALID_REQUEST", "Duplicate or empty item_ids in request.", 422);

  const items = (
    await db.query<{
      id: string;
      org_id: string | null;
      code: string;
      package_id: string | null;
      location_id: string | null;
      parent_item_id: string | null;
      custody_state: string;
      identity_state: string;
      condition_state: string;
      commission_state: string | null;
      warehouse_id: string | null;
      location_code: string | null;
      order_id: string | null;
      order_state: string | null;
      order_public_no: string | null;
      expected_item_id: string | null;
    }>(
      `SELECT w.id, w.org_id, w.code, w.package_id, w.location_id, w.parent_item_id,
              w.custody_state, w.identity_state, w.condition_state, w.commission_state,
              ${itemWarehouseSql("sl","p")} AS warehouse_id,
              sl.code AS location_code,
              ol.order_id, o.state AS order_state, o.public_no AS order_public_no,
              l.expected_item_id
       FROM warehouse_items w
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages p ON p.id = w.package_id
       LEFT JOIN order_line_item_links l ON l.item_id = w.id AND l.unlinked_at IS NULL
       LEFT JOIN order_lines ol ON ol.id = l.order_line_id
       LEFT JOIN orders o ON o.id = ol.order_id
       WHERE w.id = ANY($1::uuid[])
       ORDER BY w.id ASC
       FOR UPDATE OF w`,
      [uniqueIds],
    )
  ).rows;

  // Deduplicate in case an item had multiple lines, keeping sorted order
  const itemById = new Map<string, (typeof items)[number]>();
  for (const row of items) {
    if (!itemById.has(row.id)) itemById.set(row.id, row);
  }
  guard(itemById.size === uniqueIds.length, "NOT_FOUND", "One or more warehouse items do not exist.", 404);
  const lockedItems = uniqueIds.map((id) => itemById.get(id)!);

  for (const it of lockedItems) {
    if (it.org_id !== orgId) {
      throw new Problem(
        "CROSS_ORG_CONSOLIDATION_FORBIDDEN",
        "Items belonging to a different customer organization cannot be consolidated or dispatched together.",
        403,
      );
    }
    if (!["received", "stored"].includes(it.custody_state) || it.parent_item_id) {
      throw new Problem(
        "ITEM_FROZEN_OR_BLOCKED",
        `Item '${it.code}' is not in dispatchable warehouse custody (${it.custody_state}).`,
        409,
      );
    }
    if (it.identity_state === "quarantined") {
      throw new Problem(
        "ITEM_FROZEN_OR_BLOCKED",
        `Item '${it.code}' is quarantined and cannot be scheduled for dispatch.`,
        409,
      );
    }
  }

  await assertItemsOutsideQuarantine(db, uniqueIds, "ITEM_FROZEN_OR_BLOCKED");
  await assertItemNotFrozen(db, uniqueIds, "ITEM_FROZEN_OR_BLOCKED");

  // Double-lock prevention across dispatch_batch_items & disposition_requests
  const activeBatchDup = (
    await db.query<{ item_id: string }>(
      `SELECT item_id FROM dispatch_batch_items WHERE item_id = ANY($1::uuid[]) AND released_at IS NULL LIMIT 1`,
      [uniqueIds],
    )
  ).rows[0];
  if (activeBatchDup) {
    throw new Problem(
      "ITEM_ALREADY_LOCKED_FOR_DISPATCH",
      "An item is already locked in an active dispatch batch and cannot be double-picked.",
      409,
    );
  }
  const activeDispDup = (
    await db.query<{ item_id: string }>(
      `SELECT item_id FROM disposition_requests
       WHERE item_id = ANY($1::uuid[]) AND state NOT IN ('completed', 'cancelled')
       LIMIT 1`,
      [uniqueIds],
    )
  ).rows[0];
  if (activeDispDup) {
    throw new Problem(
      "ITEM_ALREADY_LOCKED_FOR_DISPATCH",
      "An item already has an active handling instruction.",
      409,
    );
  }

  // Golden sample benchmark or legacy reference lock check
  const goldenLock = (
    await db.query<{ id: string }>(
      `SELECT id FROM golden_sample_benchmarks
       WHERE item_id = ANY($1::uuid[])
         AND state IN ('qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired')
       LIMIT 1`,
      [uniqueIds],
    )
  ).rows[0];
  if (goldenLock) {
    throw new Problem(
      "ITEM_FROZEN_OR_BLOCKED",
      "Golden sample benchmark items must be retired/retrieved through the custody flow before normal dispatch.",
      409,
    );
  }
  const refLock = (
    await db.query<{ id: string }>(
      `SELECT id FROM reference_samples
       WHERE item_id = ANY($1::uuid[]) AND state IN ('active', 'pending_safe_storage') AND expires_at > now()
       LIMIT 1`,
      [uniqueIds],
    )
  ).rows[0];
  if (refLock) {
    throw new Problem(
      "ITEM_FROZEN_OR_BLOCKED",
      "Reference sample lock must be released before outbound dispatch.",
      409,
    );
  }

  // Order blocks / hold / active payment dispute check
  const orderIds = Array.from(new Set(lockedItems.map((i) => i.order_id).filter((v): v is string => Boolean(v))));
  if (orderIds.length > 0) {
    const heldOrder = lockedItems.find((i) => i.order_state === "on_hold");
    if (heldOrder) {
      throw new Problem(
        "ITEM_FROZEN_OR_BLOCKED",
        `Order '${heldOrder.order_public_no ?? heldOrder.order_id}' is on hold and cannot be dispatched.`,
        409,
      );
    }
    const openBlock = (
      await db.query<{ reason: string }>(
        `SELECT ob.reason FROM order_blocks ob
         JOIN order_lines ol ON ol.order_id=ob.order_id
         JOIN order_line_item_links l ON l.order_line_id=ol.id AND l.unlinked_at IS NULL
          WHERE ob.order_id = ANY($1::uuid[]) AND ob.resolved_at IS NULL
            AND l.item_id=any($2::uuid[]) AND ${activeDispatchBlockSql("l.item_id")} LIMIT 1`,
        [orderIds,uniqueIds],
      )
    ).rows[0];
    if (openBlock) {
      throw new Problem(
        "ITEM_FROZEN_OR_BLOCKED",
        `Linked order has an active freeze/block (${openBlock.reason}).`,
        409,
      );
    }
    const openDispute = (
      await db.query<{ provider_id: string }>(
        `SELECT d.provider_id
         FROM inspection_quotes iq
         JOIN charge_items c ON c.inspection_quote_id = iq.id
         JOIN payments p ON p.charge_item_id = c.id
         JOIN payment_disputes d ON d.payment_id = p.id
         WHERE iq.order_id = ANY($1::uuid[]) AND d.state <> 'resolved_by_staff'
         LIMIT 1`,
        [orderIds],
      )
    ).rows[0];
    if (openDispute) {
      throw new Problem("ITEM_FROZEN_OR_BLOCKED", "Linked inspection order has an unresolved payment dispute.", 409);
    }
    const billingDisputeOrRec = (
      await db.query<{ id: string }>(
        `SELECT r.id
         FROM receivable_obligations r
         WHERE (r.order_id = ANY($1::uuid[]) OR r.warehouse_item_id = ANY($2::uuid[]))
           AND r.state = 'disputed'
         UNION ALL
         SELECT bd.id
         FROM billing_disputes bd
         JOIN billing_statement_items bsi ON bsi.statement_id = bd.statement_id
         JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
         WHERE (ro.order_id = ANY($1::uuid[]) OR ro.warehouse_item_id = ANY($2::uuid[]))
           AND bd.resolved_by IS NULL
         LIMIT 1`,
        [orderIds, uniqueIds],
      )
    ).rows[0];
    if (billingDisputeOrRec) {
      throw new Problem("ITEM_FROZEN_OR_BLOCKED", "Linked receivable or billing statement has an active dispute.", 409);
    }
  } else {
    const itemRecDispute = (
      await db.query<{ id: string }>(
        `SELECT r.id
         FROM receivable_obligations r
         WHERE r.warehouse_item_id = ANY($1::uuid[])
           AND r.state = 'disputed'
         UNION ALL
         SELECT bd.id
         FROM billing_disputes bd
         JOIN billing_statement_items bsi ON bsi.statement_id = bd.statement_id
         JOIN receivable_obligations ro ON ro.id = bsi.obligation_id
         WHERE ro.warehouse_item_id = ANY($1::uuid[])
           AND bd.resolved_by IS NULL
         LIMIT 1`,
        [uniqueIds],
      )
    ).rows[0];
    if (itemRecDispute) {
      throw new Problem("ITEM_FROZEN_OR_BLOCKED", "Warehouse item has an active disputed receivable or billing statement.", 409);
    }
  }

  // Report completion vs Pre-Report Legal Exit gate (R07)
  if (!opts.preReportExitReason) {
    await assertOrdinaryDispatch(db,uniqueIds);
    for (const it of lockedItems) {
      if (!it.order_id) {
        throw new Problem(
          "PRE_REPORT_EXIT_INVALID",
          `Uncommissioned item '${it.code}' requires an authorized pre_report_exit_reason.`,
          422,
        );
      }
      const orderReady = ["report_ready", "action_pending", "closed"].includes(it.order_state ?? "");
      if (!orderReady) {
        const pubRel = (
          await db.query<{ id: string }>(
            `SELECT r.id
             FROM report_publish_releases r
             WHERE r.order_id = $1
               AND (cardinality(r.free_storage_item_ids)=0 OR $2::uuid=ANY(r.free_storage_item_ids))
               AND NOT EXISTS (
                 SELECT 1 FROM report_release_status_overrides ov
                 WHERE ov.release_id = r.id AND ov.status = 'revoked'
               )
             UNION ALL SELECT id FROM reports WHERE order_id=$1 AND published_version IS NOT NULL
             LIMIT 1`,
            [it.order_id,it.id],
          )
        ).rows[0];
        if (!pubRel) {
          throw new Problem(
            "PRE_REPORT_EXIT_INVALID",
            `Order '${it.order_public_no ?? it.order_id}' has no published report yet; specify a valid pre_report_exit_reason or complete inspection.`,
            409,
          );
        }
      }
    }
  }
  // Early exit is checked by bindExitToBatch after resolving the actual
  // destination. An order-wide incident is not authority for another unit.

  guard(
    lockedItems.every((i) => Boolean(i.warehouse_id)),
    "INVALID_REQUEST",
    "All outbound items must have a verified warehouse location or inbound package warehouse.",
    422,
  );
  const warehouseIds = Array.from(new Set(lockedItems.map((i) => i.warehouse_id!)));
  guard(
    warehouseIds.length === 1,
    "INVALID_REQUEST",
    "All items in a consolidated pick-pack job must reside in the same fulfillment warehouse.",
    422,
  );

  return { lockedItems, warehouseId: warehouseIds[0]! };
}

export async function createCrossOrderConsolidationPlan(db: DB, actor: Actor, rawInput: unknown, sessionHash="") {
  const input = consolidateDispatchSchema.parse(rawInput ?? {});
  guard(!input.exit_request_id || input.pre_report_exit_reason,"PRE_REPORT_EXIT_INVALID","Specify the reviewed reason.",409);
  let orgId: string;
  if (actor.kind === "customer") {
    await requireCustomerActive(db, actor);
    orgId = organization(actor);
    guard(!input.org_id || input.org_id === orgId, "FORBIDDEN", "Cannot consolidate items for another organization.", 403);
  } else {
    await requireStaffPermission(db, actor, "logistics.pick_pack");
    guard(input.org_id, "INVALID_REQUEST", "Staff consolidation/pre-report exit requires org_id.", 422);
    orgId = input.org_id!;
  }

  await lock(db, `org:${orgId}`);

  const { lockedItems, warehouseId } = await lockAndCheckItemsEligibility(db, orgId, input.item_ids, {
    preReportExitReason: input.pre_report_exit_reason,
  });
  if (actor.kind === "staff") {
    await assertWarehouseAccess(db, actor, warehouseId);
  }

  if (actor.kind === "customer") {
    if (!input.pre_report_exit_reason) {
      guard(lockedItems.every(it=>it.identity_state === "identified"),"ITEM_FROZEN_OR_BLOCKED",
        "Confirm item identity before requesting ordinary dispatch.",409);
    }
    await checkCurrentAddressSelection(db,orgId,input.address_book_id,input.address_snapshot_id);
  }
  const channelPolicy = await readWarehouseChannelPolicyInternal(db, warehouseId,true);
  const channelEnabled = Boolean(channelPolicy[input.exit_channel]);
  if (!channelEnabled) {
    throw new Problem(
      "DISPATCH_CHANNEL_DISABLED",
      `Outbound channel '${input.exit_channel}' is disabled for warehouse '${warehouseId}'.`,
      409,
    );
  }

  const pickup=isPickup(input.exit_channel);
  guard(pickup===Boolean(input.pickup_appointment) && (!pickup || (actor.kind==="customer" &&
    !input.destination && !input.address_book_id && !input.address_snapshot_id && !input.prepaid_label_info &&
    !input.pre_report_exit_reason && !input.exit_request_id)), "PICKUP_APPOINTMENT_INVALID",
    "Customer pickup requires an appointment, not a shipping address or pre-report request.",422);

  // Prepaid label return validation: customers cannot self-verify prepaid labels!
  let sanitizedPrepaidLabelInfo: Record<string, unknown> | null = null;
  if (input.prepaid_label_info) {
    guard(
      input.exit_channel === "return_to_seller",
      "INVALID_REQUEST",
      "Prepaid seller label metadata is only valid for 'return_to_seller'.",
      422,
    );
    guard(input.prepaid_label_info.return_deadline_at, "PREPAID_LABEL_REVIEW_REQUIRED",
      "Provide the seller's actual deadline before requesting a prepaid return.", 422);
    if (input.prepaid_label_info.return_deadline_at) {
      guard(
        new Date(input.prepaid_label_info.return_deadline_at).getTime() > Date.now(),
        "RETURN_DEADLINE_EXPIRED",
        "Seller return deadline has already passed; confirm an extended deadline with the seller first.",
        409,
      );
    }
    if (input.prepaid_label_info.prepaid_label_media_id) {
      const m = (
        await db.query<{ id: string; org_id: string | null }>(
          `SELECT id, org_id FROM media_assets WHERE id = $1`,
          [input.prepaid_label_info.prepaid_label_media_id],
        )
      ).rows[0];
      guard(m && (!m.org_id || m.org_id === orgId), "NOT_FOUND", "Prepaid label media asset not found in organization.", 404);
    }
    sanitizedPrepaidLabelInfo = {
      ...input.prepaid_label_info,
      // No carton exists at request time, even on a staff-created order.
      verified: false,
      status: "submitted_pending_staff_verify",
    };
  }

  // Destination resolution via customer address book/snapshot or verified payload (without requiring standalone member_code)
  let addressBookId: string | null = input.address_book_id ?? null;
  let addressSnapshotId: string | null = input.address_snapshot_id ?? null;
  let destinationSnapshot: Record<string, unknown>;
  const legacyAction = mapExitChannelToLegacyAction(input.exit_channel);

  if (pickup) {
    destinationSnapshot={pickup_channel:input.exit_channel,warehouse_id:warehouseId};
  } else if (input.address_book_id || input.address_snapshot_id) {
    const resolved = await resolveAddressForDispatch(db, orgId, legacyAction, {
      address_book_id: input.address_book_id,
      address_snapshot_id: input.address_snapshot_id,
    });
    addressBookId = resolved.address_book_id;
    addressSnapshotId = resolved.address_snapshot_id;
    destinationSnapshot = resolved.destination;
  } else {
    guard(
      input.destination,
      "DESTINATION_INCOMPLETE",
      "Provide an address_book_id, address_snapshot_id, or full destination recipient, phone, and address.",
      422,
    );
    destinationSnapshot = {
      recipient: input.destination!.recipient,
      phone: input.destination!.phone,
      address: input.destination!.address,
      ...(input.destination!.member_code ? { member_code: input.destination!.member_code } : {}),
      ...(input.destination!.province_id ? { province_id: input.destination!.province_id } : {}),
      ...(input.destination!.prefecture_id ? { prefecture_id: input.destination!.prefecture_id } : {}),
      ...(input.destination!.county_id ? { county_id: input.destination!.county_id } : {}),
      ...(input.destination!.township_id ? { township_id: input.destination!.township_id } : {}),
    };
  }

  const returnInfoSnapshot =
    legacyAction === "return_to_seller"
      ? {
          requested_from_seller: true,
          customer_pays_shipping: !(sanitizedPrepaidLabelInfo?.verified === true),
          ...(sanitizedPrepaidLabelInfo ?? {}),
        }
      : null;

  const batchRow = await one<{ id: string; revision: number }>(
    db,
    `INSERT INTO dispatch_batches (org_id, destination_snapshot, address_snapshot_id, action, revision, state)
     VALUES ($1,$2::jsonb,$3,$4,1,'confirmed')
     RETURNING id, revision`,
    [orgId, canonicalJson(destinationSnapshot), addressSnapshotId, legacyAction],
  );

  if(input.pre_report_exit_reason) {
    await bindExitToBatch(db,actor,input.exit_request_id,{
      orgId,warehouseId,itemIds:input.item_ids,reason:input.pre_report_exit_reason,
      channel:input.exit_channel,destination:destinationSnapshot,batchId:batchRow.id,
    });
  }
  for (const it of lockedItems) {
    const disp = await one<{ id: string }>(
      db,
      `INSERT INTO disposition_requests (
         org_id, item_id, action, destination, return_info, authorization_snapshot, state, created_by
       ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,'requested',$7)
       RETURNING id`,
      [
        orgId,
        it.id,
        legacyAction,
        canonicalJson(destinationSnapshot),
        returnInfoSnapshot ? canonicalJson(returnInfoSnapshot) : null,
        canonicalJson({
          authorized_by: actor.id,
          authorized_at: new Date().toISOString(),
          exit_channel: input.exit_channel,
          pre_report_exit_reason: input.pre_report_exit_reason ?? null,
          ...(input.exit_request_id?{exit_request_id:input.exit_request_id}:{}),
          prepaid_label: sanitizedPrepaidLabelInfo?.verified === true,
          customer_note: input.customer_note ?? null,
        }),
        actor.id,
      ],
    );
    await db.query(
      `INSERT INTO dispatch_batch_items (batch_id, item_id, disposition_id, org_id)
       VALUES ($1,$2,$3,$4)`,
      [batchRow.id, it.id, disp.id, orgId],
    );
  }

  if (addressSnapshotId) {
    await recordAddressUsage(db, {
      orgId,
      addressBookId,
      addressSnapshotId,
      entityType: "dispatch_batch",
      entityId: batchRow.id,
      actorId: actor.id,
      note: `consolidate:${input.exit_channel}`,
    });
  }

  const jobId = uuid();
  const jobCode = `PKJ-${uuid().slice(0, 10).toUpperCase()}`;
  const jobRow = (
    await db.query<Record<string, unknown>>(
      `INSERT INTO outbound_pick_pack_jobs (
         id, job_code, org_id, warehouse_id, dispatch_batch_id, exit_channel,
         pre_report_exit_reason, prepaid_label_info, address_snapshot_id,
         destination_snapshot, status, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,'pick_queued',$11)
       RETURNING *`,
      [
        jobId,
        jobCode,
        orgId,
        warehouseId,
        batchRow.id,
        input.exit_channel,
        input.pre_report_exit_reason ?? null,
        sanitizedPrepaidLabelInfo ? canonicalJson(sanitizedPrepaidLabelInfo) : null,
        addressSnapshotId,
        canonicalJson(destinationSnapshot),
        actor.id,
      ],
    )
  ).rows[0]!;

  const appointment=pickup ? await acceptPickup(db,actor,sessionHash,{
    job_id:jobId,warehouse_id:warehouseId,channel:input.exit_channel,batch_id:batchRow.id,item_ids:input.item_ids,
  },input.pickup_appointment!) : undefined;
  const boundary = await prepareOutboundStorage(db,orgId,batchRow.id);
  await setOutboundStoragePhase(db,boundary,"packing",actor.id);

  // Location-sorted pick list
  const pickList = [...lockedItems]
    .sort((a, b) => {
      const locA = a.location_code ?? "ZZZ";
      const locB = b.location_code ?? "ZZZ";
      return locA !== locB ? locA.localeCompare(locB) : a.code.localeCompare(b.code);
    })
    .map((it, idx) => ({
      pick_sequence: idx + 1,
      item_id: it.id,
      item_code: it.code,
      order_id: it.order_id,
      order_public_no: it.order_public_no,
      location_code: it.location_code,
      condition_state: it.condition_state,
      picked: false,
    }));

  await audit(db, actor, "create_cross_order_consolidation_plan", "outbound_pick_pack_job", jobId, {
    job_code: jobCode,
    batch_id: batchRow.id,
    item_count: lockedItems.length,
    exit_channel: input.exit_channel,
    pre_report_exit_reason: input.pre_report_exit_reason ?? null,
  });

  return {
    job: jobRow,
    ...appointment,
    dispatch_batch_id: batchRow.id,
    pick_list: pickList,
  };
}

async function resolveCanReadCost(db: DB, actor: Actor): Promise<boolean> {
  if (actor.kind !== "staff") return false;
  if (actor.roles.includes("super_admin")) return true;
  const eff = await computeEffectiveStaffPermissions(db, actor);
  return (
    eff.permissions.includes("logistics.cost_read" as never) ||
    eff.permissions.includes("finance.read_cost_profit" as never)
  );
}

function sanitizeCostRow<T extends Record<string, unknown>>(row: T, includeCost: boolean): T {
  const base = stripSensitiveFreightCostFields(row, includeCost);
  if (includeCost) return base;
  const copy = { ...base };
  delete copy.packing_material_cost_cny_cents;
  delete copy.material_cost_cny_cents;
  return copy;
}

// Packing and the address release action have separate permissions. The
// gated shipping sheet is the only source of paste-ready staff contact data.
function packingSummary(job: Record<string, unknown>) {
  const summary = { ...job };
  delete summary.destination_snapshot;
  return summary;
}

async function loadJobFullDetail(db: DB, jobRow: Record<string, unknown>, includeCost: boolean, includeReview = false, customer = false) {
  const jobId = String(jobRow.id);
  const batchId = String(jobRow.dispatch_batch_id);

  const items = (
    await db.query<{
      item_id: string;
      item_code: string;
      custody_state: string;
      condition_state: string;
      location_code: string | null;
      order_id: string | null;
      order_public_no: string | null;
    }>(
      `SELECT dbi.item_id, w.code AS item_code, w.custody_state, w.condition_state,
              sl.code AS location_code, ol.order_id, o.public_no AS order_public_no
       FROM dispatch_batch_items dbi
       JOIN warehouse_items w ON w.id = dbi.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN order_line_item_links l ON l.item_id = w.id AND l.unlinked_at IS NULL
       LEFT JOIN order_lines ol ON ol.id = l.order_line_id
       LEFT JOIN orders o ON o.id = ol.order_id
       WHERE dbi.batch_id = $1 AND dbi.released_at IS NULL
       ORDER BY sl.code ASC NULLS LAST, w.code ASC`,
      [batchId],
    )
  ).rows;

  const scanEvents = (
    await db.query<Record<string, unknown>>(
      `SELECT id, item_id, carton_id, event_type, scanned_code, expected_location_code, note, actor_id, created_at::text
       FROM outbound_pick_scan_events
       WHERE job_id = $1
       ORDER BY created_at ASC`,
      [jobId],
    )
  ).rows;

  const pickedSet = new Set(
    scanEvents.filter((e) => e.event_type === "pick_scan_ok" && e.item_id).map((e) => String(e.item_id)),
  );

  const rawCartons = (
    await db.query<Record<string, unknown>>(
      `SELECT id, job_id, batch_id, org_id, carton_no, carton_index, carton_template_id,
              item_ids, actual_weight_g, tare_weight_g, length_cm::float8, width_cm::float8,
              height_cm::float8, volume_cbm::float8, weigh_source, weigh_confirmed_at::text,
              weigh_confirmed_by, seal_photo_media_ids, packing_material_cny_cents,
              packing_material_cost_cny_cents, internal_label_code, status, created_at::text
       FROM outbound_pick_pack_cartons
       WHERE job_id = $1
       ORDER BY carton_index ASC`,
      [jobId],
    )
  ).rows;
  const cartons = rawCartons.map((c) => sanitizeCostRow(c, includeCost));

  const quote = jobRow.active_quote_version_id
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT q.id, q.batch_id, q.revision, q.freight_quote_snapshot_id,
                  ${customer ? customerDispatchQuoteSnapshot : "q.snapshot"} snapshot,
                  q.amount_cents, q.expires_at::text, q.accepted_at::text
           FROM dispatch_quote_versions q JOIN dispatch_batches b ON b.id=q.batch_id
           WHERE q.id=$1 AND b.id=$2 AND b.org_id=$3`,
          [jobRow.active_quote_version_id,batchId,jobRow.org_id],
        )
      ).rows[0] ?? null
    : null;

  const recIds = Array.isArray(jobRow.active_receivable_ids) ? (jobRow.active_receivable_ids as string[]) : [];
  const receivables = recIds.length
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT id, obligation_no, purpose, state, currency, amount_cents, paid_cents, refunded_cents,
                  quote_version_id, quote_expires_at::text, description_en, description_zh, created_at::text
           FROM receivable_obligations
           WHERE id = ANY($1::uuid[])
           ORDER BY created_at ASC`,
          [recIds],
        )
      ).rows
    : [];

  if (jobRow.active_quote_version_id) {
    receivables.push(...await openStorageForBatch(db, String(jobRow.org_id), String(jobRow.dispatch_batch_id)));
  }
  const dispatchesRaw = (
    await db.query<Record<string, unknown>>(
      `SELECT id, job_id, batch_id, carton_id, org_id, warehouse_id, dispatch_state,
              external_channel, external_order_ref, carrier_code, tracking_norm,
              external_label_media_ids, handover_evidence_media_ids,
              actual_shipping_cost_cny_cents, cost_ledger_entry_id, cost_voucher_media_ids,
              shipment_id, outbound_tracker_id, booked_at::text, waybill_registered_at::text,
              handed_over_at::text, handed_over_by, external_cancel_notice, cancelled_at::text,
              revision, created_at::text, updated_at::text
       FROM outbound_carton_dispatches
       WHERE job_id = $1
       ORDER BY created_at ASC`,
      [jobId],
    )
  ).rows;
  const dispatches = dispatchesRaw.map((d) => {
    if (includeCost) return d;
    const copy = { ...d };
    delete copy.actual_shipping_cost_cny_cents;
    delete copy.cost_ledger_entry_id;
    delete copy.cost_voucher_media_ids;
    return copy;
  });

  const shipments = (
    await db.query<Record<string, unknown>>(
      `SELECT s.id, s.batch_id, s.weight_g, s.state, s.carrier_code, s.tracking_norm,
              s.shipped_at::text, s.returned_at::text, s.revision,
              ARRAY(SELECT si.item_id FROM shipment_items si WHERE si.shipment_id = s.id ORDER BY si.item_id) AS item_ids,
              ARRAY(SELECT sr.item_id FROM shipment_return_items sr WHERE sr.shipment_id = s.id ORDER BY sr.item_id) AS returned_item_ids,
              (SELECT jsonb_agg(jsonb_build_object('id', w.id, 'code', w.code) ORDER BY w.code)
               FROM shipment_items si JOIN warehouse_items w ON w.id = si.item_id WHERE si.shipment_id = s.id) AS return_items,
              (SELECT tr.transport_state FROM tracking_records tr
               WHERE tr.shipment_id = s.id AND tr.direction <> 'carrier_return' AND tr.closed_at IS NULL
               ORDER BY tr.generation DESC LIMIT 1) AS transport_state,
              COALESCE(
                (SELECT jsonb_agg(jsonb_build_object(
                   'tracking_id', rt.id, 'carrier_code', rt.carrier_code,
                   'tracking_no', rt.tracking_norm, 'transport_state', rt.transport_state,
                   'sync_state', rt.sync_state
                 ) ORDER BY rt.generation DESC)
                 FROM tracking_records rt
                 WHERE rt.shipment_id = s.id AND rt.direction = 'carrier_return' AND rt.closed_at IS NULL),
                '[]'::jsonb
              ) AS return_trackers
       FROM shipments s
       WHERE s.batch_id = $1
       ORDER BY s.shipped_at ASC NULLS LAST, s.id ASC`,
      [batchId],
    )
  ).rows;

  const returnReceipts = (
    await db.query<Record<string, unknown>>(
      `SELECT id, shipment_id, carton_id, return_carrier_code, return_tracking_norm, return_tracker_id,
              returned_item_ids, location_id, responsibility, return_reason, reintake_clock_ids,
              received_at::text, created_at::text,
              CASE WHEN $2 THEN (SELECT jsonb_agg(jsonb_build_object(
                 'clock_id', c.id, 'code', w.code, 'status', c.status,
                 'responsibility', COALESCE(e.metadata->>'responsibility', r.responsibility),
                 'reviewed_at', e.effective_at, 'category', c.locked_policy_snapshot->>'category',
                 'policy_version', c.locked_policy_snapshot->>'policy_version',
                 'tier_code', COALESCE(s.tier_code, c.locked_policy_snapshot->>'tier_code'),
                 'free_until', CASE WHEN s.id IS NOT NULL THEN c.free_until_at END,
                 'can_review', e.id IS NULL AND c.status = 'paused_manual_quote'
                   AND c.locked_policy_snapshot->>'source' = 'return_reintake'
                   AND r.responsibility IN ('pending_review','customer')
               ) ORDER BY w.code) FROM storage_custody_clocks c JOIN warehouse_items w ON w.id = c.warehouse_item_id
               LEFT JOIN storage_clock_events e ON e.clock_id = c.id AND e.event_type = 'return_responsibility_confirmed'
               LEFT JOIN storage_billing_segments s ON s.clock_id = c.id AND s.effective_to IS NULL
               WHERE c.id = ANY(r.reintake_clock_ids) AND c.org_id = r.org_id AND w.id = ANY(r.returned_item_ids)
              ) END AS storage_reviews
       FROM outbound_shipment_return_receipts r
       WHERE job_id = $1
       ORDER BY created_at DESC`,
      [jobId, includeReview],
    )
  ).rows;

  // Never pass the authorization snapshot itself through the staff or
  // customer projection. A note describes packing intent, not an approval.
  const customerNotes = customer ? [] : (await db.query<{note:string}>(
    `SELECT DISTINCT d.authorization_snapshot->>'customer_note' AS note
       FROM outbound_pick_pack_jobs j
       JOIN dispatch_batch_items bi ON bi.batch_id=j.dispatch_batch_id AND bi.org_id=j.org_id
       JOIN disposition_requests d ON d.id=bi.disposition_id AND d.org_id=j.org_id AND d.item_id=bi.item_id
      WHERE j.id=$1 AND j.org_id=$2 AND j.dispatch_batch_id=$3 AND d.state IN ('requested','completed')
        AND d.created_by=j.created_by AND d.authorization_snapshot->>'authorized_by'=d.created_by::text
        AND jsonb_typeof(d.authorization_snapshot->'customer_note')='string'
        AND d.authorization_snapshot->>'customer_note' ~ '[^[:space:]]'
      ORDER BY note`,[jobId,jobRow.org_id,batchId],
  )).rows.map(row=>row.note);
  if (!customer && quote?.snapshot && typeof quote.snapshot === "object") {
    const snapshot = { ...quote.snapshot } as Record<string, unknown>;
    delete snapshot.destination;
    delete snapshot.destination_snapshot;
    quote.snapshot = snapshot;
  }
  return {
    job: customer ? jobRow : packingSummary(jobRow),
    ...(customer ? {} : { prepaid_label_review: await prepaidLabelReview(db,jobRow), customer_dispatch_notes: customerNotes }),
    pick_list: items.map((it, idx) => ({
      ...it,
      pick_sequence: idx + 1,
      picked: pickedSet.has(it.item_id),
    })),
    cartons,
    dispatches,
    shipments,
    return_receipts: returnReceipts,
    scan_events: scanEvents,
    active_quote: quote,
    receivables,
  };
}

export async function listStaffPickPackJobs(db: DB, actor: Actor, rawQuery: unknown = {}) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const q = listPickPackJobsSchema.parse(rawQuery ?? {});
  if (q.warehouse_id) {
    await assertWarehouseAccess(db, actor, q.warehouse_id);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const rows = (
    await db.query<Record<string, unknown>>(
      `SELECT j.*, db.state AS batch_state, db.action AS batch_action,
              (SELECT count(*)::int FROM outbound_carton_dispatches d WHERE d.job_id=j.id
                AND d.dispatch_state='externally_booked') AS booked_count,
              (SELECT count(*)::int FROM outbound_carton_dispatches d WHERE d.job_id=j.id
                AND d.dispatch_state='awaiting_handover') AS awaiting_count,
              (SELECT count(*)::int FROM dispatch_batch_items dbi WHERE dbi.batch_id = j.dispatch_batch_id AND dbi.released_at IS NULL) AS item_count,
              (SELECT count(*)::int FROM shipment_items si JOIN shipments s ON s.id = si.shipment_id
                WHERE s.batch_id = j.dispatch_batch_id AND s.shipped_at IS NOT NULL) AS handed_count,
              (SELECT count(*)::int FROM shipment_return_items r JOIN shipments s ON s.id = r.shipment_id
                WHERE s.batch_id = j.dispatch_batch_id) AS returned_count
       FROM outbound_pick_pack_jobs j
       JOIN dispatch_batches db ON db.id = j.dispatch_batch_id
       WHERE ($1::text IS NULL OR j.status = $1)
         AND ($2::uuid IS NULL OR j.warehouse_id = $2)
         AND ($3::text[] IS NULL OR j.warehouse_id::text = ANY($3::text[]))
         AND ($4::text IS NULL OR UPPER(j.job_code)=UPPER($4) OR EXISTS (
           SELECT 1 FROM outbound_pick_pack_cartons c LEFT JOIN outbound_carton_dispatches d ON d.carton_id=c.id
           WHERE c.job_id=j.id AND UPPER($4) IN (UPPER(c.carton_no),UPPER(c.internal_label_code),d.tracking_norm)))
       ORDER BY j.created_at DESC
       LIMIT 100`,
      [q.status ?? null, q.warehouse_id ?? null, scoped, q.reference ?? null],
    )
  ).rows;
  return { items: rows.map(packingSummary) };
}

export async function getPickPackJobDetail(db: DB, actor: Actor, jobId: string) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const job = (
    await db.query<Record<string, unknown>>(`SELECT * FROM outbound_pick_pack_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, String(job.warehouse_id));
  const canCost = await resolveCanReadCost(db, actor);
  return loadJobFullDetail(db, job, canCost, true);
}

// Storage is a debt of the item, not of this pack revision. Surface it in
// the bill but never add it to the list voided by a subsequent re-pack.
async function openStorageForBatch(db: DB, orgId: string, batchId: string) {
  return (await db.query<Record<string, unknown>>(
    `SELECT o.id, o.obligation_no, o.purpose, o.state, o.currency, o.amount_cents, o.paid_cents,
       o.refunded_cents, o.quote_version_id, o.quote_expires_at::text, o.description_en, o.description_zh,
       o.created_at::text FROM receivable_obligations o
       JOIN dispatch_batch_items bi ON bi.item_id=o.warehouse_item_id AND bi.org_id=o.org_id
       WHERE o.org_id=$1 AND bi.batch_id=$2 AND bi.released_at IS NULL AND o.purpose='overdue_storage'
         AND o.voided_at IS NULL AND o.state NOT IN ('paid','cancelled','superseded')
       ORDER BY o.created_at,o.id`, [orgId,batchId],
  )).rows;
}

async function lockPackingOrg(db: DB, jobId: string) {
  const job = (await db.query<{ org_id: string }>(
    "SELECT org_id FROM outbound_pick_pack_jobs WHERE id=$1", [jobId],
  )).rows[0];
  if (job) await lock(db, "org:" + job.org_id);
}

async function resumeWarehousePacking(db: DB, actor: Actor, job: Record<string, unknown>) {
  if (job.status === "repack_required") {
    const boundary = await prepareOutboundStorage(db, String(job.org_id), String(job.dispatch_batch_id));
    await setOutboundStoragePhase(db,boundary,"packing",actor.id);
  }
}

export async function recordPickScan(db: DB, actor: Actor, jobId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = recordPickScanSchema.parse(rawInput ?? {});
  await lockPackingOrg(db, jobId);

  const job = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, String(job.warehouse_id));
  guard(
    !["cancelled", "superseded", "quoted_pending_payment"].includes(String(job.status)),
    "INVALID_STATE",
    `Cannot pick scan while job is in state '${job.status}'.`,
    409,
  );

  const authorizedRows = (
    await db.query<{ item_id: string; item_code: string; location_code: string | null }>(
      `SELECT dbi.item_id, w.code AS item_code, sl.code AS location_code
       FROM dispatch_batch_items dbi
       JOIN warehouse_items w ON w.id = dbi.item_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       WHERE dbi.batch_id = $1 AND dbi.released_at IS NULL`,
      [job.dispatch_batch_id],
    )
  ).rows;

  if(job.pre_report_exit_reason)guard(await validBoundExit(db,jobId,authorizedRows.map(r=>r.item_id)),
    "PRE_REPORT_EXIT_INVALID","Recheck the approved scope before picking.",409);
  const normalizedScan = input.scanned_code.trim();
  const matched = authorizedRows.find(
    (r) =>
      r.item_id === normalizedScan ||
      r.item_code.toUpperCase() === normalizedScan.toUpperCase(),
  );

  if (!matched || (input.expected_item_id && matched.item_id !== input.expected_item_id)) {
    throw new MisPickError(
      `Scanned item '${normalizedScan}' does not match the authorized pick list for job '${job.job_code}'.`,
      {
        job_id: String(job.id),
        batch_id: String(job.dispatch_batch_id),
        org_id: String(job.org_id),
        item_id: matched?.item_id ?? null,
        scanned_code: normalizedScan,
        note: input.note ?? "Scanned item does not belong to authorized pick list.",
        actor_id: actor.id,
      },
    );
  }

  await resumeWarehousePacking(db,actor,job);
  const alreadyScanned = (
    await db.query<{ id: string }>(
      `SELECT id FROM outbound_pick_scan_events
       WHERE job_id = $1 AND item_id = $2 AND event_type = 'pick_scan_ok'
       LIMIT 1`,
      [job.id, matched.item_id],
    )
  ).rows[0];

  if (!alreadyScanned) {
    await db.query(
      `INSERT INTO outbound_pick_scan_events (
         job_id, batch_id, org_id, item_id, event_type, scanned_code, expected_location_code, note, actor_id
       ) VALUES ($1,$2,$3,$4,'pick_scan_ok',$5,$6,$7,$8)`,
      [
        job.id,
        job.dispatch_batch_id,
        job.org_id,
        matched.item_id,
        normalizedScan,
        matched.location_code,
        input.note ?? null,
        actor.id,
      ],
    );
  }

  const updatedJob = (
    await db.query<Record<string, unknown>>(
      `UPDATE outbound_pick_pack_jobs
       SET status = CASE WHEN status IN ('pick_queued', 'repack_required') THEN 'picking' ELSE status END,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id],
    )
  ).rows[0]!;

  const canCost = await resolveCanReadCost(db, actor);
  return loadJobFullDetail(db, updatedJob, canCost);
}

/** Runs recordPickScan in TX and persists mis_pick_rejected out-of-transaction so it survives 409 rollback. */
export async function recordPickScanIsolated(actor: Actor, jobId: string, rawInput: unknown) {
  try {
    return await transaction((db) => recordPickScan(db, actor, jobId, rawInput));
  } catch (err) {
    if (err instanceof MisPickError) {
      const log = err.misPickLog;
      await pool.query(
        `INSERT INTO outbound_pick_scan_events (
           job_id, batch_id, org_id, item_id, event_type, scanned_code, note, actor_id
         ) VALUES ($1,$2,$3,$4,'mis_pick_rejected',$5,$6,$7)`,
        [
          log.job_id,
          log.batch_id,
          log.org_id,
          log.item_id,
          log.scanned_code,
          log.note,
          log.actor_id,
        ],
      );
      throw new Problem(err.code, err.message, err.status);
    }
    throw err;
  }
}

// The existing label has one carrier waybill. Bind the staff decision to
// exactly the sealed parcel the waybill can cover, the destination and job
// revision. Quote, release and actual scan must see the same facts.
async function prepaidScope(db: DB, jobId: string, info: Record<string, unknown>) {
  if (!info.verified_by || !info.verified_at || info.verified !== true ||
      !(Date.parse(String(info.return_deadline_at)) > Date.now())) return null;
  return prepaidParcelBinding(db,jobId,info);
}

async function prepaidParcelBinding(db: DB, jobId: string, info: Record<string,unknown>) {
  const rows = (await db.query<{ scope: Record<string, unknown> }>(
    `SELECT jsonb_build_object('job',j.id,'revision',j.revision,'org',j.org_id,'batch',b.id,
              'address_id',b.address_snapshot_id,'destination',b.destination_snapshot,
              'carton',c.id,'carton_no',c.carton_no,'items',c.item_ids,'weight',c.actual_weight_g,
              'length',c.length_cm,'width',c.width_cm,'height',c.height_cm) AS scope
       FROM outbound_pick_pack_jobs j
       JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
       JOIN outbound_pick_pack_cartons c ON c.job_id=j.id AND c.batch_id=b.id AND c.org_id=j.org_id
       WHERE j.id=$1 AND j.exit_channel='return_to_seller' AND c.status='sealed'
         AND j.address_snapshot_id IS NOT DISTINCT FROM b.address_snapshot_id
         AND j.destination_snapshot=b.destination_snapshot
         AND NOT EXISTS (SELECT 1 FROM outbound_pick_pack_cartons x
                         WHERE x.job_id=j.id AND x.id<>c.id AND x.status<>'voided')
         AND ARRAY(SELECT unnest(c.item_ids) ORDER BY 1)=ARRAY(
           SELECT item_id FROM dispatch_batch_items WHERE batch_id=b.id AND released_at IS NULL ORDER BY item_id)
    `, [jobId],
  )).rows;
  if (rows.length !== 1) return null;
  const label = {...info};
  delete label.verified_scope_sha256;
  return createHash("sha256").update(canonicalJson({ label, scope: rows[0]!.scope })).digest("hex");
}

async function prepaidLabelReview(db: DB, job: Record<string, unknown>) {
  const info = job.prepaid_label_info as Record<string,unknown> | null;
  if (!info || job.exit_channel !== "return_to_seller") return null;
  const checked = new Date();
  const result = (state: string, can_verify=false, can_reject=false) =>
    ({state,can_verify,can_reject,checked_at:checked.toISOString()});
  const jobId = String(job.id);
  if (["cancelled","superseded"].includes(String(job.status)) || !(await db.query(
      "SELECT 1 FROM dispatch_batch_items WHERE batch_id=$1 AND released_at IS NULL LIMIT 1",
      [job.dispatch_batch_id])).rowCount) return result("closed");
  const deadline = Date.parse(String(info.return_deadline_at));
  if (!Number.isFinite(deadline)) return result("missing_deadline");
  if (deadline <= checked.getTime()) return result("seller_expired");
  const scope = await prepaidParcelBinding(db,jobId,info);
  const verified = scope && scope === info.verified_scope_sha256 && info.verified === true && info.verified_by && info.verified_at;
  if (job.status !== "quoted_pending_payment") {
    if (!scope) return result("awaiting_seal");
    return result(verified ? "verified" : "review_required",true,true);
  }
  if (!verified || !job.active_quote_version_id) return result("not_releasable");
  const verdict = await evaluateOutboundJobReleaseEligibility(db,jobId);
  if (!verdict.blockers.some(b=>b.code === "PREPAID_LABEL_REVIEW_REQUIRED")) return result("verified");
  if (verdict.blockers.every(b=>b.code === "PREPAID_LABEL_REVIEW_REQUIRED") &&
      await sameExpiredPrepaidQuote(db,job,info)) return result("reverify_paid",true);
  return result("not_releasable");
}

async function sameExpiredPrepaidQuote(db: DB, job: Record<string,unknown>, info: Record<string,unknown>) {
  return Boolean((await db.query(`SELECT 1 FROM dispatch_quote_versions
     WHERE id=$1 AND batch_id=$2 AND expires_at<=clock_timestamp()
       AND snapshot->>'billing_mode'='prepaid_seller_label' AND snapshot->'prepaid_label_info'=$3::jsonb`,
    [job.active_quote_version_id,job.dispatch_batch_id,info])).rowCount);
}

export async function verifyPrepaidSellerLabel(
  db: DB,
  actor: Actor,
  jobId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = verifyPrepaidLabelSchema.parse(rawInput ?? {});
  await lockPackingOrg(db, jobId);
  const job = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, String(job.warehouse_id));
  guard(job.exit_channel === "return_to_seller", "INVALID_STATE", "Prepaid label verification only applies to return_to_seller jobs.", 409);
  guard(
    !["cancelled", "superseded"].includes(String(job.status)),
    "INVALID_STATE",
    `Cannot verify prepaid label in job status '${job.status}'.`,
    409,
  );
  const existingInfo = (job.prepaid_label_info ?? null) as Record<string, unknown> | null;
  guard(existingInfo && typeof existingInfo.waybill_no === "string", "NOT_FOUND", "No prepaid label was submitted for this job.", 404);

  if (existingInfo.return_deadline_at && new Date(String(existingInfo.return_deadline_at)).getTime() <= Date.now()) {
    throw new Problem("RETURN_DEADLINE_EXPIRED", "Seller return deadline has expired; obtain an updated seller authorization.", 409);
  }
  if (job.status === "quoted_pending_payment") {
    // After payment only a review of the SAME seller authorization is legal.
    // Never mutate the original quote, extend the seller's expiry, change the
    // package/address or create another charge for an internal quote timeout.
    const scope = await prepaidScope(db,jobId,existingInfo);
    const verdict = await evaluateOutboundJobReleaseEligibility(db,jobId,{lockRows:true});
    guard(input.verified && scope && scope === existingInfo.verified_scope_sha256 &&
      (!input.prepaid_label_media_id || input.prepaid_label_media_id === existingInfo.prepaid_label_media_id) &&
      (!input.seller_address_text || input.seller_address_text === existingInfo.seller_address_text) &&
      verdict.blockers.length > 0 && verdict.blockers.every(b => b.code === "PREPAID_LABEL_REVIEW_REQUIRED") &&
      await sameExpiredPrepaidQuote(db,job,existingInfo),
      "PREPAID_LABEL_REVIEW_REQUIRED","Review the original paid quote, carton, seller label and deadline.",409);
    await audit(db,actor,"revalidate_prepaid_for_handover","outbound_pick_pack_job",jobId,{
      quote_id:job.active_quote_version_id,scope,note:input.note,
    });
    const restored = await syncOutboundJobRelease(db,{job_id:jobId,org_id:String(job.org_id)},actor);
    guard(restored.eligible,"PREPAID_LABEL_REVIEW_REQUIRED","Reconfirm the current release conditions.",409);
    return loadJobFullDetail(db,job,await resolveCanReadCost(db,actor));
  }
  const mediaId = input.prepaid_label_media_id ?? (existingInfo.prepaid_label_media_id as string | undefined);
  if (mediaId) {
    const m = (
      await db.query<{ id: string; org_id: string | null }>(`SELECT id, org_id FROM media_assets WHERE id = $1`, [mediaId])
    ).rows[0];
    guard(m && (!m.org_id || m.org_id === job.org_id), "NOT_FOUND", "Prepaid label media asset not found in organization.", 404);
  }

  const nextInfo: Record<string, unknown> = {
    ...existingInfo,
    ...(mediaId ? { prepaid_label_media_id: mediaId } : {}),
    ...(input.seller_address_text ? { seller_address_text: input.seller_address_text } : {}),
    verified: input.verified,
    verified_by: actor.id,
    verified_at: new Date().toISOString(),
    verification_note: input.note,
    status: input.verified ? "verified_by_staff" : "rejected_by_staff",
  };
  const scope = input.verified ? await prepaidScope(db,jobId,nextInfo) : null;
  guard(!input.verified || scope,"PREPAID_LABEL_REVIEW_REQUIRED",
    "Verify the seller deadline, destination and a single matching sealed carton first.",409);
  nextInfo.verified_scope_sha256 = scope;
  const updated = (
    await db.query<Record<string, unknown>>(
      `UPDATE outbound_pick_pack_jobs
       SET prepaid_label_info = $2::jsonb,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, canonicalJson(nextInfo)],
    )
  ).rows[0]!;

  await audit(db, actor, "verify_prepaid_seller_label", "outbound_pick_pack_job", String(job.id), {
    verified: input.verified,
    note: input.note,
  });
  const canCost = await resolveCanReadCost(db, actor);
  return loadJobFullDetail(db, updated, canCost);
}

export async function upsertPackCarton(db: DB, actor: Actor, jobId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = upsertCartonSchema.parse(rawInput ?? {});
  await lockPackingOrg(db, jobId);

  const job = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, String(job.warehouse_id));
  guard(
    !["cancelled", "superseded", "quoted_pending_payment"].includes(String(job.status)),
    "INVALID_STATE",
    `Cannot pack cartons while job is in state '${job.status}'.`,
    409,
  );

  const authorizedIds = (
    await db.query<{ item_id: string }>(
      `SELECT item_id FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`,
      [job.dispatch_batch_id],
    )
  ).rows.map((r) => r.item_id);

  const uniqueCartonItems = [...new Set(input.item_ids)];
  guard(
    uniqueCartonItems.length === input.item_ids.length &&
      uniqueCartonItems.every((id) => authorizedIds.includes(id)),
    "PACK_MISMATCH",
    "All carton items must be distinct members of the dispatch batch.",
    422,
  );

  // Check disjointness across other non-voided cartons in this job
  const otherCartons = (
    await db.query<{ id: string; item_ids: string[] }>(
      `SELECT id, item_ids FROM outbound_pick_pack_cartons
       WHERE job_id = $1 AND status <> 'voided' AND ($2::uuid IS NULL OR id <> $2)`,
      [job.id, input.carton_id ?? null],
    )
  ).rows;
  const usedElsewhere = new Set(otherCartons.flatMap((c) => c.item_ids));
  guard(
    !uniqueCartonItems.some((id) => usedElsewhere.has(id)),
    "ITEM_ALREADY_LOCKED_FOR_DISPATCH",
    "One or more items are already assigned to another active carton in this job.",
    409,
  );

  let tplRow: {
    id: string;
    length_cm: number;
    width_cm: number;
    height_cm: number;
    tare_weight_g: number;
    material_cost_cny_cents: number;
    material_sell_cny_cents: number;
  } | undefined;
  if (input.carton_template_id) {
    tplRow = (
      await db.query<{
        id: string;
        length_cm: number;
        width_cm: number;
        height_cm: number;
        tare_weight_g: number;
        material_cost_cny_cents: number;
        material_sell_cny_cents: number;
      }>(
        `SELECT id, length_cm::float8, width_cm::float8, height_cm::float8, tare_weight_g,
                material_cost_cny_cents, material_sell_cny_cents
         FROM packing_carton_templates
         WHERE id = $1 AND active = true AND (warehouse_id IS NULL OR warehouse_id = $2)`,
        [input.carton_template_id, job.warehouse_id],
      )
    ).rows[0];
    guard(tplRow, "NOT_FOUND", `Packing carton template '${input.carton_template_id}' not found.`, 404);
  }

  const lengthCm = input.length_cm ?? tplRow?.length_cm;
  const widthCm = input.width_cm ?? tplRow?.width_cm;
  const heightCm = input.height_cm ?? tplRow?.height_cm;
  const actualWeightG = input.actual_weight_g;
  if (!lengthCm || !widthCm || !heightCm || !actualWeightG) {
    throw new Problem(
      "PACK_MEASUREMENTS_REQUIRED",
      "Carton packing requires actual_weight_g and positive length_cm, width_cm, and height_cm.",
      422,
    );
  }

  const tareWeightG = input.tare_weight_g ?? tplRow?.tare_weight_g ?? 0;
  if(isPickup(job.exit_channel)) {
    guard(tplRow && (input.packing_material_cny_cents===undefined ||
      input.packing_material_cny_cents===tplRow.material_sell_cny_cents),"PICKUP_NOT_READY",
      "Select the current warehouse carton template. Pickup does not waive published material or handling fees.",409);
  }
  const materialSellCny = input.packing_material_cny_cents ?? tplRow?.material_sell_cny_cents ?? 0;
  const materialCostCny = input.packing_material_cost_cny_cents ?? tplRow?.material_cost_cny_cents ?? 0;
  const volumeCbm = Number(((lengthCm * widthCm * heightCm) / 1_000_000).toFixed(6));

  let savedCarton: Record<string, unknown>;
  if (input.carton_id) {
    const existing = (
      await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM outbound_pick_pack_cartons WHERE id = $1 AND job_id = $2 FOR UPDATE`,
        [input.carton_id, job.id],
      )
    ).rows[0];
    guard(existing && existing.status === "open", "INVALID_STATE", "Only open cartons can be reassigned.", 409);
    savedCarton = (
      await db.query<Record<string, unknown>>(
        `UPDATE outbound_pick_pack_cartons
         SET carton_template_id = $2,
             item_ids = $3::uuid[],
             actual_weight_g = $4,
             tare_weight_g = $5,
             length_cm = $6,
             width_cm = $7,
             height_cm = $8,
             volume_cbm = $9,
             weigh_source = $10,
             seal_photo_media_ids = $11::uuid[],
             packing_material_cny_cents = $12,
             packing_material_cost_cny_cents = $13,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          tplRow?.id ?? null,
          uniqueCartonItems,
          actualWeightG,
          tareWeightG,
          lengthCm,
          widthCm,
          heightCm,
          volumeCbm,
          input.weigh_source,
          input.seal_photo_media_ids ?? [],
          materialSellCny,
          materialCostCny,
        ],
      )
    ).rows[0]!;
    await db.query(
      `INSERT INTO outbound_pick_scan_events (
         job_id, batch_id, org_id, carton_id, event_type, scanned_code, note, actor_id
       ) VALUES ($1,$2,$3,$4,'carton_reassigned',$5,$6,$7)`,
      [job.id, job.dispatch_batch_id, job.org_id, existing.id, String(savedCarton.carton_no), `Items: ${uniqueCartonItems.length}`, actor.id],
    );
  } else {
    const nextIdxRow = (
      await db.query<{ n: number }>(
        `SELECT coalesce(max(carton_index), 0)::int + 1 AS n FROM outbound_pick_pack_cartons WHERE job_id = $1`,
        [job.id],
      )
    ).rows[0]!;
    const cartonId = uuid();
    const cartonNo = `OUT-${uuid().slice(0, 10).toUpperCase()}`;
    const internalLabelCode = `LBL-${cartonNo}`;
    savedCarton = (
      await db.query<Record<string, unknown>>(
        `INSERT INTO outbound_pick_pack_cartons (
           id, job_id, batch_id, org_id, carton_no, carton_index, carton_template_id,
           item_ids, actual_weight_g, tare_weight_g, length_cm, width_cm, height_cm, volume_cbm,
           weigh_source, seal_photo_media_ids, packing_material_cny_cents,
           packing_material_cost_cny_cents, internal_label_code, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid[],$9,$10,$11,$12,$13,$14,$15,$16::uuid[],$17,$18,$19,'open')
         RETURNING *`,
        [
          cartonId,
          job.id,
          job.dispatch_batch_id,
          job.org_id,
          cartonNo,
          nextIdxRow.n,
          tplRow?.id ?? null,
          uniqueCartonItems,
          actualWeightG,
          tareWeightG,
          lengthCm,
          widthCm,
          heightCm,
          volumeCbm,
          input.weigh_source,
          input.seal_photo_media_ids ?? [],
          materialSellCny,
          materialCostCny,
          internalLabelCode,
        ],
      )
    ).rows[0]!;
    await db.query(
      `INSERT INTO outbound_pick_scan_events (
         job_id, batch_id, org_id, carton_id, event_type, scanned_code, note, actor_id
       ) VALUES ($1,$2,$3,$4,'carton_assigned',$5,$6,$7)`,
      [job.id, job.dispatch_batch_id, job.org_id, cartonId, cartonNo, `Assigned ${uniqueCartonItems.length} item(s)`, actor.id],
    );
  }

  await resumeWarehousePacking(db,actor,job);
  await db.query(
    `UPDATE outbound_pick_pack_jobs
     SET status = CASE WHEN status IN ('pick_queued', 'picking', 'repack_required') THEN 'packing' ELSE status END,
         updated_at = now()
     WHERE id = $1`,
    [job.id],
  );

  const canCost = await resolveCanReadCost(db, actor);
  return { carton: sanitizeCostRow(savedCarton, canCost) };
}

export async function sealPackCarton(
  db: DB,
  actor: Actor,
  jobId: string,
  cartonId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = sealCartonSchema.parse(rawInput ?? {});

  const job = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, String(job.warehouse_id));
  guard(
    !["cancelled", "superseded", "quoted_pending_payment"].includes(String(job.status)),
    "INVALID_STATE",
    `Cannot seal cartons while job is in state '${job.status}'.`,
    409,
  );

  const carton = (
    await db.query<{
      id: string;
      status: string;
      carton_no: string;
      actual_weight_g: number;
      length_cm: number;
      width_cm: number;
      height_cm: number;
      weigh_source: string;
      seal_photo_media_ids: string[];
    }>(
      `SELECT id, status, carton_no, actual_weight_g, length_cm::float8, width_cm::float8, height_cm::float8,
              weigh_source, seal_photo_media_ids
       FROM outbound_pick_pack_cartons
       WHERE id = $1 AND job_id = $2
       FOR UPDATE`,
      [cartonId, job.id],
    )
  ).rows[0];
  guard(carton, "NOT_FOUND", `Carton '${cartonId}' not found.`, 404);
  guard(carton.status === "open", "INVALID_STATE", `Carton '${carton.carton_no}' is already ${carton.status}.`, 409);

  const finalWeight = input.actual_weight_g ?? carton.actual_weight_g;
  const finalL = input.length_cm ?? carton.length_cm;
  const finalW = input.width_cm ?? carton.width_cm;
  const finalH = input.height_cm ?? carton.height_cm;
  const finalVol = Number(((finalL * finalW * finalH) / 1_000_000).toFixed(6));

  if (finalWeight <= 0 || finalL <= 0 || finalW <= 0 || finalH <= 0) {
    throw new Problem(
      "PACK_MEASUREMENTS_REQUIRED",
      "Confirmed positive weight and dimensions are required to seal a carton.",
      422,
    );
  }

  const sealed = (
    await db.query<Record<string, unknown>>(
      `UPDATE outbound_pick_pack_cartons
       SET actual_weight_g = $2,
           length_cm = $3,
           width_cm = $4,
           height_cm = $5,
           volume_cbm = $6,
           weigh_source = $7,
           weigh_confirmed_at = now(),
           weigh_confirmed_by = $8,
           seal_photo_media_ids = $9::uuid[],
           status = 'sealed',
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        carton.id,
        finalWeight,
        finalL,
        finalW,
        finalH,
        finalVol,
        input.weigh_source ?? carton.weigh_source,
        actor.id,
        input.seal_photo_media_ids ?? carton.seal_photo_media_ids,
      ],
    )
  ).rows[0]!;

  await db.query(
    `INSERT INTO outbound_pick_scan_events (
       job_id, batch_id, org_id, carton_id, event_type, scanned_code, note, actor_id
     ) VALUES ($1,$2,$3,$4,'carton_sealed',$5,$6,$7)`,
    [job.id, job.dispatch_batch_id, job.org_id, carton.id, carton.carton_no, `Weight ${finalWeight}g`, actor.id],
  );

  // Check if all authorized items are covered by sealed cartons
  const authorizedIds = (
    await db.query<{ item_id: string }>(
      `SELECT item_id FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`,
      [job.dispatch_batch_id],
    )
  ).rows.map((r) => r.item_id);
  const allActiveCartons = (
    await db.query<{ status: string; item_ids: string[] }>(
      `SELECT status, item_ids FROM outbound_pick_pack_cartons WHERE job_id = $1 AND status <> 'voided'`,
      [job.id],
    )
  ).rows;
  const sealedItems = allActiveCartons.filter((c) => c.status === "sealed").flatMap((c) => c.item_ids);
  const allOpenGone = allActiveCartons.every((c) => c.status === "sealed");
  if (allOpenGone && sameItems(sealedItems, authorizedIds)) {
    await db.query(
      `UPDATE outbound_pick_pack_jobs SET status = 'weighed_ready_for_quote', updated_at = now() WHERE id = $1`,
      [job.id],
    );
  }

  const canCost = await resolveCanReadCost(db, actor);
  return { carton: sanitizeCostRow(sealed, canCost) };
}

export async function issueActualPackFormalQuote(db: DB, actor: Actor, jobId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "logistics.quote");
  const input = issuePackFormalQuoteSchema.parse(rawInput ?? {});

  const preOrg = (
    await db.query<{ org_id: string }>(`SELECT org_id FROM outbound_pick_pack_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  if (preOrg) {
    await lock(db, `org:${preOrg.org_id}`);
  }

  const job = (
    await db.query<{
      id: string;
      job_code: string;
      org_id: string;
      warehouse_id: string;
      dispatch_batch_id: string;
      exit_channel: ExitChannel;
      pre_report_exit_reason: PreReportExitReason | null;
      prepaid_label_info: Record<string, unknown> | null;
      address_snapshot_id: string | null;
      destination_snapshot: Record<string, unknown>;
      status: string;
      revision: number;
    }>(`SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id);
  guard(
    job.status === "weighed_ready_for_quote" || job.status === "packing",
    "PACKING_INCOMPLETE",
    `Pick-pack job '${job.job_code}' cannot be quoted in status '${job.status}'.`,
    409,
  );

  const authorizedIds = (
    await db.query<{ item_id: string }>(
      `SELECT item_id FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`,
      [job.dispatch_batch_id],
    )
  ).rows.map((r) => r.item_id);

  // Re-verify custody, order blocks & benchmark freezes before issuing formal quote
  await assertItemsOutsideQuarantine(db, authorizedIds, "ITEM_FROZEN_OR_BLOCKED");
  await assertItemNotFrozen(db, authorizedIds, "ITEM_FROZEN_OR_BLOCKED");
  const openBlock = (
    await db.query<{ reason: string }>(
      `SELECT ob.reason
       FROM order_line_item_links l
       JOIN order_lines ol ON ol.id = l.order_line_id
       JOIN order_blocks ob ON ob.order_id = ol.order_id AND ob.resolved_at IS NULL
         AND ${activeDispatchBlockSql("l.item_id")}
       WHERE l.item_id = ANY($1::uuid[]) AND l.unlinked_at IS NULL
       LIMIT 1`,
      [authorizedIds],
    )
  ).rows[0];
  if (openBlock) {
    throw new Problem("ITEM_FROZEN_OR_BLOCKED", `Cannot issue formal quote while order has active block (${openBlock.reason}).`, 409);
  }

  const cartons = (
    await db.query<{
      id: string;
      carton_no: string;
      status: string;
      item_ids: string[];
      actual_weight_g: number;
      length_cm: number;
      width_cm: number;
      height_cm: number;
      volume_cbm: number;
      weigh_confirmed_at: string | null;
      packing_material_cny_cents: number;
      template_handling_sell_cny_cents: number;
    }>(
      `SELECT c.id, c.carton_no, c.status, c.item_ids, c.actual_weight_g,
              c.length_cm::float8, c.width_cm::float8, c.height_cm::float8, c.volume_cbm::float8,
              c.weigh_confirmed_at::text, c.packing_material_cny_cents,
              COALESCE(t.handling_sell_cny_cents, 0) AS template_handling_sell_cny_cents
       FROM outbound_pick_pack_cartons c
       LEFT JOIN packing_carton_templates t ON t.id = c.carton_template_id
       WHERE c.job_id = $1 AND c.status <> 'voided'
       ORDER BY c.carton_index ASC`,
      [job.id],
    )
  ).rows;

  if (cartons.length === 0 || cartons.some((c) => c.status !== "sealed")) {
    throw new Problem(
      "PACKING_INCOMPLETE",
      "Every active carton must be sealed with confirmed weight and dimensions before formal quoting.",
      409,
    );
  }
  const coveredItemIds = cartons.flatMap((c) => c.item_ids);
  if (!sameItems(coveredItemIds, authorizedIds)) {
    throw new Problem(
      "PACKING_INCOMPLETE",
      "Sealed cartons do not cover all authorized items in the dispatch batch.",
      409,
    );
  }
  if (cartons.some((c) => !c.weigh_confirmed_at || c.actual_weight_g <= 0 || c.length_cm <= 0 || c.width_cm <= 0 || c.height_cm <= 0)) {
    throw new Problem(
      "PACK_MEASUREMENTS_REQUIRED",
      "Confirmed positive weight and dimensions are required on every carton.",
      422,
    );
  }

  const batchRow = await one<{ revision: number }>(
    db,
    `SELECT revision FROM dispatch_batches WHERE id = $1 FOR UPDATE`,
    [job.dispatch_batch_id],
  );

  const totalMaterialCnyCents = cartons.reduce((sum, c) => sum + Number(c.packing_material_cny_cents ?? 0), 0);
  const totalTemplateHandlingCnyCents = cartons.reduce((sum, c) => sum + Number(c.template_handling_sell_cny_cents ?? 0), 0);
  const totalCartonFeesCnyCents = totalMaterialCnyCents + totalTemplateHandlingCnyCents;
  const destSnap = job.destination_snapshot as Record<string, string | undefined>;
  const parcelInputs = cartons.map((c) => ({
    parcel_label: c.carton_no,
    item_ids: c.item_ids,
    weight_g: c.actual_weight_g,
    length_cm: c.length_cm,
    width_cm: c.width_cm,
    height_cm: c.height_cm,
  }));

  const pickup=isPickup(job.exit_channel) ? await currentPickup(db,job.id) : null;
  guard(!isPickup(job.exit_channel) || (pickup && sameItems(pickup.item_ids,coveredItemIds)),
    "PICKUP_AUTHORIZATION_REQUIRED","Check the accepted pickup and its items before quoting.",409);
  const isVerifiedPrepaidReturn = job.exit_channel === "return_to_seller" && Boolean(job.prepaid_label_info);
  if (isVerifiedPrepaidReturn) {
    const scope = await prepaidScope(db,job.id,job.prepaid_label_info!);
    guard(scope && scope === job.prepaid_label_info!.verified_scope_sha256,"PREPAID_LABEL_REVIEW_REQUIRED",
      "Reverify the seller label for the current carton and address. No freight has been billed.",409);
  }

  let quoteId: string;
  let quoteExpiresAt: string;
  let cnyPerUsdStr = "";
  let carrierFreightUsdCents = 0;
  let packingHandlingUsdCents = 0;
  let quoteResponse: Record<string, unknown>;

  if (isVerifiedPrepaidReturn || pickup) {
    // Verified label or customer-arranged pickup: $0 carrier freight, still converts carton material/handling via non-expired FX
    const latestFx = (
      await db.query<{ cny_per_usd: string }>(
        `SELECT cny_per_usd::text FROM freight_fx_rates
         WHERE pair = 'CNY_USD' AND status = 'active' AND effective_at <= now() AND expires_at > now()
         ORDER BY effective_at DESC LIMIT 1`,
      )
    ).rows[0];
    if (totalCartonFeesCnyCents > 0) {
      guard(latestFx, "FREIGHT_FX_UNAVAILABLE", "No active non-expired CNY_USD exchange rate is available.", 422);
      cnyPerUsdStr = latestFx.cny_per_usd;
      packingHandlingUsdCents = Math.max(1, convertCnyCentsToUsdCents(totalCartonFeesCnyCents, cnyPerUsdStr));
    } else if (latestFx) {
      cnyPerUsdStr = latestFx.cny_per_usd;
    }

    const nextQuoteRev = (
      await one<{ n: number }>(
        db,
        `SELECT coalesce(max(revision), 0)::int + 1 AS n FROM dispatch_quote_versions WHERE batch_id = $1`,
        [job.dispatch_batch_id],
      )
    ).n;
    const nextBatchRev = Math.max(batchRow.revision + 1, nextQuoteRev);
    const validity=pickup ? await newQuoteValidity(db,"dispatch") : null;
    quoteExpiresAt = validity ? validity.expires_at.toISOString() : new Date(Math.min(Date.now() + 72 * 3_600_000,
      Date.parse(String(job.prepaid_label_info!.return_deadline_at)))).toISOString();

    const dq = await one<{ quote_id: string; revision: number; amount_cents: number }>(
      db,
      `INSERT INTO dispatch_quote_versions (
         batch_id, revision, snapshot, amount_cents, expires_at
       ) VALUES ($1,$2,$3::jsonb,$4,$5)
       RETURNING id AS quote_id, revision, amount_cents`,
      [
        job.dispatch_batch_id,
        nextBatchRev,
        canonicalJson({
          billing_mode: pickup ? "authorized_pickup" : "prepaid_seller_label",
          ...(pickup ? {pickup_job_id:job.id,warehouse_id:job.warehouse_id,pickup_channel:job.exit_channel,
            pickup_items:pickup.item_ids,validity:validity!.snapshot} : {}),
          sell_cny_cents: totalCartonFeesCnyCents,
          sell_usd_cents: packingHandlingUsdCents,
          carrier_freight_usd_cents: 0,
          packing_material_cny_cents: totalMaterialCnyCents,
          carton_handling_cny_cents: totalTemplateHandlingCnyCents,
          cny_per_usd: cnyPerUsdStr || null,
          destination: job.destination_snapshot,
          prepaid_label_info: job.prepaid_label_info,
          parcels: cartons.map((c) => ({
            ...(pickup ? {carton_id:c.id} : {}),
            parcel_label: c.carton_no,
            item_ids: c.item_ids,
            weight_g: c.actual_weight_g,
            amount_cents: 0,
          })),
          expires_at: quoteExpiresAt,
        }),
        packingHandlingUsdCents,
        quoteExpiresAt,
      ],
    );
    await db.query(`UPDATE dispatch_batches SET state = 'quoted', revision = $2 WHERE id = $1`, [
      job.dispatch_batch_id,
      nextBatchRev,
    ]);
    quoteId = dq.quote_id;
    quoteResponse = {
      quote_id: dq.quote_id,
      revision: dq.revision,
      amount_cents: dq.amount_cents,
      carrier_freight_usd_cents: 0,
      packing_handling_usd_cents: packingHandlingUsdCents,
      prepaid_seller_label: isVerifiedPrepaidReturn,
      ...(pickup ? {customer_arranged_pickup:true} : {}),
      expires_at: quoteExpiresAt,
    };
  } else {
    const issued = (await issueFormalDispatchFreightQuote(db, actor, job.dispatch_batch_id, {
      revision: batchRow.revision,
      template_id: input.template_id,
      template_version_id: input.template_version_id,
      address_snapshot_id: job.address_snapshot_id ?? undefined,
      province_id: input.province_id ?? destSnap.province_id,
      prefecture_id: input.prefecture_id ?? destSnap.prefecture_id,
      county_id: input.county_id ?? destSnap.county_id,
      township_id: input.township_id ?? destSnap.township_id,
      pickup_requested:
        job.exit_channel === "customer_courier_pickup" || job.exit_channel === "forwarder_pickup",
      self_pickup_requested: job.exit_channel === "customer_self_pickup",
      parcels: parcelInputs,
    })) as Record<string, any>;

    quoteId = String(issued.quote_id);
    quoteExpiresAt = String(issued.expires_at);
    cnyPerUsdStr = String(issued.cny_per_usd ?? "");

    const fees = (issued.breakdown?.fees ?? {}) as Record<string, unknown>;
    const handlingUsd = Number(fees.handling_fee_sell_usd_cents ?? 0);
    const totalQuoteUsd = Number(issued.sell_usd_cents ?? issued.amount_cents ?? 0);
    const cartonFeeUsd =
      totalCartonFeesCnyCents > 0
        ? (guard(cnyPerUsdStr.length > 0, "FREIGHT_FX_UNAVAILABLE", "Exchange rate missing on quote.", 422),
          Math.max(1, convertCnyCentsToUsdCents(totalCartonFeesCnyCents, cnyPerUsdStr)))
        : 0;

    packingHandlingUsdCents = Math.max(0, handlingUsd + cartonFeeUsd);
    carrierFreightUsdCents = Math.max(0, totalQuoteUsd - handlingUsd);
    quoteResponse = {
      ...issued,
      carrier_freight_usd_cents: carrierFreightUsdCents,
      packing_handling_usd_cents: packingHandlingUsdCents,
    };
  }

  const boundary = await prepareOutboundStorage(db,job.org_id,job.dispatch_batch_id);
  const overdueClocks = await openStorageLedgers(db,{orgId:job.org_id,itemIds:boundary.itemIds});
  for (const c of overdueClocks) {
    assertStorageLedgerVerified(c);
    if (c.net_cents>0) await materializeStorageObligationsForClock(db,actor,c.clock_id);
  }

  // Create recomputable receivable obligations
  const createdReceivables: Array<Record<string, unknown>> = [];
  const freightPurpose = job.exit_channel === "return_to_seller" ? "seller_return" : "domestic_freight";

  if (carrierFreightUsdCents > 0) {
    const rec = await createReceivableObligation(db, actor, {
      org_id: job.org_id,
      purpose: freightPurpose,
      currency: "USD",
      amount_cents: carrierFreightUsdCents,
      rework_zero_fee: false,
      dispatch_batch_id: job.dispatch_batch_id,
      quote_version_id: quoteId,
      quote_expires_at: quoteExpiresAt,
      source_ref_type: "dispatch_pack_freight",
      source_ref_id: `${quoteId}:freight`,
      rate_policy_snapshot: {
        job_id: job.id,
        job_code: job.job_code,
        exit_channel: job.exit_channel,
        cny_per_usd: cnyPerUsdStr || null,
        carton_count: cartons.length,
        total_actual_weight_g: cartons.reduce((s, c) => s + c.actual_weight_g, 0),
      },
      description_en: `Formal outbound freight for ${job.job_code} (${cartons.length} carton(s))`,
      description_zh: `正式出库运费 ${job.job_code}（${cartons.length} 箱）`,
    });
    createdReceivables.push(rec);
  }

  if (packingHandlingUsdCents > 0) {
    const recPack = await createReceivableObligation(db, actor, {
      org_id: job.org_id,
      purpose: "packing_handling",
      currency: "USD",
      amount_cents: packingHandlingUsdCents,
      rework_zero_fee: false,
      dispatch_batch_id: job.dispatch_batch_id,
      quote_version_id: quoteId,
      quote_expires_at: quoteExpiresAt,
      source_ref_type: "dispatch_pack_material_handling",
      source_ref_id: `${quoteId}:packing`,
      rate_policy_snapshot: {
        job_id: job.id,
        job_code: job.job_code,
        packing_material_cny_cents: totalMaterialCnyCents,
        carton_handling_cny_cents: totalTemplateHandlingCnyCents,
        cny_per_usd: cnyPerUsdStr || null,
      },
      description_en: `Packing material & handling fee for ${job.job_code}`,
      description_zh: `包装耗材及操作费 ${job.job_code}`,
    });
    createdReceivables.push(recPack);
  }

  const receivableIds = createdReceivables.map((r) => String(r.id));
  const updatedJob = (
    await db.query<Record<string, unknown>>(
      `UPDATE outbound_pick_pack_jobs
       SET status = 'quoted_pending_payment',
           active_quote_version_id = $2,
           active_receivable_ids = $3::uuid[],
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, quoteId, receivableIds],
    )
  ).rows[0]!;

  await syncOutboundJobRelease(db, { job_id: job.id, org_id: job.org_id },actor);
  createdReceivables.push(...await openStorageForBatch(db, job.org_id, job.dispatch_batch_id));
  await audit(db, actor, "issue_actual_pack_formal_quote", "outbound_pick_pack_job", job.id, {
    job_code: job.job_code,
    quote_id: quoteId,
    receivable_ids: receivableIds,
    carrier_freight_usd_cents: carrierFreightUsdCents,
    packing_handling_usd_cents: packingHandlingUsdCents,
  });

  return {
    job: packingSummary(updatedJob),
    quote: quoteResponse,
    receivables: createdReceivables,
  };
}

async function supersedePackObligations(
  db: DB, actor: Actor, job: {active_receivable_ids: string[]}, input: {reason: string},
) {
  // Check active receivables and linked statements before allowing repack/re-quote
  if (job.active_receivable_ids.length > 0) {
    const recs = (
      await db.query<{ id: string; state: string }>(
        `SELECT id, state FROM receivable_obligations WHERE id = ANY($1::uuid[]) FOR UPDATE`,
        [job.active_receivable_ids],
      )
    ).rows;
    if (
      recs.some((r) =>
        ["processing", "partially_paid", "paid", "refunding", "partially_refunded", "disputed"].includes(r.state),
      )
    ) {
      throw new Problem(
        "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID",
        "Cannot invalidate or repack an outbound quote while payment or refund is in progress, paid, or disputed.",
        409,
      );
    }

    const linkedStmts = (
      await db.query<{ id: string; state: string }>(
        `SELECT bs.id, bs.state
         FROM billing_statements bs
         WHERE EXISTS (
           SELECT 1 FROM billing_statement_items bsi
           WHERE bsi.statement_id = bs.id AND bsi.obligation_id = ANY($1::uuid[])
         )
         FOR UPDATE OF bs`,
        [job.active_receivable_ids],
      )
    ).rows;
    if (linkedStmts.some((s) => ["processing", "paid", "partially_refunded", "disputed"].includes(s.state))) {
      throw new Problem(
        "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID",
        "Cannot invalidate a consolidated billing statement while payment is processing, settled, or disputed.",
        409,
      );
    }

    const stmtIds = linkedStmts.map((s) => s.id);
    if (stmtIds.length > 0) {
      const blockingIntents = (
        await db.query<{ id: string }>(
          `SELECT id FROM billing_payment_intents
           WHERE statement_id = ANY($1::uuid[])
             AND (
               state IN ('processing', 'succeeded', 'partially_refunded', 'refunded')
               OR manual_state IN ('receipt_recorded', 'underpaid', 'overpaid', 'verified')
             )
           LIMIT 1`,
          [stmtIds],
        )
      ).rows[0];
      if (blockingIntents) {
        throw new Problem(
          "DISPATCH_PAYMENT_IN_PROGRESS_OR_PAID",
          "Cannot invalidate a consolidated billing statement with an active or recorded payment attempt.",
          409,
        );
      }
      await db.query(
        `UPDATE billing_payment_intents
         SET state = 'canceled', updated_at = now()
         WHERE statement_id = ANY($1::uuid[]) AND state = 'requires_payment'`,
        [stmtIds],
      );
    }

    for (const s of linkedStmts) {
      if (s.state === "open") {
        await db.query(`UPDATE billing_statements SET state = 'superseded', updated_at = now() WHERE id = $1`, [s.id]);
        await db.query(
          `UPDATE billing_statement_items SET is_active = false WHERE statement_id = $1 AND is_active = true`,
          [s.id],
        );
        await invalidatePaymentLinksAndRemindersForStatement(db, s.id, "superseded", {
          actorId: actor.id,
          reason: `repack:${input.reason}`,
        });
      }
    }

    await db.query(
      `UPDATE receivable_obligations
       SET state = 'superseded',
           voided_at = COALESCE(voided_at, now()),
           void_reason = $2,
           updated_at = now()
       WHERE id = ANY($1::uuid[])
         AND state IN ('estimated', 'pending_confirmation', 'open', 'failed', 'expired')`,
      [job.active_receivable_ids, input.reason.slice(0, 500)],
    );
  }
}

// Called only by amendDispatchBatch after org/batch membership and revision
// checks, before released_at is set. Removing an item is NOT a shipment.
export async function amendCustomerPacking(
  db: DB, actor: Actor, job: {id: string; org_id: string; dispatch_batch_id: string; active_receivable_ids: string[]},
  change: {remove: string[]; destination: Record<string, unknown> | null; snapshotId: string | null;
    reason: string; cancelled: boolean},
) {
  const booking=(await db.query("SELECT exit_channel,created_by FROM outbound_pick_pack_jobs WHERE id=$1",[job.id])).rows[0];
  guard(!isPickup(booking?.exit_channel) || (change.cancelled && !change.destination && actor.id===booking.created_by),
    "PICKUP_APPOINTMENT_INVALID","Only the customer who booked this pickup can cancel the whole request.",409);
  const early=await db.query("SELECT request_id FROM pre_report_exit_dispatches WHERE batch_id=$1 ORDER BY revision DESC LIMIT 1",[job.dispatch_batch_id]);
  guard(!early.rowCount || change.cancelled,"PRE_REPORT_EXIT_INVALID",
    "Cancel this request or have a new address and item selection reviewed.",409);
  const liveBooking = await db.query(
    "SELECT 1 FROM outbound_carton_dispatches WHERE job_id=$1 AND dispatch_state<>'booking_cancelled' LIMIT 1",
    [job.id]);
  guard(!liveBooking.rowCount,"BATCH_UNAVAILABLE","Cancel the carrier booking before changing the request.",409);
  await supersedePackObligations(db,actor,job,change);
  const boundary = await prepareOutboundStorage(db,job.org_id,job.dispatch_batch_id);
  await setOutboundStoragePhase(db,boundary,"customer",actor.id);
  await db.query(
    "UPDATE outbound_pick_pack_cartons SET status='voided', updated_at=now() WHERE job_id=$1 AND status IN ('open','sealed')",
    [job.id]);
  const removed = await db.query(
    `UPDATE disposition_requests d SET state='cancelled',revision=revision+1 FROM dispatch_batch_items bi
       WHERE d.id=bi.disposition_id AND d.org_id=$2 AND d.state='requested'
         AND bi.batch_id=$1 AND bi.item_id=ANY($3::uuid[]) AND bi.released_at IS NULL`,
    [job.dispatch_batch_id,job.org_id,change.remove]);
  guard(removed.rowCount === change.remove.length,"BATCH_UNAVAILABLE","A selected item is no longer cancellable.",409);
  await db.query(
    `UPDATE outbound_pick_pack_jobs SET status=$2,
         address_snapshot_id=CASE WHEN $3::jsonb IS NULL THEN address_snapshot_id ELSE $4 END,
         destination_snapshot=COALESCE($3::jsonb,destination_snapshot),
         prepaid_label_info=prepaid_label_info || '{"verified":false,"status":"reverification_required"}'::jsonb,
         active_quote_version_id=NULL,active_receivable_ids='{}'::uuid[],revision=revision+1,updated_at=now()
       WHERE id=$1`,
    [job.id,change.cancelled ? "cancelled" : "repack_required",
     change.destination ? canonicalJson(change.destination) : null,change.snapshotId]);
  if(early.rows[0] && change.cancelled)await retireExitTicket(db,actor,early.rows[0].request_id,job.org_id,"cancelled");
  await audit(db,actor,"amend_customer_packing","outbound_pick_pack_job",job.id,{
    batch_id:job.dispatch_batch_id,removed_item_ids:change.remove,cancelled:change.cancelled,
    destination_changed:Boolean(change.destination),reason:change.reason,
  });
}

export async function reopenPackForRepackOrAddressChange(
  db: DB,
  actor: Actor,
  jobId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const input = reopenRepackSchema.parse(rawInput ?? {});

  const preOrg = (
    await db.query<{ org_id: string }>(`SELECT org_id FROM outbound_pick_pack_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  if (preOrg) {
    await lock(db, `org:${preOrg.org_id}`);
  }

  const job = (
    await db.query<{
      id: string;
      job_code: string;
      org_id: string;
      warehouse_id: string;
      dispatch_batch_id: string;
      exit_channel: ExitChannel;
      pre_report_exit_reason:string|null;
      address_snapshot_id: string | null;
      destination_snapshot: Record<string, unknown>;
      active_quote_version_id: string | null;
      active_receivable_ids: string[];
      revision: number;
      status: string;
    }>(`SELECT * FROM outbound_pick_pack_jobs WHERE id = $1 FOR UPDATE`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id);
  guard(
    !["cancelled", "superseded"].includes(job.status),
    "INVALID_STATE",
    `Cannot reopen terminal pick-pack job (${job.status}).`,
    409,
  );
  const remainingBatchItems = await one<{ cnt: number }>(
    db,
    `SELECT count(*)::int AS cnt FROM dispatch_batch_items WHERE batch_id = $1 AND released_at IS NULL`,
    [job.dispatch_batch_id],
  );
  guard(
    remainingBatchItems.cnt > 0,
    "INVALID_STATE",
    "Cannot reopen a pick-pack job after all items have been handed over.",
    409,
  );
  const alreadyReleasedOrHanded = await one<{ released_cnt: number; handed_cnt: number }>(
    db,
    `SELECT
       (SELECT count(*)::int FROM dispatch_batch_items bi JOIN disposition_requests d ON d.id=bi.disposition_id
         WHERE bi.batch_id=$1 AND bi.released_at IS NOT NULL AND d.state<>'cancelled') AS released_cnt,
       (SELECT count(*)::int FROM outbound_carton_dispatches WHERE job_id = $2 AND dispatch_state IN ('handed_over', 'return_received')) AS handed_cnt`,
    [job.dispatch_batch_id, jobId],
  );
  guard(
    alreadyReleasedOrHanded.released_cnt === 0 && alreadyReleasedOrHanded.handed_cnt === 0,
    "INVALID_STATE",
    "Cannot reopen a pick-pack job once one or more cartons have been physically handed over.",
    409,
  );

  await supersedePackObligations(db,actor,job,input);

  guard(!isPickup(job.exit_channel) || !(input.new_address_book_id || input.new_address_snapshot_id || input.new_destination),
    "PICKUP_APPOINTMENT_INVALID","A pickup cannot be changed to another destination.",409);
  let nextAddressSnapshotId = job.address_snapshot_id;
  let nextDestination = job.destination_snapshot;
  const legacyAction = mapExitChannelToLegacyAction(job.exit_channel);
  if (input.new_address_book_id || input.new_address_snapshot_id) {
    await checkCurrentAddressSelection(db,job.org_id,input.new_address_book_id,input.new_address_snapshot_id);
    const resolved = await resolveAddressForDispatch(db, job.org_id, legacyAction, {
      address_book_id: input.new_address_book_id,
      address_snapshot_id: input.new_address_snapshot_id,
    });
    nextAddressSnapshotId = resolved.address_snapshot_id;
    nextDestination = resolved.destination;
    await db.query(
      `UPDATE dispatch_batches
       SET address_snapshot_id = $2, destination_snapshot = $3::jsonb
       WHERE id = $1`,
      [job.dispatch_batch_id, nextAddressSnapshotId, canonicalJson(nextDestination)],
    );
  } else if (input.new_destination) {
    nextAddressSnapshotId = null;
    nextDestination = {
      recipient: input.new_destination.recipient,
      phone: input.new_destination.phone,
      address: input.new_destination.address,
      ...(input.new_destination.member_code ? { member_code: input.new_destination.member_code } : {}),
      ...(input.new_destination.province_id ? { province_id: input.new_destination.province_id } : {}),
      ...(input.new_destination.prefecture_id ? { prefecture_id: input.new_destination.prefecture_id } : {}),
      ...(input.new_destination.county_id ? { county_id: input.new_destination.county_id } : {}),
      ...(input.new_destination.township_id ? { township_id: input.new_destination.township_id } : {}),
    };
    await db.query(
      `UPDATE dispatch_batches
       SET address_snapshot_id = NULL, destination_snapshot = $2::jsonb
       WHERE id = $1`,
      [job.dispatch_batch_id, canonicalJson(nextDestination)],
    );
  }

  if(job.pre_report_exit_reason && (input.new_address_book_id || input.new_address_snapshot_id || input.new_destination)) {
    const {rows}=await db.query<{item_id:string}>(
      "SELECT item_id FROM dispatch_batch_items WHERE batch_id=$1 AND released_at IS NULL ORDER BY item_id",
      [job.dispatch_batch_id]);
    await bindExitToBatch(db,actor,input.exit_request_id,{
      orgId:job.org_id,warehouseId:job.warehouse_id,itemIds:rows.map(r=>r.item_id),
      reason:job.pre_report_exit_reason,channel:job.exit_channel,destination:nextDestination,batchId:job.dispatch_batch_id,
    });
  }
  await db.query(
    `UPDATE outbound_pick_pack_cartons
     SET status = 'voided', updated_at = now()
     WHERE job_id = $1 AND status IN ('open', 'sealed')`,
    [job.id],
  );
  await db.query(
    `UPDATE outbound_carton_dispatches
     SET dispatch_state = 'booking_cancelled',
         external_cancel_notice = 'Released on repack/address-change reopen; voided carton waybill lock cleared.',
         cancelled_at = now(),
         cancelled_by = $2,
         revision = revision + 1,
         updated_at = now()
     WHERE job_id = $1
       AND dispatch_state NOT IN ('handed_over', 'return_received', 'booking_cancelled')`,
    [job.id, actor.id],
  );
  await db.query(
    `UPDATE dispatch_batches SET state = 'confirmed', revision = revision + 1 WHERE id = $1`,
    [job.dispatch_batch_id],
  );

  const updatedJob = (
    await db.query<Record<string, unknown>>(
      `UPDATE outbound_pick_pack_jobs
       SET status = 'repack_required',
           prepaid_label_info = prepaid_label_info || '{"verified":false,"status":"reverification_required"}'::jsonb,
           address_snapshot_id = $2,
           destination_snapshot = $3::jsonb,
           active_quote_version_id = NULL,
           active_receivable_ids = '{}'::uuid[],
           revision = revision + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [job.id, nextAddressSnapshotId, canonicalJson(nextDestination)],
    )
  ).rows[0]!;

  await db.query(
    `INSERT INTO outbound_pick_scan_events (
       job_id, batch_id, org_id, event_type, scanned_code, note, actor_id
     ) VALUES ($1,$2,$3,'repack_reset',$4,$5,$6)`,
    [job.id, job.dispatch_batch_id, job.org_id, job.job_code, input.reason, actor.id],
  );

  const customerChange = input.new_address_book_id || input.new_address_snapshot_id || input.new_destination;
  await setOutboundStoragePhase(db,await prepareOutboundStorage(db, job.org_id,job.dispatch_batch_id),
    customerChange ? "customer" : "packing",actor.id);
  await audit(db, actor, "reopen_pack_for_repack_or_address_change", "outbound_pick_pack_job", job.id, {
    job_code: job.job_code,
    reason: input.reason,
  });

  const canCost = await resolveCanReadCost(db, actor);
  return loadJobFullDetail(db, updatedJob, canCost);
}

export type OutboundReleaseBlocker = {
  code: string;
  message: string;
  detail?: Record<string, unknown>;
};

export type OutboundReleaseEligibilityResult = {
  eligible: boolean;
  job_id: string;
  job_code: string;
  dispatch_batch_id: string;
  dispatch_batch_state: string;
  job_status: string;
  active_quote_version_id: string | null;
  required_obligation_ids: string[];
  unpaid_obligation_ids: string[];
  disputed_obligation_ids: string[];
  refunded_obligation_ids: string[];
  new_unpaid_item_obligation_ids: string[];
  sealed_carton_count: number;
  remaining_item_count: number;
  handed_over_item_count: number;
  blockers: OutboundReleaseBlocker[];
};

export async function evaluateOutboundJobReleaseEligibility(
  db: DB,
  jobId: string,
  opts?: { lockRows?: boolean },
): Promise<OutboundReleaseEligibilityResult> {
  if (opts?.lockRows) await lockPackingOrg(db,jobId);
  const lockSuffix = opts?.lockRows ? " FOR UPDATE" : "";
  const job = (
    await db.query<{
      id: string;
      job_code: string;
      exit_channel:string;
      pre_report_exit_reason:string|null;
      org_id: string;
      warehouse_id: string;
      dispatch_batch_id: string;
      status: string;
      active_quote_version_id: string | null;
      active_receivable_ids: string[];
      prepaid_label_info: Record<string, unknown> | null;
    }>(`SELECT * FROM outbound_pick_pack_jobs WHERE id = $1${lockSuffix}`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);

  const batch = await one<{ id: string; state: string; revision: number }>(
    db,
    `SELECT id, state, revision FROM dispatch_batches WHERE id = $1${lockSuffix}`,
    [job.dispatch_batch_id],
  );

  const batchItems = (
    await db.query<{ item_id: string; released_at: string | null; custody_state: string; identity_ok: boolean }>(
      `SELECT bi.item_id, bi.released_at::text, w.custody_state,
              (bi.org_id=j.org_id AND w.org_id=j.org_id AND d.org_id=j.org_id AND d.item_id=w.id
               AND (j.exit_channel NOT IN ('forwarder_pickup','customer_courier_pickup','customer_self_pickup') OR
                 (${itemWarehouseSql("sl","p")}=j.warehouse_id AND d.created_by=j.created_by
                  AND d.authorization_snapshot->>'exit_channel'=j.exit_channel AND d.destination=j.destination_snapshot))
               AND d.state='requested' AND (w.identity_state='identified' OR (
                 w.identity_state<>'quarantined' AND j.pre_report_exit_reason=d.authorization_snapshot->>'pre_report_exit_reason'
                 AND j.exit_channel=d.authorization_snapshot->>'exit_channel'
                 AND d.created_by=j.created_by AND d.authorization_snapshot->>'authorized_by'=j.created_by::text
                 AND pg_input_is_valid(d.authorization_snapshot->>'authorized_at','timestamptz')
                 AND ((j.pre_report_exit_reason='wrong_item_received' AND
                        (w.identity_state='mismatch' OR w.commission_state IN ('wrong_item_hold','unmatched_isolated','extra_overage')))
                   OR (j.pre_report_exit_reason='uncommissioned_item' AND
                        (w.commission_state IN ('uncommissioned','extra_overage','wrong_item_hold','unmatched_isolated') OR
                          NOT EXISTS (SELECT 1 FROM order_line_item_links l WHERE l.item_id=w.id AND l.unlinked_at IS NULL)))
                   OR (j.pre_report_exit_reason='over_received_surplus' AND w.commission_state IN ('extra_overage','uncommissioned')))
               ))) AS identity_ok
       FROM dispatch_batch_items bi
       JOIN outbound_pick_pack_jobs j ON j.dispatch_batch_id=bi.batch_id AND j.id=$2
       JOIN warehouse_items w ON w.id=bi.item_id
       JOIN disposition_requests d ON d.id=bi.disposition_id
       LEFT JOIN packages p ON p.id=w.package_id
       LEFT JOIN storage_locations sl ON sl.id=w.location_id
       WHERE bi.batch_id = $1 AND NOT (d.state='cancelled' AND bi.released_at IS NOT NULL)
       ORDER BY bi.item_id ASC${opts?.lockRows ? " FOR UPDATE OF w,d" : ""}`,
      [job.dispatch_batch_id,job.id],
    )
  ).rows;

  const remainingItemIds = batchItems.filter((r) => !r.released_at).map((r) => r.item_id);
  const handedOverCount = batchItems.filter((r) => Boolean(r.released_at)).length;

  const cartons = (
    await db.query<{ id: string; status: string; item_ids: string[] }>(
      `SELECT id, status, item_ids
       FROM outbound_pick_pack_cartons
       WHERE job_id = $1 AND status <> 'voided'`,
      [job.id],
    )
  ).rows;
  const sealedCartons = cartons.filter((c) => c.status === "sealed");
  const sealedItemSet = new Set(sealedCartons.flatMap((c) => c.item_ids ?? []));

  const blockers: OutboundReleaseBlocker[] = [];
  if(job.pre_report_exit_reason && remainingItemIds.length && !(await validBoundExit(db,jobId,remainingItemIds))) {
    blockers.push({code:"PRE_REPORT_EXIT_INVALID",message:"Confirm the reviewed items, destination and exit authority."});
  }
  const unpaidObligationIds: string[] = [];
  const disputedObligationIds: string[] = [];
  const refundedObligationIds: string[] = [];
  const newUnpaidItemObligationIds: string[] = [];
  const reqObIds = [...(job.active_receivable_ids ?? [])];
  const allRelevantObIds = new Set<string>(reqObIds);

  if (job.status !== "quoted_pending_payment" || !job.active_quote_version_id) {
    blockers.push({
      code: "PACKING_OR_QUOTE_NOT_READY",
      message: `Pick-pack job '${job.job_code}' in status '${job.status}' does not have an active formal quote.`,
      detail: { job_status: job.status, active_quote_version_id: job.active_quote_version_id },
    });
  }

  if (job.active_quote_version_id && remainingItemIds.length &&
      (await unmarkedOutboundClocks(db,job.org_id,job.dispatch_batch_id,false)).length) {
    blockers.push({code:"HANDOVER_EVIDENCE_REQUIRED",message:"Verify the original custody, quote and settlement intervals before release."});
  }
  let validZeroPrepaid = false;
  let validZeroPickup = false;
  if (job.active_quote_version_id && remainingItemIds.length) {
    const q = (await db.query<{ amount_cents: number; mode: string; current_label: boolean; valid: boolean; snapshot: Record<string,unknown> }>(
      `SELECT amount_cents, snapshot, snapshot->>'billing_mode' AS mode,
         (snapshot->'prepaid_label_info')=$3::jsonb AS current_label,
         (expires_at>clock_timestamp() OR EXISTS (
           SELECT 1 FROM audit_events e WHERE e.entity_id=$4 AND e.actor_type='staff'
             AND e.action='revalidate_prepaid_for_handover' AND e.at>=q.expires_at
             AND e.after->>'quote_id'=q.id::text AND e.after->>'scope'=q.snapshot->'prepaid_label_info'->>'verified_scope_sha256'
         )) AS valid
         FROM dispatch_quote_versions q WHERE id=$1 AND batch_id=$2`,
      [job.active_quote_version_id,job.dispatch_batch_id,job.prepaid_label_info,job.id],
    )).rows[0];
    if(isPickup(job.exit_channel) || q?.mode==="authorized_pickup") {
      const a=await currentPickup(db,job.id),s=q?.snapshot;
      const parcels=z.array(z.object({carton_id:z.uuid(),item_ids:z.array(z.uuid())})).safeParse(s?.parcels);
      const exact=Boolean(a && q?.mode==="authorized_pickup" && s.pickup_job_id===job.id &&
        s.warehouse_id===job.warehouse_id && s.pickup_channel===job.exit_channel && s.carrier_freight_usd_cents===0 &&
        s.sell_usd_cents===q.amount_cents && canonicalJson(s.pickup_items)===canonicalJson(a.item_ids) &&
        parcels.success && parcels.data.length===sealedCartons.length && sealedCartons.every(c=>
          parcels.data.some(p=>p.carton_id===c.id && sameItems(p.item_ids,c.item_ids))));
      validZeroPickup=exact && Number(q?.amount_cents)===0 && s.packing_material_cny_cents===0 && s.carton_handling_cny_cents===0;
      if(validZeroPickup && !q.valid && !(await db.query(`SELECT 1 FROM dispatch_quote_versions quote
        JOIN audit_events e ON e.entity_id=quote.batch_id AND e.action='outbound_dispatch_financially_unlocked'
          AND e.after->>'job_id'=$2 AND e.after->>'quote_id'=quote.id::text AND e.at<quote.expires_at
        WHERE quote.id=$1 AND quote.amount_cents=0`,[job.active_quote_version_id,job.id])).rowCount) {
        blockers.push({code:"QUOTE_EXPIRED",message:"Requote this pickup before the first financial release."});
      }
      if(!exact || (q?.amount_cents===0 && !validZeroPickup)) {
        blockers.push({code:"PICKUP_AUTHORIZATION_REQUIRED",message:"Check the original pickup, sealed cartons and formal quote."});
      }
    }
    if (q?.mode === "prepaid_seller_label" || job.prepaid_label_info) {
      const scope = job.prepaid_label_info && await prepaidScope(db,job.id,job.prepaid_label_info);
      // Expiry blocks physical release, not a second bill or resumption of
      // customer time on a previously verified zero-price shipment.
      validZeroPrepaid = Boolean(q?.mode === "prepaid_seller_label" && q.current_label &&
        Number(q.amount_cents) === 0 && job.prepaid_label_info?.verified && job.prepaid_label_info.verified_scope_sha256);
      if (!(scope && scope === job.prepaid_label_info?.verified_scope_sha256 &&
            q?.mode === "prepaid_seller_label" && q.current_label && q.valid)) {
        blockers.push({code:"PREPAID_LABEL_REVIEW_REQUIRED",message:"Check the current seller label, carton, quote and deadline."});
      }
    }
  }
  if (reqObIds.length === 0) {
    if (!validZeroPrepaid && !validZeroPickup) {
      blockers.push({
        code: "MISSING_DISPATCH_OBLIGATIONS",
        message: "Outbound dispatch release requires active billable receivable obligations or a verified $0 prepaid label or customer-arranged pickup quote.",
      });
    }
  } else {
    const reqObs = (
      await db.query<{
        id: string;
        purpose: string;
        state: string;
        applied_payment_intent_id: string | null;
        free_authorization: Record<string, unknown> | null;
        quote_expires_at: Date | null;
        voided_at: Date | null;
      }>(
        `SELECT id, purpose, state, applied_payment_intent_id, free_authorization, quote_expires_at, voided_at
         FROM receivable_obligations
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC${lockSuffix}`,
        [reqObIds],
      )
    ).rows;
    if (reqObs.length !== reqObIds.length) {
      blockers.push({
        code: "MISSING_DISPATCH_OBLIGATIONS",
        message: "One or more required pack receivable obligations are missing.",
      });
    }
    for (const ob of reqObs) {
      const settled =
        !ob.voided_at &&
        ob.state === "paid" &&
        (Boolean(ob.applied_payment_intent_id) || Boolean(ob.free_authorization));
      if (!settled) {
        if (ob.state === "disputed") {
          disputedObligationIds.push(ob.id);
          blockers.push({
            code: "DISPUTED_OBLIGATION_BLOCKS_DISPATCH",
            message: `Required obligation '${ob.id}' is disputed; handover blocked pending finance resolution.`,
            detail: { obligation_id: ob.id, purpose: ob.purpose },
          });
        } else if (ob.state === "refunded" || ob.state === "partially_refunded") {
          refundedObligationIds.push(ob.id);
          blockers.push({
            code: "REFUNDED_OBLIGATION_BLOCKS_DISPATCH",
            message: `Required obligation '${ob.id}' has state '${ob.state}'; dispatch re-locked.`,
            detail: { obligation_id: ob.id, purpose: ob.purpose, state: ob.state },
          });
        } else if (ob.quote_expires_at && ob.quote_expires_at.getTime() <= Date.now()) {
          unpaidObligationIds.push(ob.id);
          blockers.push({
            code: "QUOTE_EXPIRED",
            message: `Formal pack obligation '${ob.id}' quote expired before settlement.`,
            detail: { obligation_id: ob.id, purpose: ob.purpose },
          });
        } else {
          unpaidObligationIds.push(ob.id);
          blockers.push({
            code: "UNSETTLED_RECEIVABLE_BLOCKS_DISPATCH",
            message: `Required obligation '${ob.id}' (${ob.purpose}, state=${ob.state}) is unpaid and unwaived.`,
            detail: { obligation_id: ob.id, purpose: ob.purpose, state: ob.state },
          });
        }
      }
    }
  }

  // Also check any additional active obligations linked to this batch or its remaining un-handed-over items
  const extraObs = (
    await db.query<{
      id: string;
      purpose: string;
      state: string;
      applied_payment_intent_id: string | null;
      free_authorization: Record<string, unknown> | null;
      warehouse_item_id: string | null;
    }>(
      `SELECT id, purpose, state, applied_payment_intent_id, free_authorization, warehouse_item_id
       FROM receivable_obligations
       WHERE voided_at IS NULL
         AND state NOT IN ('cancelled', 'superseded')
         AND NOT (id = ANY($3::uuid[]))
         AND (
           dispatch_batch_id = $1
           OR (cardinality($2::uuid[]) > 0 AND warehouse_item_id = ANY($2::uuid[]))
         )
       ORDER BY id ASC${lockSuffix}`,
      [job.dispatch_batch_id, remainingItemIds, reqObIds],
    )
  ).rows;
  for (const ob of extraObs) {
    allRelevantObIds.add(ob.id);
    const settled = ob.state === "paid" && (Boolean(ob.applied_payment_intent_id) || Boolean(ob.free_authorization));
    if (!settled) {
      if (ob.state === "disputed") {
        disputedObligationIds.push(ob.id);
        blockers.push({
          code: "DISPUTED_OBLIGATION_BLOCKS_DISPATCH",
          message: `Linked item/batch obligation '${ob.id}' is disputed.`,
          detail: { obligation_id: ob.id, purpose: ob.purpose },
        });
      } else if (ob.state === "refunded" || ob.state === "partially_refunded") {
        refundedObligationIds.push(ob.id);
        blockers.push({
          code: "REFUNDED_OBLIGATION_BLOCKS_DISPATCH",
          message: `Linked item/batch obligation '${ob.id}' is in '${ob.state}' state.`,
          detail: { obligation_id: ob.id, purpose: ob.purpose },
        });
      } else {
        newUnpaidItemObligationIds.push(ob.id);
        blockers.push({
          code: "UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH",
          message: `Unsettled item/batch obligation '${ob.id}' (${ob.purpose}, state=${ob.state}) blocks outbound handover.`,
          detail: { obligation_id: ob.id, purpose: ob.purpose, warehouse_item_id: ob.warehouse_item_id },
        });
      }
    }
  }

  // Catch unmaterialized positive storage_fee_accruals on remaining items
  if (remainingItemIds.length > 0) {
    const ledgers = await openStorageLedgers(db,{orgId:job.org_id,itemIds:remainingItemIds});
    if (ledgers.some(c=>c.review)) blockers.push({
      code:"STORAGE_LEDGER_REVIEW_REQUIRED",message:"Verify the original waiting terms and storage adjustments before release.",
    });
    const unbilledStorage = ledgers.filter(c=>!c.review && c.net_cents>0)
      .map(c=>({warehouse_item_id:c.warehouse_item_id,unbilled_cents:c.net_cents}));
    if (unbilledStorage.length > 0) {
      blockers.push({
        code: "OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH",
        message: "Remaining items have unmaterialized overdue storage fee accruals that must be billed and settled or waived before handover.",
        detail: { items: unbilledStorage },
      });
    }

    const blockedOrders = (
      await db.query<{ order_id: string; reason: string }>(
        `SELECT DISTINCT ol.order_id, COALESCE(ob.reason, 'order_on_hold') AS reason
         FROM order_line_item_links l
         JOIN order_lines ol ON ol.id = l.order_line_id
         JOIN orders o ON o.id = ol.order_id
         LEFT JOIN order_blocks ob ON ob.order_id = o.id AND ob.resolved_at IS NULL
           AND ${activeDispatchBlockSql("l.item_id")}
         WHERE l.item_id = ANY($1::uuid[])
           AND l.unlinked_at IS NULL
           AND (o.state = 'on_hold' OR ob.id IS NOT NULL)
         LIMIT 5`,
        [remainingItemIds],
      )
    ).rows;
    if (blockedOrders.length > 0) {
      blockers.push({
        code: "ITEM_FROZEN_OR_BLOCKED",
        message: `Linked order has active hold or block (${blockedOrders[0]!.reason}).`,
        detail: { blocked_orders: blockedOrders },
      });
    }

    const itemHolds = (
      await db.query<{ id: string; quarantined: boolean; hold_reason: string | null }>(
        `SELECT w.id,
                (${itemQuarantineSql}) AS quarantined,
                (${itemHandlingHoldSql}) AS hold_reason
         FROM warehouse_items w
         WHERE w.id = ANY($1::uuid[])
           AND ((${itemQuarantineSql}) OR (${itemHandlingHoldSql}) IS NOT NULL)`,
        [remainingItemIds],
      )
    ).rows;
    if (itemHolds.length > 0) {
      blockers.push({
        code: "ITEM_FROZEN_OR_BLOCKED",
        message: "Remaining items are quarantined, restricted, or frozen under stocktake/incident review.",
        detail: { held_items: itemHolds },
      });
    }

    if (batchItems.some(r=>!r.released_at && !r.identity_ok)) {
      blockers.push({code:"ITEM_FROZEN_OR_BLOCKED",message:"Recheck item identity and the authorized exit before release."});
    }
    const badCustody = batchItems.filter((r) => !r.released_at && !["received", "stored"].includes(r.custody_state));
    const missingFromSealedCartons = remainingItemIds.filter((id) => !sealedItemSet.has(id));
    if (badCustody.length > 0 || sealedCartons.length === 0 || missingFromSealedCartons.length > 0) {
      blockers.push({
        code: "PACKING_INCOMPLETE",
        message: "Remaining outbound items must remain in warehouse custody and be packed in sealed cartons.",
        detail: {
          bad_custody_count: badCustody.length,
          sealed_carton_count: sealedCartons.length,
          missing_item_count: missingFromSealedCartons.length,
        },
      });
    }
  } else {
    blockers.push({
      code: "PACKING_OR_QUOTE_NOT_READY",
      message: "No un-handed-over items remain in this pick-pack job.",
    });
  }

  if (allRelevantObIds.size > 0) {
    const relevantIds = [...allRelevantObIds];
    const approvedRefundObs = (
      await db.query<{ obligation_id: string }>(
        `SELECT DISTINCT bra.obligation_id
         FROM billing_refund_allocations bra
         JOIN billing_refunds br ON br.id = bra.refund_id
         WHERE bra.obligation_id = ANY($1::uuid[]) AND br.state = 'approved'`,
        [relevantIds],
      )
    ).rows;
    for (const r of approvedRefundObs) {
      if (!refundedObligationIds.includes(r.obligation_id)) {
        refundedObligationIds.push(r.obligation_id);
        blockers.push({
          code: "REFUNDED_OBLIGATION_BLOCKS_DISPATCH",
          message: `Approved refund is pending execution for linked obligation '${r.obligation_id}'; dispatch re-locked.`,
          detail: { obligation_id: r.obligation_id },
        });
      }
    }

    const blockingDisputes = (
      await db.query<{ obligation_id: string; provider_dispute_id: string; state: string }>(
        `SELECT DISTINCT bpa.obligation_id, bd.provider_dispute_id, bd.state
         FROM billing_payment_allocations bpa
         JOIN billing_disputes bd ON bd.payment_intent_id = bpa.payment_intent_id
         WHERE bpa.obligation_id = ANY($1::uuid[])
           AND bd.state NOT IN ('won', 'warning_closed', 'resolved_by_staff')`,
        [relevantIds],
      )
    ).rows;
    for (const d of blockingDisputes) {
      if (!disputedObligationIds.includes(d.obligation_id)) {
        disputedObligationIds.push(d.obligation_id);
        blockers.push({
          code: "DISPUTED_OBLIGATION_BLOCKS_DISPATCH",
          message: `Linked payment dispute '${d.provider_dispute_id}' (${d.state}) blocks outbound handover.`,
          detail: { obligation_id: d.obligation_id, provider_dispute_id: d.provider_dispute_id, state: d.state },
        });
      }
    }
  }

  return {
    eligible: blockers.length === 0,
    job_id: job.id,
    job_code: job.job_code,
    dispatch_batch_id: job.dispatch_batch_id,
    dispatch_batch_state: batch.state,
    job_status: job.status,
    active_quote_version_id: job.active_quote_version_id,
    required_obligation_ids: [...allRelevantObIds],
    unpaid_obligation_ids: unpaidObligationIds,
    disputed_obligation_ids: disputedObligationIds,
    refunded_obligation_ids: refundedObligationIds,
    new_unpaid_item_obligation_ids: newUnpaidItemObligationIds,
    sealed_carton_count: sealedCartons.length,
    remaining_item_count: remainingItemIds.length,
    handed_over_item_count: handedOverCount,
    blockers,
  };
}

export async function settlementTimes(db:DB,params:{orgId:string;obligationIds:string[]}) {
  const times:(Date|null)[]=[];
  if (params.obligationIds.length) {
    const receipts = (await db.query<{ settled: Date | null }>(
      `SELECT CASE WHEN o.applied_payment_intent_id IS NOT NULL THEN (
           SELECT s.paid_at FROM billing_payment_allocations a
             JOIN billing_statements s ON s.id=a.statement_id AND s.applied_payment_intent_id=a.payment_intent_id
            WHERE a.payment_intent_id=o.applied_payment_intent_id AND a.obligation_id=o.id AND a.org_id=o.org_id
              AND a.currency=o.currency AND a.allocated_cents=o.amount_cents
         ) WHEN pg_input_is_valid(o.free_authorization->>'authorized_at','timestamptz')
           THEN (o.free_authorization->>'authorized_at')::timestamptz END AS settled
       FROM receivable_obligations o WHERE o.org_id=$1 AND o.id=ANY($2::uuid[])
         AND o.state='paid' AND o.voided_at IS NULL`,
      [params.orgId,params.obligationIds],
    )).rows;
    if (receipts.length !== params.obligationIds.length) times.push(null);
    times.push(...receipts.map(r=>r.settled));
  }
  return times;
}

// Replay only an unambiguous, one-quote paid history. A payment already
// recorded by finance must not be rolled back if old custody evidence is
// missing. The release evaluator will surface the remaining unmarked clock.
async function restorePaidPackingClocks(db:DB,orgId:string,jobId:string,batchId:string) {
  const older=await unmarkedOutboundClocks(db,orgId,batchId);
  if (!older.length) return true;
  const proof=(await db.query<{
    requested:Date;quoted:Date;unlocked:Date;obligations:string[];required:string[];zero_prepaid:boolean;
  }>(
    `SELECT req.at AS requested,quote.at AS quoted,unlock.at AS unlocked,
            unlock.after->'obligation_ids' AS obligations,j.active_receivable_ids AS required,
            q.amount_cents=0 AND q.snapshot->>'billing_mode'='prepaid_seller_label'
              AND (q.snapshot->'prepaid_label_info')=j.prepaid_label_info AS zero_prepaid
       FROM outbound_pick_pack_jobs j JOIN dispatch_quote_versions q
         ON q.id=j.active_quote_version_id AND q.batch_id=j.dispatch_batch_id
       JOIN audit_events req ON req.entity_id=j.id AND req.entity_type='outbound_pick_pack_job'
         AND req.action='create_cross_order_consolidation_plan' AND req.after->>'batch_id'=j.dispatch_batch_id::text
       JOIN audit_events quote ON quote.entity_id=j.id AND quote.entity_type='outbound_pick_pack_job'
         AND quote.action='issue_actual_pack_formal_quote' AND quote.actor_type='staff'
         AND quote.after->>'quote_id'=q.id::text AND quote.after->'receivable_ids'=to_jsonb(j.active_receivable_ids)
       JOIN audit_events unlock ON unlock.entity_id=j.dispatch_batch_id AND unlock.entity_type='dispatch_batches'
         AND unlock.action='outbound_dispatch_financially_unlocked' AND unlock.after->>'job_id'=j.id::text
      WHERE j.id=$1 AND j.org_id=$2 AND j.dispatch_batch_id=$3
        AND NOT EXISTS (SELECT 1 FROM dispatch_quote_versions other WHERE other.batch_id=q.batch_id AND other.id<>q.id)
        AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_id IN (j.id,j.dispatch_batch_id)
          AND e.action IN ('amend_dispatch_batch','reopen_pack_for_repack_or_address_change','outbound_dispatch_relocked'))`,
    [jobId,orgId,batchId])).rows;
  const p=proof[0];
  if (proof.length!==1 || !p || p.requested>p.quoted || p.quoted>p.unlocked ||
      !Array.isArray(p.obligations) || !p.obligations.every(id=>typeof id==="string" && z.string().uuid().safeParse(id).success) ||
      !p.required.every(id=>p.obligations.includes(id)) || (!p.required.length && !p.zero_prepaid) ||
      older.some(c=>c.free_started_at>p.requested)) return false;
  const receipts=await settlementTimes(db,{orgId,obligationIds:p.obligations});
  if (receipts.some(t=>!t || !Number.isFinite(t.getTime()) || t.getTime()>Date.now())) return false;
  // Processor time can have whole-second precision. Never start this hold
  // before the quote, or at the later time that a worker happens to run.
  const paidAt=new Date(Math.max(p.quoted.getTime(),...receipts.map(t=>t!.getTime())));
  const ids=older.map(c=>c.id);
  for (const [at,phase] of [[p.requested,"packing"],[p.quoted,"customer"],[paidAt,"handover"]] as const) {
    await setOutboundStoragePhase(db,await prepareOutboundStorage(db,orgId,batchId,ids,at),phase,null,
      phase==="handover" ? "restore_paid" : undefined);
  }
  return true;
}

export async function syncOutboundJobRelease(
  db: DB, row: { job_id: string; org_id: string }, actor: Actor | null = null,
): Promise<OutboundReleaseEligibilityResult> {
  await lock(db, "org:" + row.org_id);
  const jobId = row.job_id;
  const job = await one<{ status: string; dispatch_batch_id: string }>(
    db, "SELECT status,dispatch_batch_id FROM outbound_pick_pack_jobs WHERE id=$1 AND org_id=$2 FOR UPDATE",
    [jobId,row.org_id]);
  const batch = await one<{state:string}>(db,
    "SELECT state FROM dispatch_batches WHERE id=$1 AND org_id=$2 FOR UPDATE", [job.dispatch_batch_id,row.org_id]);
  const boundary = job.status === "quoted_pending_payment" && ["quoted","paid"].includes(batch.state) &&
    await restorePaidPackingClocks(db,row.org_id,jobId,job.dispatch_batch_id)
    ? await prepareOutboundStorage(db, row.org_id, job.dispatch_batch_id) : null;
  const verdict = await evaluateOutboundJobReleaseEligibility(db, jobId, { lockRows: true });
  if (verdict.eligible && verdict.dispatch_batch_state === "quoted") {
    await db.query(
      `UPDATE dispatch_batches SET state = 'paid', revision = revision + 1 WHERE id = $1 AND state = 'quoted'`,
      [verdict.dispatch_batch_id],
    );
    await audit(db, actor, "outbound_dispatch_financially_unlocked", "dispatch_batches", verdict.dispatch_batch_id, {
      job_id: verdict.job_id,
      quote_id:verdict.active_quote_version_id,
      obligation_ids: verdict.required_obligation_ids,
    });
    verdict.dispatch_batch_state = "paid";
  } else if (!verdict.eligible && verdict.dispatch_batch_state === "paid") {
    await db.query(
      `UPDATE dispatch_batches SET state = 'quoted', revision = revision + 1 WHERE id = $1 AND state = 'paid'`,
      [verdict.dispatch_batch_id],
    );
    await audit(db, actor, "outbound_dispatch_relocked", "dispatch_batches", verdict.dispatch_batch_id, {
      job_id: verdict.job_id,
      blockers: verdict.blockers,
    });
    verdict.dispatch_batch_state = "quoted";
  }
  if (boundary && verdict.remaining_item_count > 0) {
    // A warehouse freeze isn't an unpaid customer balance. Keep paid time
    // stopped while operations resolves it, but do relock physical release.
    const financial = verdict.blockers.filter(b =>
      !["ITEM_FROZEN_OR_BLOCKED","PACKING_INCOMPLETE","PREPAID_LABEL_REVIEW_REQUIRED","STORAGE_LEDGER_REVIEW_REQUIRED","PRE_REPORT_EXIT_INVALID","PICKUP_AUTHORIZATION_REQUIRED"].includes(b.code));
    // Only clocks individually restored from that paid history retain the
    // existing hold while finance resolves the missing pre-payment cycles.
    const storageOnly = financial.length>0 && financial.every(b=>b.code==="OVERDUE_STORAGE_UNPAID_BLOCKS_DISPATCH" ||
      (b.code==="UNPAID_NEW_OBLIGATIONS_BLOCK_DISPATCH" && b.detail?.purpose==="overdue_storage"));
    await setOutboundStoragePhase(db,boundary,financial.length ? "customer" : "handover",actor?.id ?? null,
      storageOnly ? "keep_paid" : undefined);
  }
  return verdict;
}

async function syncOutboundDispatchJobsList(
  db: DB,
  jobs: Array<{ job_id: string; org_id: string }>,
): Promise<OutboundReleaseEligibilityResult[]> {
  const synced: OutboundReleaseEligibilityResult[] = [];
  for (const row of jobs) synced.push(await syncOutboundJobRelease(db,row));
  return synced;
}

export async function syncOutboundDispatchBatchReleaseFromObligations(
  db: DB,
  affectedObligationIds: string[],
) {
  if (!affectedObligationIds.length) return [];
  const jobs = (
    await db.query<{ job_id: string; org_id: string }>(
      `SELECT DISTINCT j.id AS job_id, j.org_id
       FROM outbound_pick_pack_jobs j
       WHERE j.status NOT IN ('cancelled', 'superseded')
         AND EXISTS (
           SELECT 1 FROM receivable_obligations o
           WHERE o.id = ANY($1::uuid[])
             AND (
               o.id = ANY(j.active_receivable_ids)
               OR o.dispatch_batch_id = j.dispatch_batch_id
               OR EXISTS (
                 SELECT 1 FROM dispatch_batch_items bi
                 WHERE bi.batch_id = j.dispatch_batch_id
                   AND bi.released_at IS NULL
                   AND bi.item_id = o.warehouse_item_id
               )
             )
         )
       ORDER BY j.org_id, j.id ASC`,
      [affectedObligationIds],
    )
  ).rows;
  return syncOutboundDispatchJobsList(db, jobs);
}

export async function syncOutboundDispatchBatchReleaseFromItems(
  db: DB,
  itemIds: string[],
) {
  if (!itemIds.length) return [];
  const jobs = (
    await db.query<{ job_id: string; org_id: string }>(
      `SELECT DISTINCT j.id AS job_id, j.org_id
       FROM outbound_pick_pack_jobs j
       JOIN dispatch_batch_items bi ON bi.batch_id = j.dispatch_batch_id
       WHERE j.status NOT IN ('cancelled', 'superseded')
         AND bi.released_at IS NULL
         AND bi.item_id = ANY($1::uuid[])
       ORDER BY j.org_id, j.id ASC`,
      [itemIds],
    )
  ).rows;
  return syncOutboundDispatchJobsList(db, jobs);
}

export async function getOutboundJobReleaseEligibility(db: DB, actor: Actor, jobId: string) {
  const perms = await computeEffectiveStaffPermissions(db, actor);
  const permSet = new Set(perms.permissions);
  guard(
    permSet.has("logistics.pick_pack") || permSet.has("billing.obligations_manage"),
    "FORBIDDEN",
    "Missing 'logistics.pick_pack' or 'billing.obligations_manage' permission.",
    403,
  );
  const job = (
    await db.query<{ warehouse_id: string }>(`SELECT warehouse_id FROM outbound_pick_pack_jobs WHERE id = $1`, [jobId])
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id);
  return evaluateOutboundJobReleaseEligibility(db, jobId, { lockRows: false });
}

async function verifyAndSyncOutboundJobReleaseInTx(db: DB, actor: Actor, jobId: string) {
  await requireStaffPermission(db, actor, "logistics.pick_pack");
  const job = (
    await db.query<{ warehouse_id: string; org_id: string }>(
      `SELECT warehouse_id, org_id FROM outbound_pick_pack_jobs WHERE id = $1`,
      [jobId],
    )
  ).rows[0];
  guard(job, "NOT_FOUND", `Pick-pack job '${jobId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, job.warehouse_id);
  return syncOutboundJobRelease(db,{job_id: jobId,org_id: job.org_id},actor);
}

export async function assertOutboundJobReadyForHandover(db: DB, actor: Actor, jobId: string) {
  const verdict = await verifyAndSyncOutboundJobReleaseInTx(db, actor, jobId);
  if (!verdict.eligible) {
    const primary = verdict.blockers[0]!;
    throw new Problem(primary.code, primary.message, 409);
  }
  return verdict;
}

export async function assertOutboundJobReadyForHandoverIsolated(actor: Actor, jobId: string) {
  const verdict = await transaction((db) => verifyAndSyncOutboundJobReleaseInTx(db, actor, jobId));
  if (!verdict.eligible) {
    const primary = verdict.blockers[0]!;
    throw new Problem(primary.code, primary.message, 409);
  }
  return verdict;
}

export async function listCustomerOutboundShipments(db: DB, actor: Actor,pickupPage?:number) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);

  const jobs = (
    await db.query<Record<string, unknown>>(
      `SELECT id, job_code, org_id, warehouse_id, dispatch_batch_id, exit_channel,
              pre_report_exit_reason, address_snapshot_id, destination_snapshot,
              status, revision, active_quote_version_id, active_receivable_ids,
              created_at::text, updated_at::text,
              array(select distinct o.public_no from dispatch_batch_items bi
                join order_line_item_links li on li.item_id=bi.item_id and li.unlinked_at is null
                join order_lines l on l.id=li.order_line_id
                join orders o on o.id=l.order_id and o.org_id=job.org_id
                where bi.batch_id=job.dispatch_batch_id and bi.org_id=job.org_id
                order by o.public_no) order_public_numbers
       FROM outbound_pick_pack_jobs job
       WHERE job.org_id = $1 AND (NOT $2::boolean OR (job.created_by=$3 AND
         job.exit_channel IN ('customer_self_pickup','forwarder_pickup','customer_courier_pickup')
         AND job.status NOT IN ('cancelled','superseded')
         AND EXISTS(SELECT FROM dispatch_batch_items i WHERE i.batch_id=job.dispatch_batch_id AND i.released_at IS NULL)))
       ORDER BY job.created_at DESC,job.id
       LIMIT $4 OFFSET $5`,
      [orgId,!!pickupPage,actor.id,pickupPage ? 21 : 100,pickupPage ? (pickupPage-1)*20 : 0],
    )
  ).rows;

  const items: Array<Record<string, unknown>> = [];
  for (const job of pickupPage ? jobs.slice(0,20) : jobs) {
    const detail = await loadJobFullDetail(db, job, false, false, true);
    const legacy=isPickup(job.exit_channel) ? (await db.query(`SELECT b.revision AS batch_revision,
        b.state AS batch_state,'review_required' AS status,ARRAY(SELECT item_id FROM dispatch_batch_items
          WHERE batch_id=b.id AND released_at IS NULL ORDER BY item_id) AS item_ids
      FROM outbound_pick_pack_jobs j JOIN dispatch_batches b ON b.id=j.dispatch_batch_id AND b.org_id=j.org_id
      WHERE j.id=$1 AND j.created_by=$2 AND j.org_id=$3 AND j.status NOT IN ('cancelled','superseded')
        AND NOT EXISTS(SELECT FROM outbound_pickup_appointments a WHERE a.job_id=j.id)
        AND EXISTS(SELECT FROM dispatch_batch_items i WHERE i.batch_id=b.id AND i.released_at IS NULL)`,
      [job.id,actor.id,orgId])).rows[0]:null;
    items.push({
      ...(legacy ? {legacy_pickup:legacy} : {}),
      job: detail.job,
      ...(isPickup(job.exit_channel)?{pickup:await pickupProjection(db,String(job.id),actor)}:{}),
      item_count: detail.pick_list.length,
      items: detail.pick_list,
      cartons: detail.cartons,
      dispatches: detail.dispatches.map((d) => ({
        carton_id: d.carton_id,
        dispatch_state: d.dispatch_state,
        carrier_code: d.carrier_code ?? null,
        tracking_norm: d.tracking_norm ?? null,
        shipment_id: d.shipment_id ?? null,
        outbound_tracker_id: d.outbound_tracker_id ?? null,
        handed_over_at: d.handed_over_at ?? null,
      })),
      shipments: detail.shipments,
      return_receipts: detail.return_receipts,
      active_quote: detail.active_quote,
      receivables: detail.receivables,
    });
  }
  const hasPickups=Boolean((await db.query(`SELECT FROM outbound_pick_pack_jobs j WHERE j.org_id=$1 AND j.created_by=$2
    AND j.status NOT IN ('cancelled','superseded')
    AND j.exit_channel IN ('customer_self_pickup','customer_courier_pickup','forwarder_pickup')
    AND EXISTS(SELECT FROM dispatch_batch_items i WHERE i.batch_id=j.dispatch_batch_id AND i.released_at IS NULL) LIMIT 1`,
    [orgId,actor.id])).rowCount);
  return {items,has_active_pickups:hasPickups,...(pickupPage?{page:pickupPage,has_more:jobs.length>20}:{})};
}
