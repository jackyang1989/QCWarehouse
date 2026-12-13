import { projectInstructionHolds } from "./instruction-delta";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type DB } from "../db";
import { audit, code, event, guard, lock, one, organization, role, uuid, type Actor } from "./common";
import { hasDeclaredVariant, matchesDeclaredVariant, type VariantAllocations } from "./commerce-variants";
import { assertBenchmarkCallableForMatching, type GoldenBenchmarkContract } from "./golden-sample-contract";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { applyPaidScope, preflightArchivedVideo, queuePaidScopeGaps } from "./paid-scope-recovery";
import { inspectionTaskWarehouse, inspectionWarehouseAllowed, inspectionWarehouseJoin, projectReceivingInspectionHolds, queueAction, queueOrderSql, queueStateSql } from "./inspection-queue";
import { businessDeadline, parseDateList, recordSampledOrderReceipt } from "./orders";
import { resolveFrozenLineSlaDays, type FrozenSlaLine } from "./frozen-batch-sla";
import { readInspectionBatchDelivery } from "./inspection-batch-agreement";
import { verifiedBatchReadiness, verifiedPhysicalReadiness } from "./batch-readiness-evidence";
import { requireVideoTaskRoute } from "./commercial-video";
import { computeEffectiveStaffPermissions } from "./rbac-admin";
import { receivingReviewItemIds } from "./intake";
import { publishedReceivingPhotos } from "./media";
import { purchasedWeighing } from "./weighing-execution";

export const SAMPLING_METHODS = [
  "full",
  "per_sku",
  "percentage",
  "designated_samples",
  "random_seeded",
] as const;

export const REPLACEMENT_REASONS = ["damaged", "lost", "uninspectable", "wrong_item"] as const;
const MAX_AUTOMATIC_SLA_BUSINESS_DAYS = 10_000;

export const samplingContextQuerySchema = z.object({
  order_id: z.string().uuid().optional(),
  package_id: z.string().uuid().optional(),
});

export const samplingPreviewSchema = z.object({
  order_id: z.string().uuid(),
  order_line_id: z.string().uuid(),
  service_group_id: z.string().uuid().optional(),
  selection_method: z.enum(SAMPLING_METHODS).default("full"),
  selection_seed: z.string().trim().min(1).max(120).optional(),
  target_qty: z.number().int().positive().max(500).optional(),
  percentage: z.number().min(1).max(100).optional(),
  sku_allocations: z
    .array(
      z.object({
        sku_key: z.string().trim().min(1).max(160),
        qty: z.number().int().nonnegative().max(500),
      }),
    )
    .optional(),
  designated_item_ids: z.array(z.string().uuid()).min(1).max(500).optional(),
  allow_partial_batch: z.boolean().default(false),
  warehouse_id: z.string().uuid().optional(),
});

export const lockSamplingPlanSchema = samplingPreviewSchema.extend({
  notes: z.string().trim().max(1000).optional(),
});

export const replaceSamplingItemSchema = z.object({
  original_item_id: z.string().uuid(),
  replacement_item_id: z.string().uuid(),
  reason_code: z.enum(REPLACEMENT_REASONS),
  reason_note: z.string().trim().min(4).max(1000),
  same_approved_scope: z.boolean().default(true),
  customer_approved_by: z.string().uuid().optional(),
  supervisor_approved_by: z.string().uuid().optional(),
  fee_delta_cents: z.number().int().default(0),
});

export const cancelSamplingPlanSchema = z.object({
  reason: z.string().trim().min(4).max(1000),
});

const normalCompile = z.object({
  escalate_video_scope: z.never().optional(),
  warehouse_id: z.string().uuid().optional(),
  enforce_calibration_gate: z.boolean().default(false),
  enforce_skill_gate: z.boolean().default(false),
  notes: z.string().trim().max(1000).optional(),
});

export const compileSamplingBatchSchema = z.union([
  z.object({ escalate_video_scope: z.literal(true) }).strict(),
  normalCompile,
]);

