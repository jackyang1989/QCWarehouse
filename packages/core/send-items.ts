import { availableChannelsSql } from "./dispatch-availability";
import { z } from "zod";
import type { DB } from "../db";
import { frozenVideoReceivingRoute, type VideoReceivingRoute } from "./commercial-video";
import { requireCustomerActive } from "./auth";
import { audit, code, event, guard, isDemo, lock, one, organization, Problem, role, uuid, type Actor } from "./common";
import { demoWarehouseAddressZh, usableWarehouseAddressSql } from "./demo-fixtures";
import { advise, candidates, linkParcelToOrder, pendingIntakeClaimSql, savePhoto, validCarrier, waybill } from "./intake";
import { readyOrder } from "./orders";
import { resolveAddressForDispatch } from "./address-book";
import { checkCurrentAddressSelection } from "./dispatch";
import { authorizeExitReview, earlyExitUnits, exitFees, recordExitScope, validateExitApproval } from "./pre-report-exit";

const declaredDeadline = z.string().datetime({offset:true}).refine(v=>Number.isFinite(Date.parse(v))).nullable().optional();

export const registerOrderParcelItemSchema = z
  .object({
    tracking_no: z.string().trim().min(5).max(80),
    carrier_code: z.string().trim().min(1).max(40).optional(),
    address_id: z.string().uuid().optional(),
    service_group_ids: z.array(z.string().uuid()).max(20).optional().default([]),
    order_line_ids: z.array(z.string().uuid()).max(20).optional().default([]),
    expected_parcel_qty: z.number().int().min(1).max(10_000).nullable().optional(),
    supplier_alias: z.string().trim().max(120).nullable().optional(),
    po_ref: z.string().trim().max(120).nullable().optional(),
    declared_return_deadline_at: declaredDeadline,
    purchase_material_ids: z.array(z.string().uuid()).max(20).optional().default([]),
    customer_note: z.string().trim().max(1000).nullable().optional(),
    late_comparison_order_id: z.string().uuid().optional(),
  })
  .strict();

export const registerOrderParcelsInputSchema = z.union([
  z
    .object({
      parcels: z.array(registerOrderParcelItemSchema).min(1).max(20),
    })
    .strict(),
  registerOrderParcelItemSchema,
]);

// A counted, unallocated parcel has exactly one opportunity for a first
// declaration. Let distinct groups declare different facts atomically.
const linkBinding = registerOrderParcelItemSchema.omit({
  tracking_no:true,carrier_code:true,address_id:true,late_comparison_order_id:true,
});
export const linkOrderParcelInputSchema = z.union([
  linkBinding.extend({advice_id:z.string().uuid()}).strict(),
  z.object({advice_id:z.string().uuid(),bindings:z.array(linkBinding).min(1).max(20)}).strict(),
]);

export const updateParcelBindingSchema = z
  .object({
    // Do NOT default any patch fields. A missing value means "leave this
    // binding alone"; [] and null are explicit, field-specific clear commands.
    binding_id: z.string().uuid().toLowerCase().optional(),
    expected_binding_revision: z.string().regex(/^[0-9]{1,20}$/).optional(),
    append_binding: z.boolean().optional(),
    confirm_target_change: z.boolean().optional(),
    service_group_ids: z.array(z.string().uuid()).max(20).optional(),
    order_line_ids: z.array(z.string().uuid()).max(20).optional(),
    expected_parcel_qty: z.number().int().min(1).max(10_000).nullable().optional(),
    supplier_alias: z.string().trim().max(120).nullable().optional(),
    po_ref: z.string().trim().max(120).nullable().optional(),
    declared_return_deadline_at: declaredDeadline,
    purchase_material_ids: z.array(z.string().uuid()).max(20).optional(),
    customer_note: z.string().trim().max(1000).nullable().optional(),
  })
  .strict()
  .refine(p=>!p.expected_binding_revision || !!p.binding_id)
  .refine(p=>!p.append_binding || (!p.binding_id && p.service_group_ids!==undefined))
  .refine(p=>Object.keys(p).some(key=>!["binding_id","expected_binding_revision","append_binding","confirm_target_change"].includes(key)));