export const staffQueueQuerySchema = z.object({
  warehouse_id: z.string().uuid().optional(),
  service_type: z.enum(["inspection", "compare", "reference_match"]).optional(),
  state: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

interface CandidateItemRow {
  id: string;
  code: string;
  package_id: string;
  package_code: string;
  warehouse_id: string | null;
  identity_state: string;
  custody_state: string;
  condition_state: string;
  commission_state: string;
  service_group_id: string | null;
  label_readback_required: boolean;
  label_readback_verified_at: string | null;
  actual_attributes: Record<string, any>;
  sampling_disposition: string;
  linked_assignment_id: string | null;
  linked_expected_item_id: string | null;
  linked_declared_fields: Record<string, any> | null;
  active_plan_role: string | null;
  sku_key: string;
  declared_variant_id?: string;
  receiving_review_pending?: boolean;
}

interface ModuleCoverageDef {
  module_code: string;
  coverage_qty: number;
  overlap_mode: "allow_overlap" | "dedicated_sample";
  unit_cents: number;
  subtotal_cents: number;
  variant_allocations?: VariantAllocations;
  billing_unit?: string;
}

function identifySamplingVariant(
  variants: Record<string, unknown>[],
  observed: Record<string, unknown>,
  linked: Record<string, unknown> | null,
): string | undefined {
  const match = linked?.declared_variant_id
    ? variants.find(row => row.declared_variant_id === linked.declared_variant_id)
    : variants.find(row => matchesDeclaredVariant(row, observed));
  return typeof match?.declared_variant_id === "string" && matchesDeclaredVariant(match, observed)
    ? match.declared_variant_id : undefined;
}

function deriveSkuKey(
  attrs: Record<string, any> | null | undefined,
  declared: Record<string, any> | null | undefined,
): string {
  const candidates = [
    attrs?.sku_key,
    attrs?.sku_code,
    declared?.sku_code,
    declared?.sample_code,
    attrs?.color && attrs?.size ? `${attrs.color}/${attrs.size}` : null,
    declared?.color_declared && declared?.size_label ? `${declared.color_declared}/${declared.size_label}` : null,
    attrs?.color,
    attrs?.size,
    declared?.color_declared,
    declared?.size_label,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return "DEFAULT";
}

function itemMatchesSkuKey(it: CandidateItemRow, targetKey: string): boolean {
  const normTarget = targetKey.trim().toUpperCase();
  const values = [
    it.sku_key,
    it.actual_attributes?.sku_key,
    it.actual_attributes?.sku_code,
    it.actual_attributes?.color,
    it.actual_attributes?.size,
    it.linked_declared_fields?.sku_code,
    it.linked_declared_fields?.sample_code,
    it.linked_declared_fields?.color_declared,
    it.linked_declared_fields?.size_label,
    it.code,
  ];
  return values.some((v) => typeof v === "string" && v.trim().toUpperCase() === normTarget);
}

function deterministicSeedDigest(seed: string, itemId: string): string {
  return createHash("sha256").update(`${seed}:${itemId}`).digest("hex");
}

export async function resolveCalendarParams(db: DB) {
  const rows = (
    await db.query<{ key: string; value: string }>(
      "SELECT key, value FROM app_config WHERE key IN ('calendar.holidays','business_holidays','calendar.extra_workdays')",
    )
  ).rows;
  const holidays = new Set<string>();
  const extraWorkdays = new Set<string>();
  for (const row of rows) {
    const parsed = parseDateList(row.value);
    if (row.key === "calendar.extra_workdays") parsed.forEach((d) => extraWorkdays.add(d));
    else parsed.forEach((d) => holidays.add(d));
  }
  return { holidays, extraWorkdays };
}

async function loadLineScopeContext(
  db: DB,
  actor: Actor,
  input: { order_id: string; order_line_id: string; service_group_id?: string; warehouse_id?: string },
) {
  const order = await one<{
    id: string;
    org_id: string;
    public_no: string;
    state: string;
    paid_at: string | null;
    submission_snapshot: Record<string, any>;
    sla_due_at: string | null;
    samples_ready_at: string | null;
  }>(
    db,
    `SELECT id, org_id, public_no, state, paid_at, submission_snapshot, sla_due_at, samples_ready_at
     FROM orders WHERE id = $1`,
    [input.order_id],
  );
  guard(order.paid_at, "ASSIGNMENT_UNAVAILABLE", "Order must be paid before locking a physical sampling plan.", 409);

  const line = await one<{
    id: string;
    order_id: string;
    org_id: string;
    offer_id: string;
    category_id: string;
    template_version_id: string;
    quantity: number;
    options: Record<string, any>;
    attributes: Record<string, any>;
    category_code: string;
    category_name_en: string;
    service_code: "inspection" | "compare" | "reference_match";
  }>(
    db,
    `SELECT l.*, c.slug AS category_code, COALESCE(c.labels->>'en', c.slug) AS category_name_en,
            st.code AS service_code
     FROM order_lines l
     JOIN service_offers so ON so.id = l.offer_id
     JOIN service_types st ON st.id = so.service_type_id
     JOIN categories c ON c.id = l.category_id
     WHERE l.id = $1 AND l.order_id = $2`,
    [input.order_line_id, order.id],
  );

  const declaredGroupId = typeof line.options?.service_group_id === "string" ? line.options.service_group_id : null;
  guard(!input.service_group_id || !declaredGroupId || input.service_group_id === declaredGroupId,
    "SERVICE_GROUP_NOT_IN_ORDER", "The selected service group does not match the order line.", 409);
  const effectiveGroupId = declaredGroupId ?? input.service_group_id ?? null;

  let serviceGroup: Record<string, any> | null = null;
  if (effectiveGroupId) {
    serviceGroup = await one<Record<string, any>>(
      db,
      `SELECT * FROM commerce_service_groups WHERE id = $1 AND org_id = $2`,
      [effectiveGroupId, order.org_id],
    );
    guard(
      serviceGroup.converted_order_id === order.id,
      "SERVICE_GROUP_NOT_IN_ORDER",
      "Service group does not belong to this order.",
      409,
    );
  }

  let moduleCoverages: ModuleCoverageDef[] = [];
  const frozenCoverages = line.attributes?.module_coverages as ModuleCoverageDef[] | undefined;
  const usesVariantAllocation = Array.isArray(frozenCoverages) && frozenCoverages.some(coverage => coverage.variant_allocations);
  const declaredVariants: Record<string, unknown>[] = usesVariantAllocation
    ? (line.attributes?.expected_lines ?? []).filter(hasDeclaredVariant)
    : [];
  if (Array.isArray(frozenCoverages) && (usesVariantAllocation || purchasedWeighing(line.attributes) !== undefined)) {
    moduleCoverages = frozenCoverages;
  } else if (effectiveGroupId) {
    const covRows = (
      await db.query<Record<string, any>>(
        `SELECT module_code, coverage_qty, overlap_mode, unit_cents, subtotal_cents
         FROM commerce_group_module_coverages
         WHERE service_group_id = $1 AND org_id = $2
         ORDER BY created_at ASC, id ASC`,
        [effectiveGroupId, order.org_id],
      )
    ).rows;
    moduleCoverages = covRows.map((r) => ({
      module_code: String(r.module_code),
      coverage_qty: Number(r.coverage_qty),
      overlap_mode: r.overlap_mode === "dedicated_sample" ? "dedicated_sample" : "allow_overlap",
      unit_cents: Number(r.unit_cents ?? 0),
      subtotal_cents: Number(r.subtotal_cents ?? 0),
      // A clip tier covers one sample, not one sample per purchased clip.
      ...(r.module_code==="M10" && Array.isArray(frozenCoverages) && frozenCoverages.some(m =>
        m.module_code===r.module_code && m.billing_unit==="per_video_duration_tier" &&
        m.coverage_qty===r.coverage_qty && m.overlap_mode===r.overlap_mode && m.subtotal_cents===r.subtotal_cents)
        ? {billing_unit:"per_video_duration_tier"} : {}),
      // Some paid, non-variant groups use the persisted coverage row here.
      // Restore carton billing only from its exact frozen commercial coverage.
      ...(r.module_code==="M08" && Array.isArray(frozenCoverages) && frozenCoverages.some(m =>
        m.module_code===r.module_code && m.billing_unit==="per_carton" &&
        m.coverage_qty===r.coverage_qty && m.overlap_mode===r.overlap_mode &&
        m.unit_cents===r.unit_cents && m.subtotal_cents===r.subtotal_cents)
        ? {billing_unit:"per_carton"} : {}),
    }));
  } else if (Array.isArray(line.options?.modules)) {
    moduleCoverages = (line.options.modules as any[]).map((m) => ({
      module_code: String(m.module_code ?? m),
      coverage_qty: Number(m.coverage_qty ?? line.quantity),
      overlap_mode: m.overlap_mode === "dedicated_sample" ? "dedicated_sample" : "allow_overlap",
      unit_cents: Number(m.unit_cents ?? 0),
      subtotal_cents: Number(m.subtotal_cents ?? 0),
    }));
  }

  const rawItems = (
    await db.query<Omit<CandidateItemRow, "sku_key">>(
      `SELECT w.id, w.code, w.package_id, p.code AS package_code,
              COALESCE(p.warehouse_id, sl.warehouse_id) AS warehouse_id,
              w.identity_state, w.custody_state, w.condition_state, w.commission_state,
              w.service_group_id, COALESCE(w.label_readback_required, false) AS label_readback_required,
              w.label_readback_verified_at, COALESCE(w.actual_attributes, '{}'::jsonb) AS actual_attributes,
              w.sampling_disposition,
              olil.id AS linked_assignment_id,
              olil.expected_item_id AS linked_expected_item_id,
              ei.declared_fields AS linked_declared_fields,
              (
                SELECT spi.selection_role
                FROM sampling_plan_items spi
                JOIN sampling_plan_versions spv ON spv.id = spi.plan_version_id
                WHERE spi.warehouse_item_id = w.id
                  AND spv.status IN ('locked', 'compiled')
                  AND spv.order_line_id = $2
                ORDER BY spv.plan_version DESC
                LIMIT 1
              ) AS active_plan_role
       FROM warehouse_items w
       JOIN packages p ON p.id = w.package_id
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN order_line_item_links olil ON olil.item_id = w.id AND olil.unlinked_at IS NULL AND olil.order_line_id = $2
       LEFT JOIN expected_items ei ON ei.id = olil.expected_item_id
       LEFT JOIN advice_orders ao ON ao.advice_id = p.advice_id AND ao.order_id = $1
       WHERE w.parent_item_id IS NULL
         AND (
           olil.id IS NOT NULL
           OR ($3::uuid IS NOT NULL AND w.service_group_id = $3 AND w.org_id = $4)
           OR (
             ao.order_id IS NOT NULL
             AND w.org_id = $4
             AND w.service_group_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM order_line_item_links any_link
               WHERE any_link.item_id = w.id AND any_link.unlinked_at IS NULL
             )
           )
         )
         AND w.custody_state IN ('received', 'stored')
       ORDER BY w.code ASC`,
      [order.id, line.id, effectiveGroupId, order.org_id],
    )
  ).rows;

  const receivingReview=await receivingReviewItemIds(db,rawItems.map(row=>row.id));
  const allItems: CandidateItemRow[] = rawItems.map((r) => ({
    receiving_review_pending:receivingReview.has(r.id),
    ...r,
    sku_key: deriveSkuKey(r.actual_attributes, r.linked_declared_fields),
    declared_variant_id: identifySamplingVariant(declaredVariants, r.actual_attributes, r.linked_declared_fields),
  }));

  const whQueryRows = (
    await db.query<{ warehouse_id: string }>(
      `SELECT DISTINCT wid AS warehouse_id
       FROM (
         SELECT p.warehouse_id AS wid
         FROM advice_orders ao
         JOIN packages p ON p.advice_id = ao.advice_id
         WHERE ao.order_id = $1 AND p.warehouse_id IS NOT NULL
         UNION
         SELECT COALESCE(p.warehouse_id, sl.warehouse_id) AS wid
         FROM order_line_item_links olil
         JOIN warehouse_items wi ON wi.id = olil.item_id
         JOIN packages p ON p.id = wi.package_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         WHERE olil.order_line_id = $2 AND olil.unlinked_at IS NULL
         UNION
         SELECT COALESCE(p.warehouse_id, sl.warehouse_id) AS wid
         FROM warehouse_items wi
         JOIN packages p ON p.id = wi.package_id
         LEFT JOIN storage_locations sl ON sl.id = wi.location_id
         WHERE $3::uuid IS NOT NULL AND wi.service_group_id = $3
         UNION
         SELECT warehouse_id AS wid
         FROM sampling_plan_versions
         WHERE order_line_id = $2 AND warehouse_id IS NOT NULL
       ) w
       WHERE wid IS NOT NULL`,
      [order.id, line.id, effectiveGroupId],
    )
  ).rows;
  const warehouseIds = new Set<string>();
  if (input.warehouse_id) warehouseIds.add(input.warehouse_id);
  for (const r of whQueryRows) warehouseIds.add(r.warehouse_id);
  for (const it of allItems) {
    if (it.warehouse_id) warehouseIds.add(it.warehouse_id);
  }
  for (const wid of warehouseIds) {
    await assertWarehouseAccess(db, actor, wid);
  }
  const effectiveWarehouseId =
    input.warehouse_id ??
    allItems.find((it) => it.warehouse_id)?.warehouse_id ??
    whQueryRows[0]?.warehouse_id ??
    null;

  const eligibleCandidates = allItems.filter(
    (it) =>
      it.identity_state === "identified" &&
      !it.receiving_review_pending && (!usesVariantAllocation || Boolean(it.declared_variant_id)) &&
      (!it.label_readback_required || Boolean(it.label_readback_verified_at)) &&
      it.sampling_disposition !== "selected_for_inspection" &&
      it.sampling_disposition !== "replaced_out" &&
      !["selected_for_inspection", "replacement_in", "replaced_out"].includes(it.active_plan_role ?? ""),
  );

  const unidentifiedPending = allItems.filter(
    (it) => it.identity_state === "pending" && it.commission_state !== "extra_overage",
  );
  const unverifiedReadback = allItems.filter(
    (it) =>
      it.identity_state === "identified" &&
      it.label_readback_required &&
      !it.label_readback_verified_at,
  );

  const purchasedBaseQty = serviceGroup
    ? Number(serviceGroup.purchased_base_inspection_qty)
    : Number(line.quantity);
  const expectedInboundQty = serviceGroup
    ? Number(serviceGroup.expected_inbound_qty)
    : Number(line.quantity);

  return {
    order,
    line,
    serviceGroup,
    effectiveGroupId,
    moduleCoverages,
    declaredVariants,
    allItems,
    eligibleCandidates,
    unidentifiedPending,
    unverifiedReadback,
    purchasedBaseQty,
    expectedInboundQty,
    effectiveWarehouseId,
  };
}

function buildSelectionAndModules(params: {
  method: (typeof SAMPLING_METHODS)[number];
  seed?: string;
  targetQty?: number;
  percentage?: number;
  skuAllocations?: { sku_key: string; qty: number }[];
  designatedItemIds?: string[];
  eligibleCandidates: CandidateItemRow[];
  remainingQuota: number;
  purchasedBaseQty: number;
  moduleCoverages: ModuleCoverageDef[];
  remainingVariants: Map<string, number>;
  remainingFunctionalTestGroups: number[];
  serviceType: "inspection" | "compare" | "reference_match";
  allowPartialBatch: boolean;
}) {
  const {
    method,
    seed,
    targetQty,
    percentage,
    skuAllocations,
    designatedItemIds,
    eligibleCandidates,
    remainingQuota,
    purchasedBaseQty,
    moduleCoverages,
    remainingVariants,
    remainingFunctionalTestGroups,
    serviceType,
    allowPartialBatch,
  } = params;

  guard(
    remainingQuota > 0,
    "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
    `Purchased inspection quota (${purchasedBaseQty}) has already been fully allocated.`,
    422,
  );

  if (serviceType === "compare") {
    guard(
      !allowPartialBatch && remainingQuota === purchasedBaseQty && eligibleCandidates.length >= purchasedBaseQty,
      "COMPARE_GROUP_INCOMPLETE",
      `Compare group requires all ${purchasedBaseQty} members identified before locking (no partial batch allowed).`,
      409,
    );
  }
  if (serviceType === "reference_match") {
    guard(!allowPartialBatch && remainingQuota === purchasedBaseQty && eligibleCandidates.length >= purchasedBaseQty,
      "ORDER_GATE_UNSATISFIED", "Verify every commissioned sample before locking a reference matching group.", 409);
  }

  let selectedItems: CandidateItemRow[] = [];
  const availableByVariant = (candidates: CandidateItemRow[]) => {
    if (!remainingVariants.size) return candidates;
    const available = new Map(remainingVariants);
    return candidates.filter(candidate => {
      const id = candidate.declared_variant_id ?? "";
      const qty = available.get(id) ?? 0;
      if (!qty) return false;
      available.set(id, qty - 1);
      return true;
    });
  };

  if (method === "designated_samples") {
    const ids = designatedItemIds ?? [];
    guard(ids.length > 0, "VALIDATION_FAILED", "Provide designated_item_ids for designated_samples method.", 422);
    const uniqueIds = [...new Set(ids)];
    guard(uniqueIds.length === ids.length, "VALIDATION_FAILED", "Duplicate item_id in designated_item_ids.", 422);
    guard(
      uniqueIds.length <= remainingQuota,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Selected ${uniqueIds.length} designated sample(s), exceeding remaining paid scope (${remainingQuota}).`,
      422,
    );
    const map = new Map(eligibleCandidates.map((c) => [c.id, c]));
    selectedItems = uniqueIds.map((id) => {
      const hit = map.get(id);
      guard(
        hit,
        "CANDIDATE_NOT_IDENTIFIED",
        `Designated item ${id} is not identified, readback-verified, and available for sampling.`,
        409,
      );
      return hit;
    });
  } else if (method === "per_sku") {
    const allocs = skuAllocations ?? [];
    guard(allocs.length > 0, "VALIDATION_FAILED", "Provide sku_allocations for per_sku sampling.", 422);
    const requestedTotal = allocs.reduce((s, a) => s + a.qty, 0);
    guard(requestedTotal > 0, "VALIDATION_FAILED", "At least 1 unit must be allocated in sku_allocations.", 422);
    guard(
      requestedTotal <= remainingQuota,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `SKU allocations total ${requestedTotal}, exceeding remaining paid quota (${remainingQuota}).`,
      422,
    );
    const used = new Set<string>();
    for (const alloc of allocs) {
      if (alloc.qty === 0) continue;
      const matching = eligibleCandidates.filter((c) => !used.has(c.id) && itemMatchesSkuKey(c, alloc.sku_key));
      guard(
        matching.length >= alloc.qty,
        "SAMPLING_TARGET_MISSING",
        `Requested ${alloc.qty} identified unit(s) for SKU/variant '${alloc.sku_key}', but only ${matching.length} ready unit(s) exist. Do not substitute silently.`,
        409,
      );
      for (const pick of matching.slice(0, alloc.qty)) {
        used.add(pick.id);
        selectedItems.push(pick);
      }
    }
  } else if (method === "random_seeded") {
    const effectiveSeed = (seed ?? "").trim();
    guard(effectiveSeed.length > 0, "VALIDATION_FAILED", "selection_seed is required for random_seeded sampling.", 422);
    const desired = targetQty ?? remainingQuota;
    guard(
      desired <= remainingQuota,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Requested random sample count (${desired}) exceeds remaining paid quota (${remainingQuota}).`,
      422,
    );
    guard(
      eligibleCandidates.length >= desired,
      "SAMPLING_CANDIDATES_INSUFFICIENT",
      `Random sampling requires ${desired} identified candidates, but only ${eligibleCandidates.length} are ready.`,
      409,
    );
    const sortedCanonical = [...eligibleCandidates].sort((a, b) => a.id.localeCompare(b.id));
    const ranked = sortedCanonical
      .map((item) => ({ item, digest: deterministicSeedDigest(effectiveSeed, item.id) }))
      .sort((a, b) => a.digest.localeCompare(b.digest));
    selectedItems = availableByVariant(ranked.map(row => row.item)).slice(0, desired);
    guard(selectedItems.length === desired, "SAMPLING_TARGET_MISSING",
      "The ready variants cannot satisfy the requested random sample count.", 409);
  } else if (method === "percentage") {
    const available = availableByVariant(eligibleCandidates);
    const pct = percentage ?? 100;
    const computed = Math.max(1, Math.ceil((eligibleCandidates.length * pct) / 100));
    const desired = targetQty ?? Math.min(computed, remainingQuota);
    guard(
      desired <= remainingQuota,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Percentage sample target (${desired}) exceeds remaining paid quota (${remainingQuota}).`,
      422,
    );
    guard(
      available.length >= desired,
      "SAMPLING_CANDIDATES_INSUFFICIENT",
      `Percentage sampling requires ${desired} identified candidates, but only ${eligibleCandidates.length} are ready.`,
      409,
    );
    selectedItems = available.slice(0, desired);
  } else {
    // 'full' method
    const available = availableByVariant(eligibleCandidates);
    const desired = targetQty ?? Math.min(remainingQuota, available.length);
    guard(
      desired <= remainingQuota,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Requested count (${desired}) exceeds remaining paid quota (${remainingQuota}).`,
      422,
    );
    guard(
      available.length >= desired,
      "SAMPLING_CANDIDATES_INSUFFICIENT",
      `Full selection requires ${desired} identified candidates, but only ${eligibleCandidates.length} are ready.`,
      409,
    );
    if (!allowPartialBatch && serviceType === "compare") {
      guard(
        desired === remainingQuota && eligibleCandidates.length >= remainingQuota,
        "COMPARE_GROUP_INCOMPLETE",
        `Compare group requires all ${remainingQuota} members identified before locking.`,
        409,
      );
    }
    selectedItems = available.slice(0, desired);
  }

  if (serviceType === "reference_match") {
    guard(selectedItems.length === purchasedBaseQty, "ORDER_GATE_UNSATISFIED",
      "Select the complete reference matching group; partial matching is not allowed.", 409);
  }
  guard(availableByVariant(selectedItems).length === selectedItems.length, "SAMPLING_TARGET_MISSING",
    "Selected items exceed the remaining quantity of a declared variant.", 409);
  if (remainingVariants.size && !allowPartialBatch) {
    guard(selectedItems.length === remainingQuota, "SAMPLING_TARGET_MISSING",
      "Wait until the remaining declared variants are available, or choose a partial batch.", 409);
  }
  guard(
    selectedItems.length > 0,
    "SAMPLING_CANDIDATES_INSUFFICIENT",
    "No eligible identified physical units are available to lock into this sampling plan.",
    409,
  );
  if (serviceType === "compare") {
    guard(
      !allowPartialBatch && selectedItems.length === purchasedBaseQty,
      "COMPARE_GROUP_INCOMPLETE",
      `Compare group requires all ${purchasedBaseQty} members identified before locking (no partial batch allowed).`,
      409,
    );
  }

  // Allocate modules honoring overlap_mode ('allow_overlap' vs 'dedicated_sample')
  const moduleAssignments = new Map<string, string[]>();
  for (const it of selectedItems) {
    moduleAssignments.set(it.id, ["base_inspection"]);
  }
  const dedicatedUsedIds = new Set<string>();
  const secondaryCoverage = [...moduleCoverages]
    .filter((m) => m.module_code !== "base_inspection")
    .sort((a, b) => {
      const aDed = a.overlap_mode === "dedicated_sample" ? 0 : 1;
      const bDed = b.overlap_mode === "dedicated_sample" ? 0 : 1;
      if (aDed !== bDed) return aDed - bDed;
      if (Boolean(a.variant_allocations) !== Boolean(b.variant_allocations)) return a.variant_allocations ? -1 : 1;
      return a.module_code.localeCompare(b.module_code);
    });

  for (const coverage of secondaryCoverage) {
    guard(
      coverage.coverage_qty <= purchasedBaseQty,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Module '${coverage.module_code}' coverage (${coverage.coverage_qty}) cannot exceed purchased base quantity (${purchasedBaseQty}).`,
      422,
    );
    const scopes = coverage.variant_allocations
      ? Object.entries(coverage.variant_allocations).map(([id, qty]) => ({
        qty, items: selectedItems.filter(item => item.declared_variant_id === id),
      }))
      : [{ qty: coverage.coverage_qty, items: selectedItems }];
    for (const { qty, items } of scopes) {
      const dedicated = coverage.overlap_mode === "dedicated_sample";
      const available = items.filter(item => !dedicatedUsedIds.has(item.id));
      const desired = Math.min(qty, items.length);
      if (dedicated && !remainingVariants.size) {
        guard(available.length >= desired, "SAMPLING_CANDIDATES_INSUFFICIENT",
          `Not enough distinct units for dedicated module '${coverage.module_code}'.`, 409);
      }
      const pool = dedicated ? available : [...available, ...items.filter(item => dedicatedUsedIds.has(item.id))];
      if (remainingVariants.size && selectedItems.length === remainingQuota) {
        guard(pool.length >= qty, "SAMPLING_TARGET_MISSING",
          `The final batch lacks the required units for module '${coverage.module_code}'.`, 409);
      }
      for (const item of pool.slice(0, desired)) {
        if (dedicated) dedicatedUsedIds.add(item.id);
        moduleAssignments.get(item.id)!.push(coverage.module_code);
      }
    }
  }

  const selectedIdSet = new Set(selectedItems.map((s) => s.id));
  const unselectedItems = eligibleCandidates.filter((c) => !selectedIdSet.has(c.id));
  const functionalTestAllocations = new Map<string, number[]>();
  for (const [index, group] of remainingFunctionalTestGroups.entries()) {
    const item = selectedItems[index % selectedItems.length]!;
    const allocatedGroups = functionalTestAllocations.get(item.id) ?? [];
    if (!allocatedGroups.length) moduleAssignments.get(item.id)!.push("M06");
    allocatedGroups.push(group);
    functionalTestAllocations.set(item.id, allocatedGroups);
  }

  return {
    selectedItems,
    unselectedItems,
    moduleAssignments,
    functionalTestAllocations,
  };
}

async function resolveRemainingModuleCoverages(
  db: DB,
  orderLineId: string,
  moduleCoverages: ModuleCoverageDef[],
  purchasedBaseQty: number,
  declaredVariants: Record<string, unknown>[],
) {
  const usedRows = (
    await db.query<{
      assigned_modules: string[]; functional_test_groups: number[];
      declared_fields: Record<string, unknown> | null; actual_attributes: Record<string, unknown>;
    }>(
      `SELECT spi.assigned_modules, spi.functional_test_groups, e.declared_fields, w.actual_attributes
       FROM sampling_plan_items spi
       JOIN sampling_plan_versions spv ON spv.id = spi.plan_version_id
       JOIN warehouse_items w ON w.id = spi.warehouse_item_id
       LEFT JOIN expected_items e ON e.id = spi.expected_item_id
       WHERE spv.order_line_id = $1
         AND spv.status IN ('locked', 'compiled')
         AND spi.selection_role IN ('selected_for_inspection', 'replacement_in')`,
      [orderLineId],
    )
  ).rows;
  const usedMap = new Map<string, number>();
  const usedByVariant = new Map<string, Map<string, number>>();
  const remainingVariants = new Map(declaredVariants.map(row => [String(row.declared_variant_id), Number(row.quantity)]));
  for (const row of usedRows) {
    const variant = typeof row.declared_fields?.declared_variant_id === "string"
      ? row.declared_fields.declared_variant_id
      : identifySamplingVariant(declaredVariants, row.actual_attributes, null);
    const variantCounts = variant && remainingVariants.has(variant) ? usedByVariant.get(variant) ?? new Map<string, number>() : null;
    if (variant && variantCounts) {
      remainingVariants.set(variant, Math.max(0, remainingVariants.get(variant)! - 1));
      usedByVariant.set(variant, variantCounts);
    }
    for (const module of row.assigned_modules) {
      usedMap.set(module, (usedMap.get(module) ?? 0) + 1);
      if (variantCounts) variantCounts.set(module, (variantCounts.get(module) ?? 0) + 1);
    }
  }
  const out: ModuleCoverageDef[] = [];
  let remainingFunctionalTestGroups: number[] = [];
  for (const cov of moduleCoverages) {
    if (cov.module_code === "base_inspection") {
      out.push(cov);
      continue;
    }
    if (cov.module_code === "M06" && cov.billing_unit === "per_test_group") {
      const usedGroups = new Set(usedRows.flatMap(row => row.functional_test_groups));
      remainingFunctionalTestGroups = Array.from({ length: cov.coverage_qty }, (_, index) => index + 1).filter(group => !usedGroups.has(group));
      continue;
    }
    if (cov.module_code === "M08" && cov.billing_unit === "per_carton") continue;
    if ((cov.module_code === "M09" && ["per_photo", "per_photo_group"].includes(cov.billing_unit ?? "")) ||
      (cov.module_code === "M10" && cov.billing_unit === "per_video_duration_tier")) {
      if (!usedMap.has(cov.module_code)) out.push({ ...cov, coverage_qty: 1 });
      continue;
    }
    guard(
      cov.coverage_qty <= purchasedBaseQty,
      "SAMPLING_EXCEEDS_PURCHASED_SCOPE",
      `Module '${cov.module_code}' coverage (${cov.coverage_qty}) cannot exceed purchased base quantity (${purchasedBaseQty}).`,
      422,
    );
    const allocations = cov.variant_allocations && Object.fromEntries(
      Object.entries(cov.variant_allocations).flatMap(([id, qty]) => {
        const remaining = qty - (usedByVariant.get(id)?.get(cov.module_code) ?? 0);
        return remaining > 0 ? [[id, remaining]] : [];
      }),
    );
    const remaining = allocations
      ? Object.values(allocations).reduce((sum, qty) => sum + qty, 0)
      : Math.max(0, cov.coverage_qty - (usedMap.get(cov.module_code) ?? 0));
    if (remaining > 0) {
      out.push({ ...cov, coverage_qty: remaining, ...(allocations ? { variant_allocations: allocations } : {}) });
    }
  }
  return { modules: out, remainingVariants, remainingFunctionalTestGroups };
}

export async function getSamplingContext(db: DB, actor: Actor, rawQuery: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "support", "super_admin");
  const query = samplingContextQuerySchema.parse(rawQuery);
  const scoped = await resolveScopedWarehouses(db, actor);
  const canReviewVideo=actor.roles.some(r=>r==="warehouse_admin" || r==="super_admin") &&
    (await computeEffectiveStaffPermissions(db,actor)).permissions.includes("qc.exception_manage");

  let targetOrderIds: string[] = [];
  if (query.order_id) {
    targetOrderIds = [query.order_id];
  } else if (query.package_id) {
    const pkg = await one<{ id: string; org_id: string | null; warehouse_id: string | null }>(
      db,
      "SELECT id, org_id, warehouse_id FROM packages WHERE id = $1",
      [query.package_id],
    );
    await assertWarehouseAccess(db, actor, pkg.warehouse_id);
    targetOrderIds = (
      await db.query<{ order_id: string }>(
        `SELECT DISTINCT o.id AS order_id
         FROM advice_orders ao
         JOIN packages p ON p.advice_id = ao.advice_id
         JOIN orders o ON o.id = ao.order_id
         WHERE p.id = $1 AND o.paid_at IS NOT NULL
         UNION
         SELECT DISTINCT ol.order_id
         FROM warehouse_items wi
         JOIN order_line_item_links olil ON olil.item_id = wi.id AND olil.unlinked_at IS NULL
         JOIN order_lines ol ON ol.id = olil.order_line_id
         WHERE wi.package_id = $1`,
        [query.package_id],
      )
    ).rows.map((r) => r.order_id);
  } else {
    targetOrderIds = (
      await db.query<{ id: string }>(
        `SELECT DISTINCT o.id
         FROM orders o
         WHERE o.paid_at IS NOT NULL
           AND o.state IN ('awaiting_samples', 'queued', 'inspecting')
           AND (
             $1::uuid[] IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM advice_orders ao
               JOIN packages p ON p.advice_id = ao.advice_id
               WHERE ao.order_id = o.id AND p.warehouse_id IS NOT NULL AND NOT (p.warehouse_id = ANY($1::uuid[]))
             )
           )
         ORDER BY o.id DESC
         LIMIT 25`,
        [scoped],
      )
    ).rows.map((r) => r.id);
  }

  const lineEntries: Record<string, any>[] = [];
  for (const oid of targetOrderIds) {
    const lines = (
      await db.query<{ id: string }>(
        "SELECT id FROM order_lines WHERE order_id = $1 ORDER BY id ASC",
        [oid],
      )
    ).rows;
    for (const ln of lines) {
      try {
        const ctx = await loadLineScopeContext(db, actor, { order_id: oid, order_line_id: ln.id });
        const plans = (
          await db.query<Record<string, any>>(
            `SELECT spv.*,
                    ctb.id AS compiled_batch_id, ctb.batch_code, ctb.status AS batch_status,
                    ctb.batch_sla_due_at, ctb.calibration_ready, ctb.skill_ready, ctb.is_partial_batch
             FROM sampling_plan_versions spv
             LEFT JOIN compiled_task_batches ctb ON ctb.plan_version_id = spv.id
             WHERE spv.order_line_id = $1
             ORDER BY spv.plan_version DESC`,
            [ln.id],
          )
        ).rows;
        if (canReviewVideo && ctx.moduleCoverages.some(m=>m.module_code==="M10")) {
          const pending = plans.filter(plan => plan.status==="locked" && plan.warehouse_id &&
            plan.warehouse_id===ctx.effectiveWarehouseId && plan.service_group_id===ctx.effectiveGroupId);
          if (pending.length) {
            const rows = (await db.query(`SELECT DISTINCT plan_version_id FROM sampling_plan_items
              WHERE plan_version_id=ANY($1::uuid[]) AND org_id=$2 AND order_line_id=$3
                AND selection_role IN ('selected_for_inspection','replacement_in') AND 'M10'=ANY(assigned_modules)`,
              [pending.map(plan=>plan.id),ctx.order.org_id,ctx.line.id])).rows;
            const gaps = await queuePaidScopeGaps(db,[{order_line_id:ctx.line.id,compiled_modules:["M10"]}]);
            if (gaps.get(ctx.line.id)?.includes("M10")) {
              for (const plan of pending) if (rows.some(row=>row.plan_version_id===plan.id)) plan.video_scope_pending=true;
            }
          }
        }
        const skuSummaryMap = new Map<string, { sku_key: string; identified_ready: number; selected: number; uninspected: number }>();
        for (const it of ctx.allItems.filter((x) => x.identity_state === "identified")) {
          const entry = skuSummaryMap.get(it.sku_key) ?? {
            sku_key: it.sku_key,
            identified_ready: 0,
            selected: 0,
            uninspected: 0,
          };
          if (it.sampling_disposition === "selected_for_inspection") entry.selected += 1;
          else if (it.sampling_disposition === "uninspected_custody_only") entry.uninspected += 1;
          if (
            !it.receiving_review_pending && (!it.label_readback_required || Boolean(it.label_readback_verified_at)) &&
            it.sampling_disposition !== "selected_for_inspection" &&
            it.sampling_disposition !== "replaced_out"
          ) {
            entry.identified_ready += 1;
          }
          skuSummaryMap.set(it.sku_key, entry);
        }

        lineEntries.push({
          order_id: ctx.order.id,
          order_public_no: ctx.order.public_no,
          order_state: ctx.order.state,
          order_line_id: ctx.line.id,
          service_type: ctx.line.service_code,
          category_code: ctx.line.category_code,
          category_name_en: ctx.line.category_name_en,
          service_group_id: ctx.effectiveGroupId,
          group_label: ctx.serviceGroup?.group_label ?? ctx.line.category_name_en,
          warehouse_id: ctx.effectiveWarehouseId,
          expected_inbound_qty: ctx.expectedInboundQty,
          arrived_physical_qty: ctx.allItems.length,
          identified_ready_qty: ctx.eligibleCandidates.length,
          unidentified_pending_qty: ctx.unidentifiedPending.length,
          unverified_readback_qty: ctx.unverifiedReadback.length,
          receiving_review_pending_qty:ctx.allItems.filter(item=>item.receiving_review_pending).length,
          purchased_base_inspection_qty: ctx.purchasedBaseQty,
          is_full_batch_inbound: Boolean(ctx.serviceGroup?.is_full_batch_inbound),
          sampling_strategy: ctx.serviceGroup?.sampling_strategy ?? "full",
          module_coverages: ctx.moduleCoverages,
          sku_breakdown: [...skuSummaryMap.values()],
          eligible_candidates: ctx.eligibleCandidates.map((c) => ({
            id: c.id,
            code: c.code,
            package_code: c.package_code,
            sku_key: c.sku_key,
            sampling_disposition: c.sampling_disposition,
            actual_attributes: c.actual_attributes,
          })),
          plans,
        });
      } catch (err: any) {
        // Ignore cross-warehouse orders when listing unscoped global workbench context
        if (!query.order_id && err?.status === 403) continue;
        throw err;
      }
    }
  }

  return { lines: lineEntries };
}

export async function previewSamplingPlan(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "super_admin");
  const input = samplingPreviewSchema.parse(rawInput);
  const ctx = await loadLineScopeContext(db, actor, {
    order_id: input.order_id,
    order_line_id: input.order_line_id,
    service_group_id: input.service_group_id,
    warehouse_id: input.warehouse_id,
  });

  const activeSelectedSum = (
    await db.query<{ allocated: number }>(
      `SELECT COALESCE(SUM(selected_qty), 0)::int AS allocated
       FROM sampling_plan_versions
       WHERE order_line_id = $1 AND status IN ('locked', 'compiled')`,
      [ctx.line.id],
    )
  ).rows[0]!.allocated;

  const remainingQuota = ctx.purchasedBaseQty - activeSelectedSum;
  const remainingModules = await resolveRemainingModuleCoverages(
    db,
    ctx.line.id,
    ctx.moduleCoverages,
    ctx.purchasedBaseQty,
    ctx.declaredVariants,
  );
  const computed = buildSelectionAndModules({
    method: input.selection_method,
    seed: input.selection_seed,
    targetQty: input.target_qty,
    percentage: input.percentage,
    skuAllocations: input.sku_allocations,
    designatedItemIds: input.designated_item_ids,
    eligibleCandidates: ctx.eligibleCandidates,
    remainingQuota,
    purchasedBaseQty: ctx.purchasedBaseQty,
    moduleCoverages: remainingModules.modules,
    remainingVariants: remainingModules.remainingVariants,
    remainingFunctionalTestGroups: remainingModules.remainingFunctionalTestGroups,
    serviceType: ctx.line.service_code,
    allowPartialBatch: input.allow_partial_batch,
  });

  return {
    preview: true,
    order_id: ctx.order.id,
    order_line_id: ctx.line.id,
    service_group_id: ctx.effectiveGroupId,
    service_type: ctx.line.service_code,
    selection_method: input.selection_method,
    expected_inbound_qty: ctx.expectedInboundQty,
    arrived_physical_qty: ctx.allItems.length,
    identified_ready_qty: ctx.eligibleCandidates.length,
    unidentified_pending_qty: ctx.unidentifiedPending.length,
    unverified_readback_qty: ctx.unverifiedReadback.length,
    purchased_base_qty: ctx.purchasedBaseQty,
    remaining_quota: remainingQuota,
    selected_qty: computed.selectedItems.length,
    uninspected_qty: computed.unselectedItems.length,
    selected_items: computed.selectedItems.map((s) => ({
      id: s.id,
      code: s.code,
      sku_key: s.sku_key,
      assigned_modules: computed.moduleAssignments.get(s.id) ?? ["base_inspection"],
      functional_test_groups: computed.functionalTestAllocations.get(s.id) ?? [],
    })),
    uninspected_items: computed.unselectedItems.map((u) => ({
      id: u.id,
      code: u.code,
      sku_key: u.sku_key,
    })),
  };
}

export async function lockSamplingPlan(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const input = lockSamplingPlanSchema.parse(rawInput);
  const orderIdentity=await one<{org_id:string}>(db,"SELECT org_id FROM orders WHERE id=$1",[input.order_id]);
  await lock(db,"org:"+orderIdentity.org_id);
  await db.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [input.order_id]);
  const ctx = await loadLineScopeContext(db, actor, {
    order_id: input.order_id,
    order_line_id: input.order_line_id,
    service_group_id: input.service_group_id,
    warehouse_id: input.warehouse_id,
  });

  const existingPlans = (
    await db.query<{
      id: string;
      plan_version: number;
      batch_no: number;
      selection_method: string;
      selection_seed: string | null;
      candidate_item_ids: string[];
      selected_qty: number;
      status: string;
    }>(
      `SELECT id, plan_version, batch_no, selection_method, selection_seed,
              candidate_item_ids, selected_qty, status
       FROM sampling_plan_versions
       WHERE order_line_id = $1
       ORDER BY plan_version DESC
       FOR UPDATE`,
      [ctx.line.id],
    )
  ).rows;

  const activePlans = existingPlans.filter((p) => p.status === "locked" || p.status === "compiled");
  const allocatedQty = activePlans.reduce((s, p) => s + Number(p.selected_qty), 0);
  const remainingQuota = ctx.purchasedBaseQty - allocatedQty;

  if (activePlans.length > 0) {
    const previouslyCovered = new Set(activePlans.flatMap((p) => p.candidate_item_ids ?? []));
    const hasNewCandidates = ctx.eligibleCandidates.some((c) => !previouslyCovered.has(c.id));
    const hasUncompiledDraft = activePlans.some((p) => p.status === "locked");
    const usesRandomSeeded =
      input.selection_method === "random_seeded" ||
      activePlans.some((p) => p.selection_method === "random_seeded");
    const candidateRequirement = usesRandomSeeded
      ? hasNewCandidates
      : ctx.eligibleCandidates.length > 0;
    guard(
      Boolean(input.allow_partial_batch) &&
        !hasUncompiledDraft &&
        remainingQuota > 0 &&
        candidateRequirement,
      "SAMPLING_PLAN_ALREADY_LOCKED",
      "An active sampling plan is already locked for this scope. Cancel or compile it before changing candidates; silent re-rolling is forbidden.",
      409,
    );
  }

  // Prevent silent random_seeded re-rolling over the exact same candidate pool even after cancellation
  if (input.selection_method === "random_seeded" && existingPlans.length > 0) {
    const currentPoolKey = ctx.eligibleCandidates
      .map((c) => c.id)
      .sort()
      .join(",");
    const prevSamePoolRandom = existingPlans.find(
      (p) =>
        p.selection_method === "random_seeded" &&
        [...(p.candidate_item_ids ?? [])].sort().join(",") === currentPoolKey &&
        p.selection_seed !== (input.selection_seed ?? null),
    );
    guard(
      !prevSamePoolRandom,
      "SAMPLING_PLAN_ALREADY_LOCKED",
      "Cannot re-roll random sampling seed over the same locked candidate pool.",
      409,
    );
  }

  const remainingModules = await resolveRemainingModuleCoverages(
    db,
    ctx.line.id,
    ctx.moduleCoverages,
    ctx.purchasedBaseQty,
    ctx.declaredVariants,
  );
  const computed = buildSelectionAndModules({
    method: input.selection_method,
    seed: input.selection_seed,
    targetQty: input.target_qty,
    percentage: input.percentage,
    skuAllocations: input.sku_allocations,
    designatedItemIds: input.designated_item_ids,
    eligibleCandidates: ctx.eligibleCandidates,
    remainingQuota,
    purchasedBaseQty: ctx.purchasedBaseQty,
    moduleCoverages: remainingModules.modules,
    remainingVariants: remainingModules.remainingVariants,
    remainingFunctionalTestGroups: remainingModules.remainingFunctionalTestGroups,
    serviceType: ctx.line.service_code,
    allowPartialBatch: input.allow_partial_batch,
  });

  const nextPlanVersion = (existingPlans[0]?.plan_version ?? 0) + 1;
  const nextBatchNo = (activePlans[0]?.batch_no ?? 0) + 1;
  const candidateIdsSorted = ctx.eligibleCandidates.map((c) => c.id).sort();
  const reservedPositions = new Map<string, string[]>();
  if (ctx.declaredVariants.length) {
    const { rows } = await db.query<{ id: string; variant_id: string }>(
      `SELECT e.id, e.declared_fields->>'declared_variant_id' AS variant_id
         FROM expected_items e
        WHERE e.order_line_id = $1 AND e.in_scope
          AND NOT EXISTS (SELECT 1 FROM order_line_item_links l WHERE l.expected_item_id = e.id AND l.unlinked_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM sampling_plan_items i JOIN sampling_plan_versions p ON p.id = i.plan_version_id
             WHERE i.expected_item_id = e.id AND p.status IN ('locked', 'compiled')
               AND i.selection_role IN ('selected_for_inspection', 'replacement_in')
          )
        ORDER BY e.position FOR UPDATE OF e`,
      [ctx.line.id],
    );
    for (const row of rows) {
      const positions = reservedPositions.get(row.variant_id) ?? [];
      positions.push(row.id);
      reservedPositions.set(row.variant_id, positions);
    }
  }

  const plan = await one<Record<string, any>>(
    db,
    `INSERT INTO sampling_plan_versions (
       org_id, warehouse_id, order_id, order_line_id, service_group_id,
       plan_version, batch_no, selection_method, selection_seed,
       expected_inbound_qty, arrived_physical_qty, identified_ready_qty,
       purchased_base_qty, selected_qty, uninspected_qty,
       candidate_item_ids, module_coverages_snapshot, uninspected_custody_policy,
       status, notes, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9,
       $10, $11, $12, $13, $14, $15,
       $16::uuid[], $17::jsonb, $18::jsonb,
       'locked', $19, $20
     )
     RETURNING *`,
    [
      ctx.order.org_id,
      ctx.effectiveWarehouseId,
      ctx.order.id,
      ctx.line.id,
      ctx.effectiveGroupId,
      nextPlanVersion,
      nextBatchNo,
      input.selection_method,
      input.selection_seed ?? null,
      ctx.expectedInboundQty,
      ctx.allItems.length,
      ctx.eligibleCandidates.length,
      ctx.purchasedBaseQty,
      computed.selectedItems.length,
      computed.unselectedItems.length,
      candidateIdsSorted,
      JSON.stringify(ctx.moduleCoverages),
      JSON.stringify(ctx.serviceGroup?.uninspected_custody_policy ?? {}),
      input.notes ?? null,
      actor.id,
    ],
  );

  for (let idx = 0; idx < computed.selectedItems.length; idx++) {
    const sel = computed.selectedItems[idx]!;
    const mods = computed.moduleAssignments.get(sel.id) ?? ["base_inspection"];
    const expectedId = sel.linked_expected_item_id ??
      (sel.declared_variant_id ? reservedPositions.get(sel.declared_variant_id)?.shift() : null);
    if (ctx.declaredVariants.length) guard(expectedId, "EXPECTED_VARIANT_MISMATCH",
      "The selected item has no free expected position for its declared variant.", 409);
    await db.query(
      `INSERT INTO sampling_plan_items (
         plan_version_id, org_id, warehouse_item_id, order_line_id, expected_item_id, assignment_id,
         selection_role, assigned_modules, sku_key, selection_rank, selection_reason, functional_test_groups
       ) VALUES ($1, $2, $3, $4, $5, $6, 'selected_for_inspection', $7::text[], $8, $9, $10, $11::integer[])`,
      [
        plan.id,
        ctx.order.org_id,
        sel.id,
        ctx.line.id,
        expectedId ?? null,
        sel.linked_assignment_id ?? null,
        mods,
        sel.sku_key,
        idx + 1,
        `Locked by ${input.selection_method}${input.selection_seed ? ` (seed:${input.selection_seed})` : ""}`,
        computed.functionalTestAllocations.get(sel.id) ?? [],
      ],
    );
    await db.query(
      `UPDATE warehouse_items
       SET sampling_disposition = 'selected_for_inspection',
           sampling_plan_version_id = $2,
           revision = revision + 1
       WHERE id = $1`,
      [sel.id, plan.id],
    );
  }

  for (const un of computed.unselectedItems) {
    await db.query(
      `INSERT INTO sampling_plan_items (
         plan_version_id, org_id, warehouse_item_id, order_line_id, expected_item_id, assignment_id,
         selection_role, assigned_modules, sku_key, selection_reason
       ) VALUES ($1, $2, $3, $4, NULL, NULL, 'uninspected_custody_only', ARRAY[]::text[], $5, $6)`,
      [
        plan.id,
        ctx.order.org_id,
        un.id,
        ctx.line.id,
        un.sku_key,
        "Unselected physical unit held for custody/disposition only (no inspection task generated)",
      ],
    );
    await db.query(
      `UPDATE warehouse_items
       SET sampling_disposition = 'uninspected_custody_only',
           sampling_plan_version_id = $2,
           revision = revision + 1
       WHERE id = $1`,
      [un.id, plan.id],
    );
  }

  await audit(db, actor, "lock_sampling_plan", "sampling_plan_versions", plan.id, {
    order_id: ctx.order.id,
    order_line_id: ctx.line.id,
    selection_method: input.selection_method,
    selected_qty: computed.selectedItems.length,
    uninspected_qty: computed.unselectedItems.length,
  });

  return getSamplingPlanDetail(db, actor, plan.id);
}

export async function getSamplingPlanDetail(db: DB, actor: Actor, planId: string) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "support", "super_admin");
  const plan = await one<Record<string, any>>(
    db,
    `SELECT spv.*, o.public_no AS order_public_no, o.state AS order_state,
            st.code AS service_type, c.slug AS category_code, COALESCE(c.labels->>'en', c.slug) AS category_name_en
     FROM sampling_plan_versions spv
     JOIN orders o ON o.id = spv.order_id
     JOIN order_lines ol ON ol.id = spv.order_line_id
     JOIN service_offers so ON so.id = ol.offer_id
     JOIN service_types st ON st.id = so.service_type_id
     JOIN categories c ON c.id = ol.category_id
     WHERE spv.id = $1`,
    [planId],
  );
  await assertWarehouseAccess(db, actor, plan.warehouse_id ?? null);

  const items = (
    await db.query<Record<string, any>>(
      `SELECT spi.*, wi.code AS item_code, wi.identity_state, wi.custody_state, wi.condition_state,
              wi.sampling_disposition, p.code AS package_code, p.warehouse_id
       FROM sampling_plan_items spi
       JOIN warehouse_items wi ON wi.id = spi.warehouse_item_id
       JOIN packages p ON p.id = wi.package_id
       WHERE spi.plan_version_id = $1
       ORDER BY CASE spi.selection_role
                  WHEN 'selected_for_inspection' THEN 1
                  WHEN 'replacement_in' THEN 2
                  WHEN 'replaced_out' THEN 3
                  ELSE 4
                END, spi.selection_rank NULLS LAST, wi.code ASC`,
      [planId],
    )
  ).rows;
  const replacements = (
    await db.query<Record<string, any>>(
      `SELECT sre.*, orig.code AS original_item_code, rep.code AS replacement_item_code
       FROM sampling_replacement_events sre
       JOIN warehouse_items orig ON orig.id = sre.original_item_id
       JOIN warehouse_items rep ON rep.id = sre.replacement_item_id
       WHERE sre.plan_version_id = $1
       ORDER BY sre.created_at DESC`,
      [planId],
    )
  ).rows;
  const compiledBatch = (
    await db.query<Record<string, any>>(
      `SELECT * FROM compiled_task_batches WHERE plan_version_id = $1`,
      [planId],
    )
  ).rows[0] ?? null;
  const tasks = compiledBatch
    ? (
        await db.query<Record<string, any>>(
          `SELECT t.*, olil.item_id, wi.code AS item_code
           FROM inspection_tasks t
           LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
           LEFT JOIN warehouse_items wi ON wi.id = olil.item_id
           WHERE t.compiled_batch_id = $1
           ORDER BY t.id ASC`,
          [compiledBatch.id],
        )
      ).rows
    : [];

  const pending = tasks.some(t=>t.state!=="VOID" && t.compiled_modules?.includes("M10")) &&
    (await queuePaidScopeGaps(db,tasks)).get(plan.order_line_id)?.includes("M10");
  const held = pending && tasks.find(t=>t.state!=="VOID" && t.compiled_modules?.includes("M10"));
  return {
    plan,
    items,
    replacements,
    compiled_batch: compiledBatch,
    tasks,
    ...(held ? {paid_scope_hold:{module_code:"M10",task_id:held.id}} : {}),
  };
}

export async function replaceSamplingPlanItem(
  db: DB,
  actor: Actor,
  planId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin", "inspector", "super_admin");
  const input = replaceSamplingItemSchema.parse(rawInput);
  const planIdentity=await one<{org_id:string}>(db,"SELECT org_id FROM sampling_plan_versions WHERE id=$1",[planId]);
  await lock(db,"org:"+planIdentity.org_id);

  const plan = await one<Record<string, any>>(
    db,
    `SELECT spv.*, ol.template_version_id, ol.attributes AS line_attributes, st.code AS service_type
     FROM sampling_plan_versions spv
     JOIN order_lines ol ON ol.id = spv.order_line_id
     JOIN service_offers so ON so.id = ol.offer_id
     JOIN service_types st ON st.id = so.service_type_id
     WHERE spv.id = $1 FOR UPDATE OF spv`,
    [planId],
  );
  await assertWarehouseAccess(db, actor, plan.warehouse_id ?? null);
  guard(
    plan.status === "locked" || plan.status === "compiled",
    "SAMPLING_PLAN_ALREADY_STARTED",
    `Cannot replace samples in plan with status '${plan.status}'.`,
    409,
  );

  // A submitted user identifier is not evidence of someone else's consent.
  // Cross-scope approval must come from the authenticated warehouse supervisor.
  // Customer authorization and paid changes must use their separate workflow.
  const actingSupervisor = (actor.roles.includes("warehouse_admin") || actor.roles.includes("super_admin")) &&
    input.supervisor_approved_by===actor.id;
  guard(!input.customer_approved_by && (!input.supervisor_approved_by || actingSupervisor),
    "REPLACEMENT_OUT_OF_SCOPE","Replacement approval must be recorded by the authenticated authorized approver.",409);
  guard(input.fee_delta_cents===0,"REPLACEMENT_OUT_OF_SCOPE",
    "A fee-changing replacement requires a separate approved commercial adjustment.",409);

  const origPlanItem = await one<Record<string, any>>(
    db,
    `SELECT spi.*, w.actual_attributes, e.declared_fields FROM sampling_plan_items spi
     JOIN warehouse_items w ON w.id = spi.warehouse_item_id
     LEFT JOIN expected_items e ON e.id = spi.expected_item_id
     WHERE spi.plan_version_id = $1 AND spi.warehouse_item_id = $2 FOR UPDATE OF spi`,
    [planId, input.original_item_id],
  );
  guard(
    origPlanItem.selection_role === "selected_for_inspection" || origPlanItem.selection_role === "replacement_in",
    "VALIDATION_FAILED",
    "Only an actively selected sample can be replaced.",
    422,
  );

  // Post-inspection freeze check: NEVER allow silent post-inspection replacement!
  let existingTask: { id: string; state: string; group_id: string | null } | null = null;
  if (origPlanItem.assignment_id) {
    existingTask =
      (
        await db.query<{ id: string; state: string; group_id: string | null }>(
          `SELECT id, state, group_id FROM inspection_tasks
           WHERE assignment_id = $1 AND state <> 'VOID'
           UNION
           SELECT t.id, t.state, t.group_id FROM group_members gm
           JOIN inspection_tasks t ON t.group_id = gm.group_id AND t.state <> 'VOID'
           WHERE gm.assignment_id = $1
           LIMIT 1`,
          [origPlanItem.assignment_id],
        )
      ).rows[0] ?? null;
  }
  if (existingTask) {
    guard(
      existingTask.state === "READY",
      "ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE",
      `Sample task is already in '${existingTask.state}'. Cannot replace after inspection started; file a separate retest or discrepancy case.`,
      409,
    );
    const hasRecordedResults = (
      await db.query(`SELECT 1 FROM inspection_results WHERE task_id = $1 LIMIT 1`, [existingTask.id])
    ).rowCount;
    guard(
      !hasRecordedResults,
      "ITEM_ALREADY_INSPECTED_NO_SILENT_REPLACE",
      "Sample already has recorded inspection measurements. Cannot silently replace after inspection.",
      409,
    );
  }

  const repItem = await one<Record<string, any>>(
    db,
    `SELECT w.*, COALESCE(p.warehouse_id,sl.warehouse_id) AS pkg_warehouse_id, p.advice_id AS pkg_advice_id,
            COALESCE(w.actual_attributes, '{}'::jsonb) AS attrs
     FROM warehouse_items w
     JOIN packages p ON p.id = w.package_id
     LEFT JOIN storage_locations sl ON sl.id=w.location_id
     WHERE w.id = $1 AND w.org_id = $2 FOR UPDATE OF w`,
    [input.replacement_item_id, plan.org_id],
  );
  await assertWarehouseAccess(db, actor, repItem.pkg_warehouse_id ?? null);
  guard(!(await receivingReviewItemIds(db,[repItem.id])).size,"RECEIVING_EXCEPTION_REVIEW_REQUIRED",
    "Resolve the replacement unit's receiving exception before using it.",409);
  guard(!plan.warehouse_id||plan.warehouse_id===repItem.pkg_warehouse_id,"REPLACEMENT_OUT_OF_SCOPE",
    "The replacement sample must be in the warehouse assigned to the sampling plan.",409);
  guard(
    repItem.parent_item_id === null &&
      repItem.identity_state === "identified" &&
      ["received", "stored"].includes(repItem.custody_state) &&
      (!repItem.label_readback_required || Boolean(repItem.label_readback_verified_at)),
    "CANDIDATE_NOT_IDENTIFIED",
    "Replacement physical unit must be identified, in custody, and label readback-verified.",
    409,
  );
  guard(
    repItem.sampling_disposition !== "selected_for_inspection" && repItem.sampling_disposition !== "replaced_out",
    "SAMPLING_CANDIDATES_INSUFFICIENT",
    "Replacement physical unit is already selected or replaced out in another plan.",
    409,
  );
  if (plan.service_group_id) {
    guard(
      repItem.service_group_id === plan.service_group_id,
      "REPLACEMENT_OUT_OF_SCOPE",
      "Replacement item belongs to a different or unassigned service group.",
      409,
    );
  } else {
    const repLink = (
      await db.query<{ order_line_id: string }>(
        `SELECT order_line_id FROM order_line_item_links WHERE item_id = $1 AND unlinked_at IS NULL`,
        [repItem.id],
      )
    ).rows[0];
    if (repLink) {
      guard(
        repLink.order_line_id === plan.order_line_id,
        "REPLACEMENT_OUT_OF_SCOPE",
        "Replacement item is linked to a different order line.",
        409,
      );
    } else {
      const inOrderAdvice = repItem.pkg_advice_id
        ? (
            await db.query(
              `SELECT 1 FROM advice_orders WHERE advice_id = $1 AND order_id = $2`,
              [repItem.pkg_advice_id, plan.order_id],
            )
          ).rowCount
        : 0;
      guard(
        Number(inOrderAdvice ?? 0) > 0 && !repItem.service_group_id,
        "REPLACEMENT_OUT_OF_SCOPE",
        "Replacement item does not belong to this customer order scope.",
        409,
      );
    }
  }

  if ((plan.module_coverages_snapshot as ModuleCoverageDef[] | undefined)?.some(coverage => coverage.variant_allocations)) {
    const variants = (plan.line_attributes?.expected_lines ?? []).filter(hasDeclaredVariant);
    const origVariant = identifySamplingVariant(variants, origPlanItem.actual_attributes, origPlanItem.declared_fields);
    const replacementVariant = identifySamplingVariant(variants, repItem.attrs, null);
    guard(origVariant && replacementVariant === origVariant, "EXPECTED_VARIANT_MISMATCH",
      "Replacing an allocated item requires the same declared variant.", 409);
  }
  const origSku = String(origPlanItem.sku_key ?? "").trim().toUpperCase();
  const repSku = deriveSkuKey(repItem.attrs, null).trim().toUpperCase();
  const skuChanged = Boolean(origSku && repSku && origSku !== "DEFAULT" && repSku !== "DEFAULT" && origSku !== repSku);
  const effectiveSameApprovedScope = input.same_approved_scope && !skuChanged;
  if (!effectiveSameApprovedScope) {
    guard(
      actingSupervisor,
      "REPLACEMENT_OUT_OF_SCOPE",
      "Replacement outside the originally approved SKU/scope requires explicit customer or supervisor authorization.",
      409,
    );
  }

  let newAssignmentId: string | null = null;
  let newExpectedItemId: string | null = origPlanItem.expected_item_id ?? null;
  let replacementTaskId: string | null = null;

  if (plan.status === "compiled") {
    const batch = await one<Record<string, any>>(
      db,
      `SELECT * FROM compiled_task_batches WHERE plan_version_id = $1 FOR UPDATE`,
      [planId],
    );
    if (origPlanItem.assigned_modules?.includes("M10")) {
      const original = await one<Record<string,any>>(db,"SELECT commercial_snapshot FROM orders WHERE id=$1",[plan.order_id]);
      const attrs = await applyPaidScope(db,plan.order_line_id,plan.line_attributes,original.commercial_snapshot);
      await requireVideoTaskRoute(db, attrs, batch.warehouse_id, [repItem.id], plan.order_line_id);
    }
    // Transfer the expected slot & void old READY task atomically
    if (origPlanItem.assignment_id) {
      if (existingTask && !existingTask.group_id) {
        await db.query(`UPDATE inspection_tasks SET state = 'VOID', revision = revision + 1 WHERE id = $1`, [
          existingTask.id,
        ]);
        await db.query(
          `UPDATE dispatch_work_items SET dispatch_status = 'cancelled', updated_at = now()
           WHERE inspection_task_id = $1 AND dispatch_status IN ('queued', 'assigned')`,
          [existingTask.id],
        );
      }
      await db.query(
        `UPDATE order_line_item_links SET unlinked_at = now(), reason = $2 WHERE id = $1`,
        [origPlanItem.assignment_id, `Replaced out in sampling plan (${input.reason_code}): ${input.reason_note}`],
      );
    }
    if (!newExpectedItemId) {
      const freeExp = (
        await db.query<{ id: string; declared_fields: Record<string, unknown> }>(
          `SELECT e.id, e.declared_fields FROM expected_items e
           WHERE e.order_line_id = $1 AND e.in_scope
             AND NOT EXISTS (SELECT 1 FROM order_line_item_links a WHERE a.expected_item_id = e.id AND a.unlinked_at IS NULL)
           ORDER BY e.position ASC FOR UPDATE`,
          [plan.order_line_id],
        )
      ).rows.find(exp => matchesDeclaredVariant(exp.declared_fields, repItem.attrs));
      newExpectedItemId = freeExp?.id ?? null;
    }
    guard(newExpectedItemId, "VALIDATION_FAILED", "No expected slot available to transfer for replacement.", 409);

    const existingRepLink = (
      await db.query<{ id: string; order_line_id: string; expected_item_id: string }>(
        `SELECT id, order_line_id, expected_item_id FROM order_line_item_links WHERE item_id = $1 AND unlinked_at IS NULL FOR UPDATE`,
        [repItem.id],
      )
    ).rows[0];
    if (existingRepLink && existingRepLink.order_line_id === plan.order_line_id) {
      newAssignmentId = existingRepLink.id;
      newExpectedItemId = existingRepLink.expected_item_id;
    } else {
      if (existingRepLink) {
        guard(
          false,
          "SAMPLING_CANDIDATES_INSUFFICIENT",
          "Replacement item is already actively linked to another order line.",
          409,
        );
      }
      const replacementPosition = await one<{ declared_fields: Record<string, unknown> }>(
        db, "SELECT declared_fields FROM expected_items WHERE id = $1 FOR UPDATE", [newExpectedItemId],
      );
      guard(matchesDeclaredVariant(replacementPosition.declared_fields, repItem.attrs),
        "EXPECTED_VARIANT_MISMATCH", "A replacement must match the declared variant for this position.", 409);
      const insertedLink = await one<{ id: string }>(
        db,
        `INSERT INTO order_line_item_links (org_id, order_line_id, expected_item_id, item_id, linked_at)
         VALUES ($1, $2, $3, $4, now()) RETURNING id`,
        [plan.org_id, plan.order_line_id, newExpectedItemId, repItem.id],
      );
      newAssignmentId = insertedLink.id;
    }

    if (plan.service_type === "inspection") {
      const insertedTask = await one<{ id: string }>(
        db,
        `INSERT INTO inspection_tasks (
           order_line_id, template_version_id, assignment_id, state,
           warehouse_id, required_skill_code, sampling_plan_version_id, compiled_batch_id,
           compiled_modules, required_device_roles, calibration_verified, batch_sla_due_at, functional_test_groups
         ) VALUES ($1, $2, $3, 'READY', $4, $5, $6, $7, $8::text[], $9::text[], $10, $11, $12::integer[])
         RETURNING id`,
        [
          plan.order_line_id,
          plan.template_version_id,
          newAssignmentId,
          batch.warehouse_id,
          batch.required_skill_code,
          plan.id,
          batch.id,
          origPlanItem.assigned_modules ?? ["base_inspection"],
          batch.required_device_roles ?? ["scanner", "camera"],
          Boolean(batch.calibration_ready),
          batch.batch_sla_due_at,
          origPlanItem.functional_test_groups ?? [],
        ],
      );
      replacementTaskId = insertedTask.id;
      if (batch.warehouse_id) {
        await db.query(
          `INSERT INTO dispatch_work_items (
             warehouse_id, task_domain, source_entity_id, inspection_task_id,
             required_role, required_skill_code, priority, dispatch_status, sla_due_at, created_by
           ) VALUES ($1, 'inspection', $2, $3, 'inspector', $4, 100, 'queued', $5, $6)
           ON CONFLICT (task_domain, source_entity_id) DO NOTHING`,
          [batch.warehouse_id, replacementTaskId, replacementTaskId, batch.required_skill_code, batch.batch_sla_due_at, actor.id],
        );
      }
    } else if (existingTask?.group_id && origPlanItem.assignment_id) {
      await db.query(
        `DELETE FROM group_members WHERE group_id = $1 AND assignment_id = $2`,
        [existingTask.group_id, origPlanItem.assignment_id],
      );
      await db.query(
        `INSERT INTO group_members (group_id, assignment_id, order_line_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [existingTask.group_id, newAssignmentId, plan.order_line_id],
      );
      replacementTaskId = existingTask.id;
    }
  }

  // Update sampling_plan_items (preserving original row as replaced_out; upserting replacement row as replacement_in)
  await db.query(
    `UPDATE sampling_plan_items
     SET selection_role = 'replaced_out',
         replaced_by_item_id = $2,
         selection_reason = $3,
         updated_at = now()
     WHERE id = $1`,
    [origPlanItem.id, repItem.id, `${input.reason_code}: ${input.reason_note}`],
  );
  await db.query(
    `UPDATE warehouse_items
     SET sampling_disposition = 'replaced_out', revision = revision + 1
     WHERE id = $1`,
    [input.original_item_id],
  );

  const existingRepPlanItem = (
    await db.query<{ id: string }>(
      `SELECT id FROM sampling_plan_items WHERE plan_version_id = $1 AND warehouse_item_id = $2 FOR UPDATE`,
      [planId, input.replacement_item_id],
    )
  ).rows[0];
  if (existingRepPlanItem) {
    await db.query(
      `UPDATE sampling_plan_items
       SET selection_role = 'replacement_in',
           expected_item_id = $2,
           assignment_id = COALESCE($3, assignment_id),
           assigned_modules = $4::text[],
           selection_rank = $5,
           selection_reason = $6,
           functional_test_groups = $7::integer[],
           updated_at = now()
       WHERE id = $1`,
      [
        existingRepPlanItem.id,
        newExpectedItemId,
        newAssignmentId,
        origPlanItem.assigned_modules ?? ["base_inspection"],
        origPlanItem.selection_rank,
        `Replacement for ${input.original_item_id}: ${input.reason_note}`,
        origPlanItem.functional_test_groups ?? [],
      ],
    );
  } else {
    await db.query(
      `INSERT INTO sampling_plan_items (
         plan_version_id, org_id, warehouse_item_id, order_line_id, expected_item_id, assignment_id,
         selection_role, assigned_modules, sku_key, selection_rank, selection_reason, functional_test_groups
       ) VALUES ($1, $2, $3, $4, $5, $6, 'replacement_in', $7::text[], $8, $9, $10, $11::integer[])`,
      [
        planId,
        plan.org_id,
        input.replacement_item_id,
        plan.order_line_id,
        newExpectedItemId,
        newAssignmentId,
        origPlanItem.assigned_modules ?? ["base_inspection"],
        deriveSkuKey(repItem.attrs, null),
        origPlanItem.selection_rank,
        `Replacement for ${input.original_item_id}: ${input.reason_note}`,
        origPlanItem.functional_test_groups ?? [],
      ],
    );
  }
  await db.query(
    `UPDATE warehouse_items
     SET sampling_disposition = 'selected_for_inspection',
         sampling_plan_version_id = $2,
         revision = revision + 1
     WHERE id = $1`,
    [input.replacement_item_id, planId],
  );

  await db.query(
    `INSERT INTO sampling_replacement_events (
       plan_version_id, org_id, order_id, original_item_id, replacement_item_id,
       original_task_id, replacement_task_id, reason_code, reason_note,
       same_approved_scope, customer_approval_required, customer_approved_by, supervisor_approved_by,
       fee_delta_cents, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      planId,
      plan.org_id,
      plan.order_id,
      input.original_item_id,
      input.replacement_item_id,
      existingTask?.id ?? null,
      replacementTaskId,
      input.reason_code,
      input.reason_note,
      effectiveSameApprovedScope,
      !effectiveSameApprovedScope,
      null,
      actingSupervisor ? actor.id : null,
      0,
      actor.id,
    ],
  );

  await audit(db, actor, "replace_sampling_plan_item", "sampling_plan_versions", planId, {
    original_item_id: input.original_item_id,
    replacement_item_id: input.replacement_item_id,
    reason_code: input.reason_code,
    same_approved_scope: input.same_approved_scope && !skuChanged,
  });

  return getSamplingPlanDetail(db, actor, planId);
}

export async function cancelSamplingPlan(
  db: DB,
  actor: Actor,
  planId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const input = cancelSamplingPlanSchema.parse(rawInput);

  const plan = await one<Record<string, any>>(
    db,
    `SELECT * FROM sampling_plan_versions WHERE id = $1 FOR UPDATE`,
    [planId],
  );
  await assertWarehouseAccess(db, actor, plan.warehouse_id ?? null);
  guard(
    plan.status === "locked" || plan.status === "compiled",
    "SAMPLING_PLAN_ALREADY_STARTED",
    `Sampling plan cannot be cancelled from status '${plan.status}'.`,
    409,
  );

  const startedCount = await one<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM inspection_tasks
     WHERE sampling_plan_version_id = $1 AND state IN ('ASSIGNED', 'IN_PROGRESS', 'SUBMITTED', 'QA_APPROVED')`,
    [planId],
  );
  guard(
    startedCount.n === 0,
    "SAMPLING_PLAN_ALREADY_STARTED",
    "Cannot cancel sampling plan after one or more compiled tasks have started execution.",
    409,
  );

  const voidedGroupIds = (
    await db.query<{ group_id: string }>(
      `SELECT DISTINCT group_id FROM inspection_tasks
       WHERE sampling_plan_version_id = $1 AND state = 'READY' AND group_id IS NOT NULL`,
      [planId],
    )
  ).rows.map((r) => r.group_id);

  await db.query(
    `UPDATE dispatch_work_items d
     SET dispatch_status = 'cancelled', updated_at = now()
     FROM inspection_tasks t
     WHERE d.inspection_task_id = t.id
       AND t.sampling_plan_version_id = $1
       AND d.dispatch_status IN ('queued', 'assigned')`,
    [planId],
  );
  await db.query(
    `UPDATE inspection_tasks SET state = 'VOID', revision = revision + 1
     WHERE sampling_plan_version_id = $1 AND state = 'READY'`,
    [planId],
  );
  if (voidedGroupIds.length > 0) {
    await db.query(
      `UPDATE reference_reservations
       SET released_at = COALESCE(released_at, now())
       WHERE group_id = ANY($1::uuid[]) AND released_at IS NULL`,
      [voidedGroupIds],
    );
  }
  await db.query(
    `UPDATE compiled_task_batches SET status = 'cancelled', updated_at = now()
     WHERE plan_version_id = $1`,
    [planId],
  );
  if (plan.status === "compiled" && plan.service_group_id) {
    const grpMeta = (
      await db.query<{ is_full_batch_inbound: boolean }>(
        `SELECT is_full_batch_inbound FROM commerce_service_groups WHERE id = $1`,
        [plan.service_group_id],
      )
    ).rows[0];
    if (grpMeta?.is_full_batch_inbound) {
      await db.query(
        `UPDATE order_line_item_links olil
         SET unlinked_at = now(), reason = $2
         FROM sampling_plan_items spi
         WHERE spi.plan_version_id = $1
           AND spi.assignment_id = olil.id
           AND olil.unlinked_at IS NULL`,
        [planId, `Sampling plan cancelled: ${input.reason}`],
      );
      await db.query(
        `UPDATE sampling_plan_items
         SET assignment_id = NULL, expected_item_id = NULL, updated_at = now()
         WHERE plan_version_id = $1`,
        [planId],
      );
    }
  }
  await db.query(
    `UPDATE warehouse_items
     SET sampling_disposition = 'unspecified',
         sampling_plan_version_id = NULL,
         revision = revision + 1
     WHERE sampling_plan_version_id = $1`,
    [planId],
  );
  await db.query(
    `UPDATE sampling_plan_versions
     SET status = 'cancelled', cancelled_by = $2, cancelled_reason = $3, cancelled_at = now(), updated_at = now()
     WHERE id = $1`,
    [planId, actor.id, input.reason],
  );

  await audit(db, actor, "cancel_sampling_plan", "sampling_plan_versions", planId, { reason: input.reason });
  return getSamplingPlanDetail(db, actor, planId);
}

async function bindCompiledInspectionDispatch(db: DB, actor: Actor, taskId: string, warehouseId: string | null,
  requiredSkill: string, due: Date | null) {
  type DispatchBinding = {id:string; inspection_task_id:string|null; task_domain:string; source_entity_id:string; warehouse_id:string};
  let existing: DispatchBinding[];
  try {
    // Compilation already holds the task lock; dispatch assignment can hold
    // the work-item lock first. Do not wait in the inverse lock order.
    existing = (await db.query<DispatchBinding>(
      `SELECT id,inspection_task_id,task_domain,source_entity_id,warehouse_id FROM dispatch_work_items
       WHERE inspection_task_id=$1::uuid OR (task_domain='inspection' AND lower(source_entity_id)=$1::uuid::text)
       ORDER BY id FOR UPDATE NOWAIT`, [taskId],
    )).rows;
  } catch (error) {
    guard((error as {code?:string}).code !== "55P03", "VERSION_CONFLICT",
      "Dispatch is updating this task. Reload the batch and retry.", 409);
    throw error;
  }
  if (existing.length) {
    const binding = existing[0]!;
    guard(existing.length === 1 && binding.inspection_task_id === taskId && binding.task_domain === "inspection"
      && binding.source_entity_id.toLowerCase() === taskId, "INSPECTION_CUSTODY_DOMAIN_MISMATCH",
      "Ask a supervisor to verify the inspection's dispatch record.", 409);
    guard(!warehouseId || binding.warehouse_id === warehouseId, "WAREHOUSE_SCOPE_DENIED",
      "Ask a supervisor to verify the inspection's existing dispatch warehouse.", 403);
    await db.query(`UPDATE dispatch_work_items SET sla_due_at=$2,updated_at=now()
      WHERE id=$1 AND sla_due_at IS DISTINCT FROM $2`, [binding.id, due]);
    return;
  }
  if (warehouseId) {
    await db.query(
      `INSERT INTO dispatch_work_items (
         warehouse_id, task_domain, source_entity_id, inspection_task_id,
         required_role, required_skill_code, priority, dispatch_status, sla_due_at, created_by
       ) VALUES ($1, 'inspection', $2, $3, 'inspector', $4, 100, 'queued', $5, $6)
       ON CONFLICT (task_domain, source_entity_id) DO NOTHING`,
      [warehouseId, taskId, taskId, requiredSkill, due, actor.id],
    );
  }
}

type QueuedGroupTask = {
  id:string; group_id:string; state:string; assignee_id:string|null;
  template_version_id:string; warehouse_id:string|null; pristine:boolean;
};

// readyOrder can reserve the full matching group on the final sticker scan.
// This is not an exemption for an arbitrary reservation held by the same customer.
async function lockReservedMatchingTask(
  db: DB, plan: Record<string,any>, reservationId:string, benchmarkId:string, warehouseId:string,
): Promise<QueuedGroupTask> {
  // The compiler already holds the order, benchmark, reference and reservation.
  // Dispatch can take the task first; avoid an inverse wait on an in-flight claim.
  let taskId:string|undefined;
  try {
    const {rows} = await db.query<{id:string}>(`
      SELECT t.id FROM reference_reservations rr
      JOIN inspection_groups g ON g.id=rr.group_id AND g.reference_id=rr.reference_id AND g.purpose='reference_match'
      JOIN inspection_tasks t ON t.group_id=g.id AND t.order_line_id=g.order_line_id AND t.state<>'VOID'
      JOIN order_lines l ON l.id=g.order_line_id AND l.options->>'reference_id'=rr.reference_id::text
      JOIN commerce_service_groups c ON c.id::text=l.options->>'service_group_id'
        AND c.converted_order_id=l.order_id AND c.org_id=l.org_id AND c.reference_sample_id=rr.reference_id
      JOIN reference_samples r ON r.id=rr.reference_id AND r.org_id=l.org_id
      JOIN golden_sample_benchmarks b ON b.reference_sample_id=r.id AND b.org_id=r.org_id AND b.item_id=r.item_id
      WHERE rr.id=$1 AND rr.released_at IS NULL AND rr.reference_id=$10 AND l.id=$2 AND l.order_id=$3 AND l.org_id=$4
        AND c.id=$5 AND c.cart_id=$6 AND c.service_type='reference_match'
        AND c.sampling_strategy='full' AND NOT c.is_full_batch_inbound AND l.attributes->>'sampling_strategy'='full'
        AND c.purchased_base_inspection_qty=l.quantity AND c.expected_inbound_qty=l.quantity AND l.quantity=$7
        AND b.id=$8 AND b.warehouse_id=$9 AND b.qa_approved_by IS NOT NULL AND b.sealed_at IS NOT NULL
        AND c.locked_benchmark_version=b.version
        AND r.authorization_snapshot->>'benchmark_id'=b.id::text AND r.authorization_snapshot->>'version'=b.version::text
        AND r.archived_measurement_spec_hash=b.archived_measurement_spec_hash AND r.benchmark_state=b.state
        AND r.custody_receivable_settled AND r.custody_contract_id::text=b.custody_contract_id AND r.frozen_reason IS NULL
        AND (l.attributes#>'{measurement_execution,reference}' IS NULL OR (
          l.attributes#>>'{measurement_execution,reference,benchmark_id}'=b.id::text AND
          l.attributes#>>'{measurement_execution,reference,snapshot_hash}'=b.archived_measurement_spec_hash))
      FOR UPDATE OF t,g,l,c NOWAIT`,
      [reservationId,plan.order_line_id,plan.order_id,plan.org_id,plan.service_group_id,plan.commerce_cart_id,
        plan.purchased_base_qty,benchmarkId,warehouseId,plan.line_options.reference_id]);
    if (rows.length===1) taskId=rows[0]!.id;
  } catch (error) {
    guard((error as {code?:string}).code!=="55P03","VERSION_CONFLICT",
      "The reserved matching task is changing. Reload the batch and retry.",409);
    throw error;
  }
  guard(taskId,"BENCHMARK_IN_USE","This reservation cannot be used for the selected matching group.",409);

  // Take a fresh snapshot after locking the task. Even a completed and
  // resealed callout, or a draft with no submitted result yet, is real work.
  const task=await one<QueuedGroupTask>(db,`
    SELECT t.id,t.group_id,t.state,t.assignee_id,t.template_version_id,t.warehouse_id,
      (t.revision=1 AND t.execution_generation=1 AND t.planned_assignee_id IS NULL
        AND t.workstation_id IS NULL AND t.paused_at IS NULL AND t.pause_reason IS NULL
        AND t.compiled_batch_id IS NULL AND t.sampling_plan_version_id IS NULL AND t.reinspection_case_id IS NULL
        AND t.batch_sla_due_at IS NULL AND t.required_skill_code IS NULL AND NOT t.calibration_verified
        AND cardinality(t.compiled_modules)=0 AND cardinality(t.required_device_roles)=0
        AND cardinality(t.functional_test_groups)=0 AND cardinality(t.active_instruction_ids)=0
        AND t.instruction_generation=0 AND t.applied_measurement_spec_version_id IS NULL
        AND t.measurement_template_version_id IS NULL AND t.active_camera_preset_code IS NULL
        AND t.workbench_autosave_at IS NULL AND t.last_sync_client_seq=0
        AND NOT EXISTS (SELECT 1 FROM inspection_tasks other WHERE other.order_line_id=t.order_line_id
          AND other.id<>t.id AND other.state<>'VOID' AND other.group_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM dispatch_work_items w WHERE w.inspection_task_id=t.id
          OR (w.task_domain='inspection' AND lower(w.source_entity_id)=t.id::text))
        AND NOT EXISTS (SELECT 1 FROM inspection_results WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM inspection_defect_findings WHERE inspection_task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM task_evidence WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM media_assets WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM capture_commands WHERE inspection_task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM media_evidence_links WHERE (entity_type='inspection_task' AND entity_id=t.id)
          OR (entity_type='comparison_group' AND entity_id=t.group_id))
        AND NOT EXISTS (SELECT 1 FROM comparison_assessments WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM comparison_side_by_side_evidence WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM golden_sample_callout_events WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM golden_sample_benchmarks WHERE task_id=t.id OR active_callout_task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM labor_time_events WHERE inspection_task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM inspection_task_exceptions WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM order_instruction_task_bindings WHERE task_id=t.id)
        AND NOT EXISTS (SELECT 1 FROM report_qa_return_items WHERE task_id=t.id)
      ) pristine
    FROM inspection_tasks t WHERE t.id=$1`,[taskId]);
  guard(task.state==="READY" && task.pristine && !task.assignee_id &&
    task.template_version_id===plan.template_version_id && (!task.warehouse_id || task.warehouse_id===warehouseId),
    "SAMPLING_PLAN_ALREADY_STARTED","Review the reserved matching task before compiling this plan.",409);
  return task;
}

export async function compileSamplingPlanBatch(
  db: DB,
  actor: Actor,
  planId: string,
  rawInput: unknown,
) {
  role(actor, "receiver", "warehouse_admin", "super_admin");
  const command = compileSamplingBatchSchema.parse(rawInput ?? {});
  const escalate = command.escalate_video_scope === true;
  if (escalate) role(actor,"warehouse_admin","super_admin");
  const input = escalate ? normalCompile.parse({}) : command;
  const planIdentity=await one<{org_id:string}>(db,"SELECT org_id FROM sampling_plan_versions WHERE id=$1",[planId]);
  await lock(db,"org:"+planIdentity.org_id);

  const plan = await one<Record<string, any>>(
    db,
    `SELECT spv.*, o.state AS order_state, o.submission_snapshot, o.commercial_snapshot, o.commerce_cart_id, o.paid_at,
            o.sla_due_at AS prior_order_due_at, o.samples_ready_at AS prior_order_receipt_at,
            ol.template_version_id, ol.options AS line_options, ol.attributes AS line_attributes,
            st.code AS service_type, c.slug AS category_code
     FROM sampling_plan_versions spv
     JOIN orders o ON o.id = spv.order_id AND o.org_id=spv.org_id
     JOIN order_lines ol ON ol.id = spv.order_line_id AND ol.order_id=o.id AND ol.org_id=o.org_id
     JOIN service_offers so ON so.id = ol.offer_id
     JOIN service_types st ON st.id = so.service_type_id
     JOIN categories c ON c.id = ol.category_id
     WHERE spv.id = $1 FOR UPDATE OF spv, o`,
    [planId],
  );
  const warehouseId = input.warehouse_id ?? plan.warehouse_id ?? null;
  await assertWarehouseAccess(db, actor, warehouseId);

  // Escalation never compiles a batch, even if the original gap has since been resolved.
  if (!escalate && plan.status === "compiled") {
    return getSamplingPlanDetail(db, actor, planId);
  }
  guard(
    plan.status === "locked",
    "SAMPLING_PLAN_ALREADY_STARTED",
    `Sampling plan in status '${plan.status}' cannot be compiled.`,
    409,
  );
  guard(plan.paid_at && ["awaiting_samples","samples_ready","queued","inspecting"].includes(plan.order_state),
    "ORDER_GATE_UNSATISFIED", "Verify payment and resume receiving or inspection before compiling this batch.", 409);

  const selectedPlanItems = (
    await db.query<Record<string, any>>(
      `SELECT spi.*, ei.declared_fields, wi.actual_attributes, wi.identity_state, wi.custody_state,
              wi.org_id AS item_org_id, wi.received_at, wi.identified_at, p.state AS parcel_state,
              wi.service_group_id AS physical_group_id, p.warehouse_id AS physical_warehouse_id,
              COALESCE(wi.label_readback_required, false) AS label_readback_required,
              wi.label_readback_verified_at, statement_timestamp() AS evidence_observed_at
       FROM sampling_plan_items spi
       JOIN warehouse_items wi ON wi.id = spi.warehouse_item_id
       LEFT JOIN packages p ON p.id=wi.package_id AND p.org_id=wi.org_id
       LEFT JOIN expected_items ei ON ei.id = spi.expected_item_id
       WHERE spi.plan_version_id = $1
         AND spi.selection_role IN ('selected_for_inspection', 'replacement_in')
       ORDER BY spi.selection_rank ASC NULLS LAST FOR UPDATE OF spi, wi`,
      [planId],
    )
  ).rows;
  guard(selectedPlanItems.length > 0, "SAMPLING_CANDIDATES_INSUFFICIENT", "No selected items in sampling plan.", 409);

  guard(!(await receivingReviewItemIds(db,selectedPlanItems.map(item=>item.warehouse_item_id))).size,
    "RECEIVING_EXCEPTION_REVIEW_REQUIRED","Resolve open receiving exceptions on selected items before compiling.",409);
  for (const sit of selectedPlanItems) {
    guard(matchesDeclaredVariant(sit.declared_fields, sit.actual_attributes), "EXPECTED_VARIANT_MISMATCH",
      "The observed variant no longer matches the locked sample. Review the physical item before compilation.", 409);
    guard(
      sit.item_org_id === plan.org_id && sit.identity_state === "identified" &&
        ["received", "stored"].includes(sit.custody_state) && ["checked_in","stored"].includes(sit.parcel_state) &&
        (!sit.label_readback_required || Boolean(sit.label_readback_verified_at)),
      "CANDIDATE_NOT_IDENTIFIED",
      "Every selected physical item must remain identified and label readback-verified before batch compilation.",
      409,
    );
  }
  const physicalFacts = selectedPlanItems.map(sit => ({
    receivedAt:sit.received_at, identifiedAt:sit.identified_at, labelReadbackRequired:sit.label_readback_required,
    verifiedReadbackAt:sit.label_readback_verified_at,
  }));
  const physicalAt = verifiedPhysicalReadiness(physicalFacts, selectedPlanItems[0]!.evidence_observed_at);
  guard(physicalAt, "CANDIDATE_NOT_IDENTIFIED",
  "The batch requires recorded physical receipt, identification and any required label readback in that order.", 409);

  // Compare group dependency: NEVER compile partial compare batch with missing members!
  if (plan.service_type === "compare") {
    guard(
      selectedPlanItems.length === Number(plan.purchased_base_qty),
      "COMPARE_GROUP_INCOMPLETE",
      `Compare group requires all ${plan.purchased_base_qty} samples ready before compilation (currently ${selectedPlanItems.length}).`,
      409,
    );
  }
  if (plan.service_type === "reference_match") {
    guard(selectedPlanItems.length === Number(plan.purchased_base_qty), "ORDER_GATE_UNSATISFIED",
      "Verify every commissioned sample before starting the reserved reference matching group.", 409);
  }

  const referenceId = plan.line_options?.reference_id ?? null;
  let reservedMatch:QueuedGroupTask | undefined;
  if (plan.service_type === "reference_match") {
    const canonicalRows = (
      await db.query<Record<string, any>>(
        `SELECT * FROM golden_sample_benchmarks WHERE reference_sample_id = $1 FOR UPDATE`,
        [referenceId],
      )
    ).rows;
    const canonicalBench = canonicalRows[0];
    if (canonicalBench) {
      const benchContract: GoldenBenchmarkContract = {
        benchmarkId: String(canonicalBench.id),
        version: Number(canonicalBench.version),
        orgId: String(canonicalBench.org_id),
        itemId: String(canonicalBench.item_id),
        categorySlug: String(canonicalBench.category_slug),
        proposedBy: String(canonicalBench.proposed_by),
        qaApprovedBy: canonicalBench.qa_approved_by ? String(canonicalBench.qa_approved_by) : null,
        state: canonicalBench.state,
        custodyContractId: canonicalBench.custody_contract_id ? String(canonicalBench.custody_contract_id) : null,
        custodyReceivableSettled: Boolean(canonicalBench.custody_receivable_settled),
        expiresAt: canonicalBench.expires_at ? new Date(canonicalBench.expires_at).toISOString() : null,
        frozenReason: canonicalBench.frozen_reason ? String(canonicalBench.frozen_reason) : null,
        reservedCallsCount: canonicalBench.active_callout_task_id ? 1 : 0,
        archivedMeasurementSpecHash: String(canonicalBench.archived_measurement_spec_hash),
        parentOrderClosed: false,
      };
      const checked = assertBenchmarkCallableForMatching(benchContract, String(plan.org_id), String(plan.category_code));
      guard(
        !canonicalBench.active_callout_task_id,
        "BENCHMARK_IN_USE",
        "The selected Golden Sample benchmark is currently checked out for another task.",
        409,
      );
      if (plan.service_group_id) {
        const grpLock = (
          await db.query<{ locked_benchmark_version: number | null }>(
            `SELECT locked_benchmark_version FROM commerce_service_groups WHERE id = $1`,
            [plan.service_group_id],
          )
        ).rows[0];
        if (grpLock?.locked_benchmark_version !== null && grpLock?.locked_benchmark_version !== undefined) {
          guard(
            checked.lockedVersion === Number(grpLock.locked_benchmark_version),
            "BENCHMARK_VERSION_CHANGED",
            "Golden Sample benchmark revision changed since checkout; reconfirm before compiling matching tasks.",
            409,
          );
        }
      }
    }

    const ref = (
      await db.query<{ id: string }>(
        `SELECT r.id FROM reference_samples r JOIN warehouse_items w ON w.id = r.item_id
         WHERE r.id = $1 AND r.org_id = $2 AND r.state = 'active' AND r.expires_at > now() AND w.custody_state = 'stored'
           AND NOT EXISTS (SELECT 1 FROM disposition_requests WHERE item_id = w.id AND state NOT IN ('completed', 'cancelled'))
         FOR UPDATE OF r, w`,
        [referenceId, plan.org_id],
      )
    ).rows[0];
    guard(ref, "REFERENCE_UNAVAILABLE", "The selected reference sample is expired or unavailable.", 409);

    const activeReservation = (
      await db.query<{ id: string }>(
        `SELECT id FROM reference_reservations WHERE reference_id = $1 AND released_at IS NULL LIMIT 1 FOR UPDATE`,
        [referenceId],
      )
    ).rows[0];
    if (activeReservation) {
      guard(canonicalRows.length===1 && canonicalBench && warehouseId && warehouseId===plan.warehouse_id &&
        selectedPlanItems.every(s=>s.assignment_id && s.expected_item_id &&
          s.physical_group_id===plan.service_group_id && s.physical_warehouse_id===warehouseId),
        "BENCHMARK_IN_USE","This reservation cannot be used for the selected matching group.",409);
      reservedMatch=await lockReservedMatchingTask(db,plan,activeReservation.id,canonicalBench.id,warehouseId);
    } else {
      const orphan=await db.query(`SELECT id FROM inspection_tasks WHERE order_line_id=$1
        AND group_id IS NOT NULL AND state<>'VOID' LIMIT 1`,[plan.order_line_id]);
      guard(!orphan.rows.length,"SAMPLING_PLAN_ALREADY_STARTED",
        "Resolve the matching task without a current reservation before compiling.",409);
    }
  }

  const allModules = new Set<string>();
  for (const sit of selectedPlanItems) {
    for (const mod of sit.assigned_modules ?? []) allModules.add(String(mod));
  }
  if (allModules.has("M10")) {
    const videoItems = selectedPlanItems.filter(sit => sit.assigned_modules?.includes("M10"));
    const attrs = await applyPaidScope(db,plan.order_line_id,plan.line_attributes,plan.commercial_snapshot);
    if (attrs.paid_scope_blocked?.includes("M10")) {
      const sample=videoItems[0];
      guard(videoItems.length===1 && plan.paid_at && plan.commerce_cart_id &&
        ["awaiting_samples","queued","inspecting"].includes(plan.order_state) && plan.service_type==="inspection" &&
        warehouseId && warehouseId===plan.warehouse_id && plan.service_group_id &&
        plan.service_group_id===plan.line_attributes.service_group_id && plan.service_group_id===plan.line_options.service_group_id &&
        sample.org_id===plan.org_id && sample.order_line_id===plan.order_line_id &&
        sample.sku_key===deriveSkuKey(sample.actual_attributes,sample.declared_fields),
        "PAID_SCOPE_EVIDENCE_REQUIRED","Check the original video order, warehouse and selected sample.",409);
      const physical = await db.query(`SELECT 1 FROM warehouse_items w JOIN packages p ON p.id=w.package_id AND p.org_id=w.org_id
          LEFT JOIN storage_locations sl ON sl.id=w.location_id
          LEFT JOIN order_line_item_links a ON a.item_id=w.id AND a.unlinked_at IS NULL
          LEFT JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=a.order_line_id
        WHERE w.id=$1 AND w.org_id=$2 AND w.parent_item_id IS NULL AND w.sampling_plan_version_id=$3
          AND w.sampling_disposition='selected_for_inspection' AND coalesce(sl.warehouse_id,p.warehouse_id)=$4
          AND (p.warehouse_id IS NULL OR p.warehouse_id=$4)
          AND (w.service_group_id IS NULL OR w.service_group_id=$5)
          AND ((a.id=$6 AND a.order_line_id=$7 AND a.org_id=w.org_id AND a.expected_item_id=$8 AND e.in_scope)
            OR (a.id IS NULL AND $6::uuid IS NULL AND w.service_group_id=$5))
        FOR SHARE OF p`,[sample.warehouse_item_id,plan.org_id,planId,warehouseId,plan.service_group_id,
          sample.assignment_id,plan.order_line_id,sample.expected_item_id]);
      guard(physical.rowCount===1,"PAID_SCOPE_EVIDENCE_REQUIRED","Verify the original paid sample and warehouse.",409);
      const review = await preflightArchivedVideo(db,actor,{
        order_line_id:plan.order_line_id,org_id:plan.org_id,order_id:plan.order_id,service_group_id:plan.service_group_id,
        attributes:plan.line_attributes,commercial_snapshot:plan.commercial_snapshot,paid_at:plan.paid_at,warehouse_id:warehouseId,
      },planId,sample.warehouse_item_id,escalate);
      if (review) return review;
    } else if (!escalate) {
      await requireVideoTaskRoute(db, attrs, warehouseId, videoItems.map(sit=>String(sit.warehouse_item_id)), plan.order_line_id);
    }
  }
  guard(!escalate,"PAID_SCOPE_REVIEW_CONFLICT","This plan does not need paid video scope recovery.",409);
  const hasMeasurement = [...allModules].some((m) => /measure|dimension|weight/i.test(m));
  const requiredDeviceRoles = hasMeasurement || allModules.has("M05") ? ["scanner", "camera", "scale"] : ["scanner", "camera"];
  const requiredSkillCode = `${plan.category_code}:${plan.service_type}`;

  // Skill & Calibration Readiness Evaluation
  let skillReady = true;
  let calibrationReady = true;
  const warnings: string[] = [];

  const activeSkills = await one<{ n: number }>(
    db,
    `SELECT count(*)::int AS n FROM inspector_skill_grants
     WHERE status = 'active'
       AND (valid_until IS NULL OR valid_until > now())
       AND (skill_code = $1 OR category_code = $2)`,
    [requiredSkillCode, plan.category_code],
  );
  if (activeSkills.n === 0) {
    skillReady = false;
    warnings.push(`No active certified inspector skill grant found for '${requiredSkillCode}'.`);
  }
  if (input.enforce_skill_gate) {
    guard(
      skillReady,
      "CALIBRATION_EXPIRED_OR_MISSING",
      `Batch requires active inspector skill grant for '${requiredSkillCode}'.`,
      409,
    );
  }

  if (warehouseId) {
    const whDevices = (
      await db.query<{
        device_role: string;
        approval_status: string;
        online_status: string;
        calibration_due_at: string | null;
      }>(
        `SELECT device_role, approval_status, online_status, calibration_due_at
         FROM warehouse_devices
         WHERE warehouse_id = $1 AND approval_status = 'approved' AND device_role = ANY($2::text[])`,
        [warehouseId, requiredDeviceRoles],
      )
    ).rows;
    const nowMs = Date.now();
    for (const dRole of requiredDeviceRoles) {
      const candidates = whDevices.filter((d) => d.device_role === dRole);
      const validCap = candidates.some(
        (d) =>
          d.online_status !== "calibration_expired" &&
          (!d.calibration_due_at || new Date(d.calibration_due_at).getTime() > nowMs),
      );
      if (candidates.length > 0 && !validCap) {
        calibrationReady = false;
        warnings.push(`All approved '${dRole}' devices in warehouse have expired calibration.`);
      } else if (candidates.length === 0 && input.enforce_calibration_gate) {
        calibrationReady = false;
        warnings.push(`No approved '${dRole}' device registered in warehouse.`);
      }
    }
  } else if (input.enforce_calibration_gate) {
    calibrationReady = false;
    warnings.push("No warehouse_id specified for calibration verification.");
  }

  if (input.enforce_calibration_gate) {
    guard(
      calibrationReady,
      "CALIBRATION_EXPIRED_OR_MISSING",
      warnings.join(" ") || "Required warehouse device calibration is missing or expired.",
      409,
    );
  }

  const orderSlaLines = (await db.query<FrozenSlaLine>(`
    SELECT l.id, l.options->>'service_group_id' AS "serviceGroupId", l.offer_id AS "offerId",
           l.template_version_id AS "templateVersionId", l.category_id AS "categoryId",
           st.code AS "serviceType", l.quantity
    FROM order_lines l
    JOIN service_offers so ON so.id=l.offer_id
    JOIN service_types st ON st.id=so.service_type_id
    WHERE l.order_id=$1 AND l.org_id=$2
  `, [plan.order_id, plan.org_id])).rows;
  const currentSlaLine = orderSlaLines.find(line => line.id === plan.order_line_id);
  guard(currentSlaLine, "SAMPLING_SCOPE_UNAVAILABLE", "The locked order line is unavailable.", 409);
  let slaDays = resolveFrozenLineSlaDays(plan.submission_snapshot?.lines, currentSlaLine, orderSlaLines);
  if (slaDays === null && orderSlaLines.some(line => line.serviceType === "compare" && line.quantity === 2)) {
    // A recorded three-to-two revision may replace a price-tier offer without
    // replacing the accepted report deadline. Only trust this line's recorded transition.
    const conversions = (await db.query<{ lineId: string; originalOffer: string; currentOffer: string }>(`
      SELECT l.id AS "lineId", sr.previous_snapshot->>'offer_id' AS "originalOffer", l.offer_id AS "currentOffer"
      FROM scope_revisions sr
      JOIN order_lines l ON l.order_id=sr.order_id AND l.org_id=$2
        AND l.id::text=sr.proposed_snapshot->>'order_line_id'
        AND l.offer_id::text=sr.proposed_snapshot->>'offer_id' AND l.quantity=2
      JOIN expected_items ei ON ei.order_line_id=l.id AND NOT ei.in_scope
        AND ei.id::text=sr.proposed_snapshot->>'dropped_expected_item_id'
      WHERE sr.order_id=$1 AND sr.accepted_at IS NOT NULL AND sr.accepted_by IS NOT NULL
        AND sr.proposed_snapshot->>'conversion'='three_to_two'
        AND nullif(sr.previous_snapshot->>'offer_id','') IS NOT NULL
    `, [plan.order_id, plan.org_id])).rows;
    const originals = orderSlaLines.map(line => {
      if (line.serviceType !== "compare" || line.quantity !== 2) return line;
      const matches = conversions.filter(item => item.lineId === line.id && item.currentOffer === line.offerId);
      return matches.length === 1 ? { ...line, offerId: matches[0]!.originalOffer, quantity: 3 } : line;
    });
    const original = originals.find(line => line.id === currentSlaLine.id)!;
    slaDays = resolveFrozenLineSlaDays(plan.submission_snapshot?.lines, original, originals);
  }
  // Keep processing verified items when the contract is unresolvable. Never
  // manufacture a deadline; exceptionally large terms need manual scheduling.
  if (slaDays !== null && slaDays > MAX_AUTOMATIC_SLA_BUSINESS_DAYS) slaDays = null;
  // Capture the date only after the same transaction has verified all
  // delivery gates and bound the exact selected positions.
  let batchSlaDueAt: Date | null = null;
  if (slaDays === null) {
    warnings.push("Batch SLA deadline requires manual verification against the accepted order line.");
  }
  const otherIncomplete = await one<{ n: number }>(
    db,
    `SELECT count(*)::int AS n
     FROM order_lines ol2
     JOIN expected_items ei2 ON ei2.order_line_id = ol2.id AND ei2.in_scope
     WHERE ol2.order_id = $1
       AND ol2.id <> $2
       AND NOT EXISTS (
         SELECT 1 FROM order_line_item_links l2
         WHERE l2.expected_item_id = ei2.id AND l2.unlinked_at IS NULL
       )`,
    [plan.order_id, plan.order_line_id],
  );
  const isPartialBatch =
    selectedPlanItems.length < Number(plan.purchased_base_qty) || otherIncomplete.n > 0;
  const batchCode = code("BAT-");

  const compiledBatch = await one<Record<string, any>>(
    db,
    `INSERT INTO compiled_task_batches (
       batch_code, org_id, order_id, order_line_id, service_group_id, plan_version_id,
       warehouse_id, service_type, batch_no, is_partial_batch,
       purchased_qty, compiled_qty, uninspected_custody_qty,
       required_skill_code, required_device_roles, calibration_ready, skill_ready, readiness_warnings,
       batch_sla_days, batch_sla_due_at, status, compiled_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13,
       $14, $15::text[], $16, $17, $18::jsonb,
       $19, $20, 'compiled', $21
     )
     RETURNING *`,
    [
      batchCode,
      plan.org_id,
      plan.order_id,
      plan.order_line_id,
      plan.service_group_id ?? null,
      plan.id,
      warehouseId,
      plan.service_type,
      plan.batch_no,
      isPartialBatch,
      plan.purchased_base_qty,
      selectedPlanItems.length,
      plan.uninspected_qty,
      requiredSkillCode,
      requiredDeviceRoles,
      calibrationReady,
      skillReady,
      JSON.stringify(warnings),
      slaDays,
      batchSlaDueAt,
      actor.id,
    ],
  );

  // Ensure every selected item has an active order_line_item_links row
  const freeExpectedRows = (
    await db.query<{ id: string; declared_fields: Record<string, unknown> }>(
      `SELECT e.id, e.declared_fields FROM expected_items e
       WHERE e.order_line_id = $1 AND e.in_scope
         AND NOT EXISTS (SELECT 1 FROM order_line_item_links a WHERE a.expected_item_id = e.id AND a.unlinked_at IS NULL)
       ORDER BY e.position ASC FOR UPDATE`,
      [plan.order_line_id],
    )
  ).rows;
  const remainingExpected = new Map(freeExpectedRows.map(exp => [exp.id, exp]));
  const scopedVariants = freeExpectedRows.some(exp => hasDeclaredVariant(exp.declared_fields));
  const boundAssignmentIds: string[] = [];
  const compiledTaskIds: string[] = [];
  let dependencyReadyAt: Date | null = plan.service_type === "compare" ? physicalAt : null;
  let reusedQueuedGroup = false;

  for (const sit of selectedPlanItems) {
    let assignId = sit.assignment_id as string | null;
    let expId = sit.expected_item_id as string | null;
    if (assignId) {
      const latest = (await db.query<{expected_item_id:string;declared_fields:Record<string,unknown>}>(`
        SELECT a.expected_item_id,e.declared_fields FROM order_line_item_links a
        JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=a.order_line_id AND e.in_scope
        WHERE a.id=$1 AND a.org_id=$2 AND a.order_line_id=$3 AND a.item_id=$4 AND a.unlinked_at IS NULL
        FOR UPDATE OF a,e`, [assignId,plan.org_id,plan.order_line_id,sit.warehouse_item_id])).rows[0];
      guard(latest && (!expId || latest.expected_item_id === expId), "ASSIGNMENT_UNAVAILABLE",
        "The selected item's assignment changed after the sampling plan was locked.", 409);
      guard(matchesDeclaredVariant(latest.declared_fields,sit.actual_attributes),"EXPECTED_VARIANT_MISMATCH",
        "The selected item no longer matches the approved position.",409);
      expId = latest.expected_item_id;
    }
    if (!assignId) {
      const existingItemLink = (
        await db.query<{ id: string; order_line_id: string; expected_item_id: string; in_scope: boolean; declared_fields:Record<string,unknown> }>(
          `SELECT a.id,a.order_line_id,a.expected_item_id,e.in_scope,e.declared_fields FROM order_line_item_links a
           JOIN expected_items e ON e.id=a.expected_item_id AND e.order_line_id=a.order_line_id
           WHERE a.item_id = $1 AND a.unlinked_at IS NULL AND a.org_id=$2 FOR UPDATE OF a,e`,
          [sit.warehouse_item_id,plan.org_id],
        )
      ).rows[0];
      if (existingItemLink) {
        guard(
          existingItemLink.order_line_id === plan.order_line_id && existingItemLink.in_scope,
          "ASSIGNMENT_UNAVAILABLE",
          "Selected item is already linked to a different order line.",
          409,
        );
        guard(matchesDeclaredVariant(existingItemLink.declared_fields,sit.actual_attributes)
          && (!hasDeclaredVariant(sit.declared_fields) || existingItemLink.expected_item_id === expId),
          "EXPECTED_VARIANT_MISMATCH", "The linked position differs from the locked declared variant position.", 409);
        assignId = existingItemLink.id;
        expId = existingItemLink.expected_item_id;
      } else {
        const nextExp = hasDeclaredVariant(sit.declared_fields) && expId ? remainingExpected.get(expId) : scopedVariants
          ? [...remainingExpected.values()].find(exp => matchesDeclaredVariant(exp.declared_fields, sit.actual_attributes))
          : remainingExpected.values().next().value;
        if (scopedVariants) guard(nextExp, "EXPECTED_VARIANT_MISMATCH",
          "The selected physical item has no remaining expected position for its observed variant.", 409);
        guard(nextExp, "SAMPLING_EXCEEDS_PURCHASED_SCOPE", "No remaining declared expected position on order line.", 409);
        remainingExpected.delete(nextExp.id);
        const insertedLink = await one<{ id: string }>(
          db,
          `INSERT INTO order_line_item_links (org_id, order_line_id, expected_item_id, item_id, linked_at)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [plan.org_id, plan.order_line_id, nextExp.id, sit.warehouse_item_id],
        );
        assignId = insertedLink.id;
        expId = nextExp.id;
      }
      await db.query(
        `UPDATE sampling_plan_items SET expected_item_id = $2, assignment_id = $3, updated_at = now() WHERE id = $1`,
        [sit.id, expId, assignId],
      );
    }
    boundAssignmentIds.push(assignId);

    if (plan.service_type === "inspection") {
      const taskDeviceRoles = hasMeasurement || sit.assigned_modules?.includes("M05")
        ? requiredDeviceRoles : ["scanner", "camera"];
      const existingTask = (
        await db.query<{ id: string; state: string }>(
          `SELECT id, state FROM inspection_tasks WHERE assignment_id = $1 AND state <> 'VOID' FOR UPDATE`,
          [assignId],
        )
      ).rows[0];
      let taskRowId: string;
      if (existingTask) {
        guard(
          existingTask.state === "READY",
          "SAMPLING_PLAN_ALREADY_STARTED",
          `Inspection task for item is already in state '${existingTask.state}'.`,
          409,
        );
        await db.query(
          `UPDATE inspection_tasks
           SET warehouse_id = COALESCE($2, warehouse_id),
               required_skill_code = COALESCE($3, required_skill_code),
               sampling_plan_version_id = $4,
               compiled_batch_id = $5,
               compiled_modules = $6::text[],
               required_device_roles = $7::text[],
               calibration_verified = $8,
               batch_sla_due_at = COALESCE(batch_sla_due_at,$9),
               functional_test_groups = $10::integer[],
               revision = revision + 1
           WHERE id = $1`,
          [
            existingTask.id,
            warehouseId,
            requiredSkillCode,
            plan.id,
            compiledBatch.id,
            sit.assigned_modules ?? ["base_inspection"],
            taskDeviceRoles,
            calibrationReady,
            batchSlaDueAt,
            sit.functional_test_groups ?? [],
          ],
        );
        taskRowId = existingTask.id;
      } else {
        const taskRow = await one<{ id: string }>(
          db,
          `INSERT INTO inspection_tasks (
             order_line_id, template_version_id, assignment_id, state,
             warehouse_id, required_skill_code, sampling_plan_version_id, compiled_batch_id,
             compiled_modules, required_device_roles, calibration_verified, batch_sla_due_at, functional_test_groups
           ) VALUES ($1, $2, $3, 'READY', $4, $5, $6, $7, $8::text[], $9::text[], $10, $11, $12::integer[])
           RETURNING id`,
          [
            plan.order_line_id,
            plan.template_version_id,
            assignId,
            warehouseId,
            requiredSkillCode,
            plan.id,
            compiledBatch.id,
            sit.assigned_modules ?? ["base_inspection"],
            taskDeviceRoles,
            calibrationReady,
            batchSlaDueAt,
            sit.functional_test_groups ?? [],
          ],
        );
        taskRowId = taskRow.id;
      }
      compiledTaskIds.push(taskRowId);
    }
  }

  if (plan.service_type === "compare" || plan.service_type === "reference_match") {
    // A three-to-two conversion can already have queued one uncompiled compare
    // group via readyOrder(). Bind the plan to that exact, untouched task. A
    // second group would leave a phantom pending inspection at QA/publication.
    const pending = plan.service_type==="compare" ? (await db.query<QueuedGroupTask>(`SELECT t.id,t.group_id,t.state,t.assignee_id,t.template_version_id,t.warehouse_id,
         (g.purpose='compare' AND g.reference_id IS NULL AND t.sampling_plan_version_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM inspection_results ir WHERE ir.task_id=t.id)
           AND NOT EXISTS (SELECT 1 FROM inspection_defect_findings d WHERE d.inspection_task_id=t.id)
           AND NOT EXISTS (SELECT 1 FROM media_assets m WHERE m.task_id=t.id)
           AND NOT EXISTS (SELECT 1 FROM comparison_assessments ca WHERE ca.task_id=t.id)) pristine
       FROM inspection_tasks t JOIN inspection_groups g ON g.id=t.group_id AND g.order_line_id=t.order_line_id
       WHERE t.order_line_id=$1 AND t.state<>'VOID' AND t.compiled_batch_id IS NULL
       ORDER BY t.id FOR UPDATE OF t,g`,[plan.order_line_id])).rows : reservedMatch ? [reservedMatch] : [];
    let grpTask:{id:string};
    if(pending.length) {
      const task=pending[0];
      reusedQueuedGroup = true;
      guard(pending.length===1 && task.state==="READY" && task.pristine && !task.assignee_id &&
        task.template_version_id===plan.template_version_id && (!task.warehouse_id||task.warehouse_id===warehouseId),
        "SAMPLING_PLAN_ALREADY_STARTED","Review the active comparison task before compiling this plan.",409);
      const members=(await db.query<{assignment_id:string}>(
        `SELECT assignment_id FROM group_members WHERE group_id=$1 AND order_line_id=$2 ORDER BY assignment_id FOR UPDATE`,
        [task.group_id,plan.order_line_id])).rows;
      const expected=new Set(boundAssignmentIds);
      guard(expected.size===boundAssignmentIds.length && members.length===expected.size &&
        members.every(member=>expected.has(member.assignment_id)),
        reservedMatch ? "ORDER_GATE_UNSATISFIED" : "COMPARE_GROUP_INCOMPLETE",
        reservedMatch ? "The reserved matching group does not match the locked samples." :
          "The queued comparison group does not match the locked samples.",409);
      if (reservedMatch) {
        guard((await inspectionTaskWarehouse(db,task.id,actor)) === warehouseId,"WAREHOUSE_SCOPE_DENIED",
          "The reserved matching group does not belong to the current inventory warehouse.",403);
      }
      grpTask=await one<{id:string}>(db,`UPDATE inspection_tasks SET warehouse_id=COALESCE($2,warehouse_id),
          required_skill_code=COALESCE($3,required_skill_code),sampling_plan_version_id=$4,compiled_batch_id=$5,
          compiled_modules=$6::text[],required_device_roles=$7::text[],calibration_verified=$8,
          batch_sla_due_at=COALESCE(batch_sla_due_at,$9),revision=revision+1 WHERE id=$1 RETURNING id`,
        [task.id,warehouseId,requiredSkillCode,plan.id,compiledBatch.id,[...allModules],requiredDeviceRoles,calibrationReady,batchSlaDueAt]);
    } else {
      const grp = await one<{ id: string }>(
        db,
        `INSERT INTO inspection_groups (order_line_id, purpose, reference_id) VALUES ($1, $2, $3) RETURNING id`,
        [plan.order_line_id, plan.service_type, referenceId],
      );
      for (const assignId of boundAssignmentIds) {
        await db.query(
          `INSERT INTO group_members (group_id, assignment_id, order_line_id) VALUES ($1, $2, $3)`,
          [grp.id, assignId, plan.order_line_id],
        );
      }
      if (referenceId) {
        await db.query(
          `INSERT INTO reference_reservations (id, reference_id, group_id, reserved_at) VALUES ($1, $2, $3, now())`,
          [uuid(), referenceId, grp.id],
        );
      }
      grpTask = await one<{ id: string }>(
        db,
        `INSERT INTO inspection_tasks (
           order_line_id, template_version_id, group_id, state,
           warehouse_id, required_skill_code, sampling_plan_version_id, compiled_batch_id,
           compiled_modules, required_device_roles, calibration_verified, batch_sla_due_at
         ) VALUES ($1, $2, $3, 'READY', $4, $5, $6, $7, $8::text[], $9::text[], $10, $11)
         RETURNING id`,
        [
          plan.order_line_id,
          plan.template_version_id,
          grp.id,
          warehouseId,
          requiredSkillCode,
          plan.id,
          compiledBatch.id,
          [...allModules],
          requiredDeviceRoles,
          calibrationReady,
          batchSlaDueAt,
        ],
      );
    }
    if (plan.service_type === "reference_match") {
      const {reserved_at} = await one<{reserved_at:Date}>(db,`SELECT r.reserved_at FROM reference_reservations r
        JOIN inspection_tasks t ON t.group_id=r.group_id
        WHERE t.id=$1 AND r.reference_id=$2 AND r.released_at IS NULL`,[grpTask.id,referenceId]);
      dependencyReadyAt = reserved_at;
    }
    compiledTaskIds.push(grpTask.id);
  }

  await db.query(`UPDATE sampling_plan_versions SET status = 'compiled', updated_at = now() WHERE id = $1`, [planId]);

  if (plan.order_state === "awaiting_samples" || plan.order_state === "samples_ready") {
    await db.query(
      `UPDATE orders
       SET state = 'queued',
           revision = revision + 1
       WHERE id = $1`,
      [plan.order_id],
    );
  }
  await recordSampledOrderReceipt(db, plan.order_id);
  const delivery = await readInspectionBatchDelivery(db, plan.order_id, plan.org_id, plan.service_type, dependencyReadyAt);
  guard(delivery.ready, "ORDER_GATE_UNSATISFIED",
    !delivery.ready && delivery.reason === "approval_required"
      ? "Confirm independent batch inspection before starting a partial delivery."
      : "Verify the required parcels and commissioned items before starting this delivery.", 409);
  const { observed_at }=await one<{observed_at:Date}>(db,"SELECT statement_timestamp() AS observed_at",[]);
  const acceptedScopeAt = reusedQueuedGroup && delivery.allArrivedAt
    ? (plan.service_type === "reference_match" ? dependencyReadyAt : plan.prior_order_receipt_at) ?? plan.created_at
    : plan.created_at;
  const startedAt=verifiedBatchReadiness({ paidAt:plan.paid_at, scopeLockedAt:acceptedScopeAt,
    deliveryGatesReadyAt:delivery.at, actualNotAfter:observed_at, items:physicalFacts });
  guard(startedAt,"ORDER_GATE_UNSATISFIED","The batch has no complete verified readiness timestamp.",409);
  if (slaDays !== null) {
    const {holidays,extraWorkdays}=await resolveCalendarParams(db);
    batchSlaDueAt=businessDeadline(startedAt,slaDays,holidays,extraWorkdays);
    if (reusedQueuedGroup && plan.prior_order_due_at) {
      const existingDue = new Date(plan.prior_order_due_at);
      // A previously queued whole group can already have a customer promise.
      // Preserve a stricter one; a contradictory past date needs manual review.
      if (existingDue < startedAt) batchSlaDueAt=null;
      else if (existingDue < batchSlaDueAt) batchSlaDueAt=existingDue;
    }
  }
  // The readiness fact can be valid even when no deadline can be published.
  // Capacity may open a clock only when both dates have verified authority.
  await db.query(`UPDATE compiled_task_batches SET batch_sla_started_at=$2,batch_sla_due_at=$3,
      readiness_warnings=CASE WHEN $3::timestamptz IS NULL AND batch_sla_days IS NOT NULL
        THEN readiness_warnings||'["Verify the existing deadline before starting a new batch SLA."]'::jsonb
        ELSE readiness_warnings END
    WHERE id=$1 AND org_id=$4`,[compiledBatch.id,startedAt,batchSlaDueAt,plan.org_id]);
  const taskDates=(await db.query<{id:string;batch_sla_due_at:Date|null}>(`
    UPDATE inspection_tasks SET batch_sla_due_at=COALESCE(batch_sla_due_at,$2)
    WHERE compiled_batch_id=$1 AND id=ANY($3::uuid[]) RETURNING id,batch_sla_due_at`,[
    compiledBatch.id,batchSlaDueAt,compiledTaskIds,
  ])).rows;
  for (const task of taskDates) {
    await bindCompiledInspectionDispatch(db, actor, task.id, warehouseId, requiredSkillCode, task.batch_sla_due_at);
  }
  // Do not present any one partial batch as the order-wide promise. Only
  // initialize that legacy summary once every active position has a real
  // scheduled task; never replace an existing (possibly signed) deadline.
  if (delivery.allArrivedAt) await db.query(`WITH current_scope AS (
    SELECT e.id,(SELECT max(t.batch_sla_due_at)
      FROM inspection_tasks t JOIN compiled_task_batches b ON b.id=t.compiled_batch_id
        AND b.org_id=l.org_id AND b.status<>'cancelled' AND b.batch_sla_started_at IS NOT NULL
      WHERE t.order_line_id=l.id AND t.state<>'VOID' AND
        (t.assignment_id=a.id OR EXISTS(SELECT 1 FROM group_members gm
          WHERE gm.group_id=t.group_id AND gm.order_line_id=l.id AND gm.assignment_id=a.id))) AS due_at
    FROM order_lines l JOIN expected_items e ON e.order_line_id=l.id AND e.in_scope
    LEFT JOIN order_line_item_links a ON a.expected_item_id=e.id AND a.order_line_id=l.id
      AND a.org_id=l.org_id AND a.unlinked_at IS NULL
    WHERE l.order_id=$1 AND l.org_id=$2
  ), known AS (
    SELECT max(due_at) AS due_at FROM current_scope HAVING count(*)>0 AND count(due_at)=count(*)
  )
  UPDATE orders o SET sla_due_at=known.due_at,revision=o.revision+1 FROM known
    WHERE o.id=$1 AND o.org_id=$2 AND o.sla_due_at IS NULL AND o.sampled_receipt_verified_at IS NOT NULL`,[
    plan.order_id,plan.org_id,
  ]);
  const pendingAgreedSchedule = (await db.query<Record<string,any>>(`SELECT i.* FROM order_inspection_instructions i
    WHERE i.order_id=$1 AND i.org_id=$2 AND i.authorized_at IS NOT NULL AND i.applied_at IS NULL
      AND i.status IN ('approved','awaiting_payment') AND i.sla_impact_business_days<>0
      AND i.proposed_scope_delta #>> '{schedule,target_digest}' IS NOT NULL
    ORDER BY i.id`, [plan.order_id,plan.org_id])).rows;
  if (pendingAgreedSchedule.length) {
    // Reuse the exact authorization proof check. If scheduling this batch
    // would change an already accepted adjustment, roll back the compilation
    // rather than silently invalidating that customer's terms.
    const {verifyInstructionPlan}=await import("./instruction-delta");
    const {loadScopedOrderTasks}=await import("./instruction-scope");
    const order=await one<{id:string;sla_due_at:Date|null}>(db,
      "SELECT id,sla_due_at FROM orders WHERE id=$1 AND org_id=$2",[plan.order_id,plan.org_id]);
    const currentTasks=await loadScopedOrderTasks(db,plan.order_id);
    for (const adjustment of pendingAgreedSchedule) {
      await verifyInstructionPlan(db,order,adjustment,currentTasks);
    }
  }

  await event(db, "sampling.batch_compiled", {
    org_id: plan.org_id,
    order_id: plan.order_id,
    plan_version_id: planId,
    batch_id: compiledBatch.id,
    batch_code: batchCode,
    compiled_qty: selectedPlanItems.length,
    is_partial_batch: isPartialBatch,
  });
  await audit(db, actor, "compile_sampling_batch", "compiled_task_batches", compiledBatch.id, {
    plan_version_id: planId,
    order_id: plan.order_id,
    compiled_qty: selectedPlanItems.length,
    uninspected_qty: plan.uninspected_qty,
  });

  return getSamplingPlanDetail(db, actor, planId);
}

export async function getOrderScopeReconciliation(db: DB, actor: Actor, orderId: string) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "support", "finance", "super_admin");
  const order = await one<Record<string, any>>(
    db,
    `SELECT o.*, c.name AS org_name
     FROM orders o
     JOIN organizations c ON c.id = o.org_id
     WHERE o.id = $1`,
    [orderId],
  );
  const scoped = await resolveScopedWarehouses(db, actor);

  const manualQuoteClaim =
    (
      await db.query<Record<string, any>>(
        `SELECT smqc.*, smq.quote_no AS quote_code, smq.total_cents AS quote_total_cents
         FROM structured_manual_quote_claims smqc
         JOIN structured_manual_quotes smq ON smq.id = smqc.quote_id
         WHERE smqc.converted_order_id = $1`,
        [orderId],
      )
    ).rows[0] ?? null;

  const charges = (
    await db.query<Record<string, any>>(
      `SELECT DISTINCT ci.id, ci.purpose, ci.amount_cents, ci.currency,
              ci.applied_payment_id, p.state AS payment_state,
              (p.state IN ('succeeded', 'partially_refunded', 'refunded') OR ci.applied_payment_id IS NOT NULL) AS is_paid
       FROM charge_items ci
       LEFT JOIN inspection_quotes iq ON iq.id = ci.inspection_quote_id
       LEFT JOIN commerce_quote_receivable_links qrl ON qrl.charge_item_id = ci.id
       LEFT JOIN payments p ON p.id = ci.applied_payment_id
       WHERE ci.voided_at IS NULL
         AND (iq.order_id = $1 OR qrl.order_id = $1)
       ORDER BY ci.id ASC`,
      [orderId],
    )
  ).rows;
  const lines = (
    await db.query<Record<string, any>>(
      `SELECT ol.id, ol.quantity, ol.options, ol.attributes, st.code AS service_type, c.slug AS category_code,
              csg.id AS service_group_id, csg.group_label, csg.expected_inbound_qty,
              csg.purchased_base_inspection_qty, csg.is_full_batch_inbound, csg.sampling_strategy
       FROM order_lines ol
       JOIN service_offers so ON so.id = ol.offer_id
       JOIN service_types st ON st.id = so.service_type_id
       JOIN categories c ON c.id = ol.category_id
       LEFT JOIN commerce_service_groups csg ON csg.id::text = ol.options->>'service_group_id' AND csg.org_id = ol.org_id
       WHERE ol.order_id = $1
       ORDER BY ol.id ASC`,
      [orderId],
    )
  ).rows;
  const batches = (
    await db.query<Record<string, any>>(
      `SELECT ctb.*, spv.selection_method, spv.selection_seed, spv.module_coverages_snapshot
       FROM compiled_task_batches ctb
       JOIN sampling_plan_versions spv ON spv.id = ctb.plan_version_id
       WHERE ctb.order_id = $1
       ORDER BY ctb.batch_no ASC`,
      [orderId],
    )
  ).rows;
  if (scoped) {
    const allOrderWhs = (
      await db.query<{ warehouse_id: string }>(
        `SELECT DISTINCT wid AS warehouse_id
         FROM (
           SELECT p.warehouse_id AS wid
           FROM advice_orders ao
           JOIN packages p ON p.advice_id = ao.advice_id
           WHERE ao.order_id = $1 AND p.warehouse_id IS NOT NULL
           UNION
           SELECT c.warehouse_id AS wid FROM order_send_items_configs c
             JOIN orders o ON o.id=c.order_id AND o.org_id=c.org_id
           WHERE o.id=$1 AND c.warehouse_id IS NOT NULL
           UNION
           SELECT COALESCE(p.warehouse_id, sl.warehouse_id) AS wid
           FROM order_lines ol
           JOIN order_line_item_links olil ON olil.order_line_id = ol.id AND olil.unlinked_at IS NULL
           JOIN warehouse_items wi ON wi.id = olil.item_id
           JOIN packages p ON p.id = wi.package_id
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           WHERE ol.order_id = $1
           UNION
           SELECT COALESCE(p.warehouse_id, sl.warehouse_id) AS wid
           FROM commerce_service_groups csg
           JOIN warehouse_items wi ON wi.service_group_id = csg.id
           JOIN packages p ON p.id = wi.package_id
           LEFT JOIN storage_locations sl ON sl.id = wi.location_id
           WHERE csg.converted_order_id = $1
           UNION
           SELECT warehouse_id AS wid
           FROM sampling_plan_versions
           WHERE order_id = $1 AND warehouse_id IS NOT NULL
           UNION
           SELECT warehouse_id AS wid
           FROM compiled_task_batches
           WHERE order_id = $1 AND warehouse_id IS NOT NULL
         ) w
         WHERE wid IS NOT NULL`,
        [orderId],
      )
    ).rows;
    guard(allOrderWhs.length,"WAREHOUSE_SCOPE_DENIED",
      "Verify the receiving warehouse before viewing this order's reconciliation.",403);
    for (const pw of allOrderWhs) {
      await assertWarehouseAccess(db, actor, pw.warehouse_id);
    }
  }

  const tasks = (
    await db.query<Record<string, any>>(
      `SELECT t.id, t.order_line_id, t.assignment_id, t.group_id, t.state, t.compiled_batch_id,
              t.compiled_modules, t.functional_test_groups, olil.item_id, wi.code AS item_code, wi.sampling_disposition
       FROM inspection_tasks t
       JOIN order_lines ol ON ol.id = t.order_line_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
       LEFT JOIN warehouse_items wi ON wi.id = olil.item_id
       WHERE ol.order_id = $1 AND t.state <> 'VOID'
       ORDER BY t.id ASC`,
      [orderId],
    )
  ).rows;

  const uninspectedItems = (
    await db.query<{ id: string; code: string; package_id: string }>(
      `SELECT DISTINCT wi.id, wi.code, wi.package_id
       FROM warehouse_items wi
       JOIN sampling_plan_items spi ON spi.warehouse_item_id = wi.id
       JOIN sampling_plan_versions spv ON spv.id = spi.plan_version_id
       WHERE spv.order_id = $1 AND wi.sampling_disposition = 'uninspected_custody_only'`,
      [orderId],
    )
  ).rows;

  const mismatches: string[] = [];
  type ScopeMismatchCode="LINE_EXCEEDS_PURCHASE"|"COMPARE_QUANTITY_MISMATCH"|"UNINSPECTED_CUSTODY_TASK"|"MANUAL_QUOTE_PAYMENT_SHORT";
  const mismatchDetails:{code:ScopeMismatchCode;params:Record<string,string|number>}[]=[];
  function mismatch(code:ScopeMismatchCode,params:Record<string,string|number>,legacyMessage:string) {
    mismatchDetails.push({code,params});
    mismatches.push(legacyMessage);
  }
  for (const ln of lines) {
    const purchased = Number(ln.purchased_base_inspection_qty ?? ln.quantity);
    const lineBatches = batches.filter((b) => b.order_line_id === ln.id && b.status !== "cancelled");
    const compiledSum = lineBatches.reduce((s, b) => s + Number(b.compiled_qty), 0);
    if (compiledSum > purchased) {
      mismatch("LINE_EXCEEDS_PURCHASE",{line:ln.id,compiled:compiledSum,purchased},
        `Line ${ln.id} compiled ${compiledSum} > purchased ${purchased}`);
    }
    if (ln.service_type === "compare") {
      for (const b of lineBatches) {
        if (Number(b.compiled_qty) !== purchased) {
          mismatch("COMPARE_QUANTITY_MISMATCH",{batch:b.batch_code,compiled:Number(b.compiled_qty),purchased},
            `Compare batch ${b.batch_code} compiled ${b.compiled_qty} != purchased ${purchased}`);
        }
      }
    }
  }
  for (const t of tasks) {
    if (t.sampling_disposition === "uninspected_custody_only") {
      mismatch("UNINSPECTED_CUSTODY_TASK",{task:t.id,item:t.item_code},
        `Task ${t.id} improperly targets uninspected_custody_only item ${t.item_code}`);
    }
  }
  if (manualQuoteClaim) {
    const paidCharges = charges
      .filter((c) => Boolean(c.is_paid))
      .reduce((s, c) => s + Number(c.amount_cents), 0);
    if (paidCharges < Number(manualQuoteClaim.quote_total_cents)) {
      mismatch("MANUAL_QUOTE_PAYMENT_SHORT",{paid:paidCharges,quoted:Number(manualQuoteClaim.quote_total_cents)},
        `Paid charges (${paidCharges}) < accepted manual quote total (${manualQuoteClaim.quote_total_cents})`);
    }
  }

  return {
    order_id: order.id,
    order_public_no: order.public_no,
    order_state: order.state,
    manual_quote_claim: manualQuoteClaim,
    charges,
    lines,
    compiled_batches: batches,
    active_tasks: tasks,
    uninspected_custody_items: uninspectedItems,
    scope_consistent: mismatches.length === 0,
    mismatches,
    mismatch_details:mismatchDetails,
  };
}

export async function listStaffQueue(db: DB, actor: Actor, rawQuery: unknown) {
  role(actor, "receiver", "warehouse_admin", "inspector", "reviewer", "super_admin");
  const query = staffQueueQuerySchema.parse(rawQuery);
  const scoped = await resolveScopedWarehouses(db, actor);
  if (query.warehouse_id) {
    await assertWarehouseAccess(db, actor, query.warehouse_id);
  }

  const batches = (
    await db.query<Record<string, any>>(
      `SELECT ctb.*, o.public_no AS order_public_no, o.state AS order_state,
              spv.selection_method, spv.plan_version, w.warehouse_code, w.name_zh AS warehouse_name_zh
       FROM compiled_task_batches ctb
       JOIN orders o ON o.id = ctb.order_id
       JOIN sampling_plan_versions spv ON spv.id = ctb.plan_version_id
       LEFT JOIN warehouses w ON w.id = ctb.warehouse_id
       WHERE ctb.status <> 'cancelled'
         AND ($1::uuid IS NULL OR ctb.warehouse_id = $1)
         AND ($2::text[] IS NULL OR ctb.warehouse_id::text = ANY($2::text[]))
         AND ($3::text IS NULL OR ctb.service_type = $3)
       ORDER BY ctb.batch_sla_due_at ASC NULLS LAST, ctb.compiled_at DESC
       LIMIT $4`,
      [query.warehouse_id ?? null, scoped, query.service_type ?? null, query.limit],
    )
  ).rows;

  const tasks = (
    await db.query<Record<string, any>>(
      `SELECT t.id, t.order_line_id, t.assignment_id, t.group_id, t.assignee_id, t.state, t.revision,
              task_scope.warehouse_id, t.required_skill_code, t.compiled_batch_id, t.compiled_modules, t.functional_test_groups,
              ${queueStateSql},
              t.required_device_roles, t.calibration_verified, t.batch_sla_due_at,
              o.id AS order_id, o.public_no AS order_public_no, o.state AS order_state,
              st.code AS service_type, c.slug AS category_code, COALESCE(wi.code, carton.code) AS item_code,
              COALESCE(p.code, carton.code) AS package_code, t.carton_package_id
       FROM inspection_tasks t
       JOIN order_lines ol ON ol.id = t.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN service_offers so ON so.id = ol.offer_id
       JOIN service_types st ON st.id = so.service_type_id
       JOIN categories c ON c.id = ol.category_id
       LEFT JOIN order_line_item_links olil ON olil.id = t.assignment_id
       LEFT JOIN warehouse_items wi ON wi.id = olil.item_id
       LEFT JOIN packages p ON p.id = wi.package_id
       LEFT JOIN packages carton ON carton.id = t.carton_package_id
       LEFT JOIN compiled_task_batches ctb ON ctb.id=t.compiled_batch_id AND ctb.org_id=o.org_id
       LEFT JOIN dispatch_work_items dwi ON dwi.inspection_task_id=t.id
       ${inspectionWarehouseJoin()}
       WHERE t.state <> 'VOID'
         AND ($1::uuid IS NULL OR task_scope.warehouse_id = $1)
         AND ${inspectionWarehouseAllowed("$2")}
         AND ($3::text IS NULL OR st.code = $3)
         AND ($4::text IS NULL OR t.state = $4)
       ORDER BY ${queueOrderSql}
       LIMIT $5`,
      [query.warehouse_id ?? null, scoped, query.service_type ?? null, query.state ?? null, query.limit],
    )
  ).rows;

  await projectInstructionHolds(db,tasks);
  await projectReceivingInspectionHolds(db,tasks);
  const paidGaps = await queuePaidScopeGaps(db,tasks);
  return { batches, tasks:tasks.map(task=>({...task,...queueAction(task,actor,paidGaps.get(task.order_line_id))})) };
}

export async function getCustomerOrderExceptionDetail(
  db: DB,
  actor: Actor,
  orderRef: string,
  exceptionId: string,
) {
  const orgId = organization(actor);
  const isUuid = /^[a-f0-9-]{36}$/i.test(orderRef);
  const order = await one<Record<string, any>>(
    db,
    isUuid
      ? `SELECT * FROM orders WHERE id = $1 AND org_id = $2`
      : `SELECT * FROM orders WHERE public_no = $1 AND org_id = $2`,
    [orderRef, orgId],
  );

  const recExc =
    (
      await db.query<Record<string, any>>(
        `SELECT re.id, re.order_id, re.package_id, re.item_id, re.scope_level, re.exception_type, re.status,
                re.expected_qty, re.actual_qty, re.observed_summary, re.evidence_media_ids, re.customer_options,
                re.created_at, re.updated_at, re.resolved_at, p.code AS package_code,
                t.id AS ticket_id, t.public_no AS ticket_no, t.state AS ticket_state
         FROM receiving_exceptions re
         JOIN packages p ON p.id=re.package_id AND p.org_id=re.org_id
         LEFT JOIN tickets t ON t.id=re.ticket_id AND t.org_id=re.org_id AND (t.order_id IS NULL OR t.order_id=$3)
         WHERE re.id=$1 AND re.org_id=$2 AND (
           re.order_id=$3 OR (re.order_id IS NULL AND (
             t.order_id=$3 OR
             (re.scope_level='parcel_level' AND EXISTS (
               SELECT 1 FROM advice_orders ao WHERE ao.advice_id=p.advice_id AND ao.order_id=$3
             )) OR
             (re.item_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM warehouse_items w JOIN order_line_item_links link
                 ON link.item_id=w.id AND link.org_id=re.org_id AND link.unlinked_at IS NULL
               JOIN order_lines line ON line.id=link.order_line_id AND line.org_id=re.org_id
               WHERE w.id=re.item_id AND w.package_id=p.id AND w.org_id=re.org_id AND line.order_id=$3
             ))
           ))
         )`,
        [exceptionId, orgId, order.id],
      )
    ).rows[0] ?? null;

  const ticketExc =
    recExc?.ticket_id
      ? null
      : (
          await db.query<Record<string, any>>(
            `SELECT * FROM tickets WHERE id = $1 AND org_id = $2 AND order_id = $3`,
            [exceptionId, orgId, order.id],
          )
        ).rows[0] ?? null;

  guard(recExc || ticketExc, "NOT_FOUND", "Order exception case not found.", 404);

  const blocks = (
    await db.query<Record<string, any>>(
      `SELECT id, reason, object_key, opened_at, resolved_at FROM order_blocks WHERE order_id = $1 ORDER BY opened_at DESC`,
      [order.id],
    )
  ).rows;

  // The customer exception endpoint predates these internal cases. Never
  // forward a review's assignment, warehouse, evidence or future staff notes.
  const privateReview = ticketExc && (await db.query(`SELECT 1 FROM audit_events
      WHERE action='paid_video_scope_escalated' AND actor_type='staff' AND entity_type='sampling_plan_versions'
        AND after->>'ticket_id'=$1 LIMIT 1`,[ticketExc.id])).rowCount;
  const customerTicket = privateReview ? {
    id:ticketExc.id, public_no:ticketExc.public_no, subject:ticketExc.subject, state:ticketExc.state,
  } : ticketExc;
  const publishedPhotos=recExc ? await publishedReceivingPhotos(db,actor,{orderId:order.id,exceptionId:recExc.id})
    : customerTicket?.category==="receipt_mismatch"
      ? await publishedReceivingPhotos(db,actor,{orderId:order.id,ticketId:customerTicket.id}) : [];
  const otherIds = customerTicket ? (customerTicket.details?.evidence_ids ?? []).filter(
    (id:unknown) => typeof id==="string" && /^[a-f0-9-]{36}$/i.test(id),
  ) : [];
  const legacyMedia = otherIds.length ? (await db.query<{id:string;kind:string;sha256:string;status:string}>(
    `SELECT id,kind,sha256,status FROM media_assets WHERE id=ANY($1::uuid[]) AND org_id=$2 AND kind<>'label_photo'`,
    [otherIds,orgId],
  )).rows : [];
  const evidenceMedia=[...new Map([...publishedPhotos,...legacyMedia].map(row=>[row.id,row])).values()];
  const customerException = recExc ? {...recExc,evidence_media_ids:publishedPhotos.map(row=>row.id)}
    : customerTicket?.category==="receipt_mismatch" ? {
      id:customerTicket.id, order_id:customerTicket.order_id, public_no:customerTicket.public_no,
      subject:customerTicket.subject, category:customerTicket.category, state:customerTicket.state,
      created_at:customerTicket.created_at, updated_at:customerTicket.updated_at,
      details: {
        expected_item_id:customerTicket.details?.expected_item_id, item_id:customerTicket.details?.item_id,
        exception_type:customerTicket.details?.exception_type, discrepancy_type:customerTicket.details?.discrepancy_type,
        discrepancy_kind:customerTicket.details?.discrepancy_kind, evidence_ids:evidenceMedia.map(row=>row.id),
      },
    } : customerTicket;


  return {
    order: {
      id: order.id,
      public_no: order.public_no,
      state: order.state,
      revision: order.revision,
    },
    exception: customerException,
    kind: recExc ? "receiving_exception" : "ticket",
    order_blocks: blocks,
    evidence_media: evidenceMedia,
    available_actions: {
      mismatch_response_path: `/api/v1/orders/${order.id}/mismatch-response`,
      convert_to_two_path: `/api/v1/orders/${order.id}/convert-to-two`,
      extend_path: `/api/v1/orders/${order.id}/extend`,
    },
  };
}