export const updateSendItemsPreferencesSchema = z
  .object({
    allow_partial_batch_inspection: z.boolean().optional(),
    batch_delivery_mode: z.enum(["independent_first", "wait_for_all"]).optional(),
    confirm_batch_choice: z.boolean().optional(),
    expected_batch_choice_revision: z.number().int().min(0).max(2_147_483_647).optional(),
    tracking_pending_declared: z.boolean().optional(),
    customer_shipping_note: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

export const createAttributionRequestSchema = z
  .object({
    observed_qty: z.number().int().min(0).max(10_000),
    observed_summary: z.string().trim().min(2).max(1000),
    photo_media_ids: z.array(z.string().uuid()).min(1).max(12),
    candidates: z
      .array(
        z
          .object({
            order_id: z.string().uuid(),
            service_group_id: z.string().uuid().optional(),
            note: z.string().trim().max(300).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

export const resolveAttributionRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("assign_targets"),
      targets: z
        .array(
          z
            .object({
              order_id: z.string().uuid(),
              service_group_id: z.string().uuid().nullable().optional(),
              allocated_qty: z.number().int().min(1).max(10_000),
              note: z.string().trim().max(500).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(20),
      note: z.string().trim().max(1000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("hold_as_uncommissioned"),
      reason: z.string().trim().min(2).max(1000),
    })
    .strict(),
  z
    .object({
      action: z.literal("request_pre_report_exit"),
      order_id: z.string().uuid(),
      exit_reason: z.enum([
        "wrong_item",
        "cancelled_before_inspection",
        "uncommissioned_extra",
        "seller_return_deadline",
        "cannot_inspect",
      ]),
      exit_action: z.enum(["return_to_seller", "forward_domestic", "hold_uncommissioned"]),
      destination: z
        .object({
          recipient: z.string().trim().min(1).max(120),
          phone: z.string().trim().min(1).max(40),
          address: z.string().trim().min(1).max(500),
          member_code: z.string().trim().max(80).optional(),
        })
        .strict()
        .optional(),
      note: z.string().trim().min(2).max(1000),
    })
    .strict(),
]);

export const parcelClaimJsonSchema = z
  .object({
    tracking_no: z.string().trim().min(5).max(80),
    carrier_code: z.string().trim().min(1).max(40),
    advice_id: z.string().uuid().optional(),
    proof_media_id: z.string().uuid().optional(),
    purchase_material_id: z.string().uuid().optional(),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

export const preReportExitRequestSchema = z
  .object({
    item_ids: z.array(z.string().uuid()).min(1).max(100).optional(),
    address_book_id: z.string().uuid().optional(),
    address_snapshot_id: z.string().uuid().optional(),
    return_deadline_at: z.string().datetime({offset:true}).optional(),
    package_id: z.string().uuid().nullable().optional(),
    advice_id: z.string().uuid().nullable().optional(),
    service_group_ids: z.array(z.string().uuid()).max(20).optional().default([]),
    reason: z.enum([
      "wrong_item",
      "cancelled_before_inspection",
      "uncommissioned_extra",
      "seller_return_deadline",
      "cannot_inspect",
      "scope_change_declined",
    ]),
    exit_action: z.enum(["return_to_seller", "forward_domestic", "to_forwarder", "hold_uncommissioned"]),
    seller_identity:z.object({
      seller_id:z.string().trim().min(1).max(120).optional(),
      seller_name:z.string().trim().min(1).max(120).optional(),
      seller_phone:z.string().trim().min(1).max(60).optional(),
    }).strict().optional(),
    destination: z
      .object({
        recipient: z.string().trim().min(1).max(120),
        phone: z.string().trim().min(1).max(40),
        address: z.string().trim().min(1).max(500),
        member_code: z.string().trim().max(80).optional(),
      })
      .strict()
      .optional(),
    customer_note: z.string().trim().min(2).max(1000),
  })
  .strict();

export const reviewPreReportExitSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().trim().min(2).max(1000),
  })
  .strict();

type ResolvedReceivingContext = {
  receiving_code: string;
  warehouse_address_status: "available" | "pending";
  warehouse_id: string | null;
  warehouse_code: string | null;
  warehouse_address_id: string | null;
  warehouse_address: {
    id: string;
    recipient: string;
    phone: string;
    address_zh: string;
    address_en: string;
  } | null;
  snapshot: Record<string, any>;
};

async function resolveAuthoritativeReceivingContext(
  db: DB,
  orgId: string,
  preferredUserId?: string | null,
  route?: VideoReceivingRoute | null,
): Promise<ResolvedReceivingContext> {
  const profile = (
    await db.query<{ receiving_code: string }>(
      `SELECT receiving_code
       FROM customer_receiving_profiles
       WHERE org_id = $1
       ORDER BY (user_id = $2::uuid) DESC NULLS LAST, created_at ASC
       LIMIT 1`,
      [orgId, preferredUserId ?? null],
    )
  ).rows[0];
  guard(
    profile,
    "RECEIVING_PROFILE_MISSING",
    "Permanent customer receiving code is not initialized for this organization.",
    409,
  );

  const addrRow = (
    await db.query<{
      id: string;
      recipient: string;
      phone: string;
      address_zh: string;
      address_en: string;
      warehouse_id: string | null;
      warehouse_code: string | null;
    }>(
      `SELECT wa.id, wa.contact_name AS recipient, wa.contact_phone AS phone, wa.address_zh, wa.address_en,
              w.id AS warehouse_id, w.warehouse_code
       FROM warehouse_addresses wa
       LEFT JOIN LATERAL (
         SELECT w2.id, w2.warehouse_code
         FROM warehouses w2
         WHERE w2.legacy_warehouse_address_id = wa.id AND w2.status = 'active'
           AND ($3::text IS NULL OR (w2.id::text=$3 AND w2.allow_fulfillment AND w2.accept_inbound_transit))
         ORDER BY w2.created_at DESC
         LIMIT 1
       ) w ON true
       WHERE wa.active AND ${usableWarehouseAddressSql("$1", "$2")}
         AND (($3::text IS NULL AND wa.is_default) OR
           (wa.id::text=$4 AND w.id::text=$3 AND (wa.warehouse_id IS NULL OR wa.warehouse_id=w.id)))
       LIMIT 1`,
      [isDemo(), demoWarehouseAddressZh, route?.warehouse_id ?? null, route?.warehouse_address_id ?? null],
    )
  ).rows[0] ?? null;

  const warehouseAddress = addrRow
    ? {
        id: addrRow.id,
        recipient: addrRow.recipient,
        phone: addrRow.phone,
        address_zh: addrRow.address_zh,
        address_en: addrRow.address_en,
      }
    : null;

  return {
    receiving_code: profile.receiving_code,
    warehouse_address_status: warehouseAddress ? "available" : "pending",
    warehouse_id: addrRow?.warehouse_id ?? null,
    warehouse_code: addrRow?.warehouse_code ?? null,
    warehouse_address_id: addrRow?.id ?? null,
    warehouse_address: warehouseAddress,
    snapshot: {
      snapshot_at: new Date().toISOString(),
      address_status: warehouseAddress ? "available" : "pending",
      receiving_code: profile.receiving_code,
      warehouse_id: addrRow?.warehouse_id ?? null,
      warehouse_code: addrRow?.warehouse_code ?? null,
      address_id: addrRow?.id ?? null,
      ...(warehouseAddress ?? {}),
    },
  };
}

export async function ensureOrderSendItemsInitialized(
  db: DB,
  orderId: string,
  orgId: string,
  actorUserId?: string | null,
) {
  const order = (
    await db.query<{
      id: string;
      public_no: string;
      org_id: string;
      state: string;
      paid_at: string | null;
      created_by: string | null;
    }>(
      `SELECT id, public_no, org_id, state, paid_at, created_by
       FROM orders
       WHERE id = $1 AND org_id = $2
       FOR UPDATE`,
      [orderId, orgId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);
  guard(
    Boolean(order.paid_at),
    "PAYMENT_REQUIRED_FOR_SEND_ITEMS",
    "Send Your Items unlocks only after payment confirmation.",
    409,
  );

  // Assign immutable group_short_code deterministically for any converted groups lacking one
  const groups = (
    await db.query<{ id: string; group_short_code: string | null }>(
      `SELECT id, group_short_code
       FROM commerce_service_groups
       WHERE converted_order_id = $1 AND org_id = $2
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [orderId, orgId],
    )
  ).rows;
  const usedCodes = new Set(groups.map((g) => g.group_short_code).filter((c): c is string => Boolean(c)));
  let nextIdx = 1;
  for (const grp of groups) {
    if (grp.group_short_code) continue;
    let candidate = `${order.public_no}-G${nextIdx}`;
    while (usedCodes.has(candidate)) {
      nextIdx += 1;
      candidate = `${order.public_no}-G${nextIdx}`;
    }
    usedCodes.add(candidate);
    nextIdx += 1;
    await db.query(
      `UPDATE commerce_service_groups
       SET group_short_code = $2, updated_at = now()
       WHERE id = $1 AND group_short_code IS NULL`,
      [grp.id, candidate],
    );
  }

  const existingCfg = (
    await db.query<{ order_id: string }>(
      `SELECT order_id FROM order_send_items_configs WHERE order_id = $1 AND org_id = $2`,
      [orderId, orgId],
    )
  ).rows[0];

  const videoRoute = await frozenVideoReceivingRoute(db, orderId, orgId);
  const rcv = await resolveAuthoritativeReceivingContext(db, orgId, actorUserId ?? order.created_by, videoRoute);
  if (!existingCfg) {
    await db.query(
      `INSERT INTO order_send_items_configs (
         order_id, org_id, warehouse_id, warehouse_address_id, receiving_address_snapshot, updated_by
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (order_id) DO NOTHING`,
      [
        orderId,
        orgId,
        rcv.warehouse_id,
        rcv.warehouse_address_id,
        JSON.stringify(rcv.snapshot),
        actorUserId ?? order.created_by ?? null,
      ],
    );
  }

  const config = await one<Record<string, any>>(
    db,
    `SELECT * FROM order_send_items_configs WHERE order_id = $1 AND org_id = $2`,
    [orderId, orgId],
  );
  return { order, config, currentReceiving: rcv, videoRoute };
}

async function computeSendItemsStatus(db: DB, order: {
  id: string;
  org_id: string;
  state: string;
  paid_at: string | null;
  report_published_at: string | null;
}) {
  if (!order.paid_at || order.state === "awaiting_payment" || order.state === "draft") {
    return "awaiting_payment";
  }
  const delivery = (
    await db.query<{ legacy_published: boolean; has_release: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM reports WHERE order_id = $1 AND published_version IS NOT NULL
       ) AS legacy_published, EXISTS (
         SELECT 1 FROM report_publish_releases WHERE order_id = $1 AND org_id = $2
           AND release_kind = 'initial_delivery'
       ) AS has_release`,
      [order.id, order.org_id],
    )
  ).rows[0];
  if (delivery?.legacy_published || (delivery?.has_release && order.report_published_at)) {
    return "report_ready";
  }
  const pendingActionCount = Number(
    (
      await db.query<{ c: number }>(
        `SELECT (
           (SELECT count(*) FROM parcel_attribution_requests par WHERE par.org_id = $1 AND par.status = 'pending_customer'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(par.candidate_targets) ct WHERE ct->>'order_id' = ($2::uuid)::text))
           + (SELECT count(*) FROM tickets t WHERE t.order_id = $2::uuid AND t.org_id = $1 AND t.state = 'waiting_customer')
         )::int AS c`,
        [order.org_id, order.id],
      )
    ).rows[0]?.c ?? 0,
  );
  if (order.state === "on_hold" || pendingActionCount > 0) {
    return "action_required";
  }
  if (order.state === "closed") {
    return "closed";
  }
  if (delivery?.has_release) {
    return "partial_report_ready";
  }
  if (["inspecting", "qa_review", "queued", "samples_ready"].includes(order.state)) {
    return "in_inspection";
  }
  const pkgStats = (
    await db.query<{ pkg_count: number; received_qty: number }>(
      `SELECT count(DISTINCT p.id)::int AS pkg_count,
              coalesce(sum(coalesce(p.received_quantity, 0)), 0)::int AS received_qty
       FROM advice_orders ao
       JOIN tracking_records tr ON tr.advice_id = ao.advice_id AND tr.org_id = ao.org_id AND tr.closed_at IS NULL
       JOIN packages p ON p.id = tr.package_id AND p.org_id = ao.org_id
       WHERE ao.order_id = $1 AND ao.org_id = $2`,
      [order.id, order.org_id],
    )
  ).rows[0];
  if ((pkgStats?.pkg_count ?? 0) > 0 || (pkgStats?.received_qty ?? 0) > 0) {
    return "partially_received";
  }
  return "paid_awaiting_inbound";
}

function buildSupplierInstructions(params: {
  receivingCode: string;
  address: { recipient?: string; phone?: string; address_zh?: string; address_en?: string } | null;
  orderNo: string;
  groups: Array<{ group_short_code: string | null; group_label: string; expected_inbound_qty: number; service_type: string }>;
}) {
  const addrZh = params.address?.address_zh ?? "（待配置中文收货仓址）";
  const recipient = params.address?.recipient ?? "QC Warehouse 收货部";
  const phone = params.address?.phone ?? "";
  const groupLinesZh = params.groups.map(
    (g) => `  - 识别短码 ${g.group_short_code ?? params.orderNo}｜${g.group_label}（拟寄 ${g.expected_inbound_qty} 件）`,
  );
  const groupLinesEn = params.groups.map(
    (g) => `  - Group code ${g.group_short_code ?? params.orderNo} | ${g.group_label} (expected ${g.expected_inbound_qty} pcs)`,
  );

  const zh = [
    `【QC Warehouse 中国收货信息】`,
    `收件人：${recipient}（客户识别码：${params.receivingCode}）`,
    `联系电话：${phone}`,
    `收货地址：${addrZh}`,
    `关联质检单号：${params.orderNo}`,
    ...(groupLinesZh.length > 0 ? [`对应分组说明：`, ...groupLinesZh] : []),
    `寄件说明：无需打印或粘贴平台专用条码；只需在普通快递面单备注或外箱醒目位置写明客户识别码（${params.receivingCode}）及分组短码即可，发件后请把快递单号回传给我们。`,
  ].join("\n");

  const en = [
    `[QC Warehouse China Receiving Instructions]`,
    `Recipient: ${recipient} (Customer Code: ${params.receivingCode})`,
    `Phone: ${phone}`,
    `Chinese Address: ${addrZh}`,
    `Order No.: ${params.orderNo}`,
    ...(groupLinesEn.length > 0 ? [`Group Reference Codes:`, ...groupLinesEn] : []),
    `Shipping Note: Suppliers do NOT need to print any special QC barcode label. A regular courier waybill with Customer Code (${params.receivingCode}) and optional group short code clearly written on the parcel/waybill is sufficient. Share the courier tracking number once shipped.`,
  ].join("\n");

  return { zh, en };
}

async function validateBindingReferences(
  db: DB,
  orgId: string,
  orderId: string,
  input: {
    service_group_ids: string[];
    order_line_ids: string[];
    purchase_material_ids: string[];
  },
) {
  const groupIds = [...new Set(input.service_group_ids.map(id=>id.toLowerCase()))];
  const lineIds = [...new Set(input.order_line_ids.map(id=>id.toLowerCase()))];
  const materialIds = [...new Set(input.purchase_material_ids.map(id=>id.toLowerCase()))];
  // 046 allows exactly one row for each (waybill, order, group), including
  // one null-group row. Never discard a second line or guess its group.
  guard(input.service_group_ids.length===groupIds.length &&
      (!lineIds.length || (input.order_line_ids.length===lineIds.length && lineIds.length===Math.max(1,groupIds.length))),
    "PARCEL_BINDING_LINES_AMBIGUOUS","Use one corresponding order line per service group.",422);

  if (groupIds.length > 0) {
    const found = (
      await db.query<{ id: string }>(
        `SELECT id FROM commerce_service_groups
         WHERE id = ANY($1::uuid[]) AND converted_order_id = $2 AND org_id = $3`,
        [groupIds, orderId, orgId],
      )
    ).rows;
    guard(
      found.length === groupIds.length,
      "SERVICE_GROUP_NOT_IN_ORDER",
      "One or more service_group_ids do not belong to this paid order.",
      404,
    );
  }
  if (lineIds.length > 0) {
    const found = (
      await db.query<{ id: string; group_id:string|null }>(
        `SELECT id,options->>'service_group_id' group_id FROM order_lines
         WHERE id = ANY($1::uuid[]) AND order_id = $2 AND org_id = $3`,
        [lineIds, orderId, orgId],
      )
    ).rows;
    guard(
      found.length === lineIds.length && (!groupIds.length ||
        lineIds.every((line,i)=>found.some(r=>r.id===line && r.group_id===groupIds[i]))),
      "ORDER_LINE_NOT_IN_ORDER",
      "One or more order_line_ids do not belong to this order.",
      404,
    );
  }
  if (materialIds.length > 0) {
    const found = (
      await db.query<{ id: string }>(
        `SELECT m.id FROM optional_purchase_materials m
         WHERE m.id=ANY($1::uuid[]) AND m.org_id=$2 AND (
            (m.order_id=$3 AND m.service_group_id IS NULL) OR
            ((m.order_id IS NULL OR m.order_id=$3) AND EXISTS (SELECT 1 FROM commerce_service_groups g
             WHERE g.id=m.service_group_id AND g.org_id=m.org_id AND g.converted_order_id=$3)))`,
        [materialIds, orgId, orderId],
      )
    ).rows;
    guard(
      found.length === materialIds.length,
      "PURCHASE_MATERIAL_NOT_FOUND",
      "One or more materials are not available for this order.",
      404,
    );
  }
  return { groupIds, lineIds, materialIds };
}

async function upsertParcelGroupBindings(
  db: DB,
  params: {
    orgId: string;
    adviceId: string;
    orderId: string;
    actorId: string;
    groupIds: string[];
    lineIds: string[];
    expectedParcelQty?: number | null;
    supplierAlias?: string | null;
    poRef?: string | null;
    declaredReturnDeadlineAt?: string | null;
    purchaseMaterialIds: string[];
    customerNote?: string | null;
    bindingSource: "customer_predeclare" | "customer_post_link" | "customer_attribution_confirm" | "staff_verified";
  },
) {
  const defaultLineId = params.lineIds[0] ?? null;
  if (params.groupIds.length === 0) {
    await requireNewBindingTarget(db,params,null,defaultLineId);
    await db.query(
      `INSERT INTO parcel_group_bindings (
         org_id, advice_id, order_id, service_group_id, order_line_id,
         expected_parcel_qty, supplier_alias, po_ref, declared_return_deadline_at,
         purchase_material_ids, customer_note, binding_source, created_by
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8::timestamptz, $9::uuid[], $10, $11, $12)
       ON CONFLICT (advice_id, order_id) WHERE service_group_id IS NULL DO UPDATE
       SET order_line_id = COALESCE(parcel_group_bindings.order_line_id, EXCLUDED.order_line_id),
           expected_parcel_qty = COALESCE(EXCLUDED.expected_parcel_qty, parcel_group_bindings.expected_parcel_qty),
           supplier_alias = COALESCE(EXCLUDED.supplier_alias, parcel_group_bindings.supplier_alias),
           po_ref = COALESCE(EXCLUDED.po_ref, parcel_group_bindings.po_ref),
           declared_return_deadline_at = COALESCE(EXCLUDED.declared_return_deadline_at, parcel_group_bindings.declared_return_deadline_at),
           purchase_material_ids = CASE
             WHEN cardinality(EXCLUDED.purchase_material_ids) > 0 THEN EXCLUDED.purchase_material_ids
             ELSE parcel_group_bindings.purchase_material_ids
           END,
           customer_note = COALESCE(EXCLUDED.customer_note, parcel_group_bindings.customer_note),
           binding_source = EXCLUDED.binding_source,
           updated_at = now()`,
      [
        params.orgId,
        params.adviceId,
        params.orderId,
        defaultLineId,
        params.expectedParcelQty ?? null,
        params.supplierAlias ?? null,
        params.poRef ?? null,
        params.declaredReturnDeadlineAt ?? null,
        params.purchaseMaterialIds,
        params.customerNote ?? null,
        params.bindingSource,
        params.actorId,
      ],
    );
    return;
  }

  // Resolve matching order_line per service_group when not explicitly supplied
  const lineByGroup = new Map<string, string>();
  const lineRows = (
    await db.query<{ id: string; options: Record<string, any> }>(
      `SELECT id, options FROM order_lines WHERE order_id = $1 AND org_id = $2 ORDER BY id`,
      [params.orderId, params.orgId],
    )
  ).rows;
  for (const l of lineRows) {
    if (l.options?.service_group_id && !lineByGroup.has(String(l.options.service_group_id))) {
      lineByGroup.set(String(l.options.service_group_id), l.id);
    }
  }

  for (let i = 0; i < params.groupIds.length; i++) {
    const gid = params.groupIds[i];
    const lineId = params.lineIds[i] ?? lineByGroup.get(gid) ?? null;
    await requireNewBindingTarget(db,params,gid,lineId);
    await db.query(
      `INSERT INTO parcel_group_bindings (
         org_id, advice_id, order_id, service_group_id, order_line_id,
         expected_parcel_qty, supplier_alias, po_ref, declared_return_deadline_at,
         purchase_material_ids, customer_note, binding_source, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::uuid[], $11, $12, $13)
       ON CONFLICT (advice_id, order_id, service_group_id) WHERE service_group_id IS NOT NULL DO UPDATE
       SET order_line_id = COALESCE(parcel_group_bindings.order_line_id, EXCLUDED.order_line_id),
           expected_parcel_qty = COALESCE(EXCLUDED.expected_parcel_qty, parcel_group_bindings.expected_parcel_qty),
           supplier_alias = COALESCE(EXCLUDED.supplier_alias, parcel_group_bindings.supplier_alias),
           po_ref = COALESCE(EXCLUDED.po_ref, parcel_group_bindings.po_ref),
           declared_return_deadline_at = COALESCE(EXCLUDED.declared_return_deadline_at, parcel_group_bindings.declared_return_deadline_at),
           purchase_material_ids = CASE
             WHEN cardinality(EXCLUDED.purchase_material_ids) > 0 THEN EXCLUDED.purchase_material_ids
             ELSE parcel_group_bindings.purchase_material_ids
           END,
           customer_note = COALESCE(EXCLUDED.customer_note, parcel_group_bindings.customer_note),
           binding_source = EXCLUDED.binding_source,
           updated_at = now()`,
      [
        params.orgId,
        params.adviceId,
        params.orderId,
        gid,
        lineId,
        params.expectedParcelQty ?? null,
        params.supplierAlias ?? null,
        params.poRef ?? null,
        params.declaredReturnDeadlineAt ?? null,
        params.purchaseMaterialIds,
        params.customerNote ?? null,
        params.bindingSource,
        params.actorId,
      ],
    );
  }
}

type BatchChoice = NonNullable<z.infer<typeof updateSendItemsPreferencesSchema>["batch_delivery_mode"]>;

function requestedBatchChoice(input: z.infer<typeof updateSendItemsPreferencesSchema>): BatchChoice | null {
  const { batch_delivery_mode: mode, allow_partial_batch_inspection: allow } = input;
  if (mode === undefined && allow === undefined && input.confirm_batch_choice !== true) return null;
  // A restriction always wins. Never combine a partial opt-in with a stored default.
  if (mode === "wait_for_all" || allow === false) return "wait_for_all";
  guard(
    mode === "independent_first" && allow === true,
    "INVALID_REQUEST",
    "To request independent inspection, submit both the batch mode and permission together.",
    422,
  );
  // Earlier clients sent both affirmative defaults on every note or tracking save.
  return input.confirm_batch_choice === true ? "independent_first" : null;
}

function batchChoiceEditable(state: string) {
  return state !== "cancelled" && state !== "closed";
}

function batchChoiceEvidence(config: Record<string, unknown>, state: string) {
  const mode = config.batch_delivery_mode;
  const choice: BatchChoice | null =
    config.batch_choice_at && config.batch_choice_by &&
    (mode === "independent_first" || mode === "wait_for_all") &&
    config.allow_partial_batch_inspection === (mode === "independent_first")
      ? mode
      : null;
  return {
    batch_choice: choice,
    batch_choice_at: choice ? config.batch_choice_at : null,
    batch_choice_revision: config.batch_choice_revision,
    batch_choice_editable: batchChoiceEditable(state),
  };
}

// A confirmed, quarantined or batch-adjudicated unit is not a blank
// zero-order parcel, even if a legacy count is absent or stale.
const frozenParcelSql=`(p.state='quarantined' OR p.unpack_status='quarantined' OR
  EXISTS (SELECT FROM warehouse_items wi WHERE wi.package_id=p.id
    AND (wi.identity_state IN ('identified','mismatch','quarantined') OR wi.identification_batch_id IS NOT NULL)))`;

export async function getOrderSendItemsContext(db: DB, actor: Actor, orderId: string) {
  const orgId = organization(actor);
  const order = (
    await db.query<{
      id: string;
      public_no: string;
      org_id: string;
      state: string;
      paid_at: string | null;
      report_published_at: string | null;
      commerce_cart_id: string | null;
      customer_notes: string | null;
      created_at: string;
    }>(
      `SELECT id, public_no, org_id, state, paid_at, report_published_at, commerce_cart_id, customer_notes, created_at
       FROM orders WHERE id = $1 AND org_id = $2`,
      [orderId, orgId],
    )
  ).rows[0];
  guard(order, "NOT_FOUND", "Order not found.", 404);

  if (!order.paid_at || order.state === "awaiting_payment" || order.state === "draft") {
    const rcv = await resolveAuthoritativeReceivingContext(db, orgId, actor.id);
    return {
      unlocked: false,
      order: {
        id: order.id,
        public_no: order.public_no,
        state: order.state,
        paid_at: null,
        send_items_status: "awaiting_payment",
      },
      payment_page_path: `/orders/${order.public_no}/payment`,
      general_receiving: {
        receiving_code: rcv.receiving_code,
        warehouse_address_status: rcv.warehouse_address_status,
        warehouse_address: rcv.warehouse_address,
      },
      receiving: null,
      service_groups: [],
      parcels: [],
      unlinked_parcels: [],
      pending_attribution_requests: [],
      exit_requests: [],
      preferences: null,
    };
  }

  const { order: lockedOrder, config, currentReceiving, videoRoute } =
    await ensureOrderSendItemsInitialized(db, order.id, orgId, actor.id);
  const frozenAddr = config.receiving_address_snapshot as Record<string, any>;
  const currentDefaultId = currentReceiving.warehouse_address_id;
  const videoRouteUnavailable = Boolean(videoRoute && !currentDefaultId);
  const addressRotated = Boolean(
    frozenAddr?.address_id && currentDefaultId && String(frozenAddr.address_id) !== String(currentDefaultId),
  );

  const serviceGroups = (
    await db.query<{
      id: string;
      group_short_code: string | null;
      service_type: string;
      group_label: string;
      expected_inbound_qty: number;
      purchased_base_inspection_qty: number;
      is_full_batch_inbound: boolean;
      optional_sku_ref: string | null;
      optional_supplier_alias: string | null;
      optional_po_ref: string | null;
      active_measurement_spec_version_id: string | null;
      catalog_code: string;
      catalog_name_zh: string;
      catalog_name_en: string;
    }>(
      `SELECT g.id, g.group_short_code, g.service_type, g.group_label,
              g.expected_inbound_qty, g.purchased_base_inspection_qty, g.is_full_batch_inbound,
              g.optional_sku_ref, g.optional_supplier_alias, g.optional_po_ref,
              g.active_measurement_spec_version_id,
              pt.code AS catalog_code, pt.name_zh AS catalog_name_zh, pt.name_en AS catalog_name_en
       FROM commerce_service_groups g
       JOIN catalog_product_types pt ON pt.id = g.catalog_product_type_id
       WHERE g.converted_order_id = $1 AND g.org_id = $2
       ORDER BY g.created_at ASC, g.id ASC`,
      [order.id, orgId],
    )
  ).rows;

  const groupIds = serviceGroups.map((g) => g.id);
  const materials = (
    await db.query<Record<string, any>>(
      `SELECT id, service_group_id, order_id, material_kind, media_id, original_filename,
              customer_note, confirmation_status, confirmed_fields, created_at
       FROM optional_purchase_materials
       WHERE org_id = $1 AND ((order_id = $2 AND service_group_id IS NULL)
          OR ((order_id IS NULL OR order_id = $2) AND service_group_id = ANY($3::uuid[])))
       ORDER BY created_at DESC`,
      [orgId, order.id, groupIds],
    )
  ).rows;

  const orderLines = (
    await db.query<{
      id: string;
      quantity: number;
      options: Record<string, any>;
      attributes: Record<string, any>;
      category_slug: string;
      service_code: string;
    }>(
      `SELECT ol.id, ol.quantity, ol.options, ol.attributes, c.slug AS category_slug, st.code AS service_code
       FROM order_lines ol
       JOIN categories c ON c.id = ol.category_id
       JOIN service_offers so ON so.id = ol.offer_id
       JOIN service_types st ON st.id = so.service_type_id
       WHERE ol.order_id = $1 AND ol.org_id = $2
       ORDER BY ol.id`,
      [order.id, orgId],
    )
  ).rows;
  const linesByGroup = new Map(orderLines.map(line => [line.options?.service_group_id, line]));

  const linkedParcels = (
    await db.query<{
      advice_id: string;
      address_id: string;
      address_snapshot: Record<string, any>;
      created_at: string;
      tracking_norm: string;
      carrier_code: string | null;
      transport_state: string;
      sync_state: string;
      package_id: string | null;
      package_code: string | null;
      package_state: string | null;
      received_at: string | null;
      received_quantity: number | null;
      frozen: boolean;
    }>(
      `SELECT a.id AS advice_id, a.address_id, a.address_snapshot, a.created_at,
              t.tracking_norm, t.carrier_code, t.transport_state, t.sync_state,
              p.id AS package_id, p.code AS package_code, p.state AS package_state,
              p.received_at, p.received_quantity,
              ${frozenParcelSql} AS frozen
       FROM advice_orders ao
       JOIN package_advices a ON a.id = ao.advice_id AND a.org_id = ao.org_id
       JOIN tracking_records t ON t.advice_id = a.id AND t.org_id = a.org_id AND t.direction = 'inbound' AND t.closed_at IS NULL
       LEFT JOIN packages p ON p.advice_id = a.id AND p.org_id = a.org_id
       WHERE ao.order_id = $1 AND ao.org_id = $2
       ORDER BY a.created_at DESC, a.id DESC`,
      [order.id, orgId],
    )
  ).rows;

  const visibleMaterials=new Set(materials.map(m=>m.id));
  const bindingRows = (
    await db.query<Record<string, any>>(
      `SELECT pgb.*, (extract(epoch FROM pgb.updated_at)*1000000)::bigint::text binding_revision,
              csg.group_short_code, csg.group_label
       FROM parcel_group_bindings pgb
       LEFT JOIN commerce_service_groups csg ON csg.id = pgb.service_group_id AND csg.org_id = pgb.org_id AND csg.converted_order_id=pgb.order_id
       WHERE pgb.order_id = $1 AND pgb.org_id = $2
       ORDER BY pgb.created_at ASC, pgb.id`,
      [order.id, orgId],
    )
  ).rows.map((binding):Record<string,any>=>{
    // Legacy data could reference an unavailable material from a different
    // order. Do not expose its id or silently detach it on unrelated edits.
    const ids:string[]=binding.purchase_material_ids??[];
    const visible=ids.filter(id=>visibleMaterials.has(id));
    return {...binding,purchase_material_ids:visible,unavailable_material_count:ids.length-visible.length};
  });

  const unlinkedParcels = (
    await db.query<{
      advice_id: string;
      tracking_norm: string;
      carrier_code: string | null;
      transport_state: string;
      package_code: string | null;
      package_state: string | null;
      received_quantity: number | null;
      address_id: string;
      address_snapshot: Record<string, any>;
      created_at: string;
    }>(
      `SELECT a.id AS advice_id, t.tracking_norm, t.carrier_code, t.transport_state,
              p.code AS package_code, p.state AS package_state, p.received_quantity,
              a.address_id, a.address_snapshot, a.created_at
       FROM package_advices a
       JOIN tracking_records t ON t.advice_id = a.id AND t.org_id = a.org_id AND t.direction = 'inbound' AND t.closed_at IS NULL
       LEFT JOIN packages p ON p.advice_id = a.id AND p.org_id = a.org_id
       WHERE a.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM advice_orders ao WHERE ao.advice_id = a.id AND ao.order_id = $2)
         AND NOT EXISTS (SELECT FROM packages p WHERE p.org_id=a.org_id AND p.advice_id=a.id AND
           (${frozenParcelSql} OR (coalesce(p.received_quantity,0)>0 AND
             EXISTS (SELECT FROM advice_orders ao WHERE ao.advice_id=a.id AND ao.org_id=a.org_id))))
         AND ($3::text IS NULL OR (a.address_id=$4 AND (p.id IS NULL OR p.warehouse_id::text=$3)))
       ORDER BY a.created_at DESC
       LIMIT 50`,
      [orgId, order.id, videoRoute?.warehouse_id ?? null, currentDefaultId],
    )
  ).rows.map((row) => ({
    ...row,
    address_snapshot_is_historical: Boolean(
      currentDefaultId && row.address_id && String(row.address_id) !== String(currentDefaultId),
    ),
  }));

  const pendingAttributions = (
    await db.query<Record<string, any>>(
      `SELECT par.*, p.code AS package_code,
              (SELECT tr.tracking_norm FROM tracking_records tr
               WHERE tr.package_id = p.id AND tr.direction = 'inbound' AND tr.closed_at IS NULL LIMIT 1) AS tracking_norm
       FROM parcel_attribution_requests par
       JOIN packages p ON p.id = par.package_id AND p.org_id = par.org_id
       WHERE par.org_id = $1 AND par.status = 'pending_customer'
       ORDER BY par.created_at DESC`,
      [orgId],
    )
  ).rows;

  const exitRequests = (
    await db.query<Record<string, any>>(
      `SELECT r.id,r.reason,r.exit_action,r.customer_note,r.review_note,r.created_at,r.reviewed_at,
          r.destination_snapshot,r.seller_identity,s.item_ids,s.return_deadline_at,s.fee_obligations,
          ${availableChannelsSql("s.warehouse_id")} AS enabled_dispatch_channels,
          r.created_by=$3 AS can_withdraw,
          ARRAY(SELECT e->>'code' FROM jsonb_array_elements(s.unit_evidence) e) AS item_codes,
          coalesce(d.batch_id,legacy.batch_id) batch_id,CASE WHEN x.request_id IS NOT NULL THEN 'withdrawn'
            WHEN legacy.superseded THEN 'superseded'
            WHEN legacy.state='cancelled' THEN 'cancelled'
            WHEN legacy.state='requested' AND legacy.batch_id IS NULL THEN 'awaiting_combination'
            WHEN legacy.state='requested' THEN 'packing'
            WHEN EXISTS(SELECT FROM pre_report_exit_dispatches n WHERE n.batch_id=d.batch_id AND n.revision>d.revision) THEN 'superseded'
            WHEN b.state='cancelled' THEN 'cancelled'
            WHEN d.request_id IS NOT NULL AND r.status='approved_for_exit' THEN 'packing'
            WHEN s.request_id IS NULL AND r.status='approved_for_exit' AND r.exit_action<>'hold_uncommissioned' THEN 'needs_review'
            ELSE r.status END AS status
        FROM pre_report_exit_requests r LEFT JOIN pre_report_exit_scopes s ON s.request_id=r.id
        LEFT JOIN LATERAL (
          SELECT di.state,bi.batch_id,EXISTS(SELECT FROM pre_report_exit_legacy_dispositions n
            WHERE n.disposition_id=di.id AND n.revision>link.revision) superseded
          FROM pre_report_exit_legacy_dispositions link JOIN disposition_requests di ON di.id=link.disposition_id
          LEFT JOIN dispatch_batch_items bi ON bi.disposition_id=di.id AND
            (bi.released_at IS NULL OR EXISTS(SELECT FROM shipment_items si WHERE si.batch_id=bi.batch_id AND si.item_id=di.item_id))
          WHERE link.request_id=r.id
        ) legacy ON true
        LEFT JOIN pre_report_exit_dispatches d ON d.request_id=r.id
        LEFT JOIN dispatch_batches b ON b.id=d.batch_id
        LEFT JOIN pre_report_exit_withdrawals x ON x.request_id=r.id
        WHERE r.order_id=$1 AND r.org_id=$2 ORDER BY r.created_at DESC`,
      [order.id, orgId, actor.id],
    )
  ).rows;

  const exitUnits=(await earlyExitUnits(db,orgId,order.id)).filter(u=>u.reason_keys.length);
  const sendItemsStatus = await computeSendItemsStatus(db, order);
  const instructions = videoRouteUnavailable ? {
    zh: "请暂停寄样，联系客户支持核对已购买视频服务的收件仓。请勿改寄其他仓。",
    en: "Pause shipment. Ask support to verify the receiving warehouse for your purchased video service. Do not ship to another warehouse.",
  } : buildSupplierInstructions({
    receivingCode: currentReceiving.receiving_code,
    address: currentReceiving.warehouse_address ?? frozenAddr,
    orderNo: order.public_no,
    groups: serviceGroups,
  });

  const batchEvidence = batchChoiceEvidence(config, lockedOrder.state);
  const hasCompareGroup = serviceGroups.some((g) => g.service_type === "compare") || orderLines.some((l) => l.service_code === "compare");
  const hasRefMatchGroup = serviceGroups.some((g) => g.service_type === "reference_match") || orderLines.some((l) => l.service_code === "reference_match");

  return {
    unlocked: true,
    order: {
      id: order.id,
      public_no: order.public_no,
      state: order.state,
      paid_at: order.paid_at,
      send_items_status: sendItemsStatus,
      next_step_cta: videoRouteUnavailable ? "Contact support before shipping" :
        sendItemsStatus === "partial_report_ready"
          ? "View available reports while remaining items are processed"
          : sendItemsStatus === "report_ready"
          ? "View report & arrange disposition"
          : sendItemsStatus === "action_required"
            ? "Resolve pending action items"
            : linkedParcels.length === 0
              ? "Copy shipping instructions or add seller tracking"
              : "Track inbound arrival & inspection readiness",
    },
    receiving: {
      receiving_code: currentReceiving.receiving_code,
      warehouse_address_status: currentReceiving.warehouse_address_status,
      video_route_unavailable: videoRouteUnavailable,
      current_default_address: currentReceiving.warehouse_address,
      order_frozen_snapshot: frozenAddr,
      address_rotated: addressRotated,
      supplier_instructions_zh: instructions.zh,
      supplier_instructions_en: instructions.en,
      no_special_qc_label_required: true,
    },
    service_groups: serviceGroups.map((g) => ({
      ...g,
      variants: Array.isArray(linesByGroup.get(g.id)?.attributes?.expected_lines)
        ? linesByGroup.get(g.id)!.attributes.expected_lines : [],
      purchase_materials: materials.filter((m) => String(m.service_group_id) === g.id),
      bindings: bindingRows.filter((b) => String(b.service_group_id) === g.id),
    })),
    order_lines: orderLines,
    purchase_materials: materials,
    parcels: linkedParcels.map((p) => {
      const receivedLocked = Boolean(
        p.package_id && (Number(p.received_quantity ?? 0) > 0 || p.frozen),
      );
      return {
        ...p,
        address_snapshot_is_historical: Boolean(
          currentDefaultId && p.address_id && String(p.address_id) !== String(currentDefaultId),
        ),
        editable_bindings: !receivedLocked,
        bindings: bindingRows.filter((b) => String(b.advice_id) === p.advice_id),
      };
    }),
    unlinked_parcels: unlinkedParcels,
    pending_attribution_requests: pendingAttributions,
    exit_requests: exitRequests,
    exit_units: exitUnits.map(({item_id,code,package_code,declared_deadline,reason_keys,enabled_dispatch_channels})=>({
      item_id,code,package_code,declared_deadline,reason_keys,enabled_dispatch_channels,
    })),
    exit_fees: await exitFees(db,orgId,order.id,exitUnits.map(u=>u.item_id)),
    preferences: {
      ...batchEvidence,
      allow_partial_batch_inspection: Boolean(config.allow_partial_batch_inspection),
      batch_delivery_mode: String(config.batch_delivery_mode),
      tracking_pending_declared: Boolean(config.tracking_pending_declared),
      customer_shipping_note: config.customer_shipping_note ?? null,
      effective_group_rules: {
        standard_inspection_supports_independent_batches:
          batchEvidence.batch_choice_editable && batchEvidence.batch_choice === "independent_first",
        compare_requires_all_samples_ready: hasCompareGroup,
        reference_match_requires_valid_benchmark: hasRefMatchGroup,
      },
    },
  };
}

// Serialize with actual receiving and identification. A customer may still
// link a known, counted but unallocated zero-order parcel for the first time
// (T63). That never edits the physical count or bypasses assigned identity.
async function requireMutableDeclaration(
  db:DB,orgId:string,adviceId:string,firstLink=false,
) {
  await one(db,"SELECT id FROM package_advices WHERE id=$1 AND org_id=$2 FOR UPDATE",[adviceId,orgId]);
  await db.query("SELECT id FROM packages WHERE advice_id=$1 AND org_id=$2 ORDER BY id FOR UPDATE",[adviceId,orgId]);
  const blocked=await db.query(
    `SELECT 1 FROM packages p WHERE p.advice_id=$1 AND p.org_id=$2 AND (
       ${frozenParcelSql}
       OR (coalesce(p.received_quantity,0)>0 AND (NOT $3::boolean OR
           EXISTS (SELECT FROM advice_orders ao WHERE ao.advice_id=p.advice_id AND ao.org_id=p.org_id)))
     ) LIMIT 1`,[adviceId,orgId,firstLink]);
  guard(!blocked.rowCount,"PARCEL_LOCKED_AFTER_RECEIPT",
    "This parcel has been counted or identified. Contact support for controlled updates.",409);
}

// A second registration/link may add another group, but is not a PATCH.
// In particular the order-level unique key cannot hold two unrelated lines.
async function requireNewBindingTarget(
  db:DB,scope:{orgId:string;orderId:string;adviceId:string;bindingSource:string},
  groupId:string|null,lineId:string|null,
) {
  // Controlled attribution is a distinct, verified workflow. Only the two
  // customer declaration paths must be insert-only, never implicit edits.
  if (scope.bindingSource!=="customer_predeclare" && scope.bindingSource!=="customer_post_link") return;
  const existing=await db.query(
    `SELECT 1 FROM parcel_group_bindings
      WHERE org_id=$1 AND order_id=$2 AND advice_id=$3
      AND (service_group_id IS NOT DISTINCT FROM $4::uuid OR order_line_id=$5)
      LIMIT 1`,[scope.orgId,scope.orderId,scope.adviceId,groupId,lineId]);
  guard(!existing.rowCount,"PARCEL_BINDING_EXISTS","Edit the existing binding instead of registering it again.",409);
}

export async function registerOrderParcels(db: DB, actor: Actor, orderId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const parsed = registerOrderParcelsInputSchema.parse(rawInput);
  const items = "parcels" in parsed ? parsed.parcels : [parsed];
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);

  const { order, currentReceiving, videoRoute } = await ensureOrderSendItemsInitialized(db, orderId, orgId, actor.id);
  guard(
    ["awaiting_samples", "on_hold", "queued", "inspecting"].includes(order.state),
    "ORDER_NOT_ACCEPTING_PARCELS",
    "Parcels can only be added while the order is awaiting samples or actively receiving.",
    409,
  );
  const defaultAddressId = currentReceiving.warehouse_address_id;

  const registered: Array<{ advice_id: string; tracking_no: string; state: string; group_ids: string[] }> = [];
  for (const item of items) {
    const addrId = item.address_id ?? defaultAddressId;
    guard(!videoRoute || (defaultAddressId && addrId === defaultAddressId), "COMMERCIAL_VIDEO_SCOPE_INVALID",
      "Use the receiving warehouse confirmed for this video order.", 409);
    guard(addrId, "WAREHOUSE_ADDRESS_UNAVAILABLE", "No active warehouse receiving address is currently configured.", 503);
    const refs = await validateBindingReferences(db, orgId, order.id, {
      service_group_ids: item.service_group_ids,
      order_line_ids: item.order_line_ids,
      purchase_material_ids: item.purchase_material_ids,
    });
    const res = await advise(db, actor, {
      tracking_no: item.tracking_no,
      address_id: addrId,
      carrier_code: item.carrier_code,
      order_ids: [order.id],
      late_comparison_order_id: item.late_comparison_order_id,
    });
    await requireMutableDeclaration(db,orgId,res.id);
    await upsertParcelGroupBindings(db, {
      orgId,
      adviceId: res.id,
      orderId: order.id,
      actorId: actor.id,
      groupIds: refs.groupIds,
      lineIds: refs.lineIds,
      expectedParcelQty: item.expected_parcel_qty ?? null,
      supplierAlias: item.supplier_alias ?? null,
      poRef: item.po_ref ?? null,
      declaredReturnDeadlineAt: item.declared_return_deadline_at ?? null,
      purchaseMaterialIds: refs.materialIds,
      customerNote: item.customer_note ?? null,
      bindingSource: "customer_predeclare",
    });
    registered.push({
      advice_id: res.id,
      tracking_no: waybill(item.tracking_no),
      state: res.state,
      group_ids: refs.groupIds,
    });
  }

  await db.query(
    `UPDATE order_send_items_configs
     SET updated_at = now(), updated_by = $2
     WHERE order_id = $1`,
    [order.id, actor.id],
  );
  await audit(db, actor, "send_items.parcels_registered", "orders", order.id, {
    count: registered.length,
    advice_ids: registered.map((r) => r.advice_id),
  });
  return { order_id: order.id, parcels: registered };
}

export async function linkExistingParcelToOrderGroups(db: DB, actor: Actor, orderId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const input = linkOrderParcelInputSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);

  const { order } = await ensureOrderSendItemsInitialized(db, orderId, orgId, actor.id);
  const declarations="bindings" in input ? input.bindings : [input];
  await requireMutableDeclaration(db,orgId,input.advice_id,true);
  const linked=await linkParcelToOrder(db,actor,input.advice_id,{order_id:order.id});
  const serviceGroupIds:string[]=[];
  for (const row of declarations) {
    const refs=await validateBindingReferences(db,orgId,order.id,row);
    // Checks see earlier rows in this same transaction. All rows and the
    // advice/order link roll back together on a conflict or a bad reference.
    serviceGroupIds.push(...refs.groupIds);
    guard(serviceGroupIds.length<=20,"PARCEL_BINDING_LINES_AMBIGUOUS","Declare at most 20 service groups.",422);
    await upsertParcelGroupBindings(db,{
      orgId,adviceId:input.advice_id,orderId:order.id,actorId:actor.id,
      groupIds:refs.groupIds,lineIds:refs.lineIds,
      expectedParcelQty:row.expected_parcel_qty ?? null,
      supplierAlias:row.supplier_alias ?? null,poRef:row.po_ref ?? null,
      declaredReturnDeadlineAt:row.declared_return_deadline_at ?? null,
      purchaseMaterialIds:refs.materialIds,customerNote:row.customer_note ?? null,
      bindingSource:"customer_post_link",
    });
  }
  return {...linked,service_group_ids:serviceGroupIds};
}

export async function updateOrderParcelBinding(
  db: DB,
  actor: Actor,
  orderId: string,
  adviceId: string,
  rawInput: unknown,
) {
  await requireCustomerActive(db, actor);
  const input = updateParcelBindingSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);

  const { order } = await ensureOrderSendItemsInitialized(db, orderId, orgId, actor.id);
  const linkRow = (
    await db.query<{ advice_id: string }>(
      `SELECT advice_id FROM advice_orders WHERE advice_id = $1 AND order_id = $2 AND org_id = $3`,
      [adviceId, order.id, orgId],
    )
  ).rows[0];
  guard(linkRow, "PARCEL_NOT_LINKED_TO_ORDER", "Parcel advice is not linked to this order.", 404);

  await requireMutableDeclaration(db,orgId,adviceId);
  const refs=await validateBindingReferences(db,orgId,order.id,{
    service_group_ids:input.service_group_ids ?? [],
    order_line_ids:input.order_line_ids ?? [],
    purchase_material_ids:input.purchase_material_ids ?? [],
  });
  const rows=(await db.query<{id:string;service_group_id:string|null;order_line_id:string|null;binding_revision:string;purchase_material_ids:string[]}>(
    `SELECT id,service_group_id,order_line_id,purchase_material_ids,(extract(epoch FROM updated_at)*1000000)::bigint::text binding_revision
       FROM parcel_group_bindings WHERE org_id=$1 AND order_id=$2 AND advice_id=$3
      ORDER BY created_at,id FOR UPDATE`,[orgId,order.id,adviceId])).rows;
  const conflict="Select a single parcel binding. Refresh the parcel and review each group separately.";
  guard(refs.groupIds.length<=1 && refs.lineIds.length<=1,"PARCEL_BINDING_TARGET_REQUIRED",conflict,409);

  // A legacy one-row PATCH remains valid. On a multi-group waybill, an
  // explicit matching group can identify ONE row; no first-row fallback.
  const selected=input.binding_id ? rows.find(r=>r.id===input.binding_id) :
    input.append_binding ? undefined : rows.length===1 ? rows[0] :
      refs.groupIds.length===1 ? rows.find(r=>r.service_group_id===refs.groupIds[0]) : undefined;
  if (input.binding_id) guard(selected,"PARCEL_BINDING_NOT_FOUND","Binding not found on this parcel.",404);
  guard(selected || input.append_binding || (!rows.length && input.service_group_ids!==undefined),
    "PARCEL_BINDING_TARGET_REQUIRED",conflict,409);
  guard(!input.expected_binding_revision || input.expected_binding_revision===selected?.binding_revision,
    "PARCEL_BINDING_CHANGED","The parcel was edited. Refresh and review the current binding.",409);

  const groupId=input.service_group_ids===undefined ? selected?.service_group_id??null : refs.groupIds[0]??null;
  guard(!rows.some(r=>r.id!==selected?.id && r.service_group_id===groupId),
    "PARCEL_BINDING_EXISTS","This group is already linked. Edit the existing binding instead.",409);
  const groupChanged=!selected || groupId!==selected.service_group_id;
  let lineId=input.order_line_ids!==undefined ? refs.lineIds[0]??null : selected?.order_line_id??null;
  if (groupChanged && input.order_line_ids===undefined) {
    // A moved group cannot inherit a representative line from its sibling.
    lineId=groupId ? (await db.query<{id:string}>(
      `SELECT id FROM order_lines WHERE org_id=$1 AND order_id=$2 AND options->>'service_group_id'=$3
         ORDER BY id LIMIT 1`,[orgId,order.id,groupId])).rows[0]?.id??null : null;
  }
  if (lineId && groupId && input.order_line_ids!==undefined) {
    const match=await db.query(
      `SELECT id FROM order_lines WHERE id=$1 AND org_id=$2 AND order_id=$3
          AND options->>'service_group_id'=$4`,
      [lineId,orgId,order.id,groupId]);
    guard(match.rowCount,"ORDER_LINE_NOT_IN_ORDER","The line does not belong to the selected group.",404);
  }

  if (lineId && (!selected || lineId!==selected.order_line_id)) {
    guard(!rows.some(r=>r.id!==selected?.id && r.order_line_id===lineId),
      "PARCEL_BINDING_EXISTS","This order line is already declared.",409);
  }
  if (selected && (groupChanged || lineId!==selected.order_line_id)) {
    guard(input.binding_id && input.expected_binding_revision && input.confirm_target_change===true,
      "PARCEL_BINDING_CONFIRM_REQUIRED","Confirm the new target and each fact to carry across.",409);
    if (input.purchase_material_ids===undefined && selected.purchase_material_ids.length) {
      await validateBindingReferences(db,orgId,order.id,{
        service_group_ids:[],order_line_ids:[],purchase_material_ids:selected.purchase_material_ids,
      });
    }
  }
  const materialIds=input.purchase_material_ids===undefined ? undefined : refs.materialIds;
  const saved=selected ? await one<{id:string;binding_revision:string}>(db,
    `UPDATE parcel_group_bindings SET service_group_id=$5,order_line_id=$6,
        expected_parcel_qty=CASE WHEN $7::boolean THEN $8::int ELSE expected_parcel_qty END,
        supplier_alias=CASE WHEN $9::boolean THEN $10::text ELSE supplier_alias END,
        po_ref=CASE WHEN $11::boolean THEN $12::text ELSE po_ref END,
        declared_return_deadline_at=CASE WHEN $13::boolean THEN $14::timestamptz ELSE declared_return_deadline_at END,
        purchase_material_ids=CASE WHEN $15::boolean THEN $16::uuid[] ELSE purchase_material_ids END,
        customer_note=CASE WHEN $17::boolean THEN $18::text ELSE customer_note END,
        updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond')
      WHERE id=$1 AND org_id=$2 AND order_id=$3 AND advice_id=$4
      RETURNING id,(extract(epoch FROM updated_at)*1000000)::bigint::text binding_revision`,
    [selected.id,orgId,order.id,adviceId,groupId,lineId,
     input.expected_parcel_qty!==undefined,input.expected_parcel_qty??null,
     input.supplier_alias!==undefined,input.supplier_alias??null,input.po_ref!==undefined,input.po_ref??null,
     input.declared_return_deadline_at!==undefined,input.declared_return_deadline_at??null,
     materialIds!==undefined,materialIds??[],input.customer_note!==undefined,input.customer_note??null])
    : await one<{id:string;binding_revision:string}>(db,
      `INSERT INTO parcel_group_bindings
          (org_id,advice_id,order_id,service_group_id,order_line_id,expected_parcel_qty,supplier_alias,po_ref,
           declared_return_deadline_at,purchase_material_ids,customer_note,binding_source,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'customer_predeclare',$12)
        RETURNING id,(extract(epoch FROM updated_at)*1000000)::bigint::text binding_revision`,
      [orgId,adviceId,order.id,groupId,lineId,input.expected_parcel_qty??null,input.supplier_alias??null,
        input.po_ref??null,input.declared_return_deadline_at??null,materialIds??[],input.customer_note??null,actor.id]);

  const serviceGroupIds=rows.filter(r=>r.id!==selected?.id).flatMap(r=>r.service_group_id?[r.service_group_id]:[]);
  if (groupId) serviceGroupIds.push(groupId);
  await audit(db,actor,"send_items.parcel_binding_updated","package_advices",adviceId,{
    order_id:order.id,service_group_ids:serviceGroupIds,binding_id:saved.id,
    previous_target:selected?{service_group_id:selected.service_group_id,order_line_id:selected.order_line_id}:null,
    target:{service_group_id:groupId,order_line_id:lineId},target_change_confirmed:input.confirm_target_change===true,
    previous_revision:selected?.binding_revision??null,binding_revision:saved.binding_revision,
    changed_fields:Object.keys(input).filter(k=>!["binding_id","expected_binding_revision","append_binding","confirm_target_change"].includes(k)),
  });
  return {advice_id:adviceId,order_id:order.id,service_group_ids:serviceGroupIds,
    binding_id:saved.id,binding_revision:saved.binding_revision};
}

export async function updateOrderSendItemsPreferences(db: DB, actor: Actor, orderId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const input = updateSendItemsPreferencesSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);

  const { order, config } = await ensureOrderSendItemsInitialized(db, orderId, orgId, actor.id);
  const previous = batchChoiceEvidence(config, order.state);
  const requested = requestedBatchChoice(input);
  const choiceIgnored = requested === null && input.batch_delivery_mode === "independent_first";
  const confirmed = requested !== null && input.confirm_batch_choice === true &&
    input.batch_delivery_mode === requested && input.allow_partial_batch_inspection === (requested === "independent_first");
  const expected = input.expected_batch_choice_revision;
  const conflict = "Your batch choice changed. Review the current choice and confirm again.";
  if (requested !== null) {
    guard(previous.batch_choice_editable, "ORDER_NOT_EDITABLE", "This order no longer accepts batch choices.");
    // An unversioned legacy request may only restrict, never grant or sign an authorization.
    if (input.confirm_batch_choice === true || expected !== undefined) {
      guard(expected !== undefined && expected === previous.batch_choice_revision, "VERSION_CONFLICT", conflict);
    }
  }
  const choiceChanged = requested !== null && (confirmed
    ? requested !== previous.batch_choice
    : config.batch_delivery_mode !== "wait_for_all" || config.allow_partial_batch_inspection !== false);
  const nextMode = requested ?? config.batch_delivery_mode;
  const nextPartial = requested === null ? config.allow_partial_batch_inspection : requested === "independent_first";

  const updated = (await db.query<Record<string, any>>(
    `UPDATE order_send_items_configs
     SET allow_partial_batch_inspection = $3,
         batch_delivery_mode = $4,
         tracking_pending_declared = COALESCE($5, tracking_pending_declared),
         tracking_pending_resolved_at = CASE WHEN tracking_pending_declared AND $5::boolean IS FALSE
           THEN clock_timestamp() ELSE tracking_pending_resolved_at END,
         customer_shipping_note = CASE WHEN $6::boolean THEN $7 ELSE customer_shipping_note END,
         batch_choice_at = CASE WHEN NOT $9::boolean THEN batch_choice_at WHEN $10::boolean THEN clock_timestamp() END,
         batch_choice_by = CASE WHEN NOT $9::boolean THEN batch_choice_by WHEN $10::boolean THEN $8 END,
         batch_choice_revision = batch_choice_revision + CASE WHEN $9::boolean THEN 1 ELSE 0 END,
         updated_at = clock_timestamp(),
         updated_by = $8
     WHERE order_id = $1 AND org_id = $2 AND batch_choice_revision = $11
     RETURNING *`,
    [
      order.id,
      orgId,
      nextPartial,
      nextMode,
      input.tracking_pending_declared ?? null,
      input.customer_shipping_note !== undefined,
      input.customer_shipping_note ?? null,
      actor.id,
      choiceChanged,
      confirmed,
      previous.batch_choice_revision,
    ],
  )).rows[0];
  guard(updated, "VERSION_CONFLICT", conflict);
  const evidence = batchChoiceEvidence(updated, order.state);
  await audit(db, actor, "send_items.preferences_updated", "orders", order.id, {
    ...evidence,
    previous_batch_choice: previous.batch_choice,
    previous_batch_choice_at: previous.batch_choice_at,
    previous_batch_choice_revision: previous.batch_choice_revision,
    expected_batch_choice_revision: expected ?? null,
    batch_choice_submitted: requested !== null,
    batch_choice_confirmed: confirmed,
    batch_choice_restricted_only: requested === "wait_for_all" && !confirmed,
    batch_choice_ignored: choiceIgnored,
    batch_choice_changed: choiceChanged,
    requested_batch_delivery_mode: input.batch_delivery_mode ?? null,
    requested_allow_partial_batch_inspection: input.allow_partial_batch_inspection ?? null,
    allow_partial_batch_inspection: updated.allow_partial_batch_inspection,
    batch_delivery_mode: updated.batch_delivery_mode,
    tracking_pending_declared: updated.tracking_pending_declared,
  });
  if (order.state==="awaiting_samples" && (choiceChanged ||
      (config.tracking_pending_declared && input.tracking_pending_declared===false))) {
    await readyOrder(db,order.id);
  }
  return {
    order_id: order.id,
    ...evidence,
    batch_choice_ignored: choiceIgnored,
    allow_partial_batch_inspection: updated.allow_partial_batch_inspection,
    batch_delivery_mode: updated.batch_delivery_mode,
    tracking_pending_declared: updated.tracking_pending_declared,
    customer_shipping_note: updated.customer_shipping_note,
  };
}

export async function createParcelAttributionRequest(db: DB, actor: Actor, packageId: string, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "support", "super_admin");
  const input = createAttributionRequestSchema.parse(rawInput);

  const pkgLookup = (
    await db.query<{ id: string; org_id: string | null }>(
      `SELECT id, org_id FROM packages WHERE id = $1`,
      [packageId],
    )
  ).rows[0];
  guard(pkgLookup, "NOT_FOUND", "Package not found.", 404);
  guard(
    pkgLookup.org_id,
    "PARCEL_OWNER_UNVERIFIED",
    "Verify customer ownership before dispatching candidate-order attribution confirmation.",
    409,
  );
  const pkgOrgId = pkgLookup.org_id;
  await lock(db, `org:${pkgOrgId}`);

  const pkg = (
    await db.query<{ id: string; code: string; org_id: string; advice_id: string | null }>(
      `SELECT id, code, org_id, advice_id FROM packages WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [packageId, pkgOrgId],
    )
  ).rows[0];
  guard(pkg, "NOT_FOUND", "Package not found.", 404);

  const existingPending = (
    await db.query<{ id: string }>(
      `SELECT id FROM parcel_attribution_requests WHERE package_id = $1 AND status = 'pending_customer'`,
      [packageId],
    )
  ).rows[0];
  guard(
    !existingPending,
    "ATTRIBUTION_REQUEST_ALREADY_PENDING",
    "A customer attribution confirmation request is already pending for this parcel.",
    409,
  );

  // Verify every photo is ready and strictly bound to this package + org
  const mediaIds = [...new Set(input.photo_media_ids)];
  const mediaRows = (
    await db.query<{ id: string }>(
      `SELECT id FROM media_assets
       WHERE id = ANY($1::uuid[]) AND package_id = $2 AND org_id = $3 AND status = 'ready'`,
      [mediaIds, packageId, pkgOrgId],
    )
  ).rows;
  guard(
    mediaRows.length === mediaIds.length,
    "EVIDENCE_MISMATCH",
    "All attribution photos must be ready media assets belonging strictly to this parcel and organization.",
    422,
  );

  // Verify all candidate orders & service groups strictly belong to pkgOrgId and are paid (never cross-customer!)
  const enrichedCandidates: Array<{
    order_id: string;
    order_public_no: string;
    service_group_id: string | null;
    group_short_code: string | null;
    group_label: string | null;
    service_type: string | null;
    expected_inbound_qty: number | null;
    purchased_base_inspection_qty: number | null;
    note: string | null;
  }> = [];

  for (const cand of input.candidates) {
    const ord = (
      await db.query<{ id: string; public_no: string; org_id: string; paid_at: string | null }>(
        `SELECT id, public_no, org_id, paid_at FROM orders WHERE id = $1 AND org_id = $2`,
        [cand.order_id, pkgOrgId],
      )
    ).rows[0];
    guard(
      ord && ord.paid_at,
      "CANDIDATE_ORG_MISMATCH",
      "Candidate order must belong strictly to the parcel owner organization and have confirmed payment.",
      422,
    );

    let grpRow: {
      id: string;
      group_short_code: string | null;
      group_label: string;
      service_type: string;
      expected_inbound_qty: number;
      purchased_base_inspection_qty: number;
    } | null = null;
    if (cand.service_group_id) {
      grpRow =
        (
          await db.query<{
            id: string;
            group_short_code: string | null;
            group_label: string;
            service_type: string;
            expected_inbound_qty: number;
            purchased_base_inspection_qty: number;
          }>(
            `SELECT id, group_short_code, group_label, service_type, expected_inbound_qty, purchased_base_inspection_qty
             FROM commerce_service_groups
             WHERE id = $1 AND converted_order_id = $2 AND org_id = $3`,
            [cand.service_group_id, ord.id, pkgOrgId],
          )
        ).rows[0] ?? null;
      guard(
        grpRow,
        "CANDIDATE_ORG_MISMATCH",
        "Candidate service_group_id must belong to the candidate paid order and same customer organization.",
        422,
      );
    }

    enrichedCandidates.push({
      order_id: ord.id,
      order_public_no: ord.public_no,
      service_group_id: grpRow?.id ?? null,
      group_short_code: grpRow?.group_short_code ?? null,
      group_label: grpRow?.group_label ?? null,
      service_type: grpRow?.service_type ?? null,
      expected_inbound_qty: grpRow?.expected_inbound_qty ?? null,
      purchased_base_inspection_qty: grpRow?.purchased_base_inspection_qty ?? null,
      note: cand.note ?? null,
    });
  }

  const reqId = uuid();
  const ticketId = uuid();
  const ticketNo = code("ATTR-");
  await db.query(
    `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details, next_action_at)
     VALUES ($1, $2, $3, $4, 'identity_unclear', 'waiting_customer', $5, $6::jsonb, now() + interval '48 hours')`,
    [
      ticketId,
      ticketNo,
      pkgOrgId,
      enrichedCandidates[0].order_id,
      `Confirm parcel ${pkg.code} target order/group`,
      JSON.stringify({
        parcel_attribution_request_id: reqId,
        package_id: packageId,
        package_code: pkg.code,
        observed_qty: input.observed_qty,
        candidate_orders: enrichedCandidates.map((c) => c.order_public_no),
      }),
    ],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body, media_ids)
     VALUES ($1, $2, 'staff', $3, 'message', $4, $5::uuid[])`,
    [
      uuid(),
      ticketId,
      actor.id,
      `Warehouse received parcel ${pkg.code} (${input.observed_qty} items observed): ${input.observed_summary}. Please select which order/group it belongs to, mark uncommissioned hold, or request exit.`,
      mediaIds,
    ],
  );

  const inserted = await one<Record<string, any>>(
    db,
    `INSERT INTO parcel_attribution_requests (
       id, org_id, package_id, advice_id, ticket_id, status,
       observed_qty, observed_summary, photo_media_ids, candidate_targets, created_by
     ) VALUES ($1, $2, $3, $4, $5, 'pending_customer', $6, $7, $8::uuid[], $9::jsonb, $10)
     RETURNING *`,
    [
      reqId,
      pkgOrgId,
      packageId,
      pkg.advice_id,
      ticketId,
      input.observed_qty,
      input.observed_summary,
      mediaIds,
      JSON.stringify(enrichedCandidates),
      actor.id,
    ],
  );

  await event(db, "ticket.reply", { ticket_id: ticketId, org_id: pkgOrgId, dedupe_key: `parcel-attr:${reqId}` });
  await audit(db, actor, "parcel_attribution.requested", "packages", packageId, {
    attribution_request_id: reqId,
    candidate_order_ids: [...new Set(enrichedCandidates.map((c) => c.order_id))],
  });
  return { ...inserted, ticket_public_no: ticketNo };
}

export async function listCustomerAttributionRequests(db: DB, actor: Actor) {
  const orgId = organization(actor);
  const rows = (
    await db.query<Record<string, any>>(
      `SELECT par.*, p.code AS package_code,
              (SELECT tr.tracking_norm FROM tracking_records tr
               WHERE tr.package_id = p.id AND tr.direction = 'inbound' AND tr.closed_at IS NULL LIMIT 1) AS tracking_norm
       FROM parcel_attribution_requests par
       JOIN packages p ON p.id = par.package_id AND p.org_id = par.org_id
       WHERE par.org_id = $1
       ORDER BY (par.status = 'pending_customer') DESC, par.created_at DESC`,
      [orgId],
    )
  ).rows;
  return { requests: rows };
}

export async function resolveParcelAttributionRequest(db: DB, actor: Actor, requestId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const input = resolveAttributionRequestSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);

  const reqRow = (
    await db.query<Record<string, any>>(
      `SELECT par.*, p.advice_id AS pkg_advice_id, p.code AS package_code, p.condition_note
       FROM parcel_attribution_requests par
       JOIN packages p ON p.id = par.package_id AND p.org_id = par.org_id
       WHERE par.id = $1 AND par.org_id = $2
       FOR UPDATE OF par`,
      [requestId, orgId],
    )
  ).rows[0];
  guard(reqRow, "NOT_FOUND", "Parcel attribution request not found.", 404);
  guard(
    reqRow.status === "pending_customer",
    "ATTRIBUTION_ALREADY_RESOLVED",
    "This parcel attribution request has already been resolved.",
    409,
  );

  let nextStatus: "resolved_assigned" | "resolved_uncommissioned_hold" | "resolved_exit_requested";
  let resolutionPayload: Record<string, any> = {};

  if (input.action === "assign_targets") {
    const seenTargets = new Set<string>();
    for (const target of input.targets) {
      const targetKey = `${target.order_id}:${target.service_group_id ?? ""}`;
      guard(
        !seenTargets.has(targetKey),
        "DUPLICATE_ATTRIBUTION_TARGET",
        "Each candidate order or service group may appear only once per attribution confirmation.",
        422,
      );
      seenTargets.add(targetKey);
    }
    const observedQty = Number(reqRow.observed_qty ?? 0);
    if (observedQty > 0) {
      const totalAllocated = input.targets.reduce((sum, t) => sum + t.allocated_qty, 0);
      guard(
        totalAllocated === observedQty,
        "ATTRIBUTION_QTY_MISMATCH",
        "Allocated quantities across targets must match the observed parcel item count.",
        422,
      );
    }
    const adviceId = (reqRow.advice_id ?? reqRow.pkg_advice_id) ? String(reqRow.advice_id ?? reqRow.pkg_advice_id) : null;
    for (const target of input.targets) {
      const { order } = await ensureOrderSendItemsInitialized(db, target.order_id, orgId, actor.id);
      if (target.service_group_id) {
        const grp = (
          await db.query<{ id: string }>(
            `SELECT id FROM commerce_service_groups WHERE id = $1 AND converted_order_id = $2 AND org_id = $3`,
            [target.service_group_id, order.id, orgId],
          )
        ).rows[0];
        guard(grp, "SERVICE_GROUP_NOT_IN_ORDER", "Selected service group does not belong to target order.", 404);
      }
      if (adviceId) {
        await db.query(
          `INSERT INTO advice_orders (advice_id, order_id, org_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [adviceId, order.id, orgId],
        );
        await upsertParcelGroupBindings(db, {
          orgId,
          adviceId,
          orderId: order.id,
          actorId: actor.id,
          groupIds: target.service_group_id ? [target.service_group_id] : [],
          lineIds: [],
          expectedParcelQty: target.allocated_qty,
          purchaseMaterialIds: [],
          customerNote: target.note ?? input.note ?? null,
          bindingSource: "customer_attribution_confirm",
        });
      }
    }
    nextStatus = "resolved_assigned";
    resolutionPayload = { targets: input.targets, note: input.note ?? null };
  } else if (input.action === "hold_as_uncommissioned") {
    // Hold safely without creating any paid inspection tasks
    await db.query(
      `UPDATE packages
       SET condition_note = COALESCE(condition_note || ' | ', '') || $2,
           revision = revision + 1
       WHERE id = $1 AND org_id = $3`,
      [reqRow.package_id, `[uncommissioned_hold] ${input.reason}`, orgId],
    );
    nextStatus = "resolved_uncommissioned_hold";
    resolutionPayload = { reason: input.reason, uncommissioned_hold: true };
  } else {
    const { order } = await ensureOrderSendItemsInitialized(db, input.order_id, orgId, actor.id);
    const exitReq = await createPreReportExitRequestInternal(db, actor, order.id, orgId, {
      package_id: String(reqRow.package_id),
      advice_id: reqRow.advice_id ? String(reqRow.advice_id) : null,
      service_group_ids: [],
      reason: input.exit_reason,
      exit_action: input.exit_action,
      destination: input.destination,
      customer_note: input.note,
    });
    nextStatus = "resolved_exit_requested";
    resolutionPayload = { exit_request_id: exitReq.id, order_id: order.id };
  }

  const updated = await one<Record<string, any>>(
    db,
    `UPDATE parcel_attribution_requests
     SET status = $2,
         resolution_action = $3,
         resolution_payload = $4::jsonb,
         resolved_by = $5,
         resolved_at = now(),
         updated_at = now()
     WHERE id = $1 AND status = 'pending_customer'
     RETURNING *`,
    [requestId, nextStatus, input.action, JSON.stringify(resolutionPayload), actor.id],
  );

  if (reqRow.ticket_id) {
    await db.query(
      `UPDATE tickets SET state = 'resolved', resolved_at = now(), next_action_at = null, revision = revision + 1
       WHERE id = $1 AND org_id = $2`,
      [reqRow.ticket_id, orgId],
    );
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body)
       VALUES ($1, $2, 'customer', $3, 'message', $4)`,
      [uuid(), reqRow.ticket_id, actor.id, `Customer confirmed parcel attribution decision: ${input.action}`],
    );
  }

  await audit(db, actor, "parcel_attribution.resolved", "parcel_attribution_requests", requestId, {
    action: input.action,
    status: nextStatus,
  });
  return updated;
}

export async function submitParcelClaim(
  db: DB,
  actor: Actor,
  rawFields: z.infer<typeof parcelClaimJsonSchema>,
  photoBytes?: Buffer,
) {
  await requireCustomerActive(db, actor);
  const orgId = organization(actor);
  const tracking = waybill(rawFields.tracking_no);
  await lock(db, `org:${orgId}`);
  await lock(db, `waybill:${tracking}`);
  const carrierCode = await validCarrier(db, rawFields.carrier_code);

  const matches = await candidates(db, tracking, carrierCode);
  if (matches.some((m) => m.org_id === orgId && m.package_id)) {
    throw new Problem("PARCEL_ALREADY_CLAIMED", "This parcel is already bound to your account.", 409);
  }
  if (matches.some((m) => m.org_id && m.org_id !== orgId)) {
    throw new Problem(
      "TRACKING_CLAIM_CONFLICT",
      "This tracking number cannot be claimed automatically. Contact support if you need verification.",
      409,
    );
  }
  const crossOrgPendingClaim = (
    await db.query<{ id: string }>(
      `SELECT k.id FROM tickets k
       WHERE k.org_id <> $1 AND k.category = 'identity_unclear'
         AND k.details ? 'proof_id'
         AND k.details->>'tracking_no' = $2
         AND (
           k.details->>'carrier_code' = $3
           OR EXISTS (
             SELECT 1 FROM tracking_records tr
             WHERE tr.tracking_norm = $2 AND tr.closed_at IS NULL AND tr.carrier_code IS NULL
           )
         )
         AND ${pendingIntakeClaimSql}
       LIMIT 1`,
      [orgId, tracking, carrierCode],
    )
  ).rows[0];
  if (crossOrgPendingClaim) {
    throw new Problem(
      "TRACKING_CLAIM_CONFLICT",
      "This tracking number cannot be claimed automatically. Contact support if you need verification.",
      409,
    );
  }

  const alreadyApproved = (
    await db.query<{ id: string }>(
      `SELECT k.id FROM tickets k
       WHERE k.org_id = $1 AND k.category = 'identity_unclear'
         AND k.details->>'decision' = 'approve'
         AND k.details->>'tracking_no' = $2
         AND k.details->>'carrier_code' = $3
       LIMIT 1`,
      [orgId, tracking, carrierCode],
    )
  ).rows[0];
  guard(
    !alreadyApproved,
    "PARCEL_ALREADY_CLAIMED",
    "Ownership of this tracking number has already been approved for your account.",
    409,
  );

  if (rawFields.advice_id) {
    await one(
      db,
      `SELECT a.id FROM package_advices a
       JOIN tracking_records t ON t.advice_id = a.id
       WHERE a.id = $1 AND a.org_id = $2 AND t.closed_at IS NULL AND t.tracking_norm = $3
         AND coalesce(t.carrier_code, $4) = $4`,
      [rawFields.advice_id, orgId, tracking, carrierCode],
    );
  }

  const currentPending = (
    await db.query<{ id: string; public_no: string; state: string }>(
      `SELECT id, public_no, state FROM tickets k
       WHERE org_id = $1 AND category = 'identity_unclear'
         AND details ? 'proof_id'
         AND details->>'tracking_no' = $2 AND details->>'carrier_code' = $3
         AND ${pendingIntakeClaimSql}
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [orgId, tracking, carrierCode],
    )
  ).rows[0];
  if (currentPending) {
    return { ...currentPending, idempotent_replay: true };
  }

  let proofId: string | null = null;
  let purchaseMaterialId: string | null = null;
  if (photoBytes) {
    const proof = await savePhoto(db, actor, photoBytes, "attachment");
    proofId = proof.id;
  } else if (rawFields.proof_media_id) {
    const ownedMedia = (
      await db.query<{ id: string }>(
        `SELECT id FROM media_assets WHERE id = $1 AND org_id = $2 AND uploaded_by = $3 AND status = 'ready'`,
        [rawFields.proof_media_id, orgId, actor.id],
      )
    ).rows[0];
    guard(ownedMedia, "EVIDENCE_MISMATCH", "Referenced proof media does not belong to your account or is not ready.", 422);
    proofId = ownedMedia.id;
  } else if (rawFields.purchase_material_id) {
    const mat = (
      await db.query<{ id: string; media_id: string | null }>(
        `SELECT id, media_id FROM optional_purchase_materials WHERE id = $1 AND org_id = $2`,
        [rawFields.purchase_material_id, orgId],
      )
    ).rows[0];
    guard(mat, "PURCHASE_MATERIAL_NOT_FOUND", "Referenced purchase material does not belong to your account.", 404);
    purchaseMaterialId = mat.id;
    proofId = mat.media_id ?? mat.id;
  } else {
    throw new Problem(
      "EVIDENCE_REQUIRED",
      "Provide a shipment proof photo, uploaded proof_media_id, or purchase_material_id to claim a parcel.",
      422,
    );
  }

  const id = uuid();
  const ticket = await one<{ id: string; public_no: string; state: string }>(
    db,
    `INSERT INTO tickets (id, public_no, org_id, category, subject, details)
     VALUES ($1, $2, $3, 'identity_unclear', 'Inbound parcel ownership review', $4::jsonb)
     RETURNING id, public_no, state`,
    [
      id,
      code("CLAIM-"),
      orgId,
      JSON.stringify({
        tracking_no: tracking,
        carrier_code: carrierCode,
        applicant_id: actor.id,
        proof_id: proofId,
        ...(purchaseMaterialId ? { purchase_material_id: purchaseMaterialId } : {}),
        ...(rawFields.advice_id ? { advice_id: rawFields.advice_id } : {}),
        ...(rawFields.note ? { customer_note: rawFields.note } : {}),
      }),
    ],
  );
  await audit(db, actor, "request_intake_claim", "tickets", id, { tracking_no: tracking, carrier_code: carrierCode });
  return ticket;
}

async function createPreReportExitRequestInternal(
  db: DB,
  actor: Actor,
  orderId: string,
  orgId: string,
  input: z.infer<typeof preReportExitRequestSchema>,
) {
  const pubReport = (
    await db.query<{ id: string }>(
      `SELECT id FROM reports WHERE order_id = $1 AND published_version IS NOT NULL LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  guard(
    !pubReport,
    "REPORT_ALREADY_PUBLISHED_USE_DISPOSITION",
    "This order already has a published report; use standard post-report item dispositions instead.",
    409,
  );

  if (input.package_id) {
    const ownedPkg = (
      await db.query<{ id: string }>(`SELECT p.id FROM packages p WHERE p.id=$1 AND p.org_id=$2
         AND ($4::uuid IS NULL OR p.advice_id=$4)
         AND (EXISTS(SELECT FROM advice_orders ao WHERE ao.advice_id=p.advice_id AND ao.order_id=$3 AND ao.org_id=$2)
           OR EXISTS(SELECT FROM parcel_attribution_requests a CROSS JOIN LATERAL jsonb_array_elements(a.candidate_targets) c
             WHERE a.package_id=p.id AND a.org_id=$2 AND c->>'order_id'=($3::uuid)::text)
           OR EXISTS(SELECT FROM receiving_exceptions e WHERE e.package_id=p.id AND e.org_id=$2 AND e.order_id=$3)
           OR EXISTS(SELECT FROM warehouse_items w JOIN order_line_item_links l ON l.item_id=w.id
             JOIN order_lines ol ON ol.id=l.order_line_id
             WHERE w.package_id=p.id AND w.org_id=$2 AND l.unlinked_at IS NULL AND ol.order_id=$3))`,
        [input.package_id, orgId, orderId, input.advice_id??null])
    ).rows[0];
    guard(ownedPkg, "NOT_FOUND", "Referenced package not found in this organization.", 404);
  }
  if (input.advice_id) {
    const ownedAdv = (
      await db.query<{ id: string }>(`SELECT a.id FROM package_advices a WHERE a.id=$1 AND a.org_id=$2
        AND ($4::uuid IS NOT NULL OR EXISTS (SELECT FROM advice_orders ao WHERE ao.advice_id=a.id AND ao.order_id=$3 AND ao.org_id=$2))`,
        [input.advice_id,orgId,orderId,input.package_id??null])
    ).rows[0];
    guard(ownedAdv, "NOT_FOUND", "Referenced parcel advice not found in this organization.", 404);
  }
  const refs = await validateBindingReferences(db, orgId, orderId, {
    service_group_ids: input.service_group_ids,
    order_line_ids: [],
    purchase_material_ids: [],
  });

  guard(!input.seller_identity||input.exit_action==="return_to_seller","INVALID_REQUEST","Seller details require a seller return.",422);
  let destination:Record<string,unknown>|undefined=input.destination;
  if(input.address_book_id || input.address_snapshot_id) {
    guard(!input.destination && input.exit_action!=="hold_uncommissioned","INVALID_REQUEST","Choose one destination.",422);
    await checkCurrentAddressSelection(db,orgId,input.address_book_id,input.address_snapshot_id);
    destination=(await resolveAddressForDispatch(db,orgId,input.exit_action==="forward_domestic"?"to_domestic_address":input.exit_action,{
      address_book_id:input.address_book_id,address_snapshot_id:input.address_snapshot_id,
    })).destination;
  }
  if (input.exit_action !== "hold_uncommissioned") {
    guard(
      destination,
      "DESTINATION_REQUIRED",
      "Provide a domestic forward or seller return destination address for pre-report exit.",
      422,
    );
  }

  if(destination){
    guard(!/[*＊]{2,}/.test(String(destination.phone??"")),"MASKED_PHONE_NOT_DISPATCHABLE","Confirm the complete phone number.",422);
    guard(destination.member_code===undefined||String(destination.member_code).trim(),
      "DESTINATION_INCOMPLETE","Confirm the full original destination.",422);
  }
  const exitId = uuid();
  const ticketId = uuid();
  const ticketNo = code("EXIT-");
  await db.query(
    `INSERT INTO tickets (id, public_no, org_id, order_id, category, state, subject, details)
     VALUES ($1, $2, $3, $4, 'receipt_mismatch', 'waiting_internal', $5, $6::jsonb)`,
    [
      ticketId,
      ticketNo,
      orgId,
      orderId,
      `Pre-report exception exit request (${input.reason})`,
      JSON.stringify({
        pre_report_exit_request_id: exitId,
        reason: input.reason,
        exit_action: input.exit_action,
        package_id: input.package_id ?? null,
        service_group_ids: refs.groupIds,
      }),
    ],
  );
  await db.query(
    `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body)
     VALUES ($1, $2, 'customer', $3, 'message', $4)`,
    [uuid(), ticketId, actor.id, input.customer_note],
  );

  const row = await one<Record<string, any>>(
    db,
    `INSERT INTO pre_report_exit_requests (
       id, org_id, order_id, package_id, advice_id, service_group_ids,
       reason, exit_action, destination_snapshot, customer_note,
       status, ticket_id, created_by, seller_identity
     ) VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8, $9::jsonb, $10, 'pending_warehouse_review', $11, $12, $13::jsonb)
     RETURNING *`,
    [
      exitId,
      orgId,
      orderId,
      input.package_id ?? null,
      input.advice_id ?? null,
      refs.groupIds,
      input.reason,
      input.exit_action,
      destination ? JSON.stringify(destination) : null,
      input.customer_note,
      ticketId,
      actor.id,
      JSON.stringify(input.seller_identity??{}),
    ],
  );
  if(input.item_ids)await recordExitScope(db,{
    id:exitId,org_id:orgId,order_id:orderId,reason:input.reason,exit_action:input.exit_action,
    package_id:input.package_id,advice_id:input.advice_id,service_group_ids:refs.groupIds,
  },input.item_ids,input.return_deadline_at);
  await audit(db, actor, "send_items.pre_report_exit_requested", "pre_report_exit_requests", exitId, {
    order_id: orderId,
    reason: input.reason,
    exit_action: input.exit_action,
    ticket_id: ticketId,
  });
  return { ...row, id: exitId, ticket_public_no: ticketNo, item_ids:input.item_ids??[],
    physical_review_required:!input.item_ids?.length && input.exit_action!=="hold_uncommissioned" };
}

export async function createPreReportExitRequest(db: DB, actor: Actor, orderId: string, rawInput: unknown) {
  await requireCustomerActive(db, actor);
  const input = preReportExitRequestSchema.parse(rawInput);
  const orgId = organization(actor);
  await lock(db, `org:${orgId}`);
  const { order } = await ensureOrderSendItemsInitialized(db, orderId, orgId, actor.id);
  return createPreReportExitRequestInternal(db, actor, order.id, orgId, input);
}

export async function reviewPreReportExitRequest(db: DB, actor: Actor, exitRequestId: string, rawInput: unknown) {
  role(actor, "warehouse_admin", "super_admin");
  const input = reviewPreReportExitSchema.parse(rawInput);

  const review=await authorizeExitReview(db,actor,exitRequestId);
  const lockedRow = await one<Record<string, any>>(
    db,
    `SELECT * FROM pre_report_exit_requests WHERE id = $1 FOR UPDATE`,
    [exitRequestId],
  );
  guard(
    lockedRow.status === "pending_warehouse_review",
    "EXIT_REQUEST_ALREADY_REVIEWED",
    "This pre-report exit request has already been reviewed.",
    409,
  );

  guard(!review.withdrawn && review.created_by!==actor.id,"PRE_REPORT_EXIT_INVALID","This request cannot be reviewed.",409);
  if(input.decision==="approve")await validateExitApproval(db,actor,review);
  const existing=lockedRow;
  const nextStatus = input.decision === "approve" ? "approved_for_exit" : "rejected";
  const updated = await one<Record<string, any>>(
    db,
    `UPDATE pre_report_exit_requests
     SET status = $2,
         reviewed_by = $3,
         reviewed_at = now(),
         review_note = $4,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [exitRequestId, nextStatus, actor.id, input.note],
  );

  if (existing.ticket_id) {
    if (input.decision==="reject" || lockedRow.exit_action==="hold_uncommissioned") {
      await db.query(`UPDATE tickets SET state='resolved',resolved_at=now(),next_action_at=NULL,revision=revision+1
        WHERE id=$1 AND org_id=$2`,[existing.ticket_id,existing.org_id]);
    } else {
      await db.query(`UPDATE tickets SET state='waiting_customer',revision=revision+1
        WHERE id=$1 AND org_id=$2`,[existing.ticket_id,existing.org_id]);
    }
    await db.query(
      `INSERT INTO ticket_events (id, ticket_id, actor_type, actor_id, kind, body)
       VALUES ($1, $2, 'staff', $3, 'message', $4), ($5, $2, 'staff', $3, 'internal_note', $6)`,
      [
        uuid(),
        existing.ticket_id,
        actor.id,
        input.decision === "approve"
          ? `Warehouse supervisor approved pre-report exit request (${lockedRow.exit_action}): ${input.note}`
          : `Warehouse supervisor rejected pre-report exit request: ${input.note}`,
        uuid(),
        input.note,
      ],
    );
    await event(db, "ticket.reply", {
      ticket_id: existing.ticket_id,
      org_id: existing.org_id,
      dedupe_key: `pre-exit-review:${exitRequestId}`,
    });
  }

  await audit(db, actor, "send_items.pre_report_exit_reviewed", "pre_report_exit_requests", exitRequestId, {
    decision: input.decision,
    status: nextStatus,
    order_id: existing.order_id,
  });
  return {id:updated.id,status:updated.status,reviewed_at:updated.reviewed_at};
}
